export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/api/')) {
      return handleAPI(request, env, url);
    }
    if (url.pathname.startsWith('/photos/')) {
      return servePhoto(request, env, url);
    }
    if (url.pathname === '/calendar' && request.method === 'GET') {
      return serveCalendar(request, env);
    }
    return env.ASSETS.fetch(request);
  }
};

function isAuthorized(request, env) {
  const auth = request.headers.get('Authorization');
  return auth === `Bearer ${env.ADMIN_PASSWORD}`;
}

const UPLOAD_LIMIT = 10;      // uploads allowed per visitor...
const UPLOAD_WINDOW = 3600;   // ...per this many seconds
const MAX_PENDING = 200;      // photos waiting for approval

async function uploadLimitReached(request, env) {
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  const key = `ratelimit:upload:${ip}`;
  const count = parseInt((await env.TNR_CLASSES.get(key)) || '0', 10);
  if (count >= UPLOAD_LIMIT) return true;
  await env.TNR_CLASSES.put(key, String(count + 1), { expirationTtl: UPLOAD_WINDOW });
  return false;
}

const JSON_HEADERS = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };

async function handleAPI(request, env, url) {
  // ── AUTH CHECK ──
  if (url.pathname === '/api/auth' && request.method === 'GET') {
    return isAuthorized(request, env)
      ? new Response('OK', { status: 200 })
      : new Response('Unauthorized', { status: 401 });
  }

  // ── CLASSES ──
  if (url.pathname === '/api/classes') {
    if (request.method === 'GET') {
      const data = await env.TNR_CLASSES.get('classes');
      return new Response(data || '[]', { headers: JSON_HEADERS });
    }
    if (request.method === 'POST') {
      if (!isAuthorized(request, env)) {
        return new Response('Unauthorized', { status: 401 });
      }
      const body = await request.text();
      try { JSON.parse(body); } catch {
        return new Response('Bad Request', { status: 400 });
      }
      await env.TNR_CLASSES.put('classes', body);
      return new Response('OK', { headers: JSON_HEADERS });
    }
  }

  // ── PHOTOS ──
  if (url.pathname === '/api/photos/approved' && request.method === 'GET') {
    const data = await loadPhotos(env);
    return new Response(JSON.stringify({ approved: data.approved }), { headers: JSON_HEADERS });
  }

  if (url.pathname === '/api/photos/all' && request.method === 'GET') {
    if (!isAuthorized(request, env)) {
      return new Response('Unauthorized', { status: 401 });
    }
    const data = await loadPhotos(env);
    return new Response(JSON.stringify(data), { headers: JSON_HEADERS });
  }

  if (url.pathname === '/api/photos/upload' && request.method === 'POST') {
    // Per-visitor limit so the public upload form can't be used to flood storage
    if (await uploadLimitReached(request, env)) {
      return new Response('Too many uploads. Please try again later.', { status: 429 });
    }
    const formData = await request.formData();
    const file = formData.get('file');
    if (!file || typeof file === 'string') {
      return new Response('No file provided', { status: 400 });
    }
    // Images only
    if (!file.type || !file.type.startsWith('image/')) {
      return new Response('Only image files are accepted', { status: 415 });
    }
    // Enforce size limit (25MB)
    if (file.size > 25 * 1024 * 1024) {
      return new Response('File too large (25MB max)', { status: 413 });
    }
    // Cap the review queue so it can't grow without bound (checked before storing anything)
    const data = await loadPhotos(env);
    if (data.pending.length >= MAX_PENDING) {
      return new Response('Photo queue is full. Please try again later.', { status: 429 });
    }
    const id = Date.now() + Math.floor(Math.random() * 1000);
    const ext = getExtension(file.name);
    const key = `${id}${ext}`;

    const buf = await file.arrayBuffer();
    await env.PHOTOS.put(key, buf, {
      httpMetadata: { contentType: file.type || 'image/jpeg' }
    });

    data.pending.push({
      id,
      name: file.name,
      key,
      submitted: new Date().toISOString()
    });
    await savePhotos(env, data);

    return new Response(JSON.stringify({ success: true, id }), { headers: JSON_HEADERS });
  }

  if (url.pathname === '/api/photos/approve' && request.method === 'POST') {
    if (!isAuthorized(request, env)) {
      return new Response('Unauthorized', { status: 401 });
    }
    const body = await request.json();
    const data = await loadPhotos(env);
    const photo = data.pending.find(p => p.id === body.id);
    if (!photo) return new Response('Not Found', { status: 404 });
    data.pending = data.pending.filter(p => p.id !== body.id);
    data.approved.push({ ...photo, approved: new Date().toISOString(), caption: body.caption || '' });
    await savePhotos(env, data);
    return new Response('OK');
  }

  if (url.pathname === '/api/photos/decline' && request.method === 'POST') {
    if (!isAuthorized(request, env)) {
      return new Response('Unauthorized', { status: 401 });
    }
    const body = await request.json();
    const data = await loadPhotos(env);
    const photo = data.pending.find(p => p.id === body.id);
    if (!photo) return new Response('Not Found', { status: 404 });
    data.pending = data.pending.filter(p => p.id !== body.id);
    await savePhotos(env, data);
    try { await env.PHOTOS.delete(photo.key); } catch {}
    return new Response('OK');
  }

  if (url.pathname === '/api/photos/archive' && request.method === 'POST') {
    if (!isAuthorized(request, env)) {
      return new Response('Unauthorized', { status: 401 });
    }
    const body = await request.json();
    const data = await loadPhotos(env);
    const photo = data.approved.find(p => p.id === body.id);
    if (!photo) return new Response('Not Found', { status: 404 });
    data.approved = data.approved.filter(p => p.id !== body.id);
    data.archived.push({ ...photo, archivedAt: new Date().toISOString() });
    await savePhotos(env, data);
    return new Response('OK');
  }

  if (url.pathname === '/api/photos/restore' && request.method === 'POST') {
    if (!isAuthorized(request, env)) {
      return new Response('Unauthorized', { status: 401 });
    }
    const body = await request.json();
    const data = await loadPhotos(env);
    const photo = data.archived.find(p => p.id === body.id);
    if (!photo) return new Response('Not Found', { status: 404 });
    data.archived = data.archived.filter(p => p.id !== body.id);
    data.approved.push({ ...photo, approved: photo.approved || new Date().toISOString() });
    await savePhotos(env, data);
    return new Response('OK');
  }

  if (url.pathname === '/api/photos/delete' && request.method === 'POST') {
    if (!isAuthorized(request, env)) {
      return new Response('Unauthorized', { status: 401 });
    }
    const body = await request.json();
    const data = await loadPhotos(env);
    const photo = data.approved.find(p => p.id === body.id)
                || data.archived.find(p => p.id === body.id);
    if (!photo) return new Response('Not Found', { status: 404 });
    data.approved = data.approved.filter(p => p.id !== body.id);
    data.archived = data.archived.filter(p => p.id !== body.id);
    await savePhotos(env, data);
    try { await env.PHOTOS.delete(photo.key); } catch {}
    return new Response('OK');
  }

  return new Response('Not Found', { status: 404 });
}

