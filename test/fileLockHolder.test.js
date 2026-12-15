// ============================================================================
// Tests for src/fileLockHolder.js on both Windows (win32) and macOS (darwin)
// using stubbed execFile so results never depend on the host OS.
// ============================================================================

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

const holder = require('../src/fileLockHolder');

test('fileLockHolder on win32 invokes system PowerShell via env var and parses holders', async () => {
  const calls = [];
  const exec = (bin, args, opts, cb) => {
    calls.push({ bin, args, shell: opts.shell, file: opts.env.LUNA_LOCKED_FILE });
    setImmediate(() => cb(null, '4242\tElectron\telectron.exe\r\n17\tCode\t\n', ''));
  };
  const res = await holder.findLockHolders('C:\\work\\app.asar', { platform: 'win32', exec, env: { SystemRoot: 'C:\\Windows' } });
  assert.deepEqual(res, {
    ok: true,
    holders: [
      { pid: 4242, app: 'Electron', exe: 'electron.exe' },
      { pid: 17, app: 'Code', exe: '' },
    ],
  });
  assert.equal(calls[0].shell, false);
  assert.equal(path.win32.basename(calls[0].bin), 'powershell.exe');
  assert.ok(path.win32.isAbsolute(calls[0].bin));
  assert.equal(calls[0].file, 'C:\\work\\app.asar');
  assert.ok(!calls[0].args.some((a) => a.includes('app.asar')));
});

test('fileLockHolder on darwin invokes lsof -- <path> and parses holders', async () => {
  const calls = [];
  const lsofOut = [
    'COMMAND   PID USER FD TYPE DEVICE SIZE/OFF NODE NAME',
    'Electron 5100 mati 20r REG 1,4 2048 99 /Users/mati/dist/app.asar',
    'Electron 5100 mati 21r REG 1,4 2048 99 /Users/mati/dist/app.asar',
    'node     5200 mati 10r REG 1,4 2048 99 /Users/mati/dist/app.asar',
  ].join('\n');
  const exec = (bin, args, opts, cb) => {
    calls.push({ bin, args, shell: opts.shell });
    setImmediate(() => cb(null, lsofOut, ''));
  };
  const res = await holder.findLockHolders('/Users/mati/dist/app.asar', { platform: 'darwin', exec });
  assert.deepEqual(calls, [{ bin: 'lsof', args: ['--', '/Users/mati/dist/app.asar'], shell: false }]);
  assert.deepEqual(res, {
    ok: true,
    holders: [
      { pid: 5100, app: 'Electron', exe: 'Electron' },
      { pid: 5200, app: 'node', exe: 'node' },
    ],
  });
  assert.equal(holder.describeHolders(res.holders), 'Electron (pid 5100), node (pid 5200)');
});

test('fileLockHolder on darwin treats lsof exit 1 with empty stderr as no holders and reports real errors', async () => {
  const noHolders = (_b, _a, _o, cb) => setImmediate(() => cb(Object.assign(new Error('exit 1'), { code: 1 }), '', ''));
  assert.deepEqual(await holder.findLockHolders('/Users/mati/free.asar', { platform: 'darwin', exec: noHolders }), {
    ok: true,
    holders: [],
  });

  const denied = (_b, _a, _o, cb) => setImmediate(() => cb(Object.assign(new Error('denied'), { code: 1 }), '', 'lsof: permission denied\n'));
  assert.deepEqual(await holder.findLockHolders('/Users/mati/secret.asar', { platform: 'darwin', exec: denied }), {
    ok: false,
    reason: 'lock holder lookup failed: lsof: permission denied',
  });
});

test('lockedPathOf extracts both Windows and macOS EBUSY paths', () => {
  assert.equal(holder.lockedPathOf("EBUSY: resource busy or locked, unlink 'C:\\r\\app.asar'"), 'C:\\r\\app.asar');
  assert.equal(holder.lockedPathOf("EBUSY: resource busy or locked, unlink '/Users/mati/app.asar'"), '/Users/mati/app.asar');
});
