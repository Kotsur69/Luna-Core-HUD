// ============================================================================
// LunaCore - the OS processes under each tab (read-only, zero tokens)
// ----------------------------------------------------------------------------
// One snapshot: for every live session, the processes that descend from its
// PTY's shell (the agent CLI, its test runners, dev servers, ...), each with
// the localhost ports it listens on (src/ports.js, matched by process id):
//
//   { [sessionId]: [{ pid, ppid, name, label, ports: [3000, ...] }] }
//
// How: one process list per snapshot - Get-CimInstance Win32_Process on
// Windows, `ps` on macOS/POSIX (resolved via src/platform.js) - run with
// execFile, never through a shell, with a fixed argument list (no value from
// the renderer or a session ever reaches it). Command lines can hold tokens
// and passwords, so they never leave this module: `label` is
// src/tooldetail.js' commandSummary() of it (binary and plain arguments,
// secrets scrubbed, at most 80 characters) and `name` is a sanitized executable
// name.
//
// Bounded: at most MAX_SESSIONS roots, MAX_PROCS_PER_SESSION processes per
// root, MAX_DEPTH levels below it, MAX_PORTS_PER_PROC ports per process. A
// process id the OS reused can make the parent links loop; each process is
// visited once.
// Polling (only while a view is open) lives in src/sessionProcsIpc.js.
// ============================================================================

'use strict';

const { execFile } = require('child_process');
const { scanPorts } = require('./ports');
const { commandSummary, safeLabel } = require('./tooldetail');
const {
  resolvePlatform,
  isWinPlatform,
  isValidPid,
  isValidPort,
  processListCommand,
  parseWindowsProcesses,
  parsePosixProcesses,
  descendantsOf: walkDescendants,
  WINDOWS_PROCS_COMMAND,
  POSIX_PROCS_ARGS_COMMAND,
  PROCS_TIMEOUT_MS,
} = require('./platform');

/**
 * The WMI process query took 12-15 s on a loaded machine (measured
 * 2026-11-22 while the full test suite ran); a 10 s limit killed it.
 */
const RUN_TIMEOUT_MS = PROCS_TIMEOUT_MS;
const MAX_BUFFER = 16 * 1024 * 1024;
const MAX_SESSIONS = 64;
const MAX_PROCS_PER_SESSION = 64;
const MAX_DEPTH = 12;
const MAX_PORTS_PER_PROC = 16;
const SESSION_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

const WINDOWS_COMMAND = WINDOWS_PROCS_COMMAND;
const POSIX_COMMAND = POSIX_PROCS_ARGS_COMMAND;

/**
 * Runs a fixed command with execFile (no shell) and resolves its stdout.
 * Rejects with the reason when it fails or times out.
 * @param {string} cmd
 * @param {string[]} args
 * @returns {Promise<string>}
 */
function execRunner(cmd, args) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { windowsHide: true, maxBuffer: MAX_BUFFER, timeout: RUN_TIMEOUT_MS, shell: false }, (err, stdout) => {
      if (err) reject(err);
      else resolve(String(stdout));
    });
  });
}

/**
 * Every process on this machine, routed through src/platform.js.
 * @param {(cmd: string, args: string[]) => Promise<string>} runner
 * @param {string} platform
 */
async function listProcesses(runner, platform) {
  const command = processListCommand({ platform, includeArgs: true });
  const stdout = await runner(command.cmd, [...command.args]);
  return isWinPlatform(platform) ? parseWindowsProcesses(stdout) : parsePosixProcesses(stdout);
}

/**
 * The processes below `rootPid`, breadth first, bounded in depth and count.
 * @param {{pid:number, ppid:number}[]} rows
 * @param {number} rootPid
 */
function descendantsOf(rows, rootPid) {
  return walkDescendants(rows, rootPid, { maxDepth: MAX_DEPTH, maxProcs: MAX_PROCS_PER_SESSION });
}

/** procId -> its listening ports, sorted, bounded. */
function portsByPid(portRows) {
  const map = new Map();
  for (const row of Array.isArray(portRows) ? portRows : []) {
    const pid = Number(row && row.procId);
    const port = Number(row && row.port);
    if (!isValidPid(pid) || !isValidPort(port)) continue;
    if (!map.has(pid)) map.set(pid, new Set());
    map.get(pid).add(port);
  }
  return new Map([...map].map(([pid, ports]) => [pid, [...ports].sort((a, b) => a - b).slice(0, MAX_PORTS_PER_PROC)]));
}

