// ============================================================================
// LunaCore phone - pull one scope's rows, page by page
// ----------------------------------------------------------------------------
// A normal pull reads the rows after the stored cursor (`rev`). Two devices
// writing at the same moment could once commit out of order: the later rev
// showed first, the cursor moved past the other one, and that row never came.
// So a device reads the whole scope from rev 0 when it never did, and again
// every FULL_EVERY_MS. The rows go through the same merge, the cursor only ever
// goes up, and the full pull counts as done only once its last page is in.
// ============================================================================

import rows from '../../src/cloudrows.js';

export const PAGE = 1000;
/** A runaway pull (a bug, a hostile server) stops here instead of looping. */
const MAX_PAGES = 100;
export const FULL_EVERY_MS = 7 * 24 * 60 * 60 * 1000;

/** Whether the scope's last full pull (its time, or undefined) is too old. A time ahead of the clock counts as none. */
export const fullPullDue = (at, now) => !Number.isFinite(at) || at > now || now - at >= FULL_EVERY_MS;

/** The rev after which the next page starts. */
const lastRev = (data, from) => rows.applyRows({ cursor: from, mirror: {}, pushed: {} }, data).cursor;

/**
 * Folds every page after `from` into `state`.
 * @param {{state: object, from: number, read: (from: number) => Promise<object[]>,
 *   save: (state: object) => Promise<unknown>}} opts
 *   read = up to PAGE rows with rev > from, by rev; save = after each page
 * @returns {Promise<{state: object, complete: boolean}>} complete = the last page was reached
 */
async function foldPages({ state, from, read, save }) {
  let s = state;
  let at = from;
  for (let page = 0; page < MAX_PAGES; page++) {
    const data = await read(at);
    if (data.length) {
      s = rows.applyRows(s, data);
      await save(s);
    }
    if (data.length < PAGE) return { state: s, complete: true };
    const next = lastRev(data, at);
    if (next <= at) break; // a page without a usable rev: asking again would bring the same one
    at = next;
  }
  return { state: s, complete: false };
}

/**
 * One pull of a scope: the rows after its cursor, then the full one when due.
 * A full pull that fails leaves the normal one standing and runs again with the
 * next pull; `stop(err)` names the errors that must end the pull instead.
 * @param {{state: object, due: boolean, read: Function, save: Function, stop: (err: Error) => boolean}} opts
 * @returns {Promise<{state: object, full: boolean}>} full = everything from rev 0 is in
 */
export async function pullScope({ state, due, read, save, stop }) {
  const normal = await foldPages({ state, from: state.cursor, read, save });
  if (state.cursor === 0) return { state: normal.state, full: normal.complete };
  if (!due) return { state: normal.state, full: false };
  try {
    const all = await foldPages({ state: normal.state, from: 0, read, save });
    return { state: all.state, full: all.complete };
  } catch (err) {
    if (stop(err)) throw err;
    console.warn('[scopepull] full pull failed, tried again with the next pull:', err.message);
    return { state: normal.state, full: false };
  }
}
