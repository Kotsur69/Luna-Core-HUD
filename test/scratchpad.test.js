// Tests for the local scratchpad (src/scratchpad.js) on cross-platform paths.

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { readScratchpad, writeScratchpad, MAX_BYTES } = require('../src/scratchpad');

test('scratchpad reads empty when missing and round-trips UTF-8 text on POSIX/Windows paths', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-scratchpad-'));
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 5 }));
  const target = path.join(dir, 'Application Support', 'LunaCore', 'config', 'scratchpad.local.md');

  assert.equal(readScratchpad(target), '');
  assert.equal(writeScratchpad('Notes for macOS port\n', target), true);
  assert.equal(readScratchpad(target), 'Notes for macOS port\n');
});

test('scratchpad rejects non-string input and content past MAX_BYTES', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-scratchpad-cap-'));
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 5 }));
  const target = path.join(dir, 'scratchpad.local.md');

  assert.equal(writeScratchpad(null, target), false);
  assert.equal(writeScratchpad(42, target), false);
  assert.equal(writeScratchpad('a'.repeat(MAX_BYTES + 1), target), false);
  assert.equal(fs.existsSync(target), false);
});
