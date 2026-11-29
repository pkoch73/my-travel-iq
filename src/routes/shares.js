import { Hono } from 'hono';
import { buildTripMapData } from '../services/trip-map.js';
import { fetchTripStoryEntries } from './stories.js';

const app = new Hono();

// Generate a share link for a trip (scope: 'itinerary' or 'story')
app.post('/', async (c) => {
  const user = c.get('user');
  const body = await c.req.json();
  const { trip_id } = body;
  const scope = body.scope === 'story' ? 'story' : 'itinerary';

  // Verify membership
  const membership = await c.env.DB.prepare(
    'SELECT role FROM trip_members WHERE trip_id = ? AND user_id = ?'
  ).bind(trip_id, user.id).first();
  if (!membership) return c.json({ error: 'Trip not found' }, 404);

  const id = crypto.randomUUID();
  // Short token for URL-friendly share links
  const token = crypto.randomUUID().slice(0, 12);

  await c.env.DB.prepare(
    'INSERT INTO shares (id, trip_id, token, scope, created_by) VALUES (?, ?, ?, ?, ?)'
  ).bind(id, trip_id, token, scope, user.id).run();

  return c.json({ id, token, scope }, 201);
});

// List shares for a trip
app.get('/trip/:tripId', async (c) => {
  const user = c.get('user');
  const tripId = c.req.param('tripId');

  // Verify membership
  const membership = await c.env.DB.prepare(
    'SELECT role FROM trip_members WHERE trip_id = ? AND user_id = ?'
  ).bind(tripId, user.id).first();
  if (!membership) return c.json({ error: 'Trip not found' }, 404);

  const { results } = await c.env.DB.prepare(
    'SELECT * FROM shares WHERE trip_id = ? AND is_active = 1 ORDER BY created_at DESC'
  ).bind(tripId).all();

  return c.json(results);
});

// Revoke a share
app.delete('/:id', async (c) => {
  const user = c.get('user');
  const shareId = c.req.param('id');

  // Verify the share exists and user is a member of the trip
  const share = await c.env.DB.prepare('SELECT trip_id FROM shares WHERE id = ?').bind(shareId).first();
  if (!share) return c.json({ error: 'Not found' }, 404);

  const membership = await c.env.DB.prepare(
    'SELECT role FROM trip_members WHERE trip_id = ? AND user_id = ?'
  ).bind(share.trip_id, user.id).first();
  if (!membership) return c.json({ error: 'Not found' }, 404);

  await c.env.DB.prepare(
    'UPDATE shares SET is_active = 0 WHERE id = ?'
  ).bind(shareId).run();

  return c.json({ ok: true });
});

export { app as sharesRoutes };

// Public routes (no auth required)
const publicApp = new Hono();

publicApp.get('/:token', async (c) => {
  const token = c.req.param('token');

  const share = await c.env.DB.prepare(
    'SELECT * FROM shares WHERE token = ? AND is_active = 1'
  ).bind(token).first();
  if (!share) return c.json({ error: 'Share not found or expired' }, 404);

  // Story-only links must never expose private bookings/itinerary details
  if (share.scope === 'story') {
    return c.json({ error: 'This link only shares the travel story' }, 404);
  }

  if (share.expires_at && new Date(share.expires_at) < new Date()) {
    return c.json({ error: 'Share link expired' }, 410);
  }

  // Fetch trip
  const trip = await c.env.DB.prepare('SELECT * FROM trips WHERE id = ?').bind(share.trip_id).first();
  if (!trip) return c.json({ error: 'Trip not found' }, 404);

  // Fetch segments
  const { results: segments } = await c.env.DB.prepare(
    'SELECT * FROM segments WHERE trip_id = ? ORDER BY start_datetime ASC, sort_order ASC'
  ).bind(share.trip_id).all();

  // Fetch traveler links (legacy)
  const { results: travelerLinks } = await c.env.DB.prepare(
    `SELECT st.segment_id, t.id, t.name, t.color FROM segment_travelers st
     JOIN travelers t ON t.id = st.traveler_id
     WHERE st.segment_id IN (SELECT id FROM segments WHERE trip_id = ?)`
  ).bind(share.trip_id).all();

  // Fetch member links
  const { results: memberLinks } = await c.env.DB.prepare(
    `SELECT sm.segment_id, u.id, u.name, u.color, u.picture_url FROM segment_members sm
     JOIN users u ON u.id = sm.user_id
     WHERE sm.segment_id IN (SELECT id FROM segments WHERE trip_id = ?)`
  ).bind(share.trip_id).all();

  const travelersBySegment = {};
  for (const link of travelerLinks) {
    if (!travelersBySegment[link.segment_id]) travelersBySegment[link.segment_id] = [];
    travelersBySegment[link.segment_id].push({ id: link.id, name: link.name, color: link.color });
  }
  for (const link of memberLinks) {
    if (!travelersBySegment[link.segment_id]) travelersBySegment[link.segment_id] = [];
    const exists = travelersBySegment[link.segment_id].some(t => t.id === link.id);
    if (!exists) {
      travelersBySegment[link.segment_id].push({
        id: link.id, name: link.name, color: link.color, picture_url: link.picture_url
      });
    }
  }

  const enrichedSegments = segments.map(seg => ({
    ...seg,
    details: JSON.parse(seg.details || '{}'),
    travelers: travelersBySegment[seg.id] || []
  }));

  // Get sharer name
  const sharer = await c.env.DB.prepare('SELECT name FROM users WHERE id = ?').bind(share.created_by).first();

  return c.json({
    ...trip,
    segments: enrichedSegments,
    shared_by: sharer?.name || 'Someone'
  });
});

