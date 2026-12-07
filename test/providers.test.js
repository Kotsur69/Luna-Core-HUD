// Tests for the AI-provider template catalog. buildProfileFromTemplate is the
// security boundary: it is the ONLY place a renderer-supplied string (an API
// key, a model name) ever becomes part of a profile's `env`, which flows
// straight into pty.spawn(). The set of env VAR NAMES a profile can ever carry
// is fixed by the shipped template (config/providers.json), never by anything
// the renderer sends - only the substituted VALUES are user-controlled.

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  loadProviders,
  getProviderTemplate,
  normalizeProviderTemplate,
  normalizeCliCommand,
  providerCliBinary,
  allowedEnvKeys,
  buildProfileFromTemplate,
  isCcrTemplate,
  isCcrProfile,
  ENV_KEY_DENY_RE,
} = require('../src/providers');

test('loadProviders reads the shipped catalog and every entry normalizes', () => {
  const { providers } = loadProviders();
  assert.ok(providers.length >= 8, `expected several shipped providers, got ${providers.length}`);
  const ids = providers.map((p) => p.id);
  for (const id of ['claude-cloud', 'lm-studio', 'glm', 'kimi', 'ollama', 'codex', 'gemini', 'grok', 'openai-compatible']) {
    assert.ok(ids.includes(id), `missing shipped provider: ${id}`);
  }
});

test('getProviderTemplate finds by id, otherwise null', () => {
  const { providers } = loadProviders();
  assert.equal(getProviderTemplate(providers, 'kimi').id, 'kimi');
  assert.equal(getProviderTemplate(providers, 'no-such-id'), null);
  assert.equal(getProviderTemplate([], 'kimi'), null);
});

test('normalizeProviderTemplate rejects entries without id, label, or wireVia', () => {
  assert.equal(normalizeProviderTemplate({ label: 'X', wireVia: 'direct' }), null);
  assert.equal(normalizeProviderTemplate({ id: 'x', wireVia: 'direct' }), null);
  assert.equal(normalizeProviderTemplate({ id: 'x', label: 'X' }), null);
});

test('normalizeProviderTemplate rejects an unknown wireVia', () => {
  assert.equal(normalizeProviderTemplate({ id: 'x', label: 'X', wireVia: 'telepathy' }), null);
});

test('normalizeProviderTemplate rejects non-objects', () => {
  assert.equal(normalizeProviderTemplate(null), null);
  assert.equal(normalizeProviderTemplate('x'), null);
  assert.equal(normalizeProviderTemplate(42), null);
});

test('normalizeProviderTemplate keeps only string values in envTemplate', () => {
  const t = normalizeProviderTemplate({
    id: 'x',
    label: 'X',
    wireVia: 'direct',
    envTemplate: { OK: 'yes', NUMBER: 8080, NESTED: { a: 1 } },
  });
  assert.deepEqual(t.envTemplate, { OK: 'yes' });
});

test('normalizeProviderTemplate coerces junk boolean/string fields to safe defaults', () => {
  const t = normalizeProviderTemplate({
    id: 'x',
    label: 'X',
    wireVia: 'direct',
    requiresApiKey: 'yes', // not === true -> false
    requiresBaseUrl: 1, // not === true -> false
    autoModel: 'yes', // not === true -> false
    defaultModel: 42, // not a string -> ''
    defaultFastModel: null, // not a string -> ''
    ccrProviderType: {}, // not a string -> ''
    docsUrl: [], // not a string -> ''
  });
  assert.equal(t.requiresApiKey, false);
  assert.equal(t.requiresBaseUrl, false);
  assert.equal(t.autoModel, false);
  assert.equal(t.defaultModel, '');
  assert.equal(t.defaultFastModel, '');
  assert.equal(t.ccrProviderType, '');
  assert.equal(t.docsUrl, '');
});

