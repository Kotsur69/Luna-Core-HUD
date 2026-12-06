// Tests for src/lunasworkDialogSweep.js: while a Luna's Work run on a Unity
// project is active, the editors of the project and of its God Mode worktrees
// are checked for the "modified externally" dialog on a timer.

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

const S = require('../src/lunasworkDialogSweep.js');
const D = require('../src/lunasworkUnityDialogs.js');

const REPO = path.resolve('C:/repos/blade&bullet');
const WORKTREES = path.resolve('C:/repos/.luna-worktrees/blade&bullet');
const EXTERNAL = 'The open scene(s) have been modified externally';

// ---- sweepTarget ------------------------------------------------------------------------

const deps = (profile) => ({
  projectOf: (id) => (id === 'p1' ? { id, repoPath: REPO } : null),
  profileFor: () => profile,
});

test('sweepTarget: an active Unity run gives its worktree root only - never the main checkout editor', () => {
  // The main editor can be Mati's own (C11 wheel): an unasked Reload there could drop his unsaved edits.
  // It keeps the stall-only path (createWaits onStall), which fires only when the playtest is blocked.
  assert.deepEqual(S.sweepTarget({ active: true, projectId: 'p1' }, deps({ adapter: 'unity' })), { roots: [WORKTREES] });
  assert.deepEqual(S.sweepTarget({ active: true, projectId: 'p1' }, deps({ adapter: 'unity', unityProjectSubdir: 'Game' })), { roots: [WORKTREES] });
});

test('sweepTarget: nothing to sweep without an active Unity run on a known project', () => {
  assert.equal(S.sweepTarget({ active: false, projectId: 'p1' }, deps({ adapter: 'unity' })), null);
  assert.equal(S.sweepTarget({ active: true, projectId: 'p1' }, deps({ adapter: 'web' })), null);
  assert.equal(S.sweepTarget({ active: true, projectId: 'p1' }, deps(null)), null);
  assert.equal(S.sweepTarget({ active: true, projectId: 'other' }, deps({ adapter: 'unity' })), null);
  assert.equal(S.sweepTarget(null, deps({ adapter: 'unity' })), null);
  const relative = { projectOf: () => ({ repoPath: 'repos/blade&bullet' }), profileFor: () => ({ adapter: 'unity' }) };
  assert.equal(S.sweepTarget({ active: true, projectId: 'p1' }, relative), null);
});

test('sweepTarget: a throwing lookup is no target, never a throw', () => {
  const broken = { projectOf: () => { throw new Error('settings unreadable'); }, profileFor: () => ({ adapter: 'unity' }) };
  assert.equal(S.sweepTarget({ active: true, projectId: 'p1' }, broken), null);
});

// ---- createDialogSweep ------------------------------------------------------------------

function harness({ target = { roots: [WORKTREES] }, replies = [] } = {}) {
  const calls = [];
  const lines = [];
  const timers = [];
  const queue = [...replies];
  const sweep = S.createDialogSweep({
    target: () => target,
    answer: async (dir, opts) => {
      calls.push({ dir, opts });
      const next = queue.shift();
      if (next instanceof Error) throw next;
      return next || { ok: true, editor: true, dialogs: [] };
    },
    log: (l) => lines.push(l),
    setTimer: (fn, ms) => {
      const t = { fn, ms, cleared: false, unref() { this.unrefd = true; } };
      timers.push(t);
      return t;
    },
    clearTimer: (t) => { t.cleared = true; },
  });
  return { sweep, calls, lines, timers };
}

test('createDialogSweep: start sets one unref\'d timer at SWEEP_EVERY_MS; stop clears it', () => {
  const { sweep, timers } = harness();
  sweep.start();
  sweep.start();
  assert.equal(timers.length, 1);
  assert.equal(timers[0].ms, S.SWEEP_EVERY_MS);
  assert.equal(timers[0].unrefd, true);
  sweep.stop();
  assert.equal(timers[0].cleared, true);
});

test('createDialogSweep: a tick asks for the worktree editors only, and logs what it pressed', async () => {
  const pressed = { ok: true, editor: true, dialogs: [{ title: EXTERNAL, buttons: ['Reload', 'Ignore'], pressed: 'Reload' }] };
  const { sweep, calls, lines } = harness({ replies: [pressed] });
  await sweep.tick();
  assert.deepEqual(calls, [{ dir: null, opts: { roots: [WORKTREES] } }]);
  assert.deepEqual(lines, [`[lunaswork] Unity: pressed 'Reload' on the editor dialog '${EXTERNAL}'`]);
});

test('createDialogSweep: no target, no editor and no dialog are silent', async () => {
  const none = harness({ target: null });
  await none.sweep.tick();
  assert.equal(none.calls.length, 0);
  const quiet = harness({ replies: [{ ok: true, editor: false, dialogs: [] }, { ok: true, editor: true, dialogs: [] }] });
  await quiet.sweep.tick();
  await quiet.sweep.tick();
  assert.deepEqual(quiet.lines, []);
});

test('createDialogSweep: a dialog LunaCore does not answer is logged once while it stays open', async () => {
  const open = { ok: true, editor: true, dialogs: [{ title: 'Scene(s) Have Been Modified', buttons: ['Save', 'Cancel'], pressed: null }] };
  const { sweep, lines } = harness({ replies: [open, open, { ok: true, editor: true, dialogs: [] }, open] });
  for (let i = 0; i < 4; i++) await sweep.tick(); // eslint-disable-line no-await-in-loop
  const note = "[lunaswork] Unity: the Unity editor shows a dialog LunaCore does not answer: 'Scene(s) Have Been Modified' [Save / Cancel]";
  assert.deepEqual(lines, [note, note], 'once, and again only after it closed and came back');
});

