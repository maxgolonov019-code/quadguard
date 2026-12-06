const express = require('express'), http = require('http'), path = require('path'), fs = require('fs'), crypto = require('crypto');
const { WebSocketServer } = require('ws'), bcrypt = require('bcryptjs');
const PORT = process.env.PORT || 3000;
const DB = process.env.DATA_FILE || path.join(__dirname, 'users.json');

// ---------- хранилище (JSON-файл; на Render free сбрасывается при деплое — см. README) ----------
let users = {};
try { users = JSON.parse(fs.readFileSync(DB, 'utf8')); } catch {}
let dirty = false; const save = () => { dirty = true; };
setInterval(() => { if (dirty) { dirty = false; fs.writeFile(DB, JSON.stringify(users), () => {}); } }, 4000);

// ---------- конфиг игры ----------
const W = 960, H = 540;
const WALLS = [[430, 190, 100, 160], [190, 70, 40, 130], [190, 340, 40, 130], [730, 70, 40, 130], [730, 340, 40, 130]];
// имя, цена, урон, кулдаун мс, скорость, пуль, разброс, жизнь мс, цвет
const WEAPONS = [
  ['Пистолет', 0, 12, 350, 700, 1, .03, 900, '#ddd'], ['Револьвер', 300, 28, 700, 800, 1, .02, 1000, '#c96'],
  ['Автомат', 400, 7, 90, 750, 1, .1, 900, '#9a9'], ['Дробовик', 500, 8, 800, 600, 6, .25, 500, '#e84'],
  ['Снайперка', 800, 55, 1400, 1400, 1, 0, 1200, '#6af'], ['Пистолет-пулемёт', 450, 6, 70, 650, 1, .12, 800, '#fc6'],
  ['Арбалет', 600, 35, 1100, 600, 1, 0, 1000, '#a74'], ['Лук', 350, 20, 600, 550, 1, .02, 1000, '#b85'],
  ['Лазер', 900, 10, 120, 1500, 1, 0, 600, '#f33'], ['Гатлинг', 1200, 5, 50, 800, 1, .15, 800, '#888'],
  ['Плазмоган', 1000, 18, 300, 900, 1, .04, 900, '#6ff'], ['Огнемёт', 700, 3, 40, 400, 2, .3, 400, '#f80'],
  ['Ледомёт', 750, 9, 200, 600, 1, .05, 700, '#9ef'], ['Рельсотрон', 1500, 70, 1800, 2000, 1, 0, 700, '#f0f'],
  ['Двустволка', 650, 9, 900, 650, 8, .3, 450, '#d73'], ['Дуэльный', 550, 20, 400, 850, 1, .01, 900, '#ff6'],
  ['Шипомёт', 600, 6, 160, 700, 3, .2, 800, '#8c4'], ['Громобой', 1100, 24, 500, 1000, 1, .02, 800, '#ee3'],
  ['Гравипушка', 1300, 15, 250, 500, 1, .03, 1200, '#a6f'], ['Квадган', 2000, 10, 220, 900, 4, .12, 900, '#f6a'],
].map(([n, p, d, cd, s, k, sp, l, c], id) => ({ id, n, p, d, cd, s, k, sp, l, c }));

// ---------- HTTP / авторизация ----------
const app = express(); app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));
app.get('/health', (_, r) => r.send('ok'));
app.get('/api/config', (_, r) => r.json({ weapons: WEAPONS, walls: WALLS, W, H }));
const sessions = new Map();
const pub = u => ({ name: u.name, coins: u.coins, owned: u.owned, weapon: u.weapon });
const auth = (req, res, next) => { const u = sessions.get(req.headers.authorization); if (!u) return res.status(401).json({ error: 'Войдите заново' }); req.u = u; next(); };
const startSession = u => { const t = crypto.randomBytes(24).toString('hex'); sessions.set(t, u); return { token: t, me: pub(u) }; };
app.post('/api/register', (req, res) => {
  const { email = '', name = '', password = '' } = req.body || {};
  const e = String(email).trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e) || e.length > 80) return res.status(400).json({ error: 'Неверная почта' });
  if (!/^[A-Za-z0-9_а-яА-ЯёЁ]{3,14}$/.test(name)) return res.status(400).json({ error: 'Ник: 3–14 символов, буквы/цифры/_' });
  if (String(password).length < 6) return res.status(400).json({ error: 'Пароль минимум 6 символов' });
  if (users[e]) return res.status(400).json({ error: 'Почта уже занята' });
  if (Object.values(users).some(u => u.name.toLowerCase() === name.toLowerCase())) return res.status(400).json({ error: 'Ник занят' });
  const u = users[e] = { email: e, name, hash: bcrypt.hashSync(password, 8), coins: 500, owned: [0], weapon: 0 };
  save(); res.json(startSession(u));
});
app.post('/api/login', (req, res) => {
  const { email = '', password = '' } = req.body || {};
  const u = users[String(email).trim().toLowerCase()];
  if (!u || !bcrypt.compareSync(String(password), u.hash)) return res.status(400).json({ error: 'Неверная почта или пароль' });
  res.json(startSession(u));
});
app.get('/api/me', auth, (req, res) => res.json(pub(req.u)));
app.post('/api/buy', auth, (req, res) => {
  const w = WEAPONS[req.body.id], u = req.u;
  if (!w) return res.status(400).json({ error: 'Нет такого орудия' });
  if (!u.owned.includes(w.id)) {
    if (u.coins < w.p) return res.status(400).json({ error: 'Не хватает монет' });
    u.coins -= w.p; u.owned.push(w.id);
  }
  u.weapon = w.id; save(); res.json(pub(u));
});

