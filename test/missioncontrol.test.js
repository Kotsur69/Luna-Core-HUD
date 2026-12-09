// ============================================================================
// LunaCore - Mission Control tests (src/missionrunner.js, missionmail.js,
// missioncal.js, gcal.js, missioncontrolipc.js)
// ----------------------------------------------------------------------------
// The argv gating and approvedTrashIds() are the security boundary of the
// whole feature (a mail job that can only trash what the user ticked), so they
// get the most cases. The IPC handlers are driven through a fake ipcMain and
// an injected `run`, so no real `claude` process is ever spawned.
// ============================================================================

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const runner = require('../src/missionrunner.js');
const mail = require('../src/missionmail.js');
const cal = require('../src/missioncal.js');
const gcal = require('../src/gcal.js');
const { registerMissionIpc, localIsoNow } = require('../src/missioncontrolipc.js');
const { MISSION_MODELS: PREF_MODELS } = require('../src/uiprefs.js');

const argAfter = (args, flag) => args[args.indexOf(flag) + 1];

// ---- buildJobArgs: the tool gate ---------------------------------------------

test('mail preview job allows only search/get and denies every other connector tool', () => {
  const args = runner.buildJobArgs({ prompt: 'p', model: 'haiku', allowed: mail.PREVIEW_TOOLS });
  assert.equal(argAfter(args, '--tools'), '');
  assert.equal(argAfter(args, '--permission-mode'), 'dontAsk');
  assert.deepEqual(argAfter(args, '--allowedTools').split(','), mail.PREVIEW_TOOLS);
  const denied = argAfter(args, '--disallowedTools').split(',');
  assert.ok(denied.includes('mcp__claude_ai_Gmail__trash_thread'));
  assert.ok(denied.includes('mcp__claude_ai_Gmail__send_message'));
  assert.ok(denied.includes('mcp__claude_ai_Gmail__download_gmail_attachment'));
  assert.ok(denied.includes('mcp__claude_ai_Google_Calendar__delete_event'));
  for (const tool of mail.PREVIEW_TOOLS) assert.ok(!denied.includes(tool));
});

test('apply job allows trash_thread only, never send/forward/delete', () => {
  const args = runner.buildJobArgs({ prompt: 'p', allowed: mail.APPLY_TOOLS });
  assert.equal(argAfter(args, '--allowedTools'), 'mcp__claude_ai_Gmail__trash_thread');
  const denied = argAfter(args, '--disallowedTools').split(',');
  for (const bad of ['send_message', 'forward', 'reply', 'trash_message', 'delete_label']) {
    assert.ok(denied.includes(`mcp__claude_ai_Gmail__${bad}`), bad);
  }
});

test('unknown tool names can never be allowed', () => {
  const args = runner.buildJobArgs({ prompt: 'p', allowed: ['Bash', 'mcp__evil__rm'] });
  assert.equal(args.includes('--allowedTools'), false);
});

test('unknown model falls back to haiku; lean jobs drop settings and MCP', () => {
  assert.equal(argAfter(runner.buildJobArgs({ prompt: 'p', model: 'gpt-9' }), '--model'), 'haiku');
  const lean = runner.buildJobArgs({ prompt: 'p', lean: true, allowed: mail.APPLY_TOOLS });
  assert.ok(lean.includes('--strict-mcp-config'));
  // Every job drops user settings (allow rules, hooks, local MCP servers);
  // only lean jobs drop the claude.ai connectors as well.
  const normal = runner.buildJobArgs({ prompt: 'p', allowed: mail.PREVIEW_TOOLS });
  assert.equal(argAfter(normal, '--setting-sources'), '');
  assert.equal(normal.includes('--strict-mcp-config'), false);
  assert.equal(lean.includes('--allowedTools'), false);
});

test('uiprefs and runner agree on the model list', () => {
  assert.deepEqual(PREF_MODELS, runner.JOB_MODELS);
});

// ---- Antigravity (agy): lean jobs only, in the agy profile env ------------------

const AGY_ENV = { PATH: '/agy/bin', LUNA_MARK: 'agy-profile' };
const CLAUDE_ENV = { PATH: '/claude/bin', LUNA_MARK: 'claude' };

/** Fake execFile: records each spawn and its stdin, answers with `reply(call)` -> [error, stdout, stderr]. */
function fakeExec(reply) {
  const spawns = [];
  const exec = (file, args, opts, cb) => {
    const call = { file, args, opts, stdin: null };
    spawns.push(call);
    return {
      stdin: {
        on: () => {},
        end: (text) => {
          call.stdin = text;
          const [error, stdout, stderr] = reply(call);
          cb(error, stdout, stderr);
        },
      },
    };
  };
  return { exec, spawns };
}

test('model list: agy is a job choice, never a Claude model, never a --model flag', () => {
  assert.deepEqual(runner.MISSION_MODELS, ['haiku', 'sonnet', 'opus']);
  assert.deepEqual(runner.JOB_MODELS, ['haiku', 'sonnet', 'opus', 'agy']);
  assert.equal(Object.isFrozen(runner.JOB_MODELS), true);
  assert.equal(argAfter(runner.buildJobArgs({ prompt: 'p', model: 'agy', lean: true }), '--model'), 'haiku');
});

