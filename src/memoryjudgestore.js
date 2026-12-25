// ============================================================================
// LunaCore - "Let Opus decide": its switch and every decision, so each can be undone (main)
// ----------------------------------------------------------------------------
// One LOCAL file, never synced (memorysync.memoryPaths().judge):
//
//   memory-judge.local.json
//   {"auto": true|false, "lastAuto": <ms>|null,
//    "decisions": [{"id", "run", "at", "kind": "entry"|"pair", "verdict", "key", "project", "type",
//                   "title", "note", "reason"?, "undone"?: <ms>, "pending"?: true,
//                   "before": [<record>, ...], "after": {"<key>": <state>|null}}],
//    "left": {"<key>": {"text": <hash>, "why": "asked"|"undone"|"global"|"risky", "note", "at"}}}
//
// `before` holds every memory a decision changes or removes, whole; `after`
// says what each of them (and a new merged one) looked like right after it.
// Undo puts `before` back, but only while the memories still look like `after`:
// something edited, retired or merged since is not overwritten.
//
// A decision is written ahead (src/memoryjudgeundo.js): begin() stores it as
// `pending` with its `before`, then it is applied, then finish() adds `after`.
// A crash in between leaves a pending one, which is settled later.
//
// `left` = the waiting memories the model did not decide ('asked'), wanted to
// approve but may not ('global', 'risky': src/memoryjudge.js), or whose
// decision the user took back ('undone'), with a hash of their text: the daily
// run does not ask about the same text again, and a taken-back one is the
// user's to decide, also for a click on the button.
//
// Newest first, nothing older than KEEP_DAYS. A decision that can still be
// undone is never dropped for room: at MAX_DECISIONS of them begin() refuses.
// The file can be edited by anyone: everything is rebuilt and checked on read,
// a record by memoryrecord.normalizeRecord. An unreadable (locked) file throws:
// it is never taken for an empty one (src/safefile.js).
// ============================================================================

'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { normalizeRecord, keyOf, splitKey, validProject, TYPES } = require('./memoryrecord');
const { saveJson, readForWrite } = require('./safefile');

/** How long a decision can be undone. */
const KEEP_DAYS = 14;
const DAY_MS = 24 * 60 * 60 * 1000;
/** Far above two weeks of a busy inbox; it only keeps the file from growing without end. */
const MAX_DECISIONS = 2000;
const MAX_LEFT = 500;
/** A decision touches a pair and its merge, or an entry and the near-duplicates folded into it. */
const MAX_BEFORE = 30;
const MAX_TEXT = 300;
/** The text hash of a memory, or of both sides of a pair. */
const MAX_TEXT_HASH = 64;
const ID_RE = /^[0-9a-f]{16}$/;
const KINDS = ['entry', 'pair'];
const VERDICTS = ['approve', 'reject', 'a', 'b', 'both', 'merge'];
const WHY = ['asked', 'undone', 'global', 'risky'];

const isObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const newId = () => crypto.randomBytes(8).toString('hex');
const isId = (v) => typeof v === 'string' && ID_RE.test(v);
const isTime = (v) => Number.isFinite(v) && v > 0;
const line = (v) => (typeof v === 'string' ? v.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ').slice(0, MAX_TEXT) : '');
const hashOf = (text) => crypto.createHash('sha256').update(text).digest('hex').slice(0, 32);

/** The part of a memory the user would call "changed": not its scores, reads or dates. */
const stateOf = (r) =>
  hashOf(JSON.stringify([r.title, r.body, r.type, r.area || null, r.confidence, [...(r.supersedes || [])].sort(), [...(r.compatible || [])].sort(), r.archived || null]));
/** The text the model judged. */
const textOf = (r) => hashOf(JSON.stringify([r.type, r.title, r.body]));

/** `after` rebuilt: a state or null (gone) for every memory put back, and at most one more; or null when it does not fit. */
function cleanAfter(raw, before) {
  if (!isObject(raw)) return null;
  const rows = Object.entries(raw);
  if (!rows.length || rows.length > before.length + 1) return null;
  if (rows.some(([k, s]) => !splitKey(k) || !(s === null || typeof s === 'string'))) return null;
  // Every memory put back must be one the decision accounts for.
  return before.every((r) => Object.hasOwn(raw, keyOf(r))) ? Object.fromEntries(rows) : null;
}

/** One decision rebuilt from untrusted input, or null. */
function cleanDecision(raw, now) {
  if (!isObject(raw) || !isId(raw.id) || !isId(raw.run) || !isTime(raw.at) || now - raw.at > KEEP_DAYS * DAY_MS) return null;
  if (!KINDS.includes(raw.kind) || !VERDICTS.includes(raw.verdict) || !splitKey(raw.key) || !validProject(raw.project) || !TYPES.includes(raw.type)) return null;
  if (!Array.isArray(raw.before) || !raw.before.length || raw.before.length > MAX_BEFORE) return null;
  const before = raw.before.map((r) => normalizeRecord(r));
  if (before.some((r) => !r)) return null;
  const pending = raw.pending === true;
  const after = pending ? null : cleanAfter(raw.after, before);
  if (!pending && !after) return null;
  return {
    id: raw.id,
    run: raw.run,
    at: Math.min(raw.at, now),
    kind: raw.kind,
    verdict: raw.verdict,
    key: raw.key,
    project: raw.project,
    type: raw.type,
    title: line(raw.title),
    note: line(raw.note),
    ...(typeof raw.reason === 'string' && raw.reason ? { reason: line(raw.reason) } : {}),
    ...(isTime(raw.undone) ? { undone: raw.undone } : {}),
    before,
    ...(pending ? { pending } : { after }),
  };
}

/** A memory's key, or a pair's id (memoryconflict.pairId): two keys joined by '|'. */
const isLeftKey = (k) => {
  const parts = k.split('|');
  return parts.length <= 2 && parts.every((p) => splitKey(p) !== null);
};

function cleanLeft(raw) {
  const rows = Object.entries(isObject(raw) ? raw : {})
    .filter(([k, v]) => isLeftKey(k) && isObject(v) && typeof v.text === 'string' && WHY.includes(v.why) && isTime(v.at))
    .map(([k, v]) => [k, { text: v.text.slice(0, MAX_TEXT_HASH), why: v.why, note: line(v.note), at: v.at }]);
  return Object.fromEntries(rows.sort((a, b) => b[1].at - a[1].at).slice(0, MAX_LEFT));
}

/** Over the limit the oldest undone ones go first: they have nothing left to undo. */
function withinLimit(decisions) {
  let spare = decisions.length - MAX_DECISIONS;
  if (spare <= 0) return decisions;
  return [...decisions]
    .reverse()
    .filter((d) => !(d.undone && spare-- > 0))
    .reverse();
}

/** The whole file, rebuilt. */
function clean(raw, now) {
  const doc = isObject(raw) ? raw : {};
  const seen = new Set();
  const decisions = (Array.isArray(doc.decisions) ? doc.decisions : [])
    .slice(0, MAX_DECISIONS * 2)
    .map((d) => cleanDecision(d, now))
    .filter((d) => d && !seen.has(d.id) && seen.add(d.id));
  // Only a literal true switches it on.
  return { auto: doc.auto === true, lastAuto: isTime(doc.lastAuto) ? doc.lastAuto : null, decisions: withinLimit(decisions), left: cleanLeft(doc.left) };
}

/**
 * @param {{file: () => string, now?: () => number}} deps
 */
function createJudgeStore({ file, now = Date.now }) {
  /** Throws when the file is there but cannot be read right now. A broken one reads as empty; saveJson keeps a copy. */
  const read = () => clean(readForWrite(file()), now());
  const change = (fn) => {
    const next = clean(fn(read()), now());
    fs.mkdirSync(path.dirname(file()), { recursive: true });
    saveJson(file(), next, now());
    return next;
  };
  const patch = (id, fn) => change((doc) => ({ ...doc, decisions: doc.decisions.flatMap((d) => (d.id === id ? fn(d) : [d])) }));

  return {
    read,
    setAuto: (on) => change((doc) => ({ ...doc, auto: on === true })).auto,
    /** The daily run started: it does not start again for a while, also when it fails. */
    noteAuto: (at) => void change((doc) => ({ ...doc, lastAuto: at })),
    /** Stores a decision that is about to be applied. Throws, storing nothing, when its undo could not be kept. */
    begin(decision) {
      const at = now();
      if (!cleanDecision({ ...decision, pending: true }, at)) throw new Error('decision not storable');
      change((doc) => {
        if (doc.decisions.filter((d) => !d.undone).length >= MAX_DECISIONS) throw new Error('too many decisions kept');
        return { ...doc, decisions: [{ ...decision, pending: true }, ...doc.decisions] };
      });
    },
    /** The decision is applied: `after` = what its memories look like now. They wait for nobody any more. */
    finish(id, after) {
      const next = change((doc) => ({
        ...doc,
        decisions: doc.decisions.map((d) => (d.id === id ? { ...d, pending: undefined, after } : d)),
        left: Object.fromEntries(Object.entries(doc.left).filter(([k]) => !Object.hasOwn(after, k))),
      }));
      if (!next.decisions.some((d) => d.id === id && !d.pending)) throw new Error('decision not kept');
    },
    /** The decision never happened. */
    drop: (id) => void patch(id, () => []),
    /** The memories left to the user: {<key>: {text, why, note, at}}. */
    leave(left) {
      if (Object.keys(left).length) change((doc) => ({ ...doc, left: { ...doc.left, ...left } }));
    },
    /** A decision was undone; its memories are the user's to decide from now on. */
    markUndone(id, left) {
      change((doc) => ({ ...doc, decisions: doc.decisions.map((d) => (d.id === id ? { ...d, undone: now() } : d)), left: { ...doc.left, ...left } }));
    },
  };
}

module.exports = { createJudgeStore, stateOf, textOf, newId, isId, KEEP_DAYS, MAX_DECISIONS, MAX_BEFORE };
