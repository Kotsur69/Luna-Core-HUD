// ============================================================================
// LunaCore - Mission Control: helpers shared by the Mission Control widgets
// ----------------------------------------------------------------------------
// The model picker (one pref, missionModel, read by both widgets; it offers
// agy too, which runs the lean jobs and is refused for mail), the error
// reason -> i18n key table, and the "$0.04" cost suffix. Every job result from
// main carries `costUsd`, and showing it is the point: these are real model
// calls, and the user should see what a scan costs before making it a habit.
// ============================================================================

'use strict';

import { t } from './util.js';
import { agyModelLabel } from '../../workerModels.js';

const ERROR_KEYS = {
  'no-claude': 'mc.err.noClaude',
  timeout: 'mc.err.timeout',
  'bad-json': 'mc.err.badJson',
  'cli-error': 'mc.err.cli',
  'no-connector': 'mc.err.noConnector',
  busy: 'mc.err.busy',
  'nothing-approved': 'mc.err.nothingApproved',
  'bad-draft': 'mc.err.badDraft',
  'not-created': 'mc.err.notCreated',
  'maybe-created': 'mc.err.maybeCreated',
  empty: 'mc.err.empty',
  'bad-range': 'mc.err.badRange',
  'gcal-no-client': 'mc.err.gcalNoClient',
  'gcal-not-connected': 'mc.err.gcalNotConnected',
  'gcal-auth': 'mc.err.gcalAuth',
  'gcal-denied': 'mc.err.gcalDenied',
  'gcal-timeout': 'mc.err.gcalTimeout',
  'gcal-network': 'mc.err.gcalNetwork',
  'gcal-failed': 'mc.err.gcalFailed',
  'gcal-scope': 'mc.err.gcalScope',
  'gcal-not-editable': 'mc.err.gcalNotEditable',
  'gh-missing': 'mc.err.ghMissing',
  'gh-auth': 'mc.err.ghAuth',
  'gh-timeout': 'mc.err.ghTimeout',
  'gh-failed': 'mc.err.ghFailed',
  'trending-failed': 'mc.err.trendingFailed',
  'trending-timeout': 'mc.err.trendingTimeout',
  'news-not-setup': 'mc.err.newsNotSetup',
  'news-no-python': 'mc.err.newsNoPython',
  'news-setup-failed': 'mc.err.newsSetupFailed',
  'news-fetch-failed': 'mc.err.newsFetchFailed',
  'news-timeout': 'mc.err.newsTimeout',
  'news-nothing-selected': 'mc.err.newsNothing',
  'rate-limited': 'mc.news.err.rate-limited',
  // The inbox cleanup on agy reads Gmail itself (src/gmailinbox.js).
  'gmail-inbox-not-connected': 'mc.err.gmailInboxNotConnected',
  'gmail-not-connected': 'mc.err.gmailInboxNotConnected',
  'gmail-no-client': 'mc.err.gmailNoClient',
  'gmail-auth': 'mc.err.gmailAuth',
  'gmail-scope': 'mc.err.gmailScope',
  'gmail-api-disabled': 'mc.err.gmailApiDisabled',
  'gmail-denied': 'mc.err.gmailDenied',
  'gmail-timeout': 'mc.err.gmailTimeout',
  'gmail-network': 'mc.err.gmailNetwork',
  'gmail-no-email': 'mc.err.gmailNoEmail',
  'gmail-gone': 'mc.err.gmailFailed',
  'gmail-failed': 'mc.err.gmailFailed',
  // Jobs on Antigravity (src/missionrunner.js runAgyJob).
  'agy-needs-claude': 'mc.err.agyNeedsClaude',
  'no-agy-profile': 'mc.err.noAgyProfile',
  'no-agy': 'mc.err.noAgy',
  'agy-bad-model': 'mc.err.agyBadModel',
  'agy-timeout': 'mc.err.agyTimeout',
  'agy-limit': 'mc.err.agyLimit',
  'agy-failed': 'mc.err.agyFailed',
  generic: 'mc.err.generic',
};

/** Picker labels that are not just the capitalized model name. */
const MODEL_LABELS = { agy: 'Antigravity (agy)' };

/** Human message for a failed job's `reason`; unknown reasons -> generic. */
export function errorText(reason) {
  return t(ERROR_KEYS[reason] || ERROR_KEYS.generic);
}

/** " · $0.04" when a cost is known, '' otherwise. */
export function costSuffix(costUsd) {
  return typeof costUsd === 'number' ? ` · $${costUsd.toFixed(costUsd < 0.01 ? 4 : 2)}` : '';
}

/** A picker entry: main sends {id, name}; a bare id string is also accepted. */
function modelEntry(m) {
  if (m && typeof m === 'object') return { id: String(m.id), name: String(m.name || m.id) };
  const id = String(m);
  return { id, name: agyModelLabel(id) || MODEL_LABELS[id] || id.charAt(0).toUpperCase() + id.slice(1) };
}

/**
 * Fills a <select> with the allowed models (Claude models, agy and the live
 * `agy models` variants) and persists a change to the missionModel pref.
 * Main re-checks the value, so this is convenience only. A stored variant
 * that is no longer on the list still shows as its id, so the select never
 * silently displays another model than the one main runs.
 * @param {HTMLSelectElement} select
 * @param {{model:string, models:Array<{id:string, name:string}|string>}} config
 */
export function bindModelSelect(select, config) {
  const entries = (Array.isArray(config.models) ? config.models : []).map(modelEntry);
  if (config.model && !entries.some((e) => e.id === config.model)) entries.push(modelEntry(config.model));
  select.replaceChildren(
    ...entries.map((e) => {
      const opt = document.createElement('option');
      opt.value = e.id;
      opt.textContent = e.name;
      return opt;
    })
  );
  select.value = config.model;
  select.addEventListener('change', () => {
    window.lunacore.setUiPrefs({ missionModel: select.value }).catch(() => {
      // Pref write failed - the select still shows the choice for this mount,
      // and main keeps using the last persisted model; nothing to undo.
    });
  });
}

/**
 * .catch() handler for a mission IPC call: logs the real error for debugging
 * and hands the widget the same typed failure main would have sent.
 */
export function ipcFailed(err) {
  console.error('[mission] ipc failed:', err && err.message);
  return { ok: false, reason: 'generic' };
}

/** Status line helper: text + an error modifier the CSS colours. */
export function setStatus(el, text, isError = false) {
  el.textContent = text;
  el.classList.toggle('is-fail', isError);
}
