/* Oefenspeler op de iPad (zonder Mac).
   Deze service worker speelt de rol van de Mac-server: hij beantwoordt de /api- en
   /media-verzoeken van de speler uit de opslag van de iPad zelf (IndexedDB), en bewaart
   de speler zelf zodat hij ook zonder internet opent. */
const SHELL = 'oef-shell-v1';
const FONTS = 'oef-fonts-v1';
const SHELL_FILES = ['./', 'index.html', 'icon.png', 'apple-touch-icon.png', 'manifest.webmanifest'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(SHELL).then(c => c.addAll(SHELL_FILES)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if (![SHELL, FONTS].includes(k)) await caches.delete(k);
    await self.clients.claim();
  })());
});

/* ---------------------------------------------------------------- opslag */
let dbp = null;
function db() {
  if (!dbp) dbp = new Promise((res, rej) => {
    const r = indexedDB.open('oefenspeler', 1);
    r.onupgradeneeded = () => {
      const d = r.result;
      d.createObjectStore('items', { keyPath: 'id' });
      d.createObjectStore('files');
      d.createObjectStore('kv');
    };
    r.onsuccess = () => res(r.result);
    r.onerror = () => { dbp = null; rej(r.error); };
  });
  return dbp;
}
async function tx(stores, mode, fn) {
  const d = await db();
  return new Promise((res, rej) => {
    const t = d.transaction(stores, mode);
    let out;
    Promise.resolve(fn(t)).then(v => { out = v; }, rej);
    t.oncomplete = () => res(out);
    t.onerror = () => rej(t.error);
    t.onabort = () => rej(t.error || new Error('opslaan afgebroken'));
  });
}
const req = r => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
const getItem = id => tx(['items'], 'readonly', t => req(t.objectStore('items').get(id)));
const putItem = it => tx(['items'], 'readwrite', t => req(t.objectStore('items').put(it)));
const getFile = key => tx(['files'], 'readonly', t => req(t.objectStore('files').get(key)));
const putFile = (key, v) => tx(['files'], 'readwrite', t => req(t.objectStore('files').put(v, key)));
const getKV = key => tx(['kv'], 'readonly', t => req(t.objectStore('kv').get(key)));
const putKV = (key, v) => tx(['kv'], 'readwrite', t => req(t.objectStore('kv').put(v, key)));
async function allItems() { return tx(['items'], 'readonly', t => req(t.objectStore('items').getAll())); }
async function removeItem(id) {
  return tx(['items', 'files'], 'readwrite', t => {
    t.objectStore('items').delete(id);
    for (const k of ['notes', 'sheet', 'media']) t.objectStore('files').delete(id + '/' + k);
  });
}

const PUBLIC = ['id', 'name', 'added', 'status', 'progress', 'stage', 'error', 'cal', 'calAt', 'calFrom',
  'practice', 'noteCount', 'size', 'type', 'chordCount', 'file'];
const pub = it => { const o = {}; for (const k of PUBLIC) o[k] = it[k] === undefined ? null : it[k]; return o; };
const now = () => Date.now() / 1000;
const newId = () => [...crypto.getRandomValues(new Uint8Array(6))].map(b => b.toString(16).padStart(2, '0')).join('');

const MIME = { mp4: 'video/mp4', m4v: 'video/x-m4v', mov: 'video/quicktime', webm: 'video/webm', mkv: 'video/x-matroska',
  avi: 'video/x-msvideo', mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac', wav: 'audio/wav', aif: 'audio/aiff',
  aiff: 'audio/aiff', flac: 'audio/flac', ogg: 'audio/ogg', pdf: 'application/pdf', png: 'image/png', jpg: 'image/jpeg',
  jpeg: 'image/jpeg', heic: 'image/heic', webp: 'image/webp', gif: 'image/gif' };
const ext = n => ((/\.([a-z0-9]+)$/i.exec(n || '') || [])[1] || '').toLowerCase();
const MEDIA_EXT = ['mp4', 'mov', 'm4v', 'mkv', 'webm', 'avi', 'mp3', 'm4a', 'aac', 'wav', 'aif', 'aiff', 'flac', 'ogg'];
const SCORE_EXT = ['pdf', 'png', 'jpg', 'jpeg', 'heic', 'webp', 'gif'];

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

