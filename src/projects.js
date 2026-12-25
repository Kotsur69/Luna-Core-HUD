// ============================================================================
// LunaCore - project / working-directory switcher
// ----------------------------------------------------------------------------
// Loads the list of working directories from config/projects.json (plus an
// optional config/projects.local.json override, gitignored). Each entry says
// WHICH FOLDER to start a PTY session in. Switching project = restart the
// session with a new `cwd`.
//
// Paths may start with "~" (expanded to the home directory), which is what makes
// the config PORTABLE across machines (different drive letters / user names).
// Validate at the boundary: entries without id/label/path are rejected. Whether
// the directory actually exists is checked by main.js just before spawning -
// a repo may only exist on one machine.
// ============================================================================

'use strict';

const fs = require('fs');
const path = require('path');
const paths = require('./paths');
const { saveJson, readForWrite } = require('./safefile');
const os = require('os');
const { hasText, normalizeText } = require('./localized');

// `paths` (config roots) is not `path` (the node module) - this file needs both,
// and it is the only one that does. Shipped projects come from the bundled root;
// the user's override lives in the WRITABLE root, resolved lazily because this
// module is required before app.whenReady(). See paths.js.
const BASE_FILE = paths.bundled('projects.json');
const localFile = () => paths.local('projects.local.json');

// Emergency list used when the config is missing or broken - we always have
// somewhere to start.
const FALLBACK = {
  activeProject: 'home',
  projects: [{ id: 'home', label: 'Home (~)', path: '~' }],
};

/** Safe read + JSON parse. Returns null when the file is missing or invalid. */
function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null; // file does not exist, or is not valid JSON
  }
}

/** Expands a leading "~" to the home directory; returns a normalized path. */
function expandHome(p, home = os.homedir()) {
  if (p === '~') return home;
  if (p.startsWith('~/') || p.startsWith('~\\')) {
    const rest = p.slice(2).split(/[\\/]+/).filter(Boolean);
    return path.join(home, ...rest);
  }
  return p;
}

// "<drive>:\Users\<name>\rest" / "/Users/<name>/rest" / "/home/<name>/rest".
const USER_HOME_RE = /^(?:[A-Za-z]:[\\/]+Users|\/Users|\/home)[\\/]+[^\\/]+(?:[\\/]+(.*))?$/;

/**
 * Re-roots a path that lives under ANOTHER user's home onto this machine's
 * home: "C:\Users\mmazur\source\repos\x" -> "<homedir>\source\repos\x".
 * The cloud sync carries projects.local.json between machines with different
 * user names, so an absolute path written on one never exists on the other.
 * Returns null when the path is not under a user home, or already under ours.
 * @param {string} p
 * @param {string} [home]
 * @returns {string|null}
 */
function rehomePath(p, home = os.homedir()) {
  if (typeof p !== 'string') return null;
  const m = USER_HOME_RE.exec(p);
  if (!m) return null;
  const rest = (m[1] || '').split(/[\\/]+/).filter(Boolean);
  const rehomed = path.normalize(path.join(home, ...rest));
  return rehomed.toLowerCase() === path.normalize(p).toLowerCase() ? null : rehomed;
}

/**
 * Collapses a path under this machine's home to "~\rest", so an entry added
 * here stays valid on every synced machine. Other paths are returned as-is.
 * @param {string} p
 * @param {string} [home]
 * @returns {string}
 */
function toPortablePath(p, home = os.homedir()) {
  const abs = path.normalize(p);
  const root = path.normalize(home);
  if (abs.toLowerCase() === root.toLowerCase()) return '~';
  const prefix = root.endsWith(path.sep) ? root : root + path.sep;
  if (!abs.toLowerCase().startsWith(prefix.toLowerCase())) return p;
  return `~${path.sep}${abs.slice(prefix.length)}`;
}

/** True when `d` is an existing directory. */
function isDir(d) {
  try {
    return Boolean(d) && fs.statSync(d).isDirectory();
  } catch {
    return false; // does not exist / no access
  }
}

/**
 * Picks the directory a session should actually start in: the configured
 * path when it exists, else its re-homed twin (see rehomePath), else null so
 * the caller can fall back AND say so.
 * @param {string} dir
 * @returns {string|null}
 */
function resolveProjectDir(dir) {
  if (isDir(dir)) return dir;
  const rehomed = rehomePath(dir);
  return isDir(rehomed) ? rehomed : null;
}

/**
 * The local form of a path read back from a persisted / synced file: "~"
 * expanded, and an absolute path from another user's home re-homed when the
 * original does not exist here (see rehomePath). When neither exists the
 * expanded path is returned, so the caller can still report it as missing.
 * @param {string} p
 * @param {(p:string) => boolean} [exists]
 * @param {string} [home]
 * @returns {string|null} null for a non-string / empty input
 */
function resolveStoredPath(p, exists = isDir, home = os.homedir()) {
  if (typeof p !== 'string' || !p.trim()) return null;
  const abs = path.normalize(expandHome(p.trim(), home));
  if (exists(abs)) return abs;
  const twin = rehomePath(abs, home);
  return twin && exists(twin) ? twin : abs;
}

