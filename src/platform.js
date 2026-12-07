// ============================================================================
// LunaCore - centralized OS abstraction (Windows and macOS / POSIX)
// ----------------------------------------------------------------------------
// All process-tree, port, file-lock, shell, and app-data OS interactions live
// here behind an injectable platform / execFile boundary so:
//   - Windows behaviour stays identical to the existing implementation.
//   - macOS uses native POSIX tools (ps, pgrep, lsof, $SHELL / /bin/zsh,
//     ~/Library/Application Support) with zero Windows-only calls.
//   - Every external invocation uses execFile with an argument array and
//     shell: false; never shell string interpolation.
//   - PIDs and ports are validated as positive integers at the boundary.
//   - Real OS failures report what failed instead of being swallowed silently.
// ============================================================================

'use strict';

const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

const MAX_PID = 0x7fffffff;
const MAX_PORT = 65535;

const KILL_TIMEOUT_MS = 15 * 1000;
const PROCS_TIMEOUT_MS = 30 * 1000;
const PORTS_TIMEOUT_MS = 15 * 1000;
const LOCK_LOOKUP_TIMEOUT_MS = 45 * 1000;

const PROCS_MAX_BUFFER = 16 * 1024 * 1024;
const PORTS_MAX_BUFFER = 4 * 1024 * 1024;
const LOCK_MAX_BUFFER = 1024 * 1024;

// POSIX process-tree walk bounds (e.g. npm -> node -> test workers).
const MAX_TREE_DEPTH = 8;
const MAX_TREE_SIZE = 256;

const MAX_LOCK_HOLDERS = 5;
const MAX_LOCK_NAME = 80;
const LOCK_PATH_ENV = 'LUNA_LOCKED_FILE';

// Addresses treated as "localhost / locally reachable" on Windows port scans.
const LOCAL_ADDRS = new Set(['127.0.0.1', '::1', '0.0.0.0', '::']);

// Platform flags for the host process. Prefer resolvePlatform(opts) /
// isWinPlatform(opts) / isMacPlatform(opts) inside functions so tests can
// inject any platform without relying on the host OS.
const isWin = process.platform === 'win32';
const isMac = process.platform === 'darwin';
const isLinux = process.platform === 'linux';

// ---- Platform & validation helpers -----------------------------------------

/** Resolves a platform string from a string, `{ platform }`, or `process.platform`. */
function resolvePlatform(optsOrPlatform) {
  if (typeof optsOrPlatform === 'string' && optsOrPlatform) return optsOrPlatform;
  if (optsOrPlatform && typeof optsOrPlatform === 'object' && typeof optsOrPlatform.platform === 'string' && optsOrPlatform.platform) {
    return optsOrPlatform.platform;
  }
  return process.platform;
}

const isWinPlatform = (optsOrPlatform) => resolvePlatform(optsOrPlatform) === 'win32';
const isMacPlatform = (optsOrPlatform) => resolvePlatform(optsOrPlatform) === 'darwin';

/** Validates an OS process ID as a positive 32-bit integer. */
const isValidPid = (pid) => Number.isInteger(pid) && pid > 0 && pid <= MAX_PID;

/** Validates a TCP/UDP port as an integer in 1..65535. */
const isValidPort = (port) => Number.isInteger(port) && port >= 1 && port <= MAX_PORT;

const errText = (err) => (err instanceof Error ? err.message : String(err));
const firstLine = (text) => String(text || '').split(/\r?\n/).map((l) => l.trim()).find(Boolean) || '';
const clipText = (v, max = MAX_LOCK_NAME) => String(v == null ? '' : v).replace(/[\x00-\x1f\x7f]+/g, ' ').trim().slice(0, max);

