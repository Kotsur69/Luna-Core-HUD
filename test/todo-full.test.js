// ============================================================================
// To-do list at its limit: nothing disappears silently
// ----------------------------------------------------------------------------
// Main keeps at most MAX_ITEMS cards per project. The widget used to accept
// one more, show it and lose it on the next load; dragged up first, it pushed
// an older card off the end instead - which the sync then deleted on every PC.
// ============================================================================

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createDom, keyI18n } = require('./fixtures/fakedom.js');

const todo = require('../src/todo.js');
const sync = require('../src/todosync.js');

const MAX = todo.MAX_ITEMS;
const cards = (n) => Array.from({ length: n }, (_v, i) => ({ text: `card ${i + 1}`, done: false, at: i + 1 }));
const emptyMeta = () => ({ snap: {}, u: {}, gone: {} });

const { document, window } = createDom();
const disk = { items: cards(MAX) };
const saves = [];
Object.assign(window, {
  i18n: keyI18n(),
  lunacore: {
    loadTodos: async () => ({ projectId: 'p', items: structuredClone(disk.items) }),
    saveTodos: async (list) => (saves.push(list.length), list.length <= MAX && ((disk.items = list), true)),
    onTodoChanged: () => () => {},
  },
});
globalThis.window = window;
globalThis.document = document;
const { addTodo } = require('../src/renderer/modules/todo.js');
const { getWidget } = require('../src/renderer/modules/registry.js');

test('writeTodos refuses a list over the limit and leaves the file as it was', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'lc-todofull-')), 'todo.local.json');
  assert.equal(todo.writeTodos('p', cards(MAX), { file }), true);
  const before = fs.readFileSync(file, 'utf8');
  assert.equal(todo.writeTodos('p', [{ text: 'one more', done: false, at: 9999 }, ...cards(MAX)], { file }), false);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
});

test('addTodo refuses at the limit; the renderer and main agree on it', async () => {
  const { MAX_ITEMS } = await import('../src/renderer/modules/todocards.js');
  assert.equal(MAX_ITEMS, MAX);
  const full = cards(MAX);
  assert.equal(addTodo(full, 'one more'), full);
  assert.equal(addTodo(cards(MAX - 1), 'the last one').length, MAX);
});

test('the widget says the list is full and keeps the typed text', async (t) => {
  const root = document.createElement('div');
  for (const [id, tag] of [['form', 'form'], ['input', 'textarea'], ['list', 'ul'], ['count', 'span'], ['empty', 'p'], ['clear', 'button'], ['sort', 'select']]) {
    const node = document.createElement(tag);
    node.id = `todo-${id}`;
    root.append(node);
  }
  document.body.append(root);
  const $ = (id) => root.querySelector(`#todo-${id}`);
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  const unmount = getWidget('todo').mount(root);
  t.after(unmount);
  await settle();

  assert.equal($('list').children.length, MAX);
  assert.equal($('empty').textContent, `todo.full ${JSON.stringify({ max: MAX })}`);
  assert.equal($('empty').style.display, '');
  assert.equal($('empty').classList.contains('is-fail'), false);

  $('input').value = 'one more';
  $('form').fire('submit');
  assert.equal($('input').value, 'one more', 'the text is still there');
  assert.equal($('empty').classList.contains('is-fail'), true, 'a refused add stands out');
  assert.equal($('list').children.length, MAX);

  // Room again: the notice goes and the same text can be added.
  $('list').children[0].querySelectorAll('button').at(-1).click();
  assert.equal($('empty').style.display, 'none');
  $('form').fire('submit');
  assert.equal($('input').value, '');
  assert.equal($('list').children.length, MAX);
});

test('the notices exist in both languages', () => {
  const i18n = fs.readFileSync(path.join(__dirname, '../src/renderer/i18n.js'), 'utf8');
  for (const key of ['todo.full', 'todo.overFull']) assert.equal(i18n.split(`'${key}':`).length - 1, 2, key);
});

test('sync: a card from the phone past the limit waits, is never deleted, and arrives once there is room', () => {
  const local = cards(MAX);
  const phone = { items: [{ text: 'from the phone', done: false, at: 5000, u: 5000 }], gone: {} };
  const first = sync.merge(local, sync.stamp(local, emptyMeta(), 100, 0), [phone], 6000);
  assert.equal(first.list.length, MAX);
  assert.deepEqual(first.list, local, 'no card of this PC is pushed off');
  assert.deepEqual(first.meta.gone, {});

  const fewer = first.list.slice(1); // one card cleared here
  const second = sync.merge(fewer, sync.stamp(fewer, first.meta, 7000), [phone], 7000);
  assert.equal(second.list.at(-1).text, 'from the phone');
  assert.deepEqual(Object.keys(second.meta.gone), ['1'], 'only the cleared card is a deletion');
});
