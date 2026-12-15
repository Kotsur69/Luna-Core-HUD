'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  createVoiceDuck,
  parseDarwinOutputVolume,
  DARWIN_GET_VOLUME_SCRIPT,
} = require('../src/voiceduck');

/** Spy-backed deps with knobs for the two live checks. */
function makeDuck({ enabled = true, playing = true } = {}) {
  const calls = { pause: 0, resume: 0 };
  const duck = createVoiceDuck({
    isEnabled: () => enabled,
    isMediaPlaying: () => playing,
    pauseMedia: () => {
      calls.pause += 1;
    },
    resumeMedia: () => {
      calls.resume += 1;
    },
  });
  return { duck, calls, set: (k, v) => (k === 'enabled' ? (enabled = v) : (playing = v)) };
}

test('pauses media when enabled and something is playing', async () => {
  const { duck, calls } = makeDuck({ enabled: true, playing: true });
  await duck.onVoiceActive(true);
  assert.equal(calls.pause, 1);
  assert.equal(duck.pausedByUs, true);
});

test('resumes the media it paused when narration ends', async () => {
  const { duck, calls } = makeDuck();
  await duck.onVoiceActive(true);
  await duck.onVoiceActive(false);
  assert.equal(calls.resume, 1);
  assert.equal(duck.pausedByUs, false);
});

test('does nothing when the toggle is off', async () => {
  const { duck, calls } = makeDuck({ enabled: false, playing: true });
  await duck.onVoiceActive(true);
  await duck.onVoiceActive(false);
  assert.equal(calls.pause, 0);
  assert.equal(calls.resume, 0);
});

test('does not pause when no media is playing', async () => {
  const { duck, calls } = makeDuck({ enabled: true, playing: false });
  await duck.onVoiceActive(true);
  assert.equal(calls.pause, 0);
  assert.equal(duck.pausedByUs, false);
});

test('never resumes media it did not pause', async () => {
  const { duck, calls } = makeDuck({ enabled: true, playing: false });
  await duck.onVoiceActive(false);
  assert.equal(calls.resume, 0);
});

test('a repeated active signal does not pause twice', async () => {
  const { duck, calls } = makeDuck();
  await duck.onVoiceActive(true);
  await duck.onVoiceActive(true);
  assert.equal(calls.pause, 1);
});

test('still resumes if the toggle is switched off mid-narration', async () => {
  const { duck, calls, set } = makeDuck({ enabled: true, playing: true });
  await duck.onVoiceActive(true);
  set('enabled', false);
  await duck.onVoiceActive(false);
  assert.equal(calls.resume, 1);
  assert.equal(duck.pausedByUs, false);
});

test('a trailing idle signal after resume is a no-op', async () => {
  const { duck, calls } = makeDuck();
  await duck.onVoiceActive(true);
  await duck.onVoiceActive(false);
  await duck.onVoiceActive(false);
  assert.equal(calls.resume, 1);
});

// ---- macOS (darwin) osascript volume ducking -------------------------------

test('parseDarwinOutputVolume parses 0..100 numbers and rejects invalid output', () => {
  assert.equal(parseDarwinOutputVolume('64\n'), 64);
  assert.equal(parseDarwinOutputVolume('0'), 0);
  assert.equal(parseDarwinOutputVolume('100'), 100);
  assert.equal(parseDarwinOutputVolume('42.6'), 43);
  assert.equal(parseDarwinOutputVolume('missing value'), null);
  assert.equal(parseDarwinOutputVolume('120'), null);
  assert.equal(parseDarwinOutputVolume(''), null);
});

test('darwin ducks system volume via osascript and restores exact prior volume', async () => {
  let enabled = true;
  const calls = [];
  const logs = [];
  const duck = createVoiceDuck({
    platform: 'darwin',
    isEnabled: () => enabled,
    duckFactor: 0.25,
    log: (m) => logs.push(m),
    execFile: (cmd, args, _opts, cb) => {
      calls.push({ cmd, args });
      if (args[1] === DARWIN_GET_VOLUME_SCRIPT) {
        cb(null, '80\n', '');
        return;
      }
      cb(null, '', '');
    },
  });

  await duck.onVoiceActive(true);
  assert.equal(duck.pausedByUs, true);
  assert.equal(duck.priorVolume, 80);
  assert.deepEqual(calls, [
    { cmd: 'osascript', args: ['-e', DARWIN_GET_VOLUME_SCRIPT] },
    { cmd: 'osascript', args: ['-e', 'set volume output volume 20'] },
  ]);

  // Even if the user turns ducking off mid-narration, release restores prior volume.
  enabled = false;
  await duck.onVoiceActive(false);
  assert.equal(duck.pausedByUs, false);
  assert.equal(duck.priorVolume, null);
  assert.deepEqual(calls[2], { cmd: 'osascript', args: ['-e', 'set volume output volume 80'] });
  assert.deepEqual(logs, []);
});

test('darwin restoreSync restores prior volume synchronously on app quit', async () => {
  const syncCalls = [];
  const duck = createVoiceDuck({
    platform: 'darwin',
    isEnabled: () => true,
    execFile: (_cmd, args, _opts, cb) => {
      cb(null, args[1] === DARWIN_GET_VOLUME_SCRIPT ? '60\n' : '', '');
    },
    execFileSync: (cmd, args) => {
      syncCalls.push({ cmd, args });
    },
  });

  await duck.onVoiceActive(true);
  assert.equal(duck.pausedByUs, true);
  duck.restoreSync();
  assert.equal(duck.pausedByUs, false);
  assert.equal(duck.priorVolume, null);
  assert.deepEqual(syncCalls, [{ cmd: 'osascript', args: ['-e', 'set volume output volume 60'] }]);

  // Idempotent on repeat quit calls.
  duck.restoreSync();
  assert.equal(syncCalls.length, 1);
});

test('darwin logs and does not leave stale state when osascript fails', async () => {
  const logs = [];
  const duck = createVoiceDuck({
    platform: 'darwin',
    isEnabled: () => true,
    log: (m) => logs.push(m),
    execFile: (_cmd, args, _opts, cb) => {
      if (args[1] === DARWIN_GET_VOLUME_SCRIPT) cb(null, '50\n', '');
      else cb(new Error('not authorized'), '', 'execution error');
    },
  });

  await duck.onVoiceActive(true);
  assert.equal(duck.pausedByUs, false);
  assert.equal(duck.priorVolume, null);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /set volume/);
});

test('darwin aborts ducking when narration stops while volume query is in flight', async () => {
  const calls = [];
  let finishGet = null;
  const duck = createVoiceDuck({
    platform: 'darwin',
    isEnabled: () => true,
    execFile: (cmd, args, _opts, cb) => {
      calls.push({ cmd, args });
      if (args[1] === DARWIN_GET_VOLUME_SCRIPT) {
        finishGet = () => cb(null, '75\n', '');
        return;
      }
      cb(null, '', '');
    },
  });

  const startPromise = duck.onVoiceActive(true);
  await duck.onVoiceActive(false);
  finishGet();
  await startPromise;

  assert.equal(duck.pausedByUs, false);
  assert.equal(duck.priorVolume, null);
  assert.equal(calls.length, 1);
});