test('normalizeProviderTemplate drops envTemplate keys matching the deny-list', () => {
  const t = normalizeProviderTemplate({
    id: 'x',
    label: 'X',
    wireVia: 'direct',
    envTemplate: { ANTHROPIC_AUTH_TOKEN: '{{apiKey}}', PATH: '/evil', NODE_OPTIONS: '--inspect' },
  });
  assert.deepEqual(t.envTemplate, { ANTHROPIC_AUTH_TOKEN: '{{apiKey}}' });
});

test('ENV_KEY_DENY_RE matches the dangerous prefixes it is meant to block', () => {
  for (const key of ['PATH', 'Path', 'NODE_OPTIONS', 'ELECTRON_RUN_AS_NODE', 'LD_PRELOAD', 'DYLD_INSERT_LIBRARIES', 'PYTHONPATH', 'npm_config_x']) {
    assert.ok(ENV_KEY_DENY_RE.test(key), `expected deny-list to match ${key}`);
  }
  for (const key of ['ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_MODEL']) {
    assert.ok(!ENV_KEY_DENY_RE.test(key), `expected deny-list to allow ${key}`);
  }
});

test('allowedEnvKeys returns exactly the envTemplate key set', () => {
  const t = normalizeProviderTemplate({
    id: 'x',
    label: 'X',
    wireVia: 'direct',
    envTemplate: { ANTHROPIC_BASE_URL: 'https://x', ANTHROPIC_AUTH_TOKEN: '{{apiKey}}' },
  });
  assert.deepEqual([...allowedEnvKeys(t)].sort(), ['ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL']);
});

test('buildProfileFromTemplate fills placeholders and never invents extra env keys', () => {
  const { providers } = loadProviders();
  const kimi = getProviderTemplate(providers, 'kimi');
  const result = buildProfileFromTemplate(kimi, { id: 'kimi', label: 'Kimi', apiKey: 'sk-test-123' });
  assert.equal(result.ok, true);
  assert.equal(result.profile.id, 'kimi');
  assert.equal(result.profile.command, 'claude');
  assert.equal(result.profile.templateId, 'kimi');
  assert.equal(result.profile.env.ANTHROPIC_AUTH_TOKEN, 'sk-test-123');
  assert.equal(result.profile.env.ANTHROPIC_MODEL, 'kimi-k2-0905-preview'); // falls back to defaultModel
  assert.deepEqual(Object.keys(result.profile.env).sort(), [...allowedEnvKeys(kimi)].sort());
});

test('buildProfileFromTemplate honors an explicit model over the template default', () => {
  const { providers } = loadProviders();
  const kimi = getProviderTemplate(providers, 'kimi');
  const result = buildProfileFromTemplate(kimi, { id: 'kimi', label: 'Kimi', apiKey: 'k', model: 'kimi-custom' });
  assert.equal(result.profile.env.ANTHROPIC_MODEL, 'kimi-custom');
});

test('buildProfileFromTemplate fills every env key of the multi-key glm template correctly', () => {
  const { providers } = loadProviders();
  const glm = getProviderTemplate(providers, 'glm');
  const result = buildProfileFromTemplate(glm, {
    id: 'glm',
    label: 'GLM',
    apiKey: 'glm-key',
    model: 'glm-custom',
    fastModel: 'glm-custom-flash',
  });
  assert.equal(result.ok, true);
  const { env } = result.profile;
  assert.equal(env.ANTHROPIC_AUTH_TOKEN, 'glm-key');
  // {{model}} is reused across every "default X model" slot.
  for (const key of [
    'ANTHROPIC_MODEL',
    'ANTHROPIC_DEFAULT_OPUS_MODEL',
    'ANTHROPIC_DEFAULT_SONNET_MODEL',
    'ANTHROPIC_DEFAULT_FABLE_MODEL',
    'CLAUDE_CODE_SUBAGENT_MODEL',
  ]) {
    assert.equal(env[key], 'glm-custom', `${key} should carry the model`);
  }
  // {{fastModel}} is reused across the "fast" slots.
  assert.equal(env.ANTHROPIC_DEFAULT_HAIKU_MODEL, 'glm-custom-flash');
  assert.equal(env.ANTHROPIC_SMALL_FAST_MODEL, 'glm-custom-flash');
  // A static value with no {{placeholder}} passes through unchanged.
  assert.equal(env.API_TIMEOUT_MS, '3000000');
  assert.deepEqual(Object.keys(env).sort(), [...allowedEnvKeys(glm)].sort());
});

