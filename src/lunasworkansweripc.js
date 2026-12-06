// ============================================================================
// LunaCore - Luna's Work: answer a decision and send feedback from the HUD
// ----------------------------------------------------------------------------
// Until now both could only come from the phone (cloud `todos` scope,
// lunasworkDecisions.answersFromTodoPeers / lunasworkFeedback.feedbackFromTodoPeers).
// The PC comes first: the same two actions, straight into the controller.
//
// lunaswork:answer   {runId, id, answer} -> {ok, status} | {ok:false, reason}
// lunaswork:feedback {runId, text}       -> {ok, id, status} | {ok:false, reason}
//
// Exactly these keys. The pre-filter here matches the phone path's, and the
// real check is the controller's own (answerDecision -> acceptedAnswer,
// createItem), so the HUD and the phone accept exactly the same answers.
// The author of HUD feedback is always 'mati', never read from the payload:
// the renderer can steer the run with Mati's authority, as the phone (any
// holder of his cloud session) already can; createItem caps items per run.
// An answer that does what the safe default would not (needsConfirm: a risky
// approval, a spend, a secret, a client's scope) takes a second, native yes
// (confirmAnswer), whose text is built here: a compromised renderer cannot
// do it with one message. Only the main window may call (isTrustedSender).
// ============================================================================

'use strict';

const { MAX_FREE_TEXT, APPROVE } = require('./lunasworkDecisions');
const { MAX_TEXT: MAX_FEEDBACK_TEXT, cleanText } = require('./lunasworkFeedback');
const { RUN_ID_RE } = require('./lunasworkWheel');
const { publicStatus } = require('./lunasworkStatus');

/** Decisions whose `approve` needs Mati's native confirmation on the PC. */
const RISKY_KINDS = Object.freeze(['production', 'featureDelete', 'designChange', 'outOfScope']);
// Answers that keep the safe side: never confirmed.
const HOLD_ANSWERS = Object.freeze(['reject', 'no', 'skip']);
const MAX_SHOWN_TEXT = 200;
// Bidi overrides and zero-width characters: model-written text must not reorder the dialog.
const INVISIBLE_RE = /[​-‏‪-‮⁦-⁩﻿]/g;
// Two sends inside this gap are one double click.
const FEEDBACK_GAP_MS = 1000;
// Transport cap only: like the phone, longer text is cleaned and cut to
// MAX_FEEDBACK_TEXT by createItem, not refused. This just bounds the message.
const MAX_FEEDBACK_PAYLOAD = MAX_FEEDBACK_TEXT * 10;

const ANSWER_REASONS = new Set(['no-run', 'unknownDecision', 'alreadyAnswered', 'badAnswer']);
const FEEDBACK_REASONS = new Set(['no-run', 'otherRun', 'feedbackFull', 'badText', 'badFeedback']);

const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const hasOnly = (obj, keys) => Object.keys(obj).every((k) => keys.includes(k));

/**
 * The answer payload, or null. The phone path's pre-filter
 * (answersFromTodoPeers): a run id, a positive integer id, a string answer.
 * @returns {{runId:string, id:number, answer:string}|null}
 */
function parseAnswerRequest(req) {
  if (!isObj(req) || !hasOnly(req, ['runId', 'id', 'answer'])) return null;
  const { runId, id, answer } = req;
  if (typeof runId !== 'string' || !RUN_ID_RE.test(runId)) return null;
  if (!Number.isSafeInteger(id) || id <= 0) return null;
  if (typeof answer !== 'string' || !answer || answer.length > MAX_FREE_TEXT * 2) return null;
  return { runId, id, answer };
}

/**
 * The feedback payload, or null. The phone path's pre-filter
 * (feedbackUnit / feedbackFromTodoPeers): a run id and text that is not empty
 * once cleaned.
 * @returns {{runId:string, text:string}|null}
 */
function parseFeedbackRequest(req) {
  if (!isObj(req) || !hasOnly(req, ['runId', 'text'])) return null;
  const { runId, text } = req;
  if (typeof runId !== 'string' || !RUN_ID_RE.test(runId)) return null;
  if (typeof text !== 'string' || text.length > MAX_FEEDBACK_PAYLOAD || !cleanText(text)) return null;
  return { runId, text };
}

/** The pending decision `id` of the controller's status, or null. */
function pendingDecision(status, id) {
  const list = isObj(status) && Array.isArray(status.pendingDecisions) ? status.pendingDecisions : [];
  return list.find((d) => isObj(d) && d.id === id) || null;
}

/**
 * True when this answer needs the native confirmation: one that does what the
 * safe default would not. Approving a risky kind; any answer to a client's
 * scope change but "no"; a secret other than skip (where reports go); and,
 * for a generic decision (kind 'other': the paid-asset spend gates, the second
 * opinion), anything but its default.
 */
function needsConfirm(decision, answer) {
  if (!decision || HOLD_ANSWERS.includes(answer)) return false;
  if (RISKY_KINDS.includes(decision.kind)) return answer === APPROVE;
  if (decision.kind === 'clientScope' || decision.kind === 'secret') return true;
  if (decision.kind === 'other') return answer !== decision.defaultAnswer;
  return false;
}

