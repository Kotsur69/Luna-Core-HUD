// ============================================================================
// LunaCore - per-tab Claude account failover
// ----------------------------------------------------------------------------
// When the account a tab's `claude` runs on hits its usage limit, the tab is
// restarted on the next free account (src/claudeaccounts.js) with `--resume`
// of the same conversation plus a "continue" message (src/launch.js
// withAccountResume). Everything process-bound (the profile list, the session
// map, restarting a PTY, the IPC send) is injected, so this runs - and is
// tested - without Electron. src/main.js only wires it.
// ============================================================================

'use strict';

/** One tab moves accounts at most this often (a loop guard). */
const TAB_FAILOVER_MIN_GAP_MS = 60 * 1000;
/** A resume that did not start is typed this many times in all, then Mati is asked. */
const MAX_RESUME_ATTEMPTS = 2;

/** The terminal line shown when a tab continues on another account. */
function accountSwitchNotice(from, to, lang) {
  const text = lang === 'pl'
    ? `[LunaCore] Limit na koncie ${from}. Kontynuuje na koncie ${to}.`
    : `[LunaCore] Usage limit on ${from}. Continuing on ${to}.`;
  return `\x1b[2;33m${text}\x1b[0m\r\n`;
}

/** First message of a tab that waited for its own account's reset. No quotes in it. */
const LIMIT_RESET_MESSAGE = 'The usage limit has reset. Continue exactly where you left off.';

/** The terminal line shown when a tab continues on the account it waited for. */
function limitResetNotice(label, lang) {
  const text = lang === 'pl'
    ? `[LunaCore] Limit na koncie ${label} zresetowany. Kontynuuje.`
    : `[LunaCore] The limit on ${label} has reset. Continuing.`;
  return `\x1b[2;33m${text}\x1b[0m\r\n`;
}

/** The terminal line shown when the moved conversation did not start: again, or given up. */
function resumeFailedNotice(conversationId, retry, lang) {
  const pl = lang === 'pl';
  const text = retry
    ? (pl ? '[LunaCore] Rozmowa nie wznowila sie. Probuje jeszcze raz.' : '[LunaCore] The conversation did not resume. Trying once more.')
    : (pl
      ? `[LunaCore] Rozmowa nie wznowila sie. Wznow ja recznie: claude --resume ${conversationId}`
      : `[LunaCore] The conversation did not resume. Reopen it by hand: claude --resume ${conversationId}`);
  return `\x1b[2;33m${text}\x1b[0m\r\n`;
}

/**
 * The conversation a tab is on right now. The watcher's id follows /clear and
 * /resume typed in the tab; transcriptId is only the id the tab was launched
 * with, and that conversation may never have been written to disk.
 * @param {{watcher?: {sessionUuid?: string|null}|null, transcriptId?: string|null}} session
 * @returns {string|null}
 */
function liveConversationId(session) {
  return (session.watcher && session.watcher.sessionUuid) || session.transcriptId || null;
}

/**
 * @param {{
 *   accounts: {markLimited:Function, freeAccount:Function},
 *   getProfile: (profileId:string) => ({command?:string, args?:string[]}|null|undefined),
 *   withAccountResume: (command:string, uuid:string, task?:object|null) => string|null,
 *   restartSession: (session:object) => void,
 *   hasTranscript?: (session:object, conversationId:string) => boolean,
 *   resumeOutcome?: (session:object, conversationId:string) => Promise<string>,
 *   onResumeFailed?: (session:object) => void,
 *   send: (channel:string, payload:object) => void,
 *   isCurrent?: (session:object) => boolean,
 *   lang?: () => string|undefined,
 *   now?: () => number,
 *   defer?: (fn:() => void) => void,
 * }} deps
 *   resumeOutcome: whether the resumed CLI started (src/claudeResumeCheck.js);
 *     only 'failed' is acted on
 *   onResumeFailed: it did not, twice - the tab sits on a bare shell
 */
