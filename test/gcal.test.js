// ============================================================================
// LunaCore - Google Calendar API client tests (src/gcal.js)
// ----------------------------------------------------------------------------
// No network, no browser, no keychain: fetch, openExternal and safeStorage are
// injected, and the client/token files live in a temp dir. The one real
// socket is the loopback redirect server, bound to 127.0.0.1 on a free port.
// ============================================================================

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const gcal = require('../src/gcal.js');

const CATS = [{ id: 'work', label: 'Work', colorId: '9', color: '#5484ed' }];

/** "Encrypts" by prefixing - enough to prove the round trip goes through it. */
const fakeStorage = {
  isEncryptionAvailable: () => true,
  encryptString: (text) => Buffer.from(`enc:${text}`),
  decryptString: (buf) => buf.toString().replace(/^enc:/, ''),
};

function tempFiles({ refreshToken } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gcal-test-'));
  const clientPath = path.join(dir, 'client.json');
  const tokenPath = path.join(dir, 'token.json');
  fs.writeFileSync(
    clientPath,
    JSON.stringify({ installed: { client_id: 'c.apps.googleusercontent.com', client_secret: 'sec' } })
  );
  if (refreshToken) {
    fs.writeFileSync(tokenPath, JSON.stringify({ v: 1, enc: Buffer.from(`enc:${refreshToken}`).toString('base64') }));
  }
  return { clientPath, tokenPath };
}

const json = (body, status = 200) => ({ ok: status < 400, status, json: async () => body });

test("parseClientFile accepts Google's Desktop client JSON and rejects junk", () => {
  const ok = { installed: { client_id: '123-abc.apps.googleusercontent.com', client_secret: 'GOCSPX-x' } };
  assert.deepEqual(gcal.parseClientFile(ok), {
    clientId: '123-abc.apps.googleusercontent.com',
    clientSecret: 'GOCSPX-x',
  });
  assert.equal(gcal.parseClientFile({ installed: { client_id: 'evil.example.com', client_secret: 'x' } }), null);
  assert.equal(gcal.parseClientFile({ installed: { client_id: '1.apps.googleusercontent.com' } }), null);
  assert.equal(gcal.parseClientFile(null), null);
});

test('auth URL asks for calendar-list read + event edit scopes, offline access and a PKCE S256 challenge', () => {
  const url = new URL(
    gcal.buildAuthUrl({
      clientId: 'c.apps.googleusercontent.com',
      redirectUri: 'http://127.0.0.1:5555',
      state: 's',
      challenge: 'ch',
    })
  );
  assert.equal(url.origin, 'https://accounts.google.com');
  assert.deepEqual(url.searchParams.get('scope').split(' '), [
    'https://www.googleapis.com/auth/calendar.readonly',
    'https://www.googleapis.com/auth/calendar.events',
  ]);
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(url.searchParams.get('access_type'), 'offline');
  assert.equal(url.searchParams.get('redirect_uri'), 'http://127.0.0.1:5555');
});

test('normalizeEvent: all-day vs timed, category from colorId, calendar name and colour', () => {
  const cal = { name: 'Praca', color: '#5484ed' };
  const timed = gcal.normalizeEvent(
    {
      id: 'a1',
      summary: 'Standup',
      colorId: '9',
      start: { dateTime: '2026-10-08T09:30:00+02:00' },
      end: { dateTime: '2026-10-08T10:00:00+02:00' },
    },
    cal,
    CATS
  );
  assert.deepEqual([timed.allDay, timed.category, timed.calendar, timed.color], [false, 'work', 'Praca', '#5484ed']);
  const allDay = gcal.normalizeEvent({ id: 'b', start: { date: '2026-10-10' }, end: { date: '2026-10-12' } }, cal, CATS);
  assert.deepEqual([allDay.allDay, allDay.start, allDay.end, allDay.title], [true, '2026-10-10', '2026-10-12', '(no title)']);
});

test('normalizeEvent drops cancelled, declined and unparseable events', () => {
  const cal = { name: 'x', color: null };
  assert.equal(gcal.normalizeEvent({ status: 'cancelled', start: { date: '2026-10-10' } }, cal, CATS), null);
  const declined = { start: { date: '2026-10-10' }, attendees: [{ self: true, responseStatus: 'declined' }] };
  assert.equal(gcal.normalizeEvent(declined, cal, CATS), null);
  assert.equal(gcal.normalizeEvent({ start: { dateTime: 'soon' } }, cal, CATS), null);
});

