// Tests for the functions behind the Media Deck (system volume + media
// playback controller). Zero DOM/process spawning - parseNowPlaying/
// parseVolume/parseVolumeError/truncateLabel are pure, and the volume calls
// (getVolume/setVolume/toggleMute) run against a stubbed runner via their
// deps seam. sampleMedia/sendTransportCommand/MediaSampler spawn a real
// powershell.exe against real GSMTC state and are left to the plan's manual
// verification checklist, same testing boundary gpu.js documents for
// sampleGpu/GpuSampler in its own footer comment.

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');

const {
  sampleMedia,
  sendTransportCommand,
  parseNowPlaying,
  parseDarwinRunningPlayers,
  parseDarwinNowPlaying,
  parseDarwinVolume,
  parseVolume,
  parseVolumeError,
  getVolume,
  setVolume,
  toggleMute,
} = require('../src/media.js');
const { truncateLabel, mediaInfoView } = require('../src/renderer/modules/media.js');

// ---- parseNowPlaying ------------------------------------------------------------

test('parseNowPlaying parses a full now-playing payload', () => {
  const out = JSON.stringify({ title: 'Song', artist: 'Artist', appId: 'Spotify.exe', isPlaying: true });
  assert.deepEqual(parseNowPlaying(out), { title: 'Song', artist: 'Artist', appId: 'Spotify.exe', isPlaying: true });
});

test('parseNowPlaying treats empty/whitespace stdout as null (no session)', () => {
  assert.equal(parseNowPlaying(''), null);
  assert.equal(parseNowPlaying('   '), null);
  assert.equal(parseNowPlaying(undefined), null);
});

test('parseNowPlaying treats malformed JSON as null', () => {
  assert.equal(parseNowPlaying('not json'), null);
});

test('parseNowPlaying defaults missing/wrong-typed fields to empty/false', () => {
  const out = JSON.stringify({ title: 42 });
  assert.deepEqual(parseNowPlaying(out), { title: '', artist: '', appId: '', isPlaying: false });
});

// ---- parseVolume -----------------------------------------------------------------

test('parseVolume parses a full volume payload', () => {
  assert.deepEqual(parseVolume(JSON.stringify({ level: 42, muted: false })), { level: 42, muted: false });
});

test('parseVolume treats empty stdout as null', () => {
  assert.equal(parseVolume(''), null);
  assert.equal(parseVolume(undefined), null);
});

test('parseVolume treats malformed JSON as null', () => {
  assert.equal(parseVolume('not json'), null);
});

test('parseVolume treats a missing/non-numeric level as null', () => {
  assert.equal(parseVolume(JSON.stringify({ muted: true })), null);
  assert.equal(parseVolume(JSON.stringify({ level: 'loud' })), null);
});

test('parseVolume clamps level into 0-100 and rounds it', () => {
  assert.deepEqual(parseVolume(JSON.stringify({ level: 142, muted: false })), { level: 100, muted: false });
  assert.deepEqual(parseVolume(JSON.stringify({ level: -5, muted: false })), { level: 0, muted: false });
  assert.deepEqual(parseVolume(JSON.stringify({ level: 41.6, muted: false })), { level: 42, muted: false });
});

test('parseVolume tolerates a BOM, CRLF and stray lines around the payload', () => {
  const out = '﻿WARNING: something noisy\r\n{"level":30,"muted":true}\r\n\r\n';
  assert.deepEqual(parseVolume(out), { level: 30, muted: true });
});

test('parseVolume returns null for the script error payload', () => {
  assert.equal(parseVolume(JSON.stringify({ error: 'Element not found.' })), null);
});

// ---- parseVolumeError ------------------------------------------------------------

test('parseVolumeError extracts the script-reported message', () => {
  assert.equal(parseVolumeError('{"error":"  Element not found.  "}\r\n'), 'Element not found.');
});

test('parseVolumeError returns null for state, empty or malformed output', () => {
  assert.equal(parseVolumeError(JSON.stringify({ level: 10, muted: false })), null);
  assert.equal(parseVolumeError(''), null);
  assert.equal(parseVolumeError('not json'), null);
  assert.equal(parseVolumeError(JSON.stringify({ error: '' })), null);
});

// ---- toggleMute / getVolume with a stubbed runner -------------------------------

