// ============================================================================
// LunaCore - Electron main process
// ----------------------------------------------------------------------------
// Responsible for:
//   * creating the app window,
//   * starting the pseudo-terminal (node-pty) with a system shell + `claude`,
//   * the IPC bridge: renderer <-> PTY (Action Injector + Passive Observer).
//
// THE "ZERO EXTRA TOKENS" RULE:
//   This file injects NO hidden prompts. It only:
//   - passes raw user input (keyboard + buttons) to PTY stdin,
//   - relays the raw PTY stdout stream to the renderer to display/parse.
// ============================================================================

const { app, BrowserWindow, ipcMain, shell, dialog, clipboard, powerSaveBlocker, Notification, powerMonitor } = require('electron');

// Host mode (docs/done_docs/DONE_REMOTE_HOST_PLAN.md, "Host runtime"): `--host` runs the
// headless src/hostmain.js instead of the HUD, before any HUD module loads.
// A CommonJS module may return at the top level: nothing below runs then.
// eslint-disable-next-line no-use-before-define
if (require('./hostmain').boot({ argv: process.argv, hud: () => ({ cloud, chatTabs: phoneTabs, configSync, godmode: phoneGodmode, memory: phoneMemory }) }) !== 'hud') return;
const path = require('path');
const os = require('os');
const fs = require('fs');
const { randomUUID } = require('crypto');
const { spawn, execFile, execFileSync } = require('child_process');
const platform = require('./platform');
const { hydrateProcessPath, defaultShellArgs } = require('./shellPath');

// Hydrate PATH from the user's macOS login shell once at startup so GUI-launched
// Electron finds CLIs installed via Homebrew or ~/.local/bin (no-op on Windows).
hydrateProcessPath();
// @lydell/node-pty: a maintained fork of node-pty with prebuilds (N-API),
// works without compiling node-gyp / Visual Studio. API-compatible with node-pty.
const pty = require('@lydell/node-pty');
// Passive Observer (Phase 3): tool detection from stdout + tailing the
// JSONL transcript for real context-window usage. Read-only, zero tokens.
const {
  detectTools,
  detectApprovalPrompt,
  detectSignalEdges,
  TranscriptWatcher,
  isLongTurn,
  encodeProjectDir,
} = require('./observer');
const { sessionTranscriptPath } = require('./observerPaths');
// The same for an Antigravity (agy) tab, from agy's own transcript: files it
// touches and an ESTIMATED context fill (agy logs no token counts).
const { transcriptKindFor, conversationIdFromCommand } = require('./agytranscript');
const { AgyTranscriptWatcher, AGY_APP_DATA_DIR } = require('./agywatcher');
const { snapshotSessionProcs, hasChildProcess, runsClaude } = require('./sessionProcs');
const { SessionProcsHub, registerSessionProcsIpc } = require('./sessionProcsIpc');
// Session -> Markdown export: pure transcript renderer. The disk read + save
// dialog live here in main; the parsing is all in the module (unit-tested).
const { transcriptToMarkdown } = require('./sessionExport');
// §4.2: literal TUI substrings used to recognize an approval prompt - data,
// not code, since the CLI text can change between releases (config/sound-triggers.json).
const { loadSoundTriggers } = require('./soundTriggers');
// Launch profiles (Phase 4): "how to start a session" definitions from JSON.
const {
  loadProfiles,
  getProfile,
  redactProfile,
  addProfile,
  updateProfile,
  removeProfile,
} = require('./profiles');
const { loadProviders, getProviderTemplate, buildProfileFromTemplate, isCcrProfile } = require('./providers');
// Renderer payload -> template entry for profiles:add/update-from-template.
const { resolveTemplateAdd, resolveTemplateUpdate } = require('./profileinput');
const { localEndpointFromProfile, resolveAutoModel, LocalModelWatcher, probeEndpoint } = require('./lmstudio');
// LM Studio tabs: role-rewriting loopback shim + pre-spawn env/flag prep.
const { ensureShim, stopAllShims } = require('./lmstudioshim');
const { resolveLocalLaunch, prepareLocalLaunch, prepareChainLaunch, launchWhenReady, ensureEmptyMcpConfig } = require('./locallaunch');
const { ensureFallbackProxy, stopAllFallbackProxies, onRoute: onFreeRoute } = require('./fallbackproxy');
const { loadChains, resolveProfileChain } = require('./freechains');
const { pickFreeProfileId } = require('./orchestraFree');
const { clearLineSequence } = require('./shellClearLine');
// The Antigravity (agy) profile and env for worker tabs and headless jobs.
const { agyProfileId, agyEnv, isAgyProfile } = require('./agyprofile');
const { createAgyModels, setSharedAgyModels } = require('./agymodels');
const { createAgyIntake } = require('./agyintake');
const { createAgyCallServers, setSharedAgyCallServers } = require('./agyCallServers');
const { pickCodingProfileId, isCodingProfile } = require('./orchestraHybrid');
const { poolOptions } = require('./orchestraPool');
// Free God Mode v2 plan runs: the plan-worker lockdown and its profile.
const { workerLaunchCommand, lockedRestartCommand, planProfileFrom } = require('./orchestraPlanRunLaunch');
const { createPlanApprover } = require('./orchestraPlanApprove');
const { userDir, ensureUserDir } = require('./paths');
const { detectLmsCli, wakeLmStudio } = require('./lmstudiocli');
const { findApiPort, listModels: listLmStudioModels, loadModel: loadLmStudioModel } = require('./lmstudiosdk');
// CCR (claude-code-router) lifecycle control and the ccr:* IPC - see
// src/ccr.js's header for the trust boundary (CCR's own UI owns all routing
// config; LunaCore only ever starts/stops the process and probes it).
const { createCcrControl, prepareCcrLaunch } = require('./ccrcontrol');
// Keeps an unattended God Mode run alive: no sleep, no throttling, and a
// watchdog that brings a local LM Studio backend back (src/overnight.js).
const { createOvernightGuard, recoverLocalBackend } = require('./overnight');
// God Mode panel's "Don't sleep" switch: runs/kills the keep-awake .bat
// named in config/keepawake.local.json (src/keepawake.js).
const { createKeepAwake, CONFIG_FILE: KEEP_AWAKE_CONFIG } = require('./keepawake');
// Env for every `claude` we start: inherited env minus session markers + layers.
const { withColorSupport, buildSessionEnv, setAccountLayer } = require('./sessionenv');
// Building the start command: decides whether a session can be pinned by id.
const {
  withSessionId,
  withPlainResume,
  withMemoryCard,
  memoryCardLoaded,
  intakeState,
  withAccountResume,
  findExecutable,
  isClaudeCommand,
  isAgyCommand,
} = require('./launch');
// Claude account failover (src/claudeaccounts.js): several subscriptions, one
// harness. The active account's token rides in every plain Claude launch.
const { createClaudeAccounts, failoverEligible, usesOwnBackend, ACCOUNT_ENV } = require('./claudeaccounts');
const { createAuthRecheck, PROBE_ARGS: AUTH_PROBE_ARGS, PROBE_PROMPT: AUTH_PROBE_PROMPT, PROBE_TIMEOUT_MS: AUTH_PROBE_TIMEOUT_MS } = require('./claudeAuthRecheck');
const { execClaude } = require('./lunasworkCritic');
const { registerClaudeAccountsIpc } = require('./claudeaccountsipc');
// Per-account 5 h + weekly usage through usage-only logins (src/claudeaccountusage.js).
const { createAccountUsage } = require('./claudeaccountusage');
const { reserveLimits } = require('./accountreserve');
const { createAccountWake } = require('./accountWake');
const { createReserveEnforcer } = require('./reserveenforce');
const { createTabLimitWait } = require('./tabLimitWait');
const { accountReserveUntil } = require('./lunasworkReserveGate');
const { claudePath } = require('./hostchat');
const { createTabFailover, liveConversationId } = require('./claudefailover');
const { createResumeCheck } = require('./claudeResumeCheck');
// Project switcher: session working directories (cwd) from config/projects.json.
const { loadProjects, getProject, addProject, removeProject, resolveProjectDir, resolveStoredPath } = require('./projects');
const {
  cycleSessionId,
  moveSessionId,
  parseDigitCode,
  projectIdForDigit,
  findSessionIdForProject,
} = require('./hotkeys');
// Localhost port tracker (7B): passive scan of listening ports + kill.
const { killProcess, PortWatcher, scanPortsVia } = require('./ports');
const { PollWorker } = require('./pollWorker');
const { FeedGate, registerFeedGateIpc, followWindow } = require('./feedgate');

// MCP server health: config + transcript-mined usage, and an on-demand probe.
const { getMcpHealth, probeServer } = require('./mcphealth');
// Diagnostics tile: pure functions that turn the three live self-checks (mpv,
// claude on PATH, MCP idle-usage) into check rows. Composed below in diag:report.
const diagnostics = require('./diagnostics');

// Git station: status for the watched repos, plus fetch.
const { readAllRepos, fetchRepo, scanForRepos, readRepoStatus, fetchDir, commitAll, pushCurrent } = require('./gitstation');
// Active-Files Heatmap's second signal: git-sourced changes, for files a
// session touched via Bash/PowerShell rather than Read/Edit/Write (see
// src/gitfiles.js's header for why the transcript path alone misses these).
const { GitFileWatcher, git, pathInsideCwd, realPathInsideCwd } = require('./gitfiles');
// Per-terminal attribution for those git rows: the watcher reads the whole
// repo, this decides which changes belong to which terminal.
const { SessionAttribution } = require('./gitattribution');
// Action cheat-sheets (7C): command groups sent through the Action Injector.
const { loadCheatsheets } = require('./cheatsheets');
// Skill cheat-sheet (7A): auto-scans skill directories -> categories.
const { loadSkills, rescanSkills } = require('./skills');
// Prompt library: multi-line prompts for repeated use.
const { loadPrompts } = require('./prompts');
// Recommended libraries & tools (Ctrl+B): a curated link directory. The loader
// also OWNS the addresses - see the libraries:open handler.
const { loadLibraries, resolveLibraryUrl, addLibraryItem, safeUrl } = require('./libraries');
// /ask: a one-shot headless `claude -p` tool recommender grounded in the
// libraries catalog above. See src/ask.js's header for the trust boundary.
const { runAsk } = require('./ask');
// Mission Control: Gmail cleanup + Calendar through tool-gated headless
// `claude -p` jobs. See src/missionrunner.js's header for the trust boundary.
const { registerMissionIpc } = require('./missioncontrolipc');
// Life dashboard (Ctrl+Shift+N): budget store, shared with the other PCs
// through the cloud (src/lifesync.js). No model call.
const { registerLifeIpc } = require('./lifeipc');
// One Google Calendar client for Mission Control and the bill events (gcalbills.js).
const { createGcal } = require('./gcal');
const { createBillCalendar } = require('./gcalbills');
// Report emails: Gmail sender, God Mode run email, nightly summary.
const { createReportMail } = require('./reportmail');
const { registerMailIpc } = require('./mailipc');
// God Mode finished-run actions: Resend report email (+ release, later).
const orchestraFinishIpc = require('./orchestraFinishIpc');
// Weekly review (Life Week tab, Sunday 20:00 + Generate now) and its email.
const { setupWeeklyReview } = require('./weeklyipc');
const { startLifeSync } = require('./lifesync');
// Cloud sync (docs/done_docs/DONE_CLOUD_SYNC_PLAN.md): Supabase carries the budget, the
// to-dos, settings and snapshots between PCs. Off without config/cloud.local.json.
const { startCloud } = require('./cloudsync');
const { registerCloudIpc } = require('./cloudipc');
// Luna's Work settings + pre-production (docs/tbc_docs/LUNAS_WORK_PLAN.md slice 1.2c)
// and the outer loop run (src/lunaswork.js via src/lunasworkWiring.js).
const { registerLunasworkIpc } = require('./lunasworkipc');
const { createTabResume } = require('./tabResume');
const { createEditorAutosave } = require('./editorAutosave');
const { createGodModeBuilder, claudeProfileIdOf } = require('./lunasworkBuild');
const { createToolsFor: createLunasworkToolsFor } = require('./lunasworkToolkitLaunch');
const { readSettings: readLunasworkSettings, assetToolsFor: lunasworkAssetToolsFor } = require('./lunasworkSettings');
const { createAssetToolsFor: createLunasworkAssetTools } = require('./lunasworkAssetTools');
const { createAssetKeyStore: createLunasworkAssetKeys, registerAssetKeyIpc } = require('./lunasworkAssetKeys');
const { isUnityProject } = require('./lunasworkScene');
const { createSecretStore, createSecretGate } = require('./lunasworkErrorTracking');
const { createLunasWorkRuntime, createMachineRuntime, createAskRuntime, wireDecisionSync } = require('./lunasworkWiring');
const { stagingLines } = require('./lunasworkStaging');
const { profileSummary: lunasworkProfileSummary } = require('./lunasworkSettings');
const { fileQueueStore, phoneQueue } = require('./lunasworkQueue');
const { checkCommandFor: lunasworkCheckCommandFor } = require('./lunasworkRun');
const { createWidget, supabaseRegistry, endpointFor, startClientFeedbackPoll } = require('./lunasworkWidget');
const { createMailReplies } = require('./lunasworkMailReplies');
const { createPlaytestOnce, createConfirmDialog: createPlaytestPassConfirm, registerPlaytestOnceIpc } = require('./lunasworkPlaytestOnce');
const { machineName } = require('./missionledgersync');
const { createHostChatTabs, readOnlySession } = require('./hostchattabs');
const { registerHostChatIpc } = require('./hostchatipc');
const { registerRepoCloneIpc } = require('./reposcloneipc');
const { createDecisionNotifier } = require('./lunasworkDecisionNotify');
const { createHostActions } = require('./hostactions');
const { createHostRepos } = require('./hostrepos');
const { createHostGodmode } = require('./hostgodmode');
const { createHostMemory } = require('./hostmemory');
const { createHostPush } = require('./hostpush');
let cloud = null;
let weeklyReview = null;
let missionBrief = null;
// Highlight extractor: batch tail-trim of video clips via system ffmpeg.
// See src/highlights.js's header for the argv-array security property.
const { detectFfmpeg, listVideoFiles, HighlightBatchJob } = require('./highlights');
// Scratchpad: local notepad kept as a plain text file.
const { readScratchpad, writeScratchpad } = require('./scratchpad');
// Themes (theming): CSS token maps + xterm colors from config/themes.json.
const { loadThemes } = require('./theme');
const { loadLayouts } = require('./layouts');
// UI preferences (theme + language) persisted in config/ui.local.json.
const { readUiPrefs, writeUiPrefs } = require('./uiprefs');
// Opt-in "Use my Luna setup" for native Codex/Gemini tabs (docs/done_docs/DONE_FREE_PROVIDERS_SYNC_PLAN.md).
const { loadLunaSyncPrefs, saveLunaSyncPrefs, lunaLaunchFor, lunaSyncNotice } = require('./lunasynclaunch');
const { readClaudeSetup, listPluginSkills } = require('./lunasyncio');
const { loadGatewayPrefs, withGatewayPort } = require('./freellmgateway');
const { registerFreeLlmIpc } = require('./freellmipc');
const { registerSetupIpc, captureFirstStart } = require('./setupipc');
/** How long the Settings skill picker reuses one walk of the plugin folders. */
const LUNA_SKILL_CACHE_MS = 30000;
// Clickable file:line links in the terminal: resolve a renderer-supplied
// candidate path against the session cwd (reject anything that escapes it),
// then build the editor argv. Pure helpers, see src/editor.js's header.
const { loadEditorConfig, resolveInRoot, buildEditorInvocation } = require('./editor');
// Usage limit counter (5h + week) - GET read from the CLI's OAuth endpoint.
const { fetchUsage, UsageWatcher, nextUsageAnnounced } = require('./usage');
// REMOTE_HOST_PLAN U1: the same read as a `usage` snapshot for the phone.
const { usageSnapshot } = require('./usagesnapshot');
const { createSnapshotPuts } = require('./snapshotputs');
const { createLivePublisher } = require('./godmodelivepub');
const { livesEntry, tabsEntry } = require('./godmodesnapshot');
const { registerInboxIpc } = require('./inboxipc');
// E1: machine telemetry (RAM / CPU / uptime). Plain `os`, zero dependencies,
// zero network - Passive Observer in the strictest possible sense.
const { TelemetryWatcher } = require('./telemetry');
// GPU usage (System tab): own slow timer, shells out to Get-Counter. See
// src/gpu.js's header for why it stays out of telemetry.js's pure sample().
const { GpuSampler } = require('./gpu');
// Media Deck: now-playing (GSMTC) polling + transport/volume commands, own
// timer - see src/media.js's header for why it owns its own IPC push rather
// than being stamped onto another watcher's tick like GpuSampler is.
const { MediaSampler, sendTransportCommand, getVolume, setVolume, toggleMute } = require('./media');

// Clipboard history + pin-board todos + device panel (DONE_LUNACORE_HUD_WIDGET_PLAN.md).
const {
  ClipboardWatcher,
  readHistory,
  writeHistory,
  removeEntry,
  clearHistory,
} = require('./clipboard');

// Screenshots pasted into a session (Win+Shift+S -> Ctrl+V). See
// src/screenshots.js for why a bitmap has to become a file path first.
const { saveClip, pruneClips, clipsDir } = require('./screenshots');

const { readTodos, writeTodos, MAX_ITEMS: MAX_TODO_ITEMS } = require('./todo');
// To-dos merged with the other PCs through the cloud (src/todosync.js).
const { startTodoSync } = require('./todosync');
let todoSync = null;
// The project list (and later other settings) shared through the cloud.
const { startConfigSync } = require('./configsync');
const { lifeParts } = require('./lifedailysync');
let configSync = null;
// Luna Core Memory (docs/untouched_docs/rag-stylememory.md): the markdown
// mirror synced through the cloud's `memory` scope. The per-project switch
// travels with the config sync (configsync.js startConfigSync).
const { startMemory, memoryPaths } = require('./memorysync');
const { createMemoryReader } = require('./memorytools');
const { createEmbedder, createVectorStore, vectorsPath, setSharedVectorStore } = require('./memoryembed');
const { scan: scanMemory } = require('./memorystore');
const { createProposer: createMemoryProposer } = require('./memorypropose');
const { cardFor, writeCard, removeCard } = require('./memorycard');
const { readEnabled: readMemoryProjects } = require('./memoryprojects');
const { projectFromRepoKey } = require('./memoryrecord');
const { createRepoKeys, findRepo } = require('./missionrepokey');
// Phase 4: capture from finished sessions (src/memorycapture.js) and the inbox.
const { createCapture, sessionTranscriptOf } = require('./memorycapture');
// One capture per finished God Mode run, from its report (src/memoryruncapture.js).
const { createRunCapture } = require('./memoryruncapture');
const { listInbox: listMemoryInbox } = require('./memoryinbox');
const { registerMemoryIpc, reviewCount: memoryReviewCount } = require('./memoryipc');
const { registerMemorySearchIpc } = require('./memorysearchipc');
const { runJob: runMemoryJob } = require('./missionrunner');
// Phase 5: the capture and usage log, and the review list of confirmed memories.
const { createLog: createMemoryLog, logPath: memoryLogPath, forSession: forMemorySession, weeklyCounts: memoryWeeklyCounts } = require('./memorylog');
const { graveyardPath: memoryGraveyardPath } = require('./memorygraveyard');
const { toolVerdict: memoryToolVerdict } = require('./memoryreview');
const { enforceAutoOff: enforceMemoryAutoOff, recentAutoOffs: recentMemoryAutoOffs } = require('./memoryautoaccept');
// The usefulness scan, conflicts, decay to the archive, and memory in God Mode
// briefs (src/memoryscan.js, memoryconflict.js, memorydecay.js, memoryinject.js).
const { createScanner: createMemoryScanner, createJobLock: createMemoryJobLock, SCAN_MODEL: MEMORY_SCAN_MODEL, SCAN_TIMEOUT_MS: MEMORY_SCAN_TIMEOUT_MS } = require('./memoryscan');
const { createChecker: createMemoryChecker, CHECK_MODEL: MEMORY_CHECK_MODEL, CHECK_TIMEOUT_MS: MEMORY_CHECK_TIMEOUT_MS } = require('./memorycheck');
const { registerMemoryBrainIpc } = require('./memorybrainipc');
// "Let Opus decide": one click (or once a day) settles the memory inbox.
const { createJudge: createMemoryJudge, createJudgeSchedule: createMemoryJudgeSchedule, JUDGE_MODEL: MEMORY_JUDGE_MODEL, JUDGE_TIMEOUT_MS: MEMORY_JUDGE_TIMEOUT_MS } = require('./memoryjudge');
const { createJudgeStore: createMemoryJudgeStore } = require('./memoryjudgestore');
const { registerMemoryJudgeIpc } = require('./memoryjudgeipc');
const {
  createConsolidator: createMemoryConsolidator,
  createConsolidationSchedule: createMemoryConsolidationSchedule,
  CONSOLIDATE_MODEL: MEMORY_CONSOLIDATE_MODEL,
  CONSOLIDATE_TIMEOUT_MS: MEMORY_CONSOLIDATE_TIMEOUT_MS,
} = require('./memoryconsolidate');
/** One Interrogate answer of the origin-session drawer: a short read of one excerpt. */
const MEMORY_INTERROGATE_TIMEOUT_MS = 2 * 60 * 1000;
const { createChangeTracker: createMemoryChangeTracker } = require('./memorychanges');
const { conflictCount: memoryConflictCount } = require('./memoryconflict');
const { createDecayTimer: createMemoryDecay, createReferenceRecorder: createMemoryReferences } = require('./memorydecay');
const { createInjector: createMemoryInjector } = require('./memoryinject');
const { createRecaller: createMemoryRecaller } = require('./memoryrecall');
const { recallProject, prepareRecallHook, removeRecallHook, recallHookLaunch } = require('./memoryrecallhook');
const MEMORY_EXTRACT_TIMEOUT_MS = 180000;
let memorySync = null;
let memoryCapture = null;
let memoryRunCapture = null;
let handbackScanner = null;
let memoryDecay = null;
// The Sleep Pass's opt-in weekly timer (src/memoryconsolidate.js): set in registerIpc().
let memoryConsolidateSchedule = null;
// "Let Opus decide": its opt-in daily timer (src/memoryjudge.js), set in registerIpc().
let memoryJudgeSchedule = null;
// The notification hub (src/hubipc.js): set in registerIpc(), its done
// provider joins the config sync.
let hubApi = null;
// Task intake (DONE_ORCHESTRATOR_PLAN.md slice 0): a loopback MCP server through
// which a tab's `claude` writes task cards into that tab's project list.
const { IntakeServer, writeSessionConfig, removeSessionConfig } = require('./intake');
const { createFollowupChannel, runStoredLedger } = require('./orchestraFollowups');
const { createHandbackScanner } = require('./orchestraHandbackScan');
const { writeGodModeConfig, withGodModeMcp, hasGodModeMarker } = require('./orchestraFollowupsLaunch');
const {
  addWorktree,
  dirtyCount,
  removeWorktree,
  deleteBranch,
  listOwnBranches,
  worktreeBranches,
  runGit,
  headFailureReason,
  gitDetail,
} = require('./worktrees');
// God Mode v2 (DONE_ORCHESTRATOR_PLAN.md slices 3-5): headless planner, plan board,
// supervisor + per-worker finish (verify, push, tick to-dos), integrator.
const { createOrchestra } = require('./orchestra');
const orchestraStore = require('./orchestraStore');
const { createOrchestraRegistry } = require('./orchestraRegistry');
const { makeOrchestraDeps, sharedPowerDeps, legacyRunProject, approvalRuleFor, godModeFacade, makeBatteryGuard } = require('./orchestraWiring');
const { registerOrchestraIpc } = require('./orchestraIpc');
const { RUN_ID_RE } = require('./orchestraReport');
const { createPostMergeServices } = require('./orchestraPostMerge');
const { applyManualActions } = require('./orchestraApplyActions');
const { createOrchestraAsk } = require('./orchestraAsk');
const { cutRelease, unreleasedCount, releaseResult } = require('./releaseCut');
const { createStatusBoard } = require('./sessionstatus');

const { micState } = require('./devices');
// Sound feedback: persistent `mpv --idle` process + JSON IPC.
const { SoundManager } = require('./soundManager');
const { resolveSoundFile } = require('./sounds');
// §11.2: read Claude's actual output aloud. Zero extra tokens - extraction is
// plain regex on the same transcript fragment TranscriptWatcher already
// tails, synthesis is offline Windows SAPI, no model call in either step.
const { extractSpokenText } = require('./ttsExtract');
const { synthesizeToWav, stopAllTts } = require('./tts');
// Voice ducking: auto-pause the now-playing media while the read-aloud
// narration speaks (src/voiceduck.js - pure policy, deps injected here).
const { createVoiceDuck } = require('./voiceduck');
// D5: updates. Same PURE decisions - `electron-updater` is loaded lazily in
// getAutoUpdater(), only once it's known this build can actually update
// itself.
const {
  supportsUpdates,
  normalizeUpdateInfo,
  releaseUrl,
  releasesUrl,
  progressPercent,
} = require('./update');

// ---- Configuration -----------------------------------------------------------

const IS_WINDOWS = process.platform === 'win32';

// Subscription usage limit counter. Set to false to COMPLETELY disable
// network requests to the usage endpoint (the tile then shows an 'off' state).
const ENABLE_USAGE_METER = true;

// Default shell for the current OS (and login flag on macOS).
const DEFAULT_SHELL = platform.defaultShell();
const DEFAULT_SHELL_ARGS = defaultShellArgs();

// Default (fallback) session start directory - the user's home. The real cwd
// is held by the mutable `activeCwd` below and changed by the project switcher.
const START_CWD = os.homedir();

// How much of a session's previous stdout chunk is prepended to the next one
// before the sound/God-Mode trigger scan runs. Only has to comfortably exceed
// the longest pattern in config/sound-triggers.json - it exists so a phrase
// split across a PTY chunk boundary is still seen whole.
const SCAN_TAIL_CHARS = 512;

/**
 * Returns the path if it's an existing directory; otherwise the home directory.
 * Protects pty.spawn from throwing when a project points at a folder that
 * doesn't exist (e.g. the repo only exists on another machine - LunaCore is
 * meant to be portable).
 * @param {string} dir
 */
function safeCwd(dir) {
  return resolveProjectDir(dir) || START_CWD;
}

/**
 * One dim terminal line when a tab could not start where its project points -
 * the fallback to home must never be silent, or a project switch looks like
 * it did nothing.
 */
function missingDirNotice(dir, lang) {
  const text = lang === 'pl'
    ? `[LunaCore] Folder projektu nie istnieje na tym komputerze: ${dir} - start w ${START_CWD}.`
    : `[LunaCore] Project folder not found on this machine: ${dir} - starting in ${START_CWD}.`;
  return `\x1b[2;33m${text}\x1b[0m\r\n`;
}

// ---- Claude account failover -----------------------------------------------

const claudeAccounts = createClaudeAccounts({
  file: () => (ensureUserDir() ? path.join(userDir(), 'claude-accounts.local.json') : null),
  safeStorage: () => require('electron').safeStorage,
  log: (line) => console.info(`[accounts] ${line}`),
  // Settings repaints on the event; the usage tile only follows usage:update,
  // so the watcher re-emits too (cached readings - a label, order or switch
  // needs no new GETs). It used to wait for the next 90 s tick.
  onChange: () => {
    send('claudeAccounts:changed');
    if (usageWatcher) usageWatcher.refresh({ force: false });
  },
  // Multi God Mode A3: the God Mode registry's memory of accounts that are
  // out joins every pick, so a worker launched later starts on one with room.
  // Read lazily - the registry is built further down.
  extraLimits: () => orchestraRuns.limitedAccounts(),
  onLimitCleared: (id) => orchestraRuns.clearAccountLimit(id),
  // An account at its reserve cap counts as limited (src/accountreserve.js).
  // accountUsage is built just below; read lazily, its last readings only.
  reserveLimits: (accounts, t) => reserveLimits(accounts, accountUsage.readings(), t),
});
setAccountLayer((env) => claudeAccounts.authLayer(env));
// A 401-marked account is re-checked on its own token (2, 10, 30 min, then hourly)
// and the mark lifted once it works - no "Token works again" click needed.
const claudeAuthRecheck = createAuthRecheck({
  accounts: claudeAccounts,
  baseEnv: () => withClaudeOnPath({ ...process.env }),
  // A fresh empty folder per probe: nothing planted in a shared temp dir (a CLAUDE.md) is read.
  runProbe: async (_id, env) => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'luna-auth-probe-'));
    try {
      return await execClaude({ args: [...AUTH_PROBE_ARGS], prompt: AUTH_PROBE_PROMPT, cwd, env, timeoutMs: AUTH_PROBE_TIMEOUT_MS });
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  },
  log: (line) => console.info(line),
});
claudeAuthRecheck.start();
// Usage-only logins per account; the watcher (startUsageWatcher) reads them.
const accountUsage = createAccountUsage({
  accounts: claudeAccounts,
  // An absolute claude.exe from PATH (never a bare name, never a .cmd shim).
  claudeBin: () => claudePath(withClaudeOnPath({ ...process.env }), null),
  log: (line) => console.info(`[accounts] ${line}`),
  onConnected: () => {
    send('claudeAccounts:changed');
    if (usageWatcher) usageWatcher.refresh();
  },
});
/** The transcript of one of the tab's conversations. safeCwd: the folder its CLI really runs in. */
const claudeTranscriptOf = (session, id) => sessionTranscriptPath(safeCwd(session.cwd), id);
const isLiveTab = (session) => sessions.get(session.id) === session;
// A tab on a usage limit moves to the next free account (src/claudefailover.js).
// Every dep is read lazily: profiles, sessions and restartSession are set up
// further down, before any tab can hit a limit.
const { failoverTab, authFailoverTab, continueTab } = createTabFailover({
  accounts: claudeAccounts,
  getProfile: (profileId) => getProfile(profiles, profileId),
  withAccountResume,
  restartSession: (session) => restartSession(session),
  hasTranscript: (session, id) => {
    const file = claudeTranscriptOf(session, id);
    return Boolean(file) && fs.existsSync(file);
  },
  // A resume that did not start leaves a bare shell that looks alive.
  resumeOutcome: createResumeCheck({
    isCurrent: isLiveTab,
    cliRunning: (session) => hasChildProcess(session.proc.pid),
    lastWriteAt: (session, id) => {
      const stat = fs.statSync(claudeTranscriptOf(session, id), { throwIfNoEntry: false });
      return stat ? stat.mtimeMs : 0;
    },
    log: (line) => console.warn(line),
  }),
  // The "needs you" light (cleared by the next key typed there) and voice line.
  onResumeFailed: (session) => {
    statusBoard.approval(session.id);
    const cue = soundManager && readUiPrefs().voiceEnabled !== false ? resolveSoundFile('voice.needYou') : null;
    if (cue) soundManager.play(cue.path);
  },
  send: (channel, payload) => send(channel, payload),
  isCurrent: isLiveTab,
  lang: () => readUiPrefs().lang,
});

