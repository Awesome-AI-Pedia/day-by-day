import {dateKey,localDate} from './calendar.mjs';
import {append} from './plan-lines.mjs';
import {parseQuick,schedulePrefix} from './schedule.mjs';
import {authorizePlans} from './plan-reminders.mjs';

export function scheduleFields(host,editable=true) {
  host.innerHTML=`
    <label>开始日<input type="date" class="start-day" min="0001-01-01" max="9999-12-31" required></label>
    <label>结束日<input type="date" class="end-day" max="9999-12-31" required></label>
    <label>时间<input type="time" class="start-time"></label>
    <label class="alarm"><input type="checkbox">提醒</label>`;
  const [start,finish,clock,bell]=host.querySelectorAll('input');
  start.readOnly=!editable;
  let last;
  function set({date,end=date,time='',remind=false}) {
    start.value=last=date;
    finish.min=date;
    finish.value=end;
    clock.value=time;
    bell.checked=remind;
  }
  start.oninput=()=>{
    if (finish.value===last || finish.value<start.value) finish.value=start.value;
    finish.min=last=start.value;
  };
  bell.onchange=()=>{if (bell.checked && !clock.value) clock.focus();};
  const value=()=>({date:start.value,end:finish.value,time:clock.value,remind:bell.checked});
  return {set,value};
}

function label(date) {
  const d=localDate(date);
  return (d.getMonth()+1)+'月'+d.getDate()+'日 周'+'日一二三四五六'[d.getDay()];
}

export function quickPlan(form,{invoke,prepare,added}) {
  form.innerHTML=`
    <div class="quick-entry">
      <input type="text" autocomplete="off" aria-label="快捷添加计划" placeholder="明天下午三点开会" required>
      <button type="submit">添加 ↵</button>
    </div>
    <div class="schedule-fields"></div>
    <div class="quick-preview" role="status"></div>`;
  const input=form.querySelector('input');
  const output=form.querySelector('.quick-preview');
  const host=form.querySelector('.schedule-fields');
  const fields=scheduleFields(host);
  let previous,parsed,busy=false,composing=false;
  function tell(text,error=false) {
    output.classList.toggle('invalid',error);
    output.textContent=text;
  }
  function preview() {
    if (busy || composing) return;
    try {
      parsed=parseQuick(input.value);
      const value=fields.value();
      const same=previous && previous.date===parsed.date && previous.end===parsed.end;
      if (!same || previous.time!==parsed.time) {
        fields.set({...value,...(!same?{date:parsed.date,end:parsed.end}:{}),
          time:previous?.time===parsed.time?value.time:parsed.time});
      }
      previous=parsed;
      const {date,end,time,remind}=fields.value();
      if (!date || !end) return tell('请选择开始日和结束日',true);
      const text=label(date)+(date!==end?' 至 '+label(end):'')+(time?' · '+time:'');
      tell(text+(remind?' · 开始时提醒':'')+(parsed.title?'　'+parsed.title:''));
    } catch(e) {parsed=null;tell(e.message,true);}
  }
  function reset() {
    previous=null;
    input.value='';
    fields.set({date:dateKey(new Date())});
    preview();
  }
  reset();
  input.addEventListener('compositionstart',()=>{composing=true;});
  input.addEventListener('compositionend',()=>{composing=false;preview();});
  form.oninput=preview;
  form.onkeydown=e=>{
    if (e.isComposing || e.keyCode===229 || composing) return;
    if (e.key==='Enter' && e.metaKey) {e.preventDefault();form.requestSubmit();}
  };
  form.onsubmit=async e=>{
    e.preventDefault();
    if (busy || composing) return;
    preview();
    if (!parsed) return;
    if (!parsed.title) return tell('请写下计划内容',true);
    const args=fields.value(), {date}=args;
    busy=true;
    for (const field of form.elements) field.disabled=true;
    try {
      const line=schedulePrefix(args)+parsed.title;
      if (prepare && !await prepare()) throw Error('请先重试本机保存');
      if (args.remind) await authorizePlans(invoke);
      const data=await invoke('snapshot',{start:date,end:date});
      const before=data.days.find(day=>day.date===date)?.body??'';
      await invoke('edit_plans',{edits:[{date,before,body:append(before,[line])}]});
    } catch(e) {
      tell(e.message||String(e),true);
      return;
    } finally {
      busy=false;
      for (const field of form.elements) field.disabled=false;
    }
    reset();
    tell('已添加到 '+label(date));
    input.focus();
    await added(date);
  };
  return {focus:()=>{if (!input.value) reset();input.focus();},busy:()=>busy,dirty:()=>!!input.value.trim(),reset};
}
