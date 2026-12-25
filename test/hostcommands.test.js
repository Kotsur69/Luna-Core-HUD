// ============================================================================
// LunaCore - the host's command loop (src/hostcommands.js)
// ----------------------------------------------------------------------------
// A fake supabase-js client over an in-memory table. Covered: the claim is
// one conditional update (two loops never run the same row), realtime only
// triggers a read, the 3 s poll takes over while the socket is down, a slow
// poll covers a socket that died without saying so, a slow command never holds
// up an approval or a stop (commands of one chat keep their order), and every
// refusal path (no verifier, bad signature, unknown kind, expiry, malformed
// row) ends as `refused` without running anything.
// ============================================================================

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { createHostCommands, cleanRow, MAX_TTL_MS, POLL_MS, SAFETY_POLL_MS } = require('../src/hostcommands.js');

const NOW = 1_800_000_000_000;
const HOST = 'MAC-1';

function row(over = {}) {
  return {
    id: `c${Math.random().toString(36).slice(2, 10)}`,
    host: HOST,
    kind: 'git.fetchAll',
    payload: {},
    nonce: 'nonce-123456',
    expires_at: new Date(NOW + 60000).toISOString(),
    sig: 'sig',
    status: 'new',
    result: null,
    created_at: new Date(NOW).toISOString(),
    ...over,
  };
}

/** Just enough of supabase-js: from().select/update().eq().order().limit(), channels. */
function fakeClient(initial = []) {
  const table = initial.map((r) => ({ ...r }));
  const channel = { statusCb: null, eventCb: null };
  function query() {
    const q = { op: 'select', patch: null, returning: false, filters: [], notIn: [], max: Infinity };
    const run = () => {
      const hits = table.filter(
        (r) => q.filters.every(([c, v]) => r[c] === v) && (!q.below || r[q.below[0]] < q.below[1]) && !q.notIn.some(([c, list]) => list.includes(r[c])),
      );
      if (q.op === 'update') {
        hits.forEach((r) => Object.assign(r, q.patch));
        return { data: q.returning ? hits.map((r) => ({ id: r.id })) : null, error: null };
      }
      return { data: hits.slice(0, q.max).map((r) => ({ ...r, payload: r.payload && typeof r.payload === 'object' ? { ...r.payload } : r.payload })), error: null };
    };
    const api = {
      select() {
        if (q.op === 'update') q.returning = true;
        return api;
      },
      update(patch) {
        q.op = 'update';
        q.patch = patch;
        return api;
      },
      eq(c, v) {
        q.filters.push([c, v]);
        return api;
      },
      lt(c, v) {
        q.below = [c, v];
        return api;
      },
      // PostgREST form: .not('id', 'in', '(a,b)').
      not(c, op, v) {
        assert.equal(op, 'in');
        q.notIn.push([c, String(v).replace(/^\(|\)$/g, '').split(',')]);
        return api;
      },
      order: () => api,
      limit(n) {
        q.max = n;
        return api;
      },
      // Runs when awaited, in one step: like a single SQL statement.
      then: (res, rej) => Promise.resolve().then(run).then(res, rej),
    };
    return api;
  }
  return {
    table,
    channel,
    from: () => query(),
    channel: () => {
      const ch = {
        on(_type, _filter, cb) {
          channel.eventCb = cb;
          return ch;
        },
        subscribe(cb) {
          channel.statusCb = cb;
          return ch;
        },
      };
      return ch;
    },
    removeChannel() {},
    _channel: channel,
  };
}

/** Manual timers: tests fire them. */
function timers() {
  const pending = new Map();
  const delays = new Map();
  let n = 0;
  return {
    setTimer: (fn, ms) => {
      pending.set(++n, fn);
      delays.set(n, ms);
      return n;
    },
    /** The delays of the timers still waiting. */
    waiting: () => [...pending.keys()].map((id) => delays.get(id)),
    clearTimer: (id) => pending.delete(id),
    async fireAll() {
      const fns = [...pending.values()];
      pending.clear();
      for (const fn of fns) await fn();
    },
    count: () => pending.size,
  };
}

const okVerify = async () => ({ ok: true });

