// Cap Room league server: serves the site and the league office API.
// Needs DATABASE_URL (Postgres), SESSION_SECRET and ADMIN_KEY in the environment.
const express = require('express');
const crypto = require('crypto');
const path = require('path');
const { Pool } = require('pg');

const PORT = process.env.PORT || 3000;
const SECRET = process.env.SESSION_SECRET || '';
const ADMIN_KEY = process.env.ADMIN_KEY || '';
const CAP = 255.4;
const S = { season: 2026 }; // the league season, kept current by league.js
const seed = require('./seed.json');
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: /localhost|127\.0\.0\.1|\/var\/run/.test(process.env.DATABASE_URL || '') || process.env.PGSSL === 'off' ? false : { rejectUnauthorized: false },
  idleTimeoutMillis: 10000, // close idle connections so a free Neon database can scale to zero
});
const q = (text, params) => pool.query(text, params);

/* ---------- schema and seed ---------- */
async function init() {
  await q(`
  create table if not exists owners(
    id int primary key, name text not null, team text not null, roster_id int,
    token_hash text, email text unique, pass_hash text, is_commish boolean default false,
    profile jsonb default '{}'::jsonb, cap_adjust numeric default 0, updated_at timestamptz default now());
  create table if not exists contracts(
    id serial primary key, player text not null, pos text, nfl text, owner_id int references owners(id),
    salary numeric not null default 0, years int not null default 1, taxi boolean default false,
    acquired text default '', status text not null default 'active', updated_at timestamptz default now());
  create table if not exists dead_money(
    id serial primary key, owner_id int references owners(id), player text, amount numeric not null, season int default 2026, created_at timestamptz default now());
  create table if not exists trades(
    id serial primary key, from_id int references owners(id), to_id int references owners(id),
    give int[] not null default '{}', get int[] not null default '{}', cash numeric default 0, note text default '',
    status text not null default 'pending', created_at timestamptz default now(), decided_at timestamptz);
  create table if not exists transactions(
    id serial primary key, at timestamptz default now(), actor int, kind text not null, summary text not null, detail jsonb default '{}'::jsonb);
  create table if not exists lineups(
    owner_id int references owners(id), week int, slots jsonb not null, updated_at timestamptz default now(), primary key(owner_id, week));
  create table if not exists messages(
    id serial primary key, at timestamptz default now(), owner_id int references owners(id), body text not null);
  create table if not exists settings(key text primary key, value jsonb);
  `);
  const { rows } = await q('select count(*)::int n from owners');
  if (rows[0].n) return;
  const c = await pool.connect();
  try {
    await c.query('begin');
    for (const o of seed.owners) {
      const sal = seed.contracts.filter(x => x.owner === o.id && !x.taxi).reduce((s, x) => s + x.salary, 0);
      const dead = seed.dead.filter(x => x.owner === o.id).reduce((s, x) => s + x.amount, 0);
      const adj = o.room0 == null ? 0 : +(CAP - sal - dead - o.room0).toFixed(2);
      await c.query('insert into owners(id,name,team,roster_id,is_commish,cap_adjust) values($1,$2,$3,$4,$5,$6)', [o.id, o.name, o.team, o.roster_id, o.id === 0, adj]);
    }
    for (const x of seed.contracts) await c.query('insert into contracts(player,pos,nfl,owner_id,salary,years,taxi,acquired) values($1,$2,$3,$4,$5,$6,$7,$8)', [x.player, x.pos, x.nfl, x.owner, x.salary, x.years, x.taxi, x.acquired]);
    for (const d of seed.dead) await c.query('insert into dead_money(owner_id,player,amount) values($1,$2,$3)', [d.owner, d.player, d.amount]);
    await c.query("insert into transactions(actor,kind,summary) values(null,'import','League imported from the cap sheet: ' || $1 || ' contracts')", [seed.contracts.length]);
    await c.query('commit');
  } catch (e) { await c.query('rollback'); throw e; } finally { c.release(); }
}

