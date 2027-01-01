// Mister Download Manager's remote control page. Served by MDM itself; no other site is
// reached. Every text shown goes through T() (the app's translations, /api/texts); a text the
// catalog does not have is shown in English, as written here.
'use strict';

const $ = (id) => document.getElementById(id);
// Set a text only when it is different: writing the same text again would clear what the person
// has selected in the page.
function setText(el, text) { if (el.textContent !== text) el.textContent = text; }
let TX = {};
let LANG = 'en';
let token = null;
let filter = 'all';
let data = null;
let timer = null;
let failures = 0;
let chosenFile = null;
let authSet = true;
let limitTarget = null;
const rows = new Map();
let sched = new Map();
// A download added for later waits for a time far away, until it is started or given a time.
const LATER = 4102444800;
let pickAt = 0;
const picked = new Set();
let ticker = null;
let refreshing = false;
const TITLE = 'Mister Download Manager';

// The tab's title is the live speed while something downloads, the name when nothing does.
function setTitle(speedText) { document.title = speedText || TITLE; }

try { token = localStorage.getItem('mdm-token'); } catch (e) { token = null; }

function T(s) { return TX[s] || s; }
function F(s, args) { return T(s).replace(/\{(\w+)\}/g, (m, k) => (k in args ? String(args[k]) : m)); }
function unit(tpl, n) { return (TX['unit:' + tpl] || tpl).replace('{n}', n); }
function num(n, digits) {
  try {
    return new Intl.NumberFormat(LANG, { maximumFractionDigits: digits, minimumFractionDigits: digits, numberingSystem: 'latn' }).format(n);
  } catch (e) { return n.toFixed(digits); }
}
// A time on the phone's clock: "Tue, 25 Nov, 02:00".
function timeText(epoch) {
  try {
    return new Date(epoch * 1000).toLocaleString(LANG, { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  } catch (e) { return new Date(epoch * 1000).toLocaleString(); }
}
// The value of a datetime-local box (the phone's own time) for a moment.
// Suggested for a start: an hour from now, on a five-minute mark.
function soonTime() {
  const t = new Date(Date.now() + 3600 * 1000);
  t.setMinutes(Math.ceil(t.getMinutes() / 5) * 5, 0, 0);
  return t;
}
function localInput(date) {
  const p = (n) => String(n).padStart(2, '0');
  return date.getFullYear() + '-' + p(date.getMonth() + 1) + '-' + p(date.getDate()) + 'T' + p(date.getHours()) + ':' + p(date.getMinutes());
}
function size(n) {
  if (n == null) return '?';
  if (n < 1048576) return unit('{n} KB', num(n / 1024, n < 10240 ? 1 : 0));
  if (n < 1073741824) return unit('{n} MB', num(n / 1048576, 1));
  return unit('{n} GB', num(n / 1073741824, 2));
}
function speed(n) {
  if (n < 1048576) return unit('{n} KB/sec', num(n / 1024, 1));
  return unit('{n} MB/sec', num(n / 1048576, 1));
}
function limitLabel(kb) {
  if (!kb) return T('No limit');
  if (kb < 1024) return unit('{n} KB/sec', num(kb, 0));
  return unit('{n} MB/sec', num(kb / 1024, kb % 1024 ? 1 : 0));
}
// Time left: 22h 15m, 3m 20s, 45s.
function duration(s) {
  s = Math.max(0, Math.round(s));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d) return d + 'd ' + h + 'h';
  if (h) return h + 'h ' + m + 'm';
  if (m) return m + 'm ' + (s % 60) + 's';
  return s + 's';
}

async function loadTexts() {
  const langs = (navigator.languages && navigator.languages.length ? navigator.languages : [navigator.language || 'en']).join(',');
  try {
    const r = await fetch('api/texts?lang=' + encodeURIComponent(langs), { cache: 'no-store' });
    const j = await r.json();
    TX = j.texts || {};
    LANG = j.lang || 'en';
    document.documentElement.lang = LANG;
    document.documentElement.dir = j.rtl ? 'rtl' : 'ltr';
  } catch (e) { /* English, as written */ }
  for (const el of document.querySelectorAll('[data-t]')) el.textContent = T(el.dataset.t);
  for (const el of document.querySelectorAll('[data-ta]')) { el.setAttribute('aria-label', T(el.dataset.ta)); el.title = T(el.dataset.ta); }
  for (const el of document.querySelectorAll('[data-tp]')) el.placeholder = T(el.dataset.tp);
}

class ApiError extends Error {
  constructor(code, body) { super(code); this.code = code; this.body = body; }
}

async function api(path, opts) {
  opts = opts || {};
  const headers = Object.assign({}, opts.headers || {});
  if (token) headers.Authorization = 'Bearer ' + token;
  let body = opts.body;
  if (opts.json !== undefined) { headers['Content-Type'] = 'application/json'; body = JSON.stringify(opts.json); }
  const r = await fetch('api/' + path, { method: body !== undefined || opts.post ? 'POST' : 'GET', headers, body, cache: 'no-store', credentials: 'omit' });
  let j = null;
  try { j = await r.json(); } catch (e) { j = null; }
  if (r.status === 401) { signedOut(); throw new ApiError('not-paired', j); }
  if (!r.ok || (j && j.error)) throw new ApiError((j && j.code) || String(r.status), j);
  return j;
}

let toastTimer = null;
function toast(text, bad) {
  const t = $('toast');
  t.textContent = text;
  t.classList.toggle('bad', !!bad);
  t.hidden = false;
  // In the top layer, so it shows above an open sheet too (where the browser has popovers).
  try { if (t.showPopover && !t.matches(':popover-open')) t.showPopover(); } catch (e) { /* plain */ }
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    t.hidden = true;
    try { if (t.hidePopover && t.matches(':popover-open')) t.hidePopover(); } catch (e) { /* plain */ }
  }, bad ? 6000 : 3000);
}

// ---- the password ------------------------------------------------------------------------

