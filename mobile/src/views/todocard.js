// ============================================================================
// LunaCore phone - one to-do card: the list row and its sheet
// ----------------------------------------------------------------------------
// The row holds what a phone has room for: the check, the text at full width
// and one line of chips. Everything else (all tags, details, acceptance,
// Steer, Manual, Delete) sits in a bottom sheet one tap away.
// ============================================================================

import { h, icon, ICONS } from '../dom.js';
import { t } from '../i18n.js';
import { hasTag, rowTags, STEER_TAG } from '../todomodel.js';

const chip = (text, kind) => h('span', { class: `todo-chip is-${kind}` }, text);

/**
 * The state a tap asks for, never "flip": the card may have changed since it
 * was drawn (todomodel.cardChange).
 * @typedef {{done?: boolean, steer?: boolean, manual?: boolean, deleted?: true}} Want
 */

/**
 * The card sheet. Every action closes it first: the list behind re-renders.
 * It also closes when the page changes under it (a back swipe, a notification).
 * @param {object} item
 * @param {(want: Want) => void} set
 */
export function openCard(item, set) {
  const app = document.getElementById('app');
  let root = null;
  const close = () => {
    document.removeEventListener('keydown', onKey);
    window.removeEventListener('hashchange', close);
    root.remove();
    app.inert = false;
    // The row may have been drawn again meanwhile: find it by the card's id.
    app.querySelector(`.todo[data-at="${item.at}"] .todo-open`)?.focus({ preventScroll: true });
  };
  const onKey = (e) => {
    if (e.key === 'Escape') close();
  };
  const run = (want) => () => {
    close();
    set(want);
  };
  const remove = () => {
    // Asked while the sheet is still open: Cancel leaves Mati where he was.
    if (confirm(t('confirmDelete'))) run({ deleted: true })();
  };
  const manual = item.manual === true;
  const steer = hasTag(item, STEER_TAG);
  const tags = (item.tags || []).filter((tag) => tag !== STEER_TAG);
  const acceptance = item.acceptance || [];
  // The label says what the tap does ("Remove steer"), so there is no aria-pressed to contradict it.
  const toggle = (on, label, paths, kind) =>
    h('button', { class: `btn card-toggle is-${kind}${on ? ' is-on' : ''}`, type: 'button', onclick: run({ [kind]: !on }) }, icon(paths), h('span', {}, label));

  const closeBtn = h('button', { class: 'icon-btn', type: 'button', 'aria-label': t('close'), onclick: close }, icon(ICONS.close));
  root = h(
    'div',
    { class: 'sheet-wrap' },
    h('div', { class: 'sheet-scrim', onclick: close }),
    h(
      'div',
      { class: 'sheet card-sheet', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'card-title', tabindex: '-1' },
      h('div', { class: 'card-sheet-head' }, h('h2', { class: 'card-title', id: 'card-title' }, item.text), closeBtn),
      h(
        'div',
        { class: 'card-sheet-body stack-sm' },
        tags.length || item.size ? h('div', { class: 'todo-meta' }, item.size ? chip(item.size, 'size') : null, tags.map((tag) => chip(`#${tag}`, 'tag'))) : null,
        h('p', { class: item.details ? 'prose mem-body' : 'hint' }, item.details || t('todoNoDetails')),
        acceptance.length ? h('h3', { class: 'section-title' }, t('todoAcceptance')) : null,
        acceptance.length ? h('ul', { class: 'bullets' }, acceptance.map((line) => h('li', {}, line))) : null,
      ),
      h(
        'div',
        { class: 'card-sheet-foot stack-sm' },
        toggle(steer, t(steer ? 'steerOff' : 'steerOn'), ICONS.compass, 'steer'),
        toggle(manual, t(manual ? 'manualOff' : 'manualOn'), ICONS.hand, 'manual'),
        h(
          'div',
          { class: 'sheet-actions' },
          h('button', { class: 'btn btn-danger', type: 'button', onclick: remove }, icon(ICONS.trash), t('delete')),
          h('button', { class: 'btn btn-primary', type: 'button', onclick: run({ done: !item.done }) }, t(item.done ? 'todoMarkOpen' : 'todoMarkDone')),
        ),
      ),
    ),
  );
  document.addEventListener('keydown', onKey);
  window.addEventListener('hashchange', close);
  app.inert = true;
  document.body.append(root);
  root.querySelector('.card-sheet').focus();
}

/**
 * The list row: the check ticks it, the rest opens the sheet.
 * @param {object} item
 * @param {(want: Want) => void} set
 */
export function todoRow(item, set) {
  const manual = item.manual === true;
  const steer = hasTag(item, STEER_TAG);
  const { shown, more } = rowTags(item);
  const chips = [
    steer ? chip(t('steer'), 'steer') : null,
    manual ? chip(t('manual'), 'manual') : null,
    item.size ? chip(item.size, 'size') : null,
    ...shown.map((tag) => chip(`#${tag}`, 'tag')),
    more ? chip(`+${more}`, 'tag') : null,
  ].filter(Boolean);
  return h(
    'li',
    { class: `todo${item.done ? ' is-done' : ''}${manual ? ' is-manual' : ''}${steer ? ' is-steer' : ''}`, 'data-at': item.at },
    h(
      'button',
      { class: 'todo-check', type: 'button', role: 'checkbox', 'aria-checked': String(item.done), 'aria-label': item.text, onclick: () => set({ done: !item.done }) },
      h('span', { class: 'box' }, item.done ? icon(ICONS.check) : null),
    ),
    h(
      'button',
      { class: 'todo-open', type: 'button', 'aria-haspopup': 'dialog', onclick: () => openCard(item, set) },
      h('span', { class: 'todo-text' }, item.text),
      chips.length ? h('span', { class: 'todo-meta' }, chips) : null,
    ),
  );
}
