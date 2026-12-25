// ============================================================================
// LunaCore - "Let Opus decide": one click settles the memory inbox (main)
// ----------------------------------------------------------------------------
// Capture proposes memories faster than anybody reviews them. This job reads
// everything that waits and decides, the way the user would by hand:
//
//   1. entries   the waiting memories, project by project, BATCH per call, no
//                tools: approve, reject, look or ask (src/memoryjudgeprompt.js)
//   2. look      the ones whose truth has to be checked in the code: asked
//                again, LOOK_BATCH per call, with read-only tools (Read, Grep,
//                Glob) in the project's folder, when this PC has it
//   3. pairs     the conflicts and merge suggestions left after that: keep one,
//                keep both, or merge the two
//
// It decides through the inbox's own functions (memoryinbox.approve / reject,
// memoryconflict.resolveConflict / mergePair), so only what is waiting or
// listed can be touched: a confirmed memory changes only as one side of a pair.
// What the model is unsure of stays in the inbox with its question.
//
// EVERY DECISION CAN BE UNDONE for KEEP_DAYS: the memories as they are go to
// disk before a decision is applied (src/memoryjudgeundo.js), so neither a crash
// nor a locked file can lose one. When the undo cannot be saved nothing is
// decided and the run ends. A memory edited or decided elsewhere during the call
// is left alone.
//
// Two kinds are never approved by the model, whatever it answers: a memory in
// `global` (it reaches every project; a pair there is not settled either), and
// one from a session that read outside content whose text fetches or runs
// something (memoryjudgeprompt.risky). A merge is the model's own text: never
// from a memory of outside content, and no address or command that the two did
// not have (mergeRisk). Memories and pairs from outside content are asked about
// in batches of their own: their text cannot steer a verdict on one of ours.
//
// The decisions carry `by: 'opus'` in the memory log: they are no evidence for
// auto-accept (src/memoryautoaccept.js). An approved memory's source ends in
// ', approved by Opus'.
//
// The daily run is opt-in and this PC's own setting: at most once per
// AUTO_EVERY_MS, only when something waits that was not asked about before.
//
// One model job on the memory at a time: the lock is shared with the scan, the
// check and the Sleep Pass (memoryscan.createJobLock).
// ============================================================================

'use strict';

const { GLOBAL, keyOf, splitKey } = require('./memoryrecord');
const { scan } = require('./memorystore');
const { groupPending, similarConfirmed, approve, reject } = require('./memoryinbox');
const { supersededKeys, missingAnchors } = require('./memoryreview');
const { findPairs, resolveConflict, mergePair } = require('./memoryconflict');
const { createJobLock } = require('./memoryscan');
const { folderOf } = require('./memorycheck');
const { sourceNotes } = require('./memoryextract');
const { notWantedTitles } = require('./memorysignals');
const { sharedVectorStore, vectorLookup, vectorSnapshot } = require('./memoryembed');
const { rememberRejected, forgetSimilar } = require('./memoryshield');
const { decisionEvent, JUDGED_BY } = require('./memorylog');
const { JUDGED_NOTE } = require('./memoryprovenance');
const { buildEntryPrompt, parseEntryAnswer, buildPairPrompt, parsePairAnswer, risky, mergeRisk } = require('./memoryjudgeprompt');
const { textOf, newId, MAX_BEFORE } = require('./memoryjudgestore');
const { createLedger } = require('./memoryjudgeundo');

const JUDGE_MODEL = 'opus';
/** A batch without tools answers in a minute or two; one that reads the code takes longer. */
const JUDGE_TIMEOUT_MS = 10 * 60 * 1000;
const BATCH = 12;
const LOOK_BATCH = 5;
const PAIR_BATCH = 6;
/** Two calls failing in a row (a usage limit, no network): the rest would fail the same way. */
const MAX_FAILURES_IN_A_ROW = 2;
const HOUR_MS = 60 * 60 * 1000;
/** The daily run starts at most this often; under a day, so it does not creep later every day. */
const AUTO_EVERY_MS = 20 * HOUR_MS;
const SCHEDULE_EVERY_MS = HOUR_MS;
const SCHEDULE_FIRST_MS = 15 * 60 * 1000;
/** This job's name on the shared lock. */
const LOCK_NAME = 'judge';

