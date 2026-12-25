// ============================================================================
// LunaCore - UI preferences (theme + language + boot sequence + last profile)
// ----------------------------------------------------------------------------
// Small persistent slice of interface state in config/ui.local.json (gitignored)
// - like the scratchpad, a plain file rather than localStorage. Holds
// { theme, lang, boot, profile, layout, hideSystemPorts, soundEnabled,
// voiceEnabled, voiceDuckingEnabled, askUseLocalModel,
// soundVolume, soundKeystrokeVariant, soundLongTaskMinutes, notificationsEnabled,
// screenshotPasteEnabled,
// autoProceedArmed, autoCompactArmed,
// autoCompactMode, autoCompactEveryTurns, autoCompactAfterMinutes,
// termFontFamily, termFontSize, termLineHeight, termLetterSpacing, termCursorStyle,
// termCursorBlink, termScrollback, termBgOpacity, termBgBlur, termBgImage,
// orchestraPlannerEffort, orchestraPlannerModel, orchestraWorkers, orchestraModelPool, orchestraFollowups,
// orchestraEmergencyEffort, orchestraAgyMaxParallel, orchestraFreeMaxParallel,
// collapsed, layoutSizes, widgetSlots, railedRegions, density, fontPack, glow,
// motion, effectsStrength, welcomeSeen, welcomeChecked, pwaUrl, hideLife,
// hideMission, hideGodMode.
// The renderer
// reads it at startup (ui:get) and writes on change (ui:set).
//
// Validate at the boundary: an unknown language falls back to 'pl'; a missing
// file falls back to DEFAULTS.
// ============================================================================

'use strict';

const fs = require('fs');
const paths = require('./paths');
const { saveJson } = require('./safefile');
const { isMacPlatform } = require('./platform');
const { EFFORTS, isEffort } = require('./efforts');
const { CLAUDE_MODELS, AGY_MODEL } = require('./claudeModels');
const { WORKER_MODELS, isWorkerModel, agyModelIdOf } = require('./workerModels');
const { normalizeWorkers, workersPrefOf } = require('./orchestraWorkers');
const { normalizePool, runsOnOf } = require('./workerPool');
const { EMERGENCY_EFFORTS, EMERGENCY_STEP } = require('./orchestraRescue');
const { kindCapOf, DEFAULT_AGY_CAP, DEFAULT_FREE_CAP } = require('./orchestraKindCaps');
/** The agy planner's model pref: an agy family key ('agy-opus' / 'agy-neon' / 'agy-argon' / 'agy-hydrogen') or null. */
const agyPlannerModelOf = (v) => (runsOnOf(v) === 'agy' ? v : null);
const { USAGE_VISIBILITY_DEFAULTS, cleanUsageVisibility } = require('./usagevisibility');

// Per-machine state, so it lives in the WRITABLE root - which in a dev clone is
// still the repo's config/, and in a packaged build is %APPDATA%/LunaCore/config
// (or the portable folder next to the .exe). Resolved on each call rather than
// captured at import time: this module is required before app.whenReady(), and
// app.getPath('userData') is not dependable that early.
const file = () => paths.local('ui.local.json');

const LANGS = ['pl', 'en'];
const KEYSTROKE_VARIANT_IDS = ['mechanical', 'soft', 'scifi', 'typewriter'];
const TERM_CURSOR_STYLES = ['block', 'underline', 'bar'];
const DEFAULT_TERM_FONT_WIN = 'Cascadia Code, Consolas, "Courier New", monospace';
const DEFAULT_TERM_FONT_MAC = 'SF Mono, Menlo, Monaco, "Courier New", monospace';

/** Default monospace terminal font stack for the target OS. */
function defaultTermFontFamily(opts = {}) {
  return isMacPlatform(opts) ? DEFAULT_TERM_FONT_MAC : DEFAULT_TERM_FONT_WIN;
}
// Feature #4: what an ARMED auto-compact watches. 'context' = the original 85%
// context-window threshold; 'turns' = every N completed turns on the active
// tab; 'time' = N minutes since the last compact, gated by context also being
// past 60%. The arm toggle itself (autoCompactArmed, below) is persisted here
// too as of 2026-09-11 - Mati kept forgetting to re-arm it every session.
const AUTO_COMPACT_MODES = ['context', 'turns', 'time'];
// v0.10 modifiers: four axes that multiply across every theme rather than
// adding to them. Ids only - the VALUES they stand for (multipliers, font
// stacks, blur radii, durations) live in the [data-*] blocks in
// renderer/styles.css, which is the only place that should know them. Main has
// no business holding a second copy of a number it cannot apply.
const DENSITIES = ['comfortable', 'cozy', 'compact', 'dense'];
const FONT_PACKS = ['theme', 'mono', 'display', 'system'];
const GLOW_LEVELS = ['full', 'reduced', 'off'];
const MOTION_LEVELS = ['full', 'reduced', 'off'];

function clampVolume(v) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.max(0, Math.min(100, Math.round(n))) : 70;
}
// 0 is a valid, deliberate value (announce on every turn end); only reject
// non-numbers and negatives.
function clampLongTaskMinutes(v) {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : 10;
}
// Global "Effects strength" (Appearance panel): percent of every theme's own
// texture opacity. Strict - only an integer 0..100 is a value; anything else
// (a string, 55.5, -1, 101) is a hand-edit or a bug and reads as the default.
const EFFECTS_STRENGTH_DEFAULT = 100;
function cleanEffectsStrength(v) {
  return Number.isInteger(v) && v >= 0 && v <= 100 ? v : EFFECTS_STRENGTH_DEFAULT;
}
// profile: id of the last used launch profile (B1). null = no choice recorded,
// in which case activeProfile from config/profiles.json decides, as before.
// hideSystemPorts: B5 view toggle. Defaults to ON because the unfiltered list is
// mostly svchost - and the panel always prints how many rows it folded, so the
// filter can never hide something without saying so.
// layout: id of the last chosen layout preset (C1). null = no choice recorded,
// in which case activeLayout from config/layouts.json decides - same shape as
// `profile` above.
// lang: English is the default because LunaCore ships publicly (D3). This is
// only the FIRST-RUN value - once anyone picks a language it is remembered in
// ui.local.json, so switching the default cannot change an existing setup. It
// was 'pl' until 2026-08-05, which was invisible on a developer machine whose
// prefs file already recorded a choice, and would have handed every stranger a
// UI they could not read.
// The backdrop materials that are actually STABLE here. All of them keep the
// window surface transparent while DWM paints them; 'mica' tints the wallpaper
// without showing live windows behind (much 'cleaner' than acrylic), 'tabbed'
// is its stronger sibling, 'auto' hands the choice to DWM.
//
// 'none' is deliberately ABSENT rather than merely unlisted in the UI: with no
// material there is nothing holding the surface transparent and Chromium falls
// back to white mid-session. Leaving it out of this list means a prefs file
// still carrying windowMaterial:'none' from 2026-09-13 fails validation and
// falls back to the default, which migrates that install on next read.
const WINDOW_MATERIALS = ['auto', 'mica', 'acrylic', 'tabbed'];
// God Mode v2 workers (DONE_ORCHESTRATOR_PLAN.md slice 4). 'plan' = the model
// the planner picked per package; the others force one model for every
// worker. Permission modes map 1:1 to `claude --permission-mode`, except
// 'default', which adds no flag.
// 'plan' = the planner's per-package pick. Fable is a manual choice only: the
// planner itself still assigns sonnet / opus (orchestraPlan.js MODELS).
// 'agy' = every worker on the Antigravity CLI (src/claudeModels.js AGY_MODEL),
// also a manual choice; never passed to `claude --model`. 'agy:<id>' = the
// same on one model of `agy models`: stored when well-formed (isWorkerModel),
// checked against the live list (src/agymodels.js) before it is used. The
// list itself lives in src/workerModels.js.
const ORCHESTRA_WORKER_MODELS = WORKER_MODELS;

