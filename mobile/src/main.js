// ============================================================================
// LunaCore phone - entry
// ----------------------------------------------------------------------------
// Logged out -> login screen. Logged in -> shell + the page in the URL hash
// (Today, Mission, to-dos, Life or Body), pulled again when the app comes back to the foreground
// (a PC may have changed things since), when the network comes back (queued
// writes go out) and shortly after a realtime change (phase 4d). Offline the app
// opens on what this device keeps, with a notice, also when the stored session
// has expired; one the server refused leads to the login screen.
// ============================================================================

import './styles.css';
import { cloudConfig, createCloud } from './cloud.js';
import { renderLogin } from './views/login.js';
import { mountShell, pageFromHash } from './shell.js';
import { mountTodos } from './views/todos.js';
import { mountLife } from './views/life.js';
import { mountToday } from './views/today.js';
import { mountMission } from './views/mission.js';
import { mountBody } from './views/body.js';
import { mountRepos } from './views/repos.js';
import { mountGodmode } from './views/godmode.js';
import { mountLunasWork } from './views/lunaswork.js';
import { mountMemory } from './views/memory.js';
import { mountPair } from './views/pair.js';
import { mountHost } from './views/host.js';
import { mountChat } from './views/chat.js';
import { hostList, menuSessions, chatRoute } from './hostmodel.js';
import { readLabels } from './sessionlabels.js';
import { createRunner } from './views/hostrun.js';
import { createCoalescer } from './coalesce.js';
import { keepFresh } from './freshness.js';
import { createLine } from './line.js';
import { restorePush } from './push.js';
import { keepPairLink, restorePairLink } from './pairlink.js';
import { t } from './i18n.js';

const VIEWS = { today: mountToday, mission: mountMission, todos: mountTodos, life: mountLife, body: mountBody, repos: mountRepos, godmode: mountGodmode, lunaswork: mountLunasWork, memory: mountMemory, host: mountHost, pair: mountPair, chat: mountChat };
/** A burst of realtime events (a PC pushing 500 units) becomes one pull. */
const REALTIME_DEBOUNCE_MS = 1500;
/** ... but a change that keeps changing still shows this often. */
const REALTIME_MAX_WAIT_MS = 4000;
/** An open chat follows Claude while it writes (the host sends text about every 300 ms). */
const CHAT_DEBOUNCE_MS = 250;
const CHAT_MAX_WAIT_MS = 1000;
/** A host heartbeats every 30 s (and at once when a chat exits); past this its own list is current. */
const ENDED_HIDE_MS = 60 * 1000;
const root = document.getElementById('app');
const config = cloudConfig();
// The shell exists only once logged in; the hooks reach it through this.
let shellRef = null;
/** Set by showApp: the session was read or refreshed, look at the line again. */
let onSession = () => {};
const cloud = config
  ? createCloud(config, {
      onPending: (n) => shellRef?.setPending(n),
      onRejected: () => shellRef?.toast(t('rejected'), true),
    })
  : null;
let shownUser = null;

