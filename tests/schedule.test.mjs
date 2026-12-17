import {test} from 'node:test';
import assert from 'node:assert/strict';
import {details,parseQuick,scheduleLine,scheduleIndex} from '../web/schedule.mjs';
import {movePlans} from '../web/plan-lines.mjs';
import {toggleNoteTask} from '../web/note-format.mjs';

const today='2026-12-17';
const now=new Date(2026,11,17,14,30);

test('只识别开头的明确日期和时间，预览保留正文',()=>{
  for (const [input,date,time,title,end=date] of [
    ['明天下午三点开会','2026-12-18','15:00','开会'],
    ['下周一上午十点半 交材料','2026-12-21','10:30','交材料'],
    ['下周一到周五 培训','2026-12-21','','培训','2026-12-25'],
    ['周日 09：15 早餐','2026-12-20','09:15','早餐'],
    ['中午十二点一刻，午饭',today,'12:15','午饭'],
    ['今天到后天出差',today,'','出差','2026-12-19'],
    ['12月31日至1月2日 18:30 跨年','2026-12-31','18:30','跨年','2027-01-02'],
    ['1月1日至3日元旦','2027-01-01','','元旦','2027-01-03'],
    ['2028-02-29 08:00 闰日','2028-02-29','08:00','闰日'],
    ['3.5 版本',today,'','3.5 版本'],
    ['三点去机场',today,'','三点去机场'],
    ['讨论明天的计划',today,'','讨论明天的计划'],
  ]) assert.deepEqual(parseQuick(input,today),{date,end,time,title});
  for (const value of ['2月30日 错误','2027-02-29 会议','24:00 日程','16:60 日程','后天至明天 旅行']) {
    assert.throws(()=>parseQuick(value,today));
  }
});

test('跨年只存首日，勾选共享，改期保留跨度，顺延忽略跨天计划',()=>{
  const date='2026-12-31';
  const body=scheduleLine('旅行',{date,end:'2027-01-02',time:'15:30',remind:true},now);
  const index=scheduleIndex([{date,body}],now);
  assert.equal(index.continuing(date).length,0);
  assert.deepEqual(index.continuing('2027-01-01').map(x=>x.title),['旅行']);
  assert.equal(index.continuing('2027-01-02')[0].date,date);
  assert.equal(index.continuing('2027-01-03').length,0);
  const done=toggleNoteTask(body,0);
  assert.equal(scheduleIndex([{date,body:done}],now).continuing('2027-01-01')[0].done,true);
  assert.equal(movePlans(body+'\n买票','').source,body);
  const moved=movePlans(body,'',0);
  assert.equal(scheduleIndex([{date:'2027-02-28',body:moved.target}],now).continuing('2027-03-02')[0].title,'旅行');
});

test('提醒按本地时间去重，完成、冲突、过期或删除时取消',()=>{
  const args={date:today,end:today,time:'15:00',remind:true};
  const body=scheduleLine('买花',args,now);
  const at=new Date(2026,11,17,15).getTime()/1000;
  assert.deepEqual(scheduleIndex([{date:today,body:body+'\n⏰15:00 取件'}],now).times,[at]);
  for (const row of [{body:''},{body:toggleNoteTask(body,0)},{body,conflict:{}},{body:'⏰14:00 过去'}]) {
    assert.deepEqual(scheduleIndex([{date:today,...row}],now).times,[]);
  }
  assert.throws(()=>scheduleLine('已过',{...args,time:'10:00'},now));
  assert.throws(()=>scheduleLine('缺时间',{...args,time:''},now));
});

test('安排和移除时间保留日历的列表、勾选和富文本',()=>{
  const raw='- - [ ] <strong>讨论</strong>方案<!--rili:format-v1--><!--rili:ul-->';
  const row=scheduleLine(raw,{date:today,end:'2026-12-19',time:'14:00'},now);
  assert.equal(details(row).title,'讨论方案');
  assert.equal(details(row).days,3);
  assert.equal(scheduleLine(row,{date:today,end:today,time:''},now),raw);
});
