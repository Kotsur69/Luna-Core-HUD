// ============================================================================
// LunaCore - the memory log: what capture proposed and what was read (main + CLI)
// ----------------------------------------------------------------------------
// docs/untouched_docs/rag-stylememory.md, phase 5. One append-only file per PC,
// one JSON object per line:
//
//   memory-log.local.jsonl
//   {"at": <ms>, "ev": "capture",  "project", "reason", "kept", "dropped": {"duplicate": 2}}
//   {"at": <ms>, "ev": "proposed", "key", "type", "usefulness"?, "by"?: "session"}
//   {"at": <ms>, "ev": "dropped",  "project", "reason", "type"?, "title"?, "usefulness"?, "duplicateOf"?}
//                                  reason 'duplicate' = a near-duplicate of the memory titled duplicateOf
//                                  (duplicateEvents); both kinds of drop are kept in the graveyard
//   {"at": <ms>, "ev": "approved" | "edited" | "rejected" | "retired" | "auto-accepted" | "superseded" | "restored", "key", "type", "title"?, "usefulness"?}
//                                  restored = brought back from the graveyard into the inbox (src/memorygraveyard.js),
//                                  or a decision of "Let Opus decide" the user took back (src/memoryjudge.js)
//                                  by 'opus' on approved / rejected = that job decided, not the user
//   {"at": <ms>, "ev": "merged",   "key", "type", "title"?, "from": ["<key>", ...]}   Mati merged a pair into `key`
//                                  (src/memoryconflict.js mergePair); each original also gets a `superseded` line
//   {"at": <ms>, "ev": "to-todo",  "key", "card", "type"?, "title"?}   the memory became the to-do card whose `at` is
//                                  `card` (src/memorytodo.js); never a `rejected` line, the extractor must not learn from it
//   {"at": <ms>, "ev": "auto-off", "type", "rate"}   a type's auto-accept turned itself off (src/memoryautoaccept.js);
//                                  type = SCORE_SWITCH: the 'auto-save memories scored 90+' switch did
//   {"at": <ms>, "ev": "held",     "key", "type", "reason", "usefulness"?}   auto-accept would have taken it but
//                                  its usefulness did not (src/memoryautoaccept.js): reason = low-usefulness | no-usefulness
//   {"at": <ms>, "ev": "conflict", "key", "other", "note"?}   the usefulness scan's reason for a pair
//   {"at": <ms>, "ev": "search",   "project", "hits": ["<key>", ...]}
//   {"at": <ms>, "ev": "get",      "key"}
//   {"at": <ms>, "ev": "verified" | "disputed", "key", "by": "tool" | "user" | "check" | "run" | "consolidate", "note"?, "missing"?, "evidence"?, "run"?}
//                                  by 'check' = the "Check if still true" job said it holds (src/memorycheck.js);
//                                  by 'run' = a God Mode run's capture says the run made it obsolete
//                                  (src/memoryrunstale.js): disputed only, with that run's id in `run`;
//                                  by 'consolidate' = the Sleep Pass suggests retiring it (src/memoryconsolidate.js): disputed only
//   {"at": <ms>, "ev": "checked",  "key", "verdict", "note"?, "evidence"?: ["file:line" | "<commit> ...", ...], "suggested"?}
//                                  that job's last answer; verdict = holds | fixed | partly | fixable | unknown;
//                                  suggested = a corrected body (verdict partly only)
//   {"at": <ms>, "ev": "card",     "session", "loaded": true | false, "tools"?: bool, "project"?}   a `claude` tab started, with or without its project card
//   {"at": <ms>, "ev": "brief-outcome", "project", "runId", "pkgId", "keys": ["<key>", ...], "outcome"}
//                                  a God Mode package whose brief showed these memories settled
//                                  (src/orchestraBriefMemory.js); outcome = clean | retried | stalled | failed
//   {"at": <ms>, "ev": "recall",   "project", "hits": ["<key>", ...], "session"?}   auto-recall added these
//                                  memories to a prompt (src/memoryrecall.js); a recall without hits is not logged
//
// `session` (the tab id, "s3") is also kept on search / get / proposed /
// verified / disputed when a tab's memory tools wrote them (forSession()):
// the events after a tab's `card` line, up to its next one, are that start's
// tool calls (src/memoryuse.js). Tab ids repeat across app restarts, so a
// tool event is only ever read against the latest `card` of its tab.
//
// It answers the questions of section 9 without a guess: which share of the
// captured candidates is approved (per type), how often a memory is found and
// opened, which titles were rejected (they go back to the extractor as "not
// wanted"), which memories a session reported as wrong, and whether the
// extractor's usefulness score predicts the decision (`dropped` = a candidate
// the filter removed before the inbox, with its score).
//
// The log is NOT synced: it describes what happened on this PC. A candidate
// captured here and approved on the other PC counts as proposed here and as
// approved there, so the approval rate is read from decisions (approved over
// approved + rejected), which is right on either PC.
//
// Every line is rebuilt field by field on read: the file can be edited by
// anyone, and a rejected title is later placed in a model prompt.
// ============================================================================

