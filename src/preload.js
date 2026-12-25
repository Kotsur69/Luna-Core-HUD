// ============================================================================
// LunaCore - preload (secure IPC bridge)
// ----------------------------------------------------------------------------
// Runs in an isolated context between the main process and the renderer.
// Exposes to the page ONLY a narrow, explicit `window.lunacore` API - the
// renderer gets no direct access to Node.js or ipcRenderer.
// ============================================================================

const { contextBridge, ipcRenderer } = require('electron');

// God Mode runs one plan per project (src/orchestraIpc.js): the optional
// projectId of an orchestra call crosses only as a string, or as null for the
// run of a tab with no project (orchestra:list reports it so); anything else
// is dropped and main falls back to the active tab's run. Main validates it.
const isScope = (projectId) => typeof projectId === 'string' || projectId === null;
const orchestraScope = (projectId) => (isScope(projectId) ? { projectId } : undefined);
const withProject = (payload, projectId) => (isScope(projectId) ? { ...payload, projectId } : payload);
// A payload object whose own projectId is re-checked like the argument form.
const scopedPayload = (payload) => {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return payload;
  const { projectId, ...rest } = payload;
  return withProject(rest, projectId);
};

contextBridge.exposeInMainWorld('lunacore', {
  /** Host OS platform ('win32' | 'darwin' | 'linux'), read-only string for UI adaptation. */
  platform: process.platform,

  // --- PASSIVE OBSERVER: PTY stdout stream -> renderer ---
  // NOTE: since the tabs version, every event carries a sessionId. The renderer
  // keeps a separate xterm buffer per tab, so it needs to know whose data this
  // is - otherwise a background session's output would spill into the terminal
  // you're looking at.
  /** A chunk of terminal data: ({ sessionId, data }). */
  onData: (callback) => {
    ipcRenderer.on('pty:data', (_event, payload) => callback(payload));
  },
  /** A given tab's PTY process exiting: ({ sessionId, code }). */
  onExit: (callback) => {
    ipcRenderer.on('pty:exit', (_event, payload) => callback(payload));
  },

  // --- PASSIVE OBSERVER: Phase 3 metrics (read-only) ---
  /** Context-window metrics: ({ sessionId, metrics: {tokens,limit,percent} }). */
  onContext: (callback) => {
    ipcRenderer.on('metrics:context', (_event, payload) => callback(payload));
  },
  /** Skill Tracker tiles to light up: ({ sessionId, tiles: ["Shell",...] }). */
  onTools: (callback) => {
    ipcRenderer.on('metrics:tools', (_event, payload) => callback(payload));
  },
  /** §6.1: a completed turn: ({ sessionId, turn: {startedAt,endedAt,text} }). */
  onTurnEnd: (callback) => {
    ipcRenderer.on('metrics:turnend', (_event, payload) => callback(payload));
  },
  /** docs/done_docs/DONE_MCP_DEBUGGER_PLAN.md: an MCP call start/end: ({ sessionId, events }). */
  onMcp: (callback) => {
    ipcRenderer.on('metrics:mcp', (_event, payload) => callback(payload));
  },
  /** Active-Files Heatmap's git-sourced signal (src/gitfiles.js): files git
   *  sees as changed that the transcript path missed (Bash/PowerShell writes).
   *  ({ sessionId, files: [{file, added, removed}] }). */
  onGitFiles: (callback) => {
    ipcRenderer.on('metrics:gitfiles', (_event, payload) => callback(payload));
  },
  /** The latest snapshot of OS processes under each tab (src/sessionProcs.js), read-only:
   *  ({ ok, snapshot: { at, sessions: { [sessionId]: [{pid, ppid, name, label, ports}] } } | null }). */
  getSessionProcs: () => ipcRenderer.invoke('sessionprocs:get'),
  /** Receives those snapshots while subscribed; main polls only while someone is.
   *  Call on show; call the returned function on hide. */
  subscribeSessionProcs: (callback) => {
    if (typeof callback !== 'function') return () => {};
    let active = true;
    const listener = (_event, payload) => {
      if (active) callback(payload);
    };
    ipcRenderer.on('sessionprocs:update', listener);
    ipcRenderer.invoke('sessionprocs:subscribe')
      .then((res) => {
        if (active && res && res.ok && res.snapshot) callback(res.snapshot);
      })
      .catch((err) => console.warn('[sessionprocs] subscribe failed:', err && err.message));
    return () => {
      if (!active) return;
      active = false;
      ipcRenderer.removeListener('sessionprocs:update', listener);
      ipcRenderer.invoke('sessionprocs:unsubscribe')
        .catch((err) => console.warn('[sessionprocs] unsubscribe failed:', err && err.message));
    };
  },

  // --- Tabs (multi-session) ---
  /** Fetches { sessions: [{id,profileId,profileLabel,folder,alive}], activeSessionId }. */
  getSessions: () => ipcRenderer.invoke('sessions:list'),
  /** Editor auto-save (Unity / Blender): { minutes: number[], targets: [{kind,name,state,minutes}] }. */
  getEditorAutosave: () => ipcRenderer.invoke('autosave:status'),
  /** Installs / refreshes the in-editor script everywhere; `minutes` is validated in main. */
  installEditorAutosave: (minutes) => ipcRenderer.invoke('autosave:install', minutes),
  /** Removes the scripts LunaCore installed. */
  removeEditorAutosave: () => ipcRenderer.invoke('autosave:remove'),
  /** Tabs of the last run that can be reopened after a crash: { count }. */
  getResumableTabs: () => ipcRenderer.invoke('tabresume:pending'),
  /** Reopens them, each on its own conversation: { opened }. */
  resumeLastTabs: () => ipcRenderer.invoke('tabresume:run'),
  /** Forgets them without reopening. */
  dismissResumableTabs: () => ipcRenderer.invoke('tabresume:dismiss'),
  /** Change to the tab list or the active one: ({ sessions, activeSessionId }). */
  onSessions: (callback) => {
    ipcRenderer.on('sessions:update', (_event, payload) => callback(payload));
  },
  /** A tab's status light changed (src/sessionstatus.js):
   *  ({ sessionId, state: 'working'|'done'|'idle'|'approval'|'limit'|'dead', since, resetsAt? }). */
  onSessionStatus: (callback) => {
    ipcRenderer.on('session:status', (_event, payload) => callback(payload));
  },
  /** New tab (defaults to the current profile + project). */
  createSession: (opts = {}) => ipcRenderer.send('sessions:create', opts),
  /** New tab in a fresh git worktree of the active project: (name) -> {ok, error?, detail?, branch?}. */
  createWorktreeSession: (name) => ipcRenderer.invoke('sessions:createWorktree', name),
  /** Closes a tab; the last one is replaced with a fresh one, never left empty. */
  closeSession: (sessionId) => ipcRenderer.send('sessions:close', sessionId),
  /** Shows the chosen tab. The other tabs' processes keep running in the background. */
  activateSession: (sessionId) => ipcRenderer.send('sessions:activate', sessionId),
  /** Drag-to-reorder: moves a tab so it sits at `toIndex` in the final bar order. */
  reorderSession: (sessionId, toIndex) => ipcRenderer.send('sessions:reorder', sessionId, toIndex),
  /** Restores + focuses the HUD window (a minimized/background window ignores a plain focus). */
  focusWindow: () => ipcRenderer.send('window:focus'),
  /** Flashes the taskbar button until the window is focused (busy -> idle cue, opt-in). No-op if already focused. */
  flashWindow: () => ipcRenderer.send('window:flash'),
  /**
   * Opens a clicked `file:line` link from the terminal in the configured
   * editor. Payload: { sessionId, file, line, col }. `file` is the raw token
   * text - main resolves it against THAT session's own cwd and rejects
   * anything that escapes it before spawning (see src/editor.js). Resolves
   * { ok: true } or { ok: false, reason }.
   */
  openInEditor: (payload) => ipcRenderer.invoke('editor:open', payload),

  // --- PHASE 4: launch profiles ---
  /** Fetches { profiles, activeProfile } to fill the switcher. Profiles are redacted (no env/secrets). */
  getProfiles: () => ipcRenderer.invoke('profiles:list'),
  /** Switches profile -> restarts THIS tab; the others are left untouched. */
  switchProfile: (id, sessionId) =>
    ipcRenderer.send('pty:restart', { profileId: id, sessionId }),
  /** Session restart: ({ sessionId, id, label, folder }). */
  onRestarted: (callback) => {
    ipcRenderer.on('pty:restarted', (_event, profile) => callback(profile));
  },

  // --- AI providers: template catalog + generated-profile CRUD ---
  /** Fetches the shipped provider templates (LM Studio, Kimi, GLM, ...); no secrets in this list. */
  getProviders: () => ipcRenderer.invoke('providers:list'),
  /** Builds a profile from a template + user input (apiKey/model/...) and saves it; returns { profiles, activeProfile, addedId } or { ok:false, reason }. */
  addProviderProfile: (payload) => ipcRenderer.invoke('profiles:add-from-template', payload),
  /** Updates an existing generated profile's model/key; returns { profiles, activeProfile } or { ok:false, reason }. */
  updateProviderProfile: (id, payload) => ipcRenderer.invoke('profiles:update-from-template', { id, ...payload }),
  /** Removes a profile (local-added or a shipped default) by id; returns { profiles, activeProfile } or null. */
  removeProfile: (id) => ipcRenderer.invoke('profiles:remove', id),
  /** Luna sync picker: { pickedSkills, skills: [{ id, plugin, name }] } - names only, no paths. */
  getLunaSyncSkills: () => ipcRenderer.invoke('lunasync:skills'),
  /** Saves the picked plugin skill ids; main validates each one. Returns { ok, prefs } or { ok:false, reason }. */
  setLunaSyncSkills: (ids) => ipcRenderer.invoke('lunasync:set-skills', ids),
  /** Opens a provider template's docs page. Main resolves the URL from config/providers.json itself - this bridge cannot be used to open an arbitrary page. */
  openProviderDocs: (templateId) => ipcRenderer.send('providers:open-docs', templateId),

  // --- FreeLLMAPI gateway (src/freellmipc.js) ---
  /** The configured gateway port (a number). */
  getFreeLlmPort: () => ipcRenderer.invoke('freellm:get-port'),
  /** Saves the port; main validates it. Returns { ok, port } or { ok:false, reason, port }. */
  setFreeLlmPort: (port) => ipcRenderer.invoke('freellm:set-port', port),
  /** 'up' | 'not-running' | 'not-installed' - the state string only. */
  getFreeLlmStatus: () => ipcRenderer.invoke('freellm:status'),
  /** Opens the gateway dashboard; main builds the URL and opens it only when the gateway is up. */
  openFreeLlmDashboard: () => ipcRenderer.send('freellm:open-dashboard'),

  // --- Claude account failover (src/claudeaccountsipc.js) ---
  /** { encryption, accounts:[{id,label,active,limitedUntil,reserveHit,reserve,usage}] } - never a token. */
  listClaudeAccounts: () => ipcRenderer.invoke('claudeAccounts:list'),
  /**
   * Usage-only login for one account (`claude auth login` in main, browser
   * OAuth). Only the account id crosses; main derives the dir. -> {ok, email}.
   */
  connectClaudeUsage: (id) => ipcRenderer.invoke('claudeAccounts:connect-usage', id),
  /** Lets the main ~/.claude login read this account's usage. */
  useMainClaudeUsage: (id) => ipcRenderer.invoke('claudeAccounts:use-main-usage', id),
  disconnectClaudeUsage: (id) => ipcRenderer.invoke('claudeAccounts:disconnect-usage', id),
  /** Stores a `claude setup-token` token under a label; main validates both. */
  addClaudeAccount: (label, token) => ipcRenderer.invoke('claudeAccounts:add', { label, token }),
  renameClaudeAccount: (id, label) => ipcRenderer.invoke('claudeAccounts:rename', { id, label }),
  removeClaudeAccount: (id) => ipcRenderer.invoke('claudeAccounts:remove', id),
  moveClaudeAccountUp: (id) => ipcRenderer.invoke('claudeAccounts:move-up', id),
  clearClaudeAccountLimit: (id) => ipcRenderer.invoke('claudeAccounts:clear-limit', id),
  /** Usage panel click: new work runs on this account. Only the id crosses; main checks it. */
  makeClaudeAccountActive: (id) => ipcRenderer.invoke('claudeAccounts:make-active', id),
  /** Reserve caps: each an integer 1-100 or empty (no cap); main validates. */
  setClaudeAccountReserve: (id, fiveHour, weekly) =>
    ipcRenderer.invoke('claudeAccounts:set-reserve', { id, fiveHour, weekly }),
  /** Opens a tab running `claude setup-token` - no arguments cross the bridge. */
  openClaudeTokenTab: () => ipcRenderer.send('claudeAccounts:open-token-tab'),
  onClaudeAccountsChanged: (cb) => {
    const listener = () => cb();
    ipcRenderer.on('claudeAccounts:changed', listener);
    return () => ipcRenderer.removeListener('claudeAccounts:changed', listener);
  },

  // --- Setup Center + Getting started (src/setupipc.js) ---
  // States only cross back; main validates every payload and builds every URL.
  /** { ok, rows:[{id, state, note}], ownerUserId, pwaUrl }. */
  getSetupStatus: () => ipcRenderer.invoke('setup:status'),
  /** Probes the migration tables: { ok, present, total, missing } or { ok:false, reason }. */
  checkSetupTables: () => ipcRenderer.invoke('setup:check-tables'),
  /** Writes config/cloud.local.json from { url, key }; main validates and confirms a project swap itself. */
  saveSetupCloud: (form) => ipcRenderer.invoke('setup:save-cloud', form),
  /** Saves (or clears with null) the phone PWA address: { ok, pwaUrl } or { ok:false, reason }. */
  setSetupPwaUrl: (url) => ipcRenderer.invoke('setup:set-pwa-url', url),
  /** The saved PWA address as a QR matrix: { ok, size, bits }. */
  getSetupPwaQr: () => ipcRenderer.invoke('setup:pwa-qr'),
  /** Opens one whitelisted setup page by id; main owns the URL. */
  openSetupLink: (target) => ipcRenderer.send('setup:open', target),
  /** Restarts LunaCore (a new cloud config loads at startup). */
  relaunchApp: () => ipcRenderer.send('setup:relaunch'),
  /** { show } - whether the Getting started guide opens on this start. */
  getWelcome: () => ipcRenderer.invoke('welcome:get'),
  /** Closes the guide; dontShow records it as seen for this version. */
  dismissWelcome: (dontShow) => ipcRenderer.invoke('welcome:dismiss', { dontShow: dontShow === true }),

  // --- CCR (claude-code-router) gateway control ---
  /** Fetches { installed, version, state, reason, port, expectedPort, startedByUs }. */
  getCcrStatus: () => ipcRenderer.invoke('ccr:status'),
  /** Starts the local gateway if nothing is already answering for it; returns the typed start result. */
  startCcr: () => ipcRenderer.invoke('ccr:start'),
  /** Stops the gateway - refuses with { ok:false, reason:'not-ours' } unless THIS process started it. */
  stopCcr: () => ipcRenderer.invoke('ccr:stop'),
  /** Opens CCR's own browser-based management UI (routing/provider config lives there, never in LunaCore). */
  openCcrUi: () => ipcRenderer.invoke('ccr:open-ui'),
  /** Opens the CCR docs page. Deliberately takes no argument - the address is hardcoded in src/ccrcontrol.js. */
  openCcrDocs: () => ipcRenderer.send('ccr:docs'),
  /** Confirms a profile's CCR client key authenticates against the gateway; returns { ok, models } or { ok:false, reason }. Only sends a profile id, never the key itself. */
  testCcrKey: (profileId) => ipcRenderer.invoke('ccr:test-key', profileId),
  /** Registers a callback with gateway lifecycle changes: { startedByUs, sessionId? }. */
  onCcrState: (callback) => {
    ipcRenderer.on('ccr:state', (_event, payload) => callback(payload));
  },

  // --- LM Studio CLI control (Settings model picker - replaces "go local claude") ---
  /** Whether the `lms` CLI is reachable; returns { ok, version } or { ok:false, reason }. */
  getLmsCliStatus: () => ipcRenderer.invoke('lmstudiocli:status'),
  /** Every model downloaded to disk (not just a currently-loaded one); returns { ok, models } or { ok:false, reason }. */
  listDownloadedLmStudioModels: () => ipcRenderer.invoke('lmstudiocli:list'),
  /** Force-loads a model via `lms load`; returns { ok, message } or { ok:false, reason, message? }. */
  loadLmStudioModel: (payload) => ipcRenderer.invoke('lmstudiocli:load', payload),

  // --- Project switcher (working directory) ---
  /** Fetches { projects, activeProject } to fill the switcher. */
  getProjects: () => ipcRenderer.invoke('projects:list'),
  /** Switches the working directory -> restarts THIS tab in the new folder. */
  switchProject: (id, sessionId) =>
    ipcRenderer.send('pty:switch-project', { projectId: id, sessionId }),
  /** Native folder picker; returns the path or null (cancelled). */
  pickProjectFolder: () => ipcRenderer.invoke('projects:pick-folder'),
  /** Appends a new project to projects.local.json; returns { projects, activeProject } or null. */
  addProject: (entry) => ipcRenderer.invoke('projects:add', entry),
  /** Removes a project by id (local-added or a shipped default); returns { projects, activeProject } or null. */
  removeProject: (id) => ipcRenderer.invoke('projects:remove', id),
  /** The list changed outside the switcher (cloud sync from another PC). No
   *  payload: re-fetch with getProjects(). Returns an unsubscribe function. */
  onProjectsChanged: (cb) => {
    const listener = () => cb();
    ipcRenderer.on('projects:changed', listener);
    return () => ipcRenderer.removeListener('projects:changed', listener);
  },

  // --- Active-Files Heatmap: does the file still exist on disk ---
  /** Checks fs.existsSync for a list of paths; returns { [path]: boolean }. */
  checkFilesExist: (paths) => ipcRenderer.invoke('files:check-exist', paths),
  /** Accumulated `git diff HEAD -- <file>` behind a heatmap row, on an explicit
   *  click. Read-only local git read: ({ ok, diff, truncated, reason, detail? }),
   *  reason is 'notRepo' | 'noCommits' | 'noSession' | 'outside' | 'gitFailed' | null. */
  getFileDiff: (sessionId, file) => ipcRenderer.invoke('files:diff', { sessionId, file }),

  /** Tells main which system feeds are on screen: the full list, out of 'ports', 'gpu'
   *  and 'media'. Main samples only those (src/feedgate.js). */
  watchFeeds: (names) => ipcRenderer.send('feeds:watch', names),

  // --- 7B: localhost port tracker ---
  /** List of listening ports: [{ port, procId, name }]. */
  onPorts: (callback) => {
    ipcRenderer.on('ports:update', (_event, ports) => callback(ports));
  },
  /** Opens http://localhost:PORT in the browser. */
  openPort: (port) => ipcRenderer.send('ports:open', port),
  /** Kills a process by PID; returns Promise<boolean>. */
  killPort: (pid) => ipcRenderer.invoke('ports:kill', pid),

  // --- MCP server health ---
  /** Fetches { servers: [{name, scope, transport, enabled, lastUsed, calls, status}] }. */
  getMcpHealth: () => ipcRenderer.invoke('mcp:health'),
  /** Handshakes ONE stdio server by name; Promise<{ok, reason, tools, ms}>. */
  probeMcpServer: (name) => ipcRenderer.invoke('mcp:probe', name),

  // --- Diagnostics tile: consolidated self-checks (mpv, claude, MCP usage) ---
  /** Fetches { rows:[...], status, issues }. Pass { rescan:true } to re-mine MCP usage. */
  getDiagnostics: (opts) => ipcRenderer.invoke('diag:report', opts),
  /**
   * Opens the mpv installation page in the browser. Like openClaudeDocs, it
   * takes no argument - the URL is hardcoded in main.js, so the renderer cannot
   * point the system browser at an arbitrary address.
   */
  openMpvDocs: () => ipcRenderer.send('diag:mpv-docs'),

  // --- Git station ---
  /** Fetches the watched repos: [{path, name, status, lastCommit, state, error}]. */
  getRepos: () => ipcRenderer.invoke('git:list'),
  /** Fetches one repo and re-reads it; Promise<{ok, error, repo}>. */
  fetchRepo: (dir) => ipcRenderer.invoke('git:fetch', dir),
  /** Walks the configured roots for repos and saves what it finds; Promise<string[]>. */
  scanRepos: () => ipcRenderer.invoke('git:scan'),
  /** Ctrl+G quick-menu: commit/push/fetch/status on the active tab's own repo. */
  gitQuickAction: (sessionId, action, message) =>
    ipcRenderer.invoke('git:quickAction', { sessionId, action, message }),

  // --- 7C: action cheat-sheets ---
  /** Fetches { groups: [{ title, note, commands: [{label, command}] }] }. */
  getCheatsheets: () => ipcRenderer.invoke('cheatsheets:list'),

  // --- 7A: skill cheat-sheet by category ---
  /** Fetches { categories: [{ name, skills: [{name, description}] }], total }. */
  getSkills: () => ipcRenderer.invoke('skills:list'),
  /** A5: forces a fresh scan of the skill directories, bypassing the cache. */
  rescanSkills: () => ipcRenderer.invoke('skills:rescan'),

  // --- Prompt library ---
  /** Fetches { groups: [{ title, note, prompts: [{label, text, note}] }] }. */
  getPrompts: () => ipcRenderer.invoke('prompts:list'),

  // --- Ctrl+B: recommended libraries & tools directory ---
  /** Fetches { categories: [{ title, items: [{id, name, url, description}] }], total }. */
  getLibraries: () => ipcRenderer.invoke('libraries:list'),
  /** Opens a catalog entry in the default browser. Takes the entry's ID, NOT a
   *  URL: main resolves the address from config/libraries.json itself, so this
   *  bridge cannot be used to open an arbitrary page (src/libraries.js header). */
  openLibrary: (id) => ipcRenderer.send('libraries:open', id),
  /** Sends a /ask question to Claude (headless, Sonnet), grounded in the current
   *  libraries catalog. Promise<{ok, summary, recommended, suggestions} | {ok:false, reason}>. */
  askLibraries: (question) => ipcRenderer.invoke('ask:query', question),
  /** "Add to my library": persists an /ask suggestion card into the local
   *  override. Payload: {name, url, description, category}.
   *  Promise<{ok, categories, total} | {ok:false, reason}>. */
  addLibraryItem: (item) => ipcRenderer.invoke('libraries:add', item),

  // --- Mission Control (src/missioncontrolipc.js) ---
  // Every channel takes plain data and main re-validates it: apply only trashes
  // thread ids main's own last preview proposed, and a calendar draft is
  // re-checked before create. No channel here can name a tool or a model.
  /** Promise<{model, models, categories, days, gcal:{configured, connected}}>. */
  getMissionConfig: () => ipcRenderer.invoke('mission:config'),
  /** Dry-run inbox scan. Promise<{ok, preview:{summary,trash,flag,needsCall}, costUsd} | {ok:false, reason}>. */
  missionMailPreview: () => ipcRenderer.invoke('mission:mail-preview'),
  /** Trashes the given thread ids (recoverable 30 days). Promise<{ok, trashed, failed, costUsd} | {ok:false, reason}>. */
  missionMailApply: (threadIds) => ipcRenderer.invoke('mission:mail-apply', threadIds),
  /** Browser consent for the inbox cleanup's own Gmail grant (gmail.modify), used on agy. Promise<{ok, gmailInbox} | {ok:false, reason}>. */
  missionGmailInboxConnect: () => ipcRenderer.invoke('mission:gmail-inbox-connect'),
  /** Revokes that grant. Promise<{ok, gmailInbox} | {ok:false, reason}>. */
  missionGmailInboxDisconnect: () => ipcRenderer.invoke('mission:gmail-inbox-disconnect'),
  /** Google Calendar API (no model). No arg: next N days; {month:'YYYY-MM'}: that month. Promise<{ok, events} | {ok:false, reason}>. */
  missionCalAgenda: (req) => ipcRenderer.invoke('mission:cal-agenda', req),
  /** Natural language -> event draft. Promise<{ok, draft, costUsd} | {ok:false, reason}>. */
  missionCalParse: (text) => ipcRenderer.invoke('mission:cal-parse', text),
  /** Calendars a new event can go to. Promise<{ok, calendars:[{key, name, color, primary}]} | {ok:false, reason}>. */
  missionCalCalendars: () => ipcRenderer.invoke('mission:cal-calendars'),
  /** Creates a confirmed draft in the calendar behind `calendarKey` (Calendar API, no model). Promise<{ok, event} | {ok:false, reason}>. */
  missionCalCreate: (draft, calendarKey) => ipcRenderer.invoke('mission:cal-create', { draft, calendar: calendarKey }),
  /** Edits title/times/location of a listed event (Calendar API, no model). Promise<{ok, event} | {ok:false, reason}>. */
  missionCalUpdate: (id, draft) => ipcRenderer.invoke('mission:cal-update', { id, draft }),
  /** Weather for listed events that have a place (Open-Meteo). Promise<{ok, weather:{[eventId]:{tMin,tMax,rain,wind,place}}}>. */
  missionCalWeather: () => ipcRenderer.invoke('mission:cal-weather'),
  /** Browser consent for Google Calendar (read + event edits). Promise<{ok, gcal} | {ok:false, reason}>. */
  missionGcalConnect: () => ipcRenderer.invoke('mission:gcal-connect'),
  /** Native dialog in main -> imports the Google Desktop-app client JSON. Promise<{ok, gcal} | {ok:false, reason}>. */
  missionGcalImportClient: () => ipcRenderer.invoke('mission:gcal-import-client'),
  /** GitHub telemetry via the gh CLI (no model). Promise<{ok, github:{login, days, lists}} | {ok:false, reason}>. */
  missionGithub: () => ipcRenderer.invoke('mission:github'),
  /** Opens a PR/issue from the last fetch by its item id - main resolves the URL. */
  missionGithubOpen: (id) => ipcRenderer.send('mission:github-open', id),
  /** GitHub Trending scraped in main (no model). period: 'daily'|'weekly'|'monthly'. Promise<{ok, trending:{period, items}} | {ok:false, reason}>. */
  missionTrending: (period) => ipcRenderer.invoke('mission:trending', period),
  /** Opens a trending repo from the last fetch by its item id - main resolves the URL. */
  missionTrendingOpen: (id) => ipcRenderer.send('mission:trending-open', id),
  /** Quick model description of a trending repo by item id (README, lean Haiku job). Promise<{ok, description:{summary, useFor, caveats}, costUsd} | {ok:false, reason}>. */
  missionTrendingDescribe: (id, lang) => ipcRenderer.invoke('mission:trending-describe', { id, lang }),
  /** Saved News sources and topics. Promise<{sources, topics}>. */
  missionNewsConfig: () => ipcRenderer.invoke('mission:news-config'),
  /** Replaces the saved sources/topics; main validates. Promise<{ok, news} | {ok:false, reason}>. */
  missionNewsSave: (news) => ipcRenderer.invoke('mission:news-save', news),
  /** Agent-Reach venv state. Promise<{ok, status:{ready, installed, agentReach?, python?}}>. */
  missionNewsStatus: () => ipcRenderer.invoke('mission:news-status'),
  /** Creates the News venv and installs Agent-Reach's deps. Promise<{ok, status} | {ok:false, reason}>. */
  missionNewsSetup: () => ipcRenderer.invoke('mission:news-setup'),
  /** Adds the X / Reddit tools to the News venv. Promise<{ok, status} | {ok:false, reason}>. */
  missionNewsSetupSocial: () => ipcRenderer.invoke('mission:news-setup-social'),
  /** Opens the console where the X / Reddit login is pasted ('x' | 'reddit'). Promise<{ok} | {ok:false, reason}>. */
  missionNewsConfigure: (which) => ipcRenderer.invoke('mission:news-configure', which),
  /** Fetch + Haiku summary of saved ids, or a quick search {adhoc:{query, platform}}. Promise<{ok, briefing, sections, costUsd} | {ok:false, reason}>. */
  missionNewsScan: (req) => ipcRenderer.invoke('mission:news-scan', req),
  /** Other PCs' last briefings from the cloud, read-only. Promise<{ok, reports:[{id, peer, machine, at, names, briefing, sections}]} | {ok:false, reason}>. */
  missionNewsPeers: () => ipcRenderer.invoke('mission:news-peers'),
  /** Opens a fetched entry by key (local scan or another PC's report) - main resolves the URL. */
  missionNewsOpen: (key) => ipcRenderer.send('mission:news-open', key),
  /** Claude spend per project in the weekly window, all synced PCs. Promise<{ok, projects, machines, ...} | {ok:false, reason}>. */
  missionLedger: (req) => ipcRenderer.invoke('mission:ledger', req),
  /** Marks a project work / fun / other (null = unassigned). Promise<{ok} | {ok:false, reason}>. */
  missionProjectClass: (key, cls) => ipcRenderer.invoke('mission:project-class', { key, cls }),
  /** Pins (true) / unpins a project of the last ledger report; main validates the key. Promise<{ok} | {ok:false, reason}>. */
  missionProjectPin: (key, pinned) => ipcRenderer.invoke('mission:project-pin', { key, pinned }),
  // Brief (src/missionbrief.js): weekly on its own, daily only on 'Brief me'.
  // The renderer picks a kind, a history key or a model from fixed lists.
  /** Promise<{ok, weekly:{keys, entry}, daily:{keys, entry}, model, models, busy}>. */
  missionBrief: (weeklyKey, dailyKey) => ipcRenderer.invoke('mission:brief', { weekly: weeklyKey, daily: dailyKey }),
  /** One model call. {ok:false, reason:'exists'} until overwrite is true (Regenerate, confirmed). */
  missionBriefRun: (kind, overwrite = false) => ipcRenderer.invoke('mission:brief-run', { kind, overwrite: overwrite === true }),
  missionBriefModel: (model) => ipcRenderer.invoke('mission:brief-model', { model }),

  // --- Life dashboard (src/lifeipc.js) ---
  // Local budget only. `op` is checked against main's fixed op table and the
  // payload re-validated there; nothing here reaches the network or a model.
  // `month` ('YYYY-MM', optional) picks the budget period shown; main checks
  // it and falls back to the current period on anything else.
  /** Promise<{ok, summary, budget} | {ok:false, reason}>. */
  lifeBudget: (month) => ipcRenderer.invoke('life:budget', { month }),
  /** One change (addExpense, payBill, saveBill...). Same answer as lifeBudget, plus `created`. */
  lifeBudgetDo: (op, data, month) => ipcRenderer.invoke('life:budget-do', { op, data, month }),
  // YAZIO (unofficial API, src/lifeyazio.js). The login goes one way: main
  // stores it encrypted and never sends the email, password or a token back.
  /** Promise<{ok, connected, body?} | {ok:false, connected, reason}>. force is throttled in main. */
  lifeBody: (force = false) => ipcRenderer.invoke('life:body', { force: force === true }),
  /** Promise<{ok, persisted} | {ok:false, reason}>. */
  lifeBodyConnect: (email, password) => ipcRenderer.invoke('life:body-connect', { email, password }),
  /** Forgets the stored YAZIO login. Promise<{ok}>. */
  lifeBodyDisconnect: () => ipcRenderer.invoke('life:body-disconnect'),
  /** "Add to calendar" for a bill: calendarKey from missionCalCalendars. Same answer as lifeBudget. */
  lifeBillCalAdd: (billId, calendarKey, month) =>
    ipcRenderer.invoke('life:bill-cal-add', { billId, calendar: calendarKey, month }),
  // --- Report emails (src/mailipc.js) ---
  // Settings toggles and fixed reports only: the recipient is always the
  // connected Gmail address itself, decided in main; nothing here names one.
  /** Promise<{ok, gmail:{configured, connected, email}, prefs, godmodeOn}>. */
  mailStatus: () => ipcRenderer.invoke('mail:status'),
  /** Browser consent for gmail.send. Same answer as mailStatus, or {ok:false, reason}. */
  mailConnect: () => ipcRenderer.invoke('mail:connect'),
  mailDisconnect: () => ipcRenderer.invoke('mail:disconnect'),
  /** {nightlyEnabled?, nightlyTime?, sendWhenEmpty?, godmodeEmail?, weeklyEmail?} - validated in main. */
  mailSet: (patch) => ipcRenderer.invoke('mail:set', patch),
  /** Sends the nightly summary now, marked [test]. Promise<{ok} | {ok:false, reason}>. */
  mailTest: () => ipcRenderer.invoke('mail:test'),
  /**
   * "Read replies to Luna's Work emails" (B17, opt-in): on = a fresh
   * gmail.readonly consent in the browser, off = revoked. Main reads only the
   * threads of its own run emails. Same answer as mailStatus, or {ok:false, reason}.
   */
  mailReplies: (on) => ipcRenderer.invoke('mail:replies', { on: on === true }),
  /** A project's allow-listed client addresses (strings, validated in main). */
  mailReplyClients: (projectId, emails) => ipcRenderer.invoke('mail:reply-clients', { projectId, emails }),
  // Daily side: check-in, habits, weekly goals, productivity score. Local
  // files only; every payload is re-validated by main's stores.
  /** Promise<{ok, today, entry, days}>. entry null = not asked today. */
  lifeCheckin: () => ipcRenderer.invoke('life:checkin'),
  /** One day's check-in; sleep and energy both null = skipped today. */
  lifeCheckinSet: (date, sleep, energy) => ipcRenderer.invoke('life:checkin-set', { date, sleep, energy }),
  /** Promise<{ok, today, steps, habits}>. */
  lifeHabits: () => ipcRenderer.invoke('life:habits'),
  /** add / edit / remove / restore / tick. Same answer as lifeHabits. */
  lifeHabitsDo: (op, data) => ipcRenderer.invoke('life:habits-do', { op, data }),
  /** Promise<{ok, week, goals, lastWeek, last, isMonday}>. */
  lifeGoals: () => ipcRenderer.invoke('life:goals'),
  /** set / status. Same answer as lifeGoals. */
  lifeGoalsSet: (op, data) => ipcRenderer.invoke('life:goals-set', { op, data }),
  /** Promise<{ok, score, now, prefs}>. Computed locally, no model call. */
  lifeScore: () => ipcRenderer.invoke('life:score'),
  /** Promise<{ok, prefs} | {ok:false, reason}>. Weights are normalised to 100 in main. */
  lifeScorePrefs: (weights, focusTargetH) => ipcRenderer.invoke('life:score-prefs', { weights, focusTargetH }),
  /** Another PC's daily data arrived (src/lifedailysync.js): ({ parts }) with
   *  parts from 'checkin' | 'habits' | 'goals' | 'score'. Returns an unsubscribe function. */
  onLifeChanged: (cb) => {
    const listener = (_e, payload) => cb(payload);
    ipcRenderer.on('life:changed', listener);
    return () => ipcRenderer.removeListener('life:changed', listener);
  },
  // God Mode run summary (src/inboxipc.js; opened from a hub item, N8).
  // Machine + run id only, validated in main.
  /** One God Mode run for the summary window; marks it seen. Promise<{ok, run} | {ok:false, reason}>. */
  inboxRun: (machine, id) => ipcRenderer.invoke('inbox:run', { machine, id }),
  /** Opens one package's PR (github.com only); main looks the URL up itself. */
  inboxOpenPr: (machine, id, pkg) => ipcRenderer.send('inbox:open-pr', { machine, id, pkg }),
  // Luna Core Memory inbox (src/memoryipc.js): memories capture proposed, waiting
  // for approval. A memory is named by its key only; main validates the key and
  // refuses anything that is not waiting.
  /** The waiting memories. Promise<{ok, items, total, capture} | {ok:false, reason}>. */
  memoryInbox: () => ipcRenderer.invoke('memory:inbox'),
  /** Approves one: it joins the project card. Promise<{ok, key, removed} | {ok:false, reason}>. */
  memoryInboxApprove: (key) => ipcRenderer.invoke('memory:approve', typeof key === 'string' ? key : ''),
  /** Rejects one: it is deleted. Promise<{ok, key, removed} | {ok:false, reason}>. */
  memoryInboxReject: (key, reason) => ipcRenderer.invoke('memory:reject', typeof reason === 'string' && reason
    ? { key: typeof key === 'string' ? key : '', reason }
    : (typeof key === 'string' ? key : '')),
  /** Clones a GitHub repo from an https URL into the repos folder and adds it as a project; main confirms natively (src/reposcloneipc.js). Promise<{ok, name} | {ok:false, reason}>. */
  cloneRepo: (url) => ipcRenderer.invoke('repos:clone', { url: typeof url === 'string' ? url : '' }),
  /** Luna Core Memory search, as the phone has it (src/memorysearchipc.js). Promise<{ok, results} | {ok:false, reason}>. */
  memorySearch: (query, project) => ipcRenderer.invoke('memory:search', {
    query: typeof query === 'string' ? query : '',
    ...(typeof project === 'string' && project ? { project } : {}),
  }),
  /** Corrects a waiting one's {title, body, type, area}. Promise<{ok, key} | {ok:false, reason}>. */
  memoryInboxUpdate: (key, edits) => ipcRenderer.invoke('memory:update', { key: typeof key === 'string' ? key : '', edits }),
  /** Moves a waiting project memory to global; it stays waiting. Promise<{ok, key} | {ok:false, reason}>. */
  memoryInboxMakeGlobal: (key) => ipcRenderer.invoke('memory:make-global', typeof key === 'string' ? key : ''),
  // Phase 5, the review list: confirmed memories that are stale, name a file
  // that is gone, or were reported wrong. Named by key only, as above.
  /** @returns {Promise<{ok:boolean, items?:Array<object>, total?:number}>} */
  memoryReview: () => ipcRenderer.invoke('memory:review'),
  /** "Still true": the verification date moves to today. */
  memoryReviewVerify: (key) => ipcRenderer.invoke('memory:verify', typeof key === 'string' ? key : ''),
  /** Deletes a confirmed memory on every PC. */
  memoryReviewRetire: (key) => ipcRenderer.invoke('memory:retire', typeof key === 'string' ? key : ''),
  // "Make a to-do" (src/memorytodo.js): a memory becomes a card in its project's
  // To-do list, then leaves. Main checks the key, the text caps and the size.
  /** The prefilled card of one memory. Promise<{ok, key, text, details} | {ok:false, reason}>. */
  memoryTodoDraft: (key) => ipcRenderer.invoke('memory:todo-draft', typeof key === 'string' ? key : ''),
  /** Writes the card, then removes the memory. Promise<{ok, key, projectId, at} | {ok:false, reason}>. */
  memoryToTodo: (key, draft) =>
    ipcRenderer.invoke('memory:to-todo', typeof key === 'string' ? key : '', {
      text: draft && typeof draft.text === 'string' ? draft.text : '',
      details: draft && typeof draft.details === 'string' ? draft.details : '',
      size: draft && typeof draft.size === 'string' ? draft.size : '',
    }),
  // Auto-accept per memory type (src/memoryautoaccept.js). Main refuses to switch
  // a type on unless this PC's numbers offer it, and undoes only a recent auto-accept.
  /** Switches one type on or off. Promise<{ok, type, on} | {ok:false, reason}>. */
  memoryAutoSet: (type, on) => ipcRenderer.invoke('memory:auto-set', { type: typeof type === 'string' ? type : '', on: on === true }),
  /** Auto-recall into prompts on or off (src/memoryrecallhook.js); a boolean only. Promise<{ok, on} | {ok:false, reason}>. */
  memoryAutoRecallSet: (on) => ipcRenderer.invoke('memory:recall-set', { on: on === true }),
  /** Undoes one auto-accept: the memory is deleted on every PC. Promise<{ok, key} | {ok:false, reason}>. */
  memoryAutoUndo: (key) => ipcRenderer.invoke('memory:auto-undo', typeof key === 'string' ? key : ''),
  // The memory graveyard (src/memoryipc.js): candidates dropped under the
  // usefulness floor, local only. An entry is named by its entry id; main
  // checks it. Restore puts it in the inbox; delete removes it.
  memoryGraveyard: () => ipcRenderer.invoke('memory:graveyard'),
  memoryGraveyardRestore: (key) => ipcRenderer.invoke('memory:graveyard-restore', typeof key === 'string' ? key : ''),
  memoryGraveyardDelete: (key) => ipcRenderer.invoke('memory:graveyard-delete', typeof key === 'string' ? key : ''),
  // All memories of one project, the usefulness scan, conflicts and the archive
  // (src/memorybrainipc.js). Strings only; main checks every key and project.
  /** One project's memories with their usefulness and the scan status. Promise<{ok, projects, project, items, total, scan}>. */
  memoryList: (project) => ipcRenderer.invoke('memory:list', typeof project === 'string' ? project : ''),
  /** Starts the usefulness scan of one project. Promise<{ok, total} | {ok:false, reason}>. */
  memoryScan: (project) => ipcRenderer.invoke('memory:scan', typeof project === 'string' ? project : ''),
  /** Settles a listed conflict: keep 'a', 'b' or 'both'. Promise<{ok, kept} | {ok:false, reason}>. */
  memoryConflictResolve: (a, b, keep) =>
    ipcRenderer.invoke('memory:conflict', {
      a: typeof a === 'string' ? a : '',
      b: typeof b === 'string' ? b : '',
      keep: typeof keep === 'string' ? keep : '',
    }),
  /** Brings an archived memory back. Promise<{ok, key} | {ok:false, reason}>. */
  memoryRestore: (key) => ipcRenderer.invoke('memory:restore', typeof key === 'string' ? key : ''),
  /** Merges a listed pair into one new memory with this {title, body}. Promise<{ok, key, superseded} | {ok:false, reason}>. */
  memoryMerge: (a, b, edits) =>
    ipcRenderer.invoke('memory:merge', {
      a: typeof a === 'string' ? a : '',
      b: typeof b === 'string' ? b : '',
      title: edits && typeof edits.title === 'string' ? edits.title : '',
      body: edits && typeof edits.body === 'string' ? edits.body : '',
    }),
  /** One lean model call drafts the merge of a listed pair. Read only. Promise<{ok, title, body} | {ok:false, reason}>. */
  memoryMergeDraft: (a, b) =>
    ipcRenderer.invoke('memory:merge-draft', {
      a: typeof a === 'string' ? a : '',
      b: typeof b === 'string' ? b : '',
    }),
  // "Check if still true" (src/memorycheck.js): Sonnet reads the project's code,
  // read-only. Keys and projects only; main checks them and the project folder.
  /** Checks one confirmed memory. Promise<{ok, total} | {ok:false, reason}>; the answer arrives as memory:changed. */
  memoryCheck: (key) => ipcRenderer.invoke('memory:check', typeof key === 'string' ? key : ''),
  /** Checks a project's confirmed memories, capped per click. Promise<{ok, total} | {ok:false, reason}>. */
  memoryCheckAll: (project) => ipcRenderer.invoke('memory:check-all', typeof project === 'string' ? project : ''),
  /** The check's progress and the projects this PC can check. Promise<{ok, status, checkable} | {ok:false, reason}>. */
  memoryCheckStatus: () => ipcRenderer.invoke('memory:check-status'),
  /** Saves the corrected text after a 'partly' answer. Promise<{ok, key} | {ok:false, reason}>. */
  memoryCheckEdit: (key, edits) =>
    ipcRenderer.invoke('memory:check-edit', typeof key === 'string' ? key : '', {
      title: edits && typeof edits.title === 'string' ? edits.title : '',
      body: edits && typeof edits.body === 'string' ? edits.body : '',
    }),
  // The Sleep Pass (src/memoryconsolidate.js): proposals only, into the inbox.
  // A project string and a boolean at most; main checks both.
  /** Starts the consolidation of one project. Promise<{ok} | {ok:false, reason}>; progress arrives as memory:changed. */
  memoryConsolidate: (project) => ipcRenderer.invoke('memory:consolidate', typeof project === 'string' ? project : ''),
  /** The pass's progress, and the weekly switch of `project`. Promise<{ok, status, busy, weekly, lastRun} | {ok:false, reason}>. */
  memoryConsolidateStatus: (project) => ipcRenderer.invoke('memory:consolidate-status', typeof project === 'string' ? project : ''),
  /** Switches the weekly pass of one project on or off. Promise<{ok, weekly} | {ok:false, reason}>. */
  memoryConsolidateWeekly: (project, on) =>
    ipcRenderer.invoke('memory:consolidate-weekly', { project: typeof project === 'string' ? project : '', on: on === true }),
  // "Let Opus decide" (src/memoryjudge.js, src/memoryjudgeipc.js). A decision is
  // named by its random id; what an undo writes comes from main's own file.
  /** Starts it on everything that waits. Promise<{ok, total} | {ok:false, reason}>; progress arrives as memory:changed. */
  memoryJudgeStart: () => ipcRenderer.invoke('memory:judge-start'),
  /** Ends it after the call in flight. Promise<{ok} | {ok:false, reason}>. */
  memoryJudgeStop: () => ipcRenderer.invoke('memory:judge-stop'),
  /** Promise<{ok, status, busy, auto, keepDays, decisions, left} | {ok:false, reason}>. */
  memoryJudgeStatus: () => ipcRenderer.invoke('memory:judge-status'),
  memoryJudgeUndo: (id) => ipcRenderer.invoke('memory:judge-undo', typeof id === 'string' ? id : ''),
  memoryJudgeUndoRun: (run) => ipcRenderer.invoke('memory:judge-undo-run', typeof run === 'string' ? run : ''),
  /** The daily run on this PC, off by default. Promise<{ok, auto} | {ok:false, reason}>. */
  memoryJudgeAuto: (on) => ipcRenderer.invoke('memory:judge-auto', { on: on === true }),
  /** Read only: one memory's source, supersede chain, links and this PC's log about it. Promise<{ok, ...} | {ok:false, reason}>. */
  memoryProvenance: (key) => ipcRenderer.invoke('memory:provenance', typeof key === 'string' ? key : ''),
  /** Read only: the scrubbed excerpt of the session or run a memory came from. Promise<{ok, excerpt, ...} | {ok:false, reason}>. */
  memoryOriginSnippet: (key) => ipcRenderer.invoke('memory:origin-snippet', typeof key === 'string' ? key : ''),
  /** One lean model call: why this memory was proposed from its excerpt. Promise<{ok, verdict, text} | {ok:false, reason}>. */
  memoryInterrogate: (key) => ipcRenderer.invoke('memory:interrogate', typeof key === 'string' ? key : ''),
  /** Copies every memory to a folder main asks for in its own dialog: no path crosses. Promise<{ok, folder, files, skipped} | {ok:false, reason}>. */
  memoryExport: () => ipcRenderer.invoke('memory:export'),
  /** The memory files changed (capture, a sync, an approval). Returns an unsubscribe. */
  onMemoryChanged: (cb) => {
    if (typeof cb !== 'function') return () => {};
    const listener = () => cb();
    ipcRenderer.on('memory:changed', listener);
    return () => ipcRenderer.removeListener('memory:changed', listener);
  },
  // Luna's Work (src/lunasworkipc.js). The renderer names a known project by
  // id only; main validates every payload and resolves the folder itself.
  /** Promise<{ok, projectId, roles, choices, models, projectModels, freeFallback, profile} | {ok:false, reason}>. */
  lunasworkGetSettings: (projectId) => ipcRenderer.invoke('lunaswork:getSettings', { projectId }),
  /** patch: {models?, projectModels?, freeFallback?, profile?}. Same answer, or {ok:false, reason, field?, detail?}. */
  lunasworkSaveSettings: (projectId, patch) => ipcRenderer.invoke('lunaswork:saveSettings', { ...(patch && typeof patch === 'object' ? patch : {}), projectId }),
  /** Creates the missing design/ pack files. Promise<{ok, created, skipped, failed, pack}>. */
  lunasworkScaffoldPack: (projectId) => ipcRenderer.invoke('lunaswork:scaffoldPack', { projectId }),
  // Asset library API keys (src/lunasworkAssetKeys.js): write-only from here; a key never comes back.
  /** Promise<{ok, keys:{sketchfab, polypizza, freesound: boolean}, persisted:boolean} | {ok:false, reason}>. */
  lunasworkAssetKeys: () => ipcRenderer.invoke('lunaswork:assetKeys'),
  /** key: the API key, or null to remove it (anything else is refused by main). Same answer as lunasworkAssetKeys, or {ok:false, reason}. */
  lunasworkSetAssetKey: (source, key) => ipcRenderer.invoke('lunaswork:setAssetKey', { source: typeof source === 'string' ? source : '', key: typeof key === 'string' || key === null ? key : undefined }),
  /** Promise<{ok, pack:{complete, missing, empty}} | {ok:false, reason}>. */
  lunasworkPackStatus: (projectId) => ipcRenderer.invoke('lunaswork:packStatus', { projectId }),
  /** Scaffolds design/ and opens the interview tab. Promise<{ok, pack} | {ok:false, reason}>. */
  lunasworkStartInterview: (projectId) => ipcRenderer.invoke('lunaswork:startInterview', { projectId }),
  /** models: optional {role: choice} for this run only. Main confirms natively. Promise<{ok, status} | {ok:false, reason, message?}>. */
  lunasworkStart: (projectId, models) => ipcRenderer.invoke('lunaswork:start', models === undefined ? { projectId } : { projectId, models }),
  /** The kill switch: the running step finishes, then STOP. Promise<{ok, status} | {ok:false, reason, message}>. */
  lunasworkStop: () => ipcRenderer.invoke('lunaswork:stop'),
  /** Promise<{ok, status}>. */
  lunasworkStatus: () => ipcRenderer.invoke('lunaswork:status'),
  /** Quick-adds a `steer` card to the project's to-do list. Promise<{ok} | {ok:false, reason}>. */
  lunasworkSteer: (projectId, text) => ipcRenderer.invoke('lunaswork:steer', { projectId, text }),
  /** LW 2.27 "Ask Luna": a read-only answer about the run. Main trims, caps (500) and rate-limits. Promise<{ok, item} | {ok:false, reason, retryAt?}>. */
  lunasworkAsk: (question) => ipcRenderer.invoke('lunaswork:ask', { question: typeof question === 'string' ? question : '' }),
  /** The last Ask questions with their answers, from the phone and this HUD. Promise<{ok, items:[{id, question, answer?, status, sources, ...}]}>. */
  lunasworkAskHistory: () => ipcRenderer.invoke('lunaswork:askHistory'),
  /** Opens the current run's latest evidence folder - or, with 'playtestOnce', the last Playtester pass's; main resolves and checks the path. */
  lunasworkOpenEvidence: (what) => ipcRenderer.invoke('lunaswork:openEvidence', what === 'playtestOnce' ? { what } : undefined),
  /** "Run Playtester pass": one explore pass outside a run; main confirms natively. Promise<{ok, result} | {ok:false, reason, resetsAt?, error?, detail?, evidence?}>. Progress on onLunasworkEvent as {type:'playtestOnce', stage, projectId}. */
  lunasworkPlaytestOnce: (projectId) => ipcRenderer.invoke('lunaswork:playtestOnce', { projectId }),
  /** LW 2.17a: the current run's HUD dashboard. Promise<{ok, dashboard|null} | {ok:false, reason}>. */
  lunasworkDashboard: () => ipcRenderer.invoke('lunaswork:dashboard'),
  /** One image of config/runs/lunaswork-<runId>/ (file relative to it; main refuses anything outside). Promise<{ok, dataUrl} | {ok:false, reason}>. */
  lunasworkScreenshot: (runId, file) => ipcRenderer.invoke('lunaswork:screenshot', { runId, file }),
  /** "Hand me the wheel": the run pauses at the end of this iteration. runId: the run the panel shows. Promise<{ok, status} | {ok:false, reason}>. */
  lunasworkHandOver: (runId) => ipcRenderer.invoke('lunaswork:handOver', typeof runId === 'string' ? { runId } : {}),
  /** Hands the wheel back (or withdraws the request): manual commits recorded, the run goes on. Same answer. */
  lunasworkHandBack: (runId) => ipcRenderer.invoke('lunaswork:handBack', typeof runId === 'string' ? { runId } : {}),
  /** "Resume now": ends a tool-down, error or God Mode busy wait early (main refuses any other). Same answer. */
  lunasworkResumeNow: (runId) => ipcRenderer.invoke('lunaswork:resumeNow', typeof runId === 'string' ? { runId } : {}),
  /** Answers a pending decision (an option or free text) - what the phone's buttons do. Main checks it the same way; approving a risky one asks natively. Promise<{ok, status} | {ok:false, reason}>. */
  lunasworkAnswer: (runId, id, answer) => ipcRenderer.invoke('lunaswork:answer', {
    runId: typeof runId === 'string' ? runId : '',
    id: Number(id),
    answer: typeof answer === 'string' ? answer : '',
  }),
  // Phone-started chat sessions shown as read-only tabs (src/hostchatipc.js): the
  // renderer names a HUD tab id; main finds the phone session and checks everything.
  /** Promise<{ok, items:[{requestId, tool, summary, preview}]} | {ok:false, reason}>. */
  hostChatPending: (tabId) => ipcRenderer.invoke('hostChat:pending', { tabId: typeof tabId === 'string' ? tabId : '' }),
  /** decision: 'allow' | 'deny' | 'always' ('always' asks natively). Promise<{ok} | {ok:false, reason}>. */
  hostChatApprove: (tabId, requestId, decision) => ipcRenderer.invoke('hostChat:approve', {
    tabId: typeof tabId === 'string' ? tabId : '',
    requestId: typeof requestId === 'string' ? requestId : '',
    decision: typeof decision === 'string' ? decision : '',
  }),
  hostChatSend: (tabId, text) => ipcRenderer.invoke('hostChat:send', { tabId: typeof tabId === 'string' ? tabId : '', text: typeof text === 'string' ? text : '' }),
  hostChatInterrupt: (tabId) => ipcRenderer.invoke('hostChat:interrupt', { tabId: typeof tabId === 'string' ? tabId : '' }),
  hostChatEnd: (tabId) => ipcRenderer.invoke('hostChat:end', { tabId: typeof tabId === 'string' ? tabId : '' }),
  /** A phone tab's approvals or status changed: ({tabId}). Returns an unsubscribe. */
  onHostChatEvent: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('hostChat:event', listener);
    return () => ipcRenderer.removeListener('hostChat:event', listener);
  },
  /** B17 feedback on the current run (the phone's feedback form). Main cleans and caps it; the author is always Mati. Promise<{ok, id, status} | {ok:false, reason}>. */
  lunasworkFeedback: (runId, text) => ipcRenderer.invoke('lunaswork:feedback', {
    runId: typeof runId === 'string' ? runId : '',
    text: typeof text === 'string' ? text : '',
  }),
  // Project queue (B16): a project id only; main checks profile + design pack.
  /** Promise<{ok, queue:[{projectId, label, startCommand, url, addedAt}]} | {ok:false, reason}>. */
  lunasworkQueueList: () => ipcRenderer.invoke('lunaswork:queueList'),
  /** Same answer. */
  lunasworkQueueAdd: (projectId) => ipcRenderer.invoke('lunaswork:queueAdd', { projectId }),
  /** Same answer. */
  lunasworkQueueRemove: (projectId) => ipcRenderer.invoke('lunaswork:queueRemove', { projectId }),
  /** delta: -1 (up) or 1 (down). Same answer. */
  lunasworkQueueMove: (projectId, delta) => ipcRenderer.invoke('lunaswork:queueMove', { projectId, delta }),
  /** {type, status} on every phase transition, wait, resume and stop; {type:'playtestOnce', stage, projectId} during a pass. Returns an unsubscribe function. */
  onLunasworkEvent: (cb) => {
    const listener = (_e, event) => cb(event);
    ipcRenderer.on('lunaswork:event', listener);
    return () => ipcRenderer.removeListener('lunaswork:event', listener);
  },
  // Weekly review (src/weeklyipc.js). A week key and a model only; main
  // decides what is collected, what the model is asked and where mail goes.
  /** Promise<{ok, weeks, entry, model, models, current, generatable, busy, mailOn, gmail}>. */
  lifeWeek: (week) => ipcRenderer.invoke('life:week', { week }),
  /** One model call. {ok:false, reason:'exists'} until overwrite is true. Same answer as lifeWeek. */
  lifeWeekGenerate: (week, overwrite = false) => ipcRenderer.invoke('life:week-generate', { week, overwrite: overwrite === true }),
  /** 'Email it': sends that week's review to the connected Gmail address. */
  lifeWeekEmail: (week) => ipcRenderer.invoke('life:week-email', { week }),
  lifeWeekModel: (model, week) => ipcRenderer.invoke('life:week-model', { model, week }),
  // --- Notification hub (src/hubipc.js) ---
  // Read-only list plus "mark done" by id. Main checks the id against its
  // regex; item actions are whitelisted names the renderer maps to the IPC
  // below - nothing here runs an action named by data.
  /** Promise<{ok, items, done, needs} | {ok:false, reason}>. */
  hubList: () => ipcRenderer.invoke('hub:list'),
  /** Marks one item done. Promise<{ok} | {ok:false, reason}>. */
  hubDone: (id) => ipcRenderer.invoke('hub:done', typeof id === 'string' ? id : ''),
  /** The drawer is showing: main marks its open Needs-you items seen. No payload. Promise<{ok, unseen}>. */
  hubSeen: () => ipcRenderer.invoke('hub:seen'),
  /** Pushed when the list changes: ({items, done, needs, unseen}); returns an unsubscribe. */
  onHubChanged: (cb) => {
    if (typeof cb !== 'function') return () => {};
    const listener = (_e, view) => cb(view);
    ipcRenderer.on('hub:changed', listener);
    return () => ipcRenderer.removeListener('hub:changed', listener);
  },
  /** N7: another PC changed the synced hub Settings. cb() gets no payload - re-read getUiPrefs(). Returns an unsubscribe. */
  onHubPrefsChanged: (cb) => {
    if (typeof cb !== 'function') return () => {};
    const listener = () => cb();
    ipcRenderer.on('hub:prefsChanged', listener);
    return () => ipcRenderer.removeListener('hub:prefsChanged', listener);
  },

  // --- Cloud sync (src/cloudipc.js) ---
  // No payloads except cloudForget's machine name. Main answers from a whitelist: who is logged in and the sync
  // state - never a token. Login opens GitHub in the system browser.
  /** Promise<{ok, configured, loggedIn, user, lastSync, pending, error}>. */
  cloudStatus: () => ipcRenderer.invoke('cloud:status'),
  /** Promise<{ok} | {ok:false, reason}>. Rate-limited in main. */
  cloudLogin: () => ipcRenderer.invoke('cloud:login'),
  /** Promise<{ok}>. */
  cloudLogout: () => ipcRenderer.invoke('cloud:logout'),
  /** Promise<{ok} | {ok:false, reason}>. Rate-limited in main. */
  cloudSyncNow: () => ipcRenderer.invoke('cloud:syncNow'),
  /** Promise<{ok, machines:[{machine, label, updatedAt, self}]} | {ok:false, reason}>. */
  cloudMachines: () => ipcRenderer.invoke('cloud:machines'),
  /** Deletes another PC's cloud rows (never this PC's; checked in main). Promise<{ok, removed} | {ok:false, reason}>. */
  cloudForget: (machine) => ipcRenderer.invoke('cloud:forget', typeof machine === 'string' ? machine : ''),

  // --- Claude setup switcher (src/claudesetupipc.js) ---
  // Machine-wide Claude Code setup profiles (claude-code-setup, `luna-setup use`).
  // Only a profile name crosses; main checks it against the CLI's own list.
  /** Promise<{ok, profiles:[{name, description, active}], stale} | {ok:false, error}>. */
  claudeSetupList: () => ipcRenderer.invoke('claudeSetup:list'),
  /** Promise<{ok, profile, appliedAt, tokens} | {ok:false, error}>; profile null = unmanaged. */
  claudeSetupStatus: () => ipcRenderer.invoke('claudeSetup:status'),
  /** Dry run: Promise<{ok, profile, from, steps, warnings, running, tokens} | {ok:false, error}>. */
  claudeSetupPreview: (name) => ipcRenderer.invoke('claudeSetup:preview', typeof name === 'string' ? name : ''),
  /** Rewrites ~/.claude (with a backup). Same shape as the preview. */
  claudeSetupApply: (name) => ipcRenderer.invoke('claudeSetup:apply', typeof name === 'string' ? name : ''),
  // Antigravity (agy) mirror of the applied setup (src/agysetupmirror.js).
  /** Promise<{ok, available, enabled, profile, mirroredAt, lastError} | {ok:false, error}>. */
  claudeSetupAgyStatus: () => ipcRenderer.invoke('claudeSetup:agyStatus'),
  /** "Also apply to Antigravity": only a boolean crosses. Answers the new status. */
  claudeSetupAgySetEnabled: (on) => ipcRenderer.invoke('claudeSetup:agySetEnabled', on === true),
  /** Mirrors ~/.claude into agy now. Promise<{ok, profile, servers, skills, skipped, warnings} | {ok:false, error}>. */
  claudeSetupAgySync: () => ipcRenderer.invoke('claudeSetup:agySync'),
  // Codex CLI mirror of the applied setup (src/codexsetupmirror.js), same shapes as agy's.
  claudeSetupCodexStatus: () => ipcRenderer.invoke('claudeSetup:codexStatus'),
  claudeSetupCodexSetEnabled: (on) => ipcRenderer.invoke('claudeSetup:codexSetEnabled', on === true),
  claudeSetupCodexSync: () => ipcRenderer.invoke('claudeSetup:codexSync'),

  // --- Host mode in this HUD (src/hostmodeipc.js) ---
  /** action: 'status' | 'start' | 'stop' | 'make-default' (whitelisted in main).
   *  Promise<{ok, on, isDefault, machine} | {ok:false, reason}>. */
  hostMode: (action) => ipcRenderer.invoke('hostMode:run', typeof action === 'string' ? action : ''),

  // --- Highlight extractor (batch clip trimmer) ---
  /** Checks whether ffmpeg is on PATH (not bundled). Promise<{ok, version}>. */
  getFfmpegStatus: () => ipcRenderer.invoke('highlights:ffmpeg-status'),
  /** Native folder picker for the source/output folder. `role` is 'source' or
   *  'output' (only changes the dialog's title/default path); returns the
   *  picked path or null (cancelled). */
  pickHighlightsFolder: (role) => ipcRenderer.invoke('highlights:pick-folder', role),
  /** Starts a batch tail-trim of every clip in sourceFolder into outputFolder.
   *  Payload: {sourceFolder, outputFolder, seconds, extensions}. Returns
   *  immediately (does not wait for the batch to finish); progress streams
   *  over onHighlightProgress. Promise<{ok, jobId, files} | {ok:false, reason}>. */
  runHighlightBatch: (payload) => ipcRenderer.invoke('highlights:run', payload),
  /** Cancels a running batch by job id (fire-and-forget). */
  cancelHighlightBatch: (jobId) => ipcRenderer.send('highlights:cancel', jobId),
  /** Registers a callback with per-file batch progress:
   *  {jobId, event, file?, index?, total?, reason?}. */
  onHighlightProgress: (callback) => {
    ipcRenderer.on('highlights:progress', (_e, payload) => callback(payload));
  },

  // --- Scratchpad (local notepad) ---
  /** Reads the scratchpad content; Promise<string> ('' when empty). */
  getScratchpad: () => ipcRenderer.invoke('scratchpad:read'),
  /** Writes the scratchpad content; Promise<boolean>. */
  saveScratchpad: (text) => ipcRenderer.invoke('scratchpad:write', text),

  // --- Session export (transcript -> Markdown) ---
  /** Renders the given tab's transcript (defaults to the active tab) to a .md
   *  file the user picks in a save dialog.
   *  Promise<{ok:true, path:string} | {ok:false, reason:string}>. */
  exportSession: (sessionId) => ipcRenderer.invoke('session:export', sessionId),

  // --- Clipboard history (opt-in; see src/clipboard.js) ---
  /** Registers a callback with the history: [{text, at}] (newest first). */
  onClipboard: (callback) => {
    ipcRenderer.on('clipboard:update', (_event, list) => callback(list));
  },
  /** Fetches { enabled: boolean, entries: [{text, at}] }. */
  getClipboardState: () => ipcRenderer.invoke('clipboard:state'),
  /** Turns the watcher on/off (persists the pref); Promise<{enabled, entries}>. */
  setClipboardEnabled: (enabled) => ipcRenderer.invoke('clipboard:enable', enabled),
  /** Puts a stored clip back on the system clipboard; Promise<boolean>. */
  copyClipboardEntry: (text) => ipcRenderer.invoke('clipboard:copy', text),
  /** Drops one clip; Promise with the remaining list. */
  removeClipboardEntry: (text) => ipcRenderer.invoke('clipboard:remove', text),
  /** Drops the whole history (and its file); Promise with the empty list. */
  clearClipboard: () => ipcRenderer.invoke('clipboard:clear'),

  // --- Pin-board todos (one list per project) ---
  /** Fetches the named (or active) tab's project list: [{text, done, at}]. */
  getTodos: (sessionId) => ipcRenderer.invoke('todo:read', sessionId),
  /** The same list with its project, for the widget: {projectId, items}. */
  loadTodos: (sessionId) => ipcRenderer.invoke('todo:load', sessionId),
  /** Writes the whole list of the project it was loaded from; Promise<boolean>. */
  saveTodos: (list, sessionId, projectId) => ipcRenderer.invoke('todo:write', list, sessionId, projectId),
  /** A list was changed from outside the widget (Claude via the intake MCP
   *  tools): ({ projectId }). Returns an unsubscribe function. */
  onTodoChanged: (cb) => {
    const listener = (_e, payload) => cb(payload);
    ipcRenderer.on('todo:changed', listener);
    return () => ipcRenderer.removeListener('todo:changed', listener);
  },

  // --- Session signals (drops / usage limits / turn starts; read by autoproceed.js) ---
  /** Usage-limit / connection-drop signal from a session's raw stdout: ({ sessionId, type }). */
  onGodModeSignal: (callback) => {
    ipcRenderer.on('godmode:signal', (_event, payload) => callback(payload));
  },

  // --- God Mode v2 planner (docs/done_docs/DONE_ORCHESTRATOR_PLAN.md slice 3) ---
  /** Plans the tab's project to-dos with a headless `claude -p`: Promise<{ok, plan?, error?}>. */
  // todoAts: the picker's ticked to-dos (`at` values); null = all open ones.
  // Passed as-is: main validates and fails closed on a bad shape.
  // effort: the planner's --effort level; main falls back to 'high' for
  // anything that is not one of src/efforts.js EFFORTS.
  // planner: 'claude' | 'free' (D1) | 'agy'; anything else is sent as 'claude' (main allow-lists it again).
  // model: for the agy planner, an agy family ('agy-opus' / 'agy-neon' / 'agy-argon' / 'agy-hydrogen'); main resolves it live.
  // workers: 'claude' | 'hybrid' | 'free' (F6); main treats anything else as Claude only.
  // model: the Claude planner's model alias; main allow-lists it (anything else = opus).
  // followups: "Sessions may file new to-dos"; only an exact true turns it on (main checks again).
  // modelPool: the "Workers" pool [{model, effort}]; main validates every entry.
  planOrchestra: (sessionId, todoAts, effort, planner, workers, model, followups, modelPool) =>
    ipcRenderer.invoke(
      'orchestra:plan',
      typeof sessionId === 'string' ? sessionId : null,
      Array.isArray(todoAts) ? todoAts : null,
      typeof effort === 'string' ? effort : null,
      planner === 'free' || planner === 'agy' ? planner : 'claude',
      typeof workers === 'string' ? workers : null,
      typeof model === 'string' ? model : null,
      followups === true,
      Array.isArray(modelPool) ? modelPool : null,
    ),
  /**
   * Free God Mode v2 "Plan only" (src/orchestraPlanRunStart.js). Two fixed
   * actions, two fixed channels - main validates every field:
   *   'start'   {request, planner: 'claude'|'free', sessionId?, repoPath?}
   *   'openDoc' {planId, id, projectId?} - a written plan doc
   *   'approve' {planId, projectId?} - "Approve plan": merge + to-dos (F4a)
   * Promise<{ok, plan?, error?}>.
   */
  orchestraPlanRun: (action, payload) => {
    const p = payload && typeof payload === 'object' ? payload : {};
    if (action === 'start') {
      return ipcRenderer.invoke('orchestra:planRun:start', {
        request: typeof p.request === 'string' ? p.request : null,
        planner: typeof p.planner === 'string' ? p.planner : null,
        sessionId: typeof p.sessionId === 'string' ? p.sessionId : null,
        ...(typeof p.repoPath === 'string' ? { repoPath: p.repoPath } : {}),
      });
    }
    if (action === 'openDoc') {
      return ipcRenderer.invoke(
        'orchestra:planRun:openDoc',
        typeof p.planId === 'string' ? p.planId : null,
        typeof p.id === 'string' ? p.id : null,
        orchestraScope(p.projectId),
      );
    }
    if (action === 'approve') {
      return ipcRenderer.invoke('orchestra:planRun:approve', typeof p.planId === 'string' ? p.planId : null, orchestraScope(p.projectId));
    }
    return Promise.resolve({ ok: false, error: 'badAction' });
  },
  // Every call below takes an optional projectId last (one God Mode run per
  // project); without it main uses the active tab's run, or the only one.
  /** Summaries of every project's run: Promise<Array<{projectId, label, planId, ...}>>. */
  listOrchestra: () => ipcRenderer.invoke('orchestra:list'),
  /** A run's plan view, or null. */
  getOrchestra: (projectId) => ipcRenderer.invoke('orchestra:get', orchestraScope(projectId)),
  /** Planning waiting for the Claude limit reset: {state, resumeAt, ...} or null. */
  getOrchestraPlanWait: (projectId) => ipcRenderer.invoke('orchestra:planWait', orchestraScope(projectId)),
  /** Cancels that wait. */
  cancelOrchestraPlanWait: (projectId) => ipcRenderer.invoke('orchestra:cancelPlanWait', orchestraScope(projectId)),
  /** Wait state changes (armed, planning, failed, cleared): cb(state, projectId); returns an unsubscribe. */
  onOrchestraPlanWait: (cb) => {
    const listener = (_e, msg) => cb(msg && typeof msg === 'object' ? msg.state : null, msg && typeof msg === 'object' ? msg.projectId : null);
    ipcRenderer.on('orchestra:planWait', listener);
    return () => ipcRenderer.removeListener('orchestra:planWait', listener);
  },
  /** Approve (ids null) or launch chosen packages; main validates the payload (projectId included). */
  launchOrchestra: (payload) => ipcRenderer.invoke('orchestra:launch', scopedPayload(payload)),
  /** Promise<{ok, error?}> - refused ('runActive') while a worker runs. */
  discardOrchestra: (projectId) => ipcRenderer.invoke('orchestra:discard', orchestraScope(projectId)),
  /** Slice 4: pick a stalled / closed / killed package back up. Only ids cross. */
  retryOrchestra: (planId, id, projectId) =>
    ipcRenderer.invoke(
      'orchestra:retry',
      withProject({ planId: typeof planId === 'string' ? planId : null, id: typeof id === 'string' ? id : null }, projectId),
    ),
  /** Resume a run held for an empty node_modules ('noNodeModules'); main re-checks. Only the plan id crosses. */
  resumeOrchestra: (planId, projectId) =>
    ipcRenderer.invoke('orchestra:resume', withProject({ planId: typeof planId === 'string' ? planId : null }, projectId)),
  /**
   * A run a PC shutdown cut (src/orchestraResume.js): "Resume now", the
   * banner's Cancel and "Pause for shutdown". Only the plan id (and the
   * optional project scope) crosses; main validates both and acts itself.
   */
  resumeInterruptedOrchestra: (planId, projectId) =>
    ipcRenderer.invoke('orchestra:resumeInterrupted', withProject({ planId: typeof planId === 'string' ? planId : null }, projectId)),
  cancelOrchestraResume: (planId, projectId) =>
    ipcRenderer.invoke('orchestra:cancelResume', withProject({ planId: typeof planId === 'string' ? planId : null }, projectId)),
  pauseOrchestraForShutdown: (planId, projectId) =>
    ipcRenderer.invoke('orchestra:pauseForShutdown', withProject({ planId: typeof planId === 'string' ? planId : null }, projectId)),
  /** Slice 4 kill switch for one run: no new workers, Esc to the running ones. */
  killOrchestra: (projectId) => ipcRenderer.invoke('orchestra:kill', orchestraScope(projectId)),
  /**
   * "Abort finish": ends the run's hung finish (merge + tests) once it ran
   * past main's threshold. Only the plan id crosses; main checks the rest.
   */
  abortOrchestraFinalize: (planId, projectId) =>
    ipcRenderer.invoke('orchestra:abortFinalize', withProject({ planId: typeof planId === 'string' ? planId : null }, projectId)),
  /** Cancels a scheduled start (idea #2). Only the plan id crosses. */
  unscheduleOrchestra: (planId, projectId) =>
    ipcRenderer.invoke('orchestra:unschedule', withProject({ planId: typeof planId === 'string' ? planId : null }, projectId)),
  /** Slice 5: integrate + clean up + report by hand; mode 'pr'|'merge'|'branches' (validated in main). */
  finishOrchestra: (planId, integration, projectId) =>
    ipcRenderer.invoke(
      'orchestra:finish',
      withProject(
        { planId: typeof planId === 'string' ? planId : null, integration: typeof integration === 'string' ? integration : null },
        projectId,
      ),
    ),
  /**
   * Live run options, e.g. {sleepOnLimit: true}; main keeps only known
   * boolean flags. Promise<{ok, options?, error?}>.
   */
  orchestraSetOptions: (patch, projectId) =>
    ipcRenderer.invoke('orchestra:set-options', patch && typeof patch === 'object' ? { ...patch } : null, orchestraScope(projectId)),
  /** Cancels the sleep or shutdown countdown: what = 'sleep' | 'shutdown'. */
  cancelOrchestraPower: (what, projectId) =>
    ipcRenderer.invoke('orchestra:cancel-power', what === 'sleep' || what === 'shutdown' ? what : null, orchestraScope(projectId)),
  /** Best-effort "can this PC wake itself": Promise<{ok, reason}>. */
  checkOrchestraWake: (projectId) => ipcRenderer.invoke('orchestra:check-wake', orchestraScope(projectId)),
  /** Idea #5: allow a rule the run logged from a stalled prompt, for future workers. */
  allowOrchestraTool: (rule, projectId) =>
    ipcRenderer.invoke('orchestra:allow', typeof rule === 'string' ? rule : null, orchestraScope(projectId)),
  /** Opens a package's PR in the browser - only the package id crosses; main has the URL. */
  openOrchestraPr: (id, projectId) => {
    if (typeof id === 'string') ipcRenderer.send('orchestra:openPr', id, orchestraScope(projectId));
  },
  /**
   * Opens a settled run's morning report (runs/<id>.md) in the default app.
   * Only the run id crosses; main builds and checks the path.
   * Promise<{ok:true} | {ok:false, error:'badId'|'noReport'|'openFailed'|'noPlan'}>.
   */
  openOrchestraReport: (planId, projectId) =>
    ipcRenderer.invoke('orchestra:openReport', typeof planId === 'string' ? planId : null, orchestraScope(projectId)),
  /**
   * "Resend report email" on a finished run. Only the run id (+ the board's
   * projectId, string or null) crosses; main
   * checks it names a report in the runs folder (src/orchestraFinishIpc.js).
   * Promise<{ok:true} | {ok:false, reason:string}>.
   */
  resendOrchestraEmail: (planId, projectId) =>
    ipcRenderer.invoke('orchestra:resend-email', typeof planId === 'string' ? planId : null, orchestraScope(projectId)),
  /**
   * Commits since the last v* tag in a project's checkout (for "Release now").
   * Only the project id crosses; main maps it to a registered project.
   * Promise<{ok:true, count:number, tag:string} | {ok:false, reason:string}>.
   */
  orchestraUnreleasedCount: (projectId) =>
    ipcRenderer.invoke('orchestra:unreleased-count', typeof projectId === 'string' ? projectId : null),
  /**
   * "Release now" on the finished run (src/releaseCut.js). Only the project
   * id crosses; main checks it is the board's landed run and asks Mati in a
   * native dialog. Promise<{ok:true, version, tag, url} | {ok:false, reason:string}>.
   */
  releaseOrchestraNow: (projectId) => ipcRenderer.invoke('orchestra:release-now', typeof projectId === 'string' ? projectId : null),
  /**
   * Plan changes (new plan, launches, a worker tab closed): cb(view, projectId);
   * returns an unsubscribe. main always names the project (string, or null for
   * a tab with no project); anything else is dropped, never read as null.
   */
  onOrchestraChanged: (cb) => {
    const listener = (_e, msg) => {
      if (msg && typeof msg === 'object' && isScope(msg.projectId)) cb(msg.view || null, msg.projectId);
    };
    ipcRenderer.on('orchestra:changed', listener);
    return () => ipcRenderer.removeListener('orchestra:changed', listener);
  },

  // --- "Don't sleep" switch (runs/kills the keep-awake .bat, src/keepawake.js) ---
  /** Promise<{on, available, reason, error}>. */
  getKeepAwake: () => ipcRenderer.invoke('keepawake:get'),
  /** Turns it on or off; only a boolean crosses the bridge, never a path. */
  setKeepAwake: (on) => ipcRenderer.invoke('keepawake:set', on === true),
  /** Fires when the script stops on its own; returns an unsubscribe. */
  onKeepAwakeChanged: (callback) => {
    const listener = (_event, status) => callback(status);
    ipcRenderer.on('keepawake:changed', listener);
    return () => ipcRenderer.removeListener('keepawake:changed', listener);
  },

  // --- Device panel: microphone mute ---
  /**
   * Reads or changes the default mic's mute state.
   * action: 'get' | 'toggle' | 'mute' | 'unmute'.
   * Promise resolves { muted, available } or null when there is no mic.
   */
  micState: (action) => ipcRenderer.invoke('devices:mic', action),

  // --- Usage meter (5h + week) ---
  /** Registers a callback with usage state: {fiveHour, sevenDay, ...} or {error}. */
  onUsage: (callback) => {
    ipcRenderer.on('usage:update', (_event, usage) => callback(usage));
  },
  /** Forces a usage refresh; Promise with the fresh state. */
  refreshUsage: () => ipcRenderer.invoke('usage:refresh'),

  // --- E1: machine telemetry (RAM / CPU / uptime) ---
  /**
   * Registers a callback with a sample:
   * { at, mem:{total,free,used,percent}|null, cpu:{percent|null,cores,speedMhz|null},
   *   uptime:number|null, load:[1,5,15]|null }.
   * A one-way stream - the renderer never polls the machine itself.
   */
  onTelemetry: (callback) => {
    ipcRenderer.on('telemetry:update', (_event, payload) => callback(payload));
  },

  // --- Media Deck: now-playing (GSMTC) + system volume ---
  /**
   * Registers a callback with a now-playing sample:
   * {title, artist, appId, isPlaying} | null (nothing currently playing).
   */
  onMedia: (callback) => {
    ipcRenderer.on('media:update', (_event, state) => callback(state));
  },
  /**
   * Sends one play/pause/skip/volume command.
   * {type:'transport', action:'play'|'pause'|'toggle'|'next'|'prev'} or
   * {type:'volume', action:'get'|'set'|'mute', value?:number}.
   * Promise resolves with the resulting state (or a boolean for transport).
   */
  mediaCommand: (payload) => ipcRenderer.invoke('media:command', payload),

  // --- D3: whether Claude Code is installed at all ---
  /** Fetches { found: boolean, path: string|null }. */
  getClaudeStatus: () => ipcRenderer.invoke('claude:status'),
  /**
   * Opens the official installation instructions in the browser.
   * Deliberately takes no argument - the address is hardcoded in main.js, so
   * the renderer cannot point at an arbitrary URL to open in the system browser.
   */
  openClaudeDocs: () => ipcRenderer.send('claude:docs'),

  // --- D5: updates (notify, user clicks) ---
  /**
   * Registers a callback with the update state:
   * { state, info: {version, releaseDate, url}|null, percent, error, reason }
   * where state = idle|checking|none|available|downloading|ready|error|unsupported.
   */
  onUpdateState: (callback) => {
    ipcRenderer.on('update:state', (_event, state) => callback(state));
  },
  /** Replays the last known state (+ the app's current version); Promise. */
  getUpdateStatus: () => ipcRenderer.invoke('update:status'),
  /** Manual check for a newer version. Downloads nothing. */
  checkUpdate: () => ipcRenderer.send('update:check'),
  /** User's consent to DOWNLOAD the update. */
  downloadUpdate: () => ipcRenderer.send('update:download'),
  /** Consent to restart and install the downloaded update. */
  installUpdate: () => ipcRenderer.send('update:install'),
  /**
   * Opens the release page in the browser.
   * Deliberately takes no argument - the address is built in main.js (see openClaudeDocs).
   */
  openReleases: () => ipcRenderer.send('update:open-releases'),

  // --- Themes + UI preferences (theme/language) ---
  /** Fetches { themes: [{id,label,vars,terminal}] }. */
  getThemes: () => ipcRenderer.invoke('themes:list'),
  // --- C1: HUD layout presets ---
  /** Fetches { layouts: [{id,label,columns,rows,areas,regionOrder,chrome,slots}], activeLayout }. */
  getLayouts: () => ipcRenderer.invoke('layouts:list'),
  /** Fetches the remembered preferences { theme, lang }. */
  getUiPrefs: () => ipcRenderer.invoke('ui:get'),
  /** Writes partial preferences { theme?, lang? }; returns the new state. */
  setUiPrefs: (partial) => ipcRenderer.invoke('ui:set', partial),
  /** Reads `agy models` again in main: { choices: [{id: 'agy' | 'agy:<id>', name}] }. No payload. */
  agyModels: () => ipcRenderer.invoke('agy:models'),
  /**
   * The God Mode "Workers" pool menu (src/orchestraPool.js poolOptions), read
   * live in main: { models: [{model, available, variants}], free: [{model, name, coding}] }.
   * No payload.
   */
  orchestraPoolOptions: () => ipcRenderer.invoke('orchestra:poolOptions'),
  /**
   * Opens the native terminal background image picker; reads the file IN MAIN
   * (the renderer has no fs access) and returns { dataUrl } (CSP: only
   * data:/'self' in img-src), { error: 'tooLarge' | 'unsupported' }, or null
   * on cancel.
   */
  pickTermBgImage: () => ipcRenderer.invoke('termcustom:pickBgImage'),

  // --- ACTION INJECTOR: renderer -> stdin PTY ---
  /**
   * Pastes multi-line text (bracketed paste) into the session.
   * @param {string} text prompt content
   * @param {boolean} [submit=false] whether to send it right away (append Enter)
   */
  // All injectors accept an optional sessionId. Omitting it targets the active
  // tab - exactly the one the user is looking at.
  pastePrompt: (text, submit = false, sessionId) =>
    ipcRenderer.send('pty:paste', { text, submit, sessionId }),
  /**
   * Saves an image that was PASTED over a terminal pane and pastes its path
   * into the session (Claude Code reads a screenshot by path, not by bitmap).
   *
   * invoke, not send, so the renderer can tell a failed save from a successful
   * one - see src/screenshots.js for why a save can legitimately fail.
   *
   * @param {Uint8Array} bytes the pasted image, straight off the paste event
   * @param {string} mime e.g. 'image/png'
   * @param {string} [sessionId] the tab that was pasted into
   * @returns {Promise<{ok: boolean, path?: string}>}
   */
  pasteScreenshot: (bytes, mime, sessionId) =>
    ipcRenderer.invoke('pty:screenshot', { bytes, mime, sessionId }),
  /** Raw keyboard input (xterm.js onData) into a given tab's PTY. */
  write: (data, sessionId) => ipcRenderer.send('pty:write', { data, sessionId }),
  /** A ready-made command from a GUI button (appends Enter). E.g. runCommand('/compact'). */
  runCommand: (text, sessionId) => ipcRenderer.send('pty:command', { text, sessionId }),
  /** Matches the PTY size to a tab's terminal column/row count. */
  resize: (cols, rows, sessionId) =>
    ipcRenderer.send('pty:resize', { cols, rows, sessionId }),

  // --- Sound feedback ---
  /**
   * Fires a UI sound/voice cue by key, e.g. 'sfx.navClick', 'voice.done'.
   * @param {string} key
   */
  playSound: (key) => ipcRenderer.send('sound:play', { key }),
  /** Raw bytes of one file in assets/keysounds/ (keysynth.js's sample
   * engine) - the renderer's CSP blocks fetch() outright, so this goes
   * through the main process like every other local resource. Resolves to
   * null if the file is missing. */
  readKeysound: (name) => ipcRenderer.invoke('keysynth:read', name),
});
