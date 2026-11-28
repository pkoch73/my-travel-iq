// Shared Timeline <-> Map controller for trip.html and share.html

function formatLayoverDuration(minutes) {
  if (minutes === null || minutes === undefined) return 'Layover';
  const hrs = Math.floor(minutes / 60);
  const mins = minutes % 60;
  if (hrs === 0) return `${mins}m layover`;
  if (mins === 0) return `${hrs}h layover`;
  return `${hrs}h ${mins}m layover`;
}

function makeStopPinIcon(order) {
  const label = order != null ? String(order) : '';
  return L.divIcon({
    className: '',
    html: `<svg xmlns="http://www.w3.org/2000/svg" width="30" height="38" viewBox="0 0 30 38">
      <path d="M15 0C6.716 0 0 6.716 0 15c0 10.3 15 23 15 23s15-12.7 15-23C30 6.716 23.284 0 15 0z" fill="#22C55E" stroke="#ffffff" stroke-width="1.5"/>
      <circle cx="15" cy="14.5" r="8.5" fill="#ffffff"/>
      <text x="15" y="18.5" text-anchor="middle" font-family="Outfit,system-ui,sans-serif" font-size="11" font-weight="800" fill="#15803D">${label}</text>
    </svg>`,
    iconSize: [30, 38],
    iconAnchor: [15, 38],
    popupAnchor: [0, -36]
  });
}

function makeLayoverPinIcon() {
  return L.divIcon({
    className: '',
    html: `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24">
      <circle cx="12" cy="12" r="9.5" fill="#FEF3C7" stroke="#F59E0B" stroke-width="3"/>
      <circle cx="12" cy="12" r="3.5" fill="#D97706"/>
    </svg>`,
    iconSize: [24, 24],
    iconAnchor: [12, 12],
    popupAnchor: [0, -14]
  });
}

function formatPopupDate(iso) {
  if (!iso) return '';
  const p = parseLocalParts(iso);
  if (!p) return '';
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const dateStr = `${months[p.m - 1]} ${p.d}`;
  if (p.h !== null) {
    return `${dateStr}, ${String(p.h).padStart(2, '0')}:${String(p.min).padStart(2, '0')}`;
  }
  return dateStr;
}

