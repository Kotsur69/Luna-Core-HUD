// ============================================================================
// LunaCore - headless host mode (main)
// ----------------------------------------------------------------------------
// docs/done_docs/DONE_REMOTE_HOST_PLAN.md, "Host runtime". `LunaCore --host` starts Electron
// without the HUD window: a tray icon ("Luna host · <machine> · default",
// Stop, Open log) and only the cloud auth / sync, snapshots, usage, git
// station and host modules. None of the Windows-only HUD code is loaded, so
// the same entry runs on macOS. Electron (not plain Node) keeps safeStorage
// for the cloud session.
//
//   boot()        called first thing by main.js: takes the single-instance
//                 lock and decides 'host' (run here), 'quit' (another copy
//                 has the lock and takes over) or 'hud' (main.js carries on)
//   startHost()   the runtime: tray, keep-awake, heartbeat (`host` snapshot
//                 every 30 s), the command loop, clones of missing repos
//
// First run (src/hostsetup.js): no cloud session -> the HUD's GitHub browser
// login; then, with no phone in host-keys.local.json, the pairing window
// (src/hostpairing.js). Until both are done the tray says "Needs setup" and
// the host neither heartbeats, clones nor claims commands.
//
// A second `--host` launch while the HUD runs switches the running app into
// host mode (its windows hide, Stop brings them back). A second plain launch
// behaves as before.
// ============================================================================

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createHostLog } = require('./hostlog');
const { resolvePlatform, defaultShell } = require('./platform');
const { hydrateProcessPath, resolveLoginShellPath, macFallbackPaths, mergePathEntries } = require('./shellPath');

const HOST_FLAG = '--host';
const DEFAULT_FLAG = '--make-default';
// Added by the Luna's Work watchdog task: start LunaCore only if it is not running.
const WATCHDOG_FLAG = '--lunaswork-watchdog';
const REPOS_EVERY_MS = 10 * 60 * 1000;
const USAGE_PUT_EVERY_MS = 5 * 60 * 1000;
const LOGIN_CHECK_MS = 5000;
const PRUNE_EVERY_MS = 6 * 60 * 60 * 1000;
const MAX_LOG_BYTES = 2 * 1024 * 1024;
const STOP_QUIT_TIMEOUT_MS = 2000;
/** A HUD the headless host opened itself: it runs without the lock the host holds. */
const BESIDE_FLAG = '--beside-host';
const LOCK_RETRY_MS = 3 * 1000;
/** Each failed retry reaches the lock holder: silence this long means that HUD is gone. */
const BESIDE_SEEN_MS = 4 * LOCK_RETRY_MS;
/** main.js: a widget check God Mode runs next to the live HUD. It drives nothing. */
const PROBE_FLAG = '--luna-probe';

// ---- pure parts (test/hostmain.test.js) ------------------------------------

/** argv -> {host, makeDefault}. Only the exact flags count. */
function parseHostArgs(argv) {
  const list = Array.isArray(argv) ? argv.filter((a) => typeof a === 'string') : [];
  const host = list.includes(HOST_FLAG);
  return { host, makeDefault: host && list.includes(DEFAULT_FLAG) };
}

/** A launch by the Luna's Work watchdog task (src/lunasworkMachine.js). */
function isWatchdogLaunch(argv) {
  return Array.isArray(argv) && argv.includes(WATCHDOG_FLAG);
}

/** A launch meant to run next to the lock holder: a probe, or a HUD beside a headless host. */
const runsBeside = (argv) => Array.isArray(argv) && (argv.includes(BESIDE_FLAG) || argv.includes(PROBE_FLAG));

/**
 * What this process does at startup. Without the lock it leaves: a second HUD
 * would restore the same God Mode and Luna's Work runs and write the same
 * files as the first. The lock holder answers for it (decideSecondInstance).
 */
function decideBoot({ host, gotLock, beside = false }) {
  if (host) return gotLock ? 'host' : 'quit';
  return gotLock || beside ? 'hud' : 'quit';
}

/**
 * The lock holder's answer to a second launch. `headless`: a `--host` run,
 * which has no window to show, so it opens a HUD beside itself.
 * @param {{mode: 'hud'|'host', headless?: boolean, argv: string[]}} s
 * @returns {'switch'|'make-default'|'show'|'open-hud'|'ignore'}
 */
