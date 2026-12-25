// ============================================================================
// LunaCore - Tab stays inside the dialog on top (renderer)
// ----------------------------------------------------------------------------
// One listener for every [role="dialog"][aria-modal="true"] in the page, so a
// new dialog needs no wiring: whichever visible one is on top keeps Tab and
// Shift+Tab. Capture phase on window, ahead of xterm.js: with the terminal
// focused behind an open dialog, Tab must not reach the session.
// ============================================================================

'use strict';

import { LEAVING_CLASS } from './motion.js';

const DIALOG = '[role="dialog"][aria-modal="true"]';
const FOCUSABLE =
  'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], summary, [tabindex]';

/** Drawn at all; the content of a closed <details> has a box, but is not. */
const isVisible = (node) => node.checkVisibility({ visibilityProperty: true });

/** The z-index of the outermost layer a dialog sits in (its overlay). */
function layerOf(dialog) {
  let layer = 0;
  for (let n = dialog; n && n !== document.body; n = n.parentElement) {
    const z = Number.parseInt(getComputedStyle(n).zIndex, 10);
    if (Number.isFinite(z)) layer = z;
  }
  return layer;
}

/** The open dialog on top: the highest layer, then the later one in the page. */
function topDialog() {
  let top = null;
  let topLayer = 0;
  for (const dialog of document.querySelectorAll(DIALOG)) {
    if (!isVisible(dialog) || dialog.closest(`.${LEAVING_CLASS}`)) continue;
    const layer = layerOf(dialog);
    if (top && layer < topLayer) continue;
    top = dialog;
    topLayer = layer;
  }
  return top;
}

function onTab(e) {
  if (e.key !== 'Tab' || e.ctrlKey || e.altKey || e.metaKey) return;
  const dialog = topDialog();
  if (!dialog) return;
  const items = [...dialog.querySelectorAll(FOCUSABLE)].filter((n) => n.tabIndex >= 0 && isVisible(n));
  if (!items.length) return;
  const first = items[0];
  const last = items[items.length - 1];
  const active = document.activeElement;
  const outside = !dialog.contains(active);
  if (!outside && active !== (e.shiftKey ? first : last)) return;
  e.preventDefault();
  if (outside) e.stopPropagation();
  (e.shiftKey ? last : first).focus();
}

window.addEventListener('keydown', onTab, true);
