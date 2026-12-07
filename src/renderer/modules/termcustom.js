// ============================================================================
// LunaCore - Settings overlay (Ctrl+L)
// ----------------------------------------------------------------------------
// DONE_TERMINAL_CUSTOMIZER_PLAN.md. Mirrors palette.js's shape exactly - the only
// other standalone (non-widget-registry) overlay in this codebase: markup is
// static in index.html (not a <template>), so elements are queried once at
// module load time, and Escape/backdrop-click/global-keybind all follow the
// same pattern palette.js already established for Ctrl+K.
//
// 2026-08-13 (Mati): expanded from terminal-appearance-only into a general
// Settings overlay - sound (toggle/volume/keystroke variant/"all done"
// minutes/read-output) and the boot-sequence toggle moved here from
// appearance.js's left panel, which was getting crowded. File/module/element
// ids kept the historical "termcustom" name; only the user-visible title text
// changed (see i18n.js's `termcustom.title`).
// ============================================================================

'use strict';

import { term, applyTerminalAppearance, setScreenshotPasteEnabled } from './terminals.js';
import { mountBoot, startBoot } from './boot.js';
import { mountNotify } from './notify.js';
import { mountEditorAutosave } from './editorautosave.js';
import { mountHubSettings, refreshHubSyncLine } from './hubsettings.js';
import { mountUsageVisibilitySettings } from './usagevisibilitysettings.js';
import { mountReportModelSettings } from './reportmodelsettings.js';
import { mountAutoCompactSettings } from './autocompact.js';
import { mountOrchestraSettings } from './orchestrasettings.js';
import { mountLunasWorkSettings } from './lunaswork.js';
import { mountLunasWorkKeys } from './lunasworkKeys.js';
import { mountMailSettings } from './mailsettings.js';
import { mountSurfaceAlpha } from './surfacealpha.js';
import { mountLmStudioSettings } from './lmstudiomodels.js';
import { mountProviderSettings } from './providersettings.js';
import { mountLunaSyncPicker } from './lunasyncpicker.js';
import { mountCcrSettings } from './ccrsettings.js';
import { mountSetupCenter, refresh as refreshSetupCenter } from './setupcenter.js';
import { applyLang } from './appearance.js';
import { MODIFIER_AXES, getModifiers, setModifier } from './modifiers.js';
import { sfx } from './sound.js';
import {
  setEnabled as setSynthEnabled,
  setVolume as setSynthVolume,
  setVariant as setSynthVariant,
  userKeystroke,
  preloadCurrentVariant,
} from './keysynth.js';
import { t } from './util.js';
import { onLangChange } from './bus.js';
import { closeWithExit, cancelExit } from './motion.js';
import { initSettingsNav } from './settingsnav.js';

