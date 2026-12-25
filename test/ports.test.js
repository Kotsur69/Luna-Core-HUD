// Tests for the port tracker's parsers. We test ONLY text parsing -
// scanPorts() spawns a system shell, so it is not suitable for a unit test.

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  scanPorts,
  pidOnPort,
  killProcess,
  PortWatcher,
  parseWindows,
  parsePosix,
  dedupeByPort,
  isSystemPort,
} = require('../src/ports');

// ---- parseWindows (PowerShell output as JSON) ---------------------------

test('parseWindows handles a single object (ConvertTo-Json does not wrap in an array)', () => {
  const out = parseWindows('{"port":3000,"procId":42,"name":"node","addr":"127.0.0.1"}');
  assert.deepEqual(out, [{ port: 3000, procId: 42, name: 'node' }]);
});

test('parseWindows reads an array and sorts by port number', () => {
  const json = JSON.stringify([
    { port: 8080, procId: 2, name: 'python', addr: '127.0.0.1' },
    { port: 3000, procId: 1, name: 'node', addr: '127.0.0.1' },
  ]);
  assert.deepEqual(parseWindows(json).map((r) => r.port), [3000, 8080]);
});

test('parseWindows rejects addresses outside localhost', () => {
  const json = JSON.stringify([
    { port: 3000, procId: 1, name: 'node', addr: '127.0.0.1' },
    { port: 445, procId: 4, name: 'System', addr: '192.168.1.10' },
  ]);
  assert.deepEqual(parseWindows(json).map((r) => r.port), [3000]);
});

test('parseWindows accepts every form of localhost (IPv4, IPv6, wildcard)', () => {
  const json = JSON.stringify([
    { port: 1, procId: 1, name: 'a', addr: '127.0.0.1' },
    { port: 2, procId: 2, name: 'b', addr: '::1' },
    { port: 3, procId: 3, name: 'c', addr: '0.0.0.0' },
    { port: 4, procId: 4, name: 'd', addr: '::' },
  ]);
  assert.equal(parseWindows(json).length, 4);
});

test('parseWindows deduplicates the same port across multiple interfaces', () => {
  const json = JSON.stringify([
    { port: 3000, procId: 1, name: 'node', addr: '0.0.0.0' },
    { port: 3000, procId: 1, name: 'node', addr: '::' },
  ]);
  assert.equal(parseWindows(json).length, 1);
});

test('parseWindows substitutes "?" for a missing process name', () => {
  const out = parseWindows('{"port":3000,"procId":42,"addr":"127.0.0.1"}');
  assert.equal(out[0].name, '?');
});

test('parseWindows returns an empty list for empty/corrupt input', () => {
  // The ports tile should show "none", not crash the renderer.
  assert.deepEqual(parseWindows(''), []);
  assert.deepEqual(parseWindows('   \n  '), []);
  assert.deepEqual(parseWindows('this is not JSON'), []);
  assert.deepEqual(parseWindows('{"torn":'), []);
});

// ---- parsePosix (lsof output) ----------------------------------------------

const LSOF = [
  'COMMAND   PID   USER   FD   TYPE DEVICE SIZE/OFF NODE NAME',
  'node     1234 mmazur   23u  IPv4 0x1111      0t0  TCP 127.0.0.1:3000 (LISTEN)',
  'python     99 mmazur    5u  IPv6 0x2222      0t0  TCP *:8080 (LISTEN)',
].join('\n');

test('parsePosix parses lsof rows and skips the header', () => {
  assert.deepEqual(parsePosix(LSOF), [
    { port: 3000, procId: 1234, name: 'node' },
    { port: 8080, procId: 99, name: 'python' },
  ]);
});

test('parsePosix skips rows with no port at the end of the address', () => {
  const text = 'node 1 u 1u IPv4 0x1 0t0 TCP 127.0.0.1 (LISTEN)';
  assert.deepEqual(parsePosix(text), []);
});

test('parsePosix skips rows that are too short (truncated output)', () => {
  assert.deepEqual(parsePosix('node 1234 mmazur'), []);
});

test('parsePosix returns an empty list for empty input', () => {
  assert.deepEqual(parsePosix(''), []);
});

// ---- dedupeByPort -----------------------------------------------------------

