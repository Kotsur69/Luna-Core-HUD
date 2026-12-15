// ============================================================================
// LunaCore - power control for God Mode runs (Windows + macOS)
// ----------------------------------------------------------------------------
// The OS half of two run options (src/orchestraPower.js decides WHEN):
//
//   - scheduleWake(atMs) / cancelWake(): Windows one-shot Task Scheduler task
//     with WakeToRun. Unsupported on macOS (scheduled wake needs root pmset).
//   - sleepNow(): Windows Suspend via SetSuspendState; macOS `pmset sleepnow`.
//   - canWake(): Windows powercfg check; unsupported on macOS.
//   - shutdownIn(seconds) / abortShutdown(): Windows `shutdown /s /t` & `/a`;
//     macOS `osascript -e 'tell app "System Events" to shut down'` (no sudo,
//     with a cancellable JS timer when seconds > 0).
//   - restart(): Windows `shutdown /r /t 0`; macOS
//     `osascript -e 'tell app "System Events" to restart'` (no sudo).
//   - batteryPercent(): Windows Win32_Battery; macOS `pmset -g batt`.
//
// Every child process goes through execFile with an argv array, never a
// shell string. On unsupported OSes every function is a no-op returning
// {ok:false, reason:'unsupported'}.
// ============================================================================

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

const WAKE_TASK_NAME = 'LunaCore God Mode wake';
const SHUTDOWN_COMMENT = 'LunaCore God Mode run finished';
const EXEC_TIMEOUT_MS = 20 * 1000;
// The wake task expires (and deletes itself) this long after its trigger.
const WAKE_TASK_TTL_MS = 60 * 60 * 1000;
const MAX_SHUTDOWN_DELAY_S = 315360000; // shutdown.exe's own upper bound
const SUSPEND_SCRIPT =
  "Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.Application]::SetSuspendState('Suspend', $false, $false) | Out-Null";
// RTCWAKE: "Allow wake timers" under the current power scheme's Sleep group.
const WAKE_TIMER_QUERY = ['/query', 'SCHEME_CURRENT', 'SUB_SLEEP', 'RTCWAKE'];
// The average charge of every battery, or nothing when there is none.
const BATTERY_SCRIPT =
  '(Get-CimInstance -ClassName Win32_Battery | Measure-Object -Property EstimatedChargeRemaining -Average).Average';
const DARWIN_SHUTDOWN_SCRIPT = 'tell app "System Events" to shut down';
const DARWIN_RESTART_SCRIPT = 'tell app "System Events" to restart';

const UNSUPPORTED = Object.freeze({ ok: false, reason: 'unsupported' });

/** Promise wrapper over child_process.execFile. Never rejects. */
function defaultExec(file, args, opts = {}) {
  return new Promise((resolve) => {
    execFile(file, args, { windowsHide: true, timeout: EXEC_TIMEOUT_MS, ...opts }, (err, stdout, stderr) => {
      resolve({
        ok: !err,
        code: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
        stdout: String(stdout || ''),
        stderr: String(stderr || ''),
      });
    });
  });
}

const pad = (n) => String(n).padStart(2, '0');

/** Task Scheduler wants local wall-clock time without a zone: 2026-10-22T05:31:00. */
function localStamp(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/**
 * powershell's battery output -> a percentage 0..100, or null.
 * @param {string} text
 * @returns {number|null}
 */
function parseBatteryPercent(text) {
  const m = /^\s*(\d+(?:[.,]\d+)?)\s*$/.exec(String(text || ''));
  if (!m) return null;
  const n = Math.round(Number(m[1].replace(',', '.')));
  return n >= 0 && n <= 100 ? n : null;
}

/**
 * macOS `pmset -g batt` output -> a percentage 0..100, or null on desktop Macs.
 * @param {string} text
 * @returns {number|null}
 */
function parseDarwinBatteryPercent(text) {
  const m = /\b(\d{1,3})%/.exec(String(text || ''));
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) && n >= 0 && n <= 100 ? n : null;
}

/**
 * The wake task's XML: one time trigger at `atMs`, WakeToRun, a no-op action.
 * @param {number} atMs epoch ms
 * @returns {string}
 */
