let tripData = null;
let tripMembers = [];
let editingSegment = null;
let tripMapCtrl = null;
let storyEntries = [];
let storyLoaded = false;
let pendingStoryFiles = [];
let removedStoryPhotoIds = [];
let editingStoryEntry = null;
const tripId = getParam('id');

(async function() {
  if (!tripId) { window.location.href = '/'; return; }
  await ensureAuth();

  tripMapCtrl = createTripMapController({
    switchEl: document.getElementById('viewSwitchBar'),
    timelineEl: document.getElementById('timeline'),
    storyPanelEl: document.getElementById('tripStoryPanel'),
    onStoryActivate: () => {
      if (!storyLoaded) loadStory();
      else refreshStoryMapSize(document.getElementById('tripStoryPanel'));
    },
    mapPanelEl: document.getElementById('tripMapPanel'),
    mapCanvasEl: document.getElementById('tripMapCanvas'),
    statusEl: document.getElementById('tripMapStatus'),
    fetchMapData: () => api(`/trips/${tripId}/map`)
  });

  await loadTrip();

  document.getElementById('addFab').href = `/add.html?tripId=${tripId}`;
  document.getElementById('editTripBtn').addEventListener('click', openEditModal);
  document.getElementById('saveTripBtn').addEventListener('click', saveTrip);
  document.getElementById('deleteTripBtn').addEventListener('click', deleteTrip);
  document.getElementById('shareBtn').addEventListener('click', openShareModal);
  document.getElementById('membersBtn').addEventListener('click', openMembersModal);
  document.getElementById('cancelEditSegBtn').addEventListener('click', closeEditSegModal);
  document.getElementById('saveEditSegBtn').addEventListener('click', saveSegment);
  document.getElementById('cancelStoryBtn').addEventListener('click', closeStoryModal);
  document.getElementById('saveStoryBtn').addEventListener('click', saveStoryMoment);
  document.getElementById('storyPhotoInput').addEventListener('change', handleStoryPhotoSelect);
})();

async function loadTrip() {
  tripData = await api(`/trips/${tripId}`);
  document.title = `${tripData.name} — My Travel IQ`;

  // Show delete button only for owner
  if (tripData.my_role === 'owner') {
    document.getElementById('deleteTripBtn').style.display = '';
  }

  // Load trip members
  try {
    tripMembers = await api(`/trips/${tripId}/members`);
  } catch { tripMembers = []; }

  document.getElementById('tripHeader').innerHTML = `
    <div class="trip-hero">
      <h2 class="trip-hero-name">${esc(tripData.name)}</h2>
      <div class="trip-hero-dates">${formatDateRange(tripData.start_date, tripData.end_date)}</div>
      ${tripData.description ? `<p class="trip-hero-desc">${esc(tripData.description)}</p>` : ''}
    </div>`;

  const switchBar = document.getElementById('viewSwitchBar');
  if (switchBar) {
    switchBar.style.display = '';
  }

  renderTimeline(tripData.segments);
  if (tripMapCtrl) tripMapCtrl.invalidate();
}

function renderDayHeader(dk, isToday = false) {
  const parts = formatDayParts(dk);
  if (!parts) {
    return `<div class="day-header"><div class="day-badge"><span class="day-badge-num">?</span></div><div class="day-label">Unknown date</div></div>`;
  }
  return `
    <div class="day-header">
      <div class="day-badge${isToday ? ' today' : ''}">
        <span class="day-badge-num">${parts.date}</span>
        <span class="day-badge-month">${parts.month}</span>
      </div>
      <div class="day-label">${parts.dayOfWeek}, ${parts.monthFull} ${parts.date}</div>
    </div>`;
}