/**
 * The stored "Workers" pool: its valid entries ([{model, effort}],
 * src/workerPool.js normalizePool), or null for none / an empty or
 * off-shape value.
 * @param {unknown} raw
 * @returns {{model:string, effort:string}[]|null}
 */
function modelPoolPrefOf(raw) {
  const pool = normalizePool(raw);
  return pool && pool.length ? pool : null;
}
const ORCHESTRA_PERMISSION_MODES = ['bypassPermissions', 'acceptEdits', 'default'];
// Worker --effort: 'plan' = the planner's per-package pick (medium if none);
// the others force one level. Never 'low' (src/efforts.js).
const ORCHESTRA_WORKER_EFFORTS = ['plan', ...EFFORTS];

/** A stored Emergency Opus effort pref (src/orchestraRescue.js), or null when it is not one of the options. */
function emergencyEffortOf(raw) {
  return EMERGENCY_EFFORTS.includes(raw) ? raw : null;
}

/** A stored worker-effort pref, or null when it is not one of the options. */
function workerEffortOf(raw) {
  return ORCHESTRA_WORKER_EFFORTS.includes(raw) ? raw : null;
}
// Mission Control jobs (src/missionrunner.js JOB_MODELS - kept in sync by
// test/missioncontrol.test.js). Haiku by default: mail triage and calendar
// parsing are cheap, high-volume chores. agy runs the lean jobs only; the
// runner refuses the mail ones on it with a reason.
const MISSION_MODELS = ['haiku', 'sonnet', 'opus', AGY_MODEL];

/**
 * A stored missionModel: one of MISSION_MODELS or a well-formed 'agy:<id>'
 * variant (shape only - execAgy checks the id against the live `agy models`
 * list before it runs), else null.
 * @param {unknown} raw
 * @returns {string|null}
 */
function missionModelOf(raw) {
  if (MISSION_MODELS.includes(raw)) return raw;
  return agyModelIdOf(raw) !== null ? raw : null;
}
// Slice 5: what a settled run does with its pushed branches (default PRs,
// Mati 2026-10-06). Allowed tools (idea #5) are worker --allowedTools rules
// added from the run board's evidence; the shape check keeps them safe inside
// the single quotes withTaskBrief puts them in.
const ORCHESTRA_INTEGRATION_MODES = ['pr', 'merge', 'branches'];
const ALLOW_RULE_RE = /^[A-Za-z][A-Za-z0-9_]{0,63}(\([A-Za-z0-9 _.:*/@=-]{1,100}\))?$/;
const MAX_ALLOWED_TOOLS = 50;
const allowedToolList = (v) =>
  Array.isArray(v) ? [...new Set(v.filter((r) => typeof r === 'string' && ALLOW_RULE_RE.test(r)))].slice(0, MAX_ALLOWED_TOOLS) : null;
// GM never blocks 4/5: the end-of-run self-check's test command (run like a
// package verify, in the integration worktree). One line, no control chars.
const MAX_CHECK_COMMAND = 200;
// eslint-disable-next-line no-control-regex
const checkCommandOf = (v) => (typeof v === 'string' && v.trim() && v.length <= MAX_CHECK_COMMAND && !/[\x00-\x1f\x7f]/.test(v) ? v.trim() : null);
// After a merge: apply the run's Supabase migrations / edge functions
// (src/orchestraApplyActions.js). 'ask' by default - this touches a
// production database; a destructive migration asks even on 'automatic'.
const SUPABASE_APPLY_MODES = ['off', 'ask', 'automatic'];

