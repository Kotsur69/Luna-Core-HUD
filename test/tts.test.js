// ============================================================================
// LunaCore - offline TTS tests (src/tts.js: macOS `say` + Windows SAPI + quit cleanup)
// ----------------------------------------------------------------------------
// All process spawning and file I/O are stubbed so tests never speak aloud or
// launch real `say` / `powershell.exe` processes.
// ============================================================================

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');

const {
  synthesizeToWav,
  speakDirect,
  stopAllTts,
  activeTtsCount,
  buildDarwinSayArgs,
  cleanVoiceName,
  cleanSpeechRate,
} = require('../src/tts');

function fakeFs() {
  const files = new Map();
  const unlinked = [];
  return {
    files,
    unlinked,
    fs: {
      writeFileSync: (p, data) => files.set(p, data),
      unlinkSync: (p) => {
        unlinked.push(p);
        files.delete(p);
      },
      existsSync: (p) => files.has(p),
    },
  };
}

test('cleanVoiceName and cleanSpeechRate validate and clamp settings safely', () => {
  assert.equal(cleanVoiceName('Samantha'), 'Samantha');
  assert.equal(cleanVoiceName('Zosia (Enhanced)'), 'Zosia (Enhanced)');
  assert.equal(cleanVoiceName('bad; rm -rf /'), null);
  assert.equal(cleanVoiceName(''), null);

  assert.equal(cleanSpeechRate(180), 180);
  assert.equal(cleanSpeechRate(20), 80);
  assert.equal(cleanSpeechRate(999), 500);
  assert.equal(cleanSpeechRate('not-a-number'), null);
  assert.equal(cleanSpeechRate(undefined), null);
});

test('buildDarwinSayArgs builds argv with voice, rate, WAV format, and -f textFile', () => {
  assert.deepEqual(
    buildDarwinSayArgs('/tmp/in.txt', { voice: 'Samantha', rate: 210, wavFile: '/tmp/out.wav' }),
    ['-v', 'Samantha', '-r', '210', '-o', '/tmp/out.wav', '--file-format=WAVE', '--data-format=LEI16@22050', '-f', '/tmp/in.txt']
  );
  assert.deepEqual(buildDarwinSayArgs('/tmp/in.txt', {}), ['-f', '/tmp/in.txt']);
});

test('synthesizeToWav on darwin writes temp text file, invokes say with argv, returns WAV path, cleans up txt', async () => {
  const store = fakeFs();
  const spawned = [];
  const promise = synthesizeToWav(
    'Hello `world` --danger $HOME',
    { voice: 'Zosia', rate: 190 },
    {
      platform: 'darwin',
      fs: store.fs,
      tmpdir: () => '/fake/tmp',
      spawn: (cmd, args, opts) => {
        const proc = new EventEmitter();
        proc.kill = () => {};
        spawned.push({ cmd, args, opts, proc });
        return proc;
      },
    }
  );

  assert.equal(spawned.length, 1);
  assert.equal(spawned[0].cmd, 'say');
  assert.equal(activeTtsCount(), 1);
  // Text never appears on argv; it was written to the -f file.
  const fIdx = spawned[0].args.indexOf('-f');
  assert.ok(fIdx >= 0);
  const textFile = spawned[0].args[fIdx + 1];
  const oIdx = spawned[0].args.indexOf('-o');
  const wavFile = spawned[0].args[oIdx + 1];
  assert.equal(store.files.get(textFile), 'Hello `world` --danger $HOME');
  assert.equal(spawned[0].args.some((a) => a.includes('--danger')), false);

  // Simulate say writing the WAV and exiting cleanly.
  store.files.set(wavFile, 'RIFF');
  spawned[0].proc.emit('exit', 0);

  const result = await promise;
  assert.equal(result, wavFile);
  assert.equal(activeTtsCount(), 0);
  assert.deepEqual(store.unlinked, [textFile]);
});

