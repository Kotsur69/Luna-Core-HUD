// ============================================================================
// LunaCore - memory inbox window (renderer)
// ----------------------------------------------------------------------------
// docs/untouched_docs/rag-stylememory.md, phase 4. The memories capture
// proposed from finished sessions wait here (src/memoryinbox.js through
// src/memoryipc.js). Per entry: approve (it joins the project card), edit the
// title and text, make a project entry global, make a to-do card of it
// (memorytodoform.js), or reject (it is deleted on every PC). Capture never files a memory as global by itself: only the
// 'Make global' button here does (security review of 2026-11-11).
//
// Entries come highest final score first (usefulness, approval and this PC's
// reads; unknown last; src/memoryinbox.js listInbox). The score is shown,
// never acted on.
//
// The Graveyard tab lists the candidates capture dropped under the usefulness
// floor (src/memorygraveyard.js, local only): restore one to the inbox, or delete it.
//
// Opened from the notification hub item "N memories to review"
// (hubpanel.js openMemoryInbox). A memory is named to main only by its key.
// Memory text is free text from a model: textContent only, never markup.
// ============================================================================

'use strict';

import { t } from './util.js';
import { createTallOverlay } from './talloverlay.js';
import { COMMANDS, keyCommand, typingIn, moveSelection, keepSelection } from './memoryinboxkeys.js';
import { autoSection, RECALL_SWITCH } from './memoryautopanel.js';
import { finalOf, conflictEntry, memoriesPanel, scanStartKey, mergeDraft, scoreNote, scoreTooltip, recommendNote } from './memorybrain.js';
import { clearHistory } from './memoryhistory.js';
import { createTodoFlow, todoButton, todoReasonKey } from './memorytodoform.js';
import { statsLine, captureLine, searchLine, flagLine, graveLine } from './memoryinboxlines.js';
import { createCheckFlow, checkReasonKey } from './memorycheckview.js';
import { createConsolidateFlow } from './memoryconsolidateview.js';
import { createJudgeFlow } from './memoryjudgeview.js';
import { createOriginDrawer } from './memoryorigin.js';
import { memorySearchBlock } from './memorysearchview.js';

export { statsLine, searchLine, flagLine, graveLine };

/** Characters of a body shown before "show all". */
export const PREVIEW_CHARS = 320;

let overlay = null;
let stopListening = null;
/** Keys with a call in flight: their buttons are disabled. */
const busy = new Set();
/** The key being edited, or null. One at a time, so a repaint cannot lose two drafts. */
let editing = null;
const expanded = new Set();
/** key -> reason of the last failed action, shown on that entry. */
const failed = new Map();
/** Which list shows: 'inbox', 'review', 'all' or 'graveyard'. Null until the first paint picks one. */
let tab = null;
/** The key whose "Retire" waits for a second click, or null. */
let confirming = null;
/** The entry the keyboard acts on (memoryinboxkeys.js), or null; and where it was listed. */
let selected = null;
let selectedIndex = 0;
/** The entries of the list on screen, in order: what the keys move through and act on. */
let shownItems = [];
/** Auto-accept (memoryautopanel.js): a switch call in flight, and the last failure's i18n key. */
let switching = false;
let autoError = null;
/** The project the "All memories" list shows ('' = main picks one). */
let brainProject = '';
/** An i18n key when main refused to start a scan, or null. */
let scanError = null;
/** pair id -> the merge form's start {title, body, fallback} after "Draft canonical merge"; the pair being drafted, or null. */
const mergeDrafts = new Map();
let draftingPair = null;
/** Bumped by every draft and by closing the window: an answer for an older ticket is dropped. */
let draftSeq = 0;

/** What the to-do and check flows use of the window. Their open forms hold `editing`, so every draft lock applies. */
const flowHooks = {
  actResult: (...args) => actResult(...args),
  call: (...args) => call(...args),
  failureOf: (key) => failed.get(key),
  clearFailure: (key) => failed.delete(key),
  reasonKey: (reason) => reasonKey(reason),
  load: (key) => load(key),
  getEditing: () => editing,
  setEditing: (key) => void (editing = key),
};
/** "Make a to-do" (memorytodoform.js) and "Check if still true" (memorycheckview.js). */
const todo = createTodoFlow(flowHooks);
const check = createCheckFlow(flowHooks);
/** The Sleep Pass on the All memories tab (memoryconsolidateview.js). */
const consolidate = createConsolidateFlow(flowHooks);
/** "Let Opus decide" over the inbox (memoryjudgeview.js). */
const judge = createJudgeFlow(flowHooks);
/** The origin-session drawer (C key, memoryorigin.js): read only, beside the inbox and review lists. */
const origin = createOriginDrawer({ call: (...args) => call(...args), onClosed: () => load(selected === null ? undefined : selected) });

const call = (fn, ...args) => Promise.resolve().then(() => window.lunacore[fn](...args)).catch(() => ({ ok: false, reason: 'ipc' }));

function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
}

function button(cls, label, onClick) {
  const b = el('button', cls, label);
  b.type = 'button';
  b.addEventListener('click', onClick);
  return b;
}

/** The phone's rejection chips (mobile/src/memorymodel.js REJECT_REASONS). */
export const REJECT_REASONS = Object.freeze(['too-vague', 'duplicate', 'temporary', 'wrong']);
// memory key -> the reason picked for it, until the card goes away.
const pickedReasons = new Map();

