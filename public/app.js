import { sgpDecimal } from './sgp.js';
import { legStatus } from './margin.js';
import { hitRate, impliedProb, defaultLine } from './hitrate.js';

const $ = (sel) => document.querySelector(sel);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const fmtOdds = (a) => (a > 0 ? `+${a}` : `${a}`);
const fmtPoint = (p) => (p > 0 ? `+${p}` : `${p}`);
const pct = (p) => `${(p * 100).toFixed(p < 0.1 ? 1 : 0)}%`;
const money = (n) => `$${n.toFixed(2)}`;

const storage = {
  get: (k) => { try { return localStorage.getItem(k); } catch { return null; } },
  set: (k, v) => { try { localStorage.setItem(k, v); } catch {} },
  del: (k) => { try { localStorage.removeItem(k); } catch {} },
};

let me = storage.get('parlay.name');
// Which league the site is showing: 'nfl' or 'cfb' (college, Power 5).
// Each has its own weeks, picks, parlays, and stats.
let league = storage.get('parlay.sport') === 'cfb' ? 'cfb' : 'nfl';
{
  const linkedSport = new URLSearchParams(location.search).get('sport');
  if (linkedSport === 'cfb' || linkedSport === 'nfl') league = linkedSport;
}
let week = null;
// The week on screen: null for this week, else a past week's key (YYYY-MM-DD).
let viewKey = null;

// A shared parlay link: /?parlay=<id>&week=<YYYY-MM-DD>&sport=<nfl|cfb>.
// Opening one (after logging in, if needed) jumps to that parlay.
let linked = null;
{
  const q = new URLSearchParams(location.search);
  if (q.get('parlay')) {
    linked = { id: q.get('parlay'), week: q.get('week'), sport: q.get('sport') };
    if (/^\d{4}-\d{2}-\d{2}$/.test(linked.week ?? '')) viewKey = linked.week;
  }
}
const isPast = () => !!week?.past;
// Adds the viewed week to an API path (nothing for this week).
const withWeek = (path) => (viewKey ? `${path}${path.includes('?') ? '&' : '?'}week=${viewKey}` : path);
let statsScope = 'week'; // Stats tab: 'week' (the one picked up top) or 'season'
let tab = new URLSearchParams(location.search).get('parlay') ? 'parlays'
  : new URLSearchParams(location.search).get('tab') === 'slip' ? 'slip' : 'picks';
// Payout calculator: a scratch parlay that's never saved or shared.
let calc = false;
const calcKeys = new Set();
// Copy & edit: the parlay the builder started from ({ id, name }), if any.
let calcFrom = null;
// Likes on parlays and dislikes on legs this week (from /api/parlays).
let reactions = { parlays: {}, parlayDowns: {}, legs: {} };
let calcStake = 10;


async function api(path, opts = {}) {
  const sentFor = league;
  const res = await fetch(path, {
    ...opts,
    headers: { 'content-type': 'application/json', 'x-group-code': storage.get('parlay.code') ?? '', 'x-sport': league },
    body: opts.body && JSON.stringify(opts.body),
  });
  const data = await res.json().catch(() => ({}));
  // Switched leagues while this was loading: drop it, so the other league's
  // data never lands on screen (the switch already loaded the new league).
  if (sentFor !== league) return new Promise(() => {});
  if (res.status === 401 && data.login && !path.startsWith('/api/login')) {
    showLogin();
    throw new Error('Please log in.');
  }
  if (res.status === 401 && !data.login) {
    $('#code-row').hidden = false;
    showJoin();
  }
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

function notice(msg) {
  $('#notice').hidden = !msg;
  $('#notice').textContent = msg ?? '';
}

// ---- Notifications ---------------------------------------------------------
// Push notifications for new bets, people joining yours, placed bets, and
// payouts. On iPhone they work in the Home Screen app (iOS 16.4+), and only
// after a tap on "Turn on" there.

const pushSupported = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
const isStandalone = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
const isIOS = () => /iPhone|iPad|iPod/.test(navigator.userAgent);
if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});

// Opening the app counts as seeing what's new: clear the red number on the
// icon and the waiting notifications behind it.
async function clearBadge() {
  try {
    await navigator.clearAppBadge?.();
    const reg = await navigator.serviceWorker?.getRegistration();
    (await reg?.getNotifications?.())?.forEach((n) => n.close());
  } catch {
    // Not supported here: nothing to clear.
  }
}
clearBadge();
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') clearBadge();
});

const bellHtml = () => {
  const unread = week?.unread ?? 0;
  const label = unread ? `Notifications, ${unread} new` : 'Notifications';
  return `<button type="button" class="bell" id="push-open" aria-label="${label}" title="${label}">
  <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9"/><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0"/></svg>${unread ? `<span class="bell-count">${unread > 9 ? '9+' : unread}</span>` : ''}</button>`;
};

// "5m ago", "3h ago", "Tue" for older ones.
function timeAgo(ms) {
  const mins = Math.round((Date.now() - ms) / 60e3);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  if (mins < 24 * 60) return `${Math.round(mins / 60)}h ago`;
  if (mins < 6 * 24 * 60) return new Date(ms).toLocaleDateString(undefined, { weekday: 'short' });
  return new Date(ms).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

// The recent list in the bell's panel. New ones (since you last looked) stand out.
const INBOX_SHOWN = 20;
const INBOX_EMPTY = '<p class="small muted inbox-empty">No notifications yet. New bets, people joining yours, placed bets and payouts show up here.</p>';
function inboxHtml(items, seenAt) {
  if (!items.length) return INBOX_EMPTY;
  return `<ul class="inbox">${items.slice(0, INBOX_SHOWN).map((n) => `
    <li><a class="inbox-item${n.at > seenAt ? ' unread' : ''}" href="${esc(n.url || '/')}">
      <span class="inbox-top"><b>${esc(n.title)}</b><span class="muted">${timeAgo(n.at)}</span></span>
      <span class="small muted">${esc(n.body)}</span>
    </a><button type="button" class="inbox-x" data-clear="${n.at}" aria-label="Clear this notification" title="Clear">×</button></li>`).join('')}</ul>`;
}

// Clear one notification (by its time) or all of them.
async function clearInbox(at) {
  const body = at ? { name: me, at } : { name: me, all: true };
  try {
    await api('/api/inbox/clear', { method: 'POST', body });
  } catch (err) {
    return notice(err.message);
  }
  pushInfo.inbox = at ? pushInfo.inbox.filter((n) => n.at !== at) : [];
  if (at) $(`#push-panel [data-clear="${at}"]`)?.closest('li')?.remove();
  if (!pushInfo.inbox.length) {
    $('#push-panel .inbox')?.replaceWith(Object.assign(document.createElement('div'), { innerHTML: INBOX_EMPTY }).firstChild);
    $('#inbox-clear-all')?.remove();
  }
}
let pushSettingsOpen = null; // remembers if Settings was opened or closed

// The server's public key, as the bytes PushManager wants.
function keyBytes(base64url) {
  const b64 = (base64url + '='.repeat((4 - (base64url.length % 4)) % 4)).replace(/-/g, '+').replace(/_/g, '/');
  return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
}

let pushInfo = null;
async function renderPushPanel() {
  const panel = $('#push-panel');
  panel.hidden = false;
  panel.innerHTML = '<p class="muted small">Loading…</p>';
  pushInfo = await api(`/api/push?me=${encodeURIComponent(me ?? '')}`).catch((err) => (notice(err.message), null));
  if (!pushInfo) return (panel.hidden = true);
  let body;
  if (!pushInfo.enabled) {
    body = '<p class="small muted">Notifications aren’t set up on the server yet.</p>';
  } else if (!pushSupported()) {
    body = isIOS() && !isStandalone()
      ? `<p class="small">On iPhone, notifications work in the Home Screen app:</p>
         <ol class="small push-steps"><li>In Safari, tap <b>Share</b>, then <b>Add to Home Screen</b>.</li>
         <li>Open <b>Parlays</b> from your Home Screen and log in.</li><li>Tap the bell there and turn them on.</li></ol>`
      : '<p class="small muted">This browser can’t show notifications.</p>';
  } else if (Notification.permission === 'denied') {
    body = '<p class="small">Notifications are blocked for this app. On iPhone: <b>Settings → Notifications → Parlays → Allow Notifications</b>, then come back here.</p>';
  } else {
    const reg = await navigator.serviceWorker.ready;
    const sub = await reg.pushManager.getSubscription();
    const on = !!sub && pushInfo.endpoints.includes(sub.endpoint);
    body = on
      ? `<p class="small muted">On for this ${isIOS() ? 'iPhone' : 'device'}. Let me know about:</p>
         <div class="push-prefs">${Object.entries(pushInfo.events).map(([k, label]) => `<label><input type="checkbox" data-pref="${k}" ${pushInfo.prefs[k] ? 'checked' : ''}> ${esc(label)}</label>`).join('')}</div>
         <div class="push-actions"><button type="button" id="push-test">Send a test</button><button type="button" class="link small danger" id="push-off">Turn off on this device</button></div>`
      : `<p class="small">Get a notification when someone posts a bet, joins one you’re in, places it, or pays you out. Tapping one opens that bet.</p>
         <button type="button" class="primary" id="push-on">Turn on notifications</button>`;
  }
  // Settings start open until phone notifications are on, then tuck away.
  const open = pushSettingsOpen ?? !body.includes('data-pref');
  panel.innerHTML = `<div class="push-head"><b>Notifications</b><span class="push-head-actions">${pushInfo.inbox?.length ? '<button type="button" class="link small" id="inbox-clear-all">Clear all</button>' : ''}<button type="button" class="link small" id="push-close">Close</button></span></div>
    ${inboxHtml(pushInfo.inbox ?? [], pushInfo.seenAt ?? 0)}
    <details class="push-settings"${open ? ' open' : ''}><summary>Settings</summary>${body}</details>`;
  panel.querySelector('.push-settings').addEventListener('toggle', (e) => (pushSettingsOpen = e.target.open));
  // Opening the list counts as reading it.
  if (week?.unread) {
    week.unread = 0;
    renderWho();
  }
  api('/api/inbox/seen', { method: 'POST', body: { name: me } }).catch(() => {});
}

async function turnOnPush() {
  // Ask first, straight from the tap (iPhones only allow it then).
  const permission = await Notification.requestPermission();
  if (permission !== 'granted') return renderPushPanel();
  try {
    const reg = await navigator.serviceWorker.ready;
    const sub = (await reg.pushManager.getSubscription())
      ?? await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(pushInfo.publicKey) });
    await api('/api/push/subscribe', { method: 'POST', body: { name: me, subscription: sub.toJSON() } });
    notice('Notifications are on. Tap “Send a test” to check.');
  } catch (err) {
    notice(`Couldn’t turn on notifications: ${err.message}`);
  }
  renderPushPanel();
}

async function turnOffPush() {
  try {
    const reg = await navigator.serviceWorker.ready;
    const sub = await reg.pushManager.getSubscription();
    if (sub) {
      await api('/api/push/unsubscribe', { method: 'POST', body: { name: me, endpoint: sub.endpoint } });
      await sub.unsubscribe();
    }
  } catch (err) {
    notice(err.message);
  }
  renderPushPanel();
}

// ---- Live scores -----------------------------------------------------------
// While games are on, the page asks for scores every minute and updates the
// game cards and every bet leg in place (no reload, no jumping around).

let liveNow = {}; // { gameId: { state: 'in' | 'post', homeScore, awayScore, detail } }
let liveTimer = null;
const LIVE_EVERY = 60e3;
const gameById = (id) => week?.games.find((g) => g.id === id);

// The score line on a game card.
function scoreHtml(g) {
  const s = liveNow[g.id];
  const final = g.result ?? (s?.state === 'post' ? s : null);
  const line = (r) => `${teamLogo(g.away, 'small')}${esc(abbr(g.away))} ${r.awayScore}, ${teamLogo(g.home, 'small')}${esc(abbr(g.home))} ${r.homeScore}`;
  if (final) return `${esc(/^Final\//.test(s?.detail ?? '') ? s.detail : 'Final')}: ${line(final)}`;
  if (s?.state === 'in') return `<span class="live">● ${esc(s.detail || 'Live')}</span> ${line(s)}`;
  // No score yet: a game runs about 3½ hours from kickoff.
  return Date.now() - new Date(g.commence) > 3.5 * 3600e3 ? 'Final' : '<span class="live">● Live</span>';
}

// How one bet is doing right now (null before kickoff, and for player props).
const legLive = (l) => legStatus(l, liveNow[String(l.key ?? '').split('|')[0]]);

const legLiveHtml = (l) => {
  const [, market] = String(l.key ?? '').split('|');
  if (!['spread', 'total', 'ml'].includes(market)) return '';
  const now = legLive(l);
  return `<div class="small leg-live ${now?.cls ?? ''}" data-leg-live="${esc(l.key)}" data-point="${l.point ?? ''}"${now ? '' : ' hidden'}>${now ? esc(now.text) : ''}</div>`;
};

// Put the latest scores on whatever is on screen.
function applyLive() {
  for (const el of document.querySelectorAll('[data-score]')) {
    const g = gameById(el.dataset.score);
    if (!g || !liveNow[g.id]) continue;
    el.innerHTML = scoreHtml(g);
    el.hidden = false;
  }
  for (const el of document.querySelectorAll('[data-leg-game]')) el.innerHTML = legLine(el.dataset.legGame, el.dataset.matchup, el.dataset.kick);
  for (const el of document.querySelectorAll('[data-leg-live]')) {
    const now = legLive({ key: el.dataset.legLive, point: el.dataset.point === '' ? null : Number(el.dataset.point) });
    el.hidden = !now;
    if (!now) continue;
    el.className = `small leg-live ${now.cls}`;
    el.textContent = now.text;
  }
}

// Every minute while the page is open: scores for games under way (if any).
async function pollLive() {
  clearTimeout(liveTimer);
  liveTimer = setTimeout(pollLive, LIVE_EVERY);
  if (!week || isPast() || document.visibilityState !== 'visible') return;
  const now = Date.now();
  const on = week.games.some((g) => !g.result && new Date(g.commence) <= now && now - new Date(g.commence) < 8 * 3600e3);
  if (!on) return;
  const forLeague = league;
  let data;
  try {
    data = await api('/api/live');
  } catch {
    return; // try again next minute
  }
  if (forLeague !== league) return;
  // A game that just ended: the server has graded it, so redraw the bets.
  const ended = Object.entries(data.games).filter(([id, s]) => s.state === 'post' && !gameById(id)?.result);
  liveNow = data.games;
  for (const [id, s] of ended) {
    const g = gameById(id);
    if (g) g.result = { homeScore: s.homeScore, awayScore: s.awayScore };
  }
  applyLive();
  if (ended.length && (tab === 'parlays' || tab === 'slip')) rerenderParlayTab();
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') pollLive();
});

// ---- Loading -------------------------------------------------------------

async function load(refresh = false) {
  const params = new URLSearchParams();
  if (me) params.set('me', me);
  if (refresh) params.set('refresh', '1');
  if (viewKey) params.set('week', viewKey);
  try {
    week = await api(`/api/week?${params}`);
    addTeams(week.teams ?? {});
  } catch (err) {
    if ($('#login').hidden) notice(err.message); // the login screen speaks for itself
    return;
  }
  $('#week-nav').hidden = $('#sport-switch').hidden = false;
  notice(week.authMissing
    ? 'Logins aren’t turned on yet: add LOGINS in Vercel’s settings (see the README). Until then anyone with the link can get in.'
    : week.warning);
  // Logged in: the server says who you are.
  if (week.auth) {
    me = week.me;
    storage.set('parlay.name', me);
  }
  $('#login').hidden = true;
  renderWeekNav();
  // Lines status under the picks hint, with the refresh button right next to
  // the time it would update.
  const time = (t) => new Date(t).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' });
  const hour = (t) => new Date(t).toLocaleString([], { hour: 'numeric', minute: '2-digit' });
  // "next at 6:00 PM" today, else "next Sun 11:00 AM"
  const next = (t) => (new Date(t).toDateString() === new Date().toDateString() ? `next at ${hour(t)}` : `next ${time(t)}`);
  const live = week.book && !isPast();
  const details = [
    week.demo && 'Demo games',
    live && week.props && (week.propsUpdated ? `Props from ${time(week.propsUpdated)}` : 'No props yet')
      + (week.propsPaused ? ' (paused to save API credits)' : week.nextPropsAt ? `, ${next(week.nextPropsAt)}` : ''),
    week.creditsLeft != null && `${week.creditsLeft} API credits left this month`,
  ].filter(Boolean).map(esc).join(' · ');
  // Lines update on their own at 11 AM and 6 PM; Sundays add a couple of
  // manual refreshes for late news.
  $('#schedule-meta').innerHTML = `${live ? `<span class="lines-row">${week.linesUpdated
      ? `${esc(week.book)} lines from ${esc(time(week.linesUpdated))}` : `No ${esc(week.book)} lines yet`}${week.nextLinesAt ? `, ${esc(next(week.nextLinesAt))}` : ''}
      ${week.manualLeft > 0 ? `<button id="refresh" class="refresh" type="button">↻ Refresh (${week.manualLeft} left)</button>` : ''}</span>` : ''}
    ${details ? `<span class="meta-details">${details}</span>` : ''}`;
  $('#schedule-meta').hidden = isPast();

  // A view-only login isn't one of the players, and that's fine.
  document.body.classList.toggle('viewer', !!week.viewer);
  if (me && !week.players.includes(me) && !week.viewer) me = null;
  if (!me) return showJoin();
  $('#join').hidden = true;
  $('#tabs').hidden = false;
  render();
  pollLive();
}

// NFL | CFB switch under the week. Switching shows that league's current week.
function renderLeague() {
  document.querySelectorAll('#sport-switch button').forEach((b) => b.classList.toggle('active', b.dataset.sport === league));
  $('#league-name').textContent = league.toUpperCase();
  // The heat map is NFL only for now.
  $('#tabs [data-tab="heatmap"]').hidden = league !== 'nfl';
  if (league !== 'nfl' && tab === 'heatmap') tab = 'picks';
}

function switchLeague(next) {
  if (next === league) return;
  league = next;
  liveNow = {};
  storage.set('parlay.sport', league);
  researchTeam = storage.get(teamStorageKey());
  compareA = compareB = null;
  viewKey = null;
  statsScope = 'week';
  calc = false;
  calcKeys.clear();
  calcFrom = null;
  placingId = null;
  renamingId = null;
  notice(null);
  renderLeague();
  // Clear the last league's games while the new one loads.
  document.querySelectorAll('main .tab > div:not(.mode-switch)').forEach((d) => (d.innerHTML = ''));
  load();
}

// Header week switcher: ‹ older · pick any week · newer ›. Past weeks are
// read-only, with a banner to get back.
function renderWeekNav() {
  const list = week.weeks; // newest first
  const i = list.findIndex((w) => w.key === week.key);
  $('#week-select').innerHTML = list.map((w) =>
    `<option value="${esc(w.key)}" ${w.key === week.key ? 'selected' : ''}>${esc(w.label)}</option>`).join('');
  $('#week-select').disabled = list.length < 2;
  $('#week-prev').disabled = i < 0 || i >= list.length - 1;
  $('#week-next').disabled = i <= 0;
  $('#past-banner').hidden = !isPast();
  $('#past-banner').innerHTML = isPast() ? `<span>Looking back at <b>${esc(week.label)}</b>. Past weeks are view-only.</span>` : '';
  // Shortcut back to this week, next to the switcher.
  $('#back-to-now').hidden = !isPast();
  $('#back-to-now').textContent = `Back to ${list[0].label} →`;
}

function goWeek(key) {
  const current = week.weeks.find((w) => w.current)?.key;
  viewKey = !key || key === current ? null : key;
  statsScope = 'week'; // Stats follow the week you switched to
  calc = false;
  placingId = null;
  notice(null);
  load();
}

// Games that haven't kicked off: the only ones a pick can still be changed on.
const openGames = () => week.games.filter((g) => !g.started);
const isOpenPick = (key) => !gameOf(key)?.started;

function renderWho() {
  // Who you are, as a small chip; tap it to switch.
  // With logins it's a log out button; without, tap to switch player.
  $('#who').innerHTML = week.auth
    ? `${week.viewer ? '<span class="chip tag">View only</span>' : ''}${bellHtml()}<button type="button" class="me-chip" id="account-open" title="My account">${esc(me)}</button><button class="link small" id="logout" type="button">Log out</button>`
    : `<button class="me-chip" id="switch" type="button" title="Switch player">${esc(me)} <span class="muted">⇄</span></button>`;
}

async function clearPicks() {
  if (!confirm(`Clear all your picks for ${week.label}?`)) return;
  try {
    const res = await api('/api/picks', { method: 'DELETE', body: { name: me } });
    week.picks = res.picks;
    week.draft = null;
    week.draftLocks = [];
    notice(res.kept ? `Kept ${res.kept} pick${res.kept === 1 ? '' : 's'} on games that already started.` : null);
  } catch (err) {
    notice(err.message);
  }
  render();
}

function showLogin() {
  me = null;
  $('#login').hidden = false;
  $('#join').hidden = true;
  $('#tabs').hidden = true;
  $('#submit-bar').hidden = true;
  $('#past-banner').hidden = true;
  $('#week-nav').hidden = $('#sport-switch').hidden = true;
  $('#who').innerHTML = '';
  document.querySelectorAll('.tab').forEach((t) => (t.hidden = true));
  setTimeout(() => $('#login-form [name=username]')?.focus(), 0);
}

function showJoin() {
  $('#join').hidden = false;
  $('#tabs').hidden = true;
  $('#submit-bar').hidden = true;
  $('#who').innerHTML = '';
  document.querySelectorAll('.tab').forEach((t) => (t.hidden = true));
  $('#player-list').innerHTML = (week?.players ?? [])
    .map((p) => `<button type="button" data-name="${esc(p)}">${esc(p)}</button>`)
    .join('');
}

// ---- Pick helpers --------------------------------------------------------

const submittedPicks = () => week.picks[me] ?? null;
const hasSubmitted = () => !!submittedPicks();
// Submitted and not editing: picks are shown read-only.
const isLocked = () => hasSubmitted() && week.draft === null;
const isEditing = () => hasSubmitted() && week.draft !== null;
const gameOf = (key) => week.games.find((g) => g.id === key.split('|')[0]);
const marketOf = (key) => key.split('|').slice(0, 2).join('|');

// The sportsbook's current line for one side of a bet, if we have it.
function bookLine(key) {
  const [, market, side] = key.split('|');
  const game = gameOf(key);
  return isPropMarket(market) ? propLine(game?.props, market, side) : game?.lines?.[market]?.[side] ?? null;
}

// ---- Player props ------------------------------------------------------------
// Keys look like "gameId|td:Travis Kelce|yes" (anytime TD) and
// "gameId|ptd:Patrick Mahomes|over" (passing TDs), same as the server.

const isPropMarket = (m) => String(m).includes(':');
function propParts(market) {
  const i = market.indexOf(':');
  return { type: market.slice(0, i), player: market.slice(i + 1) };
}
const SUFFIX = /^(jr|sr|ii|iii|iv|v)\.?$/i;
// "Kenneth Walker III" -> "K. Walker"
function shortName(player) {
  const parts = player.trim().split(/\s+/).filter((p) => !SUFFIX.test(p));
  return parts.length < 2 ? player : `${parts[0][0]}. ${parts.slice(1).join(' ')}`;
}
const normName = (p) => p.toLowerCase().split(/\s+/).filter((x) => !SUFFIX.test(x)).join('').replace(/[^a-z]/g, '');
// "C. McCaffrey TD", "P. Mahomes o1.5 pass TDs"
function propText(market, side, point) {
  const { type, player } = propParts(market);
  return type === 'td' ? `${shortName(player)} TD` : `${shortName(player)} ${side === 'over' ? 'o' : 'u'}${point} pass TDs`;
}
function propLine(props, market, side) {
  if (!props) return null;
  const { type, player } = propParts(market);
  if (type === 'td') {
    const p = props.td?.find((x) => x.player === player);
    return p && side === 'yes' ? { point: null, price: p.price, ...(p.link ? { link: p.link } : {}) } : null;
  }
  const p = props.ptd?.find((x) => x.player === player);
  return p?.[side] != null ? { point: p.point, price: p[side], ...(p[`${side}Link`] ? { link: p[`${side}Link`] } : {}) } : null;
}
// Grade a prop from the game's player stats (null until they're in).
function gradeProp(market, side, point, players) {
  if (!players) return null;
  const { type, player } = propParts(market);
  const row = players[normName(player)];
  if (!row) return 'push'; // didn't play: void
  if (type === 'td') return row.td > 0 ? 'win' : 'loss';
  const diff = side === 'over' ? row.passTd - point : point - row.passTd;
  return diff > 0 ? 'win' : diff < 0 ? 'loss' : 'push';
}
// Which games' props sections are open, and which show every TD scorer.
const openProps = new Set();
const allScorers = new Set();
const TOP_SCORERS = 8;
const sameLine = (a, b) => a && b && a.point === b.point && a.price === b.price;

// ---- Locks -------------------------------------------------------------------
// A lock is a pick you're sure of. It doesn't change the bet; it's tracked so
// Bet Stats can show how everyone does on the picks they were certain about.

// Your locks on screen: what you're editing (plus started picks you'd locked),
// else what you submitted.
function myLocks() {
  const picks = submittedPicks() ?? [];
  if (isLocked() || isPast()) return new Set(picks.filter((p) => p.locked).map((p) => p.key));
  const started = picks.filter((p) => p.locked && gameOf(p.key)?.started).map((p) => p.key);
  return new Set([...(week.draftLocks ?? []), ...started]);
}
const isLockedBy = (who, key) => !!week.picks[who]?.find((p) => p.key === key)?.locked;
let justLocked = null; // the lock that just snapped shut, to animate it once

// A padlock: closed and gold (shining, with sparkles) or open and plain.
function lockIcon(closed) {
  const shackle = closed ? 'M7.5 11V8a4.5 4.5 0 0 1 9 0v3' : 'M7.5 11V8a4.5 4.5 0 0 1 8.7-1.6';
  const body = '<rect x="4.5" y="10.5" width="15" height="11" rx="2.5"/>';
  if (!closed) {
    return `<svg class="lock-svg" viewBox="0 0 24 24" aria-hidden="true">
      <path d="${shackle}" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/>
      <g fill="none" stroke="currentColor" stroke-width="2">${body}</g></svg>`;
  }
  return `<svg class="lock-svg" viewBox="0 0 24 24" aria-hidden="true">
      <path class="shackle" d="${shackle}" fill="none" stroke="url(#gold)" stroke-width="2.6" stroke-linecap="round"/>
      <g fill="url(#gold)" stroke="#7a4d00" stroke-width=".6">${body}</g>
      <g fill="url(#gold-shine)">${body}</g>
      <circle cx="12" cy="15.2" r="1.5" fill="#6b4300"/><rect x="11.35" y="15.5" width="1.3" height="3" rx=".65" fill="#6b4300"/>
    </svg>
    <span class="sparkle s1">✦</span><span class="sparkle s2">✦</span><span class="sparkle s3">✦</span>`;
}

// The sound of a padlock snapping shut (or a heavy bolt sliding back to
// open), made on the fly so there's no audio file to load.
let audio = null;
function lockSound(closing) {
  try {
    audio ??= new (window.AudioContext || window.webkitAudioContext)();
    playLockSound(audio, closing);
  } catch {
    // No sound support: the lock still works.
  }
}

// A playing card turning over: a quick swish of air as it spins, then a
// soft papery tick as it lands. Made on the fly like the lock sound.
function flipSound() {
  try {
    audio ??= new (window.AudioContext || window.webkitAudioContext)();
    if (audio.state === 'suspended') audio.resume();
    playFlipSound(audio);
  } catch {
    // No sound support: the card still flips.
  }
}

function playFlipSound(ctx) {
  const t = ctx.currentTime + 0.005;
  const burst = (len, shape) => {
    const buf = ctx.createBuffer(1, Math.ceil(ctx.sampleRate * len), ctx.sampleRate);
    const d = buf.getChannelData(0);
    for (let i = 0; i < d.length; i++) d[i] = (Math.random() * 2 - 1) * shape(i / d.length);
    const src = ctx.createBufferSource();
    src.buffer = buf;
    return src;
  };
  // The swish: rises and falls, its pitch sweeping up as the card turns.
  const swish = burst(0.16, (x) => Math.sin(Math.PI * x) ** 2);
  const band = ctx.createBiquadFilter();
  band.type = 'bandpass';
  band.Q.value = 1.4;
  band.frequency.setValueAtTime(900, t);
  band.frequency.exponentialRampToValueAtTime(3800, t + 0.14);
  const swishGain = ctx.createGain();
  swishGain.gain.value = 0.32;
  swish.connect(band).connect(swishGain).connect(ctx.destination);
  swish.start(t);
  // The tick: a very short, bright snap as it lands.
  const tick = burst(0.03, (x) => (1 - x) ** 6);
  const high = ctx.createBiquadFilter();
  high.type = 'highpass';
  high.frequency.value = 2500;
  const tickGain = ctx.createGain();
  tickGain.gain.value = 0.45;
  tick.connect(high).connect(tickGain).connect(ctx.destination);
  tick.start(t + 0.15);
}

function playLockSound(ctx, closing) {
  const t = ctx.currentTime + 0.01;
  // The snap plays as is. The bolt goes through a limiter, plus a short echo
  // like a concrete cell block.
  const out = ctx.createDynamicsCompressor();
  out.threshold.value = -12;
  out.ratio.value = 8;
  const master = ctx.createGain();
  master.gain.value = 0.6; // the limiter adds gain of its own; this keeps it from distorting
  out.connect(master).connect(ctx.destination);
  const hall = ctx.createConvolver();
  const tail = Math.ceil(ctx.sampleRate * 2.2);
  const echo = ctx.createBuffer(2, tail, ctx.sampleRate);
  for (let c = 0; c < 2; c++) {
    const d = echo.getChannelData(c);
    for (let i = 0; i < tail; i++) d[i] = (Math.random() * 2 - 1) * (1 - i / tail) ** 3;
  }
  hall.buffer = echo;
  const wet = ctx.createGain();
  wet.gain.value = 0.15;
  hall.connect(wet).connect(out);
  const bus = ctx.createGain();
  if (closing) bus.connect(ctx.destination);
  else {
    bus.connect(out);
    bus.connect(hall);
  }

  // A burst of filtered noise: dies away, or (swell) builds up to its end.
  const noise = (at, len, type, freq, q, gain, swell = false) => {
    const buf = ctx.createBuffer(1, Math.ceil(ctx.sampleRate * len), ctx.sampleRate);
    const d = buf.getChannelData(0);
    for (let i = 0; i < d.length; i++) {
      const x = i / d.length;
      d[i] = (Math.random() * 2 - 1) * (swell ? x * x : (1 - x) ** 4);
    }
    const src = ctx.createBufferSource();
    src.buffer = buf;
    const f = ctx.createBiquadFilter();
    f.type = type;
    f.frequency.value = freq;
    f.Q.value = q;
    const g = ctx.createGain();
    g.gain.value = gain;
    src.connect(f).connect(g).connect(bus);
    src.start(at);
  };
  // A tone that slides and fades: the low boom, or the iron ringing.
  const tone = (at, from, to, gain, len, type = 'sine') => {
    const o = ctx.createOscillator();
    o.type = type;
    o.frequency.setValueAtTime(from, at);
    o.frequency.exponentialRampToValueAtTime(to, at + len);
    const g = ctx.createGain();
    g.gain.setValueAtTime(gain, at);
    g.gain.exponentialRampToValueAtTime(0.0001, at + len);
    o.connect(g).connect(bus);
    o.start(at);
    o.stop(at + len);
  };

  if (closing) {
    noise(t, 0.025, 'bandpass', 2200, 2.5, 0.35); // shackle sliding in
    noise(t + 0.065, 0.04, 'bandpass', 4200, 2.5, 1.1); // the snap
    noise(t + 0.068, 0.05, 'bandpass', 1500, 2.5, 0.9);
    tone(t + 0.065, 190, 90, 0.35, 0.09); // thump
    tone(t + 0.066, 3150, 3100, 0.05, 0.16); // ring
    tone(t + 0.066, 4730, 4700, 0.03, 0.12);
  } else {
    noise(t, 0.22, 'bandpass', 650, 2, 0.4, true); // a heavy bolt sliding back
    noise(t + 0.22, 0.06, 'bandpass', 1300, 3, 0.45);
    tone(t + 0.22, 110, 70, 0.35, 0.16);
  }
}