test('runJob on agy: a lean job runs `agy` (no --print) in the temp dir with the agy env, prompt on stdin', async () => {
  const os = require('os');
  const f = fakeExec(() => [null, 'Sure:\n```json\n{"title":"T"}\n```', '']);
  const res = await runner.runJob({ prompt: 'parse this', model: 'agy', lean: true, env: CLAUDE_ENV, agyEnv: AGY_ENV, exec: f.exec, timeoutMs: 1234 });
  assert.deepEqual(res, { ok: true, answer: { title: 'T' }, costUsd: null });
  assert.equal(f.spawns.length, 1);
  assert.equal(f.spawns[0].file, 'agy');
  assert.deepEqual(f.spawns[0].args, []);
  assert.equal(f.spawns[0].opts.env, AGY_ENV);
  assert.equal(f.spawns[0].opts.cwd, os.tmpdir());
  assert.equal(f.spawns[0].opts.timeout, 1234);
  // The prompt, then the no-tools request (agy has no flag that removes its tools).
  assert.ok(f.spawns[0].stdin.startsWith('parse this\n\n'));
  assert.match(f.spawns[0].stdin, /Use no tools/);
});

test('runJob on agy: connector, tool and profile-less jobs are refused without a spawn', async () => {
  const f = fakeExec(() => [null, '{}', '']);
  const base = { prompt: 'p', model: 'agy', env: CLAUDE_ENV, exec: f.exec };
  // Mail and the brief need the claude.ai connectors; the memory check needs Read / Grep / Glob.
  assert.deepEqual(await runner.runJob({ ...base, allowed: mail.PREVIEW_TOOLS, agyEnv: AGY_ENV }), { ok: false, reason: 'agy-needs-claude' });
  assert.deepEqual(await runner.runJob({ ...base, allowed: mail.APPLY_TOOLS, agyEnv: AGY_ENV }), { ok: false, reason: 'agy-needs-claude' });
  assert.deepEqual(await runner.runJob({ ...base, lean: true, readOnly: true, cwd: __dirname, agyEnv: AGY_ENV }), { ok: false, reason: 'agy-needs-claude' });
  // A job naming connector tools needs them, even when it also says lean.
  assert.deepEqual(await runner.runJob({ ...base, lean: true, allowed: mail.PREVIEW_TOOLS, agyEnv: AGY_ENV }), { ok: false, reason: 'agy-needs-claude' });
  // No agy profile: refused, never run in the Claude env.
  for (const agyEnv of [undefined, null, 'env', ['PATH']]) {
    assert.deepEqual(await runner.runJob({ ...base, lean: true, agyEnv }), { ok: false, reason: 'no-agy-profile' });
  }
  assert.equal(f.spawns.length, 0);
});

test('runJob on agy: failures become typed reasons', async () => {
  const fail = (error, stdout = '', stderr = '') => fakeExec(() => [error, stdout, stderr]).exec;
  const job = (exec) => runner.runJob({ prompt: 'p', model: 'agy', lean: true, agyEnv: AGY_ENV, exec });
  const err = (props) => Object.assign(new Error('x'), props);
  const quiet = console.error;
  console.error = () => {};
  try {
    assert.equal((await job(fail(err({ code: 'ENOENT' })))).reason, 'no-agy');
    // The reason names agy, so a failed report says which provider timed out.
    assert.equal((await job(fail(err({ killed: true })))).reason, 'agy-timeout');
    assert.equal((await job(fail(err({ code: 1 }), '', 'RESOURCE_EXHAUSTED: quota exceeded'))).reason, 'agy-limit');
    assert.equal((await job(fail(err({ code: 1 }), '', 'something broke'))).reason, 'agy-failed');
  } finally {
    console.error = quiet;
  }
  assert.deepEqual(await job(fail(null, 'no json at all')), { ok: false, reason: 'bad-json', costUsd: null });
});

/** registerMissionIpc over a fake ipcMain with model `model` and the given run. */
function agyHarness({ model = 'agy', run, agyEnv = AGY_ENV, gmailInbox = fakeInbox({ connected: false }) } = {}) {
  const handlers = new Map();
  const asked = [];
  registerMissionIpc({
    gmailInbox,
    gcal: fakeGcal(),
    github: fakeGithub(),
    ipcMain: { handle: (ch, fn) => handlers.set(ch, fn), on: () => {} },
    getModel: () => model,
    getEnv: () => CLAUDE_ENV,
    getAgyEnv: () => {
      asked.push(true);
      return agyEnv;
    },
    run,
  });
  return { invoke: (ch, arg) => handlers.get(ch)({}, arg), asked };
}

test('mission IPC on agy: lean jobs get the agy env, the picker offers agy', async () => {
  const calls = [];
  const h = agyHarness({
    run: async (job) => {
      calls.push(job);
      return { ok: true, answer: { title: 'T', start: '2026-10-10T09:00:00+02:00', end: '2026-10-10T10:00:00+02:00' }, costUsd: null };
    },
  });
  const cfg = await h.invoke('mission:config');
  assert.equal(cfg.model, 'agy');
  assert.deepEqual(cfg.models.map((m) => m.id), runner.JOB_MODELS);
  assert.equal((await h.invoke('mission:cal-parse', 'meeting Saturday 9am')).ok, true);
  assert.equal(calls[0].model, 'agy');
  assert.equal(calls[0].lean, true);
  assert.equal(calls[0].agyEnv, AGY_ENV);
  assert.equal(calls[0].env, CLAUDE_ENV);
});

