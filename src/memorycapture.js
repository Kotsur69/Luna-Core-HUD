// ============================================================================
// LunaCore - memory capture: finished sessions -> candidate memories (main + CLI)
// ----------------------------------------------------------------------------
// docs/untouched_docs/rag-stylememory.md, phase 4 (decision 4, section 7).
// Capture happens OUTSIDE the working session: nothing is added to a tab's
// prompt, and nobody is asked anything when a session ends.
//
// main.js tells this module which transcripts belong to tabs of a project with
// memory switched on (track(), and live() on every tick). A ledger remembers,
// per transcript file, how far it has been read:
//
//   memory-capture.local.json
//   {"files": {"<transcript.jsonl>": {"project", "done": <bytes>, "fails", "at": <ms>}},
//    "last": {"at": <ms>, "saved": <n>, "reason": "..."}}
//
// On every tick, a transcript with new text is processed once its session is
// over (the tab is gone) or has been idle for IDLE_MS (a tab left open for
// days still gets captured, piece by piece). Only the text after `done` is
// read, so a resumed session is not captured twice. The ledger is a file, so a
// session that ended with the app is picked up on the next start.
//
// Processing one piece: digest (src/memorydigest.js) -> prompt -> small model
// -> filter (src/memoryextract.js) -> the candidates are written to the mirror
// as `observed` memories. They wait in the inbox (src/memoryinbox.js). A
// candidate scored under AUTO_REJECT_BELOW (src/memoryextract.js) never gets
// there: it is logged (src/memorylog.js, `dropped`) with its score, and kept
// whole in the local graveyard (src/memorygraveyard.js), where it can be
// restored. With LM Studio serving the model of the local memory vectors, the
// candidates are also compared by meaning, and one that means what a rejected
// memory meant is buried as "similar to rejected: <title>"
// (src/memoryshield.js); without it, the filter is by words only. One scored AUTO_SAVE_FROM or more may land confirmed when Mati
// switched the score switch on (src/memoryautoaccept.js). The same model
// call gives the project's "where we stopped" status: it overwrites the
// project's note (src/memorynote.js) without the inbox; no status, no change.
//
// A full inbox pauses capture for that project: candidates nobody reviews are
// not worth a model call.
//
// Two kinds of transcript are read: Claude Code's (any .jsonl under
// ~/.claude/projects) and Antigravity's (agy, <appData>/brain/<id>/
// .system_generated/logs/transcript[_full].jsonl, src/agytranscript.js). The
// kind picks the digest (src/memorydigest.js); both give the same shape, so
// the extraction after it is the same. The ledger is a file anyone can edit,
// so a path is opened only when it is absolute, free of `..` and of NTFS
// stream names, of the right shape under one of the two roots, a plain file,
// and still under that root once every link and junction on the way is
// resolved - checked when it is tracked, on every tick, and right before the
// read. A check the disk cannot answer (a locked file) skips the file for
// that tick; it never forgets the entry and its offset.
// ============================================================================

'use strict';

const fs = require('fs');
const path = require('path');
const { PROJECTS_DIR: CLAUDE_PROJECTS_DIR } = require('./observerPaths');
const { readDoc, writeAtomic } = require('./projectsync');
const { GLOBAL, projectFromRepoKey } = require('./memoryrecord');
const { scan, writeRecord } = require('./memorystore');
const { memoryPaths } = require('./memorysync');
const { readEnabled } = require('./memoryprojects');
const { digestOf } = require('./memorydigest');
const { agyTranscriptConversation } = require('./agytranscript');
const { AGY_APP_DATA_DIR } = require('./agywatcher');
const { buildPrompt, outsideNote, withNote, LOW_USEFULNESS } = require('./memoryextract');
const { semanticCandidates } = require('./memoryshield');
const { sharedVectorStore } = require('./memoryembed');
const { pendingCount } = require('./memoryinbox');
// Rejected titles of this PC and of the others (their _signals units).
const { notWantedTitles } = require('./memorysignals');
const { statusFrom, saveNote } = require('./memorynote');
const { createLanding, autoEvent, heldEvent } = require('./memoryautoaccept');
const { scrub } = require('./hostscrub');
const { bury, graveyardPath } = require('./memorygraveyard');

