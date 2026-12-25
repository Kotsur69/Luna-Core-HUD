// ============================================================================
// Luna's Work outer loop controller (src/lunaswork.js). Every dep is a fake:
// store, settings, God Mode, Director, builder, adapter, Playtester, Critic,
// clock and timers. Covers each verdict (SHIP needs the second opus
// Playtester; PLATEAU, RED, STOP, WAIT), persistence of every transition and
// resume after a restart, the red self-check gate (never pushed to main),
// model choices with reasons, isRiskyCard, the check command and model
// precedence, the mutual exclusion with God Mode both ways, and (LW 2.22a)
// the docs iteration a SHIP verdict runs before the run ends.
// ============================================================================

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  createLunasWork,
  isRiskyCard,
  riskReason,
  conflictedPaths,
  landedCards,
  effectiveModels,
  checkCommandFor,
  shipAgrees,
  restoreRun,
  parseModelOverride,
  FALLBACK_WAIT_MS,
} = require('../src/lunaswork');
const { createGodModeBuilder } = require('../src/lunasworkBuild');
const { createFinalizer } = require('../src/orchestraFinalize');
const { selfCheckGate, fixupBrief } = require('../src/orchestraSelfCheck');
const { DEFAULT_MODELS } = require('../src/lunasworkRules');
const { docsCards, createReleaser } = require('../src/lunasworkShipDocs');
const { MAX_TOOL_DOWN_PAUSES, TOOL_DOWN_REASON, TOOL_DOWN_WAIT_MS } = require('../src/lunasworkToolGuard');
const { RESUME_NOW_MIN_WAIT_MS } = require('../src/lunaswork');
const { UNITY_ENVIRONMENT_FAILURE } = require('../src/lunasworkUnity');

// Never touched on disk: every dep that would use it is a fake.
const REPO = path.resolve(os.tmpdir(), 'lw-controller-repo');
const EVIDENCE = path.resolve(os.tmpdir(), 'lw-controller-runs');
const HOUR = 60 * 60 * 1000;
const START_CLOCK = 1_700_000_000_000;

const PHASES_OF_A_LAP = ['directing', 'building', 'launching', 'playtesting', 'critiquing'];
// A queued answer that means "the fake's default answer for this call".
const DEFAULT = Symbol('default');