function stubDeps(result) {
  const calls = [];
  const logs = [];
  const runner = async (action, level) => {
    calls.push([action, level]);
    if (result instanceof Error) throw result;
    return result;
  };
  return { deps: { runner, isWindows: true, log: (m) => logs.push(m) }, calls, logs };
}

test('toggleMute returns the parsed state and logs nothing on success', async () => {
  const { deps, calls, logs } = stubDeps({ stdout: '{"level":30,"muted":false}\r\n', error: null });
  assert.deepEqual(await toggleMute(deps), { level: 30, muted: false });
  assert.deepEqual(calls, [['mute', undefined]]);
  assert.deepEqual(logs, []);
});

test('toggleMute resolves null and logs the timeout reason (the laptop bug)', async () => {
  const { deps, logs } = stubDeps({ stdout: '', error: 'timed out after 30000 ms' });
  assert.equal(await toggleMute(deps), null);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /volume 'mute' failed: timed out after 30000 ms/);
});

test('toggleMute prefers the script-reported error over the exit code', async () => {
  const { deps, logs } = stubDeps({ stdout: '{"error":"Element not found."}', error: 'exit 1: ' });
  assert.equal(await toggleMute(deps), null);
  assert.match(logs[0], /Element not found\./);
});

test('toggleMute logs unparseable output instead of failing silently', async () => {
  const { deps, logs } = stubDeps({ stdout: 'garbage', error: null });
  assert.equal(await toggleMute(deps), null);
  assert.match(logs[0], /unparseable output: "garbage"/);
});

test('toggleMute survives a runner that throws', async () => {
  const { deps, logs } = stubDeps(new Error('spawn powershell.exe ENOENT'));
  assert.equal(await toggleMute(deps), null);
  assert.match(logs[0], /ENOENT/);
});

test('toggleMute shares one in-flight run between overlapping callers', async () => {
  let release;
  const gate = new Promise((r) => {
    release = r;
  });
  let runs = 0;
  const deps = {
    isWindows: true,
    log: () => {},
    runner: async () => {
      runs += 1;
      await gate;
      return { stdout: '{"level":5,"muted":true}', error: null };
    },
  };
  const first = toggleMute(deps);
  const second = toggleMute(deps);
  release();
  assert.deepEqual(await first, { level: 5, muted: true });
  assert.deepEqual(await second, { level: 5, muted: true });
  assert.equal(runs, 1);
  // Once settled, the next toggle runs again.
  await toggleMute(deps);
  assert.equal(runs, 2);
});

test('toggleMute resolves null without running anything off Windows', async () => {
  const { deps, calls } = stubDeps({ stdout: '{"level":1,"muted":false}', error: null });
  assert.equal(await toggleMute({ ...deps, isWindows: false }), null);
  assert.deepEqual(calls, []);
});

test('getVolume and setVolume pass action and clamped level to the runner', async () => {
  const { deps, calls } = stubDeps({ stdout: '{"level":100,"muted":false}', error: null });
  assert.deepEqual(await getVolume(deps), { level: 100, muted: false });
  assert.deepEqual(await setVolume(250, deps), { level: 100, muted: false });
  assert.deepEqual(calls, [
    ['get', undefined],
    ['set', 100],
  ]);
});

// ---- truncateLabel (renderer widget) ---------------------------------------------

test('truncateLabel leaves a short label untouched', () => {
  assert.equal(truncateLabel('Song', 40), 'Song');
});

test('truncateLabel truncates a long label with an ellipsis', () => {
  assert.equal(truncateLabel('abcdefghij', 4), 'abc…');
});

test('truncateLabel on a non-string input treats it as empty', () => {
  assert.equal(truncateLabel(undefined, 10), '');
  assert.equal(truncateLabel(null, 10), '');
});

// ---- macOS (darwin) AppleScript media & volume -----------------------------

test('parseDarwinRunningPlayers filters to Spotify and Music allowlist', () => {
  assert.deepEqual(parseDarwinRunningPlayers('Spotify, Finder, Music\n'), ['Spotify', 'Music']);
  assert.deepEqual(parseDarwinRunningPlayers('Music'), ['Music']);
  assert.deepEqual(parseDarwinRunningPlayers(''), []);
  assert.deepEqual(parseDarwinRunningPlayers('Safari, Terminal'), []);
});

