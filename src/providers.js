// ============================================================================
// LunaCore - AI provider templates
// ----------------------------------------------------------------------------
// A "provider" (LM Studio, Ollama, Kimi, GLM, Codex, Gemini, Grok, a generic
// OpenAI-compatible endpoint, ...) is a TEMPLATE, shipped read-only in
// config/providers.json. buildProfileFromTemplate() turns one, plus whatever
// the user filled in (an API key, a model name), into a plain profile object
// in the EXACT shape src/profiles.js already understands. Every downstream
// consumer - spawnInto(), the renderer's profile switcher, /ask, lmstudio.js -
// needs zero changes: a generated profile is indistinguishable from a
// hand-written one in config/profiles.local.json.
//
// SECURITY BOUNDARY: profile.env ends up in pty.spawn()'s environment for a
// real child process, so this is the one place a renderer-supplied string
// must never become an env VAR NAME - only a value. The set of names a
// profile can ever carry is fixed by the template's own `envTemplate` keys
// (a shipped, code-reviewed file); anything the caller passes under
// `extraEnv` is filled into KNOWN placeholders only and any key outside that
// fixed set is silently dropped, never merged in. ENV_KEY_DENY_RE is
// defense-in-depth on top of that, in case a future template itself is ever
// malformed (PATH, NODE_*, LD_*, ... are never something a template should
// set at all).
// ============================================================================

'use strict';

const fs = require('fs');
const paths = require('./paths');
const { isWinPlatform } = require('./platform');
const { hasText, normalizeText } = require('./localized');
const { normalizeLocalLaunch } = require('./locallaunch');

const WIN_BIN_EXT_RE = /\.(exe|cmd|bat|ps1)$/i;
const WIN_ABS_PATH_RE = /^(?:[A-Za-z]:[\\/]|\\\\)/;

/**
 * Normalizes a CLI command string for the target platform:
 * - Windows (`win32`): returned trimmed and unchanged.
 * - macOS / POSIX (`darwin`/`linux`): strips Windows drive paths (`C:\...`)
 *   and launcher extensions (`.exe`, `.cmd`, `.bat`, `.ps1`) from the binary
 *   token so profiles synced from Windows run cleanly on macOS, while keeping
 *   POSIX paths (`/opt/homebrew/bin/claude`) and bare names untouched.
 *
 * @param {unknown} command
 * @param {{platform?:string}|string} [opts]
 * @returns {string}
 */
function normalizeCliCommand(command, opts = {}) {
  if (typeof command !== 'string') return '';
  const trimmed = command.trim();
  if (!trimmed || isWinPlatform(opts)) return trimmed;

  const m = /^(?:"([^"]+)"|'([^']+)'|(\S+))([\s\S]*)$/.exec(trimmed);
  if (!m) return trimmed;
  const rawBin = m[1] || m[2] || m[3] || '';
  const rest = m[4] || '';
  if (!WIN_ABS_PATH_RE.test(rawBin) && !WIN_BIN_EXT_RE.test(rawBin)) return trimmed;

  const base = rawBin.split(/[\\/]/).pop() || '';
  const cleanBin = base.replace(WIN_BIN_EXT_RE, '');
  return cleanBin ? `${cleanBin}${rest}` : trimmed;
}

/**
 * Resolves the CLI binary name for a provider template on the target platform
 * (`claude` for direct/ccr templates, or the template's native CLI command).
 * Never returns `.exe` or a Windows drive path on macOS/POSIX.
 *
 * @param {{command?:string}|null|undefined} template
 * @param {{platform?:string}|string} [opts]
 * @returns {string}
 */
function providerCliBinary(template, opts = {}) {
  const raw = template && typeof template.command === 'string' && template.command.trim()
    ? template.command
    : 'claude';
  return normalizeCliCommand(raw, opts);
}

const BASE_FILE = paths.bundled('providers.json');

// 'native' = the template launches another vendor's own agent CLI (codex,
// gemini) instead of `claude`; it signs in with that vendor's account, so no
// key is needed on the free tiers.
const WIRE_VIA_VALUES = new Set(['direct', 'ccr', 'native']);

/** Native CLIs with a Luna overlay - mirrors SYNC_CLIS in src/lunasynclaunch.js. */
const LUNA_SYNC_COMMANDS = new Set(['codex', 'gemini']);

/** A native template's command: one bare executable name, never a path or shell syntax. */
const NATIVE_COMMAND_RE = /^[a-z][a-z0-9-]*$/;

/** A native template's fixed args are typed into the tab's shell: no spaces, quotes, $, ;, |, &, (). */
const NATIVE_ARG_RE = /^[A-Za-z0-9._:/=@-]+$/;
/** A chain id from config/freechains.json (src/freechains.js shape). */
const FALLBACK_CHAIN_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const MAX_NATIVE_ARGS = 24;