function createTripMapController({ switchEl, timelineEl, storyPanelEl, onStoryActivate, mapPanelEl, mapCanvasEl, statusEl, fetchMapData }) {
  let currentView = 'timeline';
  let mapInstance = null;
  let mapLoaded = false;
  let loading = false;

  function updateButtons() {
    if (!switchEl) return;
    switchEl.querySelectorAll('.view-switch-btn').forEach(btn => {
      const isActive = btn.dataset.view === currentView;
      btn.classList.toggle('active', isActive);
      btn.setAttribute('aria-selected', isActive ? 'true' : 'false');
    });
  }

  function jumpToSegment(segmentId) {
    setView('timeline');
    requestAnimationFrame(() => {
      const card = timelineEl.querySelector(`[data-segment-id="${CSS.escape(segmentId)}"]`);
      if (!card) return;
      card.scrollIntoView({ behavior: 'smooth', block: 'center' });
      card.classList.remove('segment-highlight');
      void card.offsetWidth;
      card.classList.add('segment-highlight');
      setTimeout(() => card.classList.remove('segment-highlight'), 2000);
    });
  }

  function renderMapData(data) {
    const stops = data?.stops || [];
    const routes = data?.routes || [];

    if (stops.length === 0) {
      statusEl.innerHTML = '<div class="trip-map-empty">No mappable locations found in this trip yet.</div>';
      statusEl.style.display = 'block';
      mapCanvasEl.style.display = 'none';
      return;
    }

    statusEl.style.display = 'none';
    mapCanvasEl.style.display = 'block';

    if (mapInstance) {
      mapInstance.remove();
      mapInstance = null;
    }

    mapInstance = L.map(mapCanvasEl, { scrollWheelZoom: true });

    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
      maxZoom: 19
    }).addTo(mapInstance);

    // Draw routes underneath pins
    for (const route of routes) {
      const isFlight = route.type === 'flight';
      const isInferred = route.inferred;
      const lineStyle = isFlight
        ? { color: '#3B82F6', weight: 2.5, opacity: 0.75, dashArray: '6, 8' }
        : isInferred
          ? { color: '#64748B', weight: 2, opacity: 0.55, dashArray: '3, 6' }
          : { color: '#16A34A', weight: 3, opacity: 0.75 };

      const line = L.polyline([route.from, route.to], lineStyle).addTo(mapInstance);
      if (route.title) {
        line.bindTooltip(esc(route.title), { sticky: true, direction: 'top' });
      }
    }

    // Draw markers (layovers first so primary stops render on top if close)
    const orderedForLayer = [
      ...stops.filter(s => s.kind === 'layover'),
      ...stops.filter(s => s.kind !== 'layover')
    ];

    const markers = [];
    for (const stop of orderedForLayer) {
      const isLayover = stop.kind === 'layover';
      const icon = isLayover ? makeLayoverPinIcon() : makeStopPinIcon(stop.order);

      const badgeHtml = isLayover
        ? `<span class="map-stop-badge map-stop-badge-layover">${esc(formatLayoverDuration(stop.layover_minutes))}</span>`
        : `<span class="map-stop-badge map-stop-badge-stop">Stop ${stop.order}</span>`;

      const segListHtml = (stop.segments || []).map(seg => {
        const when = formatPopupDate(seg.start_datetime);
        return `
          <button type="button" class="map-popup-seg-btn" data-jump-seg="${esc(seg.id)}">
            <span class="map-popup-seg-icon">${segmentIcon(seg.type)}</span>
            <span class="map-popup-seg-info">
              <span class="map-popup-seg-title">${esc(seg.title)}</span>
              ${when ? `<span class="map-popup-seg-when">${esc(when)}</span>` : ''}
            </span>
          </button>`;
      }).join('');

      const popupHtml = `
        <div class="trip-map-popup">
          <div class="trip-map-popup-header">
            <span class="map-popup-location">${esc(stop.location)}</span>
            ${badgeHtml}
          </div>
          ${segListHtml ? `<div class="map-popup-seg-list">${segListHtml}</div>` : ''}
        </div>`;

      const marker = L.marker([stop.lat, stop.lng], {
        icon,
        zIndexOffset: isLayover ? 0 : 100
      }).bindPopup(popupHtml, { maxWidth: 280 }).addTo(mapInstance);

      marker.on('popupopen', (e) => {
        const popupEl = e.popup.getElement();
        if (!popupEl) return;
        popupEl.querySelectorAll('[data-jump-seg]').forEach(btn => {
          btn.addEventListener('click', () => jumpToSegment(btn.dataset.jumpSeg));
        });
      });

      markers.push(marker);
    }

    if (markers.length === 1) {
      mapInstance.setView([stops[0].lat, stops[0].lng], 10);
    } else {
      const group = L.featureGroup(markers);
      mapInstance.fitBounds(group.getBounds().pad(0.18));
    }

    setTimeout(() => {
      if (mapInstance) mapInstance.invalidateSize();
    }, 60);
  }

  async function ensureMapLoaded() {
    if (mapLoaded || loading) return;
    loading = true;
    mapCanvasEl.style.display = 'none';
    statusEl.innerHTML = '<div class="loading"><span class="spinner"></span> Mapping trip locations...</div>';
    statusEl.style.display = 'block';

    try {
      const data = await fetchMapData();
      mapLoaded = true;
      renderMapData(data);
    } catch {
      statusEl.innerHTML = '<div class="trip-map-empty">Could not load trip map. Please try again.</div>';
      statusEl.style.display = 'block';
    } finally {
      loading = false;
    }
  }

  function setView(view) {
    currentView = (view === 'map' || (view === 'story' && storyPanelEl)) ? view : 'timeline';
    updateButtons();

    timelineEl.style.display = currentView === 'timeline' ? '' : 'none';
    if (storyPanelEl) {
      storyPanelEl.style.display = currentView === 'story' ? 'block' : 'none';
    }
    mapPanelEl.style.display = currentView === 'map' ? 'block' : 'none';

    if (currentView === 'story' && onStoryActivate) {
      onStoryActivate();
    } else if (currentView === 'map') {
      if (!mapLoaded) {
        ensureMapLoaded();
      } else if (mapInstance) {
        setTimeout(() => mapInstance.invalidateSize(), 50);
      }
    }
  }

  function invalidate() {
    mapLoaded = false;
    if (mapInstance) {
      mapInstance.remove();
      mapInstance = null;
    }
    if (currentView === 'map') {
      ensureMapLoaded();
    }
  }

  if (switchEl) {
    switchEl.querySelectorAll('.view-switch-btn').forEach(btn => {
      btn.addEventListener('click', () => setView(btn.dataset.view));
    });
  }

  updateButtons();

  return { setView, invalidate, getView: () => currentView };
}
