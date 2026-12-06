// Clone from a URL on the HUD (src/reposcloneipc.js): the phone's repo.clone
// path, a URL only, and nothing runs without Mati's native yes.

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { parseCloneRequest, registerRepoCloneIpc } = require('../src/reposcloneipc');

function setup({ confirm = true, trusted = true, status = 'cloned' } = {}) {
  const handlers = {};
  const cloned = [];
  const asked = [];
  registerRepoCloneIpc({
    ipcMain: { handle: (ch, fn) => (handlers[ch] = fn) },
    clone: async (p) => (cloned.push(p), { status, name: 'repo' }),
    confirmClone: async (r) => (asked.push(r), confirm),
    isTrustedSender: () => trusted,
  });
  return { invoke: (arg) => handlers['repos:clone']({}, arg), cloned, asked };
}

test('parseCloneRequest: only {url}, https github.com owner/repo', () => {
  assert.equal(parseCloneRequest({ url: 'https://github.com/Kotsur69/Blade-Bullet.git' }).remote.name, 'blade-bullet');
  for (const bad of [null, {}, { url: 'http://github.com/a/b' }, { url: 'https://evil.com/a/b' }, { url: 'C:\\repos\\x' },
    { url: 'https://github.com/a/b', dir: 'C:\\x' }, { url: 'x'.repeat(301) }]) {
    assert.equal(parseCloneRequest(bad), null, JSON.stringify(bad));
  }
});

test('repos:clone asks natively with owner/repo first; a no clones nothing', async () => {
  const no = setup({ confirm: false });
  assert.deepEqual(await no.invoke({ url: 'https://github.com/acme/tool' }), { ok: false, reason: 'declined' });
  assert.deepEqual(no.asked, [{ owner: 'acme', name: 'tool' }]);
  assert.equal(no.cloned.length, 0);
  const yes = setup();
  assert.deepEqual(await yes.invoke({ url: 'https://github.com/acme/tool' }), { ok: true, name: 'repo' });
  assert.deepEqual(yes.cloned, [{ url: 'https://github.com/acme/tool' }]);
});

test('repos:clone maps the clone path\'s refusals, refuses bad URLs and other senders before asking', async () => {
  assert.deepEqual(await setup({ status: 'refused: folder exists' }).invoke({ url: 'https://github.com/acme/tool' }), { ok: false, reason: 'folder-exists' });
  assert.deepEqual(await setup({ status: 'failed: auth' }).invoke({ url: 'https://github.com/acme/tool' }), { ok: false, reason: 'clone-failed' });
  const bad = setup();
  assert.deepEqual(await bad.invoke({ url: 'https://gitlab.com/acme/tool' }), { ok: false, reason: 'bad-url' });
  assert.equal(bad.asked.length, 0);
  assert.deepEqual(await setup({ trusted: false }).invoke({ url: 'https://github.com/acme/tool' }), { ok: false, reason: 'untrusted' });
});
