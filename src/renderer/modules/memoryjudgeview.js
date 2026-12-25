// ============================================================================
// LunaCore - "Let Opus decide" over the memory inbox (renderer)
// ----------------------------------------------------------------------------
// The block at the top of the 'To approve' tab (memoryinbox.js):
//
//   the button    Opus reads everything that waits and approves or rejects it
//                 (src/memoryjudge.js); what it is not sure of stays in the list
//   the switch    the same once a day by itself, this PC only, off by default
//   the line      what it is doing, or what it did last, with "Undo all"
//   the log       every decision of the last days with its reason and an Undo
//
// Main's answers are data (titles and notes are model text): textContent only,
// never markup. A decision is named to main by its random id.
// ============================================================================

'use strict';

import { t } from './util.js';

function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
}

/** The i18n key of a refused start, stop or switch. */
export function judgeStartKey(reason) {
  if (reason === 'busy') return 'mem.judge.err.busy';
  if (reason === 'empty') return 'mem.judge.err.empty';
  return 'mem.judge.err.failed';
}

/** The i18n key of why a run ended early (the job's status.error). */
export function judgeErrorKey(reason) {
  if (reason === 'model-no-claude') return 'mem.brain.err.noClaude';
  if (reason === 'model-timeout') return 'mem.brain.err.timeout';
  if (reason === 'model-cli-error' || reason === 'model-generic') return 'mem.judge.err.refused';
  if (reason === 'bad-answer' || reason === 'model-bad-json') return 'mem.brain.consolidate.err.reply';
  if (reason === 'store') return 'mem.judge.err.store';
  return 'mem.brain.err.failed';
}

/** The i18n key of a refused undo. */
export function judgeUndoKey(reason) {
  if (reason === 'changed') return 'mem.judge.err.changed';
  if (reason === 'busy') return 'mem.judge.err.running';
  if (reason === 'not-found' || reason === 'undone') return 'mem.judge.err.gone';
  return 'mem.judge.err.failed';
}

const VERDICT_KEYS = {
  approve: 'mem.judge.verdict.approve',
  reject: 'mem.judge.verdict.reject',
  a: 'mem.judge.verdict.one',
  b: 'mem.judge.verdict.one',
  both: 'mem.judge.verdict.both',
  merge: 'mem.judge.verdict.merge',
};

const counts = (s) => ({ done: s.done || 0, total: s.total || 0, approved: s.approved || 0, rejected: s.rejected || 0, pairs: s.pairs || 0, left: (s.left || 0) + (s.skipped || 0) });

/** What the job is doing or last did, in words; '' when it has not run since LunaCore started. */
export function judgeLine(status) {
  if (!status) return '';
  if (status.running) {
    if (status.stopping) return t('mem.judge.stopping', counts(status));
    return t(status.phase === 'look' ? 'mem.judge.runningLook' : 'mem.judge.running', counts(status));
  }
  if (!status.finishedAt) return '';
  const done = t('mem.judge.done', counts(status));
  return status.error ? `${done} ${t('mem.judge.failed', { reason: t(judgeErrorKey(status.error)) })}` : done;
}

/** The note under a waiting entry the model left to the user, or whose decision was taken back; '' for none. */
export function leftNote(left, key) {
  const row = left && Object.hasOwn(left, key) ? left[key] : null;
  if (!row) return '';
  if (row.why === 'undone') return t('mem.judge.takenBack');
  if (row.why === 'global') return t('mem.judge.heldGlobal');
  if (row.why === 'risky') return t('mem.judge.heldRisky');
  return row.note ? t('mem.judge.leftNote', { note: row.note }) : t('mem.judge.leftPlain');
}

/** The part of a repaint that finds the focused control again. */
const FOCUS_ATTR = 'judge';

/**
 * @param {{call: (fn: string, ...args: unknown[]) => Promise<object>, load: () => void}} w the window's hooks
 */
