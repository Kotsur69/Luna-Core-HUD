// ============================================================================
// LunaCore - git worktrees for tabs (DONE_ORCHESTRATOR_PLAN.md, build slice 1)
// ----------------------------------------------------------------------------
// "New tab in worktree": one isolated checkout + branch per tab, so two
// Claudes working on the same project never edit the same files on disk.
//
// Layout: <repo>/../.luna-worktrees/<repo-name>/<slug> on branch luna/<slug>,
// OUTSIDE the main checkout so its watchers, tests and git status never see
// the worktree. The repo name level keeps two repos sharing one parent folder
// apart.
//
// What git does not carry: top-level `.env*` files are copied. `node_modules`
// is deliberately NOT linked - the plan's "cheap junction" idea is a trap:
// `git worktree remove` follows a junction while it deletes the worktree's
// ignored files and empties the junction's TARGET - the MAIN checkout's
// node_modules. Verified on git 2.53.0.windows.1 with AND without --force:
// git exits 0 and the target is left with 0 entries. The tab runs its own
// install instead, and removeWorktree unlinks any such link first (below).
//
// Removal (removeWorktree) is only for God Mode packages whose branch is
// pushed, and refuses a worktree with anything uncommitted: it may hold the
// only copy of that work. No --force, so git itself re-checks. Before git
// runs, every junction / symlink at <root>/node_modules, <root>/<dir>/
// node_modules and directly inside those folders is unlinked - the link
// only, never a recursive delete. A link that cannot be unlinked stops the
// removal before git is run. Unity editors a worker left open on the
// worktree are closed first (src/unityWorktreeEditors.js); when git still
// fails ("Filename too long" under Library/, a lock), a registered linked
// worktree's folder is deleted with long-path support and pruned.
//
// Branch deletion (deleteBranch) is only for branches a failed God Mode
// launch left behind: `luna/` names only, never the checked-out branch, and
// never one with commits beyond its start point. deleteMergedBranch is the
// post-merge variant: only a `luna/` branch origin/<base> already contains.
//
// After a merge landed (orchestraFinalize.js post-merge steps):
// updateLocalBase fast-forwards the main checkout when it sits clean on the
// base branch, and runs `npm ci` there when the dependency files changed.
// Never a reset, a stash or a force.
// ============================================================================

'use strict';

const fs = require('fs');
const path = require('path');
// Walks of node_modules use the non-asar fs (src/plainFs.js).
const { plainFs } = require('./plainFs');
const { execFile, exec } = require('child_process');
const { withGitSlot, forgetPooledReads, laneOf, isShareable } = require('./gitpool');
const { gitTimeoutFor } = require('./gitTimeouts');
const { createVerifySemaphore, sharedVerifySemaphore, DEFAULT_VERIFY_CONCURRENCY } = require('./verifySemaphore');
const {
  checkMainNodeModules,
  linkNodeModules,
  createWorktreePool: createRawWorktreePool,
  DEFAULT_WARM_POOL_SIZE,
  MAX_WARM_POOL_SIZE,
} = require('./worktreePool');
const unityEditors = require('./unityWorktreeEditors');

const WORKTREE_DIR = '.luna-worktrees';
const BRANCH_PREFIX = 'luna/';
const MAX_SLUG_CHARS = 48;
const GIT_TIMEOUT_MS = 30000;
const REMOTE_TIMEOUT_MS = 60000;
// `git worktree remove` deletes the folder's ignored files too: a real
// node_modules on Windows can take minutes, far longer than GIT_TIMEOUT_MS.
const REMOVE_TIMEOUT_MS = 10 * 60 * 1000;
// The folder-delete fallback after a failed `git worktree remove`: Windows
// releases a killed editor's handles a moment after the process is gone.
const FALLBACK_RM_RETRIES = 5;
const FALLBACK_RM_RETRY_DELAY_MS = 500;
// `git worktree remove` refusing on purpose: the fallback must never override these.
const GIT_REFUSAL_RE = /modified or untracked files|is locked|locked working tree|submodule/i;
// `git worktree add` checks out the whole tree: ~1250 files on a loaded
// Windows PC (AV, parallel suites, other workers' installs) has run past
// GIT_TIMEOUT_MS while still making progress, and each retry redid it all.
// Quick probes (rev-parse) keep the 30s guard against a truly hung git.
const ADD_TIMEOUT_MS = 5 * 60 * 1000;
const STDERR_TAIL_CHARS = 300;
// git's own words for "this folder is in no repository".
const NOT_REPO_RE = /not a git repository/i;
// `git worktree add` failures that can clear up on their own (a lock held by
// another git, a file still busy) - worth an automatic retry.
const TRANSIENT_ADD_RE = /\.lock\b|unable to (create|lock|unlink)|permission denied|resource (temporarily )?unavailable|device or resource busy/i;
const DEPENDENCY_DIR = 'node_modules';
const ENV_FILE_RE = /^\.env(\..+)?$/;
// A commit a new worktree may start from instead of HEAD (a dependency's
// pushed head) - full or abbreviated hex only, never a ref or an option.
const BASE_SHA_RE = /^[0-9a-f]{7,64}$/;
// A base branch name as the plan store accepts it (orchestraSupervisor.isBaseBranch).
const BASE_BRANCH_RE = /^[A-Za-z0-9_][A-Za-z0-9._/-]{0,199}$/;
const isSafeBase = (v) => typeof v === 'string' && BASE_BRANCH_RE.test(v) && !v.includes('..') && !v.endsWith('.lock');
// A fixed command string: npm is a .cmd on Windows, so it needs a shell.
const NPM_CI_COMMAND = 'npm ci --no-audit --no-fund';
const NPM_CI_TIMEOUT_MS = 10 * 60 * 1000;
const SHELL_MAX_BUFFER = 8 * 1024 * 1024;
// Files whose change between the old and new local HEAD means a fresh install.
const DEP_FILES = ['package.json', 'package-lock.json'];

/**
 * Turns a free-form tab name into a safe folder + branch name: lower-case
 * a-z, 0-9 and single dashes. Anything that git ref rules or Windows paths
 * could object to (dots, slashes, spaces, `..`, `.lock`) is simply not in
 * the alphabet.
 * @param {unknown} name
 * @returns {string|null} null when nothing usable is left
 */
