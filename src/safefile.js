// ============================================================================
// LunaCore - safe writes for the small JSON config files (main)
// ----------------------------------------------------------------------------
// The loaders show an empty / default state for a broken file, so a plain save
// would replace data that could still be recovered by hand. saveJson() keeps
// the broken copy beside the file (<name>.broken-<timestamp>) first, and
// writes through a temp file + rename so a crash never truncates anything.
// Both extra names still match the config/*.local.* gitignore rule.
// ============================================================================

'use strict';

const fs = require('fs');
const path = require('path');

// A scanner or a sync tool can hold the target for a moment on Windows.
const LOCKED = new Set(['EPERM', 'EBUSY', 'EACCES']);
const LOCK_DELAYS_MS = [20, 50, 100, 200];

/** Synchronous pause: every writer here is synchronous. */
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** Runs a synchronous file call again, briefly, while the file is locked. */
function whileLocked(call) {
  for (let attempt = 0; ; attempt++) {
    try {
      return call();
    } catch (err) {
      if (attempt >= LOCK_DELAYS_MS.length || !LOCKED.has(err && err.code)) throw err;
      sleep(LOCK_DELAYS_MS[attempt]);
    }
  }
}

/** fs.renameSync with a short bounded retry while the target is locked. */
const renameWithRetry = (from, to) => whileLocked(() => fs.renameSync(from, to));
/** The text of a file, with the same retry: a scanner's lock lasts a moment. */
const readTextWithRetry = (file) => whileLocked(() => fs.readFileSync(file, 'utf8'));

/** Temp file + rename. Throws when it cannot write; the target is left alone. */
function writeAtomic(file, text) {
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, text, 'utf8');
    renameWithRetry(tmp, file);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}

/**
 * For a read-modify-write: the parsed file, or null when it is missing or does
 * not parse (saveJson keeps that copy). Throws on anything else: a locked file
 * is not an empty one.
 */
function readForWrite(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    if (err instanceof SyntaxError || (err && err.code === 'ENOENT')) return null;
    throw err;
  }
}

/** Whether `text` is a JSON object, which every file saved here is. */
function isJsonObject(text) {
  try {
    const data = JSON.parse(text);
    return Boolean(data) && typeof data === 'object' && !Array.isArray(data);
  } catch {
    return false;
  }
}

/**
 * Replaces `file` with `data`. A file that exists but is not a JSON object is
 * copied aside first. Throws, writing nothing, when the file cannot be read
 * (a lock is not a broken file) or the copy fails.
 */
function saveJson(file, data, now = Date.now()) {
  let text = null;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (!err || err.code !== 'ENOENT') throw err;
  }
  if (text !== null && !isJsonObject(text)) {
    const copy = `${file}.broken-${now}`;
    fs.copyFileSync(file, copy);
    console.error(`[safefile] broken file kept as ${copy}`);
  }
  writeAtomic(file, `${JSON.stringify(data, null, 2)}\n`);
}

/**
 * The timestamps of the broken copies saveJson() kept of `file`. The config
 * sync looks for one it has not seen, whatever the clock said when it was made.
 */
function brokenCopies(file) {
  const prefix = `${path.basename(file)}.broken-`;
  let names;
  try {
    names = fs.readdirSync(path.dirname(file));
  } catch (err) {
    if (err && err.code === 'ENOENT') return [];
    throw err;
  }
  return names.filter((n) => n.startsWith(prefix)).map((n) => Number(n.slice(prefix.length)) || 0);
}

module.exports = { saveJson, writeAtomic, renameWithRetry, readTextWithRetry, readForWrite, brokenCopies };
