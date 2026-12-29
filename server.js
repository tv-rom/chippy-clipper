// ChipClip server. No dependencies, needs Node 18.15 or newer.
// Settings (environment variables):
//   BAND_KEY   the secret word at the end of your band link, 8+ letters, numbers or dashes.
//              Leave it out and one is made for you and shown when the server starts.
//   BAND_KEYS  more bands, separated by commas, each one "name:key" or just "key".
//              Every band gets its own recordings, notes, people and wall, and the
//              key you sign in with is the only thing that decides which you land in.
//   PORT       default 3000
//   DATA_DIR   where recordings and notes are kept, default ./data
//   MAX_GB     storage limit per band, default 20
'use strict';
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const { pipeline } = require('stream');

const PORT = +process.env.PORT || 3000;
const DATA = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data'));
const MAX = (+process.env.MAX_GB || 20) * 1024 ** 3, PART_MAX = 64 * 1024 ** 2, DOC_MAX = 512 * 1024;
const COLS = ['recordings', 'moments', 'comments', 'waves', 'layers', 'folders'];
const WW = 800, WH = 1600, LOGMAX = 200;

function writeSafe(file, text) { const t = file + '.' + crypto.randomBytes(4).toString('hex') + '.tmp'; fs.writeFileSync(t, text); fs.renameSync(t, file); }
fs.mkdirSync(DATA, { recursive: true });
const secretFile = path.join(DATA, 'secret');
if (!fs.existsSync(secretFile)) fs.writeFileSync(secretFile, crypto.randomBytes(32).toString('hex'), { mode: 0o600 });
const SECRET = fs.readFileSync(secretFile, 'utf8');

/* ---------- bands ----------
   One band is one sealed bucket: its own folders, its own people, its own wall.
   Nothing below reaches storage except through the band resolved from the
   cookie, so there is one place where a band can be got wrong rather than one
   per handler. The first band keeps the original layout at the top of DATA so
   an existing install carries on untouched. */
const BANDS = new Map();
const slugOk = s => /^[a-z0-9][a-z0-9-]{0,30}$/.test(s);

function addBand(slug, key, dir) {
  if (!/^[\w-]{8,100}$/.test(key)) { console.error(`Band "${slug}": the key needs 8 or more letters, numbers or dashes.`); process.exit(1); }
  if (!slugOk(slug)) { console.error(`Band name "${slug}": use lowercase letters, numbers and dashes.`); process.exit(1); }
  if (BANDS.has(slug)) { console.error(`Two bands are both called "${slug}".`); process.exit(1); }
  for (const b of BANDS.values()) if (b.key === key) { console.error(`Bands "${b.slug}" and "${slug}" have the same key.`); process.exit(1); }
  const DB = path.join(dir, 'db'), AUDIO = path.join(dir, 'audio');
  for (const d of [AUDIO, ...COLS.map(c => path.join(DB, c))]) fs.mkdirSync(d, { recursive: true });
  const usersFile = path.join(dir, 'users.json');
  let users = {}; try { users = JSON.parse(fs.readFileSync(usersFile, 'utf8')); } catch {}
  const nameFile = path.join(dir, 'band.json');
  let name = ''; try { name = String(JSON.parse(fs.readFileSync(nameFile, 'utf8')).name || ''); } catch {}
  const logFile = path.join(dir, 'log.json');
  let log = []; try { const v = JSON.parse(fs.readFileSync(logFile, 'utf8')); if (Array.isArray(v)) log = v.slice(-LOGMAX); } catch {}
  const wallFile = path.join(dir, 'wall.bin');
  let wall = Buffer.alloc(WW * WH / 8); try { const b = fs.readFileSync(wallFile); if (b.length === wall.length) wall = b; } catch {}
  // the band key is part of this, so changing it signs that band out and no other
  const B = { slug, key, dir, DB, AUDIO, usersFile, users, nameFile, name, logFile, log, logTimer: null, wallFile, wall, wallTimer: null, listeners: new Set(),
              KEY: crypto.createHash('sha256').update(SECRET + key).digest() };
  BANDS.set(slug, B); return B;
}

