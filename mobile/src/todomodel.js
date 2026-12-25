// ============================================================================
// LunaCore phone - to-do model (pure)
// ----------------------------------------------------------------------------
// docs/done_docs/DONE_CLOUD_SYNC_PLAN.md phase 4a. The phone has no local to-do file: the
// pulled `todos` mirror ({key: {v, u, d}}, built by cloudrows.applyRows) IS
// its state, and every change is one cloud unit {k, v, u, d} that the server
// orders newest-wins. Rows come from other machines, so lists() runs every
// item through the same validators todosync.js uses on a PC, and the units
// built here are already normalised: a PC drops a pulled item unless
// normalizeTodo() returns it unchanged.
// ============================================================================

import rows from '../../src/cloudrows.js';
import ledger from '../../src/missionledgersync.js';
import todoRows from '../../src/todorows.js';

const { splitTodoKey, MAX_KEY } = rows;
const { validKey } = ledger;
const { normalizeTodo, cardLimitError, MAX_TEXT_CHARS, MAX_DETAILS_CHARS, MAX_ACCEPTANCE_CHARS, MAX_TAGS, STEER_TAG } = todoRows;

export { STEER_TAG, MAX_TEXT_CHARS, MAX_DETAILS_CHARS, MAX_ACCEPTANCE_CHARS };

const validAt = (at) => Number.isSafeInteger(at) && at > 0;

// Zero-width and bidi-override characters: a `local:` key may carry them, and
// they could make one list's name display as another's.
const HIDDEN_RE = /[​-‏‪-‮⁦-⁩﻿]/g;

/** 'git:github.com/kotsur69/luna-core-hud' -> 'luna-core-hud', 'local:home' -> 'home'. */
export function projectName(key) {
  const name = key.startsWith('local:') ? key.slice('local:'.length) : key.slice(key.lastIndexOf('/') + 1);
  return name.replace(HIDDEN_RE, '');
}

/** Open items first, then oldest first - the order the desktop widget adds them in. */
const byState = (a, b) => Number(a.done) - Number(b.done) || a.at - b.at;

/**
 * The mirror -> validated lists, one per project key.
 * @param {Record<string, {v: unknown, u: number, d: number|null}>} mirror untrusted
 * @returns {{key: string, name: string, items: object[]}[]} items carry `u`
 */