/** The short name of a project key: its last segment, or "global". */
export const projectLabel = (project) => String(project || '').split('/').pop() || '';

/** A body cut for the list. @returns {{text: string, cut: boolean}} */
export function preview(body, max = PREVIEW_CHARS) {
  const text = String(body || '');
  return text.length > max ? { text: `${text.slice(0, max).trimEnd()} ...`, cut: true } : { text, cut: false };
}

/** The i18n key of a failed action's reason. */
export function reasonKey(reason) {
  const ownKey = todoReasonKey(reason) || checkReasonKey(reason);
  if (ownKey) return ownKey;
  if (['not-found', 'not-pending', 'not-confirmed', 'not-flagged', 'not-conflict', 'not-archived'].includes(reason)) return 'mem.inbox.err.gone';
  if (['empty-body', 'bad-title', 'body-too-long', 'record-too-big', 'bad-edits'].includes(reason)) return 'mem.inbox.err.text';
  return 'mem.inbox.err.failed';
}

function field(labelKey, control) {
  const label = el('label', 'ui-field');
  label.append(el('span', 'ui-field__label', t(labelKey)), control);
  return label;
}

/**
 * The edit form of a waiting entry, or of a merge draft (conflictItem).
 * @param {{key: string, title: string, body: string}} item key = what busy, failed and editing name
 * @param {(title: string, body: string) => Promise<boolean>} [onSave] defaults to correcting the entry
 */
function editForm(item, onSave = (title, body) => act(item.key, 'memoryInboxUpdate', item.key, { title, body })) {
  const form = el('form', 'mem-inbox__form');
  const title = el('input', 'mem-inbox__input');
  title.type = 'text';
  title.value = item.title;
  title.maxLength = 200;
  const body = el('textarea', 'mem-inbox__input mem-inbox__text');
  body.value = item.body;
  body.rows = 8;
  body.maxLength = 5000;
  const save = el('button', 'port-btn mem-inbox__btn', t('mem.inbox.save'));
  save.type = 'submit';
  const cancel = button('port-btn mem-inbox__btn', t('mem.inbox.cancel'), () => {
    editing = null;
    load(item.key);
  });
  const row = el('div', 'mem-inbox__actions');
  row.append(save, cancel);
  const problem = el('p', 'hint is-fail');
  problem.setAttribute('role', 'alert');
  problem.hidden = true;
  form.append(field('mem.inbox.field.title', title), field('mem.inbox.field.body', body), problem, row);
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    save.disabled = true;
    onSave(title.value, body.value).then((ok) => {
      if (ok) {
        editing = null;
        load(item.key);
        return;
      }
      // A refused save keeps the form: a repaint would throw the typed text away.
      problem.textContent = t(reasonKey(failed.get(item.key)));
      problem.hidden = false;
      failed.delete(item.key);
      save.disabled = false;
    });
  });
  // Focus lands in the form once it is in the document.
  queueMicrotask(() => title.focus());
  return form;
}

/** Whether an entry is filed under `global` (it would reach every project's card). */
export const isGlobal = (item) => item.project === 'global';

/**
 * The notes under an entry, as [text, modifier]: modifier '' or a mem-inbox__note--* suffix.
 * @returns {[string, string][]}
 */
export function noteLines(item) {
  const lines = [];
  if (isGlobal(item)) lines.push([t('mem.inbox.globalNote'), 'global']);
  else if (item.suggestedGlobal) lines.push([t('mem.inbox.suggestedGlobal'), '']);
  if (item.outside > 0) lines.push([t('mem.inbox.outside', { count: item.outside }), 'warn']);
  for (const old of item.supersedes) lines.push([t('mem.inbox.replaces', { title: old.title }), '']);
  if (item.similar) lines.push([t('mem.inbox.similar', { title: item.similar.title }), '']);
  if (item.duplicates) lines.push([t('mem.inbox.duplicates', { count: item.duplicates }), '']);
  return lines;
}

/** The score chip of an entry: "Score 74" (its final score, main computes it), or the unknown form. */
export function scoreLabel(item) {
  const final = finalOf(item);
  if (final) return t('mem.inbox.score', { score: final.score });
  const pct = item && Number.isInteger(item.usefulness) ? item.usefulness : null;
  return pct === null ? t('mem.inbox.usefulnessUnknown') : t('mem.inbox.usefulness', { pct });
}

function scoreChip(item) {
  const chip = el('span', 'mem-inbox__score', scoreLabel(item));
  // The weights, then this entry's own parts, boost and penalties in words.
  chip.title = [t('mem.inbox.usefulnessHint'), scoreTooltip(item)].filter(Boolean).join('\n');
  return chip;
}

function notes(item) {
  return noteLines(item).map(([line, mod]) => el('p', mod ? `mem-inbox__note mem-inbox__note--${mod}` : 'mem-inbox__note', line));
}

/** A list entry: focusable by the keyboard selection, marked when selected. */
function cardFor(item) {
  const card = el('li', item.key === selected ? 'mem-inbox__item is-selected' : 'mem-inbox__item');
  card.dataset.key = item.key;
  card.tabIndex = -1;
  if (item.key === selected) card.setAttribute('aria-current', 'true');
  return card;
}

