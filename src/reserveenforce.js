// ============================================================================
// LunaCore - reserve enforcer: a reached reserve cap stops running work
// ----------------------------------------------------------------------------
// An account's reserve (src/accountreserve.js) makes it count as limited for
// every PICK: new tabs, new God Mode workers and failover targets skip it.
// That alone never touched work already running on it - the limit handler
// (main's onUsageLimit) only fires when the CLI itself hits the real wall, so
// a tab or worker kept spending past the cap while the Usage panel showed the
// account greyed out.
//
// This closes that gap. A session that is mid-turn on an account at its
// reserve gets the same treatment as a real limit hit (onReserveHit, wired in
// src/main.js): move to another free account, else stop the turn and wait for
// the reset. It is checked
//   - after every usage reading pass (sweep), for sessions working right now
//   - at every turn start (onTurnStart), so a turn that begins on a reserved
//     account is stopped at once, not up to one reading pass later.
// An idle session is left alone: moving it would inject "continue" into a
// conversation nobody asked to go on. Its next turn start is checked instead.
//
// Pure - accounts, readings, sessions and the handler are injected.
// ============================================================================

'use strict';

const { reserveLimits } = require('./accountreserve');

const errText = (err) => (err && err.message) || String(err);

/**
 * After an Esc stop the tab is left alone this long. The status light needs a
 * second to leave "working", so another reading in that second would send a
 * second Esc - and two Escs on an idle prompt open Claude Code's Rewind panel,
 * behind which the tab takes no input. A turn that starts inside the gap is
 * stopped by the next usage reading.
 */
const ESC_GAP_MS = 5000;

/**
 * @param {{
 *   accounts: () => Array<{id:string, reserve?:object|null}>,
 *   readings: () => Map<string, Array<object>>,
 *   sessions: () => Iterable<object>,
 *   isWorking: (session:object) => boolean,
 *   onReserveHit: (session:object, until:number) => void,
 *   now?: () => number,
 *   log?: (line:string) => void,
 * }} deps
 */
function createReserveEnforcer(deps) {
  const now = deps.now || Date.now;
  const log = deps.log || (() => {});
  /** session id -> epoch ms until which it gets no further Esc. */
  const escGaps = new Map();

  /** account id -> epoch ms the reserve holds it until; {} when unreadable. */
  function cooldowns(t) {
    try {
      return reserveLimits(deps.accounts(), deps.readings(), t);
    } catch (err) {
      log(`reserve enforcer: could not read accounts or usage (${errText(err)})`);
      return {};
    }
  }

  /** A live tab that runs on one of the stored Claude accounts. */
  const onAccount = (s) => Boolean(s && s.alive !== false && !s.readOnly && !s.ownBackend && s.accountId);

  /**
   * Hands one session to the limit handler. False when it was stopped a moment
   * ago (ESC_GAP_MS) or the handler threw (logged).
   */
  function hit(session, until) {
    if (escGaps.get(session.id) > now()) return false;
    escGaps.delete(session.id);
    try {
      deps.onReserveHit(session, until);
      return true;
    } catch (err) {
      log(`reserve enforcer: stopping ${session.id} failed (${errText(err)})`);
      return false;
    }
  }

  /**
   * After a usage reading: every working session on an account past its
   * reserve is stopped. Returns how many were handed to the handler.
   * @returns {number}
   */
  function sweep() {
    const t = now();
    const held = cooldowns(t);
    if (Object.keys(held).length === 0) return 0;
    let stopped = 0;
    for (const session of deps.sessions()) {
      if (!onAccount(session)) continue;
      const until = held[session.accountId];
      if (!(until > t) || !deps.isWorking(session)) continue;
      if (hit(session, until)) stopped += 1;
    }
    return stopped;
  }

  /**
   * A turn just started on `session`: stop it when its account is at its
   * reserve. True when the session was handed to the handler.
   * @param {object} session
   * @returns {boolean}
   */
  function onTurnStart(session) {
    const until = heldUntil(session);
    return until ? hit(session, until) : false;
  }

  /** Epoch ms the reserve holds this session's account until, null when it does not. */
  function heldUntil(session) {
    if (!onAccount(session)) return null;
    const t = now();
    const until = cooldowns(t)[session.accountId];
    return until > t ? until : null;
  }

  /** The handler is stopping `sessionId`'s turn with an Esc. */
  function noteEscStop(sessionId) {
    escGaps.set(sessionId, now() + ESC_GAP_MS);
  }

  return { sweep, onTurnStart, heldUntil, noteEscStop };
}

module.exports = { createReserveEnforcer, ESC_GAP_MS };
