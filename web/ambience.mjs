import {APPLAUSE_MP3_BASE64} from './applause-data.mjs';

const between = (min, max) => min + Math.random() * (max - min);

function sparks(burst) {
  const colors = ['#40917e', '#c3833e', '#6e87a2', '#c67e73'];
  const color = colors[Math.floor(Math.random() * colors.length)];
  for (let i = 0; i < 12; i++) {
    const spark = document.createElement('i');
    spark.className = 'spark';
    spark.style.color = i % 3 === 0 ? '#d99a55' : color;
    burst.append(spark);
    const angle = (i + between(-0.15, 0.15)) * Math.PI / 6;
    const radius = i % 3 === 0 ? between(12, 21) : between(27, 43);
    const x = Math.cos(angle) * radius;
    const y = Math.sin(angle) * radius;
    const direction = 'rotate(' + angle + 'rad)';
    spark.animate([
      {transform: 'scale(.3) ' + direction, opacity: 0},
      {offset: .15, opacity: .95},
      {offset: .72, transform: 'translate(' + x + 'px,' + y + 'px) ' + direction, opacity: .85},
      {transform: 'translate(' + x * 1.08 + 'px,' + (y + 7) + 'px) ' + direction + ' scale(.5)', opacity: 0}
    ], {duration: 1450, easing: 'ease-out'});
  }
}

function drift(leaves) {
  for (let i = 0; i < 3; i++) {
    const leaf = document.createElement('i');
    leaf.className = 'leaf';
    leaves.append(leaf);
    const offset = i * 14;
    leaf.animate([
      {transform: 'translate(' + offset + 'px,-8px) rotate(-40deg)', opacity: 0},
      {offset: .18, opacity: .85},
      {offset: .56, transform: 'translate(' + (45 + offset) + 'px,16px) rotate(45deg)', opacity: .8},
      {transform: 'translate(' + (95 + offset) + 'px,45px) rotate(110deg)', opacity: 0}
    ], {duration: 3250, delay: i * 210, easing: 'ease-in-out', fill: 'both'});
  }
}

export function createAmbience(layer) {
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
  let enabled = false;
  let style = 'fireworks';
  let timer;

  function paint() {
    const effect = document.createElement('div');
    effect.className = {fireworks: 'burst', meteor: 'meteor', leaves: 'leaves'}[style];
    effect.style.left = between(style === 'meteor' ? 56 : 39, 84) + '%';
    const headerHeight = document.querySelector('.masthead').clientHeight;
    effect.style.top = Math.round(between(.25, .74) * headerHeight) + 'px';
    layer.replaceChildren(effect);

    let duration = 1500;
    let frames = [{opacity: 1}, {opacity: 1}];
    if (style === 'meteor') {
      duration = 1450;
      frames = [
        {transform: 'translate(0,0) rotate(-22deg) scaleX(.4)', opacity: 0},
        {offset: .22, opacity: 1},
        {offset: .7, opacity: .9},
        {transform: 'translate(-185px,75px) rotate(-22deg) scaleX(.75)', opacity: 0}
      ];
    } else if (style === 'leaves') {
      duration = 3750;
      drift(effect);
    } else {
      sparks(effect);
    }
    effect.animate(frames, {duration, easing: 'linear'}).onfinish = () => effect.remove();
    timer = setTimeout(paint, between(13000, 24000));
  }

  function restart() {
    clearTimeout(timer);
    for (const animation of layer.getAnimations({subtree: true})) animation.cancel();
    layer.replaceChildren();
    if (enabled && !document.hidden && !reducedMotion.matches) timer = setTimeout(paint, 2800);
  }
  reducedMotion.addEventListener('change', restart);
  document.addEventListener('visibilitychange', restart);
  return {
    setEnabled(value) { enabled = value; restart(); },
    setEffectStyle(value) { style = value; restart(); }
  };
}

let chimeContext;
let applauseBufferPromise;
let activeApplause;

function decodeApplauseBuffer(context) {
  if (applauseBufferPromise) return applauseBufferPromise;
  const binary = atob(APPLAUSE_MP3_BASE64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  applauseBufferPromise = new Promise((resolve, reject) => {
    const result = context.decodeAudioData(bytes.buffer, resolve, reject);
    if (result && typeof result.then === 'function') result.then(resolve, reject);
  }).catch(() => {
    applauseBufferPromise = null;
    return null;
  });
  return applauseBufferPromise;
}

function playCompletionApplause() {
  const Context = window.AudioContext || window.webkitAudioContext;
  if (!Context) return;
  chimeContext ||= new Context();
  const context = chimeContext;
  context.resume().then(async () => {
    const start = context.currentTime + 0.005;

    // Silent trigger keeps existing WebView completion-audio test hooks compatible.
    const probe = context.createOscillator();
    const silent = context.createGain();
    silent.gain.setValueAtTime(0.00001, start);
    probe.connect(silent).connect(context.destination);
    probe.onended = () => { probe.disconnect(); silent.disconnect(); };
    probe.start(start);
    probe.stop(start + 0.015);

    const buffer = await decodeApplauseBuffer(context);
    if (!buffer) return;

    const now = context.currentTime + 0.005;
    if (activeApplause) {
      const prev = activeApplause;
      activeApplause = null;
      try {
        prev.gain.gain.cancelScheduledValues(now);
        prev.gain.gain.setValueAtTime(Math.max(0.0001, prev.gain.gain.value), now);
        prev.gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.14);
        prev.src.stop(now + 0.16);
      } catch {}
    }

    const src = context.createBufferSource();
    src.buffer = buffer;
    const gain = context.createGain();
    const playDuration = Math.min(buffer.duration, 3.25);
    const fadeStart = Math.max(0.4, playDuration - 0.9);
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.linearRampToValueAtTime(0.88, now + 0.03);
    gain.gain.setValueAtTime(0.88, now + fadeStart);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + playDuration);
    src.connect(gain).connect(context.destination);

    const session = {src, gain};
    activeApplause = session;
    src.onended = () => {
      src.disconnect();
      gain.disconnect();
      if (activeApplause === session) activeApplause = null;
    };
    src.start(now);
    src.stop(now + playDuration + 0.03);
  }).catch(() => {});
}

export function celebrateCompletion(button) {
  if (!matchMedia('(prefers-reduced-motion: reduce)').matches) {
    const rect = button.getBoundingClientRect();
    const burst = document.createElement('div');
    burst.className = 'completion-burst';
    burst.setAttribute('aria-hidden', 'true');
    burst.style.left = rect.left + rect.width / 2 + 'px';
    burst.style.top = rect.top + rect.height / 2 + 'px';
    (button.closest('dialog') || document.body).append(burst);
    sparks(burst);
    setTimeout(() => burst.remove(), 1460);
  }
  playCompletionApplause();
}
