import {localDate,stepDay} from './calendar.mjs';
import {entries,scheduleIndex} from './schedule.mjs';
import {quickPlan} from './quick-plan.mjs';
import {toggleNoteTask} from './note-format.mjs';
import {holidayFor} from './holidays.mjs';

const $=id=>document.getElementById(id);
function node(tag,cls,text) {
  const el=document.createElement(tag);
  el.className=cls;
  if (text) el.textContent=text;
  return el;
}
const shortDate=date=>Number(date.slice(5,7))+'月'+Number(date.slice(-2))+'日';

export function todayAgenda({invoke,today,prepare,refresh,activate,plans}) {
  const dialog=$('agenda'),list=$('agenda-list'),error=$('agenda-error');
  let ticket=0,changing=false;
  const quick=quickPlan($('agenda-add'),{invoke,prepare,added:refresh});
  const busy=()=>changing || quick.busy();

  async function toggle(item) {
    if (busy() || plans.busy()) return;
    changing=true;
    error.textContent='';
    try {
      if (!await prepare()) throw Error('请先重试本机保存');
      const {date,body:before,index}=item;
      const body=toggleNoteTask(before,index);
      await invoke('edit_plans',{edits:[{date,before,body}]});
    } catch(e) {
      if (dialog.open) error.textContent=e.message||String(e);
      else plans.notice(e.message||String(e));
    } finally {
      await refresh();
      changing=false;
    }
  }

  function row(item,compact=false) {
    const line=node('div',compact?'preview-line task continuation':'agenda-row');
    const check=node('button','check');
    check.type='button';
    check.setAttribute('role','checkbox');
    check.setAttribute('aria-checked',String(item.done));
    check.setAttribute('aria-label',(item.done?'取消完成':'标为完成')+' · '+item.title);
    check.onclick=()=>void toggle(item);
    const text=node('button','line-text',item.title);
    const range=shortDate(item.date)+' – '+shortDate(item.end);
    if (compact) {
      text.title=range+' · '+item.title+'，点按调整安排';
      text.onclick=()=>plans.open(item,'schedule');
    } else {
      const when=node('button','agenda-when',item.date<today()?'跨天':(item.remind?'⏰ ':'')+(item.time||'全天'));
      when.title='调整时间、跨天和提醒';
      when.onclick=()=>plans.open(item,'schedule');
      if (item.days>1) text.append(node('small','agenda-range',range));
      text.title='到月历编辑';
      text.onclick=()=>{if(!busy()){dialog.close();activate(item.date);}};
      line.append(when);
    }
    line.append(check,text);
    return line;
  }
  function group(name,items,empty) {
    if (!items.length && !empty) return;
    const section=node('section','agenda-group');
    section.append(node('h3','',name+' · '+items.length));
    if (!items.length) section.append(node('small','',empty));
    for (const item of items) section.append(row(item));
    list.append(section);
  }
  async function read() {
    if (!dialog.open) return;
    const current=++ticket, start=today(),end=stepDay(start,1);
    const holiday=holidayFor(start);
    $('agenda-date').textContent=shortDate(start)+' · 周'+'日一二三四五六'[localDate(start).getDay()]+(holiday?' · '+holiday.detail:'');
    try {
      const {days,scheduled}=await invoke('snapshot',{start,end});
      if (!dialog.open || current!==ticket) return;
      const index=scheduleIndex(scheduled??days);
      function items(date) {
        const body=days.find(day=>day.date===date)?.body||'';
        return [...index.continuing(date),...entries(date,body)].sort((a,b)=>a.time.localeCompare(b.time));
      }
      const all=items(start);
      list.replaceChildren();
      group('待完成',all.filter(x=>!x.done),all.length?'今天的计划都完成了。':'今天还没有待办，可以在上方写下第一条。');
      group('已完成',all.filter(x=>x.done));
      group('明天',items(end).filter(x=>!x.done && x.date===end));
    } catch(e) {
      if (current===ticket) error.textContent='日程读取失败，'+String(e);
    }
  }
  async function open() {
    if (dialog.open || busy()) return;
    error.textContent='';
    list.replaceChildren();
    dialog.showModal();
    quick.focus();
    if (!await prepare()) {error.textContent='请先重试本机保存';return;}
    await read();
  }
  return {open,read,busy,continuation:item=>row(item,true)};
}
