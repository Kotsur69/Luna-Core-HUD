// ============================================================================
// LunaCore - staleness, anchors and the review list (src/memoryreview.js)
// ============================================================================

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { isStale, isDecayed, anchorsOf, missingAnchors, reviewList, verify, retire, toolVerdict, expiredOn, STALE_DAYS, DIGEST_DAYS, FLAG_ORDER, LOW_FLAGS } = require('../src/memoryreview.js');
const { createLog, logPath } = require('../src/memorylog.js');
const { writeRecord, scan } = require('../src/memorystore.js');
const { createIndex } = require('../src/memoryindex.js');
const { FAILING_BRIEF_DAYS, MIN_FAILED_BRIEFS } = require('../src/memoryuse.js');

const PROJECT = 'github.com/acme/hud';
const TODAY = '2026-11-11';
const NOW = Date.parse(`${TODAY}T12:00:00Z`);
const key = (id) => `${PROJECT}/${id}`;

const rec = (id, over = {}) => ({
  id,
  type: 'gotcha',
  project: PROJECT,
  title: `Title of ${id}`,
  created: '2026-11-01',
  confidence: 'confirmed',
  supersedes: [],
  links: [],
  body: `Body of ${id}.`,
  ...over,
});

function setup(t, records = []) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'luna-review-'));
  t.after(() => fs.promises.rm(base, { recursive: true, force: true, maxRetries: 5 }));
  const dir = path.join(base, 'memory');
  const root = path.join(base, 'repo');
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src', 'here.js'), '');
  for (const r of records) writeRecord(dir, r);
  const log = createLog(logPath(base), { now: () => NOW });
  const list = (over = {}) => reviewList({ records: scan(dir).records, today: TODAY, events: log.read(), roots: { [PROJECT]: root }, ...over });
  return { dir, root, log, list, stored: () => Object.fromEntries(scan(dir).records) };
}

// ---- staleness and decay --------------------------------------------------------

test('a confirmed gotcha or how-to is stale once nobody verified it for the limit', () => {
  const old = '2026-05-01'; // 194 days before TODAY

  assert.ok(STALE_DAYS < 194);
  assert.equal(isStale(rec('a', { created: old }), TODAY), true);
  assert.equal(isStale(rec('a', { created: old, type: 'how-to' }), TODAY), true);
  assert.equal(isStale(rec('a', { created: old, last_verified: '2026-10-01' }), TODAY), false);
  assert.equal(isStale(rec('a', { created: old, type: 'decision' }), TODAY), false);
  assert.equal(isStale(rec('a', { created: old, confidence: 'observed' }), TODAY), false);
  assert.equal(isStale(rec('a', { created: '2026-11-01' }), TODAY), false);
});

test('the limits are exclusive: day 180 is not stale, day 181 is; a digest decays on day 61', () => {
  assert.equal(STALE_DAYS, 180);
  assert.equal(DIGEST_DAYS, 60);
  assert.equal(isStale(rec('a', { created: '2026-05-15' }), TODAY), false); // 180 days
  assert.equal(isStale(rec('a', { created: '2026-05-14' }), TODAY), true); // 181 days
  assert.equal(isDecayed(rec('d', { type: 'digest', created: '2026-09-12' }), TODAY), false); // 60 days
  assert.equal(isDecayed(rec('d', { type: 'digest', created: '2026-09-11' }), TODAY), true); // 61 days
});

test('only an old digest decays', () => {
  assert.ok(DIGEST_DAYS < 71);
  assert.equal(isDecayed(rec('d', { type: 'digest', created: '2026-09-01' }), TODAY), true);
  assert.equal(isDecayed(rec('d', { type: 'digest', created: '2026-11-01' }), TODAY), false);
  assert.equal(isDecayed(rec('d', { created: '2020-01-01' }), TODAY), false);
});

