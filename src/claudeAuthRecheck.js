// ============================================================================
// LunaCore - re-checking a Claude account token the server rejected (401)
// ----------------------------------------------------------------------------
// A 401 marks the account dead (src/claudeaccounts.js markAuthFailed) and the
// picker skips it. Not every 401 is a revoked token: a brief server hiccup or
// a tab that still held an older token reads the same. The mark used to stay
// until Mati clicked "Token works again" - and the token was often fine.
//
// So a marked account is re-checked on its OWN token, on a backoff from the
// moment it was marked: 2, 10 and 30 minutes, then hourly.
//
//   probe    one headless `claude -p` on haiku: no tools, no MCP servers, no
//            settings, no session file. A revoked token is refused before any
//            inference, so a dead token costs nothing to check; a live one
//            costs one tiny haiku answer, once.
//   ok       the answer came back, or a usage limit did (that is past the auth
//            check) -> the 401 mark is lifted (clearAuthFailed: a cooldown on
//            the same account stays), logged, onRecovered fires
//   rejected 401 / authentication_error again -> next step of the backoff
//   unknown  timeout, no claude, a server error -> next step, never cleared
//
// A mark lifted by hand, or an account removed, is forgotten; a new mark
// starts the backoff over. Ticks never overlap. Never throws.
// ============================================================================

'use strict';

const { isUsageLimitText } = require('./orchestraPlanWait');

const MIN = 60 * 1000;
/** Delay before each re-check, from the mark; the last one repeats. */
const RECHECK_STEPS_MS = Object.freeze([2 * MIN, 10 * MIN, 30 * MIN, 60 * MIN]);
/** How often main calls tick(). */
const TICK_MS = MIN;
const PROBE_TIMEOUT_MS = 90 * 1000;
const PROBE_PROMPT = 'Reply with the single word OK.';
const PROBE_ARGS = Object.freeze([
  '-p',
  '--output-format', 'json',
  '--model', 'haiku',
  '--tools', '',
  '--setting-sources', '',
  '--strict-mcp-config',
  '--mcp-config', JSON.stringify({ mcpServers: {} }),
  '--no-session-persistence',
]);
// The server's words for a token it does not accept (src/claudeauthfail.js, minus "/login").
const REJECTED_RE = /OAuth (?:access )?token (?:is invalid|has (?:been revoked|expired))|API Error: 401\b|\b401\b.*(?:unauthori[sz]ed|invalid)|authentication_error/i;
// Inherited credentials that would beat the account's token (an API key wins over an OAuth token).
const CREDENTIAL_KEY_RE = /^(?:ANTHROPIC_|CLAUDE_CODE_OAUTH_TOKEN$|CLAUDECODE$|CLAUDE_CODE_ENTRYPOINT$)/i;
const MAX_LOG_CHARS = 200;

const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const text = (v) => (typeof v === 'string' ? v : '');
const errText = (err) => String((err && err.message) || err).slice(0, MAX_LOG_CHARS);

/**
 * What one probe answer says about the token.
 * @param {unknown} res execClaude's {stdout} | {error, detail?, stderr?}
 * @returns {'ok'|'rejected'|'unknown'}
 */
function probeVerdict(res) {
  if (!isObj(res)) return 'unknown';
  const said = [text(res.detail), text(res.stderr)].join('\n');
  // A rejection wins over anything else the same answer says.
  if (REJECTED_RE.test(said)) return 'rejected';
  if (res.error === 'limit') return 'ok';
  if (res.error || typeof res.stdout !== 'string') return 'unknown';
  let envelope;
  try {
    envelope = JSON.parse(res.stdout);
  } catch {
    return 'unknown';
  }
  if (!isObj(envelope)) return 'unknown';
  if (envelope.is_error !== true) return 'ok';
  const result = text(envelope.result);
  if (REJECTED_RE.test(result)) return 'rejected';
  // A usage limit is reported only after the token was accepted.
  return isUsageLimitText(result) ? 'ok' : 'unknown';
}

/**
 * The probe's env: `base` without any inherited Claude / Anthropic credential,
 * with the account's own token layer on top. Null when the layer holds no
 * token (nothing to check).
 * @param {Record<string,string>} base
 * @param {Record<string,string>} layer claudeaccounts.authLayerOf(id)
 * @returns {Record<string,string>|null}
 */