function slugify(name) {
  if (typeof name !== 'string') return null;
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .slice(0, MAX_SLUG_CHARS)
    .replace(/^-+|-+$/g, '');
  return slug || null;
}

/**
 * @param {string} repoRoot top level of the main checkout
 * @param {string} slug
 * @returns {string}
 */
function worktreePathFor(repoRoot, slug) {
  return path.join(path.dirname(repoRoot), WORKTREE_DIR, path.basename(repoRoot), slug);
}

/** Branch prefixes a caller may ask for (God Mode free runs use luna-free/, plan runs luna-plan/). */
const BRANCH_PREFIXES = new Set([BRANCH_PREFIX, 'luna-free/', 'luna-plan/']);

/** @param {string} slug @param {string} [prefix] one of BRANCH_PREFIXES */
function branchFor(slug, prefix = BRANCH_PREFIX) {
  return `${BRANCH_PREFIXES.has(prefix) ? prefix : BRANCH_PREFIX}${slug}`;
}

/** First non-empty line of git's stderr - enough to tell the user what broke. */
function firstLine(text) {
  return (
    String(text || '')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find(Boolean) || ''
  );
}

/**
 * The line of git's stderr that says why it failed: the first `fatal:` /
 * `error:` line, else the first line. git prints progress ("Preparing
 * worktree ...") before the reason, so firstLine alone hides it.
 */
