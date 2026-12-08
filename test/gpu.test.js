// Tests for parseGpu() - the only pure function in src/gpu.js (the rest
// spawns a real process, see the comment at the bottom of the module and
// test/ports.test.js for the same convention).

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { parseGpu, sampleGpu, GpuSampler, DARWIN_UNSUPPORTED } = require('../src/gpu');

test('parseGpu reads a percent from valid JSON', () => {
  assert.deepEqual(parseGpu('{"percent":42}'), { percent: 42 });
});

test('parseGpu clamps the range to 0-100', () => {
  assert.deepEqual(parseGpu('{"percent":142}'), { percent: 100 });
  assert.deepEqual(parseGpu('{"percent":-5}'), { percent: 0 });
});

test('parseGpu rounds non-integer values', () => {
  assert.deepEqual(parseGpu('{"percent":41.6}'), { percent: 42 });
});

test('parseGpu returns null for empty/whitespace stdout (no GPU counter)', () => {
  assert.equal(parseGpu(''), null);
  assert.equal(parseGpu('   \n'), null);
  assert.equal(parseGpu(undefined), null);
});

test('parseGpu returns null for corrupt JSON', () => {
  assert.equal(parseGpu('not json'), null);
});

test('parseGpu returns null when the percent field has the wrong type or is missing', () => {
  assert.equal(parseGpu('{}'), null);
  assert.equal(parseGpu('{"percent":"42"}'), null);
  assert.equal(parseGpu('{"percent":null}'), null);
});

test('sampleGpu returns explicit macOS unsupported state on darwin without spawning anything', async () => {
  let spawned = false;
  const reading = await sampleGpu({
    platform: 'darwin',
    execFile: () => {
      spawned = true;
    },
  });
  assert.equal(spawned, false);
  assert.deepEqual(reading, { unsupported: true, reason: 'macos' });
  assert.equal(reading.percent, undefined);
});

test('GpuSampler on darwin reports explicit unsupported immediately and starts no timer', async () => {
  let spawned = false;
  const sampler = new GpuSampler(100, {
    platform: 'darwin',
    execFile: () => {
      spawned = true;
    },
  });
  assert.deepEqual(sampler.current(), DARWIN_UNSUPPORTED);
  sampler.start();
  assert.equal(sampler.timer, null);
  await sampler.tick();
  assert.equal(spawned, false);
  assert.deepEqual(sampler.current(), { unsupported: true, reason: 'macos' });
  sampler.stop();
});

test('sampleGpu invokes powershell.exe on win32 and resolves null on linux', async () => {
  const calls = [];
  const winReading = await sampleGpu({
    platform: 'win32',
    execFile: (cmd, args, _opts, cb) => {
      calls.push({ cmd, args });
      cb(null, '{"percent":37}');
    },
  });
  assert.deepEqual(winReading, { percent: 37 });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cmd, 'powershell.exe');

  const linuxReading = await sampleGpu({
    platform: 'linux',
    execFile: () => {
      throw new Error('should not spawn on linux');
    },
  });
  assert.equal(linuxReading, null);
});
