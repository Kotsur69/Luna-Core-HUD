// ============================================================================
// LunaCore - to-do widget: loading and saving the bound list (renderer)
// ----------------------------------------------------------------------------
// Split out of todo.js, which keeps the list itself and draws it. Two rules
// protect the file:
//   - after a tab / project switch (and on mount) there is NO list until a
//     load succeeds: nothing can be typed, ticked or saved, so one project's
//     list can never be written over another's;
//   - a save names the project the list was loaded from, and one main refuses
//     stays here as unsaved, is retried, and is reported through onStatus.
// Status: null | 'loading' | 'loadFailed' | 'saveFailed'. No DOM, so it runs
// under node --test.
// ============================================================================

'use strict';

const SAVE_MS = 400;
/** Waits between retries; the last one repeats. */
const RETRY_MS = [1000, 3000, 10000];

const atsOf = (list) => list.map((item) => item.at);

/**
 * @param {{
 *   load:(sessionId:string)=>Promise<{projectId:string|null, items:object[]}>,
 *   save:(list:object[], sessionId:string, projectId:string|null)=>Promise<boolean>,
 *   merge:(local:object[], disk:object[], knownAts:Set, isDirty:boolean)=>object[],
 *   getItems:()=>object[], setItems:(list:object[])=>void,
 *   onStatus:(status:string|null)=>void,
 *   setTimer?:Function, clearTimer?:Function}} deps
 */
export function createTodoIo({
  load, save, merge, getItems, setItems, onStatus,
  setTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = (id) => clearTimeout(id),
}) {
  let sessionId = null;
  let projectId = null;
  let ready = false;
  let generation = 0;
  let saveTimer = null;
  let retryTimer = null;
  let attempts = 0;
  // Ats already seen on disk or in this list, so a deleted item is not re-added.
  let knownAts = new Set();
  // Lists main has not accepted yet, by project; they survive a tab switch.
  const unsaved = new Map();

  const keyOf = (id) => id ?? '';
  const held = () => (ready ? unsaved.get(keyOf(projectId)) : undefined);

  function scheduleRetry() {
    if (retryTimer !== null) return;
    const wait = RETRY_MS[Math.min(attempts, RETRY_MS.length - 1)];
    attempts += 1;
    retryTimer = setTimer(() => {
      retryTimer = null;
      if (!ready) fetchList();
      else if (held()) external();
      resendOthers();
    }, wait);
  }

  /**
   * Main refused a list of a project that is no longer on screen: merge it with
   * the file (another PC may have added to it) and send it again. A tab that
   * shows another project by now can't be asked for that file; the list then
   * waits until its project is opened again.
   */
  function resendOthers() {
    for (const [key, entry] of unsaved) {
      if (!entry.failed || (ready && key === keyOf(projectId))) continue;
      load(entry.sessionId).then((res) => {
        if (unsaved.get(key) !== entry || !res || !Array.isArray(res.items) || keyOf(res.projectId) !== key) return;
        entry.list = merge(entry.list, res.items, entry.known, true);
        entry.known = new Set([...entry.known, ...atsOf(res.items)]);
        submit(key, entry);
      }).catch(scheduleRetry);
    }
  }

  /** Sends one unsaved list; it stays unsaved until main says it is written. */
  function submit(key, entry) {
    entry.failed = false;
    const refused = () => {
      if (unsaved.get(key) !== entry) return;
      entry.failed = true;
      if (held() === entry) onStatus('saveFailed');
      scheduleRetry();
    };
    save(entry.list, entry.sessionId, entry.projectId).then((ok) => {
      if (ok === false) return refused();
      if (unsaved.get(key) !== entry) return undefined;
      unsaved.delete(key);
      if (ready && keyOf(projectId) === key) {
        attempts = 0;
        onStatus(null);
      }
      return undefined;
    }, refused);
  }

  function send(list) {
    const entry = { list, sessionId, projectId, failed: false, known: new Set([...knownAts, ...atsOf(list)]) };
    const key = keyOf(projectId);
    unsaved.set(key, entry);
    knownAts = new Set(entry.known);
    submit(key, entry);
  }

  /** Writes a debounced edit now. */
  function flush() {
    if (saveTimer === null) return;
    clearTimer(saveTimer);
    saveTimer = null;
    send(getItems());
  }

  function fetchList() {
    const mine = ++generation;
    load(sessionId).then((res) => {
      if (mine !== generation) return;
      if (!res || !Array.isArray(res.items)) throw new Error('bad to-do answer');
      projectId = res.projectId ?? null;
      ready = true;
      attempts = 0;
      const waiting = unsaved.get(keyOf(projectId));
      const list = waiting ? merge(waiting.list, res.items, waiting.known, true) : res.items;
      knownAts = new Set([...(waiting ? waiting.known : []), ...atsOf(res.items)]);
      setItems(list);
      onStatus(waiting ? 'saveFailed' : null);
      if (waiting) send(list);
    }).catch(() => {
      if (mine !== generation) return;
      onStatus('loadFailed');
      scheduleRetry();
    });
  }

  /** Shows another tab's (or the same tab's new) project. */
  function bind(id) {
    flush();
    clearTimer(retryTimer);
    retryTimer = null;
    attempts = 0;
    sessionId = id;
    projectId = null;
    ready = false;
    knownAts = new Set();
    setItems([]);
    onStatus('loading');
    fetchList();
    if ([...unsaved.values()].some((entry) => entry.failed)) scheduleRetry();
  }

  /** The stored list changed outside the widget, or a save is due for a retry. */
  function external() {
    if (!ready) {
      fetchList();
      return;
    }
    const mine = generation;
    load(sessionId).then((res) => {
      if (mine !== generation || !res || !Array.isArray(res.items)) return;
      if ((res.projectId ?? null) !== projectId) {
        bind(sessionId);
        return;
      }
      const dirty = saveTimer !== null || Boolean(held());
      const current = getItems();
      const next = merge(current, res.items, knownAts, dirty);
      knownAts = new Set([...knownAts, ...atsOf(res.items)]);
      if (next !== current) setItems(next);
      // A debounced edit still pending will write `next` itself.
      if (saveTimer === null && held()) send(next);
    }).catch(() => {
      if (mine === generation && held()) scheduleRetry();
    });
  }

  /** The list on screen was edited: save it shortly. */
  function changed() {
    if (!ready) return;
    clearTimer(saveTimer);
    saveTimer = setTimer(() => {
      saveTimer = null;
      send(getItems());
    }, SAVE_MS);
  }

  return { bind, external, changed, flush, canEdit: () => ready };
}
