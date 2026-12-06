// A desktop notification per Luna's Work decision that starts waiting
// (src/lunasworkDecisionNotify.js), and the Ask history channel
// (lunaswork:askHistory) - PC first, the phone had both.

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { newDecisions, createDecisionNotifier } = require('../src/lunasworkDecisionNotify');
const { registerLunasworkIpc } = require('../src/lunasworkipc');

const status = (ids) => ({ pendingDecisions: ids.map((id) => ({ id, kind: 'stuckCard', question: `Question ${id}?` })) });

test('newDecisions: only ids not seen before; junk dropped; an unknown kind reads as other', () => {
  assert.deepEqual(newDecisions(new Set([1]), status([1, 2])), [{ id: 2, kind: 'stuckCard' }]);
  assert.deepEqual(newDecisions(new Set(), null), []);
  assert.deepEqual(newDecisions(new Set(), { pendingDecisions: [{ id: 'x' }, null] }), []);
  assert.deepEqual(newDecisions(new Set(), { pendingDecisions: [{ id: 3, kind: '<evil>' }] }), [{ id: 3, kind: 'other' }]);
});

test('the notifier raises one notification per decision, ever - naming the type, never the model-written question', () => {
  const shown = [];
  const n = createDecisionNotifier({ notify: (x) => shown.push(x) });
  n.onEvent({ type: 'decision', status: status([7]) });
  n.onEvent({ type: 'phase', status: status([7]) });
  n.onEvent({ type: 'decision', status: status([7, 8]) });
  assert.deepEqual(shown.map((s) => s.body), ['A "stuckCard" decision needs your answer.', 'A "stuckCard" decision needs your answer.']);
  assert.ok(shown.every((s) => !s.body.includes('Question')), 'no question text on the lock screen');
  const logs = [];
  const broken = createDecisionNotifier({ notify: () => { throw new Error('no display'); }, log: (l) => logs.push(l) });
  assert.doesNotThrow(() => broken.onEvent({ status: status([1]) }));
  assert.match(logs[0], /no display/);
});

test('lunaswork:askHistory returns the last questions of the Ask service, read-only', async () => {
  const handlers = {};
  const items = Array.from({ length: 14 }, (_, i) => ({ id: i + 1, question: `q${i + 1}`, answer: `a${i + 1}`, status: 'answered', sources: [] }));
  registerLunasworkIpc({
    ipcMain: { handle: (ch, fn) => (handlers[ch] = fn) },
    projects: () => [],
    createSession: () => null,
    ask: { ask: async () => ({ ok: true, item: {} }), items: () => items },
  });
  const res = await handlers['lunaswork:askHistory']({});
  assert.equal(res.ok, true);
  assert.equal(res.items.length, 10);
  assert.equal(res.items.at(-1).question, 'q14');
});

test('the HUD board has "Retry all", the dashboard the wheel buttons (static)', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
  assert.match(read('src/renderer/modules/orchestra.js'), /function retryAllRow\(ids\)/);
  assert.match(read('src/renderer/modules/lunasworkDashboard.js'), /lunasworkHandOver|'lunasworkHandOver'/);
  const i18n = read('src/renderer/i18n.js');
  for (const key of ['orch.retryAll', 'git.fetchAll', 'git.clone', 'mem.search', 'mem.inbox.reason.too-vague']) assert.equal(i18n.split(`'${key}':`).length - 1, 2, key);
});
