// ============================================================================
// LunaCore - the host's command loop (main, host mode)
// ----------------------------------------------------------------------------
// docs/done_docs/DONE_REMOTE_HOST_PLAN.md, slice H1. The phone writes a signed row into
// `host_commands`; the host named in it picks it up here:
//
//   realtime event / poll -> read the 'new' rows for this host
//   claim                 one `update ... where id = ? and status = 'new'`:
//                         only one host ever gets the row
//   check                 shape, expiry, then the injected verifier
//                         (src/hostauth.js); no verifier -> every row refused
//   run                   the handler for row.kind; unknown kinds refused
//   finish                status done / refused / failed + result
//
// Realtime only triggers a read, it never carries the row we act on. While
// the realtime socket is down, a poll every 3 s does the same read; a socket
// can also die without a status, so a read every 30 s runs either way. Rows
// are untrusted input: the verifier and the handler see a cleaned copy, a
// refusal is logged with the reason only (never the payload).
//
// Rows wait in lanes (laneOf): one per family (news.*, godmode.*, ...) and one
// per chat. Inside a lane they run one at a time, in the order they were
// written, so a stop never passes the message before it. The lanes run side by
// side: a three-minute news scan must not hold up an approval, which expires
// after 90 s.
//
// What the host writes back is scrubbed of secrets (src/hostscrub.js), and a
// finished `chat.*` row loses its payload (prompts, texts): the phone has its
// own copy as a `prompt` event, the row need not keep one for 14 days.
// ============================================================================

'use strict';

const { scrubDeep } = require('./hostscrub');

const POLL_MS = 3000;
/** The read that runs even while realtime looks fine: three of them fit in a command's 90 s. */
const SAFETY_POLL_MS = 30000;
const LIVE_DEBOUNCE_MS = 200;
/** Rows read per round; the rest come with the next read. */
const BATCH = 20;
/** A row asking for more than this is refused, whatever its signature says. */
const MAX_TTL_MS = 2 * 60 * 1000;
const MAX_RESULT_BYTES = 128 * 1024;
const MAX_ERROR = 300;
const KIND_RE = /^[a-z][a-z0-9]*(\.[a-zA-Z][a-zA-Z0-9]*)+$/;
const COLUMNS = 'id,host,kind,payload,nonce,expires_at,sig,grant,status,created_at';
const BROKEN = new Set(['CHANNEL_ERROR', 'TIMED_OUT', 'CLOSED']);
/** The final status write: tries, and the base delay between them (x attempt). */
const FINISH_ATTEMPTS = 3;
const FINISH_RETRY_MS = 2000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const isObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
/** Kinds whose payload is dropped once the row finished (the column is NOT NULL: {}). */
const dropsPayload = (kind) => typeof kind === 'string' && kind.startsWith('chat.');
const errText = (err) => String(err instanceof Error ? err.message : err).slice(0, MAX_ERROR);

/**
 * A raw row -> {id, host, kind, payload, nonce, expiresAt, sig, grant}, or null
 * when its shape is off. Says nothing about whether it may run. `grant` (the
 * passkey-signed session grant, null when missing) is checked by the verifier.
 */
function cleanRow(row) {
  if (!isObject(row) || typeof row.id !== 'string' || !row.id || row.id.length > 64) return null;
  if (typeof row.host !== 'string' || typeof row.kind !== 'string' || !KIND_RE.test(row.kind) || row.kind.length > 64) return null;
  if (typeof row.nonce !== 'string' || typeof row.sig !== 'string' || !isObject(row.payload)) return null;
  const expiresAt = Date.parse(row.expires_at);
  if (!Number.isFinite(expiresAt)) return null;
  const grant = isObject(row.grant) ? row.grant : null;
  return { id: row.id, host: row.host, kind: row.kind, payload: row.payload, nonce: row.nonce, expiresAt, sig: row.sig, grant };
}

/**
 * The queue a raw (unchecked) row waits in. An approval names no chat and has
 * nothing to wait for, so it gets a lane of its own.
 */
function laneOf(raw) {
  const kind = typeof raw.kind === 'string' && KIND_RE.test(raw.kind) ? raw.kind : '';
  if (kind === 'chat.approve') return kind;
  const sessionId = isObject(raw.payload) ? raw.payload.sessionId : null;
  if (kind.startsWith('chat.') && typeof sessionId === 'string' && UUID_RE.test(sessionId)) return `chat:${sessionId}`;
  return kind.split('.')[0];
}

/** Ids for a PostgREST `not in` filter, or null. Only UUIDs go in. */
function idList(ids) {
  const safe = [...ids].filter((id) => UUID_RE.test(id));
  return safe.length ? `(${safe.join(',')})` : null;
}

/** A handler's answer -> a result that fits the column. */
function fitResult(value) {
  const result = isObject(value) ? value : { value: value === undefined ? null : value };
  const json = JSON.stringify(result);
  return json && Buffer.byteLength(json, 'utf8') <= MAX_RESULT_BYTES ? result : { error: 'result-too-big' };
}