const DEFAULTS = {
  theme: 'cyberpunk',
  lang: 'en',
  effectsStrength: EFFECTS_STRENGTH_DEFAULT,
  boot: true,
  profile: null,
  layout: null,
  hideSystemPorts: true,
  soundEnabled: true,
  // Separate from soundEnabled: mutes only "Luna talking" (voice.* canned
  // clips - welcome/needYou/done/usage50/usage80 - plus live read-aloud
  // narration) while sfx.* (keystrokes, nav clicks, tab open/close) keeps
  // playing. Mati asked for this specifically - the two were previously one
  // shared on/off switch. Default true so existing installs stay unchanged.
  voiceEnabled: true,
  // Auto-pause the now-playing media (Spotify, a browser tab, a podcast app -
  // anything GSMTC controls) for the duration of the SAPI read-aloud
  // narration, then resume it. Narration only. Default OFF: it reaches
  // outside the HUD and moves another app's playback, so - like
  // soundReadOutputEnabled and notificationsEnabled - it must be opted into,
  // never a surprise. See src/voiceduck.js.
  voiceDuckingEnabled: false,
  soundVolume: 70,
  soundKeystrokeVariant: 'mechanical',
  // §11.1: minimum turn duration (minutes) before the "All done" voice line
  // fires on turn-end. 10 matches Mati's own example ("like 10 mins Claude
  // cogitated") - a quick back-and-forth should stay silent.
  soundLongTaskMinutes: 10,
  // §11.2: read Claude's actual output aloud via Windows SAPI on turn-end.
  // Default OFF - unlike the other sound prefs this narrates arbitrary,
  // potentially long/sensitive text, so it must never surprise-narrate a
  // room; Mati opts in explicitly from the Appearance panel.
  soundReadOutputEnabled: false,
  // Terminal Appearance Customizer (DONE_TERMINAL_CUSTOMIZER_PLAN.md). Global, not
  // per-tab/per-profile - confirmed 2026-08-13, matches how theme/sound prefs
  // already behave app-wide.
  termFontFamily: defaultTermFontFamily(),
  termFontSize: 14,
  termLineHeight: 1.0,
  termLetterSpacing: 0,
  termCursorStyle: 'block',
  termCursorBlink: true,
  termScrollback: 5000,
  termBgOpacity: 100, // percent, 0-100
  termBgBlur: 0, // px, 0-20
  // Per-layer surface transparency (docs/done_docs/DONE_TRANSPARENCY_PLAN.md). null is
  // not "0%" - it means FOLLOW THE ACTIVE THEME, which is why the default is
  // null on all four: an untouched install must render every theme exactly as
  // the theme authored it. Percent 0-100 once a slider has actually moved.
  surfaceAlphaGround: null,
  surfaceAlphaEdge: null,
  surfaceAlphaPanel: null,
  surfaceAlphaTerm: null,
  surfaceAlphaChrome: null,
  // Windows 11 backdrop material (BrowserWindow.setBackgroundMaterial).
  // NOT a theme token: it is the one part of the see-through stack Windows
  // owns rather than the stylesheet, it applies to the non-client area too,
  // and it is the only control over HOW SMEARED the backdrop is - the blur
  // radius of DWM acrylic is not adjustable. Ignored off Win11.
  windowMaterial: 'acrylic',
  // data: URI (renderer's CSP only allows 'self'/data: for img-src, so a raw
  // file path could never be used as a CSS background-image). null = none.
  termBgImage: null,
  // Clipboard history widget. Default OFF, and for a stronger reason than
  // soundReadOutputEnabled's: enabling it makes LunaCore read every text clip
  // copied anywhere on the machine and persist it to disk. See src/clipboard.js's
  // header - an app whose promise is "I only read what the README lists" has no
  // business watching the clipboard until asked.
  clipboardEnabled: false,
  // OS toast when a session goes busy->idle or crosses 85% context. Off by
  // default, same reasoning as soundReadOutputEnabled above: an unexpected
  // desktop popup is a worse surprise than a quiet HUD, so this is opt-in.
  notificationsEnabled: false,
  // Ctrl+V of an IMAGE writes a PNG under %TEMP% and pastes its PATH instead
  // (see src/screenshots.js). Default ON, unlike clipboardEnabled above, and
  // the difference is the whole point: this reads NOTHING on its own - it only
  // ever touches the bytes an explicit Ctrl+V already handed the renderer, so
  // there is no watching to opt into. Off, an image paste does nothing at all,
  // which is what Ctrl+V did before the feature existed.
  screenshotPasteEnabled: true,
  // Task intake (src/intake.js): new tabs get the luna_todo_* MCP tools so
  // Claude can write cards into the To-do list. Default ON - the cost is one
  // small tool schema per LunaCore tab, nothing outside LunaCore is touched.
  // Applies to tabs started after the change.
  todoToolsEnabled: true,
  // God Mode v2 workers. Opus everywhere and bypassPermissions are Mati's
  // choice (2026-10-06): unattended workers must not stall on every prompt,
  // and the worktree keeps their git damage contained (not filesystem damage
  // - the Settings hint says so). Frozen per run when the run starts.
  orchestraWorkerModel: 'opus',
  orchestraPermissionMode: 'bypassPermissions',
  orchestraWorkerEffort: 'plan',
  // The God Mode v2 planner's --effort, picked in the to-do picker. Never
  // 'low' and never 'plan' - only src/efforts.js isEffort() levels.
  orchestraPlannerEffort: 'high',
  // The God Mode v2 planner's model, picked next to the effort. Opus unless
  // Mati picks another alias (src/claudeModels.js); main allow-lists it again
  // when a plan starts (orchestraPlan.js plannerModelOf).
  orchestraPlannerModel: 'opus',
  // The agy planner's model (an agy family, resolved against the live
  // `agy models` list when a plan starts). null = agy's own default model.
  orchestraPlannerAgyModel: null,
  // God Mode "Workers" (F6): 'claude' | 'hybrid' | 'free', picked in the to-do
  // picker. An older prefs file's boolean orchestraFree tick migrates.
  orchestraWorkers: 'claude',
  // God Mode "Workers" pool (src/workerPool.js): [{model, effort}] ticked in
  // the to-do picker / on Approve. null = none saved: the pickers open on the
  // single orchestraWorkerModel above (Opus -> [Opus], today's run).
  orchestraModelPool: null,
  // God Mode "Sessions may file new to-dos" (orchestraFollowups.js), ticked
  // in the to-do picker: the last choice, fixed into each new plan. Off.
  orchestraFollowups: false,
  // God Mode "Emergency Opus effort" (src/orchestraRescue.js): the --effort
  // Opus runs at when it takes over a pool package not planned for it.
  // 'step' = one step up from the package's effort (today's escalation rule).
  orchestraEmergencyEffort: EMERGENCY_STEP,
  // Per-kind caps of a mixed pool run (src/orchestraKindCaps.js): agy workers
  // at once across EVERY run, and a run's free workers at once. Claude keeps
  // the run-wide cap only.
  orchestraAgyMaxParallel: DEFAULT_AGY_CAP,
  orchestraFreeMaxParallel: DEFAULT_FREE_CAP,
  orchestraIntegration: 'pr',
  orchestraAllowedTools: [],
  orchestraCheckCommand: 'npm test',
  orchestraSupabaseApply: 'ask',
  // Opt-in God Mode evolutions (fixed into each new plan): A/B builds,
  // self-healing workers, predictive context routing. Default OFF.
  orchestraAbBuild: false,
  orchestraSelfHeal: false,
  orchestraContextGuard: false,
  // /ask (Ctrl+B's tool recommender, src/ask.js). Default OFF: without this,
  // ask:query always calls the cloud `claude` CLI with --model sonnet -
  // switching a profile's terminal tab to a local endpoint must never make
  // /ask silently follow it (see src/ask.js's header on why --model is always
  // explicit). ON opts /ask into using whichever configured profile points at
  // a local endpoint (profiles.js + lmstudio.js's localEndpointFromProfile),
  // if one exists - never a surprise switch, always something the user asked
  // for once in Settings (Ctrl+L).
  askUseLocalModel: false,
  missionModel: 'haiku',
  // Connection-error auto-recovery (autoproceed.js). Missing key => OFF, same
  // reasoning as notificationsEnabled/clipboardEnabled above: injecting
  // "continue" into a session costs a token round-trip, so it must be an
  // explicit opt-in rather than something a prefs file silently turns on.
  // Persisted as of 2026-09-11, at Mati's request - he kept forgetting to
  // re-arm it every session; before that it was deliberately per-session state.
  autoProceedArmed: false,
  // Left-panel arm toggle for auto-compact (autocompact.js). Same reasoning
  // and same date as autoProceedArmed above: /compact costs tokens too, so
  // still off by default - but no longer reset to off on every restart.
  autoCompactArmed: false,
  // Feature #4: which signal an ARMED auto-compact fires on. 'context' = the
  // original 85% context-window threshold; 'turns' = every N completed turns on
  // the active tab; 'time' = N minutes since the last compact, but only once
  // context is also past 60% so a near-empty idle session is left alone. The
  // arm toggle itself stays per-session (autocompact.js), not stored here.
  autoCompactMode: 'context',
  autoCompactEveryTurns: 20,
  autoCompactAfterMinutes: 30,
  // C2 collapsible panels: ids of the widgets whose section is folded shut.
  // A list rather than a map of booleans so an id that no longer exists simply
  // stops matching anything instead of accumulating dead `false` entries.
  //
  // The first-run value is the whole LEFT rail of the `classic` layout. That
  // rail is a drawer of things you open deliberately - actions, the appearance
  // and project and profile switchers, the cheatsheets, the prompt library,
  // three hundred-odd skills. Unfolded all at once it is a wall of headings,
  // and folding six of them away by hand is the first thing anyone does. So the
  // HUD ships tidy and each person opens the two or three they actually use.
  //
  // The RIGHT rail is deliberately absent: it is the live readout (context
  // window, usage, telemetry), and shipping that folded would gut the point of
  // a HUD. Like `lang` above, this is only the FIRST-RUN value - cleanCollapsed
  // returns a stored list untouched, including an empty one, so nobody who has
  // arranged their own panels ever gets re-folded.
  collapsed: ['actions', 'appearance', 'project', 'profile', 'setup', 'cheatsheets', 'prompts', 'skills', 'memory'],
  // C2 resizable panels: layoutId -> the `grid-template-columns` the user
  // dragged that preset to. Per layout because the presets have different
  // column counts, and a width dragged in `classic` means nothing in `focus`.
  layoutSizes: {},
  // C4 drag-a-widget-between-regions: layoutId -> { region -> [widgetId] }, the
  // arrangement the user dragged that preset into. Per layout for the same
  // reason as layoutSizes - a preset's regions are its own. Merged back over
  // the preset (and healed) by renderer/modules/widgetarrange.js; `terminal` is
  // never stored here. Empty = every preset in its authored arrangement.
  widgetSlots: {},
  // v0.10 3.4 collapse-to-rail: layoutId -> [regionName], the regions the user
  // has folded down to a strip of glyphs in that preset. Per layout for the
  // same reason as layoutSizes and widgetSlots - a region name belongs to the
  // preset that defines it.
  //
  // Deliberately NOT stored as widths. layoutSizes always holds the UNRAILED
  // columns and panels.js derives the narrow track from this list at apply
  // time, so un-railing restores exactly the width the user had dragged to
  // rather than an approximation of it, and a rail can never be mistaken for a
  // deliberately narrow panel.
  railedRegions: {},
  // v0.10 4.2 layout builder: layoutId -> a full layout spec the user saved,
  // in exactly the shape config/layouts.json uses. Merged in by loadLayouts()
  // as a third source after base and layouts.local.json, so a custom layout is
  // validated by the same normalizeLayout() as a shipped preset and an id that
  // collides with one overrides it.
  //
  // Stored whole rather than as a diff against a preset. A diff would have to
  // be re-based every time the preset it derives from changes, and a saved
  // layout is the one thing in this file the user expects to stay exactly as
  // they left it.
  customLayouts: {},
  // v0.10 modifiers. Every default is the no-op value, i.e. exactly what the
  // HUD did before the axes existed: `cozy` IS the :root scale, `theme` means
  // the theme keeps choosing its own faces, and `full` glow/motion is the
  // unmodified look. An existing install therefore reads identically to how it
  // rendered yesterday, and modifiers.js writes no attribute at all for these.
  //
  // `motion` is NOT the OS prefers-reduced-motion setting and does not shadow
  // it: the OS switch is an accessibility declaration and still wins outright
  // (see the media block in styles.css). This one is a taste/perf preference.
  density: 'cozy',
  fontPack: 'theme',
  glow: 'full',
  motion: 'full',
  // Getting started (src/welcome.js): the app version the guide was dismissed
  // with "Don't show this again", and whether the first-run decision already
  // ran on this profile. Written by main only (setupipc.js); ui:set drops them.
  welcomeSeen: null,
  welcomeChecked: false,
  // Setup Center: the user's own phone PWA deploy (https, for the QR code)
  // and the optional-module switches. Missing keys => every module shown.
  pwaUrl: null,
  hideLife: false,
  hideMission: false,
  hideGodMode: false,
  // Notification hub drawer (renderer/modules/hubpanel.js): its dragged width
  // and whether the one-time "the brief moved to the hub" hint was shown.
  hubWidth: 420,
  hubBriefHintSeen: false,
  // Settings -> Notification hub (N6): open the drawer at launch 'always' /
  // 'needed' (only when unseen Needs-you items exist) / 'never'; one OS toast
  // per new Needs-you item (also needs notificationsEnabled); the source
  // groups switched off ({group: false}, src/hubsources.js).
  hubAutoOpen: 'needed',
  hubToasts: true,
  hubSources: {},
  // Settings -> Usage limits shown: per tab kind (Claude tab / agy tab),
  // whether the usage tile lists the Claude accounts and/or the Google
  // account agy runs on (src/usagevisibility.js).
  usageVisibility: cleanUsageVisibility(USAGE_VISIBILITY_DEFAULTS),
};

