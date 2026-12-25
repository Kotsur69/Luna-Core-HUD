// ============================================================================
// An env file LunaCore copied into a worker worktree is never committed by
// LunaCore nor pushed from a worker's own commit. Real git, temp repositories.
// ============================================================================

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const { addWorktree } = require('../src/worktrees');
const { finishPackage } = require('../src/orchestraFinish');
const { commitFix } = require('../src/orchestraMergeFixup');

const git = (cwd, ...args) =>
  execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trim();

/** A repo with an origin, `.env.example` tracked, and two untracked env files: one ignored. */
function makeRepo(t, gitignore = '.env.local\n') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'luna-env-'));
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const origin = path.join(dir, 'origin.git');
  const repo = path.join(dir, 'repo');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
  execFileSync('git', ['clone', '-q', origin, repo], { stdio: 'pipe' });
  for (const [k, v] of [['user.name', 't'], ['user.email', 't@example.invalid'], ['core.autocrlf', 'false']]) git(repo, 'config', k, v);
  git(repo, 'checkout', '-q', '-b', 'main');
  const write = (root, rel, text) => fs.writeFileSync(path.join(root, rel), text);
  write(repo, '.gitignore', gitignore);
  write(repo, '.env.example', 'KEY=\n');
  write(repo, 'app.js', 'v1\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'first');
  git(repo, 'push', '-q', 'origin', 'main');
  write(repo, '.env', 'KEY=secret-value\n');
  write(repo, '.env.local', 'KEY=other\n');
  return { repo, write };
}

const committed = (root) => git(root, 'log', '--format=', '--name-only', 'origin/main..HEAD').split(/\r?\n/).filter(Boolean);

test('addWorktree copies only the env files git ignores there', async (t) => {
  const { repo } = makeRepo(t);
  const wt = await addWorktree(repo, 'pkg');
  assert.equal(wt.ok, true, wt.detail);
  assert.equal(fs.existsSync(path.join(wt.root, '.env.local')), true, 'ignored: copied');
  assert.equal(fs.existsSync(path.join(wt.root, '.env')), false, 'not ignored: a worker git add -A could commit it');
  assert.equal(wt.envCopied, 1);
  assert.deepEqual(wt.envSkipped, ['.env']);
});

/** A worktree whose .env is there although git would take it (e.g. the worker removed the ignore line). */
async function exposed(t) {
  const made = makeRepo(t);
  const wt = await addWorktree(made.repo, 'pkg');
  made.write(wt.root, '.env', 'KEY=secret-value\n');
  const pkg = { id: 'pkg', root: wt.root, branch: wt.branch, baseSha: git(made.repo, 'rev-parse', 'HEAD') };
  return { ...made, wt, pkg };
}

test("finishPackage: LunaCore's leftover commit leaves an untracked env file out", async (t) => {
  const { wt, pkg, write } = await exposed(t);
  write(wt.root, 'app.js', 'v2\n');
  const res = await finishPackage(pkg);
  assert.equal(res.ok, true, res.detail);
  assert.deepEqual(committed(wt.root), ['app.js']);
  assert.match(git(wt.root, 'status', '--porcelain'), /\?\? \.env$/);
});

test('finishPackage: with only the env file left over there is nothing to commit', async (t) => {
  const { wt, pkg, write } = await exposed(t);
  write(wt.root, 'app.js', 'v2\n');
  git(wt.root, 'commit', '-q', '-am', 'work');
  const res = await finishPackage(pkg);
  assert.equal(res.ok, true, res.detail);
  assert.deepEqual(committed(wt.root), ['app.js']);
});

test("finishPackage: a worker's own commit with a copied env file is never pushed", async (t) => {
  const { repo, wt, pkg } = await exposed(t);
  git(wt.root, 'add', '-A');
  git(wt.root, 'commit', '-q', '-m', 'work');
  git(wt.root, 'rm', '-q', '--cached', '.env');
  git(wt.root, 'commit', '-q', '-m', 'oops');
  const res = await finishPackage(pkg);
  assert.equal(res.ok, false);
  assert.match(res.detail, /\.env\b/);
  assert.equal(res.detail.includes('secret-value'), false);
  assert.equal(git(repo, 'ls-remote', 'origin', `refs/heads/${wt.branch}`), '', 'nothing pushed');
});