function setup({ rows = [], verify = okVerify, handlers, client } = {}) {
  const c = client || fakeClient(rows);
  const logs = [];
  const t = timers();
  const ran = [];
  const loop = createHostCommands({
    client: c,
    host: HOST,
    verify,
    handlers: handlers || {
      'git.fetchAll': async (payload, r) => {
        ran.push(r.id);
        return { fetched: 2 };
      },
    },
    now: () => NOW,
    setTimer: t.setTimer,
    clearTimer: t.clearTimer,
    log: (line) => logs.push(line),
  });
  return { client: c, loop, logs, t, ran };
}

const settle = () => new Promise((r) => setImmediate(r));

test('a verified known command is claimed, run, and marked done with its result', async () => {
  const r = row();
  const { client, loop, ran } = setup({ rows: [r] });
  loop.start();
  await loop.read();
  assert.deepEqual(ran, [r.id]);
  assert.equal(client.table[0].status, 'done');
  assert.deepEqual(client.table[0].result, { fetched: 2 });
  loop.stop();
});

test('atomic claim: two loops on the same rows never run one twice', async () => {
  const rows = [row(), row(), row()];
  const client = fakeClient(rows);
  const a = setup({ client });
  const b = setup({ client });
  a.loop.start();
  b.loop.start();
  await Promise.all([a.loop.read(), b.loop.read()]);
  await settle();
  const all = [...a.ran, ...b.ran].sort();
  assert.deepEqual(all, rows.map((r) => r.id).sort(), 'each row ran exactly once');
  assert.ok(client.table.every((r) => r.status === 'done'));
  a.loop.stop();
  b.loop.stop();
});

test('a row already claimed elsewhere is left alone', async () => {
  const r = row({ status: 'claimed' });
  const { client, loop, ran } = setup({ rows: [r] });
  loop.start();
  await loop.read();
  assert.deepEqual(ran, []);
  assert.equal(client.table[0].status, 'claimed');
  loop.stop();
});

test('another host\'s rows are never read', async () => {
  const { client, loop, ran } = setup({ rows: [row({ host: 'OTHER' })] });
  loop.start();
  await loop.read();
  assert.deepEqual(ran, []);
  assert.equal(client.table[0].status, 'new');
  loop.stop();
});

test('realtime only triggers a read; the poll takes over while it is down', async () => {
  const { client, loop, ran, t } = setup();
  loop.start();
  await settle();
  client._channel.statusCb('SUBSCRIBED');
  assert.equal(loop.isPolling(), false);
  // An event: a debounced read, which finds the new row in the table.
  const r1 = row();
  client.table.push(r1);
  client._channel.eventCb({ new: { id: 'forged', kind: 'evil.kind' } });
  await t.fireAll();
  await settle();
  assert.deepEqual(ran, [r1.id], 'the event payload itself is never acted on');

  client._channel.statusCb('CHANNEL_ERROR');
  assert.equal(loop.isPolling(), true);
  const r2 = row();
  client.table.push(r2);
  await t.fireAll(); // one 3 s poll tick
  await settle();
  assert.deepEqual(ran, [r1.id, r2.id]);
  assert.ok(t.count() >= 1, 'the next poll is scheduled');

  client._channel.statusCb('SUBSCRIBED');
  assert.equal(loop.isPolling(), false);
  loop.stop();
});

test('refused: no verifier injected -> nothing runs', async () => {
  const { client, loop, ran, logs } = setup({ rows: [row()], verify: null });
  loop.start();
  await loop.read();
  assert.deepEqual(ran, []);
  assert.equal(client.table[0].status, 'refused');
  assert.deepEqual(client.table[0].result, { error: 'no-verifier' });
  assert.ok(logs.some((l) => l.includes('no-verifier')));
  loop.stop();
});

test('refused: the verifier says no, or throws', async () => {
  const a = setup({ rows: [row()], verify: async () => ({ ok: false, reason: 'bad-signature' }) });
  a.loop.start();
  await a.loop.read();
  assert.equal(a.client.table[0].status, 'refused');
  assert.deepEqual(a.client.table[0].result, { error: 'bad-signature' });
  assert.deepEqual(a.ran, []);

  const b = setup({ rows: [row()], verify: async () => { throw new Error('boom'); } });
  b.loop.start();
  await b.loop.read();
  assert.equal(b.client.table[0].status, 'refused');
  assert.deepEqual(b.ran, []);
  a.loop.stop();
  b.loop.stop();
});

test('refused and logged: an unknown kind', async () => {
  const { client, loop, logs } = setup({ rows: [row({ kind: 'shell.exec' })] });
  loop.start();
  await loop.read();
  assert.equal(client.table[0].status, 'refused');
  assert.deepEqual(client.table[0].result, { error: 'unknown-kind' });
  assert.ok(logs.some((l) => l.includes('shell.exec') && l.includes('unknown-kind')));
  loop.stop();
});

