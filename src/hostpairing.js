// ============================================================================
// LunaCore - passkey pairing on the host's own screen (main, host mode)
// ----------------------------------------------------------------------------
// docs/done_docs/DONE_REMOTE_HOST_PLAN.md, "Passkey + session key". The phone
// (mobile/src/views/pair.js) creates a passkey and offers its public key to
// this host through `host_pairings`. A pairing window runs in ONE mode:
//
// 'qr' (the normal way): this screen shows a QR code with a one-time secret
// (src/hostpairwindow.js). The phone's offer carries an HMAC of that secret
// over its key in `commitment`; the secret itself never crosses the cloud, so
// whoever can write the row still cannot make a proof. A proven offer spends
// the code, asks for one Confirm here, and is answered with an HMAC of its own
// in `host_nonce`, so the phone knows this host really took the key. Offers
// without a proof are refused: they never reach a dialog, or a stolen cloud
// session could slip its own request in front of the expected one. A proven
// offer still goes through the commit-reveal below and both screens show its
// digits: whoever photographed this screen could prove an offer as well.
//
// 'code' (no camera): commit-reveal (src/hostcanon.js) and 6 digits to compare:
//
//   pending row, no host_nonce   the host snapshots {credentialId, publicKey,
//                                commitment} and writes a random host_nonce
//   phone_nonce arrives          checked against the snapshot's commitment;
//                                the code from the snapshot + both nonces is
//                                shown in a dialog on this machine
//   Mati confirms                only now the key goes into
//                                host-keys.local.json; the row says confirmed
//
// The host acts only on its in-memory snapshot, never on key fields read from
// the row later, and only while the pairing window is open (first run, or the
// tray's "Pair a phone"). A row edited after the snapshot fails the commitment
// or shows a code that doesn't match the phone's. Keys are never re-read from
// the cloud. "Forget all phones" empties the file: hostauth.js re-checks the
// file on every command, so live grants die with it.
// ============================================================================

'use strict';

const crypto = require('crypto');
const fs = require('fs');
const canon = require('./hostcanon');

const WINDOW_MS = 10 * 60 * 1000;
const POLL_MS = 3000;
/** A request older than this is never shown. */
const MAX_AGE_MS = WINDOW_MS;
const BATCH = 10;
/** The second look before a QR key is stored reads this many of the newest rows. */
const TWIN_ROWS = 1000;
/** A challenged request that doesn't reveal within this is dropped. */
const REVEAL_MS = 60 * 1000;
/**
 * Per pairing window: past these the window closes (a flood, or Mati saying no).
 * Each answered request is one try at hitting the phone's digits, 1 in 10^6.
 */
const MAX_CHALLENGES = 5;
const MAX_REJECTIONS = 3;
const SECRET_BYTES = 16;
/** A shown QR code works this long; hostpairwindow.js draws a new one sooner. */
const SECRET_TTL_MS = 3 * 60 * 1000;
/** Codes alive at once: the one on screen and the one just replaced. */
const MAX_SECRETS = 2;
/** The phone is already waiting in QR mode: look more often. */
const QR_POLL_MS = 1200;
/** hostauth.js MAX_KEYS. */
const MAX_KEYS = 32;
const HOST_NONCE_BYTES = 16;
const B64U_RE = /^[A-Za-z0-9_-]+$/;
const NONCE_RE = /^[A-Za-z0-9_-]{22,64}$/;
const COMMIT_RE = /^[A-Za-z0-9_-]{43}$/;
const COLUMNS = 'id,host,label,credential_id,public_key,commitment,host_nonce,phone_nonce,status,created_at';

const isObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const sha256 = (data) => crypto.createHash('sha256').update(data).digest();
const errText = (err) => String(err instanceof Error ? err.message : err).slice(0, 300);

/** A P-256 SPKI public key, base64url, or false. */
function isP256Spki(b64u) {
  if (typeof b64u !== 'string' || b64u.length < 64 || b64u.length > 400 || !B64U_RE.test(b64u)) return false;
  try {
    const key = crypto.createPublicKey({ key: Buffer.from(b64u, 'base64url'), format: 'der', type: 'spki' });
    return key.asymmetricKeyType === 'ec' && key.asymmetricKeyDetails?.namedCurve === 'prime256v1';
  } catch {
    return false;
  }
}

