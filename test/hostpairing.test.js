// ============================================================================
// LunaCore - passkey pairing on the host (src/hostpairing.js)
// ----------------------------------------------------------------------------
// A fake supabase-js client over an in-memory host_pairings table plays the
// phone's side of the commit-reveal. Covered: the key lands in
// host-keys.local.json only after the dialog confirms, both sides derive the
// same code (the phone's WebCrypto path included), a reveal that doesn't match
// the commitment or a key swapped after the challenge never reaches the
// dialog, and "Forget all phones" empties the file and ends live grants.
// ============================================================================

'use strict';

const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const pairing = require('../src/hostpairing');
const canon = require('../src/hostcanon');
const { createHostAuth, REASONS } = require('../src/hostauth');

const { createHostPairing, commitmentOf, pairingCodeFor, readPairedKeys, hasPairedPhone, forgetAll, addKey, parseRequest } = pairing;

const HOST = 'KT-PC-LLM';
const NOW = Date.UTC(2026, 9, 21, 12);
const RP_ID = 'phone.example';
const b64u = (buf) => Buffer.from(buf).toString('base64url');
const sha256 = (data) => crypto.createHash('sha256').update(data).digest();

let dir;
let keysPath;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hostpairing-'));
  keysPath = path.join(dir, 'host-keys.local.json');
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

/** Just enough of supabase-js for host_pairings. */
function fakeClient(table = []) {
  function query() {
    const q = { op: 'select', patch: null, returning: false, filters: [] };
    const match = (r) => q.filters.every((f) => f(r));
    const run = () => {
      const hits = table.filter(match).sort(q.order || (() => 0)).slice(0, q.limit);
      if (q.op === 'update') {
        hits.forEach((r) => Object.assign(r, q.patch));
        return { data: q.returning ? hits.map((r) => ({ id: r.id })) : null, error: null };
      }
      return { data: hits.map((r) => ({ ...r })), error: null };
    };
    const api = {
      select() {
        if (q.op === 'update') q.returning = true;
        return api;
      },
      update(patch) {
        q.op = 'update';
        q.patch = patch;
        return api;
      },
      eq(c, v) {
        q.filters.push((r) => r[c] === v);
        return api;
      },
      is(c, v) {
        q.filters.push((r) => (r[c] ?? null) === v);
        return api;
      },
      gt(c, v) {
        q.filters.push((r) => r[c] > v);
        return api;
      },
      order(c, { ascending }) {
        q.order = (a, b) => (ascending ? 1 : -1) * (Date.parse(a[c]) - Date.parse(b[c]));
        return api;
      },
      limit(n) {
        q.limit = n;
        return api;
      },
      then: (res, rej) => Promise.resolve().then(run).then(res, rej),
    };
    return api;
  }
  return { table, from: () => query() };
}

/** The phone: a passkey, a secret nonce, the committed request row. */
function makePhone(over = {}) {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const credentialId = b64u(crypto.randomBytes(16));
  const pub = b64u(publicKey.export({ type: 'spki', format: 'der' }));
  const phoneNonce = b64u(crypto.randomBytes(16));
  const row = {
    id: `p${crypto.randomBytes(4).toString('hex')}`,
    host: HOST,
    label: 'iPhone',
    credential_id: credentialId,
    public_key: pub,
    commitment: commitmentOf({ host: HOST, credentialId, publicKey: pub, phoneNonce }),
    host_nonce: null,
    phone_nonce: null,
    status: 'pending',
    created_at: new Date(NOW - 1000).toISOString(),
    ...over,
  };
  return { privateKey, credentialId, pub, phoneNonce, row };
}

function setup({ confirm = async () => true, rows = [], clock = () => NOW, hooks = {} } = {}) {
  const client = fakeClient(rows);
  const prompts = [];
  let paired = 0;
  const p = createHostPairing({
    client,
    host: HOST,
    keysPath,
    confirm: async (req) => {
      prompts.push(req);
      return confirm(req);
    },
    onPaired: () => paired++,
    now: clock,
    setTimer: () => 0,
    clearTimer: () => {},
    log: () => {},
    rpId: RP_ID,
    ...hooks,
  });
  return { client, prompts, p, paired: () => paired };
}

