// Tests for the check that a tab moved to another account really came back
// (src/claudeResumeCheck.js) and for what src/claudefailover.js does when not.
//
// Why this file matters: `claude --resume` can refuse to start. The tab then
// sat on a bare shell prompt all night while LunaCore counted it as moved.

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { createResumeCheck, OLD_PROCESS_WRITE_MS } = require('../src/claudeResumeCheck');
const { hasChildProcess, runsClaude } = require('../src/sessionProcs');
const { createTabFailover } = require('../src/claudefailover');
const { withAccountResume } = require('../src/launch');

const UUID = '123e4567-e89b-12d3-a456-426614174000';
const flush = async () => { for (let i = 0; i < 20; i += 1) await Promise.resolve(); };

/** A check whose waits pass at once; `running` answers each look in turn. */
function makeCheck({ running = [], lastWrite = () => 0, current = () => true, log = () => {} } = {}) {
  const clock = { now: 1_000_000 };
  const looks = [];
  const check = createResumeCheck({
    isCurrent: current,
    cliRunning: async (session) => {
      looks.push(session.id);
      const answer = running[Math.min(looks.length, running.length) - 1];
      if (answer instanceof Error) throw answer;
      return answer;
    },
    lastWriteAt: () => lastWrite(clock),
    now: () => clock.now,
    wait: async (ms) => { clock.now += ms; },
    log,
  });
  return { check, looks };
}

const tab = () => ({ id: 's1', proc: { pid: 100 } });

test('resume check: a CLI running under the shell at the last look means it started', async () => {
  assert.equal(await makeCheck({ running: [true, true] }).check(tab(), UUID), 'started');
  assert.equal(await makeCheck({ running: [false, true] }).check(tab(), UUID), 'started', 'a slow start');
});

test('resume check: a CLI that was still starting at the first look and then refused did fail', async () => {
  assert.equal(await makeCheck({ running: [true, false] }).check(tab(), UUID), 'failed');
  const dead = makeCheck({ running: [false, false] });
  assert.equal(await dead.check(tab(), UUID), 'failed');
  assert.equal(dead.looks.length, 2);
});

test('resume check: a conversation written to since the switch did start, even if the CLI has quit since', async () => {
  const wrote = makeCheck({ running: [false], lastWrite: (clock) => clock.now });
  assert.equal(await wrote.check(tab(), UUID), 'started');
  assert.equal(wrote.looks.length, 0, 'no process list needed');
  // The old process may still flush a last entry while it is being stopped.
  const flushed = makeCheck({ running: [false], lastWrite: () => 1_000_000 + OLD_PROCESS_WRITE_MS });
  assert.equal(await flushed.check(tab(), UUID), 'failed');
});

test('resume check: a closed or restarted tab, or an unreadable process list, is never a failure', async () => {
  assert.equal(await makeCheck({ running: [false], current: () => false }).check(tab(), UUID), 'gone');
  const session = tab();
  const restarted = makeCheck({ running: [false], lastWrite: () => { session.proc = { pid: 200 }; return 0; } });
  assert.equal(await restarted.check(session, UUID), 'gone');
  const lines = [];
  const blind = makeCheck({ running: [new Error('timed out')], log: (l) => lines.push(l) });
  assert.equal(await blind.check(tab(), UUID), 'unknown');
  assert.match(lines[0], /timed out/);
  assert.equal(await makeCheck({ running: [false] }).check({ id: 's1', proc: null }, UUID), 'unknown');
});

test('hasChildProcess: true with a CLI below the shell, false on a bare prompt', async () => {
  const rows = [
    { ProcessId: 100, ParentProcessId: 1, Name: 'powershell.exe', CommandLine: '' },
    { ProcessId: 200, ParentProcessId: 100, Name: 'claude.exe', CommandLine: '' },
    { ProcessId: 300, ParentProcessId: 1, Name: 'powershell.exe', CommandLine: '' },
  ];
  const opts = { platform: 'win32', runner: async () => JSON.stringify(rows) };
  assert.equal(await hasChildProcess(100, opts), true);
  assert.equal(await hasChildProcess(300, opts), false);
  // An empty or partial list says nothing: never "not running".
  await assert.rejects(hasChildProcess(999, opts), /not in the process list/);
  await assert.rejects(hasChildProcess(100, { ...opts, runner: async () => '' }), /not in the process list/);
});