function showApp(user) {
  if (shownUser === user.id) return;
  shownUser = user.id;
  restorePairLink();
  let view = null;
  let menuSeq = 0;
  /** The menu's running sessions; a failed pull keeps the last list. */
  async function refreshMenu() {
    const mine = ++menuSeq;
    try {
      const [hostRows, rows] = await Promise.all([cloud.snapshots('host'), cloud.hostSessions()]);
      if (mine !== menuSeq) return;
      shell.setSessions(menuSessions(rows, hostList(hostRows, Date.now()), readLabels(), recentlyEnded()));
    } catch {
      // Offline or not paired yet: the menu just has no session list.
    }
  }
  // The menu's swipe-to-end: the same signed chat.end as the chat page's End button.
  const runMenu = createRunner({ cloud, toast: (m, bad) => shell.toast(m, bad), onBusy: () => {} });
  // Sessions ended from this phone (id -> when): off the menu at once, before the host's
  // heartbeat catches up. The mark expires, so a session resumed later shows again.
  const endedHere = new Map();
  const recentlyEnded = () => new Set([...endedHere].filter(([, at]) => Date.now() - at < ENDED_HIDE_MS).map(([id]) => id));
  async function endSession(s) {
    if (!(await runMenu(s.host, 'chat.end', { sessionId: s.sessionId }))) return;
    endedHere.set(s.sessionId, Date.now());
    shell.toast(t('chatEndedToast'));
    refreshMenu();
    if (pageFromHash() === 'chat') view.refresh();
  }
  const shell = mountShell(root, {
    onDrawerOpen: refreshMenu,
    onEndSession: endSession,
    who: user.user_metadata?.user_name || user.email || '',
    current: pageFromHash(),
    onNavigate: (id) => {
      if (location.hash !== `#${id}`) location.hash = id;
    },
    onSync: async () => {
      if ((await line.check()) === 'offline') return shell.toast(t('pullFailed'), true);
      await view.refresh();
      shell.toast(t('synced'));
    },
    onLogout: async () => {
      const waiting = await cloud.pending().catch(() => 0);
      if (waiting && !confirm(t('confirmLogoutPending'))) return;
      shownUser = null;
      await cloud.logout().catch(() => {});
      location.reload();
    },
  });
  function show(id) {
    shell.setPage(id);
    // A fresh host per page: a late pull of the page left behind renders into a detached node.
    const host = document.createElement('div');
    shell.main.replaceChildren(host);
    view = VIEWS[id](host, { cloud, toast: shell.toast, route: chatRoute(location.hash), setHeader: shell.setHeader });
    view.refresh();
  }
  shellRef = shell;
  show(pageFromHash());
  refreshMenu();
  cloud.pending().catch(() => {});

  /** Queued writes of every scope go out first, then the page pulls. */
  const resync = () => cloud.flushAll().finally(() => view.refresh());
  const line = createLine({ reachable: cloud.reachable, onChange: shell.setOffline });
  /** Back in front or back on the network: pull, or say that the app is offline. */
  async function comeBack() {
    if ((await line.check()) === 'offline') return;
    restorePush(cloud);
    await resync();
  }
  // An expired session comes back a while after the network does: only then is there something to pull.
  onSession = async () => {
    if ((await line.check()) === 'back') await resync();
  };
  line.check();
  restorePush(cloud);
  const inChat = () => pageFromHash() === 'chat';
  cloud.onChange(
    createCoalescer({
      run: () => (document.visibilityState === 'visible' ? view.refresh() : null),
      wait: () => (inChat() ? CHAT_DEBOUNCE_MS : REALTIME_DEBOUNCE_MS),
      maxWait: () => (inChat() ? CHAT_MAX_WAIT_MS : REALTIME_MAX_WAIT_MS),
    }),
  );
  keepFresh({ mayReload: () => pageFromHash() !== 'pair' && !document.activeElement?.matches?.('input, textarea, select') });
  window.addEventListener('hashchange', () => show(pageFromHash()));
  window.addEventListener('online', comeBack);
  window.addEventListener('offline', () => line.check());
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') comeBack();
  });
}

async function boot() {
  if (!cloud) {
    renderLogin(root, { onLogin: null });
    return;
  }
  // The PKCE redirect lands here with ?code=; supabase-js swaps it for a
  // session on its own and reports it through onAuth. Work is deferred out
  // of the callback: supabase-js holds its auth lock while it runs.
  cloud.onAuth((u) => {
    setTimeout(async () => {
      if (u) {
        showApp(u);
        onSession();
      } else if (shownUser) {
        // Signed out elsewhere or the session was revoked: drop the cached copy.
        shownUser = null;
        await cloud.logout({ keepQueued: true }).catch(() => {});
        location.reload();
      }
    }, 0);
  });
  const user = await cloud.opening();
  if (user) showApp(user);
  else {
    keepPairLink();
    renderLogin(root, { onLogin: () => cloud.login() });
  }
}

boot();