function renderTimeline(segments) {
  const container = document.getElementById('timeline');

  if (segments.length === 0) {
    container.innerHTML = `
      <div class="empty">
        <p>No bookings yet. Add your first one!</p>
        <a href="/add.html?tripId=${tripId}" class="btn btn-primary">+ Add Booking</a>
      </div>`;
    return;
  }

  const byDate = {};
  const noDate = [];

  for (const seg of segments) {
    const dk = dateKey(seg.start_datetime);
    if (dk) {
      if (!byDate[dk]) byDate[dk] = [];
      byDate[dk].push(seg);
    } else {
      noDate.push(seg);
    }
  }

  // Inject end-event cards for multi-day bookings
  const endEvents = generateEndEvents(segments);
  for (const ev of endEvents) {
    const dk = dateKey(ev.end_datetime);
    if (dk) {
      if (!byDate[dk]) byDate[dk] = [];
      byDate[dk].push(ev);
    }
  }

  // Sort items within each day chronologically
  for (const dk of Object.keys(byDate)) {
    byDate[dk].sort((a, b) => {
      const timeA = a._isEndEvent ? a.end_datetime : (a.start_datetime || '');
      const timeB = b._isEndEvent ? b.end_datetime : (b.start_datetime || '');
      return timeA.localeCompare(timeB);
    });
  }

  let html = '<div class="timeline">';

  const todayKey = new Date().toISOString().slice(0, 10);
  let todayInserted = false;

  const sortedDates = Object.keys(byDate).sort();
  for (const dk of sortedDates) {
    // Insert divider before the first date that is in the future (today has no bookings)
    if (!todayInserted && dk > todayKey) {
      html += '<div class="today-marker">Today</div>';
      todayInserted = true;
    }
    const isToday = dk === todayKey;
    if (isToday) todayInserted = true;
    html += renderDayHeader(dk, isToday);
    for (const item of byDate[dk]) {
      html += item._isEndEvent ? renderEndCard(item) : renderSegmentCard(item);
    }
  }

  // Trip already ended — append today marker after all dates
  if (!todayInserted) {
    html += '<div class="today-marker">Today</div>';
  }

  if (noDate.length > 0) {
    html += `<div class="day-header">
      <div class="day-badge" style="background:var(--other)">
        <span class="day-badge-num" style="font-size:1rem">—</span>
      </div>
      <div class="day-label">Unscheduled</div>
    </div>`;
    for (const seg of noDate) {
      html += renderSegmentCard(seg);
    }
  }

  html += '</div>';
  container.innerHTML = html;

  // Attach handlers
  container.querySelectorAll('.conf-num').forEach(el => {
    el.addEventListener('click', () => copyToClipboard(el.dataset.conf));
  });
  container.querySelectorAll('.edit-seg').forEach(el => {
    el.addEventListener('click', () => {
      const seg = segments.find(s => s.id === el.dataset.id);
      if (seg) openEditSegModal(seg);
    });
  });
  container.querySelectorAll('.delete-seg').forEach(el => {
    el.addEventListener('click', async () => {
      if (!confirm('Delete this booking?')) return;
      await api(`/segments/${el.dataset.id}`, { method: 'DELETE' });
      toast('Deleted');
      await loadTrip();
    });
  });
}

