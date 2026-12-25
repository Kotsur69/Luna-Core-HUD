// Phone pairing (mobile/src/hostpair.js): the code the phone shows must be the
// one the host's dialog shows (src/hostpairing.js), from the same request.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { codeFor, proofOf, pairByCode, readPairLink, HOST_RE } from '../mobile/src/hostpair.js';

const require = createRequire(import.meta.url);
const { pairingCodeFor, proofOf: hostProofOf, commitmentOf, createHostPairing, readPairedKeys } = require('../src/hostpairing');
const canon = require('../src/hostcanon');

test('codeFor (WebCrypto) matches the host for the same pairing', async () => {
  const req = { host: 'KT-NO-MMAZUR', credentialId: 'Y3JlZGVudGlhbC1pZC0x', publicKey: 'cHVibGljLWtleS1zcGtp', hostNonce: 'aG9zdC1ub25jZS0xMjM0NTY3', phoneNonce: 'cGhvbmUtbm9uY2UtMTIzNDU2' };
  const code = await codeFor(req);
  assert.match(code, /^\d{6}$/);
  assert.equal(code, pairingCodeFor(req));
  assert.notEqual(await codeFor({ ...req, hostNonce: 'b3RoZXItaG9zdC1ub25jZS0x' }), code);
});

test('HOST_RE: the machine names hostauth accepts', () => {
  assert.ok(HOST_RE.test('KT-PC-LLM'));
  assert.ok(!HOST_RE.test('a b'));
  assert.ok(!HOST_RE.test(''));
  assert.ok(!HOST_RE.test('x'.repeat(64)));
});

test('the QR proof (WebCrypto) is byte for byte the host\'s, per purpose', async () => {
  const secret = 'AAECAwQFBgcICQoLDA0ODw';
  const offer = { host: 'KT-NO-MMAZUR', rpId: 'luna-core-hud.vercel.app', credentialId: 'Y3JlZGVudGlhbC1pZC0x', publicKey: 'cHVibGljLWtleS1zcGtp', label: 'iPhone' };
  for (const purpose of Object.values(canon.PROOF_PURPOSE)) assert.equal(await proofOf(secret, purpose, offer), hostProofOf(secret, purpose, offer));
  assert.notEqual(await proofOf(secret, canon.PROOF_PURPOSE.offer, offer), await proofOf(secret, canon.PROOF_PURPOSE.paired, offer));
  assert.match(await proofOf(secret, canon.PROOF_PURPOSE.offer, offer), /^[A-Za-z0-9_-]{43}$/, 'fits host_pairings.commitment');
});

test('pair links survive the round trip and nothing else is one', () => {
  const secret = 'AAECAwQFBgcICQoLDA0ODw';
  const link = canon.pairLink({ site: 'https://luna-core-hud.vercel.app/', host: 'KT-NO-MMAZUR', secret });
  assert.equal(link, `https://luna-core-hud.vercel.app/#pair/KT-NO-MMAZUR/${secret}`);
  assert.deepEqual(readPairLink(link), { origin: 'https://luna-core-hud.vercel.app', host: 'KT-NO-MMAZUR', secret });
  for (const bad of ['', 'hello', 'https://luna-core-hud.vercel.app/#pair', `https://x.app/#pair/a b/${secret}`, `${link}x`, null]) assert.equal(readPairLink(bad), null);
  assert.throws(() => canon.pairLink({ site: 'https://x.app', host: 'a/b', secret }), TypeError);
});

// ---- the phone's own code against the host's, over one row ----

/** One store for the whole file: idb.js keeps the database it opened first. */
const kept = new Map();

/** What idb.js needs to keep the paired credential: put and get. */
function fakeIndexedDB() {
  const done = (req, result) => setImmediate(() => ((req.result = result), req.onsuccess && req.onsuccess()));
  const db = {
    transaction() {
      const tx = {
        objectStore: () => ({
          put: (v, k) => (kept.set(k, v), setImmediate(() => tx.oncomplete()), { result: k }),
          get: (k) => (setImmediate(() => tx.oncomplete()), { result: kept.get(k) }),
        }),
      };
      return tx;
    },
  };
  return { open: () => { const req = {}; done(req, db); return req; } };
}