function entry(item) {
  const card = cardFor(item);
  const head = el('div', 'mem-inbox__head');
  head.append(el('span', 'mem-inbox__type', item.type), el('span', 'mem-inbox__project', projectLabel(item.project)), scoreChip(item), el('span', 'mem-inbox__date', item.created));
  card.append(head);

  if (editing === item.key) {
    card.append(todo.formOf(item.key) || editForm(item));
  } else {
    const shown = expanded.has(item.key) ? { text: item.body, cut: false } : preview(item.body);
    card.append(el('h3', 'mem-inbox__title', item.title), el('p', 'mem-inbox__body', shown.text));
    if (shown.cut) {
      card.append(
        button('gm-sum__link mem-inbox__more', t('mem.inbox.showAll'), () => {
          expanded.add(item.key);
          load(item.key);
        }),
      );
    }
    const question = judge.note(item.key);
    card.append(...(question ? [el('p', 'mem-inbox__note mem-inbox__note--warn', question)] : []), ...notes(item), scoreNote(item));
    if (item.source) card.append(el('p', 'hint', item.source));
    const off = busy.has(item.key);
    const approve = button('port-btn mem-inbox__btn mem-inbox__btn--approve', t('mem.inbox.approve'), () => decide(item.key, 'memoryInboxApprove'));
    const edit = button('port-btn mem-inbox__btn', t('mem.inbox.edit'), () => {
      todo.reset();
      editing = item.key;
      load();
    });
    // Only a project entry can be made global; a global one already is.
    const global = isGlobal(item) ? null : button('port-btn mem-inbox__btn', t('mem.inbox.makeGlobal'), () => promote(item.key));
    const toTodo = todoButton({ global: isGlobal(item), off, onClick: () => todo.open(item.key) });
    // The destructive action sits apart from the others.
    // The phone's rejection chips, as a picker beside Reject: the reason is logged with the decision.
    const why = el('select', 'mem-inbox__reason');
    why.setAttribute('aria-label', t('mem.inbox.reason'));
    for (const r of ['', ...REJECT_REASONS]) {
      const opt = el('option', '', t(r ? `mem.inbox.reason.${r}` : 'mem.inbox.reason.none'));
      opt.value = r;
      why.append(opt);
    }
    // A picked reason survives a repaint between choosing it and pressing Reject.
    why.value = pickedReasons.get(item.key) || '';
    why.addEventListener('change', () => pickedReasons.set(item.key, why.value));
    const reject = button('port-btn port-btn--kill mem-inbox__btn mem-inbox__btn--reject', t('mem.inbox.reject'), () => decide(item.key, 'memoryInboxReject', item.key, why.value || undefined));
    const buttons = [approve, edit, ...(global ? [global] : []), toTodo, why, reject];
    for (const b of buttons) b.disabled = off;
    const actions = el('div', 'mem-inbox__actions');
    actions.append(...buttons);
    card.append(actions);
  }
  if (failed.has(item.key)) {
    const err = el('p', 'hint is-fail', t(reasonKey(failed.get(item.key))));
    err.setAttribute('role', 'alert');
    card.append(err);
  }
  return card;
}

/** One confirmed memory that needs a look: still true, or retire (asked twice). */
function reviewEntry(item) {
  const card = cardFor(item);
  const head = el('div', 'mem-inbox__head');
  head.append(el('span', 'mem-inbox__type', item.type), el('span', 'mem-inbox__project', projectLabel(item.project)), el('span', 'mem-inbox__date', item.last_verified || item.created));
  const shown = expanded.has(item.key) ? { text: item.body, cut: false } : preview(item.body);
  card.append(head, el('h3', 'mem-inbox__title', item.title), el('p', 'mem-inbox__body', shown.text));
  if (shown.cut) {
    card.append(
      button('gm-sum__link mem-inbox__more', t('mem.inbox.showAll'), () => {
        expanded.add(item.key);
        load(item.key);
      }),
    );
  }
  // A 'checked' flag is drawn as the check's badge (memorycheckview.js), with its evidence.
  const flags = item.flags.filter((flag) => flag.kind !== 'checked').map((flag) => el('p', 'mem-inbox__note', flagLine(flag)));
  const badge = check.badge(item);
  // What this PC's use recommends: keep (read often) or retire (idle and never read).
  const recommend = recommendNote(item);
  card.append(...flags, ...(badge ? [badge] : []), scoreNote(item), ...(recommend ? [recommend] : []));
  const off = busy.has(item.key);
  const actions = el('div', 'mem-inbox__actions');
  const form = todo.formOf(item.key) || check.formOf(item.key);
  if (form) {
    card.append(form);
  } else if (confirming === item.key) {
    const ask = el('p', 'mem-inbox__ask', t('mem.inbox.review.retireAsk'));
    ask.setAttribute('role', 'alert');
    const yes = button('port-btn port-btn--kill mem-inbox__btn', t('mem.inbox.review.retireYes'), () => decide(item.key, 'memoryReviewRetire'));
    const no = button('port-btn mem-inbox__btn', t('mem.inbox.cancel'), () => {
      confirming = null;
      load(item.key);
    });
    for (const b of [yes, no]) b.disabled = off;
    card.append(ask);
    // Cancel comes first: it is where the keyboard focus lands after the repaint.
    actions.append(no, yes);
  } else {
    const keep = button('port-btn mem-inbox__btn mem-inbox__btn--approve', t('mem.inbox.review.keep'), () => decide(item.key, 'memoryReviewVerify'));
    const retire = button('port-btn port-btn--kill mem-inbox__btn mem-inbox__btn--reject', t('mem.inbox.review.retire'), () => {
      confirming = item.key;
      load(item.key);
    });
    const toTodo = todoButton({ global: isGlobal(item), off, onClick: () => todo.open(item.key) });
    for (const b of [keep, retire]) b.disabled = off;
    actions.append(keep, check.button(item, off), ...check.actions(item, { off }), toTodo, retire);
  }
  if (!form) card.append(actions);
  if (failed.has(item.key)) {
    const err = el('p', 'hint is-fail', t(reasonKey(failed.get(item.key))));
    err.setAttribute('role', 'alert');
    card.append(err);
  }
  return card;
}

