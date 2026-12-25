// ============================================================================
// LunaCore - a repeating timer that rests while nobody can see the window
// ----------------------------------------------------------------------------
// setInterval for work that only feeds the screen (a tooltip's "12 s ago", a
// check for deleted files, a git scan). While document.hidden the timer is off
// entirely. On return the work runs at once if a tick was missed; a short trip
// to another window just finishes the interval it interrupted, so switching
// back and forth never adds runs - that matters for the git scan, which starts
// a process per repository.
// ============================================================================

'use strict';

/**
 * @param {() => void} fn
 * @param {number} ms
 * @param {{doc?: Document, now?: () => number, setTimeout?: Function, clearTimeout?: Function}} [deps]
 * @returns {() => void} stops it for good
 */
export function everyVisible(fn, ms, deps = {}) {
  const doc = deps.doc || document;
  const now = deps.now || Date.now;
  const setTimer = deps.setTimeout || ((...args) => setTimeout(...args));
  const clearTimer = deps.clearTimeout || ((id) => clearTimeout(id));
  let last = now();
  let timer = null;

  function arm() {
    if (timer !== null) clearTimer(timer);
    timer = doc.hidden ? null : setTimer(tick, Math.max(0, last + ms - now()));
  }

  function tick() {
    last = now();
    // Armed first: work that throws must not end the timer, as with setInterval.
    timer = null;
    arm();
    fn();
  }

  doc.addEventListener('visibilitychange', arm);
  arm();

  return () => {
    doc.removeEventListener('visibilitychange', arm);
    if (timer !== null) clearTimer(timer);
    timer = null;
  };
}
