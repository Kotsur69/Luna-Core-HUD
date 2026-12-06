// ============================================================================
// LunaCore - Luna's Work: answer a pending decision from the HUD
// ----------------------------------------------------------------------------
// One button per option (the default marked), plus a one-line box where the
// decision takes free text (masked for a secret, e.g. an error-tracking DSN:
// from the HUD it never passes through the cloud). Used by the Settings run
// panel (lunasworkPanel.js) and the dashboard overlay (lunasworkDashboard.js).
//
// Both lists are rebuilt on every lunaswork:event, so a half-typed answer is
// kept in `drafts` (keyed runId:id) across repaints. Main checks the answer
// exactly as it checks the phone's (src/lunasworkansweripc.js) and asks
// natively before a risky approval. Every value is painted with textContent.
// ============================================================================

'use strict';

import { t } from './util.js';

const MAX_FREE_TEXT = 500;

// ---- pure helpers (tested) -----------------------------------------------------

/**
 * What a decision lets Mati answer: its options (the default marked), whether
 * free text is allowed, and whether that text is a secret to mask.
 * @param {{kind?:string, options?:string[], defaultAnswer?:string|null, freeText?:boolean}} d
 * @returns {{options:{value:string, isDefault:boolean}[], freeText:boolean, masked:boolean}}
 */
export function answerChoices(d) {
  const options = Array.isArray(d && d.options) ? d.options.filter((o) => typeof o === 'string' && o) : [];
  return {
    options: options.map((value) => ({ value, isDefault: value === d.defaultAnswer })),
    freeText: !!(d && d.freeText === true),
    masked: !!(d && d.kind === 'secret'),
  };
}

/** The i18n key for a refused answer or feedback. */
export function answerErrorKey(reason) {
  return `lw.err.${typeof reason === 'string' && /^[A-Za-z-]{1,40}$/.test(reason) ? reason : 'failed'}`;
}

/** The drafts key of one decision of one run. */
export const draftKey = (runId, id) => `${runId}:${id}`;

/**
 * Drops drafts of decisions that are no longer pending (answered on the phone,
 * run ended): a typed secret does not linger in memory. Mutates `drafts`.
 */
export function pruneDrafts(drafts, runId, decisions) {
  const live = new Set((Array.isArray(decisions) ? decisions : []).map((d) => draftKey(runId, d && d.id)));
  for (const key of [...drafts.keys()]) if (!live.has(key)) drafts.delete(key);
}

// Across repaints (the lists are rebuilt on every lunaswork:event): answers
// still on their way, and the last refusal shown per decision.
const inflight = new Set();
const notes = new Map();

// ---- DOM -------------------------------------------------------------------------

function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
}

function errorText(reason) {
  const key = answerErrorKey(reason);
  const text = t(key);
  return text === key ? t('lw.err.failed') : text;
}

/**
 * Runs `rebuild` (which replaces the decision lists) and puts the focus and
 * caret back into the answer box that had them, if it is still there.
 * @param {()=>void} rebuild
 */
export function keepAnswerFocus(rebuild) {
  const active = typeof document !== 'undefined' ? document.activeElement : null;
  const key = active && active.dataset ? active.dataset.lwDraftKey : undefined;
  const range = key ? [active.selectionStart, active.selectionEnd] : null;
  rebuild();
  if (!key) return;
  const again = [...document.querySelectorAll('input[data-lw-draft-key]')].find((n) => n.dataset.lwDraftKey === key);
  if (!again) return;
  again.focus();
  try {
    again.setSelectionRange(range[0], range[1]);
  } catch {
    // A password box may not support selection ranges: the focus alone is enough.
  }
}

/**
 * The answer controls of one decision.
 * @param {{id:number, kind?:string, options:string[], defaultAnswer:string|null, freeText?:boolean}} d
 * @param {{runId:string, drafts:Map<string,string>, optionLabel:(o:string)=>string,
 *   onAnswered:(status:object)=>void}} ctx
 * @returns {HTMLElement}
 */
export function decisionAnswerControls(d, { runId, drafts, optionLabel, onAnswered }) {
  const choices = answerChoices(d);
  const wrap = el('div', 'lw-run__decision-actions');
  const msg = el('span', 'termcustom__hint');
  msg.setAttribute('role', 'status');
  const controls = [];
  const key = draftKey(runId, d.id);

  async function send(answer) {
    if (!answer || inflight.has(key)) return;
    inflight.add(key);
    notes.delete(key);
    controls.forEach((c) => { c.disabled = true; });
    msg.textContent = '';
    msg.classList.remove('is-bad');
    let res;
    try {
      res = await window.lunacore.lunasworkAnswer(runId, d.id, answer);
    } catch {
      res = { ok: false, reason: 'failed' };
    } finally {
      inflight.delete(key);
    }
    if (res && res.ok) {
      drafts.delete(key);
      onAnswered(res.status);
      return;
    }
    notes.set(key, errorText(res && res.reason));
    // Repaint: a list rebuilt while the answer was out has its controls disabled.
    onAnswered(null);
  }

  for (const o of choices.options) {
    const label = o.isDefault ? `${optionLabel(o.value)} (${t('lw.decision.default')})` : optionLabel(o.value);
    const button = el('button', 'pad-send', label);
    button.type = 'button';
    button.addEventListener('click', () => send(o.value));
    controls.push(button);
    wrap.append(button);
  }

  if (choices.freeText) {
    const form = el('form', 'lw-run__decision-free');
    form.noValidate = true;
    const input = el('input', 'mc-input');
    input.type = choices.masked ? 'password' : 'text';
    input.maxLength = MAX_FREE_TEXT;
    input.autocomplete = 'off';
    input.spellcheck = false;
    input.placeholder = t(choices.masked ? 'lw.answer.secret' : 'lw.answer.free');
    input.value = drafts.get(key) || '';
    input.dataset.lwDraftKey = key;
    input.addEventListener('input', () => drafts.set(key, input.value));
    const submit = el('button', 'pad-send', t('lw.answer.send'));
    submit.type = 'submit';
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      send(input.value.trim());
    });
    controls.push(input, submit);
    form.append(input, submit);
    wrap.append(form);
  }

  // State kept across repaints: an answer still on its way, the last refusal.
  if (inflight.has(key)) controls.forEach((c) => { c.disabled = true; });
  if (notes.has(key)) {
    msg.textContent = notes.get(key);
    msg.classList.add('is-bad');
  }
  wrap.append(msg);
  return wrap;
}
