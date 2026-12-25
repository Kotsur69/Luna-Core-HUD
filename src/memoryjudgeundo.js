// ============================================================================
// LunaCore - "Let Opus decide": applying one decision so that it can be undone (main)
// ----------------------------------------------------------------------------
// The order is the point. A decision deletes or rewrites memory files, and the
// sync carries that to every PC within a minute, so the way back has to be on
// disk first (src/memoryjudgestore.js):
//
//   1. begin    the memories as they are are stored, the decision is `pending`
//   2. apply    the inbox's own function writes the mirror
//   3. finish   what the memories look like now is added
//
// Step 2 or 3 failing puts the memories back and drops the decision. When even
// that fails, or LunaCore ends in between, the pending decision stays and
// settlePending() closes it later: dropped when nothing had changed, kept and
// undoable otherwise.
// ============================================================================

'use strict';

const { keyOf } = require('./memoryrecord');
const { scan, writeRecord, removeRecord } = require('./memorystore');
const { pairId } = require('./memoryconflict');
const { stateOf, textOf, newId, isId } = require('./memoryjudgestore');

const errText = (err) => (err && (err.code || err.message)) || 'error';
/** The `after` of a memory somebody else changed before the decision was closed: no state equals it, so undo refuses. */
const FOREIGN = 'changed';
/** How the source of a merge written by the model begins (memoryconflict.mergePair, by 'Opus'). */
const mergeSource = ([a, b]) => `merged by Opus from ${a.id} and ${b.id}`;

/**
 * @param {{dir: () => string, store: object, now: () => number, onUndone?: (decision: object) => void}} deps
 *   store = memoryjudgestore.createJudgeStore(); onUndone fires after an undo is on disk
 */
function createLedger({ dir, store, now, onUndone = () => {} }) {
  const live = () => new Map(scan(dir()).records);

  /** Puts the memories of a decision back as they were; `made` = a merge it wrote. */
  function putBack(before, made = []) {
    for (const record of before) writeRecord(dir(), record);
    const kept = new Set(before.map(keyOf));
    for (const key of made) if (!kept.has(key)) removeRecord(dir(), key);
  }

  const statesOf = (keys, byKey) => Object.fromEntries(keys.map((k) => [k, byKey.has(k) ? stateOf(byKey.get(k)) : null]));

  /** The merge a pending decision may have written before it was cut off. */
  function mergeOf(decision, byKey) {
    if (decision.verdict !== 'merge' || decision.before.length !== 2) return [];
    const source = mergeSource(decision.before);
    const ids = decision.before.map((r) => r.id);
    const hit = [...byKey].find(([, r]) => r.project === decision.project && String(r.source || '').startsWith(source) && ids.every((id) => r.supersedes.includes(id)));
    return hit ? [hit[0]] : [];
  }

  /**
   * Applies one decision, written ahead.
   * @param {object} decision without id, before and after
   * @param {object[]} before every memory it will change or remove, as it is now
   * @param {() => {ok: boolean, reason?: string, made?: string[]}} apply made = keys it created
   * @returns {{ok: true}|{ok: false, reason: 'store'|'write'|string}} 'store' = its undo cannot be kept: stop
   */
  function commit(decision, before, apply) {
    const id = newId();
    try {
      store.begin({ ...decision, id, before });
    } catch (err) {
      console.error('[memory] judge: undo not saved, decision not applied:', errText(err));
      return { ok: false, reason: 'store' };
    }
    let step = 'write';
    try {
      const res = apply();
      if (!res.ok) {
        // Refused, nothing written.
        store.drop(id);
        return res;
      }
      step = 'store';
      store.finish(id, statesOf([...before.map(keyOf), ...(res.made || [])], live()));
      return { ok: true };
    } catch (err) {
      console.error(`[memory] judge: decision taken back, ${step} failed:`, errText(err));
      settleOne({ ...decision, id, before }, { back: true });
      return { ok: false, reason: step };
    }
  }

  /** Closes one pending decision. `back` = put its memories back first. Never throws: it stays pending instead. */
  function settleOne(decision, { back = false } = {}) {
    try {
      const made = mergeOf(decision, live());
      if (back) putBack(decision.before, made);
      const byKey = live();
      const keys = [...decision.before.map(keyOf), ...(back ? [] : made)];
      const untouched = !made.some((k) => byKey.has(k)) && decision.before.every((r) => byKey.has(keyOf(r)) && stateOf(byKey.get(keyOf(r))) === stateOf(r));
      if (untouched) return void store.drop(decision.id);
      // No decision changes the text of a memory that stays: another text was written by somebody since.
      const foreign = decision.before.filter((r) => byKey.has(keyOf(r)) && textOf(byKey.get(keyOf(r))) !== textOf(r)).map((r) => [keyOf(r), FOREIGN]);
      store.finish(decision.id, { ...statesOf(keys, byKey), ...Object.fromEntries(foreign) });
    } catch (err) {
      console.error('[memory] judge: a decision stays open and is settled later:', errText(err));
    }
  }

  /** Closes what a crash or a locked file left pending. Not while a run is on. */
  function settlePending() {
    for (const d of store.read().decisions.filter((x) => x.pending)) settleOne(d);
  }

  /** @returns {{ok: true, key: string}|{ok: false, reason: 'bad-key'|'not-found'|'undone'|'changed'}} */
  function undo(id) {
    if (!isId(id)) return { ok: false, reason: 'bad-key' };
    const decision = store.read().decisions.find((d) => d.id === id);
    if (!decision || decision.pending) return { ok: false, reason: 'not-found' };
    if (decision.undone) return { ok: false, reason: 'undone' };
    const byKey = live();
    const current = statesOf(Object.keys(decision.after), byKey);
    // A memory that is back already counts too: an undo cut off halfway is finished by the next one.
    const restored = Object.fromEntries(decision.before.map((r) => [keyOf(r), stateOf(r)]));
    if (Object.entries(decision.after).some(([key, was]) => current[key] !== was && current[key] !== (restored[key] ?? null))) return { ok: false, reason: 'changed' };
    putBack(decision.before, Object.keys(decision.after));
    const [a, b] = decision.before;
    const pair = decision.kind === 'pair' && b;
    const first = decision.before.find((r) => keyOf(r) === decision.key) || a;
    store.markUndone(id, {
      [pair ? pairId(keyOf(a), keyOf(b)) : decision.key]: { text: pair ? `${textOf(a)}${textOf(b)}` : textOf(first), why: 'undone', note: decision.note, at: now() },
    });
    onUndone({ ...decision, first });
    return { ok: true, key: decision.key };
  }

  /** Undoes everything one run decided, the last decision first. */
  function undoRun(runId) {
    if (!isId(runId)) return { ok: false, reason: 'bad-key' };
    // Newest first, as the store keeps them.
    const mine = store.read().decisions.filter((d) => d.run === runId && !d.undone && !d.pending);
    if (!mine.length) return { ok: false, reason: 'not-found' };
    const undone = mine.map((d) => undo(d.id)).filter((r) => r.ok).length;
    return undone ? { ok: true, undone, kept: mine.length - undone } : { ok: false, reason: 'changed' };
  }

  return { commit, settlePending, undo, undoRun };
}

module.exports = { createLedger };
