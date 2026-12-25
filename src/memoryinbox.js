// ============================================================================
// LunaCore - the memory inbox: what waits for Mati's approval (main + CLI)
// ----------------------------------------------------------------------------
// docs/untouched_docs/rag-stylememory.md, phase 4 (section 7 step 4, decisions
// 5, 11 and 17). There is no separate inbox store. A memory that is not
// `confirmed` IS an inbox entry: capture (src/memorycapture.js) saves its
// candidates as `observed` memories in the mirror, so they are searchable at
// once, they sync like every other memory, and a candidate captured on one PC
// can be approved on the other.
//
//   approve  confidence -> confirmed, last_verified -> today. From then on the
//            memory is on the project card and its `supersedes` takes effect.
//   reject   the file is deleted (a tombstone for the other PCs).
//   update   title, body, type or area are corrected; it stays in the inbox.
//   make global  a project entry moves to `global`; it stays in the inbox.
//            Capture never files a memory as global itself (security review of
//            2026-11-11): a global memory reaches every project's card.
//
// Two PCs can propose the same memory from different sessions. Near-duplicates
// among the waiting entries are shown as ONE entry; approving or rejecting it
// removes the others. Near means by meaning when both have a vector of the
// local embedding model, by words otherwise (memoryextract.nearDuplicate); the
// caller passes the vectors in (`vectorOf`) and passes the same lookup to the
// listing and to a decision, so a decision removes the group it showed. An entry without a usefulness score shows, and on
// approval keeps, the best score of the twins folded into it.
//
// No Electron here: scripts/luna.js uses the same functions with the app closed.
// ============================================================================

'use strict';

const { GLOBAL, TYPES, checkRecord, splitKey, keyOf, scoreOf, finalScore, byFinalScore } = require('./memoryrecord');
const { scan, writeRecord, removeRecord } = require('./memorystore');
const { nearDuplicate, sourceNotes, withNote, withoutSuggestedGlobal } = require('./memoryextract');
const { supersededKeys } = require('./memoryreview');
const { conflictedKeys } = require('./memoryconflict');

/** Entries one listing returns; the count says how many wait in all. */
const MAX_ITEMS = 100;
/** `<id>-2` ... `<id>-9` are tried when the id is taken in global. */
const MAX_ID_SUFFIX = 9;

const isPending = (record) => record.confidence !== 'confirmed';
/** Oldest first; the key settles a tie so every PC picks the same lead of a group. */
const byAge = ([ka, a], [kb, b]) => a.created.localeCompare(b.created) || ka.localeCompare(kb);

/**
 * The waiting entries, near-duplicates folded into the oldest of them.
 * @param {[string, object][]} records [key, record] from memorystore.scan()
 * @param {((record: object) => ArrayLike<number>|undefined)|null} [vectorOf] a memory's vector
 *   (memoryembed vector store vectorFor); none = compared by words only
 * @returns {{key: string, record: object, duplicates: string[]}[]} oldest first
 */
function groupPending(records, vectorOf = null) {
  const groups = [];
  for (const [key, record] of records.filter(([, r]) => isPending(r)).sort(byAge)) {
    const lead = groups.find((g) => g.record.project === record.project && nearDuplicate(g.record, record, vectorOf));
    if (lead) lead.duplicates.push(key);
    else groups.push({ key, record, duplicates: [] });
  }
  return groups;
}

/**
 * The entry a folded group shows, and what approving it writes: the entry with
 * its own usefulness score, or else the best score among its twins.
 * Near-duplicates say the same thing, and the entry kept is the oldest one,
 * often the one without a score (captured by a PC on a release older than the
 * field, or proposed by a session, which never carries one). Its own score,
 * when it has one, always wins.
 * @param {object} record the group's entry
 * @param {(object|undefined)[]} twins the other records of its group
 * @returns {object} the record, or a copy with the twin's score fields
 */
function withGroupScore(record, twins) {
  if (record.usefulness !== undefined) return record;
  const best = twins.filter((r) => r && r.usefulness !== undefined).sort((a, b) => b.usefulness - a.usefulness)[0];
  if (!best) return record;
  const { usefulness, usefulness_note: note, usefulness_at: at } = best;
  return { ...record, usefulness, ...(note ? { usefulness_note: note } : {}), ...(at ? { usefulness_at: at } : {}) };
}

/** A confirmed memory of the same project (or a global one) that says nearly the same. */
function similarConfirmed(records, record, vectorOf = null) {
  const replaced = new Set(record.supersedes);
  const hit = records.find(
    ([, r]) =>
      !isPending(r) &&
      (r.project === record.project || r.project === GLOBAL) &&
      !(r.project === record.project && replaced.has(r.id)) &&
      nearDuplicate(r, record, vectorOf),
  );
  return hit ? { key: hit[0], title: hit[1].title } : null;
}

/**
 * A folded group with its score: the entry as shown (withGroupScore) and its
 * final score; the reads of the whole group count.
 */
