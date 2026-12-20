// Cap Room standalone league engine: lineups with kickoff locks, schedule, scoring, standings, playoffs,
// waivers, cuts, picks, and the offseason (rollover, tags, extensions, rookie draft, auction, restricted free agents).
// NFL data (players, schedule, stats) comes from the Sleeper feeds, which do not need a Sleeper league.
module.exports = function (app, ctx) {
  const { q, pool, wrap, fail, needMe, needCommish, log, money, S, CAP } = ctx;
  const FEED = process.env.NFL_FEED || 'https://api.sleeper.app', SAPI = FEED + '/v1';
  const SLOTS = ['QB', 'RB', 'RB', 'WR', 'WR', 'WR', 'TE', 'FX', 'FX', 'SF', 'K'];
  const ELIG = { QB: ['QB'], RB: ['RB'], WR: ['WR'], TE: ['TE'], K: ['K'], FX: ['RB', 'WR', 'TE'], SF: ['QB', 'RB', 'WR', 'TE'] };
  const POSQ = '&position[]=QB&position[]=RB&position[]=WR&position[]=TE&position[]=K';
  const DEF_SCORING = { pass_yd: .04, pass_td: 4, pass_int: -1, pass_2pt: 2, rush_yd: .1, rush_td: 6, rush_2pt: 2, rec: .5, rec_yd: .1, rec_td: 6, rec_2pt: 2, fum_lost: -2, fgm_0_19: 3, fgm_20_29: 3, fgm_30_39: 3, fgm_40_49: 4, fgm_50p: 5, xpm: 1, fgmiss: -1, xpmiss: -1, kr_yd: .02, pr_yd: .02 };
  const DEF = { season: 2026, standalone: false, scoring: DEF_SCORING, rookie_scale: [16, 15, 14, 13, 12, 11, 10, 9, 8, 7, 6, 5, 4, 3, 2, 1], waiver_min: 1, sleeper_league: '1383959517712093184', roster_max: 26, acq_max: 20, bid_clock: 25, ir: { slots: 4, out: false, doubtful: false, sus: false, na: false, cov: true, dnr: false }, taxi: { slots: 4, years: 1, vets: false, deadline: 0 } };
  // taxi squad, also Sleeper's way: limited slots, only young players unless veterans are allowed, and a promoted player cannot go back
  const TX = () => SET.taxi || DEF.taxi, taxiOk = exp => TX().vets || (exp != null && exp <= TX().years);
  // injured reserve works the way Sleeper's does: a set number of slots, and only players with a qualifying injury status may sit there
  const irOk = inj => { const s = String(inj || '').toLowerCase(), r = SET.ir || DEF.ir; return ['ir', 'pup', 'nfi'].includes(s) || (s === 'out' && r.out) || (s === 'doubtful' && r.doubtful) || (s === 'sus' && r.sus) || (s === 'na' && r.na) || (s === 'cov' && r.cov) || (s === 'dnr' && r.dnr); };
  const nrm = s => (s || '').toLowerCase().replace(/[.'’`-]/g, '').replace(/\s+(jr|sr|ii|iii|iv|v)$/, '').replace(/\s+/g, ' ').trim();
  const r2 = n => +(+n).toFixed(2);

  /* ---------- settings ---------- */
  let SET = { ...DEF };
  async function loadSet() { const r = await q('select key,value from settings'); r.rows.forEach(x => { if (x.key in DEF) SET[x.key] = x.value; }); S.season = +SET.season; }
  async function saveSet(key, value, c = pool) { await c.query('insert into settings(key,value) values($1,$2) on conflict(key) do update set value=$2', [key, JSON.stringify(value)]); if (key in DEF) SET[key] = value; S.season = +SET.season; }
  async function getKey(key, c = pool) { const r = await c.query('select value from settings where key=$1', [key]); return r.rows[0] ? r.rows[0].value : null; }

  /* ---------- NFL feeds, cached ---------- */
  const TTLX = process.env.FEED_TTL != null ? +process.env.FEED_TTL : null, tt = ms => TTLX != null ? TTLX : ms; // tests turn the caches off
  const cache = new Map();
  async function sget(url, ttl, ms = 20000) {
    const c = cache.get(url), now = Date.now(); if (c && now - c.at < tt(ttl)) return c.v;
    try { const r = await fetch(url, { signal: AbortSignal.timeout(ms) }); if (!r.ok) throw new Error('The stats feed answered ' + r.status); const v = await r.json(); cache.set(url, { at: now, v }); return v; }
    catch (e) { if (c) return c.v; throw fail(503, 'The NFL data feed is not answering right now'); }
  }
  let PL = null; // sid -> {n,pos,tm,exp,rank}
  async function players() {
    if (PL && Date.now() - PL.at < 432e5) return PL;
    let all; try { const r = await fetch(SAPI + '/players/nfl', { signal: AbortSignal.timeout(90000) }); if (!r.ok) throw 0; all = await r.json(); } catch (e) { if (PL) return PL; throw fail(503, 'The player list is not loading right now'); }
    const m = {}, by = {};
    const OK = ['QB', 'RB', 'WR', 'TE', 'K'];
    for (const id in all) { const p = all[id], pos = OK.includes(p.position) ? p.position : (p.fantasy_positions || []).find(v => OK.includes(v)); if (!pos) continue; const x = { n: p.full_name || ((p.first_name || '') + ' ' + (p.last_name || '')).trim(), pos, tm: p.team || '', exp: p.years_exp, rank: p.search_rank || 9e6, act: !!p.active, inj: p.injury_status || '' }; m[id] = x; (by[nrm(x.n)] = by[nrm(x.n)] || []).push(id); }
    return PL = { at: Date.now(), m, by };
  }
  async function nflState() { const st = await sget(SAPI + '/state/nfl', 6e4); const same = String(st.season) === String(SET.season), inS = same && st.season_type === 'regular'; return { season: +SET.season, inSeason: inS, week: inS ? Math.max(1, Math.min(17, +st.week || 1)) : 0, over: +st.season > +SET.season || (same && st.season_type === 'post'), raw: st }; }
  async function sched(week) { const all = await sget(FEED + '/schedule/nfl/regular/' + SET.season, 3e4), g = all.filter(x => x.week === week), by = {}; g.forEach(x => { by[x.home] = by[x.away] = x.status; }); return { by, n: g.length, complete: g.length > 0 && g.every(x => x.status === 'complete') }; }
  const isLocked = (sc, tm) => !!(tm && sc.by[tm] && sc.by[tm] !== 'pre_game');
  async function stats(week, final) { const st = await sget(FEED + '/stats/nfl/' + SET.season + '/' + week + '?season_type=regular' + POSQ, final ? 36e5 : 25e3, 45000), sc = SET.scoring || DEF_SCORING, m = {}; (Array.isArray(st) ? st : []).forEach(r => { if (!r.player_id || !r.stats) return; let t = 0; for (const k in sc) { const v = r.stats[k]; if (v) t += v * sc[k]; } m[r.player_id] = r2(t); }); return m; }

  /* ---------- rosters and lineups ---------- */
  const contractsAll = (c = pool) => c.query("select id,player,pos,nfl,owner_id,salary::float,years,taxi,ir,sid,kind from contracts where status='active' order by owner_id,salary desc").then(r => r.rows);
  const owners = (c = pool) => c.query('select id,name,team,roster_id from owners order by id').then(r => r.rows);
  function autoLineup(own) { const used = new Set, pool2 = own.filter(x => !x.taxi && !x.ir && x.sid); return SLOTS.map(sl => { const p = pool2.find(x => !used.has(x.sid) && ELIG[sl].includes(x.pos)); if (p) used.add(p.sid); return p ? p.sid : null; }); }
  async function lineupsFor(week, cs, c = pool) {
    const rows = (await c.query('select distinct on (owner_id) owner_id,week,slots from lineup where season=$1 and week<=$2 order by owner_id,week desc', [SET.season, week])).rows, out = {};
    const byOwner = {}; cs.forEach(x => (byOwner[x.owner_id] = byOwner[x.owner_id] || []).push(x));
    for (const id in byOwner) { const own = byOwner[id], ok = new Set(own.filter(x => !x.taxi && !x.ir && x.sid).map(x => x.sid)), row = rows.find(r => r.owner_id === +id); out[id] = row ? SLOTS.map((_, i) => ok.has(row.slots[i]) ? row.slots[i] : null) : autoLineup(own); }
    return out;
  }
  const wkCache = new Map();
  async function weekData(week) { // every team's starters and points for one week
    const k = SET.season + '|' + week, hit = wkCache.get(k); if (hit && Date.now() - hit.at < tt(2e4)) return hit.v;
    const saved = (await q('select owner_id,points::float,starters,pp from scores where season=$1 and week=$2 and final', [SET.season, week])).rows, os = await owners();
    let v;
    if (saved.length >= os.length) v = { final: true, rows: saved.map(r => ({ owner: r.owner_id, starters: r.starters, pp: r.pp, points: r.points, players: Object.keys(r.pp) })) };
    else {
      const st = await nflState(), cs = await contractsAll(), lu = await lineupsFor(week, cs), live = st.inSeason && week <= st.week || st.over;
      let pts = {}, done = false; if (live) { const sc = await sched(week); done = sc.complete || st.over || week < st.week; pts = await stats(week, done); }
      const rows = os.map(o => { const mine = cs.filter(x => x.owner_id === o.id && x.sid), pp = {}; mine.forEach(x => { pp[x.sid] = pts[x.sid] || 0; }); const starters = lu[o.id] || SLOTS.map(() => null); return { owner: o.id, starters, pp, players: mine.map(x => x.sid), points: r2(starters.reduce((s, sid) => s + (sid ? pp[sid] || 0 : 0), 0)) }; });
      if (done && SET.standalone) { for (const r of rows) await q('insert into scores(season,week,owner_id,points,starters,pp,final) values($1,$2,$3,$4,$5,$6,true) on conflict(season,week,owner_id) do update set points=$4,starters=$5,pp=$6,final=true', [SET.season, week, r.owner, r.points, JSON.stringify(r.starters), JSON.stringify(r.pp)]); }
      v = { final: done, rows };
    }
    wkCache.set(k, { at: Date.now(), v }); return v;
  }
  async function standings(c = pool) {
    const os = await owners(c), g = (await c.query("select week,a,b from games where season=$1 and kind='reg'", [SET.season])).rows, sc = (await c.query('select week,owner_id,points::float from scores where season=$1 and final', [SET.season])).rows;
    const pt = {}; sc.forEach(r => { pt[r.week + '|' + r.owner_id] = r.points; });
    const t = os.map(o => ({ id: o.id, name: o.name, team: o.team, w: 0, l: 0, t: 0, pf: 0, pa: 0, hi: 0 }));
    g.forEach(x => { const a = pt[x.week + '|' + x.a], b = pt[x.week + '|' + x.b]; if (a == null || b == null) return; const A = t[x.a], B = t[x.b]; A.pf += a; A.pa += b; B.pf += b; B.pa += a; A.hi = Math.max(A.hi, a); B.hi = Math.max(B.hi, b); if (a > b) { A.w++; B.l++; } else if (b > a) { B.w++; A.l++; } else { A.t++; B.t++; } });
    t.forEach(x => { x.pf = r2(x.pf); x.pa = r2(x.pa); });
    return t.slice().sort((a, b) => (b.w + b.t / 2) - (a.w + a.t / 2) || b.pf - a.pf || b.hi - a.hi);
  }
  async function ensurePlayoffs() { // seed the semifinal after Week 14, the final after Week 15
    const g = (await q("select week,a,b,kind,slot from games where season=$1 and week>=15", [SET.season])).rows, fin = async w => (await q('select count(*)::int n from scores where season=$1 and week=$2 and final', [SET.season, w])).rows[0].n >= 8;
    if (!g.length && await fin(14)) { const s = await standings(); await q("insert into games(season,week,a,b,kind,slot) values($1,15,$2,$3,'semi',1),($1,15,$4,$5,'semi',2)", [SET.season, s[0].id, s[3].id, s[1].id, s[2].id]); await log(pool, null, 'playoffs', `Playoffs set: ${s[0].name} vs ${s[3].name}, ${s[1].name} vs ${s[2].name}`); }
    else if (g.length && !g.some(x => x.week === 16) && await fin(15)) {
      const sc = (await q('select owner_id,points::float from scores where season=$1 and week=15', [SET.season])).rows, p = id => (sc.find(r => r.owner_id === id) || {}).points || 0, semis = g.filter(x => x.kind === 'semi').sort((a, b) => a.slot - b.slot);
      const res = semis.map(x => p(x.a) >= p(x.b) ? [x.a, x.b] : [x.b, x.a]);
      for (const w of [16, 17]) await q("insert into games(season,week,a,b,kind,slot) values($1,$2,$3,$4,'final',1),($1,$2,$5,$6,'third',2)", [SET.season, w, res[0][0], res[1][0], res[0][1], res[1][1]]);
    }
  }

  /* ---------- waivers ---------- */
  async function roomFor(c, id) { const held = (await c.query("select coalesce(sum((rfa_offer->>'price')::numeric),0)::float h from contracts where status='rfa' and (rfa_offer->>'to')::int=$1", [id])).rows[0].h; return r2(await ctx.capRoom(c, id) - held); }
  const rosterCount = (c, id) => c.query("select count(*)::int n from contracts where owner_id=$1 and status='active' and not taxi and not ir", [id]).then(r => r.rows[0].n);
  const acqCount = (c, id) => c.query("select count(*)::int n from claims where owner_id=$1 and season=$2 and status='won'", [id, SET.season]).then(r => r.rows[0].n);
  async function cutContract(c, x, actor, why) { // release with dead money: 50% this season, 35% next, 25% after
    const rows = []; if (!x.taxi) for (let k = 0; k < Math.max(1, x.years); k++) rows.push([SET.season + k, r2(x.salary * [50, 35][k] / 100 || x.salary * .25)]);
    await c.query("update contracts set status='cut',updated_at=now() where id=$1", [x.id]);
    for (const [ssn, amt] of rows) if (amt) await c.query('insert into dead_money(owner_id,player,amount,season) values($1,$2,$3,$4)', [x.owner_id, x.player, amt, ssn]);
    await log(c, actor, 'cut', `${x.owner || 'A team'} cut ${x.player}${rows[0] && rows[0][1] ? ', ' + money(rows[0][1]) + ' of dead money this season' + (rows[1] ? ' and ' + money(rows[1][1]) + ' next' : '') : ''}${why || ''}`, { contract: x.id, dead: rows, season: SET.season });
    return rows;
  }
  async function runWaivers(actor = null) {
    const c = await pool.connect(), out = { won: 0, lost: 0 };
    try {
      await c.query('begin');
      const st = await nflState(), rank = {}, plm = (await players()).m; (await standings(c)).forEach((t, i) => { rank[t.id] = i; });
      const cl = (await c.query("select cl.*,o.name owner from claims cl join owners o on o.id=cl.owner_id where cl.status='pending' and cl.season=$1 for update of cl", [SET.season])).rows.sort((a, b) => b.bid - a.bid || rank[b.owner_id] - rank[a.owner_id] || a.id - b.id);
      for (const x of cl) {
        let why = '';
        const taken = (await c.query("select 1 from contracts where sid=$1 and status in('active','rfa')", [x.sid])).rows.length;
        if (taken) why = 'Another team got him first';
        else if (st.inSeason && st.week > 14) why = 'Rosters are locked after Week 14';
        else if ((await c.query("select player,sid from contracts where owner_id=$1 and status='active' and ir", [x.owner_id])).rows.some(v => !irOk((plm[v.sid] || {}).inj))) why = 'A player on your injured reserve is healthy again. Activate or cut him before adding anyone';
        else if (await acqCount(c, x.owner_id) >= SET.acq_max) why = `Already at the ${SET.acq_max} pickups allowed this season`;
        else if ((await c.query("select 1 from transactions where kind='cut' and actor=$1 and at>now()-interval '28 days' and (detail->>'sid')=$2", [x.owner_id, x.sid])).rows.length) why = 'You cut him within the last four weeks';
        else {
          await c.query('savepoint w');
          let drop = null; if (x.drop_id) { drop = (await c.query("select c.*,o.name owner from contracts c join owners o on o.id=c.owner_id where c.id=$1 and c.status='active' and c.owner_id=$2", [x.drop_id, x.owner_id])).rows[0]; if (drop) { drop.salary = +drop.salary; await cutContract(c, drop, x.owner_id, ' to make room'); } }
          await c.query("insert into contracts(player,pos,nfl,owner_id,salary,years,acquired,sid,kind,start_season) values($1,$2,$3,$4,$5,1,$6,$7,'fa',$8)", [x.player, x.pos, x.nfl, x.owner_id, x.bid, 'Waiver' + (st.week ? ' wk ' + st.week : ''), x.sid, SET.season]);
          if (await rosterCount(c, x.owner_id) > SET.roster_max) why = `Roster is full at ${SET.roster_max}. Name a player to drop with the claim`;
          else if (await roomFor(c, x.owner_id) < -0.005) why = 'Not enough cap room for the bid';
          if (why) await c.query('rollback to savepoint w');
          else await log(c, actor, 'waiver', `${x.owner} claimed ${x.player} for ${money(x.bid)}`, { claim: x.id, sid: x.sid, season: SET.season });
        }
        await c.query('update claims set status=$1,note=$2,processed_at=now() where id=$3', [why ? 'lost' : 'won', why, x.id]); why ? out.lost++ : out.won++;
      }
      await saveSet2(c, 'waiver_last_run', etNow().date);
      await c.query('commit');
    } catch (e) { await c.query('rollback'); throw e; } finally { c.release(); }
    return out;
  }
  const saveSet2 = (c, key, value) => c.query('insert into settings(key,value) values($1,$2) on conflict(key) do update set value=$2', [key, JSON.stringify(value)]);
  function etNow() { const p = {}; new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', weekday: 'short', hour: 'numeric', hour12: false, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date()).forEach(x => { p[x.type] = x.value; }); return { day: p.weekday, hour: +p.hour % 24, date: `${p.year}-${p.month}-${p.day}` }; }

  /* ---------- housekeeping: runs every minute and before office reads ---------- */
  // Housekeeping only touches the database while people are using the app, at waiver time, and every six hours.
  // A keep-awake ping on /api/health never wakes it, so a free Neon database can still scale to zero overnight.
  let ticking = false, lastTick = 0, lastSweep = 0, waiverDay = null, waiverTry = 0;
  const IDLE = +(process.env.IDLE_MS || 20 * 6e4);
  async function tick(force) {
    if (ticking || (!force && Date.now() - lastTick < tt(5e4))) return;
    const now = Date.now(), e0 = etNow(), busy = force || now - (S.lastApi || 0) < IDLE, sweep = now - lastSweep > 6 * 36e5,
      waiverDue = SET.standalone && e0.hour >= 11 && e0.day !== 'Tue' && waiverDay !== e0.date && now - waiverTry > 30 * 6e4;
    if (!busy && !sweep && !waiverDue) return;
    ticking = true; lastTick = now; if (sweep) lastSweep = now;
    try {
      await loadSet();
      const late = (await q("select c.*,o.name owner from contracts c join owners o on o.id=c.prev_owner where c.status='rfa' and c.rfa_offer is not null and (c.rfa_offer->>'until')::bigint<$1", [Date.now()])).rows;
      for (const x of late) await settleRfa(x, false, null);
      await roomClose();
      if (!SET.standalone) return;
      const st = await nflState();
      if (st.inSeason || st.over) { for (const w of st.over ? [14, 15, 16, 17] : [st.week - 1, st.week]) if (w >= 1) await weekData(w).catch(() => { }); await ensurePlayoffs(); }
      const e = etNow(); if (e.hour >= 11 && e.day !== 'Tue' && waiverDay !== e.date) { waiverTry = Date.now(); if (await getKey('waiver_last_run') === e.date) waiverDay = e.date; else if (!(await getKey('room') || {}).open) { await runWaivers(); waiverDay = e.date; } }
    } catch (e) { console.error('tick', e.message || e); } finally { ticking = false; }
  }

  /* ---------- Sleeper-shaped league endpoints, so the app reads this league the same way it reads Sleeper ---------- */
  app.get('/api/sl', wrap(async (req, res) => { res.json({ league_id: 'cap-room', name: 'Premier GM League', season: String(SET.season), settings: { playoff_week_start: 15, reserve_slots: (SET.ir || DEF.ir).slots, taxi_slots: TX().slots }, scoring_settings: SET.scoring, roster_positions: SLOTS }); }));
  app.get('/api/sl/state', wrap(async (req, res) => { const st = await nflState(); res.json(st.raw); }));
  app.get('/api/sl/users', wrap(async (req, res) => { res.json((await owners()).map(o => ({ user_id: 'o' + o.id, display_name: o.name, metadata: { team_name: o.team } }))); }));
  app.get('/api/sl/rosters', wrap(async (req, res) => {
    const os = await owners(), cs = await contractsAll(), st = await nflState(), lu = await lineupsFor(Math.max(1, st.week || 1), cs), tb = await standings();
    res.json(os.map(o => { const mine = cs.filter(x => x.owner_id === o.id && x.sid), s = tb.find(x => x.id === o.id); return { roster_id: o.roster_id, owner_id: 'o' + o.id, players: mine.map(x => x.sid), taxi: mine.filter(x => x.taxi).map(x => x.sid), reserve: mine.filter(x => x.ir).map(x => x.sid), starters: (lu[o.id] || []).map(x => x || '0'), settings: { wins: s.w, losses: s.l, ties: s.t, fpts: Math.floor(s.pf), fpts_decimal: Math.round(s.pf % 1 * 100), fpts_against: Math.floor(s.pa), fpts_against_decimal: Math.round(s.pa % 1 * 100) } }; }));
  }));
  app.get('/api/sl/matchups/:w', wrap(async (req, res) => {
    const w = +req.params.w; if (!(w >= 1 && w <= 18)) return res.json([]);
    const os = await owners(), g = (await q('select a,b,kind,slot from games where season=$1 and week=$2 order by kind,slot,a', [SET.season, w])).rows, d = await weekData(w), mid = {};
    g.forEach((x, i) => { mid[x.a] = mid[x.b] = i + 1; });
    res.json(d.rows.map(r => ({ roster_id: os.find(o => o.id === r.owner).roster_id, matchup_id: mid[r.owner] || null, points: r.points, starters: r.starters.map(x => x || '0'), starters_points: r.starters.map(x => x ? r.pp[x] || 0 : 0), players: r.players, players_points: r.pp })));
  }));
  app.get('/api/sl/winners_bracket', wrap(async (req, res) => {
    const os = await owners(), rid = id => os.find(o => o.id === id).roster_id, g = (await q('select week,a,b,kind,slot from games where season=$1 and week>=15 order by week,slot', [SET.season])).rows, sc = (await q('select week,owner_id,points::float from scores where season=$1 and week>=15 and final', [SET.season])).rows;
    const p = (id, ws) => ws.every(w => sc.some(r => r.week === w && r.owner_id === id)) ? ws.reduce((s, w) => s + sc.find(r => r.week === w && r.owner_id === id).points, 0) : null, out = [];
    const row = (x, r, m, ws, extra) => { const a = p(x.a, ws), b = p(x.b, ws), dn = a != null && b != null; out.push({ r, m, t1: rid(x.a), t2: rid(x.b), w: dn ? rid(a >= b ? x.a : x.b) : null, l: dn ? rid(a >= b ? x.b : x.a) : null, ...extra }); };
    g.filter(x => x.kind === 'semi').forEach(x => row(x, 1, x.slot, [15]));
    const f = g.find(x => x.week === 16 && x.kind === 'final'), t = g.find(x => x.week === 16 && x.kind === 'third');
    if (f) row(f, 2, 3, [16, 17], { p: 1 }); else if (out.length) out.push({ r: 2, m: 3, t1: null, t2: null, w: null, l: null, p: 1, t1_from: { w: 1 }, t2_from: { w: 2 } });
    if (t) row(t, 2, 4, [16, 17], { p: 3 }); else if (out.length) out.push({ r: 2, m: 4, t1: null, t2: null, w: null, l: null, p: 3, t1_from: { l: 1 }, t2_from: { l: 2 } });
    res.json(out);
  }));

  /* ---------- the office: one read for everything an owner needs ---------- */
  app.get('/api/office', wrap(async (req, res) => {
    await tick(); const me = req.me, st = await nflState().catch(() => ({ season: +SET.season, inSeason: false, week: 0 })), os = await owners(), rooms = {};
    for (const o of os) rooms[o.id] = await roomFor(pool, o.id);
    const [claims, picks, trades, poolRows, counts, room] = await Promise.all([
      q("select cl.id,cl.owner_id,cl.player,cl.pos,cl.nfl,cl.status,cl.note,cl.created_at,cl.processed_at,cl.drop_id,case when cl.status='pending' and cl.owner_id<>$2 then null else cl.bid::float end bid from claims cl where cl.season=$1 and (cl.status<>'pending' or cl.owner_id=$2) order by cl.id desc limit 60", [SET.season, me ? me.id : -1]),
      q('select id,season,round,orig,owner_id,slot,used from picks where season>=$1 order by season,round,slot nulls last,orig', [SET.season]),
      q("select * from trades where status='pending' or decided_at>now()-interval '14 days' order by id desc limit 40"),
      q("select x.id,x.player,x.pos,x.nfl,x.sid,x.salary::float,x.status,x.prev_owner,x.kind,x.tags,x.rfa_offer from contracts x where x.status in('rfa','expired') and x.season_out is null and not exists(select 1 from contracts y where y.sid=x.sid and y.status='active') order by x.salary desc"),
      q("select owner_id,count(*)::int n from claims where season=$1 and status='won' group by owner_id", [SET.season]), getKey('room')]);
    res.json({ season: +SET.season, week: st.week, inSeason: st.inSeason, standalone: !!SET.standalone, rooms, cap: CAP, acqMax: SET.acq_max, rosterMax: SET.roster_max, waiverMin: SET.waiver_min, acq: counts.rows, claims: claims.rows, picks: picks.rows, trades: trades.rows.map(t => ({ ...t, cash: +t.cash })), pool: poolRows.rows, room: room && room.open ? { type: room.type } : null, standings: await standings(), scale: SET.rookie_scale, extProps: (await q("select id,owner_id,contract_id,player,years,salary::float,note,flags,status,reply,created_at from ext_proposals where status='pending' or decided_at>now()-interval '30 days' order by id desc limit 40")).rows, capMoves: (await q('select owner_id,season,sum(amount)::float amount from cap_moves where season>$1 group by owner_id,season having sum(amount)<>0 order by season,owner_id', [SET.season])).rows, ir: await irInfo(me), taxi: await taxiInfo(me) });
  }));
  async function irInfo(me) { const out = { slots: (SET.ir || DEF.ir).slots, mine: [] }; if (!me) return out; const pl = await players().catch(() => ({ m: {} })), cs = (await q("select id,player,pos,sid,ir,taxi from contracts where owner_id=$1 and status='active' order by salary desc", [me.id])).rows; out.mine = cs.filter(x => !x.taxi).map(x => ({ id: x.id, player: x.player, pos: x.pos, ir: x.ir, status: (pl.m[x.sid] || {}).inj || '', ok: irOk((pl.m[x.sid] || {}).inj) })).filter(x => x.ir || x.ok); return out; }
  app.post('/api/ir/:id', wrap(async (req, res) => { // move a player onto or off injured reserve
    const me = needMe(req), on = !!req.body.on, c = await pool.connect();
    try {
      await c.query('begin');
      const x = (await c.query("select c.*,o.name owner from contracts c join owners o on o.id=c.owner_id where c.id=$1 and c.status='active' for update of c", [+req.params.id])).rows[0];
      if (!x || (x.owner_id !== me.id && !me.is_commish)) throw fail(403, 'That player is not on your roster');
      if (!SET.standalone && !me.is_commish) throw fail(400, 'Injured reserve is still managed in Sleeper until the league switches over');
      if (x.ir === on) throw fail(400, on ? x.player + ' is already on injured reserve' : x.player + ' is not on injured reserve'); if (x.taxi) throw fail(400, 'Taxi players cannot go on injured reserve');
      if (on) {
        const inj = ((await players()).m[x.sid] || {}).inj; if (!irOk(inj) && !me.is_commish) throw fail(400, `${x.player} is listed as ${inj || 'healthy'}, which does not qualify for injured reserve`);
        if ((await c.query("select count(*)::int n from contracts where owner_id=$1 and status='active' and ir", [x.owner_id])).rows[0].n >= (SET.ir || DEF.ir).slots) throw fail(400, 'All ' + (SET.ir || DEF.ir).slots + ' injured reserve slots are full');
        const st = await nflState(); if (st.inSeason && x.sid) { const lu = (await lineupsFor(st.week, await contractsAll(c), c))[x.owner_id] || []; if (lu.includes(x.sid)) { await guardMove(c, [x.id]); } }
      }
      await c.query('update contracts set ir=$1,updated_at=now() where id=$2', [on, x.id]);
      if (!on && await rosterCount(c, x.owner_id) > SET.roster_max) throw fail(400, `Activating him would put the roster over ${SET.roster_max}. Cut or move someone first`);
      await log(c, me.id, 'ir', on ? `${x.owner} placed ${x.player} on injured reserve` : `${x.owner} activated ${x.player} from injured reserve`, { contract: x.id });
      await c.query('commit'); wkCache.clear(); res.json({ ok: true });
    } catch (e) { await c.query('rollback'); throw e; } finally { c.release(); }
  }));
  async function taxiInfo(me) { const out = { slots: TX().slots, years: TX().years, vets: TX().vets, mine: [] }; if (!me) return out; const pl = await players().catch(() => ({ m: {} })), cs = (await q("select id,player,pos,sid,ir,taxi,taxi_done,salary::float from contracts where owner_id=$1 and status='active' order by salary desc", [me.id])).rows; out.mine = cs.filter(x => !x.ir).map(x => ({ id: x.id, player: x.player, pos: x.pos, taxi: x.taxi, salary: x.salary, exp: (pl.m[x.sid] || {}).exp, ok: !x.taxi_done && taxiOk((pl.m[x.sid] || {}).exp) })).filter(x => x.taxi || x.ok); return out; }
  app.post('/api/taxi/:id', wrap(async (req, res) => { // move a player onto the taxi squad, or promote him off it
    const me = needMe(req), on = !!req.body.on, c = await pool.connect();
    try {
      await c.query('begin');
      const x = (await c.query("select c.*,o.name owner from contracts c join owners o on o.id=c.owner_id where c.id=$1 and c.status='active' for update of c", [+req.params.id])).rows[0];
      if (!x || (x.owner_id !== me.id && !me.is_commish)) throw fail(403, 'That player is not on your roster');
      if (!SET.standalone && !me.is_commish) throw fail(400, 'The taxi squad is still managed in Sleeper until the league switches over');
      if (x.taxi === on) throw fail(400, on ? x.player + ' is already on the taxi squad' : x.player + ' is not on the taxi squad'); if (x.ir) throw fail(400, 'Activate him from injured reserve first');
      const st = await nflState();
      if (on) {
        if (!me.is_commish) { if (x.taxi_done) throw fail(400, x.player + ' was promoted from the taxi squad and cannot go back'); const exp = ((await players()).m[x.sid] || {}).exp; if (!taxiOk(exp)) throw fail(400, `${x.player} is not eligible: the taxi squad is for players with ${TX().years} year${TX().years === 1 ? '' : 's'} of experience or less`); if (TX().deadline && st.inSeason) throw fail(400, 'Players cannot be moved onto the taxi squad once the season has started'); }
        if ((await c.query("select count(*)::int n from contracts where owner_id=$1 and status='active' and taxi", [x.owner_id])).rows[0].n >= TX().slots) throw fail(400, 'All ' + TX().slots + ' taxi slots are full');
        if (st.inSeason && x.sid) { const lu = (await lineupsFor(st.week, await contractsAll(c), c))[x.owner_id] || []; if (lu.includes(x.sid)) await guardMove(c, [x.id]); }
      }
      await c.query('update contracts set taxi=$1,taxi_done=taxi_done or $2,updated_at=now() where id=$3', [on, !on, x.id]);
      if (!on) { if (await rosterCount(c, x.owner_id) > SET.roster_max) throw fail(400, `Promoting him would put the roster over ${SET.roster_max}. Cut or move someone first`); if (await roomFor(c, x.owner_id) < -0.005) throw fail(400, `Promoting him puts his ${money(x.salary)} salary on the cap, and there is not enough room`); }
      await log(c, me.id, 'taxi', on ? `${x.owner} moved ${x.player} to the taxi squad` : `${x.owner} promoted ${x.player} from the taxi squad`, { contract: x.id });
      await c.query('commit'); wkCache.clear(); res.json({ ok: true });
    } catch (e) { await c.query('rollback'); throw e; } finally { c.release(); }
  }));
  app.put('/api/lineup', wrap(async (req, res) => {
    const me = needMe(req), slots = req.body.slots; if (!Array.isArray(slots) || slots.length !== SLOTS.length) throw fail(400, 'A lineup has ' + SLOTS.length + ' slots');
    const st = await nflState(); if (!st.inSeason) throw fail(400, 'Lineups open when the season starts');
    const cs = await contractsAll(), mine = cs.filter(x => x.owner_id === me.id && !x.taxi && !x.ir && x.sid), by = {}; mine.forEach(x => { by[x.sid] = x; });
    const clean = slots.map(x => x && x !== '0' ? String(x) : null), seen = new Set;
    clean.forEach((sid, i) => { if (!sid) return; if (!by[sid]) throw fail(400, 'A player in that lineup is not on your active roster'); if (seen.has(sid)) throw fail(400, by[sid].player + ' is in the lineup twice'); seen.add(sid); if (!ELIG[SLOTS[i]].includes(by[sid].pos)) throw fail(400, by[sid].player + ' cannot play the ' + SLOTS[i] + ' slot'); });
    if ((await weekData(st.week)).final) throw fail(400, 'This week is final. The next lineup opens when the new week starts.');
    const cur = (await lineupsFor(st.week, cs))[me.id] || [], was = new Set(cur.filter(Boolean)), sc = await sched(st.week), pl = (await players()).m;
    const moved = [...new Set([...was, ...seen])].filter(sid => was.has(sid) !== seen.has(sid)), stuck = moved.find(sid => isLocked(sc, (pl[sid] || {}).tm || (by[sid] || {}).nfl));
    if (stuck) throw fail(409, ((by[stuck] || {}).player || 'That player') + ' is locked. His game has already kicked off.');
    await q('insert into lineup(season,week,owner_id,slots) values($1,$2,$3,$4) on conflict(season,week,owner_id) do update set slots=$4,updated_at=now()', [SET.season, st.week, me.id, JSON.stringify(clean)]);
    wkCache.clear(); res.json({ ok: true, week: st.week, slots: clean });
  }));
  app.get('/api/players', wrap(async (req, res) => { // free agents, or rookies for the draft
    const pl = await players(), term = nrm(String(req.query.q || '')), pos = String(req.query.pos || ''), rook = req.query.rookies === '1';
    const owned = new Set((await q("select sid from contracts where sid is not null and status in('active','rfa')")).rows.map(r => r.sid)), out = [];
    for (const id in pl.m) { const p = pl.m[id]; if (owned.has(id) || !p.act || (pos && p.pos !== pos) || (rook ? p.exp !== 0 : !p.tm) || (term && !nrm(p.n).includes(term))) continue; out.push({ sid: id, name: p.n, pos: p.pos, nfl: p.tm, rank: p.rank, inj: p.inj }); }
    res.json({ players: out.sort((a, b) => a.rank - b.rank).slice(0, req.query.full === '1' ? 1200 : 60) });
  }));
  app.post('/api/claims', wrap(async (req, res) => {
    const me = needMe(req), sid = String(req.body.sid || ''), bid = r2(req.body.bid), drop = req.body.drop ? +req.body.drop : null, p = (await players()).m[sid];
    if (!SET.standalone) throw fail(400, 'Waivers still run in Sleeper until the league switches over');
    if (!p) throw fail(400, 'Pick a player'); if (!(bid >= SET.waiver_min)) throw fail(400, 'The smallest bid is ' + money(SET.waiver_min));
    const st = await nflState(); if (st.inSeason && st.week > 14) throw fail(400, 'Rosters are locked after Week 14');
    if ((await q("select 1 from contracts where sid=$1 and status in('active','rfa')", [sid])).rows.length) throw fail(400, p.n + ' is already on a roster');
    if (drop && !(await q("select 1 from contracts where id=$1 and owner_id=$2 and status='active'", [drop, me.id])).rows.length) throw fail(400, 'The player to drop is not on your roster');
    if (bid > await roomFor(pool, me.id) + 0.005 && !drop) throw fail(400, 'That bid is more than your cap room');
    await q("update claims set status='replaced',processed_at=now() where owner_id=$1 and sid=$2 and status='pending'", [me.id, sid]);
    const r = await q('insert into claims(season,owner_id,sid,player,pos,nfl,bid,drop_id) values($1,$2,$3,$4,$5,$6,$7,$8) returning id', [SET.season, me.id, sid, p.n, p.pos, p.tm, bid, drop]);
    res.json({ id: r.rows[0].id });
  }));
  app.delete('/api/claims/:id', wrap(async (req, res) => { const me = needMe(req); await q("update claims set status='withdrawn',processed_at=now() where id=$1 and owner_id=$2 and status='pending'", [+req.params.id, me.id]); res.json({ ok: true }); }));
  async function guardMove(c, ids) { // no cuts or trades of a player whose game has started, and no moves after the deadlines
    const st = await nflState(); if (!st.inSeason) return st; const sc = await sched(st.week), pl = (await players()).m;
    const rows = (await c.query('select player,sid,nfl from contracts where id=any($1)', [ids])).rows, hit = rows.find(x => isLocked(sc, (pl[x.sid] || {}).tm || x.nfl));
    if (hit && !(await weekData(st.week)).final) throw fail(409, hit.player + ' is locked because his game has kicked off. This can go through once the week is over.');
    return st;
  }
  ctx.tradeGuard = async (c, t) => { if (!SET.standalone) return; const st = await guardMove(c, t.give.concat(t.get)); if (st.inSeason && st.week > 12) throw fail(400, 'The trade deadline was Week 12'); };
  app.post('/api/cut/:id', wrap(async (req, res) => {
    const me = needMe(req), c = await pool.connect();
    try {
      await c.query('begin');
      const x = (await c.query("select c.*,o.name owner from contracts c join owners o on o.id=c.owner_id where c.id=$1 and c.status='active' for update of c", [+req.params.id])).rows[0];
      if (!x || (x.owner_id !== me.id && !me.is_commish)) throw fail(403, 'That player is not on your roster');
      if (!SET.standalone && !me.is_commish) throw fail(400, 'Cuts still go through the commissioner until the league switches over');
      const st = await guardMove(c, [x.id]); if (st.inSeason && st.week >= 13 && !me.is_commish) throw fail(400, 'The cut window closed before Week 13');
      x.salary = +x.salary; const rows = await cutContract(c, x, me.id); await c.query("update transactions set detail=detail||$1 where id=(select max(id) from transactions)", [JSON.stringify({ sid: x.sid })]);
      await c.query('commit'); wkCache.clear(); res.json({ ok: true, dead: rows });
    } catch (e) { await c.query('rollback'); throw e; } finally { c.release(); }
  }));

  /* ---------- offseason: tags, extensions, contract length, restricted free agents ---------- */
  const preseason = async () => { const st = await nflState(); return !st.inSeason && !st.over; };
  app.post('/api/tag/:id', wrap(async (req, res) => {
    const me = needMe(req); if (!await preseason()) throw fail(400, 'Franchise tags are an offseason move');
    const x = (await q("select * from contracts where id=$1 and status in('expired','rfa') and prev_owner=$2 and rfa_offer is null and season_out is null and not exists(select 1 from contracts y where y.sid=contracts.sid and y.status='active')", [+req.params.id, me.id])).rows[0]; if (!x) throw fail(400, 'You can only tag your own player whose deal just ended');
    if (x.tags >= 2) throw fail(400, x.player + ' has already been tagged twice');
    if ((await q("select 1 from contracts where owner_id=$1 and kind='tag' and start_season=$2 and status='active'", [me.id, SET.season])).rows.length) throw fail(400, 'You have used your tag this offseason');
    const top = (await q("select salary::float from contracts where pos=$1 and status='active' order by salary desc limit 3", [x.pos])).rows.map(r => r.salary), price = top.length === 3 && +x.salary >= top[2] ? Math.round(+x.salary * 1.15) : Math.round(top.reduce((s, v) => s + v, 0) / Math.max(1, top.length));
    await q("update contracts set status='active',owner_id=$1,salary=$2,years=1,kind='tag',tags=tags+1,start_season=$3,acquired='Franchise tag',updated_at=now() where id=$4", [me.id, price, SET.season, x.id]);
    await log(pool, me.id, 'tag', `${me.name} franchise-tagged ${x.player} at ${money(price)}`, { contract: x.id }); res.json({ ok: true, price });
  }));
  app.post('/api/extend/:id', wrap(async (req, res) => {
    const me = needMe(req); if (!await preseason()) throw fail(400, 'Extensions close at Week 1');
    const x = (await q("select * from contracts where id=$1 and status='active' and owner_id=$2", [+req.params.id, me.id])).rows[0]; if (!x) throw fail(400, 'That player is not on your roster');
    if (x.years !== 1 || ['rookie', 'rfa'].includes(x.kind)) throw fail(400, 'Extensions are for a player in his final year, and not for rookie or restricted deals');
    if (x.exts >= 2) throw fail(400, x.player + ' has already been extended twice');
    if ((await q('select 1 from contracts where owner_id=$1 and ext_season=$2', [me.id, SET.season])).rows.length) throw fail(400, 'You have used your extension this offseason');
    const price = r2(Math.max(10, +x.salary * 1.5));
    await q("update contracts set years=2,next_salary=$1,exts=exts+1,ext_season=$2,updated_at=now() where id=$3", [price, SET.season, x.id]);
    await log(pool, me.id, 'extension', `${me.name} extended ${x.player} one more year at ${money(price)}`, { contract: x.id }); res.json({ ok: true, price });
  }));
  // extension proposals: an owner proposes terms, the commissioner approves or declines
  const extRule = x => r2(Math.max(10, +x.salary * 1.5));
  app.post('/api/extensions', wrap(async (req, res) => {
    const me = needMe(req), yrs = +req.body.years, x = (await q("select * from contracts where id=$1 and status='active' and owner_id=$2", [+req.body.contract, me.id])).rows[0];
    if (!x) throw fail(400, 'That player is not on your roster'); if (x.years !== 1) throw fail(400, 'Extensions are for a player in the final year of his deal');
    if (!Number.isInteger(yrs) || yrs < 1 || yrs > 3) throw fail(400, 'Propose 1 to 3 added years');
    const sal = req.body.salary != null && req.body.salary !== '' ? r2(req.body.salary) : extRule(x); if (!(sal > 0) || sal > CAP) throw fail(400, 'Enter a salary for the added years');
    if ((await q("select 1 from ext_proposals where contract_id=$1 and status='pending'", [x.id])).rows.length) throw fail(400, 'There is already an open proposal for ' + x.player);
    const flags = []; if (['rookie', 'rfa'].includes(x.kind)) flags.push('He is on a ' + (x.kind === 'rookie' ? 'rookie' : 'restricted') + ' deal'); if (x.exts >= 2) flags.push('Already extended twice'); if (sal < extRule(x)) flags.push('Below the standard price of ' + money(extRule(x))); if (yrs > 1) flags.push('More than the standard one added year');
    if ((await q('select 1 from contracts where owner_id=$1 and ext_season=$2', [me.id, SET.season])).rows.length) flags.push('This team has already used an extension this season');
    const r = await q('insert into ext_proposals(owner_id,contract_id,player,years,salary,note,flags) values($1,$2,$3,$4,$5,$6,$7) returning id', [me.id, x.id, x.player, yrs, sal, String(req.body.note || '').slice(0, 200), JSON.stringify(flags)]);
    await log(pool, me.id, 'extension-proposal', `${me.name} proposed extending ${x.player}: ${yrs} more year${yrs === 1 ? '' : 's'} at ${money(sal)}`, { proposal: r.rows[0].id }); res.json({ id: r.rows[0].id, flags });
  }));
  app.post('/api/extensions/:id/:act', wrap(async (req, res) => {
    const me = needMe(req), act = req.params.act, c = await pool.connect();
    try {
      await c.query('begin');
      const pr = (await c.query("select p.*,o.name owner from ext_proposals p join owners o on o.id=p.owner_id where p.id=$1 and p.status='pending' for update of p", [+req.params.id])).rows[0]; if (!pr) throw fail(404, 'That proposal is no longer open');
      if (act === 'withdraw') { if (pr.owner_id !== me.id) throw fail(403, 'Only the team that proposed it can withdraw it'); await c.query("update ext_proposals set status='withdrawn',decided_at=now() where id=$1", [pr.id]); }
      else if (act === 'decline') { needCommish(req); await c.query("update ext_proposals set status='declined',decided_at=now(),reply=$2 where id=$1", [pr.id, String(req.body.reply || '').slice(0, 200)]); await log(c, me.id, 'extension', `The commissioner declined the proposed extension for ${pr.player} (${pr.owner})`, { proposal: pr.id }); }
      else if (act === 'approve') { needCommish(req);
        const x = (await c.query("select * from contracts where id=$1 and status='active' and owner_id=$2 for update", [pr.contract_id, pr.owner_id])).rows[0]; if (!x) throw fail(400, pr.player + ' is no longer on that roster');
        await c.query('update contracts set years=years+$1,next_salary=$2,exts=exts+1,ext_season=$3,updated_at=now() where id=$4', [pr.years, pr.salary, SET.season, x.id]);
        await c.query("update ext_proposals set status='approved',decided_at=now() where id=$1", [pr.id]);
        await log(c, me.id, 'extension', `${pr.owner} extended ${pr.player}: ${pr.years} more year${pr.years === 1 ? '' : 's'} at ${money(+pr.salary)}, approved by the commissioner`, { proposal: pr.id, contract: x.id }); }
      else throw fail(400, 'Unknown action');
      await c.query('commit'); res.json({ ok: true });
    } catch (e) { await c.query('rollback'); throw e; } finally { c.release(); }
  }));
  app.post('/api/contracts/:id/years', wrap(async (req, res) => { // set the length of a deal won at this year's auction
    const me = needMe(req), y = +req.body.years; if (!await preseason()) throw fail(400, 'Contract lengths lock at Week 1');
    const x = (await q("select * from contracts where id=$1 and status='active' and owner_id=$2 and kind='fa' and start_season=$3", [+req.params.id, me.id, SET.season])).rows[0]; if (!x) throw fail(400, 'Only deals won at this year\'s auction can be changed');
    if (!(y >= 1 && y <= 5) || !Number.isInteger(y)) throw fail(400, 'Pick 1 to 5 years'); if (+x.salary >= 20 && y < 2) throw fail(400, 'A player signed for $20 or more gets at least 2 years');
    if (y === 5 && (await q("select 1 from contracts where owner_id=$1 and status='active' and years=5 and id<>$2", [me.id, x.id])).rows.length) throw fail(400, 'One 5-year deal per team');
    await q('update contracts set years=$1,updated_at=now() where id=$2', [y, x.id]); await log(pool, me.id, 'contract', `${me.name} set ${x.player} to ${y} year${y === 1 ? '' : 's'}`, { contract: x.id }); res.json({ ok: true });
  }));
  async function settleRfa(x, match, actor) {
    const o = x.rfa_offer, os = await owners(), nm = id => os.find(v => v.id === id).name, price = match ? (o.price < 10 ? o.price : r2(o.price * .85)) : o.price, to = match ? x.prev_owner : o.to;
    await q("update contracts set status='active',owner_id=$1,salary=$2,years=2,kind='rfa',start_season=$3,acquired='RFA',rfa_offer=null,next_salary=null,updated_at=now() where id=$4", [to, price, SET.season, x.id]);
    await log(pool, actor, 'rfa', match ? `${nm(to)} matched the offer for ${x.player} and keeps him at ${money(price)} for 2 years` : `${nm(to)} signed restricted free agent ${x.player} at ${money(price)} for 2 years`, { contract: x.id });
  }
  app.post('/api/rfa/:id/:act', wrap(async (req, res) => {
    const me = needMe(req), x = (await q("select * from contracts where id=$1 and status='rfa' and rfa_offer is not null", [+req.params.id])).rows[0];
    if (!x || (x.prev_owner !== me.id && !me.is_commish)) throw fail(403, 'Only the original team can answer this offer');
    await settleRfa(x, req.params.act === 'match', me.id); res.json({ ok: true });
  }));

  /* ---------- the room: rookie draft and free agent auction ---------- */
  async function withRoom(f) { const c = await pool.connect(); try { await c.query('begin'); await c.query("insert into settings(key,value) values('room','null') on conflict(key) do nothing"); const room = (await c.query("select value from settings where key='room' for update")).rows[0].value; const out = await f(c, room); if (out && out.room !== undefined) await saveSet2(c, 'room', out.room); await c.query('commit'); return out; } catch (e) { await c.query('rollback'); throw e; } finally { c.release(); } }
  const say = (room, t) => { room.log.unshift({ at: Date.now(), t }); room.log = room.log.slice(0, 40); };
  async function roomClose() { // sell the player on the block when the clock runs out
    const peek = await getKey('room'); if (!peek || !peek.open || peek.type !== 'auction' || !peek.nom || peek.nom.ends > Date.now()) return;
    await withRoom(async (c, room) => {
      const n = room && room.nom; if (!n || n.ends > Date.now()) return {}; const os = await owners(c), nm = id => os.find(v => v.id === id).name;
      if (n.rfa) { const price = r2(n.bid * 1.25); await c.query("update contracts set rfa_offer=$1 where id=$2", [JSON.stringify({ to: n.by, price, until: Date.now() + 7 * 864e5 }), n.rfa]); say(room, `${n.player} goes to ${nm(n.by)} at ${money(price)} with the 25% raise. ${nm(n.orig)} has 7 days to match.`); await log(c, null, 'auction', `Restricted free agent ${n.player}: ${nm(n.by)} offers ${money(price)}. ${nm(n.orig)} has 7 days to match`, {}); }
      else { await c.query("insert into contracts(player,pos,nfl,owner_id,salary,years,acquired,sid,kind,start_season) values($1,$2,$3,$4,$5,$6,'FA',$7,'fa',$8)", [n.player, n.pos, n.nfl, n.by, n.bid, n.bid >= 20 ? 2 : 1, n.sid, SET.season]); say(room, `Sold: ${n.player} to ${nm(n.by)} for ${money(n.bid)}`); await log(c, null, 'auction', `${nm(n.by)} won ${n.player} at auction for ${money(n.bid)}`, {}); }
      room.nom = null; room.turn = (room.turn + 1) % os.length; return { room };
    });
  }
  app.get('/api/room', wrap(async (req, res) => {
    await roomClose(); const room = await getKey('room'); if (!room) return res.json({ room: null });
    const os = await owners(), rooms = {}; for (const o of os) rooms[o.id] = await roomFor(pool, o.id);
    let picks = []; if (room.type === 'draft') picks = (await q('select id,round,slot,orig,owner_id,used from picks where season=$1 order by round,slot', [room.season])).rows;
    res.json({ room, rooms, picks, now: Date.now(), scale: SET.rookie_scale });
  }));
  app.post('/api/room/nominate', wrap(async (req, res) => {
    const me = needMe(req), sid = String(req.body.sid || ''), bid = Math.max(1, Math.round(+req.body.bid || 1)), p = (await players()).m[sid]; if (!p) throw fail(400, 'Pick a player');
    await withRoom(async (c, room) => {
      if (!room || !room.open || room.type !== 'auction') throw fail(400, 'The auction is not open'); if (room.nom) throw fail(400, 'A player is already on the block');
      if (room.turn !== me.id && !me.is_commish) throw fail(403, 'It is not your turn to nominate');
      const own = (await c.query("select id,status,prev_owner from contracts where sid=$1 and status in('active','rfa')", [sid])).rows[0]; if (own && own.status === 'active') throw fail(400, p.n + ' is under contract');
      const rfa = own && own.status === 'rfa' ? own : null, by = rfa && rfa.prev_owner === me.id ? null : me.id;
      if (by != null && bid * (rfa ? 1.25 : 1) > await roomFor(c, me.id) + 0.005) throw fail(400, 'That opening bid is more than your cap room');
      room.nom = { sid, player: p.n, pos: p.pos, nfl: p.tm, rfa: rfa ? rfa.id : null, orig: rfa ? rfa.prev_owner : null, bid: by == null ? 0 : bid, by, ends: Date.now() + (SET.bid_clock + 10) * 1000 };
      say(room, `${me.name} nominated ${p.n}${rfa ? ' (restricted)' : ''}${by != null ? ' at ' + money(bid) : ''}`); return { room };
    }); res.json({ ok: true });
  }));
  app.post('/api/room/bid', wrap(async (req, res) => {
    const me = needMe(req), amt = Math.round(+req.body.amount);
    await withRoom(async (c, room) => {
      const n = room && room.open && room.nom; if (!n) throw fail(400, 'Nobody is on the block'); if (n.ends < Date.now()) throw fail(400, 'Bidding on him just closed');
      if (n.orig === me.id) throw fail(403, 'You cannot bid on your own restricted free agent. You get 7 days to match.'); if (!(amt > n.bid)) throw fail(400, 'Bid more than ' + money(n.bid));
      if (amt * (n.rfa ? 1.25 : 1) > await roomFor(c, me.id) + 0.005) throw fail(400, 'That is more than your cap room');
      if (await rosterCount(c, me.id) >= SET.roster_max) throw fail(400, 'Your roster is full');
      n.bid = amt; n.by = me.id; n.ends = Date.now() + SET.bid_clock * 1000; say(room, `${me.name} bids ${money(amt)} on ${n.player}`); return { room };
    }); res.json({ ok: true });
  }));
  app.post('/api/room/pick', wrap(async (req, res) => {
    const me = needMe(req), sid = String(req.body.sid || ''), p = (await players()).m[sid]; if (!p) throw fail(400, 'Pick a player');
    await withRoom(async (c, room) => {
      if (!room || !room.open || room.type !== 'draft') throw fail(400, 'The draft is not open');
      const pk = (await c.query('select * from picks where season=$1 and used is null order by round,slot limit 1 for update', [room.season])).rows[0]; if (!pk) throw fail(400, 'Every pick has been made');
      if (pk.owner_id !== me.id && !me.is_commish) throw fail(403, 'You are not on the clock');
      if (p.exp !== 0 && !me.is_commish) throw fail(400, p.n + ' is not a rookie');
      if ((await c.query("select 1 from contracts where sid=$1 and status in('active','rfa')", [sid])).rows.length) throw fail(400, p.n + ' is already taken');
      const n = (await c.query('select count(*)::int n from picks where season=$1 and used is not null', [room.season])).rows[0].n, sal = SET.rookie_scale[n] != null ? SET.rookie_scale[n] : 1, os = await owners(c), nm = os.find(v => v.id === pk.owner_id).name;
      await c.query("insert into contracts(player,pos,nfl,owner_id,salary,years,acquired,sid,kind,start_season) values($1,$2,$3,$4,$5,3,'Rookie',$6,'rookie',$7)", [p.n, p.pos, p.tm, pk.owner_id, sal, sid, SET.season]);
      await c.query('update picks set used=$1 where id=$2', [p.n, pk.id]); say(room, `Pick ${n + 1}: ${nm} takes ${p.n}, ${p.pos}, ${money(sal)} for 3 years`); await log(c, me.id, 'draft', `Rookie draft pick ${n + 1}: ${nm} selected ${p.n} (${money(sal)}, 3 years)`, {});
      if (n + 1 >= (await c.query('select count(*)::int n from picks where season=$1', [room.season])).rows[0].n) { room.open = false; say(room, 'The draft is complete'); }
      return { room };
    }); res.json({ ok: true });
  }));

  /* ---------- commissioner: season controls ---------- */
  async function ensurePicks(c, season) { const n = (await c.query('select count(*)::int n from picks where season=$1', [season])).rows[0].n; if (n) return; const os = await owners(c); for (const rd of [1, 2]) for (const o of os) await c.query('insert into picks(season,round,orig,owner_id) values($1,$2,$3,$3)', [season, rd, o.id]); }
  async function makeSchedule(c, season) { // double round robin over Weeks 1 to 14
    const ids = (await owners(c)).map(o => o.id).sort(() => Math.random() - .5), n = ids.length, rounds = [];
    for (let r = 0; r < n - 1; r++) { const pr = []; for (let i = 0; i < n / 2; i++) pr.push([ids[i], ids[n - 1 - i]]); rounds.push(pr); ids.splice(1, 0, ids.pop()); }
    await c.query('delete from games where season=$1', [season]);
    for (let w = 0; w < 14; w++) for (const [a, b] of rounds[w % (n - 1)]) await c.query("insert into games(season,week,a,b,kind) values($1,$2,$3,$4,'reg')", [season, w + 1, w < n - 1 ? a : b, w < n - 1 ? b : a]);
  }
  app.get('/api/admin/settings', wrap(async (req, res) => { needCommish(req); res.json({ settings: SET }); }));
  app.put('/api/admin/settings', wrap(async (req, res) => {
    const me = needCommish(req), b = req.body || {}, ch = [];
    if (typeof b.standalone === 'boolean') { if (b.standalone && !(await q('select 1 from games where season=$1 limit 1', [SET.season])).rows.length) throw fail(400, 'Make or import a schedule for this season first'); await saveSet('standalone', b.standalone); ch.push(b.standalone ? 'The league now runs on Cap Room' : 'The league is back to mirroring Sleeper'); }
    if (Array.isArray(b.rookie_scale) && b.rookie_scale.every(v => v >= 0)) { await saveSet('rookie_scale', b.rookie_scale.map(Number)); ch.push('Rookie wage scale updated'); }
    if (b.scoring && typeof b.scoring === 'object') { await saveSet('scoring', b.scoring); ch.push('Scoring rules updated'); }
    for (const k of ['waiver_min', 'roster_max', 'acq_max', 'bid_clock']) if (b[k] != null && +b[k] >= 0) { await saveSet(k, +b[k]); ch.push(k.replace('_', ' ') + ' set to ' + +b[k]); }
    wkCache.clear(); if (ch.length) await log(pool, me.id, 'settings', ch.join('; ')); res.json({ ok: true, settings: SET });
  }));
  app.post('/api/admin/schedule', wrap(async (req, res) => { const me = needCommish(req); if ((await q('select 1 from scores where season=$1 and final limit 1', [SET.season])).rows.length) throw fail(400, 'This season already has final scores, so its schedule is locked'); await makeSchedule(pool, SET.season); await log(pool, me.id, 'schedule', `A new ${SET.season} schedule was drawn: 14 weeks, every team plays every other team twice`); res.json({ ok: true }); }));
  app.post('/api/admin/waivers/run', wrap(async (req, res) => { const me = needCommish(req); res.json(await runWaivers(me.id)); }));
  app.post('/api/admin/import-sleeper', wrap(async (req, res) => { // copy this season's schedule, scores, lineups and scoring rules out of the Sleeper league
    const me = needCommish(req), LID = SET.sleeper_league, get = p => fetch(SAPI + '/league/' + LID + p, { signal: AbortSignal.timeout(20000) }).then(r => { if (!r.ok) throw fail(502, 'Sleeper answered ' + r.status); return r.json(); });
    const [lg, ros, st, pl] = await Promise.all([get(''), get('/rosters'), sget(SAPI + '/state/nfl', 0), players()]), os = await owners(), oid = rid => (os.find(o => o.roster_id === rid) || {}).id, mw = {};
    for (let w = 1; w <= 17; w++) mw[w] = await get('/matchups/' + w).catch(() => []);
    const c = await pool.connect(), out = { matched: 0, unmatched: [], weeks: 0 };
    try {
      await c.query('begin'); await saveSet('season', +lg.season, c); await saveSet('scoring', lg.scoring_settings, c);
      const ls = lg.settings || {}; if (ls.reserve_slots != null) await saveSet('ir', { slots: +ls.reserve_slots, out: !!ls.reserve_allow_out, doubtful: !!ls.reserve_allow_doubtful, sus: !!ls.reserve_allow_sus, na: !!ls.reserve_allow_na, cov: !!ls.reserve_allow_cov, dnr: !!ls.reserve_allow_dnr }, c);
      if (ls.taxi_slots != null) await saveSet('taxi', { slots: +ls.taxi_slots, years: +ls.taxi_years || 0, vets: !!ls.taxi_allow_vets, deadline: +ls.taxi_deadline || 0 }, c);
      const onIr = new Set(), onTaxi = new Set(); ros.forEach(r => { (r.reserve || []).forEach(sid => onIr.add(sid)); (r.taxi || []).forEach(sid => onTaxi.add(sid)); });
      const cs = (await c.query("select id,player,pos,owner_id,sid from contracts where status='active'")).rows, taken = new Set;
      const tryMatch = (sid, pool3) => { const p = pl.m[sid]; if (!p) return; const k = nrm(p.n), x = pool3.find(v => !taken.has(v.id) && nrm(v.player) === k && v.pos === p.pos) || pool3.find(v => !taken.has(v.id) && nrm(v.player) === k); if (x) { taken.add(x.id); x.sid = sid; } };
      cs.forEach(x => { x.sid = null; }); ros.forEach(r => { const mine = cs.filter(x => x.owner_id === oid(r.roster_id)); (r.players || []).forEach(sid => tryMatch(sid, mine)); });
      cs.filter(x => !x.sid).forEach(x => { const ids = (pl.by[nrm(x.player)] || []).filter(id => !cs.some(v => v.sid === id)), id = ids.find(i => pl.m[i].pos === x.pos) || ids[0]; if (id) x.sid = id; });
      for (const x of cs) { await c.query('update contracts set sid=$1,ir=$2,taxi=case when $1::text is null then taxi else $4 end where id=$3', [x.sid, !!(x.sid && onIr.has(x.sid)), x.id, !!(x.sid && onTaxi.has(x.sid))]); x.sid ? out.matched++ : out.unmatched.push(x.player); }
      await c.query('delete from games where season=$1', [+lg.season]); await c.query('delete from scores where season=$1', [+lg.season]);
      const cur = +st.week || 1, pws = (lg.settings && lg.settings.playoff_week_start) || 15;
      for (let w = 1; w <= 17; w++) {
        const by = {}; mw[w].forEach(x => { if (x.matchup_id != null) (by[x.matchup_id] = by[x.matchup_id] || []).push(x); });
        if (w < pws) for (const k in by) if (by[k].length === 2) await c.query("insert into games(season,week,a,b,kind) values($1,$2,$3,$4,'reg')", [+lg.season, w, oid(by[k][0].roster_id), oid(by[k][1].roster_id)]);
        if (w < cur && mw[w].some(x => x.points > 0)) { for (const x of mw[w]) await c.query('insert into scores(season,week,owner_id,points,starters,pp,final) values($1,$2,$3,$4,$5,$6,true)', [+lg.season, w, oid(x.roster_id), +x.points || 0, JSON.stringify((x.starters || []).map(s => s === '0' ? null : s)), JSON.stringify(x.players_points || {})]); out.weeks++; }
      }
      for (const r of ros) await c.query('insert into lineup(season,week,owner_id,slots) values($1,$2,$3,$4) on conflict(season,week,owner_id) do update set slots=$4', [+lg.season, cur, oid(r.roster_id), JSON.stringify((r.starters || []).map(s => s === '0' ? null : s))]);
      await ensurePicks(c, +lg.season + 1);
      await log(c, me.id, 'import', `Copied the ${lg.season} season from Sleeper: schedule, ${out.weeks} weeks of final scores, this week's lineups and the scoring rules. ${out.matched} contracts linked to players${out.unmatched.length ? ', ' + out.unmatched.length + ' not found' : ''}`);
      await c.query('commit');
    } catch (e) { await c.query('rollback'); await loadSet(); throw e; } finally { c.release(); }
    wkCache.clear(); await ensurePlayoffs().catch(() => { }); res.json(out);
  }));
  app.post('/api/admin/reconcile-sleeper', wrap(async (req, res) => { // bring the contract table in line with the Sleeper rosters, using Sleeper's transaction history
    const me = needCommish(req), apply = !!req.body.apply, LID = SET.sleeper_league, get = p => fetch(SAPI + '/league/' + LID + p, { signal: AbortSignal.timeout(20000) }).then(r => { if (!r.ok) throw fail(502, 'Sleeper answered ' + r.status); return r.json(); });
    const [ros, pl] = await Promise.all([get('/rosters'), players()]), os = await owners(), oid = rid => (os.find(o => o.roster_id === rid) || {}).id, nm = id => os.find(o => o.id === id).name, tx = [];
    for (let w = 0; w <= 18; w++) (await get('/transactions/' + w).catch(() => [])).forEach(t => { if (t.status === 'complete') tx.push(t); });
    tx.sort((a, b) => a.status_updated - b.status_updated);
    const pn = sid => (pl.m[sid] || {}).n || 'Player ' + sid, day = t => new Date(t.status_updated).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'America/New_York' });
    const c = await pool.connect(), plan = [];
    try {
      await c.query('begin');
      const cs = (await c.query("select c.*,o.name owner from contracts c join owners o on o.id=c.owner_id where c.status='active'")).rows; cs.forEach(x => { x.salary = +x.salary; });
      const same = (x, sid) => x.sid === sid || nrm(x.player) === nrm(pn(sid)), need = [];
      for (const r of ros) { const o = oid(r.roster_id); for (const sid of r.players || []) { if (!pl.m[sid]) continue; if (!cs.some(x => x.owner_id === o && same(x, sid))) need.push({ o, sid, r }); } }
      for (const n of need.filter(n => { n.t = tx.filter(t => t.adds && t.adds[n.sid] === n.r.roster_id).pop(); return n.t && n.t.type === 'trade'; })) { // traded players keep their contract
        const x = cs.find(v => same(v, n.sid) && v.owner_id !== n.o); if (!x) { plan.push({ kind: 'manual', text: `${nm(n.o)} got ${pn(n.sid)} in a trade on ${day(n.t)}, but no contract was found to move` }); continue; }
        plan.push({ kind: 'move', text: `Move ${x.player} (${money(x.salary)}, ${x.years} yr) from ${nm(x.owner_id)} to ${nm(n.o)}: traded ${day(n.t)}` });
        if (apply) { await c.query('update contracts set owner_id=$1,sid=$2,updated_at=now() where id=$3', [n.o, n.sid, x.id]); await log(c, me.id, 'trade', `From Sleeper: ${x.player} moved from ${nm(x.owner_id)} to ${nm(n.o)} (trade of ${day(n.t)})`, { contract: x.id }); } x.owner_id = n.o; n.done = true;
      }
      for (const r of ros) { const o = oid(r.roster_id), have = new Set((r.players || []).map(sid => nrm(pn(sid)))); // contracts for players no longer on the roster
        for (const x of cs.filter(v => v.owner_id === o && !have.has(nrm(v.player)) && !(r.players || []).includes(v.sid))) {
          const t = tx.filter(t => t.drops && Object.keys(t.drops).some(sid => t.drops[sid] === r.roster_id && nrm(pn(sid)) === nrm(x.player))).pop();
          if (!t) { plan.push({ kind: 'manual', text: `${nm(o)} has a contract for ${x.player} (${money(x.salary)}, ${x.years} yr) but he is not on the Sleeper roster and Sleeper shows no drop this season` }); continue; }
          const dead = x.taxi ? 0 : r2(x.salary * .5), next = !x.taxi && x.years > 1 ? r2(x.salary * .35) : 0;
          plan.push({ kind: 'cut', text: `Cut ${x.player} from ${nm(o)} (${money(x.salary)}, ${x.years} yr): dropped ${day(t)}${t.type === 'commissioner' ? ' by the commissioner' : ''}. Dead money ${money(dead)} this season${next ? ' and ' + money(next) + ' next' : ''}` });
          if (apply) await cutContract(c, x, me.id, ` (from Sleeper, dropped ${day(t)})`); x.status = 'cut';
        } }
      for (const n of need.filter(v => !v.done)) { // pickups that never reached the sheet
        const p = pl.m[n.sid]; if (!n.t) { plan.push({ kind: 'manual', text: `${nm(n.o)} has ${p.n} on the Sleeper roster with no contract, and Sleeper shows no pickup this season` }); continue; }
        const bid = Math.max(SET.waiver_min, +(n.t.settings && n.t.settings.waiver_bid) || 0);
        plan.push({ kind: 'sign', text: `Sign ${p.n} (${p.pos}) to ${nm(n.o)} at ${money(bid)} for 1 year: ${n.t.type === 'waiver' ? 'waiver claim' : 'free agent pickup'} on ${day(n.t)}` });
        if (apply) { await c.query("insert into contracts(player,pos,nfl,owner_id,salary,years,acquired,sid,kind,start_season) values($1,$2,$3,$4,$5,1,'Waiver',$6,'fa',$7)", [p.n, p.pos, p.tm, n.o, bid, n.sid, SET.season]); await log(c, me.id, 'signing', `From Sleeper: ${nm(n.o)} signed ${p.n} for ${money(bid)} (${n.t.type === 'waiver' ? 'waiver claim' : 'pickup'} of ${day(n.t)})`); }
      }
      const rooms = {}; if (apply) for (const o of os) rooms[o.name] = await ctx.capRoom(c, o.id);
      await c.query(apply ? 'commit' : 'rollback'); wkCache.clear(); res.json({ applied: apply, plan, rooms });
    } catch (e) { await c.query('rollback'); throw e; } finally { c.release(); }
  }));
  app.post('/api/admin/rollover', wrap(async (req, res) => { // July 1: every deal loses a year, expired deals leave, a new season opens
    const me = needCommish(req); if (+req.body.from !== +SET.season) throw fail(400, 'Confirm the season you are closing: ' + SET.season);
    const c = await pool.connect(), next = +SET.season + 1, out = {};
    try {
      await c.query('begin');
      const tb = await standings(c), fin = (await c.query("select a,b from games where season=$1 and week=16 and kind='final'", [SET.season])).rows[0];
      let champ = null; if (fin) { const sc = (await c.query('select owner_id,sum(points)::float p from scores where season=$1 and week in(16,17) and owner_id in($2,$3) group by owner_id', [SET.season, fin.a, fin.b])).rows; if (sc.length === 2) champ = sc.sort((a, b) => b.p - a.p)[0].owner_id; }
      const order = tb.map(t => t.id).reverse().filter(id => id !== champ); if (champ != null) order.push(champ);
      await c.query("update contracts set season_out=$1 where status in('rfa','expired') and season_out is null", [SET.season]);
      await c.query("update contracts set years=years-1,salary=coalesce(next_salary,salary),next_salary=null,updated_at=now() where status='active'");
      out.rfa = (await c.query("update contracts set status='rfa',prev_owner=owner_id,season_out=null,taxi=false,ir=false where status='active' and years<=0 and kind='rookie' returning id")).rowCount;
      out.expired = (await c.query("update contracts set status='expired',prev_owner=owner_id,season_out=null,taxi=false,ir=false where status='active' and years<=0 returning id")).rowCount;
      await c.query('update owners o set cap_adjust=coalesce((select sum(amount) from cap_moves where owner_id=o.id and season=$1),0)', [next]); await saveSet('season', next, c); await saveSet('room', null, c);
      await ensurePicks(c, next); await ensurePicks(c, next + 1);
      for (let i = 0; i < order.length; i++) await c.query('update picks set slot=$1 where season=$2 and orig=$3', [i + 1, next, order[i]]);
      await makeSchedule(c, next);
      await log(c, me.id, 'rollover', `The ${next} season is open. Every contract lost a year: ${out.expired} deals expired to free agency and ${out.rfa} rookie deals became restricted free agents. Cap adjustments reset and a new schedule was drawn`);
      await c.query('commit');
    } catch (e) { await c.query('rollback'); await loadSet(); throw e; } finally { c.release(); }
    wkCache.clear(); res.json({ ok: true, season: next, ...out });
  }));
  app.post('/api/admin/room/:act', wrap(async (req, res) => {
    const me = needCommish(req), act = req.params.act;
    await withRoom(async (c, room) => {
      if (act === 'draft') { await ensurePicks(c, SET.season); const ord = Array.isArray(req.body.order) && req.body.order.length === 8 ? req.body.order.map(Number) : null; if (ord) for (let i = 0; i < 8; i++) await c.query('update picks set slot=$1 where season=$2 and orig=$3', [i + 1, SET.season, ord[i]]); if ((await c.query('select 1 from picks where season=$1 and slot is null limit 1', [SET.season])).rows.length) throw fail(400, 'Set the draft order first'); await log(c, me.id, 'draft', `The ${SET.season} rookie draft is open`); return { room: { open: true, type: 'draft', season: +SET.season, log: [{ at: Date.now(), t: 'The rookie draft is open' }] } }; }
      if (act === 'auction') { await log(c, me.id, 'auction', `The ${SET.season} free agent auction is open`); return { room: { open: true, type: 'auction', season: +SET.season, turn: Number.isInteger(+req.body.first) ? +req.body.first : 0, nom: null, log: [{ at: Date.now(), t: 'The auction is open' }] } }; }
      if (act === 'close') { if (room) { room.open = false; room.nom = null; say(room, 'The commissioner closed the room'); await log(c, me.id, 'room', 'The draft and auction room was closed'); } return { room }; }
      if (act === 'pass' && room && room.type === 'auction') { room.nom = null; room.turn = (room.turn + 1) % 8; say(room, 'The commissioner moved the nomination to the next team'); return { room }; }
      throw fail(400, 'Unknown action');
    }); res.json({ ok: true });
  }));

  /* ---------- start ---------- */
  async function init() {
    await q(`
    alter table contracts add column if not exists sid text;
    alter table contracts add column if not exists ir boolean not null default false;
    alter table contracts add column if not exists taxi_done boolean not null default false;
    alter table contracts add column if not exists kind text default '';
    alter table contracts add column if not exists start_season int;
    alter table contracts add column if not exists tags int default 0;
    alter table contracts add column if not exists exts int default 0;
    alter table contracts add column if not exists ext_season int;
    alter table contracts add column if not exists next_salary numeric;
    alter table contracts add column if not exists prev_owner int;
    alter table contracts add column if not exists season_out int;
    alter table contracts add column if not exists rfa_offer jsonb;
    alter table trades add column if not exists give_picks int[] not null default '{}';
    alter table trades add column if not exists cash_seasons int[] not null default '{}';
    create table if not exists ext_proposals(id serial primary key, owner_id int references owners(id), contract_id int, player text, years int, salary numeric, note text default '', flags jsonb default '[]', status text default 'pending', reply text default '', created_at timestamptz default now(), decided_at timestamptz);
    create table if not exists cap_moves(id serial primary key, owner_id int references owners(id), season int, amount numeric, trade_id int, at timestamptz default now());
    alter table trades add column if not exists get_picks int[] not null default '{}';
    create table if not exists games(season int, week int, a int, b int, kind text default 'reg', slot int default 0, primary key(season, week, a));
    create table if not exists lineup(season int, week int, owner_id int, slots jsonb not null, updated_at timestamptz default now(), primary key(season, week, owner_id));
    create table if not exists scores(season int, week int, owner_id int, points numeric default 0, starters jsonb, pp jsonb, final boolean default false, primary key(season, week, owner_id));
    create table if not exists claims(id serial primary key, season int, owner_id int references owners(id), sid text, player text, pos text, nfl text, bid numeric, drop_id int, status text default 'pending', note text default '', created_at timestamptz default now(), processed_at timestamptz);
    create table if not exists picks(id serial primary key, season int, round int, orig int, owner_id int, slot int, used text);
    update contracts set kind=case acquired when 'Rookie' then 'rookie' when 'Draft' then 'rookie' when 'RFA' then 'rfa' when 'Franchise tag' then 'tag' when 'Extension' then 'ext' else 'fa' end where kind='' or kind is null;
    update contracts set tags=1 where kind='tag' and tags=0; update contracts set exts=1 where kind='ext' and exts=0;`);
    await loadSet(); const c = await pool.connect(); try { await ensurePicks(c, SET.season + 1); } finally { c.release(); }
    setInterval(() => tick(), 6e4).unref();
  }
  return { init, isStandalone: () => !!SET.standalone, season: () => +SET.season };
};