test('visibleCalendars keeps the ticked ones and validates the colour', () => {
  const cals = gcal.visibleCalendars([
    { id: 'me@gmail.com', primary: true, summary: 'me' },
    { id: 'work@group', selected: true, summary: 'Praca', backgroundColor: '#123456' },
    { id: 'hidden@group', summary: 'Hidden' },
    { id: 'x@group', selected: true, summary: 'X', backgroundColor: 'red;}' },
  ]);
  assert.deepEqual(cals.map((c) => c.name), ['me', 'Praca', 'X']);
  assert.equal(cals[1].color, '#123456');
  assert.equal(cals[2].color, null);
});

test('mergeEvents keeps one copy of an invite seen in two calendars, sorted', () => {
  const ev = (uid, start, calendar) => ({ uid, start, end: start, allDay: false, calendar });
  const merged = gcal.mergeEvents([
    [ev('u1', '2026-10-09T10:00:00Z', 'me'), ev('u2', '2026-10-08T10:00:00Z', 'me')],
    [ev('u1', '2026-10-09T10:00:00Z', 'Praca')],
  ]);
  assert.deepEqual(merged.map((e) => e.start), ['2026-10-08T10:00:00Z', '2026-10-09T10:00:00Z']);
  assert.equal('uid' in merged[0], false);
});

test('listEvents refreshes the access token and reads every visible calendar', async () => {
  const files = tempFiles({ refreshToken: 'refresh-1' });
  const seen = [];
  const fetchImpl = async (url, opts = {}) => {
    const u = String(url);
    seen.push({ url: u, opts });
    if (u.startsWith('https://oauth2.googleapis.com/token')) {
      assert.match(opts.body, /refresh_token=refresh-1/);
      return json({ access_token: 'acc', expires_in: 3600 });
    }
    if (u.includes('/users/me/calendarList')) {
      return json({
        items: [
          { id: 'me@gmail.com', primary: true, summary: 'me' },
          { id: 'work@group', selected: true, summary: 'Praca' },
        ],
      });
    }
    const id = decodeURIComponent(u.split('/calendars/')[1].split('/events')[0]);
    return json({ items: [{ id: `${id[0]}1`, iCalUID: id, start: { date: '2026-10-10' }, end: { date: '2026-10-11' } }] });
  };
  const client = gcal.createGcal({ fetchImpl, safeStorage: fakeStorage, ...files });
  assert.deepEqual(client.status(), { configured: true, connected: true });
  const { events } = await client.listEvents({
    fromIso: '2026-10-01T00:00:00+02:00',
    toIso: '2026-11-01T00:00:00+01:00',
    categories: CATS,
  });
  assert.deepEqual(events.map((e) => e.calendar).sort(), ['Praca', 'me']);
  const eventCall = seen.find((c) => c.url.includes('/events?'));
  assert.equal(eventCall.opts.headers.Authorization, 'Bearer acc');
  assert.match(eventCall.url, /singleEvents=true/);
  // One token refresh serves every calendar request.
  assert.equal(seen.filter((c) => c.url.startsWith('https://oauth2')).length, 1);
});

/** A client over three ticked calendars; `answer(id)` gives each one's events reply. */
function threeCalendars(t, answer) {
  const warned = [];
  t.mock.method(console, 'warn', (line) => warned.push(line));
  const fetchImpl = async (url) => {
    const u = String(url);
    if (u.startsWith('https://oauth2.googleapis.com/token')) return json({ access_token: 'acc', expires_in: 3600 });
    if (u.includes('/users/me/calendarList')) {
      return json({ items: ['me', 'shared', 'work'].map((id) => ({ id: `${id}@group`, selected: true, summary: id })) });
    }
    return answer(decodeURIComponent(u.split('/calendars/')[1].split('/events')[0]).split('@')[0]);
  };
  const client = gcal.createGcal({ fetchImpl, safeStorage: fakeStorage, ...tempFiles({ refreshToken: 'r' }) });
  return { client, warned, list: () => client.listEvents({ fromIso: 'a', toIso: 'b', categories: [] }) };
}
const oneEvent = (id) => json({ items: [{ id: `${id}1`, iCalUID: id, start: { date: '2026-10-10' }, end: { date: '2026-10-11' } }] });