function createTabFailover(deps) {
  const now = deps.now || Date.now;
  const lang = deps.lang || (() => 'en');
  const isCurrent = deps.isCurrent || (() => true);
  const defer = deps.defer || setImmediate;
  const hasTranscript = deps.hasTranscript || (() => true);

  /**
   * True when `conversationId` can be reopened: the profile's command takes a
   * --resume and the conversation is on disk. Checked before the restart, which
   * kills the running CLI: a resume that cannot start leaves a dead tab.
   */
  function canResume(session, conversationId) {
    const profile = deps.getProfile(session.profileId);
    const base = profile ? [profile.command, ...(profile.args || [])].join(' ').trim() : '';
    if (!deps.withAccountResume(base, conversationId, session.launchTask || null)) return false;
    if (hasTranscript(session, conversationId)) return true;
    console.warn(`[accounts] tab ${session.id}: conversation ${conversationId} is not on disk - not moved to another account`);
    return false;
  }

  /**
   * Restarts the tab on `conversationId`, says so, and checks that the CLI
   * came up: one more try when it did not, then Mati is asked. `message`: the
   * first message instead of the "moved to another account" one.
   */
  function reopen(session, conversationId, notice, { message = null, attempt = 1 } = {}) {
    session.resumeId = conversationId;
    session.resumeMessage = message;
    deps.restartSession(session);
    sendNotice(session, notice);
    if (!deps.resumeOutcome) return;
    deps.resumeOutcome(session, conversationId).then((outcome) => {
      if (outcome !== 'failed') return;
      const retry = attempt < MAX_RESUME_ATTEMPTS;
      console.warn(`[accounts] tab ${session.id}: conversation ${conversationId} did not resume (attempt ${attempt} of ${MAX_RESUME_ATTEMPTS})`);
      const text = resumeFailedNotice(conversationId, retry, lang());
      if (retry) {
        reopen(session, conversationId, text, { message, attempt: attempt + 1 });
        return;
      }
      sendNotice(session, text);
      if (deps.onResumeFailed) deps.onResumeFailed(session);
    }).catch((err) => {
      console.warn(`[accounts] tab ${session.id}: resume check failed (${(err && err.message) || err})`);
    });
  }

  /**
   * Account failover for one tab. Marks the tab's account as cooling down and,
   * when another account is free, restarts the tab on it with `--resume` of
   * the same conversation plus "continue". A tab started before accounts were
   * set up (accountId null, plain Claude) moves to the free account straight
   * away. False: nothing switched, the caller waits the limit out as before.
   * @param {object} session
   * @param {number|null} resetsAt
   * @returns {boolean}
   */
  function failoverTab(session, resetsAt) {
    const conversationId = liveConversationId(session);
    if (session.readOnly || session.ownBackend || !conversationId) return false;
    const t = now();
    // The same account failing twice in a row this fast means the switch did not
    // help (e.g. a resume that cannot start) - stop and wait instead of looping.
    const sameAccount = session.lastFailoverFrom === (session.accountId || null);
    if (sameAccount && session.lastFailoverAt && t - session.lastFailoverAt < TAB_FAILOVER_MIN_GAP_MS) return false;
    if (!canResume(session, conversationId)) return false;
    const res = session.accountId
      ? deps.accounts.markLimited(session.accountId, resetsAt)
      : { from: { label: 'default login' }, switchTo: deps.accounts.freeAccount() };
    if (!res.switchTo) return false;
    session.lastFailoverAt = t;
    session.lastFailoverFrom = session.accountId || null;
    session.resumeId = conversationId;
    const notice = accountSwitchNotice(res.from.label, res.switchTo.label, lang());
    // Deferred: this runs inside the transcript watcher's read, which the
    // restart stops.
    defer(() => {
      if (!isCurrent(session)) return;
      reopen(session, conversationId, notice);
    });
    return true;
  }

  /**
   * A tab that waited for a reset (src/tabLimitWait.js) goes on: its
   * conversation reopens on the account that is free now, its own or another.
   * @param {object} session
   * @param {{id:string, label:string}} account the free account the restart will pick
   * @returns {boolean} false: the conversation cannot be reopened, nothing done
   */
  function continueTab(session, account) {
    const conversationId = liveConversationId(session);
    if (!conversationId || !canResume(session, conversationId)) return false;
    if (account.id === session.accountId) {
      reopen(session, conversationId, limitResetNotice(account.label, lang()), { message: LIMIT_RESET_MESSAGE });
      return true;
    }
    const from = deps.accounts.list().accounts.find((a) => a.id === session.accountId);
    reopen(session, conversationId, accountSwitchNotice(from ? from.label : '?', account.label, lang()));
    return true;
  }

  /**
   * The server rejected the tab's account token (401). The account is marked
   * dead (claudeaccounts markAuthFailed) and the tab resumes on the next
   * account, or on the default /login when none is left. A tab with no
   * account, its own backend, or the same account failing again within the
   * gap gets only a notice - restarting it would loop on the same token.
   * @param {object} session
   * @returns {boolean} the tab was restarted
   */
  function authFailoverTab(session) {
    const conversationId = liveConversationId(session);
    if (session.readOnly || session.ownBackend || !conversationId) return false;
    const from = session.accountId || null;
    if (!from) {
      sendNotice(session, authNotice(null, null, lang()));
      return false;
    }
    const t = now();
    const repeat = session.lastAuthFailFrom === from && t - (session.lastAuthFailAt || 0) < TAB_FAILOVER_MIN_GAP_MS;
    const res = deps.accounts.markAuthFailed(from);
    if (repeat || !res.from || !canResume(session, conversationId)) {
      sendNotice(session, authNotice(res.from && res.from.label, null, lang()));
      return false;
    }
    session.lastAuthFailAt = t;
    session.lastAuthFailFrom = from;
    session.resumeId = conversationId;
    const text = authNotice(res.from.label, res.next ? res.next.label : '', lang());
    // Deferred for the same reason as failoverTab's restart.
    defer(() => {
      if (!isCurrent(session)) return;
      reopen(session, conversationId, text);
    });
    return true;
  }

  function sendNotice(session, data) {
    deps.send('pty:data', { sessionId: session.id, data });
  }

  return { failoverTab, authFailoverTab, continueTab };
}

