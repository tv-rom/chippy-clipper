/* Gives the page the storage, people and saving features it uses, backed by server.js. */
(() => {
  const call = async (method, url, data) => {
    let r; try { r = await fetch(url, { method, headers: data ? { 'content-type': 'application/json' } : {}, body: data && JSON.stringify(data) }); } catch { throw { code: 'store_unavailable', message: 'No connection.' }; }
    if (r.status === 401) { location.reload(); throw { code: 'not_granted', message: 'Sign in again.' }; }
    const j = await r.json().catch(() => ({})); if (!r.ok) throw { code: j.code || 'upstream_error', message: j.message || 'Something went wrong.' }; return j;
  };
  const live = { fromCache: false, hasPendingWrites: false }, cols = {}, subs = {};
  const snap = (id, d) => ({ id, exists: !!d, data: () => d || undefined, metadata: live });
  const fire = c => { if (!cols[c]) return; const docs = Object.keys(cols[c]).sort().map(id => snap(id, cols[c][id])); for (const f of subs[c] || []) f({ docs, size: docs.length, empty: !docs.length, metadata: live }); };
  const put = (c, id, d) => { if (!cols[c]) return; if (d) cols[c][id] = d; else delete cols[c][id]; fire(c); };
  const pull = async c => { try { cols[c] = await call('GET', '/api/db/' + c); fire(c); } catch (e) { if (e.code !== 'not_granted') setTimeout(() => pull(c), 3000); } };
  let inked = null, named = null, logged = null;
  let es; const listen = () => { if (es) return; es = new EventSource('/api/events'); let first = true; es.onopen = () => { if (!first) { Object.keys(subs).forEach(pull); if (inked) inked({ reload: true }); } first = false; }; es.onmessage = e => { const m = JSON.parse(e.data); if (m.wall) return inked && inked(m); if (m.band) return named && named(m.name); if (m.log) return logged && logged(m.e); put(m.c, m.id, m.data); }; };
  const db = {
    doc(p) { const [c, id] = p.split('/'), u = '/api/db/' + c + '/' + id; return {
      get: async () => snap(id, (await call('GET', u)).data),
      set: d => call('PUT', u, d).then(() => {}), update: d => call('PATCH', u, d).then(() => {}), delete: () => call('DELETE', u).then(() => {}) }; },
    collection: c => ({ onSnapshot(f) { (subs[c] ||= new Set()).add(f); listen(); pull(c); return () => subs[c].delete(f); } })
  };
  const assets = {
    async upload(blob) { let r; try { r = await fetch('/api/assets', { method: 'POST', headers: { 'content-type': blob.type }, body: blob }); } catch { throw { code: 'store_unavailable', message: 'No connection.' }; } const j = await r.json().catch(() => ({})); if (!r.ok) throw { code: j.code || 'upstream_error', message: j.message || 'The upload stopped.' }; return j; },
    list: () => call('GET', '/api/assets'), delete: id => call('DELETE', '/api/assets/' + id)
  };
  let mine; const me = () => mine ||= call('GET', '/api/me');
  const user = { id: async () => (await me()).id, can: async () => true, canEdit: async () => true, isOwner: async () => true,
    profiles: async ids => { const { users } = await call('GET', '/api/me'); return Object.fromEntries(ids.map(i => [i, { name: users[i] || '' }])); } };
  const downloads = { async save({ filename, data }) { const a = document.createElement('a'); a.href = URL.createObjectURL(data instanceof Blob ? data : new Blob([data])); a.download = filename; document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 60000); return { status: 'saved' }; } };
  if (/^#[\w-]{8,}$/.test(location.hash) && !/^#p[a-z0-9]{14,}$/.test(location.hash)) history.replaceState(null, '', '/');  // already in, so keep the band key out of the address bar
  const from = Math.random().toString(36).slice(2, 12);
  const wall = { w: 800, h: 1600, load: async () => { const r = await fetch('/api/wall'); if (!r.ok) throw { code: 'upstream_error' }; return new Uint8Array(await r.arrayBuffer()); },
    send: (p, e) => call('POST', '/api/wall', { p, e, from }), on(f) { inked = m => { if (m.from !== from) f(m); }; listen(); } };
  const band = { get: async () => { const d = await me(); return { slug: d.band, name: d.bandName || '' }; },
    set: n => call('POST', '/api/band', { name: n }), on(f) { named = f; listen(); } };
  const feed = { list: async () => (await call('GET', '/api/log')).log || [],
    say: t => call('POST', '/api/say', { text: t }), on(f) { logged = f; listen(); } };
  const all = { wall, db, assets, user, downloads, band, feed }; window.claude = { use: async n => all[n] || null };
})();
