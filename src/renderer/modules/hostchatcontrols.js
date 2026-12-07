// ============================================================================
// LunaCore - phone session chip + panel (renderer)
// ----------------------------------------------------------------------------
// A chat session started from the phone shows as a read-only tab. PC first:
// the phone chip in the palette bar (index.html #phone-open) opens a small
// panel anchored under it with that session's pending tool approvals
// (Allow / Deny / Always), a message box (Send) and Interrupt / End -
// everything the phone's chat view can do. Main checks every call
// (src/hostchatipc.js); "Always" asks natively. Painted with textContent only.
//
// The panel drives the active tab when it is a live phone tab, else the last
// live phone tab in tab order, so approvals can be answered from any tab. The
// chip is dim with no live phone session, lit with one, and its badge counts
// the approvals waiting (hidden at 0). Escape, the close button, a click
// outside or the chip again close the panel.
//
// Mounted once by the `terminal` widget (modules/terminal.js).
// ============================================================================

'use strict';

import { t } from './util.js';
import { onLangChange } from './bus.js';

const MAX_TEXT = 20000;
const PANEL_GAP_PX = 8;
const PULSE_CLASS = 'is-bumped';

/**
 * The phone tab the panel drives: the active tab when it is a live read-only
 * phone session, else the last live one in tab order, else null (tested).
 * @param {{sessions?:object[], activeSessionId?:string}|null} payload
 * @returns {string|null}
 */
export function phoneTabOf(payload) {
  const list = payload && Array.isArray(payload.sessions) ? payload.sessions : [];
  const live = list.filter((s) => s && s.readOnly === true && s.alive !== false);
  const active = live.find((s) => s.id === payload.activeSessionId);
  if (active) return active.id;
  return live.length ? live[live.length - 1].id : null;
}

function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
}

function button(cls, text) {
  const b = el('button', cls, text);
  b.type = 'button';
  return b;
}

function errorText(reason) {
  const key = `hostchat.err.${typeof reason === 'string' && /^[a-z-]{1,30}$/.test(reason) ? reason : 'failed'}`;
  const text = t(key);
  return text === key ? t('hostchat.err.failed') : text;
}

const motionAllowed = () =>
  !window.matchMedia('(prefers-reduced-motion: reduce)').matches && document.documentElement.dataset.motion !== 'off';

/** The panel DOM: built once, so a repaint never wipes text being typed. */
function buildPanel() {
  const panel = el('section', 'hostchat-controls');
  panel.id = 'phone-panel';
  panel.hidden = true;
  panel.tabIndex = -1;
  const head = el('div', 'hostchat-controls__head');
  const title = el('h2', 'hostchat-controls__title', t('hostchat.title'));
  title.id = 'phone-panel-title';
  panel.setAttribute('aria-labelledby', title.id);
  const closeBtn = button('hostchat-controls__close', '✕');
  head.append(title, closeBtn);
  const empty = el('p', 'hint hostchat-controls__empty', t('hostchat.none'));
  const cardsBox = el('div', 'hostchat-controls__cards');
  const form = el('form', 'hostchat-controls__row');
  form.noValidate = true;
  const input = el('input', 'mc-input');
  input.maxLength = MAX_TEXT;
  input.autocomplete = 'off';
  const sendBtn = el('button', 'pad-send', t('hostchat.send'));
  sendBtn.type = 'submit';
  const stopBtn = button('pad-send', t('hostchat.interrupt'));
  const endBtn = button('pad-send hostchat-controls__end', t('hostchat.end'));
  form.append(input, sendBtn, stopBtn, endBtn);
  const msg = el('span', 'termcustom__hint');
  msg.setAttribute('role', 'status');
  panel.append(head, empty, cardsBox, form, msg);
  document.body.append(panel);
  return { panel, title, closeBtn, empty, cardsBox, form, input, sendBtn, stopBtn, endBtn, msg };
}

