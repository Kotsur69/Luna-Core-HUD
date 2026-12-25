// ============================================================================
// LunaCore - cloud sync transport (main)
// ----------------------------------------------------------------------------
// Supabase (docs/done_docs/DONE_CLOUD_SYNC_PLAN.md, phase 2a) as one more peer for
// lifesync.js and todosync.js. Those stay synchronous and keep their merge
// rules; this file only moves rows:
//
//   pull   sync_units where scope = s and rev > cursor, pages of PAGE
//          -> mirror (cloudrows.applyRows) -> peers(s) for the next local sync
//          every FULL_PULL_MS once from rev 0: a row the cursor stepped over
//          (two devices pushing at once, before 20261225120000_push_units_order.sql)
//          comes back
//   push   what a local sync published (published(s, doc)), minus what the
//          cloud already has (`pushed`), via push_units in batches of BATCH
//
// The server decides newest-wins (push_units), so a push never needs a lock.
// The cursor and `pushed` move only after the call worked: offline just means
// the next run sends what is still missing. Rows written by this machine do
// not count as news, so our own push does not trigger a local re-sync.
//
// State: cloud-sync.local.json = {v:1, user, scopes: {<scope>: {cursor, pushed, mirror, full?}}};
// full = when the scope was last read from the start.
// It belongs to one user: a different user id starts from scratch, and
// reset() (logout) deletes it and cancels a run that is still in flight.
//
// The `memory` scope (docs/untouched_docs/rag-stylememory.md, src/memorysync.js)
// runs as a second transport with its own state file: the state is rewritten
// whole on every change and memories would make the shared file grow, and a
// failing memory sync must not hold back life, to-dos and settings.
// ============================================================================

'use strict';

const fs = require('fs');
const rows = require('./cloudrows');
const { createSnapshots, SNAPSHOTS_OFF } = require('./cloudsnapshots');

const VERSION = 1;
const SCOPES = ['life', 'todos', 'config'];
const MEMORY_SCOPE = 'memory';
const PAGE = 1000;
/** push_units refuses more than 500 units per call. */
const BATCH = 500;
/** PostgREST answers with these when the server refuses the data itself: retrying the same unit can't help (mobile/src/outbox.js). */
const REFUSED_STATUS = new Set([400, 409, 413]);
/** A scope is read from the start again this often: a few hundred to a few thousand rows. */
const FULL_PULL_MS = 7 * 24 * 60 * 60 * 1000;
/** A runaway pull (a bug, a hostile server) stops here instead of looping. */
const MAX_PAGES = 100;
/** A unit the server refused is sent again after this long (the size limit may have been raised). */
const REFUSED_RETRY_MS = 60 * 60 * 1000;
const COLUMNS = 'key,value,u,deleted_at,rev,machine';

// configsync.js publishes the same {units, gone} body as lifesync.js, for
// `config` and for `memory`.
const PEER_OF = { life: rows.lifePeer, todos: rows.todoPeer, config: rows.lifePeer, memory: rows.lifePeer };
const UNITS_OF = { life: rows.lifeUnits, todos: rows.todoUnits, config: rows.lifeUnits, memory: rows.lifeUnits };

const isPlainObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const emptyScope = () => ({ cursor: 0, pushed: {}, mirror: {} });
const emptyState = (scopes) => Object.fromEntries(scopes.map((s) => [s, emptyScope()]));

function validScope(x) {
  return isPlainObject(x) && Number.isSafeInteger(x.cursor) && x.cursor >= 0 && isPlainObject(x.pushed) && isPlainObject(x.mirror);
}

/** @returns {{user: string|null, scopes: object}} */
function readState(file, scopes) {
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (data && data.v === VERSION && isPlainObject(data.scopes)) {
      return {
        user: typeof data.user === 'string' ? data.user : null,
        scopes: Object.fromEntries(scopes.map((s) => [s, validScope(data.scopes[s]) ? data.scopes[s] : emptyScope()])),
      };
    }
  } catch (err) {
    if (err && err.code !== 'ENOENT') console.error('[cloudsync] state unreadable, starting over:', err.code || err.name);
  }
  return { user: null, scopes: emptyState(scopes) };
}