const errText = (err) => (err && (err.code || err.message)) || 'error';
const isoDate = (ms) => new Date(ms).toISOString().slice(0, 10);
const chunk = (list, size) => Array.from({ length: Math.ceil(list.length / size) }, (_, i) => list.slice(i * size, (i + 1) * size));
/** Lets the window breathe between two decisions: each reads the whole mirror. */
const breathe = () => new Promise((resolve) => setImmediate(resolve));
const pairText = (a, b) => `${textOf(a)}${textOf(b)}`;

/** Why the model may not approve this memory, or null. */
const heldBecause = (record) => (record.project === GLOBAL ? 'global' : risky(record) ? 'risky' : null);

/** The waiting groups the inbox lists: near-duplicates folded, nothing a confirmed memory replaced. */
function waitingGroups(records, vectorOf) {
  const gone = supersededKeys(records);
  return groupPending(records.filter(([key]) => !gone.has(key)), vectorOf);
}

/** Whether the text was put to the model or taken back before: 'undone' always stays the user's, the rest only for the daily run. */
function isLeft(left, key, text, trigger) {
  const seen = Object.hasOwn(left, key) ? left[key] : null;
  return Boolean(seen) && seen.text === text && (seen.why === 'undone' || trigger === 'auto');
}

const IDLE = Object.freeze({
  running: false,
  stopping: false,
  trigger: null,
  phase: null,
  total: 0,
  done: 0,
  approved: 0,
  rejected: 0,
  pairs: 0,
  left: 0,
  skipped: 0,
  run: null,
  error: null,
  startedAt: null,
  finishedAt: null,
});

/**
 * @param {{dir: () => string, run: (job: {prompt: string, cwd: string|null}) => Promise<object>, store: object,
 *   roots?: () => object, log?: {add: Function, read: Function}|null, lock?: object, now?: () => number,
 *   vectors?: () => object|null, lang?: () => string|undefined, onProgress?: (status: object) => void, onWritten?: () => void}} deps
 *   run = the model call (missionrunner.runJob, lean; read-only tools in cwd when cwd is a folder);
 *   store = memoryjudgestore.createJudgeStore(); onWritten fires after every batch that changed the mirror
 */
