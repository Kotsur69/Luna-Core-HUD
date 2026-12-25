// ============================================================================
// LunaCore phone - the installed app moves to a new version by itself
// ----------------------------------------------------------------------------
// iOS wakes a home-screen app from memory for days without a page load, and
// only a page load looks for a new version. So: look when the app comes to
// the front, and once the new one is in charge, load it the next time the app
// comes to the front, never while something is being typed or paired.
// ============================================================================

const CHECK_EVERY_MS = 10 * 60 * 1000;

/** @param {{mayReload: () => boolean}} opts */
export function keepFresh({ mayReload }) {
  const sw = navigator.serviceWorker;
  if (!sw) return;
  // The very first worker taking charge is not a new version.
  const hadOne = Boolean(sw.controller);
  let stale = false;
  let checkedAt = Date.now();
  sw.addEventListener('controllerchange', () => {
    stale = hadOne;
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return;
    if (stale && mayReload()) {
      location.reload();
      return;
    }
    if (Date.now() - checkedAt < CHECK_EVERY_MS) return;
    checkedAt = Date.now();
    sw.getRegistration()
      .then((reg) => reg && reg.update())
      .catch(() => {});
  });
}
