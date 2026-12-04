// ============================================================================
// Luna's Work (docs/tbc_docs/LUNAS_WORK_PLAN.md, slice 1): the pure rules in
// lunasworkRules.js - models per role, phases, card order, milestone gate,
// plateau / red / rollback / stop verdicts and stored-run validation.
// ============================================================================

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const rules = require('../src/lunasworkRules.js');

/** One finished iteration as the run history keeps it. */
const rec = (n, score, extra = {}) => ({
  n,
  score,
  cardsClosed: 0,
  selfCheck: 'green',
  coreJourneysOk: true,
  rolledBack: false,
  ...extra,
});

// ---- models per role ----------------------------------------------------------

test('normalizeModels keeps valid choices and fills the rest from the defaults', () => {
  assert.deepEqual(rules.normalizeModels(null), rules.DEFAULT_MODELS);
  assert.deepEqual(rules.normalizeModels({ builder: 'sonnet', playtester: 'gpt-9', critic: 'auto', extra: 'opus' }), {
    ...rules.DEFAULT_MODELS,
    builder: 'sonnet',
    critic: 'auto',
  });
});

test('the default models are Mati\'s standard: director + builders opus, playtester sonnet', () => {
  assert.equal(rules.DEFAULT_MODELS.director, 'opus');
  assert.equal(rules.DEFAULT_MODELS.builder, 'opus');
  assert.equal(rules.DEFAULT_MODELS.playtester, 'sonnet');
});

test('pickModel uses a fixed setting as is', () => {
  const models = rules.normalizeModels({ builder: 'haiku' });
  assert.deepEqual(rules.pickModel('builder', models, { size: 'L' }), { model: 'haiku', reason: 'setting' });
});

test('pickModel auto: builders get opus for large or risky cards, sonnet otherwise', () => {
  const models = rules.normalizeModels({ builder: 'auto' });
  assert.equal(rules.pickModel('builder', models, { size: 'L' }).model, 'opus');
  assert.equal(rules.pickModel('builder', models, { size: 'S', risky: true }).model, 'opus');
  assert.equal(rules.pickModel('builder', models, { size: 'M' }).model, 'sonnet');
  assert.equal(rules.pickModel('builder', models, {}).model, 'sonnet');
});

test('pickModel auto: the SHIP confirmation playtest always gets opus', () => {
  const models = rules.normalizeModels({ playtester: 'auto' });
  assert.equal(rules.pickModel('playtester', models, { shipConfirm: true }).model, 'opus');
  assert.equal(rules.pickModel('playtester', models, {}).model, 'sonnet');
});

test('pickModel auto: director and critic get opus at gates and step-backs', () => {
  const models = rules.normalizeModels({ director: 'auto', critic: 'auto' });
  assert.equal(rules.pickModel('director', models, { gate: true }).model, 'opus');
  assert.equal(rules.pickModel('critic', models, { stepBack: true }).model, 'opus');
  assert.equal(rules.pickModel('critic', models, {}).model, 'sonnet');
  assert.ok(rules.pickModel('critic', models, {}).reason.length > 0, 'auto choices carry a reason for the report');
});

test('pickModel returns null for an unknown role', () => {
  assert.equal(rules.pickModel('janitor', rules.DEFAULT_MODELS, {}), null);
});

// ---- Antigravity (agy) as a role choice ----------------------------------------------

test('MODEL_CHOICES offers agy (the shared AGY_MODEL constant) and agy:<id> variants for every role', () => {
  const { AGY_MODEL } = require('../src/claudeModels');
  assert.equal(AGY_MODEL, 'agy');
  assert.ok(rules.MODEL_CHOICES.includes(AGY_MODEL));
  assert.equal(rules.ROLES.length, 6);
  for (const choice of ['agy', 'agy:gemini-4-argon-medium', 'agy:claude-opus-5-5-thinking']) {
    assert.equal(rules.isModelChoice(choice), true, choice);
    const all = Object.fromEntries(rules.ROLES.map((r) => [r, choice]));
    assert.deepEqual(rules.normalizeModels(all), all);
    for (const role of rules.ROLES) assert.deepEqual(rules.pickModel(role, all, { gate: true, size: 'L' }), { model: choice, reason: 'setting' }, `${role} ${choice}`);
  }
});

test('agy next to Claude choices: each role keeps its own pick', () => {
  const models = rules.normalizeModels({ director: 'agy', builder: 'sonnet', critic: 'agy', reviewer: 'auto' });
  assert.deepEqual(models, { ...rules.DEFAULT_MODELS, director: 'agy', builder: 'sonnet', critic: 'agy', reviewer: 'auto' });
  assert.equal(rules.pickModel('builder', models, {}).model, 'sonnet');
  assert.equal(rules.pickModel('playtester', models, {}).model, rules.DEFAULT_MODELS.playtester);
});

test('look-alike agy values and malformed agy:<id> variants are rejected and fall back to the defaults', () => {
  const bad = ['AGY', 'Agy', 'agy.exe', ' agy', 'antigravity', 'gemini', 'agy;rm', 'agy:', 'agy:--print', 'agy:a b', `agy:${'a'.repeat(81)}`, 'AGY:x', ['agy'], { agy: true }, 1];
  for (const value of bad) {
    assert.equal(rules.isModelChoice(value), false, String(value));
    const models = Object.fromEntries(rules.ROLES.map((r) => [r, value]));
    assert.deepEqual(rules.normalizeModels(models), rules.DEFAULT_MODELS, String(value));
  }
});