// A plain tab stopped with every account out goes on by itself at the first
// reset (src/tabLimitWait.js). God Mode workers are continued by their run.
const tabLimitWait = createTabLimitWait({
  freeAccount: () => claudeAccounts.freeAccount(),
  conversationOf: liveConversationId,
  isCurrent: isLiveTab,
  isWorking: (session) => (statusBoard.current(session.id) || {}).state === 'working',
  claudeOpen: (session) => runsClaude(session.proc.pid),
  // Not every tab with a task is a worker: the design-pack interview (lunasworkipc.js) is a plain chat.
  hasOwner: (session) => hasGodModeMarker(session.launchTask) || orchestraRuns.ownsSession(session.id),
  continueTab,
  log: (line) => console.info(line),
});

/**
 * A turn started or finished: the tab goes on without us (Mati, or Claude Code
 * at its reset). Not while the reserve still holds the account - that turn is
 * stopped too, and the tab goes on waiting.
 */
function endLimitWait(session) {
  if (!reserveEnforcer.heldUntil(session)) tabLimitWait.release(session.id);
}

/**
 * The terminal line shown when a reserve cap stops a turn and no account is
 * free. `held`: the tab itself is continued at the first reset (tabLimitWait).
 */
function reserveStopNotice(at, held, lang) {
  const when = Number.isFinite(at) ? new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '?';
  const stopped = lang === 'pl'
    ? `[LunaCore] Rezerwa konta osiagnieta i zadne inne konto nie jest wolne - zatrzymano do resetu o ${when}.`
    : `[LunaCore] Account reserve reached and no other account is free - stopped until the reset at ${when}.`;
  const goesOn = lang === 'pl' ? ' Ruszy samo, takze gdy inne konto zwolni sie wczesniej.' : ' Continues by itself, sooner if another account frees up.';
  const text = held ? stopped + goesOn : stopped;
  return `\x1b[2;33m${text}\x1b[0m\r\n`;
}

/**
 * One tab's account is out until `at`: the real usage limit (the CLI hit the
 * wall) or a reached reserve cap (src/reserveenforce.js). Both go the same
 * way: another free account takes the tab over (--resume + continue), else
 * the tab waits for the reset and a God Mode run pauses. A reserve hit also
 * has to stop the turn itself - the CLI is still running, it never saw a wall.
 * @param {object} session
 * @param {number|null} at epoch ms of the reset
 * @param {{reserve?: boolean}} [opts]
 */
function handleAccountLimit(session, at, { reserve = false } = {}) {
  // The God Mode registry remembers the account is out until its reset.
  if (session.accountId && !session.ownBackend) orchestraRuns.noteAccountLimit(session.accountId, at);
  // Another Claude account is free: the tab resumes on it, no waiting (and a
  // God Mode run is not paused). The restart also stops the reserved process.
  if (failoverTab(session, at)) return;
  send('godmode:signal', { sessionId: session.id, type: 'usageLimit', resetsAt: at });
  statusBoard.limit(session.id, at);
  // A God Mode v2 worker: with every Claude account out, every run waits for
  // the earliest reset (resume pastes "continue"); otherwise only its own run.
  orchestraRuns.onUsageLimit(session.id, at, { onAccount: !session.ownBackend });
  // Any other tab waits for the first account to reset and goes on there.
  const held = tabLimitWait.hold(session, at);
  if (reserve) stopReservedTurn(session, at, held);
}

/**
 * Stops a turn the CLI would keep running past a reserve cap: Esc, like the
 * God Mode kill. Last, so a failed write cannot skip the limit state above.
 * noteEscStop keeps a second Esc away: two of them open the Rewind panel.
 */
function stopReservedTurn(session, at, held) {
  send('pty:data', { sessionId: session.id, data: reserveStopNotice(at, held, readUiPrefs().lang) });
  if (!session.proc) return;
  try {
    reserveEnforcer.noteEscStop(session.id);
    session.proc.write('\x1b');
    console.info(`[accounts] reserve reached on ${session.accountId} - stopped tab ${session.id}, no other account free`);
  } catch (err) {
    console.warn(`[accounts] reserve reached on ${session.accountId} - could not stop tab ${session.id}: ${(err && err.message) || err}`);
  }
}

// A reached reserve stops work already running on that account, like the real
// limit does (src/reserveenforce.js). Checked after every usage reading and at
// every turn start.
const reserveEnforcer = createReserveEnforcer({
  accounts: () => claudeAccounts.usageTargets(),
  readings: () => accountUsage.readings(),
  sessions: () => sessions.values(),
  isWorking: (session) => (statusBoard.current(session.id) || {}).state === 'working',
  onReserveHit: (session, until) => handleAccountLimit(session, until, { reserve: true }),
  log: (line) => console.warn(`[accounts] ${line}`),
});

// ---- Global state ----------------------------------------------------------

/**
 * A session = one tab: its own PTY, its own profile, its own working directory,
 * and its OWN TranscriptWatcher. That last part is the whole point of
 * multi-session mode - with two live sessions a global watcher would show the
 * metrics of whichever one last twitched, i.e. someone else's numbers in the
 * context bar.
 *
 * @typedef {{
 *   id: string, proc: import('node-pty').IPty|null, profileId: string,
 *   projectId: string|null, cwd: string, branch: string|null, size: {cols:number,rows:number},
 *   watcher: TranscriptWatcher|null, agyWatcher?: AgyTranscriptWatcher|null, alive: boolean
 * }} Session
 */

/** @type {Map<string, Session>} */
const sessions = new Map();
/** Running highlight-extractor batches, keyed by HighlightBatchJob.id. Entries
 *  are removed once their batch reports 'batch-done'/'batch-cancelled', so
 *  this does not grow unbounded across many runs. @type {Map<string, HighlightBatchJob>} */
const highlightJobs = new Map();
/** @type {string|null} id of the session shown in the window */
let activeSessionId = null;
let sessionSeq = 0;

/** @type {BrowserWindow | null} */
let mainWindow = null;
// Windows: ports, GPU and media samples come from one long-lived PowerShell,
// and only while a widget shows them. Elsewhere the pollers run as they always
// did (lsof / osascript, no GPU reading).
const pollWorker = process.platform === 'win32' ? new PollWorker() : null;
const pollQuery = pollWorker ? (name) => pollWorker.request(name) : undefined;
const feedGate = new FeedGate();

/** Lets the gate run a poller on Windows; starts it for good everywhere else. */
function runSampler(feed, sampler) {
  if (pollWorker) feedGate.attach(feed, sampler);
  else sampler.start();
}

/** @type {PortWatcher | null} */
let portWatcher = null;
/** @type {UsageWatcher | null} */
let usageWatcher = null;
// Latest usage reading - the God Mode "start when the window resets" option
// reads the 5 h window's reset time from it.
let latestUsage = null;
/** @type {TelemetryWatcher | null} */
let telemetryWatcher = null;
/** @type {GpuSampler | null} */
let gpuSampler = null;
/** @type {MediaSampler | null} */
let mediaSampler = null;

// Only ever non-null while the user has the clipboard history switched ON -
// stopping it has to actually stop the reading, not just hide the widget.
/** @type {ClipboardWatcher | null} */
let clipboardWatcher = null;
/** @type {SoundManager | null} */
let soundManager = null;
// §11.2: separate mpv instance for spoken narration, own IPC pipe (see
// soundManager.js's `channel` opt) - so a multi-sentence readout gets its own
// `append-play` queue and can't be cut off by an unrelated SFX `replace`.
/** @type {SoundManager | null} */
let narrationManager = null;
/** @type {ReturnType<typeof createVoiceDuck> | null} */
let voiceDuck = null;
// 50%/80% voice announcements (§4.4) - which thresholds already fired for the
// CURRENT 5h window. nextUsageAnnounced() (usage.js) re-arms both once usage
// drops back below 40%.
let usageAnnounced = { at50: false, at80: false };
// Worst-case time for soundManager's mpv IPC socket to come up: CONNECT_DELAY_MS
// (400) + MAX_CONNECT_ATTEMPTS * RECONNECT_DELAY_MS (5 * 300) from soundManager.js.
// play() silently no-ops while `available` is still false, so the startup
// greeting is fired after this margin rather than right after start().
const STARTUP_GREETING_DELAY_MS = 2000;
// Profiles loaded from config/ plus the default id (for new sessions).
let profiles = [];
let activeProfileId = null;
// CCR gateway control + the ccr:* IPC (src/ccrcontrol.js). Reads main's own
// UNREDACTED profiles, so ccr:test-key never needs a token from the renderer.
const ccrControl = createCcrControl({
  send: (channel, payload) => send(channel, payload),
  getProfiles: () => profiles,
  getProviders: () => loadProviders().providers,
  openExternal: (url) => shell.openExternal(url),
  safeUrl,
});
// The last model load Settings asked for and LM Studio accepted - what the
// overnight guard reloads if the model disappears mid-run.
let lastLmStudioLoad = null;
// Overnight guard for the running God Mode tab. Only an LM Studio tab gets the
// backend watchdog (resolveLocalLaunch) - a CCR gateway on loopback is not
// something waking LM Studio could fix.
const overnight = createOvernightGuard({
  blocker: powerSaveBlocker,
  getWebContents: () => (mainWindow && !mainWindow.isDestroyed() ? mainWindow.webContents : null),
  resolveLocal: (sessionId) => {
    const session = sessions.get(sessionId);
    const profile = session ? getProfile(profiles, session.profileId) : null;
    if (!profile || !resolveLocalLaunch(profile, loadProviders().providers)) return null;
    return localEndpointFromProfile(profile);
  },
  probe: (upstream) => probeEndpoint(upstream),
  recover: (ctx) =>
    recoverLocalBackend({
      ...ctx,
      lastLoad: lastLmStudioLoad,
      wake: wakeLmStudio,
      listModels: () => listLmStudioModels({ wake: wakeLmStudio }),
      load: (request) => loadLmStudioModel(request, { wake: wakeLmStudio }),
    }),
  signal: (sessionId, type) => send('godmode:signal', { sessionId, type }),
});
const keepAwake = createKeepAwake({
  platform: process.platform,
  powerSaveBlocker,
  readConfig: () => {
    const file = path.join(userDir(), KEEP_AWAKE_CONFIG);
    return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
  },
  exists: (p) => fs.existsSync(p),
  spawn,
  execFile,
  execFileSync,
  onChange: (status) => send('keepawake:changed', status),
});
// Projects (working directories) loaded from config/ + the default id and the real cwd.
let projects = [];
let activeProjectId = null;
let activeCwd = START_CWD;
// Last known terminal size - the starting point for newly created sessions.
let lastSize = { cols: 80, rows: 24 };

/** The session currently shown in the window (or null). */
function activeSession() {
  return activeSessionId ? sessions.get(activeSessionId) || null : null;
}

/**
 * Resolves a session from an IPC payload. A missing/unknown id => the active
 * session, so a call without a sessionId behaves like the single-session version.
 * @param {unknown} sessionId
 */
function resolveSession(sessionId) {
  if (typeof sessionId === 'string' && sessions.has(sessionId)) {
    return sessions.get(sessionId);
  }
  return activeSession();
}

/**
 * Same as resolveSession, but for anything that WRITES INTO a terminal.
 *
 * The difference is what an unresolvable id means. resolveSession treats it as
 * "no preference, use the active tab" - right for a GUI button that never
 * passes an id. For a targeted write it is dangerous: an id that no longer
 * resolves means the tab is GONE, and falling back sends that tab's text into
 * whatever tab happens to be on screen. That is how a background session's
 * auto-proceed "continue" landed in a healthy terminal that never dropped its
 * connection - the tab was closed while the injection sat on its backoff timer.
 *
 * So: no id at all -> active tab (unchanged). An id that does not resolve ->
 * null, and the caller drops the write.
 * @param {unknown} sessionId
 * @returns {Session|null}
 */
function resolveTargetSession(sessionId) {
  if (sessionId === undefined || sessionId === null) return activeSession();
  if (typeof sessionId === 'string' && sessions.has(sessionId)) {
    return sessions.get(sessionId);
  }
  return null; // the tab this was meant for is gone - do not redirect it
}

/** Sends an event to the renderer, if the window is alive. */
function send(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload);
  }
}

/** Serializable session description for the renderer (no process handles). */
function sessionSummary(s) {
  const profile = getProfile(profiles, s.profileId);
  return {
    id: s.id,
    profileId: s.profileId,
    profileLabel: profile ? profile.label : s.profileId,
    projectId: s.projectId,
    cwd: s.cwd,
    folder: path.basename(s.cwd) || s.cwd,
    branch: s.branch || null,
    // A local-model tab still in its pre-spawn prep counts as alive.
    alive: s.alive || s.preparing === true,
    // 'ready' | 'off' | 'none' | null - drives the to-do widget's ✨ button.
    todoTools: s.todoTools || null,
    // 'agy' for an Antigravity tab (✨ then words its prompt for agy), else null.
    todoCli: s.todoCli || null,
    // An agy tab's own intake server entry (src/agyintake.js), named in the ✨ prompt.
    todoServer: s.todoServer || null,
    // Whether this tab's `claude` started with the memory project card: the
    // work map's Memory station mark. null = not a `claude` tab, or not started yet.
    memoryCard: typeof s.memoryCard === 'boolean' ? s.memoryCard : null,
    // A phone-driven host session (src/hostchattabs.js): no input.
    readOnly: s.readOnly === true,
    // The tab's status light (src/sessionstatus.js); 'session:status' pushes changes.
    status: statusBoard.current(s.id),
  };
}

// The phone's live God Mode view (src/godmodelivepub.js), set up next to the
// snapshot puts. Null until then; tab changes before it are not published.
let godmodeLive = null;
// The latest live view per project (one God Mode run each): projectId -> view,
// the latest to change last. A discarded run (null view) drops out.
const latestLiveViews = new Map();
const pokeGodmodeLive = () => godmodeLive && godmodeLive.poke();

/** Broadcasts the full tab list + which one is active. */
function broadcastSessions() {
  send('sessions:update', {
    sessions: [...sessions.values()].map(sessionSummary),
    activeSessionId,
  });
  pokeGodmodeLive();
  saveOpenTabs();
}

// Unity / Blender auto-save scripts (Settings -> General -> Editor auto-save).
const editorAutosave = createEditorAutosave({
  projects: () => projects,
  blenderConfigDir: () => (process.env.APPDATA ? path.join(process.env.APPDATA, 'Blender Foundation', 'Blender') : null),
  log: (line) => console.info(line),
});

// The tabs of the last run, offered once after a crash (src/tabResume.js).
const TAB_RESUME_SAVE_MS = 60 * 1000;
const tabResume = createTabResume({
  dir: () => (ensureUserDir() ? userDir() : null),
  // Only a conversation that reached the disk can be resumed.
  hasTranscript: (tab) =>
    fs.existsSync(tab.cwd) &&
    fs.existsSync(path.join(os.homedir(), '.claude', 'projects', encodeProjectDir(tab.cwd), `${tab.transcriptId}.jsonl`)),
  log: (line) => console.info(line),
});
let tabResumeLoaded = false;

/** Remembers the open tabs; a no-op until last run's list has been read. */
function saveOpenTabs() {
  if (tabResumeLoaded) tabResume.save([...sessions.values()]);
}

/** Reopens last run's tabs, each in its folder on its own conversation. */
function resumeLastTabs() {
  let opened = 0;
  for (const tab of tabResume.take()) {
    // A profile that is gone must not silently become another CLI.
    if (!getProfile(profiles, tab.profileId)) continue;
    const session = createSession({ profileId: tab.profileId, projectId: tab.projectId || undefined, cwd: tab.cwd, resumeId: tab.transcriptId, resumeQuiet: true });
    if (session) opened += 1;
  }
  return opened;
}

// Every tab's status light. Pushed on change only - the board debounces.
const STATUS_TICK_MS = 500;
const statusBoard = createStatusBoard({
  onChange: (sessionId, { state, since, resetsAt }) => {
    send('session:status', { sessionId, state, since, ...(resetsAt ? { resetsAt } : {}) });
    pokeGodmodeLive();
  },
});

/** Whether Mati is looking at this tab right now (a turn ending there is not "unseen"). */
function isViewed(sessionId) {
  return sessionId === activeSessionId && Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isFocused());
}

/** Any input into a session: answers its approval prompt, if one is showing. */
function noteInput(session) {
  session.approvalShowing = false;
  statusBoard.input(session.id);
}

// Phone-driven host sessions as read-only tabs (src/hostchattabs.js). Used
// only when this HUD is switched into host mode (src/hostmain.js attaches it).
const phoneTabs = createHostChatTabs({
  open: (name) => {
    const tab = readOnlySession(`s${++sessionSeq}`, name);
    sessions.set(tab.id, tab);
    broadcastSessions();
    return tab.id;
  },
  isOpen: (id) => sessions.has(id),
  write: (id, data) => send('pty:data', { sessionId: id, data }),
  end: (id) => {
    const tab = sessions.get(id);
    if (!tab) return;
    tab.alive = false;
    send('pty:exit', { sessionId: id, code: 0 });
    broadcastSessions();
  },
  lang: () => (readUiPrefs().lang === 'pl' ? 'pl' : 'en'),
  // The tab's approvals or status changed: its HUD control strip asks again (src/hostchatipc.js).
  onControl: (tabId) => send('hostChat:event', { tabId }),
});

// ---- App window ---------------------------------------------------------

/**
 * Fires a UI sound cue by key (e.g. 'sfx.terminalNew'), the main-process
 * equivalent of the renderer's sfx.* helpers. Missing key / disabled entry /
 * missing asset all resolve to null and no-op, matching the 'sound:play' IPC
 * handler's own degrade-gracefully behaviour.
 */
