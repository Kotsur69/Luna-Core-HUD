// ============================================================================
// LunaCore - Media Deck: now-playing polling + transport/volume commands
// ----------------------------------------------------------------------------
//   - Windows: the now-playing sample comes from the shared PowerShell worker
//     (src/pollWorker.js). The commands wrap helpers/media/now-playing.ps1
//     (GSMTC) and helpers/media/volume.ps1 (Core Audio COM interop), one
//     powershell.exe per click.
//   - macOS (darwin): uses `osascript` via execFile with argv arrays for
//     Apple Music ("Music") and Spotify (only when already running, never
//     launching an app) and system output volume/mute via `get volume settings`
//     / `set volume`. When no supported player is running, reports null
//     truthfully (never fabricated data).
//
// The one piece of renderer-controlled input here is a volume percentage,
// which is clamped to an integer 0-100 BEFORE it becomes an argv entry.
// ============================================================================

'use strict';

const { execFile } = require('child_process');
const path = require('path');

const IS_WINDOWS = process.platform === 'win32';

/**
 * A helper script as PowerShell can open it: in a packaged app this folder is
 * inside app.asar, which only Electron can read; helpers/** is also unpacked
 * next to it (package.json build.asarUnpack). Pure.
 */
function unpackedPath(file) {
  return file.replace(/([\\/])app\.asar([\\/])/, '$1app.asar.unpacked$2');
}

const NOW_PLAYING_SCRIPT = unpackedPath(path.join(__dirname, '..', 'helpers', 'media', 'now-playing.ps1'));
const VOLUME_SCRIPT = unpackedPath(path.join(__dirname, '..', 'helpers', 'media', 'volume.ps1'));

const SAMPLE_MS = 2000;
/** Failure reasons logged once each, so a broken read does not flood the log. */
const MAX_LOGGED_REASONS = 32;
// Generous on purpose: on a loaded laptop a bare `powershell.exe` start alone
// was measured at 5-8 s (endpoint security scanning the spawn), and volume.ps1
// adds its C# interop load on top.
const COMMAND_TIMEOUT_MS = 30000;
const DARWIN_TIMEOUT_MS = 5000;
const ERROR_DETAIL_MAX = 300;

const TRANSPORT_ACTIONS = Object.freeze(['play', 'pause', 'toggle', 'next', 'prev']);
const DARWIN_PLAYERS = Object.freeze(['Spotify', 'Music']);
const DARWIN_TRANSPORT_VERBS = Object.freeze({
  play: 'play',
  pause: 'pause',
  toggle: 'playpause',
  next: 'next track',
  prev: 'previous track',
});
const DARWIN_RUNNING_PLAYERS_SCRIPT =
  'tell application "System Events" to get name of every process whose name is "Spotify" or name is "Music"';

/**
 * Resolves the effective platform for a call while staying backwards-compatible
 * with callers/tests that pass `{ isWindows: true | false }`.
 * @param {{ platform?: string, isWindows?: boolean }} [deps]
 * @returns {string}
 */
function resolveMediaPlatform(deps = {}) {
  if (deps && typeof deps.platform === 'string' && deps.platform) return deps.platform;
  if (deps && typeof deps.isWindows === 'boolean') return deps.isWindows ? 'win32' : 'linux';
  return process.platform;
}

/**
 * Runs a command and resolves {stdout, error}. `error` is null on success,
 * otherwise a short human-readable reason (timeout, exit code + stderr).
 * Never rejects.
 */
function runDetailed(cmd, args, timeout = COMMAND_TIMEOUT_MS, execFileImpl = execFile) {
  return new Promise((resolve) => {
    try {
      execFileImpl(cmd, args, { windowsHide: true, maxBuffer: 1024 * 1024, timeout }, (err, stdout, stderr) => {
        const out = typeof stdout === 'string' ? stdout : '';
        if (!err) return resolve({ stdout: out, error: null });
        const detail = String((stderr && String(stderr).trim()) || err.message || '').slice(0, ERROR_DETAIL_MAX);
        const reason = err.killed ? `timed out after ${timeout} ms` : `exit ${err.code}: ${detail}`;
        return resolve({ stdout: out, error: reason });
      });
    } catch (err) {
      const detail = String((err && err.message) || err).slice(0, ERROR_DETAIL_MAX);
      resolve({ stdout: '', error: detail });
    }
  });
}