test('search leaves an old digest out and ranks a stale memory lower, only when given today', (t) => {
  const records = [
    rec('fresh', { title: 'Packaging hangs on battery', body: 'packaging hangs', created: '2026-11-01' }),
    rec('stale', { title: 'Packaging hangs on battery', body: 'packaging hangs', created: '2026-01-01' }),
    rec('digest', { type: 'digest', title: 'Packaging work of the day', body: 'packaging hangs', created: '2026-01-01' }),
  ].map((r) => [key(r.id), r]);
  const index = createIndex(records);
  t.after(() => index.close());

  const aged = index.search('packaging hangs', { today: TODAY });
  const ageless = index.search('packaging hangs');

  assert.deepEqual(
    aged.map((h) => [h.id, h.stale]),
    [
      ['fresh', false],
      ['stale', true],
    ],
  );
  assert.equal(ageless.length, 3);
  assert.equal(ageless.some((h) => h.stale), false);
});

// ---- anchors --------------------------------------------------------------------

test('anchors are the repository paths a memory names in backticks', () => {
  const body = [
    'Capture lives in `src/memorycapture.js` and `./src/renderer/modules/memoryinbox.js:42`.',
    'Not anchors: `main.js`, `config/*.json`, `~/.claude/projects/x.jsonl`, `config/accounts.local.json`,',
    '`node_modules/electron/dist/x.asar`, `github.com/acme/hud.git`, `../outside/file.js`, `npm run build`,',
    'src/unquoted.js, `C:\\Users\\x\\file.js`, `<config>/memory/global/x.md`.',
  ].join('\n');

  assert.deepEqual(anchorsOf(body), ['src/memorycapture.js', 'src/renderer/modules/memoryinbox.js']);
  assert.deepEqual(anchorsOf(''), []);
});

test('a named file that is gone is missing; without a repository nothing is checked', (t) => {
  const { root } = setup(t);
  // `tools/` and `electron/` are not folders of this repository: those paths name something else.
  const record = rec('a', { body: 'See `src/here.js` and `src/gone.js`. Elsewhere: `tools/setup.mjs`, `electron/dist/app.asar`.' });

  assert.deepEqual(missingAnchors(record, root), ['src/gone.js']);
  assert.deepEqual(missingAnchors(record, null), []);
});

test('a top folder that matches only in another case names another repository', (t) => {
  const { root } = setup(t);
  fs.mkdirSync(path.join(root, 'assets'), { recursive: true });
  // `Assets/` is a Unity project's folder; on Windows it would resolve to this repo's `assets/`.
  const record = rec('a', { body: 'Loads `Assets/BladeBullet/Dev_Sandbox.unity` and `assets/gone.png`.' });

  assert.deepEqual(missingAnchors(record, root), ['assets/gone.png']);
});

// ---- the review list ------------------------------------------------------------

test('a deliberately broken memory is flagged: its file is gone', (t) => {
  const s = setup(t, [rec('broken', { body: 'The poller is in `src/removed-poller.js`.' }), rec('fine', { body: 'See `src/here.js`.' })]);

  const { items, total } = s.list();

  assert.equal(total, 1);
  assert.equal(items[0].key, key('broken'));
  assert.deepEqual(items[0].flags, [{ kind: 'anchor', missing: ['src/removed-poller.js'] }]);
});

test('the list holds disputed, anchor and stale memories, worst first, and only confirmed ones', (t) => {
  const s = setup(t, [
    rec('a-stale', { created: '2026-01-01' }),
    rec('b-anchor', { body: 'In `src/gone.js`.' }),
    rec('c-disputed'),
    rec('d-waiting', { confidence: 'observed', created: '2026-01-01', body: 'In `src/gone.js`.' }),
    rec('e-replaced', { created: '2026-01-01' }),
    rec('f-newer', { supersedes: ['e-replaced'] }),
  ]);
  s.log.add({ ev: 'disputed', key: key('c-disputed'), by: 'tool', note: 'the flag is --force now' });

  const { items } = s.list();

  assert.deepEqual(
    items.map((i) => [i.id, i.flags.map((f) => f.kind)]),
    [
      ['c-disputed', ['disputed']],
      ['b-anchor', ['anchor']],
      ['a-stale', ['stale']],
    ],
  );
  assert.equal(items[0].flags[0].note, 'the flag is --force now');
  assert.equal(items[2].flags[0].since, '2026-01-01');
});