function playCue(key) {
  if (!soundManager) return;
  const resolved = resolveSoundFile(key);
  if (resolved) soundManager.play(resolved.path);
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 900,
    minHeight: 560,
    // Transparency (v0.11). Both lines are unconditional on purpose: acrylic is
    // only ever VISIBLE where the stylesheet paints a surface with alpha, and
    // only a transparent theme does that. Under all 28 opaque themes the app
    // covers the material completely and this costs nothing - which is why the
    // window needs no toggle, no IPC and no recreation when the theme changes.
    // Non-Win11 ignores backgroundMaterial; the transparent backgroundColor is
    // covered by index.html's pre-CSS paint. See docs/done_docs/DONE_TRANSPARENCY_PLAN.md.
    backgroundColor: '#00000000',
    // Which material is Mati's choice of how smeared the backdrop is: acrylic
    // blurs live windows behind, mica only tints the wallpaper, tabbed is a
    // stronger mica. DWM owns all three and its blur radius is not adjustable,
    // so this dropdown IS the clarity knob. setBackgroundMaterial() applies it
    // live, with no window recreation.
    //
    // There is deliberately NO unblurred option. A DWM material keeps the
    // window surface transparent while it paints; with no material there is
    // nothing holding it, and Chromium falls back to its default WHITE - which
    // with --alpha-ground: 0% is the whole app going white mid-session. Adding
    // transparent: true was tried on 2026-09-13 and did NOT hold it either, so
    // the only honest position is that this build has no stable sharp
    // see-through. See docs/done_docs/DONE_TRANSPARENCY_PLAN.md.
    backgroundMaterial: readUiPrefs().windowMaterial,
    title: 'LunaCore',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      // Safe defaults: the renderer has no direct access to Node.js. All
      // communication goes through the contextBridge in preload.js.
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false, // preload needs access to ipcRenderer
    },
  });

  followWindow(mainWindow, feedGate);
  mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));

  // Two keyboard namespaces, deliberately kept apart:
  //
  //   Ctrl/Cmd - "act on this window": Ctrl+T opens a tab, Ctrl+W closes one.
  //   Alt      - "move around LunaCore": Alt+Left/Right walk the tab bar,
  //              Alt+1..9 jump to a project.
  //
  // Navigation lives on Alt precisely so it does NOT shadow the Claude Code
  // prompt line: Ctrl+Left/Right stays with the terminal and keeps working as
  // jump-by-word, which is the whole reason the tab chords are not on Ctrl
  // (Mati, 2026-09-01). Only Ctrl+T/Ctrl+W still shadow readline (transpose /
  // delete-word), exactly as a browser shadows them.
  //
  // Handled in main rather than the renderer so the same preventDefault() that
  // stops the keystroke also swallows the default menu's Ctrl+W "Close window"
  // accelerator - per Electron's docs, preventDefault on before-input-event
  // blocks both the menu shortcut and the page event, which a renderer-side
  // listener cannot do. It is also what stops a bare Alt chord from opening the
  // Windows window menu.
  //
  // isAutoRepeat is ignored so holding a chord does not spawn a burst of tabs.
  // The `input.shift` bail-out is what keeps xterm's Ctrl+Shift+Arrow mark-mode
  // selection (renderer/modules/terminals.js) reachable - it returns before any
  // branch below can claim the chord.
  mainWindow.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown' || input.isAutoRepeat) return;
    // God Mode v2 kill switch (slice 4): every run of every project. Checked
    // before the Shift bail-out below, and only claimed while a run has
    // workers - otherwise Ctrl/Cmd+Shift+K reaches the terminal as before.
    if (input.shift && (input.control || input.meta) && !input.alt && input.code === 'KeyK' && orchestraRuns.anyRunning()) {
      event.preventDefault();
      orchestraRuns.killAll();
      return;
    }
    if (input.shift) return;

    // Exactly one namespace at a time: Ctrl+Alt+X belongs to neither.
    // On macOS use Cmd (without Ctrl) so terminal Ctrl+W/Ctrl+T stay intact;
    // on Windows keep Ctrl (or Meta).
    const isCtrl = (platform.isMac ? input.meta && !input.control : input.control || input.meta) && !input.alt;
    const isAlt = input.alt && !input.control && !input.meta;

    if (isCtrl) {
      if (input.code === 'KeyT') {
        event.preventDefault();
        createSession({});
        playCue('sfx.terminalNew');
      } else if (input.code === 'KeyW') {
        event.preventDefault();
        if (activeSessionId) closeSession(activeSessionId);
        playCue('sfx.terminalClose');
      }
      return;
    }

    if (!isAlt) return;

    if (input.code === 'ArrowLeft' || input.code === 'ArrowRight') {
      event.preventDefault();
      activateTabByStep(input.code === 'ArrowLeft' ? -1 : 1);
      return;
    }

    const digit = parseDigitCode(input.code);
    if (digit === null) return;
    event.preventDefault();
    jumpToProject(digit);
  });

  // A2: headless check of the widget contract, off unless asked for.
  if (process.argv.includes('--luna-probe')) {
    mainWindow.webContents.once('did-finish-load', () => runWidgetProbe(mainWindow));
  }

  // Notifications (opt-in): notify.js asks for a taskbar flash when a session
  // goes busy -> idle while the window is unfocused. Windows clears the flash
  // on its own once the window is activated by the user, but clear it here too
  // so a programmatic show()/focus() - a clicked toast - doesn't leave it lit.
  mainWindow.on('focus', () => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.flashFrame(false);
    if (activeSessionId) statusBoard.viewed(activeSessionId);
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

/**
 * Runs the widget probe and quits: `npx electron . --luna-probe`.
 *
 * Remounts every mounted widget several times and prints the bus subscriber
 * counts before and after. This exists because a widget whose cleanup forgets a
 * disposer looks perfectly normal - it just renders twice per event, for the
 * rest of the session, and nothing on screen says so. Counts that grew are the
 * only visible symptom, and until Phase C starts moving panels around nothing
 * else would ever exercise unmount() at all.
 *
 * `rows` is the positive half: one marker element per converted widget means it
 * mounted exactly once - neither missing nor duplicated. It is counted per
 * widget rather than for `ports` alone, or the probe would keep proving the one
 * case while staying silent about every widget added after it.
 *
 * C1 added the second pass: cycling every layout preset. That is the operation
 * this whole contract was built for - it moves every widget root at once and
 * genuinely unmounts the ones the next preset has no region for - so the counts
 * either come back where they started or a disposer is missing.
 */
async function runWidgetProbe(win) {
  const script = `(async () => {
    // renderer.js has a top-level await now (the layout presets arrive over
    // IPC), so it is still importing when did-finish-load fires. Wait for it
    // instead of declaring the renderer broken.
    const deadline = Date.now() + 10000;
    while (!window.__luna && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    if (!window.__luna) return JSON.stringify({ error: 'no __luna - renderer never finished importing' });
    const mounted = __luna.mounted();
    const before = __luna.stats();
    // Marker count on the untouched first paint, so a later 0 can be blamed on
    // the right pass instead of on "somewhere in the probe".
    const rowsAtStart = {
      autocompact: document.querySelectorAll('#autocompact-toggle').length,
      context: document.querySelectorAll('#ctx-fill').length,
    };
    for (let pass = 0; pass < 3; pass++) for (const id of mounted) __luna.remount(id);
    const afterRemounts = __luna.stats();
    const rowsAfterRemounts = {
      autocompact: document.querySelectorAll('#autocompact-toggle').length,
      context: document.querySelectorAll('#ctx-fill').length,
    };

    // Every preset, twice round, then back to where we started.
    const startedOn = __luna.activeLayout();
    const presets = __luna.layouts();
    for (let pass = 0; pass < 2; pass++) for (const id of presets) __luna.layout(id);
    __luna.layout(startedOn);

    // Every theme, then back to the first. A theme sets only the tokens it
    // cares about, so the set of inline properties on :root has to come back to
    // exactly what it was - anything extra is a token the previous theme wrote
    // and this one never cleared, which silently changes the HUD from here on.
    // initAppearance() is async and is NOT awaited by renderer.js, so __luna
    // can exist while themesById is still empty. Without this wait the whole
    // theme pass runs over an empty list and reports a clean sweep it never
    // took - the one probe result worse than a failure.
    const themeDeadline = Date.now() + 10000;
    while (__luna.themes().length === 0 && Date.now() < themeDeadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    const themes = __luna.themes();
    if (themes.length === 0) return JSON.stringify({ error: 'no themes - initAppearance never resolved' });
    const tokensAtStart = __luna.tokens();
    for (const id of themes) __luna.theme(id);
    __luna.theme(themes[0]);
    const tokensAfterThemes = __luna.tokens();

    return JSON.stringify({
      widgets: __luna.widgets(),
      mounted,
      remountedTo: __luna.mounted(),
      presets,
      startedOn,
      endedOn: __luna.activeLayout(),
      before,
      afterRemounts,
      after: __luna.stats(),
      rowsAtStart,
      rowsAfterRemounts,
      themes,
      // Equal = no theme leaked a token past its own switch. Printed as a
      // difference rather than two long lists, because the lists are ~45 entries
      // and only the delta is ever interesting.
      themeTokensLeaked: tokensAfterThemes.filter((t) => !tokensAtStart.includes(t)),
      themeTokensLost: tokensAtStart.filter((t) => !tokensAfterThemes.includes(t)),
      rows: {
        ports: document.querySelectorAll('#ports-list').length,
        scratchpad: document.querySelectorAll('#pad-text').length,
        usage: document.querySelectorAll('#usage-body').length,
        skilltracker: document.querySelectorAll('#skill-list').length,
        activefiles: document.querySelectorAll('#afile-list').length,
        context: document.querySelectorAll('#ctx-fill').length,
        // spark.js shares the context widget's root - counted separately so a
        // half-mounted block (bar without chart) cannot pass unnoticed.
        spark: document.querySelectorAll('#ctx-spark-line').length,
        autocompact: document.querySelectorAll('#autocompact-toggle').length,
        // The three list builders: their CONTENT is async config, which may not
        // have landed yet, so the marker is the container the module renders
        // into - that is what has to exist exactly once.
        cheatsheets: document.querySelectorAll('#cheatsheets').length,
        prompts: document.querySelectorAll('#prompts').length,
        skills: document.querySelectorAll('#skills-search').length,
        // Everything below was added after the probe was written. The header
        // says why they belong here: a marker list that stops growing keeps
        // proving the same widgets while staying silent about every one added
        // since, which is the failure mode this probe exists to catch.
        media: document.querySelectorAll('#media-title').length,
        sessiontimeline: document.querySelectorAll('#stimeline-track').length,
        devices: document.querySelectorAll('#dev-mic-state').length,
        todo: document.querySelectorAll('#todo-form').length,
        clipboard: document.querySelectorAll('#clip-enabled').length,
        mcp: document.querySelectorAll('#mcp-list').length,
        git: document.querySelectorAll('#git-list').length,
        notify: document.querySelectorAll('#notify-toggle').length,
      },
    });
  })()`;

  // Also written to a FILE, not just stdout. A packaged Windows app is a GUI
  // subsystem binary: it never attaches to the parent console, so console.log
  // vanishes and the probe appears to pass silently - which is the one thing a
  // probe must never do. D2 needs this exact check to work on the built .exe,
  // because that is where packaging faults live and no test can reach them.
  const outFile = path.join(app.getPath('userData'), 'luna-probe.json');
  let payload;
  try {
    payload = await win.webContents.executeJavaScript(script, true);
    console.log('[luna-probe]', payload);
  } catch (err) {
    payload = JSON.stringify({ error: String((err && err.message) || err) });
    console.error('[luna-probe] FAILED', err);
  }
  try {
    fs.writeFileSync(outFile, payload, 'utf8');
    console.log('[luna-probe] wrote', outFile);
  } catch {
    /* stdout already carried it in the unpackaged case */
  }
  app.quit();
}

// ---- Pseudo-terminal (node-pty) ----------------------------------------------

/**
 * Starts a PTY session for the given profile: spawns a shell with env
 * overrides and (if the profile has a command, e.g. "claude") types it in
 * after a short delay.
 * @param {{id:string,label:string,command:string,args:string[],env:Object}} profile
 */
/**
 * The native Claude Code installer drops into ~/.local/bin, and the installer
 * doesn't always add that folder to PATH. If a `claude` binary lives there, we
 * prepend that directory to the spawned session's PATH - so profile
 * auto-start, typing `claude`, and the cheat-sheets all work without a
 * hand-typed full path.
 * @param {Record<string,string>} env
 */
function withClaudeOnPath(env) {
  try {
    const binDir = path.join(os.homedir(), '.local', 'bin');
    const exe = path.join(binDir, IS_WINDOWS ? 'claude.exe' : 'claude');
    if (!fs.existsSync(exe)) return env;
    // On Windows the PATH variable is sometimes named "Path" - find the existing key.
    const key = Object.keys(env).find((k) => k.toLowerCase() === 'path') || 'PATH';
    const sep = IS_WINDOWS ? ';' : ':';
    const parts = (env[key] || '').split(sep);
    if (!parts.some((p) => p.toLowerCase() === binDir.toLowerCase())) {
      env[key] = binDir + sep + (env[key] || '');
    }
  } catch {
    /* don't block session start if anything goes wrong */
  }
  return env;
}

/**
 * D3: is Claude Code installed at all? One source of truth for both the
 * claude:status IPC handler (used by claudecheck.js's first-run banner) and the
 * diagnostics tile's claude row. Searched AFTER withClaudeOnPath(), so a native
 * install in ~/.local/bin that never made it onto PATH still counts as found.
 * @returns {{ found: boolean, path: string|null }}
 */
function claudeStatus() {
  const env = withClaudeOnPath({ ...process.env });
  const key = Object.keys(env).find((k) => k.toLowerCase() === 'path') || 'PATH';
  const found = findExecutable('claude', env[key], IS_WINDOWS, fs.existsSync);
  return { found: Boolean(found), path: found };
}

// The MCP health scan streams every transcript on disk (~1s, same cost note as
// mcp.js). The diagnostics tile only needs the number of idle servers, and it
// changes about once a day - so the result is memoized for the whole session
// and only re-mined when the tile's refresh button asks for it (rescan: true).
let mcpHealthPromise = null;
function mcpHealthCached(rescan) {
  if (rescan || !mcpHealthPromise) mcpHealthPromise = getMcpHealth();
  return mcpHealthPromise;
}

// memory_search / memory_get for one tab (src/memorytools.js). Every tab can
// search every project's memories; the tab's own project only ranks higher
// (and can be searched alone) when memory is switched on for it.
// Unresolved folders are looked at again on every call: a tab opened before
// `git remote add origin` gets its project memory without a restart.
const memoryRepoKeys = createRepoKeys({ cacheUnresolved: false });
let memoryReader = null;
/** The memory project of a tab's folder, or null when memory is not switched on for it. */
function memoryProjectOf(session) {
  const known = getProject(projects, session.projectId);
  const project = projectFromRepoKey(memoryRepoKeys.resolve(known ? known.path : session.cwd).key);
  return project && readMemoryProjects(memoryPaths(userDir()).projects).includes(project) ? project : null;
}

/**
 * Writes a tab's project card (src/memorycard.js) for the `claude` about to
 * start in it. Never fails a launch: no card is a normal outcome.
 * @param {Session} session
 * @param {boolean} tools whether the tab gets memory_search / memory_get
 * @returns {string|null} the card file, or null (memory off for the project, no confirmed memory, or an error)
 */
function prepareCard(session, tools) {
  try {
    const card = ensureUserDir() ? cardFor(userDir(), memoryProjectOf(session), machineName(os.hostname()), { tools }) : null;
    if (card) return writeCard(userDir(), session.id, card.text);
  } catch (err) {
    console.error('[memory] card unavailable:', (err && (err.code || err.message)) || 'error');
  }
  // A card left by an earlier start of this tab must not outlive its project.
  removeCard(userDir(), session.id);
  return null;
}

/**
 * Logs one `claude` tab start, with or without its card (src/memorylog.js
 * `card`): the start of a session for `luna memory stats`. Never fails a launch.
 * @param {Session} session
 * @param {boolean} loaded
 * @param {boolean} tools whether the tab got the memory tools at all
 * @returns {boolean} `loaded`, for the tab summary
 */
function logCardStart(session, loaded, tools) {
  try {
    memoryLogOf().add({ ev: 'card', session: session.id, loaded, tools, project: memoryProjectOf(session) });
  } catch (err) {
    console.error('[memory] card start not logged:', (err && (err.code || err.message)) || 'error');
  }
  return loaded;
}

/**
 * What memory capture may read of one tab: its transcript and its project.
 * Null for a tab with no Claude or agy transcript, for a project with memory
 * switched off, and for a God Mode worker: a run starts many short worker
 * sessions, and what they learn reaches the user's own tab through the run report.
 * An agy tab gives the conversation its watcher follows, never a subagent's.
 * @returns {{file: string, project: string}|null}
 */
function captureSourceOf(session) {
  try {
    if (!session || orchestraRuns.ownsSession(session.id)) return null;
    const file = sessionTranscriptOf(session, (cwd, id) => path.join(os.homedir(), '.claude', 'projects', encodeProjectDir(cwd), `${id}.jsonl`));
    const project = file ? memoryProjectOf(session) : null;
    return project ? { file, project } : null;
  } catch (err) {
    console.error('[memory] capture source unavailable:', (err && (err.code || err.message)) || 'error');
    return null;
  }
}

/** A tab is going away: its session is remembered for the next capture tick. */
function trackForCapture(session) {
  const source = memoryCapture ? captureSourceOf(session) : null;
  if (source) memoryCapture.track(source);
}

// Phase 2b: memory search ranks by meaning with a local LM Studio embedding
// model, or by keywords without one (src/memoryembed.js). A silent LM Studio
// is woken in the background; the search that noticed answers from keywords.
let memoryVectors = null;
function memoryVectorsOf() {
  if (!memoryVectors) {
    memoryVectors = createVectorStore({
      file: vectorsPath(userDir()),
      embedder: createEmbedder({ wake: wakeLmStudio }),
      // The inbox shows which search is in use: repaint it when that changes.
      onChange: () => send('memory:changed', {}),
    });
    // Capture, the inbox and the shield compare memories by meaning with this store (src/memoryshield.js).
    setSharedVectorStore(memoryVectors);
  }
  return memoryVectors;
}

/** How memory_search answers on this PC right now, for the inbox's status line; looks at the model again in the background. */
function memorySearchStatus() {
  const vectors = memoryVectorsOf();
  vectors.prepare(scanMemory(memoryPaths(userDir()).dir).records);
  return vectors.mode();
}

/** The local folder a memory project is mapped to on this PC (for the repo-doc chunks of memory_search), or null. */
function memoryProjectRoot(project) {
  const mapped = projects.find((p) => p && p.path && projectFromRepoKey(memoryRepoKeys.resolve(p.path).key) === project);
  return mapped ? mapped.path : null;
}

function memoryFor(session) {
  try {
    if (!memoryReader) {
      memoryReader = createMemoryReader(memoryPaths(userDir()).dir, { vectors: memoryVectorsOf(), projectRoot: memoryProjectRoot });
    }
  } catch (err) {
    // The to-do tools of the same server must keep working without memory.
    console.error('[memory] tools unavailable:', (err && (err.code || err.message)) || 'error');
    return undefined;
  }
  return {
    search: memoryReader.search,
    get: memoryReader.get,
    get project() {
      return memoryProjectOf(session);
    },
    // memory_verify: a session may refresh a verification date or flag a
    // memory for review, nothing more (src/memoryreview.js toolVerdict).
    verify: (report) => {
      const res = memoryToolVerdict(memoryPaths(userDir()).dir, { ...report, today: new Date().toISOString().slice(0, 10), log: memorySessionLog(session.id) });
      if (res.ok && res.changed && memorySync) memorySync.soon();
      if (res.ok && (res.changed || res.status === 'flagged')) send('memory:changed', {});
      if (res.ok) memoryReferences.note([report.key]);
      return res;
    },
    // memory_propose: an `observed` inbox entry of this tab's project, never
    // confirmed, never global; at most 5 per tab (src/memorypropose.js).
    // Not for God Mode workers, as capture is not (captureSourceOf): a run
    // starts many worker sessions, each with an allowance of its own.
    // sessionId comes last so the tool's input can never choose whose allowance it uses.
    propose: orchestraRuns.ownsSession(session.id) ? undefined : (proposal) => {
      const res = memoryProposerOf().propose({
        ...proposal,
        session: (session.watcher && session.watcher.sessionUuid) || session.transcriptId || session.id,
        sessionId: session.id,
      });
      if (res.ok && res.created) {
        if (memorySync) memorySync.soon();
        send('memory:changed', {});
      }
      return res;
    },
    // Tagged with the tab id: `luna memory stats` counts each session's calls.
    // A search hit or a read is a reference: it holds off usefulness decay.
    log: (event) => {
      memoryReferences.fromEvent(event);
      return memorySessionLog(session.id).add(event);
    },
  };
}

/** The memory log, tagging what it adds with one tab's id (src/memorylog.js forSession). */
const memorySessionLog = (sessionId) => forMemorySession(memoryLogOf(), sessionId);

let memoryProposer = null;
/** One proposer for the app: it holds every tab's memory_propose count. */
function memoryProposerOf() {
  if (!memoryProposer) memoryProposer = createMemoryProposer({ dir: memoryPaths(userDir()).dir, machine: machineName(os.hostname()) });
  return memoryProposer;
}

/** Moves `last_used` of referenced memories (src/memorydecay.js); a write syncs soon. */
const memoryReferences = createMemoryReferences({
  dir: () => memoryPaths(userDir()).dir,
  onWritten: () => {
    if (memorySync) memorySync.soon();
  },
});
/** A God Mode worker brief's "## Project memory" section (src/memoryinject.js). */
const memoryInjector = createMemoryInjector({
  configDir: () => userDir(),
  projectOf: (folder) => projectFromRepoKey(memoryRepoKeys.resolve(folder).key),
  onInjected: (keys) => memoryReferences.note(keys),
  // Ranks by meaning too when the local embedding model answers in time; keywords otherwise.
  vectors: () => memoryVectorsOf(),
});

let memoryLog = null;
/** This PC's memory log (src/memorylog.js): capture, decisions, searches and reports. */
function memoryLogOf() {
  if (!memoryLog) memoryLog = createMemoryLog(memoryLogPath(userDir()));
  return memoryLog;
}

// The phone's signed memory.* commands (src/hostmemory.js): the inbox's
// Approve / Reject, live only when this HUD is switched into host mode. A
// decision syncs and repaints exactly like one made in the inbox panel.
const phoneMemory = createHostMemory({
  dir: () => memoryPaths(userDir()).dir,
  log: { add: (event) => memoryLogOf().add(event) },
  onChanged: () => {
    if (memorySync) memorySync.soon();
    send('memory:changed', {});
  },
});

/** Turns off the auto-accept switches whose rate fell, and lists the recent ones for the hub. */
function memoryAutoOffNotices() {
  const file = memoryPaths(userDir()).autoAccept;
  const log = memoryLogOf();
  const now = Date.now();
  const events = log.read();
  const turnedOff = enforceMemoryAutoOff({ file, events, now, log }).length > 0;
  if (turnedOff && configSync) configSync.soon();
  // The log is read again only when this call added an `auto-off` line to it.
  return recentMemoryAutoOffs(turnedOff ? log.read() : events, now);
}

/**
 * Where each memory project lies on this PC: {<project>: its repository folder}.
 * The review list checks there whether a file a memory names still exists.
 * Only folders LunaCore already knows (its projects and open tabs) are named.
 */
function memoryRoots() {
  const roots = {};
  const folders = [...projects.map((p) => p && p.path), ...[...sessions.values()].map((s) => s && s.cwd)];
  for (const folder of folders) {
    if (typeof folder !== 'string' || !folder) continue;
    const project = projectFromRepoKey(memoryRepoKeys.resolve(folder).key);
    if (!project || roots[project]) continue;
    const repo = findRepo(folder);
    if (repo) roots[project] = repo.root;
  }
  return roots;
}

// One intake server for the whole app, started lazily by the first tab that
// needs it. storeFor() resolves the CURRENT project of the calling tab on
// every request, so a tab switched to another project writes there.
const followupLedger = runStoredLedger(() => orchestraRuns, (line) => console.error(line));
const intakeServer = new IntakeServer({
  version: app.getVersion(),
  // God Mode sessions' scoped to-do tools; what they file is stored with their run.
  channel: createFollowupChannel({ ledger: followupLedger }),
  storeFor: (sessionId) => {
    const session = sessions.get(sessionId);
    if (!session) return null;
    return {
      // strict: an unreadable file fails the tool call instead of listing nothing.
      read: () => readTodos(session.projectId, { strict: true }),
      write: (list) => {
        const ok = writeTodos(session.projectId, list);
        // The widget repaints from disk (merging any unsaved local edit).
        if (ok) send('todo:changed', { projectId: session.projectId });
        if (ok && todoSync) todoSync.soon();
        return ok;
      },
      // God Mode workers must never tick cards; only the user's own tabs may.
      canMarkDone: !orchestraRuns.ownsSession(sessionId),
      memory: memoryFor(session),
      // POST /recall (auto-recall): only while switched on and memory is on for the tab's project.
      recall: recallFor(session),
      assets: lunasworkAssetsFor(sessionId, session),
    };
  },
});
// agy tabs reach the same server through an entry in agy's own MCP config (src/agyintake.js).
const agyIntake = createAgyIntake({ log: (line) => console.error(line) });

// Luna's Work asset tools (src/lunasworkAssetTools.js): luna_asset_blender /
// _comfy / _higgsfield / _search / _import. Built per request from the per-PC
// assetTools settings; the library keys come from safeStorage (lunasworkAssetKeys).
const lunasworkAssetKeys = createLunasworkAssetKeys({ dir: () => userDir() });
const lunasworkAssetTools = createLunasworkAssetTools({
  assetTools: () => lunasworkAssetToolsFor(readLunasworkSettings()),
  keys: lunasworkAssetKeys,
  env: () => orchestraToolEnv(),
  log: (line) => console.info(line),
});

/**
 * The asset tools of one tab: only a God Mode worker of the project a Luna's
 * Work build runs on right now, working in a Unity project folder. Its files
 * go into that worker's own folder (its worktree); paid generation is booked
 * against the run's spend cap and every asset lands in the run report.
 */
function lunasworkAssetsFor(sessionId, session) {
  if (!orchestraRuns.ownsSession(sessionId)) return null;
  const build = lunasworkBuilder.activeBuild();
  if (!build || build.projectId !== session.projectId || !lunaswork.isActiveOn(session.projectId)) return null;
  const cwd = typeof session.cwd === 'string' && path.isAbsolute(session.cwd) ? session.cwd : null;
  if (!cwd || !isUnityProject(cwd)) return null;
  return lunasworkAssetTools({
    repoPath: cwd,
    // The project's own checkout: its design/ASSETS.md (not the worker's editable copy) names the assets the cost guard keys on.
    castRepoPath: build.repoPath,
    // The run this tab works for: verdicts of any other run never count.
    runId: lunaswork.runId(),
    recordSpend: (payload) => lunaswork.recordSpend(payload),
    recordAsset: (entry) => lunaswork.recordAsset(entry),
    judgeVerdicts: () => lunaswork.judgeVerdicts(),
    recordJudgeVerdict: (verdict) => lunaswork.recordJudgeVerdict(verdict),
    higgsfieldResults: () => lunaswork.higgsfieldResults(),
    cappedTools: () => lunaswork.cappedTools(),
  });
}

// God Mode v2 run controller. Briefs live in <worker cwd>/.luna-brief/, git-
// excluded (src/workerBrief.js): inside the folder the tab already trusts, so
// no --add-dir and no Claude Code "new directory" trust prompt.
// How often the supervisor checks workers against their working-time cap.
const ORCHESTRA_TICK_MS = 60 * 1000;
const RUN_REPORT_DIR = 'runs';
/** Same env the planner runs with: claude and gh on PATH, cloud default. */
const orchestraToolEnv = () => withClaudeOnPath(buildSessionEnv(process.env, {}));

/** Epoch ms the 5 h usage window resets, or null when unknown. */
function usageResetAt() {
  const limits = latestUsage && Array.isArray(latestUsage.limits) ? latestUsage.limits : [];
  const five = limits.find((l) => l.window === '5h');
  const at = five && typeof five.resetsAt === 'string' ? Date.parse(five.resetsAt) : NaN;
  return Number.isFinite(at) ? at : null;
}

const gcal = createGcal();
const reportMail = createReportMail({
  runsDir: () => path.join(userDir(), RUN_REPORT_DIR),
  listProjects: () => projects.map((p) => ({ id: p.id, name: p.label, todos: readTodos(p.id) })),
  getUsage: () => latestUsage,
  getEnv: () => withClaudeOnPath(buildSessionEnv(process.env, {})),
  onResume: (fn) => powerMonitor.on('resume', fn),
  // A pending / resent God Mode run email went out (or not): the board follows.
  onRunMailResult: (planId, res) => {
    const hit = orchestraRuns.byPlanId(planId);
    if (hit) hit.controller.emailResult(planId, res);
  },
});

/** Env of the first profile with a free-model chain (Luna's Work freeFallback), or null. */
function lunasworkFreeEnv() {
  const id = pickFreeProfileId(profiles, loadProviders().providers, loadChains());
  const profile = id ? getProfile(profiles, id) : null;
  return profile ? withClaudeOnPath(buildSessionEnv(process.env, profile.env || {})) : null;
}

/** Env of the first Antigravity (agy) profile (src/agyprofile.js), or null. */
function lunasworkAgyEnv() {
  const id = agyProfileId(profiles);
  return id ? agyEnv(getProfile(profiles, id)) : null;
}

// The live `agy models` list (src/agymodels.js): God Mode's 'agy:<id>' worker
// choices, and the check every such id passes before it reaches an agy argv.
const agyModels = createAgyModels({ envOf: () => lunasworkAgyEnv(), log: (line) => console.info(line) });
setSharedAgyModels(agyModels);
// Luna's Work roles on agy get their --mcp-config servers through agy's own MCP config, per call.
setSharedAgyCallServers(createAgyCallServers({ log: (line) => console.info(line) }));
/** After start-up settles: read the list once so a resumed run's agy variant is checked against it. */
const AGY_MODELS_WARMUP_MS = 30 * 1000;
/** The pickers' `agy:models` reads spawn agy at most this often. */
const AGY_MODELS_MIN_INTERVAL_MS = 10 * 1000;

// Free God Mode v2 "Approve plan" (src/orchestraPlanApprove.js): the plan's
// tasks land in the run project's to-do list; the board and the phone follow.
const planApprover = createPlanApprover({
  readTodos,
  writeTodos,
  onTodosChanged: (projectId) => {
    send('todo:changed', { projectId });
    if (todoSync) todoSync.soon();
  },
});

// Luna's Work's view of God Mode: one run per project (orchestraWiring.js).
const lunasworkGodMode = godModeFacade(() => orchestraRuns);

// Luna's Work builds through God Mode (src/lunasworkBuild.js). Its overlays
// only apply to the run of the project a build runs on; every other run,
// and every run while no build runs, is plain God Mode.
const lunasworkBuilder = createGodModeBuilder({
  orchestra: lunasworkGodMode,
  profileId: () => activeProfileId,
  // A Claude build's workers: a real Claude profile, never the active tab's agy one.
  claudeProfileId: () => claudeProfileIdOf(profiles, activeProfileId),
  env: () => orchestraToolEnv(),
  freeEnv: () => lunasworkFreeEnv(),
  // An agy build (Builder set to agy, or the agy fallback) plans in this env (src/agyprofile.js).
  agyEnv: () => lunasworkAgyEnv(),
  // Per-project tool kit of the build's workers (src/lunasworkToolkit.js).
  toolsFor: createLunasworkToolsFor({ readSettings: () => readLunasworkSettings(), dir: userDir, log: (line) => console.info(line) }),
  log: (line) => console.info(line),
});

// C9: during a Luna's Work build, God Mode's pre-merge self-check also scans
// the merged diff for secrets; a hit is red and its branch is never pushed.
const lunasworkSecrets = createSecretStore({ log: (line) => console.info(line) });
const lunasworkSecretGate = createSecretGate({
  active: () => lunasworkBuilder.isBuilding(),
  knownSecrets: () => lunasworkSecrets.secretValues(),
  log: (line) => console.info(line),
});

// God Mode on battery: one guard for every run (src/orchestraPower.js).
// powerMonitor is only read once the app is ready (start() below).
const orchestraBattery = makeBatteryGuard({
  anyRunActive: () => orchestraRuns.anyLive(),
  lang: () => readUiPrefs().lang,
  toast: (title, body) => {
    if (Notification.isSupported()) new Notification({ title, body }).show();
  },
  isOnBattery: () => powerMonitor.isOnBatteryPower(),
  onBatteryEvent: (fn) => powerMonitor.on('on-battery', fn),
  onAcEvent: (fn) => powerMonitor.on('on-ac', fn),
  log: (line) => console.info('[orchestra]', line),
});

/** One line at the end of a run's report (<userDir>/runs/<id>.md). */
function appendRunReport(planId, line) {
  if (!RUN_ID_RE.test(planId) || !ensureUserDir()) return;
  try {
    fs.appendFileSync(path.join(userDir(), RUN_REPORT_DIR, `${planId}.md`), `${line}\n`, { encoding: 'utf8', mode: 0o600 });
  } catch (err) {
    console.error('[orchestra] could not append to the run report:', err && err.message);
  }
}

/** releaseCut.cutRelease with the tool env (gh, npm on PATH). */
const runReleaseCut = (opts) => cutRelease(opts, { env: orchestraToolEnv(), log: (line) => console.info('[orchestra]', line) });

// The phone's decision list is Luna's Work's pending decisions plus God
// Mode's own questions (src/orchestraAsk.js); either side republishes both.
let lunasworkDecisionList = [];
const publishDecisions = () => snapshotPuts.godmode.decisions([...lunasworkDecisionList, ...orchestraAsk.pending()]);

// God Mode questions for Mati: a native dialog (the renderer cannot answer
// it) and the phone; the first answer wins, the default at the deadline.
const orchestraAsk = createOrchestraAsk({
  confirm: async ({ question, detail }, signal) => {
    if (!mainWindow || mainWindow.isDestroyed()) return null;
    const { response } = await dialog.showMessageBox(mainWindow, {
      type: 'warning',
      buttons: ['Apply', 'Skip'],
      defaultId: 1,
      cancelId: 1,
      title: 'God Mode - apply Supabase actions',
      message: question,
      detail: `${detail || ''}\n\nThis changes the live project. Skip, or no answer here or on the phone by the deadline, applies nothing.`,
      signal,
    });
    return response === 0;
  },
  onChange: () => {
    Promise.resolve(publishDecisions()).catch((err) => console.error('[orchestra] decisions snapshot failed:', err && err.message));
  },
  log: (line) => console.info(line),
});

/** Settings -> "Apply Supabase actions: automatic": a native yes first (ui:set). */
async function confirmSupabaseAutomatic() {
  if (!mainWindow || mainWindow.isDestroyed()) return false;
  const { response } = await dialog.showMessageBox(mainWindow, {
    type: 'warning',
    buttons: ['Automatic', 'Cancel'],
    defaultId: 1,
    cancelId: 1,
    title: 'God Mode - apply Supabase actions automatically',
    message: 'Apply the run\'s Supabase migrations and edge functions to the live project after each merge, without asking?',
    detail: 'Only through the supabase CLI. Risky SQL (DROP, DELETE, UPDATE, grants, ...) and anything through MCP still ask first.',
  });
  return response === 0;
}

// After a merge landed: ff the local base checkout, clean up merged branches,
// apply the run's Supabase actions (Settings: off / ask / automatic), cut a
// release when ticked (src/orchestraPostMerge.js). The start-up sweep only
// touches registered projects.
const orchestraPostMerge = createPostMergeServices({
  appPath: () => app.getAppPath(),
  isKnownRepo: (repoPath) => projects.some((p) => p.path && path.resolve(p.path) === path.resolve(repoPath)),
  release: runReleaseCut,
  // The mode is read (and validated by readUiPrefs) when the step runs, not when the run started.
  applyActions: (ctx) =>
    applyManualActions(ctx, {
      mode: () => readUiPrefs().orchestraSupabaseApply,
      env: orchestraToolEnv,
      ask: (spec) => orchestraAsk.ask(spec),
      log: (line) => console.info('[orchestra]', line),
    }),
  log: (line) => console.info('[orchestra]', line),
});

// God Mode v2: one controller per project (src/orchestraRegistry.js). Their
// deps are built in src/orchestraWiring.js; main only hands its handles over.
const orchestraCtx = {
  battery: orchestraBattery,
  registry: () => orchestraRuns,
  builder: lunasworkBuilder,
  secretGate: lunasworkSecretGate,
  overnight,
  sessions,
  send,
  readUiPrefs,
  writeUiPrefs,
  readTodos,
  writeTodos,
  createSession,
  closeSession: (id) => closeSession(id),
  // Scoped intake tokens of God Mode sessions, revoked when they settle.
  intake: intakeServer,
  usageResetAt,
  toolEnv: orchestraToolEnv,
  userDir,
  ensureUserDir,
  runsDir: () => path.join(userDir(), RUN_REPORT_DIR),
  // A worker brief's memory section and its keys; the query is embedded while the worktree is made.
  projectMemory: (repoPath, pkg) => memoryInjector.select(repoPath, pkg),
  warmProjectMemory: (repoPath, pkg) => memoryInjector.warm(repoPath, pkg),
  logBriefOutcome: (event) => memoryLogOf().add(event),
  worktrees: { addWorktree, dirtyCount, removeWorktree, deleteBranch, listOwnBranches, worktreeBranches },
  putSnapshot: (run) => snapshotPuts.godmode.add(run),
  // A transient failure leaves the run email pending (src/godmodePending.js).
  onReport: (planId, text, summary) => reportMail.runMail.report(planId, text, summary),
  // A finished run's lessons (memoryruncapture.js).
  onRunReport: (run) => {
    if (memoryRunCapture) Promise.resolve(memoryRunCapture.capture(run)).catch((err) => console.error('[memory] run capture failed:', err && err.message));
  },
  onHandbackScan: (run) => (handbackScanner ? handbackScanner.scan(run) : null),
  // The phone's live run views (godmodelivepub.js), one per project.
  onLive: (view, projectId) => {
    const key = typeof projectId === 'string' ? projectId : null;
    latestLiveViews.delete(key);
    if (view) latestLiveViews.set(key, view);
    pokeGodmodeLive();
  },
  messageBox: (opts) => (mainWindow && !mainWindow.isDestroyed() ? dialog.showMessageBox(mainWindow, opts) : null),
  toast: (title, body) => {
    if (Notification.isSupported()) new Notification({ title, body }).show();
  },
  projects: () => projects,
  resolveStoredPath,
  flushTodos: () => {
    if (todoSync) todoSync.flush();
  },
  usageLimits: () => (latestUsage && Array.isArray(latestUsage.limits) ? latestUsage.limits : []),
  // The meter's whole latest reading: a "Workers" pool's usage line (src/orchestraPoolUsage.js).
  usageReading: () => latestUsage,
  accountFailover: (resetsAt) => claudeAccounts.failoverActive(resetsAt),
  // preferredId: the free profile a "Workers" pool ticked (src/workerPool.js); kept only when it has a chain.
  freeProfileId: (preferredId = null) => pickFreeProfileId(profiles, loadProviders().providers, loadChains(), preferredId),
  // Worker tabs on the Antigravity CLI: its profile and env (src/agyprofile.js).
  agyProfileId: () => agyProfileId(profiles),
  agyEnv: () => lunasworkAgyEnv(),
  agyModels,
  // Hybrid runs (F6c): free packages run on 'FreeLLMAPI - coding', never auto:easy.
  // preferredId: a pool's free profile; it wins only when it is a coding profile.
  codingProfileId: (preferredId = null) => pickCodingProfileId(profiles, loadProviders().providers, loadChains(), preferredId || undefined),
  planRunProfile: () => planProfileFrom(profiles),
  // Free God Mode v2 build runs: the free planner and its auto-split (Q8).
  freePlannerEnv: () => lunasworkFreeEnv(),
  playCue,
  log: (line) => console.info('[orchestra]', line),
  logError: (line) => console.error(line),
};

/**
 * The wiring's merge confirmation, unless "Create a new release after finish"
 * was ticked: then the dialog says so, and a Luna's Work build is asked too.
 */
function confirmMergeFor(deps) {
  return async (base, extra = {}) => {
    if (!extra || extra.release !== true) return deps.confirmMerge(base);
    if (!mainWindow || mainWindow.isDestroyed()) return false;
    const { response } = await dialog.showMessageBox(mainWindow, {
      type: 'warning',
      buttons: ['Merge, push and release', 'Cancel'],
      defaultId: 1,
      cancelId: 1,
      title: 'God Mode - merge into base branch',
      message: `Merge every pushed package into "${base || '?'}" and push it? Then cut a new release.`,
      detail:
        'Packages are merged in dependency order in a separate worktree and verified after each merge. Nothing is pushed if a verify fails or a conflict cannot be resolved. There is no PR review.' +
        '\n\nAfter the merge lands and the self-check is green: npm version bump, README release block, commit + tag, push of the base branch and the tag, npm run dist and a GitHub release with the installers.',
    });
    return response === 0;
  };
}

const orchestraRuns = createOrchestraRegistry({
  makeController: (projectId, shared) => {
    const deps = makeOrchestraDeps(projectId, orchestraCtx, shared);
    // Post-merge services (src/orchestraPostMerge.js) are shared by every project's run.
    return createOrchestra({ ...deps, postMerge: orchestraPostMerge.impls, confirmMerge: confirmMergeFor(deps) });
  },
  // A3: one sleep / shutdown flow over every run, and the account-aware pause.
  power: sharedPowerDeps(orchestraCtx),
  accounts: () => claudeAccounts.list().accounts,
  onClaudeAccount: (sessionId) => {
    const s = sessions.get(sessionId);
    return Boolean(s) && !s.ownBackend;
  },
  log: (line) => console.error(line),
});

// Free God Mode v2 F3: the model that really answered a free worker goes to
// the free runs' logs (substitutions included).
onFreeRoute((info) => orchestraRuns.onFreeRoute(info));

// Luna's Work project queue (B16): one store for the controller and the IPC.
const lunasworkQueue = fileQueueStore();
// Set once the phone sync is wired: publishes the queue after a panel edit.
let lunasworkPublish = null;

// LW 3.28b: the client feedback widget on staging builds (src/lunasworkWidget.js),
// over the logged-in cloud session; `cloud` starts later, so it is read lazily.
const lunasworkWidget = createWidget({
  registry: () => (cloud && cloud.client && cloud.status().loggedIn ? supabaseRegistry(cloud.client) : null),
  endpoint: () => (cloud ? endpointFor(cloud.url) : null),
  runsRoot: () => path.join(userDir(), RUN_REPORT_DIR),
  log: (line) => console.info(line),
});

// B17 opt-in: replies to Luna's Work emails become feedback (src/lunasworkMailReplies.js).
const lunasworkMailReplies = createMailReplies({
  reader: reportMail.reader,
  sender: reportMail.sender,
  prefs: reportMail.prefs,
  runsRoot: () => path.join(userDir(), RUN_REPORT_DIR),
  log: (line) => console.info(line),
});

/** A tab is open in `root` or below it: Luna's Work never removes that worktree. */
const worktreeHasOpenTab = (root) => {
  const base = path.resolve(root).toLowerCase();
  return [...sessions.values()].some((s) => s && typeof s.cwd === 'string' && path.resolve(s.cwd).toLowerCase().startsWith(base));
};

// Luna's Work run controller (src/lunaswork.js): all of its deps are built in
// src/lunasworkWiring.js; main only hands over what it owns.
const lunaswork = createLunasWorkRuntime({
  // The run-end cleanup keeps a worktree with an open tab (src/lunasworkRunCleanup.js).
  worktreeInUse: worktreeHasOpenTab,
  queue: lunasworkQueue,
  widget: lunasworkWidget,
  mailReplies: lunasworkMailReplies,
  projects: () => projects,
  resolveDir: (p) => resolveProjectDir(p),
  readTodos,
  writeTodos,
  onTodosChanged: (projectId) => send('todo:changed', { projectId }),
  orchestra: lunasworkGodMode,
  builder: lunasworkBuilder,
  lang: () => readUiPrefs().lang,
  secretStore: lunasworkSecrets,
  // Which asset-library keys are stored (booleans only) for the Director's asset casting.
  assetKeyStatus: () => lunasworkAssetKeys.status(),
  godModeCheckCommand: () => readUiPrefs().orchestraCheckCommand,
  env: () => orchestraToolEnv(),
  freeEnv: () => lunasworkFreeEnv(),
  // Headless jobs on the Antigravity CLI (src/agyprofile.js).
  agyEnv: () => lunasworkAgyEnv(),
  usageLimits: () => (latestUsage && Array.isArray(latestUsage.limits) ? latestUsage.limits : []),
  accountFailover: (resetsAt) => claudeAccounts.failoverActive(resetsAt),
  // A headless step never starts on an account held by its reserve (src/lunasworkReserveGate.js).
  reserveUntil: (accountId) => accountReserveUntil(accountId, claudeAccounts.usageTargets(), accountUsage.readings(), Date.now()),
  // Every iteration merges into the base branch: Mati confirms it natively,
  // with the commands the run will use (pinned in the run from here on).
  confirmStart: async ({ repoPath, profile, checkCommand, scaffold }) => {
    if (!mainWindow || mainWindow.isDestroyed()) return false;
    const { response } = await dialog.showMessageBox(mainWindow, {
      type: 'warning',
      buttons: ["Start Luna's Work", 'Cancel'],
      defaultId: 1,
      cancelId: 1,
      title: "Luna's Work - merge every iteration",
      message: `Start Luna's Work in "${repoPath}"?`,
      detail: [
        'Every iteration is built by God Mode and merged into the base branch and pushed, after the self-check. A red result is never pushed to the base branch. The run goes on until SHIP, a plateau, two red iterations in a row, or Stop.',
        '',
        // Per adapter: web = start command + URL, electron = start command, unity = MCP URL + scene.
        ...lunasworkProfileSummary(profile).map((r) => `${r.label}: ${r.value}`),
        `Self-check command: ${checkCommand || 'npm test'}`,
        // LW 3.28a: the staging URL and every staging command, when the profile has them.
        ...stagingLines(profile),
        // Iteration 0 on an empty repo; a suggested profile is saved on Start.
        ...(scaffold
          ? ['', `Empty repo: iteration 0 scaffolds ${scaffold.label} first.${scaffold.profileSuggested ? ' The commands above are its defaults and become the project profile.' : ''}`]
          : []),
      ].join('\n'),
    });
    return response === 0;
  },
  powerSaveBlocker,
  // A kit tool that is down paused the run (src/lunasworkToolGuard.js).
  notify: (title, body) => {
    if (Notification.isSupported()) new Notification({ title, body }).show();
  },
  // Run report (<userDir>/runs/lunaswork-<id>.md + .html) and the run-end email.
  runsDir: () => path.join(userDir(), RUN_REPORT_DIR),
  mail: { sender: reportMail.sender, prefs: reportMail.prefs },
  log: (line) => console.info(line),
});
// A decision waiting for Mati raises a desktop notification (PC first: the phone gets a push).
// Shown notifications are kept referenced until clicked or closed: on Windows a
// collected Notification loses its click handler.
const shownDecisionNotes = new Set();
const lunasworkDecisionNotifier = createDecisionNotifier({
  notify: ({ title, body }) => {
    if (!Notification.isSupported()) return;
    const n = new Notification({ title, body });
    shownDecisionNotes.add(n);
    const forget = () => shownDecisionNotes.delete(n);
    n.on('click', () => {
      forget();
      if (mainWindow && !mainWindow.isDestroyed()) {
        if (mainWindow.isMinimized()) mainWindow.restore();
        mainWindow.show();
        mainWindow.focus();
      }
    });
    n.on('close', forget);
    n.show();
  },
  log: (line) => console.warn(line),
});
lunaswork.subscribe((event) => lunasworkDecisionNotifier.onEvent(event));
// A Claude account with room again (a usage reading, a raised reserve cap)
// ends God Mode's Claude pause and Luna's Work's limit wait early.
const accountWake = createAccountWake({
  freeAccount: () => claudeAccounts.freeAccount(),
  // The account's cooldown as the picker sees it (stored, God Mode's memory, reserve).
  cooldownUntil: (id) => (claudeAccounts.list().accounts.find((a) => a.id === id) || {}).limitedUntil || null,
  accountTargets: () => claudeAccounts.usageTargets(),
  readings: () => accountUsage.readings(),
  clearLimit: (id) => claudeAccounts.clearLimit(id),
  wakeGodMode: () => orchestraRuns.accountFree(),
  wakeLunasWork: () => lunaswork.accountFree(),
  log: (line) => console.warn(line),
});
// "Run Playtester pass" (src/lunasworkPlaytestOnce.js): one explore pass outside a run.
const lunasworkPlaytestPass = createPlaytestOnce({
  projects: () => projects,
  controller: lunaswork,
  confirm: createPlaytestPassConfirm({ dialog, getWindow: () => mainWindow }),
  playtest: (opts) => lunaswork.playtestOnce(opts),
  limitResumeAt: (res) => lunaswork.limitResumeAt(res),
  accountFailover: (resetsAt) => claudeAccounts.failoverActive(resetsAt),
  log: (line) => console.info(line),
});
// Luna's Work machine guard (src/lunasworkMachine.js): watchdog task, Windows
// Update pause, disk cleanup and the low-disk stop for the length of a run.
// LW 2.27 "Ask Luna": read-only answers about the run, from the HUD and the phone.
const lunasworkAsk = createAskRuntime({
  env: () => orchestraToolEnv(),
  runsDir: () => path.join(userDir(), RUN_REPORT_DIR),
  // Called only after a question, long after snapshotPuts exists.
  putAsks: (section) => snapshotPuts.godmode.asks(section),
  log: (line) => console.error(line),
});
const lunasworkMachine = createMachineRuntime({
  controller: lunaswork,
  // What the watchdog task starts: this LunaCore (dev: electron + the app folder).
  launch: { command: process.execPath, args: app.isPackaged ? [] : [app.getAppPath()] },
  runsRoot: () => path.join(userDir(), RUN_REPORT_DIR),
  // Any open God Mode run: a worktree cleanup only ever waits longer for it.
  godModeBusy: () => orchestraRuns.anyOpen(),
  // A worktree with an open tab is never removed.
  worktreeInUse: worktreeHasOpenTab,
  mail: { sender: reportMail.sender },
  log: (line) => console.info(line),
});

/** A God Mode tab's repo folder: its project's, else the tab's own cwd. */
const orchestraRepoFor = (session) => {
  const project = getProject(projects, session.projectId);
  return resolveProjectDir(project ? project.path : session.cwd);
};

// The phone's signed godmode.* commands (src/hostgodmode.js): live only when
// this HUD is switched into host mode (src/hostswitch.js attaches it).
const phoneGodmode = createHostGodmode({
  registry: orchestraRuns,
  projects: () => projects,
  repoFor: orchestraRepoFor,
  godModeBlock: (projectId) => lunaswork.godModeBlock(projectId),
  toolEnv: orchestraToolEnv,
  send,
  maxTodoItems: MAX_TODO_ITEMS,
  openTab: (projectId) => createSession({ projectId }),
  readTodos,
  // A phone launch without a pool or a model runs the saved "Workers" pool;
  // a sent pool's agy families / variants are checked against the live list.
  savedPool: () => readUiPrefs().orchestraModelPool,
  agyModels,
  onChange: pokeGodmodeLive,
});

/**
 * Gives a tab its own intake token and --mcp-config file.
 * @param {Session} session
 * @returns {Promise<string|null>} the config path, or null (off / unavailable)
 */
async function prepareIntake(session) {
  if (readUiPrefs().todoToolsEnabled === false) return null;
  const started = await intakeServer.start();
  if (!started.ok || !ensureUserDir()) return null;
  // Closed while the server started: no token (it would outlive the tab's revoke).
  if (sessions.get(session.id) !== session) return null;
  // A God Mode session gets a scoped token instead of the full one (src/orchestraFollowupsLaunch.js).
  // Any marker, valid or not: an invalid one gets no lunacore server at all (fail closed).
  const task = session.launchTask || null;
  if (task && task.godMode !== undefined) {
    const log = (line) => console.error(line);
    return writeGodModeConfig({ dir: userDir(), sessionId: session.id, url: intakeServer.url(), server: intakeServer, task, log });
  }
  const token = intakeServer.issueToken(session.id);
  // Auto-recall's UserPromptSubmit hook posts with the same token (src/memoryrecallhook.js).
  session.recallHook = prepareRecallHook({ dir: userDir(), sessionId: session.id, url: intakeServer.recallUrl(), token, on: Boolean(recallProjectOf(session)) });
  return writeSessionConfig(userDir(), session.id, intakeServer.url(), token);
}

/** The memory project a tab's prompts are recalled for, or null (src/memoryrecallhook.js recallProject). */
function recallProjectOf(session) {
  try {
    const paths = memoryPaths(userDir());
    return recallProject({ recallFile: paths.recall, projectsFile: paths.projects, project: memoryProjectOf(session) });
  } catch (err) {
    console.error('[memory] auto-recall unavailable:', (err && (err.code || err.message)) || 'error');
    return null;
  }
}

/** Auto-recall into a tab's prompts (src/memoryrecall.js); hits hold off usefulness decay. */
const memoryRecaller = createMemoryRecaller({
  dir: () => memoryPaths(userDir()).dir,
  vectors: () => memoryVectorsOf(),
  log: { add: (event) => memoryLogOf().add(event) },
  onHits: (keys) => memoryReferences.note(keys),
});

/**
 * The intake store's `recall` for one tab; God Mode workers get none. Whether
 * recall is on is read per /recall, not per MCP request: a tab with it off gets {}.
 */
function recallFor(session) {
  if (orchestraRuns.ownsSession(session.id)) return undefined;
  return (prompt) => {
    const project = recallProjectOf(session);
    return project ? memoryRecaller({ project, prompt, session: session.id }) : null;
  };
}

/**
 * Attaches a PTY + TranscriptWatcher to an existing session record. Split out
 * because both creating a tab and restarting it under a new profile or
 * directory use this, always the same way.
 * @param {Session} session
 * @param {{id:string,label:string,command:string,args:string[],env:Object}} profile
 * @param {{envOverrides:Object, extraArgs:string[]}|null} [launch] pre-spawn
 *   prep for a local-model tab (src/locallaunch.js); null for every other tab
 */
function spawnInto(session, profile, launch = null) {
  // Phase 5b: point THIS SESSION's own local-model watcher at the profile's
  // endpoint (a no-op if already pointed there) and read whatever sample it
  // already has. One instance PER SESSION, lazily created and kept across
  // restarts of the same tab (not recreated here, unlike watcher/gitWatcher
  // below) - a single shared/module-level watcher was tried first and
  // reviewed out: two tabs on two different local endpoints would
  // continuously flip its one `endpoint` pointer, wiping each other's cached
  // reading on every restart (ecc:typescript-reviewer finding, 2026-09-22).
  // The probe itself is async, so a profile switched to for the very first
  // time may still spawn with no auto-resolved model yet - the NEXT restart
  // of THIS session picks it up once its watcher's first tick lands (see
  // lmstudio.js's LocalModelWatcher/resolveAutoModel).
  if (!session.localModelWatcher) session.localModelWatcher = new LocalModelWatcher();
  session.localModelWatcher.setEndpoint(localEndpointFromProfile(profile));
  // A prepared local launch already resolved the model from a FRESH probe.
  const autoModel = launch ? null : resolveAutoModel(profile, session.localModelWatcher.current());

  // If this is a local-model tab with a context limit from prep (e.g. LM
  // Studio's loadedContext), extract it and wire it into the watcher so the
  // context bar uses the real window instead of falling back to 200k.
  let contextLimit = null;
  if (launch && launch.envOverrides && typeof launch.envOverrides.CLAUDE_CODE_MAX_CONTEXT_TOKENS === 'string') {
    const parsed = Number(launch.envOverrides.CLAUDE_CODE_MAX_CONTEXT_TOKENS);
    if (Number.isInteger(parsed) && parsed > 0) contextLimit = parsed;
  }

  // Wire LocalModelWatcher's onUpdate callback to update watcher's contextLimit
  // when the model is loaded (or updated). This handles both:
  //   - initial load at spawn time (contextLimit from launch)
  //   - later load after spawn (when model wasn't loaded yet at launch)
  session.localModelWatcher.onUpdate = (state) => {
    if (!state || !state.loaded || !state.loaded.loadedContext) return;
    const limit = state.loaded.loadedContext;
    if (Number.isInteger(limit) && limit > 0 && session.watcher) {
      session.watcher.setContextLimit(limit);
    }
  };

  // Environment overrides from the profile (e.g. ANTHROPIC_BASE_URL for LM
  // Studio), clearing parent-session markers (transcript!) + guaranteeing
  // `claude` from ~/.local/bin is on the session's PATH.
  // Order matters: color is set on the INHERITED env first, and only then is
  // the profile applied on top - so a profile that deliberately sets TERM or
  // NO_COLOR still wins. autoModel (if resolved) is applied LAST, since it
  // must never override a profile that already names its own ANTHROPIC_MODEL
  // - also enforced inside resolveAutoModel() itself.
  // The marker strip applies to the inherited env only (src/sessionenv.js), so
  // a CLAUDE_CODE_* key the profile or the local launch sets survives.
  //
  // A native Codex/Gemini profile with "Use my Luna setup" on is pointed at
  // LunaCore's overlay home (CODEX_HOME / GEMINI_CLI_HOME) - null for every
  // other tab. A failed sync still starts the tab, on the user's own home,
  // and says so in the terminal below.
  // The cwd is resolved first: the project's own MCP servers (.mcp.json) are
  // layered for this tab only (src/lunasyncproject.js).
  const wantedCwd = session.cwd;
  const cwd = safeCwd(wantedCwd);
  const cwdMissing = Boolean(wantedCwd) && cwd === START_CWD && path.normalize(wantedCwd) !== START_CWD;
  const lunaSync = lunaLaunchFor({
    profile,
    // Only template-built profiles can be native; a gateway home (FreeLLMAPI
    // Gemini) needs its template even with the Luna switch off.
    template: profile.templateId ? getProviderTemplate(loadProviders().providers, profile.templateId) : null,
    overlayBase: path.join(app.getPath('userData'), 'luna-overlay'),
    pickedSkillIds: loadLunaSyncPrefs().pickedSkills,
    gatewayPort: loadGatewayPrefs().port,
    // A fallback cwd is not the project the user asked for - no project servers then.
    projectDir: cwdMissing ? null : cwd,
  });
  const env = withClaudeOnPath(
    buildSessionEnv(
      withColorSupport({ ...process.env }),
      profile.env,
      lunaSync && lunaSync.ok ? lunaSync.env : null,
      autoModel ? { ANTHROPIC_MODEL: autoModel } : null,
      // Local launch overrides (shim URL, tier models, context) go last; they
      // already skip every key the profile sets itself.
      launch ? launch.envOverrides : null,
    ),
  );

  // Which Claude account this process runs on (null: its own backend, a
  // non-Claude CLI like agy/codex/gemini, or no accounts set up) - the tab's
  // limit handler reads it (failoverTab). `claude setup-token` also must not
  // run under another account's token.
  const nonClaudeCli = Boolean(profile.command) && !isClaudeCommand(profile.command);
  if (session.commandOverride || nonClaudeCli) {
    // Strip Claude account tokens/markers case-insensitively on Windows so non-Claude CLIs never inherit them.
    for (const k of Object.keys(env)) {
      const upper = k.toUpperCase();
      if (upper === 'CLAUDE_CODE_OAUTH_TOKEN' || upper === ACCOUNT_ENV) delete env[k];
    }
  }
  session.accountId = env[ACCOUNT_ENV] || null;
  // Not usesOwnBackend(env): the account layer's own token would count and
  // switch failover off for every account-steered tab. Non-Claude CLIs always
  // own their backend so Claude account exhaustion never pauses agy runs.
  session.ownBackend = nonClaudeCli || !failoverEligible(env);

  session.cwd = cwd;
  session.profileId = profile.id;
  // A restart starts a fresh terminal: the old tail must not leak into the new
  // process's first scan (and this also initialises the field for any session
  // object built before it existed).
  session.scanTail = '';
  // Same reasoning for the signal edges: a new process has printed nothing
  // yet, so nothing is "still showing" from the old one. Leaving these latched
  // would swallow the first real drop after a profile restart.
  session.signalShowing = {};

  const proc = pty.spawn(DEFAULT_SHELL, DEFAULT_SHELL_ARGS, {
    name: 'xterm-256color',
    cols: session.size.cols,
    rows: session.size.rows,
    cwd,
    env,
  });
  session.proc = proc;
  session.alive = true;
  statusBoard.revive(session.id);
  if (cwdMissing) send('pty:data', { sessionId: session.id, data: missingDirNotice(wantedCwd, readUiPrefs().lang) });
  if (lunaSync) send('pty:data', { sessionId: session.id, data: lunaSyncNotice(lunaSync, readUiPrefs().lang) });

  // PASSIVE OBSERVER: this session's raw stdout -> renderer + tool detection.
  // Every event carries a sessionId, since the renderer keeps a separate buffer per tab.
  proc.onData((data) => {
    send('pty:data', { sessionId: session.id, data });
    statusBoard.activity(session.id);
    const tiles = detectTools(data);
    if (tiles.length > 0) send('metrics:tools', { sessionId: session.id, tiles });

    const triggers = loadSoundTriggers();

    // The PTY hands us stdout in arbitrary chunks, so a phrase we are looking
    // for ("API Error: Connection lost mid-response") can straddle a chunk
    // boundary and match neither half. Scanning `tail + chunk` closes that
    // gap. The tail is a fixed-size window of this session's own recent
    // stdout; SCAN_TAIL_CHARS only has to exceed the longest pattern, and it
    // is kept raw (not ANSI-stripped) because detectApprovalPrompt strips
    // before matching anyway.
    const scan = session.scanTail + data;
    session.scanTail = scan.slice(-SCAN_TAIL_CHARS);

    // §4.2: fire voice.needYou once per prompt APPEARANCE, not once per stdout
    // chunk - a TUI redraw repeats the same text while Mati is still reading
    // it. approvalShowing clears on this session's next input (see registerIpc).
    // Also a God Mode v2 signal: a worker on a prompt is stalled (slice 4),
    // which is why the scan no longer waits on the sound engine being up.
    if (!session.approvalShowing && detectApprovalPrompt(scan, triggers.approvalPrompt)) {
      session.approvalShowing = true;
      statusBoard.approval(session.id);
      if (orchestraRuns.ownsSession(session.id)) {
        const { rule, example } = approvalRuleFor(session);
        orchestraRuns.onApproval(session.id, rule, example);
      }
      if (soundManager && readUiPrefs().voiceEnabled !== false) {
        const resolved = resolveSoundFile('voice.needYou');
        if (resolved) soundManager.play(resolved.path);
      }
    }

    // God Mode: same generic matcher as the approval-prompt
    // scan above, two sibling config categories instead of a new detection
    // mechanism - and, like that scan, fired once per APPEARANCE rather than
    // once per matching chunk.
    //
    // These two used to fire on every chunk, on the theory that the renderer
    // de-duplicates anyway. It does, but only on a timer, and a timer cannot
    // tell a repaint from a relapse: the TUI redraws the whole viewport
    // continuously, so one dropped connection kept signalling for as long as
    // the error line sat in the scan window - minutes after the session had
    // recovered. Once the renderer's silence window lapsed, that ghost typed
    // "continue" into a terminal that was working fine, and each ghost also
    // spent one of the real retries belonging to the session that had actually
    // stalled. Both halves of "sometimes it types in the wrong window, and the
    // stuck one gets nothing" were this.
    //
    // detectSignalEdges keeps the presence flags per session, so a category
    // re-arms only when its text scrolls out - the session having produced
    // that much new output is the evidence that the next match is a new event.
    const edges = detectSignalEdges(
      scan,
      // usageLimit ONLY. connectionError used to be scanned here too, and that
      // was the "continue appeared out of nowhere" bug: this matcher sees raw
      // stdout and has no idea WHO printed the phrase, so a config dump, a grep
      // hit, a code comment or Claude simply writing "API Error: Connection lost
      // mid-response" in a reply all read as a live drop and got a "continue"
      // typed into a perfectly healthy session. A drop is now taken from the
      // transcript instead (TranscriptWatcher's onApiError below), which is the
      // CLI's own record of what happened and cannot be faked by rendered text.
      { usageLimit: triggers.usageLimit },
      session.signalShowing,
    );
    session.signalShowing = edges.showing;
    for (const type of edges.fire) {
      send('godmode:signal', { sessionId: session.id, type });
    }
  });

  // Guard: ignore the exit of a process already detached from the session
  // (profile restart / tab close), so we don't send a false "session ended".
  proc.onExit(({ exitCode }) => {
    if (session.proc !== proc) return;
    session.proc = null;
    session.alive = false;
    // An agy tab's server entry leaves agy's config with the tab's process.
    agyIntake.unregister(session.id);
    statusBoard.exited(session.id);
    send('pty:exit', { sessionId: session.id, code: exitCode });
    broadcastSessions();
  });

  // The profile's start command (empty = bare shell, no auto-start). A Luna
  // Codex tab in a project with its own MCP servers adds `--profile luna<hash>`
  // (a fixed, shell-safe name from src/lunasyncproject.js - never a secret).
  const lunaArgs = profile.command && lunaSync && lunaSync.ok && Array.isArray(lunaSync.args) ? lunaSync.args : [];
  const baseCommand = [profile.command, ...(profile.args || []), ...(launch && profile.command ? launch.extraArgs : []), ...lunaArgs]
    .join(' ')
    .trim();
  // A God Mode worker's first launch carries its brief (slice 3). Consumed
  // here, so a later profile restart of the tab does not start the task again.
  const isOverride = Boolean(session.commandOverride);
  const profileCommand = session.commandOverride || baseCommand;
  session.commandOverride = null;
  // Kept, so a resume on another account keeps the worker's flags.
  if (session.task) session.launchTask = session.task;
  // Account failover (failoverTab): the same conversation, on the new account.
  // Crash resume (resumeLastTabs): the same conversation, nothing sent.
  const resumeWith = session.resumeQuiet ? withPlainResume : withAccountResume;
  const resumeCommand = session.resumeId
    ? resumeWith(baseCommand, session.resumeId, session.launchTask || null, session.resumeMessage || null)
    : null;
  session.resumeQuiet = false;
  session.resumeMessage = null;
  // A plan-run worker never falls back to the unlocked profile command, not on
  // its first launch and not on a restart / failover (orchestraPlanRunLaunch.js).
  const taskCommand = session.task
    ? workerLaunchCommand(profileCommand, session.task)
    : lockedRestartCommand(profileCommand, session.launchTask || null);
  const command = resumeCommand || taskCommand || profileCommand;
  session.task = null;
  // When WE launch `claude`, we dictate the session id - the transcript is then
  // named exactly <uuid>.jsonl and the watcher looks it up instead of inferring
  // ownership from file timestamps. Null = this session cannot be pinned (bare
  // shell, foreign command, or a resume that brings its own id).
  const transcriptId = randomUUID();
  const pinnedCommand = isOverride ? null : withSessionId(command, transcriptId);
  session.transcriptId = pinnedCommand ? transcriptId : null;
  // A resume keeps its conversation id (the CLI writes on into <id>.jsonl).
  if (resumeCommand) session.transcriptId = session.resumeId;
  session.resumeId = null;

  // Its own transcript watcher, scoped to this session's directory.
  if (session.watcher) session.watcher.stop();
  // Fresh per restart, like both watchers: a new process owns nothing yet.
  session.gitAttribution = new SessionAttribution();
  // A foreign agent CLI (codex, gemini, agy) writes no Claude transcript - a
  // watcher there would only adopt ANOTHER tab's newest .jsonl in the same cwd.
  // agy gets its own reader below.
  const transcriptKind = transcriptKindFor(command);
  // God Mode books its own worker tabs' tokens (orchestraUsage.js); other tabs are ignored there.
  // The context fill feeds a run's opt-in context guard (orchestraContextGuard.js).
  // Claude and agy tabs alike; an agy tab's tokens are booked with no cost.
  const bookAndSendMetrics = (metrics) => {
    if (metrics && metrics.byModel) {
      orchestraRuns.onSessionUsage(session.id, metrics.byModel, { tokens: metrics.tokens, limit: metrics.limit });
    }
    send('metrics:context', { sessionId: session.id, metrics });
  };
  session.watcher = transcriptKind !== 'claude' ? null : new TranscriptWatcher(
    bookAndSendMetrics,
    {
      cwd,
      sessionUuid: session.transcriptId,
      contextLimit,
      // Skill Tracker fed from the transcript's structured tool_use entries.
      // Same IPC channel as the stdout scan - the payload differs: `events`
      // carries a start/end lifecycle (B8), `tiles` is the old flat blink the
      // stdout backstop above still sends.
      onTools: (events) => {
        session.gitAttribution.noteToolEvents(events, Date.now());
        statusBoard.activity(session.id);
        send('metrics:tools', { sessionId: session.id, events });
      },
      // docs/done_docs/DONE_MCP_DEBUGGER_PLAN.md safe half: MCP call start/end lifecycle, same
      // shape/channel-pattern as onTools above.
      onMcp: (events) => send('metrics:mcp', { sessionId: session.id, events }),
      // §4.3/§11.1: "All done" voice line, gated on turn duration in checkTurnEnd.
      // §6.1: also forwarded to the renderer for the session timeline widget -
      // checkTurnEnd only ever drove sound/TTS, it never reached the UI before.
      // The drop signal, straight from the CLI's own transcript. Same channel
      // and payload the stdout scan used to send, so
      // autoproceed.js needs no change - only the provenance is different, and
      // that is the whole point: this fires once per real dropped request
      // instead of once per repaint of some text that happens to say so.
      //
      // `at` rides along: the drop's OWN transcript timestamp, which
      // autoproceed.js needs to date the drop against the tool events in the
      // same fragment (a dying turn's tail must not read as "recovered").
      onApiError: ({ at } = {}) => {
        send('godmode:signal', { sessionId: session.id, type: 'connectionError', at });
        // A drop on the run's tab: have the guard look at the backend now.
        overnight.onConnectionError(session.id);
      },
      // The usage-limit wall, from the transcript (the CLI writes it as a 429
      // API error, which onApiError above must NOT see as a drop). Carries the
      // parsed reset time so God Mode waits it out instead of stalling.
      onUsageLimit: ({ resetsAt } = {}) => {
        handleAccountLimit(session, Number.isFinite(resetsAt) ? resetsAt : null);
      },
      // A rejected token (401): the account is marked dead and the tab moves
      // on (src/claudefailover.js). Never a drop - "continue" cannot fix it.
      onAuthFailure: () => {
        console.warn(`[accounts] tab ${session.id}: token rejected (401) on ${session.accountId || 'the default login'}`);
        authFailoverTab(session);
      },
      // Same channel/shape as onApiError above - autoproceed.js's proof that an
      // armed "continue" (or Mati's own typing) was actually consumed, so a
      // turn that only thinks or answers in plain text before dying again still
      // counts as recovery even though it calls no tool.
      onTurnStart: ({ at } = {}) => {
        send('godmode:signal', { sessionId: session.id, type: 'turnStarted', at });
        statusBoard.turnStart(session.id);
        endLimitWait(session);
        // A turn that starts on an account at its reserve is stopped at once.
        reserveEnforcer.onTurnStart(session);
      },
      onTurnEnd: (turn) => {
        checkTurnEnd(turn);
        statusBoard.turnEnd(session.id, isViewed(session.id));
        endLimitWait(session);
        send('metrics:turnend', { sessionId: session.id, turn });
        // God Mode v2 worker: LUNA_DONE / LUNA_BLOCKED / nudge (slice 4).
        orchestraRuns.onTurnEnd(session.id, turn.text);
        // Memory capture learns of the transcript now: after /clear the tab
        // moves to a new file and nothing else would remember this one.
        trackForCapture(session);
      },
    },
  );
  if (session.watcher) session.watcher.start();

  // An agy tab: Active files, Skill Tracker, MCP calls and an estimated
  // context fill from agy's transcript and its subagents' (src/agywatcher.js).
  // Its tool events also make the tab count as active for the git attribution
  // below, which needs them to claim anything. Its planner steps' real token
  // counts (subagents' included) are booked for God Mode like a Claude tab's;
  // the window stays assumed, so the reading stays `estimated`.
  if (session.agyWatcher) session.agyWatcher.stop();
  session.agyWatcher = transcriptKind !== 'agy' ? null : new AgyTranscriptWatcher(
    bookAndSendMetrics,
    {
      cwd,
      conversationId: conversationIdFromCommand(command),
      onTools: (events) => {
        session.gitAttribution.noteToolEvents(events, Date.now());
        statusBoard.activity(session.id);
        send('metrics:tools', { sessionId: session.id, events });
      },
      // call_mcp_tool / read_resource / list_resources, in the Claude path's shape.
      onMcp: (events) => send('metrics:mcp', { sessionId: session.id, events }),
      // Turns of the tab's own conversation only: a subagent's finished turn is not this tab's.
      onTurnStart: ({ at } = {}) => {
        send('godmode:signal', { sessionId: session.id, type: 'turnStarted', at });
        statusBoard.turnStart(session.id);
      },
      onTurnEnd: (turn) => {
        checkTurnEnd(turn);
        statusBoard.turnEnd(session.id, isViewed(session.id));
        send('metrics:turnend', { sessionId: session.id, turn });
        orchestraRuns.onTurnEnd(session.id, turn.text);
        // Memory capture learns of the conversation now, as for a Claude tab:
        // a restart replaces this watcher without closing the tab.
        trackForCapture(session);
      },
    },
  );
  if (session.agyWatcher) session.agyWatcher.start();

  // Active-Files Heatmap's git-sourced signal, scoped to this session's own
  // cwd - same lifecycle as the transcript watcher above (stopped + recreated
  // on every restart, so a project switch re-baselines against the new repo).
  if (session.gitWatcher) session.gitWatcher.stop();
  session.gitWatcher = new GitFileWatcher(cwd, (files) => {
    // `files` = this terminal's own changes, `repoFiles` = everything git sees
    // (the widget's "whole repo" view).
    const own = session.gitAttribution.attribute(files, {
      now: Date.now(),
      foreignEdited: editedByOtherSessions(session),
    });
    send('metrics:gitfiles', { sessionId: session.id, files: own, repoFiles: files });
    // God Mode v2 live file-overlap guard (idea #7).
    orchestraRuns.onFiles(session.id, files.map((f) => f.file));
  });
  session.gitWatcher.start();

  // PTY buffers input, so the command runs once the shell is ready. The
  // intake config is prepared in parallel; it never blocks or fails a launch
  // (prepareIntake resolves null when off or unavailable).
  const startCommand = pinnedCommand || command;
  // Whether the to-do widget's ✨ can work in this tab - see intakeState().
  // null while a start command is still on its way; a bare shell is 'none'.
  session.todoTools = startCommand ? null : 'none';
  session.todoCli = null;
  session.todoServer = null;
  session.memoryCard = null;
  // Set again by prepareIntake when auto-recall is on for this start.
  session.recallHook = null;
  // A restart (maybe under another profile) drops the previous launch's agy entry.
  agyIntake.unregister(session.id);
  if (startCommand) {
    const intakeConfig = prepareIntake(session).catch(() => null);
    setTimeout(() => {
      intakeConfig.then((configPath) => {
        if (session.proc !== proc) return;
        // withIntakeMcp, plus a God Mode plan worker's per-session config (orchestraFollowupsLaunch.js).
        const launched = withGodModeMcp(startCommand, isOverride ? null : configPath, session.launchTask || null);
        // agy takes no MCP flag: its tab's server goes into agy's own config instead.
        const agy = !isOverride && isAgyCommand(startCommand);
        const agyServer = agy ? agyIntake.register(session.id, configPath) : null;
        // Luna Core Memory phase 3: the project card rides in the system prompt
        // (agy: in the first prompt). The memory tools come with the intake
        // server, so the card only names them when that was attached.
        const hasTools = intakeState(startCommand, launched, Boolean(agyServer)) === 'ready';
        const claude = !isOverride && isClaudeCommand(startCommand);
        const carded = claude || agy ? withMemoryCard(launched, prepareCard(session, hasTools)) : launched;
        // Auto-recall's hook settings, when prepareIntake wrote them; a file the command cannot carry is deleted.
        const recalled = recallHookLaunch(carded, { claude, file: session.recallHook, dir: userDir(), sessionId: session.id });
        session.recallHook = recalled.file;
        // Clear the input line first: stray keystrokes typed into a freshly
        // focused tab would otherwise be glued in front of the command.
        // Focus decision: createSession() activates every new tab (a God Mode
        // worker included) and the renderer focuses the active tab; a no-focus
        // path would need a new flag through createSession, broadcast and the
        // renderer for a rare race, so focus is kept as is.
        proc.write(`${clearLineSequence(DEFAULT_SHELL)}${recalled.command}\r`);
        session.todoTools = intakeState(startCommand, launched, Boolean(agyServer));
        // An override agy command gets no server, but ✨ still words its state for agy.
        session.todoCli = isAgyCommand(startCommand) ? 'agy' : null;
        session.todoServer = agyServer;
        session.memoryCard = claude || agy ? logCardStart(session, memoryCardLoaded(launched, carded), hasTools) : null;
        broadcastSessions();
      });
    }, 600);
  }

  // PHASE 4c: a CCR-routed profile needs a local gateway process running
  // before `claude` can talk to it. Fire-and-forget - spawnInto() itself
  // stays synchronous for every existing caller.
  if (isCcrProfile(profile, loadProviders().providers)) {
    // Every function ensureGatewayFor() calls is a typed-result function that
    // never throws today - this .catch() is defense-in-depth against a future
    // change to one of them silently reintroducing a throw path, which would
    // otherwise surface as an unhandled rejection in the main process.
    ccrControl.ensureGatewayFor(session, profile).catch(() => {});
  }
}

/**
 * Paths other live sessions' transcripts edited - a file one terminal edited
 * through Edit/Write must never be attributed to another just because that
 * other terminal happened to be busy when git noticed it.
 * @param {Session} session
 * @returns {Set<string>} pathKey form (src/gitattribution.js)
 */
function editedByOtherSessions(session) {
  const out = new Set();
  for (const other of sessions.values()) {
    if (other === session || !other.gitAttribution) continue;
    for (const key of other.gitAttribution.edited) out.add(key);
  }
  return out;
}

/**
 * Spawns a session's process. A local-model tab (LM Studio) first runs its
 * pre-spawn prep - shim, fresh model/context probe, lean flags - bounded by
 * PREP_TIMEOUT_MS; a chain tab and a CCR tab prep their loopback proxy the
 * same way; every other tab spawns synchronously, exactly as before.
 * @param {Session} session
 * @param {Object} profile
 */
function launchSession(session, rawProfile) {
  // A FreeLLMAPI tab follows the configured gateway port (env, args, fallback proxy upstream).
  const profile = withGatewayPort(rawProfile, loadGatewayPrefs().port);
  const providers = loadProviders().providers;
  const localLaunch = resolveLocalLaunch(profile, providers);
  // A free-model chain tab goes through the fallback proxy (src/fallbackproxy.js).
  const chain = localLaunch ? null : resolveProfileChain(profile, providers, loadChains());
  // A CCR tab goes through the request shim in front of its gateway.
  const viaCcr = !localLaunch && !chain && isCcrProfile(profile, providers);
  if (!localLaunch && !chain && !viaCcr) {
    // Still a new launch: invalidates a local prep that may be in flight.
    session.spawnSeq = (session.spawnSeq || 0) + 1;
    session.preparing = false;
    spawnInto(session, profile);
    return;
  }
  // Reported as alive while prep runs (sessionSummary), so the tab does not
  // flash "ended" before its process even exists.
  session.preparing = true;
  launchWhenReady(session, profile, {
    prepare: () => viaCcr
      ? prepareCcrLaunch(profile, { ensureShim, inheritedEnv: process.env })
      : chain
      ? prepareChainLaunch(profile, chain, { ensureProxy: ensureFallbackProxy, inheritedEnv: process.env })
      : prepareLocalLaunch(profile, localLaunch, {
        probe: probeEndpoint,
        ensureShim,
        ensureMcpFile: () => (ensureUserDir() ? ensureEmptyMcpConfig(userDir()) : null),
        // So a shim tab keeps custom headers set in the user's own shell.
        inheritedEnv: process.env,
      }),
    spawn: (s, p, launch) => {
      s.preparing = false;
      spawnInto(s, p, launch);
      broadcastSessions();
    },
    isLive: () => sessions.get(session.id) === session,
  }).catch(() => {
    // prepare() never rejects, so this is spawnInto throwing (pty.spawn can,
    // e.g. a ConPTY failure). Show the tab as ended instead of leaving it
    // looking alive with no process behind it.
    session.preparing = false;
    session.alive = false;
    send('pty:exit', { sessionId: session.id, code: -1 });
    broadcastSessions();
  });
}

/**
 * Creates a new tab and makes it active.
 *
 * `cwd` / `branch` are main-process-only overrides (a worktree tab keeps its
 * project id - same to-do list, same project settings - but runs elsewhere).
 * The renderer can never pass them: see the 'sessions:create' handler.
 * @param {{profileId?:string, projectId?:string, cwd?:string, branch?:string}} [opts]
 * @returns {Session|null}
 */
function createSession(opts = {}) {
  const profile = opts.strictProfile
    ? (opts.profileId ? getProfile(profiles, opts.profileId) : null)
    : getProfile(profiles, opts.profileId || activeProfileId) || profiles[0];
  if (!profile) return null;
  if (opts.strictProfile && opts.strictBackend === 'agy' && !isAgyProfile(profile)) return null;
  if (opts.strictProfile && opts.strictBackend === 'free') {
    if (isAgyProfile(profile)) return null;
    if (isClaudeCommand(profile.command || '') && !usesOwnBackend(profile.env) && !resolveProfileChain(profile, loadProviders().providers, loadChains())) {
      return null;
    }
  }

  const project = getProject(projects, opts.projectId || activeProjectId);
  const session = {
    id: `s${++sessionSeq}`,
    proc: null,
    profileId: profile.id,
    projectId: project ? project.id : null,
    cwd: opts.cwd || (project ? project.path : activeCwd),
    branch: opts.branch || null,
    // God Mode worker brief {briefPath, model} - main-only, see spawnInto.
    task: opts.task || null,
    // One-off start command replacing the profile's (`claude setup-token`).
    commandOverride: opts.commandOverride || null,
    // Conversation to reopen instead of starting a new one (spawnInto);
    // resumeQuiet = send nothing (crash resume), main-only like cwd.
    resumeId: opts.resumeId || null,
    resumeQuiet: Boolean(opts.resumeQuiet),
    // First message of that reopened conversation (God Mode's resume after a
    // PC shutdown, orchestraResume.js); null = the account-failover one.
    resumeMessage: typeof opts.resumeMessage === 'string' ? opts.resumeMessage : null,
    size: { ...lastSize },
    watcher: null,
    agyWatcher: null,
    gitWatcher: null,
    // Phase 5b: this tab's OWN LocalModelWatcher (src/lmstudio.js), lazily
    // created by spawnInto. Deliberately NOT reset in teardownSession - it
    // tracks an external server's state, not this session's process, so a
    // profile restart on the SAME local endpoint keeps its warm sample.
    // Stopped only in closeSession, once the tab itself is actually gone.
    localModelWatcher: null,
    // Bumped by every launch (src/locallaunch.js launchWhenReady) so a slow,
    // superseded local-launch prep never spawns a stale process.
    spawnSeq: 0,
    // True while that prep runs (no process yet); see launchSession.
    preparing: false,
    // Session id handed to `claude --session-id`; null when it could not be
    // pinned. Set by spawnInto, which owns the start command.
    transcriptId: null,
    alive: false,
    // §4.2: true while an approval-prompt match is still on screen for this
    // session, so a TUI redraw repeating the same text doesn't replay the
    // sound on every stdout chunk. Cleared on the session's next input.
    approvalShowing: false,
    // Tail of this session's recent stdout, so a trigger phrase split across
    // two PTY chunks still matches. See the scan in spawnInto's onData.
    scanTail: '',
    // Which godmode:signal categories are currently showing in that tail, so
    // each one is announced when it appears rather than on every repaint that
    // still carries it. See detectSignalEdges (observer.js).
    signalShowing: {},
  };

  sessions.set(session.id, session);
  launchSession(session, profile);
  activeSessionId = session.id;
  broadcastSessions();
  return session;
}

/** Kills a session's process and watcher, without removing it from the map. */
function teardownSession(session) {
  if (session.watcher) {
    session.watcher.stop();
    session.watcher = null;
  }
  if (session.agyWatcher) {
    session.agyWatcher.stop();
    session.agyWatcher = null;
  }
  if (session.gitWatcher) {
    session.gitWatcher.stop();
    session.gitWatcher = null;
  }
  if (session.proc) {
    const old = session.proc;
    session.proc = null; // detach, so onExit ignores it
    try {
      old.kill();
    } catch {
      /* the process may already be dead */
    }
  }
  session.alive = false;
}

/**
 * Closes a tab. The last one is never left removed into a void - a fresh one
 * is created immediately, so the window is never left without a terminal.
 * @param {string} sessionId
 */
function closeSession(sessionId) {
  const session = sessions.get(sessionId);
  if (!session) return;

  // Before the watcher is stopped: it knows which transcript the tab ended on.
  trackForCapture(session);
  teardownSession(session);
  // Only stopped HERE, not in teardownSession() - see the session field's own
  // comment: a restart must not lose this watcher's warm sample.
  if (session.localModelWatcher) session.localModelWatcher.stop();
  intakeServer.revoke(sessionId);
  removeSessionConfig(userDir(), sessionId);
  removeRecallHook(userDir(), sessionId);
  agyIntake.unregister(sessionId);
  removeCard(userDir(), sessionId);
  overnight.forgetSession(sessionId);
  orchestraRuns.onSessionClosed(sessionId);
  sessions.delete(sessionId);
  statusBoard.remove(sessionId);

  if (sessions.size === 0) {
    createSession();
    return;
  }
  if (activeSessionId === sessionId) {
    activeSessionId = [...sessions.keys()][sessions.size - 1];
  }
  broadcastSessions();
}

/**
 * Alt+Left / Alt+Right: move one tab along the bar, wrapping at both ends.
 *
 * Nothing is spawned or torn down - this is the keyboard twin of clicking a
 * tab, so every background pty keeps running exactly as it was. The Map's
 * insertion order is the order renderTabs() paints, which is why "left" and
 * "right" here mean the same thing they do on screen.
 *
 * @param {number} step -1 for the tab on the left, +1 for the one on the right
 */
function activateTabByStep(step) {
  const next = cycleSessionId([...sessions.keys()], activeSessionId, step);
  if (!next) return; // one tab open, or nowhere to move - stay put and stay silent

  activeSessionId = next;
  broadcastSessions();
  playCue('sfx.navClick');
}

/**
 * Alt+1..Alt+9: go to the Nth project - focusing the tab that is already
 * running it, or opening a new one when none is.
 *
 * Deliberately NOT the keyboard twin of the project dropdown. The dropdown
 * restarts the current tab in the new folder, which is fine for a slow,
 * deliberate mouse click but wrong for a one-handed chord: a mistyped digit
 * would kill whatever Claude was doing mid-turn. Focus-or-open cannot destroy
 * a session at all, and focusing an existing tab is instant - no pty respawn,
 * no second `claude` launch. Restart-in-place is still reachable, from the
 * switcher where you meant it.
 *
 * @param {number} digit 1-9, as pressed
 */
function jumpToProject(digit) {
  const projectId = projectIdForDigit(projects, digit);
  if (!projectId) return; // no project in that slot

  const project = getProject(projects, projectId);
  if (!project) return;

  const active = activeSessionId ? sessions.get(activeSessionId) : null;
  if (active && active.projectId === projectId) return; // already looking at it

  // Where the NEXT new tab should start, mirroring what the switcher sets.
  activeCwd = project.path;
  activeProjectId = project.id;

  const entries = [...sessions.values()].map((s) => ({ id: s.id, projectId: s.projectId }));
  const existing = findSessionIdForProject(entries, projectId);

  if (existing) {
    activeSessionId = existing;
    broadcastSessions();
    playCue('sfx.navClick');
    return;
  }

  createSession({ projectId: project.id }); // sets activeSessionId + broadcasts
  playCue('sfx.terminalNew');
}

/**
 * Restarts ONE session under a (possibly different) profile and directory.
 * The renderer gets 'pty:restarted' and clears that tab's buffer.
 * @param {Session} session
 * @param {{profileId?:string, projectId?:string}} [opts]
 */
function restartSession(session, opts = {}) {
  if (session.readOnly) return; // a phone-driven tab has no process to restart
  const profile =
    getProfile(profiles, opts.profileId || session.profileId) || profiles[0];
  if (!profile) return;

  if (opts.projectId) {
    const project = getProject(projects, opts.projectId);
    if (project) {
      session.projectId = project.id;
      session.cwd = project.path;
      session.branch = null; // a project switch leaves the worktree behind
    }
  }

  teardownSession(session);
  send('pty:restarted', {
    sessionId: session.id,
    id: profile.id,
    label: profile.label,
    folder: path.basename(safeCwd(session.cwd)),
  });
  launchSession(session, profile);
  broadcastSessions();
}

/** Loads projects from config/ and sets the active working directory (cwd). */
function startActiveProjects() {
  const loaded = loadProjects();
  projects = loaded.projects;
  const proj = getProject(projects, loaded.activeProject) || projects[0];
  if (proj) {
    activeProjectId = proj.id;
    activeCwd = proj.path;
  }
}

/** The cloud changed the project list (src/configsync.js): reload it, repaint the switcher. */
function reloadProjects() {
  const loaded = loadProjects();
  projects = loaded.projects;
  if (!getProject(projects, activeProjectId)) activeProjectId = loaded.activeProject;
  send('projects:changed');
  // New projects bring their to-dos from the cloud on the next to-do sync.
  if (todoSync) todoSync.soon();
}

/**
 * Loads profiles and opens the first tab (at app start).
 * B1: the profile remembered in ui.local.json takes priority - we start
 * where things left off. When the remembered profile no longer exists in the
 * config (someone deleted it / a different machine), we silently fall back
 * to activeProfile from profiles.json.
 */
function startActiveProfile() {
  loadActiveProfile();
  createSession();
}

/**
 * Loads `profiles` and picks `activeProfileId` (no tab). Also run before a
 * Luna's Work run resumes at boot: its build needs a real Claude profile, and
 * an empty list refused it with noClaudeProfile (test/main-boot-order.test.js).
 */
function loadActiveProfile() {
  const loaded = loadProfiles();
  profiles = loaded.profiles;
  const remembered = readUiPrefs().profile;
  const profile =
    getProfile(profiles, remembered) ||
    getProfile(profiles, loaded.activeProfile) ||
    profiles[0];
  if (profile) activeProfileId = profile.id;
}

// ---- Passive Observer: localhost ports (7B) ---------------------------------

function startPortWatcher() {
  portWatcher = new PortWatcher((ports) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('ports:update', ports);
    }
  }, undefined, pollQuery ? { scan: () => scanPortsVia(pollQuery) } : {});
  runSampler('ports', portWatcher);
}

