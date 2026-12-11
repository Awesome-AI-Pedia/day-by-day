import {stepMonth} from './calendar.mjs';
import {
  getPaperPreset,
  stepSpring,
  createTextureCache,
  createPageCurlRenderer,
  createPaperAudio,
} from './page-curl-engine.mjs';
import {renderMonthTexture} from './month-texture.mjs';

const PAD_RATIO = 0.07;
const DRAG_THRESHOLD_PX = 8;
const COMMIT_PROGRESS = 0.32;
const COMMIT_VELOCITY = 1.1;
const PEEK_PROGRESS = 0.075;
const PEEK_ZONE_PX = 54;
const DRAG_ZONE_PX = 84;
const ANIMATE_TIME_SCALE = 0.42;
const PEEK_TIME_SCALE = 0.72;

// ---------------------------------------------------------------------------
// Existing Tear-Page DOM Snapshot Helpers (kept for style === 'tear')
// ---------------------------------------------------------------------------

function paintedCell(source, maxLines) {
  const copy = document.createElement(['div', 'strong', 's', 'mark'].includes(source.localName) ? source.localName : 'span');
  copy.className = source.className;
  if (source.dataset.kind) copy.dataset.kind = source.dataset.kind;
  if (source.dataset.list) {
    copy.dataset.list = source.dataset.list;
    copy.dataset.marker = source.dataset.marker;
  }
  if (source.hasAttribute('aria-current')) copy.classList.add('painted-today');
  if (source.hasAttribute('aria-checked')) copy.setAttribute('aria-checked', source.getAttribute('aria-checked'));
  if (source.childElementCount === 0) {
    copy.textContent = source.textContent.slice(0, 600);
    return copy;
  }
  const limit = source.classList.contains('preview') ? maxLines : Infinity;
  for (let i = 0; i < Math.min(source.childNodes.length, limit); i++) {
    const child = source.childNodes[i];
    if (child.nodeType === Node.TEXT_NODE) copy.append(child.data.slice(0, 600));
    else if (child.nodeType === Node.ELEMENT_NODE && !child.hidden && !child.isContentEditable && child.localName !== 'textarea') {
      copy.append(paintedCell(child, maxLines));
    }
  }
  return copy;
}

function paintPage(days, maxLines) {
  const frame = document.createElement('div');
  frame.className = 'month-frame outgoing';
  frame.style.setProperty('--weeks', days.style.getPropertyValue('--weeks'));
  for (const cell of days.children) frame.append(paintedCell(cell, maxLines));
  return frame;
}

function tornOutline(direction) {
  const depths = [2, 5, 3, 8, 4, 2, 6, 4, 1, 3, 7];
  const points = direction > 0 ? ['0 0', '100% 0'] : ['0 100%', '100% 100%'];
  for (let i = 100; i >= 0; i--) {
    const depth = depths[i % depths.length];
    const y = direction > 0 ? 'calc(100% - ' + depth + 'px)' : depth + 'px';
    points.push(i + '% ' + y);
  }
  return 'polygon(' + points.join(',') + ')';
}