'use strict';

const fs = require('fs');
const path = require('path');
const { TYPES, splitKey, projectFromRepoKey, GLOBAL, MAX_BODY } = require('./memoryrecord');

const LOG_FILE = 'memory-log.local.jsonl';
/** Past this size the log is trimmed: reads first, then the older half (keptRows). */
const MAX_LOG_BYTES = 1024 * 1024;
/** A trimmed log is at most this big, so the next trim is not one line away. */
const TRIM_TARGET_BYTES = MAX_LOG_BYTES * 0.75;
const MAX_NOTE = 300;
const MAX_TITLE = 200;
const MAX_HITS = 20;
const MAX_MISSING = 20;
const MAX_PATH = 200;
const MAX_REASON = 40;
/** A rejected line's reason from the phone (src/hostmemory.js). */
const MAX_REJECT_REASON = 80;
const MAX_REJECTED_TITLES = 20;
/** A merge joins one pair; a hand-edited line may name a few more, never many. */
const MAX_MERGED_FROM = 10;
const DAY_MS = 24 * 60 * 60 * 1000;
/** The `type` of an `auto-off` line about the score switch (src/memoryautoaccept.js), not a memory type. */
const SCORE_SWITCH = 'score';

// 'auto-accepted' = confirmed by the type's auto-accept switch (src/memoryautoaccept.js), not by hand.
// 'restored' = a graveyard entry put back into the inbox by hand (src/memorygraveyard.js).
const DECISIONS = ['approved', 'edited', 'rejected', 'retired', 'auto-accepted', 'superseded', 'restored'];
const VERDICTS = ['verified', 'disputed'];
// 'check' = the "Check if still true" job (src/memorycheck.js), never a person.
// 'run' = a God Mode run's capture (src/memoryrunstale.js); it may only dispute.
// 'consolidate' = the Sleep Pass (src/memoryconsolidate.js) suggests retiring it; it may only dispute.
const BY = ['tool', 'user', 'check', 'run', 'consolidate'];
/** Who approved or rejected, when it was not the user: "Let Opus decide" (src/memoryjudge.js). */
const JUDGED_BY = 'opus';
/** A God Mode run id (orchestraReport.js RUN_ID_RE). */
const RUN_ID_RE = /^[a-z0-9]{1,40}$/;
/** A God Mode package id (orchestraSupervisor.js SLUG_RE). */
const PKG_ID_RE = /^[a-z0-9-]{1,64}$/;
/** How a package whose brief carried memories ended (src/orchestraBriefMemory.js briefOutcomeOf). */
const BRIEF_OUTCOMES = Object.freeze(['clean', 'retried', 'stalled', 'failed']);
/** Memories one package remembers and one brief-outcome line names: a brief shows 3, resumes may add others. */
const MAX_BRIEF_KEYS = 10;
/** What a memory check may answer (src/memorycheck.js parseCheckAnswer). */
const CHECK_VERDICTS = ['holds', 'fixed', 'partly', 'fixable', 'unknown'];
/** The verdicts that ask the user to act: the memory goes on the review list until settled. */
const CHECK_ACTION_VERDICTS = ['fixed', 'partly', 'fixable'];
/** Evidence lines of one check ("src/x.js:12", "abc1234 fix the cap"). */
const MAX_EVIDENCE = 5;
const MAX_EVIDENCE_CHARS = 200;

/** Decided candidates are counted per usefulness band to see whether the score predicts approval. */
const USEFULNESS_BANDS = [
  { label: '30-49', min: 30, max: 49 },
  { label: '50-69', min: 50, max: 69 },
  { label: '70-84', min: 70, max: 84 },
  { label: '85-100', min: 85, max: 100 },
];
const MAX_SCORE = 100;

const isObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const errText = (err) => (err && (err.code || err.message)) || 'error';
/** One clean line: no control or invisible characters, no line breaks. */
const line = (v, max) =>
  typeof v === 'string'
    ? v
        .toWellFormed()
        .replace(/[\p{Cc}\p{Cf}]/gu, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, max)
    : '';
