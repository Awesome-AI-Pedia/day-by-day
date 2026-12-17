import {test} from 'node:test';
import assert from 'node:assert/strict';
import {movePlans,repeatDates,repeatLine,unfinished} from '../web/plan-lines.mjs';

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
