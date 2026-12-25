// The Claude usage meter reads the CLAUDE login, whichever profile comes first
// in the config, and one press of the refresh button costs one read. No
// network: the adapters' HTTPS calls are never reached here.

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { UsageWatcher, meterProfile } = require('../src/usage');

const profile = (id, extra = {}) => ({ id, label: id, command: 'claude', args: [], env: {}, templateId: null, ...extra });
const GLM = profile('glm-main', { templateId: 'glm', env: { ANTHROPIC_BASE_URL: 'https://api.z.ai/api/anthropic' } });
const KIMI = profile('kimi', { templateId: 'kimi' });
const SHELL = profile('bare-shell', { command: '' });
const CLAUDE = profile('claude-cloud');

/** A stopped watcher with stubbed reads; `seen` collects the profile of each primary read. */
function stubWatcher(profiles, { reads = [] } = {}) {
  const emitted = [];
  const seen = [];
  const watcher = new UsageWatcher((u) => emitted.push(u));
  watcher.getAllProfiles = () => profiles;
  watcher.readOthers = async () => [];
  watcher.log = () => {};
  watcher.fetchPrimary = async (p) => {
    seen.push(p);
    const next = reads.length ? reads.shift() : { providerId: 'claude', status: 'ok', limits: [], updatedAt: seen.length };
    if (next instanceof Error) throw next;
    return next;
  };
  return { watcher, emitted, seen };
}

// ---- 44: which profile the meter reads ------------------------------------------

test('the meter reads the Claude profile, not the first one in the list', async () => {
  const { watcher, seen } = stubWatcher([GLM, KIMI, CLAUDE]);
  await watcher.tick();
  assert.equal(seen[0], CLAUDE);
});

test('meterProfile skips providers, bare shells and broken entries', () => {
  assert.equal(meterProfile([null, SHELL, GLM, KIMI, CLAUDE]), CLAUDE);
  assert.equal(meterProfile([CLAUDE, GLM]), CLAUDE);
});

test('with no Claude profile the meter reads no other provider: null is the Claude login itself', async () => {
  assert.equal(meterProfile([GLM, KIMI, SHELL]), null);
  assert.equal(meterProfile([]), null);
  assert.equal(meterProfile(undefined), null);
  const { watcher, seen } = stubWatcher([GLM]);
  await watcher.tick();
  assert.equal(seen[0], null);
});

// ---- 50: one refresh = one read --------------------------------------------------

test('refresh() resolves with the reading it emitted, after exactly one read', async () => {
  const { watcher, emitted, seen } = stubWatcher([CLAUDE]);
  const usage = await watcher.refresh();
  assert.equal(seen.length, 1);
  assert.equal(emitted.length, 1);
  assert.equal(usage, emitted[0], 'the caller gets the same reading, so it needs no read of its own');
});

test('a refresh during a read resolves with the queued read, not with the older one', async () => {
  const { watcher, seen } = stubWatcher([CLAUDE]);
  const first = watcher.tick();
  const refreshed = watcher.refresh();
  assert.equal((await refreshed).updatedAt, 2);
  await first;
  assert.equal(seen.length, 2);
});

test('a failed read resolves with null: the caller keeps what it shows', async () => {
  const { watcher, emitted } = stubWatcher([CLAUDE], { reads: [new Error('offline')] });
  assert.equal(await watcher.refresh(), null);
  assert.equal(emitted.length, 0);
});

test('main.js answers usage:refresh from the watcher and reads itself only without one', async () => {
  // main.js boots Electron, so the handler is cut out of its source and run with fakes.
  const fs = require('node:fs');
  const path = require('node:path');
  const main = fs.readFileSync(path.join(__dirname, '..', 'src', 'main.js'), 'utf8');
  const body = main.match(/ipcMain\.handle\('usage:refresh', (async \(\) => \{[\s\S]*?\n  \})\);/);
  assert.ok(body, 'the usage:refresh handler is there');
  const run = (watcher, calls) =>
    new Function('ENABLE_USAGE_METER', 'usageWatcher', 'fetchUsage', `return (${body[1]})();`)(
      true,
      watcher,
      async () => { calls.push('own'); return 'own'; },
    );
  const calls = [];
  assert.equal(await run({ refresh: async () => { calls.push('watcher'); return 'reading'; } }, calls), 'reading');
  assert.deepEqual(calls, ['watcher']);
  calls.length = 0;
  assert.equal(await run(null, calls), 'own');
  assert.deepEqual(calls, ['own']);
});
