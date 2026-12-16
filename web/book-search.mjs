import {el, field, action} from './book-ui.mjs';
import {icon} from './book-icons.mjs';
import {noteLine} from './note-format.mjs';

export function highlight(node,text,query) {
  const at = query ? text.toLowerCase().indexOf(query.toLowerCase()) : -1;
  if (at < 0) node.textContent = text;
  else node.append(text.slice(0,at),el('mark','',text.slice(at,at+query.length)),text.slice(at+query.length));
}

export async function searchDays(invoke,query,current) {
  const days = [];
  const key = query.toLowerCase();
  let before = null;
  while (current()) {
    const page = await invoke('notebook_search_days',{query,before}) || [];
    if (!current()) break;
    for (const day of page) {
      const body = day.body.split(/\r?\n/).map(line => {
        const {task,prefix,runs} = noteLine(line);
        return (prefix || '') + task + runs.map(r => r.insert).join('');
      }).join('\n');
      if (day.date.includes(key) || body.toLowerCase().includes(key)) days.push({date:day.date,body});
    }
    if (page.length < 100) break;
    before = page.at(-1).date;
  }
  return days;
}

function excerpt(text,key) {
  const start = Math.max(0,text.toLowerCase().indexOf(key)-14);
  return (start ? '…' : '') + text.slice(start,start+120);
}

export function globalSearch({invoke,store,notes,preview,openNote,goToDate,calendarSaved}) {
  const dialog = el('dialog','bk-dialog finder');
  dialog.setAttribute('aria-label','全局搜索');
  const bar = el('div','finder-bar');
  const input = field('搜索标题、正文、标签或日历计划','search');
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
  dialog.append(bar,scopes,list,foot);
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

  function render(results,query) {
    const key = query.toLowerCase();
    if (!results.length) {
      list.append(el('p','finder-empty',query ? '没有找到匹配的内容' : '输入关键词，查找笔记和日历计划'));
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
        highlight(title,result.title,query);
        text.append(title);
        if (result.detail) {
          const snippet = el('small');
          highlight(snippet,excerpt(result.detail,key),query);
          text.append(snippet);
        }
        row.append(icon(symbol,18),text,el('span','',kind));
        row.onclick = () => {
          if (!dialog.open || (result.private && !store.unlocked)) return;
          dialog.close();
          if (result.id) openNote(result.id);
          else goToDate(result.date);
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
    const key = query.toLowerCase();
    const ticket = ++serial;
    const current = () => dialog.open && serial === ticket;
    clearTimeout(timer);
    selected = -1;
    openFirst = false;
    list.onscroll = null;
    list.replaceChildren();
    input.removeAttribute('aria-activedescendant');
    for (const btn of scopes.children) btn.setAttribute('aria-pressed',String(btn.dataset.scope === scope));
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
            const tag = n.tags.toLowerCase().includes(key);
            const title = n.title.toLowerCase().includes(key);
            if (!title && !tag && !preview(n).toLowerCase().includes(key)) continue;
            results.push({id:n.id,private:n.private,title:n.title || (n.private ? '私密笔记' : preview(n).slice(0,38)) || '无标题笔记',
              detail:n.private ? '' : query && tag ? n.tags : preview(n)});
            if (!query && results.length >= 5) break;
          }
        }
        if (scope !== 'note' && query) {
          const days = await searchDays(invoke,query,current);
          if (!current()) return;
          for (const day of days) results.push({date:day.date,title:day.date,detail:day.body});
        }
        state.textContent = !saved ? '本机读取或保存失败，结果可能不完整' :
          query ? results.length + ' 条结果' : results.length ? '最近编辑' : '全局搜索';
        render(results,query);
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