async function servePhoto(request, env, url) {
  const key = decodeURIComponent(url.pathname.replace('/photos/', ''));
  if (!key) return new Response('Not Found', { status: 404 });
  const obj = await env.PHOTOS.get(key);
  if (!obj) return new Response('Not Found', { status: 404 });
  return new Response(obj.body, {
    headers: {
      'Content-Type': obj.httpMetadata?.contentType || 'application/octet-stream',
      'Cache-Control': 'public, max-age=31536000, immutable',
      'ETag': obj.httpEtag
    }
  });
}

async function loadPhotos(env) {
  const data = await env.TNR_CLASSES.get('photos');
  if (!data) return { pending: [], approved: [], archived: [] };
  try {
    const parsed = JSON.parse(data);
    return {
      pending: parsed.pending || [],
      approved: parsed.approved || [],
      archived: parsed.archived || []
    };
  } catch {
    return { pending: [], approved: [], archived: [] };
  }
}

async function savePhotos(env, data) {
  await env.TNR_CLASSES.put('photos', JSON.stringify(data));
}

function getExtension(filename) {
  const m = filename.match(/\.[^.]+$/);
  return m ? m[0].toLowerCase() : '.jpg';
}

// ── CALENDAR PAGE ──
// The class schedule lives in KV and used to reach the page only through a
// script call to /api/classes, so search engines, AI crawlers and assistants
// saw an empty schedule. This writes the upcoming classes into the page's HTML
// (visible list + schema.org Event data) before it is sent. The page's own
// script still runs afterwards and draws the interactive calendar as before.

