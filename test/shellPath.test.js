// ============================================================================
// LunaCore - macOS login-shell PATH hydration tests (src/shellPath.js)
// ============================================================================

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const {
  resolveLoginShellPath,
  hydrateProcessPath,
  resetShellPathCache,
  mergePathEntries,
  parseShellPathOutput,
  macFallbackPaths,
  defaultShellArgs,
  SHELL_PATH_ARGS,
  SHELL_PATH_TIMEOUT_MS,
} = require('../src/shellPath');

const ROOT = path.join(__dirname, '..');

test('resolveLoginShellPath invokes login shell on darwin and merges Homebrew + ~/.local/bin', () => {
  const calls = [];
  const fakeExec = (file, args, opts) => {
    calls.push({ file, args, opts });
    return '/Users/mati/.nvm/bin:/opt/homebrew/bin:/usr/bin:/bin';
  };
  const res = resolveLoginShellPath({
    platform: 'darwin',
    env: { SHELL: '/bin/zsh', PATH: '/usr/bin:/bin', HOME: '/Users/mati' },
    execFileSync: fakeExec,
  });

  assert.equal(res.source, 'shell');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].file, '/bin/zsh');
  assert.deepEqual(calls[0].args, [...SHELL_PATH_ARGS]);
  assert.equal(calls[0].opts.shell, false);
  assert.equal(calls[0].opts.timeout, SHELL_PATH_TIMEOUT_MS);

  const parts = res.path.split(':');
  assert.equal(parts[0], '/Users/mati/.nvm/bin');
  assert.ok(parts.includes('/opt/homebrew/bin'));
  assert.ok(parts.includes('/usr/local/bin'));
  assert.ok(parts.includes('/Users/mati/.local/bin'));
  assert.equal(parts.filter((p) => p === '/opt/homebrew/bin').length, 1, 'deduplicates existing entries');
});

test('resolveLoginShellPath strips startup banners and ANSI escapes from interactive shell output', () => {
  const res = resolveLoginShellPath({
    platform: 'darwin',
    env: { SHELL: '/bin/zsh', PATH: '/usr/bin', HOME: '/Users/mati' },
    execFileSync: () => '\x1b[32mWelcome to zsh\x1b[0m\n/opt/homebrew/bin:/Users/mati/.local/bin:/usr/bin\n',
  });
  assert.equal(res.source, 'shell');
  assert.ok(res.path.startsWith('/opt/homebrew/bin:/Users/mati/.local/bin:/usr/bin'));
});

test('resolveLoginShellPath falls back safely when the login shell times out or fails', () => {
  const res = resolveLoginShellPath({
    platform: 'darwin',
    env: { SHELL: '/bin/zsh', PATH: '/usr/bin:/bin', HOME: '/Users/mati' },
    execFileSync: () => {
      throw new Error('ETIMEDOUT');
    },
  });
  assert.equal(res.source, 'fallback');
  assert.match(res.error, /ETIMEDOUT/);
  const parts = res.path.split(':');
  assert.ok(parts.includes('/usr/bin'));
  assert.ok(parts.includes('/opt/homebrew/bin'));
  assert.ok(parts.includes('/usr/local/bin'));
  assert.ok(parts.includes('/Users/mati/.local/bin'));
});

test('resolveLoginShellPath falls back to /bin/zsh when SHELL is missing or unsafe on darwin', () => {
  const seen = [];
  resolveLoginShellPath({
    platform: 'darwin',
    env: { SHELL: '/bin/zsh\nrm -rf /', PATH: '/usr/bin', HOME: '/Users/mati' },
    execFileSync: (shell) => {
      seen.push(shell);
      return '/opt/homebrew/bin:/usr/bin';
    },
  });
  assert.deepEqual(seen, ['/bin/zsh']);
});

