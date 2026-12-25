// Tests for who decides that the ports / GPU / media samplers run: feedgate.js
// in main and feedwatch.js in the page. Fake samplers, window and observer.

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const { FeedGate, registerFeedGateIpc, followWindow } = require('../src/feedgate');
const { createFeedWatch } = require('../src/renderer/modules/feedwatch.js');

const read = (file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');

function fakeSampler() {
  return { on: false, starts: 0, stops: 0, start() { this.on = true; this.starts += 1; }, stop() { this.on = false; this.stops += 1; } };
}

function setup() {
  const gate = new FeedGate();
  const samplers = { ports: fakeSampler(), gpu: fakeSampler(), media: fakeSampler() };
  for (const [name, s] of Object.entries(samplers)) gate.attach(name, s);
  return { gate, samplers, on: () => Object.keys(samplers).filter((n) => samplers[n].on) };
}

test('nothing is sampled until somebody shows it', () => {
  const { samplers } = setup();
  for (const s of Object.values(samplers)) assert.equal(s.starts, 0);
});

test('exactly the feeds on screen run', () => {
  const { gate, samplers, on } = setup();
  gate.watch(1, ['gpu', 'ports']);
  assert.deepEqual(on(), ['ports', 'gpu']);
  gate.watch(1, ['gpu']);
  assert.deepEqual(on(), ['gpu']);
  assert.equal(samplers.gpu.starts, 1, 'a feed that stays on screen is not restarted');
  gate.watch(1, []);
  assert.deepEqual(on(), []);
});

test('a feed asked for before its sampler exists starts with it', () => {
  const gate = new FeedGate();
  const s = fakeSampler();
  gate.watch(1, ['media']);
  gate.attach('media', s);
  assert.equal(s.on, true);
});

test('a minimized window stops everything; back on screen it all starts at once', () => {
  const { gate, samplers, on } = setup();
  gate.watch(1, ['ports', 'media']);
  gate.setWindowVisible(false);
  assert.deepEqual(on(), []);
  gate.setWindowVisible(true);
  assert.deepEqual(on(), ['ports', 'media']);
  assert.equal(samplers.ports.starts, 2);
});

test('hold() keeps a feed running for main, window or no window', () => {
  const { gate, on } = setup();
  gate.hold('media', true);
  gate.setWindowVisible(false);
  assert.deepEqual(on(), ['media']);
  gate.hold('media', false);
  assert.deepEqual(on(), []);
});

test('a payload that is not a list of known names watches nothing', () => {
  const { gate, on } = setup();
  for (const bad of [null, 'gpu', { length: 1 }, ['nope', 7, null]]) {
    gate.watch(1, bad);
    assert.deepEqual(on(), []);
  }
  assert.throws(() => gate.attach('nope', fakeSampler()), RangeError);
});

test('close() stops what runs, and nothing starts again', () => {
  const { gate, samplers, on } = setup();
  gate.watch(1, ['gpu']);
  gate.close();
  assert.deepEqual(on(), []);
  gate.watch(1, ['ports']);
  assert.equal(samplers.ports.starts, 0);
});

test('IPC: only the trusted window is heard, and a reload or a closed window clears its list', () => {
  const { gate, on } = setup();
  const ipcMain = new EventEmitter();
  const main = Object.assign(new EventEmitter(), { id: 1 });
  const other = Object.assign(new EventEmitter(), { id: 2 });
  registerFeedGateIpc({ ipcMain, gate, isTrustedSender: (e) => e.sender === main });
  ipcMain.emit('feeds:watch', { sender: other }, ['gpu']);
  assert.deepEqual(on(), []);
  ipcMain.emit('feeds:watch', { sender: main }, ['gpu']);
  assert.deepEqual(on(), ['gpu']);
  main.emit('did-navigate');
  assert.deepEqual(on(), []);
  ipcMain.emit('feeds:watch', { sender: main }, ['media']);
  assert.deepEqual(on(), ['media']);
  assert.equal(main.listenerCount('destroyed'), 1);
  main.emit('destroyed');
  assert.deepEqual(on(), []);
});

test('IPC: an unset trust check refuses everything', () => {
  const { gate, on } = setup();
  const ipcMain = new EventEmitter();
  registerFeedGateIpc({ ipcMain, gate });
  ipcMain.emit('feeds:watch', { sender: Object.assign(new EventEmitter(), { id: 1 }) }, ['gpu']);
  assert.deepEqual(on(), []);
});

test('followWindow follows minimize, restore, hide and show', () => {
  const { gate, on } = setup();
  const win = Object.assign(new EventEmitter(), {
    shown: true, min: false, isDestroyed: () => false, isVisible() { return this.shown; }, isMinimized() { return this.min; },
  });
  followWindow(win, gate);
  gate.watch(1, ['gpu']);
  win.min = true; win.emit('minimize');
  assert.deepEqual(on(), []);
  win.min = false; win.emit('restore');
  assert.deepEqual(on(), ['gpu']);
  win.shown = false; win.emit('hide');
  assert.deepEqual(on(), []);
  win.shown = true; win.emit('show');
  assert.deepEqual(on(), ['gpu']);
});

// ---- the page's half --------------------------------------------------------

function page() {
  const sent = [];
  const doc = Object.assign(new EventEmitter(), { hidden: false });
  doc.addEventListener = (type, fn) => doc.on(type, fn);
  let emit = null;
  const observed = new Set();
  class Observer {
    constructor(cb) { emit = cb; }
    observe(el) { observed.add(el); }
    unobserve(el) { observed.delete(el); }
  }
  const feeds = createFeedWatch({ send: (names) => sent.push(names), doc, Observer });
  return {
    feeds, sent, observed,
    see: (el, isIntersecting) => emit([{ target: el, isIntersecting }]),
    hide: (hidden) => { doc.hidden = hidden; doc.emit('visibilitychange'); },
  };
}

test('the page reports a feed when its element comes on screen and when it leaves', () => {
  const { feeds, sent, see } = page();
  const a = {};
  const b = {};
  feeds.watch('ports', a);
  feeds.watch('gpu', b);
  assert.deepEqual(sent, [], 'mounted is not visible');
  see(a, true);
  see(b, true);
  see(b, true); // unchanged: no second message
  see(a, false);
  assert.deepEqual(sent, [['ports'], ['gpu', 'ports'], ['gpu']]);
});

test('a hidden page reports nothing on screen, and everything again on return', () => {
  const { feeds, sent, see, hide } = page();
  const a = {};
  feeds.watch('media', a);
  see(a, true);
  hide(true);
  hide(false);
  assert.deepEqual(sent, [['media'], [], ['media']]);
});

test('unmounting a widget ends its feed and its observation', () => {
  const { feeds, sent, see, observed } = page();
  const a = {};
  const off = feeds.watch('media', a);
  see(a, true);
  off();
  assert.deepEqual(sent.at(-1), []);
  assert.equal(observed.size, 0);
  assert.doesNotThrow(feeds.watch('media', null));
});

// ---- wiring -----------------------------------------------------------------

test('main: the gate runs the Windows samplers, and quitting ends gate and worker', () => {
  const main = read('src/main.js');
  assert.match(main, /const pollWorker = process\.platform === 'win32' \? new PollWorker\(\) : null;/);
  for (const feed of ['ports', 'gpu', 'media']) assert.match(main, new RegExp(`runSampler\\('${feed}', `));
  assert.match(main, /registerFeedGateIpc\(\{[\s\S]{0,200}isTrustedSender: \(event\) => Boolean\(mainWindow && /);
  const stop = main.slice(main.indexOf('function stopSystemWidgets()'), main.indexOf('function stopSystemWidgets()') + 200);
  assert.match(stop, /feedGate\.close\(\);\s+if \(pollWorker\) pollWorker\.stop\(\);/);
  assert.match(main, /app\.on\('before-quit', \(\) => \{\s+stopSystemWidgets\(\);/);
});

test('each widget watches an element of its own template and lets go on unmount', () => {
  const html = read('src/renderer/index.html');
  for (const [file, call] of [
    ['ports', /watchFeed\('ports', els\.list\)/],
    ['telemetry', /watchFeed\('gpu', els\.gpu\.section\)/],
    ['media', /watchFeed\('media', root\.querySelector\('\.media-deck'\)\)/],
  ]) {
    const src = read(`src/renderer/modules/${file}.js`);
    assert.match(src, call);
    assert.match(src, /offWatch\(\);/);
  }
  assert.match(html, /class="media-deck"/);
});
