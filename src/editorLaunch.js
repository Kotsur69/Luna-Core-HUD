// ============================================================================
// LunaCore - start the editor for a clicked file:line link
// ----------------------------------------------------------------------------
// editor.js decides WHAT to open (the path check and the argv); this starts it.
//
// Windows needs its own way in: VS Code, Cursor and most others put a `.cmd`
// launcher on PATH, and Node refuses to spawn one without a shell (EINVAL,
// CVE-2024-27980). It goes through the system's own cmd.exe with every argument
// in quotes, and a path cmd.exe could still read as something else is refused.
//
// No editor, or it does not start: the file is shown in its folder. It is
// never opened with the OS default - for a .js, .bat or .exe that would RUN
// a file whose name came from terminal output.
// ============================================================================

'use strict';

const childProcess = require('child_process');
const fs = require('fs');
const path = require('path');
const { loadEditorConfig, resolveInRoot, buildEditorInvocation } = require('./editor');
const { findExecutable } = require('./launch');

const RUNNABLE_EXTS = ['.exe', '.cmd', '.bat'];
/** A local drive path: never relative (that would be looked up in the project), never UNC. */
const DRIVE_PATH_RE = /^[A-Za-z]:[\\/]/;
// Inside quotes cmd.exe still expands %VAR% (and !VAR!), and a quote ends them.
// eslint-disable-next-line no-control-regex
const CMD_UNSAFE_RE = /["%!\x00-\x1f]/;

/** A path that cannot be looked at (no access, too long) is no editor either. */
function isRealFile(file) {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

/**
 * The program an editor command means on Windows: an absolute path (its
 * extension may be missing) or a bare name on PATH. null = not found, or a
 * relative path.
 * @param {string} command
 * @param {{env: object, isFile?: (file: string) => boolean}} deps
 * @returns {string|null}
 */
function resolveWindowsCommand(command, { env, isFile = isRealFile }) {
  const usable = (file) => DRIVE_PATH_RE.test(file)
    && RUNNABLE_EXTS.includes(path.win32.extname(file).toLowerCase()) && isFile(file);
  if (DRIVE_PATH_RE.test(command)) return ['', ...RUNNABLE_EXTS].map((ext) => command + ext).find(usable) || null;
  if (/[\\/]/.test(command)) return null;
  return findExecutable(command, env.PATH || env.Path, true, usable);
}

/** The system's own cmd.exe: never %ComSpec% or a PATH lookup. */
function systemCmd(env) {
  const root = String(env.SystemRoot || env.SYSTEMROOT || '');
  return path.win32.join(DRIVE_PATH_RE.test(root) ? root : 'C:\\Windows', 'System32', 'cmd.exe');
}

/**
 * What to hand spawn() for an editor invocation.
 * @param {{cmd: string, args: string[]}} invocation from buildEditorInvocation()
 * @param {{platform?: string, env?: object, cwd: string, isFile?: (file: string) => boolean}} opts
 * @returns {{file: string, args: string[], options: object}|{unsafe: true}|null}
 *   null = there is no such editor; unsafe = not a path to hand to cmd.exe
 */
function launchPlan({ cmd, args }, { platform = process.platform, env = process.env, cwd, isFile }) {
  const base = { shell: false, stdio: 'ignore' };
  if (platform !== 'win32') return { file: cmd, args, options: { ...base, cwd, detached: true } };

  const file = resolveWindowsCommand(cmd, { env, isFile });
  if (!file) return null;
  // The editor's own folder, not the project's: Windows looks for a program
  // without a path in the current folder first, and a repository can hold one.
  const winCwd = path.win32.dirname(file);
  if (/\.exe$/i.test(file)) {
    // windowsHide would start the editor's own window hidden.
    return { file, args, options: { ...base, cwd: winCwd, detached: true, windowsHide: false } };
  }
  const parts = [file, ...args];
  if (parts.some((part) => CMD_UNSAFE_RE.test(part))) return { unsafe: true };
  const line = parts.map((part) => `"${part}"`).join(' ');
  return {
    file: systemCmd(env),
    // No AutoRun, no !VAR! expansion; /s strips exactly the outer pair of quotes.
    args: ['/d', '/v:off', '/s', '/c', `"${line}"`],
    // Not detached: that would take away the hidden console, and the launcher's
    // own programs would flash one. The editor outlives us either way.
    options: { ...base, cwd: winCwd, windowsVerbatimArguments: true, windowsHide: true },
  };
}

/** A positive whole number from the renderer, else `fallback`. */
const positiveInt = (value, fallback) => (Number.isFinite(value) && value >= 1 ? Math.floor(value) : fallback);

/**
 * @param {{
 *   cwdOf: (sessionId: string) => string|null,   the tab's folder, null for an unknown tab
 *   reveal: (file: string) => void,              shows a file in its folder, never runs it
 *   loadConfig?: typeof loadEditorConfig,
 *   spawn?: typeof childProcess.spawn,
 *   platform?: string, env?: object, isFile?: (file: string) => boolean,
 *   log?: (line: string) => void,
 * }} deps
 * @returns {(payload: unknown) => Promise<{ok: boolean, reason?: 'noSession'|'badPath'|'noEditor'|'spawnFailed'}>}
 */
function createEditorOpener({
  cwdOf,
  reveal,
  loadConfig = loadEditorConfig,
  spawn = childProcess.spawn,
  platform,
  env,
  isFile,
  log = (line) => console.error(line),
}) {
  /** Resolves with null once the program runs, or with the error that stopped it. */
  const start = (plan) => new Promise((resolve) => {
    let child;
    try {
      child = spawn(plan.file, plan.args, plan.options);
    } catch (err) {
      resolve(err);
      return;
    }
    child.once('error', resolve);
    child.once('spawn', () => {
      child.unref();
      resolve(null);
    });
    // The launcher itself can still fail (cmd.exe always starts).
    child.once('exit', (code) => {
      if (code) log(`[editor:open] ${plan.file} ended with code ${code}`);
    });
  });

  return async function openFileLink(payload) {
    const { sessionId, file, line, col } = payload || {};
    const cwd = typeof sessionId === 'string' ? cwdOf(sessionId) : null;
    if (!cwd) return { ok: false, reason: 'noSession' };
    const abs = resolveInRoot(cwd, file);
    if (!abs) return { ok: false, reason: 'badPath' };

    const giveUp = (reason) => {
      reveal(abs);
      return { ok: false, reason };
    };
    const target = { file: abs, line: positiveInt(line, 1), col: positiveInt(col, null) };
    const invocation = buildEditorInvocation(loadConfig(), target);
    const plan = invocation && launchPlan(invocation, { platform, env, cwd, isFile });
    if (!plan) return giveUp('noEditor');
    if (plan.unsafe) {
      log(`[editor:open] not handed to cmd.exe, it could read the path as a command: ${abs}`);
      return giveUp('spawnFailed');
    }
    const err = await start(plan);
    if (!err) return { ok: true };
    log(`[editor:open] ${plan.file} did not start: ${err.message}`);
    return giveUp(err.code === 'ENOENT' ? 'noEditor' : 'spawnFailed');
  };
}

module.exports = { resolveWindowsCommand, launchPlan, createEditorOpener };
