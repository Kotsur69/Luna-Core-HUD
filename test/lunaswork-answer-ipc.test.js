// ============================================================================
// Luna's Work from the HUD (src/lunasworkansweripc.js): answering a decision
// and sending B17 feedback - the two actions that used to be phone-only. The
// PC path must accept exactly what the phone path accepts (parity tables),
// approving a risky decision takes the native confirm, and the author of HUD
// feedback is always Mati.
// ============================================================================

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const A = require('../src/lunasworkansweripc');
const { createDecision, answerDecision, publicDecisions, answerUnit } = require('../src/lunasworkDecisions');
const { feedbackUnit, createItem } = require('../src/lunasworkFeedback');

const RUN = 'lwrun1';
const NOW = Date.UTC(2026, 11, 6, 18, 0, 0);

function fakeIpc() {
  const handlers = {};
  return {
    handle: (ch, fn) => (handlers[ch] = fn),
    invoke: (ch, arg) => handlers[ch]({}, arg),
    channels: () => Object.keys(handlers).sort(),
  };
}

/** A decision list the way the controller keeps it. */
function decisions(specs) {
  let list = [];
  let t = NOW;
  for (const spec of specs) {
    const res = createDecision(spec, { now: (t += 1), list, iteration: 3 });
    assert.ok(res.ok, JSON.stringify(res));
    list = [...list, res.decision];
  }
  return list;
}

/** A controller double backed by the real answer/feedback rules. */
function fakeController(list, { feedbackItems = [] } = {}) {
  const calls = [];
  const state = { list, feedback: feedbackItems };
  return {
    calls,
    state,
    status: () => ({
      active: true,
      runId: RUN,
      pendingDecisions: publicDecisions(state.list.map((d) => ({ ...d, runId: RUN }))),
      feedback: { runId: RUN, items: state.feedback },
    }),
    answer: (p) => {
      calls.push(['answer', p]);
      if (p.runId !== undefined && p.runId !== RUN) return { ok: false, reason: 'unknownDecision', message: 'x' };
      const res = answerDecision(state.list, { id: p.id, answer: p.answer }, { by: 'mati', now: NOW });
      if (!res.ok) return { ok: false, reason: res.error, message: 'x' };
      state.list = res.list;
      return { ok: true, status: {} };
    },
    feedback: (p) => {
      calls.push(['feedback', p]);
      if (p.runId !== RUN) return { ok: false, reason: 'otherRun', message: 'x' };
      const res = createItem({ text: p.text, author: p.author }, { now: NOW, list: state.feedback });
      if (!res.ok) return { ok: false, reason: res.error, message: 'x' };
      state.feedback = [...state.feedback, res.item];
      return { ok: true, id: res.item.id };
    },
  };
}

function setup(list, opts = {}) {
  const ipc = fakeIpc();
  const controller = fakeController(list, opts);
  const asked = [];
  let clock = NOW;
  A.registerRunInputIpc({
    ipcMain: ipc,
    controller,
    isKnownProject: () => true,
    confirmAnswer: async (d) => {
      asked.push(d);
      return opts.confirm !== undefined ? opts.confirm : true;
    },
    now: () => clock,
  });
  return { ipc, controller, asked, tick: (ms) => { clock += ms; } };
}

// ---- payloads -----------------------------------------------------------------

test('parseAnswerRequest: exactly {runId, id, answer}, a positive id, a non-empty capped answer', () => {
  assert.deepEqual(A.parseAnswerRequest({ runId: RUN, id: 5, answer: 'approve' }), { runId: RUN, id: 5, answer: 'approve' });
  for (const bad of [
    null, 'x', [], {},
    { runId: RUN, id: 5, answer: 'approve', author: 'client' },
    { runId: 'BAD RUN', id: 5, answer: 'approve' },
    { runId: RUN, id: 0, answer: 'approve' },
    { runId: RUN, id: 1.5, answer: 'approve' },
    { runId: RUN, id: '5', answer: 'approve' },
    { runId: RUN, id: 5, answer: '' },
    { runId: RUN, id: 5, answer: 'x'.repeat(1001) },
    { runId: RUN, id: 5, answer: 7 },
  ]) assert.equal(A.parseAnswerRequest(bad), null, JSON.stringify(bad));
});

