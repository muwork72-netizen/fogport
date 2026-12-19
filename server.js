// 霧港夜渡 — 多人連線伺服器（零相依套件，Node 18+）
// 執行：node server.js      換連接埠：PORT=8080 node server.js
'use strict';
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const PORT = Number(process.env.PORT) || 3000;
const HTML = path.join(__dirname, 'index.html');

// ───────── 規則 ─────────
const TEAM = { 5: [2, 3, 2, 3, 3], 6: [2, 3, 4, 3, 4], 7: [2, 3, 3, 4, 4], 8: [3, 4, 4, 5, 5], 9: [3, 4, 4, 5, 5], 10: [3, 4, 4, 5, 5] };
const EVIL = { 5: 2, 6: 2, 7: 3, 8: 3, 9: 3, 10: 4 };
const SIDE = { keeper: 'good', lamp: 'good', sailor: 'good', hunter: 'evil', decoy: 'evil', shade: 'evil', loner: 'evil', tide: 'evil' };
const EVIL_OPTS = ['decoy', 'shade', 'loner'];
const OPTS = ['lamp', ...EVIL_OPTS, 'compass'];
const MAX = 10;
const needFails = (n, round) => (n >= 7 && round === 3 ? 2 : 1);

// ───────── 房間 ─────────
const rooms = new Map();
const rid = n => crypto.randomBytes(n).toString('hex');
const shuffle = a => { for (let i = a.length - 1; i > 0; i--) { const j = crypto.randomInt(i + 1); [a[i], a[j]] = [a[j], a[i]]; } return a; };
class Oops extends Error {}
const must = (ok, msg) => { if (!ok) throw new Oops(msg); };

function newCode() {
  const abc = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  let c;
  do c = Array.from({ length: 4 }, () => abc[crypto.randomInt(abc.length)]).join(''); while (rooms.has(c));
  return c;
}
const cleanName = s => {
  const n = [...String(s ?? '').replace(/[\p{C}\s]+/gu, ' ').trim()].slice(0, 10).join('');
  must(n, '請先輸入名字');
  return n;
};
const cleanToken = t => { must(typeof t === 'string' && /^[\w-]{16,64}$/.test(t), '連線識別碼有誤，請重新整理'); return t; };
const addPlayer = (room, name, token) => {
  const p = { id: rid(4), token, name, seen: Date.now(), online: true };
  room.players.push(p);
  return p;
};

// 狀態有變：版本 +1，並喚醒所有等待中的手機
function bump(room) {
  room.v++;
  room.touched = Date.now();
  const ws = room.waiters;
  room.waiters = new Set();
  for (const w of ws) w();
}

// ───────── 每位玩家各自的畫面（祕密只會送給該看到的人） ─────────
function knowledge(g, me) {
  const r = g.roles[me], out = [];
  for (const [id, o] of Object.entries(g.roles)) {
    if (id === me) continue;
    if (r === 'keeper' && SIDE[o] === 'evil' && o !== 'shade') out.push({ id, tag: 'evil' });
    if (r === 'lamp' && (o === 'keeper' || o === 'decoy')) out.push({ id, tag: 'maybe' });
    if (SIDE[r] === 'evil' && r !== 'loner' && SIDE[o] === 'evil' && o !== 'loner') out.push({ id, tag: 'ally' });
  }
  return out;
}
function view(room, p) {
  const g = room.game, isHost = room.host === p.id;
  const out = {
    v: room.v, code: room.code, me: p.id, host: room.host, opts: room.opts, lan: room.lan,
    players: room.players.map(x => ({ id: x.id, name: x.name, online: x.online })),
    claims: isHost ? room.claims.map(c => ({ id: c.id, name: c.name })) : [],
  };
  if (!g) return out;
  const over = g.phase === 'over', n = g.order.length;
  out.game = {
    phase: g.phase, round: g.round, rejects: g.rejects, leader: g.order[g.lead], pick: g.pick,
    sizes: TEAM[n], evil: EVIL[n], twoFail: n >= 7, results: g.results, log: g.log, last: g.last,
    done: Object.keys(g.sent), inPlay: g.inPlay,
    compass: g.compass && { holder: g.compass.holder, past: g.compass.past, log: g.compass.log.map(({ by, to }) => ({ by, to })) },
    my: {
      role: g.roles[p.id], side: SIDE[g.roles[p.id]], sees: knowledge(g, p.id),
      checks: g.compass ? g.compass.log.filter(c => c.by === p.id).map(c => ({ id: c.to, side: c.side })) : [],
      sent: g.sent[p.id],
    },
    hunter: g.phase === 'hunt' || over ? g.order.find(i => g.roles[i] === 'hunter') : undefined,
    end: g.end, roles: over ? g.roles : undefined,
  };
  return out;
}