const LEDGER_FILE = 'memory-capture.local.json';
const TICK_MS = 5 * 60 * 1000;
const FIRST_TICK_MS = 90 * 1000;
/** A live tab's transcript is captured after this long without a new line. */
const IDLE_MS = 20 * 60 * 1000;
/** A closed tab's CLI may still be flushing its last lines. */
const SETTLE_MS = 60 * 1000;
/** A fully read transcript is forgotten after this long. */
const KEEP_MS = 30 * 24 * 60 * 60 * 1000;
/** Model calls per tick: a backlog after a long day drains over a few ticks. */
const MAX_PER_TICK = 3;
/** A piece the model failed on this often is skipped. */
const MAX_FAILS = 3;
/** Entries waiting per project before capture pauses for it. */
const MAX_PENDING = 40;
/** Of a longer piece only the end is read. */
const MAX_READ_BYTES = 4 * 1024 * 1024;
/** A piece with less than this to say is not worth a model call. */
const MIN_DIGEST_CHARS = 600;
const MAX_TRACKED = 500;
const NEWLINE = 0x0a;

const isObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const errText = (err) => (err && (err.code || err.message)) || 'error';
const isoDate = (ms) => new Date(ms).toISOString().slice(0, 10);
/** Paths compare without case where the file system ignores it. */
const samePath = (a, b) => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);

