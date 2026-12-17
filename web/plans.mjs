import {stepDay,stepMonth} from './calendar.mjs';
import {carryChoices,movePlans,plan,repeatDates,repeatLine} from './plan-lines.mjs';
import {details,scheduleLine} from './schedule.mjs';
import {scheduleFields} from './quick-plan.mjs';
import {authorizePlans} from './plan-reminders.mjs';

const $=id=>document.getElementById(id);
const lines=body=>body.split(/\r\n?|\n/);
const dialog=$('plan-actions');
const carryDialog=$('carry-dialog');
const error=$('plan-error');

export function planActions({invoke,prepare,refresh,today,month,turn,ready,activate}) {
  let selected, busy=false, undo, noticeTimer, drag, edgeTimer;
  const timing=scheduleFields($('schedule-options').querySelector('.schedule-fields'),false);
  function loadTiming() {
    const {date,body,index}=selected;
    const {time,days,remind}=details(lines(body)[index]);
    timing.set({date,end:stepDay(date,days-1),time,remind});
  }
  $('plan-origin').onclick=()=>{
    if (busy) return;
    dialog.close();
    activate(selected.date);
  };
  const notice=(text,edits)=>{
    undo=edits;
    $('plan-message').textContent=text;
    $('plan-undo').hidden=!edits;
    $('plan-notice').hidden=false;
    clearTimeout(noticeTimer);
    noticeTimer=setTimeout(()=>{$('plan-notice').hidden=true;undo=null;},8500);
  };
  function mode() {
    const action=$('plan-mode').value;
    const repeat=action==='repeat';
    $('plan-count').disabled=!repeat; $('plan-target').disabled=action!=='move';
    $('move-options').hidden=action!=='move';
    $('schedule-options').hidden=$('schedule-options').disabled=action!=='schedule';
    $('repeat-options').hidden=!repeat;
    $('plan-apply').textContent=repeat?'生成计划':action==='schedule'?'保存安排':'移动计划';
    error.textContent='';
    $('plan-apply').disabled=false;
    if (!repeat) return;
    try {
      const dates=repeatDates(selected.date,$('plan-period').value,$('plan-count').valueAsNumber);
      $('repeat-preview').textContent='从 '+dates[0]+' 到 '+dates.at(-1)+'，同日同名计划会跳过。';
    } catch(e) {
      $('repeat-preview').textContent=e.message;
      $('plan-apply').disabled=true;
    }
  }
  function open(source,action='move') {
    if (busy || !ready()) return;
    selected=source;
    const choices=$('plan-line');
    choices.replaceChildren();
    for (const [i,line] of lines(source.body).entries()) {
      const {text,done}=plan(line);
      if (text) choices.add(new Option((done?'✓ ':'')+text,String(i)));
    }
    choices.value=String(source.index);
    $('plan-choices').hidden=choices.length<2;
    $('plan-caption').hidden=choices.length>1;
    $('plan-caption').textContent=choices.selectedOptions[0]?.text || '';
    choices.onchange=()=>{selected={...source,index:Number(choices.value)};loadTiming();};
    loadTiming();
    $('plan-mode').value=action;
    $('plan-target').value=stepDay(source.date,1);
    $('plan-period').value='weekly';
    $('plan-count').value='4';
    mode();
    dialog.showModal();
  }
  for (const id of ['plan-mode','plan-period','plan-count']) $(id).oninput=mode;
  $('plan-next').onclick=()=>{$('plan-target').value=stepDay(selected.date,1);};
  $('plan-today').onclick=()=>{$('plan-target').value=today();};

  async function run(work) {
    if (busy) return;
    busy=true;
    $('plan-apply').disabled=$('carry-apply').disabled=true;
    $('plan-undo').disabled=true;
    error.textContent='';
    try {
      if (!await prepare()) throw Error('本机保存尚未完成，请稍后重试');
      const {edits,message,reverse}=await work();
      if (edits.length) await invoke('edit_plans',{edits});
      if (dialog.open) dialog.close();
      if (carryDialog.open) carryDialog.close();
      notice(message,reverse || !edits.length ? null : edits.filter(e=>e.body!==e.before)
        .map(({date,before,body})=>({date,before:body,body:before})));
    } catch(e) {
      const message=e.message || String(e);
      if (dialog.open) error.textContent=message;
      else if (carryDialog.open) $('carry-error').textContent=message;
      else notice(message);
    } finally {
      await refresh();
      busy=false;
      $('plan-apply').disabled=false;
      $('plan-undo').disabled=false;
      updateCarryApply();
    }
  }
  $('plan-undo').onclick=()=>{
    const edits=undo;
    if (edits) void run(()=>({edits,message:'已撤销',reverse:true}));
  };
  async function bodies(start,end) {
    const {days}=await invoke('snapshot',{start,end});
    const map=new Map(days.map(d=>[d.date,d.body]));
    return date=>map.get(date)??'';
  }
  function move(source,date) {
    return run(async()=>{
      if (!date || date===source.date) throw Error('请选择另一个日期');
      const before=(await bodies(date,date))(date);
      const next=movePlans(source.body,before,source.index);
      return {edits:[{date:source.date,before:source.body,body:next.source},{date,before,body:next.target}],
        message:'已移至 '+date+' · '+next.count+' 条'};
    });
  }
  $('plan-form').onsubmit=event=>{
    event.preventDefault();
    if ($('plan-mode').value==='move') return void move(selected,$('plan-target').value);
    const {date,body,index}=selected;
    if ($('plan-mode').value==='schedule') {
      const fields=timing.value();
      return void run(async()=>{
        const rows=lines(body);
        if (fields.remind && details(rows[index]).done) throw Error('已完成的计划无需提醒，请先取消完成');
        rows[index]=scheduleLine(rows[index],fields);
        if (fields.remind) await authorizePlans(invoke);
        const next=rows.join(body.match(/\r\n?|\n/)?.[0]||'\n');
        return {edits:next===body?[]:[{date,before:body,body:next}],message:'已保存安排'};
      });
    }
    const kind=$('plan-period').value, count=$('plan-count').valueAsNumber;
    void run(async()=>{
      const dates=repeatDates(date,kind,count);
      const read=await bodies(dates[0],dates.at(-1));
      const edits=[];
      for (const target of dates) {
        const before=read(target);
        const next=repeatLine(lines(body)[index],before);
        if (next!==before) edits.push({date:target,before,body:next});
      }
      const added=edits.length;
      if (added) edits.unshift({date,body,before:body});
      return {edits,message:added?'已生成 '+added+' 条计划'+(added<count?'，跳过 '+(count-added)+' 条重复项':''):'这些日期已有同名计划'};
    });
  };

  let lastDay,lastBody,carrySource;
  const checkedChoices=()=>Array.from($('carry-choices').querySelectorAll('input:checked'),input=>Number(input.value));
  function updateCarryApply() {
    const count=checkedChoices().length;
    $('carry-apply').disabled=busy || !count;
    $('carry-apply').textContent=count ? `移到今天 · ${count} 条` : '移到今天';
  }
  $('carry-choices').onchange=updateCarryApply;
  $('carry-form').onsubmit=event=>{
    event.preventDefault();
    if (busy || !carrySource || !checkedChoices().length) return;
    if (carrySource.target!==today()) {
      $('carry-error').textContent='日期已变更，请关闭后重新选择。';
      return;
    }
    $('carry-error').textContent='';
    void move({...carrySource,index:checkedChoices()},carrySource.target);
  };
  function carry(date,body) {
    if (date===lastDay && body===lastBody) return;
    lastDay=date;
    lastBody=body;
    const choices=carryChoices(body);
    $('carry-plans').hidden=!choices.length;
    $('carry-plans').textContent=`昨天 ${choices.length} 条未完成 · 顺延`;
    $('carry-plans').onclick=()=>{
      if (busy || !ready() || carryDialog.open) return;
      carrySource={date,body,target:today()};
      $('carry-error').textContent='';
      $('carry-choices').replaceChildren(...choices.map(({index,title})=>{
        const label=document.createElement('label');
        const input=document.createElement('input');
        input.type='checkbox';
        input.checked=true;
        input.value=String(index);
        label.append(input,document.createTextNode(title));
        return label;
      }));
      updateCarryApply();
      carryDialog.showModal();
    };
  }
  function cancel() {
    if (!drag) return;
    clearTimeout(edgeTimer);
    drag.target?.classList.remove('plan-over');
    drag=null;
    $('plan-ghost').hidden=true;
    document.body.classList.remove('moving-plan');
  }
  function aim(event) {
    if (!drag || event.pointerId!==drag.id) return;
    const x=event.clientX,y=event.clientY;
    if (!drag.active && Math.hypot(x-drag.x,y-drag.y)<5) return;
    drag.active=true;
    document.body.classList.add('moving-plan');
    const ghost=$('plan-ghost');
    ghost.hidden=false;
    ghost.style.left=Math.max(6,Math.min(innerWidth-ghost.offsetWidth-6,x+12))+'px';
    ghost.style.top=Math.min(innerHeight-ghost.offsetHeight-8,y+12)+'px';
    const hit=document.elementFromPoint(x,y);
    const target=hit?.closest('.day[data-date]');
    drag.target?.classList.remove('plan-over');
    drag.target=target;
    if (target && target.dataset.date!==drag.source.date) target.classList.add('plan-over');
    const edge=hit?.closest('#prev,#next')?.id;
    if (edge===drag.edge) return;
    clearTimeout(edgeTimer);
    drag.edge=edge;
    if (edge) edgeTimer=setTimeout(()=>{
      if (!drag || !drag.active || drag.edge!==edge) return;
      turn(stepMonth(month(),edge==='prev'?-1:1));
    },480);
  }
  document.addEventListener('pointermove',aim);
  document.addEventListener('pointerup',e=>{
    if (!drag || e.pointerId!==drag.id) return;
    aim(e);
    const {active,source,target}=drag;
    cancel();
    if (!active && ready()) open(source);
    else if (target && source.date!==target.dataset.date) void move(source,target.dataset.date);
  });
  window.addEventListener('blur',cancel);
  $('days').addEventListener('lostpointercapture',cancel);
  document.addEventListener('pointercancel',cancel);
  document.addEventListener('keydown',e=>{if(e.key==='Escape')cancel();});
  function attach(line,source) {
    const handle=document.createElement('button');
    handle.className='plan-grip';
    handle.title='拖动改期 · 点按安排跨天、提醒或重复';
    handle.setAttribute('aria-label','移动、安排提醒或重复计划');
    handle.setAttribute('aria-haspopup','dialog');
    handle.onpointerdown=e=>{
      if (e.button!==0 || drag || !ready() || busy) return;
      e.preventDefault();
      e.stopPropagation();
      $('days').setPointerCapture(e.pointerId);
      drag={source,x:e.clientX,y:e.clientY,id:e.pointerId};
      $('plan-ghost').textContent=plan(lines(source.body)[source.index]).text;
    };
    handle.onclick=e=>{e.stopPropagation();if(!e.detail) open(source);};
    line.oncontextmenu=e=>{e.preventDefault();open(source);};
    line.append(handle);
  }
  return {attach,carry,open,notice,busy:()=>busy,dragging:()=>!!drag};
}
