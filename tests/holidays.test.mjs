import test from 'node:test';
import assert from 'node:assert/strict';
import {holidayFor} from '../web/holidays.mjs';

test('春节采用各年的实际农历日期和当年生效的法定天数', () => {
  assert.equal(holidayFor('2024-02-09'), null);
  assert.equal(holidayFor('2025-01-28').label, '除夕');
  assert.equal(holidayFor('2025-01-29').label, '春节');
  assert.equal(holidayFor('2026-02-15').kind, 'rest');
  assert.equal(holidayFor('2026-02-16').label, '除夕');
  assert.equal(holidayFor('2027-02-05').label, '除夕');
  assert.equal(holidayFor('2027-02-06').label, '春节');
  assert.equal(holidayFor('2027-02-14').kind, 'work');
});

test('各年法定节日、补班和假期天数与年度安排一致', () => {
  const totals = {
    2024: [11, 8, 30],
    2025: [13, 5, 28],
    2026: [13, 6, 33],
    2027: [13, 5, 29],
  };
  for (const [year, expected] of Object.entries(totals)) {
    let statutory = 0, work = 0, off = 0;
    for (let date = Date.UTC(+year, 0, 1); new Date(date).getUTCFullYear() === +year; date += 86400000) {
      const value = holidayFor(new Date(date).toISOString().slice(0, 10));
      if (!value) continue;
      if (value.kind === 'holiday') statutory++;
      if (value.kind === 'work') {
        work++;
        assert.ok([0, 6].includes(new Date(date).getUTCDay()));
      } else off++;
    }
    assert.deepEqual([statutory, work, off], expected, year);
  }
});

test('跨月、重叠节日和未收录年份', () => {
  assert.equal(holidayFor('2025-10-06').label, '中秋');
  assert.equal(holidayFor('2025-06-01').kind, 'rest');
  assert.equal(holidayFor('2027-04-05').label, '清明');
  assert.equal(holidayFor('2027-09-26').label, '班');
  assert.equal(holidayFor('2026-12-31'), null);
  assert.equal(holidayFor('2027-01-01').label, '元旦');
  assert.equal(holidayFor('2028-02-05'), null);
});
