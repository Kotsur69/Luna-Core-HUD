// The phone's cloud transport (mobile/src/cloud.js) over the real supabase-js,
// with a fake network, localStorage and IndexedDB.
//
//   offline with an expired access token the app opens on what it keeps; a
//   session the server refused does not, and an expired one never sends;
//   a full pull from rev 0 now and then brings back a row the cursor passed.
import { test, before, beforeEach, after, mock } from 'node:test';
import assert from 'node:assert/strict';

const URL_ = 'https://phonetest.supabase.co';
const CONFIG = { url: URL_, publishableKey: 'sb_publishable_test_0123456789' };
const SESSION_KEY = 'sb-phonetest-auth-token';
const USER = { id: '5f0c1c56-1111-4222-8333-444455556666', email: 'me@example.test', user_metadata: { user_name: 'me' } };
const DAY = 24 * 60 * 60 * 1000;

const disk = new Map(); // IndexedDB
const local = new Map(); // localStorage
/** The fake server: `net` = 'ok' | 'offline'; `auth` = what a refresh answers. */
const server = { net: 'ok', auth: 'ok', rows: [], failFrom: null, failPush: false, pushRows: [], requests: [] };

function fakeIndexedDB() {
  const later = (tx, fn) => {
    const req = {};
    setImmediate(() => {
      req.result = fn();
      tx.oncomplete?.();
    });
    return req;
  };
  const db = {
    createObjectStore: () => {},
    transaction: () => {
      const tx = {};
      tx.objectStore = () => ({
        get: (k) => later(tx, () => structuredClone(disk.get(k))),
        put: (v, k) => later(tx, () => void disk.set(k, structuredClone(v))),
        delete: (k) => later(tx, () => void disk.delete(k)),
        clear: () => later(tx, () => disk.clear()),
        getAllKeys: () => later(tx, () => [...disk.keys()]),
        count: () => later(tx, () => disk.size),
      });
      return tx;
    },
  };
  return {
    open: () => {
      const req = { result: db };
      setImmediate(() => req.onsuccess?.());
      return req;
    },
  };
}

const session = (expiresInMs) => ({
  access_token: `token-${expiresInMs}`,
  refresh_token: 'refresh-1',
  token_type: 'bearer',
  expires_in: 3600,
  expires_at: Math.floor((Date.now() + expiresInMs) / 1000),
  user: USER,
});

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

async function fakeFetch(input, init = {}) {
  const url = new URL(typeof input === 'string' ? input : input.url);
  const from = url.pathname.endsWith('/sync_units') ? Number(url.searchParams.get('rev').slice('gt.'.length)) : null;
  server.requests.push({ path: url.pathname, query: url.searchParams, from, body: init.body });
  if (server.net === 'offline') throw new TypeError('Failed to fetch');
  if (url.pathname === '/auth/v1/token') {
    if (server.auth === 'rejected') return json({ error_code: 'refresh_token_not_found', code: 400, msg: 'Invalid Refresh Token' }, 400);
    return json({ ...session(60 * 60 * 1000), access_token: 'token-fresh', refresh_token: 'refresh-2' });
  }
  if (from !== null) {
    if (server.failFrom === from) return json({ message: 'boom', code: 'XX000' }, 500);
    const limit = Number(url.searchParams.get('limit'));
    const mine = url.searchParams.get('scope') === 'eq.todos' ? server.rows : [];
    return json(mine.filter((r) => r.rev > from).sort((a, b) => a.rev - b.rev).slice(0, limit));
  }
  if (url.pathname === '/rest/v1/rpc/push_units') return server.failPush ? json({ message: 'down' }, 503) : json(null);
  if (url.pathname === '/rest/v1/push_subscriptions') return server.pushRows ? json(server.pushRows) : json({ message: 'denied' }, 403);
  if (url.pathname === '/rest/v1/host_commands') return json({ id: 'c1' }, 201);
  if (url.pathname === '/rest/v1/snapshots') return json([{ machine: 'KT-PC', data: { v: 1 }, updated_at: '2026-12-01T00:00:00Z' }]);
  return json({});
}

let createCloud;
const set = (name, value) => Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });

before(async () => {
  set('indexedDB', fakeIndexedDB());
  set('localStorage', { getItem: (k) => local.get(k) ?? null, setItem: (k, v) => void local.set(k, String(v)), removeItem: (k) => void local.delete(k) });
  set('window', globalThis);
  set('document', { visibilityState: 'visible', addEventListener: () => {}, removeEventListener: () => {} });
  set('location', { href: 'https://phone.example/', origin: 'https://phone.example', pathname: '/', hostname: 'phone.example' });
  set('navigator', { onLine: true });
  set('addEventListener', () => {});
  set('removeEventListener', () => {});
  set('BroadcastChannel', undefined);
  set('fetch', fakeFetch);
  ({ createCloud } = await import('../mobile/src/cloud.js'));
});

beforeEach(() => {
  disk.clear();
  local.clear();
  navigator.onLine = true;
  Object.assign(server, { net: 'ok', auth: 'ok', rows: [], failFrom: null, failPush: false, requests: [] });
});

// The library retries a refresh for 25 s while offline: let it answer, or the process lingers.
after(() => Object.assign(server, { net: 'ok', auth: 'rejected' }));

const login = (expiresInMs) => local.set(SESSION_KEY, JSON.stringify(session(expiresInMs)));
const goOffline = () => {
  server.net = 'offline';
  navigator.onLine = false;
};
const asked = (part) => server.requests.filter((r) => r.path.includes(part));
const unit = (rev, k, v, u = rev) => ({ key: k, value: v, u, deleted_at: null, rev, machine: 'KT-PC' });
const STATE = `scope:${USER.id}:todos`;
async function until(done, ms = 3000) {
  const end = Date.now() + ms;
  while (!done() && Date.now() < end) await new Promise((r) => setTimeout(r, 10));
}

// ---- offline with an expired access token ----

test('offline with an expired token: the app opens, reads its cache and queues writes', async () => {
  login(-2 * 60 * 60 * 1000);
  disk.set(STATE, { cursor: 4, pushed: {}, mirror: { a: { v: { text: 'milk' }, u: 4, d: null } } });
  disk.set(`snap:${USER.id}:host`, [{ machine: 'KT-PC' }]);
  goOffline();
  const cloud = createCloud(CONFIG);
  const events = [];
  cloud.onAuth((u) => events.push(u));

  const user = await cloud.opening();
  assert.equal(user.id, USER.id);
  assert.equal(user.user_metadata.user_name, 'me');
  assert.equal((await cloud.state('todos')).mirror.a.v.text, 'milk');
  assert.deepEqual(await cloud.cachedSnapshots('host'), [{ machine: 'KT-PC' }]);

  const saved = await cloud.write('todos', { k: 'b', v: { text: 'bread' }, u: 9, d: null });
  assert.equal(saved.queued, true);
  assert.equal(saved.mirror.b.v.text, 'bread');
  assert.equal(await cloud.pending(), 1);
  assert.deepEqual(events, [], 'not reported as a sign-out: that would wipe the cache');
});

test('an expired session never sends: no host command, no push, no read with the public key', async () => {
  login(-2 * 60 * 60 * 1000);
  goOffline();
  const cloud = createCloud(CONFIG);
  const signed = { command: { host: 'KT-PC', kind: 'chat.end', payload: {}, nonce: 'n', expires_at: Date.now() + 1000 }, sig: 's', grant: {} };
  await assert.rejects(cloud.hostCommand(signed), /offline/);
  await assert.rejects(cloud.pull('todos'), /offline/);
  for (const read of [() => cloud.snapshots('host'), () => cloud.hostSessions(), () => cloud.hostEvents('s'), () => cloud.google({ action: 'events' })]) await assert.rejects(read(), /offline/);
  await assert.rejects(cloud.savePush({ endpoint: 'https://x', p256dh: 'p', auth: 'a' }), /offline/);
  assert.equal(await cloud.user(), null, 'not a live session');
  assert.deepEqual(asked('/rest/'), []);
  assert.deepEqual(asked('/functions/'), []);
});

test('a network that only looks up: the app opens after a short wait, not after 25 s', async () => {
  login(-2 * 60 * 60 * 1000);
  server.net = 'offline'; // navigator.onLine still says true
  const cloud = createCloud(CONFIG, { refreshWaitMs: 40 });
  const at = Date.now();
  assert.equal((await cloud.opening()).id, USER.id);
  assert.ok(Date.now() - at < 2000);
});