/* ---------- auth helpers ---------- */
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const sign = v => crypto.createHmac('sha256', SECRET).update(v).digest('base64url');
const newToken = () => crypto.randomBytes(24).toString('base64url');
function hashPass(pw, salt = crypto.randomBytes(16).toString('hex')) { return salt + ':' + crypto.scryptSync(pw, salt, 64).toString('hex'); }
function checkPass(pw, stored) { if (!stored) return false; const [salt, h] = stored.split(':'); const a = Buffer.from(h, 'hex'), b = crypto.scryptSync(pw, salt, 64); return a.length === b.length && crypto.timingSafeEqual(a, b); }
function setSession(res, id) {
  const v = id + '.' + (Date.now() + 180 * 864e5); // signed in for 180 days
  res.setHeader('Set-Cookie', `cr=${v}.${sign(v)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${180 * 86400}${process.env.NODE_ENV === 'production' ? '; Secure' : ''}`);
}
function readSession(req) {
  const m = /(?:^|;\s*)cr=([^;]+)/.exec(req.headers.cookie || ''); if (!m) return null;
  const parts = m[1].split('.'); if (parts.length !== 3) return null;
  const v = parts[0] + '.' + parts[1], good = sign(v);
  if (good.length !== parts[2].length || !crypto.timingSafeEqual(Buffer.from(good), Buffer.from(parts[2]))) return null;
  if (+parts[1] < Date.now()) return null;
  return +parts[0];
}
const hits = new Map(); // small in-memory limiter for sign-in attempts
function limited(req) { const k = req.ip, now = Date.now(), a = (hits.get(k) || []).filter(t => now - t < 6e5); a.push(now); hits.set(k, a); return a.length > 20; }

const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '100kb' }));
app.use(async (req, res, next) => {
  if (req.path.startsWith('/api/') && req.path !== '/api/health') S.lastApi = Date.now(); // the keep-awake ping does not count as use
  try { const id = readSession(req); if (id != null) { const r = await q('select id,name,team,is_commish,email,profile from owners where id=$1', [id]); req.me = r.rows[0] || null; } } catch (e) { }
  next();
});
const wrap = f => (req, res) => f(req, res).catch(e => { console.error(e); res.status(e.status || 500).json({ error: e.status ? e.message : 'Something went wrong on the server' }); });
const fail = (status, message) => Object.assign(new Error(message), { status });
const needMe = req => { if (!req.me) throw fail(401, 'Sign in first'); return req.me; };
const needCommish = req => { const me = needMe(req); if (!me.is_commish) throw fail(403, 'Commissioner only'); return me; };
const log = (c, actor, kind, summary, detail = {}) => c.query('insert into transactions(actor,kind,summary,detail) values($1,$2,$3,$4)', [actor, kind, summary, detail]);
const money = n => '$' + (+n).toFixed(2).replace(/\.00$/, '');
const pubMe = me => me && { id: me.id, name: me.name, team: me.team, commish: me.is_commish, hasPassword: !!me.email, email: me.email || '' };

async function capRoom(c, ownerId) {
  const r = await c.query(`select o.cap_adjust::float adj,
    coalesce((select sum(salary) from contracts where owner_id=o.id and status='active' and not taxi),0)::float sal,
    coalesce((select sum(amount) from dead_money where owner_id=o.id and season=$2),0)::float dead from owners o where o.id=$1`, [ownerId, S.season]);
  const x = r.rows[0]; return +(CAP - x.sal - x.dead - x.adj).toFixed(2);
}

