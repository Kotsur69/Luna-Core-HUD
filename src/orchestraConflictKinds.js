// ============================================================================
// LunaCore - God Mode: conflicts a resolver cannot settle
// ----------------------------------------------------------------------------
// A binary or modify/delete conflict (or a merge driver that gave up) leaves no `<<<<<<<` markers: the tree
// holds one side, so "no markers left" would stage it and the package branch
// with the other version would later be deleted. The integrator asks here
// first and aborts such a merge instead.
// ============================================================================

'use strict';

const { runGit } = require('./worktrees');

// `git ls-files -u -z` entry: "<mode> <sha> <stage>\t<path>".
const ENTRY_RE = /^(\d{6}) ([0-9a-f]+) ([123])\t([\s\S]+)$/;
const OURS = '2';
const THEIRS = '3';
// Symlinks and submodules: git cannot write markers into them either.
const UNMERGEABLE_MODES = new Set(['120000', '160000']);
// `.gitattributes` values of `merge` that forbid a text merge (`-merge`, `binary`).
const BINARY_MERGE_ATTRS = new Set(['unset', 'binary']);
// Values that mean git's own text merge; any other one names a custom driver.
const TEXT_MERGE_ATTRS = new Set(['unspecified', 'set', 'text', 'union']);

/** path -> Map(stage -> {mode, sha}) of the unmerged index entries. */
function unmergedStages(stdout) {
  const byPath = new Map();
  for (const record of String(stdout || '').split('\0')) {
    const m = ENTRY_RE.exec(record);
    if (!m) continue;
    const [, mode, sha, stage, file] = m;
    const stages = byPath.get(file) || new Map();
    stages.set(stage, { mode, sha });
    byPath.set(file, stages);
  }
  return byPath;
}

/** path -> its `merge` attribute, or null when git failed. */
async function mergeAttributes(root, files, execImpl) {
  const res = await runGit(root, ['check-attr', '-z', 'merge', '--', ...files], execImpl);
  if (!res.ok) return null;
  const parts = String(res.stdout || '').split('\0');
  const out = new Map();
  for (let i = 0; i + 2 < parts.length; i += 3) out.set(parts[i], parts[i + 2]);
  return out;
}

/** Why `file` cannot be resolved by editing it, or null for a text conflict. */
async function problemOf(root, file, stages, attr, execImpl) {
  const ours = stages.get(OURS);
  const theirs = stages.get(THEIRS);
  // Only one side left (DU, UD, AU, UA, DD).
  if (!ours || !theirs) return 'deleted or renamed on one side';
  if (UNMERGEABLE_MODES.has(ours.mode) || UNMERGEABLE_MODES.has(theirs.mode)) return 'symlink or submodule conflict';
  if (BINARY_MERGE_ATTRS.has(attr)) return 'binary conflict';
  const stat = await runGit(root, ['diff', '--numstat', ours.sha, theirs.sha], execImpl);
  if (!stat.ok) return 'could not be inspected';
  if (stat.stdout.startsWith('-\t-\t')) return 'binary conflict';
  if (!attr || TEXT_MERGE_ATTRS.has(attr)) return null;
  // A custom driver (UnityYAMLMerge) that failed may leave our side with no markers.
  const marked = await runGit(root, ['--literal-pathspecs', 'grep', '-q', '-E', '^<<<<<<< ', '--', file], execImpl);
  return marked.ok ? null : 'its merge driver left no conflict markers';
}

/**
 * The unmerged paths of the current merge that no resolver may settle.
 * @param {string} root the worktree with the merge in progress
 * @param {string[]} skip paths already handled (ignored ones)
 * @param {Function} [execImpl]
 * @returns {Promise<Array<{file:string, why:string}>|null>} null when git failed
 */
async function unresolvableConflicts(root, skip, execImpl) {
  const listed = await runGit(root, ['ls-files', '-u', '-z'], execImpl);
  if (!listed.ok) return null;
  const skipped = new Set(skip);
  const entries = [...unmergedStages(listed.stdout)].filter(([file]) => !skipped.has(file));
  if (!entries.length) return [];
  const attrs = await mergeAttributes(root, entries.map(([file]) => file), execImpl);
  if (!attrs) return null;
  const out = [];
  for (const [file, stages] of entries) {
    const why = await problemOf(root, file, stages, attrs.get(file), execImpl);
    if (why) out.push({ file, why });
  }
  return out;
}

module.exports = { unresolvableConflicts, unmergedStages };