test('auto never picks agy: it stays a manual choice', () => {
  const auto = Object.fromEntries(rules.ROLES.map((r) => [r, 'auto']));
  const ctxs = [{}, { size: 'L', risky: true }, { shipConfirm: true }, { gate: true }, { stepBack: true }];
  for (const role of rules.ROLES) {
    for (const ctx of ctxs) assert.notEqual(rules.pickModel(role, auto, ctx).model, 'agy', `${role} ${JSON.stringify(ctx)}`);
  }
});

// ---- phases ---------------------------------------------------------------------

test('nextPhase walks one iteration and wraps back to directing', () => {
  assert.equal(rules.nextPhase('directing'), 'building');
  assert.equal(rules.nextPhase('building'), 'launching');
  assert.equal(rules.nextPhase('launching'), 'playtesting');
  assert.equal(rules.nextPhase('playtesting'), 'critiquing');
  assert.equal(rules.nextPhase('critiquing'), 'directing');
  assert.equal(rules.nextPhase('nonsense'), null);
});

test('isStepBack is every 5th iteration, never the first', () => {
  assert.equal(rules.isStepBack(0), false);
  assert.equal(rules.isStepBack(4), false);
  assert.equal(rules.isStepBack(5), true);
  assert.equal(rules.isStepBack(10), true);
});

// ---- cards ------------------------------------------------------------------------

test('orderCards: steer first, then bugs by severity, ideas only after the gate', () => {
  const cards = [
    { id: 1, kind: 'idea', severity: 'high' },
    { id: 2, kind: 'feel', severity: 'low' },
    { id: 3, kind: 'bug', severity: 'medium' },
    { id: 4, kind: 'missing', severity: 'high' },
    { id: 5, kind: 'bug', severity: 'blocker' },
    { id: 6, kind: 'feel', severity: 'low', steer: true },
  ];
  assert.deepEqual(rules.orderCards(cards, { gatePassed: false }).map((c) => c.id), [6, 5, 3, 4, 2]);
  assert.deepEqual(rules.orderCards(cards, { gatePassed: true }).map((c) => c.id), [6, 5, 3, 4, 2, 1]);
});

test('orderCards keeps input order for equal cards, caps the count and does not mutate', () => {
  const cards = [
    { id: 'a', kind: 'bug', severity: 'high' },
    { id: 'b', kind: 'bug', severity: 'high' },
    { id: 'c', kind: 'bug', severity: 'high' },
  ];
  const copy = JSON.parse(JSON.stringify(cards));
  assert.deepEqual(rules.orderCards(cards, { limit: 2 }).map((c) => c.id), ['a', 'b']);
  assert.deepEqual(cards, copy);
});

test('orderCards treats unknown kinds and severities as the lowest rank', () => {
  const cards = [{ id: 'x', kind: '???' }, { id: 'y', kind: 'bug', severity: 'low' }];
  assert.deepEqual(rules.orderCards(cards).map((c) => c.id), ['y', 'x']);
});

test('orderCards never cuts a steer card, even past the limit', () => {
  const steer = Array.from({ length: 8 }, (_, i) => ({ id: `s${i}`, kind: 'feel', steer: true }));
  const out = rules.orderCards([{ id: 'b', kind: 'bug', severity: 'blocker' }, ...steer]);
  assert.deepEqual(out.map((c) => c.id), steer.map((c) => c.id), 'all 8 steer cards, no room for the rest');
  const two = rules.orderCards([...steer.slice(0, 2), { id: 'b', kind: 'bug' }, { id: 'c', kind: 'bug' }], { limit: 3 });
  assert.deepEqual(two.map((c) => c.id), ['s0', 's1', 'b'], 'the rest fills the remaining room');
});

test('orderCards: a steered idea passes the gate, stuck cards are left out, case does not matter', () => {
  const cards = [
    { id: 'i', kind: 'idea', steer: true },
    { id: 's', kind: 'bug', severity: 'blocker', failCount: 2 },
    { id: 'B', kind: 'Bug', severity: 'HIGH' },
    { id: 'f', kind: 'feel', severity: 'low' },
  ];
  assert.deepEqual(rules.orderCards(cards, { gatePassed: false }).map((c) => c.id), ['i', 'B', 'f']);
});

test('pickModel auto: card size is not case-sensitive; the researcher role defaults to sonnet', () => {
  const models = rules.normalizeModels({ builder: 'auto' });
  assert.equal(rules.pickModel('builder', models, { size: 'l' }).model, 'opus');
  assert.equal(rules.DEFAULT_MODELS.researcher, 'sonnet');
});

test('isStuck after two failed iterations', () => {
  assert.equal(rules.isStuck({ failCount: 1 }), false);
  assert.equal(rules.isStuck({ failCount: 2 }), true);
  assert.equal(rules.isStuck({}), false);
});

