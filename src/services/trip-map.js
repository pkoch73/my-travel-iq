const TRANSIT_TYPES = new Set(['flight', 'train', 'bus', 'ferry']);
const STAY_TYPES = new Set(['hotel', 'activity', 'restaurant', 'car_rental', 'other']);
const IATA_PAREN_RE = /\(([A-Z]{3})\)/;
const BARE_IATA_RE = /^[A-Z]{3}$/;

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function cleanQuery(location) {
  const trimmed = (location || '').trim();
  if (!trimmed) return '';
  if (BARE_IATA_RE.test(trimmed)) {
    return `${trimmed} airport`;
  }
  const stripped = trimmed.replace(/\s*\([A-Z]{2,4}\)\s*/g, ' ').replace(/\s+/g, ' ').trim();
  return stripped || trimmed;
}

const CLASS_PRIORITY_BONUS = {
  place: 0.25,
  boundary: 0.2,
  aeroway: 0.2,
  tourism: 0.1
};

async function queryNominatimOnce(query) {
  if (!query) return null;
  const url = `https://nominatim.openstreetmap.org/search?q=${encodeURIComponent(query)}&format=json&limit=5&addressdetails=0`;
  try {
    const res = await fetch(url, {
      headers: {
        'User-Agent': 'MyTravelIQ/1.0 (https://my-travel-iq.philipp-koch.workers.dev)',
        'Accept-Language': 'en'
      }
    });
    if (!res.ok) return null;
    const data = await res.json();
    if (!Array.isArray(data) || data.length === 0) return null;

    let best = data[0];
    let bestScore = (Number(best.importance) || 0) + (CLASS_PRIORITY_BONUS[best.class] || 0);
    for (let i = 1; i < data.length; i++) {
      const item = data[i];
      const score = (Number(item.importance) || 0) + (CLASS_PRIORITY_BONUS[item.class] || 0);
      if (score > bestScore) {
        best = item;
        bestScore = score;
      }
    }
    return { lat: parseFloat(best.lat), lng: parseFloat(best.lon) };
  } catch {
    return null;
  }
}

export async function geocodeWithNominatim(location) {
  const query = cleanQuery(location);
  if (!query) return null;

  const direct = await queryNominatimOnce(query);
  if (direct) return direct;

  // Fallback for comma-separated locations with non-administrative region/venue names
  // e.g. "Svolvær, Lofoten, Norway" -> "Svolvær, Norway" -> "Lofoten, Norway"
  const parts = query.split(',').map(p => p.trim()).filter(Boolean);
  if (parts.length >= 3) {
    const candidates = [
      `${parts[0]}, ${parts[parts.length - 1]}`,
      parts.slice(1).join(', ')
    ];
    for (const candidate of candidates) {
      await sleep(1100);
      const hit = await queryNominatimOnce(candidate);
      if (hit) return hit;
    }
  }

  return null;
}

/**
 * Batch-geocode location strings using D1 `geocache` with Nominatim fallback.
 * Keys in the returned Map are UPPER(TRIM(location)).
 */
export async function geocodeLocations(db, locations, maxNew = 15) {
  const uniqueKeys = [...new Set(
    locations.map(l => (l || '').trim().toUpperCase()).filter(Boolean)
  )];
  if (uniqueKeys.length === 0) return new Map();

  const cachedCoords = new Map();
  const uncached = [];

  try {
    const cacheResults = await db.batch(
      uniqueKeys.map(loc =>
        db.prepare('SELECT lat, lng FROM geocache WHERE location = ?').bind(loc)
      )
    );
    for (let i = 0; i < uniqueKeys.length; i++) {
      const row = cacheResults[i].results?.[0] ?? null;
      if (row) {
        cachedCoords.set(uniqueKeys[i], { lat: row.lat, lng: row.lng });
      } else {
        uncached.push(uniqueKeys[i]);
      }
    }
  } catch {
    // If geocache table does not exist yet in a fresh local DB, fall back to direct geocoding
    uncached.push(...uniqueKeys);
  }

  const newlyGeocoded = new Map();
  for (let i = 0; i < Math.min(uncached.length, maxNew); i++) {
    if (i > 0) await sleep(1100);
    const coords = await geocodeWithNominatim(uncached[i]);
    if (coords) newlyGeocoded.set(uncached[i], coords);
  }

  if (newlyGeocoded.size > 0) {
    try {
      await db.batch(
        [...newlyGeocoded.entries()].map(([loc, coords]) =>
          db.prepare(
            `INSERT OR REPLACE INTO geocache (location, lat, lng, cached_at) VALUES (?, ?, ?, datetime('now'))`
          ).bind(loc, coords.lat, coords.lng)
        )
      );
    } catch {
      // Ignore cache write errors if table is missing
    }
  }

  return new Map([...cachedCoords, ...newlyGeocoded]);
}

