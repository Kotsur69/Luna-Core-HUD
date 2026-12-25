// ============================================================================
// LunaCore - to-do data loss (src/todo.js + src/todosync.js)
// ----------------------------------------------------------------------------
// A broken or locked to-do file must never read as "the user deleted it all",
// and two projects sharing one repo must never tombstone each other's lists.
// Everything runs in temp folders.
// ============================================================================

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const todo = require('../src/todo.js');
const sync = require('../src/todosync.js');

const item = (at, text) => ({ text, done: false, at });
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'lc-todoloss-'));
const REPO = 'git:github.com/kotsur69/synthara';

/** One PC on a real to-do file, plus the fake cloud's published documents. */
function pc(ids, { file = path.join(tmp(), 'todo.local.json'), resolveKey = (p) => `git:github.com/kotsur69/${path.basename(p)}` } = {}) {
  const metaFile = path.join(path.dirname(file), 'todo-sync.local.json');
  const cloud = new Map();
  const state = { ids };
  let clock = 1000;
  const s = sync.createTodoSync({
    machine: 'DESK',
    projects: () => state.ids.map((id) => ({ id, path: `/repos/${id}` })),
    resolveKey,
    readTodos: (id) => todo.readStoredList(id, { file }),
    writeTodos: (id, list) => todo.writeTodos(id, list, { file }),
    metaFile,
    now: () => (clock += 1000),
    extraPeers: () => [...cloud.values()],
    onPublish: (projects) => cloud.set('DESK', projects),
  });
  return { s, file, metaFile, cloud, state, list: (id) => todo.readTodos(id, { file }) };
}

test('only a missing file is an empty store', () => {
  const file = path.join(tmp(), 'todo.local.json');
  assert.deepEqual(todo.readStore({ file }), {});
  assert.equal(todo.readStoredList('a', { file }), null);
  for (const text of ['{"a": [', '[]', '{"a": "oops"}']) {
    fs.writeFileSync(file, text);
    assert.throws(() => todo.readStoredList('a', { file }), /unreadable/, text);
  }
});

test('a broken file: reading for display is empty, strict reading throws, writing refuses', () => {
  const file = path.join(tmp(), 'todo.local.json');
  fs.writeFileSync(file, '{"a": [');
  assert.deepEqual(todo.readTodos('b', { file }), []);
  assert.deepEqual(todo.readStore({ file }), {});
  assert.throws(() => todo.readTodos('b', { file, strict: true }), /unreadable/);
  assert.equal(todo.writeTodos('b', [item(1, 'x')], { file }), false);
  assert.equal(fs.readFileSync(file, 'utf8'), '{"a": [');
});

test('a write is atomic: no temp file is left, other projects stay', () => {
  const file = path.join(tmp(), 'todo.local.json');
  assert.equal(todo.writeTodos('a', [item(1, 'x')], { file }), true);
  assert.equal(todo.writeTodos('b', [item(2, 'y')], { file }), true);
  assert.deepEqual(todo.readTodos('a', { file }).map((x) => x.text), ['x']);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['todo.local.json']);
});

test('sync: a broken file skips the pass, publishes nothing and keeps the snapshot', () => {
  const p = pc(['synthara']);
  todo.writeTodos('synthara', [item(1, 'a')], { file: p.file });
  p.s.syncAll();
  const meta = fs.readFileSync(p.metaFile, 'utf8');
  p.cloud.clear();
  fs.writeFileSync(p.file, '{"synth');
  assert.throws(() => p.s.syncAll(), /unreadable/);
  assert.equal(p.cloud.size, 0);
  assert.equal(fs.readFileSync(p.metaFile, 'utf8'), meta);
  assert.equal(fs.readFileSync(p.file, 'utf8'), '{"synth');
});

test('sync: a deleted to-do file is a fresh PC - items come back, no tombstones', () => {
  const p = pc(['synthara', 'cru']);
  todo.writeTodos('synthara', [item(1, 'a')], { file: p.file });
  todo.writeTodos('cru', [item(2, 'b')], { file: p.file });
  p.s.syncAll();
  fs.rmSync(p.file);
  p.s.syncAll();
  assert.deepEqual(p.list('synthara').map((x) => x.text), ['a']);
  assert.deepEqual(p.list('cru').map((x) => x.text), ['b']);
  assert.deepEqual(p.cloud.get('DESK')[REPO].gone, {});
});

