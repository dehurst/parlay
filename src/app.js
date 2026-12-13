import express from 'express';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { loadEnvFile } from './env.js';
import { createStore, LEAGUE_PARTS } from './store.js';
import { weekWindow, weekLabel, lastSlot, nextSlot } from './week.js';
import { fetchEspnSchedule, fetchEspnRecords, demoSchedule, hasStarted, matchKey, teamKey } from './schedule.js';
import { fetchOddsApiSchedule, fetchBookLines, fetchEventIds, fetchEventProps, fetchAltLines, findAltLine } from './oddsapi.js';
import { isProp, validProp, propLine, parseProps, parseBoxScore, PROP_MARKETS, normName } from './props.js';
import { tally, buildParlays, priceParlay, selectionLabel, MARKETS, sameGameProblem, isSameGame } from './parlay.js';
import { gradeLeg, gradeParlay, actualDecimal } from './grading.js';
import { fetchEspnScores, fetchEspnLive, fetchOddsApiScores, fetchEspnPlayerStats } from './results.js';
import { computeStats } from './stats.js';
import { setupPush, sendEvent, addToInbox, defaultPrefs, EVENTS, REMINDER_EVENT, remindersDue } from './push.js';
import { createHash, timingSafeEqual, randomUUID } from 'node:crypto';
import { computeBank, bankAlerts, BANK_LINES } from './bank.js';
import { parseLogins, checkLogin, makeToken, readToken, cookieValue, sessionCookie, COOKIE } from './auth.js';
import { analyzeWeek } from './analysis.js';
import { sgpDecimal, learnAdjust, isSameGameKeys } from '../public/sgp.js';
import { seasonYear, fetchSeasonWeek, parseSeasonWeek, mergeWeek, fetchGameLine, buildTeams, fetchGameTeamStats, regularSeasonWeeks } from './research.js';
import { fetchTeamRoster, fetchTeamDepthChart, teamInjuries, dropStaleHistory, weekOf } from './injuries.js';
import { teamHeatmap, espnTeamId, officialTags } from './heatmap.js';
import { tileNames, watchList, fetchInactives, decide, DECIDE_AT, WATCH_FROM } from './gameday.js';
import { propParts } from './props.js';
import { gameWeather } from './weather.js';
import { canSpend, spend, limitFor, easternDate, easternWeekday, LINES_COST, SCORES_COST } from './credits.js';
import { sport, runInSport, inSlate, isMac, SPORTS } from './sport.js';
import { schemes, schemeSeasons } from './scheme-data.js';
import { teamCode, seasonSnaps } from './starters.js';
import { seasonFile } from './honors.js';
import { teamPlayers, CAREER_KEYS, STAT_DEFS, SHOWN } from './playerstats.js';
import { CAREER, KEYS as CAREER_FILE_KEYS, THROUGH as CAREER_THROUGH } from './career-data.js';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
loadEnvFile(join(root, '.env'));
const {
  ODDS_API_KEY = '',
  BOOKMAKER = 'fanduel',
  DAILY_CREDIT_LIMIT = '16',
  SUNDAY_CREDIT_LIMIT = '30',
  PLAYERS = 'Daniel,Asher,Matt',
  VIEWERS = 'Robi', // view-only logins: can look at everything, change nothing (comma-separated)
  PUSH_FILE = join(root, 'data', 'push.json'), // notification sign-ups (local runs)
  BANK_FILE = join(root, 'data', 'bank.json'), // running balances (local runs)
  GROUP_CODE = '',
  LOGINS = '', // "matt:password,daniel:password,..." (set in Vercel, never in the code)
  SESSION_SECRET = '',
  STAKE_EDITORS = 'Daniel', // who can set other people's stakes on the Bet Slip (comma-separated)
  REMINDER_PLAYERS = 'Daniel', // who gets "game starts in 30 min" reminders (comma-separated)
  BANK_ADMINS = 'Daniel,Asher', // who can see and manage everyone's balance (others see only their own)
  CRON_SECRET = '', // the password the reminder check (QStash) sends; set in Vercel
  DATA_FILE = join(root, 'data', 'db.json'),
  CFB_DATA_FILE = join(root, 'data', 'cfb.json'),
} = process.env;

const SCHEDULE_TTL = 30 * 60e3; // re-check the schedule every 30 min (it's free)
const RETRY_AFTER_ERROR = 5 * 60e3;
// Lines update at 11 AM and 6 PM Eastern on days this league has a game, and
// at 11 AM only on other days (the first visit after each), plus up to 2
// manual refreshes on game day. Props update Thursday and Sunday at 11 AM.
// That keeps a month under the free plan's 500 credits (see README).
const GAME_DAY_HOURS = [11, 18];
const OFF_DAY_HOURS = [11];
const lineHours = (games) => {
  const gameDays = new Set(games.map((g) => easternDate(new Date(g.commence))));
  return (day) => (gameDays.has(day) ? GAME_DAY_HOURS : OFF_DAY_HOURS);
};
const PROPS_HOURS = [11];
const PROPS_DAYS = [4, 0]; // Thursday, Sunday
const SUNDAY_MANUAL_REFRESHES = 2;
const MANUAL_REFRESH_GAP = 5 * 60e3; // so a double tap doesn't spend two refreshes
// Props pause when the month's credits left would drop under this, so lines
// keep working through the end of the month.
const PROPS_RESERVE = 75;
const limits = { daily: Number(DAILY_CREDIT_LIMIT), sunday: Number(SUNDAY_CREDIT_LIMIT) };
const creditLimit = () => limitFor(new Date(), limits, sport().bigDay);
const BOOK_NAMES = { fanduel: 'FanDuel', draftkings: 'DraftKings', betmgm: 'BetMGM', williamhill_us: 'Caesars' };
const bookName = BOOK_NAMES[BOOKMAKER] ?? BOOKMAKER;

const players = PLAYERS.split(',').map((p) => p.trim()).filter(Boolean);

// Push notifications: on once VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY are set.
// Sign-ups are for both leagues, so they live in their own small document.
const pushOn = setupPush(process.env);
let pushStore;
async function loadPush() {
  pushStore ??= createStore(process.env, PUSH_FILE, 'parlay:push');
  await pushStore.load();
  pushStore.data.subs ??= {}; // { player: [subscription] }
  pushStore.data.pushPrefs ??= {}; // { player: { posted, joined, placed, paid } }
  pushStore.data.inbox ??= {}; // the in-app list: { player: [{ title, body, url, type, at }] }
  pushStore.data.inboxSeen ??= {}; // { player: ms } when they last opened the list
  pushStore.data.reminded ??= {}; // { "nfl:gameId": ms } games already reminded about
  pushStore.data.gameday ??= {}; // { "nfl:gameId": { at, watch: { espnId: { name, team, status, done } } } } Q/D players to call
  return pushStore.data;
}

// A link that opens the app on one parlay (the same as its Share link).
const parlayUrl = (id, weekKey) => `/?${new URLSearchParams({ parlay: id, week: weekKey, sport: sport().id })}`;
const fmtAmerican = (a) => (a > 0 ? `+${a}` : `${a}`);

// Tell the right people about something that just happened. Never fails the
// request: a push problem is only logged.
async function notify(event) {
  try {
    const data = await loadPush();
    const full = { ...event, league: sport().id };
    // Always on the in-app list; pushed to phones when that's set up.
    addToInbox(data.inbox, full, players);
    if (pushOn) {
      const gone = await sendEvent(full, { players, subs: data.subs, prefs: data.pushPrefs });
      for (const who of Object.keys(data.subs)) data.subs[who] = data.subs[who].filter((s) => !gone.includes(s.endpoint));
    }
    await pushStore.save();
  } catch (err) {
    console.error(`Notifications failed: ${err.message}`);
  }
}
// How many notifications on someone's in-app list they haven't seen.
async function unreadFor(who) {
  if (!who || !players.includes(who)) return 0;
  try {
    const data = await loadPush();
    const seen = data.inboxSeen[who] ?? 0;
    return (data.inbox[who] ?? []).filter((n) => n.at > seen).length;
  } catch {
    return 0;
  }
}
const reminderPlayers = REMINDER_PLAYERS.split(',').map((p) => p.trim()).filter((p) => players.includes(p));
// The notification settings someone sees: game reminders only for those who get them.
const eventsFor = (who) => (reminderPlayers.includes(who) ? { ...EVENTS, ...REMINDER_EVENT } : EVENTS);
const stakeEditors = STAKE_EDITORS.split(',').map((p) => p.trim().toLowerCase()).filter(Boolean);
const canEditStakes = (name) => !!name && stakeEditors.includes(name.toLowerCase());

// ---- Running balances (see bank.js) ----
// The banker is the first STAKE_EDITORS player (the one who places the bets);
// everyone else keeps a balance with them. Both leagues share one balance.
const banker = players.find((p) => p.toLowerCase() === stakeEditors[0]) ?? players[0];
const bankMembers = players.filter((p) => p !== banker);
const bankAdmins = [banker, ...BANK_ADMINS.split(',').map((p) => p.trim()).filter((p) => players.includes(p))]
  .filter((p, i, all) => all.indexOf(p) === i);
let bankStore;
async function loadBank() {
  bankStore ??= createStore(process.env, BANK_FILE, 'parlay:bank');
  await bankStore.load();
  bankStore.data.entries ??= []; // deposits and cash-outs
  bankStore.data.alerts ??= {}; // { member: 'low' | 'high' } last alert sent
  bankStore.data.requests ??= {}; // { member: { amount, at } } cash-outs they asked for, not paid yet
  bankStore.data.kept ??= {}; // { member: ms } said "keep it in" this time over the line
  return bankStore.data; // startAt (ms) once the banker starts balances
}
// Run fn with another league's data loaded as `store`.
const inLeague = (id, fn) => new Promise((resolve, reject) => runInSport(id, () => store.load().then(fn).then(resolve, reject)));
// Every parlay with money on it, both leagues, from the week balances started.
async function bankBets(startAt) {
  const bets = [];
  const startWeek = weekWindow(new Date(startAt)).key;
  for (const id of Object.keys(SPORTS)) {
    await inLeague(id, () => {
      const current = weekWindow().key;
      for (const week of Object.keys(store.data.stakes)) {
        if (week < startWeek) continue;
        for (const p of gradedParlays({ key: week }, new Map(), new Set())) {
          const last = Math.max(...p.legs.map((l) => new Date(l.commence ?? 0).getTime()));
          bets.push({
            id: p.id, name: `${id === 'cfb' ? 'CFB · ' : ''}${p.name}`, url: parlayUrl(p.id, week),
            placed: p.placed ?? null, status: p.status, stakes: p.stakes, total: p.total, returned: p.returned ?? 0,
            // When it was decided: about when its last game ended (never before it was placed).
            decidedAt: Math.min(Date.now(), Math.max(p.placed?.at ?? 0, (Number.isFinite(last) ? last : 0) + 3.5 * 3600e3)),
            current: week === current,
          });
        }
      }
    });
  }
  return bets;
}
async function bankNow() {
  const data = await loadBank();
  if (!data.startAt) return { data, on: false };
  const bets = await bankBets(data.startAt);
  return { data, on: true, ...computeBank(data, bets, bankMembers, banker) };
}
const bankMoney = (n) => `${n < 0 ? '−' : ''}$${Math.abs(n).toFixed(2)}`;
// Tell people when a balance crosses a line (from the 5-minute check).
async function bankAlertsRun() {
  const now = await bankNow();
  if (!now.on) return [];
  const { sent, alerts } = bankAlerts(now.members, now.data.alerts);
  now.data.alerts = sent;
  // Back under the cash-out line: a "keep it in" no longer applies.
  for (const m of now.members) if (m.status !== 'high') delete now.data.kept[m.name];
  await bankStore.save();
  for (const m of alerts) {
    if (m.status === 'low') {
      await notify({ type: 'bank', to: [m.name], id: `low:${m.name}`, url: '/?tab=slip&bank=1',
        title: `You're out: ${bankMoney(m.available)} available`,
        body: `Venmo ${banker} ${bankMoney(m.topUp)} to get back to ${bankMoney(BANK_LINES.backTo)}.` });
    } else if (!now.data.requests[m.name]) {
      await notify({ type: 'bank', to: [m.name], id: `high:${m.name}`, url: '/?tab=slip&bank=1',
        title: `You're up to ${bankMoney(m.balance)}`,
        body: `Cash out ${bankMoney(m.cashOut)} (back to ${bankMoney(BANK_LINES.backTo)}) or keep it in? Tap to choose.` });
    }
  }
  return alerts.map((m) => `${m.name}: ${m.status}`);
}

