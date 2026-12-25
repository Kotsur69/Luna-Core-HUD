// ============================================================================
// God Mode board: focus and timers over a redraw (modules/orchestra.js)
// ----------------------------------------------------------------------------
// Main pushes a new run view every few seconds and the board redraws all of
// it. A prompt being edited must keep the focus and the caret, and the
// second-by-second counters (elapsed time, resume / sleep countdown) must not
// tick on for a board nobody can see or a countdown that has ended.
// ============================================================================

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createDom, keyI18n } = require('./fixtures/fakedom.js');

const { document, window } = createDom();
const overlay = document.createElement('div');
overlay.id = 'orchestra';
overlay.hidden = true;
const body = document.createElement('div');
body.id = 'orchestra-body';
overlay.append(body);
document.body.append(overlay);

const pushes = [];
let run = null;
Object.assign(window, {
  i18n: keyI18n(),
  lunacore: {
    getSessions: async () => ({ activeSessionId: 's1', sessions: [{ id: 's1', projectId: 'p' }] }),
    getProjects: async () => ({ projects: [{ id: 'p', label: 'P' }] }),
    listOrchestra: async () => (run ? [{ projectId: 'p', planId: run.id, label: 'P' }] : []),
    getOrchestra: async () => run,
    getOrchestraPlanWait: async () => null,
    getUiPrefs: async () => ({}),
    agyModels: async () => ({ ok: true, models: [] }),
    orchestraPoolOptions: async () => ({ ok: true, options: [] }),
    onOrchestraChanged: (cb) => pushes.push(cb),
    onOrchestraPlanWait: () => {},
  },
});
globalThis.window = window;
globalThis.document = document;
globalThis.getComputedStyle = () => ({ getPropertyValue: () => '0ms' });

// Every interval the board starts, run by hand.
const intervals = new Map();
let nextId = 1;
globalThis.setInterval = (fn) => (intervals.set(nextId, fn), nextId++);
globalThis.clearInterval = (id) => intervals.delete(id);
const tick = () => [...intervals.values()].forEach((fn) => fn());

const { openOrchestra } = require('../src/renderer/modules/orchestra.js');
const { term } = require('../src/renderer/modules/terminals.js');
if (term) term.focus = () => {};

const settle = () => new Promise((resolve) => setImmediate(resolve));
const pkg = (id, extra = {}) => ({ id, title: id, state: 'pending', dependsOn: [], files: [], todos: [], prompt: `do ${id}`, ...extra });
const plan = (extra = {}) => ({
  id: 'run1', projectId: 'p', started: false, packages: [pkg('a'), pkg('b')], errors: [], warnings: [], options: {}, workers: 'claude',
  estimate: { wallMinutes: 1, workers: 1, workMinutes: 1 }, permissionMode: 'auto', integrationMode: 'pr', ...extra,
});

async function open(view) {
  run = view;
  await openOrchestra('p');
  await settle();
}
/** Main pushes a changed run view. */
function push(view) {
  run = view;
  pushes.forEach((cb) => cb(view, 'p'));
}
const close = () => overlay.fire('keydown', { key: 'Escape' });
const prompts = () => body.querySelectorAll('.orchestra__prompt');

test('a pushed update keeps the focus, caret and scroll of the prompt being edited', async () => {
  await open(plan());
  const box = prompts()[1];
  box.focus();
  box.value = 'do b, but carefully';
  box.setSelectionRange(5, 9);
  box.scrollTop = 40;
  box.fire('input');

  push(plan({ dirty: 1 }));
  const again = prompts()[1];
  assert.ok(again !== box, 'the board was redrawn');
  assert.equal(again.value, 'do b, but carefully');
  assert.ok(document.activeElement === again, 'the prompt has the focus');
  assert.deepEqual([again.selectionStart, again.selectionEnd, again.scrollTop], [5, 9, 40]);
});

test('a prompt whose package is gone just loses the focus', async () => {
  prompts()[1].focus();
  push(plan({ packages: [pkg('a')] }));
  assert.ok(document.activeElement === document.body);
  close();
});

for (const [name, extra] of [
  ['elapsed time of the integration', () => ({ started: true, packages: [pkg('a', { state: 'pushed' })], integration: { state: 'running', running: true, startedAt: Date.now() - 1000 } })],
  ['resume countdown', () => ({ started: true, interrupted: { by: 'shutdown', at: 1, resumeAt: Date.now() + 60000, resetAt: null, safe: true } })],
  ['sleep countdown', () => ({ started: true, power: { sleep: { phase: 'countdown', at: Date.now() + 60000, wakeAt: Date.now() + 120000 } } })],
]) {
  test(`the ${name} stops ticking once the board is closed, and runs again when it opens`, async () => {
    await open(plan(extra()));
    tick();
    assert.ok(intervals.size > 0, 'it ticks while the board is open');
    close();
    assert.equal(overlay.hidden, true);
    tick();
    assert.equal(intervals.size, 0, 'nothing ticks for a hidden board');
    await open(plan(extra()));
    assert.ok(intervals.size > 0, 'it ticks again');
    close();
    tick();
  });
}

test('a countdown that reached its end stops ticking', async (t) => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  await open(plan({
    started: true,
    interrupted: { by: 'shutdown', at: 1, resumeAt: now + 2000, resetAt: null, safe: true },
    power: { shutdown: { phase: 'countdown', at: now + 2000 } },
  }));
  tick();
  assert.equal(intervals.size, 2);
  now += 3000;
  tick();
  assert.equal(intervals.size, 0);
  assert.match(body.textContent, /orch\.interrupted\.countdown \{"s":0\}/);
  assert.match(body.textContent, /orch\.power\.shutdownCountdown \{"s":0\}/);
  close();
});