const HUB_WIDTH_MIN = 320;
const HUB_WIDTH_MAX = 900;
/** Strict: only an integer in range is a width; anything else reads as the default. */
const cleanHubWidth = (v) => (Number.isInteger(v) && v >= HUB_WIDTH_MIN && v <= HUB_WIDTH_MAX ? v : DEFAULTS.hubWidth);
const HUB_AUTO_OPEN = ['always', 'needed', 'never'];
const cleanHubAutoOpen = (v) => (HUB_AUTO_OPEN.includes(v) ? v : DEFAULTS.hubAutoOpen);
const { cleanHubSources } = require('./hubsources');

const MAX_COLLAPSED = 64;
const MODULE_HIDE_KEYS = ['hideLife', 'hideMission', 'hideGodMode'];
const { parseVersion } = require('./welcome');
const { normalizePwaUrl } = require('./setupcenter');
const versionOf = (v) => (parseVersion(v) ? v.trim() : null);
const MAX_LAYOUT_SIZES = 32;
// A layout has a handful of regions and a few dozen widgets; these caps only
// exist so a hand-edited or corrupt file cannot make the renderer chew on a
// pathological structure.
const MAX_ARRANGED_LAYOUTS = 32;
const MAX_ARRANGE_REGIONS = 16;
const MAX_ARRANGE_IDS = 64;
/** Regions one preset may have collapsed to a rail at once. A layout with more
 *  than a dozen regions is not a layout; this caps a hand-edited file. */
const MAX_RAILED_REGIONS = 16;
// A saved layout is a handful of rows over a handful of columns. These bound a
// hand-edited or corrupt file, nothing more - the semantic rules (rows of equal
// width, `terminal` and `appearance` placed, no widget in two slots) belong to
// normalizeLayout() and are applied when the layout is loaded, not stored.
const MAX_CUSTOM_LAYOUTS = 16;
const MAX_AREA_ROWS = 12;

/**
 * Shape check for a stored columns string. Deliberately coarse: this is the
 * "don't persist a novel" gate, while the strict track grammar that decides
 * what may actually be written into an inline style lives in
 * renderer/modules/panels.js (isSafeColumns) - the place that does the writing.
 */
function isColumnsish(v) {
  return typeof v === 'string' && v.length > 0 && v.length <= 120 && /^[\d a-z.%]+$/i.test(v);
}

function cleanCollapsed(raw) {
  if (!Array.isArray(raw)) return [...DEFAULTS.collapsed];
  const out = [];
  for (const id of raw) {
    if (typeof id !== 'string' || !id || id.length > 64) continue;
    if (!out.includes(id)) out.push(id);
    if (out.length >= MAX_COLLAPSED) break;
  }
  return out;
}

function cleanLayoutSizes(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ...DEFAULTS.layoutSizes };
  const out = {};
  for (const [id, cols] of Object.entries(raw)) {
    if (!id || id.length > 64 || !isColumnsish(cols)) continue;
    out[id] = cols;
    if (Object.keys(out).length >= MAX_LAYOUT_SIZES) break;
  }
  return out;
}

function isIdish(v) {
  return typeof v === 'string' && v.length > 0 && v.length <= 64;
}

/**
 * Sanitizes the v0.10 rail state: { layoutId -> [regionName] }.
 *
 * A region name this preset does not actually define is deliberately NOT
 * filtered here. panels.js resolves every name against the live layout's
 * `areas` and simply finds no column for a stale one, which is the safer place
 * for that check: this module has no idea which regions exist, and guessing
 * would silently drop a rail the moment layouts.json was read a beat later
 * than the prefs file.
 */
function cleanRailedRegions(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ...DEFAULTS.railedRegions };
  const out = {};
  for (const [layoutId, names] of Object.entries(raw)) {
    if (!isIdish(layoutId) || !Array.isArray(names)) continue;
    const list = [];
    for (const name of names) {
      if (!isIdish(name) || list.includes(name)) continue;
      list.push(name);
      if (list.length >= MAX_RAILED_REGIONS) break;
    }
    // An empty list means the same thing as no entry at all - do not persist
    // noise that would grow one key per preset the user has ever opened.
    if (list.length) out[layoutId] = list;
    if (Object.keys(out).length >= MAX_ARRANGED_LAYOUTS) break;
  }
  return out;
}

/**
 * Sanitizes a stored C4 arrangement: { layoutId -> { region -> [widgetId] } }.
 * Same reject-don't-repair boundary as the rest of this file - a garbage entry
 * is dropped, not patched. widgetarrange.js re-validates against the live
 * preset on top of this (an id the preset no longer places is filtered there),
 * so this pass only has to guarantee shape and bound size.
 */
function cleanWidgetSlots(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ...DEFAULTS.widgetSlots };
  const out = {};
  for (const [layoutId, regions] of Object.entries(raw)) {
    if (!isIdish(layoutId) || !regions || typeof regions !== 'object' || Array.isArray(regions)) {
      continue;
    }
    const cleanRegions = {};
    const seen = new Set();
    for (const [region, ids] of Object.entries(regions)) {
      if (!isIdish(region) || !Array.isArray(ids)) continue;
      const list = [];
      for (const id of ids) {
        if (!isIdish(id) || seen.has(id)) continue;
        seen.add(id);
        list.push(id);
        if (list.length >= MAX_ARRANGE_IDS) break;
      }
      if (list.length) cleanRegions[region] = list;
      if (Object.keys(cleanRegions).length >= MAX_ARRANGE_REGIONS) break;
    }
    if (Object.keys(cleanRegions).length) out[layoutId] = cleanRegions;
    if (Object.keys(out).length >= MAX_ARRANGED_LAYOUTS) break;
  }
  return out;
}

/** One row of grid-template-areas: region names, plus CSS's "." null cell. */
function isAreaRow(v) {
  return typeof v === 'string' && v.trim().length > 0 && v.length <= 240 && /^[\w.\- ]+$/.test(v);
}