// ───────── 遊戲流程 ─────────
function startGame(room) {
  const n = room.players.length;
  must(n >= 5 && n <= MAX, '需要 5 到 10 位玩家');
  const o = room.opts, extra = EVIL_OPTS.filter(k => o[k]);
  must(extra.length <= EVIL[n] - 1, `${n} 人局最多只能加入 ${EVIL[n] - 1} 個暗流特殊角色`);
  const bag = ['keeper', 'hunter', ...extra];
  while (bag.filter(r => SIDE[r] === 'evil').length < EVIL[n]) bag.push('tide');
  if (o.lamp) bag.push('lamp');
  while (bag.length < n) bag.push('sailor');
  const inPlay = [...bag];
  shuffle(bag);
  const order = room.players.map(p => p.id), lead = crypto.randomInt(n);
  const first = order[(lead + n - 1) % n];
  room.game = {
    phase: 'reveal', order, lead, round: 0, rejects: 0, pick: [], sent: {}, results: [], log: [], last: null, end: null, inPlay,
    roles: Object.fromEntries(order.map((id, i) => [id, bag[i]])),
    compass: o.compass ? { holder: first, past: [first], log: [] } : null,
  };
}
const finish = (g, side, why, target) => { g.phase = 'over'; g.end = { side, why, target }; };
const nextLead = g => { g.lead = (g.lead + 1) % g.order.length; g.pick = []; g.sent = {}; };

function tallyVote(g) {
  const yes = g.order.filter(i => g.sent[i]), no = g.order.filter(i => !g.sent[i]);
  const ok = yes.length > no.length;
  const entry = { round: g.round, leader: g.order[g.lead], team: [...g.pick], yes, no, ok };
  g.log.push(entry);
  g.last = { type: 'vote', ...entry };
  if (ok) { g.phase = 'quest'; g.sent = {}; g.rejects = 0; return; }
  g.rejects++;
  if (g.rejects >= 5) return finish(g, 'evil', 'rejects');
  nextLead(g);
  g.phase = 'team';
}
function tallyQuest(g) {
  const n = g.order.length, fails = Object.values(g.sent).filter(x => x === 'sink').length;
  const win = fails < needFails(n, g.round);
  g.results.push({ win, fails });
  Object.assign(g.log[g.log.length - 1], { win, fails });
  g.last = { type: 'quest', round: g.round, team: [...g.pick], win, fails };
  const good = g.results.filter(r => r.win).length, bad = g.results.length - good;
  nextLead(g);
  if (bad === 3) return finish(g, 'evil', 'sunk');
  if (good === 3) { g.phase = 'hunt'; return; }
  g.round++;
  g.phase = g.compass && g.round >= 2 ? 'compass' : 'team';
}