test('refused: prototype keys are no handlers', async () => {
  const { client, loop } = setup({ rows: [row({ kind: 'constructor.x' }), row({ kind: 'to.String' })] });
  loop.start();
  await loop.read();
  assert.ok(client.table.every((r) => r.status === 'refused'));
  loop.stop();
});

test('refused: expired, or an expiry further out than allowed', async () => {
  const { client, loop, ran } = setup({
    rows: [
      row({ expires_at: new Date(NOW - 1).toISOString() }),
      row({ expires_at: new Date(NOW + MAX_TTL_MS + 1000).toISOString() }),
    ],
  });
  loop.start();
  await loop.read();
  assert.deepEqual(ran, []);
  assert.deepEqual(client.table.map((r) => r.result.error), ['expired', 'expiry-too-far']);
  loop.stop();
});

test('refused: a malformed row is claimed and refused, never run', async () => {
  const { client, loop, ran } = setup({ rows: [row({ payload: 'not-an-object' }), row({ kind: 'bad kind!' })] });
  loop.start();
  await loop.read();
  assert.deepEqual(ran, []);
  assert.ok(client.table.every((r) => r.status === 'refused' && r.result.error === 'malformed'));
  loop.stop();
});

test('a handler that throws ends as failed with the message', async () => {
  const { client, loop } = setup({
    rows: [row()],
    handlers: {
      'git.fetchAll': async () => {
        throw new Error('network down');
      },
    },
  });
  loop.start();
  await loop.read();
  assert.equal(client.table[0].status, 'failed');
  assert.deepEqual(client.table[0].result, { error: 'network down' });
  loop.stop();
});

test('the handler gets a copy: it cannot change what the verifier saw', async () => {
  let seen = null;
  const { loop } = setup({
    rows: [row({ payload: { a: 1 } })],
    verify: async (r) => {
      seen = r.payload;
      return { ok: true };
    },
    handlers: {
      'git.fetchAll': async (payload) => {
        payload.a = 2;
        return {};
      },
    },
  });
  loop.start();
  await loop.read();
  assert.deepEqual(seen, { a: 1 });
  loop.stop();
});

test('J-M7: a failed final write is retried, so the row does not stay claimed', async () => {
  const r = row();
  const client = fakeClient([r]);
  const from = client.from;
  let failures = 2;
  // The first two writes of the final status fail, the third goes through.
  client.from = () => {
    const q = from();
    const update = q.update;
    q.update = (patch) => {
      if (patch.status === 'done' && failures-- > 0) return { eq: () => ({ eq: async () => ({ error: { code: 'fetch failed' } }) }) };
      return update(patch);
    };
    return q;
  };
  const { loop, t, logs } = setup({ client });
  loop.start();
  const reading = loop.read();
  for (let i = 0; i < 10 && client.table[0].status !== 'done'; i++) {
    await settle();
    await t.fireAll();
  }
  await reading;
  assert.equal(client.table[0].status, 'done');
  assert.equal(logs.filter((l) => l.includes('writing done failed')).length, 2);
  loop.stop();
});

test('J-M7: a stop/start does not fail a command this process is still running', async () => {
  const id = '0d7c4f2e-1111-4222-8333-444455556666';
  let release;
  const handlers = { 'git.fetchAll': () => new Promise((res) => (release = res)) };
  const client = fakeClient([row({ id })]);
  const { loop } = setup({ client, handlers });
  loop.start();
  const reading = loop.read();
  for (let i = 0; i < 5 && !release; i++) await settle();
  assert.equal(client.table[0].status, 'claimed');
  // The row ages past the max expiry while it runs; then the host restarts.
  client.table[0].created_at = new Date(NOW - MAX_TTL_MS - 1000).toISOString();
  loop.stop();
  loop.start();
  await settle();
  await settle();
  assert.equal(client.table[0].status, 'claimed', 'not failed as host-restarted');
  release({ ok: 1 });
  await reading;
  await settle();
  assert.equal(client.table[0].status, 'done');
  loop.stop();
});

test('a result JSON cannot hold fails the row instead of leaving it claimed', async () => {
  const r = row();
  const handlers = { 'git.fetchAll': async () => ({ n: 1n }) };
  const { client, loop } = setup({ rows: [r], handlers });
  loop.start();
  await loop.read();
  assert.equal(client.table[0].status, 'failed');
  loop.stop();
});