/** Whether `file` lies strictly under `root` (both absolute). */
function isUnder(file, root) {
  const rel = path.relative(root, file);
  return Boolean(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/**
 * Whether `file`, as it is on disk, is a plain file at the same place under
 * the real `root`: a symlinked file, or a link or junction on the way that
 * leads out of the root, is refused. A file not written yet passes: it is
 * checked again once it exists, before it is read.
 * @throws when the disk cannot tell right now (a locked file, a file deleted
 *   mid-check): the caller looks again later instead of deciding
 */
function staysUnder(file, root) {
  let st;
  try {
    st = fs.lstatSync(file);
  } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return true;
    throw err;
  }
  if (!st.isFile()) return false;
  const real = fs.realpathSync.native(file);
  const realRoot = fs.realpathSync.native(root);
  if (!isUnder(real, realRoot)) return false;
  const realRel = path.relative(realRoot, real);
  // Compare relative paths against both the lexical root and realRoot so macOS
  // /var -> /private/var (and /tmp -> /private/tmp) prefix differences pass
  // while intermediate symlinks INSIDE the root are still refused.
  return samePath(realRel, path.relative(root, file)) || samePath(realRel, path.relative(realRoot, file));
}

/** A `..` segment, with either separator: refused, never resolved away. */
const hasParentSegment = (file) => file.split(/[\\/]/).includes('..');
/** A colon past the drive letter: an NTFS alternate data stream (a.jsonl:x). */
const hasStreamName = (file, platform = process.platform) => platform === 'win32' && file.indexOf(':', 2) !== -1;

/** Canonical realpath of `root` if it exists on disk, else null (macOS /var -> /private/var). */
function realRootOf(root) {
  try {
    return fs.realpathSync.native(root);
  } catch {
    return null;
  }
}

/**
 * The kind of transcript capture may open at `file`, or null. Separators are
 * normalized (a ledger written with `/` keeps working); `..` is refused.
 * @param {unknown} file
 * @param {{claude: string, agy: string}} roots resolved roots of both kinds
 * @returns {'claude'|'agy'|null}
 * @throws when the disk cannot tell right now (see staysUnder)
 */
function transcriptKind(file, roots) {
  if (typeof file !== 'string' || file.includes('\0') || !path.isAbsolute(file)) return null;
  if (hasParentSegment(file) || hasStreamName(file)) return null;
  const normal = path.normalize(file);
  const agyReal = realRootOf(roots.agy);
  if (agyTranscriptConversation(normal, roots.agy) || (agyReal && agyReal !== roots.agy && agyTranscriptConversation(normal, agyReal))) {
    return staysUnder(normal, roots.agy) ? 'agy' : null;
  }
  const claudeReal = realRootOf(roots.claude);
  if (normal.endsWith('.jsonl') && (isUnder(normal, roots.claude) || (claudeReal && claudeReal !== roots.claude && isUnder(normal, claudeReal)))) {
    return staysUnder(normal, roots.claude) ? 'claude' : null;
  }
  return null;
}

/**
 * The transcript capture reads for one tab: an agy tab's pinned conversation
 * (never a subagent's), else the Claude watcher's file, else the file a
 * Claude session id names. Null while the tab has none yet.
 * @param {{agyWatcher?: {pinned?: {full: string}|null}|null, watcher?: {sessionUuid?: string,
 *   pinned?: string|null, currentFile?: string|null}|null, transcriptId?: string|null, cwd?: string}} session
 * @param {(cwd: string, id: string) => string} claudeFileOf the Claude transcript of a session id
 * @returns {string|null}
 */
function sessionTranscriptOf(session, claudeFileOf) {
  if (!session) return null;
  const agy = session.agyWatcher;
  if (agy) return (agy.pinned && agy.pinned.full) || null;
  const watcher = session.watcher;
  const pinned = watcher && (watcher.pinned || watcher.currentFile);
  if (pinned) return pinned;
  const id = (watcher && watcher.sessionUuid) || session.transcriptId;
  return id && session.cwd ? claudeFileOf(session.cwd, id) : null;
}

/**
 * The log lines of the candidates dropped for a low usefulness score, so the
 * floor can be checked against what it threw away.
 * @param {{title: string, reason: string, type?: string, usefulness?: number}[]} rejected
 * @param {string} project
 */
const droppedEvents = (rejected, project) =>
  rejected
    .filter((r) => r.reason === LOW_USEFULNESS)
    .map((r) => ({ ev: 'dropped', project, reason: r.reason, type: r.type, title: r.title, usefulness: r.usefulness }));

/** What the filter dropped, counted by reason: {duplicate: 2, secret: 1}. */
function countReasons(rejected) {
  const counts = {};
  for (const { reason } of rejected) counts[reason] = (counts[reason] || 0) + 1;
  return counts;
}

/** The ledger, rebuilt field by field; a missing or broken file is an empty one. */
function readLedger(file) {
  let doc = null;
  try {
    doc = readDoc(file);
  } catch (err) {
    console.error('[memory] capture ledger unreadable, starting empty:', errText(err));
  }
  const files = {};
  for (const [name, e] of Object.entries(isObject(doc) && isObject(doc.files) ? doc.files : {}).slice(0, MAX_TRACKED)) {
    const project = isObject(e) ? projectFromRepoKey(e.project) : null;
    if (!project || !path.isAbsolute(name)) continue;
    files[name] = {
      project,
      done: Number.isSafeInteger(e.done) && e.done > 0 ? e.done : 0,
      fails: Number.isSafeInteger(e.fails) && e.fails > 0 ? e.fails : 0,
      at: Number.isFinite(e.at) ? e.at : 0,
    };
  }
  const last = isObject(doc) && isObject(doc.last) && Number.isFinite(doc.last.at) ? doc.last : null;
  return {
    files,
    last: last ? { at: last.at, saved: Number.isSafeInteger(last.saved) ? last.saved : 0, reason: String(last.reason || '').slice(0, 60) } : null,
  };
}

/**
 * The complete lines of `file` between `from` and its end.
 * @returns {{text: string, end: number}} end = the offset after the last complete line read
 */
function readPiece(file, from, size) {
  const start = Math.max(from, size - MAX_READ_BYTES);
  const buf = Buffer.alloc(size - start);
  const fd = fs.openSync(file, 'r');
  let read;
  try {
    read = fs.readSync(fd, buf, 0, buf.length, start);
  } finally {
    fs.closeSync(fd);
  }
  const data = buf.subarray(0, read);
  const lastBreak = data.lastIndexOf(NEWLINE);
  if (lastBreak < 0) return { text: '', end: from };
  // A piece that starts mid-file starts mid-line: drop that first fragment.
  const first = start > from ? data.indexOf(NEWLINE) + 1 : 0;
  return { text: data.subarray(first, lastBreak + 1).toString('utf8'), end: start + lastBreak + 1 };
}

/**
 * Runs the extractor over one piece of a transcript.
 * @param {{text: string, project: string, dir: string, source: string, today: string, notWanted?: string[],
 *   run: (job: {prompt: string}) => Promise<{ok: boolean, answer?: object, reason?: string}>}} opts
 *   notWanted = titles the user rejected lately: the model is told not to propose their kind again;
 *   kind = 'claude' or 'agy': which digest reads the text;
 *   vectors = the vector store (src/memoryembed.js) for dedup by meaning and the shield, null = by words
 * @returns {Promise<{ok: true, records: object[], rejected: object[], reason: string, outside: number, status: string|null}|{ok: false, reason: string}>}
 *   records are NOT written here; outside = the digest's count of calls that read outside
 *   content, also noted in each record's `source`; status = the "where we stopped" text
 *   the model gave (src/memorynote.js), null when it gave nothing meaningful
 */
async function extractPiece({ text, project, dir, source, today, run, notWanted = [], kind = 'claude', vectors = null }) {
  const digest = digestOf(text, kind);
  if (!digest.userTurns || digest.text.length < MIN_DIGEST_CHARS) {
    return { ok: true, records: [], rejected: [], reason: 'too-short', outside: digest.outside, status: null };
  }
  const existing = scan(dir)
    .records.map(([, r]) => r)
    .filter((r) => r.project === project || r.project === GLOBAL);
  // The digest leaves this machine a second time here: mask what looks like a secret.
  const res = await run({ prompt: buildPrompt({ digest: scrub(digest.text), project, today, existing, notWanted }) });
  if (!res || !res.ok) return { ok: false, reason: `model-${(res && res.reason) || 'failed'}` };
  // The outside note comes before the ', suggested global' one candidatesFrom may add (memoryextract.js).
  const noted = withNote(source, outsideNote(digest.outside));
  const { records, rejected } = await semanticCandidates(res.answer, { project, today, source: noted, existing }, vectors);
  // The note reaches every new session's card without review, so a piece that
  // read outside content (a fetched page could dictate it) gives no status at all.
  const status = digest.outside ? null : statusFrom(res.answer);
  return { ok: true, records, rejected, reason: records.length ? 'saved' : 'nothing', outside: digest.outside, status };
}

/**
 * @param {{configDir: string, machine: string, transcriptsDir?: string, agyDir?: string,
 *   run: (job: {prompt: string}) => Promise<object>,
 *   live?: () => {file: string|null, project: string|null}[],
 *   now?: () => number, onSaved?: (count: number) => void,
 *   log?: {add: (event: object) => boolean, read: () => object[]}|null}} opts
 *   run = the small-model call (missionrunner.runJob with the app's env);
 *   live = the transcripts of the tabs open right now;
 *   transcriptsDir / agyDir = the only folders a transcript is read from (Claude Code's, agy's)
 *   log = the memory log (src/memorylog.js): what was proposed goes in, the rejected titles come out;
 *   vectors = the vector store getter (src/memoryembed.js), null result = by words, no shield
 */
function createCapture({
  configDir,
  machine,
  run,
  live = () => [],
  now = Date.now,
  onSaved = () => {},
  transcriptsDir = CLAUDE_PROJECTS_DIR,
  agyDir = AGY_APP_DATA_DIR,
  log = null,
  vectors = sharedVectorStore,
}) {
  const paths = memoryPaths(configDir);
  const ledgerFile = path.join(configDir, LEDGER_FILE);
  const graveyardFile = graveyardPath(configDir);
  const roots = { claude: path.resolve(transcriptsDir), agy: path.resolve(agyDir) };
  let busy = false;
  let timer = null;
  let interval = null;
  /** Entries track() got while a tick was running. */
  let tracked = [];

  const save =(ledger) => writeAtomic(ledgerFile, `${JSON.stringify(ledger)}\n`);
  /** Only a transcript under Claude Code's or agy's own folder is ever opened: the ledger is a file anyone can edit. */
  /** transcriptKind, or undefined when the disk cannot tell right now: the file is looked at again next tick. */
  const kindOf = (file) => {
    try {
      return transcriptKind(file, roots);
    } catch (err) {
      console.error('[memory] capture cannot check a transcript path now:', errText(err));
      return undefined;
    }
  };
  /** The session a transcript belongs to: Claude's file name, agy's conversation folder. */
  const sessionOf = (file, kind) => {
    if (kind !== 'agy') return path.basename(file, '.jsonl');
    const normal = path.normalize(file);
    return agyTranscriptConversation(normal, roots.agy) || agyTranscriptConversation(normal, realRootOf(roots.agy) || roots.agy);
  };

  function note(ledger, { file, project }) {
    if (!kindOf(file) || !projectFromRepoKey(project)) return false;
    const known = ledger.files[file];
    if (known && known.project === project) return false;
    if (!known && Object.keys(ledger.files).length >= MAX_TRACKED) return false;
    ledger.files[file] = known ? { ...known, project } : { project, done: 0, fails: 0, at: now() };
    return true;
  }

  /** Remembers a transcript, e.g. when its tab closes. Never throws. */
  function track(entry) {
    try {
      // A tick in flight holds its own copy of the ledger and saves it after
      // each model call: it merges `tracked` first, so this entry is not lost.
      if (busy && entry) tracked.push(entry);
      const ledger = readLedger(ledgerFile);
      if (note(ledger, entry || {})) save(ledger);
    } catch (err) {
      console.error('[memory] capture could not track a session:', errText(err));
    }
  }

  /**
   * One transcript: reads its new part and saves what the extractor keeps.
   * @param {{size: number, mtimeMs: number}} stat the transcript's fs.Stats
   * @param {'claude'|'agy'} kind
   * @returns {Promise<{entry: object, reason: string, saved: number, called: boolean, noted: boolean}|null>}
   *   null = nothing to do now (a full inbox, no complete new line): the entry stays as it is;
   *   called = whether the model was asked
   */
  async function processFile(file, entry, { size, mtimeMs }, kind) {
    if (pendingCount(paths.dir, entry.project) >= MAX_PENDING) return null;
    // Checked again right before the open, with no await in between: earlier
    // model calls of this tick gave a link time to appear since the first check.
    if (kindOf(file) !== kind) return null;
    const piece = readPiece(file, entry.done, size);
    if (piece.end <= entry.done) return null;
    const session = sessionOf(file, kind);
    const source = `captured from session ${session.slice(0, 8)} on ${machine}`;
    let called = false;
    const counted = (job) => {
      called = true;
      return run(job);
    };
    const notWanted = notWantedTitles(log ? log.read() : [], entry.project);
    const res = await extractPiece({ text: piece.text, project: entry.project, dir: paths.dir, source, today: isoDate(now()), run: counted, notWanted, kind, vectors: vectors() });
    if (!res.ok) {
      const fails = entry.fails + 1;
      // Giving up on a piece moves past it: one bad transcript must not be retried forever.
      const next = fails >= MAX_FAILS ? { ...entry, done: piece.end, fails: 0, at: now() } : { ...entry, fails };
      return { entry: next, reason: res.reason, saved: 0, called };
    }
    let saved = 0;
    // Opt-in per type or for a 90+ score: a candidate may land confirmed (src/memoryautoaccept.js).
    const land = createLanding({ file: paths.autoAccept, dir: paths.dir, log, now: now() });
    for (const candidate of res.records) {
      try {
        const { record, auto, held } = land(candidate);
        writeRecord(paths.dir, record);
        saved++;
        if (log) log.add({ ev: 'proposed', key: `${record.project}/${record.id}`, type: record.type, usefulness: record.usefulness });
        if (log && auto) log.add(autoEvent(record));
        if (log && held) log.add(heldEvent(record, held));
      } catch (err) {
        // One candidate that cannot be written must not make the piece be paid for again.
        console.error('[memory] candidate not written:', errText(err));
      }
    }
    // The "where we stopped" note: overwritten only when the model gave a status,
    // and never by a session that wrote its transcript before the note's own.
    const note = { project: entry.project, text: res.status, date: isoDate(now()), session, at: Math.floor(mtimeMs) };
    const noted = res.status ? saveNote(paths.dir, note) : false;
    const reason = saved ? 'saved' : res.reason === 'saved' ? 'write-failed' : res.reason;
    if (log) for (const event of droppedEvents(res.rejected, entry.project)) log.add(event);
    // The whole record of a low-usefulness, duplicate or shielded drop, scrubbed: restorable from the memory window.
    bury(graveyardFile, res.rejected, now());
    // Only a piece the model read is a capture worth counting.
    if (log && called) log.add({ ev: 'capture', project: entry.project, reason, kept: saved, dropped: countReasons(res.rejected) });
    return { entry: { ...entry, done: piece.end, fails: 0, at: now() }, reason, saved, called, noted };
  }

  /**
   * Looks at every tracked transcript once.
   * @returns {Promise<{processed: number, saved: number}>}
   */
  async function tick() {
    if (busy) return { processed: 0, saved: 0 };
    busy = true;
    let processed = 0;
    let calls = 0;
    let saved = 0;
    let noted = 0;
    try {
      const ledger = readLedger(ledgerFile);
      /** Writes the tick's copy, with what track() learned meanwhile. */
      const saveMerged = () => {
        for (const entry of tracked) note(ledger, entry);
        tracked = [];
        save(ledger);
      };
      const open = live().filter((l) => l && l.file);
      const liveFiles = new Set(open.map((l) => l.file));
      let dirty = false;
      for (const l of open) dirty = note(ledger, l) || dirty;
      const enabled = readEnabled(paths.projects);

      for (const [file, entry] of Object.entries(ledger.files)) {
        let stat = null;
        try {
          stat = fs.statSync(file);
        } catch (err) {
          if (!err || err.code !== 'ENOENT') continue; // a locked file is looked at again next tick
        }
        const isLive = liveFiles.has(file);
        const kind = stat ? kindOf(file) : null;
        if (kind === undefined) continue;
        const forget = !kind || !stat || !enabled.includes(entry.project) || (stat.size <= entry.done && !isLive && now() - entry.at > KEEP_MS);
        if (forget) {
          delete ledger.files[file];
          dirty = true;
          continue;
        }
        const quiet = now() - stat.mtimeMs;
        // Only model calls count against the budget: a skip must not starve the transcripts after it.
        if (stat.size <= entry.done || quiet < (isLive ? IDLE_MS : SETTLE_MS) || calls >= MAX_PER_TICK) continue;

        const res = await processFile(file, entry, stat, kind);
        if (!res) continue;
        processed++;
        if (res.called) calls++;
        saved += res.saved;
        if (res.noted) noted++;
        ledger.files[file] = res.entry;
        ledger.last = { at: now(), saved: res.saved, reason: res.reason };
        // Saved after every model call: a crash must not make the next start pay for it again.
        saveMerged();
        dirty = false;
      }
      if (dirty || tracked.length) saveMerged();
    } catch (err) {
      console.error('[memory] capture failed:', errText(err));
    } finally {
      busy = false;
      tracked = [];
    }
    // A new note alone is a change worth a sync too.
    if (saved || noted) onSaved(saved);
    return { processed, saved };
  }

  return {
    track,
    tick,
    start() {
      timer = setTimeout(tick, FIRST_TICK_MS);
      interval = setInterval(tick, TICK_MS);
      interval.unref();
    },
    stop() {
      clearTimeout(timer);
      clearInterval(interval);
    },
    /** @returns {{tracked: number, last: {at: number, saved: number, reason: string}|null}} */
    status() {
      const ledger = readLedger(ledgerFile);
      return { tracked: Object.keys(ledger.files).length, last: ledger.last };
    },
  };
}

module.exports = { createCapture, extractPiece, transcriptKind, sessionTranscriptOf, readPiece, readLedger, droppedEvents, LEDGER_FILE, IDLE_MS, SETTLE_MS, MAX_FAILS, MAX_PENDING, MIN_DIGEST_CHARS };
