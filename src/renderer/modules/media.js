// ============================================================================
// LunaCore - Media Deck: now-playing display + transport/volume controls
// ----------------------------------------------------------------------------
// ACTION INJECTOR, not Passive Observer - every button here causes an
// explicit OS-level effect (play/pause/skip, volume). Still never touches the
// PTY: window.lunacore.mediaCommand() is a wholly separate IPC path from
// pty:write/pty:command (see src/main.js's media:command handler).
//
// App-scoped like usage.js/telemetry.js, NOT per-tab like activefiles.js/
// sessiontimeline.js - one Windows box, one system volume, one "current"
// media session regardless of how many terminal tabs are open. So: no
// registerSessionView, no per-tab bucket, no modal - see feeds.js's own
// comment on why this bypasses sessions.js entirely.
//
// The template (index.html #w-media) is a fixed shape, unlike usage.js's
// dynamically-built list - so mount() only grabs element references and
// render() only ever updates textContent/value/classList, never rebuilds via
// innerHTML. That also means a media:update tick landing mid volume-drag
// can't yank the slider out from under the user - see the volume slider's
// `change` (not `input`) listener below, same choice termcustom.js's own
// sound-volume slider already makes.
// ============================================================================

'use strict';

import { t } from './util.js';
import { onLangChange, onMediaUpdate } from './bus.js';
import { defineWidget } from './registry.js';
import { watchFeed } from './feedwatch.js';

const TITLE_MAX = 40;
const ARTIST_MAX = 32;

let els = null;
let latest = null; // {title, artist, appId, isPlaying} | null - now playing
let volumeState = null; // {level, muted} | null

/** Truncates a label to `max` chars with an ellipsis. Pure, exported for tests. */
export function truncateLabel(text, max) {
  const str = typeof text === 'string' ? text : '';
  if (str.length <= max) return str;
  return `${str.slice(0, Math.max(0, max - 1))}…`;
}

/**
 * Pure view-model for the Media Deck now-playing section.
 * Truthfully reports when no supported player is running (noting Spotify /
 * Apple Music on macOS) or when an explicit unsupported state is received.
 * @param {{ title?: string, artist?: string, appId?: string, isPlaying?: boolean, unsupported?: boolean, reason?: string }|null} state
 * @param {string} [platform]
 * @returns {{ empty: boolean, title: string, artist: string, emptyKey: string|null, transportDisabled: boolean, skipDisabled: boolean, playIcon: string }}
 */
export function mediaInfoView(state, platform) {
  const isMac =
    (typeof platform === 'string' && platform === 'darwin') ||
    (platform === undefined && typeof window !== 'undefined' && window.lunacore && window.lunacore.platform === 'darwin');
  if (state && state.unsupported === true) {
    return {
      empty: true,
      title: '',
      artist: '',
      emptyKey: state.reason === 'macos' ? 'media.macUnsupported' : 'media.empty',
      transportDisabled: true,
      skipDisabled: true,
      playIcon: '▶',
    };
  }
  if (!state || (!state.title && !state.artist)) {
    return {
      empty: true,
      title: '',
      artist: '',
      emptyKey: isMac ? 'media.empty.mac' : 'media.empty',
      transportDisabled: true,
      skipDisabled: false,
      playIcon: '▶',
    };
  }
  return {
    empty: false,
    title: truncateLabel(state.title, TITLE_MAX),
    artist: truncateLabel(state.artist, ARTIST_MAX),
    emptyKey: null,
    transportDisabled: false,
    skipDisabled: false,
    playIcon: state.isPlaying ? '⏸' : '▶',
  };
}

function renderInfo() {
  if (!els) return;
  const view = mediaInfoView(latest);
  els.title.textContent = view.title;
  els.artist.textContent = view.artist;
  els.empty.textContent = view.emptyKey ? t(view.emptyKey) : '';
  els.empty.style.display = view.empty ? '' : 'none';
  els.playpause.disabled = view.transportDisabled;
  els.playpause.textContent = view.playIcon;
  els.prev.disabled = view.skipDisabled;
  els.next.disabled = view.skipDisabled;
}