function renderSegmentCard(seg) {
  const timeStr = seg.start_datetime ? formatTime(seg.start_datetime) : '';
  const endTimeStr = seg.end_datetime ? formatTime(seg.end_datetime) : '';
  const timeRange = timeStr && endTimeStr ? `${timeStr} — ${endTimeStr}` :
                    timeStr ? timeStr : '';

  let detailParts = [];
  if (seg.provider) detailParts.push(esc(seg.provider));
  if (seg.start_location && seg.end_location && seg.start_location !== seg.end_location) {
    detailParts.push(`${esc(seg.start_location)} &rarr; ${esc(seg.end_location)}`);
  } else if (seg.start_location) {
    detailParts.push(esc(seg.start_location));
  }

  let confHtml = '';
  if (seg.confirmation_number) {
    confHtml = ` <span class="conf-num" data-conf="${esc(seg.confirmation_number)}" title="Click to copy">${esc(seg.confirmation_number)}</span>`;
  }

  const details = seg.details || {};
  let extraParts = [];
  if (details.flight_number) extraParts.push(details.flight_number);
  if (details.seat) extraParts.push(`Seat ${details.seat}`);
  if (details.room_type) extraParts.push(details.room_type);
  if (details.car_class) extraParts.push(details.car_class);

  let travelersHtml = '';
  if (seg.travelers && seg.travelers.length > 0) {
    travelersHtml = '<div class="traveler-dots">' +
      seg.travelers.map(t => {
        if (t.picture_url) {
          return `<div class="traveler-dot" style="background-image:url(${t.picture_url});background-size:cover;background-color:${t.color}" title="${esc(t.name)}"></div>`;
        }
        return `<div class="traveler-dot" style="background:${t.color}" title="${esc(t.name)}">${travelerInitial(t.name)}</div>`;
      }).join('') + '</div>';
  }

  const typeColor = `var(--${seg.type || 'other'})`;

  return `
    <div class="segment-card" data-segment-id="${seg.id}" style="border-left-color:${typeColor}">
      <div class="segment-header">
        <span class="segment-icon">${segmentIcon(seg.type)}</span>
        <span class="segment-title">${esc(seg.title)}</span>
        ${timeRange ? `<span class="segment-time-badge">${timeRange}</span>` : ''}
        <div class="segment-actions">
          <button class="seg-action seg-action-edit edit-seg" data-id="${seg.id}" title="Edit">&#9998;</button>
          <button class="seg-action seg-action-delete delete-seg" data-id="${seg.id}" title="Delete">&times;</button>
        </div>
      </div>
      <div class="segment-details">
        ${detailParts.join(' &middot; ')}${confHtml}
        ${extraParts.length ? ' &middot; ' + extraParts.join(' &middot; ') : ''}
        ${seg.notes ? `<br><em>${esc(seg.notes)}</em>` : ''}
      </div>
      ${travelersHtml}
    </div>`;
}

function renderEndCard(ev) {
  const endTime = formatTime(ev.end_datetime);
  const label = endEventLabel(ev.type);
  const typeColor = `var(--${ev.type || 'other'})`;

  let locationHtml = '';
  if (ev.end_location) {
    locationHtml = `<div class="segment-details"><span class="end-card-location">${esc(ev.end_location)}</span></div>`;
  }

  let travelersHtml = '';
  if (ev.travelers && ev.travelers.length > 0) {
    travelersHtml = '<div class="traveler-dots">' +
      ev.travelers.map(t =>
        `<div class="traveler-dot" style="background:${t.color}" title="${esc(t.name)}">${travelerInitial(t.name)}</div>`
      ).join('') + '</div>';
  }

  return `
    <div class="segment-card end-card" style="border-left-color:${typeColor}">
      <div class="segment-header">
        <span class="segment-icon">${segmentIcon(ev.type)}</span>
        <span class="segment-title end-card-title">${label} — ${esc(ev.title)}</span>
        ${endTime ? `<span class="segment-time-badge">${endTime}</span>` : ''}
      </div>
      ${locationHtml}
      ${travelersHtml}
    </div>`;
}

// ========================
// Edit Segment Modal
// ========================

