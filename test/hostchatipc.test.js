// ============================================================================
// Phone-started chat sessions controlled from the HUD (src/hostchatipc.js,
// src/hostchattabs.js sessionForTab / chat / onControl, src/hostchat.js
// pending / pendingCard). PC first: approve, send, interrupt and end.
// ============================================================================

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const H = require('../src/hostchatipc');
const { createHostChatTabs } = require('../src/hostchattabs');

const SESSION = '11111111-2222-3333-4444-555555555555';
const OTHER = '99999999-2222-3333-4444-555555555555';
const CARD = { requestId: 'req-1', tool: 'Bash', summary: 'npm test', preview: 'npm test' };

function fakeIpc() {
  const handlers = {};
  return { handle: (ch, fn) => (handlers[ch] = fn), invoke: (ch, arg, event = {}) => handlers[ch](event, arg), channels: () => Object.keys(handlers).sort() };
}

/** A hostchat double: one live session per id with its pending cards. */
function fakeChat() {
  const calls = [];
  const pending = new Map([[SESSION, [{ ...CARD }]], [OTHER, [{ ...CARD, requestId: 'req-other' }]]]);
  return {
    calls,
    pending: (id) => (pending.has(id) ? pending.get(id).map((c) => ({ ...c })) : null),
    pendingCard: (rid) => {
      for (const list of pending.values()) for (const c of list) if (c.requestId === rid) return { ...c };
      return null;
    },
    handlers: {
      'chat.approve': async (p) => (calls.push(['approve', p]), { status: 'answered' }),
      'chat.send': async (p) => (calls.push(['send', p]), { status: 'sent' }),
      'chat.interrupt': async (p) => (calls.push(['interrupt', p]), { status: 'interrupting' }),
      'chat.end': async (p) => (calls.push(['end', p]), { status: 'refused: no session' }),
    },
  };
}

function setup({ trusted = true, confirm = true } = {}) {
  const ipc = fakeIpc();
  const chat = fakeChat();
  const asked = [];
  const tabs = { sessionForTab: (tab) => ({ s1: SESSION, s2: OTHER }[tab] || null), chat: () => chat };
  H.registerHostChatIpc({ ipcMain: ipc, tabs, isTrustedSender: () => trusted, confirmAlways: async (c) => (asked.push(c), confirm) });
  return { ipc, chat, asked };
}

test('pending: the cards of the tab\'s own phone session; an unknown tab is gone', async () => {
  const { ipc } = setup();
  assert.deepEqual(await ipc.invoke('hostChat:pending', { tabId: 's1' }), { ok: true, items: [CARD] });
  assert.deepEqual(await ipc.invoke('hostChat:pending', { tabId: 's9' }), { ok: false, reason: 'gone' });
  assert.deepEqual(await ipc.invoke('hostChat:pending', { tabId: '../x' }), { ok: false, reason: 'bad-request' });
});

test('approve: main answers with the host\'s own card, never one the renderer sends', async () => {
  const { ipc, chat } = setup();
  assert.deepEqual(await ipc.invoke('hostChat:approve', { tabId: 's1', requestId: 'req-1', decision: 'allow' }), { ok: true });
  assert.deepEqual(chat.calls[0], ['approve', { requestId: 'req-1', decision: 'allow', card: CARD }]);
  // A card field from the renderer is an extra key: refused.
  assert.deepEqual(await ipc.invoke('hostChat:approve', { tabId: 's1', requestId: 'req-1', decision: 'allow', card: { tool: 'x' } }), { ok: false, reason: 'bad-request' });
  assert.deepEqual(await ipc.invoke('hostChat:approve', { tabId: 's1', requestId: 'req-1', decision: 'yes' }), { ok: false, reason: 'bad-request' });
});

test('approve: a request of ANOTHER session cannot be answered through this tab', async () => {
  const { ipc, chat } = setup();
  assert.deepEqual(await ipc.invoke('hostChat:approve', { tabId: 's1', requestId: 'req-other', decision: 'allow' }), { ok: false, reason: 'gone' });
  assert.equal(chat.calls.length, 0);
});

test('approve: "always" asks natively; a no answers nothing', async () => {
  const no = setup({ confirm: false });
  assert.deepEqual(await no.ipc.invoke('hostChat:approve', { tabId: 's1', requestId: 'req-1', decision: 'always' }), { ok: false, reason: 'declined' });
  assert.deepEqual(no.asked, [{ tool: 'Bash', summary: 'npm test' }]);
  assert.equal(no.chat.calls.length, 0);
  const yes = setup({ confirm: true });
  assert.deepEqual(await yes.ipc.invoke('hostChat:approve', { tabId: 's1', requestId: 'req-1', decision: 'always' }), { ok: true });
  // allow / deny never ask.
  assert.equal((await yes.ipc.invoke('hostChat:approve', { tabId: 's1', requestId: 'req-1', decision: 'deny' })).ok, true);
  assert.equal(yes.asked.length, 1);
});

test('send / interrupt / end reach the tab\'s session; statuses map to ok or a known reason', async () => {
  const { ipc, chat } = setup();
  assert.deepEqual(await ipc.invoke('hostChat:send', { tabId: 's1', text: 'run the tests' }), { ok: true });
  assert.deepEqual(chat.calls.at(-1), ['send', { sessionId: SESSION, text: 'run the tests' }]);
  assert.deepEqual(await ipc.invoke('hostChat:send', { tabId: 's1', text: '   ' }), { ok: false, reason: 'bad-request' });
  assert.deepEqual(await ipc.invoke('hostChat:interrupt', { tabId: 's1' }), { ok: true });
  assert.deepEqual(await ipc.invoke('hostChat:end', { tabId: 's1' }), { ok: false, reason: 'gone' });
});

test('only the main window may call', async () => {
  const { ipc, chat } = setup({ trusted: false });
  for (const [ch, arg] of [['hostChat:pending', { tabId: 's1' }], ['hostChat:send', { tabId: 's1', text: 'hi' }], ['hostChat:approve', { tabId: 's1', requestId: 'req-1', decision: 'allow' }]]) {
    assert.deepEqual(await ipc.invoke(ch, arg), { ok: false, reason: 'untrusted' }, ch);
  }
  assert.equal(chat.calls.length, 0);
});

test('hostchattabs: maps a HUD tab to its phone session, exposes the attached chat, tells main on approvals', () => {
  const controls = [];
  let n = 0;
  const tabs = createHostChatTabs({ open: () => `s${++n}`, isOpen: () => true, write: () => {}, end: () => {}, onControl: (id) => controls.push(id) });
  let listener = null;
  const chat = { onEvent: (fn) => ((listener = fn), () => { listener = null; }) };
  assert.equal(tabs.chat(), null);
  const detach = tabs.attach(chat);
  assert.equal(tabs.chat(), chat);
  listener(SESSION, 'prompt', { text: 'hi' }, { name: 'repo' });
  assert.equal(tabs.sessionForTab('s1'), SESSION);
  assert.equal(tabs.sessionForTab('s2'), null);
  listener(SESSION, 'permission', CARD, { name: 'repo' });
  assert.deepEqual(controls, ['s1'], 'only approval / status events ping the controls');
  detach();
  assert.equal(tabs.chat(), null);
});
