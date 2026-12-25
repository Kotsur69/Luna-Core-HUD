// ============================================================================
// LunaCore - God Mode: env files stay out of git
// ----------------------------------------------------------------------------
// A worker worktree gets copies of the main checkout's `.env*` files, and a
// worker may write its own in any folder. LunaCore leaves every `.env*` file
// the main branch does not track out of its own commits and refuses to push a
// branch whose commits add or change one. Templates (.env.example) are
// committed as usual. A worktree shares info/exclude with the user's
// repository, which is why nothing is written there.
// ============================================================================

'use strict';

const fs = require('fs');
const path = require('path');
const { runGit, firstLine, ENV_FILE_RE } = require('./worktrees');

// Committed templates hold no real values.
const TEMPLATE_RE = /\.(example|sample|template|dist)$/i;
// `.env*` in every folder, the top one included.
const ENV_PATHSPEC = ':(glob)**/.env*';

const isEnvFile = (file) => {
  const base = path.posix.basename(file);
  return ENV_FILE_RE.test(base) && !TEMPLATE_RE.test(base);
};

/** Paths from git output separated by NUL (and the newlines `git log -z` adds). */
const pathList = (out) => [...new Set(String(out || '').split(/[\0\n]/).filter(Boolean))];

/** The main checkout of a worktree, read from its `.git` file; null when it is not found. */
function mainRootOf(root) {
  try {
    const m = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(path.join(root, '.git'), 'utf8'));
    // <main>/.git/worktrees/<name>
    const gitDir = m ? path.resolve(root, m[1].trim()) : null;
    const dotGit = gitDir ? path.dirname(path.dirname(gitDir)) : null;
    return dotGit && path.basename(dotGit) === '.git' ? path.dirname(dotGit) : null;
  } catch {
    return null;
  }
}

/**
 * The env files among `files` that the main branch does not track: not in the
 * main checkout's index, nor in the commit the branch started from, nor on
 * origin (its default branch, and the one the main checkout follows, which may
 * be ahead of that checkout). A git failure counts as untracked (leaving a file out is safe, committing is not).
 */
async function privateOnes(root, baseSha, files, execImpl) {
  const env = files.filter(isEnvFile);
  if (!env.length) return [];
  const known = new Set();
  const note = (res) => {
    if (res.ok) for (const f of pathList(res.stdout)) known.add(f);
  };
  const main = mainRootOf(root);
  const inTree = (cwd, ref) => runGit(cwd, ['--literal-pathspecs', 'ls-tree', '-r', '-z', '--name-only', ref, '--', ...env], execImpl);
  if (main) {
    note(await runGit(main, ['--literal-pathspecs', 'ls-files', '-z', '--', ...env], execImpl));
    note(await inTree(main, '@{upstream}'));
  }
  if (baseSha) note(await inTree(root, baseSha));
  note(await inTree(root, 'refs/remotes/origin/HEAD'));
  return env.filter((f) => !known.has(f));
}

/**
 * `git add -A` without the private env files, then whether anything is staged.
 * @param {string} root
 * @param {string|null|undefined} baseSha
 * @returns {Promise<{ok:boolean, staged:boolean, stderr:string}>}
 */
async function stageAllButEnv(root, baseSha, execImpl) {
  const add = await runGit(root, ['add', '-A'], execImpl);
  if (!add.ok) return { ok: false, staged: false, stderr: add.stderr };
  const staged = await runGit(root, ['diff', '--cached', '--name-only', '-z', '--no-renames', '--diff-filter=AM', '--', ENV_PATHSPEC], execImpl);
  if (!staged.ok) return { ok: false, staged: false, stderr: staged.stderr };
  const drop = await privateOnes(root, baseSha, pathList(staged.stdout), execImpl);
  if (!drop.length) return { ok: true, staged: true, stderr: '' };
  // Also drops one the worker had staged itself.
  const reset = await runGit(root, ['--literal-pathspecs', 'reset', '-q', 'HEAD', '--', ...drop], execImpl);
  if (!reset.ok) return { ok: false, staged: false, stderr: reset.stderr };
  console.warn(`[envguard] left out of the commit in ${root}: ${drop.slice(0, 10).join(', ')}`);
  // Exit 0 = nothing staged.
  const diff = await runGit(root, ['diff', '--cached', '--quiet'], execImpl);
  return { ok: true, staged: !diff.ok, stderr: '' };
}

/**
 * The private env files some unpushed commit adds or changes (removing one in
 * a later commit does not take it out of the history).
 * @param {{root:string, baseSha?:string|null}} pkg
 * @returns {Promise<{ok:true, files:string[], noMain:boolean, from:string|null} | {ok:false, detail:string}>}
 *   from: where the clean part of the branch ends, for the advice in envRefusal
 */
async function committedEnvFiles(pkg, execImpl) {
  const range = pkg.baseSha ? ['HEAD', `^${pkg.baseSha}`] : ['HEAD', '--not', '--remotes=origin'];
  // -m: a file added only while resolving a merge; --full-history: side branches
  // that added and removed it are not simplified away.
  const args = ['log', '-m', '--full-history', '-z', '--format=', '--name-only', '--no-renames', '--diff-filter=AM', ...range, '--', ENV_PATHSPEC];
  const res = await runGit(pkg.root, args, execImpl);
  if (!res.ok) return { ok: false, detail: `could not check the commits for env files: ${firstLine(res.stderr)}` };
  const files = await privateOnes(pkg.root, pkg.baseSha, pathList(res.stdout), execImpl);
  // Commits already on origin passed this check before they went there, and
  // must not be rewritten: LunaCore never force-pushes.
  const pushed = files.length && pkg.branch ? await runGit(pkg.root, ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${pkg.branch}`], execImpl) : { ok: false };
  const from = pushed.ok ? `origin/${pkg.branch}` : pkg.baseSha ? String(pkg.baseSha).slice(0, 12) : null;
  return { ok: true, files, noMain: !mainRootOf(pkg.root), from };
}

/** Why the push is refused and how to get past it. */
function envRefusal({ files, noMain, from }, root) {
  return [
    `not pushed: commits on this branch add or change ${files.slice(0, 5).join(', ')}; env files stay out of git.`,
    `In the package's worktree ${root} (not in the main folder) take them out of the history: git reset --soft ${from || '<start commit>'}, git reset -- <file>, commit again. Then Retry.`,
    'If a file is meant to be committed, rename it to end in .example or commit it on the main branch first.',
    noMain ? '(The main checkout was not found: judged by the branch start only.)' : '',
  ].filter(Boolean).join(' ');
}

module.exports = { stageAllButEnv, committedEnvFiles, envRefusal, mainRootOf };