// ---- Rendering -----------------------------------------------------------

function render() {
  renderWho();
  document.querySelectorAll('.tabs button').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
  document.querySelectorAll('.tab').forEach((t) => (t.hidden = t.id !== `tab-${tab}`));
  if (tab === 'picks') renderGames();
  else $('#submit-bar').hidden = true;
  if (tab === 'board') renderBoard();
  if (tab === 'parlays') renderParlays();
  if (tab === 'slip') renderSlip();
  if (tab === 'stats') renderStats();
  if (tab === 'analysis') renderAnalysis();
  if (tab === 'research') renderResearch();
  if (tab === 'heatmap') renderHeatmap();
}

// Grade a bet against a final score: 'win' | 'loss' | 'push' (same rules as
// the server's grading).
function gradeBet(key, point, { homeScore: h, awayScore: a, players }) {
  const [, market, side] = key.split('|');
  if (isPropMarket(market)) return gradeProp(market, side, point, players);
  const diff = market === 'spread' ? (side === 'home' ? h - a : a - h) + point
    : market === 'total' ? (side === 'over' ? h + a - point : point - (h + a))
    : side === 'home' ? h - a : a - h;
  return diff > 0 ? 'win' : diff < 0 ? 'loss' : 'push';
}
const OTHER_SIDE = { home: 'away', away: 'home', over: 'under', under: 'over' };

// A game is over once its final score is in, or ~3½ hours after kickoff.
const isFinal = (g) => g.started && (!!g.result || Date.now() - new Date(g.commence) > 3.5 * 3600e3);

const rec = (r) => (r ? ` <span class="rec">(${esc(r)})</span>` : '');

// Game-day weather on each game card (NFL, before kickoff): the same box as
// the heat map's, or "Dome" for indoor stadiums. Fetched once per week and
// kept for half an hour; the cards redraw when it arrives.
const wxCache = new Map(); // week key -> { at, data } (data null while loading)
function gameWx(g) {
  if (league !== 'nfl' || g.started || isFinal(g)) return '';
  const key = viewKey ?? 'now';
  const hit = wxCache.get(key);
  if (!hit || (hit.data && Date.now() - hit.at > 30 * 60e3)) {
    wxCache.set(key, { at: Date.now(), data: hit?.data ?? null });
    api(withWeek('/api/weather'))
      .then((data) => {
        wxCache.set(key, { at: Date.now(), data });
        if (tab === 'picks' && league === 'nfl' && (viewKey ?? 'now') === key) renderGames();
      })
      .catch(() => wxCache.delete(key));
  }
  const w = wxCache.get(key)?.data?.[g.id];
  return w ? `<div class="game-wx">${cardWeather(w)}</div>` : '';
}

// The game card's compact version: 2 hours before kickoff to 3 after, each
// hour a small column (time, sky + temp, wind · rain), sized to sit in the
// card's heading. Details and the stadium are in the tooltips.
function cardWeather(w) {
  if (w.roof === 'dome') {
    return `<div class="card-wx wx-dome" title="${esc(w.stadium)} has a roof, so weather doesn't matter">${DOME_ICON}<div><b>Dome</b><div class="small muted">${esc(w.stadium)}</div></div></div>`;
  }
  if (!w.hours?.length) return `<div class="card-wx wx-none small muted" title="${esc(w.stadium)}">Forecast not out yet</div>`;
  const hourOf = (t) => Math.floor(new Date(t).getTime() / 3600e3);
  const kick = hourOf(w.kickoff);
  const hours = w.hours.filter((h) => hourOf(h.time) >= kick - 2 && hourOf(h.time) <= kick + 3);
  const round = (x) => Math.round(x);
  const cols = hours.map((h) => {
    const isKick = hourOf(h.time) === kick;
    const time = new Date(h.time).toLocaleTimeString([], { hour: 'numeric' }).replace(/\s?([AP])M/i, (_, x) => x.toLowerCase());
    const tip = `${new Date(h.time).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}: ${round(h.temp)}°F, wind ${round(h.wind)} mph (gusts ${round(h.gusts)}), ${h.rain ?? 0}% chance of rain · ${w.stadium}${w.roof === 'retractable' ? ' (retractable roof)' : ''}`;
    return `<div class="cwx-hr${isKick ? ' wx-kick' : ''}" title="${esc(tip)}">
      <span class="wx-time">${isKick ? 'Kick' : time}</span>
      <span class="cwx-main">${wxIcon(h.code, h.day)}<b>${round(h.temp)}°</b></span>
      <span class="cwx-sub"><span class="${wxWind(h.wind)}"><i style="transform:rotate(${h.dir ?? 0}deg)">↓</i>${round(h.wind)}</span> <span class="${h.rain >= 50 ? 'wx-wet' : ''}">${h.rain ?? 0}%</span></span>
    </div>`;
  }).join('');
  return `<div class="card-wx">${cols}</div>`;
}

function renderGames() {
  renderWho();
  $('#picks-mode').hidden = isPast();
  document.querySelectorAll('#picks-mode button').forEach((b) => b.classList.toggle('active', (b.dataset.mode === 'calc') === calc));
  const locked = isLocked() && !calc;
  const allStarted = !openGames().length;
  const n = submittedPicks()?.length ?? 0;
  $('#picks-hint').textContent = week.viewer && !calc
    ? 'View-only account: look around anywhere. The Board shows everyone’s picks, and Build a parlay works as a calculator.'
    : isPast()
    ? (n ? `Your ${n} pick${n === 1 ? '' : 's'} for ${week.label}, graded once each game finished.` : `You didn't submit picks for ${week.label}.`)
    : !calc && allStarted && hasSubmitted()
    ? `Every game this week has kicked off, so picks are locked. Next week's games show up Tuesday at 6 AM Eastern.`
    : calc && calcFrom
    ? 'Swap or drop legs below, or tap any bet to add it. Post saves it as your own parlay; the original stays as is.'
    : calc
    ? `Tap any bets to see what a parlay would pay at ${week.book ?? 'the sportsbook'}'s current lines. Nothing is shared unless you hit Post, which adds it to the Parlays tab for others to join.`
    : locked
    ? `Your picks are in for ${week.label}. Tap Edit picks to change them before kickoff.`
    : isEditing()
      ? 'Editing your picks. Picks on games that already started are locked 🔒. Your submitted picks still count until you resubmit, and picks you keep stay at the line you got.'
      : `Tap a bet to select it at ${week.book ?? 'the sportsbook'}'s line, tap again to remove it. Hit Submit when you're done.`;

  if (!week.games.length) {
    $('#games').innerHTML = '<div class="card muted">No games on the schedule this week.</div>';
    renderSubmitBar();
    return;
  }
  // Picks on started games can't change, so they stay selected while editing.
  const startedPicks = (submittedPicks() ?? []).filter((p) => gameOf(p.key)?.started).map((p) => p.key);
  const mine = calc ? calcKeys : new Set(locked ? submittedPicks().map((p) => p.key) : [...(week.draft ?? []), ...startedPicks]);
  // Bets you already submitted show the line you got, not today's line.
  const savedLine = calc ? new Map() : new Map((submittedPicks() ?? []).filter((p) => mine.has(p.key)).map((p) => [p.key, p]));
  const locks = calc ? new Set() : myLocks();

  // Games that have kicked off go to a grayed-out section at the bottom.
  const gameCard = (g) => {
    // On finished games with a score, show how your picks did: won (green ✓),
    // lost (red ✗), push (gray P), and outline the side that won where you lost.
    const outcome = new Map();
    if (!calc && g.result) {
      for (const key of mine) {
        if (!key.startsWith(`${g.id}|`)) continue;
        const line = savedLine.get(key) ?? bookLine(key);
        if (!line) continue;
        const grade = gradeBet(key, line.point, g.result);
        if (!grade) continue; // a prop whose stats aren't in yet
        outcome.set(key, grade);
        if (grade === 'loss' && OTHER_SIDE[key.split('|')[2]]) {
          const [, market, side] = key.split('|');
          outcome.set(`${g.id}|${market}|${OTHER_SIDE[side]}`, 'right');
        }
      }
    }
    // One bet button. `label` is the top line.
    const pickButton = (key, label, moved = '') => {
      const line = savedLine.get(key) ?? bookLine(key);
      const result = outcome.get(key);
      // While editing, picks on games that have started can't change: show a lock.
      const lockedPick = !calc && isEditing() && g.started && mine.has(key) && !result;
      const mark = lockedPick ? '🔒' : { win: '✓', loss: '✗', push: 'P', right: '✓' }[result];
      // View-only: picks can't be made (the payout calculator still works).
      const disabled = locked || (week.viewer && !calc) || g.started || !line;
      // Friends' picks aren't shown here, so everyone picks on their own.
      const titles = { win: 'Your pick won', loss: 'Your pick lost', push: 'Push', right: 'This side won' };
      // Your picks get a padlock: tap it to make the pick a lock (you're sure
      // of it). It can change until kickoff, while you can edit picks.
      const sure = !calc && mine.has(key) && locks.has(key);
      const canLock = !calc && mine.has(key) && !disabled;
      const lockHtml = sure || canLock
        ? `<span class="lock-toggle ${sure ? 'closed' : 'open'} ${sure && justLocked === key ? 'snap' : ''}" ${canLock ? `role="button" tabindex="0" data-lock="${esc(key)}"` : ''}
            title="${sure ? (canLock ? 'Locked pick. Tap to unlock' : 'Locked pick') : 'Tap to make this a locked pick'}"
            aria-label="${sure ? 'Locked pick' : 'Make this a locked pick'}">${lockIcon(sure)}</span>`
        : '';
      return `<button class="pick ${mine.has(key) ? (calc ? 'on calc' : 'on') : ''} ${sure ? 'sure' : ''} ${result ? `graded ${result}` : ''}" data-key="${esc(key)}" ${disabled ? 'disabled' : ''}
        ${result ? `title="${titles[result]}"` : lockedPick ? 'title="Game started, so this pick is locked"' : line ? '' : 'title="No line yet"'}>
        <span class="line">${esc(label)}</span>
        <span class="price">${line ? fmtOdds(line.price) : 'N/A'}</span>
        ${moved ? `<span class="moved">${esc(moved)}</span>` : ''}
        ${mark ? `<span class="mark-badge">${mark}</span>` : ''}
        ${lockHtml}
      </button>`;
    };
    const cell = (market, side) => {
      const key = `${g.id}|${market}|${side}`;
      const line = savedLine.get(key) ?? bookLine(key);
      let label = market === 'ml' ? 'ML' : '–';
      if (line && market === 'spread') label = fmtPoint(line.point);
      if (line && market === 'total') label = `${side === 'over' ? 'O' : 'U'} ${line.point}`;
      // Your submitted pick keeps its line; if the book's has moved since,
      // a small note shows where it is now (until kickoff).
      const saved = savedLine.get(key);
      const now = saved && !g.started && !calc ? bookLine(key) : null;
      let moved = '';
      if (now && market !== 'ml' && now.point !== saved.point) moved = `now ${market === 'spread' ? fmtPoint(now.point) : now.point}`;
      else if (now && now.price !== saved.price) moved = `now ${fmtOdds(now.price)}`;
      return pickButton(key, label, moved);
    };
    // Player props, tucked under the game: passing TDs (over/under) for each
    // QB, then anytime TD scorers, likeliest first. Shown while the game is
    // open, or afterwards if you picked one (to see how it did).
    const myProps = [...mine].filter((k) => k.startsWith(`${g.id}|`) && isPropMarket(k.split('|')[1]));
    const props = g.props ?? { td: [], ptd: [] };
    let propsHtml = '';
    if ((!g.started && (props.td.length || props.ptd.length)) || myProps.length) {
      // After kickoff, only the props you picked.
      const keep = (key) => !g.started || myProps.includes(key);
      const ptdRows = props.ptd.filter((q) => keep(`${g.id}|ptd:${q.player}|over`) || keep(`${g.id}|ptd:${q.player}|under`)).map((q) => `
        <div class="prop-name">${esc(shortName(q.player))}</div>
        ${pickButton(`${g.id}|ptd:${q.player}|over`, `O ${q.point}`)}${pickButton(`${g.id}|ptd:${q.player}|under`, `U ${q.point}`)}`).join('');
      const scorers = props.td.filter((t) => keep(`${g.id}|td:${t.player}|yes`));
      const showAll = allScorers.has(g.id) || g.started;
      // Always show the ones you picked, even past the top 8.
      const shown = showAll ? scorers : scorers.filter((t, i) => i < TOP_SCORERS || mine.has(`${g.id}|td:${t.player}|yes`));
      const tdHtml = shown.map((t) => pickButton(`${g.id}|td:${t.player}|yes`, shortName(t.player))).join('');
      // Your picks on props the feed no longer lists.
      const listed = (k) => props.td.some((t) => k === `${g.id}|td:${t.player}|yes`) || props.ptd.some((q) => k.startsWith(`${g.id}|ptd:${q.player}|`));
      const orphans = myProps.filter((k) => !listed(k))
        .map((k) => pickButton(k, propText(k.split('|')[1], k.split('|')[2], savedLine.get(k)?.point))).join('');
      const open = openProps.has(g.id) || (g.started && myProps.length);
      propsHtml = `<details class="props" data-props="${esc(g.id)}" ${open ? 'open' : ''}>
        <summary>Player props${myProps.length ? ` <span class="chip tag">${myProps.length} picked</span>` : ''}</summary>
        ${ptdRows ? `<div class="colhead props-head">Passing TDs</div><div class="ptd-grid">${ptdRows}</div>` : ''}
        ${tdHtml ? `<div class="colhead props-head">Anytime TD</div><div class="td-grid">${tdHtml}</div>` : ''}
        ${!showAll && scorers.length > shown.length ? `<button type="button" class="link small show-all" data-all-td="${esc(g.id)}">Show all ${scorers.length} players</button>` : ''}
        ${orphans ? `<div class="td-grid">${orphans}</div>` : ''}
      </details>`;
    }
    // Props for this week loaded, but none for this game yet.
    else if (!g.started && week.propsUpdated && !isPast()) {
      propsHtml = '<div class="props props-none small muted">Player props: not posted yet. Checked again every few hours until kickoff.</div>';
    }
    const kick = new Date(g.commence).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' });
    const row = (team, side, totalSide) => `
      <div class="team" title="${esc(team)}">${teamLogo(team, 'small')}<span>${esc(side === 'home' ? g.homeShort : g.awayShort)}</span></div>
      ${cell('spread', side)}${cell('total', totalSide)}${cell('ml', side)}`;
    return `<div class="card ${isFinal(g) ? 'done' : ''}" data-game="${esc(g.id)}">
      <div class="game-head">
        <h3>
          <span class="team-line">${teamLogo(g.away)}${esc(g.away)}${rec(g.awayRecord)} @</span>
          <span class="team-line">${teamLogo(g.home)}${esc(g.home)}${rec(g.homeRecord)}</span>
        </h3>
        ${gameWx(g)}
        <button type="button" class="matchup-btn" data-matchup-away="${esc(g.away)}" data-matchup-home="${esc(g.home)}">Matchup</button>
      </div>
      <div class="score small" data-score="${esc(g.id)}"${g.started || liveNow[g.id] ? '' : ' hidden'}>${scoreHtml(g)}</div>
      <div class="game-grid ${locked ? 'is-locked' : ''}">
        <div class="kick">${kick}</div>
        <div class="colhead">Spread</div><div class="colhead">Total</div><div class="colhead">Moneyline</div>
        ${row(g.away, 'away', 'over')}
        ${row(g.home, 'home', 'under')}
      </div>
      ${propsHtml}
    </div>`;
  };
  // Upcoming and live games stay on top in kickoff order; finished games
  // move to a grayed-out section below, most recent first.
  // College: MAC games come first.
  const current = week.games.filter((g) => !isFinal(g))
    .sort((a, b) => (league === 'cfb' ? Number(!!b.mac) - Number(!!a.mac) : 0));
  const finished = week.games.filter(isFinal).sort((a, b) => b.commence.localeCompare(a.commence));
  $('#games').innerHTML = current.map(gameCard).join('')
    + (current.length ? '' : '<div class="card muted">Every game this week is over.</div>')
    + (finished.length ? `<h3 class="section">Completed games</h3>${finished.map(gameCard).join('')}` : '');
  justLocked = null; // the snap plays once
  renderSubmitBar();
}

function renderSubmitBar() {
  const bar = $('#submit-bar');
  bar.hidden = tab !== 'picks' || isPast();
  bar.classList.toggle('calc-mode', calc && !bar.hidden);
  if (bar.hidden) return;
  if (calc) return renderCalcBar(bar);
  const plural = (n) => `${n} pick${n === 1 ? '' : 's'}`;
  if (isLocked()) {
    const day = copyDay();
    bar.innerHTML = `<span><b>${plural(submittedPicks().length)}</b> in</span>
      <span class="actions">
        ${day ? `<button type="button" id="copy-picks">Copy picks</button>` : ''}
        ${openGames().length ? '<button type="button" id="edit-picks">Edit picks</button>' : '<span class="small muted">🔒 Locked</span>'}
      </span>`;
    return;
  }
  const n = (week.draft ?? []).length;
  // Clearing only removes picks on games that haven't started, so only offer
  // it while picking and there's one of those (or a selection).
  const clearable = n > 0 || (submittedPicks() ?? []).some((p) => isOpenPick(p.key));
  bar.innerHTML = `<span>${n ? `<b>${n}</b> pick${n === 1 ? '' : 's'} selected` : 'No picks selected yet'}
      ${clearable ? '<button type="button" class="link small danger" id="clear-picks">Clear all</button>' : ''}</span>
    <span class="actions">
      ${isEditing() ? '<button type="button" id="cancel-edit">Cancel</button>' : ''}
      <button type="button" class="primary" id="submit-picks" ${n ? '' : 'disabled'}>${isEditing() ? 'Resubmit' : 'Submit picks'}</button>
    </span>`;
}

// ---- Payout calculator -----------------------------------------------------

const toDecimal = (a) => (a > 0 ? 1 + a / 100 : 1 + 100 / Math.abs(a));
const toAmerican = (d) => (d >= 2 ? Math.round((d - 1) * 100) : Math.round(-100 / (d - 1)));

let calcOpen = false; // the parlay's legs shown above the bottom bar

function renderCalcBar(bar) {
  // Drop bets whose game started or whose line disappeared.
  for (const key of calcKeys) if (!bookLine(key) || gameOf(key)?.started) calcKeys.delete(key);
  const legs = [...calcKeys].map(bookLine);
  if (!legs.length) {
    bar.innerHTML = '<span class="muted">Tap bets to build a parlay</span>';
    return;
  }
  const decimal = legs.reduce((d, l) => d * toDecimal(l.price), 1);
  const games = new Set([...calcKeys].map((k) => k.split('|')[0]));
  const sameGame = games.size < calcKeys.size;
  // Same-game legs are allowed (say Over + Packers -3), except the spread and
  // moneyline from one game together, which FanDuel won't take.
  const conflict = [...games].some((id) => [...calcKeys].some((k) => k.startsWith(`${id}|spread|`)) && [...calcKeys].some((k) => k.startsWith(`${id}|ml|`)));
  // Same-game: estimate what FanDuel will pay (the multiplied odds are the most).
  const est = sameGame ? sgpDecimal(decimal, [...calcKeys], week.sgpAdjust ?? 1) : decimal;
  const canPost = legs.length >= 1 && !conflict;
  bar.innerHTML = `<div class="calc-top">
      <button type="button" class="legs-btn" id="calc-legs" aria-expanded="${calcOpen}">${calcOpen ? '▾ Hide legs' : `▴ Show ${legs.length} leg${legs.length === 1 ? '' : 's'}`}</button>
      <button type="button" class="clear-btn" id="calc-clear">✕ Clear all</button>
    </div>
    ${calcOpen ? `<div class="calc-sheet">${builderHtml()}</div>` : ''}
    <div class="calc-row"><span class="calc-sum">
      <b>${legs.length === 1 ? 'Straight bet' : `${legs.length}-leg parlay`} ${sameGame ? '≈' : ''}${fmtOdds(oddsFromMultiplier(est))}</b>
      <span class="small calc-pays">${calcPaysText(calcStake, est, sameGame ? decimal : null)}</span>
      ${conflict ? '<span class="small warn-text">Can’t combine the spread and moneyline from the same game.</span>'
        : sameGame ? '<span class="small warn-text">Same-game estimate: FanDuel pays less than the odds multiplied.</span>' : ''}
    </span>
    <span class="actions">
      <label class="stake-box">$<input id="calc-stake" type="number" inputmode="decimal" min="1" step="1" value="${esc(calcStake)}"></label>
      <button type="button" class="primary" id="calc-post" ${canPost ? '' : 'disabled'}
        title="${canPost ? 'Post to the Parlays tab so others can join' : 'Can’t combine the spread and moneyline from the same game'}">Post</button>
    </span></div>`;
}

// Post the calculator's parlay to the Parlays tab with your stake.
async function postCustom() {
  try {
    const res = await api('/api/custom', { method: 'POST', body: { name: me, keys: [...calcKeys], amount: calcStake, from: calcFrom?.name } });
    calcKeys.clear();
    calcFrom = null;
    calc = false;
    tab = 'parlays';
    render();
    notice(`Posted ${res.name}. Others can join it on the Parlays tab.`);
  } catch (err) {
    notice(err.message);
  }
}

function toggleCalc(key) {
  if (calcKeys.has(key)) calcKeys.delete(key);
  else {
    // One side per bet per game (can't have both Over and Under).
    for (const k of calcKeys) if (marketOf(k) === marketOf(key)) calcKeys.delete(k);
    calcKeys.add(key);
  }
  renderGames();
}

// ---- Build a parlay: drop legs ----------------------------------------------

// Chance a bet wins from the book's prices on both sides, with its cut
// removed (same as the Analysis tab).
function chanceOf(key) {
  const [gameId, market, side] = key.split('|');
  // Props too: passing TDs have both sides; anytime TD only has "yes".
  const mine = bookLine(key);
  const other = OTHER_SIDE[side] ? bookLine(`${gameId}|${market}|${OTHER_SIDE[side]}`) : null;
  const implied = (a) => 1 / toDecimal(a);
  if (mine && other) return implied(mine.price) / (implied(mine.price) + implied(other.price));
  return mine ? Math.min(0.99, implied(mine.price) / 1.045) : null;
}

// "Colts -3", "Over 47.5", "Colts ML" at the book's current line.
function keyLabel(key) {
  const g = gameOf(key);
  const [, market, side] = key.split('|');
  const line = bookLine(key);
  if (isPropMarket(market)) return propText(market, side, line?.point);
  if (market === 'total') return `${side === 'over' ? 'Over' : 'Under'} ${line?.point}`;
  const team = side === 'home' ? g.homeShort : g.awayShort;
  return market === 'ml' ? `${team} ML` : `${team} ${fmtPoint(line?.point)}`;
}

// Hit chance and payout (at your stake) for a set of bets.
function priceKeys(keys) {
  let chance = 1;
  let decimal = 1;
  for (const k of keys) {
    chance *= chanceOf(k) ?? 0.5;
    decimal *= toDecimal(bookLine(k).price);
  }
  return { chance, payout: calcStake * decimal };
}

// Build a parlay's legs (opened from the bottom bar): each leg with its win
// chance, and Drop, showing what the parlay would become without it.
function builderHtml() {
  for (const key of calcKeys) if (!bookLine(key) || gameOf(key)?.started) calcKeys.delete(key);
  if (!calcKeys.size) return '';
  const keys = [...calcKeys].sort((a, b) => gameOf(a).commence.localeCompare(gameOf(b).commence));
  const result = (set) => {
    const r = priceKeys(set);
    return `<span class="b-result">→ ${chanceText(r.chance)} · ${money(r.payout)}</span>`;
  };
  const legs = keys.map((key) => {
    const disliked = reactions.legs[key] ?? [];
    const rest = keys.filter((k) => k !== key);
    return `<div class="b-leg ${disliked.length ? 'disliked' : ''}">
      <div class="b-leg-head">
        <span><b>${betLabel(keyLabel(key))}</b> <span class="muted">${fmtOdds(bookLine(key).price)}</span>${disliked.length ? `<span class="small dislike-note">👎${faces(disliked)}</span>` : ''}</span>
        <b>${chanceText(chanceOf(key))}</b>
      </div>
      ${rest.length ? `<button type="button" class="b-act drop" data-drop="${esc(key)}">✕ Drop ${result(rest)}</button>` : ''}
    </div>`;
  }).join('');
  return `<div class="card builder">
    <div class="b-head"><b>Your parlay</b>${calcFrom ? ` <span class="small muted">· copy of ${esc(calcFrom.name)}</span>` : ''}</div>
    <div class="small muted">${keys.length} leg${keys.length === 1 ? '' : 's'} · <b>${chanceText(priceKeys(keys).chance)}</b> to hit</div>
    ${legs}
  </div>`;
}

// Start Build a parlay from an existing parlay's legs.
function copyAndEdit(p) {
  calcKeys.clear();
  let skipped = 0;
  for (const l of p.legs) {
    if (bookLine(l.key) && !gameOf(l.key)?.started) calcKeys.add(l.key);
    else skipped++;
  }
  calcFrom = { id: p.id, name: p.name };
  calcOpen = true; // show the copied legs
  tab = 'picks';
  calc = true;
  render();
  notice(skipped ? `${skipped} leg${skipped === 1 ? ' was' : 's were'} left out because the game started or lost its line.` : null);
  window.scrollTo(0, 0);
}

// Small initial circles for who liked or disliked something. Two letters
// when two players share a first initial.
function initial(name) {
  const same = week.players.filter((p) => p[0].toUpperCase() === name[0].toUpperCase());
  return same.length > 1 ? name.slice(0, 2) : name[0].toUpperCase();
}
const faces = (names) => (names.length
  ? `<span class="faces">${names.map((n) => `<span class="face" title="${esc(n)}">${esc(initial(n))}</span>`).join('')}</span>` : '');

// Putting money on a parlay counts as liking it.
const likersOf = (p) => [...new Set([...(reactions.parlays[p.id] ?? []), ...Object.keys(p.stakes ?? {})])];

// Parlays that Copy & edit can start from, by id.
const editable = new Map();

// 👍 / 👎 with who picked each, and Copy & edit, on open parlays. Tap one to
// choose it (switching from the other); tap your choice again to clear it.
function reactHtml(p) {
  editable.set(p.id, p);
  const likers = likersOf(p);
  const downers = (reactions.parlayDowns[p.id] ?? []).filter((n) => !likers.includes(n));
  const liked = likers.includes(me);
  const disliked = downers.includes(me);
  const staked = me in (p.stakes ?? {});
  return `<div class="react-row">
    <span class="react-pair">
      <button type="button" class="react like ${liked ? 'on' : ''}" data-like="${esc(p.id)}" data-val="${liked ? 0 : 1}" ${staked ? 'data-staked="1"' : ''}
        aria-pressed="${liked}">👍${likers.length ? ` ${likers.length}` : ''}</button>${faces(likers)}
      <button type="button" class="react down ${disliked ? 'on' : ''}" data-down="${esc(p.id)}" data-val="${disliked ? 0 : 1}" ${staked ? 'data-staked="1"' : ''}
        aria-pressed="${disliked}">👎${downers.length ? ` ${downers.length}` : ''}</button>${faces(downers)}
    </span>
    <button type="button" class="link small edit-copy" data-edit-copy="${esc(p.id)}">✎ Copy &amp; edit</button>
  </div>`;
}

// 👎 on one leg, with who disliked it.
function dislikeHtml(l) {
  const who = reactions.legs[l.key] ?? [];
  const mine = who.includes(me);
  return `<span class="leg-react"><button type="button" class="react dislike ${mine ? 'on' : ''}" data-dislike="${esc(l.key)}" data-val="${mine ? 0 : 1}"
    title="${mine ? 'Take back your dislike' : 'Dislike this leg'}">👎</button>${faces(who)}</span>`;
}

async function react(kind, id, on) {
  try {
    reactions = { parlays: {}, parlayDowns: {}, legs: {}, ...(await api('/api/react', { method: 'POST', body: { name: me, kind, id, on } })).reactions };
  } catch (err) {
    notice(err.message);
  }
  renderParlays(true);
}

// ---- Copy picks as text ----------------------------------------------------

const ABBR = {
  cardinals: 'ARI', falcons: 'ATL', ravens: 'BAL', bills: 'BUF', panthers: 'CAR', bears: 'CHI',
  bengals: 'CIN', browns: 'CLE', cowboys: 'DAL', broncos: 'DEN', lions: 'DET', packers: 'GB',
  texans: 'HOU', colts: 'IND', jaguars: 'JAX', chiefs: 'KC', raiders: 'LV', chargers: 'LAC',
  rams: 'LAR', dolphins: 'MIA', vikings: 'MIN', patriots: 'NE', saints: 'NO', giants: 'NYG',
  jets: 'NYJ', eagles: 'PHI', steelers: 'PIT', '49ers': 'SF', seahawks: 'SEA', buccaneers: 'TB',
  titans: 'TEN', commanders: 'WAS',
};
// College teams from the server (ESPN): { fullName: { short, abbr, logo } },
// found by full name ("Ohio State Buckeyes") or school ("Ohio State").
const collegeTeams = new Map();
function addTeams(teams) {
  for (const [name, t] of Object.entries(teams)) {
    const info = { name, ...t };
    collegeTeams.set(name, info);
    if (t.short && !collegeTeams.has(t.short)) collegeTeams.set(t.short, info);
  }
}
const college = (team) => collegeTeams.get(String(team));
const abbr = (team) => (league === 'cfb'
  ? college(team)?.abbr ?? team
  : ABBR[team.split(' ').pop().toLowerCase()] ?? team.split(' ').pop());
// NFL.com's own club-logo CDN, keyed by the same abbreviations we already use;
// ESPN's logos for college.
const logoUrl = (team) => (league === 'cfb' ? college(team)?.logo : `https://static.www.nfl.com/league/api/clubs/logos/${abbr(team)}.png`);
const teamLogo = (team, cls = '') => (team && logoUrl(team) ? `<img class="team-logo ${cls}" src="${logoUrl(team)}" alt="" loading="lazy">` : '');
const dayKey = (iso) => new Date(iso).toDateString();
// The team a bet label names ("49ers ML", "Panthers +3", "Ohio State -7.5");
// null for totals and props.
const labelTeam = (label) => {
  const text = String(label ?? '');
  if (league === 'cfb') {
    const m = text.match(/^(.+) (ML|[+-]?\d+(?:\.\d+)?)$/);
    return m && college(m[1]) ? m[1] : null;
  }
  const w = text.split(' ')[0].toLowerCase();
  return ABBR[w] ? w : null;
};
// A bet label with its team's logo in front.
const betLabel = (label) => `${teamLogo(labelTeam(label), 'small')}${esc(label)}`;
// "49ers @ Falcons", each team with its logo.
const matchupHtml = (m) => shortMatchup(m).split(' @ ').map((t) => `${teamLogo(t, 'small')}${esc(t)}`).join(' @ ');

// Which day's picks to copy: today if you have picks today, otherwise the next
// day you do (Saturday copies Sunday's), otherwise the most recent day.
function copyDay() {
  const picks = submittedPicks() ?? [];
  const days = [...new Set(picks.map((p) => gameOf(p.key)?.commence).filter(Boolean).sort().map(dayKey))];
  if (!days.length) return null;
  const today = new Date().toDateString();
  const upcoming = days.filter((d) => new Date(d) >= new Date(today));
  const day = upcoming[0] ?? days[days.length - 1];
  return { day };
}

// One bet as short text, like "KC -3.5", "GB/DET O 49.5", or "JAX ML".
function betText(key, point, away, home) {
  const [, market, side] = key.split('|');
  if (isPropMarket(market)) return propText(market, side, point);
  if (market === 'total') return `${abbr(away)}/${abbr(home)} ${side === 'over' ? 'O' : 'U'} ${point}`;
  const team = abbr(side === 'home' ? home : away);
  return market === 'ml' ? `${team} ML` : `${team} ${fmtPoint(point)}`;
}

