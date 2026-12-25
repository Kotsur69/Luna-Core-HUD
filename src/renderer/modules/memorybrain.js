// ============================================================================
// LunaCore - the memory window's scores, conflicts and list of all memories (renderer)
// ----------------------------------------------------------------------------
// Parts of the memory window (memoryinbox.js) for the usefulness scan,
// conflicts and the archive (src/memorybrainipc.js):
//
//   usefulnessLine   "Score 74 (usefulness 80, confirmed, read 3x) - <why>" under
//                    every memory (the final score main computed), its conflict
//                    and dispute penalties in words, or "?" for one that has no
//                    usefulness score yet; scoreTooltip gives every part, the
//                    last use boost and each penalty as the line's tooltip.
//   provenanceLine   source and last use, inline on memory and conflict cards;
//                    recommendLine says what this PC's use suggests (keep / retire).
//   healthLine       "Memory health 78/100 - ..." on top of the list of all
//                    memories, every part in words.
//   conflictEntry    two memories that contradict each other, or two confirmed
//                    ones that say nearly the same: keep A, keep B, keep both
//                    or merge (the inbox edit form, prefilled). The loser, or
//                    both merged ones, are superseded, never deleted.
//   memoriesPanel    the "All memories" list of one project, its Scan button
//                    and the scan's progress, the Sleep Pass's Consolidate
//                    button and weekly switch (memoryconsolidateview.js),
//                    archived memories with Restore,
//                    a History expander per memory (memoryhistory.js), and
//                    "Make a to-do" per memory (memorytodoform.js).
//
// Memory text is free text from a model: textContent only, never markup.
// ============================================================================

'use strict';

import { t } from './util.js';
import { historyBlock } from './memoryhistory.js';
import { todoButton } from './memorytodoform.js';
import { checkStatusLine } from './memorycheckview.js';

/** Characters of a body shown in a list. */
const PREVIEW_CHARS = 280;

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

const cut = (text, max = PREVIEW_CHARS) => {
  const s = String(text || '');
  return s.length > max ? `${s.slice(0, max).trimEnd()} ...` : s;
};

/** How sure a memory is, in words, for its score line. */
const CONFIDENCE_KEYS = {
  confirmed: 'mem.brain.conf.confirmed',
  observed: 'mem.brain.conf.observed',
  inferred: 'mem.brain.conf.inferred',
};

/** Usefulness points a week of use adds (src/memorydecay.js USE_BOOST); only the tooltip's words use it. */
const BOOST_POINTS = 5;

const points = (v) => (Number.isInteger(v) && v > 0 ? v : 0);

/** The points main took off a final score (memoryrecord.finalScore parts.penalties). */
function penaltiesOf(parts) {
  const p = parts && parts.penalties && typeof parts.penalties === 'object' ? parts.penalties : {};
  return { conflict: points(p.conflict), dispute: points(p.dispute) };
}

/**
 * The final score main computed for an item (src/memoryrecord.js finalScore), or
 * null when there is none to show: not sent, or the memory has no usefulness yet.
 * @returns {{score: number, usefulness: number, confidence: string, reads: number, penalties: {conflict: number, dispute: number}}|null}
 */
export function finalOf(item) {
  const final = item && item.final;
  const parts = final && final.parts;
  if (!parts || !Number.isInteger(final.score) || !Number.isInteger(parts.usefulness)) return null;
  return {
    score: final.score,
    usefulness: parts.usefulness,
    confidence: Object.hasOwn(CONFIDENCE_KEYS, parts.confidence) ? parts.confidence : 'observed',
    reads: points(parts.usage),
    penalties: penaltiesOf(parts),
  };
}

/** The penalties in words ("-20 open conflict, -30 reported wrong"), or '' when there are none. */
export function penaltyWords(penalties) {
  const list = [];
  if (penalties.conflict) list.push(t('mem.brain.penalty.conflict', { points: penalties.conflict }));
  if (penalties.dispute) list.push(t('mem.brain.penalty.dispute', { points: penalties.dispute }));
  return list.join(', ');
}

