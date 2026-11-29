// Travel Story helpers: image compression, lightweight EXIF reader, feed rendering, lightbox

// --- EXIF reader (DateTimeOriginal + GPS lat/lng) using exifr with JPEG fallback ---
function formatExifDate(val) {
  if (!val) return null;
  if (val instanceof Date && !Number.isNaN(val.getTime())) {
    const pad = n => String(n).padStart(2, '0');
    return `${val.getFullYear()}-${pad(val.getMonth() + 1)}-${pad(val.getDate())}T${pad(val.getHours())}:${pad(val.getMinutes())}`;
  }
  if (typeof val === 'string') {
    const m = val.match(/^(\d{4})[:-](\d{2})[:-](\d{2})[\sT]+(\d{2}):(\d{2})/);
    if (m) return `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}`;
  }
  return null;
}

async function readPhotoExif(file) {
  if (!file) return {};

  // Prefer exifr (supports JPEG, HEIC/HEIF, PNG, TIFF, WebP, multi-APP1)
  if (window.exifr) {
    try {
      const [gps, tags] = await Promise.all([
        window.exifr.gps(file).catch(() => null),
        window.exifr.parse(file, ['DateTimeOriginal', 'CreateDate', 'ModifyDate']).catch(() => null)
      ]);
      const lat = (gps && Number.isFinite(gps.latitude)) ? Math.round(gps.latitude * 1000000) / 1000000 : null;
      const lng = (gps && Number.isFinite(gps.longitude)) ? Math.round(gps.longitude * 1000000) / 1000000 : null;
      const happenedAt = formatExifDate(tags?.DateTimeOriginal || tags?.CreateDate || tags?.ModifyDate);
      if (lat !== null || happenedAt) {
        return { happenedAt, lat, lng };
      }
    } catch {
      // Fall through to built-in JPEG parser
    }
  }

  try {
    if (!/jpeg|jpg/i.test(file.type || file.name || '')) return {};
    const slice = file.slice(0, 131072); // first 128 KB is enough for EXIF APP1
    const buf = await slice.arrayBuffer();
    const view = new DataView(buf);
    if (view.byteLength < 12 || view.getUint16(0, false) !== 0xFFD8) return {};

    let offset = 2;
    while (offset + 4 < view.byteLength) {
      const marker = view.getUint16(offset, false);
      offset += 2;
      if (marker === 0xFFE1) {
        const segLen = view.getUint16(offset, false);
        const start = offset + 2;
        if (start + 6 > view.byteLength) return {};
        // Check "Exif\0\0"
        if (view.getUint32(start, false) !== 0x45786966 || view.getUint16(start + 4, false) !== 0x0000) {
          offset += segLen;
          continue;
        }
        const tiffStart = start + 6;
        const little = view.getUint16(tiffStart, false) === 0x4949;
        const ifd0Offset = tiffStart + view.getUint32(tiffStart + 4, little);
        const ifd0 = readIfdTags(view, tiffStart, ifd0Offset, little);

        let dateTime = null;
        if (ifd0[0x8769]) {
          const exifIfd = readIfdTags(view, tiffStart, tiffStart + ifd0[0x8769], little);
          dateTime = exifIfd[0x9003] || exifIfd[0x9004] || null;
        }
        if (!dateTime && ifd0[0x0132]) dateTime = ifd0[0x0132];

        let lat = null;
        let lng = null;
        if (ifd0[0x8825]) {
          const gpsIfd = readIfdTags(view, tiffStart, tiffStart + ifd0[0x8825], little);
          if (Array.isArray(gpsIfd[0x0002]) && Array.isArray(gpsIfd[0x0004])) {
            lat = dmsToDecimal(gpsIfd[0x0002], gpsIfd[0x0001]);
            lng = dmsToDecimal(gpsIfd[0x0004], gpsIfd[0x0003]);
          }
        }

        let happenedAt = null;
        if (typeof dateTime === 'string') {
          const m = dateTime.match(/^(\d{4}):(\d{2}):(\d{2})\s+(\d{2}):(\d{2})/);
          if (m) happenedAt = `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}`;
        }
        return { happenedAt, lat, lng };
      } else if ((marker & 0xFF00) !== 0xFF00) {
        break;
      } else {
        offset += view.getUint16(offset, false);
      }
    }
  } catch {
    // Ignore malformed EXIF
  }
  return {};
}

