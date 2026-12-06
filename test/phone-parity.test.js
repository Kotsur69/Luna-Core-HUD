// ============================================================================
// PC first, phone mirrors: every action the phone can take must also be
// possible from the desktop HUD. The phone acts on this PC in two ways:
//
//   - signed host commands, served by the handler maps of hostactions.js,
//     hostchat.js, hostgodmode.js and hostmemory.js ('chat.send': ..., ...)
//   - cloud units written by a phone view (cloud.write(SCOPE, unit)) that
//     the PC pulls back (decision answers, feedback, the wheel, ...)
//
// Each one is mapped below to the IPC channel(s) the HUD uses for the same
// action, and every mapped channel must be invoked from src/preload.js. A
// new phone action without a PC path fails this test: build the PC side
// first (or, if it truly only makes sense on a phone, list it as such).
// ============================================================================

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const HANDLER_FILES = ['src/hostactions.js', 'src/hostchat.js', 'src/hostgodmode.js', 'src/hostmemory.js'];

/** Host command kind -> the HUD channel(s) doing the same on the PC. */
const HOST_COMMANDS = {
  // The HUD opens and resumes its own Claude tabs natively.
  'chat.start': ['sessions:create'],
  'chat.resume': ['sessions:create'],
  'chat.send': ['hostChat:send'],
  'chat.approve': ['hostChat:approve'],
  'chat.interrupt': ['hostChat:interrupt'],
  'chat.end': ['hostChat:end'],
  'godmode.plan': ['orchestra:plan'],
  'godmode.launch': ['orchestra:launch'],
  'godmode.kill': ['orchestra:kill'],
  'godmode.retry': ['orchestra:retry'],
  'godmode.finish': ['orchestra:finish'],
  'godmode.discard': ['orchestra:discard'],
  'memory.inbox': ['memory:inbox'],
  'memory.approve': ['memory:approve'],
  'memory.reject': ['memory:reject'],
  'memory.search': ['memory:search'],
  'news.scan': ['mission:news-scan'],
  // The git station's "Fetch all" runs git:fetch for every repo (modules/git.js).
  'git.fetchAll': ['git:fetch'],
  'repo.clone': ['repos:clone'],
};

/** Phone view writing cloud units -> the HUD channel(s) for the same action. */
const CLOUD_WRITERS = {
  'mobile/src/views/ask.js': ['lunaswork:ask'],
  'mobile/src/views/decisions.js': ['lunaswork:answer'],
  'mobile/src/views/feedback.js': ['lunaswork:feedback'],
  'mobile/src/views/wheel.js': ['lunaswork:handOver', 'lunaswork:handBack'],
  'mobile/src/views/todos.js': ['todo:write'],
  'mobile/src/views/life.js': ['life:budget-do'],
};

function listJs(dir) {
  return fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true }).flatMap((e) => {
    const rel = `${dir}/${e.name}`;
    if (e.isDirectory()) return listJs(rel);
    return e.name.endsWith('.js') ? [rel] : [];
  });
}

/** Every host command kind a PC handler map serves ('kind.name': handler). */
function hostCommandKinds() {
  const kinds = new Set();
  for (const file of HANDLER_FILES) {
    for (const m of read(file).matchAll(/'([a-z]+\.[a-zA-Z]+)'\s*:/g)) kinds.add(m[1]);
  }
  return [...kinds].sort();
}

/** Every phone source file that writes cloud units. */
function cloudWriters() {
  return listJs('mobile/src')
    .filter((rel) => rel !== 'mobile/src/cloud.js' && /\bcloud\.write\(/.test(read(rel)))
    .sort();
}

/** Every IPC channel src/preload.js invokes or sends. */
function preloadChannels() {
  const src = read('src/preload.js');
  return new Set([...src.matchAll(/ipcRenderer\.(?:invoke|send)\(\s*'([^']+)'/g), ...src.matchAll(/^\s+'([a-zA-Z]+:[a-zA-Z-]+)',$/gm)].map((m) => m[1]));
}

test('the scan finds the phone actions it should (guards the guard)', () => {
  const kinds = hostCommandKinds();
  for (const k of ['chat.send', 'godmode.launch', 'memory.search', 'repo.clone']) assert.ok(kinds.includes(k), `${k} not found`);
  assert.ok(cloudWriters().includes('mobile/src/views/decisions.js'));
  assert.ok(preloadChannels().has('lunaswork:answer'));
});

test('every host command the phone can send has a PC path in the HUD', () => {
  const unmapped = hostCommandKinds().filter((k) => !Object.hasOwn(HOST_COMMANDS, k));
  assert.deepEqual(unmapped, [], `phone-only host commands - add a HUD path, then map them here: ${unmapped.join(', ')}`);
});

test('every phone view that writes to the cloud has a PC path in the HUD', () => {
  const unmapped = cloudWriters().filter((f) => !Object.hasOwn(CLOUD_WRITERS, f));
  assert.deepEqual(unmapped, [], `phone-only cloud actions - add a HUD path, then map them here: ${unmapped.join(', ')}`);
});

test('every mapped HUD channel is really exposed by preload', () => {
  const have = preloadChannels();
  const missing = [...Object.values(HOST_COMMANDS), ...Object.values(CLOUD_WRITERS)].flat().filter((ch) => !have.has(ch));
  assert.deepEqual([...new Set(missing)].sort(), [], 'mapped channels missing from src/preload.js');
});
