// ============================================================================
// LunaCore - offline TTS wrapper (Windows SAPI / macOS `say`, §11.2)
// ----------------------------------------------------------------------------
// Synthesizes arbitrary text to a WAV file (or speaks directly on macOS)
// fully offline - ZERO EXTRA TOKENS:
//   - Windows: helpers/tts/sapi-speak.ps1 (System.Speech) via powershell.exe.
//   - macOS (darwin): native `say` with `-f <textFile>` (plus optional `-v`
//     voice and `-r` rate from settings), writing WAVE PCM (`--file-format=WAVE
//     --data-format=LEI16@22050`) or speaking directly via a tracked child.
//
// `text` never touches a command line: it is written to a temp .txt file that
// SAPI or `say -f` reads, and spawn() is called with an argv array (no shell),
// so quotes, backticks, `$vars`, or leading hyphens in assistant output cannot
// be interpreted as flags or shell syntax.
//
// Every active child process is tracked so `stopAllTts()` (called on app
// `before-quit`) kills any in-flight `say` or synthesis process cleanly and
// never leaks after app exit.
// ============================================================================

'use strict';

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const IS_WINDOWS = process.platform === 'win32';
const SCRIPT_PATH = path.join(__dirname, '..', 'helpers', 'tts', 'sapi-speak.ps1');

// Generous but bounded - a stuck/missing voice must not hang the narration channel forever.
const SYNTH_TIMEOUT_MS = 20000;
const DARWIN_RATE_MIN = 80;
const DARWIN_RATE_MAX = 500;
const VOICE_NAME_RE = /^[A-Za-z0-9 _().-]{1,64}$/;

let seq = 0;

/** Active tracked child entries so stopAllTts() can terminate speech on demand/quit. */
const activeEntries = new Set();

function defaultLog(msg) {
  console.warn(`[tts] ${msg}`);
}

/** Validates an optional macOS `say` voice name; returns trimmed string or null. */
function cleanVoiceName(voice) {
  if (typeof voice !== 'string') return null;
  const trimmed = voice.trim();
  return VOICE_NAME_RE.test(trimmed) ? trimmed : null;
}

/** Validates and clamps an optional macOS `say` speech rate (words per minute). */
function cleanSpeechRate(rate) {
  if (rate === undefined || rate === null || rate === '') return null;
  const n = Number(rate);
  if (!Number.isFinite(n)) return null;
  return Math.max(DARWIN_RATE_MIN, Math.min(DARWIN_RATE_MAX, Math.round(n)));
}

/** Builds the argv array for macOS `say` (either to a WAV file or speaking directly). */
function buildDarwinSayArgs(textFile, { voice, rate, wavFile } = {}) {
  const args = [];
  const safeVoice = cleanVoiceName(voice);
  if (safeVoice) args.push('-v', safeVoice);
  const safeRate = cleanSpeechRate(rate);
  if (safeRate !== null) args.push('-r', String(safeRate));
  if (wavFile) {
    args.push('-o', wavFile, '--file-format=WAVE', '--data-format=LEI16@22050');
  }
  args.push('-f', textFile);
  return args;
}

/** Absolute path for a fresh temp file scoped to this process + call. */
function tempFile(ext, tmpDir = os.tmpdir()) {
  seq += 1;
  return path.join(tmpDir, `lunacore-tts-${process.pid}-${Date.now()}-${seq}.${ext}`);
}

function safeKill(proc) {
  if (!proc || typeof proc.kill !== 'function') return;
  try {
    proc.kill('SIGTERM');
  } catch {
    /* already dead */
  }
}

/**
 * Kills every active tracked TTS child process (e.g. macOS `say` or Windows
 * synthesis) and cancels their timeouts. Safe to call repeatedly on app quit.
 * @returns {number} number of tracked processes stopped
 */
function stopAllTts() {
  let count = 0;
  for (const entry of [...activeEntries]) {
    count += 1;
    entry.cancel();
  }
  return count;
}

/** Number of currently active tracked TTS processes (for diagnostics/tests). */
function activeTtsCount() {
  return activeEntries.size;
}

/**
 * Synthesizes `text` to a WAV file (Windows SAPI or macOS `say`).
 * The WAV file is left on disk for the caller to play (SoundManager plays it).
 *
 * @param {string} text
 * @param {{ voice?: string, rate?: number }} [opts]
 * @param {{
 *   platform?: string,
 *   spawn?: Function,
 *   fs?: { writeFileSync: Function, unlinkSync: Function, existsSync: Function },
 *   tmpdir?: () => string,
 *   timeoutMs?: number,
 *   log?: (msg: string) => void,
 * }} [deps]
 * @returns {Promise<string|null>} absolute path to the WAV file, or null on failure
 */