function decideSecondInstance({ mode, headless = false, argv }) {
  const args = parseHostArgs(argv);
  // The watchdog only asks "are you running?"; it must never steal the focus.
  if (!args.host && (isWatchdogLaunch(argv) || runsBeside(argv))) return 'ignore';
  if (!args.host) return headless ? 'open-hud' : 'show';
  if (mode === 'hud') return 'switch';
  return args.makeDefault ? 'make-default' : 'ignore';
}

/** The tray's first line. */
function trayLabel({ machine, isDefault }) {
  return `Luna host · ${machine}${isDefault ? ' · default' : ''}`;
}

/** Skill scan result (skills.js) -> names. */
const skillNames = (scan) =>
  (scan && Array.isArray(scan.categories) ? scan.categories : []).flatMap((c) => (Array.isArray(c.skills) ? c.skills.map((s) => s && s.name) : []));

/**
 * A hostcommands.js row (cleanRow) -> hostauth.js verifyCommand(): the signed
 * fields are exactly the row's, so what runs is what was signed.
 */
function commandVerifier(auth) {
  return async (row) =>
    auth.verifyCommand({
      grant: row.grant,
      command: { host: row.host, kind: row.kind, payload: row.payload, nonce: row.nonce, expires_at: row.expiresAt },
      sig: row.sig,
    });
}

// ---- runtime ---------------------------------------------------------------

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/** Mirrors console.log / console.error into the host log ("Open log"). */
let teed = false;
function teeConsole(file) {
  if (teed) return; // a second switch into host mode must not wrap console twice
  teed = true;
  const origError = console.error.bind(console);
  // Rotates whenever the file passes the cap, not only here at start.
  const hostLog = createHostLog(file, { maxBytes: MAX_LOG_BYTES, onError: (what, err) => origError(`[hostmain] log ${what} failed:`, err.message) });
  for (const name of ['log', 'error']) {
    const orig = console[name].bind(console);
    console[name] = (...args) => {
      orig(...args);
      hostLog.append(`${new Date().toISOString()} ${args.map(String).join(' ')}`);
    };
  }
}

/** Slash command names from ~/.claude/commands/*.md. */
function commandNames(home = os.homedir()) {
  try {
    return fs
      .readdirSync(path.join(home, '.claude', 'commands'))
      .filter((f) => f.endsWith('.md'))
      .map((f) => f.slice(0, -3));
  } catch {
    return [];
  }
}

/** MCP server names from ~/.claude.json. */
function mcpNames(home = os.homedir()) {
  const { collectServers } = require('./mcphealth');
  try {
    return collectServers(readJson(path.join(home, '.claude.json'))).map((s) => s.name);
  } catch {
    return [];
  }
}

/** Synced projects with this host's local path: [{id, name, path, remote}]. */
function syncedProjects() {
  const { projectFiles, resolveStoredPath } = require('./projects');
  const { createProjectsProvider } = require('./projectsync');
  const { normalizeText } = require('./localized');
  const { units } = createProjectsProvider(projectFiles()).read(Date.now());
  return units.map(([k, v]) => {
    const label = normalizeText(v.label);
    return {
      id: k.slice('proj:entry:'.length),
      name: typeof label === 'string' ? label : label.en || label.pl || '',
      path: resolveStoredPath(v.path),
      remote: v.remote || null,
    };
  });
}

/**
 * The claude CLI's env for host jobs: the session env with CLI directories on
 * PATH (`~/.local/bin` on Windows/Linux; login-shell PATH + Homebrew +
 * `~/.local/bin` on macOS via `src/shellPath.js`).
 * @param {{platform?: string, baseEnv?: object, homeDir?: string, shell?: string, execFileSync?: Function}} [opts]
 */
