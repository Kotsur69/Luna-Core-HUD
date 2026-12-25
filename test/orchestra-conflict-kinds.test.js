// ============================================================================
// Conflicts that leave no markers (binary, modify/delete) must never count as
// resolved. Runs real git in throwaway repositories in the temp folder.
// ============================================================================

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const { mergeOne } = require('../src/orchestraIntegrate.js');

function makeRepo(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'luna-conflict-'));
  t.after(() => fs.promises.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 't');
  git('config', 'user.email', 't@example.invalid');
  git('config', 'core.autocrlf', 'false');
  const write = (rel, content) => fs.writeFileSync(path.join(root, rel), content);
  const commit = (msg) => {
    git('add', '-A');
    git('commit', '-q', '-m', msg);
  };
  return { root, git, write, commit };
}

/** base on main, then `theirs` on luna/p and `ours` on main. */
function diverge(repo, base, theirs, ours) {
  base(repo);
  repo.commit('base');
  repo.git('checkout', '-q', '-b', 'luna/p');
  theirs(repo);
  repo.commit('theirs');
  repo.git('checkout', '-q', 'main');
  ours(repo);
  repo.commit('ours');
}

/** A resolver that claims success and edits nothing. */
function lazyResolver() {
  const calls = [];
  return { calls, resolve: async (r) => (calls.push(r), { ok: true }) };
}

async function expectRefused(repo, file, why) {
  const head = repo.git('rev-parse', 'HEAD');
  const { calls, resolve } = lazyResolver();
  const res = await mergeOne(repo.root, 'luna/p', { resolve });
  assert.equal(res.ok, false);
  assert.equal(res.stage, 'conflict');
  assert.ok(res.detail.includes(file), res.detail);
  assert.match(res.detail, why);
  assert.ok(res.files.includes(file));
  assert.equal(calls.length, 0, 'no resolver is asked');
  assert.equal(repo.git('rev-parse', 'HEAD'), head, 'nothing committed');
  assert.equal(repo.git('status', '--porcelain'), '', 'merge aborted');
}

const BIN = (n) => Buffer.from([0x89, 0, n, 0, n, 1]);

test('mergeOne: a binary conflict aborts the merge instead of keeping one side', async (t) => {
  const repo = makeRepo(t);
  diverge(repo, (r) => r.write('a.png', BIN(1)), (r) => r.write('a.png', BIN(2)), (r) => r.write('a.png', BIN(3)));
  await expectRefused(repo, 'a.png', /binary/);
});

test('mergeOne: a file marked binary by .gitattributes is refused too', async (t) => {
  const repo = makeRepo(t);
  diverge(
    repo,
    (r) => {
      r.write('.gitattributes', '*.unity binary\n');
      r.write('s.unity', 'one\n');
    },
    (r) => r.write('s.unity', 'two\n'),
    (r) => r.write('s.unity', 'three\n'),
  );
  await expectRefused(repo, 's.unity', /binary/);
});

test('mergeOne: modified here, deleted on the branch -> refused', async (t) => {
  const repo = makeRepo(t);
  diverge(repo, (r) => r.write('m.js', 'one\n'), (r) => r.git('rm', '-q', 'm.js'), (r) => r.write('m.js', 'two\n'));
  await expectRefused(repo, 'm.js', /deleted/);
});

test('mergeOne: deleted here, modified on the branch -> refused', async (t) => {
  const repo = makeRepo(t);
  diverge(repo, (r) => r.write('m.js', 'one\n'), (r) => r.write('m.js', 'two\n'), (r) => r.git('rm', '-q', 'm.js'));
  await expectRefused(repo, 'm.js', /deleted/);
});

test('mergeOne: a text conflict still goes to the resolver and is committed', async (t) => {
  const repo = makeRepo(t);
  diverge(repo, (r) => r.write('t.js', 'one\n'), (r) => r.write('t.js', 'two\n'), (r) => r.write('t.js', 'three\n'));
  const res = await mergeOne(repo.root, 'luna/p', {
    resolve: async () => (repo.write('t.js', 'two three\n'), { ok: true }),
  });
  assert.deepEqual(res, { ok: true, resolved: 1 });
  assert.equal(repo.git('status', '--porcelain'), '');
});

test('mergeOne: a merge driver that fails without writing markers is refused', async (t) => {
  const repo = makeRepo(t);
  // Like a semantic merge tool that gives up: exit 1, the file stays as ours.
  repo.git('config', 'merge.giveup.driver', 'false');
  diverge(
    repo,
    (r) => {
      r.write('.gitattributes', '*.asset merge=giveup\n');
      r.write('d.asset', 'one\n');
    },
    (r) => r.write('d.asset', 'two\n'),
    (r) => r.write('d.asset', 'three\n'),
  );
  await expectRefused(repo, 'd.asset', /merge driver/);
});
