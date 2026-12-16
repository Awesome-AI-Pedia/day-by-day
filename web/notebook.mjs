import {dateKey} from './calendar.mjs';
import {icon} from './book-icons.mjs';
import {el, action, field, ask, choose, saveMarkdown} from './book-ui.mjs';
import {BookStore, checkpoint, fresh, summary, markdown} from './book-store.mjs';
import {globalSearch, highlight, searchDays} from './book-search.mjs';
import {vaultControls} from './book-vault.mjs';

const layouts = [['list','列表','List'],['cards','卡片墙','LayoutGrid']];
const papers = [['white','纯白纸'],['warm','暖黄信纸'],['green','护眼绿'],['lined','横线纸'],['grid','方格纸'],['night','深色纸']];
const sections = [['all','全部笔记','Notebook'],['pinned','置顶','Pin'],['favorite','收藏','Star']];
const extraSections = [['recent','最近编辑','Clock3'],['inbox','未分类','Inbox'],['trash','最近删除','Trash2']];
const templates = [
  ['会议纪要','## 参会人\n\n## 讨论要点\n\n- \n\n## 决定与行动\n\n- [ ] '],
  ['读书笔记','## 书名与作者\n\n## 摘录\n\n> \n\n## 我的思考\n\n'],
  ['旅行计划','## 行程\n\n## 出发前\n\n- [ ] 交通\n- [ ] 住宿\n- [ ] 行李'],
  ['每日复盘','## 今天做了什么\n\n## 收获\n\n## 明天的计划\n\n- [ ] ']
];
const previewCache = new WeakMap();
function preview(note) {
  const previous = previewCache.get(note);
  if (previous?.source === note.body) return previous.text;
  const text = summary(note.body);
  previewCache.set(note,{source:note.body,text});
  return text;
}
const label = n => n.title || preview(n).slice(0, 38) || '无标题笔记';
const stamp = t => new Date(t).toLocaleString('zh-CN',{month:'short',day:'numeric',hour:'2-digit',minute:'2-digit'});
const tagsOf = n => n.tags.split(/[\s,#，]+/).filter(Boolean);

function dropTarget(btn, move) {
  btn.ondragover = e => { if (e.dataTransfer.types.includes('application/x-note')) e.preventDefault(); };
  btn.ondrop = e => {
    const id = e.dataTransfer.getData('application/x-note');
    if (!id) return;
    e.preventDefault();
    move(id);
  };
}
export function createNotebook(root,{invoke,repo,goToDate,openNote,refreshLinks,schedulePlan}) {
  let filter = 'all', date = '', query = '', days = [], active, editor, editorTicket = 0;
  let layout = localStorage.getItem('book-layout') === 'cards' ? 'cards' : 'list';
  let syncTask, initialized = false, listTimer, searchTimer, noticeTimer;
  let visibleCount = 100, linkedOnly = false;
  let focusMode = false, collapsed = false, syncIssue = '', loaded = false;
  let createBookEditor;
  const store = new BookStore(invoke, saved);
  const all = () => [...store.notes.values()];
  const notes = () => all().filter(n => !n.kind);
  const folders = () => all().filter(n => n.kind === 'folder' && !n.deleted);
  const isVault = () => filter === 'vault';
  const side = el('aside','bk-side');
  const center = el('div','bk-matches');
  const list = el('div','bk-results');
  const paper = el('article','bk-paper');
  const toolbar = el('div','bk-toolbar');
  const search = field('搜索笔记与计划','search');
  const status = el('button','bk-sync','本机记事本');
  const notice = el('div','bk-notice');
  notice.setAttribute('role','status');
  notice.hidden = true;
  root.append(side,center,paper,notice);
  const vault = vaultControls({store,invoke,report,onLock:locked,beforeCreate:async () => {
    if (repo()) {
      if (!navigator.onLine || !await sync()) throw Error('首次创建前，请先联网同步，确认其他 Mac 上是否已有私密空间');
    }
  }});
  function report(error) {
    notice.hidden = false;
    notice.textContent = String(error).replace(/^Error: /,'');
    clearTimeout(noticeTimer);
    noticeTimer = setTimeout(() => notice.hidden = true,6500);
  }
  function saved(state,error) {
    if (state === 'damaged') { report('已跳过损坏的笔记，原文件保留在 notes/' + error + '.md'); return; }
    if (state === 'conflict') {
      report('另一窗口也修改了这篇笔记，已为当前修改保留副本');
      void reload().catch(report);
      return;
    }
    if (state === 'error') { status.textContent = '保存失败 · 重试'; report(error); return; }
    if (state === 'dirty') { status.textContent = '正在保存…'; return; }
    status.textContent = repo() ? '已存本机 · 待同步' : '已存本机';
    void refreshLinks().catch(report);
  }
  async function settle() {
    try { await store.flush(); return true; }
    catch (e) { report(e); return false; }
  }
  async function reload() {
    await store.flush();
    await store.read();
    loaded = true;
    const incoming = store.notes.get(active?.id);
    if (active && active !== incoming) select(incoming);
    if (initialized) draw();
  }
  async function checked() {
    const pending = await invoke('notebook_pending');
    if (!syncIssue && repo()) status.textContent = pending ? '已存本机 · 待同步' : '已同步';
  }
  async function sync() {
    if (syncTask) return syncTask;
    if (!repo() || !navigator.onLine) {
      status.textContent = repo() ? '离线 · 已存本机' : '仅存本机';
      return false;
    }
    syncTask = (async () => {
      try {
        await store.flush();
        status.textContent = '正在同步…';
        await invoke('notebook_sync');
        if (initialized) await reload();
        await refreshLinks();
        syncIssue = '';
        await checked();
        return true;
      } catch (error) {
        syncIssue = String(error);
        status.textContent = '同步失败 · 查看';
        if (initialized) await reload().catch(report);
        return false;
      } finally { syncTask = null; }
    })();
    return syncTask;
  }
  status.onclick = async () => {
    try {
      if (!await settle()) return;
      const parts = syncIssue.split(' ');
      if (parts[0] === 'NOTE_PRIVACY_CONFLICT') {
        const [,id,remoteSha] = parts;
        if (!await ask('私密版本冲突',[],'用加密版本覆盖','仓库中的普通版本已被其他设备更新。确认使用本机加密版本覆盖该文件？原内容仍可从 Git 历史找回。')) return;
        await invoke('notebook_resolve',{id,rev:store.revisions.get(id),remoteSha});
      } else if (parts[0] === 'NOTE_ENCRYPT_FIRST') {
        const note = store.notes.get(parts[1]);
        if (note) await privacy(note);
      } else if (syncIssue) {
        if (!await ask('同步未完成',[],'重试',syncIssue)) return;
      } else if (!repo()) report('可在设置中连接 GitHub 私有仓库');
      await sync();
    } catch (error) { report(error); }
  };
  function locked() {
    if (active?.private) select();
    if (isVault()) filter = 'all';
    resetSearch();
    draw();
  }
  async function privacy(n) {
    if (!n.private && await invoke('book_panel_open',{id:n.id})) {
      report('请先关闭这篇笔记的置顶窗口，再移入私密空间');
      return;
    }
    if (!n.private && !await vault.unlock()) return;
    const approved = await ask(n.private ? '移出私密空间' : '移入私密空间', [],
      n.private ? '转为普通笔记' : '加密保存',
      n.private ? '笔记和历史版本将以明文保存在本机和已连接的仓库。' :
      '标题、正文、历史及附件会一起加密。此前保存的明文可能仍存在于 Git 历史、旧数据库或备份中。');
    if (!approved || !store.unlocked || store.notes.get(n.id) !== n) return;
    if (!await settle() || !store.unlocked || store.notes.get(n.id) !== n) return;
    n.private = !n.private;
    n.folder = '';
    store.edit(n);
    if (n.reminder && n.private) {
      n.reminder = '';
      await invoke('book_remind',{id:n.id,seconds:0}).catch(report);
    }
    await settle();
    filter = n.private ? 'vault' : 'all';
    resetSearch();
    select(n);
    draw();
  }
  function resetSearch() {
    query = search.value = date = '';
    visibleCount = 100;
    linkedOnly = false;
    days = [];
    clearTimeout(searchTimer);
  }
  function switchFilter(key) {
    filter = key;
    resetSearch();
    setFocus(false);
    select();
    draw();
  }
  function add(fields = {}) {
    if (!loaded || (isVault() && !store.unlocked)) return;
    const folder = folders().find(f => f.id === filter)?.id || '';
    const note = fresh({folder,private:isVault(),date,...fields});
    if (!folder && !isVault()) filter = 'all';
    resetSearch();
    store.edit(note);
    select(note,true);
    draw();
  }
  async function newFolder(parent = '') {
    const result = await ask('新建文件夹',[['title','文件夹名称','text',''],['parent','所在位置','select',parent,
      [['','顶层'],...folders().map(f => [f.id,f.title])]]],'创建');
    if (!result?.title.trim()) return;
    const f = fresh({kind:'folder',title:result.title.trim(),folder:result.parent});
    store.edit(f);
    switchFilter(f.id);
  }
  async function editFolder(f,anchor) {
    const choice = await choose(f.title,[['rename','重命名','PenLine'],['child','新建子文件夹','FolderPlus'],['remove','移除文件夹','Trash2']],anchor);
    if (choice === 'child') return newFolder(f.id);
    if (choice === 'rename') {
      const v = await ask('重命名',[['title','文件夹名称','text',f.title]]);
      if (v?.title.trim()) { f.title = v.title.trim(); store.edit(f); draw(); }
    }
    if (choice === 'remove' && await ask('移除文件夹',[],'移除','下属笔记和文件夹会移到上一级。')) {
      for (const child of all().filter(n => n.folder === f.id)) { child.folder = f.folder; store.edit(child); }
      f.deleted = true;
      store.edit(f);
      switchFilter('all');
    }
  }
  function move(id, folder) {
    const n = store.notes.get(id);
    if (!n || n.private || n.deleted) return;
    n.folder = folder;
    store.edit(n);
    draw();
  }
  async function sidebarMenu(anchor) {
    const entries = [...extraSections,['template','从模板新建','Layers'],['jot','随手记','NotebookPen']];
    if (store.unlocked) entries.push(['touch','启用 Touch ID','Fingerprint']);
    const choice = await choose('更多',entries,anchor);
    if (!choice) return;
    if (choice === 'template') return template();
    if (choice === 'jot') return invoke('book_panel',{id:null}).catch(report);
    if (choice === 'touch') return vault.enableTouch();
    switchFilter(choice);
  }
  function drawSide() {
    const create = action('PenLine',isVault() ? '新建私密笔记' : '新建笔记',() => add(),true);
    create.classList.add('bk-create');
    const tools = el('div','bk-new');
    tools.append(create);
    side.replaceChildren(tools);
    const area = el('div','bk-folders');
    side.append(area);
    const item = (key,name,symbol,depth = 0) => {
      const btn = action(symbol,name,async () => {
        if (key === 'vault' && !await vault.unlock()) return;
        switchFilter(key);
      },true);
      btn.classList.add('bk-nav');
      btn.style.paddingLeft = (10 + depth * 13) + 'px';
      btn.setAttribute('aria-pressed',String(key === filter));
      if (key === 'all') dropTarget(btn,id => move(id,''));
      area.append(btn);
      return btn;
    };
    for (const args of sections) item(...args);
    const secure = item('vault','私密空间',store.unlocked ? 'LockKeyholeOpen' : 'LockKeyhole');
    if (store.unlocked) {
      const row = el('div','bk-vault-row');
      secure.replaceWith(row);
      row.append(secure,action('LockKeyhole','立即上锁',vault.lock));
    }
    const heading = el('div','bk-caption','文件夹');
    heading.append(action('FolderPlus','新建文件夹',() => newFolder()));
    area.append(heading);
    const tree = folders().sort((a,b) => (a.order || 0)-(b.order || 0) || a.created-b.created);
    const visited = new Set();
    function branch(parent,depth) {
      for (const f of tree.filter(f => f.folder === parent)) {
        if (visited.has(f.id)) continue;
        visited.add(f.id);
        const button = item(f.id,f.title,'Folder',Math.min(depth,5));
        const row = el('div','bk-tree');
        button.replaceWith(row);
        const more = action('Ellipsis','管理文件夹',e => editFolder(f,e.currentTarget));
        row.append(button,more);
        dropTarget(button,id => move(id,f.id));
        button.draggable = true;
        button.ondragstart = e => e.dataTransfer.setData('application/x-folder',f.id);
        row.ondragover = e => { if (e.dataTransfer.types.includes('application/x-folder')) e.preventDefault(); };
        row.ondrop = e => {
          const from = tree.find(node => node.id === e.dataTransfer.getData('application/x-folder'));
          if (!from || from === f || from.folder !== parent) return;
          const siblings = tree.filter(node => node.folder === parent && node !== from);
          siblings.splice(siblings.indexOf(f),0,from);
          siblings.forEach((node,i) => { node.order = i+1; store.edit(node); });
          drawSide();
        };
        branch(f.id,depth+1);
      }
    }
    branch('',0);
    const tags = new Set(notes().filter(n => !n.deleted && !n.private).flatMap(tagsOf));
    if (tags.size) area.append(el('div','bk-caption','标签'));
    for (const tag of tags) item('#'+tag,tag,'Tags');
    const current = extraSections.find(([key]) => key === filter);
    const more = action('Ellipsis','更多',e => sidebarMenu(e.currentTarget),true);
    more.classList.add('bk-more');
    more.setAttribute('aria-haspopup','dialog');
    if (current) more.append(el('small','',current[1]));
    const foot = el('div','bk-foot');
    foot.append(icon('Cloud'),status);
    side.append(more,foot);
  }

  async function template() {
    const saved = all().filter(n => n.kind === 'template' && !n.deleted && n.private === isVault());
    const entries = [...templates.map(([title],i) => [i,title,'FileText']), ...saved.map(n => [n.id,n.title,'FileText'])];
    const key = await choose('选择模板',entries);
    if (key === null) return;
    const custom = saved.find(n => n.id === key);
    const [title,body] = custom ? [custom.title,custom.body] : templates[key];
    add({title,body});
  }
  function matches(n) {
    if (filter === 'trash') return !!n.deleted;
    if (n.deleted || n.private && !isVault()) return false;
    if (date && n.date !== date && (linkedOnly || dateKey(new Date(n.updated)) !== date)) return false;
    if (query && ![n.title,n.tags,preview(n)].join(' ').toLowerCase().includes(query.toLowerCase())) return false;
    if (filter === 'pinned' || filter === 'favorite') return n[filter];
    if (filter === 'vault') return n.private;
    if (filter === 'inbox') return !n.folder;
    if (filter.startsWith('#')) return tagsOf(n).includes(filter.slice(1));
    return filter === 'all' || filter === 'recent' || n.folder === filter;
  }
  function filtered() {
    return notes().filter(matches).sort((a,b) =>
      (filter === 'recent' ? 0 : Number(!!b.pinned)-Number(!!a.pinned)) || b.updated-a.updated);
  }
  function drawList() {
    const result = filtered();
    search.placeholder = isVault() ? '搜索私密笔记' : '搜索笔记与计划';
    search.setAttribute('aria-label',search.placeholder);
    list.replaceChildren();
    if (date) list.append(action('X',date,() => { date=''; draw(); },true));
    for (const day of days) {
      const btn = action('CalendarDays',day.date,() => goToDate(day.date),true);
      btn.classList.add('bk-day');
      const line = el('small');
      highlight(line,day.body,query);
      btn.append(line);
      list.append(btn);
    }
    for (const n of result.slice(0,visibleCount)) {
      const card = el('button','bk-card');
      card.dataset.paper = n.paper;
      card.setAttribute('aria-pressed',String(n === active));
      const head = el('div','bk-card-head');
      if (n.pinned) head.append(icon('Pin',13));
      if (n.private) head.append(icon('LockKeyhole',13));
      const title = el('strong');
      highlight(title,label(n),query);
      head.append(title);
      if (n.favorite) head.append(icon('Star',14));
      const text = el('div','bk-excerpt');
      const excerpt = preview(n);
      const start = Math.max(0,excerpt.toLowerCase().indexOf(query.toLowerCase())-16);
      highlight(text,excerpt.slice(start,start+180) || '空白笔记',query);
      card.append(head,text,el('small','',stamp(n.updated) + (n.tags ? '  ·  '+n.tags : '')));
      card.onclick = e => {
        if (e.detail === 2) { setFocus(true); return; }
        if (active !== n) select(n);
        list.querySelector('.bk-card[aria-pressed=true]')?.setAttribute('aria-pressed','false');
        card.setAttribute('aria-pressed','true');
      };

      card.oncontextmenu = e => { e.preventDefault(); void more(n,card); };
      card.draggable = !n.private;
      card.ondragstart = e => e.dataTransfer.setData('application/x-note',n.id);
      list.append(card);
    }
    if (visibleCount < result.length) {
      list.append(action('ChevronDown','显示更多笔记',() => { visibleCount += 100; drawList(); },true));
    }
    if (!result.length && !days.length) list.append(el('p','bk-no',query ? '没有找到相符内容' : '这里还没有笔记'));
    return result;
  }
  function draw() {
    drawSide();
    const result = drawList();
    if (!result.includes(active)) {
      select(layout === 'list' ? result[0] : undefined);
      drawList();
    }
    updateLayout();
  }
  function updateLayout() {
    root.dataset.layout = layout;
    root.classList.toggle('bk-reading',!!active);
    root.classList.toggle('bk-focus',focusMode);
    root.classList.toggle('bk-collapsed',collapsed);
    for (const btn of toolbar.querySelectorAll('[data-mode]')) {
      btn.setAttribute('aria-pressed',String(btn.dataset.mode === layout));
    }
  }
  function setFocus(value) {
    focusMode = value;
    updateLayout();
    const btn = paper.querySelector('.bk-expand');
    if (btn) btn.replaceWith(focusButton());
  }
  function focusButton() {
    const btn = action(focusMode ? 'Minimize2' : 'Maximize2',focusMode ? '退出专注' : '专注写作',() => setFocus(!focusMode));
    btn.classList.add('bk-expand');
    return btn;
  }
  function init() {
    const finder = el('div','bk-search');
    finder.append(icon('Search',15),search);
    search.oninput = () => {
      query = search.value.trim();
      visibleCount = 100;
      if (layout === 'cards') select();
      if (query && filter !== 'vault') filter = 'all';
      days = [];
      draw();
      clearTimeout(searchTimer);
      if (query && !isVault()) searchTimer = setTimeout(async () => {
        const key = query;
        const matches = await searchDays(invoke,key,() => query === key && !isVault()).catch(() => []);
        if (query === key && !isVault()) { days = matches; drawList(); }
      },140);
    };
    toolbar.append(action('PanelLeft','切换侧栏',() => { collapsed = !collapsed; updateLayout(); }));
    for (const [key,name,symbol] of layouts) {
      const btn = action(symbol,name,() => {
        layout = key;
        localStorage.setItem('book-layout',key);
        if (key === 'cards') select();
        draw();
      });
      btn.dataset.mode = key;
      toolbar.append(btn);
    }
    toolbar.append(action('CalendarDays','按日期筛选',async () => {
      const result = await ask('按关联或编辑日期筛选',[['day','日期','date',date]]);
      if (result) { date=result.day; linkedOnly=false; draw(); }
    }),action('Shuffle','随机回顾',() => {
      const matches = filtered();
      if (matches.length) { select(matches[Math.floor(Math.random()*matches.length)]); drawList(); }
    }),action('Plus','新建笔记',() => add()));
    center.append(toolbar,finder,list);
    initialized = true;
  }
  async function more(n,anchor) {
    const entries = [
      ['history','历史版本','History'],['paper','更换纸张','Layers'],
      ['template','存为模板','FileText'],['export','导出 Markdown','ArrowRight'],
      ['privacy',n.private ? '移出私密空间' : '移入私密空间','ShieldCheck']
    ];
    if (!n.private) entries.unshift(['window','在置顶窗口打开','SquareArrowOutUpRight'],
      ['move','移动到文件夹','Folder'],['reminder','设置提醒','Bell']);
    entries.push(['delete','移到最近删除','Trash2']);
    const key = await choose('笔记操作',n.deleted ? [['restore','恢复笔记','RotateCcw']] : entries,anchor);
    if (!key || store.notes.get(n.id) !== n) return;
    try {
      if (key === 'privacy') return await privacy(n);
      if (key === 'window') {
        if (await settle()) await invoke('book_panel',{id:n.id});
        return;
      }
      if (key === 'export') {
        if (n.private && !await ask('导出私密笔记',[],'导出明文','导出的 Markdown 文件将包含未加密的正文及附件。')) return;
        return await saveMarkdown(invoke,n.title,markdown(n.body));
      }
      if (key === 'template') {
        const v = await ask('存为模板',[['name','模板名称','text',n.title]]);
        if (v?.name.trim()) {
          store.edit(fresh({kind:'template',private:n.private,title:v.name.trim(),body:n.body}));
          report('已加入模板');
        }
        return;
      }
      if (key === 'history') {
        const i = await choose('历史版本',n.history.map((h,i) => [i,stamp(h.at)+'  '+(h.title || summary(h.body).slice(0,25)),'History']));
        if (i === null) return;
        const item = n.history[i];
        if (!await ask('恢复这个版本',[],'恢复',summary(item.body).slice(0,600) || item.title)) return;
        checkpoint(n,true);
        n.body = item.body;
        n.title = item.title;
      }
      if (key === 'paper') {
        const choice = await choose('更换纸张',papers.map(([k,title]) => [k,title,n.paper === k ? 'Check' : 'FileText']));
        if (!choice) return;
        n.paper = choice;
      }
      if (key === 'move') {
        const folder = await choose('移动到',[['','未分类','Inbox'],...folders().map(f => [f.id,f.title,'Folder'])]);
        if (folder === null) return;
        n.folder = folder;
      }
      if (key === 'reminder') {
        const entry = await ask('设置提醒',[['time','本机提醒时间','datetime-local',n.reminder || '']],'保存','清空时间可取消提醒。');
        if (!entry) return;
        const seconds = entry.time ? new Date(entry.time).getTime()/1000 : 0;
        if (entry.time && !(seconds > Date.now()/1000)) throw Error('请选择未来的时间');
        await invoke('book_remind',{id:n.id,seconds});
        n.reminder = entry.time;
        if (entry.time) n.date = entry.time.slice(0,10);
      }
      if (key === 'delete' || key === 'restore') {
        n.deleted = key === 'delete';
        if (n.deleted && n.reminder) {
          await invoke('book_remind',{id:n.id,seconds:0});
          n.reminder = '';
        }
      }
      if (store.notes.get(n.id) !== n) return;
      store.edit(n);
      if (active === n) select(n);
      draw();
    } catch (e) { report(e); }
  }

  async function schedule(n,text = '') {
    const inputs = [['day','关联日期','date',n.date || dateKey(new Date())]];
    if (text) inputs.push(['plan','添加到当日计划','text',text]);
    const v = await ask('关联日历',inputs,'保存','清空日期可取消关联。');
    if (!v || store.notes.get(n.id) !== n) return;
    try {
      if (v.day && v.plan) await schedulePlan(v.day,v.plan);
      n.date = v.day;
      store.edit(n);
      select(n);
      drawList();
    } catch (error) { report(error); }
  }
  function jump(n,title) {
    const other = notes().find(o => o.private === n.private && !o.deleted && o.title === title);
    filter = n.private ? 'vault' : 'all';
    resetSearch();
    if (other) { select(other); draw(); }
    else add({title});
  }
  function select(n,focus = false) {
    const ticket = ++editorTicket;
    editor?.destroy();
    editor = null;
    active = n;
    paper.replaceChildren();
    paper.dataset.paper = n?.paper || 'white';
    if (!n) {
      focusMode = false;
      const empty = el('div','bk-empty');
      empty.append(icon(isVault() ? 'LockKeyhole' : 'Feather',38),el('h2','',query ? '未找到笔记' : isVault() ? '私密空间' : '写下此刻的想法'));
      if (filter !== 'trash') empty.append(action('Plus','新建笔记',() => add(),true),action('Layers','从模板新建',template,true));
      paper.append(empty);
      updateLayout();
      return;
    }
    const bar = el('div','bk-tools');
    if (layout === 'cards') bar.append(action('ArrowLeft','返回卡片墙',() => { select(); drawList(); }));
    const place = folders().find(f => f.id === n.folder)?.title;
    const location = el('span','bk-place',n.private ? '私密空间' : place || '未分类');
    bar.append(location);
    if (n.deleted) {
      bar.append(action('RotateCcw','恢复笔记',() => { n.deleted = false; store.edit(n); draw(); },true));
      paper.append(bar,el('h2','',label(n)),el('pre','bk-readonly',summary(n.body)));
      updateLayout();
      return;
    }
    const title = field('无标题笔记','text',n.title);
    title.className = 'bk-title';
    const tags = field('添加标签','text',n.tags);
    const details = el('div','bk-meta');
    const count = el('span');
    const foot = el('div','bk-bottom');
    const content = el('div','');
    content.id = 'book-content';
    const file = field('插入附件','file');
    file.hidden = true;
    file.onchange = () => {
      if (file.files[0]) void editor?.insertFile(file.files[0]);
      file.value = '';
    };
    for (const [key,symbol,name] of [['pinned','Pin','置顶'],['favorite','Star','收藏']]) {
      const btn = action(symbol,name,() => {
        n[key] = !n[key];
        store.edit(n);
        btn.setAttribute('aria-pressed',String(!!n[key]));
        drawList();
      });
      btn.setAttribute('aria-pressed',String(!!n[key]));
      bar.append(btn);
    }
    if (!n.private) bar.append(action('CalendarPlus','关联日历',() => schedule(n)));
    bar.append(action('Paperclip','添加附件',() => file.click()),focusButton(),
      action('Ellipsis','更多操作',e => more(n,e.currentTarget)));
    details.append(el('span','',stamp(n.updated)),icon('Tags',13),tags);
    if (n.date && !n.private) details.append(action('CalendarDays',n.date,() => goToDate(n.date),true));
    if (n.reminder && !n.private) details.append(action('Bell',n.reminder.slice(11),e => more(n,e.currentTarget),true));
    foot.append(count);
    if (n.title) {
      const links = notes().filter(o => o !== n && !o.deleted && o.private === n.private && markdown(o.body).includes('[[' + n.title + ']]'));
      if (links.length) foot.append(action('BookOpen',links.length + ' 篇引用',async () => {
        const id = await choose('引用此笔记',links.map(o => [o.id,label(o),'FileText']));
        if (id) jump(n,store.notes.get(id).title);
      },true));
    }
    paper.append(bar,title,details,content,file,foot);
    let firstChange = true;
    function change(key,value) {
      if (active !== n || n[key] === value) return;
      checkpoint(n,firstChange);
      firstChange = false;
      n[key] = value;
      store.edit(n);
      count.textContent = (editor?.getText() || '').replace(/\s/g,'').length + ' 字';
      clearTimeout(listTimer);
      listTimer = setTimeout(drawList,180);
    }
    title.oninput = () => change('title',title.value);
    tags.oninput = () => change('tags',tags.value);
    tags.onchange = drawSide;
    title.onkeydown = e => {
      if (!e.isComposing && e.key === 'Enter') { e.preventDefault(); editor?.focus(); }
    };
    editor = createBookEditor(content,{
      markdown:n.body,
      onChange:value => { if (ticket === editorTicket) change('body',value); },
      getTitles:() => notes().filter(o => !o.deleted && o !== n && o.private === n.private).map(o => o.title).filter(Boolean),
      onLink:name => jump(n,name),
      onSchedule:n.private ? undefined : text => schedule(n,text)
    });
    count.textContent = editor.getText().replace(/\s/g,'').length + ' 字';
    updateLayout();
    if (focus) title.focus();
  }

  async function show(options) {
    try {
      if (!createBookEditor) ({createBookEditor} = await import('./book-editor.mjs'));
      if (!initialized) init();
      await reload();
      if (root.hidden) return;
      if (options.id) {
        const note = store.notes.get(options.id);
        if (!note || note.deleted || note.kind || (note.private && !store.unlocked)) {
          report('笔记已锁定或不可用');
          return;
        }
        filter = note.private ? 'vault' : 'all';
        resetSearch();
        visibleCount = Math.max(visibleCount,filtered().indexOf(note)+1);
        setFocus(false);
        select(note);
        draw();
        list.querySelector('.bk-card[aria-pressed=true]')?.scrollIntoView({block:'nearest'});
      } else if (options.date) {
        switchFilter('all');
        date = options.date;
        linkedOnly = true;
        const linked = notes().find(n => n.date === date && !n.deleted && !n.private);
        if (linked) select(linked);
        draw();
      }
      if (options.create) add();
      if (repo() && !syncTask && !options.create) await checked();
    } catch (e) { report(e); }
  }
  async function external() {
    try {
      if (initialized) await reload();
      await refreshLinks();
      saved('saved');
    } catch (error) { report(error); }
  }
  window.addEventListener('keydown',e => {
    if (root.hidden || e.isComposing || e.defaultPrevented || document.querySelector('dialog[open]')) return;
    if (e.key === 'Escape') {
      if (focusMode) setFocus(false);
      else if (layout === 'cards' && active) select();
      else if (query) { resetSearch(); draw(); }
    }
  });
  function find(calendarSaved) {
    globalSearch({invoke,store,notes,preview,openNote,goToDate,calendarSaved});
  }
  return {show,search:find,settle,sync,checked,issue:() => syncIssue,external,leave() { void settle(); }};
}