function readIfdTags(view, tiffStart, dirOffset, little) {
  const tags = {};
  if (dirOffset + 2 > view.byteLength) return tags;
  const count = view.getUint16(dirOffset, little);
  for (let i = 0; i < count; i++) {
    const entry = dirOffset + 2 + i * 12;
    if (entry + 12 > view.byteLength) break;
    const tag = view.getUint16(entry, little);
    const type = view.getUint16(entry + 2, little);
    const num = view.getUint32(entry + 4, little);
    const valOffset = entry + 8;

    if (type === 2) { // ASCII
      const bytePos = num > 4 ? tiffStart + view.getUint32(valOffset, little) : valOffset;
      if (bytePos + num <= view.byteLength) {
        let s = '';
        for (let j = 0; j < num - 1; j++) s += String.fromCharCode(view.getUint8(bytePos + j));
        tags[tag] = s.trim();
      }
    } else if (type === 4 && num === 1) { // LONG
      tags[tag] = view.getUint32(valOffset, little);
    } else if (type === 5 && num <= 4) { // RATIONAL
      const bytePos = tiffStart + view.getUint32(valOffset, little);
      if (bytePos + num * 8 <= view.byteLength) {
        const arr = [];
        for (let j = 0; j < num; j++) {
          const n = view.getUint32(bytePos + j * 8, little);
          const d = view.getUint32(bytePos + j * 8 + 4, little);
          arr.push(d ? n / d : 0);
        }
        tags[tag] = num === 1 ? arr[0] : arr;
      }
    }
  }
  return tags;
}

function dmsToDecimal(dms, ref) {
  if (!Array.isArray(dms) || dms.length < 3) return null;
  let dec = dms[0] + dms[1] / 60 + dms[2] / 3600;
  if (ref === 'S' || ref === 'W') dec = -dec;
  return Number.isFinite(dec) ? Math.round(dec * 1000000) / 1000000 : null;
}

// --- Client-side photo compression (keeps uploads fast on cellular & R2 free-tier friendly) ---
function compressImageFile(file, maxDim = 1600, quality = 0.82) {
  return new Promise((resolve) => {
    // Keep animated GIFs or already tiny files untouched
    if (!file || file.type === 'image/gif' || file.size < 180 * 1024) {
      resolve(file);
      return;
    }
    const img = new Image();
    const objUrl = URL.createObjectURL(file);
    img.onload = () => {
      URL.revokeObjectURL(objUrl);
      let { naturalWidth: w, naturalHeight: h } = img;
      if (!w || !h) { resolve(file); return; }
      if (w > maxDim || h > maxDim) {
        const scale = maxDim / Math.max(w, h);
        w = Math.round(w * scale);
        h = Math.round(h * scale);
      }
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(img, 0, 0, w, h);
      canvas.toBlob((blob) => {
        if (!blob || blob.size >= file.size) {
          resolve(file);
          return;
        }
        const baseName = (file.name || 'photo').replace(/\.[^.]+$/, '');
        resolve(new File([blob], `${baseName}.jpg`, { type: 'image/jpeg' }));
      }, 'image/jpeg', quality);
    };
    img.onerror = () => {
      URL.revokeObjectURL(objUrl);
      resolve(file);
    };
    img.src = objUrl;
  });
}

// --- Date formatting for story cards ---
function formatStoryDate(iso) {
  if (!iso) return '';
  const p = parseLocalParts(iso);
  if (!p) return '';
  const d = new Date(p.y, p.m - 1, p.d);
  const dow = WEEKDAYS[d.getDay()];
  const mon = MONTHS[p.m - 1];
  const datePart = `${dow}, ${mon} ${p.d}, ${p.y}`;
  if (p.h !== null) {
    return `${datePart} · ${String(p.h).padStart(2, '0')}:${String(p.min).padStart(2, '0')}`;
  }
  return datePart;
}

function formatStoryBody(text) {
  if (!text) return '';
  return esc(text).replace(/\n/g, '<br>');
}

// --- Full-screen photo lightbox ---
let _lightboxPhotos = [];
let _lightboxIndex = 0;

