// ============================================================================
// LunaCore - macOS login-shell PATH hydration
// ----------------------------------------------------------------------------
// GUI-launched Electron apps on macOS inherit launchd's minimal PATH
// (/usr/bin:/bin:/usr/sbin:/sbin), missing Homebrew (/opt/homebrew/bin,
// /usr/local/bin) and native CLI installs (~/.local/bin) where `claude`,
// `agy`, `codex`, and `gemini` live.
//
// This helper queries the user's login shell once on darwin via
// `execFileSync(shell, ['-ilc', 'printf %s "$PATH"'])` with a strict timeout
// and merges the result with safe macOS fallback directories. On Windows and
// other platforms it is a no-op so existing behaviour is untouched.
// ============================================================================

'use strict';

const os = require('os');
const path = require('path');
const childProcess = require('child_process');
const { resolvePlatform, defaultShell } = require('./platform');

const SHELL_PATH_TIMEOUT_MS = 4000;
const SHELL_PATH_MAX_BUFFER = 1024 * 1024;
const SHELL_PATH_ARGS = Object.freeze(['-ilc', 'printf %s "$PATH"']);
const MAC_FALLBACK_DIRS = Object.freeze(['/opt/homebrew/bin', '/usr/local/bin']);

// eslint-disable-next-line no-control-regex
const ANSI_ESCAPE_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

let cachedHydration = null;

/** Standard macOS CLI directories merged as a safe fallback alongside login PATH. */
function macFallbackPaths(homeDir) {
  const home = typeof homeDir === 'string' && homeDir.trim() ? homeDir.trim() : os.homedir();
  const out = [...MAC_FALLBACK_DIRS];
  if (home) out.push(path.posix.join(home, '.local', 'bin'));
  return out;
}

