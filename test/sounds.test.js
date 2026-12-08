// Tests for the sounds loader (sounds.json). pickSoundEntry is a pure function,
// no I/O - the rest of the tests check the SHIPPED config/sounds.json + the
// placeholders in helpers/sounds/ (following the "data test" pattern from rates.test.js).

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('fs');
const path = require('path');

const { loadSoundConfig, resolveSoundFile, pickSoundEntry } = require('../src/sounds');
const { SoundManager, afplayVolume, resolveAfplay } = require('../src/soundManager');

// ---- pickSoundEntry (pure) --------------------------------------------------

const CFG = {
  sfx: {
    navClick: { file: 'sfx/nav-click.wav', volume: 55 },
    disabledSfx: { file: 'sfx/nope.wav', volume: 50, enabled: false },
  },
  voice: {
    done: { file: 'voice/done.mp3', volume: 80 },
  },
};

test('pickSoundEntry returns file+volume for a simple entry', () => {
  assert.deepEqual(pickSoundEntry(CFG, 'sfx.navClick'), { file: 'sfx/nav-click.wav', volume: 55 });
  assert.deepEqual(pickSoundEntry(CFG, 'voice.done'), { file: 'voice/done.mp3', volume: 80 });
});

test('pickSoundEntry has no variant handling: an entry without `file` is null', () => {
  // Keystroke sound lives in keysynth.js now; the old `variants` shape is gone.
  const cfg = { sfx: { k: { volume: 35, variants: [{ id: 'a', file: 'sfx/a.wav' }] } }, voice: {} };
  assert.equal(pickSoundEntry(cfg, 'sfx.k'), null);
});

test('pickSoundEntry returns null for enabled:false', () => {
  assert.equal(pickSoundEntry(CFG, 'sfx.disabledSfx'), null);
});

test('pickSoundEntry returns null for an unknown key/group', () => {
  assert.equal(pickSoundEntry(CFG, 'sfx.doesNotExist'), null);
  assert.equal(pickSoundEntry(CFG, 'notAGroup.x'), null);
  assert.equal(pickSoundEntry(null, 'sfx.navClick'), null);
});

test('pickSoundEntry defaults volume to 70 when missing from the config', () => {
  const cfg = { sfx: { x: { file: 'sfx/x.wav' } }, voice: {} };
  assert.equal(pickSoundEntry(cfg, 'sfx.x').volume, 70);
});

// ---- coverage of the SHIPPED config/sounds.json + helpers/sounds/ -------------
// The tests below check the config and the placeholders on disk, not the logic
// itself - they guard that resolveSoundFile() really finds the files that
// config/sounds.json promises (see rates.test.js for the same convention).

test('config/sounds.json has no mpv keystroke entry (keysynth.js owns typing sound)', () => {
  const { sfx } = loadSoundConfig();
  assert.equal(sfx.keystroke, undefined);
});

test('no keystroke-*.wav left in helpers/sounds/sfx', () => {
  const dir = path.join(__dirname, '..', 'helpers', 'sounds', 'sfx');
  assert.deepEqual(fs.readdirSync(dir).filter((f) => f.startsWith('keystroke-')), []);
});

test('resolveSoundFile finds every sfx key', () => {
  for (const key of ['sfx.navClick', 'sfx.modeToggle', 'sfx.terminalNew', 'sfx.terminalClose', 'sfx.moonFlare']) {
    const r = resolveSoundFile(key);
    assert.ok(r, `${key} should resolve`);
    assert.ok(r.path.endsWith('.wav'));
  }
});

test('resolveSoundFile finds every one of the 5 voice lines', () => {
  for (const key of ['voice.welcome', 'voice.needYou', 'voice.done', 'voice.usage50', 'voice.usage80']) {
    const r = resolveSoundFile(key);
    assert.ok(r, `${key} should resolve`);
    assert.ok(r.path.endsWith('.mp3'));
  }
});

test('resolveSoundFile returns null for a missing file', () => {
  assert.equal(resolveSoundFile('sfx.thisKeyDoesNotExistAnywhere'), null);
});

// ---- SoundManager on macOS (afplay) ----------------------------------------

test('afplayVolume clamps 0..100 to 0..1 linear gain strings', () => {
  assert.equal(afplayVolume(0), '0');
  assert.equal(afplayVolume(50), '0.5');
  assert.equal(afplayVolume(70), '0.7');
  assert.equal(afplayVolume(100), '1');
  assert.equal(afplayVolume(150), '1');
  assert.equal(afplayVolume(-10), '0');
  assert.equal(afplayVolume('bad'), '0.7');
});