/**
 * The score line of a memory: "Score 74 (usefulness 80, confirmed, read 3x) - <why>",
 * then its penalties in words, or "?" when it was never rated. Without a final score
 * from main it says the usefulness alone.
 */
export function usefulnessLine(item) {
  const final = finalOf(item);
  const note = item && item.usefulness_note;
  if (final) {
    const params = { score: final.score, usefulness: final.usefulness, confidence: t(CONFIDENCE_KEYS[final.confidence]), reads: final.reads };
    const line = note ? t('mem.brain.scoreWhy', { ...params, note }) : t('mem.brain.score', params);
    const penalties = penaltyWords(final.penalties);
    return penalties ? `${line} ${t('mem.brain.penalties', { list: penalties })}` : line;
  }
  if (!item || !Number.isInteger(item.usefulness)) return t('mem.brain.usefulnessNone');
  return note ? t('mem.brain.usefulnessWhy', { score: item.usefulness, note }) : t('mem.brain.usefulness', { score: item.usefulness });
}

/**
 * The score's tooltip: every part in words, the last use boost and each penalty
 * (or that there is none). '' without a final score.
 */
export function scoreTooltip(item) {
  const final = finalOf(item);
  if (!final) return '';
  const lines = [t('mem.brain.tip.base', { usefulness: final.usefulness, confidence: t(CONFIDENCE_KEYS[final.confidence]), reads: final.reads })];
  if (item.boosted_at) lines.push(t('mem.brain.tip.boost', { points: BOOST_POINTS, date: item.boosted_at }));
  if (final.penalties.conflict) lines.push(t('mem.brain.tip.conflict', { points: final.penalties.conflict }));
  if (final.penalties.dispute) lines.push(t('mem.brain.tip.dispute', { points: final.penalties.dispute }));
  if (!final.penalties.conflict && !final.penalties.dispute) lines.push(t('mem.brain.tip.noPenalty'));
  return lines.join('\n');
}

/** The score line as a paragraph, with the breakdown as its tooltip. */
export function scoreNote(item) {
  const p = el('p', 'mem-inbox__note', usefulnessLine(item));
  const tip = scoreTooltip(item);
  if (tip) p.title = tip;
  return p;
}

/** Where a memory came from and when it was last used, in one line, inline on its card. */
export function provenanceLine(item) {
  const source = item && typeof item.source === 'string' && item.source ? t('mem.brain.source', { source: item.source }) : t('mem.brain.sourceNone');
  const used = item && item.last_used ? t('mem.brain.lastUsed', { date: item.last_used }) : t('mem.brain.lastUsedNever');
  return `${source} - ${used}`;
}

/** What this PC's use recommends (memoryrecord.usageRecommendation), in words; '' for none. */
export function recommendLine(item) {
  if (!item) return '';
  const reads = points(item.final && item.final.parts && item.final.parts.usage);
  if (item.recommend === 'keep') return t('mem.brain.recommend.keep', { reads });
  if (item.recommend === 'retire') return t('mem.brain.recommend.retire');
  return '';
}

/** The recommendation as a note, or null when there is none. */
export function recommendNote(item) {
  const line = recommendLine(item);
  return line ? el('p', 'mem-inbox__note mem-brain__recommend', line) : null;
}

const count = (v) => (Number.isInteger(v) && v >= 0 ? v : 0);

/** The health line of a project's memories, every part in words (never colour alone); '' when main sent none. */
export function healthLine(health) {
  if (!health || !Number.isInteger(health.score) || !health.parts) return '';
  const p = health.parts;
  return t('mem.brain.health', {
    score: health.score,
    unscored: count(p.unscored),
    average: Number.isInteger(p.average) ? p.average : '?',
    conflicts: count(p.conflicts),
    review: count(p.review),
    backlog: count(p.backlog),
    days: count(p.backlogDays),
    archived: count(p.archived),
  });
}

