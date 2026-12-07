// ============================================================================
// LunaCore - which folder an agy conversation runs in, read from its transcript
// ----------------------------------------------------------------------------
// The agy watcher (src/agywatcher.js) matches a tab to its conversation by the
// workspace agy records in conversation_summaries.db. agy does not always
// record one: on macOS, headless God Mode workers started in a git worktree
// leave `workspace_uris` empty (seen with agy on 2026-12-07). Without this
// fallback such a tab never picks its conversation, so God Mode never sees the
// worker's LUNA_DONE and the run hangs.
//
// The transcript itself names the folder: the worker's `pwd` output, the
// absolute paths its tools read and edit, file URLs in its summary. This
// module answers one question - how strongly does the head of a transcript
// name this folder, and where first? 'exact' as a working directory (the
// path ends there), 'inside' through files under it - and never takes
// `/wt/pkg-a-2` or the tail of `/x/wt/pkg-a` for `/wt/pkg-a`. The watcher
// gives a conversation to the waiting tab it names best (src/agywatcher.js).
// ============================================================================

'use strict';

const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');

/** How much of a transcript is searched: a worker names its folder in its first steps. */
const MAX_EVIDENCE_BYTES = 256 * 1024;

/** Characters that continue a path segment: a match followed by one names another folder. */
const SEGMENT_CHAR_RE = /[A-Za-z0-9._~%-]/;
/** Characters that may come before a path inside a longer path. */
const PATH_CHAR_RE = /[A-Za-z0-9._~%:/\\-]/;
/** A JSON \uXXXX escape right before a path (Go writes `>` as \u003e). */
const UNICODE_ESCAPE_BEFORE_RE = /\\u[0-9a-f]{4}$/i;
/** JSON escapes a path may follow or be followed by: `Command output:\n/Users/...\r\n`. */
const JSON_ESCAPE_LETTERS = new Set(['n', 'r', 't', 'b', 'f', 'u', '"']);

// Windows and the default macOS volume ignore case; macOS also stores names
// decomposed (NFD) while a transcript usually holds them composed (NFC).
const CASE_INSENSITIVE = process.platform === 'win32' || process.platform === 'darwin';
const fold = (s) => {
  const nfc = s.normalize('NFC');
  return CASE_INSENSITIVE ? nfc.toLowerCase() : nfc;
};

/**
 * The spellings of each folder a transcript may hold: as written, JSON-escaped
 * (agy's lines are JSON) and as a file URL. Relative and empty folders give none.
 * @param {unknown[]} folders
 * @returns {{text:string, anchored:boolean}[]} anchored: the spelling begins
 *   with its own scheme, so whatever precedes it does not matter
 */
function folderNeedles(folders) {
  const out = [];
  const seen = new Set();
  const add = (text, anchored) => {
    const key = fold(text);
    if (!text || seen.has(key)) return;
    seen.add(key);
    out.push({ text: key, anchored });
  };
  for (const folder of Array.isArray(folders) ? folders : []) {
    if (typeof folder !== 'string' || !folder || !path.isAbsolute(folder)) continue;
    const abs = path.resolve(folder);
    for (const form of new Set([abs, abs.replace(/\\/g, '/')])) {
      add(form, false);
      add(JSON.stringify(form).slice(1, -1), false);
    }
    add(pathToFileURL(abs).href, true);
  }
  return out;
}

/** Whether nothing before `at` makes the match the tail of a longer path. */
function startsAPath(text, at, needle) {
  if (needle.anchored || at === 0) return true;
  const before = text.charAt(at - 1);
  if (!PATH_CHAR_RE.test(before)) return true;
  // The letter of a JSON escape (\n, \t, \u003e) ends the text before it, it does not extend the path.
  if (JSON_ESCAPE_LETTERS.has(before) && text.charAt(at - 2) === '\\') return true;
  return UNICODE_ESCAPE_BEFORE_RE.test(text.slice(Math.max(0, at - 6), at));
}

/**
 * What follows a match: 'exact' when the path ends there (the folder itself,
 * as a `pwd` prints it), 'inside' when a separator goes on into a file or
 * folder under it, null when it goes on into a sibling (`/wt/a-2`) or the
 * text ends there in a truncated head (the path may go on past the cut).
 */