function scoredGroup(group, byKey, { reads, today, conflicted, disputed }) {
  const record = withGroupScore(group.record, group.duplicates.map((k) => byKey.get(k)));
  const keys = [group.key, ...group.duplicates];
  const groupReads = keys.reduce((sum, k) => sum + (reads.get(k) || 0), 0);
  // A conflict or an open dispute on any member of the group lowers the entry shown for it.
  const final = finalScore(record, { reads: groupReads, today, conflicted: keys.some((k) => conflicted.has(k)), disputed: keys.some((k) => disputed.has(k)) });
  return { ...group, record, final, usefulness: final.parts.usefulness };
}

/**
 * @param {string} dir the mirror folder (memoryPaths().dir)
 * @param {{reads?: Map<string, number>, today?: string|null, vectorOf?: Function|null, disputed?: {has: Function}|null}} [usage]
 *   this PC's recent reads (memoryuse.recentUsage); none = the final score counts no reads; vectorOf = see
 *   groupPending; disputed = keys with an open dispute (memorylog.openDisputes); conflicted = keys in an
 *   open conflict, when the caller has them (else worked out from the mirror). An entry in an open
 *   conflict (memoryconflict.conflictedKeys) or with an open dispute loses points (memoryrecord.finalScore)
 * @returns {{items: object[], total: number}} the final score highest first (memoryrecord.finalScore),
 *   an entry without one last, then by usefulness, newest first within the same score;
 *   total = entries waiting, duplicates folded
 */
function listInbox(dir, { reads = new Map(), today = null, vectorOf = null, disputed = null, conflicted = null } = {}) {
  const { records } = scan(dir);
  const byKey = new Map(records);
  const usage = {
    reads: reads instanceof Map ? reads : new Map(),
    today,
    // A caller that already worked the conflicts out passes them; else they are found here.
    conflicted: conflicted instanceof Set ? conflicted : conflictedKeys(records),
    disputed: disputed && typeof disputed.has === 'function' ? disputed : new Set(),
  };
  // Array.prototype.sort is stable: equal scores keep the newest-first order.
  const groups = groupPending(listable(records), vectorOf)
    .reverse()
    .map((g) => scoredGroup(g, byKey, usage))
    .sort(byFinalScore);
  const items = groups.slice(0, MAX_ITEMS).map(({ key, record, duplicates, final }) => ({
    key,
    project: record.project,
    id: record.id,
    type: record.type,
    ...(record.area ? { area: record.area } : {}),
    title: record.title,
    body: record.body,
    created: record.created,
    source: record.source || null,
    // The extractor's guess, 0-100; null = unknown (a hand-written or older entry).
    usefulness: record.usefulness === undefined ? null : record.usefulness,
    // The capture notes in `source` (src/memoryextract.js): the model wanted it
    // global, and how many web or MCP results the session read.
    ...sourceNotes(record.source),
    // What approving this entry would replace.
    supersedes: record.supersedes
      .map((id) => byKey.get(`${record.project}/${id}`))
      .filter(Boolean)
      .map((r) => ({ id: r.id, title: r.title })),
    duplicates: duplicates.length,
    similar: similarConfirmed(records, record, vectorOf),
    ...scoreOf(record),
    // Computed here, never stored: {score: 0-100|null, parts: {usefulness, confidence, usage}}.
    final,
  }));
  return { items, total: groups.length };
}

/** How many entries wait for one project (its own, not the global ones). */
function pendingCount(dir, project) {
  return groupPending(listable(scan(dir).records)).filter((g) => g.record.project === project).length;
}

/**
 * The records the inbox lists: a waiting entry that a confirmed memory already
 * supersedes (the losing side of a resolved conflict, src/memoryconflict.js)
 * is history, not a decision still to make.
 */
function listable(records) {
  const gone = supersededKeys(records);
  return records.filter(([key]) => !gone.has(key));
}

/** The waiting entry with this key and the duplicates folded into it, or a reason. */
function findPending(dir, key, vectorOf = null) {
  if (!splitKey(key)) return { reason: 'bad-key' };
  const { records } = scan(dir);
  const found = records.find(([k]) => k === key);
  if (!found) return { reason: 'not-found' };
  if (!isPending(found[1])) return { reason: 'not-pending' };
  // The entry may be a folded duplicate itself: act on the whole group it is in.
  const group = groupPending(records, vectorOf).find((g) => g.key === key || g.duplicates.includes(key));
  const others = [group.key, ...group.duplicates].filter((k) => k !== key);
  const byKey = new Map(records);
  return { record: found[1], others, twins: others.map((k) => byKey.get(k)) };
}