/** The i18n key of a scan failure reason (src/memoryscan.js). */
export function scanErrorKey(reason) {
  if (reason === 'model-no-claude') return 'mem.brain.err.noClaude';
  if (reason === 'model-timeout') return 'mem.brain.err.timeout';
  if (reason === 'bad-answer' || reason === 'no-scores' || reason === 'model-bad-json' || reason === 'model-cli-error') return 'mem.brain.err.reply';
  return 'mem.brain.err.failed';
}

/** What the scan is doing or last did, in words; '' when there is nothing to say. */
export function scanLine(status) {
  if (!status || !status.project) return '';
  if (status.running) return t('mem.brain.scanning', { done: status.done, total: status.total });
  const skipped = status.skipped ? ` ${t('mem.brain.scanSkipped', { skipped: status.skipped })}` : '';
  if (status.failed) return t('mem.brain.scanFailed', { failed: status.failed, total: status.total, reason: t(scanErrorKey(status.error)) }) + skipped;
  return t('mem.brain.scanDone', { scored: status.scored, conflicts: status.conflicts }) + skipped;
}

/** The i18n key of a refused scan start. */
export function scanStartKey(reason) {
  if (reason === 'busy') return 'mem.brain.scanBusy';
  if (reason === 'empty') return 'mem.brain.scanEmpty';
  return 'mem.inbox.err.failed';
}

function conflictSide(label, item) {
  const box = el('div', 'mem-brain__side');
  const head = el('div', 'mem-inbox__head');
  head.append(el('span', 'mem-inbox__type', `${label} - ${item.type}`), el('span', 'mem-inbox__date', item.created));
  box.append(head, el('h3', 'mem-inbox__title', item.title), el('p', 'mem-inbox__body', cut(item.body)), scoreNote(item), el('p', 'hint', provenanceLine(item)));
  return box;
}

/** Why a pair is listed, in words: the scan's reason, the cheap check, or near-duplicates. */
export function pairWhy(item) {
  if (item.source === 'duplicate') return t('mem.brain.dup.why');
  if (item.source === 'scan') return item.note ? t('mem.brain.conflict.scanWhy', { note: item.note }) : t('mem.brain.conflict.scan');
  return t('mem.brain.conflict.check');
}

/** The text a merge starts from: A's title, and both bodies joined. */
export function mergeDraft(item) {
  return { title: item.a.title, body: `${item.a.body}\n\n${item.b.body}` };
}

/**
 * Two memories that contradict each other, or say nearly the same (source 'duplicate').
 * @param {object} item a pair of memory:inbox's conflicts ({id, source, note, a, b})
 * @param {{off: boolean, error: string|null, onKeep: (keep: 'a'|'b'|'both') => void,
 *   onMerge?: () => void, onDraft?: () => void, drafting?: boolean, draftOff?: boolean,
 *   draftFailed?: boolean, form?: HTMLElement|null}} ctx
 *   error = an i18n key of the last failed action, or null; form = the open merge
 *   draft (the inbox edit form), shown instead of the buttons; onDraft = "Draft canonical
 *   merge" (memory:merge-draft); drafting = this pair's draft is on its way; draftOff = some
 *   draft is (one at a time); draftFailed = the open form fell back to A and B joined
 */