test('dedupeByPort keeps the first occurrence of a port', () => {
  const out = dedupeByPort([
    { port: 3000, procId: 1, name: 'first' },
    { port: 3000, procId: 2, name: 'second' },
  ]);
  assert.equal(out.length, 1);
  assert.equal(out[0].name, 'first');
});

test('dedupeByPort rejects non-positive ports', () => {
  assert.deepEqual(dedupeByPort([{ port: 0, procId: 1, name: 'x' }]), []);
  assert.deepEqual(dedupeByPort([{ port: -1, procId: 1, name: 'x' }]), []);
});

test('dedupeByPort sorts ascending', () => {
  const out = dedupeByPort([
    { port: 9000, procId: 1, name: 'c' },
    { port: 80, procId: 2, name: 'a' },
    { port: 3000, procId: 3, name: 'b' },
  ]);
  assert.deepEqual(out.map((r) => r.port), [80, 3000, 9000]);
});

// ---- isSystemPort (B5 noise filter) -----------------------------------------
// New tests are in English: the project switched to English comments in 8ddeba0
// and this file is on the list still to be translated.

test('isSystemPort flags known OS process names', () => {
  assert.equal(isSystemPort({ port: 5040, name: 'svchost' }), true);
  assert.equal(isSystemPort({ port: 7680, name: 'System' }), true); // case-insensitive
  assert.equal(isSystemPort({ port: 5000, name: 'ControlCenter' }), false); // dev port wins
});

test('isSystemPort flags the privileged and ephemeral ranges', () => {
  assert.equal(isSystemPort({ port: 135, name: 'unknown' }), true); // < 1024
  assert.equal(isSystemPort({ port: 49664, name: 'unknown' }), true); // >= 49152
  assert.equal(isSystemPort({ port: 4321, name: 'unknown' }), false); // ordinary range
});

test('isSystemPort never hides a well-known dev port', () => {
  // The whole point of the panel: a local server must stay visible even when a
  // range rule would otherwise sweep it away (80/443 are below 1024).
  for (const port of [80, 443, 3000, 5173, 8080, 11434]) {
    assert.equal(isSystemPort({ port, name: 'nginx' }), false, `port ${port}`);
  }
});

test('isSystemPort keeps ordinary dev processes visible', () => {
  assert.equal(isSystemPort({ port: 3000, name: 'node' }), false);
  assert.equal(isSystemPort({ port: 8501, name: 'python' }), false);
});

test('isSystemPort survives junk input', () => {
  assert.equal(isSystemPort(null), false);
  assert.equal(isSystemPort({ port: 3000 }), false); // no name
});

// ---- scanPorts, pidOnPort, killProcess, PortWatcher (win32 & darwin) -------

test('scanPorts runs PowerShell on win32 and tags system ports', async () => {
  const calls = [];
  const winJson = JSON.stringify([
    { port: 3000, procId: 42, name: 'node', addr: '127.0.0.1' },
    { port: 5040, procId: 9, name: 'svchost', addr: '127.0.0.1' },
  ]);
  const execFileImpl = (bin, args, opts, cb) => {
    calls.push({ bin, args, shell: opts.shell });
    setImmediate(() => cb(null, winJson, ''));
  };
  const rows = await scanPorts({ platform: 'win32', env: { SystemRoot: 'C:\\Windows' }, execFileImpl });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].shell, false);
  assert.match(calls[0].bin, /powershell\.exe$/i);
  assert.deepEqual(rows, [
    { port: 3000, procId: 42, name: 'node', system: false },
    { port: 5040, procId: 9, name: 'svchost', system: true },
  ]);
});

