// ============================================================================
// LunaCore - Luna's Work: a playtest without a valid report is inconclusive
// ----------------------------------------------------------------------------
// A Playtester that timed out, crashed, answered garbage or never got an app
// (staging held or a deploy failed) measured nothing. Recording 0 for it would
// let the score-drop rule revert good work on main.
// ============================================================================

'use strict';

const { ENVIRONMENT_REASONS } = require('./lunasworkRules');

const MAX_DETAIL_CHARS = 300;

const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const inconclusive = (detail) => ({
  reason: ENVIRONMENT_REASONS.noReport,
  detail: String(detail).slice(0, MAX_DETAIL_CHARS),
  errors: [],
});

/**
 * @param {{ok?:boolean, error?:string, detail?:string, report?:object}} res the Playtester's answer
 * @returns {{reason:string, detail:string, errors:string[]}|null} null when it holds a report
 */
function noReportOf(res) {
  if (res.ok === true && isObj(res.report)) return null;
  if (res.ok === true) return inconclusive('the Playtester answered without a report');
  return inconclusive(`${res.error || 'failed'}${res.detail ? `: ${res.detail}` : ''}`);
}

/**
 * Why the iteration's history record carries no score, or null when it does.
 * Also covers a staging failure, which is deliberately not `current.inconclusive`
 * (its card is work for the run, so it is neither paused for nor hidden from
 * the Critic).
 * @param {{inconclusive?:object|null, playtest?:{ok?:boolean, error?:string}|null}} current
 */
function recordInconclusive(current) {
  if (current.inconclusive) return current.inconclusive;
  const playtest = current.playtest;
  return playtest && playtest.ok === false ? inconclusive(playtest.error || 'no playtest') : null;
}

module.exports = { noReportOf, recordInconclusive };
