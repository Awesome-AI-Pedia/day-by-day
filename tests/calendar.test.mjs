import test from 'node:test';
import assert from 'node:assert/strict';
import { monthDays, stepDay, stepMonth, toggleTask, parseLine, LocalWrites } from '../web/calendar.mjs';

test('六周月历从周一开始，闰日和年界按本机日期计算', () => {
  const days = monthDays('2026-08');
  assert.equal(days.length, 42);
  assert.equal(days[0], '2026-07-27');
  assert.equal(days.at(-1), '2026-09-06');
  assert.equal(stepDay('2024-02-28', 1), '2024-02-29');
  assert.equal(stepDay('2026-01-01', -1), '2025-12-31');
  assert.equal(stepMonth('2026-12', 1), '2027-01');
  assert.equal(monthDays('0001-01')[0], '0001-01-01');
  assert.deepEqual(monthDays('9999-12').slice(-3), ['9999-12-31', '', '']);
});
test('勾选保留原文的空白、换行和其他待办', () => {
  const body = '- [ ]  开会\n普通文本 [ ]\n- [x]收尾\n';
  assert.equal(toggleTask(body, 0), '- [x]  开会\n普通文本 [ ]\n- [x]收尾\n');
  assert.equal(toggleTask(body, 2), '- [ ]  开会\n普通文本 [ ]\n- [ ]收尾\n');
  assert.equal(toggleTask(body, 1), body);
  assert.deepEqual(parseLine('- [ ]  开会'), { checked: false, start: 6, text: ' 开会' });
});
test('连续输入和切日的写入串行执行，并使用之前看到的正文', async () => {
  const calls = [];
  let release;
  const writes = new LocalWrites(async (...args) => {
    calls.push(args);
    if (calls.length === 1) await new Promise(resolve => { release = resolve; });
  });
  writes.edit('2026-12-01', 'a', 'ab');
  await Promise.resolve();
  writes.edit('2026-12-01', 'ab', 'abc');
  writes.edit('2026-12-02', '', '甲');
  assert.equal(calls.length, 1);
  release();
  assert.equal(await writes.settle(), true);
  assert.deepEqual(calls, [
    ['2026-12-01', 'a', 'ab'], ['2026-12-01', 'ab', 'abc'], ['2026-12-02', '', '甲'],
  ]);
});
test('单日保存失败保留最新草稿，其他日期可继续写盘，重试仍带原基线', async () => {
  let fail = true;
  const calls = [];
  const writes = new LocalWrites(async (date, before, body) => {
    if (date === 'a' && fail) throw Error('disk');
    calls.push([date, before, body]);
  });
  writes.edit('a', '旧', '新');
  writes.edit('b', '', '别日');
  assert.equal(await writes.settle(), false);
  assert.equal(writes.draft('a'), '新');
  assert.equal(writes.draft('b'), undefined);
  writes.edit('a', '新', '更新');
  assert.equal(await writes.settle(), false);
  fail = false;
  writes.retry();
  assert.equal(await writes.settle(), true);
  assert.deepEqual(calls, [['b', '', '别日'], ['a', '旧', '更新']]);
});