/** One full round: host challenges, phone reveals, host prompts. */
async function runPairing(env, phone) {
  env.p.open();
  await env.p.read();
  assert.ok(phone.row.host_nonce, 'the host challenged the request');
  phone.row.phone_nonce = phone.phoneNonce;
  await env.p.read();
}

test('the key is stored only after the dialog confirms', async () => {
  const phone = makePhone();
  const env = setup({ rows: [phone.row] });
  env.p.open();
  await env.p.read();
  assert.equal(hasPairedPhone(keysPath), false, 'nothing stored on the challenge');
  assert.equal(env.prompts.length, 0, 'no dialog before the reveal');
  phone.row.phone_nonce = phone.phoneNonce;
  await env.p.read();
  assert.equal(env.prompts.length, 1);
  const keys = readPairedKeys(keysPath);
  assert.equal(keys.length, 1);
  assert.equal(keys[0].credentialId, phone.credentialId);
  assert.equal(keys[0].publicKey, phone.pub);
  assert.equal(phone.row.status, 'confirmed');
  assert.equal(env.paired(), 1);
  assert.equal(env.p.isOpen(), false, 'the window closes once paired');
});

test('rejected in the dialog: no key, the row says rejected', async () => {
  const phone = makePhone();
  const env = setup({ rows: [phone.row], confirm: async () => false });
  await runPairing(env, phone);
  assert.equal(env.prompts.length, 1);
  assert.equal(fs.existsSync(keysPath), false);
  assert.equal(phone.row.status, 'rejected');
});

test('a dialog that throws counts as rejected', async () => {
  const phone = makePhone();
  const env = setup({ rows: [phone.row], confirm: async () => Promise.reject(new Error('no display')) });
  await runPairing(env, phone);
  assert.equal(fs.existsSync(keysPath), false);
  assert.equal(phone.row.status, 'rejected');
});

test('code derivation: host and phone (WebCrypto) show the same 6 digits', async () => {
  const phone = makePhone();
  const env = setup({ rows: [phone.row] });
  await runPairing(env, phone);
  const req = { host: HOST, credentialId: phone.credentialId, publicKey: phone.pub, hostNonce: phone.row.host_nonce, phoneNonce: phone.phoneNonce };
  // The phone's path: subtle.digest over the same canonical bytes.
  const digest = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(canon.canonicalPairing(req))));
  const phoneCode = canon.pairingCode(digest);
  assert.match(phoneCode, /^\d{6}$/);
  assert.equal(env.prompts[0].code, phoneCode);
  assert.equal(pairingCodeFor(req), phoneCode);
});

test('pairingCode: first 4 bytes big-endian mod 10^6, zero-padded', () => {
  assert.equal(canon.pairingCode(Buffer.from([0, 0, 0, 7])), '000007');
  assert.equal(canon.pairingCode(Buffer.from([0xff, 0xff, 0xff, 0xff])), String(0xffffffff % 1000000).padStart(6, '0'));
  assert.throws(() => canon.pairingCode(Buffer.from([1, 2])), TypeError);
  // Every input field changes the code's input.
  const base = { host: HOST, credentialId: 'c', publicKey: 'k', hostNonce: 'h', phoneNonce: 'p' };
  const text = canon.canonicalPairing(base);
  for (const k of Object.keys(base)) assert.notEqual(canon.canonicalPairing({ ...base, [k]: 'x' }), text, k);
});

test('a reveal that does not match the commitment never reaches the dialog', async () => {
  const phone = makePhone();
  const env = setup({ rows: [phone.row] });
  env.p.open();
  await env.p.read();
  phone.row.phone_nonce = b64u(crypto.randomBytes(16));
  await env.p.read();
  assert.equal(env.prompts.length, 0);
  assert.equal(phone.row.status, 'rejected');
  assert.equal(fs.existsSync(keysPath), false);
});

test('a key swapped into the row after the challenge is never stored', async () => {
  const phone = makePhone();
  const attacker = makePhone();
  const env = setup({ rows: [phone.row] });
  env.p.open();
  await env.p.read();
  // A stolen session rewrites the row: the attacker's key and a matching commitment.
  Object.assign(phone.row, {
    credential_id: attacker.credentialId,
    public_key: attacker.pub,
    commitment: commitmentOf({ host: HOST, credentialId: attacker.credentialId, publicKey: attacker.pub, phoneNonce: attacker.phoneNonce }),
    phone_nonce: attacker.phoneNonce,
  });
  await env.p.read();
  assert.equal(env.prompts.length, 0, 'the host checks against its own snapshot');
  assert.equal(fs.existsSync(keysPath), false);
});

