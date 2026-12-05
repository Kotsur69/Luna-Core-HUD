// ============================================================================
// src/main.js boot order. main.js has no test seam (it boots Electron), so
// this reads its source: a Luna's Work run resumed at start must find the tab
// profiles already loaded. Run lwmx9lyg4j: resume() reached the build's
// profile check before startActiveProfile() ran, the build was refused with
// noClaudeProfile and a retry of three was spent on every restart mid-build.
// ============================================================================

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const MAIN = fs.readFileSync(path.join(__dirname, '..', 'src', 'main.js'), 'utf8');

test('main.js loads the tab profiles before a Luna\'s Work run resumes', () => {
  // The boot block itself, not the call inside startActiveProfile() earlier in the file.
  const boot = MAIN.match(/lunasworkMachine\.attach\(\);([\s\S]*?)lunaswork\.resume\(\);/);
  assert.ok(boot, 'the boot block attaches the machine guard, then resumes the run');
  assert.match(boot[1], /^\s*(\/\/[^\n]*\n\s*)*loadActiveProfile\(\);\s*$/, 'loadActiveProfile() runs right before lunaswork.resume()');
});