export function conflictEntry(item, { off, error, onKeep, onMerge = null, onDraft = null, drafting = false, draftOff = false, draftFailed = false, form = null }) {
  const duplicate = item.source === 'duplicate';
  const card = el('li', `mem-inbox__item ${duplicate ? 'mem-brain__duplicate' : 'mem-brain__conflict'}`);
  card.dataset.key = item.id;
  card.append(el('h3', 'mem-inbox__title', t(duplicate ? 'mem.brain.dup.title' : 'mem.brain.conflict.title')));
  card.append(el('p', duplicate ? 'mem-inbox__note' : 'mem-inbox__note mem-inbox__note--warn', pairWhy(item)), conflictSide('A', item.a), conflictSide('B', item.b));
  card.append(el('p', 'hint', t(duplicate ? 'mem.brain.dup.hint' : 'mem.brain.conflict.hint')));
  if (form) {
    card.append(el('p', 'hint', t('mem.brain.merge.formHint')));
    if (draftFailed) {
      const note = el('p', 'hint is-fail', t('mem.brain.merge.draftFallback'));
      note.setAttribute('role', 'status');
      card.append(note);
    }
    card.append(form);
  } else {
    const actions = el('div', 'mem-inbox__actions');
    const keepA = button('port-btn mem-inbox__btn', t('mem.brain.conflict.keepA'), () => onKeep('a'));
    const keepB = button('port-btn mem-inbox__btn', t('mem.brain.conflict.keepB'), () => onKeep('b'));
    const keepBoth = button('port-btn mem-inbox__btn', t('mem.brain.conflict.keepBoth'), () => onKeep('both'));
    const merge = onMerge ? button('port-btn mem-inbox__btn', t('mem.brain.merge'), onMerge) : null;
    const draft = onDraft ? button('port-btn mem-inbox__btn', t(drafting ? 'mem.brain.merge.drafting' : 'mem.brain.merge.draft'), onDraft) : null;
    const buttons = [keepA, keepB, keepBoth, ...(merge ? [merge] : [])];
    for (const b of buttons) b.disabled = off || drafting;
    if (draft) {
      draft.title = t('mem.brain.merge.draftHint');
      draft.disabled = off || draftOff;
      buttons.push(draft);
    }
    actions.append(...buttons);
    card.append(actions);
  }
  if (error) {
    const err = el('p', 'hint is-fail', t(error));
    err.setAttribute('role', 'alert');
    card.append(err);
  }
  return card;
}

function memoryItem(item, { off, error, onRestore, onTodo = null, todoFormOf = () => null, global = false, check = null }) {
  const card = el('li', item.archived ? 'mem-inbox__item mem-brain__item--archived' : 'mem-inbox__item');
  card.dataset.key = item.key;
  const head = el('div', 'mem-inbox__head');
  head.append(el('span', 'mem-inbox__type', item.type));
  if (item.confidence !== 'confirmed') head.append(el('span', 'mem-inbox__project', t('mem.brain.waiting')));
  // Who confirmed it: a person, the auto-accept switch (src/memoryautoaccept.js) or "Let Opus decide" (src/memoryjudge.js).
  else head.append(el('span', 'mem-inbox__project', t(item.autoAccepted ? 'mem.brain.pill.auto' : item.judged ? 'mem.brain.pill.opus' : 'mem.brain.pill.manual')));
  head.append(el('span', 'mem-inbox__date', item.created));
  card.append(head, el('h3', 'mem-inbox__title', item.title), el('p', 'mem-inbox__body', cut(item.body)), scoreNote(item), el('p', 'hint', provenanceLine(item)));
  const recommend = recommendNote(item);
  if (recommend) card.append(recommend);
  if (item.archived) card.append(el('p', 'mem-inbox__note mem-inbox__note--warn', t('mem.brain.archived', { date: item.archived })));
  // "Check if still true" (memorycheckview.js): a confirmed, active memory only.
  const checked = check && item.confidence === 'confirmed' && !item.archived ? check : null;
  const badge = checked ? checked.badge(item) : null;
  if (badge) card.append(badge);
  // An open "Make a to-do" form (memorytodoform.js) or check edit form takes the place of the buttons.
  const form = todoFormOf(item.key) || (checked && checked.formOf(item.key));
  const ask = !form && checked ? checked.retireAsk(item, off(item.key)) : null;
  const buttons = [];
  if (!form && item.archived) {
    const restore = button('port-btn mem-inbox__btn', t('mem.brain.restore'), () => onRestore(item.key));
    restore.disabled = off(item.key);
    buttons.push(restore);
  }
  if (!form && !ask && checked) buttons.push(checked.button(item, off(item.key)), ...checked.actions(item, { off: off(item.key), retire: true }));
  if (!form && !ask && onTodo) buttons.push(todoButton({ global, off: off(item.key), onClick: () => onTodo(item.key) }));
  if (form) card.append(form);
  else if (ask) card.append(ask);
  else if (buttons.length) {
    const actions = el('div', 'mem-inbox__actions');
    actions.append(...buttons);
    card.append(actions);
  }
  // Where it came from and what happened to it, read only when opened.
  card.append(historyBlock(item.key));
  const problem = error(item.key);
  if (problem) {
    const err = el('p', 'hint is-fail', t(problem));
    err.setAttribute('role', 'alert');
    card.append(err);
  }
  return card;
}