/** Thrown inside a run that a reset() overtook: it must not write anything. */
class Cancelled extends Error {}

/**
 * @param {{client: object, machine: string, stateFile: string, userId?: () => string|null,
 *   onPulled?: (scope: string) => void, now?: () => number, scopes?: string[]}} deps
 *   client = a logged-in supabase-js client (or a fake with the same calls).
 *   scopes = the scopes this transport moves and keeps in its state file.
 *   userId() = the logged-in user's id; the state is kept only for that user.
 *   onPulled(scope) fires after a pull brought rows from another machine.
 */
function createCloudSync({ client, machine, stateFile, userId = () => null, onPulled = () => {}, now = Date.now, scopes = SCOPES }) {
  const saved = readState(stateFile, scopes);
  let owner = saved.user;
  let state = saved.scopes;
  let gen = 0; // bumped by reset(): a run from an older generation stops writing
  // This session's first successful pull: before it, peers() is null so a
  // fresh PC cannot publish its default budget over the real one blind.
  let ready = false;
  let units = {}; // scope -> latest published units
  let lastSync = null;
  let error = null;
  let queue = Promise.resolve();
  // scope -> {key: {u: stamp the server refused, at: when}}; memory only, so a restart tries once more.
  let refused = {};

  function save() {
    const tmp = stateFile.replace(/(\.local)?\.json$/, '.tmp.local.json');
    fs.writeFileSync(tmp, JSON.stringify({ v: VERSION, user: owner, scopes: state }) + '\n', 'utf8');
    fs.renameSync(tmp, stateFile);
  }

  /** Whether the scope is due to be read from the start; a last time in the future (a wrong clock) counts as due. */
  function fullPullDue(scope) {
    const since = now() - (Number(state[scope].full) || 0);
    return !(since >= 0 && since < FULL_PULL_MS);
  }

  /**
   * One read of a scope's rows after `from`, page by page.
   * @returns {Promise<{news: boolean, complete: boolean}>} news = another machine's new or changed rows arrived
   */
  async function readFrom(scope, start, alive) {
    let news = false;
    let from = start;
    // Read from the start again, most rows are known.
    const isNews = (r) => {
      if (typeof r.machine === 'string' && r.machine.toLowerCase() === machine.toLowerCase()) return false;
      const known = Object.hasOwn(state[scope].mirror, r.key) ? state[scope].mirror[r.key] : null;
      return !known || String(known.u) !== String(r.u);
    };
    for (let page = 0; page < MAX_PAGES; page++) {
      const { data, error: err } = await client
        .from('sync_units')
        .select(COLUMNS)
        .eq('scope', scope)
        .gt('rev', from)
        .order('rev', { ascending: true })
        .limit(PAGE);
      alive();
      if (err || !Array.isArray(data)) throw new Error('pull-failed', { cause: err });
      news ||= data.some(isNews);
      if (data.length) {
        state = { ...state, [scope]: { ...state[scope], ...rows.applyRows(state[scope], data, now()) } };
        save();
      }
      if (data.length < PAGE) return { news, complete: true };
      // The rows come in the order of rev: the last one says where the next page starts.
      const last = Number(data[data.length - 1].rev);
      if (!Number.isSafeInteger(last) || last <= from) break;
      from = last;
    }
    return { news, complete: false };
  }

  /**
   * The rows after the cursor, then, when it is due, the whole scope once more.
   * In this order, and on its own, a full read that keeps failing holds nothing back.
   * @returns {Promise<boolean>} whether another machine's rows arrived
   */
  async function pull(scope, alive) {
    const due = fullPullDue(scope);
    const start = state[scope].cursor;
    const fresh = await readFrom(scope, start, alive);
    if (!due) return fresh.news;
    let full = fresh;
    if (start !== 0) {
      try {
        full = await readFrom(scope, 0, alive);
      } catch (err) {
        if (err instanceof Cancelled) throw err;
        // The new rows are in; the push and the other scopes must not wait for this. Tried again next time.
        console.error(`[cloudsync] full read of ${scope} failed:`, (err && err.cause && err.cause.message) || (err && err.message) || 'error');
        return fresh.news;
      }
    }
    // Noted only once every page arrived: a failed one is read from the start again.
    if (full.complete) {
      state = { ...state, [scope]: { ...state[scope], full: now() } };
      save();
    }
    return fresh.news || full.news;
  }

  /** The units still to send: unpushed, minus the ones refused at this same stamp within REFUSED_RETRY_MS. */
  function toSend(scope) {
    const held = refused[scope] || {};
    const t = now();
    // Retried after REFUSED_RETRY_MS: the server limit may have been raised meanwhile.
    const holds = (x) => Boolean(held[x.k]) && held[x.k].u >= x.u && t - held[x.k].at < REFUSED_RETRY_MS;
    return rows.unpushed(units[scope] || [], state[scope].pushed).filter((x) => !holds(x));
  }

  /**
   * One push_units call. When the server refuses the data itself (a unit over
   * the sync_units size check), the batch is halved until the refused unit is
   * alone, like the phone's send(): one bad unit never blocks the rest.
   */
  async function send(scope, batch, alive) {
    const { error: err, status } = await client.rpc('push_units', { p_scope: scope, p_machine: machine, p_units: batch });
    alive();
    if (!err) {
      const pushed = { ...state[scope].pushed };
      for (const x of batch) pushed[x.k] = Math.max(pushed[x.k] || 0, x.u);
      state = { ...state, [scope]: { ...state[scope], pushed } };
      save();
      return;
    }
    if (!REFUSED_STATUS.has(status)) throw new Error('push-failed', { cause: err });
    if (batch.length > 1) {
      const half = Math.ceil(batch.length / 2);
      await send(scope, batch.slice(0, half), alive);
      await send(scope, batch.slice(half), alive);
      return;
    }
    const [unit] = batch;
    refused = { ...refused, [scope]: { ...(refused[scope] || {}), [unit.k]: { u: unit.u, at: now() } } };
    console.error(`[cloudsync] server refused ${scope}/${unit.k}:`, (err && err.code) || status, (err && err.message) || '');
  }

  async function push(scope, alive) {
    const todo = toSend(scope);
    for (let i = 0; i < todo.length; i += BATCH) await send(scope, todo.slice(i, i + BATCH), alive);
    // A refused unit that has since been pushed (changed and accepted), or is
    // no longer published at all, is no longer refused.
    const pushed = state[scope].pushed;
    const live = new Set((units[scope] || []).map((x) => x.k));
    const held = Object.entries(refused[scope] || {}).filter(([k, r]) => live.has(k) && !((pushed[k] || 0) >= r.u));
    refused = { ...refused, [scope]: Object.fromEntries(held) };
  }

  /** Every refused unit as `<scope>/<key>`, sorted. */
  const refusedKeys = () => scopes.flatMap((s) => Object.keys(refused[s] || {}).map((k) => `${s}/${k}`)).sort();

  /** @param {number} mine the generation syncNow() was called in */
  async function run(mine) {
    const alive = () => {
      if (mine !== gen) throw new Cancelled();
    };
    try {
      alive();
      const uid = userId();
      if (uid !== owner) {
        // Another account (or the first login): nothing of the old state applies.
        owner = uid;
        state = emptyState(scopes);
        units = {};
        ready = false;
        refused = {};
      }
      const news = [];
      for (const scope of scopes) if (await pull(scope, alive)) news.push(scope);
      ready = true;
      for (const scope of scopes) await push(scope, alive);
      lastSync = now();
      error = refusedKeys().length ? 'push-refused' : null;
      news.forEach((scope) => onPulled(scope));
      return { ok: true };
    } catch (err) {
      if (err instanceof Cancelled) return { ok: false, reason: 'logged-out' };
      error = err && /^(pull|push)-failed$/.test(err.message) ? err.message : 'failed';
      // PostgREST's code + message (e.g. 22P02 invalid input syntax): no token, no row data.
      const cause = (err && err.cause) || err;
      console.error(`[cloudsync] ${error}:`, (cause && (cause.code || cause.name)) || 'error', (cause && cause.message) || '');
      return { ok: false, reason: error };
    }
  }

  return {
    /** One pull + push. Calls queue up: never two runs at once. */
    syncNow() {
      const mine = gen;
      const next = queue.then(() => run(mine));
      queue = next;
      return next;
    },
    /** Raw peer bodies for lifesync / todosync, or null before the first pull. */
    peers(scope) {
      return ready ? [PEER_OF[scope](state[scope].mirror)] : null;
    },
    /** What a local sync published; pushed by the next syncNow(). */
    published(scope, doc) {
      units = { ...units, [scope]: UNITS_OF[scope](doc) };
    },
    status() {
      const pending = scopes.reduce((n, s) => n + toSend(s).length, 0);
      return { ready, lastSync, pending, error, refused: refusedKeys() };
    },
    /** Logout: the state belongs to the user that is gone. */
    reset() {
      gen++;
      owner = null;
      state = emptyState(scopes);
      units = {};
      ready = false;
      lastSync = null;
      error = null;
      refused = {};
      fs.rmSync(stateFile, { force: true });
    },
  };
}