function ensureLightbox() {
  let el = document.getElementById('storyLightbox');
  if (el) return el;
  el = document.createElement('div');
  el.id = 'storyLightbox';
  el.className = 'story-lightbox';
  el.style.display = 'none';
  el.innerHTML = `
    <button type="button" class="lightbox-close" aria-label="Close">&times;</button>
    <button type="button" class="lightbox-nav lightbox-prev" aria-label="Previous">&#8249;</button>
    <img class="lightbox-img" alt="">
    <button type="button" class="lightbox-nav lightbox-next" aria-label="Next">&#8250;</button>
    <div class="lightbox-counter"></div>
  `;
  document.body.appendChild(el);

  el.querySelector('.lightbox-close').addEventListener('click', closeLightbox);
  el.querySelector('.lightbox-prev').addEventListener('click', (e) => {
    e.stopPropagation();
    stepLightbox(-1);
  });
  el.querySelector('.lightbox-next').addEventListener('click', (e) => {
    e.stopPropagation();
    stepLightbox(1);
  });
  el.addEventListener('click', (e) => {
    if (e.target === el) closeLightbox();
  });
  document.addEventListener('keydown', (e) => {
    if (el.style.display === 'none') return;
    if (e.key === 'Escape') closeLightbox();
    if (e.key === 'ArrowLeft') stepLightbox(-1);
    if (e.key === 'ArrowRight') stepLightbox(1);
  });
  return el;
}

function openLightbox(photos, index = 0) {
  if (!photos || photos.length === 0) return;
  _lightboxPhotos = photos;
  _lightboxIndex = index;
  const el = ensureLightbox();
  renderLightboxFrame(el);
  el.style.display = 'flex';
}

function stepLightbox(delta) {
  if (_lightboxPhotos.length <= 1) return;
  _lightboxIndex = (_lightboxIndex + delta + _lightboxPhotos.length) % _lightboxPhotos.length;
  renderLightboxFrame(ensureLightbox());
}

function renderLightboxFrame(el) {
  const photo = _lightboxPhotos[_lightboxIndex];
  const img = el.querySelector('.lightbox-img');
  img.src = photo.url;
  img.alt = photo.caption || '';
  const multi = _lightboxPhotos.length > 1;
  el.querySelector('.lightbox-prev').style.display = multi ? '' : 'none';
  el.querySelector('.lightbox-next').style.display = multi ? '' : 'none';
  el.querySelector('.lightbox-counter').textContent = multi
    ? `${_lightboxIndex + 1} / ${_lightboxPhotos.length}`
    : '';
}

function closeLightbox() {
  const el = document.getElementById('storyLightbox');
  if (el) el.style.display = 'none';
}

// --- Connected Story Map (two-way link between story cards and map pins) ---
let _activeStoryMaps = new WeakMap();

function destroyStoryMap(container) {
  const prev = _activeStoryMaps.get(container);
  if (prev && prev.map) {
    try { prev.map.remove(); } catch {}
  }
  _activeStoryMaps.delete(container);
}

