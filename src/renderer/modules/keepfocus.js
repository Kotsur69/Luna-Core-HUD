// ============================================================================
// LunaCore - keep the focus over a redraw (renderer)
// ----------------------------------------------------------------------------
// Several panels redraw by replacing all their nodes, on a timer or on an
// event from main. A box somebody is typing in then loses the focus, and the
// next keys go nowhere. A field that must survive carries `data-focus-key`;
// the redraw runs inside keepFocus(), which finds the same key again.
// ============================================================================

'use strict';

/**
 * Runs `rebuild` and gives the focus, caret and scroll position back to the
 * field in `root` that had them. A rebuild that focuses something itself wins.
 * @param {Element} root
 * @param {() => void} rebuild
 */
export function keepFocus(root, rebuild) {
  const active = document.activeElement;
  const key = active && active.dataset && root.contains(active) ? active.dataset.focusKey : undefined;
  if (!key) {
    rebuild();
    return;
  }
  const { selectionStart, selectionEnd, scrollTop } = active;
  rebuild();
  const now = document.activeElement;
  if (now && now !== document.body) return;
  const field = [...root.querySelectorAll('[data-focus-key]')].find((n) => n.dataset.focusKey === key);
  if (!field) return;
  field.focus({ preventScroll: true });
  // null for the types without a caret position (number, email).
  if (typeof selectionStart === 'number') field.setSelectionRange(selectionStart, selectionEnd);
  field.scrollTop = scrollTop;
}