const keyFile = path.join(DATA, 'band-key');
if (!process.env.BAND_KEY && !fs.existsSync(keyFile)) fs.writeFileSync(keyFile, crypto.randomBytes(9).toString('hex'), { mode: 0o600 });
const MAIN = addBand('main', (process.env.BAND_KEY || fs.readFileSync(keyFile, 'utf8').trim()), DATA);
for (const part of (process.env.BAND_KEYS || '').split(',').map(s => s.trim()).filter(Boolean)) {
  const i = part.indexOf(':'), named = i > 0;
  const key = named ? part.slice(i + 1).trim() : part;
  // unnamed bands are filed under a fingerprint of the key, never the key itself
  const slug = named ? part.slice(0, i).trim().toLowerCase() : 'b' + crypto.createHash('sha256').update(key).digest('hex').slice(0, 11);
  addBand(slug, key, path.join(DATA, 'bands', slug));
}

/* ---------- people ---------- */
const sign = (B, s) => crypto.createHmac('sha256', B.KEY).update(s).digest('base64url');
const same = (a, b) => { const h = x => crypto.createHash('sha256').update(String(x)).digest(); return crypto.timingSafeEqual(h(a), h(b)); };
function who(req) {
  const m = /(?:^|;\s*)cc=([^;]+)/.exec(req.headers.cookie || ''); if (!m) return null;
  const parts = m[1].split('.');
  // three parts is a cookie from before there were bands: it belongs to the first one
  const [slug, id, exp, sig] = parts.length === 3 ? ['main', ...parts] : parts;
  const B = BANDS.get(slug); if (!B || !sig) return null;
  const signed = parts.length === 3 ? id + '.' + exp : slug + '.' + id + '.' + exp;
  if (!same(sig, sign(B, signed)) || +exp < Date.now()) return null;
  return Object.hasOwn(B.users, id) ? { B, id } : null;
}
let fails = [];  // wrong keys in the last 10 minutes, everyone together

/* ---------- storage ---------- */
const file = (B, c, id) => path.join(B.DB, c, id + '.json');
const read = (B, c, id) => { try { return JSON.parse(fs.readFileSync(file(B, c, id), 'utf8')); } catch { return null; } };
const tell = (B, c, id, data) => { if (c === 'waves') return; const line = `data: ${JSON.stringify({ c, id, data })}\n\n`; for (const r of B.listeners) r.write(line); };
setInterval(() => { for (const B of BANDS.values()) for (const r of B.listeners) r.write(':\n\n'); }, 25000).unref();
function usage(B) {
  let bytes = 0, files = 0; for (const f of fs.readdirSync(B.AUDIO)) { if (f.endsWith('.tmp')) continue; files++; bytes += fs.statSync(path.join(B.AUDIO, f)).size; }
  let free = Infinity; try { const s = fs.statfsSync(B.AUDIO); free = s.bavail * s.bsize; } catch {}
  return { files, bytes, maxFiles: 1e6, maxBytes: Math.min(MAX, bytes + free) };
}

/* ---------- the log ----------
   Who did what, so someone coming back can see where to look. It is written
   here rather than by the page: the server already knows who is asking and
   what they changed, and a client cannot put words in someone else's mouth.
   Repeats of the same action by the same person inside five minutes collapse,
   so a run of moments does not bury everything else. */
function logAdd(B, who, what, said, ref) {
  const now = Date.now(), last = B.log[B.log.length - 1];
  // Typed messages never fold. Nor does anything the page will name, since two
  // layers folded into one line would lose both names. Unnamed repeats do.
  const foldable = !said && (!ref || FOLD[ref.c]);
  if (foldable && last && !last.s && last.who === who && last.what === what && last.rec === (ref && ref.rec)
      && now - last.at < 3e5) { last.at = now; last.n = (last.n || 1) + 1; }
  else { B.log.push(said ? { at: now, who, what, s: 1 } : { at: now, who, what, ...(ref || {}) }); if (B.log.length > LOGMAX) B.log = B.log.slice(-LOGMAX); }
  const e = B.log[B.log.length - 1];
  const line = `data: ${JSON.stringify({ log: 1, e })}\n\n`; for (const r of B.listeners) r.write(line);
  if (!B.logTimer) B.logTimer = setTimeout(() => { B.logTimer = null; try { writeSafe(B.logFile, JSON.stringify(B.log)); } catch (err) { console.error(err); } }, 1500);
}
const SAID = { recordings: 'recorded', layers: 'added a layer', comments: 'commented', moments: 'marked a moment', folders: 'made a folder' };
const FOLD = { moments: 1, comments: 1 };   // these have no name of their own to show

