const gestureGap = 180;
const turnDistance = 40;

export function bindMonthWheel(element, {canNavigate, onStep}) {
  let lastEvent = -Infinity;
  let distance = 0;
  let lastStep = 0;
  let ignored = false;
  element.addEventListener('wheel', event => {
    if (event.timeStamp - lastEvent > gestureGap) {
      distance = 0;
      lastStep = 0;
      ignored = false;
    }
    lastEvent = event.timeStamp;

    if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey
      || event.target.closest?.('textarea, input, select, [contenteditable], dialog') || !canNavigate()) {
      // An editor or dialog may close while its scroll gesture is still coasting.
      ignored = true;
      return;
    }
    if (ignored) return;
    const {deltaMode, deltaX, deltaY} = event;
    // A mouse line or page is a discrete increment; trackpad pixels arrive in batches.
    const unit = deltaMode === 0 ? 1 : turnDistance;
    if (Math.abs(deltaY) <= Math.abs(deltaX)) {
      if (Math.abs(deltaX) * unit >= turnDistance) ignored = true;
      return;
    }
    event.preventDefault();
    const direction = Math.sign(deltaY);
    if (direction !== Math.sign(distance)) distance = 0;
    if (direction === lastStep) return;
    distance += deltaY * unit;
    if (Math.abs(distance) >= turnDistance) {
      lastStep = direction;
      distance = 0;
      onStep(direction);
    }
  }, {passive: false});
}