/** base64url(sha256(canonicalCommit)): what the phone sends first. */
const commitmentOf = (req) => sha256(canon.canonicalCommit(req)).toString('base64url');

/** The 6 digits both screens show. */
const pairingCodeFor = (req) => canon.pairingCode(sha256(canon.canonicalPairing(req)));

/** HMAC of a QR secret over an offer; the phone's twin is mobile/src/hostpair.js. */
const proofOf = (secret, purpose, req) =>
  crypto.createHmac('sha256', Buffer.from(secret, 'base64url')).update(canon.canonicalProof(purpose, req)).digest('base64url');

function sameText(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

/** A raw row -> the request the host may snapshot, or null. */
function parseRequest(row, host) {
  if (!isObject(row) || typeof row.id !== 'string' || !row.id || row.id.length > 64 || row.host !== host) return null;
  const credentialId = row.credential_id;
  if (typeof credentialId !== 'string' || credentialId.length < 16 || credentialId.length > 1400 || !B64U_RE.test(credentialId)) return null;
  if (!isP256Spki(row.public_key) || typeof row.commitment !== 'string' || !COMMIT_RE.test(row.commitment)) return null;
  // A known name or nothing: the dialog must not quote text a stranger wrote.
  const label = canon.DEVICES.includes(row.label) ? row.label : 'iPhone';
  return { id: row.id, credentialId, publicKey: row.public_key, commitment: row.commitment, label };
}

// ---- host-keys.local.json ---------------------------------------------------

function writeAtomic(file, data) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data) + '\n', { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, file);
}

/** The paired keys; a missing file is none. Throws on a file that exists but is broken. */
function readPairedKeys(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
  const data = JSON.parse(text);
  if (!isObject(data) || !Array.isArray(data.keys)) throw new Error('host keys malformed');
  return data.keys.filter(isObject);
}

/** Whether a phone is paired. A broken file counts as none (setup shows again). */
function hasPairedPhone(file) {
  try {
    return readPairedKeys(file).length > 0;
  } catch {
    return false;
  }
}

/** The paired keys for a write: a broken file is moved aside (…broken-<ms>) and counts as none. */
function keysForWrite(file, now) {
  try {
    return readPairedKeys(file);
  } catch (err) {
    if (err && err.code && err.code !== 'ENOENT') throw err; // unreadable (locked): never overwrite it
    fs.renameSync(file, `${file}.broken-${now}`);
    return [];
  }
}

/**
 * Adds one confirmed key. Re-pairing the same passkey (same credential id and
 * public key) refreshes its label and keeps its sign count, so an older
 * assertion can't replay. The same credential id with a different public key
 * is refused: a real authenticator never does that, and a silent swap would
 * lock the paired phone out. Throws when it can't be stored.
 * @returns {'added'|'refreshed'}
 */
function addKey(file, { credentialId, publicKey, label }, now = Date.now()) {
  const all = keysForWrite(file, now);
  const prev = all.find((k) => k.credentialId === credentialId);
  if (prev && prev.publicKey !== publicKey) throw new Error('credential already paired with another key');
  const keys = all.filter((k) => k.credentialId !== credentialId);
  if (keys.length >= MAX_KEYS) throw new Error('too many paired phones');
  const signCount = prev && Number.isInteger(prev.signCount) && prev.signCount > 0 ? prev.signCount : 0;
  writeAtomic(file, { v: 1, keys: [...keys, { credentialId, publicKey, signCount, label, pairedAt: now }] });
  return prev ? 'refreshed' : 'added';
}

/** "Forget all phones": no key left, so no grant verifies any more. */
function forgetAll(file) {
  writeAtomic(file, { v: 1, keys: [] });
}

// ---- the pairing loop -----------------------------------------------------------

