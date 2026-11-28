import { Hono } from 'hono';
import { geocodeLocations } from '../services/trip-map.js';

const app = new Hono();

const ALLOWED_IMAGE_TYPES = new Map([
  ['image/jpeg', 'jpg'],
  ['image/jpg', 'jpg'],
  ['image/png', 'png'],
  ['image/webp', 'webp'],
  ['image/gif', 'gif']
]);
const MAX_PHOTO_BYTES = 10 * 1024 * 1024; // 10 MB safety cap
const MAX_PHOTOS_PER_ENTRY = 10;

async function verifyMembership(db, tripId, userId) {
  return db.prepare(
    'SELECT role FROM trip_members WHERE trip_id = ? AND user_id = ?'
  ).bind(tripId, userId).first();
}

function parseOptionalNumber(val) {
  if (val === null || val === undefined || val === '') return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

export async function fetchTripStoryEntries(db, tripId, photoUrlBuilder, currentUserId = null) {
  const { results: entries } = await db.prepare(
    `SELECT e.*, u.name AS author_name, u.picture_url AS author_picture_url, u.color AS author_color
     FROM story_entries e
     LEFT JOIN users u ON u.id = e.user_id
     WHERE e.trip_id = ?
     ORDER BY e.happened_at DESC, e.created_at DESC`
  ).bind(tripId).all();

  if (!entries || entries.length === 0) return [];

  const { results: photos } = await db.prepare(
    `SELECT p.* FROM story_photos p
     JOIN story_entries e ON e.id = p.entry_id
     WHERE e.trip_id = ?
     ORDER BY p.sort_order ASC, p.created_at ASC`
  ).bind(tripId).all();

  const photosByEntry = new Map();
  for (const p of (photos || [])) {
    if (!photosByEntry.has(p.entry_id)) photosByEntry.set(p.entry_id, []);
    photosByEntry.get(p.entry_id).push({
      id: p.id,
      caption: p.caption || '',
      sort_order: p.sort_order,
      url: photoUrlBuilder(p.id)
    });
  }

  return entries.map(e => ({
    id: e.id,
    trip_id: e.trip_id,
    title: e.title,
    body: e.body,
    happened_at: e.happened_at,
    location: e.location,
    lat: e.lat,
    lng: e.lng,
    created_at: e.created_at,
    updated_at: e.updated_at,
    is_author: currentUserId ? e.user_id === currentUserId : false,
    author: {
      name: e.author_name || 'Traveler',
      picture_url: e.author_picture_url || '',
      color: e.author_color || '#3B82F6'
    },
    photos: photosByEntry.get(e.id) || []
  }));
}

async function resolveCoordinates(db, location, lat, lng) {
  if (lat !== null && lng !== null) return { lat, lng };
  const loc = (location || '').trim();
  if (!loc) return { lat: null, lng: null };
  const coordsMap = await geocodeLocations(db, [loc], 1);
  const hit = coordsMap.get(loc.toUpperCase());
  return hit ? { lat: hit.lat, lng: hit.lng } : { lat: null, lng: null };
}

async function uploadStoryPhotos(env, tripId, entryId, files, startOrder = 0) {
  const uploaded = [];
  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    if (!file || typeof file === 'string' || !file.size) continue;
    const contentType = (file.type || 'image/jpeg').toLowerCase();
    const ext = ALLOWED_IMAGE_TYPES.get(contentType);
    if (!ext) {
      throw new Error(`Unsupported image type: ${contentType}`);
    }
    if (file.size > MAX_PHOTO_BYTES) {
      throw new Error('Each photo must be under 10 MB');
    }

    const photoId = crypto.randomUUID();
    const r2Key = `stories/${tripId}/${entryId}/${photoId}.${ext}`;
    const bytes = await file.arrayBuffer();

    await env.R2.put(r2Key, bytes, {
      httpMetadata: { contentType }
    });

    await env.DB.prepare(
      `INSERT INTO story_photos (id, entry_id, r2_key, content_type, caption, sort_order)
       VALUES (?, ?, ?, ?, '', ?)`
    ).bind(photoId, entryId, r2Key, contentType, startOrder + uploaded.length).run();

    uploaded.push({
      id: photoId,
      caption: '',
      sort_order: startOrder + uploaded.length,
      url: `/api/stories/photos/${photoId}`
    });
  }
  return uploaded;
}

// List story entries for a trip
app.get('/trip/:tripId', async (c) => {
  const user = c.get('user');
  const tripId = c.req.param('tripId');

  const membership = await verifyMembership(c.env.DB, tripId, user.id);
  if (!membership) return c.json({ error: 'Trip not found' }, 404);

  const entries = await fetchTripStoryEntries(
    c.env.DB,
    tripId,
    (photoId) => `/api/stories/photos/${photoId}`,
    user.id
  );
  return c.json(entries);
});