test('parseFeedbackRequest: exactly {runId, text}, text not empty once cleaned, capped', () => {
  assert.deepEqual(A.parseFeedbackRequest({ runId: RUN, text: 'combat is slow' }), { runId: RUN, text: 'combat is slow' });
  for (const bad of [
    null, {}, { runId: RUN }, { runId: RUN, text: '   ' }, { runId: RUN, text: 'x'.repeat(A.MAX_FEEDBACK_PAYLOAD + 1) },
    { runId: RUN, text: 'ok', author: 'client' }, { runId: 'BAD RUN', text: 'ok' },
  ]) assert.equal(A.parseFeedbackRequest(bad), null, JSON.stringify(bad));
});

// ---- lunaswork:answer -----------------------------------------------------------

test('answer: a plain decision is answered at once, the public status comes back', async () => {
  const list = decisions([{ kind: 'stuckCard', question: 'Try card again?', options: ['approve', 'reject'], defaultAnswer: 'reject' }]);
  const { ipc, controller, asked } = setup(list);
  const res = await ipc.invoke('lunaswork:answer', { runId: RUN, id: list[0].id, answer: 'approve' });
  assert.equal(res.ok, true);
  assert.equal(res.status.runId, RUN);
  assert.equal(asked.length, 0, 'no native confirm for a stuck card');
  assert.equal(controller.state.list[0].answer, 'approve');
  assert.equal(controller.state.list[0].answeredBy, 'mati');
});

test('answer: approving a risky decision asks natively first; a no leaves it pending', async () => {
  for (const kind of A.RISKY_KINDS) {
    const list = decisions([{ kind, question: `Risky ${kind}?`, options: ['approve', 'reject'], defaultAnswer: 'reject' }]);
    const declined = setup(list, { confirm: false });
    const res = await declined.ipc.invoke('lunaswork:answer', { runId: RUN, id: list[0].id, answer: 'approve' });
    assert.deepEqual(res, { ok: false, reason: 'answer-declined' }, kind);
    assert.equal(declined.asked.length, 1);
    assert.match(declined.asked[0].message, new RegExp(`"${kind}"`));
    assert.equal(declined.controller.calls.length, 0, 'never reached the controller');

    const yes = setup(list, { confirm: true });
    assert.equal((await yes.ipc.invoke('lunaswork:answer', { runId: RUN, id: list[0].id, answer: 'approve' })).ok, true, kind);
    // Rejecting a risky one is the safe side: no extra click.
    const rejectList = decisions([{ kind, question: `Risky ${kind}?`, options: ['approve', 'reject'], defaultAnswer: 'reject' }]);
    const rejecting = setup(rejectList);
    assert.equal((await rejecting.ipc.invoke('lunaswork:answer', { runId: RUN, id: rejectList[0].id, answer: 'reject' })).ok, true);
    assert.equal(rejecting.asked.length, 0);
  }
});

test('answer: refusals keep their known reason, anything else is failed; a throw is failed', async () => {
  const list = decisions([{ kind: 'stuckCard', question: 'Q?', options: ['approve', 'reject'], defaultAnswer: 'reject' }]);
  const { ipc } = setup(list);
  assert.deepEqual(await ipc.invoke('lunaswork:answer', { runId: RUN, id: 999, answer: 'approve' }), { ok: false, reason: 'unknownDecision' });
  assert.deepEqual(await ipc.invoke('lunaswork:answer', { runId: RUN, id: list[0].id, answer: 'maybe' }), { ok: false, reason: 'badAnswer' });
  assert.deepEqual(await ipc.invoke('lunaswork:answer', { runId: RUN, id: list[0].id, answer: 'approve', extra: 1 }), { ok: false, reason: 'badAnswer' });
  await ipc.invoke('lunaswork:answer', { runId: RUN, id: list[0].id, answer: 'approve' });
  // No longer pending: refused before the controller (fail closed), as unknown.
  assert.deepEqual(await ipc.invoke('lunaswork:answer', { runId: RUN, id: list[0].id, answer: 'reject' }), { ok: false, reason: 'unknownDecision' });

  const ipc2 = fakeIpc();
  A.registerRunInputIpc({
    ipcMain: ipc2,
    isKnownProject: () => true,
    controller: {
      status: () => ({ pendingDecisions: [{ id: 1, kind: 'stuckCard', options: ['x'], defaultAnswer: 'x' }] }),
      answer: () => ({ ok: false, reason: 'weird internal thing', message: '/secret/path' }),
      feedback: () => { throw new Error('boom'); },
    },
  });
  assert.deepEqual(await ipc2.invoke('lunaswork:answer', { runId: RUN, id: 1, answer: 'x' }), { ok: false, reason: 'failed' });
  assert.deepEqual(await ipc2.invoke('lunaswork:feedback', { runId: RUN, text: 'hi there' }), { ok: false, reason: 'failed' });
});

