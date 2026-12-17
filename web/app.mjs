import {planActions} from './plans.mjs';
import {scheduleIndex,timing} from './schedule.mjs';
import {todayAgenda} from './agenda.mjs';
import {planReminders} from './plan-reminders.mjs';
import {appUpdates} from './updates.mjs';
import {githubLogin} from './github-login.mjs';
import {syncSettings} from './sync-settings.mjs';
import {metadata} from './book-store.mjs';
import {holidayFor, hasHolidayYear} from './holidays.mjs';
import {setCalendarSeason} from './seasons.mjs';
import {initAppearance} from './appearance.mjs';
import {createAmbience, celebrateCompletion} from './ambience.mjs';
import {mountYear} from './year.mjs';
import {bindMonthWheel} from './month-wheel.mjs';
import {createMonthTransition} from './month-transition.mjs';
import {noteLine, previewText, skipPrefix, toggleNoteTask} from './note-format.mjs';
import {mountNoteEditor} from './note-editor.mjs';
import {dateKey, localDate, monthDays, stepDay, stepMonth, LocalWrites} from './calendar.mjs';

const $ = id => document.getElementById(id);
const appearance = initAppearance(createAmbience($('fireworks')));
const pageTurn = createMonthTransition($('month-sheet'), $('days'), {
  getMonth: () => month,
  getToday: () => today,
  getBody: date => [...scheduled.continuing(date).map(item=>(item.done?'- [x] ':'')+item.title),bodyFor(date)].filter(Boolean).join('\n'),
  hasConflict: date => Boolean(records.get(date)?.conflict),
  getStyle: () => $('turn-style').value,
  getPaperPreset: () => $('turn-paper')?.value || 'calendar',
  canDrag: () => view === 'month' && !editor && !document.querySelector('dialog[open]'),
  onCommitMonth: (direction, opts) => switchMonth(stepMonth(month, direction), direction, { ...opts, playSound: true }),
});
const months = ['一月','二月','三月','四月','五月','六月','七月','八月','九月','十月','十一月','十二月'];
const invoke = (name, args) => window.__TAURI__.core.invoke(name, args);
let today = dateKey(new Date());
let month = today.slice(0, 7);
let view = 'month';
let book;
let loadingBook;
let bookDates = new Map();
const notebook = () => loadingBook ??= import('./notebook.mjs').then(({createNotebook}) =>
  book = createNotebook($('book'), {invoke, repo: () => snapshot.repo,
    goToDate: (date,range) => activateDay(date,range), openNote: (id,terms) => showBook({id,terms}), refreshLinks, schedulePlan, onSaved:()=>{scheduleRead();void ensureBackup();}}));

async function showBook(options = {}) {

  pageTurn.cancel();
  finishEditor();
  view = 'book';
  updateViewControls();
  $('year').textContent = '心迹';
  $('month').textContent = '记事本';
  try {
    const instance = await notebook();
    if (view === 'book') await instance.show(options);
  } catch (error) {
    $('book').textContent = '打开记事本失败，请重新打开心迹。' + error;
    console.error(error);
  }
}

async function schedulePlan(date, text) {
  if (!text.trim()) return;
  const data = await invoke('snapshot', {start:date, end:date});
  const before = writes.draft(date) ?? data.days.find(day => day.date === date)?.body ?? '';
  writes.edit(date, before, [before, text].filter(Boolean).join('\n'));
  if (!await writes.settle()) throw Error('保存计划失败，请在月历重试');
}

async function refreshLinks() {
  const rows = await invoke('notebook_dates') || [];
  const incoming = new Map();
  for (const line of rows) {
    try {
      const m = metadata(line);
      if (!m?.date || m.deleted || m.kind) continue;
      if (!incoming.has(m.date)) incoming.set(m.date, []);
      incoming.get(m.date).push(m);
    } catch { /* A malformed remote entry cannot hide valid dates. */ }
  }
  bookDates = incoming;
  for (const cell of cells.values()) markNotes(cell);
}

function markNotes(cell) {
  const button = cell.el.querySelector('.day-notes');
  const links = bookDates.get(cell.date) || [];
  button.textContent = links.length ? '▤ ' + links.length : '＋';
  button.classList.toggle('linked', Boolean(links.length));
  button.title = links.length ? links.map(item => item.title || '无标题笔记').join('、') : '为这天写笔记';
  button.setAttribute('aria-label', button.title);
}

let overviewMonth = month;
let snapshot = {days: [], repo: null, pending: 0, conflicts: 0};
const records = new Map();
const knownDates = new Set();
let conflictedDates = new Set();
let requestedEdit = null;
let loaded = false;
let readError = false;
let editor = null;
let conflictView = null;
let workingOnConflict = false;
let connecting = false;
const cells = new Map();
const acknowledged = new Map();
let acknowledgement = 0;
let snapshotWatermark = 0;
let request = 0;
let applied = 0;
let measureFrame = 0;
let readScheduled = false;

const writes = new LocalWrites(
  (date, before, body) => invoke('save_day', {date, before, body}),
  (date, body) => {
    acknowledged.set(date, {number: ++acknowledgement, body});
    void ensureBackup();
    scheduleRead();
  },
  updateStatus,
);
let scheduled=scheduleIndex([]);
const reminders=planReminders(invoke,refresh);
function preparePlans() {
  pageTurn.cancel();
  if (editor?.kind==='full') {editor.note.flush();commit(editor);}
  else finishEditor();
  return writes.settle();
}
const refreshPlans=async()=>{await refresh();void ensureBackup();};
const plans=planActions({
  invoke, today:()=>today, month:()=>month, turn:switchMonth,
  ready:()=>loaded && !editor?.composing && !connecting && !updates.installing() && !agenda.busy(),
  prepare:preparePlans,refresh:refreshPlans,
  activate:date=>{$('agenda').close();$('full').close();activateDay(date);}
});
const agenda=todayAgenda({invoke,plans,today:()=>today,prepare:preparePlans,refresh:refreshPlans,activate:activateDay});
const updates=appUpdates({invoke,canInstall:()=>!syncing && !connecting && !plans.busy() && !agenda.busy(),
  afterInstallAttempt:()=>maybeAutoSync()});