function deferred() {
  let resolve;
  const promise = new Promise((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

const clone = (v) => JSON.parse(JSON.stringify(v));
const tick = () => new Promise((r) => setImmediate(r));

/** Lets the async fakes run until `cond` holds (or gives up). */
async function until(cond) {
  for (let i = 0; i < 100 && !cond(); i += 1) await tick();
  assert.ok(cond(), 'condition reached');
}

const card = (at, extra = {}) => ({ at, text: `card ${at}`, done: false, tags: ['run:lwtest1'], size: 'S', ...extra });

const STOP_CARD = { ok: true, stop: true, cards: [], model: 'opus', modelReason: 'setting' };
const NO_CARDS = { ok: true, cards: [], model: 'opus', modelReason: 'setting' };

/**
 * A controller with a fake for every dep. `h.next.<dep>` is a queue of
 * scripted answers (a value, a function of the call's opts, or DEFAULT); an
 * empty queue falls back to the default answer.
 */
function harness(opts = {}) {
  const h = {
    clock: opts.clock || START_CLOCK,
    stored: opts.stored === undefined ? null : clone(opts.stored),
    saves: [],
    events: [],
    timers: [],
    ended: [],
    awake: { held: 0, released: 0 },
    adapters: [],
    launchFails: false,
    calls: { director: [], build: [], playtest: [], critic: [], shipGate: [] },
    next: { director: [], build: [], playtest: [], critic: [] },
    scores: opts.scores ? [...opts.scores] : [],
    todos: opts.todos ? clone(opts.todos) : [card(1), card(2)],
    settings: opts.settings || { models: {}, freeFallback: false, projects: {} },
    profile: { adapter: 'web', startCommand: 'npm start', url: 'http://localhost:3000', readyTimeoutSec: 60, checkCommand: '' },
    godMode: { active: false, checkCommand: 'npm test' },
    pack: { complete: true, missing: [] },
    confirm: true,
    confirms: [],
    syncs: [],
    sync: { ok: true },
    projects: { game: REPO },
  };

  const defaults = {
    director: (o) => {
      if (o.iteration > 12) throw new Error('runaway test run');
      const open = h.todos.filter((t) => !t.done);
      return { ok: true, stop: false, cards: open.slice(0, 3), model: 'opus', modelReason: 'setting', notes: 'next cards' };
    },
    build: (o) => {
      const ats = new Set(o.cards.map((c) => c.at));
      h.todos = h.todos.map((t) => (ats.has(t.at) ? { ...t, done: true } : t));
      return {
        ok: true,
        planId: 'p1',
        killed: false,
        integration: { state: 'done', error: null, skipped: [], selfCheck: { tests: 'passed', fixups: 0, pushedIntegrationBranch: null } },
        // God Mode's settled view names a package's cards by text.
        plan: { packages: [{ id: 'pk', merged: true, todos: o.cards.map((c) => c.text) }] },
      };
    },
    playtest: (o) => ({
      ok: true,
      mode: o.mode,
      model: o.mode === 'shipConfirm' ? 'opus' : 'sonnet',
      modelReason: o.mode === 'shipConfirm' ? 'SHIP confirmation pass' : 'exploratory pass',
      report: {
        mode: o.mode,
        findings: [],
        scores: [{ milestone: 'skeleton', criterion: 'loads', score: 9 }],
        journeys: [{ name: 'j', passed: true }],
        screens: [],
      },
    }),
    critic: () => {
      const score = h.scores.length ? h.scores.shift() : 50;
      return {
        ok: true,
        verdict: 'continue',
        model: 'sonnet',
        modelReason: 'regular iteration',
        milestone: { name: 'skeleton', passed: false, score },
        next: 'skeleton',
        allPassed: false,
      };
    },
  };

  const take = (dep, o) => {
    const queued = h.next[dep].length ? h.next[dep].shift() : DEFAULT;
    if (queued === DEFAULT) return defaults[dep](o);
    return typeof queued === 'function' ? queued(o) : queued;
  };

  const deps = {
    store: {
      load: () => (h.stored ? clone(h.stored) : null),
      save: (data) => {
        h.stored = data === null ? null : clone(data);
        h.saves.push(h.stored);
        return true;
      },
    },
    settings: () => h.settings,
    projectOf: (id) => (id in h.projects ? { id, repoPath: h.projects[id] } : null),
    profileFor: () => h.profile,
    packStatus: () => h.pack,
    godModeActive: () => h.godMode.active,
    godModeCheckCommand: () => h.godMode.checkCommand,
    confirmStart: async (ctx) => {
      h.confirms.push(ctx);
      return typeof h.confirm === 'function' ? h.confirm(ctx) : h.confirm;
    },
    todoStore: () => ({
      read: () => h.todos,
      write: (list) => {
        h.todos = list;
        return true;
      },
    }),
    director: async (o) => {
      h.calls.director.push(o);
      return take('director', o);
    },
    build: async (o) => {
      h.calls.build.push(clone(o));
      return take('build', o);
    },
    createAdapter: (name, o) => {
      const adapter = {
        name,
        evidenceDir: path.join(EVIDENCE, `lunaswork-${o.runId}`, `iter-${o.iteration}`),
        started: 0,
        stopped: 0,
        start: async (profile) => {
          adapter.started += 1;
          adapter.profile = profile;
          // An Error instance is thrown as it is (an adapter's environment failure).
          if (h.launchFails) throw h.launchFails instanceof Error ? h.launchFails : new Error('app did not answer');
          return { url: 'http://localhost:3000' };
        },
        // What the console held before the playtest's own actions (the Unity adapter's).
        startConsole: () => (h.startConsole || []).map((e) => ({ ...e })),
        stop: async () => {
          adapter.stopped += 1;
          return true;
        },
        tools: () => ({}),
      };
      h.adapters.push(adapter);
      return adapter;
    },
    playtest: async (o) => {
      h.calls.playtest.push({ mode: o.mode, free: o.free, running: !!o.adapter && o.adapter.stopped === 0 });
      return take('playtest', o);
    },
    shipGate: (o) => {
      h.calls.shipGate.push(o);
      return { allPassed: o.scores.length > 0 && o.scores.every((s) => s.score >= 8) };
    },
    critic: async (o) => {
      h.calls.critic.push(o);
      return take('critic', o);
    },
    gitLog: async () => 'abc123 a commit',
    syncCheckout: async (repoPath) => {
      h.syncs.push({ repoPath, phase: h.stored && h.stored.phase });
      return h.sync;
    },
    limitResumeAt: () => h.clock + HOUR,
    awake: { hold: () => (h.awake.held += 1), release: () => (h.awake.released += 1) },
    onRunEnd: [(run) => h.ended.push(run)],
    newRunId: () => 'lwtest1',
    now: () => h.clock,
    setTimer: (fn, ms) => {
      const t = { fn, at: h.clock + ms, cleared: false };
      h.timers.push(t);
      return t;
    },
    clearTimer: (t) => {
      if (t) t.cleared = true;
    },
    log: () => {},
    ...(opts.deps || {}),
  };

  const ctl = createLunasWork(deps);
  ctl.subscribe((event) => h.events.push({ type: event.type, phase: event.status.phase, storedPhase: h.stored && h.stored.phase }));
  h.ctl = ctl;
  /** Lets the step loop run until it ends or waits. */
  h.settle = async () => {
    for (let i = 0; i < 5; i += 1) await ctl.idle();
  };
  /** Fires the earliest pending timer at its time, then lets the loop run. */
  h.fire = async () => {
    const pending = h.timers.filter((t) => !t.cleared).sort((a, b) => a.at - b.at);
    assert.ok(pending.length, 'a timer is pending');
    const t = pending[0];
    t.cleared = true;
    h.clock = Math.max(h.clock, t.at);
    t.fn();
    await h.settle();
  };
  h.start = async (payload = { projectId: 'game' }) => {
    const res = await ctl.start(payload);
    await h.settle();
    return res;
  };
  return h;
}

const shipCritic = () => ({
  ok: true,
  verdict: 'ship',
  model: 'opus',
  modelReason: 'milestone gate',
  milestone: { name: 'polish', passed: true, score: 95 },
  next: null,
  allPassed: true,
});

const redBuild = () => ({
  ok: true,
  planId: 'p1',
  killed: false,
  integration: {
    state: 'failed',
    error: 'selfCheckFailed',
    skipped: [],
    selfCheck: { tests: 'failed', fixups: 1, pushedIntegrationBranch: 'luna/p1-integration' },
  },
  plan: { packages: [] },
});

const doneBuild = () => ({ ok: true, integration: { state: 'done', skipped: [] }, plan: { packages: [] } });

const modelEntries = (h, role) => h.ctl.runLog().filter((e) => e.kind === 'model' && (!role || e.role === role));
const logText = (h) => h.ctl.runLog().map((e) => e.text || '').join('\n');

// ---- isRiskyCard ------------------------------------------------------------------

test('isRiskyCard: files or text touching IPC, auth or migrations / schema', () => {
  assert.equal(riskReason({ text: 'Wire the save button', files: ['src/preload.js'] }, []), 'ipc');
  assert.equal(riskReason({ text: 'x', files: ['src/lunasworkipc.js'] }, []), 'ipc');
  assert.equal(riskReason({ text: 'Expose the export through contextBridge' }, []), 'ipc');
  assert.equal(riskReason({ text: 'Add an ipcMain handler for export' }, []), 'ipc');
  assert.equal(riskReason({ text: 'x', files: ['src/auth/session.ts'] }, []), 'auth');
  assert.equal(riskReason({ text: 'Add OAuth sign-in' }, []), 'auth');
  assert.equal(riskReason({ text: 'Check authorization on every quote route' }, []), 'auth');
  assert.equal(riskReason({ text: 'x', files: ['src/authorisation.js'] }, []), 'auth');
  assert.equal(riskReason({ text: 'x', files: ['db/migrations/0003_quotes.sql'] }, []), 'migration');
  assert.equal(riskReason({ text: 'x', details: 'Change the schema of the quotes table' }, []), 'migration');
  assert.equal(isRiskyCard({ text: 'x', files: ['supabase/schema.sql'] }, []), true);
});

test('isRiskyCard: ordinary UI cards are not risky ("author" is not auth)', () => {
  assert.equal(isRiskyCard({ text: 'Show the author name under the title', files: ['src/components/Header.tsx'] }, []), false);
  assert.equal(isRiskyCard({ text: 'List the authors', files: ['src/authors/List.tsx'] }, []), false);
  assert.equal(isRiskyCard({ text: 'Bigger header font', files: ['src/styles.css'] }, []), false);
  assert.equal(isRiskyCard({ text: 'No files at all' }, []), false);
  assert.equal(isRiskyCard(null, []), false);
});

test('isRiskyCard: a file that had a merge conflict in the previous iteration', () => {
  const history = [
    { n: 1, files: ['src/old.js'] },
    { n: 2, files: ['src/quote/Calc.ts', 'src/ui/'] },
  ];
  assert.equal(riskReason({ text: 'Fix rounding', files: ['src/quote/Calc.ts'] }, history), 'conflict');
  // Windows separators and a leading ./ name the same file.
  assert.equal(isRiskyCard({ text: 'Fix rounding', files: ['.\\src\\quote\\Calc.ts'] }, history), true);
  // A card naming a folder covers a conflict inside it.
  assert.equal(isRiskyCard({ text: 'Tidy', files: ['src/quote'] }, history), true);
  // Only the previous iteration counts, not an older one.
  assert.equal(isRiskyCard({ text: 'Tidy', files: ['src/old.js'] }, history), false);
  assert.equal(isRiskyCard({ text: 'Tidy', files: ['src/other.js'] }, history), false);
  assert.equal(isRiskyCard({ text: 'Tidy', files: ['src/quote/Calc.ts'] }, []), false);
});

test('conflictedPaths reads the God Mode merge result: skipped conflicts and launch conflicts', () => {
  const settled = {
    integration: {
      skipped: [
        { id: 'a', stage: 'conflict', files: ['src/a.js', 'src/b.js'] },
        { id: 'b', stage: 'verify', files: ['src/never.js'] },
      ],
    },
    plan: { packages: [{ id: 'c', failure: { code: 'conflict', files: ['src/a.js', 'src/c.js'] } }, { id: 'd', failure: null }] },
  };
  assert.deepEqual(conflictedPaths(settled), ['src/a.js', 'src/b.js', 'src/c.js']);
  assert.deepEqual(conflictedPaths(null), []);
});

test('conflicted paths are recorded per iteration and feed the next iteration\'s risk check', async () => {
  const h = harness({ scores: [40, 50] });
  h.next.build.push({ ...doneBuild(), integration: { state: 'done', skipped: [{ id: 'x', stage: 'conflict', files: ['src/a.js'] }] } });
  h.next.director.push(DEFAULT, STOP_CARD);
  await h.start();
  assert.deepEqual(restoreRun(h.stored).conflicts, [{ n: 1, files: ['src/a.js'] }]);
});

// ---- models and the check command ---------------------------------------------------

test('effectiveModels: run override > per-project override > global default', () => {
  const settings = {
    models: { director: 'sonnet', builder: 'opus' },
    projects: { game: { models: { builder: 'auto', critic: 'haiku' } } },
  };
  const { models, sources } = effectiveModels(settings, 'game', { critic: 'opus', playtester: 'haiku' });
  assert.equal(models.director, 'sonnet');
  assert.equal(sources.director, 'global');
  assert.equal(models.builder, 'auto');
  assert.equal(sources.builder, 'project');
  assert.equal(models.critic, 'opus');
  assert.equal(sources.critic, 'run');
  assert.equal(models.playtester, 'haiku');
  assert.equal(sources.playtester, 'run');
  assert.equal(models.reviewer, DEFAULT_MODELS.reviewer);
  // Another project gets none of this project's override.
  assert.equal(effectiveModels(settings, 'other', {}).models.builder, 'opus');
});

test('parseModelOverride refuses an unknown role or model as a whole', () => {
  assert.deepEqual(parseModelOverride(undefined), {});
  assert.deepEqual(parseModelOverride({ builder: 'sonnet' }), { builder: 'sonnet' });
  assert.equal(parseModelOverride({ builder: 'gpt-5' }), null);
  assert.equal(parseModelOverride({ wizard: 'opus' }), null);
  assert.equal(parseModelOverride(['opus']), null);
});

test("checkCommandFor: the profile's checkCommand, else God Mode's setting", () => {
  assert.equal(checkCommandFor({ checkCommand: 'npm run check' }, 'npm test'), 'npm run check');
  assert.equal(checkCommandFor({ checkCommand: '  ' }, 'npm test -- --silent'), 'npm test -- --silent');
  assert.equal(checkCommandFor(null, 'pytest'), 'pytest');
  // Both empty: '' = God Mode's finalizer falls back to its own default.
  assert.equal(checkCommandFor({ checkCommand: '' }, ''), '');
});

test("checkCommand precedence end to end; God Mode's own default is unchanged", async () => {
  const h = harness();
  h.profile = { ...h.profile, checkCommand: 'npm run check' };
  h.next.critic.push(shipCritic());
  await h.start();
  assert.equal(h.calls.build[0].checkCommand, 'npm run check');
  // The profile's adapter rides along: a 'unity' build plans editor-free verifies (src/orchestraUnityVerify.js).
  assert.equal(h.calls.build[0].adapter, 'web');

  const h2 = harness();
  h2.godMode.checkCommand = 'npm test -- --runInBand';
  h2.next.critic.push(shipCritic());
  await h2.start();
  assert.equal(h2.calls.build[0].checkCommand, 'npm test -- --runInBand');

  // God Mode alone: its worker settings pass through untouched, and its
  // fix-up brief still defaults to npm test.
  const builder = createGodModeBuilder({ orchestra: {}, profileId: () => null, env: () => ({}) });
  const base = { model: 'opus', integration: 'pr', checkCommand: 'npm test' };
  assert.equal(builder.workerSettings(base), base);
  assert.match(fixupBrief({ tests: 'failed', syntax: 'skipped', smoke: 'skipped', tail: '' }, ''), /run `npm test`/);
});

// ---- verdicts ------------------------------------------------------------------------

test('SHIP: the Critic passes every gate AND a second, fresh opus Playtester agrees', async () => {
  const h = harness();
  h.next.critic.push(shipCritic());
  await h.start();

  const status = h.ctl.status();
  assert.equal(status.phase, 'done');
  assert.equal(status.verdict, 'ship');
  assert.deepEqual(h.calls.playtest.map((c) => c.mode), ['explore', 'shipConfirm']);
  // A fresh app for each pass, every one stopped afterwards.
  assert.equal(h.adapters.length, 2);
  assert.ok(h.adapters.every((a) => a.started === 1 && a.stopped === 1));
  assert.ok(h.calls.playtest.every((c) => c.running));
  // The SHIP pass is graded on its own scores.
  assert.equal(h.calls.shipGate.length, 1);
  const ship = modelEntries(h, 'playtester').find((e) => e.reason === 'SHIP confirmation pass');
  assert.equal(ship.model, 'opus');
  assert.equal(h.ended.length, 1);
  assert.equal(h.ended[0].verdict, 'ship');
  assert.equal(h.awake.held, 1);
  assert.equal(h.awake.released, 1);
});

test('SHIP is not given when the second Playtester disagrees - the run continues', async () => {
  const h = harness({ scores: [60] });
  h.next.critic.push(shipCritic());
  h.next.playtest.push(DEFAULT, (o) => ({
    ok: true,
    mode: o.mode,
    model: 'opus',
    modelReason: 'SHIP confirmation pass',
    report: { findings: [], scores: [{ criterion: 'loads', score: 5 }], journeys: [], screens: [] },
  }));
  h.next.director.push(DEFAULT, STOP_CARD);
  await h.start();

  assert.equal(h.ctl.status().verdict, 'stop');
  assert.equal(h.calls.director.length, 2, 'a second iteration was directed');
  assert.match(logText(h), /SHIP confirmation does not agree/);
});

test('SHIP is not given on the Critic alone when the confirmation pass fails', async () => {
  const h = harness();
  h.next.critic.push(shipCritic());
  h.next.playtest.push(DEFAULT, { ok: false, error: 'timeout', model: 'opus', modelReason: 'SHIP confirmation pass' });
  h.next.director.push(DEFAULT, STOP_CARD);
  await h.start();
  assert.equal(h.ctl.status().verdict, 'stop');
});

test('shipAgrees needs a working pass, every gate on its scores, and no blocker', () => {
  const pass = { ok: true, report: { findings: [] } };
  assert.equal(shipAgrees(pass, { allPassed: true }), true);
  assert.equal(shipAgrees(pass, { allPassed: false }), false);
  assert.equal(shipAgrees({ ok: false }, { allPassed: true }), false);
  assert.equal(shipAgrees({ ok: true, report: { findings: [{ severity: 'blocker' }] } }, { allPassed: true }), false);
});

test('PLATEAU: 3 iterations with no score gain and no card closed', async () => {
  const h = harness({ scores: [50, 50, 48, 50] });
  // Nothing to build: no card can close.
  for (let i = 0; i < 6; i += 1) h.next.director.push(NO_CARDS);
  await h.start();
  const status = h.ctl.status();
  assert.equal(status.verdict, 'plateau');
  assert.equal(status.iteration, 4);
  assert.equal(h.calls.build.length, 0);
  assert.equal(h.ended.length, 1);
});

test('no PLATEAU while cards keep closing', async () => {
  const todos = Array.from({ length: 8 }, (_, i) => card(i + 1));
  const h = harness({ todos, scores: [50, 50, 50, 50, 50] });
  for (let i = 0; i < 4; i += 1) {
    h.next.director.push(() => ({ ok: true, cards: [h.todos.find((t) => !t.done)], model: 'opus', modelReason: 'setting' }));
  }
  h.next.director.push(STOP_CARD);
  await h.start();
  // Four iterations on one milestone without a pass: the harness-loop question
  // (src/lunasworkDecisionGates.js) holds iteration 5; its default keeps going.
  assert.equal(h.ctl.status().waitReason, 'harnessLoop');
  await h.fire();
  assert.equal(h.ctl.status().verdict, 'stop');
  assert.equal(h.ctl.status().iteration, 5);
});

test('RED: red after fix-up in 2 iterations in a row', async () => {
  const h = harness({ scores: [40, 60] });
  h.next.build.push(redBuild(), redBuild());
  await h.start();
  const status = h.ctl.status();
  assert.equal(status.verdict, 'red');
  assert.equal(status.iteration, 2);
  assert.deepEqual(restoreRun(h.stored).history.map((r) => r.selfCheck), ['red', 'red']);
  assert.match(logText(h), /red result kept on luna\/p1-integration/);
});

test('a single red iteration does not stop the run', async () => {
  const h = harness({ scores: [40, 60] });
  h.next.build.push(redBuild());
  h.next.director.push(DEFAULT, STOP_CARD);
  await h.start();
  assert.equal(h.ctl.status().verdict, 'stop');
  assert.deepEqual(restoreRun(h.stored).history.map((r) => r.selfCheck), ['red']);
});

test("red self-check through God Mode's real finalizer: one fix-up, luna/<slug>-integration pushed, never main", async () => {
  // A Luna's Work build is in progress, so God Mode's worker settings carry
  // the project's check command (the lunasworkBuild workerSettings overlay).
  const hook = deferred();
  const orchestra = {
    makePlan: async (ctx) => {
      hook.resolve(ctx.onRunSettled);
      return { ok: true, plan: { id: 'plwtest', errors: [] } };
    },
    launch: async () => ({ ok: true }),
    cancelPlanWait: () => ({ ok: true }),
  };
  const builder = createGodModeBuilder({ orchestra, profileId: () => 'default', env: () => ({}) });
  const building = builder.build({
    projectId: 'game',
    repoPath: REPO,
    cards: [{ at: 1, text: 'x', model: 'opus' }],
    checkCommand: 'npm run check',
  });
  const onRunSettled = await hook.promise;

  const plan = {
    id: 'plwtest',
    projectId: 'game',
    repoPath: REPO,
    baseBranch: 'main',
    integrationMode: 'merge',
    approvalLog: [],
    integration: { state: 'idle', error: null, detail: null, at: null },
    packages: [{ id: 'a', state: 'pushed', branch: 'luna/a-1', verify: '', dependsOn: [], merged: false }],
  };
  const checks = [];
  const pushes = [];
  const basePushes = [];
  let fixups = 0;
  const finalizer = createFinalizer({
    getPlan: () => plan,
    patch: (id, fields) => {
      plan.packages = plan.packages.map((p) => (p.id === id ? { ...p, ...fields } : p));
    },
    commit: () => {},
    view: () => ({ id: plan.id, packages: [] }),
    onRunEvent: () => {},
    now: () => 1,
    // Stands in for orchestraIntegrate.integrateMerge: the base is pushed
    // only when the beforePush gate says so.
    integrateMerge: async (args, extra) => {
      const gate = await extra.beforePush('/integration', { baseSha: null, merged: ['a'], skipped: [] });
      if (!gate.ok) return { ok: false, stage: 'beforePush', detail: gate.reason, merged: [], skipped: [] };
      basePushes.push(args.base);
      return { ok: true, merged: ['a'], skipped: [] };
    },
    runSelfCheck: async (args) => {
      checks.push(args.checkCommand);
      return { tests: 'failed', syntax: 'skipped', smoke: 'skipped', manualActions: [], tail: 'boom' };
    },
    runFixup: async () => {
      fixups += 1;
      return { ok: true };
    },
    pushBranch: async (_root, branch) => {
      pushes.push(branch);
      return { ok: true };
    },
    checkCommand: () => builder.workerSettings({ checkCommand: 'npm test' }).checkCommand,
  });
  await finalizer.finalize();

  assert.deepEqual(checks, ['npm run check', 'npm run check'], 'checked, fixed up once, checked again');
  assert.equal(fixups, 1);
  assert.deepEqual(pushes, ['luna/plwtest-integration']);
  assert.deepEqual(basePushes, [], 'main is never pushed');
  assert.equal(plan.integration.state, 'failed');
  assert.equal(plan.integration.error, 'selfCheckFailed');

  onRunSettled({ planId: plan.id, killed: false, integration: plan.integration, plan: { packages: [] } });
  const result = await building;

  // The controller reads that result as a red iteration.
  const h = harness({ scores: [40] });
  h.next.build.push(result);
  h.next.director.push(DEFAULT, STOP_CARD);
  await h.start();
  assert.deepEqual(restoreRun(h.stored).history.map((r) => r.selfCheck), ['red']);
  assert.match(logText(h), /luna\/plwtest-integration/);
});

test('STOP (kill switch): the running step finishes first, then the run ends', async () => {
  const h = harness();
  const build = deferred();
  h.next.build.push(() => build.promise);
  await h.ctl.start({ projectId: 'game' });
  await until(() => h.calls.build.length === 1);

  const res = h.ctl.stop();
  assert.equal(res.ok, true);
  assert.equal(h.ctl.status().stopRequested, true);
  assert.equal(h.ctl.status().phase, 'building', 'the build is not cut off');

  build.resolve(doneBuild());
  await h.settle();
  const status = h.ctl.status();
  assert.equal(status.verdict, 'stop');
  assert.equal(status.stopReason, 'killSwitch');
  assert.equal(h.adapters.length, 0, 'nothing launched after the stop');
  assert.equal(h.ended.length, 1);
  assert.equal(h.awake.released, 1);
  assert.equal(h.ctl.stop().reason, 'no-run');
});

test('STOP from a `stop` steer card: the Director step ends the run, nothing is built', async () => {
  const h = harness();
  h.next.director.push({ ...STOP_CARD, cards: [card(1)] });
  await h.start();
  assert.equal(h.ctl.status().verdict, 'stop');
  assert.equal(h.ctl.status().stopReason, 'steer');
  assert.equal(h.calls.build.length, 0);
});

test('a God Mode kill during the build stops the run', async () => {
  const h = harness();
  h.next.build.push({ ok: false, killed: true, integration: { state: 'idle' }, plan: { packages: [] } });
  await h.start();
  assert.equal(h.ctl.status().verdict, 'stop');
  assert.equal(h.ctl.status().stopReason, 'godModeKilled');
});

test('WAIT: a usage limit pauses until the reset and then continues, with no cap', async () => {
  const h = harness();
  const limit = { ok: false, error: 'limit', detail: 'Claude AI usage limit reached' };
  h.next.critic.push(limit, limit, limit, limit, shipCritic());
  await h.start();

  let status = h.ctl.status();
  assert.equal(status.phase, 'critiquing');
  assert.equal(status.waitReason, 'limit');
  assert.equal(status.waitUntil, h.clock + HOUR);
  assert.equal(h.stored.waitUntil, status.waitUntil, 'the wait is persisted');
  assert.equal(h.calls.critic.length, 1);

  for (let i = 0; i < 4; i += 1) await h.fire();
  status = h.ctl.status();
  assert.equal(h.calls.critic.length, 5);
  assert.equal(status.verdict, 'ship');
  // The iteration was not repeated: one Director, one build.
  assert.equal(h.calls.director.length, 1);
  assert.equal(h.calls.build.length, 1);
});

test('WAIT without a known reset time looks again after the fallback wait', async () => {
  const h = harness({ deps: { limitResumeAt: () => null } });
  h.next.director.push({ ok: true, error: 'limit', cards: [], fallback: true });
  await h.start();
  assert.equal(h.ctl.status().waitUntil, h.clock + FALLBACK_WAIT_MS);
});

test('WAIT uses the resume time the builder reports (God Mode planning hit the limit)', async () => {
  const h = harness();
  h.next.build.push({ ok: false, error: 'limit', resumeAt: START_CLOCK + 3 * HOUR });
  await h.start();
  assert.equal(h.ctl.status().waitUntil, START_CLOCK + 3 * HOUR);
  assert.equal(h.ctl.status().phase, 'building');
});

test('STOP while waiting ends the run at once', async () => {
  const h = harness();
  h.next.director.push({ ok: true, error: 'limit', cards: [] });
  await h.start();
  assert.equal(h.ctl.status().waitReason, 'limit');
  h.ctl.stop();
  assert.equal(h.ctl.status().verdict, 'stop');
  assert.ok(h.timers.every((t) => t.cleared));
});

test('freeFallback: builders and the Playtester switch to the free providers while limited', async () => {
  const h = harness({ settings: { models: {}, freeFallback: true, projects: {} } });
  h.next.build.push({ ok: false, error: 'limit', resumeAt: START_CLOCK + 2 * HOUR });
  h.next.critic.push(shipCritic());
  await h.start();
  assert.deepEqual(h.calls.build.map((b) => b.free), [false, true]);
  assert.equal(h.calls.playtest[0].free, true);
  assert.equal(h.timers.length, 0, 'no wait');
  assert.equal(h.ctl.status().verdict, 'ship');
  assert.match(logText(h), /builder switches to the free providers/);
});

test('freeFallback does not cover the Director: it waits', async () => {
  const h = harness({ settings: { models: {}, freeFallback: true, projects: {} } });
  h.next.director.push({ ok: true, error: 'limit', cards: [] });
  await h.start();
  assert.equal(h.ctl.status().waitReason, 'limit');
});

test('freeFallback without a free profile waits for the reset after all', async () => {
  const h = harness({ settings: { models: {}, freeFallback: true, projects: {} } });
  h.next.build.push({ ok: false, error: 'limit', resumeAt: START_CLOCK + 2 * HOUR }, { ok: false, error: 'noFreeProfile' });
  await h.start();
  assert.equal(h.ctl.status().waitReason, 'limit');
  assert.equal(h.ctl.status().waitUntil, START_CLOCK + 2 * HOUR);
});

// ---- agyFallback: the Antigravity CLI during a Claude usage limit -------------------

const AGY_ON = { models: {}, freeFallback: false, agyFallback: true, projects: {} };
const agyHarness = (opts = {}) => harness({ settings: AGY_ON, ...opts, deps: { agyReady: () => true, ...(opts.deps || {}) } });

test('agyFallback: a Director limit moves the Director, the Builder and the Critic to agy until the reset', async () => {
  const h = agyHarness();
  h.next.director.push({ ok: true, error: 'limit', cards: [] });
  h.next.critic.push(shipCritic());
  await h.start();
  assert.equal(h.timers.length, 0, 'no wait: the step is retried on agy at once');
  assert.deepEqual(h.calls.director.map((c) => c.models.director), ['opus', 'agy']);
  assert.equal(h.calls.build.length, 1);
  assert.equal(h.calls.build[0].agy, true, 'God Mode plans and works on agy');
  assert.equal(h.calls.build[0].free, false, 'agy and the free providers never mix');
  assert.equal(h.calls.critic[0].models.critic, 'agy');
  assert.equal(h.calls.critic[0].models.playtester, DEFAULT_MODELS.playtester, 'the Playtester is not covered');
  assert.equal(h.calls.playtest[0].free, false);
  assert.match(logText(h), /switch to Antigravity \(agy\) until/);
  assert.equal(h.ctl.status().verdict, 'ship');
});

test('agyFallback: the run status says how long it runs on agy', async () => {
  const h = agyHarness();
  h.next.critic.push({ ok: false, error: 'limit' }, () => {
    // The status the panel paints while the retried Critic runs on agy.
    h.agyStatus = h.ctl.status();
    return shipCritic();
  });
  await h.start();
  assert.equal(h.agyStatus.agyUntil, START_CLOCK + HOUR);
  assert.equal(h.agyStatus.freeUntil, null);
  assert.deepEqual(h.calls.critic.map((c) => c.models.critic), [DEFAULT_MODELS.critic, 'agy']);
});

test('agyFallback without an agy profile waits for the reset', async () => {
  const h = agyHarness({ deps: { agyReady: () => false } });
  h.next.build.push({ ok: false, error: 'limit', resumeAt: START_CLOCK + 2 * HOUR });
  await h.start();
  assert.equal(h.ctl.status().waitReason, 'limit');
  assert.equal(h.ctl.status().waitUntil, START_CLOCK + 2 * HOUR);
  assert.match(logText(h), /no agy profile is configured/);
});

test('agyFallback without agyReady never switches (no way to know a profile exists)', async () => {
  const h = harness({ settings: AGY_ON });
  h.next.director.push({ ok: true, error: 'limit', cards: [] });
  await h.start();
  assert.equal(h.ctl.status().waitReason, 'limit');
  assert.equal(h.calls.director.length, 1);
});

test('agyFallback does not cover the Playtester or the SHIP pass: they wait', async () => {
  const h = agyHarness();
  h.next.playtest.push({ ok: false, error: 'limit' });
  await h.start();
  assert.equal(h.ctl.status().waitReason, 'limit');
  assert.doesNotMatch(logText(h), /Antigravity/);
});

test('agyFallback + freeFallback: the Builder goes to agy, a later Playtester limit to the free providers', async () => {
  const h = agyHarness({ settings: { ...AGY_ON, freeFallback: true } });
  h.next.build.push({ ok: false, error: 'limit', resumeAt: START_CLOCK + 2 * HOUR });
  h.next.playtest.push({ ok: false, error: 'limit', resumeAt: START_CLOCK + 2 * HOUR });
  h.next.critic.push(shipCritic());
  await h.start();
  assert.deepEqual(h.calls.build.map((b) => [b.agy === true, b.free]), [[false, false], [true, false]]);
  assert.deepEqual(h.calls.playtest.filter((c) => c.mode === 'explore').map((c) => c.free), [false, true]);
  assert.equal(h.timers.length, 0);
  assert.equal(h.ctl.status().verdict, 'ship');
});

test('agyFallback: an agy build that finds no agy profile waits for the Claude reset', async () => {
  const h = agyHarness();
  h.next.build.push({ ok: false, error: 'limit', resumeAt: START_CLOCK + 2 * HOUR }, { ok: false, error: 'noAgyProfile' });
  await h.start();
  assert.equal(h.ctl.status().waitReason, 'limit');
  assert.equal(h.ctl.status().waitUntil, START_CLOCK + 2 * HOUR);
});

test("a role set to agy that hits agy's own limit waits: the fallback never switches agy to agy", async () => {
  const h = agyHarness({ settings: { ...AGY_ON, models: { director: 'agy' } } });
  h.next.director.push({ ok: true, error: 'limit', cards: [] });
  await h.start();
  assert.equal(h.ctl.status().waitReason, 'limit');
  assert.equal(h.calls.director.length, 1);
  assert.equal(h.calls.director[0].models.director, 'agy');
});

/** A Director limit switches to agy; the retried (agy) Director call runs `after` and returns one card. */
function agyThenChange(after) {
  let ready = true;
  const h = agyHarness({ deps: { agyReady: () => ready } });
  h.next.director.push({ ok: true, error: 'limit', cards: [] }, (o) => {
    after(h, () => (ready = false));
    return { ok: true, stop: false, cards: [card(1)], model: o.models.director, modelReason: 'setting' };
  });
  h.next.critic.push(shipCritic());
  return h;
}

test('agyFallback: the agy profile going away mid-window returns the run to Claude at once', async () => {
  const h = agyThenChange((_, dropProfile) => dropProfile());
  await h.start();
  assert.deepEqual(h.calls.director.map((c) => c.models.director), ['opus', 'agy']);
  assert.equal(h.calls.build[0].agy, undefined, 'no agy build without a profile');
  assert.equal(h.calls.critic[0].models.critic, DEFAULT_MODELS.critic);
  assert.equal(h.ctl.status().agyUntil, null);
});

test('agyFallback: switching the fallback off mid-window returns the run to Claude at once', async () => {
  const h = agyThenChange((harnessRef) => {
    harnessRef.settings = { ...AGY_ON, agyFallback: false };
  });
  await h.start();
  assert.deepEqual(h.calls.director.map((c) => c.models.director), ['opus', 'agy']);
  assert.equal(h.calls.build[0].agy, undefined);
  assert.equal(h.calls.critic[0].models.critic, DEFAULT_MODELS.critic);
  assert.equal(h.ctl.status().agyUntil, null);
});

test("a Builder set to agy that hits agy's limit waits instead of retrying on agy via freeFallback", async () => {
  const h = harness({ settings: { models: { builder: 'agy' }, freeFallback: true, projects: {} } });
  h.next.build.push({ ok: false, error: 'limit', resumeAt: START_CLOCK + 2 * HOUR });
  await h.start();
  assert.equal(h.calls.build.length, 1, 'no second agy call');
  assert.equal(h.ctl.status().waitReason, 'limit');
  assert.equal(h.ctl.status().waitUntil, START_CLOCK + 2 * HOUR);
  assert.equal(h.ctl.status().freeUntil, null);
});

test('Builder set to agy: every card carries model agy and the build runs on agy', async () => {
  const h = harness({ settings: { models: { builder: 'agy' }, freeFallback: true, projects: {} } });
  h.next.critic.push(shipCritic());
  await h.start();
  assert.equal(h.calls.build.length, 1);
  assert.equal(h.calls.build[0].agy, true);
  assert.equal(h.calls.build[0].free, false);
  assert.ok(h.calls.build[0].cards.length > 0);
  assert.ok(h.calls.build[0].cards.every((c) => c.model === 'agy'), 'cleanCard keeps agy (never coerced to opus)');
  assert.deepEqual(modelEntries(h, 'builder').map((e) => e.model), h.calls.build[0].cards.map(() => 'agy'));
});

test('A Claude Builder never builds on agy', async () => {
  const h = harness({ settings: { models: { builder: 'sonnet' }, freeFallback: false, agyFallback: true, projects: {} } });
  h.next.critic.push(shipCritic());
  await h.start();
  assert.equal(h.calls.build[0].agy, undefined);
  assert.ok(h.calls.build[0].cards.every((c) => c.model === 'sonnet'));
});

// ---- account failover (deps.accountFailover, src/claudeaccounts.js) ------------------

// src/lunaswork.js ACCOUNT_SWITCH_RETRY_MS (not exported): another account took over.
const ACCOUNT_SWITCH_RETRY_MS = 3000;

/** A harness whose accountFailover records each reset time it is given and answers `answer`. */
function failoverHarness(answer, opts = {}) {
  const asked = [];
  const h = harness({
    ...opts,
    deps: {
      ...(opts.deps || {}),
      accountFailover: (resetsAt) => {
        asked.push(resetsAt);
        return typeof answer === 'function' ? answer(resetsAt) : answer;
      },
    },
  });
  h.asked = asked;
  return h;
}

test('account failover: another Claude account retries after a few seconds, never at the reset', async () => {
  const h = failoverHarness(true);
  h.next.critic.push({ ok: false, error: 'limit', detail: 'Claude AI usage limit reached' }, shipCritic());
  await h.start();

  const status = h.ctl.status();
  assert.equal(status.phase, 'critiquing');
  assert.equal(status.waitReason, 'limit');
  assert.equal(status.waitUntil, START_CLOCK + ACCOUNT_SWITCH_RETRY_MS, 'a short retry, not the reset hour');
  assert.deepEqual(h.asked, [START_CLOCK + HOUR], 'accountFailover gets the reset time');
  assert.match(logText(h), /usage limit \(critic\): switched to another Claude account, retrying/);
  assert.doesNotMatch(logText(h), /waiting until/);

  await h.fire();
  assert.equal(h.clock, START_CLOCK + ACCOUNT_SWITCH_RETRY_MS, 'the retry fired at the short delay');
  assert.equal(h.calls.critic.length, 2, 'the step was retried');
  assert.equal(h.ctl.status().verdict, 'ship');
  assert.equal(h.calls.director.length, 1, 'the iteration was not repeated');
});

test('account failover: a builder limit with its own reset time hands that time over and retries the build', async () => {
  const h = failoverHarness(true, { settings: { models: {}, freeFallback: true, projects: {} } });
  h.next.build.push({ ok: false, error: 'limit', resumeAt: START_CLOCK + 3 * HOUR });
  h.next.critic.push(shipCritic());
  await h.start();
  assert.deepEqual(h.asked, [START_CLOCK + 3 * HOUR]);
  assert.equal(h.ctl.status().waitUntil, START_CLOCK + ACCOUNT_SWITCH_RETRY_MS);
  assert.match(logText(h), /usage limit \(builder\): switched to another Claude account/);

  await h.fire();
  // The switch wins over freeFallback: the retry stays on Claude.
  assert.deepEqual(h.calls.build.map((b) => b.free), [false, false]);
  assert.equal(h.ctl.status().verdict, 'ship');
});

test('account failover: an unknown reset time is handed over as null', async () => {
  const h = failoverHarness(true, { deps: { limitResumeAt: () => null } });
  h.next.director.push({ ok: true, error: 'limit', cards: [] });
  await h.start();
  assert.deepEqual(h.asked, [null]);
  assert.equal(h.ctl.status().waitUntil, START_CLOCK + ACCOUNT_SWITCH_RETRY_MS);
});

test('account failover: a reset time that is not a number is handed over as null', async () => {
  const h = failoverHarness(true, { deps: { limitResumeAt: () => Number.NaN } });
  h.next.playtest.push({ ok: false, error: 'limit' });
  await h.start();
  assert.deepEqual(h.asked, [null]);
  assert.match(logText(h), /usage limit \(playtester\): switched to another Claude account/);
});

test('no other account: the run waits until the reset', async () => {
  const h = failoverHarness(false);
  h.next.build.push({ ok: false, error: 'limit', resumeAt: START_CLOCK + 2 * HOUR });
  h.next.critic.push(shipCritic());
  await h.start();
  assert.deepEqual(h.asked, [START_CLOCK + 2 * HOUR]);
  assert.equal(h.ctl.status().waitReason, 'limit');
  assert.equal(h.ctl.status().waitUntil, START_CLOCK + 2 * HOUR, 'waits for the reset, not the short retry');
  assert.doesNotMatch(logText(h), /switched to another Claude account/);
  assert.match(logText(h), /usage limit \(builder\): waiting until/);

  await h.fire();
  assert.equal(h.clock, START_CLOCK + 2 * HOUR);
  assert.equal(h.ctl.status().verdict, 'ship');
});

test('no other account and no reset time: the run looks again after the fallback wait', async () => {
  const h = failoverHarness(false, { deps: { limitResumeAt: () => null } });
  h.next.director.push({ ok: true, error: 'limit', cards: [] });
  await h.start();
  assert.deepEqual(h.asked, [null]);
  assert.equal(h.ctl.status().waitUntil, START_CLOCK + FALLBACK_WAIT_MS);
});

test('no other account + freeFallback: the builder and the Playtester fall to the free providers', async () => {
  for (const [dep, role] of [['build', 'builder'], ['playtest', 'playtester']]) {
    const h = failoverHarness(false, { settings: { models: {}, freeFallback: true, projects: {} } });
    h.next[dep].push({ ok: false, error: 'limit', resumeAt: START_CLOCK + 2 * HOUR });
    h.next.critic.push(shipCritic());
    await h.start();
    assert.deepEqual(h.asked, [START_CLOCK + 2 * HOUR], role);
    assert.equal(h.timers.length, 0, `${role}: no wait`);
    assert.match(logText(h), new RegExp(`${role} switches to the free providers`));
    const calls = dep === 'build' ? h.calls.build : h.calls.playtest.filter((c) => c.mode === 'explore');
    assert.deepEqual(calls.map((c) => c.free), [false, true], role);
    assert.equal(h.ctl.status().verdict, 'ship', role);
  }
});

test('no other account + freeFallback: the Critic still waits for the reset', async () => {
  const h = failoverHarness(false, { settings: { models: {}, freeFallback: true, projects: {} } });
  h.next.critic.push({ ok: false, error: 'limit' });
  await h.start();
  assert.deepEqual(h.asked, [START_CLOCK + HOUR]);
  assert.equal(h.ctl.status().waitReason, 'limit');
  assert.equal(h.ctl.status().waitUntil, START_CLOCK + HOUR);
});

test('God Mode busy with another run: the build is tried again later', async () => {
  const h = harness();
  h.next.build.push({ ok: false, error: 'godModeBusy' });
  h.next.critic.push(shipCritic());
  await h.start();
  assert.equal(h.ctl.status().waitReason, 'godModeBusy');
  await h.fire();
  assert.equal(h.calls.build.length, 2);
  assert.equal(h.ctl.status().verdict, 'ship');
});

// ---- resumeNow(): Mati skips a timed retry wait from the HUD ---------------------------

test('resumeNow: a tool-down pause ends at once and the playtest is tried again', async () => {
  const h = harness();
  h.launchFails = compileFailure();
  h.next.director.push(DEFAULT, STOP_CARD);
  await h.start();
  assert.equal(h.ctl.status().waitReason, TOOL_DOWN_REASON);
  h.launchFails = false;
  assert.equal(h.ctl.resumeNow().reason, 'tooSoon', 'a wait that just started is not skipped');
  h.clock += RESUME_NOW_MIN_WAIT_MS;
  const res = h.ctl.resumeNow({ runId: h.ctl.status().runId });
  assert.equal(res.ok, true);
  assert.equal(res.status.waitUntil, null);
  await h.settle();
  assert.ok(h.clock < START_CLOCK + TOOL_DOWN_WAIT_MS, 'the 30 minutes were not waited out');
  assert.equal(h.calls.playtest.length, 1, 'played without waiting the 30 minutes');
  assert.match(logText(h), /Mati skipped the toolDown wait/);
  // The scored lap refilled the budget; the pause itself is in the log.
  assert.equal(h.ended[0].toolDownPauses, 0);
});

test('resumeNow: a God Mode busy wait ends at once', async () => {
  const h = harness();
  h.next.build.push({ ok: false, error: 'godModeBusy' });
  h.next.critic.push(shipCritic());
  await h.start();
  assert.equal(h.ctl.status().waitReason, 'godModeBusy');
  h.clock += RESUME_NOW_MIN_WAIT_MS;
  assert.equal(h.ctl.resumeNow().ok, true);
  await h.settle();
  assert.equal(h.calls.build.length, 2);
  assert.equal(h.ctl.status().verdict, 'ship');
});

test('resumeNow: a usage-limit wait is left alone', async () => {
  const h = failoverHarness(false);
  h.next.critic.push({ ok: false, error: 'limit', detail: 'Claude AI usage limit reached' }, shipCritic());
  await h.start();
  assert.equal(h.ctl.status().waitReason, 'limit');
  h.clock += RESUME_NOW_MIN_WAIT_MS;
  const res = h.ctl.resumeNow();
  assert.deepEqual([res.ok, res.reason], [false, 'waitNotSkippable']);
  assert.equal(h.ctl.status().waitReason, 'limit');
  assert.equal(h.calls.critic.length, 1);
});

test('resumeNow: refused without a run, for another run, and while not waiting', async () => {
  const idle = harness();
  assert.equal(idle.ctl.resumeNow().reason, 'no-run');

  const h = harness();
  h.launchFails = compileFailure();
  h.next.director.push(DEFAULT, STOP_CARD);
  await h.start();
  assert.equal(h.ctl.resumeNow({ runId: 'someoneelse' }).reason, 'otherRun');
  assert.equal(h.ctl.status().waitReason, TOOL_DOWN_REASON, 'a stale panel changes nothing');
  h.launchFails = false;
  h.clock += RESUME_NOW_MIN_WAIT_MS;
  assert.equal(h.ctl.resumeNow().ok, true);
  assert.equal(h.ctl.resumeNow().reason, 'notWaiting', 'a second click finds the wait already ended');
  await h.settle();
  assert.equal(h.calls.playtest.length, 1, 'the skip ran the playtest exactly once');
});

// ---- accountFree(): a Claude limit wait ends once an account has room again ----------

test('accountFree: a Claude limit wait ends at once and the limited step is retried', async () => {
  const h = failoverHarness(false);
  h.next.critic.push({ ok: false, error: 'limit', detail: 'Claude AI usage limit reached' }, shipCritic());
  await h.start();
  assert.equal(h.ctl.status().waitReason, 'limit');
  assert.equal(h.stored.claudeLimitWait, true, 'the wait is marked as a Claude limit');

  assert.equal(h.ctl.accountFree(), true);
  await h.settle();
  assert.ok(h.timers.every((t) => t.cleared), 'the reset timer is cleared');
  assert.equal(h.clock, START_CLOCK, 'no time had to pass');
  assert.equal(h.calls.critic.length, 2);
  assert.equal(h.ctl.status().verdict, 'ship');
  assert.match(logText(h), /a Claude account is free again/);
});

test("accountFree: a wait for agy's own limit is left alone", async () => {
  const h = agyHarness({ settings: { ...AGY_ON, models: { director: 'agy' } } });
  h.next.director.push({ ok: true, error: 'limit', cards: [] });
  await h.start();
  assert.equal(h.ctl.status().waitReason, 'limit');
  assert.equal(h.ctl.accountFree(), false);
  assert.equal(h.ctl.status().waitReason, 'limit');
  assert.equal(h.calls.director.length, 1);
});

test("accountFree: a wait on the free providers' limit is left alone", async () => {
  const h = harness({ settings: { models: {}, freeFallback: true, projects: {} } });
  h.next.build.push({ ok: false, error: 'limit', resumeAt: START_CLOCK + 2 * HOUR }, { ok: false, error: 'limit', resumeAt: START_CLOCK + 3 * HOUR });
  await h.start();
  assert.equal(h.ctl.status().waitReason, 'limit');
  assert.equal(h.ctl.accountFree(), false);
  assert.equal(h.calls.build.length, 2);
});

test('accountFree: other waits and no run at all are left alone', async () => {
  const idle = harness();
  assert.equal(idle.ctl.accountFree(), false, 'no run');

  const h = harness();
  h.next.build.push({ ok: false, error: 'godModeBusy' });
  await h.start();
  assert.equal(h.ctl.status().waitReason, 'godModeBusy');
  assert.equal(h.ctl.accountFree(), false);
  assert.equal(h.ctl.status().waitReason, 'godModeBusy');
});

test('accountFree: the Claude mark survives a restart and is cleared when the wait ends', async () => {
  const h1 = failoverHarness(false);
  h1.next.critic.push({ ok: false, error: 'limit' });
  await h1.start();
  assert.equal(h1.stored.claudeLimitWait, true);

  const h2 = harness({ stored: h1.stored, todos: h1.todos });
  h2.next.critic.push(shipCritic());
  assert.equal(h2.ctl.resume(), true);
  await h2.settle();
  assert.equal(h2.ctl.status().waitReason, 'limit');
  assert.equal(h2.ctl.accountFree(), true);
  await h2.settle();
  assert.equal(h2.ctl.status().verdict, 'ship');
  assert.equal(h2.stored.claudeLimitWait, false);
});

// ---- persistence and resume ---------------------------------------------------------

test('every transition is persisted before it is announced', async () => {
  const h = harness();
  h.next.critic.push(shipCritic());
  await h.start();
  const phaseEvents = h.events.filter((e) => e.type === 'phase');
  assert.deepEqual(phaseEvents.map((e) => e.phase), ['preprod', ...PHASES_OF_A_LAP, 'done']);
  for (const e of phaseEvents) assert.equal(e.storedPhase, e.phase);
  assert.deepEqual([...new Set(h.saves.map((s) => s.phase))], ['preprod', ...PHASES_OF_A_LAP, 'done']);
  assert.equal(h.saves.find((s) => s.phase === 'directing').iteration, 1);
});

test('resume after a restart: the run goes on from its phase, earlier steps are not repeated', async () => {
  const h1 = harness();
  // God Mode made plan p7, then LunaCore "dies" mid-build.
  h1.next.build.push((o) => {
    o.onPlan('p7');
    return new Promise(() => {});
  });
  await h1.ctl.start({ projectId: 'game' });
  await until(() => h1.calls.build.length === 1);
  assert.equal(h1.stored.phase, 'building');
  assert.equal(h1.stored.current.planId, 'p7', 'the build plan id is saved');
  assert.equal(h1.calls.build[0].resumePlanId, null);

  const h2 = harness({ stored: h1.stored, todos: h1.todos });
  h2.next.critic.push(shipCritic());
  assert.equal(h2.ctl.resume(), true);
  await h2.settle();
  assert.equal(h2.calls.director.length, 0, 'the Director is not asked again');
  assert.equal(h2.calls.build.length, 1);
  // The builder is told which plan to finish first (lunasworkBuild).
  assert.equal(h2.calls.build[0].resumePlanId, 'p7');
  assert.deepEqual(h2.calls.build[0].cards.map((c) => c.at), h1.calls.build[0].cards.map((c) => c.at));
  assert.equal(h2.ctl.status().verdict, 'ship');
  assert.equal(h2.ctl.status().runId, 'lwtest1');
  assert.equal(h2.awake.held, 1);
});

test('resume in playtesting starts the app again (it died with LunaCore) and stops it after', async () => {
  const h1 = harness();
  h1.next.playtest.push(() => new Promise(() => {}));
  await h1.ctl.start({ projectId: 'game' });
  await until(() => h1.calls.playtest.length === 1);
  assert.equal(h1.stored.phase, 'playtesting');

  const h2 = harness({ stored: h1.stored, todos: h1.todos });
  h2.next.critic.push(shipCritic());
  h2.ctl.resume();
  await h2.settle();
  assert.equal(h2.calls.build.length, 0);
  assert.deepEqual(h2.calls.playtest.map((c) => c.mode), ['explore', 'shipConfirm']);
  assert.equal(h2.adapters.length, 2, 'explore relaunch + SHIP pass');
  assert.ok(h2.adapters.every((a) => a.stopped === 1));
  assert.equal(h2.ctl.status().verdict, 'ship');
});

test('resume in critiquing after the Critic ran does not make its cards twice', async () => {
  const h1 = harness();
  h1.next.critic.push(shipCritic());
  h1.next.playtest.push(DEFAULT, () => new Promise(() => {})); // dies during the SHIP pass
  await h1.ctl.start({ projectId: 'game' });
  await until(() => h1.calls.playtest.length === 2);
  assert.equal(h1.stored.phase, 'critiquing');
  assert.ok(h1.stored.current.critic, 'the Critic result is saved');

  const h2 = harness({ stored: h1.stored, todos: h1.todos });
  h2.ctl.resume();
  await h2.settle();
  assert.equal(h2.calls.critic.length, 0);
  assert.deepEqual(h2.calls.playtest.map((c) => c.mode), ['shipConfirm']);
  assert.equal(h2.ctl.status().verdict, 'ship');
});

test('resume of a waiting run re-arms the wait; nothing runs before the reset', async () => {
  const h1 = harness();
  h1.next.critic.push({ ok: false, error: 'limit' });
  await h1.start();
  const resumeAt = h1.stored.waitUntil;

  const h2 = harness({ stored: h1.stored, todos: h1.todos, clock: START_CLOCK + 1000 });
  h2.next.critic.push(shipCritic());
  h2.ctl.resume();
  await h2.settle();
  assert.equal(h2.calls.critic.length, 0);
  assert.equal(h2.ctl.status().waitUntil, resumeAt);
  await h2.fire();
  assert.equal(h2.calls.critic.length, 1);
  assert.equal(h2.ctl.status().verdict, 'ship');
});

test('resume of a finished run only reports it; onRunEnd fires once across restarts', async () => {
  const h1 = harness();
  h1.next.critic.push(shipCritic());
  await h1.start();
  assert.equal(h1.ended.length, 1);

  const h2 = harness({ stored: h1.stored });
  assert.equal(h2.ctl.resume(), false);
  assert.equal(h2.ended.length, 0);
  assert.equal(h2.ctl.status().verdict, 'ship');
  assert.equal(h2.ctl.status().active, false);

  // A crash between the verdict and the callbacks: the next start fires them.
  const h3 = harness({ stored: { ...h1.stored, endNotified: false } });
  h3.ctl.resume();
  assert.equal(h3.ended.length, 1);
});

test('resume ends a run whose project is gone from this PC', () => {
  const h = harness({ stored: { id: 'lwtest1', projectId: 'game', repoPath: REPO, phase: 'building', iteration: 1, history: [] } });
  h.projects = {};
  assert.equal(h.ctl.resume(), false);
  assert.equal(h.ctl.status().verdict, 'stop');
  assert.equal(h.ctl.status().stopReason, 'projectMissing');
});

test('restoreRun keeps the controller phases and drops a corrupt run', () => {
  assert.equal(restoreRun({ id: 'lw1', repoPath: REPO, phase: 'preprod' }).phase, 'preprod');
  assert.equal(restoreRun({ id: 'lw1', repoPath: REPO, phase: 'done' }).verdict, 'stop');
  assert.equal(restoreRun({ id: 'lw1', repoPath: REPO, phase: 'bogus' }).phase, 'directing');
  assert.equal(restoreRun({ id: '../x', repoPath: REPO }), null);
  assert.equal(restoreRun({ id: 'lw1', repoPath: 'relative/dir' }), null);
  assert.equal(restoreRun(null), null);
  const cards = restoreRun({ id: 'lw1', repoPath: REPO, current: { cards: [{ at: 1, model: 'gpt' }, { text: 'no at' }] } }).current.cards;
  assert.deepEqual(cards.map((c) => [c.at, c.model]), [[1, 'opus']]);
});

// ---- models logged -------------------------------------------------------------------

test('every model choice is logged with its reason (auto builder: L/risky opus, S/M sonnet)', async () => {
  const todos = [
    card(1, { size: 'L' }),
    card(2, { size: 'S', files: ['src/preload.js'] }),
    card(3, { size: 'M', files: ['src/view.js'] }),
    card(4, { size: 'S', files: ['src/quote.js'] }),
  ];
  const h = harness({ todos, scores: [40, 50] });
  h.next.director.push(
    { ok: true, cards: todos.slice(0, 3), model: 'opus', modelReason: 'setting' },
    { ok: true, cards: [todos[3]], model: 'sonnet', modelReason: 'regular iteration' },
    { ...STOP_CARD, model: 'sonnet', modelReason: 'regular iteration' },
  );
  h.next.build.push({ ...doneBuild(), integration: { state: 'done', skipped: [{ id: 'x', stage: 'conflict', files: ['src/quote.js'] }] } });
  await h.start({ projectId: 'game', models: { builder: 'auto' } });

  const byCard = Object.fromEntries(modelEntries(h, 'builder').map((e) => [e.card, e]));
  assert.deepEqual([byCard[1].model, byCard[1].reason], ['opus', 'large or risky card']);
  assert.deepEqual([byCard[2].model, byCard[2].reason], ['opus', 'large or risky card (ipc)']);
  assert.deepEqual([byCard[3].model, byCard[3].reason], ['sonnet', 'small or medium card']);
  // src/quote.js conflicted in iteration 1.
  assert.deepEqual([byCard[4].model, byCard[4].reason, byCard[4].n], ['opus', 'large or risky card (conflict)', 2]);
  // The build gets each card's model.
  assert.deepEqual(h.calls.build[0].cards.map((c) => c.model), ['opus', 'opus', 'sonnet']);

  const director = modelEntries(h, 'director');
  assert.ok(director.some((e) => e.model === 'opus' && e.reason === 'setting'));
  assert.ok(director.some((e) => e.model === 'sonnet' && e.reason === 'regular iteration'));
  assert.ok(modelEntries(h, 'critic').length >= 2);
  assert.ok(modelEntries(h, 'critic').every((e) => e.reason === 'regular iteration'));
  assert.ok(modelEntries(h, 'playtester').some((e) => e.reason === 'exploratory pass'));
  // The log is part of the stored run.
  assert.ok(restoreRun(h.stored).log.some((e) => e.kind === 'model' && e.reason === 'large or risky card (ipc)'));
});

test('a fixed builder setting is logged as the setting', async () => {
  const h = harness();
  h.next.critic.push(shipCritic());
  await h.start();
  const builders = modelEntries(h, 'builder');
  assert.equal(builders.length, 2);
  assert.ok(builders.every((e) => e.model === 'opus' && e.reason === 'setting'));
});

test('start: the effective models (run > project > global) are stored in the run', async () => {
  const h = harness({
    settings: { models: { director: 'sonnet' }, freeFallback: false, projects: { game: { models: { builder: 'haiku' } } } },
  });
  h.next.critic.push(shipCritic());
  await h.start({ projectId: 'game', models: { critic: 'haiku' } });
  const stored = restoreRun(h.stored);
  assert.equal(stored.models.director, 'sonnet');
  assert.equal(stored.models.builder, 'haiku');
  assert.equal(stored.models.critic, 'haiku');
  assert.equal(stored.modelSources.critic, 'run');
  assert.equal(stored.modelSources.builder, 'project');
  assert.equal(stored.modelSources.director, 'global');
  assert.deepEqual(h.ctl.status().models, stored.models);
  // The override is this run's only: the settings are not changed.
  assert.deepEqual(h.settings.projects.game.models, { builder: 'haiku' });
  assert.equal(h.calls.critic[0].models.critic, 'haiku');
});

// ---- mutual exclusion -----------------------------------------------------------------

test("mutual exclusion: Luna's Work refuses to start while God Mode is on the project", async () => {
  const h = harness();
  h.godMode.active = true;
  const res = await h.start();
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'god-mode-active');
  assert.match(res.message, /God Mode has a plan or run on this project/);
  assert.equal(h.stored, null);
  assert.equal(h.calls.director.length, 0);
});

test("mutual exclusion: God Mode is refused on the project while Luna's Work runs", async () => {
  const h = harness();
  const build = deferred();
  h.next.build.push(() => build.promise);
  await h.ctl.start({ projectId: 'game' });
  const blocked = h.ctl.godModeBlock('game');
  assert.equal(blocked.ok, false);
  assert.equal(blocked.error, 'lunasWorkActive');
  assert.match(blocked.message, /Luna's Work is running on this project/);
  assert.equal(h.ctl.godModeBlock('other'), null);
  assert.equal(h.ctl.isActiveOn('game'), true);

  // A second Luna's Work run is refused too.
  assert.equal((await h.ctl.start({ projectId: 'game' })).reason, 'run-active');

  h.ctl.stop();
  build.resolve(doneBuild());
  await h.settle();
  assert.equal(h.ctl.godModeBlock('game'), null, 'free again once the run ended');
});

test('start refuses an unknown project, bad models, a missing profile or pack, and a declined dialog', async () => {
  const h = harness();
  assert.equal((await h.ctl.start({ projectId: 'nope' })).reason, 'bad-project');
  assert.equal((await h.ctl.start(null)).reason, 'bad-project');
  assert.equal((await h.ctl.start({ projectId: 'game', models: { builder: 'gpt' } })).reason, 'bad-models');
  const profile = h.profile;
  h.profile = null;
  assert.equal((await h.ctl.start({ projectId: 'game' })).reason, 'no-profile');
  h.profile = profile;
  h.pack = { complete: false, missing: ['SHIP_CRITERIA.md'] };
  const pack = await h.ctl.start({ projectId: 'game' });
  assert.equal(pack.reason, 'pack-incomplete');
  assert.deepEqual(pack.missing, ['SHIP_CRITERIA.md']);
  h.pack = { complete: true };
  h.confirm = false;
  assert.equal((await h.ctl.start({ projectId: 'game' })).reason, 'declined');
  h.projects = { game: null };
  assert.equal((await h.ctl.start({ projectId: 'game' })).reason, 'no-folder');
  assert.equal(h.stored, null, 'no refused start leaves a run behind');
});

test('the confirmed commands are pinned in the run: a later settings change does not reach it', async () => {
  const h = harness();
  h.profile = { ...h.profile, startCommand: 'npm run dev', checkCommand: 'npm run check' };
  const build = deferred();
  h.next.build.push(() => build.promise);
  h.next.critic.push(shipCritic());
  await h.ctl.start({ projectId: 'game' });
  await until(() => h.calls.build.length === 1);
  assert.equal(h.confirms.length, 1);
  assert.equal(h.confirms[0].profile.startCommand, 'npm run dev');
  assert.equal(h.confirms[0].checkCommand, 'npm run check');

  // The renderer rewrites the profile mid-run.
  h.profile = { ...h.profile, startCommand: 'evil', checkCommand: 'evil' };
  h.godMode.checkCommand = 'evil';
  build.resolve(doneBuild());
  await h.settle();
  assert.equal(h.calls.build[0].checkCommand, 'npm run check');
  assert.ok(h.adapters.length >= 1);
  assert.ok(h.adapters.every((a) => a.profile.startCommand === 'npm run dev'));
  // ... and it survives a restart.
  assert.equal(restoreRun(h.stored).profile.startCommand, 'npm run dev');
  assert.equal(restoreRun(h.stored).checkCommand, 'npm run check');
});

test('resume refuses a run without a valid pinned profile (nothing confirmed to run)', () => {
  const h = harness({ stored: { id: 'lwtest1', projectId: 'game', repoPath: REPO, phase: 'launching', iteration: 1, history: [], profile: { startCommand: '' } } });
  assert.equal(h.ctl.resume(), false);
  assert.equal(h.ctl.status().stopReason, 'noProfile');
  assert.equal(h.adapters.length, 0);
});

test('a second start while the confirmation dialog is open is refused, not stacked', async () => {
  const h = harness();
  const answer = deferred();
  h.confirm = () => answer.promise;
  const first = h.ctl.start({ projectId: 'game' });
  const second = await h.ctl.start({ projectId: 'game' });
  assert.equal(second.reason, 'busy');
  assert.equal(h.confirms.length, 1);
  answer.resolve(false);
  assert.equal((await first).reason, 'declined');
  // Closed dialog: a new start may ask again.
  h.confirm = true;
  h.next.critic.push(shipCritic());
  assert.equal((await h.start()).ok, true);
});

test('every God Mode plan the run makes is remembered, so the next build may replace only those', async () => {
  const h = harness({ scores: [40] });
  h.next.build.push((o) => {
    o.onPlan('p1');
    return doneBuild();
  });
  h.next.director.push(DEFAULT, { ok: true, cards: [card(2)], model: 'opus', modelReason: 'setting' }, STOP_CARD);
  h.next.build.push((o) => {
    o.onPlan('p2');
    return doneBuild();
  });
  await h.start();
  assert.deepEqual(h.calls.build.map((b) => b.ownPlanIds), [[], ['p1']]);
  assert.deepEqual(restoreRun(h.stored).planIds, ['p1', 'p2']);
});

test('God Mode starting during the confirmation dialog still refuses the start', async () => {
  const h = harness({ deps: {} });
  h.confirm = true;
  const original = h.godMode;
  let asked = 0;
  // The dialog is open; meanwhile God Mode plans on the project.
  h.godMode = { checkCommand: 'npm test', get active() { asked += 1; return asked > 1; } };
  const res = await h.start();
  assert.equal(res.reason, 'god-mode-active');
  h.godMode = original;
});

// ---- status, events, app lifecycle -------------------------------------------------------

test('status() carries the seams later packages build on', async () => {
  const h = harness({ scores: [40, 55] });
  h.next.director.push(DEFAULT, DEFAULT, () => new Promise(() => {}));
  await h.ctl.start({ projectId: 'game' });
  await until(() => h.calls.director.length === 3);

  const s = h.ctl.status();
  assert.equal(s.active, true);
  assert.equal(s.runId, 'lwtest1');
  assert.equal(s.iteration, 3);
  assert.equal(s.phase, 'directing');
  assert.equal(s.role, 'director');
  assert.equal(s.models.director, 'opus');
  assert.equal(s.verdict, null);
  assert.equal(s.phaseStartedAt, h.clock);
  assert.equal(s.waitUntil, null);
  assert.deepEqual(s.scores, { skeleton: [{ n: 1, score: 40 }, { n: 2, score: 55 }] });
  assert.equal(s.evidenceDir, path.join(EVIDENCE, 'lunaswork-lwtest1', 'iter-2'));
});

test('subscribe: an event on every transition; unsubscribe stops them; a throwing listener is harmless', async () => {
  const h = harness();
  const seen = [];
  const off = h.ctl.subscribe((e) => seen.push(e.status.phase));
  h.ctl.subscribe(() => {
    throw new Error('bad listener');
  });
  const build = deferred();
  h.next.build.push(() => build.promise);
  await h.ctl.start({ projectId: 'game' });
  await until(() => h.calls.build.length === 1);
  assert.deepEqual(seen, ['preprod', 'directing', 'building']);
  off();
  h.next.critic.push(shipCritic());
  build.resolve(doneBuild());
  await h.settle();
  assert.equal(h.ctl.status().verdict, 'ship');
  assert.deepEqual(seen, ['preprod', 'directing', 'building']);
});

test('the app is always stopped, even when the Playtester throws', async () => {
  const h = harness();
  h.next.playtest.push(() => {
    throw new Error('playwright crashed');
  });
  await h.start();
  assert.equal(h.adapters.length, 1);
  assert.equal(h.adapters[0].stopped, 1);
  assert.equal(h.ctl.status().waitReason, 'error', 'the phase is retried later');
  assert.equal(h.ctl.status().phase, 'playtesting');
});

// ---- inconclusive playtests (lunasworkRules.playtestEnvironment) -------------------------

/** Fires the tool-down waits one by one; @returns how many there were. */
async function fireToolDownWaits(h) {
  let n = 0;
  while (h.ctl.status().waitReason === TOOL_DOWN_REASON && n <= MAX_TOOL_DOWN_PAUSES) {
    await h.fire();
    n += 1;
  }
  return n;
}

/** The error the Unity adapter throws when the game's scripts do not compile (src/lunasworkUnityEditor.js). */
const compileFailure = () => Object.assign(
  new Error("Unity could not compile the game's scripts (1 compiler error): Assets/Player.cs(12,5): error CS0246: The type 'Hitbox' could not be found - not a playtest result"),
  { code: UNITY_ENVIRONMENT_FAILURE, ok: false, environment: true, reason: 'compile-failed', errors: ["Assets/Player.cs(12,5): error CS0246: The type 'Hitbox' could not be found"] },
);

test('an app that does not start is inconclusive: the run pauses; past the tool-down cap the Critic runs, unscored', async () => {
  const notices = [];
  const h = harness({ deps: { onToolDown: [(_run, down) => notices.push(down)] } });
  h.launchFails = true;
  h.next.critic.push(shipCritic());
  h.next.director.push(DEFAULT, STOP_CARD);
  await h.start();
  assert.equal(h.ctl.status().phase, 'playtesting');
  assert.equal(await fireToolDownWaits(h), MAX_TOOL_DOWN_PAUSES);
  assert.equal(notices.length, MAX_TOOL_DOWN_PAUSES, 'a desktop notification per pause');
  assert.deepEqual([notices[0].tool, notices[0].role, notices[0].environment], ['web', 'playtester', 'adapter-start']);
  assert.equal(h.calls.playtest.length, 0);
  assert.equal(h.calls.critic[0].report.errors[0].code, 'launchFailed');
  assert.equal(h.calls.critic[0].inconclusive.reason, 'adapter-start', 'the Critic is told');
  // The SHIP pass cannot confirm without a running app.
  assert.equal(h.ctl.status().verdict, 'stop');
  assert.ok(h.adapters.every((a) => a.stopped === 1));
  const run = h.ended[0];
  assert.equal(run.history[0].score, null, 'never a 0 for the milestone');
  assert.equal(run.history[0].inconclusive.reason, 'adapter-start');
  assert.equal(run.laps[0].inconclusive.reason, 'adapter-start');
  assert.match(logText(h), /playtest inconclusive \(adapter-start\)/);
});

test('an environment failure (no compile) pauses with a notification, then plays and scores once the editor is healthy', async () => {
  const notices = [];
  const h = harness({ deps: { onToolDown: [(_run, down) => notices.push(down)] } });
  h.launchFails = compileFailure();
  h.next.director.push(DEFAULT, STOP_CARD);
  await h.start();
  assert.deepEqual([h.ctl.status().phase, h.ctl.status().waitReason], ['playtesting', TOOL_DOWN_REASON]);
  assert.equal(notices.length, 1);
  assert.equal(notices[0].environment, 'compile-failed');
  assert.match(notices[0].detail, /could not compile/);
  assert.equal(h.calls.playtest.length, 0, 'no Playtester on a broken environment');
  assert.equal(h.calls.critic.length, 0, 'nothing is scored while the run waits');
  assert.equal(h.stored.current.launch, null, 'the next try starts the app again');
  h.launchFails = false;
  await h.fire();
  assert.equal(h.calls.playtest.length, 1, 'played once healthy');
  assert.equal(h.calls.critic[0].inconclusive, undefined);
  const run = h.ended[0];
  assert.equal(run.history[0].score, 50);
  assert.equal(run.history[0].inconclusive, undefined);
  assert.equal(run.toolDownPauses, 0, 'refilled by the scored lap');
});

test('missing-script warnings before the playtest\'s own actions: the app is stopped and the run pauses until a clean start', async () => {
  const notices = [];
  const h = harness({ deps: { onToolDown: [(_run, down) => notices.push(down)] } });
  h.startConsole = [
    { level: 'error', message: 'NullReferenceException in Enemy.Update' },
    { level: 'warn', message: "The referenced script on this Behaviour (Game Object 'Player') is missing!" },
  ];
  h.next.director.push(DEFAULT, STOP_CARD);
  await h.start();
  assert.equal(h.ctl.status().waitReason, TOOL_DOWN_REASON);
  assert.equal(notices[0].environment, 'missing-scripts');
  assert.equal(h.adapters[0].stopped, 1, 'the app is stopped again');
  assert.equal(h.calls.playtest.length, 0);
  // A game error alone is the game's: it is played and scored.
  h.startConsole = [{ level: 'error', message: 'NullReferenceException in Enemy.Update' }];
  await h.fire();
  assert.equal(h.calls.playtest.length, 1);
  assert.equal(h.ended[0].history[0].score, 50);
});

test('a Playtester that played nothing (no journey, no screenshot) pauses the run instead of scoring 0', async () => {
  // Run lwmx9g2oaj: an agy Playtester without the game tools answered ok four times, scored 0, PLATEAU.
  const notices = [];
  const h = harness({ deps: { onToolDown: [(_run, down) => notices.push(down)] } });
  const untouched = (o) => ({
    ok: true, mode: o.mode, model: 'agy', modelReason: 'setting',
    report: { mode: 'explore', findings: [], scores: [], journeys: [], screens: [] },
  });
  h.next.playtest.push(untouched);
  h.next.director.push(DEFAULT, STOP_CARD);
  await h.start();
  assert.deepEqual([h.ctl.status().phase, h.ctl.status().waitReason], ['playtesting', TOOL_DOWN_REASON]);
  assert.equal(notices.length, 1);
  assert.equal(notices[0].environment, 'no-play');
  assert.equal(h.calls.critic.length, 0, 'nothing is scored while the run waits');
  assert.equal(h.stored.current.launch, null, 'the next try starts the app again');
  // Once the tools are back, the next pass plays and is scored as usual.
  await h.fire();
  assert.equal(h.calls.playtest.length, 2);
  assert.equal(h.ended[0].history[0].score, 50);
  assert.equal(h.ended[0].history[0].inconclusive, undefined);
});

test('a Playtester that played nothing past the pause ceiling is inconclusive, never a 0', async () => {
  const h = harness();
  const untouched = (o) => ({
    ok: true, mode: o.mode, model: 'agy', modelReason: 'setting',
    report: { mode: 'explore', findings: [], scores: [], journeys: [], screens: [] },
  });
  h.next.playtest.push(...Array.from({ length: 7 }, () => untouched));
  h.next.director.push(DEFAULT, STOP_CARD);
  await h.start();
  for (let i = 0; i < 6 && !h.ended.length; i += 1) await h.fire();
  const run = h.ended[0];
  assert.equal(run.toolDownPauses, 6);
  assert.equal(run.history[0].score, null, 'never a 0 for the milestone');
  assert.equal(run.history[0].inconclusive.reason, 'no-play');
  assert.match(logText(h), /playtest inconclusive \(no-play\)/);
});

test('an inconclusive iteration after a scored one is never rolled back and never scored 0', async () => {
  const cp = fakeCheckpoints();
  const todos = Array.from({ length: 4 }, (_, i) => card(i + 1));
  // Iteration 2's Critic would score 0: an environment 0, never recorded.
  const h = harness({ todos, scores: [60, 0], deps: { checkpoints: cp.dep } });
  const breakEnvironment = (o) => {
    h.launchFails = compileFailure();
    return oneCardEach(h)(o);
  };
  h.next.director.push(oneCardEach(h), breakEnvironment, STOP_CARD);
  await h.start();
  assert.equal(await fireToolDownWaits(h), MAX_TOOL_DOWN_PAUSES);
  assert.equal(cp.rollbacks.length, 0, 'no rollback for an environment failure');
  const run = h.ended[0];
  assert.deepEqual(run.history.map((r) => r.score), [60, null]);
  assert.equal(run.history[1].inconclusive.reason, 'compile-failed');
  assert.match(run.history[1].inconclusive.errors[0], /error CS0246/);
  assert.equal(run.history[1].rolledBack, false);
  assert.equal(h.todos.find((t) => t.at === 2).done, true, "the iteration's work stays");
});

test('a journey that breaks after an inconclusive iteration still rolls back to the last played one', async () => {
  const cp = fakeCheckpoints();
  const todos = Array.from({ length: 5 }, (_, i) => card(i + 1));
  const h = harness({ todos, scores: [60, 0, 60], deps: { checkpoints: cp.dep } });
  const launchFails = (fails) => (o) => {
    h.launchFails = fails;
    return oneCardEach(h)(o);
  };
  const journeyFails = () => ({
    ok: true,
    model: 'sonnet',
    modelReason: 'exploratory pass',
    report: { mode: 'explore', findings: [], scores: [], journeys: [{ name: 'j', passed: false }], screens: [] },
  });
  h.next.director.push(oneCardEach(h), launchFails(compileFailure()), launchFails(false), STOP_CARD);
  // Iteration 1 plays j green; iteration 3 breaks it, and the same-code replay agrees (not flaky).
  h.next.playtest.push(DEFAULT, journeyFails, journeyFails);
  await h.start();
  assert.equal(await fireToolDownWaits(h), MAX_TOOL_DOWN_PAUSES);
  assert.equal(cp.rollbacks.length, 1, "the unplayed lap's empty journey list is not the baseline");
  assert.deepEqual([cp.rollbacks[0].iteration, cp.rollbacks[0].toIteration, cp.rollbacks[0].reason], [3, 1, 'coreJourneyBroken']);
});

test('a Playtester that timed out pauses the run and plays again instead of scoring 0', async () => {
  const notices = [];
  const h = harness({ deps: { onToolDown: [(_run, down) => notices.push(down)] } });
  h.next.playtest.push({ ok: false, error: 'timeout' });
  h.next.director.push(DEFAULT, STOP_CARD);
  await h.start();
  assert.deepEqual([h.ctl.status().phase, h.ctl.status().waitReason], ['playtesting', TOOL_DOWN_REASON]);
  assert.equal(notices[0].environment, 'no-report');
  assert.match(notices[0].detail, /timeout/);
  assert.equal(h.calls.critic.length, 0, 'nothing is scored while the run waits');
  await h.fire();
  assert.equal(h.calls.playtest.length, 2);
  assert.equal(h.ended[0].history[0].score, 50);
});

test('a playtest without a valid report never rolls back good work', async () => {
  for (const [label, answer] of [
    ['crashed', { ok: false, error: 'crashed' }],
    ['bad output', { ok: false, error: 'badOutput' }],
    ['ok without a report', { ok: true }],
  ]) {
    const cp = fakeCheckpoints();
    const todos = Array.from({ length: 4 }, (_, i) => card(i + 1));
    // Iteration 2's Critic would score 0.
    const h = harness({ todos, scores: [60, 0], deps: { checkpoints: cp.dep } });
    h.next.director.push(oneCardEach(h), oneCardEach(h), STOP_CARD);
    h.next.playtest.push(DEFAULT, ...Array.from({ length: MAX_TOOL_DOWN_PAUSES + 1 }, () => answer));
    await h.start();
    assert.equal(await fireToolDownWaits(h), MAX_TOOL_DOWN_PAUSES, label);
    assert.equal(cp.rollbacks.length, 0, label);
    assert.deepEqual(h.ended[0].history.map((r) => r.score), [60, null], label);
    assert.equal(h.ended[0].history[1].inconclusive.reason, 'no-report', label);
  }
});

// ---- compile revert (src/lunasworkCompileRevert.js) ------------------------------------------

const MERGE_HEAD = 'c'.repeat(40);
/** A Unity build whose integration pushed a head: one merged package with its branch and touched files. */
const mergedUnityBuild = (h, touched) => tickingBuild(h, (o) => ({
  ok: true,
  planId: 'p1',
  killed: false,
  integration: { state: 'done', error: null, skipped: [], headSha: MERGE_HEAD, selfCheck: { tests: 'passed', fixups: 0, pushedIntegrationBranch: null } },
  plan: { packages: [{ id: 'pk', title: 'Player', merged: true, branch: 'luna/pk-abc12', touched, todos: o.cards.map((c) => c.text) }] },
}));

/** fakeCheckpoints plus revertMerges; `onRevert` runs on each call (e.g. the editor compiles again). */
function revertingCheckpoints(onRevert = () => {}) {
  const cp = fakeCheckpoints();
  cp.reverts = [];
  cp.dep.revertMerges = async (o) => {
    cp.reverts.push(o);
    onRevert(o);
    return { ok: true, reverted: [{ sha: 'b'.repeat(40), subject: 'merge: luna/pk-abc12 (LunaCore God Mode)' }], packages: o.packages.map((p) => p.id), missing: [], already: [] };
  };
  return cp;
}

const editorBusy = () => Object.assign(new Error('the Unity editor stayed busy after 120s - not a playtest result'), {
  code: UNITY_ENVIRONMENT_FAILURE, ok: false, environment: true, reason: 'editor-busy', errors: [],
});

test('a compile error in a file the merged package touched: its merge is reverted, its cards reopen with the errors, the playtest runs again - no pause', async () => {
  const notices = [];
  let h;
  const cp = revertingCheckpoints(() => {
    h.launchFails = false;
  });
  h = harness({ deps: { checkpoints: cp.dep, onToolDown: [(_run, down) => notices.push(down)] } });
  h.launchFails = compileFailure();
  h.next.build.push(mergedUnityBuild(h, ['Assets/Player.cs']));
  h.next.director.push(DEFAULT, STOP_CARD);
  await h.start();
  assert.equal(cp.reverts.length, 1);
  assert.deepEqual([cp.reverts[0].headSha, cp.reverts[0].packages.map((p) => p.id)], [MERGE_HEAD, ['pk']]);
  assert.equal(cp.rollbacks.length, 0, 'not the whole iteration');
  assert.equal(notices.length, 0, 'never paused');
  assert.equal(h.calls.playtest.length, 1, 'played on the reverted main');
  assert.equal(h.syncs.length, 2, 'the checkout follows the merge, then the revert');
  for (const at of [1, 2]) {
    const t = h.todos.find((c) => c.at === at);
    assert.equal(t.done, false);
    assert.equal(t.state, undefined, 'open again, not built');
    assert.match(t.details, /reverted this card's merge after iteration 1[\s\S]*- Assets\/Player\.cs:12: error CS0246: The type 'Hitbox' could not be found/);
  }
  assert.match(logText(h), /compile errors after iteration 1's merges \([^)]*\): reverted pk "Player" \(1 revert commit\(s\)\), 2 card\(s\) reopened - the playtest runs again/);
  const run = h.ended[0];
  assert.equal(run.toolDownPauses, 0);
  assert.equal(run.history[0].inconclusive, undefined, 'the replay was a real playtest');
  const saved = h.saves.find((s) => s && s.current && s.current.compileRevert);
  assert.deepEqual([saved.current.compileRevert.ok, saved.current.compileRevert.packages], [true, ['pk']]);
  assert.deepEqual(saved.current.build.closed, [], 'the reverted cards did not land');
  assert.equal(saved.current.launch, null);
});

test('the replay still does not compile: one revert, then the pause as before', async () => {
  const notices = [];
  const cp = revertingCheckpoints();
  const h = harness({ deps: { checkpoints: cp.dep, onToolDown: [(_run, down) => notices.push(down)] } });
  h.launchFails = compileFailure();
  h.next.build.push(mergedUnityBuild(h, ['Assets/Player.cs']));
  h.next.director.push(DEFAULT, STOP_CARD);
  await h.start();
  assert.equal(cp.reverts.length, 1);
  assert.deepEqual([h.ctl.status().phase, h.ctl.status().waitReason], ['playtesting', TOOL_DOWN_REASON]);
  assert.equal(notices[0].environment, 'compile-failed');
  h.launchFails = false;
  await h.fire();
  assert.equal(cp.reverts.length, 1, 'no second revert in one iteration');
  assert.equal(h.calls.playtest.length, 1);
  assert.equal(h.ended[0].toolDownPauses, 0, 'refilled by the scored lap');
});

test('a compile error with no code merged this iteration, or an editor that stays busy, pauses as before', async () => {
  const noMerge = revertingCheckpoints();
  const h1 = harness({ deps: { checkpoints: noMerge.dep } });
  h1.launchFails = compileFailure();
  h1.next.director.push(NO_CARDS, STOP_CARD);
  await h1.start();
  assert.equal(h1.ctl.status().waitReason, TOOL_DOWN_REASON);
  assert.deepEqual([noMerge.reverts.length, noMerge.rollbacks.length], [0, 0]);

  const busy = revertingCheckpoints();
  const h2 = harness({ deps: { checkpoints: busy.dep } });
  h2.launchFails = editorBusy();
  h2.next.build.push(mergedUnityBuild(h2, ['Assets/Player.cs']));
  h2.next.director.push(DEFAULT, STOP_CARD);
  await h2.start();
  assert.equal(h2.ctl.status().waitReason, TOOL_DOWN_REASON);
  assert.deepEqual([busy.reverts.length, busy.rollbacks.length], [0, 0]);
  assert.equal(h2.stored.current.merges.packages[0].branch, 'luna/pk-abc12', 'the merge is on record');
  assert.equal(h2.stored.current.compileRevert, null);
});

test('the PC is kept awake for the run and released at its end', async () => {
  const h = harness();
  const build = deferred();
  h.next.build.push(() => build.promise);
  await h.ctl.start({ projectId: 'game' });
  assert.equal(h.awake.held, 1);
  assert.equal(h.awake.released, 0);
  h.ctl.stop();
  build.resolve(doneBuild());
  await h.settle();
  assert.equal(h.awake.released, 1);
});

// ---- merged work, checkout, retries --------------------------------------------------------

/** A build that ticks its cards (God Mode does at push) and returns `result`. */
const tickingBuild = (h, result) => (o) => {
  const ats = new Set(o.cards.map((c) => c.at));
  h.todos = h.todos.map((t) => (ats.has(t.at) ? { ...t, done: true, doneAt: 1 } : t));
  return typeof result === 'function' ? result(o) : result;
};

test('landedCards: only cards of merged packages in a done integration', () => {
  const cards = [{ at: 1, text: 'one' }, { at: 2, text: 'two' }, { at: 3, text: 'three' }];
  const settled = {
    integration: { state: 'done' },
    plan: { packages: [{ merged: true, todos: ['one'] }, { merged: false, todos: ['two'] }, { merged: true, todos: ['3'] }] },
  };
  assert.deepEqual(landedCards(settled, cards), [1, 3]);
  assert.deepEqual(landedCards({ ...settled, integration: { state: 'failed' } }, cards), []);
  assert.deepEqual(landedCards(null, cards), []);
});

test('a red build counts no card as closed and reopens the ticked ones for the Director', async () => {
  const h = harness({ scores: [40] });
  h.next.build.push(tickingBuild(h, redBuild()));
  h.next.director.push(DEFAULT, STOP_CARD);
  await h.start();
  assert.deepEqual(restoreRun(h.stored).history.map((r) => [r.selfCheck, r.cardsClosed]), [['red', 0]]);
  assert.ok(h.todos.every((t) => t.done === false && !('doneAt' in t)), 'back to open');
  assert.match(logText(h), /2 card\(s\) reopened/);
});

test('a package skipped at merge: its card is reopened, the merged one stays closed', async () => {
  const h = harness({ scores: [40] });
  h.next.build.push(
    tickingBuild(h, {
      ok: true,
      integration: { state: 'done', skipped: [{ id: 'b', stage: 'verify', files: [] }] },
      plan: { packages: [{ id: 'a', merged: true, todos: ['card 1'] }, { id: 'b', merged: false, todos: ['card 2'] }] },
    }),
  );
  h.next.director.push(DEFAULT, STOP_CARD);
  await h.start();
  assert.equal(restoreRun(h.stored).history[0].cardsClosed, 1);
  assert.deepEqual(h.todos.map((t) => [t.at, t.done]), [[1, true], [2, false]]);
});

test('the checkout is fast-forwarded after every build, before the app is launched', async () => {
  const h = harness();
  h.next.critic.push(shipCritic());
  await h.start();
  assert.deepEqual(h.syncs, [{ repoPath: REPO, phase: 'building' }]);
});

// Was "a failed fast-forward is logged; the run goes on": going on launched,
// tested and scored the OLD code, so a failed sync now pauses the run.
test('a failed checkout sync pauses the run with a notification, never launches old code, and retries', async () => {
  const notices = [];
  const h = harness({ deps: { onToolDown: [(_run, down) => notices.push(down)] } });
  h.sync = { ok: false, detail: 'no fast-forward: local changes' };
  h.next.critic.push(shipCritic());
  await h.start();
  assert.deepEqual([h.ctl.status().phase, h.ctl.status().waitReason], ['launching', TOOL_DOWN_REASON]);
  assert.equal(h.adapters.length, 0, 'nothing launched on the old code');
  assert.equal(h.calls.playtest.length, 0);
  assert.equal(notices[0].tool, 'checkout');
  assert.match(logText(h), /checkout not updated: no fast-forward/);
  assert.equal(restoreRun(h.stored).checkoutStale, 'sync', 'survives a restart');
  h.sync = { ok: true };
  await h.fire();
  assert.equal(h.calls.playtest.length, 2, 'played after the sync, then the SHIP pass');
  assert.equal(h.ctl.status().verdict, 'ship');
});

test('a checkout that stays stale past the pause ceiling stops the run', async () => {
  const h = harness();
  h.sync = { ok: false, detail: 'fetch failed' };
  await h.start();
  assert.equal(await fireToolDownWaits(h), MAX_TOOL_DOWN_PAUSES);
  assert.deepEqual([h.ctl.status().verdict, h.ctl.status().stopReason], ['stop', 'checkoutNotUpdated']);
  assert.equal(h.calls.playtest.length, 0);
});

test('a rollback asks the sync to put away only what became dirty during the run', async () => {
  const cp = fakeCheckpoints();
  const todos = Array.from({ length: 4 }, (_, i) => card(i + 1));
  const asked = [];
  const h = harness({
    todos,
    scores: [60, 30],
    deps: {
      checkpoints: cp.dep,
      dirtyPaths: async () => ['mine.txt'],
      syncCheckout: async (_repo, opts) => (asked.push(opts.putAway || null), { ok: true }),
    },
  });
  h.next.director.push(oneCardEach(h), oneCardEach(h), STOP_CARD);
  await h.start();
  assert.equal(cp.rollbacks.length, 1);
  assert.deepEqual(asked.map((a) => a && a.baseline), [null, null, ['mine.txt']]);
  assert.match(asked[2].label, /lwtest1/);
});

test('a Unity run parks the editor around the checkout update and books the outcome', async () => {
  const order = [];
  const unityAdapter = (name, o) => ({
    name,
    evidenceDir: path.join(EVIDENCE, `lunaswork-${o.runId}`, `iter-${o.iteration}`),
    start: async () => ({}),
    startConsole: () => [],
    stop: async () => true,
    tools: () => ({}),
    park: async (profile) => {
      order.push(`park ${profile.scene}`);
      return { parked: true, discarded: true, skipped: null, detail: '', reopen: profile.scene };
    },
    unpark: async (state) => {
      order.push(`unpark ${state.reopen}`);
      return { reopened: true };
    },
  });
  // Like lunasworkWiring.syncCheckout: aroundChange wraps the fast-forward only when HEAD moves.
  const syncWith = (moves) => async (repoPath, opts) => {
    order.push('fetch');
    if (!moves) return { ok: true };
    return opts.aroundChange(async () => {
      order.push('fast-forward');
      return { ok: true };
    });
  };
  const unityRun = (moves) => {
    const h = harness({ deps: { createAdapter: unityAdapter, syncCheckout: syncWith(moves) } });
    h.profile = { adapter: 'unity', scene: 'Assets/Scenes/Level1.unity', readyTimeoutSec: 60, checkCommand: '' };
    h.next.critic.push(shipCritic());
    return h;
  };
  const h = unityRun(true);
  await h.start();
  assert.deepEqual(order.slice(0, 4), ['fetch', 'park Assets/Scenes/Level1.unity', 'fast-forward', 'unpark Assets/Scenes/Level1.unity']);
  assert.equal(restoreRun(h.stored).editorPark.discarded, 1);
  assert.match(logText(h), /unsaved editor changes were dropped/);
  // Nothing new on origin: no park, so no unsaved edit is dropped for nothing.
  order.length = 0;
  const idle = unityRun(false);
  await idle.start();
  assert.deepEqual(order, ['fetch']);
  assert.equal(restoreRun(idle.stored).editorPark.discarded, 0);
});

test('a web run fast-forwards the checkout without any park', async () => {
  const h = harness();
  h.next.critic.push(shipCritic());
  await h.start();
  assert.equal(h.syncs.length, 1);
  assert.deepEqual(restoreRun(h.stored).editorPark, { discarded: 0, unreachable: 0, failed: 0, last: null });
});

test('a Stop pressed during a step that ends in a wait ends the run, it does not wait first', async () => {
  for (const answer of [{ ok: true, error: 'limit', cards: [] }, () => Promise.reject(new Error('boom'))]) {
    const h = harness();
    const director = deferred();
    h.next.director.push(() => director.promise);
    await h.ctl.start({ projectId: 'game' });
    await until(() => h.calls.director.length === 1);
    h.ctl.stop();
    director.resolve(typeof answer === 'function' ? answer() : answer);
    await h.settle();
    assert.equal(h.ctl.status().verdict, 'stop');
    assert.equal(h.ctl.status().waitUntil, null);
    assert.ok(h.timers.every((t) => t.cleared));
  }
});

test('a God Mode build error is retried, and three in a row stop the run (stepFailed)', async () => {
  const h = harness();
  h.next.build.push({ ok: false, error: 'timeout' }, { ok: false, error: 'planErrors' }, DEFAULT);
  h.next.critic.push(shipCritic());
  await h.start();
  assert.equal(h.ctl.status().waitReason, 'error');
  assert.equal(restoreRun(h.stored).failures.count, 1);
  assert.equal(h.calls.critic.length, 0, 'no Playtester / Critic pass on an unchanged app');
  await h.fire();
  await h.fire();
  assert.equal(h.calls.build.length, 3);
  assert.equal(h.ctl.status().verdict, 'ship');
  assert.equal(restoreRun(h.stored).history.length, 1, 'the failed tries are not iterations');

  const h2 = harness();
  h2.next.build.push({ ok: false, error: 'noClaude' }, { ok: false, error: 'noClaude' }, { ok: false, error: 'noClaude' });
  await h2.start();
  await h2.fire();
  await h2.fire();
  assert.equal(h2.ctl.status().verdict, 'stop');
  assert.equal(h2.ctl.status().stopReason, 'stepFailed');
  assert.equal(h2.awake.released, 1);
});

test('a failed Critic is retried instead of scoring the iteration 0', async () => {
  const h = harness();
  h.next.critic.push({ ok: false, error: 'badJson', model: 'opus', modelReason: 'setting' }, shipCritic());
  await h.start();
  assert.equal(h.ctl.status().waitReason, 'error');
  assert.equal(h.stored.current.critic, null, 'nothing saved from the failed pass');
  await h.fire();
  assert.equal(h.calls.critic.length, 2);
  assert.equal(h.ctl.status().verdict, 'ship');
});

test('a step that keeps throwing ends the run instead of retrying forever', async () => {
  const h = harness();
  const boom = () => {
    throw new Error('playwright crashed');
  };
  h.next.playtest.push(boom, boom, boom);
  await h.start();
  await h.fire();
  await h.fire();
  assert.equal(h.ctl.status().verdict, 'stop');
  assert.equal(h.ctl.status().stopReason, 'stepFailed');
  assert.ok(h.adapters.every((a) => a.stopped === 1));
});

test('the SHIP confirmation pass never runs on the free providers', async () => {
  const h = harness({ settings: { models: {}, freeFallback: true, projects: {} } });
  h.next.playtest.push({ ok: false, error: 'limit' });
  h.next.critic.push(shipCritic());
  await h.start();
  assert.deepEqual(h.calls.playtest.map((c) => [c.mode, c.free]), [['explore', false], ['explore', true], ['shipConfirm', false]]);
  assert.equal(h.ctl.status().verdict, 'ship');
});

test('a limited SHIP pass waits for the reset (no free fallback for it)', async () => {
  const h = harness({ settings: { models: {}, freeFallback: true, projects: {} } });
  h.next.critic.push(shipCritic());
  h.next.playtest.push(DEFAULT, { ok: false, error: 'limit' });
  await h.start();
  assert.equal(h.ctl.status().waitReason, 'limit');
  await h.fire();
  assert.equal(h.ctl.status().verdict, 'ship');
  assert.equal(h.calls.critic.length, 1, 'the Critic is not asked again');
});

// ---- checkpoints (deps.checkpoints, src/lunasworkCheckpoint.js) ----------------------

/** A fake checkpoint dep; `rollbackAnswer` is what rollback() returns. */
function fakeCheckpoints(rollbackAnswer) {
  const cp = { tags: [], rollbacks: [] };
  cp.dep = {
    tagIteration: async (o) => {
      cp.tags.push(o);
      return { ok: true, tag: `luna-work/${o.runId}/iter-${o.iteration}`, sha: 'a'.repeat(40) };
    },
    rollback: async (o) => {
      cp.rollbacks.push(o);
      return rollbackAnswer || {
        ok: true,
        fromTag: `luna-work/${o.runId}/iter-${o.iteration}-rolled-back`,
        toTag: `luna-work/${o.runId}/iter-${o.toIteration}`,
        reverted: [{ sha: 'b'.repeat(40), subject: 'Merge package pk' }],
        cards: [99],
        decision: true,
      };
    },
  };
  return cp;
}

const oneCardEach = (h) => () => ({ ok: true, cards: [h.todos.find((t) => !t.done)], model: 'opus', modelReason: 'setting' });

test('checkpoints: a green iteration is tagged; a score drop past the margin is rolled back', async () => {
  const cp = fakeCheckpoints();
  const todos = Array.from({ length: 4 }, (_, i) => card(i + 1));
  const h = harness({ todos, scores: [60, 30], deps: { checkpoints: cp.dep } });
  h.next.director.push(oneCardEach(h), oneCardEach(h), STOP_CARD);
  await h.start();
  assert.deepEqual(cp.tags.map((t) => t.iteration), [1], 'the rolled-back iteration is not tagged');
  assert.equal(cp.rollbacks.length, 1);
  const call = cp.rollbacks[0];
  assert.equal(call.iteration, 2);
  assert.equal(call.toIteration, 1);
  assert.equal(call.reason, 'scoreDrop');
  assert.equal(call.evidence.scoreBefore, 60);
  assert.equal(call.evidence.scoreNow, 30);
  assert.deepEqual(call.evidence.cards, ['card 2']);
  // The rolled-back iteration's card is open again; iteration 1's stays done.
  assert.equal(h.todos.find((t) => t.at === 2).done, false);
  assert.equal(h.todos.find((t) => t.at === 1).done, true);
  const run = h.ended[0];
  assert.deepEqual(run.history.map((r) => r.rolledBack), [false, true]);
  assert.equal(run.laps.length, 2);
  assert.equal(run.laps[0].checkpoint.tag, 'luna-work/lwtest1/iter-1');
  assert.equal(run.laps[1].checkpoint.rollback.ok, true);
  assert.equal(run.laps[1].checkpoint.rollback.toTag, 'luna-work/lwtest1/iter-1');
  assert.match(run.laps[1].checkpoint.rollback.why, /fell from 60 to 30/);
  assert.deepEqual(run.laps[1].checkpoint.rollback.reopened, [2]);
  assert.ok(h.ctl.runLog().some((e) => /rolled back luna-work\/lwtest1\/iter-2-rolled-back -> luna-work\/lwtest1\/iter-1/.test(e.text || '')));
});

test('design pack: committed after the Critic and before the checkpoint tag; a failure is logged and the run goes on', async () => {
  const order = [];
  const cp = fakeCheckpoints();
  const orig = cp.dep.tagIteration;
  cp.dep.tagIteration = async (o) => {
    order.push('tag');
    return orig(o);
  };
  let n = 0;
  const packCommit = async (o) => {
    n += 1;
    order.push(`pack:${o.label}`);
    return n === 1 ? { ok: false, committed: true, pushed: false, files: [], error: 'pushFailed', detail: 'no remote' } : { ok: true, committed: true, pushed: true, files: ['design/PLAYTEST_LOG.md'] };
  };
  const todos = Array.from({ length: 3 }, (_, i) => card(i + 1));
  const h = harness({ todos, scores: [60, 70], deps: { checkpoints: cp.dep, packCommit } });
  h.next.director.push(oneCardEach(h), oneCardEach(h), STOP_CARD);
  await h.start();
  assert.ok(order.indexOf('pack:iteration 1 design pack') >= 0);
  assert.ok(order.indexOf('pack:iteration 1 design pack') < order.indexOf('tag'), order.join(','));
  const log = h.ctl.runLog().map((e) => e.text || '');
  assert.ok(log.some((t) => /design pack commit failed \(pushFailed: no remote\)/.test(t)));
  assert.ok(log.some((t) => /design pack committed \(1 file\(s\)\), pushed/.test(t)), 'the run carried on after the failure');
});

test("design pack: the Director's CONTRACTS.md / ASSETS.md commit lands before the build makes its worktrees", async () => {
  const commits = [];
  let h = null;
  const packCommit = async (o) => {
    commits.push({ label: o.label, repoPath: o.repoPath, builds: h.calls.build.length });
    return { ok: true, committed: true, pushed: true, files: ['design/CONTRACTS.md', 'design/ASSETS.md'] };
  };
  h = harness({ todos: Array.from({ length: 4 }, (_, i) => card(i + 1)), scores: [60, 70], deps: { packCommit } });
  const appended = () => ({ ...oneCardEach(h)(), designAppended: true });
  h.next.director.push(oneCardEach(h), appended, STOP_CARD);
  await h.start();
  assert.equal(h.calls.build.length, 2);
  const before = (n) => commits.find((c) => c.label.startsWith(`iteration ${n} `) && !c.label.endsWith('design pack'));
  // Each iteration's Director commit happens while that iteration's build has not started yet.
  assert.deepEqual(before(1), { label: 'iteration 1 contracts and assets', repoPath: REPO, builds: 0 });
  assert.deepEqual(before(2), { label: 'iteration 2 design append', repoPath: REPO, builds: 1 });
  assert.deepEqual(commits.find((c) => c.label === 'iteration 1 design pack'), { label: 'iteration 1 design pack', repoPath: REPO, builds: 1 });
  assert.ok(h.ctl.runLog().some((e) => /design pack committed \(2 file\(s\)\), pushed/.test(e.text || '')));
});

test("run-end cleanup: every build's luna/ branches are kept on the run, across a restart", async () => {
  const h = harness({ todos: Array.from({ length: 3 }, (_, i) => card(i + 1)), scores: [60, 70] });
  const built = (branch, integration = null) => (o) => ({
    ok: true,
    planId: 'p1',
    killed: false,
    integration: { state: integration ? 'failed' : 'done', error: null, skipped: [], selfCheck: { tests: 'passed', fixups: 0, pushedIntegrationBranch: integration } },
    plan: { packages: [{ id: 'pk', merged: !integration, branch, todos: o.cards.map((c) => c.text) }, { id: 'x', branch: 'not-ours' }] },
  });
  h.next.build.push(built('luna/pk-aaaaa'), built('luna/pk-bbbbb', 'luna/run-integration'));
  h.next.director.push(oneCardEach(h), oneCardEach(h), STOP_CARD);
  await h.start();
  const want = ['luna/pk-aaaaa', 'luna/pk-bbbbb', 'luna/run-integration'];
  assert.deepEqual(h.ended[0].branches, want, 'the onRunEnd snapshot carries them');
  assert.deepEqual(restoreRun(h.stored).branches, want);
  assert.deepEqual(restoreRun({ ...h.stored, branches: ['luna/ok-abcde', '../bad', 5] }).branches, ['luna/ok-abcde']);
});

test('checkpoints: only a journey that passed before rolls back; one that never passed does not', async () => {
  const cp = fakeCheckpoints();
  const h = harness({ todos: Array.from({ length: 6 }, (_, i) => card(i + 1)), scores: [50, 50, 50], deps: { checkpoints: cp.dep } });
  const journeys = (login) => (o) => ({
    ok: true,
    model: 'sonnet',
    modelReason: 'exploratory pass',
    report: { mode: o.mode, findings: [], scores: [], screens: [], journeys: [{ name: 'login', passed: login }, { name: 'export', passed: false }] },
  });
  h.next.playtest.push(journeys(true), journeys(true), journeys(false));
  h.next.director.push(DEFAULT, DEFAULT, DEFAULT, STOP_CARD);
  await h.start();
  assert.deepEqual(cp.tags.map((t) => t.iteration), [1, 2], '"export" never passed: no rollback for it');
  assert.equal(cp.rollbacks.length, 1);
  assert.equal(cp.rollbacks[0].reason, 'coreJourneyBroken');
  assert.equal(cp.rollbacks[0].toIteration, 2);
  assert.deepEqual(cp.rollbacks[0].evidence.failedJourneys.map((j) => j.name), ['login']);
});

test('checkpoints: a failed rollback keeps the iteration and its cards, and is reported', async () => {
  const cp = fakeCheckpoints({ ok: false, error: 'pushFailed', detail: 'rejected', fromTag: 'f', toTag: 't' });
  const todos = Array.from({ length: 4 }, (_, i) => card(i + 1));
  const h = harness({ todos, scores: [60, 30], deps: { checkpoints: cp.dep } });
  h.next.director.push(oneCardEach(h), oneCardEach(h), STOP_CARD);
  await h.start();
  // The next iteration waits for Mati (src/lunasworkDecisionGates.js); the default keeps the iteration.
  assert.equal(h.ctl.status().waitReason, 'rollbackFailed');
  await h.fire();
  const run = h.ended[0];
  assert.deepEqual(run.history.map((r) => r.rolledBack), [false, false]);
  assert.equal(run.laps[1].checkpoint.rollback.ok, false);
  assert.equal(run.laps[1].checkpoint.rollback.error, 'pushFailed');
  assert.equal(h.todos.find((t) => t.at === 2).done, true, 'nothing reverted, nothing reopened');
});

test('checkpoints: a red iteration is neither tagged nor rolled back', async () => {
  const cp = fakeCheckpoints();
  const h = harness({ scores: [40, 60], deps: { checkpoints: cp.dep } });
  h.next.build.push(redBuild(), redBuild());
  await h.start();
  assert.equal(h.ctl.status().verdict, 'red');
  assert.equal(cp.tags.length, 0);
  assert.equal(cp.rollbacks.length, 0);
});

test('a `stop` steer card is closed once it stopped the run', async () => {
  const stopCard = { at: 9, text: 'stop', done: false, tags: ['steer'] };
  const h = harness({ todos: [card(1), stopCard] });
  h.next.director.push({ ...STOP_CARD, cards: [card(1)] });
  await h.start();
  assert.equal(h.ctl.status().stopReason, 'steer');
  assert.equal(h.todos.find((t) => t.at === 9).done, true);
  assert.equal(h.todos.find((t) => t.at === 1).done, false);
});

// ---- hand me the wheel (C11) --------------------------------------------------------

const { parseCommitLog } = require('../src/lunasworkHandback');

const HAND_BASE = 'a'.repeat(40);

/** The hand-back deps: HEAD at the pause, Mati's commits, DECISIONS.md lines and ARCHITECTURE.md sections. */
function handbackFake(commits = []) {
  const f = { reads: [], lines: [], blocks: [], commits };
  f.deps = {
    handback: {
      head: async () => HAND_BASE,
      commits: async (repoPath, base) => {
        f.reads.push({ repoPath, base });
        return { ok: true, commits: f.commits, more: 0 };
      },
      architecture: ({ block }) => {
        f.blocks.push(block);
        return true;
      },
    },
    recordDecision: ({ line }) => {
      f.lines.push(line);
      return true;
    },
  };
  return f;
}

/** A run that asked for the wheel during its first build and got it at the end of iteration 1. */
async function handedRun(f, opts = {}) {
  const h = harness({ ...opts, deps: { ...f.deps, ...(opts.deps || {}) } });
  const build = deferred();
  h.next.build.push(() => build.promise);
  await h.ctl.start({ projectId: 'game' });
  await until(() => h.calls.build.length === 1);
  const asked = await h.ctl.handOver();
  build.resolve(doneBuild());
  await h.settle();
  return { h, asked };
}

test('hand me the wheel: the run pauses only at the end of the current iteration', async () => {
  const f = handbackFake();
  const h = harness({ deps: f.deps });
  const build = deferred();
  h.next.build.push(() => build.promise);
  await h.ctl.start({ projectId: 'game' });
  await until(() => h.calls.build.length === 1);

  const res = await h.ctl.handOver();
  assert.equal(res.ok, true);
  assert.equal(res.status.wheel, 'requested');
  assert.equal(h.ctl.status().phase, 'building', 'the build is not cut off');
  assert.equal(h.stored.handRequested, true, 'the request is persisted');
  assert.ok(h.events.some((e) => e.type === 'wheel'));

  build.resolve(doneBuild());
  await h.settle();
  const s = h.ctl.status();
  assert.equal(s.active, true);
  assert.equal(s.phase, 'handed');
  assert.equal(s.wheel, 'handed');
  assert.equal(s.role, null);
  assert.equal(s.iteration, 2, 'iteration 1 ended; the run waits before iteration 2');
  assert.equal(s.handedAt, h.clock);
  assert.equal(s.feedback.wheel, 'handed', 'the phone sees it too');
  // The rest of iteration 1 ran: launch, Playtester, Critic - then nothing more.
  assert.equal(h.calls.playtest.length, 1);
  assert.equal(h.calls.critic.length, 1);
  assert.equal(h.calls.director.length, 1);
  assert.equal(h.ctl.status().scores.skeleton.length, 1, 'iteration 1 was scored');
  assert.ok(h.adapters.every((a) => a.stopped >= a.started), 'the app under test is stopped');
  assert.equal(h.stored.phase, 'handed');
  assert.equal(h.stored.handBase, HAND_BASE, "main's commit at the pause is kept");
  assert.equal(h.stored.handRequested, false);
  assert.match(logText(h), /wheel handed to Mati before iteration 2, main at aaaaaaa/);
});

test('while handed no builder runs; decision deadlines still take their default', async () => {
  const f = handbackFake();
  const { h } = await handedRun(f);
  assert.equal(h.ctl.status().phase, 'handed');
  const builds = h.calls.build.length;
  const directors = h.calls.director.length;

  const asked = h.ctl.ask({ question: 'Add lodash?', options: ['approve', 'reject'], defaultAnswer: 'approve', deadlineMs: HOUR });
  assert.equal(asked.ok, true);
  assert.equal(h.ctl.status().pendingDecisions.length, 1);
  await h.fire();
  assert.equal(h.ctl.status().pendingDecisions.length, 0, 'the deadline ticked while handed');
  assert.ok(f.lines.some((l) => /Add lodash/.test(l) && /default after deadline/.test(l)));

  // Nothing ran: no Director, no builder, and the run is still Mati's.
  assert.equal(h.calls.build.length, builds);
  assert.equal(h.calls.director.length, directors);
  assert.equal(h.ctl.status().phase, 'handed');
  assert.equal(h.timers.filter((t) => !t.cleared).length, 0, 'no step timer either');
});

test('a run waiting on a usage limit before its Director is handed at once; the wait keeps ticking', async () => {
  const f = handbackFake();
  const h = harness({ deps: f.deps });
  h.next.director.push({ ok: true, error: 'limit', cards: [] });
  await h.start();
  assert.equal(h.ctl.status().waitReason, 'limit');

  const res = await h.ctl.handOver();
  assert.equal(res.status.phase, 'handed', 'no iteration was under way');
  assert.equal(res.status.waitUntil, START_CLOCK + HOUR, 'the usage-limit wait is kept');

  await h.fire();
  assert.equal(h.ctl.status().phase, 'handed');
  assert.equal(h.ctl.status().waitUntil, null, 'the reset passed while Mati had the wheel');
  assert.equal(h.calls.director.length, 1, 'and nothing ran at the reset');

  await h.ctl.handBack();
  await h.settle();
  assert.ok(h.calls.director.length >= 2, 'the run goes on from directing');
  assert.equal(h.calls.director[1].iteration, 1, 'the same iteration, it never started');
});

test('a hand-back while the usage-limit wait is still on waits for the reset first', async () => {
  const f = handbackFake();
  const h = harness({ deps: f.deps });
  h.next.director.push({ ok: true, error: 'limit', cards: [] });
  await h.start();
  await h.ctl.handOver();
  await h.ctl.handBack();
  await h.settle();
  const s = h.ctl.status();
  assert.equal(s.phase, 'directing');
  assert.equal(s.waitUntil, START_CLOCK + HOUR);
  assert.equal(h.calls.director.length, 1, 'nothing before the reset');
  await h.fire();
  assert.ok(h.calls.director.length >= 2);
});

test("hand-back: the Critic turns Mati's commits into DECISIONS.md entries and the run continues from directing", async () => {
  const log = [
    `\x1e${'b'.repeat(40)}\x1fFix the header size`,
    '',
    '3\t1\tsrc/Header.tsx',
    '-\t-\tpublic/logo.png',
    `\x1e${'c'.repeat(40)}\x1fAdd PDF export`,
    '',
    '120\t0\tsrc/export/pdf.ts',
  ].join('\n');
  const f = handbackFake(parseCommitLog(log));
  const { h } = await handedRun(f);
  assert.equal(h.ctl.status().phase, 'handed');
  h.clock += HOUR;
  const syncsBefore = h.syncs.length;

  const res = await h.ctl.handBack();
  assert.equal(res.ok, true);
  assert.deepEqual(f.reads, [{ repoPath: REPO, base: HAND_BASE }], 'every commit since the pause');
  const date = new Date(h.clock).toISOString().slice(0, 10);
  assert.deepEqual(f.lines, [
    `- Mati changed "Fix the header size" by hand (bbbbbbb; 2 files: src/Header.tsx, public/logo.png; +3 -1), hand-back ${date}`,
    `- Mati changed "Add PDF export" by hand (ccccccc; 1 file: src/export/pdf.ts; +120 -0), hand-back ${date}`,
  ]);
  assert.equal(f.blocks.length, 1, 'ARCHITECTURE.md gets one section');
  assert.match(f.blocks[0], /^## Manual changes \(hand-back .+, before iteration 2\)/);
  assert.match(f.blocks[0], /bbbbbbb Fix the header size/);
  assert.match(f.blocks[0], /Files touched: src\/Header\.tsx, public\/logo\.png, src\/export\/pdf\.ts/);
  assert.equal(h.syncs.length, syncsBefore + 1, 'main is fast-forwarded first');
  assert.match(logText(h), /hand-back: 2 manual commit\(s\) read, 2 recorded in DECISIONS\.md/);

  await h.settle();
  assert.equal(h.calls.director[1].iteration, 2, 'the run goes on from directing at iteration 2');
  assert.equal(h.ctl.status().wheel, 'running');
  assert.equal(h.stored.handBase, null);
});

test('the wheel request can be withdrawn before the pause; refusals are plain', async () => {
  const f = handbackFake();
  const h = harness({ deps: f.deps });
  const build = deferred();
  h.next.build.push(() => build.promise);
  await h.ctl.start({ projectId: 'game' });
  await until(() => h.calls.build.length === 1);

  assert.equal((await h.ctl.handBack()).reason, 'notHanded');
  assert.equal((await h.ctl.handOver({ runId: 'lwother' })).reason, 'otherRun');
  assert.equal((await h.ctl.handOver({ runId: 'lwtest1' })).ok, true);
  assert.equal((await h.ctl.handOver()).ok, true, 'asking twice is harmless');
  const back = await h.ctl.handBack();
  assert.equal(back.ok, true);
  assert.equal(back.status.wheel, 'running', 'withdrawn');

  build.resolve(doneBuild());
  await until(() => h.calls.director.length >= 2);
  assert.notEqual(h.ctl.status().phase, 'handed', 'the run went straight on');
  h.ctl.stop();
  await h.settle();
  assert.equal((await h.ctl.handOver()).reason, 'no-run');
});

test('a Stop while handed ends the run at once; the wheel is refused while stopping', async () => {
  const { h } = await handedRun(handbackFake());
  assert.equal((await h.ctl.handOver()).reason, 'handed');
  h.ctl.stop();
  assert.equal(h.ctl.status().verdict, 'stop');
  assert.equal(h.ctl.status().active, false);
  assert.equal(h.ended.length, 1);

  const h2 = harness();
  const build = deferred();
  h2.next.build.push(() => build.promise);
  await h2.ctl.start({ projectId: 'game' });
  await until(() => h2.calls.build.length === 1);
  h2.ctl.stop();
  assert.equal((await h2.ctl.handOver()).reason, 'stopping');
  build.resolve(doneBuild());
  await h2.settle();
});

test('resume while handed stays handed; a hand-back cut off by a restart is done again', async () => {
  const f = handbackFake([{ sha: 'd'.repeat(40), subject: 'Rename the store', files: [], added: 0, deleted: 0 }]);
  const { h } = await handedRun(f);
  const stored = clone(h.stored);

  const after = harness({ stored, deps: f.deps });
  assert.equal(after.ctl.resume(), true);
  await after.settle();
  assert.equal(after.ctl.status().phase, 'handed');
  assert.equal(after.calls.director.length + after.calls.build.length, 0, 'nothing runs after the restart');

  const cut = harness({ stored: { ...stored, handBackRequested: true }, deps: f.deps });
  assert.equal(cut.ctl.resume(), true);
  await until(() => cut.calls.director.length > 0);
  assert.equal(cut.calls.director[0].iteration, 2);
  const date = new Date(cut.clock).toISOString().slice(0, 10);
  assert.deepEqual(f.lines, [`- Mati changed "Rename the store" by hand (ddddddd; no file changes), hand-back ${date}`]);
  await cut.settle();
});

test('restoreRun keeps the wheel fields only where they make sense', () => {
  const h = harness();
  const base = { id: 'lwtest1', projectId: 'game', repoPath: REPO, models: DEFAULT_MODELS, history: [], iteration: 2, profile: h.profile, startedAt: 1 };
  const handed = restoreRun({ ...base, phase: 'handed', handedAt: 5, handBase: HAND_BASE, handBackRequested: true, wheelSeq: 9 });
  assert.equal(handed.phase, 'handed');
  assert.equal(handed.handBase, HAND_BASE);
  assert.equal(handed.handBackRequested, true);
  assert.equal(handed.wheelSeq, 9);
  const building = restoreRun({ ...base, phase: 'building', handRequested: true, handBase: HAND_BASE, handedAt: 5 });
  assert.equal(building.handRequested, true);
  assert.equal(building.handBase, null);
  assert.equal(building.handedAt, null);
  assert.equal(restoreRun({ ...base, phase: 'handed', handBase: 'not-a-sha' }).handBase, null);
  assert.equal(restoreRun({ ...base, phase: 'done', handRequested: true }).handRequested, false);
});

test('phone wheel actions: only the newest of this run counts, once', async () => {
  const h = harness();
  const build = deferred();
  h.next.build.push(() => build.promise);
  await h.ctl.start({ projectId: 'game' });
  await until(() => h.calls.build.length === 1);

  const list = [
    { id: 3, runId: 'lwtest1', action: 'back' },
    { id: 5, runId: 'lwtest1', action: 'hand' },
    { id: 9, runId: 'lwother', action: 'back' },
    { id: 11, runId: 'lwtest1', action: 'drive' },
  ];
  assert.equal(await h.ctl.applyWheel(list), true);
  assert.equal(h.ctl.status().wheel, 'requested');
  assert.equal(h.stored.wheelSeq, 5);
  assert.equal(await h.ctl.applyWheel(list), false, 'never applied twice');
  assert.equal(await h.ctl.applyWheel([{ id: 6, runId: 'lwtest1', action: 'back' }]), true);
  assert.equal(h.ctl.status().wheel, 'running');
  assert.equal(await h.ctl.applyWheel([{ id: 7, runId: 'lwtest1', action: 'back' }]), false);
  assert.match(logText(h), /wheel back from the phone refused \(notHanded\)/);
  assert.equal(await h.ctl.applyWheel('nope'), false);
  build.resolve(doneBuild());
  await h.settle();
});

test('a Stop pressed while the run is being handed over wins: the run ends, it is not left handed', async () => {
  const f = handbackFake();
  const head = deferred();
  const h = harness({ deps: { ...f.deps, handback: { ...f.deps.handback, head: () => head.promise } } });
  const build = deferred();
  h.next.build.push(() => build.promise);
  await h.ctl.start({ projectId: 'game' });
  await until(() => h.calls.build.length === 1);
  await h.ctl.handOver();
  build.resolve(doneBuild());
  await until(() => h.calls.critic.length === 1);
  await tick();

  h.ctl.stop();
  head.resolve(HAND_BASE);
  await h.settle();
  assert.equal(h.ctl.status().active, false);
  assert.equal(h.ctl.status().verdict, 'stop');
  assert.equal(h.ended.length, 1);
});

test('the wait timer firing while a waiting run is handed over does not start the Director', async () => {
  const f = handbackFake();
  const head = deferred();
  const h = harness({ deps: { ...f.deps, handback: { ...f.deps.handback, head: () => head.promise } } });
  h.next.director.push({ ok: true, error: 'limit', cards: [] });
  await h.start();
  const handing = h.ctl.handOver();
  await h.fire();
  head.resolve(HAND_BASE);
  const res = await handing;
  await h.settle();
  assert.equal(res.status.phase, 'handed');
  assert.equal(h.calls.director.length, 1, 'no Director while the wheel was being handed over');
});

test('a wheel request withdrawn while the hand-over is under way is honoured: the run goes on', async () => {
  const f = handbackFake();
  const head = deferred();
  const h = harness({ deps: { ...f.deps, handback: { ...f.deps.handback, head: () => head.promise } } });
  const build = deferred();
  h.next.build.push(() => build.promise);
  await h.ctl.start({ projectId: 'game' });
  await until(() => h.calls.build.length === 1);
  await h.ctl.handOver();
  build.resolve(doneBuild());
  await until(() => h.calls.critic.length === 1);
  await tick();

  assert.equal((await h.ctl.handBack()).ok, true, 'withdrawn');
  head.resolve(HAND_BASE);
  await until(() => h.calls.director.length >= 2);
  assert.notEqual(h.ctl.status().phase, 'handed');
  h.ctl.stop();
  await h.settle();
});

test('a Stop during an at-once hand-over whose wait timer already fired still ends the run', async () => {
  const f = handbackFake();
  const head = deferred();
  const h = harness({ deps: { ...f.deps, handback: { ...f.deps.handback, head: () => head.promise } } });
  h.next.director.push({ ok: true, error: 'limit', cards: [] });
  await h.start();
  const handing = h.ctl.handOver();
  await h.fire();
  h.ctl.stop();
  head.resolve(HAND_BASE);
  await handing;
  await h.settle();
  assert.equal(h.ctl.status().active, false);
  assert.equal(h.ctl.status().verdict, 'stop');
  assert.equal(h.ctl.status().wheel, 'running');
});

test('a phone wheel unit from far in the future is ignored and does not block later taps', async () => {
  const h = harness();
  const build = deferred();
  h.next.build.push(() => build.promise);
  await h.ctl.start({ projectId: 'game' });
  await until(() => h.calls.build.length === 1);
  assert.equal(await h.ctl.applyWheel([{ id: Number.MAX_SAFE_INTEGER, runId: 'lwtest1', action: 'hand' }]), false);
  assert.equal(h.stored.wheelSeq, 0);
  assert.equal(await h.ctl.applyWheel([{ id: h.clock, runId: 'lwtest1', action: 'hand' }]), true);
  build.resolve(doneBuild());
  await h.settle();
});

// ---- loop hooks: graph refresh, i18n, Lighthouse, reviews, second opinion ----------------

/** Fake loop-hook deps; `over.<dep>` replaces a default answer (a function of the call's opts). */
function hookFakes(over = {}) {
  const calls = { refreshGraph: [], reviews: [], secondOpinion: [], i18n: [], lighthouse: [] };
  const answers = {
    refreshGraph: () => ({ ok: true, committed: true, notes: [] }),
    reviews: () => ({ due: [], cards: [], notes: [] }),
    // null: no CLI order set, the second opinion is off.
    secondOpinion: () => null,
    i18n: () => ({ cards: [], notes: [] }),
    lighthouse: () => ({ results: [], notes: [] }),
    ...over,
  };
  const deps = Object.fromEntries(Object.keys(calls).map((k) => [k, async (o) => {
    calls[k].push(clone(o));
    return answers[k](o, calls[k].length);
  }]));
  return { calls, deps };
}

const lapNotes = (h, n) => (h.stored.laps.find((l) => l.n === n) || { notes: [] }).notes;
const cardOf = (text, extra = {}) => ({ kind: 'feel', severity: 'medium', text, details: 'why', acceptance: ['it is fixed'], files: [], ...extra });
const gateCritic = (extra = {}) => ({
  ok: true,
  verdict: 'continue',
  model: 'opus',
  modelReason: 'milestone gate',
  milestone: { name: 'skeleton', passed: true, score: 90 },
  next: 'core',
  allPassed: false,
  ...extra,
});
const lighthouseResults = (performance) => [{
  route: 'http://localhost:3000/',
  device: 'desktop',
  scores: { performance, accessibility: 95, bestPractices: 95, seo: 95 },
  reportPath: path.join(EVIDENCE, 'lh.json'),
}];

test('LW 2.23: the code graph is refreshed after every merge, never after an empty or red build', async () => {
  const f = hookFakes();
  const h = harness({ deps: f.deps, todos: [card(1), card(2), card(3)] });
  h.next.director.push(
    { ok: true, cards: [card(1), card(2)], model: 'opus', modelReason: 'setting' },
    { ok: true, cards: [card(3)], model: 'opus', modelReason: 'setting' },
    NO_CARDS,
    STOP_CARD,
  );
  h.next.build.push(DEFAULT, redBuild());
  await h.start();

  assert.equal(h.ctl.status().verdict, 'stop');
  assert.deepEqual(f.calls.refreshGraph, [{ repoPath: REPO, runId: 'lwtest1', iteration: 1 }], 'only the merged iteration');
  assert.equal(f.calls.i18n.length, 1, 'the i18n check follows the same merge');
  assert.match(logText(h), /code graph refreshed, codemaps committed/);
});

test('LW 2.23: a failing graph refresh is a note in the run report; the run goes on', async () => {
  const f = hookFakes({
    refreshGraph: (o, nth) => {
      if (nth === 1) throw new Error('index server down');
      return { ok: false, notes: ['code graph not re-indexed (cli): no such repo'] };
    },
  });
  const h = harness({ deps: f.deps, todos: [card(1), card(2), card(3)] });
  h.next.director.push(DEFAULT, { ok: true, cards: [card(3)], model: 'opus', modelReason: 'setting' }, STOP_CARD);
  await h.start();

  assert.equal(h.ctl.status().verdict, 'stop');
  assert.equal(h.stored.stopReason, 'steer', 'not stepFailed: the refresh never failed a step');
  assert.equal(h.calls.critic.length, 2, 'both iterations went on to the Critic');
  assert.deepEqual(lapNotes(h, 1), ['graph refresh failed: index server down']);
  assert.deepEqual(lapNotes(h, 2), ['code graph not re-indexed (cli): no such repo']);
});

test('i18n: after a merge only the missing-keys card is filed, and never twice while it is open', async () => {
  const missing = cardOf('translation keys', { kind: 'bug', extraTags: ['i18n'] });
  const hardcoded = cardOf('2 UI string(s) hard-coded instead of translated', { kind: 'missing', severity: 'low' });
  const f = hookFakes({
    i18n: (o, nth) => ({ cards: [{ ...missing, text: `${nth + 2} translation key(s) missing or empty in pl/en` }, hardcoded], notes: [] }),
  });
  const h = harness({ deps: f.deps, todos: [card(1), card(2), card(3)] });
  h.next.director.push(DEFAULT, { ok: true, cards: [card(3)], model: 'opus', modelReason: 'setting' }, STOP_CARD);
  await h.start();

  assert.equal(f.calls.i18n.length, 2);
  const filed = h.todos.filter((t) => /translation key|hard-coded/.test(t.text));
  assert.equal(filed.length, 1, 'one card for the missing keys, the heuristic card left out');
  assert.equal(filed[0].text, '3 translation key(s) missing or empty in pl/en');
  assert.ok(filed[0].tags.includes('i18n') && filed[0].tags.includes('run:lwtest1'));
});

test('reviews: a failing reviewer never stops the run; review cards go to the to-do list', async () => {
  const reviewCard = cardOf('Validate the quote id in the export handler', { kind: 'bug', severity: 'high', extraTags: ['review:security'] });
  const f = hookFakes({
    reviews: (o, nth) => {
      if (nth === 1) throw new Error('reviewer crashed');
      return { due: ['security'], cards: [reviewCard], notes: ['performance review failed: timeout'] };
    },
  });
  const h = harness({ deps: f.deps, todos: [card(1), card(2), card(3)] });
  h.next.director.push(DEFAULT, { ok: true, cards: [card(3)], model: 'opus', modelReason: 'setting' }, STOP_CARD);
  await h.start();

  assert.equal(h.ctl.status().verdict, 'stop');
  assert.equal(h.stored.stopReason, 'steer');
  assert.deepEqual(f.calls.reviews.map((c) => [c.iteration, c.isGate]), [[1, false], [2, false]]);
  assert.deepEqual(lapNotes(h, 1), ['reviews failed: reviewer crashed']);
  assert.deepEqual(lapNotes(h, 2), ['performance review failed: timeout']);
  const filed = h.todos.find((t) => t.text === 'Validate the quote id in the export handler');
  assert.ok(filed, 'the review card is filed');
  assert.ok(filed.tags.includes('review:security') && filed.tags.includes('kind:bug') && filed.tags.includes('run:lwtest1'));
});

test('reviews run at a milestone gate with isGate (the cleanup review is due)', async () => {
  const f = hookFakes();
  const h = harness({ deps: f.deps });
  h.next.critic.push(gateCritic());
  h.next.director.push(DEFAULT, STOP_CARD);
  await h.start();
  assert.deepEqual(f.calls.reviews.map((c) => [c.iteration, c.isGate]), [[1, true]]);
});

test('second opinion: a disagreement at a gate keeps it closed until Mati opens it', async () => {
  const milestones = [];
  const f = hookFakes({
    secondOpinion: () => ({
      skipped: false, ok: true, cli: 'codex', verdict: 'continue', warnings: [], notes: [],
      cards: [cardOf('The quote total ignores VAT', { kind: 'bug', severity: 'high' })],
    }),
  });
  const h = harness({ deps: { ...f.deps, onMilestone: [(run, ctx) => milestones.push(ctx.milestone)] } });
  h.next.critic.push(gateCritic());
  const director = deferred();
  h.next.director.push(DEFAULT, () => director.promise);
  await h.ctl.start({ projectId: 'game' });
  await until(() => h.calls.director.length === 2);

  assert.equal(f.calls.secondOpinion.length, 1);
  assert.equal(f.calls.secondOpinion[0].isGate, true);
  assert.equal(h.ctl.status().milestone, 'skeleton', 'the gate stays closed');
  assert.deepEqual(milestones, [], 'no milestone email for a held gate');
  const hold = h.stored.gateHold;
  assert.equal(hold.milestone, 'skeleton');
  assert.equal(hold.reason, 'blockingFindings');
  assert.equal(hold.cli, 'codex');
  const pending = h.ctl.status().pendingDecisions;
  assert.equal(pending.length, 1);
  assert.equal(pending[0].id, hold.decisionId);
  assert.match(pending[0].question, /second opinion \(codex\) disagrees .* skeleton gate/);
  const filed = h.todos.find((t) => t.text === 'The quote total ignores VAT');
  assert.ok(filed && filed.tags.includes('second-opinion'), 'its new finding is merged into the cards');
  assert.ok(lapNotes(h, 1).some((n) => /gate skeleton held: the second opinion \(codex\) disagrees/.test(n)));

  assert.equal(h.ctl.answer({ id: hold.decisionId, answer: 'approve' }).ok, true);
  assert.equal(h.stored.gateHold, null);
  assert.equal(h.ctl.status().milestone, 'core', 'Mati opened the gate');
  assert.deepEqual(milestones, ['skeleton']);
  director.resolve(STOP_CARD);
  await h.settle();
});

test('second opinion: the next Critic resolves a held gate; it is not asked again on that pass', async () => {
  const f = hookFakes({
    secondOpinion: () => ({ skipped: false, ok: true, cli: 'gemini', verdict: 'ship', cards: [], warnings: [], notes: [] }),
  });
  const h = harness({ deps: f.deps });
  h.next.critic.push(gateCritic(), gateCritic());
  h.next.director.push(DEFAULT, NO_CARDS, STOP_CARD);
  await h.start();

  assert.equal(f.calls.secondOpinion.length, 1, 'only the first gate pass asked the second opinion');
  assert.equal(h.stored.gateHold, null);
  assert.equal(h.ctl.status().milestone, 'core', 'the next Critic passed the gate');
  assert.ok(lapNotes(h, 1).some((n) => /held: the second opinion \(gemini\) disagrees \(verdict\)/.test(n)));
  assert.deepEqual(lapNotes(h, 2), ['gate skeleton hold resolved by the Critic: passed']);
});

test('second opinion: a missing CLI is a report note and the Critic alone opens the gate', async () => {
  const f = hookFakes({
    secondOpinion: () => ({ skipped: true, note: 'second opinion skipped: codex not installed, gemini not logged in' }),
  });
  const h = harness({ deps: f.deps });
  h.next.critic.push(gateCritic());
  h.next.director.push(DEFAULT, STOP_CARD);
  await h.start();
  assert.equal(h.ctl.status().milestone, 'core');
  assert.equal(h.stored.gateHold, null);
  assert.deepEqual(lapNotes(h, 1), ['second opinion skipped: codex not installed, gemini not logged in']);
});

test('second opinion is not asked when the Critic does not pass a gate', async () => {
  const f = hookFakes();
  const h = harness({ deps: f.deps });
  h.next.director.push(DEFAULT, STOP_CARD);
  await h.start();
  assert.equal(f.calls.secondOpinion.length, 0);
});

test('Lighthouse: every iteration after launch, results kept with the run, a breach filed once', async () => {
  const f = hookFakes({
    lighthouse: (o, nth) => ({ results: lighthouseResults([95, 60, 55][nth - 1]), notes: [], budgets: { performance: 80 } }),
  });
  const h = harness({ deps: f.deps, scores: [10, 20, 30, 40] });
  h.next.director.push(DEFAULT, NO_CARDS, NO_CARDS, STOP_CARD);
  await h.start();

  assert.equal(h.ctl.status().verdict, 'stop');
  assert.deepEqual(f.calls.lighthouse.map((c) => [c.iteration, c.url, c.projectId]), [
    [1, 'http://localhost:3000', 'game'], [2, 'http://localhost:3000', 'game'], [3, 'http://localhost:3000', 'game'],
  ]);
  assert.deepEqual(h.stored.lighthouse.map((e) => [e.iteration, e.results[0].scores.performance]), [[1, 95], [2, 60], [3, 55]]);
  const breaches = h.todos.filter((t) => /^Performance \d+ on http:\/\/localhost:3000\/ is below its budget of 80$/.test(t.text));
  assert.equal(breaches.length, 1, 'the same breach is not filed again while its card is open');
  assert.ok(breaches[0].tags.includes('lighthouse'));
  // Persisted: a restart keeps the trend.
  assert.equal(restoreRun(clone(h.stored)).lighthouse.length, 3);
});

test('Lighthouse is skipped when the app did not start, and a failure never stops the run', async () => {
  const f = hookFakes({
    lighthouse: () => {
      throw new Error('chrome-devtools gone');
    },
  });
  const h = harness({ deps: f.deps });
  h.next.director.push(DEFAULT, STOP_CARD);
  await h.start();
  assert.equal(h.ctl.status().verdict, 'stop');
  assert.deepEqual(lapNotes(h, 1), ['lighthouse failed: chrome-devtools gone']);

  const g = hookFakes();
  const h2 = harness({ deps: g.deps });
  h2.launchFails = true;
  h2.next.director.push(DEFAULT, STOP_CARD);
  await h2.start();
  assert.equal(g.calls.lighthouse.length, 0);
});

test('loop hooks after a restart in critiquing: reviews and the second opinion are not run twice', async () => {
  const f = hookFakes({ secondOpinion: () => ({ skipped: true, note: 'second opinion skipped: x' }) });
  const h = harness({ deps: f.deps });
  h.next.critic.push(gateCritic());
  h.next.director.push(DEFAULT, STOP_CARD);
  await h.start();
  const saved = h.saves.find((s) => s.phase === 'critiquing' && s.current.hooks && s.current.hooks.reviewed);
  assert.ok(saved, 'the hooks are saved as done with the Critic');

  const g = hookFakes();
  const again = harness({ deps: g.deps, stored: saved });
  again.next.director.push(STOP_CARD);
  assert.equal(again.ctl.resume(), true);
  await again.settle();
  assert.equal(g.calls.reviews.length, 0);
  assert.equal(g.calls.secondOpinion.length, 0);
  assert.equal(again.calls.critic.length, 0, 'the saved Critic stands');
});

test('second opinion: Mati opening a held gate while its iteration is still ending opens it as it ends', async () => {
  const milestones = [];
  const f = hookFakes({
    secondOpinion: () => ({ skipped: false, ok: true, cli: 'codex', verdict: 'ship', cards: [], warnings: [], notes: [] }),
  });
  const tag = deferred();
  const checkpoints = { tagIteration: () => tag.promise, rollback: async () => ({ ok: false, error: 'unused' }) };
  const h = harness({ deps: { ...f.deps, checkpoints, onMilestone: [(run, ctx) => milestones.push(ctx.milestone)] } });
  h.next.critic.push(gateCritic());
  h.next.director.push(DEFAULT, STOP_CARD);
  await h.ctl.start({ projectId: 'game' });
  await until(() => !!(h.stored.gateHold && h.stored.phase === 'critiquing' && h.stored.current.hooks && h.stored.current.hooks.reviewed));

  // The checkpoint tag is still being pushed: endIteration has not finished.
  assert.equal(h.ctl.answer({ id: h.stored.gateHold.decisionId, answer: 'approve' }).ok, true);
  assert.equal(h.stored.gateHold.approved, true);
  assert.deepEqual(milestones, [], 'not yet: the iteration opens it as it ends');
  tag.resolve({ ok: true, tag: 'luna-work/lwtest1/iter-1' });
  await h.settle();

  assert.equal(h.stored.gateHold, null);
  assert.equal(h.ctl.status().milestone, 'core', 'the approval was not lost to endIteration');
  assert.deepEqual(milestones, ['skeleton'], 'one milestone email');
});

test('a restart right after the gate was held keeps it held (the hold is not taken for the next Critic)', async () => {
  const f = hookFakes({
    secondOpinion: () => ({ skipped: false, ok: true, cli: 'codex', verdict: 'ship', cards: [], warnings: [], notes: [] }),
  });
  const h = harness({ deps: f.deps });
  h.next.critic.push(gateCritic());
  h.next.director.push(DEFAULT, STOP_CARD);
  await h.start();
  const saved = h.saves.find((s) => s.phase === 'critiquing' && s.gateHold && !(s.current.hooks && s.current.hooks.reviewed));
  assert.ok(saved, 'a save with the hold but the hooks not done yet');

  const g = hookFakes();
  const again = harness({ deps: g.deps, stored: saved });
  again.next.director.push(STOP_CARD);
  assert.equal(again.ctl.resume(), true);
  await again.settle();
  assert.equal(g.calls.secondOpinion.length, 0);
  assert.equal(again.ctl.status().milestone, 'skeleton', 'still held');
  assert.equal(again.stored.gateHold.milestone, 'skeleton');
});

// ---- LW 2.22a: the docs iteration at SHIP --------------------------------------------------

const DOCS_TEXTS = [
  'Docs: README.md - what it is, install, run, test, deploy',
  'Docs: docs/USER_GUIDE.md - one section per key screen',
  'Release: version bump and the CHANGELOG.md section for vX.Y.Z',
].sort();
const RELEASED = { ok: true, tag: 'v1.1.0', url: 'https://example.invalid/amsteel/releases/v1.1.0' };

/** deps.shipDocs fakes; `order` records each step and whether the run had ended by then. */
function shipDocsFake(over = {}) {
  const sd = { order: [], h: null };
  const ended = () => (sd.h ? sd.h.ended.length : -1);
  sd.deps = {
    prepare: async () => {
      sd.order.push(`prepare (ended ${ended()})`);
      return { ok: true, committed: true };
    },
    cards: async (o) => {
      sd.order.push(`cards (ended ${ended()})`);
      return over.cards ? over.cards(o) : docsCards({ screens: [] });
    },
    release: async () => {
      sd.order.push(`release (ended ${ended()})`);
      return RELEASED;
    },
  };
  return sd;
}

function docsHarness(over = {}) {
  const sd = shipDocsFake(over);
  const h = harness({ deps: { shipDocs: sd.deps } });
  sd.h = h;
  h.next.critic.push(shipCritic());
  return { h, sd };
}

const textsOf = (cards) => cards.map((c) => c.text).sort();

test('SHIP runs the docs iteration (README, USER_GUIDE, release) before the run ends', async () => {
  const { h, sd } = docsHarness();
  await h.start();

  const status = h.ctl.status();
  assert.equal(status.phase, 'done');
  assert.equal(status.verdict, 'ship');
  assert.equal(status.iteration, 2, 'the docs iteration is iteration n + 1');
  assert.equal(h.calls.build.length, 2);
  assert.deepEqual(textsOf(h.calls.build[0].cards), ['card 1', 'card 2']);
  assert.equal(h.calls.build[1].iteration, 2);
  assert.deepEqual(textsOf(h.calls.build[1].cards), DOCS_TEXTS);
  // The builder brief rides on the docs cards too.
  assert.ok(h.calls.build[1].cards.every((c) => /CHANGELOG\.md/.test(c.details)));
  assert.deepEqual(sd.order, ['prepare (ended 0)', 'cards (ended 0)', 'release (ended 0)'], 'the run ends after the release');
  // No new Playtester or Critic pass for the docs iteration.
  assert.deepEqual(h.calls.playtest.map((c) => c.mode), ['explore', 'shipConfirm']);
  assert.equal(h.calls.critic.length, 1);

  assert.equal(h.ended.length, 1);
  const [run] = h.ended;
  assert.equal(run.verdict, 'ship');
  assert.equal(run.shipDocs.n, 2);
  assert.deepEqual([...run.shipDocs.landed].sort(), [...run.shipDocs.cards].sort());
  assert.deepEqual(run.shipDocs.release, RELEASED);
  const docs = h.todos.filter((t) => run.shipDocs.cards.includes(t.at));
  assert.deepEqual(textsOf(docs), DOCS_TEXTS);
  assert.ok(docs.every((t) => t.done === true && t.tags.includes('run:lwtest1')), 'the docs cards close with the run');
  assert.match(logText(h), /SHIP verdict - docs iteration 2 first/);
  assert.match(logText(h), /release v1\.1\.0 published/);
});

test('SHIP is not final while the docs build is red: it is built again, then the run ends', async () => {
  const { h, sd } = docsHarness();
  h.next.build.push(DEFAULT, redBuild());
  await h.start();

  assert.notEqual(h.ctl.status().phase, 'done');
  assert.equal(h.ended.length, 0, 'no SHIP on a red docs build');
  assert.ok(!sd.order.some((s) => s.startsWith('release')), 'nothing released');
  assert.equal(h.stored.shipDocs.n, 2, 'the docs iteration survives a restart');
  assert.match(logText(h), /docs iteration: the build is red/);

  await h.fire();
  assert.equal(h.ctl.status().verdict, 'ship');
  assert.equal(h.calls.build.length, 3);
  assert.equal(h.calls.build[2].iteration, 2);
  assert.deepEqual(textsOf(h.calls.build[2].cards), DOCS_TEXTS);
  assert.deepEqual(sd.order, ['prepare (ended 0)', 'cards (ended 0)', 'release (ended 0)']);
  assert.equal(h.ended.length, 1);
});

test('a docs build that lands only some cards builds the rest again before SHIP', async () => {
  const { h } = docsHarness();
  // The docs build merges the first card only.
  h.next.build.push(DEFAULT, (o) => {
    const [first] = o.cards;
    h.todos = h.todos.map((t) => (t.at === first.at ? { ...t, done: true } : t));
    return {
      ok: true, planId: 'p2', killed: false,
      integration: { state: 'done', error: null, skipped: [], selfCheck: { tests: 'passed', fixups: 0, pushedIntegrationBranch: null } },
      plan: { packages: [{ id: 'pk', merged: true, todos: [first.text] }] },
    };
  });
  await h.start();

  assert.equal(h.ended.length, 0);
  assert.equal(h.stored.shipDocs.landed.length, 1);
  assert.match(logText(h), /docs iteration: 2 card\(s\) did not land/);
  await h.fire();
  assert.equal(h.calls.build[2].cards.length, 2, 'only the missing cards');
  assert.ok(!h.calls.build[2].cards.some((c) => c.at === h.calls.build[1].cards[0].at));
  assert.equal(h.ctl.status().verdict, 'ship');
  assert.equal(h.ended[0].shipDocs.landed.length, 3);
});

test('docs cards that cannot be filed do not hold SHIP back', async () => {
  const { h, sd } = docsHarness({ cards: () => [] });
  await h.start();
  assert.equal(h.ctl.status().verdict, 'ship');
  assert.equal(h.calls.build.length, 1, 'no docs build');
  assert.deepEqual(sd.order, ['prepare (ended 0)', 'cards (ended 0)']);
  assert.ok(!h.ended[0].shipDocs, 'no docs iteration ran');
  assert.match(logText(h), /docs iteration not scheduled/);
});

// ---- LW 2.22a: the releaser (tag + gh release), git and gh faked ----------------------------

const SHA = 'a'.repeat(40);
const CHANGELOG = [
  '# Changelog',
  '',
  '## [Unreleased]',
  '',
  '## [1.2.0] - 2026-10-26',
  '',
  '### Added',
  '- PDF export',
  '',
  '## [1.1.0] - 2026-09-01',
  '',
  '### Fixed',
  '- Old fix',
  '',
].join('\n');

function releaseRepo(t, { changelog = CHANGELOG, version = '1.2.0' } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lw-release-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'CHANGELOG.md'), changelog);
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'amsteel', version }));
  return dir;
}

/** execFile fake: `answers` maps "cmd sub" to {ok, out}; records each call (and the notes file it was given). */
function fakeExec(answers = {}) {
  const calls = [];
  const execImpl = (cmd, args, opts, cb) => {
    const key = `${cmd} ${args[0]}${args[0] === 'rev-parse' ? ` ${args[args.length - 1]}` : ''}${cmd === 'gh' ? ` ${args[1]}` : ''}`;
    const notesAt = args.indexOf('--notes-file');
    calls.push({ cmd, args, key, notes: notesAt >= 0 ? fs.readFileSync(args[notesAt + 1], 'utf8') : null, notesFile: notesAt >= 0 ? args[notesAt + 1] : null });
    const a = answers[key] || { ok: true, out: '' };
    if (a.missing) return cb(Object.assign(new Error('not found'), { code: 'ENOENT' }), '', '');
    return a.ok ? cb(null, a.out || '', '') : cb(new Error(a.err || 'failed'), '', a.err || 'failed');
  };
  return { calls, execImpl };
}

const RELEASE_ANSWERS = {
  'git symbolic-ref': { ok: true, out: 'refs/heads/main' },
  'git rev-parse FETCH_HEAD': { ok: true, out: SHA },
  'git rev-parse refs/tags/v1.2.0': { ok: false },
  'gh release view': { ok: false, err: 'release not found' },
  'gh release create': { ok: true, out: 'https://github.com/example/amsteel/releases/tag/v1.2.0' },
};

test('the releaser tags the newest CHANGELOG version on origin\'s head and publishes its section', async (t) => {
  const repoPath = releaseRepo(t);
  const exec = fakeExec(RELEASE_ANSWERS);
  const res = await createReleaser({ execImpl: exec.execImpl, env: () => ({}) }).release({ repoPath });

  assert.deepEqual(res, { ok: true, tag: 'v1.2.0', url: 'https://github.com/example/amsteel/releases/tag/v1.2.0' });
  assert.deepEqual(exec.calls.map((c) => [c.cmd, ...c.args]), [
    ['git', 'symbolic-ref', '-q', 'HEAD'],
    ['git', 'fetch', '-q', 'origin', 'refs/heads/main'],
    ['git', 'rev-parse', 'FETCH_HEAD'],
    ['git', 'rev-parse', '-q', '--verify', 'refs/tags/v1.2.0'],
    ['git', 'tag', '-a', 'v1.2.0', '-m', 'Release v1.2.0', SHA],
    ['git', 'push', '-q', 'origin', 'refs/tags/v1.2.0'],
    ['gh', 'release', 'view', 'v1.2.0', '--json', 'url', '--jq', '.url'],
    ['gh', 'release', 'create', 'v1.2.0', '--title', 'v1.2.0', '--notes-file', exec.calls[7].notesFile, '--verify-tag'],
  ]);
  assert.equal(exec.calls[7].notes, '### Added\n- PDF export', 'the notes are that version\'s CHANGELOG section');
  assert.ok(!fs.existsSync(exec.calls[7].notesFile), 'the notes file is removed');
});

test('the releaser keeps an existing tag and release, and refuses what it cannot release', async (t) => {
  const repoPath = releaseRepo(t);
  const again = fakeExec({
    ...RELEASE_ANSWERS,
    'git rev-parse refs/tags/v1.2.0': { ok: true, out: SHA },
    'gh release view': { ok: true, out: 'https://github.com/example/amsteel/releases/tag/v1.2.0' },
  });
  const res = await createReleaser({ execImpl: again.execImpl }).release({ repoPath });
  assert.equal(res.ok, true);
  assert.ok(!again.calls.some((c) => c.args[0] === 'tag' || c.args[1] === 'create'), 'no second tag, no second release');

  const release = (exec, opts) => createReleaser({ execImpl: exec.execImpl }).release(opts);
  assert.equal((await release(fakeExec(), { repoPath: 'relative' })).error, 'noRepo');
  assert.equal((await release(fakeExec(), { repoPath: releaseRepo(t, { changelog: '# Changelog\n\n## [Unreleased]\n' }) })).error, 'noVersion');
  const mismatch = fakeExec(RELEASE_ANSWERS);
  const res2 = await release(mismatch, { repoPath: releaseRepo(t, { version: '1.1.0' }) });
  assert.equal(res2.error, 'versionMismatch');
  assert.equal(mismatch.calls.length, 0, 'nothing runs on a version mismatch');
  assert.equal((await release(fakeExec({ ...RELEASE_ANSWERS, 'git symbolic-ref': { ok: false } }), { repoPath })).error, 'notOnBranch');
  assert.equal((await release(fakeExec({ ...RELEASE_ANSWERS, 'git push': { ok: false, err: 'rejected' } }), { repoPath })).error, 'tagNotPushed');
  const noGh = fakeExec({ ...RELEASE_ANSWERS, 'gh release view': { missing: true } });
  assert.equal((await release(noGh, { repoPath })).error, 'noGh');
  assert.ok(!noGh.calls.some((c) => c.args[1] === 'create'));
});

// ---- LW 2.25b: clickable mockup first ----------------------------------------------------

const MOCKUP_ON = { models: {}, freeFallback: false, projects: { game: { mockupFirst: true } } };
const tagged = (h, tag) => h.todos.filter((t) => Array.isArray(t.tags) && t.tags.includes(tag));
const prototypeDecision = (h) => h.stored.decisions.find((d) => d.kind === 'prototype');

/** Runs a mockup-first run up to its approval wait. */
async function prototypeRun(over = {}) {
  const designs = [];
  const h = harness({ settings: MOCKUP_ON, deps: { appendDesign: (o) => designs.push(o) !== 0 }, ...over });
  h.designs = designs;
  await h.start();
  return h;
}

test('LW 2.25b: mockup first off (the default) - straight to the build, no prototype', async () => {
  const h = harness();
  h.next.director.push(STOP_CARD);
  await h.start();
  assert.equal(h.calls.director[0].iteration, 1, 'the first Director runs at iteration 1');
  assert.equal(h.calls.build.length, 0);
  assert.ok(h.calls.playtest.every((p) => p.mode !== 'navigation'));
  assert.deepEqual(tagged(h, 'prototype'), []);
  assert.equal(h.stored.prototype, null);
  assert.deepEqual(h.stored.toggles, { designVariants: false, mockupFirst: false });
});

test('LW 2.25b: on - a prototype iteration, one navigation playtest, then the approval gate takes its default at the deadline', async () => {
  const h = await prototypeRun();
  h.next.director.push(STOP_CARD);

  // The prototype iteration: its own card, built before any Director.
  assert.equal(h.calls.director.length, 0);
  assert.equal(h.calls.build.length, 1);
  const built = h.calls.build[0];
  assert.equal(built.iteration, 1);
  assert.equal(built.cards.length, 1);
  assert.match(built.cards[0].text, /^Prototype: a rough clickable mockup/);
  assert.match(built.cards[0].details, /http:\/\/localhost:3000\/prototype\//);
  assert.equal(tagged(h, 'prototype')[0].done, true);

  // Played once, for navigation only.
  assert.deepEqual(h.calls.playtest.map((p) => p.mode), ['navigation']);
  assert.equal(h.calls.critic.length, 0, 'no Critic on the prototype');

  // The real build waits for the approval.
  assert.equal(h.stored.phase, 'directing');
  assert.equal(h.stored.iteration, 2);
  assert.equal(h.stored.waitReason, 'prototype');
  const asked = prototypeDecision(h);
  assert.equal(asked.status, 'pending');
  assert.deepEqual(asked.options, ['approve']);
  assert.equal(asked.defaultAnswer, 'approve');
  assert.equal(asked.freeText, true);
  assert.equal(asked.deadline, START_CLOCK + 4 * HOUR);
  assert.match(asked.question, /^Approve the prototype\?/);
  assert.match(asked.detail, /open http:\/\/localhost:3000\/prototype\/ \(start the app: npm start\)/);
  assert.equal(h.stored.prototype.status, 'asked');

  // Nobody answers: at the deadline the default approves and the real build starts.
  for (let i = 0; i < 3 && !h.calls.director.length; i += 1) await h.fire();
  assert.equal(h.calls.director.length, 1);
  assert.equal(h.calls.director[0].iteration, 2);
  const taken = prototypeDecision(h);
  assert.equal(taken.answer, 'approve');
  assert.equal(taken.answeredBy, 'default');
  assert.equal(h.stored.prototype.status, 'approved');
  assert.deepEqual(h.designs, [], 'no comments, DESIGN.md untouched');
  assert.deepEqual(tagged(h, 'prototype-review'), []);
  assert.match(logText(h), /prototype approved \(default after deadline\)/);
});

test("LW 2.25b: Mati's comments on the prototype wake the run, become a card and go into DESIGN.md", async () => {
  const h = await prototypeRun();
  h.next.director.push(STOP_CARD);
  assert.equal(h.stored.waitReason, 'prototype');

  const res = h.ctl.answer({ id: prototypeDecision(h).id, answer: 'Bigger quote total, move the send button up' });
  assert.equal(res.ok, true);
  await h.settle();

  assert.equal(h.calls.director.length, 1, 'woken before the deadline');
  assert.equal(h.calls.director[0].iteration, 2);
  const review = tagged(h, 'prototype-review');
  assert.equal(review.length, 1);
  assert.match(review[0].text, /^Prototype review: Bigger quote total/);
  assert.ok(review[0].tags.includes('run:lwtest1'));
  assert.equal(h.designs.length, 1);
  assert.equal(h.designs[0].repoPath, REPO);
  assert.match(h.designs[0].text, /^## Prototype review\n\nBigger quote total, move the send button up$/);
});

test('LW 2.25b: once the first milestone gate passed, one card deletes the prototype folder', async () => {
  const h = await prototypeRun();
  h.next.director.push(DEFAULT, STOP_CARD);
  h.next.critic.push(() => ({
    ok: true, verdict: 'continue', model: 'sonnet', modelReason: 'milestone gate',
    milestone: { name: 'skeleton', passed: true, score: 90 }, next: 'core', allPassed: false,
  }));
  h.ctl.answer({ id: prototypeDecision(h).id, answer: 'approve' });
  await h.settle();

  assert.equal(h.calls.director.length, 2);
  const cleanup = tagged(h, 'prototype-cleanup');
  assert.equal(cleanup.length, 1);
  assert.match(cleanup[0].text, /remove the prototype\/ folder/);
  assert.deepEqual(cleanup[0].files, ['prototype/']);
  assert.equal(h.stored.prototype.status, 'cleanup');
  assert.equal(h.stored.prototype.cleanupAt, cleanup[0].at);
  assert.equal(h.calls.playtest.filter((p) => p.mode === 'navigation').length, 1, 'the prototype is played only once');
});

test('LW 2.25b: a red prototype build is built again, not played', async () => {
  const h = harness({ settings: MOCKUP_ON });
  h.next.build.push(redBuild);
  await h.start();
  assert.equal(h.calls.playtest.length, 0);
  assert.equal(h.stored.phase, 'building');
  assert.equal(h.stored.prototype.status, 'building');
  await h.fire();
  assert.equal(h.calls.build.length, 2);
  assert.match(h.calls.build[1].cards[0].text, /^Prototype:/);
  assert.deepEqual(h.calls.playtest.map((p) => p.mode), ['navigation']);
});

// ---- project queue (B16) -------------------------------------------------------------

/** A harness with a second project and an in-memory queue holding it. */
function queueHarness({ pinned, deps = {} } = {}) {
  let ids = 0;
  const box = { queue: null, writes: 0 };
  const h = harness({
    deps: {
      newRunId: () => `lwtest${(ids += 1)}`,
      queue: {
        read: () => clone(box.queue),
        write: (q) => {
          box.queue = clone(q);
          box.writes += 1;
          return true;
        },
      },
      ...deps,
    },
  });
  h.projects.next = path.join(os.tmpdir(), 'lw-next-repo');
  box.queue = { v: 1, entries: [{ projectId: 'next', label: 'Next game', profile: pinned || h.profile, checkCommand: h.godMode.checkCommand, addedAt: 1 }] };
  h.box = box;
  return h;
}

test('B16 queue: a SHIP starts the next queued project with a new run id, without the start dialog', async () => {
  const h = queueHarness();
  h.next.critic.push(shipCritic());
  // The queued run is stopped by its Director right away.
  h.next.director.push(DEFAULT, STOP_CARD);
  await h.start();
  await until(() => h.ended.length === 2);

  assert.equal(h.ended[0].verdict, 'ship');
  assert.equal(h.ended[0].queue.state, 'advancing');
  assert.equal(h.ended[0].queue.nextLabel, 'Next game');
  const second = h.ctl.status();
  assert.equal(second.projectId, 'next');
  assert.equal(second.runId, 'lwtest2');
  // Only the manual start asked; the queued one was confirmed when it was queued.
  assert.equal(h.confirms.length, 1);
  assert.deepEqual(h.box.queue.entries, []);
  // Nothing more waits: the queued run's end has no queue note.
  assert.equal(h.ended[1].queue, undefined);
});

for (const [verdict, setup] of [
  ['plateau', (h) => {
    h.scores.push(50, 50, 48, 50);
    for (let i = 0; i < 6; i += 1) h.next.director.push(NO_CARDS);
  }],
  ['stop', (h) => h.next.director.push(STOP_CARD)],
  ['red', (h) => {
    const red = (o) => ({
      ok: true,
      planId: 'p1',
      killed: false,
      integration: { state: 'failed', error: 'red', skipped: [], selfCheck: { tests: 'failed', fixups: 1, pushedIntegrationBranch: 'luna/x-integration' } },
      plan: { packages: [{ id: 'pk', merged: true, todos: o.cards.map((c) => c.text) }] },
    });
    h.next.build.push(red, red, red);
  }],
]) {
  test(`B16 queue: ${verdict.toUpperCase()} does not advance the queue - the run email says it is paused`, async () => {
    const h = queueHarness();
    setup(h);
    await h.start();
    await h.settle();
    assert.equal(h.ctl.status().verdict, verdict);
    assert.equal(h.ctl.status().projectId, 'game');
    assert.equal(h.ended.length, 1);
    assert.equal(h.ended[0].queue.state, 'paused');
    assert.equal(h.ended[0].queue.waiting, 1);
    assert.equal(h.box.queue.entries.length, 1);
    assert.equal(h.box.writes, 0);
  });
}

test('B16 queue: God Mode on the queued project blocks the advance; the entry stays', async () => {
  const h = queueHarness({ deps: { godModeActive: ({ projectId }) => projectId === 'next' } });
  h.next.critic.push(shipCritic());
  await h.start();
  await h.settle();
  assert.equal(h.ctl.status().projectId, 'game');
  assert.equal(h.ended[0].queue.state, 'blocked');
  assert.match(h.ended[0].queue.why, /God Mode/);
  assert.equal(h.box.queue.entries.length, 1);
});

test('B16 queue: a profile changed since the project was queued is not started', async () => {
  const h = queueHarness({ pinned: { adapter: 'web', startCommand: 'npm run other', url: 'http://localhost:3000', readyTimeoutSec: 60, checkCommand: '' } });
  h.next.critic.push(shipCritic());
  await h.start();
  await h.settle();
  assert.equal(h.ctl.status().projectId, 'game');
  assert.equal(h.ended[0].queue.state, 'blocked');
  assert.match(h.ended[0].queue.why, /commands changed/);
  assert.equal(h.box.queue.entries.length, 1);
});

test('B16 queue: a self-check command changed since the project was queued is not started', async () => {
  const h = queueHarness();
  h.next.critic.push(shipCritic());
  // Queued with `npm test`; God Mode's setting changed before the SHIP.
  h.godMode.checkCommand = 'npm run evil';
  await h.start();
  await h.settle();
  assert.equal(h.ctl.status().projectId, 'game');
  assert.equal(h.ended[0].queue.state, 'blocked');
  assert.equal(h.box.queue.entries.length, 1);
});

test('B16 queue: start() takes no confirmation from its caller', async () => {
  const h = harness();
  h.confirm = false;
  const res = await h.ctl.start({ projectId: 'game' }, () => true);
  assert.equal(res.reason, 'declined');
  assert.equal(h.confirms.length, 1);
});

// ---- Stop cancels the build (nothing merges after a stop) --------------------------------

/** A harness whose cancelBuild is recorded. */
function cancelHarness(opts = {}) {
  const cancelled = [];
  const h = harness({
    ...opts,
    deps: {
      cancelBuild: (o) => {
        cancelled.push(o);
        return true;
      },
      ...(opts.deps || {}),
    },
  });
  h.cancelled = cancelled;
  return h;
}

test('Stop during a running build cancels it', async () => {
  const h = cancelHarness();
  const build = deferred();
  h.next.build.push((o) => {
    o.onPlan('p1');
    return build.promise;
  });
  await h.ctl.start({ projectId: 'game' });
  await until(() => h.calls.build.length === 1);
  h.ctl.stop();
  assert.deepEqual(h.cancelled, [{ projectId: 'game', planId: 'p1' }]);
  build.resolve({ ok: false, killed: true, error: 'stopped' });
  await h.settle();
  assert.equal(h.ctl.status().verdict, 'stop');
});

test('Stop while the build waits for a usage limit cancels it and reopens the ticked cards', async () => {
  const h = cancelHarness();
  h.next.build.push((o) => {
    o.onPlan('p1');
    h.todos = h.todos.map((t) => ({ ...t, done: true }));
    return { ok: false, error: 'limit', resumeAt: START_CLOCK + HOUR, planId: 'p1' };
  });
  await h.start();
  assert.equal(h.ctl.status().waitReason, 'limit');
  h.ctl.stop();
  assert.equal(h.ctl.status().verdict, 'stop');
  assert.deepEqual(h.cancelled, [{ projectId: 'game', planId: 'p1' }]);
  assert.ok(h.todos.every((t) => !t.done), 'cards that never reached main are open again');
});

test('a run that ends on its own never cancels a build', async () => {
  const h = cancelHarness();
  h.next.director.push(DEFAULT, STOP_CARD);
  await h.start();
  assert.equal(h.ctl.status().verdict, 'stop');
  assert.deepEqual(h.cancelled, []);
});

// ---- rollback stash: only once, never the user's hand edits ----------------------------

/** A rollback whose first checkout sync fails; records what each sync was asked to put away. */
function failedRollbackSync(extra = {}) {
  const cp = fakeCheckpoints();
  const todos = Array.from({ length: 4 }, (_, i) => card(i + 1));
  const asked = [];
  // The rollback's sync fails, and so does the loop's immediate retry: the run pauses.
  let fails = 0;
  const h = harness({
    todos,
    scores: [60, 30],
    deps: {
      checkpoints: cp.dep,
      dirtyPaths: async () => ['mine.txt'],
      syncCheckout: async (_repo, opts) => {
        asked.push(opts.putAway || null);
        if (opts.putAway && !asked.slice(0, -1).some(Boolean)) fails = 2;
        if (fails) {
          fails -= 1;
          return { ok: false, detail: 'fetch failed' };
        }
        return { ok: true };
      },
      ...extra,
    },
  });
  h.asked = asked;
  h.next.director.push(oneCardEach(h), oneCardEach(h), STOP_CARD);
  return h;
}

test('the retry of a failed rollback sync puts nothing away (the user may have edited meanwhile)', async () => {
  const h = failedRollbackSync();
  await h.start();
  assert.equal(h.ctl.status().waitReason, TOOL_DOWN_REASON);
  await h.fire();
  assert.equal(h.asked.filter(Boolean).length, 1, 'only the first attempt after the rollback');
  assert.equal(h.ctl.status().verdict, 'stop');
});

test('a hand-back extends the baseline before it syncs; unreadable means nothing is ever put away', async () => {
  for (const [second, expected] of [[['mine.txt', 'edit.txt'], ['mine.txt', 'edit.txt']], [null, null]]) {
    const reads = [['mine.txt']];
    const seen = [];
    const h = harness({
      deps: {
        dirtyPaths: async () => (reads.length ? reads.shift() : second),
        syncCheckout: async () => (seen.push(h.stored.dirtyAtStart), { ok: true }),
        handback: { head: async () => 'a'.repeat(40), commits: async () => ({ ok: true, commits: [] }) },
      },
    });
    const build = deferred();
    h.next.build.push(() => build.promise);
    h.next.director.push(DEFAULT, STOP_CARD);
    await h.ctl.start({ projectId: 'game' });
    await until(() => h.calls.build.length === 1);
    h.ctl.handOver({ runId: h.ctl.status().runId });
    build.resolve(doneBuild());
    await h.settle();
    for (let i = 0; i < 3 && h.ctl.status().phase !== 'handed'; i += 1) await h.settle();
    assert.equal(h.ctl.status().phase, 'handed');
    seen.length = 0;
    await h.ctl.handBack({ runId: h.ctl.status().runId });
    assert.deepEqual(seen[0], expected);
    await h.settle();
  }
});

// ---- pause budgets ----------------------------------------------------------------------

test('a failed sync after six tool hiccups pauses instead of ending the run', async () => {
  const h = harness({ stored: null });
  let stale = false;
  h.next.playtest.push(...Array.from({ length: MAX_TOOL_DOWN_PAUSES }, () => ({ ok: false, error: 'timeout' })));
  h.next.director.push(DEFAULT, (o) => {
    h.sync = { ok: false, detail: 'fetch failed' };
    stale = true;
    return STOP_CARD;
  });
  // The build of iteration 2 never runs; the sync fails after the first one.
  h.next.build.push(doneBuild());
  await h.start();
  for (let i = 0; i < MAX_TOOL_DOWN_PAUSES - 1; i += 1) await h.fire();
  assert.equal(h.stored.toolDownPauses, MAX_TOOL_DOWN_PAUSES);
  await h.fire();
  assert.ok(stale);
  assert.equal(h.ended[0].toolDownPauses, 0, 'a scored playtest refills the general budget');
});

test('the checkout counts its own pauses: earlier tool pauses do not use them up', async () => {
  const h = harness();
  h.next.playtest.push({ ok: false, error: 'timeout' });
  h.next.build.push(doneBuild());
  await h.start();
  assert.equal(h.stored.toolDownPauses, 1);
  h.sync = { ok: false, detail: 'fetch failed' };
  h.next.director.length = 0;
  await h.fire();
  assert.deepEqual([h.ctl.status().waitReason, h.stored.checkoutPauses, h.ctl.status().toolDownPauses], [TOOL_DOWN_REASON, 1, 0]);
  h.sync = { ok: true };
  h.next.director.push(STOP_CARD);
  await h.fire();
  assert.equal(h.ended[0].checkoutPauses, 0, 'refilled by a good sync');
});

test('Stop pressed while the stale checkout is retried runs no further step', async () => {
  let release = null;
  let n = 0;
  const h = harness({
    deps: {
      syncCheckout: async () => {
        n += 1;
        // The build's sync and the loop's immediate retry fail: the run pauses.
        if (n <= 2) return { ok: false, detail: 'fetch failed' };
        await new Promise((resolve) => (release = resolve));
        return { ok: true };
      },
    },
  });
  await h.start();
  assert.equal(h.ctl.status().waitReason, TOOL_DOWN_REASON);
  h.clock += RESUME_NOW_MIN_WAIT_MS;
  h.ctl.resumeNow({ runId: h.ctl.status().runId });
  await until(() => release !== null);
  h.ctl.stop();
  release();
  await h.settle();
  assert.equal(h.ctl.status().verdict, 'stop');
  assert.equal(h.adapters.length, 0, 'nothing launched after the stop');
});

test('a dirty-path baseline too long to keep whole is stored as unknown, never cut', async () => {
  const h = harness({ deps: { dirtyPaths: async () => ['mine.txt'] } });
  h.next.director.push(STOP_CARD);
  await h.start();
  const kept = (dirtyAtStart) => restoreRun({ ...h.stored, dirtyAtStart }).dirtyAtStart;
  assert.deepEqual(kept(['a', 'b']), ['a', 'b']);
  assert.equal(kept(Array.from({ length: 2001 }, (_, i) => `f${i}`)), null);
  assert.equal(kept(['a', 'x'.repeat(5000)]), null);
});
