// ============================================================================
// LunaCore - how long a git command that moves a lot of data may run
// ----------------------------------------------------------------------------
// A fetch, push, checkout, merge or worktree add killed by a short timeout can
// stop halfway (a half written checkout, a stale index.lock). These get
// minutes; everything else keeps its caller's ordinary limit.
// ============================================================================

'use strict';

const { subcommandIndex } = require('./gitpool');

const SLOW_GIT_TIMEOUT_MS = 5 * 60 * 1000;
const SLOW_COMMANDS = new Set(['fetch', 'pull', 'push', 'checkout', 'merge', 'stash']);

/**
 * The default timeout of one git call.
 * @param {string[]} args git's argv (global options allowed in front)
 * @param {number} fallback the limit of an ordinary command
 * @returns {number}
 */
function gitTimeoutFor(args, fallback) {
  const list = (Array.isArray(args) ? args : []).map(String);
  const at = subcommandIndex(list);
  const slow = at >= 0 && (SLOW_COMMANDS.has(list[at]) || (list[at] === 'worktree' && list[at + 1] === 'add'));
  return slow ? Math.max(SLOW_GIT_TIMEOUT_MS, fallback) : fallback;
}

module.exports = { gitTimeoutFor, SLOW_GIT_TIMEOUT_MS };