// Logins: on once LOGINS is set. Sessions are signed with SESSION_SECRET, or
// one derived from LOGINS (changing a password logs everyone out).
const viewers = VIEWERS.split(',').map((p) => p.trim()).filter((v) => v && !players.includes(v));
const logins = parseLogins(LOGINS, [...players, ...viewers]);
const authOn = logins.size > 0;
const sessionSecret = SESSION_SECRET || createHash('sha256').update(`parlay-session:${LOGINS}`).digest('hex');
if (!authOn) console.log('No LOGINS set: the site is open to anyone with the link.');

const describe = (err) => `${err.message}${err.cause?.code ? ` (${err.cause.code})` : ''}`;

const SCORES_RECHECK = 10 * 60e3;
const GAME_LENGTH = 3 * 3600e3; // don't look for a final score until ~3h after kickoff

// One data document per league; `store` is the one for this request's league.
const stores = {};
const files = { nfl: DATA_FILE, cfb: CFB_DATA_FILE };
const store = {
  get data() { return stores[sport().id].data; },
  load() { return (stores[sport().id] ??= createStore(process.env, files[sport().id], sport().storeKey, { parts: LEAGUE_PARTS })).load(); },
  save(week) { return stores[sport().id].save(week); },
};
const save = () => store.save(weekWindow().key);

const app = express();
// Vercel may have already parsed the body; only parse it ourselves if not.
const json = express.json();
app.use((req, res, next) => (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body) ? next() : json(req, res, next)));
// On Vercel, public/ is served by its CDN instead; this is for local runs.
app.use(express.static(join(root, 'public')));

// Log in with a username and password; sets a 60-day session cookie.
const httpsReq = (req) => !!process.env.VERCEL || req.secure || req.get('x-forwarded-proto') === 'https';
app.post('/api/login', async (req, res) => {
  if (!authOn) return res.json({ me: null, auth: false });
  const player = checkLogin(logins, req.body?.username, req.body?.password);
  if (!player) {
    await new Promise((r) => setTimeout(r, 700)); // slow down guessing
    return res.status(401).json({ error: 'Wrong username or password.', login: true });
  }
  res.setHeader('Set-Cookie', sessionCookie(makeToken(player, sessionSecret), { secure: httpsReq(req) }));
  res.json({ me: player, auth: true });
});
app.post('/api/logout', (req, res) => {
  res.setHeader('Set-Cookie', sessionCookie(null, { secure: httpsReq(req) }));
  res.json({ ok: true });
});

// Game reminders: Upstash QStash calls this every 5 minutes (with
// "Authorization: Bearer <CRON_SECRET>"). For each league, any game kicking
// off in the next 35 minutes that's in a live bet with money on it gets one
// notification to REMINDER_PLAYERS, listing the bets and which aren't placed.
// The secret comes as "Authorization: Bearer <secret>" or, for schedulers that
// can't set headers, ?key=<secret> on the address.
const sameText = (a, b) => {
  const x = Buffer.from(String(a ?? ''));
  const y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
};
const secretOk = (req) => !!CRON_SECRET
  && (sameText(req.get('authorization'), `Bearer ${CRON_SECRET}`) || sameText(req.query.key, CRON_SECRET));
app.all('/api/reminders', async (req, res, next) => {
  if (!CRON_SECRET) return res.status(503).json({ error: 'Reminders aren’t set up: add CRON_SECRET in Vercel.' });
  if (!secretOk(req)) return res.status(401).json({ error: 'Wrong or missing secret.' });
  try {
    const sent = [];
    try {
      const bank = await bankAlertsRun();
      if (bank.length) sent.push({ bank });
    } catch (err) {
      console.error(`Balance alerts failed: ${describe(err)}`);
    }
    for (const id of Object.keys(SPORTS)) {
      await new Promise((resolve, reject) => runInSport(id, () => remindLeague().then((r) => (r && sent.push({ league: id, ...r }), resolve()), reject)));
      if (id === 'nfl') {
        await new Promise((resolve) => runInSport(id, () => gamedayAlerts()
          .then((r) => (r?.length && sent.push({ league: id, status: r }), resolve()))
          .catch((err) => (console.error(`Game-day alerts failed: ${describe(err)}`), resolve()))));
      }
    }
    res.json({ ok: true, sent });
  } catch (err) {
    next(err);
  }
});
async function remindLeague() {
  if (!reminderPlayers.length) return null;
  await store.load();
  const win = weekWindow();
  const games = store.data.schedule[win.key]?.games ?? [];
  if (!games.length || store.data.schedule[win.key]?.demo) return null;
  // Fresh scores first, so a bet that's already lost doesn't get a reminder.
  try {
    await refreshResults();
  } catch (err) {
    console.error(`Reminder score check failed: ${describe(err)}`);
  }
  const bets = gradedParlays(win, new Map(), new Set());
  const data = await loadPush();
  const prefix = `${sport().id}:`;
  const sent = Object.fromEntries(Object.keys(data.reminded).filter((k) => k.startsWith(prefix)).map((k) => [k.slice(prefix.length), true]));
  const due = remindersDue(games, bets, sent);
  if (!due) return null;
  // Mark them first, so a retried or overlapping check can't send twice.
  const now = Date.now();
  for (const gid of due.gameIds) data.reminded[prefix + gid] = now;
  for (const [k, at] of Object.entries(data.reminded)) if (now - at > 7 * 24 * 3600e3) delete data.reminded[k];
  await pushStore.save();
  const first = due.bets.find((b) => !b.placed) ?? due.bets[0];
  await notify({ type: 'reminder', to: reminderPlayers, ...due, id: due.gameIds.join(','), url: parlayUrl(first.id, win.key) });
  return { games: due.games, bets: due.bets.length };
}

// Game-day alerts (NFL): from 6 hours before kickoff, note who's Questionable
// or Doubtful among the players that matter to a live bet in that game
// (props on them, and both teams' heat map starters); once the inactives
// are out (85 min before), tell everyone who's active and who isn't.
async function gamedayAlerts() {
  await store.load();
  const win = weekWindow();
  const sched = store.data.schedule[win.key];
  if (!sched?.games?.length || sched.demo) return null;
  const now = Date.now();
  const soon = sched.games.filter((g) => {
    const until = new Date(g.commence).getTime() - now;
    return until > 0 && until <= WATCH_FROM;
  });
  if (!soon.length) return null;
  const bets = gradedParlays(win, new Map(), new Set()).filter((b) => b.status === 'pending');
  const games = soon.filter((g) => bets.some((b) => b.legs.some((l) => l.gameId === g.id)));
  if (!games.length) return null;
  const data = await loadPush();
  const sent = [];
  let board = null;
  for (const g of games) {
    const key = `${sport().id}:${g.id}`;
    const entry = (data.gameday[key] ??= { at: now, watch: {} });
    const teams = await Promise.all([g.away, g.home].map(async (name) => ({ name, id: await espnTeamId(name) })));
    // Who to watch: re-checked each time, so a player added to the injury
    // report (or a new prop) is picked up; a status already noted is kept.
    const props = bets.flatMap((b) => b.legs).filter((l) => l.gameId === g.id && isProp(l.market)).map((l) => propParts(l.market).player);
    for (const t of teams) {
      if (!t.id) continue;
      const [roster, sides] = await Promise.all([fetchTeamRoster(t.id), teamHeatmap(t.name).catch(() => null)]);
      // ESPN's tags can lag the final injury report; that report wins.
      await officialTags(t.name, [roster], now);
      const found = watchList(roster, new Set([...tileNames(sides), ...props]), t.name);
      for (const [id, p] of Object.entries(found)) entry.watch[id] ??= p;
    }
    if (new Date(g.commence).getTime() - now > DECIDE_AT || !Object.values(entry.watch).some((p) => !p.done)) continue;
    board ??= await fetchEspnLive(win.key, games);
    const eventId = board[g.id]?.espnId;
    if (!eventId) continue;
    const inactives = {};
    for (const t of teams) {
      const list = t.id ? await fetchInactives(eventId, t.id) : null;
      if (list) inactives[t.name] = list;
    }
    const calls = decide(entry.watch, inactives);
    if (!calls.length) continue;
    // Mark them first, so a retried or overlapping check can't send twice.
    for (const c of calls) entry.watch[c.id].done = true;
    await pushStore.save();
    const label = `${g.awayShort ?? g.away} @ ${g.homeShort ?? g.home}`;
    const bet = bets.find((b) => b.legs.some((l) => l.gameId === g.id));
    await notify({ type: 'status', to: players, game: label, players: calls, id: `${g.id}:${calls.map((c) => c.id).join(',')}`, url: parlayUrl(bet.id, win.key) });
    sent.push({ game: label, players: calls.map((c) => `${c.name} ${c.now}`) });
  }
  for (const [k, e] of Object.entries(data.gameday)) if (now - e.at > 7 * 24 * 3600e3) delete data.gameday[k];
  await pushStore.save();
  return sent;
}

// Every API request is for one league, set by the page's NFL/CFB switch.
app.use('/api', (req, res, next) => {
  const id = String(req.get('x-sport') ?? req.query.sport ?? '').toLowerCase();
  runInSport(SPORTS[id] ? id : 'nfl', next);
});

// Everything else needs a login (once LOGINS is set). The session decides who
// you are, so nobody can pick or bet as someone else.
app.use('/api', (req, res, next) => {
  if (!authOn) return next();
  const player = readToken(cookieValue(req.headers.cookie, COOKIE), sessionSecret);
  if (!player || !(players.includes(player) || viewers.includes(player))) return res.status(401).json({ error: 'Please log in.', login: true });
  req.player = player;
  req.viewer = viewers.includes(player);
  next();
});

// View-only logins can look at everything but change nothing.
app.use('/api', (req, res, next) => {
  if (req.viewer && req.method !== 'GET') {
    return res.status(403).json({ error: 'This is a view-only account: you can look around, but not make changes.' });
  }
  next();
});

// Load the latest data for every API request.
app.use('/api', async (req, res, next) => {
  try {
    await store.load();
    next();
  } catch (err) {
    next(err);
  }
});

// Optional shared code so randoms can't mess with your picks.
app.use('/api', (req, res, next) => {
  if (!GROUP_CODE || req.get('x-group-code') === GROUP_CODE) return next();
  res.status(401).json({ error: 'Wrong or missing group code' });
});

// Schedule sources in order of preference. The Odds API's event list is free.
// College goes to ESPN first: it knows each team's conference, so it can
// narrow the slate to Power 5 games. If ESPN is down, The Odds API's list is
// narrowed using the teams ESPN listed before.
async function fetchSchedule(win, problems) {
  if (sport().conferences) {
    try {
      return { games: await fetchEspnSchedule(win), source: 'ESPN' };
    } catch (err) {
      problems.push(`ESPN schedule failed: ${describe(err)}`);
    }
    const known = new Set(Object.entries(store.data.teams).filter(([, t]) => inSlate(t.conf)).map(([name]) => teamKey(name)));
    if (ODDS_API_KEY && known.size) {
      try {
        const all = await fetchOddsApiSchedule(ODDS_API_KEY, win);
        const mac = new Set(Object.entries(store.data.teams).filter(([, t]) => isMac(t.conf)).map(([name]) => teamKey(name)));
        return {
          games: all.filter((g) => known.has(teamKey(g.home)) || known.has(teamKey(g.away)))
            .map((g) => (mac.has(teamKey(g.home)) || mac.has(teamKey(g.away)) ? { ...g, mac: true } : g)),
          source: 'The Odds API',
        };
      } catch (err) {
        problems.push(`The Odds API schedule failed: ${describe(err)}`);
      }
    }
    return null;
  }
  if (ODDS_API_KEY) {
    try {
      return { games: await fetchOddsApiSchedule(ODDS_API_KEY, win), source: 'The Odds API' };
    } catch (err) {
      problems.push(`The Odds API schedule failed: ${describe(err)}`);
    }
  }
  try {
    return { games: await fetchEspnSchedule(win), source: 'ESPN' };
  } catch (err) {
    problems.push(`ESPN schedule failed: ${describe(err)}`);
  }
  return null;
}

// Pull the book's lines for this week now (3 credits) and save them. Games
// that already kicked off keep their last line.
async function pullLines(win, schedule) {
  const fresh = await fetchBookLines(ODDS_API_KEY, BOOKMAKER, win);
  // College: the feed has every FBS game; keep just this slate's.
  if (sport().conferences) {
    const slate = new Set(schedule.games.flatMap((g) => [teamKey(g.home), teamKey(g.away)]));
    fresh.byMatchup = Object.fromEntries(Object.entries(fresh.byMatchup).filter(([k]) => k.split('@').some((t) => slate.has(t))));
  }
  const old = store.data.lines[win.key];
  const lines = { ...fresh, byMatchup: { ...old?.byMatchup, ...fresh.byMatchup }, fetchedAt: Date.now(), ...(sport().mac ? { withMac: true } : {}) };
  store.data.lines[win.key] = lines;
  spend(store.data, LINES_COST);
  noteRemaining(fresh.remaining);
  return lines;
}