test('finishPackage: a tracked env file (.env.example) is committed and pushed as before', async (t) => {
  const { repo, wt, pkg, write } = await exposed(t);
  write(wt.root, '.env.example', 'KEY=\nOTHER=\n');
  const res = await finishPackage(pkg);
  assert.equal(res.ok, true, res.detail);
  assert.deepEqual(committed(wt.root), ['.env.example']);
  assert.notEqual(git(repo, 'ls-remote', 'origin', `refs/heads/${wt.branch}`), '');
});

test('finalize fix-up: its commit leaves an untracked env file out', async (t) => {
  const { wt, write } = await exposed(t);
  const mergeSha = git(wt.root, 'rev-parse', 'HEAD');
  write(wt.root, 'app.js', 'fixed\n');
  const res = await commitFix(wt.root, mergeSha, 'pkg');
  assert.deepEqual(res, { ok: true, committed: true });
  assert.deepEqual(committed(wt.root), ['app.js']);
});

test('finishPackage: an env file added only by a merge commit is caught', async (t) => {
  const { wt, pkg } = await exposed(t);
  git(wt.root, 'checkout', '-q', '-b', 'side');
  git(wt.root, 'commit', '-q', '--allow-empty', '-m', 'side');
  git(wt.root, 'checkout', '-q', wt.branch);
  git(wt.root, 'merge', '-q', '--no-ff', '--no-commit', 'side');
  git(wt.root, 'add', '-f', '.env');
  git(wt.root, 'commit', '-q', '-m', 'merge');
  const res = await finishPackage(pkg);
  assert.equal(res.ok, false);
  assert.match(res.detail, /\.env\b/);
});

const commitAll = (root) => {
  git(root, 'add', '-A', '-f');
  git(root, 'commit', '-q', '-m', 'work');
};
const writeDeep = (write, root, rel, text) => {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  write(root, rel, text);
};

test('finishPackage: env files in sub-folders are left out and never pushed; templates go through', async (t) => {
  const { wt, pkg, write } = await exposed(t);
  writeDeep(write, wt.root, 'web/.env.production', 'KEY=secret-value\n');
  writeDeep(write, wt.root, 'web/.env.example', 'KEY=\n');
  fs.rmSync(path.join(wt.root, '.env'));
  const res = await finishPackage(pkg);
  assert.equal(res.ok, true, res.detail);
  assert.deepEqual(committed(wt.root), ['web/.env.example']);

  git(wt.root, 'add', '-f', 'web/.env.production');
  git(wt.root, 'commit', '-q', '-m', 'oops');
  const refused = await finishPackage(pkg);
  assert.equal(refused.ok, false);
  assert.match(refused.detail, /web\/\.env\.production/);
  assert.match(refused.detail, /git reset|\.example|main branch/, 'says what to do');
});

test('finishPackage: an env file only on a merged side branch is found (full history)', async (t) => {
  const { wt, pkg, write } = await exposed(t);
  fs.rmSync(path.join(wt.root, '.env'));
  git(wt.root, 'checkout', '-q', '-b', 'side');
  write(wt.root, '.env', 'KEY=secret-value\n');
  commitAll(wt.root);
  git(wt.root, 'rm', '-q', '.env');
  git(wt.root, 'commit', '-q', '-m', 'gone');
  git(wt.root, 'checkout', '-q', wt.branch);
  write(wt.root, 'app.js', 'v2\n');
  git(wt.root, 'commit', '-q', '-am', 'main line');
  git(wt.root, 'merge', '-q', '--no-ff', 'side', '-m', 'merge side');
  const res = await finishPackage(pkg);
  assert.equal(res.ok, false);
  assert.match(res.detail, /\.env\b/);
});

