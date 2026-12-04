// Tests for src/claudeAuthRecheck.js: a Claude account whose token got a 401
// is re-checked on its own token after a backoff, and the mark is lifted when
// the token works - Mati used to have to click "Token works again" for a
// token that was fine all along.

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  RECHECK_STEPS_MS,
  PROBE_ARGS,
  probeVerdict,
  probeEnv,
  createAuthRecheck,
} = require('../src/claudeAuthRecheck');

const MIN = 60 * 1000;
const envelope = (fields) => JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'OK', ...fields });

test('probeVerdict: a clean answer or a usage limit means the token authenticates', () => {
  assert.equal(probeVerdict({ stdout: envelope() }), 'ok');
  assert.equal(probeVerdict({ error: 'limit', detail: "You've hit your 5-hour limit" }), 'ok', 'a limit is past the auth check');
  assert.equal(probeVerdict({ stdout: envelope({ is_error: true, result: "You've hit your 5-hour limit · resets 9:40pm" }) }), 'ok', 'the limit in the envelope too');
  assert.equal(probeVerdict({ error: 'limit', detail: 'API Error: 401 OAuth access token is invalid. limit' }), 'rejected', 'a 401 wins');
});

test('a mark cleared by someone else during the probe: no recovered notice, no new probe', async () => {
  const clock = { now: RECHECK_STEPS_MS[0] };
  const recovered = [];
  const recheck = createAuthRecheck({
    accounts: {
      authFailedAccounts: () => [{ id: 'a1', label: 'Work', since: 0 }],
      authLayerOf: () => ({ CLAUDE_CODE_OAUTH_TOKEN: 't' }),
      clearAuthFailed: (id, since) => {
        assert.equal(since, 0, 'the checked mark travels along');
        return { ok: true, changed: false };
      },
    },
    runProbe: async () => ({ stdout: envelope() }),
    baseEnv: () => ({}),
    now: () => clock.now,
    onRecovered: (a) => recovered.push(a),
  });
  await recheck.tick();
  assert.deepEqual(recovered, []);
});

test('probeVerdict: a 401 in any form is still rejected; anything else is unknown', () => {
  assert.equal(probeVerdict({ stdout: envelope({ is_error: true, result: 'API Error: 401 OAuth access token is invalid.' }) }), 'rejected');
  assert.equal(probeVerdict({ error: 'failed', detail: 'Command failed', stderr: 'authentication_error: invalid x-api-key' }), 'rejected');
  assert.equal(probeVerdict({ stdout: envelope({ is_error: true, result: 'API Error: 500 Internal server error' }) }), 'unknown');
  assert.equal(probeVerdict({ error: 'timeout' }), 'unknown');
  assert.equal(probeVerdict({ error: 'noClaude' }), 'unknown');
  assert.equal(probeVerdict({ stdout: 'not json' }), 'unknown');
  assert.equal(probeVerdict(null), 'unknown');
});

test('PROBE_ARGS: the cheapest headless call - haiku, no tools, no MCP, no settings, no session', () => {
  assert.equal(PROBE_ARGS[PROBE_ARGS.indexOf('--model') + 1], 'haiku');
  assert.equal(PROBE_ARGS[PROBE_ARGS.indexOf('--tools') + 1], '');
  assert.ok(PROBE_ARGS.includes('--strict-mcp-config'));
  assert.ok(PROBE_ARGS.includes('--no-session-persistence'));
  assert.equal(PROBE_ARGS[PROBE_ARGS.indexOf('--setting-sources') + 1], '');
});

test('probeEnv: the account token wins - inherited Claude and Anthropic credentials are dropped', () => {
  const env = probeEnv(
    { PATH: 'p', ANTHROPIC_API_KEY: 'key', ANTHROPIC_BASE_URL: 'http://proxy', CLAUDE_CODE_OAUTH_TOKEN: 'old', CLAUDECODE: '1' },
    { CLAUDE_CODE_OAUTH_TOKEN: 'mine', LUNACORE_CLAUDE_ACCOUNT: 'a1' },
  );
  assert.deepEqual(env, { PATH: 'p', CLAUDE_CODE_OAUTH_TOKEN: 'mine', LUNACORE_CLAUDE_ACCOUNT: 'a1' });
  assert.equal(probeEnv({ PATH: 'p' }, {}), null, 'no token of its own: no probe');
});

/** A fake account store and probe driven by a manual clock. */
function setup({ verdicts = [], failed = [{ id: 'a1', label: 'Work', since: 0 }] } = {}) {
  const clock = { now: 0 };
  const state = { failed: [...failed], cleared: [], probes: [], recovered: [], lines: [] };
  const accounts = {
    authFailedAccounts: () => state.failed.map((a) => ({ ...a })),
    authLayerOf: (id) => ({ CLAUDE_CODE_OAUTH_TOKEN: `tok-${id}`, LUNACORE_CLAUDE_ACCOUNT: id }),
    clearAuthFailed: (id) => {
      state.cleared.push(id);
      state.failed = state.failed.filter((a) => a.id !== id);
      return { ok: true };
    },
  };
  const queue = [...verdicts];
  const recheck = createAuthRecheck({
    accounts,
    runProbe: async (id, env) => {
      state.probes.push({ id, at: clock.now, token: env.CLAUDE_CODE_OAUTH_TOKEN });
      return queue.length ? queue.shift() : { error: 'timeout' };
    },
    baseEnv: () => ({ PATH: 'p' }),
    now: () => clock.now,
    log: (l) => state.lines.push(l),
    onRecovered: (a) => state.recovered.push(a),
  });
  return { clock, state, recheck };
}