const projectOf = (v) => (v === GLOBAL ? GLOBAL : projectFromRepoKey(v));
const count = (v) => (Number.isSafeInteger(v) && v >= 0 ? v : 0);
/** `{usefulness}` when v is a valid score, else nothing. */
const scored = (v) => (Number.isInteger(v) && v >= 0 && v <= MAX_SCORE ? { usefulness: v } : {});
/** A tab id as main.js makes them ("s12"); anything else is not kept. */
const SESSION_RE = /^[A-Za-z0-9_-]{1,64}$/;
const sessionOf = (v) => (typeof v === 'string' && SESSION_RE.test(v) ? v : null);
/** `{session}` when v is a valid tab id, else nothing. */
const tagged = (v) => (sessionOf(v) ? { session: v } : {});
/** `{evidence}` of clean one-line strings when v holds any, else nothing. */
const evidenced = (v) => {
  const evidence = Array.isArray(v) ? v.map((e) => line(e, MAX_EVIDENCE_CHARS)).filter(Boolean).slice(0, MAX_EVIDENCE) : [];
  return evidence.length ? { evidence } : {};
};
/** A multi-line text (a suggested body): no control characters but line breaks and tabs, capped. */
const block = (v, max) =>
  typeof v === 'string'
    ? v
        .toWellFormed()
        .replace(/\r\n?/g, '\n')
        .replace(/[^\P{Cc}\n\t]|\p{Cf}/gu, ' ')
        .trim()
        .slice(0, max)
    : '';

/** A `brief-outcome` line rebuilt from untrusted input, or null (src/orchestraBriefMemory.js). */
function briefOutcomeEvent(at, raw) {
  const project = projectFromRepoKey(raw.project) === raw.project ? raw.project : null;
  const keys = Array.isArray(raw.keys) ? [...new Set(raw.keys.filter((k) => splitKey(k)))].slice(0, MAX_BRIEF_KEYS) : [];
  const ids = typeof raw.runId === 'string' && RUN_ID_RE.test(raw.runId) && typeof raw.pkgId === 'string' && PKG_ID_RE.test(raw.pkgId);
  if (!project || !ids || !keys.length || !BRIEF_OUTCOMES.includes(raw.outcome)) return null;
  return { at, ev: 'brief-outcome', project, runId: raw.runId, pkgId: raw.pkgId, keys, outcome: raw.outcome };
}