test('gatePassed needs at least one criterion and every criterion passed', () => {
  assert.equal(rules.gatePassed(null), false);
  assert.equal(rules.gatePassed({ criteria: [] }), false);
  assert.equal(rules.gatePassed({ criteria: [{ id: 'a', passed: true }, { id: 'b', passed: false }] }), false);
  assert.equal(rules.gatePassed({ criteria: [{ id: 'a', passed: true }, { id: 'b', passed: true }] }), true);
});

// ---- plateau, red, rollback ----------------------------------------------------------

test('isPlateau: three iterations with no score gain and no card closed', () => {
  assert.equal(rules.isPlateau([rec(1, 40), rec(2, 40), rec(3, 40)]), false, 'needs an earlier best to compare with');
  assert.equal(rules.isPlateau([rec(1, 40), rec(2, 40), rec(3, 38), rec(4, 40)]), true);
  assert.equal(rules.isPlateau([rec(1, 40), rec(2, 41), rec(3, 40), rec(4, 40)]), false, 'a gain inside the window');
  assert.equal(
    rules.isPlateau([rec(1, 40), rec(2, 40), rec(3, 40, { cardsClosed: 1 }), rec(4, 40)]),
    false,
    'a closed card is progress',
  );
});

test('isRedStreak: self-check red two iterations in a row', () => {
  assert.equal(rules.isRedStreak([rec(1, 50, { selfCheck: 'red' })]), false);
  assert.equal(rules.isRedStreak([rec(1, 50, { selfCheck: 'red' }), rec(2, 50, { selfCheck: 'red' })]), true);
  assert.equal(
    rules.isRedStreak([rec(1, 50, { selfCheck: 'red' }), rec(2, 50), rec(3, 50, { selfCheck: 'red' })]),
    false,
  );
});

test('rollbackDecision: a broken core journey rolls back to the last good iteration', () => {
  const d = rules.rollbackDecision([rec(1, 50), rec(2, 60), rec(3, 62, { coreJourneysOk: false })]);
  assert.equal(d.rollback, true);
  assert.equal(d.toIteration, 2);
  assert.equal(d.reason, 'coreJourneyBroken');
});

test('rollbackDecision: a score drop beyond the margin rolls back, a small dip does not', () => {
  const big = rules.rollbackDecision([rec(1, 60), rec(2, 60 - rules.ROLLBACK_MARGIN - 1)]);
  assert.deepEqual(big, { rollback: true, toIteration: 1, reason: 'scoreDrop' });
  const small = rules.rollbackDecision([rec(1, 60), rec(2, 60 - rules.ROLLBACK_MARGIN)]);
  assert.equal(small.rollback, false);
});

test('rollbackDecision skips rolled-back and red iterations when finding the last good one', () => {
  const d = rules.rollbackDecision([
    rec(1, 50),
    rec(2, 70, { rolledBack: true }),
    rec(3, 70, { selfCheck: 'red' }),
    rec(4, 20),
  ]);
  assert.deepEqual(d, { rollback: true, toIteration: 1, reason: 'scoreDrop' });
});

test('rollbackDecision never rolls back an iteration that is already rolled back', () => {
  assert.equal(rules.rollbackDecision([rec(1, 80), rec(2, 40, { rolledBack: true })]).rollback, false);
});

test('a new, harder milestone starting lower is not a score drop or a plateau', () => {
  const advance = [rec(4, 90, { milestone: 'skeleton' }), rec(5, 60, { milestone: 'core flows' })];
  assert.equal(rules.rollbackDecision(advance).rollback, false);
  const drop = [...advance, rec(6, 45, { milestone: 'core flows' })];
  assert.deepEqual(rules.rollbackDecision(drop), { rollback: true, toIteration: 5, reason: 'scoreDrop' });
  const crossing = [
    rec(1, 90, { milestone: 'skeleton' }),
    rec(2, 50, { milestone: 'core flows' }),
    rec(3, 50, { milestone: 'core flows' }),
    rec(4, 50, { milestone: 'core flows' }),
  ];
  assert.equal(rules.isPlateau(crossing), false, 'the earlier milestone is not the baseline');
});

test('history rules skip malformed entries instead of throwing', () => {
  const bad = [null, 7, { score: 'x' }, rec(1, 50, { selfCheck: 'red' }), undefined, rec(2, 50, { selfCheck: 'red' })];
  assert.equal(rules.isRedStreak(bad), true);
  assert.doesNotThrow(() => rules.isPlateau(bad));
  assert.doesNotThrow(() => rules.rollbackDecision([null]));
  assert.equal(rules.rollbackDecision([null]).rollback, false);
  assert.equal(rules.isPlateau([rec(1, 40), { n: 2, score: undefined }, rec(3, 40), rec(4, 40), rec(5, 40)]), true);
});

test('isPlateau needs exactly one record before the window; a closed card or rollback inside does not hide it', () => {
  assert.equal(rules.isPlateau([rec(1, 40), rec(2, 40), rec(3, 40), rec(4, 40)]), true);
  assert.equal(rules.isPlateau([rec(1, 40), rec(2, 40, { rolledBack: true }), rec(3, 40), rec(4, 40)]), true);
});

test('rollbackDecision: nothing to do for a red latest iteration or with no good one', () => {
  assert.equal(rules.rollbackDecision([rec(1, 60), rec(2, 10, { selfCheck: 'red' })]).rollback, false, 'red never reached main');
  assert.equal(rules.rollbackDecision([rec(1, 10, { coreJourneysOk: false })]).rollback, false);
  assert.equal(rules.rollbackDecision([]).rollback, false);
});