// ---- Passive Observer: subscription usage limits (5h + week) -----------

/** Extracts the 5-hour window percentage from new-style usage payload. */
function getFiveHourPct(usage) {
  if (!usage || !Array.isArray(usage.limits)) return null;
  const limit = usage.limits.find((l) => l.window === '5h');
  return typeof limit?.percentUsed === 'number' ? limit.percentUsed : null;
}

/** Plays voice.usage50/usage80 on a fresh threshold crossing (§4.4). */
function checkUsageThresholds(usage) {
  const pct = getFiveHourPct(usage);
  const { next, fire } = nextUsageAnnounced(pct, usageAnnounced);
  usageAnnounced = next;
  if (!fire || !soundManager || readUiPrefs().voiceEnabled === false) return;
  const resolved = resolveSoundFile(`voice.${fire}`);
  if (resolved) soundManager.play(resolved.path);
}

// ---- Passive Observer: long task end (DONE_SOUNDS_IMPLEMENTATION_PLAN.md §3) --

/** Plays voice.done, but only when the completed turn ran long enough (§3). */
function checkTurnEnd({ startedAt, endedAt, text }) {
  const prefs = readUiPrefs();
  if (
    soundManager &&
    prefs.voiceEnabled !== false &&
    isLongTurn(startedAt, endedAt, prefs.soundLongTaskMinutes)
  ) {
    const resolved = resolveSoundFile('voice.done');
    if (resolved) soundManager.play(resolved.path);
  }
  maybeReadOutputAloud(text);
}