test('"still true" moves the date, clears the flags and remembers the missing file', (t) => {
  const s = setup(t, [rec('old', { created: '2026-01-01', body: 'It was in `src/gone.js`.' })]);
  s.log.add({ ev: 'disputed', key: key('old'), by: 'tool', note: 'x' });
  assert.equal(s.list().items[0].flags.length, 3);

  const res = verify(s.dir, key('old'), TODAY, { log: s.log, roots: { [PROJECT]: s.root } });

  assert.deepEqual(res, { ok: true, key: key('old') });
  assert.equal(s.stored()[key('old')].last_verified, TODAY);
  assert.equal(s.list().total, 0);
});

test('a file that goes missing after "still true" is flagged again', (t) => {
  const s = setup(t, [rec('two', { body: 'In `src/gone.js` and `src/here.js`.' })]);
  verify(s.dir, key('two'), TODAY, { log: s.log, roots: { [PROJECT]: s.root } });
  assert.equal(s.list().total, 0);

  fs.rmSync(path.join(s.root, 'src', 'here.js'));

  assert.deepEqual(s.list().items[0].flags, [{ kind: 'anchor', missing: ['src/here.js'] }]);
});

test('retire deletes a confirmed memory and logs it', (t) => {
  const s = setup(t, [rec('gone-soon')]);

  assert.deepEqual(retire(s.dir, key('gone-soon'), { log: s.log }), { ok: true, key: key('gone-soon') });

  assert.deepEqual(s.stored(), {});
  assert.deepEqual(
    s.log.read().map((e) => [e.ev, e.key, e.type]),
    [['retired', key('gone-soon'), 'gotcha']],
  );
});

test('verify and retire refuse a bad key, a missing memory and one that is not confirmed', (t) => {
  const s = setup(t, [rec('waiting', { confidence: 'observed' })]);

  for (const act of [(k) => verify(s.dir, k, TODAY), (k) => retire(s.dir, k)]) {
    assert.deepEqual(act('../../x'), { ok: false, reason: 'bad-key' });
    assert.deepEqual(act(key('nope')), { ok: false, reason: 'not-found' });
    assert.deepEqual(act(key('waiting')), { ok: false, reason: 'not-confirmed' });
  }
  assert.equal(s.stored()[key('waiting')].confidence, 'observed');
});

// ---- what a session may report --------------------------------------------------

test('a session that reports "wrong" flags the memory and changes nothing in it', (t) => {
  const s = setup(t, [rec('a')]);
  const before = s.stored()[key('a')];

  const res = toolVerdict(s.dir, { key: key('a'), outcome: 'wrong', note: 'the command is gone', today: TODAY, log: s.log });

  assert.deepEqual(res, { ok: true, key: key('a'), status: 'flagged', changed: false });
  assert.deepEqual(s.stored()[key('a')], before);
  assert.deepEqual(s.list().items[0].flags, [{ kind: 'disputed', at: NOW, note: 'the command is gone' }]);
});

test('a second report on the same memory adds nothing; a report that cannot be kept is refused', (t) => {
  const s = setup(t, [rec('a')]);
  const report = (log) => toolVerdict(s.dir, { key: key('a'), outcome: 'wrong', note: 'again', today: TODAY, log });

  assert.equal(report(s.log).status, 'flagged');
  assert.equal(report(s.log).status, 'flagged');

  assert.equal(s.log.read().filter((e) => e.ev === 'disputed').length, 1);
  assert.deepEqual(report(null), { ok: false, reason: 'log' });
  assert.deepEqual(report({ read: () => [], add: () => false }), { ok: false, reason: 'log' });
});

test('a session that reports "holds" refreshes an old date, at most once a week', (t) => {
  const s = setup(t, [rec('old', { last_verified: '2026-10-01' }), rec('recent', { last_verified: '2026-11-08' }), rec('never')]);
  const report = (id) => toolVerdict(s.dir, { key: key(id), outcome: 'holds', today: TODAY, log: s.log });

  assert.deepEqual(report('old'), { ok: true, key: key('old'), status: 'verified', changed: true });
  assert.deepEqual(report('recent'), { ok: true, key: key('recent'), status: 'fresh', changed: false });
  assert.equal(report('never').status, 'verified');

  assert.equal(s.stored()[key('old')].last_verified, TODAY);
  assert.equal(s.stored()[key('recent')].last_verified, '2026-11-08');
});

