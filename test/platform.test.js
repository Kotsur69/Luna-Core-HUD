// ============================================================================
// Tests for src/platform.js: OS abstractions for Windows (win32) and macOS
// (darwin), tested with injected platform and stubbed execFile/kill so the
// results never depend on the host OS.
// ============================================================================

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const platform = require('../src/platform');

// ---- Platform flags & validation -------------------------------------------

test('platform flags and helpers resolve injected platform without host dependency', () => {
  assert.equal(typeof platform.isWin, 'boolean');
  assert.equal(typeof platform.isMac, 'boolean');
  assert.equal(platform.resolvePlatform('win32'), 'win32');
  assert.equal(platform.resolvePlatform({ platform: 'darwin' }), 'darwin');
  assert.equal(platform.isWinPlatform({ platform: 'win32' }), true);
  assert.equal(platform.isWinPlatform({ platform: 'darwin' }), false);
  assert.equal(platform.isMacPlatform({ platform: 'darwin' }), true);
  assert.equal(platform.isMacPlatform({ platform: 'win32' }), false);
});

test('isValidPid and isValidPort reject non-integers, zero, negatives, and out-of-range values', () => {
  assert.equal(platform.isValidPid(1), true);
  assert.equal(platform.isValidPid(4242), true);
  assert.equal(platform.isValidPid(0), false);
  assert.equal(platform.isValidPid(-5), false);
  assert.equal(platform.isValidPid(1.5), false);
  assert.equal(platform.isValidPid('42'), false);
  assert.equal(platform.isValidPid(platform.MAX_PID + 1), false);

  assert.equal(platform.isValidPort(1), true);
  assert.equal(platform.isValidPort(3000), true);
  assert.equal(platform.isValidPort(65535), true);
  assert.equal(platform.isValidPort(0), false);
  assert.equal(platform.isValidPort(-1), false);
  assert.equal(platform.isValidPort(65536), false);
  assert.equal(platform.isValidPort(80.5), false);
  assert.equal(platform.isValidPort('3000'), false);
});

// ---- defaultShell ----------------------------------------------------------

test('defaultShell returns powershell.exe on win32 and $SHELL or /bin/zsh on darwin', () => {
  assert.equal(platform.defaultShell({ platform: 'win32', env: { SHELL: '/bin/zsh' } }), 'powershell.exe');
  assert.equal(platform.defaultShell({ platform: 'darwin', env: { SHELL: '/opt/homebrew/bin/bash' } }), '/opt/homebrew/bin/bash');
  assert.equal(platform.defaultShell({ platform: 'darwin', env: {} }), '/bin/zsh');
  assert.equal(platform.defaultShell({ platform: 'darwin', env: { SHELL: '   ' } }), '/bin/zsh');
  assert.equal(platform.defaultShell({ platform: 'darwin', env: { SHELL: '/bin/zsh\nwhoami' } }), '/bin/zsh');
  assert.equal(platform.defaultShell({ platform: 'linux', env: {} }), '/bin/bash');
});

// ---- killTree --------------------------------------------------------------

test('killTree on win32 runs taskkill /PID <pid> /T /F with shell: false', async () => {
  const calls = [];
  const execFileImpl = (bin, args, opts, cb) => {
    calls.push({ bin, args, shell: opts.shell, windowsHide: opts.windowsHide });
    setImmediate(() => cb(null, '', ''));
  };
  assert.deepEqual(await platform.killTree(4321, { platform: 'win32', execFileImpl }), { ok: true });
  assert.deepEqual(calls, [{ bin: 'taskkill', args: ['/PID', '4321', '/T', '/F'], shell: false, windowsHide: true }]);

  const failExec = (_bin, _args, _opts, cb) => setImmediate(() => cb(Object.assign(new Error('exit'), { code: 128 }), '', 'ERROR: Process not found\r\n'));
  assert.deepEqual(await platform.killTree(4321, { platform: 'win32', execFileImpl: failExec }), { ok: false, reason: 'ERROR: Process not found' });
});