test('scanPorts runs lsof on darwin, handles empty exit 1, and rejects real OS failures', async () => {
  const calls = [];
  const execFileImpl = (bin, args, opts, cb) => {
    calls.push({ bin, args, shell: opts.shell });
    setImmediate(() => cb(null, LSOF, ''));
  };
  const rows = await scanPorts({ platform: 'darwin', execFileImpl });
  assert.deepEqual(calls, [{ bin: 'lsof', args: ['-nP', '-iTCP', '-sTCP:LISTEN'], shell: false }]);
  assert.deepEqual(rows, [
    { port: 3000, procId: 1234, name: 'node', system: false },
    { port: 8080, procId: 99, name: 'python', system: false },
  ]);

  const noSockets = (_b, _a, _o, cb) => setImmediate(() => cb(Object.assign(new Error('exit 1'), { code: 1 }), '', ''));
  assert.deepEqual(await scanPorts({ platform: 'darwin', execFileImpl: noSockets }), []);

  const broken = (_b, _a, _o, cb) => setImmediate(() => cb(Object.assign(new Error('spawn lsof ENOENT'), { code: 'ENOENT' }), '', ''));
  await assert.rejects(scanPorts({ platform: 'darwin', execFileImpl: broken }), /scanListeningPorts failed.*ENOENT/);
});

test('pidOnPort delegates to platform.js for darwin and win32', async () => {
  const execFileImpl = (bin, args, _opts, cb) => {
    assert.equal(bin, 'lsof');
    assert.deepEqual(args, ['-nP', '-iTCP:5173', '-sTCP:LISTEN', '-t']);
    setImmediate(() => cb(null, '8181\n', ''));
  };
  assert.equal(await pidOnPort(5173, { platform: 'darwin', execFileImpl }), 8181);
});

test('killProcess validates pid and delegates to platform killTree on win32 and darwin', async () => {
  assert.equal(await killProcess(0, { platform: 'darwin' }), false);
  assert.equal(await killProcess('123', { platform: 'win32' }), false);

  const winCalls = [];
  const winExec = (bin, args, _opts, cb) => {
    winCalls.push([bin, args]);
    setImmediate(() => cb(null, '', ''));
  };
  assert.equal(await killProcess(456, { platform: 'win32', execFileImpl: winExec }), true);
  assert.deepEqual(winCalls, [['taskkill', ['/PID', '456', '/T', '/F']]]);

  const macKilled = [];
  const macExec = (_b, _a, _o, cb) => setImmediate(() => cb(null, '', ''));
  assert.equal(
    await killProcess(789, { platform: 'darwin', execFileImpl: macExec, killImpl: (t, s) => macKilled.push([t, s]) }),
    true,
  );
  assert.deepEqual(macKilled, [[-789, 'SIGKILL']]);

  const logs = [];
  const failing = () => { throw Object.assign(new Error('EPERM'), { code: 'EPERM' }); };
  assert.equal(
    await killProcess(789, { platform: 'darwin', execFileImpl: macExec, killImpl: failing, log: (m) => logs.push(m) }),
    false,
  );
  assert.equal(logs.length, 1);
  assert.match(logs[0], /EPERM/);
});

test('PortWatcher reports scan failures via log instead of swallowing or throwing', async () => {
  const logs = [];
  const updates = [];
  const watcher = new PortWatcher(
    (rows) => updates.push(rows),
    4000,
    {
      scan: async () => { throw new Error('lsof ENOENT'); },
      log: (msg) => logs.push(msg),
    },
  );
  await watcher.tick();
  await watcher.tick();
  assert.deepEqual(updates, []);
  assert.deepEqual(logs, ['port scan failed: lsof ENOENT']);
});

// ---- the periodic scan through the poll worker ------------------------------

test('scanPortsVia asks the worker for ports and tags system rows', async () => {
  const { scanPortsVia } = require('../src/ports');
  const asked = [];
  const rows = await scanPortsVia(async (name) => {
    asked.push(name);
    return JSON.stringify([
      { port: 3000, procId: 11, name: 'node', addr: '127.0.0.1' },
      { port: 135, procId: 12, name: 'svchost', addr: '0.0.0.0' },
    ]);
  });
  assert.deepEqual(asked, ['ports']);
  assert.deepEqual(rows.map((r) => [r.port, r.system]), [[135, true], [3000, false]]);
});

test('PortWatcher emits the first scan after every start, changed or not', async () => {
  const { PortWatcher } = require('../src/ports');
  const seen = [];
  const watcher = new PortWatcher((ports) => seen.push(ports), 60000, { scan: async () => [{ port: 3000 }] });
  for (let i = 0; i < 2; i += 1) {
    watcher.start();
    await new Promise(setImmediate);
    await watcher.tick(); // unchanged: no second emit
    watcher.stop();
  }
  assert.equal(seen.length, 2);
});
