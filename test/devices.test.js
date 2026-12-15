// Tests for the pure half of the device panel. micState() spawns a real
// powershell.exe against real Core Audio state and is left to the plan's
// manual verification checklist - the same boundary media.test.js and
// gpu.test.js already draw around their samplers.

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');

const { parseMicState, micState, MIC_ACTIONS, DARWIN_UNSUPPORTED } = require('../src/devices.js');
const { deviceView } = require('../src/renderer/modules/devices.js');

test('parseMicState parses a muted reading', () => {
  assert.deepEqual(parseMicState(JSON.stringify({ muted: true, available: true })), {
    muted: true,
    available: true,
  });
});

test('parseMicState parses an unmuted reading', () => {
  assert.deepEqual(parseMicState(JSON.stringify({ muted: false })), {
    muted: false,
    available: true,
  });
});

// The important one: empty stdout is mic.ps1's "no capture endpoint / COM
// error" signal. It must become null - "unavailable" - and never a cheerful
// default of false, which would show a live-looking mic that is not there.
test('parseMicState treats empty/whitespace stdout as unavailable, not as unmuted', () => {
  assert.equal(parseMicState(''), null);
  assert.equal(parseMicState('   \n'), null);
  assert.equal(parseMicState(undefined), null);
});

test('parseMicState treats malformed JSON as unavailable', () => {
  assert.equal(parseMicState('not json'), null);
});

test('parseMicState rejects a missing or wrong-typed muted field', () => {
  assert.equal(parseMicState(JSON.stringify({ available: true })), null);
  assert.equal(parseMicState(JSON.stringify({ muted: 'yes' })), null);
  assert.equal(parseMicState(JSON.stringify({ muted: 1 })), null);
});

test('micState rejects an action outside the whitelist before spawning anything', async () => {
  assert.equal(await micState('rm -rf'), null);
  assert.equal(await micState(''), null);
  assert.equal(await micState(null), null);
});

test('the action whitelist is exactly what mic.ps1 accepts', () => {
  assert.deepEqual(MIC_ACTIONS, ['get', 'toggle', 'mute', 'unmute']);
});

test('micState returns explicit unsupported state on darwin without spawning anything', async () => {
  let spawned = false;
  const res = await micState('get', {
    platform: 'darwin',
    execFile: () => {
      spawned = true;
    },
  });
  assert.equal(spawned, false);
  assert.deepEqual(res, DARWIN_UNSUPPORTED);
  assert.deepEqual(res, { unsupported: true, reason: 'macos', available: false });
  // Whitelist check still runs before platform branch.
  assert.equal(await micState('invalid', { platform: 'darwin' }), null);
});

test('micState runs powershell.exe mic.ps1 on win32 with stubbed execFile', async () => {
  const calls = [];
  const res = await micState('toggle', {
    platform: 'win32',
    execFile: (cmd, args, _opts, cb) => {
      calls.push({ cmd, args });
      cb(null, JSON.stringify({ muted: true, available: true }));
    },
  });
  assert.deepEqual(res, { muted: true, available: true });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cmd, 'powershell.exe');
  assert.equal(calls[0].args[calls[0].args.length - 1], 'toggle');
});

test('deviceView maps darwin unsupported state and Windows states cleanly', () => {
  const macFromState = deviceView({ unsupported: true, reason: 'macos', available: false }, 'win32');
  assert.deepEqual(macFromState, {
    available: false,
    unsupportedMac: true,
    muted: false,
    noticeKey: 'dev.macUnsupported',
    disableRefresh: true,
  });

  const macFromPlatform = deviceView(null, 'darwin');
  assert.equal(macFromPlatform.available, false);
  assert.equal(macFromPlatform.unsupportedMac, true);
  assert.equal(macFromPlatform.noticeKey, 'dev.macUnsupported');
  assert.equal(macFromPlatform.disableRefresh, true);

  const winLive = deviceView({ muted: false, available: true }, 'win32');
  assert.deepEqual(winLive, {
    available: true,
    unsupportedMac: false,
    muted: false,
    noticeKey: null,
    disableRefresh: false,
  });

  const winUnavailable = deviceView(null, 'win32');
  assert.equal(winUnavailable.available, false);
  assert.equal(winUnavailable.noticeKey, 'dev.unavailable');
  assert.equal(winUnavailable.disableRefresh, false);
});

test('dev.macUnsupported exists in both pl (no diacritics) and en in i18n.js', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'i18n.js'), 'utf8');
  const enIdx = src.indexOf('\n  en: {');
  assert.ok(enIdx > 0);
  const re = /'dev\.macUnsupported':\s*(['"])(.+?)\1/;
  const plMatch = src.slice(0, enIdx).match(re);
  const enMatch = src.slice(enIdx).match(re);
  assert.ok(plMatch, 'missing pl dev.macUnsupported');
  assert.ok(enMatch, 'missing en dev.macUnsupported');
  assert.equal(/[ąćęłńóśźżĄĆĘŁŃÓŚŹŻ]/.test(plMatch[2]), false);
});