/**
 * §11.2: speaks the finished turn's prose aloud via Windows SAPI, gated
 * solely by the soundReadOutputEnabled opt-in (default off) - unlike
 * voice.done this is not also gated by soundLongTaskMinutes, since the point
 * is reading back what Claude said regardless of how long the turn took.
 * Fire-and-forget: synthesis is async and this must never block the PTY/IPC
 * event loop it's called from.
 * @param {string} [text] raw newly-appended transcript fragment from
 *   TranscriptWatcher's onTurnEnd (observer.js)
 */
function maybeReadOutputAloud(text) {
  const prefs = readUiPrefs();
  if (!narrationManager || !prefs.soundReadOutputEnabled || prefs.voiceEnabled === false) return;
  const spoken = extractSpokenText(text);
  if (!spoken) return;
  synthesizeToWav(spoken, { voice: prefs.ttsVoice, rate: prefs.ttsRate }).then((wavFile) => {
    if (wavFile && narrationManager) narrationManager.play(wavFile, { mode: 'append-play' });
  });
}

// The watcher only emits on a change, and the cloud may log in later than the
// first read - so the last read is offered again on a timer. put() skips a
// snapshot identical to the last one it stored, so a re-offer costs nothing.
const USAGE_SNAPSHOT_EVERY_MS = 5 * 60 * 1000;
let usageSnapshotTimer = null;

// H4: the usage push (80 % / 95 % of each window, once) rides on the same put.
let usagePush = null;

function putUsageSnapshot() {
  const snap = usageSnapshot(latestUsage);
  if (!snap || !cloud) return;
  cloud.snapshots.put('usage', snap);
  if (!cloud.client || !cloud.status().loggedIn) return;
  usagePush = usagePush || createHostPush({ invoke: (body) => cloud.client.functions.invoke('push', { body }), machine: machineName(os.hostname()) });
  usagePush.usage(snap);
}

// U2: the git station's repos and finished God Mode runs, for the phone.
const snapshotPuts = createSnapshotPuts({
  snapshots: () => (cloud ? cloud.snapshots : null),
  loggedIn: () => Boolean(cloud && cloud.status().loggedIn),
  machine: machineName(os.hostname()),
  readAll: readAllRepos,
  historyFile: () => (ensureUserDir() ? path.join(userDir(), RUN_REPORT_DIR, 'godmode-snapshot.json') : null),
});

// The live run + tab lights for the phone: throttled, skipped when unchanged.
godmodeLive = createLivePublisher({
  // lives: every project's run, the latest to change first; live: that first
  // one, for phone builds from before several runs at once.
  build: () => {
    // projectId rides along: the phone's Kill / Retry / Finish name the project (src/hostgodmode.js).
    const views = [...latestLiveViews.entries()].reverse().map(([projectId, view]) => (view && projectId ? { ...view, projectId } : view));
    const lives = livesEntry(views, { now: Date.now(), tabState: (id) => (statusBoard.current(id) || {}).state || null });
    // plans: each project's plan not started yet (src/hostgodmode.js).
    return { live: lives[0] || null, lives, tabs: tabsEntry([...sessions.values()].map(sessionSummary)), plans: phoneGodmode.plans() };
  },
  publish: (section) => snapshotPuts.godmode.live(section),
});

function startUsageWatcher() {
  if (!ENABLE_USAGE_METER) return;
  usageWatcher = new UsageWatcher((usage) => {
    latestUsage = usage;
    checkUsageThresholds(usage);
    // A fresh reading may put an account at its reserve: stop its running work.
    reserveEnforcer.sweep();
    putUsageSnapshot();
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('usage:update', usage);
    }
    // A Claude account with room again ends God Mode's and Luna's Work's
    // limit waits early. Last, so a failure here never blocks the usage
    // display (check() logs and swallows its own failures).
    accountWake.check();
  });
  usageWatcher.accountUsage = accountUsage;
  usageWatcher.start();
  usageSnapshotTimer = setInterval(putUsageSnapshot, USAGE_SNAPSHOT_EVERY_MS);
  usageSnapshotTimer.unref();
}

// ---- E1: Passive Observer: machine telemetry (RAM / CPU / uptime) ----------
//
// The toggle exists for the same reason as ENABLE_USAGE_METER: the README
// promises every measurement can be disabled. This one in particular touches
// neither network nor disk - it's four calls into `os` - so disabling it is a
// matter of taste, not privacy. But the choice should still belong to the
// user, not to us.

const ENABLE_TELEMETRY = true;

function startTelemetryWatcher() {
  if (!ENABLE_TELEMETRY) return;
  gpuSampler = new GpuSampler(undefined, { query: pollQuery });
  runSampler('gpu', gpuSampler);
  telemetryWatcher = new TelemetryWatcher((payload) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      // Stamped on here, not inside telemetry.js: gpuSampler runs on its own
      // slower timer (see src/gpu.js), so this is always whatever GPU reading
      // is currently cached, not a fresh sample taken on this tick.
      payload.gpu = gpuSampler.current();
      mainWindow.webContents.send('telemetry:update', payload);
    }
  });
  telemetryWatcher.start();
}

// ---- Media Deck: now-playing (GSMTC) + system volume ------------------------
//
// Action Injector, not Passive Observer - explicit user clicks cause explicit
// OS-level effects (play/pause/skip, volume). Still never touches the PTY:
// its whole IPC path (media:*) is entirely separate from pty:write/command.
// No user-facing toggle for v1, same as GpuSampler/ENABLE_TELEMETRY below.

const ENABLE_MEDIA_DECK = true;

function startMediaWatcher() {
  if (!ENABLE_MEDIA_DECK) return;
  mediaSampler = new MediaSampler(2000, (state) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('media:update', state);
    }
  }, { query: pollQuery });
  runSampler('media', mediaSampler);
  // Voice ducking reads the player's state with or without the widget.
  feedGate.hold('media', readUiPrefs().voiceDuckingEnabled === true);
}

// ---- Clipboard history ------------------------------------------------------
//
// Unlike every other watcher here this one is USER-GATED (uiprefs
// `clipboardEnabled`, default false) and can be started and stopped at
// runtime, because switching the widget off must stop LunaCore reading the
// clipboard at all - see src/clipboard.js's header for why that matters more
// here than anywhere else in the app.

function startClipboardWatcher() {
  if (clipboardWatcher) return;
  clipboardWatcher = new ClipboardWatcher(
    () => clipboard.readText(),
    (list) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('clipboard:update', list);
      }
    }
  );
  clipboardWatcher.start();
}

function stopClipboardWatcher() {
  if (!clipboardWatcher) return;
  clipboardWatcher.stop();
  clipboardWatcher = null;
}

// ---- D5: updates ("notify, don't download" mode) -----------------------
// The check runs once, at startup. DOWNLOADING NEVER STARTS ON ITS OWN - only
// after the user clicks. The reasoning is in src/update.js's header: the
// binary is unsigned, and an app whose entire promise is "I only read what I
// list in the README" has no right to pull down 80 MB in the background.
//
// State is kept HERE, because the renderer may attach later than the network
// response arrives. The `update:status` channel replays the last state on
// request - the exact same rule as "feed replays its last payload" from §A2:
// a widget mounted between polls would otherwise sit empty.

const ENABLE_AUTO_UPDATE = true;

/** Last known update state. The update:state channel broadcasts every change. */
let updateState = { state: 'idle', info: null, percent: 0, error: null, reason: null };

/** electron-updater instance. null until it turns out to be needed. */
let updaterInstance = null;

// The version is appended on EVERY broadcast, rather than kept separately in
// the renderer: "current" is a statement about two numbers at once, so if
// they arrived over two channels the HUD would have an in-between state
// showing one without the other.
function setUpdateState(patch) {
  updateState = { ...updateState, ...patch };
  send('update:state', { ...updateState, version: app.getVersion() });
}

/** Environment facts for the pure supportsUpdates() decision. */
function updateEnv() {
  return {
    isPackaged: app.isPackaged,
    portableDir: process.env.PORTABLE_EXECUTABLE_DIR || null,
  };
}

function errorText(err) {
  if (!err) return 'unknown';
  return String(err.message || err);
}

/**
 * Lazily creates and configures electron-updater.
 *
 * Called ONLY after supportsUpdates() says "yes" - in a dev clone the module
 * looks for dev-app-update.yml and throws, so merely loading it in dev would
 * be an error.
 */
function getAutoUpdater() {
  if (updaterInstance) return updaterInstance;

  const { autoUpdater } = require('electron-updater');

  // Two lines that implement the "notify, user clicks" choice. Without them
  // electron-updater downloads immediately by default and installs on exit.
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = false;

  autoUpdater.on('update-available', (info) => {
    setUpdateState({
      state: 'available',
      info: normalizeUpdateInfo(info),
      percent: 0,
      error: null,
    });
  });

  autoUpdater.on('update-not-available', () => {
    setUpdateState({ state: 'none', info: null, percent: 0, error: null });
  });

  autoUpdater.on('download-progress', (p) => {
    setUpdateState({ state: 'downloading', percent: progressPercent(p), error: null });
  });

  autoUpdater.on('update-downloaded', (info) => {
    setUpdateState({ state: 'ready', info: normalizeUpdateInfo(info), percent: 100 });
  });

  // No network, a firewall, a private repo - everything lands here. The error
  // state is visible in the HUD, because a silent update failure is worse
  // than none: the user would think they have the latest version.
  autoUpdater.on('error', (err) => {
    setUpdateState({ state: 'error', error: errorText(err) });
  });

  updaterInstance = autoUpdater;
  return autoUpdater;
}

/** Polls GitHub for a newer release. Downloads nothing. */
function checkForUpdate() {
  const support = supportsUpdates(updateEnv());
  if (!ENABLE_AUTO_UPDATE || !support.supported) return;

  setUpdateState({ state: 'checking', error: null });
  try {
    // checkForUpdates() returns a promise that can reject IN PARALLEL with the
    // 'error' event. Without this .catch() a network failure is an unhandled rejection.
    Promise.resolve(getAutoUpdater().checkForUpdates()).catch((err) => {
      setUpdateState({ state: 'error', error: errorText(err) });
    });
  } catch (err) {
    setUpdateState({ state: 'error', error: errorText(err) });
  }
}

/**
 * Sets the startup state and - as long as it's allowed to - polls for updates.
 *
 * A build that cannot update itself gets the 'unsupported' state along with a
 * REASON (a code, not a sentence - the renderer translates it), so the HUD
 * can show "portable version: download manually" instead of pretending
 * everything is up to date.
 */
function startUpdateCheck() {
  if (!ENABLE_AUTO_UPDATE) {
    setUpdateState({ state: 'unsupported', reason: 'off' });
    return;
  }

  const support = supportsUpdates(updateEnv());
  if (!support.supported) {
    setUpdateState({ state: 'unsupported', reason: support.reason });
    return;
  }

  checkForUpdate();
}

// ---- IPC channels -------------------------------------------------------------