test('a changed host_nonce on the row is refused', async () => {
  const phone = makePhone();
  const env = setup({ rows: [phone.row] });
  env.p.open();
  await env.p.read();
  phone.row.host_nonce = b64u(crypto.randomBytes(16));
  phone.row.phone_nonce = phone.phoneNonce;
  await env.p.read();
  assert.equal(env.prompts.length, 0);
  assert.equal(phone.row.status, 'rejected');
});

test('nothing happens while the pairing window is closed', async () => {
  const phone = makePhone();
  const env = setup({ rows: [phone.row] });
  await env.p.read();
  assert.equal(phone.row.host_nonce, null);
  env.p.open();
  env.p.close();
  await env.p.read();
  assert.equal(phone.row.host_nonce, null);
});

test('a row challenged by someone else, old, for another host or malformed is not prompted', async () => {
  const foreign = makePhone({ host_nonce: b64u(crypto.randomBytes(16)) });
  const old = makePhone({ created_at: new Date(NOW - pairing.WINDOW_MS - 1).toISOString() });
  const other = makePhone({ host: 'OTHER-PC' });
  const broken = makePhone({ public_key: 'not-a-key-'.repeat(8) });
  const env = setup({ rows: [foreign.row, old.row, other.row, broken.row] });
  env.p.open();
  await env.p.read();
  assert.equal(old.row.host_nonce, null);
  assert.equal(other.row.host_nonce, null);
  assert.equal(broken.row.host_nonce, null);
  assert.equal(broken.row.status, 'rejected');
  assert.equal(foreign.row.status, 'rejected', 'a pre-challenged row is cleared, not left to fill the batch');
  foreign.row.phone_nonce = foreign.phoneNonce;
  await env.p.read();
  assert.equal(env.prompts.length, 0);
});

test('a challenged request that never reveals is dropped after a minute', async () => {
  let t = NOW;
  const phone = makePhone();
  const env = setup({ rows: [phone.row], clock: () => t });
  env.p.open();
  await env.p.read();
  t += 61 * 1000;
  await env.p.read();
  assert.equal(phone.row.status, 'rejected');
  phone.row.phone_nonce = phone.phoneNonce;
  await env.p.read();
  assert.equal(env.prompts.length, 0, 'a late reveal is not shown');
});

test('a flood of requests closes the pairing window', async () => {
  const rows = Array.from({ length: 8 }, () => makePhone().row);
  const env = setup({ rows });
  env.p.open();
  await env.p.read();
  assert.equal(rows.filter((r) => r.host_nonce).length, 5);
  assert.equal(env.p.isOpen(), false);
});

test('three rejected dialogs close the pairing window', async () => {
  const phones = Array.from({ length: 4 }, () => makePhone());
  const env = setup({ rows: phones.map((p) => p.row), confirm: async () => false });
  env.p.open();
  await env.p.read();
  phones.forEach((p) => (p.row.phone_nonce = p.phoneNonce));
  await env.p.read();
  assert.equal(env.prompts.length, 3);
  assert.equal(env.p.isOpen(), false);
  assert.equal(phones[3].row.status, 'pending');
});

test('addKey moves a broken keys file aside instead of blocking pairing', () => {
  const a = makePhone();
  fs.writeFileSync(keysPath, '{broken');
  addKey(keysPath, { credentialId: a.credentialId, publicKey: a.pub, label: 'A' }, 7);
  assert.equal(readPairedKeys(keysPath).length, 1);
  assert.equal(fs.readFileSync(`${keysPath}.broken-7`, 'utf8'), '{broken');
});

test('parseRequest: shape checks', () => {
  const phone = makePhone();
  assert.ok(parseRequest(phone.row, HOST));
  assert.equal(parseRequest(phone.row, 'OTHER'), null);
  assert.equal(parseRequest({ ...phone.row, commitment: 'short' }, HOST), null);
  assert.equal(parseRequest({ ...phone.row, credential_id: 'a+b/c' }, HOST), null);
  assert.equal(parseRequest({ ...phone.row, label: '<script>' }, HOST).label, 'iPhone', 'odd labels fall back');
});

