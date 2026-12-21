// Luna's Work HUD panel (src/renderer/modules/lunasworkPanel.js), C11: which
// wheel button shows for a run status, and the summary line it reads as.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { wheelControls, summaryKey, canResumeNow } from '../src/renderer/modules/lunasworkPanel.js';

const run = (extra) => ({ runId: 'lwabc1', active: true, ...extra });

test('wheelControls: hand while the run drives, cancel while the pause waits, hand back while handed', () => {
  assert.deepEqual(wheelControls(run({ wheel: 'running' })), {
    hand: { hidden: false, disabled: false },
    back: { hidden: true, label: 'lw.run.back', hint: 'lw.run.back.hint' },
  });
  const requested = wheelControls(run({ wheel: 'requested' }));
  assert.equal(requested.hand.disabled, true);
  assert.equal(requested.back.hidden, false);
  assert.equal(requested.back.label, 'lw.run.cancelHand');
  const handed = wheelControls(run({ wheel: 'handed' }));
  assert.equal(handed.hand.hidden, true);
  assert.equal(handed.back.label, 'lw.run.back');
  // A stopping run cannot be handed over; no run or an ended one shows neither.
  assert.equal(wheelControls(run({ wheel: 'running', stopRequested: true })).hand.disabled, true);
  for (const s of [null, { active: false, runId: null }, run({ active: false, wheel: 'handed' })]) {
    const c = wheelControls(s);
    assert.equal(c.hand.hidden && c.back.hidden, true, JSON.stringify(s));
  }
  // An older main without the field reads as running.
  assert.equal(wheelControls(run({})).hand.hidden, false);
});

test('summaryKey: stopping wins, then the wheel', () => {
  assert.equal(summaryKey(null), 'lw.run.none');
  assert.equal(summaryKey(run({ active: false })), 'lw.run.ended');
  assert.equal(summaryKey(run({ wheel: 'handed', stopRequested: true })), 'lw.run.stopping');
  assert.equal(summaryKey(run({ wheel: 'handed' })), 'lw.run.handed');
  assert.equal(summaryKey(run({ wheel: 'requested' })), 'lw.run.handRequested');
  assert.equal(summaryKey(run({ wheel: 'running' })), 'lw.run.active');
});

test('waitLine: limit wait, error retry with its count, and God Mode busy read differently', async () => {
  const { waitLine } = await import('../src/renderer/modules/lunasworkPanel.js');
  const at = (ms) => `T${ms}`;
  assert.deepEqual(waitLine(run({ waitUntil: 5, waitReason: 'limit' }), at), { key: 'lw.run.waiting', vars: { time: 'T5' } });
  assert.equal(waitLine(run({ waitUntil: 5 }), at).key, 'lw.run.waiting');
  assert.equal(waitLine(run({ waitUntil: 5, waitReason: 'whatever' }), at).key, 'lw.run.waiting');
  assert.deepEqual(waitLine(run({ waitUntil: 5, waitReason: 'error', stepFailures: { count: 2, max: 3 } }), at), {
    key: 'lw.run.retrying',
    vars: { count: 2, max: 3, time: 'T5' },
  });
  assert.equal(waitLine(run({ waitUntil: 5, waitReason: 'error' }), at).key, 'lw.run.retryingPlain');
  assert.equal(waitLine(run({ waitUntil: 5, waitReason: 'godModeBusy' }), at).key, 'lw.run.godModeBusy');
  assert.equal(waitLine(run({}), at), null);
});

// Seen live (run lwmxxg6fmg): Unity's missing scripts paused the playtest, and
// the panel said only "WAIT - resumes at", which read as a usage limit.
test('waitLine: a tool-down pause names the tool and the pause count', async () => {
  const { waitLine } = await import('../src/renderer/modules/lunasworkPanel.js');
  const at = (ms) => `T${ms}`;
  assert.deepEqual(waitLine(run({ waitUntil: 5, waitReason: 'toolDown', toolDown: { count: 5, max: 6, tool: 'unity' } }), at), {
    key: 'lw.run.toolDown',
    vars: { tool: 'unity', count: 5, max: 6, time: 'T5' },
  });
  // An older main without the field still reads as a tool pause, not a limit.
  assert.deepEqual(waitLine(run({ waitUntil: 5, waitReason: 'toolDown' }), at), { key: 'lw.run.toolDownPlain', vars: { time: 'T5' } });
});

test('roleModelChoices and roleModelLabel: live agy variants follow plain agy, saved variant stays offered', async () => {
  const { roleModelChoices, roleModelLabel } = await import('../src/renderer/modules/lunasworkPanel.js');
  const base = ['opus', 'sonnet', 'haiku', 'fable', 'agy', 'auto'];
  const argon = 'agy:gemini-4-argon-medium';
  const flash = 'agy:gemini-3.8-flash-low';
  assert.deepEqual(roleModelChoices(base, [flash, argon, 'agy:--bad', 'opus'], 'opus'), [
    'opus', 'sonnet', 'haiku', 'fable', 'agy', flash, argon, 'auto',
  ]);
  assert.deepEqual(roleModelChoices(base, [], argon), [
    'opus', 'sonnet', 'haiku', 'fable', 'agy', argon, 'auto',
  ]);
  assert.deepEqual(roleModelChoices(base, null, null), base);
  assert.equal(roleModelLabel('opus'), 'Opus');
  assert.equal(roleModelLabel('agy'), 'Antigravity (agy)');
  assert.equal(roleModelLabel(argon), 'Antigravity - gemini-4-argon-medium');
});

test('canResumeNow: only a timed retry wait of a live run that is not stopping', () => {
  const at = Date.now() + 60000;
  for (const reason of ['toolDown', 'error', 'godModeBusy']) {
    assert.equal(canResumeNow(run({ waitUntil: at, waitReason: reason })), true, reason);
  }
  // Decision and usage-limit waits are not skipped, nor an unknown reason.
  for (const reason of ['limit', 'prototype', 'rollbackFailed', 'harnessLoop', null, '<img>']) {
    assert.equal(canResumeNow(run({ waitUntil: at, waitReason: reason })), false, String(reason));
  }
  assert.equal(canResumeNow(run({ waitUntil: null, waitReason: null })), false);
  assert.equal(canResumeNow(run({ waitUntil: at, waitReason: 'toolDown', stopRequested: true })), false);
  assert.equal(canResumeNow(run({ active: false, waitUntil: at, waitReason: 'toolDown' })), false);
  assert.equal(canResumeNow(null), false);
});

test("canResumeNow: the panel's skippable waits are exactly main's", () => {
  const { SKIPPABLE_WAITS } = createRequire(import.meta.url)('../src/lunaswork.js');
  const at = Date.now() + 60000;
  for (const reason of SKIPPABLE_WAITS) assert.equal(canResumeNow(run({ waitUntil: at, waitReason: reason })), true, reason);
  for (const reason of ['limit', 'prototype', 'rollbackFailed', 'harnessLoop']) {
    assert.equal(SKIPPABLE_WAITS.has(reason), false, `main never skips ${reason}`);
  }
});
