// The HUD phone chip + panel for phone-started session tabs
// (modules/hostchatcontrols.js): which tab it drives, and static checks (no
// HTML painting, preload calls exist, chip markup, the panel can hide).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { phoneTabOf } from '../src/renderer/modules/hostchatcontrols.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('phoneTabOf: the active tab when it is a live read-only phone session', () => {
  const sessions = [{ id: 's1', readOnly: true, alive: true }, { id: 's2', readOnly: false, alive: true }, { id: 's3', readOnly: true, alive: false }];
  assert.equal(phoneTabOf({ sessions, activeSessionId: 's1' }), 's1');
  assert.equal(phoneTabOf(null), null);
});

test('phoneTabOf: from any other tab, the last live phone tab in tab order', () => {
  const sessions = [
    { id: 'p1', readOnly: true, alive: true },
    { id: 'c1', readOnly: false, alive: true },
    { id: 'p2', readOnly: true, alive: true },
    { id: 'p3', readOnly: true, alive: false },
  ];
  assert.equal(phoneTabOf({ sessions, activeSessionId: 'c1' }), 'p2', 'a normal tab is active: the chip still drives the phone session');
  assert.equal(phoneTabOf({ sessions, activeSessionId: 'p3' }), 'p2', 'an ended phone tab has nothing to control');
  assert.equal(phoneTabOf({ sessions: [{ id: 'c1', readOnly: false }], activeSessionId: 'c1' }), null, 'no phone session: nothing to drive');
});

test('the panel paints with textContent only; preload exposes its calls; strings exist in pl and en', () => {
  assert.doesNotMatch(read('src/renderer/modules/hostchatcontrols.js'), /innerHTML|outerHTML|insertAdjacentHTML/);
  const preload = read('src/preload.js');
  for (const ch of ['hostChat:pending', 'hostChat:approve', 'hostChat:send', 'hostChat:interrupt', 'hostChat:end']) assert.ok(preload.includes(`'${ch}'`), ch);
  const i18n = read('src/renderer/i18n.js');
  for (const key of ['hostchat.title', 'hostchat.allow', 'hostchat.always', 'hostchat.err.gone', 'hostchat.err.declined',
    'hostchat.close', 'hostchat.none', 'hostchat.chip.title', 'hostchat.chip.label', 'hostchat.chip.count']) {
    assert.equal(i18n.split(`'${key}':`).length - 1, 2, key);
  }
});

test('the chip sits in the palette bar and the terminal widget mounts it', () => {
  const html = read('src/renderer/index.html');
  assert.match(html, /<button id="phone-open"[^>]*aria-expanded="false"/);
  assert.match(html, /<span id="phone-count" class="hub-chip__badge" hidden>/);
  assert.match(read('src/renderer/modules/terminal.js'), /mountPhoneChip\(root\)/);
  assert.doesNotMatch(read('src/renderer/renderer.js'), /hostchatcontrols/, 'mounted by the terminal widget, not self-started');
});

test('the panel can hide: [hidden] beats its flex display (the strip used to show 24/7)', () => {
  assert.match(read('src/renderer/styles.css'), /\.hostchat-controls\[hidden\][^{]*\{\s*display:\s*none/);
});