function bodyFor(date) {
  return writes.draft(date) ?? acknowledged.get(date)?.body ?? records.get(date)?.body ?? '';
}
function dateLabel(date) {
  const d = localDate(date);
  return d.getFullYear() + '年' + (d.getMonth() + 1) + '月' + d.getDate() + '日';
}
function showError(el, message) {
  el.hidden = !message;
  el.textContent = message;
}
function scheduleRead() {
  if (readScheduled) return;
  readScheduled = true;
  queueMicrotask(() => { readScheduled = false; refresh(); });
}
async function refresh() {
  const ticket = ++request;
  const watermark = acknowledgement;
  try {
    const scope = month;
    const dates = monthDays(scope).filter(Boolean);
    const yesterday=stepDay(today,-1);
    if (dates[0]===today) dates.unshift(yesterday);
    const data = await invoke('snapshot', {start: dates[0], end: dates[dates.length - 1]});
    if (scope !== month || ticket < applied) return true;
    applied = ticket;
    snapshot = data;
    const incoming = new Map(data.days.map(day => [day.date, day]));
    for (const date of dates) {
      knownDates.add(date);
      if (!incoming.has(date)) records.delete(date);
    }
    // The host includes conflicts outside the visible grid. Forget their
    // old conflict flags when the global conflict list no longer has them.
    for (const date of conflictedDates) {
      if (!incoming.has(date) && records.has(date)) records.get(date).conflict = null;
    }
    conflictedDates = new Set(data.days.filter(day => day.conflict).map(day => day.date));
    for (const day of data.days) records.set(day.date, day);
    for (const date of dates) {
      if (acknowledged.get(date)?.number <= watermark) acknowledged.delete(date);
    }
    snapshotWatermark = Math.max(snapshotWatermark, watermark);
    loaded = true;
    readError = false;
    scheduled=scheduleIndex(data.scheduled??data.days);
    if (editor?.kind==='full') $('full-spans').replaceChildren(...scheduled.continuing(editor.date).map(agenda.continuation));
    reminders.update(scheduled.times);
    void agenda.read();
    for (const cell of cells.values()) updateCell(cell);
    pageTurn.invalidateCache();
    if (requestedEdit && knownDates.has(requestedEdit.date)) {
      const {date, offset, seed} = requestedEdit;
      requestedEdit = null;
      activateDay(date, offset, seed);
    }
    updateStatus();
    return true;
  } catch {
    if (ticket >= applied) { readError = true; updateStatus(); }
    return false;
  }
}

const schedule = syncSettings(nowMs, () => {
  startupPending = false;
  resumePending = false;
  retrySync = null;
  updateStatus();
  maybeAutoSync();
});
let startupPending = false;
let resumePending = false;
let awayAt = null;
const resumeCooldown = 5 * 60_000;
const retryDelays = [30_000,120_000];
let retrySync = null;
let scheduleReady = false;
const LAST_SYNC_AT_KEY = 'rili.sync.lastAt';
let syncing = false;
let lastSyncError = '';
let confirmedRepo = '';
let blockedAuth = false;
let lastSyncAt = loadLastSyncAt();
let lastCheckAt = lastSyncAt;
try {lastCheckAt = Math.max(lastSyncAt,Number(localStorage.getItem('rili.sync.lastCheck')) || 0);} catch {}
let syncTimer;
let lastAttemptAt = 0;
let lastProbeAttemptAt = 0;
function nowMs() {
  return new Date().getTime();
}
function loadLastSyncAt() {
  try {
    const raw = Number(localStorage.getItem(LAST_SYNC_AT_KEY));
    return Number.isFinite(raw) && raw > 0 ? raw : 0;
  } catch {
    return 0;
  }
}
function saveLastSyncAt(timestamp) {
  lastSyncAt = timestamp;
  try {
    localStorage.setItem(LAST_SYNC_AT_KEY, String(timestamp));
  } catch { /* Keep the timestamp in memory for this session. */ }
}
function formatSyncTime(timestamp) {
  const date = new Date(timestamp);
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  if (dateKey(date) === today) return `今天 ${hh}:${mm}`;
  return `${date.getMonth() + 1}月${date.getDate()}日 ${hh}:${mm}`;
}
function maybeAutoSync(startup = false) {
  clearTimeout(syncTimer);
  if (startup) {
    scheduleReady = true;
    startupPending = schedule.enabled && schedule.startup;
    // With startup checks off, a missed deadline starts a fresh interval.
    const last = Math.max(lastSyncAt,schedule.reset);
    if (!schedule.startup && (nowMs() - last >= schedule.minutes * 60000 || last > nowMs())) lastAttemptAt = nowMs();
  }
  if (updates.installing() || !scheduleReady || !schedule.enabled || !snapshot.repo || snapshot.signedOut || syncing || blockedAuth || $('connection').open || !navigator.onLine) return;
  const now = nowMs();
  const last = Math.max(lastSyncAt,lastAttemptAt,schedule.reset);
  const delay = last + schedule.minutes * 60000 - now;
  if (!last || now < last || delay <= 0) {
    void runSync(false,0);
    return;
  }
  if (retrySync && now>=retrySync.at) {
    void runSync(retrySync.pullOnly,retrySync.attempt);
    return;
  }
  const lastProbe=Math.max(lastCheckAt,lastProbeAttemptAt);
  const canCatchUp=resumePending && schedule.resume && !retrySync &&
    (!lastProbe || now<lastProbe || now-lastProbe>=resumeCooldown);
  resumePending=false;
  if (startupPending || canCatchUp) {
    void runSync(true,0);
    return;
  }
  const next=retrySync ? Math.min(delay,retrySync.at-now) : delay;
  syncTimer = setTimeout(maybeAutoSync,Math.min(next,2147483647));
}