function guessName() {
  const ua = navigator.userAgent;
  for (const [re, name] of [[/iPhone/, 'iPhone'], [/iPad/, 'iPad'], [/Android/, 'Android'], [/Windows/, 'Windows'], [/Mac OS X|Macintosh/, 'Mac'], [/CrOS/, 'ChromeOS'], [/Linux/, 'Linux']]) {
    if (re.test(ua)) return name;
  }
  return '';
}

// The first visit asks for a new password; every later device asks for it.
async function showAuth() {
  stopPolling();
  $('main').hidden = true;
  $('menu').hidden = true;
  $('add-open').hidden = true;
  $('summary').textContent = '';
  setTitle(null);
  $('auth-error').textContent = '';
  $('pair').hidden = false;
  try {
    authSet = !!(await api('auth')).set;
  } catch (e) {
    authSet = true;
    $('auth-error').textContent = T('MDM does not answer. Check that it is running and on the same network.');
  }
  $('auth-title').textContent = authSet ? T('Sign in') : T('Create a password');
  $('auth-text').textContent = authSet
    ? T('Enter the password of this Mister Download Manager.')
    : T('Choose a password. Every device that opens this page will ask for it.');
  $('confirm-row').hidden = authSet;
  $('password').autocomplete = authSet ? 'current-password' : 'new-password';
  $('auth-submit').textContent = authSet ? T('Sign in') : T('Save password');
  if (!$('name').value) $('name').value = guessName();
  $('password').focus();
}

function signedOut() {
  token = null;
  try { localStorage.removeItem('mdm-token'); } catch (e) { /* nothing kept */ }
  showAuth();
}

$('auth-form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const err = $('auth-error');
  err.textContent = '';
  const password = $('password').value;
  if (!authSet) {
    if (password.length < 4) { err.textContent = T('The password needs at least 4 characters.'); return; }
    if (password !== $('password2').value) { err.textContent = T('The two passwords are not the same.'); return; }
  }
  const button = $('auth-submit');
  button.disabled = true;
  const firstTime = !authSet;
  try {
    const j = await api(authSet ? 'login' : 'setup', { json: { password, name: $('name').value } });
    token = j.token;
    try { localStorage.setItem('mdm-token', token); } catch (e) { /* this visit only */ }
    $('password').value = '';
    $('password2').value = '';
    showMain();
    // The first visit also chooses where downloads go.
    if (firstTime) openFolder(true);
  } catch (e) {
    if (e.code === 'wrong-password' && e.body && e.body.left > 0) err.textContent = F('Wrong password. Tries left: {n}', { n: e.body.left });
    else if (e.code === 'wrong-password' || e.code === 'too-soon') err.textContent = T('Too many wrong tries. Wait a minute, then try again.');
    else if (e.code === 'password-set') { showAuth(); err.textContent = T('A password was set meanwhile. Sign in with it.'); }
    else if (e.code === 'password-short') err.textContent = T('The password needs at least 4 characters.');
    else err.textContent = T('MDM does not answer. Check that it is running and on the same network.');
  } finally {
    button.disabled = false;
  }
});

// ---- the list ----------------------------------------------------------------------------

function showMain() {
  $('pair').hidden = true;
  $('main').hidden = false;
  $('menu').hidden = false;
  $('add-open').hidden = false;
  refresh();
}

function stopPolling() { clearTimeout(timer); timer = null; }

function schedule() {
  stopPolling();
  if (!token) return;
  // Hidden: the worker's ticks do it (a hidden page's own timers are slowed down).
  if (document.visibilityState !== 'visible' && ticker) return;
  timer = setTimeout(refresh, failures ? Math.min(10000, 1500 * (failures + 1)) : 1500);
}

async function refresh() {
  if (!token || refreshing) return;
  refreshing = true;
  try {
    data = await api('list');
    failures = 0;
    $('offline').hidden = true;
    render();
  } catch (e) {
    if (e.code === 'not-paired') return;
    failures++;
    $('offline').textContent = T('MDM does not answer. Trying again...');
    $('offline').hidden = false;
  } finally {
    refreshing = false;
  }
  schedule();
}

const STATUS = { Queued: 'Queued', Downloading: 'Downloading', Stopped: 'Stopped', Complete: 'Complete', Error: 'Error' };

function fillSelect(sel, options) {
  const key = JSON.stringify(options);
  if (sel.dataset.key === key) return;
  const was = sel.value;
  sel.textContent = '';
  for (const [value, label] of options) {
    const o = document.createElement('option');
    o.value = value;
    o.textContent = label;
    sel.append(o);
  }
  sel.dataset.key = key;
  if (options.some(([v]) => v === was)) sel.value = was;
}