/** Called once by the `terminal` widget's mount() - see modules/terminal.js. */
export function mountPhoneChip(root) {
  const chip = root.querySelector('#phone-open');
  const badge = root.querySelector('#phone-count');
  const api = window.lunacore;
  if (!chip || !badge || !api || typeof api.hostChatPending !== 'function') return;
  // Mounted once; a second call would duplicate the panel and every listener.
  if (document.getElementById('phone-panel')) return;
  const ui = buildPanel();
  chip.setAttribute('aria-controls', ui.panel.id);

  let tabId = null;
  let seq = 0;
  let busy = false;
  let note = '';
  // True while `note` is a failed refresh's, which the next good refresh clears.
  let noteFromRefresh = false;
  let items = [];
  let shownCount = 0;
  let pushed = false;

  const isOpen = () => !ui.panel.hidden;

  function labelChip() {
    const text = shownCount ? t('hostchat.chip.count', { n: shownCount }) : t('hostchat.chip.label');
    chip.setAttribute('aria-label', text);
    chip.classList.toggle('is-live', !!tabId);
  }

  function paintBadge(count) {
    badge.textContent = count > 99 ? '99+' : String(count);
    badge.hidden = count === 0;
    if (count > shownCount && motionAllowed()) {
      badge.classList.remove(PULSE_CLASS);
      // Force a reflow so the one-shot animation can run again.
      void badge.offsetWidth;
      badge.classList.add(PULSE_CLASS);
    }
    shownCount = count;
    labelChip();
  }

  function cardRow(card) {
    const row = el('div', 'hostchat-controls__card');
    row.append(el('span', 'hostchat-controls__tool', card.tool || '?'), el('span', 'hostchat-controls__summary', card.summary || ''));
    if (card.preview) row.append(el('pre', 'hostchat-controls__preview', card.preview));
    const actions = el('div', 'hostchat-controls__row');
    for (const decision of ['allow', 'deny', 'always']) {
      const b = button('pad-send', t(`hostchat.${decision}`));
      b.addEventListener('click', () => call(() => api.hostChatApprove(tabId, card.requestId, decision)));
      actions.append(b);
    }
    row.append(actions);
    return row;
  }

  function paintPanel() {
    const live = !!tabId;
    ui.empty.hidden = live;
    ui.cardsBox.hidden = !live;
    ui.form.hidden = !live;
    ui.cardsBox.replaceChildren(...(live ? items.map(cardRow) : []));
    ui.msg.textContent = note;
    ui.msg.classList.toggle('is-bad', !!note);
    for (const b of ui.panel.querySelectorAll('.hostchat-controls__cards button, form button, form input')) b.disabled = busy;
  }

  async function refresh() {
    const mine = ++seq;
    let next = [];
    let failed = false;
    if (tabId) {
      try {
        const res = await api.hostChatPending(tabId);
        if (res && res.ok && Array.isArray(res.items)) next = res.items;
      } catch {
        failed = true;
      }
    }
    if (mine !== seq) return;
    if (failed && !note) {
      // Say so; Send / Interrupt / End still work without the list. An
      // action's own, more specific error is never overwritten.
      note = errorText('failed');
      noteFromRefresh = true;
    } else if (!failed && noteFromRefresh) {
      note = '';
      noteFromRefresh = false;
    }
    items = next;
    paintBadge(items.length);
    if (isOpen()) paintPanel();
  }

  /** One action; `onOk` runs only when main accepted it (e.g. clear the sent message). */
  async function call(fn, onOk) {
    if (busy || !tabId) return;
    busy = true;
    note = '';
    noteFromRefresh = false;
    paintPanel();
    try {
      const res = await fn();
      if (!res || !res.ok) note = errorText(res && res.reason);
      else if (onOk) onOk();
    } catch {
      note = errorText('failed');
    } finally {
      busy = false;
      await refresh();
      keepFocusInPanel();
    }
  }

  /**
   * Disabling the clicked button (busy) or repainting the cards drops focus
   * to <body>; put it back in the panel so Escape and Tab still work.
   */
  function keepFocusInPanel() {
    if (!isOpen() || ui.panel.contains(document.activeElement)) return;
    if (document.activeElement && document.activeElement !== document.body) return;
    (tabId && !ui.form.hidden ? ui.input : ui.panel).focus();
  }

  function place() {
    const r = chip.getBoundingClientRect();
    ui.panel.style.top = `${Math.round(r.bottom + PANEL_GAP_PX)}px`;
    ui.panel.style.right = `${Math.max(PANEL_GAP_PX, Math.round(window.innerWidth - r.right))}px`;
  }

  function open() {
    place();
    ui.panel.hidden = false;
    chip.setAttribute('aria-expanded', 'true');
    paintPanel();
    refresh();
    (tabId ? ui.input : ui.panel).focus();
  }

  function close({ refocus = false } = {}) {
    if (!isOpen()) return;
    ui.panel.hidden = true;
    chip.setAttribute('aria-expanded', 'false');
    if (refocus) chip.focus();
  }

  function setTab(next) {
    if (next === tabId) return;
    tabId = next;
    note = '';
    noteFromRefresh = false;
    // Another phone session: its own (empty) message box, and no cards of the
    // old one while the new list loads.
    ui.input.value = '';
    items = [];
    if (isOpen()) paintPanel();
    refresh();
  }

  ui.form.addEventListener('submit', (e) => {
    e.preventDefault();
    const text = ui.input.value.trim();
    if (!text) return;
    call(() => api.hostChatSend(tabId, text), () => { ui.input.value = ''; });
  });
  ui.stopBtn.addEventListener('click', () => call(() => api.hostChatInterrupt(tabId)));
  ui.endBtn.addEventListener('click', () => call(() => api.hostChatEnd(tabId)));
  ui.closeBtn.addEventListener('click', () => close({ refocus: true }));
  // On the document, not the panel: focus can sit on <body> for a moment
  // after an action. Focus inside some other surface (a modal on top) keeps
  // its own Escape.
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || !isOpen()) return;
    const at = document.activeElement;
    if (at && at !== document.body && !ui.panel.contains(at) && at !== chip) return;
    e.stopPropagation();
    close({ refocus: true });
  }, true);
  chip.addEventListener('click', () => (isOpen() ? close() : open()));
  document.addEventListener('pointerdown', (e) => {
    if (isOpen() && !ui.panel.contains(e.target) && !chip.contains(e.target)) close();
  }, true);
  window.addEventListener('resize', () => { if (isOpen()) place(); });
  badge.addEventListener('animationend', () => badge.classList.remove(PULSE_CLASS));

  function paintStatic() {
    ui.title.textContent = t('hostchat.title');
    ui.closeBtn.setAttribute('aria-label', t('hostchat.close'));
    ui.empty.textContent = t('hostchat.none');
    ui.input.placeholder = t('hostchat.ph');
    ui.sendBtn.textContent = t('hostchat.send');
    ui.stopBtn.textContent = t('hostchat.interrupt');
    ui.endBtn.textContent = t('hostchat.end');
    chip.title = t('hostchat.chip.title');
    labelChip();
    if (isOpen()) paintPanel();
  }
  onLangChange(paintStatic);
  paintStatic();

  api.onSessions((payload) => {
    pushed = true;
    setTab(phoneTabOf(payload));
  });
  if (typeof api.onHostChatEvent === 'function') {
    api.onHostChatEvent((payload) => {
      if (payload && payload.tabId === tabId) refresh();
    });
  }
  // Seed from the current list: a phone tab opened before this mount still counts.
  if (typeof api.getSessions === 'function') {
    Promise.resolve()
      .then(() => api.getSessions())
      .then((payload) => {
        // A sessions:update push that landed first is newer than this answer.
        if (!pushed) setTab(phoneTabOf(payload));
      })
      .catch(() => {
        // Nothing to seed from; the next sessions:update push sets the tab.
      });
  }
}