async function runSync(pullOnly = false, attempt = null) {
  if (!snapshot.repo || snapshot.signedOut || syncing || blockedAuth || !navigator.onLine) return;
  startupPending = false;
  resumePending = false;
  retrySync = null;
  syncing = true;
  clearTimeout(syncTimer);
  lastProbeAttemptAt = nowMs();
  if (!pullOnly && !attempt) lastAttemptAt = lastProbeAttemptAt;
  updateStatus();
  try {
    if (!await writes.settle() || (book && !await book.settle())) throw Error('本机保存失败，请重试');
    const changes = await invoke('sync_probe',{pullOnly});
    if (changes.notebook) {
      const notes = await notebook();
      if (!await notes.sync(pullOnly)) lastSyncError = notes.issue() || '记事本同步失败';
      else lastSyncError = '';
    } else {
      lastSyncError = '';
      await book?.checked();
    }
    for (const key of changes.months) await invoke('sync_month', {month: key,pullOnly});
    if (!lastSyncError) {
      confirmedRepo = snapshot.repo;
      lastCheckAt=nowMs();
      try { localStorage.setItem('rili.sync.lastCheck',String(lastCheckAt)); } catch {}
      if (!pullOnly) saveLastSyncAt(lastCheckAt);
    }
    await refresh();
    if (changes.notebook || changes.months.length) void ensureBackup();
  } catch (error) {
    lastSyncError = String(error);
  } finally {
    blockedAuth = /AUTH_REQUIRED|\b401\b|令牌失效/i.test(lastSyncError);
    if (schedule.enabled && !blockedAuth && attempt!==null && retryDelays[attempt] &&
        /网络|请求超时|无法连接 GitHub|HTTP 5\d\d|重新读取远端版本|error sending request|network|timed? out/i.test(lastSyncError)) {
      retrySync={pullOnly,attempt:attempt+1,at:nowMs()+retryDelays[attempt]};
    }
    syncing = false;
    updateStatus();
    maybeAutoSync();
  }
}
let statusAction = '';
function updateStatus() {
  const linked = Boolean(snapshot.repo && !snapshot.signedOut && !blockedAuth);
  $('account-action').disabled = $('manage-sync').disabled = !loaded || syncing;
  $('account-action').hidden = linked;
  $('account-action').textContent = snapshot.repo ? '重新登录 GitHub' : '使用 GitHub 登录并开启同步';
  $('account-state').textContent = linked ? 'GitHub · 已连接' : '云端同步';
  $('sync-connected').hidden = !linked;
  const manualSync = $('manual-sync');
  manualSync.disabled = !loaded || !snapshot.repo || syncing || !navigator.onLine;
  manualSync.textContent = syncing ? '正在同步…' : '立即同步';
  let scheduleText;
  if (!loaded) scheduleText = '正在读取同步状态';
  else if (snapshot.signedOut) scheduleText = '已退出登录，本机数据保留';
  else if (syncing) scheduleText = '正在与 GitHub 同步…';
  else if (!snapshot.repo) scheduleText = '当前仅存本机。登录后，计划和笔记将同步到私有仓库。';
  else if (blockedAuth) scheduleText = '授权已失效，请重新登录。';
  else if (!navigator.onLine) scheduleText = '离线保存中，联网后检查到期任务';
  else if (lastCheckAt) scheduleText = '上次同步检查 · ' + formatSyncTime(lastCheckAt);
  else scheduleText = schedule.enabled ? '有修改时才上传' : '自动同步已关闭';
  $('sync-schedule').textContent = scheduleText;
  const pending=(snapshot.pending || 0)+(snapshot.pendingNotes || 0);
  const detail=[];
  if (loaded && snapshot.repo) {
    if (lastSyncAt && lastSyncAt!==lastCheckAt) detail.push('上次双向同步 · '+formatSyncTime(lastSyncAt));
    if (pending) detail.push('待同步 · '+snapshot.pending+' 个日期，'+(snapshot.pendingNotes||0)+' 条笔记记录');
    else if (!writes.size && !snapshot.conflicts) detail.push('没有待上传的修改');
    if (snapshot.conflicts) detail.push(snapshot.conflicts+' 个日期有冲突');
    if (linked && !syncing) {
      const regular=Math.max(lastSyncAt,lastAttemptAt,schedule.reset)+schedule.minutes*60000;
      const due=retrySync ? Math.min(regular,retrySync.at) : regular;
      if (!schedule.enabled) detail.push('自动同步已关闭');
      else if (navigator.onLine && due>nowMs()) detail.push('下次检查 · '+formatSyncTime(due));
    }
  }
  $('sync-detail').textContent=detail.join('　');
  $('sync-detail').hidden=!detail.length;
  showError($('sync-error'), lastSyncError && !syncing ? lastSyncError.replace(/^AUTH_REQUIRED[:：]?\s*/, '') : '');
  let label, action = '', button = '', state = 'neutral';
  if (writes.failed) {
    label = '本机保存失败'; action = 'local'; button = '重试'; state = 'error';
  } else if (readError) {
    label = '读取本机月历失败'; action = 'read'; button = '重试'; state = 'error';
  } else if (!loaded) {
    label = '正在读取本机月历';
  } else if (writes.size) {
    label = '正在保存到本机'; state = 'busy';
  } else if (snapshot.signedOut) {
    label = '已存本机 · 已退出登录'; action = 'auth'; button = '登录 GitHub';
  } else if (blockedAuth) {
    label = '已存本机，待同步'; action = 'auth'; button = '重新连接 GitHub'; state = 'error';
  } else if (snapshot.conflicts) {
    label = snapshot.conflicts + ' 个日期有冲突'; action = 'conflict'; button = '查看冲突'; state = 'error';
  } else if (!navigator.onLine) {
    label = pending ? '离线 · 已存本机，待同步' : '离线 · 已存本机';
  } else if (lastSyncError && !syncing) {
    label = '同步失败，已存本机'; action = 'sync'; button = '重试'; state = 'error';
  } else if (syncing) {
    label = '正在同步'; state = 'busy';
  } else if (pending || snapshotWatermark < acknowledgement) {
    label = snapshot.repo ? '已存本机，待同步'+(pending?' · '+pending+' 项':'') : '已存本机';
  } else if (snapshot.repo && confirmedRepo === snapshot.repo) {
    label = '已同步'; state = 'ok';
  } else {
    label = '已存本机';
  }
  statusAction = action;
  if ($('status').textContent !== label) $('status').textContent = label;
  $('lamp').dataset.state = state;
  $('status').title=[scheduleText,...detail,lastSyncError,'点击查看同步详情'].filter(Boolean).join('\n');
  const previous=stepDay(today,-1);
  plans.carry(previous,view==='month' && month===today.slice(0,7) && !editor && !records.get(previous)?.conflict ? bodyFor(previous) : '');
  $('retry').hidden = !action;
  $('retry').textContent = button;
  $('full-status').textContent = label;
  const covered = hasHolidayYear((view === 'year' ? overviewMonth : month).slice(0, 4));
  $('hint').classList.toggle('coverage-note', !covered);
  let hint = view === 'year' ? '点击日期写计划' : '上下滚动翻月 · 点击日期写计划';
  if (editor) hint = 'Tab 后一天 · Shift + Tab 前一天';
  else if (view==='month' && [...cells.values()].some(c=>c.body)) hint = '拖动改期 · 右键安排提醒或重复 · 滚动翻月';
  $('hint').textContent = covered ? hint : '该年份仅标周末';
}

