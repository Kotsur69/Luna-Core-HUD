// Phone pairing (mobile/src/hostpair.js): the code the phone shows must be the
// one the host's dialog shows (src/hostpairing.js), from the same request.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { codeFor, proofOf, proofCode, readPairLink, HOST_RE } from '../mobile/src/hostpair.js';

const require = createRequire(import.meta.url);
const { pairingCodeFor, proofOf: hostProofOf, proofCode: hostProofCode } = require('../src/hostpairing');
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
  assert.equal(await proofCode(offer), await hostProofCode(offer));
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