/** One event rebuilt from untrusted input, or null. */
function cleanEvent(raw) {
  if (!isObject(raw) || !Number.isFinite(raw.at) || raw.at <= 0) return null;
  const { at, ev } = raw;
  const key = splitKey(raw.key) ? raw.key : null;
  const type = TYPES.includes(raw.type) ? raw.type : null;
  if (ev === 'card') {
    const session = sessionOf(raw.session);
    if (!session || typeof raw.loaded !== 'boolean') return null;
    const project = projectOf(raw.project);
    // tools = whether the tab got memory_search / memory_get at all.
    const tools = typeof raw.tools === 'boolean' ? { tools: raw.tools } : {};
    return { at, ev, session, loaded: raw.loaded, ...tools, ...(project ? { project } : {}) };
  }
  if (ev === 'capture') {
    const project = projectOf(raw.project);
    if (!project) return null;
    const dropped = {};
    for (const [reason, n] of Object.entries(isObject(raw.dropped) ? raw.dropped : {}).slice(0, MAX_HITS)) {
      const name = line(reason, MAX_REASON);
      if (name && count(n)) dropped[name] = count(n);
    }
    return { at, ev, project, reason: line(raw.reason, MAX_REASON), kept: count(raw.kept), dropped };
  }
  // by 'session' = memory_propose (src/memorypropose.js); without it, capture proposed it.
  if (ev === 'proposed') {
    return key && type ? { at, ev, key, type, ...scored(raw.usefulness), ...(raw.by === 'session' ? { by: 'session' } : {}), ...tagged(raw.session) } : null;
  }
  if (ev === 'dropped') {
    const project = projectOf(raw.project);
    const reason = line(raw.reason, MAX_REASON);
    if (!project || !reason) return null;
    const title = line(raw.title, MAX_TITLE);
    const duplicateOf = line(raw.duplicateOf, MAX_TITLE);
    return { at, ev, project, reason, ...(type ? { type } : {}), ...(title ? { title } : {}), ...scored(raw.usefulness), ...(duplicateOf ? { duplicateOf } : {}) };
  }
  if (DECISIONS.includes(ev)) {
    if (!key || !type) return null;
    const title = line(raw.title, MAX_TITLE);
    // The phone's rejection chip ("too-vague", "duplicate"): kept on a rejected line only.
    const reason = ev === 'rejected' ? line(raw.reason, MAX_REJECT_REASON) : '';
    const judged = (ev === 'approved' || ev === 'rejected') && raw.by === JUDGED_BY ? { by: JUDGED_BY } : {};
    return { at, ev, key, type, ...(title ? { title } : {}), ...(reason ? { reason } : {}), ...judged, ...scored(raw.usefulness) };
  }
  // A memory turned into a to-do card (src/memorytodo.js): card = the card's `at`.
  if (ev === 'to-todo') {
    if (!key || !Number.isFinite(raw.card) || raw.card <= 0) return null;
    const title = line(raw.title, MAX_TITLE);
    return { at, ev, key, card: raw.card, ...(type ? { type } : {}), ...(title ? { title } : {}) };
  }
  if (ev === 'merged') {
    const from = Array.isArray(raw.from) ? [...new Set(raw.from.filter((k) => splitKey(k) && k !== key))].slice(0, MAX_MERGED_FROM) : [];
    if (!key || !type || !from.length) return null;
    const title = line(raw.title, MAX_TITLE);
    return { at, ev, key, type, ...(title ? { title } : {}), from };
  }
  if (ev === 'search') {
    const hits = Array.isArray(raw.hits) ? raw.hits.filter((k) => splitKey(k)).slice(0, MAX_HITS) : [];
    return { at, ev, project: projectOf(raw.project), hits, ...tagged(raw.session) };
  }
  // Auto-recall's hits for one prompt (src/memoryrecall.js): only a recall that found something is a line.
  if (ev === 'recall') {
    const project = projectOf(raw.project);
    const hits = Array.isArray(raw.hits) ? [...new Set(raw.hits.filter((k) => splitKey(k)))].slice(0, MAX_HITS) : [];
    return project && hits.length ? { at, ev, project, hits, ...tagged(raw.session) } : null;
  }
  if (ev === 'brief-outcome') return briefOutcomeEvent(at, raw);
  if (ev === 'get') return key ? { at, ev, key, ...tagged(raw.session) } : null;
  // A candidate whose type was switched on but whose usefulness kept it in the inbox (src/memoryautoaccept.js).
  if (ev === 'held') {
    const reason = line(raw.reason, MAX_REASON);
    return key && type && reason ? { at, ev, key, type, reason, ...scored(raw.usefulness) } : null;
  }
  if (ev === 'auto-off') {
    const rate = Number.isFinite(raw.rate) && raw.rate >= 0 && raw.rate <= 1 ? raw.rate : null;
    const switched = type || (raw.type === SCORE_SWITCH ? SCORE_SWITCH : null);
    return switched && rate !== null ? { at, ev, type: switched, rate } : null;
  }
  if (ev === 'get') return key ? { at, ev, key } : null;
  if (ev === 'conflict') {
    const other = splitKey(raw.other) ? raw.other : null;
    const note = line(raw.note, MAX_NOTE);
    return key && other ? { at, ev, key, other, ...(note ? { note } : {}) } : null;
  }
  if (VERDICTS.includes(ev)) {
    if (!key || !BY.includes(raw.by)) return null;
    // A run only reports a memory as obsolete, and always names itself.
    const byRun = raw.by === 'run';
    if (byRun && (ev !== 'disputed' || typeof raw.run !== 'string' || !RUN_ID_RE.test(raw.run))) return null;
    if (raw.by === 'consolidate' && ev !== 'disputed') return null;
    const note = line(raw.note, MAX_NOTE);
    const missing = Array.isArray(raw.missing) ? raw.missing.map((p) => line(p, MAX_PATH)).filter(Boolean).slice(0, MAX_MISSING) : [];
    return {
      at,
      ev,
      key,
      by: raw.by,
      ...(byRun ? { run: raw.run } : {}),
      ...(note ? { note } : {}),
      ...(missing.length ? { missing } : {}),
      ...evidenced(raw.evidence),
      ...tagged(raw.session),
    };
  }
  // A "Check if still true" answer (src/memorycheck.js). An unknown verdict drops the line.
  if (ev === 'checked') {
    if (!key || !CHECK_VERDICTS.includes(raw.verdict)) return null;
    const note = line(raw.note, MAX_NOTE);
    const suggested = raw.verdict === 'partly' ? block(raw.suggested, MAX_BODY) : '';
    return { at, ev, key, verdict: raw.verdict, ...(note ? { note } : {}), ...evidenced(raw.evidence), ...(suggested ? { suggested } : {}) };
  }
  return null;
}

/** Every valid event of the log, oldest first. A missing file is an empty log. */
function readLog(file) {
  let text = '';
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') return [];
    throw err;
  }
  const events = [];
  for (const row of text.split('\n')) {
    if (!row.trim()) continue;
    try {
      const event = cleanEvent(JSON.parse(row));
      if (event) events.push(event);
    } catch {
      // A torn or hand-broken line: the rest of the log still counts.
    }
  }
  return events;
}

/**
 * A line that only counts a read, a recall or a tab start. They are many and
 * cheap to lose; decisions, reports and brief outcomes are not.
 */
const USE_ROW_RE = /"ev":"(search|get|card|recall)"/;
const bytesOf = (rows) => rows.reduce((sum, row) => sum + Buffer.byteLength(row, 'utf8') + 1, 0);

