// DOLD! online server - no dependencies. Run: node server.js   (PORT env var supported)
const http = require('http'), crypto = require('crypto'), fs = require('fs'), path = require('path');
const PORT = process.env.PORT || 3000;
const DB_FILE = process.env.DB_FILE || path.join(__dirname, 'db.json');
let db = { users: {}, tokens: {} };
try { db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8')); } catch (e) {}
let dirty = false;
const touch = () => { dirty = true; };
setInterval(() => { if (dirty) { dirty = false; fs.writeFile(DB_FILE, JSON.stringify(db), () => {}); } }, 3000);

const rooms = {};          // code -> room (memory only)
const invites = {};        // userKey -> [{from, code, level, hc, ts}]
const seen = {};           // userKey -> last request time
const now = () => Date.now();
const keyOf = n => String(n).trim().toLowerCase();
const findByName = n => { const k = keyOf(n); return db.users[k] ? k : null; };
const pub = k => { const u = db.users[k]; return u ? { name: u.name, avatar: u.avatar || 'e:🙂' } : null; };
const online = k => now() - (seen[k] || 0) < 20000;

function hashPass(pass, salt) { return crypto.scryptSync(pass, salt, 32).toString('hex'); }
function newToken(k) { const t = crypto.randomBytes(24).toString('hex'); db.tokens[t] = k; touch(); return t; }
function validName(n) { return typeof n === 'string' && /^[\p{L}\p{N}_]{3,14}$/u.test(n.trim()); }

function send(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Authorization, Content-Type', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS' });
  res.end(JSON.stringify(obj));
}
const fail = (res, msg, code = 400) => send(res, code, { error: msg });

function genCode() { let c; do { c = String(Math.floor(1000 + Math.random() * 9000)); } while (rooms[c]); return c; }

function roomClean(r) {
  const t = now();
  for (const k of Object.keys(r.players)) if (t - r.players[k].seen > 15000) delete r.players[k];
  const ks = Object.keys(r.players);
  if (!ks.length) { delete rooms[r.code]; return false; }
  if (!r.players[r.host]) r.host = ks[0];
  if (r.status === 'countdown' && t >= r.startAt) r.status = 'race';
  if (r.status === 'race' && r.mode === 'duel' && ks.length < 2) {
    r.status = 'done'; r.finish = [{ k: ks[0], t: 0 }]; ks.forEach(x => { r.players[x].fin = true; });
  }
  if (r.status === 'race') {
    const allFin = ks.every(k => r.players[k].fin);
    const firstFin = r.finish.length ? r.finishAt : 0;
    if (allFin || (firstFin && t - firstFin > 25000)) r.status = 'done';
  }
  return true;
}
function roomState(r, k, withAv, since) {
  return {
    evMax: r.evid || 0, ev: (r.ev || []).filter(e => e.id > (since | 0) && e.from !== db.users[k].name),
    code: r.code, host: db.users[r.host].name, level: r.level, hc: r.hc, mode: r.mode, status: r.status, startAt: r.startAt, now: now(),
    finish: r.finish.map(x => ({ name: db.users[x.k] ? db.users[x.k].name : '?', t: x.t })),
    players: Object.keys(r.players).map(pk => {
      const pl = r.players[pk], u = db.users[pk];
      const o = { name: u.name, me: pk === k, x: pl.x, y: pl.y, z: pl.z, f: pl.f, pr: pl.pr, s: pl.s, ac: pl.ac, mv: pl.mv, air: pl.air, vx: pl.vx, vz: pl.vz, fin: pl.fin, t: pl.t, d: pl.d | 0, dn: pl.dn ? 1 : 0, hp: pl.hp === undefined ? 100 : pl.hp, wp: pl.wp | 0 };
      if (withAv) o.avatar = u.avatar || 'e:🙂';
      return o;
    })
  };
}