const shown = (v) => (typeof v === 'string' ? v.replace(INVISIBLE_RE, '').replace(/\s+/g, ' ').trim() : '');
const quoted = (v) => {
  const text = shown(v);
  if (!text) return '';
  return `"${text.length > MAX_SHOWN_TEXT ? `${text.slice(0, MAX_SHOWN_TEXT - 1)}…` : text}"`;
};

/** The host a DSN answer sends reports to (never its key), or null. */
function dsnHost(answer) {
  const m = /^https?:\/\/[^@/\s]+@([^/:\s]+)/i.exec(typeof answer === 'string' ? answer.trim() : '');
  return m ? m[1].toLowerCase() : null;
}

/**
 * The native dialog's text: code-owned lines first (what kind of decision,
 * the answer, where a secret goes), the model-written question and detail
 * last, quoted, cut and stripped of invisible characters.
 * @returns {{message:string, detail:string}}
 */
function confirmText(decision, answer) {
  const kind = shown(decision.kind) || 'other';
  const lines = [];
  if (kind === 'secret') {
    const host = dsnHost(answer);
    lines.push(`Error reports from this project will go to: ${host || 'an address that is not a DSN'}`);
  } else {
    lines.push(`Answer: ${quoted(answer)}`);
  }
  const question = quoted(decision.question);
  const detail = quoted(decision.detail);
  if (question) lines.push('', `Question: ${question}`);
  if (detail) lines.push(`Detail: ${detail}`);
  return { message: `Confirm this answer to a Luna's Work "${kind}" decision?`, detail: lines.join('\n') };
}

/**
 * @param {{ipcMain:object, controller:{answer:Function, feedback:Function, status:Function},
 *   isKnownProject:(id:string)=>boolean,
 *   confirmAnswer?:(text:{message:string, detail:string})=>Promise<boolean>,
 *   isTrustedSender?:(event:object)=>boolean,
 *   now?:()=>number}} deps  isTrustedSender: only the main window may call (main.js)
 */
function registerRunInputIpc({ ipcMain, controller, isKnownProject, confirmAnswer, isTrustedSender, now = Date.now }) {
  const statusOf = () => publicStatus(controller.status(), isKnownProject);
  const trusted = (event) => typeof isTrustedSender !== 'function' || isTrustedSender(event) === true;

  if (typeof controller.answer === 'function') {
    // One native confirmation at a time: a double click cannot stack another.
    let confirming = false;
    ipcMain.handle('lunaswork:answer', async (event, req) => {
      try {
        if (!trusted(event)) return { ok: false, reason: 'untrusted' };
        const p = parseAnswerRequest(req);
        if (!p) return { ok: false, reason: 'badAnswer' };
        // Fail closed: an answer is checked against the decision it names, or refused.
        const decision = pendingDecision(controller.status(), p.id);
        if (!decision) return { ok: false, reason: 'unknownDecision' };
        if (needsConfirm(decision, p.answer)) {
          if (typeof confirmAnswer !== 'function' || confirming) return { ok: false, reason: 'answer-busy' };
          confirming = true;
          let yes = false;
          try {
            yes = (await confirmAnswer(confirmText(decision, p.answer))) === true;
          } finally {
            confirming = false;
          }
          if (!yes) return { ok: false, reason: 'answer-declined' };
        }
        const res = controller.answer({ id: p.id, answer: p.answer, runId: p.runId });
        if (isObj(res) && res.ok === true) return { ok: true, status: statusOf() };
        const reason = isObj(res) && ANSWER_REASONS.has(res.reason) ? res.reason : 'failed';
        return { ok: false, reason };
      } catch (err) {
        console.error('[lunaswork] answer failed:', err && err.message);
        return { ok: false, reason: 'failed' };
      }
    });
  }

  if (typeof controller.feedback === 'function') {
    let lastAt = -Infinity;
    ipcMain.handle('lunaswork:feedback', (event, req) => {
      try {
        if (!trusted(event)) return { ok: false, reason: 'untrusted' };
        const p = parseFeedbackRequest(req);
        if (!p) return { ok: false, reason: 'badText' };
        const at = now();
        if (at - lastAt < FEEDBACK_GAP_MS) return { ok: false, reason: 'too-soon' };
        const res = controller.feedback({ runId: p.runId, text: p.text, author: 'mati' });
        if (isObj(res) && res.ok === true) {
          lastAt = at;
          return { ok: true, id: res.id, status: statusOf() };
        }
        const reason = isObj(res) && FEEDBACK_REASONS.has(res.reason) ? res.reason : 'failed';
        return { ok: false, reason };
      } catch (err) {
        console.error('[lunaswork] feedback failed:', err && err.message);
        return { ok: false, reason: 'failed' };
      }
    });
  }
}

module.exports = {
  RISKY_KINDS,
  FEEDBACK_GAP_MS,
  MAX_FEEDBACK_PAYLOAD,
  parseAnswerRequest,
  parseFeedbackRequest,
  needsConfirm,
  confirmText,
  dsnHost,
  registerRunInputIpc,
};