function jobEnv(opts = {}) {
  const { buildSessionEnv } = require('./sessionenv');
  const targetPlatform = resolvePlatform(opts);
  const hasCustom = Boolean(
    opts && (opts.baseEnv || opts.homeDir || opts.execFileSync || opts.shell || targetPlatform !== process.platform),
  );
  const env = buildSessionEnv(opts.baseEnv || process.env, {});
  const home =
    typeof opts.homeDir === 'string' && opts.homeDir.trim()
      ? opts.homeDir.trim()
      : (targetPlatform === 'darwin' && typeof env.HOME === 'string' && env.HOME.trim()) || os.homedir();
  const key = Object.keys(env).find((k) => k.toLowerCase() === 'path') || 'PATH';

  if (targetPlatform === 'darwin') {
    const resolvedPath = hasCustom
      ? resolveLoginShellPath({
          platform: 'darwin',
          env,
          homeDir: home,
          shell: opts.shell || defaultShell({ platform: 'darwin', env }),
          execFileSync: opts.execFileSync,
        }).path
      : mergePathEntries([hydrateProcessPath().path, env[key] || '', ...macFallbackPaths(home)], ':');
    return { ...env, [key]: resolvedPath };
  }

  const p = targetPlatform === 'win32' ? path.win32 : path.posix;
  const binDir = p.join(home, '.local', 'bin');
  const sep = targetPlatform === 'win32' ? ';' : ':';
  const parts = (env[key] || '').split(sep);
  return parts.some((entry) => entry.toLowerCase() === binDir.toLowerCase()) ? env : { ...env, [key]: binDir + sep + (env[key] || '') };
}

/**
 * The agy profile's env for a host job on model 'agy' (src/agyprofile.js),
 * read from the profiles file when the job runs; null = no agy profile.
 */
function agyJobEnv() {
  const { loadProfiles, getProfile } = require('./profiles');
  const { agyProfileId, agyEnv } = require('./agyprofile');
  const profiles = loadProfiles();
  const id = agyProfileId(profiles);
  return id ? agyEnv(getProfile(profiles, id)) : null;
}

/** The real dependencies of src/hostactions.js in this process. */
function actionDeps({ cloud, repos, puts, configSync, after, env = jobEnv }) {
  const { app } = require('electron');
  const { createNews } = require('./missionnews');
  const { loadNews } = require('./missionnewsstore');
  const { runJob } = require('./missionrunner');
  const { readUiPrefs } = require('./uiprefs');
  const { loadRepoList, fetchDir } = require('./gitstation');
  const { addProject } = require('./projects');
  return {
    news: createNews({ linksFile: () => path.join(app.getPath('userData'), 'news-links.json') }),
    loadNews,
    runJob,
    model: () => readUiPrefs().missionModel,
    env,
    agyEnv: agyJobEnv,
    lang: () => readUiPrefs().lang,
    snapshots: () => cloud.snapshots,
    repoDirs: () => loadRepoList().repos,
    fetchDir,
    refreshRepos: () => puts.repos.refresh(),
    cloneRepo: (url) => repos.clone(url),
    folderExists: (url) => Boolean(repos.dirOf({ remote: url })),
    addProject,
    onProjectsChanged: () => {
      if (configSync) configSync.soon();
      after();
    },
  };
}

/**
 * Starts host mode in this process.
 * @param {{electron: object, machine: string, makeDefault?: boolean,
 *   cloud?: object|null, onStop?: () => void, chatTabs?: object|null,
 *   godmode?: object|null, memory?: object|null}} opts
 *   cloud = the HUD's running cloud (switch mode), else one is started here;
 *   onStop = what Stop does instead of quitting (switch mode: show the HUD);
 *   chatTabs = the HUD's read-only tabs for phone sessions (switch mode only);
 *   onDefaultSet = runs after a default write when there is no own configSync;
 *   godmode = the HUD's phone God Mode (src/hostgodmode.js, switch mode only):
 *   without it every godmode.* command is refused with needsHud;
 *   memory = the HUD's phone memory inbox (src/hostmemory.js, switch mode only):
 *   without it every memory.* command is refused with needsHud
 */
