// ============================================================================
// Settings, Claude accounts: the once-a-minute refresh (claudeaccountsettings.js)
// ----------------------------------------------------------------------------
// While Settings is open the list is read again every 60 s. An unchanged
// answer must leave the rows alone, a changed one must keep the focus and the
// typed text, and an open rename must not pull the focus out of another box.
// ============================================================================

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createDom, keyI18n } = require('./fixtures/fakedom.js');

const { document, window } = createDom();
const account = (id, extra = {}) => ({ id, label: id, active: id === 'a1', limitedUntil: null, authFailed: false, reserve: {}, usage: null, ...extra });
const main = { accounts: [account('a1'), account('a2')] };
const ok = async () => ({ ok: true });
Object.assign(window, {
  i18n: keyI18n(),
  lunacore: {
    listClaudeAccounts: async () => ({ encryption: true, accounts: structuredClone(main.accounts) }),
    onClaudeAccountsChanged: () => () => {},
    setClaudeAccountReserve: ok,
    renameClaudeAccount: ok,
    removeClaudeAccount: ok,
    moveClaudeAccountUp: ok,
  },
});
globalThis.window = window;
globalThis.document = document;

const { mountClaudeAccountSettings } = require('../src/renderer/modules/claudeaccountsettings.js');

const root = document.createElement('section');
for (const [id, tag] of [['list', 'ul'], ['empty', 'p'], ['noenc', 'p'], ['token-btn', 'button'], ['label', 'input'], ['token', 'input'], ['add-btn', 'button'], ['status', 'p']]) {
  const node = document.createElement(tag);
  node.id = `claude-accounts-${id}`;
  root.append(node);
}
document.body.append(root);

const settle = () => new Promise((resolve) => setImmediate(resolve));
const rows = () => root.querySelector('#claude-accounts-list').children;
const buttonOf = (row, key) => rows()[row].querySelectorAll('button').find((b) => b.textContent === key);

async function mounted(t, run) {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const unmount = mountClaudeAccountSettings(root);
  await settle();
  const minute = async () => {
    t.mock.timers.tick(60 * 1000);
    await settle();
  };
  await run(minute);
  unmount();
}

test('an unchanged list is not drawn again', (t) => mounted(t, async (minute) => {
  const before = rows();
  buttonOf(1, 'accounts.remove').focus();
  await minute();
  assert.equal(rows().length, 2);
  assert.ok(rows().every((row, i) => row === before[i]), 'the same rows are still there');
  assert.ok(document.activeElement === buttonOf(1, 'accounts.remove'));
}));

test('a changed list is drawn, with the focus and the typed cap kept', (t) => mounted(t, async (minute) => {
  const cap = rows()[1].querySelector('input');
  cap.focus();
  cap.value = '7';
  cap.fire('input');
  main.accounts = [account('a1', { active: false, limitedUntil: 1_900_000_000_000 }), account('a2', { active: true })];
  await minute();
  const again = rows()[1].querySelector('input');
  assert.ok(again !== cap, 'the list was drawn again');
  assert.equal(again.value, '7');
  assert.ok(document.activeElement === again, 'the cap box has the focus');

  buttonOf(0, 'accounts.remove').focus();
  main.accounts = [account('a1'), account('a2')];
  await minute();
  assert.ok(document.activeElement === buttonOf(0, 'accounts.remove'), 'the button has the focus');
}));

test('an open rename takes the focus once, not on every refresh', (t) => mounted(t, async (minute) => {
  buttonOf(1, 'accounts.edit').click();
  await settle();
  const editor = rows()[1].querySelector('input');
  assert.ok(document.activeElement === editor);
  editor.value = 'half a na';
  editor.setSelectionRange(4, 4);
  editor.fire('input');

  main.accounts = [account('a1', { active: false }), account('a2', { active: true })];
  await minute();
  const again = rows()[1].querySelector('input');
  assert.ok(document.activeElement === again, 'the name box has the focus');
  assert.deepEqual([again.value, again.selectionStart], ['half a na', 4]);

  const token = root.querySelector('#claude-accounts-token');
  token.focus();
  main.accounts = [account('a1'), account('a2')];
  await minute();
  assert.ok(document.activeElement === token, 'the token box keeps the focus');
}));