/** A layout label is a plain string or a { pl, en } pair - see src/localized.js. */
function cleanLayoutLabel(raw) {
  if (typeof raw === 'string') return raw.trim().slice(0, 64) || null;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out = {};
  for (const lang of LANGS) {
    const v = raw[lang];
    if (typeof v === 'string' && v.trim()) out[lang] = v.trim().slice(0, 64);
  }
  return Object.keys(out).length ? out : null;
}

/**
 * Sanitizes saved layouts: { layoutId -> { label, grid, chrome, slots } }.
 *
 * Shape and size only. Whether a layout MEANS anything - every row of `areas`
 * naming the same number of columns, `terminal` and `appearance` actually
 * placed, no widget claimed by two slots - is normalizeLayout()'s call, made
 * when the layout is loaded rather than when it is written.
 *
 * Two reasons for that split. It is the single definition of a valid layout,
 * and half of it restated here would be half that drifts. And a spec it rejects
 * is simply absent from the list, which is the same outcome a bad entry gets
 * here - so the strict pass buys nothing by running earlier, while running it
 * at write time would let a layout saved against one version of the rules
 * become unloadable under the next.
 */
function cleanCustomLayouts(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ...DEFAULTS.customLayouts };
  const out = {};
  for (const [layoutId, spec] of Object.entries(raw)) {
    if (!isIdish(layoutId) || !spec || typeof spec !== 'object' || Array.isArray(spec)) continue;

    const grid = spec.grid;
    if (!grid || typeof grid !== 'object' || Array.isArray(grid)) continue;
    if (!isColumnsish(grid.columns) || !isColumnsish(grid.rows)) continue;
    if (!Array.isArray(grid.areas)) continue;

    const areas = [];
    for (const row of grid.areas) {
      if (!isAreaRow(row)) continue;
      areas.push(row.trim());
      if (areas.length >= MAX_AREA_ROWS) break;
    }
    if (!areas.length) continue;

    // Slots are the same structure cleanWidgetSlots already bounds, one layout
    // deep - reused rather than restated so both paths share one set of caps.
    const slots = cleanWidgetSlots({ [layoutId]: spec.slots })[layoutId];
    if (!slots) continue;

    const entry = {
      label: cleanLayoutLabel(spec.label) || layoutId,
      grid: { columns: grid.columns, rows: grid.rows, areas },
      slots,
    };

    // chrome is optional here exactly as it is in layouts.json: normalizeLayout()
    // defaults it to the first region that does not hold the terminal.
    const chrome = spec.chrome;
    if (chrome && typeof chrome === 'object' && !Array.isArray(chrome)) {
      const picked = {};
      if (isIdish(chrome.brand)) picked.brand = chrome.brand;
      if (isIdish(chrome.status)) picked.status = chrome.status;
      if (Object.keys(picked).length) entry.chrome = picked;
    }

    out[layoutId] = entry;
    if (Object.keys(out).length >= MAX_CUSTOM_LAYOUTS) break;
  }
  return out;
}

/**
 * Sanitizes a raw terminal-appearance prefs object (e.g. parsed from JSON, or
 * a partial write payload). Every field is validated independently and falls
 * back to DEFAULTS on a missing/wrong-typed/out-of-range value, so a garbage
 * or partial input always yields a fully-populated, safe-to-apply result.
 */
function clampTermPrefs(raw, opts = {}) {
  const obj = raw && typeof raw === 'object' ? raw : {};
  const fallbackFont = opts && (typeof opts === 'string' || opts.platform)
    ? defaultTermFontFamily(opts)
    : DEFAULTS.termFontFamily;
  const num = (v, min, max, fallback) => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : fallback;
  };
  // Number(null) is 0, so the plain num() above would turn "follow the theme"
  // into a fully transparent layer. This keeps null as null.
  const alphaPct = (v) => {
    // Type-check BEFORE coercing: Number([]) is 0 and Number(null) is 0, so a
    // plain Number() would read junk out of a hand-edited prefs file as a
    // fully see-through layer instead of as "follow the theme".
    if (typeof v !== 'number' && typeof v !== 'string') return null;
    if (v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? Math.round(Math.max(0, Math.min(100, n))) : null;
  };
  return {
    termFontFamily:
      typeof obj.termFontFamily === 'string' && obj.termFontFamily.trim()
        ? obj.termFontFamily
        : fallbackFont,
    termFontSize: Math.round(num(obj.termFontSize, 8, 32, DEFAULTS.termFontSize)),
    termLineHeight: num(obj.termLineHeight, 0.8, 3, DEFAULTS.termLineHeight),
    termLetterSpacing: num(obj.termLetterSpacing, -5, 20, DEFAULTS.termLetterSpacing),
    termCursorStyle: TERM_CURSOR_STYLES.includes(obj.termCursorStyle)
      ? obj.termCursorStyle
      : DEFAULTS.termCursorStyle,
    termCursorBlink:
      typeof obj.termCursorBlink === 'boolean' ? obj.termCursorBlink : DEFAULTS.termCursorBlink,
    termScrollback: Math.round(num(obj.termScrollback, 0, 1000000, DEFAULTS.termScrollback)),
    termBgOpacity: Math.round(num(obj.termBgOpacity, 0, 100, DEFAULTS.termBgOpacity)),
    termBgBlur: Math.round(num(obj.termBgBlur, 0, 20, DEFAULTS.termBgBlur)),
    termBgImage:
      typeof obj.termBgImage === 'string' && obj.termBgImage.startsWith('data:image/')
        ? obj.termBgImage
        : null,
    // nullable percent: anything non-finite (including an explicit null from
    // the "Follow theme" button) collapses to null rather than to a number,
    // because null is a real state here and not a missing value.
    surfaceAlphaGround: alphaPct(obj.surfaceAlphaGround),
    surfaceAlphaEdge: alphaPct(obj.surfaceAlphaEdge),
    surfaceAlphaPanel: alphaPct(obj.surfaceAlphaPanel),
    surfaceAlphaTerm: alphaPct(obj.surfaceAlphaTerm),
    surfaceAlphaChrome: alphaPct(obj.surfaceAlphaChrome),
  };
}

/**
 * Sanitizes the Feature #4 auto-compact trigger trio from a raw object (parsed
 * JSON, or a partial write payload). Every field is validated independently and
 * an out-of-range number clamps into range while a non-number falls back to its
 * default - same reject-and-repair boundary as clampTermPrefs above.
 * @returns {{autoCompactMode: string, autoCompactEveryTurns: number, autoCompactAfterMinutes: number}}
 */
function clampAutoCompactPrefs(raw) {
  const obj = raw && typeof raw === 'object' ? raw : {};
  const intIn = (v, min, max, fallback) => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.max(min, Math.min(max, Math.round(n))) : fallback;
  };
  return {
    autoCompactMode: AUTO_COMPACT_MODES.includes(obj.autoCompactMode)
      ? obj.autoCompactMode
      : DEFAULTS.autoCompactMode,
    // 1..999 turns and 1..1440 minutes (a day): below 1 is meaningless (fire
    // every turn / every tick), above the cap is a hand-edit or a fat-finger.
    autoCompactEveryTurns: intIn(obj.autoCompactEveryTurns, 1, 999, DEFAULTS.autoCompactEveryTurns),
    autoCompactAfterMinutes: intIn(
      obj.autoCompactAfterMinutes,
      1,
      1440,
      DEFAULTS.autoCompactAfterMinutes
    ),
  };
}

/**
 * Sanitizes the v0.10 modifier axes: density, font pack, glow, motion.
 *
 * A pure whitelist per axis - the strictest of the three clamps in this file,
 * and deliberately so. The numbers these ids stand for live in styles.css; an
 * id that is not on the list has no block to match, so letting one through
 * would not produce a wrong look, it would produce the DEFAULT look while
 * ui.local.json and the Settings select both insist otherwise. Silent
 * disagreement between the file and the screen is the failure worth blocking.
 *
 * Every axis falls back independently: one bad id costs that axis, not all four.
 * @returns {{density: string, fontPack: string, glow: string, motion: string}}
 */