// ───────── 玩家動作 ─────────
const ACTS = {
  // 大廳（房主）
  opt(room, p, b) { lobbyHost(room, p); must(OPTS.includes(b.key), '沒有這個選項'); room.opts[b.key] = !!b.on; },
  kick(room, p, b) { lobbyHost(room, p); must(b.id !== p.id, '不能移除自己'); room.players = room.players.filter(x => x.id !== b.id); },
  up(room, p, b) {
    lobbyHost(room, p);
    const i = room.players.findIndex(x => x.id === b.id);
    must(i >= 0, '找不到這位玩家');
    const [x] = room.players.splice(i, 1);
    room.players.splice(i === 0 ? room.players.length : i - 1, 0, x);
  },
  start(room, p) { lobbyHost(room, p); startGame(room); },
  again(room, p) { hostOnly(room, p); room.game = null; },
  claim(room, p, b) {
    hostOnly(room, p);
    const c = room.claims.find(x => x.id === b.id);
    must(c, '這個請求已經失效');
    room.claims = room.claims.filter(x => x !== c);
    const seat = room.players.find(x => x.id === c.pid);
    if (b.ok && seat) { seat.token = c.token; seat.seen = Date.now(); seat.online = true; }
  },
  leave(room, p) {
    must(!room.game, '遊戲進行中不能離開座位');
    room.players = room.players.filter(x => x !== p);
    if (!room.players.length) { rooms.delete(room.code); return; }
    if (room.host === p.id) room.host = (room.players.find(x => x.online) || room.players[0]).id;
  },
  // 遊戲
  ready(room, p) {
    const g = inPhase(room, 'reveal');
    g.sent[p.id] = true;
    if (g.order.every(i => g.sent[i])) { g.sent = {}; g.phase = 'team'; }
  },
  pick(room, p, b) {
    const g = inPhase(room, 'team');
    must(g.order[g.lead] === p.id, '現在不是你當船長');
    must(g.order.includes(b.id), '找不到這位玩家');
    if (g.pick.includes(b.id)) g.pick = g.pick.filter(i => i !== b.id);
    else { must(g.pick.length < TEAM[g.order.length][g.round], '人數已滿，先取消一位'); g.pick.push(b.id); }
  },
  propose(room, p) {
    const g = inPhase(room, 'team');
    must(g.order[g.lead] === p.id, '現在不是你當船長');
    must(g.pick.length === TEAM[g.order.length][g.round], '船員人數不對');
    g.sent = {}; g.last = null; g.phase = 'vote';
  },
  vote(room, p, b) {
    const g = inPhase(room, 'vote');
    must(!(p.id in g.sent), '你已經投過票了');
    g.sent[p.id] = b.yes === true;
    if (g.order.every(i => i in g.sent)) tallyVote(g);
  },
  quest(room, p, b) {
    const g = inPhase(room, 'quest');
    must(g.pick.includes(p.id), '你不在這趟船上');
    must(!(p.id in g.sent), '你已經交出行動了');
    must(b.card === 'sail' || b.card === 'sink', '請選擇行動');
    must(b.card === 'sail' || SIDE[g.roles[p.id]] === 'evil', '領航方只能選「護航」');
    g.sent[p.id] = b.card;
    if (g.pick.every(i => i in g.sent)) tallyQuest(g);
  },
  compass(room, p, b) {
    const g = inPhase(room, 'compass'), c = g.compass;
    must(c.holder === p.id, '羅盤不在你手上');
    must(g.order.includes(b.id) && !c.past.includes(b.id), '不能查驗這位玩家');
    c.log.push({ by: p.id, to: b.id, side: SIDE[g.roles[b.id]] });
    c.holder = b.id; c.past.push(b.id);
    g.phase = 'team';
  },
  hunt(room, p, b) {
    const g = inPhase(room, 'hunt');
    must(g.roles[p.id] === 'hunter', '只有獵燈人能指認');
    must(g.order.includes(b.id) && SIDE[g.roles[b.id]] === 'good', '請選擇一位領航方玩家');
    const hit = g.roles[b.id] === 'keeper';
    finish(g, hit ? 'evil' : 'good', hit ? 'hit' : 'miss', b.id);
  },
};
function hostOnly(room, p) { must(room.host === p.id, '只有房主可以操作'); }
function lobbyHost(room, p) { hostOnly(room, p); must(!room.game, '遊戲已經開始'); }
function inPhase(room, ph) { must(room.game && room.game.phase === ph, '這個步驟已經結束'); return room.game; }

const getRoom = code => {
  const r = rooms.get(String(code ?? '').toUpperCase());
  must(r, '找不到這個房間');
  return r;
};

function handle(b) {
  const token = cleanToken(b.token);
  if (b.act === 'create') {
    must(rooms.size < 500, '房間數已滿，請稍後再試');
    const name = cleanName(b.name);
    const room = { code: newCode(), v: 1, players: [], claims: [], game: null, waiters: new Set(), touched: Date.now(), lan: LAN,
      opts: { lamp: true, decoy: true, shade: false, loner: false, compass: false } };
    room.host = addPlayer(room, name, token).id;
    rooms.set(room.code, room);
    return { code: room.code };
  }
  const room = getRoom(b.code);
  const me = room.players.find(p => p.token === token);
  if (b.act === 'join') {
    if (me) return { code: room.code };
    const name = cleanName(b.name), same = room.players.find(p => p.name === name);
    if (same) { // 換手機／換瀏覽器：請房主同意後接回原座位
      must(!same.online, '這個名字已經有人用了');
      room.claims = room.claims.filter(c => c.token !== token).slice(-9);
      room.claims.push({ id: rid(4), token, name, pid: same.id });
      bump(room);
      return { code: room.code };
    }
    must(!room.game, '遊戲已經開始。若你原本就在局裡，請輸入一樣的名字接回座位');
    must(room.players.length < MAX, '房間已滿（10 人）');
    addPlayer(room, name, token);
    bump(room);
    return { code: room.code };
  }
  must(me, '你不在這個房間裡');
  must(Object.hasOwn(ACTS, b.act), '不支援的操作');
  ACTS[b.act](room, me, b);
  bump(room);
  return {};
}