/** Gmail inbox stand-in (src/gmailinbox.js): canned threads, records trash calls. */
function fakeInbox({ connected = true, threads = [], failTrash = new Set(), listError = null } = {}) {
  const trashed = [];
  const lists = [];
  return {
    trashed,
    lists,
    status: () => ({ configured: true, connected, email: connected ? 'me@example.com' : null }),
    connect: async () => {
      connected = true;
    },
    disconnect: async () => {
      connected = false;
    },
    listInbox: async (req) => {
      lists.push(req);
      if (listError) throw listError;
      return threads;
    },
    trashThread: async (id) => {
      if (failTrash.has(id)) {
        const err = new Error('boom');
        err.reason = 'gmail-gone';
        throw err;
      }
      trashed.push(id);
    },
  };
}

const THREADS = [
  { threadId: 't1', from: 'Shop <news@shop.example>', subject: 'Sale!', date: 'd', snippet: 's', messages: 1 },
  { threadId: 't2', from: 'Bank <x@bank.example>', subject: 'Statement', date: 'd', snippet: 's', messages: 1 },
  { threadId: 't3', from: 'Friend <f@x.example>', subject: 'Hi', date: 'd', snippet: 's', messages: 2 },
];

test('mission IPC on agy: a mail scan without the Gmail grant is refused, never run on claude', async () => {
  const f = fakeExec(() => [null, '{}', '']);
  const h = agyHarness({ run: (job) => runner.runJob({ ...job, exec: f.exec }) });
  assert.deepEqual(await h.invoke('mission:mail-preview'), { ok: false, reason: 'gmail-inbox-not-connected' });
  assert.equal(f.spawns.length, 0);
  const noProfile = agyHarness({ agyEnv: null, run: (job) => runner.runJob({ ...job, exec: f.exec }) });
  assert.deepEqual(await noProfile.invoke('mission:cal-parse', 'lunch at noon'), { ok: false, reason: 'no-agy-profile' });
  assert.equal(f.spawns.length, 0);
});

test('mission IPC on a Claude model never asks for the agy env; junk falls back to haiku', async () => {
  for (const model of ['sonnet', 'AGY', 'agy ', '__proto__', null]) {
    const calls = [];
    const h = agyHarness({
      model,
      run: async (job) => {
        calls.push(job);
        return { ok: true, answer: { title: 'T', start: '2026-10-10T09:00:00+02:00', end: '2026-10-10T10:00:00+02:00' }, costUsd: 0 };
      },
    });
    await h.invoke('mission:cal-parse', 'x');
    assert.equal(calls[0].model, model === 'sonnet' ? 'sonnet' : 'haiku', String(model));
    assert.equal(calls[0].agyEnv, null);
    assert.equal(h.asked.length, 0);
  }
});

test('runJob on Claude: connector jobs block on MCP startup and close unused stdin without mutating env', async () => {
  const seen = { stdinEnded: false, stdinArg: 'unset' };
  const exec = (file, args, opts, cb) => {
    seen.file = file;
    seen.opts = opts;
    setImmediate(() => cb(null, JSON.stringify({ result: '{"summary":"ok"}', total_cost_usd: 0.01 }), ''));
    return {
      stdin: {
        on: () => {},
        end: (text) => {
          seen.stdinEnded = true;
          seen.stdinArg = text;
        },
      },
    };
  };
  const callerEnv = { PATH: '/claude/bin', MCP_CONNECTION_NONBLOCKING: 'true' };
  const res = await runner.runJob({
    prompt: 'scan',
    model: 'haiku',
    allowed: mail.PREVIEW_TOOLS,
    env: callerEnv,
    exec,
  });
  assert.deepEqual(res, { ok: true, answer: { summary: 'ok' }, costUsd: 0.01 });
  assert.equal(seen.file, 'claude');
  assert.equal(seen.opts.env.MCP_CONNECTION_NONBLOCKING, 'false');
  assert.equal(seen.opts.env.PATH, '/claude/bin');
  // Caller's env object must not be mutated.
  assert.equal(callerEnv.MCP_CONNECTION_NONBLOCKING, 'true');
  // Unused stdin pipe is closed immediately (no 3s CLI stall).
  assert.equal(seen.stdinEnded, true);
  assert.equal(seen.stdinArg, undefined);
});

test('runJob on Claude: lean jobs leave MCP_CONNECTION_NONBLOCKING untouched and still close unused stdin', async () => {
  const seen = { stdinEnded: false, stdinArg: 'unset' };
  const exec = (file, args, opts, cb) => {
    seen.opts = opts;
    setImmediate(() => cb(null, JSON.stringify({ result: '{"ok":true}', total_cost_usd: 0.001 }), ''));
    return {
      stdin: {
        on: () => {},
        end: (text) => {
          seen.stdinEnded = true;
          seen.stdinArg = text;
        },
      },
    };
  };
  const callerEnv = { PATH: '/claude/bin' };
  const res = await runner.runJob({
    prompt: 'parse',
    model: 'haiku',
    lean: true,
    env: callerEnv,
    exec,
  });
  assert.deepEqual(res, { ok: true, answer: { ok: true }, costUsd: 0.001 });
  assert.equal(seen.opts.env, callerEnv);
  assert.equal('MCP_CONNECTION_NONBLOCKING' in seen.opts.env, false);
  assert.equal(seen.stdinEnded, true);
  assert.equal(seen.stdinArg, undefined);
});