test('sync: a file re-created by one write does not delete the other lists', () => {
  const p = pc(['synthara', 'cru']);
  todo.writeTodos('synthara', [item(1, 'a')], { file: p.file });
  todo.writeTodos('cru', [item(2, 'b')], { file: p.file });
  p.s.syncAll();
  fs.rmSync(p.file);
  todo.writeTodos('cru', [item(3, 'new')], { file: p.file });
  p.s.syncAll();
  assert.deepEqual(p.list('synthara').map((x) => x.text), ['a']);
  assert.deepEqual(p.cloud.get('DESK')[REPO].gone, {});
});

test('sync: a list the user emptied still syncs its deletions', () => {
  const p = pc(['synthara']);
  todo.writeTodos('synthara', [item(1, 'a')], { file: p.file });
  p.s.syncAll();
  todo.writeTodos('synthara', [], { file: p.file });
  p.s.syncAll();
  assert.deepEqual(p.list('synthara'), []);
  assert.deepEqual(Object.keys(p.cloud.get('DESK')[REPO].gone), ['1']);
});

for (const [name, change] of [
  ['removing', ['two']],
  ['reordering', ['two', 'one']],
]) {
  test(`two projects with one remote: ${name} never tombstones the other's to-dos`, () => {
    const p = pc(['one', 'two'], { resolveKey: () => REPO });
    todo.writeTodos('one', [item(1, 'from one')], { file: p.file });
    todo.writeTodos('two', [item(2, 'from two')], { file: p.file });
    p.s.syncAll();
    p.state.ids = change;
    p.s.syncAll();
    assert.deepEqual(p.cloud.get('DESK')[REPO].gone, {});
    assert.deepEqual(p.list('two').map((x) => x.text).sort(), ['from one', 'from two']);
    assert.deepEqual(p.list('one').map((x) => x.text), ['from one']);
  });
}

test('sync writes its meta file atomically', (t) => {
  const p = pc(['synthara']);
  todo.writeTodos('synthara', [item(1, 'a')], { file: p.file });
  const renames = [];
  const real = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => (renames.push(to), real(from, to)));
  p.s.syncAll();
  assert.ok(renames.includes(p.metaFile));
});

// A virus scanner or a sync tool holds the file for a moment on Windows.
function lockedFor(times, run) {
  const nodeFs = require('fs');
  const real = nodeFs.readFileSync;
  let left = times;
  nodeFs.readFileSync = (file, ...rest) => {
    if (String(file).endsWith('locked-todo.json') && left > 0) {
      left -= 1;
      throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
    }
    return real(file, ...rest);
  };
  try {
    return run();
  } finally {
    nodeFs.readFileSync = real;
  }
}

test('a momentary lock is waited out; a lasting one is an error, never an empty board', () => {
  const nodeFs = require('fs');
  const nodePath = require('path');
  const { readTodos: read, writeTodos: write, guardedList } = require('../src/todo');
  const dir = nodeFs.mkdtempSync(nodePath.join(require('os').tmpdir(), 'todo-lock-'));
  const file = nodePath.join(dir, 'locked-todo.json');
  try {
    nodeFs.writeFileSync(file, JSON.stringify({ p: [{ text: 'card', done: false, at: 1 }] }));
    const board = guardedList({ read: () => read('p', { file, strict: true }), write: (list) => write('p', list, { file }), log: () => {} });
    assert.equal(lockedFor(2, () => board.read()).length, 1);
    assert.throws(() => lockedFor(99, () => read('p', { file, strict: true })), /EBUSY/);
    assert.equal(lockedFor(99, () => (board.read(), board.write([]))), false);
    assert.equal(read('p', { file }).length, 1, 'the board is untouched');
  } finally {
    nodeFs.rmSync(dir, { recursive: true, force: true });
  }
});