// 長輪詢：版本沒變就等，最多 20 秒
function poll(b, res) {
  const token = cleanToken(b.token), room = getRoom(b.code);
  const find = () => room.players.find(p => p.token === token);
  const answer = () => {
    const p = find();
    if (p) return send(res, 200, view(room, p));
    if (room.claims.some(c => c.token === token)) return send(res, 200, { v: room.v, code: room.code, waiting: true });
    send(res, 410, { error: '你已不在這個房間' });
  };
  const p = find();
  if (p) {
    p.seen = Date.now();
    if (!p.online) { p.online = true; bump(room); }
  }
  if (b.v !== room.v) return answer();
  const done = () => { clearTimeout(t); room.waiters.delete(done); if (p) p.seen = Date.now(); if (!res.destroyed) answer(); };
  const t = setTimeout(done, 20000);
  room.waiters.add(done);
  res.on('close', () => { clearTimeout(t); room.waiters.delete(done); });
}

setInterval(() => {
  const now = Date.now();
  for (const room of rooms.values()) {
    let changed = false;
    for (const p of room.players) if (p.online && now - p.seen > 30000) { p.online = false; changed = true; }
    const host = room.players.find(p => p.id === room.host);
    if (host && now - host.seen > 60000) { // 房主斷線：交給下一位在線玩家
      const next = room.players.find(p => p.online);
      if (next) { room.host = next.id; changed = true; }
    }
    if (changed) { const t = room.touched; bump(room); room.touched = t; }
    if (now - room.touched > 6 * 3600e3) { rooms.delete(room.code); bump(room); }
  }
}, 5000).unref();

// ───────── HTTP ─────────
function send(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}
const STATIC = { // 只有這些檔案對外開放
  '/qrcode.js': 'text/javascript; charset=utf-8', '/sw.js': 'text/javascript; charset=utf-8', '/manifest.webmanifest': 'application/manifest+json; charset=utf-8',
  '/icon-180.png': 'image/png', '/icon-192.png': 'image/png', '/icon-512.png': 'image/png',
};
const server = http.createServer((req, res) => {
  const url = req.url.split('?')[0];
  if (req.method === 'GET' && url === '/') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer' });
    return fs.createReadStream(HTML).pipe(res);
  }
  if (req.method === 'GET' && Object.hasOwn(STATIC, url)) {
    res.writeHead(200, { 'Content-Type': STATIC[url], 'Cache-Control': url === '/sw.js' ? 'no-cache' : 'max-age=3600' });
    return fs.createReadStream(path.join(__dirname, url)).pipe(res);
  }
  if (req.method !== 'POST' || (url !== '/api' && url !== '/poll')) return send(res, 404, { error: '找不到頁面' });
  const parts = [];
  let size = 0;
  req.on('data', c => { size += c.length; if (size > 4096) req.destroy(); else parts.push(c); });
  req.on('end', () => {
    try {
      let b;
      try { b = JSON.parse(Buffer.concat(parts).toString('utf8')); } catch { throw new Oops('資料格式錯誤'); }
      must(b && typeof b === 'object', '資料格式錯誤');
      if (url === '/poll') poll(b, res); else send(res, 200, handle(b));
    } catch (e) {
      if (!(e instanceof Oops)) console.error(e);
      send(res, e instanceof Oops ? (e.message === '找不到這個房間' ? 410 : 400) : 500, { error: e instanceof Oops ? e.message : '伺服器發生錯誤' });
    }
  });
});

const ips = Object.values(os.networkInterfaces()).flat().filter(i => i && i.family === 'IPv4' && !i.internal).map(i => i.address);
const LAN = (ips.find(i => i.startsWith('192.168.')) || ips[0]) ? `http://${ips.find(i => i.startsWith('192.168.')) || ips[0]}:${PORT}` : null;
server.listen(PORT, () => {
  console.log(`\n  霧港夜渡 已啟動\n\n  這台電腦　　　http://localhost:${PORT}`);
  for (const i of ips) console.log(`  同 Wi-Fi 手機　http://${i}:${PORT}`);
  console.log('');
});