function createJudge({
  dir,
  run,
  store,
  roots = () => ({}),
  log = null,
  lock = createJobLock(),
  now = Date.now,
  vectors = sharedVectorStore,
  lang = () => 'en',
  onProgress = () => {},
  onWritten = () => {},
}) {
  let state = { ...IDLE };
  let current = null;
  const status = () => ({ ...state });
  const notify = (fn, ...args) => {
    try {
      fn(...args);
    } catch (err) {
      console.error('[memory] judge listener failed:', errText(err));
    }
  };
  const update = (patch) => {
    state = { ...state, ...patch };
    notify(onProgress, status());
  };
  const vectorStore = () => {
    try {
      return vectors() || null;
    } catch (err) {
      console.error('[memory] judge: vector store unavailable:', errText(err));
      return null;
    }
  };
  /** The mirror now, and the vectors to group it with: the same for the prompt and for the decision. */
  const look = () => {
    const { records } = scan(dir());
    return { records, vectorOf: vectorSnapshot(records, vectorLookup(vectorStore())) };
  };
  const events = () => {
    try {
      return (log && log.read()) || [];
    } catch (err) {
      console.error('[memory] judge: memory log unavailable:', errText(err));
      return [];
    }
  };

  // --- deciding --------------------------------------------------------------------------

  const ledger = createLedger({
    dir,
    store,
    now,
    onUndone: ({ kind, verdict, key, first }) => {
      if (kind !== 'entry') return;
      // The title goes back from "not wanted", and the shield forgets it.
      if (log) log.add({ ev: 'restored', key, type: first.type, title: first.title });
      if (verdict === 'reject') forgetSimilar(vectorStore(), first);
    },
  });

  /** Logs what a decision did, once it is on disk. */
  function report(logged) {
    for (const { event, record } of logged) {
      if (log) log.add(event);
      // A duplicate's meaning is wanted, only its second copy is not: the shield must not learn it.
      if (event.ev === 'rejected' && event.reason !== 'duplicate') rememberRejected(vectorStore(), record, now());
      if (event.ev === 'approved') forgetSimilar(vectorStore(), record);
    }
  }

  /** Ends a batch: what it left to the user is kept, and the mirror's changes sync soon. */
  function endBatch(count, left, reason = null) {
    if (count.approved || count.rejected || count.pairs) notify(onWritten);
    try {
      store.leave(left);
    } catch (err) {
      console.error('[memory] judge: questions not saved:', errText(err));
    }
    return { ok: true, count, ...(reason ? { stop: reason } : {}) };
  }

  /** One batch of verdicts on waiting memories, the rejections first. */
  async function applyEntries({ runId, entries, decisions, vectorOf, looks }) {
    const at = now();
    const today = isoDate(at);
    const left = {};
    const count = { approved: 0, rejected: 0, left: 0, skipped: 0, looks: 0 };
    const leave = (key, record, why, note) => {
      left[key] = { text: textOf(record), why, note, at };
      count.left++;
    };
    const rank = { reject: 0, approve: 1 };
    const order = entries
      .map((entry, i) => ({ entry, decision: decisions[i] }))
      .sort((x, y) => (rank[x.decision && x.decision.verdict] ?? 2) - (rank[y.decision && y.decision.verdict] ?? 2));
    for (const { entry, decision } of order) {
      await breathe();
      const { key, record } = entry;
      if (!decision) {
        count.skipped++;
        continue;
      }
      if (decision.verdict === 'look') {
        looks.push(key);
        count.looks++;
        continue;
      }
      const { records } = scan(dir());
      const byKey = new Map(records);
      const live = byKey.get(key);
      // Decided or edited meanwhile, here or on another PC: the answer is about a text that is gone.
      if (!live || live.confidence === 'confirmed' || textOf(live) !== textOf(record)) {
        count.skipped++;
        continue;
      }
      const held = decision.verdict === 'approve' ? heldBecause(live) : null;
      if (decision.verdict === 'ask' || held) {
        leave(key, live, held || 'asked', held ? '' : decision.note);
        continue;
      }
      // Exactly the memories approve() and reject() will touch: the entry and the near-duplicates folded into it.
      const group = groupPending(records, vectorOf).find((g) => g.key === key || g.duplicates.includes(key));
      const before = [key, ...[group.key, ...group.duplicates].filter((k) => k !== key)].map((k) => byKey.get(k));
      if (before.length > MAX_BEFORE) {
        count.skipped++;
        continue;
      }
      const approving = decision.verdict === 'approve';
      const logged = [];
      const decided = (ev, r) =>
        logged.push({ record: r, event: { ...decisionEvent(ev, r), by: JUDGED_BY, ...(ev === 'rejected' && decision.reason ? { reason: decision.reason } : {}) } });
      const res = ledger.commit(
        {
          run: runId,
          at,
          kind: 'entry',
          verdict: decision.verdict,
          key,
          project: live.project,
          type: live.type,
          title: live.title,
          note: decision.note,
          ...(decision.reason ? { reason: decision.reason } : {}),
        },
        before,
        () => (approving ? approve(dir(), key, today, decided, { vectorOf, label: JUDGED_NOTE }) : reject(dir(), key, decided, { vectorOf })),
      );
      if (res.reason === 'store') return endBatch(count, left, 'store');
      if (!res.ok) {
        count.skipped++;
        continue;
      }
      report(logged);
      count[approving ? 'approved' : 'rejected']++;
    }
    return endBatch(count, left);
  }

  async function judgeEntries({ runId, project, keys, looks, folder = null }) {
    const { records, vectorOf } = look();
    const byKey = new Map(records);
    const groups = new Map(waitingGroups(records, vectorOf).map((g) => [g.key, g]));
    const gone = supersededKeys(records);
    const root = folderOf(roots, project);
    const entries = keys
      .filter((key) => groups.has(key))
      .map((key) => {
        const { record } = groups.get(key);
        const similar = similarConfirmed(records, record, vectorOf);
        return {
          key,
          record,
          replaces: record.supersedes.map((id) => byKey.get(`${record.project}/${id}`)).filter(Boolean),
          similar: similar ? similar.title : null,
          missing: missingAnchors(record, root),
        };
      });
    const vanished = keys.length - entries.length;
    if (!entries.length) return { ok: true, count: { approved: 0, rejected: 0, left: 0, skipped: vanished, looks: 0 } };
    const known = records
      .filter(([key, r]) => r.confidence === 'confirmed' && !r.archived && !gone.has(key) && (r.project === project || r.project === GLOBAL))
      .map(([, r]) => r.title);
    const canLook = !folder && Boolean(root);
    const prompt = buildEntryPrompt({ project, today: isoDate(now()), lang: lang(), entries, known, notWanted: notWantedTitles(events(), project), canLook, canRead: Boolean(folder) });
    const res = await run({ prompt, cwd: folder });
    if (!res || !res.ok) return { ok: false, reason: `model-${(res && res.reason) || 'failed'}` };
    const parsed = parseEntryAnswer(res.answer, entries.length, { canLook });
    if (!parsed.ok) return parsed;
    const applied = await applyEntries({ runId, entries, decisions: parsed.decisions, vectorOf, looks });
    return { ...applied, count: { ...applied.count, skipped: applied.count.skipped + vanished } };
  }

  /**
   * Why the verdict on a pair is the user's to give, or null. 'both' only marks
   * them as fine together; the others confirm, retire or write a memory.
   */
  function pairHeld(decision, a, b, left) {
    const { verdict } = decision;
    if (verdict === 'both') return null;
    if (a.project === GLOBAL) return 'global';
    const confirms = { a: [a], b: [b], merge: [a, b] }[verdict].filter((r) => r.confidence !== 'confirmed');
    if (confirms.some((r) => heldBecause(r) !== null)) return 'risky';
    if (confirms.some((r) => Object.hasOwn(left, keyOf(r)) && left[keyOf(r)].why === 'undone' && left[keyOf(r)].text === textOf(r))) return 'undone';
    return verdict === 'merge' && mergeRisk(decision, [a, b]) ? 'risky' : null;
  }

  async function judgePairs({ runId, project, ids }) {
    const { records, vectorOf } = look();
    const byKey = new Map(records);
    const wanted = new Set(ids);
    const pairs = findPairs(records, vectorOf)
      .filter((p) => wanted.has(p.id))
      .map((p) => ({ ...p, keyA: p.a, keyB: p.b, a: byKey.get(p.a), b: byKey.get(p.b) }));
    const none = { approved: 0, rejected: 0, pairs: 0, left: 0, skipped: ids.length - pairs.length };
    if (!pairs.length) return { ok: true, count: none };
    const res = await run({ prompt: buildPairPrompt({ project, today: isoDate(now()), lang: lang(), pairs }), cwd: null });
    if (!res || !res.ok) return { ok: false, reason: `model-${(res && res.reason) || 'failed'}` };
    const parsed = parsePairAnswer(res.answer, pairs.length);
    if (!parsed.ok) return parsed;

    const at = now();
    const today = isoDate(at);
    const count = { ...none };
    const left = {};
    const touchedNow = new Set();
    const leftBefore = store.read().left;
    for (const [i, pair] of pairs.entries()) {
      await breathe();
      const decision = parsed.decisions[i];
      const { keyA, keyB } = pair;
      const live = new Map(scan(dir()).records);
      const [a, b] = [live.get(keyA), live.get(keyB)];
      // One memory can be in two pairs: after the first decision the second one is about another state.
      const stale = !a || !b || textOf(a) !== textOf(pair.a) || textOf(b) !== textOf(pair.b) || touchedNow.has(keyA) || touchedNow.has(keyB);
      if (!decision || stale) {
        count.skipped++;
        continue;
      }
      const held = decision.verdict === 'ask' ? 'asked' : pairHeld(decision, a, b, leftBefore);
      if (held) {
        left[pair.id] = { text: pairText(a, b), why: held, note: decision.note, at };
        count.left++;
        continue;
      }
      const logged = [];
      const pairLog = { add: (event) => logged.push({ event, record: null }) };
      const merging = decision.verdict === 'merge';
      const res = ledger.commit(
        {
          run: runId,
          at,
          kind: 'pair',
          verdict: decision.verdict,
          key: keyA,
          project,
          type: a.type,
          title: merging ? decision.title : `${a.title} / ${b.title}`,
          note: decision.note,
        },
        [a, b],
        () => {
          if (!merging) return resolveConflict(dir(), { a: keyA, b: keyB, keep: decision.verdict }, today, { log: pairLog, vectorOf, label: JUDGED_NOTE });
          const merged = mergePair(dir(), { a: keyA, b: keyB, title: decision.title, body: decision.body }, today, { log: pairLog, vectorOf, by: 'Opus' });
          return merged.ok ? { ok: true, made: [merged.key] } : merged;
        },
      );
      if (res.reason === 'store') return endBatch(count, left, 'store');
      if (!res.ok) {
        count.skipped++;
        continue;
      }
      report(logged);
      touchedNow.add(keyA).add(keyB);
      count.pairs++;
    }
    return endBatch(count, left);
  }

  // --- one run ---------------------------------------------------------------------------

  /** The pairs still open, minus the ones left to the user, by project. */
  function openPairs(trigger) {
    const { records, vectorOf } = look();
    const byKey = new Map(records);
    const { left } = store.read();
    const byProject = new Map();
    for (const p of findPairs(records, vectorOf)) {
      if (isLeft(left, p.id, pairText(byKey.get(p.a), byKey.get(p.b)), trigger)) continue;
      const { project } = splitKey(p.a);
      byProject.set(project, [...(byProject.get(project) || []), p.id]);
    }
    return byProject;
  }

  /**
   * A project's memory keys or pair ids in batches: ours first, then the ones
   * from outside content (a pair: either side), never mixed.
   */
  function batches(ids, size) {
    const byKey = new Map(scan(dir()).records);
    const outside = (id) => id.split('|').some((key) => byKey.has(key) && sourceNotes(byKey.get(key).source).outside > 0);
    return [...chunk(ids.filter((id) => !outside(id)), size), ...chunk(ids.filter(outside), size)];
  }

  /** The waiting memories the job may be asked about, by project. */
  function openEntries(trigger) {
    const { records, vectorOf } = look();
    const { left } = store.read();
    const byProject = new Map();
    for (const { key, record } of waitingGroups(records, vectorOf)) {
      if (!isLeft(left, key, textOf(record), trigger)) byProject.set(record.project, [...(byProject.get(record.project) || []), key]);
    }
    return byProject;
  }

  const sizeOf = (byProject) => [...byProject.values()].reduce((n, list) => n + list.length, 0);

  async function runAll({ runId, trigger, entries }) {
    let failures = 0;
    /** One model call. @returns {Promise<boolean>} whether to go on */
    const step = async (size, job) => {
      if (state.stopping) return false;
      let res;
      try {
        res = await job();
      } catch (err) {
        console.error('[memory] judge step failed:', errText(err));
        res = { ok: false, reason: 'failed' };
      }
      if (!res.ok) {
        console.error('[memory] judge step ended without decisions:', res.reason);
        failures++;
        update({ done: state.done + size, skipped: state.skipped + size, error: res.reason });
        return failures < MAX_FAILURES_IN_A_ROW;
      }
      failures = 0;
      const c = res.count;
      update({
        done: state.done + size - (c.looks || 0),
        approved: state.approved + (c.approved || 0),
        rejected: state.rejected + (c.rejected || 0),
        pairs: state.pairs + (c.pairs || 0),
        left: state.left + (c.left || 0),
        skipped: state.skipped + (c.skipped || 0),
        ...(res.stop ? { error: res.stop } : {}),
      });
      // Without a way back nothing more is decided.
      return !res.stop;
    };

    const looks = new Map();
    for (const [project, keys] of entries) {
      looks.set(project, []);
      for (const part of batches(keys, BATCH)) {
        if (!(await step(part.length, () => judgeEntries({ runId, project, keys: part, looks: looks.get(project) })))) return;
      }
    }
    update({ phase: 'look' });
    for (const [project, keys] of looks) {
      for (const part of batches(keys, LOOK_BATCH)) {
        const folder = folderOf(roots, project);
        if (!folder) {
          // The folder went away since the first question: they go on waiting.
          update({ done: state.done + part.length, skipped: state.skipped + part.length });
          continue;
        }
        if (!(await step(part.length, () => judgeEntries({ runId, project, keys: part, looks: [], folder })))) return;
      }
    }
    // Read again: what was just approved may repeat or contradict a memory.
    const pairs = openPairs(trigger);
    update({ phase: 'pairs', total: state.done + sizeOf(pairs) });
    for (const [project, ids] of pairs) {
      for (const part of batches(ids, PAIR_BATCH)) {
        if (!(await step(part.length, () => judgePairs({ runId, project, ids: part })))) return;
      }
    }
  }

  /**
   * @param {{trigger?: 'manual'|'auto'}} [opts]
   * @returns {{ok: true, total: number}|{ok: false, reason: 'busy'|'empty'|'failed'}}
   */
  function start({ trigger = 'manual' } = {}) {
    if (state.running) return { ok: false, reason: 'busy' };
    const how = trigger === 'auto' ? 'auto' : 'manual';
    let entries;
    let total;
    try {
      ledger.settlePending();
      entries = openEntries(how);
      total = sizeOf(entries) + sizeOf(openPairs(how));
    } catch (err) {
      console.error('[memory] judge could not start:', errText(err));
      return { ok: false, reason: 'failed' };
    }
    if (!total) return { ok: false, reason: 'empty' };
    if (!lock.take(LOCK_NAME)) return { ok: false, reason: 'busy' };
    const runId = newId();
    update({ ...IDLE, running: true, trigger: how, phase: 'entries', total, run: runId, startedAt: now() });
    current = runAll({ runId, trigger: how, entries })
      .catch((err) => {
        console.error('[memory] judge failed:', errText(err));
        update({ error: 'failed' });
      })
      .finally(() => {
        current = null;
        lock.release(LOCK_NAME);
        update({ running: false, stopping: false, phase: null, finishedAt: now() });
      });
    return { ok: true, total };
  }

  /** Ends the run after the call in flight; its answer still counts, everything after it goes on waiting. */
  function stop() {
    if (!state.running) return { ok: false, reason: 'not-running' };
    update({ stopping: true });
    return { ok: true };
  }

  // --- undo ------------------------------------------------------------------------------

  function undo(id) {
    const res = ledger.undo(id);
    if (res.ok) notify(onWritten);
    return res;
  }

  function undoRun(runId) {
    const res = ledger.undoRun(runId);
    if (res.ok) notify(onWritten);
    return res;
  }

  /** The store as the window reads it; what a crash left half done is closed first. */
  function journal() {
    if (!state.running && store.read().decisions.some((d) => d.pending)) ledger.settlePending();
    const doc = store.read();
    return { ...doc, decisions: doc.decisions.filter((d) => !d.pending) };
  }

  return {
    start,
    stop,
    status,
    undo,
    undoRun,
    journal,
    /** Whether any model job on the memory holds the shared lock. */
    busy: () => lock.holder() !== null,
    whenIdle: () => current || Promise.resolve(),
  };
}

