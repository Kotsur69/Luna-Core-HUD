// git commands that move data get minutes, not the 15-60 s of a status call.

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { gitTimeoutFor } = require('../src/gitTimeouts');
const { runGit } = require('../src/worktrees');

const SEVERAL_MINUTES = 3 * 60 * 1000;

test('fetch, checkout, merge, push and worktree add get several minutes', () => {
  for (const args of [['fetch', 'origin'], ['--literal-pathspecs', 'checkout', 'HEAD', '--', 'a'], ['merge', '--ff-only', 'x'], ['push', 'origin'], ['-C', 'd', 'worktree', 'add', 'p']]) {
    assert.ok(gitTimeoutFor(args, 15000) >= SEVERAL_MINUTES, args.join(' '));
  }
  for (const args of [['status'], ['merge-base', 'a', 'b'], ['worktree', 'list']]) assert.equal(gitTimeoutFor(args, 15000), 15000);
});

test("runGit uses it unless the caller names a timeout", async () => {
  const seen = [];
  const exec = (_bin, _args, opts, cb) => (seen.push(opts.timeout), cb(null, '', ''));
  await runGit('/x', ['push', 'origin', 'main'], exec);
  await runGit('/x', ['push', 'origin', 'main'], exec, { timeoutMs: 1000 });
  assert.ok(seen[0] >= SEVERAL_MINUTES);
  assert.equal(seen[1], 1000);
});
