// ============================================================================
// LunaCore phone - a pairing link in the page address (#pair/<host>/<secret>)
// ----------------------------------------------------------------------------
// The PC's QR code is a link, so a phone's own camera app opens it too. The
// secret in it leaves the address at once (history, screenshots, sharing). A
// phone that has to log in first keeps it for this tab only: the login comes
// back without the fragment.
// ============================================================================

import { readPairLink } from './hostpair.js';

const KEY = 'lunacore.pairlink';

/** Before the login page: holds the link of this tab until the login is back. */
export function keepPairLink() {
  if (!readPairLink(location.href)) return;
  try {
    sessionStorage.setItem(KEY, location.hash);
  } catch {
    // Private mode: scanning again after the login works too.
  }
}

/** After the login: puts a kept link back into the address, once. */
export function restorePairLink() {
  try {
    const hash = sessionStorage.getItem(KEY);
    sessionStorage.removeItem(KEY);
    if (hash && !readPairLink(location.href)) history.replaceState(null, '', hash);
  } catch {
    // Nothing kept.
  }
}

/** The link this page was opened with, taken out of the address; or null. */
export function takePairLink() {
  const link = readPairLink(location.href);
  if (link) history.replaceState(null, '', '#pair');
  return link;
}