/** A project key as the picker shows it: its last segment, the count, and whether memory is on. */
export function projectOption(p) {
  const name = String(p.project || '').split('/').pop() || p.project;
  return t(p.enabled || p.project === 'global' ? 'mem.brain.projectOption' : 'mem.brain.projectOff', { name, count: p.count });
}

/**
 * The "All memories" list of one project.
 * @param {object} list memory:list's answer
 * @param {{scanError: string|null, off: (key: string) => boolean, error: (key: string) => string|null,
 *   onProject: (project: string) => void, onScan: (project: string) => void, onRestore: (key: string) => void,
 *   onTodo?: (key: string) => void, todoFormOf?: (key: string) => HTMLElement|null}} ctx
 *   scanError = an i18n key of a refused scan start, or null; onTodo = "Make a to-do" on an
 *   entry; todoFormOf = that entry's open to-do form (memorytodoform.js), or null;
 *   check = the "Check if still true" flow (memorycheckview.js createCheckFlow), or none
 * @returns {{node: HTMLElement, list: HTMLElement|null}}
 */
// --- "Export all" (memory:export, src/memoryexport.js) ----------------------------
// Main asks for the folder in its own dialog: the renderer sends nothing. The
// bar is one node kept across repaints, so its result stays on screen while
// the list repaints around it.

/** The i18n key of a refused export, or null for a cancelled dialog (nothing to say). */
export function exportReasonKey(reason) {
  if (reason === 'cancelled') return null;
  if (reason === 'inside-memory-dir') return 'mem.brain.export.err.insideMemoryDir';
  if (reason === 'bad-target' || reason === 'target-missing' || reason === 'name-taken') return 'mem.brain.export.err.badTarget';
  if (reason === 'no-memory-dir') return 'mem.brain.export.err.noMemoryDir';
  if (reason === 'busy') return 'mem.brain.export.err.busy';
  return 'mem.brain.export.err.failed';
}

/** The words of a finished export: {text, fail}, or null when there is nothing to show. */
export function exportResultLine(res) {
  if (!res) return null;
  if (!res.ok) {
    const key = exportReasonKey(res.reason);
    return key ? { text: t(key), fail: true } : null;
  }
  const done = t('mem.brain.export.done', { count: res.files, name: res.name });
  const skipped = res.skippedCount ? ` ${t('mem.brain.export.skipped', { count: res.skippedCount })}` : '';
  return { text: done + skipped, fail: false };
}

let exportNode = null;

function exportBar() {
  if (exportNode) return exportNode;
  const bar = el('div', 'mem-brain__export');
  const status = el('p', 'hint mem-brain__exportStatus');
  status.setAttribute('role', 'status');
  status.setAttribute('aria-live', 'polite');
  const btn = button('port-btn mem-inbox__btn', t('mem.brain.export.button'), async () => {
    btn.disabled = true;
    btn.textContent = t('mem.brain.export.running');
    let res;
    try {
      res = await window.lunacore.memoryExport();
    } catch {
      res = { ok: false, reason: 'ipc' };
    }
    btn.disabled = false;
    btn.textContent = t('mem.brain.export.button');
    const line = exportResultLine(res);
    status.textContent = line ? line.text : '';
    status.classList.toggle('is-fail', Boolean(line && line.fail));
  });
  btn.title = t('mem.brain.export.hint');
  bar.append(btn, status);
  exportNode = bar;
  return bar;
}