test('a session can never confirm a memory, and its "holds" does not settle a report', (t) => {
  const s = setup(t, [rec('waiting', { confidence: 'observed' }), rec('reported', { last_verified: '2026-10-01' })]);
  s.log.add({ ev: 'disputed', key: key('reported'), by: 'tool', note: 'x' });

  const waiting = toolVerdict(s.dir, { key: key('waiting'), outcome: 'holds', today: TODAY, log: s.log });
  toolVerdict(s.dir, { key: key('reported'), outcome: 'holds', today: TODAY, log: s.log });

  assert.equal(waiting.status, 'waiting');
  assert.equal(s.stored()[key('waiting')].confidence, 'observed');
  assert.equal(s.stored()[key('waiting')].last_verified, undefined);
  assert.equal(s.list().items[0].id, 'reported');
});

test('a report with a bad key, an unknown memory or an unknown outcome is refused', (t) => {
  const s = setup(t, [rec('a')]);

  assert.deepEqual(toolVerdict(s.dir, { key: 'C:\\x', outcome: 'holds', today: TODAY }), { ok: false, reason: 'bad-key' });
  assert.deepEqual(toolVerdict(s.dir, { key: key('nope'), outcome: 'holds', today: TODAY }), { ok: false, reason: 'not-found' });
  assert.deepEqual(toolVerdict(s.dir, { key: key('a'), outcome: 'delete', today: TODAY }), { ok: false, reason: 'bad-outcome' });
});

// ---- never opened (low priority) -----------------------------------------------

const { UNOPENED_DAYS } = require('../src/memoryreview.js');
const DAY = 24 * 60 * 60 * 1000;
/** A log whose oldest read is `daysAgo` days before NOW, plus the extra events. */
const readsFrom = (daysAgo, extra = []) => [{ at: NOW - daysAgo * DAY, ev: 'search', project: PROJECT, hits: [] }, ...extra];

test('a confirmed memory checked over 60 days ago and never opened since is flagged, last of all', (t) => {
  const { list } = setup(t, [
    rec('quiet', { type: 'decision', created: '2026-08-01' }),
    rec('opened', { type: 'decision', created: '2026-08-01' }),
    rec('young', { type: 'decision', created: '2026-10-01' }),
    rec('rechecked', { type: 'decision', created: '2026-01-01', last_verified: '2026-10-20' }),
    rec('stale-too', { created: '2026-01-01' }),
    rec('waiting', { type: 'decision', created: '2026-01-01', confidence: 'observed' }),
  ]);
  const events = readsFrom(90, [{ at: NOW - 10 * DAY, ev: 'get', key: key('opened') }]);

  const { items, total, urgent } = list({ events });

  assert.equal(UNOPENED_DAYS, 60);
  assert.deepEqual(items.map((i) => i.key), [key('stale-too'), key('quiet')]);
  assert.deepEqual(items[1].flags, [{ kind: 'unopened', days: 60 }]);
  assert.deepEqual(items[0].flags.map((f) => f.kind), ['stale', 'unopened']);
  assert.equal(total, 2);
  assert.equal(urgent, 1, 'a memory flagged only as never opened does not count as urgent');
});

test('an open older than 60 days does not count; a log that does not reach back 60 days flags nothing', (t) => {
  const { list } = setup(t, [rec('quiet', { type: 'decision', created: '2026-08-01' })]);

  const longAgo = list({ events: readsFrom(90, [{ at: NOW - 70 * DAY, ev: 'get', key: key('quiet') }]) });
  assert.deepEqual(longAgo.items.map((i) => i.key), [key('quiet')]);

  assert.deepEqual(list({ events: readsFrom(30) }).items, []);
  assert.deepEqual(list({ events: [] }).items, []);
});

test('"still true" clears the never-opened flag: the check date moves to today', (t) => {
  const { dir, list, log } = setup(t, [rec('quiet', { type: 'decision', created: '2026-08-01' })]);
  const events = readsFrom(90);
  assert.equal(list({ events }).total, 1);

  assert.equal(verify(dir, key('quiet'), TODAY, { log }).ok, true);

  assert.equal(list({ events }).total, 0);
});