const termcustomEl = document.getElementById('termcustom');
const els = {
  // Moved from appearance.js's w-appearance template (2026-08-19).
  langSwitcher: document.getElementById('termcustom-lang-switcher'),
  // v0.10 modifier axes. Keyed by MODIFIER_AXES[].key so the render and the
  // listeners below can both walk the table instead of naming all four twice.
  density: document.getElementById('termcustom-density'),
  fontPack: document.getElementById('termcustom-font-pack'),
  glow: document.getElementById('termcustom-glow'),
  motion: document.getElementById('termcustom-motion'),
  fontFamily: document.getElementById('termcustom-font-family'),
  fontFamilyCustomField: document.getElementById('termcustom-font-family-custom-field'),
  fontFamilyCustom: document.getElementById('termcustom-font-family-custom'),
  fontSize: document.getElementById('termcustom-font-size'),
  lineHeight: document.getElementById('termcustom-line-height'),
  letterSpacing: document.getElementById('termcustom-letter-spacing'),
  cursorStyle: document.getElementById('termcustom-cursor-style'),
  cursorBlink: document.getElementById('termcustom-cursor-blink'),
  scrollback: document.getElementById('termcustom-scrollback'),
  bgOpacity: document.getElementById('termcustom-bg-opacity'),
  bgBlur: document.getElementById('termcustom-bg-blur'),
  bgImagePick: document.getElementById('termcustom-bg-image-pick'),
  bgImageClear: document.getElementById('termcustom-bg-image-clear'),
  bgImageStatus: document.getElementById('termcustom-bg-image-status'),
  reset: document.getElementById('termcustom-reset'),
  // Moved from appearance.js's w-appearance template (2026-08-13).
  soundToggle: document.getElementById('sound-toggle'),
  voiceToggle: document.getElementById('voice-toggle'),
  soundVolume: document.getElementById('sound-volume'),
  soundKeystrokeVariant: document.getElementById('sound-keystroke-variant'),
  soundLongTaskMinutes: document.getElementById('sound-long-task-minutes'),
  soundReadOutputToggle: document.getElementById('sound-read-output-toggle'),
  voiceDuckToggle: document.getElementById('sound-voiceduck-toggle'),
  // Ctrl+V of an image -> a file path (src/screenshots.js). Lives here rather
  // than in its own module like boot.js/notify.js because it has no behaviour
  // of its own to own: the switch is the whole feature surface, and the state
  // it drives belongs to terminals.js.
  shotPasteField: document.getElementById('shotpaste-field'),
  shotPasteStatus: document.getElementById('shotpaste-status'),
  shotPasteToggle: document.getElementById('shotpaste-toggle'),
  // /ask local-model opt-in (src/uiprefs.js's askUseLocalModel). Same
  // field/status/toggle triple as shotPaste* above.
  askLocalModelField: document.getElementById('ask-local-model-field'),
  askLocalModelStatus: document.getElementById('ask-local-model-status'),
  askLocalModelToggle: document.getElementById('ask-local-model-toggle'),
  // Task intake MCP tools (src/uiprefs.js's todoToolsEnabled). Same triple.
  todoToolsField: document.getElementById('todotools-field'),
  todoToolsStatus: document.getElementById('todotools-status'),
  todoToolsToggle: document.getElementById('todotools-toggle'),
};

// The curated <option> values in index.html - anything else means "Custom…".
const CURATED_FONTS = new Set(
  Array.from(els.fontFamily.options)
    .map((o) => o.value)
    .filter((v) => v !== '__custom__')
);

// Mirrors uiprefs.js's DEFAULTS for the term* fields (§5) - same duplication
// appearance.js already accepts for theme/lang/sound (renderer has no access
// to the main-process module, only to what getUiPrefs() returns over IPC).
const IS_MAC = Boolean(typeof window !== 'undefined' && window.lunacore && window.lunacore.platform === 'darwin');
const TERM_DEFAULTS = {
  termFontFamily: IS_MAC
    ? 'SF Mono, Menlo, Monaco, "Courier New", monospace'
    : 'Cascadia Code, Consolas, "Courier New", monospace',
  termFontSize: 14,
  termLineHeight: 1.0,
  termLetterSpacing: 0,
  termCursorStyle: 'block',
  termCursorBlink: true,
  termScrollback: 5000,
  termBgOpacity: 100,
  termBgBlur: 0,
  termBgImage: null,
};

let termcustomOpen = false;

// Category rail + cross-category search (2026-10-22: the overlay grew from a
// narrow single column into a large grouped dialog). Owns only visibility -
// every control below is still queried and wired by its original id.
const settingsNav = initSettingsNav(termcustomEl);

const versionEl = document.getElementById('termcustom-version');
let versionShown = false;

/** Fills the footer's "LunaCore vX.Y.Z" once - the version cannot change while running. */
async function renderVersion() {
  if (versionShown || !versionEl) return;
  try {
    const status = await window.lunacore.getUpdateStatus();
    if (status && typeof status.version === 'string' && status.version) {
      versionEl.textContent = `LunaCore v${status.version}`;
      versionShown = true;
    }
  } catch {
    /* IPC failed - the footer just stays without a version until the next open */
  }
}

// Moved from appearance.js's module state (2026-08-13) - mirrors its role:
// module scope so a re-render (langChange, reopen) repaints from truth
// instead of the template's authored defaults.
let soundPrefs = {
  enabled: true,
  voiceEnabled: true,
  volume: 70,
  keystrokeVariant: 'mechanical',
  longTaskMinutes: 10,
  readOutputEnabled: false,
};