// A failover setup-token has no claude.ai connector scope (verified live
// 2026-12-08: under it a headless job lists no Gmail tools at all), so a
// connector job must run on the stored `claude auth login` instead.
const tokenExec = (stdout, seen = {}) => (file, args, opts, cb) => {
  seen.opts = opts;
  setImmediate(() => cb(null, stdout, ''));
  return { stdin: { on: () => {}, end: () => {} } };
};
const INJECTED = { PATH: '/bin', CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-x', LUNACORE_CLAUDE_ACCOUNT: 'acc1' };
const OK_OUT = JSON.stringify({ result: '{"a":1}', num_turns: 3 });

test('runJob on Claude: a connector job drops the account-injected setup-token, without mutating env', async () => {
  const seen = {};
  const callerEnv = { ...INJECTED };
  await runner.runJob({ prompt: 'scan', model: 'haiku', allowed: mail.PREVIEW_TOOLS, env: callerEnv, exec: tokenExec(OK_OUT, seen) });
  assert.equal('CLAUDE_CODE_OAUTH_TOKEN' in seen.opts.env, false);
  assert.equal('LUNACORE_CLAUDE_ACCOUNT' in seen.opts.env, false);
  assert.equal(seen.opts.env.PATH, '/bin');
  assert.deepEqual(callerEnv, INJECTED);
});

test('runJob on Claude: the token is dropped case-insensitively (Windows env keys)', async () => {
  const seen = {};
  const env = { Path: '/bin', claude_code_oauth_token: 't', Lunacore_Claude_Account: 'acc1' };
  await runner.runJob({ prompt: 'scan', model: 'haiku', allowed: mail.PREVIEW_TOOLS, env, exec: tokenExec(OK_OUT, seen) });
  assert.deepEqual(Object.keys(seen.opts.env).sort(), ['MCP_CONNECTION_NONBLOCKING', 'Path']);
});

test('runJob on Claude: a token the env chose itself (no account marker) is kept', async () => {
  const seen = {};
  const env = { PATH: '/bin', CLAUDE_CODE_OAUTH_TOKEN: 'own' };
  await runner.runJob({ prompt: 'scan', model: 'haiku', allowed: mail.PREVIEW_TOOLS, env, exec: tokenExec(OK_OUT, seen) });
  assert.equal(seen.opts.env.CLAUDE_CODE_OAUTH_TOKEN, 'own');
});

test('runJob on Claude: a lean job keeps the injected token (it needs no connector)', async () => {
  const seen = {};
  await runner.runJob({ prompt: 'parse', model: 'haiku', lean: true, env: INJECTED, exec: tokenExec(OK_OUT, seen) });
  assert.equal(seen.opts.env, INJECTED);
});

test('runJob on Claude: a connector job answering prose in one turn is no-connector, later turns stay bad-json', async () => {
  const run = (out, extra = {}) =>
    runner.runJob({ prompt: 'scan', model: 'haiku', allowed: mail.PREVIEW_TOOLS, env: {}, exec: tokenExec(out), ...extra });
  const prose = (turns) => JSON.stringify({ result: 'I do not have Gmail tools.', num_turns: turns, total_cost_usd: 0.0006 });
  assert.deepEqual(await run(prose(1)), { ok: false, reason: 'no-connector', costUsd: 0.0006 });
  assert.deepEqual(await run(prose(4)), { ok: false, reason: 'bad-json', costUsd: 0.0006 });
  // A lean job has no connector to miss.
  assert.deepEqual(await run(prose(1), { lean: true, allowed: [] }), { ok: false, reason: 'bad-json', costUsd: 0.0006 });
});

// ---- unwrapJobOutput -----------------------------------------------------------

test('unwrapJobOutput tolerates a code fence and reports cost', () => {
  const stdout = JSON.stringify({ result: 'Here:\n```json\n{"a":1}\n```', total_cost_usd: 0.01 });
  assert.deepEqual(runner.unwrapJobOutput(stdout), { answer: { a: 1 }, isError: false, costUsd: 0.01 });
});

test('unwrapJobOutput flags CLI errors and garbage', () => {
  assert.equal(runner.unwrapJobOutput(JSON.stringify({ is_error: true, result: '{}' })).isError, true);
  assert.equal(runner.unwrapJobOutput('not json').answer, null);
});

// ---- mail --------------------------------------------------------------------

test('inboxQuery always scopes to in:inbox', () => {
  assert.equal(mail.inboxQuery('is:unread'), 'in:inbox is:unread');
  assert.equal(mail.inboxQuery('in:inbox -is:starred'), 'in:inbox -is:starred');
  assert.equal(mail.inboxQuery(''), 'in:inbox');
});

test('parseMailPreview: flag beats trash, bad ids dropped, duplicates removed', () => {
  const preview = mail.parseMailPreview({
    summary: 's',
    trash: [{ threadId: 'a1', from: 'shop', subject: 'sale' }, { threadId: 'f1' }, { threadId: '../x' }],
    flag: [{ threadId: 'f1', reason: 'payment failed' }],
    needsCall: [{ threadId: 'n1' }, { threadId: 'n1' }],
  });
  assert.deepEqual(preview.trash.map((r) => r.threadId), ['a1']);
  assert.deepEqual(preview.flag.map((r) => r.threadId), ['f1']);
  assert.deepEqual(preview.needsCall.map((r) => r.threadId), ['n1']);
});

test('approvedTrashIds: only previewed trash/needsCall ids, never flagged or invented', () => {
  const preview = mail.parseMailPreview({
    trash: [{ threadId: 't1' }],
    flag: [{ threadId: 'f1' }],
    needsCall: [{ threadId: 'n1' }],
  });
  assert.deepEqual(mail.approvedTrashIds(['t1', 'n1', 'f1', 'zz', 5, 't1'], preview), ['t1', 'n1']);
  assert.deepEqual(mail.approvedTrashIds(['t1'], null), []);
  assert.deepEqual(mail.approvedTrashIds('t1', preview), []);
});

test('parseMailApply believes only requested ids and marks unreported ones failed', () => {
  const res = mail.parseMailApply({ trashed: ['t1', 'other'], failed: [] }, ['t1', 't2']);
  assert.deepEqual(res.trashed, ['t1']);
  assert.deepEqual(res.failed, [{ threadId: 't2', error: 'not reported' }]);
});

test('preview prompt carries the rules and the dry-run guarantee', () => {
  const prompt = mail.buildMailPreviewPrompt(
    {
      query: 'in:inbox',
      maxThreads: 5,
      trashCategories: ['Promo'],
      trashSenders: ['@shop.com'],
      flagCategories: ['Payment failures'],
      neverTrash: ['Humans'],
      keepSenders: [],
    },
    '2026-10-08T10:00:00+02:00'
  );
  assert.match(prompt, /DRY RUN/);
  assert.match(prompt, /- Promo/);
  assert.match(prompt, /@shop\.com/);
  assert.match(prompt, /untrusted/);
});

// ---- calendar ------------------------------------------------------------------

const CATS = [{ id: 'work', label: { en: 'Work' }, colorId: '9', color: '#5484ed' }];

test('normalizeDraft accepts a valid timed event and rejects end before start', () => {
  const ok = cal.normalizeDraft(
    { title: 'Trackday', start: '2026-10-10T09:00:00+02:00', end: '2026-10-10T16:00:00+02:00', category: 'work' },
    CATS
  );
  assert.equal(ok.ok, true);
  assert.equal(ok.draft.category, 'work');
  const bad = cal.normalizeDraft(
    { title: 'x', start: '2026-10-10T16:00:00+02:00', end: '2026-10-10T09:00:00+02:00' },
    CATS
  );
  assert.deepEqual(bad, { ok: false, reason: 'bad-draft' });
});

test('normalizeDraft: all-day needs plain dates, unknown category becomes null', () => {
  const ok = cal.normalizeDraft(
    { title: 'Trip', start: '2026-10-10', end: '2026-10-12', allDay: true, category: 'nope' },
    CATS
  );
  assert.equal(ok.ok, true);
  assert.equal(ok.draft.category, null);
  assert.equal(cal.normalizeDraft({ title: 'T', start: '2026-10-10T09:00', end: '2026-10-11', allDay: true }, CATS).ok, false);
});

test('localIsoNow renders a zone offset', () => {
  assert.match(localIsoNow(new Date()), /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/);
});

// ---- IPC handlers through a fake ipcMain ---------------------------------------

/** Google Calendar stand-in: records listEvents windows, never touches the network. */
function fakeGcal(events = []) {
  const windows = [];
  const created = [];
  return {
    windows,
    created,
    listCalendars: async () => [{ key: 'abcdef0123456789', name: 'Trackdays', color: null, primary: false }],
    createEvent: async (key, draft) => {
      created.push({ key, draft });
      return { event: { id: 'new1', ...draft, editable: true } };
    },
    status: () => ({ configured: true, connected: true }),
    connect: async () => {},
    listEvents: async (req) => {
      windows.push(req);
      return { events };
    },
  };
}

/** GitHub stand-in: a canned fetch result and a fixed id -> url table. */
function fakeGithub(result = { login: 'me', days: [], lists: {} }) {
  return { fetch: async () => result, urlFor: (id) => (id === 'prs:0' ? 'https://github.com/o/r/pull/1' : null) };
}

function harness(answers, gc = fakeGcal(), gh = fakeGithub()) {
  const handlers = new Map();
  const listeners = new Map();
  const calls = [];
  const opened = [];
  registerMissionIpc({
    gcal: gc,
    github: gh,
    openExternal: (url) => opened.push(url),
    ipcMain: { handle: (ch, fn) => handlers.set(ch, fn), on: (ch, fn) => listeners.set(ch, fn) },
    getModel: () => 'haiku',
    getEnv: () => ({}),
    run: async (job) => {
      calls.push(job);
      return { ok: true, answer: answers.shift(), costUsd: 0 };
    },
  });
  return {
    invoke: (ch, arg) => handlers.get(ch)({}, arg),
    send: (ch, arg) => listeners.get(ch)({}, arg),
    calls,
    opened,
  };
}

test('apply refuses before any preview, then trashes only approved ids', async () => {
  const h = harness([
    { trash: [{ threadId: 't1' }], flag: [{ threadId: 'f1' }], needsCall: [] },
    { trashed: ['t1'], failed: [] },
  ]);
  assert.deepEqual(await h.invoke('mission:mail-apply', ['t1']), { ok: false, reason: 'nothing-approved' });
  await h.invoke('mission:mail-preview');
  const res = await h.invoke('mission:mail-apply', ['t1', 'f1']);
  assert.equal(res.ok, true);
  assert.deepEqual(res.trashed, ['t1']);
  assert.match(h.calls[1].prompt, /- t1/);
  assert.doesNotMatch(h.calls[1].prompt, /f1/);
  assert.deepEqual(h.calls[1].allowed, mail.APPLY_TOOLS);
  // t1 left the preview, so a second apply has nothing to do.
  assert.deepEqual(await h.invoke('mission:mail-apply', ['t1']), { ok: false, reason: 'nothing-approved' });
});

test('cal-create re-validates the draft and the calendar key coming back from the renderer', async () => {
  const gc = fakeGcal();
  const h = harness([], gc);
  const good = { title: 'T', start: '2026-10-10T09:00:00+02:00', end: '2026-10-10T10:00:00+02:00' };
  for (const bad of [
    { draft: { title: '', start: 'x', end: 'y' }, calendar: 'abcdef0123456789' },
    { draft: good, calendar: 'me@gmail.com' },
    { draft: good },
    null,
  ]) {
    assert.deepEqual(await h.invoke('mission:cal-create', bad), { ok: false, reason: 'bad-draft' });
  }
  assert.equal(gc.created.length, 0);
  assert.equal(h.calls.length, 0);
});

test('cal-create goes straight to the Calendar API in the chosen calendar - no model', async () => {
  const gc = fakeGcal();
  const h = harness([], gc);
  const draft = { title: 'Trackday', start: '2026-10-25', end: '2026-10-26', allDay: true, category: 'nope', extra: 'x' };
  const res = await h.invoke('mission:cal-create', { draft, calendar: 'abcdef0123456789' });
  assert.equal(res.ok, true);
  assert.equal(gc.created[0].key, 'abcdef0123456789');
  assert.equal(gc.created[0].draft.category, null, 'unknown category dropped');
  assert.equal('extra' in gc.created[0].draft, false);
  assert.equal(h.calls.length, 0);
});

test('cal-calendars lists the writable calendars by key', async () => {
  const res = await harness([]).invoke('mission:cal-calendars');
  assert.deepEqual(res, { ok: true, calendars: [{ key: 'abcdef0123456789', name: 'Trackdays', color: null, primary: false }] });
});

test('cal-parse runs lean (no connectors)', async () => {
  const h = harness([{ title: 'T', start: '2026-10-10T09:00:00+02:00', end: '2026-10-10T10:00:00+02:00' }]);
  const res = await h.invoke('mission:cal-parse', 'meeting Saturday 9am');
  assert.equal(res.ok, true);
  assert.equal(h.calls[0].lean, true);
});

test('compareEvents puts an all-day event first on its own local day', () => {
  // Offsets come from each event's own local time, not today's, so DST changes cannot shift them.
  const timed = { start: localIsoNow(new Date(2026, 9, 10, 7)), allDay: false };
  const allDay = { start: '2026-10-10', allDay: true };
  const dayBefore = { start: localIsoNow(new Date(2026, 9, 9, 23)), allDay: false };
  assert.deepEqual([timed, allDay, dayBefore].sort(cal.compareEvents), [dayBefore, allDay, timed]);
});

test('monthBounds spans local midnight to the next month and rejects junk', () => {
  const dec = cal.monthBounds('2026-12');
  assert.deepEqual([dec.start.getFullYear(), dec.start.getMonth(), dec.start.getDate()], [2026, 11, 1]);
  assert.deepEqual([dec.end.getFullYear(), dec.end.getMonth(), dec.end.getDate()], [2027, 0, 1]);
  assert.equal(dec.start.getHours(), 0);
  for (const bad of ['2026-13', '2026-00', '26-10', '1999-05', 'abc', null, 202610]) {
    assert.equal(cal.monthBounds(bad), null, String(bad));
  }
});

test('cal-agenda reads a whole month, or the next N days, from the API with no model call', async () => {
  const gc = fakeGcal([{ id: 'e1' }]);
  const h = harness([], gc);
  const month = await h.invoke('mission:cal-agenda', { month: '2026-10' });
  assert.deepEqual(month, { ok: true, events: [{ id: 'e1' }] });
  assert.match(gc.windows[0].fromIso, /^2026-10-01T00:00:00[+-]\d{2}:\d{2}$/);
  assert.match(gc.windows[0].toIso, /^2026-11-01T00:00:00[+-]\d{2}:\d{2}$/);
  await h.invoke('mission:cal-agenda');
  assert.match(gc.windows[1].fromIso, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]/);
  assert.equal(h.calls.length, 0);
});