function render() {
  const d = data;
  const running = d.downloads.filter((x) => x.status === 'Downloading').length;
  const parts = [];
  if (running) parts.push(speed(d.speed));
  if (d.free != null) parts.push(F('{size} free', { size: size(d.free) }));
  setText($('summary'), parts.join(' · '));
  setTitle(running && d.speed > 0 ? '\u2193 ' + speed(d.speed) : null);
  sched = new Map((d.scheduled || []).map(([id, at]) => [id, at]));
  $('drive-banner').hidden = !(d.need_drive && d.drive_ok === false);
  const lim = d.limit_kb || 0;
  setText($('limit-label'), limitLabel(lim));
  $('limit-btn').classList.toggle('on', lim > 0);

  fillSelect($('category'), [['', T('Automatic (by file type)')]].concat(d.categories.map((c) => [c.key, T(c.name)])));

  // One button starts and stops everything; the downloads run one after another.
  const main = d.queues[0];
  const anyRunning = (main && main.running) || running > 0;
  $('all-btn').hidden = !d.downloads.some((x) => x.status !== 'Complete');
  $('all-btn').classList.toggle('running', anyRunning);
  $('all-play').toggleAttribute('hidden', anyRunning);
  $('all-stop').toggleAttribute('hidden', !anyRunning);
  setText($('all-label'), anyRunning ? T('Stop all') : T('Start all'));

  const shown = d.downloads.filter((x) => filter === 'all' || (filter === 'done') === (x.status === 'Complete'));
  const list = $('list');
  const keep = new Set();
  // Text selected in the list is left alone: rewriting the rows would clear it.
  const sel = window.getSelection && window.getSelection();
  const holding = !!(sel && !sel.isCollapsed && sel.toString() && sel.anchorNode && list.contains(sel.anchorNode));
  let place = 0;
  for (const x of shown) {
    keep.add(x.id);
    let li = rows.get(x.id);
    const isNew = !li;
    if (!li) {
      li = $('item').content.firstElementChild.cloneNode(true);
      li.querySelector('.toggle').addEventListener('click', () => toggle(li.dataset.id));
      li.querySelector('.remove').addEventListener('click', () => askRemove(li.dataset.id));
      li.querySelector('.limit').addEventListener('click', () => openLimit(li.dataset.id));
      li.querySelector('.sched-btn').addEventListener('click', () => openItemSchedule(li.dataset.id));
      li.querySelector('.item-info').addEventListener('click', (ev) => { ev.stopPropagation(); openInfo(li.dataset.id); });
      li.querySelector('.newlink').addEventListener('click', () => openRelink(li.dataset.id));
      const box = li.querySelector('.pick');
      box.addEventListener('change', () => {
        const id = Number(li.dataset.id);
        if (box.checked) picked.add(id); else picked.delete(id);
        updatePickBar();
      });
      li.addEventListener('click', (ev) => {
        if (!pickAt || ev.target.closest('button') || ev.target === box || box.hidden) return;
        box.checked = !box.checked;
        box.dispatchEvent(new Event('change'));
      });
      rows.set(x.id, li);
    }
    li.dataset.id = x.id;
    if (isNew || !holding) fillRow(li, x);
    // Moving a row that is in its place would clear a selection too.
    if (list.children[place] !== li) list.insertBefore(li, list.children[place] || null);
    place++;
  }
  for (const [id, li] of rows) if (!keep.has(id)) { li.remove(); rows.delete(id); }
  $('empty').hidden = shown.length > 0;
}

function fillRow(li, x) {
  const name = li.querySelector('.name');
  setText(name, x.file);
  name.title = x.file;
  const state = li.querySelector('.state');
  // A download that waits for its time says so.
  const waits = sched.has(x.id) && x.status !== 'Downloading' && x.status !== 'Complete';
  const later = waits && sched.get(x.id) >= LATER;
  // A finished download whose file was deleted from the drive is shown light, and says so.
  const gone = x.status === 'Complete' && x.exists === false;
  li.classList.toggle('gone', gone);
  // The line on the card's left: green it goes, yellow it waits, red it is stopped.
  const run = gone ? 'gone' : x.status === 'Downloading' ? 'on' : x.status === 'Complete' ? 'done' : (waits || x.status === 'Queued') ? 'wait' : 'off';
  if (li.dataset.run !== run) li.dataset.run = run;
  // Every byte is in: the file is being written out and named; not "Downloading" any more.
  const finishing = !!x.finishing && x.status === 'Downloading';
  setText(state, later ? T('Later download') : waits ? T('Scheduled') : gone ? '' : finishing ? T('Finishing...') : T(STATUS[x.status] || x.status));
  state.className = 'state s-' + (waits ? 'scheduled' : gone ? 'stopped' : finishing ? 'finishing' : x.status.toLowerCase());
  const when = li.querySelector('.sched');
  when.hidden = !waits || later;
  if (waits && !later) setText(when, F('Starts {time}', { time: timeText(sched.get(x.id)) }));
  // Next to Pause: set a time for the download, or change it or take it away.
  const schedBtn = li.querySelector('.sched-btn');
  schedBtn.hidden = x.status === 'Complete';
  schedBtn.classList.toggle('on', waits && !later);
  setText(li.querySelector('.sched-name'), waits && !later ? T('Scheduled') : T('Schedule'));
  const pick = li.querySelector('.pick');
  pick.hidden = x.status === 'Complete';
  pick.checked = picked.has(x.id);
  const done = x.status === 'Complete';
  const running = x.status === 'Downloading';
  const pct = x.size ? Math.min(100, (100 * x.downloaded) / x.size) : (done ? 100 : 0);
  // "100.0%" only when every byte is in: a few MB short is 99.9%, not a finished download.
  const allIn = done || (x.size > 0 && x.downloaded >= x.size);
  const pctText = allIn ? 100 : Math.min(99.9, Math.floor(pct * 10) / 10);
  li.querySelector('.bar-fill').style.width = pct + '%';
  li.querySelector('.bar-track').hidden = done;
  let detail;
  if (done) detail = size(x.size != null ? x.size : x.downloaded);
  else if (x.size) detail = num(pctText, 1) + '% · ' + F('{done} of {size}', { done: size(x.downloaded), size: size(x.size) });
  else detail = size(x.downloaded);
  setText(li.querySelector('.detail'), detail);
  setText(li.querySelector('.speed-now'), running && !finishing && x.speed ? speed(x.speed) : '');

  // Time left, while it goes with a known size.
  const eta = li.querySelector('.eta');
  const left = running && !finishing && x.left != null ? F('{time} left', { time: duration(x.left) }) : '';
  eta.hidden = !left;
  setText(eta.querySelector('.eta-text'), left);

  // A file: can it go on from where it stopped, or does a stop start it over?
  const resume = li.querySelector('.resume');
  const file = !x.kind && !done;
  if (gone) {
    // A finished file that was deleted from the drive: said next to its size.
    resume.hidden = false;
    resume.className = 'resume no';
    setText(resume, T('File not found'));
  } else if (file && x.resumable === true) {
    resume.hidden = false;
    resume.className = 'resume ok';
    setText(resume, T('Resume supported'));
  } else if (file && x.resumable === false) {
    resume.hidden = false;
    resume.className = 'resume no';
    // Stopped with something downloaded: the next start begins again.
    setText(resume, !running && x.downloaded > 0 ? T('No resume: Start begins again from 0') : T('No resume supported'));
  } else if (file && running) {
    resume.hidden = false;
    resume.className = 'resume wait';
    setText(resume, T('Checking resume support...'));
  } else {
    resume.hidden = true;
  }

  const limit = li.querySelector('.limit');
  limit.hidden = done;
  limit.classList.toggle('on', !!x.limit_kb);
  // Under the gauge: what it is, or the limit the download has.
  setText(li.querySelector('.limit-name'), x.limit_kb ? limitLabel(x.limit_kb) : T('Speed limit'));
  limit.title = T('Speed limit');
  const toggleBtn = li.querySelector('.toggle');
  // There is nothing to pause while the last of it is written out.
  toggleBtn.hidden = done || finishing;
  // Pause while it goes, Stop while it waits for its turn in the queue, Start otherwise.
  const mode = running ? 'pause' : isWaiting(x) ? 'stop' : 'play';
  setText(toggleBtn.querySelector('.toggle-name'), mode === 'pause' ? T('Pause') : mode === 'stop' ? T('Stop queued') : T('Start'));
  toggleBtn.querySelector('.play').toggleAttribute('hidden', mode !== 'play');
  toggleBtn.querySelector('.pause').toggleAttribute('hidden', mode !== 'pause');
  toggleBtn.querySelector('.stop').toggleAttribute('hidden', mode !== 'stop');
  setText(li.querySelector('.remove-name'), T('Remove'));
  setText(li.querySelector('.info-name'), T('Info'));
  // A download that stopped can go on with a new link of the same file.
  const link = li.querySelector('.newlink');
  link.hidden = !((x.status === 'Error' || x.status === 'Stopped') && !x.kind && !waits);
  setText(link, T('Continue with a new link'));
  const err = li.querySelector('.error-text');
  err.hidden = !x.error;
  setText(err, x.error || '');
}