function gitError(text) {
  const lines = String(text || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  return lines.find((l) => /^(fatal|error):/i.test(l)) || lines[0] || '';
}

/**
 * Why git never answered, or '' when it ran and exited non-zero. A killed
 * process (our timeout) or a spawn error (string code, e.g. ENOENT) says
 * nothing about the folder - git's own exit code does.
 */
function gitBroke(err, timeoutMs = GIT_TIMEOUT_MS) {
  if (!err) return '';
  if (isTimeout(err)) return `git timed out after ${Math.round(timeoutMs / 1000)}s`;
  if (typeof err.code === 'string') return `git did not start (${err.code})`;
  return '';
}

/**
 * One line on why an execFile git call failed, never empty: our timeout or a
 * spawn error first (git's stderr is usually empty then), else git's own
 * fatal/error line, else the exec error's first line.
 * @param {Error|null} err the execFile callback error
 * @param {string} stderr
 * @param {number} [timeoutMs] the timeout the call ran with
 */
function gitFailure(err, stderr, timeoutMs = GIT_TIMEOUT_MS) {
  const broke = gitBroke(err, timeoutMs);
  const said = gitError(stderr);
  if (broke) return said ? `${broke}; ${said}` : broke;
  return said || firstLine(err && err.message) || 'git failed without output';
}

/** A process killed by our timer (execFile sets killed / signal). */
function isTimeout(err) {
  return !!(err && (err.killed || err.signal));
}

/** git's exit code: 0 on success, null when it never exited on its own. */
function exitCode(err) {
  if (!err) return 0;
  return typeof err.code === 'number' ? err.code : null;
}

/**
 * Runs git without a shell; never rejects. Resolves
 * {ok, stdout, stderr, broke, timedOut, code, cwd, args, timeoutMs} - enough
 * for gitDetail() to say exactly what happened.
 *
 * Holds a slot of the shared git pool (src/gitpool.js) while git runs, so
 * probes like `rev-parse --show-toplevel` cannot pile up unbounded, and a
 * long `worktree add` / `worktree remove` / fetch waits in the slow lane
 * instead of taking a slot a status poll needs. The timeout counts from the
 * moment git starts, not from when the call was queued.
 * @param {{timeoutMs?: number, maxBuffer?: number,
 *   withSlot?: (lane:string, task:() => Promise<any>) => Promise<any>}} [opts]
 *   withSlot: the limiter to hold a slot of (tests inject their own pool's)
 */
function runGit(cwd, args, execImpl = execFile, opts = {}) {
  // Commands that move data get minutes (src/gitTimeouts.js): killed early they stop halfway.
  const timeoutMs = Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : gitTimeoutFor(args, GIT_TIMEOUT_MS);
  const withSlot = typeof opts.withSlot === 'function' ? opts.withSlot : withGitSlot;
  const write = !isShareable(args);
  // A write here must not let a poller share a read answered before it.
  if (write) forgetPooledReads(cwd);
  const spawn = () =>
    new Promise((resolve) => {
      const execOpts = { windowsHide: true, timeout: timeoutMs };
      if (Number.isFinite(opts.maxBuffer) && opts.maxBuffer > 0) execOpts.maxBuffer = opts.maxBuffer;
      execImpl('git', ['-C', cwd, ...args], execOpts, (err, stdout, stderr) =>
        resolve({
          ok: !err,
          stdout: String(stdout || ''),
          stderr: String(stderr || ''),
          broke: gitBroke(err, timeoutMs),
          timedOut: isTimeout(err),
          code: exitCode(err),
          cwd,
          args,
          timeoutMs,
        }),
      );
    });
  return withSlot(laneOf(args, timeoutMs), spawn).then((res) => {
    if (write) forgetPooledReads(cwd);
    return res;
  });
}

/** The end of git's stderr on one line - the reason is usually last. */
function stderrTail(text) {
  const flat = String(text || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .join(' | ');
  return flat.length > STDERR_TAIL_CHARS ? `...${flat.slice(-STDERR_TAIL_CHARS)}` : flat;
}

/**
 * One line that says what git was asked, where, and how it ended: exit code
 * or timeout, and the tail of its stderr. Never empty.
 * @param {{args?:string[], cwd?:string, ok?:boolean, timedOut?:boolean, broke?:string,
 *   code?:number|null, stderr?:string, timeoutMs?:number}} res a runGit result
 */
function gitDetail(res) {
  const cmd = `git ${(res.args || []).join(' ')}`.trim();
  let how;
  if (res.timedOut) how = `timed out after ${Math.round((res.timeoutMs || GIT_TIMEOUT_MS) / 1000)}s (killed, no exit code)`;
  else if (res.broke) how = res.broke;
  else how = `exit ${res.code == null ? (res.ok ? 0 : 'unknown') : res.code}, not timed out`;
  const tail = stderrTail(res.stderr);
  return `${cmd} in ${res.cwd || '?'}: ${how}${tail ? `; stderr: ${tail}` : '; no stderr'}`;
}

/**
 * Copies the top-level `.env*` files the worktree does not already have (git
 * gave it every tracked one, e.g. `.env.example`) - but only those git ignores
 * there: any other copy could be committed by a worker's `git add -A` and
 * pushed. info/exclude is shared with the user's repository, so it is not
 * written to; an uncovered file is left out and reported.
 * @returns {Promise<{copied:number, skipped:string[]}>}
 */
async function copyEnvFiles(fromDir, toDir, fsImpl = fs, execImpl = execFile) {
  let entries = [];
  try {
    entries = fsImpl.readdirSync(fromDir, { withFileTypes: true });
  } catch {
    return { copied: 0, skipped: [] };
  }
  const names = entries
    .filter((e) => e.isFile() && ENV_FILE_RE.test(e.name) && !fsImpl.existsSync(path.join(toDir, e.name)))
    .map((e) => e.name);
  if (!names.length) return { copied: 0, skipped: [] };
  // Exit 1 = none is ignored; any failure copies nothing.
  const check = await runGit(toDir, ['check-ignore', '--', ...names], execImpl);
  const ignored = new Set(check.ok ? check.stdout.split(/\r?\n/).map((l) => l.trim()) : []);
  let copied = 0;
  for (const name of names.filter((n) => ignored.has(n))) {
    try {
      fsImpl.copyFileSync(path.join(fromDir, name), path.join(toDir, name));
      copied += 1;
    } catch {
      /* one unreadable file must not fail the whole tab */
    }
  }
  const skipped = names.filter((n) => !ignored.has(n));
  if (skipped.length) console.warn(`[worktrees] not copied into ${toDir} (git does not ignore them): ${skipped.join(', ')}`);
  return { copied, skipped };
}

/**
 * Why `git rev-parse --show-toplevel` gave no top level. 'notRepo' only when
 * git itself says the folder is in no repository; a timeout, a git that did
 * not start, or any other failure is 'gitFailed' (retryable) - right after a
 * PC wake a fine repo can fail this way, and it must not read as "not a repo".
 * Both always carry a detail naming the command, the folder, the exit code or
 * timeout, and git's stderr.
 * @param {object} top a runGit result
 * @returns {{ok:false, error:'notRepo'|'gitFailed', detail:string, retryable?:boolean}}
 */
function topLevelFailure(top) {
  if (!top.ok) {
    if (!top.broke && NOT_REPO_RE.test(top.stderr)) return { ok: false, error: 'notRepo', detail: gitDetail(top) };
    return { ok: false, error: 'gitFailed', detail: gitDetail(top), retryable: true };
  }
  return { ok: false, error: 'gitFailed', detail: `${gitDetail(top)}; printed no top-level folder`, retryable: true };
}

/**
 * Creates a worktree + branch for a new tab, branching from the current HEAD
 * of the checkout `repoPath` lives in.
 *
 * When `repoPath` is a sub-folder of its repo, the returned `cwd` is the same
 * sub-folder inside the worktree, so the tab opens where the project does.
 *
 * @param {string} repoPath the project's folder
 * @param {unknown} name tab / branch name as typed
 * @param {{execImpl?: Function, fsImpl?: typeof fs, base?: string, branchPrefix?: string, linkNodeModules?: boolean}} [deps]
 *   base: commit sha to branch from instead of HEAD
 *   branchPrefix: 'luna/' (default), 'luna-free/' or 'luna-plan/' - anything else is ignored
 *   linkNodeModules: opt-in junction to main's node_modules (validated non-empty before creation)
 * A failure that may clear up on its own (git hung, did not start, a lock)
 * carries `retryable: true`. A failure after git already created the folder
 * carries its `root` and `branch`, so the caller can clean it up.
 * @returns {Promise<{ok:true, cwd:string, root:string, branch:string, envCopied:number, nodeModulesLinked?:true}
 *   | {ok:false, error:'badName'|'notRepo'|'noCommits'|'exists'|'emptyNodeModules'|'targetExists'|'linkFailed'|'gitFailed', detail?:string,
 *      reason?:string, retryable?:boolean, root?:string, branch?:string}>}
 */
async function addWorktree(repoPath, name, deps = {}) {
  const execImpl = deps.execImpl || execFile;
  const fsImpl = deps.fsImpl || fs;

  const slug = slugify(name);
  if (!slug) return { ok: false, error: 'badName', detail: `no usable letters or digits in ${JSON.stringify(String(name))}` };

  const top = await runGit(repoPath, ['rev-parse', '--show-toplevel'], execImpl);
  const repoRoot = top.ok ? firstLine(top.stdout) : '';
  if (!repoRoot) return topLevelFailure(top);
  const root = path.resolve(repoRoot);

  const head = await runGit(root, ['rev-parse', '--verify', 'HEAD'], execImpl);
  // A hung git says nothing about the commits either.
  if (head.broke) return { ok: false, error: 'gitFailed', detail: gitDetail(head), retryable: true };
  if (!head.ok) return { ok: false, error: 'noCommits', detail: gitDetail(head) };

  const target = worktreePathFor(root, slug);
  if (fsImpl.existsSync(target)) return { ok: false, error: 'exists', detail: target };

  // When a caller opts into a node_modules junction, validate that the main
  // checkout's node_modules is populated BEFORE creating the worktree or link.
  const linkFs = deps.fsImpl || plainFs();
  if (deps.linkNodeModules === true) {
    const nmCheck = checkMainNodeModules(root, linkFs);
    if (!nmCheck.ok) {
      return { ok: false, error: 'emptyNodeModules', reason: nmCheck.reason, detail: nmCheck.detail };
    }
  }

  const branch = branchFor(slug, deps.branchPrefix);
  const base =typeof deps.base === 'string' && BASE_SHA_RE.test(deps.base) ? deps.base : 'HEAD';
  const add = await runGit(root, ['worktree', 'add', '-b', branch, target, base], execImpl, { timeoutMs: ADD_TIMEOUT_MS });
  if (!add.ok) {
    const reason = gitError(add.stderr);
    const failed = {
      ok: false,
      error: 'gitFailed',
      detail: reason && !add.broke ? reason : gitDetail(add),
      retryable: !!add.broke || TRANSIENT_ADD_RE.test(add.stderr),
    };
    // The folder did not exist before this call: whatever is there now is ours.
    return fsImpl.existsSync(target) ? { ...failed, root: target, branch } : failed;
  }

  let nodeModulesLinked = false;
  if (deps.linkNodeModules === true) {
    const linked = linkNodeModules(root, target, linkFs);
    if (!linked.ok) {
      return { ok: false, error: linked.error, detail: linked.detail, root: target, branch };
    }
    nodeModulesLinked = true;
  }

  const env = await copyEnvFiles(root, target, fsImpl, execImpl);

  const rel = path.relative(root, path.resolve(repoPath));
  const sub = rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? path.join(target, rel) : target;
  const cwd = fsImpl.existsSync(sub) ? sub : target;

  return {
    ok: true,
    cwd,
    root: target,
    branch,
    envCopied: env.copied,
    // Not ignored by git: left out (see copyEnvFiles).
    ...(env.skipped.length ? { envSkipped: env.skipped } : {}),
    ...(nodeModulesLinked ? { nodeModulesLinked: true } : {}),
  };
}

/**
 * How many uncommitted changes the checkout has - worktrees branch from
 * HEAD, so the God Mode plan warns that workers will not see them.
 * @param {string} repoPath
 * @returns {Promise<number|null>} null when it is not a repo or git failed
 */
async function dirtyCount(repoPath, deps = {}) {
  const res = await runGit(repoPath, ['status', '--porcelain'], deps.execImpl || execFile);
  if (!res.ok) return null;
  return res.stdout.split('\n').filter((l) => l.trim()).length;
}

/** fs.lstatSync or null - a missing path is simply not a link. */
function lstatOrNull(p, fsImpl) {
  try {
    return fsImpl.lstatSync(p);
  } catch {
    return null;
  }
}

/** Directory entry names, [] when the folder cannot be read. */
function namesIn(dir, fsImpl) {
  try {
    return fsImpl.readdirSync(dir);
  } catch {
    return [];
  }
}

/**
 * Removes ONE link - the link itself, never what it points to. A Windows
 * junction is a directory reparse point: unlink handles it on current Node,
 * rmdir (non-recursive) is the fallback. Throws when neither works.
 */
function unlinkOnly(p, fsImpl) {
  try {
    fsImpl.unlinkSync(p);
  } catch (unlinkErr) {
    try {
      fsImpl.rmdirSync(p);
    } catch {
      throw unlinkErr;
    }
  }
}

/**
 * Every place under `root` where a dependency link can sit: node_modules of
 * the root and of each direct sub-folder (e.g. mobile/node_modules).
 * @returns {string[]}
 */
function dependencyDirs(root, fsImpl) {
  const dirs = [path.join(root, DEPENDENCY_DIR)];
  for (const name of namesIn(root, fsImpl)) {
    if (name === DEPENDENCY_DIR || name === '.git') continue;
    const sub = path.join(root, name);
    const st = lstatOrNull(sub, fsImpl);
    if (st && st.isDirectory() && !st.isSymbolicLink()) dirs.push(path.join(sub, DEPENDENCY_DIR));
  }
  return dirs;
}

/**
 * The links in one node_modules: the folder itself when it is a link, else
 * the links directly inside it and inside its @scope folders (npm link,
 * workspaces).
 * @returns {string[]}
 */
function linksIn(dir, fsImpl) {
  const st = lstatOrNull(dir, fsImpl);
  if (!st) return [];
  if (st.isSymbolicLink()) return [dir];
  if (!st.isDirectory()) return [];
  const links = [];
  for (const name of namesIn(dir, fsImpl)) {
    const p = path.join(dir, name);
    const entry = lstatOrNull(p, fsImpl);
    if (!entry) continue;
    if (entry.isSymbolicLink()) links.push(p);
    else if (name.startsWith('@') && entry.isDirectory()) {
      for (const scoped of namesIn(p, fsImpl)) {
        const sp = path.join(p, scoped);
        const se = lstatOrNull(sp, fsImpl);
        if (se && se.isSymbolicLink()) links.push(sp);
      }
    }
  }
  return links;
}

/**
 * THE helper every `git worktree remove` caller runs first (removeWorktree
 * here, lunasworkCheckpoint's throwaway revert worktree): unlinks every
 * dependency junction / symlink under `root` (see the header) - the link only,
 * with a non-recursive unlink / rmdir, never what it points at. git would
 * otherwise delete THROUGH it and empty the target (the main checkout's
 * node_modules). A real node_modules folder is the worktree's own and is left
 * for git to remove with the rest. Stops at the first link that will not go:
 * the caller must then not run git at all.
 * @param {string} root the worktree's top folder
 * @param {typeof fs} [fsImpl]
 * @returns {{ok:true, unlinked:string[]} | {ok:false, detail:string, unlinked:string[]}}
 */
function unlinkDependencyLinks(root, fsImpl = plainFs()) {
  const unlinked = [];
  for (const dir of dependencyDirs(root, fsImpl)) {
    for (const link of linksIn(dir, fsImpl)) {
      try {
        unlinkOnly(link, fsImpl);
        unlinked.push(link);
      } catch (err) {
        const why = err && err.code ? err.code : err instanceof Error ? err.message : String(err);
        return { ok: false, detail: `cannot unlink ${link} (${why}); git worktree remove was not run`, unlinked };
      }
    }
  }
  return { ok: true, unlinked };
}

/** A path fs can delete past MAX_PATH: `\\?\C:\...` on Windows (absolute paths), unchanged elsewhere. */
function longPath(p, platform = process.platform) {
  const abs = path.resolve(p);
  return platform === 'win32' ? path.win32.toNamespacedPath(abs) : abs;
}

/** Default folder delete for the fallback: recursive, retried while Windows still releases handles. */
function rmDirLongPath(dir) {
  return plainFs().promises.rm(longPath(dir), {
    recursive: true,
    force: true,
    maxRetries: FALLBACK_RM_RETRIES,
    retryDelay: FALLBACK_RM_RETRY_DELAY_MS,
  });
}

/** True when `child` is `parent` or a folder under it (case-folded on Windows). */
function pathWithin(parent, child) {
  const norm = (p) => {
    const r = path.resolve(p).replace(/[\\/]+$/, '');
    return process.platform === 'win32' ? r.toLowerCase() : r;
  };
  const a = norm(parent);
  const b = norm(child);
  return b === a || b.startsWith(a + path.sep);
}

/**
 * After `git worktree remove` failed (a long Library/ path, a handle Unity
 * just let go of): deletes the folder itself, then `git worktree prune`.
 * ONLY for a registered, unlocked LINKED worktree inside
 * <parent>/.luna-worktrees/ (worktreePathFor): never the main one (the first
 * entry of `git worktree list`), never a folder holding the main checkout or
 * repoPath, never a folder git does not list - and never when git refused on
 * purpose (modified / untracked files, a lock, submodules).
 * @param {string} gitStderr what `git worktree remove` said
 * @returns {Promise<{ok:true} | {ok:false, detail:string|null}>} detail null = not attempted
 */
async function removeFolderFallback(repoPath, root, gitStderr, execImpl, deps) {
  if (GIT_REFUSAL_RE.test(gitStderr)) return { ok: false, detail: null };
  const listed = await listWorktrees(repoPath, { execImpl });
  if (!Array.isArray(listed) || listed.length < 2) return { ok: false, detail: null };
  const index = listed.findIndex((w) => pathWithin(w.root, root) && pathWithin(root, w.root));
  if (index <= 0 || listed[index].locked) return { ok: false, detail: null };
  const main = listed[0].root;
  if (pathWithin(root, main) || pathWithin(root, repoPath)) return { ok: false, detail: null };
  if (!pathWithin(path.join(path.dirname(path.resolve(main)), WORKTREE_DIR), root)) return { ok: false, detail: null };
  const rmDir = typeof deps.rmDir === 'function' ? deps.rmDir : rmDirLongPath;
  try {
    await rmDir(root);
  } catch (err) {
    const why = err && err.code ? err.code : String(err && err.message ? err.message : err).slice(0, 200);
    return { ok: false, detail: `deleting the folder failed too: ${why}` };
  }
  const exists = typeof deps.existsSync === 'function' ? deps.existsSync : (p) => fs.existsSync(longPath(p));
  if (exists(root)) return { ok: false, detail: 'deleting the folder left it in place' };
  // A failed prune only leaves a stale registration; git prunes it later on its own.
  await pruneWorktrees(repoPath, { execImpl });
  return { ok: true };
}

/** Default editor closer: Unity editors on the worktree (Windows + a Unity project only). */
const defaultCloseEditors = (root, opts) => unityEditors.closeEditorsIfUnity(root, opts);

/** closeEditors' answer in a fixed shape; a rejection becomes one failed entry. */
async function closeWorktreeEditors(closeEditors, root, repoPath) {
  try {
    const res = await closeEditors(root, { repoPath });
    return {
      closed: Array.isArray(res && res.closed) ? res.closed : [],
      failed: Array.isArray(res && res.failed) ? res.failed : [],
    };
  } catch (err) {
    const detail = String(err && err.message ? err.message : err).slice(0, 200);
    return { closed: [], failed: [{ pid: null, projectPath: null, detail }] };
  }
}

/**
 * Removes a worktree whose work is safe elsewhere (pushed). Refuses when it
 * has uncommitted changes; the branch itself is kept. Then any Unity editor
 * open on the worktree is closed (never one on the main checkout), and
 * dependency links are unlinked - a link that will not go stops the removal
 * before git runs. git gets REMOVE_TIMEOUT_MS: deleting a real node_modules
 * is slow. When git fails (e.g. "Filename too long" under Library/), a
 * registered linked worktree's folder is deleted with long-path support and
 * the registration pruned (removeFolderFallback).
 * @param {string} repoPath any folder of the main checkout
 * @param {string} root the worktree's top folder
 * @param {{execImpl?: Function, fsImpl?: typeof fs,
 *   closeEditors?: (root:string, opts:{repoPath:string}) => Promise<{closed:object[], failed:object[]}>,
 *   rmDir?: (dir:string) => Promise<void>, existsSync?: (p:string) => boolean}} [deps]
 * @returns {Promise<{ok:true, editors:{closed:object[], failed:object[]}, fallback?:string}
 *   | {ok:false, error:'dirty'|'linkRemoveFailed'|'gitFailed', detail?:string, editors?:{closed:object[], failed:object[]}}>}
 *   fallback: git's failure, when the folder was deleted without it
 */
async function removeWorktree(repoPath, root, deps = {}) {
  const execImpl = deps.execImpl || execFile;
  const fsImpl = deps.fsImpl || plainFs();
  const status = await runGit(root, ['status', '--porcelain'], execImpl);
  if (!status.ok) return { ok: false, error: 'gitFailed', detail: gitDetail(status) };
  if (status.stdout.trim()) return { ok: false, error: 'dirty', detail: firstLine(status.stdout) };
  const closeEditors = typeof deps.closeEditors === 'function' ? deps.closeEditors : defaultCloseEditors;
  const editors = await closeWorktreeEditors(closeEditors, root, repoPath);
  if (editors.closed.length) {
    // A closing editor may have saved files: check again before anything is deleted.
    const again = await runGit(root, ['status', '--porcelain'], execImpl);
    if (!again.ok) return { ok: false, error: 'gitFailed', detail: gitDetail(again), editors };
    if (again.stdout.trim()) return { ok: false, error: 'dirty', detail: firstLine(again.stdout), editors };
  }
  const links = unlinkDependencyLinks(root, fsImpl);
  if (!links.ok) return { ok: false, error: 'linkRemoveFailed', detail: links.detail, editors };
  const res = await runGit(repoPath, ['worktree', 'remove', '--', root], execImpl, { timeoutMs: REMOVE_TIMEOUT_MS });
  if (res.ok) return { ok: true, editors };
  const reason = res.broke ? '' : gitError(res.stderr);
  const detail = reason ? `${reason} (${gitDetail(res)})` : gitDetail(res);
  const forced = await removeFolderFallback(repoPath, root, res.stderr, execImpl, deps);
  if (forced.ok) return { ok: true, editors, fallback: detail };
  return { ok: false, error: 'gitFailed', detail: forced.detail ? `${detail}; ${forced.detail}` : detail, editors };
}

/**
 * Every worktree of the repo (the main one included) with the branch it has
 * checked out (null when detached).
 * @returns {Promise<Array<{root:string, branch:string|null}>|null>} null when git failed
 */
async function listWorktrees(repoPath, deps = {}) {
  const res = await runGit(repoPath, ['worktree', 'list', '--porcelain'], deps.execImpl || execFile);
  if (!res.ok) return null;
  const out = [];
  for (const block of res.stdout.split(/\r?\n\r?\n/)) {
    const lines = block.split(/\r?\n/).map((l) => l.trim());
    const dir = lines.find((l) => l.startsWith('worktree '));
    if (!dir) continue;
    const ref = lines.find((l) => l.startsWith('branch refs/heads/'));
    const locked = lines.some((l) => l === 'locked' || l.startsWith('locked '));
    out.push({ root: dir.slice('worktree '.length), branch: ref ? ref.slice('branch refs/heads/'.length) : null, ...(locked ? { locked: true } : {}) });
  }
  return out;
}

/** `git worktree prune`: drops registrations whose folder is gone. */
async function pruneWorktrees(repoPath, deps = {}) {
  const res = await runGit(repoPath, ['worktree', 'prune'], deps.execImpl || execFile);
  return res.ok ? { ok: true } : { ok: false, error: 'gitFailed', detail: gitError(res.stderr) };
}

// Only branches LunaCore itself names (`luna/<slug>`) may ever be deleted.
const OWN_BRANCH_RE = /^luna\/[a-z0-9][a-z0-9-]{0,63}$/;

/**
 * How many commits `branch` has that its start point does not: with a
 * recorded base sha, `base..branch`; without one, the commits no other LOCAL
 * branch reaches (a pushed branch from an earlier run counts as having work).
 * @returns {Promise<number|null>} null when git failed
 */
async function ownCommitCount(repoPath, branch, base, execImpl) {
  const ref = `refs/heads/${branch}`;
  const args =
    typeof base === 'string' && BASE_SHA_RE.test(base)
      ? ['rev-list', '--count', `${base}..${ref}`]
      : ['rev-list', '--count', ref, '--not', `--exclude=${branch}`, '--branches'];
  const res = await runGit(repoPath, args, execImpl);
  const n = res.ok ? Number.parseInt(firstLine(res.stdout), 10) : NaN;
  return Number.isInteger(n) ? n : null;
}

/**
 * Deletes a branch left by a failed God Mode launch. Refuses anything that
 * is not LunaCore's own `luna/` branch, the checked-out branch, and a branch
 * with commits beyond its start point - real work is never deleted.
 * @param {string} repoPath any folder of the main checkout
 * @param {unknown} branch e.g. `luna/core-abc12`
 * @param {{execImpl?: Function, base?: string|null}} [deps] base: the sha the
 *   branch was created from (pkg.baseSha / the dependency head)
 * @returns {Promise<{ok:true} | {ok:false, error:'badName'|'checkedOut'|'hasCommits'|'gitFailed', detail?:string}>}
 */
async function deleteBranch(repoPath, branch, deps = {}) {
  const execImpl = deps.execImpl || execFile;
  if (typeof branch !== 'string' || !branch.startsWith(BRANCH_PREFIX) || !OWN_BRANCH_RE.test(branch)) {
    return { ok: false, error: 'badName' };
  }
  const head = await runGit(repoPath, ['symbolic-ref', '--quiet', '--short', 'HEAD'], execImpl);
  if (head.ok && firstLine(head.stdout) === branch) return { ok: false, error: 'checkedOut' };
  const own = await ownCommitCount(repoPath, branch, deps.base, execImpl);
  if (own === null) return { ok: false, error: 'gitFailed', detail: 'rev-list failed' };
  if (own > 0) return { ok: false, error: 'hasCommits', detail: String(own) };
  const res = await runGit(repoPath, ['branch', '-D', '--', branch], execImpl);
  return res.ok ? { ok: true } : { ok: false, error: 'gitFailed', detail: firstLine(res.stderr) };
}

/**
 * Local branch names under `luna/`.
 * @returns {Promise<string[]|null>} null when git failed
 */
async function listOwnBranches(repoPath, deps = {}) {
  const res = await runGit(
    repoPath,
    ['for-each-ref', '--format=%(refname:short)', `refs/heads/${BRANCH_PREFIX}`],
    deps.execImpl || execFile,
  );
  if (!res.ok) return null;
  return res.stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((b) => OWN_BRANCH_RE.test(b));
}

/**
 * Branches checked out in any worktree of the repo (the main one included).
 * @returns {Promise<string[]|null>} null when git failed
 */
async function worktreeBranches(repoPath, deps = {}) {
  const res = await runGit(repoPath, ['worktree', 'list', '--porcelain'], deps.execImpl || execFile);
  if (!res.ok) return null;
  return res.stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.startsWith('branch refs/heads/'))
    .map((l) => l.slice('branch refs/heads/'.length));
}

/**
 * Why `git rev-parse --verify HEAD` failed, in the words other callers use:
 * 'notRepo' only when git says so, 'noCommits' for a repo without a HEAD,
 * else 'gitFailed' (a timeout, a git that did not start, anything else).
 * @param {object} res a failed runGit result
 * @returns {'notRepo'|'noCommits'|'gitFailed'}
 */
function headFailureReason(res) {
  if (res.broke) return 'gitFailed';
  if (NOT_REPO_RE.test(res.stderr)) return 'notRepo';
  if (/needed a single revision|unknown revision|ambiguous argument 'HEAD'/i.test(res.stderr)) return 'noCommits';
  return 'gitFailed';
}

/**
 * Deletes a local `luna/` branch whose tip origin/<base> already contains
 * (`git merge-base --is-ancestor`): its work is on the base branch, nothing
 * is lost. Refuses a branch any worktree has checked out and one that is
 * not an ancestor - an unmerged branch is never force-deleted. Remote
 * branches are never touched.
 * @param {string} repoPath any folder of the main checkout
 * @param {unknown} branch
 * @param {unknown} base the base branch the run merged into
 * @param {{execImpl?:Function}} [deps]
 * @returns {Promise<{ok:true} | {ok:false, error:'badName'|'badBase'|'missing'|'checkedOut'|'notMerged'|'gitFailed', detail?:string}>}
 */
async function deleteMergedBranch(repoPath, branch, base, deps = {}) {
  const execImpl = deps.execImpl || execFile;
  if (typeof branch !== 'string' || !OWN_BRANCH_RE.test(branch)) return { ok: false, error: 'badName' };
  if (!isSafeBase(base)) return { ok: false, error: 'badBase' };
  const ref = `refs/heads/${branch}`;
  const exists = await runGit(repoPath, ['rev-parse', '--verify', '--quiet', ref], execImpl);
  if (!exists.ok) return { ok: false, error: 'missing' };
  const busy = await worktreeBranches(repoPath, { execImpl });
  if (!busy) return { ok: false, error: 'gitFailed', detail: 'worktree list failed' };
  if (busy.includes(branch)) return { ok: false, error: 'checkedOut' };
  // Exit 1 = not an ancestor; any other failure keeps the branch too.
  const merged = await runGit(repoPath, ['merge-base', '--is-ancestor', ref, `refs/remotes/origin/${base}`], execImpl);
  if (!merged.ok) return { ok: false, error: 'notMerged' };
  const res = await runGit(repoPath, ['branch', '-D', '--', branch], execImpl);
  return res.ok ? { ok: true } : { ok: false, error: 'gitFailed', detail: firstLine(res.stderr) };
}

const REMOTE_CRED_RE = /(https?:\/\/)[^/\s@]+@/gi;
const REMOTE_TOKEN_RE = /\b(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g;
const redactRemote = (text) => String(text || '').replace(REMOTE_CRED_RE, '$1***@').replace(REMOTE_TOKEN_RE, '***');

/**
 * Deletes a remote `luna/` branch on origin whose tip origin/<base> already
 * contains (`git merge-base --is-ancestor`). Uses `--force-with-lease` pinned
 * to the verified OID so a branch that received new commits on origin since
 * the last fetch is never deleted. Refuses non-luna names, the base branch,
 * and any branch not fully merged into origin/<base>.
 * @param {string} repoPath any folder of the main checkout
 * @param {unknown} branch
 * @param {unknown} base the base branch the run merged into
 * @param {{execImpl?:Function}} [deps]
 * @returns {Promise<{ok:true} | {ok:false, error:'badName'|'badBase'|'missing'|'notMerged'|'gitFailed', detail?:string}>}
 */
async function deleteMergedRemoteBranch(repoPath, branch, base, deps = {}) {
  const execImpl = deps.execImpl || execFile;
  if (typeof branch !== 'string' || !OWN_BRANCH_RE.test(branch)) return { ok: false, error: 'badName' };
  if (!isSafeBase(base)) return { ok: false, error: 'badBase' };
  if (branch === base) return { ok: false, error: 'badName' };
  const remoteRef = `refs/remotes/origin/${branch}`;
  const exists = await runGit(repoPath, ['rev-parse', '--verify', '--quiet', remoteRef], execImpl);
  const tipSha = exists.ok ? firstLine(exists.stdout) : '';
  if (!BASE_SHA_RE.test(tipSha)) return { ok: false, error: 'missing' };
  // Exit 1 = not an ancestor; any other failure keeps the remote branch too.
  const merged = await runGit(repoPath, ['merge-base', '--is-ancestor', remoteRef, `refs/remotes/origin/${base}`], execImpl);
  if (!merged.ok) return { ok: false, error: 'notMerged' };
  const res = await runGit(
    repoPath,
    ['push', `--force-with-lease=refs/heads/${branch}:${tipSha}`, 'origin', '--delete', `refs/heads/${branch}`],
    execImpl,
    { timeoutMs: REMOTE_TIMEOUT_MS },
  );
  return res.ok ? { ok: true } : { ok: false, error: 'gitFailed', detail: redactRemote(firstLine(res.stderr)) };
}

/**
 * Prunes stale remote-tracking refs after remote branch deletions.
 * @param {string} repoPath any folder of the main checkout
 * @param {{execImpl?:Function}} [deps]
 * @returns {Promise<{ok:true} | {ok:false, error:'gitFailed', detail?:string}>}
 */
async function pruneOrigin(repoPath, deps = {}) {
  const execImpl = deps.execImpl || execFile;
  const res = await runGit(repoPath, ['fetch', '--prune', 'origin'], execImpl, { timeoutMs: REMOTE_TIMEOUT_MS });
  return res.ok ? { ok: true } : { ok: false, error: 'gitFailed', detail: redactRemote(firstLine(res.stderr)) };
}

/**
 * Runs a FIXED command string through the shell (npm is a .cmd on Windows).
 * Never pass it anything built from user, renderer or git input.
 * @returns {Promise<{ok:boolean, output:string, timedOut:boolean}>} never rejects
 */
function runShell(command, cwd, timeoutMs, execImpl = exec) {
  return new Promise((resolve) => {
    execImpl(command, { cwd, windowsHide: true, timeout: timeoutMs, maxBuffer: SHELL_MAX_BUFFER }, (err, stdout, stderr) => {
      const output = `${String(stdout || '')}\n${String(stderr || '')}`.trim();
      resolve({ ok: !err, output, timedOut: !!(err && err.killed) });
    });
  });
}

/** The last non-empty line of a command's output, capped - what broke. */
function lastLine(text, max = 300) {
  const lines = String(text || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  return (lines[lines.length - 1] || '').slice(0, max);
}

async function revParse(cwd, ref, execImpl) {
  const res = await runGit(cwd, ['rev-parse', '--verify', ref], execImpl);
  return res.ok ? firstLine(res.stdout) || null : null;
}

/**
 * `npm ci` in the main checkout when package.json / package-lock.json
 * changed between `from` and `to`; null when they did not.
 * @returns {Promise<null|{ran:boolean, ok:boolean, skipped:string|null, detail:string|null}>}
 */
async function installIfChanged(root, from, to, deps) {
  const execImpl = deps.execImpl || execFile;
  const fsImpl = deps.fsImpl || fs;
  const diff = await runGit(root, ['diff', '--name-only', from, to, '--', ...DEP_FILES], execImpl);
  if (!diff.ok) return { ran: false, ok: false, skipped: null, detail: `git diff failed: ${gitError(diff.stderr)}` };
  if (!diff.stdout.trim()) return null;
  if (!fsImpl.existsSync(path.join(root, 'package-lock.json'))) {
    return { ran: false, ok: false, skipped: 'no package-lock.json', detail: null };
  }
  // A stray lockfile without its package.json makes npm ci fail with ENOENT.
  if (!fsImpl.existsSync(path.join(root, 'package.json'))) {
    return { ran: false, ok: false, skipped: 'no package.json', detail: null };
  }
  const skip = deps.skipInstall ? deps.skipInstall(root) : null;
  if (skip) return { ran: false, ok: false, skipped: String(skip).slice(0, 200), detail: null };
  const res = await runShell(NPM_CI_COMMAND, root, deps.installTimeoutMs || NPM_CI_TIMEOUT_MS, deps.shellImpl);
  if (res.ok) return { ran: true, ok: true, skipped: null, detail: null };
  return { ran: true, ok: false, skipped: null, detail: res.timedOut ? 'timed out' : lastLine(res.output) || 'failed' };
}

/**
 * After a merge landed on origin/<base>: brings the main checkout along.
 * Only a checkout that is ON <base> with an empty `git status --porcelain`
 * is touched, and only with `git merge --ff-only origin/<base>` - never a
 * reset, a stash or a force. A dirty tree or another branch is left alone
 * and reported. When the dependency files changed, `npm ci` runs there.
 * @param {string} repoPath any folder of the main checkout
 * @param {unknown} base
 * @param {{execImpl?:Function, shellImpl?:Function, fsImpl?:typeof fs,
 *   skipInstall?:(root:string)=>string|null, installTimeoutMs?:number}} [deps]
 *   skipInstall: a reason not to run npm ci in that folder (e.g. LunaCore
 *   itself runs from it), or null
 * @returns {Promise<{updated:boolean, reason:string|null, from:string|null, to:string|null,
 *   install:null|{ran:boolean, ok:boolean, skipped:string|null, detail:string|null}}>}
 */
async function updateLocalBase(repoPath, base, deps = {}) {
  const execImpl = deps.execImpl || execFile;
  const result = (fields) => ({ updated: false, reason: null, from: null, to: null, install: null, ...fields });
  if (!isSafeBase(base)) return result({ reason: 'bad base branch' });
  const top = await runGit(repoPath, ['rev-parse', '--show-toplevel'], execImpl);
  const root = top.ok ? firstLine(top.stdout) : '';
  if (!root) return result({ reason: 'not a git repo' });
  const head = await runGit(root, ['symbolic-ref', '--quiet', '--short', 'HEAD'], execImpl);
  const branch = head.ok ? firstLine(head.stdout) : '';
  if (branch !== base) return result({ reason: branch ? `on branch ${branch.slice(0, 100)}` : 'detached HEAD' });
  const status = await runGit(root, ['status', '--porcelain'], execImpl);
  if (!status.ok) return result({ reason: `git status failed: ${gitError(status.stderr)}` });
  if (status.stdout.trim()) return result({ reason: 'uncommitted changes' });
  const from = await revParse(root, 'HEAD', execImpl);
  const merge = await runGit(root, ['merge', '--ff-only', `origin/${base}`], execImpl);
  if (!merge.ok) return result({ reason: `fast-forward failed: ${gitError(merge.stderr)}`, from });
  const to = await revParse(root, 'HEAD', execImpl);
  const install = from && to && from !== to ? await installIfChanged(root, from, to, deps) : null;
  return result({ updated: true, from, to, install });
}

/**
 * Creates a bounded warm worktree pool pre-wired with worktrees.js helpers.
 * @param {object} [opts]
 */
function createWorktreePool(opts = {}) {
  return createRawWorktreePool({
    addWorktree,
    removeWorktree,
    unlinkDependencyLinks,
    runGit,
    copyEnvFiles,
    slugify,
    branchFor,
    gitError,
    firstLine,
    ...opts,
  });
}

module.exports = {
  ENV_FILE_RE,
  removeWorktree,
  unlinkDependencyLinks,
  headFailureReason,
  gitDetail,
  GIT_TIMEOUT_MS,
  REMOTE_TIMEOUT_MS,
  REMOVE_TIMEOUT_MS,
  ADD_TIMEOUT_MS,
  listWorktrees,
  pruneWorktrees,
  deleteMergedBranch,
  deleteMergedRemoteBranch,
  pruneOrigin,
  updateLocalBase,
  runShell,
  lastLine,
  isSafeBase,
  NPM_CI_COMMAND,
  deleteBranch,
  listOwnBranches,
  worktreeBranches,
  WORKTREE_DIR,
  BRANCH_PREFIX,
  MAX_SLUG_CHARS,
  slugify,
  worktreePathFor,
  branchFor,
  copyEnvFiles,
  addWorktree,
  dirtyCount,
  runGit,
  firstLine,
  gitError,
  gitBroke,
  gitFailure,
  createVerifySemaphore,
  sharedVerifySemaphore,
  DEFAULT_VERIFY_CONCURRENCY,
  checkMainNodeModules,
  linkNodeModules,
  createWorktreePool,
  DEFAULT_WARM_POOL_SIZE,
  MAX_WARM_POOL_SIZE,
};