function probeEnv(base, layer) {
  if (!isObj(layer) || typeof layer.CLAUDE_CODE_OAUTH_TOKEN !== 'string' || !layer.CLAUDE_CODE_OAUTH_TOKEN) return null;
  const kept = Object.entries(isObj(base) ? base : {}).filter(([k]) => !CREDENTIAL_KEY_RE.test(k));
  return { ...Object.fromEntries(kept), ...layer };
}

/**
 * @param {{
 *   accounts: {authFailedAccounts:Function, authLayerOf:Function, clearAuthFailed:Function},
 *   runProbe: (id:string, env:Record<string,string>) => Promise<object>,
 *   baseEnv?: () => Record<string,string>,
 *   now?: () => number,
 *   log?: (line:string) => void,
 *   onRecovered?: (account:{id:string, label:string}) => void,
 * }} deps
 */
function createAuthRecheck({ accounts, runProbe, baseEnv = () => process.env, now = Date.now, log = () => {}, onRecovered = () => {} }) {
  /** id -> {since, attempt, nextAt}: one entry per mark being re-checked. */
  const plans = new Map();
  let running = false;

  const stepAfter = (attempt) => RECHECK_STEPS_MS[Math.min(attempt, RECHECK_STEPS_MS.length - 1)];

  /** The re-check plan of a marked account; a new mark (another `since`) starts over. */
  function planFor(account) {
    const known = plans.get(account.id);
    if (known && known.since === account.since) return known;
    const plan = { since: account.since, attempt: 0, nextAt: account.since + stepAfter(0) };
    plans.set(account.id, plan);
    return plan;
  }

  async function checkOne(account, plan) {
    const env = probeEnv(baseEnv(), accounts.authLayerOf(account.id));
    let verdict = 'unknown';
    if (env) {
      try {
        verdict = probeVerdict(await runProbe(account.id, env));
      } catch (err) {
        log(`[accounts] re-check of "${account.label}" failed: ${errText(err)}`);
      }
    }
    if (verdict === 'ok') {
      // Only the mark this probe checked: a newer 401 during the probe stays (a new plan picks it up).
      const res = accounts.clearAuthFailed(account.id, account.since);
      if (res && res.ok === false) {
        log(`[accounts] "${account.label}" token works again, but the mark was not saved (${res.error || 'error'})`);
      } else {
        plans.delete(account.id);
        if (res && res.changed === false) return;
        log(`[accounts] "${account.label}" token works again - the 401 mark is lifted`);
        onRecovered({ id: account.id, label: account.label });
        return;
      }
    }
    plan.attempt += 1;
    plan.nextAt = now() + stepAfter(plan.attempt);
    if (verdict === 'rejected') log(`[accounts] "${account.label}" token still rejected - next check in ${Math.round(stepAfter(plan.attempt) / MIN)} min`);
  }

  /** One pass over the marked accounts whose next check is due. */
  async function tick() {
    if (running) return;
    running = true;
    try {
      let marked;
      try {
        marked = accounts.authFailedAccounts();
      } catch (err) {
        log(`[accounts] re-check: account list unreadable: ${errText(err)}`);
        return;
      }
      const list = (Array.isArray(marked) ? marked : []).filter((a) => isObj(a) && typeof a.id === 'string' && Number.isFinite(a.since));
      const ids = new Set(list.map((a) => a.id));
      for (const id of [...plans.keys()]) if (!ids.has(id)) plans.delete(id);
      for (const account of list) {
        const plan = planFor(account);
        if (now() >= plan.nextAt) await checkOne(account, plan);
      }
    } finally {
      running = false;
    }
  }

  let timer = null;
  /** Ticks every TICK_MS until stop(); the timer never keeps the app alive. */
  function start(setIntervalImpl = setInterval) {
    if (timer) return;
    timer = setIntervalImpl(() => {
      tick().catch((err) => log(`[accounts] re-check tick failed: ${errText(err)}`));
    }, TICK_MS);
    if (timer && typeof timer.unref === 'function') timer.unref();
  }
  function stop(clearIntervalImpl = clearInterval) {
    if (timer) clearIntervalImpl(timer);
    timer = null;
  }

  return { tick, start, stop };
}

module.exports = {
  RECHECK_STEPS_MS,
  TICK_MS,
  PROBE_TIMEOUT_MS,
  PROBE_PROMPT,
  PROBE_ARGS,
  probeVerdict,
  probeEnv,
  createAuthRecheck,
};
