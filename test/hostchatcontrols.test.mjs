// The HUD strip for phone-started session tabs (modules/hostchatcontrols.js):
// which tab gets it, and static checks (no HTML painting, preload calls exist).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { phoneTabOf } from '../src/renderer/modules/hostchatcontrols.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('phoneTabOf: only the active tab when it is a live read-only phone session', () => {
  const sessions = [{ id: 's1', readOnly: true, alive: true }, { id: 's2', readOnly: false, alive: true }, { id: 's3', readOnly: true, alive: false }];
  assert.equal(phoneTabOf({ sessions, activeSessionId: 's1' }), 's1');
  assert.equal(phoneTabOf({ sessions, activeSessionId: 's2' }), null);
  assert.equal(phoneTabOf({ sessions, activeSessionId: 's3' }), null, 'an ended phone tab has nothing to control');
  assert.equal(phoneTabOf(null), null);
});

test('the strip paints with textContent only; preload exposes its calls; strings exist in pl and en', () => {
  assert.doesNotMatch(read('src/renderer/modules/hostchatcontrols.js'), /innerHTML|outerHTML|insertAdjacentHTML/);
  const preload = read('src/preload.js');
  for (const ch of ['hostChat:pending', 'hostChat:approve', 'hostChat:send', 'hostChat:interrupt', 'hostChat:end']) assert.ok(preload.includes(`'${ch}'`), ch);
  const i18n = read('src/renderer/i18n.js');
  for (const key of ['hostchat.title', 'hostchat.allow', 'hostchat.always', 'hostchat.err.gone', 'hostchat.err.declined']) {
    assert.equal(i18n.split(`'${key}':`).length - 1, 2, key);
  }
});