test('listEvents: one calendar that cannot be read leaves the others in the agenda, and is named in the log', async (t) => {
  const { list, warned } = threeCalendars(t, (id) => (id === 'shared' ? json({ error: { message: 'Not Found' } }, 404) : oneEvent(id)));
  const { events, unread } = await list();
  assert.deepEqual(events.map((e) => e.calendar).sort(), ['me', 'work']);
  assert.deepEqual(unread, ['shared']);
  assert.equal(warned.length, 1);
  assert.match(warned[0], /shared.*HTTP 404/);
});

test('listEvents: with every calendar failing the error is reported, not an empty agenda', async (t) => {
  const { list } = threeCalendars(t, () => json({}, 500));
  await assert.rejects(list(), { reason: 'gcal-failed' });
});

test('listEvents: a grant Google no longer accepts is an auth error, never a half-empty agenda', async (t) => {
  const { list, client } = threeCalendars(t, (id) => (id === 'work' ? json({ error: 'invalid_grant' }, 401) : oneEvent(id)));
  await assert.rejects(list(), { reason: 'gcal-auth' });
  assert.equal(client.status().connected, false);
});

test('a revoked refresh token is forgotten and reported as gcal-auth', async () => {
  const files = tempFiles({ refreshToken: 'dead' });
  const fetchImpl = async () => json({ error: 'invalid_grant' }, 400);
  const client = gcal.createGcal({ fetchImpl, safeStorage: fakeStorage, ...files });
  await assert.rejects(client.listEvents({ fromIso: 'a', toIso: 'b', categories: [] }), { reason: 'gcal-auth' });
  assert.equal(fs.existsSync(files.tokenPath), false);
  assert.equal(client.status().connected, false);
});

test('a 403 without invalid_grant fails with gcal-failed and keeps credentials', async () => {
  const files = tempFiles({ refreshToken: 'refresh-1' });
  let callCount = 0;
  const fetchImpl = async (url) => {
    if (String(url).startsWith('https://oauth2.googleapis.com/token')) {
      return json({ access_token: 'acc', expires_in: 3600 });
    }
    // Simulate a 403 without error body (like Google sometimes returns for transient issues)
    callCount++;
    return json({}, 403);
  };
  const client = gcal.createGcal({ fetchImpl, safeStorage: fakeStorage, ...files });
  await assert.rejects(client.listEvents({ fromIso: 'a', toIso: 'b', categories: [] }), { reason: 'gcal-failed' });
  // Token file should persist since this is not an explicit invalid_grant
  assert.equal(fs.existsSync(files.tokenPath), true);
  assert.equal(callCount, 1); // Only one API call made
  assert.equal(client.status().connected, true);
});

test('no client file -> gcal-no-client, before any network call', async () => {
  let fetched = false;
  const missing = path.join(os.tmpdir(), `no-such-gcal-${process.pid}`);
  const client = gcal.createGcal({
    fetchImpl: async () => {
      fetched = true;
    },
    safeStorage: fakeStorage,
    clientPath: `${missing}-client.json`,
    tokenPath: `${missing}-token.json`,
  });
  await assert.rejects(client.connect(), { reason: 'gcal-no-client' });
  await assert.rejects(client.listEvents({ fromIso: 'a', toIso: 'b', categories: [] }), { reason: 'gcal-no-client' });
  assert.equal(fetched, false);
});

