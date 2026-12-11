import test from 'node:test';
import assert from 'node:assert/strict';
import {
  GRID_X,
  GRID_Y,
  PAPER_PRESETS,
  getPaperPreset,
  stepSpring,
  computeCurlTransform,
  createTextureCache,
} from '../web/page-curl-engine.mjs';

test('细分网格与三档纸质手感预设参数与方案一致', () => {
  assert.equal(GRID_X, 48);
  assert.equal(GRID_Y, 60);
  assert.equal(PAPER_PRESETS.notebook.radius, 0.125);
  assert.equal(PAPER_PRESETS.notebook.stiffness, 120);
  assert.equal(PAPER_PRESETS.notebook.damping, 16.5);
  assert.equal(PAPER_PRESETS.calendar.radius, 0.195);
  assert.equal(PAPER_PRESETS.calendar.stiffness, 145);
  assert.equal(PAPER_PRESETS.calendar.damping, 19.0);
  assert.equal(PAPER_PRESETS.cardstock.radius, 0.295);
  assert.equal(PAPER_PRESETS.cardstock.stiffness, 185);
  assert.equal(PAPER_PRESETS.cardstock.damping, 22.0);
  assert.equal(getPaperPreset('unknown'), PAPER_PRESETS.calendar);
});

test('二阶弹簧阻尼能收敛到目标进度且落地不穿透桌面', () => {
  for (const preset of Object.values(PAPER_PRESETS)) {
    // Forward curl 0 -> 1
    const forward = { p: 0, v: 2.5 };
    let settled = false;
    for (let i = 0; i < 180; i++) {
      settled = stepSpring(forward, 1, 1 / 60, preset);
      if (settled) break;
    }
    assert.equal(settled, true);
    assert.equal(forward.p, 1);
    assert.equal(forward.v, 0);

    // Reverse lay-flat 1 -> 0 never penetrates p < 0
    const reverse = { p: 1, v: -2.8 };
    let minP = Infinity;
    settled = false;
    for (let i = 0; i < 180; i++) {
      settled = stepSpring(reverse, 0, 1 / 60, preset);
      minP = Math.min(minP, reverse.p);
      if (settled) break;
    }
    assert.equal(settled, true);
    assert.equal(reverse.p, 0);
    assert.ok(minP >= 0, `expected p >= 0, got ${minP}`);
  }
});

test('3D 圆柱卷曲模型覆盖未卷起、圆柱缠绕与翻过180度三段连续变形', () => {
  const aspect = 1.18;
  const R = PAPER_PRESETS.calendar.radius;

  // Flat at progress = 0
  const flat = computeCurlTransform(0, 0, aspect, 0, 0, R);
  assert.equal(flat.z, 0);
  assert.equal(flat.nz, 1);

  // Mid-curl: bottom edge enters cylinder or past 180deg, top edge stays flat
  const topMid = computeCurlTransform(0, aspect * 0.5, aspect, 0.35, 0, R);
  assert.equal(topMid.z, 0);
  assert.equal(topMid.nz, 1);

  const botMid = computeCurlTransform(0, -aspect * 0.5, aspect, 0.35, 0, R);
  assert.ok(botMid.z > 0, 'bottom vertex should lift in +z');

  // Diagonal crease tilt lifts one bottom corner before the other
  const leftCorner = computeCurlTransform(-0.5, -aspect * 0.5, aspect, 0.12, 0.35, R);
  const rightCorner = computeCurlTransform(0.5, -aspect * 0.5, aspect, 0.12, 0.35, R);
  assert.notEqual(leftCorner.z, rightCorner.z);

  // Past 180 degrees lifts above 2R
  const flipped = computeCurlTransform(0, -aspect * 0.5, aspect, 0.85, 0, R);
  assert.ok(flipped.z >= 2 * R, `expected z >= 2R (${2 * R}), got ${flipped.z}`);
  assert.equal(flipped.nz, -1);
});

test('纹理 LRU 缓存最多保留 12 个月并支持按月前缀失效', () => {
  const cache = createTextureCache(12);
  const canvases = [];
  for (let i = 1; i <= 14; i++) {
    const mock = { id: i, width: 100, height: 100 };
    canvases.push(mock);
    cache.set(`2026-${String(i).padStart(2, '0')}|v1`, mock);
  }
  assert.equal(cache.size, 12);
  // Oldest 2 entries were evicted from cache without mutating in-flight canvases
  assert.equal(cache.get('2026-01|v1'), undefined);
  assert.equal(cache.get('2026-02|v1'), undefined);
  assert.equal(canvases[0].width, 100);
  assert.equal(canvases[1].width, 100);

  // Accessing 2026-03 promotes it so 2026-04 gets evicted next
  assert.ok(cache.get('2026-03|v1'));
  cache.set('2026-15|v1', { id: 15, width: 100, height: 100 });
  assert.ok(cache.get('2026-03|v1'));
  assert.equal(cache.get('2026-04|v1'), undefined);

  // Prefix invalidation
  cache.invalidate('2026-05');
  assert.equal(cache.get('2026-05|v1'), undefined);
  assert.equal(cache.size, 11);

  cache.invalidate();
  assert.equal(cache.size, 0);
  assert.equal(canvases[4].width, 100);
});
