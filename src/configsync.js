// ============================================================================
// LunaCore - machine-independent settings shared through the cloud (main)
// ----------------------------------------------------------------------------
// The cloud's `config` scope (docs/done_docs/DONE_CLOUD_SYNC_PLAN.md, phase 2b). Same unit
// model and merge rules as src/lifesync.js - newest `u` wins per unit, a
// delete is a tombstone - but there is no folder transport: no cloud, no sync.
//
// Each kind of setting is a provider:
//   name                 'projects', ...
//   owns(k)              whether a unit key is its own (keys carry a prefix)
//   valid(k, v)          a cloud value -> clean value, or null (untrusted input)
//   read(now)            {units: [[k, v]], base, gone?, fresh?} - base stamps
//                        the first sync (0 = this PC never wins), gone seeds
//                        tombstones, fresh = the local file is missing, so the
//                        last snapshot is ignored (a lost file is not "all
//                        deleted"); throws when the local file is unreadable
//                        lost? / broken? = the file is gone, or was saved
//                        over while broken (safefile.brokenCopies); baseOnly?
//                        = keys that come from a shipped file: see
//                        recoveryStamps()
//                        isDefault?(k, v): on a first sync, a unit that is
//                        still the store's untouched default is stamped 0,
//                        so any real peer version or delete beats it
//   resolve?(merged, local)  the units to keep (default: the merge as is)
//   combine?(k, mine, theirs)  after a loss only: one value out of both for a
//                        unit that holds a whole list, or null
//   write(units, local)  store them
//
// State: config-sync.local.json = {v:1, providers: {<name>: {snap, u, gone,
// broken?}}}.
// A provider that fails to read or write is skipped this round; the others go on.
// ============================================================================

'use strict';

const fs = require('fs');
const { stamp, merge } = require('./lifesync');
const { writeAtomic } = require('./projectsync');
const { fingerprint } = require('./todosync');
const { MAX_KEY } = require('./cloudrows');
const { MAX_DOC_BYTES } = require('./docsync');

const VERSION = 1;
const DAY_MS = 24 * 60 * 60 * 1000;
// Per peer body, all providers together: the Life daily stores alone can reach
// ~12.5k units (30 habits x 400 ticked days + 400 check-in days + 52 weeks).
const MAX_UNITS = 20000;

const isPlainObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const validStamp = (t, now) => typeof t === 'number' && Number.isFinite(t) && t >= 0 && t <= now + DAY_MS;
const validKey = (k) => typeof k === 'string' && k.length > 0 && k.length <= MAX_KEY && k !== '__proto__' && !Object.hasOwn(Object.prototype, k);
const emptyMeta = () => ({ snap: {}, u: {}, gone: {} });
/**
 * First sync only (`local` is null otherwise): units the provider marks as its
 * untouched defaults get stamp 0. A file a fresh PC wrote for one action also
 * holds the store's defaults; stamped with the file mtime they would beat the
 * other PCs' older real edits and deletes.
 */
/**
 * First sync only (`local` is null otherwise): a provider whose units each
 * have their own change time (`stamps: {k: ms}`, one file per unit in
 * src/memorystore.js) gets those instead of the one `base` for all.
 */
function firstSyncStamps(stamped, local, now) {
  if (!local || !isPlainObject(local.stamps)) return stamped;
  const own = local.units.filter(([k]) => validStamp(local.stamps[k], now)).map(([k]) => [k, Math.min(Math.floor(local.stamps[k]), now)]);
  return own.length ? { ...stamped, u: { ...stamped.u, ...Object.fromEntries(own) } } : stamped;
}
function firstSyncDefaults(stamped, local) {
  if (!local || typeof local.isDefault !== 'function') return stamped;
  const low = local.units.filter(([k, v]) => local.isDefault(k, v)).map(([k]) => [k, 0]);
  return low.length ? { ...stamped, u: { ...stamped.u, ...Object.fromEntries(low) } } : stamped;
}
/**
 * Stamps for a file that lost entries (gone, or saved over while broken).
 * Nothing missing from it becomes a tombstone, so the peers give it back.
 * Unchanged units keep their old stamp and changed ones get `local.base`, as
 * usual. Only removals the provider records itself (`local.gone`) still sync.
 */
function recoveryStamps(local, meta, now) {
  const { snap, u } = stamp(local.units, meta, now, local.base);
  // A shipped entry is not the user's edit: stamp 0, so a removal still beats it.
  for (const k of local.baseOnly || []) if (k in u) u[k] = 0;
  return { snap, u, gone: { ...meta.gone, ...local.gone } };
}

