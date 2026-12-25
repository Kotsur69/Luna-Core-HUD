// ============================================================================
// Luna's Work wiring (src/lunasworkWiring.js): syncCheckout fast-forwards the
// project checkout to what God Mode merged on origin (the merge is pushed from
// a separate integration worktree, so the checkout would stay stale). Real git
// in temp folders: an origin, the project checkout, and a second clone that
// stands in for God Mode's push.
// ============================================================================

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { removeDir, patientGitExecFile } = require('../test-support/under-load');

// syncCheckout and iterationDiff cap git at 15-30 s and have no runner seam;
// under load a real git here took longer. Patched before the modules load.
patientGitExecFile(require('child_process'));

const { syncCheckout, createAwake, meteredPass } = require('../src/lunasworkWiring');
const { dirtyPaths, newDirt, stashPaths } = require('../src/lunasworkPutAway');

// The machine's own autocrlf must not rewrite the test files' line endings.
const git = (cwd, ...args) =>
  execFileSync('git', ['-c', 'core.autocrlf=false', ...args], { cwd, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const read = (file) => fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');

function setupRepos() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lw-wiring-'));
  const origin = path.join(dir, 'origin.git');
  const checkout = path.join(dir, 'checkout');
  const other = path.join(dir, 'other');
  git(dir, 'init', '-q', '--bare', '-b', 'main', origin);
  git(dir, 'clone', '-q', origin, checkout);
  git(checkout, 'config', 'user.email', 'test@example.com');
  git(checkout, 'config', 'user.name', 'Test');
  git(checkout, 'config', 'core.autocrlf', 'false');
  git(checkout, 'checkout', '-q', '-b', 'main');
  fs.writeFileSync(path.join(checkout, 'app.js'), 'v1\n');
  fs.mkdirSync(path.join(checkout, 'design'));
  fs.writeFileSync(path.join(checkout, 'design', 'PLAYTEST_LOG.md'), '# log\n');
  git(checkout, 'add', '-A');
  git(checkout, 'commit', '-q', '-m', 'first');
  git(checkout, 'push', '-q', '-u', 'origin', 'main');
  git(dir, 'clone', '-q', '-b', 'main', origin, other);
  git(other, 'config', 'user.email', 'test@example.com');
  git(other, 'config', 'user.name', 'Test');
  git(other, 'config', 'core.autocrlf', 'false');
  /** God Mode's merge: a commit pushed to origin/main from elsewhere. */
  const pushFromElsewhere = (text) => {
    fs.writeFileSync(path.join(other, 'app.js'), text);
    git(other, 'commit', '-q', '-am', `merge ${text.trim()}`);
    git(other, 'push', '-q', 'origin', 'HEAD:refs/heads/main');
    return git(other, 'rev-parse', 'HEAD');
  };
  /** God Mode's merge adding a new file `rel` (e.g. a committed Unity .meta). */
  const pushNewFileFromElsewhere = (rel, text) => {
    fs.mkdirSync(path.dirname(path.join(other, rel)), { recursive: true });
    fs.writeFileSync(path.join(other, rel), text);
    git(other, 'add', '--', rel);
    git(other, 'commit', '-q', '-m', `add ${rel}`);
    git(other, 'push', '-q', 'origin', 'HEAD:refs/heads/main');
    return git(other, 'rev-parse', 'HEAD');
  };
  return { dir, checkout, pushFromElsewhere, pushNewFileFromElsewhere, done: () => removeDir(dir) };
}

test('syncCheckout fast-forwards the checkout to the merged origin branch', async () => {
  const r = setupRepos();
  try {
    const merged = r.pushFromElsewhere('v2\n');
    assert.notEqual(git(r.checkout, 'rev-parse', 'HEAD'), merged);
    assert.deepEqual(await syncCheckout(r.checkout), { ok: true });
    assert.equal(git(r.checkout, 'rev-parse', 'HEAD'), merged);
    assert.equal(read(path.join(r.checkout, 'app.js')), 'v2\n');
  } finally {
    await r.done();
  }
});

test("syncCheckout keeps the Critic's uncommitted design/ edits that the merge does not touch", async () => {
  const r = setupRepos();
  try {
    fs.writeFileSync(path.join(r.checkout, 'design', 'PLAYTEST_LOG.md'), '# log\n\n## Iteration 1\n');
    const merged = r.pushFromElsewhere('v2\n');
    assert.deepEqual(await syncCheckout(r.checkout), { ok: true });
    assert.equal(git(r.checkout, 'rev-parse', 'HEAD'), merged);
    assert.match(read(path.join(r.checkout, 'design', 'PLAYTEST_LOG.md')), /Iteration 1/);
  } finally {
    await r.done();
  }
});

test('syncCheckout never merges over local work: a diverged checkout is reported, left as it was', async () => {
  const r = setupRepos();
  try {
    fs.writeFileSync(path.join(r.checkout, 'local.txt'), 'mine\n');
    git(r.checkout, 'add', 'local.txt');
    git(r.checkout, 'commit', '-q', '-m', 'local work');
    const before = git(r.checkout, 'rev-parse', 'HEAD');
    r.pushFromElsewhere('v2\n');
    const res = await syncCheckout(r.checkout);
    assert.equal(res.ok, false);
    assert.match(res.detail, /no fast-forward/);
    assert.equal(git(r.checkout, 'rev-parse', 'HEAD'), before);
  } finally {
    await r.done();
  }
});

test('syncCheckout wraps only a fast-forward that moves HEAD in aroundChange (the Unity editor park)', async () => {
  const r = setupRepos();
  try {
    const wrapped = [];
    const aroundChange = async (step) => {
      wrapped.push(git(r.checkout, 'rev-parse', 'HEAD'));
      const res = await step();
      wrapped.push(git(r.checkout, 'rev-parse', 'HEAD'));
      return res;
    };
    // Nothing new on origin: no wrap at all.
    assert.deepEqual(await syncCheckout(r.checkout, { aroundChange }), { ok: true });
    assert.equal(wrapped.length, 0);
    const before = git(r.checkout, 'rev-parse', 'HEAD');
    const merged = r.pushFromElsewhere('v2\n');
    assert.deepEqual(await syncCheckout(r.checkout, { aroundChange }), { ok: true });
    assert.deepEqual(wrapped, [before, merged], 'the fast-forward ran inside the wrap');
    // A diverged checkout is refused before the wrap.
    wrapped.length = 0;
    fs.writeFileSync(path.join(r.checkout, 'local.txt'), 'mine\n');
    git(r.checkout, 'add', 'local.txt');
    git(r.checkout, 'commit', '-q', '-m', 'local work');
    r.pushFromElsewhere('v3\n');
    const res = await syncCheckout(r.checkout, { aroundChange });
    assert.equal(res.ok, false);
    assert.match(res.detail, /no fast-forward/);
    assert.equal(wrapped.length, 0);
  } finally {
    await r.done();
  }
});

test('syncCheckout moves an editor-generated untracked .meta that the merge adds out of the way, then fast-forwards', async () => {
  const r = setupRepos();
  try {
    // A builder committed Tests/Foo.cs without its .meta; the live editor made its own.
    const rel = 'Assets/Tests/Foo.cs.meta';
    fs.mkdirSync(path.join(r.checkout, 'Assets', 'Tests'), { recursive: true });
    fs.writeFileSync(path.join(r.checkout, rel), 'guid: local\n');
    const merged = r.pushNewFileFromElsewhere(rel, 'guid: committed\n');
    const wrapped = [];
    const aroundChange = async (step) => {
      // The local .meta is moved only inside the wrap (the editor is parked).
      wrapped.push(read(path.join(r.checkout, rel)));
      return step();
    };
    const res = await syncCheckout(r.checkout, { aroundChange });
    assert.equal(res.ok, true);
    assert.deepEqual(res.displaced, [rel]);
    assert.deepEqual(wrapped, ['guid: local\n']);
    assert.equal(git(r.checkout, 'rev-parse', 'HEAD'), merged);
    assert.equal(read(path.join(r.checkout, rel)), 'guid: committed\n');
    // The local copy is kept inside .git, never deleted.
    const kept = path.join(r.checkout, '.git', 'lunacore-displaced');
    const stamps = fs.readdirSync(kept);
    assert.equal(stamps.length, 1);
    assert.equal(read(path.join(kept, stamps[0], rel)), 'guid: local\n');
  } finally {
    await r.done();
  }
});

test('syncCheckout sets aside a scene the editor re-saved when the merge changes it too, then fast-forwards', async () => {
  // Run lwmx9lyg4j: Unity re-serialized Dev_Sandbox.unity, every fast-forward
  // was refused, and four iterations played a checkout 41 commits old.
  const r = setupRepos();
  try {
    const rel = 'Assets/Dev_Sandbox.unity';
    r.pushNewFileFromElsewhere(rel, 'scene: v1\n');
    assert.deepEqual(await syncCheckout(r.checkout), { ok: true });
    fs.writeFileSync(path.join(r.checkout, rel), 'scene: re-saved by the editor\n');
    const merged = r.pushNewFileFromElsewhere(rel, 'scene: v2\n');
    const wrapped = [];
    const aroundChange = async (step) => {
      // The local scene is set aside only inside the wrap (the editor is parked).
      wrapped.push(read(path.join(r.checkout, rel)));
      return step();
    };
    const res = await syncCheckout(r.checkout, { aroundChange });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.deepEqual(res.displaced, [rel]);
    assert.deepEqual(wrapped, ['scene: re-saved by the editor\n']);
    assert.equal(git(r.checkout, 'rev-parse', 'HEAD'), merged);
    assert.equal(read(path.join(r.checkout, rel)), 'scene: v2\n');
    assert.equal(git(r.checkout, 'status', '--porcelain'), '', 'nothing left modified');
    const kept = path.join(r.checkout, '.git', 'lunacore-displaced');
    const stamps = fs.readdirSync(kept);
    assert.equal(read(path.join(kept, stamps[0], rel)), 'scene: re-saved by the editor\n', 'the local copy is kept');
  } finally {
    await r.done();
  }
});

test('syncCheckout puts set-aside files back when the fast-forward then fails, so the next sync is not wedged', async () => {
  const r = setupRepos();
  try {
    const rel = 'Assets/Dev_Sandbox.unity';
    r.pushNewFileFromElsewhere(rel, 'scene: v1\n');
    assert.deepEqual(await syncCheckout(r.checkout), { ok: true });
    fs.writeFileSync(path.join(r.checkout, rel), 'scene: re-saved by the editor\n');
    r.pushNewFileFromElsewhere(rel, 'scene: v2\n');
    const merged = r.pushNewFileFromElsewhere('notes.txt', 'theirs\n');
    const before = git(r.checkout, 'rev-parse', 'HEAD');
    // Something appears inside the wrap that makes `merge --ff-only` refuse.
    const blocker = path.join(r.checkout, 'notes.txt');
    const res = await syncCheckout(r.checkout, {
      aroundChange: async (step) => {
        fs.writeFileSync(blocker, 'mine\n');
        return step();
      },
    });
    assert.equal(res.ok, false);
    assert.equal(git(r.checkout, 'rev-parse', 'HEAD'), before);
    assert.equal(read(path.join(r.checkout, rel)), 'scene: re-saved by the editor\n', 'the local scene is back in place');
    // Not wedged: with the blocker gone the next sync goes through.
    fs.rmSync(blocker);
    const again = await syncCheckout(r.checkout);
    assert.equal(again.ok, true, JSON.stringify(again));
    assert.equal(git(r.checkout, 'rev-parse', 'HEAD'), merged);
    assert.equal(read(path.join(r.checkout, rel)), 'scene: v2\n');
  } finally {
    await r.done();
  }
});

test('syncCheckout restores set-aside paths literally: a [bracket] name is not a glob over other edited files', async () => {
  const r = setupRepos();
  try {
    const odd = 'Assets/Foo[1].prefab';
    const other = 'Assets/Foo1.prefab';
    r.pushNewFileFromElsewhere(odd, 'odd: v1\n');
    r.pushNewFileFromElsewhere(other, 'other: v1\n');
    assert.deepEqual(await syncCheckout(r.checkout), { ok: true });
    fs.writeFileSync(path.join(r.checkout, odd), 'odd: re-saved\n');
    fs.writeFileSync(path.join(r.checkout, other), 'other: my edit\n');
    // Only Foo[1].prefab is changed upstream; Foo1.prefab's local edit must survive untouched.
    r.pushNewFileFromElsewhere(odd, 'odd: v2\n');
    const res = await syncCheckout(r.checkout);
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.deepEqual(res.displaced, [odd]);
    assert.equal(read(path.join(r.checkout, other)), 'other: my edit\n');
  } finally {
    await r.done();
  }
});

test('syncCheckout treats a locally deleted scene the merge changes as local work: refused, nothing moved', async () => {
  const r = setupRepos();
  try {
    const rel = 'Assets/Dev_Sandbox.unity';
    r.pushNewFileFromElsewhere(rel, 'scene: v1\n');
    assert.deepEqual(await syncCheckout(r.checkout), { ok: true });
    fs.rmSync(path.join(r.checkout, rel));
    r.pushNewFileFromElsewhere(rel, 'scene: v2\n');
    const before = git(r.checkout, 'rev-parse', 'HEAD');
    const res = await syncCheckout(r.checkout);
    assert.equal(res.ok, false);
    assert.match(res.detail, /local changes in the way: Assets\/Dev_Sandbox\.unity/);
    assert.equal(git(r.checkout, 'rev-parse', 'HEAD'), before);
    assert.equal(fs.existsSync(path.join(r.checkout, '.git', 'lunacore-displaced')), false, 'nothing was moved');
  } finally {
    await r.done();
  }
});

test('syncCheckout never sets aside a modified non-Unity file the merge changes: it names it and leaves the checkout', async () => {
  const r = setupRepos();
  try {
    fs.writeFileSync(path.join(r.checkout, 'app.js'), 'my local work\n');
    const before = git(r.checkout, 'rev-parse', 'HEAD');
    r.pushFromElsewhere('v2\n');
    const res = await syncCheckout(r.checkout);
    assert.equal(res.ok, false);
    assert.match(res.detail, /no fast-forward: local changes in the way: app\.js/);
    assert.equal(git(r.checkout, 'rev-parse', 'HEAD'), before);
    assert.equal(read(path.join(r.checkout, 'app.js')), 'my local work\n');
  } finally {
    await r.done();
  }
});

test("syncCheckout carries LunaCore's own append to a design/ file over a merge that changes it too", async () => {
  // Run lwmxazvgyn: Mati answered a decision mid-iteration, its DECISIONS.md line
  // went into the checkout, the merge changed DECISIONS.md too, and the playtest
  // got a checkout 6 commits old.
  const r = setupRepos();
  try {
    const rel = 'design/DECISIONS.md';
    r.pushNewFileFromElsewhere(rel, '# Decisions\n- one\n');
    assert.deepEqual(await syncCheckout(r.checkout), { ok: true });
    fs.appendFileSync(path.join(r.checkout, rel), '- answered by Mati\n');
    const merged = r.pushNewFileFromElsewhere(rel, '# Decisions\n- one\n- from the pack commit\n');
    const wrapped = [];
    const res = await syncCheckout(r.checkout, {
      aroundChange: async (step) => {
        wrapped.push(true);
        return step();
      },
    });
    assert.deepEqual(res, { ok: true, carried: [rel] });
    assert.equal(wrapped.length, 1);
    assert.equal(git(r.checkout, 'rev-parse', 'HEAD'), merged);
    assert.equal(read(path.join(r.checkout, rel)), '# Decisions\n- one\n- from the pack commit\n- answered by Mati\n');
    assert.equal(git(r.checkout, 'status', '--porcelain'), `M ${rel}`, 'the line waits for the next pack commit');
    const kept = path.join(r.checkout, '.git', 'lunacore-displaced');
    const leftovers = fs.existsSync(kept) ? fs.readdirSync(kept, { recursive: true }).filter((f) => String(f).endsWith('.append')) : [];
    assert.deepEqual(leftovers, [], 'the backup is removed once the line is written back');
  } finally {
    await r.done();
  }
});

test('syncCheckout keeps a line LunaCore appends while the editor is parked (read again inside the wrap)', async () => {
  const r = setupRepos();
  try {
    const rel = 'design/DECISIONS.md';
    r.pushNewFileFromElsewhere(rel, '# Decisions\n- one\n');
    assert.deepEqual(await syncCheckout(r.checkout), { ok: true });
    fs.appendFileSync(path.join(r.checkout, rel), '- answered A\n');
    r.pushNewFileFromElsewhere(rel, '# Decisions\n- one\n- two\n');
    const res = await syncCheckout(r.checkout, {
      aroundChange: async (step) => {
        // Another decision answered during the park.
        fs.appendFileSync(path.join(r.checkout, rel), '- answered B\n');
        return step();
      },
    });
    assert.deepEqual(res, { ok: true, carried: [rel] });
    assert.equal(read(path.join(r.checkout, rel)), '# Decisions\n- one\n- two\n- answered A\n- answered B\n');
  } finally {
    await r.done();
  }
});

test('syncCheckout refuses when a carried file stops being a pure append during the park', async () => {
  const r = setupRepos();
  try {
    const rel = 'design/DECISIONS.md';
    r.pushNewFileFromElsewhere(rel, '# Decisions\n- one\n');
    assert.deepEqual(await syncCheckout(r.checkout), { ok: true });
    fs.appendFileSync(path.join(r.checkout, rel), '- answered A\n');
    r.pushNewFileFromElsewhere(rel, '# Decisions\n- one\n- two\n');
    const before = git(r.checkout, 'rev-parse', 'HEAD');
    const res = await syncCheckout(r.checkout, {
      aroundChange: async (step) => {
        fs.writeFileSync(path.join(r.checkout, rel), '# Decisions, edited by hand\n');
        return step();
      },
    });
    assert.equal(res.ok, false);
    assert.match(res.detail, /changed while syncing/);
    assert.equal(git(r.checkout, 'rev-parse', 'HEAD'), before);
    assert.equal(read(path.join(r.checkout, rel)), '# Decisions, edited by hand\n');
  } finally {
    await r.done();
  }
});

test('syncCheckout carries an append whose working copy has CRLF line endings (autocrlf checkout)', async () => {
  const r = setupRepos();
  try {
    const rel = 'design/DECISIONS.md';
    r.pushNewFileFromElsewhere(rel, '# Decisions\n- one\n');
    assert.deepEqual(await syncCheckout(r.checkout), { ok: true });
    fs.writeFileSync(path.join(r.checkout, rel), '# Decisions\r\n- one\r\n- answered\r\n');
    r.pushNewFileFromElsewhere(rel, '# Decisions\n- one\n- two\n');
    const res = await syncCheckout(r.checkout);
    assert.deepEqual(res, { ok: true, carried: [rel] });
    assert.equal(read(path.join(r.checkout, rel)), '# Decisions\n- one\n- two\n- answered\n');
  } finally {
    await r.done();
  }
});

test('syncCheckout never carries a design/ edit that is not a pure append: refused, the file left as it was', async () => {
  const r = setupRepos();
  try {
    const rel = 'design/DECISIONS.md';
    r.pushNewFileFromElsewhere(rel, '# Decisions\n- one\n');
    assert.deepEqual(await syncCheckout(r.checkout), { ok: true });
    fs.writeFileSync(path.join(r.checkout, rel), '# Decisions\n- one, rewritten\n- more\n');
    r.pushNewFileFromElsewhere(rel, '# Decisions\n- one\n- two\n');
    const before = git(r.checkout, 'rev-parse', 'HEAD');
    const res = await syncCheckout(r.checkout);
    assert.equal(res.ok, false);
    assert.match(res.detail, /local changes in the way: design\/DECISIONS\.md/);
    assert.equal(git(r.checkout, 'rev-parse', 'HEAD'), before);
    assert.equal(read(path.join(r.checkout, rel)), '# Decisions\n- one, rewritten\n- more\n');
  } finally {
    await r.done();
  }
});

test('syncCheckout carries appends only in design/: an appended app.js is still local work', async () => {
  const r = setupRepos();
  try {
    fs.appendFileSync(path.join(r.checkout, 'app.js'), 'more\n');
    r.pushFromElsewhere('v2\n');
    const res = await syncCheckout(r.checkout);
    assert.equal(res.ok, false);
    assert.match(res.detail, /local changes in the way: app\.js/);
    assert.equal(read(path.join(r.checkout, 'app.js')), 'v1\nmore\n');
  } finally {
    await r.done();
  }
});

test('syncCheckout puts a carried append back when the fast-forward then fails', async () => {
  const r = setupRepos();
  try {
    const rel = 'design/DECISIONS.md';
    r.pushNewFileFromElsewhere(rel, '# Decisions\n- one\n');
    assert.deepEqual(await syncCheckout(r.checkout), { ok: true });
    fs.appendFileSync(path.join(r.checkout, rel), '- answered\n');
    r.pushNewFileFromElsewhere(rel, '# Decisions\n- one\n- two\n');
    r.pushNewFileFromElsewhere('notes.txt', 'theirs\n');
    const before = git(r.checkout, 'rev-parse', 'HEAD');
    const blocker = path.join(r.checkout, 'notes.txt');
    const res = await syncCheckout(r.checkout, {
      aroundChange: async (step) => {
        fs.writeFileSync(blocker, 'mine\n');
        return step();
      },
    });
    assert.equal(res.ok, false);
    assert.equal(git(r.checkout, 'rev-parse', 'HEAD'), before);
    assert.equal(read(path.join(r.checkout, rel)), '# Decisions\n- one\n- answered\n', 'the local line is back');
  } finally {
    await r.done();
  }
});

test('syncCheckout never moves an untracked non-.meta file the merge adds: it reports it and leaves the checkout', async () => {
  const r = setupRepos();
  try {
    fs.writeFileSync(path.join(r.checkout, 'notes.txt'), 'mine\n');
    r.pushNewFileFromElsewhere('notes.txt', 'theirs\n');
    const before = git(r.checkout, 'rev-parse', 'HEAD');
    const res = await syncCheckout(r.checkout);
    assert.equal(res.ok, false);
    assert.match(res.detail, /no fast-forward: untracked files in the way: notes\.txt/);
    assert.equal(git(r.checkout, 'rev-parse', 'HEAD'), before);
    assert.equal(read(path.join(r.checkout, 'notes.txt')), 'mine\n');
  } finally {
    await r.done();
  }
});

test('syncCheckout refuses a detached HEAD and a folder that is not a repo', async () => {
  const r = setupRepos();
  try {
    git(r.checkout, 'checkout', '-q', '--detach');
    assert.deepEqual(await syncCheckout(r.checkout), { ok: false, detail: 'not on a branch' });
    const plain = path.join(r.dir, 'plain');
    fs.mkdirSync(plain);
    assert.equal((await syncCheckout(plain)).ok, false);
  } finally {
    await r.done();
  }
});

test('createAwake holds one power-save blocker for the run and releases it once', () => {
  const calls = [];
  let started = false;
  const blocker = {
    start: (kind) => (calls.push(['start', kind]), (started = true), 7),
    isStarted: () => started,
    stop: (id) => (calls.push(['stop', id]), (started = false)),
  };
  const awake = createAwake(blocker);
  awake.hold();
  awake.hold();
  awake.release();
  awake.release();
  assert.deepEqual(calls, [['start', 'prevent-app-suspension'], ['stop', 7]]);
});

// ---- loop-hook deps (src/lunasworkHookDeps.js) ----------------------------------------

const { routesFromTestPlan, iterationDiff, createHookDeps } = require('../src/lunasworkHookDeps');

test('routesFromTestPlan: the root first, same-origin URLs and /paths, no other origin, no duplicates', () => {
  const md = [
    '### Quote',
    '1. Open /quote and fill the form (see `/quote/new`).',
    '2. Download http://localhost:3000/pdf?id=1, compare with https://example.com/other.',
    '3. Back to /quote.',
  ].join('\n');
  assert.deepEqual(routesFromTestPlan(md, 'http://localhost:3000/app'), [
    'http://localhost:3000/',
    'http://localhost:3000/pdf?id=1',
    'http://localhost:3000/quote',
    'http://localhost:3000/quote/new',
  ]);
  assert.deepEqual(routesFromTestPlan('', 'http://localhost:5173'), ['http://localhost:5173/']);
  assert.deepEqual(routesFromTestPlan('/a', 'not a url'), []);
  const many = Array.from({ length: 20 }, (_, i) => `/r${i}`).join(' ');
  assert.equal(routesFromTestPlan(many, 'http://localhost:3000').length, 8, 'capped');
});

test('iterationDiff: from the previous checkpoint tag when there is one, else the last commit', async () => {
  const r = setupRepos();
  try {
    git(r.checkout, 'tag', 'luna-work/lwtest1/iter-1');
    fs.writeFileSync(path.join(r.checkout, 'app.js'), 'v2\n');
    git(r.checkout, 'commit', '-q', '-am', 'second');
    fs.writeFileSync(path.join(r.checkout, 'app.js'), 'v3\n');
    git(r.checkout, 'commit', '-q', '-am', 'third');
    const fromTag = await iterationDiff(r.checkout, 'lwtest1', 2);
    assert.match(fromTag, /-v1\n\+v3/, 'iteration 2 = everything since the iter-1 tag');
    const lastCommit = await iterationDiff(r.checkout, 'lwtest1', 1);
    assert.match(lastCommit, /-v2\n\+v3/);
    // LW 2.23 commits the maps on top: the iteration diff looks past them.
    fs.mkdirSync(path.join(r.checkout, 'docs', 'CODEMAPS'), { recursive: true });
    fs.writeFileSync(path.join(r.checkout, 'docs', 'CODEMAPS', 'overview.md'), '# maps\n');
    git(r.checkout, 'add', '-A');
    git(r.checkout, 'commit', '-q', '-m', "docs(codemaps): refresh after Luna's Work iteration 1");
    const pastMaps = await iterationDiff(r.checkout, 'lwtest1', 1);
    assert.match(pastMaps, /-v2\n\+v3/);
    assert.ok(!pastMaps.includes('CODEMAPS'), 'the maps are left out');
    assert.ok(!(await iterationDiff(r.checkout, 'lwtest1', 2)).includes('CODEMAPS'));
    assert.equal(await iterationDiff(path.join(r.dir, 'nowhere'), 'lwtest1', 2), '');
  } finally {
    await r.done();
  }
});

test('createHookDeps: the second opinion is off without a CLI order; no review due means no call', async () => {
  const off = createHookDeps({ env: () => process.env, settings: () => ({ secondOpinionOrder: [] }) });
  assert.equal(await off.secondOpinion({ isGate: true, repoPath: os.tmpdir(), runId: 'lwtest1', iteration: 1 }), null);
  const on = createHookDeps({ env: () => process.env, settings: () => ({ secondOpinionOrder: ['codex'] }) });
  const notGate = await on.secondOpinion({ isGate: false, repoPath: os.tmpdir(), runId: 'lwtest1', iteration: 1 });
  assert.deepEqual(notGate, { skipped: true, note: 'second opinion skipped: not a milestone gate' });
  const reviews = await on.reviews({ iteration: 1, isGate: false, runId: 'lwtest1', repoPath: os.tmpdir() });
  assert.deepEqual(reviews.due, []);
  assert.equal(await on.lighthouse({ projectId: 'p', repoPath: os.tmpdir(), url: 'not a url' }), null);
  for (const key of ['refreshGraph', 'i18n', 'lighthouse', 'reviews', 'secondOpinion']) assert.equal(typeof on[key], 'function', key);
});

test('createHookDeps: a reviewer set to agy or agy:<id> runs the reviews with that model through the injected runner', async () => {
  const { DEFAULT_MODELS } = require('../src/lunasworkRules');
  const modelsSeen = [];
  const runClaude = async ({ args }) => {
    modelsSeen.push(args[args.indexOf('--model') + 1]);
    return { error: 'failed', detail: 'fake runner' };
  };
  const deps = createHookDeps({ env: () => process.env, settings: () => ({ secondOpinionOrder: [] }), runClaude });
  // Iteration 3: the security review is due.
  const agy = await deps.reviews({ iteration: 3, isGate: false, runId: 'lwtest1', repoPath: os.tmpdir(), models: { reviewer: 'agy' } });
  assert.deepEqual(agy.due, ['security']);
  assert.deepEqual(modelsSeen, ['agy']);
  modelsSeen.length = 0;
  await deps.reviews({ iteration: 3, isGate: false, runId: 'lwtest1', repoPath: os.tmpdir(), models: { reviewer: 'agy:gemini-4-argon-medium' } });
  assert.deepEqual(modelsSeen, ['agy:gemini-4-argon-medium']);

  // Any Claude choice keeps the reviews on runReviews' own default, as before.
  for (const reviewer of ['opus', 'auto', undefined]) {
    modelsSeen.length = 0;
    await deps.reviews({ iteration: 3, isGate: false, runId: 'lwtest1', repoPath: os.tmpdir(), models: { reviewer } });
    assert.deepEqual(modelsSeen, [DEFAULT_MODELS.reviewer], String(reviewer));
  }
  modelsSeen.length = 0;
  await deps.reviews({ iteration: 3, isGate: false, runId: 'lwtest1', repoPath: os.tmpdir() });
  assert.deepEqual(modelsSeen, [DEFAULT_MODELS.reviewer], 'no models at all');
});

test('meteredPass: a Playtester pass outside a run gets its own claude -p tokens as usage', async () => {
  const stdout = JSON.stringify({ type: 'result', total_cost_usd: 0.5, usage: { input_tokens: 120, output_tokens: 30, cache_read_input_tokens: 7 } });
  const fakeExec = (file, args, options, callback) => callback(null, stdout, '');
  const res = await meteredPass(async (meter) => {
    const exec = meter.exec('playtester', fakeExec);
    // The Playtester call and the design-match judge: both claude -p, both booked.
    await new Promise((resolve) => exec('claude', [], {}, resolve));
    await new Promise((resolve) => exec('claude', [], {}, resolve));
    // Anything that is not claude (the app's own commands) is not.
    await new Promise((resolve) => exec('git', [], {}, resolve));
    return { ok: true, report: {} };
  });
  assert.equal(res.ok, true);
  assert.deepEqual(res.usage, { calls: 2, inputTokens: 240, outputTokens: 60, cacheReadTokens: 14, cacheWriteTokens: 0, costUsd: 1 });

  const none = await meteredPass(async () => ({ ok: false, error: 'limit' }));
  assert.deepEqual(none, { ok: false, error: 'limit', usage: { calls: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0 } });
  assert.equal(await meteredPass(async () => null), null);
});

// ---- the account reserve gate on headless steps ------------------------------------

const { createHeadlessRunner, createPlaytestOn } = require('../src/lunasworkWiring');
const { ACCOUNT_ENV } = require('../src/claudeaccounts');

const GATE_NOW = Date.UTC(2026, 10, 22, 12, 0, 0);
const RESERVE_RESET = GATE_NOW + 2 * 60 * 60 * 1000;
const HELD = 'acct-held';
const FREE = 'acct-free';
/** The reserve dep main builds: the held account until its window resets, null otherwise. */
const reserveUntil = (accountId) => (accountId === HELD ? RESERVE_RESET : null);
const envOn = (accountId) => ({ PATH: 'x', [ACCOUNT_ENV]: accountId });

/** A fake execClaude that records every call it was asked to spawn. */
function fakeExec(answer = { stdout: '{"result":"ok"}' }) {
  const calls = [];
  const exec = async (call) => {
    calls.push(call);
    return answer;
  };
  return { calls, exec };
}

test('runHeadless: an account held by its reserve spawns nothing and answers a limit with the reserve reset', async () => {
  const fake = fakeExec();
  const run = createHeadlessRunner({ exec: fake.exec, reserveUntil, now: () => GATE_NOW });
  const res = await run({ args: ['-p', '--model', 'sonnet'], prompt: 'hi', cwd: os.tmpdir(), env: envOn(HELD) });
  assert.equal(fake.calls.length, 0, 'no claude -p was spawned');
  assert.equal(res.error, 'limit');
  assert.equal(res.resumeAt, RESERVE_RESET);
  assert.equal(typeof res.detail, 'string');
  assert.match(res.detail, /reserve/);
});

test('runHeadless: a free account, an env without an account and a missing dep all spawn as before', async () => {
  const fake = fakeExec();
  const gated = createHeadlessRunner({ exec: fake.exec, reserveUntil, now: () => GATE_NOW });
  assert.deepEqual(await gated({ args: ['-p'], env: envOn(FREE) }), { stdout: '{"result":"ok"}' });
  assert.deepEqual(await gated({ args: ['-p'], env: { PATH: 'x' } }), { stdout: '{"result":"ok"}' });
  const ungated = createHeadlessRunner({ exec: fake.exec, now: () => GATE_NOW });
  assert.deepEqual(await ungated({ args: ['-p'], env: envOn(HELD) }), { stdout: '{"result":"ok"}' });
  assert.equal(fake.calls.length, 3);
});

test('runHeadless: a reserve that already reset, or a dep that throws, does not hold the step', async () => {
  const fake = fakeExec();
  const past = createHeadlessRunner({ exec: fake.exec, reserveUntil: () => GATE_NOW - 1, now: () => GATE_NOW });
  await past({ args: ['-p'], env: envOn(HELD) });
  const lines = [];
  const broken = createHeadlessRunner({
    exec: fake.exec,
    reserveUntil: () => { throw new Error('readings gone'); },
    now: () => GATE_NOW,
    log: (line) => lines.push(line),
  });
  await broken({ args: ['-p'], env: envOn(HELD) });
  assert.equal(fake.calls.length, 2);
  assert.match(lines.join('\n'), /readings gone/, 'the failed check is logged, not swallowed');
});

test('runHeadless: an agy call is never held by a Claude account reserve and gets the agy env', async () => {
  const fake = fakeExec();
  const agyEnv = { AGY: '1' };
  const run = createHeadlessRunner({ exec: fake.exec, agyEnv: () => agyEnv, reserveUntil, now: () => GATE_NOW });
  await run({ args: ['-p', '--model', 'agy'], env: envOn(HELD) });
  assert.equal(fake.calls.length, 1);
  assert.equal(fake.calls[0].agyEnv, agyEnv);
});

test('a role wrapper keeps the reserve resumeAt: the Director over the gated runner', async () => {
  const fake = fakeExec();
  const runClaude = createHeadlessRunner({ exec: fake.exec, reserveUntil, now: () => GATE_NOW });
  const { runDirector } = require('../src/lunasworkDirector');
  const Pack = require('../src/lunasworkPack');
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lw-wiring-dir-'));
  try {
    assert.equal(Pack.scaffoldPack(repoDir).ok, true);
    const list = [{ text: 'Card 1', done: false, at: 1, tags: ['run:gate-1', 'kind:feel', 'sev:medium'] }];
    const res = await runDirector({
      repoDir, runId: 'gate-1', iteration: 2, env: envOn(HELD), runClaude, log: () => {},
      todoStore: { read: () => list, write: () => assert.fail('no writes') },
    });
    assert.equal(fake.calls.length, 0);
    assert.equal(res.error, 'limit');
    assert.equal(res.resumeAt, RESERVE_RESET);
  } finally {
    await removeDir(repoDir);
  }
});

test('playtestOn: the Playtester call carries the reserve gate for its env', async () => {
  const seen = [];
  const runPlaytestImpl = async (opts) => {
    seen.push(opts);
    return { ok: true };
  };
  const meter = { exec: (_role, impl) => impl };
  const on = createPlaytestOn({
    env: () => envOn(HELD), freeEnv: () => ({ PATH: 'free' }), agyEnv: () => null,
    reserveUntil, now: () => GATE_NOW, run: runPlaytestImpl,
  });
  await on(meter)({ free: false, mode: 'explore' });
  await on(meter)({ free: true, mode: 'explore' });
  assert.equal(seen.length, 2);
  assert.equal(seen[0].env[ACCOUNT_ENV], HELD);
  const held = seen[0].gate(seen[0].env);
  assert.equal(held.error, 'limit');
  assert.equal(held.resumeAt, RESERVE_RESET);
  assert.equal(seen[1].gate(seen[1].env), null, 'the free providers have no Claude account to hold');
  assert.equal(seen[0].gate(envOn(FREE)), null);
});

test('createHookDeps: Lighthouse runs its claude -p through the injected (reserve-gated) runner', async () => {
  const calls = [];
  const runClaude = async (call) => {
    calls.push(call);
    return { error: 'limit', detail: 'the Claude account is at its usage reserve', resumeAt: RESERVE_RESET };
  };
  const deps = createHookDeps({ env: () => envOn(HELD), settings: () => ({ secondOpinionOrder: [] }), runClaude });
  const repoPath = fs.mkdtempSync(path.join(os.tmpdir(), 'lw-wiring-lh-'));
  try {
    const res = await deps.lighthouse({ projectId: 'p', repoPath, url: 'http://localhost:3000' });
    assert.equal(calls.length, 1, 'the injected runner, never the default execClaude');
    assert.equal(calls[0].env[ACCOUNT_ENV], HELD);
    assert.deepEqual(res.results, []);
  } finally {
    await removeDir(repoPath);
  }
});

test('syncCheckout putAway: only files dirtied during the run are stashed, then the fast-forward goes through', async () => {
  const r = setupRepos();
  try {
    fs.writeFileSync(path.join(r.checkout, 'mine.txt'), 'there before the run\n');
    const baseline = await dirtyPaths(r.checkout);
    assert.deepEqual(baseline, ['mine.txt']);
    r.pushFromElsewhere('v2\n');
    fs.writeFileSync(path.join(r.checkout, 'app.js'), 'left behind\n');
    fs.writeFileSync(path.join(r.checkout, 'leftover.log'), 'x\n');
    fs.writeFileSync(path.join(r.checkout, 'design', 'NOTES.md'), 'design\n');
    const res = await syncCheckout(r.checkout, { putAway: { baseline, label: 'LunaCore rollback test' } });
    assert.equal(res.ok, true, res.detail);
    assert.deepEqual([...res.putAway.paths].sort(), ['app.js', 'leftover.log']);
    assert.equal(read(path.join(r.checkout, 'app.js')), 'v2\n');
    assert.equal(fs.existsSync(path.join(r.checkout, 'leftover.log')), false);
    assert.equal(fs.existsSync(path.join(r.checkout, 'mine.txt')), true);
    assert.equal(fs.existsSync(path.join(r.checkout, 'design', 'NOTES.md')), true);
    assert.match(git(r.checkout, 'stash', 'list'), /LunaCore rollback test/);
  } finally {
    await r.done();
  }
});


test('stashPaths: staged delete and rename, a case-only rename and a nested repository leave no stray stash', async () => {
  const r = setupRepos();
  try {
    fs.writeFileSync(path.join(r.checkout, 'old.js'), 'rename me\n');
    fs.writeFileSync(path.join(r.checkout, 'Case.js'), 'case\n');
    git(r.checkout, 'add', '-A');
    git(r.checkout, 'commit', '-q', '-m', 'two more');
    fs.writeFileSync(path.join(r.checkout, 'mine.txt'), 'staged by the user\n');
    git(r.checkout, 'add', 'mine.txt');
    const baseline = await dirtyPaths(r.checkout);
    git(r.checkout, 'rm', '-q', 'app.js');
    git(r.checkout, 'mv', 'old.js', 'new.js');
    git(r.checkout, 'mv', 'Case.js', 'case.js');
    fs.mkdirSync(path.join(r.checkout, 'sub'));
    git(path.join(r.checkout, 'sub'), 'init', '-q');
    fs.writeFileSync(path.join(r.checkout, 'sub', 'x.txt'), 'nested\n');

    const paths = await newDirt(r.checkout, baseline);
    const res = await stashPaths(r.checkout, paths, 'put away test', baseline);
    assert.equal(res.ok, true, res.err);
    assert.equal(git(r.checkout, 'stash', 'list').split('\n').length, 1);
    assert.equal(read(path.join(r.checkout, 'app.js')), 'v1\n');
    assert.equal(fs.existsSync(path.join(r.checkout, 'old.js')), true);
    assert.equal(fs.existsSync(path.join(r.checkout, 'new.js')), false);
    assert.equal(fs.existsSync(path.join(r.checkout, 'sub', 'x.txt')), true, 'a nested repository stays');
    assert.equal(git(r.checkout, 'status', '--porcelain', '--', 'mine.txt'), 'A  mine.txt', "the user's index is untouched");
  } finally {
    await r.done();
  }
});

test('stashPaths: a merge the user has open is never touched', async () => {
  const r = setupRepos();
  try {
    const baseline = await dirtyPaths(r.checkout);
    git(r.checkout, 'checkout', '-q', '-b', 'side');
    fs.writeFileSync(path.join(r.checkout, 'app.js'), 'theirs\n');
    git(r.checkout, 'commit', '-qam', 'theirs');
    git(r.checkout, 'checkout', '-q', '-');
    fs.writeFileSync(path.join(r.checkout, 'app.js'), 'ours\n');
    git(r.checkout, 'commit', '-qam', 'ours');
    assert.throws(() => git(r.checkout, 'merge', '-q', 'side'));
    const before = git(r.checkout, 'ls-files', '-u');
    assert.ok(before);

    const res = await stashPaths(r.checkout, await newDirt(r.checkout, baseline), 'put away test', baseline);
    assert.equal(res.ok, false);
    assert.match(res.err, /merge is in progress/);
    assert.equal(git(r.checkout, 'ls-files', '-u'), before, 'both sides are still in the index');

    // Resolved but not committed yet: still the user's merge.
    fs.writeFileSync(path.join(r.checkout, 'app.js'), 'both\n');
    git(r.checkout, 'add', 'app.js');
    assert.equal((await stashPaths(r.checkout, ['app.js'], 'put away test', baseline)).ok, false);
    assert.equal(git(r.checkout, 'stash', 'list'), '');
    assert.equal(read(path.join(r.checkout, 'app.js')), 'both\n');
  } finally {
    await r.done();
  }
});

test('stashPaths: a file whose only copy is in the index stays there', async () => {
  const r = setupRepos();
  try {
    const baseline = await dirtyPaths(r.checkout);
    fs.writeFileSync(path.join(r.checkout, 'gone.txt'), 'only in the index\n');
    git(r.checkout, 'add', 'gone.txt');
    fs.rmSync(path.join(r.checkout, 'gone.txt'));
    fs.writeFileSync(path.join(r.checkout, 'app.js'), 'left behind\n');
    const res = await stashPaths(r.checkout, await newDirt(r.checkout, baseline), 'put away test', baseline);
    assert.equal(res.ok, true, res.err);
    assert.deepEqual(res.paths, ['app.js']);
    assert.equal(git(r.checkout, 'show', ':gone.txt'), 'only in the index');
  } finally {
    await r.done();
  }
});