/**
 * The rows a log past its limit keeps. Reads go first, oldest first: a session
 * that searches in a loop must not push a report or a decision out of the log.
 * Only when the rest alone is too big does its older half go too.
 */
function keptRows(rows) {
  const isUse = rows.map((row) => USE_ROW_RE.test(row));
  const uses = isUse.filter(Boolean).length;
  let dropUses = Math.ceil(uses / 2);
  let kept = rows.filter((_, i) => !isUse[i] || dropUses-- <= 0);
  if (bytesOf(kept) > TRIM_TARGET_BYTES) kept = kept.filter((row) => !USE_ROW_RE.test(row));
  while (bytesOf(kept) > TRIM_TARGET_BYTES && kept.length > 1) kept = kept.slice(Math.ceil(kept.length / 2));
  return kept;
}

/** Shrinks a log that grew past its limit. */
function trim(file) {
  if (fs.statSync(file).size <= MAX_LOG_BYTES) return;
  const rows = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
  const tmp = `${file}.tmp`;
  try {
    fs.writeFileSync(tmp, `${keptRows(rows).join('\n')}\n`, 'utf8');
    fs.renameSync(tmp, file);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}

/**
 * @param {string} file the log file (logPath(configDir))
 * @param {{now?: () => number}} [opts]
 * @returns {{add: (event: object) => boolean, read: () => object[]}}
 *   add never throws: the log must not fail an approval, a capture or a search
 */
function createLog(file, { now = Date.now } = {}) {
  return {
    add(raw) {
      try {
        const event = cleanEvent({ ...raw, at: now() });
        if (!event) return false;
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.appendFileSync(file, `${JSON.stringify(event)}\n`, 'utf8');
      } catch (err) {
        console.error('[memory] log not written:', errText(err));
        return false;
      }
      try {
        trim(file);
      } catch (err) {
        // The event is on disk: a log that could not be shortened is tried again on the next add.
        console.error('[memory] log not trimmed:', errText(err));
      }
      return true;
    },
    /** A log that cannot be read is an empty one: statistics are never worth a failure. */
    read() {
      try {
        return readLog(file);
      } catch (err) {
        console.error('[memory] log unreadable:', errText(err));
        return [];
      }
    },
  };
}

const logPath = (configDir) => path.join(configDir, LOG_FILE);

/**
 * The same log, with every event it adds tagged with one tab's id, so the
 * calls of a session can be told apart (src/memoryuse.js cardSessions).
 * @param {{add: Function, read: Function}} log createLog()
 * @param {string} sessionId the tab id
 * @returns {{add: (event: object) => boolean, read: () => object[]}}
 */
function forSession(log, sessionId) {
  return {
    add: (event) => log.add({ ...event, session: sessionId }),
    read: () => log.read(),
  };
}

/**
 * The log line of an inbox decision, the same from the app and the CLI. A
 * rejected title goes back to the extractor as "not wanted"; the score feeds
 * the per-band calibration of captureStats.
 * @param {'approved'|'edited'|'rejected'} ev
 * @param {{project: string, id: string, type: string, title: string, usefulness?: number}} record
 */
const decisionEvent = (ev, record) => ({
  ev,
  key: `${record.project}/${record.id}`,
  type: record.type,
  ...(ev === 'rejected' ? { title: record.title } : {}),
  ...scored(record.usefulness),
});
const projectOfKey = (key) => splitKey(key).project;

const emptyCounts = () => ({ proposed: 0, approved: 0, rejected: 0, edited: 0 });
const emptyBands = () => USEFULNESS_BANDS.map(({ label }) => ({ label, approved: 0, rejected: 0 }));
/** Approved over decided, 0 to 1, or null when nothing was decided. */
const rateOf = ({ approved, rejected }) => (approved + rejected ? approved / (approved + rejected) : null);

/**
 * What capture proposed and what became of it.
 * @param {object[]} events readLog()
 * @param {{since?: number, project?: string|null}} [opts] since = ms; project = only this one
 * @returns {{captures: number, proposed: number, approved: number, rejected: number, edited: number,
 *   rate: number|null, dropped: object, byType: object,
 *   bands: {label: string, approved: number, rejected: number}[], under: {approved: number, rejected: number},
 *   unscored: {approved: number, rejected: number}}}
 *   edited = approved memories that were edited first; rate = approved / (approved + rejected);
 *   bands = decisions per usefulness band (USEFULNESS_BANDS); under = scored below the lowest band
 *   (a hand-edited file, or a floor raised later); unscored = decisions without a score
 */
function captureStats(events, { since = 0, project = null } = {}) {
  const total = { captures: 0, ...emptyCounts() };
  const byType = {};
  const dropped = {};
  const editedKeys = new Set();
  const bands = emptyBands();
  const under = { approved: 0, rejected: 0 };
  const unscored = { approved: 0, rejected: 0 };
  const decide = (usefulness, field) => {
    if (usefulness === undefined) return void unscored[field]++;
    const i = USEFULNESS_BANDS.findIndex((b) => usefulness >= b.min && usefulness <= b.max);
    if (i < 0) under[field]++;
    else bands[i] = { ...bands[i], [field]: bands[i][field] + 1 };
  };
  const bump = (type, field) => {
    byType[type] = byType[type] || emptyCounts();
    byType[type][field]++;
    total[field]++;
  };
  for (const e of events) {
    // An edit may be older than the window its approval falls in.
    if (e.ev === 'edited') editedKeys.add(e.key);
    if (e.at < since) continue;
    if (project && (e.ev === 'capture' ? e.project : e.key ? projectOfKey(e.key) : null) !== project) continue;
    if (e.ev === 'capture') {
      total.captures++;
      for (const [reason, n] of Object.entries(e.dropped)) dropped[reason] = (dropped[reason] || 0) + n;
    } else if (e.ev === 'proposed') {
      bump(e.type, e.ev);
    } else if (e.ev === 'rejected') {
      bump(e.type, e.ev);
      decide(e.usefulness, e.ev);
    } else if (e.ev === 'approved') {
      bump(e.type, 'approved');
      decide(e.usefulness, 'approved');
      if (editedKeys.has(e.key)) bump(e.type, 'edited');
    }
  }
  for (const counts of Object.values(byType)) counts.rate = rateOf(counts);
  return { ...total, rate: rateOf(total), dropped, byType, bands, under, unscored };
}

/**
 * How often each memory came back from a search and was opened.
 * @returns {Map<string, {found: number, opened: number, last: number}>}
 */
function usage(events, { since = 0 } = {}) {
  const byKey = new Map();
  const touch = (key, field, at) => {
    const u = byKey.get(key) || { found: 0, opened: 0, last: 0 };
    byKey.set(key, { ...u, [field]: u[field] + 1, last: Math.max(u.last, at) });
  };
  for (const e of events) {
    if (e.at < since) continue;
    if (e.ev === 'search') for (const key of e.hits) touch(key, 'found', e.at);
    else if (e.ev === 'get') touch(e.key, 'opened', e.at);
  }
  return byKey;
}

/**
 * The rejections that say a title is not wanted, newest first. Not one whose
 * memory was brought back since (`restored`), and not a duplicate: what it says
 * is wanted, its other copy may still wait for a decision.
 */
function standingRejections(events) {
  const back = new Set();
  const out = [];
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (e.ev === 'restored') back.add(e.key);
    else if (e.ev === 'rejected' && e.reason !== 'duplicate' && !back.has(e.key)) out.push(e);
  }
  return out;
}