test('killTree on darwin walks descendants via pgrep -P and signals process group / descendants', async () => {
  const tree = { 100: '101\n102\n', 101: '103\n', 102: '', 103: '' };
  const pgrepCalls = [];
  const execFileImpl = (bin, args, opts, cb) => {
    assert.equal(opts.shell, false);
    pgrepCalls.push([bin, ...args]);
    const out = tree[args[1]];
    setImmediate(() => (out ? cb(null, out, '') : cb(Object.assign(new Error('none'), { code: 1 }), '', '')));
  };

  // Non-leader process: -100 throws ESRCH, falls back to 100, then kills all descendants.
  const killed = [];
  const notLeader = (target, sig) => {
    if (target < 0) throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
    killed.push([target, sig]);
  };
  assert.deepEqual(await platform.killTree(100, { platform: 'darwin', execFileImpl, killImpl: notLeader }), { ok: true });
  assert.deepEqual(pgrepCalls, [
    ['pgrep', '-P', '100'],
    ['pgrep', '-P', '101'],
    ['pgrep', '-P', '102'],
    ['pgrep', '-P', '103'],
  ]);
  assert.deepEqual(killed, [[100, 'SIGKILL'], [101, 'SIGKILL'], [102, 'SIGKILL'], [103, 'SIGKILL']]);

  // Graceful termination: SIGTERM first, wait, then SIGKILL.
  const gracefulSignals = [];
  let slept = 0;
  assert.deepEqual(
    await platform.killTree(100, {
      platform: 'darwin',
      execFileImpl: (_b, _a, _o, cb) => setImmediate(() => cb(null, '101\n', '')),
      killImpl: (target, sig) => gracefulSignals.push([target, sig]),
      gracePeriodMs: 25,
      sleepImpl: async (ms) => { slept = ms; },
    }),
    { ok: true },
  );
  assert.equal(slept, 25);
  assert.deepEqual(gracefulSignals, [
    [-100, 'SIGTERM'],
    [101, 'SIGTERM'],
    [-100, 'SIGKILL'],
    [101, 'SIGKILL'],
  ]);
});

test('killTree validates pid and surfaces non-ESRCH kill errors', async () => {
  assert.deepEqual(await platform.killTree(0, { platform: 'darwin' }), { ok: false, reason: 'badPid' });
  assert.deepEqual(await platform.killTree(-9, { platform: 'darwin' }), { ok: false, reason: 'badPid' });
  assert.deepEqual(await platform.killTree('9', { platform: 'win32' }), { ok: false, reason: 'badPid' });

  const eperm = () => { throw Object.assign(new Error('Operation not permitted'), { code: 'EPERM' }); };
  const res = await platform.killTree(55, {
    platform: 'darwin',
    execFileImpl: (_b, _a, _o, cb) => setImmediate(() => cb(null, '', '')),
    killImpl: eperm,
  });
  assert.deepEqual(res, { ok: false, reason: 'EPERM' });
});

// ---- listChildren ----------------------------------------------------------

test('listChildren on win32 uses Get-CimInstance via absolute PowerShell path', async () => {
  const seen = [];
  const winJson = JSON.stringify([
    { ProcessId: 10, ParentProcessId: 1, Name: 'powershell.exe', CommandLine: 'powershell.exe' },
    { ProcessId: 20, ParentProcessId: 10, Name: 'node.exe', CommandLine: 'node app.js' },
    { ProcessId: 30, ParentProcessId: 20, Name: 'esbuild.exe', CommandLine: 'esbuild --service' },
    { ProcessId: 40, ParentProcessId: 1, Name: 'other.exe', CommandLine: 'other.exe' },
  ]);
  const execFileImpl = (bin, args, opts, cb) => {
    seen.push({ bin, args, shell: opts.shell });
    setImmediate(() => cb(null, winJson, ''));
  };

  const direct = await platform.listChildren(10, { platform: 'win32', env: { SystemRoot: 'C:\\Windows' }, execFileImpl });
  assert.equal(seen[0].shell, false);
  assert.ok(path.win32.isAbsolute(seen[0].bin));
  assert.match(seen[0].bin, /WindowsPowerShell\\v1\.0\\powershell\.exe$/i);
  assert.deepEqual(direct.map((r) => [r.pid, r.ppid, r.name]), [[20, 10, 'node.exe']]);

  const all = await platform.listChildren(10, { platform: 'win32', env: { SystemRoot: 'C:\\Windows' }, execFileImpl, recursive: true });
  assert.deepEqual(all.map((r) => r.pid), [20, 30]);
});

test('listChildren on darwin runs /bin/ps -A -o pid=,ppid=,comm= and parses paths with spaces', async () => {
  const seen = [];
  const psOut = [
    '   10     1 /bin/zsh',
    '   20    10 /usr/local/bin/node',
    '   30    20 /Applications/Visual Studio Code.app/Contents/MacOS/Electron',
    '   40     1 /sbin/launchd',
  ].join('\n');
  const execFileImpl = (bin, args, opts, cb) => {
    seen.push({ bin, args, shell: opts.shell });
    setImmediate(() => cb(null, psOut, ''));
  };

  const direct = await platform.listChildren(10, { platform: 'darwin', execFileImpl });
  assert.deepEqual(seen, [{ bin: '/bin/ps', args: ['-A', '-o', 'pid=,ppid=,comm='], shell: false }]);
  assert.deepEqual(direct, [{ pid: 20, ppid: 10, name: 'node', cmd: '/usr/local/bin/node' }]);

  const all = await platform.listChildren(10, { platform: 'darwin', execFileImpl, recursive: true });
  assert.deepEqual(all.map((r) => [r.pid, r.name]), [[20, 'node'], [30, 'Electron']]);
});

