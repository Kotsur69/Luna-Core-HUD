// ============================================================================
// LunaCore - kill a child process together with everything it started
// ----------------------------------------------------------------------------
// A timed-out step (the end-of-run integrate, a verify) must not leave its
// git / npm / node / claude children running: they hold the worktree folder
// and burn CPU. Two pieces:
//
//   killTree(pid)          - delegated to src/platform.js (Windows: taskkill
//                            /T /F; macOS/POSIX: recursive pgrep -P + process
//                            group / descendant signalling).
//   createProcessScope()   - wraps execFile / exec (or any spawn-like impl)
//                            so every child it starts is remembered until it
//                            exits; killAll() kills the live ones and closes
//                            the scope, so a pass that is still running after
//                            its abort cannot start anything new.
//
// Never throws: every function resolves a typed result.
// ============================================================================

'use strict';

const { execFile, exec } = require('child_process');
const { killTree, KILL_TIMEOUT_MS } = require('./platform');

const errText = (err) => (err instanceof Error ? err.message : String(err));

/** The callback a spawn-like call was given (always its last function argument). */
function callbackOf(args) {
  for (let i = args.length - 1; i >= 0; i -= 1) {
    if (typeof args[i] === 'function') return args[i];
  }
  return null;
}

/**
 * Remembers the children started through it, so they can all be killed.
 * @param {{kill?:(pid:number) => Promise<{ok:boolean}>, execFileImpl?:Function, execImpl?:Function}} [opts]
 */
function createProcessScope(opts = {}) {
  const kill = opts.kill || ((pid) => killTree(pid));
  const live = new Set();
  let closed = false;

  function track(child) {
    if (!child || typeof child !== 'object' || !Number.isInteger(child.pid)) return child;
    live.add(child);
    const forget = () => live.delete(child);
    if (typeof child.once === 'function') {
      child.once('exit', forget);
      child.once('error', forget);
    }
    return child;
  }

  /**
   * A spawn-like impl (execFile / exec signature, callback last) whose
   * children are tracked. Once the scope is closed it starts nothing and
   * calls back with an ABORTED error instead.
   */
  function wrap(impl) {
    return (...args) => {
      if (closed) {
        const cb = callbackOf(args);
        const err = Object.assign(new Error('process scope closed'), { code: 'ABORTED', killed: true });
        if (cb) process.nextTick(() => cb(err, '', ''));
        return null;
      }
      return track(impl(...args));
    };
  }

  /**
   * Closes the scope and kills every live child tree.
   * @returns {Promise<{killed:number, failed:number}>}
   */
  async function killAll() {
    closed = true;
    const children = [...live];
    live.clear();
    const results = await Promise.all(
      children.map((c) => Promise.resolve(kill(c.pid)).catch((err) => ({ ok: false, reason: errText(err) }))),
    );
    const killed = results.filter((r) => r && r.ok).length;
    return { killed, failed: results.length - killed };
  }

  return {
    wrap,
    track,
    execFile: wrap(opts.execFileImpl || execFile),
    exec: wrap(opts.execImpl || exec),
    killAll,
    isClosed: () => closed,
    size: () => live.size,
  };
}

module.exports = { killTree, createProcessScope, KILL_TIMEOUT_MS };
