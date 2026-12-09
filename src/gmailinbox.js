// ============================================================================
// LunaCore - Gmail inbox client for the cleanup on Antigravity (gmail.modify)
// ----------------------------------------------------------------------------
// The inbox cleanup on a Claude model reads and trashes through the claude.ai
// Gmail connector (src/missionmail.js). agy has no such connector and no tool
// allow-list, so on agy LunaCore talks to Gmail itself and the model only
// sorts plain text:
//   - listInbox(): the threads of an inbox query, rebuilt field by field from
//     their metadata (From / Subject / Date headers + Gmail's snippet). Bodies
//     and attachments are never fetched;
//   - trashThread(): moves ONE thread to Gmail's trash (reversible for 30
//     days). There is no send, no permanent delete, no label call here.
//
// A SEPARATE grant (src/gmailsend.js createGmailGrant), like the send and the
// reply-reader grants: scope 'openid email .../gmail.modify' (the narrowest
// scope that can trash), its own encrypted token file
// gmail-inbox-token.local.json, so connecting it never widens the others and
// disconnecting it never touches them.
// ============================================================================

'use strict';

const { createGmailGrant, GmailError, gmailId, FETCH_TIMEOUT_MS } = require('./gmailsend');

const MODIFY_SCOPE = 'https://www.googleapis.com/auth/gmail.modify';
const SCOPE = `openid email ${MODIFY_SCOPE}`;
const TOKEN_FILE = 'gmail-inbox-token.local.json';
const API = 'https://gmail.googleapis.com/gmail/v1/users/me';

/** Same cap as the cleanup config's maxThreads. */
const MAX_THREADS = 100;
/** Metadata requests in flight at once: well under Gmail's per-user quota. */
const PARALLEL_FETCHES = 8;
const MAX_HEADER_CHARS = 200;
const MAX_SNIPPET_CHARS = 300;

// eslint-disable-next-line no-control-regex
const oneLine = (v, max) => String(v == null ? '' : v).replace(/[\x00-\x1f\x7f\u2028\u2029]+/g, ' ').trim().slice(0, max);

/** Gmail's snippet is HTML-escaped text; the common entities become characters again. */
function unescapeSnippet(s) {
  return String(s || '')
    .replace(/&#(\d{1,6});/g, (_m, n) => {
      const code = Number(n);
      return code > 31 && code < 0x110000 ? String.fromCodePoint(code) : ' ';
    })
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

/** The value of header `name` (lower case, matched case-insensitively) in one message, or ''. */
function header(message, name) {
  const list = message && message.payload && Array.isArray(message.payload.headers) ? message.payload.headers : [];
  const hit = list.find((h) => h && typeof h.name === 'string' && h.name.toLowerCase() === name);
  return hit && typeof hit.value === 'string' ? hit.value : '';
}

/**
 * One thread's metadata (untrusted Gmail API object) -> the row the model
 * sees and the widget shows. Subject from the first message, sender and date
 * from the newest. Null when the id is unusable.
 * @returns {{threadId:string, from:string, subject:string, date:string, snippet:string, messages:number}|null}
 */
function normalizeThread(raw) {
  const threadId = gmailId(raw && raw.id);
  if (!threadId) return null;
  const messages = Array.isArray(raw.messages) ? raw.messages : [];
  const first = messages[0] || null;
  const last = messages[messages.length - 1] || null;
  const snippet = (last && typeof last.snippet === 'string' ? last.snippet : raw.snippet) || '';
  return {
    threadId,
    from: oneLine(header(last, 'from'), MAX_HEADER_CHARS),
    subject: oneLine(header(first, 'subject'), MAX_HEADER_CHARS),
    date: oneLine(header(last, 'date'), MAX_HEADER_CHARS),
    snippet: oneLine(unescapeSnippet(snippet), MAX_SNIPPET_CHARS),
    messages: messages.length,
  };
}

/**
 * The typed reason of a failed Gmail API reply. A 403 because the Gmail API
 * is off in the user's Cloud project gets its own reason, since the fix is a
 * switch in the Cloud console, not a reconnect.
 */