test('cleanRow: shape checks', () => {
  assert.ok(cleanRow(row()));
  assert.equal(cleanRow(row({ expires_at: 'never' })), null);
  assert.equal(cleanRow(row({ nonce: 5 })), null);
  assert.equal(cleanRow(row({ id: '' })), null);
  assert.equal(cleanRow(null), null);
});

test('start: a claim left by a crashed run is failed once past the max expiry', async () => {
  const old = row({ status: 'claimed', created_at: new Date(NOW - MAX_TTL_MS - 1000).toISOString() });
  const fresh = row({ status: 'claimed' });
  const { client, loop } = setup({ rows: [old, fresh] });
  loop.start();
  await loop.read();
  await settle();
  assert.equal(client.table[0].status, 'failed');
  assert.deepEqual(client.table[0].result, { error: 'host-restarted' });
  assert.equal(client.table[1].status, 'claimed', 'one maybe still running elsewhere is left alone');
  loop.stop();
});

// ---- slow commands (one lane per family, one per chat) ----

const CHAT_A = 'aaaaaaaa-1111-4222-8333-444455556666';
const CHAT_B = 'bbbbbbbb-1111-4222-8333-444455556666';
const uuidOf = (n) => `0d7c4f2e-1111-4222-8333-${String(n).padStart(12, '0')}`;

/** Handlers that note when they start; the kinds in `slow` end only when released. */
function slowHandlers(kinds, slow) {
  const started = [];
  const release = new Map();
  const handlers = Object.fromEntries(
    kinds.map((kind) => [
      kind,
      (payload, r) => {
        started.push(r.id);
        return slow.includes(kind) ? new Promise((res) => release.set(r.id, () => res({ ok: 1 }))) : Promise.resolve({ ok: 1 });
      },
    ]),
  );
  return { handlers, started, release };
}

async function until(done, tries = 40) {
  for (let i = 0; i < tries && !done(); i++) await settle();
}

test('a slow command does not hold up an approval, a stop, or a command that arrives later', async () => {
  const slow = row({ id: uuidOf(1), kind: 'news.scan' });
  const approve = row({ id: uuidOf(2), kind: 'chat.approve', payload: { requestId: 'r1' } });
  const stop = row({ id: uuidOf(3), kind: 'chat.interrupt', payload: { sessionId: CHAT_A } });
  const { handlers, started, release } = slowHandlers(['news.scan', 'chat.approve', 'chat.interrupt', 'chat.end'], ['news.scan']);
  const { client, loop, t } = setup({ rows: [slow, approve, stop], handlers });
  const status = (id) => client.table.find((r) => r.id === id).status;
  loop.start();
  await until(() => status(stop.id) === 'done');
  assert.deepEqual([slow, approve, stop].map((r) => status(r.id)), ['claimed', 'done', 'done']);

  // Written while the scan still runs: the next read must not wait for the scan.
  const end = row({ id: uuidOf(4), kind: 'chat.end', payload: { sessionId: CHAT_A } });
  client.table.push(end);
  client._channel.eventCb({});
  await t.fireAll();
  await until(() => status(end.id) === 'done');
  assert.equal(status(end.id), 'done');
  assert.equal(status(slow.id), 'claimed');

  release.get(slow.id)();
  await loop.read();
  assert.equal(status(slow.id), 'done');
  assert.equal(started.length, 4, 'each ran once');
  loop.stop();
});

test('two commands of one chat keep their order; another chat does not wait for them', async () => {
  const kinds = ['chat.send', 'chat.interrupt'];
  const first = row({ id: uuidOf(1), kind: 'chat.send', payload: { sessionId: CHAT_A, text: 'one' } });
  const second = row({ id: uuidOf(2), kind: 'chat.send', payload: { sessionId: CHAT_A, text: 'two' } });
  const stop = row({ id: uuidOf(3), kind: 'chat.interrupt', payload: { sessionId: CHAT_A } });
  const other = row({ id: uuidOf(4), kind: 'chat.interrupt', payload: { sessionId: CHAT_B } });
  const { handlers, started, release } = slowHandlers(kinds, ['chat.send']);
  const { client, loop } = setup({ rows: [first, second, stop, other], handlers });
  loop.start();
  await until(() => client.table[3].status === 'done');
  assert.deepEqual(started, [first.id, other.id], 'the first send runs alone in its chat');
  release.get(first.id)();
  await until(() => release.has(second.id));
  assert.deepEqual(started, [first.id, other.id, second.id], 'the stop still waits for the send before it');
  release.get(second.id)();
  await loop.read();
  assert.deepEqual(started, [first.id, other.id, second.id, stop.id]);
  loop.stop();
});

