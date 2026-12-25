// Tests for the limit wait of a plain tab (src/tabLimitWait.js), run on the
// real account store (src/claudeaccounts.js), the real failover
// (src/claudefailover.js) and the real resume command (src/launch.js).
//
// Why this file matters: with every account out, a stopped tab used to stand
// still after the reset until someone typed. The wait brings it back - and must
// never restart a tab that moved on meanwhile, or one God Mode looks after.

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createTabLimitWait, CHECK_EVERY_MS, OWN_RESET_GRACE_MS } = require('../src/tabLimitWait');
const { createTabFailover, liveConversationId, limitResetNotice, accountSwitchNotice, LIMIT_RESET_MESSAGE } = require('../src/claudefailover');
const { createClaudeAccounts, ACCOUNT_ENV } = require('../src/claudeaccounts');
const { withAccountResume } = require('../src/launch');

const fakeToken = (ch) => ['sk', 'ant', 'oat01', ch.repeat(40)].join('-');
const UUID_1 = '123e4567-e89b-12d3-a456-426614174000';
const UUID_2 = '223e4567-e89b-12d3-a456-426614174000';
const NOW = Date.parse('2026-12-23T12:17:00Z');
const HOUR = 60 * 60 * 1000;

const fakeStorage = () => ({
  isEncryptionAvailable: () => true,
  encryptString: (s) => Buffer.from(`enc:${s}`, 'utf8'),
  decryptString: (b) => b.toString('utf8').replace(/^enc:/, ''),
});