test('a rejected token is re-checked after the first step and the mark is lifted when it works', async () => {
  const { clock, state, recheck } = setup({ verdicts: [{ stdout: envelope() }] });
  await recheck.tick();
  assert.equal(state.probes.length, 0, 'not before the first step');
  clock.now = RECHECK_STEPS_MS[0];
  await recheck.tick();
  assert.deepEqual(state.probes, [{ id: 'a1', at: RECHECK_STEPS_MS[0], token: 'tok-a1' }], 'probed on its own token');
  assert.deepEqual(state.cleared, ['a1']);
  assert.deepEqual(state.recovered, [{ id: 'a1', label: 'Work' }]);
  assert.match(state.lines.join('\n'), /"Work" token works again/);
  clock.now += 10 * RECHECK_STEPS_MS[RECHECK_STEPS_MS.length - 1];
  await recheck.tick();
  assert.equal(state.probes.length, 1, 'nothing left to check');
});

test('a token still rejected backs off through the steps, then hourly, and stays marked', async () => {
  const rejected = { stdout: envelope({ is_error: true, result: 'API Error: 401 OAuth access token is invalid.' }) };
  const { clock, state, recheck } = setup({ verdicts: Array.from({ length: 10 }, () => rejected) });
  const due = [];
  let at = 0;
  for (const step of [...RECHECK_STEPS_MS, RECHECK_STEPS_MS[RECHECK_STEPS_MS.length - 1]]) {
    at += step;
    due.push(at);
  }
  for (const t of due) {
    clock.now = t - 1;
    await recheck.tick();
    clock.now = t;
    await recheck.tick();
  }
  assert.deepEqual(state.probes.map((p) => p.at), due);
  assert.deepEqual(state.cleared, []);
});

test('a probe whose answer is unknown (timeout, no claude) is retried on the same backoff, never clears', async () => {
  const { clock, state, recheck } = setup({ verdicts: [{ error: 'timeout' }, { stdout: envelope() }] });
  clock.now = RECHECK_STEPS_MS[0];
  await recheck.tick();
  assert.deepEqual(state.cleared, []);
  clock.now = RECHECK_STEPS_MS[0] + RECHECK_STEPS_MS[1];
  await recheck.tick();
  assert.deepEqual(state.cleared, ['a1']);
});

test('a mark cleared by hand (Token works again) or a removed account is forgotten; a new mark starts over', async () => {
  const { clock, state, recheck } = setup({ verdicts: [{ error: 'timeout' }, { stdout: envelope() }] });
  clock.now = RECHECK_STEPS_MS[0];
  await recheck.tick();
  state.failed = [];
  await recheck.tick();
  // Marked again later: the backoff starts from the new mark, not the old attempt count.
  state.failed = [{ id: 'a1', label: 'Work', since: 50 * MIN }];
  clock.now = 50 * MIN + RECHECK_STEPS_MS[0];
  await recheck.tick();
  assert.deepEqual(state.probes.map((p) => p.at), [RECHECK_STEPS_MS[0], 50 * MIN + RECHECK_STEPS_MS[0]]);
  assert.deepEqual(state.cleared, ['a1']);
});

test('ticks never overlap: a slow probe is not started twice', async () => {
  const clock = { now: RECHECK_STEPS_MS[0] };
  let release;
  let probes = 0;
  const recheck = createAuthRecheck({
    accounts: {
      authFailedAccounts: () => [{ id: 'a1', label: 'Work', since: 0 }],
      authLayerOf: () => ({ CLAUDE_CODE_OAUTH_TOKEN: 't' }),
      clearAuthFailed: () => ({ ok: true }),
    },
    runProbe: () => {
      probes += 1;
      return new Promise((r) => { release = r; });
    },
    baseEnv: () => ({}),
    now: () => clock.now,
  });
  const first = recheck.tick();
  await recheck.tick();
  assert.equal(probes, 1);
  release({ stdout: envelope() });
  await first;
});

test('a throwing probe is logged and retried later, never thrown out of tick', async () => {
  const lines = [];
  const clock = { now: RECHECK_STEPS_MS[0] };
  const recheck = createAuthRecheck({
    accounts: {
      authFailedAccounts: () => [{ id: 'a1', label: 'Work', since: 0 }],
      authLayerOf: () => ({ CLAUDE_CODE_OAUTH_TOKEN: 't' }),
      clearAuthFailed: () => ({ ok: true }),
    },
    runProbe: async () => {
      throw new Error('spawn EPERM');
    },
    baseEnv: () => ({}),
    now: () => clock.now,
    log: (l) => lines.push(l),
  });
  await recheck.tick();
  assert.match(lines.join('\n'), /re-check of "Work" failed: spawn EPERM/);
});
