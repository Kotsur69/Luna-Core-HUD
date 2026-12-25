// The "Pair a phone" window (src/hostpairwindow.js) over a fake BrowserWindow:
// what it draws, when it draws a new code, and who hears about it closing.
'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createPairWindow, pairPage, CODE_LINK, ROTATE_MS } = require('../src/hostpairwindow');
const { pairWindowText } = require('../src/hostsetup');
const { encodeQr } = require('../src/qrcode');
const { createHostSwitch } = require('../src/hostswitch');

const TEXT = pairWindowText('en', 'KT-PC');

function setup({ codes = Infinity } = {}) {
  const log = [];
  const windows = [];
  const timers = [];
  let made = 0;
  class BrowserWindow {
    constructor(opts) {
      Object.assign(this, { opts, on1: {}, urls: [], gone: false, webOn: {} });
      this.webContents = { setWindowOpenHandler: () => {}, on: (n, f) => (this.webOn[n] = f) };
      windows.push(this);
    }
    setContentProtection(v) { this.protected = v; }
    once(n, f) { this.on1[n] = f; }
    on(n, f) { this.on1[n] = f; }
    loadURL(u) { this.urls.push(u); return Promise.resolve(); }
    isDestroyed() { return this.gone; }
    show() { log.push('show'); }
    focus() {}
    close() { this.gone = true; this.on1.closed(); }
  }
  const pair = createPairWindow({
    BrowserWindow,
    text: TEXT,
    nextQr: () => (made < codes ? encodeQr(`https://x.app/#${++made}`) : null),
    onNoCamera: () => log.push('no-camera'),
    onUserClose: () => log.push('user-close'),
    setTimer: (fn, ms) => (timers.push({ fn, ms }), timers.length),
    clearTimer: () => {},
  });
  return { pair, windows, timers, log };
}

test('shows a code without any script in the page, kept out of screenshots', () => {
  const { pair, windows, log } = setup();
  assert.equal(pair.show(), true);
  const [w] = windows;
  w.on1['ready-to-show']();
  assert.deepEqual(log, ['show']);
  assert.equal(w.protected, true);
  assert.equal(w.opts.webPreferences.javascript, false);
  assert.equal(w.opts.webPreferences.nodeIntegration, false);
  const html = decodeURIComponent(w.urls[0].split(',').slice(1).join(','));
  assert.match(html, /<svg [^>]*aria-label="QR code to pair a phone"/);
  assert.doesNotMatch(html, /<script/);
  for (const step of TEXT.steps) assert.ok(html.includes(step.replaceAll('>', '&#62;')), step);
});

test('draws a new code in time, and closes when there is none left', () => {
  const { pair, windows, timers, log } = setup({ codes: 2 });
  pair.show();
  assert.equal(timers[0].ms, ROTATE_MS);
  timers[0].fn();
  assert.notEqual(windows[0].urls[0], windows[0].urls[1]);
  timers[0].fn();
  assert.equal(pair.isOpen(), false);
  assert.deepEqual(log, [], 'nobody closed it by hand');
  assert.equal(setup({ codes: 0 }).pair.show(), false);
});

test('tells apart Mati closing the window and LunaCore closing it', () => {
  const { pair, windows, log } = setup();
  pair.show();
  pair.close();
  assert.deepEqual(log, []);
  pair.show();
  windows[1].close();
  assert.deepEqual(log, ['user-close']);
  assert.equal(pair.isOpen(), false);
});

test('no link is ever followed; only the no-camera one means something', () => {
  const { pair, windows, log } = setup();
  pair.show();
  let stopped = 0;
  const go = (url) => windows[0].webOn['will-navigate']({ preventDefault: () => stopped++ }, url);
  go('https://evil.example/');
  assert.deepEqual(log, []);
  go(CODE_LINK);
  assert.deepEqual(log, ['no-camera']);
  assert.equal(stopped, 2);
});

test('pairPage escapes what it is given', () => {
  assert.ok(!pairPage({ size: 1, bits: '1' }, { ...TEXT, machine: '<b>"x"</b>' }).includes('<b>'));
});

test('the Settings button: only with host mode on, and it says when the cloud login is missing', () => {
  let loggedIn = true;
  const sw = createHostSwitch({ machine: 'KT-PC', startHost: () => ({ stop: () => {}, setDefault: () => {}, pair: () => loggedIn }), hud: () => ({ cloud: {} }), windows: () => [], isDefault: () => false });
  assert.deepEqual(sw.pair(), { ok: false, reason: 'off' });
  sw.start();
  assert.equal(sw.pair().ok, true);
  loggedIn = false;
  assert.deepEqual(sw.pair(), { ok: false, reason: 'notLoggedIn' });
});