// Take the time away: the download stays in the list, not started.
async function removeSchedule(id) {
  try {
    await api('schedule', { json: { id: Number(id), at: 0 } });
    toast(T('Schedule removed.'));
  } catch (e) {
    if (e.code !== 'not-paired') toast(T('MDM could not do it.'), true);
  }
  refresh();
}

// A download that waits for its turn in the running queue (not one with a time set).
function isWaiting(x) {
  const main = data && data.queues[0];
  return x.status === 'Queued' && !sched.has(x.id) && !!main && main.running && main.ids.includes(x.id);
}

function byId(id) { return data && data.downloads.find((x) => String(x.id) === String(id)); }

async function act(action, ids) {
  const j = await api('act', { json: { action, ids } });
  return j;
}

async function toggle(id) {
  const x = byId(id);
  if (!x) return;
  if (x.status === 'Downloading' && x.resumable === false
      && !confirm(T('This server cannot continue a stopped download. If you pause it, it starts again from 0. Pause anyway?'))) return;
  try {
    // Start goes through the queue: it runs when the queue has room (downloads at a time), and a
    // time it waited for is over. Pause stops it, and the next one in the queue goes on.
    if (x.status === 'Downloading') await act('pause', [x.id]);
    else if (isWaiting(x)) await api('dequeue', { json: { ids: [x.id] } });
    else await api('enqueue', { json: { ids: [x.id] } });
  } catch (e) { toast(T('MDM could not do it.'), true); }
  refresh();
}

let removing = null;
function askRemove(id) {
  const x = byId(id);
  if (!x) return;
  removing = x;
  $('confirm-text').textContent = F('Remove {name} from the list?', { name: x.file });
  $('confirm-file').checked = false;
  $('confirm').showModal();
}

$('confirm').addEventListener('close', async () => {
  const x = removing;
  removing = null;
  if (!x || $('confirm').returnValue !== 'ok') return;
  try {
    if (x.status === 'Downloading') await act('pause', [x.id]);
    const j = await act($('confirm-file').checked ? 'delete' : 'remove', [x.id]);
    if (j.skipped && j.skipped.length) toast(T('MDM could not do it.'), true);
  } catch (e) { toast(T('MDM could not do it.'), true); }
  refresh();
});

// Start or stop everything: the queue, and anything running outside it.
async function toggleAll() {
  const main = data && data.queues[0];
  if (!main) return;
  const running = main.running || data.downloads.some((x) => x.status === 'Downloading');
  if (running && data.downloads.some((x) => x.status === 'Downloading' && x.resumable === false)
      && !confirm(T('A download here cannot be continued after a stop: it starts again from 0. Stop all anyway?'))) return;
  try {
    if (running) {
      await api('queue', { json: { name: main.name, start: false } });
      const strays = data.downloads.filter((x) => x.status === 'Downloading' && !main.ids.includes(x.id)).map((x) => x.id);
      if (strays.length) await act('pause', strays);
    } else {
      await api('queue', { json: { name: main.name, start: true } });
    }
  } catch (e) { toast(T('MDM could not do it.'), true); }
  refresh();
}
$('all-btn').addEventListener('click', toggleAll);

for (const tab of document.querySelectorAll('[data-filter]')) {
  tab.addEventListener('click', () => {
    filter = tab.dataset.filter;
    for (const t of document.querySelectorAll('[data-filter]')) t.setAttribute('aria-selected', String(t === tab));
    if (data) render();
  });
}

// ---- adding ------------------------------------------------------------------------------

$('file').addEventListener('change', () => {
  const f = $('file').files[0];
  chosenFile = null;
  $('file-name').hidden = true;
  if (!f) return;
  if (f.size > 10 * 1024 * 1024) { toast(T('This file is too large to be a torrent.'), true); $('file').value = ''; return; }
  chosenFile = f;
  $('url').value = '';
  $('file-name').textContent = f.name;
  $('file-name').hidden = false;
});
$('url').addEventListener('input', () => {
  if ($('url').value) { chosenFile = null; $('file').value = ''; $('file-name').hidden = true; }
});
document.querySelector('label.file').addEventListener('keydown', (ev) => {
  if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); $('file').click(); }
});