function registerIpc() {
  // ACTION INJECTOR (keyboard): raw input from xterm.js -> PTY stdin.
  // Payload: { sessionId?, data } - a missing sessionId lands on the active session.
  ipcMain.on('pty:write', (_event, payload) => {
    const p = payload && typeof payload === 'object' ? payload : { data: payload };
    const session = resolveTargetSession(p.sessionId);
    if (session && session.proc) session.proc.write(p.data);
    // §4.2: any input from Mati means an approval prompt (if showing) got answered.
    if (session) noteInput(session);
  });

  // ACTION INJECTOR (GUI buttons): sends a ready-made command + Enter (\r).
  // This is exactly what the COMPACT CONTEXT button uses -> "/compact".
  ipcMain.on('pty:command', (_event, payload) => {
    const p = payload && typeof payload === 'object' ? payload : { text: payload };
    const session = resolveTargetSession(p.sessionId);
    if (!session || !session.proc || typeof p.text !== 'string') return;
    const line = p.text.endsWith('\r') ? p.text : `${p.text}\r`;
    session.proc.write(line);
    noteInput(session);
  });

  // ACTION INJECTOR (prompt library): pastes MULTI-LINE text.
  //
  // Why not a plain write(): in Claude Code's TUI every "\r"/"\n" is an Enter,
  // so a multi-line prompt sent raw would submit after the first line (the
  // rest would go as separate messages). So we use bracketed paste mode
  // (ESC[200~ ... ESC[201~) - the terminal standard signaling "this is a
  // paste, not keystrokes". The TUI inserts the whole thing into the input
  // buffer, preserving line breaks and NOT submitting.
  //
  // { text: string, submit?: boolean } - submit only appends Enter.
  ipcMain.on('pty:paste', (_event, payload) => {
    const session = resolveTargetSession(payload && payload.sessionId);
    if (!session || !session.proc || !payload || typeof payload.text !== 'string') return;
    // Line-ending normalization: only "\n" enters the input buffer. Control
    // characters are stripped like writePty's paste does: pasted text can be
    // model-written (a to-do card, the ✨ rewrite prompt), and an embedded
    // ESC[201~ would end the bracketed paste early and turn the rest into
    // live keystrokes - which a `submit` Enter would then run.
    const text = payload.text
      .replace(/\r\n/g, '\n')
      .replace(/\r/g, '\n')
      // eslint-disable-next-line no-control-regex
      .replace(/[\x00-\x08\x0b-\x1f\x7f\x80-\x9f]/g, '');
    session.proc.write(`\x1b[200~${text}\x1b[201~`);
    if (payload.submit) session.proc.write('\r');
    noteInput(session);
  });

  // ACTION INJECTOR (screenshot paste): a Ctrl+V that carried an IMAGE.
  //
  // Claude Code reads an image by PATH, so the bitmap has to become a file
  // first - that is the whole job here, and src/screenshots.js's header has
  // the background (it is what the external winclipshot helper did, minus its
  // hardcoded list of terminal .exe names that LunaCore was never on).
  //
  // The renderer sends the bytes it already holds from the paste event rather
  // than us reading the clipboard: nothing in LunaCore reads the clipboard
  // unprompted, and this way an image copied from a browser or Explorer works
  // the same as a Win+Shift+S snip.
  //
  // The path goes in as a bracketed paste WITHOUT Enter (same reasoning as
  // pty:paste above): the user still gets to type the question that goes with
  // the screenshot. The trailing space is so the next word they type does not
  // glue itself onto ".png".
  //
  // { bytes: Uint8Array, mime: string, sessionId?: string } -> { ok, path? }
  ipcMain.handle('pty:screenshot', (_event, payload) => {
    const session = resolveTargetSession(payload && payload.sessionId);
    if (!session || !session.proc || !payload) return { ok: false };
    const file = saveClip(clipsDir(), payload.bytes, payload.mime);
    if (!file) return { ok: false };
    // After the write, so a failed save never costs the user an older clip.
    pruneClips(clipsDir());
    session.proc.write(`\x1b[200~${file} \x1b[201~`);
    noteInput(session);
    return { ok: true, path: file };
  });

  // Matches the PTY size to the window's terminal size (xterm-addon-fit).
  // Size is remembered per session - every tab has its own xterm buffer.
  ipcMain.on('pty:resize', (_event, size) => {
    if (!size) return;
    const cols = Math.max(1, size.cols | 0);
    const rows = Math.max(1, size.rows | 0);
    lastSize = { cols, rows }; // starting point for the next tabs
    const session = resolveSession(size.sessionId);
    if (!session) return;
    session.size = { cols, rows };
    if (session.proc) session.proc.resize(cols, rows);
  });

  // ---- Tabs (multi-session) ----------------------------------------------

  ipcMain.handle('sessions:list', () => ({
    sessions: [...sessions.values()].map(sessionSummary),
    activeSessionId,
  }));

  // Editor auto-save (src/editorAutosave.js): the only renderer input is the
  // interval, validated there; the folders written are main's own findings.
  ipcMain.handle('autosave:status', () => editorAutosave.status());
  ipcMain.handle('autosave:install', (_event, minutes) => editorAutosave.install(minutes));
  ipcMain.handle('autosave:remove', () => editorAutosave.remove());

  // Last run's tabs (src/tabResume.js). No payload: what is reopened, and
  // where, comes only from main's own store.
  ipcMain.handle('tabresume:pending', () => ({ count: tabResume.pending().length }));
  ipcMain.handle('tabresume:run', () => ({ opened: resumeLastTabs() }));
  ipcMain.handle('tabresume:dismiss', () => {
    tabResume.take();
    return { ok: true };
  });

  // New tab: defaults to the same profile and project as currently selected.
  // Only the two ids pass through - cwd/branch are main-only overrides, so the
  // renderer cannot start a process in an arbitrary folder.
  ipcMain.on('sessions:create', (_event, opts) => {
    const o = opts && typeof opts === 'object' ? opts : {};
    createSession({
      profileId: typeof o.profileId === 'string' ? o.profileId : undefined,
      projectId: typeof o.projectId === 'string' ? o.projectId : undefined,
    });
  });

  // New tab in a fresh git worktree of the ACTIVE tab's project (slice 1).
  // The renderer sends only the name; main resolves the repo from the
  // project config, so the folder is never renderer-chosen.
  ipcMain.handle('sessions:createWorktree', async (_event, name) => {
    if (typeof name !== 'string' || name.length > 200) return { ok: false, error: 'badName' };
    const active = activeSessionId ? sessions.get(activeSessionId) : null;
    const project = getProject(projects, (active && active.projectId) || activeProjectId);
    const wanted = project ? project.path : activeCwd;
    // No project and no tab folder: nothing to ask git about - not "not a repo".
    if (!wanted) return { ok: false, error: 'noFolder', detail: 'no project folder for the active tab' };
    // A project folder missing on this PC is its own error, not "not a repo".
    const base = resolveProjectDir(wanted);
    if (!base) return { ok: false, error: 'noFolder' };
    const res = await addWorktree(base, name);
    if (!res.ok) return res;
    createSession({
      profileId: active ? active.profileId : undefined,
      projectId: project ? project.id : undefined,
      cwd: res.cwd,
      branch: res.branch,
    });
    playCue('sfx.terminalNew');
    return { ok: true, branch: res.branch, cwd: res.cwd, envCopied: res.envCopied };
  });

  ipcMain.on('sessions:close', (_event, sessionId) => {
    if (typeof sessionId === 'string') closeSession(sessionId);
  });

  // Switches the visible tab. The other tabs' processes keep running in the
  // background - that's the whole point of tabs: a long run in one, work in another.
  ipcMain.on('sessions:activate', (_event, sessionId) => {
    if (typeof sessionId !== 'string' || !sessions.has(sessionId)) return;
    activeSessionId = sessionId;
    statusBoard.viewed(sessionId);
    broadcastSessions();
  });

  // Drag-to-reorder in the tab bar. The Map's insertion order IS the bar order
  // (renderTabs, Alt+Left/Right), so the Map is rebuilt in the new order.
  ipcMain.on('sessions:reorder', (_event, sessionId, toIndex) => {
    if (typeof sessionId !== 'string' || !sessions.has(sessionId)) return;
    const order = moveSessionId([...sessions.keys()], sessionId, toIndex);
    if (!order) return;
    const entries = order.map((id) => [id, sessions.get(id)]);
    sessions.clear();
    for (const [id, s] of entries) sessions.set(id, s);
    broadcastSessions();
  });

  // Notifications: clicking a toast should bring the HUD to the front, not
  // just switch the tab underneath a window you still cannot see. A minimized
  // window ignores focus() alone on Windows - restore() first is required.
  ipcMain.on('window:focus', () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  });

  // Gentle attention cue on a session's busy -> idle edge (notify.js): the
  // taskbar button flashes until the window is focused. Rides the same
  // notificationsEnabled opt-in as the toast, and is a no-op if the window is
  // already focused or the platform has no taskbar flashing. The 'focus'
  // handler in createWindow() clears it.
  ipcMain.on('window:flash', () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (mainWindow.isFocused()) return;
    mainWindow.flashFrame(true);
  });

  // PHASE 4: the renderer asks for the available profiles (to fill the switcher).
  // Redacted: `env` can hold a provider API key in the clear
  // (config/profiles.local.json), and the switcher only ever needs id/label
  // (src/renderer/modules/switchers.js) - never send secrets across the IPC
  // boundary that don't need to cross it.
  ipcMain.handle('profiles:list', () => ({
    profiles: profiles.map(redactProfile),
    activeProfile: activeProfileId,
  }));

  // Shipped AI-provider templates (LM Studio, Kimi, GLM, Ollama via CCR, ...).
  // No secrets in this list - just the shape a profile needs to be built from.
  ipcMain.handle('providers:list', () => loadProviders());

  // Opens a provider template's docs page. Same rule as libraries:open above -
  // the renderer names an INTENT (a template id), never an address; the URL
  // is resolved server-side from config/providers.json (a shipped, code-
  // reviewed file) and re-validated through safeUrl() before shell.openExternal,
  // so a compromised renderer can at worst re-open a link that ships with the app.
  ipcMain.on('providers:open-docs', (_event, templateId) => {
    const template = getProviderTemplate(loadProviders().providers, templateId);
    const url = template && safeUrl(template.docsUrl);
    if (url) shell.openExternal(url);
  });

  // Builds a profile from a template + the user's input (apiKey/model/...) and
  // saves it to profiles.local.json. Never touches activeProfile - same "adding
  // must not switch the caller's tab away" rule as projects:add. The payload is
  // cut down to the form's own fields first (src/profileinput.js), and
  // buildProfileFromTemplate pins the resulting env's KEY set to the
  // template's own fixed allow-list.
  ipcMain.handle('profiles:add-from-template', (_event, payload) => {
    const resolved = resolveTemplateAdd(payload, loadProviders().providers);
    if (!resolved.ok) return resolved;
    const built = buildProfileFromTemplate(resolved.template, resolved.input);
    if (!built.ok) return built;
    const result = addProfile(built.profile);
    if (!result) return { ok: false, reason: 'save-failed' };
    profiles = result.profiles;
    return { ok: true, profiles: profiles.map(redactProfile), activeProfile: activeProfileId, addedId: result.addedId };
  });

  // Re-derives an existing generated profile's env from its OWN template with
  // a changed model/key. resolveTemplateUpdate (src/profileinput.js) keeps
  // every field the payload does not resend - the renderer only ever holds a
  // REDACTED profile - and refuses a template switch.
  ipcMain.handle('profiles:update-from-template', (_event, payload) => {
    const resolved = resolveTemplateUpdate(profiles, payload, loadProviders().providers);
    if (!resolved.ok) return resolved;
    const built = buildProfileFromTemplate(resolved.template, resolved.input);
    if (!built.ok) return built;
    const result = updateProfile(resolved.input.id, built.profile);
    if (!result) return { ok: false, reason: 'save-failed' };
    profiles = result.profiles;
    return { ok: true, profiles: profiles.map(redactProfile), activeProfile: activeProfileId };
  });

  // Luna sync skill picker: the enabled plugins' skills plus which are picked.
  // Only ids/names cross IPC - no paths, and never readClaudeSetup()'s MCP
  // env/header values.
  // The skill walk is synchronous fs work over ~350 folders, so it is cached
  // briefly - reopening Settings must not stall the main thread each time.
  let lunaSkillCache = { at: 0, skills: [] };
  ipcMain.handle('lunasync:skills', () => {
    if (Date.now() - lunaSkillCache.at > LUNA_SKILL_CACHE_MS) {
      const skills = listPluginSkills(readClaudeSetup()).map(({ id, plugin, name }) => ({ id, plugin, name }));
      lunaSkillCache = { at: Date.now(), skills };
    }
    return { pickedSkills: loadLunaSyncPrefs().pickedSkills, skills: lunaSkillCache.skills };
  });

  // Saves the picked plugin skills; saveLunaSyncPrefs validates every id.
  ipcMain.handle('lunasync:set-skills', (_event, pickedSkills) => saveLunaSyncPrefs({ pickedSkills }));

  // Removes a profile (local-added or a shipped default) by id. Reassigns
  // activeProfileId only when the removed one WAS active, same rule as
  // projects:remove - removing some other, inactive entry leaves the current
  // tab's profile untouched.
  ipcMain.handle('profiles:remove', (_event, id) => {
    const wasActive = id === activeProfileId;
    const result = removeProfile(id);
    if (!result) return null;
    profiles = result.profiles;
    if (wasActive) activeProfileId = result.activeProfile;
    return { profiles: profiles.map(redactProfile), activeProfile: activeProfileId };
  });

  // PHASE 4c: CCR (claude-code-router) gateway lifecycle + ccr:test-key.
  // The handlers and their "never stop a gateway we did not start" state live
  // in src/ccrcontrol.js (unit-tested there).
  ccrControl.registerIpc(ipcMain);
  // FreeLLMAPI gateway port + status row (src/freellmipc.js).
  registerFreeLlmIpc({ ipcMain, shell });
  registerClaudeAccountsIpc({
    ipcMain,
    accounts: claudeAccounts,
    accountUsage,
    openTokenTab: () => createSession({ commandOverride: 'claude setup-token' }),
    onReserveSet: (id) => accountWake.reserveChanged(id),
  });
  // Setup Center rows + cloud form + Getting started (src/setupipc.js).
  // `cloud` is read lazily: startCloud() runs further down in this function.
  registerSetupIpc({
    ipcMain,
    shell,
    app,
    cloud: () => cloud,
    gcal,
    claudeFound: () => claudeStatus().found,
    // Repointing sync to another project is confirmed here, natively - never
    // on the renderer's word alone.
    confirmReplace: async () => {
      if (!mainWindow || mainWindow.isDestroyed()) return false;
      const pl = app.getLocale().toLowerCase().startsWith('pl');
      const { response } = await dialog.showMessageBox(mainWindow, {
        type: 'warning',
        buttons: pl ? ['Zastap', 'Anuluj'] : ['Replace', 'Cancel'],
        defaultId: 1,
        cancelId: 1,
        noLink: true,
        title: 'LunaCore',
        message: pl
          ? 'Ten komputer jest juz podlaczony do innego projektu Supabase. Zastapic go?'
          : 'This computer is already connected to another Supabase project. Replace it?',
        detail: pl ? 'Sesja starego projektu zostanie usunieta.' : "The old project's session is removed.",
      });
      return response === 0;
    },
  });

  // LM Studio control for the Settings model picker - the in-app replacement
  // for the "go local claude" desktop script. Listing and loading go through
  // the official SDK (src/lmstudiosdk.js); the `lms` CLI is kept only to WAKE
  // LM Studio when it is not running, which the SDK cannot do. Channel names
  // stay lmstudiocli:* so preload.js is unchanged.
  ipcMain.handle('lmstudiocli:status', async () => {
    const [port, cli] = await Promise.all([findApiPort(), detectLmsCli()]);
    const canWake = cli.ok === true;
    if (!port && !canWake) return { ok: false, reason: cli.reason === 'not-found' ? 'not-found' : 'not-running' };
    return { ok: true, running: Boolean(port), canWake, version: cli.ok ? cli.version : '' };
  });
  ipcMain.handle('lmstudiocli:list', () => listLmStudioModels({ wake: wakeLmStudio }));

  // `payload` is renderer-supplied; buildLoadRequest() in src/lmstudiosdk.js
  // whitelists every field and range-checks its value before anything
  // reaches the SDK, so no separate validation is needed here.
  ipcMain.handle('lmstudiocli:load', async (_event, payload) => {
    const result = await loadLmStudioModel(payload, { wake: wakeLmStudio });
    // Remembered for the overnight guard's reload. A shallow copy of the
    // plain payload only - buildLoadRequest() re-validates it on reuse.
    if (result && result.ok && payload && typeof payload === 'object' && !Array.isArray(payload)) {
      lastLmStudioLoad = { ...payload };
    }
    return result;
  });

  // PHASE 4: switching profile -> restart THIS tab with the new environment.
  // Other tabs are left untouched; a profile is a session's trait, not the app's.
  ipcMain.on('pty:restart', (_event, payload) => {
    const p = payload && typeof payload === 'object' ? payload : { profileId: payload };
    const session = resolveSession(p.sessionId);
    if (!session || typeof p.profileId !== 'string') return;
    activeProfileId = p.profileId; // default profile for the next tabs
    writeUiPrefs({ profile: p.profileId }); // B1: remember for next start
    restartSession(session, { profileId: p.profileId });
  });

  // Project switcher: the renderer fetches the list of working directories.
  ipcMain.handle('projects:list', () => ({ projects, activeProject: activeProjectId }));

  // "Add project": native folder picker (Windows/macOS/Linux), so adding a
  // repo from another drive/directory doesn't require a manual config edit.
  // null = the user cancelled the dialog.
  ipcMain.handle('projects:pick-folder', async () => {
    if (!mainWindow) return null;
    const result = await dialog.showOpenDialog(mainWindow, { properties: ['openDirectory'] });
    if (result.canceled || !result.filePaths[0]) return null;
    return result.filePaths[0];
  });

  // Active-Files Heatmap (Mati, 2026-08-13): renderer has no fs access (context
  // isolation), so "is this file still on disk" has to be answered here. Read
  // -only, no watcher - the widget polls this every few seconds on its own
  // timer, same cadence as its live-indicator self-heal.
  ipcMain.handle('files:check-exist', (_event, paths) => {
    const out = {};
    if (!Array.isArray(paths)) return out;
    for (const p of paths) {
      if (typeof p === 'string' && p) out[p] = fs.existsSync(p);
    }
    return out;
  });

  // Active-Files Heatmap accumulated diff viewer: the read-only `git diff HEAD`
  // behind a row's +/- numbers, fetched only when the user explicitly clicks a
  // CHANGED or DELETED row. Still a Passive Observer - one local `git diff`
  // (disk read, no PTY write, no watcher), same class as files:check-exist
  // above, and it goes through gitfiles.js's shared git() so there is no second
  // way to shell out to git.
  //
  // SECURITY: `file` is renderer-supplied. pathInsideCwd() resolves it against
  // the session's own cwd and returns null ('outside') if it escapes - this
  // handler will not diff an arbitrary path off the session's repo.
  const MAX_DIFF_CHARS = 20000; // diffs run bigger than turn text; honest-truncate past this
  const fail = (reason) => ({ ok: false, diff: '', truncated: false, reason });
  ipcMain.handle('files:diff', async (_event, payload) => {
    const { sessionId, file } = payload || {};
    const session = resolveSession(sessionId);
    if (!session || !session.cwd) return fail('noSession');

    const rel = pathInsideCwd(session.cwd, file);
    if (!rel) return fail('outside');
    // Lexical is not enough: an in-repo symlink may point outside it.
    if (!(await realPathInsideCwd(session.cwd, rel))) return fail('outside');

    const cwd = session.cwd;
    // No repo / no commits yet (no HEAD) / git hung or missing -> its own
    // reason, never a throw; 'notRepo' only when git says so.
    const head = await runGit(cwd, ['rev-parse', '--verify', 'HEAD']);
    if (!head.ok) return { ...fail(headFailureReason(head)), detail: gitDetail(head) };

    const res = await git(cwd, ['diff', 'HEAD', '--', rel]);
    if (!res.ok) return fail('gitFailed');

    let diff = res.stdout || '';
    if (!diff) {
      // Empty diff against HEAD is either "tracked, unchanged" (a real empty
      // state) or "git has never heard of this path" (untracked). Only the
      // untracked case gets the --no-index fallback: it exits 1 by design when
      // the files differ, so its stdout is what matters, not its ok flag.
      const tracked = await git(cwd, ['ls-files', '--error-unmatch', '--', rel]);
      if (!tracked.ok) {
        const untracked = await git(cwd, ['diff', '--no-index', '--', '/dev/null', rel]);
        if (untracked.stdout) diff = untracked.stdout;
      } else {
        // Tracked and clean against HEAD: the session's edits were already
        // committed, so the row's +/- counts (from the transcript) outlive the
        // working-tree diff. Show the last commit that touched the file instead
        // of a misleading "no changes"; the "commit <hash> <subject>" header
        // line says what is being shown.
        const last = await git(cwd, ['log', '-1', '-p', '--format=commit %h %s', '--', rel]);
        if (last.stdout) diff = last.stdout;
      }
    }

    const truncated = diff.length > MAX_DIFF_CHARS;
    if (truncated) diff = diff.slice(0, MAX_DIFF_CHARS);
    return { ok: true, diff, truncated, reason: null };
  });

  // Writes a new entry to projects.local.json and returns the freshly reloaded
  // list - the same shape as projects:list, so the renderer simply swaps the
  // switcher's contents. Does not change activeProject: adding a folder should
  // not switch the current tab away (that's what the separate pty:switch-project is for).
  ipcMain.handle('projects:add', (_event, entry) => {
    const result = addProject(entry);
    if (!result) return null;
    projects = result.projects;
    if (configSync) configSync.soon();
    return result;
  });

  // Removes an entry (local-added OR a shipped default) and returns the
  // freshly reloaded list, same shape as projects:add/projects:list. Only
  // reassigns activeProjectId when the removed entry WAS the active one -
  // same "don't silently switch the caller's tab away" rule projects:add
  // follows, just for deletion: removing some other, inactive entry must
  // not touch the active tab's tracked project.
  ipcMain.handle('projects:remove', (_event, id) => {
    const wasActive = id === activeProjectId;
    const result = removeProject(id);
    if (!result) return null;
    projects = result.projects;
    if (wasActive) activeProjectId = result.activeProject;
    if (configSync) configSync.soon();
    return result;
  });

  // Project switch -> change cwd + restart the session with the CURRENT profile.
  // (The same restart mechanism as a profile switch; only the starting directory differs.)
  ipcMain.on('pty:switch-project', (_event, payload) => {
    const p = payload && typeof payload === 'object' ? payload : { projectId: payload };
    const proj = getProject(projects, p.projectId);
    const session = resolveSession(p.sessionId);
    if (!proj || !session) return;
    activeCwd = proj.path; // default directory for the next tabs
    activeProjectId = proj.id;
    restartSession(session, { projectId: proj.id });
  });

  // 7B: open http://localhost:PORT in the default browser.
  ipcMain.on('ports:open', (_event, port) => {
    const p = port | 0;
    if (p > 0 && p <= 65535) shell.openExternal(`http://localhost:${p}`);
  });

  // 7B: kill a process by PID (on an explicit user click) + refresh the list.
  ipcMain.handle('ports:kill', async (_event, pid) => {
    const ok = await killProcess(pid);
    if (ok && portWatcher) portWatcher.refresh();
    return ok;
  });

  // Media Deck: play/pause/skip/volume. `type`/`action` are checked against a
  // fixed whitelist and `value` is clamped inside media.js before it ever
  // reaches a shell argv - same discipline ports:kill's pid argument gets.
  ipcMain.handle('media:command', async (_event, payload) => {
    if (!payload || typeof payload !== 'object') return null;
    const { type, action, value } = payload;
    if (type === 'transport') {
      if (!['play', 'pause', 'toggle', 'next', 'prev'].includes(action)) return false;
      const ok = await sendTransportCommand(action);
      // Force an immediate re-sample instead of waiting up to SAMPLE_MS for the
      // next scheduled tick - without this the UI can lag a full poll interval
      // behind a click even though the transport command itself already landed.
      if (ok && mediaSampler) mediaSampler.tick();
      return ok;
    }
    if (type === 'volume') {
      if (action === 'get') return getVolume();
      if (action === 'set') return setVolume(value);
      if (action === 'mute') return toggleMute();
    }
    return null;
  });

  // 7C: the renderer fetches cheat-sheet groups to build the collapsibles + buttons.
  ipcMain.handle('cheatsheets:list', () => loadCheatsheets());

  // 7A: the renderer fetches skills grouped into categories (cached result).
  ipcMain.handle('skills:list', () => loadSkills());

  // A5: forced re-scan (UI button) - a new skill no longer needs a restart.
  ipcMain.handle('skills:rescan', () => rescanSkills());

  // Prompt library: groups of multi-line prompts to paste.
  ipcMain.handle('prompts:list', () => loadPrompts());

  // Ctrl+B directory: the curated libraries & tools catalog.
  ipcMain.handle('libraries:list', () => loadLibraries());

  // Opening one of those links. Same rule as claude:docs and
  // update:open-releases above - the renderer names an INTENT, never an
  // address - except the intent is a catalog id rather than a fixed page,
  // because there are 30+ of them. resolveLibraryUrl() looks the id up in
  // config/libraries.json and rejects anything that is not there, so the worst
  // a compromised renderer can do is open a link the user already had.
  ipcMain.on('libraries:open', (_event, id) => {
    const url = resolveLibraryUrl(id);
    if (url) shell.openExternal(url);
  });

  // /ask: one-shot headless `claude -p` tool recommendation, grounded in the
  // libraries catalog. Same env prep as spawnInto()'s terminal tabs
  // (withClaudeOnPath/buildSessionEnv), but no PTY - this is a
  // single captured-stdout call, and `--model sonnet` inside runAsk() is
  // explicit so it never silently answers from a profile's local LM Studio
  // endpoint. The model's reply is validated in ask.js before it ever reaches
  // the renderer - see that file's header for the trust boundary.
  ipcMain.handle('ask:query', async (_event, question) => {
    let profileEnv = {};
    let model = 'sonnet';
    // Opt-in (Settings/Ctrl+L -> askUseLocalModel): route /ask through
    // whichever configured profile points at a local endpoint, the same
    // profiles.json entries the per-tab profile switcher already offers -
    // never inferred or auto-detected, so this only ever does what the user
    // explicitly turned on. No local profile configured -> silently stays on
    // the cloud default, same graceful-degradation rule every other /ask
    // failure mode follows (see src/ask.js's header).
    if (readUiPrefs().askUseLocalModel) {
      const localProfile = loadProfiles().profiles.find((p) => localEndpointFromProfile(p));
      if (localProfile) {
        profileEnv = localProfile.env || {};
        model = null; // let the local endpoint's own loaded model answer - see buildAskArgs()
      }
    }
    const env = withClaudeOnPath(buildSessionEnv(process.env, profileEnv));
    return runAsk({ question, catalog: loadLibraries(), env, timeoutMs: 45000, model });
  });

  // Mission Control (mission:* channels). Always the cloud CLI with an empty
  // profile env, same reason as /ask's default: a tab's local-model profile
  // must never leak into a job that can trash mail. The model comes from the
  // missionModel pref (Haiku by default) and is re-checked in the runner.
  // The pref may be agy: lean jobs then run in the agy profile's env, never this one.
  const mission = registerMissionIpc({
    ipcMain,
    getModel: () => readUiPrefs().missionModel,
    getEnv: () => withClaudeOnPath(buildSessionEnv(process.env, {})),
    getAgyEnv: () => lunasworkAgyEnv(),
    gcal,
    // Read on the ledger's first use, after startCloud() below has run.
    cloudSnapshots: () => (cloud ? cloud.snapshots : null),
    // The brief names a to-do list by its project's label, never its path.
    projectNames: () => new Map(projects.map((p) => [p.id, p.label])),
    onResume: (fn) => powerMonitor.on('resume', fn),
  });

  // Life dashboard (life:* channels): budget store + summary, shared with the
  // other PCs through the cloud, like the to-dos.
  cloud = startCloud({ machine: machineName(os.hostname()) });
  registerCloudIpc({ ipcMain, cloud });
  require('./claudesetupipc').registerClaudeSetupIpc({ ipcMain, getEnv: () => withClaudeOnPath({ ...process.env }) });
  // Settings -> Host mode: host mode inside this HUD, no restart (src/hostswitch.js).
  require('./hostmodeipc').registerHostModeIpc({ ipcMain, control: require('./hostmain').hostControl() });
  // OS processes + listening ports under each tab's PTY (src/sessionProcs.js), polled
  // only while a renderer view subscribes; only this window may subscribe.
  registerSessionProcsIpc({
    ipcMain,
    hub: new SessionProcsHub({
      snapshot: snapshotSessionProcs,
      listRoots: () => [...sessions.values()]
        .filter((s) => s && s.proc && Number.isInteger(s.proc.pid))
        .map((s) => ({ sessionId: s.id, pid: s.proc.pid })),
    }),
    isTrustedSender: (event) => Boolean(mainWindow && !mainWindow.isDestroyed() && event && event.sender === mainWindow.webContents),
  });
  // Which of the ports / GPU / media feeds are on screen; the others are not sampled.
  registerFeedGateIpc({
    ipcMain,
    gate: feedGate,
    isTrustedSender: (event) => Boolean(mainWindow && !mainWindow.isDestroyed() && event && event.sender === mainWindow.webContents),
  });
  // Settings -> Luna's Work -> Asset library keys: status (booleans) and set only.
  registerAssetKeyIpc({ ipcMain, keys: lunasworkAssetKeys });
  // Clone a GitHub repo from a URL (PC first: the phone's repo.clone, same rules and path).
  const hudRepos = createHostRepos({ execFile });
  const hudClone = createHostActions({
    cloneRepo: (url) => hudRepos.clone(url),
    folderExists: (url) => Boolean(hudRepos.dirOf({ remote: url })),
    addProject: (entry) => {
      const result = addProject(entry);
      if (result) projects = result.projects;
      return result;
    },
    onProjectsChanged: () => {
      if (configSync) configSync.soon();
      send('projects:changed');
    },
  })['repo.clone'];
  registerRepoCloneIpc({
    ipcMain,
    clone: hudClone,
    isTrustedSender: (event) => Boolean(mainWindow && !mainWindow.isDestroyed() && event && event.sender === mainWindow.webContents
      && (!event.senderFrame || event.senderFrame === mainWindow.webContents.mainFrame)),
    confirmClone: async ({ owner, name }) => {
      if (!mainWindow || mainWindow.isDestroyed()) return false;
      const { response } = await dialog.showMessageBox(mainWindow, {
        type: 'question',
        buttons: ['Clone', 'Cancel'],
        defaultId: 1,
        cancelId: 1,
        noLink: true,
        title: 'Clone a repository',
        message: `Clone github.com/${owner}/${name}?`,
        detail: `Into ${path.join(os.homedir(), 'source', 'repos', name)}, then added as a project.`,
      });
      return response === 0;
    },
  });
  // Phone-started chat sessions: approve, send, interrupt, end from the HUD (PC first).
  registerHostChatIpc({
    ipcMain,
    tabs: phoneTabs,
    isTrustedSender: (event) => Boolean(mainWindow && !mainWindow.isDestroyed() && event && event.sender === mainWindow.webContents
      && (!event.senderFrame || event.senderFrame === mainWindow.webContents.mainFrame)),
    // "Always allow" stops Claude asking for that tool in the session: a native yes.
    confirmAlways: async ({ tool, summary }) => {
      if (!mainWindow || mainWindow.isDestroyed()) return false;
      const { response } = await dialog.showMessageBox(mainWindow, {
        type: 'warning',
        buttons: ['Always allow', 'Cancel'],
        defaultId: 1,
        cancelId: 1,
        noLink: true,
        title: 'Phone session - always allow a tool',
        message: `Always allow ${String(tool || 'this tool').slice(0, 60)} in this session?`,
        detail: `Claude stops asking before it uses this tool again in the session.\n\nThis request: ${String(summary || '').replace(/[​-‏‪-‮⁦-⁩﻿]/g, '').slice(0, 200)}`,
      });
      return response === 0;
    },
  });
  registerLunasworkIpc({
    ipcMain,
    projects: () => projects,
    createSession,
    controller: lunaswork,
    queue: lunasworkQueue,
    queueChanged: () => lunasworkPublish && lunasworkPublish(),
    // B16: the commands a queued run will use, as start() computes them.
    checkCommandFor: (profile) => lunasworkCheckCommandFor(profile, readUiPrefs().orchestraCheckCommand),
    // Queuing is the start confirmation of an unattended run: Mati sees the
    // commands natively, the same way a manual start shows them.
    confirmQueueAdd: async ({ repoPath, profile, checkCommand }) => {
      if (!mainWindow || mainWindow.isDestroyed()) return false;
      const { response } = await dialog.showMessageBox(mainWindow, {
        type: 'warning',
        buttons: ["Add to Luna's Work queue", 'Cancel'],
        defaultId: 1,
        cancelId: 1,
        title: "Luna's Work - queue a project",
        message: `Queue Luna's Work for "${repoPath}"?`,
        detail: [
          'When the run before it ends with SHIP, this project starts on its own - no further confirmation. Every iteration is built by God Mode and merged into the base branch and pushed, after the self-check.',
          '',
          ...lunasworkProfileSummary(profile).map((r) => `${r.label}: ${r.value}`),
          `Self-check command: ${checkCommand || 'npm test'}`,
          '',
          'If these commands change before it starts, the queue pauses instead.',
        ].join('\n'),
      });
      return response === 0;
    },
    // Approving a risky decision from the HUD (production, feature delete,
    // DESIGN.md rewrite) takes Mati's native yes (src/lunasworkansweripc.js).
    // Text built and cleaned in lunasworkansweripc.confirmText (code-owned lines first).
    confirmAnswer: async ({ message, detail }) => {
      if (!mainWindow || mainWindow.isDestroyed()) return false;
      const { response } = await dialog.showMessageBox(mainWindow, {
        type: 'warning',
        buttons: ['Confirm', 'Cancel'],
        defaultId: 1,
        cancelId: 1,
        noLink: true,
        title: "Luna's Work - confirm an answer",
        message,
        detail,
      });
      return response === 0;
    },
    isTrustedSender: (event) => Boolean(mainWindow && !mainWindow.isDestroyed() && event && event.sender === mainWindow.webContents
      && (!event.senderFrame || event.senderFrame === mainWindow.webContents.mainFrame)),
    // The HUD panel: lunaswork:event pushes, steer cards and the evidence folder.
    send,
    todos: {
      read: (id) => readTodos(id, { strict: true }),
      write: writeTodos,
      changed: (projectId) => {
        send('todo:changed', { projectId });
        if (todoSync) todoSync.soon();
      },
    },
    // Same folder the adapters write evidence into (lunasworkAdapters RUNS_DIR).
    runsRoot: () => path.join(userDir(), RUN_REPORT_DIR),
    openPath: (dir) => shell.openPath(dir),
    ask: lunasworkAsk,
    // lunaswork:openEvidence {what:'playtestOnce'}: the last pass's folder.
    playtestPass: lunasworkPlaytestPass,
  });
  registerPlaytestOnceIpc({ ipcMain, service: lunasworkPlaytestPass, send });
  const lifeSync = startLifeSync({ cloud });
  const billCal = createBillCalendar({
    gcal,
    store: require('./lifebudget'),
    onSaved: () => lifeSync && lifeSync.soon(),
    // "Delete the calendar event too?" - asked natively, never by the renderer.
    confirmDelete: async (name) => {
      if (!mainWindow || mainWindow.isDestroyed()) return false;
      const { response } = await dialog.showMessageBox(mainWindow, {
        type: 'question',
        buttons: ['Delete event', 'Keep event'],
        defaultId: 1,
        cancelId: 1,
        title: 'LunaCore - bill deleted',
        message: `Also delete the Google Calendar event for "${name}"?`,
      });
      return response === 0;
    },
  });
  // The score reuses Mission Control's ledger (focus, commits, Now) and GitHub reader.
  const life = registerLifeIpc({
    ipcMain,
    sync: lifeSync,
    onDailyWrite: () => configSync && configSync.soon(),
    cloud: () => (cloud ? cloud.snapshots : null),
    billCal,
    ledger: mission.ledger,
    github: mission.github,
  });
  registerMailIpc({
    ipcMain,
    sender: reportMail.sender,
    prefs: reportMail.prefs,
    nightly: reportMail.nightly,
    reader: reportMail.reader,
    replies: lunasworkMailReplies,
    projects: () => projects.map((p) => ({ id: p.id, label: p.label })),
    // Gmail just connected: the God Mode run emails that waited for it go out.
    onConnected: () => reportMail.runMail.flush(),
  });
  // God Mode run summary (hub items open it): one run from any PC, its PR links.
  registerInboxIpc({
    ipcMain,
    snapshots: () => (cloud ? cloud.snapshots : null),
    godmode: snapshotPuts.godmode,
    machine: machineName(os.hostname()),
    openExternal: (url) => shell.openExternal(url),
  });
  // Which files named by confirmed memories changed since they were checked
  // (src/memorychanges.js): one cached git log per project, refreshed by the
  // memory window's lists in the background; the hub reads the cache only.
  const memoryChanges = createMemoryChangeTracker();
  // Luna Core Memory inbox (hub item "N memories to review" opens it).
  // Memory search from the HUD, through the phone's own handler (PC first).
  registerMemorySearchIpc({
    ipcMain,
    memory: phoneMemory,
    isTrustedSender: (event) => Boolean(mainWindow && !mainWindow.isDestroyed() && event && event.sender === mainWindow.webContents
      && (!event.senderFrame || event.senderFrame === mainWindow.webContents.mainFrame)),
  });
  registerMemoryIpc({
    changes: memoryChanges,
    ipcMain,
    dir: () => memoryPaths(userDir()).dir,
    onChanged: () => {
      if (memorySync) memorySync.soon();
      send('memory:changed', {});
    },
    captureStatus: () => (memoryCapture ? memoryCapture.status() : null),
    searchStatus: memorySearchStatus,
    // Resolved per call: the user folder may not exist yet when this is registered.
    log: { add: (event) => memoryLogOf().add(event), read: () => memoryLogOf().read() },
    roots: memoryRoots,
    // Auto-accept per type (src/memoryautoaccept.js): the switches sync in the config scope.
    autoFile: () => memoryPaths(userDir()).autoAccept,
    recallFile: () => memoryPaths(userDir()).recall,
    onSettingsChanged: () => configSync && configSync.soon(),
    // The local graveyard of candidates dropped under the usefulness floor (never synced).
    graveyardFile: () => memoryGraveyardPath(userDir()),
    // "Make a to-do" (src/memorytodo.js): the card goes to the list of the project whose folder is the memory's project.
    todoProjects: () => projects,
    memoryProjectOf: (folder) => projectFromRepoKey(memoryRepoKeys.resolve(folder).key),
    todos: {
      read: (id) => readTodos(id, { strict: true }),
      write: writeTodos,
      changed: (projectId) => {
        send('todo:changed', { projectId });
        if (todoSync) todoSync.soon();
      },
    },
    // "Export all" (src/memoryexport.js): main asks for the folder; the renderer never sends a path.
    chooseFolder: async (event) => {
      const parent = (event && BrowserWindow.fromWebContents(event.sender)) || mainWindow;
      if (!parent) return null;
      const result = await dialog.showOpenDialog(parent, { title: 'Export all memories to a folder', properties: ['openDirectory', 'createDirectory'] });
      return result.canceled || !result.filePaths[0] ? null : result.filePaths[0];
    },
  });
  // The memory window's list of all memories, the usefulness scan (Sonnet,
  // through the same headless runner as capture), conflicts and the archive.
  // The scan and "Check if still true" share one lock: one model job at a time.
  const memoryJobLock = createMemoryJobLock();
  // The Sleep Pass (src/memoryconsolidate.js): one Sonnet call on the same lock, read-only
  // tools in the project's folder when this PC has it; it only writes inbox proposals.
  const memoryConsolidator = createMemoryConsolidator({
    dir: () => memoryPaths(userDir()).dir,
    run: ({ prompt, cwd }) =>
      runMemoryJob({
        prompt,
        model: MEMORY_CONSOLIDATE_MODEL,
        lean: true,
        readOnly: Boolean(cwd),
        cwd: cwd || null,
        stdin: true,
        env: withClaudeOnPath(buildSessionEnv(process.env, {})),
        timeoutMs: MEMORY_CONSOLIDATE_TIMEOUT_MS,
      }),
    roots: memoryRoots,
    log: { add: (event) => memoryLogOf().add(event), read: () => memoryLogOf().read() },
    lock: memoryJobLock,
    settingsFile: () => memoryPaths(userDir()).consolidate,
    onProgress: () => send('memory:changed', {}),
    onWritten: () => {
      if (memorySync) memorySync.soon();
    },
  });
  memoryConsolidateSchedule = createMemoryConsolidationSchedule({ consolidator: memoryConsolidator });
  // "Let Opus decide" (src/memoryjudge.js): no tools, or read-only ones in the project's folder for the doubtful few.
  const memoryJudgeStore = createMemoryJudgeStore({ file: () => memoryPaths(userDir()).judge });
  const memoryJudge = createMemoryJudge({
    dir: () => memoryPaths(userDir()).dir,
    run: ({ prompt, cwd }) =>
      runMemoryJob({
        prompt,
        model: MEMORY_JUDGE_MODEL,
        lean: true,
        readOnly: Boolean(cwd),
        cwd: cwd || null,
        stdin: true,
        env: withClaudeOnPath(buildSessionEnv(process.env, {})),
        timeoutMs: MEMORY_JUDGE_TIMEOUT_MS,
      }),
    store: memoryJudgeStore,
    // The reasons Opus gives are read by the user: in the language of the window.
    lang: () => readUiPrefs().lang,
    roots: memoryRoots,
    log: { add: (event) => memoryLogOf().add(event), read: () => memoryLogOf().read() },
    lock: memoryJobLock,
    onProgress: () => send('memory:changed', {}),
    onWritten: () => {
      if (memorySync) memorySync.soon();
    },
  });
  memoryJudgeSchedule = createMemoryJudgeSchedule({ judge: memoryJudge, store: memoryJudgeStore });
  registerMemoryJudgeIpc({ ipcMain, judge: memoryJudge, store: memoryJudgeStore });
  registerMemoryBrainIpc({
    consolidator: memoryConsolidator,
    ipcMain,
    dir: () => memoryPaths(userDir()).dir,
    // "Check if still true" (src/memorycheck.js): Sonnet with Read / Grep / Glob only, in the project's folder.
    checker: createMemoryChecker({
      dir: () => memoryPaths(userDir()).dir,
      run: ({ prompt, cwd }) =>
        runMemoryJob({
          prompt,
          model: MEMORY_CHECK_MODEL,
          lean: true,
          readOnly: true,
          cwd,
          stdin: true,
          env: withClaudeOnPath(buildSessionEnv(process.env, {})),
          timeoutMs: MEMORY_CHECK_TIMEOUT_MS,
        }),
      roots: memoryRoots,
      log: { add: (event) => memoryLogOf().add(event), read: () => memoryLogOf().read() },
      lock: memoryJobLock,
      // "Check all" takes the memories whose named files changed first.
      changes: () => memoryChanges.current(),
      onProgress: () => send('memory:changed', {}),
      onWritten: () => {
        if (memorySync) memorySync.soon();
      },
    }),
    scanner: createMemoryScanner({
      lock: memoryJobLock,
      dir: () => memoryPaths(userDir()).dir,
      run: ({ prompt }) =>
        runMemoryJob({
          prompt,
          model: MEMORY_SCAN_MODEL,
          lean: true,
          stdin: true,
          env: withClaudeOnPath(buildSessionEnv(process.env, {})),
          timeoutMs: MEMORY_SCAN_TIMEOUT_MS,
        }),
      log: { add: (event) => memoryLogOf().add(event) },
      // Every finished batch repaints the window: that is the scan's progress.
      onProgress: () => send('memory:changed', {}),
      onWritten: () => {
        if (memorySync) memorySync.soon();
      },
    }),
    enabled: () => readMemoryProjects(memoryPaths(userDir()).projects),
    onChanged: () => {
      if (memorySync) memorySync.soon();
      send('memory:changed', {});
    },
    // The 'changed' flags (src/memorychanges.js): memory:list refreshes them in the background.
    changes: memoryChanges,
    // The inbox's origin-session drawer reads only these folders (src/memoryprovenance.js originSnippet).
    origin: {
      transcriptsDir: () => path.join(os.homedir(), '.claude', 'projects'),
      runsDir: () => path.join(userDir(), RUN_REPORT_DIR),
      agyDir: () => path.join(AGY_APP_DATA_DIR, 'brain'),
    },
    // Interrogate: one lean, tool-less Sonnet call, like the usefulness scan.
    ask: ({ prompt }) =>
      runMemoryJob({
        prompt,
        model: MEMORY_SCAN_MODEL,
        lean: true,
        stdin: true,
        env: withClaudeOnPath(buildSessionEnv(process.env, {})),
        timeoutMs: MEMORY_INTERROGATE_TIMEOUT_MS,
      }),
    // read: this PC's reads (final score) and disputes (health line); roots: the anchor check.
    log: { add: (event) => memoryLogOf().add(event), read: () => memoryLogOf().read() },
    roots: memoryRoots,
  });
  // Notification hub (face icon + right drawer): docs/tbc_docs/NOTIFICATION_HUB_PLAN.md, src/hubipc.js.
  // Other PCs' runs come from their `godmode` rows; done marks sync as config units.
  hubApi = require('./hubipc').registerHubIpc({
    ipcMain,
    send,
    // One God Mode run per project: the hub reads every run's countdowns and plan wait.
    orchestra: {
      views: () => orchestraRuns.views(),
      planWaits: () => orchestraRuns.entries().map(({ projectId, controller }) => ({ projectId, wait: controller.planWait() })),
    },
    runsDir: () => path.join(userDir(), RUN_REPORT_DIR),
    update: () => updateState,
    snapshots: () => (cloud ? cloud.snapshots : null),
    // N5 sources: the last mail scan, cloud / Google status, host mode on.
    accounts: {
      mail: () => mission.mailNeeds(),
      cloud: () => (cloud ? cloud.status() : null),
      google: () => gcal.status(),
      gmail: () => reportMail.sender.status(),
      // Waiting for approval, plus confirmed memories on the review list (phase 5).
      memoryInbox: () => {
        const dir = memoryPaths(userDir()).dir;
        const today = new Date().toISOString().slice(0, 10);
        return (
          listMemoryInbox(dir).total +
          memoryConflictCount(dir) +
          memoryReviewCount({ dir, today, events: memoryLogOf().read(), roots: memoryRoots(), changes: memoryChanges.current() })
        );
      },
      // Auto-accept switches that turned themselves off lately (checked here too, src/memoryautoaccept.js).
      memoryAutoOff: () => memoryAutoOffNotices(),
      // This ISO week's memory digest: this PC's log, the archive and the open conflicts.
      memoryDigest: () => {
        const dir = memoryPaths(userDir()).dir;
        const records = scanMemory(dir).records.map(([, r]) => r);
        return { ...memoryWeeklyCounts(memoryLogOf().read(), { now: Date.now(), records }), conflicts: memoryConflictCount(dir) };
      },
      hostOn: () => {
        const control = require('./hostmain').hostControl();
        return Boolean(control && control.status().on);
      },
    },
    // Settings -> Notification hub: the source groups switched off.
    sourcePrefs: () => readUiPrefs().hubSources,
    machine: machineName(os.hostname()),
    onDone: () => configSync && configSync.soon(),
  });
  // One model call a week (Sunday 20:00, catch-up on launch) - README "Core constraint".
  weeklyReview = setupWeeklyReview({
    ipcMain,
    ledgerRange: mission.ledger.range,
    github: mission.github,
    body: life.body,
    projectNames: () => new Map(projects.map((p) => [p.id, p.label])),
    getEnv: () => withClaudeOnPath(buildSessionEnv(process.env, {})),
    // A review on the agy model runs in the agy profile's env (null = refused).
    getAgyEnv: () => lunasworkAgyEnv(),
    sender: reportMail.sender,
    prefs: reportMail.prefs,
    onResume: (fn) => powerMonitor.on('resume', fn),
    reportDir: () => (ensureUserDir() ? path.join(userDir(), 'weekly') : null),
  });
  missionBrief = mission.brief;

  // "Add to my library": persists an /ask suggestion card into
  // config/libraries.local.json. addLibraryItem() (src/libraries.js) does all
  // the validation (bad-item/bad-category/write-failed) - this handler is a
  // thin pass-through, same as libraries:list, not a new trust boundary of
  // its own; the payload can only ever add a display row (name/url/
  // description/category), never an executable action.
  ipcMain.handle('libraries:add', (_event, payload) => addLibraryItem(payload || {}));

  // Highlight extractor: batch tail-trim of clips via system ffmpeg. See
  // src/highlights.js's header - ffmpeg is not bundled, detected on PATH only.
  ipcMain.handle('highlights:ffmpeg-status', () => detectFfmpeg());

  // Native folder picker for the extractor's source/output folders, modeled
  // on projects:pick-folder above (same dialog shape, same null-on-cancel
  // return). `role` ('source'|'output') only changes the dialog title/default
  // path - it never reaches fs/execFile, so an unexpected value is harmless.
  ipcMain.handle('highlights:pick-folder', async (_event, role) => {
    if (!mainWindow) return null;
    let defaultPath;
    try {
      defaultPath = app.getPath('videos');
    } catch {
      defaultPath = app.getPath('documents');
    }
    const title = role === 'output' ? 'Choose an output folder' : 'Choose a folder of clips';
    const result = await dialog.showOpenDialog(mainWindow, {
      title,
      defaultPath,
      properties: ['openDirectory'],
    });
    if (result.canceled || !result.filePaths[0]) return null;
    return result.filePaths[0];
  });

  // Starts a batch trim job. Validates inputs the same as buildTrimArgs/
  // listVideoFiles do internally (defense in depth - this handler is the
  // renderer-facing boundary, so it must not rely solely on those modules'
  // own checks). Returns immediately with the job id; progress streams over
  // 'highlights:progress'. job.start() is intentionally NOT awaited - awaiting
  // here would hold this invoke() pending until the whole batch finished.
  ipcMain.handle('highlights:run', async (_event, payload) => {
    const { sourceFolder, outputFolder, seconds, extensions } = payload || {};

    if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0) {
      return { ok: false, reason: 'bad-seconds' };
    }

    const listing = listVideoFiles(sourceFolder, extensions);
    if (!listing.ok) return listing;
    if (listing.files.length === 0) return { ok: false, reason: 'empty-folder' };

    // The output folder may legitimately not exist yet - "pick a folder" in a
    // native dialog commonly means "make a new one right here". Create it
    // rather than failing; only a genuine failure (e.g. the parent is
    // unwritable) is reported back as bad-folder.
    try {
      if (!fs.existsSync(outputFolder)) {
        fs.mkdirSync(outputFolder, { recursive: true });
      } else if (!fs.statSync(outputFolder).isDirectory()) {
        return { ok: false, reason: 'bad-folder' };
      }
    } catch {
      return { ok: false, reason: 'bad-folder' };
    }

    const job = new HighlightBatchJob(listing.files, {
      sourceFolder,
      outputFolder,
      seconds,
      onProgress: (progress) => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('highlights:progress', progress);
        }
        if (progress.event === 'batch-done' || progress.event === 'batch-cancelled') {
          highlightJobs.delete(job.id);
        }
      },
    });
    highlightJobs.set(job.id, job);
    job.start();

    return { ok: true, jobId: job.id, files: listing.files };
  });

  // Fire-and-forget cancel - the batch's own onProgress path handles the
  // resulting file-error/cleanup for the in-flight file (see HighlightBatchJob).
  ipcMain.on('highlights:cancel', (_event, jobId) => {
    const job = highlightJobs.get(jobId);
    if (job) job.cancel();
  });

  // Scratchpad: reads and writes the local notepad (validated in scratchpad.js).
  ipcMain.handle('scratchpad:read', () => readScratchpad());
  ipcMain.handle('scratchpad:write', (_event, text) => writeScratchpad(text));

  // Export the active tab's transcript to a Markdown file. PASSIVE OBSERVER:
  // the transcript is already on disk (the watcher tails it); this only reads
  // it, renders with sessionExport.js, and writes the ONE .md the user picks
  // in the save dialog. No PTY writes, no model calls.
  ipcMain.handle('session:export', async (_event, sessionId) => {
    const session =
      (sessionId && sessions.get(sessionId)) ||
      (activeSessionId && sessions.get(activeSessionId)) ||
      null;
    if (!session) return { ok: false, reason: 'no-session' };

    // The watcher pins the file; before its first tick, fall back to the
    // deterministic <cwd-dir>/<uuid>.jsonl path (same naming observer.js uses).
    let file =
      (session.watcher && (session.watcher.pinned || session.watcher.currentFile)) || null;
    if (!file && session.transcriptId && session.cwd) {
      file = path.join(
        os.homedir(),
        '.claude',
        'projects',
        encodeProjectDir(session.cwd),
        `${session.transcriptId}.jsonl`,
      );
    }

    // Guard: only ever read from under ~/.claude/projects.
    const projectsRoot = path.join(os.homedir(), '.claude', 'projects');
    if (!file || !path.resolve(file).startsWith(path.resolve(projectsRoot) + path.sep)) {
      return { ok: false, reason: 'no-transcript' };
    }

    let jsonl;
    try {
      if (fs.statSync(file).size > 50 * 1024 * 1024) return { ok: false, reason: 'too-large' };
      jsonl = fs.readFileSync(file, 'utf8');
    } catch {
      return { ok: false, reason: 'no-transcript' };
    }

    const project = (session.cwd || '').split(/[\\/]+/).filter(Boolean).pop() || 'session';
    const md = transcriptToMarkdown(jsonl, {
      cwd: session.cwd,
      // The watcher's id follows /clear; transcriptId is only the launch id.
      sessionId: (session.watcher && session.watcher.sessionUuid) || session.transcriptId || undefined,
      project,
    });

    const d = new Date();
    const p2 = (n) => String(n).padStart(2, '0');
    const stamp = `${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}-${p2(d.getHours())}${p2(d.getMinutes())}`;
    const { canceled, filePath } = await dialog.showSaveDialog(mainWindow, {
      title: 'Export session to Markdown',
      defaultPath: path.join(app.getPath('documents'), `LunaCore-${project}-${stamp}.md`),
      filters: [{ name: 'Markdown', extensions: ['md'] }],
    });
    if (canceled || !filePath) return { ok: false, reason: 'canceled' };

    try {
      fs.writeFileSync(filePath, md, 'utf8');
    } catch {
      return { ok: false, reason: 'write-failed' };
    }
    return { ok: true, path: filePath };
  });

  // Clipboard history. `enabled` is the switch the widget shows: it flips the
  // persisted pref AND starts/stops the real watcher, so "off" means LunaCore
  // is not reading the clipboard rather than merely not displaying it.
  ipcMain.handle('clipboard:state', () => ({
    enabled: readUiPrefs().clipboardEnabled,
    entries: clipboardWatcher ? clipboardWatcher.current() : readHistory(),
  }));
  ipcMain.handle('clipboard:enable', (_event, enabled) => {
    const on = enabled === true;
    writeUiPrefs({ clipboardEnabled: on });
    if (on) startClipboardWatcher();
    else stopClipboardWatcher();
    return { enabled: on, entries: clipboardWatcher ? clipboardWatcher.current() : readHistory() };
  });
  // Copying a stored clip back to the system clipboard. Writing (not reading)
  // is unconditional: it is the user pressing a button, not a background watch.
  ipcMain.handle('clipboard:copy', (_event, text) => {
    if (typeof text !== 'string' || !text) return false;
    clipboard.writeText(text);
    return true;
  });
  ipcMain.handle('clipboard:remove', (_event, text) => {
    const next = removeEntry(clipboardWatcher ? clipboardWatcher.current() : readHistory(), text);
    if (clipboardWatcher) return clipboardWatcher.setList(next);
    // Watcher off: the history is frozen but still readable/deletable, so the
    // edit goes straight to the file rather than being silently dropped.
    writeHistory(next);
    return next;
  });
  ipcMain.handle('clipboard:clear', () => {
    if (clipboardWatcher) return clipboardWatcher.setList([]);
    clearHistory();
    return [];
  });

  // MCP health. The scan streams every transcript on disk, so it is only ever
  // run on request - never on a timer, and never at boot.
  ipcMain.handle('mcp:health', () => getMcpHealth());
  // Probing spawns a real server, so the renderer may only name one: it sends a
  // NAME, and the spec that gets executed is looked up from the config we read
  // ourselves. A path or argv arriving from the renderer is never run.
  ipcMain.handle('mcp:probe', async (_event, name) => {
    if (typeof name !== 'string' || !name) return { ok: false, reason: 'badName', tools: null, ms: 0 };
    const { servers } = await getMcpHealth();
    const server = servers.find((s) => s.name === name);
    if (!server) return { ok: false, reason: 'unknown', tools: null, ms: 0 };
    return probeServer(server);
  });

  // Diagnostics tile: gather the three live inputs and run them through the pure
  // core (src/diagnostics.js). Each summarizer is wrapped on its own, so one
  // throwing check degrades to an 'unknown' row rather than failing the whole
  // report. The MCP scan is the only slow input and is memoized for the session
  // (mcpHealthCached); { rescan: true } from the tile's refresh re-mines it.
  ipcMain.handle('diag:report', async (_event, opts) => {
    const rescan = Boolean(opts && opts.rescan === true);
    const safeRow = (id, produce) => {
      try {
        const row = produce();
        return row && row.id ? row : { id, status: 'unknown', detailKey: 'diag.unknown' };
      } catch {
        return { id, status: 'unknown', detailKey: 'diag.unknown' };
      }
    };

    let mcpHealth = null;
    try {
      mcpHealth = await mcpHealthCached(rescan);
    } catch {
      mcpHealth = null; // summarizeMcp turns a null into an 'unknown' row
    }

    const rows = [
      safeRow('sound', () =>
        diagnostics.summarizeSound(soundManager ? soundManager.getStatus() : { reason: 'starting' })
      ),
      safeRow('claude', () => diagnostics.summarizeClaude(claudeStatus())),
      safeRow('mcp', () => diagnostics.summarizeMcp(mcpHealth)),
    ];
    return { rows, ...diagnostics.rollup(rows) };
  });

  // Git station: read + fetch. No pull, commit or push by design - see the
  // header of src/gitstation.js.
  // Each refresh / fetch also puts the `repos` snapshot (never throws).
  ipcMain.handle('git:list', () => readAllRepos().then(snapshotPuts.repos.after));
  ipcMain.handle('git:fetch', (_event, dir) =>
    typeof dir === 'string' && dir
      ? fetchRepo(dir).finally(() => void snapshotPuts.repos.refresh())
      : Promise.resolve({ ok: false, error: 'badPath', repo: null })
  );
  ipcMain.handle('git:scan', () => scanForRepos());

  // Ctrl+G quick-menu (modules/gitquick.js): commit/push/fetch/status on the
  // ACTIVE TAB'S OWN repo, resolved server-side via resolveSession() - same
  // fallback-to-active-tab rule todo:read/todo:write use just below.
  // Deliberately separate from git:list/git:fetch/git:scan above: those stay
  // read+fetch-only by design (see gitstation.js's header); this path exists
  // because Mati wants commit/push to work even when Claude Code itself is
  // out of tokens, reached only via an explicit keystroke + typed message,
  // never a click.
  ipcMain.handle('git:quickAction', async (_event, payload) => {
    const { sessionId, action, message } = payload || {};
    const session = resolveSession(sessionId);
    const dir = session ? session.cwd : null;
    if (!dir) return { ok: false, error: 'noSession' };
    if (action === 'status') return { ok: true, repo: await readRepoStatus(dir) };
    if (action === 'fetch') return fetchDir(dir);
    if (action === 'commit') return commitAll(dir, String(message || '').slice(0, 500));
    if (action === 'push') return pushCurrent(dir);
    return { ok: false, error: 'badAction' };
  });

  // Pin-board todos: one list per project. `sessionId` names which tab's
  // project the call belongs to - resolveSession() falls back to the active
  // tab when it is missing, same as every other per-tab IPC handler here.
  // (List operations themselves are pure and live in the renderer widget.)
  ipcMain.handle('todo:read', (_event, sessionId) => {
    const session = resolveSession(sessionId);
    // Opening a list also pulls the other PCs' changes (todo:changed repaints).
    if (todoSync) todoSync.soon();
    // strict: rejecting keeps the widget's list; an empty answer would clear it.
    return readTodos(session ? session.projectId : null, { strict: true });
  });
  // The widget's read: the list with the project it belongs to, so the save names it.
  ipcMain.handle('todo:load', (_event, sessionId) => {
    const session = resolveSession(sessionId);
    if (todoSync) todoSync.soon();
    const projectId = (session && session.projectId) || null;
    return { projectId, items: readTodos(projectId, { strict: true }) };
  });
  ipcMain.handle('todo:write', (_event, list, sessionId, projectId) => {
    const session = resolveSession(sessionId);
    const current = (session && session.projectId) || null;
    // The tab may show another project by now; only a known one may be named.
    const target = projectId === undefined ? current : projectId;
    if (target !== null && target !== current && !projects.some((p) => p.id === target)) return false;
    const ok = writeTodos(target, list);
    if (ok && todoSync) todoSync.soon();
    return ok;
  });

  // God Mode v2 (src/orchestraIpc.js): every handler resolves its run here,
  // by a validated projectId or the active tab - never trusting the page.
  registerOrchestraIpc(ipcMain, {
    registry: orchestraRuns,
    projects: () => projects,
    activeProjectId: () => {
      const session = activeSession();
      return session ? session.projectId : null;
    },
    // A closed tab's id is refused, never redirected to the tab on screen.
    resolveSession: resolveTargetSession,
    repoFor: orchestraRepoFor,
    toolEnv: orchestraToolEnv,
    maxTodoItems: MAX_TODO_ITEMS,
    godModeBlock: (projectId) => lunaswork.godModeBlock(projectId),
    send,
    playCue,
    openExternal: (url) => shell.openExternal(url),
    openPath: (file) => shell.openPath(file),
    runsDir: () => path.join(userDir(), RUN_REPORT_DIR),
    readUiPrefs,
    writeUiPrefs,
    // The free topic planner runs on the plan profile (freellm-auto).
    planRunEnv: () => {
      const p = planProfileFrom(profiles);
      return p ? withClaudeOnPath(buildSessionEnv(process.env, p.env)) : null;
    },
    // The God Mode "Workers" pool menu (orchestra:poolOptions): agy families
    // from the live `agy models` list (an unlisted one comes back unavailable),
    // free profiles with a chain (coding or not - auto:easy never writes code).
    // Ids and names only.
    poolOptions: async () => {
      const offered = await agyModels.refresh({ minIntervalMs: AGY_MODELS_MIN_INTERVAL_MS });
      const providers = loadProviders().providers;
      const chains = loadChains();
      return poolOptions({
        agyList: offered,
        profiles,
        isFreeProfile: (p) => !!resolveProfileChain(p, providers, chains),
        isCodingProfile: (p) => isCodingProfile(p, providers, chains),
      });
    },
    // D1: the free BUILD planner runs on the coding profile (freellm-chain).
    freePlannerEnv: () => lunasworkFreeEnv(),
    // The agy planner (build and Plan only) runs on the Antigravity profile.
    agyPlannerEnv: () => lunasworkAgyEnv(),
    // F4a "Approve plan" (src/orchestraPlanApprove.js): merge + to-do import.
    approvePlan: planApprover,
  });

  // Finished-run actions (src/orchestraFinishIpc.js): ids are validated there.
  // Each run is found by its plan id in the per-project registry.
  orchestraFinishIpc.register(ipcMain, {
    runsDir: () => path.join(userDir(), RUN_REPORT_DIR),
    resendRunEmail: (planId) => {
      const hit = orchestraRuns.byPlanId(planId);
      return reportMail.runMail.resend(planId, hit ? hit.controller.emailSummary(planId) : null);
    },
    // The board's projectId on a resend must match the run's own project.
    planProject: (planId) => {
      const hit = orchestraRuns.byPlanId(planId);
      return hit ? hit.projectId : undefined;
    },
    projects: () => projects.map((p) => ({ id: p.id, path: p.path })),
    // The asking (already validated) project's own run; the IPC still checks
    // the target's project and folder match.
    releaseTarget: (projectId) => {
      const controller = orchestraRuns.get(projectId);
      return controller ? controller.releaseTarget() : null;
    },
    unreleasedCount: (repoPath) => unreleasedCount(repoPath, { env: orchestraToolEnv() }),
    cutRelease: runReleaseCut,
    releaseResult,
    recordRelease: (planId, result) => {
      const hit = orchestraRuns.byPlanId(planId);
      if (hit) hit.controller.recordRelease(planId, result);
    },
    appendReport: appendRunReport,
    // Pushing a tag and publishing installers: Mati confirms natively.
    confirmRelease: async ({ base, count }) => {
      if (!mainWindow || mainWindow.isDestroyed()) return false;
      const { response } = await dialog.showMessageBox(mainWindow, {
        type: 'warning',
        buttons: ['Release now', 'Cancel'],
        defaultId: 1,
        cancelId: 1,
        title: 'God Mode - release now',
        message: `Cut a new release from "${base}"${Number.isInteger(count) ? ` (${count} commits since the last tag)` : ''}?`,
        detail:
          'npm test, npm version bump, README release block, commit + tag, push of the base branch and the tag, npm run dist and a GitHub release with the installers. Refused on a dirty tree, red tests or no gh auth.',
      });
      return response === 0;
    },
  });

  // "Don't sleep" switch. The renderer only says on/off - the script path
  // comes from the local config, never from the page.
  ipcMain.handle('keepawake:get', () => keepAwake.status());
  ipcMain.handle('keepawake:set', (_event, on) => keepAwake.set(on === true));

  // Device panel: microphone mute. `action` is whitelisted inside devices.js
  // before it can reach a shell argv, same discipline media:command uses.
  ipcMain.handle('devices:mic', (_event, action) => micState(action));

  // D3. Answers "is Claude Code installed at all?" so the HUD can say so in
  // words instead of leaving a newcomer staring at `command not found`. Shares
  // its body with the diagnostics tile - see claudeStatus().
  ipcMain.handle('claude:status', () => claudeStatus());

  // The URL lives HERE, not in the renderer. openExternal on a renderer-supplied
  // string would be an open redirect straight into the user's browser; this way
  // the renderer can only ask for the one page we chose.
  ipcMain.on('claude:docs', () => {
    shell.openExternal('https://docs.claude.com/en/docs/claude-code/overview');
  });

  // Diagnostics tile's "Install mpv" action. Same hardcoded-URL reasoning as
  // claude:docs above: the renderer names an intent, never an address.
  ipcMain.on('diag:mpv-docs', () => {
    shell.openExternal('https://mpv.io/installation/');
  });

  // Clickable file:line links in the terminal. UNLIKE claude:docs /
  // update:open-releases above, this handler DOES take a renderer-supplied
  // string - so the §D4a compensating control applies (see src/editor.js):
  // the candidate is resolved against THIS session's own cwd and rejected if
  // it escapes it, then the editor is spawned with an args array + shell:false
  // (the raw string never reaches a shell). Zero tokens: no PTY write, no
  // network - just a detached child process.
  ipcMain.handle('editor:open', (_event, payload) => {
    const { sessionId, file, line, col } = payload || {};
    const session =
      typeof sessionId === 'string' && sessions.has(sessionId) ? sessions.get(sessionId) : null;
    if (!session) return { ok: false, reason: 'noSession' };

    const abs = resolveInRoot(session.cwd, typeof file === 'string' ? file : '');
    if (!abs) return { ok: false, reason: 'badPath' };

    const lineNum = Number.isFinite(line) && line > 0 ? Math.floor(line) : 1;
    const colNum = Number.isFinite(col) && col > 0 ? Math.floor(col) : null;

    const inv = buildEditorInvocation(loadEditorConfig(), { file: abs, line: lineNum, col: colNum });
    if (!inv) return { ok: false, reason: 'noEditor' };

    // VS Code ships as `code.cmd` on Windows; a bare "code" with shell:false
    // resolves via CreateProcess, which appends ".exe" but never ".cmd". So on
    // win32, for a bare (no-extension, non-absolute) command, try the ".cmd"
    // form first and fall back to the bare name on ENOENT (covers e.g. an .exe
    // editor on PATH).
    const wantsCmdSuffix =
      IS_WINDOWS && !path.isAbsolute(inv.cmd) && !path.extname(inv.cmd);
    const opts = { cwd: session.cwd, shell: false, detached: true, stdio: 'ignore', windowsHide: true };

    const launch = (cmd, allowRetry) => {
      try {
        const child = spawn(cmd, inv.args, opts);
        child.on('error', (err) => {
          if (allowRetry && err && err.code === 'ENOENT') {
            launch(inv.cmd, false);
          } else {
            console.error('[editor:open] spawn failed:', err && err.message);
          }
        });
        child.unref();
      } catch (err) {
        console.error('[editor:open] spawn threw:', err && err.message);
      }
    };
    launch(wantsCmdSuffix ? inv.cmd + '.cmd' : inv.cmd, wantsCmdSuffix);

    return { ok: true };
  });

  // Themes: list of available themes (CSS tokens + xterm colors).
  ipcMain.handle('themes:list', () => loadThemes());

  // C1: layout presets (grid + widget-to-region assignment).
  // v0.10 4.2: the user's saved layouts are merged in here rather than in the
  // renderer, so a custom layout is validated by the same normalizeLayout() as
  // a shipped preset instead of by a second copy of those rules that would have
  // to be kept in step with it.
  ipcMain.handle('layouts:list', () => loadLayouts(readUiPrefs().customLayouts));

  // UI preferences: reads {theme, lang} and writes a partial update (returns the new state).
  ipcMain.handle('ui:get', () => readUiPrefs());
  // The agy worker-model choices, read live when a picker opens: [{id, name}],
  // plain 'agy' first. Takes no payload; ids come from main's own `agy models` call.
  ipcMain.handle('agy:models', async () => {
    // A picker focused again and again within the interval is answered from the cache.
    await agyModels.refresh({ minIntervalMs: AGY_MODELS_MIN_INTERVAL_MS });
    return { choices: agyModels.choices() };
  });
  ipcMain.handle('ui:set', async (_event, partial) => {
    // "Apply Supabase actions: automatic" changes a live project with no
    // question after each merge: only Mati turns it on, natively.
    if (partial && typeof partial === 'object' && partial.orchestraSupabaseApply === 'automatic' && readUiPrefs().orchestraSupabaseApply !== 'automatic') {
      if (!(await confirmSupabaseAutomatic())) {
        const { orchestraSupabaseApply: _refused, ...rest } = partial;
        partial = rest;
      }
    }
    // God Mode worker allow rules only GROW through orchestra:allow (evidence
    // from a stalled prompt); from here the renderer may only remove some.
    if (partial && typeof partial === 'object' && 'orchestraAllowedTools' in partial) {
      const current = new Set(readUiPrefs().orchestraAllowedTools || []);
      const asked = Array.isArray(partial.orchestraAllowedTools) ? partial.orchestraAllowedTools : null;
      if (!asked || !asked.every((r) => current.has(r))) {
        partial = { ...partial };
        delete partial.orchestraAllowedTools;
      }
    }
    // The Getting started record is main's (welcome:dismiss), and the PWA
    // address goes only through setup:set-pwa-url - setup:open opens it.
    if (partial && typeof partial === 'object' && ['welcomeSeen', 'welcomeChecked', 'pwaUrl'].some((k) => k in partial)) {
      const { welcomeSeen: _seen, welcomeChecked: _checked, pwaUrl: _pwa, ...rest } = partial;
      partial = rest;
    }
    const next = writeUiPrefs(partial);
    // The synced hub Settings (src/hubprefsync.js) travel to the other PCs soon.
    if (next && configSync && require('./hubprefsync').touchesSyncedPrefs(partial)) configSync.soon();
    // Sound prefs take effect immediately, no restart - same live-apply as
    // theme/lang. soundManager may still be null if this fires before
    // app.whenReady()'s init line runs.
    if (next && soundManager) {
      soundManager.setEnabled(next.soundEnabled);
      soundManager.setVolume(next.soundVolume);
    }
    // Live, on the existing window: setBackgroundMaterial() does NOT recreate
    // it, so open tabs keep their scrollback and their ptys stay connected.
    // That is the whole reason this could be a dropdown instead of a restart.
    if (next && mainWindow && !mainWindow.isDestroyed()) {
      try {
        mainWindow.setBackgroundMaterial(next.windowMaterial);
      } catch {
        /* not Win11, or an Electron that predates the API - stays opaque */
      }
    }
    if (next) feedGate.hold('media', next.voiceDuckingEnabled === true);
    if (next && narrationManager) {
      narrationManager.setEnabled(next.soundEnabled);
      narrationManager.setVolume(next.soundVolume);
    }
    return next;
  });

  // Terminal Appearance Customizer §2: background image. The renderer's CSP
  // only allows 'self'/data: for img-src, so a raw file path could never be
  // used as a CSS background-image - this reads the file HERE and hands back
  // a data: URI. Capped at 4MB source size so ui.local.json (which stores the
  // encoded result directly, same as every other pref) doesn't balloon.
  const BG_IMAGE_MAX_BYTES = 4 * 1024 * 1024;
  const BG_IMAGE_MIME = {
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
  };
  ipcMain.handle('termcustom:pickBgImage', async () => {
    const result = await dialog.showOpenDialog(mainWindow, {
      title: 'Choose terminal background image',
      filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp'] }],
      properties: ['openFile'],
    });
    if (result.canceled || !result.filePaths[0]) return null;

    const filePath = result.filePaths[0];
    const mime = BG_IMAGE_MIME[path.extname(filePath).toLowerCase()];
    if (!mime) return { error: 'unsupported' };
    if (fs.statSync(filePath).size > BG_IMAGE_MAX_BYTES) return { error: 'tooLarge' };

    const dataUrl = `data:${mime};base64,${fs.readFileSync(filePath).toString('base64')}`;
    return { dataUrl };
  });

  // Sound feedback: renderer never touches mpv directly (contextIsolation).
  // Missing key, disabled entry, or missing asset file all resolve to null in
  // resolveSoundFile() - a silent no-op, matching soundManager's own
  // degrade-gracefully rule for a missing mpv.
  ipcMain.on('sound:play', (_event, payload) => {
    if (!soundManager || !payload || typeof payload.key !== 'string') return;
    if (payload.key.startsWith('voice.') && readUiPrefs().voiceEnabled === false) return;
    const resolved = resolveSoundFile(payload.key);
    if (resolved) soundManager.play(resolved.path);
  });

  // keysynth.js's sample engine needs the raw bytes of assets/keysounds/*
  // to decode+slice in the renderer - the renderer's CSP has connect-src
  // 'none' (D4, index.html: "the renderer... structurally cannot" reach the
  // network), so fetch() of even a local file:// asset is blocked. This
  // stays consistent with that invariant: the main process (not subject to
  // renderer CSP) reads the file and hands the bytes over via IPC, the same
  // shape sound:play already uses for mpv assets. path.basename() strips any
  // directory component the renderer might send, so this can only ever read
  // inside assets/keysounds/.
  ipcMain.handle('keysynth:read', async (_event, name) => {
    if (typeof name !== 'string') return null;
    const file = path.join(__dirname, '..', 'assets', 'keysounds', path.basename(name));
    try {
      return await fs.promises.readFile(file);
    } catch {
      return null;
    }
  });

  // Usage limits: forced read (refresh button). When disabled - return an
  // 'off' state; when the watcher is running - refresh it (it will emit
  // usage:update), and separately return a fresh read for the call itself.
  ipcMain.handle('usage:refresh', async () => {
    if (!ENABLE_USAGE_METER) return { error: 'off' };
    if (usageWatcher) usageWatcher.refresh();
    return fetchUsage();
  });

  // ---- D5: updates ------------------------------------------------------

  // State replay. The widget mounts later than the network response arrives,
  // so without this channel it would show 'idle' until the next change.
  ipcMain.handle('update:status', () => ({ ...updateState, version: app.getVersion() }));

  // Manual check (refresh button).
  ipcMain.on('update:check', () => checkForUpdate());

  // The user's consent to download. This is the ONLY place anything is
  // downloaded from - autoDownload stays false.
  ipcMain.on('update:download', () => {
    const support = supportsUpdates(updateEnv());
    if (!ENABLE_AUTO_UPDATE || !support.supported) return;

    setUpdateState({ state: 'downloading', percent: 0, error: null });
    try {
      Promise.resolve(getAutoUpdater().downloadUpdate()).catch((err) => {
        setUpdateState({ state: 'error', error: errorText(err) });
      });
    } catch (err) {
      setUpdateState({ state: 'error', error: errorText(err) });
    }
  });

  // Consent to restart and install. Only here does anything on disk actually change.
  ipcMain.on('update:install', () => {
    if (updateState.state !== 'ready') return;
    try {
      // isSilent=false: the installer must be visible. The binary is unsigned,
      // so SmartScreen may appear - a silent install would leave the user
      // facing an unexplained system window.
      getAutoUpdater().quitAndInstall(false, true);
    } catch (err) {
      setUpdateState({ state: 'error', error: errorText(err) });
    }
  });

  // Release page. The address is built HERE, never comes from the renderer:
  // shell.openExternal on a UI string would be an open redirect straight into
  // the user's browser (the same rule as the docs link).
  ipcMain.on('update:open-releases', () => {
    const version = updateState.info && updateState.info.version;
    shell.openExternal(version ? releaseUrl(version) : releasesUrl());
  });
}