/* ---------- the wall: one shared bitmap behind the app, 1 bit per dot ---------- */
const saveWall = B => { clearTimeout(B.wallTimer); B.wallTimer = null; try { writeSafe(B.wallFile, B.wall); } catch (e) { console.error(e); } };
const dot = (B, x, y, on) => { if (x < 0 || y < 0 || x >= WW || y >= WH) return; const i = y * WW + x, m = 1 << (i & 7); if (on) B.wall[i >> 3] |= m; else B.wall[i >> 3] &= ~m; };
function ink(B, p, erase) {  // same steps as the page takes, so everyone ends up with the same picture
  const put = (x, y) => { if (!erase) return dot(B, x, y, true); for (let b = -4; b <= 4; b++) for (let a = -4; a <= 4; a++) dot(B, x + a, y + b, false); };
  let x = p[0], y = p[1]; put(x, y);
  for (let i = 2; i < p.length; i += 2) { const X = p[i], Y = p[i + 1], dx = Math.abs(X - x), dy = -Math.abs(Y - y), sx = x < X ? 1 : -1, sy = y < Y ? 1 : -1; let e = dx + dy; while (x !== X || y !== Y) { const t = 2 * e; if (t >= dy) { e += dy; x += sx; } if (t <= dx) { e += dx; y += sy; } put(x, y); } }
  if (!B.wallTimer) B.wallTimer = setTimeout(() => saveWall(B), 1000);
}