/** One pairing over an in-memory row. `meddle(row)` runs before each read by the phone. */
async function pairOnce({ meddle = () => {}, confirm, already = null }) {
  const HOST = 'KT-NO-MMAZUR';
  const rpId = 'phone.example';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mobilehostpair-'));
  const keysPath = path.join(dir, 'keys.json');
  kept.clear();
  if (already) kept.set(`hostkey:paired:${HOST}`, already);
  const before = globalThis.indexedDB;
  globalThis.indexedDB = fakeIndexedDB();
  let row = null;
  const client = {
    from: () => {
      let patch = null;
      const tests = [];
      const q = {
        select: () => q, order: () => q, limit: () => q, gt: () => q,
        update: (p) => ((patch = p), q),
        eq: (c, v) => (tests.push((r) => r[c] === v), q),
        is: (c, v) => (tests.push((r) => (r[c] ?? null) === v), q),
        then: (ok, no) => Promise.resolve().then(() => {
          const hits = row && tests.every((x) => x(row)) ? [row] : [];
          if (patch) hits.forEach((r) => Object.assign(r, patch));
          return { data: hits.map((r) => ({ ...r })), error: null };
        }).then(ok, no),
      };
      return q;
    },
  };
  const cloud = {
    pairOffer: async (r) => ((row = { id: 'r1', status: 'pending', host_nonce: null, phone_nonce: null, created_at: new Date().toISOString(), ...r }), 'r1'),
    pairRead: async () => (meddle(row), { ...row }),
    pairReveal: async (_id, n) => { row.phone_nonce = n; },
  };
  const { publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const key = { credentialId: crypto.randomBytes(16).toString('base64url'), publicKey: publicKey.export({ type: 'spki', format: 'der' }).toString('base64url') };
  const shown = { phone: null, host: null };
  const host = createHostPairing({ client, host: HOST, keysPath, rpId, log: () => {}, confirm: async (q) => ((shown.host = q.code), confirm(shown)) });
  try {
    host.open('qr');
    const result = await pairByCode({ cloud, host: HOST, secret: host.newSecret(), label: 'iPhone', rpId, makeKey: async () => key, onCode: (c) => (shown.phone = c) });
    return { result, shown, keys: readPairedKeys(keysPath), kept: kept.get(`hostkey:paired:${HOST}`), key };
  } finally {
    host.close();
    globalThis.indexedDB = before;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('pairByCode against the host: same digits on both screens, key on both sides', async () => {
  const r = await pairOnce({ confirm: async (shown) => shown.phone === shown.host });
  assert.equal(r.result, 'confirmed');
  assert.match(r.shown.phone, /^\d{6}$/);
  assert.equal(r.keys[0].publicKey, r.key.publicKey);
  assert.equal(r.kept, r.key.credentialId);
});

test('pairing again takes the passkey it replaces off the phone, and only once the new one is confirmed', async () => {
  const forgotten = [];
  const saved = { cred: globalThis.PublicKeyCredential, loc: globalThis.location };
  globalThis.PublicKeyCredential = { signalUnknownCredential: async ({ credentialId }) => forgotten.push(credentialId) };
  globalThis.location = { hostname: 'phone.example' };
  try {
    const again = await pairOnce({ already: 'b2xkLWNyZWRlbnRpYWw', confirm: async () => true });
    assert.equal(again.result, 'confirmed');
    assert.equal(again.kept, again.key.credentialId);
    assert.deepEqual(forgotten, ['b2xkLWNyZWRlbnRpYWw']);

    forgotten.length = 0;
    const refused = await pairOnce({ already: 'b2xkLWNyZWRlbnRpYWw', confirm: async () => false });
    assert.equal(refused.result, 'rejected');
    assert.equal(refused.kept, 'b2xkLWNyZWRlbnRpYWw', 'the old pairing still works');
    assert.deepEqual(forgotten, [refused.key.credentialId], 'the new passkey goes instead');
  } finally {
    globalThis.PublicKeyCredential = saved.cred;
    globalThis.location = saved.loc;
  }
});

test('pairByCode: a foreign nonce in the row gives other digits, and a second one is ignored', async () => {
  const nonce = (n) => Buffer.alloc(16, n).toString('base64url');
  let written = 0;
  let phoneNonce = null;
  const meddle = (row) => {
    // The cloud session writes the row between the host's answer and the phone's read.
    if (row.status === 'pending' && row.host_nonce) row.host_nonce = nonce(++written);
    phoneNonce = row.phone_nonce ?? phoneNonce;
  };
  const r = await pairOnce({ meddle, confirm: async () => true });
  assert.equal(r.result, 'rejected', 'the host saw its own nonce replaced');
  assert.equal(r.shown.host, null);
  assert.equal(r.keys.length, 0);
  assert.ok(written >= 1 && phoneNonce);
  assert.equal(r.shown.phone, await codeFor({ host: 'KT-NO-MMAZUR', ...r.key, hostNonce: nonce(1), phoneNonce }));
});