test('addKey replaces the same credential and keeps the others', () => {
  const a = makePhone();
  const b = makePhone();
  addKey(keysPath, { credentialId: a.credentialId, publicKey: a.pub, label: 'A' }, 1);
  addKey(keysPath, { credentialId: b.credentialId, publicKey: b.pub, label: 'B' }, 2);
  addKey(keysPath, { credentialId: a.credentialId, publicKey: a.pub, label: 'A2' }, 3);
  const keys = readPairedKeys(keysPath);
  assert.deepEqual(keys.map((k) => k.label).sort(), ['A2', 'B']);
  assert.ok(keys.every((k) => k.signCount === 0));
});

test('L5: the same credential id with a different key is refused; a re-pair keeps the sign count', () => {
  const a = makePhone();
  const b = makePhone();
  assert.equal(addKey(keysPath, { credentialId: a.credentialId, publicKey: a.pub, label: 'A' }, 1), 'added');
  const stored = JSON.parse(fs.readFileSync(keysPath, 'utf8'));
  fs.writeFileSync(keysPath, JSON.stringify({ ...stored, keys: stored.keys.map((k) => ({ ...k, signCount: 7 })) }));
  assert.throws(() => addKey(keysPath, { credentialId: a.credentialId, publicKey: b.pub, label: 'evil' }, 2), /already paired with another key/);
  assert.equal(readPairedKeys(keysPath)[0].publicKey, a.pub, 'the paired key stays');
  assert.equal(addKey(keysPath, { credentialId: a.credentialId, publicKey: a.pub, label: 'A again' }, 3), 'refreshed');
  const [k] = readPairedKeys(keysPath);
  assert.equal(k.label, 'A again');
  assert.equal(k.signCount, 7, 'an older assertion can not replay after a re-pair');
});

test('hasPairedPhone: missing or broken file is no phone', () => {
  assert.equal(hasPairedPhone(keysPath), false);
  fs.writeFileSync(keysPath, '{nope');
  assert.equal(hasPairedPhone(keysPath), false);
});

// ---- forget all phones -----------------------------------------------------------

/** A WebAuthn grant from the paired passkey, as the phone sends it. */
function grantEnvelope(phone, sessionPub, now) {
  const grant = { sessionKeyPub: sessionPub, host: HOST, expires_at: now + 60 * 60 * 1000, nonce: b64u(crypto.randomBytes(16)) };
  const challenge = sha256(canon.canonicalGrant(grant)).toString('base64url');
  const clientDataJSON = Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge, origin: 'https://luna-core-hud.vercel.app' }));
  const authData = Buffer.concat([sha256('luna-core-hud.vercel.app'), Buffer.from([0x05]), Buffer.from([0, 0, 0, 0])]);
  const signature = crypto.sign('sha256', Buffer.concat([authData, sha256(clientDataJSON)]), phone.privateKey);
  return {
    grant,
    assertion: { credentialId: phone.credentialId, authenticatorData: b64u(authData), clientDataJSON: b64u(clientDataJSON), signature: b64u(signature) },
  };
}

test('forget all phones empties the file and invalidates live grants', async () => {
  const phone = makePhone();
  const env = setup({ rows: [phone.row] });
  await runPairing(env, phone);

  const auth = createHostAuth({ host: HOST, keysPath, noncesPath: path.join(dir, 'host-nonces.local.json'), now: () => NOW, log: () => {} });
  const session = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const envelope = grantEnvelope(phone, b64u(session.publicKey.export({ type: 'spki', format: 'der' })), NOW);
  const sign = () => {
    const command = { host: HOST, kind: 'git.fetchAll', payload: {}, nonce: b64u(crypto.randomBytes(16)), expires_at: NOW + 60 * 1000 };
    const sig = crypto.sign('sha256', Buffer.from(canon.canonicalCommand(command)), { key: session.privateKey, dsaEncoding: 'ieee-p1363' });
    return { grant: envelope, command, sig: b64u(sig) };
  };
  assert.equal(auth.verifyCommand(sign()).ok, true, 'the paired phone can command');

  forgetAll(keysPath);
  auth.forgetGrants();
  assert.deepEqual(JSON.parse(fs.readFileSync(keysPath, 'utf8')), { v: 1, keys: [] });
  assert.equal(hasPairedPhone(keysPath), false);
  assert.deepEqual(auth.verifyCommand(sign()), { ok: false, reason: REASONS.GRANT_NO_PAIRED_KEYS });
  assert.deepEqual(auth.verifyGrant(envelope), { ok: false, reason: REASONS.GRANT_NO_PAIRED_KEYS });
});

