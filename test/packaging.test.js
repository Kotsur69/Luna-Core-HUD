// Packaging guard: per-PC files (*.local.json, *.local.md) and God Mode run
// data (config/runs/) must never ship in the public installer. An earlier
// build.files rule excluded only config/*.local.json at the top level, so
// config/orchestra/*.local.json was packed. These tests read package.json
// build.files and evaluate it against sample paths, so narrowing a glob again
// fails here instead of leaking into a release.

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const PACKAGE_JSON = path.join(__dirname, '..', 'package.json');

const REQUIRED_EXCLUSIONS = [
  '!config/**/*.local.json',
  '!config/**/*.local.md',
  '!config/runs/**',
];

function readBuildFiles() {
  const pkg = JSON.parse(fs.readFileSync(PACKAGE_JSON, 'utf8'));
  const files = pkg && pkg.build && pkg.build.files;
  assert.ok(Array.isArray(files), 'package.json build.files must be an array');
  return files;
}

// electron-builder evaluates file patterns in order and the last pattern that
// matches a path decides: a plain pattern includes it, a "!" pattern excludes it.
function isPacked(relPath, patterns) {
  let packed = false;
  for (const pattern of patterns) {
    const negated = pattern.startsWith('!');
    const glob = negated ? pattern.slice(1) : pattern;
    if (path.posix.matchesGlob(relPath, glob)) packed = !negated;
  }
  return packed;
}

test('build.files keeps the recursive exclusions for local files and run data', () => {
  const files = readBuildFiles();
  for (const exclusion of REQUIRED_EXCLUSIONS) {
    assert.ok(files.includes(exclusion), `build.files is missing ${exclusion}`);
  }
});

test('nested and top-level *.local.json / *.local.md files are not packed', () => {
  const files = readBuildFiles();
  const leaked = [
    'config/claude-accounts.local.json',
    'config/orchestra/foo.local.json',
    'config/orchestra/deep/nested/bar.local.json',
    'config/notes.local.md',
    'config/orchestra/handoff.local.md',
    'config/runs/2026-11-20/state.json',
    'config/runs/run-1/log.md',
  ].filter((p) => isPacked(p, files));
  assert.deepEqual(leaked, [], `these private paths would be packed: ${leaked.join(', ')}`);
});

test('shared config files are still packed', () => {
  const files = readBuildFiles();
  for (const p of ['config/prompts.json', 'config/orchestra/workers.json']) {
    assert.equal(isPacked(p, files), true, `${p} should be packed`);
  }
});

test('the evaluator catches the old top-level-only glob', () => {
  const narrowed = ['config/**/*.json', '!config/*.local.json'];
  assert.equal(isPacked('config/claude-accounts.local.json', narrowed), false);
  assert.equal(isPacked('config/orchestra/foo.local.json', narrowed), true);
});

test('macOS build target produces dmg and zip with icon.icns and unsigned identity', () => {
  const pkg = JSON.parse(fs.readFileSync(PACKAGE_JSON, 'utf8'));
  assert.equal(pkg.scripts['dist:mac'], 'electron-builder --mac');
  assert.equal(pkg.scripts['pack:mac'], 'electron-builder --mac --dir');

  const mac = pkg.build && pkg.build.mac;
  assert.ok(mac && typeof mac === 'object', 'package.json build.mac must be configured');
  assert.equal(mac.icon, 'assets/icon.icns');
  assert.ok(fs.existsSync(path.join(__dirname, '..', mac.icon)), 'assets/icon.icns must exist');
  assert.equal(mac.category, 'public.app-category.developer-tools');
  assert.equal(mac.identity, null);

  const targets = Array.isArray(mac.target) ? mac.target : [];
  const targetNames = targets.map((entry) => (typeof entry === 'string' ? entry : entry && entry.target));
  assert.ok(targetNames.includes('dmg'), 'build.mac.target must include dmg');
  assert.ok(targetNames.includes('zip'), 'build.mac.target must include zip');
});

test('asarUnpack covers @lydell/node-pty and its platform-specific prebuild packages', () => {
  const pkg = JSON.parse(fs.readFileSync(PACKAGE_JSON, 'utf8'));
  const unpack = pkg && pkg.build && pkg.build.asarUnpack;
  assert.ok(Array.isArray(unpack), 'package.json build.asarUnpack must be an array');
  assert.ok(unpack.some((p) => path.posix.matchesGlob('node_modules/@lydell/node-pty/index.js', p)), 'must unpack @lydell/node-pty');
  assert.ok(
    unpack.some((p) => path.posix.matchesGlob('node_modules/@lydell/node-pty-darwin-x64/prebuilds/darwin-x64/pty.node', p)),
    'must unpack darwin-x64 pty.node',
  );
  assert.ok(
    unpack.some((p) => path.posix.matchesGlob('node_modules/@lydell/node-pty-darwin-arm64/prebuilds/darwin-arm64/spawn-helper', p)),
    'must unpack darwin-arm64 spawn-helper',
  );
});
