// Tests for src/lunasworkUnityDialogs.js (answer the Unity editor's modal
// dialogs) and the onStall hook of createWaits (src/lunasworkUnityEditor.js).

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

const D = require('../src/lunasworkUnityDialogs.js');
const ED = require('../src/lunasworkUnityEditor.js');

const PROJECT = path.resolve('C:/repos/blade&bullet');
const EXTERNAL = 'The open scene(s) have been modified externally';

// ---- parseDialogScan --------------------------------------------------------------------

test('parseDialogScan: no editor has the project open', () => {
  assert.deepEqual(D.parseDialogScan('NOEDITOR\r\n'), { editor: false, dialogs: [] });
});

test('parseDialogScan: the editor with no dialog, one answered, one left open', () => {
  assert.deepEqual(D.parseDialogScan(''), { editor: true, dialogs: [] });
  const out = `D\tReload\t${EXTERNAL}\tReload\tIgnore\r\nD\t\tScene(s) Have Been Modified\tSave\tDon't Save\tCancel\r\nnoise line\r\n`;
  assert.deepEqual(D.parseDialogScan(out), {
    editor: true,
    dialogs: [
      { title: EXTERNAL, buttons: ['Reload', 'Ignore'], pressed: 'Reload' },
      { title: 'Scene(s) Have Been Modified', buttons: ['Save', "Don't Save", 'Cancel'], pressed: null },
    ],
  });
});

test('parseDialogScan: control characters and long text are clipped, dialogs capped', () => {
  const long = 'x'.repeat(500);
  const { dialogs } = D.parseDialogScan(`D\t\t${long}\u0007\tOK\n`.repeat(9));
  assert.equal(dialogs.length, 5);
  assert.equal(dialogs[0].title.length, 120);
  assert.ok(!/[\x00-\x1f]/.test(dialogs[0].title)); // eslint-disable-line no-control-regex
});

// ---- stallOutcome -----------------------------------------------------------------------

test('stallOutcome: a pressed dialog is a log line and no note', () => {
  const res = { ok: true, editor: true, dialogs: [{ title: EXTERNAL, buttons: ['Reload', 'Ignore'], pressed: 'Reload' }] };
  assert.deepEqual(D.stallOutcome(res), { pressed: [`pressed 'Reload' on the editor dialog '${EXTERNAL}'`], note: null });
});

test('stallOutcome: an unknown dialog is named with its buttons for the timeout message', () => {
  const res = { ok: true, editor: true, dialogs: [{ title: 'Scene(s) Have Been Modified', buttons: ['Save', 'Cancel'], pressed: null }] };
  assert.deepEqual(D.stallOutcome(res), {
    pressed: [],
    note: "the Unity editor shows a dialog LunaCore does not answer: 'Scene(s) Have Been Modified' [Save / Cancel]",
  });
});

test('stallOutcome: nothing open, no editor, a failed check, no answer', () => {
  assert.deepEqual(D.stallOutcome({ ok: true, editor: true, dialogs: [] }), { pressed: [], note: null });
  assert.deepEqual(D.stallOutcome({ ok: true, editor: false, dialogs: [] }), { pressed: [], note: 'the dialog check found no Unity editor with this project open' });
  assert.deepEqual(D.stallOutcome({ ok: false, reason: 'timed out' }), { pressed: [], note: 'dialog check failed: timed out' });
  assert.deepEqual(D.stallOutcome(null), { pressed: [], note: null });
});

// ---- answerEditorDialogs ----------------------------------------------------------------

/** An execFile fake: records the call and answers with `reply`. */
function fakeExec(reply) {
  const calls = [];
  const exec = (bin, args, options, cb) => {
    calls.push({ bin, args, options });
    reply(cb);
  };
  return { calls, exec };
}

test('answerEditorDialogs: system PowerShell, a fixed encoded script, the path and rules only in the environment', async () => {
  const { calls, exec } = fakeExec((cb) => cb(null, `D\tReload\t${EXTERNAL}\tReload\tIgnore\n`, ''));
  const res = await D.answerEditorDialogs(PROJECT, { exec, platform: 'win32', env: { SystemRoot: 'C:\\Windows' } });

  assert.deepEqual(res, { ok: true, editor: true, dialogs: [{ title: EXTERNAL, buttons: ['Reload', 'Ignore'], pressed: 'Reload' }] });
  const [call] = calls;
  assert.equal(call.bin, path.join('C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'));
  assert.deepEqual(call.args.slice(0, 3), ['-NoProfile', '-NonInteractive', '-EncodedCommand']);
  assert.ok(!call.args.join(' ').includes(PROJECT), 'the path never reaches the command line');
  assert.equal(call.options.env[D.PROJECT_ENV], PROJECT);
  assert.equal(call.options.env[D.PRESS_ENV], `${EXTERNAL}\tReload`);
  assert.equal(call.options.timeout, D.SCAN_TIMEOUT_MS);
  assert.equal(call.options.windowsHide, true);
  const script = Buffer.from(call.args[3], 'base64').toString('utf16le');
  assert.match(script, /Win32_Process -Filter "Name='Unity\.exe'"/);
  assert.match(script, /-projectpath\\s\+/, 'the regex backslashes survive String.raw');
});

test('answerEditorDialogs: only the known dialog is pressed, and only with Reload', () => {
  assert.deepEqual(D.KNOWN_DIALOGS, [{ title: EXTERNAL, button: 'Reload' }]);
  assert.ok(Object.isFrozen(D.KNOWN_DIALOGS) && Object.isFrozen(D.KNOWN_DIALOGS[0]));
});