/** Two accounts, A and B, and tabs on A, wired the way src/main.js does it. */
function makeHarness(t, { owned = new Set(), onDisk = () => true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-limitwait-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const clock = { now: NOW };
  const accounts = createClaudeAccounts({
    file: () => path.join(dir, 'claude-accounts.local.json'),
    safeStorage: fakeStorage,
    now: () => clock.now,
  });
  const a = accounts.add('A', fakeToken('a')).id;
  const b = accounts.add('B', fakeToken('b')).id;
  const sessions = new Map();
  const working = new Set();
  const exited = new Set();
  const launches = [];
  const notices = [];
  const lines = [];
  const timers = new Set();

  function restart(session) {
    session.accountId = accounts.authLayer({ PATH: 'x' })[ACCOUNT_ENV] || null;
    session.proc = {};
    launches.push({
      sessionId: session.id,
      accountId: session.accountId,
      command: withAccountResume('claude', session.resumeId, null, session.resumeMessage || null),
    });
    session.transcriptId = session.resumeId;
    session.resumeId = null;
    session.resumeMessage = null;
  }

  function openTab(id, transcriptId, extra = {}) {
    const session = { id, profileId: 'claude', accountId: a, transcriptId, proc: {}, alive: true, ownBackend: false, readOnly: false, ...extra };
    sessions.set(id, session);
    return session;
  }

  const isCurrent = (session) => sessions.get(session.id) === session;
  const { continueTab } = createTabFailover({
    accounts,
    getProfile: () => ({ command: 'claude', args: [] }),
    withAccountResume,
    restartSession: restart,
    hasTranscript: onDisk,
    send: (_channel, payload) => notices.push(payload.data),
    isCurrent,
    now: () => clock.now,
  });
  const wait = createTabLimitWait({
    freeAccount: () => accounts.freeAccount(),
    conversationOf: liveConversationId,
    isCurrent,
    isWorking: (session) => working.has(session.id),
    claudeOpen: async (session) => !exited.has(session.id),
    hasOwner: (session) => owned.has(session.id),
    continueTab,
    now: () => clock.now,
    every: (fn, ms) => {
      const timer = { fn, ms };
      timers.add(timer);
      return () => timers.delete(timer);
    },
    log: (line) => lines.push(line),
  });
  /** Moves the clock to `at` and fires every timer once. */
  const lookAt = async (at) => {
    clock.now = at;
    for (const timer of [...timers]) await timer.fn();
  };
  return { a, b, accounts, sessions, working, exited, launches, notices, lines, timers, openTab, wait, lookAt };
}

test('every account out: the tab goes on after its own reset, on the same account and conversation', async (t) => {
  const h = makeHarness(t);
  const tab = h.openTab('s1', UUID_1);
  h.accounts.markLimited(h.a, NOW + HOUR);
  h.accounts.markLimited(h.b, NOW + 3 * HOUR);
  assert.equal(h.wait.hold(tab, NOW + HOUR), true);
  assert.deepEqual([...h.timers].map((x) => x.ms), [CHECK_EVERY_MS]);

  await h.lookAt(NOW + HOUR - 1000);
  assert.deepEqual(h.launches, [], 'not before the reset');

  await h.lookAt(NOW + HOUR + OWN_RESET_GRACE_MS);
  assert.equal(h.launches.length, 1);
  assert.equal(h.launches[0].accountId, h.a);
  assert.ok(h.launches[0].command.includes(LIMIT_RESET_MESSAGE), h.launches[0].command);
  assert.ok(h.launches[0].command.endsWith(`--resume ${UUID_1}`));
  assert.deepEqual(h.notices, [limitResetNotice('A', 'en')]);
  assert.equal(h.timers.size, 0, 'nothing held, no timer left');
});

test('the other account resets first: the tab goes on there, without waiting for its own', async (t) => {
  const h = makeHarness(t);
  const tab = h.openTab('s1', UUID_1);
  h.accounts.markLimited(h.a, NOW + 3 * HOUR);
  h.accounts.markLimited(h.b, NOW + HOUR);
  h.wait.hold(tab, NOW + 3 * HOUR);

  await h.lookAt(NOW + HOUR + 1000);
  assert.deepEqual(h.launches.map((l) => l.accountId), [h.b]);
  assert.ok(h.launches[0].command.includes('another Claude account'));
  assert.deepEqual(h.notices, [accountSwitchNotice('A', 'B', 'en')]);
});

test('Claude Code gets a minute to continue by itself at its own reset', async (t) => {
  const h = makeHarness(t);
  const tab = h.openTab('s1', UUID_1);
  h.accounts.markLimited(h.a, NOW + HOUR);
  h.accounts.markLimited(h.b, NOW + 3 * HOUR);
  h.wait.hold(tab, NOW + HOUR);

  await h.lookAt(NOW + HOUR + 1000);
  assert.deepEqual(h.launches, []);
  h.wait.release('s1'); // its turn started
  await h.lookAt(NOW + 2 * HOUR);
  assert.deepEqual(h.launches, []);
  assert.equal(h.timers.size, 0);
});

test('a tab that is working is never restarted under its own turn', async (t) => {
  const h = makeHarness(t);
  h.wait.hold(h.openTab('s1', UUID_1), null);
  h.working.add('s1');
  await h.lookAt(NOW + HOUR);
  assert.deepEqual(h.launches, []);
  h.working.delete('s1');
  await h.lookAt(NOW + 2 * HOUR);
  assert.equal(h.launches.length, 1, 'it went quiet without finishing a turn');
});

test('a tab is continued once, not on every look', async (t) => {
  const h = makeHarness(t);
  const one = h.openTab('s1', UUID_1);
  const two = h.openTab('s2', UUID_2);
  h.wait.hold(one, null);
  h.wait.hold(two, null);
  assert.equal(h.timers.size, 1, 'one timer for all tabs');
  await h.lookAt(NOW + 1000);
  await h.lookAt(NOW + 2000);
  assert.deepEqual(h.launches.map((l) => l.sessionId), ['s1', 's2']);
});

test('a tab that moved on meanwhile is left alone', async (t) => {
  const changes = {
    closed: (h) => h.sessions.delete('s1'),
    restarted: (h, tab) => { tab.proc = {}; },
    'process gone': (h, tab) => { tab.alive = false; },
    'another conversation (/clear)': (h, tab) => { tab.watcher = { sessionUuid: UUID_2 }; },
  };
  for (const [name, change] of Object.entries(changes)) {
    const h = makeHarness(t);
    const tab = h.openTab('s1', UUID_1);
    h.wait.hold(tab, null);
    change(h, tab);
    await h.lookAt(NOW + HOUR);
    assert.deepEqual(h.launches, [], name);
    assert.equal(h.timers.size, 0, name);
  }
});

test('tabs that are not ours to continue are never held', async (t) => {
  const h = makeHarness(t, { owned: new Set(['worker']) });
  const tabs = [
    h.openTab('worker', UUID_1),
    h.openTab('own', UUID_1, { ownBackend: true }),
    h.openTab('phone', UUID_1, { readOnly: true }),
    h.openTab('login', UUID_1, { accountId: null }),
    h.openTab('blank', null),
  ];
  for (const tab of tabs) assert.equal(h.wait.hold(tab, NOW + HOUR), false, tab.id);
  assert.equal(h.timers.size, 0);
});

test('a conversation that is not on disk is not restarted, and the log says so', async (t) => {
  const h = makeHarness(t, { onDisk: () => false });
  h.wait.hold(h.openTab('s1', UUID_1), null);
  await h.lookAt(NOW + HOUR);
  assert.deepEqual(h.launches, []);
  assert.match(h.lines[0], /s1.*cannot be continued/);
});

test('a failing account store is logged and the tab stays held for the next look', async () => {
  const lines = [];
  let broken = true;
  let look = null;
  const continued = [];
  const session = { id: 's1', accountId: 'a', transcriptId: UUID_1, proc: {}, alive: true };
  const wait = createTabLimitWait({
    freeAccount: () => {
      if (broken) throw new Error('store unreadable');
      return { id: 'a', label: 'A' };
    },
    conversationOf: liveConversationId,
    isCurrent: () => true,
    isWorking: () => false,
    claudeOpen: async () => true,
    hasOwner: () => false,
    continueTab: (s) => continued.push(s.id) > 0,
    every: (fn) => {
      look = fn;
      return () => {};
    },
    log: (line) => lines.push(line),
  });
  wait.hold(session, null);
  await look();
  assert.match(lines[0], /store unreadable/);
  assert.deepEqual(continued, []);
  broken = false;
  await look();
  assert.deepEqual(continued, ['s1']);
});

test('Claude closed in the tab: whatever runs there now is not ended', async (t) => {
  const h = makeHarness(t);
  h.wait.hold(h.openTab('s1', UUID_1), null);
  h.exited.add('s1'); // /exit, then a dev server in the same shell
  await h.lookAt(NOW + HOUR);
  assert.deepEqual(h.launches, []);
  assert.match(h.lines[0], /Claude was closed/);
  assert.equal(h.timers.size, 0);
});

test('a tab that moves on while the process list is read is left alone, and looks never overlap', async () => {
  const answers = [];
  const continued = [];
  let look = null;
  const session = { id: 's1', accountId: 'a', transcriptId: UUID_1, proc: {}, alive: true };
  const wait = createTabLimitWait({
    freeAccount: () => ({ id: 'a', label: 'A' }),
    conversationOf: liveConversationId,
    isCurrent: () => true,
    isWorking: () => false,
    claudeOpen: () => new Promise((resolve) => { answers.push(resolve); }),
    hasOwner: () => false,
    continueTab: (s) => continued.push(s.id) > 0,
    every: (fn) => {
      look = fn;
      return () => {};
    },
  });
  wait.hold(session, null);
  const first = look();
  await look();
  assert.equal(answers.length, 1, 'the second look waits for the first');
  wait.release('s1'); // Mati typed
  answers[0](true);
  await first;
  assert.deepEqual(continued, []);
});

test('three accounts out, the tab ended on the last one: it goes on with whichever resets first', async (t) => {
  const h = makeHarness(t);
  const c = h.accounts.add('C', fakeToken('c')).id;
  const tab = h.openTab('s1', UUID_1, { accountId: c });
  // A ran out first in the morning, then B, then C, where the tab stopped.
  h.accounts.markLimited(h.a, NOW + HOUR);
  h.accounts.markLimited(h.b, NOW + 2 * HOUR);
  h.accounts.markLimited(c, NOW + 5 * HOUR);
  assert.equal(h.accounts.freeAccount(), null);
  assert.equal(h.wait.hold(tab, NOW + 5 * HOUR), true);

  await h.lookAt(NOW + HOUR - 1000);
  assert.deepEqual(h.launches, []);
  await h.lookAt(NOW + HOUR + 1000);
  assert.deepEqual(h.launches.map((l) => l.accountId), [h.a], 'not C, which resets four hours later');
  assert.ok(h.launches[0].command.endsWith(`--resume ${UUID_1}`), 'the same conversation');
});

test('only a God Mode worker is left to its run: the design-pack interview waits like any tab', () => {
  const { hasGodModeMarker, godModeTask } = require('../src/orchestraFollowupsLaunch');
  assert.equal(hasGodModeMarker(null), false);
  assert.equal(hasGodModeMarker({ briefPath: 'x' }), false, 'lunasworkipc.js startInterview');
  assert.equal(hasGodModeMarker(godModeTask({ briefPath: 'x' }, { runId: 'r1', packageId: 'p1', followups: false })), true);
  const main = fs.readFileSync(path.join(__dirname, '..', 'src', 'main.js'), 'utf8');
  assert.match(main, /hasOwner: \(session\) => hasGodModeMarker\(session\.launchTask\) \|\| orchestraRuns\.ownsSession\(session\.id\)/);
});
