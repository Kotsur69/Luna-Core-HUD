// ============================================================================
// LunaCore - Web Push requests from a PC / host (src/hostpush.js)
// ----------------------------------------------------------------------------
// Usage alerts at 80 % / 95 %, once per window (only the top level on a jump),
// chat events with their dedupe key, and nothing but event, machine and key in
// the request body. An alert counts as sent only once it reached a phone: a
// failed send is tried again, with the same key and a bounded number of times.
// ============================================================================

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { usageAlerts, createHostPush, RETRY_MS, MAX_USAGE_ROUNDS } = require('../src/hostpush');

const RESET = 1_800_000_000_000;
const snap = (five, week = 10) => ({ v: 1, at: RESET - 1000, fiveHour: { pct: five, resetsAt: RESET }, sevenDay: { pct: week, resetsAt: RESET + 86400000 } });

test('no alert under 80 %', () => {
  assert.deepEqual(usageAlerts(snap(79), new Set()).alerts, []);
});

test('80 % fires once per window; 95 % fires next; a new window fires again', () => {
  let r = usageAlerts(snap(81), new Set());
  assert.deepEqual(r.alerts.map((a) => [a.window, a.level]), [['fiveHour', 80]]);
  r = usageAlerts(snap(85), r.sent);
  assert.deepEqual(r.alerts, []);
  r = usageAlerts(snap(96), r.sent);
  assert.deepEqual(r.alerts.map((a) => a.level), [95]);
  const next = { ...snap(82), fiveHour: { pct: 82, resetsAt: RESET + 5 * 3600000 } };
  assert.deepEqual(usageAlerts(next, r.sent).alerts.map((a) => a.level), [80]);
});

test('a jump straight to 96 % is one alert, and a reset time wobbling by seconds is the same window', () => {
  const r = usageAlerts(snap(96, 97), new Set());
  assert.deepEqual(r.alerts.map((a) => [a.window, a.level]), [['fiveHour', 95], ['sevenDay', 95]]);
  const wobble = { ...snap(96, 97), fiveHour: { pct: 96, resetsAt: RESET + 2000 } };
  assert.deepEqual(usageAlerts(wobble, r.sent).alerts.map((a) => a.window), []);
});

test('junk snapshots raise nothing', () => {
  assert.deepEqual(usageAlerts(null, new Set()).alerts, []);
  assert.deepEqual(usageAlerts({ fiveHour: { pct: 'x' } }, new Set()).alerts, []);
});

test('requests carry only event, machine, key (and window/level for usage)', async () => {
  const bodies = [];
  const push = createHostPush({ invoke: async (b) => bodies.push(b), machine: 'KT-PC', log: () => {} });
  await push.chat('approval', { sessionId: 's', key: 'approval:req-1', text: 'rm -rf /' });
  await push.chat('evil', { key: 'k' });
  await push.usage(snap(90));
  await push.usage(snap(90));
  assert.deepEqual(bodies[0], { event: 'approval', machine: 'KT-PC', key: 'approval:req-1' });
  assert.equal(bodies.length, 2);
  assert.deepEqual(Object.keys(bodies[1]).sort(), ['event', 'key', 'level', 'machine', 'window']);
});

// ---- delivery ----

/** createHostPush over scripted answers (the last one repeats); its waits end at once and are noted. */
function pushOver(answers, over = {}) {
  const bodies = [];
  const waits = [];
  const lines = [];
  const push = createHostPush({
    invoke: async (body) => {
      const answer = answers[Math.min(bodies.length, answers.length - 1)];
      bodies.push(body);
      if (answer instanceof Error) throw answer;
      return answer;
    },
    machine: 'KT',
    log: (l) => lines.push(l),
    setTimer: (fn, ms) => {
      waits.push(ms);
      setImmediate(fn);
    },
    ...over,
  });
  return { push, bodies, waits, lines };
}
const SENT = { data: { sent: 1, dropped: 0 }, error: null };
const REFUSED = { data: null, error: { message: 'Edge Function returned a non-2xx status code' } };
const NO_PHONE = { data: { sent: 0, dropped: 0 }, error: null };

test('a failed invoke is logged, never thrown', async () => {
  const { push, lines } = pushOver([new Error('offline')]);
  await push.chat('done', { key: 'done:s:0' });
  assert.match(lines[0], /done not sent: offline/);
});

test('a chat alert that failed goes out again with the same key, until it is delivered', async () => {
  for (const failure of [new Error('offline'), REFUSED, NO_PHONE]) {
    const { push, bodies, waits } = pushOver([failure, failure, SENT]);
    await push.chat('approval', { key: 'approval:req-1' });
    assert.equal(bodies.length, 3);
    assert.deepEqual(new Set(bodies.map((b) => b.key)), new Set(['approval:req-1']), 'one key: the function fires it once');
    assert.deepEqual(waits, RETRY_MS.slice(0, 2));
  }
});

test('delivered, or already sent by an earlier try whose answer got lost: no second request', async () => {
  for (const answer of [SENT, { data: { sent: 0, duplicate: true }, error: null }]) {
    const { push, bodies, waits } = pushOver([answer]);
    await push.plan('planReady', { key: 'plan:1', repo: 'luna' });
    assert.equal(bodies.length, 1);
    assert.deepEqual(waits, []);
  }
});

test('a dead push service: a chat alert stops after its last retry', async () => {
  const { push, bodies, lines } = pushOver([REFUSED]);
  await push.chat('failed', { key: 'failed:s:0' });
  assert.equal(bodies.length, RETRY_MS.length + 1);
  assert.match(lines.at(-1), /given up/);
});

test('a usage alert that never went out is due again; once delivered it is not', async () => {
  const failures = Array(RETRY_MS.length + 1).fill(REFUSED);
  const { push, bodies } = pushOver([...failures, SENT]);
  await push.usage(snap(85));
  assert.equal(bodies.length, failures.length, 'tried, and given up for now');
  await push.usage(snap(86));
  assert.equal(bodies.length, failures.length + 1, 'the next snapshot sends it');
  await push.usage(snap(87));
  assert.equal(bodies.length, failures.length + 1, 'delivered: done for this window');
});

test('usage: one alert at a time while a send is under way, and a cap on the rounds', async () => {
  let release;
  const { push, bodies } = pushOver([REFUSED], { setTimer: (fn) => (release = fn) });
  const first = push.usage(snap(85));
  await new Promise((r) => setImmediate(r));
  await push.usage(snap(86));
  assert.equal(bodies.length, 1, 'the first send still waits for its retry');
  for (let i = 0; i < RETRY_MS.length; i++) {
    release();
    await new Promise((r) => setImmediate(r));
  }
  await first;

  const dead = pushOver([REFUSED]);
  for (let i = 0; i < MAX_USAGE_ROUNDS + 5; i++) await dead.push.usage(snap(85));
  assert.equal(dead.bodies.length, MAX_USAGE_ROUNDS * (RETRY_MS.length + 1), 'then it is left alone for this window');
  const next = { ...snap(85), fiveHour: { pct: 85, resetsAt: RESET + 5 * 3600000 } };
  await dead.push.usage(next);
  assert.equal(dead.bodies.length, (MAX_USAGE_ROUNDS + 1) * (RETRY_MS.length + 1), 'a new window starts over');
});
