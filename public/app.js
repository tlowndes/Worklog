/* Worklog front end — vanilla JS, no build step. */
'use strict';

// ---------- State ----------
const S = {
  authed: false,
  clients: [], tasks: [], wins: [], running: null,
  entries: [], entriesFrom: null,
  filter: '',            // board client filter (id as string, '' = all)
  statsRange: 'week', statsOffset: 0,
  sheetOffset: 0,
  modal: null,           // { kind, id?, preset? }
  tokens: null,          // API token metadata; never holds a raw token
  tokensError: null,
  newToken: null,        // { id, label, token } shown once after create; memory only
  recoveryRemaining: null,
  recoveryError: null,
  newRecoveryCodes: null, // shown once after generate; memory only
  forgotPassword: false,
  menu: false,           // phone menu open
  homeDay: null,         // day picked in the Home 14-day strip (ISO), null = today
  feeds: [], news: null, newsLoading: false, newsTopic: 'All', feedFormOpen: false,
};
const root = document.getElementById('root');
const isPhone = () => matchMedia('(max-width: 900px)').matches;

// ---------- Utils ----------
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const pad = (n) => String(n).padStart(2, '0');
function fmtDur(sec) { sec = Math.max(0, Math.round(sec)); const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60); return `${h}h ${pad(m)}m`; }
function fmtClock(sec) { sec = Math.max(0, Math.floor(sec)); return `${pad(Math.floor(sec / 3600))}:${pad(Math.floor((sec % 3600) / 60))}:${pad(sec % 60)}`; }
const fmtTime = (ts) => { const d = new Date(ts); return `${pad(d.getHours())}:${pad(d.getMinutes())}`; };
const fmtWhen = (ts) => { if (!ts) return 'Never'; const d = new Date(ts); return `${d.getDate()} ${MONTHS[d.getMonth()]} ${d.getFullYear()}, ${fmtTime(ts)}`; };
const isoDate = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const fmtDay = (iso) => { const d = new Date(iso + 'T00:00:00'); return `${DAYS[d.getDay()]} ${d.getDate()} ${MONTHS[d.getMonth()]} ${d.getFullYear()}`; };
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const money = (n) => '£' + n.toLocaleString('en-GB', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
function startOfDay(d = new Date()) { const x = new Date(d); x.setHours(0, 0, 0, 0); return x; }
function startOfWeek(d = new Date()) { const x = startOfDay(d); const dow = (x.getDay() + 6) % 7; x.setDate(x.getDate() - dow); return x; }
function startOfMonth(d = new Date()) { const x = startOfDay(d); x.setDate(1); return x; }
function addDays(d, n) { const x = new Date(d); x.setDate(x.getDate() + n); return x; }
function addMonths(d, n) { const x = new Date(d); x.setMonth(x.getMonth() + n); return x; }
const nowTs = () => Date.now();
const entryEnd = (e) => e.end_ts ?? nowTs();
function overlap(e, from, to) { return Math.max(0, Math.min(entryEnd(e), to) - Math.max(e.start_ts, from)) / 1000; }

const ICON = {
  menu: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M4 7h16M4 12h16M4 17h16"/></svg>',
  play: '<svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M7 4l13 8-13 8z"/></svg>',
  stop: '<svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="5" y="5" width="14" height="14" rx="2"/></svg>',
  plus: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>',
  moon: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5z"/></svg>',
  sun: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4 12H2M22 12h-2M5 5l1.4 1.4M17.6 17.6L19 19M5 19l1.4-1.4M17.6 6.4L19 5"/></svg>',
  edit: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 20h4L19 9l-4-4L4 16z"/></svg>',
  close: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>',
  chevL: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M15 6l-6 6 6 6"/></svg>',
  chevR: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M9 6l6 6-6 6"/></svg>',
  logo: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="13" r="8"/><path d="M12 9v4l2.5 2.5M9 2h6"/></svg>',
  tabToday: '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="13" r="8"/><path d="M12 9v4l2.5 2.5"/></svg>',
  tabBoard: '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M4 4v16M10 4v11M16 4v7"/></svg>',
  tabStats: '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M4 20V10M10 20V4M16 20v-7M22 20H2"/></svg>',
  tabClients: '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M3 7h18M3 12h18M3 17h12"/></svg>',
  tabWins: '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" aria-hidden="true"><path d="M12 3l2.7 5.6 6.1.9-4.4 4.3 1 6.1L12 17l-5.4 2.9 1-6.1-4.4-4.3 6.1-.9z"/></svg>',
};

// ---------- Clients helpers ----------
const clientById = (id) => S.clients.find((c) => c.id === Number(id));
const taskById = (id) => S.tasks.find((t) => t.id === Number(id));
const topLevel = () => S.clients.filter((c) => !c.parent_id).sort((a, b) => a.id - b.id);
const childrenOf = (id) => S.clients.filter((c) => c.parent_id === id);
function ancestors(id) { const out = []; let c = clientById(id); while (c) { out.unshift(c); c = c.parent_id ? clientById(c.parent_id) : null; } return out; }
const clientPath = (id) => (id ? ancestors(id).map((c) => c.name).join(' › ') : 'No client');
const topOf = (id) => (id ? ancestors(id)[0] : null);
function colorOf(id) { const chain = ancestors(id).reverse(); return (chain.find((c) => c.color) || {}).color || '#71717A'; }
function rateOf(id) { const chain = ancestors(id).reverse(); const c = chain.find((x) => x.rate != null); return c ? c.rate : null; }
function descendantIds(id) { const out = [id]; childrenOf(id).forEach((c) => out.push(...descendantIds(c.id))); return out; }
function clientOptions(selected, { exclude = [], allowNone = true, noneLabel = 'No client' } = {}) {
  let html = allowNone ? `<option value="">${esc(noneLabel)}</option>` : '';
  const walk = (list, depth) => list.forEach((c) => {
    if (exclude.includes(c.id)) return;
    if (c.archived && c.id !== Number(selected)) return;
    html += `<option value="${c.id}"${c.id === Number(selected) ? ' selected' : ''}>${'   '.repeat(depth)}${esc(c.name)}</option>`;
    walk(childrenOf(c.id), depth + 1);
  });
  walk(topLevel(), 0);
  return html;
}

// ---------- API ----------
async function call(method, url, body) {
  const res = await fetch(url, { method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined, credentials: 'same-origin' });
  if (res.status === 401 && !url.startsWith('/api/login') && url !== '/api/password-reset') { S.authed = false; S.newToken = null; S.tokens = null; S.tokensError = null; S.newRecoveryCodes = null; S.recoveryRemaining = null; S.recoveryError = null; render(); throw new Error('Not logged in'); }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Something went wrong');
  return data;
}
async function refresh(needFrom) {
  const want = needFrom ?? S.entriesFrom ?? addDays(startOfWeek(), -7).getTime();
  const from = Math.min(want, S.entriesFrom ?? want);
  const [st, entries] = await Promise.all([call('GET', '/api/state'), call('GET', `/api/entries?from=${from}`)]);
  const me = await call('GET', '/api/me');
  const users = me.is_admin ? await call('GET', '/api/users') : [];
  Object.assign(S, { me, users, clients: st.clients, tasks: st.tasks, wins: st.wins, running: st.running, entries, entriesFrom: from, _fetchedAt: nowTs() });
  render();
}
let pendingFrom = null;
function ensureEntries(from) {
  if ((S.entriesFrom != null && from >= S.entriesFrom) || (pendingFrom != null && from >= pendingFrom)) return;
  pendingFrom = from;
  refresh(from).catch(toastErr).finally(() => { pendingFrom = null; });
}
async function act(promise, msg) { try { await promise; await refresh(); if (msg) toast(msg); } catch (e) { toastErr(e); } }

function toast(msg) {
  document.querySelector('.toast')?.remove();
  const el = document.createElement('div'); el.className = 'toast'; el.setAttribute('role', 'status'); el.textContent = msg;
  document.body.appendChild(el); setTimeout(() => el.remove(), 2400);
}
const toastErr = (e) => { if (e.message !== 'Not logged in') toast(e.message); };

// ---------- Derived numbers ----------
function secondsIn(from, to, pred = () => true) {
  return S.entries.reduce((sum, e) => { const t = taskById(e.task_id); return pred(e, t) ? sum + overlap(e, from, to) : sum; }, 0);
}
function runningSeconds() { return S.running ? (nowTs() - S.running.start_ts) / 1000 : 0; }
// Server includes running time up to the fetch; add what has passed since.
function liveTaskSeconds(t) { if (S.running && S.running.task_id === t.id) return t.seconds + (nowTs() - S._fetchedAt) / 1000; return t.seconds; }
function dueInfo(t) {
  if (t.status === 'done') {
    if (!t.done_at) return { text: 'Done', cls: '' };
    const d = new Date(t.done_at); return { text: `Done ${DAYS[d.getDay()]}`, cls: '' };
  }
  if (!t.due_date) return { text: 'No date', cls: '' };
  const today = isoDate(new Date());
  const d = new Date(t.due_date + 'T00:00:00');
  const diff = Math.round((d - startOfDay()) / 864e5);
  const label = diff >= -6 && diff <= 6 ? DAYS[d.getDay()] : `${d.getDate()} ${MONTHS[d.getMonth()]}`;
  if (t.due_date < today) return { text: `Overdue · ${label}`, cls: 'late', overdue: true };
  if (t.due_date === today) return { text: 'Due today', cls: 'late' };
  return { text: `Due ${label}`, cls: '' };
}
const overdueCount = () => S.tasks.filter((t) => dueInfo(t).overdue).length;

// ---------- Theme ----------
function toggleTheme() {
  const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
  document.documentElement.dataset.theme = next;
  try { localStorage.setItem('worklog-theme', next); } catch {}
  render();
}
const themeBtn = () => { const dark = document.documentElement.dataset.theme === 'dark'; return `<button class="icon-btn" data-act="theme" aria-label="Switch to ${dark ? 'light' : 'dark'} mode" title="Switch to ${dark ? 'light' : 'dark'} mode">${dark ? ICON.sun : ICON.moon}</button>`; };

// ---------- Routing ----------
const VIEWS = ['home', 'newsfeed', 'today', 'board', 'timesheet', 'reports', 'wins', 'reminders', 'clients', 'account'];
function currentView() { const h = location.hash.replace(/^#\/?/, ''); const v = h === 'stats' ? 'reports' : h; return VIEWS.includes(v) ? v : 'home'; }
window.addEventListener('hashchange', () => {
  if (currentView() !== 'account') { S.newToken = null; S.newRecoveryCodes = null; }
  S.menu = false;
  render();
});

// ---------- Render ----------
function render() {
  if (!S.authed) { root.innerHTML = loginView(); root.querySelector('input')?.focus(); return; }
  const view = currentView();
  const weekFrom = startOfWeek().getTime();
  const content = { home: homeView, newsfeed: newsView, today: todayView, board: boardView, timesheet: timesheetView, reports: statsView, wins: winsView, reminders: remindersView, clients: clientsView, account: accountView }[view]();
  const active = document.activeElement?.dataset?.focusKey;
  root.innerHTML = `
  <div class="app">
    ${sidebar(view, weekFrom)}
    <div class="scrim${S.menu ? ' open' : ''}" data-act="close-menu"></div>
    <main class="main" id="main">
      <header class="m-top"><button class="icon-btn" data-act="menu" aria-label="Open menu" aria-expanded="${S.menu ? 'true' : 'false'}">${ICON.menu}</button><span class="brand">Worklog</span></header>
      ${S.running && view !== 'today' ? timerBar() : ''}
      ${winNudge()}
      ${content}
    </main>
    ${tabs(view)}
  </div>
  ${S.modal ? modalView() : ''}`;
  if (active) root.querySelector(`[data-focus-key="${active}"]`)?.focus();
  updateTitle();
}

function sidebar(view, weekFrom) {
  const now = nowTs();
  const groupHtml = topLevel().filter((g) => !g.archived).map((g) => {
    const ids = descendantIds(g.id);
    const gSec = secondsIn(weekFrom, now, (e, t) => t && ids.includes(t.client_id));
    const subs = childrenOf(g.id).filter((c) => !c.archived).map((c) => {
      const cids = descendantIds(c.id);
      const sec = secondsIn(weekFrom, now, (e, t) => t && cids.includes(t.client_id));
      return `<button class="tree-sub${S.filter === String(c.id) ? ' on' : ''}" data-act="filter" data-id="${c.id}"><span class="tree-name">${esc(c.name)}</span><span class="muted num" style="font-size:12px">${fmtDur(sec)}</span></button>`;
    }).join('');
    return `<div class="tree-group">
      <button class="tree-top${S.filter === String(g.id) ? ' on' : ''}" data-act="filter" data-id="${g.id}"><span class="tree-name"><span class="swatch" style="background:${esc(colorOf(g.id))}"></span>${esc(g.name)}</span><span class="muted num" style="font-size:12px;font-weight:600">${fmtDur(gSec)}</span></button>
      ${subs}</div>`;
  }).join('');
  const n = overdueCount();
  const link = (v, label, extra = '') => `<a href="#/${v}" class="${view === v ? 'on' : ''}"${view === v ? ' aria-current="page"' : ''}>${label}${extra}</a>`;
  return `<aside class="sidebar${S.menu ? ' open' : ''}">
    <div class="brand"><span class="brand-mark">${ICON.logo}</span>Worklog</div>
    <nav class="nav" aria-label="Main">
      ${link('home', 'Home')}${link('newsfeed', 'Newsfeed')}${link('board', 'Board')}${link('today', 'Today')}${link('timesheet', 'Timesheet')}${link('reports', 'Reports')}${link('wins', 'Wins')}
      ${link('reminders', '<span>Reminders</span>', n ? `<span class="badge">${n}</span>` : '')}${link('clients', 'Clients')}${link('account', 'Account')}
    </nav>
    <div>
      <div class="side-head"><span>This week</span><button class="icon-btn sm" data-act="new-client" aria-label="Add client">${ICON.plus}</button></div>
      ${groupHtml}
    </div>
    <div style="margin-top:auto;display:flex;gap:8px">${themeBtn()}<button class="btn sm" data-act="logout" style="height:44px">Log out</button></div>
  </aside>`;
}
function tabs(view) {
  const t = (v, label, icon) => `<a href="#/${v}" class="${view === v ? 'on' : ''}"${view === v ? ' aria-current="page"' : ''}>${icon}${label}</a>`;
  return `<nav class="tabs" aria-label="Main">${t('home', 'Home', ICON.tabToday)}${t('board', 'Board', ICON.tabBoard)}${t('reports', 'Reports', ICON.tabStats)}${t('wins', 'Wins', ICON.tabWins)}${t('clients', 'Clients', ICON.tabClients)}${t('account', 'Account', ICON.tabClients)}</nav>`;
}
function timerBar() {
  const t = taskById(S.running.task_id);
  return `<div class="timer-bar desk">
    <span class="live-dot" aria-hidden="true"></span>
    <div class="timer-meta"><strong>${esc(t?.title || 'Task')}</strong><span>${esc(clientPath(t?.client_id))}</span></div>
    <span class="timer-clock" data-clock="running" aria-live="off">${fmtClock(runningSeconds())}</span>
    <button class="btn" data-act="stop">${ICON.stop}Stop</button>
  </div>`;
}
function headTotals() {
  const now = nowTs();
  return `Today ${fmtDur(secondsIn(startOfDay().getTime(), now))} · This week ${fmtDur(secondsIn(startOfWeek().getTime(), now))}`;
}

// --- Board ---
function boardView() {
  const ids = S.filter ? descendantIds(Number(S.filter)) : null;
  const tasks = S.tasks.filter((t) => !ids || ids.includes(t.client_id));
  const cols = [['todo', 'To do'], ['doing', 'Doing'], ['done', 'Done']].map(([key, name]) => {
    let list = tasks.filter((t) => t.status === key);
    if (key === 'done') list = list.sort((a, b) => (b.done_at || 0) - (a.done_at || 0)).slice(0, 30);
    const total = list.reduce((s, t) => s + liveTaskSeconds(t), 0);
    return `<section class="column" data-col="${key}" aria-label="${name}">
      <div class="column-head"><span>${name} <span class="muted">${list.length}</span></span><span class="muted num" data-col-total="${key}">${fmtDur(total)}</span></div>
      ${list.map(cardView).join('') || `<div class="empty">${key === 'todo' ? 'Nothing queued' : key === 'doing' ? 'Drag a task here or press play' : 'Nothing finished yet'}</div>`}
    </section>`;
  }).join('');
  return `<div class="page-head">
      <div><h1>Board</h1><div class="sub">${headTotals()}</div></div>
      <div class="actions">${themeBtn()}
        <label class="select-pill">Client <select data-act="filter-select" data-focus-key="filter">${clientOptions(S.filter, { noneLabel: 'All clients' })}</select></label>
        <button class="btn primary" data-act="new-task">${ICON.plus}New task</button>
      </div>
    </div>
    <div class="board">${cols}</div>`;
}
function cardView(t) {
  const run = S.running && S.running.task_id === t.id;
  const due = dueInfo(t);
  return `<article class="card${run ? ' running' : ''}" draggable="true" data-task="${t.id}" data-act="open-task" tabindex="0" role="button" aria-label="${esc(t.title)}">
    <div class="card-top"><span class="card-title">${esc(t.title)}</span>
      <button class="icon-btn sm${run ? ' on' : ''}" data-act="${run ? 'stop' : 'start'}" data-id="${t.id}" aria-label="${run ? 'Stop timer' : 'Start timer'}">${run ? ICON.stop : ICON.play}</button></div>
    ${t.client_id ? `<span class="chip" style="--chip:${esc(colorOf(t.client_id))}">${esc(clientPath(t.client_id))}</span>` : ''}
    <div class="card-foot"><span class="num" ${run ? 'data-clock="task"' : ''} data-base="${t.seconds}">${fmtDur(liveTaskSeconds(t))}${run ? ' · running' : ''}</span><span class="${due.cls}">${esc(due.text)}</span></div>
  </article>`;
}

// --- Today ---
function todayView() {
  const r = S.running, t = r && taskById(r.task_id);
  const timer = r ? `<div class="today-timer">
      <div class="meta"><span class="live-dot" aria-hidden="true" style="width:8px;height:8px"></span>Running · ${esc(clientPath(t?.client_id))}</div>
      <strong style="font-size:17px;font-weight:600">${esc(t?.title || 'Task')}</strong>
      <span class="big" data-clock="running">${fmtClock(runningSeconds())}</span>
      <div class="row"><button class="btn stop" data-act="stop">Stop</button><button class="btn ghost" data-act="open-task" data-task="${t?.id}">Details</button></div>
    </div>` : `<div class="idle">No timer running. Press play on a task below.</div>`;
  const order = { doing: 0, todo: 1 };
  const next = S.tasks.filter((x) => x.status !== 'done' && (!r || x.id !== r.task_id)).sort((a, b) => {
    const oa = dueInfo(a).overdue ? 0 : 1, ob = dueInfo(b).overdue ? 0 : 1;
    if (oa !== ob) return oa - ob;
    if (order[a.status] !== order[b.status]) return order[a.status] - order[b.status];
    return (a.due_date || '9999').localeCompare(b.due_date || '9999');
  });
  const n = overdueCount();
  return `<div class="page-head"><div><h1>Today</h1><div class="sub">${headTotals()}</div></div><div class="actions">${themeBtn()}<button class="btn primary" data-act="new-task">${ICON.plus}New task</button></div></div>
    ${timer}
    <div class="section-head"><span>Up next</span>${n ? `<span class="late" style="letter-spacing:0;text-transform:none">${n} overdue</span>` : ''}</div>
    <div class="list">${next.map(rowItem).join('') || '<div class="empty">All clear. Add a task to get going.</div>'}</div>`;
}
function rowItem(t) {
  const due = dueInfo(t);
  return `<div class="row-item">
    <span class="stripe" style="background:${esc(t.client_id ? colorOf(t.client_id) : 'var(--line)')}"></span>
    <button class="body" data-act="open-task" data-task="${t.id}"><strong>${esc(t.title)}</strong><span>${esc(clientPath(t.client_id))} · <span class="${due.cls}">${esc(due.text)}</span></span></button>
    <button class="icon-btn" data-act="start" data-id="${t.id}" aria-label="Start timer for ${esc(t.title)}">${ICON.play}</button>
  </div>`;
}

// --- Home (command centre) ---
const H_START = 9, H_END = 18, H_PX = 34;   // the timeline runs 09:00 to 18:00
const GROUP_NAMES = { active: 'Active', paused: 'Paused', idea: 'Ideas', done: 'Done' };
function timeAgo(iso) {
  const mins = Math.max(0, Math.round((nowTs() - new Date(iso)) / 6e4));
  if (mins < 60) return `${mins} min ago`;
  const h = Math.round(mins / 60);
  return h < 48 ? `${h} h ago` : `${Math.round(h / 24)} d ago`;
}
const TOPIC_COLOR = { Tech: 'var(--t-tech)', SEO: 'var(--t-seo)', Marketing: 'var(--t-mkt)', Design: 'var(--t-design)', AI: 'var(--t-ai)', Gaming: 'var(--t-gaming)', News: 'var(--t-news)', Reddit: 'var(--t-reddit)' };
const topicColor = (t) => TOPIC_COLOR[t] || 'var(--t-other)';
// Headlines the reader has opened, kept in this browser only.
function seenNews() { try { return new Set(JSON.parse(localStorage.getItem('wl-news-seen') || '[]')); } catch { return new Set(); } }
function markNewsSeen(key) { try { const s = [...seenNews()]; if (!s.includes(key)) s.push(key); localStorage.setItem('wl-news-seen', JSON.stringify(s.slice(-500))); } catch {} }
root.addEventListener('click', (ev) => { const a = ev.target.closest?.('[data-news]'); if (a) markNewsSeen(a.dataset.news); });
function newsItemHtml(i, opts = {}) {
  const key = i.link || i.title;
  const link = i.link ? ` href="${esc(i.link)}" target="_blank" rel="noopener noreferrer"` : '';
  const photo = opts.photo !== false && i.image ? `<img class="news-photo" src="${esc(i.image)}" alt="" loading="lazy" referrerpolicy="no-referrer">` : '';
  const dot = seenNews().has(key) ? '' : '<span class="news-dot" aria-label="Unread"></span>';
  const when = i.date ? timeAgo(i.date) : '';
  return `<a class="news-card" style="--c:${topicColor(i.topic)}" data-news="${esc(key)}"${link}><span class="news-stripe"></span>${photo}<span class="news-body"><span class="news-tag">${esc(i.topic)}</span><span class="news-title">${dot}${esc(i.title)}</span>${i.summary ? `<span class="news-summary">${esc(i.summary)}</span>` : ''}<span class="meta">${esc(i.source)}${when ? ' · ' + esc(when) : ''}</span></span></a>`;
}
function dayLabel(iso) {
  if (!iso) return 'Earlier';
  const s = startOfDay(new Date(iso)).getTime();
  if (s === startOfDay().getTime()) return 'Today';
  if (s === addDays(startOfDay(), -1).getTime()) return 'Yesterday';
  return fmtDay(isoDate(new Date(iso)));
}
function ensureNews() { if (S.authed && S.news === null && !S.newsLoading) loadNews(); }
async function loadNews() {
  S.newsLoading = true;
  try {
    const [feeds, news] = await Promise.all([call('GET', '/api/feeds'), call('GET', '/api/news')]);
    S.feeds = feeds; S.news = news;
  } catch (e) { S.news = S.news || { sources: [], items: [] }; toastErr(e); }
  finally { S.newsLoading = false; render(); }
}
async function feedChange(promise) {
  try { await promise; S.news = null; await loadNews(); } catch (e) { toastErr(e); }
}

function homeView() {
  const now = nowTs();
  const today = isoDate(new Date());
  const day = S.homeDay || today;
  const d0 = startOfDay();
  const t0 = new Date(d0).setHours(H_START, 0, 0, 0), t1 = new Date(d0).setHours(H_END, 0, 0, 0);
  const r = S.running, rt = r && taskById(r.task_id);
  const open = S.tasks.filter((t) => t.status !== 'done');
  const dueNow = open.filter((t) => t.due_date && t.due_date <= today).sort((a, b) => a.due_date.localeCompare(b.due_date));
  const overdue = dueNow.filter((t) => t.due_date < today).length;
  const timeLeft = Math.max(0, t1 - Math.max(now, t0)) / 1000;
  ensureNews();

  const tldr = `${rt ? esc(rt.title) + ' running' : 'Nothing running'}, ${dueNow.length} task${dueNow.length === 1 ? '' : 's'} due, ${fmtDur(timeLeft)} left before ${pad(H_END)}:00.`;
  const live = r
    ? `<div class="meta"><span class="live-dot" aria-hidden="true" style="width:8px;height:8px"></span> Running · ${esc(clientPath(rt?.client_id))}</div>
       <div class="home-clock" data-clock="running">${fmtClock(runningSeconds())}</div>
       <strong>${esc(rt?.title || 'Task')}</strong>
       <div class="row"><button class="btn stop" data-act="stop">${ICON.stop}Stop</button></div>`
    : '<div class="idle">No timer running. Press play on a task below.</div>';
  const dueList = dueNow.slice(0, 5).map(rowItem).join('') || '<div class="empty">Nothing due. Nice.</div>';

  const hours = Array.from({ length: H_END - H_START }, (_, i) => `<div class="tl-hour" style="top:${i * H_PX}px"><span>${pad(H_START + i)}:00</span></div>`).join('');
  const blocks = S.entries.filter((e) => overlap(e, t0, t1) > 0).map((e) => {
    const s = Math.max(e.start_ts, t0), en = Math.min(entryEnd(e), t1);
    const name = esc(taskById(e.task_id)?.title || 'Task');
    return `<div class="tl-block${e.end_ts == null ? ' live' : ''}" style="top:${((s - t0) / 36e5) * H_PX}px;height:${Math.max(18, ((en - s) / 36e5) * H_PX)}px">${name}</div>`;
  }).join('');

  const weekFrom = startOfWeek().getTime();
  const projects = S.clients.filter((c) => c.parent_id && !c.archived).map((c) => {
    const ids = descendantIds(c.id);
    return { c, status: c.status || 'active', sec: secondsIn(weekFrom, now, (e, t) => t && ids.includes(t.client_id)) };
  });
  const maxSec = Math.max(1, ...projects.map((p) => p.sec));
  const projectHtml = Object.keys(GROUP_NAMES).map((k) => {
    const list = projects.filter((p) => p.status === k);
    if (!list.length) return '';
    return `<div class="group-label">${GROUP_NAMES[k]}</div>` + list.map((p) => `<button class="proj-row" data-act="edit-client" data-id="${p.c.id}">
        <span class="swatch" style="background:${esc(colorOf(p.c.id))}"></span>
        <span class="grow"><strong>${esc(p.c.name)}</strong><span class="proj-bar"><i style="width:${Math.round((p.sec / maxSec) * 100)}%"></i></span></span>
        <span class="num muted" style="font-size:13px">${fmtDur(p.sec)}</span></button>`).join('');
  }).join('') || '<div class="empty">No projects yet. Add a sub-client under a group in Clients.</div>';

  const strip = Array.from({ length: 14 }, (_, i) => {
    const d = addDays(d0, i), iso = isoDate(d);
    const n = open.filter((t) => t.due_date === iso).length;
    return `<button class="hday${iso === day ? ' on' : ''}" data-act="home-day" data-day="${iso}" aria-label="${fmtDay(iso)}, ${n} due"><span>${DAYS[d.getDay()]}</span><b>${d.getDate()}</b>${n ? '<i></i>' : ''}</button>`;
  }).join('');
  const dayList = open.filter((t) => t.due_date === day).map(rowItem).join('') || '<div class="empty">Nothing due on this day.</div>';

  const headlines = S.news ? S.news.items.slice(0, 3).map((i) => newsItemHtml(i, { photo: false })).join('') || '<div class="empty">No headlines yet. Add a source in Newsfeed.</div>' : '<div class="empty">Loading headlines…</div>';

  return `<div class="page-head"><div><h1>Home</h1><div class="sub">${headTotals()}</div></div><div class="actions">${themeBtn()}<button class="btn primary" data-act="new-task">${ICON.plus}New task</button></div></div>
    <div class="tldr-bar">${tldr}</div>
    <div class="home-grid">
      <div class="stack">
        <section class="card-pane"><div class="section-head"><span>Today</span><span class="muted">${fmtDay(today)}</span></div>${live}</section>
        <section class="card-pane"><div class="section-head"><span>Due and overdue</span>${overdue ? `<span class="late" style="letter-spacing:0;text-transform:none">${overdue} overdue</span>` : ''}</div><div class="list">${dueList}</div></section>
        <section class="card-pane"><div class="section-head"><span>Day timeline</span><span class="muted">09:00 to 18:00</span></div>
          <div class="tl" style="height:${(H_END - H_START) * H_PX}px">${hours}${blocks}</div>
          <div class="muted" style="font-size:12px;margin-top:8px">Time left before 18:00: ${fmtDur(timeLeft)}</div></section>
      </div>
      <div class="stack">
        <section class="card-pane"><div class="section-head"><span>Projects</span><span class="muted">Hours this week</span></div>${projectHtml}</section>
        <section class="card-pane"><div class="section-head"><span>Next 14 days</span><span class="muted">${fmtDay(day)}</span></div>
          <div class="week-strip">${strip}</div><div class="list">${dayList}</div></section>
        <section class="card-pane"><div class="section-head"><span>Newsfeed</span><a href="#newsfeed" class="muted">Open</a></div>${headlines}</section>
      </div>
    </div>`;
}

function newsView() {
  ensureNews();
  const news = S.news;
  const topics = ['All', 'Tech', 'SEO', 'Marketing', 'Design', 'AI', 'Gaming', 'News', 'Reddit'];
  const items = news ? news.items.filter((i) => S.newsTopic === 'All' || i.topic === S.newsTopic) : [];
  const errs = new Map(((news && news.sources) || []).map((s) => [s.id, s]));
  const groups = new Map();
  for (const i of items) { const k = dayLabel(i.date); if (!groups.has(k)) groups.set(k, []); groups.get(k).push(i); }
  const list = !news ? '<div class="empty">Loading headlines…</div>'
    : [...groups].map(([k, arr]) => `<div class="section-head news-day"><span>${esc(k)}</span></div>${arr.map((i) => newsItemHtml(i)).join('')}`).join('') || '<div class="empty">No headlines yet. Add a source below, or switch one on.</div>';
  const sourceRows = S.feeds.map((f) => {
    const st = errs.get(f.id);
    return `<div class="feed-row"><div class="grow"><strong>${esc(f.name)}</strong><div class="meta">${esc(f.topic)} · ${esc(f.url)}</div>${st?.error ? `<div class="late" style="font-size:12px">${esc(st.error)}</div>` : ''}</div>
      <label class="inline"><input type="checkbox" data-act="toggle-feed" data-id="${f.id}"${f.enabled ? ' checked' : ''}> On</label>
      <button class="icon-btn sm" data-act="delete-feed" data-id="${f.id}" aria-label="Remove ${esc(f.name)}">×</button></div>`;
  }).join('') || '<div class="empty">No sources yet. Add one below.</div>';
  const have = new Set(S.feeds.map((f) => f.url));
  const suggestHtml = SUGGESTED_SOURCES.map((s, i) => ({ s, i })).filter(({ s }) => !have.has(s.url))
    .map(({ s, i }) => `<div class="feed-row"><div class="grow"><strong>${esc(s.name)}</strong><div class="meta">${esc(s.topic)}</div></div><button class="btn sm" data-act="add-suggested" data-index="${i}">Add</button></div>`).join('')
    || '<div class="empty">You have added all the suggested sources.</div>';
  return `<div class="page-head"><div><h1>Newsfeed</h1><div class="sub">Tech, SEO and marketing headlines from the sources you add</div></div><div class="actions">${themeBtn()}</div></div>
    <div class="news-chips">${topics.map((t) => `<button class="news-chip${S.newsTopic === t ? ' on' : ''}" style="--c:${t === 'All' ? 'var(--ink)' : topicColor(t)}" data-act="news-topic" data-topic="${t}">${t}</button>`).join('')}</div>
    <section class="card-pane"><div class="section-head"><span>Latest</span><span class="muted">${news ? items.length + ' items' : ''}</span></div>${list}</section>
    <section class="card-pane"><div class="section-head"><span>Sources</span><span class="muted">Turn off to hide</span></div>${sourceRows}
      <div class="section-head" style="margin-top:14px"><span>Suggested</span><span class="muted">One tap to add</span></div>
      <div>${suggestHtml}</div>
      <div class="section-head" style="margin-top:14px"><span>Your own source</span><button class="btn sm" data-act="toggle-feed-form">${S.feedFormOpen ? 'Hide' : 'Add a source'}</button></div>
      <div class="${S.feedFormOpen ? '' : 'hidden'}"><form class="feed-form" data-form="feed">
        <label>Name<input class="input" name="name" required maxlength="60" placeholder="e.g. Search Engine Land"></label>
        <label>Feed or site address<input class="input" name="url" required maxlength="500" placeholder="https://…"></label>
        <label>Topic<select class="input" name="topic">${FEED_TOPICS_UI.map((t) => `<option>${t}</option>`).join('')}</select></label>
        <button class="btn primary">Add source</button>
      </form></div>
      <div class="muted" style="font-size:12px;margin-top:8px">Worklog checks each source every three hours. A site's RSS or Atom feed address works best.</div></section>`;
}
const FEED_TOPICS_UI = ['Tech', 'SEO', 'Marketing', 'Design', 'AI', 'Gaming', 'News', 'Reddit', 'Other'];
// Suggested sources for Tom's interests. Added with one click, and the Pi fetches them.
const SUGGESTED_SOURCES = [
  { name: 'Hacker News', topic: 'Tech', url: 'https://news.ycombinator.com/rss' },
  { name: 'The Verge', topic: 'Tech', url: 'https://www.theverge.com/rss/index.xml' },
  { name: 'Ars Technica', topic: 'Tech', url: 'https://feeds.arstechnica.com/arstechnica/index' },
  { name: 'Search Engine Land', topic: 'SEO', url: 'https://searchengineland.com/feed' },
  { name: 'Search Engine Journal', topic: 'SEO', url: 'https://www.searchenginejournal.com/feed/' },
  { name: 'Moz Blog', topic: 'SEO', url: 'https://moz.com/feed' },
  { name: 'HubSpot Marketing Blog', topic: 'Marketing', url: 'https://blog.hubspot.com/marketing/rss.xml' },
  { name: 'Smashing Magazine', topic: 'Design', url: 'https://www.smashingmagazine.com/feed/' },
  { name: 'Nielsen Norman Group', topic: 'Design', url: 'https://www.nngroup.com/feed/rss/' },
  { name: 'MIT Technology Review', topic: 'AI', url: 'https://www.technologyreview.com/feed/' },
  { name: 'Import AI', topic: 'AI', url: 'https://importai.substack.com/feed' },
  { name: 'PC Gamer', topic: 'Gaming', url: 'https://www.pcgamer.com/rss/' },
  { name: 'Eurogamer', topic: 'Gaming', url: 'https://www.eurogamer.net/feed' },
  { name: 'BBC News', topic: 'News', url: 'https://feeds.bbci.co.uk/news/rss.xml' },
  { name: 'The Guardian (UK)', topic: 'News', url: 'https://www.theguardian.com/uk/rss' },
  { name: 'r/gaming', topic: 'Reddit', url: 'https://www.reddit.com/r/gaming/.rss' },
  { name: 'r/selfhosted', topic: 'Reddit', url: 'https://www.reddit.com/r/selfhosted/.rss' },
  { name: 'r/ObsidianMD', topic: 'Reddit', url: 'https://www.reddit.com/r/ObsidianMD/.rss' },
  { name: 'r/UI_Design', topic: 'Reddit', url: 'https://www.reddit.com/r/UI_Design/.rss' },
  { name: 'r/SEO', topic: 'Reddit', url: 'https://www.reddit.com/r/SEO/.rss' },
  { name: 'r/homelab', topic: 'Reddit', url: 'https://www.reddit.com/r/homelab/.rss' },
  { name: 'r/technology', topic: 'Reddit', url: 'https://www.reddit.com/r/technology/.rss' },
  { name: 'r/EDC', topic: 'Reddit', url: 'https://www.reddit.com/r/EDC/.rss' },
  { name: 'r/Backpacks', topic: 'Reddit', url: 'https://www.reddit.com/r/Backpacks/.rss' },
  { name: 'r/SEO_Discussion', topic: 'Reddit', url: 'https://www.reddit.com/r/SEO_Discussion/.rss' },
];


// --- Wins (career log) ---
// Friday nudge: shows on every page on Fridays until a win is logged for this week (Mon to Fri).
function winNudge() {
  if (!S.authed || new Date().getDay() !== 5) return '';
  const monday = isoDate(startOfWeek());
  if (S.wins.some((w) => w.date >= monday)) return '';
  return `<div class="nudge" role="status">
    <div><strong>It's Friday. 15 minutes to log this week's wins.</strong><span>What you did, what it led to, and any proof.</span></div>
    <button class="btn primary" data-act="new-win">${ICON.plus}Log a win</button>
  </div>`;
}
function winsView() {
  const year = String(new Date().getFullYear());
  const thisYear = S.wins.filter((w) => w.date.startsWith(year)).length;
  return `<div class="page-head"><div><h1>Wins</h1><div class="sub">Career wins log · ${thisYear} this year</div></div>
      <div class="actions">${themeBtn()}<button class="btn primary" data-act="new-win">${ICON.plus}New win</button></div></div>
    <div class="list">${S.wins.map(winRow).join('') || '<div class="empty">No wins yet. Log one when something goes well, it makes review time much easier.</div>'}</div>`;
}
function winRow(w) {
  const lines = [
    w.result && ['Result', w.result],
    w.stakeholders && ['Stakeholders', w.stakeholders],
    w.company_goal && ['Company goal', w.company_goal],
  ].filter(Boolean);
  const proof = [
    w.proof_url && `<a href="${esc(w.proof_url)}" target="_blank" rel="noopener">Link ↗</a>`,
    w.proof_file && `<a href="/api/wins/${w.id}/file" target="_blank" rel="noopener">${esc(w.proof_name || 'File')}</a>`,
  ].filter(Boolean).join(' · ');
  return `<div class="row-item">
    <div class="body"><strong>${esc(w.what)}</strong>
      <span class="num">${esc(fmtDay(w.date))}</span>
      ${lines.map(([k, v]) => `<span><b>${k}:</b> ${esc(v)}</span>`).join('')}
      ${w.feedback ? `<blockquote class="win-quote">${esc(w.feedback)}</blockquote>` : ''}
      ${proof ? `<span>${proof}</span>` : ''}
    </div>
    <button class="icon-btn sm" data-act="edit-win" data-id="${w.id}" aria-label="Edit win">${ICON.edit}</button>
  </div>`;
}
async function uploadWinFile(id, file) {
  const res = await fetch(`/api/wins/${id}/file`, { method: 'POST', headers: { 'Content-Type': file.type || 'application/octet-stream', 'X-File-Name': encodeURIComponent(file.name) }, body: file, credentials: 'same-origin' });
  if (!res.ok) { const data = await res.json().catch(() => ({})); throw new Error(data.error || 'Upload failed'); }
}

// --- Reminders ---
function remindersView() {
  const list = S.tasks.filter((t) => t.status !== 'done' && t.due_date).sort((a, b) => a.due_date.localeCompare(b.due_date));
  return `<div class="page-head"><div><h1>Reminders</h1><div class="sub">Tasks with a due or follow-up date</div></div><div class="actions">${themeBtn()}</div></div>
    <div class="list">${list.map(rowItem).join('') || '<div class="empty">No dates set. Add one to a task to see it here.</div>'}</div>`;
}

// --- Range helpers (stats + timesheet) ---
function statsRange() {
  if (S.statsRange === 'week') { const from = addDays(startOfWeek(), 7 * S.statsOffset); return { from, to: addDays(from, 7), label: `Week of ${from.getDate()} ${MONTHS[from.getMonth()]}` }; }
  if (S.statsRange === 'year') { const y = new Date().getFullYear() + S.statsOffset; const from = new Date(y, 0, 1); return { from, to: new Date(y + 1, 0, 1), label: String(y) }; }
  const from = addMonths(startOfMonth(), S.statsOffset); return { from, to: addMonths(from, 1), label: `${['January','February','March','April','May','June','July','August','September','October','November','December'][from.getMonth()]} ${from.getFullYear()}` };
}

// --- Stats ---
function statsView() {
  const { from, to, label } = statsRange();
  ensureEntries(from.getTime());
  const F = from.getTime(), T = Math.min(to.getTime(), nowTs());
  const groups = topLevel();
  const groupOf = (t) => (t && t.client_id ? topOf(t.client_id)?.id : null);
  const total = secondsIn(F, T);
  const byGroup = groups.map((g) => ({ g, sec: secondsIn(F, T, (e, t) => groupOf(t) === g.id) })).filter((x) => x.sec > 0);
  const noClient = secondsIn(F, T, (e, t) => !groupOf(t));
  const doneCount = S.tasks.filter((t) => t.done_at && t.done_at >= F && t.done_at < to.getTime()).length;
  let earnings = 0, rated = false;
  S.entries.forEach((e) => { const t = taskById(e.task_id); const r = t && t.client_id ? rateOf(t.client_id) : null; if (r != null) { rated = true; earnings += (overlap(e, F, T) / 3600) * r; } });

  // per-day chart
  const yearMode = S.statsRange === 'year';
  const buckets = [];
  if (yearMode) for (let i = 0; i < 12; i++) buckets.push({ d: new Date(from.getFullYear(), i, 1), b: new Date(from.getFullYear(), i + 1, 1).getTime() });
  else for (let d = new Date(from); d < to; d = addDays(d, 1)) buckets.push({ d: new Date(d), b: addDays(d, 1).getTime() });
  const dayData = buckets.map(({ d, b }) => {
    const a = d.getTime();
    const parts = groups.map((g) => ({ color: colorOf(g.id), sec: secondsIn(a, Math.min(b, nowTs()), (e, t) => groupOf(t) === g.id) }));
    parts.push({ color: '#71717A', sec: secondsIn(a, Math.min(b, nowTs()), (e, t) => !groupOf(t)) });
    return { d, parts, sec: parts.reduce((s, p) => s + p.sec, 0) };
  });
  const maxSec = Math.max(3600, ...dayData.map((x) => x.sec));
  const monthMode = S.statsRange === 'month';
  const chart = `<div class="chart" role="img" aria-label="Hours per day">${dayData.map((x) => `<div class="day">${!monthMode && x.sec ? `<span class="t">${(x.sec / 3600).toFixed(1).replace(/\.0$/, '')}h</span>` : ''}<div class="stack">${x.parts.filter((p) => p.sec).map((p) => `<div style="height:${Math.round((p.sec / maxSec) * 200)}px;background:${esc(p.color)}" title="${fmtDur(p.sec)}"></div>`).join('')}</div></div>`).join('')}</div>
    <div class="chart-labels">${dayData.map((x) => `<span>${yearMode ? MONTHS[x.d.getMonth()] : monthMode ? (x.d.getDate() % 5 === 1 ? x.d.getDate() : '') : DAYS[x.d.getDay()]}</span>`).join('')}</div>`;

  // by client tree
  const maxClient = Math.max(1, ...groups.map((g) => secondsIn(F, T, (e, t) => t && descendantIds(g.id).includes(t.client_id))));
  const rows = [];
  const walk = (c, depth) => {
    const ids = descendantIds(c.id);
    const sec = secondsIn(F, T, (e, t) => t && ids.includes(t.client_id));
    if (!sec) return;
    rows.push(`<div class="bar-row" style="padding-left:${depth * 18}px"><span class="name" style="font-weight:${depth ? 500 : 700}">${esc(c.name)}</span><div class="track"><div class="fill" style="width:${(sec / maxClient) * 100}%;background:${esc(colorOf(c.id))}"></div></div><span class="val" style="font-weight:${depth ? 500 : 700}">${fmtDur(sec)}</span></div>`);
    childrenOf(c.id).forEach((k) => walk(k, depth + 1));
  };
  groups.forEach((g) => walk(g, 0));
  if (noClient) rows.push(`<div class="bar-row"><span class="name muted">No client</span><div class="track"><div class="fill" style="width:${(noClient / maxClient) * 100}%;background:#71717A"></div></div><span class="val">${fmtDur(noClient)}</span></div>`);

  const workDays = dayData.filter((x) => x.sec > 0).length;
  return `<div class="page-head">
      <div><h1>Reports</h1><div class="sub">${esc(label)}</div></div>
      <div class="actions">
        <button class="icon-btn" data-act="stats-prev" aria-label="Previous">${ICON.chevL}</button>
        <button class="icon-btn" data-act="stats-next" aria-label="Next"${S.statsOffset >= 0 ? ' disabled' : ''}>${ICON.chevR}</button>
        <div class="seg" role="group" aria-label="Range"><button class="${S.statsRange === 'week' ? 'on' : ''}" data-act="range" data-range="week">Week</button><button class="${S.statsRange === 'month' ? 'on' : ''}" data-act="range" data-range="month">Month</button><button class="${S.statsRange === 'year' ? 'on' : ''}" data-act="range" data-range="year">Year</button></div>
        <a class="btn" href="#/timesheet">Timesheet</a>
        <button class="btn" data-act="export">Export CSV</button>
        ${themeBtn()}
      </div>
    </div>
    <div class="kpis">
      <div class="kpi"><span class="label">Total</span><span class="value num">${fmtDur(total)}</span><span class="sub">${byGroup.map((x) => `${esc(x.g.name)} ${fmtDur(x.sec)}`).join(' · ') || 'No time logged'}</span></div>
      <div class="kpi"><span class="label">${yearMode ? 'Monthly' : 'Daily'} average</span><span class="value num">${fmtDur(workDays ? total / workDays : 0)}</span><span class="sub">Over ${workDays} ${yearMode ? 'active month' : 'working day'}${workDays === 1 ? '' : 's'}</span></div>
      <div class="kpi"><span class="label">Tasks done</span><span class="value num">${doneCount}</span><span class="sub">${({ week: 'This week', month: 'This month', year: 'This year' })[S.statsRange]}</span></div>
      <div class="kpi"><span class="label">Earnings</span><span class="value num">${rated ? money(earnings) : '—'}</span><span class="sub">${rated ? 'Hours × client rate' : 'Set rates in Clients'}</span></div>
    </div>
    <div class="two">
      <section class="panel"><div style="display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap"><h2>Hours per day</h2><div class="legend">${groups.map((g) => `<span><span class="swatch" style="background:${esc(colorOf(g.id))}"></span>${esc(g.name)}</span>`).join('')}</div></div>${chart}</section>
      <section class="panel"><h2>By client</h2>${rows.join('') || '<div class="empty">No time logged in this period.</div>'}</section>
    </div>`;
}
function exportCsv() {
  const { from, to, label } = statsRange();
  const F = from.getTime(), T = to.getTime();
  const q = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const lines = [['Date', 'Start', 'End', 'Hours', 'Group', 'Client', 'Task', 'Note', 'Rate', 'Amount'].join(',')];
  S.entries.filter((e) => e.start_ts < T && entryEnd(e) > F).sort((a, b) => a.start_ts - b.start_ts).forEach((e) => {
    const t = taskById(e.task_id); const cid = t?.client_id; const hrs = overlap(e, F, T) / 3600; const rate = cid ? rateOf(cid) : null;
    lines.push([isoDate(new Date(e.start_ts)), fmtTime(e.start_ts), e.end_ts ? fmtTime(e.end_ts) : 'running', hrs.toFixed(2), q(cid ? topOf(cid)?.name : ''), q(cid ? clientPath(cid) : ''), q(t?.title), q(e.note), rate ?? '', rate != null ? (hrs * rate).toFixed(2) : ''].join(','));
  });
  const blob = new Blob([lines.join('\n')], { type: 'text/csv' });
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = `worklog ${label}.csv`.replace(/[^\w .-]/g, ''); a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

// --- Timesheet ---
function timesheetView() {
  const from = addDays(startOfWeek(), 7 * S.sheetOffset), to = addDays(from, 7);
  ensureEntries(from.getTime());
  const F = from.getTime(), T = to.getTime();
  const list = S.entries.filter((e) => e.start_ts >= F && e.start_ts < T).sort((a, b) => b.start_ts - a.start_ts);
  const byDay = {};
  list.forEach((e) => { (byDay[isoDate(new Date(e.start_ts))] ||= []).push(e); });
  const groups = Object.keys(byDay).sort().reverse().map((k) => {
    const d = new Date(k + 'T00:00:00'); const sec = byDay[k].reduce((s, e) => s + (entryEnd(e) - e.start_ts) / 1000, 0);
    return `<div class="day-group"><h3><span>${DAYS[d.getDay()]} ${d.getDate()} ${MONTHS[d.getMonth()]}</span><span class="num">${fmtDur(sec)}</span></h3>
      ${byDay[k].map((e) => { const t = taskById(e.task_id); return `<div class="entry">
        <div class="what"><strong>${esc(t?.title || 'Deleted task')}</strong><span class="muted" style="font-size:12px">${esc(clientPath(t?.client_id))}${e.note ? ' · ' + esc(e.note) : ''}</span></div>
        <span class="num muted" style="font-size:13px">${fmtTime(e.start_ts)}–${e.end_ts ? fmtTime(e.end_ts) : 'now'} · <strong style="color:var(--ink)">${fmtDur((entryEnd(e) - e.start_ts) / 1000)}</strong></span>
        <button class="icon-btn sm" data-act="edit-entry" data-id="${e.id}" aria-label="Edit entry">${ICON.edit}</button></div>`; }).join('')}</div>`;
  }).join('');
  return `<div class="page-head">
      <div><h1>Timesheet</h1><div class="sub">Week of ${from.getDate()} ${MONTHS[from.getMonth()]} · ${fmtDur(secondsIn(F, Math.min(T, nowTs())))}</div></div>
      <div class="actions">
        <button class="icon-btn" data-act="sheet-prev" aria-label="Previous week">${ICON.chevL}</button>
        <button class="icon-btn" data-act="sheet-next" aria-label="Next week"${S.sheetOffset >= 0 ? ' disabled' : ''}>${ICON.chevR}</button>
        ${themeBtn()}
        <button class="btn primary" data-act="new-entry">${ICON.plus}Add time</button>
      </div>
    </div>
    ${groups || '<div class="empty">No time logged this week.</div>'}`;
}

// --- Clients ---
function clientsView() {
  const rows = [];
  const walk = (c, depth) => {
    rows.push(`<div class="client-row${depth ? ' sub' : ''}${c.archived ? ' archived' : ''}" style="margin-left:${depth * 28}px">
      <span class="swatch" style="background:${esc(colorOf(c.id))};width:12px;height:12px"></span>
      <span class="grow">${esc(c.name)}${c.archived ? ' <span class="muted" style="font-weight:500">(archived)</span>' : ''}</span>
      <span class="muted" style="font-size:13px">${rateOf(c.id) != null ? money(rateOf(c.id)) + '/h' + (c.rate == null ? ' (inherited)' : '') : 'No rate'}</span>
      <button class="btn sm" data-act="new-client" data-parent="${c.id}">${ICON.plus}Sub-client</button>
      <button class="icon-btn sm" data-act="edit-client" data-id="${c.id}" aria-label="Edit ${esc(c.name)}">${ICON.edit}</button>
    </div>`);
    childrenOf(c.id).forEach((k) => walk(k, depth + 1));
  };
  topLevel().forEach((g) => walk(g, 0));
  return `<div class="page-head"><div><h1>Clients</h1><div class="sub">Groups like WS and Freelance, with sub-clients under each</div></div>
    <div class="actions">${themeBtn()}<button class="btn primary" data-act="new-client">${ICON.plus}New group</button></div></div>
    <div class="list">${rows.join('')}</div>
    <div class="actions"><button class="btn" data-act="logout">Log out</button></div>`;
}

// --- Modals ---
function modalView() {
  const m = S.modal;
  let title = '', body = '', foot = '';
  if (m.kind === 'task') {
    const t = m.id ? taskById(m.id) : { title: '', client_id: m.preset?.client_id || (S.filter ? Number(S.filter) : null), status: 'todo', due_date: '', notes: '' };
    title = m.id ? 'Edit task' : 'New task';
    const entries = m.id ? S.entries.filter((e) => e.task_id === t.id).slice(0, 8) : [];
    body = `<label class="field"><span>Title</span><input class="input" name="title" required maxlength="200" value="${esc(t.title)}"></label>
      <label class="field"><span>Client</span><select class="input" name="client_id">${clientOptions(t.client_id)}</select></label>
      <div class="grid2">
        <label class="field"><span>Status</span><select class="input" name="status">${[['todo', 'To do'], ['doing', 'Doing'], ['done', 'Done']].map(([v, l]) => `<option value="${v}"${t.status === v ? ' selected' : ''}>${l}</option>`).join('')}</select></label>
        <label class="field"><span>Due / follow up</span><input class="input" type="date" name="due_date" value="${esc(t.due_date || '')}"></label>
      </div>
      <label class="field"><span>Notes</span><textarea class="input" name="notes" maxlength="5000">${esc(t.notes || '')}</textarea></label>
      ${m.id ? `<div class="section-head"><span>Time · ${fmtDur(liveTaskSeconds(t))}</span><button type="button" class="btn sm" data-act="new-entry" data-task="${t.id}">${ICON.plus}Add time</button></div>
      ${entries.map((e) => `<div class="entry"><div class="what"><strong class="num">${new Date(e.start_ts).getDate()} ${MONTHS[new Date(e.start_ts).getMonth()]} · ${fmtTime(e.start_ts)}–${e.end_ts ? fmtTime(e.end_ts) : 'now'}</strong>${e.note ? `<span class="muted" style="font-size:12px">${esc(e.note)}</span>` : ''}</div><span class="num">${fmtDur((entryEnd(e) - e.start_ts) / 1000)}</span><button type="button" class="icon-btn sm" data-act="edit-entry" data-id="${e.id}" aria-label="Edit entry">${ICON.edit}</button></div>`).join('') || '<div class="muted" style="font-size:13px">No time logged yet.</div>'}` : ''}`;
    foot = `${m.id ? '<button type="button" class="btn danger" data-act="delete-task">Delete</button>' : '<span></span>'}<div class="actions"><button type="button" class="btn" data-act="close">Cancel</button><button class="btn primary">Save</button></div>`;
  }
  if (m.kind === 'client') {
    const c = m.id ? clientById(m.id) : { name: '', parent_id: m.preset?.parent_id || null, color: '', rate: null, archived: 0 };
    title = m.id ? 'Edit client' : c.parent_id ? 'New sub-client' : 'New group';
    const exclude = m.id ? descendantIds(m.id) : [];
    body = `<label class="field"><span>Name</span><input class="input" name="name" required maxlength="100" value="${esc(c.name)}"></label>
      <label class="field"><span>Sits under</span><select class="input" name="parent_id">${clientOptions(c.parent_id, { exclude, noneLabel: 'Nothing — top-level group' })}</select></label>
      <div class="grid2">
        <label class="field"><span>Colour</span><input class="input" type="color" name="color" value="${esc(c.color || colorOf(c.parent_id) || '#0F766E')}" style="padding:4px"></label>
        <label class="field"><span>Hourly rate (£)</span><input class="input" type="number" name="rate" min="0" step="0.01" inputmode="decimal" placeholder="Inherit" value="${c.rate ?? ''}"></label>
      </div>
      ${c.parent_id || m.preset?.parent_id ? `<label class="field"><span>Status (shows on Home)</span><select class="input" name="status">${[['active', 'Active'], ['paused', 'Paused'], ['idea', 'Ideas'], ['done', 'Done']].map(([v, l]) => `<option value="${v}"${(c.status || 'active') === v ? ' selected' : ''}>${l}</option>`).join('')}</select></label>` : ''}
      <label style="display:flex;align-items:center;gap:10px"><input type="checkbox" name="inherit_color"${m.id && !c.color ? ' checked' : !m.id && c.parent_id ? ' checked' : ''}> Use parent's colour</label>
      ${m.id ? `<label style="display:flex;align-items:center;gap:10px"><input type="checkbox" name="archived"${c.archived ? ' checked' : ''}> Archived (hidden from lists)</label>` : ''}`;
    foot = `${m.id ? '<button type="button" class="btn danger" data-act="delete-client">Delete</button>' : '<span></span>'}<div class="actions"><button type="button" class="btn" data-act="close">Cancel</button><button class="btn primary">Save</button></div>`;
  }
  if (m.kind === 'entry') {
    const e = m.id ? S.entries.find((x) => x.id === m.id) : null;
    const start = e ? new Date(e.start_ts) : new Date(nowTs() - 3600e3);
    const end = e?.end_ts ? new Date(e.end_ts) : e ? null : new Date();
    const taskId = e ? e.task_id : m.preset?.task_id || '';
    title = e ? 'Edit time' : 'Add time';
    const opts = S.tasks.slice().sort((a, b) => a.title.localeCompare(b.title)).map((t) => `<option value="${t.id}"${t.id === Number(taskId) ? ' selected' : ''}>${esc(t.title)} — ${esc(clientPath(t.client_id))}</option>`).join('');
    body = `<label class="field"><span>Task</span><select class="input" name="task_id" required ${e ? 'disabled' : ''}><option value="">Pick a task</option>${opts}</select></label>
      <label class="field"><span>Date</span><input class="input" type="date" name="date" required value="${isoDate(start)}"></label>
      <div class="grid2">
        <label class="field"><span>Start</span><input class="input" type="time" name="start" required value="${fmtTime(start)}"></label>
        <label class="field"><span>End</span><input class="input" type="time" name="end" ${end ? `required value="${fmtTime(end)}"` : 'placeholder="Running"'}></label>
      </div>
      <label class="field"><span>Note</span><input class="input" name="note" maxlength="500" value="${esc(e?.note || '')}"></label>`;
    foot = `${e ? '<button type="button" class="btn danger" data-act="delete-entry">Delete</button>' : '<span></span>'}<div class="actions"><button type="button" class="btn" data-act="close">Cancel</button><button class="btn primary">Save</button></div>`;
  }
  if (m.kind === 'win') {
    const w = m.id ? S.wins.find((x) => x.id === m.id) : { date: isoDate(new Date()), what: '', result: '', proof_url: '', proof_file: null, stakeholders: '', company_goal: '', feedback: '' };
    title = m.id ? 'Edit win' : 'New win';
    body = `<label class="field"><span>Date</span><input class="input" type="date" name="date" required value="${esc(w.date)}"></label>
      <label class="field"><span>What I did</span><textarea class="input" name="what" required maxlength="1000">${esc(w.what)}</textarea></label>
      <label class="field"><span>Result</span><textarea class="input" name="result" maxlength="1000">${esc(w.result || '')}</textarea></label>
      <label class="field"><span>Proof link</span><input class="input" type="url" name="proof_url" maxlength="500" placeholder="https://" value="${esc(w.proof_url || '')}"></label>
      <div class="field"><span>Proof file (screenshot or PDF, 10 MB max)</span>
        ${m.id && w.proof_file ? `<div class="file-row"><a href="/api/wins/${w.id}/file" target="_blank" rel="noopener">${esc(w.proof_name || 'File')}</a><button type="button" class="btn sm danger" data-act="remove-win-file" data-id="${w.id}">Remove</button></div>` : ''}
        <input class="input file-input" type="file" name="proof_file" accept="image/png,image/jpeg,image/gif,image/webp,application/pdf"></div>
      <details class="win-extra"${w.stakeholders || w.company_goal || w.feedback ? ' open' : ''}><summary class="muted">Optional: stakeholders, company goal, feedback</summary>
        <label class="field"><span>Stakeholders</span><input class="input" name="stakeholders" maxlength="500" value="${esc(w.stakeholders || '')}"></label>
        <label class="field"><span>Company goal</span><input class="input" name="company_goal" maxlength="500" value="${esc(w.company_goal || '')}"></label>
        <label class="field"><span>Feedback (word for word)</span><textarea class="input" name="feedback" maxlength="5000">${esc(w.feedback || '')}</textarea></label>
      </details>`;
    foot = `${m.id ? '<button type="button" class="btn danger" data-act="delete-win">Delete</button>' : '<span></span>'}<div class="actions"><button type="button" class="btn" data-act="close">Cancel</button><button class="btn primary">Save</button></div>`;
  }
  return `<div class="modal-wrap" data-act="backdrop"><form class="modal" role="dialog" aria-modal="true" aria-labelledby="modal-title" data-form="${m.kind}">
    <div class="modal-head"><h2 id="modal-title">${title}</h2><button type="button" class="icon-btn sm" data-act="close" aria-label="Close">${ICON.close}</button></div>
    ${body}<div class="modal-foot">${foot}</div></form></div>`;
}
function openModal(kind, id, preset) { S.modal = { kind, id: id ? Number(id) : null, preset }; render(); setTimeout(() => root.querySelector('.modal input:not([type=checkbox]), .modal select')?.focus(), 0); }
function closeModal() { S.modal = null; render(); }

// --- Account ---
function accountView() {
  const me = S.me || {};
  const pwForm = `<form class="acct-panel" data-form="password">
    <h2>Password</h2>
    <label class="field"><span>Current password</span><input class="input" type="password" name="current" autocomplete="current-password" required></label>
    <label class="field"><span>New password (8+ characters)</span><input class="input" type="password" name="next" autocomplete="new-password" minlength="8" required></label>
    <div class="modal-foot"><button class="btn primary">Change password</button></div></form>`;
  let tfa;
  if (me.totp_enabled) {
    tfa = `<form class="acct-panel" data-form="2fa-disable"><h2>Two-step login</h2><p class="muted">On. Enter your password to turn it off.</p>
      <label class="field"><span>Password</span><input class="input" type="password" name="password" autocomplete="current-password" required></label>
      <div class="modal-foot"><button class="btn danger">Turn off 2FA</button></div></form>`;
  } else if (S.twofaSetup) {
    tfa = `<form class="acct-panel" data-form="2fa-enable"><h2>Two-step login</h2>
      <p>In your authenticator app, add an account with this key:</p>
      <p class="num" style="word-break:break-all;font-weight:700">${esc(S.twofaSetup.secret)}</p>
      <label class="field"><span>6-digit code from the app</span><input class="input" name="code" inputmode="numeric" autocomplete="one-time-code" required></label>
      <div class="modal-foot"><button class="btn primary">Turn on 2FA</button></div></form>`;
  } else {
    tfa = `<div class="acct-panel"><h2>Two-step login</h2><p class="muted">Off. Add an authenticator app code to every login.</p>
      <div class="modal-foot"><button class="btn primary" data-act="2fa-setup">Set up 2FA</button></div></div>`;
  }
  const backupPanel = `<div class="acct-panel"><h2>Backup</h2>
    <p class="muted">Download everything as one zip: your clients, tasks, time, wins and win proof files.</p>
    <div class="modal-foot"><a class="btn primary" href="/api/backup.zip">Download backup (zip)</a></div>
    <form data-form="restore"><label class="field"><span>Restore from a backup zip</span><input class="input" type="file" name="file" accept=".zip,application/zip" required></label>
    <p class="muted">Restoring replaces all of your current data.</p>
    <div class="modal-foot"><button class="btn danger">Restore backup</button></div></form></div>`;
  const users = S.users || [];
  const adminPanel = me.is_admin ? `<div class="acct-panel"><h2>Users</h2>
    <ul class="user-list">${users.map((u) => `<li class="row-item">
      <span class="grow">${esc(u.username)}${u.is_admin ? ' <span class="muted">(admin)</span>' : ''}${u.totp_enabled ? ' <span class="muted">· 2FA on</span>' : ''}</span>
      ${u.id === me.id ? '' : `<form class="inline-form" data-form="reset-user" data-id="${u.id}"><input class="input" type="password" name="password" placeholder="New password" minlength="8" required><button class="btn sm">Reset</button></form>
      <button class="btn sm danger" data-act="delete-user" data-id="${u.id}">Delete</button>`}</li>`).join('')}</ul>
    <form class="inline-form" data-form="new-user"><input class="input" name="username" placeholder="Username" required pattern="[A-Za-z0-9_.\\-]{2,40}"><input class="input" type="password" name="password" placeholder="Password (8+)" minlength="8" required><button class="btn primary">Add user</button></form>
  </div>` : '';
  return `<div class="page-head"><div><h1>Account</h1><div class="sub">Signed in as ${esc(me.username || '')}</div></div></div>
    <div class="acct-grid">${pwForm}${tfa}${backupPanel}</div>${recoveryPanel()}${tokenPanel()}${adminPanel}`;
}
function recoveryPanel() {
  ensureRecoveryCodes();
  const once = S.newRecoveryCodes ? `<div class="token-once" role="status">
      <p><strong>Copy these recovery codes now.</strong> They will not be shown again. Each code resets your password once.</p>
      <ul class="recovery-codes">${S.newRecoveryCodes.map((c) => `<li>${esc(c)}</li>`).join('')}</ul>
      <div class="token-once-row">
        <button type="button" class="btn primary" data-act="copy-recovery">Copy codes</button>
        <button type="button" class="btn" data-act="dismiss-recovery">Done</button>
      </div>
    </div>` : '';
  let count;
  if (S.recoveryError) {
    count = `<div class="empty">${esc(S.recoveryError)} <button type="button" class="btn sm" data-act="retry-recovery">Try again</button></div>`;
  } else if (S.recoveryRemaining == null) {
    count = `<div class="muted">Loading recovery codes…</div>`;
  } else {
    const n = S.recoveryRemaining;
    count = `<p class="recovery-count"><strong>${n}</strong> unused recovery ${n === 1 ? 'code' : 'codes'} left.</p>`;
  }
  return `<div class="acct-panel recovery-panel"><h2>Recovery codes</h2>
    <p class="muted">If you forget your password, use one unused code on the login screen. Codes are stored hashed, work once, and do not replace your authenticator if two-step login is on.</p>
    ${once}
    ${count}
    <form data-form="recovery-codes">
      <label class="field"><span>Current password</span><input class="input" type="password" name="password" autocomplete="current-password" required></label>
      <div class="modal-foot"><button class="btn primary">${S.recoveryRemaining ? 'Replace recovery codes' : 'Generate recovery codes'}</button></div>
    </form>
  </div>`;
}
let pendingRecovery = false;
function ensureRecoveryCodes() {
  if (S.recoveryRemaining != null || S.recoveryError || pendingRecovery) return;
  pendingRecovery = true;
  call('GET', '/api/me/recovery-codes').then((r) => {
    S.recoveryRemaining = r.remaining; S.recoveryError = null;
    if (currentView() === 'account') render();
  }).catch((e) => {
    S.recoveryError = e.message || 'Could not load recovery codes';
    if (currentView() === 'account') render();
    toastErr(e);
  }).finally(() => { pendingRecovery = false; });
}
async function copyNewRecoveryCodes() {
  const codes = S.newRecoveryCodes;
  if (!codes?.length) return;
  const text = codes.join('\n');
  try {
    if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(text);
    else throw new Error('clipboard unavailable');
    toast('Recovery codes copied');
  } catch {
    toast('Copy the recovery codes and store them somewhere safe');
  }
}
function tokenPanel() {
  ensureTokens();
  const once = S.newToken ? `<div class="token-once" role="status">
      <p><strong>Copy this token now.</strong> It will not be shown again.</p>
      <div class="token-once-row">
        <input class="input token-value" readonly spellcheck="false" autocomplete="off" value="${esc(S.newToken.token)}" aria-label="New API token" data-focus-key="new-token">
        <button type="button" class="btn primary" data-act="copy-token">Copy</button>
        <button type="button" class="btn" data-act="dismiss-token">Done</button>
      </div>
    </div>` : '';
  let list;
  if (S.tokensError) {
    list = `<div class="empty">${esc(S.tokensError)} <button type="button" class="btn sm" data-act="retry-tokens">Try again</button></div>`;
  } else if (S.tokens == null) {
    list = `<div class="muted">Loading tokens…</div>`;
  } else if (!S.tokens.length) {
    list = `<div class="empty">No tokens yet. Create one to connect Flight Deck or another app.</div>`;
  } else {
    list = `<ul class="token-list">${S.tokens.map((t) => `<li class="token-row">
        <div class="grow"><strong>${esc(t.label)}</strong>
          <div class="token-meta">Created ${esc(fmtWhen(t.created_at))} · Last used ${esc(fmtWhen(t.last_used_at))}</div></div>
        <button type="button" class="btn sm danger" data-act="revoke-token" data-id="${t.id}">Revoke</button>
      </li>`).join('')}</ul>`;
  }
  return `<div class="acct-panel token-panel"><h2>API tokens</h2>
    <p class="muted">Create a personal token so another app, such as Flight Deck, can use Worklog without your password or 2FA code. Treat a token like a password.</p>
    ${once}
    <form class="inline-form" data-form="new-token">
      <input class="input" name="label" maxlength="60" placeholder="Flight Deck" aria-label="Token label" data-focus-key="token-label">
      <button class="btn primary">Create token</button>
    </form>
    ${list}
  </div>`;
}
let pendingTokens = false;
function ensureTokens() {
  if (S.tokens != null || S.tokensError || pendingTokens) return;
  pendingTokens = true;
  call('GET', '/api/me/tokens').then((tokens) => {
    const draft = root.querySelector('[data-focus-key="token-label"]')?.value;
    S.tokens = tokens; S.tokensError = null;
    if (currentView() === 'account') {
      render();
      const input = root.querySelector('[data-focus-key="token-label"]');
      if (input && draft) input.value = draft;
    }
  }).catch((e) => {
    S.tokensError = e.message || 'Could not load tokens';
    if (currentView() === 'account') render();
    toastErr(e);
  }).finally(() => { pendingTokens = false; });
}
async function copyNewToken() {
  const value = S.newToken?.token;
  if (!value) return;
  const input = root.querySelector('.token-value');
  try {
    if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(value);
    else throw new Error('clipboard unavailable');
    toast('Token copied');
  } catch {
    if (input) { input.focus(); input.select(); input.setSelectionRange(0, value.length); }
    try {
      if (document.execCommand('copy')) { toast('Token copied'); return; }
    } catch {}
    toast('Select the token and copy it');
  }
}

// --- Login ---
function loginView() {
  if (S.pending2fa) return `<div class="login"><form data-form="login2fa">
    <div class="brand"><span class="brand-mark">${ICON.logo}</span>Worklog</div>
    <p class="muted">Enter the 6-digit code from your authenticator app.</p>
    <label class="field"><span>Code</span><input class="input" name="code" inputmode="numeric" autocomplete="one-time-code" required></label>
    <div class="error" role="alert"></div>
    <button class="btn primary">Check code</button></form></div>`;
  if (S.forgotPassword) return `<div class="login"><form data-form="password-reset">
    <div class="brand"><span class="brand-mark">${ICON.logo}</span>Worklog</div>
    <p class="muted">Enter your username, one unused recovery code, and a new password. If two-step login is on, you will still need your authenticator app after the reset.</p>
    <label class="field"><span>Username</span><input class="input" name="username" autocomplete="username" required></label>
    <label class="field"><span>Recovery code</span><input class="input" name="code" autocomplete="one-time-code" spellcheck="false" required></label>
    <label class="field"><span>New password (8+ characters)</span><input class="input" type="password" name="password" autocomplete="new-password" minlength="8" required></label>
    <label class="field"><span>Confirm new password</span><input class="input" type="password" name="confirm" autocomplete="new-password" minlength="8" required></label>
    <div class="error" role="alert"></div>
    <button class="btn primary">Reset password</button>
    <button type="button" class="text-link" data-act="show-login">Back to log in</button></form></div>`;
  return `<div class="login"><form data-form="login">
    <div class="brand"><span class="brand-mark">${ICON.logo}</span>Worklog</div>
    <label class="field"><span>Username</span><input class="input" name="username" autocomplete="username" required></label>
    <label class="field"><span>Password</span><input class="input" type="password" name="password" autocomplete="current-password" required></label>
    <div class="error" role="alert"></div>
    <button class="btn primary">Log in</button>
    <button type="button" class="text-link" data-act="forgot-password">Forgot password?</button></form></div>`;
}

// ---------- Events ----------
root.addEventListener('click', async (ev) => {
  const el = ev.target.closest('[data-act]');
  if (!el) return;
  const a = el.dataset.act;
  if (a === 'backdrop' && ev.target !== el) return;
  if (['start', 'stop'].includes(a) || el.tagName === 'BUTTON' || el.tagName === 'A') ev.stopPropagation();
  switch (a) {
    case 'theme': return toggleTheme();
    case 'menu': S.menu = !S.menu; return render();
    case 'close-menu': S.menu = false; return render();
    case 'home-day': S.homeDay = el.dataset.day; return render();
    case 'news-topic': S.newsTopic = el.dataset.topic; return render();
    case 'toggle-feed-form': S.feedFormOpen = !S.feedFormOpen; return render();
    case 'add-suggested': { const s = SUGGESTED_SOURCES[Number(el.dataset.index)]; return feedChange(call('POST', '/api/feeds', { name: s.name, url: s.url, topic: s.topic })).then(() => toast(s.name + ' added')); }
    case 'delete-feed': if (confirm('Remove this source?')) return feedChange(call('DELETE', `/api/feeds/${el.dataset.id}`)); return;
    case 'start': ev.preventDefault(); return act(call('POST', `/api/tasks/${el.dataset.id}/start`), 'Timer started');
    case 'stop': ev.preventDefault(); return act(call('POST', '/api/timer/stop'), 'Timer stopped');
    case 'new-task': return openModal('task');
    case 'new-win': return openModal('win');
    case 'edit-win': return openModal('win', el.dataset.id);
    case 'remove-win-file': return act(call('DELETE', `/api/wins/${el.dataset.id}/file`), 'File removed');
    case 'delete-win': if (confirm('Delete this win and its file?')) { const id = S.modal.id; S.modal = null; return act(call('DELETE', `/api/wins/${id}`), 'Win deleted'); } return;
    case 'open-task': return openModal('task', el.dataset.task);
    case 'new-client': return openModal('client', null, { parent_id: el.dataset.parent ? Number(el.dataset.parent) : null });
    case 'edit-client': return openModal('client', el.dataset.id);
    case 'new-entry': return openModal('entry', null, { task_id: el.dataset.task });
    case 'edit-entry': return openModal('entry', el.dataset.id);
    case 'close': case 'backdrop': return closeModal();
    case 'filter': S.filter = S.filter === el.dataset.id ? '' : el.dataset.id; if (currentView() !== 'board') location.hash = '#/board'; return render();
    case 'range': S.statsRange = el.dataset.range; S.statsOffset = 0; return render();
    case 'stats-prev': S.statsOffset--; return render();
    case 'stats-next': S.statsOffset = Math.min(0, S.statsOffset + 1); return render();
    case 'sheet-prev': S.sheetOffset--; return render();
    case 'sheet-next': S.sheetOffset = Math.min(0, S.sheetOffset + 1); return render();
    case 'export': return exportCsv();
    case 'logout': await call('POST', '/api/logout').catch(() => {}); Object.assign(S, { authed: false, pending2fa: false, twofaSetup: null, me: null, users: null, tokens: null, tokensError: null, newToken: null, recoveryRemaining: null, recoveryError: null, newRecoveryCodes: null, forgotPassword: false }); return render();
    case 'forgot-password': S.forgotPassword = true; return render();
    case 'show-login': S.forgotPassword = false; return render();
    case 'copy-recovery': return copyNewRecoveryCodes();
    case 'dismiss-recovery': S.newRecoveryCodes = null; return render();
    case 'retry-recovery': S.recoveryRemaining = null; S.recoveryError = null; return render();
    case '2fa-setup': return act(call('POST', '/api/me/2fa/setup').then((r) => { S.twofaSetup = r; }));
    case 'copy-token': return copyNewToken();
    case 'dismiss-token': S.newToken = null; return render();
    case 'retry-tokens': S.tokens = null; S.tokensError = null; return render();
    case 'revoke-token': {
      const tok = (S.tokens || []).find((t) => t.id === Number(el.dataset.id));
      if (!confirm(`Revoke the token “${tok?.label || 'this token'}”? Apps using it will stop working.`)) return;
      try {
        await call('DELETE', `/api/me/tokens/${el.dataset.id}`);
        if (S.newToken && S.newToken.id === Number(el.dataset.id)) S.newToken = null;
        S.tokens = await call('GET', '/api/me/tokens');
        render();
        return toast('Token revoked');
      } catch (e) { return toastErr(e); }
    }
    case 'delete-user': if (confirm('Delete this user and all their clients, tasks and time?')) return act(call('DELETE', `/api/users/${el.dataset.id}`), 'User deleted'); return;
    case 'delete-task': if (confirm('Delete this task and all its logged time?')) { const id = S.modal.id; S.modal = null; return act(call('DELETE', `/api/tasks/${id}`), 'Task deleted'); } return;
    case 'delete-client': if (confirm('Delete this client and its sub-clients? Their tasks stay, with no client.')) { const id = S.modal.id; S.modal = null; if (S.filter === String(id)) S.filter = ''; return act(call('DELETE', `/api/clients/${id}`), 'Client deleted'); } return;
    case 'delete-entry': if (confirm('Delete this time entry?')) { const id = S.modal.id; S.modal = null; return act(call('DELETE', `/api/entries/${id}`), 'Entry deleted'); } return;
  }
});
root.addEventListener('keydown', (ev) => {
  if (ev.key === 'Escape' && S.modal) closeModal();
  if ((ev.key === 'Enter' || ev.key === ' ') && ev.target.matches('.card[data-act="open-task"]')) { ev.preventDefault(); openModal('task', ev.target.dataset.task); }
});
root.addEventListener('change', (ev) => {
  if (ev.target.dataset.act === 'filter-select') { S.filter = ev.target.value; render(); }
  if (ev.target.dataset.act === 'toggle-feed') feedChange(call('PATCH', `/api/feeds/${ev.target.dataset.id}`, { enabled: ev.target.checked }));
});
root.addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const form = ev.target, kind = form.dataset.form, f = Object.fromEntries(new FormData(form));
  try {
    if (kind === 'feed') return feedChange(call('POST', '/api/feeds', { name: f.name, url: f.url, topic: f.topic }).then(() => { form.reset(); toast('Source added'); }));
    if (kind === 'login') {
      let r;
      try { r = await call('POST', '/api/login', { username: f.username, password: f.password }); } catch (e) { form.querySelector('.error').textContent = e.message; return; }
      if (r.totp) { S.pending2fa = true; return render(); }
      S.authed = true; await refresh(); return;
    }
    if (kind === 'login2fa') {
      try { await call('POST', '/api/login/2fa', { code: f.code }); } catch (e) { form.querySelector('.error').textContent = e.message; return; }
      S.pending2fa = false; S.authed = true; await refresh(); return;
    }
    if (kind === 'password-reset') {
      if (f.password !== f.confirm) { form.querySelector('.error').textContent = 'New passwords do not match'; return; }
      try {
        const r = await call('POST', '/api/password-reset', { username: f.username, code: f.code, password: f.password });
        S.forgotPassword = false;
        render();
        toast(r.totp_enabled ? 'Password reset. Log in with the new password and your authenticator code.' : 'Password reset. Log in with your new password.');
      } catch (e) { form.querySelector('.error').textContent = e.message; }
      return;
    }
    if (kind === 'restore') {
      const file = form.querySelector('input[type=file]')?.files?.[0];
      if (!file) return toast('Choose a backup zip first');
      if (!confirm('Restore this backup? It replaces all of your current data.')) return;
      try {
        const res = await fetch('/api/restore', { method: 'POST', headers: { 'Content-Type': 'application/zip' }, body: file, credentials: 'same-origin' });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || 'Could not restore that backup');
        form.reset();
        await refresh(0);
        return toast(`Restored ${data.clients} clients, ${data.tasks} tasks, ${data.wins} wins`);
      } catch (e) { return toastErr(e); }
    }
    if (kind === 'password') { form.reset(); return act(call('POST', '/api/me/password', { current: f.current, next: f.next }), 'Password changed'); }
    if (kind === 'recovery-codes') {
      if (S.recoveryRemaining && !confirm('Replace your recovery codes? Unused old codes will stop working.')) return;
      const made = await call('POST', '/api/me/recovery-codes', { password: f.password });
      S.newRecoveryCodes = made.codes;
      S.recoveryRemaining = made.remaining;
      S.recoveryError = null;
      form.reset();
      render();
      return;
    }
    if (kind === 'new-token') {
      const made = await call('POST', '/api/me/tokens', { label: f.label });
      S.newToken = { id: made.id, label: made.label, token: made.token };
      try {
        S.tokens = await call('GET', '/api/me/tokens');
        S.tokensError = null;
      } catch (e) { S.tokensError = e.message || 'Could not load tokens'; }
      form.reset();
      render();
      root.querySelector('.token-value')?.focus();
      return;
    }
    if (kind === '2fa-enable') return act(call('POST', '/api/me/2fa/enable', { code: f.code }).then(() => { S.twofaSetup = null; }), 'Two-step login is on');
    if (kind === '2fa-disable') return act(call('POST', '/api/me/2fa/disable', { password: f.password }), 'Two-step login is off');
    if (kind === 'new-user') { form.reset(); return act(call('POST', '/api/users', { username: f.username, password: f.password }), 'User added'); }
    if (kind === 'reset-user') { form.reset(); return act(call('POST', `/api/users/${form.dataset.id}/reset`, { password: f.password }), 'Password reset'); }
    if (kind === 'win') {
      const file = form.querySelector('input[type=file]')?.files?.[0];
      if (file && file.size > 10 * 1024 * 1024) return toast('That file is over 10 MB');
      const body = { date: f.date, what: f.what, result: f.result, proof_url: f.proof_url, stakeholders: f.stakeholders, company_goal: f.company_goal, feedback: f.feedback };
      const id = S.modal.id; S.modal = null;
      try {
        const saved = id ? await call('PATCH', `/api/wins/${id}`, body) : await call('POST', '/api/wins', body);
        if (file) await uploadWinFile(id || saved.id, file);
        await refresh();
        return toast(id ? 'Win saved' : 'Win added');
      } catch (e) { await refresh().catch(() => {}); return toastErr(e); }
    }
    if (kind === 'task') {
      const body = { title: f.title, client_id: f.client_id || null, status: f.status, due_date: f.due_date || null, notes: f.notes };
      const id = S.modal.id; S.modal = null;
      return act(id ? call('PATCH', `/api/tasks/${id}`, body) : call('POST', '/api/tasks', body), id ? 'Task saved' : 'Task added');
    }
    if (kind === 'client') {
      const body = { name: f.name, parent_id: f.parent_id || null, color: f.inherit_color ? null : f.color, rate: f.rate, archived: !!f.archived, ...(f.status ? { status: f.status } : {}) };
      const id = S.modal.id; S.modal = null;
      return act(id ? call('PATCH', `/api/clients/${id}`, body) : call('POST', '/api/clients', body), 'Client saved');
    }
    if (kind === 'entry') {
      const toTs = (time) => new Date(`${f.date}T${time}`).getTime();
      const start = toTs(f.start);
      let end = f.end ? toTs(f.end) : null;
      if (end != null && end <= start) end += 864e5; // crossed midnight
      const id = S.modal.id;
      if (id) { S.modal = null; return act(call('PATCH', `/api/entries/${id}`, { start_ts: start, end_ts: end, note: f.note }), 'Time saved'); }
      if (!f.task_id) return toast('Pick a task');
      if (end == null) return toast('Add an end time');
      S.modal = null; return act(call('POST', '/api/entries', { task_id: Number(f.task_id), start_ts: start, end_ts: end, note: f.note }), 'Time added');
    }
  } catch (e) { toastErr(e); }
});

// Drag and drop on the board (desktop)
let dragId = null;
root.addEventListener('dragstart', (ev) => { const c = ev.target.closest?.('.card'); if (!c) return; dragId = Number(c.dataset.task); c.classList.add('dragging'); ev.dataTransfer.effectAllowed = 'move'; ev.dataTransfer.setData('text/plain', String(dragId)); });
root.addEventListener('dragend', () => { dragId = null; root.querySelectorAll('.dragging, .drop').forEach((n) => n.classList.remove('dragging', 'drop')); });
root.addEventListener('dragover', (ev) => { const col = ev.target.closest?.('.column'); if (!col || dragId == null) return; ev.preventDefault(); root.querySelectorAll('.column.drop').forEach((n) => n !== col && n.classList.remove('drop')); col.classList.add('drop'); });
root.addEventListener('drop', (ev) => {
  const col = ev.target.closest?.('.column'); if (!col || dragId == null) return;
  ev.preventDefault();
  const status = col.dataset.col;
  const cards = [...col.querySelectorAll('.card')].filter((c) => Number(c.dataset.task) !== dragId);
  const after = cards.find((c) => ev.clientY < c.getBoundingClientRect().top + c.offsetHeight / 2);
  const pos = (el) => taskById(el.dataset.task)?.position ?? 0;
  let position;
  if (!cards.length) position = 1;
  else if (!after) position = pos(cards[cards.length - 1]) + 1;
  else { const i = cards.indexOf(after); position = i === 0 ? pos(after) - 1 : (pos(cards[i - 1]) + pos(after)) / 2; }
  const id = dragId; dragId = null;
  act(call('PATCH', `/api/tasks/${id}`, { status, position }));
});

// ---------- Live clock ----------
function updateTitle() {
  if (S.running) { const t = taskById(S.running.task_id); document.title = `${fmtClock(runningSeconds())} · ${t?.title || 'Worklog'}`; }
  else document.title = 'Worklog';
}
setInterval(() => {
  if (!S.running) return;
  root.querySelectorAll('[data-clock="running"]').forEach((n) => { n.textContent = fmtClock(runningSeconds()); });
  root.querySelectorAll('[data-clock="task"]').forEach((n) => { const t = taskById(n.closest('[data-task]')?.dataset.task); if (t) n.textContent = `${fmtDur(liveTaskSeconds(t))} · running`; });
  updateTitle();
}, 1000);

// Keep phone and laptop in sync.
setInterval(() => { if (S.authed && !S.modal && currentView() !== 'account' && document.visibilityState === 'visible') refresh().catch(() => {}); }, 30000);
document.addEventListener('visibilitychange', () => { if (S.authed && !S.modal && currentView() !== 'account' && document.visibilityState === 'visible') refresh().catch(() => {}); });
matchMedia('(max-width: 900px)').addEventListener('change', () => render());

// ---------- Boot ----------
(async function boot() {
  try {
    const s = await call('GET', '/api/session');
    S.authed = s.authed;
    if (S.authed) await refresh(); else render();
  } catch { render(); }
})();