test('a memory the card prints in full is read from the card and never flagged as unopened', (t) => {
  const { list } = setup(t, [
    rec('map', { type: 'project-fact', area: 'architecture', created: '2026-08-01' }),
    rec('cmds', { type: 'how-to', area: 'commands', created: '2026-08-01' }),
    rec('line', { type: 'decision', area: 'domain', created: '2026-08-01' }),
  ]);

  assert.deepEqual(list({ events: readsFrom(90) }).items.map((i) => i.key), [key('line')]);
});

// ---- 'changed': a named file has commits after the memory was checked ----------------

/** The commits src/memorychanges.js would hand over: anchor path -> ISO time of its newest commit. */
const commits = (pairs) => ({ [PROJECT]: new Map(pairs) });

test('a memory is flagged changed when a named file has a commit after the day it was checked', (t) => {
  const s = setup(t, [
    rec('newer', { body: 'See `src/here.js` and `src/b.js`.', created: '2026-11-01' }),
    rec('older', { body: 'See `src/here.js`.', created: '2026-11-08', last_verified: '2026-11-10' }),
    rec('same-day', { body: 'See `src/c.js`.', created: '2026-11-01', last_verified: '2026-11-09' }),
  ]);
  const changes = commits([
    ['src/here.js', '2026-11-09T08:00:00.000Z'],
    ['src/b.js', '2026-11-05T08:00:00.000Z'],
    ['src/c.js', '2026-11-09T22:00:00.000Z'],
  ]);
  for (const name of ['b.js', 'c.js']) fs.writeFileSync(path.join(s.root, 'src', name), '');

  const { items } = s.list({ changes });

  assert.deepEqual(
    items.map((i) => [i.id, i.flags]),
    [['newer', [{ kind: 'changed', files: ['src/here.js', 'src/b.js'], last: '2026-11-09' }]]],
  );
});

test('"still true" clears the changed flag: the check day moves past the commit', (t) => {
  const s = setup(t, [rec('a', { body: 'See `src/here.js`.' })]);
  const changes = commits([['src/here.js', '2026-11-10T08:00:00.000Z']]);
  assert.equal(s.list({ changes }).total, 1);

  assert.equal(verify(s.dir, key('a'), TODAY, { log: s.log, roots: { [PROJECT]: s.root } }).ok, true);

  assert.equal(s.list({ changes }).total, 0);
});

test('no answer for a project, or no commits, means no changed flag', (t) => {
  const s = setup(t, [rec('a', { body: 'See `src/here.js`.' })]);

  assert.equal(s.list().total, 0);
  assert.equal(s.list({ changes: {} }).total, 0);
  assert.equal(s.list({ changes: commits([]) }).total, 0);
  assert.equal(s.list({ changes: { 'github.com/acme/other': new Map([['src/here.js', '2026-11-10T08:00:00.000Z']]) } }).total, 0);
  assert.equal(s.list({ changes: { [PROJECT]: { 'src/here.js': '2026-11-10T08:00:00.000Z' } } }).total, 0, 'not a Map: ignored');
});

test('a deleted file is the anchor flag only, not a change too', (t) => {
  const s = setup(t, [rec('a', { body: 'In `src/gone.js` and `src/here.js`.' })]);
  const changes = commits([
    ['src/gone.js', '2026-11-10T08:00:00.000Z'],
    ['src/here.js', '2026-11-10T08:00:00.000Z'],
  ]);

  assert.deepEqual(s.list({ changes }).items[0].flags, [
    { kind: 'anchor', missing: ['src/gone.js'] },
    { kind: 'changed', files: ['src/here.js'], last: '2026-11-10' },
  ]);
});

test('changed ranks after anchor and before stale, and counts toward the hub number', (t) => {
  const s = setup(t, [
    rec('a-stale', { created: '2026-01-01' }),
    rec('b-changed', { body: 'See `src/here.js`.' }),
    rec('c-anchor', { body: 'In `src/gone.js`.' }),
    rec('d-quiet', { type: 'decision', created: '2026-08-01' }),
  ]);
  const changes = commits([['src/here.js', '2026-11-10T08:00:00.000Z']]);

  const res = s.list({ changes, events: readsFrom(90) });

  // 'failing' (God Mode brief outcomes) sits right after 'expired'.
  assert.deepEqual(FLAG_ORDER, ['disputed', 'checked', 'anchor', 'changed', 'expired', 'failing', 'stale', 'unopened']);
  assert.equal(LOW_FLAGS.includes('changed'), false);
  assert.deepEqual(res.items.map((i) => i.id), ['c-anchor', 'b-changed', 'a-stale', 'd-quiet']);
  assert.equal(res.urgent, 3);
});

