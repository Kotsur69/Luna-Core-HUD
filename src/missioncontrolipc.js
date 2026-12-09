// ============================================================================
// LunaCore - Mission Control IPC (main process)
// ----------------------------------------------------------------------------
// Wires the mission:* channels to the mail and calendar jobs, and the agenda
// to the Google Calendar API client (src/gcal.js - no model call), the
// GitHub telemetry to the gh CLI (src/missiongithub.js), and News to the
// vendored Agent-Reach bridge plus a Haiku summary (src/missionnews.js), and the
// weekly / daily brief (src/missionbrief.js, mission:brief*). Lives outside
// main.js on purpose (main.js is far past the file-size guideline); main.js
// only calls registerMissionIpc() once.
//
// Calendar channels live in missioncalipc.js and News in missionnewsipc.js;
// this file builds the shared helpers and services and hands them over.
//
// State held here, and why:
//   - lastPreview: the validated mail preview. mission:mail-apply only trashes
//     ids found in it (see missionmail.js approvedTrashIds) - the renderer can
//     tick and untick, but it cannot introduce a thread id of its own.
//   - busy: one job per kind at a time. A double-click must not start two
//     overlapping inbox scans, each costing a full model call.
// ============================================================================

'use strict';

const { runJob, JOB_MODELS, DEFAULT_MISSION_MODEL } = require('./missionrunner');
const { choiceOf, reportModelChoices, parseChoice } = require('./reportmodel');
const { sharedAgyModels } = require('./agymodels');
const { isAgyModel } = require('./workerModels');
const { loadMissionConfig } = require('./missionconfig');
const mail = require('./missionmail');
const { createGmailInbox } = require('./gmailinbox');
const { createGcal } = require('./gcal');
const { createWeather } = require('./missionweather');
const { createGithub } = require('./missiongithub');
const { createTrending, buildDescribePrompt, parseDescription } = require('./missiontrending');
const { createNews } = require('./missionnews');
const newsStore = require('./missionnewsstore');
const projectStore = require('./missionprojects');
const { createBrief, createBriefStore, defaultSources, KINDS: BRIEF_KINDS } = require('./missionbrief');
const { LANGS, localIsoNow, typedFailure } = require('./missionipcshared');
const { registerCalendarIpc, defaultPickClientFile } = require('./missioncalipc');
const { registerNewsIpc } = require('./missionnewsipc');

/** The real ledger: this PC's ~/.claude/projects, priced with config/rates.json. */
function defaultLedgerService(cloudSnapshots) {
  const os = require('os');
  const path = require('path');
  const { createLedger } = require('./missionledger');
  const { createRepoKeys } = require('./missionrepokey');
  const { createLedgerService } = require('./missionledgerservice');
  const sync = require('./missionledgersync');
  const { loadRates } = require('./rates');
  const { createCommits } = require('./missioncommits');
  // Pinned (and unpinned) projects' folder aliases catch sessions from repos no longer on this PC.
  const { resolve } = createRepoKeys({ aliases: () => projectStore.pinnedAliases(projectStore.aliasEntries(projectStore.loadProjects())) });
  return createLedgerService({
    ledger: createLedger({ root: path.join(os.homedir(), '.claude', 'projects'), resolveKey: resolve }),
    // Focus time: own commits in config/repos.local.json, keyed like the transcripts.
    commits: createCommits({ resolveKey: resolve }),
    store: projectStore,
    sync,
    loadRates,
    machine: sync.machineName(os.hostname()),
    // Other PCs' ledgers through the cloud's `snapshots` table (cloudsnapshots.js).
    cloud: cloudSnapshots,
  });
}

/** The brief's real inputs: this module's ledger / calendar / weather plus the local stores. */
function defaultBriefSources({ getLedger, gcal, weather, projectNames }) {
  const { repoStats, openTodos } = require('./weeklycollect');
  return defaultSources({
    ledgerRange: (req) => getLedger().range(req),
    gcal,
    weather,
    loadMissionConfig,
    repoStats,
    listRepos: () => require('./gitstation').loadRepoList().repos,
    readTodoStore: () => require('./todo').readStore(),
    openTodos,
    projectNames,
    loadGoals: () => require('./lifegoals').loadGoals(),
    loadWeekly: () => require('./weeklyreview').createWeeklyStore().load(),
    localIsoNow,
  });
}

/** Minimum gap between two links opened from the renderer. */
const OPEN_GAP_MS = 500;
/** Min gap between two brief runs of one kind started from the renderer. */
const BRIEF_GAP_MS = 60 * 1000;

