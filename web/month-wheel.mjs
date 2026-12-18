const gestureGap = 180;
const momentumGap = 350;
const turnDistance = 40;
const repeatDistance = 80;
const repeatInterval = 350;
const postTurnRefractory = 160;

export function bindMonthWheel(element, {canNavigate, onStep}) {
  let lastEvent = -Infinity;
  let distance = 0;
  let lastStep = 0;
  let lastTurnAt = -Infinity;
  let inputDirection = 0;
  let peak = 0;
  let lastMag = 0;
  let trough = Infinity;
  let coasting = false;
  let ignored = false;

  element.addEventListener('wheel', event => {
    const {deltaMode, deltaX, deltaY} = event;
    const direction = Math.sign(deltaY);
    // A mouse line or page is a discrete increment; trackpad pixels arrive in batches.
    const unit = deltaMode === 0 ? 1 : turnDistance;
    const magnitude = Math.abs(deltaY) * unit;
    const reaccelerated = magnitude >= 6 && magnitude > lastMag + 2 && magnitude >= trough * 1.5;
    const gap = event.timeStamp - lastEvent;
    // A delayed, still-fading pixel event may belong to the same momentum tail.
    const delayedMomentum = coasting && deltaMode === 0 && direction === inputDirection
      && !reaccelerated && gap <= momentumGap;
    if (gap > gestureGap && !delayedMomentum) {
      distance = 0;
      lastStep = 0;
      inputDirection = 0;
      peak = 0;
      lastMag = 0;
      trough = Infinity;
      coasting = false;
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
    if (Math.abs(deltaY) <= Math.abs(deltaX)) {
      if (Math.abs(deltaX) * unit >= turnDistance) ignored = true;
      return;
    }
    event.preventDefault();
    if (direction !== inputDirection) {
      inputDirection = direction;
      distance = 0;
      peak = magnitude;
      lastMag = magnitude;
      trough = magnitude;
      coasting = false;
    }

    const repeating = direction === lastStep;
    const sinceTurn = event.timeStamp - lastTurnAt;

    if (deltaMode === 0) {
      if (coasting) {
        trough = Math.min(trough, magnitude);
        // Exit momentum coasting only when the user clearly re-applies force.
        if (reaccelerated) {
          coasting = false;
          peak = magnitude;
          trough = magnitude;
          distance = 0;
        } else {
          lastMag = magnitude;
          return;
        }
      } else {
        if (magnitude > peak) peak = magnitude;
        // Allow sub-pixel jitter while detecting a meaningful drop even after a light swipe.
        if (repeating && (magnitude < 2 || (peak - magnitude >= 1 && magnitude < peak * 0.85))) {
          coasting = true;
          trough = magnitude;
          distance = 0;
          lastMag = magnitude;
          return;
        }
      }
    }
    lastMag = magnitude;

    // Ignore residual impulse immediately after a page turn so a single flick's peak
    // cannot pre-charge a second page flip.
    if (repeating && sinceTurn < postTurnRefractory) return;

    distance += magnitude;
    if (distance < (repeating ? repeatDistance : turnDistance)) return;
    if (repeating && sinceTurn < repeatInterval) return;

    lastStep = direction;
    lastTurnAt = event.timeStamp;
    distance = 0;
    onStep(direction);
  }, {passive: false});
}