function failureOf(status, body) {
  if (status === 401) return 'gmail-auth';
  if (status === 404) return 'gmail-gone';
  if (status === 429) return 'rate-limited';
  if (status === 403) {
    const err = body && typeof body === 'object' ? body.error : null;
    const reasons = err && Array.isArray(err.errors) ? err.errors.map((e) => e && e.reason) : [];
    const text = err && typeof err.message === 'string' ? err.message : '';
    if (reasons.includes('accessNotConfigured') || /has not been used|is disabled/i.test(text)) return 'gmail-api-disabled';
    return 'gmail-scope';
  }
  return 'gmail-failed';
}

/**
 * @param {{fetchImpl?:Function, openExternal?:Function, safeStorage?:object,
 *   clientPath?:string, tokenPath?:string, redirectServer?:Function}} [deps]
 *   Injectable so tests never touch the network, a browser or the keychain.
 */
function createGmailInbox(deps = {}) {
  const grant = createGmailGrant({ scope: SCOPE, requiredScope: MODIFY_SCOPE, tokenName: TOKEN_FILE }, deps);

  /** One authorised Gmail API call; the parsed JSON body, or a GmailError. */
  async function api(method, path, query = null) {
    const token = await grant.accessToken();
    const url = `${API}${path}${query ? `?${query}` : ''}`;
    let res;
    try {
      res = await grant.fetch(url, {
        method,
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
    } catch (err) {
      throw new GmailError('gmail-network', err && err.message);
    }
    const body = await res.json().catch(() => ({}));
    if (res.status === 401) grant.invalidate();
    // The detail names the method and status only - never a thread id or the query.
    if (!res.ok) throw new GmailError(failureOf(res.status, body), `HTTP ${res.status} on ${method}`);
    return body && typeof body === 'object' ? body : {};
  }

  function threadMeta(id) {
    const query = new URLSearchParams([
      ['format', 'metadata'],
      ['metadataHeaders', 'From'],
      ['metadataHeaders', 'Subject'],
      ['metadataHeaders', 'Date'],
    ]);
    return api('GET', `/threads/${encodeURIComponent(id)}`, query.toString());
  }

  /**
   * Up to `max` threads matching `query`, newest first, as normalizeThread rows.
   * A thread that vanished between the list and its fetch (404) is skipped.
   * @param {{query:string, max:number}} req
   */
  async function listInbox({ query, max }) {
    const limit = Math.min(Math.max(Math.trunc(Number(max)) || 1, 1), MAX_THREADS);
    const listQuery = new URLSearchParams({ q: String(query || ''), maxResults: String(limit) });
    const list = await api('GET', '/threads', listQuery.toString());
    const ids = (Array.isArray(list.threads) ? list.threads : []).map((t) => gmailId(t && t.id)).filter(Boolean).slice(0, limit);
    const rows = [];
    for (let i = 0; i < ids.length; i += PARALLEL_FETCHES) {
      const metas = await Promise.all(
        ids.slice(i, i + PARALLEL_FETCHES).map((id) =>
          threadMeta(id).catch((err) => {
            if (err && err.reason === 'gmail-gone') return null;
            throw err;
          })
        )
      );
      for (const meta of metas) {
        const row = meta ? normalizeThread(meta) : null;
        if (row) rows.push(row);
      }
    }
    return rows;
  }

  /** Moves one thread to the trash. Throws a GmailError on failure. */
  async function trashThread(threadId) {
    const id = gmailId(threadId);
    if (!id) throw new GmailError('gmail-failed', 'bad thread id');
    await api('POST', `/threads/${encodeURIComponent(id)}/trash`);
  }

  return { status: grant.status, connect: grant.connect, disconnect: grant.revoke, listInbox, trashThread };
}

module.exports = { createGmailInbox, normalizeThread, failureOf, SCOPE, MODIFY_SCOPE, TOKEN_FILE, MAX_THREADS };