function strengthAfter(text, end, truncated) {
  const after = text.charAt(end);
  if (!after) return truncated ? null : 'exact';
  if (after === '/') return 'inside';
  if (after === '\\') {
    const next = text.charAt(end + 1);
    // A JSON escape (\r, \") ends the path; a doubled backslash is a Windows separator.
    if (next !== '\\' && JSON_ESCAPE_LETTERS.has(next)) return 'exact';
    return 'inside';
  }
  return SEGMENT_CHAR_RE.test(after) ? null : 'exact';
}

/**
 * A transcript head folded once, for any number of firstMention() calls.
 * @param {unknown} text
 * @returns {string}
 */
function foldText(text) {
  return typeof text === 'string' ? fold(text) : '';
}

/**
 * The strongest way a folded transcript names one of `folders` and where it
 * first does so: 'exact' (the folder itself, as a working directory) beats
 * 'inside' (only paths under it). null when it does not name them at all.
 * @param {string} folded the output of foldText()
 * @param {unknown[]} folders absolute folders: a tab's cwd and its real path
 * @param {{truncated?: boolean}} [opts] truncated: `folded` is a cut-off head
 * @returns {{evidence:'exact'|'inside', at:number}|null}
 */
function firstMention(folded, folders, opts = {}) {
  if (typeof folded !== 'string' || !folded) return null;
  const truncated = opts.truncated === true;
  let best = null;
  for (const needle of folderNeedles(folders)) {
    for (let at = folded.indexOf(needle.text); at !== -1; at = folded.indexOf(needle.text, at + 1)) {
      if (!startsAPath(folded, at, needle)) continue;
      const evidence = strengthAfter(folded, at + needle.text.length, truncated);
      if (!evidence) continue;
      const better = !best || (evidence === 'exact' && best.evidence === 'inside') || (evidence === best.evidence && at < best.at);
      if (better) best = { evidence, at };
      // Later matches of this needle are neither earlier nor, once exact, stronger.
      if (evidence === 'exact') break;
    }
  }
  return best;
}

/**
 * How strongly a transcript names one of `folders`: 'exact', 'inside' or null.
 * @param {unknown} text transcript text (JSON lines)
 * @param {unknown[]} folders absolute folders
 * @param {{truncated?: boolean}} [opts]
 * @returns {'exact'|'inside'|null}
 */
function folderEvidence(text, folders, opts = {}) {
  const found = firstMention(foldText(text), folders, opts);
  return found ? found.evidence : null;
}

/**
 * Whether a transcript names one of `folders` at all (itself or a path under it).
 * @param {unknown} text
 * @param {unknown[]} folders
 * @returns {boolean}
 */
function mentionsFolder(text, folders) {
  return folderEvidence(text, folders) !== null;
}

/**
 * Whether mention `a` names its tab better than `b`: as a working directory
 * over files under it, then earlier, then the deeper folder.
 * @param {{evidence:string, at:number, depth:number}} a
 * @param {{evidence:string, at:number, depth:number}} b
 */
function namedBetter(a, b) {
  if (a.evidence !== b.evidence) return a.evidence === 'exact';
  if (a.at !== b.at) return a.at < b.at;
  return a.depth > b.depth;
}

/**
 * The first `cap` bytes of a transcript and the file's size. Throws what the
 * read throws (ENOENT, EACCES): the caller logs it and tries again next tick.
 * @param {string} file
 * @param {number} [cap]
 * @returns {{text:string, size:number}}
 */
function readTranscriptHead(file, cap = MAX_EVIDENCE_BYTES) {
  // Like the watcher's lstat: a transcript swapped for a symlink is not followed (no O_NOFOLLOW on Windows).
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const { size } = fs.fstatSync(fd);
    const buf = Buffer.alloc(Math.min(size, cap));
    const read = fs.readSync(fd, buf, 0, buf.length, 0);
    return { text: buf.toString('utf8', 0, read), size };
  } finally {
    fs.closeSync(fd);
  }
}

module.exports = {
  MAX_EVIDENCE_BYTES, folderNeedles, foldText, firstMention, folderEvidence, mentionsFolder, namedBetter, readTranscriptHead,
};