// This week's games plus the book's current lines. Falls back to the last
// good schedule, then to a demo slate.
async function loadWeek({ refreshLines = false, key = null } = {}) {
  const win = weekWindow();
  if (key && key < win.key) return loadPastWeek(key);
  const problems = [];

  const cached = store.data.schedule[win.key];
  // Schedules saved before team records existed get refreshed right away.
  // So do college schedules saved before MAC games were added.
  const needsMac = sport().mac && cached && !cached.demo && !cached.withMac;
  if (!cached || Date.now() >= cached.retryAt || (!cached.demo && !cached.records) || needsMac) {
    const fresh = await fetchSchedule(win, problems);
    if (fresh) {
      // Finished games can drop out of a feed; keep the ones we already had.
      const ids = new Set(fresh.games.map((g) => g.id));
      const gone = (cached?.demo ? [] : cached?.games ?? []).filter((g) => !ids.has(g.id) && hasStarted(g));
      const games = [...fresh.games, ...gone].sort((a, b) => a.commence.localeCompare(b.commence));
      // Team records come from ESPN; keep the last ones if it's unreachable.
      let records = cached?.records ?? {};
      try {
        const espn = await fetchEspnRecords(games);
        records = { ...records, ...espn.records };
        // College logos and short names for the page.
        if (sport().fullNames) store.data.teams = { ...store.data.teams, ...espn.teams };
      } catch (err) {
        console.error(`ESPN records failed: ${describe(err)}`);
      }
      store.data.schedule[win.key] = { ...fresh, games, records, retryAt: Date.now() + SCHEDULE_TTL, ...(sport().mac ? { withMac: true } : {}) };
    } else if (cached && !cached.demo) {
      cached.retryAt = Date.now() + RETRY_AFTER_ERROR;
    } else {
      store.data.schedule[win.key] = { games: demoSchedule(win, sport().id), source: 'demo', demo: true, retryAt: Date.now() + RETRY_AFTER_ERROR };
    }
    for (const p of problems) console.error(p);
    await save();
  }
  const schedule = store.data.schedule[win.key];

  // Paid refreshes: the first visit after 11 AM and after 6 PM Eastern (or
  // right away if this week has no lines yet), plus Sunday's manual ones,
  // within the daily credit cap. Skipped once every game has kicked off.
  let lines = store.data.lines[win.key];
  let limitHit = false;
  const now = new Date();
  const anyUpcoming = schedule.games.some((g) => !hasStarted(g, now));
  if (ODDS_API_KEY && !schedule.demo && anyUpcoming) {
    const age = lines ? Date.now() - lines.fetchedAt : Infinity;
    // College lines saved before MAC games were added get one refresh for them.
    const due = !lines || lines.fetchedAt < lastSlot(now, lineHours(schedule.games)).getTime() || (sport().mac && !lines.withMac);
    const manual = !due && refreshLines && manualLeft(now) > 0 && age > MANUAL_REFRESH_GAP;
    const wanted = due || manual;
    limitHit = wanted && !canSpend(store.data, LINES_COST, creditLimit());
    if (wanted && !limitHit) {
      try {
        lines = await pullLines(win, schedule);
        if (manual) {
          const today = easternDate(now);
          store.data.manualRefreshes = { [today]: (store.data.manualRefreshes?.[today] ?? 0) + 1 };
        }
        await save();
      } catch (err) {
        console.error(`${bookName} lines failed: ${describe(err)}`);
        problems.push(`Couldn't get ${bookName} lines: ${describe(err)}`);
      }
    }
  }

  if (ODDS_API_KEY && !schedule.demo && anyUpcoming && sport().props) await refreshProps(win, schedule, now);

  const { games, gamesById } = withLines(win, schedule, lines);
  let warning = problems.join(' ') || null;
  if (schedule.demo) {
    warning = `Couldn't load the ${sport().label} schedule, so these are demo games. It retries every few minutes. ${warning ?? ''}`.trim();
  }
  return { win, games, gamesById, schedule, lines, warning, limitHit };
}

// Game day's manual line refreshes left today (Sundays for the NFL, Saturdays
// for college; none on other days).
function manualLeft(now = new Date()) {
  if (easternWeekday(now) !== sport().bigDay) return 0;
  return Math.max(0, SUNDAY_MANUAL_REFRESHES - (store.data.manualRefreshes?.[easternDate(now)] ?? 0));
}

// The Odds API reports the month's credits left on every paid call.
function noteRemaining(remaining) {
  const n = Number(remaining);
  if (remaining != null && Number.isFinite(n)) store.data.apiRemaining = { value: n, at: Date.now() };
}

// Player props, Thursday and Sunday at 11 AM Eastern (the first visit after),
// for games that haven't started. ~2 credits a game. Paused if the month's
// credits would drop under PROPS_RESERVE.
//
// In between, games that came back with no props (the book hadn't posted
// them yet, common for night games, or the request failed) get another look
// every few hours until kickoff. The Odds API charges only for markets it
// returns, so a look that finds nothing costs nothing.
const PROPS_RECHECK = 3 * 3600e3;
async function refreshProps(win, schedule, now) {
  const props = store.data.props[win.key];
  // Someone else's visit is already fetching (or it just failed): wait.
  if (props?.retryAt > Date.now()) return;
  const upcoming = schedule.games.filter((g) => !hasStarted(g, now));
  if (!upcoming.length) return;
  const slot = lastSlot(now, PROPS_HOURS, PROPS_DAYS);
  const scheduled = slot && slot >= win.start && !(props?.fetchedAt >= slot.getTime());
  const has = (g) => props?.byGame?.[g.id]?.td?.length || props?.byGame?.[g.id]?.ptd?.length;
  const missing = upcoming.filter((g) => !has(g));
  const recheck = !scheduled && props?.fetchedAt && missing.length
    && Date.now() - (props.checkedAt ?? props.fetchedAt) > PROPS_RECHECK;
  if (!scheduled && !recheck) return;
  const targets = scheduled ? upcoming : missing;
  const markets = Object.values(PROP_MARKETS);
  const cost = targets.length * markets.length;
  const left = store.data.apiRemaining?.value;
  if (left != null && left - cost < PROPS_RESERVE) {
    store.data.props[win.key] = { ...props, byGame: props?.byGame ?? {}, paused: true, retryAt: Date.now() + 3600e3 };
    await save();
    return;
  }
  store.data.props[win.key] = { ...props, byGame: props?.byGame ?? {}, retryAt: Date.now() + 3 * 60e3 };
  await save();
  try {
    const ids = await fetchEventIds(ODDS_API_KEY, win); // free
    const byGame = { ...props?.byGame }; // games that started keep their last props
    let remaining = null;
    let ok = 0;
    // A few at a time to stay polite to the API.
    for (let i = 0; i < targets.length; i += 4) {
      const batch = await Promise.allSettled(targets.slice(i, i + 4).map(async (g) => {
        const id = ids[matchKey(g.away, g.home)];
        if (!id) return null;
        const res = await fetchEventProps(ODDS_API_KEY, BOOKMAKER, id, markets);
        return { gameId: g.id, props: parseProps(res.event, BOOKMAKER), remaining: res.remaining };
      }));
      for (const r of batch) {
        if (r.status === 'rejected') console.error(`${bookName} props failed: ${describe(r.reason)}`);
        else if (r.value) {
          byGame[r.value.gameId] = r.value.props;
          ok++;
          const n = Number(r.value.remaining);
          if (Number.isFinite(n)) remaining = remaining == null ? n : Math.min(remaining, n);
        }
      }
    }
    if (remaining != null) noteRemaining(remaining);
    // Nothing came back (API down?): try again in 30 minutes, not every visit.
    // A recheck keeps the scheduled time as "props from" and notes when it looked.
    store.data.props[win.key] = ok
      ? { byGame, fetchedAt: scheduled ? Date.now() : props.fetchedAt, checkedAt: Date.now() }
      : { byGame, fetchedAt: props?.fetchedAt, checkedAt: props?.checkedAt, retryAt: Date.now() + 30 * 60e3 };
  } catch (err) {
    console.error(`${bookName} props failed: ${describe(err)}`);
    store.data.props[win.key] = { ...store.data.props[win.key], retryAt: Date.now() + 30 * 60e3 };
  }
  await save();
}

// The book's current line for one side of a bet (props included).
function lineFor(game, market, side) {
  if (!game) return null;
  return isProp(market) ? propLine(game.props, market, side) : game.lines?.[market]?.[side] ?? null;
}

// Attach the book's line to each game. Games that kicked off drop out of the
// odds feed, so keep whatever lines we last saw for them.
function withLines(win, schedule, lines) {
  const records = schedule.records ?? {};
  const games = schedule.games.map((g) => ({
    ...g,
    lines: gameLines(lines, g),
    homeRecord: records[teamKey(g.home)] ?? null,
    awayRecord: records[teamKey(g.away)] ?? null,
    // Player props (Thursday and Sunday), if the book has them.
    props: store.data.props[win.key]?.byGame?.[g.id] ?? null,
    // Final score, once known (looked up for games someone bet on).
    result: store.data.results[win.key]?.[g.id] ?? null,
  }));
  return { games, gamesById: new Map(games.map((g) => [g.id, g])) };
}

// The book's lines for a game. College names can differ a little between
// ESPN and the book, so if both teams don't match, the one matchup where
// either team does is close enough (a team plays once a week).
function gameLines(lines, g) {
  const byMatchup = lines?.byMatchup ?? {};
  const exact = byMatchup[matchKey(g.away, g.home)];
  if (exact || !sport().fullNames) return exact ?? null;
  const [away, home] = [teamKey(g.away), teamKey(g.home)];
  const near = Object.entries(byMatchup).filter(([k]) => {
    const [a, h] = k.split('@');
    return a === away || h === home;
  });
  return near.length === 1 ? near[0][1] : null;
}

// A past week, read-only: only what's saved, nothing fetched. Old weeks'
// lines are pruned, so games only show odds through the picks people made.
function loadPastWeek(key) {
  const win = weekWindow(new Date(`${key}T16:00:00Z`));
  const schedule = store.data.schedule[key] ?? { games: [], source: null };
  const lines = store.data.lines[key] ?? null;
  return { win, ...withLines(win, schedule, lines), schedule, lines, warning: null, limitHit: false, past: true };
}

// The week a request asks for (?week=YYYY-MM-DD, or body.week); null means
// the current week. Only past weeks are allowed.
function requestedWeek(req) {
  const key = String(req.query.week ?? req.body?.week ?? '');
  return /^\d{4}-\d{2}-\d{2}$/.test(key) && key < weekWindow().key ? key : null;
}

// Weeks you can look back at: ones with picks or bets, newest first.
function pastWeeks(currentKey) {
  const keys = new Set([...Object.keys(store.data.picks), ...Object.keys(store.data.stakes)]);
  return [...keys]
    .filter((k) => k < currentKey && !k.startsWith('demo') && store.data.schedule[k] && !store.data.schedule[k].demo)
    .sort()
    .reverse()
    .map((key) => ({ key, label: weekLabel({ key }) }));
}

// Submitted picks only count for the configured players (older data may have others).
function submitted(win) {
  const all = store.data.picks[win.key] ?? {};
  return Object.fromEntries(players.filter((p) => all[p]?.length).map((p) => [p, all[p]]));
}

