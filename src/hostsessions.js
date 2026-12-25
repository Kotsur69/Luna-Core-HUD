// ============================================================================
// LunaCore - the phone chats this host can reopen (main, host mode)
// ----------------------------------------------------------------------------
// chat.resume needs the repo and the options a session was started with. The
// phone sends only the session id, so the host remembers them
// (src/hostchat.js): newest MAX_KNOWN sessions, in host-sessions.local.json,
// because a session outlives the host's process. Ids and options only, never a
// path or a text.
//
// The file is checked on the way in (malformed entries are dropped), and
// chat.resume checks the values again before anything runs. A file that can't
// be read right now is left alone, never written over as if it were empty.
// ============================================================================

'use strict';

const fs = require('fs');
const path = require('path');
const { readForWrite, saveJson } = require('./safefile');

const MAX_KNOWN = 50;
const SESSION_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const WORD_RE = /^[A-Za-z0-9._-]{1,80}$/;

const isWord = (v) => typeof v === 'string' && WORD_RE.test(v);

/** A stored entry -> [id, info], or null. */
function cleanEntry(e) {
  if (!e || typeof e !== 'object' || typeof e.id !== 'string' || !SESSION_RE.test(e.id)) return null;
  const { id, repoId, model, mode, approvalTimeoutMs } = e;
  if (![repoId, model, mode].every(isWord) || !Number.isSafeInteger(approvalTimeoutMs) || approvalTimeoutMs < 0) return null;
  return [id, { repoId, model, mode, approvalTimeoutMs }];
}

/**
 * @param {string|null} [file] null = this run's memory only
 * @param {{log?: (line: string) => void, read?: (file: string) => object|null}} [opts]
 * @returns {{get: (id: string) => {repoId: string, model: string, mode: string, approvalTimeoutMs: number}|null,
 *   put: (id: string, info: object) => void}} neither throws
 */
function createKnownSessions(file = null, { log = (l) => console.error(l), read = readForWrite } = {}) {
  /** id -> info, newest last */
  let known = new Map();
  let loaded = !file;

  const trimmed = (map) => new Map([...map].slice(-MAX_KNOWN));

  function load() {
    if (loaded) return;
    try {
      const doc = read(file); // null = missing or broken; throws when it can't be read
      const stored = (doc && Array.isArray(doc.sessions) ? doc.sessions : []).map(cleanEntry).filter(Boolean);
      const mine = new Set(known.keys());
      known = trimmed(new Map([...stored.filter(([id]) => !mine.has(id)), ...known]));
      loaded = true;
    } catch (err) {
      log(`[hostsessions] ${path.basename(file)} is unreadable, asked again later: ${err && (err.code || err.message)}`);
    }
  }

  return {
    get(id) {
      load();
      return known.get(id) || null;
    },
    put(id, info) {
      load();
      known = trimmed(new Map([...[...known].filter(([k]) => k !== id), [id, info]]));
      if (!file || !loaded) return;
      try {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        saveJson(file, { v: 1, sessions: [...known].map(([k, v]) => ({ id: k, ...v })) });
      } catch (err) {
        log(`[hostsessions] ${path.basename(file)} was not written: ${err && (err.code || err.message)}`);
      }
    },
  };
}

module.exports = { createKnownSessions, MAX_KNOWN };
