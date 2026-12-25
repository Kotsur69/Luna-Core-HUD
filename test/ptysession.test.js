// What a tab remembers about its terminal process, and what a restart must
// forget: the approval prompt that was on screen, the signal edges, the last
// output. Plus the two moments the old process can still get in the way: its
// late output, and a resize between its exit and the exit event.

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { freshScan, scanOutput, connectOutput, disconnectOutput, resizePty } = require('../src/ptysession');

const TRIGGERS = { approvalPrompt: ['Do you want to proceed?'], usageLimit: ['usage limit reached'] };

/** A fake node-pty process: onData() with a disposable, say() prints. */
function fakeProc() {
  let listener = null;
  return {
    onData: (fn) => {
      listener = fn;
      return { dispose: () => { listener = null; } };
    },
    say: (data) => listener && listener(data),
  };
}

test('an approval prompt is announced once per appearance, not once per repaint', () => {
  const session = { ...freshScan() };
  assert.equal(scanOutput(session, 'Do you want to proceed?', TRIGGERS).approval, true);
  assert.equal(scanOutput(session, 'Do you want to proceed?', TRIGGERS).approval, false);
  assert.equal(scanOutput(session, 'x'.repeat(600), TRIGGERS).approval, false, 'scrolled away');
  session.approvalShowing = false; // answered: main.js noteInput()
  assert.equal(scanOutput(session, 'Do you want to proceed?', TRIGGERS).approval, true);
});

test('a phrase split across two chunks still matches', () => {
  const session = { ...freshScan() };
  assert.equal(scanOutput(session, 'Do you want to pro', TRIGGERS).approval, false);
  assert.equal(scanOutput(session, 'ceed?', TRIGGERS).approval, true);
});

test('after a restart the new process\'s approval prompt is announced', () => {
  const session = { ...freshScan() };
  const old = fakeProc();
  const heard = [];
  connectOutput(session, old, (data) => heard.push(scanOutput(session, data, TRIGGERS)));
  old.say('Do you want to proceed? usage limit reached');
  assert.deepEqual(heard.pop(), { approval: true, signals: ['usageLimit'] });

  // Restarted while the prompt was still unanswered.
  disconnectOutput(session);
  const next = fakeProc();
  connectOutput(session, next, (data) => heard.push(scanOutput(session, data, TRIGGERS)));
  next.say('Do you want to proceed? usage limit reached');
  assert.deepEqual(heard.pop(), { approval: true, signals: ['usageLimit'] });
});

test('output the old process still flushes after a restart reaches nobody', () => {
  const session = { ...freshScan() };
  const old = fakeProc();
  const next = fakeProc();
  const heard = [];
  connectOutput(session, old, (data) => heard.push(data));
  disconnectOutput(session);
  old.say('late'); // between the kill and the new process
  connectOutput(session, next, (data) => heard.push(data));
  old.say('later');
  next.say('new');
  assert.deepEqual(heard, ['new']);
  disconnectOutput(session);
  disconnectOutput(session); // a closed tab, twice: no error
});

test('resizing a process that already exited is logged, not thrown', () => {
  const lines = [];
  const log = (line) => lines.push(line);
  const sizes = [];
  assert.equal(resizePty({ resize: (c, r) => sizes.push([c, r]) }, 80, 24, log), true);
  assert.deepEqual([sizes, lines], [[[80, 24]], []]);
  const exited = { resize: () => { throw new Error('Cannot resize a pty that has already exited'); } };
  assert.equal(resizePty(exited, 80, 24, log), false);
  assert.match(lines[0], /already exited/);
  assert.equal(resizePty(null, 80, 24, log), false, 'a tab without a process');
  assert.equal(lines.length, 1);
});

test('main.js uses these for every process it starts, tears down and resizes', () => {
  // main.js boots Electron and has no test seam, so its source is read.
  const main = fs.readFileSync(path.join(__dirname, '..', 'src', 'main.js'), 'utf8');
  const part = (from, to) => main.slice(main.indexOf(from), main.indexOf(to, main.indexOf(from)));
  assert.match(part('const proc = pty.spawn(', 'proc.onExit('), /connectOutput\(session, proc, \(data\) => \{/);
  assert.doesNotMatch(main, /proc\.onData\(/);
  assert.match(part('function teardownSession(', '\n}'), /disconnectOutput\(session\);[\s\S]*old\.kill\(\)/);
  assert.match(part("ipcMain.on('pty:resize'", '\n  });'), /resizePty\(session\.proc, cols, rows\)/);
});