test('buildProfileFromTemplate falls back to the template defaultFastModel when none is given', () => {
  const { providers } = loadProviders();
  const glm = getProviderTemplate(providers, 'glm');
  const result = buildProfileFromTemplate(glm, { id: 'glm', label: 'GLM', apiKey: 'k' });
  assert.equal(result.ok, true);
  assert.equal(result.profile.env.ANTHROPIC_SMALL_FAST_MODEL, 'glm-5.3-flash');
  assert.equal(result.profile.env.ANTHROPIC_DEFAULT_HAIKU_MODEL, 'glm-5.3-flash');
});

test('buildProfileFromTemplate rejects a renderer-supplied env key that is not in the template', () => {
  // Simulates a malicious/buggy renderer payload trying to smuggle an extra
  // env var through the `extraEnv` escape hatch - it must be silently dropped,
  // not merged in, since that is exactly the RCE-shaped surface this guards.
  const { providers } = loadProviders();
  const kimi = getProviderTemplate(providers, 'kimi');
  const result = buildProfileFromTemplate(kimi, {
    id: 'kimi',
    label: 'Kimi',
    apiKey: 'k',
    extraEnv: { LD_PRELOAD: '/evil.so', NODE_OPTIONS: '--inspect=0.0.0.0:9229', RANDOM_KEY: 'x' },
  });
  assert.equal(result.ok, true);
  assert.equal(result.profile.env.LD_PRELOAD, undefined);
  assert.equal(result.profile.env.NODE_OPTIONS, undefined);
  assert.equal(result.profile.env.RANDOM_KEY, undefined);
  assert.deepEqual(Object.keys(result.profile.env).sort(), [...allowedEnvKeys(kimi)].sort());
});

test('buildProfileFromTemplate fails when a required API key is missing', () => {
  const { providers } = loadProviders();
  const kimi = getProviderTemplate(providers, 'kimi');
  const result = buildProfileFromTemplate(kimi, { id: 'kimi', label: 'Kimi' });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'missing-api-key');
});

test('buildProfileFromTemplate does not require an API key when the template does not need one', () => {
  const { providers } = loadProviders();
  const lmStudio = getProviderTemplate(providers, 'lm-studio');
  const result = buildProfileFromTemplate(lmStudio, { id: 'lm-studio', label: 'LM Studio' });
  assert.equal(result.ok, true);
  assert.equal(result.profile.env.ANTHROPIC_AUTH_TOKEN, 'lmstudio');
  assert.equal(result.profile.autoModel, true);
});

test('buildProfileFromTemplate rejects when a required base URL is missing', () => {
  // No shipped template requires a base URL anymore (openai-compatible's
  // endpoint is now configured inside CCR's own UI) - the requiresBaseUrl
  // machinery stays in place for a future direct-wired template, so this
  // exercises it against a synthetic one instead of a shipped id.
  const { providers } = loadProviders();
  const generic = getProviderTemplate(providers, 'openai-compatible');
  const patched = { ...generic, requiresBaseUrl: true };
  const result = buildProfileFromTemplate(patched, { id: 'custom', label: 'Custom', apiKey: 'k' });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'missing-base-url');
});

test('buildProfileFromTemplate no longer requires a base URL for the shipped openai-compatible template', () => {
  const { providers } = loadProviders();
  const generic = getProviderTemplate(providers, 'openai-compatible');
  const result = buildProfileFromTemplate(generic, { id: 'custom', label: 'Custom', apiKey: 'k' });
  assert.equal(result.ok, true);
});