/** One process as the renderer sees it: no raw command line. */
function entryOf(row, ports) {
  const name = safeLabel(row.name.split(/[\\/]/).pop());
  return {
    pid: row.pid,
    ppid: row.ppid,
    name,
    label: commandSummary(row.cmd) || name,
    ports: ports.get(row.pid) || [],
  };
}

/** The {sessionId, pid} roots that validate, at most MAX_SESSIONS. */
function validRoots(roots) {
  if (!Array.isArray(roots)) return [];
  return roots
    .filter((r) => r && typeof r.sessionId === 'string' && SESSION_ID_RE.test(r.sessionId) && isValidPid(r.pid))
    .slice(0, MAX_SESSIONS);
}

/**
 * One snapshot of the processes and ports under each session's PTY.
 * Spawns nothing when there is no live session.
 * @param {{sessionId: string, pid: number}[]} roots live sessions and their PTY pids
 * @param {{runner?: (cmd: string, args: string[]) => Promise<string>,
 *   platform?: string, scanPorts?: (opts?: {platform?: string}) => Promise<{port:number, procId:number}[]>}} [deps]
 * @returns {Promise<Record<string, {pid:number, ppid:number, name:string, label:string, ports:number[]}[]>>}
 * @throws {Error} when the process list cannot be read
 */
async function snapshotSessionProcs(roots, { runner = execRunner, platform, scanPorts: scan = scanPorts } = {}) {
  const valid = validRoots(roots);
  if (valid.length === 0) return {};
  const targetPlatform = resolvePlatform(platform);
  const [rows, portRows] = await Promise.all([listProcesses(runner, targetPlatform), scan({ platform: targetPlatform })]);
  const ports = portsByPid(portRows);
  return Object.fromEntries(valid.map(({ sessionId, pid }) => [
    sessionId,
    descendantsOf(rows, pid).map((row) => entryOf(row, ports)),
  ]));
}

/**
 * Whether anything runs below process `pid` (a tab's shell). Reads the process
 * list only, no ports.
 * @param {number} pid
 * @param {{runner?: (cmd: string, args: string[]) => Promise<string>, platform?: string}} [deps]
 * @returns {Promise<boolean>}
 * @throws {Error} when the list cannot be read or does not hold `pid`: an
 *   empty or partial list must not read as "nothing is running"
 */
async function hasChildProcess(pid, { runner = execRunner, platform } = {}) {
  const rows = await listProcesses(runner, resolvePlatform(platform));
  if (!rows.some((row) => row.pid === pid)) throw new Error(`process ${pid} is not in the process list`);
  return rows.some((row) => row.ppid === pid && row.pid !== pid);
}

/** Claude Code's own process: the native binary, or node running the npm package. */
const isClaudeProcess = (row) => /^claude(\.exe)?$/i.test(String(row.name || '').split(/[\\/]/).pop())
  || /[\\/]claude-code[\\/]/i.test(row.cmd || '');

/**
 * Whether Claude Code runs below process `pid` (a tab's shell). Unlike
 * hasChildProcess, a dev server started there after /exit does not count.
 * @param {number} pid
 * @param {{runner?: (cmd: string, args: string[]) => Promise<string>, platform?: string}} [deps]
 * @returns {Promise<boolean>}
 * @throws {Error} as hasChildProcess
 */
async function runsClaude(pid, { runner = execRunner, platform } = {}) {
  const rows = await listProcesses(runner, resolvePlatform(platform));
  if (!rows.some((row) => row.pid === pid)) throw new Error(`process ${pid} is not in the process list`);
  return descendantsOf(rows, pid).some(isClaudeProcess);
}

module.exports = {
  MAX_PROCS_PER_SESSION,
  WINDOWS_COMMAND,
  POSIX_COMMAND,
  parseWindowsProcesses,
  parsePosixProcesses,
  descendantsOf,
  portsByPid,
  snapshotSessionProcs,
  hasChildProcess,
  runsClaude,
};