function wakeTaskXml(atMs) {
  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>Wakes the PC for a LunaCore God Mode run after the usage limit resets.</Description>
  </RegistrationInfo>
  <Triggers>
    <TimeTrigger>
      <StartBoundary>${localStamp(atMs)}</StartBoundary>
      <EndBoundary>${localStamp(atMs + WAKE_TASK_TTL_MS)}</EndBoundary>
      <Enabled>true</Enabled>
    </TimeTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <StartWhenAvailable>false</StartWhenAvailable>
    <WakeToRun>true</WakeToRun>
    <ExecutionTimeLimit>PT1M</ExecutionTimeLimit>
    <DeleteExpiredTaskAfter>PT0S</DeleteExpiredTaskAfter>
    <Enabled>true</Enabled>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>%SystemRoot%\\System32\\cmd.exe</Command>
      <Arguments>/c exit 0</Arguments>
    </Exec>
  </Actions>
</Task>
`;
}

/**
 * The first block of `powercfg /a` lists the AVAILABLE sleep states (the
 * header is localized; the state codes are not).
 * @param {string} text
 * @returns {boolean}
 */
function hasSleepState(text) {
  const lines = String(text || '').replace(/\r/g, '').split('\n');
  const start = lines.findIndex((l) => l.trim());
  if (start < 0) return false;
  const end = lines.findIndex((l, i) => i > start && !l.trim());
  const block = lines.slice(start + 1, end < 0 ? lines.length : end).join('\n');
  return /\bS[0-3]\b/.test(block);
}

/**
 * Current AC value of RTCWAKE from `powercfg /query`: 0 off, 1 on,
 * 2 important timers only. null when it cannot be read.
 * @param {string} text
 * @returns {number|null}
 */
function wakeTimerSetting(text) {
  const hex = String(text || '').match(/0x[0-9a-f]{8}/gi);
  return hex && hex.length ? parseInt(hex[0], 16) : null;
}

/**
 * @param {{
 *   platform?: string,
 *   exec?: (file:string, args:string[], opts?:object) => Promise<{ok:boolean, code:number, stdout:string, stderr:string}>,
 *   writeFile?: (file:string, data:Buffer) => void,
 *   removeFile?: (file:string) => void,
 *   tmpDir?: () => string,
 *   setTimer?: Function,
 *   clearTimer?: Function,
 *   log?: (msg:string) => void,
 * }} [deps]
 */
function createPowerCtl(deps = {}) {
  const platform = deps.platform || process.platform;
  const exec = deps.exec || defaultExec;
  const writeFile = deps.writeFile || ((file, data) => fs.writeFileSync(file, data, { mode: 0o600, flag: 'wx' }));
  const removeFile = deps.removeFile || ((file) => fs.rmSync(file, { force: true }));
  const tmpDir = deps.tmpDir || os.tmpdir;
  const setTimer = deps.setTimer || setTimeout;
  const clearTimer = deps.clearTimer || clearTimeout;
  const log = deps.log || ((msg) => console.warn(`[powerctl] ${msg}`));

  const fail = (res, reason) => ({ ok: false, reason, detail: (res.stderr || res.stdout || '').trim().slice(0, 200) || null });

  if (platform === 'darwin') {
    const none = async () => UNSUPPORTED;
    let shutdownTimer = null;

    async function sleepNow() {
      const res = await exec('pmset', ['sleepnow'], { timeout: 0 });
      return res.ok ? { ok: true } : fail(res, 'suspendFailed');
    }

    async function shutdownIn(seconds) {
      const n = Math.round(Number(seconds));
      if (!Number.isFinite(n) || n < 0 || n > MAX_SHUTDOWN_DELAY_S) return { ok: false, reason: 'badDelay' };
      if (shutdownTimer) {
        clearTimer(shutdownTimer);
        shutdownTimer = null;
      }
      if (n === 0) {
        const res = await exec('osascript', ['-e', DARWIN_SHUTDOWN_SCRIPT]);
        return res.ok ? { ok: true } : fail(res, 'shutdownFailed');
      }
      shutdownTimer = setTimer(() => {
        shutdownTimer = null;
        Promise.resolve(exec('osascript', ['-e', DARWIN_SHUTDOWN_SCRIPT]))
          .then((res) => {
            if (!res || !res.ok) log(`delayed macOS shutdown failed: ${(res && (res.stderr || res.stdout)) || 'unknown error'}`);
          })
          .catch((err) => log(`delayed macOS shutdown threw: ${(err && err.message) || String(err)}`));
      }, n * 1000);
      if (shutdownTimer && typeof shutdownTimer.unref === 'function') shutdownTimer.unref();
      return { ok: true };
    }

    async function abortShutdown() {
      if (!shutdownTimer) return { ok: false, reason: 'shutdownFailed', detail: 'no pending shutdown' };
      clearTimer(shutdownTimer);
      shutdownTimer = null;
      return { ok: true };
    }

    async function restart() {
      const res = await exec('osascript', ['-e', DARWIN_RESTART_SCRIPT]);
      return res.ok ? { ok: true } : fail(res, 'restartFailed');
    }

    async function batteryPercent() {
      const res = await exec('pmset', ['-g', 'batt']);
      if (!res.ok) return fail(res, 'batteryFailed');
      const percent = parseDarwinBatteryPercent(res.stdout);
      return percent === null ? { ok: false, reason: 'noBattery' } : { ok: true, percent };
    }

    return {
      // Scheduled wake tasks are Windows Task Scheduler-only; pmset schedule requires sudo.
      scheduleWake: none,
      cancelWake: none,
      canWake: none,
      sleepNow,
      shutdownIn,
      abortShutdown,
      restart,
      batteryPercent,
    };
  }

  if (platform !== 'win32') {
    const none = async () => UNSUPPORTED;
    return {
      scheduleWake: none,
      cancelWake: none,
      sleepNow: none,
      canWake: none,
      shutdownIn: none,
      abortShutdown: none,
      restart: none,
      batteryPercent: none,
    };
  }

  async function scheduleWake(atMs) {
    if (!Number.isFinite(atMs)) return { ok: false, reason: 'badTime' };
    const file = path.join(tmpDir(), `lunacore-wake-${process.pid}-${Date.now()}.xml`);
    try {
      // schtasks reads UTF-16 LE with a BOM reliably; UTF-8 is hit and miss.
      writeFile(file, Buffer.from(`﻿${wakeTaskXml(atMs)}`, 'utf16le'));
    } catch {
      return { ok: false, reason: 'writeFailed' };
    }
    try {
      const res = await exec('schtasks.exe', ['/Create', '/TN', WAKE_TASK_NAME, '/XML', file, '/F']);
      return res.ok ? { ok: true } : fail(res, 'schtasksFailed');
    } finally {
      try {
        removeFile(file);
      } catch {
        // A leftover temp file is harmless.
      }
    }
  }

  async function cancelWake() {
    const res = await exec('schtasks.exe', ['/Delete', '/TN', WAKE_TASK_NAME, '/F']);
    return res.ok ? { ok: true } : fail(res, 'schtasksFailed');
  }

  async function sleepNow() {
    const res = await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', SUSPEND_SCRIPT], { timeout: 0 });
    return res.ok ? { ok: true } : fail(res, 'suspendFailed');
  }

  async function canWake() {
    const states = await exec('powercfg.exe', ['/a']);
    if (states.ok && !hasSleepState(states.stdout)) return { ok: false, reason: 'noSleepState' };
    const timers = await exec('powercfg.exe', WAKE_TIMER_QUERY);
    const value = timers.ok ? wakeTimerSetting(timers.stdout) : null;
    if (value === 0) return { ok: false, reason: 'wakeTimersOff' };
    if (value === 2) return { ok: false, reason: 'wakeTimersImportantOnly' };
    if (value === 1 && states.ok) return { ok: true, reason: null };
    return { ok: true, reason: 'unknown' };
  }

  async function shutdownIn(seconds) {
    const n = Math.round(Number(seconds));
    if (!Number.isFinite(n) || n < 0 || n > MAX_SHUTDOWN_DELAY_S) return { ok: false, reason: 'badDelay' };
    const res = await exec('shutdown.exe', ['/s', '/t', String(n), '/c', SHUTDOWN_COMMENT]);
    return res.ok ? { ok: true } : fail(res, 'shutdownFailed');
  }

  async function abortShutdown() {
    const res = await exec('shutdown.exe', ['/a']);
    return res.ok ? { ok: true } : fail(res, 'shutdownFailed');
  }

  async function restart() {
    const res = await exec('shutdown.exe', ['/r', '/t', '0', '/c', SHUTDOWN_COMMENT]);
    return res.ok ? { ok: true } : fail(res, 'restartFailed');
  }

  async function batteryPercent() {
    const res = await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', BATTERY_SCRIPT]);
    if (!res.ok) return fail(res, 'batteryFailed');
    const percent = parseBatteryPercent(res.stdout);
    return percent === null ? { ok: false, reason: 'noBattery' } : { ok: true, percent };
  }

  return { scheduleWake, cancelWake, sleepNow, canWake, shutdownIn, abortShutdown, restart, batteryPercent };
}

module.exports = {
  createPowerCtl,
  defaultExec,
  wakeTaskXml,
  localStamp,
  hasSleepState,
  wakeTimerSetting,
  parseBatteryPercent,
  parseDarwinBatteryPercent,
  WAKE_TASK_NAME,
  SHUTDOWN_COMMENT,
  DARWIN_SHUTDOWN_SCRIPT,
  DARWIN_RESTART_SCRIPT,
};
