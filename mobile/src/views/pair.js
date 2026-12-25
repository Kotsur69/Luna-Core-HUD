// ============================================================================
// LunaCore phone - pair a host by its QR code
// ----------------------------------------------------------------------------
// Scan the code on the PC's screen, tap once for Face ID, click Confirm on the
// PC. The code carries the PC's name and a one-time secret (hostpair.js
// pairByCode), so nothing is typed or compared. A code opened with the phone's
// own camera app lands here too, with the scan already done. Without a camera
// the 6-digit way is folded below (paircode.js).
// ============================================================================

import { h, icon, ICONS } from '../dom.js';
import { t, tf } from '../i18n.js';
import { pairByCode, readPairLink } from '../hostpair.js';
import { takePairLink } from '../pairlink.js';
import { startScan } from '../scan.js';
import { codeForm } from './paircode.js';

/** What the PC calls this phone while it asks. */
function deviceLabel(ua = navigator.userAgent) {
  if (/iPad/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)) return 'iPad';
  return /Android/.test(ua) ? 'Android' : 'iPhone';
}

/** iOS Safari in a tab, not the app from the home screen. */
const inIosBrowser = () => (/iPhone|iPod/.test(navigator.userAgent) || deviceLabel() === 'iPad') && navigator.standalone !== true && !matchMedia('(display-mode: standalone)').matches;

/** The message for a failed passkey or a failed request. */
function failText(err) {
  const reason = err && err.message;
  if (reason === 'pair-unsupported') return t('pairUnsupported');
  return t(err && err.name === 'NotAllowedError' ? 'pairCancelled' : 'pairFailed');
}

/**
 * @param {HTMLElement} main
 * @param {{cloud: object, toast: (m: string, bad?: boolean) => void}} deps
 * @returns {{refresh: () => Promise<void>}}
 */
export function mountPair(main, { cloud, toast }) {
  let gone = false;
  let stopScan = () => {};
  const label = deviceLabel();
  const stage = h('section', { class: 'card pair-stage', 'aria-live': 'polite' });
  const show = (...nodes) => stage.replaceChildren(...nodes.filter(Boolean));
  const title = (text) => h('h2', { class: 'pair-title' }, text);

  // ---- the stages, in order ----

  function start(problem = '') {
    show(
      title(t('pairTitle')),
      problem ? h('p', { class: 'banner is-bad', role: 'alert' }, problem) : null,
      h('ol', { class: 'pair-steps' }, h('li', {}, t('pairStep1')), h('li', {}, t('pairStep2')), h('li', {}, t('pairStep3'))),
      h('button', { class: 'btn btn-primary pair-go', type: 'button', onclick: scan }, icon(ICONS.scan), t(problem ? 'pairScanAgain' : 'pairScan')),
    );
  }

  async function scan() {
    const video = h('video', { class: 'pair-video', muted: true, playsinline: true, 'aria-label': t('pairCamera') });
    video.muted = true; // iOS plays inline without a tap only when the property is set
    const hint = h('p', { class: 'hint' }, t('pairAim'));
    let found = null;
    let cancelled = false;
    const cancel = () => {
      cancelled = true;
      stopScan();
      start();
    };
    show(title(t('pairScan')), h('div', { class: 'pair-view' }, video, h('span', { class: 'pair-frame', 'aria-hidden': 'true' })), hint, h('button', { class: 'btn btn-ghost', type: 'button', onclick: cancel }, t('cancel')));
    try {
      const stop = await startScan(video, {
        onText: (text) => {
          const link = readPairLink(text);
          if (!link) hint.textContent = t('pairNotACode');
          else found = link;
          return Boolean(link);
        },
        onStop: () => {
          if (cancelled || gone) return;
          if (found) offer(found);
          else start();
        },
      });
      stopScan = stop;
      // Cancelled or left while the camera was still asking for permission.
      if (cancelled || gone) stop();
    } catch (err) {
      if (cancelled || gone) return;
      start(t(err && err.name === 'NotAllowedError' ? 'pairCameraDenied' : 'pairCameraFailed'));
    }
  }

  /**
   * The code is read. A tap is needed here: iOS makes a passkey only right after one.
   * `opened`: the phone's camera app opened the link, on iOS always in Safari,
   * whose storage the home-screen app does not share.
   */
  function offer(link, opened = false) {
    if (link.origin !== location.origin) return start(tf('pairOtherSite', { site: link.origin.replace('https://', '') }));
    const go = h('button', { class: 'btn btn-primary pair-go', type: 'button', onclick: () => pair(link) }, icon(ICONS.key), t('pairWithFaceId'));
    show(title(link.host), h('p', { class: 'hint' }, t('pairFound')), opened && inIosBrowser() ? h('p', { class: 'hint is-warn' }, t('pairInApp')) : null, go, h('button', { class: 'btn btn-ghost', type: 'button', onclick: () => start() }, t('cancel')));
    go.focus({ preventScroll: true });
  }

  async function pair({ host, secret }) {
    show(title(host), h('p', { class: 'pair-wait' }, h('span', { class: 'spinner', 'aria-hidden': 'true' }), t('pairMakingKey')));
    try {
      const result = await pairByCode({
        cloud,
        host,
        secret,
        label,
        isCancelled: () => gone,
        onCode: (c) =>
          show(
            title(host),
            h('p', { class: 'pair-wait' }, h('span', { class: 'spinner', 'aria-hidden': 'true' }), t('pairConfirmThere')),
            h('p', { class: 'pair-digits num' }, `${c.slice(0, 3)} ${c.slice(3)}`),
          ),
      });
      if (gone) return;
      if (result === 'confirmed') return paired(host);
      start(t(result === 'rejected' ? 'pairRejected' : 'pairTimeout'));
    } catch (err) {
      if (!gone) start(failText(err));
    }
  }

  function paired(host) {
    toast(tf('pairDone', { host }));
    show(h('span', { class: 'pair-ok', 'aria-hidden': 'true' }, icon(ICONS.check)), title(tf('pairDone', { host })), h('p', { class: 'hint' }, t('pairDoneHint')), h('a', { class: 'btn btn-primary pair-go', href: '#host' }, t('pairOpenHost')));
  }

  // ---- mount ----

  const byCode = codeForm({ cloud, label, isGone: () => gone, onPaired: paired, failText });
  main.replaceChildren(h('div', { class: 'stack' }, stage, byCode.el));
  const link = takePairLink();
  if (link) offer(link, true);
  else start();

  // Leaving the page (a fresh mount replaces this node) stops the camera and the polling.
  new MutationObserver((_m, obs) => {
    if (main.isConnected) return;
    gone = true;
    stopScan();
    obs.disconnect();
  }).observe(document.body, { childList: true, subtree: true });

  async function refresh() {
    byCode.setHosts(await cloud.snapshots('host').catch(() => cloud.cachedSnapshots('host')));
  }

  return { refresh };
}