// Create a story entry (supports multipart/form-data with photos or JSON)
app.post('/trip/:tripId', async (c) => {
  const user = c.get('user');
  const tripId = c.req.param('tripId');

  const membership = await verifyMembership(c.env.DB, tripId, user.id);
  if (!membership) return c.json({ error: 'Trip not found' }, 404);

  const contentType = c.req.header('Content-Type') || '';
  let title = '';
  let body = '';
  let happenedAt = '';
  let location = '';
  let lat = null;
  let lng = null;
  let photoFiles = [];

  if (contentType.includes('multipart/form-data')) {
    const formData = await c.req.formData();
    title = String(formData.get('title') || '').trim();
    body = String(formData.get('body') || '').trim();
    happenedAt = String(formData.get('happened_at') || '').trim();
    location = String(formData.get('location') || '').trim();
    lat = parseOptionalNumber(formData.get('lat'));
    lng = parseOptionalNumber(formData.get('lng'));
    photoFiles = formData.getAll('photos').filter(f => f && typeof f !== 'string' && f.size > 0);
  } else {
    const data = await c.req.json().catch(() => ({}));
    title = String(data.title || '').trim();
    body = String(data.body || '').trim();
    happenedAt = String(data.happened_at || '').trim();
    location = String(data.location || '').trim();
    lat = parseOptionalNumber(data.lat);
    lng = parseOptionalNumber(data.lng);
  }

  if (!title && !body && photoFiles.length === 0) {
    return c.json({ error: 'Add a title, note, or at least one photo' }, 400);
  }
  if (photoFiles.length > MAX_PHOTOS_PER_ENTRY) {
    return c.json({ error: `Up to ${MAX_PHOTOS_PER_ENTRY} photos per moment` }, 400);
  }

  const finalHappenedAt = happenedAt || new Date().toISOString().slice(0, 19);
  const coords = await resolveCoordinates(c.env.DB, location, lat, lng);
  const entryId = crypto.randomUUID();

  await c.env.DB.prepare(
    `INSERT INTO story_entries (id, trip_id, user_id, title, body, happened_at, location, lat, lng)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(entryId, tripId, user.id, title, body, finalHappenedAt, location, coords.lat, coords.lng).run();

  try {
    await uploadStoryPhotos(c.env, tripId, entryId, photoFiles, 0);
  } catch (err) {
    // Roll back entry if photo upload failed validation
    await c.env.DB.prepare('DELETE FROM story_entries WHERE id = ?').bind(entryId).run();
    return c.json({ error: err.message }, 400);
  }

  const entries = await fetchTripStoryEntries(
    c.env.DB,
    tripId,
    (photoId) => `/api/stories/photos/${photoId}`,
    user.id
  );
  const created = entries.find(e => e.id === entryId);
  return c.json(created, 201);
});

// Update a story entry (metadata, remove photos, and/or add photos)
app.put('/:entryId', async (c) => {
  const user = c.get('user');
  const entryId = c.req.param('entryId');

  const existing = await c.env.DB.prepare(
    'SELECT * FROM story_entries WHERE id = ?'
  ).bind(entryId).first();
  if (!existing) return c.json({ error: 'Story entry not found' }, 404);

  const membership = await verifyMembership(c.env.DB, existing.trip_id, user.id);
  if (!membership) return c.json({ error: 'Story entry not found' }, 404);
  if (existing.user_id !== user.id) {
    return c.json({ error: 'Only the author can edit this moment' }, 403);
  }

  const contentType = c.req.header('Content-Type') || '';
  let title = existing.title;
  let body = existing.body;
  let happenedAt = existing.happened_at;
  let location = existing.location;
  let lat = existing.lat;
  let lng = existing.lng;
  let removePhotoIds = [];
  let newPhotoFiles = [];

  if (contentType.includes('multipart/form-data')) {
    const formData = await c.req.formData();
    if (formData.has('title')) title = String(formData.get('title') || '').trim();
    if (formData.has('body')) body = String(formData.get('body') || '').trim();
    if (formData.has('happened_at')) happenedAt = String(formData.get('happened_at') || '').trim() || existing.happened_at;
    if (formData.has('location')) location = String(formData.get('location') || '').trim();
    if (formData.has('lat')) lat = parseOptionalNumber(formData.get('lat'));
    if (formData.has('lng')) lng = parseOptionalNumber(formData.get('lng'));
    if (formData.has('remove_photo_ids')) {
      try {
        const parsed = JSON.parse(String(formData.get('remove_photo_ids') || '[]'));
        if (Array.isArray(parsed)) removePhotoIds = parsed;
      } catch {}
    }
    newPhotoFiles = formData.getAll('photos').filter(f => f && typeof f !== 'string' && f.size > 0);
  } else {
    const data = await c.req.json().catch(() => ({}));
    if (data.title !== undefined) title = String(data.title || '').trim();
    if (data.body !== undefined) body = String(data.body || '').trim();
    if (data.happened_at !== undefined && data.happened_at) happenedAt = String(data.happened_at).trim();
    if (data.location !== undefined) location = String(data.location || '').trim();
    if (data.lat !== undefined) lat = parseOptionalNumber(data.lat);
    if (data.lng !== undefined) lng = parseOptionalNumber(data.lng);
    if (Array.isArray(data.remove_photo_ids)) removePhotoIds = data.remove_photo_ids;
  }

  // Re-geocode if location changed and explicit coordinates were not supplied
  const locationChanged = location !== existing.location;
  const coords = (locationChanged && lat === existing.lat && lng === existing.lng)
    ? await resolveCoordinates(c.env.DB, location, null, null)
    : await resolveCoordinates(c.env.DB, location, lat, lng);

  // Delete removed photos from R2 and DB
  if (removePhotoIds.length > 0) {
    const { results: currentPhotos } = await c.env.DB.prepare(
      'SELECT id, r2_key FROM story_photos WHERE entry_id = ?'
    ).bind(entryId).all();
    const toRemove = (currentPhotos || []).filter(p => removePhotoIds.includes(p.id));
    for (const photo of toRemove) {
      await c.env.R2.delete(photo.r2_key).catch(() => {});
      await c.env.DB.prepare('DELETE FROM story_photos WHERE id = ?').bind(photo.id).run();
    }
  }

  // Check remaining + new photo count
  const countRow = await c.env.DB.prepare(
    'SELECT COUNT(*) AS cnt, COALESCE(MAX(sort_order), -1) AS max_order FROM story_photos WHERE entry_id = ?'
  ).bind(entryId).first();
  const remainingCount = countRow?.cnt || 0;
  const nextOrder = (countRow?.max_order ?? -1) + 1;

  if (remainingCount + newPhotoFiles.length > MAX_PHOTOS_PER_ENTRY) {
    return c.json({ error: `Up to ${MAX_PHOTOS_PER_ENTRY} photos per moment` }, 400);
  }

  if (newPhotoFiles.length > 0) {
    try {
      await uploadStoryPhotos(c.env, existing.trip_id, entryId, newPhotoFiles, nextOrder);
    } catch (err) {
      return c.json({ error: err.message }, 400);
    }
  }

  await c.env.DB.prepare(
    `UPDATE story_entries
     SET title = ?, body = ?, happened_at = ?, location = ?, lat = ?, lng = ?, updated_at = datetime('now')
     WHERE id = ?`
  ).bind(title, body, happenedAt, location, coords.lat, coords.lng, entryId).run();

  const entries = await fetchTripStoryEntries(
    c.env.DB,
    existing.trip_id,
    (photoId) => `/api/stories/photos/${photoId}`,
    user.id
  );
  const updated = entries.find(e => e.id === entryId);
  return c.json(updated);
});

// Delete a story entry and all its photos from R2
app.delete('/:entryId', async (c) => {
  const user = c.get('user');
  const entryId = c.req.param('entryId');

  const existing = await c.env.DB.prepare(
    'SELECT id, trip_id, user_id FROM story_entries WHERE id = ?'
  ).bind(entryId).first();
  if (!existing) return c.json({ error: 'Story entry not found' }, 404);

  const membership = await verifyMembership(c.env.DB, existing.trip_id, user.id);
  if (!membership) return c.json({ error: 'Story entry not found' }, 404);
  if (existing.user_id !== user.id) {
    return c.json({ error: 'Only the author can delete this moment' }, 403);
  }

  const { results: photos } = await c.env.DB.prepare(
    'SELECT r2_key FROM story_photos WHERE entry_id = ?'
  ).bind(entryId).all();

  for (const photo of (photos || [])) {
    await c.env.R2.delete(photo.r2_key).catch(() => {});
  }

  await c.env.DB.prepare('DELETE FROM story_entries WHERE id = ?').bind(entryId).run();
  return c.json({ ok: true });
});

// Serve a story photo to authenticated trip members
app.get('/photos/:photoId', async (c) => {
  const user = c.get('user');
  const photoId = c.req.param('photoId');

  const photo = await c.env.DB.prepare(
    `SELECT p.r2_key, p.content_type, e.trip_id
     FROM story_photos p
     JOIN story_entries e ON e.id = p.entry_id
     WHERE p.id = ?`
  ).bind(photoId).first();
  if (!photo) return c.json({ error: 'Photo not found' }, 404);

  const membership = await verifyMembership(c.env.DB, photo.trip_id, user.id);
  if (!membership) return c.json({ error: 'Photo not found' }, 404);

  const obj = await c.env.R2.get(photo.r2_key);
  if (!obj) return c.json({ error: 'Photo not found' }, 404);

  return new Response(obj.body, {
    headers: {
      'Content-Type': photo.content_type || obj.httpMetadata?.contentType || 'image/jpeg',
      'Cache-Control': 'private, max-age=31536000, immutable'
    }
  });
});

export { app as storiesRoutes };