test('runsClaude: only Claude Code below the shell counts, not what else runs there', async () => {
  const row = (ProcessId, ParentProcessId, Name, CommandLine = '') => ({ ProcessId, ParentProcessId, Name, CommandLine });
  const rows = [
    row(100, 1, 'powershell.exe'),
    row(101, 100, 'claude.exe', '"C:\\Users\\x\\.local\\bin\\claude.exe" --resume'),
    row(200, 1, 'powershell.exe'),
    row(201, 200, 'node.exe', 'node C:\\npm\\node_modules\\@anthropic-ai\\claude-code\\cli.js'),
    row(300, 1, 'powershell.exe'),
    row(301, 300, 'node.exe', 'node server.js'),
    row(400, 1, 'powershell.exe'),
  ];
  const opts = { platform: 'win32', runner: async () => JSON.stringify(rows) };
  assert.equal(await runsClaude(100, opts), true, 'native binary');
  assert.equal(await runsClaude(200, opts), true, 'npm package');
  assert.equal(await runsClaude(300, opts), false, 'a dev server');
  assert.equal(await runsClaude(400, opts), false, 'a bare prompt');
  await assert.rejects(runsClaude(999, opts), /not in the process list/);
});

/** failoverTab with a scripted outcome for each resume. */
function makeFailover(outcomes, lang = 'en') {
  const restarts = [];
  const sent = [];
  const failed = [];
  const failover = createTabFailover({
    accounts: {
      markLimited: () => ({ from: { label: 'A' }, switchTo: { id: 'b', label: 'B' } }),
      markAuthFailed: () => ({ from: { id: 'a', label: 'A' }, next: { id: 'b', label: 'B' } }),
    },
    getProfile: () => ({ command: 'claude', args: [] }),
    withAccountResume,
    restartSession: (s) => { restarts.push(s.resumeId); s.resumeId = null; },
    resumeOutcome: async () => outcomes.shift(),
    onResumeFailed: (s) => failed.push(s.id),
    send: (_channel, payload) => sent.push(payload.data),
    lang: () => lang,
    defer: (fn) => fn(),
  });
  return { ...failover, restarts, sent, failed };
}
const limitedTab = () => ({ id: 's1', profileId: 'claude', accountId: 'a', transcriptId: UUID });

test('failover: a resume that started is left alone', async () => {
  for (const outcome of ['started', 'gone', 'unknown']) {
    const h = makeFailover([outcome]);
    assert.equal(h.failoverTab(limitedTab(), null), true);
    await flush();
    assert.deepEqual([h.restarts, h.failed, h.sent.length], [[UUID], [], 1], outcome);
  }
});

test('failover: a resume that did not start is tried once more, on the same conversation', async () => {
  const h = makeFailover(['failed', 'started']);
  h.failoverTab(limitedTab(), null);
  await flush();
  assert.deepEqual(h.restarts, [UUID, UUID]);
  assert.deepEqual(h.failed, []);
});

test('failover: a second failure stops, says so in the tab and asks for Mati', async () => {
  for (const move of ['failoverTab', 'authFailoverTab']) {
    const h = makeFailover(['failed', 'failed', 'failed']);
    assert.equal(h[move](limitedTab(), null), true);
    await flush();
    assert.equal(h.restarts.length, 2, 'no endless loop');
    assert.deepEqual(h.failed, ['s1']);
    assert.match(h.sent.at(-1), new RegExp(`claude --resume ${UUID}`));
  }
});

test('failover: the notice is Polish without diacritics when the HUD is', async () => {
  const h = makeFailover(['failed', 'failed'], 'pl');
  h.failoverTab(limitedTab(), null);
  await flush();
  assert.match(h.sent.at(-1), /nie wznowila sie/);
});