const STORE_TZ = 'America/New_York';
const SITE = 'https://tnreadiness.com';

// Categories that are not public classes: shown on the calendar as before,
// but left out of the Event data handed to search engines.
const NON_PUBLIC_CATS = new Set(['private', 'joke']);

const CAT_NAMES = {
  camping: 'Camping', preparedness: 'Preparedness', hiking: 'Hiking',
  'first-aid': 'First Aid', 'self-defense': 'Self Defense', homeschool: 'Home School',
  'arts-crafts': 'Arts & Crafts', nutrition: 'Nutrition', cooking: 'Food',
  'bible-study': 'Bible Study', private: 'Private Function', joke: 'Joke',
  'book-signing': 'Book Signing'
};

const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July',
  'August', 'September', 'October', 'November', 'December'];
const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, ch => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]
  ));
}

// JSON that is safe to place inside a <script> element.
function scriptJson(value) {
  return JSON.stringify(value).replace(/</g, '\\u003c').replace(/[\u2028\u2029]/g, '');
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^\d{2}:\d{2}$/;

// Today's date at the store, as YYYY-MM-DD.
function storeToday() {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: STORE_TZ, year: 'numeric', month: '2-digit', day: '2-digit'
  }).format(new Date());
}

// UTC offset at the store on a given date, e.g. "-05:00" (handles daylight time).
function storeOffset(date) {
  const noonUtc = new Date(`${date}T12:00:00Z`);
  const part = new Intl.DateTimeFormat('en-US', { timeZone: STORE_TZ, timeZoneName: 'longOffset' })
    .formatToParts(noonUtc).find(p => p.type === 'timeZoneName');
  const m = part && part.value.match(/GMT([+-]\d{2}:\d{2})/);
  return m ? m[1] : '-05:00';
}

function formatClock(t) {
  const [h, m] = t.split(':').map(Number);
  return `${h % 12 || 12}:${String(m).padStart(2, '0')} ${h >= 12 ? 'PM' : 'AM'}`;
}

function timeText(ev) {
  if (!TIME_RE.test(ev.start || '')) return 'Time TBD';
  return formatClock(ev.start) + (TIME_RE.test(ev.end || '') ? ' – ' + formatClock(ev.end) : '');
}

function upcomingClasses(classes) {
  const today = storeToday();
  return classes
    .filter(c => c && typeof c === 'object' && DATE_RE.test(c.date || '') && c.title && c.date >= today)
    .sort((a, b) => a.date.localeCompare(b.date) || String(a.start || '').localeCompare(String(b.start || '')));
}