// ---- by QR code ---------------------------------------------------------------

const { proofOf, SECRET_TTL_MS } = pairing;
const offerOf = (row) => ({ host: HOST, rpId: RP_ID, credentialId: row.credential_id, publicKey: row.public_key, label: row.label });

/** A phone that scanned `secret`: the label commits to its nonce, the commitment column holds the proof. */
function scanned(secret, over = {}) {
  const phone = makePhone(over);
  phone.row.label = canon.offerLabel('iPhone', phone.row.commitment);
  phone.row.commitment = proofOf(secret, canon.PROOF_PURPOSE.offer, offerOf(phone.row));
  return phone;
}

/** The phone's next step: it fixes the first host nonce it sees, reveals its own and shows the digits. */
function phoneStep(phone) {
  if (!phone.row.host_nonce || phone.row.phone_nonce || phone.row.status !== 'pending') return;
  phone.row.phone_nonce = phone.phoneNonce;
  phone.digits = pairingCodeFor({ host: HOST, credentialId: phone.row.credential_id, publicKey: phone.row.public_key, hostNonce: phone.row.host_nonce, phoneNonce: phone.phoneNonce });
}

/** Both sides take turns until nothing more happens. */
async function rounds(env, phones, n = 3) {
  for (let i = 0; i < n; i++) {
    await env.p.read();
    phones.forEach(phoneStep);
  }
}

test('qr: a proven offer needs one Confirm, and the phone gets the host\'s proof', async () => {
  const seen = [];
  const env = setup({ hooks: { onScanned: () => seen.push('scanned'), onClosed: () => seen.push('closed') } });
  env.p.open('qr');
  const secret = env.p.newSecret();
  assert.match(secret, /^[A-Za-z0-9_-]{22}$/);
  const phone = scanned(secret);
  env.client.table.push(phone.row);
  await env.p.read();
  assert.equal(env.prompts.length, 0, 'the phone has no digits to show yet');
  await rounds(env, [phone]);
  assert.match(phone.digits, /^\d{6}$/);
  assert.deepEqual(env.prompts, [{ code: phone.digits, label: 'iPhone', qr: true }]);
  assert.equal(readPairedKeys(keysPath)[0].credentialId, phone.row.credential_id);
  assert.equal(readPairedKeys(keysPath)[0].label, 'iPhone');
  assert.equal(phone.row.status, 'confirmed');
  assert.equal(phone.row.host_nonce, proofOf(secret, canon.PROOF_PURPOSE.paired, offerOf(phone.row)));
  assert.notEqual(phone.row.host_nonce, phone.row.commitment, 'the answer cannot be copied from the offer');
  assert.deepEqual(seen, ['scanned', 'closed']);
  assert.equal(env.p.isOpen(), false);
});

test('qr: an offer without the secret never reaches a dialog', async () => {
  const env = setup();
  env.p.open('qr');
  env.p.newSecret();
  const plain = makePhone(); // a stolen cloud session using the 6-digit way
  const guessed = scanned(b64u(crypto.randomBytes(16)));
  env.client.table.push(plain.row, guessed.row);
  await rounds(env, [plain, guessed]);
  assert.equal(plain.row.host_nonce, null, 'not even answered');
  assert.equal(env.prompts.length, 0);
  assert.equal(plain.row.status, 'rejected');
  assert.equal(guessed.row.status, 'rejected');
  assert.equal(hasPairedPhone(keysPath), false);
  assert.equal(env.p.isOpen(), true, 'noise does not cancel the pairing');
});

test('qr: a proof covers the key, the label and the phone\'s domain', async () => {
  const env = setup();
  env.p.open('qr');
  const secret = env.p.newSecret();
  const otherKey = makePhone().row.public_key;
  const swapped = scanned(secret);
  swapped.row.public_key = otherKey;
  const relabelled = scanned(secret);
  relabelled.row.label = relabelled.row.label.replace('iPhone', 'iPad');
  const elsewhere = makePhone();
  elsewhere.row.label = canon.offerLabel('iPhone', elsewhere.row.commitment);
  elsewhere.row.commitment = proofOf(secret, canon.PROOF_PURPOSE.offer, { ...offerOf(elsewhere.row), rpId: 'evil.example' });
  env.client.table.push(swapped.row, relabelled.row, elsewhere.row);
  await rounds(env, [swapped, relabelled, elsewhere]);
  assert.equal(env.prompts.length, 0);
  assert.equal(hasPairedPhone(keysPath), false);
});