function parseTimestampMs(iso) {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? null : ms;
}

/**
 * Build canonical place key so "Oslo", "Oslo (OSL)", and "OSL" group together
 * when the trip has "Oslo (OSL)".
 */
function buildIataDirectory(segments) {
  const iataToFull = new Map();
  for (const seg of segments) {
    for (const raw of [seg.start_location, seg.end_location]) {
      const loc = (raw || '').trim();
      const match = loc.match(IATA_PAREN_RE);
      if (match) {
        const code = match[1];
        const base = loc.replace(/\s*\([A-Z]{3}\)\s*/g, ' ').replace(/\s+/g, ' ').trim();
        if (base && !iataToFull.has(code)) {
          iataToFull.set(code, { full: loc, base });
        }
      }
    }
  }
  return iataToFull;
}

function resolveLocation(raw, iataDir) {
  const trimmed = (raw || '').trim();
  if (!trimmed) return null;

  // Bare 3-letter IATA code resolved via trip's own flight/transit labels
  if (BARE_IATA_RE.test(trimmed)) {
    const info = iataDir.get(trimmed);
    if (info) {
      return {
        key: info.base.toLowerCase(),
        display: info.full,
        geocodeQuery: info.full
      };
    }
    return {
      key: trimmed.toLowerCase(),
      display: trimmed,
      geocodeQuery: trimmed
    };
  }

  const match = trimmed.match(IATA_PAREN_RE);
  if (match) {
    const base = trimmed.replace(/\s*\([A-Z]{3}\)\s*/g, ' ').replace(/\s+/g, ' ').trim();
    return {
      key: (base || trimmed).toLowerCase(),
      display: trimmed,
      geocodeQuery: trimmed
    };
  }

  return {
    key: trimmed.toLowerCase(),
    display: trimmed,
    geocodeQuery: trimmed
  };
}

/**
 * Compute ordered map stops (visited places + layovers) and route legs for a trip.
 */
