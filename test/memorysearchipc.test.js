// Memory search from the HUD (src/memorysearchipc.js) goes through the phone's
// own memory.search handler, so both accept and return exactly the same.

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { registerMemorySearchIpc } = require('../src/memorysearchipc');
const { createHostMemory } = require('../src/hostmemory');

function setup({ trusted = true, search } = {}) {
  const handlers = {};
  const calls = [];
  const memory = createHostMemory({
    dir: () => 'unused',
    search: async (query, opts) => {
      calls.push([query, opts]);
      return search ? search(query, opts) : [];
    },
  });
  registerMemorySearchIpc({ ipcMain: { handle: (ch, fn) => (handlers[ch] = fn) }, memory, isTrustedSender: () => trusted });
  return { invoke: (arg) => handlers['memory:search']({}, arg), calls };
}

test('memory:search: the phone handler\'s checks and results, as {ok, results}', async () => {
  const s = setup({
    search: async () => [
      { key: 'a/b/c', project: 'a/b', type: 'gotcha', title: 'Confirmed one', confidence: 'confirmed', snippet: 'body text', source: 'x' },
      { key: 'a/b/d', project: 'a/b', type: 'gotcha', title: 'Inbox one', confidence: 'proposed', snippet: 'secret-ish draft', source: 'x' },
    ],
  });
  const res = await s.invoke({ query: '  run tests  ' });
  assert.equal(res.ok, true);
  assert.equal(res.results.length, 2);
  assert.equal(res.results[0].snippet, 'body text');
  assert.equal(res.results[1].snippet, undefined, 'an unreviewed memory\'s text never leaves');
  assert.equal(res.results[1].unreviewed, true);
  assert.equal(s.calls[0][0], 'run tests');
});

test('memory:search: bad payloads are refused with the phone\'s codes; untrusted senders too', async () => {
  const s = setup();
  assert.deepEqual(await s.invoke({ query: '' }), { ok: false, reason: 'badQuery' });
  assert.deepEqual(await s.invoke({ query: 'x', extra: 1 }), { ok: false, reason: 'badPayload' });
  assert.deepEqual(await s.invoke({ query: 'x', limit: 99 }), { ok: false, reason: 'badLimit' });
  assert.equal(s.calls.length, 0);
  const u = setup({ trusted: false });
  assert.deepEqual(await u.invoke({ query: 'x' }), { ok: false, reason: 'untrusted' });
});