test('connect: PKCE code exchange via the loopback redirect, token stored encrypted', async () => {
  const files = tempFiles();
  let tokenBody = '';
  const fetchImpl = async (url, opts) => {
    tokenBody = opts.body;
    return json({ refresh_token: 'r-new', access_token: 'a', expires_in: 3600 });
  };
  const openExternal = async (authUrl) => {
    const u = new URL(authUrl);
    const redirect = u.searchParams.get('redirect_uri');
    assert.match(redirect, /^http:\/\/127\.0\.0\.1:\d+$/);
    // A request with the wrong state is not the redirect.
    assert.equal((await fetch(`${redirect}/?code=evil&state=wrong`)).status, 404);
    const ok = await fetch(`${redirect}/?code=good-code&state=${u.searchParams.get('state')}`);
    assert.equal(ok.status, 200);
  };
  const client = gcal.createGcal({ fetchImpl, openExternal, safeStorage: fakeStorage, ...files });
  await client.connect();
  assert.match(tokenBody, /code=good-code/);
  assert.match(tokenBody, /code_verifier=[A-Za-z0-9_-]{43,}/);
  assert.doesNotMatch(tokenBody, /evil/);
  const stored = JSON.parse(fs.readFileSync(files.tokenPath, 'utf8'));
  assert.equal(Buffer.from(stored.enc, 'base64').toString(), 'enc:r-new');
  assert.equal(client.status().connected, true);
});

test('connect: the user declining consent rejects with gcal-denied', async () => {
  const files = tempFiles();
  const openExternal = async (authUrl) => {
    const u = new URL(authUrl);
    await fetch(`${u.searchParams.get('redirect_uri')}/?error=access_denied&state=${u.searchParams.get('state')}`);
  };
  const client = gcal.createGcal({ fetchImpl: async () => json({}), openExternal, safeStorage: fakeStorage, ...files });
  await assert.rejects(client.connect(), { reason: 'gcal-denied' });
  assert.equal(client.status().connected, false);
});

test('importClient copies only id + secret from a Desktop client file; junk and oversized files are refused', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gcal-import-'));
  const clientPath = path.join(dir, 'google-oauth.local.json');
  const client = gcal.createGcal({ clientPath, tokenPath: path.join(dir, 't.json'), safeStorage: fakeStorage });
  assert.equal(client.status().configured, false);

  const src = path.join(dir, 'client_secret_123.json');
  fs.writeFileSync(
    src,
    JSON.stringify({
      installed: { client_id: '123-abc.apps.googleusercontent.com', client_secret: 'GOCSPX-x', project_id: 'p', redirect_uris: ['http://localhost'] },
    })
  );
  client.importClient(src);
  assert.equal(client.status().configured, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(clientPath, 'utf8')), {
    installed: { client_id: '123-abc.apps.googleusercontent.com', client_secret: 'GOCSPX-x' },
  });

  const bad = path.join(dir, 'web-client.json');
  fs.writeFileSync(bad, JSON.stringify({ web: { client_id: 'x', client_secret: 'y' } }));
  assert.throws(() => client.importClient(bad), { reason: 'gcal-bad-client' });
  const big = path.join(dir, 'big.json');
  fs.writeFileSync(big, ' '.repeat(70 * 1024));
  assert.throws(() => client.importClient(big), { reason: 'gcal-bad-client' });
  assert.throws(() => client.importClient(path.join(dir, 'missing.json')), { reason: 'gcal-bad-client' });
  // The good client is still in place after the refused imports.
  assert.equal(client.status().configured, true);
});

// ---- updateEvent (click-to-edit) ----------------------------------------------

/** A fake Google: one owned calendar, one read-only one; PATCH answers `patchReply`. */
function editableApi({ patchReply = null, patchStatus = 200 } = {}) {
  const seen = [];
  const fetchImpl = async (url, opts = {}) => {
    const u = String(url);
    seen.push({ url: u, opts });
    if (u.startsWith('https://oauth2')) return json({ access_token: 'acc', expires_in: 3600 });
    if (u.includes('/users/me/calendarList')) {
      return json({
        items: [
          { id: 'me@gmail.com', primary: true, summary: 'me', accessRole: 'owner' },
          { id: 'holidays@group', selected: true, summary: 'Holidays', accessRole: 'reader' },
        ],
      });
    }
    if (opts.method === 'PATCH') return json(patchReply, patchStatus);
    const mine = u.includes('/calendars/me%40gmail.com/');
    const items = mine
      ? [
          { id: 'own1', summary: 'Trackday', start: { dateTime: '2026-10-14T09:00:00+02:00' }, end: { dateTime: '2026-10-14T16:00:00+02:00' } },
          {
            id: 'invite1',
            summary: 'Their meeting',
            organizer: { email: 'boss@x.io' },
            start: { dateTime: '2026-10-14T11:00:00+02:00' },
            end: { dateTime: '2026-10-14T12:00:00+02:00' },
          },
        ]
      : [{ id: 'hol1', summary: 'Holiday', start: { date: '2026-10-15' }, end: { date: '2026-10-16' } }];
    return json({ items });
  };
  return { fetchImpl, seen };
}

