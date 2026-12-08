// ============================================================================
// LunaCore - host mode: the pure parts of src/hostmain.js
// ----------------------------------------------------------------------------
// Arg parsing, the startup decision under the single-instance lock, the lock
// holder's answer to a second launch, and the row -> hostauth mapping.
// ============================================================================

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { parseHostArgs, decideBoot, decideSecondInstance, trayLabel, skillNames, commandVerifier, jobEnv, boot } = require('../src/hostmain.js');

const EXE = ['C:\\LunaCore\\LunaCore.exe'];

test('parseHostArgs: --host and --make-default, exact flags only', () => {
  assert.deepEqual(parseHostArgs([...EXE]), { host: false, makeDefault: false });
  assert.deepEqual(parseHostArgs([...EXE, '--host']), { host: true, makeDefault: false });
  assert.deepEqual(parseHostArgs([...EXE, '--host', '--make-default']), { host: true, makeDefault: true });
  assert.deepEqual(parseHostArgs(['electron', '.', '--make-default', '--host']), { host: true, makeDefault: true }, 'any order');
  assert.deepEqual(parseHostArgs([...EXE, '--make-default']), { host: false, makeDefault: false }, '--make-default alone does nothing');
  assert.deepEqual(parseHostArgs([...EXE, '--hostile', '--host=1']), { host: false, makeDefault: false });
  assert.deepEqual(parseHostArgs(null), { host: false, makeDefault: false });
  assert.deepEqual(parseHostArgs([42, '--host']), { host: true, makeDefault: false });
});

test('decideBoot: a host takes the lock or hands over; the HUD always runs', () => {
  assert.equal(decideBoot({ host: true, gotLock: true }), 'host');
  assert.equal(decideBoot({ host: true, gotLock: false }), 'quit', 'the running app switches instead');
  assert.equal(decideBoot({ host: false, gotLock: true }), 'hud');
  assert.equal(decideBoot({ host: false, gotLock: false }), 'hud', 'a second plain launch behaves as before');
});

test('decideSecondInstance: --host switches a running HUD into host mode', () => {
  assert.equal(decideSecondInstance({ mode: 'hud', argv: [...EXE, '--host'] }), 'switch');
  assert.equal(decideSecondInstance({ mode: 'hud', argv: [...EXE, '--host', '--make-default'] }), 'switch');
  assert.equal(decideSecondInstance({ mode: 'hud', argv: [...EXE] }), 'ignore');
  assert.equal(decideSecondInstance({ mode: 'host', argv: [...EXE, '--host'] }), 'ignore', 'already a host');
  assert.equal(decideSecondInstance({ mode: 'host', argv: [...EXE, '--host', '--make-default'] }), 'make-default');
  assert.equal(decideSecondInstance({ mode: 'host', argv: [...EXE] }), 'ignore');
});

test('trayLabel names the machine and the default flag', () => {
  assert.equal(trayLabel({ machine: 'DESKTOP-1', isDefault: true }), 'Luna host · DESKTOP-1 · default');
  assert.equal(trayLabel({ machine: 'mac', isDefault: false }), 'Luna host · mac');
});

test('skillNames flattens a skill scan', () => {
  assert.deepEqual(skillNames({ categories: [{ skills: [{ name: 'a' }] }, { skills: [{ name: 'b' }] }] }), ['a', 'b']);
  assert.deepEqual(skillNames(null), []);
});

test('commandVerifier: hands hostauth exactly the row\'s signed fields and grant', async () => {
  const seen = [];
  const verify = commandVerifier({ verifyCommand: (input) => (seen.push(input), { ok: true }) });
  const grant = { grant: { host: 'MAC-1' }, assertion: {} };
  const row = { id: 'r1', host: 'MAC-1', kind: 'git.fetchAll', payload: { a: 1 }, nonce: 'n'.repeat(22), expiresAt: 1234, sig: 'sig', grant };
  assert.deepEqual(await verify(row), { ok: true });
  assert.deepEqual(seen, [
    { grant, command: { host: 'MAC-1', kind: 'git.fetchAll', payload: { a: 1 }, nonce: 'n'.repeat(22), expires_at: 1234 }, sig: 'sig' },
  ]);
});

// ---- macOS (darwin) support ------------------------------------------------

test('darwin: parseHostArgs handles macOS .app bundle executable paths', () => {
  const macExe = ['/Applications/LunaCore.app/Contents/MacOS/LunaCore'];
  assert.deepEqual(parseHostArgs([...macExe, '--host']), { host: true, makeDefault: false });
  assert.deepEqual(parseHostArgs([...macExe, '--host', '--make-default']), { host: true, makeDefault: true });
  assert.deepEqual(parseHostArgs([...macExe]), { host: false, makeDefault: false });
});

