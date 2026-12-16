import {el, field, action} from './book-ui.mjs';
import {icon} from './book-icons.mjs';
import {noteLine} from './note-format.mjs';
import {dateKey} from './calendar.mjs';
import initials from './initials.mjs';

function hit(text,term) {
  const literal = text.toLowerCase().indexOf(term);
  if (literal >= 0) return [literal,literal+term.length];
  if (!/^[a-z]{2,}$/.test(term)) return;
  const at = text.replace(/[\u3400-\u9fff]/g,c => initials[c.charCodeAt(0)-0x3400]).toLowerCase().indexOf(term);
  if (at >= 0) return [at,at+term.length];
}

export function findHit(text,terms) {
  for (const term of terms) {
    const range = hit(text,term);
    if (range) return range;
  }
}

function highlight(node,text,terms,clip = false) {
  const match = findHit(text,terms);
  const start = clip ? Math.max(0,(match?.[0] || 0)-14) : 0;
  const end = clip ? start+120 : text.length;
  if (start) node.append('…');
  if (!match) node.append(text.slice(start,end));
  else node.append(text.slice(start,match[0]),el('mark','',text.slice(...match)),text.slice(match[1],end));
}

async function searchDays(invoke,terms,date,current) {
  const days = [];
  // A literal term narrows the SQLite scan. Initials are resolved on decoded text.
  const query = date || terms.find(t => !/^[a-z]{2,}$/.test(t)) || '';
  let before = null;
  while (current()) {
    const page = await invoke('notebook_search_days',{query,before}) || [];
    if (!current()) break;
    for (const day of page) {
      if (date && date !== day.date) continue;
      const body = day.body.split(/\r\n?|\n/).map(line =>
        noteLine(line).runs.map(r => r.insert).join('')).join('\n');
      if (terms.every(t => day.date.includes(t) || hit(body,t))) {
        days.push({date:day.date,title:day.date,detail:body,range:findHit(body,terms)});
      }
    }
    if (page.length < 100 || page.at(-1).date === before) break;
    before = page.at(-1).date;
  }
  return days;
}