// ---- expiry ---------------------------------------------------------------------

test('a confirmed memory expires once created + expires_after_days lies before today', () => {
  // TODAY is 2026-11-11: 2026-11-01 + 9 days = 2026-11-10, before today.
  assert.equal(expiredOn(rec('a', { expires_after_days: 9 }), TODAY), '2026-11-10');
  // 2026-11-01 + 10 days = today: not before it yet.
  assert.equal(expiredOn(rec('a', { expires_after_days: 10 }), TODAY), null);
  assert.equal(expiredOn(rec('a'), TODAY), null, 'no expiry, no flag');
  assert.equal(expiredOn(rec('a', { expires_after_days: 1, confidence: 'observed' }), TODAY), null, 'only confirmed memories');
});

test('the expiry counts from last_verified when it is newer than created', () => {
  assert.equal(expiredOn(rec('a', { expires_after_days: 5, last_verified: '2026-11-08' }), TODAY), null);
  assert.equal(expiredOn(rec('a', { expires_after_days: 5, last_verified: '2026-11-05' }), TODAY), '2026-11-10');
  // An older last_verified (a hand edit) does not move the start back.
  assert.equal(expiredOn(rec('a', { expires_after_days: 9, last_verified: '2026-10-01' }), TODAY), '2026-11-10');
});

test('an expired memory is flagged with its expires_when, ranked after changed and before stale', (t) => {
  const s = setup(t, [
    rec('a-stale', { created: '2026-01-01' }),
    rec('b-expired', { created: '2026-10-01', expires_after_days: 30, expires_when: 'until the v2 release ships' }),
    rec('c-changed', { body: 'See `src/here.js`.' }),
    rec('d-fresh', { expires_after_days: 30 }),
  ]);
  const changes = new Map([['src/here.js', '2026-11-10T08:00:00.000Z']]);

  const res = s.list({ changes: { [PROJECT]: changes } });

  assert.deepEqual(res.items.map((i) => i.id), ['c-changed', 'b-expired', 'a-stale']);
  assert.deepEqual(res.items[1].flags, [{ kind: 'expired', on: '2026-10-31', when: 'until the v2 release ships' }]);
  assert.equal(res.urgent, 3, 'expired counts toward the hub number');
});

test('an expired flag without expires_when carries no when', (t) => {
  const s = setup(t, [rec('a', { created: '2026-10-01', expires_after_days: 3 })]);
  assert.deepEqual(s.list().items[0].flags, [{ kind: 'expired', on: '2026-10-04' }]);
});

test('Keep (still true) on an expired memory clears the expiry fields and moves last_verified', (t) => {
  const s = setup(t, [rec('a', { created: '2026-10-01', expires_after_days: 3, expires_when: 'until the fix ships' })]);

  assert.deepEqual(verify(s.dir, key('a'), TODAY, { log: s.log }), { ok: true, key: key('a') });

  const stored = s.stored()[key('a')];
  assert.equal(stored.last_verified, TODAY);
  assert.equal(stored.expires_after_days, undefined);
  assert.equal(stored.expires_when, undefined);
  assert.equal(s.list().total, 0);
});

test('Keep on a memory whose expiry has not run out keeps the expiry fields', (t) => {
  const s = setup(t, [rec('a', { created: '2026-01-01', expires_after_days: 365, expires_when: 'until the fix ships' })]);

  verify(s.dir, key('a'), TODAY, { log: s.log });

  const stored = s.stored()[key('a')];
  assert.equal(stored.expires_after_days, 365);
  assert.equal(stored.expires_when, 'until the fix ships');
});

test('a check that says it holds only moves the date: the expiry starts over', (t) => {
  const s = setup(t, [rec('a', { created: '2026-10-01', expires_after_days: 3 })]);

  verify(s.dir, key('a'), TODAY, { log: s.log, by: 'check' });

  const stored = s.stored()[key('a')];
  assert.equal(stored.last_verified, TODAY);
  assert.equal(stored.expires_after_days, 3);
  assert.equal(s.list().total, 0);
});

