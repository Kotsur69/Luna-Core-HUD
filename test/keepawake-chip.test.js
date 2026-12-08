'use strict';

// The keep-awake chip in the terminal bar (src/renderer/modules/keepawake.js):
// chipView maps main's status to what the chip shows - green "Awake" when the
// script runs, red "Sleep OK" when it does not, muted when no script is set.

const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');

const { chipView } = require('../src/renderer/modules/keepawake.js');

test('no status yet reads as unconfigured', () => {
  const view = chipView(null);
  assert.equal(view.state, 'unconfigured');
  assert.equal(view.pressed, false);
  assert.equal(view.unavailable, true);
});

test('available and on reads as on and pressed', () => {
  const view = chipView({ available: true, on: true });
  assert.equal(view.state, 'on');
  assert.equal(view.pressed, true);
  assert.equal(view.unavailable, false);
  assert.equal(view.labelKey, 'keepawake.chip.on');
  assert.equal(view.titleKey, 'keepawake.chip.title.on');
});

test('available and off reads as off', () => {
  const view = chipView({ available: true, on: false });
  assert.equal(view.state, 'off');
  assert.equal(view.pressed, false);
  assert.equal(view.labelKey, 'keepawake.chip.off');
  assert.equal(view.titleKey, 'keepawake.chip.title.off');
});

test('off with an error reads as failed', () => {
  const view = chipView({ available: true, on: false, error: 'spawn-failed' });
  assert.equal(view.state, 'failed');
  assert.equal(view.pressed, false);
  assert.equal(view.labelKey, 'keepawake.chip.off');
  assert.equal(view.titleKey, 'keepawake.chip.title.failed');
});

test('not available wins over on', () => {
  const view = chipView({ available: false, on: true });
  assert.equal(view.state, 'unconfigured');
  assert.equal(view.pressed, false);
  assert.equal(view.titleKey, 'keepawake.chip.title.unconfigured');
});

test('darwin platform selects macOS tooltip keys for on, off, failed and unavailable', () => {
  assert.equal(chipView({ available: true, on: true }, 'darwin').titleKey, 'keepawake.chip.title.on.mac');
  assert.equal(chipView({ available: true, on: false }, 'darwin').titleKey, 'keepawake.chip.title.off.mac');
  assert.equal(
    chipView({ available: true, on: false, error: 'spawn-failed' }, 'darwin').titleKey,
    'keepawake.chip.title.failed.mac'
  );
  assert.equal(
    chipView({ available: false, reason: 'unsupported' }, 'darwin').titleKey,
    'keepawake.chip.title.macUnsupported'
  );
  assert.equal(
    chipView({ available: false, reason: 'unsupported' }, 'linux').titleKey,
    'keepawake.chip.title.unsupported'
  );
});

test('all keepawake chip i18n keys exist in both pl (no diacritics) and en', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'i18n.js'), 'utf8');
  const enIdx = src.indexOf('\n  en: {');
  assert.ok(enIdx > 0);
  const plBlock = src.slice(0, enIdx);
  const enBlock = src.slice(enIdx);
  const keys = [
    'keepawake.chip.title.on.mac',
    'keepawake.chip.title.off.mac',
    'keepawake.chip.title.failed.mac',
    'keepawake.chip.title.macUnsupported',
    'keepawake.chip.title.unsupported',
  ];
  for (const key of keys) {
    const re = new RegExp(`'${key.replace(/\./g, '\\.')}':\\s*(['"])(.+?)\\1`);
    const plMatch = plBlock.match(re);
    const enMatch = enBlock.match(re);
    assert.ok(plMatch, `missing pl key ${key}`);
    assert.ok(enMatch, `missing en key ${key}`);
    assert.equal(/[ąćęłńóśźżĄĆĘŁŃÓŚŹŻ]/.test(plMatch[2]), false, `Polish key ${key} must not contain diacritics`);
  }
});