/**
 * @param {{
 *   client: object,                       logged-in supabase-js client (or a fake)
 *   host: string,                         this machine's name
 *   keysPath: string,                     host-keys.local.json
 *   rpId?: string,                        the phone app's domain, for QR proofs
 *   confirm: (req: {code: string, label: string, qr: boolean}) => Promise<boolean>,  the dialog
 *   onPaired?: () => void,
 *   onScanned?: () => void,               a QR code was used: take it off the screen
 *   onClosed?: () => void,                the window closed, for whatever reason
 *   onLeaked?: () => void,                two phones used one QR code; both were refused
 *   now?: () => number, random?: (n: number) => Buffer,
 *   setTimer?: Function, clearTimer?: Function, log?: (line: string) => void,
 * }} deps
 */
function createHostPairing({
  client,
  host,
  keysPath,
  rpId = '',
  confirm,
  onPaired = () => {},
  onScanned = () => {},
  onClosed = () => {},
  onLeaked = () => {},
  now = Date.now,
  random = (n) => crypto.randomBytes(n),
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  log = (line) => console.error(line),
}) {
  /** row id -> snapshot taken when this host challenged it. */
  const challenged = new Map();
  let openUntil = 0;
  let timer = null;
  let running = null;
  /** Per window: a flood of requests or rejections closes it. */
  let challenges = 0;
  let rejections = 0;
  let noise = 0;
  /** Proofs already answered: a copy of the phone's row is neither answered nor counted. */
  let answered = new Set();
  /** 'code' | 'qr', set by open(). */
  let mode = 'code';
  /** The live QR secrets: [{secret, until}], newest last. Memory only. */
  let secrets = [];
  /** Bumped by open() and close(): a dialog answered after that decides nothing. */
  let generation = 0;

  const isOpen = () => openUntil > now();

  function closeFor(why) {
    log(`[hostpairing] pairing window closed: ${why}`);
    close();
  }

  async function setStatus(id, status, extra = {}) {
    const { error } = await client.from('host_pairings').update({ status, ...extra }).eq('id', id).eq('status', 'pending');
    if (error) log(`[hostpairing] ${id}: writing ${status} failed: ${error.code || 'error'}`);
  }

  /** Asks on this screen. False too when the window closed or ran out meanwhile. */
  async function askHere(question) {
    const asked = generation;
    let ok = false;
    try {
      ok = (await confirm(question)) === true;
    } catch (err) {
      log(`[hostpairing] confirm dialog failed: ${errText(err)}`);
    }
    if (ok && (asked !== generation || !isOpen())) {
      log('[hostpairing] confirmed after pairing was closed, refused');
      return false;
    }
    return ok;
  }

  /** Stores the confirmed key, then tells the phone. */
  async function finish(snap, answer = {}) {
    let how;
    try {
      how = addKey(keysPath, snap, now());
    } catch (err) {
      log(`[hostpairing] storing the key failed: ${errText(err)}`);
      return setStatus(snap.id, 'rejected');
    }
    log(`[hostpairing] paired ${snap.label}${how === 'refreshed' ? ' (same passkey paired again)' : ''}`);
    await setStatus(snap.id, 'confirmed', answer);
    close();
    onPaired();
  }

  /**
   * Answers a request nobody has answered yet with this host's nonce and keeps
   * what it said. Only that snapshot is used from here on.
   * @returns {Promise<boolean>}
   */
  async function answer(req) {
    const started = generation;
    const hostNonce = random(HOST_NONCE_BYTES).toString('base64url');
    const { data, error } = await client
      .from('host_pairings')
      .update({ host_nonce: hostNonce })
      .eq('id', req.id)
      .eq('status', 'pending')
      .is('host_nonce', null)
      .select('id');
    if (error || !Array.isArray(data) || data.length !== 1) return false;
    // Closed or opened anew meanwhile: this request belongs to the old window.
    if (started !== generation) return false;
    challenged.set(req.id, { ...req, hostNonce, at: now() });
    return true;
  }

  // ---- QR mode ----

  /**
   * The offer in `row` when one of `list` proves it: a request like code mode's
   * (`commitment` = the phone's nonce) plus the offer as signed and its secret.
   */
  function provenBy(row, list) {
    const req = parseRequest(row, host);
    const named = req && canon.parseOfferLabel(row.label);
    if (!named) return null;
    const offer = { host, rpId, credentialId: req.credentialId, publicKey: req.publicKey, label: row.label };
    const hit = list.find((s) => sameText(proofOf(s.secret, canon.PROOF_PURPOSE.offer, offer), req.commitment));
    return hit ? { ...req, label: named.device, commitment: named.commit, offer, secret: hit } : null;
  }

  async function pendingRows() {
    const { data, error } = await client
      .from('host_pairings')
      .select(COLUMNS)
      .eq('host', host)
      .eq('status', 'pending')
      .gt('created_at', new Date(now() - MAX_AGE_MS).toISOString())
      .order('created_at', { ascending: true })
      .limit(BATCH);
    if (error || !Array.isArray(data)) {
      log(`[hostpairing] read failed: ${(error && error.code) || 'error'}`);
      return null;
    }
    return data;
  }

  /**
   * Whether a second phone used the same code: another proven key that answered
   * this host's nonce, or came too late to get one. A phone that gave up before
   * that (scanned twice) doesn't count. Null when the rows could not be read.
   * Whoever can write the rows can also hide one; against that the digits help,
   * this only catches the plain case and warns.
   */
  async function hasTwin(snap) {
    const { data, error } = await client.from('host_pairings').select(COLUMNS).eq('host', host).order('created_at', { ascending: false }).limit(TWIN_ROWS);
    if (error || !Array.isArray(data)) return null;
    const twins = data.filter((r) => isObject(r) && r.id !== snap.id && r.public_key !== snap.publicKey && (r.phone_nonce || !r.host_nonce) && provenBy(r, [snap.secret]));
    for (const r of twins) await setStatus(r.id, 'rejected');
    return twins.length > 0;
  }

  /** A new row while a QR code is on screen: only a proven offer gets this host's nonce. */
  async function takeOffer(row) {
    const proven = provenBy(row, secrets.filter((s) => s.until > now()));
    if (!proven) {
      // Never a reason to close: a proof can't be guessed, and closing would
      // let whoever writes junk rows keep Mati from pairing.
      if (noise++ === 0) log('[hostpairing] an offer without a proof was refused (said once)');
      return setStatus(row.id, 'rejected');
    }
    if (answered.has(row.commitment)) return setStatus(row.id, 'rejected');
    if (challenges >= MAX_CHALLENGES) {
      // Mati's phone needs one. This many come from someone who saw the code
      // and is fishing for matching digits.
      closeFor('too many phones used the QR code');
      return onLeaked();
    }
    if (await answer(proven)) {
      challenges += 1;
      answered.add(row.commitment);
    }
  }

  /** The phone revealed its nonce and both screens can show the digits. Ends the window either way. */
  async function confirmScanned(snap, code) {
    secrets = []; // one use, whatever the answer
    onScanned();
    if (!(await askHere({ code, label: snap.label, qr: true }))) {
      await setStatus(snap.id, 'rejected');
      return close();
    }
    const twin = await hasTwin(snap);
    if (twin !== false) {
      await setStatus(snap.id, 'rejected');
      log(`[hostpairing] ${twin ? 'two phones used one QR code' : 'could not re-check the offers'}, refused`);
      close();
      return twin ? onLeaked() : undefined;
    }
    await finish(snap, { host_nonce: proofOf(snap.secret.secret, canon.PROOF_PURPOSE.paired, snap.offer) });
    close(); // also when the key could not be stored: the code is spent
  }

  // ---- code mode ----

  async function challenge(row) {
    const req = parseRequest(row, host);
    if (!req) {
      log(`[hostpairing] malformed request ${typeof row?.id === 'string' ? row.id.slice(0, 64) : '?'}`);
      if (typeof row?.id === 'string') await setStatus(row.id, 'rejected');
      return;
    }
    if (++challenges > MAX_CHALLENGES) return closeFor('too many requests');
    await answer(req);
  }

  async function reveal(row, snap) {
    challenged.delete(snap.id);
    const phoneNonce = row.phone_nonce;
    const intact =
      row.host_nonce === snap.hostNonce &&
      typeof phoneNonce === 'string' &&
      NONCE_RE.test(phoneNonce) &&
      commitmentOf({ host, credentialId: snap.credentialId, publicKey: snap.publicKey, phoneNonce }) === snap.commitment;
    if (!intact) {
      log(`[hostpairing] ${snap.id}: reveal does not match the commitment, refused`);
      return setStatus(snap.id, 'rejected');
    }
    const code = pairingCodeFor({ host, credentialId: snap.credentialId, publicKey: snap.publicKey, hostNonce: snap.hostNonce, phoneNonce });
    if (snap.offer) return confirmScanned(snap, code);
    if (!(await askHere({ code, label: snap.label, qr: false }))) {
      await setStatus(snap.id, 'rejected');
      if (++rejections >= MAX_REJECTIONS) closeFor('rejected too often');
      return;
    }
    await finish(snap);
  }

  async function readOnce() {
    const data = await pendingRows();
    if (!data) return;
    const started = generation;
    // One dialog at a time, in arrival order.
    for (const row of data) {
      if (!isOpen() || started !== generation) return;
      if (!isObject(row) || typeof row.id !== 'string') continue;
      const snap = challenged.get(row.id);
      if (snap) {
        if (row.phone_nonce) await reveal(row, snap);
        else if (now() - snap.at > REVEAL_MS) {
          challenged.delete(row.id);
          await setStatus(row.id, 'rejected');
        }
      } else if ((row.host_nonce ?? null) === null && (row.phone_nonce ?? null) === null) {
        await (mode === 'qr' ? takeOffer(row) : challenge(row));
      } else {
        // Challenged by an earlier run or by someone else: clear it, so junk rows
        // can't fill the batch and hide a real request.
        await setStatus(row.id, 'rejected');
      }
    }
  }

  /** One read at a time; never rejects. */
  function read() {
    if (!isOpen()) return Promise.resolve();
    if (!running) {
      running = readOnce()
        .catch((err) => log(`[hostpairing] read crashed: ${errText(err)}`))
        .finally(() => (running = null));
    }
    return running;
  }

  function schedule() {
    clearTimer(timer);
    timer = setTimer(async () => {
      timer = null;
      if (!isOpen()) return close();
      await read();
      if (isOpen()) schedule();
    }, mode === 'qr' ? QR_POLL_MS : POLL_MS);
  }

  function close() {
    const wasOpen = openUntil !== 0;
    openUntil = 0;
    generation++;
    clearTimer(timer);
    timer = null;
    challenged.clear();
    secrets = [];
    if (wasOpen) onClosed();
  }

  return {
    /**
     * Opens (or extends) the pairing window in one mode. Switching drops the
     * other mode's requests and QR codes.
     * @param {'code'|'qr'} [next]
     */
    open(next = 'code') {
      if (next !== mode) secrets = [];
      mode = next;
      generation++;
      openUntil = now() + WINDOW_MS;
      challenges = 0;
      rejections = 0;
      noise = 0;
      answered = new Set();
      challenged.clear();
      log(`[hostpairing] pairing window open (10 min, ${mode})`);
      read();
      schedule();
    },
    /** A fresh one-time secret for the next QR code, or null outside QR mode. */
    newSecret() {
      if (!isOpen() || mode !== 'qr') return null;
      const secret = random(SECRET_BYTES).toString('base64url');
      const live = secrets.filter((s) => s.until > now());
      secrets = [...live, { secret, until: now() + SECRET_TTL_MS }].slice(-MAX_SECRETS);
      return secret;
    },
    close,
    isOpen,
    read,
  };
}

module.exports = {
  createHostPairing,
  parseRequest,
  commitmentOf,
  pairingCodeFor,
  readPairedKeys,
  hasPairedPhone,
  addKey,
  forgetAll,
  proofOf,
  WINDOW_MS,
  SECRET_TTL_MS,
};