function clampModifierPrefs(raw) {
  const obj = raw && typeof raw === 'object' ? raw : {};
  const pick = (v, allowed, fallback) => (allowed.includes(v) ? v : fallback);
  return {
    density: pick(obj.density, DENSITIES, DEFAULTS.density),
    fontPack: pick(obj.fontPack, FONT_PACKS, DEFAULTS.fontPack),
    glow: pick(obj.glow, GLOW_LEVELS, DEFAULTS.glow),
    motion: pick(obj.motion, MOTION_LEVELS, DEFAULTS.motion),
  };
}

/** Reads UI preferences; a missing or corrupt file falls back to DEFAULTS. */
/** @param {{strict?: boolean}} [opts] strict (for a write): a locked file throws. */
function readUiPrefs({ strict = false } = {}) {
  try {
    const obj = JSON.parse(fs.readFileSync(file(), 'utf8'));
    return {
      theme: typeof obj.theme === 'string' && obj.theme ? obj.theme : DEFAULTS.theme,
      lang: LANGS.includes(obj.lang) ? obj.lang : DEFAULTS.lang,
      effectsStrength: cleanEffectsStrength(obj.effectsStrength),
      // Windows backdrop material. READ PATH MATTERS AS MUCH AS THE WRITE ONE:
      // this function builds an explicit allowlist rather than spreading
      // DEFAULTS, so a key added to DEFAULTS and to writeUiPrefs but not to
      // this list round-trips to disk and then reads back undefined - which is
      // what handed createWindow an undefined material on 2026-09-13.
      windowMaterial: WINDOW_MATERIALS.includes(obj.windowMaterial)
        ? obj.windowMaterial
        : DEFAULTS.windowMaterial,
      // Missing key => enabled (prefs file written before this option existed).
      boot: typeof obj.boot === 'boolean' ? obj.boot : DEFAULTS.boot,
      // An unknown profile id is filtered out later by main.js (getProfile);
      // here we only check the type.
      profile: typeof obj.profile === 'string' && obj.profile ? obj.profile : DEFAULTS.profile,
      // An unknown layout id is filtered out in the renderer (getLayout returns
      // null -> fall back to activeLayout); here we only check the type.
      layout: typeof obj.layout === 'string' && obj.layout ? obj.layout : DEFAULTS.layout,
      // Missing key => filtered (prefs file written before this option existed).
      hideSystemPorts:
        typeof obj.hideSystemPorts === 'boolean' ? obj.hideSystemPorts : DEFAULTS.hideSystemPorts,
      // Missing key => enabled (prefs file written before this option existed).
      soundEnabled: typeof obj.soundEnabled === 'boolean' ? obj.soundEnabled : DEFAULTS.soundEnabled,
      voiceEnabled: typeof obj.voiceEnabled === 'boolean' ? obj.voiceEnabled : DEFAULTS.voiceEnabled,
      // Missing key => disabled (prefs file written before this option existed).
      voiceDuckingEnabled:
        typeof obj.voiceDuckingEnabled === 'boolean'
          ? obj.voiceDuckingEnabled
          : DEFAULTS.voiceDuckingEnabled,
      soundVolume: typeof obj.soundVolume === 'number' ? clampVolume(obj.soundVolume) : DEFAULTS.soundVolume,
      soundKeystrokeVariant:
        typeof obj.soundKeystrokeVariant === 'string' &&
        KEYSTROKE_VARIANT_IDS.includes(obj.soundKeystrokeVariant)
          ? obj.soundKeystrokeVariant
          : DEFAULTS.soundKeystrokeVariant,
      soundLongTaskMinutes:
        typeof obj.soundLongTaskMinutes === 'number'
          ? clampLongTaskMinutes(obj.soundLongTaskMinutes)
          : DEFAULTS.soundLongTaskMinutes,
      soundReadOutputEnabled:
        typeof obj.soundReadOutputEnabled === 'boolean'
          ? obj.soundReadOutputEnabled
          : DEFAULTS.soundReadOutputEnabled,
      // Missing key => disabled (prefs file written before this option existed).
      clipboardEnabled:
        typeof obj.clipboardEnabled === 'boolean' ? obj.clipboardEnabled : DEFAULTS.clipboardEnabled,
      // Missing key => disabled (prefs file written before this option existed).
      notificationsEnabled:
        typeof obj.notificationsEnabled === 'boolean'
          ? obj.notificationsEnabled
          : DEFAULTS.notificationsEnabled,
      // Missing key => ENABLED, the opposite of the two above: every prefs file
      // written before today predates the feature, and defaulting those to off
      // would hide it from exactly the installs it was built for.
      screenshotPasteEnabled:
        typeof obj.screenshotPasteEnabled === 'boolean'
          ? obj.screenshotPasteEnabled
          : DEFAULTS.screenshotPasteEnabled,
      // Missing key => ENABLED, same reasoning as screenshotPasteEnabled.
      todoToolsEnabled:
        typeof obj.todoToolsEnabled === 'boolean' ? obj.todoToolsEnabled : DEFAULTS.todoToolsEnabled,
      orchestraWorkerModel: isWorkerModel(obj.orchestraWorkerModel)
        ? obj.orchestraWorkerModel
        : DEFAULTS.orchestraWorkerModel,
      orchestraPermissionMode: ORCHESTRA_PERMISSION_MODES.includes(obj.orchestraPermissionMode)
        ? obj.orchestraPermissionMode
        : DEFAULTS.orchestraPermissionMode,
      orchestraWorkerEffort: workerEffortOf(obj.orchestraWorkerEffort) || DEFAULTS.orchestraWorkerEffort,
      orchestraPlannerEffort: isEffort(obj.orchestraPlannerEffort)
        ? obj.orchestraPlannerEffort
        : DEFAULTS.orchestraPlannerEffort,
      orchestraPlannerModel: CLAUDE_MODELS.includes(obj.orchestraPlannerModel)
        ? obj.orchestraPlannerModel
        : DEFAULTS.orchestraPlannerModel,
      orchestraPlannerAgyModel: agyPlannerModelOf(obj.orchestraPlannerAgyModel),
      orchestraWorkers: workersPrefOf(obj),
      orchestraModelPool: modelPoolPrefOf(obj.orchestraModelPool),
      orchestraFollowups: obj.orchestraFollowups === true,
      orchestraEmergencyEffort: emergencyEffortOf(obj.orchestraEmergencyEffort) || DEFAULTS.orchestraEmergencyEffort,
      orchestraAgyMaxParallel: kindCapOf(obj.orchestraAgyMaxParallel) || DEFAULTS.orchestraAgyMaxParallel,
      orchestraFreeMaxParallel: kindCapOf(obj.orchestraFreeMaxParallel) || DEFAULTS.orchestraFreeMaxParallel,
      orchestraIntegration: ORCHESTRA_INTEGRATION_MODES.includes(obj.orchestraIntegration)
        ? obj.orchestraIntegration
        : DEFAULTS.orchestraIntegration,
      orchestraAllowedTools: allowedToolList(obj.orchestraAllowedTools) || [],
      orchestraCheckCommand: checkCommandOf(obj.orchestraCheckCommand) || DEFAULTS.orchestraCheckCommand,
      // Missing or unknown => 'ask', never a silent 'automatic'.
      orchestraSupabaseApply: SUPABASE_APPLY_MODES.includes(obj.orchestraSupabaseApply)
        ? obj.orchestraSupabaseApply
        : DEFAULTS.orchestraSupabaseApply,
      // Opt-in God Mode evolutions: only a stored true turns one on.
      orchestraAbBuild: obj.orchestraAbBuild === true,
      orchestraSelfHeal: obj.orchestraSelfHeal === true,
      orchestraContextGuard: obj.orchestraContextGuard === true,
      // Missing key => disabled (prefs file written before this option existed).
      askUseLocalModel:
        typeof obj.askUseLocalModel === 'boolean' ? obj.askUseLocalModel : DEFAULTS.askUseLocalModel,
      missionModel: missionModelOf(obj.missionModel) || DEFAULTS.missionModel,
      // Missing key => disabled (prefs file written before this option existed).
      autoProceedArmed:
        typeof obj.autoProceedArmed === 'boolean' ? obj.autoProceedArmed : DEFAULTS.autoProceedArmed,
      // Missing key => disabled (prefs file written before this option existed).
      autoCompactArmed:
        typeof obj.autoCompactArmed === 'boolean' ? obj.autoCompactArmed : DEFAULTS.autoCompactArmed,
      // Missing keys => nothing folded, every preset at its authored widths and
      // authored arrangement.
      collapsed: cleanCollapsed(obj.collapsed),
      layoutSizes: cleanLayoutSizes(obj.layoutSizes),
      widgetSlots: cleanWidgetSlots(obj.widgetSlots),
      railedRegions: cleanRailedRegions(obj.railedRegions),
      customLayouts: cleanCustomLayouts(obj.customLayouts),
      welcomeSeen: versionOf(obj.welcomeSeen),
      welcomeChecked: obj.welcomeChecked === true,
      pwaUrl: normalizePwaUrl(obj.pwaUrl),
      ...Object.fromEntries(MODULE_HIDE_KEYS.map((k) => [k, obj[k] === true])),
      hubWidth: cleanHubWidth(obj.hubWidth),
      hubBriefHintSeen: obj.hubBriefHintSeen === true,
      hubAutoOpen: cleanHubAutoOpen(obj.hubAutoOpen),
      // Missing key => toasts on (they still need notificationsEnabled).
      hubToasts: obj.hubToasts !== false,
      hubSources: cleanHubSources(obj.hubSources),
      usageVisibility: cleanUsageVisibility(obj.usageVisibility),
      ...clampAutoCompactPrefs(obj),
      ...clampTermPrefs(obj),
      ...clampModifierPrefs(obj),
    };
  } catch (err) {
    if (strict && !(err instanceof SyntaxError || (err && err.code === 'ENOENT'))) throw err;
    return { ...DEFAULTS, usageVisibility: cleanUsageVisibility(null) };
  }
}