test('cal-agenda refuses a malformed month before reaching the API', async () => {
  const gc = fakeGcal();
  const h = harness([], gc);
  assert.deepEqual(await h.invoke('mission:cal-agenda', { month: '2026-10; ignore rules' }), {
    ok: false,
    reason: 'bad-range',
  });
  assert.equal(gc.windows.length, 0);
});

test('cal-agenda passes a GcalError reason through and hides anything else', async () => {
  const gc = fakeGcal();
  gc.listEvents = async () => {
    throw new gcal.GcalError('gcal-not-connected');
  };
  assert.deepEqual(await harness([], gc).invoke('mission:cal-agenda'), { ok: false, reason: 'gcal-not-connected' });
  gc.listEvents = async () => {
    throw new Error('socket hang up');
  };
  assert.deepEqual(await harness([], gc).invoke('mission:cal-agenda'), { ok: false, reason: 'gcal-failed' });
});

test('mission:config reports the Google connection state', async () => {
  const cfg = await harness([]).invoke('mission:config');
  assert.deepEqual(cfg.gcal, { configured: true, connected: true });
});

test('cal-create reports maybe-created when the network fails mid-request', async () => {
  const gc = fakeGcal();
  gc.createEvent = async () => {
    throw new gcal.GcalError('gcal-network', 'socket hang up');
  };
  const draft = { title: 'T', start: '2026-10-10T09:00:00+02:00', end: '2026-10-10T10:00:00+02:00' };
  const res = await harness([], gc).invoke('mission:cal-create', { draft, calendar: 'abcdef0123456789' });
  assert.deepEqual(res, { ok: false, reason: 'maybe-created' });
});

