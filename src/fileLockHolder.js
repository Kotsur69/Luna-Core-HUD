// ============================================================================
// LunaCore - which process holds a file open
// ----------------------------------------------------------------------------
// Used when a build fails with EBUSY: the failure reason names the holder
// instead of leaving a bare "resource busy or locked".
//
// OS-specific lookup lives in src/platform.js (Windows Restart Manager via
// PowerShell on win32; `lsof -- <path>` on macOS). Every failure is an answer
// ({ok:false, reason}), never a throw.
// ============================================================================

'use strict';

const {
  whoLocksFile,
  parseWindowsLockHolders,
  parsePosixLockHolders,
  LOCK_LOOKUP_TIMEOUT_MS,
} = require('./platform');

const LOOKUP_TIMEOUT_MS = LOCK_LOOKUP_TIMEOUT_MS;

/**
 * Pure. Holders in words: 'electron.exe (pid 123), Code.exe (pid 9)'.
 * @param {{pid:number, app:string, exe:string}[]} holders
 * @returns {string}
 */
function describeHolders(holders) {
  return (Array.isArray(holders) ? holders : []).map((h) => `${h.exe || h.app || 'unknown process'} (pid ${h.pid})`).join(', ');
}

/**
 * Pure. The path an EBUSY error names ("EBUSY: resource busy or locked,
 * unlink 'C:\\...\\app.asar'"), or null.
 * @param {string} output tool output
 * @returns {string|null}
 */
function lockedPathOf(output) {
  // Greedy to the last quote on the line: a path may hold an apostrophe (O'Brien).
  const m = /EBUSY: resource busy or locked, \w+ '(.{1,1024})'/.exec(String(output || ''));
  return m ? m[1] : null;
}

/**
 * Who has `file` open (Windows Restart Manager on win32, `lsof` on darwin).
 * @param {string} file absolute path
 * @param {{exec?:Function, execFileImpl?:Function, platform?:string, env?:object, timeoutMs?:number}} [deps]
 * @returns {Promise<{ok:true, holders:{pid:number, app:string, exe:string}[]}|{ok:false, reason:string}>} never rejects
 */
function findLockHolders(file, deps = {}) {
  return whoLocksFile(file, deps);
}

module.exports = {
  findLockHolders,
  parseHolders: parseWindowsLockHolders,
  parsePosixHolders: parsePosixLockHolders,
  describeHolders,
  lockedPathOf,
  LOOKUP_TIMEOUT_MS,
};