/** Env var name prefixes a provider template must never be allowed to set. */
const ENV_KEY_DENY_RE = /^(PATH|Path|NODE_|ELECTRON_|LD_|DYLD_|PYTHON|npm_)/;

/** The port a locally-managed claude-code-router instance listens on. */
const DEFAULT_CCR_PORT = 3456;

/** Safe read + JSON parse. Returns null when the file is missing or invalid. */
function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/** Validates and normalizes one provider template. Returns an object or null. */
function normalizeProviderTemplate(p) {
  if (!p || typeof p !== 'object') return null;
  if (typeof p.id !== 'string' || !p.id) return null;
  if (!hasText(p.label)) return null;
  if (!WIRE_VIA_VALUES.has(p.wireVia)) return null;
  const isNative = p.wireVia === 'native';
  if (isNative && !(typeof p.command === 'string' && NATIVE_COMMAND_RE.test(p.command))) return null;
  let args = [];
  if (isNative && p.args !== undefined) {
    const valid = Array.isArray(p.args) && p.args.length <= MAX_NATIVE_ARGS && p.args.every((a) => typeof a === 'string' && NATIVE_ARG_RE.test(a));
    if (!valid) return null;
    args = [...p.args];
  }

  const rawEnvTemplate =
    p.envTemplate && typeof p.envTemplate === 'object' && !Array.isArray(p.envTemplate)
      ? p.envTemplate
      : {};
  const envTemplate = Object.fromEntries(
    Object.entries(rawEnvTemplate).filter(
      ([k, v]) => typeof v === 'string' && !ENV_KEY_DENY_RE.test(k)
    )
  );

  return {
    id: p.id,
    label: normalizeText(p.label),
    wireVia: p.wireVia,
    requiresApiKey: p.requiresApiKey === true,
    // Shows the key field without requiring it (a paid key later, account login now).
    optionalApiKey: p.optionalApiKey === true,
    command: isNative ? p.command : '',
    args,
    // The tab always runs on a LunaCore-owned CLI home (src/lunasynclaunch.js).
    gatewayHome: isNative && p.gatewayHome === true,
    requiresBaseUrl: p.requiresBaseUrl === true,
    // autoModel injects ANTHROPIC_MODEL - meaningless for a non-claude CLI.
    autoModel: !isNative && p.autoModel === true,
    defaultModel: typeof p.defaultModel === 'string' ? p.defaultModel : '',
    defaultFastModel: typeof p.defaultFastModel === 'string' ? p.defaultFastModel : '',
    ccrProviderType: typeof p.ccrProviderType === 'string' ? p.ccrProviderType : '',
    docsUrl: typeof p.docsUrl === 'string' ? p.docsUrl : '',
    envTemplate,
    // Default launch settings for local-model tabs (src/locallaunch.js); null
    // for every provider that is not a local endpoint.
    localLaunch: normalizeLocalLaunch(p.localLaunch),
    // Default free-model fallback chain (config/freechains.json) for a
    // claude tab behind a gateway; src/fallbackproxy.js walks it.
    fallbackChain: !isNative && typeof p.fallbackChain === 'string' && FALLBACK_CHAIN_RE.test(p.fallbackChain)
      ? p.fallbackChain
      : null,
  };
}

/**
 * Loads the shipped provider catalog (config/providers.json). No local
 * override: this is a template list, not per-machine state - see
 * config/profiles.local.json for where a generated profile (with its secret)
 * actually lands.
 * @returns {{providers: Array}}
 */
function loadProviders() {
  const base = readJson(BASE_FILE);
  const raw = base && Array.isArray(base.providers) ? base.providers : [];
  const providers = raw.map(normalizeProviderTemplate).filter(Boolean);
  return { providers };
}

/** Returns the template with the given id, or null. */
function getProviderTemplate(providers, id) {
  return providers.find((p) => p.id === id) || null;
}

/**
 * The exact set of env var names a template is permitted to write.
 * @param {{envTemplate: Object}} template
 * @returns {Set<string>}
 */
function allowedEnvKeys(template) {
  return new Set(Object.keys((template && template.envTemplate) || {}));
}

/** Replaces every {{name}} token in `str` with `vars[name]` (or ''). */
function fillTemplate(str, vars) {
  return str.replace(/\{\{(\w+)\}\}/g, (_m, name) =>
    Object.prototype.hasOwnProperty.call(vars, name) ? String(vars[name]) : ''
  );
}

/**
 * Builds a plain profile object (same shape as normalizeProfile()'s output)
 * from a provider template plus user-supplied values. Never throws.
 *
 * @param {Object} template a normalized entry from loadProviders()
 * @param {{id?:string, label?:string, apiKey?:string, model?:string,
 *   fastModel?:string, baseUrl?:string, ccrPort?:number,
 *   extraEnv?:Object}} entry
 * @returns {{ok:true, profile:Object}|{ok:false, reason:string}}
 */