function mountMonth() {
  setCalendarSeason(month);
  const dates = monthDays(month);
  $('year').textContent = month.slice(0, 4) + ' 年';
  $('month').textContent = months[Number(month.slice(5)) - 1];
  $('days').style.setProperty('--weeks', dates.length / 7);
  const fragment = document.createDocumentFragment();
  cells.clear();
  for (const date of dates) {
    const el = document.createElement('div');
    el.className = 'day' + (date.slice(0, 7) !== month ? ' adjacent' : '');
    if (!date) {
      el.setAttribute('aria-hidden', 'true');
      fragment.append(el);
      continue;
    }
    el.dataset.date = date;
    const holiday = holidayFor(date);
    if (holiday) el.dataset.kind = holiday.kind;
    const weekday = localDate(date).getDay();
    el.classList.toggle('weekend', (weekday === 0 || weekday === 6) && holiday?.kind !== 'work');
    el.tabIndex = (date === today || (today.slice(0, 7) !== month && date === month + '-01')) ? 0 : -1;
    el.setAttribute('role', 'group');
    el.setAttribute('aria-label', dateLabel(date) + '计划' + (holiday ? '，' + holiday.detail : ''));
    el.innerHTML = '<div class="day-head"><span class="day-number"></span><span class="holiday-mark" hidden></span><button class="day-notes" tabindex="-1"></button><button class="conflict-flag" hidden>冲突</button></div><div class="day-content"><div class="preview"></div><button class="expand" hidden>展开全文</button></div>';
    const num = el.querySelector('.day-number');
    num.textContent = Number(date.slice(-2));
    if (holiday) {
      const mark = el.querySelector('.holiday-mark');
      mark.textContent = holiday.kind === 'holiday' ? holiday.label : (holiday.kind === 'work' ? '班' : '休');
      mark.title = holiday.detail;
      mark.hidden = false;
    }
    if (date === today) { num.classList.add('current'); el.setAttribute('aria-current', 'date'); }
    const cell = {
      date, el, area: el.querySelector('.day-content'), preview: el.querySelector('.preview'),
      expand: el.querySelector('.expand'), flag: el.querySelector('.conflict-flag'), body: undefined,
    };
    cells.set(date, cell);
    markNotes(cell);
    el.addEventListener('click', event => onCellClick(cell, event));
    el.addEventListener('keydown', event => {
      if (event.target !== el || event.isComposing || event.metaKey || event.ctrlKey || event.altKey) return;
      if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); activateDay(date); }
      else if (['ArrowLeft','ArrowRight','ArrowUp','ArrowDown'].includes(event.key)) {
        event.preventDefault();
        const step = {ArrowLeft:-1, ArrowRight:1, ArrowUp:-7, ArrowDown:7}[event.key];
        activateDay(stepDay(date, step));
      }
    });
    updateCell(cell);
    fragment.append(el);
  }
  $('days').replaceChildren(fragment);
  scheduleMeasure();
}
function renderPreview(cell, body, continuations) {
  cell.body = body;
  cell.continuations=continuations;
  cell.preview.replaceChildren(...continuations.map(agenda.continuation));
  if (!body) return;
  let offset = 0, ordinal = 0;
  const fragment = document.createDocumentFragment();
  for (const [index, raw] of body.replace(/\r\n?/g, '\n').split('\n').entries()) {
    const line = document.createElement('div');
    const {runs, list, task} = noteLine(raw);
    const plain = runs.map(run => run.insert).join('');
    ordinal = list === 'ordered' ? ordinal + 1 : 0;
    if (list) {
      line.dataset.list = list;
      line.dataset.marker = ordinal ? ordinal + '.' : '•';
    }
    line.className = 'preview-line';
    line.dataset.start = offset;
    if (task || plain.trim()) {
      line.classList.add('task');
      const check = document.createElement('button');
      check.className = 'check';
      check.dataset.line = index;
      check.setAttribute('role', 'checkbox');
      check.setAttribute('aria-checked', String(!!task && task[3] !== ' '));
      check.setAttribute('aria-label', (task && task[3] !== ' ' ? '标为未完成' : '标为完成') + ' · ' + (plain || '待办事项'));
      line.append(check);
    }
    const text = document.createElement('span');
    text.className = 'line-text';
    const item=timing(plain,task);
    const skip=item.days>1 ? item.prefix.length : 0;
    if (skip) {
      line.classList.add('span-start');
      line.title=plain;
      if (item.time) text.dataset.when=(item.remind?'⏰':'')+item.time;
    }
    text.dataset.start = offset+skip;
    previewText(text, skip?skipPrefix(runs,skip):runs);
    line.append(text);
    if (plain.trim()) plans.attach(line,{date:cell.date,body,index});
    fragment.append(line);
    offset += plain.length + 1;
  }
  cell.preview.append(fragment);
}
function updateCell(cell) {
  const current = editor?.date === cell.date ? editorBody(editor) : bodyFor(cell.date);
  const items=scheduled.continuing(cell.date);
  if (cell.body !== current || cell.continuations?.length!==items.length ||
      items.some((x,i)=>{
        const previous=cell.continuations[i];
        return x.date!==previous.date || x.body!==previous.body || x.index!==previous.index;
      })) {
    renderPreview(cell,current,items);
    scheduleMeasure();
    pageTurn.invalidateCache(cell.date.slice(0, 7));
  }
  cell.flag.hidden = !records.get(cell.date)?.conflict;
}
function scheduleMeasure() {
  if (measureFrame || view === 'year') return;
  measureFrame = requestAnimationFrame(() => {
    measureFrame = 0;
    if (view === 'year') return;
    for (const cell of cells.values()) {
      const fullHeight = cell.area.clientHeight;
      const inline = editor?.date === cell.date && editor.kind === 'inline' ? editor.field : null;
      const overflow = (cell.preview.scrollHeight > fullHeight + 1)
        || (inline && inline.scrollHeight > fullHeight + 1);
      cell.el.classList.toggle('overflow', !!overflow);
      cell.expand.hidden = !overflow;
    }
  });
}
function clickOffset(cell, event) {
  const line = event.target.closest('.preview-line');
  if (!line) return undefined;
  const text = line.querySelector('.line-text');
  const x = event.clientX, y = event.clientY;
  const pos = document.caretPositionFromPoint?.(x,y);
  const range = !pos && document.caretRangeFromPoint?.(x,y);
  const node = pos?.offsetNode ?? range?.startContainer;
  const start = Number(text.dataset.start);
  if (node?.nodeType === Node.TEXT_NODE && text.contains(node)) {
    return previewOffset(text, node, pos?.offset ?? range.startOffset);
  }
  return x <= text.getBoundingClientRect().left ? start : start + text.textContent.length;
}
function previewOffset(text, node, offset) {
  const range = document.createRange();
  range.selectNodeContents(text);
  range.setEnd(node, offset);
  return Number(text.dataset.start) + range.toString().length;
}
function previewSelection(cell) {
  const selection = getSelection();
  if (!selection.rangeCount || selection.isCollapsed) return;
  const range = selection.getRangeAt(0);
  function point(node, offset) {
    const element = node.nodeType === Node.TEXT_NODE ? node.parentElement : node;
    const text = element.closest('.line-text');
    if (text && cell.preview.contains(text)) return previewOffset(text, node, offset);
  }
  const from = point(range.startContainer, range.startOffset), to = point(range.endContainer, range.endOffset);
  if (from != null && to != null) return [from, to];
}
function onCellClick(cell, event) {
  if (!loaded || plans.busy() || agenda.busy() || event.target.closest('.inline-editor,.plan-grip,.continuation')) return;
  if (event.target.closest('.day-notes')) {
    afterComposition(() => showBook({date:cell.date, create:!bookDates.has(cell.date)}));
    return;
  }
  if (event.target.closest('.conflict-flag')) { afterComposition(() => openConflict(cell.date)); return; }
  if (event.target.closest('.expand')) { afterComposition(() => openFull(cell.date)); return; }
  const check = event.target.closest('.check');
  if (check) {
    pageTurn.cancel();
    afterComposition(() => {
      finishEditor();
      const before = cell.body;
      const body = toggleNoteTask(before, Number(check.dataset.line));
      if (body !== before && check.getAttribute('aria-checked') === 'false') celebrateCompletion(check);
      writes.edit(cell.date, before, body);
      updateCell(cell);
    });
    return;
  }
  const offset = knownDates.has(cell.date) ? (previewSelection(cell) ?? clickOffset(cell, event)) : undefined;
  afterComposition(() => activateDay(cell.date, offset));
}
function updateViewControls() {
  const annual = view === 'year';
  document.querySelector('main').dataset.view = view;
  const writing = view === 'book';
  $('month-sheet').hidden = annual || writing;
  $('book').hidden = !writing;
  document.querySelector('.navigation').hidden = writing;
  document.querySelector('.foot').hidden = writing;
  $('view-book').setAttribute('aria-pressed', String(writing));
  if (!writing) book?.leave();
  $('year-sheet').hidden = !annual;
  $('view-month').setAttribute('aria-pressed', String(view === 'month'));
  $('view-year').setAttribute('aria-pressed', String(annual));
  const previous = annual ? '上一年' : '上个月';
  const next = annual ? '下一年' : '下个月';
  $('prev').setAttribute('aria-label', previous);
  $('next').setAttribute('aria-label', next);
  $('prev').title = previous + '（⌘[）';
  $('next').title = next + '（⌘]）';
}
function showYear(year) {
  if (!/^\d{4}$/.test(year) || year === '0000') return;
  pageTurn.cancel();
  finishEditor();
  view = 'year';
  overviewMonth = year + overviewMonth.slice(4);
  setCalendarSeason(overviewMonth);
  updateViewControls();
  $('year').textContent = '年历';
  $('month').textContent = year + ' 年';
  mountYear($('year-sheet'), year, today, date => activateDay(date));
  updateStatus();
}
function switchMonth(next, turnDirection = 0, turnOpts = {}) {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(next) || next.startsWith('0000')) return;
  const previousMonth = month;
  const changedMonth = next !== month;
  if (!turnDirection) pageTurn.cancel();
  if (!changedMonth && view === 'month') return;
  const wasMonthView = view === 'month';
  finishEditor();
  month = next;
  view = 'month';
  updateViewControls();
  if (turnDirection && wasMonthView) {
    const style = $('turn-style').value;
    pageTurn.run(turnDirection, mountMonth, style, { ...turnOpts, fromMonth: previousMonth, toMonth: next });
    if (turnOpts.playSound !== false && !document.hidden && $('turn-sound').checked) {
      // A muted or unavailable audio output must never interrupt calendar navigation.
      invoke('play_paper_sound', {style}).catch(() => {
        if (style === 'curl') pageTurn.playFallbackSound(turnOpts.velocity ?? 2.2);
      });
    }
  } else mountMonth();
  updateStatus();
  if (changedMonth || !loaded) {
    void refresh();
    maybeAutoSync();
  }
}
function editorBody(state) {
  const value = state.note.value();
  return value === state.lastValue ? state.before : value;
}
function commit(state) {
  if (!state || state.composing) return;
  const body = editorBody(state);
  if (body === state.before) return;
  state.lastValue = body;
  writes.edit(state.date, state.before, body);
  state.before = body;
  const cell = cells.get(state.date);
  if (cell) updateCell(cell);
}
function finishEditor() {
  requestedEdit = null;
  const state = editor;
  if (!state || state.composing) return;
  state.note.flush();
  commit(state);
  editor = null;
  state.detach();
  state.note.destroy();
  const cell = cells.get(state.date);
  if (cell) {
    cell.el.classList.remove('editing');
    cell.preview.style.visibility = '';
    updateCell(cell);
  }
  scheduleMeasure();
  updateStatus();
}
function afterComposition(action) {
  if (!editor?.composing) { action(); return; }
  editor.afterComposition = action;
  editor.field.blur();
}
function editField(date, kind, host, source, selection) {
  const state = {date, kind, before: source, composing: false, afterComposition: null};
  const label = kind === 'full' ? '当日完整计划' : dateLabel(date) + '计划';
  const note = mountNoteEditor(host, source, label, () => commit(state));
  const field = note.field;
  Object.assign(state, {field, note, lastValue:note.value()});
  editor = state;
  const bindings = [];
  function listen(type, handler, capture = false) {
    field.addEventListener(type, handler, capture);
    bindings.push([type, handler, capture]);
  }
  state.detach = () => { for (const args of bindings) field.removeEventListener(...args); };
  listen('compositionstart', () => { state.composing = true; });
  listen('compositionend', () => {
    state.endingComposition = true;
    queueMicrotask(finishComposition);
  });
  function finishComposition() {
    if (state !== editor) return;
    state.composing = false;
    state.endingComposition = false;
    state.note.flush();
    commit(state);
    const next = state.afterComposition;
    if (next) setTimeout(() => {
      if (state !== editor || state.composing || state.afterComposition !== next) return;
      state.afterComposition = null;
      next();
    }, 0);
    else if (state.kind === 'inline' && document.activeElement !== field) deferBlur();
  }
  function deferBlur() {
    // WebKit can deliver the final composition/input after focusout. Keep the
    // original editor and its date alive through that sequence.
    setTimeout(() => {
      if (state === editor && !state.composing && !state.afterComposition && document.activeElement !== field && !note.bar.contains(document.activeElement)) finishEditor();
    }, 0);
  }
  if (kind === 'inline') {
    listen('blur', deferBlur);
    note.bar.addEventListener('focusout', deferBlur);
  }
  listen('keydown', event => {
    if (state.composing || event.isComposing || event.keyCode === 229) return;
    if (event.key === 'Tab' && !event.altKey && !event.ctrlKey && !event.metaKey) {
      event.preventDefault();
      if (kind === 'full') closeFull(false);
      activateDay(stepDay(date, event.shiftKey ? -1 : 1));
    } else if (event.key === 'Escape') {
      event.preventDefault();
      if (kind === 'full') closeFull();
      else { finishEditor(); cells.get(date)?.el.focus(); }
    }
  }, true);
  note.select(selection);
  updateStatus();
}
function activateDay(date, offset, seed) {
  pageTurn.cancel();
  if (editor?.kind === 'inline' && editor.date === date) {
    editor.field.focus({preventScroll:true});
    return;
  }
  finishEditor();
  switchMonth(date.slice(0, 7));
  const cell = cells.get(date);
  if (!cell) return;
  requestedEdit = null;
  if (!knownDates.has(date)) {
    requestedEdit = {date, offset, seed};
    cell.el.focus({preventScroll:true});
    return;
  }
  const body = seed ?? bodyFor(date);
  const selection = typeof offset === 'number' ? [offset, offset] : offset;
  cell.el.classList.add('editing');
  cell.preview.style.visibility = 'hidden';
  const field = document.createElement('div');
  field.className = 'inline-editor';
  cell.area.insertBefore(field, cell.expand);
  editField(date, 'inline', field, body, selection);
  updateCell(cell);
  scheduleMeasure();
}
function openFull(date) {
  pageTurn.cancel();
  const active = editor?.date === date ? editor : null;
  active?.note.flush();
  const body = active ? editorBody(active) : bodyFor(date);
  const selection = active?.note.selection();
  finishEditor();
  switchMonth(date.slice(0, 7));
  $('full-title').textContent = dateLabel(date);
  $('full-spans').replaceChildren(...scheduled.continuing(date).map(agenda.continuation));
  $('full').showModal();
  const host = document.createElement('div');
  $('full-text').append(host);
  editField(date, 'full', host, body, selection);
}
function closeFull(returnToCell = true) {
  if (editor?.kind !== 'full') return;
  const {date} = editor;
  editor.note.flush();
  const body = editorBody(editor);
  const selection = editor.note.selection();
  finishEditor();
  $('full').close();
  if (returnToCell) activateDay(date, selection, body);
}