/**
 * Merges and writes preferences. Accepts a partial
 * { theme?, lang?, effectsStrength?, boot?, profile?, layout?, hideSystemPorts?, soundEnabled?,
 *   voiceEnabled?, voiceDuckingEnabled?,
 *   soundVolume?, soundKeystrokeVariant?, soundLongTaskMinutes?,
 *   soundReadOutputEnabled?, autoProceedArmed?, autoCompactArmed?,
 *   autoCompactMode?, autoCompactEveryTurns?,
 *   autoCompactAfterMinutes?, termFontFamily?, termFontSize?, termLineHeight?,
 *   termLetterSpacing?, termCursorStyle?, termCursorBlink?, termScrollback?,
 *   termBgOpacity?, termBgBlur?, termBgImage?, collapsed?, layoutSizes?,
 *   widgetSlots?, density?, fontPack?, glow?, motion? }.
 * @returns {object|null} the new state, or null if the write failed
 */
function writeUiPrefs(partial) {
  try {
    const next = readUiPrefs({ strict: true });
    if (partial && typeof partial.theme === 'string' && partial.theme) next.theme = partial.theme;
    if (partial && LANGS.includes(partial.lang)) next.lang = partial.lang;
    if (partial && 'effectsStrength' in partial) {
      next.effectsStrength = cleanEffectsStrength(partial.effectsStrength);
    }
    if (partial && WINDOW_MATERIALS.includes(partial.windowMaterial)) {
      next.windowMaterial = partial.windowMaterial;
    }
    if (partial && typeof partial.boot === 'boolean') next.boot = partial.boot;
    if (partial && typeof partial.profile === 'string' && partial.profile) {
      next.profile = partial.profile;
    }
    if (partial && typeof partial.layout === 'string' && partial.layout) {
      next.layout = partial.layout;
    }
    if (partial && typeof partial.hideSystemPorts === 'boolean') {
      next.hideSystemPorts = partial.hideSystemPorts;
    }
    if (partial && typeof partial.soundEnabled === 'boolean') next.soundEnabled = partial.soundEnabled;
    if (partial && typeof partial.voiceEnabled === 'boolean') next.voiceEnabled = partial.voiceEnabled;
    if (partial && typeof partial.voiceDuckingEnabled === 'boolean') {
      next.voiceDuckingEnabled = partial.voiceDuckingEnabled;
    }
    if (partial && typeof partial.soundVolume === 'number') next.soundVolume = clampVolume(partial.soundVolume);
    if (
      partial &&
      typeof partial.soundKeystrokeVariant === 'string' &&
      KEYSTROKE_VARIANT_IDS.includes(partial.soundKeystrokeVariant)
    ) {
      next.soundKeystrokeVariant = partial.soundKeystrokeVariant;
    }
    if (partial && typeof partial.soundLongTaskMinutes === 'number') {
      next.soundLongTaskMinutes = clampLongTaskMinutes(partial.soundLongTaskMinutes);
    }
    if (partial && typeof partial.soundReadOutputEnabled === 'boolean') {
      next.soundReadOutputEnabled = partial.soundReadOutputEnabled;
    }
    if (partial && typeof partial.clipboardEnabled === 'boolean') {
      next.clipboardEnabled = partial.clipboardEnabled;
    }
    if (partial && typeof partial.askUseLocalModel === 'boolean') {
      next.askUseLocalModel = partial.askUseLocalModel;
    }
    if (partial && missionModelOf(partial.missionModel)) {
      next.missionModel = partial.missionModel;
    }
    if (partial && typeof partial.notificationsEnabled === 'boolean') {
      next.notificationsEnabled = partial.notificationsEnabled;
    }
    if (partial && typeof partial.screenshotPasteEnabled === 'boolean') {
      next.screenshotPasteEnabled = partial.screenshotPasteEnabled;
    }
    if (partial && typeof partial.todoToolsEnabled === 'boolean') {
      next.todoToolsEnabled = partial.todoToolsEnabled;
    }
    if (partial && isWorkerModel(partial.orchestraWorkerModel)) {
      next.orchestraWorkerModel = partial.orchestraWorkerModel;
    }
    if (partial && ORCHESTRA_PERMISSION_MODES.includes(partial.orchestraPermissionMode)) {
      next.orchestraPermissionMode = partial.orchestraPermissionMode;
    }
    if (partial && emergencyEffortOf(partial.orchestraEmergencyEffort)) {
      next.orchestraEmergencyEffort = partial.orchestraEmergencyEffort;
    }
    // Per-kind caps: an integer in range or the old value stays.
    for (const key of ['orchestraAgyMaxParallel', 'orchestraFreeMaxParallel']) {
      if (partial && kindCapOf(partial[key])) next[key] = partial[key];
    }
    if (partial && workerEffortOf(partial.orchestraWorkerEffort)) {
      next.orchestraWorkerEffort = partial.orchestraWorkerEffort;
    }
    if (partial && isEffort(partial.orchestraPlannerEffort)) {
      next.orchestraPlannerEffort = partial.orchestraPlannerEffort;
    }
    if (partial && CLAUDE_MODELS.includes(partial.orchestraPlannerModel)) {
      next.orchestraPlannerModel = partial.orchestraPlannerModel;
    }
    // null = agy's default model; anything but an agy family key is ignored.
    if (partial && Object.prototype.hasOwnProperty.call(partial, 'orchestraPlannerAgyModel')) {
      if (partial.orchestraPlannerAgyModel === null) next.orchestraPlannerAgyModel = null;
      else if (agyPlannerModelOf(partial.orchestraPlannerAgyModel)) next.orchestraPlannerAgyModel = partial.orchestraPlannerAgyModel;
    }
    if (partial && normalizeWorkers(partial.orchestraWorkers)) {
      next.orchestraWorkers = partial.orchestraWorkers;
    }
    // null clears the saved pool (the pickers follow the single model again);
    // an off-shape pool is ignored, the saved one stays.
    if (partial && Object.prototype.hasOwnProperty.call(partial, 'orchestraModelPool')) {
      if (partial.orchestraModelPool === null) next.orchestraModelPool = null;
      else if (modelPoolPrefOf(partial.orchestraModelPool)) next.orchestraModelPool = modelPoolPrefOf(partial.orchestraModelPool);
    }
    if (partial && ORCHESTRA_INTEGRATION_MODES.includes(partial.orchestraIntegration)) {
      next.orchestraIntegration = partial.orchestraIntegration;
    }
    if (partial && allowedToolList(partial.orchestraAllowedTools)) {
      next.orchestraAllowedTools = allowedToolList(partial.orchestraAllowedTools);
    }
    if (partial && checkCommandOf(partial.orchestraCheckCommand)) {
      next.orchestraCheckCommand = checkCommandOf(partial.orchestraCheckCommand);
    }
    if (partial && SUPABASE_APPLY_MODES.includes(partial.orchestraSupabaseApply)) {
      next.orchestraSupabaseApply = partial.orchestraSupabaseApply;
    }
    // God Mode opt-in evolutions: booleans only, anything else is ignored.
    for (const key of ['orchestraAbBuild', 'orchestraSelfHeal', 'orchestraContextGuard', 'orchestraFollowups']) {
      if (partial && typeof partial[key] === 'boolean') next[key] = partial[key];
    }
    if (partial && typeof partial.autoProceedArmed === 'boolean') {
      next.autoProceedArmed = partial.autoProceedArmed;
    }
    if (partial && typeof partial.autoCompactArmed === 'boolean') {
      next.autoCompactArmed = partial.autoCompactArmed;
    }
    // Feature #4: merge only the auto-compact keys actually present, then
    // re-validate the trio as a unit (same shape as the term* block below) -
    // `next` already holds validated values, so a garbage `partial` field can't
    // corrupt the file and an omitted one keeps its current value.
    const AC_KEYS = ['autoCompactMode', 'autoCompactEveryTurns', 'autoCompactAfterMinutes'];
    if (partial && AC_KEYS.some((k) => k in partial)) {
      const merged = {
        autoCompactMode: next.autoCompactMode,
        autoCompactEveryTurns: next.autoCompactEveryTurns,
        autoCompactAfterMinutes: next.autoCompactAfterMinutes,
      };
      for (const key of AC_KEYS) {
        if (key in partial) merged[key] = partial[key];
      }
      Object.assign(next, clampAutoCompactPrefs(merged));
    }
    // Both are sent WHOLE, not merged per entry: the renderer holds the live
    // set/map and writes all of it. Merging here instead would make an unfolded
    // panel or a reset width impossible to express.
    if (partial && Array.isArray(partial.collapsed)) {
      next.collapsed = cleanCollapsed(partial.collapsed);
    }
    if (partial && partial.layoutSizes && typeof partial.layoutSizes === 'object') {
      next.layoutSizes = cleanLayoutSizes(partial.layoutSizes);
    }
    if (partial && partial.widgetSlots && typeof partial.widgetSlots === 'object') {
      next.widgetSlots = cleanWidgetSlots(partial.widgetSlots);
    }
    if (partial && partial.railedRegions && typeof partial.railedRegions === 'object') {
      next.railedRegions = cleanRailedRegions(partial.railedRegions);
    }
    // Whole map, same as the three above: the builder holds every saved layout
    // and writes all of them, which is what makes deleting one expressible.
    if (partial && partial.customLayouts && typeof partial.customLayouts === 'object') {
      next.customLayouts = cleanCustomLayouts(partial.customLayouts);
    }
    if (partial && 'welcomeSeen' in partial && (partial.welcomeSeen === null || versionOf(partial.welcomeSeen))) {
      next.welcomeSeen = partial.welcomeSeen === null ? null : versionOf(partial.welcomeSeen);
    }
    if (partial && typeof partial.welcomeChecked === 'boolean') next.welcomeChecked = partial.welcomeChecked;
    // null clears the PWA address; anything else must pass the https check.
    if (partial && 'pwaUrl' in partial && (partial.pwaUrl === null || normalizePwaUrl(partial.pwaUrl))) {
      next.pwaUrl = partial.pwaUrl === null ? null : normalizePwaUrl(partial.pwaUrl);
    }
    for (const key of MODULE_HIDE_KEYS) {
      if (partial && typeof partial[key] === 'boolean') next[key] = partial[key];
    }
    if (partial && 'hubWidth' in partial) next.hubWidth = cleanHubWidth(partial.hubWidth);
    if (partial && typeof partial.hubBriefHintSeen === 'boolean') next.hubBriefHintSeen = partial.hubBriefHintSeen;
    if (partial && HUB_AUTO_OPEN.includes(partial.hubAutoOpen)) next.hubAutoOpen = partial.hubAutoOpen;
    if (partial && typeof partial.hubToasts === 'boolean') next.hubToasts = partial.hubToasts;
    // Sent WHOLE, like collapsed / layoutSizes: turning a group back on must be expressible.
    if (partial && partial.hubSources && typeof partial.hubSources === 'object') next.hubSources = cleanHubSources(partial.hubSources);
    // Sent whole (both tab kinds); a garbage value repairs to the defaults.
    if (partial && 'usageVisibility' in partial) next.usageVisibility = cleanUsageVisibility(partial.usageVisibility);
    // Only the term* keys actually present in `partial` should move; anything
    // omitted keeps its current (already-validated) value from `next` rather
    // than reverting to DEFAULTS - clampTermPrefs still re-validates the
    // merged result, so a garbage value in `partial` can't corrupt the file.
    const TERM_KEYS = [
      'termFontFamily',
      'termFontSize',
      'termLineHeight',
      'termLetterSpacing',
      'termCursorStyle',
      'termCursorBlink',
      'termScrollback',
      'termBgOpacity',
      'termBgBlur',
      'termBgImage',
      'surfaceAlphaGround',
      'surfaceAlphaEdge',
      'surfaceAlphaPanel',
      'surfaceAlphaTerm',
      'surfaceAlphaChrome',
    ];
    const mergedTerm = { ...next };
    if (partial) {
      for (const key of TERM_KEYS) {
        if (key in partial) mergedTerm[key] = partial[key];
      }
    }
    Object.assign(next, clampTermPrefs(mergedTerm));
    // v0.10 modifiers: same merge-then-revalidate shape as the two blocks above.
    // Each axis is independent, so a partial write ({ glow: 'off' }) must not
    // reset the other three to their defaults.
    const MOD_KEYS = ['density', 'fontPack', 'glow', 'motion'];
    const mergedMods = {
      density: next.density,
      fontPack: next.fontPack,
      glow: next.glow,
      motion: next.motion,
    };
    if (partial) {
      for (const key of MOD_KEYS) {
        if (key in partial) mergedMods[key] = partial[key];
      }
    }
    Object.assign(next, clampModifierPrefs(mergedMods));
    paths.ensureUserDir();
    saveJson(file(), next);
    return next;
  } catch {
    return null;
  }
}

module.exports = {
  readUiPrefs,
  writeUiPrefs,
  defaultTermFontFamily,
  DEFAULT_TERM_FONT_WIN,
  DEFAULT_TERM_FONT_MAC,
  clampTermPrefs,
  clampAutoCompactPrefs,
  clampModifierPrefs,
  cleanEffectsStrength,
  cleanHubWidth,
  cleanHubAutoOpen,
  cleanCollapsed,
  cleanLayoutSizes,
  cleanWidgetSlots,
  cleanRailedRegions,
  cleanCustomLayouts,
  MISSION_MODELS,
  missionModelOf,
  ORCHESTRA_WORKER_MODELS,
  modelPoolPrefOf,
  agyPlannerModelOf,
  checkCommandOf,
  workerEffortOf,
  emergencyEffortOf,
  SUPABASE_APPLY_MODES,
};