const RANGE = { fromIso: '2026-10-13T00:00:00+02:00', toIso: '2026-10-20T00:00:00+02:00', categories: CATS };
const DRAFT = { title: 'Trackday', start: '2026-10-14T10:00:00+02:00', end: '2026-10-14T17:00:00+02:00', allDay: false, location: 'Tor Poznan' };

test('listEvents marks only own events in writable calendars as editable', async () => {
  const { fetchImpl } = editableApi();
  const client = gcal.createGcal({ fetchImpl, safeStorage: fakeStorage, ...tempFiles({ refreshToken: 'r' }) });
  const { events } = await client.listEvents(RANGE);
  const byId = Object.fromEntries(events.map((e) => [e.id, e.editable]));
  assert.deepEqual(byId, { own1: true, invite1: false, hol1: false });
});

test('updateEvent PATCHes the calendar main listed the event from, with only title/times/location', async () => {
  const reply = { id: 'own1', summary: 'Trackday', start: { dateTime: DRAFT.start }, end: { dateTime: DRAFT.end }, location: 'Tor Poznan' };
  const { fetchImpl, seen } = editableApi({ patchReply: reply });
  const client = gcal.createGcal({ fetchImpl, safeStorage: fakeStorage, ...tempFiles({ refreshToken: 'r' }) });
  await client.listEvents(RANGE);
  const { event } = await client.updateEvent('own1', DRAFT, CATS);
  const patch = seen.find((c) => c.opts.method === 'PATCH');
  assert.match(patch.url, /\/calendars\/me%40gmail\.com\/events\/own1\?/);
  assert.deepEqual(JSON.parse(patch.opts.body), {
    summary: 'Trackday',
    location: 'Tor Poznan',
    start: { dateTime: DRAFT.start },
    end: { dateTime: DRAFT.end },
  });
  assert.equal(patch.opts.headers['Content-Type'], 'application/json');
  assert.deepEqual([event.start, event.editable, 'uid' in event], [DRAFT.start, true, false]);
});

test('updateEvent refuses ids main never listed as editable, before any request', async () => {
  const { fetchImpl, seen } = editableApi();
  const client = gcal.createGcal({ fetchImpl, safeStorage: fakeStorage, ...tempFiles({ refreshToken: 'r' }) });
  await client.listEvents(RANGE);
  const before = seen.length;
  for (const id of ['invite1', 'hol1', 'never-seen', null]) {
    await assert.rejects(client.updateEvent(id, DRAFT, CATS), { reason: 'gcal-not-editable' }, String(id));
  }
  assert.equal(seen.length, before);
});

test('updateEvent refuses switching an event between all-day and timed', async () => {
  const { fetchImpl } = editableApi();
  const client = gcal.createGcal({ fetchImpl, safeStorage: fakeStorage, ...tempFiles({ refreshToken: 'r' }) });
  await client.listEvents(RANGE);
  await assert.rejects(client.updateEvent('own1', { ...DRAFT, allDay: true, start: '2026-10-14', end: '2026-10-15' }, CATS), {
    reason: 'bad-draft',
  });
});

test('a 403 for missing scope on PATCH is gcal-scope (reconnect), other 403s gcal-not-editable', async () => {
  const scopeBody = { error: { code: 403, message: 'Request had insufficient authentication scopes.', errors: [{ reason: 'insufficientPermissions' }] } };
  const files = tempFiles({ refreshToken: 'r' });
  const a = editableApi({ patchReply: scopeBody, patchStatus: 403 });
  const scoped = gcal.createGcal({ fetchImpl: a.fetchImpl, safeStorage: fakeStorage, ...files });
  await scoped.listEvents(RANGE);
  await assert.rejects(scoped.updateEvent('own1', DRAFT, CATS), { reason: 'gcal-scope' });
  assert.equal(fs.existsSync(files.tokenPath), true, 'a scope problem never drops the token');

  const b = editableApi({ patchReply: { error: { code: 403, errors: [{ reason: 'forbiddenForNonOrganizer' }] } }, patchStatus: 403 });
  const denied = gcal.createGcal({ fetchImpl: b.fetchImpl, safeStorage: fakeStorage, ...tempFiles({ refreshToken: 'r' }) });
  await denied.listEvents(RANGE);
  await assert.rejects(denied.updateEvent('own1', DRAFT, CATS), { reason: 'gcal-not-editable' });
});