test('resolveLoginShellPath is a no-op on win32 and linux (never spawns a shell)', () => {
  let called = false;
  const exec = () => {
    called = true;
    return '/bad';
  };
  const win = resolveLoginShellPath({
    platform: 'win32',
    env: { Path: 'C:\\Windows\\System32;C:\\Users\\x\\.local\\bin' },
    execFileSync: exec,
  });
  assert.equal(win.source, 'skipped');
  assert.equal(win.path, 'C:\\Windows\\System32;C:\\Users\\x\\.local\\bin');

  const linux = resolveLoginShellPath({
    platform: 'linux',
    env: { PATH: '/usr/bin:/bin' },
    execFileSync: exec,
  });
  assert.equal(linux.source, 'skipped');
  assert.equal(linux.path, '/usr/bin:/bin');
  assert.equal(called, false);
});

test('hydrateProcessPath updates target env on darwin and is a no-op on win32', () => {
  const macEnv = { SHELL: '/bin/zsh', PATH: '/usr/bin', HOME: '/Users/mati' };
  const macRes = hydrateProcessPath({
    platform: 'darwin',
    env: macEnv,
    execFileSync: () => '/opt/homebrew/bin:/usr/bin',
  });
  assert.equal(macRes.hydrated, true);
  assert.equal(macRes.source, 'shell');
  assert.ok(macEnv.PATH.includes('/opt/homebrew/bin'));
  assert.ok(macEnv.PATH.includes('/Users/mati/.local/bin'));

  const winEnv = { Path: 'C:\\Windows' };
  const winRes = hydrateProcessPath({
    platform: 'win32',
    env: winEnv,
    execFileSync: () => {
      throw new Error('must not run on win32');
    },
  });
  assert.equal(winRes.hydrated, false);
  assert.equal(winRes.source, 'skipped');
  assert.equal(winEnv.Path, 'C:\\Windows');
});

test('resetShellPathCache allows repeated default hydration checks in tests', () => {
  resetShellPathCache();
  const first = hydrateProcessPath({ platform: 'win32', env: { PATH: '/a' } });
  const second = hydrateProcessPath({ platform: 'win32', env: { PATH: '/b' } });
  assert.equal(first.path, '/a');
  assert.equal(second.path, '/b');
});

test('mergePathEntries cleans quotes, blanks, control chars, and duplicates', () => {
  const merged = mergePathEntries(['"/opt/homebrew/bin"::/usr/bin', '/usr/bin:/bad\x07dir:/usr/local/bin'], ':');
  assert.equal(merged, '/opt/homebrew/bin:/usr/bin:/usr/local/bin');
});

test('parseShellPathOutput rejects empty or non-path stdout', () => {
  assert.equal(parseShellPathOutput(''), '');
  assert.equal(parseShellPathOutput('no-slashes-here'), '');
  assert.equal(parseShellPathOutput('/opt/homebrew/bin:/usr/bin'), '/opt/homebrew/bin:/usr/bin');
});

test('macFallbackPaths includes Homebrew and ~/.local/bin', () => {
  assert.deepEqual(macFallbackPaths('/Users/mati'), [
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/Users/mati/.local/bin',
  ]);
});

test('defaultShellArgs returns login flag only on darwin', () => {
  assert.deepEqual(defaultShellArgs({ platform: 'darwin' }), ['-l']);
  assert.deepEqual(defaultShellArgs({ platform: 'win32' }), []);
  assert.deepEqual(defaultShellArgs({ platform: 'linux' }), []);
});

test('wiring: preload exposes platform and main hydrates PATH + uses platform.defaultShell', () => {
  const preload = fs.readFileSync(path.join(ROOT, 'src/preload.js'), 'utf8');
  assert.match(preload, /\bplatform:\s*process\.platform\b/);

  const main = fs.readFileSync(path.join(ROOT, 'src/main.js'), 'utf8');
  assert.ok(main.includes("require('./shellPath')"));
  assert.ok(main.includes('hydrateProcessPath()'));
  assert.ok(main.includes('platform.defaultShell()'));
  assert.ok(main.includes('pty.spawn(DEFAULT_SHELL, DEFAULT_SHELL_ARGS'));
  assert.ok(main.includes('input.shift && (input.control || input.meta) && !input.alt && input.code === \'KeyK\''));
});