async function connected(signedOut = false) {
  if (signedOut) {
    snapshot.signedOut = true;
    startupPending = false;
  }
  $('connection').close();
  if ($('preferences').open && !signedOut) $('preferences').close();
  blockedAuth = signedOut;
  confirmedRepo = '';
  lastSyncError = '';
  clearTimeout(syncTimer);
  if (signedOut) updateStatus();
  if (await refresh() && !signedOut) { scheduleReady = true; void runSync(); }
}
const login = githubLogin({invoke, connected, busy: value => { connecting = value; }});
function openConnection(quick = false) {
  if (!loaded || syncing || connecting) return;
  finishEditor();
  $('repository').value = snapshot.repo || snapshot.suggestedRepo || '';
  $('repository').readOnly = Boolean(snapshot.repo);
  $('access-token').value = '';
  $('connect-submit').textContent = snapshot.repo ? '更新凭据' : '连接仓库';
  showError($('connect-error'), '');
  $('connection').showModal();
  login.open(snapshot, quick);
}
$('connect-form').addEventListener('submit', async event => {
  event.preventDefault();
  if (connecting || $('github-manual').hidden) return;
  const repo = $('repository').value.trim();
  const token = $('access-token').value.trim();
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) {
    showError($('connect-error'), '请按「用户名/仓库名」填写仓库。'); return;
  }
  if (!token) { showError($('connect-error'), '请填写细粒度访问令牌。'); return; }
  connecting = true;
  $('connect-submit').disabled = true;
  $('connect-submit').textContent = '正在连接…';
  showError($('connect-error'), '');
  try {
    await invoke('connect_repo', {repo, token});
    $('access-token').value = '';
    await connected();
  } catch (error) {
    showError($('connect-error'), String(error).replaceAll(token, '••••').replace(/^AUTH_REQUIRED[:：]?\s*/, ''));
  } finally {
    $('connect-submit').disabled = false;
    $('connect-submit').textContent = snapshot.repo ? '更新凭据' : '连接仓库';
    connecting = false;
  }
});
$('connection').addEventListener('close', () => {
  $('access-token').value = '';
  if (!connecting) maybeAutoSync();
});