$('add').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const category = $('category').value;
  // Every download joins the queue, which runs them one after another.
  const main = data && data.queues[0];
  const queue = main ? main.name : '';
  const start = !main;
  const url = $('url').value.trim();
  if (!url && !chosenFile) { $('url').focus(); return; }
  // Later download: it is added and waits; it starts when it is started or scheduled.
  let at = 0;
  if ($('later').checked) {
    if (chosenFile || /^magnet:/i.test(url)) { toast(T('A magnet link or a .torrent file cannot be added for later yet.'), true); return; }
    at = LATER;
  }
  const button = $('add').querySelector('button[type=submit]');
  button.disabled = true;
  try {
    let j;
    if (chosenFile) {
      const q = new URLSearchParams({ category, queue, start: String(start) });
      j = await api('torrent?' + q, { body: await chosenFile.arrayBuffer(), headers: { 'Content-Type': 'application/x-bittorrent' } });
    } else {
      j = await api('add', { json: at ? { url, category, queue: '', start: false, at } : { url, category, queue, start } });
    }
    if (!at && main && !main.running) await api('queue', { json: { name: main.name, start: true } });
    $('add-dialog').close();
    toast(at ? T('Added for later. Start it, or schedule it from the menu.') : j && j.id && byId(j.id) ? T('This download was in the list already: it goes on from what it has.') : j && j.pending ? T('Added. MDM is reading the torrent: it joins the list in a moment.') : T('Added.'));
    $('later').checked = false;
    $('url').value = '';
    $('file').value = '';
    chosenFile = null;
    $('file-name').hidden = true;
  } catch (e) {
    if (e.code === 'no-drive') { $('add-dialog').close(); $('nodrive-dialog').showModal(); }
    else if (e.code === 'unsupported') toast(T('MDM cannot download this address.'), true);
    else if (e.code === 'not-a-torrent') toast(T('This is not a torrent file.'), true);
    else if (e.code !== 'not-paired') toast(T('MDM could not add it.'), true);
  } finally {
    button.disabled = false;
  }
  refresh();
});

// ---- the add sheet and the speed limits ----------------------------------------------------

function closeOnBackdrop(dlg) {
  dlg.addEventListener('click', (ev) => { if (ev.target === dlg) dlg.close(); });
}
closeOnBackdrop($('add-dialog'));
closeOnBackdrop($('limit-dialog'));

$('paste').addEventListener('click', async () => {
  try {
    const text = ((await navigator.clipboard.readText()) || '').trim();
    if (!text) { toast(T('The clipboard is empty.'), true); return; }
    $('url').value = text;
    $('url').dispatchEvent(new Event('input'));
    $('url').focus();
  } catch (e) {
    toast(T('The browser did not allow reading the clipboard. Paste into the box by hand.'), true);
    $('url').focus();
  }
});

$('add-open').addEventListener('click', () => {
  // No drive: say so before anything is typed.
  if (data && data.need_drive && data.drive_ok === false) { $('nodrive-dialog').showModal(); return; }
  $('add-dialog').showModal();
  $('url').focus();
});
$('add-close').addEventListener('click', () => $('add-dialog').close());
$('limit-close').addEventListener('click', () => $('limit-dialog').close());

// The limit for all downloads together (id: null), or for one download.
function openLimit(id) {
  limitTarget = id == null ? null : id;
  const x = limitTarget == null ? null : byId(limitTarget);
  $('limit-title').textContent = x ? T('Limit this download') : T('Speed limit');
  $('limit-for').textContent = x ? x.file : T('For all downloads together.');
  const cur = (x ? x.limit_kb : data && data.limit_kb) || 0;
  const box = $('limit-presets');
  box.textContent = '';
  for (const kb of [0, 128, 256, 512, 1024, 2048, 5120, 10240]) {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = limitLabel(kb);
    b.setAttribute('aria-pressed', String(kb === cur));
    b.addEventListener('click', () => setLimit(kb));
    box.append(b);
  }
  $('limit-kb').value = cur || '';
  $('limit-dialog').showModal();
}

async function setLimit(kb) {
  try {
    await api('limit', { json: limitTarget == null ? { kb } : { kb, id: Number(limitTarget) } });
    $('limit-dialog').close();
    toast(kb ? F('Speed limit: {speed}', { speed: limitLabel(kb) }) : T('Speed limit removed.'));
  } catch (e) {
    if (e.code !== 'not-paired') toast(T('MDM could not do it.'), true);
  }
  refresh();
}

$('limit-btn').addEventListener('click', () => openLimit(null));
$('limit-set').addEventListener('click', () => {
  const kb = Math.floor(Number($('limit-kb').value));
  if (!(kb >= 1 && kb <= 10000000)) { $('limit-kb').focus(); return; }
  setLimit(kb);
});

// ---- the folder downloads go to ------------------------------------------------------------

function joinPath(base, name) { return (base === '/' ? '' : base.replace(/\/+$/, '')) + '/' + name; }
function parentOf(path) { return path.replace(/\/[^/]*\/*$/, '') || '/'; }

function folderNote(text) {
  $('folder-note').textContent = text || '';
  $('folder-note').hidden = !text;
}

// Show the folders inside `path`; a path that is not there yet is told so (it is made on use).
async function loadDirs(path) {
  $('folder-error').textContent = '';
  folderNote('');
  const list = $('folder-list');
  try {
    const j = await api('dirs?path=' + encodeURIComponent(path));
    $('folder-path').value = j.path;
    $('folder-up').disabled = !j.parent;
    list.textContent = '';
    for (const name of j.dirs) {
      const li = document.createElement('li');
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = name;
      b.addEventListener('click', () => loadDirs(joinPath(j.path, name)));
      li.append(b);
      list.append(li);
    }
    if (!j.dirs.length) folderNote(T('No folders inside.'));
  } catch (e) {
    list.textContent = '';
    $('folder-up').disabled = false;
    if (e.code === 'no-folder') folderNote(T('This folder does not exist yet. It is made when you use it.'));
    else if (e.code === 'bad-folder') $('folder-error').textContent = T('Type a full path, like /downloads/Movies.');
    else if (e.code !== 'not-paired') $('folder-error').textContent = T('MDM does not answer. Trying again...');
  }
}

async function openFolder(first) {
  if (!data) { try { data = await api('list'); } catch (e) { /* the sheet opens anyway */ } }
  $('folder-intro').textContent = first
    ? T('Choose where downloads are saved. You can change it later from the menu.')
    : T('Only new downloads go to the folder you choose.');
  $('folder-dialog').showModal();
  loadDirs((data && data.folder) || '/');
}