export function globalSearch({invoke,store,notes,folders,tagsOf,preview,openNote,goToDate,calendarSaved}) {
  const dialog = el('dialog','bk-dialog finder');
  dialog.setAttribute('aria-label','全局搜索');
  const bar = el('div','finder-bar');
  const input = field('搜索笔记和计划，支持拼音首字母和多个关键词','search');
  input.spellcheck = false;
  input.setAttribute('role','combobox');
  input.setAttribute('aria-controls','finder-list');
  input.setAttribute('aria-expanded','true');
  input.setAttribute('aria-autocomplete','list');
  bar.append(icon('Search',21),input,action('X','关闭搜索',() => dialog.close()));
  const scopes = el('div','finder-scopes');
  const list = el('div','finder-list');
  list.id = 'finder-list';
  list.setAttribute('role','listbox');
  list.setAttribute('aria-label','搜索结果');
  const state = el('span');
  state.setAttribute('role','status');
  const foot = el('div','finder-foot');
  foot.append(state,el('span','','↑ ↓ 选择　↵ 打开　Esc 关闭'));
  let scope = 'all', serial = 0, timer, selected = -1, openFirst = false;
  const ready = Promise.all([calendarSaved,store.read()]).then(([saved]) => saved,() => false);
  for (const [value,name] of [['all','全部'],['note','笔记'],['day','日历计划']]) {
    const btn = el('button','',name);
    btn.dataset.scope = value;
    btn.onclick = () => { scope = value; input.focus(); update(); };
    scopes.append(btn);
  }
  const filters = el('div','finder-filters');
  filters.hidden = true;
  const day = field('日期','date');
  const tag = el('select'), folder = el('select');
  tag.setAttribute('aria-label','标签');
  folder.setAttribute('aria-label','文件夹');
  const reset = action('RotateCcw','清空筛选',() => {
    day.value = tag.value = folder.value = '';
    update();
  });
  filters.append(day,tag,folder,reset);
  for (const control of [day,tag,folder]) control.onchange = update;
  const toggle = action('Settings2','筛选',() => {
    filters.hidden = !filters.hidden;
    toggle.setAttribute('aria-expanded',String(!filters.hidden));
  },true);
  toggle.setAttribute('aria-expanded','false');
  scopes.append(toggle);
  ready.then(() => {
    if (!dialog.open) return;
    tag.add(new Option('全部标签',''));
    const tags = notes().filter(n => !n.deleted && !n.private).flatMap(tagsOf);
    for (const name of new Set(tags)) tag.add(new Option(name,name));
    folder.add(new Option('全部文件夹',''));
    folder.add(new Option('未分类','inbox'));
    for (const f of folders()) folder.add(new Option(f.title,f.id));
  });
  dialog.append(bar,scopes,filters,list,foot);
  document.body.append(dialog);
  dialog.showModal();
  input.focus();

  function select(index) {
    list.children[selected]?.setAttribute('aria-selected','false');
    const row = list.children[index];
    if (!row?.matches('[role=option]')) return;
    selected = index;
    row.setAttribute('aria-selected','true');
    input.setAttribute('aria-activedescendant',row.id);
    row.scrollIntoView({block:'nearest'});
  }

  function render(results,terms,filtered) {
    if (!results.length) {
      list.append(el('p','finder-empty',filtered ? '没有找到匹配的内容' : '输入关键词，查找笔记和日历计划'));
      return;
    }
    let next = 0;
    function appendPage() {
      const end = Math.min(next + 40,results.length);
      for (; next < end; next++) {
        const result = results[next];
        const row = el('button','finder-row');
        const kind = result.private ? '私密' : result.id ? '笔记' : '计划';
        const symbol = result.private ? 'LockKeyhole' : result.id ? 'FileText' : 'CalendarDays';
        row.tabIndex = -1;
        row.setAttribute('role','option');
        row.id = 'finder-hit-' + next;
        const text = el('div');
        const title = el('strong');
        highlight(title,result.title,terms);
        text.append(title);
        if (result.detail) {
          const snippet = el('small');
          highlight(snippet,result.detail,terms,true);
          text.append(snippet);
        }
        row.append(icon(symbol,18),text,el('span','',kind));
        row.onclick = () => {
          if (!dialog.open || (result.private && !store.unlocked)) return;
          dialog.close();
          if (result.id) openNote(result.id,terms);
          else goToDate(result.date,result.range);
        };
        list.append(row);
      }
    }
    appendPage();
    list.onscroll = () => {
      if (list.scrollTop + list.clientHeight >= list.scrollHeight - 90) appendPage();
    };
    select(0);
  }

  function update() {
    const query = input.value.trim();
    const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
    const onlyNotes = scope !== 'day' && (tag.value || folder.value);
    const filtered = !!(query || day.value || onlyNotes);
    tag.disabled = folder.disabled = scope === 'day';
    toggle.classList.toggle('filtered',!!(day.value || onlyNotes));
    const ticket = ++serial;
    const current = () => dialog.open && serial === ticket;
    clearTimeout(timer);
    selected = -1;
    openFirst = false;
    list.onscroll = null;
    list.replaceChildren();
    input.removeAttribute('aria-activedescendant');
    for (const btn of scopes.querySelectorAll('[data-scope]')) btn.setAttribute('aria-pressed',String(btn.dataset.scope === scope));
    state.textContent = '正在查找…';
    timer = setTimeout(async () => {
      try {
        const saved = await ready;
        if (!current()) return;
        const results = [];
        if (scope !== 'day') {
          const available = notes().filter(n => !n.deleted && (!n.private || (store.unlocked && query)))
            .sort((a,b) => b.updated-a.updated);
          for (const n of available) {
            if (day.value && n.date !== day.value && dateKey(new Date(n.updated)) !== day.value) continue;
            if (tag.value && !tagsOf(n).includes(tag.value)) continue;
            if (folder.value && (folder.value === 'inbox' ? n.folder : n.folder !== folder.value)) continue;
            if (!terms.every(t => hit(n.title,t) || hit(n.tags,t) || hit(preview(n),t))) continue;
            const title = n.title || (n.private ? '私密笔记' : preview(n).slice(0,38)) || '无标题笔记';
            const detail = n.private ? '' : findHit(n.tags,terms) ? n.tags : preview(n);
            results.push({id:n.id,private:n.private,title,detail});
            if (!filtered && results.length >= 5) break;
          }
        }
        if (scope !== 'note' && !onlyNotes && filtered) {
          const days = await searchDays(invoke,terms,day.value,current);
          if (!current()) return;
          for (const item of days) results.push(item);
        }
        state.textContent = !saved ? '本机读取或保存失败，结果可能不完整' :
          filtered ? results.length + ' 条结果' : results.length ? '最近编辑' : '全局搜索';
        render(results,terms,filtered);
        if (openFirst && query && selected >= 0) list.children[selected].click();
      } catch {
        if (current()) state.textContent = '搜索失败，请重新输入关键词';
      }
    },query ? 100 : 0);
  }
  input.oninput = update;
  input.onkeydown = e => {
    if (e.isComposing) return;
    if (e.key === 'Enter') {
      e.preventDefault();
      if (selected >= 0) list.children[selected].click();
      else openFirst = true;
    } else if (['ArrowUp','ArrowDown'].includes(e.key) && selected >= 0) {
      e.preventDefault();
      select(Math.min(list.children.length-1,Math.max(0,selected+(e.key === 'ArrowUp' ? -1 : 1))));
    } else if (e.key === 'Escape') {
      e.preventDefault();
      dialog.close();
    }
  };
  dialog.onclick = e => {
    if (e.target !== dialog) return;
    const r = dialog.getBoundingClientRect();
    if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) dialog.close();
  };
  dialog.onclose = () => {
    clearTimeout(timer);
    input.value = '';
    list.onscroll = null;
    list.replaceChildren();
    dialog.remove();
  };
  update();
}