function synthesizeToWav(text, opts = {}, deps = {}) {
  const clean = typeof text === 'string' ? text.trim() : '';
  const platform = deps.platform || process.platform;
  if ((platform !== 'win32' && platform !== 'darwin') || !clean) {
    return Promise.resolve(null);
  }

  const spawnImpl = deps.spawn || spawn;
  const fsImpl = deps.fs || fs;
  const tmpDir = typeof deps.tmpdir === 'function' ? deps.tmpdir() : os.tmpdir();
  const timeoutMs = Number.isFinite(deps.timeoutMs) && deps.timeoutMs > 0 ? deps.timeoutMs : SYNTH_TIMEOUT_MS;
  const log = deps.log || defaultLog;

  const textFile = tempFile('txt', tmpDir);
  const wavFile = tempFile('wav', tmpDir);

  try {
    fsImpl.writeFileSync(textFile, clean, 'utf8');
  } catch (err) {
    log(`failed to write temp text file: ${(err && err.message) || String(err)}`);
    return Promise.resolve(null);
  }

  const cmd = platform === 'darwin' ? 'say' : 'powershell.exe';
  const args =
    platform === 'darwin'
      ? buildDarwinSayArgs(textFile, { voice: opts.voice, rate: opts.rate, wavFile })
      : [
          '-NoProfile',
          '-NonInteractive',
          '-ExecutionPolicy',
          'Bypass',
          '-File',
          SCRIPT_PATH,
          '-TextFile',
          textFile,
          '-WavFile',
          wavFile,
        ];
  const spawnOpts = platform === 'darwin' ? { stdio: 'ignore' } : { stdio: 'ignore', windowsHide: true };

  return new Promise((resolve) => {
    let settled = false;
    let proc = null;
    let timer = null;

    const entry = {
      cancel() {
        safeKill(proc);
        finish(null);
      },
    };

    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      timer = null;
      activeEntries.delete(entry);
      try {
        fsImpl.unlinkSync(textFile);
      } catch {
        /* best effort - temp dir gets swept eventually either way */
      }
      resolve(result);
    };

    try {
      proc = spawnImpl(cmd, args, spawnOpts);
    } catch (err) {
      log(`${cmd} spawn failed: ${(err && err.message) || String(err)}`);
      finish(null);
      return;
    }

    activeEntries.add(entry);

    timer = setTimeout(() => {
      log(`${cmd} timed out after ${timeoutMs} ms`);
      safeKill(proc);
      finish(null);
    }, timeoutMs);
    if (timer.unref) timer.unref();

    proc.on('error', (err) => {
      log(`${cmd} process error: ${(err && err.message) || String(err)}`);
      finish(null);
    });
    proc.on('exit', (code) => {
      if (code !== 0) {
        log(`${cmd} exited with code ${code}`);
        finish(null);
        return;
      }
      finish(fsImpl.existsSync(wavFile) ? wavFile : null);
    });
  });
}

/**
 * Speaks `text` directly via macOS `say` with a tracked child process and an
 * immediate `stop()` handle (and global cleanup via `stopAllTts()`).
 * On non-darwin platforms resolves `{ ok: false, reason: 'unsupported' }`.
 *
 * @param {string} text
 * @param {{ voice?: string, rate?: number }} [opts]
 * @param {{
 *   platform?: string,
 *   spawn?: Function,
 *   fs?: { writeFileSync: Function, unlinkSync: Function },
 *   tmpdir?: () => string,
 *   log?: (msg: string) => void,
 * }} [deps]
 * @returns {{ stop: () => void, done: Promise<{ ok: boolean, reason?: string }> }}
 */
function speakDirect(text, opts = {}, deps = {}) {
  const clean = typeof text === 'string' ? text.trim() : '';
  const platform = deps.platform || process.platform;
  if (platform !== 'darwin') {
    return { stop: () => {}, done: Promise.resolve({ ok: false, reason: 'unsupported' }) };
  }
  if (!clean) {
    return { stop: () => {}, done: Promise.resolve({ ok: false, reason: 'empty' }) };
  }

  const spawnImpl = deps.spawn || spawn;
  const fsImpl = deps.fs || fs;
  const tmpDir = typeof deps.tmpdir === 'function' ? deps.tmpdir() : os.tmpdir();
  const log = deps.log || defaultLog;
  const textFile = tempFile('txt', tmpDir);

  try {
    fsImpl.writeFileSync(textFile, clean, 'utf8');
  } catch (err) {
    log(`failed to write temp text file: ${(err && err.message) || String(err)}`);
    return { stop: () => {}, done: Promise.resolve({ ok: false, reason: 'write-failed' }) };
  }

  let stopFn = () => {};
  const done = new Promise((resolve) => {
    let settled = false;
    let proc = null;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      activeEntries.delete(entry);
      try {
        fsImpl.unlinkSync(textFile);
      } catch {
        /* best effort */
      }
      resolve(result);
    };

    const entry = {
      cancel() {
        safeKill(proc);
        finish({ ok: false, reason: 'stopped' });
      },
    };
    stopFn = () => entry.cancel();

    const args = buildDarwinSayArgs(textFile, { voice: opts.voice, rate: opts.rate });
    try {
      proc = spawnImpl('say', args, { stdio: 'ignore' });
    } catch (err) {
      log(`say spawn failed: ${(err && err.message) || String(err)}`);
      finish({ ok: false, reason: 'spawn-failed' });
      return;
    }

    activeEntries.add(entry);

    proc.on('error', (err) => {
      log(`say process error: ${(err && err.message) || String(err)}`);
      finish({ ok: false, reason: 'spawn-failed' });
    });
    proc.on('exit', (code) => {
      if (code === 0) finish({ ok: true });
      else {
        log(`say exited with code ${code}`);
        finish({ ok: false, reason: `exit-${code}` });
      }
    });
  });

  return { stop: () => stopFn(), done };
}

module.exports = {
  synthesizeToWav,
  speakDirect,
  stopAllTts,
  activeTtsCount,
  buildDarwinSayArgs,
  cleanVoiceName,
  cleanSpeechRate,
  IS_WINDOWS,
};
