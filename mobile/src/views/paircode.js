// ============================================================================
// LunaCore phone - pair a host without a camera (type the name, compare 6 digits)
// ----------------------------------------------------------------------------
// The way in when the QR code (pair.js) can't be scanned. On the PC the window
// has to be switched to "No camera" first: while it shows a QR code it takes
// no other request. The host stores the key only once confirmed there.
// ============================================================================

import { h } from '../dom.js';
import { t, tf } from '../i18n.js';
import { pairWithHost, HOST_RE } from '../hostpair.js';

const MAX_SUGGESTIONS = 16;

/** Machine names from `host` snapshot rows (raw, untrusted). */
function knownHosts(rows) {
  const names = (Array.isArray(rows) ? rows : []).map((r) => r && r.machine).filter((m) => typeof m === 'string' && HOST_RE.test(m));
  return [...new Set(names)].slice(0, MAX_SUGGESTIONS);
}

/**
 * @param {{cloud: object, label: string, isGone: () => boolean, onPaired: (host: string) => void, failText: (err: unknown) => string}} deps
 * @returns {{el: HTMLElement, setHosts: (rows: unknown) => void}}
 */
export function codeForm({ cloud, label, isGone, onPaired, failText }) {
  let busy = false;
  const list = h('datalist', { id: 'pair-hosts' });
  const input = h('input', { class: 'field', id: 'pair-host', type: 'text', list: 'pair-hosts', maxlength: '63', autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false', required: true });
  const status = h('p', { class: 'hint', role: 'status' });
  const code = h('p', { class: 'big-sm num', hidden: true, 'aria-live': 'polite' });
  const submit = h('button', { class: 'btn', type: 'submit' }, t('pairStart'));
  const say = (text, bad = false) => {
    status.textContent = text;
    status.classList.toggle('is-bad', bad);
  };

  const form = h('form', { class: 'stack-sm' }, h('p', { class: 'hint' }, t('pairCodeIntro')), h('label', { class: 'label', for: 'pair-host' }, t('pairHost')), input, list, submit, code, status);
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (busy) return;
    const host = input.value.trim();
    if (!HOST_RE.test(host)) return say(t('pairBadHost'), true);
    busy = true;
    submit.disabled = true;
    code.hidden = true;
    say(t('pairWaitHost'));
    try {
      const result = await pairWithHost({
        cloud,
        host,
        label,
        isCancelled: isGone,
        onCode: (c) => {
          code.textContent = `${c.slice(0, 3)} ${c.slice(3)}`;
          code.hidden = false;
          say(tf('pairCompare', { host }));
        },
      });
      if (result === 'confirmed') return onPaired(host);
      code.hidden = true;
      say(t(result === 'rejected' ? 'pairRejectedCode' : 'pairTimeout'), true);
    } catch (err) {
      code.hidden = true;
      say(failText(err), true);
    } finally {
      busy = false;
      submit.disabled = false;
    }
  });

  return {
    el: h('details', { class: 'card pair-code' }, h('summary', {}, t('pairNoCamera')), form),
    setHosts: (rows) => list.replaceChildren(...knownHosts(rows).map((m) => h('option', { value: m }))),
  };
}