/** Repaints the sound controls (toggle, volume, keystroke variant, ...). */
function renderSoundSwitcher() {
  els.soundToggle.checked = soundPrefs.enabled;
  els.voiceToggle.checked = soundPrefs.voiceEnabled;
  els.soundVolume.value = soundPrefs.volume;
  els.soundKeystrokeVariant.value = soundPrefs.keystrokeVariant;
  els.soundLongTaskMinutes.value = soundPrefs.longTaskMinutes;
  els.soundReadOutputToggle.checked = soundPrefs.readOutputEnabled;
  els.voiceDuckToggle.checked = soundPrefs.voiceDuckingEnabled;
}

// Screenshot paste (src/screenshots.js). Mirrors uiprefs' default so a repaint
// that beats the async prefs load shows the feature as on, which is what it is.
let shotPasteEnabled = true;

/** Repaints the screenshot-paste switch from module state. */
function renderShotPaste() {
  els.shotPasteToggle.checked = shotPasteEnabled;
  els.shotPasteField.classList.toggle('is-armed', shotPasteEnabled);
  els.shotPasteStatus.textContent = t(shotPasteEnabled ? 'shotpaste.on' : 'shotpaste.off');
}

els.shotPasteToggle.addEventListener('change', () => {
  sfx.modeToggle();
  shotPasteEnabled = els.shotPasteToggle.checked;
  // terminals.js first, so the very next paste obeys the switch even if the
  // write to disk is still in flight.
  setScreenshotPasteEnabled(shotPasteEnabled);
  renderShotPaste();
  window.lunacore.setUiPrefs({ screenshotPasteEnabled: shotPasteEnabled });
});

// i18n rewrites the status span from its data-i18n key on a language change,
// which would strand it on "on" while the switch reads off - same repaint
// notify.js does, and for the same reason.
onLangChange(renderShotPaste);

// Task intake tools. On by default, mirroring uiprefs. Main reads the pref
// when a tab starts, so there is no live state to push anywhere else.
let todoToolsEnabled = true;

/** Repaints the to-do-tools switch from module state. */
function renderTodoTools() {
  els.todoToolsToggle.checked = todoToolsEnabled;
  els.todoToolsField.classList.toggle('is-armed', todoToolsEnabled);
  els.todoToolsStatus.textContent = t(todoToolsEnabled ? 'todotools.on' : 'todotools.off');
}

els.todoToolsToggle.addEventListener('change', () => {
  sfx.modeToggle();
  todoToolsEnabled = els.todoToolsToggle.checked;
  renderTodoTools();
  window.lunacore.setUiPrefs({ todoToolsEnabled });
});

onLangChange(renderTodoTools);

// /ask local-model opt-in. Off by default (src/uiprefs.js's askUseLocalModel) -
// mirrors this file's own default, so a repaint that beats the async prefs
// load shows the feature as off, which is what it is.
let askLocalModelEnabled = false;

/** Repaints the /ask local-model switch from module state. */
function renderAskLocalModel() {
  els.askLocalModelToggle.checked = askLocalModelEnabled;
  els.askLocalModelField.classList.toggle('is-armed', askLocalModelEnabled);
  els.askLocalModelStatus.textContent = t(askLocalModelEnabled ? 'ask.localModel.on' : 'ask.localModel.off');
}

els.askLocalModelToggle.addEventListener('change', () => {
  sfx.modeToggle();
  askLocalModelEnabled = els.askLocalModelToggle.checked;
  renderAskLocalModel();
  // Nothing to push into terminals.js (unlike screenshot paste above): this
  // setting is only ever read fresh, per call, by src/main.js's ask:query
  // handler - there is no live renderer-side behaviour to apply.
  window.lunacore.setUiPrefs({ askUseLocalModel: askLocalModelEnabled });
});

onLangChange(renderAskLocalModel);

/** Persists a partial prefs change AND repaints the live terminal (§4/§5). */
function persistAndApply(partial) {
  window.lunacore.setUiPrefs(partial);
  applyTerminalAppearance(partial);
}