/**
 * @param {{
 *   client: object,                 a logged-in supabase-js client (or a fake)
 *   host: string,                   this host's machine name
 *   verify?: ((row: object) => Promise<{ok: boolean, reason?: string}>)|null,
 *   handlers?: Record<string, (payload: object, row: object) => Promise<object>>,
 *   now?: () => number,
 *   setTimer?: Function, clearTimer?: Function,
 *   log?: (line: string) => void,
 * }} deps
 */
function createHostCommands({
  client,
  host,
  verify = null,
  handlers = {},
  now = Date.now,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  log = (line) => console.error(line),
}) {
  let channel = null;
  let pollTimer = null;
  let liveTimer = null;
  let reading = null; // the read in flight
  let again = false;
  let stopped = true;
  let polling = false;
  /** Ids this process claimed and is still running: a restart's failStale leaves them alone. */
  const inFlight = new Set();
  /** lane -> the end of its queue */
  const lanes = new Map();
  /** Ids waiting or running in a lane: a later read passes them over. */
  const queued = new Set();

  const wait = (ms) => new Promise((resolve) => setTimer(resolve, ms));

  /**
   * The final write, retried: one failed write would leave the row 'claimed'
   * until the next host start, with the phone waiting on it.
   */
  async function finish(id, kind, status, result) {
    const patch = { status, result: scrubDeep(result), ...(dropsPayload(kind) ? { payload: {} } : {}) };
    for (let attempt = 1; attempt <= FINISH_ATTEMPTS; attempt++) {
      let error;
      try {
        ({ error } = await client.from('host_commands').update(patch).eq('id', id).eq('status', 'claimed'));
      } catch (err) {
        error = { code: errText(err) };
      }
      if (!error) return;
      log(`[hostcommands] ${id}: writing ${status} failed (attempt ${attempt}/${FINISH_ATTEMPTS}): ${error.code || 'error'}`);
      if (attempt < FINISH_ATTEMPTS) await wait(FINISH_RETRY_MS * attempt);
    }
  }

  async function refuse(id, kind, reason) {
    log(`[hostcommands] refused ${kind || '?'} ${id}: ${reason}`);
    await finish(id, kind, 'refused', { error: reason });
  }

  /** @returns {Promise<boolean>} whether this host got the row */
  async function claim(id) {
    const { data, error } = await client
      .from('host_commands')
      .update({ status: 'claimed' })
      .eq('id', id)
      .eq('status', 'new')
      .eq('host', host)
      .select('id');
    if (error) {
      log(`[hostcommands] claim ${id} failed: ${error.code || 'error'}`);
      return false;
    }
    return Array.isArray(data) && data.length === 1;
  }

  /** Why a claimed row may not run, or null. */
  async function refusal(row) {
    if (row.host !== host) return 'wrong-host';
    if (row.expiresAt <= now()) return 'expired';
    if (row.expiresAt > now() + MAX_TTL_MS) return 'expiry-too-far';
    if (typeof verify !== 'function') return 'no-verifier';
    let verdict;
    try {
      verdict = await verify({ ...row, payload: { ...row.payload } });
    } catch (err) {
      return `verify-error: ${errText(err)}`;
    }
    if (!verdict || verdict.ok !== true) return (verdict && typeof verdict.reason === 'string' && verdict.reason.slice(0, MAX_ERROR)) || 'bad-signature';
    if (!Object.hasOwn(handlers, row.kind) || typeof handlers[row.kind] !== 'function') return 'unknown-kind';
    return null;
  }

  async function handle(id, raw) {
    if (!(await claim(id))) return;
    inFlight.add(id);
    try {
      await runClaimed(id, raw);
    } finally {
      inFlight.delete(id);
    }
  }

  async function runClaimed(id, raw) {
    const row = cleanRow(raw);
    if (!row) {
      // Its kind is unchecked, so it is not logged; a chat.* payload still goes.
      log(`[hostcommands] refused ? ${id}: malformed`);
      return finish(id, typeof raw.kind === 'string' ? raw.kind : null, 'refused', { error: 'malformed' });
    }
    const why = await refusal(row);
    if (why) return refuse(id, row.kind, why);
    let result;
    try {
      // fitResult inside: a result JSON can't hold (BigInt, a cycle) fails the row instead of stranding it.
      result = fitResult(await handlers[row.kind]({ ...row.payload }, row));
    } catch (err) {
      log(`[hostcommands] ${row.kind} ${id} failed: ${errText(err)}`);
      return finish(id, row.kind, 'failed', { error: errText(err) });
    }
    return finish(id, row.kind, 'done', result);
  }

  /** Puts a row at the end of its lane. Stopped before its turn: it stays 'new' for the next start. */
  function enqueue(raw) {
    const id = isObject(raw) && typeof raw.id === 'string' ? raw.id : null;
    if (!id || queued.has(id)) return;
    queued.add(id);
    const lane = laneOf(raw);
    const tail = (lanes.get(lane) || Promise.resolve())
      .then(() => (stopped ? undefined : handle(id, raw)))
      .catch((err) => log(`[hostcommands] ${id} crashed: ${errText(err)}`))
      .then(() => {
        queued.delete(id);
        if (lanes.get(lane) === tail) lanes.delete(lane);
      });
    lanes.set(lane, tail);
  }

  async function readOnce() {
    let q = client.from('host_commands').select(COLUMNS).eq('host', host).eq('status', 'new');
    // A row waiting behind a slow one is still 'new': left in, a few of them would fill the batch.
    const waiting = idList(queued);
    if (waiting) q = q.not('id', 'in', waiting);
    const { data, error } = await q.order('created_at', { ascending: true }).limit(BATCH);
    if (error || !Array.isArray(data)) {
      log(`[hostcommands] read failed: ${(error && error.code) || 'error'}`);
      return;
    }
    if (!stopped) data.forEach(enqueue);
  }

  /**
   * One read; a trigger during it queues exactly one more. Resolves when the
   * reads in flight (the queued one included) are done, not the commands: a
   * slow one must not stop the next read.
   */
  function read() {
    if (stopped) return Promise.resolve();
    if (reading) {
      again = true;
      return reading;
    }
    reading = (async () => {
      try {
        do {
          again = false;
          await readOnce();
        } while (again && !stopped);
      } catch (err) {
        log(`[hostcommands] read crashed: ${errText(err)}`);
      } finally {
        reading = null;
      }
    })();
    return reading;
  }

  /** Resolves once no command waits or runs. */
  async function drained() {
    while (lanes.size) await Promise.all([...lanes.values()]);
  }

  function schedulePoll() {
    clearTimer(pollTimer);
    pollTimer = setTimer(async () => {
      pollTimer = null;
      if (stopped) return;
      await read();
      if (!stopped && pollTimer === null) schedulePoll();
    }, polling ? POLL_MS : SAFETY_POLL_MS);
  }

  function startPolling() {
    if (polling) return;
    polling = true;
    log('[hostcommands] realtime down, polling every 3 s');
    schedulePoll();
  }

  /** Back to the safety poll. */
  function stopPolling() {
    if (!polling) return;
    polling = false;
    schedulePoll();
  }

  function onLive() {
    clearTimer(liveTimer);
    liveTimer = setTimer(() => {
      liveTimer = null;
      read();
    }, LIVE_DEBOUNCE_MS);
  }

  function onStatus(status) {
    if (stopped) return;
    if (status === 'SUBSCRIBED') {
      stopPolling();
      read(); // whatever arrived while the socket was down
    } else if (BROKEN.has(status)) {
      startPolling();
    }
  }

  /**
   * A row this host claimed before a crash or quit never finishes on its own:
   * once past any allowed expiry it is marked failed, so the phone stops waiting.
   */
  async function failStale() {
    const cutoff = new Date(now() - MAX_TTL_MS).toISOString();
    let q = client
      .from('host_commands')
      .update({ status: 'failed', result: { error: 'host-restarted' } })
      .eq('host', host)
      .eq('status', 'claimed')
      .lt('created_at', cutoff);
    // A stop/start inside one process: a command still running here (a long
    // clone) is not stale. Ids went through the claim, but only UUIDs go in.
    const running = idList(inFlight);
    if (running) q = q.not('id', 'in', running);
    const { error } = await q;
    if (error) log(`[hostcommands] clearing stale claims failed: ${error.code || 'error'}`);
  }

  return {
    start() {
      if (!stopped) return;
      stopped = false;
      schedulePoll();
      failStale().catch((err) => log(`[hostcommands] clearing stale claims crashed: ${errText(err)}`));
      try {
        channel = client
          .channel(`lunacore-host-${host}`)
          .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'host_commands', filter: `host=eq.${host}` }, onLive)
          .subscribe(onStatus);
      } catch (err) {
        log(`[hostcommands] subscribe failed: ${errText(err)}`);
        channel = null;
        startPolling();
      }
      read();
    },
    stop() {
      stopped = true;
      polling = false;
      clearTimer(pollTimer);
      pollTimer = null;
      clearTimer(liveTimer);
      liveTimer = null;
      if (channel) {
        try {
          client.removeChannel(channel);
        } catch (err) {
          log(`[hostcommands] unsubscribe failed: ${errText(err)}`);
        }
      }
      channel = null;
    },
    /** For tests: one read now; resolves once every command read so far has finished. */
    read: () => read().then(drained),
    isPolling: () => polling,
  };
}

module.exports = { createHostCommands, cleanRow, fitResult, POLL_MS, SAFETY_POLL_MS, MAX_TTL_MS };
