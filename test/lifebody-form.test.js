// ============================================================================
// Life dashboard, Body tab: the YAZIO sign-in form (modules/lifebody.js)
// ----------------------------------------------------------------------------
// The tab redraws on every budget change and whenever a stale answer is asked
// for again - also on coming back to the window with a copied password. The
// half-typed form, its focus and its status line must survive that.
// ============================================================================

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createDom, keyI18n } = require('./fixtures/fakedom.js');

const { document, window } = createDom();
const main = { body: { ok: true, connected: false, body: null }, connect: async () => ({ ok: false, reason: 'bad-login' }) };
const i18n = keyI18n();
Object.assign(window, {
  i18n,
  lunacore: { lifeBody: async () => main.body, lifeBodyConnect: (...args) => main.connect(...args), lifeBodyDisconnect: async () => ({ ok: true }) },
});
globalThis.window = window;
globalThis.document = document;

const { renderBody } = require('../src/renderer/modules/lifebody.js');

const settle = () => new Promise((resolve) => setImmediate(resolve));
const root = document.createElement('div');
document.body.append(root);

const field = (type) => root.querySelector(`[type="${type}"]`);
/** Types into a field like a person: focus, text, caret. */
function type(el, text, caret = text.length) {
  el.focus();
  el.value = text;
  el.setSelectionRange(caret, caret);
  el.fire('input');
}

test('a redraw keeps what was typed into the sign-in form, and the focus', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: 1_000_000 });
  renderBody(root);
  await settle();
  type(field('email'), 'someone@example.com');
  type(field('password'), 'half-typed', 4);

  renderBody(root); // any budget change redraws the open tab
  assert.equal(field('email').value, 'someone@example.com');
  assert.equal(field('password').value, 'half-typed');
  assert.ok(document.activeElement === field('password'), 'the password box has the focus');
  assert.equal(field('password').selectionStart, 4);

  t.mock.timers.tick(6 * 60 * 1000); // the answer is stale: asked again, drawn twice
  await settle();
  assert.equal(field('password').value, 'half-typed');
  assert.ok(document.activeElement === field('password'), 'the password box has the focus');
});

test('a refused sign-in stays on screen after a redraw, and the password field is empty', async () => {
  type(field('password'), 'wrong');
  root.querySelector('form').fire('submit');
  await settle();
  assert.equal(field('password').value, '');
  renderBody(root);
  assert.match(root.querySelector('.life-body__note').textContent, /^life\.body\.err\./);
  assert.equal(field('email').value, 'someone@example.com');
});

test('a language switch relabels the form and keeps the text', () => {
  type(field('password'), 'secret');
  i18n.lang = 'pl';
  i18n.t = (key) => `pl:${key}`;
  renderBody(root);
  assert.match(root.querySelector('form').textContent, /pl:life\.body\.email/);
  assert.equal(field('email').value, 'someone@example.com');
  assert.equal(field('password').value, 'secret');
});

test('after signing in the form is gone, and a later sign-out starts with an empty one', async () => {
  main.connect = async () => ({ ok: true, persisted: true });
  main.body = { ok: true, connected: true, body: null };
  root.querySelector('form').fire('submit');
  await settle();
  await settle();
  assert.equal(root.querySelector('form'), null);

  const signOut = root.querySelector('.mc-danger');
  signOut.click(); // arms
  signOut.click(); // confirms
  await settle();
  assert.equal(field('email').value, '');
  assert.equal(field('password').value, '');
});