test('darwin: jobEnv resolves login-shell PATH and merges Homebrew + ~/.local/bin', () => {
  const shellCalls = [];
  const baseEnv = { PATH: '/usr/bin:/bin', HOME: '/Users/dev', SHELL: '/bin/zsh' };
  const env = jobEnv({
    platform: 'darwin',
    baseEnv,
    execFileSync: (bin, args) => {
      shellCalls.push({ bin, args });
      return 'welcome\n/Users/dev/.nvm/versions/node/v22/bin:/usr/bin:/bin\n';
    },
  });
  assert.equal(shellCalls.length, 1);
  assert.equal(shellCalls[0].bin, '/bin/zsh');
  assert.deepEqual(shellCalls[0].args, ['-ilc', 'printf %s "$PATH"']);
  const parts = env.PATH.split(':');
  assert.ok(parts.includes('/Users/dev/.nvm/versions/node/v22/bin'));
  assert.ok(parts.includes('/opt/homebrew/bin'));
  assert.ok(parts.includes('/usr/local/bin'));
  assert.ok(parts.includes('/Users/dev/.local/bin'));
  assert.equal(baseEnv.PATH, '/usr/bin:/bin', 'baseEnv is not mutated');

  // If the login shell fails, macOS fallback dirs are still merged.
  const fallbackEnv = jobEnv({
    platform: 'darwin',
    baseEnv: { PATH: '/usr/bin:/bin', HOME: '/Users/dev' },
    execFileSync: () => {
      throw new Error('shell timeout');
    },
  });
  const fbParts = fallbackEnv.PATH.split(':');
  assert.ok(fbParts.includes('/opt/homebrew/bin'));
  assert.ok(fbParts.includes('/usr/local/bin'));
  assert.ok(fbParts.includes('/Users/dev/.local/bin'));
});

test('win32: jobEnv keeps Windows semicolon Path with ~/.local/bin without invoking a login shell', () => {
  const env = jobEnv({
    platform: 'win32',
    homeDir: 'C:\\Users\\dev',
    baseEnv: { Path: 'C:\\Windows\\System32' },
    execFileSync: () => assert.fail('login shell must not run on win32'),
  });
  assert.equal(env.Path, 'C:\\Users\\dev\\.local\\bin;C:\\Windows\\System32');
});

test('darwin: boot hides the dock in headless --host mode and normalizes .local hostname', async () => {
  let dockHidden = 0;
  let started = null;
  const fakeElectron = {
    app: {
      requestSingleInstanceLock: () => true,
      on: () => {},
      whenReady: () => Promise.resolve(),
      quit: () => {},
      dock: { hide: () => { dockHidden++; } },
    },
    BrowserWindow: { getAllWindows: () => [] },
  };
  const decision = boot({
    argv: ['/Applications/LunaCore.app/Contents/MacOS/LunaCore', '--host', '--make-default'],
    hud: () => ({ cloud: null }),
    electron: fakeElectron,
    hostname: 'Dev-MacBook-Pro.local',
    platform: 'darwin',
    startHost: (opts) => {
      started = opts;
      return { stop() {}, setDefault() {} };
    },
  });
  assert.equal(decision, 'host');
  await new Promise((r) => setImmediate(r));
  assert.equal(dockHidden, 1);
  assert.ok(started);
  assert.equal(started.platform, 'darwin');
  assert.equal(started.makeDefault, true);
  assert.match(started.machine, /^[A-Za-z0-9-]{1,63}$/);
  assert.ok(started.machine.startsWith('Dev-MacBook-Pro-local-h'));
});

test('win32: boot does not touch app.dock in headless --host mode', async () => {
  let dockHidden = 0;
  let started = null;
  const fakeElectron = {
    app: {
      requestSingleInstanceLock: () => true,
      on: () => {},
      whenReady: () => Promise.resolve(),
      quit: () => {},
      dock: { hide: () => { dockHidden++; } },
    },
    BrowserWindow: { getAllWindows: () => [] },
  };
  const decision = boot({
    argv: [...EXE, '--host'],
    hud: () => ({ cloud: null }),
    electron: fakeElectron,
    hostname: 'DESKTOP-PC',
    platform: 'win32',
    startHost: (opts) => {
      started = opts;
      return { stop() {}, setDefault() {} };
    },
  });
  assert.equal(decision, 'host');
  await new Promise((r) => setImmediate(r));
  assert.equal(dockHidden, 0);
  assert.equal(started.platform, 'win32');
  assert.equal(started.machine, 'DESKTOP-PC');
});

test('darwin: boot handles missing app.dock and quits cleanly if startHost throws', async () => {
  let quitCount = 0;
  const fakeElectron = {
    app: {
      requestSingleInstanceLock: () => true,
      on: () => {},
      whenReady: () => Promise.resolve(),
      quit: () => { quitCount++; },
    },
    BrowserWindow: { getAllWindows: () => [] },
  };
  const origError = console.error;
  console.error = () => {};
  try {
    const decision = boot({
      argv: ['/Applications/LunaCore.app/Contents/MacOS/LunaCore', '--host'],
      hud: () => ({ cloud: null }),
      electron: fakeElectron,
      hostname: 'MacBook.local',
      platform: 'darwin',
      startHost: () => {
        throw new Error('startup boom');
      },
    });
    assert.equal(decision, 'host');
    await new Promise((r) => setImmediate(r));
    assert.equal(quitCount, 1);
  } finally {
    console.error = origError;
  }
});
