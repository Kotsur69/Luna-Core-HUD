// Tests for src/pollWorker.js: the long-lived PowerShell behind the ports, GPU
// and media pollers. No PowerShell here - a fake child plays the script's side
// of the line protocol, and timers and the clock are the test's own.

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const { PollWorker, backoffMs, BACKOFF_MAX_MS } = require('../src/pollWorker');
const { POLL_NAMES, POLL_WORKER_SCRIPT } = require('../src/pollWorkerScript');

function fakeChild() {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = new EventEmitter();
  child.written = [];
  child.stdin.write = (text) => child.written.push(text);
  child.stdinEnded = false;
  child.stdin.end = () => { child.stdinEnded = true; };
  child.kills = 0;
  child.kill = () => { child.kills += 1; };
  child.say = (text) => child.stdout.emit('data', Buffer.from(text));
  return child;
}

function setup(over = {}) {
  const children = [];
  const spawns = [];
  const logs = [];
  const timers = new Map();
  let clock = 1000;
  let timerId = 0;
  const worker = new PollWorker({
    spawn: (cmd, args, opts) => {
      spawns.push({ cmd, args, opts });
      const child = fakeChild();
      children.push(child);
      return child;
    },
    env: { SystemRoot: 'C:\\Windows' },
    now: () => clock,
    setTimeout: (fn, ms) => { timerId += 1; timers.set(timerId, { fn, ms }); return timerId; },
    clearTimeout: (id) => timers.delete(id),
    log: (msg) => logs.push(msg),
    ...over,
  });
  return {
    worker, children, spawns, logs, timers,
    advance: (ms) => { clock += ms; },
    /** Fires the only armed timer, as if its time had come. */
    fire: () => {
      assert.equal(timers.size, 1, 'exactly one timer is armed');
      const [id, { fn }] = [...timers][0];
      timers.delete(id);
      fn();
    },
  };
}

test('one process answers many requests, one at a time and in order', async () => {
  const { worker, children, spawns } = setup();
  const ports = worker.request('ports');
  const gpu = worker.request('gpu');
  assert.equal(spawns.length, 1);
  assert.deepEqual(children[0].written, [], 'nothing is asked before the script says ready');

  children[0].say('ready\n');
  assert.deepEqual(children[0].written, ['1 ports\n'], 'the second request waits for the first answer');
  children[0].say('1 ok [{"port":3000}]\n');
  assert.equal(await ports, '[{"port":3000}]');
  assert.deepEqual(children[0].written, ['1 ports\n', '2 gpu\n']);
  children[0].say('2 ok {"percent":7}\n');
  assert.equal(await gpu, '{"percent":7}');

  const again = worker.request('gpu');
  children[0].say('3 ok {"percent":8}\n');
  await again;
  assert.equal(worker.starts, 1);
});

test('the process is started windowless, by absolute path, with the fixed script', () => {
  const { worker, spawns } = setup();
  worker.request('media').catch(() => {});
  const [{ cmd, args, opts }] = spawns;
  assert.ok(path.win32.isAbsolute(cmd));
  assert.match(cmd, /WindowsPowerShell[\\/]v1\.0[\\/]powershell\.exe$/i);
  assert.equal(args.at(-1), POLL_WORKER_SCRIPT);
  assert.equal(opts.windowsHide, true);
  assert.notEqual(opts.shell, true);
  worker.stop();
});

test('an answer split over chunks, inside a UTF-8 character, arrives whole', async () => {
  const { worker, children } = setup();
  const reply = worker.request('media');
  children[0].say('ready\n');
  const bytes = Buffer.from('1 ok {"title":"Żółć"}\n');
  const cut = bytes.indexOf(0xc5) + 1;
  children[0].stdout.emit('data', bytes.subarray(0, cut));
  children[0].stdout.emit('data', bytes.subarray(cut));
  assert.equal(JSON.parse(await reply).title, 'Żółć');
});

test('an empty payload is an answer: nothing to report', async () => {
  const { worker, children } = setup();
  const reply = worker.request('media');
  children[0].say('ready\r\n1 ok \r\n');
  assert.equal(await reply, '');
});

test('noise and answers to other requests are ignored', async () => {
  const { worker, children } = setup();
  const reply = worker.request('gpu');
  children[0].say('WARNING: something\nready\nnoise\n99 ok {"percent":99}\n1 ok {"percent":1}\n');
  assert.equal(await reply, '{"percent":1}');
});

test('a failed query rejects with its reason and keeps the process', async () => {
  const { worker, children } = setup();
  const reply = worker.request('gpu');
  children[0].say('ready\n1 error no such counter\n');
  await assert.rejects(reply, /no such counter/);
  assert.equal(children[0].kills, 0);
  const next = worker.request('ports');
  children[0].say('2 ok []\n');
  assert.equal(await next, '[]');
  assert.equal(worker.starts, 1);
});

