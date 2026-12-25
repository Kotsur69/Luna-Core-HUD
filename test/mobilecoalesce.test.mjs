// Phone realtime events -> pulls (mobile/src/coalesce.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCoalescer } from '../mobile/src/coalesce.js';

/** A clock that runs due timers in order; run() takes `takes` ms. */
function rig({ wait = 250, maxWait = 1000, takes = 0 } = {}) {
  let t = 1;
  let timers = [];
  const runs = [];
  let overlap = 0;
  let busy = 0;
  const setTimer = (fn, ms) => {
    const x = { fn, at: t + ms };
    timers.push(x);
    return x;
  };
  const run = () => {
    runs.push(t);
    overlap = Math.max(overlap, ++busy);
    return new Promise((r) => setTimer(() => (busy--, r()), takes));
  };
  const poke = createCoalescer({ run, wait: () => wait, maxWait: () => maxWait, now: () => t, setTimer, clearTimer: (x) => (timers = timers.filter((y) => y !== x)) });
  const flush = () => new Promise((r) => setImmediate(r));
  async function until(end) {
    for (;;) {
      const next = timers.filter((x) => x.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!next) break;
      timers = timers.filter((x) => x !== next);
      t = next.at;
      next.fn();
      await flush();
    }
    t = end;
  }
  return { poke, until, runs, overlap: () => overlap };
}

test('a burst becomes one pull', async () => {
  const r = rig();
  for (let i = 0; i < 500; i++) r.poke();
  await r.until(2000);
  assert.equal(r.runs.length, 1);
});

test('a stream that never goes quiet still pulls (the frozen chat)', async () => {
  const r = rig({ takes: 100 });
  for (let at = 100; at <= 6000; at += 200) {
    await r.until(at);
    r.poke();
  }
  await r.until(8000);
  assert.ok(r.runs.length >= 5, `${r.runs.length} pulls in 6 s`);
});

test('slow pulls never overlap, and the last change is always pulled', async () => {
  const r = rig({ takes: 3000 });
  for (let at = 100; at <= 5000; at += 200) {
    await r.until(at);
    r.poke();
  }
  await r.until(20000);
  assert.equal(r.overlap(), 1);
  assert.ok(r.runs.at(-1) > 4900, 'a pull started after the last change');
});