/**
 * Checks a working directory BEFORE a spawn/execFile uses it. A missing cwd
 * makes the child fail with ENOENT, which every caller would otherwise read
 * as "the program is not installed".
 * @param {unknown} dir
 * @param {(d:string) => boolean} [isDirFn]
 * @returns {{ok:true}|{ok:false, error:'missingCwd', detail:string}}
 */
function checkCwd(dir, isDirFn = isDir) {
  if (typeof dir === 'string' && dir && isDirFn(dir)) return { ok: true };
  return { ok: false, error: 'missingCwd', detail: typeof dir === 'string' ? dir : '' };
}

/**
 * Validates and normalizes a single project entry. Returns an object or null.
 * `path` may be one string or a list of candidates - one per machine, e.g.
 * ["~/Desktop/repos/x", "~/source/repos/x"] - and the first that exists here
 * wins, trying each one's re-homed twin too (another user's home, see
 * rehomePath). When none exists the first is kept, so the entry still loads
 * (the repo may only live on another machine) and the spawn reports it missing.
 * @param {object} p
 * @param {(dir:string) => boolean} [exists]
 */
function normalizeProject(p, exists = isDir) {
  if (!p || typeof p !== 'object') return null;
  if (typeof p.id !== 'string' || !p.id) return null;
  // Label may be a string or a { pl, en } object - see src/localized.js.
  if (!hasText(p.label)) return null;
  const raw = Array.isArray(p.path) ? p.path : [p.path];
  const candidates = raw
    .filter((c) => typeof c === 'string' && c)
    .map((c) => path.normalize(expandHome(c)));
  if (!candidates.length) return null;
  const tries = candidates.flatMap((c) => [c, rehomePath(c)]).filter(Boolean);
  return {
    id: p.id,
    label: normalizeText(p.label),
    path: tries.find((c) => exists(c)) || candidates[0],
  };
}

/**
 * Loads projects: base (projects.json) merged with local (projects.local.json).
 * Local may override activeProject and add or replace entries by id.
 * @returns {{projects: Array<{id:string,label:string,path:string}>, activeProject: string}}
 */
function loadProjects() {
  return mergeProjects(readJson(BASE_FILE) || FALLBACK, readJson(localFile()));
}

/** Pure part of loadProjects(): parsed base + parsed local (or null) -> the list. */
function mergeProjects(base, local) {
  // Ids the user deleted via the UI. Needed because a deleted entry may come
  // from the READ-ONLY base file - removeProject() cannot erase it there, so
  // it records the id here instead and every load filters it back out.
  const removed = new Set(
    local && Array.isArray(local.removedIds) ? local.removedIds : []
  );

  // Keyed by id so local entries replace base entries with the same id
  // (insertion order is preserved).
  const byId = new Map();
  const collect = (src) => {
    if (!src || !Array.isArray(src.projects)) return;
    for (const raw of src.projects) {
      const p = normalizeProject(raw);
      if (p && !removed.has(p.id)) byId.set(p.id, p);
    }
  };
  collect(base);
  collect(local);

  let projects = [...byId.values()];
  if (projects.length === 0) {
    projects = [{ id: 'home', label: 'Home (~)', path: os.homedir() }];
  }

  // activeProject precedence: local > base > first available.
  let activeProject =
    (local && typeof local.activeProject === 'string' && local.activeProject) ||
    (typeof base.activeProject === 'string' && base.activeProject) ||
    projects[0].id;
  if (!byId.has(activeProject)) activeProject = projects[0].id;

  return { projects, activeProject };
}

/** Returns the project with the given id, or null. */
function getProject(projects, id) {
  return projects.find((p) => p.id === id) || null;
}

/** Turns a label into an id-safe slug. Falls back to "project" so an
 *  all-symbol label (rare, but a folder can be named anything) never yields
 *  an empty id. */
function slugify(label) {
  const slug = String(label)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug || 'project';
}

/** First of base, base-2, base-3, ... not already in `existingIds`. */
function uniqueId(base, existingIds) {
  if (!existingIds.has(base)) return base;
  let i = 2;
  while (existingIds.has(`${base}-${i}`)) i++;
  return `${base}-${i}`;
}

/**
 * Adds one project to projects.local.json (creating it if missing) and
 * returns the freshly reloaded { projects, activeProject } - same shape as
 * loadProjects(), so main.js can drop the result straight into its `projects`
 * list. Never touches activeProject: adding a folder must not silently
 * switch the caller's tab away from wherever it currently is (main.js's
 * switch-project IPC handles that separately, on the caller's request).
 *
 * The id is derived from the label (defaulting to the folder's own name) and
 * de-duplicated against every existing project, base + local alike, so a
 * second "my-app" on another drive does not collide with or overwrite the
 * first.
 *
 * Re-adding a folder that is ALREADY in the list (same resolved path, e.g.
 * the "+" dialog pointed at a folder twice) is a no-op: the existing entry
 * is returned as-is rather than creating a second switcher option for the
 * same directory.
 *
 * `remote` (a host's repo.clone, already checked by hostrepos.parseRemote) is
 * stored with the entry; projectsync.js validates it again on every read.
 * @param {{label?:string, path:string, remote?:string}} entry
 * @returns {{projects, activeProject, addedId:string}|null} null when `path`
 *   is missing/blank. `addedId` lets the caller select/switch to the new
 *   (or matching pre-existing) entry without having to re-derive its slug
 *   from the label.
 */