function startHost({ electron, machine, makeDefault = false, cloud: given = null, onStop = null, chatTabs = null, onDefaultSet = null, godmode = null, memory = null, platform: injectedPlatform = process.platform }) {
  const targetPlatform = resolvePlatform(injectedPlatform);
  const { app, BrowserWindow, Tray, Menu, shell, dialog, powerSaveBlocker, nativeImage } = electron;
  const { execFile } = require('child_process');
  const paths = require('./paths');
  const { startCloud } = require('./cloudsync');
  const { startConfigSync } = require('./configsync');
  const { createSnapshotPuts } = require('./snapshotputs');
  const { readAllRepos } = require('./gitstation');
  const { loadSkills } = require('./skills');
  const { UsageWatcher } = require('./usage');
  const { usageSnapshot } = require('./usagesnapshot');
  const { hostSnapshot, HEARTBEAT_MS } = require('./hostsnapshot');
  const { createHostCommands } = require('./hostcommands');
  const { createHostRepos, readOwners, readChatDirs, readReposRoot } = require('./hostrepos');
  const { writeDefault, readDefault } = require('./hostdefault');
  const { createHostAuth, phoneSites } = require('./hostauth');
  const { createHostPairing, hasPairedPhone, forgetAll } = require('./hostpairing');
  const { createPairWindow } = require('./hostpairwindow');
  const { encodeQr } = require('./qrcode');
  const { pairLink } = require('./hostcanon');
  const { decideSetup, hostText, langOf, setupLine, confirmPairing, pairWindowText } = require('./hostsetup');
  const { createHostActions } = require('./hostactions');
  const { createHostChat } = require('./hostchat');
  const { createKnownSessions } = require('./hostsessions');
  const { createHostEvents } = require('./hostevents');
  const { createHostPush } = require('./hostpush');
  const { needsHudHandlers } = require('./hostgodmode');
  const { needsHudMemoryHandlers } = require('./hostmemory');
  const { spawn } = require('child_process');
  const { randomUUID } = require('crypto');

  // Headless `--host` returns from main.js before the HUD's hydrateProcessPath()
  // runs, so hydrate macOS login-shell PATH here as well (no-op off darwin).
  if (targetPlatform === 'darwin' && process.platform === 'darwin') hydrateProcessPath();

  paths.ensureUserDir();
  const logFile = path.join(app.getPath('logs'), 'host.log');
  teeConsole(logFile);
  console.log(`[hostmain] host mode on ${machine}${given ? ' (switched from the HUD)' : ''}`);

  const defaultFile = paths.local('host-default.local.json');
  const keysPath = paths.local('host-keys.local.json');
  const prefs = require('./uiprefs').readUiPrefs();
  const lang = langOf(prefs.lang || app.getLocale());
  // Where the phone app lives. Read once: a new address needs host mode off and on.
  const sites = phoneSites(prefs.pwaUrl);
  const tx = (key, vars) => hostText(lang, key, vars);
  const cloud = given || startCloud({ machine });
  const configSync = given ? null : startConfigSync({ cloud, onChanged: (names) => names.includes('projects') && syncRepos() });

  const blocker = powerSaveBlocker.start('prevent-app-suspension');
  const timers = [];
  const timeouts = [];
  const every = (fn, ms) => {
    const t = setInterval(fn, ms);
    timers.push(t);
    return t;
  };

  const hostLocal = () => readJson(paths.local('host.local.json'));
  const hostEnv = () => jobEnv({ platform: targetPlatform });
  const repos = createHostRepos({
    execFile,
    platform: targetPlatform,
    reposRoot: readReposRoot(hostLocal(), { platform: targetPlatform }),
    env: hostEnv,
    owners: () => readOwners(hostLocal()),
    chatDirs: () => readChatDirs(hostLocal(), { platform: targetPlatform }),
  });
  const puts = createSnapshotPuts({
    snapshots: () => cloud.snapshots,
    loggedIn: () => cloud.status().loggedIn,
    machine,
    readAll: readAllRepos,
    historyFile: () => null,
  });
  let skills = [];
  // Re-read on every heartbeat: loadSkills() is a cached promise, and a rescan
  // (e.g. after a Claude setup switch) replaces it, so the phone follows the
  // active setup instead of the one the host booted with.
  function refreshSkills() {
    loadSkills()
      .then((scan) => {
        skills = skillNames(scan);
      })
      .catch((err) => console.error('[hostmain] skill scan failed:', err.message));
  }
  refreshSkills();

  function setDefault() {
    try {
      writeDefault(defaultFile, machine);
      // Switch mode has no configSync of its own: the HUD's pushes host:default.
      if (configSync) configSync.soon();
      else if (onDefaultSet) onDefaultSet();
    } catch (err) {
      console.error('[hostmain] --make-default failed:', err.message);
    }
    refreshTray();
  }

  function listProjects() {
    try {
      return syncedProjects();
    } catch (err) {
      console.error('[hostmain] project list unreadable:', err.message);
      return [];
    }
  }

  async function syncRepos() {
    if (setupState() !== 'ready') return;
    await repos.sync(listProjects());
    heartbeat();
  }

  function heartbeat() {
    if (setupState() !== 'ready') return refreshTray();
    const statuses = repos.statuses();
    const { createRepoKeys } = require('./missionrepokey');
    const keys = createRepoKeys();
    // A repo a phone chat would be refused in (e.g. `home` = ~) is not offered at all.
    const list = listProjects().filter((p) => repos.offeredToPhone(p)).map((p) => {
      const dir = repos.dirOf(p);
      const key = dir ? keys.resolve(dir).key : null;
      return { id: p.id, key: key && key.startsWith('git:') ? key : null, name: p.name, cloned: Boolean(dir), status: statuses.get(p.id) || null };
    });
    const snap = hostSnapshot(
      {
        version: app.getVersion(),
        os: targetPlatform,
        isDefault: readDefault(defaultFile) === machine,
        godmode: Boolean(godmode),
        memory: Boolean(memory),
        repos: list,
        skills,
        commands: commandNames(),
        mcp: mcpNames(),
        sessions: chat ? chat.sessions() : [],
      },
      Date.now(),
    );
    cloud.snapshots.put('host', snap).catch((err) => console.error('[hostmain] heartbeat failed:', err.message));
    refreshSkills();
    refreshTray();
  }

  // ---- live chat (src/hostchat.js), its events and push notifications ----
  const push = cloud.client ? createHostPush({ invoke: (body) => cloud.client.functions.invoke('push', { body }), machine, log: console.error }) : null;
  const events = cloud.client ? createHostEvents({ client: cloud.client, host: machine, log: console.error }) : null;
  const chat = events
    ? createHostChat({
        spawn,
        randomUUID,
        events,
        known: createKnownSessions(paths.local('host-sessions.local.json')),
        platform: targetPlatform,
        env: hostEnv,
        // Only a project of this host's own list, under the repos root or host.local.json
        // chatDirs: the phone sends an id, never a path, and a synced path alone is not trusted.
        repoDir: (repoId) => {
          const p = listProjects().find((x) => x.id === repoId);
          return p ? repos.chatDirOf(p) : null;
        },
        notify: (kind, info) => {
          if (push) push.chat(kind, info);
        },
        onSessionsChanged: () => heartbeat(),
        log: console.error,
      })
    : null;
  const detachTabs = chat && chatTabs ? chatTabs.attach(chat) : null;
  // planReady / planFailed for phone-started God Mode plans (HUD host mode only).
  const detachGodmode = godmode && push ? godmode.attach((kind, info) => push.plan(kind, info)) : null;
  const pruneEvents = () => {
    if (events && setupState() === 'ready') events.prune().catch((err) => console.error('[hostmain] event prune failed:', err.message));
  };

  // ---- signed commands (src/hostactions.js, src/hostchat.js, src/hostgodmode.js, src/hostmemory.js) ----
  const auth = createHostAuth({ host: machine, keysPath, noncesPath: paths.local('host-nonces.local.json'), sites, log: console.error });
  const handlers = {
    ...createHostActions(actionDeps({ cloud, repos, puts, configSync, after: heartbeat, env: hostEnv })),
    ...(chat ? chat.handlers : {}),
    ...(godmode ? godmode.handlers : needsHudHandlers()),
    ...(memory ? memory.handlers : needsHudMemoryHandlers()),
  };
  const commands = cloud.client ? createHostCommands({ client: cloud.client, host: machine, verify: commandVerifier(auth), handlers, log: console.error }) : null;
  let commandsOn = false;

  // ---- setup: login, then pairing ----
  function setupState() {
    const s = cloud.status();
    return decideSetup({ configured: s.configured !== false && Boolean(cloud.client), loggedIn: s.loggedIn, paired: hasPairedPhone(keysPath) });
  }
  const pairing = cloud.client
    ? createHostPairing({
        client: cloud.client,
        host: machine,
        keysPath,
        rpId: sites[0].rpId,
        confirm: ({ code, label, qr }) => confirmPairing({ dialog, app, platform: targetPlatform, lang, machine, code, label, qr }),
        onPaired: () => {
          followSetup();
          syncRepos();
        },
        onScanned: () => pairWindow.close(),
        onClosed: () => {
          pairWindow.close();
          refreshTray();
        },
        // Not showErrorBox: that would freeze the whole HUD until it is read.
        onLeaked: () => dialog.showMessageBox({ type: 'warning', title: tx('leakedTitle'), message: tx('leakedMessage') }).catch(() => {}),
        log: console.error,
      })
    : null;
  const pairWindow = createPairWindow({
    BrowserWindow,
    text: pairWindowText(lang, machine),
    nextQr: () => {
      const secret = pairing.newSecret();
      return secret ? encodeQr(pairLink({ site: sites[0].url, host: machine, secret })) : null;
    },
    onNoCamera: () => openCodePairing(),
    onUserClose: () => pairing.close(),
  });
  let pairingOffered = false;

  function focusHostApp() {
    if (targetPlatform === 'darwin' && app && typeof app.focus === 'function') {
      app.focus({ steal: true });
    }
  }

  /** The QR code on this screen. @returns {boolean} false when nobody is logged in to the cloud */
  function openPairing() {
    if (!pairing || !cloud.status().loggedIn) return false;
    pairing.open('qr');
    refreshTray();
    focusHostApp();
    // A phone app address too long for a QR code: the 6 digits still work.
    if (!pairWindow.show()) openCodePairing();
    return true;
  }

  /** The way without a camera: type this computer's name, compare 6 digits. */
  function openCodePairing() {
    pairWindow.close();
    pairing.open('code');
    refreshTray();
    focusHostApp();
    dialog
      .showMessageBox({
        type: 'info',
        title: tx('pairHintTitle'),
        message: tx('pairHint', { machine }),
        ...(targetPlatform === 'win32' ? { noLink: true } : {}),
      })
      .catch(() => {});
  }

  async function forgetPhones() {
    focusHostApp();
    const { response } = await dialog.showMessageBox({
      type: 'warning',
      title: tx('forgetTitle'),
      message: tx('forgetMessage'),
      buttons: [tx('forgetConfirm'), tx('cancel')],
      defaultId: 1,
      cancelId: 1,
      ...(targetPlatform === 'win32' ? { noLink: true } : {}),
    });
    if (response !== 0) return;
    try {
      forgetAll(keysPath);
    } catch (err) {
      // The keys are still there: say so, and don't pretend the phones are gone.
      console.error('[hostmain] forgetting the phones failed:', err.message);
      dialog.showErrorBox(tx('forgetTitle'), tx('forgetFailed', { error: err.message }));
      return;
    }
    auth.forgetGrants();
    console.log('[hostmain] every paired phone forgotten');
    followSetup();
  }

  /** Commands run only once set up; the first time pairing is due it opens by itself. */
  function followSetup() {
    const state = setupState();
    const ready = Boolean(commands) && state === 'ready';
    if (ready && !commandsOn) commands.start();
    if (!ready && commandsOn) commands.stop();
    commandsOn = ready;
    if (state === 'pair' && !pairingOffered) {
      pairingOffered = true;
      openPairing();
    }
    if (state !== 'pair' && state !== 'ready' && pairing) pairing.close();
    refreshTray();
    return state;
  }

  function login() {
    cloud.login().then(followSetup, (err) => console.error('[hostmain] login failed:', err.message));
  }

  // ---- usage (the HUD already puts it in switch mode) ----
  let usageWatcher = null;
  if (!given) {
    let latest = null;
    const putUsage = () => {
      const snap = usageSnapshot(latest);
      if (!snap) return;
      cloud.snapshots.put('usage', snap).catch(() => {});
      if (push && cloud.status().loggedIn) push.usage(snap);
    };
    usageWatcher = new UsageWatcher((usage) => {
      latest = usage;
      putUsage();
    });
    usageWatcher.start();
    every(putUsage, USAGE_PUT_EVERY_MS);
  }

  // ---- tray ----
  let tray = null;
  function refreshTray() {
    if (!tray) return;
    const state = setupState();
    const ready = state === 'ready';
    const label = trayLabel({ machine, isDefault: readDefault(defaultFile) === machine });
    tray.setToolTip(ready ? label : `${label} · ${tx('needsSetup')}`);
    const pairOpen = Boolean(pairing && pairing.isOpen());
    tray.setContextMenu(
      Menu.buildFromTemplate([
        { label, enabled: false },
        { label: ready ? setupLine(lang, state) : `${tx('needsSetup')}: ${setupLine(lang, state)}`, enabled: false },
        { type: 'separator' },
        ...(state === 'login' ? [{ label: tx('login'), click: () => login() }] : []),
        ...(pairing && cloud.status().loggedIn ? [{ label: pairOpen ? tx('pairOpen') : tx('pair'), enabled: !pairOpen, click: () => openPairing() }] : []),
        ...(pairOpen ? [{ label: tx('pairCancel'), click: () => pairing.close() }] : []),
        { label: tx('forget'), enabled: hasPairedPhone(keysPath), click: () => forgetPhones().catch((err) => console.error('[hostmain] forget failed:', err.message)) },
        ...(readDefault(defaultFile) === machine ? [] : [{ label: tx('makeDefault'), click: () => setDefault() }]),
        { type: 'separator' },
        { label: tx('openLog'), click: () => shell.openPath(logFile) },
        { label: tx('stop'), click: () => stop() },
      ]),
    );
  }
  const icon = nativeImage.createFromPath(path.join(__dirname, '..', 'assets', 'icon-yellow.png'));
  tray = new Tray(icon.isEmpty() ? icon : icon.resize({ width: 16, height: 16 }));
  // Only now: setDefault() refreshes the tray, which must exist by then.
  if (makeDefault) setDefault();
  refreshTray();

  // First run: the GitHub login in the browser, same flow as the HUD.
  timeouts.push(setTimeout(() => {
    if (setupState() === 'login') login();
  }, LOGIN_CHECK_MS));

  every(() => {
    followSetup();
    heartbeat();
  }, HEARTBEAT_MS);
  every(syncRepos, REPOS_EVERY_MS);
  every(pruneEvents, PRUNE_EVERY_MS);
  timeouts.push(setTimeout(() => {
    if (followSetup() !== 'ready') return;
    syncRepos();
    puts.repos.refresh();
    pruneEvents();
  }, LOGIN_CHECK_MS * 2));

  let stopped = false;
  function stop() {
    if (stopped) return;
    stopped = true;
    console.log('[hostmain] host mode stopped');
    timers.forEach(clearInterval);
    timeouts.forEach(clearTimeout);
    if (commands) commands.stop();
    if (detachTabs) detachTabs();
    if (detachGodmode) detachGodmode();
    const stoppingChat = chat ? chat.stopAll() : null;
    if (pairing) pairing.close();
    if (usageWatcher) usageWatcher.stop();
    if (configSync) configSync.stop();
    if (powerSaveBlocker.isStarted(blocker)) powerSaveBlocker.stop(blocker);
    if (tray) tray.destroy();
    tray = null;
    if (onStop) {
      onStop();
      return;
    }
    if (stoppingChat && typeof stoppingChat.then === 'function') {
      let quitCalled = false;
      const finishQuit = () => {
        if (quitCalled) return;
        quitCalled = true;
        clearTimeout(quitTimer);
        app.quit();
      };
      const quitTimer = setTimeout(finishQuit, STOP_QUIT_TIMEOUT_MS);
      if (typeof quitTimer.unref === 'function') quitTimer.unref();
      stoppingChat.then(finishQuit, finishQuit);
      return;
    }
    app.quit();
  }

  return { stop, setDefault, pair: openPairing };
}