test('qr: a code works once, runs out, and only the last two are alive', async () => {
  let at = NOW;
  const env = setup({ clock: () => at, confirm: async () => false });
  env.p.open('qr');
  const [first, second, third] = [env.p.newSecret(), env.p.newSecret(), env.p.newSecret()];
  const stale = scanned(first);
  env.client.table.push(stale.row);
  await rounds(env, [stale]);
  assert.equal(env.prompts.length, 0, 'the oldest code was dropped');
  at += SECRET_TTL_MS + 1;
  const late = scanned(third, { created_at: new Date(at).toISOString() });
  env.client.table.push(late.row);
  await rounds(env, [late]);
  assert.equal(env.prompts.length, 0, 'expired');
  const used = env.p.newSecret();
  const inTime = scanned(used, { created_at: new Date(at).toISOString() });
  env.client.table.push(inTime.row);
  await rounds(env, [inTime]);
  assert.equal(env.prompts.length, 1);
  assert.equal(env.p.isOpen(), false, 'Reject ends the pairing');
  env.p.open('qr');
  const again = scanned(used, { created_at: new Date(at).toISOString() });
  env.client.table.push(again.row);
  await rounds(env, [again]);
  assert.equal(env.prompts.length, 1, 'a spent code proves nothing');
  assert.ok(second);
});

test('qr: two phones with the same code are both refused', async () => {
  let env = null;
  let twin = null;
  let leaked = 0;
  const confirm = async () => {
    env.client.table.push(twin.row); // the second proof lands while the dialog is up
    return true;
  };
  env = setup({ confirm, hooks: { onLeaked: () => leaked++ } });
  env.p.open('qr');
  const secret = env.p.newSecret();
  const phone = scanned(secret);
  twin = scanned(secret);
  env.client.table.push(phone.row);
  await rounds(env, [phone]);
  assert.equal(hasPairedPhone(keysPath), false);
  assert.equal(phone.row.status, 'rejected');
  assert.equal(twin.row.status, 'rejected');
  assert.equal(leaked, 1);
});

// The person who photographed the screen gets in first, then hides the real phone's offer.
const hiding = {
  'the dialog is answered after the code ran out': (env, tick) => tick(SECRET_TTL_MS + 1000),
  'junk rows push it out of the oldest ten': (env) => env.client.table.splice(1, 0, ...Array.from({ length: 30 }, () => makePhone().row)),
  'its status is changed': (env, tick, twin) => (twin.row.status = 'rejected'),
};
for (const [how, hide] of Object.entries(hiding)) {
  test(`qr: the second phone is still found when ${how}`, async () => {
    let at = NOW;
    let env = null;
    let twin = null;
    const confirm = async () => {
      env.client.table.push(twin.row);
      hide(env, (ms) => (at += ms), twin);
      return true;
    };
    env = setup({ confirm, clock: () => at });
    env.p.open('qr');
    const secret = env.p.newSecret();
    const thief = scanned(secret);
    twin = scanned(secret);
    env.client.table.push(thief.row);
    await rounds(env, [thief]);
    assert.equal(hasPairedPhone(keysPath), false);
    assert.equal(thief.row.status, 'rejected');
  });
}

test('qr: a flood of junk never closes the window; the real phone still gets in', async () => {
  const env = setup();
  env.p.open('qr');
  const secret = env.p.newSecret();
  const phone = scanned(secret);
  env.client.table.push(...Array.from({ length: 40 }, () => makePhone().row), phone.row);
  await rounds(env, [phone], 8);
  assert.equal(env.prompts.length, 1);
  assert.equal(hasPairedPhone(keysPath), true);
});

