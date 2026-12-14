/* Oefenspeler op de iPad (zonder Mac).
   Deze service worker speelt de rol van de Mac-server: hij beantwoordt de /api- en
   /media-verzoeken van de speler uit de opslag van de iPad zelf (IndexedDB), en bewaart
   de speler zelf zodat hij ook zonder internet opent. */
const SHELL = 'oef-shell-v5';
const FONTS = 'oef-fonts-v1';
const SHELL_FILES = ['./', 'index.html', 'oef-store.js', 'icon.png', 'icon-512.png', 'logo.svg', 'apple-touch-icon.png', 'manifest.webmanifest'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(SHELL).then(c => c.addAll(SHELL_FILES)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if (![SHELL, FONTS].includes(k)) await caches.delete(k);
    await self.clients.claim();
  })());
});

importScripts('oef-store.js');

/* ---------------------------------------------------------------- antwoorden */
const json = (data, status = 200) => new Response(JSON.stringify(data), {
  status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } });
const err = (msg, status = 400) => json({ error: msg }, status);

async function media(request, id) {
  const it = await getItem(id);
  const blob = it && await getFile(id + '/media');
  if (!blob) return err('geen bestand', 404);
  const type = MIME[ext(it.file)] || blob.type || 'application/octet-stream';
  const size = blob.size;
  const rng = request.headers.get('Range');
  const m = rng && /bytes=(\d*)-(\d*)/.exec(rng);
  if (!m) return new Response(blob, { headers: { 'Content-Type': type, 'Content-Length': String(size), 'Accept-Ranges': 'bytes' } });
  let start, end;
  if (m[1] === '') { start = Math.max(0, size - +m[2]); end = size - 1; }
  else { start = +m[1]; end = m[2] ? Math.min(+m[2], size - 1) : size - 1; }
  if (start > end || start >= size) return new Response('', { status: 416, headers: { 'Content-Range': 'bytes */' + size } });
  return new Response(blob.slice(start, end + 1, type), { status: 206, headers: {
    'Content-Type': type, 'Content-Length': String(end - start + 1), 'Accept-Ranges': 'bytes',
    'Content-Range': `bytes ${start}-${end}/${size}` } });
}

async function updateMeta(id, data) {
  const it = await getItem(id);
  if (!it) return err('niet gevonden', 404);
  if ('cal' in data) { it.cal = data.cal; it.calAt = now(); it.calFrom = typeof data.calFrom === 'string' ? data.calFrom : null; }
  if (data.practice && typeof data.practice === 'object' && JSON.stringify(data.practice).length < 50000) it.practice = data.practice;
  if (Number.isInteger(data.chordCount) && data.chordCount >= 0) it.chordCount = data.chordCount;
  if (typeof data.name === 'string' && data.name.trim()) it.name = data.name.trim().slice(0, 200);
  await putItem(it);
  return json(pub(it));
}

