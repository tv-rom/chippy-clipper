// Chippy Clipper server. No dependencies, needs Node 18.15 or newer.
// Settings (environment variables):
//   BAND_KEY   the secret word at the end of your band link, 8+ letters, numbers or dashes.
//              Leave it out and one is made for you and shown when the server starts.
//   PORT       default 3000
//   DATA_DIR   where recordings and notes are kept, default ./data
//   MAX_GB     storage limit, default 20
'use strict';
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const { pipeline } = require('stream');

const PORT = +process.env.PORT || 3000;
const DATA = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data'));
const MAX = (+process.env.MAX_GB || 20) * 1024 ** 3, PART_MAX = 64 * 1024 ** 2, DOC_MAX = 512 * 1024;

const DB = path.join(DATA, 'db'), AUDIO = path.join(DATA, 'audio'), COLS = ['recordings', 'moments', 'comments', 'waves', 'layers', 'folders'];
for (const d of [AUDIO, ...COLS.map(c => path.join(DB, c))]) fs.mkdirSync(d, { recursive: true });

function writeSafe(file, text) { const t = file + '.' + crypto.randomBytes(4).toString('hex') + '.tmp'; fs.writeFileSync(t, text); fs.renameSync(t, file); }
const secretFile = path.join(DATA, 'secret');
if (!fs.existsSync(secretFile)) fs.writeFileSync(secretFile, crypto.randomBytes(32).toString('hex'), { mode: 0o600 });
const keyFile = path.join(DATA, 'band-key');
if (!process.env.BAND_KEY && !fs.existsSync(keyFile)) fs.writeFileSync(keyFile, crypto.randomBytes(9).toString('hex'), { mode: 0o600 });
const BAND = process.env.BAND_KEY || fs.readFileSync(keyFile, 'utf8').trim();
if (!/^[\w-]{8,100}$/.test(BAND)) { console.error('BAND_KEY needs 8 or more letters, numbers or dashes.'); process.exit(1); }
// the band key is part of this, so changing it signs everyone out
const KEY = crypto.createHash('sha256').update(fs.readFileSync(secretFile, 'utf8') + BAND).digest();

/* ---------- people ---------- */
const usersFile = path.join(DATA, 'users.json');
let users = {}; try { users = JSON.parse(fs.readFileSync(usersFile, 'utf8')); } catch {}
const sign = s => crypto.createHmac('sha256', KEY).update(s).digest('base64url');
const same = (a, b) => { const h = x => crypto.createHash('sha256').update(String(x)).digest(); return crypto.timingSafeEqual(h(a), h(b)); };
function who(req) {
  const m = /(?:^|;\s*)cc=([^;]+)/.exec(req.headers.cookie || ''); if (!m) return null;
  const [id, exp, sig] = m[1].split('.'); if (!sig || !same(sig, sign(id + '.' + exp)) || +exp < Date.now()) return null;
  return Object.hasOwn(users, id) ? id : null;
}
let fails = [];  // wrong keys in the last 10 minutes, everyone together

/* ---------- storage ---------- */
const file = (c, id) => path.join(DB, c, id + '.json');
const read = (c, id) => { try { return JSON.parse(fs.readFileSync(file(c, id), 'utf8')); } catch { return null; } };
const listeners = new Set();
const tell = (c, id, data) => { if (c === 'waves') return; const line = `data: ${JSON.stringify({ c, id, data })}\n\n`; for (const r of listeners) r.write(line); };
setInterval(() => { for (const r of listeners) r.write(':\n\n'); }, 25000).unref();
function usage() {
  let bytes = 0, files = 0; for (const f of fs.readdirSync(AUDIO)) { if (f.endsWith('.tmp')) continue; files++; bytes += fs.statSync(path.join(AUDIO, f)).size; }
  let free = Infinity; try { const s = fs.statfsSync(AUDIO); free = s.bavail * s.bsize; } catch {}
  return { files, bytes, maxFiles: 1e6, maxBytes: Math.min(MAX, bytes + free) };
}

