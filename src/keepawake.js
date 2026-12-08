// ============================================================================
// LunaCore - "Don't sleep" toggle (Windows .bat / macOS powerSaveBlocker|caffeinate)
// ----------------------------------------------------------------------------
// The green/red chip in the terminal bar (renderer/modules/keepawake.js).
//   - Windows: ON launches Mati's own keep-awake script (a .bat that runs
//     keep-awake.ps1 -KeepDisplayOn: blocks sleep AND the screen timeout);
//     OFF kills that process tree. The script path lives in
//     config/keepawake.local.json ({ "script": "C:\\...\\Keep Awake.bat" }).
//   - macOS (darwin): ON uses Electron's powerSaveBlocker ('prevent-display-sleep')
//     first when injected; otherwise spawns a managed `caffeinate -dims` child
//     process that is killed on release and synchronously on app quit (stopSync).
//
// Independent of God Mode's own blocker (src/overnight.js), which only lives
// for the duration of a run and never keeps the display on.
//
// Everything that touches the OS (spawn, execFile, fs, powerSaveBlocker) is
// injected so the tests never start a real process.
// ============================================================================

'use strict';

const path = require('path');
const os = require('os');
const { expandHome, rehomePath } = require('./projects');

const CONFIG_FILE = 'keepawake.local.json';
const KILL_TIMEOUT_MS = 5000;
const DARWIN_CAFFEINATE_ARGS = Object.freeze(['-dims']);
// The path is spliced into a cmd.exe command line, so anything cmd would read
// as syntax is refused outright rather than escaped.
const CMD_META = /["&|<>^%!\r\n]/;

/**
 * Validates the configured script path at the boundary.
 * @param {unknown} raw parsed keepawake.local.json
 * @param {(p:string)=>boolean} exists
 * @param {string} [home]
 * @returns {{ok:true, script:string}|{ok:false, reason:string}}
 */
function resolveScript(raw, exists, home = os.homedir()) {
  if (!raw || typeof raw !== 'object') return { ok: false, reason: 'not-configured' };
  const script = raw.script;
  if (typeof script !== 'string' || !script.trim()) return { ok: false, reason: 'not-configured' };
  // "~\..." is accepted, and a path under another user's home is re-homed
  // (src/projects.js), so one file works on both PCs.
  const trimmed = expandHome(script.trim(), home);
  if (!path.win32.isAbsolute(trimmed) || CMD_META.test(trimmed)) return { ok: false, reason: 'invalid-path' };
  if (!/\.(bat|cmd)$/i.test(trimmed)) return { ok: false, reason: 'invalid-path' };
  if (exists(trimmed)) return { ok: true, script: trimmed };
  const twin = rehomePath(trimmed, home);
  if (twin && !CMD_META.test(twin) && exists(twin)) return { ok: true, script: twin };
  return { ok: false, reason: 'missing' };
}

/**
 * @param {{
 *   platform: string,
 *   readConfig?: () => unknown,
 *   exists?: (p:string) => boolean,
 *   spawn?: Function,
 *   execFile?: Function,
 *   execFileSync?: Function,
 *   powerSaveBlocker?: { start: Function, stop: Function, isStarted?: Function } | null,
 *   onChange?: (status:Object) => void,
 * }} deps
 */
function createKeepAwake({
  platform,
  readConfig,
  exists,
  spawn,
  execFile,
  execFileSync,
  powerSaveBlocker = null,
  onChange = () => {},
}) {
  let child = null;
  let blockerId = null;
  let lastError = null;

  const hasBlocker = () =>
    Boolean(
      powerSaveBlocker &&
        typeof powerSaveBlocker.start === 'function' &&
        typeof powerSaveBlocker.stop === 'function',
    );

  function resolve() {
    if (platform === 'darwin') {
      if (hasBlocker()) return { ok: true, mode: 'powerSaveBlocker' };
      if (typeof spawn === 'function') return { ok: true, mode: 'caffeinate' };
      return { ok: false, reason: 'unsupported' };
    }
    if (platform !== 'win32') return { ok: false, reason: 'unsupported' };
    try {
      return resolveScript(readConfig(), exists);
    } catch (err) {
      console.error('[keepawake] config read failed:', err && err.message);
      return { ok: false, reason: 'not-configured' };
    }
  }

  function isOn() {
    return child !== null || blockerId !== null;
  }

  function status() {
    const resolved = resolve();
    return {
      on: isOn(),
      available: resolved.ok,
      reason: resolved.ok ? null : resolved.reason,
      error: lastError,
    };
  }

  function notify() {
    onChange(status());
  }

  function attachChild(proc) {
    child = proc;
    proc.on('error', (err) => {
      console.error('[keepawake] process error:', err && err.message);
      if (child !== proc) return;
      child = null;
      lastError = 'spawn-failed';
      notify();
    });
    // Covers both OFF and the child dying on its own (window closed, a
    // PowerShell error, or caffeinate killed externally), so the switch
    // never claims a blocker that is gone.
    proc.on('exit', () => {
      if (child !== proc) return;
      child = null;
      notify();
    });
  }

  function startDarwinCaffeinate() {
    if (typeof spawn !== 'function') {
      lastError = 'spawn-failed';
      return status();
    }
    let proc;
    try {
      proc = spawn('caffeinate', [...DARWIN_CAFFEINATE_ARGS], { stdio: 'ignore' });
    } catch (err) {
      lastError = 'spawn-failed';
      console.error('[keepawake] caffeinate spawn failed:', err && err.message);
      return status();
    }
    attachChild(proc);
    return status();
  }

  function start() {
    if (isOn()) return status();
    const resolved = resolve();
    if (!resolved.ok) {
      lastError = resolved.reason;
      return status();
    }
    lastError = null;

    if (platform === 'darwin') {
      if (resolved.mode === 'powerSaveBlocker') {
        try {
          blockerId = powerSaveBlocker.start('prevent-display-sleep');
          return status();
        } catch (err) {
          console.error('[keepawake] powerSaveBlocker.start failed:', err && err.message);
          blockerId = null;
          // Fall back to managed caffeinate if Electron's blocker threw.
          return startDarwinCaffeinate();
        }
      }
      return startDarwinCaffeinate();
    }

    let proc;
    try {
      // cmd /s /c ""<path>"": /s strips the outer quote pair, the inner pair
      // keeps a path with spaces ("Keep Awake.bat") as one token. Verbatim
      // args so Node does not re-escape the quotes. A .bat cannot be spawned
      // directly (Node refuses it with EINVAL since the 2024 BatBadBut fix).
      proc = spawn('cmd.exe', ['/d', '/s', '/c', `""${resolved.script}""`], {
        windowsHide: true,
        windowsVerbatimArguments: true,
        stdio: 'ignore',
      });
    } catch (err) {
      lastError = 'spawn-failed';
      console.error('[keepawake] spawn failed:', err && err.message);
      return status();
    }
    attachChild(proc);
    return status();
  }

  function releaseBlocker() {
    if (blockerId === null) return false;
    const id = blockerId;
    blockerId = null;
    try {
      if (typeof powerSaveBlocker.isStarted !== 'function' || powerSaveBlocker.isStarted(id)) {
        powerSaveBlocker.stop(id);
      }
    } catch (err) {
      console.error('[keepawake] powerSaveBlocker.stop failed:', err && err.message);
    }
    return true;
  }

  function killDarwinChild(proc, sync) {
    if (typeof proc.kill === 'function') {
      try {
        proc.kill('SIGTERM');
        return;
      } catch (err) {
        console.error('[keepawake] caffeinate kill failed:', err && err.message);
      }
    }
    if (!proc.pid) return;
    if (sync) {
      if (typeof execFileSync !== 'function') return;
      try {
        execFileSync('kill', ['-TERM', String(proc.pid)], {
          timeout: KILL_TIMEOUT_MS,
          stdio: 'ignore',
        });
      } catch (err) {
        console.error('[keepawake] kill on quit failed:', err && err.message);
      }
      return;
    }
    if (typeof execFile !== 'function') return;
    execFile('kill', ['-TERM', String(proc.pid)], { timeout: KILL_TIMEOUT_MS }, (err) => {
      if (err) console.error('[keepawake] kill failed:', err.message);
    });
  }

  function stop() {
    if (releaseBlocker()) return status();
    const proc = child;
    if (!proc) return status();
    child = null;
    if (platform === 'darwin') {
      killDarwinChild(proc, false);
      return status();
    }
    // /T takes the PowerShell grandchild with it - killing only cmd.exe would
    // orphan the process that actually holds the power request.
    execFile(
      'taskkill',
      ['/pid', String(proc.pid), '/T', '/F'],
      { windowsHide: true, timeout: KILL_TIMEOUT_MS },
      (err) => {
        if (err) console.error('[keepawake] taskkill failed:', err.message);
      },
    );
    return status();
  }

  /**
   * Quit-path variant: synchronously releases the blocker or kills the child
   * process so no keep-awake script or caffeinate process survives app quit.
   */
  function stopSync() {
    if (releaseBlocker()) return;
    const proc = child;
    if (!proc) return;
    child = null;
    if (platform === 'darwin') {
      killDarwinChild(proc, true);
      return;
    }
    try {
      execFileSync('taskkill', ['/pid', String(proc.pid), '/T', '/F'], {
        windowsHide: true,
        timeout: KILL_TIMEOUT_MS,
        stdio: 'ignore',
      });
    } catch (err) {
      console.error('[keepawake] taskkill on quit failed:', err && err.message);
    }
  }

  function set(on) {
    return on === true ? start() : stop();
  }

  return { status, set, stop, stopSync };
}

module.exports = { createKeepAwake, resolveScript, CONFIG_FILE, DARWIN_CAFFEINATE_ARGS };
