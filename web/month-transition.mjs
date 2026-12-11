// Only copy the visible part of a plan onto the decorative, departing page.
function paintedCell(source, maxLines) {
  const copy = document.createElement(source.localName === 'div' ? 'div' : 'span');
  copy.className = source.className;
  if (source.dataset.kind) copy.dataset.kind = source.dataset.kind;
  if (source.hasAttribute('aria-current')) copy.classList.add('painted-today');
  if (source.hasAttribute('aria-checked')) copy.setAttribute('aria-checked', source.getAttribute('aria-checked'));
  if (source.childElementCount === 0) {
    copy.textContent = source.textContent.slice(0, 600);
    return copy;
  }
  const limit = source.classList.contains('preview') ? maxLines : Infinity;
  for (let i = 0; i < Math.min(source.children.length, limit); i++) {
    const child = source.children[i];
    if (!child.hidden && child.localName !== 'textarea') copy.append(paintedCell(child, maxLines));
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

function paperEdge(outgoing, direction, style) {
  const edge = document.createElement('span');
  edge.className = 'paper-edge ' + (style === 'tear' ? 'tear-edge' : 'curl-back');
  if (style === 'tear') {
    outgoing.style.clipPath = tornOutline(direction);
  } else {
    // The faint reverse print makes the curved strip read as the back of this sheet.
    const numbers = [...outgoing.querySelectorAll('.day-number')];
    for (const number of direction > 0 ? numbers.slice(-7) : numbers.slice(0, 7)) {
      const print = document.createElement('span');
      print.textContent = number.textContent;
      edge.append(print);
    }
  }
  outgoing.append(edge);
  return edge;
}

export function createMonthTransition(sheet, days) {
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  const viewport = document.createElement('div');
  viewport.className = 'month-viewport';
  days.replaceWith(viewport);
  viewport.append(days);
  let active = null;
  function cancel() {
    if (!active) return;
    for (const animation of active.animations) {
      animation.onfinish = null;
      animation.cancel();
    }
    active.layer.remove();
    active = null;
  }

  function run(direction, change, style = 'curl') {
    cancel();
    const first = days.firstElementChild;
    if (!first || sheet.hidden || reduced.matches || document.hidden || !days.animate) {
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
    layer.dataset.style = style;
    layer.setAttribute('aria-hidden', 'true');
    layer.inert = true;
    const track = document.createElement('div');
    track.className = 'month-track';
    const edge = paperEdge(outgoing, direction, style);
    track.append(outgoing);
    layer.append(track);
    viewport.append(layer);

    const timing = {duration: 350, easing: 'cubic-bezier(.36,.04,.24,1)', fill: 'both'};
    const slide = track.animate([
      {transform: 'translateY(0%)'}, {transform: 'translateY(' + (-direction * 100) + '%)'}
    ], timing);
    const enter = days.animate([
      {transform: 'translateY(' + (direction * 100) + '%)'}, {transform: 'translateY(0%)'}
    ], timing);
    const flat = 'perspective(1400px) rotateX(0deg)';
    const lift = outgoing.animate(style === 'tear' ? [
      {transform: 'perspective(1100px) rotateZ(0deg) rotateX(0deg)'},
      {offset: .22, transform: 'perspective(1100px) rotateZ(' + direction * -.7 + 'deg) rotateX(' + direction * 4 + 'deg)'},
      {offset: .62, transform: 'perspective(1100px) rotateZ(' + direction * -2.8 + 'deg) rotateX(' + direction * 9 + 'deg)'},
      {transform: 'perspective(1100px) rotateZ(' + direction * -5 + 'deg) rotateX(' + direction * 12 + 'deg)'}
    ] : [
      {transform: flat},
      {offset: .48, transform: 'perspective(1400px) rotateX(' + (direction * 12) + 'deg)'},
      {transform: flat}
    ], timing);
    const shading = edge.animate([
      {opacity: 0, transform: 'scaleY(.05)'},
      {offset: .32, opacity: 1, transform: 'scaleY(.88)'},
      {offset: .61, opacity: 1, transform: 'scaleY(1)'},
      {opacity: 0, transform: 'scaleY(.25)'}
    ], timing);
    active = {layer, animations: [slide, enter, lift, shading]};
    slide.onfinish = cancel;
  }
  // Keep the date under a pressed pointer still until the browser delivers its click.
  days.addEventListener('pointerdown', () => {
    if (active) for (const animation of active.animations) animation.pause();
  });
  function resume() {
    if (active) for (const animation of active.animations) {
      if (animation.playState === 'paused') animation.play();
    }
  }
  window.addEventListener('pointerup', resume);
  window.addEventListener('pointercancel', resume);
  window.addEventListener('blur', cancel);
  reduced.addEventListener('change', cancel);
  document.addEventListener('visibilitychange', cancel);
  window.addEventListener('resize', cancel);
  return {run, cancel};
}
