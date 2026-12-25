// ============================================================================
// LunaCore - host mode: the pure parts of src/hostmain.js
// ----------------------------------------------------------------------------
// Arg parsing, the startup decision under the single-instance lock, the lock
// holder's answer to a second launch, and the row -> hostauth mapping.
// ============================================================================

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { parseHostArgs, decideBoot, decideSecondInstance, hudOpener, trayLabel, skillNames, commandVerifier, jobEnv, boot } = require('../src/hostmain.js');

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

test('decideBoot: only the lock holder runs; a second HUD would drive the same runs and files', () => {
  assert.equal(decideBoot({ host: true, gotLock: true }), 'host');
  assert.equal(decideBoot({ host: true, gotLock: false }), 'quit', 'the running app switches instead');
  assert.equal(decideBoot({ host: false, gotLock: true }), 'hud');
  assert.equal(decideBoot({ host: false, gotLock: false }), 'quit', 'the running HUD comes to the front instead');
  assert.equal(decideBoot({ host: false, gotLock: false, beside: true }), 'hud', 'a probe, or a HUD beside a headless host');
  assert.equal(decideBoot({ host: true, gotLock: false, beside: true }), 'quit');
});

test('decideSecondInstance: --host switches a running HUD into host mode', () => {
  assert.equal(decideSecondInstance({ mode: 'hud', argv: [...EXE, '--host'] }), 'switch');
  assert.equal(decideSecondInstance({ mode: 'hud', argv: [...EXE, '--host', '--make-default'] }), 'switch');
  assert.equal(decideSecondInstance({ mode: 'hud', argv: [...EXE] }), 'show', 'a plain launch brings the HUD to the front');
  assert.equal(decideSecondInstance({ mode: 'host', argv: [...EXE, '--host'] }), 'ignore', 'already a host');
  assert.equal(decideSecondInstance({ mode: 'host', argv: [...EXE, '--host', '--make-default'] }), 'make-default');
  assert.equal(decideSecondInstance({ mode: 'host', argv: [...EXE] }), 'show', 'a HUD in host mode has windows');
  assert.equal(decideSecondInstance({ mode: 'host', headless: true, argv: [...EXE] }), 'open-hud');
  for (const flag of ['--lunaswork-watchdog', '--luna-probe', '--beside-host']) {
    for (const headless of [true, false]) assert.equal(decideSecondInstance({ mode: 'hud', headless, argv: [...EXE, flag] }), 'ignore', flag);
  }
});

/** boot() as a HUD with the lock; returns what a second launch does to it. */
function runningHud({ argv = EXE, windows = [] } = {}) {
  const on = {};
  const calls = [];
  const app = {
    requestSingleInstanceLock: () => true,
    on: (name, fn) => (on[name] = fn),
    whenReady: () => new Promise(() => {}),
    quit: () => calls.push('quit'),
    relaunch: () => calls.push('relaunch'),
  };
  const spawnHud = (exe, args) => {
    calls.push(['spawn', args]);
    return { exitCode: null, signalCode: null, on: () => {}, unref: () => {} };
  };
  const decision = boot({ argv, hud: () => ({}), electron: { app, BrowserWindow: { getAllWindows: () => windows } }, hostname: 'PC-1', platform: 'win32', startHost: () => ({}), spawnHud });
  return { decision, on, calls, second: (args = []) => on['second-instance']({}, [...EXE, ...args]) };
}

test('a second plain launch restores and shows the running HUD', () => {
  const seen = [];
  const win = { isDestroyed: () => false, isMinimized: () => true, restore: () => seen.push('restore'), show: () => seen.push('show'), focus: () => seen.push('focus') };
  const hud = runningHud({ windows: [{ isDestroyed: () => true }, win] });
  assert.equal(hud.decision, 'hud');
  hud.second();
  assert.deepEqual(seen, ['restore', 'show', 'focus']);
  hud.second(['--lunaswork-watchdog']);
  hud.second(['--luna-probe']);
  assert.equal(seen.length, 3, 'the watchdog and a probe never steal the focus');
  assert.deepEqual(hud.calls, []);
});

test('a launch while LunaCore is closing starts it again, once; one while it is still opening does not', () => {
  const hud = runningHud();
  hud.second();
  assert.deepEqual(hud.calls, [], 'no window yet: it is on its way');
  hud.on['before-quit']();
  hud.second();
  hud.second();
  assert.deepEqual(hud.calls, ['relaunch']);
});

test('a headless host opens one HUD beside itself', () => {
  const host = runningHud({ argv: [...EXE, '--host'] });
  assert.equal(host.decision, 'host');
  host.second();
  host.second();
  assert.equal(host.calls.length, 1, 'the HUD it opened is still running');
  assert.equal(host.calls[0][0], 'spawn');
  assert.equal(host.calls[0][1].at(-1), '--beside-host');
});

test('hudOpener: a dev run passes the app folder, and a closed HUD can be opened again', () => {
  const spawned = [];
  const child = { exitCode: null, signalCode: null, on: () => {}, unref: () => {} };
  const open = hudOpener({ spawnImpl: (exe, args) => (spawned.push([exe, ...args]), child), execPath: 'electron', argv: ['electron', '.', '--host'], dev: true });
  assert.equal(open(), true);
  assert.equal(open(), false);
  child.exitCode = 0;
  assert.equal(open(), true);
  assert.deepEqual(spawned, [['electron', '.', '--beside-host'], ['electron', '.', '--beside-host']]);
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