app.get('/api/week', async (req, res, next) => {
  try {
    await refreshResults(); // free (ESPN), at most every 10 min, so finished games show scores
    const past = requestedWeek(req);
    const { win, games, schedule, lines, warning, limitHit } = await loadWeek({ refreshLines: !past && !req.viewer && req.query.refresh === '1', key: past });
    const now = new Date();
    const me = req.player ?? (players.includes(req.query.me) ? req.query.me : null);
    const currentKey = weekWindow().key;
    const live = !past && ODDS_API_KEY;
    res.json({
      key: win.key,
      label: weekLabel(win),
      sport: sport().id,
      // Player props: the NFL only (college would cost too many credits).
      props: sport().props,
      // College teams' short names, abbreviations, and logos, by full name.
      teams: sport().fullNames ? store.data.teams : null,
      me, // who's logged in (or the name you picked, without logins)
      auth: authOn,
      authMissing: !authOn && !!process.env.VERCEL, // hosted with no LOGINS set
      past: !!past,
      // Every week you can switch to, this one first.
      weeks: [{ key: currentKey, label: weekLabel(weekWindow()), current: true }, ...pastWeeks(currentKey)],
      demo: !!schedule.demo,
      source: schedule.source,
      book: ODDS_API_KEY ? bookName : null,
      linesUpdated: live ? lines?.fetchedAt ?? null : null,
      creditsLeft: live ? store.data.apiRemaining?.value ?? lines?.remaining ?? null : null,
      nextLinesAt: live ? nextSlot(now, lineHours(schedule.games))?.getTime() ?? null : null,
      propsUpdated: store.data.props[win.key]?.fetchedAt ?? null,
      nextPropsAt: live ? nextSlot(now, PROPS_HOURS, PROPS_DAYS)?.getTime() ?? null : null,
      propsPaused: live ? !!store.data.props[win.key]?.paused : false,
      warning,
      games: games.map((g) => ({ ...g, started: hasStarted(g, now) })),
      players,
      picks: submitted(win),
      // Your own unsubmitted selections (null if you have none); nobody else sees these.
      draft: (!past && me && store.data.drafts[win.key]?.[me]) || null,
      // Which of those you've marked as locks (picks you're sure of).
      draftLocks: (!past && me && store.data.draftLocks[win.key]?.[me]) || [],
      nextRefreshAt: live && lines ? lines.fetchedAt + MANUAL_REFRESH_GAP : null,
      // Manual refreshes: Sundays only.
      manualLeft: live ? manualLeft(now) : 0,
      manualPerSunday: SUNDAY_MANUAL_REFRESHES,
      canEditStakes: !req.viewer && canEditStakes(me), // "Edit stakes" on the Bet Slip
      viewer: !!req.viewer, // a view-only login
      sgpAdjust: sgpAdjust(), // learned nudge for same-game parlay estimates
      unread: await unreadFor(me), // the bell's red number
      limitHit,
    });
  } catch (err) {
    next(err);
  }
});

// Which bets can still be picked: real game, not started, and the book has a line.
function pickable(key, gamesById, now = new Date()) {
  const [gameId, market, side] = String(key).split('|');
  const game = gamesById.get(gameId);
  const valid = isProp(market) ? validProp(market, side) : MARKETS[market]?.includes(side);
  const line = lineFor(game, market, side);
  return valid && line && !hasStarted(game, now) ? line : null;
}

function checkPlayer(req, res) {
  // Logged in: always you. Without logins: the name the page sends.
  const name = req.player ?? req.body?.name;
  if (!players.includes(name)) {
    res.status(400).json({ error: 'Pick your name first' });
    return null;
  }
  return name;
}

// Save your unsubmitted selections (just the bet keys; lines are set on submit)
// and which of them are locks. After submitting, a draft means you're editing;
// submitted picks still count until you resubmit.
app.put('/api/draft', async (req, res, next) => {
  try {
    const name = checkPlayer(req, res);
    if (!name) return;
    const { win, gamesById } = await loadWeek();
    const keys = [...new Set(req.body.keys ?? [])].filter((k) => pickable(k, gamesById));
    // One side per bet per game (can't take both Over and Under); last one wins.
    const byMarket = new Map(keys.map((k) => [k.split('|').slice(0, 2).join('|'), k]));
    const drafts = (store.data.drafts[win.key] ??= {});
    drafts[name] = [...byMarket.values()];
    // Locks: the ones sent, or the ones you had, as long as they're still selected.
    const locks = (store.data.draftLocks[win.key] ??= {});
    const wanted = new Set(req.body.locks ?? locks[name] ?? []);
    locks[name] = drafts[name].filter((k) => wanted.has(k));
    await save();
    res.json({ draft: drafts[name], locks: locks[name] });
  } catch (err) {
    next(err);
  }
});

// Mark a parlay as placed at the sportsbook (or undo). Placed parlays lock
// their stakes so the slip keeps matching the real bet.
app.post('/api/placed', async (req, res, next) => {
  try {
    const name = checkPlayer(req, res);
    if (!name) return;
    const win = weekWindow();
    const saved = store.data.stakes[win.key]?.[String(req.body.id ?? '')];
    if (!saved) return res.status(404).json({ error: 'That parlay isn’t on the slip anymore. Refresh and try again.' });
    if (req.body.placed) {
      // Optional: the real total payout from the sportsbook (stake included).
      let payout = null;
      if (req.body.payout != null && req.body.payout !== '') {
        payout = Math.round(Number(req.body.payout) * 100) / 100;
        const total = Object.values(saved.stakes).reduce((a, b) => a + b, 0);
        if (!Number.isFinite(payout) || payout <= total || payout > 10000000) {
          return res.status(400).json({ error: `Enter the total payout FanDuel shows (more than the $${total.toFixed(2)} bet).` });
        }
      }
      // Editing the payout keeps who placed it and when.
      const newlyPlaced = !saved.placed;
      saved.placed = { by: saved.placed?.by ?? name, at: saved.placed?.at ?? Date.now(), payout };
      await save();
      if (newlyPlaced) {
        await notify({ type: 'placed', actor: name, name: saved.name, id: saved.id, url: parlayUrl(saved.id, win.key), stakes: stakesFor(win, saved.id), payout, decimal: saved.decimal });
      }
      return res.json({ placed: saved.placed });
    }
    delete saved.placed;
    await save();
    res.json({ placed: null });
  } catch (err) {
    next(err);
  }
});

// Mark a won (or pushed) parlay as paid out to everyone who was in, or undo.
app.post('/api/paidout', async (req, res, next) => {
  try {
    const name = checkPlayer(req, res);
    if (!name) return;
    await refreshResults();
    // Past weeks too: a win from weeks ago can still get marked paid.
    const { win, gamesById, result } = await currentParlays(requestedWeek(req));
    const id = String(req.body.id ?? '');
    const saved = store.data.stakes[win.key]?.[id];
    if (!saved) return res.status(404).json({ error: 'That parlay isn’t on the slip anymore. Refresh and try again.' });
    if (req.body.paid) {
      const graded = gradedParlays(win, gamesById, new Set(result.options.map((o) => o.id))).find((p) => p.id === id);
      if (!['won', 'push'].includes(graded?.status)) {
        return res.status(409).json({ error: 'Only parlays that won or pushed have anything to pay out.' });
      }
      saved.paidOut = { by: name, at: Date.now() };
      await save();
      const shares = Object.fromEntries(Object.entries(graded.stakes).map(([who, amt]) => [who, (graded.returned * amt) / graded.total]));
      await notify({ type: 'paid', actor: name, name: saved.name, id, url: parlayUrl(id, win.key), stakes: graded.stakes, shares });
      return res.json({ paidOut: saved.paidOut });
    }
    delete saved.paidOut;
    await save();
    res.json({ paidOut: null });
  } catch (err) {
    next(err);
  }
});

// Throw away edits and keep what you submitted.
app.delete('/api/draft', async (req, res, next) => {
  try {
    const name = checkPlayer(req, res);
    if (!name) return;
    const { win } = await loadWeek();
    if (store.data.drafts[win.key]) delete store.data.drafts[win.key][name];
    if (store.data.draftLocks[win.key]) delete store.data.draftLocks[win.key][name];
    await save();
    res.json({ draft: null });
  } catch (err) {
    next(err);
  }
});

// Submit (or resubmit) your picks. Bets you already had keep the line you got;
// new ones take the book's current line. Picks on started games can't change.
app.post('/api/submit', async (req, res, next) => {
  try {
    const name = checkPlayer(req, res);
    if (!name) return;
    const { win, gamesById } = await loadWeek();
    const weekPicks = (store.data.picks[win.key] ??= {});
    const before = weekPicks[name] ?? [];
    const now = new Date();
    const started = (key) => {
      const game = gamesById.get(key.split('|')[0]);
      return !game || hasStarted(game, now);
    };

    const draft = store.data.drafts[win.key]?.[name] ?? [];
    const locks = new Set(store.data.draftLocks[win.key]?.[name] ?? []);
    const picks = before.filter((p) => started(p.key));
    const dropped = [];
    for (const key of draft) {
      if (picks.some((p) => p.key === key)) continue;
      const kept = before.find((p) => p.key === key);
      const line = pickable(key, gamesById, now);
      // Kept bets stay at the line you got; locking or unlocking doesn't change it.
      const pick = kept && line ? { key, point: kept.point, price: kept.price } : line ? { key, point: line.point, price: line.price } : null;
      if (!pick) {
        dropped.push(key);
        continue;
      }
      if (locks.has(key)) pick.locked = true;
      picks.push(pick);
    }
    if (!picks.length) {
      return res.status(400).json({ error: dropped.length ? 'Those games already started.' : 'Pick at least one bet first.' });
    }
    weekPicks[name] = picks;
    delete store.data.drafts[win.key][name];
    if (store.data.draftLocks[win.key]) delete store.data.draftLocks[win.key][name];
    await save();
    res.json({ picks: submitted(win), dropped: dropped.length });
  } catch (err) {
    next(err);
  }
});

// A parlay is identified by its legs, so stakes follow the same set of bets
// even if its name or position on the page changes.
const parlayId = (keys) => [...keys].sort().join(',');

// The current parlay options built from everyone's submitted picks.
async function currentParlays(key = null) {
  const { win, games, gamesById } = await loadWeek({ key });
  const picks = submitted(win);
  const voters = Object.keys(picks).length;
  const now = new Date();
  const startedIds = new Set(games.filter((g) => hasStarted(g, now)).map((g) => g.id));
  const tallied = tally(picks, gamesById).map((s) => ({
    ...s,
    current: lineFor(gamesById.get(s.gameId), s.market, s.side),
  }));
  const result = buildParlays(tallied, voters, { startedIds });
  for (const opt of result.options) opt.id = parlayId(opt.legs.map((l) => l.key));
  return { win, games, gamesById, tallied, result };
}

// Stakes for the parlays people are in on: { player: dollars }.
function stakesFor(win, id) {
  const stakes = store.data.stakes[win.key]?.[id]?.stakes ?? {};
  return Object.fromEntries(Object.entries(stakes).filter(([p]) => players.includes(p)));
}

app.get('/api/parlays', async (req, res, next) => {
  try {
    await refreshResults();
    const { win, gamesById, tallied, result } = await currentParlays(requestedWeek(req));
    // Parlays with money on them, split by where they stand: decided (won,
    // lost, or push), or in play (a game has started, not decided yet).
    const graded = gradedParlays(win, gamesById, new Set(result.options.map((o) => o.id)));
    const settled = graded
      .filter((p) => p.status !== 'pending')
      .sort((a, b) => (a.status === 'won' ? 0 : 1) - (b.status === 'won' ? 0 : 1) || b.total - a.total);
    const inPlay = graded
      .filter((p) => p.status === 'pending' && customStarted(p, gamesById))
      .sort((a, b) => b.total - a.total);
    const settledIds = new Set([...settled, ...inPlay].map((p) => p.id));
    for (const opt of result.options) {
      opt.stakes = stakesFor(win, opt.id);
      // A suggested parlay someone renamed keeps its new name.
      const saved = store.data.stakes[win.key]?.[opt.id];
      if (saved?.renamed) opt.name = saved.name;
      opt.placed = store.data.stakes[win.key]?.[opt.id]?.placed ?? null;
    }
    const adjust = sgpAdjust();
    const custom = Object.values(store.data.stakes[win.key] ?? {})
      .filter((p) => p.custom && !settledIds.has(p.id))
      .sort((a, b) => a.createdAt - b.createdAt)
      .map((p) => ({
        ...p,
        stakes: stakesFor(win, p.id),
        sameGame: isSameGameKeys(p.legs.map((l) => l.key)),
        estDecimal: estimatedDecimal(p, Object.values(stakesFor(win, p.id)).reduce((a, b) => a + b, 0), adjust),
        started: customStarted(p, gamesById),
        legs: p.legs.map((l) => ({ ...l, current: lineFor(gamesById.get(l.gameId), l.market, l.side) })),
      }));
    const reactions = { parlays: {}, parlayDowns: {}, legs: {}, ...store.data.reactions[win.key] };
    res.json({ tallied, book: ODDS_API_KEY ? bookName : null, players, ...result, custom, inPlay, settled, reactions });
  } catch (err) {
    next(err);
  }
});

// True once any game in a parlay has kicked off.
function customStarted(p, gamesById, now = new Date()) {
  return p.legs.some((l) => {
    const game = gamesById.get(l.gameId);
    return !game || hasStarted(game, now);
  });
}

