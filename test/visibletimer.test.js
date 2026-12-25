// Tests for everyVisible(): a repeating timer that rests while the page is hidden.

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const { everyVisible } = require('../src/renderer/modules/visibletimer.js');

/** A page and a clock the test moves; due timers fire in time order. */
function world({ hidden = false } = {}) {
  const doc = Object.assign(new EventEmitter(), { hidden });
  doc.addEventListener = (type, fn) => doc.on(type, fn);
  doc.removeEventListener = (type, fn) => doc.off(type, fn);
  const timers = new Map();
  let clock = 0;
  let id = 0;
  return {
    doc, timers,
    deps: {
      doc,
      now: () => clock,
      setTimeout: (fn, ms) => { id += 1; timers.set(id, { fn, at: clock + ms }); return id; },
      clearTimeout: (x) => timers.delete(x),
    },
    pass(ms) {
      const end = clock + ms;
      for (;;) {
        const next = [...timers].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!next) break;
        timers.delete(next[0]);
        clock = Math.max(clock, next[1].at);
        next[1].fn();
      }
      clock = end;
    },
    hide(value) { doc.hidden = value; doc.emit('visibilitychange'); },
  };
}

test('it repeats like setInterval while the page is visible', () => {
  const w = world();
  let runs = 0;
  everyVisible(() => { runs += 1; }, 100, w.deps);
  w.pass(50);
  assert.equal(runs, 0, 'the first run is one interval away');
  w.pass(300);
  assert.equal(runs, 3);
});

test('hidden, no timer is armed at all; back after a missed tick it runs at once', () => {
  const w = world();
  let runs = 0;
  everyVisible(() => { runs += 1; }, 100, w.deps);
  w.hide(true);
  assert.equal(w.timers.size, 0);
  w.pass(1000);
  assert.equal(runs, 0);
  w.hide(false);
  w.pass(0);
  assert.equal(runs, 1, 'one refresh on return, not one per missed tick');
  w.pass(100);
  assert.equal(runs, 2);
});

test('a short trip away finishes the interval instead of adding a run', () => {
  const w = world();
  let runs = 0;
  everyVisible(() => { runs += 1; }, 100, w.deps);
  for (let i = 0; i < 9; i += 1) {
    w.pass(5);
    w.hide(true);
    w.pass(5);
    w.hide(false);
  }
  assert.equal(runs, 0, '90 ms passed');
  w.pass(10);
  assert.equal(runs, 1);
});

test('mounted while hidden, it starts when the page is shown', () => {
  const w = world({ hidden: true });
  let runs = 0;
  everyVisible(() => { runs += 1; }, 100, w.deps);
  w.pass(500);
  assert.equal(runs, 0);
  w.hide(false);
  w.pass(0);
  assert.equal(runs, 1);
});

test('stopping disarms the timer and leaves no listener behind', () => {
  const w = world();
  let runs = 0;
  const stop = everyVisible(() => { runs += 1; }, 100, w.deps);
  stop();
  w.hide(true);
  w.hide(false);
  w.pass(1000);
  assert.equal(runs, 0);
  assert.equal(w.timers.size, 0);
  assert.equal(w.doc.listenerCount('visibilitychange'), 0);
});

test('a run that throws does not end the timer, and one that stops it does', () => {
  const w = world();
  let runs = 0;
  const stop = everyVisible(() => {
    runs += 1;
    if (runs === 1) throw new Error('once');
    stop();
  }, 100, w.deps);
  assert.throws(() => w.pass(100), /once/);
  w.pass(500);
  assert.equal(runs, 2);
});

test('the file check, the git scan and the usage ticks all rest while hidden', () => {
  const read = (file) => fs.readFileSync(path.join(__dirname, '..', 'src/renderer/modules', file), 'utf8');
  for (const [file, uses] of [['activefiles.js', 1], ['git.js', 1], ['usage.js', 2]]) {
    const src = read(file);
    assert.equal(src.match(/= everyVisible\(/g).length, uses, file);
    assert.doesNotMatch(src, /setInterval\(/, file);
  }
});