/** Runs a command and resolves with stdout; resolves '' on failure/timeout. */
async function run(cmd, args, timeout = COMMAND_TIMEOUT_MS, execFileImpl = execFile) {
  const { stdout, error } = await runDetailed(cmd, args, timeout, execFileImpl);
  return error ? '' : stdout;
}

function runNowPlaying(action, execFileImpl = execFile) {
  return run(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      NOW_PLAYING_SCRIPT,
      '-Action',
      action,
    ],
    COMMAND_TIMEOUT_MS,
    execFileImpl,
  );
}

/** Runs volume.ps1; resolves {stdout, error} (see runDetailed). */
function runVolume(action, level, execFileImpl = execFile) {
  const args = [
    '-NoProfile',
    '-NonInteractive',
    '-ExecutionPolicy',
    'Bypass',
    '-File',
    VOLUME_SCRIPT,
    '-Action',
    action,
  ];
  if (typeof level === 'number') args.push('-Level', String(level));
  return runDetailed('powershell.exe', args, COMMAND_TIMEOUT_MS, execFileImpl);
}

/**
 * Parses the worker's 'media' answer into {title, artist, appId, isPlaying}
 * or null. Null covers every "nothing to show" case alike (no session,
 * malformed output) - same one-shape-for-unknown rule gpu.js's parseGpu uses.
 * @param {string} stdout
 * @returns {{title:string, artist:string, appId:string, isPlaying:boolean}|null}
 */
function parseNowPlaying(stdout) {
  if (!stdout || !stdout.trim()) return null;
  let data;
  try {
    data = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (!data || typeof data !== 'object') return null;
  return {
    title: typeof data.title === 'string' ? data.title : '',
    artist: typeof data.artist === 'string' ? data.artist : '',
    appId: typeof data.appId === 'string' ? data.appId : '',
    isPlaying: data.isPlaying === true,
  };
}

/**
 * Parses the comma-separated running player list from System Events AppleScript.
 * Only allows the fixed DARWIN_PLAYERS allowlist.
 * @param {string} stdout
 * @returns {string[]}
 */
function parseDarwinRunningPlayers(stdout) {
  if (typeof stdout !== 'string' || !stdout.trim()) return [];
  const names = stdout
    .split(/[,\r\n]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  return DARWIN_PLAYERS.filter((p) => names.includes(p));
}

/**
 * Parses AppleScript output of `<player state>\n<track name>\n<track artist>`.
 * Returns null if the player is stopped or reports no track metadata.
 * @param {string} stdout
 * @param {string} appId
 * @returns {{title:string, artist:string, appId:string, isPlaying:boolean}|null}
 */
function parseDarwinNowPlaying(stdout, appId) {
  if (typeof stdout !== 'string' || !stdout.trim()) return null;
  const lines = stdout.replace(/\r/g, '').split('\n');
  const state = (lines[0] || '').trim().toLowerCase();
  if (state !== 'playing' && state !== 'paused') return null;
  const title = (lines[1] || '').trim();
  const artist = (lines[2] || '').trim();
  if (!title && !artist) return null;
  return {
    title,
    artist,
    appId: String(appId || ''),
    isPlaying: state === 'playing',
  };
}

/**
 * Parses macOS `osascript -e 'get volume settings'` output:
 *   `output volume:50, input volume:50, alert volume:100, output muted:false`
 * Returns null when output volume is missing/unparseable (e.g. HDMI audio).
 * @param {string} stdout
 * @returns {{level:number, muted:boolean}|null}
 */
function parseDarwinVolume(stdout) {
  if (typeof stdout !== 'string' || !stdout.trim()) return null;
  const volMatch = /output volume:\s*(-?\d+(?:\.\d+)?)/i.exec(stdout);
  if (!volMatch) return null;
  const level = Number(volMatch[1]);
  if (!Number.isFinite(level)) return null;
  const mutedMatch = /output muted:\s*(true|false)/i.exec(stdout);
  return {
    level: Math.max(0, Math.min(100, Math.round(level))),
    muted: mutedMatch ? mutedMatch[1].toLowerCase() === 'true' : false,
  };
}

/**
 * Extracts the last JSON object line from a script's stdout. Tolerates a BOM,
 * CRLF line endings and stray lines around the payload (PowerShell warnings,
 * progress text) - a whole-stdout JSON.parse failed on any such noise.
 * @param {string} stdout
 * @returns {object|null}
 */
function lastJsonObject(stdout) {
  if (typeof stdout !== 'string') return null;
  const lines = stdout.replace(/^\uFEFF/, '').split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i].trim();
    if (!line.startsWith('{')) continue;
    try {
      const data = JSON.parse(line);
      if (data && typeof data === 'object' && !Array.isArray(data)) return data;
    } catch {
      // Not the payload line - keep scanning upward.
    }
  }
  return null;
}

