// Tests for src/gpu.js. The poll worker it asks (src/pollWorker.js) is a stub
// here; its own tests are in test/pollWorker.test.js.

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
  let asked = false;
  const reading = await sampleGpu({
    platform: 'darwin',
    query: async () => {
      asked = true;
    },
  });
  assert.equal(asked, false);
  assert.deepEqual(reading, { unsupported: true, reason: 'macos' });
  assert.equal(reading.percent, undefined);
});

test('GpuSampler on darwin reports explicit unsupported immediately and starts no timer', async () => {
  let asked = false;
  const sampler = new GpuSampler(100, {
    platform: 'darwin',
    query: async () => {
      asked = true;
    },
  });
  assert.deepEqual(sampler.current(), DARWIN_UNSUPPORTED);
  sampler.start();
  assert.equal(sampler.timer, null);
  await sampler.tick();
  assert.equal(asked, false);
  assert.deepEqual(sampler.current(), { unsupported: true, reason: 'macos' });
  sampler.stop();
});

test('sampleGpu asks the poll worker on win32 and resolves null on linux', async () => {
  const asked = [];
  const query = async (name) => {
    asked.push(name);
    return '{"percent":37}';
  };
  assert.deepEqual(await sampleGpu({ platform: 'win32', query }), { percent: 37 });
  assert.deepEqual(asked, ['gpu']);
  assert.equal(await sampleGpu({ platform: 'linux', query }), null);
  assert.equal(await sampleGpu({ platform: 'win32' }), null);
  assert.deepEqual(asked, ['gpu']);
});

test('GpuSampler samples at once on start and forgets the reading on stop', async () => {
  const sampler = new GpuSampler(60000, { platform: 'win32', query: async () => '{"percent":37}' });
  sampler.start();
  await new Promise(setImmediate);
  assert.deepEqual(sampler.current(), { percent: 37 });
  sampler.stop();
  assert.equal(sampler.current(), null, 'an old number must not pass for a current one');
});

test('an answer that lands after stop() is dropped', async () => {
  let answer;
  const sampler = new GpuSampler(60000, { platform: 'win32', query: () => new Promise((resolve) => { answer = resolve; }) });
  sampler.start();
  sampler.stop();
  answer('{"percent":37}');
  await new Promise(setImmediate);
  assert.equal(sampler.current(), null);
});

test('a failing read leaves no reading and is logged once per reason', async () => {
  const logs = [];
  const sampler = new GpuSampler(60000, { platform: 'win32', query: async () => { throw new Error('no counter'); }, log: (m) => logs.push(m) });
  sampler.start();
  await new Promise(setImmediate);
  await sampler.tick();
  sampler.stop();
  assert.equal(sampler.current(), null);
  assert.deepEqual(logs, ['no reading: no counter']);
});