$('folder-open').addEventListener('click', () => openFolder(false));
$('folder-close').addEventListener('click', () => $('folder-dialog').close());
closeOnBackdrop($('folder-dialog'));
$('folder-up').addEventListener('click', () => loadDirs(parentOf($('folder-path').value.trim())));
$('folder-go').addEventListener('click', () => loadDirs($('folder-path').value.trim()));
$('folder-path').addEventListener('keydown', (ev) => {
  if (ev.key === 'Enter') { ev.preventDefault(); loadDirs($('folder-path').value.trim()); }
});
$('folder-use').addEventListener('click', async () => {
  const path = $('folder-path').value.trim();
  const err = $('folder-error');
  err.textContent = '';
  try {
    await api('folder', { json: { path } });
    $('folder-dialog').close();
    toast(F('Downloads now go to {folder}', { folder: path }));
  } catch (e) {
    if (e.code === 'folder-not-on-drive') err.textContent = T('This folder is not on a drive (it would be on the SD card). Choose a folder on the USB drive, or turn off "Only download to a drive".');
    else if (e.code === 'folder-not-writable') err.textContent = T('MDM cannot write in this folder.');
    else if (e.code === 'bad-folder') err.textContent = T('Type a full path, like /downloads/Movies.');
    else if (e.code !== 'not-paired') err.textContent = T('MDM could not do it.');
  }
  refresh();
});

// ---- how many downloads run at the same time -----------------------------------------------

function openParallel() {
  const cur = (data && data.parallel) || 1;
  const box = $('parallel-presets');
  box.textContent = '';
  for (const n of [1, 2, 3, 4]) {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = String(n);
    b.setAttribute('aria-pressed', String(n === cur));
    b.addEventListener('click', () => setParallel(n));
    box.append(b);
  }
  $('parallel-dialog').showModal();
}

async function setParallel(n) {
  try {
    await api('parallel', { json: { n } });
    $('parallel-dialog').close();
    toast(F('Downloads at a time: {n}', { n }));
  } catch (e) {
    if (e.code !== 'not-paired') toast(T('MDM could not do it.'), true);
  }
  refresh();
}

$('parallel-open').addEventListener('click', openParallel);
$('parallel-close').addEventListener('click', () => $('parallel-dialog').close());
closeOnBackdrop($('parallel-dialog'));

// ---- schedule: a time, then the downloads that start then ------------------------------------

function updatePickBar() {
  $('pick-text').textContent = F('Start at {time}', { time: timeText(pickAt) }) + ' \u00b7 ' + F('{n} selected', { n: picked.size });
  $('pick-ok').disabled = picked.size === 0;
}

function startPicking(at) {
  pickAt = at;
  picked.clear();
  document.body.classList.add('selecting');
  $('pick-bar').hidden = false;
  updatePickBar();
  if (data) render();
}

function stopPicking() {
  pickAt = 0;
  picked.clear();
  document.body.classList.remove('selecting');
  $('pick-bar').hidden = true;
  if (data) render();
}

$('schedule-open').addEventListener('click', () => {
  $('sched-error').textContent = '';
  if (!$('sched-at').value) $('sched-at').value = localInput(soonTime());
  $('schedule-dialog').showModal();
});
$('schedule-cancel').addEventListener('click', () => $('schedule-dialog').close());
closeOnBackdrop($('schedule-dialog'));
$('schedule-ok').addEventListener('click', () => {
  const t = new Date($('sched-at').value);
  if (!$('sched-at').value || Number.isNaN(t.getTime()) || t.getTime() < Date.now() + 30000) {
    $('sched-error').textContent = T('Pick a time in the future.');
    return;
  }
  $('schedule-dialog').close();
  startPicking(Math.floor(t.getTime() / 1000));
});
$('pick-cancel').addEventListener('click', stopPicking);
$('pick-ok').addEventListener('click', async () => {
  const ids = [...picked];
  const at = pickAt;
  if (!ids.length) return;
  try {
    for (const id of ids) await api('schedule', { json: { id, at } });
    toast(F('{n} downloads start at {time}', { n: ids.length, time: timeText(at) }));
  } catch (e) {
    if (e.code !== 'not-paired') toast(T('MDM could not do it.'), true);
  }
  stopPicking();
  refresh();
});

// ---- connections per download ----------------------------------------------------------------

function openConnections() {
  const cur = (data && data.connections) || 8;
  const box = $('conn-presets');
  box.textContent = '';
  for (const n of [4, 8, 16, 32]) {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = String(n);
    b.setAttribute('aria-pressed', String(n === cur));
    b.addEventListener('click', () => setConnections(n));
    box.append(b);
  }
  $('conn-dialog').showModal();
}

async function setConnections(n) {
  try {
    await api('connections', { json: { n } });
    $('conn-dialog').close();
    toast(F('Connections per download: {n}', { n }));
  } catch (e) {
    if (e.code !== 'not-paired') toast(T('MDM could not do it.'), true);
  }
  refresh();
}

$('conn-open').addEventListener('click', openConnections);
$('conn-close').addEventListener('click', () => $('conn-dialog').close());
closeOnBackdrop($('conn-dialog'));

// ---- the Schedule button of one download: set, change or take away its time ----------------

let itemSchedId = null;