/** One dropped candidate: restore it to the inbox, or delete it. Model text: textContent only. */
function graveyardEntry(item) {
  const card = cardFor(item);
  const head = el('div', 'mem-inbox__head');
  const day = Number.isFinite(item.at) ? new Date(item.at).toLocaleDateString(undefined, { day: 'numeric', month: 'short' }) : '';
  head.append(el('span', 'mem-inbox__type', item.type), el('span', 'mem-inbox__project', projectLabel(item.project)), scoreChip(item), el('span', 'mem-inbox__date', day));
  const shown = expanded.has(item.key) ? { text: item.body, cut: false } : preview(item.body);
  card.append(head, el('h3', 'mem-inbox__title', item.title), el('p', 'mem-inbox__body', shown.text));
  if (shown.cut) {
    card.append(
      button('gm-sum__link mem-inbox__more', t('mem.inbox.showAll'), () => {
        expanded.add(item.key);
        load(item.key);
      }),
    );
  }
  card.append(el('p', 'mem-inbox__note', graveLine(item)));
  const restore = button('port-btn mem-inbox__btn mem-inbox__btn--approve', t('mem.grave.restore'), () => decide(item.key, 'memoryGraveyardRestore'));
  const remove = button('port-btn port-btn--kill mem-inbox__btn mem-inbox__btn--reject', t('mem.grave.delete'), () => decide(item.key, 'memoryGraveyardDelete'));
  for (const b of [restore, remove]) b.disabled = busy.has(item.key);
  const actions = el('div', 'mem-inbox__actions');
  actions.append(restore, remove);
  card.append(actions);
  if (failed.has(item.key)) {
    const err = el('p', 'hint is-fail', t(reasonKey(failed.get(item.key))));
    err.setAttribute('role', 'alert');
    card.append(err);
  }
  return card;
}

const TABS = [
  ['inbox', 'mem.inbox.tab.inbox'],
  ['review', 'mem.inbox.tab.review'],
  ['all', 'mem.inbox.tab.all'],
  ['graveyard', 'mem.inbox.tab.graveyard'],
];
/** Per list tab: its intro, its empty text and how one entry is drawn. 'all' has its own view. */
const LIST_VIEWS = {
  inbox: { intro: 'mem.inbox.intro', empty: 'mem.inbox.empty', entry: (item) => entry(item) },
  review: { intro: 'mem.inbox.review.intro', empty: 'mem.inbox.review.empty', entry: (item) => reviewEntry(item) },
  graveyard: { intro: 'mem.grave.intro', empty: 'mem.grave.empty', entry: (item) => graveyardEntry(item) },
};
const PANEL_ID = 'mem-inbox-panel';

function switchTab(name) {
  // Not while a draft is open: switching would throw the typed text away.
  if (name === tab || editing !== null) return;
  tab = name;
  confirming = null;
  selected = null;
  origin.close();
  load(undefined, undefined, true);
}

/** The two lists as tabs: arrow keys move between them, Tab goes on into the list. */
function tabBar(counts) {
  const bar = el('div', 'mem-inbox__tabs');
  bar.setAttribute('role', 'tablist');
  bar.setAttribute('aria-label', t('mem.inbox.tabs'));
  for (const [name, key] of TABS) {
    const b = button('mem-inbox__tab', t(key, { count: counts[name] }), () => switchTab(name));
    b.id = `mem-inbox-tab-${name}`;
    b.setAttribute('role', 'tab');
    b.setAttribute('aria-selected', String(name === tab));
    b.setAttribute('aria-controls', PANEL_ID);
    b.tabIndex = name === tab ? 0 : -1;
    bar.append(b);
  }
  bar.addEventListener('keydown', (event) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    const names = TABS.map(([name]) => name);
    const step = event.key === 'ArrowRight' ? 1 : -1;
    switchTab(names[(names.indexOf(tab) + step + names.length) % names.length]);
  });
  return bar;
}

/**
 * Puts focus back on the list after a repaint: the wanted entry, or the one
 * that took its place; `fallback` when that entry has nothing to act on (a
 * restored memory has no buttons left), so focus never drops to the page.
 */