// Post your own parlay ("Daniel's Parlay 2") with your stake; others can join.
// Legs are priced at the book's current lines and saved as they are now.
app.post('/api/custom', async (req, res, next) => {
  try {
    const name = checkPlayer(req, res);
    if (!name) return;
    const amount = Math.round(Number(req.body.amount || 0) * 100) / 100;
    if (!(amount > 0) || amount > 10000) return res.status(400).json({ error: 'Enter how much you want on it ($1 to $10,000).' });
    const { win, gamesById } = await loadWeek();
    const keys = [...new Set(Array.isArray(req.body.keys) ? req.body.keys.map(String) : [])];
    // One bet is a straight bet; two or more is a parlay.
    if (keys.length < 1) return res.status(400).json({ error: 'Pick at least one bet.' });
    // Same-game legs are fine (a total plus a side), except spread + moneyline.
    const problem = sameGameProblem(keys);
    if (problem) return res.status(400).json({ error: problem });
    const legs = [];
    for (const key of keys) {
      const line = pickable(key, gamesById);
      if (!line) return res.status(409).json({ error: 'One of those bets has started or lost its line. Refresh and try again.' });
      const [gameId, market, side] = key.split('|');
      const game = gamesById.get(gameId);
      legs.push({
        key, gameId, market, side,
        label: selectionLabel(game, market, side, line.point),
        matchup: `${game.away} @ ${game.home}`,
        point: line.point, price: line.price, commence: game.commence,
      });
    }
    const weekStakes = (store.data.stakes[win.key] ??= {});
    const mine = Object.values(weekStakes).filter((p) => p.custom && p.owner === name);
    const number = Math.max(0, ...mine.map((p) => p.number)) + 1;
    const id = `custom:${name}:${number}`;
    const priced = priceParlay(legs.map((l) => ({ ...l, fairProb: 0.5 })));
    weekStakes[id] = {
      id, custom: true, owner: name, number, createdAt: Date.now(),
      name: `${name}'s ${legs.length === 1 ? 'Bet' : 'Parlay'} ${number}`,
      // FanDuel prices same-game parlays together, so its payout will differ.
      ...(isSameGame(keys) ? { sameGame: true } : {}),
      // Made with Copy & edit from another parlay: that parlay's name.
      basedOn: typeof req.body.from === 'string' && req.body.from.trim() ? req.body.from.trim().slice(0, 80) : null,
      legs, decimal: priced.decimal, american: priced.american,
      stakes: { [name]: amount },
    };
    await save();
    await notify({
      type: 'posted', actor: name, name: weekStakes[id].name, id, url: parlayUrl(id, win.key),
      stakes: weekStakes[id].stakes, amount: amount,
      summary: `${legs.length === 1 ? 'Straight bet' : `${legs.length}-leg parlay`} at ${fmtAmerican(priced.american)}`,
    });
    res.json({ id, name: weekStakes[id].name });
  } catch (err) {
    next(err);
  }
});

// Like a parlay or dislike one of its legs (or take it back). Likes follow a
// parlay's exact set of legs; a leg dislike is on that bet for the whole week.
app.post('/api/react', async (req, res, next) => {
  try {
    const name = checkPlayer(req, res);
    if (!name) return;
    const { kind, on } = req.body;
    const id = String(req.body.id ?? '');
    const isParlay = kind === 'parlay' || kind === 'parlay-down';
    const valid = isParlay ? id.length > 0 && id.length <= 2000 : kind === 'leg' && /^[^|]+\|(spread|total|ml)\|(home|away|over|under)$/.test(id);
    if (!valid) return res.status(400).json({ error: 'Nothing to react to.' });
    const win = weekWindow();
    const week = (store.data.reactions[win.key] ??= { parlays: {}, legs: {} });
    week.parlayDowns ??= {};
    const set = (bucket, add) => {
      const who = new Set(bucket[id] ?? []);
      if (add) who.add(name);
      else who.delete(name);
      if (who.size) bucket[id] = [...who];
      else delete bucket[id];
    };
    if (kind === 'leg') set(week.legs, on);
    else {
      // A parlay is a 👍 or a 👎, not both: setting one clears the other.
      const [mine, other] = kind === 'parlay' ? [week.parlays, week.parlayDowns] : [week.parlayDowns, week.parlays];
      set(mine, on);
      if (on) set(other, false);
    }
    await save();
    res.json({ reactions: week });
  } catch (err) {
    next(err);
  }
});

// Notifications: settings for this person, sign up a device, stop, test.
app.get('/api/push', async (req, res, next) => {
  try {
    const me = req.player ?? (players.includes(req.query.me) ? req.query.me : null);
    const data = me ? await loadPush() : { subs: {}, pushPrefs: {}, inbox: {}, inboxSeen: {} };
    res.json({
      inbox: data.inbox[me] ?? [], // recent notifications, newest first
      seenAt: data.inboxSeen[me] ?? 0,
      enabled: pushOn && players.includes(me),
      publicKey: pushOn ? process.env.VAPID_PUBLIC_KEY : null,
      events: eventsFor(me),
      prefs: { ...defaultPrefs(), ...data.pushPrefs[me] },
      endpoints: (data.subs[me] ?? []).map((s) => s.endpoint),
    });
  } catch (err) {
    next(err);
  }
});