/** The HUD's host switch (src/hostswitch.js) wired to this process. */
function hudSwitch({ electron, machine, hud, platform = process.platform }) {
  const { createHostSwitch } = require('./hostswitch');
  return createHostSwitch({
    machine,
    startHost: (opts) => startHost({ electron, platform, ...opts }),
    hud,
    windows: () => electron.BrowserWindow.getAllWindows(),
    // Required on use: boot() runs before any HUD module loads.
    isDefault: () => require('./hostdefault').readDefault(require('./paths').local('host-default.local.json')) === machine,
  });
}

// Set by boot() in a HUD launch; null in a headless host.
let hudControl = null;

/** Brings the running HUD to the front, whatever state its windows are in. */
function showWindows(windows) {
  for (const w of windows) {
    if (w.isDestroyed()) continue;
    if (w.isMinimized()) w.restore();
    w.show();
    w.focus();
  }
}

/** Opens a HUD next to a headless host, once: a HUD still running is left alone. */
function hudOpener({ spawnImpl, execPath = process.execPath, argv = process.argv, dev = Boolean(process.defaultApp) }) {
  let child = null;
  return () => {
    if (child && child.exitCode === null && child.signalCode === null) return false;
    child = spawnImpl(execPath, [...(dev ? argv.slice(1, 2) : []), BESIDE_FLAG], { detached: true, stdio: 'ignore' });
    child.on('error', (err) => {
      console.error('[hostmain] opening the HUD failed:', err.message);
      child = null;
    });
    child.unref();
    return true;
  };
}