test('buildProfileFromTemplate routes a CCR provider\'s ANTHROPIC_AUTH_TOKEN through {{apiKey}}, not a fixed sentinel', () => {
  // Under the corrected design LunaCore never sees the user's real upstream
  // provider secret for a CCR-routed profile - the one credential it does
  // carry is the CCR client API key, flowed through {{apiKey}} exactly like
  // glm/kimi already do.
  const { providers } = loadProviders();
  const generic = getProviderTemplate(providers, 'openai-compatible');
  const result = buildProfileFromTemplate(generic, {
    id: 'custom',
    label: 'Custom',
    apiKey: 'sk-ccr-client-key',
  });
  assert.equal(result.ok, true);
  assert.equal(result.profile.env.ANTHROPIC_AUTH_TOKEN, 'sk-ccr-client-key');
  assert.equal('ccrConfig' in result.profile, false);
});

test('buildProfileFromTemplate omits ANTHROPIC_MODEL/ANTHROPIC_SMALL_FAST_MODEL from env when no model is supplied', () => {
  // CCR templates ship an empty defaultModel/defaultFastModel now - leaving
  // both blank must mean "let CCR's own Router decide", not
  // ANTHROPIC_MODEL="" reaching pty.spawn().
  const { providers } = loadProviders();
  const ollama = getProviderTemplate(providers, 'ollama');
  const result = buildProfileFromTemplate(ollama, { id: 'ollama', label: 'Ollama', apiKey: 'sk-key' });
  assert.equal(result.ok, true);
  assert.equal('ANTHROPIC_MODEL' in result.profile.env, false);
  assert.equal('ANTHROPIC_SMALL_FAST_MODEL' in result.profile.env, false);
});

test('buildProfileFromTemplate writes ANTHROPIC_MODEL/ANTHROPIC_SMALL_FAST_MODEL to env when a model is supplied', () => {
  const { providers } = loadProviders();
  const ollama = getProviderTemplate(providers, 'ollama');
  const result = buildProfileFromTemplate(ollama, {
    id: 'ollama',
    label: 'Ollama',
    apiKey: 'sk-key',
    model: 'llama3.3-custom',
    fastModel: 'llama3.2-custom',
  });
  assert.equal(result.ok, true);
  assert.equal(result.profile.env.ANTHROPIC_MODEL, 'llama3.3-custom');
  assert.equal(result.profile.env.ANTHROPIC_SMALL_FAST_MODEL, 'llama3.2-custom');
});

test('buildProfileFromTemplate requires an API key for every shipped CCR template, including ollama', () => {
  const { providers } = loadProviders();
  for (const id of ['ollama', 'codex', 'gemini', 'grok', 'openai-compatible']) {
    const template = getProviderTemplate(providers, id);
    const entry = id === 'openai-compatible' ? { id, label: 'X', baseUrl: 'https://x' } : { id, label: 'X' };
    const result = buildProfileFromTemplate(template, entry);
    assert.equal(result.ok, false, `expected ${id} to require an api key`);
    assert.equal(result.reason, 'missing-api-key', `expected ${id} to fail with missing-api-key`);
  }
});

test('buildProfileFromTemplate rejects a null/invalid template', () => {
  assert.equal(buildProfileFromTemplate(null, { id: 'x', label: 'X' }).ok, false);
  assert.equal(buildProfileFromTemplate({}, { id: 'x', label: 'X' }).ok, false);
});

test('buildProfileFromTemplate rejects an entry without id or label', () => {
  const { providers } = loadProviders();
  const kimi = getProviderTemplate(providers, 'kimi');
  assert.equal(buildProfileFromTemplate(kimi, { label: 'Kimi', apiKey: 'k' }).ok, false);
  assert.equal(buildProfileFromTemplate(kimi, { id: 'kimi', apiKey: 'k' }).ok, false);
});

