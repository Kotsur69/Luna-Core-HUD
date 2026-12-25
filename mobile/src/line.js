// ============================================================================
// LunaCore phone - whether the app talks to the server right now
// ----------------------------------------------------------------------------
// The app also opens without a network, on what this device keeps. It then has
// to say so, and to pull once the line is back: the network alone is not
// enough, an expired session must be refreshed first (cloud.reachable()).
// ============================================================================

/**
 * @param {{reachable: () => Promise<boolean>, onChange: (offline: boolean) => void}} deps
 * @returns {{check: () => Promise<'online'|'back'|'offline'>}} 'back' = was offline until this check
 */
export function createLine({ reachable, onChange }) {
  let offline = false;
  let seq = 0;

  async function check() {
    const mine = ++seq;
    let ok = false;
    try {
      ok = await reachable();
    } catch (err) {
      console.warn('[line] the session check failed, shown as offline:', err && err.message);
    }
    // A newer check already answered or is about to: it decides what is shown.
    if (mine !== seq || offline === !ok) return ok ? 'online' : 'offline';
    offline = !ok;
    onChange(offline);
    return ok ? 'back' : 'offline';
  }

  return { check };
}