function handle(req, res, body) {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname.replace(/\/+$/, '') || '/';
  if (req.method === 'OPTIONS') return send(res, 204, {});
  if (p === '/' || p === '/ping') return send(res, 200, { ok: true, game: 'DOLD!', time: now() });
  let d = {};
  if (req.method === 'POST') { try { d = body ? JSON.parse(body) : {}; } catch (e) { return fail(res, 'bad json'); } }

  if (p === '/register') {
    const name = String(d.name || '').trim(), pass = String(d.pass || '');
    if (!validName(name)) return fail(res, 'الاسم 3-14 حرف أو رقم بدون مسافات');
    if (pass.length < 4 || pass.length > 40) return fail(res, 'كلمة السر 4 أحرف على الأقل');
    const k = keyOf(name);
    if (db.users[k]) return fail(res, 'الاسم مستخدم، جرب اسم ثاني');
    const salt = crypto.randomBytes(12).toString('hex');
    db.users[k] = { name, salt, hash: hashPass(pass, salt), avatar: 'e:🙂', friends: [], inReq: [], outReq: [], created: now() };
    touch();
    return send(res, 200, { token: newToken(k), me: pub(k) });
  }
  if (p === '/login') {
    const k = findByName(d.name || '');
    if (!k) return fail(res, 'الحساب غير موجود', 401);
    const u = db.users[k];
    if (hashPass(String(d.pass || ''), u.salt) !== u.hash) return fail(res, 'كلمة السر غلط', 401);
    return send(res, 200, { token: newToken(k), me: pub(k) });
  }

  // ---- authenticated ----
  const tok = (req.headers.authorization || '').replace('Bearer ', '');
  const k = db.tokens[tok];
  if (!k || !db.users[k]) return fail(res, 'سجّل دخول من جديد', 401);
  const u = db.users[k];
  seen[k] = now();

  if (p === '/sync') {
    const inv = (invites[k] || []).filter(i => now() - i.ts < 120000 && rooms[i.code]);
    invites[k] = inv;
    return send(res, 200, {
      me: pub(k),
      friends: u.friends.filter(f => db.users[f]).map(f => ({ ...pub(f), online: online(f) })),
      inReq: u.inReq.filter(f => db.users[f]).map(pub),
      outReq: u.outReq.filter(f => db.users[f]).map(f => db.users[f].name),
      invites: inv.map(i => ({ from: db.users[i.from] ? db.users[i.from].name : '?', code: i.code, level: i.level, hc: i.hc }))
    });
  }
  if (p === '/profile') {
    if (typeof d.avatar === 'string') {
      if (d.avatar.length > 14000 || !(d.avatar.startsWith('e:') || d.avatar.startsWith('data:image/'))) return fail(res, 'صورة غير صالحة');
      u.avatar = d.avatar;
    }
    if (typeof d.name === 'string' && d.name.trim() !== u.name) {
      const n = d.name.trim();
      if (!validName(n)) return fail(res, 'الاسم 3-14 حرف أو رقم بدون مسافات');
      if (keyOf(n) !== k) return fail(res, 'تغيير الاسم ما هو متاح، الاسم هو اسم الدخول');
      u.name = n;
    }
    touch();
    return send(res, 200, { me: pub(k) });
  }
  if (p === '/friend/add') {
    const f = findByName(d.name || '');
    if (!f) return fail(res, 'ما لقيت لاعب بهذا الاسم');
    if (f === k) return fail(res, 'هذا أنت 😄');
    if (u.friends.includes(f)) return fail(res, 'هو صديقك أصلاً');
    const fu = db.users[f];
    if (u.inReq.includes(f)) { // they already asked me -> accept
      u.inReq = u.inReq.filter(x => x !== f); fu.outReq = fu.outReq.filter(x => x !== k);
      u.friends.push(f); fu.friends.push(k); touch();
      return send(res, 200, { ok: true, accepted: true });
    }
    if (!u.outReq.includes(f)) { u.outReq.push(f); fu.inReq.push(k); touch(); }
    return send(res, 200, { ok: true });
  }
  if (p === '/friend/accept' || p === '/friend/decline') {
    const f = findByName(d.name || '');
    if (!f || !u.inReq.includes(f)) return fail(res, 'ما في طلب');
    const fu = db.users[f];
    u.inReq = u.inReq.filter(x => x !== f); fu.outReq = fu.outReq.filter(x => x !== k);
    if (p === '/friend/accept') { if (!u.friends.includes(f)) u.friends.push(f); if (!fu.friends.includes(k)) fu.friends.push(k); }
    touch();
    return send(res, 200, { ok: true });
  }
  if (p === '/friend/remove') {
    const f = findByName(d.name || '');
    if (f) { u.friends = u.friends.filter(x => x !== f); db.users[f].friends = db.users[f].friends.filter(x => x !== k); touch(); }
    return send(res, 200, { ok: true });
  }

  // ---- rooms ----
  const myRoom = () => Object.values(rooms).find(r => r.players[k]);
  if (p === '/room/create') {
    const old = myRoom(); if (old) { delete old.players[k]; roomClean(old); }
    const code = genCode();
    const r = rooms[code] = { code, host: k, level: Math.max(0, Math.min(33, d.level | 0)), hc: !!d.hc, mode: d.mode === 'duel' ? 'duel' : 'race', status: 'lobby', startAt: 0, finish: [], finishAt: 0, players: {}, ev: [], evid: 0 };
    r.players[k] = { seen: now(), x: 0, y: 0, z: 0, f: 0, pr: 0, s: d.s | 0, ac: d.ac | 0, d: d.d | 0 };
    return send(res, 200, { code });
  }
  if (p === '/room/join') {
    const r = rooms[String(d.code || '').trim()];
    if (!r || !roomClean(r)) return fail(res, 'الغرفة غير موجودة');
    if (!r.players[k]) {
      if (r.status !== 'lobby') return fail(res, 'السباق بدأ');
      if (Object.keys(r.players).length >= (r.mode === 'duel' ? 2 : 4)) return fail(res, 'الغرفة ممتلئة');
      const old = myRoom(); if (old) { delete old.players[k]; roomClean(old); }
      r.players[k] = { seen: now(), x: 0, y: 0, z: 0, f: 0, pr: 0, s: d.s | 0, ac: d.ac | 0, d: d.d | 0 };
    }
    return send(res, 200, { code: r.code });
  }
  if (p === '/room/leave') {
    const r = myRoom();
    if (r) { delete r.players[k]; roomClean(r); }
    return send(res, 200, { ok: true });
  }
  if (p === '/room/invite') {
    const r = myRoom(); if (!r) return fail(res, 'ما انت في غرفة');
    const f = findByName(d.name || '');
    if (!f || !u.friends.includes(f)) return fail(res, 'لازم يكون صديقك');
    invites[f] = (invites[f] || []).filter(i => i.code !== r.code);
    invites[f].push({ from: k, code: r.code, level: r.level, hc: r.hc, mode: r.mode, ts: now() });
    return send(res, 200, { ok: true });
  }
  if (p === '/room/config') {
    const r = myRoom(); if (!r || r.host !== k || (r.status !== 'lobby' && r.status !== 'done')) return fail(res, 'ما تقدر');
    if (r.status === 'done') { r.status = 'lobby'; r.finish = []; for (const pk of Object.keys(r.players)) { const q = r.players[pk]; q.fin = false; q.pr = 0; q.hp = 100; q.dn = 0; } }
    r.level = Math.max(0, Math.min(33, d.level | 0)); r.hc = !!d.hc;
    if (d.mode === 'duel' || d.mode === 'race') {
      if (d.mode === 'duel' && Object.keys(r.players).length > 2) return fail(res, 'القتال للاعبين فقط');
      r.mode = d.mode;
    }
    return send(res, 200, { ok: true });
  }
  if (p === '/room/start') {
    const r = myRoom(); if (!r || r.host !== k) return fail(res, 'بس صاحب الغرفة يبدأ');
    if (Object.keys(r.players).length < 2) return fail(res, 'تحتاج لاعب ثاني على الأقل');
    if (r.status !== 'lobby' && r.status !== 'done') return fail(res, 'بدأ أصلاً');
    r.status = 'countdown'; r.startAt = now() + 4000; r.finish = []; r.finishAt = 0;
    for (const pk of Object.keys(r.players)) { const pl = r.players[pk]; pl.fin = false; pl.t = 0; pl.pr = 0; pl.hp = 100; pl.dn = 0; }
    r.ev = []; r.evid = 0;
    if (r.mode === 'duel') { for (const pk of Object.keys(r.players)) { const pl = r.players[pk]; pl.x = 0; pl.y = 0; pl.z = pk === r.host ? -7 : 7; pl.f = pk === r.host ? 0 : Math.PI; } }
    else { const ks2 = Object.keys(r.players); ks2.forEach((pk, i) => { const pl = r.players[pk]; pl.x = (i - (ks2.length - 1) / 2) * 1.5; pl.y = 0; pl.z = 0; pl.f = Math.PI; }); }
    return send(res, 200, { ok: true });
  }
  if (p === '/room/reset') {
    const r = myRoom(); if (!r || r.host !== k) return fail(res, 'بس صاحب الغرفة');
    if (r.status === 'done' || r.status === 'lobby') { r.status = 'lobby'; r.finish = []; for (const pk of Object.keys(r.players)) { r.players[pk].fin = false; r.players[pk].pr = 0; r.players[pk].hp = 100; r.players[pk].dn = 0; } }
    return send(res, 200, { ok: true });
  }
  if (p === '/room/ev' || p === '/room/dead') {
    const r = myRoom(); if (!r) return fail(res, 'ما انت في غرفة', 404);
    const pl = r.players[k]; pl.seen = now(); roomClean(r);
    if (p === '/room/ev' && r.status === 'race' && Array.isArray(d.ev)) {
      for (const e of d.ev.slice(0, 8)) {
        if (!e || typeof e !== 'object') continue;
        const o = { id: ++r.evid, from: u.name, k: String(e.k || '').slice(0, 6) };
        for (const f of ['w', 'x', 'z', 'f', 'tx', 'tz', 'd', 'kx', 'kz']) if (e[f] !== undefined) o[f] = Math.round((+e[f] || 0) * 100) / 100;
        r.ev.push(o);
      }
      if (r.ev.length > 300) r.ev = r.ev.slice(-200);
    }
    if (p === '/room/dead' && r.mode === 'duel' && r.status === 'race' && !r.finish.length) {
      const other = Object.keys(r.players).find(x => x !== k);
      r.finish = other ? [{ k: other, t: Math.max(0, Math.min(3600, +d.t || 0)) }, { k, t: Math.max(0, Math.min(3600, +d.t || 0)) }] : [{ k, t: 0 }];
      for (const x of Object.keys(r.players)) r.players[x].fin = true;
      pl.hp = 0; r.status = 'done';
    }
    if (!roomClean(r)) return fail(res, 'الغرفة انتهت', 404);
    return send(res, 200, roomState(r, k, false, d.since));
  }
  if (p === '/room/state' || p === '/room/pos' || p === '/room/finish') {
    const r = myRoom();
    if (!r) return fail(res, 'ما انت في غرفة', 404);
    const pl = r.players[k]; pl.seen = now(); roomClean(r);
    if (p === '/room/pos' && (r.status === 'race' || (r.status === 'done' && pl.dn))) {
      pl.x = +d.x || 0; pl.y = +d.y || 0; pl.z = +d.z || 0; pl.f = +d.f || 0; pl.pr = Math.max(0, Math.min(1, +d.pr || 0));
      pl.s = d.s | 0; pl.ac = d.ac | 0; pl.d = d.d | 0; pl.dn = d.dn ? 1 : 0; if (d.hp !== undefined) pl.hp = Math.max(0, Math.min(100, +d.hp || 0)); pl.wp = d.wp | 0; pl.mv = +d.mv || 0; pl.air = d.air ? 1 : 0; pl.vx = +d.vx || 0; pl.vz = +d.vz || 0;
    }
    if (p === '/room/state') { pl.s = d.s === undefined ? pl.s : +d.s; }
    if (p === '/room/state' && url.searchParams.get('d') !== null) pl.d = +url.searchParams.get('d') | 0;
    if (p === '/room/finish' && r.status === 'race' && !pl.fin) {
      pl.fin = true; pl.t = Math.max(0, Math.min(3600, +d.t || 0)); pl.pr = 1;
      if (!r.finish.length) r.finishAt = now();
      r.finish.push({ k, t: pl.t });
    }
    if (!roomClean(r)) return fail(res, 'الغرفة انتهت', 404);
    return send(res, 200, roomState(r, k, url.searchParams.get('av') === '1', d.since !== undefined ? d.since : url.searchParams.get('since')));
  }
  return fail(res, 'not found', 404);
}

http.createServer((req, res) => {
  let body = '';
  req.on('data', c => { body += c; if (body.length > 60000) req.destroy(); });
  req.on('end', () => { try { handle(req, res, body); } catch (e) { console.error(e); try { fail(res, 'server error', 500); } catch (_) {} } });
}).listen(PORT, () => console.log('DOLD! server on :' + PORT));
