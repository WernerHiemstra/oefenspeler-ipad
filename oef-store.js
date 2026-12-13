/* Oefenspeler op de iPad: opslag op de iPad zelf (IndexedDB) en het inlezen van .oefen-bestanden.
   Gebruikt door sw.js en door de pagina. */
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
var req = r => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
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
    } else if (!old || !(await getFile(id + '/media'))) {
      // zonder video (voor de telefoon): de noten en het akkoordenblad zijn er wel
      it.file = null; if (it.type !== 'sheet' && !files[id + '/noten.json']) it.status = 'none';
    }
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

/* Voor de pagina zelf (niet via de service worker): een video of audiobestand toevoegen. */
async function addMediaFile(file) {
  const name = (file.name || 'video').split('/').pop();
  const e = ext(name);
  if (!MEDIA_EXT.includes(e)) throw new Error('Dit bestandstype wordt niet ondersteund. Gebruik een video of audiobestand.');
  if (!file.size) throw new Error('Leeg bestand.');
  const it = { id: newId(), name: name.replace(/\.[^.]+$/, '') || 'Video', file: 'video.' + e, added: now(), status: 'none',
    progress: 0, stage: '', error: '', cal: null, noteCount: 0, size: file.size };
  await putFile(it.id + '/media', new Blob([await file.arrayBuffer()], { type: MIME[e] || file.type || '' }));
  await putItem(it);
  return pub(it);
}
async function putScoreFile(id, file) {
  const it = await getItem(id);
  if (!it) throw new Error('niet gevonden');
  if (it.type !== 'sheet') throw new Error('Alleen bij bladmuziek.');
  const e = ext(file.name || '');
  if (!SCORE_EXT.includes(e)) throw new Error('Gebruik een foto (jpg, png, heic) of een pdf.');
  if (!file.size) throw new Error('Leeg bestand.');
  await putFile(id + '/media', new Blob([await file.arrayBuffer()], { type: MIME[e] || file.type || '' }));
  it.file = 'bladmuziek.' + e; it.size = file.size;
  await putItem(it);
  return pub(it);
}