test('synthesizeToWav on win32 invokes powershell.exe with sapi-speak.ps1 unchanged', async () => {
  const store = fakeFs();
  const spawned = [];
  const promise = synthesizeToWav(
    'Windows narration',
    {},
    {
      platform: 'win32',
      fs: store.fs,
      tmpdir: () => 'C:\\temp',
      spawn: (cmd, args, opts) => {
        const proc = new EventEmitter();
        proc.kill = () => {};
        spawned.push({ cmd, args, opts, proc });
        return proc;
      },
    }
  );

  assert.equal(spawned.length, 1);
  assert.equal(spawned[0].cmd, 'powershell.exe');
  assert.equal(spawned[0].opts.windowsHide, true);
  const wavIdx = spawned[0].args.indexOf('-WavFile');
  const wavFile = spawned[0].args[wavIdx + 1];
  store.files.set(wavFile, 'RIFF');
  spawned[0].proc.emit('exit', 0);

  assert.equal(await promise, wavFile);
});

test('synthesizeToWav resolves null on unsupported OS or empty text without spawning', async () => {
  let spawned = false;
  const deps = {
    platform: 'linux',
    spawn: () => {
      spawned = true;
    },
  };
  assert.equal(await synthesizeToWav('hello', {}, deps), null);
  assert.equal(await synthesizeToWav('   ', {}, { ...deps, platform: 'darwin' }), null);
  assert.equal(spawned, false);
});

test('speakDirect on darwin tracks child process and stop() / stopAllTts() kill it cleanly', async () => {
  const store = fakeFs();
  const kills = [];
  const procs = [];
  const spawn = (cmd, args) => {
    const proc = new EventEmitter();
    proc.pid = 9000 + procs.length;
    proc.kill = (sig) => kills.push({ pid: proc.pid, sig });
    procs.push({ cmd, args, proc });
    return proc;
  };

  const first = speakDirect('First sentence.', { voice: 'Samantha' }, {
    platform: 'darwin',
    fs: store.fs,
    tmpdir: () => '/fake/tmp',
    spawn,
  });
  assert.equal(activeTtsCount(), 1);
  assert.equal(procs[0].cmd, 'say');
  first.stop();
  assert.deepEqual(await first.done, { ok: false, reason: 'stopped' });
  assert.deepEqual(kills, [{ pid: 9000, sig: 'SIGTERM' }]);
  assert.equal(activeTtsCount(), 0);

  // Launch two concurrent say processes and kill both via stopAllTts() (quit hook).
  const second = speakDirect('Second.', {}, { platform: 'darwin', fs: store.fs, tmpdir: () => '/fake/tmp', spawn });
  const third = speakDirect('Third.', {}, { platform: 'darwin', fs: store.fs, tmpdir: () => '/fake/tmp', spawn });
  assert.equal(activeTtsCount(), 2);

  const stoppedCount = stopAllTts();
  assert.equal(stoppedCount, 2);
  assert.equal(activeTtsCount(), 0);
  assert.deepEqual(await second.done, { ok: false, reason: 'stopped' });
  assert.deepEqual(await third.done, { ok: false, reason: 'stopped' });
  assert.equal(kills.length, 3);
});

test('speakDirect returns unsupported on non-darwin platforms', async () => {
  const handle = speakDirect('Hello', {}, { platform: 'win32' });
  assert.deepEqual(await handle.done, { ok: false, reason: 'unsupported' });
});

test('src/main.js wires powerSaveBlocker into keepAwake and stops system widgets on before-quit', () => {
  const mainSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'main.js'), 'utf8');
  assert.match(mainSrc, /createKeepAwake\(\{[\s\S]*?powerSaveBlocker/);
  assert.match(mainSrc, /app\.on\('before-quit',\s*\(\)\s*=>\s*\{[\s\S]*?stopSystemWidgets\(\)/);
  assert.match(
    mainSrc,
    /function stopSystemWidgets\(\)\s*\{[\s\S]*?gpuSampler\.stop\(\)[\s\S]*?stopAllTts\(\)[\s\S]*?soundManager\.stop\(\)[\s\S]*?voiceDuck = null;[\s\S]*?narrationManager\.stop\(\)[\s\S]*?\.restoreSync\(\)[\s\S]*?keepAwake\.stopSync\(\)/,
  );
});