const POLL_MS = 60 * 1000;
const PUSH_DEBOUNCE_MS = 1000;
const LIVE_DEBOUNCE_MS = 1500;

/** What the rest of the app sees while config/cloud.local.json is missing or bad. */
const CLOUD_OFF = {
  hooks: () => ({ extraPeers: () => null, onPublish: () => {} }),
  onPulled: () => {},
  status: () => ({ configured: false, loggedIn: false }),
  memoryStatus: () => ({ ready: false, lastSync: null, pending: 0, error: null }),
  userId: () => null,
  login: async () => ({ ok: false, reason: 'not-configured' }),
  logout: async () => {},
  syncNow: async () => ({ ok: false, reason: 'not-configured' }),
  snapshots: SNAPSHOTS_OFF,
  client: null,
};

/**
 * The real thing for main.js: login (cloudauth.js), the transport above, a
 * live subscription that only triggers a pull, a fallback poll, and the
 * hooks lifesync / todosync take. No cloud.local.json -> CLOUD_OFF, and the
 * folder sync carries on exactly as before.
 * @param {{machine: string, legacyMachine?: string}} opts
 *   legacyMachine = this PC's key before the collision-free one (defaults to
 *   the legacy form of os.hostname(), as main.js derives `machine` from it).
 */
function startCloud({ machine, legacyMachine }) {
  const paths = require('./paths');
  const { legacyMachineName } = require('./missionledgersync');
  const oldKey = legacyMachine || legacyMachineName(require('os').hostname());
  const { createCloudAuth } = require('./cloudauth');
  let config = null;
  try {
    config = rows.parseCloudConfig(JSON.parse(fs.readFileSync(paths.local('cloud.local.json'), 'utf8')));
  } catch (err) {
    if (err && err.code !== 'ENOENT') console.error('[cloudsync] cloud.local.json unreadable:', err.code || err.name);
  }
  if (!config) return CLOUD_OFF;

  paths.ensureUserDir();
  const auth = createCloudAuth({ config, sessionFile: paths.local('cloud-session.local.json') });
  const pulledListeners = [];
  const notify = (scope) => pulledListeners.forEach((cb) => cb(scope));
  const core = createCloudSync({
    client: auth.client,
    machine,
    stateFile: paths.local('cloud-sync.local.json'),
    userId: () => auth.userId(),
    onPulled: notify,
  });
  const memory = createCloudSync({
    client: auth.client,
    machine,
    stateFile: paths.local('cloud-sync-memory.local.json'),
    userId: () => auth.userId(),
    onPulled: notify,
    scopes: [MEMORY_SCOPE],
  });
  const coreOf = (scope) => (scope === MEMORY_SCOPE ? memory : core);
  const snapshots = createSnapshots({
    client: auth.client,
    machine,
    legacyMachine: oldKey,
    loggedIn: () => auth.status().loggedIn,
  });
  // Once per login: this PC's rows under its old key move to the new one.
  const migrateSnapshots = () =>
    snapshots.migrate().catch((err) => console.error('[cloudsync] snapshot migration failed:', (err && err.name) || 'error'));
  let channel = null;
  let pushTimer = null;
  let liveTimer = null;

  async function syncNow() {
    if (!auth.status().loggedIn) return { ok: false, reason: 'logged-out' };
    const wasReady = core.status().ready;
    const memoryWasReady = memory.status().ready;
    const res = await core.syncNow();
    // The session's first pull: let both local syncs run now, so they merge
    // the cloud and publish this PC's units (the first upload on a new PC).
    if (!wasReady && core.status().ready) SCOPES.forEach(notify);
    // After the main scopes, and whatever it returns: memory never fails them.
    await memory.syncNow();
    if (!memoryWasReady && memory.status().ready) notify(MEMORY_SCOPE);
    return res;
  }
  const later = (timer, ms) => {
    clearTimeout(timer);
    return setTimeout(() => syncNow(), ms);
  };

  function subscribe() {
    if (channel) return;
    channel = auth.client
      .channel('lunacore-sync')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'sync_units' }, () => {
        liveTimer = later(liveTimer, LIVE_DEBOUNCE_MS);
      })
      .subscribe();
  }
  function unsubscribe() {
    if (channel) auth.client.removeChannel(channel);
    channel = null;
  }

  auth.onChange((loggedIn) => {
    // Outside supabase-js's auth callback: it must not await other auth calls.
    setTimeout(() => {
      // Any auth change (logout, another account) starts the snapshot cache over.
      snapshots.reset();
      if (loggedIn) {
        subscribe();
        migrateSnapshots();
        syncNow();
      } else {
        unsubscribe();
        core.reset();
        memory.reset();
      }
    }, 0);
  });
  auth.init().then(() => {
    if (auth.status().loggedIn) {
      subscribe();
      migrateSnapshots();
      syncNow();
    }
  });
  setInterval(() => syncNow(), POLL_MS).unref();

  return {
    /** extraPeers / onPublish for createLifeSync ('life') or createTodoSync ('todos'). */
    hooks: (scope) => ({
      extraPeers: () => (auth.status().loggedIn ? coreOf(scope).peers(scope) : null),
      onPublish: (doc) => {
        coreOf(scope).published(scope, doc);
        pushTimer = later(pushTimer, PUSH_DEBOUNCE_MS);
      },
    }),
    /** cb(scope) when the cloud brought another machine's changes. */
    onPulled: (cb) => pulledListeners.push(cb),
    status: () => ({ ...auth.status(), ...core.status() }),
    /** The `memory` scope's own transport: {ready, lastSync, pending, error}. */
    memoryStatus: () => memory.status(),
    /** The logged-in user's id (Setup Center shows it for OWNER_USER_ID), or null. */
    userId: () => auth.userId(),
    login: () => auth.login(),
    logout: () => auth.logout(),
    syncNow,
    /** One row per machine for the ledger / news / YAZIO (cloudsnapshots.js). */
    snapshots,
    /** The logged-in client, for the host's command loop (src/hostcommands.js). */
    client: auth.client,
    /** The project URL (no key): edge function URLs are built on it (src/lunasworkWidget.js). */
    url: config.url,
  };
}

module.exports = { createCloudSync, startCloud, SCOPES, MEMORY_SCOPE, PAGE, BATCH, REFUSED_RETRY_MS, FULL_PULL_MS };