/** A whole-list unit keeps the peers' entries next to what was added since the loss. */
function recoverLists(provider, local, peers) {
  if (!provider.combine) return local.units;
  return local.units.map(([k, v]) => {
    const theirs = peers.flatMap((p) => p.units.filter((x) => x.k === k)).sort((a, b) => b.u - a.u)[0];
    return [k, (theirs && provider.combine(k, v, theirs.v)) || v];
  });
}

/**
 * Whether the server would take the unit. One refused row fails its whole
 * push batch on every retry, so a too-long key or too-big value stays local.
 */
const pushable = (k, v) => k.length <= MAX_KEY && Buffer.byteLength(JSON.stringify(v), 'utf8') <= MAX_DOC_BYTES;

/** The last sync's snapshots; none when the file is missing or torn. A locked file throws: skip the pass. */
function readMetas(file) {
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!data || data.v !== VERSION || !isPlainObject(data.providers)) return {};
    const out = {};
    for (const [name, m] of Object.entries(data.providers)) {
      if (isPlainObject(m) && [m.snap, m.u, m.gone].every(isPlainObject)) out[name] = m;
    }
    return out;
  } catch (err) {
    if (err instanceof SyntaxError || (err && err.code === 'ENOENT')) return {};
    throw err;
  }
}

/** A raw cloud peer {units, gone} -> the part one provider owns, validated by it. */
function peerFor(provider, peer, now) {
  const units = [];
  const seen = new Set();
  for (const x of Array.isArray(peer && peer.units) ? peer.units.slice(0, MAX_UNITS) : []) {
    if (!x || !validKey(x.k) || seen.has(x.k) || !provider.owns(x.k) || !validStamp(x.u, now)) continue;
    const v = provider.valid(x.k, x.v);
    if (v === null || v === undefined) continue;
    seen.add(x.k);
    units.push({ k: x.k, v, u: x.u });
  }
  const gone = {};
  for (const [k, t] of Object.entries(isPlainObject(peer && peer.gone) ? peer.gone : {}).slice(0, MAX_UNITS)) {
    if (validKey(k) && provider.owns(k) && validStamp(t, now)) gone[k] = t;
  }
  return { units, gone };
}

const sameUnits = (a, b) => a.length === b.length && a.every(([k, v], i) => b[i][0] === k && fingerprint(b[i][1]) === fingerprint(v));

/**
 * @param {{providers: object[], metaFile: string, now?: () => number,
 *   extraPeers?: () => object[]|null, onPublish?: (doc: {units, gone}) => void}} deps
 *   extraPeers = the cloud's raw `config` peers, or null while it is off.
 */
function createConfigSync({ providers, metaFile, now = Date.now, extraPeers = () => null, onPublish = () => {} }) {
  /** One sync. @returns {string[]} names of the providers whose local data changed */
  function syncOnce() {
    const cloud = extraPeers();
    if (!cloud) return [];
    const t = now();
    const metas = readMetas(metaFile);
    const changed = [];
    const units = [];
    const gone = {};
    for (const provider of providers) {
      let local;
      try {
        local = provider.read(t);
      } catch (err) {
        console.error(`[configsync] ${provider.name}: local data unreadable, skipped:`, err && (err.code || err.message));
        continue;
      }
      const last = metas[provider.name];
      const prev = local.fresh ? null : last;
      const seen = (last && last.broken) || [];
      // No copy left: keep what was remembered, so nothing counts as new twice.
      const broken = local.broken && local.broken.length ? local.broken : seen;
      // Settles in one pass: the copies are remembered and the new snapshot holds only what is there.
      const lost = Boolean(prev) && (Boolean(local.lost) || broken.some((c) => !seen.includes(c)));
      const peers = cloud.map((p) => peerFor(provider, p, t));
      const units0 = lost ? recoverLists(provider, local, peers) : local.units;
      const stamped = lost
        ? recoveryStamps({ ...local, units: units0 }, prev, t)
        : firstSyncDefaults(
            firstSyncStamps(stamp(local.units, prev || { ...emptyMeta(), gone: local.gone || {} }, t, prev ? t : local.base), prev ? null : local, t),
            prev ? null : local,
          );
      const merged = merge(units0, stamped, peers, t);
      const final = provider.resolve ? provider.resolve(merged.units, local) : merged.units;
      if (!sameUnits(final, local.units)) {
        // Write before publishing: a failed local write must not advertise the merge.
        try {
          provider.write(final, local);
        } catch (err) {
          console.error(`[configsync] ${provider.name}: write failed:`, err && (err.code || err.message));
          continue;
        }
        changed.push(provider.name);
      }
      const u = Object.fromEntries(final.map(([k]) => [k, merged.u[k] ?? t]));
      const snap = Object.fromEntries(final.map(([k, v]) => [k, fingerprint(v)]));
      metas[provider.name] = { snap, u, gone: merged.gone, ...(broken.length ? { broken } : {}) };
      for (const [k, v] of final) {
        if (pushable(k, v)) units.push({ k, v, u: u[k] });
        else console.error(`[configsync] ${provider.name}: ${k.slice(0, 60)} too big for the cloud, kept local`);
      }
      for (const [k, t] of Object.entries(merged.gone)) if (k.length <= MAX_KEY) gone[k] = t;
    }
    // Atomic: a torn meta file would read as a first sync and lose local deletions.
    writeAtomic(metaFile, JSON.stringify({ v: VERSION, providers: metas }) + '\n');
    onPublish({ units, gone });
    return changed;
  }

  return { syncOnce };
}