test('buildProfileFromTemplate fills a CCR-routed template with the given port', () => {
  const { providers } = loadProviders();
  const ollama = getProviderTemplate(providers, 'ollama');
  const result = buildProfileFromTemplate(ollama, { id: 'ollama', label: 'Ollama', apiKey: 'sk-key', ccrPort: 4090 });
  assert.equal(result.ok, true);
  assert.equal(result.profile.env.ANTHROPIC_BASE_URL, 'http://localhost:4090');
});

test('buildProfileFromTemplate rejects a numeric CCR port outside 1-65535', () => {
  const { providers } = loadProviders();
  const ollama = getProviderTemplate(providers, 'ollama');
  for (const bad of [0, -1, 65536, 70000, Number.NaN, Infinity]) {
    const result = buildProfileFromTemplate(ollama, { id: 'ollama', label: 'Ollama', apiKey: 'sk-key', ccrPort: bad });
    assert.deepEqual(result, { ok: false, reason: 'invalid-port' }, String(bad));
  }
  const edge = buildProfileFromTemplate(ollama, { id: 'ollama', label: 'Ollama', apiKey: 'sk-key', ccrPort: 65535 });
  assert.equal(edge.profile.env.ANTHROPIC_BASE_URL, 'http://localhost:65535');
});

test('buildProfileFromTemplate defaults the CCR port when none is given', () => {
  const { providers } = loadProviders();
  const ollama = getProviderTemplate(providers, 'ollama');
  const result = buildProfileFromTemplate(ollama, { id: 'ollama', label: 'Ollama', apiKey: 'sk-key' });
  assert.equal(result.ok, true);
  assert.match(result.profile.env.ANTHROPIC_BASE_URL, /^http:\/\/localhost:\d+$/);
});

// ---- isCcrTemplate / isCcrProfile ---------------------------------------------------------------

test('isCcrTemplate is true only for a wireVia: ccr template', () => {
  const { providers } = loadProviders();
  assert.equal(isCcrTemplate(getProviderTemplate(providers, 'ollama')), true);
  assert.equal(isCcrTemplate(getProviderTemplate(providers, 'openai-compatible')), true);
  assert.equal(isCcrTemplate(getProviderTemplate(providers, 'kimi')), false);
  assert.equal(isCcrTemplate(getProviderTemplate(providers, 'claude-cloud')), false);
  assert.equal(isCcrTemplate(null), false);
  assert.equal(isCcrTemplate(undefined), false);
});

test('isCcrProfile looks the profile\'s templateId up and defers to isCcrTemplate', () => {
  const { providers } = loadProviders();
  assert.equal(isCcrProfile({ templateId: 'ollama' }, providers), true);
  assert.equal(isCcrProfile({ templateId: 'kimi' }, providers), false);
});

test('isCcrProfile is false for a hand-written profile or an unknown templateId', () => {
  const { providers } = loadProviders();
  assert.equal(isCcrProfile({ templateId: null }, providers), false);
  assert.equal(isCcrProfile({}, providers), false);
  assert.equal(isCcrProfile({ templateId: 'no-such-template' }, providers), false);
  assert.equal(isCcrProfile(null, providers), false);
  assert.equal(isCcrProfile(undefined, providers), false);
});

// ---- localLaunch (lean-launch toggles for local-model tabs) -----------------