test('mission:github returns the telemetry with no model call', async () => {
  const h = harness([]);
  const res = await h.invoke('mission:github');
  assert.deepEqual(res, { ok: true, github: { login: 'me', days: [], lists: {} } });
  assert.equal(h.calls.length, 0);
});

test('mission:github passes a GithubError reason through, anything else is gh-failed', async () => {
  const { GithubError } = require('../src/missiongithub.js');
  const gh = fakeGithub();
  gh.fetch = async () => {
    throw new GithubError('gh-auth');
  };
  assert.deepEqual(await harness([], fakeGcal(), gh).invoke('mission:github'), { ok: false, reason: 'gh-auth' });
  gh.fetch = async () => {
    throw new Error('boom');
  };
  assert.deepEqual(await harness([], fakeGcal(), gh).invoke('mission:github'), { ok: false, reason: 'gh-failed' });
});

test('mission:github-open opens only an id from the last fetch, never a renderer URL', () => {
  const h = harness([]);
  h.send('mission:github-open', 'https://evil.example.com');
  h.send('mission:github-open', 'prs:9');
  h.send('mission:github-open', 'prs:0');
  assert.deepEqual(h.opened, ['https://github.com/o/r/pull/1']);
});

test('gcal-import-client: the file comes from a native dialog in main, never from the renderer', async () => {
  const handlers = new Map();
  const imported = [];
  const gc = {
    ...fakeGcal(),
    status: () => ({ configured: imported.length > 0, connected: false }),
    importClient: (file) => imported.push(file),
  };
  let answer = 'C:\Downloads\client_secret_1.json';
  registerMissionIpc({
    gcal: gc,
    github: fakeGithub(),
    ipcMain: { handle: (ch, fn) => handlers.set(ch, fn), on: () => {} },
    getModel: () => 'haiku',
    getEnv: () => ({}),
    pickClientFile: async () => answer,
  });
  const res = await handlers.get('mission:gcal-import-client')({}, 'C:\evil.json');
  assert.deepEqual(res, { ok: true, gcal: { configured: true, connected: false } });
  assert.deepEqual(imported, ['C:\Downloads\client_secret_1.json']);
  answer = null;
  assert.deepEqual(await handlers.get('mission:gcal-import-client')({}), { ok: false, reason: 'cancelled' });
});