test('createDialogSweep: a failed check is logged once per reason, a throwing answer too', async () => {
  const { sweep, lines } = harness({ replies: [{ ok: false, reason: 'timed out' }, { ok: false, reason: 'timed out' }, new Error('boom')] });
  for (let i = 0; i < 3; i++) await sweep.tick(); // eslint-disable-line no-await-in-loop
  assert.deepEqual(lines, ['[lunaswork] Unity: dialog check failed: timed out', '[lunaswork] Unity: dialog check failed: boom']);
});

test('createDialogSweep: a throwing target is logged, never an unhandled rejection', async () => {
  const lines = [];
  const sweep = S.createDialogSweep({ target: () => { throw new Error('status broke'); }, answer: async () => ({}), log: (l) => lines.push(l) });
  await sweep.tick();
  await sweep.tick();
  assert.deepEqual(lines, ['[lunaswork] Unity: dialog check failed: status broke']);
});

test('createDialogSweep: a tick while the last scan still runs is skipped', async () => {
  let release;
  const calls = [];
  const sweep = S.createDialogSweep({
    target: () => ({ projectDir: REPO, roots: [] }),
    answer: (dir) => {
      calls.push(dir);
      return new Promise((r) => { release = r; });
    },
    log: () => {},
  });
  const first = sweep.tick();
  await sweep.tick();
  assert.equal(calls.length, 1);
  release({ ok: true, editor: true, dialogs: [] });
  await first;
  sweep.tick();
  assert.equal(calls.length, 2);
  release({ ok: true, editor: true, dialogs: [] });
});

// ---- answerEditorDialogs roots ----------------------------------------------------------

function fakeExec(stdout) {
  const calls = [];
  return { calls, exec: (bin, args, options, cb) => { calls.push({ bin, args, options }); cb(null, stdout, ''); } };
}

test('answerEditorDialogs: worktree roots reach the script through the environment only', async () => {
  const { calls, exec } = fakeExec('NOEDITOR\n');
  const other = path.resolve('C:/repos/.luna-worktrees/other');
  const res = await D.answerEditorDialogs(REPO, { exec, platform: 'win32', env: {}, roots: [WORKTREES, other] });
  assert.deepEqual(res, { ok: true, editor: false, dialogs: [] });
  assert.equal(calls[0].options.env[D.ROOTS_ENV], `${WORKTREES}\n${other}`);
  assert.ok(!calls[0].args.join(' ').includes(WORKTREES));
  const script = Buffer.from(calls[0].args[3], 'base64').toString('utf16le');
  assert.ok(script.indexOf("'NOEDITOR'") < script.indexOf('Add-Type -TypeDefinition'),'no editor answers before the C# helper is compiled');
});

test('answerEditorDialogs: without roots the roots variable is empty', async () => {
  const { calls, exec } = fakeExec('');
  await D.answerEditorDialogs(REPO, { exec, platform: 'win32', env: { [D.ROOTS_ENV]: 'C:\\leftover' } });
  assert.equal(calls[0].options.env[D.ROOTS_ENV], '');
});

test('answerEditorDialogs: a bad worktree root is refused before anything runs', async () => {
  const { calls, exec } = fakeExec('');
  const driveRoot = path.parse(WORKTREES).root;
  for (const roots of [['relative/dir'], [`${WORKTREES}\nC:\\x`], 'C:\\not-a-list', [WORKTREES, WORKTREES, WORKTREES, WORKTREES, WORKTREES], [driveRoot]]) {
    // eslint-disable-next-line no-await-in-loop
    assert.deepEqual(await D.answerEditorDialogs(REPO, { exec, platform: 'win32', env: {}, roots }), { ok: false, reason: 'bad worktree folder' });
  }
  assert.equal(calls.length, 0);
});

test('answerEditorDialogs: worktree roots alone, without a project folder; neither is refused', async () => {
  const { calls, exec } = fakeExec('NOEDITOR\n');
  assert.deepEqual(await D.answerEditorDialogs(null, { exec, platform: 'win32', env: {}, roots: [WORKTREES] }), { ok: true, editor: false, dialogs: [] });
  assert.equal(calls[0].options.env[D.PROJECT_ENV], '');
  assert.equal(calls[0].options.env[D.ROOTS_ENV], WORKTREES);
  assert.deepEqual(await D.answerEditorDialogs(null, { exec, platform: 'win32', env: {} }), { ok: false, reason: 'no Unity project folder' });
  const script = Buffer.from(calls[0].args[3], 'base64').toString('utf16le');
  assert.match(script, /IsPathRooted\(\$dir\)/, 'a relative -projectpath is skipped, never resolved against our cwd');
});

test('answerEditorDialogs: the real script answers NOEDITOR for a project no editor has open', { skip: process.platform !== 'win32' }, async () => {
  const nowhere = path.join(require('os').tmpdir(), `luna-no-unity-${process.pid}`);
  const res = await D.answerEditorDialogs(nowhere, { roots: [path.join(nowhere, 'wt')] });
  assert.deepEqual(res, { ok: true, editor: false, dialogs: [] });
});