function mountStorySectionMap(container, geoEntries, pinNumberById) {
  const mapCardEl = container.querySelector('.story-map-section');
  const canvasEl = container.querySelector('.story-map-canvas');
  if (!mapCardEl || !canvasEl || typeof L === 'undefined' || geoEntries.length === 0) return null;

  destroyStoryMap(container);

  // Chronological order (oldest -> newest) for route line and pin numbers
  const chronological = [...geoEntries].reverse();

  const map = L.map(canvasEl, { scrollWheelZoom: false });
  L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
    maxZoom: 19
  }).addTo(map);

  const latlngs = chronological.map(e => [e.lat, e.lng]);
  if (latlngs.length > 1) {
    L.polyline(latlngs, { color: '#22C55E', weight: 2.5, opacity: 0.75, dashArray: '5, 6' }).addTo(map);
  }

  const markersById = new Map();
  const bounds = [];

  chronological.forEach((entry) => {
    const num = pinNumberById.get(entry.id);
    const icon = L.divIcon({
      className: '',
      html: `<svg xmlns="http://www.w3.org/2000/svg" width="30" height="38" viewBox="0 0 30 38">
        <path d="M15 0C6.716 0 0 6.716 0 15c0 10.3 15 23 15 23s15-12.7 15-23C30 6.716 23.284 0 15 0z" fill="#22C55E" stroke="#ffffff" stroke-width="1.5"/>
        <circle cx="15" cy="14.5" r="8.5" fill="#ffffff"/>
        <text x="15" y="18.5" text-anchor="middle" font-family="Outfit,system-ui,sans-serif" font-size="11" font-weight="800" fill="#15803D">${num}</text>
      </svg>`,
      iconSize: [30, 38],
      iconAnchor: [15, 38],
      popupAnchor: [0, -36]
    });

    const thumb = entry.photos?.[0]?.url
      ? `<img class="story-map-thumb" src="${esc(entry.photos[0].url)}" alt="">`
      : '';
    const title = entry.title || entry.location || `Moment #${num}`;
    const coordText = `${entry.lat.toFixed(4)}, ${entry.lng.toFixed(4)}`;

    const popupHtml = `
      <div class="trip-map-popup">
        ${thumb}
        <div class="trip-map-popup-title">#${num} · ${esc(title)}</div>
        <div class="trip-map-popup-sub">${esc(formatStoryDate(entry.happened_at))}</div>
        <div class="trip-map-popup-sub">${esc(entry.location || coordText)}</div>
        <button type="button" class="trip-map-jump story-map-jump-btn" data-jump-story="${esc(entry.id)}">Jump to moment &darr;</button>
      </div>`;

    const marker = L.marker([entry.lat, entry.lng], { icon }).addTo(map);
    marker.bindPopup(popupHtml, { maxWidth: 240 });
    marker.on('popupopen', () => {
      const btn = document.querySelector(`.story-map-jump-btn[data-jump-story="${CSS.escape(entry.id)}"]`);
      if (btn) {
        btn.addEventListener('click', () => {
          const card = container.querySelector(`[data-story-id="${CSS.escape(entry.id)}"]`);
          if (!card) return;
          card.scrollIntoView({ behavior: 'smooth', block: 'center' });
          card.classList.remove('segment-highlight');
          void card.offsetWidth;
          card.classList.add('segment-highlight');
          setTimeout(() => card.classList.remove('segment-highlight'), 2200);
        });
      }
    });

    markersById.set(entry.id, marker);
    bounds.push([entry.lat, entry.lng]);
  });

  if (bounds.length === 1) {
    map.setView(bounds[0], 12);
  } else {
    map.fitBounds(bounds, { padding: [36, 36], maxZoom: 14 });
  }

  setTimeout(() => map.invalidateSize(), 60);

  const api = {
    map,
    focusEntry(entryId) {
      const marker = markersById.get(entryId);
      if (!marker) return;
      mapCardEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
      const ll = marker.getLatLng();
      map.flyTo(ll, Math.max(map.getZoom(), 12), { duration: 0.6 });
      setTimeout(() => marker.openPopup(), 350);
    }
  };
  _activeStoryMaps.set(container, api);
  return api;
}