/** Absolute Windows PowerShell path so bare names are never looked up on PATH/cwd. */
function windowsPowerShellPath(env = process.env) {
  const root = (env && env.SystemRoot) || process.env.SystemRoot || 'C:\\Windows';
  return path.win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

/** Runs a binary via execFile (shell: false) and resolves `{ stdout, stderr }`. */
function runExecFile(execFileImpl, bin, args, execOpts) {
  return new Promise((resolve, reject) => {
    try {
      execFileImpl(bin, args, { windowsHide: true, shell: false, ...execOpts }, (err, stdout, stderr) => {
        if (err) {
          const wrapped = Object.assign(
            new Error(err.killed ? `${bin} timed out` : (firstLine(stderr) || errText(err))),
            { code: err.code, killed: Boolean(err.killed), stderr: String(stderr || ''), cause: err },
          );
          reject(wrapped);
          return;
        }
        resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
      });
    } catch (err) {
      reject(Object.assign(new Error(errText(err)), { code: err && err.code, cause: err }));
    }
  });
}

/** True when `lsof` exited 1 with empty stderr ("no matching entries found"). */
function isLsofEmptyResult(err) {
  return Boolean(err && !err.killed && err.code === 1 && !String(err.stderr || '').trim());
}

// ---- Default shell ----------------------------------------------------------

/** Default interactive shell: `powershell.exe` on Windows, `$SHELL` or `/bin/zsh` on macOS. */
function defaultShell(opts = {}) {
  const platform = resolvePlatform(opts);
  if (platform === 'win32') return 'powershell.exe';
  const env = opts.env || process.env;
  const fromEnv = typeof env.SHELL === 'string' ? env.SHELL.trim() : '';
  if (fromEnv && !/[\x00-\x1f\x7f]/.test(fromEnv)) return fromEnv;
  return platform === 'darwin' ? '/bin/zsh' : '/bin/bash';
}

// ---- Process tree killing ---------------------------------------------------

/** Runs a kill helper binary; resolves `{ok, reason?}`. */
function runKiller(execFileImpl, bin, args, timeout = KILL_TIMEOUT_MS) {
  return new Promise((resolve) => {
    try {
      execFileImpl(bin, args, { windowsHide: true, shell: false, timeout }, (err, _stdout, stderr) =>
        resolve(err ? { ok: false, reason: firstLine(stderr) || String(err.code || 'failed') } : { ok: true }),
      );
    } catch (err) {
      resolve({ ok: false, reason: errText(err) });
    }
  });
}

/** `pgrep -P <pid>` output: direct child PIDs, one per line. */
function pgrepChildren(pid, execFileImpl, timeout = KILL_TIMEOUT_MS) {
  return new Promise((resolve) => {
    try {
      execFileImpl('pgrep', ['-P', String(pid)], { windowsHide: true, shell: false, timeout }, (_err, stdout) =>
        resolve(
          String(stdout || '')
            .split(/\s+/)
            .map(Number)
            .filter((n) => isValidPid(n)),
        ),
      );
    } catch {
      resolve([]); // no pgrep available: caller still kills the root PID
    }
  });
}

/** Every POSIX descendant of `pid`, breadth-first and bounded, via `pgrep -P`. */
async function pgrepDescendants(pid, execFileImpl, timeout = KILL_TIMEOUT_MS) {
  const seen = new Set([pid]);
  const out = [];
  let level = [pid];
  for (let depth = 0; depth < MAX_TREE_DEPTH && level.length; depth += 1) {
    const next = [];
    for (const p of level) {
      for (const c of await pgrepChildren(p, execFileImpl, timeout)) {
        if (seen.has(c) || out.length >= MAX_TREE_SIZE) continue;
        seen.add(c);
        out.push(c);
        next.push(c);
      }
    }
    level = next;
  }
  return out;
}

const isEsrch = (err) => Boolean(err && (err.code === 'ESRCH' || err.message === 'ESRCH'));

/**
 * Kills `pid` and its descendants.
 * - Windows: `taskkill /PID <pid> /T /F`
 * - macOS / POSIX: enumerates descendants via recursive `pgrep -P`, then sends
 *   `signal` (default `SIGKILL`, or `SIGTERM` followed by `SIGKILL` when
 *   `gracePeriodMs > 0`) to the process group `-pid` (falling back to `pid`
 *   when not a group leader) and every descendant.
 * Never throws: always resolves `{ ok: boolean, reason?: string }`.
 *
 * @param {number} pid
 * @param {{platform?:string, execFileImpl?:Function, execFile?:Function,
 *   killImpl?:(pid:number, signal:string) => void, kill?:(pid:number, signal:string) => void,
 *   signal?:string, gracePeriodMs?:number, timeoutMs?:number,
 *   sleepImpl?:(ms:number) => Promise<void>}} [opts]
 * @returns {Promise<{ok:boolean, reason?:string}>}
 */
async function killTree(pid, opts = {}) {
  if (!isValidPid(pid)) return { ok: false, reason: 'badPid' };
  const platform = resolvePlatform(opts);
  const execFileImpl = opts.execFileImpl || opts.execFile || execFile;
  const timeout = Number.isInteger(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : KILL_TIMEOUT_MS;

  if (platform === 'win32') {
    return runKiller(execFileImpl, 'taskkill', ['/PID', String(pid), '/T', '/F'], timeout);
  }

  const killImpl = opts.killImpl || opts.kill || ((target, sig) => process.kill(target, sig));
  const graceMs = Number.isInteger(opts.gracePeriodMs) && opts.gracePeriodMs > 0 ? opts.gracePeriodMs : 0;
  const primarySignal = opts.signal || (graceMs > 0 ? 'SIGTERM' : 'SIGKILL');

  // Enumerate the whole tree before signalling: once a parent exits its
  // children are re-parented and can no longer be found by its PID.
  const descendants = await pgrepDescendants(pid, execFileImpl, timeout);

  const trySignal = (target, sig) => {
    try {
      killImpl(target, sig);
      return { ok: true };
    } catch (err) {
      return { ok: false, esrch: isEsrch(err), reason: (err && err.code) || errText(err) };
    }
  };

  const sendToTree = (sig) => {
    // Not a group leader unless spawned detached: -pid fails with ESRCH, then pid is used.
    const groupRes = trySignal(-pid, sig);
    const rootRes = groupRes.ok ? groupRes : trySignal(pid, sig);
    for (const child of descendants) trySignal(child, sig);
    return rootRes;
  };

  const firstRes = sendToTree(primarySignal);
  if (!firstRes.ok) {
    return { ok: false, reason: firstRes.esrch ? 'notFound' : firstRes.reason };
  }

  if (graceMs > 0 && primarySignal !== 'SIGKILL') {
    const sleep = opts.sleepImpl || ((ms) => new Promise((r) => setTimeout(r, ms)));
    await sleep(graceMs);
    sendToTree('SIGKILL');
  }

  return { ok: true };
}

// ---- Process listing & child discovery -------------------------------------

/** Every process with its parent, name, and command line, as JSON (Windows). */
const WINDOWS_PROCS_SCRIPT = [
  "$ErrorActionPreference='Stop'",
  'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,CommandLine | ConvertTo-Json -Compress',
].join('; ');

const WINDOWS_PROCS_COMMAND = Object.freeze({
  cmd: windowsPowerShellPath(process.env),
  args: Object.freeze(['-NoProfile', '-NonInteractive', '-Command', WINDOWS_PROCS_SCRIPT]),
});

const POSIX_PROCS_ARGS_COMMAND = Object.freeze({
  cmd: '/bin/ps',
  args: Object.freeze(['-A', '-o', 'pid=', '-o', 'ppid=', '-o', 'args=']),
});

const POSIX_PROCS_COMM_COMMAND = Object.freeze({
  cmd: '/bin/ps',
  args: Object.freeze(['-A', '-o', 'pid=,ppid=,comm=']),
});

/**
 * Returns the fixed `{ cmd, args }` used to snapshot processes for a platform.
 * @param {{platform?:string, env?:Record<string, string|undefined>, includeArgs?:boolean}} [opts]
 * @returns {{cmd:string, args:readonly string[]}}
 */
function processListCommand(opts = {}) {
  const platform = resolvePlatform(opts);
  if (platform === 'win32') {
    if (opts.env) {
      return {
        cmd: windowsPowerShellPath(opts.env),
        args: WINDOWS_PROCS_COMMAND.args,
      };
    }
    return WINDOWS_PROCS_COMMAND;
  }
  return opts.includeArgs ? POSIX_PROCS_ARGS_COMMAND : POSIX_PROCS_COMM_COMMAND;
}

/**
 * Parses `Get-CimInstance Win32_Process | ConvertTo-Json` output.
 * @param {string} stdout
 * @returns {{pid:number, ppid:number, name:string, cmd:string}[]}
 * @throws {Error} when output is non-empty and not valid JSON
 */
function parseWindowsProcesses(stdout) {
  const text = String(stdout || '').trim();
  if (!text) return [];
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error('process list is not JSON');
  }
  const rows = Array.isArray(data) ? data : [data];
  return rows
    .filter((r) => r && typeof r === 'object')
    .map((r) => ({
      pid: Number(r.ProcessId),
      ppid: Number(r.ParentProcessId),
      name: typeof r.Name === 'string' ? r.Name : '',
      cmd: typeof r.CommandLine === 'string' ? r.CommandLine : '',
    }))
    .filter((r) => isValidPid(r.pid) && Number.isInteger(r.ppid));
}

/**
 * Parses `ps -A -o pid= -o ppid= -o args=` or `ps -A -o pid=,ppid=,comm=` output.
 * @param {string} stdout
 * @param {{commOnly?:boolean}} [opts]
 * @returns {{pid:number, ppid:number, name:string, cmd:string}[]}
 */
function parsePosixProcesses(stdout, opts = {}) {
  const rows = [];
  for (const line of String(stdout || '').split(/\r?\n/)) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (!m) continue;
    const cmd = m[3].trim();
    const token = opts.commOnly ? cmd : (cmd.split(/\s+/)[0] || '');
    const name = token.split('/').pop() || '';
    rows.push({ pid: Number(m[1]), ppid: Number(m[2]), name, cmd });
  }
  return rows.filter((r) => isValidPid(r.pid));
}