/** Paints every control from a prefs object (§5 shape). */
function renderFromPrefs(prefs) {
  const isCurated = CURATED_FONTS.has(prefs.termFontFamily);
  els.fontFamily.value = isCurated ? prefs.termFontFamily : '__custom__';
  els.fontFamilyCustomField.hidden = isCurated;
  els.fontFamilyCustom.value = isCurated ? '' : prefs.termFontFamily;

  els.fontSize.value = prefs.termFontSize;
  els.lineHeight.value = prefs.termLineHeight;
  els.letterSpacing.value = prefs.termLetterSpacing;
  els.cursorStyle.value = prefs.termCursorStyle;
  els.cursorBlink.checked = prefs.termCursorBlink;
  els.scrollback.value = prefs.termScrollback;
  els.bgOpacity.value = prefs.termBgOpacity;
  els.bgBlur.value = prefs.termBgBlur;
  renderBgImageStatus(prefs.termBgImage);
}

/** Text-only feedback since a data: URI is meaningless to show as-is. */
function renderBgImageStatus(termBgImage) {
  els.bgImageStatus.textContent = termBgImage ? t('termcustom.bgImage.set') : t('termcustom.bgImage.none');
}

/**
 * Repaints the four modifier selects from modifiers.js's live state.
 *
 * From getModifiers(), never from a prefs object: modifiers.js already applied
 * and normalized these at startup, and an axis can also move from the console.
 * Reading its state is the only way the overlay cannot disagree with the screen.
 */
function renderModifiers() {
  const mods = getModifiers();
  for (const axis of MODIFIER_AXES) {
    const el = els[axis.key];
    if (el) el.value = mods[axis.key];
  }
}

/** Repaints the language select from the live i18n state (appearance.js owns applying it). */
function renderLangSwitcher() {
  els.langSwitcher.value = window.i18n.lang;
}

async function openTermcustom() {
  if (termcustomOpen) return;
  cancelExit(termcustomEl);
  termcustomOpen = true;
  termcustomEl.hidden = false;
  renderLangSwitcher();
  renderModifiers();
  // Before the prefs await below: the search box should take the keyboard on
  // the same frame the overlay appears, not after an IPC round trip.
  settingsNav.onOpen();
  renderVersion();
  // Setup rows re-probe on every open (main caches for a few seconds).
  refreshSetupCenter();
  // Notification hub: synced across PCs / this PC only (N7).
  refreshHubSyncLine();

  let prefs = TERM_DEFAULTS;
  try {
    prefs = (await window.lunacore.getUiPrefs()) || TERM_DEFAULTS;
  } catch {
    /* IPC failed - fall back to defaults, still lets the modal open */
  }
  renderFromPrefs(prefs);
  // Same reason as gitquick.js's openGitQuick(): until something inside the
  // overlay holds focus its own keydown (Escape) never fires and the keys keep
  // going into the terminal. settingsNav.onOpen() focused the search box above;
  // the container itself (tabindex="-1") is the fallback if that failed.
  if (!termcustomEl.contains(document.activeElement)) termcustomEl.focus();
}

function closeTermcustom() {
  if (!termcustomOpen) return;
  termcustomOpen = false;
  closeWithExit(termcustomEl);
}

/**
 * Opens Settings scrolled to one section - the Getting started guide's
 * "Open Setup" link lands on #setup-center this way.
 * @param {string} anchorId id of an element inside the overlay
 */
export async function openSettingsAt(anchorId) {
  await openTermcustom();
  const target = termcustomEl.querySelector(`#${CSS.escape(anchorId)}`);
  if (!target) return;
  // Browse mode shows one pane: switch to the one holding the anchor first.
  settingsNav.showPaneOf(target);
  target.scrollIntoView({ block: 'start' });
}

// -- Language (moved from appearance.js, 2026-08-19) -------------------------

els.langSwitcher.addEventListener('change', () => {
  sfx.modeToggle();
  applyLang(els.langSwitcher.value);
  window.lunacore.setUiPrefs({ lang: els.langSwitcher.value });
});

// -- Modifier axes (v0.10) ---------------------------------------------------
// One loop rather than four near-identical handlers. setModifier() both applies
// the attribute and persists the id, so there is nothing to do here but hand it
// the value - and if it rejects one (an id no [data-*] block matches), repaint
// from truth so the select cannot sit there showing something that never took.
for (const axis of MODIFIER_AXES) {
  const el = els[axis.key];
  if (!el) continue;
  el.addEventListener('change', () => {
    sfx.modeToggle();
    if (!setModifier(axis.key, el.value)) renderModifiers();
  });
}

