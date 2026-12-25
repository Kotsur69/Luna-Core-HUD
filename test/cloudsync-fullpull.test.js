// ============================================================================
// LunaCore - cloud transport: the weekly read from the start (src/cloudsync.js)
// ----------------------------------------------------------------------------
// Two devices pushing at once could commit out of the order of `rev`: a pull in
// between moved its cursor over a row it never saw. The server now takes one
// push per user at a time (20261225120000_push_units_order.sql); rows skipped
// before that come back when a scope is read from the start again.
// ============================================================================

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createCloudSync, PAGE, FULL_PULL_MS } = require('../src/cloudsync.js');

const T0 = Date.parse('2026-12-25T12:00:00Z');

/** One scope of sync_units; `hidden` rows exist but are not visible yet (their push has not committed). */
function setup(t, { stateFile = null } = {}) {
  const dir = stateFile ? null : fs.mkdtempSync(path.join(os.tmpdir(), 'lc-fullpull-'));
  if (dir) t.after(() => fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 5 }));
  const file = stateFile || path.join(dir, 'cloud-sync.local.json');
  const clock = { now: T0 };
  const server = { rows: [], hidden: new Set(), from: [], failAt: null };
  const client = {
    from: () => {
      const q = {};
      const chain = {
        select: () => chain,
        eq: () => chain,
        gt: (_col, v) => ((q.from = v), chain),
        order: () => chain,
        limit: (n) => ((q.limit = n), chain),
        then: (ok, no) =>
          Promise.resolve().then(() => {
            server.from.push(q.from);
            if (server.failAt === server.from.length) return { data: null, error: { message: 'offline' } };
            const data = server.rows.filter((r) => r.rev > q.from && !server.hidden.has(r.key)).sort((a, b) => a.rev - b.rev).slice(0, q.limit);
            return { data, error: null };
          }).then(ok, no),
      };
      return chain;
    },
    rpc: async () => ({ data: null, error: null }),
  };
  const pulled = [];
  const make = () => createCloudSync({ client, machine: 'DESK', stateFile: file, onPulled: (s) => pulled.push(s), now: () => clock.now, scopes: ['memory'] });
  const put = (key, rev, u = T0 - 1000, machine = 'OTHER') => server.rows.push({ key, value: { key }, u, deleted_at: null, rev, machine });
  const state = () => JSON.parse(fs.readFileSync(file, 'utf8')).scopes.memory;
  return { file, clock, server, pulled, make, put, state };
}
const keysOf = (cloud) => cloud.peers('memory')[0].units.map((x) => x.k).sort();

test('a row the cursor stepped over comes back within a week, and counts as news', async (t) => {
  const s = setup(t);
  s.put('late', 10);
  s.put('early', 11);
  s.server.hidden.add('late'); // rev 10 commits after rev 11
  const cloud = s.make();
  await cloud.syncNow();
  assert.deepEqual(keysOf(cloud), ['early']);
  s.server.hidden.clear();

  s.clock.now += FULL_PULL_MS - 1;
  s.pulled.length = 0;
  await cloud.syncNow();
  assert.deepEqual(keysOf(cloud), ['early'], 'an ordinary pull asks only after the cursor');

  s.clock.now += 1;
  await cloud.syncNow();
  assert.deepEqual(keysOf(cloud), ['early', 'late']);
  assert.deepEqual(s.pulled, ['memory']);
  assert.equal(s.state().cursor, 11, 'the cursor never goes back');
});

test('a state file from an older version is read from the start once, then by cursor', async (t) => {
  const s = setup(t);
  s.put('a', 5);
  fs.writeFileSync(s.file, JSON.stringify({ v: 1, user: null, scopes: { memory: { cursor: 7, pushed: {}, mirror: {} } } }));
  const cloud = s.make();
  await cloud.syncNow();
  assert.deepEqual(keysOf(cloud), ['a']);
  await cloud.syncNow();
  assert.deepEqual(s.server.from, [7, 0, 7], 'the new rows first, then everything');
  assert.equal(s.state().full, T0);
  // A restart remembers it.
  await s.make().syncNow();
  assert.deepEqual(s.server.from, [7, 0, 7, 7]);
});

test('reading everything again is no news when nothing is new', async (t) => {
  const s = setup(t);
  s.put('a', 5);
  const cloud = s.make();
  await cloud.syncNow();
  s.pulled.length = 0;
  s.clock.now += FULL_PULL_MS;
  await cloud.syncNow();
  assert.equal(s.server.from.at(-1), 0);
  assert.deepEqual(s.pulled, []);
});

test('it pages by the last row, and a failed page is not taken for a full read', async (t) => {
  const s = setup(t);
  for (let i = 1; i <= PAGE + 3; i++) s.put(`k${i}`, i);
  s.server.failAt = 2;
  const cloud = s.make();
  assert.equal((await cloud.syncNow()).ok, false);
  assert.equal(s.state().full, undefined);
  await cloud.syncNow();
  assert.deepEqual(s.server.from, [0, PAGE, PAGE, 0, PAGE], 'the page that failed, then all of it');
  assert.equal(keysOf(cloud).length, PAGE + 3);
  assert.equal(s.state().full, T0);
});

test('a full read that keeps failing does not hold back new rows', async (t) => {
  const s = setup(t);
  s.put('old', 5);
  const cloud = s.make();
  await cloud.syncNow();
  s.clock.now += FULL_PULL_MS;
  s.put('new', 9);
  s.server.failAt = s.server.from.length + 2; // the read from the start
  s.pulled.length = 0;
  const before = s.state().full;
  assert.equal((await cloud.syncNow()).ok, true, 'the push and the other scopes go on');
  assert.equal(s.state().cursor, 9, 'the new row is in');
  assert.deepEqual(s.pulled, ['memory']);
  assert.equal(s.state().full, before, 'and the full read is tried again next time');
});

test('a last full read in the future (a wrong clock) does not block the next one', async (t) => {
  const s = setup(t);
  s.put('a', 5);
  const cloud = s.make();
  await cloud.syncNow();
  s.clock.now -= FULL_PULL_MS;
  await cloud.syncNow();
  assert.deepEqual(s.server.from, [0, 5, 0]);
});

test('the migration takes the lock before the insert that draws the revs', () => {
  const dir = path.join(__dirname, '..', 'supabase', 'migrations');
  const last = fs.readdirSync(dir).filter((f) => /function public\.push_units\(/.test(fs.readFileSync(path.join(dir, f), 'utf8'))).sort().at(-1);
  const sql = fs.readFileSync(path.join(dir, last), 'utf8');
  const lock = sql.indexOf('perform pg_advisory_xact_lock(');
  assert.ok(lock > 0 && lock < sql.indexOf('insert into public.sync_units'), last);
  assert.match(sql, /security invoker/);
});
