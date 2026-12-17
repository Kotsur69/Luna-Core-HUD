'use strict';

// Regression: removing a project and adding it back under the same label used
// to regenerate the same id while leaving it in `removedIds`, so loadProjects()
// hid the re-added entry and cloud sync propagated it as a deletion.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Redirect the writable config root to a temp dir before projects.js loads,
// so the test never touches the repo's config/projects.local.json.
const paths = require('../src/paths');
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lunacore-readd-'));
paths.local = (name) => path.join(tmpDir, name);
paths.ensureUserDir = () => true;

const { addProject, removeProject, loadProjects } = require('../src/projects');

const localFile = path.join(tmpDir, 'projects.local.json');
const readLocal = () => JSON.parse(fs.readFileSync(localFile, 'utf8'));

test.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

test('a project removed and added back under the same label is listed again', () => {
  const dir = path.join(tmpDir, 'SteelQuote');
  const first = addProject({ label: 'SteelQuote', path: dir });
  removeProject(first.addedId);
  assert.ok(readLocal().removedIds.includes(first.addedId));

  const again = addProject({ label: 'SteelQuote', path: dir });

  assert.equal(again.addedId, first.addedId);
  assert.ok(loadProjects().projects.some((p) => p.id === again.addedId));
  assert.ok(!readLocal().removedIds.includes(again.addedId));
});

test('re-adding drops a stale entry stored under the tombstoned id', () => {
  fs.writeFileSync(localFile, JSON.stringify({
    projects: [{ id: 'old-repo', label: 'old-repo', path: path.join(tmpDir, 'stale') }],
    removedIds: ['old-repo', 'other'],
  }));

  addProject({ label: 'old-repo', path: path.join(tmpDir, 'fresh') });

  const doc = readLocal();
  const entries = doc.projects.filter((p) => p.id === 'old-repo');
  assert.equal(entries.length, 1);
  assert.equal(entries[0].path.endsWith('fresh'), true);
  assert.deepEqual(doc.removedIds, ['other']);
});