/* ---------- sign in ---------- */
app.get('/api/health', (req, res) => res.json({ ok: true, league: 'Premier GM League', standalone: L.isStandalone(), season: L.season() }));
app.get('/api/me', (req, res) => res.json({ me: pubMe(req.me) }));
app.get('/l/:token', wrap(async (req, res) => { // personal link
  if (limited(req)) throw fail(429, 'Too many tries. Wait ten minutes.');
  const r = await q('select id from owners where token_hash=$1', [sha(req.params.token)]);
  if (!r.rows[0]) return res.status(404).send('This link is not valid any more. Ask the commissioner for a new one.');
  setSession(res, r.rows[0].id); res.redirect('/app.html#office');
}));
app.post('/api/login/link', wrap(async (req, res) => {
  if (limited(req)) throw fail(429, 'Too many tries. Wait ten minutes.');
  const tok = String(req.body.token || '').trim().split('/').pop();
  const r = await q('select id,name,team,is_commish,email from owners where token_hash=$1', [sha(tok)]);
  if (!r.rows[0]) throw fail(401, 'That link or code is not valid');
  setSession(res, r.rows[0].id); res.json({ me: pubMe(r.rows[0]) });
}));
app.post('/api/login/password', wrap(async (req, res) => {
  if (limited(req)) throw fail(429, 'Too many tries. Wait ten minutes.');
  const r = await q('select id,name,team,is_commish,email,pass_hash from owners where lower(email)=lower($1)', [String(req.body.email || '').trim()]);
  if (!r.rows[0] || !checkPass(String(req.body.password || ''), r.rows[0].pass_hash)) throw fail(401, 'Email or password is wrong');
  setSession(res, r.rows[0].id); res.json({ me: pubMe(r.rows[0]) });
}));
app.post('/api/logout', (req, res) => { res.setHeader('Set-Cookie', 'cr=; Path=/; HttpOnly; Max-Age=0'); res.json({ ok: true }); });
app.post('/api/me/password', wrap(async (req, res) => { // set the email and password fallback
  const me = needMe(req), email = String(req.body.email || '').trim().toLowerCase(), pw = String(req.body.password || '');
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw fail(400, 'Enter a real email address');
  if (pw.length < 8) throw fail(400, 'Use at least 8 characters for the password');
  try { await q('update owners set email=$1,pass_hash=$2,updated_at=now() where id=$3', [email, hashPass(pw), me.id]); }
  catch (e) { if (e.code === '23505') throw fail(400, 'Another owner already uses that email'); throw e; }
  res.json({ ok: true });
}));
app.put('/api/me/profile', wrap(async (req, res) => { // shared shield, motto and rival
  const me = needMe(req), b = req.body || {}, p = {};
  if (b.crest && typeof b.crest === 'object') { p.crest = {}; if (Number.isInteger(b.crest.s) && b.crest.s >= 0 && b.crest.s < 8) p.crest.s = b.crest.s; if (Number.isInteger(b.crest.p) && b.crest.p >= 0 && b.crest.p < 8) p.crest.p = b.crest.p; if (/^#[0-9a-f]{6}$/i.test(b.crest.c || '')) p.crest.c = b.crest.c; if (/^[A-Za-z0-9]{1,3}$/.test(b.crest.ab || '')) p.crest.ab = b.crest.ab.toUpperCase(); }
  if (typeof b.motto === 'string') p.motto = b.motto.trim().slice(0, 44);
  await q('update owners set profile=$1,updated_at=now() where id=$2', [p, me.id]); res.json({ ok: true, profile: p });
}));

/* ---------- league data ---------- */
app.get('/api/league', wrap(async (req, res) => {
  const [o, c, d] = await Promise.all([q('select id,name,team,roster_id,profile,cap_adjust::float from owners order by id'), q("select id,player,pos,nfl,owner_id,salary::float,years,taxi,ir,acquired,sid,kind,start_season,next_salary::float from contracts where status='active' order by owner_id,salary desc"), q('select id,owner_id,player,amount::float,season from dead_money where season=$1 order by id', [S.season])]);
  res.json({ cap: CAP, owners: o.rows, contracts: c.rows, dead: d.rows });
}));
app.get('/api/transactions', wrap(async (req, res) => {
  const lim = Math.min(200, Math.max(1, +req.query.limit || 60));
  const r = await q('select t.id,t.at,t.kind,t.summary,o.name actor from transactions t left join owners o on o.id=t.actor order by t.id desc limit $1', [lim]);
  res.json({ transactions: r.rows });
}));

/* ---------- trades ---------- */
app.get('/api/trades', wrap(async (req, res) => { const r = await q("select * from trades order by id desc limit 60"); res.json({ trades: r.rows.map(t => ({ ...t, cash: +t.cash })) }); }));
app.post('/api/trades', wrap(async (req, res) => {
  const me = needMe(req), to = +req.body.to, give = (req.body.give || []).map(Number), get = (req.body.get || []).map(Number), cash = +req.body.cash || 0, gp = (req.body.givePicks || []).map(Number), tp = (req.body.getPicks || []).map(Number);
  const cys = cash ? [...new Set((Array.isArray(req.body.cashSeasons) && req.body.cashSeasons.length ? req.body.cashSeasons : [S.season]).map(Number))].sort() : [];
  if (cys.some(y => !Number.isInteger(y) || y < S.season || y > S.season + 3)) throw fail(400, `Cap dollars can apply to ${S.season} through ${S.season + 3}`);
  if (!Number.isInteger(to) || to === me.id) throw fail(400, 'Pick another team to trade with');
  if (!give.length && !get.length && !gp.length && !tp.length) throw fail(400, 'Add at least one player or pick');
  const pk = await q('select id,owner_id from picks where id=any($1) and used is null', [gp.concat(tp)]);
  if (pk.rows.length !== gp.length + tp.length || gp.some(id => pk.rows.find(r => r.id === id).owner_id !== me.id) || tp.some(id => pk.rows.find(r => r.id === id).owner_id !== to)) throw fail(400, 'Those draft picks are not all with the right teams');
  const own = await q("select id,owner_id from contracts where id=any($1) and status='active'", [give.concat(get)]);
  if (own.rows.length !== give.length + get.length || give.some(id => own.rows.find(r => r.id === id).owner_id !== me.id) || get.some(id => own.rows.find(r => r.id === id).owner_id !== to)) throw fail(400, 'Those players are not all on the right rosters any more');
  const r = await q('insert into trades(from_id,to_id,give,get,cash,note,give_picks,get_picks,cash_seasons) values($1,$2,$3,$4,$5,$6,$7,$8,$9) returning id', [me.id, to, give, get, cash, String(req.body.note || '').slice(0, 200), gp, tp, cys]);
  await log(pool, me.id, 'trade-offer', `${me.name} sent a trade offer`, { trade: r.rows[0].id });
  res.json({ id: r.rows[0].id });
}));
app.post('/api/trades/:id/:act', wrap(async (req, res) => {
  const me = needMe(req), act = req.params.act, c = await pool.connect();
  try {
    await c.query('begin');
    const t = (await c.query('select * from trades where id=$1 for update', [+req.params.id])).rows[0];
    if (!t || t.status !== 'pending') throw fail(400, 'That offer is no longer open');
    if (act === 'cancel') { if (t.from_id !== me.id) throw fail(403, 'Only the sender can withdraw an offer'); await c.query("update trades set status='withdrawn',decided_at=now() where id=$1", [t.id]); await log(c, me.id, 'trade-withdrawn', `${me.name} withdrew a trade offer`, { trade: t.id }); }
    else if (act === 'decline') { if (t.to_id !== me.id) throw fail(403, 'Only the team receiving the offer can decline it'); await c.query("update trades set status='declined',decided_at=now() where id=$1", [t.id]); await log(c, me.id, 'trade-declined', `${me.name} declined a trade offer`, { trade: t.id }); }
    else if (act === 'accept') {
      if (t.to_id !== me.id && !me.is_commish) throw fail(403, 'Only the team receiving the offer can accept it');
      const rows = (await c.query("select id,player,owner_id,salary::float,taxi from contracts where id=any($1) and status='active' for update", [t.give.concat(t.get)])).rows;
      if (rows.length !== t.give.length + t.get.length || t.give.some(id => rows.find(r => r.id === id).owner_id !== t.from_id) || t.get.some(id => rows.find(r => r.id === id).owner_id !== t.to_id)) throw fail(400, 'A player in this offer has moved since it was sent');
      if (ctx.tradeGuard) await ctx.tradeGuard(c, t);
      const pks = (await c.query('select id,season,round,orig,owner_id from picks where id=any($1) and used is null for update', [t.give_picks.concat(t.get_picks)])).rows;
      if (pks.length !== t.give_picks.length + t.get_picks.length || t.give_picks.some(id => pks.find(r => r.id === id).owner_id !== t.from_id) || t.get_picks.some(id => pks.find(r => r.id === id).owner_id !== t.to_id)) throw fail(400, 'A draft pick in this offer has moved since it was sent');
      await c.query('update picks set owner_id=$1 where id=any($2)', [t.to_id, t.give_picks]); await c.query('update picks set owner_id=$1 where id=any($2)', [t.from_id, t.get_picks]);
      await c.query('update contracts set owner_id=$1,updated_at=now() where id=any($2)', [t.to_id, t.give]);
      await c.query('update contracts set owner_id=$1,updated_at=now() where id=any($2)', [t.from_id, t.get]);
      const cash = +t.cash || 0; // cap money sent by the offering team
      const cys = cash ? ((t.cash_seasons || []).length ? t.cash_seasons : [S.season]) : []; // the seasons the cap money counts in
      if (cys.some(y => y < S.season)) throw fail(400, 'This offer moves cap dollars in a season that has already closed. Send a new one.');
      for (const y of cys) {
        if (y === S.season) { await c.query('update owners set cap_adjust=cap_adjust+$1 where id=$2', [cash, t.from_id]); await c.query('update owners set cap_adjust=cap_adjust-$1 where id=$2', [cash, t.to_id]); }
        else await c.query('insert into cap_moves(owner_id,season,amount,trade_id) values($1,$2,$3,$5),($4,$2,-$3::numeric,$5)', [t.from_id, y, cash, t.to_id, t.id]);
      }
      const [ra, rb] = [await capRoom(c, t.from_id), await capRoom(c, t.to_id)];
      if (ra < -0.005 || rb < -0.005) throw fail(400, 'This trade would put a team over the cap');
      await c.query("update trades set status='accepted',decided_at=now() where id=$1", [t.id]);
      const names = (ids, pk2) => rows.filter(r => ids.includes(r.id)).map(r => r.player).concat(pks.filter(r => pk2.includes(r.id)).map(r => `${r.season} round ${r.round} pick`)).join(', ') || 'nothing';
      const on = (await c.query('select id,name from owners where id=any($1)', [[t.from_id, t.to_id]])).rows, nm = id => on.find(o => o.id === id).name;
      await log(c, me.id, 'trade', `Trade: ${nm(t.to_id)} gets ${names(t.give, t.give_picks)}${cash > 0 ? ' and ' + money(cash) + ' of cap in ' + cys.join(', ') : ''}; ${nm(t.from_id)} gets ${names(t.get, t.get_picks)}${cash < 0 ? ' and ' + money(-cash) + ' of cap in ' + cys.join(', ') : ''}`, { trade: t.id, give: t.give, get: t.get, cash, seasons: cys });
    } else throw fail(400, 'Unknown action');
    await c.query('commit'); res.json({ ok: true });
  } catch (e) { await c.query('rollback'); throw e; } finally { c.release(); }
}));

/* ---------- commissioner ---------- */
async function resetLink(c, id) { const tok = newToken(); await c.query('update owners set token_hash=$1,updated_at=now() where id=$2', [sha(tok), id]); return tok; }
app.post('/api/admin/bootstrap', wrap(async (req, res) => { // first run: trade the ADMIN_KEY for every owner's personal link
  if (!ADMIN_KEY || String(req.body.key || '') !== ADMIN_KEY) throw fail(403, 'Wrong admin key');
  const base = req.protocol + '://' + req.get('host'), o = (await q('select id,name from owners order by id')).rows, out = [];
  for (const x of o) out.push({ id: x.id, name: x.name, link: base + '/l/' + await resetLink(pool, x.id) });
  await log(pool, null, 'links', 'Personal sign-in links were issued for every owner'); res.json({ links: out });
}));
app.post('/api/admin/links/:id', wrap(async (req, res) => {
  const me = needCommish(req), id = +req.params.id, o = (await q('select name from owners where id=$1', [id])).rows[0]; if (!o) throw fail(404, 'No such owner');
  const tok = await resetLink(pool, id); await log(pool, me.id, 'links', `New sign-in link issued for ${o.name}`);
  res.json({ link: req.protocol + '://' + req.get('host') + '/l/' + tok });
}));
app.post('/api/admin/contracts', wrap(async (req, res) => { // sign a player
  const me = needCommish(req), b = req.body || {}, owner = +b.owner, salary = +b.salary, years = +b.years;
  if (!b.player || !Number.isInteger(owner) || !(salary >= 0) || !(years >= 1 && years <= 5)) throw fail(400, 'Player, team, salary and 1 to 5 years are needed');
  const c = await pool.connect();
  try {
    await c.query('begin');
    const rook = b.acquired === 'Rookie';
    const r = await c.query('insert into contracts(player,pos,nfl,owner_id,salary,years,taxi,acquired,kind,start_season) values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) returning id', [String(b.player).trim().slice(0, 60), String(b.pos || '').slice(0, 3).toUpperCase(), String(b.nfl || '').slice(0, 4).toUpperCase(), owner, salary, years, !!b.taxi, String(b.acquired || 'Signed').slice(0, 60), rook ? 'rookie' : 'fa', rook ? S.season - (3 - years) : S.season]);
    if (await capRoom(c, owner) < -0.005) throw fail(400, 'That signing would put the team over the cap');
    const o = (await c.query('select name from owners where id=$1', [owner])).rows[0];
    await log(c, me.id, 'signing', `${o.name} signed ${String(b.player).trim()} for ${money(salary)} over ${years} year${years === 1 ? '' : 's'}${rook ? ' (rookie deal)' : ''}${b.taxi ? ' (taxi)' : ''}`, { contract: r.rows[0].id });
    await c.query('commit'); res.json({ id: r.rows[0].id });
  } catch (e) { await c.query('rollback'); throw e; } finally { c.release(); }
}));
app.patch('/api/admin/contracts/:id', wrap(async (req, res) => { // correct a contract
  const me = needCommish(req), b = req.body || {}, c = await pool.connect();
  try {
    await c.query('begin');
    const x = (await c.query("select * from contracts where id=$1 and status='active' for update", [+req.params.id])).rows[0]; if (!x) throw fail(404, 'No such contract');
    const n = { owner_id: b.owner != null ? +b.owner : x.owner_id, salary: b.salary != null ? +b.salary : +x.salary, years: b.years != null ? +b.years : x.years, taxi: b.taxi != null ? !!b.taxi : x.taxi };
    if (!(n.salary >= 0) || !(n.years >= 0 && n.years <= 5) || !Number.isInteger(n.owner_id)) throw fail(400, 'Check the salary, years and team');
    await c.query('update contracts set owner_id=$1,salary=$2,years=$3,taxi=$4,updated_at=now() where id=$5', [n.owner_id, n.salary, n.years, n.taxi, x.id]);
    const ch = []; if (n.owner_id !== x.owner_id) ch.push('team'); if (n.salary !== +x.salary) ch.push(`salary ${money(x.salary)} to ${money(n.salary)}`); if (n.years !== x.years) ch.push(`years ${x.years} to ${n.years}`); if (n.taxi !== x.taxi) ch.push(n.taxi ? 'moved to taxi' : 'moved off taxi');
    await log(c, me.id, 'correction', `Commissioner corrected ${x.player}: ${ch.join(', ') || 'no change'}`, { contract: x.id, before: { owner_id: x.owner_id, salary: +x.salary, years: x.years, taxi: x.taxi }, after: n });
    await c.query('commit'); res.json({ ok: true });
  } catch (e) { await c.query('rollback'); throw e; } finally { c.release(); }
}));
app.post('/api/admin/cut/:id', wrap(async (req, res) => { // release a player with a dead-money share
  const me = needCommish(req), pct = +req.body.pct, c = await pool.connect();
  if (!(pct >= 0 && pct <= 100)) throw fail(400, 'Dead-money share must be 0 to 100');
  try {
    await c.query('begin');
    const x = (await c.query("select c.*,o.name owner from contracts c join owners o on o.id=c.owner_id where c.id=$1 and c.status='active' for update", [+req.params.id])).rows[0]; if (!x) throw fail(404, 'No such contract');
    const amt = x.taxi ? 0 : +(x.salary * pct / 100).toFixed(2);
    await c.query("update contracts set status='cut',updated_at=now() where id=$1", [x.id]);
    if (amt) await c.query('insert into dead_money(owner_id,player,amount,season) values($1,$2,$3,$4)', [x.owner_id, x.player, amt, S.season]);
    await log(c, me.id, 'cut', `${x.owner} cut ${x.player}${amt ? ', ' + money(amt) + ' of dead money' : ''}`, { contract: x.id, pct, dead: amt });
    await c.query('commit'); res.json({ ok: true, dead: amt });
  } catch (e) { await c.query('rollback'); throw e; } finally { c.release(); }
}));

/* ---------- league chat ---------- */
app.get('/api/messages', wrap(async (req, res) => { needMe(req); const r = await q('select m.id,m.at,m.body,m.owner_id,o.name from messages m join owners o on o.id=m.owner_id order by m.id desc limit 80'); res.json({ messages: r.rows.reverse() }); }));
app.post('/api/messages', wrap(async (req, res) => { const me = needMe(req), body = String(req.body.body || '').trim().slice(0, 500); if (!body) throw fail(400, 'Write something first'); await q('insert into messages(owner_id,body) values($1,$2)', [me.id, body]); res.json({ ok: true }); }));

/* ---------- the standalone league engine ---------- */
const ctx = { q, pool, wrap, fail, needMe, needCommish, log, money, capRoom, S, CAP };
const L = require('./league.js')(app, ctx);

/* ---------- the site ---------- */
app.use('/api', (req, res) => res.status(404).json({ error: 'No such endpoint' }));
['/server.js', '/league.js', '/seed.json', '/package.json', '/package-lock.json', '/render.yaml', '/README.md'].forEach(f => app.get(f, (req, res) => res.status(404).end()));
app.use(express.static(path.join(__dirname), { index: 'index.html', extensions: ['html'], dotfiles: 'ignore', setHeaders: (res, p) => { if (/\.(html|js|webmanifest)$/.test(p)) res.setHeader('Cache-Control', 'no-cache'); } }));

if (!SECRET || SECRET.length < 16) { console.error('SESSION_SECRET is missing or too short'); process.exit(1); }
init().then(() => L.init()).then(() => app.listen(PORT, () => console.log('Cap Room is up on ' + PORT))).catch(e => { console.error('Could not start', e); process.exit(1); });
