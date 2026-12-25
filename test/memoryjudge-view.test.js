// ============================================================================
// LunaCore - the "Let Opus decide" block over the memory inbox
// (src/renderer/modules/memoryjudgeview.js)
// ============================================================================

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { createDom, keyI18n } = require('./fixtures/fakedom.js');

const { document, window } = createDom();
window.i18n = keyI18n();
globalThis.window = window;
globalThis.document = document;

const { createJudgeFlow, judgeLine, leftNote, judgeErrorKey, judgeUndoKey } = require('../src/renderer/modules/memoryjudgeview.js');

const RUN = 'a'.repeat(16);
const IDLE = { running: false, stopping: false, phase: null, total: 0, done: 0, approved: 0, rejected: 0, pairs: 0, left: 0, skipped: 0, error: null, finishedAt: null };
const decision = (n, over = {}) => ({ id: String(n).repeat(16), run: RUN, kind: 'entry', verdict: 'approve', key: `global/m${n}`, project: 'github.com/acme/hud', type: 'gotcha', title: `<b>Title ${n}</b>`, note: `why ${n}`, reason: null, undone: false, ...over });
const answer = (over = {}) => ({ ok: true, status: IDLE, busy: false, auto: false, keepDays: 14, decisions: [], left: {}, ...over });

function setup(info, reply = { ok: true }) {
  const calls = [];
  let loads = 0;
  const flow = createJudgeFlow({ call: async (...args) => (calls.push(args), reply), load: () => loads++ });
  flow.setStatus(info);
  const root = document.createElement('div');
  document.body.replaceChildren(root);
  const draw = (opts = {}) => {
    const block = flow.block({ waiting: 3, locked: false, ...opts });
    root.replaceChildren(...(block ? [block] : []));
    return block;
  };
  const control = (name) => root.querySelector(`[data-judge="${name}"]`);
  return { flow, calls, draw, control, root, loads: () => loads };
}
const settle = () => new Promise((resolve) => setImmediate(resolve));

test('the button starts the job once, and is off when nothing waits, a draft is open or a model job runs', async () => {
  const s = setup(answer());
  s.draw();
  s.control('go').fire('click');
  s.control('go').fire('click');
  await settle();
  assert.deepEqual(s.calls, [['memoryJudgeStart']]);
  assert.equal(s.loads(), 1);
  for (const [info, opts] of [[answer(), { waiting: 0 }], [answer(), { locked: true }], [answer({ busy: true }), {}]]) {
    const off = setup(info);
    off.draw(opts);
    assert.equal(off.control('go').disabled, true);
  }
});

test('while it runs the button stops it, and nothing can be undone', async () => {
  const s = setup(answer({ busy: true, status: { ...IDLE, running: true, phase: 'entries', total: 9, done: 3 }, decisions: [decision(1), decision(2)] }));
  s.draw();
  assert.equal(s.control('go').disabled, false);
  assert.equal(s.control(`undo:${'1'.repeat(16)}`).disabled, true);
  assert.equal(s.control('undo-all').disabled, true);
  s.control('go').fire('click');
  await settle();
  assert.deepEqual(s.calls, [['memoryJudgeStop']]);
});

test('model text is shown as text, and undo names the decision by its id', async () => {
  const s = setup(answer({ decisions: [decision(1), decision(2, { undone: true })] }));
  s.draw();
  assert.ok(s.root.textContent.includes('<b>Title 1</b>'));
  assert.equal(s.root.querySelectorAll('b').length, 0);
  assert.equal(s.control(`undo:${'2'.repeat(16)}`), null, 'an undone one has no button');
  s.control(`undo:${'1'.repeat(16)}`).fire('click');
  await settle();
  assert.deepEqual(s.calls, [['memoryJudgeUndo', '1'.repeat(16)]]);
});

test('undo all asks first and names the run', async () => {
  const s = setup(answer({ decisions: [decision(1), decision(2), decision(3, { run: 'b'.repeat(16) })] }));
  s.draw();
  s.control('undo-all').fire('click');
  assert.deepEqual(s.calls, []);
  s.draw();
  s.control('undo-all-yes').fire('click');
  await settle();
  assert.deepEqual(s.calls, [['memoryJudgeUndoRun', RUN]]);
});

test('a refusal is said under the block; the focus survives a repaint', async () => {
  const s = setup(answer(), { ok: false, reason: 'busy' });
  s.draw();
  s.control('go').focus();
  s.control('go').fire('click');
  await settle();
  const name = s.flow.focused();
  assert.equal(name, 'go');
  const block = s.draw();
  s.flow.refocus(block, name);
  assert.ok(document.activeElement === s.control('go'));
  assert.ok(s.root.textContent.includes('mem.judge.err.busy'));
});

test('without an answer from main there is no block', () => {
  const s = setup({ ok: false, reason: 'failed' });
  assert.equal(s.draw(), null);
  assert.equal(s.flow.note('global/x'), '');
});

test('lines and notes: idle says nothing, an ended run says why, a left entry says what was asked', () => {
  assert.equal(judgeLine(IDLE), '');
  assert.match(judgeLine({ ...IDLE, finishedAt: 1, error: 'model-cli-error' }), /mem\.judge\.done.*mem\.judge\.failed/s);
  assert.match(judgeLine({ ...IDLE, running: true, stopping: true }), /mem\.judge\.stopping/);
  assert.equal(leftNote({}, 'constructor'), '');
  assert.equal(leftNote({ k: { why: 'undone', note: 'x' } }, 'k'), 'mem.judge.takenBack');
  assert.match(leftNote({ k: { why: 'risky', note: '' } }, 'k'), /heldRisky/);
  assert.match(leftNote({ k: { why: 'asked', note: 'Still used?' } }, 'k'), /leftNote/);
});

test('every text of the block exists in both languages, without Polish diacritics', () => {
  const src = ['memoryjudgeview.js', 'memoryinbox.js', 'memorybrain.js'].map((f) => fs.readFileSync(path.join(__dirname, '../src/renderer/modules', f), 'utf8')).join('\n');
  const i18n = fs.readFileSync(path.join(__dirname, '../src/renderer/i18n.js'), 'utf8');
  const keys = [...new Set([...src.matchAll(/'(mem\.(?:judge|brain\.pill)\.[\w.]+)'/g)].map((m) => m[1]))];
  for (const reason of ['model-no-claude', 'model-timeout', 'store', 'bad-answer', 'x']) keys.push(judgeErrorKey(reason));
  for (const reason of ['changed', 'busy', 'undone', 'x']) keys.push(judgeUndoKey(reason));
  assert.ok(keys.length > 30);
  for (const key of keys) {
    const lines = i18n.split('\n').filter((l) => l.trimStart().startsWith(`'${key}':`));
    assert.equal(lines.length, 2, key);
    assert.doesNotMatch(lines[0], /[ąćęłńóśźż]/i, key);
  }
});