// ---------- WebSocket ----------
const server = http.createServer(app);
const wss = new WebSocketServer({ server });
const clients = new Set(), queue = [], matches = new Set(); let mid = 0;
const send = (c, o) => { if (c.ws.readyState === 1) c.ws.send(JSON.stringify(o)); };
const num = (v, a, b, d) => (typeof v === 'number' && isFinite(v)) ? Math.max(a, Math.min(b, v)) : d;

wss.on('connection', (ws, req) => {
  const token = new URL(req.url, 'http://x').searchParams.get('t');
  const user = sessions.get(token);
  if (!user) return ws.close();
  for (const o of clients) if (o.user === user) o.ws.close();
  const c = { ws, user, x: 480, y: 400, match: null, pi: 0 };
  clients.add(c);
  ws.on('message', raw => {
    let m; try { m = JSON.parse(raw); } catch { return; }
    if (m.t === 'pos' && !c.match) { c.x = num(m.x, 0, W, 480); c.y = num(m.y, 0, H, 400); }
    else if (m.t === 'queue' && !c.match && !queue.includes(c)) { queue.push(c); send(c, { t: 'q', on: 1 }); tryMatch(); }
    else if (m.t === 'cancel') { const i = queue.indexOf(c); if (i >= 0) queue.splice(i, 1); send(c, { t: 'q', on: 0 }); }
    else if (m.t === 'in' && c.match) { const p = c.match.P[c.pi]; p.in = { u: !!m.u, d: !!m.d, l: !!m.l, r: !!m.r, f: !!m.f }; p.a = num(m.a, -7, 7, p.a); }
    else if (m.t === 'act' && c.match) { const p = c.match.P[c.pi]; if (p.act.length < 4) p.act.push(String(m.k)); }
  });
  ws.on('close', () => {
    clients.delete(c);
    const i = queue.indexOf(c); if (i >= 0) queue.splice(i, 1);
    if (c.match) endMatch(c.match, 1 - c.pi);
  });
});

setInterval(() => { // лобби
  const lobby = [...clients].filter(c => !c.match);
  const list = lobby.map(c => ({ n: c.user.name, x: c.x, y: c.y, w: c.user.weapon }));
  for (const c of lobby) send(c, { t: 'l', p: list.filter(p => p.n !== c.user.name) });
}, 100);

function tryMatch() { while (queue.length >= 2) startMatch(queue.shift(), queue.shift()); }
const mkP = (c, i) => ({ c, i, x: 0, y: 0, a: 0, hp: 100, mn: 100, sh: 0, cd: 0, kcd: 0, fc: 0, bc: 0, in: {}, act: [] });
function startMatch(a, b) {
  const m = { P: [mkP(a, 0), mkP(b, 1)], B: [], E: [], score: [0, 0], round: 1, st: 'cd', until: 0 };
  a.match = b.match = m; a.pi = 0; b.pi = 1;
  resetRound(m); matches.add(m);
  for (const p of m.P) send(p.c, { t: 'match', you: p.i, names: m.P.map(q => q.c.user.name) });
}
function resetRound(m) {
  m.P.forEach((p, i) => { p.x = i ? 870 : 90; p.y = 270; p.a = i ? Math.PI : 0; p.hp = 100; p.mn = 100; p.sh = 0; p.cd = 0; p.kcd = 0; p.fc = 0; p.bc = 0; p.act = []; p.in = {}; });
  m.B = []; m.st = 'cd'; m.until = Date.now() + 1800;
}
function endMatch(m, w) {
  if (!matches.has(m)) return; matches.delete(m);
  for (const p of m.P) {
    const win = p.i === w; p.c.user.coins += win ? 200 : 50; p.c.match = null;
    send(p.c, { t: 'end', win, score: m.score });
  }
  save();
}
const hitW = (x, y, r) => {
  if (x < r || y < r || x > W - r || y > H - r) return true;
  for (const w of WALLS) { const cx = Math.max(w[0], Math.min(x, w[0] + w[2])), cy = Math.max(w[1], Math.min(y, w[1] + w[3])); if ((x - cx) ** 2 + (y - cy) ** 2 < r * r) return true; }
  return false;
};
const inWall = (x, y) => WALLS.some(w => x > w[0] && x < w[0] + w[2] && y > w[1] && y < w[1] + w[3]);
const angDiff = (a, b) => { let d = a - b; while (d > Math.PI) d -= 2 * Math.PI; while (d < -Math.PI) d += 2 * Math.PI; return d; };

