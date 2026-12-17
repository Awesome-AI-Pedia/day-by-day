import {test} from 'node:test';
import assert from 'node:assert/strict';
import {carryChoices,movePlans,repeatDates,repeatLine,unfinished} from '../web/plan-lines.mjs';

test('重复计划按本地公历计算闰年、月末和跨年，不发生月底漂移',()=>{
  assert.deepEqual(repeatDates('2028-01-31','monthly',3),['2028-02-29','2028-03-31','2028-04-30']);
  assert.deepEqual(repeatDates('2027-02-10','last',2),['2027-02-28','2027-03-31']);
  assert.deepEqual(repeatDates('2026-12-31','last',2),['2027-01-31','2027-02-28']);
  assert.deepEqual(repeatDates('2026-12-28','weekly',2),['2027-01-04','2027-01-11']);
  assert.deepEqual(repeatDates('2026-12-31','daily',2),['2027-01-01','2027-01-02']);
  assert.throws(()=>repeatDates('9999-12-31','last',1));
  assert.throws(()=>repeatDates('2026-01-01','monthly',367));
});

test('只移动指定行，顺延保留完成项、富文本、换行和已有计划',()=>{
  const bold='<strong>审阅</strong><!--rili:format-v1-->';
  const src='1. - [X] 完成<!--rili:ol-->\r\n'+bold+'\r\n- [ ] 周报';
  assert.deepEqual(unfinished(src),[bold,'- [ ] 周报']);
  assert.deepEqual(movePlans(src,'开会\r\n'),{source:'1. - [X] 完成<!--rili:ol-->',target:'开会\r\n'+bold+'\r\n- [ ] 周报',count:2});
  assert.deepEqual(movePlans('A\nB\nA','Z',2),{source:'A\nB',target:'Z\nA',count:1});
  assert.equal(repeatLine('- [x] '+bold,''),'- [ ] '+bold);
  assert.equal(repeatLine(bold,'- [X] 审阅'),'- [X] 审阅');
});

test('工作日重复跳过连休，包含周末补班，缺少年表时不猜测',()=>{
  assert.deepEqual(repeatDates('2026-02-13','workday',3),['2026-02-14','2026-02-24','2026-02-25']);
  assert.deepEqual(repeatDates('2026-12-31','workday',2),['2027-01-04','2027-01-05']);
  assert.throws(()=>repeatDates('2027-12-30','workday',5),/尚未收录 2028/);
});

test('按行顺延能区分重复文字，拒绝移动已完成或跨天的行',()=>{
  const source='同名\n- [x] 已完成\n同名\n〔3天〕 出差';
  assert.deepEqual(carryChoices(source),[{index:0,title:'同名'},{index:2,title:'同名'}]);
  assert.deepEqual(movePlans(source,'今天',[2]),{source:'同名\n- [x] 已完成\n〔3天〕 出差',target:'今天\n同名',count:1});
  for (const invalid of [[],[1],[3],[4],[0,3]]) assert.throws(()=>movePlans(source,'今天',invalid));
});