// ---- God Mode brief outcomes ('failing') ------------------------------------------

/** A brief-outcome line of package `pkgId` in run `runId`, `daysAgo` days before NOW. */
const outcome = (keys, outcomeName, { runId = 'r1', pkgId = 'p1', daysAgo = 1 } = {}) => ({
  at: NOW - daysAgo * 86400000,
  ev: 'brief-outcome',
  project: PROJECT,
  runId,
  pkgId,
  keys,
  outcome: outcomeName,
});

test('a memory in three failed or stalled packages and no clean one is flagged failing, right after expired', (t) => {
  const s = setup(t, [rec('bad'), rec('mixed'), rec('fine')]);
  const events = [
    outcome([key('bad'), key('mixed')], 'failed', { pkgId: 'p1' }),
    outcome([key('bad'), key('mixed')], 'stalled', { pkgId: 'p2' }),
    outcome([key('bad'), key('mixed'), key('fine')], 'failed', { pkgId: 'p3', runId: 'r2' }),
    outcome([key('mixed'), key('fine')], 'clean', { pkgId: 'p4', runId: 'r2' }),
    outcome([key('bad')], 'retried', { pkgId: 'p5', runId: 'r2' }),
  ];

  const res = s.list({ events });

  assert.deepEqual(res.items.map((i) => i.id), ['bad']);
  assert.deepEqual(res.items[0].flags, [{ kind: 'failing', failed: 2, stalled: 1, retried: 1, days: FAILING_BRIEF_DAYS }]);
  assert.equal(res.urgent, 1);
  assert.equal(FLAG_ORDER.indexOf('failing'), FLAG_ORDER.indexOf('expired') + 1);
  assert.equal(LOW_FLAGS.includes('failing'), false);
});

test('only the last 30 days count, and the latest line of a package replaces an earlier one', (t) => {
  const s = setup(t, [rec('old'), rec('recovered')]);
  const events = [
    outcome([key('old')], 'failed', { pkgId: 'p1', daysAgo: FAILING_BRIEF_DAYS + 2 }),
    outcome([key('old')], 'failed', { pkgId: 'p2' }),
    outcome([key('old')], 'stalled', { pkgId: 'p3' }),
    // A stalled package retried after the run settled, and then pushed clean.
    outcome([key('recovered')], 'stalled', { pkgId: 'p1', runId: 'r9', daysAgo: 3 }),
    outcome([key('recovered')], 'failed', { pkgId: 'p2', runId: 'r9' }),
    outcome([key('recovered')], 'failed', { pkgId: 'p3', runId: 'r9' }),
    outcome([key('recovered')], 'retried', { pkgId: 'p1', runId: 'r9', daysAgo: 0 }),
  ];

  assert.equal(MIN_FAILED_BRIEFS, 3);
  assert.equal(s.list({ events }).total, 0);
});

test('"still true" or a check that holds settles the flag; later failures flag it again', (t) => {
  const s = setup(t, [rec('a'), rec('b'), rec('c')]);
  const failures = (k) => [1, 2, 3].map((n) => outcome([key(k)], 'failed', { pkgId: `p${n}`, runId: `r${k}`, daysAgo: 5 }));
  const events = [
    ...failures('a'),
    ...failures('b'),
    ...failures('c'),
    { at: NOW - 2 * 86400000, ev: 'verified', key: key('a'), by: 'user' },
    { at: NOW - 2 * 86400000, ev: 'verified', key: key('b'), by: 'check' },
    // A session's own "it held" is not an answer.
    { at: NOW - 2 * 86400000, ev: 'verified', key: key('c'), by: 'tool' },
  ];

  assert.deepEqual(s.list({ events }).items.map((i) => i.id), ['c']);

  const later = [1, 2, 3].map((n) => outcome([key('a')], 'stalled', { pkgId: `q${n}`, runId: 'rlater', daysAgo: 1 }));
  assert.deepEqual(s.list({ events: [...events, ...later] }).items.map((i) => i.id), ['a', 'c']);
});