/* Een .oefen-bestand van de Mac: een gewone (ongecomprimeerde) zip met
   oefenspeler.json, en per liedje <id>/meta.json, noten.json, akkoordenblad.json en het videobestand. */
async function readZip(blob) {
  const tailLen = Math.min(blob.size, 65557);
  const tail = new DataView(await blob.slice(blob.size - tailLen).arrayBuffer());
  let eocd = -1;
  for (let i = tailLen - 22; i >= 0; i--) if (tail.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error('Dit is geen Oefenspeler-bestand.');
  const count = tail.getUint16(eocd + 10, true), cdSize = tail.getUint32(eocd + 12, true), cdOff = tail.getUint32(eocd + 16, true);
  const cd = new DataView(await blob.slice(cdOff, cdOff + cdSize).arrayBuffer());
  const dec = new TextDecoder();
  const files = {};
  for (let i = 0, p = 0; i < count; i++) {
    if (cd.getUint32(p, true) !== 0x02014b50) throw new Error('Het bestand is beschadigd.');
    const method = cd.getUint16(p + 10, true), csize = cd.getUint32(p + 20, true);
    const nlen = cd.getUint16(p + 28, true), xlen = cd.getUint16(p + 30, true), clen = cd.getUint16(p + 32, true);
    const loff = cd.getUint32(p + 42, true);
    const name = dec.decode(new Uint8Array(cd.buffer, cd.byteOffset + p + 46, nlen));
    p += 46 + nlen + xlen + clen;
    if (method !== 0) throw new Error('Dit bestand is ingepakt op een manier die ik niet ken. Maak het opnieuw met "Naar iPad".');
    const lh = new DataView(await blob.slice(loff, loff + 30).arrayBuffer());
    const start = loff + 30 + lh.getUint16(26, true) + lh.getUint16(28, true);
    files[name] = blob.slice(start, start + csize);
  }
  return files;
}
async function importPackage(blob) {
  const files = await readZip(blob);
  if (!files['oefenspeler.json']) throw new Error('Dit is geen Oefenspeler-bestand.');
  const man = JSON.parse(await files['oefenspeler.json'].text());
  const done = [];
  for (const id of man.items || []) {
    if (!/^[0-9a-f]{12}$/.test(id) || !files[id + '/meta.json']) continue;
    const meta = JSON.parse(await files[id + '/meta.json'].text());
    const old = await getItem(id);
    const it = Object.assign({}, meta, { id });
    if (it.status === 'busy' || it.status === 'queued') it.status = 'none';
    // wat je op de iPad al geoefend en ingesteld hebt, blijft staan
    if (old) for (const k of ['practice', 'cal', 'calAt', 'calFrom']) if (old[k] != null) it[k] = old[k];
    if (it.file && files[id + '/' + it.file]) {
      const b = files[id + '/' + it.file];
      // in een eigen Blob kopiëren, anders blijft het hele pakket bewaard
      await putFile(id + '/media', new Blob([await b.arrayBuffer()], { type: MIME[ext(it.file)] || '' }));
      it.size = b.size;
    } else if (!old || !(await getFile(id + '/media'))) { it.file = null; if (it.type !== 'sheet') it.status = 'none'; }
    if (files[id + '/noten.json']) await putFile(id + '/notes', JSON.parse(await files[id + '/noten.json'].text()));
    if (files[id + '/akkoordenblad.json']) await putFile(id + '/sheet', JSON.parse(await files[id + '/akkoordenblad.json'].text()));
    await putItem(it);
    done.push(pub(it));
  }
  if (man.versions && Array.isArray(man.versions.groups)) {
    const cur = (await getKV('versions')) || { groups: [] };
    for (const g of man.versions.groups) {
      const i = cur.groups.findIndex(x => x.id === g.id);
      if (i >= 0) cur.groups[i] = g; else cur.groups.push(g);
    }
    await putKV('versions', cur);
  }
  if (!done.length) throw new Error('Er stond geen liedje in dit bestand.');
  return done;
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
        const r = await fetch(e.request, { cache: 'no-cache' });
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
