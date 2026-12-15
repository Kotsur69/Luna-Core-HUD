// ============================================================================
// LunaCore - voice ducking while Luna narrates
// ----------------------------------------------------------------------------
//   - Windows: pauses whatever GSMTC media session is playing when read-aloud
//     narration starts, then resumes it when narration finishes. Only ever
//     resumes media THIS module paused.
//   - macOS (darwin): reads the current system output volume via `osascript`
//     (`output volume of (get volume settings)`), lowers it via `set volume
//     output volume N`, and restores the exact prior volume when narration
//     finishes (or synchronously via restoreSync() on app quit).
//
// Pure policy + injectable execFile/execFileSync so unit tests never run a
// real osascript or GSMTC command.
// ============================================================================

'use strict';

const { execFile, execFileSync } = require('child_process');

const DARWIN_GET_VOLUME_SCRIPT = 'output volume of (get volume settings)';
const DARWIN_DEFAULT_DUCK_FACTOR = 0.25;
const DARWIN_TIMEOUT_MS = 5000;

function defaultLog(msg) {
  console.warn(`[voiceduck] ${msg}`);
}

/**
 * Parses `osascript -e 'output volume of (get volume settings)'` stdout into
 * an integer 0..100, or null when unparseable / "missing value".
 * @param {string} stdout
 * @returns {number|null}
 */
function parseDarwinOutputVolume(stdout) {
  const m = /^\s*(\d+(?:\.\d+)?)\s*$/.exec(String(stdout || ''));
  if (!m) return null;
  const n = Math.round(Number(m[1]));
  return Number.isFinite(n) && n >= 0 && n <= 100 ? n : null;
}

/** Clamps a volume percentage to an integer 0..100 before passing to osascript. */
function clampPercent(n) {
  const v = Math.round(Number(n));
  if (!Number.isFinite(v)) return 0;
  return Math.max(0, Math.min(100, v));
}

/** Reads macOS output volume (0..100) via osascript, or null on failure. */
function getDarwinOutputVolume(deps = {}) {
  const execFileImpl = deps.execFile || execFile;
  const log = deps.log || defaultLog;
  return new Promise((resolve) => {
    try {
      execFileImpl(
        'osascript',
        ['-e', DARWIN_GET_VOLUME_SCRIPT],
        { timeout: DARWIN_TIMEOUT_MS },
        (err, stdout, stderr) => {
          if (err) {
            log(`get volume failed: ${String((stderr && stderr.trim()) || err.message || err)}`);
            resolve(null);
            return;
          }
          const vol = parseDarwinOutputVolume(stdout);
          if (vol === null) log(`unparseable volume output: ${JSON.stringify(String(stdout || '').slice(0, 80))}`);
          resolve(vol);
        },
      );
    } catch (err) {
      log(`get volume spawn failed: ${(err && err.message) || String(err)}`);
      resolve(null);
    }
  });
}

/** Sets macOS output volume (clamped 0..100) via osascript. Resolves boolean. */
function setDarwinOutputVolume(level, deps = {}) {
  const execFileImpl = deps.execFile || execFile;
  const log = deps.log || defaultLog;
  const clamped = clampPercent(level);
  return new Promise((resolve) => {
    try {
      execFileImpl(
        'osascript',
        ['-e', `set volume output volume ${clamped}`],
        { timeout: DARWIN_TIMEOUT_MS },
        (err, _stdout, stderr) => {
          if (err) {
            log(`set volume ${clamped} failed: ${String((stderr && stderr.trim()) || err.message || err)}`);
            resolve(false);
            return;
          }
          resolve(true);
        },
      );
    } catch (err) {
      log(`set volume spawn failed: ${(err && err.message) || String(err)}`);
      resolve(false);
    }
  });
}