function openEditSegModal(seg) {
  editingSegment = seg;

  const typeSelect = document.getElementById('editSegType');
  typeSelect.innerHTML = SEGMENT_TYPES.map(t =>
    `<option value="${t}" ${t === seg.type ? 'selected' : ''}>${segmentLabel(t)}</option>`
  ).join('');

  document.getElementById('editSegId').value = seg.id;
  document.getElementById('editSegTitle').value = seg.title || '';
  document.getElementById('editSegStart').value = dtLocalVal(seg.start_datetime);
  document.getElementById('editSegEnd').value = dtLocalVal(seg.end_datetime);
  document.getElementById('editSegStartLoc').value = seg.start_location || '';
  document.getElementById('editSegEndLoc').value = seg.end_location || '';
  document.getElementById('editSegConf').value = seg.confirmation_number || '';
  document.getElementById('editSegProvider').value = seg.provider || '';
  document.getElementById('editSegNotes').value = seg.notes || '';

  // Show trip members as checkboxes instead of travelers
  const segMemberIds = (seg.travelers || []).map(t => t.id);
  const memberContainer = document.getElementById('editSegMembers');
  if (tripMembers.length > 0) {
    memberContainer.innerHTML = tripMembers.map(m => `
      <label class="traveler-check">
        <input type="checkbox" name="editSegMember" value="${m.id}"
          ${segMemberIds.includes(m.id) ? 'checked' : ''}>
        ${m.picture_url
          ? `<div class="traveler-dot" style="background-image:url(${m.picture_url});background-size:cover;background-color:${m.color};width:16px;height:16px"></div>`
          : `<div class="traveler-dot" style="background:${m.color};width:16px;height:16px;font-size:0.5rem">${travelerInitial(m.name)}</div>`}
        ${esc(m.name)}
      </label>
    `).join('');
  } else {
    memberContainer.innerHTML = '<span style="color:var(--text-secondary);font-size:0.85rem">No members yet</span>';
  }

  document.getElementById('editSegModal').style.display = 'flex';
}

function closeEditSegModal() {
  document.getElementById('editSegModal').style.display = 'none';
  editingSegment = null;
}

async function saveSegment() {
  if (!editingSegment) return;
  const id = document.getElementById('editSegId').value;

  const memberIds = Array.from(
    document.querySelectorAll('[name="editSegMember"]:checked')
  ).map(cb => cb.value);

  const body = {
    type: document.getElementById('editSegType').value,
    title: document.getElementById('editSegTitle').value.trim(),
    start_datetime: isoFromLocal(document.getElementById('editSegStart').value) || null,
    end_datetime: isoFromLocal(document.getElementById('editSegEnd').value) || null,
    timezone: editingSegment.timezone || 'UTC',
    start_location: document.getElementById('editSegStartLoc').value.trim(),
    end_location: document.getElementById('editSegEndLoc').value.trim(),
    confirmation_number: document.getElementById('editSegConf').value.trim(),
    provider: document.getElementById('editSegProvider').value.trim(),
    booking_reference: editingSegment.booking_reference || '',
    details: editingSegment.details || {},
    notes: document.getElementById('editSegNotes').value.trim(),
    member_ids: memberIds
  };

  try {
    await api(`/segments/${id}`, { method: 'PUT', body });
    closeEditSegModal();
    toast('Booking updated');
    await loadTrip();
  } catch (e) {
    toast('Save failed: ' + e.message);
  }
}

// ========================
// Members Modal
// ========================

async function openMembersModal() {
  const modal = document.getElementById('membersModal');
  const content = document.getElementById('membersContent');
  modal.style.display = 'flex';

  const members = await api(`/trips/${tripId}/members`);
  tripMembers = members;
  const currentUser = getCurrentUser();
  const isOwner = tripData.my_role === 'owner';

  let html = '';
  for (const m of members) {
    const isMe = m.id === currentUser?.id;
    html += `
      <div style="display:flex;align-items:center;gap:0.5rem;padding:0.5rem 0;border-bottom:1px solid var(--border)">
        ${m.picture_url
          ? `<div class="traveler-dot" style="background-image:url(${m.picture_url});background-size:cover;background-color:${m.color}"></div>`
          : `<div class="traveler-dot" style="background:${m.color}">${travelerInitial(m.name)}</div>`}
        <span style="flex:1;font-weight:600">${esc(m.name)}</span>
        <span style="font-size:0.75rem;color:var(--text-secondary);font-weight:600">
          ${m.role === 'owner' ? 'Owner' : 'Member'}${isMe ? ' (you)' : ''}
        </span>
        ${isOwner && !isMe ? `<button class="btn-icon" onclick="removeMember('${m.id}')" title="Remove">&times;</button>` : ''}
      </div>`;
  }

  html += `<p style="margin-top:1rem;font-size:0.8rem;color:var(--text-secondary)">
    Share a link to invite members to this trip.
  </p>`;

  content.innerHTML = html;
}

