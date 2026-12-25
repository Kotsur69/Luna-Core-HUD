// ============================================================================
// Git station widget (modules/git.js): a failed load is not "no repos"
// ----------------------------------------------------------------------------
// When main could not answer, the widget said "no repos on the list" and
// offered the disk scan. It must say that loading failed, keep the rows it
// already had, and recover on the next refresh.
// ============================================================================

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createDom, keyI18n } = require('./fixtures/fakedom.js');

const { document, window } = createDom();
const repo = { path: 'C:/r', name: 'r', state: 'clean', status: { branch: 'main', staged: 0, changed: 0, untracked: 0, upstream: 'o' }, lastCommit: null };
const main = { repos: async () => [], scan: async () => [] };
Object.assign(window, { i18n: keyI18n(), lunacore: { getRepos: () => main.repos(), scanRepos: () => main.scan() }, matchMedia: () => ({ matches: true }) });
globalThis.window = window;
globalThis.document = document;
globalThis.getComputedStyle = () => ({ getPropertyValue: () => '0ms' });

require('../src/renderer/modules/git.js');
const { getWidget } = require('../src/renderer/modules/registry.js');

const root = document.createElement('div');
for (const [id, tag] of [['git-list', 'ul'], ['git-empty', 'p'], ['git-refresh', 'button'], ['git-scan', 'button']]) {
  const node = document.createElement(tag);
  node.id = id;
  root.append(node);
}
document.body.append(root);

const settle = () => new Promise((resolve) => setImmediate(resolve));
const $ = (id) => root.querySelector(`#${id}`);
const fails = async () => { throw new Error('ipc'); };
const refresh = async (answer) => {
  main.repos = answer;
  $('git-refresh').click();
  await settle();
};

test('a failed load says so, keeps the known repos and clears on the next good answer', async (t) => {
  main.repos = fails;
  const unmount = getWidget('git').mount(root);
  t.after(unmount);
  await settle();
  assert.equal($('git-empty').textContent, 'git.loadFailed');
  assert.notEqual($('git-empty').style.display, 'none');
  assert.equal($('git-scan').style.display, 'none', 'a scan does not help here');

  await refresh(async () => []);
  assert.equal($('git-empty').textContent, 'git.empty');
  assert.equal($('git-scan').style.display, '');

  await refresh(async () => [repo]);
  assert.equal($('git-list').children.length, 1);
  assert.equal($('git-empty').style.display, 'none');

  for (const bad of [fails, async () => null]) {
    await refresh(bad);
    assert.equal($('git-list').children.length, 1, 'the known repo stays');
    assert.equal($('git-empty').textContent, 'git.loadFailed');
    assert.equal($('git-empty').style.display, '');
  }

  await refresh(async () => []);
  main.scan = fails;
  $('git-scan').click();
  await settle();
  assert.equal($('git-empty').textContent, 'git.loadFailed');
});

test('the message exists in both languages', () => {
  const i18n = require('node:fs').readFileSync(require('node:path').join(__dirname, '../src/renderer/i18n.js'), 'utf8');
  assert.equal(i18n.split("'git.loadFailed':").length - 1, 2);
});