test('rows waiting behind a slow one neither run twice nor hide a newer approval', async () => {
  const waiting = Array.from({ length: 25 }, (_, i) => row({ id: uuidOf(i + 1), kind: 'news.scan' }));
  const approve = row({ id: uuidOf(99), kind: 'chat.approve', payload: { requestId: 'r1' } });
  const { handlers, started, release } = slowHandlers(['news.scan', 'chat.approve'], ['news.scan']);
  const { client, loop } = setup({ rows: [...waiting, approve], handlers });
  loop.start();
  // Each read takes a batch: the rows already waiting here must not fill the next one.
  for (let i = 0; i < 3; i++) {
    loop.read();
    await until(() => false, 10);
  }
  assert.equal(client.table.at(-1).status, 'done', 'the approval behind 25 scans ran');
  assert.deepEqual(started, [waiting[0].id, approve.id]);
  const drained = loop.read();
  for (const r of waiting) {
    await until(() => release.has(r.id));
    release.get(r.id)();
  }
  await drained;
  assert.equal(started.length, 26, 'each ran exactly once');
  assert.ok(client.table.every((r) => r.status === 'done'));
  loop.stop();
});

test('stopped while a row waits: it is not run, and the next start picks it up', async () => {
  const slow = row({ id: uuidOf(1), kind: 'news.scan' });
  const next = row({ id: uuidOf(2), kind: 'news.scan' });
  const { handlers, started, release } = slowHandlers(['news.scan'], ['news.scan']);
  const { client, loop } = setup({ rows: [slow, next], handlers });
  loop.start();
  await until(() => release.has(slow.id));
  loop.stop();
  release.get(slow.id)();
  await until(() => false, 10);
  assert.deepEqual(started, [slow.id]);
  assert.equal(client.table[1].status, 'new');
  loop.start();
  await until(() => release.has(next.id));
  release.get(next.id)();
  await loop.read();
  assert.equal(client.table[1].status, 'done');
  loop.stop();
});

// ---- the safety poll ----

test('a socket that died without saying so: a slow poll still finds the row, well before it expires', async () => {
  const { client, loop, ran, t } = setup();
  loop.start();
  await settle();
  client._channel.statusCb('SUBSCRIBED');
  await until(() => t.count() > 0);
  assert.equal(loop.isPolling(), false, 'the 3 s poll stays off');
  assert.deepEqual(t.waiting(), [SAFETY_POLL_MS]);
  // The phone signs for 90 s: three looks fit in that.
  assert.ok(SAFETY_POLL_MS > POLL_MS && SAFETY_POLL_MS <= 30000);

  const r1 = row();
  client.table.push(r1); // no event ever comes
  await t.fireAll();
  await until(() => ran.length > 0);
  assert.deepEqual(ran, [r1.id]);
  await until(() => t.count() > 0);
  assert.deepEqual(t.waiting(), [SAFETY_POLL_MS], 'the next look is scheduled, just one');
  loop.stop();
  assert.equal(t.count(), 0, 'stopped: no timer left');
});

test('the polls go on while a slow command runs', async () => {
  const slow = row({ id: uuidOf(1), kind: 'news.scan' });
  const { handlers, release } = slowHandlers(['news.scan', 'chat.approve'], ['news.scan']);
  const { client, loop, t } = setup({ rows: [slow], handlers });
  loop.start();
  client._channel.statusCb('CHANNEL_ERROR');
  await until(() => release.has(slow.id));
  assert.deepEqual(t.waiting(), [POLL_MS], 'the fast poll replaces the slow one');
  const approve = row({ id: uuidOf(2), kind: 'chat.approve', payload: { requestId: 'r1' } });
  client.table.push(approve);
  await t.fireAll();
  await until(() => client.table[1].status === 'done');
  assert.equal(client.table[1].status, 'done');
  await until(() => t.count() > 0);
  assert.deepEqual(t.waiting(), [POLL_MS]);
  release.get(slow.id)();
  await loop.read();
  loop.stop();
});
