// ============================================================================
// LunaCore - Gmail inbox client tests (src/gmailinbox.js)
// ----------------------------------------------------------------------------
// fetch and safeStorage are fakes; the token file lives in a temp dir.
// ============================================================================

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createGmailInbox, normalizeThread, failureOf, TOKEN_FILE, MAX_THREADS } = require('../src/gmailinbox.js');

const fakeStorage = {
  isEncryptionAvailable: () => true,
  encryptString: (text) => Buffer.from(`enc:${text}`),
  decryptString: (buf) => buf.toString().replace(/^enc:/, ''),
};
const json = (body, status = 200) => ({ ok: status < 400, status, json: async () => body });

/** A connected grant on disk: client file + an encrypted refresh token. */
function connectedFiles() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gmail-inbox-test-'));
  const clientPath = path.join(dir, 'client.json');
  fs.writeFileSync(clientPath, JSON.stringify({ installed: { client_id: 'c.apps.googleusercontent.com', client_secret: 'sec' } }));
  const tokenPath = path.join(dir, TOKEN_FILE);
  const enc = fakeStorage.encryptString(JSON.stringify({ refreshToken: 'rt', email: 'me@example.com' })).toString('base64');
  fs.writeFileSync(tokenPath, JSON.stringify({ v: 1, enc }));
  return { clientPath, tokenPath };
}

const meta = (id, from, subject) => ({
  id,
  messages: [
    { snippet: 'first', payload: { headers: [{ name: 'Subject', value: subject }, { name: 'From', value: 'old@x' }] } },
    { snippet: 'Hi &amp; &lt;b&gt; &#39;x&#39;', payload: { headers: [{ name: 'From', value: from }, { name: 'Date', value: 'Mon' }] } },
  ],
});

test('normalizeThread: subject from the first message, sender and snippet from the newest', () => {
  const row = normalizeThread(meta('abc123', 'Shop <s@x>', 'Sale\r\nBcc: y'));
  assert.deepEqual(row, { threadId: 'abc123', from: 'Shop <s@x>', subject: 'Sale Bcc: y', date: 'Mon', snippet: "Hi & <b> 'x'", messages: 2 });
  assert.equal(normalizeThread({ id: '../evil' }), null);
  assert.equal(normalizeThread(null), null);
});

test('failureOf: typed reasons, a disabled Gmail API gets its own', () => {
  assert.equal(failureOf(401, {}), 'gmail-auth');
  assert.equal(failureOf(404, {}), 'gmail-gone');
  assert.equal(failureOf(429, {}), 'rate-limited');
  assert.equal(failureOf(403, { error: { errors: [{ reason: 'accessNotConfigured' }] } }), 'gmail-api-disabled');
  assert.equal(failureOf(403, { error: { message: 'Gmail API has not been used in project 1' } }), 'gmail-api-disabled');
  assert.equal(failureOf(403, { error: { errors: [{ reason: 'insufficientPermissions' }] } }), 'gmail-scope');
  assert.equal(failureOf(500, {}), 'gmail-failed');
});

test('listInbox: one list call, metadata only, vanished threads skipped, capped', async () => {
  const seen = [];
  const fetchImpl = async (url, opts) => {
    seen.push({ url, method: opts.method });
    if (url.startsWith('https://oauth2.googleapis.com/token')) return json({ access_token: 'at', expires_in: 3600 });
    assert.equal(opts.headers.Authorization, 'Bearer at');
    const u = new URL(url);
    if (u.pathname.endsWith('/threads')) {
      assert.equal(u.searchParams.get('q'), 'in:inbox');
      assert.equal(u.searchParams.get('maxResults'), String(MAX_THREADS));
      return json({ threads: [{ id: 'a1' }, { id: 'gone1' }, { id: '../bad' }, { id: 'b2' }] });
    }
    assert.equal(u.searchParams.get('format'), 'metadata');
    if (u.pathname.endsWith('/gone1')) return json({}, 404);
    const id = u.pathname.split('/').pop();
    return json(meta(id, `${id}@x`, `subj ${id}`));
  };
  const inbox = createGmailInbox({ ...connectedFiles(), fetchImpl, safeStorage: fakeStorage });
  assert.equal(inbox.status().connected, true);
  const rows = await inbox.listInbox({ query: 'in:inbox', max: 9999 });
  assert.deepEqual(rows.map((r) => r.threadId), ['a1', 'b2']);
  assert.equal(seen.filter((c) => c.method !== 'GET' && !c.url.includes('oauth2')).length, 0);
});

test('listInbox: a disabled API fails with its reason', async () => {
  const fetchImpl = async (url) =>
    url.includes('oauth2') ? json({ access_token: 'at', expires_in: 3600 }) : json({ error: { errors: [{ reason: 'accessNotConfigured' }] } }, 403);
  const inbox = createGmailInbox({ ...connectedFiles(), fetchImpl, safeStorage: fakeStorage });
  await assert.rejects(inbox.listInbox({ query: 'in:inbox', max: 5 }), (err) => err.reason === 'gmail-api-disabled');
});

test('trashThread: POSTs to the trash endpoint only, refuses a bad id', async () => {
  const seen = [];
  const fetchImpl = async (url, opts) => {
    if (url.includes('oauth2')) return json({ access_token: 'at', expires_in: 3600 });
    seen.push(`${opts.method} ${new URL(url).pathname}`);
    return json({});
  };
  const inbox = createGmailInbox({ ...connectedFiles(), fetchImpl, safeStorage: fakeStorage });
  await inbox.trashThread('abc123');
  assert.deepEqual(seen, ['POST /gmail/v1/users/me/threads/abc123/trash']);
  await assert.rejects(inbox.trashThread('../x'), (err) => err.reason === 'gmail-failed');
  assert.equal(seen.length, 1);
});

test('not connected: no token -> gmail-not-connected before any API call', async () => {
  const f = connectedFiles();
  fs.rmSync(f.tokenPath);
  let calls = 0;
  const inbox = createGmailInbox({
    ...f,
    fetchImpl: async () => {
      calls += 1;
      return json({});
    },
    safeStorage: fakeStorage,
  });
  assert.equal(inbox.status().connected, false);
  await assert.rejects(inbox.listInbox({ query: 'in:inbox', max: 5 }), (err) => err.reason === 'gmail-not-connected');
  assert.equal(calls, 0);
});