/** The titles last rejected for a project (and for global), newest first, without repeats. */
function rejectedTitles(events, project, max = MAX_REJECTED_TITLES) {
  const titles = [];
  for (const e of standingRejections(events)) {
    if (titles.length >= max) break;
    if (!e.title) continue;
    const of = projectOfKey(e.key);
    if ((of === project || of === GLOBAL) && !titles.includes(e.title)) titles.push(e.title);
  }
  return titles;
}

/**
 * The memories a session reported as wrong and nobody has looked at since.
 * The user's own "still true" settles a report; a session's "it held" does not.
 * @returns {Map<string, {at: number, note: string, by: string, run?: string}>}
 *   by = who reported it (tool, run); run = the God Mode run's id when a run did
 */
function openDisputes(events) {
  const open = new Map();
  for (const e of events) {
    if (e.ev === 'disputed') open.set(e.key, { at: e.at, note: e.note || '', by: e.by, ...(e.run ? { run: e.run } : {}) });
    else if ((e.ev === 'verified' && e.by === 'user') || e.ev === 'retired' || e.ev === 'rejected') open.delete(e.key);
  }
  return open;
}

/**
 * The last "Check if still true" answer per memory (src/memorycheck.js).
 * @returns {Map<string, {at: number, verdict: string, note: string, evidence: string[], suggested: string}>}
 */
function lastChecks(events) {
  const last = new Map();
  for (const e of events) {
    if (e.ev === 'checked') last.set(e.key, { at: e.at, verdict: e.verdict, note: e.note || '', evidence: e.evidence || [], suggested: e.suggested || '' });
  }
  return last;
}

/** Events after which a check's request to act is settled: the user kept, edited, retired or moved the memory. */
const SETTLES_CHECK = new Set(['retired', 'edited', 'to-todo', 'superseded']);

/**
 * The memories whose last check asks the user to act (fixed, partly, fixable)
 * and that nobody has settled since: the user's "still true", an edit, a
 * retire or a move to a to-do settles it. A later check replaces it.
 * @returns {Map<string, {at: number, verdict: string, note: string, evidence: string[], suggested: string}>}
 */