const SYNC_INTERVAL_MS = 60 * 1000;
const SYNC_DEBOUNCE_MS = 3000;
const FIRST_SYNC_MS = 5000;

/**
 * The real thing for main.js: a sync every minute, soon() after a local
 * change, and one soon after the cloud brings another PC's changes.
 * onChanged(names) gets the providers whose local data changed.
 * extraProviders: providers built elsewhere (the hub's done marks, src/hubdone.js).
 * @param {{cloud: object, onChanged: (names: string[]) => void, extraProviders?: object[]}} opts
 */
function startConfigSync({ cloud, onChanged, extraProviders = [] }) {
  const paths = require('./paths');
  const { projectFiles } = require('./projects');
  const { createProjectsProvider } = require('./projectsync');
  const { docProviders } = require('./docsync');
  const { createNewsProvider, createMissionProjectsProvider } = require('./missionsync');
  const { createHostDefaultProvider } = require('./hostdefault');
  const { lifeProviders } = require('./lifedailysync');
  const { createMemoryProjectsProvider } = require('./memoryprojects');
  const { createAutoAcceptProvider } = require('./memoryautoaccept');
  const { createAutoRecallProvider } = require('./memoryrecallhook');
  const { memoryPaths } = require('./memorysync');
  paths.ensureUserDir();
  const sync = createConfigSync({
    providers: [
      createProjectsProvider(projectFiles()),
      ...docProviders((name) => paths.local(name)),
      createNewsProvider(paths.local('mission-news.local.json')),
      createMissionProjectsProvider(paths.local('mission-projects.local.json')),
      createHostDefaultProvider(paths.local('host-default.local.json')),
      ...lifeProviders(),
      // Which projects have Luna Core Memory switched on (src/memoryprojects.js).
      createMemoryProjectsProvider(memoryPaths(paths.userDir()).projects),
      // Which memory types are auto-accepted (src/memoryautoaccept.js), the same way.
      createAutoAcceptProvider(memoryPaths(paths.userDir()).autoAccept),
      // Whether prompts get auto-recalled memories (src/memoryrecallhook.js), the same way.
      createAutoRecallProvider(memoryPaths(paths.userDir()).recall),
      ...(Array.isArray(extraProviders) ? extraProviders : []),
    ],
    metaFile: paths.local('config-sync.local.json'),
    ...cloud.hooks('config'),
  });
  const run = () => {
    try {
      const names = sync.syncOnce();
      if (names.length) onChanged(names);
    } catch (err) {
      console.error('[configsync] sync failed:', err && err.message);
    }
  };
  let timer = setTimeout(run, FIRST_SYNC_MS);
  const interval = setInterval(run, SYNC_INTERVAL_MS);
  const soon = () => {
    clearTimeout(timer);
    timer = setTimeout(run, SYNC_DEBOUNCE_MS);
  };
  cloud.onPulled((scope) => scope === 'config' && soon());
  return {
    /** Debounced sync, e.g. after a project was added or removed here. */
    soon,
    stop() {
      clearTimeout(timer);
      clearInterval(interval);
    },
  };
}

module.exports = { createConfigSync, startConfigSync };