// -- Persistence: each control writes its own term* key on change -----------

els.fontFamily.addEventListener('change', () => {
  const custom = els.fontFamily.value === '__custom__';
  els.fontFamilyCustomField.hidden = !custom;
  if (custom) {
    els.fontFamilyCustom.focus();
    return; // wait for the free-text field itself before persisting
  }
  persistAndApply({ termFontFamily: els.fontFamily.value });
});

els.fontFamilyCustom.addEventListener('change', () => {
  persistAndApply({ termFontFamily: els.fontFamilyCustom.value });
});

els.fontSize.addEventListener('change', () => {
  persistAndApply({ termFontSize: Number(els.fontSize.value) });
});

els.lineHeight.addEventListener('change', () => {
  persistAndApply({ termLineHeight: Number(els.lineHeight.value) });
});

els.letterSpacing.addEventListener('change', () => {
  persistAndApply({ termLetterSpacing: Number(els.letterSpacing.value) });
});

els.cursorStyle.addEventListener('change', () => {
  persistAndApply({ termCursorStyle: els.cursorStyle.value });
});

els.cursorBlink.addEventListener('change', () => {
  persistAndApply({ termCursorBlink: els.cursorBlink.checked });
});

els.scrollback.addEventListener('change', () => {
  persistAndApply({ termScrollback: Number(els.scrollback.value) });
});

els.bgOpacity.addEventListener('change', () => {
  persistAndApply({ termBgOpacity: Number(els.bgOpacity.value) });
});

els.bgBlur.addEventListener('change', () => {
  persistAndApply({ termBgBlur: Number(els.bgBlur.value) });
});

els.bgImagePick.addEventListener('click', async () => {
  els.bgImagePick.disabled = true;
  try {
    const result = await window.lunacore.pickTermBgImage();
    if (!result) return; // user cancelled the dialog
    if (result.error) {
      // Only two error shapes come back from main.js - both simple enough
      // for a native alert, no need for a dedicated notice UI (§2/§4).
      window.alert(
        result.error === 'tooLarge' ? t('termcustom.bgImage.errTooLarge') : t('termcustom.bgImage.errUnsupported')
      );
      return;
    }
    renderBgImageStatus(result.dataUrl);
    persistAndApply({ termBgImage: result.dataUrl });
  } finally {
    els.bgImagePick.disabled = false;
  }
});

els.bgImageClear.addEventListener('click', () => {
  renderBgImageStatus(null);
  persistAndApply({ termBgImage: null });
});

els.reset.addEventListener('click', () => {
  renderFromPrefs(TERM_DEFAULTS);
  persistAndApply({ ...TERM_DEFAULTS });
});

// -- Sound & boot (moved from appearance.js, 2026-08-13) ---------------------
// Reset above is scoped to terminal-appearance fields only - it does not
// touch these, matching how Mati never asked for a sound/boot reset.

els.soundToggle.addEventListener('change', () => {
  soundPrefs.enabled = els.soundToggle.checked;
  setSynthEnabled(soundPrefs.enabled);
  window.lunacore.setUiPrefs({ soundEnabled: soundPrefs.enabled });
});

els.voiceToggle.addEventListener('change', () => {
  soundPrefs.voiceEnabled = els.voiceToggle.checked;
  window.lunacore.setUiPrefs({ voiceEnabled: soundPrefs.voiceEnabled });
});

els.soundVolume.addEventListener('change', () => {
  soundPrefs.volume = Number(els.soundVolume.value);
  setSynthVolume(soundPrefs.volume);
  window.lunacore.setUiPrefs({ soundVolume: soundPrefs.volume });
});

els.soundKeystrokeVariant.addEventListener('change', () => {
  soundPrefs.keystrokeVariant = els.soundKeystrokeVariant.value;
  setSynthVariant(soundPrefs.keystrokeVariant);
  window.lunacore.setUiPrefs({ soundKeystrokeVariant: soundPrefs.keystrokeVariant });
  // Audition-by-ear: hear the click you just picked, not just its label.
  userKeystroke();
});