const TIMEOUTS = { preview: 300000, apply: 180000, parse: 60000, news: 180000, describe: 90000 };

/** A GmailError keeps its typed reason; anything else is logged and made generic. */
function gmailFailure(err) {
  if (err && typeof err.reason === 'string' && (err.reason.startsWith('gmail-') || err.reason === 'rate-limited')) {
    return { ok: false, reason: err.reason };
  }
  console.error('[mission] gmail inbox failed:', err && err.message);
  return { ok: false, reason: 'gmail-failed' };
}

/** The inbox grant's status for the widget; a broken token store reads as not connected. */
function inboxStatus(gmailInbox) {
  try {
    return gmailInbox.status();
  } catch (err) {
    console.error('[mission] gmail inbox status failed:', err && err.message);
    return { configured: false, connected: false, email: null };
  }
}

/**
 * @param {{ipcMain:object, getModel:()=>string, getEnv:()=>Record<string,string>,
 *          getAgyEnv?:()=>Record<string,string>|null, run?:Function,
 *          gcal?:object, github?:object, news?:object, store?:object, openExternal?:(url:string)=>void}} deps
 *   getAgyEnv: the agy profile's env (null = none) for jobs on model 'agy';
 *   asked only when the picked model is agy.
 *   gmailInbox: the Gmail API client (src/gmailinbox.js) the inbox cleanup
 *   reads and trashes through when the picked model is agy (no connector there).
 *   Everything after getEnv is injectable so tests can exercise the handlers
 *   without a CLI, Python, the network, the disk or a browser.
 */