test('parseDarwinNowPlaying parses playing/paused tracks and rejects stopped/empty', () => {
  assert.deepEqual(parseDarwinNowPlaying('playing\nNightcall\nKavinsky\n', 'Spotify'), {
    title: 'Nightcall',
    artist: 'Kavinsky',
    appId: 'Spotify',
    isPlaying: true,
  });
  assert.deepEqual(parseDarwinNowPlaying('paused\nTrack\nArtist', 'Music'), {
    title: 'Track',
    artist: 'Artist',
    appId: 'Music',
    isPlaying: false,
  });
  assert.equal(parseDarwinNowPlaying('stopped\nTrack\nArtist', 'Music'), null);
  assert.equal(parseDarwinNowPlaying('playing\n\n', 'Music'), null);
  assert.equal(parseDarwinNowPlaying('', 'Music'), null);
});

test('parseDarwinVolume parses osascript get volume settings output', () => {
  assert.deepEqual(
    parseDarwinVolume('output volume:55, input volume:50, alert volume:100, output muted:false\n'),
    { level: 55, muted: false }
  );
  assert.deepEqual(
    parseDarwinVolume('output volume:0, input volume:50, alert volume:100, output muted:true'),
    { level: 0, muted: true }
  );
  assert.equal(parseDarwinVolume('output volume:missing value, output muted:missing value'), null);
  assert.equal(parseDarwinVolume(''), null);
});

test('sampleMedia on darwin returns null truthfully when no supported player is running', async () => {
  const calls = [];
  const res = await sampleMedia({
    platform: 'darwin',
    execFile: (cmd, args, _opts, cb) => {
      calls.push({ cmd, args });
      cb(null, '', '');
    },
  });
  assert.equal(res, null);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cmd, 'osascript');
});

test('sampleMedia on darwin prefers the actively playing player across Spotify and Music', async () => {
  const res = await sampleMedia({
    platform: 'darwin',
    execFile: (_cmd, args, _opts, cb) => {
      const script = args[1] || '';
      if (script.includes('System Events')) return cb(null, 'Spotify, Music\n', '');
      if (script.includes('"Spotify"')) return cb(null, 'paused\nOld Song\nBand A\n', '');
      if (script.includes('"Music"')) return cb(null, 'playing\nLive Track\nBand B\n', '');
      cb(null, '', '');
    },
  });
  assert.deepEqual(res, { title: 'Live Track', artist: 'Band B', appId: 'Music', isPlaying: true });
});

test('sampleMedia on darwin handles AppleScript -1728 (no track) gracefully without faking data', async () => {
  const logs = [];
  const res = await sampleMedia({
    platform: 'darwin',
    log: (m) => logs.push(m),
    execFile: (_cmd, args, _opts, cb) => {
      const script = args[1] || '';
      if (script.includes('System Events')) return cb(null, 'Music\n', '');
      const err = new Error('execution error: Music got an error: Can’t get current track. (-1728)');
      err.code = 1;
      cb(err, '', 'Can’t get current track. (-1728)');
    },
  });
  assert.equal(res, null);
  assert.deepEqual(logs, []);
});

test('sendTransportCommand on darwin targets running player and returns false when none running', async () => {
  const noPlayer = await sendTransportCommand('toggle', {
    platform: 'darwin',
    execFile: (_cmd, _args, _opts, cb) => cb(null, '', ''),
  });
  assert.equal(noPlayer, false);

  const scripts = [];
  const ok = await sendTransportCommand('next', {
    platform: 'darwin',
    execFile: (_cmd, args, _opts, cb) => {
      const script = args[1] || '';
      scripts.push(script);
      if (script.includes('System Events')) return cb(null, 'Spotify\n', '');
      cb(null, '', '');
    },
  });
  assert.equal(ok, true);
  assert.equal(scripts[1], 'tell application "Spotify" to next track');

  // Unknown actions are rejected before spawning anything.
  assert.equal(
    await sendTransportCommand('explode', {
      platform: 'darwin',
      execFile: () => {
        throw new Error('should not spawn');
      },
    }),
    false
  );
});