els.soundLongTaskMinutes.addEventListener('change', () => {
  const n = Number(els.soundLongTaskMinutes.value);
  soundPrefs.longTaskMinutes = Number.isFinite(n) && n >= 0 ? Math.round(n) : 10;
  els.soundLongTaskMinutes.value = soundPrefs.longTaskMinutes;
  window.lunacore.setUiPrefs({ soundLongTaskMinutes: soundPrefs.longTaskMinutes });
});

els.soundReadOutputToggle.addEventListener('change', () => {
  soundPrefs.readOutputEnabled = els.soundReadOutputToggle.checked;
  window.lunacore.setUiPrefs({ soundReadOutputEnabled: soundPrefs.readOutputEnabled });
});

els.voiceDuckToggle.addEventListener('change', () => {
  soundPrefs.voiceDuckingEnabled = els.voiceDuckToggle.checked;
  window.lunacore.setUiPrefs({ voiceDuckingEnabled: soundPrefs.voiceDuckingEnabled });
});

// Escape closes it, refocuses the terminal - same as palette's close path.
termcustomEl.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    e.preventDefault();
    closeTermcustom();
    term.focus();
  } else if (e.key === 'Enter' && e.target.tagName !== 'BUTTON') {
    // No <form> here, so Enter otherwise does nothing visible - re-focusing
    // commits a text/number field's pending value (fires its own 'change'
    // handler above) without losing keyboard focus inside the modal.
    e.preventDefault();
    e.target.blur();
    e.target.focus();
  }
});

// Flashes the changed field so a persisted value has a visible confirmation -
// one delegated listener rather than repeating this in every handler above.
termcustomEl.addEventListener('change', (e) => {
  const field = e.target.closest('.ui-field, .switch-field');
  if (!field) return;
  field.classList.remove('is-confirmed');
  void field.offsetWidth; // restart the animation on a repeated change
  field.classList.add('is-confirmed');
});

// Clicking the backdrop closes it.
termcustomEl.addEventListener('click', (e) => {
  if (e.target.hasAttribute('data-termcustom-close')) {
    closeTermcustom();
    term.focus();
  }
});

// The chip in the terminal bar opens the customizer.
/** Called once by the `terminal` widget's mount() - see modules/terminal.js. */
export function mountTermcustomChip(root) {
  const btn = root.querySelector('#termcustom-open');
  if (btn) btn.addEventListener('click', openTermcustom);
}

/**
 * One-time startup init for the sound + boot section, moved here from
 * appearance.js's initAppearance() (2026-08-13). Must be called from
 * renderer.js AFTER initAppearance() - startBoot() has always documented that
 * it needs language and theme already applied, so nothing jumps mid-animation.
 */
