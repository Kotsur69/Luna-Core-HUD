// ============================================================================
// Tab stays inside the dialog on top (modules/focustrap.js)
// ----------------------------------------------------------------------------
// One listener serves every aria-modal dialog. Before it only the live map
// kept the keyboard in; from any other dialog Tab walked out to the panels
// behind it, and with the terminal focused it typed into the session.
// ============================================================================

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createDom, fakeEvent } = require('./fixtures/fakedom.js');

const { document, window } = createDom();
globalThis.window = window;
globalThis.document = document;
globalThis.getComputedStyle = (node) => ({ zIndex: node.zIndex === undefined ? 'auto' : String(node.zIndex) });
require('../src/renderer/modules/focustrap.js');

const read = (rel) => fs.readFileSync(path.join(__dirname, '..', 'src/renderer', rel), 'utf8');

function node(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  el.append(...kids);
  return el;
}
/** An overlay like index.html has them: root > dialog > controls. */
function overlay(name, zIndex = 100) {
  const [first, middle, last] = ['a', 'b', 'c'].map((x) => node('button', { id: `${name}-${x}` }));
  const off = node('button', { id: `${name}-off`, tabindex: '-1' });
  const gone = node('div', { hidden: '' }, node('input'));
  const root = node('div', { tabindex: '-1' }, node('div', { role: 'dialog', 'aria-modal': 'true' }, first, middle, last, off, gone));
  root.zIndex = zIndex;
  root.hidden = true;
  document.body.append(root);
  return { root, first, middle, last };
}
const terminal = node('textarea', { id: 'terminal' });
document.body.append(terminal);
const lower = overlay('lower');
const upper = overlay('upper');
const above = overlay('above', 110);
const later = overlay('later');

/** Presses Tab on the focused element, as the capture listener on window sees it. */
function press(from, init = {}) {
  from.focus();
  const e = fakeEvent('keydown', { key: 'Tab', target: from, ...init });
  window.listeners.keydown.forEach((fn) => fn(e));
  return e;
}
const focusedId = () => document.activeElement.id;
function show(...open) {
  for (const o of [lower, upper, above, later]) o.root.hidden = !open.includes(o);
}

test('Tab wraps at both ends and is left alone in between', () => {
  show(lower);
  assert.equal(press(lower.last).defaultPrevented, true);
  assert.equal(focusedId(), 'lower-a');
  press(lower.first, { shiftKey: true });
  assert.equal(focusedId(), 'lower-c');
  assert.equal(press(lower.middle).defaultPrevented, false);
  assert.equal(focusedId(), 'lower-b');
  assert.equal(press(lower.last, { key: 'a' }).defaultPrevented, false);
});

test('from outside (the terminal, the overlay itself) Tab goes into the dialog and nowhere else', () => {
  show(lower);
  const e = press(terminal);
  assert.equal(focusedId(), 'lower-a');
  assert.equal(e.defaultPrevented && e.stopped, true, 'the terminal never sees the key');
  press(lower.root, { shiftKey: true });
  assert.equal(focusedId(), 'lower-c');
});

test('of several open dialogs the one on top keeps the focus', () => {
  show(lower, upper);
  press(lower.first);
  assert.equal(focusedId(), 'upper-a', 'same layer: the later one in the page');
  show(lower, above, later);
  press(later.last);
  assert.equal(focusedId(), 'above-a', 'a higher layer wins');
});

test('no dialog, a closing dialog, or Ctrl+Tab: Tab works as before', () => {
  show();
  assert.equal(press(terminal).defaultPrevented, false);
  show(lower);
  lower.root.classList.add('is-leaving');
  assert.equal(press(terminal).defaultPrevented, false);
  lower.root.classList.remove('is-leaving');
  assert.equal(press(terminal, { ctrlKey: true }).defaultPrevented, false);
});

test('the app loads the trap, and no dialog keeps a private copy', () => {
  assert.match(read('renderer.js'), /import '\.\/modules\/focustrap\.js';/);
  assert.doesNotMatch(read('modules/liveMap.js'), /trapFocus/);
});