/** Splits, cleans, and deduplicates PATH strings or directory lists preserving order. */
function mergePathEntries(sources, sep = ':') {
  const seen = new Set();
  const out = [];
  const items = Array.isArray(sources) ? sources : [sources];
  for (const src of items) {
    if (typeof src !== 'string' || !src) continue;
    for (const raw of src.split(sep)) {
      const entry = raw.trim().replace(/^["']|["']$/g, '');
      if (!entry || CONTROL_CHAR_RE.test(entry) || seen.has(entry)) continue;
      seen.add(entry);
      out.push(entry);
    }
  }
  return out.join(sep);
}

/**
 * Extracts the PATH line from login-shell stdout. Takes the last non-empty
 * line after stripping ANSI codes so interactive startup banners in ~/.zshrc
 * cannot corrupt PATH. Returns '' when the output does not look like a PATH.
 */
function parseShellPathOutput(stdout) {
  const cleaned = String(stdout || '').replace(ANSI_ESCAPE_RE, '');
  const lines = cleaned
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (!lines.length) return '';
  const candidate = lines[lines.length - 1];
  if (!candidate || CONTROL_CHAR_RE.test(candidate) || !candidate.includes('/')) return '';
  return candidate;
}

/** Finds the existing PATH key in an env object (Windows may use `Path`). */
function findPathKey(env) {
  if (!env || typeof env !== 'object') return 'PATH';
  return Object.keys(env).find((k) => k.toLowerCase() === 'path') || 'PATH';
}

/** Default PTY shell args for the target platform (`['-l']` on macOS, `[]` elsewhere). */
function defaultShellArgs(opts = {}) {
  return resolvePlatform(opts) === 'darwin' ? ['-l'] : [];
}

/**
 * Resolves the effective PATH for the target platform without mutating env.
 * On darwin, invokes the user's login shell once and merges any existing PATH
 * plus `/opt/homebrew/bin`, `/usr/local/bin`, and `~/.local/bin`.
 * On non-darwin platforms, returns the existing PATH untouched.
 *
 * @param {{
 *   platform?: string,
 *   env?: Record<string, string|undefined>,
 *   homeDir?: string,
 *   shell?: string,
 *   execFileSync?: Function,
 *   timeoutMs?: number,
 * }} [opts]
 * @returns {{ path: string, source: 'shell'|'fallback'|'skipped', error?: string }}
 */
function resolveLoginShellPath(opts = {}) {
  const platform = resolvePlatform(opts);
  const env = opts.env && typeof opts.env === 'object' ? opts.env : process.env;
  const pathKey = findPathKey(env);
  const currentPath = typeof env[pathKey] === 'string' ? env[pathKey] : '';

  if (platform !== 'darwin') {
    return { path: currentPath, source: 'skipped' };
  }

  const execSyncImpl = opts.execFileSync || childProcess.execFileSync;
  const timeout = Number.isInteger(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : SHELL_PATH_TIMEOUT_MS;
  const rawShell = typeof opts.shell === 'string' && opts.shell.trim() && !CONTROL_CHAR_RE.test(opts.shell)
    ? opts.shell.trim()
    : defaultShell({ platform, env });
  const homeDir = typeof opts.homeDir === 'string' && opts.homeDir.trim()
    ? opts.homeDir.trim()
    : (typeof env.HOME === 'string' && env.HOME.trim() ? env.HOME.trim() : os.homedir());
  const fallbacks = macFallbackPaths(homeDir);

  let fromShell = '';
  let errorText = '';
  try {
    const stdout = execSyncImpl(rawShell, [...SHELL_PATH_ARGS], {
      encoding: 'utf8',
      timeout,
      maxBuffer: SHELL_PATH_MAX_BUFFER,
      stdio: ['ignore', 'pipe', 'ignore'],
      shell: false,
      env,
    });
    fromShell = parseShellPathOutput(stdout);
  } catch (err) {
    errorText = err instanceof Error ? err.message : String(err);
  }

  const merged = mergePathEntries([fromShell, currentPath, ...fallbacks], ':');
  if (fromShell) return { path: merged, source: 'shell' };
  return errorText ? { path: merged, source: 'fallback', error: errorText } : { path: merged, source: 'fallback' };
}

/**
 * Hydrates `env.PATH` (default `process.env`) on macOS once per process.
 * Subsequent calls with default options return the cached result without
 * re-spawning the shell. Pass `{ force: true }` or custom `env`/`platform`
 * options in tests to bypass caching.
 *
 * @param {{
 *   platform?: string,
 *   env?: Record<string, string|undefined>,
 *   homeDir?: string,
 *   shell?: string,
 *   execFileSync?: Function,
 *   timeoutMs?: number,
 *   force?: boolean,
 * }} [opts]
 * @returns {{ hydrated: boolean, path: string, source: 'shell'|'fallback'|'skipped', error?: string }}
 */
function hydrateProcessPath(opts = {}) {
  const useCache = !opts.force && !opts.env && !opts.platform && !opts.execFileSync && !opts.shell && !opts.homeDir;
  if (useCache && cachedHydration) return cachedHydration;

  const targetEnv = opts.env && typeof opts.env === 'object' ? opts.env : process.env;
  const res = resolveLoginShellPath({ ...opts, env: targetEnv });
  const hydrated = res.source !== 'skipped' && Boolean(res.path);
  if (hydrated) {
    targetEnv[findPathKey(targetEnv)] = res.path;
  }
  const out = { hydrated, ...res };
  if (useCache) cachedHydration = out;
  return out;
}

/** Clears the once-per-process hydration cache (for unit tests). */
function resetShellPathCache() {
  cachedHydration = null;
}

module.exports = {
  resolveLoginShellPath,
  hydrateProcessPath,
  resetShellPathCache,
  mergePathEntries,
  parseShellPathOutput,
  macFallbackPaths,
  defaultShellArgs,
  SHELL_PATH_TIMEOUT_MS,
  SHELL_PATH_MAX_BUFFER,
  SHELL_PATH_ARGS,
  MAC_FALLBACK_DIRS,
};
