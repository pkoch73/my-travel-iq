// Public read-only Travel Story page (no login required, never exposes bookings)

(async function() {
  const token = getParam('token');
  const container = document.getElementById('app');

  if (!token) {
    container.innerHTML = '<div class="empty"><p>Invalid story link.</p></div>';
    return;
  }

  try {
    const res = await fetch(`/api/shared/${encodeURIComponent(token)}/story`);
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      container.innerHTML = `<div class="empty"><p>${esc(err.error || 'Travel story not found or link revoked.')}</p></div>`;
      return;
    }

    const story = await res.json();
    document.title = `${story.name} — Travel Story`;
    renderPublicStory(container, story);
  } catch {
    container.innerHTML = '<div class="empty"><p>Failed to load travel story.</p></div>';
  }
})();

function renderPublicStory(container, story) {
  const entries = story.entries || [];

  container.innerHTML = `
    <div class="share-banner">Travel Story by ${esc(story.shared_by)}</div>
    <div class="trip-hero">
      <h2 class="trip-hero-name">${esc(story.name)}</h2>
      <div class="trip-hero-dates">${formatDateRange(story.start_date, story.end_date)}</div>
      ${story.description ? `<p class="trip-hero-desc">${esc(story.description)}</p>` : ''}
    </div>
    <div id="publicStoryFeed"></div>`;

  const feedEl = document.getElementById('publicStoryFeed');
  renderStoryFeed(feedEl, entries, { editable: false, showMap: true });
}
