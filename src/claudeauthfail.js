// ============================================================================
// LunaCore - rejected Claude token (401) detection
// ----------------------------------------------------------------------------
// When the server refuses a tab's OAuth token, the CLI writes an API-error
// entry like "Please run /login · API Error: 401 OAuth access token is
// invalid." It is shaped like a dropped request, but "continue" can never fix
// it: before this, auto-proceed pasted "continue" into the same dead token
// over and over. src/observer.js tells it apart from drops and limits with
// isAuthFailure(); src/main.js then moves the tab to another account.
// ============================================================================

'use strict';

const AUTH_STATUS = 401;
const AUTH_TEXT = /OAuth (?:access )?token (?:is invalid|has (?:been revoked|expired))|API Error: 401\b|authentication_error|Please run \/login/i;

/**
 * True when an API-error entry (already known to be one) means the token was
 * rejected rather than the connection dropped or a limit hit.
 * @param {object} entry a parsed transcript line
 * @param {string} body the entry's message text
 * @returns {boolean}
 */
function isAuthFailure(entry, body) {
  if (entry && entry.apiErrorStatus === AUTH_STATUS) return true;
  return AUTH_TEXT.test(String(body || ''));
}

module.exports = { isAuthFailure };
