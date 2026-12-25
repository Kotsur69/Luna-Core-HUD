// ============================================================================
// LunaCore - Luna's Work: put away what the run left uncommitted
// ----------------------------------------------------------------------------
// Before a rollback reaches the project checkout, files that became dirty
// DURING the run are moved into a named `git stash` (recoverable, never reset
// or clean). Paths already dirty when the run started are Mati's and stay, as
// does design/ (the checkout sync carries its appends over itself).
// ============================================================================

'use strict';

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { gitTimeoutFor } = require('./gitTimeouts');

const GIT_TIMEOUT_MS = 60 * 1000;
// More dirty paths than this and "new since the start" cannot be told reliably.
const MAX_DIRTY_PATHS = 2000;
// Paths passed on one command line stay far below Windows' ~32k limit.
const MAX_ARG_CHARS = 20000;
const DESIGN_DIR_RE = /^design\//i;

function git(cwd, args) {
  return new Promise((resolve) => {
    const opts = { cwd, timeout: gitTimeoutFor(args, GIT_TIMEOUT_MS), windowsHide: true, maxBuffer: 4 * 1024 * 1024 };
    execFile('git', args, opts, (err, stdout, stderr) =>
      // Not trimmed: a porcelain entry may start with a space.
      resolve({ ok: !err, out: String(stdout || ''), err: String(stderr || '').trim().split('\n')[0] }));
  });
}

/**
 * Every modified, staged, deleted or untracked (not ignored) path.
 * @returns {Promise<string[]|null>} null when git failed or there are too many
 */
async function dirtyPaths(repoPath) {
  const res = await git(repoPath, ['status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all']);
  if (!res.ok) return null;
  const paths = res.out.split('\0').filter((e) => e.length > 3).map((e) => e.slice(3));
  return paths.length > MAX_DIRTY_PATHS ? null : paths;
}

/** The dirty paths that were clean at the run's start, design/ left out. */
async function newDirt(repoPath, baseline) {
  const now = await dirtyPaths(repoPath);
  if (!now || !Array.isArray(baseline)) return [];
  const before = new Set(baseline);
  return now.filter((p) => !before.has(p) && !DESIGN_DIR_RE.test(p));
}

/**
 * Whether the user is in the middle of a merge, cherry-pick or revert here:
 * unstaging would drop the conflict entries, and a later commit would record
 * the merge without the other side. Unreadable counts as yes.
 */
async function midMerge(repoPath) {
  const unmerged = await git(repoPath, ['ls-files', '-u']);
  if (!unmerged.ok || unmerged.out) return true;
  for (const ref of ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD']) {
    if ((await git(repoPath, ['rev-parse', '--verify', '--quiet', ref])).ok) return true;
  }
  return false;
}

/**
 * `git stash push --include-untracked` of the run's dirt. A staged delete or
 * rename or a nested repository ("sub/") would fail the whole stash and leave a
 * stray entry: folders are dropped and the chosen paths are unstaged first (the
 * index of no other path is touched), then the list is read again.
 * @param {string[]} paths newDirt() of the same baseline
 * @returns {Promise<{ok:true, paths:string[]} | {ok:false, err:string}>}
 */
async function stashPaths(repoPath, paths, message, baseline) {
  const files = (list) => list.filter((p) => !p.endsWith('/'));
  const tooMany = (list) => list.reduce((n, p) => n + p.length + 1, 0) > MAX_ARG_CHARS;
  if (await midMerge(repoPath)) return { ok: false, err: 'a merge is in progress in the project folder' };
  let chosen = files(paths);
  if (tooMany(chosen)) return { ok: false, err: `too many files to put away (${chosen.length})` };
  const staged = await git(repoPath, ['diff', '--cached', '--name-only', '-z', '--no-renames']);
  if (!staged.ok) return { ok: false, err: staged.err || 'git diff failed' };
  const added = await git(repoPath, ['diff', '--cached', '--name-only', '-z', '--no-renames', '--diff-filter=A']);
  if (!added.ok) return { ok: false, err: added.err || 'git diff failed' };
  // Staged as new, then gone from the disk: the index holds the only copy.
  const onlyInIndex = new Set(added.out.split('\0').filter((p) => p && !fs.existsSync(path.join(repoPath, p))));
  chosen = chosen.filter((p) => !onlyInIndex.has(p));
  const wanted = new Set(chosen);
  const unstage = staged.out.split('\0').filter((p) => wanted.has(p));
  if (unstage.length) {
    const reset = await git(repoPath, ['--literal-pathspecs', 'reset', '-q', '--', ...unstage]);
    if (!reset.ok) return { ok: false, err: reset.err || 'git reset failed' };
    chosen = files(await newDirt(repoPath, baseline)).filter((p) => !onlyInIndex.has(p));
    if (tooMany(chosen)) return { ok: false, err: `too many files to put away (${chosen.length})` };
  }
  if (!chosen.length) return { ok: true, paths: [] };
  const res = await git(repoPath, ['--literal-pathspecs', 'stash', 'push', '--include-untracked', '-m', message, '--', ...chosen]);
  if (res.ok) return { ok: true, paths: chosen };
  return { ok: false, err: `${res.err || 'git stash failed'} - a stash entry may exist (git stash list)` };
}

module.exports = { dirtyPaths, newDirt, stashPaths, MAX_DIRTY_PATHS };