/**
 * The daily run: every SCHEDULE_EVERY_MS it looks whether the switch is on, the
 * last run is AUTO_EVERY_MS ago and something waits. Off by default.
 * @param {{judge: object, store: object, now?: () => number, everyMs?: number, firstMs?: number}} deps
 * @returns {{start: () => void, stop: () => void, tick: () => {started: boolean, reason?: string}}}
 */
function createJudgeSchedule({ judge, store, now = Date.now, everyMs = SCHEDULE_EVERY_MS, firstMs = SCHEDULE_FIRST_MS }) {
  let first = null;
  let timer = null;

  function tick() {
    try {
      const { auto, lastAuto } = store.read();
      if (!auto) return { started: false, reason: 'off' };
      // A last run in the future is a clock that was wrong: it must not block for years.
      if (lastAuto !== null && lastAuto <= now() && now() - lastAuto < AUTO_EVERY_MS) return { started: false, reason: 'recent' };
      if (judge.busy()) return { started: false, reason: 'busy' };
      const res = judge.start({ trigger: 'auto' });
      if (!res.ok) return { started: false, reason: res.reason };
      store.noteAuto(now());
      return { started: true };
    } catch (err) {
      console.error('[memory] daily judge failed:', errText(err));
      return { started: false, reason: 'failed' };
    }
  }

  return {
    start() {
      if (first || timer) return;
      first = setTimeout(() => {
        first = null;
        tick();
        timer = setInterval(tick, everyMs);
        if (timer.unref) timer.unref();
      }, firstMs);
      if (first.unref) first.unref();
    },
    stop() {
      if (first) clearTimeout(first);
      if (timer) clearInterval(timer);
      first = null;
      timer = null;
    },
    tick,
  };
}

module.exports = { createJudge, createJudgeSchedule, JUDGE_MODEL, JUDGE_TIMEOUT_MS, BATCH, LOOK_BATCH, PAIR_BATCH, AUTO_EVERY_MS };
