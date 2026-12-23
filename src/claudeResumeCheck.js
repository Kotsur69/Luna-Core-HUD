// ============================================================================
// LunaCore - did a tab moved to another account really come back?
// ----------------------------------------------------------------------------
// The account switch (src/claudefailover.js) stops the running CLI and types
// `claude --resume <id>` into a fresh shell. When that command does not start,
// the shell just shows its prompt again: the tab looks alive and nothing runs.
//
// The proof is taken from the machine, never from terminal text (any program
// can print an error message): an entry written to the conversation since the
// switch settles it at once, else a process below the tab's shell at the LAST
// look - on a loaded machine the CLI may still be starting at the first one
// and refuse the conversation only then. Anything unclear is 'unknown', and
// the caller leaves the tab alone.
//
// Pure - the process list, file times and timers are injected.
// ============================================================================

'use strict';

/** Waits before each look. A loaded machine can need most of a minute. */
const LOOK_AFTER_MS = Object.freeze([30 * 1000, 20 * 1000]);
/** The stopped CLI may still write a last entry this long after the switch. */
const OLD_PROCESS_WRITE_MS = 5 * 1000;

/**
 * @param {{
 *   isCurrent: (session:object) => boolean,
 *   cliRunning: (session:object) => Promise<boolean>,
 *   lastWriteAt: (session:object, conversationId:string) => number,
 *   now?: () => number,
 *   wait?: (ms:number) => Promise<void>,
 *   log?: (line:string) => void,
 * }} deps
 *   cliRunning: rejects when the process list cannot be read
 *   lastWriteAt: epoch ms the conversation was last written, 0 when unknown
 * @returns {(session:object, conversationId:string) => Promise<'started'|'failed'|'gone'|'unknown'>}
 *   call it right after the restart. 'gone' = the tab was closed or restarted
 */
function createResumeCheck(deps) {
  const now = deps.now || Date.now;
  const wait = deps.wait || ((ms) => new Promise((resolve) => { setTimeout(resolve, ms); }));
  const log = deps.log || (() => {});

  return async function resumeOutcome(session, conversationId) {
    const { proc } = session;
    if (!proc) return 'unknown';
    const since = now();
    const sameTab = () => deps.isCurrent(session) && session.proc === proc;
    const wrote = () => deps.lastWriteAt(session, conversationId) > since + OLD_PROCESS_WRITE_MS;
    let running = false;
    for (const ms of LOOK_AFTER_MS) {
      await wait(ms);
      if (!sameTab()) return 'gone';
      if (wrote()) return 'started';
      try {
        running = await deps.cliRunning(session);
      } catch (err) {
        log(`[accounts] tab ${session.id}: could not check the resumed CLI (${(err && err.message) || err})`);
        return 'unknown';
      }
    }
    // The process list takes seconds: the tab may have changed meanwhile.
    if (!sameTab()) return 'gone';
    return running || wrote() ? 'started' : 'failed';
  };
}

module.exports = { createResumeCheck, LOOK_AFTER_MS, OLD_PROCESS_WRITE_MS };