/** The running HUD's host switch, for src/hostmodeipc.js. Null outside the HUD. */
const hostControl = () => hudControl;

/**
 * main.js's first call. Takes the single-instance lock and routes the launch.
 * @param {{argv: string[], hud: () => ({cloud: object|null})}} opts
 *   hud() = the running HUD's cloud, for a switch into host mode
 * @returns {'host'|'quit'|'hud'}
 */
function boot({ argv, hud, electron: injectedElectron, hostname, platform: injectedPlatform, startHost: startHostImpl, spawnHud } = {}) {
  const electron = injectedElectron || require('electron');
  const { app } = electron;
  const targetPlatform = resolvePlatform(injectedPlatform);
  const runStartHost = startHostImpl || startHost;
  const { machineName } = require('./missionledgersync');
  const args = parseHostArgs(argv);
  const gotLock = app.requestSingleInstanceLock();
  const decision = decideBoot({ host: args.host, gotLock, beside: runsBeside(argv) });
  if (decision === 'quit') {
    // The lock holder answers (second-instance below): it comes to the front or
    // switches into host mode.
    app.quit();
    return decision;
  }
  const machine = machineName(typeof hostname === 'string' ? hostname : os.hostname());
  // Headless `--host` run; host mode inside the HUD lives in `control`.
  let host = null;
  const control = hudSwitch({ electron, machine, hud, platform: targetPlatform });
  if (decision === 'hud') hudControl = control;
  const mode = () => (host || control.isOn() ? 'host' : decision);

  // A HUD beside a headless host takes the lock over once that host stops, or the
  // next launch would start a second HUD next to it.
  if (!gotLock && decision === 'hud' && Array.isArray(argv) && argv.includes(BESIDE_FLAG)) {
    const retry = setInterval(() => {
      if (app.requestSingleInstanceLock()) clearInterval(retry);
    }, LOCK_RETRY_MS);
    if (typeof retry.unref === 'function') retry.unref();
  }
  // Electron tells only the lock holder about a second launch.
  if (gotLock || decision === 'hud') {
    const openHud = hudOpener({ spawnImpl: spawnHud || require('child_process').spawn });
    // Closing takes a moment. A launch in that moment gets a fresh start after it.
    let leaving = false;
    let again = false;
    let besideSeenAt = -Infinity;
    app.on('before-quit', () => (leaving = true));
    app.on('second-instance', (_event, commandLine) => {
      const what = decideSecondInstance({ mode: mode(), headless: decision === 'host', argv: commandLine });
      if (Array.isArray(commandLine) && commandLine.includes(BESIDE_FLAG)) besideSeenAt = Date.now();
      // One HUD beside the host, also when an earlier host opened it.
      if (what === 'open-hud' && Date.now() - besideSeenAt > BESIDE_SEEN_MS) openHud();
      if (what === 'show' && !leaving) showWindows(electron.BrowserWindow.getAllWindows());
      if (what === 'show' && leaving && !again) {
        again = true;
        app.relaunch();
      }
      if (what === 'make-default') {
        // A headless host still starting has host === null: wait for it, never
        // reach the HUD switch (main.js returned early, its hud() would throw).
        if (host) host.setDefault();
        else if (decision === 'hud') control.makeDefault();
      }
      if (what !== 'switch') return;
      // Only once the HUD is up: its cloud must exist, or a second one would start.
      app.whenReady().then(() => {
        control.start({ makeDefault: parseHostArgs(commandLine).makeDefault, hideWindows: true });
      });
    });
  }

  if (decision === 'host') {
    // No window ever opens: closing nothing must not quit, Stop does.
    app.on('window-all-closed', () => {});
    app.whenReady().then(() => {
      if (targetPlatform === 'darwin' && app.dock && typeof app.dock.hide === 'function') app.dock.hide();
      host = runStartHost({ electron, machine, makeDefault: args.makeDefault, platform: targetPlatform });
    }).catch((err) => {
      // No window and no tray: holding the lock would block every later --host.
      console.error('[hostmain] host mode failed to start:', err && err.message);
      app.quit();
    });
  }
  return decision;
}

module.exports = { WATCHDOG_FLAG, isWatchdogLaunch, boot, startHost, hostControl, jobEnv, parseHostArgs, decideBoot, decideSecondInstance, hudOpener, trayLabel, skillNames, commandVerifier, actionDeps };