function openItemSchedule(id) {
  const x = byId(id);
  if (!x) return;
  itemSchedId = x.id;
  const at = sched.get(x.id);
  const has = !!at && at < LATER;
  $('is-for').textContent = x.file;
  $('is-error').textContent = '';
  $('is-at').value = localInput(has ? new Date(at * 1000) : soonTime());
  $('is-remove').hidden = !has;
  $('is-ok').textContent = has ? T('Save') : T('Set');
  $('item-sched-dialog').showModal();
}

$('is-cancel').addEventListener('click', () => $('item-sched-dialog').close());
closeOnBackdrop($('item-sched-dialog'));
$('is-remove').addEventListener('click', async () => {
  const id = itemSchedId;
  $('item-sched-dialog').close();
  if (id != null) await removeSchedule(id);
});
$('is-ok').addEventListener('click', async () => {
  const x = byId(itemSchedId);
  if (!x) { $('item-sched-dialog').close(); return; }
  const t = new Date($('is-at').value);
  if (!$('is-at').value || Number.isNaN(t.getTime()) || t.getTime() < Date.now() + 30000) {
    $('is-error').textContent = T('Pick a time in the future.');
    return;
  }
  // A running download of a server that cannot go on loses what it has when it is stopped.
  if (x.status === 'Downloading' && x.resumable === false
      && !confirm(T('This server cannot continue a stopped download. If you schedule it, it stops now and starts again from 0. Schedule anyway?'))) return;
  const at = Math.floor(t.getTime() / 1000);
  try {
    await api('schedule', { json: { id: x.id, at } });
    $('item-sched-dialog').close();
    toast(F('Scheduled for {time}', { time: timeText(at) }));
  } catch (e) {
    if (e.code !== 'not-paired') toast(T('MDM could not do it.'), true);
  }
  refresh();
});

// ---- a new link for a download that stopped ---------------------------------------------------

let relinkId = null;

function openRelink(id) {
  const x = byId(id);
  if (!x) return;
  relinkId = x.id;
  $('rl-for').textContent = x.file;
  $('rl-url').value = '';
  $('rl-error').textContent = '';
  $('relink-dialog').showModal();
  $('rl-url').focus();
}

$('rl-cancel').addEventListener('click', () => $('relink-dialog').close());
closeOnBackdrop($('relink-dialog'));
$('rl-paste').addEventListener('click', async () => {
  try {
    const text = ((await navigator.clipboard.readText()) || '').trim();
    if (text) $('rl-url').value = text;
  } catch (e) {
    $('rl-error').textContent = T('The browser did not allow reading the clipboard. Paste into the box by hand.');
  }
  $('rl-url').focus();
});
$('rl-ok').addEventListener('click', async () => {
  const url = $('rl-url').value.trim();
  if (!url) { $('rl-url').focus(); return; }
  try {
    await api('relink', { json: { id: relinkId, url } });
    $('relink-dialog').close();
    toast(T('Going on with the new link.'));
  } catch (e) {
    if (e.code === 'unsupported') $('rl-error').textContent = T('MDM cannot download this address.');
    else if (e.code === 'unknown-id') { $('relink-dialog').close(); toast(T('MDM could not do it.'), true); }
    else if (e.code !== 'not-paired') $('rl-error').textContent = T('MDM could not do it.');
  }
  refresh();
});

// ---- Settings: Download config and Help --------------------------------------------------------

$('settings-open').addEventListener('click', () => $('settings-dialog').showModal());
$('settings-close').addEventListener('click', () => $('settings-dialog').close());
closeOnBackdrop($('settings-dialog'));
$('cfg-open').addEventListener('click', () => { $('settings-dialog').close(); $('cfg-dialog').showModal(); });
$('cfg-close').addEventListener('click', () => $('cfg-dialog').close());
closeOnBackdrop($('cfg-dialog'));
// A choice of Download config opens a sheet of its own: this one is closed first.
$('cfg-dialog').addEventListener('click', (ev) => {
  if (ev.target.closest('button[data-sub]')) $('cfg-dialog').close();
}, true);
$('nodrive-close').addEventListener('click', () => $('nodrive-dialog').close());
closeOnBackdrop($('nodrive-dialog'));

// ---- Only download to a drive --------------------------------------------------------------

function openDrive() {
  const on = !data || data.need_drive !== false;
  setText($('drive-state'), !data || data.drive_ok == null ? '' : data.drive_ok ? T('The drive is connected.') : T('The drive is not connected now.'));
  const box = $('drive-presets');
  box.textContent = '';
  for (const [value, label] of [[true, T('On')], [false, T('Off')]]) {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = label;
    b.setAttribute('aria-pressed', String(value === on));
    b.addEventListener('click', () => setDrive(value));
    box.append(b);
  }
  $('drive-dialog').showModal();
}

async function setDrive(on) {
  try {
    await api('drive', { json: { on } });
    $('drive-dialog').close();
    toast(on ? T('Downloads only go to a drive.') : T('Downloads may go anywhere.'));
  } catch (e) {
    if (e.code !== 'not-paired') toast(T('MDM could not do it.'), true);
  }
  refresh();
}

$('drive-open').addEventListener('click', openDrive);
$('drive-close').addEventListener('click', () => $('drive-dialog').close());
closeOnBackdrop($('drive-dialog'));

// ---- Help: the version, and Update now -----------------------------------------------------

let helpFound = false;
let helpTimer = null;

