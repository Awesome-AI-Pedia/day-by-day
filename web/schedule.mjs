import {dateKey,localDate,stepDay} from './calendar.mjs';
import {noteLine,replaceLinePrefix} from './note-format.mjs';

const two=n=>String(n).padStart(2,'0');
const valid=date=>/^\d{4}-\d\d-\d\d$/.test(date) && !date.startsWith('0000') && dateKey(localDate(date))===date;
const weekday=day=>(localDate(day).getDay()+6)%7;
const dayNumber=day=>Date.parse(day+'T00:00:00Z')/86400000;

function readDate(text,today,base=today) {
  let m=/^(今天|明天|后天|大后天)/.exec(text);
  if (m) return [stepDay(today,['今天','明天','后天','大后天'].indexOf(m[1])),m[0].length];
  m=/^(本|这|下下|下)?(?:周|星期)([一二三四五六日天])/.exec(text);
  if (m) {
    const anchor=m[1]?today:base;
    const delta='一二三四五六日'.indexOf(m[2].replace('天','日'))-weekday(anchor);
    const offset=m[1] ? delta+({本:0,这:0,下:7,下下:14})[m[1]] : (delta+7)%7;
    return [stepDay(anchor,offset),m[0].length];
  }
  m=/^(?:(\d{4})年)?(\d{1,2})月(\d{1,2})[日号]/.exec(text)
    || /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?!\d)/.exec(text);
  if (m) {
    let year=Number(m[1]||base.slice(0,4));
    const md=two(m[2])+'-'+two(m[3]);
    if (!m[1] && md<base.slice(5)) year++;
    return [String(year).padStart(4,'0')+'-'+md,m[0].length];
  }
  return null;
}

function number(token) {
  if (/^\d+$/.test(token)) return Number(token);
  const digit=c=>'零一二三四五六七八九'.indexOf(c?.replace('两','二'));
  if (!token.includes('十')) return digit(token);
  const [a,b]=token.split('十');
  return (a?digit(a):1)*10+(b?digit(b):0);
}

function readTime(text) {
  const m=/^(凌晨|早上|上午|中午|下午|傍晚|晚上)?\s*(\d{1,2}|[零一二两三四五六七八九十]{1,3})(?:[:：](\d{2})(?!\d)|[点时](半|一刻|三刻|(?:\d{1,2}|[零一二三四五六七八九十]{1,3})分?)?)/.exec(text);
  if (!m) return null;
  let hour=number(m[2]);
  const minute=m[3]?Number(m[3]):!m[4]?0:({半:30,一刻:15,三刻:45})[m[4]]??number(m[4].replace('分',''));
  if (hour<0 || hour>23 || minute<0 || minute>59 || (m[1] && hour>12)) throw Error('请检查时间，使用 24 小时制或上午、下午');
  if (['下午','晚上','傍晚'].includes(m[1]) && hour<12 || m[1]==='中午' && hour<6) hour+=12;
  if (hour===12 && ['凌晨','上午','早上'].includes(m[1])) hour=0;
  if (!m[1] && !m[3] && hour>0 && hour<12) return null;
  return [two(hour)+':'+two(minute),m[0].length];
}

// Only consume leading date/time expressions. A title can contain dates and version numbers.
export function parseQuick(value,today=dateKey(new Date())) {
  let title=value.trim();
  const start=readDate(title,today);
  const date=start?.[0]??today;
  let end=date,time='';
  if (start) {
    title=title.slice(start[1]).trimStart();
    const sep=/^(?:至|到|~|～|—|-)\s*/.exec(title);
    if (sep) {
      const rest=title.slice(sep[0].length);
      const last=readDate(rest,today,date);
      const short=/^(\d{1,2})[日号]/.exec(rest);
      if (last || short) {
        end=last?.[0]??date.slice(0,8)+two(short[1]);
        title=rest.slice(last?.[1]??short[0].length).trimStart();
      }
    }
  }
  const clock=readTime(title);
  if (clock) {time=clock[0];title=title.slice(clock[1]).trimStart();}
  if (start || clock) title=title.replace(/^[,，、]\s*/,'');
  duration(date,end);
  return {date,end,time,title};
}

export function duration(date,end) {
  if (!valid(date) || !valid(end)) throw Error('日期不存在，请检查年月日');
  const days=dayNumber(end)-dayNumber(date)+1;
  if (days<1) throw Error('结束日不能早于开始日');
  if (days>366) throw Error('一次最多安排 366 天');
  return days;
}

// One readable Markdown line on the first day. The length travels with the
// line when it is dragged or repeated. No IDs tied to editable line numbers.
export function details(raw) {
  const {runs,task}=noteLine(raw);
  return timing(runs.map(r=>r.insert).join(''),task);
}

export function timing(text,task) {
  const [prefix,bell,time='',days]=/^(?:(⏰)?([01]\d:[0-5]\d|2[0-3]:[0-5]\d) +)?(?:〔([1-9]\d{0,2})天〕 +)?/.exec(text);
  const done=!!task && task[3]!==' ';
  if (!text.slice(prefix.length).trim() || Number(days)>366) return {title:text.trim(),time:'',remind:false,days:1,prefix:'',done};
  return {title:text.slice(prefix.length).trim(),time,remind:!!bell,days:Number(days)||1,prefix,done};
}

export function schedulePrefix({date,end,time,remind},now=new Date()) {
  const days=duration(date,end);
  if (time && !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) throw Error('请检查计划时间');
  if (remind && !time) throw Error('请先选择提醒时间');
  if (remind && !(fireTime(date,time)>now.getTime())) throw Error('请选择未来的提醒时间');
  return (time?(remind?'⏰':'')+time+' ':'')+(days>1?'〔'+days+'天〕 ':'');
}

export function scheduleLine(raw,fields,now) {
  return replaceLinePrefix(raw,details(raw).prefix.length,schedulePrefix(fields,now));
}

function fireTime(date,time) {
  const instant=new Date(date+'T'+time+':00');
  if (dateKey(instant)!==date || two(instant.getHours())+':'+two(instant.getMinutes())!==time) return NaN;
  return instant.getTime();
}

export function entries(date,body) {
  const lines=[];
  for (const [index,raw] of body.split(/\r\n?|\n/).entries()) {
    const item=details(raw);
    if (item.title) lines.push({...item,date,body,index,end:stepDay(date,item.days-1)});
  }
  return lines;
}

export function scheduleIndex(rows,now=new Date()) {
  const spans=[], alarms=new Set();
  for (const {date,body,conflict} of rows) {
    if (conflict) continue;
    for (const item of entries(date,body)) {
      if (item.days>1) spans.push(item);
      if (item.remind && !item.done) {
        const at=fireTime(date,item.time);
        if (at>now.getTime()) alarms.add(at/1000);
      }
    }
  }
  return {
    continuing:date=>spans.filter(item=>item.date<date && date<=item.end),
    times:[...alarms].sort((a,b)=>a-b)
  };
}