test('getVolume, setVolume, and toggleMute on darwin invoke osascript with clamped levels', async () => {
  const calls = [];
  const execFile = (cmd, args, _opts, cb) => {
    calls.push({ cmd, args });
    cb(null, 'output volume:72, input volume:50, alert volume:100, output muted:false\n', '');
  };

  assert.deepEqual(await getVolume({ platform: 'darwin', execFile }), { level: 72, muted: false });
  assert.deepEqual(await setVolume(180, { platform: 'darwin', execFile }), { level: 72, muted: false });
  assert.deepEqual(await toggleMute({ platform: 'darwin', execFile }), { level: 72, muted: false });

  assert.equal(calls[0].cmd, 'osascript');
  assert.deepEqual(calls[0].args, ['-e', 'get volume settings']);
  assert.deepEqual(calls[1].args, ['-e', 'set volume output volume 100', '-e', 'get volume settings']);
  assert.equal(calls[2].args.includes('set volume output muted (not cur)'), true);
});

test('mediaInfoView renders macOS empty/unsupported notes and i18n keys exist in pl (no diacritics) and en', () => {
  const macEmpty = mediaInfoView(null, 'darwin');
  assert.equal(macEmpty.empty, true);
  assert.equal(macEmpty.emptyKey, 'media.empty.mac');
  assert.equal(macEmpty.transportDisabled, true);

  const macUnsupported = mediaInfoView({ unsupported: true, reason: 'macos' }, 'darwin');
  assert.equal(macUnsupported.empty, true);
  assert.equal(macUnsupported.emptyKey, 'media.macUnsupported');
  assert.equal(macUnsupported.skipDisabled, true);

  const winEmpty = mediaInfoView(null, 'win32');
  assert.equal(winEmpty.emptyKey, 'media.empty');

  const playing = mediaInfoView({ title: 'Song', artist: 'Artist', isPlaying: true }, 'darwin');
  assert.equal(playing.empty, false);
  assert.equal(playing.playIcon, '⏸');

  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'i18n.js'), 'utf8');
  const enIdx = src.indexOf('\n  en: {');
  assert.ok(enIdx > 0);
  for (const key of ['media.empty.mac', 'media.macUnsupported']) {
    const re = new RegExp(`'${key.replace(/\./g, '\\.')}':\\s*(['"])(.+?)\\1`);
    const plMatch = src.slice(0, enIdx).match(re);
    const enMatch = src.slice(enIdx).match(re);
    assert.ok(plMatch, `missing pl key ${key}`);
    assert.ok(enMatch, `missing en key ${key}`);
    assert.equal(/[ąćęłńóśźżĄĆĘŁŃÓŚŹŻ]/.test(plMatch[2]), false, `Polish key ${key} must not contain diacritics`);
  }
});

// ---- Windows: the sample comes from the poll worker --------------------------

test('sampleMedia asks the poll worker on win32', async () => {
  const query = async (name) => (name === 'media' ? '{"title":"T","artist":"A","appId":"x","isPlaying":true}' : '');
  assert.deepEqual(await sampleMedia({ platform: 'win32', query }), { title: 'T', artist: 'A', appId: 'x', isPlaying: true });
  assert.equal(await sampleMedia({ platform: 'win32', query: async () => '' }), null);
});

test('MediaSampler pushes the first sample after every start, and logs a failed read once', async () => {
  const { MediaSampler } = require('../src/media');
  const seen = [];
  const logs = [];
  let fail = false;
  const sampler = new MediaSampler(60000, (s) => seen.push(s), {
    platform: 'win32',
    query: async () => { if (fail) throw new Error('worker down'); return ''; },
    log: (m) => logs.push(m),
  });
  for (let i = 0; i < 2; i += 1) {
    sampler.start();
    await new Promise(setImmediate);
    await sampler.tick();
    sampler.stop();
  }
  assert.deepEqual(seen, [null, null]);
  fail = true;
  await sampler.tick();
  await sampler.tick();
  assert.equal(sampler.current(), null);
  assert.deepEqual(logs, ['now-playing read failed: worker down']);
});

test('unpackedPath points a helper inside app.asar at its unpacked copy', () => {
  const { unpackedPath } = require('../src/media');
  assert.equal(unpackedPath('C:\\L\\resources\\app.asar\\helpers\\x.ps1'), 'C:\\L\\resources\\app.asar.unpacked\\helpers\\x.ps1');
  assert.equal(unpackedPath('C:\\repo\\helpers\\x.ps1'), 'C:\\repo\\helpers\\x.ps1');
});