test('listChildren validates pid and reports OS command failures', async () => {
  await assert.rejects(platform.listChildren(0, { platform: 'darwin' }), /invalid pid/);
  await assert.rejects(platform.listChildren('10', { platform: 'win32' }), /invalid pid/);

  const failing = (_bin, _args, _opts, cb) => setImmediate(() => cb(Object.assign(new Error('ps failed'), { code: 2 }), '', 'ps: bad option\n'));
  await assert.rejects(platform.listChildren(10, { platform: 'darwin', execFileImpl: failing }), /listChildren\(10\) failed: ps: bad option/);
});

// ---- pidOnPort & scanListeningPorts ----------------------------------------

test('pidOnPort on darwin runs lsof -nP -iTCP:<port> -sTCP:LISTEN -t', async () => {
  const seen = [];
  const execFileImpl = (bin, args, opts, cb) => {
    seen.push({ bin, args, shell: opts.shell });
    setImmediate(() => cb(null, '4242\n4243\n', ''));
  };
  assert.equal(await platform.pidOnPort(3000, { platform: 'darwin', execFileImpl }), 4242);
  assert.deepEqual(seen, [{ bin: 'lsof', args: ['-nP', '-iTCP:3000', '-sTCP:LISTEN', '-t'], shell: false }]);

  // Exit code 1 with empty stderr means no listener on that port -> null.
  const emptyExec = (_b, _a, _o, cb) => setImmediate(() => cb(Object.assign(new Error('exit 1'), { code: 1 }), '', ''));
  assert.equal(await platform.pidOnPort(59999, { platform: 'darwin', execFileImpl: emptyExec }), null);

  // Real failure (ENOENT / stderr) must reject and report what failed.
  const missingExec = (_b, _a, _o, cb) => setImmediate(() => cb(Object.assign(new Error('spawn lsof ENOENT'), { code: 'ENOENT' }), '', ''));
  await assert.rejects(platform.pidOnPort(3000, { platform: 'darwin', execFileImpl: missingExec }), /pidOnPort\(3000\) failed.*ENOENT/);
});

test('pidOnPort on win32 finds the owning PID via Windows TCP scan and validates port', async () => {
  const json = JSON.stringify([
    { port: 3000, procId: 777, name: 'node', addr: '127.0.0.1' },
    { port: 8080, procId: 888, name: 'python', addr: '::1' },
  ]);
  const execFileImpl = (_bin, _args, _opts, cb) => setImmediate(() => cb(null, json, ''));
  assert.equal(await platform.pidOnPort(3000, { platform: 'win32', env: { SystemRoot: 'C:\\Windows' }, execFileImpl }), 777);
  assert.equal(await platform.pidOnPort(9999, { platform: 'win32', env: { SystemRoot: 'C:\\Windows' }, execFileImpl }), null);

  await assert.rejects(platform.pidOnPort(0, { platform: 'win32' }), /invalid port/);
  await assert.rejects(platform.pidOnPort(70000, { platform: 'darwin' }), /invalid port/);
  await assert.rejects(platform.pidOnPort('3000', { platform: 'darwin' }), /invalid port/);
});

// ---- whoLocksFile ----------------------------------------------------------