test('back online: the refreshed session is reported and works again', async () => {
  login(-2 * 60 * 60 * 1000);
  goOffline();
  const cloud = createCloud(CONFIG);
  const events = [];
  cloud.onAuth((u) => events.push(u && u.id));
  await cloud.opening();
  server.net = 'ok';
  navigator.onLine = true;
  await until(() => events.length > 0, 8000);
  assert.equal(events[0], USER.id);
  assert.equal((await cloud.user()).id, USER.id);
  assert.equal((await cloud.snapshots('host')).length, 1);
});

test('a session the server refused goes to the login screen, also when the app was already open', async () => {
  login(-2 * 60 * 60 * 1000);
  server.auth = 'rejected';
  const refused = createCloud(CONFIG);
  assert.equal(await refused.opening(), null);
  assert.equal(local.has(SESSION_KEY), false);

  // Opened offline first; the refusal comes with the network.
  login(-2 * 60 * 60 * 1000);
  goOffline();
  const cloud = createCloud(CONFIG);
  const events = [];
  cloud.onAuth((u) => events.push(u));
  assert.equal((await cloud.opening()).id, USER.id);
  server.net = 'ok';
  navigator.onLine = true;
  await until(() => events.length > 0, 8000);
  assert.equal(events[0], null, 'reported as signed out');
  assert.equal(await cloud.opening(), null);
});

test('never logged in, or a broken stored session: the login screen', async () => {
  goOffline();
  assert.equal(await createCloud(CONFIG).opening(), null);
  for (const bad of ['{', '"text"', JSON.stringify({ ...session(-1000), user: { id: 5 } }), JSON.stringify({ user: USER })]) {
    local.set(SESSION_KEY, bad);
    assert.equal(await createCloud(CONFIG).opening(), null, bad.slice(0, 20));
  }
});

test('logging out offline forgets the session on this device', async () => {
  login(-2 * 60 * 60 * 1000);
  disk.set(STATE, { cursor: 4, pushed: {}, mirror: {} });
  goOffline();
  const cloud = createCloud(CONFIG);
  await cloud.opening();
  await cloud.logout();
  assert.equal(local.has(SESSION_KEY), false);
  assert.equal(disk.size, 0);
  assert.equal(await createCloud(CONFIG).opening(), null, 'the next start asks to log in');
});

test('reachable: only with a network and a session the server takes', async () => {
  login(DAY);
  const cloud = createCloud(CONFIG);
  assert.equal(await cloud.reachable(), true);
  navigator.onLine = false;
  assert.equal(await cloud.reachable(), false, 'a valid token does not help without a network');
  login(-2 * 60 * 60 * 1000);
  assert.equal(await cloud.reachable(), false);
});

test('hasPush: whether the server still holds this subscription', async () => {
  login(DAY);
  const cloud = createCloud(CONFIG);
  server.pushRows = [{ id: 'p1' }];
  assert.equal(await cloud.hasPush('https://web.push.apple.com/a?b=c'), true);
  assert.equal(asked('/push_subscriptions')[0].query.get('endpoint'), 'eq.https://web.push.apple.com/a?b=c');
  server.pushRows = [];
  assert.equal(await cloud.hasPush('https://web.push.apple.com/a?b=c'), false);
  server.pushRows = null;
  await assert.rejects(cloud.hasPush('https://web.push.apple.com/a'), /push-failed/, 'a failed read is not "gone"');
});

// ---- the full pull ----

const reads = () => server.requests.filter((r) => r.from !== null).map((r) => r.from);
/** Logged in, on a clock the test moves. */
function onClock(t) {
  mock.timers.enable({ apis: ['Date'], now: Date.now() });
  t.after(() => mock.timers.reset());
  login(365 * DAY);
  return { later: (ms) => mock.timers.setTime(Date.now() + ms) };
}