test('a hung query kills the process and rejects everything that waited', async () => {
  const { worker, children, fire, logs } = setup();
  const hung = worker.request('gpu');
  const waiting = worker.request('ports');
  children[0].say('ready\n');
  fire();
  await assert.rejects(hung, /did not answer 'gpu' in time/);
  await assert.rejects(waiting, /did not answer/);
  assert.equal(children[0].kills, 1);
  assert.equal(logs.length, 1);
});

test('a process that never gets ready is killed as well', async () => {
  const { worker, children, fire } = setup();
  const reply = worker.request('gpu');
  fire();
  await assert.rejects(reply, /did not start in time/);
  assert.equal(children[0].kills, 1);
});

test('after a death the next start waits, longer each time, until an answer resets it', async () => {
  const { worker, children, advance } = setup();
  const first = worker.request('gpu');
  children[0].stderr.emit('data', 'boom\r\n');
  children[0].emit('exit', 1);
  await assert.rejects(first, /exited with 1: boom/);

  await assert.rejects(worker.request('gpu'), /waiting to restart/);
  assert.equal(worker.starts, 1, 'no start inside the wait');
  advance(backoffMs(1));
  const second = worker.request('gpu');
  assert.equal(worker.starts, 2);
  children[1].emit('exit', 1);
  await assert.rejects(second);
  advance(backoffMs(1));
  await assert.rejects(worker.request('gpu'), /waiting to restart/, 'the second wait is longer than the first');
  advance(backoffMs(2));
  const third = worker.request('gpu');
  children[2].say('ready\n1 ok x\n3 ok {"percent":1}\n');
  await third;
  assert.equal(worker.failures, 0);
});

test('backoffMs doubles from 2 s and stops at a minute', () => {
  assert.deepEqual([0, 1, 2, 3].map(backoffMs), [0, 2000, 4000, 8000]);
  assert.equal(backoffMs(50), BACKOFF_MAX_MS);
});

test('a spawn that throws, or fails later, is a death like any other', async () => {
  const throwing = setup({ spawn: () => { throw new Error('blocked'); } });
  await assert.rejects(throwing.worker.request('gpu'), /could not start: blocked/);
  const { worker, children } = setup();
  const reply = worker.request('gpu');
  children[0].emit('error', new Error('ENOENT'));
  await assert.rejects(reply, /ENOENT/);
});

test('late output and the exit of a killed process do not touch its successor', async () => {
  const { worker, children, fire, advance } = setup();
  const hung = worker.request('gpu');
  fire();
  await assert.rejects(hung);
  advance(backoffMs(1));
  const reply = worker.request('gpu');
  children[0].say('ready\n2 ok {"percent":99}\n');
  children[0].emit('exit', null);
  assert.equal(worker.starts, 2);
  children[1].say('ready\n2 ok {"percent":5}\n');
  assert.equal(await reply, '{"percent":5}');
});

test('with nothing asked for a while the process ends, and the next request starts one at once', async () => {
  const { worker, children, fire } = setup();
  const reply = worker.request('gpu');
  children[0].say('ready\n1 ok \n');
  await reply;
  fire(); // the idle countdown
  assert.equal(children[0].stdinEnded, true);
  assert.equal(children[0].kills, 1);
  children[0].emit('exit', null);
  const next = worker.request('gpu');
  assert.equal(worker.starts, 2, 'ending while idle is not a failure: no wait');
  children[1].say('ready\n2 ok \n');
  await next;
});

test('stop() closes stdin, kills the process, disarms every timer and refuses new requests', async () => {
  const { worker, children, timers } = setup();
  const reply = worker.request('gpu');
  children[0].say('ready\n');
  worker.stop();
  worker.stop();
  await assert.rejects(reply, /stopped/);
  assert.equal(children[0].stdinEnded, true);
  assert.equal(children[0].kills, 1);
  assert.equal(timers.size, 0);
  await assert.rejects(worker.request('gpu'), /stopped/);
  children[0].emit('exit', null);
  assert.equal(worker.starts, 1);
});

test('only the known names ever reach the process', async () => {
  const { worker, spawns } = setup();
  for (const bad of ['gpu; Remove-Item x', 'ports\n2 gpu', '', undefined, {}]) {
    await assert.rejects(worker.request(bad), RangeError);
  }
  assert.equal(spawns.length, 0);
});

test('the script is fixed text, knows every name, and evaluates nothing it reads', () => {
  for (const name of POLL_NAMES) assert.match(POLL_WORKER_SCRIPT, new RegExp(`'${name}' \\{ Read-`));
  assert.doesNotMatch(POLL_WORKER_SCRIPT, /Invoke-Expression|\biex\b|ScriptBlock|Start-Process/i);
  assert.match(POLL_WORKER_SCRIPT, /while \(\$null -ne \(\$line = \$reader\.ReadLine\(\)\)\)/, 'end of stdin ends it');
});