function refocus(list, key, index, fallback) {
  const cards = [...list.children];
  const target = cards.find((c) => c.dataset.key === key) || cards[Math.min(index, cards.length - 1)];
  // The entry's own actions (or its edit form), not the "show all" link above them.
  const control = target && target.querySelector('.mem-inbox__actions button:not(:disabled), input');
  if (control) control.focus();
  else if (fallback) fallback.focus();
}

/**
 * Two memories that contradict each other, or a merge suggestion, as an inbox
 * entry (memorybrain.js). Merge opens the edit form on the pair (editing = its
 * id), prefilled with A's title and both bodies; saving writes one new memory.
 */
function conflictItem(pair) {
  // "Draft canonical merge" fills the form with the model's draft; plain Merge with A and B joined.
  const draft = mergeDrafts.get(pair.id) || { ...mergeDraft(pair), fallback: false };
  const form =
    editing === pair.id
      ? editForm({ key: pair.id, title: draft.title, body: draft.body }, (title, body) =>
          act(pair.id, 'memoryMerge', pair.a.key, pair.b.key, { title, body }).then((ok) => (ok && mergeDrafts.delete(pair.id), ok)),
        )
      : null;
  return conflictEntry(pair, {
    off: busy.has(pair.id),
    // An open form shows its own refusal.
    error: !form && failed.has(pair.id) ? reasonKey(failed.get(pair.id)) : null,
    onKeep: (keep) => decide(pair.id, 'memoryConflictResolve', pair.a.key, pair.b.key, keep),
    onMerge: () => {
      if (editing !== null) return;
      mergeDrafts.delete(pair.id);
      editing = pair.id;
      load();
    },
    onDraft: () => draftMerge(pair),
    drafting: draftingPair === pair.id,
    draftOff: draftingPair !== null || editing !== null,
    draftFailed: Boolean(form && draft.fallback),
    form,
  });
}

/** One lean model call drafts the merge form (memory:merge-draft); any failure falls back to mergeDraft(pair). */
async function draftMerge(pair) {
  if (editing !== null || draftingPair !== null) return;
  draftingPair = pair.id;
  const ticket = ++draftSeq;
  load(pair.id);
  const res = await call('memoryMergeDraft', pair.a.key, pair.b.key);
  // The window closed (and maybe opened again) while the model wrote: this draft is no one's now.
  if (ticket !== draftSeq || !overlay || !overlay.isOpen()) return;
  draftingPair = null;
  const drafted = res && res.ok && typeof res.title === 'string' && typeof res.body === 'string';
  mergeDrafts.set(pair.id, drafted ? { title: res.title, body: res.body, fallback: false } : { ...mergeDraft(pair), fallback: true });
  // Another form opened while the model wrote: the draft waits for the next Draft click.
  if (editing === null) editing = pair.id;
  load();
}

/** The inbox (conflicts first), the review list or the graveyard. @returns {{nodes: HTMLElement[], list: HTMLElement|null}} */
function listView(res, review, conflicts, graves) {
  const view = LIST_VIEWS[tab] || LIST_VIEWS.inbox;
  const shown = tab === 'review' ? review : tab === 'graveyard' ? graves : res;
  // An entry that left the list (decided on another PC) takes its open draft or question with it:
  // a key that is still set would block every later repaint.
  // A merge draft is open on a pair: its id counts as listed while the pair is.
  const listed = new Set([...shown.items.map((item) => item.key), ...(tab === 'inbox' ? conflicts.items.map((pair) => pair.id) : [])]);
  if (editing !== null && !listed.has(editing)) {
    editing = null;
    todo.reset();
    check.reset();
  }
  if (confirming !== null && !listed.has(confirming)) confirming = null;
  // A decided entry hands the keyboard selection to the one that took its place.
  shownItems = shown.items;
  selected = keepSelection(shown.items.map((item) => item.key), selected, selectedIndex);
  selectedIndex = Math.max(0, shown.items.findIndex((item) => item.key === selected));
  const nodes = [el('p', 'hint mem-inbox__intro', t(view.intro))];
  const pairs = tab === 'inbox' ? conflicts.items : [];
  if (!shown.items.length && !pairs.length) {
    nodes.push(el('p', 'mem-inbox__empty', t(view.empty)));
    return { nodes, list: null };
  }
  const list = el('ul', 'mem-inbox__list');
  for (const pair of pairs) list.append(conflictItem(pair));
  for (const item of shown.items) list.append(view.entry(item));
  // Keyboard focus moving into an entry (Tab, or the refocus after a keyboard decision)
  // selects it. Mouse focus does not: a selection the user never made would take the
  // first Esc, and Esc must still close the window for a mouse user.
  list.addEventListener('focusin', (event) => {
    const card = event.target.closest('.mem-inbox__item');
    if (card && event.target.matches(':focus-visible')) markSelected(card.dataset.key);
  });
  nodes.push(list);
  if (shown.total > shown.items.length) nodes.push(el('p', 'hint', t('mem.inbox.more', { count: shown.total - shown.items.length })));
  return { nodes, list };
}