/**
 * The terminal line for a rejected token. `to`: null = nothing switched
 * (Mati has to act), '' = continuing on the default /login, else the label.
 */
function authNotice(from, to, lang) {
  const pl = lang === 'pl';
  const who = from || (pl ? 'domyslne logowanie' : 'the default login');
  const fix = pl
    ? 'Dodaj nowy token w Ustawienia -> Konta Claude (claude setup-token).'
    : 'Add a fresh token in Settings -> Claude accounts (claude setup-token).';
  const action = from ? fix : (pl ? 'Uruchom /login.' : 'Run /login.');
  const dest = to || (pl ? 'domyslnym logowaniu' : 'the default login');
  const text = to === null
    ? (pl
      ? `[LunaCore] Token konta ${who} odrzucony (401). Auto-kontynuacja wstrzymana. ${action}`
      : `[LunaCore] Token for ${who} was rejected (401). Auto-continue stopped. ${action}`)
    : (pl
      ? `[LunaCore] Token konta ${who} odrzucony (401). Kontynuuje na ${dest}. ${fix}`
      : `[LunaCore] Token for ${who} was rejected (401). Continuing on ${dest}. ${fix}`);
  return `\x1b[2;33m${text}\x1b[0m\r\n`;
}

module.exports = {
  createTabFailover,
  liveConversationId,
  accountSwitchNotice,
  authNotice,
  limitResetNotice,
  resumeFailedNotice,
  LIMIT_RESET_MESSAGE,
  TAB_FAILOVER_MIN_GAP_MS,
};