function paperTearEdge(outgoing, direction) {
  const edge = document.createElement('span');
  edge.className = 'paper-edge tear-edge';
  outgoing.style.clipPath = tornOutline(direction);
  outgoing.append(edge);
  return edge;
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function inferMonthFromDom(days) {
  const cell = days.querySelector('.day:not(.adjacent)[data-date]');
  return cell?.dataset.date?.slice(0, 7) || '';
}

function inferTodayFromDom(days) {
  return days.querySelector('.day[aria-current="date"]')?.dataset.date || '';
}

function isDarkTheme() {
  return document.body.dataset.effect === 'meteor' && !document.body.classList.contains('has-background');
}

function themeSignature() {
  return `${document.body.dataset.effect || ''}|${document.body.dataset.season || ''}|${document.body.classList.contains('has-background') ? '1' : '0'}`;
}

// ---------------------------------------------------------------------------
// Main Month Transition Controller (Static-Dynamic Separation)
// ---------------------------------------------------------------------------

export function createMonthTransition(sheet, days, options = {}) {
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  const viewport = document.createElement('div');
  viewport.className = 'month-viewport';
  days.replaceWith(viewport);
  viewport.append(days);

  const textureCache = createTextureCache(12);
  const paperAudio = createPaperAudio();

  let dataVersion = 0;
  let activeTear = null;
  let curlLayer = null;
  let curlCanvas = null;
  let curlRenderer = null;
  let curlFrame = 0;
  let curlSession = null; // { mode: 'animate'|'peek'|'drag'|'snapback', state:{p,v}, target, alpha, preset, direction, width, height, dpr, padX, padY }
  let pendingDrag = null;
  let suppressClickUntil = 0;

  const getMonth = () => options.getMonth?.() || inferMonthFromDom(days);
  const getToday = () => options.getToday?.() || inferTodayFromDom(days);
  const getBody = date => options.getBody?.(date) || '';
  const hasConflict = date => options.hasConflict?.(date) || false;
  const getStyle = () => options.getStyle?.() || document.getElementById('turn-style')?.value || 'curl';
  const getPaperId = () => options.getPaperPreset?.() || document.getElementById('turn-paper')?.value || 'calendar';
  const canInteract = () => (options.canDrag ? options.canDrag() : !sheet.hidden && !document.querySelector('dialog[open]'));

  let pendingInvalidation = null;

  function invalidateCache(monthPrefix) {
    dataVersion++;
    if (curlSession) {
      pendingInvalidation = pendingInvalidation === '' || !monthPrefix ? '' : monthPrefix;
      return;
    }
    textureCache.invalidate(monthPrefix);
  }

  function ensureCurlOverlay(width, height, dpr) {
    const padX = Math.round(width * PAD_RATIO);
    const padY = Math.round(height * PAD_RATIO);
    const totalW = width + padX * 2;
    const totalH = height + padY * 2;
    const pixelW = Math.max(1, Math.round(totalW * dpr));
    const pixelH = Math.max(1, Math.round(totalH * dpr));

    if (!curlLayer) {
      curlLayer = document.createElement('div');
      curlLayer.className = 'month-motion page-curl-layer';
      curlLayer.setAttribute('aria-hidden', 'true');
      curlLayer.inert = true;
      curlCanvas = document.createElement('canvas');
      curlCanvas.className = 'page-curl-canvas';
      curlLayer.append(curlCanvas);
    }

    curlLayer.style.left = `-${padX}px`;
    curlLayer.style.top = `-${padY}px`;
    curlLayer.style.width = `${totalW}px`;
    curlLayer.style.height = `${totalH}px`;

    if (curlCanvas.width !== pixelW || curlCanvas.height !== pixelH) {
      curlCanvas.width = pixelW;
      curlCanvas.height = pixelH;
    }

    if (!curlLayer.isConnected) {
      viewport.append(curlLayer);
    }

    if (!curlRenderer) {
      curlRenderer = createPageCurlRenderer(curlCanvas, fresh => {
        curlCanvas = fresh;
      });
    }
    return { padX, padY, pixelW, pixelH };
  }

  function getMonthTexture(ym, width, height, dpr) {
    const key = `${ym}|${Math.round(width)}x${Math.round(height)}@${dpr}|${themeSignature()}|${dataVersion}`;
    let cached = textureCache.get(key);
    if (!cached) {
      cached = renderMonthTexture({
        ym,
        today: getToday(),
        width,
        height,
        dpr,
        daysEl: days,
        getBody,
        hasConflict,
      });
      textureCache.set(key, cached);
    }
    return cached;
  }

  function stopCurl() {
    if (curlFrame) {
      cancelAnimationFrame(curlFrame);
      curlFrame = 0;
    }
    curlSession = null;
    pendingDrag = null;
    days.classList.remove('curl-hidden');
    viewport.classList.remove('is-curling');
    sheet.classList.remove('is-curling');
    if (curlRenderer) {
      curlRenderer.dispose();
      curlRenderer = null;
    }
    if (curlLayer?.isConnected) {
      curlLayer.remove();
    }
    curlLayer = null;
    curlCanvas = null;
    if (pendingInvalidation !== null) {
      const prefix = pendingInvalidation;
      pendingInvalidation = null;
      textureCache.invalidate(prefix || undefined);
    }
  }

  function stopTear() {
    if (!activeTear) return;
    for (const animation of activeTear.animations) {
      animation.onfinish = null;
      animation.cancel();
    }
    activeTear.layer.remove();
    activeTear = null;
  }

  function cancel() {
    stopTear();
    stopCurl();
  }

  function renderCurrentFrame() {
    if (!curlSession || !curlRenderer) return;
    const s = curlSession;
    const sheetRadius = parseFloat(getComputedStyle(sheet).borderBottomLeftRadius) || 13;
    curlRenderer.render({
      canvasWidth: s.pixelW,
      canvasHeight: s.pixelH,
      cardWidth: s.width * s.dpr,
      cardHeight: s.height * s.dpr,
      progress: clamp(s.state.p, 0, 1),
      alpha: s.alpha,
      radius: s.preset.radius,
      cornerRadiusPx: sheetRadius * s.dpr,
      darkMode: isDarkTheme(),
    });
    if (curlLayer) {
      curlLayer.dataset.progress = s.state.p.toFixed(3);
      curlLayer.dataset.engine = curlRenderer.engine;
    }
  }

  function tickCurl(now) {
    curlFrame = 0;
    if (!curlSession) return;
    const s = curlSession;
    const dt = s.lastTime ? (now - s.lastTime) / 1000 : 1 / 60;
    s.lastTime = now;

    if (s.mode === 'drag') {
      renderCurrentFrame();
      return;
    }

    const timeScale = s.mode === 'animate' ? ANIMATE_TIME_SCALE : PEEK_TIME_SCALE;
    const settled = stepSpring(s.state, s.target, dt * timeScale, s.preset);
    renderCurrentFrame();

    if (settled) {
      if (s.mode === 'peek' && s.target > 0.001) {
        // Stay at subtle lifted corner while pointer hovers bottom edge.
        return;
      }
      stopCurl();
      return;
    }

    curlFrame = requestAnimationFrame(tickCurl);
  }

  function startCurlLoop() {
    if (!curlFrame) {
      if (curlSession) curlSession.lastTime = performance.now();
      curlFrame = requestAnimationFrame(tickCurl);
    }
  }

  function runCurl(direction, change, opts = {}) {
    stopTear();
    const fromMonth = opts.fromMonth || inferMonthFromDom(days) || getMonth();
    const rect = days.getBoundingClientRect();
    const width = Math.round(rect.width);
    const height = Math.round(rect.height);
    if (!fromMonth || width <= 0 || height <= 0) {
      stopCurl();
      change();
      return;
    }

    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const fromTex = getMonthTexture(fromMonth, width, height, dpr);

    // Mount target month into DOM immediately (hidden behind WebGL overlay during curl)
    change();
    const toMonth = opts.toMonth || inferMonthFromDom(days) || getMonth();
    if (!toMonth || toMonth === fromMonth || sheet.hidden) {
      stopCurl();
      return;
    }

    const toTex = getMonthTexture(toMonth, width, height, dpr);
    const { padX, padY, pixelW, pixelH } = ensureCurlOverlay(width, height, dpr);
    const preset = getPaperPreset(getPaperId());

    // Next month (direction > 0): current page on top curls up (0 -> 1), revealing next month underneath.
    // Prev month (direction < 0): strict reverse, previous month on top lays down (1 -> 0) over current page.
    const activeTex = direction > 0 ? fromTex : toTex;
    const underTex = direction > 0 ? toTex : fromTex;
    curlRenderer.setTextures(activeTex, underTex);

    const startP = typeof opts.progress === 'number' ? opts.progress : (direction > 0 ? 0 : 1);
    const startV = typeof opts.velocity === 'number' ? opts.velocity * 0.65 : (direction > 0 ? 0.65 : -0.65);
    const target = direction > 0 ? 1 : 0;
    const alpha = typeof opts.alpha === 'number' ? opts.alpha : (direction > 0 ? 0.16 : -0.14);

    curlLayer.dataset.style = 'curl';
    curlLayer.dataset.direction = direction > 0 ? 'next' : 'previous';
    curlLayer.dataset.engine = curlRenderer.engine;

    sheet.classList.add('is-curling');
    viewport.classList.add('is-curling');
    days.classList.add('curl-hidden');

    curlSession = {
      mode: 'animate',
      direction,
      state: { p: startP, v: startV },
      target,
      alpha,
      preset,
      width,
      height,
      dpr,
      padX,
      padY,
      pixelW,
      pixelH,
      lastTime: performance.now(),
    };

    renderCurrentFrame();
    startCurlLoop();
  }

  function runTear(direction, change) {
    cancel();
    const first = days.firstElementChild;
    if (!first || !days.animate) {
      change();
      return;
    }
    const maxLines = Math.ceil(first.clientHeight / 18) + 1;
    const outgoing = paintPage(days, maxLines);
    change();
    if (days.firstElementChild === first || sheet.hidden) return;

    const layer = document.createElement('div');
    layer.className = 'month-motion';
    layer.dataset.direction = direction > 0 ? 'next' : 'previous';
    layer.dataset.style = 'tear';
    layer.setAttribute('aria-hidden', 'true');
    layer.inert = true;
    const track = document.createElement('div');
    track.className = 'month-track';
    const edge = paperTearEdge(outgoing, direction);
    track.append(outgoing);
    layer.append(track);
    viewport.append(layer);

    const timing = { duration: 480, easing: 'cubic-bezier(.36,.04,.24,1)', fill: 'both' };
    const slide = track.animate([
      { transform: 'translateY(0%)' },
      { transform: 'translateY(' + (-direction * 100) + '%)' },
    ], timing);
    const enter = days.animate([
      { transform: 'translateY(' + (direction * 100) + '%)' },
      { transform: 'translateY(0%)' },
    ], timing);
    const lift = outgoing.animate([
      { transform: 'perspective(1100px) rotateZ(0deg) rotateX(0deg)' },
      { offset: 0.22, transform: 'perspective(1100px) rotateZ(' + direction * -0.7 + 'deg) rotateX(' + direction * 4 + 'deg)' },
      { offset: 0.62, transform: 'perspective(1100px) rotateZ(' + direction * -2.8 + 'deg) rotateX(' + direction * 9 + 'deg)' },
      { transform: 'perspective(1100px) rotateZ(' + direction * -5 + 'deg) rotateX(' + direction * 12 + 'deg)' },
    ], timing);
    const shading = edge.animate([
      { opacity: 0, transform: 'scaleY(.05)' },
      { offset: 0.32, opacity: 1, transform: 'scaleY(.88)' },
      { offset: 0.61, opacity: 1, transform: 'scaleY(1)' },
      { opacity: 0, transform: 'scaleY(.25)' },
    ], timing);
    activeTear = { layer, animations: [slide, enter, lift, shading] };
    slide.onfinish = stopTear;
  }

  function run(direction, change, style = getStyle(), opts = {}) {
    if (!days.firstElementChild || sheet.hidden || reduced.matches || document.hidden) {
      cancel();
      change();
      return;
    }
    if (style === 'tear') {
      runTear(direction, change);
    } else {
      runCurl(direction, change, opts);
    }
  }

  // -------------------------------------------------------------------------
  // Desktop Hover Affordance (Bottom-edge subtle corner lift p ≈ 0.075)
  // -------------------------------------------------------------------------

  function beginPeek(normX) {
    const curMonth = getMonth();
    const rect = days.getBoundingClientRect();
    const width = Math.round(rect.width);
    const height = Math.round(rect.height);
    if (!curMonth || width <= 0 || height <= 0) return;

    const nextMonth = stepMonth(curMonth, 1);
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const curTex = getMonthTexture(curMonth, width, height, dpr);
    const nextTex = getMonthTexture(nextMonth, width, height, dpr);
    const { padX, padY, pixelW, pixelH } = ensureCurlOverlay(width, height, dpr);
    const preset = getPaperPreset(getPaperId());

    curlRenderer.setTextures(curTex, nextTex);
    curlLayer.dataset.style = 'curl';
    curlLayer.dataset.direction = 'next';
    curlLayer.dataset.engine = curlRenderer.engine;

    sheet.classList.add('is-curling');
    viewport.classList.add('is-curling');
    days.classList.add('curl-hidden');

    curlSession = {
      mode: 'peek',
      direction: 1,
      state: { p: 0, v: 0 },
      target: PEEK_PROGRESS,
      alpha: clamp((normX - 0.5) * 0.44, -0.32, 0.32),
      preset,
      width,
      height,
      dpr,
      padX,
      padY,
      pixelW,
      pixelH,
      lastTime: performance.now(),
    };
    startCurlLoop();
  }

  days.addEventListener('pointermove', event => {
    if (event.pointerType === 'touch' || pendingDrag) return;
    if (curlSession && curlSession.mode !== 'peek') return;
    if (getStyle() !== 'curl' || reduced.matches || document.hidden || !canInteract()) {
      if (curlSession?.mode === 'peek') {
        curlSession.target = 0;
        startCurlLoop();
      }
      return;
    }
    if (event.target.closest?.('.inline-editor, button')) {
      if (curlSession?.mode === 'peek') {
        curlSession.target = 0;
        startCurlLoop();
      }
      return;
    }

    const rect = days.getBoundingClientRect();
    const distBottom = rect.bottom - event.clientY;
    const normX = clamp((event.clientX - rect.left) / Math.max(1, rect.width), 0, 1);

    if (distBottom >= 0 && distBottom <= PEEK_ZONE_PX) {
      if (!curlSession) {
        beginPeek(normX);
      } else if (curlSession.mode === 'peek') {
        curlSession.target = PEEK_PROGRESS;
        curlSession.alpha = clamp((normX - 0.5) * 0.44, -0.32, 0.32);
        startCurlLoop();
      }
    } else if (curlSession?.mode === 'peek') {
      curlSession.target = 0;
      startCurlLoop();
    }
  });

  days.addEventListener('pointerleave', () => {
    if (curlSession?.mode === 'peek' && !pendingDrag) {
      curlSession.target = 0;
      startCurlLoop();
    }
  });

  // -------------------------------------------------------------------------
  // Bottom-Edge / Any-Corner Pointer Drag (> 8px activates curl, < 8px clicks)
  // -------------------------------------------------------------------------

  days.addEventListener('pointerdown', event => {
    if (activeTear) {
      for (const animation of activeTear.animations) animation.pause();
    }
    if (event.button !== 0 || getStyle() !== 'curl' || reduced.matches || !canInteract()) return;
    if (event.target.closest?.('.inline-editor, button, .check, .expand, .conflict-flag')) return;

    const rect = days.getBoundingClientRect();
    const distBottom = rect.bottom - event.clientY;
    if (distBottom < 0 || distBottom > DRAG_ZONE_PX) return;

    pendingDrag = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      lastY: event.clientY,
      lastTime: performance.now(),
      velocity: 0,
      rect,
      active: false,
    };
  });

  window.addEventListener('pointermove', event => {
    if (!pendingDrag || event.pointerId !== pendingDrag.pointerId) return;
    const dy = pendingDrag.startY - event.clientY;
    const dx = Math.abs(event.clientX - pendingDrag.startX);

    if (!pendingDrag.active) {
      if (dx > DRAG_THRESHOLD_PX && dx > dy) {
        pendingDrag = null;
        return;
      }
      if (dy <= DRAG_THRESHOLD_PX) return;
      const curMonth = getMonth();
      const { width, height } = pendingDrag.rect;
      if (!curMonth || width <= 0 || height <= 0) {
        pendingDrag = null;
        return;
      }
      pendingDrag.active = true;
      suppressClickUntil = performance.now() + 600;

      const nextMonth = stepMonth(curMonth, 1);
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const curTex = getMonthTexture(curMonth, width, height, dpr);
      const nextTex = getMonthTexture(nextMonth, width, height, dpr);
      const { padX, padY, pixelW, pixelH } = ensureCurlOverlay(width, height, dpr);
      const preset = getPaperPreset(getPaperId());

      curlRenderer.setTextures(curTex, nextTex);
      curlLayer.dataset.style = 'curl';
      curlLayer.dataset.direction = 'next';
      curlLayer.dataset.engine = curlRenderer.engine;

      sheet.classList.add('is-curling');
      viewport.classList.add('is-curling');
      days.classList.add('curl-hidden');

      curlSession = {
        mode: 'drag',
        direction: 1,
        state: { p: 0.01, v: 0 },
        target: 0,
        alpha: 0,
        preset,
        width,
        height,
        dpr,
        padX,
        padY,
        pixelW,
        pixelH,
        lastTime: performance.now(),
      };
    }

    if (!curlSession) return;
    const now = performance.now();
    const dt = Math.max(0.004, (now - pendingDrag.lastTime) / 1000);
    const dragSpan = Math.max(120, pendingDrag.rect.height * 0.72);
    const nextP = clamp(dy / dragSpan, 0.005, 0.99);
    const instV = (pendingDrag.lastY - event.clientY) / dragSpan / dt;
    pendingDrag.velocity = pendingDrag.velocity * 0.55 + instV * 0.45;
    pendingDrag.lastY = event.clientY;
    pendingDrag.lastTime = now;

    const normX = clamp((event.clientX - pendingDrag.rect.left) / Math.max(1, pendingDrag.rect.width), 0, 1);
    curlSession.state.p = nextP;
    curlSession.state.v = pendingDrag.velocity;
    curlSession.alpha = clamp((normX - 0.5) * 0.65, -0.45, 0.45);
    renderCurrentFrame();
  });

  function finishDrag(event) {
    if (activeTear) {
      for (const animation of activeTear.animations) {
        if (animation.playState === 'paused') animation.play();
      }
    }
    if (!pendingDrag || event.pointerId !== pendingDrag.pointerId) return;
    const drag = pendingDrag;
    pendingDrag = null;
    if (!drag.active || !curlSession) return;

    suppressClickUntil = performance.now() + 300;
    const shouldCommit = event.type === 'pointerup'
      && (curlSession.state.p > COMMIT_PROGRESS || drag.velocity > COMMIT_VELOCITY);

    if (shouldCommit && options.onCommitMonth) {
      const progress = curlSession.state.p;
      const velocity = clamp(Math.max(drag.velocity, 1.1), 1.1, 2.2);
      const alpha = curlSession.alpha;
      options.onCommitMonth(1, { progress, velocity, alpha });
    } else {
      curlSession.mode = 'snapback';
      curlSession.target = 0;
      curlSession.state.v = Math.min(drag.velocity, 0);
      startCurlLoop();
    }
  }

  window.addEventListener('pointerup', finishDrag);
  window.addEventListener('pointercancel', finishDrag);

  // Prevent a completed drag gesture from accidentally clicking a day cell.
  days.addEventListener('click', event => {
    if (performance.now() < suppressClickUntil) {
      event.preventDefault();
      event.stopPropagation();
    }
  }, true);

  window.addEventListener('blur', cancel);
  reduced.addEventListener('change', cancel);
  document.addEventListener('visibilitychange', cancel);
  window.addEventListener('resize', () => {
    cancel();
    invalidateCache();
  });

  return {
    run,
    cancel,
    invalidateCache,
    playFallbackSound(velocity = 2.0) {
      paperAudio.playRustle(velocity);
    },
    triggerNextMonth(change, style = getStyle()) {
      run(1, change, style);
    },
    triggerPrevMonth(change, style = getStyle()) {
      run(-1, change, style);
    },
    get engine() {
      return curlRenderer?.engine || 'idle';
    },
  };
}