export async function buildTripMapData(db, segments) {
  if (!segments || segments.length === 0) {
    return { stops: [], routes: [] };
  }

  const iataDir = buildIataDirectory(segments);
  const places = new Map(); // canonical key -> place record

  function getOrCreatePlace(resolved) {
    let place = places.get(resolved.key);
    if (!place) {
      place = {
        key: resolved.key,
        display: resolved.display,
        stayDisplay: null,
        geocodeQuery: resolved.geocodeQuery,
        hasStay: false,
        arrivals: [],   // timestamps (ms) of incoming transit
        departures: [], // timestamps (ms) of outgoing transit
        segmentIds: new Set(),
        segments: []
      };
      places.set(resolved.key, place);
    }
    return place;
  }

  function addSegmentToPlace(place, seg, role) {
    if (!place.segmentIds.has(seg.id)) {
      place.segmentIds.add(seg.id);
      place.segments.push({
        id: seg.id,
        type: seg.type,
        title: seg.title,
        start_datetime: seg.start_datetime,
        end_datetime: seg.end_datetime,
        provider: seg.provider,
        confirmation_number: seg.confirmation_number,
        role
      });
    }
  }

  // Chronological sequence of (placeKey, segment) visits for route building
  const explicitLegs = [];
  const visitSequence = [];

  for (const seg of segments) {
    const startRes = resolveLocation(seg.start_location, iataDir);
    const endRes = resolveLocation(seg.end_location, iataDir);
    const isTransit = TRANSIT_TYPES.has(seg.type);
    const isStay = STAY_TYPES.has(seg.type);

    if (startRes) {
      const p = getOrCreatePlace(startRes);
      if (isStay) {
        p.hasStay = true;
        // Prefer human-friendly city/hotel location over airport-coded string when a stay exists
        if (!IATA_PAREN_RE.test(startRes.display) && !BARE_IATA_RE.test(startRes.display)) {
          p.stayDisplay = startRes.display;
        }
      }
      if (isTransit) {
        p.departures.push(parseTimestampMs(seg.start_datetime));
      }
      addSegmentToPlace(p, seg, isTransit ? 'departure' : 'stay');
      visitSequence.push({ key: p.key, seg });
    }

    if (endRes && (!startRes || endRes.key !== startRes.key)) {
      const p = getOrCreatePlace(endRes);
      if (isStay) {
        p.hasStay = true;
        if (!IATA_PAREN_RE.test(endRes.display) && !BARE_IATA_RE.test(endRes.display)) {
          p.stayDisplay = endRes.display;
        }
      }
      if (isTransit) {
        p.arrivals.push(parseTimestampMs(seg.end_datetime || seg.start_datetime));
      }
      addSegmentToPlace(p, seg, isTransit ? 'arrival' : 'stay');
      visitSequence.push({ key: p.key, seg });

      if (startRes) {
        explicitLegs.push({
          fromKey: startRes.key,
          toKey: endRes.key,
          type: seg.type,
          title: seg.title
        });
      }
    }
  }

  // Batch-geocode all unique places
  const queryList = [...places.values()].map(p => p.geocodeQuery);
  const coordsMap = await geocodeLocations(db, queryList);

  // Assemble stops with stay vs. layover classification
  const stops = [];
  const stopByKey = new Map();
  let stopOrder = 0;

  for (const place of places.values()) {
    const coords = coordsMap.get(place.geocodeQuery.trim().toUpperCase());
    if (!coords) continue;

    // Classify as layover if no stay segments exist and it acts as a transit connection
    let kind = 'stop';
    let layoverMinutes = null;

    if (!place.hasStay && place.arrivals.length > 0 && place.departures.length > 0) {
      let shortestGapMin = null;
      for (const arr of place.arrivals) {
        if (arr === null) continue;
        for (const dep of place.departures) {
          if (dep === null) continue;
          const diffMin = Math.round((dep - arr) / 60000);
          if (diffMin >= 0 && (shortestGapMin === null || diffMin < shortestGapMin)) {
            shortestGapMin = diffMin;
          }
        }
      }
      if (shortestGapMin === null || shortestGapMin < 24 * 60) {
        kind = 'layover';
        layoverMinutes = shortestGapMin;
      }
    }

    if (kind === 'stop') {
      stopOrder += 1;
    }

    const stop = {
      key: place.key,
      order: kind === 'stop' ? stopOrder : null,
      location: place.stayDisplay || place.display,
      lat: coords.lat,
      lng: coords.lng,
      kind,
      layover_minutes: layoverMinutes,
      segments: place.segments
    };
    stops.push(stop);
    stopByKey.set(place.key, stop);
  }

  // Build route polylines (merge round-trip legs of the same type so dashed lines stay crisp)
  const routes = [];
  const routeByPair = new Map();

  for (const leg of explicitLegs) {
    const from = stopByKey.get(leg.fromKey);
    const to = stopByKey.get(leg.toKey);
    if (!from || !to) continue;
    const sortedKeys = [from.key, to.key].sort();
    const pairKey = `${sortedKeys[0]}<->${sortedKeys[1]}:${leg.type}`;
    const existing = routeByPair.get(pairKey);
    if (existing) {
      if (leg.title && !existing.title.includes(leg.title)) {
        existing.title = `${existing.title} · ${leg.title}`;
      }
      continue;
    }
    const route = {
      from: [from.lat, from.lng],
      to: [to.lat, to.lng],
      from_location: from.location,
      to_location: to.location,
      type: leg.type,
      title: leg.title,
      inferred: false
    };
    routeByPair.set(pairKey, route);
    routes.push(route);
  }

  // Add subtle inferred ground connectors between consecutive stops without an explicit leg
  let prevStop = null;
  for (const visit of visitSequence) {
    const curr = stopByKey.get(visit.key);
    if (!curr) continue;
    if (prevStop && prevStop.key !== curr.key) {
      const hasAnyExplicit = routes.some(
        r => (r.from_location === prevStop.location && r.to_location === curr.location) ||
             (r.from_location === curr.location && r.to_location === prevStop.location)
      );
      if (!hasAnyExplicit) {
        const sortedKeys = [prevStop.key, curr.key].sort();
        const inferredKey = `${sortedKeys[0]}<->${sortedKeys[1]}:ground`;
        if (!routeByPair.has(inferredKey)) {
          const route = {
            from: [prevStop.lat, prevStop.lng],
            to: [curr.lat, curr.lng],
            from_location: prevStop.location,
            to_location: curr.location,
            type: 'ground',
            title: `${prevStop.location} → ${curr.location}`,
            inferred: true
          };
          routeByPair.set(inferredKey, route);
          routes.push(route);
        }
      }
    }
    prevStop = curr;
  }

  return { stops, routes };
}
