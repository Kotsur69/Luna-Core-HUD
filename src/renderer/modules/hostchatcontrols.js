// ============================================================================
// LunaCore - controls for a phone-started chat session's tab (renderer)
// ----------------------------------------------------------------------------
// A session started from the phone shows as a read-only tab. PC first: while
// such a tab is active, a strip under it shows the session's pending tool
// approvals (Allow / Deny / Always), a message box (Send) and Interrupt / End
// - everything the phone's chat view can do. Main checks every call
// (src/hostchatipc.js); "Always" asks natively. Painted with textContent only.
// Self-starting: imported once by renderer.js.
// ============================================================================

'use strict';

import { t } from './util.js';

const MAX_TEXT = 20000;

/** The active tab if it is a live phone session's tab, else null (tested). */
export function phoneTabOf(payload) {
  const list = payload && Array.isArray(payload.sessions) ? payload.sessions : [];
  const active = list.find((s) => s && s.id === payload.activeSessionId);
  return active && active.readOnly === true && active.alive !== false ? active.id : null;
}

function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
}

function errorText(reason) {
  const key = `hostchat.err.${typeof reason === 'string' && /^[a-z-]{1,30}$/.test(reason) ? reason : 'failed'}`;
  const text = t(key);
  return text === key ? t('hostchat.err.failed') : text;
}

function start() {
  if (!window.lunacore || typeof window.lunacore.hostChatPending !== 'function') return;
  const strip = el('section', 'hostchat-controls');
  strip.hidden = true;
  strip.setAttribute('aria-label', t('hostchat.title'));
  document.body.append(strip);

  let tabId = null;
  let seq = 0;
  let busy = false;
  let note = '';

  // The message box is built once: approval and status events repaint only the
  // cards and the note, so text being typed is never wiped.
  const title = el('div', 'hostchat-controls__title', t('hostchat.title'));
  const cardsBox = el('div', 'hostchat-controls__cards');
  const form = el('form', 'hostchat-controls__row');
  form.noValidate = true;
  const input = el('input', 'mc-input');
  input.maxLength = MAX_TEXT;
  input.autocomplete = 'off';
  input.placeholder = t('hostchat.ph');
  const sendBtn = el('button', 'pad-send', t('hostchat.send'));
  sendBtn.type = 'submit';
  const stopBtn = el('button', 'pad-send', t('hostchat.interrupt'));
  stopBtn.type = 'button';
  const endBtn = el('button', 'pad-send', t('hostchat.end'));
  endBtn.type = 'button';
  form.append(input, sendBtn, stopBtn, endBtn);
  const msg = el('span', 'termcustom__hint');
  msg.setAttribute('role', 'status');
  strip.append(title, cardsBox, form, msg);

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const text = input.value.trim();
    if (!text) return;
    call(() => window.lunacore.hostChatSend(tabId, text), () => { input.value = ''; });
  });
  stopBtn.addEventListener('click', () => call(() => window.lunacore.hostChatInterrupt(tabId)));
  endBtn.addEventListener('click', () => call(() => window.lunacore.hostChatEnd(tabId)));

  /** One action; `onOk` runs only when main accepted it (e.g. clear the sent message). */
  async function call(fn, onOk) {
    if (busy) return;
    busy = true;
    note = '';
    paintBusy();
    try {
      const res = await fn();
      if (!res || !res.ok) note = errorText(res && res.reason);
      else if (onOk) onOk();
    } catch {
      note = errorText('failed');
    } finally {
      busy = false;
      refresh();
    }
  }

  function paintBusy() {
    for (const b of strip.querySelectorAll('button, input')) b.disabled = busy;
  }

  function cardRow(card) {
    const row = el('div', 'hostchat-controls__card');
    row.append(el('span', 'hostchat-controls__tool', card.tool || '?'), el('span', 'hostchat-controls__summary', card.summary || ''));
    if (card.preview) row.append(el('pre', 'hostchat-controls__preview', card.preview));
    const actions = el('div', 'hostchat-controls__row');
    for (const decision of ['allow', 'deny', 'always']) {
      const b = el('button', 'pad-send', t(`hostchat.${decision}`));
      b.type = 'button';
      b.addEventListener('click', () => call(() => window.lunacore.hostChatApprove(tabId, card.requestId, decision)));
      actions.append(b);
    }
    row.append(actions);
    return row;
  }

  function paint(items) {
    cardsBox.replaceChildren(...items.map(cardRow));
    msg.textContent = note;
    msg.classList.toggle('is-bad', !!note);
    paintBusy();
  }

  async function refresh() {
    const mine = ++seq;
    if (!tabId) {
      strip.hidden = true;
      return;
    }
    let items = [];
    try {
      const res = await window.lunacore.hostChatPending(tabId);
      if (res && res.ok && Array.isArray(res.items)) items = res.items;
    } catch {
      // The strip still offers Send / Interrupt / End.
    }
    if (mine !== seq || !tabId) return;
    strip.hidden = false;
    paint(items);
  }

  window.lunacore.onSessions((payload) => {
    const next = phoneTabOf(payload);
    if (next === tabId) return;
    tabId = next;
    note = '';
    // Another phone tab: its own (empty) message box.
    input.value = '';
    refresh();
  });
  if (typeof window.lunacore.onHostChatEvent === 'function') {
    window.lunacore.onHostChatEvent((payload) => {
      if (payload && payload.tabId === tabId) refresh();
    });
  }
}

if (typeof window !== 'undefined' && typeof document !== 'undefined') start();
