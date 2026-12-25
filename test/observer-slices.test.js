// The first read of a long transcript must not block the main process: it is
// done in short slices, with the event loop running in between, and ends on
// exactly the numbers and signals the one-piece read gave.

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const { TranscriptWatcher, encodeProjectDir } = require('../src/observer');
const { runInSlices } = require('../src/slices');

// ---- runInSlices ----------------------------------------------------------------

/** A runner under a fake clock: every step "costs" stepMs, deferred slices wait in `queue`. */
function fakeRun(count, { stepMs, sliceMs }) {
  const s = { clock: 0, ran: 0, queue: [], closed: false, ended: 0 };
  function* steps() {
    try {
      for (let i = 0; i < count; i++) {
        s.ran += 1;
        s.clock += stepMs;
        yield;
      }
    } finally {
      s.closed = true;
    }
  }
  const run = runInSlices(steps(), {
    sliceMs,
    now: () => s.clock,
    defer: (fn) => { s.queue.push(fn); return fn; },
    undefer: (fn) => { s.queue = s.queue.filter((f) => f !== fn); },
    onDone: () => { s.ended += 1; },
  });
  return { s, run };
}

test('runInSlices: short work ends in the first slice, before the call returns', () => {
  const { s, run } = fakeRun(3, { stepMs: 1, sliceMs: 10 });
  assert.equal(run.done, true);
  assert.deepEqual([s.ran, s.ended, s.queue.length], [3, 1, 0]);
});

test('runInSlices: long work gives the event loop a turn every sliceMs', () => {
  const { s, run } = fakeRun(10, { stepMs: 4, sliceMs: 8 });
  assert.equal(s.ran, 2);
  assert.equal(run.done, false);
  let turns = 0;
  while (s.queue.length) { turns += 1; s.queue.shift()(); }
  assert.equal(s.ran, 10);
  assert.equal(s.ended, 1);
  assert.ok(turns >= 4, `${turns} turns`);
});

test('runInSlices: cancel between slices closes the work and never reports the end', () => {
  const { s, run } = fakeRun(10, { stepMs: 8, sliceMs: 8 });
  run.cancel();
  assert.deepEqual([s.queue.length, s.closed, s.ended], [0, true, 0]);
  run.cancel(); // twice is fine
});

test('runInSlices: cancel from inside a step does not break the running step', () => {
  let run;
  let ended = 0;
  let closed = false;
  const queue = [];
  function* steps() {
    try {
      yield;
      run.cancel(); // what a limit handler does when it restarts the tab
      yield;
      assert.fail('no step after the cancel');
    } finally {
      closed = true;
    }
  }
  run = runInSlices(steps(), { sliceMs: 0, now: () => 0, defer: (fn) => queue.push(fn), undefer: () => {}, onDone: () => { ended += 1; } });
  queue.shift()();
  assert.deepEqual([closed, ended, queue.length], [true, 0, 0]);
});

// ---- the watcher ----------------------------------------------------------------

const iso = (at) => new Date(at).toISOString();
const reply = (i, at, model = 'claude-opus-5-6') => JSON.stringify({
  type: 'assistant', timestamp: iso(at),
  message: { role: 'assistant', model, stop_reason: 'end_turn', content: [{ type: 'text', text: 'zażółć ' + 'x'.repeat(2000) }], usage: { input_tokens: i, output_tokens: 10, cache_read_input_tokens: 3 } },
});
const toolResult = (at) => JSON.stringify({
  type: 'user', timestamp: iso(at),
  message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'y'.repeat(20000) }] },
});
const limitNotice = (at) => JSON.stringify({
  type: 'system', subtype: 'informational', timestamp: iso(at), content: 'Usage limit reached · set to continue automatically at 2:50am',
});