function showVersions(day) {
  $('local-version').textContent = day.body || '（空白）';
  $('remote-version').textContent = day.conflict.remote || '（空白）';
}
async function openConflict(date) {
  finishEditor();
  await writes.settle();
  if (writes.draft(date) !== undefined || !(await refresh())) return;
  const day = records.get(date);
  if (!day?.conflict) return;
  switchMonth(date.slice(0, 7));
  conflictView = {date, local: day.body, remote: day.conflict.remote, sha: day.conflict.sha, revision: day.revision};
  $('conflict-date').textContent = dateLabel(date) + '的两个版本需要合并。';
  showVersions(day);
  $('merge-text').value = day.body;
  showError($('merge-error'), '');
  $('conflict').showModal();
}
$('use-local').addEventListener('click', () => { $('merge-text').value = conflictView.local; });
$('use-remote').addEventListener('click', () => { $('merge-text').value = conflictView.remote; });
$('resolve').addEventListener('click', async () => {
  if (!conflictView || workingOnConflict) return;
  workingOnConflict = true;
  const controls = $('conflict').querySelectorAll('button, textarea');
  for (const control of controls) control.disabled = true;
  try {
    const {date, revision, sha} = conflictView;
    await invoke('resolve_day', {date, body: $('merge-text').value, remoteSha: sha, revision});
    $('conflict').close();
    conflictView = null;
    await refresh();
  } catch (error) {
    await refresh();
    const day = records.get(conflictView.date);
    if (day?.conflict && (day.revision !== conflictView.revision || day.conflict.sha !== conflictView.sha)) {
      conflictView = {date: day.date, local: day.body, remote: day.conflict.remote, sha: day.conflict.sha, revision: day.revision};
      showVersions(day);
      showError($('merge-error'), '版本已更新。请对照上方最新内容，检查合并结果后再确认。');
    } else {
      showError($('merge-error'), String(error));
    }
  } finally {
    for (const control of controls) control.disabled = false;
    workingOnConflict = false;
  }
});
function closeDialog(dialog) {
  if (dialog.id === 'full') afterComposition(closeFull);
  else if (dialog.id === 'agenda' && !agenda.busy()) dialog.close();
  else if (dialog.id === 'plan-actions' && !plans.busy()) dialog.close();
  else if (dialog.id === 'carry-dialog' && !plans.busy()) dialog.close();
  else if (dialog.id === 'preferences' && !updates.installing()) dialog.close();
  else if (dialog.id === 'connection' && !connecting) dialog.close();
  else if (dialog.id === 'conflict' && !workingOnConflict) { dialog.close(); conflictView = null; }
}
for (const dialog of document.querySelectorAll('dialog')) {
  dialog.addEventListener('cancel', event => {
    event.preventDefault();
    if (!editor?.composing) closeDialog(dialog);
  });
  for (const button of dialog.querySelectorAll('[data-close]')) {
    button.addEventListener('click', () => closeDialog(dialog));
  }
}
$('status').onclick=()=>$('settings').click();
$('alarm-warning').onclick=()=>{$('settings').click();$('alarm-error').scrollIntoView({block:'center'});};
$('settings').addEventListener('click', () => afterComposition(() => {
  pageTurn.cancel();
  finishEditor();
  updateStatus();
  $('preferences').showModal();
  $('preferences').scrollTop = 0;
}));
$('account-action').addEventListener('click', () => openConnection(true));
$('manage-sync').addEventListener('click', () => openConnection());
$('manual-sync').addEventListener('click', () => {
  if (!loaded || !snapshot.repo || syncing || !navigator.onLine) return;
  if (blockedAuth || snapshot.signedOut) { openConnection(); return; }
  lastSyncError = '';
  void runSync();
});
$('choose-background').addEventListener('click', () => $('background-image').click());
function movePeriod(direction, animate = false) {
  if (view === 'year') showYear(String(Number(overviewMonth.slice(0, 4)) + direction).padStart(4, '0'));
  else switchMonth(stepMonth(month, direction), animate ? direction : 0, { playSound: false });
}
async function refreshPanel() {
  const start = dateKey(new Date());
  const end = stepDay(start,1);
  try {
    const snapshot = await invoke('snapshot',{start,end});
    const index=scheduleIndex(snapshot.scheduled??snapshot.days);
    const plans = day => {
      const body = writes.draft(day) ?? snapshot.days.find(d => d.date === day)?.body ?? '';
      const lines = body.split(/\r?\n/).filter(l => l.trim()).map(raw => {
        const {task,runs} = noteLine(raw);
        const mark = task ? (/\[x\]/i.test(task) ? '☑' : '☐') : '·';
        return mark + '  ' + runs.map(r => r.insert).join('').slice(0,38);
      });
      lines.unshift(...index.continuing(day).map(item=>(item.done?'☑ ':'↳ ')+item.title.slice(0,38)));
      return lines.length > 3 ? [...lines.slice(0,2),'还有 '+(lines.length-2)+' 条计划'].join('\n') : lines.join('\n') || '尚无计划，点击添加';
    };
    await invoke('panel_data',{today:plans(start),tomorrow:plans(end)});
  } catch {
    await invoke('panel_data',{today:'暂时无法读取',tomorrow:'暂时无法读取'});
  }
}