export function lists(mirror) {
  const byKey = new Map();
  for (const [k, row] of Object.entries(mirror)) {
    const split = splitTodoKey(k);
    if (!split || row.d !== null) continue;
    const [key, at] = split;
    if (!validKey(key) || key === 'other') continue;
    const raw = row.v && typeof row.v === 'object' ? { ...row.v, at } : null;
    const todo = normalizeTodo(raw);
    if (!todo || !validAt(todo.at)) continue;
    if (!byKey.has(key)) byKey.set(key, []);
    // `cut`: a newer build wrote this card past this build's limits, so the
    // copy shown here is shortened. The units below refuse to save it: a
    // saved copy would carry the newest stamp and cut the card everywhere.
    byKey.get(key).push(cardLimitError(raw) ? { ...todo, u: row.u, cut: true } : { ...todo, u: row.u });
  }
  return [...byKey]
    .map(([key, items]) => ({ key, name: projectName(key), items: items.sort(byState) }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** A stamp newer than the one it replaces, even with a phone clock a little behind. */
const stampAfter = (prev, now) => Math.max(Math.floor(now), (prev || 0) + 1);

/**
 * A new item in `key`. `now` doubles as the item id (`at`), like on a PC.
 * `tags` (e.g. ['steer']) go through the same validation as on a PC.
 * @returns {{k: string, v: object, u: number, d: null}|null} null = nothing to add
 */
export function addUnit(key, text, now = Date.now(), tags = []) {
  if (!validKey(key) || key === 'other' || key.length + 17 > MAX_KEY) return null;
  const at = Math.floor(now);
  const v = normalizeTodo({ text: String(text ?? '').slice(0, MAX_TEXT_CHARS), done: false, at, tags });
  return v ? { k: `${key}:${at}`, v, u: at, d: null } : null;
}

/** Whether lists() had to shorten this item: it must not be saved back (see lists()). */
export function isCut(item) {
  return Boolean(item && item.cut === true);
}

/** The item ticked or unticked; card fields ride along untouched. Null for a cut item. */
export function toggleUnit(key, item, now = Date.now()) {
  if (isCut(item)) return null;
  const { u, ...rest } = item;
  const v = normalizeTodo({ ...rest, done: !item.done });
  return v ? { k: `${key}:${item.at}`, v, u: stampAfter(u, now), d: null } : null;
}

/**
 * The item's `manual` opt-out flipped (kept out of God Mode and Orchestra on
 * the PC). Clearing drops the key, as normalizeTodo stores it only when true.
 * Null for a cut item.
 */
export function toggleManualUnit(key, item, now = Date.now()) {
  if (isCut(item)) return null;
  const { u, manual, ...rest } = item;
  const v = normalizeTodo(manual === true ? rest : { ...rest, manual: true });
  return v ? { k: `${key}:${item.at}`, v, u: stampAfter(u, now), d: null } : null;
}

/** Tags a list row shows before it says "+N"; the card sheet shows them all. */
export const ROW_TAGS = 2;
/** `run:<id>` names the God Mode run a card came from: noise in a list. */
const RUN_TAG_RE = /^run:/;

/**
 * The tag chips of a list row: the first ROW_TAGS plain tags and how many are
 * left. Steer has a chip of its own and run ids stay in the sheet.
 * @returns {{shown: string[], more: number}}
 */
export function rowTags(item) {
  const all = (Array.isArray(item.tags) ? item.tags : []).filter((tag) => tag !== STEER_TAG && !RUN_TAG_RE.test(tag));
  return { shown: all.slice(0, ROW_TAGS), more: Math.max(0, all.length - ROW_TAGS) };
}

/** Whether the item carries `tag`. */
export function hasTag(item, tag) {
  return Array.isArray(item.tags) && item.tags.includes(tag);
}

/**
 * `tag` added to the item, or removed if it has it (the Steer toggle).
 * Removing the last tag drops the key. Null when the list is already full
 * or the item is cut.
 */
export function toggleTagUnit(key, item, tag, now = Date.now()) {
  if (isCut(item)) return null;
  const { u, tags: rawTags, ...rest } = item;
  // lists() normalizes, but never trust the shape of an item handed in.
  const tags = Array.isArray(rawTags) ? rawTags : [];
  const had = tags.includes(tag);
  if (!had && tags.length >= MAX_TAGS) return null;
  const next = had ? tags.filter((x) => x !== tag) : [...tags, tag];
  const v = normalizeTodo(next.length ? { ...rest, tags: next } : rest);
  return v ? { k: `${key}:${item.at}`, v, u: stampAfter(u, now), d: null } : null;
}

/**
 * One card set to a state, built from the card as the mirror holds it NOW. A
 * sheet can stay open while a PC edits or deletes its card: a unit built from
 * the copy it was opened with would carry the newest stamp, so it would undo
 * that edit on every machine, or bring a deleted card back.
 * `want` names the state (never "flip"), so a card already there is left alone.
 * @param {Record<string, object>} mirror
 * @param {string} key
 * @param {number} at the card's id
 * @param {{done?: boolean, steer?: boolean, manual?: boolean, deleted?: true}} want
 * @returns {{unit: object|null, reason: ''|'gone'|'same'|'cut'|'full'}}
 */
export function cardChange(mirror, key, at, want, now = Date.now()) {
  const list = lists(mirror || {}).find((l) => l.key === key);
  const item = list ? list.items.find((i) => i.at === at) : null;
  if (!item) return { unit: null, reason: 'gone' };
  if (want.deleted) return { unit: deleteUnit(key, item, now), reason: '' };
  if (isCut(item)) return { unit: null, reason: 'cut' };
  let unit = null;
  if ('done' in want && item.done !== want.done) unit = toggleUnit(key, item, now);
  else if ('manual' in want && (item.manual === true) !== want.manual) unit = toggleManualUnit(key, item, now);
  else if ('steer' in want && hasTag(item, STEER_TAG) !== want.steer) unit = toggleTagUnit(key, item, STEER_TAG, now);
  else return { unit: null, reason: 'same' };
  return unit ? { unit, reason: '' } : { unit: null, reason: 'full' };
}

/** A tombstone: beats every older version of the item on every machine. */
export function deleteUnit(key, item, now = Date.now()) {
  const t = stampAfter(item.u, now);
  return { k: `${key}:${item.at}`, v: null, u: t, d: t };
}