function registerMissionIpc({
  ipcMain,
  getModel,
  getEnv,
  getAgyEnv = () => null,
  run = runJob,
  gcal = createGcal(),
  weather = createWeather(),
  github = createGithub(),
  trending = createTrending(),
  news = createNews({
    linksFile: () => require('path').join(require('electron').app.getPath('userData'), 'news-links.json'),
  }),
  store = newsStore,
  openExternal = (url) => require('electron').shell.openExternal(url),
  ledgerService = null,
  cloudSnapshots = () => null,
  projects = projectStore,
  pickClientFile = defaultPickClientFile,
  briefStore = createBriefStore(),
  briefSources = null,
  projectNames = () => new Map(),
  onResume = null,
  agyModels = sharedAgyModels(),
  gmailInbox = createGmailInbox(),
}) {
  // Built on first use: requiring it is cheap, but tests never need the real one.
  let ledger = ledgerService;
  const getLedger = () => ledger || (ledger = defaultLedgerService(cloudSnapshots));
  let lastPreview = null;
  // When lastPreview was scanned: the notification hub keys its item by it.
  let lastPreviewAt = 0;
  /** key -> name of the projects in the last ledger report, for mission:project-pin. */
  let knownProjects = new Map();
  const busy = new Set();
  let lastOpenAt = 0;

  /** Opens what `resolve` maps the renderer's key to - throttled, so a
   *  misbehaving renderer cannot fire a burst of browser tabs. */
  const openResolved = (resolve) => (_event, key) => {
    const url = resolve(key);
    const now = Date.now();
    if (!url || now - lastOpenAt < OPEN_GAP_MS) return;
    lastOpenAt = now;
    openExternal(url);
  };

  // agy and its 'agy:<id>' variants are valid picks: runJob runs the lean jobs
  // on them and refuses the mail ones. A variant is checked by shape here;
  // execAgy checks its id against the live `agy models` list before it runs.
  const model = () => {
    const m = getModel();
    return JOB_MODELS.includes(m) || isAgyModel(m) ? m : DEFAULT_MISSION_MODEL;
  };

  /** Runs `fn` under the per-kind busy guard; always resolves. */
  async function guarded(kind, fn) {
    if (busy.has(kind)) return { ok: false, reason: 'busy' };
    busy.add(kind);
    try {
      return await fn();
    } catch (err) {
      console.error(`[mission] ${kind} failed:`, err && err.message);
      return { ok: false, reason: 'generic' };
    } finally {
      busy.delete(kind);
    }
  }

  // W6 brief: weekly on its own (start()), daily on 'Brief me'. Same runner,
  // same minimal env; its only tools are Gmail's read-only search + get.
  const brief = createBrief({
    store: briefStore,
    run: (opts) => run(opts),
    getEnv,
    // A brief on an agy model runs lean in the agy profile's env (no Gmail there).
    getAgyEnv,
    onResume,
    sources: briefSources || defaultBriefSources({ getLedger, gcal, weather, projectNames }),
  });

  const job = (kind, prompt, opts) => {
    const m = model();
    const agyEnv = isAgyModel(m) ? getAgyEnv() : null;
    return run({ prompt, model: m, env: getEnv(), agyEnv, timeoutMs: TIMEOUTS[kind], ...opts });
  };

  ipcMain.handle('mission:config', () => {
    const { calendar } = loadMissionConfig();
    return {
      model: model(),
      // [{id, name}]: the Claude models, plain agy and the cached `agy models` list.
      models: reportModelChoices(agyModels),
      categories: calendar.categories,
      days: calendar.days,
      // Trackday events default to the trackday calendar in quick add.
      weatherCategory: calendar.weather.category,
      gcal: gcal.status(),
      // The inbox cleanup's own Gmail grant, used when the model is agy.
      gmailInbox: inboxStatus(gmailInbox),
    };
  });

  /**
   * The inbox scan on agy: main lists the threads through the Gmail API, agy
   * only sorts them as text (a lean, tool-less job), and the preview keeps
   * Gmail's own sender and subject. Nothing is trashed here.
   */
  async function agyMailPreview(rules) {
    if (!inboxStatus(gmailInbox).connected) return { ok: false, reason: 'gmail-inbox-not-connected' };
    let threads;
    try {
      threads = await gmailInbox.listInbox({ query: mail.inboxQuery(rules.query), max: rules.maxThreads });
    } catch (err) {
      return gmailFailure(err);
    }
    // An empty inbox needs no model call.
    if (threads.length === 0) return { ok: true, preview: { summary: '', trash: [], flag: [], needsCall: [], source: 'gmail-api' }, costUsd: null };
    const res = await job('preview', mail.buildMailClassifyPrompt(rules, localIsoNow(), threads), { lean: true });
    if (!res.ok) return res;
    const preview = mail.previewFromClassification(res.answer, threads, rules.keepSenders);
    if (!preview) return { ok: false, reason: 'bad-json', costUsd: res.costUsd };
    return { ok: true, preview, costUsd: res.costUsd };
  }

  /** Apply for a preview that came from the Gmail API: one trash call per approved id, no model. */
  async function apiMailApply(approved) {
    const trashed = [];
    const failed = [];
    for (const threadId of approved) {
      try {
        await gmailInbox.trashThread(threadId);
        trashed.push(threadId);
      } catch (err) {
        failed.push({ threadId, error: gmailFailure(err).reason });
      }
    }
    return { ok: true, trashed, failed, costUsd: null };
  }

  ipcMain.handle('mission:mail-preview', () =>
    guarded('preview', async () => {
      const { mail: rules } = loadMissionConfig();
      // A new scan retires the old preview: if this one fails, Apply has nothing
      // stale to act on.
      lastPreview = null;
      if (isAgyModel(model())) {
        const res = await agyMailPreview(rules);
        if (res.ok) {
          lastPreview = res.preview;
          lastPreviewAt = Date.now();
        }
        return res;
      }
      const res = await job('preview', mail.buildMailPreviewPrompt(rules, localIsoNow()), {
        allowed: mail.PREVIEW_TOOLS,
      });
      if (!res.ok) return res;
      const preview = mail.parseMailPreview(res.answer);
      if (!preview) {
        // The prompt asks for no `error` field: one means the model had no Gmail tools.
        const toolError = res.answer && typeof res.answer.error === 'string';
        return { ok: false, reason: toolError ? 'no-connector' : 'bad-json', costUsd: res.costUsd };
      }
      lastPreview = preview;
      lastPreviewAt = Date.now();
      return { ok: true, preview: lastPreview, costUsd: res.costUsd };
    })
  );

  ipcMain.handle('mission:mail-apply', (_event, ids) =>
    guarded('apply', async () => {
      const approved = mail.approvedTrashIds(ids, lastPreview);
      if (approved.length === 0) return { ok: false, reason: 'nothing-approved' };
      // A preview read through the Gmail API is trashed through it too, whatever
      // model is picked now; a connector preview goes back through the connector.
      let res;
      let result;
      if (lastPreview.source === 'gmail-api') {
        res = await apiMailApply(approved);
        result = { trashed: res.trashed, failed: res.failed };
      } else {
        res = await job('apply', mail.buildMailApplyPrompt(approved), { allowed: mail.APPLY_TOOLS });
        if (!res.ok) return res;
        result = mail.parseMailApply(res.answer, approved);
      }
      // Trashed threads leave the preview, so a second Apply cannot re-send them.
      const gone = new Set(result.trashed);
      const keep = (r) => !gone.has(r.threadId);
      lastPreview = {
        ...lastPreview,
        trash: lastPreview.trash.filter(keep),
        needsCall: lastPreview.needsCall.filter(keep),
      };
      return { ok: true, ...result, costUsd: res.costUsd };
    })
  );

  registerCalendarIpc({ ipcMain, guarded, job, gcal, weather, pickClientFile });

  // The inbox cleanup's Gmail grant (gmail.modify, its own token): browser
  // consent on connect, revoked at Google on disconnect.
  ipcMain.handle('mission:gmail-inbox-connect', () =>
    guarded('gmail-inbox-connect', async () => {
      try {
        await gmailInbox.connect();
        // A reconnect may be another account: the old preview's ids must not reach Apply.
        if (lastPreview && lastPreview.source === 'gmail-api') lastPreview = null;
        return { ok: true, gmailInbox: inboxStatus(gmailInbox) };
      } catch (err) {
        return gmailFailure(err);
      }
    })
  );

  ipcMain.handle('mission:gmail-inbox-disconnect', () =>
    guarded('gmail-inbox-connect', async () => {
      try {
        await gmailInbox.disconnect();
        // The preview's thread ids were read under that grant: Apply must not outlive it.
        if (lastPreview && lastPreview.source === 'gmail-api') lastPreview = null;
        return { ok: true, gmailInbox: inboxStatus(gmailInbox) };
      } catch (err) {
        return gmailFailure(err);
      }
    })
  );

  // GitHub telemetry through the `gh` CLI (src/missiongithub.js) - free.
  ipcMain.handle('mission:github', () =>
    guarded('github', async () => {
      try {
        return { ok: true, github: await github.fetch() };
      } catch (err) {
        return typedFailure('github', err, 'gh-failed');
      }
    })
  );

  // The renderer names an item id from the last fetch, never a URL.
  ipcMain.on('mission:github-open', openResolved((id) => github.urlFor(id)));

  // GitHub Trending, scraped from the public page (src/missiontrending.js) - free.
  // The renderer names a period ('daily' | 'weekly' | 'monthly'); main checks it.
  ipcMain.handle('mission:trending', (_event, period) =>
    guarded('trending', async () => {
      try {
        return { ok: true, trending: await trending.fetch(typeof period === 'string' ? period : undefined) };
      } catch (err) {
        return typedFailure('trending', err, 'trending-failed');
      }
    })
  );

  ipcMain.on('mission:trending-open', openResolved((id) => trending.urlFor(id)));

  // One lean Haiku job over the repo README: req {id, lang}. The id must come from
  // the last trending fetch - the renderer cannot name a repo of its own.
  ipcMain.handle('mission:trending-describe', (_event, req) =>
    guarded('trending-describe', async () => {
      const input = await trending.describeInput(req && req.id);
      if (!input) return { ok: false, reason: 'bad-input' };
      const lang = LANGS.includes(req && req.lang) ? req.lang : 'pl';
      const res = await job('describe', buildDescribePrompt(input, lang), { lean: true });
      if (!res.ok) return res;
      const description = parseDescription(res.answer);
      if (!description) return { ok: false, reason: 'bad-json', costUsd: res.costUsd };
      return { ok: true, description, costUsd: res.costUsd };
    })
  );

  // ---- Ledger: Claude spend per project (src/missionledgerservice.js) - free ----

  // req: {resetsAt} - epoch ms of the weekly reset from the usage poll. Only
  // that number crosses; the service re-checks it is plausible.
  ipcMain.handle('mission:ledger', (_event, req) =>
    guarded('ledger', async () => {
      const resetsAt = req && typeof req.resetsAt === 'number' && Number.isFinite(req.resetsAt) ? req.resetsAt : null;
      const report = await getLedger().report({ resetsAt });
      if (report && report.ok && Array.isArray(report.projects)) {
        knownProjects = new Map(report.projects.filter((p) => p.key !== 'other').map((p) => [p.key, p.name]));
      }
      return report;
    })
  );

  // {key, cls}: cls 'work' | 'fun' | 'other' | null. The store validates both.
  ipcMain.handle('mission:project-class', (_event, req) => {
    try {
      projects.setClass(req && req.key, req && req.cls !== undefined ? req.cls : null);
      return { ok: true };
    } catch (err) {
      console.error('[mission] project class rejected:', err && err.message);
      return { ok: false, reason: 'bad-input' };
    }
  });

  // {key, pinned}: the key must be a project of the last ledger report (the
  // renderer can only pin what it was shown); the name comes from that report.
  ipcMain.handle('mission:project-pin', (_event, req) => {
    const key = req && req.key;
    if (typeof key !== 'string' || !knownProjects.has(key) || typeof (req && req.pinned) !== 'boolean') {
      return { ok: false, reason: 'bad-input' };
    }
    try {
      projects.setPin(key, req.pinned, knownProjects.get(key));
      return { ok: true };
    } catch (err) {
      console.error('[mission] project pin rejected:', err && err.message);
      return { ok: false, reason: 'bad-input' };
    }
  });

  registerNewsIpc({ ipcMain, guarded, job, openResolved, news, store, cloudSnapshots, brief });

  // ---- Brief (src/missionbrief.js): weekly on its own, daily on click ----

  // The brief's model is a report model (src/reportmodel.js): a Claude model,
  // which reads Gmail through the claude.ai connector, or an agy model, which
  // runs without mail. The view sends its picker id and the live choices.
  const briefView = (req) => {
    const s = briefStore.load();
    const pick = (kind) => {
      const keys = Object.keys(s[kind]).sort().reverse();
      const want = req && typeof req[kind] === 'string' ? req[kind] : null;
      return { keys, entry: s[kind][want && s[kind][want] ? want : keys[0]] || null };
    };
    return { ok: true, weekly: pick('weekly'), daily: pick('daily'), model: choiceOf(s.model), models: reportModelChoices(agyModels), busy: BRIEF_KINDS.filter((k) => brief.isBusy(k)) };
  };
  const safeBriefView = (req) => {
    try {
      return briefView(req);
    } catch (err) {
      console.error('[mission] brief view failed:', err && err.message);
      return { ok: false, reason: 'generic' };
    }
  };

  // req: {weekly?, daily?} - history keys to show; anything else shows the newest.
  ipcMain.handle('mission:brief', (_event, req) => safeBriefView(req));

  // req: {kind: 'weekly' | 'daily', overwrite}. 'exists' until the renderer
  // confirms a Regenerate. One call per kind at a time (brief's own guard).
  // A brief is a paid call with Gmail tools: one start per kind per minute,
  // whatever the renderer sends.
  const lastBriefAt = new Map();
  ipcMain.handle('mission:brief-run', async (_event, req) => {
    const kind = req && BRIEF_KINDS.includes(req.kind) ? req.kind : null;
    if (!kind) return { ok: false, reason: 'bad-input' };
    if (req.overwrite !== true && brief.has(kind)) return { ok: false, reason: 'exists' };
    const at = Date.now();
    if (at - (lastBriefAt.get(kind) || -Infinity) < BRIEF_GAP_MS) return { ok: false, reason: 'rate-limited' };
    const res = await brief.generate(kind, { overwrite: req.overwrite === true });
    // 'exists' / 'busy' never reached the model, so they do not start the cooldown.
    if (res.ok || !['exists', 'busy'].includes(res.reason)) lastBriefAt.set(kind, at);
    return res.ok ? safeBriefView({}) : res;
  });

  // req: {model} - a choice id, checked against the Claude models and the live `agy models`.
  ipcMain.handle('mission:brief-model', async (_event, req) => {
    try {
      const rm = await parseChoice(req && req.model, agyModels);
      if (!rm) return { ok: false, reason: 'bad-input' };
      briefStore.setModel(rm);
      return safeBriefView({});
    } catch (err) {
      console.error('[mission] brief model change failed:', err && err.message);
      return { ok: false, reason: 'bad-input' };
    }
  });

  // The same ledger and GitHub reader for the Life dashboard's score
  // (src/lifeipc.js), so transcripts and commits are scanned by one cache.
  return {
    ledger: { report: (req) => getLedger().report(req), range: (req) => getLedger().range(req) },
    github,
    brief,
    // The notification hub (src/hubipc.js): how many threads of the last scan
    // still wait for Mati's call. Counts only - no sender or subject leaves.
    mailNeeds: () => (lastPreview && Array.isArray(lastPreview.needsCall) ? { needsCall: lastPreview.needsCall.length, at: lastPreviewAt } : null),
  };
}

module.exports = { registerMissionIpc, localIsoNow };