function renderVolume() {
  if (!els) return;
  if (!volumeState) return;
  els.volume.value = String(volumeState.level);
  els.mute.textContent = volumeState.muted ? '\u{1F507}' : '\u{1F50A}';
  els.mute.classList.toggle('is-muted', volumeState.muted);
}

/** Flags (or clears) a failed mute toggle on the button: red outline + tooltip. */
function setMuteError(failed) {
  if (!els) return;
  els.mute.classList.toggle('is-error', failed);
  els.mute.title = t(failed ? 'media.muteError' : 'media.mute');
}

async function refreshVolume() {
  const v = await window.lunacore.mediaCommand({ type: 'volume', action: 'get' });
  if (v) {
    volumeState = v;
    renderVolume();
  }
}

defineWidget({
  id: 'media',
  titleKey: 'media.title',
  template: 'w-media',
  mount(root) {
    els = {
      title: root.querySelector('#media-title'),
      artist: root.querySelector('#media-artist'),
      empty: root.querySelector('#media-empty'),
      prev: root.querySelector('#media-prev'),
      playpause: root.querySelector('#media-playpause'),
      next: root.querySelector('#media-next'),
      mute: root.querySelector('#media-mute'),
      volume: root.querySelector('#media-volume'),
    };

    const offMedia = onMediaUpdate((state) => {
      latest = state;
      renderInfo();
    });
    // Main reads the player only while the deck is on screen, and at once when it comes back.
    const offWatch = watchFeed('media', root.querySelector('.media-deck'));
    const offLang = onLangChange(renderInfo);

    els.prev.addEventListener('click', () => {
      window.lunacore.mediaCommand({ type: 'transport', action: 'prev' });
    });
    els.playpause.addEventListener('click', async () => {
      // Optimistic flip: the real state confirmation now arrives fast (main.js
      // forces an immediate re-poll after the command lands), but that's still
      // a PowerShell round-trip away - flip the icon now so the click doesn't
      // feel dead, and revert if the command actually failed.
      if (!latest) return;
      const prev = latest;
      latest = { ...latest, isPlaying: !latest.isPlaying };
      renderInfo();
      const ok = await window.lunacore.mediaCommand({ type: 'transport', action: 'toggle' });
      if (!ok) {
        latest = prev;
        renderInfo();
      }
    });
    els.next.addEventListener('click', () => {
      window.lunacore.mediaCommand({ type: 'transport', action: 'next' });
    });
    els.mute.addEventListener('click', async () => {
      // The PowerShell round trip can take 10 s+ on a slow machine. Disable
      // the button meanwhile so a second click can't queue a second toggle
      // that silently undoes the first.
      if (els.mute.disabled) return;
      const button = els.mute;
      button.disabled = true;
      button.setAttribute('aria-busy', 'true');
      let v = null;
      try {
        v = await window.lunacore.mediaCommand({ type: 'volume', action: 'mute' });
      } catch (err) {
        console.warn('[media] mute toggle failed:', err);
      } finally {
        button.disabled = false;
        button.removeAttribute('aria-busy');
      }
      if (v) {
        setMuteError(false);
        volumeState = v;
        renderVolume();
        return;
      }
      // Keep the previous state, flag the failure (main logs the reason),
      // then re-read in case the toggle landed but its reply did not.
      setMuteError(true);
      refreshVolume();
    });
    els.volume.addEventListener('change', async () => {
      const v = await window.lunacore.mediaCommand({
        type: 'volume',
        action: 'set',
        value: Number(els.volume.value),
      });
      if (v) {
        volumeState = v;
        renderVolume();
      }
    });

    renderInfo();
    refreshVolume();

    return () => {
      offMedia();
      offWatch();
      offLang();
      els = null;
    };
  },
});
