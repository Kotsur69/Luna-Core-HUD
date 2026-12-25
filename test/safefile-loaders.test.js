// ============================================================================
// LunaCore - a broken JSON file is kept before it is replaced (src/safefile.js)
// ----------------------------------------------------------------------------
// The loaders show an empty / default state for a broken file; the next save
// must leave the broken copy beside it, so the data can still be recovered.
// Everything runs in temp folders: paths.local is redirected.
// ============================================================================

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const paths = require('../src/paths.js');

const BROKEN = '{"keep": "me",';
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'lc-safefile-'));

/** Points every config read and write of this test at a fresh temp folder. */
function redirect(t) {
  const dir = tmp();
  t.mock.method(paths, 'local', (name) => path.join(dir, name));
  t.mock.method(paths, 'ensureUserDir', () => {});
  return dir;
}

function brokenCopies(dir, name) {
  return fs
    .readdirSync(dir)
    .filter((f) => f.startsWith(`${name}.broken-`))
    .map((f) => fs.readFileSync(path.join(dir, f), 'utf8'));
}

const cases = [
  ['projects.local.json', () => require('../src/projects.js').addProject({ label: 'x', path: os.tmpdir() })],
  ['projects.local.json', () => require('../src/projects.js').removeProject('x')],
  ['mission-news.local.json', () => require('../src/missionnewsstore.js').saveNews({ sources: [], topics: [] })],
  ['mission-projects.local.json', () => require('../src/missionprojects.js').setPinned([])],
  ['ui.local.json', () => require('../src/uiprefs.js').writeUiPrefs({ theme: 'x' })],
];

for (const [name, save] of cases) {
  test(`${name}: saving over a broken file keeps the broken copy`, (t) => {
    const dir = redirect(t);
    fs.writeFileSync(path.join(dir, name), BROKEN);
    assert.ok(save(), 'the save still works');
    assert.deepEqual(brokenCopies(dir, name), [BROKEN]);
    JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
    save();
    assert.equal(brokenCopies(dir, name).length, 1, 'a good file is not copied');
  });
}

test('an unreadable file is never replaced', () => {
  const { saveJson } = require('../src/safefile.js');
  const dir = tmp();
  const file = path.join(dir, 'x.local.json');
  fs.mkdirSync(file); // reading a directory fails with something other than ENOENT
  assert.throws(() => saveJson(file, { a: 1 }));
  assert.deepEqual(fs.readdirSync(dir), ['x.local.json']);
});
