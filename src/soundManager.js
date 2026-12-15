// ============================================================================
// LunaCore - Sound Manager (Windows mpv / macOS afplay audio engine)
// ----------------------------------------------------------------------------
//   - Windows / Linux: owns ONE persistent `mpv --idle` process controlled over
//     its JSON IPC pipe so every play() sends a `loadfile` command with no
//     per-event process spawn.
//   - macOS (darwin): uses the built-in `/usr/bin/afplay` (zero Homebrew/mpv
//     install required) with `-v <0..1>` volume scaling, replace or append-play
//     queueing, onBusyChange edges for voice ducking, and tracked child process
//     termination on stop() so no `afplay` process survives app quit.
//
// Fails silent + loud-once: if the audio backend is missing, start() logs ONE
// warning and every play() call becomes a no-op.
// ============================================================================

'use strict';

const { spawn, execSync, execFileSync } = require('child_process');
const net = require('net');
const os = require('os');
const path = require('path');
const fs = require('fs');

const IS_WINDOWS = process.platform === 'win32';
const DEFAULT_AFPLAY_PATH = '/usr/bin/afplay';

// How long to wait after spawning mpv before the first IPC connect attempt -
// mpv needs a moment to create the pipe/socket. Windows: named pipe (no
// filesystem entry). POSIX: unix socket path in tmpdir.
const CONNECT_DELAY_MS = 400;
const MAX_CONNECT_ATTEMPTS = 5;
const RECONNECT_DELAY_MS = 300;

// `channel` distinguishes multiple SoundManager instances in the same process
// (§11.2 runs SFX and narration on separate instances so a UI blip cannot cut
// off a multi-sentence readout) - same pid, different pipe.
function ipcPath(channel, platform = process.platform) {
  const tag = channel ? `-${channel}` : '';
  return platform === 'win32'
    ? `\\\\.\\pipe\\lunacore-mpv-${process.pid}${tag}`
    : path.join(os.tmpdir(), `lunacore-mpv-${process.pid}${tag}.sock`);
}

function clampVolume(v) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.max(0, Math.min(100, Math.round(n))) : 70;
}

/** Converts 0..100 integer volume to afplay's `-v` linear gain string (0..1). */
function afplayVolume(v) {
  return String(Number((clampVolume(v) / 100).toFixed(2)));
}

