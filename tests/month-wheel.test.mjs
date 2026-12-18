import test from 'node:test';
import assert from 'node:assert/strict';
import {bindMonthWheel} from '../web/month-wheel.mjs';

function calendarWheel() {
  const steps = [];
  let listener;
  let available = true;
  const element = {
    addEventListener(type, fn, options) {
      assert.equal(type, 'wheel');
      assert.equal(options.passive, false);
      listener = fn;
    },
  };
  bindMonthWheel(element, {canNavigate: () => available, onStep: direction => steps.push(direction)});
  function wheel(timeStamp, deltaY, extra = {}) {
    let consumed = false;
    listener({timeStamp, deltaY, deltaX: 0, deltaMode: 0, target: {closest: () => null},
      preventDefault() { consumed = true; }, ...extra});
    return consumed;
  }
  return {steps, wheel, setAvailable: value => { available = value; }};
}

test('一次慢滑积累位移后仅翻一个月，惯性结束后可反向翻页', () => {
  const {steps, wheel} = calendarWheel();
  for (let i = 0; i < 3; i++) wheel(i * 16, 6);
  assert.deepEqual(steps, []);
  for (let i = 3; i < 28; i++) wheel(i * 16, 6);
  for (let i = 28; i < 48; i++) wheel(i * 16, 1);
  assert.deepEqual(steps, [1]);
  wheel(1100, -100);
  assert.deepEqual(steps, [1, -1]);
});

test('单次鼠标滚轮和整页滚动均可翻月', () => {
  const {steps, wheel} = calendarWheel();
  assert.ok(wheel(0, 1, {deltaMode: 1}));
  assert.ok(wheel(350, -1, {deltaMode: 2}));
  assert.deepEqual(steps, [1, -1]);
});

test('惯性尾部轻微回弹不翻月，明确的反方向手势可以立即翻回', () => {
  const {steps, wheel} = calendarWheel();
  wheel(0, 100);
  wheel(16, 12);
  wheel(32, -2);
  wheel(48, 1);
  assert.deepEqual(steps, [1]);
  wheel(64, -26);
  wheel(80, -24);
  assert.deepEqual(steps, [1, -1]);
});

test('在输入框内、横向滑动、组合键缩放或暂停导航时保留原操作', () => {
  const {steps, wheel, setAvailable} = calendarWheel();
  assert.equal(wheel(0, 50, {target: {closest: () => ({})}}), false);
  assert.equal(wheel(350, 50, {deltaX: 100}), false);
  wheel(366, 70);
  for (const [i, key] of ['altKey', 'ctrlKey', 'metaKey', 'shiftKey'].entries()) {
    assert.equal(wheel(700 + i * 350, 80, {[key]: true}), false);
  }
  setAvailable(false);
  assert.equal(wheel(2200, 120), false);
  setAvailable(true);
  wheel(2216, 110);
  assert.deepEqual(steps, []);
  wheel(2600, 100);
  assert.deepEqual(steps, [1]);
});

test('同向持续的触控板和鼠标滚轮无需停顿即可按节奏连翻月份', () => {
  for (const [delta, interval, deltaMode] of [[10, 16, 0], [5, 12, 0], [1, 75, 1], [100, 75, 0]]) {
    const {steps, wheel} = calendarWheel();
    const times = [];
    for (let ms = 0; ms < 1450; ms += interval) {
      const before = steps.length;
      wheel(ms, delta, {deltaMode});
      if (steps.length > before) times.push(ms);
    }
    assert.ok(times.length >= 4 && times.length <= 5, JSON.stringify(times));
    for (let i = 1; i < times.length; i++) assert.ok(times[i] - times[i-1] >= 300);
    assert.ok(steps.every(step => step === 1));
    wheel(1460, -80);
    assert.equal(steps.at(-1), -1);
  }
});

test('长惯性尾巴持续减速时不会重复翻月，恢复施力即可继续滚动', () => {
  const {steps, wheel} = calendarWheel();
  for (let i = 0; i <= 60; i++) wheel(i * 16, Math.max(1, Math.round(90 * .94 ** i)));
  assert.deepEqual(steps, [1]);
  for (let i = 61; i < 84; i++) wheel(i * 16, 15);
  assert.equal(steps[1], 1);
});

test('单次触控板轻拂（先加速后惯性衰减）与量化平尾只翻一页', () => {
  const {steps, wheel} = calendarWheel();
  const macFlick = [
    6, 16, 30, 48, 60, 56, 52, 48, 44, 40, 36, 32, 28,
    25, 22, 19, 16, 14, 12, 10, 8, 8, 7, 7, 6, 6, 5, 5, 4, 3, 2, 1,
  ];
  macFlick.forEach((dy, i) => wheel(i * 16, dy));
  assert.deepEqual(steps, [1]);
});

test('单次平滑滚轮脉冲只翻一页，停顿后再次滚动正常翻下一页', () => {
  const {steps, wheel} = calendarWheel();
  [20, 45, 38, 26, 16, 9, 4, 2].forEach((dy, i) => wheel(i * 16, dy));
  assert.deepEqual(steps, [1]);
  [22, 44, 32, 14, 5].forEach((dy, i) => wheel(600 + i * 16, dy));
  assert.deepEqual(steps, [1, 1]);
});

test('双指轻滑后缓慢衰减的惯性不会继续翻月', () => {
  const {steps, wheel} = calendarWheel();
  for (let i = 0; i < 45; i++) wheel(i * 16, Math.max(4, 7 - Math.floor(i / 8)));
  assert.deepEqual(steps, [1]);
});

test('双指滑动的惯性短暂断流后延迟到达，仍只翻一页', () => {
  for (const direction of [1, -1]) {
    const {steps, wheel} = calendarWheel();
    for (const [time, delta] of [[0, 100], [16, 78], [32, 60], [264, 48], [280, 39], [296, 25], [312, 10]]) {
      wheel(time, direction * delta);
    }
    assert.deepEqual(steps, [direction]);
    wheel(520, direction * 100);
    assert.deepEqual(steps, [direction, direction]);
  }
});