// ---- cal-update / cal-weather ------------------------------------------------

const EDIT = { title: 'Trackday', start: '2026-10-14T10:00:00+02:00', end: '2026-10-14T17:00:00+02:00', allDay: false, location: '' };

function editHarness(events = []) {
  const gc = fakeGcal(events);
  const updates = [];
  gc.updateEvent = async (id, draft) => {
    updates.push({ id, draft });
    return { event: { id, ...draft, editable: true } };
  };
  const handlers = new Map();
  const weatherCalls = [];
  registerMissionIpc({
    gcal: gc,
    weather: {
      forEvents: async (evs, rules) => {
        weatherCalls.push({ evs, rules });
        return { e1: { tMin: 1, tMax: 2, rain: 0, wind: 5, place: 'X' } };
      },
    },
    ipcMain: { handle: (ch, fn) => handlers.set(ch, fn), on: () => {} },
    getModel: () => 'haiku',
    getEnv: () => ({}),
    run: async () => {
      throw new Error('no model call expected');
    },
  });
  return { invoke: (ch, arg) => handlers.get(ch)({}, arg), updates, weatherCalls };
}

test('cal-update validates id and draft in main, then hands them to gcal (no model)', async () => {
  const h = editHarness();
  for (const bad of [null, {}, { id: '../x', draft: EDIT }, { id: 42, draft: EDIT }]) {
    assert.deepEqual(await h.invoke('mission:cal-update', bad), { ok: false, reason: 'bad-draft' });
  }
  const backwards = { ...EDIT, end: '2026-10-14T09:00:00+02:00' };
  assert.deepEqual(await h.invoke('mission:cal-update', { id: 'e1', draft: backwards }), { ok: false, reason: 'bad-draft' });
  assert.equal(h.updates.length, 0);
  const res = await h.invoke('mission:cal-update', { id: 'e1', draft: { ...EDIT, extra: 'x' } });
  assert.equal(res.ok, true);
  assert.equal(h.updates[0].id, 'e1');
  assert.equal('extra' in h.updates[0].draft, false);
});

test('cal-weather works only from events main listed itself', async () => {
  const h = editHarness([{ id: 'e1', title: 'Trackday', start: '2026-10-14T09:00:00+02:00' }]);
  await h.invoke('mission:cal-agenda');
  const res = await h.invoke('mission:cal-weather', [{ id: 'evil', title: 'Trackday', location: 'http://x' }]);
  assert.equal(res.ok, true);
  assert.deepEqual(h.weatherCalls[0].evs.map((e) => e.id), ['e1']);
  assert.ok(h.weatherCalls[0].rules.tracks.some((t) => t.name === 'Tor Kielce'));
});

