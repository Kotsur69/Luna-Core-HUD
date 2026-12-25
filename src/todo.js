// ============================================================================
// LunaCore - pin-board todo list (DONE_LUNACORE_HUD_WIDGET_PLAN.md §4)
// ----------------------------------------------------------------------------
// Per-project task tracking, persisted to config/todo.local.json (gitignored
// by the config/*.local.* pattern). One file, keyed by projectId, so a list
// jotted down while pointed at one repo shows up again next time that same
// project is active - and stays out of the way of every other project's list.
//
// main.js resolves WHICH project a call belongs to (via resolveSession() ->
// session.projectId, same session lookup every other per-tab IPC handler
// already uses) - this module only ever sees a plain projectId string.
//
// This module owns only VALIDATION and PERSISTENCE (read/write one project's
// list within the shared store). The list operations themselves - add, toggle,
// remove, clear-done - live in the renderer widget and are pure and exported
// there, which is the same split media.js/media.js (main/renderer) already
// uses and what lets both halves be unit-tested without Electron.
// ============================================================================

'use strict';

const fs = require('fs');
const paths = require('./paths');
const { writeAtomic, readTextWithRetry } = require('./safefile');

const file = () => paths.local('todo.local.json');

const {
  normalizeTodo,
  normalizeCardFields,
  normalizeTodos,
  normalizeStore,
  runTag,
  SIZES,
  MODELS,
  MAX_DETAILS_CHARS,
  MAX_ITEMS,
  MAX_TEXT_CHARS,
  MAX_TAGS,
  STEER_TAG,
} = require('./todorows');


// Bucket used when the caller has no projectId in hand (no session yet, or a
// project entry with no id reached this far) - "somewhere to put it" rather
// than losing the write.
const DEFAULT_KEY = '_default';

/** Turns a projectId into the key its list is stored under. */
function keyFor(projectId) {
  return typeof projectId === 'string' && projectId ? projectId : DEFAULT_KEY;
}


/**
 * The whole store as it is on disk, or null when there is no file. Only a
 * missing file counts as empty: one that cannot be read or parsed throws
 * 'unreadable', so it can never pass for "everything was deleted".
 */
function loadStore(path) {
  let raw;
  try {
    raw = JSON.parse(readTextWithRetry(path));
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    throw new Error(`unreadable to-do file (${(err && err.code) || 'bad JSON'})`);
  }
  const shaped = Boolean(raw) && typeof raw === 'object' && !Array.isArray(raw) && Object.values(raw).every(Array.isArray);
  if (!shaped) throw new Error('unreadable to-do file (wrong shape)');
  return normalizeStore(raw);
}

/**
 * Reads the whole store for display: empty when the file is missing, and also
 * (logged) when it is unreadable - writes are refused then, so nothing is lost.
 * @param {{file?: string, strict?: boolean}} [opts] strict: throw instead
 */
function readStore({ file: path = file(), strict = false } = {}) {
  try {
    return loadStore(path) || {};
  } catch (err) {
    if (strict) throw err;
    console.error('[todo]', err.message);
    return {};
  }
}

/**
 * Reads one project's list; an empty list when nothing is stored for it yet.
 * @param {string|null|undefined} projectId
 * @param {{file?: string, strict?: boolean}} [opts] see readStore
 */
function readTodos(projectId, opts) {
  return readStore(opts)[keyFor(projectId)] || [];
}

/**
 * For the sync: null when this PC holds no list for the project (no file, or
 * no entry in it), which is not the same as a list the user emptied ([]).
 * Throws when the file is unreadable.
 */
function readStoredList(projectId, { file: path = file() } = {}) {
  const store = loadStore(path);
  const key = keyFor(projectId);
  return store && Object.hasOwn(store, key) ? store[key] : null;
}

/**
 * Writes one project's list, leaving every other project's list in the store
 * untouched (read-modify-write - fine at pin-board scale). Refused when the
 * file is unreadable (the other lists could not be carried over) and when the
 * list is over MAX_ITEMS: cutting it would lose the last cards without a word,
 * and the sync would then delete them on every PC.
 * @param {string|null|undefined} projectId
 * @param {unknown} list
 * @returns {boolean} whether the write succeeded
 */
function writeTodos(projectId, list, { file: path = file() } = {}) {
  if (!Array.isArray(list)) return false;
  if (list.length > MAX_ITEMS && list.filter(normalizeTodo).length > MAX_ITEMS) {
    console.error(`[todo] not saved: over the limit of ${MAX_ITEMS} cards`);
    return false;
  }
  try {
    const store = { ...loadStore(path), [keyFor(projectId)]: normalizeTodos(list) };
    if (path === file()) paths.ensureUserDir();
    writeAtomic(path, JSON.stringify(normalizeStore(store), null, 2) + '\n');
    return true;
  } catch (err) {
    console.error('[todo] not saved:', err && err.message);
    return false;
  }
}

/**
 * A {read, write} store over one list for callers that write back what they
 * read: after a read that failed, the write is refused, so the empty list
 * such a caller got can never replace the real one.
 * @param {{read:()=>object[], write:(list:object[])=>boolean, log?:(line:string)=>void}} io
 *   read must be strict (throw when the file is unreadable)
 */
function guardedList({ read, write, log = (line) => console.error(line) }) {
  let failed = false;
  return {
    read() {
      try {
        const list = read();
        failed = false;
        return list;
      } catch (err) {
        failed = true;
        log(`[todo] board not readable, nothing will be written: ${err && err.message}`);
        return [];
      }
    },
    write: (list) => !failed && write(list),
  };
}

module.exports = {
  guardedList,
  normalizeTodo,
  normalizeCardFields,
  SIZES,
  MODELS,
  MAX_DETAILS_CHARS,
  normalizeTodos,
  normalizeStore,
  runTag,
  MAX_TAGS,
  STEER_TAG,
  readStore,
  readTodos,
  readStoredList,
  writeTodos,
  keyFor,
  MAX_ITEMS,
  MAX_TEXT_CHARS,
  DEFAULT_KEY,
};