function picksText(day) {
  return (submittedPicks() ?? [])
    .map((p) => ({ p, g: gameOf(p.key) }))
    .filter(({ g }) => g && dayKey(g.commence) === day)
    .sort((a, b) => a.g.commence.localeCompare(b.g.commence))
    .map(({ p, g }) => betText(p.key, p.point, g.away, g.home))
    .join('\n');
}

// What the parlay really pays per $1: the payout entered when it was placed,
// else the estimate from its legs' odds.
function payMultiplier(p) {
  const total = Object.values(p.stakes ?? {}).reduce((sum, amt) => sum + amt, 0);
  return p.placed?.payout && total > 0 ? p.placed.payout / total : p.estDecimal ?? p.decimal;
}
// A same-game parlay without FanDuel's real payout yet: the numbers shown are
// an estimate ("≈"), with the multiplied odds as the most it could pay.
const isEstimate = (p) => !!p.sameGame && !p.placed?.payout;
const oddsText = (p) => `${isEstimate(p) ? '≈' : ''}${fmtOdds(shownOdds(p))}`;
const upTo = (p, total) => (isEstimate(p) ? ` <span class="up-to">(up to ${money(total * p.decimal)})</span>` : '');
// The builder's "$10 pays ≈ $X (profit $Y) (up to $Z)".
const calcPaysText = (stake, est, multiplied) =>
  `$${esc(stake)} pays <b>${multiplied ? '≈' : ''}${money(stake * est)}</b> (profit ${money(stake * est - stake)})`
  + (multiplied ? ` <span class="up-to">(up to ${money(stake * multiplied)})</span>` : '');
// FanDuel shows odds rounded toward zero (+301.6 -> +301).
const oddsFromMultiplier = (d) => (d >= 2 ? Math.trunc((d - 1) * 100) : Math.trunc(-100 / (d - 1)));

// Odds to show: what the sportsbook actually gave once a payout is entered.
const shownOdds = (p) => (p.placed?.payout || isEstimate(p) ? oddsFromMultiplier(payMultiplier(p)) : p.american);

// Parlays on screen, by id, for their Share buttons.
const copyable = new Map();
const copyButton = (p) => {
  copyable.set(p.id, p);
  return `<button type="button" class="share-parlay" data-share="${esc(p.id)}">Share</button>`;
};

// A link to one parlay, for the group (opening it needs a login).
const parlayLink = (p) => `${location.origin}/?${new URLSearchParams({ parlay: p.id, week: week.key, sport: league })}`;

async function shareParlay(btn) {
  const p = copyable.get(btn.dataset.share);
  if (!p) return;
  // Just the link (Messages shows it as a preview card). The title only
  // labels the share sheet; it isn't pasted.
  const url = parlayLink(p);
  // Phones: the share sheet (Messages, Copy, etc.). Elsewhere: copy the link.
  if (navigator.share) {
    try {
      await navigator.share({ title: p.name, url });
      return;
    } catch (err) {
      if (err?.name === 'AbortError') return; // closed the share sheet
    }
  }
  const ok = await copyText(url);
  btn.textContent = ok ? 'Link copied ✓' : "Couldn't copy";
  setTimeout(() => (btn.textContent = 'Share'), 1800);
}

// After following a link: scroll to that parlay and flash it.
function focusLinked() {
  if (!linked) return;
  const card = [...document.querySelectorAll('[data-parlay-id]')].find((c) => c.dataset.parlayId === linked.id);
  if (!card) notice('That parlay isn’t here anymore. It may have been deleted, or the picks behind it changed.');
  card?.scrollIntoView({ block: 'center' });
  card?.classList.add('linked');
  setTimeout(() => card?.classList.remove('linked'), 2500);
  linked = null;
  history.replaceState(null, '', location.pathname); // tidy the address bar
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // Older browsers: copy through a hidden text box.
    const box = document.createElement('textarea');
    box.value = text;
    box.setAttribute('readonly', '');
    box.style.position = 'fixed';
    box.style.opacity = '0';
    document.body.append(box);
    box.select();
    const ok = document.execCommand('copy');
    box.remove();
    return ok;
  }
}

async function copyPicks(btn) {
  const day = copyDay();
  if (!day) return;
  const ok = await copyText(picksText(day.day));
  const label = btn.textContent;
  btn.textContent = ok ? 'Copied ✓' : "Couldn't copy";
  setTimeout(() => (btn.textContent = label), 1800);
}

async function startEditing() {
  const keys = submittedPicks().map((p) => p.key);
  const locks = submittedPicks().filter((p) => p.locked).map((p) => p.key);
  try {
    ({ draft: week.draft, locks: week.draftLocks } = await api('/api/draft', { method: 'PUT', body: { name: me, keys, locks } }));
  } catch (err) {
    notice(err.message);
  }
  renderGames();
}

async function cancelEditing() {
  try {
    week.draft = (await api('/api/draft', { method: 'DELETE', body: { name: me } })).draft;
    week.draftLocks = [];
  } catch (err) {
    notice(err.message);
  }
  renderGames();
}

async function toggle(key) {
  const draft = new Set(week.draft ?? []);
  if (draft.has(key)) {
    draft.delete(key);
  } else {
    // Only one side of a bet per game (can't take both Over and Under).
    for (const k of draft) if (marketOf(k) === marketOf(key)) draft.delete(k);
    draft.add(key);
  }
  week.draft = [...draft];
  // A pick you drop takes its lock with it.
  week.draftLocks = (week.draftLocks ?? []).filter((k) => draft.has(k));
  renderGames(); // feels instant; the server confirms below
  await saveDraft();
}

// Lock or unlock one of your picks.
async function toggleLock(key) {
  const locks = new Set(week.draftLocks ?? []);
  const closing = !locks.has(key);
  if (closing) locks.add(key);
  else locks.delete(key);
  week.draftLocks = [...locks];
  justLocked = closing ? key : null;
  lockSound(closing);
  renderGames();
  await saveDraft();
}

async function saveDraft() {
  try {
    ({ draft: week.draft, locks: week.draftLocks } = await api('/api/draft', { method: 'PUT', body: { name: me, keys: week.draft, locks: week.draftLocks } }));
  } catch (err) {
    notice(err.message);
  }
  renderGames();
}

async function submit() {
  try {
    const res = await api('/api/submit', { method: 'POST', body: { name: me } });
    week.picks = res.picks;
    week.draft = null;
    week.draftLocks = [];
    if (res.dropped) notice(`${res.dropped} pick${res.dropped === 1 ? ' was' : 's were'} left out because the game already started.`);
  } catch (err) {
    notice(err.message);
  }
  renderGames();
}

// "San Francisco 49ers @ Atlanta Falcons" -> "49ers @ Falcons"
const shortMatchup = (m) => String(m).split(' @ ').map((t) => (league === 'cfb' ? college(t)?.short ?? t : t.split(' ').pop())).join(' @ ');
// A leg's matchup on its own small line under the bet.
// Under each leg, in gray, no logos: the matchup and kickoff ("BYU @ Utah ·
// Sat 3:30 PM"), then each team's score once it starts ("BYU 20 @ Utah 28 ·
// 3:27 - 4th", "... · Final"). Updated in place by the live scores.
const legLine = (gameId, matchup, t) => {
  const [away, home] = shortMatchup(matchup ?? '').split(' @ ').map(esc);
  const s = liveNow[gameId];
  const final = gameById(gameId)?.result ?? (s?.state === 'post' ? s : null);
  const scored = (r) => `${away} <b class="leg-score">${r.awayScore}</b> @ ${home} <b class="leg-score">${r.homeScore}</b>`;
  if (final) return `${scored(final)} · Final`;
  if (s?.state === 'in') return `${scored(s)} · ${esc(s.detail)}`;
  const when = t ? ` · ${new Date(t).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' })}` : '';
  return `${home ? `${away} @ ${home}` : esc(matchup ?? '')}${when}`;
};
const legMatchup = (l) => {
  const gameId = String(l.key ?? '').split('|')[0];
  const t = l.commence ?? (l.key && gameOf(l.key)?.commence) ?? '';
  return `<span data-leg-game="${esc(gameId)}" data-matchup="${esc(l.matchup ?? '')}" data-kick="${esc(t)}">${legLine(gameId, l.matchup, t)}</span>`;
};
const legSub = (l, extra = '') => `<div class="small muted leg-sub">${legMatchup(l)}${extra}</div>${legLiveHtml(l)}`;

// Note when the book's line has moved off the one the group took.
function lineMoved(s, book) {
  if (!s.current || sameLine(s.current, s)) return '';
  const pt = s.market === 'ml' ? '' : `${s.market === 'spread' ? fmtPoint(s.current.point) : s.current.point} `;
  return `<div class="lines">Line moved: ${esc(book)} now ${pt}${fmtOdds(s.current.price)}</div>`;
}

async function renderBoard() {
  $('#board').innerHTML = '<p class="muted">Loading…</p>';
  const data = await api(withWeek('/api/parlays')).catch((err) => (notice(err.message), null));
  if (!data) return;
  const done = Object.keys(week.picks);
  const waiting = week.players.filter((p) => !done.includes(p));
  const header = `<div class="card">
    <b>${done.length}</b> of ${week.players.length} have submitted.
    ${waiting.length ? `<span class="muted">${isPast() ? 'No picks from' : 'Waiting on'}: ${waiting.map(esc).join(', ')}</span>` : ''}
    ${done.length ? `<div class="small muted">A bet needs ${data.need}+ votes to count as consensus.</div>` : ''}
  </div>`;
  if (!data.tallied.length) {
    $('#board').innerHTML = header + `<div class="card muted">${isPast() ? `No picks were submitted for ${esc(week.label)}.` : 'No submitted picks yet this week.'}</div>`;
    return;
  }
  const rows = data.tallied.map((s) => `
    <div class="board-row">
      <div style="flex:1">
        <div><b>${betLabel(s.label)}</b> <span class="muted">${fmtOdds(s.price)}</span></div>
        <div class="small muted">${matchupHtml(s.matchup)} · ${s.pickers.map((p) => `${esc(p)}${isLockedBy(p, s.key) ? miniLock : ''}`).join(', ')}</div>
        ${lineMoved(s, data.book)}
        ${s.lines.length > 1 ? `<div class="lines">Submitted at different lines: ${s.lines.map((l) =>
          `${l.point === null ? '' : `${s.market === 'spread' ? fmtPoint(l.point) : l.point} `}${fmtOdds(l.price)} (${l.users.map(esc).join(', ')})`).join(' · ')}</div>` : ''}
        <div class="bar"><span style="width:${(s.pickers.length / data.voters) * 100}%"></span></div>
      </div>
      <div><b>${s.pickers.length}</b><span class="muted">/${data.voters}</span></div>
    </div>`).join('');
  $('#board').innerHTML = header + `<div class="card">${rows}</div>`;
}

// Stake box + who's in, shared by group and custom parlay cards.
function stakeHtml(p, closed) {
  const mine = p.stakes[me];
  const backers = Object.entries(p.stakes);
  const total = backers.reduce((sum, [, amt]) => sum + amt, 0);
  const form = p.placed
    ? `<p class="small"><span class="chip placed">✓ Placed</span> <span class="muted">by ${esc(p.placed.by)}, so stakes are locked.</span></p>`
    : closed
    ? '<p class="small muted">A game in this parlay has started, so it’s closed to new money.</p>'
    : `<form class="stake-form" data-parlay="${esc(p.id)}">
        <label>Your stake $
          <input name="amount" type="number" inputmode="decimal" min="0" step="1" value="${mine ?? ''}" placeholder="10">
        </label>
        <button type="submit" class="${mine ? '' : 'primary'}">${mine ? 'Update' : "I'm in"}</button>
        ${mine ? '<button type="button" class="link danger" data-act="out">Remove</button>' : ''}
      </form>`;
  return `${form}
    <div class="small muted backers">${backers.length
      ? betLine(total, total * payMultiplier(p), '', p) + whoLine(p.stakes)
      : 'Nobody is in yet'}</div>`;
}

// "$10.00 bet, pays $25.04 ($15.04 profit)", then who's in on the next line.
const betLine = (total, payout, when = '', p = null) =>
  `<b>${money(total)} bet</b>, pays ${p && isEstimate(p) ? '≈' : ''}${money(payout)}${when} (${money(payout - total)} profit)${p ? upTo(p, total) : ''}`;
const whoLine = (stakes) =>
  `<div>${Object.entries(stakes).map(([who, amt]) => `${esc(who)} ${money(amt)}`).join(' · ')}</div>`;

// "Straight bet" for one leg, else "3-leg parlay" ("3-leg custom parlay").
const betKind = (p, custom = false) => (p.legs.length === 1 ? 'Straight bet' : `${p.legs.length}-leg ${custom ? 'custom ' : ''}parlay`);

// A parlay's name, with a ✎ to rename it when it's saved (custom, or with
// money on it). While renaming, a small form takes its place.
let renamingId = null;
function titleHtml(p, editable = true) {
  if (editable && renamingId === p.id) {
    return `<form class="rename-form" data-rename="${esc(p.id)}">
      <input name="parlayName" maxlength="40" value="${esc(p.name)}" aria-label="Parlay name">
      <button type="submit" class="primary">Save</button>
      <button type="button" class="link small" data-rename-cancel>Cancel</button>
    </form>`;
  }
  return `<h3>${esc(p.name)}${editable ? ` <button type="button" class="link rename" data-rename-start="${esc(p.id)}" title="Rename" aria-label="Rename">✎</button>` : ''}</h3>`;
}
const rerenderParlayTab = () => (tab === 'slip' ? renderSlip(true) : renderParlays(true));

// Parlays with money on them whose games have started but aren't decided:
// legs that finished get a check or X; no more stakes can go in.
// "Delete" for a parlay nobody placed (the bet never got in). Placed ones
// can't be deleted.
function deleteHtml(p, inline = false) {
  if (p.placed) return '';
  const btn = `<button type="button" class="link small danger" data-delete="${esc(p.id)}" data-name="${esc(p.name)}">Delete</button>`;
  return inline ? btn : `<div class="delete-row"><span class="small muted">Never placed?</span> ${btn}</div>`;
}

function inPlayHtml(data) {
  if (!data.inPlay?.length) return '';
  const cards = data.inPlay.map((p) => {
    return `<div class="card parlay ${p.custom ? 'custom' : ''}" data-parlay-id="${esc(p.id)}">
      <div class="head">
        <div>${p.placed ? '<span class="chip placed">✓ Placed</span>' : '<span class="chip pending">Not placed</span>'}
          ${titleHtml(p, !isPast())}<div class="small muted">${betKind(p, p.custom)}</div></div>
        <div class="odds-col"><div class="odds">${oddsText(p)}</div>${copyButton(p)}</div>
      </div>
      <ul class="graded-legs">${p.legs.map((l) => `<li>${gradeMark(l.grade) || '<span class="mark">·</span>'}<span><b>${betLabel(l.label)}</b> <span class="muted">${fmtOdds(l.price)}</span>${legSub(l)}</span></li>`).join('')}</ul>
      <div class="small muted backers">${betLine(p.total, p.payout, ' if it hits', p)}${whoLine(p.stakes)}</div>
      ${deleteHtml(p)}
    </div>`;
  }).join('');
  return `<h3 class="section">In play</h3>${cards}`;
}

// Parlays with money on them that are decided: result badge, leg marks,
// and what came back. Grayed out at the bottom of the Parlays tab.
function settledHtml(data) {
  if (!data.settled?.length) return '';
  const cards = data.settled.map((p) => {
    const back = p.status === 'won' ? `paid ${money(p.returned)} (${money(p.returned - p.total)} profit)` : p.status === 'push' ? 'refunded' : 'paid $0.00';
    return `<div class="card parlay done ${p.status}" data-parlay-id="${esc(p.id)}">
      <div class="head">
        <div>${statusChip(p.status, p.returned, p.total)}${titleHtml(p, !isPast())}<div class="small muted">${betKind(p)}</div></div>
        <div class="odds-col"><div class="odds">${oddsText(p)}</div>${copyButton(p)}</div>
      </div>
      <ul class="graded-legs">${p.legs.map((l) => `<li>${gradeMark(l.grade)}<span><b>${betLabel(l.label)}</b> <span class="muted">${fmtOdds(l.price)}</span>${legSub(l)}</span></li>`).join('')}</ul>
      <div class="small muted backers"><b>${money(p.total)} bet</b>, ${back}${whoLine(p.stakes)}</div>
      ${deleteHtml(p)}
    </div>`;
  }).join('');
  return `<h3 class="section">Completed</h3>${cards}`;
}

// More than half the group.
const majority = () => Math.floor(week.players.length / 2) + 1;

function customHtml(data) {
  const cards = data.custom.map((p) => `
    <div class="card parlay custom" data-parlay-id="${esc(p.id)}">
      <div class="head">
        <div>${likersOf(p).length >= majority() ? '<span class="badge">Group\'s pick</span>' : ''}
          ${titleHtml(p)}<div class="small muted">${betKind(p, true)}${p.sameGame ? ' · same-game' : ''}${p.basedOn ? ` · based on ${esc(p.basedOn)}` : ''}</div></div>
        <div class="odds-col"><div class="odds">${oddsText(p)}</div>${copyButton(p)}</div>
      </div>
      <ul class="legs">${p.legs.map((l) => `<li><span><b>${betLabel(l.label)}</b> <span class="muted">${fmtOdds(l.price)}</span>${legSub(l)}${lineMoved(l, data.book)}</span>${p.started ? '' : dislikeHtml(l)}</li>`).join('')}</ul>
      <div class="stats"><span>$10.00 pays <b>${isEstimate(p) ? '≈' : ''}${money(10 * payMultiplier(p))}</b>${upTo(p, 10)}</span></div>
      ${p.started ? '' : reactHtml(p)}
      ${stakeHtml(p, p.started)}
    </div>`).join('');
  return `<div class="section-head">
      <h3 class="section">Custom parlays</h3>
      <button type="button" class="primary" id="build-custom">+ Build your own</button>
    </div>
    ${cards || '<div class="card muted small">No open custom parlays right now. Build one with any bets you like, and the others can join in.</div>'}`;
}

// After a tap (stake, 👍/👎), pass quiet: keep what's on screen until the
// update arrives and stay where you were, instead of jumping to the top.
async function renderParlays(quiet = false) {
  const y = window.scrollY;
  if (!quiet) $('#parlays').innerHTML = '<p class="muted">Building…</p>';
  const data = await api(withWeek('/api/parlays')).catch((err) => (notice(err.message), null));
  if (!data) return;
  reactions = { parlays: {}, parlayDowns: {}, legs: {}, ...data.reactions };
  $('#parlays-hint').hidden = isPast();
  if (isPast()) {
    // A past week: just the parlays that had money on them, and how they did.
    const html = inPlayHtml(data) + settledHtml(data);
    $('#parlays').innerHTML = html || `<div class="card muted">Nobody put money on a parlay in ${esc(week.label)}.</div>`;
    focusLinked();
    if (quiet) window.scrollTo(0, y);
    return;
  }

  let html = customHtml(data) + inPlayHtml(data) + '<h3 class="section">Suggested parlays</h3>';
  if (!data.voters) {
    html += '<div class="card muted">Nobody has submitted picks yet.</div>';
  } else if (!data.options.length) {
    html += `<div class="card">
      <b>Not enough agreement yet.</b>
      <p class="muted">Parlays need at least 2 games where ${data.need}+ of the ${data.voters} who submitted agree.
      Right now there ${data.consensus.length === 1 ? 'is 1 such bet' : `are ${data.consensus.length}`}.</p>
    </div>`;
  }

  html += data.options.map((p) => {
    // A majority liking it (money counts as a like) makes it the group's pick.
    const groupPick = likersOf(p).length >= majority();
    return `
    <div class="card parlay ${groupPick ? 'group-pick' : ''}" data-parlay-id="${esc(p.id)}">
      <div class="head">
        <div>
          ${groupPick ? '<span class="badge">Group\'s pick</span>' : ''}
          ${titleHtml(p, Object.keys(p.stakes).length > 0)}<div class="small muted">${esc(p.blurb)}</div>
        </div>
        <div class="odds-col"><div class="odds">${oddsText(p)}</div>${copyButton(p)}</div>
      </div>
      <ul class="legs">${p.legs.map((l) => `<li><span><b>${betLabel(l.label)}</b> <span class="muted">${fmtOdds(l.price)}</span>${legSub(l, ` · ${l.pickers.length}/${data.voters} picked`)}${lineMoved(l, data.book)}</span>${dislikeHtml(l)}</li>`).join('')}</ul>
      <div class="stats">
        <span>${money(p.stake)} pays <b>${money(p.payout)}</b></span>
        <span>Hit chance ~<b>${pct(p.hitProb)}</b></span>
        <span class="${p.ev < 0 ? 'ev-bad' : ''}">Est. return ${p.ev >= 0 ? '+' : ''}${(p.ev * 100).toFixed(1)}%</span>
      </div>
      ${reactHtml(p)}
      ${stakeHtml(p, false)}
    </div>`;
  }).join('');

  if (data.almost.length) {
    html += `<div class="card"><b>One vote away</b>
      <p class="small muted">These would join the consensus with one more pick:</p>
      <ul>${data.almost.map((s) => `<li>${betLabel(s.label)} <span class="muted">${fmtOdds(s.price)} · ${s.pickers.map(esc).join(', ')}</span></li>`).join('')}</ul>
    </div>`;
  }


  html += settledHtml(data);

  html += `<p class="small muted">Payouts use the lines at the time each pick was submitted${data.book ? `, which can drift from ${esc(data.book)}'s current lines` : ''}, so double-check them in your sportsbook before you bet.
    Hit chance is a rough estimate that removes a typical book margin. A negative expected return is the house edge,
    and parlays stack it on every leg.</p>`;
  $('#parlays').innerHTML = html;
  focusLinked();
  if (quiet) window.scrollTo(0, y);
}

const gradeMark = (g) => ({ win: '<span class="mark win">✓</span>', loss: '<span class="mark loss">✗</span>', push: '<span class="mark push">P</span>' })[g] ?? '';
const signed = (n) => `${n > 0 ? '+' : n < 0 ? '−' : ''}${money(Math.abs(n))}`;
const netClass = (n) => (n > 0.004 ? 'pos' : n < -0.004 ? 'neg' : '');

function statusChip(status, returned, total) {
  if (!status || status === 'pending') return '';
  const text = { won: `Won ${money(returned)}`, lost: 'Lost', push: 'Push (refunded)' }[status];
  return `<span class="chip ${status}">${text}</span>`;
}

// " · Props 2-1" once anyone has a graded prop (older stats have none).
const propsRec = (r) => (r && r.win + r.loss + r.push ? ` · Props ${recordText(r)}` : '');

// A small gold padlock for marking locks in lists.
const miniLock = '<span class="mini-lock" title="Locked pick"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7.5 11V8a4.5 4.5 0 0 1 9 0v3" fill="none" stroke="url(#gold)" stroke-width="2.6" stroke-linecap="round"/><rect x="4.5" y="10.5" width="15" height="11" rx="2.5" fill="url(#gold)"/></svg></span>';

function recordText(r) {
  const decided = r.win + r.loss;
  const pctText = decided ? ` (${Math.round((r.win / decided) * 100)}%)` : '';
  return `${r.win}-${r.loss}${r.push ? `-${r.push}` : ''}${pctText}`;
}

async function renderStats() {
  $('#stats').innerHTML = '<p class="muted">Loading…</p>';
  const byWeek = statsScope === 'week';
  const data = await api(byWeek ? `/api/stats?week=${week.key}` : '/api/stats').catch((err) => (notice(err.message), null));
  if (!data) return;
  // All season, or just the week picked in the header.
  const scope = `<div class="mode-switch" id="stats-scope">
      <button type="button" data-scope="week" class="${byWeek ? 'active' : ''}">${isPast() ? esc(week.label) : 'Current week'}</button>
      <button type="button" data-scope="season" class="${byWeek ? '' : 'active'}">All season</button>
    </div>`;
  if (!data.weeks.length) {
    $('#stats').innerHTML = scope + `<div class="card muted">${byWeek
      ? `Nothing to show for ${esc(week.label)} yet: no picks or parlays.`
      : 'No history yet. Stats show up once games people picked have finished.'}</div>`;
    return;
  }
  const pr = data.parlays;
  const people = [...data.players].sort((a, b) => b.net - a.net);
  const money_ = `<div class="card"><h3>${byWeek ? `${esc(week.label)} money` : 'Season money'}</h3>
    <p class="small muted">Parlays placed at the sportsbook that have been decided. Net = paid back minus staked. Bets never marked placed don't count.</p>
    <table class="slip">
      <thead><tr><th>Who</th><th class="num">Staked</th><th class="num">Paid back</th><th class="num">Net</th></tr></thead>
      <tbody>${people.map((p) => `<tr><td>${esc(p.name)}${p.inPlay ? `<div class="small muted">${money(p.inPlay)} in play</div>` : ''}</td>
        <td class="num">${money(p.staked)}</td><td class="num">${money(p.returned)}</td>
        <td class="num ${netClass(p.net)}">${signed(p.net)}</td></tr>`).join('')}</tbody>
      <tfoot><tr><th>Group</th><th class="num">${money(pr.staked)}</th><th class="num">${money(pr.returned)}</th>
        <th class="num ${netClass(pr.net)}">${signed(pr.net)}</th></tr></tfoot>
    </table></div>`;

  const parlayCard = `<div class="card"><h3>Group parlays</h3>
    <div class="statline">
      <div><b>${pr.won}-${pr.lost}${pr.push ? `-${pr.push}` : ''}</b><span>record</span></div>
      <div><b>${pr.won + pr.lost ? Math.round((pr.won / (pr.won + pr.lost)) * 100) : 0}%</b><span>hit rate</span></div>
      <div><b class="${netClass(pr.net)}">${signed(pr.net)}</b><span>net</span></div>
      ${pr.pending ? `<div><b>${pr.pending}</b><span>still live</span></div>` : ''}
    </div></div>`;

  const c = data.consensus;
  const winPct = (r) => (r.win + r.loss ? r.win / (r.win + r.loss) : 0);
  // Everyone's picks added together.
  const addUp = (get) => data.players.reduce((t, p) => {
    const r = get(p);
    return { win: t.win + r.win, loss: t.loss + r.loss, push: t.push + r.push };
  }, { win: 0, loss: 0, push: 0 });
  const all = addUp((p) => p.picks);
  const sumRec = (m) => addUp((p) => p.byMarket[m]);
  const allNet = data.players.reduce((t, p) => t + p.flatNet, 0);
  // Win % leaves pushes out, like the records under each name.
  const pctCell = (r) => `<td class="num">${r.win + r.loss ? `${Math.round(winPct(r) * 100)}%` : '–'}</td>`;
  const wlp = (r) => `<td class="num">${r.win}</td><td class="num">${r.loss}</td><td class="num">${r.push}</td>${pctCell(r)}`;
  const picksCard = `<div class="card"><h3>Pick records</h3>
    <p class="small muted">Every submitted pick, graded win, loss, or push. "$10 a pick" is what you'd be up or down betting $10 on each one by itself.</p>
    <table class="slip">
      <thead><tr><th>Who</th><th class="num">W</th><th class="num">L</th><th class="num">P</th><th class="num">Win %</th><th class="num">$10 a pick</th></tr></thead>
      <tbody>${[...data.players].sort((a, b) => winPct(b.picks) - winPct(a.picks) || b.picks.win - a.picks.win).map((p) => `<tr>
        <td>${esc(p.name)}<div class="small muted">ATS ${recordText(p.byMarket.spread)} · Totals ${recordText(p.byMarket.total)} · ML ${recordText(p.byMarket.ml)}${propsRec(p.byMarket.props)}</div></td>
        ${wlp(p.picks)}<td class="num ${netClass(p.flatNet)}">${signed(p.flatNet)}</td></tr>`).join('')}</tbody>
      <tfoot>
        <tr><th>All of us<div class="small muted">ATS ${recordText(sumRec('spread'))} · Totals ${recordText(sumRec('total'))} · ML ${recordText(sumRec('ml'))}${propsRec(sumRec('props'))}</div></th>
          ${wlp(all)}<th class="num ${netClass(allNet)}">${signed(allNet)}</th></tr>
        <tr><th>Group consensus<div class="small muted">Bets most of you agreed on</div></th>${wlp(c)}<th class="num ${netClass(c.flatNet)}">${signed(c.flatNet)}</th></tr>
      </tfoot>
    </table></div>`;

  // Locks: the picks people were sure of, and how those went.
  const lockers = data.players.filter((p) => p.locks.win + p.locks.loss + p.locks.push + p.locks.pending);
  const allLocks = addUp((p) => p.locks);
  const allLockNet = data.players.reduce((t, p) => t + p.lockNet, 0);
  const locksCard = `<div class="card"><h3>${miniLock} Locked picks</h3>
    <p class="small muted">Picks marked as locks: the ones you were sure of. Same grading as above.</p>
    ${lockers.length ? `<table class="slip">
      <thead><tr><th>Who</th><th class="num">W</th><th class="num">L</th><th class="num">P</th><th class="num">Win %</th><th class="num">$10 a lock</th></tr></thead>
      <tbody>${[...lockers].sort((a, b) => winPct(b.locks) - winPct(a.locks) || b.locks.win - a.locks.win).map((p) => `<tr>
        <td>${esc(p.name)}<div class="small muted">${recordText(p.locks)}${p.locks.pending ? ` · ${p.locks.pending} still to play` : ''}</div></td>
        ${wlp(p.locks)}<td class="num ${netClass(p.lockNet)}">${signed(p.lockNet)}</td></tr>`).join('')}</tbody>
      <tfoot><tr><th>All of us</th>${wlp(allLocks)}<th class="num ${netClass(allLockNet)}">${signed(allLockNet)}</th></tr></tfoot>
    </table>` : '<p class="small muted">No locks yet. Tap the padlock on a pick you\'re sure of.</p>'}
  </div>`;

  const weeks = data.weeks.map((w, i) => {
    const parlays = w.parlays.map((p) => `<div class="hist-parlay">
        <div class="head"><b>${esc(p.name)} ${fmtOdds(p.american)}</b> ${statusChip(p.status, p.returned, p.total) || '<span class="chip pending">Live</span>'}</div>
        <ul>${p.legs.map((l) => `<li>${gradeMark(l.grade)}${betLabel(l.label)} <span class="muted">${fmtOdds(l.price)}</span></li>`).join('')}</ul>
        <div class="small muted">${Object.entries(p.stakes).map(([who, amt]) => `${esc(who)} ${money(amt)}`).join(' · ')} · ${money(p.total)} total</div>
      </div>`).join('') || '<p class="small muted">No parlays placed.</p>';
    const picks = Object.entries(w.picks).map(([who, rows]) => `<div class="hist-picks"><b>${esc(who)}</b>
        <ul>${rows.map((r) => `<li>${gradeMark(r.grade)}${betLabel(r.label)} <span class="muted">${fmtOdds(r.price)}</span>${r.locked ? miniLock : ''}</li>`).join('')}</ul></div>`).join('');
    return `<details class="card week" ${i === 0 ? 'open' : ''}>
      <summary><b>${esc(w.label)}</b> <span class="muted small">${w.parlays.length} parlay${w.parlays.length === 1 ? '' : 's'}</span>
        <span class="num ${netClass(w.net)}">${w.parlays.some((p) => p.status !== 'pending') ? signed(w.net) : ''}</span></summary>
      <h4>Parlays</h4>${parlays}
      <h4>Picks</h4><div class="hist-grid">${picks || '<p class="small muted">No picks submitted.</p>'}</div>
    </details>`;
  }).join('');

  $('#stats').innerHTML = scope + parlayCard + money_ + picksCard + locksCard
    + `<h3 class="section">${byWeek ? 'Picks and parlays' : 'Week by week'}</h3>` + weeks;
}

// ---- Heat map (beta) ---------------------------------------------------------
// One game's matchups from the depth charts: each team's offense against the
// other's defense, unit by unit. Each square is who would line up there, in
// green for a starter, yellow for a backup, red for third string or deeper.

let heatGame = null; // the game shown
// 'position' (rows by position group) or 'field' (lined up as at the snap).
let heatView = storage.get('heatView') === 'field' ? 'field' : 'position';
let heatShown = null; // { g, data } last drawn, to redraw on a view switch
// Offense rows top to bottom (QB, RB, WR/TE, OL), each with the defense
// unit across from it: none across from the QB, linebackers across from the
// backs. `slots` picks this row's squares out of the server's unit.
const HEAT_UNITS = [
  { o: 'back', oLabel: 'QB', slots: (s) => s.slot === 'qb', d: null },
  { o: 'back', oLabel: 'RB', slots: (s) => s.slot !== 'qb', d: 'back', dLabel: 'LB' },
  { o: 'pass', oLabel: 'WR/TE', d: 'pass', dLabel: 'DB' },
  { o: 'line', oLabel: 'OL', d: 'line', dLabel: 'DL' },
];
const HEAT_LEVELS = ['Nobody healthy', 'Starter', 'Backup', '3rd string or deeper'];

// How the player got the job, from every week's snap counts this season.
const HEAT_TAGS = { fillin: 'Fill-in', earned: 'Earned ↑', trade: 'Trade', new: 'New', back: 'Back', part: 'Part-time' };
const weekList = (weeks) => (weeks.length > 1 ? `Weeks ${weeks[0]}–${weeks[weeks.length - 1]}` : `Week ${weeks[0]}`);
const listText = (items) => (items.length > 1 ? `${items.slice(0, -1).join(', ')} and ${items.at(-1)}` : items[0] ?? '');
function historyText(h) {
  if (!h) return null;
  const who = (name, status) => `${name}${status ? ` (${status})` : ''}`;
  const since = h.since ? ` since Week ${h.since}` : '';
  const text = {
    week1: !h.since ? 'Starter' : h.missed?.length ? `Starter again since Week ${h.since} (missed ${weekList(h.missed)})` : `Starter every game since Week ${h.since}`,
    back: h.missed?.length ? `Back this week after missing ${weekList(h.missed)}` : 'Back this week',
    fillin: h.deep >= 2 && h.ahead?.length >= 2
      ? `Deep fill-in: ${listText(h.ahead.map((p) => who(p.name, p.status)))} would all play ahead of him`
      : `Filling in for ${who(h.replaced, h.replacedStatus)}${since}`,
    earned: `Took the job from ${h.replaced}${since}. He's healthy${h.replacedRecent != null ? ` and down to ${h.replacedRecent}% of snaps` : ''}`,
    trade: `Traded in: played for ${h.from} earlier this season`,
    new: h.replacedGone ? `Took over for ${h.replaced}${since}. He's no longer on the team` : `New starter${since}`,
    part: 'Listed as a starter, but playing well under half the snaps',
  }[h.tag];
  const recent = h.recent != null ? `${h.recent}% of snaps the last 3 games` : null;
  return { text, recent };
}

