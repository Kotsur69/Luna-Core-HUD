// ============================================================================
// LunaCore - the phone chats a host can reopen (src/hostsessions.js)
// ----------------------------------------------------------------------------
// The list survives a restart, stays short, takes nothing malformed from the
// file, and never writes over a file it could not read.
// ============================================================================

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createKnownSessions, MAX_KNOWN } = require('../src/hostsessions');

const sid = (n) => `11111111-2222-4333-8444-${String(n).padStart(12, '0')}`;
const INFO = { repoId: 'luna', model: 'opus', mode: 'plan', approvalTimeoutMs: 300000 };

function tempFile(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hostsessions-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, 'config', 'host-sessions.local.json');
}

test('without a file it is memory only', () => {
  const known = createKnownSessions();
  known.put(sid(1), INFO);
  assert.deepEqual(known.get(sid(1)), INFO);
  assert.equal(known.get(sid(2)), null);
});

test('a second run reads what the first one wrote', (t) => {
  const file = tempFile(t);
  createKnownSessions(file).put(sid(1), INFO);
  assert.deepEqual(createKnownSessions(file).get(sid(1)), INFO);
});

test('only the newest sessions are kept', (t) => {
  const file = tempFile(t);
  const known = createKnownSessions(file);
  for (let i = 0; i <= MAX_KNOWN; i++) known.put(sid(i), INFO);
  known.put(sid(1), INFO); // used again: newest now
  known.put(sid(MAX_KNOWN + 1), INFO);
  const again = createKnownSessions(file);
  assert.equal(again.get(sid(0)), null);
  assert.equal(again.get(sid(2)), null);
  assert.ok(again.get(sid(1)) && again.get(sid(MAX_KNOWN + 1)));
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).sessions.length, MAX_KNOWN);
});

test('malformed entries are dropped, and only known fields come back', (t) => {
  const file = tempFile(t);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const entry = { id: sid(1), ...INFO };
  fs.writeFileSync(file, JSON.stringify({ v: 1, sessions: [{ ...entry, cwd: 'C:/evil' }, { ...entry, id: '../x' }, { ...entry, id: sid(2), repoId: 'a/b' }, { ...entry, id: sid(3), model: ['opus'] }, { ...entry, id: sid(4), approvalTimeoutMs: -1 }, null] }));
  const known = createKnownSessions(file);
  assert.deepEqual(known.get(sid(1)), INFO);
  for (const n of [2, 3, 4]) assert.equal(known.get(sid(n)), null);
});

test('a broken file reads as empty and is kept aside on the next write', (t) => {
  const file = tempFile(t);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '{"v":1,"sess');
  const known = createKnownSessions(file, { log: () => {} });
  assert.equal(known.get(sid(1)), null);
  known.put(sid(1), INFO);
  assert.ok(fs.readdirSync(path.dirname(file)).some((n) => n.includes('.broken-')));
  assert.deepEqual(createKnownSessions(file).get(sid(1)), INFO);
});

test('a file that cannot be read is not an empty one: nothing is written over it', (t) => {
  const file = tempFile(t);
  createKnownSessions(file).put(sid(1), INFO);
  const lines = [];
  let locked = true;
  const read = (f) => {
    if (locked) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    return JSON.parse(fs.readFileSync(f, 'utf8'));
  };
  const known = createKnownSessions(file, { log: (l) => lines.push(l), read });
  known.put(sid(2), INFO);
  assert.deepEqual(known.get(sid(2)), INFO, 'this run still knows it');
  assert.ok(lines.some((l) => l.includes('EBUSY')));
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).sessions.length, 1);
  locked = false;
  known.put(sid(3), INFO);
  const again = createKnownSessions(file);
  for (const n of [1, 2, 3]) assert.ok(again.get(sid(n)), `session ${n}`);
});