function navigate(command, animate = false) {
  if (command === 'panel-refresh') { void refreshPanel(); return; }
  if (editor?.endingComposition) { queueMicrotask(() => navigate(command, animate)); return; }
  if (command === 'search-notes' && document.querySelector('.finder[open]')) {
    const input = document.querySelector('.finder[open] input');
    input.focus();
    input.select();
    return;
  }
  if (document.querySelector('dialog[open]') || editor?.composing) return;
  if (!animate) pageTurn.cancel();
  if (command==='view-agenda') {updateToday();void agenda.open();return;}
  if (command === 'panel-today' || command === 'panel-tomorrow') {
    activateDay(stepDay(dateKey(new Date()),command === 'panel-today' ? 0 : 1));
    return;
  }
  if (command === 'search-notes') {
    finishEditor();
    void notebook().then(instance => {
      if (!document.querySelector('dialog[open]')) instance.search(writes.settle());
    });
    return;
  }
  if (command === 'view-book' || command === 'new-note') {
    void showBook({create:command === 'new-note'});
    return;
  }
  if (view === 'book' && (command === 'prev' || command === 'next')) return;
  if (command === 'view-year' && view !== 'year') {
    overviewMonth = month;
    showYear(month.slice(0, 4));
    $('view-year').focus({preventScroll: true});
  } else if (command === 'view-month' && view !== 'month') {
    switchMonth(view === 'book' ? month : overviewMonth);
    $('view-month').focus({preventScroll: true});
  } else if (command === 'prev' || command === 'next') {
    movePeriod(command === 'prev' ? -1 : 1, animate);
  }
}
$('global-search').onclick = () => afterComposition(() => navigate('search-notes'));
for (const id of ['prev', 'next', 'view-month', 'view-year', 'view-book','view-agenda']) {
  $(id).addEventListener('click', () => afterComposition(() => navigate(id, id === 'prev' || id === 'next')));
}
// AppKit owns key equivalents in the desktop app, including when a text field has focus.
if (!window.__TAURI_INTERNALS__) {
  window.addEventListener('keydown', event => {
    if (!event.metaKey || event.altKey || event.ctrlKey || event.shiftKey || event.defaultPrevented || event.isComposing) return;
    const command = {Digit4:'view-agenda', Digit3:'view-book', KeyN:'new-note', KeyK:'search-notes', Digit1: 'view-month', Digit2: 'view-year', BracketLeft: 'prev', BracketRight: 'next'}[event.code]
      || {'4':'view-agenda','3':'view-book', '1': 'view-month', '2': 'view-year', '[': 'prev', ']': 'next'}[event.key];
    if (!command) return;
    event.preventDefault();
    if (!event.repeat) navigate(command);
  });
}
bindMonthWheel($('month-sheet'), {
  canNavigate: () => !plans.dragging() && view === 'month' && !editor?.composing && !document.querySelector('dialog[open]'),
  onStep: direction => switchMonth(stepMonth(month, direction), direction, { playSound: true }),
});
$('today').addEventListener('click', () => afterComposition(() => {
  const now = dateKey(new Date());
  finishEditor();
  if (view === 'year') {
    today = now;
    overviewMonth = now.slice(0, 7);
    showYear(now.slice(0, 4));
    $('year-sheet').querySelector('[aria-current="date"]')?.focus();
    return;
  }
  if (today !== now) { today = now; mountMonth(); }
  const targetMonth = today.slice(0, 7);
  const dir = targetMonth === month ? 0 : (targetMonth > month ? 1 : -1);
  switchMonth(targetMonth, dir, { playSound: false });
  cells.get(today)?.el.focus({preventScroll: true});
}));
$('retry').addEventListener('click', async () => {
  if (statusAction === 'local') { writes.retry(); await writes.settle(); }
  else if (statusAction === 'read') { if (await refresh()) maybeAutoSync(!scheduleReady); }
  else if (statusAction === 'auth') afterComposition(openConnection);
  else if (statusAction === 'sync') void runSync();
  else if (statusAction === 'conflict') {
    const date = [...conflictedDates].sort()[0];
    if (date) afterComposition(() => openConflict(date));
  }
});
let midnightTimer;
function updateToday() {
  const time = new Date();
  const now = dateKey(time);
  if (today !== now) {
    const oldMonth = today.slice(0, 7);
    void ensureBackup();
    today = now;
    scheduleRead();
    if (view === 'year') {
      if (overviewMonth === oldMonth) overviewMonth = now.slice(0, 7);
      showYear(overviewMonth.slice(0, 4));
    } else if (view === 'month' && month === oldMonth && now.slice(0, 7) !== month && !editor && !document.querySelector('dialog[open]')) {
      switchMonth(now.slice(0, 7));
    }
    for (const cell of cells.values()) {
      const current = cell.date === now;
      cell.el.querySelector('.day-number').classList.toggle('current', current);
      if (current) cell.el.setAttribute('aria-current', 'date');
      else cell.el.removeAttribute('aria-current');
    }
  }
  const next = new Date(time);
  next.setHours(24, 0, 0, 0);
  clearTimeout(midnightTimer);
  midnightTimer = setTimeout(updateToday, Math.max(100, next - time + 25));
}
function resume() {
  updateToday();
  if (readError) refresh().then(ok => { if (ok) maybeAutoSync(!scheduleReady); });
  else { updateStatus(); maybeAutoSync(); }
}
function returnToCalendar(wake=false) {
  const now=nowMs();
  if (schedule.enabled && schedule.resume && (wake || awayAt!==null && now-awayAt>=resumeCooldown)) {
    resumePending=true;
  }
  if (!wake) awayAt=null;
  resume();
}
function leaveCalendar() { awayAt ??= nowMs(); }
window.addEventListener('online', resume);
window.addEventListener('blur',leaveCalendar);
window.addEventListener('focus',()=>{ if (!document.hidden) returnToCalendar(); });
window.addEventListener('offline', updateStatus);
document.addEventListener('visibilitychange',()=>{ if (document.hidden) leaveCalendar(); else returnToCalendar(); });
new ResizeObserver(scheduleMeasure).observe($('days'));
document.fonts.ready.then(scheduleMeasure);