app.post('/api/push/subscribe', async (req, res, next) => {
  try {
    const name = checkPlayer(req, res);
    if (!name) return;
    if (!pushOn) return res.status(503).json({ error: 'Notifications aren’t set up on the server yet.' });
    const sub = req.body.subscription;
    const ok = sub && typeof sub.endpoint === 'string' && /^https:\/\//.test(sub.endpoint) && sub.endpoint.length < 1000
      && typeof sub.keys?.p256dh === 'string' && typeof sub.keys?.auth === 'string';
    if (!ok) return res.status(400).json({ error: 'That device didn’t give a usable subscription.' });
    const data = await loadPush();
    // One entry per device; a device moves to whoever signed up on it last.
    for (const who of Object.keys(data.subs)) data.subs[who] = data.subs[who].filter((s) => s.endpoint !== sub.endpoint);
    (data.subs[name] ??= []).push({ endpoint: sub.endpoint, keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth }, addedAt: Date.now() });
    data.subs[name] = data.subs[name].slice(-5); // at most 5 devices each
    await pushStore.save();
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

app.post('/api/push/unsubscribe', async (req, res, next) => {
  try {
    const name = checkPlayer(req, res);
    if (!name) return;
    const data = await loadPush();
    data.subs[name] = (data.subs[name] ?? []).filter((s) => s.endpoint !== req.body.endpoint);
    await pushStore.save();
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

app.post('/api/push/prefs', async (req, res, next) => {
  try {
    const name = checkPlayer(req, res);
    if (!name) return;
    const data = await loadPush();
    data.pushPrefs[name] = Object.fromEntries(Object.keys(eventsFor(name)).map((k) => [k, req.body.prefs?.[k] !== false]));
    await pushStore.save();
    res.json({ prefs: data.pushPrefs[name] });
  } catch (err) {
    next(err);
  }
});

// Opening the list marks everything in it as read.
app.post('/api/inbox/seen', async (req, res, next) => {
  try {
    const name = checkPlayer(req, res);
    if (!name) return;
    const data = await loadPush();
    data.inboxSeen[name] = Date.now();
    await pushStore.save();
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

// Clear one notification from your list (by its time), or all of them.
app.post('/api/inbox/clear', async (req, res, next) => {
  try {
    const name = checkPlayer(req, res);
    if (!name) return;
    const data = await loadPush();
    const at = Number(req.body.at);
    data.inbox[name] = req.body.all ? [] : (data.inbox[name] ?? []).filter((n) => n.at !== at);
    await pushStore.save();
    res.json({ ok: true, left: data.inbox[name].length });
  } catch (err) {
    next(err);
  }
});

// A test notification to your own devices.
app.post('/api/push/test', async (req, res, next) => {
  try {
    const name = checkPlayer(req, res);
    if (!name) return;
    if (!pushOn) return res.status(503).json({ error: 'Notifications aren’t set up on the server yet.' });
    const data = await loadPush();
    const subs = data.subs[name] ?? [];
    if (!subs.length) return res.status(409).json({ error: 'This device isn’t signed up yet.' });
    const { sendNotification } = await import('web-push');
    const payload = JSON.stringify({ title: 'Parlays notifications are on ✓', body: 'You’ll hear about new bets, people joining yours, placed bets, and payouts.', url: '/' });
    await Promise.allSettled(subs.map((s) => sendNotification(s, payload, { TTL: 600 })));
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

// Rename a saved parlay (a custom one, or a suggested one with money on it).
app.post('/api/rename', async (req, res, next) => {
  try {
    const name = checkPlayer(req, res);
    if (!name) return;
    const title = String(req.body.title ?? '').replace(/\s+/g, ' ').trim();
    if (!title || title.length > 40) return res.status(400).json({ error: 'Give it a name of 1 to 40 characters.' });
    const saved = store.data.stakes[weekWindow().key]?.[String(req.body.id ?? '')];
    if (!saved) return res.status(404).json({ error: 'Only parlays that are saved (custom, or with money on them) can be renamed.' });
    saved.name = title;
    saved.renamed = true;
    await save();
    res.json({ name: title });
  } catch (err) {
    next(err);
  }
});

// Put money on a parlay (or change/remove it with amount 0). The parlay is
// saved as it is right now, so it stays on the bet slip even after kickoff or
// if picks later change.
// Set everyone's stakes on a bet that isn't marked placed yet: for whoever
// places it, when people chipped in at the last second. Allowed while its
// games are under way, but not once any of them has a final score.
app.post('/api/stakes-all', async (req, res, next) => {
  try {
    const name = checkPlayer(req, res);
    if (!name) return;
    if (!canEditStakes(name)) return res.status(403).json({ error: 'Only the person who places the bets can edit everyone’s stakes.' });
    const key = weekWindow().key;
    const saved = store.data.stakes[key]?.[String(req.body.id ?? '')];
    if (!saved) return res.status(404).json({ error: 'That bet isn’t on the slip anymore. Refresh and try again.' });
    if (saved.placed) return res.status(409).json({ error: `${saved.placed.by} already marked it placed, so stakes are locked. Undo that first.` });
    const results = store.data.results[key] ?? {};
    if (saved.legs.some((l) => results[l.gameId])) return res.status(409).json({ error: 'One of its games is over, so stakes can’t change now.' });
    const stakes = {};
    for (const [who, value] of Object.entries(req.body.stakes ?? {})) {
      if (!players.includes(who)) continue;
      const amt = Math.round(Number(value || 0) * 100) / 100;
      if (!Number.isFinite(amt) || amt < 0 || amt > 10000) return res.status(400).json({ error: 'Stakes go from $0 to $10,000.' });
      if (amt > 0) stakes[who] = amt;
    }
    if (!Object.keys(stakes).length) return res.status(400).json({ error: 'Someone needs money on it. To drop it entirely, use Delete.' });
    saved.stakes = stakes;
    await save();
    res.json({ stakes });
  } catch (err) {
    next(err);
  }
});

// Delete a parlay nobody placed (say the bet never got in at the sportsbook).
// Works on any week, so a never-placed parlay doesn't count in Stats. Placed
// ones can't be deleted: undo "placed" first.
// Drop one leg from a bet that isn't placed yet (say the sportsbook wouldn't
// take that leg in time). The odds are re-priced from the legs left.
// Change one leg's line on a bet not placed yet: an alternate spread or
// total from the sportsbook (say Bengals -2.5 instead of -6.5) and its odds.
// It's graded at the new line; the parlay is re-priced.
// Open in FanDuel for a leg whose line isn't FanDuel's main line any more
// (it moved after the bet was built, or it's an alternate line from "edit
// line"): look up FanDuel's alternate spreads/totals for that game and keep
// the link for that exact number on the leg. 1 credit per game and market,
// once; later taps reuse it.
const LINES_FRESH = 5 * 60e3; // lines this new count as current for Open in FanDuel
app.post('/api/alt-links', async (req, res, next) => {
  try {
    const name = checkPlayer(req, res);
    if (!name) return;
    if (!canEditStakes(name)) return res.status(403).json({ error: 'Only the person who places the bets can look these up.' });
    if (!ODDS_API_KEY) return res.status(503).json({ error: 'No odds API key set.' });
    const week = await loadWeek();
    const { win, schedule } = week;
    let { gamesById } = week;
    const saved = store.data.stakes[win.key]?.[String(req.body.id ?? '')];
    if (!saved) return res.status(404).json({ error: 'That bet isn’t on the slip anymore. Refresh and try again.' });
    // FanDuel's main lines move between the scheduled refreshes, and its link
    // adds whatever the main line is now, so check them first (3 credits;
    // skipped if someone checked in the last few minutes).
    if (Date.now() - (store.data.lines[win.key]?.fetchedAt ?? 0) > LINES_FRESH) {
      if (!canSpend(store.data, LINES_COST, creditLimit())) return res.status(429).json({ error: 'Today’s API credit limit is used up, so the lines can’t be checked. Try again tomorrow.' });
      await pullLines(win, schedule);
      gamesById = withLines(win, schedule, store.data.lines[win.key]).gamesById;
    }
    saved.linesCheckedAt = Date.now();
    const wants = saved.legs.filter((l) => {
      const [gameId, market, side] = l.key.split('|');
      const now = lineFor(gamesById.get(gameId), market, side);
      // Player props saved before links were fetched: get that game's props again.
      if (isProp(market)) return now && !now.link && l.altChecked !== 'prop';
      if (market !== 'spread' && market !== 'total') return false;
      return now && now.point !== l.point && l.altLink?.point !== l.point && l.altChecked !== l.point;
    });
    if (!wants.length) {
      await save();
      return res.json({ found: [], missing: [] });
    }
    // One call per game, asking for just the markets its legs need.
    const byGame = new Map();
    for (const l of wants) {
      const [gameId, market] = l.key.split('|');
      const set = byGame.get(gameId) ?? new Set();
      if (isProp(market)) Object.values(PROP_MARKETS).forEach((m) => set.add(m));
      else set.add(market === 'spread' ? 'alternate_spreads' : 'alternate_totals');
      byGame.set(gameId, set);
    }
    const cost = [...byGame.values()].reduce((n, s) => n + s.size, 0);
    if (!canSpend(store.data, cost, creditLimit())) return res.status(429).json({ error: 'Today’s API credit limit is used up. Try again tomorrow.' });
    const ids = await fetchEventIds(ODDS_API_KEY, win); // free
    const found = [];
    const missing = [];
    for (const [gameId, markets] of byGame) {
      const game = gamesById.get(gameId);
      const eventId = game && ids[matchKey(game.away, game.home)];
      const propMarkets = Object.values(PROP_MARKETS).filter((m) => markets.has(m));
      const altMarkets = [...markets].filter((m) => !propMarkets.includes(m));
      let event = null;
      let props = null;
      if (eventId && altMarkets.length) {
        const got = await fetchAltLines(ODDS_API_KEY, BOOKMAKER, eventId, altMarkets);
        spend(store.data, altMarkets.length);
        noteRemaining(got.remaining);
        event = got.event;
      }
      if (eventId && propMarkets.length) {
        // The game's props again, now with links (everyone's view gets them too).
        const got = await fetchEventProps(ODDS_API_KEY, BOOKMAKER, eventId, propMarkets);
        spend(store.data, propMarkets.length);
        noteRemaining(got.remaining);
        props = parseProps(got.event, BOOKMAKER);
        if (props.td.length || props.ptd.length) {
          const week = (store.data.props[win.key] ??= { byGame: {} });
          (week.byGame ??= {})[gameId] = props;
        }
      }
      for (const l of wants.filter((x) => x.gameId === gameId || x.key.startsWith(`${gameId}|`))) {
        const [, market, side] = l.key.split('|');
        if (isProp(market)) {
          const now = props && propLine(props, market, side);
          if (now?.link) found.push(l.label);
          else {
            l.altChecked = 'prop'; // no link for it: don't pay to ask again
            missing.push(l.label);
          }
          continue;
        }
        const alt = event && findAltLine(event, BOOKMAKER, market, side, l.point);
        if (alt) {
          l.altLink = alt;
          found.push(l.label);
        } else {
          l.altChecked = l.point; // FanDuel doesn't have that number: don't pay to ask again
          missing.push(l.label);
        }
      }
    }
    await save();
    res.json({ found, missing });
  } catch (err) {
    next(err);
  }
});

app.post('/api/edit-leg', async (req, res, next) => {
  try {
    const name = checkPlayer(req, res);
    if (!name) return;
    if (!canEditStakes(name)) return res.status(403).json({ error: 'Only the person who places the bets can change a bet’s legs.' });
    const win = weekWindow();
    const saved = store.data.stakes[win.key]?.[String(req.body.id ?? '')];
    if (!saved) return res.status(404).json({ error: 'That bet isn’t on the slip anymore. Refresh and try again.' });
    if (saved.placed) return res.status(409).json({ error: 'It’s marked placed. Undo that first.' });
    const leg = saved.legs.find((l) => l.key === req.body.key);
    if (!leg) return res.status(404).json({ error: 'That leg isn’t on this bet anymore.' });
    const [gameId, market, side] = leg.key.split('|');
    const price = Math.round(Number(req.body.price));
    if (!Number.isFinite(price) || Math.abs(price) < 100 || Math.abs(price) > 100000) {
      return res.status(400).json({ error: 'Enter American odds, like -180 or +150.' });
    }
    let point = leg.point;
    if (market === 'spread' || market === 'total') {
      point = Number(req.body.point);
      if (!Number.isFinite(point) || Math.abs(point) > 100 || Math.round(point * 2) !== point * 2 || (market === 'total' && point <= 0)) {
        return res.status(400).json({ error: market === 'total' ? 'Enter a total like 49.5.' : 'Enter a spread like -2.5 or +3.' });
      }
    }
    const game = store.data.schedule[win.key]?.games?.find((g) => g.id === gameId);
    leg.point = point;
    leg.price = price;
    if (game) leg.label = selectionLabel(game, market, side, point);
    leg.alt = true; // not the book's main line: no "line moved" note, no bet-slip link
    const priced = priceParlay(saved.legs.map((l) => ({ ...l, fairProb: 0.5 })));
    saved.decimal = priced.decimal;
    saved.american = priced.american;
    saved.legsEdited = true;
    await save();
    res.json({ label: leg.label, american: priced.american });
  } catch (err) {
    next(err);
  }
});

app.post('/api/remove-leg', async (req, res, next) => {
  try {
    const name = checkPlayer(req, res);
    if (!name) return;
    if (!canEditStakes(name)) return res.status(403).json({ error: 'Only the person who places the bets can change a bet’s legs.' });
    const saved = store.data.stakes[weekWindow().key]?.[String(req.body.id ?? '')];
    if (!saved) return res.status(404).json({ error: 'That bet isn’t on the slip anymore. Refresh and try again.' });
    if (saved.placed) return res.status(409).json({ error: 'It’s marked placed. Undo that first.' });
    const legs = saved.legs.filter((l) => l.key !== req.body.key);
    if (legs.length === saved.legs.length) return res.status(404).json({ error: 'That leg is already gone.' });
    if (!legs.length) return res.status(409).json({ error: 'That’s its only leg. To drop the bet, use Delete.' });
    const priced = priceParlay(legs.map((l) => ({ ...l, fairProb: 0.5 })));
    saved.legs = legs;
    saved.decimal = priced.decimal;
    saved.american = priced.american;
    saved.legsEdited = true; // still counts as an option on the slip
    if (isSameGame(legs.map((l) => l.key))) saved.sameGame = true;
    else delete saved.sameGame;
    await save();
    res.json({ legs: legs.length, american: priced.american });
  } catch (err) {
    next(err);
  }
});

app.post('/api/delete-parlay', async (req, res, next) => {
  try {
    const name = checkPlayer(req, res);
    if (!name) return;
    const key = requestedWeek(req) ?? weekWindow().key;
    const id = String(req.body.id ?? '');
    const saved = store.data.stakes[key]?.[id];
    if (!saved) return res.status(404).json({ error: 'That parlay is already gone. Refresh to see the latest.' });
    if (saved.placed) return res.status(409).json({ error: `${saved.placed.by} marked this one placed. Undo that on the Bet Slip first if it never got in.` });
    delete store.data.stakes[key][id];
    for (const kind of ['parlays', 'parlayDowns']) delete store.data.reactions?.[key]?.[kind]?.[id];
    await save();
    res.json({ deleted: saved.name });
  } catch (err) {
    next(err);
  }
});

app.post('/api/stake', async (req, res, next) => {
  try {
    const name = checkPlayer(req, res);
    if (!name) return;
    const amount = Math.round(Number(req.body.amount || 0) * 100) / 100;
    if (!Number.isFinite(amount) || amount < 0 || amount > 10000) {
      return res.status(400).json({ error: 'Enter an amount between $0 and $10,000' });
    }
    const { win, gamesById, result } = await currentParlays();
    const weekStakes = (store.data.stakes[win.key] ??= {});
    const id = String(req.body.id ?? '');
    const saved = weekStakes[id];
    const option = result.options.find((o) => o.id === id);
    const before = saved?.stakes?.[name] ?? 0;
    const othersIn = Object.keys(saved?.stakes ?? {}).some((p) => p !== name);
    if (saved?.placed) {
      return res.status(409).json({ error: `${saved.placed.by} already placed this bet, so stakes are locked. They can undo "placed" on the Bet Slip.` });
    }

    if (amount > 0 && saved?.custom) {
      // Custom parlays keep their legs and odds; you can only join before kickoff.
      if (customStarted(saved, gamesById)) {
        return res.status(409).json({ error: 'A game in that parlay already started, so it can’t take new money.' });
      }
      saved.stakes[name] = amount;
    } else if (amount > 0) {
      if (!option) return res.status(409).json({ error: 'That parlay changed. Refresh and try again.' });
      weekStakes[id] = {
        id,
        name: saved?.renamed ? saved.name : option.name,
        ...(saved?.renamed ? { renamed: true } : {}),
        legs: option.legs.map(({ key, gameId, market, label, matchup, point, price, commence }) =>
          ({ key, gameId, market, side: key.split('|')[2], label, matchup, point, price, commence })),
        decimal: option.decimal,
        american: option.american,
        stakes: { ...saved?.stakes, [name]: amount },
      };
    } else if (saved) {
      delete saved.stakes[name];
      if (!Object.keys(saved.stakes).length) delete weekStakes[id];
    }
    await save();
    const now = weekStakes[id];
    if (now && amount > before) {
      const total = Object.values(now.stakes).reduce((a, b) => a + b, 0);
      await notify(othersIn
        ? { type: 'joined', actor: name, name: now.name, id, url: parlayUrl(id, win.key), stakes: now.stakes, amount, total }
        : { type: 'posted', actor: name, name: now.name, id, url: parlayUrl(id, win.key), stakes: now.stakes, amount,
          summary: `${now.legs.length}-leg suggested parlay at ${fmtAmerican(now.american)}` });
    }
    res.json({ id, stakes: stakesFor(win, id) });
  } catch (err) {
    next(err);
  }
});

// Everything the person placing bets needs: each parlay with money on it,
// who's in for how much, and whether any line has moved since.
// Every parlay with money on it this week, graded against final scores:
// each leg's result, the parlay's status, and what it pays back.
// How FanDuel's real payouts on placed same-game parlays compared with the
// estimate, across every week: nudges future same-game estimates.
function sgpAdjust() {
  const history = [];
  for (const week of Object.values(store.data.stakes)) {
    for (const p of Object.values(week)) {
      const keys = p.legs.map((l) => l.key);
      const total = Object.values(p.stakes ?? {}).reduce((a, b) => a + b, 0);
      if (p.placed?.payout && total > 0 && isSameGameKeys(keys)) history.push({ decimal: p.decimal, keys, actual: p.placed.payout / total });
    }
  }
  return learnAdjust(history);
}

// A saved parlay's estimated payout multiplier: FanDuel's real one once it's
// entered, else the multiplied odds, cut for legs from the same game.
function estimatedDecimal(p, total, adjust) {
  if (p.placed?.payout && total > 0) return p.placed.payout / total;
  return sgpDecimal(p.decimal, p.legs.map((l) => l.key), adjust);
}

function gradedParlays(win, gamesById, optionIds) {
  const results = store.data.results[win.key] ?? {};
  const adjust = sgpAdjust();
  return Object.values(store.data.stakes[win.key] ?? {})
    .map((p) => {
      const stakes = stakesFor(win, p.id);
      const total = Object.values(stakes).reduce((a, b) => a + b, 0);
      const legs = p.legs.map((l) => ({
        ...l,
        current: lineFor(gamesById.get(l.gameId), l.market, l.side),
        grade: gradeLeg(l, results[l.gameId]),
      }));
      const decimal = actualDecimal(p, total);
      const { status, returned } = gradeParlay(legs, total, decimal / p.decimal);
      const stillOption = p.custom || p.legsEdited || optionIds.has(p.id);
      // Same-game: the multiplied odds are only an upper limit ("up to").
      const sameGame = isSameGameKeys(p.legs.map((l) => l.key));
      const estDecimal = estimatedDecimal(p, total, adjust);
      return {
        ...p, stakes, total, sameGame, estDecimal, upTo: total * p.decimal,
        estimate: total * sgpDecimal(p.decimal, p.legs.map((l) => l.key), adjust),
        decimal, payout: total * estDecimal, stillOption, legs, status, returned,
      };
    })
    .filter((p) => p.total > 0);
}

// Balances: the admins (BANK_ADMINS, the banker always) see everyone's and
// record Venmos; everyone else sees only their own.
app.get('/api/bank', async (req, res, next) => {
  try {
    const me = req.player ?? (players.includes(req.query.me) ? req.query.me : null);
    const admin = bankAdmins.includes(me);
    const now = await bankNow();
    const mineOnly = (obj = {}) => (admin ? obj : Object.fromEntries(Object.entries(obj).filter(([who]) => who === me)));
    res.json({
      on: now.on, startAt: now.data.startAt ?? null, banker, lines: BANK_LINES,
      canEdit: admin, me,
      members: (now.members ?? []).filter((m) => admin || m.name === me),
      holding: admin ? now.holding ?? 0 : 0, inPlay: admin ? now.inPlay ?? 0 : 0,
      venmo: admin ? now.data.venmo ?? {} : {},
      requests: mineOnly(now.data.requests), kept: mineOnly(now.data.kept),
    });
  } catch (err) {
    next(err);
  }
});
const bankerOnly = (req, res) => {
  const name = checkPlayer(req, res);
  if (!name) return null;
  if (!bankAdmins.includes(name)) {
    res.status(403).json({ error: `Only ${bankAdmins.join(' and ')} can change balances.` });
    return null;
  }
  return name;
};
app.post('/api/bank/start', async (req, res, next) => {
  try {
    if (!bankerOnly(req, res)) return;
    const data = await loadBank();
    data.startAt ??= Date.now();
    await bankStore.save();
    res.json({ startAt: data.startAt });
  } catch (err) {
    next(err);
  }
});
// Record a Venmo: a deposit (member → banker) or a cash-out (banker → member).
app.post('/api/bank/entry', async (req, res, next) => {
  try {
    if (!bankerOnly(req, res)) return;
    const { who, kind } = req.body;
    const amount = Math.round(Number(req.body.amount) * 100) / 100;
    if (!bankMembers.includes(who)) return res.status(400).json({ error: 'Pick who it’s for.' });
    if (!['deposit', 'cashout'].includes(kind)) return res.status(400).json({ error: 'Deposit or cash-out?' });
    if (!(amount > 0 && amount <= 10000)) return res.status(400).json({ error: 'Enter an amount.' });
    const data = await loadBank();
    if (!data.startAt) return res.status(409).json({ error: 'Start balances first.' });
    data.entries.push({ id: randomUUID(), who, kind, amount, at: Date.now(), note: String(req.body.note ?? '').slice(0, 80) });
    if (kind === 'cashout') delete data.requests[who];
    await bankStore.save();
    if (kind === 'cashout') {
      await notify({ type: 'bank', to: [who], id: `paid:${who}`, url: '/?tab=slip&bank=1',
        title: `${banker} paid you ${bankMoney(amount)}`, body: 'It’s on its way in Venmo and off your balance in the app.' });
    }
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});
// A member over the cash-out line asks for it (everything over $100), or
// chooses to keep it in. The banker gets told about a request.
app.post('/api/bank/cashout', async (req, res, next) => {
  try {
    const name = checkPlayer(req, res);
    if (!name) return;
    if (!bankMembers.includes(name)) return res.status(403).json({ error: 'Only Asher and Matt cash out.' });
    const now = await bankNow();
    const mine = now.members?.find((m) => m.name === name);
    if (!mine || mine.status !== 'high') return res.status(409).json({ error: `Cash-outs open at ${bankMoney(BANK_LINES.high)}.` });
    if (req.body.keep) {
      now.data.kept[name] = Date.now();
      delete now.data.requests[name];
      await bankStore.save();
      return res.json({ kept: true });
    }
    now.data.requests[name] = { amount: mine.cashOut, at: Date.now() };
    delete now.data.kept[name];
    await bankStore.save();
    await notify({ type: 'bank', to: [banker], id: `ask:${name}`, url: '/?tab=slip&bank=1',
      title: `${name} wants to cash out ${bankMoney(mine.cashOut)}`,
      body: `Venmo ${name} ${bankMoney(mine.cashOut)}, then tap Mark paid on the Bet Slip.` });
    res.json({ requested: mine.cashOut });
  } catch (err) {
    next(err);
  }
});

// Undo a mistaken entry.
app.post('/api/bank/delete', async (req, res, next) => {
  try {
    if (!bankerOnly(req, res)) return;
    const data = await loadBank();
    const before = data.entries.length;
    data.entries = data.entries.filter((e) => e.id !== req.body.id);
    if (data.entries.length === before) return res.status(404).json({ error: 'That entry is already gone.' });
    await bankStore.save();
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});
// Each member's Venmo username, for the Request / Pay buttons.
app.post('/api/bank/venmo', async (req, res, next) => {
  try {
    if (!bankerOnly(req, res)) return;
    const { who } = req.body;
    if (!bankMembers.includes(who)) return res.status(400).json({ error: 'Pick who it’s for.' });
    const handle = String(req.body.handle ?? '').trim().replace(/^@/, '');
    if (handle && !/^[A-Za-z0-9_-]{2,40}$/.test(handle)) return res.status(400).json({ error: 'That doesn’t look like a Venmo username.' });
    const data = await loadBank();
    data.venmo = { ...data.venmo, [who]: handle || undefined };
    await bankStore.save();
    res.json({ venmo: data.venmo });
  } catch (err) {
    next(err);
  }
});

app.get('/api/slip', async (req, res, next) => {
  try {
    await refreshResults();
    const { win, gamesById, result } = await currentParlays(requestedWeek(req));
    const totals = {};
    const parlays = gradedParlays(win, gamesById, new Set(result.options.map((o) => o.id)));
    for (const p of parlays) for (const [who, amt] of Object.entries(p.stakes)) totals[who] = (totals[who] ?? 0) + amt;
    parlays
      // Still to place first, then placed; bigger bets first within each.
      .sort((a, b) => !!a.placed - !!b.placed || b.total - a.total);
    const bank = await loadBank().catch(() => ({}));
    res.json({ book: ODDS_API_KEY ? bookName : null, parlays, totals, bankStart: bank.startAt ?? null, banker });
  } catch (err) {
    next(err);
  }
});

// Live scores for games under way, from ESPN's free scoreboard. Each server
// keeps the answer ~30 seconds, so several open phones don't each go to ESPN.
// A game ESPN calls final is saved as a result right away, so bets grade the
// moment it ends instead of ~3 hours after kickoff.
const LIVE_TTL = 30e3;
const LIVE_FOR = 8 * 3600e3; // stop looking ~8 hours after kickoff
const liveCache = {}; // { league: { at, week, ids, games } }
async function liveScores(win, games) {
  const now = Date.now();
  const results = (store.data.results[win.key] ??= {});
  const active = games.filter((g) => hasStarted(g, now) && !results[g.id] && now - new Date(g.commence).getTime() < LIVE_FOR);
  if (!active.length) return {};
  const ids = active.map((g) => g.id).join(',');
  const cached = liveCache[sport().id];
  if (cached?.week === win.key && cached.ids === ids && now - cached.at < LIVE_TTL) return cached.games;
  const board = await fetchEspnLive(win.key, active);
  liveCache[sport().id] = { at: now, week: win.key, ids, games: board };
  const done = active.filter((g) => board[g.id]?.completed);
  for (const g of done) results[g.id] = { homeScore: board[g.id].homeScore, awayScore: board[g.id].awayScore, espnId: board[g.id].espnId };
  if (done.length) await save();
  return board;
}

// Scores for this week's games that have started: { games: { gameId: { state,
// homeScore, awayScore, detail } } }. The page asks every minute while games
// are on.
app.get('/api/live', async (req, res, next) => {
  try {
    const win = weekWindow();
    const sched = store.data.schedule[win.key];
    if (!sched || sched.demo) return res.json({ games: {} });
    let board = {};
    try {
      board = await liveScores(win, sched.games);
    } catch (err) {
      console.error(`ESPN live scores failed: ${describe(err)}`);
    }
    const results = store.data.results[win.key] ?? {};
    const games = {};
    for (const g of sched.games) {
      const b = board[g.id];
      const r = results[g.id];
      if (r) games[g.id] = { state: 'post', homeScore: r.homeScore, awayScore: r.awayScore, detail: b?.detail || 'Final' };
      else if (b && b.state !== 'pre') games[g.id] = { state: b.state, homeScore: b.homeScore, awayScore: b.awayScore, detail: b.detail };
    }
    res.json({ games });
  } catch (err) {
    next(err);
  }
});

// Look up final scores for games people bet on that should be over by now.
// ESPN is free; The Odds API (2 credits) is the backup.
async function refreshResults() {
  const weeks = new Set([...Object.keys(store.data.picks), ...Object.keys(store.data.stakes)]);
  let changed = false;
  for (const week of weeks) {
    const games = store.data.schedule[week]?.games ?? [];
    const results = (store.data.results[week] ??= {});
    const bet = new Set();
    for (const picks of Object.values(store.data.picks[week] ?? {})) for (const p of picks) bet.add(p.key.split('|')[0]);
    for (const p of Object.values(store.data.stakes[week] ?? {})) for (const l of p.legs) bet.add(l.gameId);
    // Games with a prop bet also need the players' stats once they're final.
    const propGames = new Set();
    for (const picks of Object.values(store.data.picks[week] ?? {})) for (const p of picks) if (isProp(p.key.split('|')[1])) propGames.add(p.key.split('|')[0]);
    for (const p of Object.values(store.data.stakes[week] ?? {})) for (const l of p.legs) if (isProp(l.key.split('|')[1])) propGames.add(l.gameId);
    const needsStats = () => games.filter((g) => propGames.has(g.id) && results[g.id] && !results[g.id].players);
    const due = games.filter((g) => bet.has(g.id) && !results[g.id] && Date.now() > new Date(g.commence).getTime() + GAME_LENGTH);
    if ((!due.length && !needsStats().length) || Date.now() - (store.data.scoresCheckedAt[week] ?? 0) < SCORES_RECHECK) continue;

    store.data.scoresCheckedAt[week] = Date.now();
    changed = true;
    let found = {};
    try {
      found = await fetchEspnScores(week, due);
    } catch (err) {
      console.error(`ESPN scores failed: ${describe(err)}`);
      const recent = due.some((g) => Date.now() - new Date(g.commence).getTime() < 3 * 24 * 3600e3);
      if (ODDS_API_KEY && recent && canSpend(store.data, SCORES_COST, creditLimit())) {
        try {
          found = await fetchOddsApiScores(ODDS_API_KEY, week);
          spend(store.data, SCORES_COST);
        } catch (err2) {
          console.error(`The Odds API scores failed: ${describe(err2)}`);
        }
      }
    }
    for (const g of due) if (found[g.id]) results[g.id] = found[g.id];

    // Player stats for prop bets, from ESPN's box score (free).
    const stats = needsStats();
    if (stats.length) {
      try {
        // Scores from the backup source don't carry ESPN's game ID.
        if (stats.some((g) => !results[g.id].espnId)) {
          const espn = await fetchEspnScores(week, stats);
          for (const g of stats) results[g.id].espnId ??= espn[g.id]?.espnId ?? null;
        }
        await Promise.all(stats.filter((g) => results[g.id].espnId).map(async (g) => {
          const players = await fetchEspnPlayerStats(results[g.id].espnId);
          if (players) results[g.id].players = players;
        }));
      } catch (err) {
        console.error(`ESPN box scores failed: ${describe(err)}`);
      }
    }
  }
  if (changed) await save();
}

app.get('/api/stats', async (req, res, next) => {
  try {
    await refreshResults();
    // ?week=YYYY-MM-DD (any week, this one included) narrows stats to that week.
    const key = String(req.query.week ?? '');
    res.json(computeStats(store.data, players, /^\d{4}-\d{2}-\d{2}$/.test(key) ? { week: key } : {}));
  } catch (err) {
    next(err);
  }
});

// Analysis tab: win chances, alternatives, and a look back for one week.
app.get('/api/analysis', async (req, res, next) => {
  try {
    await refreshResults();
    const past = requestedWeek(req);
    const { win, games, gamesById, result } = await currentParlays(past);
    const now = new Date();
    const withStarted = games.map((g) => ({ ...g, started: hasStarted(g, now) }));
    const me = req.player ?? (players.includes(req.query.me) ? req.query.me : null);
    // Your picks to rate: what you're editing (or selecting) if anything,
    // else what you submitted. Bets you'd submitted keep the line you got.
    const submittedPicks = (me && submitted(win)[me]) ?? [];
    const draft = !past && me ? store.data.drafts[win.key]?.[me] : null;
    const myPicks = draft
      ? draft.map((key) => submittedPicks.find((p) => p.key === key) ?? { key, ...pickable(key, gamesById, now) })
      : submittedPicks;
    res.json({
      label: weekLabel(win),
      book: ODDS_API_KEY ? bookName : null,
      ...analyzeWeek({
        games: withStarted,
        picks: submitted(win),
        myPicks,
        parlays: gradedParlays(win, gamesById, new Set(result.options.map((o) => o.id))),
        stats: {
          week: computeStats(store.data, players, { week: win.key }),
          season: computeStats(store.data, players),
        },
      }),
    });
  } catch (err) {
    next(err);
  }
});

// Research tab: every team's season from ESPN's scoreboard (free). Finished
// weeks are kept for good; weeks with games still to play are re-checked
// (every 15 minutes while games are on, else every 6 hours).
async function loadResearch(team = null, now = new Date()) {
  const season = seasonYear(now);
  if (store.data.research?.season !== season) store.data.research = { season, weeks: {} };
  const r = store.data.research;
  const stale = [];
  for (let n = 1; n <= regularSeasonWeeks(); n++) {
    const w = r.weeks[n];
    // Weeks saved before game IDs were kept get fetched once more.
    if (w?.final && w.games.every((g) => g.espnId)) continue;
    const live = w?.games.some((g) => !g.final && new Date(g.date) <= now);
    if (!w || now - w.fetchedAt > (live ? 15 * 60e3 : 6 * 3600e3)) stale.push(n);
  }
  if (stale.length) {
    const fetched = await Promise.allSettled(stale.map((n) => fetchSeasonWeek(season, n)));
    let ok = 0;
    fetched.forEach((res, i) => {
      if (res.status === 'rejected') return console.error(`ESPN week ${stale[i]} failed: ${describe(res.reason)}`);
      const games = mergeWeek(r.weeks[stale[i]]?.games, parseSeasonWeek(res.value, stale[i]));
      r.weeks[stale[i]] = { games, fetchedAt: Date.now(), final: games.length > 0 && games.every((g) => g.final) };
      ok++;
    });
    if (ok) await save();
  }
  const games = Object.values(r.weeks).flatMap((w) => w.games);
  await loadBoxScores(r, games);
  if (sport().injuries) await loadInjuries(r, games, now);

  // Finished games with no line: look up the closing line on ESPN's game
  // page and keep it for good. The team you're viewing goes first; up to
  // LINE_LOOKUPS a visit so the whole league fills in over a few visits.
  const LINE_LOOKUPS = 24;
  // Bump to look again at games already checked (e.g. after a parsing fix).
  const LINE_LOOKUP_VERSION = 1;
  const needs = games.filter((g) => g.final && g.espnId && g.homeLine == null && g.lineChecked !== LINE_LOOKUP_VERSION);
  const mine = (g) => g.home.name === team || g.away.name === team;
  const todo = [...needs.filter(mine), ...needs.filter((g) => !mine(g))].slice(0, LINE_LOOKUPS);
  if (todo.length) {
    for (let i = 0; i < todo.length; i += 6) {
      await Promise.all(todo.slice(i, i + 6).map(async (g) => {
        try {
          const found = await fetchGameLine(g);
          if (found) {
            g.homeLine = found.homeLine;
            g.total ??= found.total;
          }
          g.lineChecked = LINE_LOOKUP_VERSION; // looked, found or not: don't ask again
        } catch (err) {
          console.error(`ESPN line for game ${g.espnId} failed: ${describe(err)}`); // try again next visit
        }
      }));
    }
    await save();
  }
  return games;
}

// Team-level box score (yards, sacks, turnovers, downs, red zone,
// possession, penalties) for every finished game, fetched once and kept
// forever since a final box score doesn't change. At most BOX_SCORES a
// visit (a college season is hundreds of games), newest first.
const BOX_SCORES = 60;
async function loadBoxScores(r, games) {
  r.boxscores ??= {};
  const missing = games.filter((g) => g.final && g.espnId != null && !r.boxscores[g.espnId])
    .sort((a, b) => b.date.localeCompare(a.date)).slice(0, BOX_SCORES);
  if (!missing.length) return;
  const fetched = await Promise.allSettled(missing.map((g) => fetchGameTeamStats(g.espnId)));
  let ok = 0;
  fetched.forEach((res, i) => {
    if (res.status === 'rejected') return console.error(`ESPN box score ${missing[i].espnId} failed: ${describe(res.reason)}`);
    if (res.value) { r.boxscores[missing[i].espnId] = res.value; ok++; }
  });
  if (ok) await save();
}

// Every team's current injury report (yards/sacks-style free ESPN data):
// each player's tag (Questionable/Doubtful/Out/Injured Reserve/Suspension),
// roster position, and depth-chart standing. Refreshed every 6 hours; team
// ids come from the scoreboard games already fetched above.
async function loadInjuries(r, games, now) {
  r.injuries ??= { fetchedAt: 0, teams: {}, history: {} };
  if (now - r.injuries.fetchedAt < 6 * 3600e3) return;
  const teamIds = new Map();
  for (const g of games) {
    if (g.home.id != null) teamIds.set(g.home.abbr, { id: g.home.id, name: g.home.name });
    if (g.away.id != null) teamIds.set(g.away.abbr, { id: g.away.id, name: g.away.name });
  }
  const currentWeek = weekOf(now);
  const entries = [...teamIds.entries()];
  const fetched = await Promise.allSettled(entries.map(async ([, t]) => {
    const docs = await Promise.all([fetchTeamRoster(t.id), fetchTeamDepthChart(t.id)]);
    // ESPN's tags can lag the final injury report; that report wins.
    await officialTags(t.name, docs, now);
    return docs;
  }));
  const teams = { ...r.injuries.teams };
  let ok = 0;
  fetched.forEach((res, i) => {
    const [abbr] = entries[i];
    if (res.status === 'rejected') return console.error(`ESPN injuries for ${abbr} failed: ${describe(res.reason)}`);
    const [roster, depthChart] = res.value;
    teams[abbr] = teamInjuries(roster, depthChart, r.injuries.history, currentWeek);
    ok++;
  });
  const seen = new Set(Object.values(teams).flat().map((p) => p.id));
  dropStaleHistory(r.injuries.history, seen);
  r.injuries.teams = teams;
  r.injuries.fetchedAt = now.getTime();
  if (ok) await save();
}

// For games ESPN has no line for: the FanDuel line this app saved (the last
// one before kickoff), if anyone opened the site that week.
function savedLine(game) {
  const lines = store.data.lines[weekWindow(new Date(game.date)).key]?.byMatchup?.[matchKey(game.away.name, game.home.name)];
  if (!lines) return null;
  return { homeLine: lines.spread?.home?.point ?? null, total: lines.total?.over?.point ?? null };
}

// Game-day weather for every game this week that hasn't kicked off, for the
// game cards: { [gameId]: weather }. NFL only (we only know NFL stadiums).
// A game whose forecast fails is just left out.
app.get('/api/weather', async (req, res, next) => {
  try {
    if (sport().id !== 'nfl') return res.json({});
    const { games } = await loadWeek({ key: requestedWeek(req) });
    const out = {};
    await Promise.all(games.filter((g) => !hasStarted(g)).map(async (g) => {
      const w = await gameWeather(g).catch((err) => (console.error(`Weather failed: ${err.message}`), null));
      if (w) out[g.id] = w;
    }));
    res.json(out);
  } catch (err) {
    next(err);
  }
});

// Heat map (beta): both teams' offense and defense for one game, from ESPN's
// current depth charts. NFL only for now.
app.get('/api/heatmap', async (req, res, next) => {
  try {
    if (sport().id !== 'nfl') return res.status(400).json({ error: 'The heat map is NFL only for now.' });
    const { gamesById } = await loadWeek({ key: requestedWeek(req) });
    const game = gamesById.get(String(req.query.game ?? ''));
    if (!game) return res.status(404).json({ error: 'That game isn’t on this week’s schedule.' });
    // Weather is extra: the heat map still shows without it.
    const [away, home, weather] = await Promise.all([teamHeatmap(game.away), teamHeatmap(game.home),
      gameWeather(game).catch((err) => (console.error(`Weather failed: ${err.message}`), null))]);
    if (!away || !home) return res.status(503).json({ error: 'Couldn’t get depth charts from ESPN. Try again in a few minutes.' });
    res.json({ away, home, weather });
  } catch (err) {
    next(err);
  }
});

// Players view (Stats/Data tab), NFL only: everyone on a team who's made a
// stat sheet this season, with season totals, his last 3 games, and career
// totals (past seasons from src/career-data.js plus this one).
const careerById = Object.fromEntries(Object.entries(CAREER).map(([id, v]) => [id, {
  seasons: [v[0], v[1]], n: v[2], games: v[3], stats: Object.fromEntries(CAREER_FILE_KEYS.map((k, i) => [k, v[4 + i]])),
}]));
app.get('/api/players', async (req, res, next) => {
  try {
    if (sport().id !== 'nfl') return res.status(400).json({ error: 'Player stats are NFL only for now.' });
    const code = teamCode(String(req.query.team ?? ''));
    if (!code) return res.status(404).json({ error: 'Unknown team.' });
    const now = new Date();
    // Snap counts are extra: they only fill in games a player played without a stat.
    const [games, snaps] = await Promise.all([seasonFile('games', now),
      seasonSnaps(now).catch((err) => (console.error(`Snap counts failed: ${err.message}`), null))]);
    const season = now.getMonth() >= 8 ? now.getFullYear() : now.getFullYear() - 1;
    const through = games.reduce((m, g) => Math.max(m, g.week), 0);
    // This week's FanDuel props for the team's game, by player id, for hit
    // rates: { td: price, ptd: { point, over, under } }. Only what's already
    // been pulled for the Picks tab, so this costs no credits.
    const win = weekWindow();
    const game = (store.data.schedule[win.key]?.games ?? []).find((g) => teamCode(g.home) === code || teamCode(g.away) === code);
    const gameProps = game ? store.data.props[win.key]?.byGame?.[game.id] : null;
    const players = teamPlayers(games, code, { career: careerById, snaps, season });
    const props = {};
    if (gameProps) {
      for (const p of players) {
        const key = normName(p.name);
        const td = gameProps.td?.find((x) => normName(x.player) === key);
        const ptd = gameProps.ptd?.find((x) => normName(x.player) === key);
        if (td || ptd) props[p.id] = { ...(td ? { td: td.price } : {}), ...(ptd ? { ptd: { point: ptd.point, over: ptd.over, under: ptd.under } } : {}) };
      }
    }
    const opp = game ? (teamCode(game.home) === code ? game.away : game.home) : null;
    res.json({ season, through, careerFrom: 1999, careerThrough: CAREER_THROUGH, careerKeys: CAREER_KEYS,
      book: ODDS_API_KEY ? bookName : null, props, propsGame: game ? { opp, home: teamCode(game.home) === code, commence: game.commence, updated: store.data.props[win.key]?.fetchedAt ?? null } : null,
      defs: Object.fromEntries(Object.entries(STAT_DEFS).map(([k, d]) => [k, { label: d.label, rate: !!d.rate, max: !!d.max, bad: !!d.bad }])), shown: SHOWN,
      players });
  } catch (err) {
    next(err);
  }
});

app.get('/api/research', async (req, res, next) => {
  try {
    const games = await loadResearch(typeof req.query.team === 'string' ? req.query.team : null);
    if (!games.length) return res.status(503).json({ error: 'Couldn’t reach ESPN for team stats. Try again in a few minutes.' });
    const teams = buildTeams(games, savedLine, store.data.research.boxscores);
    const injuries = store.data.research.injuries?.teams ?? {};
    // NFL only: how each team plays and who calls it (src/scheme-data.js).
    const nfl = sport().id === 'nfl';
    for (const t of teams) {
      t.injuries = injuries[t.abbr] ?? [];
      if (nfl) t.scheme = schemes[teamCode(t.name)] ?? null;
    }
    res.json({ season: store.data.research.season, teams, book: ODDS_API_KEY ? bookName : null, injuries: sport().injuries,
      schemeSeasons: nfl ? schemeSeasons : null });
  } catch (err) {
    next(err);
  }
});

// Clear your picks for the week: submitted ones and unsubmitted selections.
// Picks on games that already started stay, since those bets are live.
app.delete('/api/picks', async (req, res, next) => {
  try {
    const name = checkPlayer(req, res);
    if (!name) return;
    const { win, gamesById } = await loadWeek();
    const now = new Date();
    const weekPicks = store.data.picks[win.key] ?? {};
    const kept = (weekPicks[name] ?? []).filter((p) => {
      const game = gamesById.get(p.key.split('|')[0]);
      return game && hasStarted(game, now);
    });
    if (kept.length) weekPicks[name] = kept;
    else delete weekPicks[name];
    if (store.data.drafts[win.key]) delete store.data.drafts[win.key][name];
    if (store.data.draftLocks[win.key]) delete store.data.draftLocks[win.key][name];
    await save();
    res.json({ picks: submitted(win), kept: kept.length });
  } catch (err) {
    next(err);
  }
});

app.use((err, req, res, _next) => {
  console.error(err);
  res.status(500).json({ error: err.message });
});

export const config = { players, bookName, hasOddsKey: !!ODDS_API_KEY };
export default app;