export async function initTermcustomSettings() {
  let prefs = {
    boot: true,
    soundEnabled: true,
    voiceEnabled: true,
    soundVolume: 70,
    soundKeystrokeVariant: 'mechanical',
    soundLongTaskMinutes: 10,
    soundReadOutputEnabled: false,
    voiceDuckingEnabled: false,
    askUseLocalModel: false,
  };
  try {
    prefs = (await window.lunacore.getUiPrefs()) || prefs;
  } catch {
    /* no preferences - stay on the defaults */
  }

  soundPrefs = {
    enabled: prefs.soundEnabled !== false,
    voiceEnabled: prefs.voiceEnabled !== false,
    volume: typeof prefs.soundVolume === 'number' ? prefs.soundVolume : 70,
    keystrokeVariant: prefs.soundKeystrokeVariant || 'mechanical',
    longTaskMinutes:
      typeof prefs.soundLongTaskMinutes === 'number' ? prefs.soundLongTaskMinutes : 10,
    readOutputEnabled: prefs.soundReadOutputEnabled === true,
    voiceDuckingEnabled: prefs.voiceDuckingEnabled === true,
  };
  setSynthEnabled(soundPrefs.enabled);
  setSynthVolume(soundPrefs.volume);
  setSynthVariant(soundPrefs.keystrokeVariant);
  preloadCurrentVariant(); // decode+slice is real work - don't do it for the first time on a keypress
  renderSoundSwitcher();

  // Screenshot paste: pushed into terminals.js HERE, at startup, not when the
  // overlay opens - the panes have to honour the switch from the first paste
  // whether or not Settings was ever opened. A missing key means ON (uiprefs).
  shotPasteEnabled = prefs.screenshotPasteEnabled !== false;
  setScreenshotPasteEnabled(shotPasteEnabled);
  renderShotPaste();

  // /ask local-model opt-in: read-only-on-demand by main.js's ask:query
  // handler, so no push into another module here - just paint the switch.
  askLocalModelEnabled = prefs.askUseLocalModel === true;
  renderAskLocalModel();
  todoToolsEnabled = prefs.todoToolsEnabled !== false;
  renderTodoTools();

  // mountBoot(root) is root-agnostic (see boot.js) - #termcustom is static,
  // non-remountable markup, so the returned disposer is never called, same
  // as terminal.js's "No cleanup: this widget is never meant to unmount".
  mountBoot(termcustomEl);
  startBoot(prefs.boot !== false);

  // Notifications: same "static overlay, never unmounted" shape as boot above
  // - moved out of the widget registry entirely (2026-08-19), see notify.js.
  mountNotify(termcustomEl);
  // Editor auto-save (Unity / Blender): install / remove the in-editor script.
  mountEditorAutosave(termcustomEl);
  // Notification hub: auto-open, toasts, sources, drawer width (hubsettings.js).
  mountHubSettings(termcustomEl, prefs);
  // Usage limits shown per tab kind (Claude / agy): usagevisibilitysettings.js.
  mountUsageVisibilitySettings(termcustomEl, prefs);
  // Which model writes the weekly review and the daily brief: reportmodelsettings.js.
  mountReportModelSettings(termcustomEl);

  // Feature #4: the auto-compact trigger-mode picker (context / turns / time).
  // Same static-overlay shape as mountNotify above - the arm toggle itself
  // stays a left-panel widget (autocompact.js).
  mountAutoCompactSettings(termcustomEl);

  // God Mode v2 worker model + permission mode (slice 4). Read by main when
  // a run starts; this only wires the two selects.
  mountOrchestraSettings(termcustomEl, prefs);

  // Luna's Work pane (own IPC, own settings file - God Mode's prefs untouched).
  mountLunasWorkSettings(termcustomEl);
  mountLunasWorkKeys(termcustomEl);

  // Setup Center (top of the overlay) + the optional-module switches, which
  // also apply the hide-* attributes right now, before Settings ever opens.
  mountSetupCenter(termcustomEl, prefs);

  // Report emails (Gmail send-only grant, nightly summary). Same static-overlay shape.
  mountMailSettings(termcustomEl);

  // Same static-overlay mount shape. Its apply path is driven by
  // appearance.js on every theme change, so this only wires the controls.
  mountSurfaceAlpha(termcustomEl);

  // CCR (claude-code-router) gateway status (Phase 4d) - detect/start/stop
  // the local gateway the CCR-routed provider templates need. Same
  // static-overlay shape as mountAutoCompactSettings above; mounted before
  // the provider list to match the section order in index.html.
  mountCcrSettings(termcustomEl);

  // AI-provider profile CRUD (Phase 3) - add/edit/remove a profile built from
  // a config/providers.json template. Same static-overlay shape as
  // mountAutoCompactSettings above; mounted before the LM Studio picker to
  // match the section order in index.html.
  mountProviderSettings(termcustomEl);

  // Which plugin skills a "Use my Luna setup" Codex/Gemini tab also gets -
  // sits right under the providers section in index.html.
  mountLunaSyncPicker(termcustomEl);

  // The LM Studio model picker (src/lmstudiocli.js on the main side) - same
  // static-overlay shape as mountAutoCompactSettings above.
  mountLmStudioSettings(termcustomEl);
}

// Global Ctrl/Cmd+L (capture, to get ahead of xterm.js) - same tradeoff and
// precedent as palette.js's Ctrl+K handler (§0: Ctrl+L no longer reaches the
// shell's readline "clear screen" binding while LunaCore has focus).
window.addEventListener(
  'keydown',
  (e) => {
    if ((e.ctrlKey || e.metaKey) && !e.altKey && (e.key === 'l' || e.key === 'L')) {
      e.preventDefault();
      e.stopPropagation();
      if (termcustomOpen) { closeTermcustom(); term.focus(); }
      else openTermcustom();
    }
  },
  true
);