// Each week's share of snaps as a tiny bar: bright at half the snaps or more,
// dim under half, a dot where he didn't play.
// Back this week: two circling arrows in a pulsing badge.
const backBadge = (cls = '') => `<span class="back-badge${cls}" title="Back this week"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M19.5 10A8 8 0 0 0 5.6 6.6M4.5 14a8 8 0 0 0 13.9 3.4"/><path d="M5 2.5v4.5h4.5M19 21.5V17h-4.5"/></svg></span>`;

const snapBars = (timeline) => (timeline?.length
  ? `<span class="heat-weeks" aria-hidden="true">${timeline.map((t) => (t.pct == null ? '<i class="none"></i>'
    : `<i class="${t.pct >= 50 ? 'hi' : 'lo'}" style="height:${Math.max(8, t.pct)}%"></i>`)).join('')}</span>`
  : '');

// Green, yellow, or red. ESPN often moves a backup to the top of the depth
// chart once the starter goes on IR, so anyone filling in for a hurt starter
// counts as a backup (yellow) even when listed first.
// Two or more spots short of full strength is a deep fill-in: red.
const heatLevel = (s) => (!s.name ? 0 : s.history?.tag === 'fillin' ? Math.max(Math.min(s.rank, 3), s.history.deep >= 2 ? 3 : 2) : Math.min(s.rank, 3));

// The squares on the page, by index, for their pop-up details.
let heatSquares = [];

