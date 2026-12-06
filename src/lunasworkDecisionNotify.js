// ============================================================================
// LunaCore - a desktop notification when a Luna's Work decision waits (main)
// ----------------------------------------------------------------------------
// PC first: the phone gets a push when a decision is asked; the PC had
// nothing - a decision could take its default before Mati noticed. On every
// controller event, each pending decision not seen before raises one desktop
// notification. It names only the decision's TYPE: the question is
// model-written and could carry something copied from a log, and a
// notification sits on the lock screen and in the action center. Clicking it
// brings the window up. Once per decision id, for the life of the app.
// ============================================================================

'use strict';

const { KINDS } = require('./lunasworkDecisions');

// Ids remembered so a decision never notifies twice (pending ones are far fewer).
const MAX_SEEN = 500;

/**
 * Pure: the pending decisions of `status` whose id is not in `seen`.
 * @param {Set<number>} seen
 * @param {{pendingDecisions?:object[]}|null} status lunaswork.status()
 * @returns {{id:number, kind:string}[]}
 */
function newDecisions(seen, status) {
  const list = status && Array.isArray(status.pendingDecisions) ? status.pendingDecisions : [];
  return list
    .filter((d) => d && Number.isSafeInteger(d.id) && !seen.has(d.id))
    .map((d) => ({ id: d.id, kind: KINDS.includes(d.kind) ? d.kind : 'other' }));
}

/** The notification body: code-owned text only. */
const bodyOf = (kind) => (kind === 'other' ? 'A decision needs your answer.' : `A "${kind}" decision needs your answer.`);

/**
 * @param {{notify:(n:{title:string, body:string})=>void, log?:(line:string)=>void}} deps
 *   notify: shows one desktop notification (main: Electron Notification + focus on click)
 */
function createDecisionNotifier({ notify, log = () => {} }) {
  const seen = new Set();
  return {
    /** A controller event ({type, status}) - or a bare status. Never throws. */
    onEvent(event) {
      try {
        const status = event && event.status !== undefined ? event.status : event;
        for (const d of newDecisions(seen, status)) {
          seen.add(d.id);
          while (seen.size > MAX_SEEN) seen.delete(seen.values().next().value);
          notify({ title: "Luna's Work is waiting for you", body: bodyOf(d.kind) });
        }
      } catch (err) {
        log(`[lunaswork] decision notification failed: ${err && err.message}`);
      }
    },
  };
}

module.exports = { newDecisions, createDecisionNotifier, bodyOf };