function helpShow(j) {
  setText($('help-version'), F('Version {v} \u00b7 build {b}', { v: j.version, b: j.build || '-' }));
  const phase = j.phase;
  let msg = '';
  let label = T('Check update');
  let busy = false;
  helpFound = false;
  if (phase === 'checking') { msg = T('Checking...'); busy = true; }
  else if (phase === 'current') msg = T('You have the newest version.');
  else if (phase === 'found') {
    msg = F('A new version is available: build {b}.', { b: j.latest.build }) + (j.latest.notes ? ' ' + j.latest.notes : '');
    label = T('Update now');
    helpFound = true;
  } else if (phase === 'downloading') { msg = F('Downloading the update... {p}%', { p: j.percent }); busy = true; }
  else if (phase === 'ready') { msg = T('Updated. The container restarts now: this page comes back in a minute.'); busy = true; }
  else if (phase === 'error') msg = F('The update did not work: {m}', { m: j.message });
  if (!j.available && phase !== 'checking') {
    msg = (msg ? msg + ' ' : '') + T('Update now needs the newest image: update the stack once (Re-pull image). After that it works from this page.');
  }
  setText($('help-msg'), msg);
  setText($('help-action'), label);
  $('help-action').disabled = busy;
  $('help-bar').hidden = phase !== 'downloading';
  $('help-fill').style.width = (phase === 'downloading' ? j.percent : 0) + '%';
}

async function openHelp() {
  $('help-dialog').showModal();
  setText($('help-msg'), '');
  try { helpShow(await api('about')); }
  catch (e) { if (e.code !== 'not-paired') setText($('help-msg'), T('MDM could not do it.')); }
}

// After the program is downloaded the container restarts: wait for the page to answer with the
// new build, then load it again.
function waitRestart(build) {
  const started = Date.now();
  const tick = async () => {
    try {
      const j = await api('about');
      if (j.build >= build) { toast(F('Updated to build {b}.', { b: j.build })); location.reload(); return; }
    } catch (e) { /* the container is restarting */ }
    if (Date.now() - started > 180000) { setText($('help-msg'), T('The restart takes long. Check the container in Portainer.')); return; }
    setTimeout(tick, 2500);
  };
  setTimeout(tick, 4000);
}

function helpPoll() {
  clearInterval(helpTimer);
  helpTimer = setInterval(async () => {
    try {
      const j = await api('update/status');
      helpShow(j);
      if (j.phase === 'ready') { clearInterval(helpTimer); waitRestart(j.latest ? j.latest.build : 0); }
      else if (!['checking', 'downloading'].includes(j.phase)) clearInterval(helpTimer);
    } catch (e) { /* the next tick tries again */ }
  }, 1000);
}

$('help-open').addEventListener('click', () => { $('settings-dialog').close(); openHelp(); });
$('help-close').addEventListener('click', () => { clearInterval(helpTimer); $('help-dialog').close(); });
closeOnBackdrop($('help-dialog'));
$('help-action').addEventListener('click', async () => {
  try {
    helpShow(await api(helpFound ? 'update/apply' : 'update/check', { post: true }));
    helpPoll();
  } catch (e) {
    if (e.code !== 'not-paired') setText($('help-msg'), T('MDM could not do it.'));
  }
});

// ---- the info of a download ----------------------------------------------------------------

async function copyText(text) {
  try { await navigator.clipboard.writeText(text); toast(T('Copied.')); }
  catch (e) { toast(T('The browser did not allow copying. Select the text and copy it.'), true); }
}

function openInfo(id) {
  const x = byId(id);
  if (!x) return;
  const rows = [];
  const add = (key, value, copy, mono) => {
    if (value === undefined || value === null || value === '') return;
    rows.push([key, String(value), !!copy, !!mono]);
  };
  const done = x.status === 'Complete';
  const folder = x.path ? x.path.replace(/[\\/][^\\/]*$/, '') || '/' : '';
  add(T('File name'), x.file, true);
  add(T('File size'), x.size != null ? size(x.size) : T('unknown'));
  add(T('Downloaded'), size(x.downloaded) + (x.size ? ' (' + num(Math.min(100, (100 * x.downloaded) / x.size), 1) + '%)' : ''));
  add(T('Status'), x.status === 'Complete' && x.exists === false ? T('File not found') : T(STATUS[x.status] || x.status));
  if (!x.kind && !done) add(T('Resume'), x.resumable === true ? T('Resume supported') : x.resumable === false ? T('No resume supported') : T('Checking resume support...'));
  add(T('Address'), x.url, true, true);
  add(T('Download folder'), folder, true, true);
  add(T('Full path'), x.path, true, true);
  add(T('Category'), x.category);
  add(T('Added'), x.added);
  if (x.finished) add(T('Finished'), timeText(x.finished));
  if (x.limit_kb) add(T('Speed limit'), limitLabel(x.limit_kb));
  add(T('Error'), x.error);
  const list = $('info-list');
  list.textContent = '';
  for (const [key, value, copy, mono] of rows) {
    const dt = document.createElement('dt');
    dt.textContent = key;
    const dd = document.createElement('dd');
    const span = document.createElement('span');
    span.textContent = value;
    if (mono) span.className = 'mono';
    dd.append(span);
    if (copy) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'linkbtn';
      b.textContent = T('Copy');
      b.addEventListener('click', () => copyText(value));
      dd.append(b);
    }
    list.append(dt, dd);
  }
  $('info-dialog').showModal();
}

$('info-close').addEventListener('click', () => $('info-dialog').close());
closeOnBackdrop($('info-dialog'));

// ---- the menu ----------------------------------------------------------------------------

$('menu').addEventListener('click', (ev) => {
  ev.stopPropagation();
  const open = $('menu-list').hidden;
  $('menu-list').hidden = !open;
  $('menu').setAttribute('aria-expanded', String(open));
});
document.addEventListener('click', () => { $('menu-list').hidden = true; $('menu').setAttribute('aria-expanded', 'false'); });
$('forget').addEventListener('click', async () => {
  if (!confirm(T('Forget this device? It needs a new code to connect again.'))) return;
  try { await api('forget', { post: true }); } catch (e) { /* unpaired here anyway */ }
  signedOut();
});

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && token) refresh(); else if (ticker) stopPolling();
});

// A tab in the background has its own timers slowed down (to one a minute after a few minutes);
// a worker's are not, so the speed in the tab's title stays live.
try {
  ticker = new Worker('ticker.js');
  ticker.onmessage = () => { if (document.visibilityState !== 'visible' && token) refresh(); };
} catch (e) { ticker = null; }

loadTexts().then(() => { if (token) showMain(); else showAuth(); });