window.riliHide = async () => {
  await book?.lock();
  await window.riliPrepareClose();
};
window.riliPrepareClose = async () => {
  if (editor?.composing) {
    const input = editor.field;
    const ended = new Promise(resolve => {
      const finish = () => { clearTimeout(timer); input.removeEventListener('compositionend', finish); resolve(); };
      const timer = setTimeout(finish, 600);
      input.addEventListener('compositionend', finish, {once:true});
    });
    input.blur();
    await ended;
    if (editor?.composing) return false;
  }
  editor?.note.flush();
  commit(editor);
  if (workingOnConflict || connecting || plans.busy() || agenda.busy() || updates.installing()) return false;
  if (book && !await book.settle()) return false;
  await appearance.settle();
  if (!await writes.settle()) return false;
  if ($('plan-notifications').checked) await refresh();
  await reminders.settle();
  return true;
};
let backupDay = '', backupKeys = [], backingUp;
async function ensureBackup(manual = false) {
  const date = dateKey(new Date());
  if (!manual && backupDay === date) return;
  if (backingUp) {
    await backingUp;
    if (!manual && backupDay === date) return;
  }
  backingUp = (async () => {
    try {
      const keys = await invoke('backup_run',{manual}) || [];
      backupKeys = keys;
      if (keys.includes(date)) backupDay = date;
      $('backup-status').textContent = keys.length ? '最近备份 '+keys[0].replace('-manual',' · 手动')+'，保留 30 天' : '写入第一条记录后自动备份';
      showError($('backup-error'),'');
    } catch (error) {
      showError($('backup-error'),'本机备份失败，'+String(error));
    }
  })();
  await backingUp;
  backingUp = null;
}
$('backup-now').onclick = async () => {
  $('backup-now').disabled = true;
  try {
    if (!await writes.settle() || (book && !await book.settle())) throw Error('请先重试本机保存');
    await ensureBackup(true);
  } catch (error) { showError($('backup-error'),String(error)); }
  finally { $('backup-now').disabled = false; }
};
$('backup-restore').onclick = async () => {
  $('backup-restore').disabled = true;
  try {
    await ensureBackup();
    if (!backupKeys.length) throw Error('还没有可用的本机备份');
    await (await notebook()).restore(backupKeys);
  } catch (error) { showError($('backup-error'),String(error)); }
  finally { $('backup-restore').disabled = false; }
};

mountMonth();
updateToday();
async function initialize() {
  try {
    await window.__TAURI__.event.listen('calendar-navigate', event => {
      if (event.payload==='sync-wake') returnToCalendar(true);
      else navigate(event.payload);
    });
    await window.__TAURI__.event.listen('book-changed', () => {scheduleRead();return notebook().then(b => b.external());});
    await window.__TAURI__.event.listen('book-error', e => showError($('shortcut-error'), e.payload));
    await window.__TAURI__.event.listen('calendar-changed', scheduleRead);
  }
  catch { /* The initial read also reports a missing desktop connection. */ }
  if (await refresh()) {
    await ensureBackup();
    maybeAutoSync(true);
  }
}
// macOS normally dispatches the Carbon hot key. A key event delivered
// directly to the WebView should open the same singleton instead of typing.
window.addEventListener('keydown', event => {
  if (!event.altKey || event.ctrlKey || event.shiftKey || event.isComposing || event.repeat) return;
  const searchKey = {1:'KeyK',2:'KeyF'}[$('search-shortcut').value];
  if (event.metaKey && searchKey && event.code === searchKey) {
    event.preventDefault();
    navigate('search-notes');
    return;
  }
  const choice = $('jot-shortcut').value;
  const key = {1:'Space',2:'KeyN',3:'KeyJ'}[choice];
  if (!key || key !== event.code || event.metaKey !== (choice !== '1')) return;
  event.preventDefault();
  void invoke('book_panel',{id:null}).catch(error => showError($('shortcut-error'),String(error)));
},true);
$('test-reminder').onclick = async () => {
  $('test-reminder').disabled = true;
  const state = $('reminder-state');
  state.textContent = '等待系统送达…';
  try {
    await invoke('test_reminder');
    state.textContent = '测试通知已送达通知中心';
  } catch (error) {
    state.textContent = String(error);
  } finally {
    $('test-reminder').disabled = false;
  }
};

async function shortcut() {
  const choice = $('jot-shortcut').value;
  localStorage.setItem('jot-shortcut', choice);
  try {
    await invoke('book_shortcut', {choice:Number(choice)});
    showError($('shortcut-error'), '');
  } catch (error) { showError($('shortcut-error'), String(error)); }
}
$('jot-shortcut').value = localStorage.getItem('jot-shortcut') || '1';
$('jot-shortcut').onchange = shortcut;
const lockDelay = $('lock-delay');
const savedLockDelay = localStorage.getItem('lock-delay');
if ([...lockDelay.options].some(option => option.value === savedLockDelay)) lockDelay.value = savedLockDelay;
lockDelay.onchange = () => localStorage.setItem('lock-delay', lockDelay.value);
async function configurePanel() {
  const enabled = $('menu-panel').checked;
  const shortcut = Number($('search-shortcut').value);
  localStorage.setItem('menu-panel',String(enabled));
  localStorage.setItem('search-shortcut',String(shortcut));
  try {
    await invoke('panel_config',{enabled,shortcut});
    showError($('panel-error'),'');
  } catch (error) { showError($('panel-error'),String(error)); }
}
$('menu-panel').checked = localStorage.getItem('menu-panel') !== 'false';
$('search-shortcut').value = localStorage.getItem('search-shortcut') || '1';
$('menu-panel').onchange = $('search-shortcut').onchange = configurePanel;
void configurePanel();
void shortcut();
void initialize().then(async () => {
  await refreshLinks();
}).catch(console.error);