test('finishPackage: a file then tracked on the main branch is allowed', async (t) => {
  const { repo, wt, pkg, write } = await exposed(t);
  git(wt.root, 'add', '-f', '.env');
  git(wt.root, 'commit', '-q', '-m', 'on purpose');
  assert.equal((await finishPackage(pkg)).ok, false);
  git(repo, 'add', '-f', '.env');
  assert.equal((await finishPackage(pkg)).ok, true);
  assert.ok(write);
});

test('finishPackage: the guard stays on when the main checkout cannot be found', async (t) => {
  const { repo, wt, pkg } = await exposed(t);
  // A separate git dir: <main>/.git is no longer the folder above worktrees/<name>.
  const away = path.join(path.dirname(repo), 'gitdir-away');
  git(repo, 'init', '-q', `--separate-git-dir=${away}`);
  git(repo, 'worktree', 'repair', wt.root);
  fs.writeFileSync(path.join(wt.root, 'app.js'), 'v2\n');
  const res = await finishPackage(pkg);
  assert.equal(res.ok, true, res.detail);
  assert.equal(git(wt.root, 'log', '--format=', '--name-only', `${pkg.baseSha}..HEAD`).includes('.env'), false);
});

test('finishPackage: an env file the main branch already has on origin is allowed, though the main folder is behind', async (t) => {
  const { repo, write } = makeRepo(t);
  const wt = await addWorktree(repo, 'pkg');
  // Someone else puts a tracked .env.test on main; the worker merges it in.
  const other = path.join(path.dirname(repo), 'other');
  execFileSync('git', ['clone', '-q', path.join(path.dirname(repo), 'origin.git'), other], { stdio: 'pipe' });
  for (const [k, v] of [['user.name', 'o'], ['user.email', 'o@example.invalid']]) git(other, 'config', k, v);
  write(other, '.env.test', 'MODE=test\n');
  git(other, 'add', '-A');
  git(other, 'commit', '-q', '-m', 'tracked env');
  git(other, 'push', '-q', 'origin', 'main');
  write(wt.root, 'app.js', 'v2\n');
  git(wt.root, 'commit', '-qam', 'work');
  git(wt.root, 'fetch', '-q', 'origin');
  git(wt.root, 'merge', '-q', '--no-edit', 'origin/main');
  const res = await finishPackage({ id: 'p1', root: wt.root, branch: wt.branch, baseSha: git(repo, 'rev-parse', 'main') });
  assert.equal(res.ok, true, res.detail);
});

test('finishPackage: the advice names the worktree, and never a start before what is already on origin', async (t) => {
  const { repo, write } = makeRepo(t, '');
  const wt = await addWorktree(repo, 'pkg');
  const base = git(repo, 'rev-parse', 'main');
  const pkg = { id: 'p1', root: wt.root, branch: wt.branch, baseSha: base };
  write(wt.root, '.env', 'KEY=secret-value\n');
  git(wt.root, 'add', '-A');
  git(wt.root, 'commit', '-qm', 'oops');
  const first = await finishPackage(pkg);
  assert.equal(first.ok, false);
  assert.ok(first.detail.includes(wt.root), first.detail);
  assert.ok(first.detail.includes(`git reset --soft ${base.slice(0, 12)}`), first.detail);
  // Followed to the letter it gets past the check.
  git(wt.root, 'reset', '--soft', base.slice(0, 12));
  git(wt.root, 'reset', '-q', '--', '.env');
  write(wt.root, 'app.js', 'v2\n');
  git(wt.root, 'commit', '-qam', 'again');
  assert.equal((await finishPackage(pkg)).ok, true);
  git(wt.root, 'add', '-A');
  git(wt.root, 'commit', '-qm', 'oops again');
  const later = await finishPackage(pkg);
  assert.equal(later.ok, false);
  assert.ok(later.detail.includes(`git reset --soft origin/${wt.branch}`), later.detail);
});