/** The "All memories" list of one project, with the usefulness scan (memorybrain.js). */
function allView(all) {
  if (all && all.ok && all.project) brainProject = all.project;
  // The keyboard commands act on the inbox and review lists only.
  shownItems = [];
  selected = null;
  // A to-do draft whose memory left the list (another project picked, or another PC) must not lock the window.
  if (editing !== null && !(all && Array.isArray(all.items) && all.items.some((item) => item.key === editing))) {
    editing = null;
    todo.reset();
    check.reset();
  }
  const { node, list } = memoriesPanel(all, {
    scanError,
    off: (key) => busy.has(key),
    error: (key) => (failed.has(key) ? reasonKey(failed.get(key)) : null),
    onProject: (project) => {
      brainProject = project;
      scanError = null;
      consolidate.reset();
      load();
    },
    onScan: startScan,
    onRestore: (key) => decide(key, 'memoryRestore', key),
    onTodo: (key) => todo.open(key),
    todoFormOf: (key) => todo.formOf(key),
    check,
    consolidate,
  });
  return { nodes: [node], list };
}

/** Asks main to scan one project; a refusal (busy, nothing to scan) is shown above the list. */
async function startScan(project) {
  scanError = null;
  const res = await call('memoryScan', project);
  if (!res || !res.ok) scanError = scanStartKey(res && res.reason);
  load();
}

const NO_CONFLICTS = { items: [], total: 0 };

/**
 * @param {object} res the inbox (memory:inbox), with its conflicts
 * @param {{items: object[], total: number}} review the review list (memory:review)
 * @param {object|null} all one project's memories (memory:list), read only for that tab
 * @param {{items: object[], total: number}} graves the graveyard (memory:graveyard)
 * @param {boolean} [focusTab] put the keyboard focus on the selected tab
 */
function render(res, review, all, graves, focusKey, focusIndex, focusTab) {
  const conflicts = res.conflicts && Array.isArray(res.conflicts.items) ? res.conflicts : NO_CONFLICTS;
  // Same count as the inbox tab: waiting memories plus conflicts.
  const waiting = res.total + conflicts.total;
  // First paint: an empty inbox with something to check opens on the review list.
  // Low-priority flags alone ("never opened") do not: `urgent` is what the hub counts.
  const urgent = Number.isSafeInteger(review.urgent) ? review.urgent : review.total;
  if (tab === null) tab = !waiting && urgent ? 'review' : 'inbox';
  overlay.setTitle(waiting ? t('mem.inbox.titleCount', { count: waiting }) : '');
  const panel = el('div');
  panel.id = PANEL_ID;
  panel.setAttribute('role', 'tabpanel');
  panel.setAttribute('aria-labelledby', `mem-inbox-tab-${tab}`);
  const { nodes, list } = tab === 'all' ? allView(all) : listView(res, review, conflicts, graves);
  // An entry approved, rejected or retired (here or on another PC) takes its drawer with it.
  if (origin.isOpen() && !shownItems.some((i) => i.key === origin.openKey())) origin.close();
  panel.append(...nodes);
  const bar = tabBar({ inbox: waiting, review: review.total, graveyard: graves.total });
  const foot = el('p', 'hint mem-inbox__foot', captureLine(res.capture));
  const stats = statsLine(res.stats);
  const search = searchLine(res.search);
  // Keywords only is worth a second look: a question in Polish finds little that way.
  const searchNote = search ? el('p', res.search.mode === 'meaning' ? 'hint' : 'mem-inbox__note', search) : null;
  // The keyboard commands work on the inbox and review lists; the graveyard takes only the arrows.
  const keys = tab === 'all' || tab === 'graveyard' ? null : el('p', 'hint mem-inbox__keys', t(tab === 'review' ? 'mem.inbox.keys.review' : 'mem.inbox.keys.inbox'));
  // An open draft locks the section: its repaint would throw the typed text away.
  const autoPart = tab !== 'inbox' ? null : autoSection(res.auto, { onToggle: toggleAuto, onUndo: undoAuto, busy, switching: switching || editing !== null, error: autoError });
  // The search box (PC first: the phone had it) stays the same node across repaints;
  // re-inserting it blurs a focused input, so the focus and caret are put back.
  const finder = typeof window.lunacore.memorySearch === 'function' ? memorySearchBlock() : null;
  const typing = finder && finder.contains(document.activeElement) ? document.activeElement : null;
  const caret = typing && typeof typing.selectionStart === 'number' ? [typing.selectionStart, typing.selectionEnd] : null;
  const judging = tab === 'inbox' ? judge.block({ waiting, locked: editing !== null }) : null;
  const judgeFocus = judge.focused();
  overlay.body.replaceChildren(bar, ...(finder ? [finder] : []), ...(judging ? [judging] : []), tab === 'inbox' || tab === 'review' ? origin.wrap(panel) : panel, ...(autoPart ? [autoPart] : []), foot, ...(stats ? [el('p', 'hint', stats)] : []), ...(searchNote ? [searchNote] : []), ...(keys ? [keys] : []));
  const selectedTab = bar.querySelector('[aria-selected="true"]');
  if (focusTab) selectedTab.focus();
  else if (typing && typing.isConnected) {
    typing.focus();
    if (caret) typing.setSelectionRange(caret[0], caret[1]);
  }
  else if (judging && judgeFocus) judge.refocus(judging, judgeFocus);
  else if (list && (focusKey !== undefined || focusIndex !== undefined)) refocus(list, focusKey, focusIndex || 0, selectedTab);
}

const NO_REVIEW = { items: [], total: 0 };
const NO_GRAVES = { items: [], total: 0 };
/** Counts load() calls, so a slow answer can tell that a newer one was asked for. */
let loadSeq = 0;

