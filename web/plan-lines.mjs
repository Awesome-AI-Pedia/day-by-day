import {localDate,stepDay,stepMonth} from './calendar.mjs';
import {noteLine,toggleNoteTask} from './note-format.mjs';
import {details} from './schedule.mjs';
import {hasHolidayYear,holidayFor} from './holidays.mjs';

const split = body => body.split(/\r\n?|\n/);
const newline = body => body.match(/\r\n?|\n/)?.[0] || '\n';
export function plan(raw) {
  const {task,runs} = noteLine(raw);
  return {text:runs.map(r=>r.insert).join('').trim(),done:!!task && task[3] !== ' '};
}

function canCarry(line) {
  const {title,done,days}=details(line);
  return title && !done && days===1;
}
export function unfinished(body) {
  return split(body).filter(canCarry);
}

export function carryChoices(body) {
  return split(body).flatMap((line,index)=>{
    if (!canCarry(line)) return [];
    const {title,time}=details(line);
    return [{index,title:time ? time+' '+title : title}];
  });
}

export function append(body, lines) {
  const nl=newline(body);
  return body + (body && !/[\r\n]$/.test(body) ? nl : '') + lines.join(nl);
}

export function movePlans(source, target, index) {
  const lines=split(source);
  const indices=new Set(index===undefined ? carryChoices(source).map(choice=>choice.index) :
    Array.isArray(index) ? index : [index]);
  const selected=lines.filter((line,i)=>indices.has(i));
  if (!selected.length || selected.length!==indices.size ||
      selected.some(line=>Array.isArray(index) ? !canCarry(line) : !plan(line).text)) {
    throw Error('没有可移动的计划');
  }
  const remaining=lines.filter((_,i)=>!indices.has(i));
  return {source:remaining.some(line=>line.trim()) ? remaining.join(newline(source)) : '',
          target:append(target,selected),count:selected.length};
}

// Always calculate from the original day, so Jan 31 → Feb 28 → Mar 31.
export function repeatDates(start,kind,count) {
  if (!Number.isInteger(count) || count<1 || count>366) throw Error('请填写 1 到 366 之间的次数');
  const dates=[];
  if (kind==='workday') {
    let date=start;
    while (dates.length<count) {
      date=stepDay(date,1);
      const year=date.slice(0,4);
      if (!hasHolidayYear(year)) throw Error(`尚未收录 ${year} 年放假安排，请减少次数或选择其他周期。`);
      const holiday=holidayFor(date);
      if (holiday ? holiday.kind==='work' : (localDate(date).getDay()+6)%7<5) dates.push(date);
    }
    return dates;
  }
  const first=localDate(start);
  let month=start.slice(0,7);
  while (dates.length<count) {
    let date;
    if (kind==='daily' || kind==='weekly') {
      date=stepDay(start,(dates.length+1)*(kind==='weekly'?7:1));
    } else if (kind==='monthly' || kind==='last') {
      const end=stepDay(stepMonth(month,1)+'-01',-1);
      const day=kind==='last'?end.slice(-2):String(Math.min(first.getDate(),Number(end.slice(-2)))).padStart(2,'0');
      date=month+'-'+day;
      month=stepMonth(month,1);
    } else throw Error('请选择重复周期');
    if (date.length!==10) throw Error('超出日历范围');
    if (date>start) dates.push(date);
  }
  return dates;
}

export function repeatLine(raw,body) {
  const {text,done}=plan(raw);
  if (!text) throw Error('请选择一条计划');
  if (split(body).some(line=>plan(line).text===text)) return body;
  return append(body,[done?toggleNoteTask(raw,0):raw]);
}