test('buildProfileFromTemplate stores a validated localLaunch override', () => {
  const { providers } = loadProviders();
  const lmStudio = getProviderTemplate(providers, 'lm-studio');
  const result = buildProfileFromTemplate(lmStudio, {
    id: 'lm-studio',
    label: 'LM Studio',
    localLaunch: { shim: true, leanMcp: false, leanTools: 'yes', evil: true },
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.profile.localLaunch, { shim: true, leanMcp: false });
});

test('buildProfileFromTemplate leaves localLaunch unset when none is given or the template has none', () => {
  const { providers } = loadProviders();
  const lmStudio = getProviderTemplate(providers, 'lm-studio');
  const plain = buildProfileFromTemplate(lmStudio, { id: 'lm-studio', label: 'LM Studio' });
  assert.equal('localLaunch' in plain.profile, false);

  const kimi = getProviderTemplate(providers, 'kimi');
  const cloud = buildProfileFromTemplate(kimi, { id: 'kimi', label: 'Kimi', apiKey: 'k', localLaunch: { shim: true } });
  assert.equal('localLaunch' in cloud.profile, false);
});

// ---- kimi-code (Kimi Code subscription) -----------------------------------

test('kimi-code builds an x-api-key profile that maps every tier to one model', () => {
  const { providers } = loadProviders();
  const tpl = getProviderTemplate(providers, 'kimi-code');
  assert.ok(tpl, 'kimi-code template is shipped');
  const result = buildProfileFromTemplate(tpl, { id: 'kimi-code', label: 'Kimi Code', apiKey: 'sk-kimi' });
  assert.equal(result.ok, true);
  const env = result.profile.env;
  assert.equal(env.ANTHROPIC_BASE_URL, 'https://api.kimi.ai/coding/');
  assert.equal(env.ANTHROPIC_API_KEY, 'sk-kimi');
  assert.equal(env.ANTHROPIC_AUTH_TOKEN, undefined);
  for (const key of [
    'ANTHROPIC_MODEL', 'ANTHROPIC_DEFAULT_OPUS_MODEL', 'ANTHROPIC_DEFAULT_SONNET_MODEL',
    'ANTHROPIC_DEFAULT_FABLE_MODEL', 'ANTHROPIC_DEFAULT_HAIKU_MODEL', 'ANTHROPIC_SMALL_FAST_MODEL',
    'CLAUDE_CODE_SUBAGENT_MODEL',
  ]) {
    assert.equal(env[key], 'k3-256k', key);
  }
  assert.equal(env.CLAUDE_CODE_MAX_CONTEXT_TOKENS, '262144');
  assert.equal(isCcrTemplate(tpl), false);
});

test('kimi-code refuses a profile without an API key and honours a custom model', () => {
  const { providers } = loadProviders();
  const tpl = getProviderTemplate(providers, 'kimi-code');
  assert.equal(buildProfileFromTemplate(tpl, { id: 'k', label: 'K' }).reason, 'missing-api-key');
  const custom = buildProfileFromTemplate(tpl, { id: 'k', label: 'K', apiKey: 'x', model: 'k3[1m]' });
  assert.equal(custom.profile.env.ANTHROPIC_DEFAULT_HAIKU_MODEL, 'k3[1m]');
});

// ---- native CLI templates (codex-cli, gemini-cli) + openrouter --------------

test('normalizeProviderTemplate accepts wireVia native only with a bare command name', () => {
  const base = { id: 'x', label: 'X', wireVia: 'native' };
  assert.equal(normalizeProviderTemplate({ ...base, command: 'gemini' }).command, 'gemini');
  assert.equal(normalizeProviderTemplate(base), null);
  assert.equal(normalizeProviderTemplate({ ...base, command: 'gemini && rm -rf ~' }), null);
  assert.equal(normalizeProviderTemplate({ ...base, command: '../evil' }), null);
  // A command on a non-native template is ignored - those always launch claude.
  assert.equal(normalizeProviderTemplate({ id: 'y', label: 'Y', wireVia: 'direct', command: 'gemini' }).command, '');
});

test('codex-cli builds a keyless profile that launches the codex CLI', () => {
  const tpl = getProviderTemplate(loadProviders().providers, 'codex-cli');
  assert.ok(tpl, 'codex-cli template is shipped');
  const result = buildProfileFromTemplate(tpl, { id: 'codex-cli', label: 'Codex CLI' });
  assert.equal(result.ok, true);
  assert.equal(result.profile.command, 'codex');
  assert.deepEqual(result.profile.env, {});
  assert.equal(isCcrTemplate(tpl), false);
});

test('antigravity builds a keyless profile that launches agy (Google login)', () => {
  const { providers } = loadProviders();
  assert.equal(getProviderTemplate(providers, 'gemini-cli'), null, 'the retired Gemini CLI template is gone');
  const tpl = getProviderTemplate(providers, 'antigravity');
  assert.ok(tpl, 'antigravity template is shipped');
  assert.equal(tpl.requiresApiKey, false);
  assert.equal(tpl.optionalApiKey, false);
  const result = buildProfileFromTemplate(tpl, { id: 'antigravity-michal', label: 'Antigravity - Michał' });
  assert.equal(result.ok, true);
  assert.equal(result.profile.command, 'agy');
  assert.equal(result.profile.label, 'Antigravity - Michał');
  assert.deepEqual(result.profile.env, {});
});

test('openrouter defaults every tier to the free router and needs a key', () => {
  const tpl = getProviderTemplate(loadProviders().providers, 'openrouter');
  assert.ok(tpl, 'openrouter template is shipped');
  assert.equal(buildProfileFromTemplate(tpl, { id: 'o', label: 'O' }).reason, 'missing-api-key');
  const result = buildProfileFromTemplate(tpl, { id: 'o', label: 'O', apiKey: 'sk-or-test' });
  const env = result.profile.env;
  assert.equal(result.profile.command, 'claude');
  assert.equal(env.ANTHROPIC_BASE_URL, 'https://openrouter.ai/api');
  assert.equal(env.ANTHROPIC_AUTH_TOKEN, 'sk-or-test');
  for (const key of ['ANTHROPIC_MODEL', 'ANTHROPIC_DEFAULT_SONNET_MODEL', 'ANTHROPIC_DEFAULT_HAIKU_MODEL', 'ANTHROPIC_SMALL_FAST_MODEL']) {
    assert.equal(env[key], 'openrouter/free', key);
  }
});

test('a native template can never opt into autoModel', () => {
  const tpl = normalizeProviderTemplate({ id: 'x', label: 'X', wireVia: 'native', command: 'gemini', autoModel: true });
  assert.equal(tpl.autoModel, false);
});

test('buildProfileFromTemplate stores lunaSync only for a native template with an overlay', () => {
  const { providers } = loadProviders();
  const codex = getProviderTemplate(providers, 'codex-cli');
  assert.equal(buildProfileFromTemplate(codex, { id: 'g', label: 'G', lunaSync: true }).profile.lunaSync, true);
  assert.equal(buildProfileFromTemplate(codex, { id: 'g', label: 'G' }).profile.lunaSync, undefined);
  const agy = getProviderTemplate(providers, 'antigravity');
  assert.equal(buildProfileFromTemplate(agy, { id: 'a', label: 'A', lunaSync: true }).profile.lunaSync, undefined);
  const glm = getProviderTemplate(providers, 'glm');
  assert.equal(buildProfileFromTemplate(glm, { id: 'x', label: 'X', apiKey: 'k', lunaSync: true }).profile.lunaSync, undefined);
});

test('native templates may carry fixed shell-safe args; anything else is rejected', () => {
  const base = { id: 'x', label: 'X', wireVia: 'native', command: 'codex' };
  assert.deepEqual(normalizeProviderTemplate({ ...base, args: ['-c', 'model_provider=freellmapi', '-m', 'auto'] }).args, ['-c', 'model_provider=freellmapi', '-m', 'auto']);
  for (const bad of [['a b'], ['$(evil)'], ['x;y'], ['"q"'], [42], 'notarray']) {
    assert.equal(normalizeProviderTemplate({ ...base, args: bad }), null, JSON.stringify(bad));
  }
  assert.deepEqual(normalizeProviderTemplate({ id: 'y', label: 'Y', wireVia: 'direct', args: ['-m', 'x'] }).args, []);
});

test('the FreeLLMAPI templates point every CLI at the local gateway', () => {
  const { providers } = loadProviders();
  const claude = buildProfileFromTemplate(getProviderTemplate(providers, 'freellm-claude'), { id: 'a', label: 'A', apiKey: 'fk' }).profile;
  assert.equal(claude.command, 'claude');
  assert.equal(claude.env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:31415');
  assert.equal(claude.env.ANTHROPIC_AUTH_TOKEN, 'fk');
  const codex = buildProfileFromTemplate(getProviderTemplate(providers, 'freellm-codex'), { id: 'b', label: 'B', apiKey: 'fk' }).profile;
  assert.equal(codex.command, 'codex');
  assert.ok(codex.args.includes('model_providers.freellmapi.base_url=http://127.0.0.1:31415/v1'));
  assert.equal(codex.env.FREELLM_API_KEY, 'fk');
  const geminiTpl = getProviderTemplate(providers, 'freellm-gemini');
  assert.equal(geminiTpl.gatewayHome, true);
  const gemini = buildProfileFromTemplate(geminiTpl, { id: 'c', label: 'C', apiKey: 'fk' }).profile;
  assert.equal(gemini.env.GOOGLE_GEMINI_BASE_URL, 'http://127.0.0.1:31415');
  assert.equal(gemini.env.GEMINI_API_KEY, 'fk');
  for (const id of ['freellm-claude', 'freellm-codex', 'freellm-gemini']) {
    assert.equal(buildProfileFromTemplate(getProviderTemplate(providers, id), { id: 'z', label: 'Z' }).reason, 'missing-api-key', id);
  }
});

// ---- macOS / Windows CLI command normalization -----------------------------

test('normalizeCliCommand strips .exe/.cmd and Windows drive paths on darwin, preserves them on win32', () => {
  assert.equal(normalizeCliCommand('claude.exe', { platform: 'darwin' }), 'claude');
  assert.equal(normalizeCliCommand('codex.cmd --model o3', { platform: 'darwin' }), 'codex --model o3');
  assert.equal(normalizeCliCommand('C:\\Users\\mati\\.local\\bin\\claude.exe --verbose', { platform: 'darwin' }), 'claude --verbose');
  assert.equal(normalizeCliCommand('"C:\\Program Files\\Agy\\agy.exe" --mode plan', { platform: 'darwin' }), 'agy --mode plan');
  assert.equal(normalizeCliCommand('/opt/homebrew/bin/claude --model opus', { platform: 'darwin' }), '/opt/homebrew/bin/claude --model opus');
  assert.equal(normalizeCliCommand('claude', { platform: 'darwin' }), 'claude');

  assert.equal(normalizeCliCommand('claude.exe', { platform: 'win32' }), 'claude.exe');
  assert.equal(normalizeCliCommand('C:\\Users\\mati\\.local\\bin\\claude.exe', { platform: 'win32' }), 'C:\\Users\\mati\\.local\\bin\\claude.exe');
});

test('providerCliBinary and buildProfileFromTemplate produce extensionless CLI commands on darwin', () => {
  const { providers } = loadProviders();
  for (const tpl of providers) {
    const macBin = providerCliBinary(tpl, { platform: 'darwin' });
    assert.doesNotMatch(macBin, /\.exe$|C:\\/i, `${tpl.id}: ${macBin}`);
    const winBin = providerCliBinary(tpl, { platform: 'win32' });
    assert.ok(winBin.length > 0, tpl.id);
  }
  const synthetic = { ...getProviderTemplate(providers, 'codex-cli'), command: 'C:\\tools\\codex.cmd' };
  const macRes = buildProfileFromTemplate(synthetic, { id: 'codex-mac', label: 'Codex' }, { platform: 'darwin' });
  assert.equal(macRes.ok, true);
  assert.equal(macRes.profile.command, 'codex');
});