// A square's details, shown on hover (or a long press on phones): who, how
// deep, how he got the job, and each week's snaps as a little chart.
// Age, then height and weight (ESPN's "6' 2\"" and "215 lbs"), on one line.
function bioLine(c = {}) {
  const bio = [];
  if (c.born) bio.push(`Age ${((Date.now() - new Date(c.born)) / (365.2425 * 864e5)).toFixed(1)}`);
  if (c.height) bio.push(esc(c.height.replace(/' /, "'")));
  if (c.weight) bio.push(esc(c.weight));
  return bio.length ? `<div class="back-age">${bio.join(' · ')}</div>` : '';
}

function heatDetails(s) {
  const { text, recent } = historyText(s.history) ?? {};
  const rows = [
    text,
    recent,
    s.extra && `${s.extra.nth} by snaps this season: ${s.extra.season}%`,
    s.lbRole?.why && `${s.lbRole.label}: ${s.lbRole.why.replace(/^Per/, 'per')}`,
    s.status && `Injury status: ${s.status}`,
    ...s.skipped.map((p) => `${p.name} is ${p.status}`),
  ].filter(Boolean);
  const weeks = s.history?.timeline ?? [];
  const chart = weeks.length ? `<div class="pop-snaps" aria-label="Snaps by week">${weeks.map((t) => `<div class="pop-wk">
      <span class="pop-pct">${t.pct == null ? '–' : t.pct}</span>
      <span class="pop-bar">${t.pct == null ? '<i class="none"></i>' : `<i class="${t.pct >= 50 ? 'hi' : 'lo'}" style="height:${Math.max(6, t.pct)}%"></i>`}</span>
      <span class="pop-wkn">${t.week}</span></div>`).join('')}</div>
    <div class="pop-caption">% of snaps by week</div>` : '';
  const streak = s.streak && STREAK[s.streak.kind] ? `<div class="pop-row pop-streak streak-${s.streak.kind}">${STREAK[s.streak.kind].icon} ${esc(streakText(s.streak))}</div>` : '';
  return `${popTop(s)}
    ${bioLine(s.card)}
    ${streak}
    ${rows.map((r) => `<div class="pop-row">${esc(r)}</div>`).join('')}
    ${chart}`;
}

// A player's headshot in a white circle with a blue ring (empty if there's
// no photo, or it doesn't load).
const playerPhoto = (url, cls = '') => `<span class="photo-ring ${cls}" aria-hidden="true">${url ? `<img src="${esc(url)}" alt="" loading="lazy" referrerpolicy="no-referrer">` : ''}</span>`;
document.addEventListener('error', (e) => {
  if (e.target.matches?.('.photo-ring img')) e.target.remove();
}, true);

// The top of both sides of the card: position, name and college, then
// starter or backup and how he got the job.
function popTop(s) {
  const level = heatLevel(s);
  const note = s.rank > 3 ? ` (#${s.rank} on the depth chart)` : s.rank === 1 && level === 2 ? ' (listed first, filling in)' : '';
  const tag = HEAT_TAGS[s.history?.tag];
  return `<div class="pop-top">${s.name ? playerPhoto(s.card?.photo, 'pop-photo') : ''}<div class="pop-top-text"><div class="pop-head">
      <span class="pop-pos">${esc(s.pos)}</span>
      <span class="pop-name">${esc(s.name ?? 'Nobody healthy')}</span>
      ${s.history?.tag === 'back' ? backBadge(' in-key') : ''}
      ${s.college ? `<span class="pop-college" title="${esc(s.college.name)}"><img src="${esc(s.college.logo)}" alt="" loading="lazy">${esc(s.college.abbrev)}</span>` : ''}
      ${s.status === 'Questionable' ? '<span class="heat-tag">Q</span>' : ''}
    </div>
    <div class="pop-level">${HEAT_LEVELS[level]}${esc(note)}${s.rookie ? ' <span class="rookie in-key" title="Rookie">R</span>' : ''}${tag ? ` <span class="heat-how how-${s.history.tag}">${tag}</span>` : ''}${lbRoleChip(s.lbRole)}</div></div></div>`;
}

// What kind of linebacker: rush, thumper, coverage or plain off-ball.
function lbRoleChip(r) {
  return r ? ` <span class="lb-role lb-${esc(r.kind)}" title="${esc(r.why)}">${esc(r.label)}</span>` : '';
}

// The back of the card: yards by game, injuries that cost games this
// season, honors (All-Pro teams, awards), and this season's stat leaders.
const times = (n) => (n > 1 ? `<span class="honor-x">${n}X</span>` : '');
const MED_BADGE = '<span class="med-badge" aria-hidden="true"><svg viewBox="0 0 16 16"><path d="M6 2.5h4v3.5h3.5v4H10v3.5H6V10H2.5V6H6z"/></svg></span>';
const AWARD_ORDER = ['MVP', 'SB MVP', 'OPOY', 'DPOY', 'OROY', 'DROY'];
function heatBack(s) {
  const c = s.card ?? {};
  const lines = [];
  // Yards in each of the team's last 7 games, drawn like the snap chart on
  // the front: bars scaled to his best game, a dot where he had none.
  if (c.yards) {
    const top = Math.max(...c.yards.games.map((g) => g.yds ?? 0), 1);
    lines.push(`<div class="pop-snaps back-yards" aria-label="${esc(c.yards.label)} yards by week">${c.yards.games.map((g) => `<div class="pop-wk">
      <span class="pop-pct">${g.yds == null ? '–' : g.yds}</span>
      <span class="pop-bar">${g.yds == null ? '<i class="none"></i>' : `<i class="hi" style="height:${Math.max(6, Math.round((Math.max(g.yds, 0) / top) * 100))}%"></i>`}</span>
      <span class="pop-wkn">${g.week}</span></div>`).join('')}</div>
    <div class="pop-caption">${esc(c.yards.label)} yds by week</div>`);
  }
  // Injuries: one medical badge per kind, with the games each stretch cost.
  if (c.injuries?.length) {
    lines.push(`<div class="back-row">${c.injuries.map((i) => `<span class="back-item" title="${esc(i.type)}: missed ${i.weeks.join(' + ')} game${i.weeks.reduce((a, b) => a + b, 0) === 1 ? '' : 's'}${i.out ? ', still out' : ''}">${MED_BADGE}${esc(i.type)} · ${i.weeks.map((w) => `${w} wk${w === 1 ? '' : 's'}`).join(', ')}${i.out ? ' (out)' : ''}</span>`).join('')}</div>`);
  }
  // Honors: All-Pro first teams and awards, how many times, with the years on hover.
  const honors = [];
  if (c.ap?.length) honors.push(`<span class="back-item" title="AP first-team All-Pro: ${c.ap.join(', ')}"><span class="honor honor-ap">AP All-Pro</span>${times(c.ap.length)}</span>`);
  if (c.nflpa?.length) honors.push(`<span class="back-item" title="NFLPA Players’ All-Pro first team: ${c.nflpa.join(', ')}"><span class="honor honor-nflpa">NFLPA All-Pro</span>${times(c.nflpa.length)}</span>`);
  const won = new Map();
  for (const a of c.awards ?? []) won.set(a.award, [...(won.get(a.award) ?? []), a.season]);
  for (const award of AWARD_ORDER.filter((a) => won.has(a))) {
    const seasons = won.get(award);
    const badge = award === 'MVP' ? '<span class="honor-mvp">MVP</span>' : `<span class="honor honor-award">${award}</span>`;
    honors.push(`<span class="back-item" title="${award}: ${seasons.join(', ')}">${badge}${times(seasons.length)}</span>`);
  }
  if (honors.length) lines.push(`<div class="back-row">${honors.join('')}</div>`);
  // Stat leaders: this season's top 10.
  if (c.ranks?.length) {
    lines.push(`<div class="back-label">This season</div><div class="back-row">${c.ranks.map((r) => `<span class="stat-rank${r.rank === 1 ? ' lead' : ''}">${r.tied ? 'T-' : '#'}${r.rank} ${esc(r.stat)} <span class="muted">${r.value}</span></span>`).join('')}</div>`);
  }
  return `${popTop(s)}<div class="pop-back-body">${lines.join('')}</div>`;
}

function heatSquare(s) {
  const level = heatLevel(s);
  const i = heatSquares.push(s) - 1;
  // Back this week shows as a badge in the corner instead of a tag.
  const back = s.history?.tag === 'back';
  const tag = back ? null : HEAT_TAGS[s.history?.tag];
  return `<div class="heat-sq heat-${level}" data-i="${i}" tabindex="0" aria-label="${esc(`${s.pos}: ${s.name ?? 'nobody healthy'}, ${HEAT_LEVELS[level]}`)}">
    <span class="heat-pos">${esc(s.pos)}</span>
    <span class="heat-name">${esc(s.name ? shortName(s.name) : '—')}</span>
    ${tag ? `<span class="heat-how how-${s.history.tag}">${tag}</span>` : ''}
    ${snapBars(s.history?.timeline)}
    ${back ? backBadge() : ''}
    ${s.rookie ? '<span class="rookie" title="Rookie">R</span>' : ''}
    ${s.status === 'Questionable' ? '<span class="heat-tag">Q</span>' : ''}
    ${streakBadge(s.streak)}
  </div>`;
}

// On fire (top 10 at his position 2 games running on offense, 3 on defense)
// or ice cold (bottom
// 10), in the square's top-left corner.
const STREAK = { hot: { icon: '🔥', label: 'On fire', where: 'top 10' }, cold: { icon: '❄️', label: 'Ice cold', where: 'bottom 10' } };
const streakBadge = (st, cls = '') => (st && STREAK[st.kind] ? `<span class="heat-streak streak-${st.kind}${cls}" title="${esc(streakText(st))}" aria-label="${STREAK[st.kind].label}">${STREAK[st.kind].icon}</span>` : '');
function streakText(st) {
  const k = STREAK[st.kind];
  const ol = st.metric === 'sack rate allowed';
  const games = st.games.map((g) => `#${g.rank} of ${g.of} (${g.value}${ol ? '%' : ''})`).join(', ');
  if (ol) return `Line ${k.label.toLowerCase()}: ${k.where} of all teams in sack rate allowed, ${st.games.length} games straight: ${games}`;
  return `${k.label}: ${k.where} in ${st.metric}, ${st.games.length} games straight: ${games}`;
}

// How many spots a side is filling below its starters, and how its starters
// got there.
function heatSummary(side) {
  // The RB2, TE2 and WR4 squares are backups by design, so they aren't counted.
  const slots = Object.values(side).flat().filter((s) => !s.extra);
  const backups = slots.filter((s) => heatLevel(s) === 2).length;
  const deep = slots.filter((s) => heatLevel(s) !== 1 && heatLevel(s) !== 2).length;
  const depth = !backups && !deep ? 'All starters'
    : [backups && `${backups} backup${backups === 1 ? '' : 's'}`, deep && `${deep} 3rd string or deeper`].filter(Boolean).join(' · ') + ' in';
  const how = [['fillin', 'fill-in'], ['earned', 'earned'], ['trade', 'trade'], ['new', 'new'], ['back', 'back'], ['part', 'part-time']]
    .map(([tag, label]) => [slots.filter((s) => s.history?.tag === tag).length, label])
    .filter(([n]) => n).map(([n, label]) => `${n} ${label}`).join(', ');
  return how ? `${depth} (${how})` : depth;
}

// A group's health next to its label: how many of its spots (RB2, TE2 and
// WR4 included) are filled by backups, and how many are rookies (only from
// 2 up: one rookie in a group is normal). Green is safe, then yellow, red,
// and a glistening red one past red.
// Each group turns yellow and red at its own count (2 and 3 unless listed).
const ALERT_AT = { OL: [2, 3], 'WR/TE': [3, 4], QB: [1, 1], RB: [1, 2] };
const alertLevel = (n, [yellow, red] = [2, 3]) => (n > red ? 4 : n === red ? 3 : n >= yellow ? 2 : 1);
function groupHealth(slots, label) {
  const backups = slots.filter((s) => heatLevel(s) !== 1).length;
  const rookies = slots.filter((s) => s.rookie).length;
  const health = `<span class="group-alert alert-${alertLevel(backups, ALERT_AT[label])}" title="${backups} of ${slots.length} spots filled by backups">
    <span class="group-word">Health</span> ${backups}/${slots.length} backup${backups === 1 ? '' : 's'}</span>`;
  const young = rookies >= 2 ? `<span class="group-alert alert-${alertLevel(rookies)}" title="${rookies} of ${slots.length} players are rookies">
    <span class="rookie in-key">R</span> ${rookies}/${slots.length} rookie${rookies === 1 ? '' : 's'}</span>` : '';
  return health + young;
}

// Game-day weather at the stadium, 3 hours before kickoff to 4 after: one
// column per hour (kickoff's outlined), with sky, temperature, wind and the
// chance of rain. Wind of 15 mph or more turns yellow, 20 or more red, since
// it's what moves totals and kicking. Domes just say so.
const WX_ICONS = [[0, '☀️', '🌙'], [2, '⛅', '☁️'], [3, '☁️'], [48, '🌫️'], [57, '🌦️'], [67, '🌧️'], [77, '🌨️'], [82, '🌧️'], [86, '🌨️'], [99, '⛈️']];
const wxIcon = (code, day) => {
  const row = WX_ICONS.find(([max]) => code <= max) ?? WX_ICONS.at(-1);
  return day || !row[2] ? row[1] : row[2];
};
const wxWind = (mph) => (mph >= 20 ? 'wx-max' : mph >= 15 ? 'wx-hi' : '');
const DOME_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 18h18M5 18a7 7 0 0 1 14 0M12 11v7M8.2 12.2 9.5 18M15.8 12.2 14.5 18"/></svg>';
function heatWeather(w) {
  if (!w) return '';
  if (w.roof === 'dome') {
    return `<div class="heat-wx wx-dome" title="${esc(w.stadium)} has a roof, so weather doesn't matter">${DOME_ICON}<div><b>Dome</b><div class="small">${esc(w.stadium)}</div></div></div>`;
  }
  if (!w.hours?.length) return `<div class="heat-wx wx-none small muted">Forecast not out yet · ${esc(w.stadium)}</div>`;
  const kickHour = Math.floor(new Date(w.kickoff).getTime() / 3600e3);
  const at = w.hours.find((h) => Math.floor(new Date(h.time).getTime() / 3600e3) === kickHour) ?? w.hours[0];
  const round = (x) => Math.round(x);
  const summary = [`${round(at.temp)}°`, `wind ${round(at.wind)} mph${at.gusts >= at.wind + 5 ? ` (gusts ${round(at.gusts)})` : ''}`, `${at.rain ?? 0}% rain`].join(' · ');
  const cols = w.hours.map((h) => {
    const time = new Date(h.time).toLocaleTimeString([], { hour: 'numeric' }).replace(/\s?([AP])M/i, (_, x) => x.toLowerCase());
    const kick = h === at;
    const tip = `${new Date(h.time).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}: ${round(h.temp)}°F, wind ${round(h.wind)} mph (gusts ${round(h.gusts)}), ${h.rain ?? 0}% chance of rain`;
    return `<div class="wx-hr${kick ? ' wx-kick' : ''}" title="${esc(tip)}">
      <span class="wx-time">${kick ? 'Kick' : time}</span>
      <span class="wx-icon">${wxIcon(h.code, h.day)}</span>
      <span class="wx-temp">${round(h.temp)}°</span>
      <span class="wx-wind ${wxWind(h.wind)}"><i style="transform:rotate(${h.dir ?? 0}deg)">↓</i>${round(h.wind)}</span>
      <span class="wx-rain${h.rain >= 50 ? ' wx-wet' : ''}">${h.rain ?? 0}%</span>
    </div>`;
  }).join('');
  return `<div class="heat-wx">
    <div class="wx-head"><b>Kickoff:</b> ${summary}${w.roof === 'retractable' ? ' · <span class="muted">retractable roof</span>' : ''}</div>
    <div class="wx-hours">${cols}</div>
    <div class="wx-key">° F · wind mph · chance of rain · ${esc(w.stadium)}</div>
  </div>`;
}

// A group's form: its yards per game over the last 5 games (byes skipped),
// shaded by its ninth of the league: three greens (top third, best darkest
// and brightest), three yellows, three reds (worst deepest). Hovering (or
// tapping) opens a bigger pill with a bar for each game, like the snap bars.
const ord = (n) => `${n}${[11, 12, 13].includes(n % 100) ? 'th' : ['th', 'st', 'nd', 'rd'][n % 10] ?? 'th'}`;
function formBadge(f) {
  if (!f) return '';
  const name = `${f.stat[0].toUpperCase()}${f.stat.slice(1)}`;
  // One side of the card: a big number, what it is, and a bar per game.
  const face = (side, word, avg, rank, sub, games) => {
    const top = Math.max(...games.map((g) => g.yds), 1);
    const bars = games.map((g) => `<span class="form-game">
        <span class="form-yds">${g.yds}</span>
        <span class="form-bar"><i style="height:${Math.max(4, Math.round((Math.max(g.yds, 0) / top) * 100))}%"></i></span>
        <span class="form-wk">${games.length > 8 ? g.week : `Wk ${g.week}`}</span>
      </span>`).join('');
    return `<span class="form-face form-${side}"><span class="form-tint form-${f.ninth}"></span>
      <span class="form-pop-head"><span class="group-word">${word}</span> <b>${avg}</b> yds/g <span class="form-rank">${ord(rank)} of ${f.of}</span></span>
      <span class="form-pop-sub">${esc(sub)}</span>
      <span class="form-games${games.length > 8 ? ' many' : ''}">${bars}</span>
    </span>`;
  };
  const n = f.games.length;
  const s = f.season;
  const front = face('front', 'Form', f.avg, f.rank, `${name} per game, last ${n} game${n === 1 ? '' : 's'}`, f.games);
  const back = s ? face('back', 'Season', s.avg, s.rank, `${name} per game, all ${s.games.length} games (byes skipped)`, s.games) : '';
  return `<span class="form-wrap" tabindex="0" aria-label="${esc(`Form: ${f.avg} yards per game. ${name} per game, last ${n}: ${f.games.map((g) => `week ${g.week} ${g.yds}`).join(', ')}. ${ord(f.rank)} of ${f.of} teams.${s ? ` Season: ${s.avg} per game, ${ord(s.rank)} of ${f.of}.` : ''}`)}">
    <span class="group-alert form-${f.ninth}"><span class="group-word">Form</span> ${f.avg} yds/g</span>
    <span class="form-pop" aria-hidden="true"><span class="form-card">${front}${back}</span></span>
  </span>`;
}

// "On the field": both sides lined up as at the snap, the defense above the
// line of scrimmage and the offense below it, seen from behind the offense
// (so the defense's right end is on the left). The offense is an 11-personnel
// look from the depth chart: OL with the TE on the right end, WR1 and WR2
// split wide, WR3 in the left slot, QB under center, RB behind him. Backups
// (TE2, WR4, RB2, CB4) sit tucked behind the starter they back up, just
// peeking out below. On phones one side shows at a time.
const FIELD_OFFENSE = ['wr1', 'wr3', 'lt', 'lg', 'c', 'rg', 'rt', 'te', 'wr2', 'qb', 'rb'];
const FIELD_ROWS = {
  // Defense rows, deepest first; each lists slots left to right as seen from
  // behind the offense. Slots not listed join their group's row at the end.
  safeties: ['fs', 's', 'ss'],
  corners: ['rcb', 'nb', 'cb', 'lcb'],
  backers: ['wlb', 'olb', 'rilb', 'mlb', 'ilb', 'lb', 'lilb', 'slb'],
  front: ['rde', 'rdt', 'nt', 'dt', 'de', 'ldt', 'lde'],
};
const fieldRowOf = (slot) => Object.keys(FIELD_ROWS).find((r) => FIELD_ROWS[r].includes(slot))
  ?? (/(de|dt|nt)$/.test(slot) ? 'front' : /lb$/.test(slot) ? 'backers' : 'corners');
// Which starter each backup tucks in behind.
const FIELD_UNDER = { te2: 'te', wr4: 'wr3', rb2: 'rb', cb4: 'nb' };
const tileClass = (html, cls) => html.replace('<div class="heat-sq', `<div class="${cls} heat-sq`);
function heatField({ off, def, offTeam, defTeam, offShort, defShort, lineStreak, form, sideTeam }) {
  const offense = Object.values(off).flat();
  const defense = Object.values(def).flat();
  const all = [...offense, ...defense];
  // Backups whose starter is on the field; any others go to the bench strip.
  const under = new Map(all.filter((s) => all.some((t) => t.slot === FIELD_UNDER[s.slot])).map((s) => [FIELD_UNDER[s.slot], s]));
  const tucked = new Set(under.values());
  const fieldTile = (s) => {
    const back = under.get(s.slot);
    if (!back) return tileClass(heatSquare(s), `field-${s.slot}`).replace('<div class="', `<div style="grid-area:${s.slot}" class="`);
    return `<div class="field-stack" style="grid-area:${s.slot}">${tileClass(heatSquare(s), `field-${s.slot} field-top`)}${tileClass(heatSquare(back), `field-${back.slot} field-under`)}</div>`;
  };
  const onField = offense.filter((s) => FIELD_OFFENSE.includes(s.slot));
  const bench = offense.filter((s) => !FIELD_OFFENSE.includes(s.slot) && !tucked.has(s));
  const defRow = (r) => {
    const at = (s) => (FIELD_ROWS[r].includes(s.slot) ? FIELD_ROWS[r].indexOf(s.slot) : 99);
    const mine = defense.filter((s) => !tucked.has(s) && fieldRowOf(s.slot) === r).sort((a, b) => at(a) - at(b));
    // The corners and nickel share the offense's columns, so each covers his
    // receiver: RCB over WR1, the nickel over WR3 (the slot), LCB over WR2.
    const tile = (s) => (r === 'corners' && ['rcb', 'nb', 'lcb'].includes(s.slot) ? fieldTile(s) : heatSquare(s));
    return mine.length ? `<div class="field-row field-${r}">${mine.map(tile).join('')}</div>` : '';
  };
  // The group pills (Health, Form) for each side, as in the other view.
  const group = (label, slots, extra = '') => (slots.length ? `<span class="field-group"><b>${label}</b>${groupHealth(slots, label)}${extra}</span>` : '');
  const offPills = [
    group('QB', off.back.filter((s) => s.slot === 'qb'), formBadge(form.QB)),
    group('RB', off.back.filter((s) => s.slot !== 'qb'), formBadge(form.RB)),
    group('WR/TE', off.pass, formBadge(form['WR/TE'])),
    group('OL', off.line, streakBadge(lineStreak, ' in-label')),
  ].join('');
  const defPills = [group('DL', def.line), group('LB', def.back), group('DB', def.pass)].join('');
  return `<div class="field" data-show="offense">
    <div class="mode-switch field-switch" role="group" aria-label="Side">
      <button type="button" data-field-side="offense" class="active">${esc(offShort)} offense</button>
      <button type="button" data-field-side="defense">${esc(defShort)} defense</button>
    </div>
    <div class="field-half field-def">
      <div class="field-side">${sideTeam(defTeam, defShort, 'defense')}<div class="field-pills">${defPills}</div></div>
      <div class="field-turf">${['safeties', 'corners', 'backers', 'front'].map(defRow).join('')}</div>
    </div>
    <div class="field-los" aria-hidden="true"></div>
    <div class="field-half field-off">
      <div class="field-turf"><div class="field-formation">${onField.map(fieldTile).join('')}</div></div>
      <div class="field-side">${sideTeam(offTeam, offShort, 'offense')}<div class="field-pills">${offPills}</div></div>
      ${bench.length ? `<div class="field-bench"><span class="field-bench-label">Bench</span><div class="heat-row">${bench.map(heatSquare).join('')}</div></div>` : ''}
    </div>
  </div>`;
}

function heatMatchup(g, offHome, data, weather = '') {
  const [off, def] = offHome ? [data.home.offense, data.away.defense] : [data.away.offense, data.home.defense];
  const [offTeam, defTeam] = offHome ? [g.home, g.away] : [g.away, g.home];
  const [offShort, defShort] = offHome ? [g.homeShort, g.awayShort] : [g.awayShort, g.homeShort];
  // The offensive line's hot or cold streak is the unit's, so it sits by the OL label.
  const lineStreak = (offHome ? data.home : data.away).lineStreak;
  const sideTeam = (team, short, role) => `<div class="heat-side-team">${teamLogo(team, 'small')}${esc(short)} <span class="muted">${role}</span></div>`;
  const form = (offHome ? data.home : data.away).form ?? {};
  const units = heatView === 'field' ? heatField({ off, def, offTeam, defTeam, offShort, defShort, lineStreak, form, sideTeam }) : HEAT_UNITS.map((u) => {
    const mine = u.slots ? off[u.o].filter(u.slots) : off[u.o];
    const defense = u.d ? `<div class="heat-side">${sideTeam(defTeam, defShort, 'defense')}<div class="heat-label">${u.dLabel}${groupHealth(def[u.d], u.dLabel)}</div><div class="heat-row">${def[u.d].map(heatSquare).join('')}</div></div>` : '<div></div>';
    return `<div class="heat-unit">
      <div class="heat-side">${sideTeam(offTeam, offShort, 'offense')}<div class="heat-label">${u.oLabel}${u.o === 'line' ? streakBadge(lineStreak, ' in-label') : ''}${groupHealth(mine, u.oLabel)}${formBadge(form[u.oLabel])}</div><div class="heat-row">${mine.map(heatSquare).join('')}</div></div>
      ${defense}
    </div>`;
  }).join('');
  return `<div class="card heat-card">
    <div class="heat-head"><div class="heat-head-text">
      <h3 class="heat-title">
        <span class="heat-title-team">${teamLogo(offTeam, 'lg')}${esc(offShort)} offense</span>
        <span class="heat-title-vs muted">vs</span>
        <span class="heat-title-team">${teamLogo(defTeam, 'lg')}${esc(defShort)} defense</span>
      </h3>
      <div class="small muted">${esc(offShort)}: ${heatSummary(off)} · ${esc(defShort)}: ${heatSummary(def)}</div>
    </div>${weather}</div>
    ${units}
  </div>`;
}

// A key term; its definition shows on hover, or on tap on phones.
const heatTerm = (html, tip) => `<span class="heat-key heat-term" tabindex="0" data-tip="${esc(tip)}">${html}</span>`;

async function renderHeatmap() {
  const box = $('#heatmap');
  const games = [...week.games].sort((a, b) => a.commence.localeCompare(b.commence));
  if (!games.length) {
    box.innerHTML = '<div class="card muted">No games on the schedule this week.</div>';
    return;
  }
  if (!games.some((g) => g.id === heatGame)) heatGame = (games.find((g) => !g.started) ?? games[0]).id;
  const g = games.find((x) => x.id === heatGame);
  const kick = (x) => new Date(x.commence).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' });
  const head = `<p class="small muted">Beta: who lines up for each team, from ESPN's current depth charts. Hurt players (Out, Doubtful, IR, suspended) are skipped, so a backup filling in shows up yellow. Tags and the little bars show how a starter got the job, from every week's snap counts this season (nflverse, updated weekly). Hover over a square (or tap it on a phone) for details.</p>
    <div class="heat-pick"><span class="heat-select"><select id="heat-game" aria-label="Game">${games.map((x) => `<option value="${esc(x.id)}" ${x.id === heatGame ? 'selected' : ''}>${esc(shortMatchup(`${x.away} @ ${x.home}`))} · ${esc(kick(x))}</option>`).join('')}</select></span>
      <div class="mode-switch heat-view" role="group" aria-label="Layout">
        <button type="button" data-heat-view="position" class="${heatView === 'position' ? 'active' : ''}">By position</button>
        <button type="button" data-heat-view="field" class="${heatView === 'field' ? 'active' : ''}">On the field</button>
      </div></div>
    <div class="heat-legend">
      <div class="key-group">${[1, 2, 3].map((l) => `<span class="heat-key heat-${l}">${HEAT_LEVELS[l]}</span>`).join('')}</div>
      <div class="key-group">
        ${heatTerm('<span class="heat-how how-fillin">Fill-in</span>', 'Filling in for a starter who is hurt')}
        ${heatTerm('<span class="heat-how how-earned">Earned ↑</span>', 'Passed a healthy starter on the depth chart')}
        ${heatTerm('<span class="heat-how how-trade">Trade</span>', 'Traded in: played for another team earlier this season')}
        ${heatTerm('<span class="heat-how how-new">New</span>', 'A new starter, with nobody obvious losing the job (a new role, or the old starter left the team)')}
        ${heatTerm('<span class="heat-how how-part">Part-time</span>', 'Listed as a starter, but playing under half the snaps')}
        ${heatTerm('<span class="heat-how how-none">No tag</span>', 'A regular starter: every game since Week 1, or back for a while from an earlier absence')}
      </div>
      <div class="key-group">
        ${heatTerm(`${backBadge(' in-key')} Back`, 'Returning this week after missing the last game')}
        ${heatTerm('<span class="rookie in-key">R</span> Rookie', 'First season in the NFL')}
        ${heatTerm('<span class="heat-tag">Q</span> Questionable', 'Listed as questionable for this game')}
        ${heatTerm('<span class="heat-streak streak-hot in-key">🔥</span> On fire', 'Top 10 at his position 2 games straight on offense, 3 on defense: QBR (QB), rush yds (RB), rec yds (WR, TE), the whole line’s sack rate (OL, shown by the OL label), sacks + QB hits (DL, OLB), tackles (LB), passes defended + INTs (DB)')}
        ${heatTerm('<span class="heat-streak streak-cold in-key">❄️</span> Ice cold', 'Bottom 10 at his position, in the same stats and games straight')}
      </div>
      <div class="key-group">
        ${heatTerm('<span class="heat-weeks"><i class="hi" style="height:90%"></i><i class="lo" style="height:35%"></i><i class="none"></i><i class="hi" style="height:100%"></i></span> Snaps', 'One bar per game: bright = 50% of snaps or more, dim = under 50%, dot = didn’t play')}
      </div>
    </div>`;
  box.innerHTML = head + '<p class="muted">Loading depth charts…</p>';
  const data = await api(withWeek(`/api/heatmap?game=${encodeURIComponent(heatGame)}`)).catch((err) => (notice(err.message), null));
  if (!data || tab !== 'heatmap' || g.id !== heatGame) return;
  heatShown = { g, data };
  box.innerHTML = head + '<div id="heat-matchups"></div>';
  drawHeatMatchups();
}
function drawHeatMatchups() {
  const { g, data } = heatShown;
  hideHeatPop();
  heatSquares = [];
  $('#heat-matchups').innerHTML = heatMatchup(g, false, data, heatWeather(data.weather)) + heatMatchup(g, true, data);
}

// The details pop-up: one box, moved to whichever square is hovered,
// focused, or tapped (phones), and kept on screen.
const heatPop = Object.assign(document.createElement('div'), { className: 'heat-pop', hidden: true });
heatPop.setAttribute('role', 'tooltip');
document.body.append(heatPop);
let heatPopFor = null; // the square it's showing
let heatPopBy = null; // 'mouse', 'focus', or 'touch'
let heatPopY = 0; // where the page was scrolled when it opened
function placeHeatPop() {
  const r = heatPopFor.getBoundingClientRect();
  const p = heatPop.getBoundingClientRect();
  const left = Math.min(Math.max(8, r.left + r.width / 2 - p.width / 2), innerWidth - p.width - 8);
  // Above the square if it fits, else below.
  const top = r.top - p.height - 8 >= 8 ? r.top - p.height - 8 : Math.min(r.bottom + 8, innerHeight - p.height - 8);
  heatPop.style.left = `${left}px`;
  heatPop.style.top = `${Math.max(8, top)}px`;
}
function showHeatPop(sq, by) {
  const s = heatSquares[sq.dataset.i];
  if (!s) return;
  heatPopFor = sq;
  heatPopBy = by;
  heatPopY = scrollY;
  heatPop.className = `heat-pop heat-${heatLevel(s)}${by === 'touch' ? ' by-touch' : ''}`;
  // Two sides, like a card: this season's details in front, his age,
  // injuries, honors and stat leaders on the back.
  heatPop.innerHTML = `<div class="pop-card">
      <div class="pop-face pop-front">${heatDetails(s)}</div>
      <div class="pop-face pop-back" aria-hidden="true">${heatBack(s)}</div>
    </div>`;
  heatPop.hidden = false;
  placeHeatPop();
}
function hideHeatPop() {
  heatPop.hidden = true;
  heatPopFor = null;
  heatPopBy = null;
}
// Turns the card over: a second click on the square (computers), a tap on
// the card (phones), or Enter/Space on a focused square.
function flipHeatPop() {
  const flipped = heatPop.classList.toggle('flipped');
  flipSound();
  heatPop.querySelector('.pop-front')?.setAttribute('aria-hidden', String(flipped));
  heatPop.querySelector('.pop-back')?.setAttribute('aria-hidden', String(!flipped));
}
$('#heatmap').addEventListener('click', (e) => {
  if (heatPopBy === 'mouse' && heatSq(e) && heatSq(e) === heatPopFor) flipHeatPop();
});
$('#heatmap').addEventListener('keydown', (e) => {
  if ((e.key === 'Enter' || e.key === ' ') && heatPopFor && heatSq(e) === heatPopFor) {
    e.preventDefault();
    flipHeatPop();
  }
});
heatPop.addEventListener('click', () => heatPopBy === 'touch' && flipHeatPop());
// The Form pill's pop-out flips the same way as a player's card: click the
// pill again (computers), tap the pop-out (phones), or Enter/Space, with
// the same sound. It's back on its front each time it opens.
const formWrap = (e) => e.target.closest?.('.form-wrap');
function flipForm(wrap) {
  if (!wrap.querySelector('.form-back')) return;
  wrap.classList.toggle('flipped');
  flipSound();
}
$('#heatmap').addEventListener('click', (e) => {
  const wrap = formWrap(e);
  if (!wrap) return;
  // Phones: the first tap on the pill opens it (focus); taps on the pop-out flip it.
  const mouse = e.pointerType ? e.pointerType === 'mouse' : matchMedia('(hover: hover)').matches;
  if (mouse || e.target.closest('.form-pop')) flipForm(wrap);
});
$('#heatmap').addEventListener('keydown', (e) => {
  const wrap = formWrap(e);
  if (wrap && e.target === wrap && (e.key === 'Enter' || e.key === ' ')) {
    e.preventDefault();
    flipForm(wrap);
  }
});
$('#heatmap').addEventListener('pointerout', (e) => {
  const wrap = formWrap(e);
  if (e.pointerType === 'mouse' && wrap && !wrap.contains(e.relatedTarget) && document.activeElement !== wrap) wrap.classList.remove('flipped');
});
$('#heatmap').addEventListener('focusout', (e) => {
  const wrap = formWrap(e);
  if (wrap && !wrap.contains(e.relatedTarget)) wrap.classList.remove('flipped');
});
// Long-pressing the card shouldn't open the browser's menu either.
heatPop.addEventListener('contextmenu', (e) => e.preventDefault());
const heatSq = (e) => e.target.closest?.('.heat-sq[data-i]');
$('#heatmap').addEventListener('pointerover', (e) => {
  if (e.pointerType === 'mouse' && heatSq(e)) showHeatPop(heatSq(e), 'mouse');
});
$('#heatmap').addEventListener('pointerout', (e) => {
  if (e.pointerType === 'mouse' && heatPopBy === 'mouse' && !heatPopFor.contains(e.relatedTarget)) hideHeatPop();
});
// Keyboard only: a tap focuses the square too, and is handled below.
$('#heatmap').addEventListener('focusin', (e) => {
  if (heatSq(e)?.matches(':focus-visible')) showHeatPop(heatSq(e), 'focus');
});
$('#heatmap').addEventListener('focusout', () => heatPopBy === 'focus' && hideHeatPop());
// Phones: tap a square to open its details, tap it again (or anywhere else)
// to close them; pressing and holding opens them too. Moving the finger
// (scrolling) does neither.
let heatPress = null;
$('#heatmap').addEventListener('pointerdown', (e) => {
  if (e.pointerType === 'mouse' || !heatSq(e)) return;
  const press = { sq: heatSq(e), x: e.clientX, y: e.clientY, shown: false };
  press.timer = setTimeout(() => {
    press.shown = true;
    showHeatPop(press.sq, 'touch');
    navigator.vibrate?.(10);
  }, 350);
  heatPress = press;
});
const endPress = () => heatPress && (clearTimeout(heatPress.timer), (heatPress = null));
$('#heatmap').addEventListener('pointermove', (e) => {
  if (heatPress && Math.hypot(e.clientX - heatPress.x, e.clientY - heatPress.y) > 10) endPress();
});
$('#heatmap').addEventListener('pointerup', () => {
  if (!heatPress) return;
  const { sq, shown } = heatPress;
  endPress();
  if (!shown) (heatPopFor === sq ? hideHeatPop() : showHeatPop(sq, 'touch'));
});
$('#heatmap').addEventListener('pointercancel', endPress);
// A long press would otherwise open the browser's own menu.
$('#heatmap').addEventListener('contextmenu', (e) => heatSq(e) && e.preventDefault());
document.addEventListener('pointerdown', (e) => {
  if (e.pointerType !== 'mouse' && heatPopFor && !heatPopFor.contains(e.target) && !heatPop.contains(e.target)) hideHeatPop();
});
// Phones scroll a little on their own (the address bar sliding away), so the
// pop-up follows its square, and closes only once the page really scrolls.
addEventListener('scroll', () => {
  if (!heatPopFor) return;
  if (Math.abs(scrollY - heatPopY) > 60) hideHeatPop();
  else placeHeatPop();
}, { passive: true });

// ---- Analysis ----------------------------------------------------------------

const chanceText = (p) => (p == null ? '?' : p > 0 && p < 0.005 ? '<1%' : `${Math.round(p * 100)}%`);
const chanceVerb = (market) => ({ spread: 'to cover', total: 'to hit', ml: 'to win' })[market] ?? 'to hit';
// 0.5 -> "½ pt", 3.5 -> "3½ pts", 7 -> "7 pts"
function pointsText(m) {
  const abs = Math.abs(m);
  const n = `${Math.floor(abs) || ''}${abs % 1 ? '½' : ''}`;
  return `${n} pt${abs > 1 ? 's' : ''}`;
}
const chanceBar = (p) => `<div class="bar chance"><span style="width:${Math.round((p ?? 0) * 100)}%"></span></div>`;

async function renderAnalysis() {
  $('#analysis').innerHTML = '<p class="muted">Crunching…</p>';
  const data = await api(withWeek(`/api/analysis?me=${encodeURIComponent(me)}`)).catch((err) => (notice(err.message), null));
  if (!data) return;
  const book = data.book ?? 'the sportsbook';
  const kick = (t) => new Date(t).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' });
  let html = `<p class="muted small">Win chances come from ${esc(book)}'s odds with the house's cut taken out. That's the betting
    market's own estimate, not a prediction model. Nobody beats it by much, but it shows what each bet really is.</p>`;

  // Your picks on games that haven't started, with the other way to bet it.
  if (!isPast()) {
    const rows = data.mine.map((m) => {
      const alt = m.alt;
      const tag = alt && (alt.chance > m.chance ? '<span class="chip tag">safer</span>' : '<span class="chip tag">bigger payout</span>');
      return `<div class="an-row">
        <div class="an-head">
          <div><b>${betLabel(m.label)}</b> <span class="muted">${fmtOdds(m.price)}</span>
            <div class="small muted">${matchupHtml(m.matchup)} · ${esc(kick(m.commence))}</div></div>
          <div class="an-chance"><b>${chanceText(m.chance)}</b><span>${chanceVerb(m.market)}</span></div>
        </div>
        ${chanceBar(m.chance)}
        <div class="small muted">$10 pays ${money(m.pays)}</div>
        ${alt ? `<div class="alt small">Or <b>${betLabel(alt.label)}</b> ${fmtOdds(alt.price)}: ${chanceText(alt.chance)} ${chanceVerb(alt.market)}, $10 pays ${money(alt.pays)} ${tag}</div>` : ''}
      </div>`;
    }).join('');
    html += `<h3 class="section">Your picks</h3><div class="card">${rows
      || '<p class="muted small">No picks on games that haven’t started. Make some on the Picks tab and they’ll show up here.</p>'}</div>`;
  }

  // Parlays with money on them that are still alive.
  if (data.live.length) {
    html += `<h3 class="section">Parlays in play</h3>
      <p class="small muted">Every leg has to hit, so the chances multiply. The weakest leg is listed first.</p>`;
    html += data.live.map((p) => `<div class="card">
      <div class="an-head">
        <div><b>${esc(p.name)}</b><div class="small muted">${p.won ? `${p.won} of ${p.legs} legs in · ` : `${p.legs} legs · `}${money(p.total)} pays ${money(p.payout)}</div></div>
        <div class="an-chance"><b>${chanceText(p.hitChance)}</b><span>to hit</span></div>
      </div>
      ${chanceBar(p.hitChance)}
      <ul class="an-legs">${p.left.map((l, i) => `<li><span>${betLabel(l.label)} <span class="muted">${fmtOdds(l.price)}</span>${i === 0 && p.left.length > 1 ? ' <span class="chip tag">weakest</span>' : ''}</span><b>${chanceText(l.chance)}</b></li>`).join('')}</ul>
    </div>`).join('');
  }

  // Looking back: lost picks, how close they were, and what would have hit.
  if (data.misses.length) {
    html += `<h3 class="section">Close calls</h3>
      <p class="small muted">Picks that lost, closest first, and whether betting the same team the other way would have won.</p>
      <div class="card">${data.misses.map((m) => `<div class="an-row">
        <div><b>${betLabel(m.label)}</b> <span class="muted">${fmtOdds(m.price)} · ${m.pickers.map(esc).join(', ')}</span></div>
        <div class="small">${m.market === 'ml' ? `Lost by ${pointsText(m.margin)}` : `Missed by ${pointsText(m.margin)}`}${m.alt
          ? `. <span class="pos">${betLabel(m.alt.label)}${m.alt.price != null ? ` (${fmtOdds(m.alt.price)})` : ''} would have won.</span>` : '.'}</div>
      </div>`).join('')}</div>`;
  }

  if (data.oneLegAway.length) {
    html += `<h3 class="section">One leg away</h3><div class="card">${data.oneLegAway.map((p) => `<div class="an-row">
      <div><b>${esc(p.name)}</b> <span class="muted">${money(p.total)} bet</span></div>
      <div class="small">Lost only on ${betLabel(p.leg.label)}${p.leg.margin != null ? ` (missed by ${pointsText(p.leg.margin)})` : ''}.
        ${p.alt ? `<span class="pos">With ${betLabel(p.alt.label)} instead, it would have hit${p.alt.payout != null ? ` and paid about ${money(p.alt.payout)}` : ''}.</span>` : ''}</div>
    </div>`).join('')}</div>`;
  }

  // Same money, as straight bets on the same legs.
  const vs = (label, r) => (r.count ? `<tr><td>${label}<div class="small muted">${r.count} parlay${r.count === 1 ? '' : 's'}, ${money(r.staked)}</div></td>
    <td class="num ${netClass(r.parlayNet)}">${signed(r.parlayNet)}</td><td class="num ${netClass(r.singlesNet)}">${signed(r.singlesNet)}</td></tr>` : '');
  const vsRows = vs(esc(data.label), data.vsSingles.week) + vs('All season', data.vsSingles.season);
  if (vsRows) {
    html += `<h3 class="section">Parlays vs. straight bets</h3><div class="card">
      <p class="small muted">What your settled parlays made, next to the same money split evenly across the same legs as single bets.</p>
      <table class="slip"><thead><tr><th></th><th class="num">As parlays</th><th class="num">As straight bets</th></tr></thead>
      <tbody>${vsRows}</tbody></table></div>`;
  }

  if (isPast() && !data.misses.length && !data.oneLegAway.length && !vsRows) {
    html += `<div class="card muted">Nothing to look back on for ${esc(data.label)}.</div>`;
  }
  $('#analysis').innerHTML = html;
}

// ---- Research ----------------------------------------------------------------

// The team you looked at last, per league.
const teamStorageKey = () => (league === 'cfb' ? 'parlay.team.cfb' : 'parlay.team');
let researchTeam = storage.get(teamStorageKey());
let researchMode = 'team'; // 'team' (one team's full page) | 'compare' (two teams, head to head) | 'league' (rankings) | 'players' (NFL)
let compareA = null;
let compareB = null;
// Research cards folded shut this visit, by id. Every card starts open.
const folded = new Set();
// A card with an arrow on its heading: ▾ while open; tap the heading to fold it shut (the arrow flips up).
const foldCard = (id, title, body) => `<div class="card fold ${folded.has(id) ? 'folded' : ''}" data-fold="${esc(id)}">
  <button type="button" class="fold-head" aria-expanded="${!folded.has(id)}"><h3>${title}</h3><span class="fold-arrow" aria-hidden="true">▾</span></button>
  <div class="fold-body">${body}</div></div>`;
const wlt = (r) => `${r.w}-${r.l}${r.t ? `-${r.t}` : ''}`;
const wlPct = (r) => (r.w + r.l ? ` (${Math.round((r.w / (r.w + r.l)) * 100)}%)` : '');
// 1 -> "1st", 12 -> "12th", 23 -> "23rd"
function ordinal(n) {
  const v = n % 100;
  const s = ['th', 'st', 'nd', 'rd'];
  return `${n}${s[(v - 20) % 10] || s[v] || s[0]}`;
}
const winPctText = (p) => (p == null ? '–' : p.toFixed(3).replace(/^0/, ''));
const signedPts = (n) => (n == null ? '–' : `${n > 0 ? '+' : n < 0 ? '−' : ''}${Math.abs(n).toFixed(1)}`);
const lineText = (n) => (n == null ? '–' : n === 0 ? 'PK' : fmtPoint(n));
const rankTag = (r) => (r ? `<span class="muted small"> (${ordinal(r)})</span>` : '');
const fmt1 = (n) => (n == null ? '–' : n.toFixed(1));
const pctFmt = (n) => (n == null ? '–' : `${n.toFixed(1)}%`);
const mmss = (s) => (s == null ? '–' : `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, '0')}`);

// One row of the offense-vs-defense table: a label, then each side's number and rank.
const advRow = (label, offVal, offRank, defVal, defRank, pct = false) => `
  <tr><td>${esc(label)}</td>
    <td class="num">${pct ? pctFmt(offVal) : fmt1(offVal)}${rankTag(offRank)}</td>
    <td class="num">${pct ? pctFmt(defVal) : fmt1(defVal)}${rankTag(defRank)}</td></tr>`;

// Worst-first, so Out/Doubtful/Questionable surface above longer-term IR/Suspension notes.
const INJURY_ORDER = ['Out', 'Doubtful', 'Questionable', 'Injured Reserve', 'Suspension'];
const injuryClass = (status) => (status === 'Questionable' ? '' : 'neg'); // Out/Doubtful/IR/Suspension all mean "unavailable or close to it"
const injuryTag = (status) => `<span class="small ${injuryClass(status)}"><b>${esc(status)}</b></span>`;

// A team's injury report right now: every player ESPN flags, their roster
// position, depth-chart standing, tag, and how long they've carried it.
function injuryTable(list) {
  if (!list.length) return '<p class="small muted">No one on the injury report.</p>';
  const sorted = [...list].sort((a, b) => {
    const oa = INJURY_ORDER.indexOf(a.status), ob = INJURY_ORDER.indexOf(b.status);
    return oa !== ob ? oa - ob : a.name.localeCompare(b.name);
  });
  return `<table class="slip injuries">
    <thead><tr><th>Player</th><th>Pos</th><th>Depth</th><th>Status</th><th>Since</th></tr></thead>
    <tbody>${sorted.map((p) => `<tr>
      <td>${esc(p.name)}</td>
      <td class="muted">${esc(p.position ?? '–')}</td>
      <td class="muted">${esc(p.depthLabel ?? '–')}</td>
      <td>${injuryTag(p.status)}</td>
      <td class="muted">${p.sinceWeek ? `Wk ${p.sinceWeek}` : '–'}</td>
    </tr>`).join('')}</tbody>
  </table>`;
}

// `off` and `def` are both team stat objects; shows off's offense against def's defense
// (e.g. one team's own numbers, or two different teams for a head-to-head matchup).
function advTable(off, def, offLabel, defLabel) {
  return `<table class="slip adv">
    <thead><tr><th></th><th class="num">${esc(offLabel)}</th><th class="num">${esc(defLabel)}</th></tr></thead>
    <tbody>
      ${advRow('Points/gm', off.ppg, off.ppgRank, def.papg, def.papgRank)}
      ${advRow('Total yds/gm', off.ydsPerGame, off.ydsPerGameRank, def.ydsAllowedPerGame, def.ydsAllowedPerGameRank)}
      ${advRow('Pass yds/gm', off.passYdsPerGame, off.passYdsPerGameRank, def.passYdsAllowedPerGame, def.passYdsAllowedPerGameRank)}
      ${advRow('Rush yds/gm', off.rushYdsPerGame, off.rushYdsPerGameRank, def.rushYdsAllowedPerGame, def.rushYdsAllowedPerGameRank)}
      ${advRow('Sacks/gm', off.sacksAllowedPerGame, off.sacksAllowedPerGameRank, def.sacksMadePerGame, def.sacksMadePerGameRank)}
      ${advRow('Turnovers/gm', off.giveawaysPerGame, off.giveawaysPerGameRank, def.takeawaysPerGame, def.takeawaysPerGameRank)}
      ${advRow('3rd down %', off.thirdDownPct, off.thirdDownPctRank, def.thirdDownPctAllowed, def.thirdDownPctAllowedRank, true)}
      ${advRow('4th down %', off.fourthDownPct, off.fourthDownPctRank, def.fourthDownPctAllowed, def.fourthDownPctAllowedRank, true)}
      ${advRow('Red zone TD%', off.redZonePct, off.redZonePctRank, def.redZonePctAllowed, def.redZonePctAllowedRank, true)}
    </tbody>
  </table>`;
}

// ---- Schemes: how each team plays and who calls it (NFL only) ---------------
// Every stat on the Coaches & scheme card. `when`: 'now' = this season (FTN
// charting + play-by-play), 'last' = last season (Next Gen Stats coverage data,
// which isn't published during the season). `good`: which way is better, for
// ranks (1st = best); without it, 1st = most.
const SCHEME_STATS = [
  { side: 'def', when: 'now', key: 'blitz', label: 'Blitz rate', fmt: 'pct', tip: 'Dropbacks where they sent at least one extra rusher (a linebacker or DB).' },
  { side: 'def', when: 'now', key: 'rushers', label: 'Pass rushers/dropback', fmt: 'num' },
  { side: 'def', when: 'now', key: 'hit', label: 'Sack or QB hit', fmt: 'pct', good: 'high' },
  { side: 'def', when: 'now', key: 'sack', label: 'Sack rate', fmt: 'pct', good: 'high' },
  { side: 'def', when: 'now', key: 'stacked', label: 'Stacked box (8+) vs run', fmt: 'pct' },
  { side: 'def', when: 'now', key: 'light', label: 'Light box (6 or fewer) vs run', fmt: 'pct' },
  { side: 'def', when: 'now', key: 'epa', label: 'EPA/play allowed', fmt: 'epa', good: 'low' },
  { side: 'def', when: 'now', key: 'epaPass', label: 'EPA/dropback allowed', fmt: 'epa', good: 'low' },
  { side: 'def', when: 'now', key: 'epaRun', label: 'EPA/run allowed', fmt: 'epa', good: 'low' },
  { side: 'def', when: 'now', key: 'success', label: 'Success rate allowed', fmt: 'pct', good: 'low' },
  { side: 'def', when: 'now', key: 'explosive', label: 'Explosive plays allowed', fmt: 'pct', good: 'low' },
  { side: 'def', when: 'now', key: 'epaBlitz', label: 'EPA allowed when blitzing', fmt: 'epa', good: 'low' },
  { side: 'def', when: 'now', key: 'epaNoBlitz', label: 'EPA allowed, no blitz', fmt: 'epa', good: 'low' },
  { side: 'def', when: 'last', key: 'man', label: 'Man coverage', fmt: 'pct' },
  { side: 'def', when: 'last', key: 'zone', label: 'Zone coverage', fmt: 'pct' },
  { side: 'def', when: 'last', key: 'oneHigh', label: 'Single-high (Cover 0/1/3)', fmt: 'pct' },
  { side: 'def', when: 'last', key: 'twoHigh', label: 'Two-high (Cover 2/4/6, 2-man)', fmt: 'pct' },
  { side: 'def', when: 'last', key: 'pressure', label: 'Pressure rate', fmt: 'pct', good: 'high' },
  { side: 'def', when: 'last', key: 'nickel', label: 'Nickel (5 DBs)', fmt: 'pct' },
  { side: 'def', when: 'last', key: 'dime', label: 'Dime (6+ DBs)', fmt: 'pct' },
  { side: 'def', when: 'last', key: 'epaMan', label: 'EPA allowed in man', fmt: 'epa', good: 'low' },
  { side: 'def', when: 'last', key: 'epaZone', label: 'EPA allowed in zone', fmt: 'epa', good: 'low' },
  { side: 'off', when: 'now', key: 'passRate', label: 'Pass rate', fmt: 'pct' },
  { side: 'off', when: 'now', key: 'proe', label: 'Pass rate over expected', fmt: 'signed', tip: 'How much more (or less) they throw than an average team would in the same down, distance, score and time.' },
  { side: 'off', when: 'now', key: 'playAction', label: 'Play action', fmt: 'pct' },
  { side: 'off', when: 'now', key: 'motion', label: 'Motion', fmt: 'pct' },
  { side: 'off', when: 'now', key: 'shotgun', label: 'Shotgun or pistol', fmt: 'pct' },
  { side: 'off', when: 'now', key: 'noHuddle', label: 'No-huddle', fmt: 'pct' },
  { side: 'off', when: 'now', key: 'screen', label: 'Screens', fmt: 'pct' },
  { side: 'off', when: 'now', key: 'rpo', label: 'RPOs', fmt: 'pct' },
  { side: 'off', when: 'now', key: 'outOfPocket', label: 'QB out of pocket', fmt: 'pct' },
  { side: 'off', when: 'now', key: 'epa', label: 'EPA/play', fmt: 'epa', good: 'high' },
  { side: 'off', when: 'now', key: 'epaPass', label: 'EPA/dropback', fmt: 'epa', good: 'high' },
  { side: 'off', when: 'now', key: 'epaRun', label: 'EPA/run', fmt: 'epa', good: 'high' },
  { side: 'off', when: 'now', key: 'success', label: 'Success rate', fmt: 'pct', good: 'high' },
  { side: 'off', when: 'now', key: 'explosive', label: 'Explosive plays', fmt: 'pct', good: 'high' },
  { side: 'off', when: 'now', key: 'sacked', label: 'Sacked', fmt: 'pct', good: 'low' },
  { side: 'off', when: 'now', key: 'blitzed', label: 'Faces the blitz', fmt: 'pct' },
  { side: 'off', when: 'now', key: 'epaVsBlitz', label: 'EPA vs blitz', fmt: 'epa', good: 'high' },
  { side: 'off', when: 'now', key: 'epaVsNoBlitz', label: 'EPA, no blitz', fmt: 'epa', good: 'high' },
  { side: 'off', when: 'now', key: 'stackedFaced', label: 'Runs into a stacked box', fmt: 'pct' },
  { side: 'off', when: 'last', key: 'vsMan', label: 'EPA vs man', fmt: 'epa', good: 'high' },
  { side: 'off', when: 'last', key: 'vsZone', label: 'EPA vs zone', fmt: 'epa', good: 'high' },
  { side: 'off', when: 'last', key: 'manFaced', label: 'Saw man coverage', fmt: 'pct' },
  { side: 'off', when: 'last', key: 'pressured', label: 'Pressured', fmt: 'pct', good: 'low' },
  { side: 'off', when: 'last', key: 'timeToThrow', label: 'Time to throw', fmt: 'sec' },
];
const statId = (s) => `${s.side}.${s.when}.${s.key}`;
// Coverage (last season's defense) follows the play-caller: a new DC who ran
// another team's defense last season brings that team's numbers.
const coverageOf = (t) => t.scheme?.coverage ?? t.scheme?.last?.def ?? null;
const schemeVal = (t, s) => (s.side === 'def' && s.when === 'last' ? coverageOf(t)?.[s.key] : t.scheme?.[s.when]?.[s.side]?.[s.key]) ?? null;
// Whether the coverage numbers belong to the coach calling the defense now.
const coverageIsHis = (t) => Boolean(t.scheme?.coaches?.sameDc || t.scheme?.coverage);
function schemeFmt(v, fmt) {
  if (v == null) return '–';
  if (fmt === 'pct') return `${v.toFixed(1)}%`;
  if (fmt === 'signed') return `${v > 0 ? '+' : v < 0 ? '−' : ''}${Math.abs(v).toFixed(1)}%`;
  if (fmt === 'epa') {
    const r = Number(v.toFixed(2)); // no "−0.00"
    return `${r > 0 ? '+' : r < 0 ? '−' : ''}${Math.abs(r).toFixed(2)}`;
  }
  if (fmt === 'sec') return `${v.toFixed(2)}s`;
  return v.toFixed(2);
}
// Each team's rank on every stat: 1st = best when the stat has a better
// direction, else 1st = most. Cached per research load.
let schemeRankCache = null;
function schemeRanks(teams) {
  if (schemeRankCache?.teams === teams) return schemeRankCache.ranks;
  const ranks = new Map();
  for (const s of SCHEME_STATS) {
    const sorted = teams.filter((t) => schemeVal(t, s) != null)
      .sort((a, b) => (s.good === 'low' ? schemeVal(a, s) - schemeVal(b, s) : schemeVal(b, s) - schemeVal(a, s)));
    sorted.forEach((t, i) => ranks.set(`${t.name}|${statId(s)}`, { rank: i + 1, of: sorted.length }));
  }
  schemeRankCache = { teams, ranks };
  return ranks;
}
const schemeRankText = (r, s) => (r ? `${ordinal(r.rank)}${s.good ? '' : ' most'}` : '');
// A rank in the top or bottom fifth gets color when the stat has a better direction.
const schemeRankClass = (r, s) => (!r || !s.good ? '' : r.rank <= Math.ceil(r.of / 5) ? 'pos' : r.rank > r.of - Math.ceil(r.of / 5) ? 'neg' : '');

function coachName(c) {
  if (!c) return '–';
  return `${esc(c.name)}${c.interim ? ' <span class="muted small">(interim)</span>' : ''}${c.note ? ` <span class="muted small">(${esc(c.note)})</span>` : ''}`;
}
function coachesHtml(x) {
  const c = x.scheme?.coaches;
  if (!c) return '';
  const notes = [];
  if (c.dc?.change) notes.push(`${esc(c.dc.change)}.`);
  if (c.oc?.change) notes.push(`${esc(c.oc.change)}.`);
  return `<div class="coaches">
    <div><span class="muted small">Head coach</span><b>${coachName(c.hc)}</b></div>
    <div><span class="muted small">Offensive coordinator</span><b>${coachName(c.oc)}</b></div>
    <div><span class="muted small">Defensive coordinator</span><b>${coachName(c.dc)}</b></div>
  </div>${notes.length ? `<p class="small muted">${notes.join(' ')}</p>` : ''}`;
}
// Last season's coverage shells as one bar.
const SHELL_NAMES = { c0: 'Cover 0', c1: 'Cover 1', c2: 'Cover 2', c3: 'Cover 3', c4: 'Cover 4', c6: 'Cover 6', man2: '2-man', other: 'Other' };
function shellBar(shells) {
  if (!shells) return '';
  const parts = Object.entries(shells).filter(([, v]) => v >= 1);
  return `<div class="shell-bar" role="img" aria-label="${esc(parts.map(([k, v]) => `${SHELL_NAMES[k]} ${v}%`).join(', '))}">
    ${parts.map(([k, v]) => `<span class="shell-${k}" style="width:${v}%" title="${SHELL_NAMES[k]} ${v}%">${v >= 8 ? SHELL_NAMES[k].replace('Cover ', 'C') : ''}</span>`).join('')}
  </div>
  <div class="shell-key small muted">${parts.sort((a, b) => b[1] - a[1]).map(([k, v]) => `<span><i class="shell-${k}"></i>${SHELL_NAMES[k]} ${Math.round(v)}%</span>`).join('')}</div>`;
}
function schemeTable(x, teams, side, when) {
  const ranks = schemeRanks(teams);
  const rows = SCHEME_STATS.filter((s) => s.side === side && s.when === when && schemeVal(x, s) != null);
  if (!rows.length) return '<p class="small muted">Not enough plays charted yet.</p>';
  return `<table class="slip adv scheme"><tbody>${rows.map((s) => {
    const r = ranks.get(`${x.name}|${statId(s)}`);
    return `<tr><td${s.tip ? ` title="${esc(s.tip)}"` : ''}>${esc(s.label)}</td><td class="num">${schemeFmt(schemeVal(x, s), s.fmt)}
      <span class="small ${schemeRankClass(r, s) || 'muted'}">(${schemeRankText(r, s)})</span></td></tr>`;
  }).join('')}</tbody></table>`;
}
function schemeBody(x, teams, seasons) {
  if (!x.scheme) return '<p class="small muted">No scheme data for this team.</p>';
  const c = x.scheme.coaches;
  const pers = x.scheme.last?.off?.personnel;
  const prev = c.dcPrevTeam && teams.find((t) => t.name === c.dcPrevTeam);
  const prevShort = prev?.short ?? c.dcPrevTeam;
  const dcNote = c.sameDc === false && x.scheme.coverage
    ? `<p class="small warn-text">New play-caller: ${esc(c.dc?.name ?? '')} replaced ${esc(c.dcLast)}. These are ${esc(c.dc?.name ?? '')}'s numbers from the ${prev ? teamLogo(prev.name, 'small') : ''}${esc(prevShort)} defense he called in ${seasons.last}.</p>`
    : c.sameDc === false
    ? `<p class="small warn-text">New play-caller: ${esc(c.dc?.name ?? '')} replaced ${esc(c.dcLast)}, so last season's coverage numbers are ${esc(c.dcLast)}'s, not his (he wasn't a defensive coordinator in ${seasons.last}).</p>`
    : c.sameDc ? `<p class="small muted">Same defensive coordinator as last season (${esc(c.dcLast)}).</p>` : '';
  return `${coachesHtml(x)}
    <h4>Defense, ${seasons.now}</h4>${schemeTable(x, teams, 'def', 'now')}
    <h4>Coverage, ${seasons.last}${x.scheme.coverage ? ` <span class="muted small">(${esc(c.dc?.name ?? '')} with the ${esc(prevShort)})</span>` : ''}</h4>${dcNote}${shellBar(coverageOf(x)?.shells)}${schemeTable(x, teams, 'def', 'last')}
    <h4>Offense, ${seasons.now}</h4>${schemeTable(x, teams, 'off', 'now')}
    <h4>Offense vs coverage, ${seasons.last}</h4>
    ${pers ? `<p class="small">Personnel: ${pers.map((p) => `<b>${esc(p.group)}</b> ${p.pct}%`).join(' · ')} <span class="muted">(11 = 1 RB, 1 TE, 3 WR)</span></p>` : ''}
    ${schemeTable(x, teams, 'off', 'last')}`;
}
const schemeSourceNote = (seasons) => `${seasons.now} charting from FTN through Week ${seasons.ftnThrough} (play-by-play through Week ${seasons.pbpThrough}).
  Man/zone, shells, pressure and personnel are from ${seasons.last}: the NFL's Next Gen Stats only release them after the season.
  EPA = expected points added per play (0 is average; +0.10 is a big edge). Ranks are out of 32: 1st = best where there's a better side, else 1st = most. Updated ${seasons.built}.`;

// Offense A against defense B, scheme stats side by side, with notes on
// the biggest mismatches.
function schemeMatchup(off, def, teams, seasons) {
  const ranks = schemeRanks(teams);
  const get = (t, side, when, key) => {
    const s = SCHEME_STATS.find((z) => z.side === side && z.when === when && z.key === key);
    const v = schemeVal(t, s);
    return { s, v, r: ranks.get(`${t.name}|${statId(s)}`) };
  };
  const cell = ({ s, v, r }) => `${schemeFmt(v, s.fmt)} <span class="small ${schemeRankClass(r, s) || 'muted'}">(${schemeRankText(r, s)})</span>`;
  const rows = [
    ['Blitz', get(def, 'def', 'now', 'blitz'), get(off, 'off', 'now', 'epaVsBlitz')],
    ['Pass rush', get(def, 'def', 'now', 'hit'), get(off, 'off', 'now', 'sacked')],
    ['Run defense', get(def, 'def', 'now', 'epaRun'), get(off, 'off', 'now', 'epaRun')],
    ['Stacked box', get(def, 'def', 'now', 'stacked'), get(off, 'off', 'now', 'stackedFaced')],
    ['Pass defense', get(def, 'def', 'now', 'epaPass'), get(off, 'off', 'now', 'epaPass')],
    [`Man (${seasons.last})`, get(def, 'def', 'last', 'man'), get(off, 'off', 'last', 'vsMan')],
    [`Zone (${seasons.last})`, get(def, 'def', 'last', 'zone'), get(off, 'off', 'last', 'vsZone')],
  ];
  const notes = [];
  const top = (x, n = 8) => x.r && x.r.rank <= n;
  const bottom = (x, n = 8) => x.r && x.r.rank > x.r.of - n;
  const blitz = get(def, 'def', 'now', 'blitz'), vsBlitz = get(off, 'off', 'now', 'epaVsBlitz');
  if (top(blitz) && (top(vsBlitz) || bottom(vsBlitz))) {
    notes.push(`${esc(def.short)} blitz a lot (${schemeFmt(blitz.v, 'pct')}), and ${esc(off.short)} are ${top(vsBlitz) ? 'among the best' : 'among the worst'} against it.`);
  }
  if (bottom(blitz) && bottom(get(off, 'off', 'now', 'epaVsNoBlitz'))) notes.push(`${esc(def.short)} rarely blitz, and ${esc(off.short)} struggle when they don't.`);
  const man = get(def, 'def', 'last', 'man'), vsMan = get(off, 'off', 'last', 'vsMan'), vsZone = get(off, 'off', 'last', 'vsZone');
  const sameDc = coverageIsHis(def);
  if (sameDc && top(man) && bottom(vsMan)) notes.push(`${esc(def.short)} play a lot of man, and ${esc(off.short)} struggled against man last season.`);
  if (sameDc && bottom(man) && bottom(vsZone)) notes.push(`${esc(def.short)} live in zone, and ${esc(off.short)} struggled against zone last season.`);
  if (!sameDc && def.scheme?.coaches?.sameDc === false) notes.push(`${esc(def.short)} changed defensive coordinators, so the man/zone rows are last year's coach.`);
  else if (def.scheme?.coverage) notes.push(`${esc(def.short)}' man/zone rows are their new DC's ${seasons.last} numbers from his old team.`);
  const runD = get(def, 'def', 'now', 'epaRun'), run = get(off, 'off', 'now', 'epaRun');
  if (top(run) && bottom(runD)) notes.push(`${esc(off.short)}' run game is a top-8 unit against a bottom-8 run defense.`);
  if (bottom(run) && top(runD)) notes.push(`${esc(off.short)}' weak run game faces a top-8 run defense.`);
  const pass = get(off, 'off', 'now', 'epaPass'), passD = get(def, 'def', 'now', 'epaPass');
  if (top(pass) && bottom(passD)) notes.push(`${esc(off.short)}' passing game is top 8, against a bottom-8 pass defense.`);
  const hit = get(def, 'def', 'now', 'hit'), sacked = get(off, 'off', 'now', 'sacked');
  if (top(hit) && bottom(sacked)) notes.push(`${esc(def.short)} get home a lot, and ${esc(off.short)} give up sacks.`);
  return `<table class="slip adv scheme"><thead><tr><th></th><th class="num">${esc(def.short)} def</th><th class="num">${esc(off.short)} off</th></tr></thead>
    <tbody>${rows.map(([label, d, o]) => `<tr><td>${esc(label)}<div class="small muted">${esc(d.s.label)} / ${esc(o.s.label)}</div></td>
      <td class="num">${cell(d)}</td><td class="num">${cell(o)}</td></tr>`).join('')}</tbody></table>
    ${notes.length ? `<ul class="small scheme-notes">${notes.map((n) => `<li>${n}</li>`).join('')}</ul>` : '<p class="small muted">No big scheme mismatches.</p>'}`;
}

// League view: every team ranked on one scheme stat, with who calls it.
let schemeMetric = 'def.now.blitz';
function schemeLeagueHtml(teams, seasons) {
  if (!seasons) return '';
  const s = SCHEME_STATS.find((z) => statId(z) === schemeMetric) ?? SCHEME_STATS[0];
  const ranks = schemeRanks(teams);
  const sorted = teams.filter((t) => schemeVal(t, s) != null)
    .sort((a, b) => ranks.get(`${a.name}|${statId(s)}`).rank - ranks.get(`${b.name}|${statId(s)}`).rank);
  const group = (side, when, label) => `<optgroup label="${label}">${SCHEME_STATS.filter((z) => z.side === side && z.when === when)
    .map((z) => `<option value="${statId(z)}" ${statId(z) === statId(s) ? 'selected' : ''}>${esc(z.label)}</option>`).join('')}</optgroup>`;
  const coach = (t) => t.scheme?.coaches?.[s.side === 'def' ? 'dc' : 'oc'];
  return `<div class="card"><h3>Scheme rankings</h3>
    <label class="small">Stat <select id="scheme-metric">
      ${group('def', 'now', `Defense ${seasons.now}`)}${group('def', 'last', `Coverage ${seasons.last}`)}
      ${group('off', 'now', `Offense ${seasons.now}`)}${group('off', 'last', `Offense vs coverage ${seasons.last}`)}
    </select></label>
    ${s.tip ? `<p class="small muted">${esc(s.tip)}</p>` : ''}
    <table class="slip league"><thead><tr><th></th><th>Team</th><th>${s.side === 'def' ? 'DC' : 'OC'}</th><th class="num">${esc(s.label)}</th></tr></thead>
      <tbody>${sorted.map((t, i) => `<tr class="team-row" data-team="${esc(t.name)}"><td class="rank">${i + 1}</td>
        <td>${teamLogo(t.name, 'small')}<b>${esc(t.short ?? t.name)}</b></td>
        <td class="small">${esc(coach(t)?.name ?? '–')}${s.when === 'last' && s.side === 'def' && t.scheme?.coverage ? ` <span class="muted" title="His ${seasons.last} numbers with the ${esc(t.scheme.coaches.dcPrevTeam)}">(${esc(teams.find((x) => x.name === t.scheme.coaches.dcPrevTeam)?.abbr ?? '')} '${String(seasons.last).slice(2)})</span>`
          : s.when === 'last' && s.side === 'def' && t.scheme?.coaches?.sameDc === false ? ' <span class="warn-text" title="New DC since last season: these are his predecessor’s numbers">new</span>' : ''}</td>
        <td class="num">${schemeFmt(schemeVal(t, s), s.fmt)}</td></tr>`).join('')}</tbody></table>
    <p class="small muted">${schemeSourceNote(seasons)}</p></div>`;
}

// ---- Players (Stats/Data tab, NFL) -------------------------------------------

// Each team's players, as /api/players sent them, kept for this visit.
const playersCache = new Map();
let playerId = storage.get('parlay.player');
let playerView = storage.get('parlay.playerView') ?? 'season'; // 'season' | 'form' | 'career'
const GROUP_NAMES = { QB: 'Quarterbacks', RB: 'Running backs', WR: 'Receivers', TE: 'Tight ends', DL: 'Defensive line', LB: 'Linebackers', DB: 'Secondary', SPEC: 'Kickers & punters' };
// Always shown for a position; the rest only when he has some.
const CORE_ROWS = 4;

function statFmt(d, v, perGame = false) {
  if (v == null) return '–';
  if (d.rate) return v ? `${Math.round(v * 100)}%` : '–';
  if (perGame) return v.toFixed(1);
  return Number.isInteger(v) ? String(v) : v.toFixed(1);
}

async function renderPlayers(team) {
  const box = () => $('#players-view');
  let data = playersCache.get(team.name);
  if (!data) {
    data = await api(`/api/players?team=${encodeURIComponent(team.name)}`).catch((err) => (notice(err.message), null));
    if (!data) {
      if (box()) box().innerHTML = '<p class="small muted">Couldn’t load player stats. Try again in a few minutes.</p>';
      return;
    }
    playersCache.set(team.name, data);
  }
  if (!box() || researchTeam !== team.name || researchMode !== 'players') return; // moved on while it loaded
  box().innerHTML = playersHtml(team, data);
}

// Hit rates (Players view): how often he's cleared a line this season. The
// line is FanDuel's prop when one's posted for this week (anytime TD, pass
// TDs), or any number you type in for any stat.
const HIT_DEFAULT = { QB: 'passYds', RB: 'rushYds', WR: 'recYds', TE: 'recYds', DL: 'sacks', LB: 'tkl', DB: 'tkl', SPEC: 'fgm' };
let hitFor = null; // the player the settings below are for
let hitKey = null;
let hitLine = null; // null = his average, to the nearest half

const hitKeys = (p, data) => (data.shown[p.group] ?? []).filter((k) => !data.defs[k].rate && !data.defs[k].max);
const pctText = (x, n) => (n ? `${Math.round((x / n) * 100)}%` : '–');
// "4 of 9 (44%)"
const ofText = (x, n) => `<b>${x}</b> of ${n} <span class="muted">(${pctText(x, n)})</span>`;

function hitSetup(p, data) {
  if (hitFor !== p.id) {
    hitFor = p.id;
    hitKey = null;
    hitLine = null;
    // Start on his FanDuel prop when there is one.
    const bp = data.props?.[p.id];
    if (bp?.ptd) (hitKey = 'passTd'), (hitLine = bp.ptd.point);
    else if (bp?.td != null) (hitKey = 'anyTd'), (hitLine = 0.5);
  }
  const keys = hitKeys(p, data);
  if (!keys.includes(hitKey)) hitKey = keys.includes(HIT_DEFAULT[p.group]) ? HIT_DEFAULT[p.group] : keys[0];
  return keys;
}
const hitLineFor = (p) => hitLine ?? defaultLine(p.season.games ? p.season.stats[hitKey] / p.season.games : 0);

// Last 3, last 5 and the season against `line`, plus a dot per game (newest first).
function hitResultHtml(p, data, key, line) {
  const d = data.defs[key];
  const vals = p.log.map((g) => g.stats[key]);
  const row = (label, list) => {
    const r = hitRate(list, line);
    return `<tr><td>${label}</td><td class="num">${ofText(r.over, r.n)}</td><td class="num muted">${r.under}${r.push ? ` · ${r.push} push` : ''}</td></tr>`;
  };
  const dots = p.log.map((g) => {
    const v = g.stats[key];
    const cls = v > line ? 'win' : v < line ? 'loss' : 'push';
    const tip = `<b>${statFmt(d, v)} ${esc(d.label.toLowerCase())}</b> ${g.home ? 'vs' : '@'} <b>${esc(g.opp)}</b> <span class="muted">· Week ${g.week}</span>`;
    return `<button type="button" class="dot ${cls}" data-tip="${esc(tip)}" aria-label="${esc(`Week ${g.week}: ${statFmt(d, v)} ${d.label}`)}">${v > line ? 'O' : v < line ? 'U' : 'P'}</button>`;
  }).join('');
  if (!vals.length) return '<p class="small muted">No games this season yet.</p>';
  return `<table class="slip hit-table"><thead><tr><th></th><th class="num">Over ${line}</th><th class="num">Under</th></tr></thead><tbody>
      ${vals.length > 3 ? row('Last 3', vals.slice(0, 3)) : ''}
      ${vals.length > 5 ? row('Last 5', vals.slice(0, 5)) : ''}
      ${row(`${data.season} season`, vals)}
    </tbody></table>
    <div class="small muted last5 hit-dots">Newest first: ${dots}</div>`;
}

// FanDuel's props for him this week, each with how often he'd have hit it.
function bookPropsHtml(p, data) {
  const bp = data.props?.[p.id];
  if (!bp) return '';
  const g = data.propsGame;
  const rows = [];
  const season = (key, line) => hitRate(p.log.map((x) => x.stats[key]), line);
  const last5 = (key, line) => hitRate(p.log.slice(0, 5).map((x) => x.stats[key]), line);
  if (bp.td != null) {
    const s = season('anyTd', 0.5), l = last5('anyTd', 0.5);
    rows.push(`<tr><td><b>Anytime TD</b> <span class="muted">${fmtOdds(bp.td)}</span><div class="small muted">Book: ${Math.round(impliedProb(bp.td) * 100)}%</div></td>
      <td class="num">${pctText(s.over, s.n)}<div class="small muted">${s.over} of ${s.n}</div></td>
      <td class="num">${l.n > 0 && s.n > 5 ? `${l.over} of ${l.n}` : '–'}</td>
      <td class="num"><button type="button" class="link small" data-hit-use="anyTd" data-hit-line="0.5">Check</button></td></tr>`);
  }
  if (bp.ptd) {
    const s = season('passTd', bp.ptd.point), l = last5('passTd', bp.ptd.point);
    rows.push(`<tr><td><b>Pass TDs o${bp.ptd.point}</b> <span class="muted">${bp.ptd.over != null ? fmtOdds(bp.ptd.over) : ''}</span><div class="small muted">Book: ${bp.ptd.over != null ? `${Math.round(impliedProb(bp.ptd.over) * 100)}%` : '–'}</div></td>
      <td class="num">${pctText(s.over, s.n)}<div class="small muted">${s.over} of ${s.n}</div></td>
      <td class="num">${l.n > 0 && s.n > 5 ? `${l.over} of ${l.n}` : '–'}</td>
      <td class="num"><button type="button" class="link small" data-hit-use="passTd" data-hit-line="${bp.ptd.point}">Check</button></td></tr>`);
  }
  return `<h4>${esc(data.book ?? 'FanDuel')} this week${g ? ` ${g.home ? 'vs' : '@'} ${teamLogo(g.opp, 'small')}${esc(abbr(g.opp))}` : ''}</h4>
    <table class="slip hit-table"><thead><tr><th></th><th class="num">Hit, season</th><th class="num">Last 5</th><th></th></tr></thead><tbody>${rows.join('')}</tbody></table>
    <p class="small muted">"Book" is the chance FanDuel's price implies (including its cut). If he's hit it more often than that, the bet may be worth a look; fewer, the price may be too short.</p>`;
}

function hitCardHtml(p, data) {
  const keys = hitSetup(p, data);
  const line = hitLineFor(p);
  return `<div class="card hit-card">
      <h3>Hit rate</h3>
      ${bookPropsHtml(p, data)}
      <h4>Any line</h4>
      <div class="hit-calc">
        <select id="hit-stat" aria-label="Stat">${keys.map((k) => `<option value="${k}" ${k === hitKey ? 'selected' : ''}>${esc(data.defs[k].label)}</option>`).join('')}</select>
        <label class="small">Over <input id="hit-line" type="number" inputmode="decimal" step="0.5" min="0" value="${line}" aria-label="Line"></label>
        ${hitLine == null ? '<span class="small muted">(his average)</span>' : ''}
      </div>
      <div id="hit-result">${hitResultHtml(p, data, hitKey, line)}</div>
      <p class="small muted">Games he played this season, including ones where he didn't record a stat. Bye weeks and games he missed aren't counted.</p>
    </div>`;
}

// The player on screen, for the hit-rate box's typing.
let shownPlayer = null;

function playersHtml(team, data) {
  const { players, defs, shown } = data;
  if (!players.length) return '<p class="small muted">No stats for this team yet this season.</p>';
  const p = players.find((x) => x.id === playerId) ?? players[0];
  shownPlayer = { p, data };
  const groups = [...new Set(players.map((x) => x.group))];
  const pick = `<span class="team-select player-select"><select id="player-pick" aria-label="Player">${groups.map((g) => `<optgroup label="${esc(GROUP_NAMES[g] ?? g)}">
    ${players.filter((x) => x.group === g).map((x) => `<option value="${esc(x.id)}" ${x.id === p.id ? 'selected' : ''}>${esc(x.name)} (${esc(x.pos)})</option>`).join('')}</optgroup>`).join('')}</select></span>`;
  const views = [['season', `${data.season}`], ['form', 'Form'], ['career', 'Career']];
  const toggle = `<div class="mode-switch player-views" role="tablist">${views.map(([v, label]) => `<button type="button" data-pview="${v}" class="${playerView === v ? 'active' : ''}">${label}</button>`).join('')}</div>`;

  // Rows: the position's stats, leaving out side ones he has none of.
  const keys = (shown[p.group] ?? []).filter((k, i) => i < CORE_ROWS || (playerView === 'career' ? p.career : p.season).stats[k]);
  const perGame = (stats, games, k) => (defs[k].rate || defs[k].max ? stats[k] : games ? stats[k] / games : null);
  let head = '';
  let table = '';
  if (playerView === 'form') {
    const games = p.form;
    const avg = (k) => (defs[k].max ? Math.max(...games.map((g) => g.stats[k])) : games.reduce((t, g) => t + g.stats[k], 0) / games.length);
    // Avg vs his season per game: a clear step up or down gets an arrow.
    const trend = (k) => {
      const now = avg(k), usual = perGame(p.season.stats, p.season.games, k);
      if (defs[k].max || !usual || p.season.games <= games.length) return '';
      const diff = (now - usual) / usual;
      if (Math.abs(diff) < 0.15) return '';
      const good = diff > 0 !== defs[k].bad;
      return ` <span class="small ${good ? 'pos' : 'neg'}" title="${diff > 0 ? 'Above' : 'Below'} his season average (${statFmt(defs[k], usual, true)})">${diff > 0 ? '▲' : '▼'}</span>`;
    };
    head = `<p class="small muted">His last ${games.length} game${games.length === 1 ? '' : 's'} played, newest first. Bye weeks and games he missed are skipped. ▲▼ = 15%+ above or below his ${data.season} average.</p>`;
    table = `<table class="slip player-stats"><thead><tr><th></th>${games.map((g) => `<th class="num">Wk ${g.week}<br><span class="muted small">${g.home ? 'vs' : '@'} ${esc(g.opp)}${g.quiet ? '*' : ''}</span></th>`).join('')}<th class="num">Avg</th></tr></thead>
      <tbody>${keys.map((k) => `<tr><td>${esc(defs[k].label)}</td>${games.map((g) => `<td class="num">${statFmt(defs[k], g.stats[k])}</td>`).join('')}
        <td class="num"><b>${statFmt(defs[k], avg(k), !defs[k].max)}</b>${trend(k)}</td></tr>`).join('')}</tbody></table>
      ${games.some((g) => g.quiet) ? '<p class="small muted">* Played (from the snap counts) without recording a stat.</p>' : ''}`;
  } else {
    const c = playerView === 'career' ? p.career : p.season;
    const rows = playerView === 'career' ? keys.filter((k) => !defs[k].rate) : keys;
    head = playerView === 'career'
      ? `<p class="small muted">${c.seasons} season${c.seasons === 1 ? '' : 's'} (${c.from}–${data.season}) · ${c.games} games, regular season only${c.from <= data.careerFrom ? ` (nflverse starts in ${data.careerFrom})` : ''}.</p>`
      : `<p class="small muted">${c.games} game${c.games === 1 ? '' : 's'} played this regular season, through Week ${data.through}.</p>`;
    table = `<table class="slip player-stats"><thead><tr><th></th><th class="num">Total</th><th class="num">Per game</th></tr></thead>
      <tbody>${rows.map((k) => `<tr><td>${esc(defs[k].label)}</td>
        <td class="num">${defs[k].rate ? '–' : statFmt(defs[k], c.stats[k])}</td>
        <td class="num"><b>${statFmt(defs[k], perGame(c.stats, c.games, k), true)}</b></td></tr>`).join('')}</tbody></table>`;
  }
  return `<div class="player-pick">${pick}</div>
    <div class="card player-card">
      <div class="player-name">${playerPhoto(p.photo, 'player-photo')}<span class="player-name-text"><b>${esc(p.name)}</b><span class="muted small">${teamLogo(team.name, 'small')}${esc(p.pos)} · ${esc(team.short ?? team.name)}</span></span></div>
      ${toggle}${head}${table}
    </div>
    ${hitCardHtml(p, data)}
    <p class="small muted">From nflverse's free stat files, usually updated the morning after games. Regular season only.</p>`;
}

// One team's season: record, against the spread, over/under, strength of
// schedule, and every game; or (Compare mode) two teams' offense vs defense
// side by side, or (League mode) every team ranked. Season-wide (not tied to the week up top).
// popup: { el, away, home } draws just the Compare view for those two teams
// into el (the game cards' Matchup button) and leaves this tab alone.
async function renderResearch(quiet = false, popup = null) {
  const target = popup?.el ?? $('#research');
  if (!quiet || !target.innerHTML) target.innerHTML = '<p class="muted">Loading team stats…</p>';
  const data = await api(`/api/research?team=${encodeURIComponent(popup?.away ?? researchTeam ?? '')}`).catch((err) => (notice(err.message), null));
  if (!data) return;
  const teams = data.teams;
  addTeams(Object.fromEntries(teams.filter((x) => x.logo).map((x) => [x.name, { short: x.short, abbr: x.abbr, logo: x.logo }])));
  // Default: the team you looked at last, else one from this week's first game.
  if (!teams.some((t) => t.name === researchTeam)) {
    const first = week.games.find((g) => !g.started) ?? week.games[0];
    researchTeam = teams.find((t) => t.name === first?.away)?.name ?? teams[0].name;
  }
  const t = teams.find((x) => x.name === researchTeam);
  const next = t.log.find((e) => !e.final);
  // The logo sits inside the dropdown box, beside the selected team's name.
  const teamPick = (id, selected) => `<span class="team-select">${teamLogo(selected)}<select id="${id}" aria-label="Team">${teams.map((x) => `<option value="${esc(x.name)}" ${x.name === selected ? 'selected' : ''}>${esc(x.name)}</option>`).join('')}</select></span>`;
  const modeSwitch = `<div class="mode-switch" id="research-mode" role="tablist">
    <button type="button" data-mode="team" class="${researchMode === 'team' ? 'active' : ''}">Team</button>
    <button type="button" data-mode="compare" class="${researchMode === 'compare' ? 'active' : ''}">Compare</button>
    <button type="button" data-mode="league" class="${researchMode === 'league' ? 'active' : ''}">League</button>
    ${league === 'nfl' ? `<button type="button" data-mode="players" class="${researchMode === 'players' ? 'active' : ''}">Players</button>` : ''}
  </div>`;
  if (researchMode === 'players' && league !== 'nfl') researchMode = 'team';
  if (!popup && researchMode === 'players') {
    $('#research').innerHTML = `${modeSwitch}<label class="team-pick">${teamPick('research-team', t.name)}</label><div id="players-view"><p class="muted">Loading players…</p></div>`;
    renderPlayers(t);
    return;
  }

  if (!popup && researchMode === 'league') {
    $('#research').innerHTML = modeSwitch + schemeLeagueHtml(teams, data.schemeSeasons) + leagueHtml(teams);
    return;
  }

  const kickTime = (iso) => new Date(iso).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const day = (iso) => new Date(iso).toLocaleDateString([], { weekday: 'short', month: 'numeric', day: 'numeric' });
  const mark = (r) => ({ W: '<span class="mark win">✓</span>', L: '<span class="mark loss">✗</span>', P: '<span class="mark push">P</span>' })[r] ?? '';

  // Each section of a team's page, contents only: Team shows one team's,
  // Compare puts two teams' side by side.
  const recordBody = (x) => {
    // Each dot is a game: hover or tap it for the score and opponent.
    const games = x.log.filter((e) => e.result).slice(-5);
    const word = { W: 'Won', L: 'Lost', T: 'Tied' };
    const dots = games.map((e) => {
      const tip = `<b class="${e.result === 'W' ? 'pos' : e.result === 'L' ? 'neg' : ''}">${word[e.result]} ${esc(e.score)}</b>
        ${e.home ? 'vs' : '@'} ${teamLogo(e.oppName, 'small')}<b>${esc(e.opp)}</b> <span class="muted">· Week ${e.week}</span>`;
      return `<button type="button" class="dot ${e.result === 'W' ? 'win' : e.result === 'L' ? 'loss' : 'push'}" data-tip="${esc(tip)}"
        aria-label="${esc(`${word[e.result]} ${e.score} ${e.home ? 'vs' : 'at'} ${e.opp}, Week ${e.week}`)}">${e.result}</button>`;
    }).join('');
    return `<div class="statline">
        <div><b>${wlt(x.record)}</b><span>overall</span></div>
        <div><b>${wlt(x.home)}</b><span>home</span></div>
        <div><b>${wlt(x.away)}</b><span>away</span></div>
        ${x.streak ? `<div><b>${x.streak}</b><span>streak</span></div>` : ''}
      </div>
      ${dots ? `<div class="small muted last5">Last ${games.length}: ${dots}</div>` : ''}
      <div class="small muted">Points per game: <b>${x.ppg?.toFixed(1) ?? '–'}</b> scored · <b>${x.papg?.toFixed(1) ?? '–'}</b> allowed · <b class="${netClass(x.margin ?? 0)}">${signedPts(x.margin)}</b> margin</div>`;
  };
  const injuriesNote = 'Roster position, depth-chart standing, and how long they\'ve carried the tag. From ESPN, refreshed every few hours.';
  const injuriesBody = (x) => injuryTable(x.injuries ?? []);
  const statsBody = (x) => (x.advGames
    ? `${advTable(x, x, 'Offense', 'Defense')}
      <div class="small muted">Turnover margin <b class="${netClass(x.turnoverMargin ?? 0)}">${signedPts(x.turnoverMargin)}</b>/gm${x.turnoverMarginRank ? ` (${ordinal(x.turnoverMarginRank)})` : ''}
        · Time of possession <b>${mmss(x.possessionPerGame)}</b>/gm
        · Penalties <b>${fmt1(x.penaltiesPerGame)}</b> for <b>${fmt1(x.penaltyYdsPerGame)}</b> yds/gm${x.penaltyYdsPerGameRank ? ` (${ordinal(x.penaltyYdsPerGameRank)} fewest)` : ''}</div>`
    : '<p class="small muted">No box scores yet for their finished games.</p>');
  const atsBody = (x) => `${x.atsGames ? `<div class="statline">
        <div><b>${wlt(x.ats)}</b><span>ATS${wlPct(x.ats)}</span></div>
        <div><b>${wlt(x.atsFav)}</b><span>as favorite</span></div>
        <div><b>${wlt(x.atsDog)}</b><span>as underdog</span></div>
      </div>
      <div class="small muted">Home ${wlt(x.atsHome)} · Away ${wlt(x.atsAway)} · Beats the spread by <b>${signedPts(x.coverAvg)}</b> pts a game on average</div>`
      : '<p class="small muted">No lines on file for their games yet.</p>'}
      <h4>Over / under</h4>
      ${x.ou.w + x.ou.l + x.ou.t ? `<div class="small">Overs <b>${x.ou.w}</b> · Unders <b>${x.ou.l}</b>${x.ou.t ? ` · Pushes ${x.ou.t}` : ''}</div>
        <div class="small muted">Their games average <b>${x.avgTotal.toFixed(1)}</b> points vs. a <b>${x.avgLineTotal.toFixed(1)}</b> line</div>`
      : '<p class="small muted">No totals on file yet.</p>'}`;
  const sosNote = `Opponents' combined win % this season. 1st = hardest of ${teams.length}.`;
  // College: ESPN has no injury reports to speak of, so that card is left out.
  const showInjuries = data.injuries !== false;
  const schemes = data.schemeSeasons; // NFL only
  // College opponents outside the Power 5 have no page of their own.
  const hasPage = (name) => teams.some((x) => x.name === name);
  const sosBody = (x) => `<div class="statline">
        <div><b>${winPctText(x.sosPlayed)}</b><span>played${x.sosPlayedRank ? ` · ${ordinal(x.sosPlayedRank)}` : ''}</span></div>
        <div><b>${winPctText(x.sosLeft)}</b><span>still to play${x.sosLeftRank ? ` · ${ordinal(x.sosLeftRank)}` : ''}</span></div>
      </div>`;
  const logBody = (x) => `<table class="slip log">
        <thead><tr><th>Wk</th><th>Opp</th><th>Result</th><th class="num">Spread</th><th class="num">Total</th></tr></thead>
        <tbody>${x.log.map((e) => `<tr class="${e.final ? '' : 'upcoming'}">
          <td>${e.week}</td>
          <td>${e.home ? '' : '@'}${teamLogo(e.oppName, 'small')}${esc(e.oppAbbr ?? e.opp)}</td>
          <td>${e.final ? `<b class="${e.result === 'W' ? 'pos' : e.result === 'L' ? 'neg' : ''}">${e.result}</b> ${esc(e.score)}` : `<span class="muted small">${esc(day(e.date))}</span>`}</td>
          <td class="num">${esc(lineText(e.line))} ${mark(e.cover)}</td>
          <td class="num">${e.total ?? '–'}${e.ou ? ` <span class="muted">${e.ou}</span>` : ''}</td>
        </tr>`).join('')}</tbody>
      </table>`;
  const note = (text) => (text ? `<p class="small muted">${text}</p>` : '');
  const sourcesNote = `<p class="small muted">Scores and lines come from ESPN (the closing line for finished games); games ESPN has no line for use the ${esc(data.book ?? 'sportsbook')} line saved here.
      ✓ = covered the spread, O/U = went over or under the total. A season is a small sample, and the line already prices in most of what these numbers show.</p>`;

  if (popup || researchMode === 'compare') {
    let a;
    let b;
    if (popup) {
      // The schedule's names can differ a little from ESPN's (college).
      const norm = (s) => String(s ?? '').toLowerCase().replace(/[^a-z]/g, '');
      const find = (name) => teams.find((x) => x.name === name)
        ?? teams.find((x) => norm(x.name) === norm(name))
        ?? teams.find((x) => norm(x.short).length >= 4 && norm(name).includes(norm(x.short)));
      a = find(popup.away);
      b = find(popup.home);
      if (!a || !b) {
        target.innerHTML = `<p class="muted">No season stats for ${esc(a ? popup.home : popup.away)} yet.</p>`;
        return;
      }
    } else {
      if (!teams.some((x) => x.name === compareA)) compareA = t.name;
      if (!teams.some((x) => x.name === compareB) || compareB === compareA) {
        compareB = teams.find((x) => x.name === next?.oppName)?.name ?? teams.find((x) => x.name !== compareA)?.name;
      }
      a = teams.find((x) => x.name === compareA);
      b = teams.find((x) => x.name === compareB);
    }
    const matchup = (off, def) => foldCard(`compare-${off === a ? 'ab' : 'ba'}`,
      `${teamLogo(off.name, 'small')}${esc(off.short)} offense vs ${teamLogo(def.name, 'small')}${esc(def.short)} defense`,
      a.advGames || b.advGames ? advTable(off, def, `${off.short} off`, `${def.short} def`) : '<p class="small muted">No box scores yet.</p>');
    // One section of the Team page, with both teams side by side.
    const pair = (id, title, text, body) => foldCard(`compare-${id}`, title, `${note(text)}<div class="pair">${[a, b].map((x) => `
      <div class="pair-col"><div class="pair-name">${teamLogo(x.name)}<b>${esc(x.short)}</b></div>${body(x)}</div>`).join('')}</div>`);
    target.innerHTML = `
      ${popup ? '' : `${modeSwitch}
      <div class="team-pick">${teamPick('compare-a', a.name)}<span class="muted small">vs</span>${teamPick('compare-b', b.name)}</div>`}
      ${matchup(a, b)}
      ${matchup(b, a)}
      <p class="small muted">Per game this season from ESPN's box scores. Ranks are out of ${teams.length} (1st = best). A season is a small sample.</p>
      ${pair('record', 'Record', '', recordBody)}
      ${showInjuries ? pair('injuries', 'Injuries', injuriesNote, injuriesBody) : ''}
      ${pair('stats', 'Offensive/Defensive Stats', 'Per game this season. Offense is what they do; defense is what they allow.', statsBody)}
      ${schemes ? foldCard('compare-scheme-ab', `${teamLogo(a.name, 'small')}${esc(a.short)} offense vs ${teamLogo(b.name, 'small')}${esc(b.short)} defense: scheme`, schemeMatchup(a, b, teams, schemes)) : ''}
      ${schemes ? foldCard('compare-scheme-ba', `${teamLogo(b.name, 'small')}${esc(b.short)} offense vs ${teamLogo(a.name, 'small')}${esc(a.short)} defense: scheme`, schemeMatchup(b, a, teams, schemes)) : ''}
      ${schemes ? pair('scheme', 'Coaches &amp; scheme', schemeSourceNote(schemes), (x) => schemeBody(x, teams, schemes)) : ''}
      ${pair('ats', 'Against the spread', '', atsBody)}
      ${pair('sos', 'Strength of schedule', sosNote, sosBody)}
      ${pair('log', 'Game log', '', logBody)}
      ${sourcesNote}`;
    return;
  }

  const html = `
    ${modeSwitch}
    <label class="team-pick">${teamPick('research-team', t.name)}</label>
    ${next ? `<div class="card next-game">
      <div class="next-line"><span class="muted">Next game</span> <b>${next.home ? 'vs' : '@'} ${teamLogo(next.oppName)}${esc(next.opp)}</b> <span>${esc(kickTime(next.date))}</span>
        ${next.line != null ? `<span class="small muted line-info">· Spread ${esc(lineText(next.line))}${next.total != null ? ` · Total ${next.total}` : ''}</span>` : ''}</div>
      ${hasPage(next.oppName) ? `<button type="button" class="link small" data-team="${esc(next.oppName)}" aria-label="See ${esc(next.opp)}"><span class="see-text">See ${teamLogo(next.oppName, 'small')}${esc(next.opp)} </span>→</button>` : ''}
    </div>` : ''}
    ${foldCard('team-record', 'Record', recordBody(t))}
    ${showInjuries ? foldCard('team-injuries', 'Injuries', note(injuriesNote) + injuriesBody(t)) : ''}
    ${foldCard('team-stats', 'Offensive/Defensive Stats', note(`Per game this season${t.advGames ? `, from ${t.advGames} box score${t.advGames === 1 ? '' : 's'}` : ''}. Offense is what they do; defense is what they allow.`) + statsBody(t))}
    ${schemes ? foldCard('team-scheme', 'Coaches &amp; scheme', schemeBody(t, teams, schemes) + note(schemeSourceNote(schemes))) : ''}
    ${foldCard('team-ats', 'Against the spread', atsBody(t))}
    ${foldCard('team-sos', 'Strength of schedule', note(sosNote) + sosBody(t))}
    ${foldCard('team-log', 'Game log', logBody(t))}
    ${sourcesNote}`;
  $('#research').innerHTML = html;
}

// League view: how favorites, underdogs, home teams, and overs are doing, then
// every team ranked against the spread and on over/unders. Tap a team to
// open its page.
function leagueHtml(teams) {
  const sum = (key) => teams.reduce((r, t) => ({ w: r.w + t[key].w, l: r.l + t[key].l, t: r.t + t[key].t }), { w: 0, l: 0, t: 0 });
  const rate = (r) => (r.w + r.l ? r.w / (r.w + r.l) : null);
  const pctTxt = (p) => (p == null ? '–' : `${Math.round(p * 100)}%`);
  // Each game shows up once as a favorite and once as an underdog (and once
  // home, once away). Each total shows up twice (both teams), so halve it.
  const fav = sum('atsFav');
  const dog = sum('atsDog');
  const home = sum('atsHome');
  const away = sum('atsAway');
  const ou = sum('ou');
  const overs = { w: ou.w / 2, l: ou.l / 2, t: ou.t / 2 };
  const trend = (label, r, note) => `<div><b>${pctTxt(rate(r))}</b><span>${label}</span><span class="small">${note}</span></div>`;
  const trends = `<div class="card"><h3>League trends</h3>
    <p class="small muted">Every game with a line this season.</p>
    <div class="statline trends">
      ${trend('favorites cover', fav, wlt(fav))}
      ${trend('underdogs cover', dog, wlt(dog))}
      ${trend('home teams cover', home, wlt(home))}
      ${trend('road teams cover', away, wlt(away))}
      ${trend('overs hit', overs, `${overs.w}-${overs.l}${overs.t ? `-${overs.t}` : ''}`)}
    </div></div>`;

  const row = (t, i, cells) => `<tr class="team-row" data-team="${esc(t.name)}"><td class="rank">${i + 1}</td>
    <td>${teamLogo(t.name, 'small')}<b>${esc(t.short ?? t.name)}</b></td>${cells}</tr>`;
  const ats = teams.filter((t) => t.atsGames)
    .sort((a, b) => rate(b.ats) - rate(a.ats) || b.coverAvg - a.coverAvg);
  const atsTable = `<div class="card"><h3>Against the spread</h3>
    <p class="small muted">Best cover rate first. "+/−" is how many points a game they beat (or missed) the spread by, on average.</p>
    ${ats.length ? `<table class="slip league"><thead><tr><th></th><th>Team</th><th class="num">ATS</th><th class="num">Cover</th><th class="num">+/−</th></tr></thead>
      <tbody>${ats.map((t, i) => row(t, i, `<td class="num">${wlt(t.ats)}</td><td class="num">${pctTxt(rate(t.ats))}</td>
        <td class="num ${netClass(t.coverAvg)}">${signedPts(t.coverAvg)}</td>`)).join('')}</tbody></table>`
      : '<p class="small muted">No lines on file yet.</p>'}</div>`;

  const ouTeams = teams.filter((t) => t.ou.w + t.ou.l + t.ou.t)
    .sort((a, b) => rate(b.ou) - rate(a.ou) || (b.avgTotal - b.avgLineTotal) - (a.avgTotal - a.avgLineTotal));
  const ouTable = `<div class="card"><h3>Over / under</h3>
    <p class="small muted">Most overs first. "Pts vs line" is how far their games' scoring lands above or below the total, on average.</p>
    ${ouTeams.length ? `<table class="slip league"><thead><tr><th></th><th>Team</th><th class="num">O-U</th><th class="num">Over</th><th class="num">Pts vs line</th></tr></thead>
      <tbody>${ouTeams.map((t, i) => row(t, i, `<td class="num">${t.ou.w}-${t.ou.l}${t.ou.t ? `-${t.ou.t}` : ''}</td><td class="num">${pctTxt(rate(t.ou))}</td>
        <td class="num">${signedPts(t.avgTotal - t.avgLineTotal)}</td>`)).join('')}</tbody></table>`
      : '<p class="small muted">No totals on file yet.</p>'}</div>`;

  return `${trends}${atsTable}${ouTable}
    <p class="small muted">Tap a team to see its page. Lines are ESPN's closing lines. A few weeks is a small sample, and the lines adjust to these trends quickly.</p>`;
}

let placingId = null; // Bet Slip parlay whose payout box is open
let stakesEditId = null; // Bet Slip parlay whose "Edit stakes" form is open

// quiet: same as renderParlays (no placeholder, keep your scroll spot).
async function renderSlip(quiet = false) {
  const y = window.scrollY;
  if (!quiet) $('#slip').innerHTML = '<p class="muted">Loading…</p>';
  const [data, bank] = await Promise.all([
    api(withWeek('/api/slip')).catch((err) => (notice(err.message), null)),
    isPast() ? null : api(`/api/bank?me=${encodeURIComponent(me ?? '')}`).catch(() => null),
  ]);
  if (!data) return;
  bankInfo = bank;
  const past = isPast();
  const bankCard = bank ? bankHtml(bank) : '';
  if (!data.parlays.length) {
    $('#slip').innerHTML = `${bankCard}<div class="card muted">${past
      ? `Nobody put money on a parlay in ${esc(week.label)}.`
      : 'Nobody has put money on a parlay yet. Do that on the Parlays tab.'}</div>`;
    if (quiet) window.scrollTo(0, y);
    return;
  }
  // Bets placed since balances started pay out to balances, not by Venmo.
  const viaBank = (p) => !!(data.bankStart && p.placed && p.placed.at >= data.bankStart);
  const grand = data.parlays.reduce((sum, p) => sum + p.total, 0);
  // Parlays still in play (to place, or placed and waiting on games) stay on
  // top; finished ones move to a grayed-out section at the bottom.
  const active = data.parlays.filter((p) => p.status === 'pending');
  const finished = data.parlays.filter((p) => p.status !== 'pending');
  const toPlace = active.filter((p) => !p.placed);
  const left = toPlace.reduce((sum, p) => sum + p.total, 0);
  // Winnings (or push refunds) not yet paid out, by person. Each person's
  // share is proportional to their stake.
  const owed = {};
  for (const p of finished) {
    if (!['won', 'push'].includes(p.status) || p.paidOut || viaBank(p)) continue;
    for (const [who, amt] of Object.entries(p.stakes)) owed[who] = (owed[who] ?? 0) + (p.returned * amt) / p.total;
  }
  const owedTotal = Object.values(owed).reduce((a, b) => a + b, 0);
  const at = (t) => new Date(t).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' });
  const card = (p, i) => {
    // The banker can drop a leg the sportsbook wouldn't take, before placing.
    const canDrop = week.canEditStakes && !p.placed && !past && p.legs.length > 1;
    // ...and change a leg to an alternate line (spread, total) or odds.
    const canFix = week.canEditStakes && !p.placed && !past;
    const legs = p.legs.map((l) => `<li>${gradeMark(l.grade) || '<span class="mark">·</span>'}<span><b>${betLabel(l.label)}</b> <span class="muted">${fmtOdds(l.price)}</span>${canDrop ? ` <button type="button" class="link small danger" data-remove-leg="${esc(l.key)}" data-id="${esc(p.id)}" data-label="${esc(l.label)}">remove</button>` : ''}${canFix && ['spread', 'total', 'ml'].includes(l.key.split('|')[1]) ? ` <button type="button" class="link small" data-edit-leg="${esc(l.key)}" data-id="${esc(p.id)}" data-label="${esc(l.label)}" data-market="${esc(l.key.split('|')[1])}" data-point="${l.point ?? ''}" data-price="${l.price}">edit line</button>` : ''}${l.alt ? ' <span class="chip tag">alt line</span>' : ''}${legSub(l)}${l.grade === 'pending' && !l.alt ? lineMoved(l, data.book) : ''}</span></li>`).join('');
    const rows = Object.entries(p.stakes).map(([who, amt]) => `<tr>
        <td>${esc(who)}${who === me && !p.placed && !past ? ` <button type="button" class="link danger" data-slip-out="${esc(p.id)}">remove</button>` : ''}</td>
        <td class="num">${money(amt)}</td><td class="num">${money(amt * (payMultiplier(p) - 1))}</td><td class="num">${money(amt * payMultiplier(p))}</td></tr>`).join('');
    return `<div class="card parlay ${p.placed ? 'placed' : ''} ${p.status !== 'pending' ? `done ${p.status}` : ''}" data-parlay-id="${esc(p.id)}">
      <div class="head">
        <div><span class="muted small">Bet ${i + 1}</span> ${p.placed ? '<span class="chip placed">✓ Placed</span>' : ''} ${statusChip(p.status, p.returned, p.total)} ${p.paidOut ? '<span class="chip paid">💵 Paid out</span>' : ''}${titleHtml(p, !past)}<div class="small muted">${betKind(p)}</div></div>
        <div class="odds-col"><div class="odds">${oddsText(p)}</div>${copyButton(p)}</div>
      </div>
      ${p.sameGame && !p.placed?.payout && !past ? `<div class="lines">Same-game parlay: ${esc(data.book ?? 'the sportsbook')} prices these together, so the real payout will differ from this estimate. Enter it when you mark it placed.</div>` : ''}
      ${p.stillOption || p.placed || past ? '' : '<div class="lines">Picks changed since people bought in, so this parlay is no longer one of the current options. Double-check before placing it.</div>'}
      <ul class="graded-legs">${legs}</ul>
      <table class="slip">
        <thead><tr><th>Who</th><th class="num">Stake</th><th class="num">Profit</th><th class="num">Payout</th></tr></thead>
        <tbody>${stakesEditId === p.id && !p.placed && !past ? `<tr><td colspan="4">
          <form class="stakes-form" data-id="${esc(p.id)}">
            ${week.players.map((who) => `<label class="stake-box">${esc(who)} $<input type="number" name="${esc(who)}" inputmode="decimal" min="0" step="1" value="${p.stakes[who] ?? ''}" placeholder="0"></label>`).join('')}
            <button type="submit" class="primary">Save</button>
            <button type="button" class="link small" data-act="cancel-stakes">Cancel</button>
          </form></td></tr>` : rows}</tbody>
        <tfoot><tr><th>Total</th><th class="num">${money(p.total)}</th><th class="num">${money(p.payout - p.total)}</th><th class="num">${isEstimate(p) ? '≈' : ''}${money(p.payout)}</th></tr></tfoot>
      </table>
      ${isEstimate(p) && !past ? `<p class="small muted up-to-note">Same-game estimate. The most it could pay is ${money(p.upTo)} (the odds multiplied); ${esc(data.book ?? 'the sportsbook')} pays less because the legs move together.</p>` : ''}
      <div class="place-row">
        ${past
          ? `<span class="small muted">${p.placed
              ? `Placed by ${esc(p.placed.by)} ${esc(at(p.placed.at))}.${p.placed.payout ? ` ${esc(data.book ?? 'Sportsbook')} payout: ${money(p.placed.payout)}.` : ''}`
              : 'Never marked placed.'}</span>`
          : placingId === p.id
          ? `<form class="payout-form" data-id="${esc(p.id)}">
               <label>${esc(data.book ?? 'Sportsbook')} total payout $
                 <input name="payout" type="number" inputmode="decimal" step="0.01" min="0" value="${(p.placed?.payout ?? p.estimate).toFixed(2)}"></label>
               <button type="submit" class="primary">Save</button>
               <button type="button" class="link" data-act="cancel-place">Cancel</button>
               <p class="small muted">The payout ${esc(data.book ?? 'the sportsbook')} shows for the whole bet, stake included.
                 The site estimated ${p.sameGame ? '≈' : ''}${money(p.estimate)}${p.sameGame ? ` (up to ${money(p.upTo)})` : ''}${p.legs.some((l) => l.current && !sameLine(l.current, l)) ? ' (some lines have moved since)' : ''}.</p>
             </form>`
          : p.placed
          ? `<span class="small muted">Placed by ${esc(p.placed.by)} ${esc(at(p.placed.at))}. Stakes are locked.
               ${p.placed.payout ? `<br>${esc(data.book ?? 'Sportsbook')} pays <b>${money(p.placed.payout)}</b>${Math.abs(p.placed.payout - p.estimate) >= 0.01 ? ` (site estimated ${money(p.estimate)})` : ''}.` : ''}</span>
             <button type="button" class="link" data-edit-payout="${esc(p.id)}">${p.placed.payout ? 'Edit payout' : 'Add payout'}</button>
             <button type="button" class="link" data-place="${esc(p.id)}" data-val="0">Undo</button>`
          : `${bookSlipLink(p.legs) || p.legs.some(needsAltLink) ? fdButton(p, data.book ?? 'FanDuel') : ''}
             <button type="button" class="primary" data-edit-payout="${esc(p.id)}">Mark placed</button>
             <span class="small muted">Tap after you've placed it at ${esc(data.book ?? 'the sportsbook')}.</span>
             ${week.canEditStakes ? `<button type="button" class="link small" data-edit-stakes="${esc(p.id)}">Edit stakes</button>` : ''}
             ${deleteHtml(p, true)}`}
      </div>
      ${['won', 'push'].includes(p.status) ? `<div class="place-row">
        ${viaBank(p)
          ? `<span class="small muted">${p.status === 'push' ? 'Stakes went' : 'Winnings went'} back to everyone’s balance ✓</span>`
          : p.paidOut
          ? `<span class="small muted">Paid out by ${esc(p.paidOut.by)} ${esc(at(p.paidOut.at))}.</span>
             <button type="button" class="link" data-paid="${esc(p.id)}" data-val="0">Not paid yet</button>`
          : `<button type="button" class="primary" data-paid="${esc(p.id)}" data-val="1">Mark paid out</button>
             <span class="small muted">Tap after everyone's been paid their ${p.status === 'push' ? 'refund' : 'winnings'}.</span>`}
      </div>` : ''}
    </div>`;
  };
  // Not placed yet always on top (whatever happened in the games), then
  // placed bets still in play, then placed bets that hit (pushes too, they pay
  // back), then placed bets that didn't hit.
  // Not placed yet: the one with the earliest kickoff first (place those first).
  const firstKick = (p) => Math.min(...p.legs.map((l) => new Date(l.commence ?? gameOf(l.key)?.commence ?? 8.64e15).getTime()));
  const unplaced = data.parlays.filter((p) => !p.placed).sort((a, b) => firstKick(a) - firstKick(b) || b.total - a.total);
  const placed = data.parlays.filter((p) => p.placed);
  const inPlay = placed.filter((p) => p.status === 'pending');
  const hit = placed.filter((p) => p.status === 'won' || p.status === 'push');
  const missed = placed.filter((p) => p.status === 'lost');
  const groups = [['Not placed yet', unplaced], ['In play', inPlay], ['Hit ✓', hit], ['Didn’t hit', missed]].filter(([, list]) => list.length);
  let n = 0;
  // Headings only when there's more than one group.
  const cards = groups.map(([title, list]) => `${groups.length > 1 ? `<h3 class="section">${title}</h3>` : ''}${list.map((p) => card(p, n++)).join('')}`).join('');
  // What each person has in: placed bets (real money at the sportsbook), and
  // money on bets not placed yet.
  const owes = {};
  for (const p of data.parlays) {
    for (const [who, amt] of Object.entries(p.stakes)) {
      const o = (owes[who] ??= { placed: 0, waiting: 0 });
      o[p.placed ? 'placed' : 'waiting'] += amt;
    }
  }
  const sum = (k) => Object.values(owes).reduce((a, o) => a + o[k], 0);
  const anyWaiting = sum('waiting') > 0.004;
  const totals = Object.entries(owes).map(([who, o]) => `<tr><td>${esc(who)}</td><td class="num">${money(o.placed)}</td>${anyWaiting ? `<td class="num muted">${money(o.waiting)}</td>` : ''}</tr>`).join('');
  $('#slip').innerHTML = `${bankCard}
    <div class="card"><b>${past ? `${esc(week.label)} bet slip` : toPlace.length
        ? `${toPlace.length} parlay${toPlace.length === 1 ? '' : 's'} left to place, ${money(left)}.`
        : active.length ? `All placed ✓ · ${active.length} still in play` : 'All parlays are settled.'}</b>
      <span class="small muted">${data.parlays.length} ${past ? 'that week' : 'this week'}, ${money(grand)} total${finished.length ? `, ${finished.length} settled` : ''}.</span>
      ${owedTotal > 0.004 ? `<div class="owed"><b>To pay out: ${money(owedTotal)}</b> <span class="small">(${Object.entries(owed).map(([who, amt]) => `${esc(who)} ${money(amt)}`).join(', ')})</span></div>` : ''}
      ${past ? '' : `<div class="small muted">Profit and Payout are if the parlay hits, at the odds shown. Payout includes the stake.
      Check each leg in ${esc(data.book ?? 'your sportsbook')} before placing; anything marked "Line moved" will pay differently.</div>`}
    </div>
    ${cards}
    <div class="card"><b>Who owes what</b>
      <p class="small muted">Money in placed bets${anyWaiting ? ', and on bets not placed yet (owed only once they’re placed)' : ''}.</p>
      <table class="slip">
        <thead><tr><th>Who</th><th class="num">Placed</th>${anyWaiting ? '<th class="num">Not placed yet</th>' : ''}</tr></thead>
        <tbody>${totals}</tbody>
        <tfoot><tr><th>Total</th><th class="num">${money(sum('placed'))}</th>${anyWaiting ? `<th class="num muted">${money(sum('waiting'))}</th>` : ''}</tr></tfoot></table>
    </div>`;
  if (quiet) window.scrollTo(0, y);
}

// ---- Open in FanDuel (test) --------------------------------------------------
// FanDuel's "add to bet slip" links come with the lines. One link per leg; for
// a parlay, the legs' links are merged into one (FanDuel numbers each leg's
// marketId[n] / selectionId[n]). Null if any leg has no link.
function bookSlipLink(legs) {
  const links = legs.map(legSlipLink);
  if (!links.length || links.some((u) => !u)) return null;
  if (links.length === 1) return links[0];
  try {
    const urls = links.map((u) => new URL(u));
    const base = `${urls[0].origin}${urls[0].pathname}`;
    if (urls.some((u) => `${u.origin}${u.pathname}` !== base)) return null;
    // Each leg's marketId / selectionId get that leg's number (FanDuel keeps
    // only the last of repeated plain names); anything else, once.
    const pairs = [];
    const seen = new Set();
    urls.forEach((u, i) => {
      for (const [k, v] of u.searchParams) {
        const id = k.match(/^(marketId|selectionId)(\[\d*\])?$/i);
        if (id) pairs.push([`${id[1]}[${i}]`, v]);
        else if (!seen.has(k)) pairs.push([k, v]), seen.add(k);
      }
    });
    return `${base}?${pairs.map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&')}`;
  } catch {
    return null;
  }
}

// A leg's add-to-bet-slip link: its alternate line's, when one was looked up
// for that number; FanDuel's main line's when that's still the leg's number.
function legSlipLink(l) {
  if (l.altLink && l.altLink.point === l.point) return l.altLink.link;
  const market = l.key.split('|')[1];
  if ((market === 'spread' || market === 'total') && l.current && l.current.point !== l.point) {
    // Not the main line any more. FanDuel didn't offer that number: its main
    // line's link, with a warning on the button. Not looked up yet: none.
    return l.altChecked === l.point ? l.current.link ?? null : null;
  }
  return l.alt && market !== 'ml' ? null : l.current?.link ?? l.link ?? null;
}
// Legs whose exact line still needs looking up in FanDuel's alternate lines.
const needsAltLink = (l) => {
  const market = l.key.split('|')[1];
  // A player prop whose saved line came without a link: fetch it.
  if (isPropMarket(market)) return !!l.current && !l.current.link && l.altChecked !== 'prop';
  return (market === 'spread' || market === 'total') && l.current?.link && l.current.point !== l.point
    && l.altLink?.point !== l.point && l.altChecked !== l.point;
};

// The book's link adds its main line, so a spread or total that moved since
// the bet was built (or an alternate line) needs FanDuel's alternate-line
// link: one tap looks it up (about 1 API credit a game), then the button
// opens with the exact numbers. If FanDuel doesn't offer that number, the
// button warns before opening at the main line.
// Lines checked this recently still count as FanDuel's current ones.
const LINES_CHECK_FOR = 15 * 60e3;
function fdButton(p, book) {
  const lookup = p.legs.filter(needsAltLink);
  // Not checked lately: FanDuel's lines may have moved since the app last
  // pulled them, so check them (and look up any exact alternates) first.
  if (lookup.length || !(Date.now() - (p.linesCheckedAt ?? 0) < LINES_CHECK_FOR)) {
    return `<button type="button" class="button fd-open" data-fd-alt="${esc(p.id)}">Check lines, then open in ${esc(book)}</button>`;
  }
  const mkt = (l) => l.key.split('|')[1];
  const moved = p.legs.filter((l) => l.current && ['spread', 'total'].includes(mkt(l)) && l.current.point !== l.point && l.altLink?.point !== l.point);
  const note = moved.map((l) => `${l.label} is ${mkt(l) === 'spread' ? fmtPoint(l.current.point) : `${l.label.split(' ')[0]} ${l.current.point}`} at ${book} now`).join('\n');
  return `<a class="button fd-open${moved.length ? ' fd-warn' : ''}" href="${esc(bookSlipLink(p.legs))}" target="_blank" rel="noopener"${moved.length ? ` data-fd-moved="${esc(note)}"` : ''}>Open in ${esc(book)}${moved.length ? ` <span class="fd-moved">${moved.length} leg${moved.length === 1 ? '' : 's'} won’t match</span>` : ''}</a>
    ${moved.length ? `<div class="small warn-text fd-note">${esc(note.split('\n').join(' · '))}. FanDuel doesn’t offer ${moved.length === 1 ? 'that number' : 'those numbers'} as an alternate.</div>` : ''}`;
}
document.addEventListener('click', async (e) => {
  const find = e.target.closest('[data-fd-alt]');
  if (find) {
    find.disabled = true;
    find.textContent = 'Looking it up…';
    try {
      const r = await api('/api/alt-links', { method: 'POST', body: { name: me, id: find.dataset.fdAlt } });
      notice(r.missing.length
        ? `Lines checked. FanDuel doesn’t offer ${r.missing.join(', ')} right now, so ${r.missing.length === 1 ? 'that leg opens' : 'those open'} at its current line (the button shows which). Use "edit line" to record what you take.`
        : 'Lines checked: every leg matches FanDuel. Tap Open in FanDuel.');
    } catch (err) {
      notice(err.message);
    }
    return renderSlip(true);
  }
  const a = e.target.closest('[data-fd-moved]');
  if (a && !confirm(`${a.dataset.fdMoved}\n\nFanDuel will add the new line${a.dataset.fdMoved.includes('\n') ? 's' : ''}. To keep the line you built it with, switch to it under Alternate Spreads/Totals in FanDuel (the odds will differ), then use "edit line" here.`)) e.preventDefault();
});

// ---- Balances ----------------------------------------------------------------
// Asher and Matt keep money with the banker instead of a Venmo per bet. The
// server works the balances out; the banker records Venmos in and out here.

let bankInfo = null;
let bankForm = null; // { who, kind } while the banker is recording a Venmo
let bankOpen = new URLSearchParams(location.search).get('bank') === '1'; // closed unless a notification opened it; stays open across redraws once opened
const signedMoney = (n) => `${n < 0 ? '−' : ''}$${Math.abs(n).toFixed(2)}`;
const venmoLink = (handle, txn, amount, note) => `https://venmo.com/${encodeURIComponent(handle)}?${new URLSearchParams({ txn, amount: amount.toFixed(2), note })}`;

// Redraw the balances wherever they're showing (My account, the Bet Slip).
async function refreshBank() {
  const jobs = [];
  if (!$('#account-panel').hidden) jobs.push(renderAccount());
  if (tab === 'slip') jobs.push(renderSlip(true));
  await Promise.all(jobs);
}

// My account (tap your name up top): your balance, or everyone's for the admins.
async function renderAccount() {
  const panel = $('#account-panel');
  panel.hidden = false;
  if (!panel.innerHTML) panel.innerHTML = '<p class="muted small">Loading…</p>';
  const b = await api(`/api/bank?me=${encodeURIComponent(me ?? '')}`).catch((err) => (notice(err.message), null));
  if (!b) return (panel.hidden = true);
  bankInfo = b;
  const body = b.on || b.canEdit ? bankHtml(b, true)
    : `<p class="small muted">${week?.viewer ? 'View-only account: no balance.' : 'Balances haven’t started yet.'}</p>`;
  const light = document.documentElement.dataset.theme === 'light';
  panel.innerHTML = `<div class="push-head"><b>My account · ${esc(me ?? '')}</b><button type="button" class="link small" id="account-close">Close</button></div>
    <label class="theme-row"><span><b>Light mode</b><span class="small muted"> · this device</span></span>
      <span class="switch"><input type="checkbox" id="theme-toggle" ${light ? 'checked' : ''}><span class="slider" aria-hidden="true"></span></span></label>
    ${body}`;
}

function bankHtml(b, open = false) {
  if (!b.on) {
    return b.canEdit ? `<details class="card bank"${open || bankOpen ? ' open' : ''}><summary class="bank-head"><b>Running balances</b><span class="small muted">Not started</span></summary>
      <p class="small muted">Instead of a Venmo for every bet, ${esc(b.members.length ? 'everyone' : 'each person')} Venmos you $${b.lines.backTo} up front. Placed bets come out of their balance and winnings go back in. You’ll get a heads-up to pay someone back at $${b.lines.high}, and they’ll get one to top up under $${b.lines.low}. Bets placed before you start are settled the old way.</p>
      <button type="button" class="primary" id="bank-start">Start balances now</button></details>` : '';
  }
  const mine = b.members.find((m) => m.name === b.me);
  const fmtWhen = (t) => new Date(t).toLocaleDateString([], { month: 'short', day: 'numeric' });
  const row = (m) => {
    const handle = b.venmo?.[m.name];
    const asked = b.requests?.[m.name];
    const me = m.name === b.me;
    let note = '';
    if (m.status === 'low') {
      note = `<div class="small neg">${me ? `You’re out. Venmo ${esc(b.banker)} ${money(m.topUp)} to get back to $${b.lines.backTo}.` : `Out: owes a ${money(m.topUp)} top-up`}</div>`;
    } else if (asked) {
      note = `<div class="small pos">${me ? `Cash-out of ${money(asked.amount)} requested. ${esc(b.banker)} will Venmo you.` : `Asked to cash out ${money(asked.amount)}`}</div>`;
    } else if (m.status === 'high' && me && !b.kept?.[m.name]) {
      // Their call: take everything over $100 now, or let it ride.
      note = `<div class="bank-offer"><div class="small">You’re up to <b>${money(m.balance)}</b>. Cash out ${money(m.cashOut)} and go back to $${b.lines.backTo}?</div>
        <div class="bank-actions"><button type="button" class="primary" data-bank-cashout>Cash out ${money(m.cashOut)}</button>
        <button type="button" class="link small" data-bank-keep>Keep it in</button></div></div>`;
    } else if (m.status === 'high') {
      note = me
        ? `<div class="small pos">You can cash out ${money(m.cashOut)} anytime. <button type="button" class="link small" data-bank-cashout>Cash out</button></div>`
        : `<div class="small pos">Over $${b.lines.high}: can cash out ${money(m.cashOut)}${b.kept?.[m.name] ? ' (chose to keep it in)' : ''}</div>`;
    }
    const extra = [m.inPlay > 0 && `${money(m.inPlay)} in play`, m.hold > 0 && `${money(m.hold)} on bets not placed yet`].filter(Boolean).join(' · ');
    const actions = b.canEdit ? `<div class="bank-actions">
        <button type="button" class="link small" data-bank-form="${esc(m.name)}" data-kind="deposit">+ Venmo in</button>
        <button type="button" class="link small" data-bank-form="${esc(m.name)}" data-kind="cashout">Paid back</button>
        ${handle && m.status === 'low' ? `<a class="small" href="${esc(venmoLink(handle, 'charge', m.topUp, 'Parlay balance top-up'))}" target="_blank" rel="noopener">Request ${money(m.topUp)} in Venmo</a>` : ''}
        ${asked ? `<button type="button" class="primary" data-bank-paid="${esc(m.name)}" data-amount="${asked.amount}">Mark paid ${money(asked.amount)}</button>` : ''}
        ${handle && asked ? `<a class="small" href="${esc(venmoLink(handle, 'pay', asked.amount, 'Parlay balance cash-out'))}" target="_blank" rel="noopener">Pay ${money(asked.amount)} in Venmo</a>` : ''}
      </div>
      ${bankForm?.who === m.name ? `<form class="bank-form" data-who="${esc(m.name)}" data-kind="${bankForm.kind}">
        <label>${bankForm.kind === 'deposit' ? `${esc(m.name)} Venmo’d you` : `You Venmo’d ${esc(m.name)}`} $<input name="amount" type="number" inputmode="decimal" min="0.01" step="0.01" required></label>
        <input name="note" placeholder="Note (optional)" maxlength="80">
        <button type="submit" class="primary">Save</button>
        <button type="button" class="link small" data-bank-cancel>Cancel</button>
      </form>` : ''}` : '';
    const history = m.history.length ? `<details class="bank-history"><summary class="small">History</summary><ul>${m.history.map((h) => `
        <li><span class="muted">${fmtWhen(h.at)}</span>
          <span>${h.url ? `<a href="${esc(h.url)}">${esc(h.text)}</a>` : esc(h.text)}${h.note ? ` <span class="muted">· ${esc(h.note)}</span>` : ''}</span>
          <span class="num ${h.amount > 0 ? 'pos' : h.amount < 0 ? 'neg' : 'muted'}">${h.amount === 0 ? '$0.00' : `${h.amount > 0 ? '+' : ''}${signedMoney(h.amount)}`}</span>
          ${b.canEdit && h.id ? `<button type="button" class="link small danger" data-bank-delete="${esc(h.id)}" title="Remove this entry">×</button>` : ''}</li>`).join('')}</ul></details>` : '';
    return `<div class="bank-row${m.name === b.me ? ' me' : ''}">
      <div class="bank-top"><b>${esc(m.name)}</b>
        <span class="bank-bal ${m.status === 'low' ? 'neg' : m.status === 'high' ? 'pos' : ''}">${signedMoney(m.balance)}</span></div>
      ${m.hold > 0 ? `<div class="small muted">${signedMoney(m.available)} available</div>` : ''}
      ${extra ? `<div class="small muted">${extra}</div>` : ''}
      ${note}${actions}${history}
    </div>`;
  };
  // Collapsed by default: the line you see closed is your own number (or, for
  // the banker, what they're holding and who needs a top-up or cash-out).
  const attention = b.members.filter((m) => m.status === 'low' || b.requests?.[m.name]).length;
  const peek = mine ? `You: <b class="${mine.status === 'low' ? 'neg' : ''}">${signedMoney(mine.available)}</b> available${mine.status === 'high' && !b.requests?.[mine.name] ? ' · <span class="pos">cash-out ready</span>' : ''}`
    : b.canEdit ? `Holding <b>${money(b.holding)}</b>${attention ? ` · <span class="warn-text">${attention} need${attention === 1 ? 's' : ''} attention</span>` : ''}` : '';
  return `<details class="card bank"${open || bankOpen ? ' open' : ''}><summary class="bank-head"><b>Balances</b><span class="small muted">${peek}</span></summary>
    ${b.members.map(row).join('')}
    ${b.canEdit ? `<p class="small muted bank-foot">${b.me === b.banker ? 'You’re' : `${esc(b.banker)}’s`} holding <b>${money(b.holding)}</b> for ${b.me === b.banker ? 'them' : 'you two'}${b.inPlay > 0 ? `, plus ${money(b.inPlay)} of theirs in bets in play` : ''}.</p>
      <details class="bank-venmo"><summary class="small">Venmo usernames (for the Request / Pay buttons)</summary>
        ${b.members.map((m) => `<form class="bank-venmo-form" data-who="${esc(m.name)}"><label>${esc(m.name)} @<input name="handle" value="${esc(b.venmo?.[m.name] ?? '')}" placeholder="username" autocapitalize="off" autocorrect="off"></label><button type="submit" class="link small">Save</button></form>`).join('')}
      </details>` : ''}
  </details>`;
}

document.addEventListener('toggle', (e) => {
  if (e.target.matches?.('details.bank')) bankOpen = e.target.open;
}, true);
document.addEventListener('click', async (e) => {
  if (!e.target.closest('.bank')) return;
  if (e.target.closest('#bank-start')) {
    if (!confirm('Start running balances now? Bets placed from now on come out of balances.')) return;
    try {
      await api('/api/bank/start', { method: 'POST', body: { name: me } });
    } catch (err) {
      return notice(err.message);
    }
    return refreshBank();
  }
  const open = e.target.closest('[data-bank-form]');
  if (open) {
    bankForm = { who: open.dataset.bankForm, kind: open.dataset.kind };
    await refreshBank();
    $('.bank-form input[name=amount]')?.focus();
    return;
  }
  if (e.target.closest('[data-bank-cancel]')) {
    bankForm = null;
    return refreshBank();
  }
  if (e.target.closest('[data-bank-cashout], [data-bank-keep]')) {
    const keep = !!e.target.closest('[data-bank-keep]');
    try {
      await api('/api/bank/cashout', { method: 'POST', body: { name: me, keep } });
      notice(keep ? 'Keeping it in. You can still cash out from here anytime.' : `Cash-out requested. ${bankInfo?.banker ?? 'The banker'} will Venmo you.`);
    } catch (err) {
      return notice(err.message);
    }
    return refreshBank();
  }
  const paidBtn = e.target.closest('[data-bank-paid]');
  if (paidBtn) {
    const amount = Number(paidBtn.dataset.amount);
    if (!confirm(`Mark that you Venmo'd ${paidBtn.dataset.bankPaid} ${money(amount)}?`)) return;
    try {
      await api('/api/bank/entry', { method: 'POST', body: { name: me, who: paidBtn.dataset.bankPaid, kind: 'cashout', amount, note: 'Cash-out' } });
    } catch (err) {
      return notice(err.message);
    }
    return refreshBank();
  }
  const del = e.target.closest('[data-bank-delete]');
  if (del) {
    if (!confirm('Remove this entry from the balance?')) return;
    try {
      await api('/api/bank/delete', { method: 'POST', body: { name: me, id: del.dataset.bankDelete } });
    } catch (err) {
      return notice(err.message);
    }
    refreshBank();
  }
});
document.addEventListener('submit', async (e) => {
  const form = e.target.closest('.bank-form, .bank-venmo-form');
  if (!form) return;
  e.preventDefault();
  try {
    if (form.classList.contains('bank-form')) {
      await api('/api/bank/entry', { method: 'POST', body: { name: me, who: form.dataset.who, kind: form.dataset.kind, amount: Number(form.elements.amount.value), note: form.elements.note.value } });
      bankForm = null;
    } else {
      await api('/api/bank/venmo', { method: 'POST', body: { name: me, who: form.dataset.who, handle: form.elements.handle.value } });
      notice(`Saved ${form.dataset.who}’s Venmo username.`);
    }
  } catch (err) {
    return notice(err.message);
  }
  refreshBank();
});

// ---- Events --------------------------------------------------------------

// Remember which props sections are open across re-draws.
$('#games').addEventListener('toggle', (e) => {
  const box = e.target.closest?.('details[data-props]');
  if (!box) return;
  if (box.open) openProps.add(box.dataset.props);
  else openProps.delete(box.dataset.props);
}, true);
// ---- Matchup pop-up: the Compare view for one game's two teams -----------
function openMatchup(away, home) {
  let modal = $('#matchup-modal');
  if (!modal) {
    modal = document.createElement('div');
    modal.id = 'matchup-modal';
    modal.className = 'modal-back';
    modal.innerHTML = `<div class="modal" role="dialog" aria-modal="true" aria-labelledby="matchup-title">
      <div class="modal-head"><b id="matchup-title"></b><button type="button" class="modal-x" aria-label="Close">×</button></div>
      <div class="modal-body"></div></div>`;
    document.body.append(modal);
    modal.addEventListener('click', (e) => {
      if (e.target === modal || e.target.closest('.modal-x')) return closeMatchup();
      const head = e.target.closest('.fold-head');
      if (head) {
        const card = head.closest('.fold');
        const shut = card.classList.toggle('folded');
        if (shut) folded.add(card.dataset.fold);
        else folded.delete(card.dataset.fold);
        head.setAttribute('aria-expanded', String(!shut));
      }
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !$('#matchup-modal').hidden) closeMatchup();
    });
  }
  modal.querySelector('#matchup-title').innerHTML = `${teamLogo(away, 'small')}${esc(shortTeam(away))} @ ${teamLogo(home, 'small')}${esc(shortTeam(home))}`;
  const body = modal.querySelector('.modal-body');
  body.innerHTML = '';
  body.scrollTop = 0;
  modal.hidden = false;
  document.body.classList.add('modal-open');
  renderResearch(false, { el: body, away, home });
}
function closeMatchup() {
  $('#matchup-modal').hidden = true;
  document.body.classList.remove('modal-open');
}
const shortTeam = (name) => (league === 'cfb' ? college(name)?.short ?? name : name.split(' ').pop());

$('#games').addEventListener('click', (e) => {
  const mu = e.target.closest('[data-matchup-away]');
  if (mu) return openMatchup(mu.dataset.matchupAway, mu.dataset.matchupHome);
  const all = e.target.closest('[data-all-td]');
  if (all) {
    allScorers.add(all.dataset.allTd);
    return renderGames();
  }
  const lock = e.target.closest('[data-lock]');
  if (lock) return toggleLock(lock.dataset.lock);
  const btn = e.target.closest('.pick');
  if (btn && !btn.disabled) (calc ? toggleCalc : toggle)(btn.dataset.key);
});
$('#tab-picks').addEventListener('click', (e) => {
  const mode = e.target.closest('.mode-switch button')?.dataset.mode;
  if (!mode) return;
  calc = mode === 'calc';
  renderGames();
});
$('#submit-bar').addEventListener('input', (e) => {
  if (e.target.id !== 'calc-stake') return;
  const v = Number(e.target.value);
  if (!(v > 0)) return;
  calcStake = Math.round(v * 100) / 100;
  // Update the numbers without re-rendering the input (keeps the keyboard up).
  const legs = [...calcKeys].map(bookLine);
  const decimal = legs.reduce((d, l) => d * toDecimal(l.price), 1);
  const keys = [...calcKeys];
  const sameGame = new Set(keys.map((k) => k.split('|')[0])).size < keys.length;
  const est = sameGame ? sgpDecimal(decimal, keys, week.sgpAdjust ?? 1) : decimal;
  const line = document.querySelector('.calc-pays');
  const box = document.querySelector('.builder');
  if (box) box.outerHTML = builderHtml();
  if (line) line.innerHTML = calcPaysText(calcStake, est, sameGame ? decimal : null);
});
$('#submit-bar').addEventListener('click', (e) => {
  if (e.target.closest('#submit-picks')) submit();
  if (e.target.closest('#edit-picks')) startEditing();
  if (e.target.closest('#copy-picks')) copyPicks(e.target.closest('#copy-picks'));
  if (e.target.closest('#calc-clear')) {
    calcKeys.clear();
    calcFrom = null;
    calcOpen = false;
    renderGames();
  }
  if (e.target.closest('#calc-legs')) {
    calcOpen = !calcOpen;
    renderSubmitBar();
  }
  const drop = e.target.closest('[data-drop]');
  if (drop) {
    calcKeys.delete(drop.dataset.drop);
    if (!calcKeys.size) calcFrom = null;
    return renderGames();
  }
  if (e.target.closest('#calc-post')) postCustom();
  if (e.target.closest('#cancel-edit')) cancelEditing();
  if (e.target.closest('#clear-picks')) clearPicks();
  const go = e.target.closest('[data-tab-go]')?.dataset.tabGo;
  if (go) {
    tab = go;
    render();
  }
});
$('#week-prev').addEventListener('click', () => {
  const i = week.weeks.findIndex((w) => w.key === week.key);
  if (week.weeks[i + 1]) goWeek(week.weeks[i + 1].key);
});
$('#week-next').addEventListener('click', () => {
  const i = week.weeks.findIndex((w) => w.key === week.key);
  if (i > 0) goWeek(week.weeks[i - 1].key);
});
$('#week-select').addEventListener('change', (e) => goWeek(e.target.value));
$('#heatmap').addEventListener('click', (e) => {
  const view = e.target.closest('[data-heat-view]')?.dataset.heatView;
  if (view && view !== heatView) {
    heatView = view;
    storage.set('heatView', view);
    for (const b of document.querySelectorAll('[data-heat-view]')) b.classList.toggle('active', b.dataset.heatView === view);
    if (heatShown && $('#heat-matchups')) drawHeatMatchups();
  }
  // Phones: which side of the field to show.
  const side = e.target.closest('[data-field-side]');
  if (side) {
    const field = side.closest('.field');
    field.dataset.show = side.dataset.fieldSide;
    for (const b of field.querySelectorAll('[data-field-side]')) b.classList.toggle('active', b === side);
  }
});
$('#heatmap').addEventListener('change', (e) => {
  if (e.target.id !== 'heat-game') return;
  heatGame = e.target.value;
  renderHeatmap();
});
$('#back-to-now').addEventListener('click', () => goWeek(null));
$('#stats').addEventListener('click', (e) => {
  const scope = e.target.closest('[data-scope]')?.dataset.scope;
  if (!scope || scope === statsScope) return;
  statsScope = scope;
  renderStats();
});
$('#research').addEventListener('change', (e) => {
  if (e.target.id === 'scheme-metric') {
    schemeMetric = e.target.value;
    renderResearch(true);
    return;
  }
  if (e.target.id === 'hit-stat') {
    hitKey = e.target.value;
    hitLine = null;
    renderResearch(true);
    return;
  }
  if (e.target.id === 'player-pick') {
    playerId = e.target.value;
    storage.set('parlay.player', playerId);
    renderResearch(true);
    return;
  }
  if (e.target.id === 'research-team') {
    researchTeam = e.target.value;
    storage.set(teamStorageKey(), researchTeam);
    renderResearch(true);
    window.scrollTo(0, 0);
  } else if (e.target.id === 'compare-a') {
    compareA = e.target.value;
    renderResearch(true);
  } else if (e.target.id === 'compare-b') {
    compareB = e.target.value;
    renderResearch(true);
  }
});
// Typing a line updates the hit rates in place (re-rendering would drop the cursor).
$('#research').addEventListener('input', (e) => {
  if (e.target.id !== 'hit-line' || !shownPlayer) return;
  const v = Number(e.target.value);
  if (e.target.value === '' || !Number.isFinite(v) || v < 0) return;
  hitLine = v;
  e.target.closest('.hit-calc')?.querySelector('.muted')?.remove();
  $('#hit-result').innerHTML = hitResultHtml(shownPlayer.p, shownPlayer.data, hitKey, v);
});
$('#research').addEventListener('click', (e) => {
  const head = e.target.closest('.fold-head');
  if (head) {
    const card = head.closest('.fold');
    const shut = card.classList.toggle('folded');
    if (shut) folded.add(card.dataset.fold);
    else folded.delete(card.dataset.fold);
    head.setAttribute('aria-expanded', String(!shut));
    return;
  }
  const use = e.target.closest('[data-hit-use]');
  if (use) {
    hitKey = use.dataset.hitUse;
    hitLine = Number(use.dataset.hitLine);
    renderResearch(true);
    requestAnimationFrame(() => $('.hit-calc')?.scrollIntoView({ block: 'center', behavior: 'smooth' }));
    return;
  }
  const pview = e.target.closest('[data-pview]')?.dataset.pview;
  if (pview) {
    playerView = pview;
    storage.set('parlay.playerView', pview);
    renderResearch(true);
    return;
  }
  const mode = e.target.closest('#research-mode button')?.dataset.mode;
  if (mode) {
    researchMode = mode;
    renderResearch(true);
    window.scrollTo(0, 0);
    return;
  }
  const go = e.target.closest('[data-team]');
  if (!go) return;
  researchMode = 'team'; // a tapped team (league list or "See ...") opens its page
  researchTeam = go.dataset.team;
  storage.set('parlay.team', researchTeam);
  renderResearch(true);
  window.scrollTo(0, 0);
});
$('#login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const form = e.target;
  const btn = form.querySelector('button');
  btn.disabled = true;
  $('#login-error').hidden = true;
  try {
    await api('/api/login', { method: 'POST', body: { username: form.username.value, password: form.password.value } });
    form.password.value = '';
    $('#week-nav').hidden = $('#sport-switch').hidden = false;
    await load();
  } catch (err) {
    $('#login-error').textContent = err.message;
    $('#login-error').hidden = false;
  }
  btn.disabled = false;
});
// Deleting a never-placed parlay, from the Parlays tab or the Bet Slip.
document.addEventListener('click', async (e) => {
  const del = e.target.closest('[data-delete]');
  if (!del) return;
  if (!confirm(`Delete ${del.dataset.name}? Use this when the bet never got placed. Everyone's stakes on it go away too.`)) return;
  del.disabled = true;
  try {
    const res = await api('/api/delete-parlay', { method: 'POST', body: { name: me, id: del.dataset.delete, week: viewKey } });
    notice(`Deleted ${res.deleted}.`);
  } catch (err) {
    notice(err.message);
  }
  rerenderParlayTab();
});

// Renaming works the same on the Parlays tab and the Bet Slip.
document.addEventListener('click', async (e) => {
  const start = e.target.closest('[data-rename-start]');
  if (start) {
    renamingId = start.dataset.renameStart;
    await rerenderParlayTab();
    const input = document.querySelector('.rename-form input');
    input?.focus();
    input?.select();
  }
  if (e.target.closest('[data-rename-cancel]')) {
    renamingId = null;
    rerenderParlayTab();
  }
});
// Capture phase, so the tabs' own form handlers (stakes, payouts) never see it.
document.addEventListener('submit', async (e) => {
  const form = e.target.closest?.('.rename-form');
  if (!form) return;
  e.preventDefault();
  e.stopPropagation();
  try {
    await api('/api/rename', { method: 'POST', body: { name: me, id: form.dataset.rename, title: form.elements.parlayName.value } });
    renamingId = null;
    notice(null);
  } catch (err) {
    notice(err.message);
  }
  rerenderParlayTab();
}, true);
$('#tabs').addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-tab]');
  if (!btn) return;
  tab = btn.dataset.tab;
  render();
});
$('#player-list').addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-name]');
  if (!btn) return;
  me = btn.dataset.name;
  storage.set('parlay.name', me);
  load();
});
$('#code-save').addEventListener('click', () => {
  storage.set('parlay.code', $('#group-code').value.trim());
  $('#code-row').hidden = true;
  load();
});
async function setStake(id, amount, rerender) {
  try {
    await api('/api/stake', { method: 'POST', body: { name: me, id, amount } });
    notice(null);
    if (amount > 0) warnIfOverBalance();
  } catch (err) {
    notice(err.message);
  }
  rerender();
}

