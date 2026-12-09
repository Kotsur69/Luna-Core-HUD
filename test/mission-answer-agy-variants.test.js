'use strict';

// Mission Control: an inbox preview answer without any bucket is a failure,
// not an empty inbox; and the Mission Control picker offers agy model
// variants ('agy:<id>') from the live `agy models` list.

const test = require('node:test');
const assert = require('node:assert/strict');

const mail = require('../src/missionmail.js');
const { registerMissionIpc } = require('../src/missioncontrolipc.js');
const { missionModelOf } = require('../src/uiprefs.js');

const CLAUDE_ENV = { WHO: 'claude' };
const AGY_ENV = { WHO: 'agy' };

/** Live agy list stand-in: one variant, gemini-x. */
const fakeAgyModels = () => ({
  choices: () => [
    { id: 'agy', name: 'Antigravity' },
    { id: 'agy:gemini-x', name: 'Antigravity - Neon' },
  ],
  ensure: async () => {},
  isKnownId: (id) => id === 'gemini-x',
});

function harness({ model = 'haiku', answer: firstAnswer = null, agyEnv = AGY_ENV } = {}) {
  const handlers = new Map();
  const calls = [];
  let answer = firstAnswer;
  registerMissionIpc({
    gcal: { status: () => ({ connected: false }) },
    github: { fetch: async () => ({}), urlFor: () => null },
    ipcMain: { handle: (ch, fn) => handlers.set(ch, fn), on: () => {} },
    getModel: () => model,
    getEnv: () => CLAUDE_ENV,
    getAgyEnv: () => agyEnv,
    agyModels: fakeAgyModels(),
    run: async (job) => {
      calls.push(job);
      return { ok: true, answer, costUsd: 0.02 };
    },
  });
  return {
    invoke: (ch, arg) => handlers.get(ch)({}, arg),
    calls,
    setAnswer: (next) => {
      answer = next;
    },
  };
}

// ---- inbox preview: no buckets = no result ----------------------------------

test('parseMailPreview: an answer with no bucket list is null, not an empty inbox', () => {
  assert.equal(mail.parseMailPreview({ error: 'Unknown tool: mcp__claude_ai_Gmail__search_threads' }), null);
  assert.equal(mail.parseMailPreview({ summary: 'done' }), null);
  assert.equal(mail.parseMailPreview(null), null);
  // One real bucket is enough: an empty inbox is a valid answer.
  const empty = mail.parseMailPreview({ summary: 'nothing', trash: [], flag: [], needsCall: [] });
  assert.deepEqual(empty, { summary: 'nothing', trash: [], flag: [], needsCall: [] });
});

test('mail-preview: a tool error answer reports no-connector and keeps no preview', async () => {
  const h = harness({ answer: { error: 'Unknown tool: mcp__claude_ai_Gmail__search_threads' } });
  assert.deepEqual(await h.invoke('mission:mail-preview'), { ok: false, reason: 'no-connector', costUsd: 0.02 });
  // No preview was stored, so nothing can be applied.
  assert.deepEqual(await h.invoke('mission:mail-apply', ['t1']), { ok: false, reason: 'nothing-approved' });
});

test('mail-preview: a failed rescan retires the previous preview', async () => {
  const h = harness({ answer: { trash: [{ threadId: 't1' }], flag: [], needsCall: [] } });
  assert.equal((await h.invoke('mission:mail-preview')).ok, true);
  // The second scan on the same handlers fails.
  h.setAnswer({ error: 'Unknown tool' });
  assert.equal((await h.invoke('mission:mail-preview')).reason, 'no-connector');
  assert.deepEqual(await h.invoke('mission:mail-apply', ['t1']), { ok: false, reason: 'nothing-approved' });
});

test('mail-preview: an answer without buckets or error reports bad-json', async () => {
  const h = harness({ answer: { summary: 'I looked' } });
  assert.deepEqual(await h.invoke('mission:mail-preview'), { ok: false, reason: 'bad-json', costUsd: 0.02 });
});

// ---- agy model variants ------------------------------------------------------

test('mission:config offers the Claude models plus the live agy variants', async () => {
  const cfg = await harness({ model: 'agy:gemini-x' }).invoke('mission:config');
  assert.equal(cfg.model, 'agy:gemini-x');
  assert.deepEqual(cfg.models.map((m) => m.id), ['haiku', 'sonnet', 'opus', 'agy', 'agy:gemini-x']);
  assert.equal(cfg.models[4].name, 'Antigravity - Neon');
});

test('a lean job on an agy variant runs with that model and the agy env', async () => {
  const h = harness({ model: 'agy:gemini-x', answer: { title: 'T', start: '2026-10-10T09:00:00+02:00', end: '2026-10-10T10:00:00+02:00' } });
  await h.invoke('mission:cal-parse', 'lunch at noon');
  assert.equal(h.calls[0].model, 'agy:gemini-x');
  assert.equal(h.calls[0].agyEnv, AGY_ENV);
  assert.equal(h.calls[0].env, CLAUDE_ENV);
});

test('a malformed agy variant falls back to haiku', async () => {
  for (const model of ['agy:', 'agy:--print', 'agy: x']) {
    const cfg = await harness({ model }).invoke('mission:config');
    assert.equal(cfg.model, 'haiku', model);
  }
});

test('missionModelOf: Claude models, agy and well-formed agy variants; junk -> null', () => {
  for (const ok of ['haiku', 'sonnet', 'opus', 'agy', 'agy:gemini-3-neon']) assert.equal(missionModelOf(ok), ok);
  for (const bad of ['gpt', 'agy:', 'agy:--print', 'AGY', null, 5]) assert.equal(missionModelOf(bad), null, String(bad));
});