function upcomingHtml(upcoming) {
  if (upcoming.length === 0) {
    return '<p style="color:var(--stone);font-size:0.9rem;">No upcoming classes scheduled. Check back soon.</p>';
  }
  return upcoming.map(ev => {
    const [y, mo, d] = ev.date.split('-').map(Number);
    const weekday = DAY_NAMES[new Date(Date.UTC(y, mo - 1, d)).getUTCDay()];
    const longDate = `${weekday}, ${MONTH_NAMES[mo - 1]} ${d}, ${y}`;
    const cat = String(ev.cat || '');
    const meta = [timeText(ev), ev.instructor, ev.capacity ? `${ev.capacity} participants max` : '']
      .filter(Boolean).map(escapeHtml).join(' · ');
    return `
      <div class="upcoming-card">
        <div class="upcoming-date"><div class="day">${d}</div><div class="month">${MONTH_NAMES[mo - 1].slice(0, 3).toUpperCase()}</div></div>
        <div class="upcoming-info">
          <h3>${escapeHtml(ev.title)}</h3>
          <p><time datetime="${ev.date}">${longDate}</time> · ${meta}</p>
          ${ev.desc ? `<p>${escapeHtml(ev.desc)}</p>` : ''}
        </div>
        <span class="upcoming-tag tag-${escapeHtml(cat)}">${escapeHtml(CAT_NAMES[cat] || cat)}</span>
      </div>`;
  }).join('');
}

function eventsJsonLd(upcoming) {
  const events = upcoming.filter(ev => !NON_PUBLIC_CATS.has(ev.cat)).map(ev => {
    const offset = storeOffset(ev.date);
    const hasStart = TIME_RE.test(ev.start || '');
    const item = {
      '@type': 'Event',
      name: String(ev.title),
      startDate: hasStart ? `${ev.date}T${ev.start}:00${offset}` : ev.date,
      eventStatus: 'https://schema.org/EventScheduled',
      eventAttendanceMode: 'https://schema.org/OfflineEventAttendanceMode',
      url: `${SITE}/calendar`,
      image: `${SITE}/images/logo.jpg`,
      location: {
        '@type': 'Place',
        name: 'Tennessee Readiness — The Back Room',
        address: {
          '@type': 'PostalAddress',
          streetAddress: '5036 Hooper Hwy',
          addressLocality: 'Cosby',
          addressRegion: 'TN',
          postalCode: '37722',
          addressCountry: 'US'
        }
      },
      organizer: { '@type': 'LocalBusiness', name: 'Tennessee Readiness', url: SITE, telephone: '+14232814133' }
    };
    if (hasStart && TIME_RE.test(ev.end || '')) item.endDate = `${ev.date}T${ev.end}:00${offset}`;
    if (ev.desc) item.description = String(ev.desc);
    if (ev.instructor) item.performer = { '@type': 'Person', name: String(ev.instructor) };
    const capacity = parseInt(ev.capacity, 10);
    if (capacity > 0) item.maximumAttendeeCapacity = capacity;
    return item;
  });
  if (events.length === 0) return '';
  return `<script type="application/ld+json">${scriptJson({ '@context': 'https://schema.org', '@graph': events })}</script>`;
}

async function serveCalendar(request, env) {
  // Ask for the page without the browser's cache headers so we always get the
  // full HTML to write the schedule into.
  const page = await env.ASSETS.fetch(new Request(request.url, { method: 'GET' }));
  const type = page.headers.get('Content-Type') || '';
  if (page.status !== 200 || !type.includes('text/html')) return page;

  let classes = [];
  try {
    const parsed = JSON.parse((await env.TNR_CLASSES.get('classes')) || '[]');
    if (Array.isArray(parsed)) classes = parsed;
  } catch {
    return page; // schedule unreadable: send the page as-is, its script will retry
  }

  const upcoming = upcomingClasses(classes);
  const rewritten = new HTMLRewriter()
    .on('head', {
      element(el) {
        el.append(eventsJsonLd(upcoming), { html: true });
        el.append(`<script>window.__TNR_CLASSES__=${scriptJson(classes)};</script>`, { html: true });
      }
    })
    .on('#upcomingList', {
      element(el) { el.setInnerContent(upcomingHtml(upcoming), { html: true }); }
    })
    .transform(page);

  const headers = new Headers(rewritten.headers);
  headers.delete('ETag');
  headers.delete('Content-Length');
  headers.set('Cache-Control', 'public, max-age=0, must-revalidate');
  return new Response(rewritten.body, { status: 200, headers });
}
