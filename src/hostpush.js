// ============================================================================
// LunaCore - Web Push requests from a PC / host (main)
// ----------------------------------------------------------------------------
// docs/done_docs/DONE_REMOTE_HOST_PLAN.md H4. The `push` edge function sends the actual
// notification (supabase/functions/push); this side only says what happened:
//
//   chat events   approval needed, session done / failed (src/hostchat.js)
//   God Mode      a phone-started plan is ready / failed (src/hostgodmode.js),
//                 with the repo's folder name
//   usage         80 % and 95 % of the 5 h and weekly limits, once per window
//                 (a window is identified by its reset time), from wherever
//                 the PC puts its `usage` snapshot
//
// Each request carries a dedupe key; the function fires a key once. Only the
// event, this machine's name and the key go out: never text from a session.
//
// A request that failed or reached no phone is tried again after RETRY_MS. The
// key makes that safe: if only the answer got lost, the function reports a
// duplicate and sends nothing. A usage alert not delivered by then is due again
// with a later `usage` snapshot, MAX_USAGE_ROUNDS times per window at most.
// ============================================================================

'use strict';

const LEVELS = [80, 95];
const WINDOWS = ['fiveHour', 'sevenDay'];
const MAX_SENT = 64;
/** The waits before each new try. Past them an approval push would be too late to help. */
const RETRY_MS = [5 * 1000, 30 * 1000, 2 * 60 * 1000];
const MAX_USAGE_ROUNDS = 6;
const KEY_RE = /^[A-Za-z0-9:._-]{1,120}$/;
const PLAN_EVENTS = ['planReady', 'planFailed'];
/** A repo folder name the push function accepts (same rule there). */
const REPO_RE = /^[A-Za-z0-9._-]{1,60}$/;

const isObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

/**
 * A `usage` snapshot (src/usagesnapshot.js) -> the alerts due now. Only the
 * highest level crossed in a window is sent; the lower one counts as sent too,
 * so a jump straight to 96 % is one notification, not two.
 * @param {object|null} snap
 * @param {Set<string>} sent keys already sent
 * @returns {{alerts: {window: string, level: number, key: string}[], sent: Set<string>}}
 */
function usageAlerts(snap, sent) {
  const next = new Set(sent);
  const alerts = [];
  for (const window of WINDOWS) {
    const w = isObject(snap) ? snap[window] : null;
    if (!isObject(w) || !Number.isFinite(w.pct)) continue;
    // Minutes: a reset time that wobbles by seconds between reads is the same window.
    const id = Number.isFinite(w.resetsAt) ? Math.round(w.resetsAt / 60000) : 'none';
    const crossed = LEVELS.filter((l) => w.pct >= l);
    if (!crossed.length) continue;
    const top = crossed[crossed.length - 1];
    const key = `usage:${window}:${top}:${id}`;
    if (!next.has(key)) alerts.push({ window, level: top, key });
    for (const l of crossed) next.add(`usage:${window}:${l}:${id}`);
  }
  // Old windows fall out; the function's own dedupe still holds for them.
  const trimmed = new Set([...next].slice(-MAX_SENT));
  return { alerts, sent: trimmed };
}

/** Why the function's answer is not a delivery, or null. */
function notDelivered(res) {
  if (!isObject(res)) return null;
  if (res.error) return res.error.message || 'error';
  // A duplicate reached the phone on an earlier try.
  if (isObject(res.data) && res.data.sent === 0 && res.data.duplicate !== true) return 'reached no phone';
  return null;
}

/**
 * @param {{invoke: (body: object) => Promise<unknown>, machine: string,
 *   log?: (line: string) => void, setTimer?: (fn: () => void, ms: number) => unknown}} deps
 *   invoke = the cloud client's functions.invoke('push', {body})
 */
function createHostPush({ invoke, machine, log = (l) => console.error(l), setTimer = setTimeout }) {
  /** Usage alerts delivered or on their way. */
  let sent = new Set();
  /** usage key -> rounds that ended without a delivery */
  const rounds = new Map();

  /** @returns {Promise<boolean>} whether the notification is out; never rejects */
  async function post(body) {
    if (!KEY_RE.test(body.key)) return false;
    for (let attempt = 0; ; attempt++) {
      let why;
      try {
        why = notDelivered(await invoke(body));
      } catch (err) {
        why = (err && err.message) || 'error';
      }
      if (!why) return true;
      const giveUp = attempt >= RETRY_MS.length;
      log(`[hostpush] ${body.event} not sent: ${why}${giveUp ? ' (given up)' : ''}`);
      if (giveUp) return false;
      await new Promise((resolve) => setTimer(resolve, RETRY_MS[attempt]));
    }
  }

  async function postUsage({ window, level, key }) {
    if (await post({ event: 'usage', machine, key, window, level })) {
      rounds.delete(key);
      return;
    }
    const failed = (rounds.get(key) || 0) + 1;
    rounds.set(key, failed);
    while (rounds.size > MAX_SENT) rounds.delete(rounds.keys().next().value);
    // Not out, so due again; after the last round it stays marked and this window is over.
    if (failed < MAX_USAGE_ROUNDS) sent = new Set([...sent].filter((k) => k !== key));
  }

  return {
    /** hostchat's notify(kind, {key}). */
    chat(kind, info) {
      if (!['approval', 'done', 'failed'].includes(kind) || !info || typeof info.key !== 'string') return Promise.resolve();
      return post({ event: kind, machine, key: info.key });
    },
    /**
     * A phone-started God Mode plan finished planning (src/hostgodmode.js):
     * 'planReady' | 'planFailed' with the repo's folder name, never a path.
     * One push per plan request (the key carries its id).
     */
    plan(kind, info) {
      if (!PLAN_EVENTS.includes(kind) || !info || typeof info.key !== 'string') return Promise.resolve();
      const repo = typeof info.repo === 'string' && REPO_RE.test(info.repo) ? info.repo : null;
      return post({ event: kind, machine, key: info.key, ...(repo ? { repo } : {}) });
    },
    /** After each usage put: the 80 % / 95 % alerts not sent yet. One on its way counts as sent. */
    usage(snap) {
      const r = usageAlerts(snap, sent);
      sent = r.sent;
      return Promise.all(r.alerts.map(postUsage));
    },
  };
}

module.exports = { createHostPush, usageAlerts, LEVELS, PLAN_EVENTS, RETRY_MS, MAX_USAGE_ROUNDS };
