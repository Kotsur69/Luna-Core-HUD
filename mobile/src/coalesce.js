// LunaCore phone - many change events become few pulls (pure, timers injected).
// A plain debounce starves: while Claude writes, a change lands every 300 ms
// and the quiet moment it waits for never comes. So: run after `wait` of
// quiet, `maxWait` after the first event at the latest, and never two at once
// (a pull that a newer one overtakes is thrown away by the views).

/**
 * @param {{run: () => Promise<unknown>|unknown, wait: () => number, maxWait: () => number,
 *   now?: () => number, setTimer?: Function, clearTimer?: Function}} opts
 * @returns {() => void} call it on every event
 */
export function createCoalescer({ run, wait, maxWait, now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout }) {
  let timer = null;
  let first = 0;
  let running = false;
  let again = false;

  async function fire() {
    timer = null;
    first = 0;
    running = true;
    try {
      await run();
    } catch {
      // The views show their own errors.
    } finally {
      running = false;
      if (again) {
        again = false;
        poke();
      }
    }
  }

  function poke() {
    if (running) {
      again = true;
      return;
    }
    const t = now();
    if (!first) first = t;
    if (timer !== null) clearTimer(timer);
    timer = setTimer(fire, Math.max(0, Math.min(wait(), first + maxWait() - t)));
  }
  return poke;
}
