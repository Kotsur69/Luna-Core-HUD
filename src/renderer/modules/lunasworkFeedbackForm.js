// ============================================================================
// LunaCore - Luna's Work: run feedback from the HUD (B17)
// ----------------------------------------------------------------------------
// The phone's feedback form, on the PC: free text for the current run, which
// the next iteration triages (cards, a scope decision, or a note). Unlike the
// "Steer card" box above it, nothing is added to the to-do list directly.
// Below it, the run's feedback items with their status (main sends them in
// the status as feedbackItems, from the HUD and the phone alike).
//
// Main cleans, caps and checks it exactly like the phone's (src/lunasworkansweripc.js);
// the author is always Mati. Every value is painted with textContent.
// ============================================================================

'use strict';

import { sfx } from './sound.js';
import { t } from './util.js';
import { answerErrorKey } from './lunasworkDecisionAnswer.js';

const STATUS_KEYS = new Set(['new', 'waiting', 'planned', 'built', 'verified', 'declined', 'noted']);
const MAX_SHOWN = 10;

/** The i18n key of one item's status ('new' for anything unknown). */
export function feedbackStatusKey(status) {
  return `lw.feedback.status.${STATUS_KEYS.has(status) ? status : 'new'}`;
}

/**
 * @param {HTMLElement} root the Settings overlay
 * @returns {{dispose: () => void}}
 */
export function mountLunasWorkFeedback(root) {
  const ui = {
    form: root.querySelector('#lw-feedback-form'),
    text: root.querySelector('#lw-feedback-text'),
    send: root.querySelector('#lw-feedback-send'),
    msg: root.querySelector('#lw-feedback-msg'),
    list: root.querySelector('#lw-feedback-list'),
  };
  if (Object.values(ui).some((v) => !v) || typeof window.lunacore.lunasworkFeedback !== 'function') return { dispose: () => {} };

  let status = { active: false, runId: null };
  let busy = false;

  const setMsg = (text, bad) => {
    ui.msg.textContent = text || '';
    ui.msg.hidden = !text;
    ui.msg.classList.toggle('is-bad', !!bad);
  };

  function paint() {
    const live = status.active === true && !!status.runId;
    ui.send.disabled = !live || busy;
    ui.text.disabled = !live;
    ui.text.placeholder = t(live ? 'lw.feedback.ph' : 'lw.feedback.noRun');
    const items = Array.isArray(status.feedbackItems) ? status.feedbackItems.slice(-MAX_SHOWN).reverse() : [];
    ui.list.replaceChildren(...items.map((item) => {
      const li = document.createElement('li');
      li.className = 'lw-run__decision';
      const state = document.createElement('span');
      state.className = 'lw-run__decision-kind';
      state.textContent = t(feedbackStatusKey(item.status)) + (item.author === 'client' ? ` · ${t('lw.feedback.client')}` : '');
      const text = document.createElement('span');
      text.className = 'lw-run__decision-q';
      text.textContent = item.text;
      li.append(state, text);
      return li;
    }));
    ui.list.hidden = items.length === 0;
  }

  async function submit(e) {
    e.preventDefault();
    const text = ui.text.value.trim();
    if (!text || busy || !status.runId) return;
    sfx.navClick();
    busy = true;
    paint();
    try {
      const res = await window.lunacore.lunasworkFeedback(status.runId, text);
      if (!res || !res.ok) {
        const key = answerErrorKey(res && res.reason);
        const msg = t(key);
        setMsg(msg === key ? t('lw.err.failed') : msg, true);
        return;
      }
      ui.text.value = '';
      setMsg(t('lw.feedback.sent'));
      if (res.status) status = res.status;
    } catch {
      setMsg(t('lw.err.failed'), true);
    } finally {
      busy = false;
      paint();
    }
  }

  async function load() {
    const res = await window.lunacore.lunasworkStatus();
    if (res && res.ok && res.status) {
      status = res.status;
      paint();
    }
  }

  ui.form.addEventListener('submit', submit);
  const off = window.lunacore.onLunasworkEvent((event) => {
    if (event && event.status) {
      status = event.status;
      paint();
    }
  });
  paint();
  load();
  return {
    dispose: () => {
      ui.form.removeEventListener('submit', submit);
      if (typeof off === 'function') off();
    },
  };
}