/**
 * Parses volume.ps1's stdout into {level, muted} or null.
 * @param {string} stdout
 * @returns {{level:number, muted:boolean}|null}
 */
function parseVolume(stdout) {
  const data = lastJsonObject(stdout);
  if (!data) return null;
  const level = typeof data.level === 'number' && Number.isFinite(data.level) ? data.level : null;
  if (level === null) return null;
  return { level: Math.max(0, Math.min(100, Math.round(level))), muted: data.muted === true };
}

/**
 * Extracts the {"error": "..."} message volume.ps1 prints on failure.
 * @param {string} stdout
 * @returns {string|null}
 */
function parseVolumeError(stdout) {
  const data = lastJsonObject(stdout);
  if (!data || typeof data.error !== 'string' || !data.error.trim()) return null;
  return data.error.trim().slice(0, ERROR_DETAIL_MAX);
}

function defaultLog(message) {
  console.warn(`[media] ${message}`);
}

/** Queries which of Spotify / Apple Music are currently running on macOS. */
async function runningDarwinPlayers(execFileImpl = execFile, log = defaultLog) {
  const res = await runDetailed('osascript', ['-e', DARWIN_RUNNING_PLAYERS_SCRIPT], DARWIN_TIMEOUT_MS, execFileImpl);
  if (res.error) {
    log(`darwin running-player check failed: ${res.error}`);
    return [];
  }
  return parseDarwinRunningPlayers(res.stdout);
}

/** Queries a single running macOS player ("Spotify" or "Music") via osascript. */
async function queryDarwinPlayer(player, execFileImpl = execFile, log = defaultLog) {
  if (!DARWIN_PLAYERS.includes(player)) return null;
  const script = `tell application "${player}" to return (player state as string) & linefeed & (name of current track) & linefeed & (artist of current track)`;
  const res = await runDetailed('osascript', ['-e', script], DARWIN_TIMEOUT_MS, execFileImpl);
  if (res.error) {
    // A running player with no loaded track throws an AppleScript error (-1728);
    // log unexpected failures and return null without fabricating metadata.
    if (!/can.t get current track|-1728/i.test(res.error)) {
      log(`darwin query for ${player} failed: ${res.error}`);
    }
    return null;
  }
  return parseDarwinNowPlaying(res.stdout, player);
}

/**
 * Queries Apple Music / Spotify on macOS. Prefers whichever running player is
 * actively playing; otherwise returns the first paused player, or null when no
 * supported player is running/has a track.
 */
async function sampleDarwinMedia(deps = {}) {
  const execFileImpl = deps.execFile || execFile;
  const log = deps.log || defaultLog;
  const running = await runningDarwinPlayers(execFileImpl, log);
  if (running.length === 0) return null;
  let paused = null;
  for (const player of running) {
    const info = await queryDarwinPlayer(player, execFileImpl, log);
    if (!info) continue;
    if (info.isPlaying) return info;
    if (!paused) paused = info;
  }
  return paused;
}

/**
 * Sends a transport command on macOS to the active/running Spotify or Apple
 * Music app. Returns false truthfully if neither player is running.
 */