function doAct(m, p, k) {
  const o = m.P[1 - p.i];
  if (k === 'knife' && p.kcd <= 0) {
    p.kcd = .6; const dx = o.x - p.x, dy = o.y - p.y, d = Math.hypot(dx, dy) || 1; let kill = 0;
    if (d < 52 && Math.abs(angDiff(Math.atan2(dy, dx), p.a)) < 1.3 && o.sh <= 0) {
      // удар в спину: атакующий находится позади направления взгляда жертвы
      const facing = Math.cos(o.a) * (-dx / d) + Math.sin(o.a) * (-dy / d);
      if (facing < -0.2) { kill = 1; o.hp = 0; } else o.hp -= 30;
    }
    m.E.push([Math.round(p.x), Math.round(p.y), +p.a.toFixed(2), kill]);
  } else if (k === 's1' && p.mn >= 30 && p.fc <= 0) { // огненный шар
    p.mn -= 30; p.fc = .8;
    m.B.push({ x: p.x, y: p.y, vx: Math.cos(p.a) * 420, vy: Math.sin(p.a) * 420, o: p.i, d: 40, life: 1.5, r: 12, c: '#f60' });
  } else if (k === 's2' && p.mn >= 25) { p.mn -= 25; p.sh = 1.5; } // щит
  else if (k === 's3' && p.mn >= 20 && p.bc <= 0) { // рывок-блинк
    p.mn -= 20; p.bc = 1;
    for (let d = 150; d > 0; d -= 10) { const nx = p.x + Math.cos(p.a) * d, ny = p.y + Math.sin(p.a) * d; if (!hitW(nx, ny, 14)) { p.x = nx; p.y = ny; break; } }
  }
}

function tick(m, dt, now) {
  if (m.st === 'cd' && now >= m.until) m.st = 'live';
  if (m.st === 'between' && now >= m.until) {
    if (Math.max(...m.score) >= 5) return endMatch(m, m.score[0] > m.score[1] ? 0 : 1);
    m.round++; resetRound(m);
  }
  if (m.st === 'live') {
    for (const p of m.P) {
      const i = p.in, dx = (i.r ? 1 : 0) - (i.l ? 1 : 0), dy = (i.d ? 1 : 0) - (i.u ? 1 : 0), l = Math.hypot(dx, dy) || 1;
      const nx = p.x + dx / l * 190 * dt, ny = p.y + dy / l * 190 * dt;
      if (!hitW(nx, p.y, 14)) p.x = nx; if (!hitW(p.x, ny, 14)) p.y = ny;
      p.mn = Math.min(100, p.mn + 10 * dt); p.cd -= dt; p.kcd -= dt; p.fc -= dt; p.bc -= dt; p.sh -= dt;
      for (const k of p.act.splice(0)) doAct(m, p, k);
      if (i.f && p.cd <= 0) {
        const w = WEAPONS[p.c.user.weapon]; p.cd = w.cd / 1000;
        for (let n = 0; n < w.k; n++) {
          const a = p.a + (Math.random() - .5) * 2 * w.sp;
          m.B.push({ x: p.x + Math.cos(p.a) * 20, y: p.y + Math.sin(p.a) * 20, vx: Math.cos(a) * w.s, vy: Math.sin(a) * w.s, o: p.i, d: w.d, life: w.l / 1000, r: 4, c: w.c });
        }
      }
    }
    m.B = m.B.filter(b => {
      b.x += b.vx * dt; b.y += b.vy * dt; b.life -= dt;
      if (b.life <= 0 || b.x < 0 || b.y < 0 || b.x > W || b.y > H || inWall(b.x, b.y)) return false;
      const e = m.P[1 - b.o];
      if (Math.hypot(e.x - b.x, e.y - b.y) < 14 + b.r) { if (e.sh <= 0) e.hp -= b.d; return false; }
      return true;
    });
    const dead = m.P.map(p => p.hp <= 0);
    if (dead[0] || dead[1]) {
      m.st = 'between'; m.until = now + 2500;
      if (dead[0] && dead[1]) m.last = -1;
      else { const w = dead[0] ? 1 : 0; m.last = w; m.score[w]++; m.P[w].c.user.coins += 10; }
    }
  }
  const Pd = m.P.map(q => [Math.round(q.x), Math.round(q.y), +q.a.toFixed(2), Math.max(0, Math.ceil(q.hp)), Math.floor(q.mn), q.sh > 0 ? 1 : 0, q.c.user.weapon]);
  const Bd = m.B.map(b => [Math.round(b.x), Math.round(b.y), b.r, b.c]);
  for (const p of m.P) send(p.c, { t: 's', st: m.st, r: m.round, sc: m.score, last: m.last, left: Math.max(0, m.until - now), P: Pd, B: Bd, E: m.E });
  m.E = [];
}
setInterval(() => { const now = Date.now(); for (const m of matches) tick(m, 1 / 30, now); }, 33);
server.listen(PORT, () => console.log('QuadGuard on', PORT));