publicApp.get('/:token/map', async (c) => {
  const token = c.req.param('token');

  const share = await c.env.DB.prepare(
    'SELECT * FROM shares WHERE token = ? AND is_active = 1'
  ).bind(token).first();
  if (!share || share.scope === 'story') return c.json({ error: 'Share not found or expired' }, 404);

  if (share.expires_at && new Date(share.expires_at) < new Date()) {
    return c.json({ error: 'Share link expired' }, 410);
  }

  const { results: segments } = await c.env.DB.prepare(
    'SELECT * FROM segments WHERE trip_id = ? ORDER BY start_datetime ASC, sort_order ASC'
  ).bind(share.trip_id).all();

  const mapData = await buildTripMapData(c.env.DB, segments);
  return c.json(mapData);
});

// Public read-only Travel Story (no auth, no bookings/confirmations)
publicApp.get('/:token/story', async (c) => {
  const token = c.req.param('token');

  const share = await c.env.DB.prepare(
    'SELECT * FROM shares WHERE token = ? AND is_active = 1'
  ).bind(token).first();
  if (!share) return c.json({ error: 'Story not found or link revoked' }, 404);

  if (share.expires_at && new Date(share.expires_at) < new Date()) {
    return c.json({ error: 'Story link expired' }, 410);
  }

  const trip = await c.env.DB.prepare(
    'SELECT id, name, description, start_date, end_date FROM trips WHERE id = ?'
  ).bind(share.trip_id).first();
  if (!trip) return c.json({ error: 'Trip not found' }, 404);

  const sharer = await c.env.DB.prepare(
    'SELECT name FROM users WHERE id = ?'
  ).bind(share.created_by).first();

  const entries = await fetchTripStoryEntries(
    c.env.DB,
    share.trip_id,
    (photoId) => `/api/shared/${token}/photos/${photoId}`
  );

  return c.json({
    id: trip.id,
    name: trip.name,
    description: trip.description,
    start_date: trip.start_date,
    end_date: trip.end_date,
    shared_by: sharer?.name || 'Someone',
    entries
  });
});

// Public story photo stream (scoped strictly to the shared trip)
publicApp.get('/:token/photos/:photoId', async (c) => {
  const token = c.req.param('token');
  const photoId = c.req.param('photoId');

  const share = await c.env.DB.prepare(
    'SELECT trip_id, expires_at FROM shares WHERE token = ? AND is_active = 1'
  ).bind(token).first();
  if (!share) return c.json({ error: 'Not found' }, 404);

  if (share.expires_at && new Date(share.expires_at) < new Date()) {
    return c.json({ error: 'Link expired' }, 410);
  }

  const photo = await c.env.DB.prepare(
    `SELECT p.r2_key, p.content_type
     FROM story_photos p
     JOIN story_entries e ON e.id = p.entry_id
     WHERE p.id = ? AND e.trip_id = ?`
  ).bind(photoId, share.trip_id).first();
  if (!photo) return c.json({ error: 'Photo not found' }, 404);

  const obj = await c.env.R2.get(photo.r2_key);
  if (!obj) return c.json({ error: 'Photo not found' }, 404);

  return new Response(obj.body, {
    headers: {
      'Content-Type': photo.content_type || obj.httpMetadata?.contentType || 'image/jpeg',
      'Cache-Control': 'public, max-age=31536000, immutable'
    }
  });
});

export { publicApp as publicShareRoutes };
