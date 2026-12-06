// Waking God Mode and Luna's Work when a Claude account has room again
// (src/accountWake.js), and the reading check behind it (accountreserve.hasRoom).

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { createAccountWake } = require('../src/accountWake');
const { hasRoom } = require('../src/accountreserve');

const NOW = Date.UTC(2026, 10, 28, 15, 0, 0);
const LATER = new Date(NOW + 3 * 60 * 60 * 1000).toISOString();
const EARLIER = new Date(NOW - 60 * 1000).toISOString();

const reading = (fiveHour, weekly = 10) => [
  { window: '5h', percentUsed: fiveHour, resetsAt: LATER },
  { window: 'weekly', percentUsed: weekly, resetsAt: LATER },
];

function harness({ free = false, accounts = [], readings = new Map(), throwsOn = null, cooldown = NOW + 60 * 60 * 1000 } = {}) {
  const calls = [];
  const logs = [];
  const state = { free };
  const wake = createAccountWake({
    cooldownUntil: () => cooldown,
    freeAccount: () => {
      if (throwsOn === 'freeAccount') throw new Error('store unreadable');
      return state.free ? { id: 'greg' } : null;
    },
    accountTargets: () => accounts,
    readings: () => readings,
    clearLimit: (id) => {
      calls.push(['clearLimit', id]);
      state.free = true;
    },
    wakeGodMode: () => {
      calls.push(['godMode']);
      if (throwsOn === 'godMode') throw new Error('boom');
    },
    wakeLunasWork: () => calls.push(['lunasWork']),
    now: () => NOW,
    log: (line) => logs.push(line),
  });
  return { wake, calls, logs, state };
}

test('hasRoom: under the cap and under 100% is room; at the cap, at 100% or no reading is not', () => {
  assert.equal(hasRoom({ fiveHour: 100 }, reading(72), NOW), true);
  assert.equal(hasRoom(null, reading(72), NOW), true, 'no cap at all');
  assert.equal(hasRoom({ fiveHour: 70 }, reading(72), NOW), false, 'still at the cap');
  assert.equal(hasRoom(null, reading(100), NOW), false, 'the real limit');
  assert.equal(hasRoom(null, reading(40, 100), NOW), false, 'the weekly real limit');
  assert.equal(hasRoom(null, [{ window: '5h', percentUsed: 100, resetsAt: EARLIER }], NOW), true, 'that window already reset');
  assert.equal(hasRoom(null, undefined, NOW), false);
  assert.equal(hasRoom(null, [], NOW), false);
  assert.equal(hasRoom(null, [{ window: '5h' }], NOW), false, 'a reading without a percent');
});

test('check: God Mode is woken once when an account becomes free; Luna\'s Work on every free reading', () => {
  const h = harness();
  assert.equal(h.wake.check(), false);
  assert.deepEqual(h.calls, []);
  h.state.free = true;
  assert.equal(h.wake.check(), true);
  assert.deepEqual(h.calls, [['godMode'], ['lunasWork']]);
  h.calls.length = 0;
  h.wake.check();
  assert.deepEqual(h.calls, [['lunasWork']], 'still free: God Mode is not woken again');
  h.calls.length = 0;
  h.wake.check({ force: true });
  assert.deepEqual(h.calls, [['godMode'], ['lunasWork']]);
});

test('check: the first reading after start counts as becoming free (a restored pause ends)', () => {
  const h = harness({ free: true });
  h.wake.check();
  assert.deepEqual(h.calls, [['godMode'], ['lunasWork']]);
});

test('check: a failing wake is logged and the other one still runs; a failing store wakes nothing', () => {
  const h = harness({ free: true, throwsOn: 'godMode' });
  h.wake.check();
  assert.deepEqual(h.calls, [['godMode'], ['lunasWork']]);
  assert.ok(h.logs.some((l) => l.includes('God Mode wake failed: boom')));
  const broken = harness({ throwsOn: 'freeAccount' });
  assert.equal(broken.wake.check(), false);
  assert.deepEqual(broken.calls, []);
  assert.ok(broken.logs.some((l) => l.includes('store unreadable')));
});

test('reserveChanged: a raised cap the reading is under clears the cooldown and wakes both', () => {
  // Mati's case: greg was held at a 70% cap (reading 72%), the cap goes to 100.
  const h = harness({
    accounts: [{ id: 'greg', reserve: { fiveHour: 100, weekly: null } }],
    readings: new Map([['greg', reading(72)]]),
  });
  h.wake.check();
  assert.equal(h.wake.reserveChanged('greg'), true);
  assert.deepEqual(h.calls, [['clearLimit', 'greg'], ['godMode'], ['lunasWork']]);
});

test('reserveChanged: still at the cap, at the real limit, unread or unknown - nothing is cleared', () => {
  const cases = [
    { accounts: [{ id: 'greg', reserve: { fiveHour: 70 } }], readings: new Map([['greg', reading(72)]]) },
    { accounts: [{ id: 'greg', reserve: null }], readings: new Map([['greg', reading(100)]]) },
    { accounts: [{ id: 'greg', reserve: null }], readings: new Map() },
    { accounts: [], readings: new Map([['greg', reading(10)]]) },
    // A cap that never held the account back: no cooldown, so no other pause is ended.
    { accounts: [{ id: 'greg', reserve: { fiveHour: 100 } }], readings: new Map([['greg', reading(72)]]), cooldown: null },
    { accounts: [{ id: 'greg', reserve: { fiveHour: 100 } }], readings: new Map([['greg', reading(72)]]), cooldown: NOW - 1 },
  ];
  for (const spec of cases) {
    const h = harness(spec);
    assert.equal(h.wake.reserveChanged('greg'), false);
    assert.deepEqual(h.calls, []);
  }
});
