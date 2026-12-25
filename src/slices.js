// ============================================================================
// LunaCore - long synchronous work in short slices
// ----------------------------------------------------------------------------
// The main process also draws the terminals: half a second of parsing in one
// go is half a second in which nothing in the HUD answers. This runs a
// generator's steps for a few milliseconds at a time and lets the event loop
// (PTY output, IPC, timers) run in between. Work that fits into the first
// slice is done before the call returns.
// ============================================================================

'use strict';

/** How long one slice may hold the event loop: about half a 60 Hz frame. */
const SLICE_MS = 8;

/**
 * @param {Generator} steps the work; every `yield` is a point where it may pause
 * @param {{sliceMs?: number, onDone: () => void, now?: () => number,
 *   defer?: (fn: () => void) => unknown, undefer?: (handle: unknown) => void}} opts
 *   onDone runs once after the last step, never after a cancel
 * @returns {{readonly done: boolean, cancel: () => void}} cancel() is safe from
 *   inside a step: that step ends normally, the next one does not start
 */
function runInSlices(steps, {
  sliceMs = SLICE_MS,
  onDone,
  now = () => performance.now(),
  defer = setImmediate,
  undefer = clearImmediate,
}) {
  let done = false;
  let cancelled = false;
  let running = false;
  let next = null;

  const slice = () => {
    next = null;
    const until = now() + sliceMs;
    running = true;
    try {
      do {
        done = steps.next().done === true;
      } while (!done && !cancelled && now() < until);
    } finally {
      running = false;
    }
    if (done) onDone();
    else if (cancelled) steps.return();
    else next = defer(slice);
  };
  slice();

  return {
    get done() {
      return done;
    },
    cancel() {
      if (done || cancelled) return;
      cancelled = true;
      if (next !== null) undefer(next);
      next = null;
      if (!running) steps.return(); // runs the generator's own clean-up
    },
  };
}

module.exports = { runInSlices, SLICE_MS };