// ---- App lifecycle ---------------------------------------------------

app.whenReady().then(() => {
  // Before anything writes a *.local.json: tells a clean profile (show the
  // Getting started guide) from an existing user (src/welcome.js).
  captureFirstStart();
  registerIpc();
  createWindow();
  startActiveProjects(); // sets cwd before the first session starts
  // Only with an agy profile: nobody else can run an agy worker.
  setTimeout(() => {
    if (agyProfileId(profiles)) agyModels.ensure();
  }, AGY_MODELS_WARMUP_MS).unref();
  todoSync = startTodoSync({
    getProjects: () => projects,
    onChanged: (ids) => ids.forEach((projectId) => send('todo:changed', { projectId })),
    cloud,
  });
  configSync = startConfigSync({
    cloud,
    onChanged: (names) => {
      if (names.includes('projects')) reloadProjects();
      // Another PC's check-in / habits / goals / score settings: the renderer reloads those parts.
      const parts = lifeParts(names);
      if (parts.length) send('life:changed', { parts });
      if (names.includes('hubprefs')) send('hub:prefsChanged', {});
      // Another PC switched a memory type's auto-accept: the memory window repaints.
      if (names.includes('memory-autoaccept')) send('memory:changed', {});
    },
    extraProviders: hubApi ? [hubApi.doneProvider, hubApi.seenProvider, hubApi.prefsProvider] : [],
  });
  memorySync = startMemory({
    cloud,
    machine: machineName(os.hostname()),
    configDir: userDir(),
    // Another PC's memories or inbox decisions arrived: an open inbox repaints.
    onChanged: () => send('memory:changed', {}),
    // This PC's rejections, disputes and reads go out as its _signals unit (src/memorysignals.js).
    log: memoryLogOf(),
  });
  // A --luna-probe instance shares userData with the live LunaCore - often the
  // very one running the God Mode self-check that started it. Resuming the
  // stored run there would drive the live run from a second process, and the
  // scheduled catch-ups (weekly review, brief, nightly mail) would spend model
  // calls and outlive app.quit(), so the probe never exits. Neither belongs in
  // a widget check.
  const probing = process.argv.includes('--luna-probe');
  // God Mode v2: bring back every project's stored run (held - nothing
  // launches until Approve/Retry) and start the worker-time watchdog. After
  // the projects load: a restored run must belong to one of them. The
  // single-run file older builds wrote moves to the per-project layout first.
  // Memory capture spends a small-model call per finished session: not in a probe.
  if (!probing) {
    // Lean: no tools, no settings, no MCP servers. The digest goes in through stdin.
    const runMemoryExtractor = ({ prompt }) =>
      runMemoryJob({
        prompt,
        model: 'haiku',
        lean: true,
        stdin: true,
        env: withClaudeOnPath(buildSessionEnv(process.env, {})),
        timeoutMs: MEMORY_EXTRACT_TIMEOUT_MS,
      });
    const onMemorySaved = () => {
      if (memorySync) memorySync.soon();
      send('memory:changed', {});
    };
    memoryCapture = createCapture({
      configDir: userDir(),
      machine: machineName(os.hostname()),
      run: runMemoryExtractor,
      live: () => [...sessions.values()].map(captureSourceOf).filter(Boolean),
      log: memoryLogOf(),
      onSaved: onMemorySaved,
    });
    memoryCapture.start();
    memoryRunCapture = createRunCapture({
      configDir: userDir(),
      machine: machineName(os.hostname()),
      run: runMemoryExtractor,
      projectOf: (repoPath) => memoryRepoKeys.resolve(repoPath).key,
      log: memoryLogOf(),
      onSaved: onMemorySaved,
      // Memories the run made obsolete went on the review list (a log line only: nothing to sync).
      onDisputed: () => send('memory:changed', {}),
    });
    // Opt-in God Mode post-run handback scanner (src/orchestraHandbackScan.js).
    handbackScanner = createHandbackScanner({
      configDir: userDir(),
      run: runMemoryExtractor,
      readTodos,
      writeTodos,
      ledger: followupLedger,
      onTodosChanged: (projectId) => {
        send('todo:changed', { projectId });
        if (todoSync) todoSync.soon();
      },
      log: (line) => console.error(line),
    });
    // An unused memory loses usefulness and moves to the archive at zero (src/memorydecay.js).
    memoryDecay = createMemoryDecay({
      dir: () => memoryPaths(userDir()).dir,
      onChanged: () => {
        if (memorySync) memorySync.soon();
        send('memory:changed', {});
      },
    });
    memoryDecay.start();
    if (memoryConsolidateSchedule) memoryConsolidateSchedule.start();
    if (memoryJudgeSchedule) memoryJudgeSchedule.start();
  }
  if (!probing) {
    orchestraStore.migrateLegacy((raw) => legacyRunProject(orchestraCtx, raw));
    orchestraRuns.restoreAll(orchestraStore.listStored());
    // Once per start: settled runs older than a day get the post-merge cleanup
    // again. The ledger holds every project's; a restored landed run joins it.
    const landed = orchestraRuns
      .entries()
      .map(({ controller }) => controller.landedRun())
      .find(Boolean);
    orchestraPostMerge.sweepAtStart(landed || null).catch((err) => console.error('[orchestra] start-up sweep failed:', err && err.message));
    // Run emails left pending (Gmail was not connected, rate-limited): once, after the restore.
    reportMail.runMail.flush().catch((err) => console.error('[orchestra] pending run emails failed:', err && err.message));
  }
  // Luna's Work decision queue: pending decisions to the phone snapshot,
  // answers back from the `todos` cloud scope. Wired before resume() so a
  // resumed run's decisions are published at once.
  const lunasworkSync = wireDecisionSync({
    controller: lunaswork,
    cloud,
    putDecisions: (list) => {
      lunasworkDecisionList = Array.isArray(list) ? list : [];
      return publishDecisions();
    },
    // B17: the run's feedback (per-item status) out, phone feedback back in.
    putFeedback: (section) => snapshotPuts.godmode.feedback(section),
    // LW 2.17b: the run snapshot (status, scores, tokens, thumbnails), throttled.
    putLunasWork: (snap) => snapshotPuts.godmode.lunaswork(snap),
    // LW 2.27: the phone's questions in, checked and rate-limited here.
    ask: lunasworkAsk,
    // B16: the project queue out (labels only), on every event and panel edit.
    readQueue: () => phoneQueue(lunasworkQueue.read(), (id) => projects.some((p) => p.id === id)),
    putQueue: (list) => snapshotPuts.godmode.queue(list),
    log: (line) => console.error(line),
  });
  lunasworkPublish = () => lunasworkSync.publish();
  // God Mode's own questions (apply Supabase actions): the phone's answers too.
  if (cloud) cloud.onPulled((scope) => scope === 'todos' && orchestraAsk.pullAnswers(cloud));
  // The stored answers, so the phone sees them after a restart too.
  snapshotPuts.godmode.asks(lunasworkAsk.section());
  // LW 3.28b: client feedback from the staging widget into the run (author client).
  startClientFeedbackPoll({ controller: lunaswork, widget: lunasworkWidget, log: (line) => console.error(line) });
  // Luna's Work: a run the previous LunaCore left goes on from its phase.
  // The machine guard follows it (attached first, so it sees the resume).
  if (!probing) {
    lunasworkMachine.attach();
    // The tab profiles first: a resumed build checks for a real Claude profile at once.
    loadActiveProfile();
    lunaswork.resume();
    lunasworkMachine.reconcile();
  }
  // B16: the queue to the phone once at start, not only on the next event.
  lunasworkPublish();
  setInterval(() => orchestraRuns.tick(), ORCHESTRA_TICK_MS).unref();
  // Back from sleep: re-arm or resume a paused run, drop the wake task.
  powerMonitor.on('resume', () => orchestraRuns.onSystemResume());
  powerMonitor.on('suspend', () => orchestraRuns.onSystemSuspend());
  orchestraBattery.start();
  setInterval(() => statusBoard.tick(), STATUS_TICK_MS).unref();
  // Before the first tab: what was open last run becomes the Resume offer.
  tabResume.load();
  tabResumeLoaded = true;
  setInterval(saveOpenTabs, TAB_RESUME_SAVE_MS).unref(); // also catches /clear (a new conversation id)
  startActiveProfile(); // opens the first tab (with its watcher)
  startPortWatcher();
  startUsageWatcher();
  if (!probing) {
    reportMail.nightly.start();
    if (weeklyReview) weeklyReview.start();
    // The weekly brief: once per ISO week, on the first launch Monday or later.
    if (missionBrief) missionBrief.start();
  }
  startTelemetryWatcher();
  startMediaWatcher();
  // Only if the user has previously opted in - the pref defaults to false, so
  // a fresh install starts with nothing watching the clipboard.
  if (readUiPrefs().clipboardEnabled) startClipboardWatcher();
  // Sound feedback: volume/enabled come from the persisted prefs (Appearance
  // panel); readUiPrefs() already falls back to SoundManager-matching
  // defaults (volume 70, enabled true) if ui.local.json predates these keys.
  soundManager = new SoundManager({ volume: readUiPrefs().soundVolume });
  soundManager.setEnabled(readUiPrefs().soundEnabled !== false);
  soundManager.start();
  // Voice ducking: auto-pause the now-playing media while the read-aloud
  // narration speaks, resume when it goes idle. Narration channel only; the
  // toggle (voiceDuckingEnabled) defaults off. See src/voiceduck.js.
  voiceDuck = createVoiceDuck({
    platform: process.platform,
    isEnabled: () => readUiPrefs().voiceDuckingEnabled === true,
    isMediaPlaying: () => {
      const m = mediaSampler && mediaSampler.current();
      return !!(m && m.isPlaying);
    },
    pauseMedia: () => sendTransportCommand('pause').catch(() => {}),
    resumeMedia: () => sendTransportCommand('play').catch(() => {}),
  });
  // §11.2 narration channel - own mpv instance/pipe, same enabled/volume as
  // the SFX channel; whether it actually SPEAKS on a given turn is decided
  // per-turn in maybeReadOutputAloud() via soundReadOutputEnabled.
  // onBusyChange rides mpv's own start-file/end-file events (SoundManager),
  // giving voiceDuck a real "narration is / isn't playing" edge to act on.
  narrationManager = new SoundManager({
    volume: readUiPrefs().soundVolume,
    channel: 'voice',
    onBusyChange: (busy) => {
      if (voiceDuck) voiceDuck.onVoiceActive(busy);
    },
  });
  narrationManager.setEnabled(readUiPrefs().soundEnabled !== false);
  narrationManager.start();
  // Startup greeting (DONE_SOUNDS_IMPLEMENTATION_PLAN.md §3) - delayed
  // so it fires after the mpv IPC socket is actually up (see
  // STARTUP_GREETING_DELAY_MS above); play() is a silent no-op if mpv never
  // came up or the user disabled sound in the meantime.
  setTimeout(() => {
    if (!soundManager || readUiPrefs().voiceEnabled === false) return;
    const resolved = resolveSoundFile('voice.welcome');
    if (resolved) soundManager.play(resolved.path);
  }, STARTUP_GREETING_DELAY_MS);
  // D5. One HTTPS request at startup, downloads nothing. Fired after
  // createWindow(), so the HUD has time to paint; the request itself is
  // asynchronous anyway and doesn't block the event loop.
  startUpdateCheck();
  // A5: the skill scan (7A) is now async (fs.promises) and doesn't block the
  // event loop, so it no longer needs to be delayed behind the window - the
  // earlier it starts, the better the odds the cache is ready before the
  // skills widget asks for it.
  loadSkills();

  app.on('activate', () => {
    // macOS: recreate the window after a Dock click, if all were closed.
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
      if (sessions.size === 0) startActiveProfile();
    }
  });
});