test('answer: no confirmAnswer wired means a risky approval is refused, never auto-approved', async () => {
  const list = decisions([{ kind: 'production', question: 'Apply to prod?', options: ['approve', 'reject'], defaultAnswer: 'reject' }]);
  const ipc = fakeIpc();
  const controller = fakeController(list);
  A.registerRunInputIpc({ ipcMain: ipc, controller, isKnownProject: () => true });
  assert.deepEqual(await ipc.invoke('lunaswork:answer', { runId: RUN, id: list[0].id, answer: 'approve' }), { ok: false, reason: 'answer-busy' });
  assert.equal(controller.calls.length, 0);
});

test('needsConfirm: anything the safe default would not do, and nothing else', () => {
  const d = (kind, extra = {}) => ({ kind, defaultAnswer: 'reject', ...extra });
  const cases = [
    // Risky approvals (Mati's choice) and building outside the design.
    [d('production'), 'approve', true], [d('featureDelete'), 'approve', true], [d('designChange'), 'approve', true],
    [d('outOfScope'), 'approve', true], [d('production'), 'reject', false],
    // A client's scope change: any answer but no; a secret: anything but skip (where reports go).
    [d('clientScope', { defaultAnswer: null }), 'yes', true], [d('clientScope', { defaultAnswer: null }), 'maybe later', true],
    [d('clientScope', { defaultAnswer: null }), 'no', false],
    [d('secret', { defaultAnswer: null }), 'https://k@evil.example/1', true], [d('secret', { defaultAnswer: null }), 'skip', false],
    // Generic gates (paid-asset spend, second opinion): anything but the default.
    [d('other', { defaultAnswer: 'skip-spend' }), 'approve-spend', true], [d('other', { defaultAnswer: 'skip-spend' }), 'skip-spend', false],
    // Everyday answers stay one click.
    [d('stuckCard'), 'approve', false], [d('dependency', { defaultAnswer: 'approve' }), 'approve', false],
    [d('harnessLoop', { defaultAnswer: 'keep-going' }), 'stop', false], [null, 'approve', false],
  ];
  for (const [decision, answer, want] of cases) assert.equal(A.needsConfirm(decision, answer), want, `${decision && decision.kind} / ${answer}`);
});

test('confirmText: code-owned lines first, model text quoted and cut, invisible characters gone, a secret shows its host only', () => {
  const t1 = A.confirmText({ kind: 'designChange', question: 'Rewrite ‮DESIGN.md​ section', detail: 'x'.repeat(500) }, 'approve');
  assert.match(t1.message, /"designChange" decision/);
  assert.match(t1.detail, /^Answer: "approve"/);
  assert.match(t1.detail, /Question: "Rewrite DESIGN\.md section"/);
  assert.doesNotMatch(t1.detail, /[​-‏‪-‮]/);
  assert.ok(t1.detail.split('Detail: ')[1].length <= 202, 'detail cut to ~200 chars');
  const key = '0123456789abcdef0123456789abcdef';
  const t2 = A.confirmText({ kind: 'secret', question: 'DSN?' }, `https://${key}@o1.ingest.sentry.io/123`);
  assert.match(t2.detail, /will go to: o1\.ingest\.sentry\.io/);
  assert.ok(!t2.detail.includes(key), 'the key never shows');
  assert.equal(A.dsnHost('not a dsn'), null);
});

test('answer: an id missing from the status is refused (fail closed), and so is a call from another sender', async () => {
  const list = decisions([{ kind: 'stuckCard', question: 'Q?', options: ['approve', 'reject'], defaultAnswer: 'reject' }]);
  const ipc = fakeIpc();
  const controller = fakeController(list);
  let trusted = false;
  A.registerRunInputIpc({ ipcMain: ipc, controller, isKnownProject: () => true, isTrustedSender: () => trusted });
  assert.deepEqual(await ipc.invoke('lunaswork:answer', { runId: RUN, id: list[0].id, answer: 'approve' }), { ok: false, reason: 'untrusted' });
  assert.deepEqual(await ipc.invoke('lunaswork:feedback', { runId: RUN, text: 'hi there' }), { ok: false, reason: 'untrusted' });
  trusted = true;
  assert.deepEqual(await ipc.invoke('lunaswork:answer', { runId: RUN, id: list[0].id + 1, answer: 'approve' }), { ok: false, reason: 'unknownDecision' });
  assert.equal(controller.calls.length, 0);
  assert.equal((await ipc.invoke('lunaswork:answer', { runId: RUN, id: list[0].id, answer: 'approve' })).ok, true);
});

