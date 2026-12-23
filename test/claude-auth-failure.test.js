// Tests for the rejected-token (401) path: detection in the transcript
// (src/observer.js authFailureFrom + src/claudeauthfail.js), the account store
// skipping a dead account (src/claudeaccounts.js markAuthFailed), and the tab
// moving off it (src/claudefailover.js authFailoverTab).
//
// Why this file matters: a 401 used to read as a dropped connection, so
// auto-proceed pasted "continue" into the same dead token forever and the
// failover never left the account.

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { authFailureFrom, usageLimitFrom } = require('../src/observer');
const { isAuthFailure } = require('../src/claudeauthfail');
const { createClaudeAccounts, ACCOUNT_ENV } = require('../src/claudeaccounts');
const { createTabFailover, authNotice } = require('../src/claudefailover');
const { withAccountResume } = require('../src/launch');

/** A fake setup-token, assembled at runtime so no secret-shaped literal sits in the source. */
const fakeToken = (ch) => ['sk', 'ant', 'oat01', ch.repeat(40)].join('-');
const UUID = '123e4567-e89b-12d3-a456-426614174000';
const TS = '2026-11-30T16:00:00.000Z';

const errorEntry = (text, extra = {}) => JSON.stringify({
  type: 'assistant',
  timestamp: TS,
  message: { model: '<synthetic>', role: 'assistant', stop_reason: 'stop_sequence', content: [{ type: 'text', text }] },
  isApiErrorMessage: true,
  ...extra,
});
const REJECTED = 'Please run /login · API Error: 401 OAuth access token is invalid.';

const fakeStorage = () => ({
  isEncryptionAvailable: () => true,
  encryptString: (s) => Buffer.from(`enc:${s}`, 'utf8'),
  decryptString: (b) => b.toString('utf8').replace(/^enc:/, ''),
});

function makeStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-authfail-'));
  const file = path.join(dir, 'claude-accounts.local.json');
  const clock = { now: 1_000_000 };
  const store = createClaudeAccounts({ file: () => file, safeStorage: fakeStorage, now: () => clock.now });
  return { store, file, clock, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

test('authFailureFrom: the 401 entry from a real transcript is a rejected token', () => {
  assert.equal(authFailureFrom(errorEntry(REJECTED)), true);
  assert.equal(authFailureFrom(errorEntry('Auth failed', { apiErrorStatus: 401 })), true);
  assert.equal(usageLimitFrom(errorEntry(REJECTED)), null, 'a 401 is not a usage limit');
});

test('authFailureFrom: a dropped connection and a limit are not a rejected token', () => {
  assert.equal(authFailureFrom(errorEntry('API Error: Connection lost mid-response.')), false);
  assert.equal(authFailureFrom(errorEntry("You've hit your 5-hour limit · resets 9:40pm", { apiErrorStatus: 429 })), false);
  // Plain assistant text quoting the error is not an error entry.
  const plain = JSON.stringify({ timestamp: TS, message: { role: 'assistant', content: REJECTED } });
  assert.equal(authFailureFrom(plain), false);
});

test('authFailureFrom: `since` keeps an old banner from a resumed conversation as history', () => {
  const at = Date.parse(TS);
  assert.equal(authFailureFrom(errorEntry(REJECTED), at + 1), false);
  assert.equal(authFailureFrom(errorEntry(REJECTED), at), true);
});

test('isAuthFailure: status or text', () => {
  assert.equal(isAuthFailure({ apiErrorStatus: 401 }, ''), true);
  assert.equal(isAuthFailure({}, 'OAuth token has been revoked'), true);
  assert.equal(isAuthFailure({ apiErrorStatus: 500 }, 'Internal server error'), false);
});

test('markAuthFailed: the dead account is skipped, survives a reload, and clearLimit lifts it', (t) => {
  const { store, file, clock, cleanup } = makeStore();
  t.after(cleanup);
  const a = store.add('A', fakeToken('a')).id;
  const b = store.add('B', fakeToken('b')).id;
  assert.equal(store.active().id, a);

  const res = store.markAuthFailed(a);
  assert.deepEqual(res, { from: { id: a, label: 'A' }, next: { id: b, label: 'B' } });
  assert.equal(store.active().id, b);
  const view = store.list().accounts;
  assert.equal(view[0].authFailed, true);
  assert.equal(view[1].authFailed, false);

  // An unrelated save (rename) keeps the mark; a second process sees it.
  assert.equal(store.rename(b, 'Bee').ok, true);
  const other = createClaudeAccounts({ file: () => file, safeStorage: fakeStorage, now: () => clock.now });
  assert.equal(other.active().id, b);
  assert.equal(other.list().accounts[0].authFailed, true);

  assert.equal(store.clearLimit(a).ok, true);
  assert.equal(store.active().id, a);
  assert.equal(store.list().accounts[0].authFailed, false);
});

test('markAuthFailed: every token dead -> no account, the default /login runs', (t) => {
  const { store, cleanup } = makeStore();
  t.after(cleanup);
  const a = store.add('A', fakeToken('a')).id;
  assert.equal(store.markAuthFailed(a).next, null);
  assert.equal(store.active(), null);
  assert.deepEqual(store.authLayer({ PATH: 'x' }), {}, 'no token injected: the CLI uses its own /login');
  assert.equal(store.freeAccount(), null);
});

test('authFailedAccounts / authLayerOf / clearAuthFailed: what the automatic re-check needs', (t) => {
  const { store, clock, cleanup } = makeStore();
  t.after(cleanup);
  const a = store.add('A', fakeToken('a')).id;
  const b = store.add('B', fakeToken('b')).id;
  assert.deepEqual(store.authFailedAccounts(), []);
  store.markAuthFailed(a);
  assert.deepEqual(store.authFailedAccounts(), [{ id: a, label: 'A', since: clock.now }]);
  // The account's own token, even while it is marked and not the active one.
  assert.deepEqual(store.authLayerOf(a), { CLAUDE_CODE_OAUTH_TOKEN: fakeToken('a'), [ACCOUNT_ENV]: a });
  assert.deepEqual(store.authLayerOf('nope'), {});

  // A cooldown on the same account survives: only the 401 mark is lifted.
  store.markLimited(a, clock.now + 60_000);
  assert.equal(store.clearAuthFailed(a).ok, true);
  assert.deepEqual(store.authFailedAccounts(), []);
  assert.equal(store.list().accounts[0].authFailed, false);
  assert.ok(store.list().accounts[0].limitedUntil, 'the limit stays');
  assert.equal(store.active().id, b);
  assert.deepEqual(store.clearAuthFailed(a), { ok: true, changed: false }, 'clearing twice is fine');
});

test('clearAuthFailed(id, since): a newer 401 that landed during the re-check stays', (t) => {
  const { store, clock, cleanup } = makeStore();
  t.after(cleanup);
  const a = store.add('A', fakeToken('a')).id;
  store.markAuthFailed(a);
  const checked = store.authFailedAccounts()[0].since;
  clock.now += 30_000;
  store.markAuthFailed(a);
  assert.deepEqual(store.clearAuthFailed(a, checked), { ok: true, changed: false });
  assert.equal(store.authFailedAccounts().length, 1);
  assert.equal(store.clearAuthFailed(a, clock.now).changed, true);
  assert.deepEqual(store.authFailedAccounts(), []);
});

function makeFailover(store, clock, hasTranscript) {
  const launches = [];
  const sent = [];
  const sessions = new Map();
  function launch(session) {
    const env = { PATH: 'x', ...store.authLayer({ PATH: 'x' }) };
    session.accountId = env[ACCOUNT_ENV] || null;
    launches.push({ accountId: session.accountId, token: env.CLAUDE_CODE_OAUTH_TOKEN });
  }
  const { authFailoverTab } = createTabFailover({
    accounts: store,
    getProfile: () => ({ command: 'claude', args: [] }),
    withAccountResume,
    restartSession: launch,
    hasTranscript,
    send: (channel, payload) => sent.push({ channel, payload }),
    isCurrent: (s) => sessions.get(s.id) === s,
    now: () => clock.now,
    defer: (fn) => fn(),
  });
  const openTab = () => {
    const s = { id: 's1', profileId: 'claude', transcriptId: UUID, resumeId: null };
    launch(s);
    sessions.set(s.id, s);
    return s;
  };
  return { authFailoverTab, launches, sent, openTab };
}

test('authFailoverTab: the tab resumes on the next account with a notice', (t) => {
  const { store, clock, cleanup } = makeStore();
  t.after(cleanup);
  store.add('A', fakeToken('a'));
  const b = store.add('B', fakeToken('b')).id;
  const h = makeFailover(store, clock);
  const tab = h.openTab();

  assert.equal(h.authFailoverTab(tab), true);
  assert.equal(tab.accountId, b);
  assert.equal(h.launches.at(-1).token, fakeToken('b'));
  assert.equal(tab.resumeId, UUID);
  assert.equal(h.sent.at(-1).payload.data, authNotice('A', 'B', 'en'));
});

test('authFailoverTab: last account dead -> resumes on the default login', (t) => {
  const { store, clock, cleanup } = makeStore();
  t.after(cleanup);
  store.add('A', fakeToken('a'));
  const h = makeFailover(store, clock);
  const tab = h.openTab();

  assert.equal(h.authFailoverTab(tab), true);
  assert.equal(tab.accountId, null);
  assert.equal(h.launches.at(-1).token, undefined);
  assert.equal(h.sent.at(-1).payload.data, authNotice('A', '', 'en'));
});

test('authFailoverTab: a tab on the default login only gets a notice (no restart loop)', (t) => {
  const { store, clock, cleanup } = makeStore();
  t.after(cleanup);
  const h = makeFailover(store, clock);
  const tab = h.openTab();
  const before = h.launches.length;

  assert.equal(h.authFailoverTab(tab), false);
  assert.equal(h.launches.length, before);
  assert.equal(h.sent.at(-1).payload.data, authNotice(null, null, 'en'));
});

test('authNotice: Polish text has no diacritics', () => {
  assert.doesNotMatch(authNotice('A', 'B', 'pl') + authNotice(null, null, 'pl'), /[ąćęłńóśźż]/i);
});

test('authFailoverTab: after /resume or /clear the tab continues the conversation it is on', (t) => {
  const { store, clock, cleanup } = makeStore();
  t.after(cleanup);
  store.add('A', fakeToken('a'));
  store.add('B', fakeToken('b'));
  const h = makeFailover(store, clock);
  const tab = h.openTab();
  const live = '323e4567-e89b-12d3-a456-426614174000';
  tab.watcher = { sessionUuid: live };

  assert.equal(h.authFailoverTab(tab), true);
  assert.equal(tab.resumeId, live);
});

test('authFailoverTab: a conversation that is not on disk is not restarted', (t) => {
  const { store, clock, cleanup } = makeStore();
  t.after(cleanup);
  store.add('A', fakeToken('a'));
  store.add('B', fakeToken('b'));
  const h = makeFailover(store, clock, () => false);
  const tab = h.openTab();

  assert.equal(h.authFailoverTab(tab), false);
  assert.equal(h.launches.length, 1, 'only the first launch');
  assert.equal(h.sent.length, 1, 'the 401 notice is still shown');
});