export function memoriesPanel(list, ctx) {
  const panel = el('div', 'mem-brain');
  panel.append(el('p', 'hint mem-inbox__intro', t('mem.brain.intro')));
  // Every memory of every project, so it does not wait for a project to load.
  panel.append(exportBar());
  if (!list || !list.ok) {
    panel.append(el('p', 'hint is-fail', t('mem.inbox.err.load')));
    return { node: panel, list: null };
  }
  if (!list.project) {
    panel.append(el('p', 'mem-inbox__empty', t('mem.brain.empty')));
    return { node: panel, list: null };
  }
  // The project's memory health on top, in words (src/memorybrainipc.js projectHealth).
  const health = healthLine(list.health);
  if (health) panel.append(el('p', 'hint mem-brain__health', health));
  const bar = el('div', 'mem-brain__bar');
  const label = el('label', 'ui-field');
  const select = el('select', 'mem-brain__select');
  for (const p of list.projects) {
    const option = el('option', '', projectOption(p));
    option.value = p.project;
    option.selected = p.project === list.project;
    select.append(option);
  }
  select.addEventListener('change', () => ctx.onProject(select.value));
  label.append(el('span', 'ui-field__label', t('mem.brain.project')), select);
  const running = Boolean(list.scan && list.scan.running);
  const check = ctx.check || null;
  // checking = a model job holds the shared lock; checkRunning = it is the check (not the scan).
  const checking = Boolean(check && check.running());
  const checkRunning = Boolean(check && check.status() && check.status().running);
  const scanBtn = button('port-btn mem-inbox__btn mem-brain__scan', t(running ? 'mem.brain.scanRunning' : 'mem.brain.scan'), () => ctx.onScan(list.project));
  // One model job at a time (the scan and the check share a lock): main refuses a second one too.
  scanBtn.disabled = running || checking;
  bar.append(label, scanBtn);
  if (check) {
    // "Check all": this project's confirmed memories, capped per click (src/memorycheck.js CHECK_ALL_CAP).
    const checkable = check.canCheck(list.project);
    const all = button('port-btn mem-inbox__btn', t(checkRunning ? 'mem.check.allRunning' : 'mem.check.all'), () => check.checkAll(list.project));
    all.disabled = running || checking || !checkable;
    all.title = checkable ? t('mem.check.allHint') : t('mem.check.noFolderHint');
    bar.append(all);
  }
  // The Sleep Pass (memoryconsolidateview.js): Consolidate and the weekly switch.
  const consolidate = ctx.consolidate || null;
  if (consolidate) bar.append(...consolidate.controls(list.project));
  const lines = [scanLine(list.scan), check ? checkStatusLine(check.status(), list.project) : '', consolidate ? consolidate.line(list.project) : '']
    .filter(Boolean)
    .join(' ');
  const status = el('p', 'hint mem-brain__status', lines);
  status.setAttribute('role', 'status');
  status.setAttribute('aria-live', 'polite');
  panel.append(bar, status);
  for (const problem of [ctx.scanError, check && check.startError(), consolidate && consolidate.startError()].filter(Boolean)) {
    const err = el('p', 'hint is-fail', t(problem));
    err.setAttribute('role', 'alert');
    panel.append(err);
  }
  if (!list.items.length) {
    panel.append(el('p', 'mem-inbox__empty', t('mem.brain.empty')));
    return { node: panel, list: null };
  }
  const ul = el('ul', 'mem-inbox__list');
  // A global memory has no project, so no To-do list: its button is disabled with the reason.
  const todo = { onTodo: ctx.onTodo || null, todoFormOf: ctx.todoFormOf || (() => null), global: list.project === 'global' };
  for (const item of list.items) ul.append(memoryItem(item, { off: ctx.off, error: ctx.error, onRestore: ctx.onRestore, check, ...todo }));
  panel.append(ul);
  if (list.total > list.items.length) panel.append(el('p', 'hint', t('mem.brain.more', { count: list.total - list.items.length })));
  return { node: panel, list: ul };
}