test('an unconfirmed, archived or superseded memory is never flagged failing', (t) => {
  const s = setup(t, [
    rec('waiting', { confidence: 'observed' }),
    rec('archived', { archived: '2026-11-01' }),
    rec('old-one'),
    rec('new-one', { supersedes: ['old-one'] }),
  ]);
  const keys = ['waiting', 'archived', 'old-one'].map(key);
  const events = [1, 2, 3].map((n) => outcome(keys, 'failed', { pkgId: `p${n}` }));

  assert.equal(s.list({ events }).total, 0);
});

test('a "still true" at the same moment as an outcome settles it; the window edges hold', (t) => {
  const s = setup(t, [rec('edge')]);
  const failures = [1, 2, 3].map((n) => outcome([key('edge')], 'failed', { pkgId: `p${n}`, daysAgo: 1 }));
  const settled = { at: failures[2].at, ev: 'verified', key: key('edge'), by: 'user' };
  assert.equal(s.list({ events: [...failures, settled] }).total, 0);

  // Exactly at the window start still counts; one millisecond older does not.
  const endOfToday = Date.parse(TODAY) + 86400000;
  const windowStart = endOfToday - FAILING_BRIEF_DAYS * 86400000;
  const edge = (at, pkgId) => ({ ...failures[0], at, pkgId });
  assert.equal(s.list({ events: [edge(windowStart, 'q1'), edge(windowStart, 'q2'), edge(windowStart, 'q3')] }).total, 1);
  assert.equal(s.list({ events: [edge(windowStart - 1, 'q1'), edge(windowStart, 'q2'), edge(windowStart, 'q3')] }).total, 0);
});

// ---- disputes from the other PCs (src/memorysignals.js) ----------------------------

test('another PC open dispute puts a memory on the list, marked with its machine', (t) => {
  const s = setup(t, [rec('remote-wrong'), rec('fine')]);
  const peers = [{ machine: 'pc-b', at: NOW, rejected: [], disputes: [{ key: key('remote-wrong'), note: 'flag renamed', at: NOW - 1000 }], reads: {}, settled: {} }];

  const { items } = s.list({ peers });

  assert.deepEqual(
    items.map((i) => [i.id, i.flags]),
    [['remote-wrong', [{ kind: 'disputed', at: NOW - 1000, note: 'flag renamed', machine: 'pc-b' }]]],
  );
});

test('a cross-PC dispute clears when the memory is verified on this PC or the other, or retired', (t) => {
  const s = setup(t, [rec('here'), rec('there'), rec('gone')]);
  const dispute = (id) => ({ key: key(id), note: 'wrong', at: NOW - 1000 });
  const peers = (settled = {}) => [{ machine: 'pc-b', at: NOW, rejected: [], disputes: [dispute('here'), dispute('there'), dispute('gone')], reads: {}, settled }];
  assert.equal(s.list({ peers: peers() }).items.length, 3);

  // "Still true" on this PC, after the report.
  assert.deepEqual(verify(s.dir, key('here'), TODAY, { log: s.log, roots: {} }), { ok: true, key: key('here') });
  // "Still true" on the other PC: its signals carry the settle.
  const settledThere = { [key('there')]: NOW - 500 };
  // Retired here: the file is gone on every PC.
  assert.deepEqual(retire(s.dir, key('gone'), { log: s.log }), { ok: true, key: key('gone') });

  assert.deepEqual(s.list({ peers: peers(settledThere) }).items, []);
  // A settle older than the report does not clear it.
  assert.deepEqual(
    s.list({ peers: peers({ [key('there')]: NOW - 2000 }) }).items.map((i) => i.id),
    ['there'],
  );
});

test('the review list reads the registered peer source when no peers are passed', (t) => {
  const { setPeerSource } = require('../src/memorysignals.js');
  t.after(() => setPeerSource(null));
  const s = setup(t, [rec('via-source')]);
  setPeerSource(() => [{ machine: 'pc-c', at: NOW, rejected: [], disputes: [{ key: key('via-source'), note: 'n', at: NOW - 1 }], reads: {}, settled: {} }]);
  assert.deepEqual(
    s.list().items.map((i) => i.flags[0].machine),
    ['pc-c'],
  );
});