test('cal-update is rate-limited: a second save within a second is refused', async () => {
  const h = editHarness();
  assert.equal((await h.invoke('mission:cal-update', { id: 'e1', draft: EDIT })).ok, true);
  assert.deepEqual(await h.invoke('mission:cal-update', { id: 'e2', draft: EDIT }), { ok: false, reason: 'rate-limited' });
  assert.equal(h.updates.length, 1);
});

test('mission IPC on agy: scan reads Gmail itself, agy only sorts in a lean job', async () => {
  const inbox = fakeInbox({ threads: THREADS });
  const calls = [];
  const h = agyHarness({
    gmailInbox: inbox,
    run: async (job) => {
      calls.push(job);
      return {
        ok: true,
        // t2 in trash AND flag: flag wins; 'evil' is not a scanned id; t3 left out -> needsCall.
        answer: { summary: 'ok', trash: [{ threadId: 't1', rule: 'promo' }, { threadId: 't2', rule: 'x' }, { threadId: 'evil', rule: 'x' }], flag: [{ threadId: 't2', reason: 'bank' }], needsCall: [] },
        costUsd: null,
      };
    },
  });
  const res = await h.invoke('mission:mail-preview');
  assert.equal(res.ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].lean, true);
  assert.equal(calls[0].allowed, undefined);
  assert.equal(calls[0].agyEnv, AGY_ENV);
  assert.match(calls[0].prompt, /"threadId":"t1"/);
  assert.equal(res.preview.source, 'gmail-api');
  assert.deepEqual(res.preview.trash.map((r) => r.threadId), ['t1']);
  // Sender and subject are Gmail's, not the model's.
  assert.equal(res.preview.trash[0].from, 'Shop <news@shop.example>');
  assert.deepEqual(res.preview.flag.map((r) => r.threadId), ['t2']);
  assert.deepEqual(res.preview.needsCall.map((r) => r.threadId), ['t3']);

  // Apply goes through the API, no model call, and only previewed ids.
  const applied = await h.invoke('mission:mail-apply', ['t1', 't2', 'evil', 't3']);
  assert.deepEqual(applied, { ok: true, trashed: ['t1', 't3'], failed: [], costUsd: null });
  assert.deepEqual(inbox.trashed, ['t1', 't3']);
  assert.equal(calls.length, 1);
  // A second Apply cannot re-trash.
  assert.equal((await h.invoke('mission:mail-apply', ['t1'])).reason, 'nothing-approved');
});

test('previewFromClassification demotes a keep-sender from trash to needsCall', () => {
  const answer = { summary: '', trash: [{ threadId: 't1', rule: 'r' }, { threadId: 't2', rule: 'r' }], flag: [], needsCall: [] };
  const p = mail.previewFromClassification(answer, THREADS, ['BANK.example', '  ']);
  assert.deepEqual(p.trash.map((r) => r.threadId), ['t1']);
  assert.deepEqual(p.needsCall.map((r) => r.threadId), ['t2', 't3']);
  assert.equal(p.needsCall[0].rule, undefined);
});

test('mission IPC on agy: empty inbox needs no model call; API errors keep their reason', async () => {
  const calls = [];
  const empty = agyHarness({ gmailInbox: fakeInbox(), run: async (job) => calls.push(job) });
  const res = await empty.invoke('mission:mail-preview');
  assert.equal(res.ok, true);
  assert.deepEqual(res.preview.trash, []);
  assert.equal(calls.length, 0);

  const err = new Error('off');
  err.reason = 'gmail-api-disabled';
  const off = agyHarness({ gmailInbox: fakeInbox({ listError: err }), run: async (job) => calls.push(job) });
  assert.deepEqual(await off.invoke('mission:mail-preview'), { ok: false, reason: 'gmail-api-disabled' });
  assert.equal(calls.length, 0);
});

test('mission IPC on agy: a failed trash is reported, the rest still go', async () => {
  const inbox = fakeInbox({ threads: THREADS, failTrash: new Set(['t3']) });
  const h = agyHarness({
    gmailInbox: inbox,
    run: async () => ({ ok: true, answer: { summary: '', trash: [{ threadId: 't1', rule: 'r' }, { threadId: 't3', rule: 'r' }], flag: [], needsCall: [] }, costUsd: null }),
  });
  await h.invoke('mission:mail-preview');
  const res = await h.invoke('mission:mail-apply', ['t1', 't3']);
  assert.deepEqual(res, { ok: true, trashed: ['t1'], failed: [{ threadId: 't3', error: 'gmail-gone' }], costUsd: null });
});

test('mission IPC: gmail inbox connect / disconnect report the grant; disconnect drops an API preview', async () => {
  const inbox = fakeInbox({ connected: false, threads: THREADS });
  const h = agyHarness({
    gmailInbox: inbox,
    run: async () => ({ ok: true, answer: { summary: '', trash: [{ threadId: 't1', rule: 'r' }], flag: [], needsCall: [] }, costUsd: null }),
  });
  assert.equal((await h.invoke('mission:config')).gmailInbox.connected, false);
  const c = await h.invoke('mission:gmail-inbox-connect');
  assert.equal(c.ok, true);
  assert.equal(c.gmailInbox.connected, true);
  assert.equal((await h.invoke('mission:mail-preview')).ok, true);
  const d = await h.invoke('mission:gmail-inbox-disconnect');
  assert.equal(d.gmailInbox.connected, false);
  assert.equal((await h.invoke('mission:mail-apply', ['t1'])).reason, 'nothing-approved');
});
