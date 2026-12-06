// The HUD side of answering decisions and sending feedback
// (modules/lunasworkDecisionAnswer.js, modules/lunasworkFeedbackForm.js):
// the pure helpers, and static checks that values are never painted as HTML
// and that preload exposes exactly the two new calls.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { answerChoices, answerErrorKey, draftKey, pruneDrafts } from '../src/renderer/modules/lunasworkDecisionAnswer.js';
import { feedbackStatusKey } from '../src/renderer/modules/lunasworkFeedbackForm.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('answerChoices: options with the default marked, free text, a secret masked', () => {
  assert.deepEqual(answerChoices({ kind: 'stuckCard', options: ['approve', 'reject'], defaultAnswer: 'reject' }), {
    options: [{ value: 'approve', isDefault: false }, { value: 'reject', isDefault: true }],
    freeText: false,
    masked: false,
  });
  assert.deepEqual(answerChoices({ kind: 'secret', options: ['skip'], defaultAnswer: null, freeText: true }), {
    options: [{ value: 'skip', isDefault: false }],
    freeText: true,
    masked: true,
  });
  assert.deepEqual(answerChoices(null), { options: [], freeText: false, masked: false });
  assert.deepEqual(answerChoices({ options: ['ok', '', 3] }).options.map((o) => o.value), ['ok']);
});

test('answerErrorKey / feedbackStatusKey: only safe reason names reach i18n', () => {
  assert.equal(answerErrorKey('alreadyAnswered'), 'lw.err.alreadyAnswered');
  assert.equal(answerErrorKey('answer-declined'), 'lw.err.answer-declined');
  assert.equal(answerErrorKey('<img onerror=x>'), 'lw.err.failed');
  assert.equal(answerErrorKey(undefined), 'lw.err.failed');
  assert.equal(feedbackStatusKey('planned'), 'lw.feedback.status.planned');
  assert.equal(feedbackStatusKey('hacked'), 'lw.feedback.status.new');
  assert.equal(draftKey('lwrun1', 5), 'lwrun1:5');
});

test('pruneDrafts: drafts of decisions no longer pending (or of another run) are dropped', () => {
  const drafts = new Map([['lwrun1:5', 'typed'], ['lwrun1:6', 'secret-dsn'], ['lwold:5', 'old run']]);
  pruneDrafts(drafts, 'lwrun1', [{ id: 5 }]);
  assert.deepEqual([...drafts.keys()], ['lwrun1:5']);
  pruneDrafts(drafts, null, undefined);
  assert.equal(drafts.size, 0, 'no run: nothing kept');
});

test('the new HUD modules paint through textContent only', () => {
  for (const rel of ['src/renderer/modules/lunasworkDecisionAnswer.js', 'src/renderer/modules/lunasworkFeedbackForm.js']) {
    const src = read(rel);
    assert.doesNotMatch(src, /innerHTML|outerHTML|insertAdjacentHTML|document\.write/, rel);
  }
});

test('preload exposes the two run inputs, each on its own fixed channel', () => {
  const src = read('src/preload.js');
  assert.match(src, /lunasworkAnswer: \(runId, id, answer\) => ipcRenderer\.invoke\('lunaswork:answer'/);
  assert.match(src, /lunasworkFeedback: \(runId, text\) => ipcRenderer\.invoke\('lunaswork:feedback'/);
});

test('every new HUD string exists in pl and en', async () => {
  const src = read('src/renderer/i18n.js');
  for (const key of [
    'lw.answer.send', 'lw.answer.free', 'lw.answer.secret', 'lw.feedback', 'lw.feedback.hint', 'lw.feedback.ph',
    'lw.feedback.noRun', 'lw.feedback.send', 'lw.feedback.sent', 'lw.feedback.client',
    'lw.err.unknownDecision', 'lw.err.alreadyAnswered', 'lw.err.badAnswer', 'lw.err.answer-busy', 'lw.err.answer-declined',
    'lw.err.feedbackFull', 'lw.err.badText', 'lw.err.badFeedback', 'lw.err.too-soon', 'lw.err.untrusted',
    ...['new', 'waiting', 'planned', 'built', 'verified', 'declined', 'noted'].map((s) => `lw.feedback.status.${s}`),
  ]) {
    const hits = src.split(`'${key}':`).length - 1;
    assert.equal(hits, 2, `${key} should be defined once per language`);
  }
});
