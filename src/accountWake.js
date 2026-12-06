// ============================================================================
// LunaCore - waking work that waits on a Claude account
// ----------------------------------------------------------------------------
// Two things can wait on a Claude usage limit: a God Mode run (its 'claude'
// pause, src/orchestra.js) and a Luna's Work run (its 'limit' wait,
// src/lunaswork.js). Both armed a timer at the reset the CLI reported. When an
// account has room sooner, they go on now:
//
//   check()          after every usage reading. Luna's Work is told on every
//                    reading with a free account (it ignores the call unless it
//                    waits on Claude). God Mode only when an account BECOMES
//                    free (none free -> one free), so a run whose own pause
//                    came from a failover guard is not pasted "continue" on
//                    every reading.
//   reserveChanged() Mati changed an account's reserve cap. A cap that held the
//                    account back left a cooldown behind (the stored limit and
//                    the God Mode registry's memory, both until the window's
//                    reset). When the account's last reading is under the new
//                    cap and under 100%, that cooldown is cleared and both
//                    kinds of wait are woken.
// ============================================================================

'use strict';

const { hasRoom } = require('./accountreserve');

/**
 * @param {{
 *   freeAccount: () => object|null,
 *   cooldownUntil: (id:string) => number|null,
 *   accountTargets: () => Array<{id:string, reserve?:object|null}>,
 *   readings: () => Map<string, Array<object>>|null,
 *   clearLimit: (id:string) => unknown,
 *   wakeGodMode: () => unknown,
 *   wakeLunasWork: () => unknown,
 *   now?: () => number,
 *   log?: (line:string) => void,
 * }} deps
 */
function createAccountWake(deps) {
  const now = deps.now || Date.now;
  const log = deps.log || (() => {});
  // Treated as "none free" at start: a God Mode pause restored after a restart
  // ends on the first reading that finds a free account.
  let wasFree = false;

  function safely(what, fn) {
    try {
      fn();
    } catch (err) {
      log(`[accounts] ${what} failed: ${(err && err.message) || err}`);
    }
  }

  /**
   * @param {{force?:boolean}} [opts] force: wake God Mode even when an account was free already
   * @returns {boolean} whether an account is free
   */
  function check({ force = false } = {}) {
    let free = false;
    safely('free-account check', () => {
      free = Boolean(deps.freeAccount());
    });
    const rose = free && (!wasFree || force);
    wasFree = free;
    if (rose) safely('God Mode wake', () => deps.wakeGodMode());
    if (free) safely("Luna's Work wake", () => deps.wakeLunasWork());
    return free;
  }

  /**
   * @param {string} id the account whose reserve was just saved
   * @returns {boolean} whether its cooldown was cleared
   */
  function reserveChanged(id) {
    let cleared = false;
    safely('reserve change', () => {
      // No cooldown left behind: nothing to clear, and no other pause is ended.
      const until = deps.cooldownUntil(id);
      if (!Number.isFinite(until) || until <= now()) return;
      const account = (deps.accountTargets() || []).find((a) => a && a.id === id);
      const readings = deps.readings();
      const limits = readings && typeof readings.get === 'function' ? readings.get(id) : null;
      if (!account || !hasRoom(account.reserve, limits, now())) return;
      deps.clearLimit(id);
      cleared = true;
      log(`[accounts] reserve of ${id} changed and it has room now - its cooldown is cleared`);
    });
    if (cleared) check({ force: true });
    return cleared;
  }

  return { check, reserveChanged };
}

module.exports = { createAccountWake };
