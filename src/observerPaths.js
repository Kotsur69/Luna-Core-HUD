// ============================================================================
// LunaCore - Claude Code session & project path helpers (Windows + macOS/POSIX)
// ----------------------------------------------------------------------------
// Extracted from src/observer.js so path resolution and project-folder
// encoding stay small, testable, and platform-independent without growing
// observer.js.
//
// Claude Code keeps transcripts under:
//   <home>/.claude/projects/<encoded-cwd>/<session-uuid>.jsonl
// and live process state under:
//   <home>/.claude/sessions/<pid>.json
//
// <encoded-cwd> replaces every non-alphanumeric character with a hyphen:
//   Windows: C:\Users\name\.local\bin -> C--Users-name--local-bin
//   macOS:   /Users/name/repos/app    -> -Users-name-repos-app
// ============================================================================

'use strict';

const os = require('os');
const path = require('path');
const { resolvePlatform } = require('./platform');

/**
 * Resolves the home directory from optional overrides (`homeDir`, `env`,
 * `platform`), falling back to `os.homedir()`.
 * @param {{homeDir?:string, env?:Record<string, string|undefined>, platform?:string}} [opts]
 * @returns {string}
 */
function resolveHomeDir(opts = {}) {
  const o = opts && typeof opts === 'object' ? opts : {};
  const trimStr = (v) => (typeof v === 'string' ? v.trim() : '');
  const explicitHome = trimStr(o.homeDir);
  if (explicitHome) return explicitHome;
  const hasExplicitEnv = Boolean(Object.prototype.hasOwnProperty.call(o, 'env') && o.env);
  if (hasExplicitEnv) {
    const platform = resolvePlatform(o);
    const fromEnv = platform === 'win32'
      ? (trimStr(o.env.USERPROFILE) || trimStr(o.env.HOME))
      : trimStr(o.env.HOME);
    if (fromEnv) return fromEnv;
  }
  return os.homedir();
}

/** Joins path segments using the target platform's path flavour when explicitly requested. */
function joinForPlatform(opts, ...parts) {
  const hasExplicitPlatform = Boolean(
    (typeof opts === 'string' && opts)
    || (opts && typeof opts === 'object' && typeof opts.platform === 'string' && opts.platform),
  );
  if (!hasExplicitPlatform) return path.join(...parts);
  return resolvePlatform(opts) === 'win32' ? path.win32.join(...parts) : path.posix.join(...parts);
}

/**
 * Resolves Claude Code's root data folder (`~/.claude`).
 * @param {{homeDir?:string, env?:Record<string, string|undefined>, platform?:string}} [opts]
 * @returns {string}
 */
function claudeHomeDir(opts = {}) {
  return joinForPlatform(opts, resolveHomeDir(opts), '.claude');
}

/**
 * Resolves Claude Code's per-project transcript root (`~/.claude/projects`).
 * @param {{homeDir?:string, env?:Record<string, string|undefined>, platform?:string}} [opts]
 * @returns {string}
 */
function claudeProjectsDir(opts = {}) {
  return joinForPlatform(opts, claudeHomeDir(opts), 'projects');
}

/**
 * Resolves Claude Code's per-process state folder (`~/.claude/sessions`).
 * @param {{homeDir?:string, env?:Record<string, string|undefined>, platform?:string}} [opts]
 * @returns {string}
 */
function claudeSessionsDir(opts = {}) {
  return joinForPlatform(opts, claudeHomeDir(opts), 'sessions');
}

/**
 * Turns a working directory into the folder name Claude Code uses under
 * `~/.claude/projects`. Every non-alphanumeric character becomes a hyphen:
 *   Windows: C:\Users\mmazur\.local\bin -> C--Users-mmazur--local-bin
 *   POSIX:   /Users/name/repos/app      -> -Users-name-repos-app
 * Trailing separators on non-root paths are stripped so `/Users/name/app/`
 * maps to the same directory as `/Users/name/app`.
 * @param {string} cwd
 * @returns {string}
 */
function encodeProjectDir(cwd) {
  const raw = String(cwd || '');
  if (!raw) return '';
  // Strip trailing separators except on filesystem roots ("/" or "C:\").
  let trimmed = raw;
  while (trimmed.length > 1 && (trimmed.endsWith('/') || trimmed.endsWith('\\'))) {
    if (trimmed.length === 3 && /^[A-Za-z]:[\\/]$/.test(trimmed)) break;
    trimmed = trimmed.slice(0, -1);
  }
  return trimmed.replace(/[^a-zA-Z0-9]/g, '-');
}

/**
 * Directory holding Claude Code transcripts for `cwd`, or null when `cwd` is empty.
 * @param {string} cwd
 * @param {{projectsDir?:string, homeDir?:string, env?:Record<string, string|undefined>, platform?:string}} [opts]
 * @returns {string|null}
 */
function projectTranscriptsDir(cwd, opts = {}) {
  const encoded = encodeProjectDir(cwd);
  if (!encoded) return null;
  const o = opts && typeof opts === 'object' ? opts : {};
  const base = typeof o.projectsDir === 'string' && o.projectsDir ? o.projectsDir : claudeProjectsDir(o);
  return joinForPlatform(o, base, encoded);
}

const SAFE_SESSION_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * Path to a specific Claude Code session transcript `<cwd-dir>/<sessionUuid>.jsonl`.
 * Validates `sessionUuid` at the boundary so path traversal segments never escape.
 * @param {string} cwd
 * @param {string} sessionUuid
 * @param {{projectsDir?:string, homeDir?:string, env?:Record<string, string|undefined>, platform?:string}} [opts]
 * @returns {string|null}
 */
function sessionTranscriptPath(cwd, sessionUuid, opts = {}) {
  if (typeof sessionUuid !== 'string' || !SAFE_SESSION_ID_RE.test(sessionUuid)) return null;
  const dir = projectTranscriptsDir(cwd, opts);
  return dir ? joinForPlatform(opts, dir, `${sessionUuid}.jsonl`) : null;
}

const PROJECTS_DIR = claudeProjectsDir();
const SESSIONS_DIR = claudeSessionsDir();

module.exports = {
  PROJECTS_DIR,
  SESSIONS_DIR,
  resolveHomeDir,
  claudeHomeDir,
  claudeProjectsDir,
  claudeSessionsDir,
  encodeProjectDir,
  projectTranscriptsDir,
  sessionTranscriptPath,
};