/** Reads both lists and repaints. `focusKey` / `focusIndex` / `focusTab` say where the keyboard focus goes. */
async function load(focusKey, focusIndex, focusTab) {
  const seq = ++loadSeq;
  const [res, review, all, graves, checks, sleep, judged] = await Promise.all([
    call('memoryInbox'),
    call('memoryReview'),
    tab === 'all' ? call('memoryList', brainProject) : Promise.resolve(null),
    call('memoryGraveyard'),
    call('memoryCheckStatus'),
    tab === 'all' ? call('memoryConsolidateStatus', brainProject) : Promise.resolve(null),
    call('memoryJudgeStatus'),
  ]);
  // Only the newest read paints: an older answer arriving late must not undo its focus.
  if (seq !== loadSeq || !overlay || !overlay.isOpen()) return;
  check.setStatus(checks);
  consolidate.setStatus(sleep);
  judge.setStatus(judged);
  if (!res || !res.ok || !Array.isArray(res.items)) {
    overlay.body.replaceChildren(el('p', 'hint is-fail', t('mem.inbox.err.load')));
    return;
  }
  // The review list or the graveyard failing must not take the inbox down with it.
  const okList = (v, empty) => (v && v.ok && Array.isArray(v.items) ? v : empty);
  render(res, okList(review, NO_REVIEW), all, okList(graves, NO_GRAVES), focusKey, focusIndex, focusTab);
}

/** One call for one entry. @returns {Promise<object|null>} main's answer, null when it failed */
async function actResult(key, fn, ...args) {
  if (busy.has(key)) return null;
  busy.add(key);
  failed.delete(key);
  const res = await call(fn, ...args);
  busy.delete(key);
  // A window closed meanwhile has cleared its errors: do not leave one for the next opening.
  if ((!res || !res.ok) && overlay && overlay.isOpen()) failed.set(key, (res && res.reason) || 'failed');
  return res && res.ok ? res : null;
}

/** One call for one entry. @returns {Promise<boolean>} whether it worked */
async function act(key, fn, ...args) {
  return Boolean(await actResult(key, fn, ...args));
}

/** Decisions whose list has not been repainted yet: the keys wait for the new list. */
let settling = 0;

/**
 * Approve, reject, settle a conflict, restore, or a graveyard restore / delete: the entry leaves the list and
 * focus moves to its neighbour. `args` default to the key itself.
 */
async function decide(key, fn, ...args) {
  const cards = overlay ? [...overlay.body.querySelectorAll('.mem-inbox__item')] : [];
  const index = Math.max(0, cards.findIndex((c) => c.dataset.key === key));
  for (const b of cards[index] ? cards[index].querySelectorAll('button') : []) b.disabled = true;
  settling++;
  try {
    await act(key, fn, ...(args.length ? args : [key]));
    confirming = null;
    await load(key, index);
  } finally {
    settling--;
  }
}

/** Make global: the entry gets a new key, and focus follows it to that key. */
async function promote(key) {
  const cards = overlay ? [...overlay.body.querySelectorAll('.mem-inbox__item')] : [];
  const index = Math.max(0, cards.findIndex((c) => c.dataset.key === key));
  for (const b of cards[index] ? cards[index].querySelectorAll('button') : []) b.disabled = true;
  settling++;
  try {
    const res = await actResult(key, 'memoryInboxMakeGlobal', key);
    const next = res && typeof res.key === 'string' ? res.key : key;
    // The selection follows the entry to its new key; a refused move keeps the old one and shows its error there.
    if (selected === key) selected = next;
    await load(next, index);
  } finally {
    settling--;
  }
}

/** The i18n key of a failed auto-accept call. */
export function autoReasonKey(reason) {
  if (reason === 'not-offered') return 'mem.auto.err.notOffered';
  if (reason === 'score-failing') return 'mem.auto.err.scoreFailing';
  if (reason === 'not-found' || reason === 'not-auto') return 'mem.inbox.err.gone';
  return 'mem.inbox.err.failed';
}

/** Switches auto-accept for one type, or auto-recall; main re-checks that the numbers allow it. */
async function toggleAuto(type, on) {
  // Like switchTab: never while a draft is open, a repaint would throw it away.
  if (switching || editing !== null) return;
  switching = true;
  const res = type === RECALL_SWITCH ? await call('memoryAutoRecallSet', on) : await call('memoryAutoSet', type, on);
  switching = false;
  autoError = res && res.ok ? null : autoReasonKey(res && res.reason);
  load();
}

/** Undoes one auto-accept: the memory is rejected (deleted on every PC). */
async function undoAuto(key) {
  if (busy.has(key) || editing !== null) return;
  busy.add(key);
  const res = await call('memoryAutoUndo', key);
  busy.delete(key);
  autoError = res && res.ok ? null : autoReasonKey(res && res.reason);
  load();
}

/** Selects an entry without a repaint (null clears the selection). */
function markSelected(key) {
  selected = key;
  const at = shownItems.findIndex((item) => item.key === key);
  if (at >= 0) selectedIndex = at;
  if (!overlay) return;
  for (const card of overlay.body.querySelectorAll('.mem-inbox__item')) {
    const on = key !== null && card.dataset.key === key;
    card.classList.toggle('is-selected', on);
    if (on) card.setAttribute('aria-current', 'true');
    else card.removeAttribute('aria-current');
  }
}

