const gestureGap = 180;
const turnDistance = 40;
const repeatDistance = 112;
const repeatInterval = 350;

export function bindMonthWheel(element, {canNavigate, onStep}) {
  let lastEvent = -Infinity;
  let distance = 0;
  let lastStep = 0;
  let lastTurnAt = -Infinity;
  let inputDirection = 0;
  let strength = 0;
  let ignored = false;
  element.addEventListener('wheel', event => {
    if (event.timeStamp - lastEvent > gestureGap) {
      distance = 0;
      lastStep = 0;
      inputDirection = 0;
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
    const magnitude = Math.abs(deltaY) * unit;
    if (direction !== inputDirection) {
      inputDirection = direction;
      distance = 0;
      strength = magnitude;
    }
    const repeating = direction === lastStep;
    // Wheel events carry no portable momentum phase. Compare the current pixel
    // impulse with recent ones so a decaying tail cannot trigger another page.
    const fading = deltaMode === 0 && (magnitude < 2 || magnitude < strength * .90);
    strength += (magnitude - strength) * .16;
    if (repeating && fading) return;

    distance += magnitude;
    if (distance < (repeating ? repeatDistance : turnDistance)) return;
    if (repeating && event.timeStamp - lastTurnAt < repeatInterval) return;
    lastStep = direction;
    lastTurnAt = event.timeStamp;
    distance = 0;
    onStep(direction);
  }, {passive: false});
}
