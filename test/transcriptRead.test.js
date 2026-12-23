// Tests for the chunked transcript read (src/transcriptRead.js) and for the
// watcher's first read of a long conversation (src/observer.js accumulate).
//
// Why this file matters: a transcript over V8's longest string (about 512 MB)
// used to be read in one piece. That threw, the error was swallowed, and the
// tab never saw another usage limit or finished turn.

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { completeLines, READ_CHUNK_BYTES } = require('../src/transcriptRead');
const { TranscriptWatcher } = require('../src/observer');

function tempFile(t, content) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-transcript-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'a.jsonl');
  fs.writeFileSync(file, content);
  return file;
}

/** Every chunk of `file` from `from` on, read `chunkBytes` at a time. */
function read(file, from, chunkBytes) {
  const fd = fs.openSync(file, 'r');
  try {
    return [...completeLines(fd, from, fs.fstatSync(fd).size, { chunkBytes })];
  } finally {
    fs.closeSync(fd);
  }
}

const iso = (at) => new Date(at).toISOString();
const reply = (output, at) => JSON.stringify({
  type: 'assistant', timestamp: iso(at),
  message: { role: 'assistant', model: 'claude-opus-5-6', stop_reason: 'end_turn', content: [], usage: { input_tokens: 1, output_tokens: output } },
});
const limitNotice = (at) => JSON.stringify({
  type: 'system', subtype: 'informational', timestamp: iso(at), content: 'Usage limit reached · set to continue automatically at 2:50am',
});

test('completeLines: chunks hold whole lines only and join back to the file', (t) => {
  const lines = ['one', 'zażółć gęślą', '', 'x'.repeat(50), 'last'];
  const file = tempFile(t, `${lines.join('\n')}\n`);
  for (const size of [8, 17, 64, 4096]) {
    const chunks = read(file, 0, size);
    assert.equal(chunks.map((c) => c.text).join('\n'), lines.join('\n'), `chunk size ${size}`);
    assert.equal(chunks.at(-1).end, fs.statSync(file).size);
  }
});

test('completeLines: a line still being written is left for the next read', (t) => {
  const file = tempFile(t, 'done\nhalf');
  const first = read(file, 0, 4096);
  assert.deepEqual(first, [{ text: 'done', end: 5 }]);
  fs.appendFileSync(file, ' line\n');
  assert.deepEqual(read(file, 5, 4096), [{ text: 'half line', end: 15 }]);
  assert.deepEqual(read(file, 15, 4096), []);
});

test('completeLines: one read stays far below the longest string V8 can hold', () => {
  assert.ok(READ_CHUNK_BYTES * 4 < require('buffer').constants.MAX_STRING_LENGTH);
});

/** A watcher that records its signals and reads in small chunks. */
function watcherFor(startedAt, chunkBytes) {
  const seen = { limits: [], ends: 0, tools: 0 };
  const watcher = new TranscriptWatcher(() => {}, {
    readChunkBytes: chunkBytes,
    onUsageLimit: (l) => seen.limits.push(l),
    onTurnEnd: () => { seen.ends += 1; },
    onTools: () => { seen.tools += 1; },
  });
  watcher.startedAt = startedAt;
  return { watcher, seen };
}

test('observer: a history longer than one chunk is summed whole and replays nothing', (t) => {
  const started = Date.now();
  const old = Array.from({ length: 40 }, (_, i) => reply(10, started - 60_000 + i));
  const file = tempFile(t, `${[...old, limitNotice(started - 30_000)].join('\n')}\n`);
  const { watcher, seen } = watcherFor(started, 512);

  watcher.accumulate(file);

  assert.equal(watcher.totals.output, 400);
  assert.equal(watcher.costOffset, fs.statSync(file).size);
  assert.deepEqual(seen, { limits: [], ends: 0, tools: 0 }, 'old turns and the old limit are history');

  // The resumed conversation goes on and hits the wall again: live.
  fs.appendFileSync(file, `${reply(5, started + 1000)}\n`);
  watcher.accumulate(file);
  fs.appendFileSync(file, `${limitNotice(started + 2000)}\n`);
  watcher.accumulate(file);
  assert.equal(watcher.totals.output, 405);
  assert.equal(seen.ends, 1);
  assert.equal(seen.limits.length, 1);
});

test('observer: a limit written after the start is reported from any chunk of the first read', (t) => {
  const started = Date.now() - 5000;
  const old = Array.from({ length: 20 }, (_, i) => reply(1, started - 60_000 + i));
  const after = Array.from({ length: 20 }, (_, i) => reply(1, started + 2000 + i));
  const file = tempFile(t, `${[...old, limitNotice(started + 1000), ...after].join('\n')}\n`);
  const { watcher, seen } = watcherFor(started, 512);
  watcher.accumulate(file);
  assert.equal(seen.limits.length, 1);
  watcher.accumulate(file);
  assert.equal(seen.limits.length, 1, 'once');
});

test('observer: a read that fails is logged once, not swallowed; a missing file is not an error', (t) => {
  const file = tempFile(t, `${reply(1, Date.now())}\n`);
  const lines = [];
  t.mock.method(console, 'warn', (line) => lines.push(line));
  const { watcher } = watcherFor(Date.now(), 512);
  const broken = t.mock.method(fs, 'readSync', () => { throw new Error('Cannot create a string longer than 0x1fffffe8 characters'); });
  watcher.accumulate(file);
  watcher.accumulate(file);
  broken.mock.restore();
  assert.equal(lines.length, 1);
  assert.match(lines[0], /a\.jsonl.*Cannot create a string/);

  watcher.accumulate(file);
  assert.equal(watcher.totals.output, 1, 'the next good read catches up');
  watcher.accumulate(path.join(path.dirname(file), 'gone.jsonl'));
  assert.equal(lines.length, 1);
});