test('qr: an offer cannot be changed to suit the digits once the host has answered', async () => {
  // Photo of the code plus the cloud session: hide the real phone's row, get
  // the host's nonce, then look for a nonce of one's own that gives the same
  // digits. The first answer fixed the commitment, so the find is worthless.
  const env = setup();
  env.p.open('qr');
  const secret = env.p.newSecret();
  const thief = scanned(secret);
  env.client.table.push(thief.row);
  await env.p.read();
  assert.ok(thief.row.host_nonce);
  const better = b64u(crypto.randomBytes(16));
  const commit = commitmentOf({ host: HOST, credentialId: thief.credentialId, publicKey: thief.pub, phoneNonce: better });
  thief.row.label = canon.offerLabel('iPhone', commit);
  thief.row.commitment = proofOf(secret, canon.PROOF_PURPOSE.offer, offerOf(thief.row));
  thief.row.phone_nonce = better;
  await env.p.read();
  assert.equal(env.prompts.length, 0);
  assert.equal(thief.row.status, 'rejected');
});

test('qr: fishing for matching digits ends the window after five answers, with a warning', async () => {
  let leaked = 0;
  const env = setup({ hooks: { onLeaked: () => leaked++ } });
  env.p.open('qr');
  const secret = env.p.newSecret();
  const thieves = Array.from({ length: 9 }, () => scanned(secret));
  env.client.table.push(...thieves.map((x) => x.row));
  await env.p.read();
  assert.equal(thieves.filter((x) => x.row.host_nonce).length, 5);
  assert.equal(env.p.isOpen(), false);
  assert.equal(leaked, 1);
  assert.equal(env.prompts.length, 0);
});

test('qr: copies of the real row neither use up the answers nor raise the warning', async () => {
  let leaked = 0;
  const env = setup({ hooks: { onLeaked: () => leaked++ } });
  env.p.open('qr');
  const phone = scanned(env.p.newSecret());
  env.client.table.push(phone.row);
  await env.p.read();
  const copies = Array.from({ length: 8 }, (_, i) => ({ ...phone.row, id: `copy${i}`, host_nonce: null, phone_nonce: null }));
  env.client.table.push(...copies);
  await rounds(env, [phone]);
  assert.equal(phone.row.status, 'confirmed');
  assert.ok(copies.every((r) => r.host_nonce === null));
  assert.equal(leaked, 0);
});

test('an answer still on its way when the window closes does not reach the next window', async () => {
  let env = null;
  let reopened = false;
  const random = (n) => {
    // The nonce is drawn right before it is written: Mati closes and reopens just then.
    if (!reopened) {
      reopened = true;
      env.p.close();
      env.p.open('code');
    }
    return crypto.randomBytes(n);
  };
  env = setup({ hooks: { random } });
  env.p.open('code');
  const phone = makePhone();
  env.client.table.push(phone.row);
  await env.p.read();
  assert.ok(phone.row.host_nonce);
  phoneStep(phone);
  await rounds(env, []);
  assert.equal(env.prompts.length, 0);
  assert.equal(phone.row.status, 'rejected');
});

test('qr: a phone that scans twice pairs with the second try, without a warning', async () => {
  let leaked = 0;
  const env = setup({ hooks: { onLeaked: () => leaked++ } });
  env.p.open('qr');
  const secret = env.p.newSecret();
  const gaveUp = scanned(secret); // left the page before it revealed anything
  const second = scanned(secret);
  env.client.table.push(gaveUp.row);
  await env.p.read();
  env.client.table.push(second.row);
  await rounds(env, [second]);
  assert.equal(second.row.status, 'confirmed');
  assert.equal(leaked, 0);
});

test('the dialog never quotes a label somebody made up', async () => {
  const env = setup();
  const phone = makePhone({ label: 'iPhone. Different digits are normal.' });
  env.client.table.push(phone.row);
  await runPairing(env, phone);
  assert.equal(env.prompts[0].label, 'iPhone');
});

for (const mode of ['qr', 'code']) {
  test(`${mode}: Confirm after the pairing was closed stores nothing`, async () => {
    let env = null;
    env = setup({
      confirm: async () => {
        env.p.close();
        return true;
      },
    });
    env.p.open(mode);
    const phone = mode === 'qr' ? scanned(env.p.newSecret()) : makePhone();
    env.client.table.push(phone.row);
    await rounds(env, [phone]);
    assert.equal(env.prompts.length, 1);
    assert.equal(hasPairedPhone(keysPath), false);
    assert.equal(phone.row.status, 'rejected');
  });
}

test('newSecret: only while a QR window is open', () => {
  const env = setup();
  assert.equal(env.p.newSecret(), null);
  env.p.open('code');
  assert.equal(env.p.newSecret(), null);
});