test('a row the cursor stepped over comes back with a full pull, once and then every 7 days', async (t) => {
  const clock = onClock(t);
  disk.set(STATE, { cursor: 10, pushed: {}, mirror: { a: { v: 1, u: 10, d: null } } });
  server.rows = [unit(7, 'missed', { text: 'lost' }), unit(10, 'a', 1)];
  const cloud = createCloud(CONFIG);

  const s = await cloud.pull('todos');
  assert.deepEqual(s.mirror.missed.v, { text: 'lost' });
  assert.deepEqual(reads(), [10, 0]);
  assert.equal(disk.get(STATE).cursor, 10, 'the cursor stays');

  await cloud.pull('todos');
  assert.deepEqual(reads(), [10, 0, 10], 'done for this scope');
  assert.deepEqual((await cloud.state('todos')).mirror, s.mirror);
  const kept = structuredClone(disk.get(STATE));
  clock.later(6 * DAY);
  await cloud.pull('todos');
  assert.equal(reads().filter((r) => r === 0).length, 1);
  await cloud.pull('life');
  assert.equal(disk.get(`scope:${USER.id}:life`), undefined, 'an empty scope keeps nothing');
  clock.later(DAY);
  await cloud.pull('todos');
  assert.equal(reads().filter((r) => r === 0).length, 3, 'todos twice, life once');
  assert.deepEqual(disk.get(STATE), kept, 'nothing new on the server: nothing changed here');
});

test('a new device reads everything once: its first pull is the full one', async (t) => {
  onClock(t);
  server.rows = [unit(3, 'a', 1), unit(8, 'b', 2)];
  const cloud = createCloud(CONFIG);
  assert.deepEqual(Object.keys((await cloud.pull('todos')).mirror), ['a', 'b']);
  await cloud.pull('todos');
  assert.deepEqual(reads(), [0, 8]);
});

test('a full pull goes page by page and the stored cursor never drops', async (t) => {
  onClock(t);
  disk.set(STATE, { cursor: 5000, pushed: {}, mirror: {} });
  server.rows = Array.from({ length: 2300 }, (_, i) => unit(i + 1, `k${i + 1}`, i));
  const cloud = createCloud(CONFIG);
  const s = await cloud.pull('todos');
  assert.equal(Object.keys(s.mirror).length, 2300);
  assert.deepEqual(reads(), [5000, 0, 1000, 2000]);
  assert.equal(disk.get(STATE).cursor, 5000);
});

test('a full pull that failed halfway is not done: the normal pull stands, the next one tries again', async (t) => {
  onClock(t);
  const warned = t.mock.method(console, 'warn', () => {});
  disk.set(STATE, { cursor: 5000, pushed: {}, mirror: {} });
  server.rows = [...Array.from({ length: 1001 }, (_, i) => unit(i + 1, `k${i + 1}`, i)), unit(5001, 'new', 1)];
  server.failFrom = 1000;
  const cloud = createCloud(CONFIG);
  const s = await cloud.pull('todos');
  assert.equal(s.mirror.new.v, 1);
  assert.equal(warned.mock.calls.filter((c) => String(c.arguments[0]).includes('full pull failed')).length, 1);
  assert.equal(disk.get(STATE).cursor, 5001);

  server.failFrom = null;
  assert.equal(Object.keys((await cloud.pull('todos')).mirror).length, 1002);
  await cloud.pull('todos');
  assert.deepEqual(reads(), [5000, 0, 1000, 5001, 0, 1000, 5001]);
});

test('a full pull keeps writes still waiting to be sent', async (t) => {
  onClock(t);
  disk.set(STATE, { cursor: 10, pushed: {}, mirror: {} });
  disk.set(`out:${USER.id}:todos`, { a: { k: 'a', v: 'mine', u: 50, d: null }, old: { k: 'old', v: 'stale', u: 1, d: null } });
  server.rows = [unit(4, 'a', 'theirs', 40), unit(5, 'old', 'newer', 60)];
  server.failPush = true;
  const s = await createCloud(CONFIG).pull('todos');
  assert.equal(s.mirror.a.v, 'mine', 'the queued edit is newer than the server row');
  assert.equal(s.mirror.old.v, 'newer', 'a newer change from a PC wins, as always');
  assert.deepEqual(Object.keys(disk.get(`out:${USER.id}:todos`)), ['a']);
  assert.equal(s.pending, 1);
});