/* ---------- the wall: one shared bitmap behind the app, 1 bit per dot ---------- */
const WW = 800, WH = 1600, wallFile = path.join(DATA, 'wall.bin');
let wall = Buffer.alloc(WW * WH / 8); try { const b = fs.readFileSync(wallFile); if (b.length === wall.length) wall = b; } catch {}
let wallTimer = null; const saveWall = () => { clearTimeout(wallTimer); wallTimer = null; try { writeSafe(wallFile, wall); } catch (e) { console.error(e); } };
const dot = (x, y, on) => { if (x < 0 || y < 0 || x >= WW || y >= WH) return; const i = y * WW + x, m = 1 << (i & 7); if (on) wall[i >> 3] |= m; else wall[i >> 3] &= ~m; };
function ink(p, erase) {  // same steps as the page takes, so everyone ends up with the same picture
  const put = (x, y) => { if (!erase) return dot(x, y, true); for (let b = -4; b <= 4; b++) for (let a = -4; a <= 4; a++) dot(x + a, y + b, false); };
  let x = p[0], y = p[1]; put(x, y);
  for (let i = 2; i < p.length; i += 2) { const X = p[i], Y = p[i + 1], dx = Math.abs(X - x), dy = -Math.abs(Y - y), sx = x < X ? 1 : -1, sy = y < Y ? 1 : -1; let e = dx + dy; while (x !== X || y !== Y) { const t = 2 * e; if (t >= dy) { e += dy; x += sx; } if (t <= dx) { e += dx; y += sy; } put(x, y); } }
  if (!wallTimer) wallTimer = setTimeout(saveWall, 1000);
}