async function removeMember(userId) {
  if (!confirm('Remove this member from the trip?')) return;
  await api(`/trips/${tripId}/members/${userId}`, { method: 'DELETE' });
  toast('Member removed');
  await openMembersModal();
  await loadTrip();
}

// ========================
// Trip Edit / Delete / Share
// ========================

function openEditModal() {
  document.getElementById('editTripName').value = tripData.name;
  document.getElementById('editTripDesc').value = tripData.description || '';
  document.getElementById('editTripModal').style.display = 'flex';
}

async function saveTrip() {
  const name = document.getElementById('editTripName').value.trim();
  if (!name) return;
  await api(`/trips/${tripId}`, {
    method: 'PUT',
    body: {
      name,
      description: document.getElementById('editTripDesc').value.trim(),
      start_date: tripData.start_date,
      end_date: tripData.end_date
    }
  });
  document.getElementById('editTripModal').style.display = 'none';
  toast('Trip updated');
  await loadTrip();
}

async function deleteTrip() {
  if (!confirm('Delete this entire trip and all its bookings?')) return;
  await api(`/trips/${tripId}`, { method: 'DELETE' });
  window.location.href = '/';
}

async function openShareModal() {
  const modal = document.getElementById('shareModal');
  const content = document.getElementById('shareContent');
  modal.style.display = 'flex';

  const shares = await api(`/shares/trip/${tripId}`);
  const storyShares = shares.filter(s => s.scope === 'story');
  const itineraryShares = shares.filter(s => s.scope !== 'story');

  const renderShareRows = (list, path) => list.map(s => {
    const url = `${window.location.origin}${path}?token=${s.token}`;
    return `<div class="share-link-row">
      <input type="text" value="${url}" readonly onclick="this.select()">
      <button type="button" class="btn btn-sm btn-secondary" onclick="copyToClipboard('${url}')">Copy</button>
      <button type="button" class="btn btn-sm btn-danger" onclick="revokeShare('${s.id}')">Revoke</button>
    </div>`;
  }).join('');

  let html = `
    <div class="share-section">
      <div class="share-section-title">📸 Public Travel Story</div>
      <p class="share-section-desc">Anyone with this link can view your photos &amp; notes without signing in. Flights, hotels, and confirmation numbers stay private.</p>
      ${renderShareRows(storyShares, '/story.html')}
      <button type="button" class="btn btn-primary btn-sm" id="createStoryShareBtn">Generate Story Link</button>
    </div>
    <hr class="share-divider">
    <div class="share-section">
      <div class="share-section-title">✈️ Full Trip &amp; Collaborate</div>
      <p class="share-section-desc">Lets others view the full itinerary and join this trip as a collaborator.</p>
      ${renderShareRows(itineraryShares, '/share.html')}
      <button type="button" class="btn btn-secondary btn-sm" id="createShareBtn">Generate Itinerary Link</button>
    </div>`;

  content.innerHTML = html;

  document.getElementById('createStoryShareBtn').addEventListener('click', async () => {
    await api('/shares', { method: 'POST', body: { trip_id: tripId, scope: 'story' } });
    toast('Public story link created');
    await openShareModal();
  });

  document.getElementById('createShareBtn').addEventListener('click', async () => {
    await api('/shares', { method: 'POST', body: { trip_id: tripId, scope: 'itinerary' } });
    toast('Itinerary share link created');
    await openShareModal();
  });
}