/** A session folder with one long transcript (about `mb` MB) and its watcher. */
function longSession(t, { mb = 12, extra = [] } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-slices-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cwd = path.join(root, 'repo');
  const projectsDir = path.join(root, 'projects');
  const dir = path.join(projectsDir, encodeProjectDir(cwd));
  fs.mkdirSync(dir, { recursive: true });
  const id = randomUUID();
  const file = path.join(dir, `${id}.jsonl`);
  const old = Date.now() - 3_600_000;
  const pair = (i) => `${reply(i, old + i, i % 5 ? 'claude-opus-5-6' : 'claude-sonnet-5')}\n${toolResult(old + i)}\n`;
  const pairs = Math.ceil((mb * 1024 * 1024) / pair(1).length);
  fs.writeFileSync(file, Array.from({ length: pairs }, (_, i) => pair(i)).join('') + extra.map((l) => `${l}\n`).join(''));
  const seen = { metrics: [], limits: [], ends: 0 };
  const make = (over = {}) => {
    const w = new TranscriptWatcher((m) => seen.metrics.push(m), {
      cwd, projectsDir, sessionUuid: id, sessionsDir: path.join(root, 'none'),
      onUsageLimit: (l) => seen.limits.push(l),
      onTurnEnd: () => { seen.ends += 1; },
      ...over,
    });
    w.snapshotBaseline();
    t.after(() => w.stop());
    return w;
  };
  return { file, seen, make, pairs };
}

/** Lets the event loop run until `ready()`; returns how many turns that took. */
async function turnsUntil(ready) {
  for (let turns = 0; turns < 10_000; turns++) {
    if (ready()) return turns;
    await new Promise((resolve) => setImmediate(resolve)); // eslint-disable-line no-await-in-loop
  }
  throw new Error('the read never ended');
}

test('observer: a long first read leaves the event loop free and reports once, at its end', async (t) => {
  const { file, seen, make, pairs } = longSession(t);
  const w = make();

  w.tick();
  assert.equal(seen.metrics.length, 0, 'the first tick returns before the whole file is read');
  w.tick(); // the next interval, with the read still going on
  assert.ok((await turnsUntil(() => seen.metrics.length > 0)) > 1, 'other work got its turn in between');

  assert.equal(seen.metrics.length, 1, 'no half-summed numbers on the way');
  const whole = make();
  whole.accumulate(file); // the one-piece read
  assert.deepEqual(seen.metrics[0].totals, whole.totals);
  assert.equal(seen.metrics[0].totals.output, pairs * 10);
  assert.deepEqual(seen.metrics[0].byModel, Object.fromEntries(whole.byModel));
  assert.equal(seen.ends, 0, 'history is not replayed');
});

test('observer: lines written during the first read are live, not history', async (t) => {
  const { file, seen, make } = longSession(t);
  const w = make();
  w.tick();
  fs.appendFileSync(file, `${reply(7, Date.now())}\n`);
  await turnsUntil(() => seen.metrics.length > 0);
  assert.equal(seen.ends, 0);
  w.tick();
  assert.equal(seen.ends, 1, 'the turn that ended meanwhile is announced on the next tick');
});

test('observer: a limit written after the start is still reported by a sliced first read', async (t) => {
  const { seen, make } = longSession(t, { extra: [limitNotice(Date.now() + 60_000)] });
  make().tick();
  await turnsUntil(() => seen.metrics.length > 0);
  assert.equal(seen.limits.length, 1);
});

test('observer: stop() during the first read ends it, a later start reads the rest', async (t) => {
  const { seen, make, pairs } = longSession(t);
  const w = make();
  w.tick();
  w.stop();
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve)); // eslint-disable-line no-await-in-loop
  assert.equal(seen.metrics.length, 0, 'a closed tab gets no more events');
  w.tick();
  await turnsUntil(() => seen.metrics.length > 0);
  assert.equal(seen.metrics[0].totals.output, pairs * 10, 'nothing lost, nothing counted twice');
});

test('observer: a short transcript is still read within the tick itself', (t) => {
  const { seen, make } = longSession(t, { mb: 0.01 });
  make().tick();
  assert.equal(seen.metrics.length, 1);
});