// --- Render Story Feed (shared between trip.html and public story.html) ---
function renderStoryFeed(container, entries, options = {}) {
  const { editable = false, showMap = true, onAdd, onEdit, onDelete } = options;

  destroyStoryMap(container);

  const list = entries || [];
  const geoEntries = list.filter(e => typeof e.lat === 'number' && typeof e.lng === 'number');
  // Assign chronological pin numbers (#1 = oldest geotagged moment)
  const pinNumberById = new Map();
  [...geoEntries].reverse().forEach((e, idx) => pinNumberById.set(e.id, idx + 1));

  let html = '';
  if (editable) {
    html += `
      <div class="story-toolbar">
        <div class="story-toolbar-meta">
          <span class="story-count">${list.length} moment${list.length === 1 ? '' : 's'}${geoEntries.length > 0 ? ` · ${geoEntries.length} pinned on map` : ''}</span>
        </div>
        <button type="button" class="btn btn-primary btn-sm" id="addStoryMomentBtn">+ Add Moment</button>
      </div>`;
  }

  if (list.length === 0) {
    html += `
      <div class="story-empty">
        <div class="story-empty-icon">📸</div>
        <p>${editable
          ? 'No travel moments yet. Capture photos and notes as you go!'
          : 'No travel moments have been posted yet.'}</p>
        ${editable ? '<button type="button" class="btn btn-primary" id="emptyAddStoryBtn">+ Add First Moment</button>' : ''}
      </div>`;
    container.innerHTML = html;
    if (editable && onAdd) {
      container.querySelector('#addStoryMomentBtn')?.addEventListener('click', onAdd);
      container.querySelector('#emptyAddStoryBtn')?.addEventListener('click', onAdd);
    }
    return;
  }

  if (showMap && geoEntries.length > 0) {
    html += `
      <section class="story-map-section" aria-label="Travel Story Map">
        <div class="story-map-header">
          <span class="story-map-title">🗺️ Story Map · ${geoEntries.length} location${geoEntries.length === 1 ? '' : 's'}</span>
          <span class="story-map-hint">Click a pin or moment location to jump between them</span>
        </div>
        <div class="story-map-canvas"></div>
      </section>`;
  }

  html += '<div class="story-feed">';
  for (const entry of list) {
    const photos = entry.photos || [];
    const gridClass = photos.length === 1 ? 'story-photos-1'
      : photos.length === 2 ? 'story-photos-2'
      : 'story-photos-grid';

    const photosHtml = photos.length > 0 ? `
      <div class="story-photos ${gridClass}">
        ${photos.map((p, idx) => `
          <button type="button" class="story-photo-tile" data-entry-id="${esc(entry.id)}" data-photo-idx="${idx}">
            <img src="${esc(p.url)}" alt="${esc(entry.title || 'Travel photo')}" loading="lazy">
          </button>`).join('')}
      </div>` : '';

    const author = entry.author || {};
    const avatarHtml = author.picture_url
      ? `<div class="story-avatar" style="background-image:url(${author.picture_url});background-color:${author.color || '#3B82F6'}"></div>`
      : `<div class="story-avatar" style="background:${author.color || '#3B82F6'}">${travelerInitial(author.name || '?')}</div>`;

    const pinNum = pinNumberById.get(entry.id);
    let locationHtml = '';
    if (pinNum && showMap) {
      const label = entry.location || `${entry.lat.toFixed(4)}, ${entry.lng.toFixed(4)}`;
      locationHtml = `<button type="button" class="story-location-pill story-location-link" data-focus-map="${esc(entry.id)}" title="Show on Story Map">📍 #${pinNum} · ${esc(label)}</button>`;
    } else if (entry.location) {
      locationHtml = `<span class="story-location-pill">📍 ${esc(entry.location)}</span>`;
    }

    const actionsHtml = (editable && entry.is_author) ? `
      <div class="story-card-actions">
        <button type="button" class="story-action-btn story-edit-btn" data-id="${esc(entry.id)}" title="Edit moment">&#9998; Edit</button>
        <button type="button" class="story-action-btn story-action-delete story-delete-btn" data-id="${esc(entry.id)}" title="Delete moment">Delete</button>
      </div>` : '';

    html += `
      <article class="story-card" data-story-id="${esc(entry.id)}">
        <div class="story-card-header">
          ${avatarHtml}
          <div class="story-card-meta">
            <div class="story-card-author">${esc(author.name || 'Traveler')}</div>
            <div class="story-card-sub">
              <span>${esc(formatStoryDate(entry.happened_at))}</span>
              ${locationHtml}
            </div>
          </div>
          ${actionsHtml}
        </div>
        ${photosHtml}
        ${entry.title ? `<h3 class="story-card-title">${esc(entry.title)}</h3>` : ''}
        ${entry.body ? `<p class="story-card-body">${formatStoryBody(entry.body)}</p>` : ''}
      </article>`;
  }
  html += '</div>';

  container.innerHTML = html;

  // Mount connected Story Map if geotagged moments exist
  let storyMapApi = null;
  if (showMap && geoEntries.length > 0) {
    storyMapApi = mountStorySectionMap(container, geoEntries, pinNumberById);
  }

  // Bind card -> map focus links
  container.querySelectorAll('[data-focus-map]').forEach(btn => {
    btn.addEventListener('click', () => {
      if (storyMapApi) storyMapApi.focusEntry(btn.dataset.focusMap);
    });
  });

  // Bind lightbox clicks
  const byId = new Map(list.map(e => [e.id, e]));
  container.querySelectorAll('.story-photo-tile').forEach(btn => {
    btn.addEventListener('click', () => {
      const entry = byId.get(btn.dataset.entryId);
      if (entry) openLightbox(entry.photos, Number(btn.dataset.photoIdx) || 0);
    });
  });

  if (editable) {
    container.querySelector('#addStoryMomentBtn')?.addEventListener('click', () => onAdd && onAdd());
    container.querySelectorAll('.story-edit-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const entry = byId.get(btn.dataset.id);
        if (entry && onEdit) onEdit(entry);
      });
    });
    container.querySelectorAll('.story-delete-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const entry = byId.get(btn.dataset.id);
        if (entry && onDelete) onDelete(entry);
      });
    });
  }
}

function refreshStoryMapSize(container) {
  const api = _activeStoryMaps.get(container);
  if (api && api.map) {
    setTimeout(() => api.map.invalidateSize(), 60);
  }
}