function buildProfileFromTemplate(template, entry, opts = {}) {
  if (!template || typeof template !== 'object' || !WIRE_VIA_VALUES.has(template.wireVia)) {
    return { ok: false, reason: 'invalid-template' };
  }
  const e = entry && typeof entry === 'object' ? entry : {};
  if (typeof e.id !== 'string' || !e.id) return { ok: false, reason: 'missing-id' };
  if (!hasText(e.label)) return { ok: false, reason: 'missing-label' };

  const apiKey = typeof e.apiKey === 'string' ? e.apiKey.trim() : '';
  if (template.requiresApiKey && !apiKey) return { ok: false, reason: 'missing-api-key' };

  const baseUrl = typeof e.baseUrl === 'string' ? e.baseUrl.trim() : '';
  if (template.requiresBaseUrl && !baseUrl) return { ok: false, reason: 'missing-base-url' };

  // A number outside 1-65535 is a typed rejection (same reason the Settings
  // form uses), never a silent fallback that would repoint the profile at the
  // default port. A missing/non-numeric value still means "the default".
  if (typeof e.ccrPort === 'number' && !(Number.isFinite(e.ccrPort) && e.ccrPort >= 1 && e.ccrPort <= 65535)) {
    return { ok: false, reason: 'invalid-port' };
  }

  const vars = {
    apiKey,
    model: (typeof e.model === 'string' && e.model.trim()) || template.defaultModel,
    fastModel: (typeof e.fastModel === 'string' && e.fastModel.trim()) || template.defaultFastModel,
    baseUrl,
    ccrPort: typeof e.ccrPort === 'number' ? Math.round(e.ccrPort) : DEFAULT_CCR_PORT,
  };

  // A resolved value can legitimately be '' now that the CCR templates carry
  // OPTIONAL {{model}}/{{fastModel}} placeholders with no non-empty default
  // (config/providers.json) - "let CCR's own Router decide" is expressed by
  // NOT writing the key at all, not by writing it as an empty string, which
  // would be worse: pty.spawn() would receive e.g. ANTHROPIC_MODEL="".
  const allowed = allowedEnvKeys(template);
  const env = {};
  for (const key of allowed) {
    const value = fillTemplate(template.envTemplate[key], vars);
    if (value) env[key] = value;
  }
  // `extraEnv` (if ever passed by a caller) may only supply VALUES for keys
  // the template already declares - it can never introduce a new key. This
  // is the actual security check: everything above already only writes keys
  // from `allowed`, so this loop is a no-op by construction, but it stays
  // explicit rather than trusting that invariant silently.
  if (e.extraEnv && typeof e.extraEnv === 'object') {
    for (const [key, value] of Object.entries(e.extraEnv)) {
      if (allowed.has(key) && typeof value === 'string') env[key] = value;
    }
  }

  // Lean-launch toggles only mean something for a template that ships local
  // launch defaults; for any other template an override is dropped.
  const localLaunch = template.localLaunch ? normalizeLocalLaunch(e.localLaunch) : null;
  // The Luna overlay only exists for a vendor CLI with an overlay layout
  // (src/lunasynclaunch.js SYNC_CLIS); `claude` already has the setup.
  const lunaSync = template.wireVia === 'native' && LUNA_SYNC_COMMANDS.has(template.command) && e.lunaSync === true;
  // A chain choice only means something on a template that has one.
  const fallbackChain = template.fallbackChain && typeof e.fallbackChain === 'string' && FALLBACK_CHAIN_RE.test(e.fallbackChain)
    ? e.fallbackChain
    : null;

  return {
    ok: true,
    profile: {
      id: e.id,
      label: normalizeText(e.label),
      command: providerCliBinary(template, opts),
      args: [...(template.args || [])],
      env,
      autoModel: template.autoModel,
      templateId: template.id,
      ...(localLaunch ? { localLaunch } : {}),
      ...(lunaSync ? { lunaSync } : {}),
      ...(fallbackChain ? { fallbackChain } : {}),
    },
  };
}

/**
 * True for a CCR-routed template - one whose profile needs claude-code-router
 * running locally before `claude` can be spawned against it. Pure, no lookup.
 * @param {{wireVia?:string}|null|undefined} template
 * @returns {boolean}
 */
function isCcrTemplate(template) {
  return Boolean(template && template.wireVia === 'ccr');
}

/**
 * Same check as isCcrTemplate(), but starting from a profile (src/profiles.js)
 * instead of a template - looks the profile's own templateId up in `providers`
 * first. False for a hand-written profile (no templateId) or one whose
 * templateId no longer matches a shipped template.
 * @param {{templateId?:string|null}|null|undefined} profile
 * @param {Array<Object>} providers loadProviders().providers
 * @returns {boolean}
 */
function isCcrProfile(profile, providers) {
  if (!profile || typeof profile.templateId !== 'string' || !profile.templateId) return false;
  const template = getProviderTemplate(providers, profile.templateId);
  return isCcrTemplate(template);
}

module.exports = {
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
  DEFAULT_CCR_PORT,
};