/**
 * @param {object} deps
 * @param {string} [deps.platform]              'darwin' enables osascript volume ducking
 * @param {() => boolean} deps.isEnabled        voiceDuckingEnabled pref, read live
 * @param {() => boolean} [deps.isMediaPlaying] a GSMTC session is currently playing (Windows)
 * @param {() => (Promise<any>|any)} [deps.pauseMedia]  send transport "pause" (Windows)
 * @param {() => (Promise<any>|any)} [deps.resumeMedia] send transport "play" (Windows)
 * @param {number} [deps.duckFactor]            macOS volume multiplier while active (0..1, default 0.25)
 * @param {Function} [deps.execFile]            injectable child_process.execFile (macOS tests)
 * @param {Function} [deps.execFileSync]        injectable child_process.execFileSync (macOS quit restore)
 * @param {(msg:string) => void} [deps.log]     failure logger
 */
function createVoiceDuck({
  platform,
  isEnabled,
  isMediaPlaying,
  pauseMedia,
  resumeMedia,
  duckFactor = DARWIN_DEFAULT_DUCK_FACTOR,
  execFile: execFileImpl = execFile,
  execFileSync: execFileSyncImpl = execFileSync,
  log = defaultLog,
}) {
  // True only between a pause/duck WE issued and its matching resume/restore.
  // Deliberately not re-checked against isEnabled() on release so toggling the
  // setting off mid-narration still restores playback / volume we interrupted.
  let pausedByUs = false;
  let priorVolume = null;
  let epoch = 0;
  const factor =
    typeof duckFactor === 'number' && Number.isFinite(duckFactor)
      ? Math.max(0, Math.min(1, duckFactor))
      : DARWIN_DEFAULT_DUCK_FACTOR;

  const isDarwin = platform === 'darwin';

  async function onVoiceActive(active) {
    if (isDarwin) {
      if (active) {
        if (pausedByUs || !isEnabled()) return;
        const myEpoch = ++epoch;
        const current = await getDarwinOutputVolume({ execFile: execFileImpl, log });
        if (current === null || epoch !== myEpoch || pausedByUs || !isEnabled()) return;
        const target = clampPercent(Math.round(current * factor));
        priorVolume = current;
        pausedByUs = true;
        const ok = await setDarwinOutputVolume(target, { execFile: execFileImpl, log });
        if (!ok) {
          if (epoch === myEpoch) {
            priorVolume = null;
            pausedByUs = false;
          }
          return;
        }
        // If narration stopped or quit happened while set volume was in flight,
        // restore the prior volume immediately so the Mac is not left ducked.
        if (epoch !== myEpoch) {
          await setDarwinOutputVolume(current, { execFile: execFileImpl, log });
        }
      } else {
        epoch += 1;
        if (!pausedByUs) return;
        const restoreTo = priorVolume;
        priorVolume = null;
        pausedByUs = false;
        if (restoreTo !== null) {
          await setDarwinOutputVolume(restoreTo, { execFile: execFileImpl, log });
        }
      }
      return;
    }

    if (active) {
      if (pausedByUs || !isEnabled() || !isMediaPlaying()) return;
      pausedByUs = true;
      await pauseMedia();
    } else {
      if (!pausedByUs) return;
      pausedByUs = false;
      await resumeMedia();
    }
  }

  /**
   * Synchronous quit-path cleanup: on macOS, restores the prior output volume
   * immediately so quitting mid-narration never leaves the Mac muted/quiet.
   */
  function restoreSync() {
    epoch += 1;
    if (!isDarwin || !pausedByUs) return;
    const restoreTo = priorVolume;
    priorVolume = null;
    pausedByUs = false;
    if (restoreTo === null) return;
    try {
      execFileSyncImpl('osascript', ['-e', `set volume output volume ${clampPercent(restoreTo)}`], {
        timeout: DARWIN_TIMEOUT_MS,
        stdio: 'ignore',
      });
    } catch (err) {
      log(`restore volume on quit failed: ${(err && err.message) || String(err)}`);
    }
  }

  return {
    onVoiceActive,
    restoreSync,
    get pausedByUs() {
      return pausedByUs;
    },
    get priorVolume() {
      return priorVolume;
    },
  };
}

module.exports = {
  createVoiceDuck,
  parseDarwinOutputVolume,
  getDarwinOutputVolume,
  setDarwinOutputVolume,
  DARWIN_GET_VOLUME_SCRIPT,
};