/** Finds mpv on PATH, or at a user-configured override. Throws if absent. */
function resolveMpv(deps = {}) {
  const platform = deps.platform || process.platform;
  const existsSyncImpl = deps.existsSync || fs.existsSync;
  const execSyncImpl = deps.execSync || execSync;
  const override = process.env.LUNACORE_MPV_PATH;
  if (override && existsSyncImpl(override)) return override;
  // `spawn` on Windows needs the .exe resolved by the shell, so probe with
  // `where`/`command -v` rather than trusting a bare name would resolve.
  const probe = platform === 'win32' ? 'where mpv' : 'command -v mpv';
  try {
    const out = execSyncImpl(probe, { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
    const first = out.split(/\r?\n/)[0];
    if (first) return first;
  } catch {
    /* not found */
  }
  throw new Error('mpv not found');
}

/** Finds macOS `afplay` (override, standard /usr/bin/afplay, or PATH). Throws if absent. */
function resolveAfplay(deps = {}) {
  const existsSyncImpl = deps.existsSync || fs.existsSync;
  const execFileSyncImpl = deps.execFileSync || execFileSync;
  const override = process.env.LUNACORE_AFPLAY_PATH;
  if (override && existsSyncImpl(override)) return override;
  if (existsSyncImpl(DEFAULT_AFPLAY_PATH)) return DEFAULT_AFPLAY_PATH;
  try {
    const out = execFileSyncImpl('which', ['afplay'], { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
    const first = out.split(/\r?\n/)[0];
    if (first && existsSyncImpl(first)) return first;
  } catch {
    /* not found */
  }
  throw new Error('afplay not found');
}

class SoundManager {
  /** @param {{
   *   volume?: number,
   *   channel?: string,
   *   onBusyChange?: (busy: boolean) => void,
   *   platform?: string,
   *   spawn?: Function,
   *   execSync?: Function,
   *   execFileSync?: Function,
   *   existsSync?: (p: string) => boolean,
   *   log?: (msg: string) => void,
   * }} [opts]
   */
  constructor(opts = {}) {
    this.platform = opts.platform || process.platform;
    this._spawn = opts.spawn || spawn;
    this._execSync = opts.execSync || execSync;
    this._execFileSync = opts.execFileSync || execFileSync;
    this._existsSync = opts.existsSync || fs.existsSync;
    this._log = opts.log || ((msg) => console.warn(`[soundManager] ${msg}`));

    this.volume = clampVolume(opts.volume);
    this.enabled = true; // user toggle (Preferences); wired from uiprefs by main.js
    this.available = false; // becomes true once backend (mpv IPC or afplay) is ready
    // Why sound is (not) working, for the diagnostics tile (src/diagnostics.js).
    //   'starting' | 'ok' | 'not-found' | 'spawn-failed' | 'ipc-failed'
    this.reason = 'starting';
    this.proc = null;
    this.sock = null;
    this.afplayPath = null;
    this._afplayProcs = new Set();
    this._afplayQueue = [];
    this.warned = false;
    this.pending = []; // commands queued while the mpv IPC socket is still connecting
    this.ipcPath = ipcPath(opts.channel, this.platform);
    // Playback-busy tracking, only when a listener asked for it (voice ducking).
    this.onBusyChange = typeof opts.onBusyChange === 'function' ? opts.onBusyChange : null;
    this.activeFiles = 0;
    this.busy = false;
    this._evtBuf = '';
  }

  /** Initializes audio playback (afplay on macOS, persistent `mpv --idle` elsewhere). */
  start() {
    if (this.platform === 'darwin') {
      try {
        this.afplayPath = resolveAfplay({
          existsSync: this._existsSync,
          execFileSync: this._execFileSync,
        });
        this.available = true;
        this.reason = 'ok';
      } catch {
        this.available = false;
        this.reason = 'not-found';
        this._warnOnce('afplay not found - sound feedback disabled (silent fallback)');
      }
      return;
    }

    let mpvPath;
    try {
      mpvPath = resolveMpv({
        platform: this.platform,
        existsSync: this._existsSync,
        execSync: this._execSync,
      });
    } catch {
      this.reason = 'not-found';
      this._warnOnce('mpv not found on PATH - sound feedback disabled (silent fallback)');
      return;
    }

    this.proc = this._spawn(
      mpvPath,
      [
        '--idle=yes',
        '--keep-open=yes',
        '--no-video',
        '--no-terminal',
        '--no-config',
        `--input-ipc-server=${this.ipcPath}`,
        `--volume=${this.volume}`,
      ],
      { stdio: 'ignore' },
    );

    this.proc.on('error', () => {
      this.reason = 'spawn-failed';
      this._warnOnce('mpv failed to start - sound feedback disabled');
    });
    this.proc.on('exit', () => {
      this.available = false;
      this.sock = null;
    });

    setTimeout(() => this._connect(), CONNECT_DELAY_MS);
  }

  _connect(attempt = 0) {
    const sock = net.createConnection(this.ipcPath);
    sock.on('connect', () => {
      this.sock = sock;
      this.available = true;
      this.reason = 'ok';
      for (const cmd of this.pending.splice(0)) this._send(cmd);
    });
    if (this.onBusyChange) {
      sock.setEncoding('utf8');
      sock.on('data', (chunk) => this._readEvents(chunk));
    }
    sock.on('error', () => {
      if (attempt < MAX_CONNECT_ATTEMPTS) {
        setTimeout(() => this._connect(attempt + 1), RECONNECT_DELAY_MS);
      } else {
        this.reason = 'ipc-failed';
        this._warnOnce('could not reach mpv IPC socket - sound feedback disabled');
      }
    });
  }

  _send(commandObj) {
    if (!this.sock) {
      this.pending.push(commandObj);
      return;
    }
    try {
      this.sock.write(JSON.stringify(commandObj) + '\n');
    } catch {
      /* pipe closed mid-write - next play() call will re-warn if still dead */
    }
  }

  _warnOnce(msg) {
    if (this.warned) return;
    this.warned = true;
    this._log(msg);
  }

  /**
   * Feeds a raw socket chunk through the newline-delimited-JSON reassembler
   * and acts on mpv's start-file / end-file events.
   */
  _readEvents(chunk) {
    this._evtBuf += chunk;
    const lines = this._evtBuf.split('\n');
    this._evtBuf = lines.pop() || ''; // keep the trailing partial line
    for (const line of lines) {
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (msg.event === 'start-file') this._setActive(this.activeFiles + 1);
      else if (msg.event === 'end-file') this._setActive(this.activeFiles - 1);
    }
  }

  /** Updates the in-flight-file count and fires onBusyChange on a 0<->1+ edge. */
  _setActive(n) {
    this.activeFiles = Math.max(0, n);
    const busy = this.activeFiles > 0;
    if (busy === this.busy) return;
    this.busy = busy;
    if (!this.onBusyChange) return;
    try {
      this.onBusyChange(busy);
    } catch {
      /* a listener throwing must not take the audio channel down */
    }
  }

  _killAfplayProcs() {
    for (const proc of [...this._afplayProcs]) {
      this._afplayProcs.delete(proc);
      if (typeof proc.kill === 'function') {
        try {
          proc.kill('SIGTERM');
        } catch {
          /* already dead */
        }
      }
    }
  }

  _spawnAfplay(filePath) {
    if (!this.available || !this.afplayPath) return;
    let proc;
    try {
      proc = this._spawn(this.afplayPath, ['-v', afplayVolume(this.volume), filePath], { stdio: 'ignore' });
    } catch (err) {
      this._log(`afplay spawn failed: ${(err && err.message) || String(err)}`);
      this._drainAfplayQueue();
      return;
    }
    this._afplayProcs.add(proc);
    this._setActive(this._afplayProcs.size);

    let done = false;
    const onFinished = () => {
      if (done) return;
      done = true;
      const wasTracked = this._afplayProcs.delete(proc);
      if (wasTracked && this._afplayQueue.length > 0 && this.available && this.enabled) {
        this._drainAfplayQueue();
      }
      this._setActive(this._afplayProcs.size);
    };

    proc.on('error', (err) => {
      this._log(`afplay process error: ${(err && err.message) || String(err)}`);
      onFinished();
    });
    proc.on('exit', onFinished);
  }

  _drainAfplayQueue() {
    while (this._afplayQueue.length > 0 && this._afplayProcs.size === 0) {
      const next = this._afplayQueue.shift();
      if (next && this._existsSync(next)) {
        this._spawnAfplay(next);
        return;
      }
    }
  }

  /**
   * Plays a resolved absolute file path. `replace` (default) cuts off whatever
   * is currently playing - correct for short UI blips; pass `append-play` for
   * voice lines that should queue instead of clipping each other.
   * @param {string} filePath
   * @param {{mode?: 'replace'|'append-play'}} [opts]
   */
  play(filePath, { mode = 'replace' } = {}) {
    if (!this.enabled || !this.available || !this._existsSync(filePath)) return;
    if (this.platform === 'darwin') {
      if (mode === 'append-play') {
        this._afplayQueue.push(filePath);
        if (this._afplayProcs.size === 0) this._drainAfplayQueue();
      } else {
        this._afplayQueue.length = 0;
        this._killAfplayProcs();
        this._spawnAfplay(filePath);
      }
      return;
    }
    this._send({ command: ['loadfile', filePath, mode] });
  }

  setEnabled(enabled) {
    this.enabled = !!enabled;
  }

  /** Snapshot for the diagnostics tile: is audio live, and if not, why not. */
  getStatus() {
    return { available: this.available, reason: this.reason };
  }

  setVolume(vol) {
    this.volume = clampVolume(vol);
    if (this.platform === 'darwin') return;
    this._send({ command: ['set_property', 'volume', this.volume] });
  }

  stop() {
    if (this.platform === 'darwin') {
      this._afplayQueue.length = 0;
      this._killAfplayProcs();
      this.available = false;
      if (this.busy) this._setActive(0);
      return;
    }
    if (this.sock) {
      try {
        this.sock.destroy();
      } catch {
        /* already dead */
      }
    }
    if (this.proc) {
      try {
        this.proc.kill();
      } catch {
        /* already dead */
      }
    }
    this.proc = null;
    this.sock = null;
    this.available = false;
    this._evtBuf = '';
    // Release a duck that was holding for a clip we're about to kill.
    if (this.busy) this._setActive(0);
  }
}

module.exports = { SoundManager, afplayVolume, resolveAfplay };