/* ---------- web ---------- */
const send = (res, code, body, type = 'application/json', extra = {}) => { res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store', ...extra }); res.end(type === 'application/json' ? JSON.stringify(body) : body); };
const body = (req, max) => new Promise((ok, no) => { const a = []; let n = 0; req.on('data', d => { n += d.length; if (n > max) { no({ code: 413 }); req.destroy(); } else a.push(d); }); req.on('end', () => ok(Buffer.concat(a))); req.on('error', no); });
const json = async (req, max) => { let v; try { v = JSON.parse((await body(req, max)).toString('utf8')); } catch (e) { throw e.code ? e : { code: 400 }; } if (!v || typeof v !== 'object' || Array.isArray(v)) throw { code: 400 }; return v; };
const PAGES = { '/': ['index.html', 'text/html; charset=utf-8'], '/host.js': ['host.js', 'text/javascript'], '/mediabunny.js': ['mediabunny.js', 'text/javascript'], '/lamejs.js': ['lamejs.js', 'text/javascript'], '/fflate.js': ['fflate.js', 'text/javascript'], '/smplr.mjs': ['smplr.mjs', 'text/javascript'],
  '/manifest.webmanifest': ['manifest.webmanifest', 'application/manifest+json'], '/sw.js': ['sw.js', 'text/javascript'],
  '/icon-180.png': ['icon-180.png', 'image/png'], '/icon-192.png': ['icon-192.png', 'image/png'],
  '/icon-512.png': ['icon-512.png', 'image/png'], '/icon-512m.png': ['icon-512m.png', 'image/png'] };
const page = f => fs.readFileSync(path.join(__dirname, 'public', f));

async function handle(req, res) {
  const url = new URL(req.url, 'http://x'), p = url.pathname, m = req.method;
  res.setHeader('x-content-type-options', 'nosniff'); res.setHeader('x-frame-options', 'DENY'); res.setHeader('referrer-policy', 'same-origin'); res.setHeader('x-robots-tag', 'noindex');
  if (p === '/health') return send(res, 200, { ok: true });

  if (p === '/api/login' && m === 'POST') {
    const now = Date.now(); fails = fails.filter(t => now - t < 6e5);
    if (fails.length >= 30) return send(res, 429, { error: 'Too many tries. Wait 10 minutes.' });
    const b = await json(req, 4096), name = String(b.name || '').trim().replace(/\s+/g, ' ').slice(0, 40);
    let B = null; for (const cand of BANDS.values()) if (same(b.key || '', cand.key)) B = cand;
    if (!B) { fails.push(now); return send(res, 401, { error: 'That link is not right. Ask for the band link.' }); }
    if (!name) return send(res, 400, { error: 'Enter a name.' });
    const id = 'u' + crypto.createHash('sha256').update(name.toLowerCase()).digest('hex').slice(0, 16), exp = now + 180 * 864e5;
    if (B.users[id] !== name) { B.users[id] = name; writeSafe(B.usersFile, JSON.stringify(B.users)); }
    logAdd(B, id, 'signed in');
    const https = req.headers['x-forwarded-proto'] === 'https' || req.socket.encrypted;
    const v = `${B.slug}.${id}.${exp}`;
    return send(res, 200, { ok: true }, undefined, { 'set-cookie': `cc=${v}.${sign(B, v)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${180 * 86400}${https ? '; Secure' : ''}` });
  }

  /* The icons, the manifest and the worker hold nothing private, and a phone
     asks for them before anyone has signed in -- behind the gate they 401 and
     the app can't be installed. */
  const OPEN = { '/manifest.webmanifest': 1, '/sw.js': 1, '/icon-180.png': 1, '/icon-192.png': 1, '/icon-512.png': 1, '/icon-512m.png': 1 };
  if (OPEN[p] && m === 'GET') return send(res, 200, page(PAGES[p][0]), PAGES[p][1], p === '/sw.js' ? {} : { 'cache-control': 'public, max-age=3600' });

  const sess = who(req);
  if (!sess) return p === '/' ? send(res, 200, page('login.html'), 'text/html; charset=utf-8') : send(res, 401, { code: 'not_granted', message: 'Sign in again.' });
  const { B, id: me } = sess;
  if (p === '/logout') return send(res, 302, '', 'text/plain', { location: '/', 'set-cookie': 'cc=; Path=/; HttpOnly; Max-Age=0' });
  if (PAGES[p] && m === 'GET') return send(res, 200, page(PAGES[p][0]), PAGES[p][1], p === '/' || p === '/sw.js' ? {} : { 'cache-control': 'private, max-age=3600' });
  if (p === '/api/me') return send(res, 200, { id: me, users: B.users, band: B.slug, bandName: B.name });
  if (p === '/api/log' && m === 'GET') return send(res, 200, { log: B.log });
  if (p === '/api/say' && m === 'POST') {
    const b = await json(req, 4096), text = String(b.text || '').replace(/\s+/g, ' ').trim().slice(0, 200);
    if (!text) return send(res, 400, { error: 'Say something.' });
    logAdd(B, me, text, true); return send(res, 200, {});
  }
  if (p === '/api/band' && m === 'POST') {
    const b = await json(req, 2048), name = String(b.name || '').trim().replace(/\s+/g, ' ').slice(0, 40);
    if (name !== B.name) { B.name = name; writeSafe(B.nameFile, JSON.stringify({ name })); 
      const line = `data: ${JSON.stringify({ band: 1, name })}\n\n`; for (const r of B.listeners) r.write(line); }
    return send(res, 200, { name });
  }

  if (p === '/api/events') {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', 'x-accel-buffering': 'no' }); res.write('retry: 2000\n\n');
    B.listeners.add(res); req.on('close', () => B.listeners.delete(res)); return;
  }

  if (p === '/api/wall') {
    if (m === 'GET') { res.writeHead(200, { 'content-type': 'application/octet-stream', 'cache-control': 'no-store', 'content-length': B.wall.length }); return res.end(B.wall); }
    if (m === 'POST') {
      const b = await json(req, 64 * 1024), q = b.p;
      if (!Array.isArray(q) || q.length < 2 || q.length > 4000 || q.length % 2 || !q.every((v, i) => Number.isInteger(v) && v >= -8 && v < (i % 2 ? WH : WW) + 8)) return send(res, 400, {});
      const e = !!b.e; ink(B, q, e); const line = `data: ${JSON.stringify({ wall: 1, p: q, e, from: String(b.from || '').slice(0, 20) })}\n\n`; for (const r of B.listeners) r.write(line);
      return send(res, 200, {});
    }
  }

  let x = /^\/api\/db\/([a-z]+)(?:\/([\w-]{1,64}))?$/.exec(p);
  if (x && COLS.includes(x[1])) {
    const [, c, id] = x;
    if (!id) return m === 'GET' && c !== 'waves' ? send(res, 200, Object.fromEntries(fs.readdirSync(path.join(B.DB, c)).filter(f => f.endsWith('.json')).map(f => [f.slice(0, -5), read(B, c, f.slice(0, -5))]).filter(e => e[1]))) : send(res, 405, {});
    if (m === 'GET') return send(res, 200, { data: read(B, c, id) });
    if (m === 'PUT' || m === 'PATCH') {
      const b = await json(req, DOC_MAX), old = read(B, c, id);
      if (m === 'PATCH' && !old) return send(res, 404, { code: 'invalid_argument', message: 'That was deleted.' });
      const d = m === 'PATCH' ? { ...old, ...b } : b; writeSafe(file(B, c, id), JSON.stringify(d)); tell(B, c, id, d);
      // the page turns these ids into current names, so a later rename shows through
      if (!old && SAID[c]) logAdd(B, me, SAID[c], false,
        { c, id, rec: c === 'recordings' ? id : (typeof d.rec === 'string' ? d.rec : undefined) });
      return send(res, 200, {});
    }
    if (m === 'DELETE') { fs.rmSync(file(B, c, id), { force: true }); tell(B, c, id, null); return send(res, 200, {}); }
  }

  if (p === '/api/assets' && m === 'GET') return send(res, 200, { assets: [], usage: usage(B) });
  if (p === '/api/assets' && m === 'POST') {
    const ext = { 'video/mp4': 'mp4', 'video/webm': 'webm' }[req.headers['content-type']]; if (!ext) return send(res, 415, { code: 'unsupported_type', message: 'That file type is not supported.' });
    const u = usage(B), want = +req.headers['content-length'] || PART_MAX;
    if (want > PART_MAX) return send(res, 413, { code: 'too_large', message: 'That piece is too large.' });
    if (u.bytes + want > u.maxBytes) return send(res, 507, { code: 'quota_or_state', message: 'Storage is full.' });
    const id = crypto.randomBytes(16).toString('hex') + ext, f = path.join(B.AUDIO, id), t = f + '.tmp'; let n = 0;
    req.on('data', d => { n += d.length; if (n > PART_MAX) req.destroy(); });
    return pipeline(req, fs.createWriteStream(t), e => { if (e || !n) { fs.rm(t, { force: true }, () => {}); if (!res.headersSent && !res.destroyed) send(res, 400, { code: 'upstream_error', message: 'The upload stopped.' }); return; } fs.renameSync(t, f); send(res, 200, { id, url: '/_blob/' + id, sizeBytes: n, contentType: req.headers['content-type'] }); });
  }
  x = /^\/(?:api\/assets|_blob)\/([0-9a-f]{32}(mp4|webm))$/.exec(p);
  if (x) {
    // the folder comes from the signed-in band, so one band's id finds nothing in another's
    const f = path.join(B.AUDIO, x[1]);
    if (m === 'DELETE' && p.startsWith('/api')) { const had = fs.existsSync(f); fs.rmSync(f, { force: true }); return send(res, 200, { deleted: had }); }
    if (m === 'GET') { if (!fs.existsSync(f)) return send(res, 404, {}); res.writeHead(200, { 'content-type': 'video/' + x[2], 'content-length': fs.statSync(f).size, 'cache-control': 'private, max-age=31536000, immutable' }); return pipeline(fs.createReadStream(f), res, () => {}); }
  }
  send(res, 404, {});
}
const server = http.createServer((q, s) => handle(q, s).catch(e => { if (!e.code) console.error(e); if (!s.headersSent) send(s, Number.isInteger(e.code) ? e.code : 500, { code: 'upstream_error', message: 'Something went wrong.' }); }));
server.requestTimeout = 30 * 60 * 1000;
server.listen(PORT, () => {
  console.log(`ChipClip is running on port ${PORT}. Data is in ${DATA}`);
  for (const B of BANDS.values()) console.log(`  ${B.slug}: your site address followed by /#${B.key}`);
});
for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => {
  for (const B of BANDS.values()) { if (B.wallTimer) saveWall(B); if (B.logTimer) try { writeSafe(B.logFile, JSON.stringify(B.log)); } catch {} }
  process.exit(0); });