async function sendDarwinTransportCommand(action, deps = {}) {
  const verb = DARWIN_TRANSPORT_VERBS[action];
  if (!verb) return false;
  const execFileImpl = deps.execFile || execFile;
  const log = deps.log || defaultLog;
  const running = await runningDarwinPlayers(execFileImpl, log);
  if (running.length === 0) return false;

  // Prefer the player that is currently playing if more than one is open.
  let target = running[0];
  if (running.length > 1) {
    for (const player of running) {
      const info = await queryDarwinPlayer(player, execFileImpl, log);
      if (info && info.isPlaying) {
        target = player;
        break;
      }
    }
  }
  const script = `tell application "${target}" to ${verb}`;
  const res = await runDetailed('osascript', ['-e', script], DARWIN_TIMEOUT_MS, execFileImpl);
  if (res.error) {
    log(`darwin transport '${action}' for ${target} failed: ${res.error}`);
    return false;
  }
  return true;
}

/** Runs macOS volume get/set/mute via osascript. */
function runDarwinVolume(action, level, execFileImpl = execFile) {
  let args;
  if (action === 'get') {
    args = ['-e', 'get volume settings'];
  } else if (action === 'set') {
    const clamped = Math.max(0, Math.min(100, Math.round(Number(level) || 0)));
    args = ['-e', `set volume output volume ${clamped}`, '-e', 'get volume settings'];
  } else if (action === 'mute') {
    args = [
      '-e',
      'set cur to output muted of (get volume settings)',
      '-e',
      'set volume output muted (not cur)',
      '-e',
      'get volume settings',
    ];
  } else {
    return Promise.resolve({ stdout: '', error: `unsupported action: ${action}` });
  }
  return runDetailed('osascript', args, DARWIN_TIMEOUT_MS, execFileImpl);
}

/**
 * One-shot now-playing sample. Resolves null when unsupported or no session;
 * on Windows it rejects with the reason when the poll worker has no answer.
 * @param {{ platform?: string, execFile?: Function, log?: Function,
 *   query?: (name: string) => Promise<string> }} [deps]
 */
async function sampleMedia(deps = {}) {
  const platform = resolveMediaPlatform(deps);
  if (platform === 'darwin') return sampleDarwinMedia(deps);
  if (platform !== 'win32' || typeof deps.query !== 'function') return null;
  return parseNowPlaying(await deps.query('media'));
}

/**
 * Fires one of the five transport commands against the active media player.
 * @param {'play'|'pause'|'toggle'|'next'|'prev'} action
 * @param {{ platform?: string, execFile?: Function, log?: Function }} [deps]
 * @returns {Promise<boolean>}
 */
async function sendTransportCommand(action, deps = {}) {
  if (!TRANSPORT_ACTIONS.includes(action)) return false;
  const platform = resolveMediaPlatform(deps);
  if (platform === 'darwin') return sendDarwinTransportCommand(action, deps);
  if (platform !== 'win32') return false;
  const out = await runNowPlaying(action, deps.execFile || execFile);
  if (!out || !out.trim()) return false;
  try {
    return JSON.parse(out).ok === true;
  } catch {
    return false;
  }
}

/**
 * Test seam shared by the volume calls: `runner(action, level)` resolves
 * {stdout, error} like runVolume, `platform` / `isWindows` overrides the
 * platform check, `execFile` stubs child_process.execFile, `log(message)`
 * receives failure reports.
 * @typedef {{runner?:Function, platform?:string, isWindows?:boolean, execFile?:Function, log?:Function}} VolumeDeps
 */

/**
 * Runs one volume action and parses its state. Every failure - timeout,
 * non-zero exit, script-reported error, unparseable output - is logged with
 * its reason and resolves null; the IPC contract (state or null) is unchanged.
 * @param {'get'|'set'|'mute'} action
 * @param {number|undefined} level
 * @param {VolumeDeps} [deps]
 * @returns {Promise<{level:number, muted:boolean}|null>}
 */