test('whoLocksFile on darwin runs lsof -- <filePath> and deduplicates holders', async () => {
  const seen = [];
  const lsofOut = [
    'COMMAND     PID USER   FD   TYPE DEVICE SIZE/OFF NODE NAME',
    'Electron  97476 mati   33r   REG    1,4     1024  123 /Users/mati/app.asar',
    'Electron  97476 mati   34r   REG    1,4     1024  123 /Users/mati/app.asar',
    'Code\\x20H 12345 mati   12r   REG    1,4     1024  123 /Users/mati/app.asar',
  ].join('\n');
  const exec = (bin, args, opts, cb) => {
    seen.push({ bin, args, shell: opts.shell });
    setImmediate(() => cb(null, lsofOut, ''));
  };

  const res = await platform.whoLocksFile('/Users/mati/app.asar', { platform: 'darwin', exec });
  assert.deepEqual(seen, [{ bin: 'lsof', args: ['--', '/Users/mati/app.asar'], shell: false }]);
  assert.deepEqual(res, {
    ok: true,
    holders: [
      { pid: 97476, app: 'Electron', exe: 'Electron' },
      { pid: 12345, app: 'Code H', exe: 'Code H' },
    ],
  });

  // Exit 1 with empty stderr -> no process holds the file.
  const noneExec = (_b, _a, _o, cb) => setImmediate(() => cb(Object.assign(new Error('exit 1'), { code: 1 }), '', ''));
  assert.deepEqual(await platform.whoLocksFile('/Users/mati/free.asar', { platform: 'darwin', exec: noneExec }), { ok: true, holders: [] });

  // Timeout / error reports failure.
  const timeoutExec = (_b, _a, _o, cb) => setImmediate(() => cb(Object.assign(new Error('killed'), { killed: true }), '', ''));
  assert.deepEqual(await platform.whoLocksFile('/Users/mati/app.asar', { platform: 'darwin', exec: timeoutExec }), {
    ok: false,
    reason: 'lock holder lookup failed: lookup timed out',
  });
});

test('whoLocksFile on win32 passes path via env and rejects invalid paths', async () => {
  const seen = [];
  const exec = (bin, args, opts, cb) => {
    seen.push({ bin, args, shell: opts.shell, envFile: opts.env.LUNA_LOCKED_FILE });
    setImmediate(() => cb(null, '42\tElectron\telectron.exe\n', ''));
  };
  const res = await platform.whoLocksFile('C:\\app\\app.asar', { platform: 'win32', exec, env: { SystemRoot: 'C:\\Windows' } });
  assert.deepEqual(res, { ok: true, holders: [{ pid: 42, app: 'Electron', exe: 'electron.exe' }] });
  assert.equal(seen[0].shell, false);
  assert.ok(path.win32.isAbsolute(seen[0].bin));
  assert.equal(seen[0].envFile, 'C:\\app\\app.asar');
  assert.ok(!seen[0].args.some((a) => a.includes('app.asar')));

  assert.deepEqual(await platform.whoLocksFile('', { platform: 'darwin' }), { ok: false, reason: 'no file' });
  assert.deepEqual(await platform.whoLocksFile('/tmp/a\0b', { platform: 'darwin' }), { ok: false, reason: 'no file' });
});

// ---- appDataDir ------------------------------------------------------------

test('appDataDir maps APPDATA/LOCALAPPDATA on win32 and ~/Library/Application Support on darwin', () => {
  assert.equal(
    platform.appDataDir({ platform: 'win32', env: { APPDATA: 'C:\\Users\\mati\\AppData\\Roaming', LOCALAPPDATA: 'C:\\Users\\mati\\AppData\\Local' } }),
    'C:\\Users\\mati\\AppData\\Roaming',
  );
  assert.equal(
    platform.appDataDir({ platform: 'win32', local: true, env: { APPDATA: 'C:\\Users\\mati\\AppData\\Roaming', LOCALAPPDATA: 'C:\\Users\\mati\\AppData\\Local' } }),
    'C:\\Users\\mati\\AppData\\Local',
  );
  assert.equal(
    platform.appDataDir({ platform: 'win32', env: { USERPROFILE: 'C:\\Users\\mati' }, appName: 'LunaCore' }),
    'C:\\Users\\mati\\AppData\\Roaming\\LunaCore',
  );
  assert.equal(
    platform.appDataDir({ platform: 'darwin', env: { HOME: '/Users/mati' } }),
    '/Users/mati/Library/Application Support',
  );
  assert.equal(
    platform.appDataDir({ platform: 'darwin', homeDir: '/Users/mati', appName: 'LunaCore' }),
    '/Users/mati/Library/Application Support/LunaCore',
  );
  assert.equal(
    platform.appDataDir({ platform: 'linux', env: { HOME: '/home/mati' }, appName: 'LunaCore' }),
    '/home/mati/.config/LunaCore',
  );

  assert.throws(() => platform.appDataDir({ platform: 'darwin', env: {} }), /cannot resolve/);
  assert.throws(() => platform.appDataDir({ platform: 'darwin', env: { HOME: '/Users/mati' }, appName: '../evil' }), /invalid appName/);
});

// ---- Security static check -------------------------------------------------

test('src/platform.js only uses execFile with shell: false and never shell interpolation', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'platform.js'), 'utf8');
  assert.match(src, /const \{ execFile \} = require\('child_process'\);/);
  assert.doesNotMatch(src, /execSync|spawnSync|(?<!\.)\bexec\(|\bspawn\(|shell:\s*true/);
});