/**
 * Approves one entry.
 * @param {string} dir
 * @param {string} key
 * @param {string} today YYYY-MM-DD
 * @param {(event: string, record: object) => void} [decided] called once the
 *   decision is on disk, with 'approved' and the entry as it was (phase 5: the memory log)
 * @param {{vectorOf?: Function|null, label?: string}} [opts] vectorOf = the lookup the listing
 *   grouped with (groupPending); label = a note for the end of its source ("who approved it",
 *   when it was not the user: src/memoryjudge.js)
 * @returns {{ok: true, key: string, removed: string[]}|{ok: false, reason: string}}
 */
function approve(dir, key, today, decided = () => {}, { vectorOf = null, label = '' } = {}) {
  const found = findPending(dir, key, vectorOf);
  if (!found.record) return { ok: false, reason: found.reason };
  // The score the inbox showed for the group stays with the memory: its twins are deleted next.
  const entry = withGroupScore(found.record, found.twins);
  writeRecord(dir, { ...entry, confidence: 'confirmed', last_verified: today, ...(label ? { source: withNote(entry.source, label) } : {}) });
  for (const other of found.others) removeRecord(dir, other);
  decided('approved', entry);
  return { ok: true, key, removed: found.others };
}

/**
 * Rejects one entry: it and its duplicates are deleted.
 * @param {(event: string, record: object) => void} [decided] called with 'rejected' and the deleted entry
 * @param {{vectorOf?: Function|null}} [opts] the lookup the listing grouped with (groupPending)
 * @returns {{ok: true, key: string, removed: string[]}|{ok: false, reason: string}}
 */
function reject(dir, key, decided = () => {}, { vectorOf = null } = {}) {
  const found = findPending(dir, key, vectorOf);
  if (!found.record) return { ok: false, reason: found.reason };
  for (const k of [key, ...found.others]) removeRecord(dir, k);
  decided('rejected', found.record);
  return { ok: true, key, removed: found.others };
}

/**
 * Corrects a waiting entry. It stays unconfirmed.
 * @param {string} dir
 * @param {string} key
 * @param {{title?: unknown, body?: unknown, type?: unknown, area?: unknown}} edits
 *   area: '' or null removes the tag
 * @param {(event: string, record: object) => void} [decided] called with 'edited' and the corrected entry
 * @returns {{ok: true, key: string}|{ok: false, reason: string}} reason = the field that failed (memoryrecord.checkRecord)
 */
function update(dir, key, edits, decided = () => {}) {
  const found = findPending(dir, key);
  if (!found.record) return { ok: false, reason: found.reason };
  const e = edits && typeof edits === 'object' && !Array.isArray(edits) ? edits : {};
  const { area: oldArea, ...rest } = found.record;
  const area = e.area === undefined ? oldArea : e.area || undefined;
  const res = checkRecord({
    ...rest,
    ...(area ? { area } : {}),
    ...(e.title !== undefined ? { title: e.title } : {}),
    ...(e.body !== undefined ? { body: e.body } : {}),
    ...(e.type !== undefined ? { type: e.type } : {}),
  });
  if (!res.record) return { ok: false, reason: res.error };
  if (keyOf(res.record) !== key) return { ok: false, reason: 'bad-key' };
  writeRecord(dir, res.record);
  decided('edited', res.record);
  return { ok: true, key };
}

/** The first free id for `id` in global: itself, then id-2 ... id-9; null when all are taken. */
function freeGlobalId(records, id) {
  const taken = new Set(records.filter(([, r]) => r.project === GLOBAL).map(([, r]) => r.id));
  if (!taken.has(id)) return id;
  for (let n = 2; n <= MAX_ID_SUFFIX; n++) {
    if (!taken.has(`${id}-${n}`)) return `${id}-${n}`;
  }
  return null;
}

/**
 * Moves a waiting project entry to `global`. It stays unconfirmed: approving
 * it is a separate step. Its `supersedes` is dropped (those ids belong to the
 * project), and so is the ', suggested global' note. The duplicates folded
 * into it stay where they are.
 * @param {string} dir
 * @param {string} key
 * @returns {{ok: true, key: string}|{ok: false, reason: string}}
 */
function makeGlobal(dir, key) {
  const found = findPending(dir, key);
  if (!found.record) return { ok: false, reason: found.reason };
  const { record } = found;
  if (record.project === GLOBAL) return { ok: false, reason: 'already-global' };
  const id = freeGlobalId(scan(dir).records, record.id);
  if (!id) return { ok: false, reason: 'id-taken' };
  // Conflict marks name ids of the project, like `supersedes`: they stay behind too.
  const res = checkRecord({ ...record, id, project: GLOBAL, supersedes: [], conflicts: [], compatible: [], source: withoutSuggestedGlobal(record.source) || null });
  if (!res.record) return { ok: false, reason: res.error };
  writeRecord(dir, res.record);
  removeRecord(dir, key);
  return { ok: true, key: keyOf(res.record) };
}

module.exports = { listInbox, pendingCount, approve, reject, update, makeGlobal, groupPending, similarConfirmed, isPending, TYPES, MAX_ITEMS };
