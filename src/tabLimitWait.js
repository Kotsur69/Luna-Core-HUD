// ============================================================================
// LunaCore - a plain tab waits out the usage limit, then goes on by itself
// ----------------------------------------------------------------------------
// When a tab's turn is stopped by a usage limit or a reserve cap and no other
// account is free, nothing used to bring it back: God Mode and Luna's Work wake
// their own work (src/accountWake.js), a plain tab stood still after the reset
// until someone typed.
//
// Such a tab is held here. As soon as ANY account is free again - whichever
// resets first - the tab's conversation continues on that account (continueTab,
// src/claudefailover.js). The hold ends without doing anything when the tab
// moved on meanwhile: a turn on a free account (release), another
// conversation (/clear, /resume), a restart, a closed tab, or Claude closed in it.
//
// In memory only: a restart of LunaCore forgets the holds.
//
// Pure - accounts, sessions, the restart and the timer are injected.
// ============================================================================

'use strict';

/** How often held tabs are looked at. */
const CHECK_EVERY_MS = 30 * 1000;
/**
 * Claude Code can be "set to continue automatically" at its own account's
 * reset. It gets this long to do so before the tab is restarted under it.
 */
const OWN_RESET_GRACE_MS = 60 * 1000;

const errText = (err) => (err && err.message) || String(err);

/**
 * @param {{
 *   freeAccount: () => ({id:string, label:string}|null),
 *   conversationOf: (session:object) => string|null,
 *   isCurrent: (session:object) => boolean,
 *   isWorking: (session:object) => boolean,
 *   claudeOpen: (session:object) => Promise<boolean>,
 *   hasOwner: (session:object) => boolean,
 *   continueTab: (session:object, account:{id:string,label:string}) => boolean,
 *   now?: () => number,
 *   every?: (fn:() => void, ms:number) => (() => void),
 *   log?: (line:string) => void,
 * }} deps
 *   claudeOpen: Claude Code still runs in the tab; rejects when that cannot be
 *     read, and the tab is looked at again later
 *   hasOwner: a God Mode worker - its run waits and continues it
 *   every: starts a repeating timer and returns the function that stops it
 */
function createTabLimitWait(deps) {
  const now = deps.now || Date.now;
  const log = deps.log || (() => {});
  const every = deps.every || ((fn, ms) => {
    const timer = setInterval(fn, ms);
    timer.unref();
    return () => clearInterval(timer);
  });
  /** session id -> { session, proc, conversationId, at } */
  const holds = new Map();
  let stopTimer = null;

  /** Ends the tab's hold, if it has one. */
  function release(sessionId) {
    holds.delete(sessionId);
    if (holds.size > 0 || !stopTimer) return;
    stopTimer();
    stopTimer = null;
  }

  /**
   * The tab's turn was stopped and no account is free.
   * @param {object} session
   * @param {number|null} at epoch ms its own account resets, null when unknown
   * @returns {boolean} the tab will be continued
   */
  function hold(session, at) {
    const conversationId = deps.conversationOf(session);
    if (session.readOnly || session.ownBackend || !session.accountId || !conversationId || deps.hasOwner(session)) return false;
    holds.set(session.id, { session, proc: session.proc, conversationId, at });
    if (!stopTimer) stopTimer = every(check, CHECK_EVERY_MS);
    return true;
  }

  /** The tab is still the one that was stopped, on the same conversation. */
  const unchanged = ({ session, proc, conversationId }) => deps.isCurrent(session)
    && session.alive !== false && session.proc === proc && deps.conversationOf(session) === conversationId;

  /** Its own account reset a moment ago: Claude Code may be continuing by itself. */
  function inOwnGrace({ session, at }, account) {
    const t = now();
    return account.id === session.accountId && Number.isFinite(at) && t >= at && t < at + OWN_RESET_GRACE_MS;
  }

  /** The free account this tab can go on with now, null when it has to wait on. */
  function accountFor(held) {
    const account = deps.freeAccount();
    // Working: it went on by itself, a restart would cut that turn off.
    return !account || inOwnGrace(held, account) || deps.isWorking(held.session) ? null : account;
  }

  async function lookAt(id, held) {
    if (!unchanged(held)) {
      release(id);
      return;
    }
    if (!accountFor(held)) return;
    // The restart ends whatever runs in the tab's shell, so it has to be Claude:
    // after /exit it could be a dev server.
    const open = await deps.claudeOpen(held.session);
    // The process list takes a moment, the tab may have moved on meanwhile.
    if (holds.get(id) !== held || !unchanged(held)) return;
    if (!open) {
      release(id);
      log(`[accounts] tab ${id}: Claude was closed there - not continued`);
      return;
    }
    const account = accountFor(held);
    if (!account) return;
    // Before the restart: a tab that cannot start is not restarted every 30 s.
    release(id);
    const went = deps.continueTab(held.session, account);
    log(`[accounts] tab ${id}: ${went ? `"${account.label}" is free - continuing` : 'its conversation cannot be continued'}`);
  }

  let looking = false;

  /** Continues every held tab that can go on now. Never rejects. */
  async function check() {
    if (looking) return;
    looking = true;
    for (const [id, held] of [...holds]) {
      try {
        await lookAt(id, held);
      } catch (err) {
        log(`[accounts] tab ${id}: could not continue after the limit (${errText(err)})`);
      }
    }
    looking = false;
  }

  return { hold, release, check };
}

module.exports = { createTabLimitWait, CHECK_EVERY_MS, OWN_RESET_GRACE_MS };