/**
 * Walks descendants of `rootPid` in breadth-first order, bounded in depth and
 * count, guarding against reused-PID cycles.
 * @param {{pid:number, ppid:number}[]} rows
 * @param {number} rootPid
 * @param {{maxDepth?:number, maxProcs?:number}} [opts]
 */
function descendantsOf(rows, rootPid, opts = {}) {
  const maxDepth = Number.isInteger(opts.maxDepth) && opts.maxDepth > 0 ? opts.maxDepth : 12;
  const maxProcs = Number.isInteger(opts.maxProcs) && opts.maxProcs > 0 ? opts.maxProcs : 64;
  const byParent = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || row.pid === row.ppid) continue;
    if (!byParent.has(row.ppid)) byParent.set(row.ppid, []);
    byParent.get(row.ppid).push(row);
  }
  const out = [];
  const visited = new Set([rootPid]);
  let level = [rootPid];
  for (let depth = 0; depth < maxDepth && level.length > 0 && out.length < maxProcs; depth += 1) {
    const next = [];
    for (const parent of level) {
      for (const child of byParent.get(parent) || []) {
        if (visited.has(child.pid) || out.length >= maxProcs) continue;
        visited.add(child.pid);
        out.push(child);
        next.push(child.pid);
      }
    }
    level = next;
  }
  return out;
}