/* ---------- web ---------- */
const send = (res, code, body, type = 'application/json', extra = {}) => { res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store', ...extra }); res.end(type === 'application/json' ? JSON.stringify(body) : body); };
const body = (req, max) => new Promise((ok, no) => { const a = []; let n = 0; req.on('data', d => { n += d.length; if (n > max) { no({ code: 413 }); req.destroy(); } else a.push(d); }); req.on('end', () => ok(Buffer.concat(a))); req.on('error', no); });
const json = async (req, max) => { let v; try { v = JSON.parse((await body(req, max)).toString('utf8')); } catch (e) { throw e.code ? e : { code: 400 }; } if (!v || typeof v !== 'object' || Array.isArray(v)) throw { code: 400 }; return v; };
const PAGES = { '/': ['index.html', 'text/html; charset=utf-8'], '/host.js': ['host.js', 'text/javascript'], '/mediabunny.js': ['mediabunny.js', 'text/javascript'], '/lamejs.js': ['lamejs.js', 'text/javascript'], '/fflate.js': ['fflate.js', 'text/javascript'] };
const page = f => fs.readFileSync(path.join(__dirname, 'public', f));

async function handle(req, res) {
  const url = new URL(req.url, 'http://x'), p = url.pathname, m = req.method;
  res.setHeader('x-content-type-options', 'nosniff'); res.setHeader('x-frame-options', 'DENY'); res.setHeader('referrer-policy', 'same-origin'); res.setHeader('x-robots-tag', 'noindex');
  if (p === '/health') return send(res, 200, { ok: true });

  if (p === '/api/login' && m === 'POST') {
    const now = Date.now(); fails = fails.filter(t => now - t < 6e5);
    if (fails.length >= 30) return send(res, 429, { error: 'Too many tries. Wait 10 minutes.' });
    const b = await json(req, 4096), name = String(b.name || '').trim().replace(/\s+/g, ' ').slice(0, 40);
    if (!same(b.key || '', BAND)) { fails.push(now); return send(res, 401, { error: 'That link is not right. Ask for the band link.' }); }
    if (!name) return send(res, 400, { error: 'Enter a name.' });
    const id = 'u' + crypto.createHash('sha256').update(name.toLowerCase()).digest('hex').slice(0, 16), exp = now + 180 * 864e5;
    if (users[id] !== name) { users[id] = name; writeSafe(usersFile, JSON.stringify(users)); }
    const https = req.headers['x-forwarded-proto'] === 'https' || req.socket.encrypted;
    return send(res, 200, { ok: true }, undefined, { 'set-cookie': `cc=${id}.${exp}.${sign(id + '.' + exp)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${180 * 86400}${https ? '; Secure' : ''}` });
  }

  const me = who(req);
  if (!me) return p === '/' ? send(res, 200, page('login.html'), 'text/html; charset=utf-8') : send(res, 401, { code: 'not_granted', message: 'Sign in again.' });
  if (p === '/logout') return send(res, 302, '', 'text/plain', { location: '/', 'set-cookie': 'cc=; Path=/; HttpOnly; Max-Age=0' });
  if (PAGES[p] && m === 'GET') return send(res, 200, page(PAGES[p][0]), PAGES[p][1], p === '/' ? {} : { 'cache-control': 'private, max-age=3600' });
  if (p === '/api/me') return send(res, 200, { id: me, users });

  if (p === '/api/events') {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', 'x-accel-buffering': 'no' }); res.write('retry: 2000\n\n');
    listeners.add(res); req.on('close', () => listeners.delete(res)); return;
  }

  if (p === '/api/wall') {
    if (m === 'GET') { res.writeHead(200, { 'content-type': 'application/octet-stream', 'cache-control': 'no-store', 'content-length': wall.length }); return res.end(wall); }
    if (m === 'POST') {
      const b = await json(req, 64 * 1024), q = b.p;
      if (!Array.isArray(q) || q.length < 2 || q.length > 4000 || q.length % 2 || !q.every((v, i) => Number.isInteger(v) && v >= -8 && v < (i % 2 ? WH : WW) + 8)) return send(res, 400, {});
      const e = !!b.e; ink(q, e); const line = `data: ${JSON.stringify({ wall: 1, p: q, e, from: String(b.from || '').slice(0, 20) })}\n\n`; for (const r of listeners) r.write(line);
      return send(res, 200, {});
    }
  }

  let x = /^\/api\/db\/([a-z]+)(?:\/([\w-]{1,64}))?$/.exec(p);
  if (x && COLS.includes(x[1])) {
    const [, c, id] = x;
    if (!id) return m === 'GET' && c !== 'waves' ? send(res, 200, Object.fromEntries(fs.readdirSync(path.join(DB, c)).filter(f => f.endsWith('.json')).map(f => [f.slice(0, -5), read(c, f.slice(0, -5))]).filter(e => e[1]))) : send(res, 405, {});
    if (m === 'GET') return send(res, 200, { data: read(c, id) });
    if (m === 'PUT' || m === 'PATCH') {
      const b = await json(req, DOC_MAX), old = read(c, id);
      if (m === 'PATCH' && !old) return send(res, 404, { code: 'invalid_argument', message: 'That was deleted.' });
      const d = m === 'PATCH' ? { ...old, ...b } : b; writeSafe(file(c, id), JSON.stringify(d)); tell(c, id, d); return send(res, 200, {});
    }
    if (m === 'DELETE') { fs.rmSync(file(c, id), { force: true }); tell(c, id, null); return send(res, 200, {}); }
  }

  if (p === '/api/assets' && m === 'GET') return send(res, 200, { assets: [], usage: usage() });
  if (p === '/api/assets' && m === 'POST') {
    const ext = { 'video/mp4': 'mp4', 'video/webm': 'webm' }[req.headers['content-type']]; if (!ext) return send(res, 415, { code: 'unsupported_type', message: 'That file type is not supported.' });
    const u = usage(), want = +req.headers['content-length'] || PART_MAX;
    if (want > PART_MAX) return send(res, 413, { code: 'too_large', message: 'That piece is too large.' });
    if (u.bytes + want > u.maxBytes) return send(res, 507, { code: 'quota_or_state', message: 'Storage is full.' });
    const id = crypto.randomBytes(16).toString('hex') + ext, f = path.join(AUDIO, id), t = f + '.tmp'; let n = 0;
    req.on('data', d => { n += d.length; if (n > PART_MAX) req.destroy(); });
    return pipeline(req, fs.createWriteStream(t), e => { if (e || !n) { fs.rm(t, { force: true }, () => {}); if (!res.headersSent && !res.destroyed) send(res, 400, { code: 'upstream_error', message: 'The upload stopped.' }); return; } fs.renameSync(t, f); send(res, 200, { id, url: '/_blob/' + id, sizeBytes: n, contentType: req.headers['content-type'] }); });
  }
  x = /^\/(?:api\/assets|_blob)\/([0-9a-f]{32}(mp4|webm))$/.exec(p);
  if (x) {
    const f = path.join(AUDIO, x[1]);
    if (m === 'DELETE' && p.startsWith('/api')) { const had = fs.existsSync(f); fs.rmSync(f, { force: true }); return send(res, 200, { deleted: had }); }
    if (m === 'GET') { if (!fs.existsSync(f)) return send(res, 404, {}); res.writeHead(200, { 'content-type': 'video/' + x[2], 'content-length': fs.statSync(f).size, 'cache-control': 'private, max-age=31536000, immutable' }); return pipeline(fs.createReadStream(f), res, () => {}); }
  }
  send(res, 404, {});
}
const server = http.createServer((q, s) => handle(q, s).catch(e => { if (!e.code) console.error(e); if (!s.headersSent) send(s, Number.isInteger(e.code) ? e.code : 500, { code: 'upstream_error', message: 'Something went wrong.' }); }));
server.requestTimeout = 30 * 60 * 1000;
server.listen(PORT, () => console.log(`Chippy Clipper is running on port ${PORT}. Data is in ${DATA}\nYour band link is your site address followed by /#${BAND}`));
for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => { if (wallTimer) saveWall(); process.exit(0); });