/**
 * Stops all system-widget timers and child processes (caffeinate, say, afplay,
 * mpv, volume ducking, GPU/media samplers). Idempotent so both `before-quit`
 * (macOS Cmd+Q) and `window-all-closed` can call it safely.
 */
function stopSystemWidgets() {
  feedGate.close();
  if (pollWorker) pollWorker.stop();
  if (gpuSampler) {
    gpuSampler.stop();
    gpuSampler = null;
  }
  if (mediaSampler) {
    mediaSampler.stop();
    mediaSampler = null;
  }
  stopAllTts();
  if (soundManager) {
    soundManager.stop();
    soundManager = null;
  }
  // Detach voiceDuck before stopping narrationManager so narrationManager's
  // onBusyChange(false) callback cannot trigger an async restore and clear
  // pausedByUs before restoreSync() restores macOS output volume synchronously.
  const pendingVoiceDuck = voiceDuck;
  voiceDuck = null;
  if (narrationManager) {
    narrationManager.stop();
    narrationManager = null;
  }
  // If we quit mid-narration with media paused or macOS output volume ducked,
  // restore synchronously on macOS and best-effort resume on Windows.
  if (pendingVoiceDuck) {
    pendingVoiceDuck.restoreSync();
    pendingVoiceDuck.onVoiceActive(false);
  }
  // Kill the keep-awake script or caffeinate / release powerSaveBlocker so
  // closing LunaCore never leaves the machine pinned awake.
  keepAwake.stopSync();
}

// macOS Cmd+Q fires `before-quit` directly (often before or without
// `window-all-closed`), so system-widget cleanup must run here too.
app.on('before-quit', () => {
  stopSystemWidgets();
});

app.on('window-all-closed', () => {
  // Every tab has its own process and its own watcher - clean up all of them.
  for (const session of sessions.values()) {
    // The ledger is a file: these sessions are captured on the next start.
    trackForCapture(session);
    teardownSession(session);
    removeSessionConfig(userDir(), session.id);
    removeRecallHook(userDir(), session.id);
    removeCard(userDir(), session.id);
  }
  // Every agy entry this run wrote leaves agy's config with the app.
  agyIntake.unregisterAll();
  if (memoryCapture) memoryCapture.stop();
  if (memoryDecay) memoryDecay.stop();
  if (memoryConsolidateSchedule) memoryConsolidateSchedule.stop();
  if (memoryJudgeSchedule) memoryJudgeSchedule.stop();
  intakeServer.stop().catch(() => {});
  if (memoryReader) memoryReader.close();
  sessions.clear();
  activeSessionId = null;

  if (portWatcher) {
    portWatcher.stop();
    portWatcher = null;
  }
  if (usageWatcher) {
    usageWatcher.stop();
    usageWatcher = null;
  }
  if (usageSnapshotTimer) {
    clearInterval(usageSnapshotTimer);
    usageSnapshotTimer = null;
  }
  if (telemetryWatcher) {
    telemetryWatcher.stop();
    telemetryWatcher = null;
  }
  stopClipboardWatcher();
  stopSystemWidgets();
  // Release the sleep blocker and stop the backend watchdog.
  overnight.stop();
  // Luna's Work: stop the app under test; the run itself stays saved.
  lunaswork.dispose().catch(() => {});
  // Its timers only: the watchdog task and the update pause stay for the restart.
  lunasworkMachine.dispose();
  // LM Studio shims: close their loopback listeners and any open streams.
  stopAllShims().catch(() => {});
  stopAllFallbackProxies().catch(() => {});
  // Best-effort: never blocks shutdown, and only ever stops a CCR gateway
  // this process started itself (src/ccrcontrol.js).
  ccrControl.shutdown();
  if (process.platform !== 'darwin') app.quit();
});