// ---- lunaswork:feedback ---------------------------------------------------------

test('feedback: the author is always mati, the item shows in the status, a double click is refused', async () => {
  const { ipc, controller, tick } = setup([]);
  const res = await ipc.invoke('lunaswork:feedback', { runId: RUN, text: '  combat is slow  ' });
  assert.equal(res.ok, true);
  assert.equal(controller.calls[0][1].author, 'mati');
  assert.equal(res.status.feedbackItems.length, 1);
  assert.equal(res.status.feedbackItems[0].text, 'combat is slow');
  assert.equal(res.status.feedbackItems[0].status, 'new');
  assert.deepEqual(await ipc.invoke('lunaswork:feedback', { runId: RUN, text: 'again' }), { ok: false, reason: 'too-soon' });
  tick(A.FEEDBACK_GAP_MS);
  assert.equal((await ipc.invoke('lunaswork:feedback', { runId: RUN, text: 'again' })).ok, true);
  tick(A.FEEDBACK_GAP_MS);
  assert.deepEqual(await ipc.invoke('lunaswork:feedback', { runId: 'otherrun', text: 'x y z' }), { ok: false, reason: 'otherRun' });
});

test('only the handlers the controller supports are registered', () => {
  const ipc = fakeIpc();
  A.registerRunInputIpc({ ipcMain: ipc, controller: { status: () => ({}) }, isKnownProject: () => true });
  assert.deepEqual(ipc.channels(), []);
  const both = fakeIpc();
  A.registerRunInputIpc({ ipcMain: both, controller: fakeController([]), isKnownProject: () => true });
  assert.deepEqual(both.channels(), ['lunaswork:answer', 'lunaswork:feedback']);
});

// ---- parity with the phone ------------------------------------------------------

test('parity: the HUD accepts exactly the answers the phone accepts, for every decision shape', () => {
  const shapes = decisions([
    { kind: 'stuckCard', question: 'Try again?', options: ['approve', 'reject'], defaultAnswer: 'reject' },
    { kind: 'clientScope', question: 'Client wants more?', freeText: true },
    { kind: 'secret', question: 'Error tracking DSN?', freeText: true, format: 'dsn' },
    { kind: 'harnessLoop', question: 'Keep going?', options: ['keep-going', 'drop-criterion', 'stop'], defaultAnswer: 'keep-going' },
    { kind: 'other', question: 'Name?', options: ['a', 'b'], defaultAnswer: 'a', freeText: true },
  ]);
  const candidates = [
    'approve', 'Approve', ' approve', 'reject', 'yes', 'no', 'skip', 'keep-going', 'stop', 'a', 'b', '',
    'a free answer', 'two\nlines', '  padded  ', 'x'.repeat(501), 'x'.repeat(1001),
    'https://0123456789abcdef0123456789abcdef@o1.ingest.sentry.io/123', 'https://bad@dsn', 'not a dsn',
  ];
  for (const d of shapes) {
    for (const answer of candidates) {
      const phone = answerUnit({ ...d, runId: RUN }, answer, NOW) !== null;
      const parsed = A.parseAnswerRequest({ runId: RUN, id: d.id, answer });
      const hud = !!parsed && answerDecision([d], { id: parsed.id, answer: parsed.answer }, { by: 'mati', now: NOW }).ok;
      assert.equal(hud, phone, `${d.kind} / ${JSON.stringify(answer.slice(0, 40))}`);
    }
  }
});

test('parity: the HUD accepts exactly the feedback the phone accepts (up to the transport cap)', () => {
  // Over-long text is cut, not refused, on both sides.
  for (const text of ['combat is slow', '  padded  ', '', '   ', 'two\nlines', 'x'.repeat(1000), 'x'.repeat(1001), 'x'.repeat(2001), '\u0007bell']) {
    const phone = feedbackUnit(RUN, text, NOW) !== null;
    const parsed = A.parseFeedbackRequest({ runId: RUN, text });
    const hud = !!parsed && createItem({ text: parsed.text, author: 'mati' }, { now: NOW, list: [] }).ok;
    assert.equal(hud, phone, JSON.stringify(text.slice(0, 30)));
  }
});
