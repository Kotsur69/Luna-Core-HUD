// ============================================================================
// LunaCore - one "also apply to <CLI>" row of the setup widget
// ----------------------------------------------------------------------------
// The setup widget (claudesetup.js) has one row per CLI the applied Claude
// setup is mirrored into: Antigravity (agy) and Codex CLI. Each row is a
// toggle ("also apply after a switch"), a "Sync now" button and a status
// line; main does the work (src/setupmirror.js through the claudeSetup:*
// IPC). This module holds one row's state and paint; the widget owns the
// elements, the i18n keys (so its key test sees them) and when to render.
// All DOM text goes through textContent.
// ============================================================================

'use strict';

import { t } from './util.js';

const count = (n) => (Number.isInteger(n) && n >= 0 ? n : null);

/** An ISO time -> the local date and time, or '' when it does not parse. */
function whenText(iso) {
  const d = typeof iso === 'string' ? new Date(iso) : null;
  return d && Number.isFinite(d.getTime()) ? d.toLocaleString() : '';
}

/**
 * @param {{
 *   api: {status:string, setEnabled:string, sync:string},
 *   keys: {sync:string, syncing:string, synced:string, last:string, never:string, missing:string},
 *   errorKeys: Object<string,string>,
 *   isBlocked: () => boolean,
 *   onChange: () => void,
 * }} spec
 *   api: window.lunacore method names; errorKeys must hold `failed`;
 *   isBlocked: the Claude switch is busy (a preview, an apply or an open confirm)
 */
export function createMirrorRow({ api, keys, errorKeys, isBlocked, onChange }) {
  let data = null; // {available, enabled, profile, mirroredAt, lastError} | null before a good load
  let busy = false; // a toggle save or a manual sync is in flight
  let note = null; // {kind, key, params, detail} from the last sync this session
  let seq = 0; // a status answer older than the last toggle is dropped

  const bridgeFn = (name) => (window.lunacore && typeof window.lunacore[name] === 'function' ? window.lunacore[name] : null);

  /** A mirror answer (after a switch or a manual sync) -> the status line. */
  function resultNote(res) {
    if (res && res.ok) {
      const params = {
        name: typeof res.profile === 'string' && res.profile ? res.profile : '-',
        servers: count(res.servers) || 0,
        skills: count(res.skills) || 0,
        skipped: count(res.skipped) || 0,
      };
      return { kind: 'ok', key: keys.synced, params, detail: '' };
    }
    const code = res && typeof res.error === 'string' ? res.error : 'failed';
    const detail = res && typeof res.detail === 'string' ? res.detail : '';
    return { kind: 'error', key: errorKeys[code] || errorKeys.failed, params: {}, detail };
  }

  /** What the line shows: this session's last sync first, then the saved state. */
  function line() {
    if (busy) return { kind: 'info', key: keys.syncing, params: {}, detail: '' };
    if (note) return note;
    if (!data) return null;
    if (!data.available) return { kind: 'info', key: keys.missing, params: {}, detail: '' };
    if (data.lastError) return resultNote({ ok: false, ...data.lastError });
    if (data.profile) return { kind: 'info', key: keys.last, params: { name: data.profile, when: whenText(data.mirroredAt) }, detail: '' };
    return { kind: 'info', key: keys.never, params: {}, detail: '' };
  }

  /** Paints the row into {toggle, sync, status}. */
  function render({ toggle, sync, status }) {
    const blocked = !data || !data.available || busy || isBlocked();
    toggle.checked = !!(data && data.enabled);
    toggle.disabled = blocked;
    sync.disabled = blocked;
    sync.textContent = t(busy ? keys.syncing : keys.sync);
    const shown = line();
    if (!shown) {
      status.hidden = true;
      status.textContent = '';
      return;
    }
    const text = t(shown.key, shown.params);
    status.textContent = shown.detail ? `${text} (${shown.detail})` : text;
    status.classList.toggle('is-error', shown.kind === 'error');
    status.classList.toggle('is-ok', shown.kind === 'ok');
    status.hidden = false;
  }

  /** The mirror's state (installed, toggle, last sync). Independent of the profile list. */
  async function load() {
    const fn = bridgeFn(api.status);
    if (!fn) return;
    const mine = ++seq;
    let res = null;
    try {
      res = await fn();
    } catch {
      res = null;
    }
    if (mine !== seq) return;
    if (res && res.ok) data = res;
    // Keep what was loaded before; say that this read failed.
    else note = resultNote(res);
    onChange();
  }

  /** "Also apply to <CLI>": saved in main, which answers the new status. */
  async function toggle(wanted) {
    const fn = bridgeFn(api.setEnabled);
    if (!fn || !data || busy) {
      // The checkbox already flipped itself: paint the real state back.
      onChange();
      return;
    }
    busy = true;
    // A status read already in flight predates this toggle: drop its answer.
    seq += 1;
    onChange();
    let res = null;
    try {
      res = await fn(wanted === true);
    } catch {
      res = null;
    }
    busy = false;
    if (res && res.ok) {
      data = res;
      if (note && note.kind === 'error') note = null;
    } else {
      note = resultNote(res);
    }
    onChange();
  }

  /** "Sync now": mirrors the setup ~/.claude holds right now. */
  async function syncNow() {
    const fn = bridgeFn(api.sync);
    if (!fn || !data || busy || isBlocked()) return;
    busy = true;
    note = null;
    onChange();
    let res = null;
    try {
      res = await fn();
    } catch {
      res = null;
    }
    busy = false;
    note = resultNote(res);
    onChange();
    load();
  }

  return {
    load,
    toggle,
    sync: syncNow,
    render,
    /** The mirror's part of an apply() answer (or undefined when it did not run). */
    showResult(res) {
      if (res) note = resultNote(res);
    },
    /** A refresh shows the saved state again instead of this session's last sync. */
    clearNote() {
      note = null;
    },
  };
}