function openChecks(events) {
  const open = new Map();
  for (const e of events) {
    if (e.ev === 'checked') {
      if (CHECK_ACTION_VERDICTS.includes(e.verdict)) open.set(e.key, { at: e.at, verdict: e.verdict, note: e.note || '', evidence: e.evidence || [], suggested: e.suggested || '' });
      else open.delete(e.key);
    } else if ((e.ev === 'verified' && e.by === 'user') || SETTLES_CHECK.has(e.ev)) {
      open.delete(e.key);
    }
  }
  return open;
}

/**
 * Per memory, the missing files the user has already seen and accepted with
 * "still true": they are not flagged a second time.
 * @returns {Map<string, Set<string>>}
 */
function acceptedMissing(events) {
  const accepted = new Map();
  for (const e of events) {
    if (e.ev === 'verified' && e.by === 'user') accepted.set(e.key, new Set(e.missing || []));
  }
  return accepted;
}

// ---- the weekly digest: one hub item per ISO week (src/hubcollect.js) ----

const WEEK_DAYS = 7;
/** ISO weekday of a Date, Monday = 0. */
const mondayIndex = (d) => (d.getDay() + 6) % 7;

/**
 * The ISO week holding a moment, in local time.
 * @param {number} now ms
 * @returns {{key: string, start: number}} key = 'yyyy-ww' (ISO week-numbering year), start = Monday 00:00 local
 */
function isoWeek(now) {
  const d = new Date(now);
  const monday = new Date(d.getFullYear(), d.getMonth(), d.getDate() - mondayIndex(d));
  // The ISO year is the year of the week's Thursday; its week 1 holds January 4th.
  const year = new Date(monday.getFullYear(), monday.getMonth(), monday.getDate() + 3).getFullYear();
  const jan4 = new Date(year, 0, 4);
  const week1 = new Date(year, 0, 4 - mondayIndex(jan4));
  // Rounded: a daylight-saving change makes a week an hour shorter or longer.
  const week = 1 + Math.round((monday.getTime() - week1.getTime()) / (WEEK_DAYS * DAY_MS));
  return { key: `${year}-${String(week).padStart(2, '0')}`, start: monday.getTime() };
}

/**
 * 'YYYY-MM-DD' of a moment in local time. `archived` (src/memorydecay.js) is a
 * UTC calendar day with no time, compared here as a calendar day against the
 * local week: a memory archived in the first hours of a local Monday (still
 * Sunday in UTC) counts in the week before. Comparing UTC days instead would
 * pull a whole Sunday into the wrong week.
 */
const localDay = (ms) => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

/**
 * What happened to the memory on this PC in the ISO week holding `now`.
 * graveyard = candidates dropped under the usefulness floor (every `dropped`
 * line is one: memorycapture.droppedEvents logs only those); archived = memories
 * whose decay reached zero this week (records' `archived` day).
 * @param {object[]} events readLog()
 * @param {{now: number, records?: object[]}} opts records = the mirror's records (memorystore.scan)
 * @returns {{week: string, start: number, proposed: number, approved: number, rejected: number,
 *   autoAccepted: number, graveyard: number, archived: number}}
 */
function weeklyCounts(events, { now, records = [] }) {
  const { key, start } = isoWeek(now);
  const counts = { proposed: 0, approved: 0, rejected: 0, autoAccepted: 0, graveyard: 0 };
  const field = { proposed: 'proposed', approved: 'approved', rejected: 'rejected', 'auto-accepted': 'autoAccepted', dropped: 'graveyard' };
  for (const e of Array.isArray(events) ? events : []) {
    if (!isObject(e) || !Number.isFinite(e.at) || e.at < start || e.at > now) continue;
    const name = Object.hasOwn(field, e.ev) ? field[e.ev] : null;
    if (name) counts[name]++;
  }
  const [from, to] = [localDay(start), localDay(now)];
  const archived = (Array.isArray(records) ? records : []).filter(
    (r) => isObject(r) && typeof r.archived === 'string' && r.archived >= from && r.archived <= to,
  ).length;
  return { week: key, start, ...counts, archived };
}

// ---- release notes: what changed in the memory since a date (luna memory notes) ----

/** The sections of the notes, in order. */
const NOTE_SECTIONS = [
  ['confirmed', 'Confirmed'],
  ['superseded', 'Superseded'],
  ['archived', 'Archived'],
  ['retired', 'Retired'],
];
const OTHER_TYPE = 'other';
/**
 * Markdown that would turn a title into a link, an image, emphasis, code or
 * HTML. Parentheses are left: without brackets they make no link.
 */
