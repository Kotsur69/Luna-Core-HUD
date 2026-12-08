// ============================================================================
// Claude Code 2.1.339 grace-allowance limit (2026-12-08, GEDP tab).
//
// The CLI no longer writes the usage-limit wall as a 429 API-error entry when
// the limit hits mid-turn. It injects a "[Usage limit reached; a short grace
// allowance remains ...]" note, lets the model wrap up, then writes ONLY a
// system/informational entry: "Usage limit reached · set to continue
// automatically at 2:50pm". The 429 entry appears only on the NEXT request, so
// the tab sat on the limit until Mati typed "proceed" and only then moved
// accounts. The notice alone must report the limit.
// ============================================================================

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { TranscriptWatcher, usageLimitFrom } = require('../src/observer');

const MORNING = new Date(2026, 11, 8, 12, 49).getTime();
const SESSION_UUID = '160c5a18-5574-42f9-b474-1a5187f52bea';

const notice = (content, at = MORNING) => JSON.stringify({
  type: 'system',
  subtype: 'informational',
  content,
  isMeta: false,
  level: 'notice',
  timestamp: new Date(at).toISOString(),
});

const graceNote = (at = MORNING) => JSON.stringify({
  type: 'user',
  message: { role: 'user', content: "[Usage limit reached; a short grace allowance remains, then this turn is cut off without warning.]" },
  timestamp: new Date(at).toISOString(),
});

const userPrompt = (at) => JSON.stringify({
  type: 'user',
  message: { role: 'user', content: 'continue v2-10' },
  timestamp: new Date(at).toISOString(),
});

test('a lone informational limit notice is a usage limit with its reset time', () => {
  const line = notice('Usage limit reached · set to continue automatically at 2:50pm');
  assert.deepEqual(usageLimitFrom(line, MORNING), { resetsAt: new Date(2026, 11, 8, 14, 50).getTime() });
});

test('the "reached again" notice is a usage limit too', () => {
  const line = notice('Usage limit reached again · set to continue automatically at 2:50pm');
  assert.deepEqual(usageLimitFrom(line, MORNING), { resetsAt: new Date(2026, 11, 8, 14, 50).getTime() });
});

test('an informational notice about something else is not a limit', () => {
  assert.equal(usageLimitFrom(notice('Context compacted'), MORNING), null);
});

test('the grace-allowance note does not cut the grace turn short', () => {
  assert.equal(usageLimitFrom(graceNote(), MORNING), null);
});

test('`since` treats an older notice as history', () => {
  const line = notice('Usage limit reached · set to continue automatically at 2:50pm', MORNING);
  assert.equal(usageLimitFrom(line, MORNING, MORNING + 1), null);
  assert.ok(usageLimitFrom(line, MORNING, MORNING));
});

function transcriptFile(lines) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'limit-notice-'));
  const file = path.join(dir, `${SESSION_UUID}.jsonl`);
  fs.writeFileSync(file, `${lines.join('\n')}\n`);
  return { dir, file };
}

function watcherFrom(startedAt) {
  const limits = [];
  const drops = [];
  const watcher = new TranscriptWatcher(() => {}, {
    onUsageLimit: (limit) => limits.push(limit),
    onApiError: (drop) => drops.push(drop),
  });
  watcher.startedAt = startedAt;
  return { watcher, limits, drops };
}

test('watcher: a live notice with no 429 entry moves the tab without waiting for "proceed"', () => {
  const started = Date.now() - 60_000;
  const { dir, file } = transcriptFile([userPrompt(started + 1000)]);
  try {
    const w = watcherFrom(started);
    w.watcher.accumulate(file);
    fs.appendFileSync(file, `${graceNote(Date.now() - 5000)}\n`);
    w.watcher.accumulate(file);
    assert.equal(w.limits.length, 0, 'the grace turn runs on');
    fs.appendFileSync(file, `${notice('Usage limit reached · set to continue automatically at 2:50pm', Date.now())}\n`);
    w.watcher.accumulate(file);
    assert.equal(w.limits.length, 1, 'the notice alone reports the wall');
    assert.ok(Number.isFinite(w.limits[0].resetsAt));
    assert.equal(w.drops.length, 0, 'a limit is never a connection drop');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('watcher: a notice on the first read counts only when written after the watcher started', () => {
  const started = Date.now() - 5000;
  const { dir, file } = transcriptFile([
    notice('Usage limit reached · set to continue automatically at 2:50pm', started - 60_000),
  ]);
  try {
    const w = watcherFrom(started);
    w.watcher.accumulate(file);
    assert.equal(w.limits.length, 0, 'a resumed conversation\'s old notice is history');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  const fresh = transcriptFile([
    userPrompt(started + 1000),
    notice('Usage limit reached · set to continue automatically at 2:50pm', started + 1500),
  ]);
  try {
    const w = watcherFrom(started);
    w.watcher.accumulate(fresh.file);
    assert.equal(w.limits.length, 1, 'a fresh transcript\'s first-turn notice is live');
  } finally {
    fs.rmSync(fresh.dir, { recursive: true, force: true });
  }
});