// ---- inconclusive playtests: the environment failed --------------------------------------

const MISSING = "The referenced script on this Behaviour (Game Object 'Player') is missing!";
const envFailure = (reason, errors = []) => ({ ok: false, error: 'start failed', environment: { reason, message: `${reason} - not a playtest result`, errors } });
/** An inconclusive record as the controller writes it: no score. */
const unscored = (n, reason = 'compile-failed', extra = {}) =>
  rec(n, null, { inconclusive: { reason, detail: 'the environment failed', errors: [] }, ...extra });

test('playtestEnvironment: compile failed, still compiling, editor busy, a failed start and missing scripts are inconclusive', () => {
  const R = rules.ENVIRONMENT_REASONS;
  const compile = rules.playtestEnvironment({ launch: envFailure('compile-failed', ['Assets/A.cs(1,1): error CS1002: ; expected']) });
  assert.deepEqual(compile, { reason: R.compileFailed, detail: 'compile-failed - not a playtest result', errors: ['Assets/A.cs(1,1): error CS1002: ; expected'] });
  assert.equal(rules.playtestEnvironment({ launch: envFailure('still-compiling') }).reason, R.stillCompiling);
  assert.equal(rules.playtestEnvironment({ launch: envFailure('editor-busy') }).reason, R.editorBusy);
  // Any other start failure: the adapter could not start.
  assert.deepEqual(rules.playtestEnvironment({ launch: { ok: false, error: 'app did not answer' } }), { reason: R.adapterStart, detail: 'app did not answer', errors: [] });
  assert.equal(rules.playtestEnvironment({ launch: envFailure('made-up') }).reason, R.adapterStart, 'an unknown reason is still a failed start');
  const scripts = rules.playtestEnvironment({ launch: { ok: true }, startConsole: [{ level: 'warn', message: MISSING }] });
  assert.equal(scripts.reason, R.missingScripts);
  assert.deepEqual(scripts.errors, [MISSING]);
  assert.match(scripts.detail, /before the playtest's own actions/);
});

test('playtestEnvironment: a healthy start is conclusive, game errors included', () => {
  assert.equal(rules.playtestEnvironment({ launch: { ok: true }, startConsole: [{ level: 'error', message: 'NullReferenceException in Enemy.Update' }] }), null);
  assert.equal(rules.playtestEnvironment({}), null);
  assert.equal(rules.playtestEnvironment(), null);
});

test('untouchedPlaytest: a pass with no journey and no screenshot never played the app (inconclusive, not 0)', () => {
  const R = rules.ENVIRONMENT_REASONS;
  // Run lwmx9g2oaj: an agy Playtester without the game tools answered ok with nothing played.
  const empty = { journeys: [], screens: [], scores: [], checks: [{ card: 1, result: 'notRun', reason: 'tools not attached' }] };
  const env = rules.untouchedPlaytest(empty);
  assert.equal(env.reason, R.noPlay);
  assert.match(env.detail, /no journey and no screenshot/);
  assert.ok(rules.isInconclusive({ inconclusive: env }), 'a history record carrying it is inconclusive');
});

test('untouchedPlaytest: any journey or any screenshot is a real pass', () => {
  assert.equal(rules.untouchedPlaytest({ journeys: [{ name: 'Start' }], screens: [] }), null);
  assert.equal(rules.untouchedPlaytest({ journeys: [], screens: [{ file: 'a.png' }] }), null);
  // Findings, scores, variant shots or an answered check are play too.
  const none = { journeys: [], screens: [] };
  assert.equal(rules.untouchedPlaytest({ ...none, findings: [{ title: 'Jump feels floaty' }] }), null);
  assert.equal(rules.untouchedPlaytest({ ...none, scores: [{ criterion: 'loads', score: 5 }] }), null);
  assert.equal(rules.untouchedPlaytest({ ...none, variantShots: [{ file: 'v.png' }] }), null);
  assert.equal(rules.untouchedPlaytest({ ...none, checks: [{ card: 1, result: 'fail', reason: 'no hit flash' }] }), null);
  assert.ok(rules.untouchedPlaytest({ ...none, checks: [{ card: 1, result: 'notRun', reason: 'no tools' }] }), 'only notRun answers: nothing played');
  // No report at all is the failed-playtest path's, not this rule's.
  assert.equal(rules.untouchedPlaytest(null), null);
  assert.equal(rules.untouchedPlaytest({ errors: [{ code: 'badReport' }] }), null);
});

test('missingScriptWarnings: Unity\'s missing-script messages only, from entries or strings, capped', () => {
  const list = [
    MISSING,
    { level: 'warn', message: 'The referenced script (Unknown) on this Behaviour is missing!' },
    { message: 'The associated script can not be loaded. Please fix any compile errors and assign a valid script.' },
    'Missing (Mono Script)',
    'Shader warning in Sprites/Default',
    { level: 'warn' },
    null,
  ];
  assert.equal(rules.missingScriptWarnings(list).length, 4);
  assert.deepEqual(rules.missingScriptWarnings(Array(20).fill(MISSING)).length, 5, 'a few are enough for the report');
  assert.deepEqual(rules.missingScriptWarnings('junk'), []);
});

test('rollbackDecision: an environment failure never rolls back, a healthy drop still does', () => {
  // Run lwmwwnl7xf: 32 -> an environment 0 rolled back real work. Inconclusive: no rollback.
  assert.deepEqual(rules.rollbackDecision([rec(1, 32), unscored(2)]), { rollback: false });
  // A 0 that slipped in with the marker is still inconclusive.
  assert.equal(rules.rollbackDecision([rec(1, 32), rec(2, 0, { inconclusive: { reason: 'editor-busy' } })]).rollback, false);
  // Even after a failed rollback that the iteration before would trigger again.
  assert.equal(rules.rollbackDecision([rec(1, 60), rec(2, 10), unscored(3)]).rollback, false);
  // Never a rollback baseline: the drop is measured against the last scored good iteration.
  assert.deepEqual(rules.rollbackDecision([rec(1, 60), unscored(2), rec(3, 30)]), { rollback: true, toIteration: 1, reason: 'scoreDrop' });
  assert.deepEqual(rules.rollbackDecision([rec(1, 60), unscored(2, 'missing-scripts'), rec(3, 55)]), { rollback: false });
  // A broken journey rolls back to a scored iteration, never to an inconclusive one.
  assert.deepEqual(rules.rollbackDecision([rec(1, 40), unscored(2), rec(3, 40, { coreJourneysOk: false })]), { rollback: true, toIteration: 1, reason: 'coreJourneyBroken' });
  // The healthy case is unchanged.
  assert.deepEqual(rules.rollbackDecision([rec(1, 32), rec(2, 0)]), { rollback: true, toIteration: 1, reason: 'scoreDrop' });
});

test('isPlateau: an inconclusive iteration is no progress, never the best score, and ends a run whose environment stays broken', () => {
  assert.equal(rules.isPlateau([rec(1, 40), unscored(2), unscored(3), unscored(4)]), true);
  assert.equal(rules.isPlateau([rec(1, 40), unscored(2), unscored(3), rec(4, 50)]), false, 'a real gain still counts');
  assert.equal(rules.isPlateau([unscored(1), unscored(2), unscored(3)]), false, 'too short');
  assert.equal(rules.isPlateau([unscored(1), rec(2, 10), rec(3, 10), rec(4, 10)]), false, 'nothing scored before the window');
  assert.equal(rules.isPlateau([rec(1, 40), unscored(2), unscored(3, 'compile-failed', { cardsClosed: 1 }), unscored(4)]), false);
});

test('a stored inconclusive record keeps no score (never a 0); a bad marker is dropped like any unscored record', () => {
  const base = { id: 'lw1', repoPath: require('path').resolve('/repo') };
  const stored = rules.normalizeStoredRun({
    ...base,
    history: [
      rec(1, 32),
      unscored(2, 'missing-scripts', { inconclusive: { reason: 'missing-scripts', detail: 'x\n'.repeat(400), errors: [MISSING, 7] } }),
      rec(3, null, { inconclusive: { reason: 'not-a-reason' } }),
      rec(4, 25, { inconclusive: { reason: 'editor-busy', detail: 'busy' } }),
    ],
  });
  assert.deepEqual(stored.history.map((r) => [r.n, r.score]), [[1, 32], [2, null], [4, null]]);
  assert.equal(stored.history[1].inconclusive.reason, 'missing-scripts');
  assert.ok(stored.history[1].inconclusive.detail.length <= 300);
  assert.deepEqual(stored.history[1].inconclusive.errors, [MISSING]);
  assert.equal(stored.history[0].inconclusive, undefined);
  assert.equal(rules.cleanInconclusive({ reason: 'compile-failed', detail: 5 }).detail, '');
  assert.equal(rules.cleanInconclusive(null), null);
});

// ---- stop verdict ------------------------------------------------------------------------

test('stopVerdict: SHIP needs the critic AND the second playtester', () => {
  const history = [rec(1, 90)];
  assert.equal(rules.stopVerdict({ history, critic: { verdict: 'ship' }, shipConfirmed: false }).type, 'continue');
  assert.equal(rules.stopVerdict({ history, critic: { verdict: 'ship' }, shipConfirmed: true }).type, 'ship');
});

test('stopVerdict precedence: stop, then ship, then red, then plateau', () => {
  const plateau = [rec(1, 40), rec(2, 40), rec(3, 40), rec(4, 40)];
  const red = [rec(1, 40, { selfCheck: 'red' }), rec(2, 40, { selfCheck: 'red' })];
  assert.equal(rules.stopVerdict({ history: red, stopRequested: true }).type, 'stop');
  assert.equal(rules.stopVerdict({ history: red, critic: { verdict: 'ship' }, shipConfirmed: true }).type, 'ship');
  assert.equal(rules.stopVerdict({ history: [...plateau, ...red] }).type, 'red');
  assert.equal(rules.stopVerdict({ history: plateau }).type, 'plateau');
  assert.equal(rules.stopVerdict({ history: [] }).type, 'continue');
});

// ---- stored run ----------------------------------------------------------------------------

test('normalizeStoredRun rejects garbage and relative repo paths', () => {
  assert.equal(rules.normalizeStoredRun(null), null);
  assert.equal(rules.normalizeStoredRun({ id: 'r1', repoPath: 'relative/path' }), null);
  assert.equal(rules.normalizeStoredRun({ repoPath: process.cwd() }), null);
});

test('normalizeStoredRun keeps a valid run and cleans its fields', () => {
  const run = rules.normalizeStoredRun({
    id: 'r1',
    repoPath: process.cwd(),
    phase: 'playtesting',
    iteration: 3,
    milestone: 'core flows',
    models: { builder: 'sonnet', playtester: 'nope' },
    history: [rec(1, 150), { n: 'x' }, rec(2, -5, { selfCheck: 'red' })],
    startedAt: 1792666734152,
    handover: true,
  });
  assert.equal(run.id, 'r1');
  assert.equal(run.phase, 'playtesting');
  assert.equal(run.iteration, 3);
  assert.equal(run.models.builder, 'sonnet');
  assert.equal(run.models.playtester, rules.DEFAULT_MODELS.playtester);
  assert.equal(run.history.length, 2, 'records without a number are dropped');
  assert.equal(run.history[0].score, 100, 'scores are clamped to 0-100');
  assert.equal(run.history[1].score, 0);
  assert.equal(run.handover, true);
});

test('normalizeStoredRun drops corrupt records instead of inventing a red streak', () => {
  const run = rules.normalizeStoredRun({
    id: 'r1',
    repoPath: process.cwd(),
    history: [{ n: 1 }, { n: 2 }, rec(3, 50, { selfCheck: 'purple' }), rec(4, '80'), null, 7],
  });
  assert.deepEqual(run.history, []);
  assert.equal(rules.stopVerdict({ history: run.history }).type, 'continue');
});

test('normalizeStoredRun sorts history, keeps the last duplicate, and never lets iteration lag', () => {
  const run = rules.normalizeStoredRun({
    id: 'r1',
    repoPath: process.cwd(),
    iteration: 1,
    history: [rec(3, 30), rec(1, 10), rec(3, 33)],
  });
  assert.deepEqual(run.history.map((r) => [r.n, r.score]), [[1, 10], [3, 33]]);
  assert.equal(run.iteration, 3, 'iteration tags must not collide with history');
});

test('normalizeStoredRun rejects ids that are unsafe in git tag names', () => {
  for (const id of ['a b', '../x', 'a..b', 'x:y', 'x^1', '~x', '.x','x'.repeat(65), '']) {
    assert.equal(rules.normalizeStoredRun({ id, repoPath: process.cwd() }), null, id);
  }
  assert.ok(rules.normalizeStoredRun({ id: 'amsteel-2026.10_22', repoPath: process.cwd() }));
});

test('normalizeStoredRun: an unknown phase restarts the iteration at directing', () => {
  const run = rules.normalizeStoredRun({ id: 'r1', repoPath: process.cwd(), phase: 'dancing' });
  assert.equal(run.phase, 'directing');
  assert.equal(run.iteration, 0);
  assert.deepEqual(run.history, []);
});

// ---- card rules (LW 1.8: B1, #3, B4, B5, B9) --------------------------------------

test('appChecks keeps the checks the app can show, not the code-only ones', () => {
  const card = { acceptance: ['The quote shows the total', 'A test reproduces the bug', '', 'A regression test covers it', 'Saving keeps the date'] };
  assert.deepEqual(rules.appChecks(card), ['The quote shows the total', 'Saving keeps the date']);
  assert.deepEqual(rules.appChecks(null), []);
});

test('builtVerdict: every app check confirmed closes a built card (B1)', () => {
  const card = { acceptance: ['Total shows', 'Date saves'] };
  const v = rules.builtVerdict(card, [{ check: 0, passed: true }, { check: 1, passed: true }]);
  assert.equal(v.outcome, 'done');
  assert.deepEqual(v.missing, []);
});

test('builtVerdict: a failed check reopens the card with its text (B1)', () => {
  const card = { acceptance: ['Total shows', 'Date saves'] };
  const v = rules.builtVerdict(card, [{ check: 0, passed: true }, { check: 1, passed: false, evidence: { shot: 'a.png' } }]);
  assert.equal(v.outcome, 'reopen');
  assert.equal(v.failed.length, 1);
  assert.equal(v.failed[0].text, 'Date saves');
  assert.deepEqual(v.failed[0].evidence, { shot: 'a.png' });
});

test('builtVerdict: an unchecked check leaves the card built; bad results are ignored', () => {
  const card = { acceptance: ['Total shows', 'Date saves'] };
  const v = rules.builtVerdict(card, [{ check: 0, passed: true }, { check: 7, passed: false }, null, { check: 'x' }]);
  assert.equal(v.outcome, 'built');
  assert.deepEqual(v.missing, [1]);
  assert.equal(rules.builtVerdict({ acceptance: ['A test reproduces the bug'] }, []).outcome, 'done');
});

test('isTestFile recognises the common test paths', () => {
  for (const f of ['test/a.test.js', 'src/__tests__/x.js', 'app/foo.spec.ts', 'tests/test_api.py', 'pkg/x_test.go', 'e2e\\checkout.js']) {
    assert.equal(rules.isTestFile(f), true, f);
  }
  for (const f of ['src/main.js', 'docs/testing.md', 'src/contest.js', null]) {
    assert.equal(rules.isTestFile(f), false, String(f));
  }
});

test('bugTestVerdict: a bug card needs a changed test file (#3)', () => {
  const bug = { tags: ['kind:bug'] };
  assert.deepEqual(rules.bugTestVerdict(bug, ['src/a.js', 'test/a.test.js']), { ok: true });
  const missing = rules.bugTestVerdict(bug, ['src/a.js']);
  assert.equal(missing.ok, false);
  assert.match(missing.note, /test file/);
  const unknown = rules.bugTestVerdict({ kind: 'bug' }, null);
  assert.equal(unknown.ok, false);
  assert.match(unknown.note, /not known/);
});

test('bugTestVerdict: other kinds never need a test', () => {
  assert.deepEqual(rules.bugTestVerdict({ kind: 'missing' }, []), { ok: true });
  assert.deepEqual(rules.bugTestVerdict({ tags: ['kind:feel'] }, null), { ok: true });
  assert.deepEqual(rules.bugTestVerdict(null, null), { ok: true });
});

test('nextFailCounts counts failures and forgets closed cards, without mutating (B4)', () => {
  const counts = Object.freeze({ 1: 1, 2: 1, 3: 0, 4: 'x' });
  const next = rules.nextFailCounts(counts, { failed: [1, 1, 5], closed: [2] });
  assert.deepEqual(next, { 1: 2, 5: 1 });
  assert.deepEqual(rules.nextFailCounts(null), {});
});

test('stuckOf and stuckOutcome: two failures make a card stuck; split or ask (B4)', () => {
  const counts = rules.nextFailCounts(rules.nextFailCounts({}, { failed: [10, 20] }), { failed: [10] });
  assert.equal(rules.STUCK_AFTER, 2);
  assert.deepEqual(rules.stuckOf([10, 20, 30], counts), [10]);
  assert.deepEqual(rules.stuckOutcome([10, 11], [11, 99]), { split: [11], ask: [10] });
  assert.deepEqual(rules.stuckOutcome([10], null), { split: [], ask: [10] });
});

test('scopeCheck: a card inside DESIGN.md / ROADMAP.md is in scope (B5)', () => {
  const pack = '# Design\nA quote calculator: the user enters materials and labour, the quote shows a total and a PDF export.';
  assert.equal(rules.scopeCheck({ text: 'Quote total rounds labour', kind: 'missing' }, pack).inScope, true);
  const out = rules.scopeCheck({ text: 'Multiplayer leaderboard with chat', kind: 'idea' }, pack);
  assert.equal(out.inScope, false);
  assert.equal(out.reason, 'outsidePack');
  assert.ok(out.missing.includes('leaderboard'));
});

test('scopeCheck: steer and bug cards, an empty pack and a term-less title are never out of scope', () => {
  const pack = 'A quote calculator.';
  assert.equal(rules.scopeCheck({ text: 'Multiplayer leaderboard', steer: true }, pack).reason, 'steer');
  assert.equal(rules.scopeCheck({ text: 'Multiplayer leaderboard', tags: ['steer'] }, pack).reason, 'steer');
  assert.equal(rules.scopeCheck({ text: 'Multiplayer leaderboard', tags: ['kind:bug'] }, pack).reason, 'bug');
  assert.equal(rules.scopeCheck({ text: 'Multiplayer leaderboard' }, '').reason, 'noPack');
  assert.equal(rules.scopeCheck({ text: 'Fix the page' }, pack).reason, 'noTerms');
  assert.equal(rules.scopeCheck(null, pack).inScope, false);
});

test('flakyTests: failed then passed on the same rev is flaky; across revs it is not (B9)', () => {
  const obs = [
    { name: 'checkout', passed: false, rev: 'iter-3' },
    { name: 'checkout', passed: true, rev: 'iter-3' },
    { name: 'login', passed: false, rev: 'iter-2' },
    { name: 'login', passed: true, rev: 'iter-3' },
    { name: 'search', passed: false, rev: 'iter-3' },
    { name: 'search', passed: false, rev: 'iter-3' },
    { name: '', passed: true, rev: 'iter-3' },
    null,
  ];
  assert.deepEqual(rules.flakyTests(obs), ['checkout']);
  assert.deepEqual(rules.flakyTests(null), []);
});

test('withoutQuarantined drops quarantined journeys, so they cannot trigger a rollback (B9)', () => {
  const journeys = [{ name: 'checkout', passed: false }, { name: 'login', passed: true }];
  const kept = rules.withoutQuarantined(journeys, [{ name: 'checkout', n: 3 }]);
  assert.deepEqual(kept, [{ name: 'login', passed: true }]);
  assert.deepEqual(rules.withoutQuarantined(journeys, ['login']).map((j) => j.name), ['checkout']);
  // With the flaky journey left out the record is good again: no rollback.
  const history = [rec(1, 70), rec(2, 72, { coreJourneysOk: kept.every((j) => j.passed) })];
  assert.equal(rules.rollbackDecision(history).rollback, false);
});

// ---- playtest personas (LW 2.14) and browser/device matrix (LW 2.24) -----------------

test('personasFor: core journeys every iteration plus one persona, round-robin', () => {
  const ids = (n) => rules.personasFor(n, false).map((p) => p.id);
  const count = rules.PERSONAS.length;
  assert.equal(count, 5);
  for (let n = 0; n < count * 2; n += 1) {
    const list = ids(n);
    assert.equal(list.length, 2);
    assert.equal(list[0], 'core');
    assert.equal(list[1], rules.PERSONAS[n % count].id);
  }
  // One full lap visits every persona exactly once.
  const lap = new Set(Array.from({ length: count }, (_, n) => ids(n)[1]));
  assert.equal(lap.size, count);
  for (const p of rules.PERSONAS) assert.ok(p.prompt.length > 20, p.id);
});

test('personasFor: a milestone gate runs every persona; bad iterations count as 0', () => {
  assert.deepEqual(
    rules.personasFor(7, true).map((p) => p.id),
    ['core', 'firstTime', 'power', 'phone', 'a11y', 'breakIt'],
  );
  assert.deepEqual(rules.personasFor(-3, false), rules.personasFor(0, false));
  assert.deepEqual(rules.personasFor('x', 'yes'), rules.personasFor(0, false));
});

test('matrixFor: chromium desktop baseline always, plus one rotated combo', () => {
  const key = (c) => `${c.engine}@${c.width}`;
  const seen = new Set();
  for (let n = 0; n < 16; n += 1) {
    const list = rules.matrixFor(n, false);
    assert.equal(list.length, 2);
    assert.deepEqual(list[0], rules.BASELINE_COMBO);
    assert.equal(key(list[0]), 'chromium@1440');
    assert.notEqual(key(list[1]), 'chromium@1440');
    seen.add(key(list[1]));
  }
  // Eight laps cover every non-baseline combo.
  assert.equal(seen.size, 8);
  assert.notDeepEqual(rules.matrixFor(1, false)[1], rules.matrixFor(2, false)[1]);
});

test('matrixFor: a milestone gate runs every engine x width, baseline first', () => {
  const list = rules.matrixFor(3, true);
  assert.equal(list.length, 9);
  assert.deepEqual(list[0], rules.BASELINE_COMBO);
  for (const engine of ['chromium', 'firefox', 'webkit']) {
    for (const width of [390, 820, 1440]) {
      assert.ok(list.some((c) => c.engine === engine && c.width === width), `${engine} ${width}`);
    }
  }
  assert.ok(list.every((c) => Number.isInteger(c.height) && c.height > 0));
});

// ---- time to SHIP (LW 2.22b) ----

test('timeToShip: null with fewer than 2 iterations of data', () => {
  assert.equal(rules.timeToShip({ closedPerIteration: [], openCards: 5 }), null);
  assert.equal(rules.timeToShip({ closedPerIteration: [4], openCards: 5, iterationMinutes: [30] }), null);
  assert.equal(rules.timeToShip(), null);
  assert.equal(rules.timeToShip({ closedPerIteration: 'nope' }), null);
});

test('timeToShip: null when the window closed nothing', () => {
  assert.equal(rules.timeToShip({ closedPerIteration: [5, 0, 0, 0], openCards: 3 }), null);
});

test('timeToShip: moving average of the last 3 iterations against cards + roadmap left', () => {
  // Window [2, 4, 3] -> 3 per iteration; the old 10 is out of the window.
  const est = rules.timeToShip({
    closedPerIteration: [10, 2, 4, 3],
    openCards: 7,
    roadmapLeft: 2,
    iterationMinutes: [99, 40, 60, 50],
  });
  // 9 left / 3 = 3 iterations; 50 min per iteration on average -> 2.5 h.
  assert.equal(est.iterations, 3);
  assert.equal(est.hours, 2.5);
  // Best iteration closes 4 -> ceil(9/4)=3 iterations; worst closes 2 -> 5 iterations.
  assert.equal(est.low, 2.5);
  assert.equal(est.high, 4.2);
  assert.ok(est.low <= est.hours && est.hours <= est.high);
});

test('timeToShip: rounds iterations up and treats bad counts as zero', () => {
  const est = rules.timeToShip({ closedPerIteration: [2, 2], openCards: 5, roadmapLeft: -3, iterationMinutes: [60, 60] });
  assert.equal(est.iterations, 3);
  assert.equal(est.hours, 3);
  assert.deepEqual([est.low, est.high], [3, 3]);
});

test('timeToShip: nothing left is zero iterations', () => {
  assert.deepEqual(rules.timeToShip({ closedPerIteration: [1, 3], openCards: 0, roadmapLeft: 0, iterationMinutes: [20, 40] }), {
    iterations: 0,
    hours: 0,
    low: 0,
    high: 0,
  });
});

test('timeToShip: no measured minutes -> iterations only; a zero iteration leaves high open', () => {
  assert.deepEqual(rules.timeToShip({ closedPerIteration: [3, 3], openCards: 6 }), { iterations: 2, hours: null, low: null, high: null });
  const est = rules.timeToShip({ closedPerIteration: [0, 4], openCards: 4, iterationMinutes: [30, 30] });
  assert.equal(est.iterations, 2);
  assert.equal(est.high, null);
  assert.equal(est.low, 0.5);
});
