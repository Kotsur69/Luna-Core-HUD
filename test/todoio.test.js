// ============================================================================
// LunaCore - to-do widget load / save state (src/renderer/modules/todoio.js)
// ----------------------------------------------------------------------------
// A list that did not load must never be editable or saved, and a refused
// write must stay unsaved and be retried. No DOM: fake main, manual timers.
// ============================================================================

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { createTodoIo } = require('../src/renderer/modules/todoio.js');
const { mergeExternal } = require('../src/renderer/modules/todo.js');

const item = (at, text) => ({ text, done: false, at });
const settle = () => new Promise((resolve) => setImmediate(resolve));

function setup() {
  const disk = { A: [item(1, 'a')], B: [item(2, 'b')] };
  const main = { projectOf: { tab: 'A', other: 'B' }, readFails: false, writeFails: false, writes: [] };
  const timers = new Map();
  let ids = 0;
  const view = { items: [], status: null };
  const io = createTodoIo({
    load: async (sessionId) => {
      if (main.readFails) throw new Error('unreadable');
      const projectId = main.projectOf[sessionId];
      return { projectId, items: [...disk[projectId]] };
    },
    save: async (list, sessionId, projectId) => {
      if (main.writeFails) return false;
      main.writes.push(projectId);
      disk[projectId] = [...list];
      return true;
    },
    merge: mergeExternal,
    getItems: () => view.items,
    setItems: (next) => (view.items = next),
    onStatus: (status) => (view.status = status),
    setTimer: (fn) => (timers.set(++ids, fn), ids),
    clearTimer: (id) => timers.delete(id),
  });
  /** Fires every pending timer once, then lets the promises settle. */
  const tick = async () => {
    const due = [...timers];
    timers.clear();
    for (const [, fn] of due) fn();
    await settle();
  };
  const type = (entry) => {
    if (!io.canEdit()) return false;
    view.items = [...view.items, entry];
    io.changed();
    return true;
  };
  return { io, disk, main, view, tick, type, timers };
}

const texts = (list) => list.map((x) => x.text);

test('a failed load after a switch leaves no list: nothing of A can reach B', async () => {
  const s = setup();
  s.io.bind('tab');
  await settle();
  assert.deepEqual(texts(s.view.items), ['a']);
  s.main.readFails = true;
  s.io.bind('other');
  await settle();
  assert.deepEqual(s.view.items, []);
  assert.equal(s.view.status, 'loadFailed');
  assert.equal(s.type(item(3, 'typed')), false);
  await s.tick();
  assert.deepEqual(texts(s.disk.B), ['b']);
  assert.deepEqual(s.main.writes, []);
  s.main.readFails = false;
  await s.tick();
  assert.deepEqual(texts(s.view.items), ['b']);
  assert.equal(s.view.status, null);
  assert.equal(s.io.canEdit(), true);
});

test('on mount with a failing load nothing can be typed over the list', async () => {
  const s = setup();
  s.main.readFails = true;
  s.io.bind('tab');
  await settle();
  assert.equal(s.type(item(3, 'typed')), false);
  s.io.flush();
  await settle();
  assert.deepEqual(texts(s.disk.A), ['a']);
});

test('a refused write stays unsaved, says so, and is retried', async () => {
  const s = setup();
  s.io.bind('tab');
  await settle();
  s.main.writeFails = true;
  s.type(item(3, 'typed'));
  await s.tick();
  assert.equal(s.view.status, 'saveFailed');
  // A reload from outside must not drop what was typed.
  s.io.external();
  await settle();
  assert.deepEqual(texts(s.view.items), ['a', 'typed']);
  s.main.writeFails = false;
  await s.tick();
  assert.deepEqual(texts(s.disk.A), ['a', 'typed']);
  assert.equal(s.view.status, null);
});

test('a retry keeps what was added to the file meanwhile', async () => {
  const s = setup();
  s.io.bind('tab');
  await settle();
  s.main.writeFails = true;
  s.type(item(3, 'typed'));
  await s.tick();
  s.disk.A = [...s.disk.A, item(4, 'from claude')];
  s.main.writeFails = false;
  await s.tick();
  assert.deepEqual(texts(s.disk.A), ['a', 'typed', 'from claude']);
});

test('an unsaved list survives a switch away and back', async () => {
  const s = setup();
  s.io.bind('tab');
  await settle();
  s.main.writeFails = true;
  s.type(item(3, 'typed'));
  s.io.bind('other');
  await settle();
  assert.deepEqual(texts(s.view.items), ['b']);
  s.main.writeFails = false;
  s.io.bind('tab');
  await settle();
  assert.deepEqual(texts(s.view.items), ['a', 'typed']);
  assert.deepEqual(texts(s.disk.A), ['a', 'typed']);
  assert.deepEqual(texts(s.disk.B), ['b']);
});

test('a tab switched to another project saves the pending edit under the old one', async () => {
  const s = setup();
  s.io.bind('tab');
  await settle();
  s.type(item(3, 'typed'));
  s.main.projectOf.tab = 'B';
  s.io.bind('tab');
  await settle();
  assert.deepEqual(texts(s.disk.A), ['a', 'typed']);
  assert.deepEqual(texts(s.disk.B), ['b']);
});

test('a save refused after a switch is retried without coming back, and keeps what the file gained', async () => {
  const s = setup();
  s.io.bind('tab');
  await settle();
  s.type(item(3, 'typed'));
  s.main.writeFails = true;
  s.io.bind('other'); // flushes A, which main refuses
  await settle();
  await settle();
  assert.deepEqual(texts(s.view.items), ['b']);
  assert.equal(s.view.status, null, 'B is fine; its widget does not complain about A');
  s.disk.A.push(item(9, 'from another PC'));
  s.main.writeFails = false;
  await s.tick();
  await settle();
  assert.deepEqual(texts(s.disk.A).sort(), ['a', 'from another PC', 'typed']);
  assert.deepEqual(texts(s.disk.B), ['b']);
  assert.equal(s.timers.size, 0, 'and then it is quiet');
});

test('a refused list whose tab shows another project now waits instead of landing there', async () => {
  const s = setup();
  s.io.bind('tab');
  await settle();
  s.type(item(3, 'typed'));
  s.main.writeFails = true;
  s.main.projectOf.tab = 'B';
  s.io.bind('tab');
  await settle();
  s.main.writeFails = false;
  await s.tick();
  await settle();
  assert.deepEqual(texts(s.disk.B), ['b']);
  s.main.projectOf.tab = 'A';
  s.io.bind('tab');
  await settle();
  await settle();
  assert.deepEqual(texts(s.disk.A), ['a', 'typed']);
});
