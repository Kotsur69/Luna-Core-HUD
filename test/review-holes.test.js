// ============================================================================
// LunaCore - follow-up data-loss holes: locked files and write-back callers
// ----------------------------------------------------------------------------
// A momentary EBUSY / EPERM must never turn into "the file is empty" inside a
// read-modify-write. Everything runs in temp folders.
// ============================================================================

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const paths = require('../src/paths.js');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'lc-holes-'));
const busy = () => Object.assign(new Error('busy'), { code: 'EBUSY' });

function redirect(t) {
  const dir = tmp();
  t.mock.method(paths, 'local', (name) => path.join(dir, name));
  t.mock.method(paths, 'ensureUserDir', () => {});
  return dir;
}

/** Makes the next read of `file` fail as a locked file does. */
function lockOnce(t, file) {
  const real = fs.readFileSync;
  let once = true;
  t.mock.method(fs, 'readFileSync', (f, ...rest) => {
    if (once && f === file) {
      once = false;
      throw busy();
    }
    return real(f, ...rest);
  });
}

const pinsFile = 'mission-projects.local.json';
const PINS = { classes: { 'git:github.com/a/b': 'work' }, pinned: [{ key: 'git:github.com/a/b', name: 'b', folders: [] }] };

for (const [name, save] of [
  ['setClass', (m) => m.setClass('git:github.com/a/c', 'fun')],
  ['setPinned', (m) => m.setPinned([])],
  ['setPin', (m) => m.setPin('git:github.com/a/c', true, 'c')],
]) {
  test(`${name}: a locked file aborts the write`, (t) => {
    const file = path.join(redirect(t), pinsFile);
    fs.writeFileSync(file, JSON.stringify(PINS));
    lockOnce(t, file);
    assert.throws(() => save(require('../src/missionprojects.js')), /busy/);
    assert.equal(fs.readFileSync(file, 'utf8'), JSON.stringify(PINS));
  });
}

const PROJECTS = { projects: [{ id: 'mine', label: 'mine', path: '~/mine' }], removedIds: [] };

for (const [name, save] of [
  ['addProject', (m) => m.addProject({ path: os.tmpdir(), label: 'mine' })],
  ['removeProject', (m) => m.removeProject('x')],
]) {
  test(`${name}: a locked file aborts the write and returns null`, (t) => {
    const file = path.join(redirect(t), 'projects.local.json');
    fs.writeFileSync(file, JSON.stringify(PROJECTS));
    const m = require('../src/projects.js');
    lockOnce(t, file);
    assert.equal(save(m), null);
    assert.equal(fs.readFileSync(file, 'utf8'), JSON.stringify(PROJECTS));
  });
}

test('writeUiPrefs: a locked file is a failed write, not a reset to defaults', (t) => {
  const file = path.join(redirect(t), 'ui.local.json');
  fs.writeFileSync(file, '{"theme":"mine","lang":"en"}');
  const prefs = require('../src/uiprefs.js');
  lockOnce(t, file);
  assert.equal(prefs.writeUiPrefs({ boot: false }), null);
  assert.equal(fs.readFileSync(file, 'utf8'), '{"theme":"mine","lang":"en"}');
});

for (const mod of ['../src/safefile.js', '../src/projectsync.js']) {
  test(`${mod}: writeAtomic retries a briefly locked rename, then gives up`, (t) => {
    const { writeAtomic } = require(mod);
    const file = path.join(tmp(), 'x.local.json');
    const real = fs.renameSync;
    let fails = 2;
    t.mock.method(fs, 'renameSync', (from, to) => {
      if (fails-- > 0) throw Object.assign(new Error('locked'), { code: 'EPERM' });
      return real(from, to);
    });
    writeAtomic(file, 'ok');
    assert.equal(fs.readFileSync(file, 'utf8'), 'ok');
    fails = Infinity;
    const started = Date.now();
    assert.throws(() => writeAtomic(file, 'no'), /locked/);
    assert.ok(Date.now() - started < 1000);
    assert.deepEqual(fs.readdirSync(path.dirname(file)), ['x.local.json']);
  });
}

test('a guarded list: after a failed read, the write on the same store is refused', () => {
  const { guardedList } = require('../src/todo.js');
  const written = [];
  const logged = [];
  let fail = true;
  const store = guardedList({
    read: () => {
      if (fail) throw new Error('unreadable to-do file (EBUSY)');
      return [{ text: 'a', done: false, at: 1 }];
    },
    write: (list) => (written.push(list), true),
    log: (line) => logged.push(line),
  });
  assert.deepEqual(store.read(), []);
  assert.equal(store.write([]), false);
  assert.equal(written.length, 0);
  assert.match(logged[0], /unreadable/);
  fail = false;
  store.read();
  assert.equal(store.write([]), true);
});

test('handback scan: unreadable to-dos file nothing and say so', () => {
  const { fileScannedTasks } = require('../src/orchestraHandbackScan.js');
  const written = [];
  const logged = [];
  const out = fileScannedTasks({
    runId: 'r1',
    projectId: 'p',
    candidates: [{ text: 'follow up', packageId: 'a' }],
    readTodos: (_id, opts) => {
      if (opts && opts.strict) throw new Error('unreadable to-do file (EBUSY)');
      return [];
    },
    writeTodos: (...args) => (written.push(args), true),
    recordFollowups: { record: () => {} },
    now: () => 1,
    log: (line) => logged.push(line),
  });
  assert.equal(out.ok, false);
  assert.equal(written.length, 0);
  assert.match(logged.join(), /unreadable/);
});

test('memory to to-do: unreadable to-dos fail the move instead of replacing the list', () => {
  const memorytodo = require('../src/memorytodo.js');
  assert.equal(typeof memorytodo.listForWrite, 'function');
  assert.equal(memorytodo.listForWrite({ read: () => { throw new Error('unreadable'); } }, 'p'), null);
});

// Orchestra's own tick / edit of cards reads the list and writes it back.
test('orchestra todo deps: an unreadable board is neither ticked nor rewritten', () => {
  const { todoDeps } = require('../src/orchestraWiring.js');
  const written = [];
  const logged = [];
  const deps = todoDeps({
    readTodos: (_id, opts) => {
      if (opts && opts.strict) throw new Error('unreadable to-do file (EBUSY)');
      return [];
    },
    writeTodos: (...args) => (written.push(args), true),
    send: () => {},
    log: (line) => logged.push(line),
  });
  deps.tickTodos('p', [1]);
  deps.updateTodos('p', (list) => list.filter(Boolean));
  assert.equal(written.length, 0);
  assert.equal(logged.length, 2);
  assert.match(logged.join(), /unreadable/);
});

test('synced hub prefs: a locked ui file publishes nothing instead of the defaults', (t) => {
  const file = path.join(redirect(t), 'ui.local.json');
  fs.writeFileSync(file, '{"hubToasts":false}');
  const { defaultPrefs } = require('../src/hubipc.js');
  const { createHubPrefsProvider } = require('../src/hubprefsync.js');
  const provider = createHubPrefsProvider(defaultPrefs());
  lockOnce(t, file);
  assert.throws(() => provider.read(Date.now()), /busy/);
});