async function volumeCommand(action, level, deps = {}) {
  const platform = resolveMediaPlatform(deps);
  if (platform !== 'win32' && platform !== 'darwin') return null;
  const log = deps.log || defaultLog;
  const execFileImpl = deps.execFile || execFile;
  const defaultRunner =
    platform === 'darwin'
      ? (a, l) => runDarwinVolume(a, l, execFileImpl)
      : (a, l) => runVolume(a, l, execFileImpl);
  const runner = deps.runner || defaultRunner;
  const parser = platform === 'darwin' ? parseDarwinVolume : parseVolume;

  let result;
  try {
    result = await runner(action, level);
  } catch (err) {
    result = { stdout: '', error: (err && err.message) || String(err) };
  }
  const stdout = result && typeof result.stdout === 'string' ? result.stdout : '';
  const state = parser(stdout);
  if (state) return state;
  const reason =
    parseVolumeError(stdout) ||
    (result && result.error) ||
    `unparseable output: ${JSON.stringify(stdout.slice(0, 120))}`;
  log(`volume '${action}' failed: ${reason}`);
  return null;
}

/**
 * Reads the system master volume/mute state. Resolves null on unsupported OS or failure.
 * @param {VolumeDeps} [deps]
 */
async function getVolume(deps) {
  return volumeCommand('get', undefined, deps);
}

/**
 * Sets the system master volume. `percent` is clamped to an integer 0-100
 * before it ever becomes an argv entry.
 * @param {number} percent
 * @param {VolumeDeps} [deps]
 * @returns {Promise<{level:number, muted:boolean}|null>}
 */
async function setVolume(percent, deps) {
  const clamped = Math.max(0, Math.min(100, Math.round(Number(percent) || 0)));
  return volumeCommand('set', clamped, deps);
}

let pendingToggle = null;

/**
 * Toggles system mute. Resolves null on unsupported OS or failure. Concurrent
 * callers share the one in-flight toggle so two rapid clicks cannot cancel out.
 * @param {VolumeDeps} [deps]
 * @returns {Promise<{level:number, muted:boolean}|null>}
 */
function toggleMute(deps) {
  if (pendingToggle) return pendingToggle;
  pendingToggle = volumeCommand('mute', undefined, deps).finally(() => {
    pendingToggle = null;
  });
  return pendingToggle;
}

/**
 * Polls now-playing on its own timer and pushes to `onUpdate` only when the
 * reading changed (cheap JSON-string compare).
 */
class MediaSampler {
  constructor(intervalMs = SAMPLE_MS, onUpdate = null, deps = {}) {
    this.intervalMs = intervalMs;
    this.onUpdate = onUpdate;
    this.deps = deps;
    this.timer = null;
    this.latest = null;
    this.latestKey = '';
    this.busy = false;
    this.log = deps.log || defaultLog;
    this.loggedReasons = new Set();
  }

  start() {
    if (this.timer) return;
    this.latestKey = ''; // whoever just started watching gets the first sample, changed or not
    this.timer = setInterval(() => this.tick(), this.intervalMs);
    if (this.timer.unref) this.timer.unref();
    this.tick();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async tick() {
    if (this.busy) return;
    this.busy = true;
    try {
      const sample = await this.read();
      const key = JSON.stringify(sample);
      if (key !== this.latestKey) {
        this.latestKey = key;
        this.latest = sample;
        if (this.onUpdate) this.onUpdate(sample);
      }
    } finally {
      this.busy = false;
    }
  }

  /** One sample; a failed read is logged once per reason and counts as "nothing playing". */
  async read() {
    try {
      return await sampleMedia(this.deps);
    } catch (err) {
      const reason = (err && err.message) || String(err);
      if (!this.loggedReasons.has(reason) && this.loggedReasons.size < MAX_LOGGED_REASONS) {
        this.loggedReasons.add(reason);
        this.log(`now-playing read failed: ${reason}`);
      }
      return null;
    }
  }

  current() {
    return this.latest;
  }
}

module.exports = {
  unpackedPath,
  sampleMedia,
  parseNowPlaying,
  parseDarwinRunningPlayers,
  parseDarwinNowPlaying,
  parseDarwinVolume,
  parseVolume,
  parseVolumeError,
  MediaSampler,
  sendTransportCommand,
  getVolume,
  setVolume,
  toggleMute,
  IS_WINDOWS,
  DARWIN_PLAYERS,
};