async function api(request, url) {
  const path = url.pathname, method = request.method;
  let m;
  if (method === 'GET' || method === 'HEAD') {
    if (path === '/api/ping') return json({ ok: true, app: 'oefenspeler' });
    if (path === '/api/info') {
      let usage = null;
      try { const e = await navigator.storage.estimate(); usage = { used: e.usage, quota: e.quota }; } catch (e) {}
      return json({ local: false, authorized: true, ipad: true, httpsPort: null, usage });
    }
    if (path === '/api/library') return json((await allItems()).map(pub).sort((a, b) => b.added - a.added));
    if (path === '/api/versions') return json((await getKV('versions')) || { groups: [] });
    if ((m = /^\/api\/videos\/([0-9a-f]{12})\/notes$/.exec(path))) {
      const d = await getFile(m[1] + '/notes'); return d ? json(d) : json([], 404);
    }
    if ((m = /^\/api\/videos\/([0-9a-f]{12})\/sheet$/.exec(path))) {
      const d = await getFile(m[1] + '/sheet'); return d ? json(d) : json({}, 404);
    }
    if ((m = /^\/media\/([0-9a-f]{12})$/.exec(path))) return media(request, m[1]);
    return err('niet gevonden', 404);
  }
  if (method === 'POST') {
    if (path === '/api/login') return json({ ok: true });
    if (path === '/api/sheets') {
      const data = await request.json().catch(() => ({}));
      const name = String(data.name || '').trim().slice(0, 200) || 'Bladmuziek';
      const it = { id: newId(), type: 'sheet', name, file: null, added: now(), status: 'sheet', progress: 0, stage: '',
        error: '', cal: null, noteCount: 0, chordCount: 0, size: 0 };
      await putItem(it);
      return json(pub(it));
    }
    if (/^\/api\/videos\/[0-9a-f]{12}\/transcribe$/.test(path))
      return err('Noten uitschrijven kan alleen op je Mac. Doe het daar en zet het liedje daarna opnieuw naar je iPad.');
    return err('niet gevonden', 404);
  }
  if (method === 'PUT') {
    if (path === '/api/import') {
      try { return json({ ok: true, items: await importPackage(await request.blob()) }); }
      catch (e) { return err(e.message || 'Importeren mislukt.'); }
    }
    if (path === '/api/upload') {
      const name = (url.searchParams.get('name') || 'video').split('/').pop();
      const e = ext(name);
      if (!MEDIA_EXT.includes(e)) return err('Dit bestandstype wordt niet ondersteund. Gebruik een video of audiobestand.', 415);
      const blob = await request.blob();
      if (!blob.size) return err('Leeg bestand.');
      const it = { id: newId(), name: name.replace(/\.[^.]+$/, '') || 'Video', file: 'video.' + e, added: now(), status: 'none',
        progress: 0, stage: '', error: '', cal: null, noteCount: 0, size: blob.size };
      await putFile(it.id + '/media', blob);
      await putItem(it);
      return json(pub(it));
    }
    if ((m = /^\/api\/videos\/([0-9a-f]{12})\/score$/.exec(path))) {
      const it = await getItem(m[1]);
      if (!it) return err('niet gevonden', 404);
      if (it.type !== 'sheet') return err('Alleen bij bladmuziek.');
      const e = ext(url.searchParams.get('name') || '');
      if (!SCORE_EXT.includes(e)) return err('Gebruik een foto (jpg, png, heic) of een pdf.', 415);
      const blob = await request.blob();
      if (!blob.size) return err('Leeg of te groot bestand.');
      await putFile(it.id + '/media', blob);
      it.file = 'bladmuziek.' + e; it.size = blob.size;
      await putItem(it);
      return json(pub(it));
    }
    if ((m = /^\/api\/videos\/([0-9a-f]{12})\/sheet$/.exec(path))) {
      if (!(await getItem(m[1]))) return err('niet gevonden', 404);
      const data = await request.json().catch(() => null);
      if (!data || typeof data !== 'object' || typeof (data.text || '') !== 'string') return err('Onbekend formaat.');
      await putFile(m[1] + '/sheet', data);
      return json({ ok: true });
    }
    if ((m = /^\/api\/videos\/([0-9a-f]{12})\/meta$/.exec(path)))
      return updateMeta(m[1], await request.json().catch(() => ({})));
    return err('niet gevonden', 404);
  }
  if (method === 'DELETE') {
    if ((m = /^\/api\/videos\/([0-9a-f]{12})$/.exec(path)) && await getItem(m[1])) {
      await removeItem(m[1]);
      return json({ ok: true, app: 'oefenspeler' });
    }
    return err('niet gevonden', 404);
  }
  return err('niet gevonden', 404);
}

/* ---------------------------------------------------------------- verkeer */
self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (url.origin === self.location.origin && (url.pathname.startsWith('/api/') || url.pathname.startsWith('/media/'))) {
    e.respondWith(api(e.request, url).catch(x => err('Er ging iets mis op de iPad: ' + (x && x.message || x), 500)));
    return;
  }
  if (e.request.method !== 'GET') return;
  // lettertypes: eenmaal opgehaald, daarna uit de opslag
  if (/fonts\.(googleapis|gstatic)\.com$/.test(url.hostname)) {
    e.respondWith(caches.open(FONTS).then(async c => {
      const hit = await c.match(e.request);
      if (hit) return hit;
      const r = await fetch(e.request);
      if (r.ok || r.type === 'opaque') c.put(e.request, r.clone());
      return r;
    }));
    return;
  }
  // de speler zelf: eerst online kijken (voor verbeteringen), anders de bewaarde versie
  if (url.origin === self.location.origin) {
    e.respondWith((async () => {
      const c = await caches.open(SHELL);
      try {
        // a navigation Request can't be passed together with options (Safari throws), so use its address
        const r = await fetch(e.request.mode === 'navigate' ? e.request.url : e.request, { cache: 'no-cache' });
        if (r.ok) c.put(e.request, r.clone());
        return r;
      } catch (x) {
        const hit = await c.match(e.request, { ignoreSearch: true });
        if (hit) return hit;
        if (e.request.mode === 'navigate') return (await c.match('index.html')) || (await c.match('./'));
        throw x;
      }
    })());
  }
});