// After you put money on a bet: a heads-up if it's more than you have.
async function warnIfOverBalance() {
  const bank = await api(`/api/bank?me=${encodeURIComponent(me ?? '')}`).catch(() => null);
  const mine = bank?.on && bank.members.find((m) => m.name === me);
  if (mine && mine.available < 0) {
    notice(`Heads up: that’s more than your balance. You’re at ${signedMoney(mine.available)} available, so Venmo ${bank.banker} to top up.`);
  }
}
$('#parlays').addEventListener('submit', (e) => {
  e.preventDefault();
  const amount = Number(e.target.amount.value);
  if (!(amount > 0)) return notice('Enter how many dollars you want on it.');
  setStake(e.target.dataset.parlay, amount, () => renderParlays(true));
});
for (const el of ['#parlays', '#slip']) {
  $(el).addEventListener('click', (e) => {
    const share = e.target.closest('.share-parlay');
    if (share) shareParlay(share);
  });
}
$('#parlays').addEventListener('click', (e) => {
  if (e.target.closest('#build-custom')) {
    tab = 'picks';
    calc = true;
    render();
    notice('Tap the bets you want, set your stake in the bar at the bottom, then hit Post.');
    window.scrollTo(0, 0);
    return;
  }
  if (e.target.closest('[data-act="out"]')) setStake(e.target.closest('form').dataset.parlay, 0, () => renderParlays(true));
  // Money on a parlay counts as a 👍, so it can't change until the stake is removed.
  const vote = e.target.closest('[data-like], [data-down]');
  if (vote?.dataset.staked) {
    notice('You have money on this parlay, so it counts as a 👍. Remove your stake first if you want to change that.');
    return;
  }
  if (vote) {
    vote.disabled = true;
    react(vote.dataset.like ? 'parlay' : 'parlay-down', vote.dataset.like ?? vote.dataset.down, vote.dataset.val === '1');
  }
  const dislike = e.target.closest('[data-dislike]');
  if (dislike) {
    dislike.disabled = true;
    react('leg', dislike.dataset.dislike, dislike.dataset.val === '1');
  }
  const copy = e.target.closest('[data-edit-copy]');
  if (copy && editable.has(copy.dataset.editCopy)) copyAndEdit(editable.get(copy.dataset.editCopy));
});
$('#slip').addEventListener('submit', async (e) => {
  // Edit stakes: everyone's amounts on a bet that isn't placed yet.
  const stakesForm = e.target.closest('.stakes-form');
  if (stakesForm) {
    e.preventDefault();
    const stakes = Object.fromEntries(week.players.map((who) => [who, Number(stakesForm.elements[who]?.value || 0)]));
    try {
      await api('/api/stakes-all', { method: 'POST', body: { name: me, id: stakesForm.dataset.id, stakes } });
      stakesEditId = null;
      notice(null);
    } catch (err) {
      notice(err.message);
    }
    renderSlip(true);
    return;
  }
  const form = e.target.closest('.payout-form');
  if (!form) return;
  e.preventDefault();
  try {
    await api('/api/placed', { method: 'POST', body: { name: me, id: form.dataset.id, placed: true, payout: form.payout.value } });
    placingId = null;
    notice(null);
  } catch (err) {
    notice(err.message);
  }
  renderSlip(true);
});
$('#slip').addEventListener('click', async (e) => {
  const paid = e.target.closest('[data-paid]');
  if (paid) {
    paid.disabled = true;
    try {
      await api('/api/paidout', { method: 'POST', body: { name: me, id: paid.dataset.paid, paid: paid.dataset.val === '1', week: viewKey } });
    } catch (err) {
      notice(err.message);
    }
    renderSlip(true);
    return;
  }
  const open = e.target.closest('[data-edit-payout]');
  if (open) {
    placingId = open.dataset.editPayout;
    await renderSlip(true);
    $('.payout-form input')?.select();
    return;
  }
  const fixLeg = e.target.closest('[data-edit-leg]');
  if (fixLeg) {
    const { market, label } = fixLeg.dataset;
    let point = null;
    if (market === 'spread' || market === 'total') {
      const was = market === 'spread' ? fmtPoint(Number(fixLeg.dataset.point)) : fixLeg.dataset.point;
      point = prompt(`${label}: what ${market === 'spread' ? 'spread' : 'total'} did you get at FanDuel? (now ${was})`, was);
      if (point == null) return;
    }
    const price = prompt(`${label}: the odds at FanDuel for that line? (like -180 or +150)`, fmtOdds(Number(fixLeg.dataset.price)));
    if (price == null) return;
    try {
      await api('/api/edit-leg', { method: 'POST', body: { name: me, id: fixLeg.dataset.id, key: fixLeg.dataset.editLeg, point: point == null ? null : Number(String(point).replace(/[^\d.+-]/g, '')), price: Number(String(price).replace(/[^\d+-]/g, '')) } });
      notice(null);
    } catch (err) {
      notice(err.message);
    }
    renderSlip(true);
    return;
  }
  const dropLeg = e.target.closest('[data-remove-leg]');
  if (dropLeg) {
    if (!confirm(`Remove ${dropLeg.dataset.label} from this bet? The odds will be re-figured from the legs left.`)) return;
    try {
      await api('/api/remove-leg', { method: 'POST', body: { name: me, id: dropLeg.dataset.id, key: dropLeg.dataset.removeLeg } });
      notice(null);
    } catch (err) {
      notice(err.message);
    }
    renderSlip(true);
    return;
  }
  const editStakes = e.target.closest('[data-edit-stakes]');
  if (editStakes) {
    stakesEditId = editStakes.dataset.editStakes;
    renderSlip(true);
    return;
  }
  if (e.target.closest('[data-act="cancel-stakes"]')) {
    stakesEditId = null;
    renderSlip(true);
    return;
  }
  if (e.target.closest('[data-act="cancel-place"]')) {
    placingId = null;
    renderSlip(true);
    return;
  }
  const place = e.target.closest('[data-place]');
  if (place) {
    place.disabled = true;
    try {
      await api('/api/placed', { method: 'POST', body: { name: me, id: place.dataset.place, placed: place.dataset.val === '1' } });
    } catch (err) {
      notice(err.message);
    }
    renderSlip(true);
    return;
  }
  const btn = e.target.closest('[data-slip-out]');
  if (btn) setStake(btn.dataset.slipOut, 0, () => renderSlip(true));
});
$('#push-panel').addEventListener('click', async (e) => {
  if (e.target.closest('#push-close')) $('#push-panel').hidden = true;
  if (e.target.closest('#inbox-clear-all')) clearInbox(null);
  const x = e.target.closest('[data-clear]');
  if (x) clearInbox(Number(x.dataset.clear));
  if (e.target.closest('#push-on')) turnOnPush();
  if (e.target.closest('#push-off')) turnOffPush();
  if (e.target.closest('#push-test')) {
    try {
      await api('/api/push/test', { method: 'POST', body: { name: me } });
      notice('Test sent. It should show up in a few seconds.');
    } catch (err) {
      notice(err.message);
    }
  }
});
$('#push-panel').addEventListener('change', async (e) => {
  const box = e.target.closest('[data-pref]');
  if (!box) return;
  const prefs = Object.fromEntries([...document.querySelectorAll('[data-pref]')].map((b) => [b.dataset.pref, b.checked]));
  try {
    await api('/api/push/prefs', { method: 'POST', body: { name: me, prefs } });
  } catch (err) {
    notice(err.message);
  }
});
// Dark (the default) or light, remembered on this device.
function setTheme(light) {
  if (light) document.documentElement.dataset.theme = 'light';
  else delete document.documentElement.dataset.theme;
  storage.set('parlay.theme', light ? 'light' : 'dark');
  $('meta[name=theme-color]')?.setAttribute('content', light ? '#f3f5f7' : '#0f1419');
}
$('#account-panel').addEventListener('change', (e) => {
  if (e.target.id === 'theme-toggle') setTheme(e.target.checked);
});
$('#account-panel').addEventListener('click', (e) => {
  if (e.target.closest('#account-close')) $('#account-panel').hidden = true;
});
$('#who').addEventListener('click', (e) => {
  if (e.target.closest('#account-open')) {
    $('#push-panel').hidden = true;
    if ($('#account-panel').hidden) renderAccount();
    else $('#account-panel').hidden = true;
    return;
  }
  if (e.target.closest('#push-open')) {
    $('#account-panel').hidden = true;
    if ($('#push-panel').hidden) renderPushPanel();
    else $('#push-panel').hidden = true;
    return;
  }
  if (e.target.closest('#logout')) {
    api('/api/logout', { method: 'POST' }).catch(() => {});
    storage.del('parlay.name');
    notice(null);
    showLogin();
    return;
  }
  if (e.target.closest('#switch')) {
    me = null;
    storage.del('parlay.name');
    showJoin();
  }
});
const limitText = () =>
  `Lines update on their own at 11 AM Eastern, and again at 6 PM on game days, plus ${week.manualPerSunday} extra refreshes on ${league === 'cfb' ? 'Saturdays' : 'Sundays'}, to stay under the free 500 API credits a month. Showing lines from ${new Date(week.linesUpdated).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}.`;