test('resolveAfplay finds /usr/bin/afplay, falls back to which, and throws if absent', () => {
  assert.equal(
    resolveAfplay({ existsSync: (p) => p === '/usr/bin/afplay', execFileSync: () => '' }),
    '/usr/bin/afplay'
  );
  assert.equal(
    resolveAfplay({
      existsSync: (p) => p === '/opt/bin/afplay',
      execFileSync: () => '/opt/bin/afplay\n',
    }),
    '/opt/bin/afplay'
  );
  assert.throws(
    () =>
      resolveAfplay({
        existsSync: () => false,
        execFileSync: () => {
          throw new Error('not found');
        },
      }),
    /afplay not found/
  );
});

test('SoundManager on darwin plays via afplay, replaces prior clip, and kills children on stop()', () => {
  const spawned = [];
  const killed = [];
  const busyEdges = [];
  const mgr = new SoundManager({
    platform: 'darwin',
    volume: 60,
    existsSync: () => true,
    onBusyChange: (busy) => busyEdges.push(busy),
    spawn: (cmd, args, opts) => {
      const proc = new EventEmitter();
      proc.pid = 5000 + spawned.length;
      proc.kill = (sig) => killed.push({ pid: proc.pid, sig });
      spawned.push({ cmd, args, opts, proc });
      return proc;
    },
  });

  mgr.start();
  assert.deepEqual(mgr.getStatus(), { available: true, reason: 'ok' });

  mgr.play('/tmp/a.wav');
  assert.equal(spawned.length, 1);
  assert.equal(spawned[0].cmd, '/usr/bin/afplay');
  assert.deepEqual(spawned[0].args, ['-v', '0.6', '/tmp/a.wav']);
  assert.deepEqual(busyEdges, [true]);

  // Replace mode kills the first afplay process before spawning the second.
  mgr.play('/tmp/b.wav', { mode: 'replace' });
  assert.deepEqual(killed, [{ pid: 5000, sig: 'SIGTERM' }]);
  assert.equal(spawned.length, 2);
  assert.deepEqual(spawned[1].args, ['-v', '0.6', '/tmp/b.wav']);

  // stop() kills active afplay and releases busy edge for voice ducking.
  mgr.stop();
  assert.deepEqual(killed[1], { pid: 5001, sig: 'SIGTERM' });
  assert.equal(mgr.available, false);
  assert.deepEqual(busyEdges, [true, false]);
});

test('SoundManager on darwin append-play queues clips sequentially and clears queue on stop()', () => {
  const spawned = [];
  const killed = [];
  const busyEdges = [];
  const mgr = new SoundManager({
    platform: 'darwin',
    volume: 80,
    existsSync: () => true,
    onBusyChange: (busy) => busyEdges.push(busy),
    spawn: (cmd, args) => {
      const proc = new EventEmitter();
      proc.pid = 6000 + spawned.length;
      proc.kill = (sig) => killed.push({ pid: proc.pid, sig });
      spawned.push({ cmd, args, proc });
      return proc;
    },
  });

  mgr.start();
  mgr.play('/tmp/one.wav', { mode: 'append-play' });
  mgr.play('/tmp/two.wav', { mode: 'append-play' });
  mgr.play('/tmp/three.wav', { mode: 'append-play' });
  assert.equal(spawned.length, 1);
  assert.deepEqual(spawned[0].args, ['-v', '0.8', '/tmp/one.wav']);

  // Finishing clip 1 drains clip 2 without dropping busy edge.
  spawned[0].proc.emit('exit', 0);
  assert.equal(spawned.length, 2);
  assert.deepEqual(spawned[1].args, ['-v', '0.8', '/tmp/two.wav']);
  assert.deepEqual(busyEdges, [true]);

  // stop() kills clip 2 and discards queued clip 3.
  mgr.stop();
  assert.deepEqual(killed, [{ pid: 6001, sig: 'SIGTERM' }]);
  spawned[1].proc.emit('exit', 0);
  assert.equal(spawned.length, 2);
  assert.deepEqual(busyEdges, [true, false]);
});

test('SoundManager on darwin reports not-found once when afplay is absent', () => {
  const logs = [];
  const mgr = new SoundManager({
    platform: 'darwin',
    existsSync: () => false,
    execFileSync: () => {
      throw new Error('no afplay');
    },
    log: (m) => logs.push(m),
  });
  mgr.start();
  assert.deepEqual(mgr.getStatus(), { available: false, reason: 'not-found' });
  assert.equal(logs.length, 1);
  assert.match(logs[0], /afplay not found/);
});