function addProject(entry) {
  if (!entry || typeof entry.path !== 'string' || !entry.path.trim()) return null;

  const resolvedPath = path.normalize(expandHome(entry.path.trim()));
  const local = localForWrite();
  if (!local) return null;
  const current = loadProjects();

  // Case-insensitive compare: Windows paths differing only by case are the
  // same directory on disk, and would otherwise pass as "distinct".
  const dupe = current.projects.find(
    (p) => p.path.toLowerCase() === resolvedPath.toLowerCase()
  );
  if (dupe) return { ...current, addedId: dupe.id };

  const label = typeof entry.label === 'string' && entry.label.trim()
    ? entry.label.trim()
    : path.basename(resolvedPath) || resolvedPath;

  // Ids from the strict read too: the list above reads leniently.
  const dropped = new Set(Array.isArray(local.removedIds) ? local.removedIds : []);
  const stored = (Array.isArray(local.projects) ? local.projects : []).map((p) => p && p.id).filter((i) => i && !dropped.has(i));
  const existingIds = new Set([...current.projects.map((p) => p.id), ...stored]);
  const id = uniqueId(slugify(label), existingIds);

  // A re-added project regenerates the id it had before removal. Drop any
  // stale entry stored under that id and lift its tombstone; otherwise
  // loadProjects() hides the new entry and cloud sync spreads it as a deletion.
  const list = Array.isArray(local.projects) ? local.projects.filter((p) => !p || p.id !== id) : [];
  const removedIds = Array.isArray(local.removedIds) ? local.removedIds.filter((r) => r !== id) : [];
  // Stored home-relative ("~\...") so the cloud-synced entry resolves on the
  // other machines too, whatever their user name is.
  const remote = typeof entry.remote === 'string' && entry.remote.startsWith('https://github.com/') ? entry.remote : null;
  list.push({ id, label, path: toPortablePath(resolvedPath), ...(remote ? { remote } : {}) });

  paths.ensureUserDir();
  saveJson(localFile(), { ...local, projects: list, removedIds });

  return { ...loadProjects(), addedId: id };
}

/** projects.local.json for a write: null when it is locked, so nothing is replaced. */
function localForWrite() {
  try {
    return readForWrite(localFile()) || {};
  } catch (err) {
    console.error('[projects] not saved, file unreadable:', err && err.message);
    return null;
  }
}

/**
 * Removes one project by id and returns the freshly reloaded
 * { projects, activeProject } - same shape as loadProjects().
 *
 * Works for BOTH kinds of entry:
 *   - local-only (added via the "+" dialog): dropped straight out of
 *     projects.local.json's `projects` array.
 *   - shipped in the read-only base file (config/projects.json): the base
 *     file itself is never touched, so the id is recorded in local's
 *     `removedIds` instead - loadProjects() filters it back out on every
 *     read. This is how a stale/duplicate DEFAULT entry (not just a
 *     user-added one) becomes deletable from the app.
 *
 * Never picks a new activeProject itself: if the removed entry was active,
 * loadProjects()'s existing "activeProject not in byId -> first available"
 * fallback takes over, same as it already does for a bad/missing id.
 * @param {string} id
 * @returns {{projects, activeProject}|null} null when `id` is missing/blank.
 */
function removeProject(id) {
  if (typeof id !== 'string' || !id) return null;

  const local = localForWrite();
  if (!local) return null;
  const list = Array.isArray(local.projects) ? local.projects.filter((p) => p && p.id !== id) : [];
  const removedIds = new Set(Array.isArray(local.removedIds) ? local.removedIds : []);
  removedIds.add(id);

  paths.ensureUserDir();
  saveJson(localFile(), { ...local, projects: list, removedIds: [...removedIds] });

  return loadProjects();
}

// expandHome + normalizeProject + slugify + uniqueId are pure (no I/O) -
// exported for the tests. addProject/removeProject do real file I/O (write
// projects.local.json) and are covered by the manual checklist instead, same
// as loadProjects() itself.
module.exports = {
  loadProjects,
  mergeProjects,
  /** The two files loadProjects() reads, for the cloud sync (src/projectsync.js). */
  projectFiles: () => ({ baseFile: BASE_FILE, localFile: localFile() }),
  getProject,
  normalizeProject,
  expandHome,
  rehomePath,
  toPortablePath,
  resolveProjectDir,
  resolveStoredPath,
  checkCwd,
  isDir,
  addProject,
  removeProject,
  slugify,
  uniqueId,
};
