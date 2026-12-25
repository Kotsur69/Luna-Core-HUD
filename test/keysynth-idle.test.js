// The audio engine rests when nothing has sounded for a while (keysynth.js).
// A fake AudioContext stands in for the real one; only its on/off state counts.

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const calls = [];
class FakeAudioContext {
  constructor() {
    calls.push('created');
    this.state = 'running';
    this.currentTime = 0;
    this.destination = {};
  }
  resume() { calls.push('resume'); this.state = 'running'; }
  suspend() { calls.push('suspend'); } // the state follows later, as in a browser
  node() {
    const param = { setValueAtTime() {}, linearRampToValueAtTime() {}, exponentialRampToValueAtTime() {} };
    return { connect() {}, start() {}, stop() {}, frequency: param, Q: param, gain: param };
  }
  createOscillator() { return this.node(); }
  createBiquadFilter() { return this.node(); }
  createGain() { return this.node(); }
}

test('the audio engine rests after a silence and wakes with the next sound', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let clock = 1000;
  t.mock.method(performance, 'now', () => clock);
  global.window = { AudioContext: FakeAudioContext };
  t.after(() => { delete global.window; });
  const { agentStream, IDLE_SUSPEND_MS } = require('../src/renderer/modules/keysynth.js');
  const pass = (ms) => { clock += ms; t.mock.timers.tick(ms); };

  assert.deepEqual(calls, [], 'nothing opens the audio device before the first sound');
  agentStream(10);
  pass(IDLE_SUSPEND_MS - 1);
  agentStream(10);
  pass(IDLE_SUSPEND_MS - 1);
  assert.deepEqual(calls, ['created'], 'every sound puts the rest off');
  pass(1);
  assert.deepEqual(calls, ['created', 'suspend']);

  agentStream(10);
  assert.deepEqual(calls, ['created', 'suspend', 'resume'], 'woken although the state still says running');
  pass(IDLE_SUSPEND_MS);
  assert.deepEqual(calls, ['created', 'suspend', 'resume', 'suspend']);
});