/**
 * Lists child processes of `pid`.
 * - Windows: `Get-CimInstance Win32_Process` via absolute PowerShell path.
 * - macOS / POSIX: `/bin/ps -A -o pid=,ppid=,comm=`.
 * Returns direct children by default, or all descendants when `opts.recursive` is true.
 * Rejects on invalid PID or OS command failure.
 *
 * @param {number} pid
 * @param {{platform?:string, env?:Record<string, string|undefined>, execFileImpl?:Function,
 *   recursive?:boolean, maxDepth?:number, maxProcs?:number, timeoutMs?:number}} [opts]
 * @returns {Promise<{pid:number, ppid:number, name:string, cmd:string}[]>}
 */
async function listChildren(pid, opts = {}) {
  if (!isValidPid(pid)) {
    throw new RangeError(`listChildren: invalid pid (${pid})`);
  }
  const platform = resolvePlatform(opts);
  const execFileImpl = opts.execFileImpl || execFile;
  const timeout = Number.isInteger(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : PROCS_TIMEOUT_MS;
  const command = processListCommand({ platform, env: opts.env, includeArgs: false });

  let stdout;
  try {
    ({ stdout } = await runExecFile(execFileImpl, command.cmd, [...command.args], {
      maxBuffer: PROCS_MAX_BUFFER,
      timeout,
    }));
  } catch (err) {
    throw new Error(`listChildren(${pid}) failed: ${errText(err)}`);
  }

  const rows = platform === 'win32'
    ? parseWindowsProcesses(stdout)
    : parsePosixProcesses(stdout, { commOnly: true });

  if (opts.recursive) {
    return descendantsOf(rows, pid, { maxDepth: opts.maxDepth, maxProcs: opts.maxProcs });
  }
  return rows.filter((r) => r.ppid === pid && r.pid !== pid);
}

// ---- Listening ports & pidOnPort -------------------------------------------

// PowerShell: listening TCP ports plus the owning process name, as JSON.
const WINDOWS_PORTS_SCRIPT = `
$ErrorActionPreference='SilentlyContinue'
$c = Get-NetTCPConnection -State Listen
$out = foreach ($x in $c) {
  $p = Get-Process -Id $x.OwningProcess
  [pscustomobject]@{ port=[int]$x.LocalPort; procId=[int]$x.OwningProcess; name=$p.ProcessName; addr=$x.LocalAddress }
}
$out | ConvertTo-Json -Compress
`;

/** Drops duplicate ports (same port on several interfaces) and sorts ascending. */
function dedupeByPort(rows) {
  const byPort = new Map();
  for (const r of rows) {
    if (r.port > 0 && !byPort.has(r.port)) byPort.set(r.port, r);
  }
  return [...byPort.values()].sort((a, b) => a.port - b.port);
}

/** Parses PowerShell port scan output (object or array) into a normalized list. */
function parseWindowsPorts(stdout) {
  if (!String(stdout || '').trim()) return [];
  let data;
  try {
    data = JSON.parse(stdout);
  } catch {
    return [];
  }
  // ConvertTo-Json emits a bare object for a single element - normalize to array.
  const rows = Array.isArray(data) ? data : [data];
  return dedupeByPort(
    rows
      .filter((r) => r && LOCAL_ADDRS.has(String(r.addr)))
      .map((r) => ({ port: r.port | 0, procId: r.procId | 0, name: r.name || '?' })),
  );
}

/** Parses `lsof -nP -iTCP -sTCP:LISTEN` output (macOS / Linux) into a normalized list. */
function parsePosixPorts(stdout) {
  const rows = [];
  for (const line of String(stdout || '').split(/\r?\n/)) {
    // Format: COMMAND PID USER FD TYPE DEVICE SIZE/OFF NODE NAME
    const parts = line.trim().split(/\s+/);
    if (parts.length < 9 || parts[0] === 'COMMAND') continue;
    const name = parts[0];
    const procId = parts[1] | 0;
    const addr = parts[8]; // e.g. 127.0.0.1:3000, [::1]:3000, or *:8080
    const m = addr.match(/:(\d+)$/);
    if (!m) continue;
    rows.push({ port: m[1] | 0, procId, name });
  }
  return dedupeByPort(rows);
}

/**
 * Scans all listening TCP ports on the machine.
 * - Windows: PowerShell `Get-NetTCPConnection -State Listen`.
 * - macOS / POSIX: `lsof -nP -iTCP -sTCP:LISTEN`.
 * Rejects with a descriptive Error on real OS failure (an empty `lsof` exit 1
 * with no stderr resolves `[]`).
 *
 * @param {{platform?:string, env?:Record<string, string|undefined>, execFileImpl?:Function, timeoutMs?:number}} [opts]
 * @returns {Promise<{port:number, procId:number, name:string}[]>}
 */
async function scanListeningPorts(opts = {}) {
  const platform = resolvePlatform(opts);
  const execFileImpl = opts.execFileImpl || execFile;
  const timeout = Number.isInteger(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : PORTS_TIMEOUT_MS;

  if (platform === 'win32') {
    const bin = windowsPowerShellPath(opts.env);
    try {
      const { stdout } = await runExecFile(
        execFileImpl,
        bin,
        ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_PORTS_SCRIPT],
        { maxBuffer: PORTS_MAX_BUFFER, timeout },
      );
      return parseWindowsPorts(stdout);
    } catch (err) {
      throw new Error(`scanListeningPorts failed: ${errText(err)}`);
    }
  }

  try {
    const { stdout } = await runExecFile(
      execFileImpl,
      'lsof',
      ['-nP', '-iTCP', '-sTCP:LISTEN'],
      { maxBuffer: PORTS_MAX_BUFFER, timeout },
    );
    return parsePosixPorts(stdout);
  } catch (err) {
    if (isLsofEmptyResult(err)) return [];
    throw new Error(`scanListeningPorts failed: ${errText(err)}`);
  }
}

/**
 * Finds the PID listening on a specific TCP `port`, or `null` if none.
 * - Windows: uses the existing Windows PowerShell TCP listener scan.
 * - macOS / POSIX: runs `lsof -nP -iTCP:<port> -sTCP:LISTEN -t`.
 * Rejects on invalid port or real OS failure.
 *
 * @param {number} port
 * @param {{platform?:string, env?:Record<string, string|undefined>, execFileImpl?:Function, timeoutMs?:number}} [opts]
 * @returns {Promise<number|null>}
 */
async function pidOnPort(port, opts = {}) {
  if (!isValidPort(port)) {
    throw new RangeError(`pidOnPort: invalid port (${port})`);
  }
  const platform = resolvePlatform(opts);
  const execFileImpl = opts.execFileImpl || execFile;
  const timeout = Number.isInteger(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : PORTS_TIMEOUT_MS;

  if (platform === 'win32') {
    const rows = await scanListeningPorts({ platform, env: opts.env, execFileImpl, timeoutMs: timeout });
    const match = rows.find((r) => r.port === port);
    return match && isValidPid(match.procId) ? match.procId : null;
  }

  try {
    const { stdout } = await runExecFile(
      execFileImpl,
      'lsof',
      ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'],
      { maxBuffer: PORTS_MAX_BUFFER, timeout },
    );
    const pid = String(stdout || '')
      .split(/\s+/)
      .map(Number)
      .find((n) => isValidPid(n));
    return pid || null;
  } catch (err) {
    if (isLsofEmptyResult(err)) return null;
    throw new Error(`pidOnPort(${port}) failed: ${errText(err)}`);
  }
}

// ---- File lock holder discovery --------------------------------------------

// Windows Restart Manager script: RmGetList returns ERROR_MORE_DATA (234) with
// the needed buffer size, then the list of holding processes. The target file
// path is passed exclusively via environment variable, never on the CLI.
const WINDOWS_LOCK_SCRIPT = `
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class LunaRm {
  [StructLayout(LayoutKind.Sequential)]
  struct RM_UNIQUE_PROCESS { public int dwProcessId; public System.Runtime.InteropServices.ComTypes.FILETIME ProcessStartTime; }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct RM_PROCESS_INFO {
    public RM_UNIQUE_PROCESS Process;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 256)] public string strAppName;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 64)] public string strServiceShortName;
    public int ApplicationType; public uint AppStatus; public uint TSSessionId;
    [MarshalAs(UnmanagedType.Bool)] public bool bRestartable;
  }
  [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)] static extern int RmStartSession(out uint h, int flags, StringBuilder key);
  [DllImport("rstrtmgr.dll")] static extern int RmEndSession(uint h);
  [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)] static extern int RmRegisterResources(uint h, uint nFiles, string[] files, uint nApps, IntPtr apps, uint nSvcs, string[] svcs);
  [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)] static extern int RmGetList(uint h, out uint needed, ref uint count, [In, Out] RM_PROCESS_INFO[] info, ref uint reasons);
  public static string Holders(string file) {
    uint h; var key = new StringBuilder(64);
    int rc = RmStartSession(out h, 0, key);
    if (rc != 0) throw new Exception("RmStartSession " + rc);
    try {
      rc = RmRegisterResources(h, 1, new string[] { file }, 0, IntPtr.Zero, 0, null);
      if (rc != 0) throw new Exception("RmRegisterResources " + rc);
      uint needed = 0, count = 0, reasons = 0;
      rc = RmGetList(h, out needed, ref count, null, ref reasons);
      if (rc == 0) return "";
      if (rc != 234) throw new Exception("RmGetList " + rc);
      var info = new RM_PROCESS_INFO[needed];
      count = needed;
      rc = RmGetList(h, out needed, ref count, info, ref reasons);
      if (rc != 0) throw new Exception("RmGetList " + rc);
      var sb = new StringBuilder();
      for (int i = 0; i < count; i++) {
        string app = (info[i].strAppName ?? "").Replace('\\r', ' ').Replace('\\n', ' ').Replace('\\t', ' ');
        sb.Append(info[i].Process.dwProcessId).Append('\\t').Append(app).Append('\\n');
      }
      return sb.ToString();
    } finally { RmEndSession(h); }
  }
}
'@
foreach ($line in [LunaRm]::Holders($env:${LOCK_PATH_ENV}) -split "\`n") {
  if (-not $line) { continue }
  $id, $app = $line -split "\`t", 2
  $exe = ''
  try { $exe = (Get-Process -Id ([int]$id)).ProcessName + '.exe' } catch { $exe = '' }
  "$id\`t$app\`t$exe"
}
`;

const encodedWindowsLockScript = () => Buffer.from(WINDOWS_LOCK_SCRIPT, 'utf16le').toString('base64');

/**
 * Parses Windows Restart Manager `pid<TAB>appName<TAB>exe` lines.
 * @param {string} stdout
 * @returns {{pid:number, app:string, exe:string}[]}
 */
function parseWindowsLockHolders(stdout) {
  return String(stdout || '')
    .split(/\r?\n/)
    .map((line) => line.split('\t'))
    .filter((cols) => /^\d{1,10}$/.test((cols[0] || '').trim()))
    .slice(0, MAX_LOCK_HOLDERS)
    .map(([pid, app, exe]) => ({ pid: Number(pid.trim()), app: clipText(app), exe: clipText(exe) }));
}

/**
 * Parses `lsof -- <path>` output into deduplicated holder records.
 * @param {string} stdout
 * @returns {{pid:number, app:string, exe:string}[]}
 */
function parsePosixLockHolders(stdout) {
  const seen = new Set();
  const holders = [];
  for (const line of String(stdout || '').split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 2 || parts[0] === 'COMMAND') continue;
    if (!/^\d{1,10}$/.test(parts[1])) continue;
    const pid = Number(parts[1]);
    if (!isValidPid(pid) || seen.has(pid)) continue;
    seen.add(pid);
    const name = clipText(parts[0].replace(/\\x20/g, ' '));
    holders.push({ pid, app: name, exe: name });
    if (holders.length >= MAX_LOCK_HOLDERS) break;
  }
  return holders;
}

/**
 * Finds which processes hold `filePath` open (Restart Manager on win32; `lsof -- <path>` on darwin).
 * Never throws: resolves `{ ok: true, holders }` or `{ ok: false, reason }`.
 */
async function whoLocksFile(filePath, opts = {}) {
  const platform = resolvePlatform(opts);
  if (platform !== 'win32' && platform !== 'darwin') {
    return { ok: false, reason: 'lookup needs Windows' };
  }
  if (typeof filePath !== 'string' || !filePath || filePath.length > 1024 || filePath.includes('\0')) {
    return { ok: false, reason: 'no file' };
  }

  const run = opts.exec || opts.execFileImpl || execFile;
  const timeout = Number.isInteger(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : LOCK_LOOKUP_TIMEOUT_MS;

  if (platform === 'win32') {
    const baseEnv = opts.env || process.env;
    const bin = windowsPowerShellPath(baseEnv);
    const args = ['-NoProfile', '-NonInteractive', '-EncodedCommand', encodedWindowsLockScript()];
    const env = { ...baseEnv, [LOCK_PATH_ENV]: filePath };
    try {
      const { stdout } = await runExecFile(run, bin, args, { timeout, env, maxBuffer: LOCK_MAX_BUFFER });
      return { ok: true, holders: parseWindowsLockHolders(stdout) };
    } catch (err) {
      const why = err.killed ? 'lookup timed out' : clipText(firstLine(err.stderr) || err.message);
      return { ok: false, reason: `lock holder lookup failed: ${why}` };
    }
  }

  try {
    const { stdout } = await runExecFile(run, 'lsof', ['--', filePath], { timeout, maxBuffer: LOCK_MAX_BUFFER });
    return { ok: true, holders: parsePosixLockHolders(stdout) };
  } catch (err) {
    if (isLsofEmptyResult(err)) return { ok: true, holders: [] };
    const why = err.killed ? 'lookup timed out' : clipText(firstLine(err.stderr) || err.message);
    return { ok: false, reason: `lock holder lookup failed: ${why}` };
  }
}

// ---- Application data directory --------------------------------------------

/**
 * Resolves the OS application data directory (`APPDATA`/`LOCALAPPDATA` on win32,
 * `~/Library/Application Support` on darwin, `$XDG_CONFIG_HOME` or `~/.config` elsewhere).
 */
function appDataDir(opts = {}) {
  const platform = resolvePlatform(opts);
  const hasExplicitEnv = Boolean(opts && Object.prototype.hasOwnProperty.call(opts, 'env') && opts.env);
  const env = hasExplicitEnv ? opts.env : process.env;
  const trimStr = (v) => (typeof v === 'string' ? v.trim() : '');

  let home = trimStr(opts.homeDir);
  if (!home) {
    if (hasExplicitEnv) {
      home = platform === 'win32' ? trimStr(env.USERPROFILE) : trimStr(env.HOME);
    } else {
      home = trimStr(os.homedir());
    }
  }

  let base = '';
  if (platform === 'win32') {
    const roaming = trimStr(env.APPDATA);
    const local = trimStr(env.LOCALAPPDATA);
    if (opts.local) {
      base = local || roaming || (home ? path.win32.join(home, 'AppData', 'Local') : '');
    } else {
      base = roaming || local || (home ? path.win32.join(home, 'AppData', 'Roaming') : '');
    }
  } else if (platform === 'darwin') {
    base = home ? path.posix.join(home, 'Library', 'Application Support') : '';
  } else {
    base = trimStr(env.XDG_CONFIG_HOME) || (home ? path.posix.join(home, '.config') : '');
  }

  if (!base) {
    throw new Error(`appDataDir: cannot resolve application data directory for platform "${platform}"`);
  }

  if (opts.appName !== undefined && opts.appName !== null) {
    if (
      typeof opts.appName !== 'string'
      || !opts.appName.trim()
      || opts.appName === '.'
      || opts.appName === '..'
      || /[\\/\0]/.test(opts.appName)
    ) {
      throw new RangeError(`appDataDir: invalid appName (${opts.appName})`);
    }
    return platform === 'win32'
      ? path.win32.join(base, opts.appName)
      : path.posix.join(base, opts.appName);
  }

  return base;
}

module.exports = {
  // Platform flags & helpers
  isWin,
  isMac,
  isLinux,
  resolvePlatform,
  isWinPlatform,
  isMacPlatform,
  isValidPid,
  isValidPort,
  windowsPowerShellPath,

  // Core OS abstractions
  defaultShell,
  killTree,
  listChildren,
  pidOnPort,
  whoLocksFile,
  appDataDir,

  // Shared helpers used by migrated modules
  scanListeningPorts,
  processListCommand,
  parseWindowsProcesses,
  parsePosixProcesses,
  descendantsOf,
  parseWindowsPorts,
  parsePosixPorts,
  dedupeByPort,
  parseWindowsLockHolders,
  parsePosixLockHolders,

  // Constants
  MAX_PID,
  MAX_PORT,
  KILL_TIMEOUT_MS,
  PROCS_TIMEOUT_MS,
  PORTS_TIMEOUT_MS,
  LOCK_LOOKUP_TIMEOUT_MS,
  WINDOWS_PROCS_COMMAND,
  POSIX_PROCS_ARGS_COMMAND,
  POSIX_PROCS_COMM_COMMAND,
};
