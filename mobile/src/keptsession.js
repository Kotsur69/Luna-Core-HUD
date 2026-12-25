// ============================================================================
// LunaCore phone - the login kept on this device
// ----------------------------------------------------------------------------
// supabase-js stores the session in localStorage and removes it only when the
// server refuses it (or on logout). An access token lives about an hour; with
// no network it can't be refreshed, and getSession() then answers "no session"
// after 25 s of retries. This reads the stored session itself, so the app can
// tell "offline" from "logged out" at once.
//
// What it says is only whose data this device holds: enough to open the app on
// its own cache, never enough to call the server (cloud.js signedIn()).
// ============================================================================

/** supabase-js refreshes a token this close to its expiry (auth-js EXPIRY_MARGIN_MS). */
const REFRESH_MARGIN_MS = 90 * 1000;

/** supabase-js's own default key, named so both sides surely use the same one. */
export const sessionKey = (url) => `sb-${new URL(url).hostname.split('.')[0]}-auth-token`;

const isObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

/**
 * The stored session, or null when there is none or it is malformed.
 * @param {string} key sessionKey(url)
 * @returns {{user: {id: string, email: string, user_metadata: object}, needsRefresh: boolean}|null}
 */
export function keptSession(key, now = Date.now()) {
  let raw;
  try {
    raw = JSON.parse(localStorage.getItem(key));
  } catch {
    return null; // private mode, or not JSON: supabase-js can't use it either
  }
  if (!isObject(raw) || typeof raw.access_token !== 'string' || typeof raw.refresh_token !== 'string' || !Number.isFinite(raw.expires_at)) return null;
  const { user } = raw;
  if (!isObject(user) || typeof user.id !== 'string' || !user.id) return null;
  return {
    user: { id: user.id, email: typeof user.email === 'string' ? user.email : '', user_metadata: isObject(user.user_metadata) ? user.user_metadata : {} },
    needsRefresh: raw.expires_at * 1000 - now < REFRESH_MARGIN_MS,
  };
}

/** Takes the session off this device. */
export function forgetSession(key) {
  try {
    localStorage.removeItem(key);
  } catch {
    // Private mode: nothing was kept.
  }
}