$('#schedule-meta').addEventListener('click', async (e) => {
  const btn = e.target.closest('#refresh');
  if (!btn) return;
  if (!week?.manualLeft) return notice(limitText());
  const wait = (week?.nextRefreshAt ?? 0) - Date.now();
  if (wait > 0) {
    const ago = Math.max(1, Math.round((Date.now() - week.linesUpdated) / 60e3));
    notice(`Lines were just updated ${ago} min ago. You can refresh again in ${Math.ceil(wait / 60e3)} min.`);
    return;
  }
  btn.disabled = true;
  btn.textContent = 'Refreshing…';
  await load(true); // re-draws the button
  if (week?.limitHit) notice(limitText());
});

$('#sport-switch').addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-sport]');
  if (btn) switchLeague(btn.dataset.sport);
});

renderLeague();
// Leave room under the page for the bottom bar, however tall it gets, so the
// last bets can always scroll out from under it.
new ResizeObserver(() => {
  const bar = $('#submit-bar');
  document.body.style.paddingBottom = bar.hidden ? '' : `${bar.offsetHeight + 24}px`;
}).observe($('#submit-bar'));

load();

// Popups for buttons with a data-tip (the Research tab's last-5 dots): shown
// on hover with a mouse, toggled by a tap. One shared box, positioned on the
// page so a card's scroll area can't clip it.
const tipBox = document.createElement('div');
tipBox.className = 'tip-box';
tipBox.hidden = true;
document.body.append(tipBox);
let tipFor = null;
function showTip(el) {
  tipFor = el;
  tipBox.innerHTML = el.dataset.tip;
  tipBox.hidden = false;
  const r = el.getBoundingClientRect();
  const w = tipBox.offsetWidth, h = tipBox.offsetHeight;
  const left = Math.min(Math.max(8, r.left + r.width / 2 - w / 2), document.documentElement.clientWidth - w - 8);
  const above = r.top - h - 8;
  tipBox.style.left = `${left + window.scrollX}px`;
  tipBox.style.top = `${(above >= 8 ? above : r.bottom + 8) + window.scrollY}px`;
}
function hideTip() {
  tipFor = null;
  tipBox.hidden = true;
}
document.addEventListener('mouseover', (e) => {
  const el = e.target.closest?.('[data-tip]');
  if (el && el !== tipFor) showTip(el);
});
document.addEventListener('mouseout', (e) => {
  const el = e.target.closest?.('[data-tip]');
  if (el && el === tipFor && !el.contains(e.relatedTarget)) hideTip();
});
document.addEventListener('click', (e) => {
  const el = e.target.closest?.('[data-tip]');
  if (!el) return hideTip();
  // A tap: hover already opened it on desktop, so only a second tap closes it.
  if (el === tipFor && e.pointerType !== 'mouse') hideTip();
  else showTip(el);
});
window.addEventListener('resize', hideTip);