export function createJudgeFlow(w) {
  /** memory:judge-status's last answer, or null: main does not know the job, the block stays hidden. */
  let info = null;
  /** An i18n key to show under the block, or null. */
  let error = null;
  let calling = false;
  let askingUndoAll = false;
  let logOpen = false;

  /** One call at a time; its refusal is shown, and the list is read again either way. */
  async function ask(keyOf, fn, ...args) {
    if (calling) return;
    calling = true;
    error = null;
    let res = null;
    try {
      res = await w.call(fn, ...args);
    } finally {
      calling = false;
    }
    askingUndoAll = false;
    if (!res || !res.ok) error = keyOf(res && res.reason);
    w.load();
  }

  function control(tag, cls, name, text) {
    const node = el(tag, cls, text);
    node.dataset[FOCUS_ATTR] = name;
    return node;
  }

  function button(cls, name, text, off, onClick) {
    const b = control('button', `port-btn mem-inbox__btn${cls ? ` ${cls}` : ''}`, name, text);
    b.type = 'button';
    b.disabled = off;
    b.addEventListener('click', onClick);
    return b;
  }

  function autoSwitch(off) {
    const label = el('label', 'mem-auto__row');
    const box = control('input', 'mem-auto__switch', 'auto');
    box.type = 'checkbox';
    box.setAttribute('role', 'switch');
    box.checked = info.auto === true;
    box.disabled = off;
    box.addEventListener('change', () => ask(judgeStartKey, 'memoryJudgeAuto', box.checked));
    label.title = t('mem.judge.autoHint');
    label.append(box, el('span', 'mem-auto__text', t('mem.judge.auto')));
    return label;
  }

  function logRow(d, off) {
    const li = el('li', d.undone ? 'mem-judge__row is-undone' : 'mem-judge__row');
    const mod = d.verdict === 'reject' ? 'reject' : 'approve';
    const project = String(d.project || '').split('/').pop() || '';
    const reason = d.reason ? ` (${t(`mem.inbox.reason.${d.reason}`)})` : '';
    li.append(
      el('span', `mem-judge__verdict mem-judge__verdict--${mod}`, t(VERDICT_KEYS[d.verdict] || 'mem.judge.verdict.one') + reason),
      el('span', 'mem-inbox__project', project),
      el('span', 'mem-auto__title', d.title),
      d.undone
        ? el('span', 'mem-inbox__date', t('mem.judge.undone'))
        : button('', `undo:${d.id}`, t('mem.auto.undo'), off, () => ask(judgeUndoKey, 'memoryJudgeUndo', d.id)),
    );
    if (d.note) li.append(el('p', 'hint mem-judge__note', d.note));
    return li;
  }

  /** "Undo all" of the newest run: it is asked twice. */
  function undoAll(off) {
    const last = info.decisions[0];
    const open = last ? info.decisions.filter((d) => d.run === last.run && !d.undone) : [];
    if (open.length < 2) return [];
    if (!askingUndoAll) {
      return [
        button('', 'undo-all', t('mem.judge.undoAll'), off, () => {
          askingUndoAll = true;
          w.load();
        }),
      ];
    }
    const question = el('p', 'mem-inbox__ask', t('mem.judge.undoAllAsk', { count: open.length }));
    question.setAttribute('role', 'alert');
    return [
      question,
      // Cancel comes first: the focus lands there after the repaint.
      button('', 'undo-all', t('mem.inbox.cancel'), off, () => {
        askingUndoAll = false;
        w.load();
      }),
      button('port-btn--kill', 'undo-all-yes', t('mem.judge.undoAllYes'), off, () => ask(judgeUndoKey, 'memoryJudgeUndoRun', last.run)),
    ];
  }

  function log(off) {
    const box = el('details', 'mem-judge__log');
    box.open = logOpen;
    box.addEventListener('toggle', () => {
      logOpen = box.open;
    });
    const list = el('ul', 'mem-judge__list');
    for (const d of info.decisions) list.append(logRow(d, off));
    box.append(control('summary', 'mem-judge__summary', 'log', t('mem.judge.log', { count: info.decisions.length })), list);
    return box;
  }

  return {
    /** Read on every repaint of the window. */
    setStatus(res) {
      info = res && res.ok && res.status && Array.isArray(res.decisions) ? res : null;
    },
    reset() {
      error = null;
      askingUndoAll = false;
      logOpen = false;
    },
    note: (key) => (info ? leftNote(info.left, key) : ''),
    /**
     * @param {{waiting: number, locked: boolean}} opts waiting = entries and pairs in the list;
     *   locked = a draft is open, a repaint would throw it away
     * @returns {HTMLElement|null}
     */
    block({ waiting, locked }) {
      if (!info) return null;
      const { status } = info;
      const section = el('section', 'mem-judge');
      section.setAttribute('aria-label', t('mem.judge.title'));
      const bar = el('div', 'mem-judge__bar');
      const off = locked || calling;
      if (status.running) bar.append(button('', 'go', t('mem.judge.stop'), off || status.stopping === true, () => ask(judgeStartKey, 'memoryJudgeStop')));
      else bar.append(button('mem-inbox__btn--approve', 'go', t('mem.judge.button', { count: waiting }), off || info.busy === true || waiting === 0, () => ask(judgeStartKey, 'memoryJudgeStart')));
      bar.append(autoSwitch(off));
      section.append(bar, el('p', 'hint', t('mem.judge.hint', { days: info.keepDays })));
      const line = judgeLine(status);
      const said = el('p', status.error && !status.running ? 'mem-inbox__note mem-inbox__note--warn' : 'mem-judge__line', line);
      // Always there, so a screen reader hears the change.
      said.setAttribute('role', 'status');
      section.append(said);
      if (info.decisions.length) {
        // An undo during a run would race the batch in flight: main refuses it too.
        const held = off || status.running;
        const undo = el('div', 'mem-judge__bar');
        undo.append(...undoAll(held));
        if (undo.children.length) section.append(undo);
        section.append(log(held));
      }
      if (error) {
        const err = el('p', 'hint is-fail', t(error));
        err.setAttribute('role', 'alert');
        section.append(err);
      }
      return section;
    },
    /** Which control of the block has the keyboard, or null; ask before a repaint. */
    focused() {
      const node = document.activeElement;
      return (node && node.dataset && node.dataset[FOCUS_ATTR]) || null;
    },
    /** Puts the keyboard back on that control, or on the block's button when it is gone. */
    refocus(section, name) {
      if (!section || !name) return;
      const controls = [...section.querySelectorAll('[data-judge]')].filter((n) => !n.disabled);
      const target = controls.find((n) => n.dataset[FOCUS_ATTR] === name) || controls[0];
      if (target) target.focus();
    },
  };
}