async function revokeShare(id) {
  await api(`/shares/${id}`, { method: 'DELETE' });
  toast('Share link revoked');
  await openShareModal();
}

// ========================
// Travel Story
// ========================

async function loadStory() {
  const panel = document.getElementById('tripStoryPanel');
  if (!panel) return;
  panel.innerHTML = '<div class="loading"><span class="spinner"></span> Loading travel story...</div>';
  try {
    storyEntries = await api(`/stories/trip/${tripId}`);
    storyLoaded = true;
    renderStoryPanel();
  } catch (e) {
    panel.innerHTML = `<div class="story-empty"><p>Failed to load travel story: ${esc(e.message)}</p></div>`;
  }
}

function renderStoryPanel() {
  const panel = document.getElementById('tripStoryPanel');
  renderStoryFeed(panel, storyEntries, {
    editable: true,
    onAdd: () => openStoryModal(null),
    onEdit: (entry) => openStoryModal(entry),
    onDelete: async (entry) => {
      if (!confirm('Delete this travel moment and its photos?')) return;
      await api(`/stories/${entry.id}`, { method: 'DELETE' });
      toast('Moment deleted');
      await loadStory();
    }
  });
}

function localNowInputVal() {
  const d = new Date();
  const pad = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function openStoryModal(entry) {
  editingStoryEntry = entry || null;
  pendingStoryFiles = [];
  removedStoryPhotoIds = [];

  document.getElementById('storyModalTitle').textContent = entry ? 'Edit Travel Moment' : 'Add Travel Moment';
  document.getElementById('storyEntryId').value = entry ? entry.id : '';
  document.getElementById('storyTitleInput').value = entry ? (entry.title || '') : '';
  document.getElementById('storyBodyInput').value = entry ? (entry.body || '') : '';
  document.getElementById('storyDateInput').value = entry ? dtLocalVal(entry.happened_at) : localNowInputVal();
  document.getElementById('storyLocationInput').value = entry ? (entry.location || '') : '';
  document.getElementById('storyLat').value = (entry && entry.lat != null) ? String(entry.lat) : '';
  document.getElementById('storyLng').value = (entry && entry.lng != null) ? String(entry.lng) : '';
  document.getElementById('storyPhotoInput').value = '';

  const gpsHint = document.getElementById('storyGpsHint');
  if (entry && entry.lat != null && entry.lng != null) {
    gpsHint.textContent = `📍 GPS pinned (${entry.lat.toFixed(4)}, ${entry.lng.toFixed(4)})`;
    gpsHint.style.display = 'block';
  } else {
    gpsHint.style.display = 'none';
  }

  renderStoryPhotoPreviews();
  document.getElementById('storyModal').style.display = 'flex';
}

function closeStoryModal() {
  document.getElementById('storyModal').style.display = 'none';
  pendingStoryFiles.forEach(item => URL.revokeObjectURL(item.previewUrl));
  pendingStoryFiles = [];
  removedStoryPhotoIds = [];
  editingStoryEntry = null;
}

async function handleStoryPhotoSelect(e) {
  const files = Array.from(e.target.files || []);
  if (files.length === 0) return;

  let dateAutoFilled = !!editingStoryEntry || pendingStoryFiles.length > 0;

  for (const file of files) {
    const needDate = !dateAutoFilled;
    const needGps = !document.getElementById('storyLat').value || !document.getElementById('storyLng').value;
    if (needDate || needGps) {
      const exif = await readPhotoExif(file);
      if (exif.happenedAt && needDate) {
        document.getElementById('storyDateInput').value = exif.happenedAt;
        dateAutoFilled = true;
      }
      if (exif.lat != null && exif.lng != null && needGps) {
        document.getElementById('storyLat').value = String(exif.lat);
        document.getElementById('storyLng').value = String(exif.lng);
        const gpsHint = document.getElementById('storyGpsHint');
        gpsHint.textContent = `📍 GPS extracted from photo (${exif.lat.toFixed(4)}, ${exif.lng.toFixed(4)})`;
        gpsHint.style.display = 'block';
      }
    }
    pendingStoryFiles.push({
      file,
      previewUrl: URL.createObjectURL(file)
    });
  }

  e.target.value = '';
  renderStoryPhotoPreviews();
}

function renderStoryPhotoPreviews() {
  const wrap = document.getElementById('storyPhotoPreviews');
  const existingPhotos = (editingStoryEntry?.photos || []).filter(p => !removedStoryPhotoIds.includes(p.id));

  let html = '';
  for (const p of existingPhotos) {
    html += `
      <div class="story-preview-thumb">
        <img src="${esc(p.url)}" alt="">
        <button type="button" class="story-preview-remove" data-remove-existing="${esc(p.id)}" title="Remove">&times;</button>
      </div>`;
  }
  pendingStoryFiles.forEach((item, idx) => {
    html += `
      <div class="story-preview-thumb">
        <img src="${item.previewUrl}" alt="">
        <button type="button" class="story-preview-remove" data-remove-pending="${idx}" title="Remove">&times;</button>
      </div>`;
  });

  wrap.innerHTML = html;

  wrap.querySelectorAll('[data-remove-existing]').forEach(btn => {
    btn.addEventListener('click', () => {
      removedStoryPhotoIds.push(btn.dataset.removeExisting);
      renderStoryPhotoPreviews();
    });
  });
  wrap.querySelectorAll('[data-remove-pending]').forEach(btn => {
    btn.addEventListener('click', () => {
      const idx = Number(btn.dataset.removePending);
      const [removed] = pendingStoryFiles.splice(idx, 1);
      if (removed) URL.revokeObjectURL(removed.previewUrl);
      renderStoryPhotoPreviews();
    });
  });
}

async function saveStoryMoment() {
  const saveBtn = document.getElementById('saveStoryBtn');
  const title = document.getElementById('storyTitleInput').value.trim();
  const body = document.getElementById('storyBodyInput').value.trim();
  const happenedAt = isoFromLocal(document.getElementById('storyDateInput').value) || new Date().toISOString().slice(0, 19);
  const location = document.getElementById('storyLocationInput').value.trim();
  const lat = document.getElementById('storyLat').value;
  const lng = document.getElementById('storyLng').value;

  const existingRemaining = (editingStoryEntry?.photos || []).filter(p => !removedStoryPhotoIds.includes(p.id)).length;
  if (!title && !body && pendingStoryFiles.length === 0 && existingRemaining === 0) {
    toast('Add a photo, headline, or note first');
    return;
  }

  saveBtn.disabled = true;
  saveBtn.textContent = pendingStoryFiles.length > 0 ? 'Uploading...' : 'Saving...';

  try {
    const formData = new FormData();
    formData.append('title', title);
    formData.append('body', body);
    formData.append('happened_at', happenedAt);
    formData.append('location', location);
    if (lat) formData.append('lat', lat);
    if (lng) formData.append('lng', lng);
    if (editingStoryEntry && removedStoryPhotoIds.length > 0) {
      formData.append('remove_photo_ids', JSON.stringify(removedStoryPhotoIds));
    }

    for (const item of pendingStoryFiles) {
      const compressed = await compressImageFile(item.file);
      formData.append('photos', compressed, compressed.name || 'photo.jpg');
    }

    if (editingStoryEntry) {
      await api(`/stories/${editingStoryEntry.id}`, { method: 'PUT', body: formData });
      toast('Moment updated');
    } else {
      await api(`/stories/trip/${tripId}`, { method: 'POST', body: formData });
      toast('Moment added');
    }

    closeStoryModal();
    await loadStory();
  } catch (e) {
    toast('Save failed: ' + e.message);
  } finally {
    saveBtn.disabled = false;
    saveBtn.textContent = 'Save Moment';
  }
}