function moveTo(step) {
  const key = moveSelection(shownItems.map((item) => item.key), selected, step);
  if (key === null) return;
  markSelected(key);
  const card = [...overlay.body.querySelectorAll('.mem-inbox__item')].find((c) => c.dataset.key === key);
  if (!card) return;
  card.focus({ preventScroll: true });
  card.scrollIntoView({ block: 'nearest' });
}

function clearSelection() {
  markSelected(null);
  const active = document.activeElement;
  if (active && overlay.body.contains(active) && active.closest('.mem-inbox__item')) active.blur();
}

/** Commands that change an entry: one at a time, never on a list that is about to change. */
const ENTRY_ACTIONS = {
  [COMMANDS.APPROVE]: (key) => decide(key, 'memoryInboxApprove'),
  [COMMANDS.REJECT]: (key) => decide(key, 'memoryInboxReject'),
  [COMMANDS.GLOBAL]: (key) => promote(key),
  [COMMANDS.VERIFY]: (key) => decide(key, 'memoryReviewVerify'),
  [COMMANDS.RETIRE_CONFIRM]: (key) => decide(key, 'memoryReviewRetire'),
  [COMMANDS.EDIT]: (key) => {
    todo.reset();
    editing = key;
    load();
  },
  // The question must be on screen before a second R can answer it: a quick
  // double press would otherwise delete without ever asking.
  [COMMANDS.RETIRE_ASK]: async (key) => {
    settling++;
    try {
      confirming = key;
      await load(key);
    } finally {
      settling--;
    }
  },
};

/** Runs one keyboard command (memoryinboxkeys.js) on the selected entry. */
function runCommand(cmd, item) {
  if (cmd === COMMANDS.NEXT || cmd === COMMANDS.PREV) return moveTo(cmd === COMMANDS.NEXT ? 1 : -1);
  if (cmd === COMMANDS.CLEAR) return clearSelection();
  // Read only: opens or folds the drawer, the repaint keeps the keyboard on the entry.
  if (cmd === COMMANDS.CONTEXT) return item ? (origin.toggle(item), load(item.key)) : undefined;
  if (cmd === COMMANDS.SAVE) {
    const form = overlay.body.querySelector('.mem-inbox__form');
    if (form && !busy.has(editing)) form.requestSubmit();
    return undefined;
  }
  if (cmd === COMMANDS.CANCEL_EDIT) {
    const key = editing;
    editing = null;
    return load(key);
  }
  if (cmd === COMMANDS.CANCEL_CONFIRM) {
    confirming = null;
    return load(item.key);
  }
  const action = ENTRY_ACTIONS[cmd];
  if (!action || !item || settling > 0 || busy.has(item.key)) return undefined;
  return action(item.key);
}

/** The window's keys (talloverlay onKeydown). @returns {boolean} true = the key was ours */
function onKey(event) {
  if (!overlay || !overlay.isOpen()) return false;
  const item = shownItems.find((i) => i.key === selected) || null;
  const cmd = keyCommand(event, {
    tab,
    typing: typingIn(event.target),
    editing: editing !== null,
    confirming: item !== null && confirming === item.key,
    selected: item !== null,
    canGlobal: tab === 'inbox' && item !== null && !isGlobal(item),
  });
  if (!cmd) return false;
  // An empty list has nothing to move through: the arrows keep scrolling the window.
  if ((cmd === COMMANDS.NEXT || cmd === COMMANDS.PREV) && !shownItems.length) return false;
  runCommand(cmd, item);
  return true;
}

/** Opens the inbox. */
export async function openMemoryInbox() {
  if (!overlay) {
    overlay = createTallOverlay({
      id: 'memory-inbox',
      glyph: '◈',
      titleKey: 'mem.inbox.title',
      onKeydown: onKey,
      onClose: () => {
        if (stopListening) stopListening();
        stopListening = null;
        editing = null;
        // A merge draft still on its way is dropped when it lands (draftMerge's ticket).
        draftSeq++;
        draftingPair = null;
        mergeDrafts.clear();
        todo.reset();
        check.reset();
        judge.reset();
        origin.close();
        confirming = null;
        selected = null;
        shownItems = [];
        autoError = null;
        scanError = null;
        failed.clear();
        clearHistory();
      },
    });
  }
  // Every opening picks its list anew: the inbox, or the review list when the inbox is empty.
  tab = null;
  overlay.setTitle('');
  overlay.body.replaceChildren(el('p', 'hint', t('mem.inbox.loading')));
  overlay.open();
  // Another PC's sync or a finished capture changes the list while it is open.
  // Not while a draft is open: a repaint would throw the typed text away.
  if (!stopListening && typeof window.lunacore.onMemoryChanged === 'function') {
    stopListening = window.lunacore.onMemoryChanged(() => {
      if (editing !== null || busy.size !== 0) return;
      // The repaint keeps the keyboard where it was: on the same entry, if it is still there.
      const focused = document.activeElement && document.activeElement.closest ? document.activeElement.closest('.mem-inbox__item') : null;
      if (focused) load(focused.dataset.key);
      else load();
    });
  }
  await load();
}