test('answerEditorDialogs: failures are answers, never throws', async () => {
  assert.deepEqual(await D.answerEditorDialogs(PROJECT, { platform: 'linux' }), { ok: false, reason: 'the dialog check needs Windows' });
  assert.deepEqual(await D.answerEditorDialogs('relative/dir', { platform: 'win32' }), { ok: false, reason: 'no Unity project folder' });

  const killed = fakeExec((cb) => cb(Object.assign(new Error('killed'), { killed: true }), '', ''));
  assert.deepEqual(await D.answerEditorDialogs(PROJECT, { exec: killed.exec, platform: 'win32', env: {} }), { ok: false, reason: 'timed out' });

  const broken = fakeExec((cb) => cb(new Error('exit 1'), '', 'Add-Type : compile error\r\nmore'));
  assert.deepEqual(await D.answerEditorDialogs(PROJECT, { exec: broken.exec, platform: 'win32', env: {} }), { ok: false, reason: 'Add-Type : compile error' });

  const clixml = fakeExec((cb) => cb(new Error('exit 1'), '', '#< CLIXML\r\nCannot add type. Compilation errors occurred.\r\n'));
  assert.deepEqual(await D.answerEditorDialogs(PROJECT, { exec: clixml.exec, platform: 'win32', env: {} }), { ok: false, reason: 'Cannot add type. Compilation errors occurred.' });

  const flood = fakeExec((cb) => cb(Object.assign(new Error('maxBuffer'), { killed: true, code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' }), '', ''));
  assert.deepEqual(await D.answerEditorDialogs(PROJECT, { exec: flood.exec, platform: 'win32', env: {} }), { ok: false, reason: 'too much output' });

  const throwing = (/* bin, args, options, cb */) => {
    throw new Error('spawn EPERM');
  };
  assert.deepEqual(await D.answerEditorDialogs(PROJECT, { exec: throwing, platform: 'win32', env: {} }), { ok: false, reason: 'spawn EPERM' });
});

// ---- createWaits onStall ----------------------------------------------------------------

/** A fake clock and a probe that times out like an editor behind a dialog. */
function stalledWait({ onStall }) {
  const clock = { t: 0 };
  const waits = ED.createWaits({ now: () => clock.t, sleep: async (ms) => { clock.t += ms; }, onStall });
  const blocked = async () => {
    clock.t += 30 * 1000; // the Pipeline call's own timeout
    throw Object.assign(new Error("Unity did not answer 'editor set_auto_tick' within 30000 ms"), { code: 'UNITY_PIPELINE_TIMEOUT' });
  };
  return { clock, waits, blocked };
}

test('createWaits onStall: not asked before STALL_CHECK_AFTER_MS, then at most every STALL_CHECK_EVERY_MS', async () => {
  const asked = [];
  const clock = { t: 0 };
  const waits = ED.createWaits({ now: () => clock.t, sleep: async (ms) => { clock.t += ms; }, onStall: async () => { asked.push(clock.t); return null; } });
  // A busy editor: false every poll, done at 100 s.
  await waits.pollUntil(200 * 1000, async () => clock.t >= 100 * 1000, 'never');
  assert.equal(asked[0], ED.STALL_CHECK_AFTER_MS);
  for (let i = 1; i < asked.length; i += 1) assert.ok(asked[i] - asked[i - 1] >= ED.STALL_CHECK_EVERY_MS);
  assert.equal(asked.length, 3, '20 s, 50 s, 80 s');
});

test('createWaits onStall: a dialog pressed clears the stall and the wait goes on', async () => {
  let dialog = true;
  const { waits, blocked } = stalledWait({
    onStall: async () => {
      dialog = false;
      return { pressed: ['pressed'], note: null };
    },
  });
  let answered = 0;
  await waits.pollUntil(240 * 1000, async () => {
    if (dialog) return blocked();
    answered += 1;
    return true;
  }, 'Unity did not take the auto tick');
  assert.equal(answered, 1);
});

test('createWaits onStall: a dialog nobody answers is named in the timeout message', async () => {
  const note = "the Unity editor shows a dialog LunaCore does not answer: 'Compile errors' [OK]";
  const { waits, blocked } = stalledWait({ onStall: async () => ({ pressed: [], note }) });
  await assert.rejects(waits.pollUntil(240 * 1000, blocked, 'Unity did not take the auto tick within 240s'), (err) => {
    assert.equal(err.code, ED.WAIT_TIMEOUT);
    assert.equal(err.message, `Unity did not take the auto tick within 240s (last error: Unity did not answer 'editor set_auto_tick' within 30000 ms; ${note})`);
    return true;
  });
});

test('createWaits onStall: a throwing hook is a note, never the wait\'s own failure', async () => {
  const { waits, blocked } = stalledWait({ onStall: async () => { throw new Error('boom'); } });
  await assert.rejects(waits.pollUntil(60 * 1000, blocked, 'timed out'), (err) => {
    assert.equal(err.code, ED.WAIT_TIMEOUT);
    assert.match(err.message, /; dialog check failed: boom\)$/);
    return true;
  });
});

test('createWaits without onStall: the timeout message is unchanged', async () => {
  const clock = { t: 0 };
  const waits = ED.createWaits({ now: () => clock.t, sleep: async (ms) => { clock.t += ms; } });
  await assert.rejects(waits.pollUntil(1000, async () => false, 'plain'), (err) => err.message === 'plain');
});