test('an id listed from two writable calendars is not editable (which copy is unknown)', async () => {
  const fetchImpl = async (url, opts = {}) => {
    const u = String(url);
    if (u.startsWith('https://oauth2')) return json({ access_token: 'acc', expires_in: 3600 });
    if (u.includes('/users/me/calendarList')) {
      return json({
        items: [
          { id: 'me@gmail.com', primary: true, summary: 'me', accessRole: 'owner' },
          { id: 'team@group', selected: true, summary: 'Team', accessRole: 'writer' },
        ],
      });
    }
    return json({ items: [{ id: 'dup', start: { dateTime: DRAFT.start }, end: { dateTime: DRAFT.end } }] });
  };
  const client = gcal.createGcal({ fetchImpl, safeStorage: fakeStorage, ...tempFiles({ refreshToken: 'r' }) });
  await client.listEvents(RANGE);
  await assert.rejects(client.updateEvent('dup', DRAFT, CATS), { reason: 'gcal-not-editable' });
});

// ---- listCalendars / createEvent (quick add with a calendar picker) ----------

test('listCalendars: writable calendars only, primary first, keyed by a hash (never the id)', async () => {
  const { fetchImpl } = editableApi();
  const client = gcal.createGcal({ fetchImpl, safeStorage: fakeStorage, ...tempFiles({ refreshToken: 'r' }) });
  const cals = await client.listCalendars();
  assert.deepEqual(cals.map((c) => [c.name, c.primary]), [['me', true]]);
  assert.match(cals[0].key, /^[0-9a-f]{16}$/);
  assert.ok(!JSON.stringify(cals).includes('@'), 'no calendar id (an email) leaves gcal');
});

test('createEvent POSTs to the calendar behind the key, category as colour; an unknown key is refused', async () => {
  const seen = [];
  const base = editableApi();
  const fetchImpl = async (url, opts = {}) => {
    seen.push({ url: String(url), opts });
    if (opts.method === 'POST' && String(url).includes('/events')) {
      return json({ id: 'n1', summary: 'Trackday', start: { date: '2026-10-25' }, end: { date: '2026-10-26' }, location: 'Tor Kielce' });
    }
    return base.fetchImpl(url, opts);
  };
  const client = gcal.createGcal({ fetchImpl, safeStorage: fakeStorage, ...tempFiles({ refreshToken: 'r' }) });
  const [me] = await client.listCalendars();
  const draft = { title: 'Trackday', start: '2026-10-25', end: '2026-10-26', allDay: true, location: 'Tor Kielce', description: '', category: 'work' };
  const { event } = await client.createEvent(me.key, draft, CATS);
  const post = seen.find((c) => c.opts.method === 'POST' && c.url.includes('/events'));
  assert.ok(post.url.includes('/calendars/me%40gmail.com/events?'));
  assert.deepEqual(JSON.parse(post.opts.body), {
    summary: 'Trackday',
    start: { date: '2026-10-25' },
    end: { date: '2026-10-26' },
    location: 'Tor Kielce',
    colorId: '9',
  });
  assert.deepEqual([event.id, event.editable], ['n1', true]);
  await assert.rejects(client.createEvent('0000000000000000', draft, CATS), { reason: 'gcal-not-editable' });
});

test('an email-address calendar name never leaves gcal (primary is named after the account)', () => {
  const cals = gcal.visibleCalendars([
    { id: 'me@gmail.com', primary: true, summary: 'me@gmail.com', accessRole: 'owner' },
    { id: 'x@group.calendar.google.com', selected: true, accessRole: 'owner' },
    { id: 't@group.calendar.google.com', selected: true, summary: 'Trackdays', accessRole: 'owner' },
  ]);
  assert.deepEqual(cals.map((c) => c.name), ['', '', 'Trackdays']);
});