const MARKDOWN_RE = /[\\`*_[\]<>|~]/g;
/** What GitHub turns into a link on its own: `https://...` and `www.`. */
const AUTOLINK_RE = /(:)(\/\/)|\b(www)(\.)/gi;
const mdTitle = (title) =>
  line(title, MAX_TITLE)
    .replace(MARKDOWN_RE, (c) => `\\${c}`)
    .replace(AUTOLINK_RE, (m, colon, slashes, www, dot) => (colon ? `${colon}\\/\\/` : `${www}\\${dot}`));
const isoDay = (ms) => new Date(ms).toISOString().slice(0, 10);

/**
 * What the memory gained and lost since a moment, as markdown: memories
 * confirmed, superseded, archived and retired, each grouped by type. Titles
 * only: a body is free model text and never goes into notes.
 * @param {{records: object[], events: object[], since: number, project?: string|null, label?: string}} input
 *   records = every record of the mirror (memorystore.scan); events = readLog();
 *   since = ms; project = only this project's memories (null = all); label = what `since` is ("v0.28.0")
 * @returns {string} markdown, ending in a newline
 */
function memoryNotes({ records, events, since, project = null, label = '' }) {
  const byKey = new Map(records.map((r) => [`${r.project}/${r.id}`, r]));
  const sections = Object.fromEntries(NOTE_SECTIONS.map(([name]) => [name, new Map()]));
  const wanted = (key) => !project || projectOfKey(key) === project;
  const add = (section, key, fallback = {}) => {
    if (!splitKey(key) || !wanted(key) || sections[section].has(key)) return;
    const record = byKey.get(key);
    const type = (record && record.type) || fallback.type || OTHER_TYPE;
    const title = (record && record.title) || fallback.title || splitKey(key).id;
    sections[section].set(key, { type, title });
  };
  for (const e of events) {
    if (e.at < since) continue;
    // A merge writes a new confirmed memory, as an approval does.
    if (e.ev === 'approved' || e.ev === 'auto-accepted' || e.ev === 'merged') {
      add('confirmed', e.key, e);
      // Approving a memory that replaces others takes those off the card.
      const record = byKey.get(e.key);
      for (const old of record ? record.supersedes : []) add('superseded', `${record.project}/${old}`);
    } else if (e.ev === 'superseded' || e.ev === 'retired') {
      add(e.ev, e.key, e);
    }
  }
  const fromDay = isoDay(since);
  for (const [key, r] of byKey) if (r.archived && r.archived >= fromDay) add('archived', key);

  const scope = project ? `, ${project}` : '';
  const out = [`# Memory notes since ${line(label, MAX_TITLE) ? `${mdTitle(label)} (${fromDay})` : fromDay}${scope}`];
  const typeOrder = [...TYPES, OTHER_TYPE];
  for (const [name, heading] of NOTE_SECTIONS) {
    const items = [...sections[name].values()];
    out.push('', `## ${heading} (${items.length})`);
    if (!items.length) out.push('', '_None._');
    for (const type of typeOrder) {
      const titles = items
        .filter((i) => i.type === type)
        .map((i) => mdTitle(i.title))
        .sort((a, b) => a.localeCompare(b));
      if (titles.length) out.push('', `### ${type}`, ...titles.map((t) => `- ${t}`));
    }
  }
  return `${out.join('\n')}\n`;
}

/**
 * The `dropped` lines of the candidates a capture dropped as near-duplicates
 * (memoryextract.candidatesFrom: the rejections that carry `duplicateOf`), so
 * the log says which memory each one repeated.
 * @param {{title: string, reason: string, type?: string, usefulness?: number, duplicateOf?: string}[]} rejected
 * @param {string} project
 * @returns {object[]} events for log.add()
 */
const duplicateEvents = (rejected, project) =>
  (Array.isArray(rejected) ? rejected : [])
    .filter((r) => isObject(r) && typeof r.duplicateOf === 'string' && r.duplicateOf)
    .map((r) => ({ ev: 'dropped', project, reason: r.reason, type: r.type, title: r.title, usefulness: r.usefulness, duplicateOf: r.duplicateOf }));

module.exports = {
  memoryNotes,
  duplicateEvents,
  createLog,
  readLog,
  logPath,
  forSession,
  cleanEvent,
  decisionEvent,
  captureStats,
  usage,
  standingRejections,
  JUDGED_BY,
  rejectedTitles,
  MAX_REJECTED_TITLES,
  openDisputes,
  lastChecks,
  openChecks,
  acceptedMissing,
  CHECK_VERDICTS,
  CHECK_ACTION_VERDICTS,
  BRIEF_OUTCOMES,
  MAX_BRIEF_KEYS,
  MAX_EVIDENCE,
  MAX_EVIDENCE_CHARS,
  isoWeek,
  weeklyCounts,
  LOG_FILE,
  MAX_LOG_BYTES,
  MAX_NOTE,
  DAY_MS,
  SCORE_SWITCH,
  USEFULNESS_BANDS,
};
