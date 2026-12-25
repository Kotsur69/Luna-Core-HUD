// ============================================================================
// LunaCore - usage limits meter (5h + weekly)
// ----------------------------------------------------------------------------
// Data arrives on IPC usage:update (a GET against the CLI's OAuth endpoint -
// zero tokens). The renderer keeps the last payload and counts down to the
// reset from resetsAt locally, so a language switch and the ticking clock
// refresh the UI without a new request.
//
// A2: converted to the widget contract, following modules/ports.js. The split
// is the one every conversion uses - `lastGoodUsage` is APP state and stays at
// module scope (the bus channel replays, so a remount repaints from it at once
// instead of flashing "checking limits..."), while `els` belongs to the mount
// and is null whenever this block is off screen.
//
// The one real leak this fixes: the 30 s countdown used to be a module-level
// setInterval that nothing could ever stop.
//
// STALE-WHILE-ERROR: a transient 'unavailable' read (network blip, one bad
// poll) used to wipe the bars and show an error sentence instead, so the tile
// looked like it kept disappearing every few polls. Now the bars always
// render from the last GOOD payload (lastGoodUsage); a transient error only
// leaves the "updated Xs ago" tooltip to grow instead of resetting - see
// renderFreshness(). Only 'reauth' (no valid token) and 'off' (feature
// disabled) still take over the whole tile, because those are real, lasting
// states the next 15 s heartbeat (src/usage.js UsageWatcher) can't fix on
// its own - the user has to do something (run `claude`, flip the flag).
//
// SEVERAL CLAUDE ACCOUNTS: once an account in Settings has a usage login,
// the Claude view becomes one compact grid grouped by window: the window
// label once per group, then one line per account (dot on the one new work
// runs on, name, bar, percent, reset), plus one muted line per account that
// needs attention. See visibleAccounts() / groupUsageRows() / usageGrid().
// The name of an account new work does not run on is a button: a click makes
// it the active one (switchToAccount()). An account's reserve caps (Settings,
// src/accountreserve.js) show as a tick on its bar; a row at its cap is dimmed
// like a spent one (rowDimState() kind 'reserve').
//
// PER TAB KIND: a Codex / GLM / ... tab shows only that provider's block
// (selectVisibleUsage()). A Claude tab and an Antigravity (agy) tab show the
// Claude accounts and/or the Google account agy runs on, as chosen in
// Settings -> Usage limits shown (uiprefs usageVisibility; defaults: Claude
// tab = Claude only, agy tab = Google only). See usagevisibility.js.
// ============================================================================

'use strict';

import { t, loc } from './util.js';
import { onLangChange, onUsageUpdate, onActiveProfile, onUsageVisibility } from './bus.js';
import { defineWidget } from './registry.js';
import { everyVisible } from './visibletimer.js';
import { usageTabKind, googleUsageEntry, visibleUsageSources } from './usagevisibility.js';
import { agyUsageRowOrder, agyAlwaysListedUsageRows } from '../../agyFamilies.mjs';

/** How often the "resets in ..." labels are recomputed (locally, no request). */
const COUNTDOWN_MS = 30000;

/** How often the "updated Xs ago" tooltip ticks (locally, no request). */
const FRESHNESS_MS = 1000;

// Elements of the current mount, or null when this widget is not on screen.
let els = null;
let lastGoodUsage = null; // last payload WITH status==='ok' - what the bars render from
let lastError = null; // status value of most recent error/unconfigured payload
// Other configured providers (src/providerusage.js). Only the watcher's
// payload carries them; a refresh-button read without the field keeps these.
let lastOthers = [];
// Profile id of the active terminal tab (bus replay), null with no tab.
let activeProfileId = null;
// One entry per stored Claude account (src/claudeaccountusage.js). Like
// `others`, only the watcher's payload carries it; a payload without the
// field keeps the last list.
let lastAccounts = [];
// The stored usageVisibility (Settings, bus replay); null = the defaults.
let usageVisibility = null;

/**
 * The accounts the tile draws: all of them once at least one has a usage
 * login, none while nothing is connected (the tile then shows the single
 * ~/.claude read exactly as before).
 * @param {Array<object>} accounts the payload's `accounts` list
 * @returns {Array<object>}
 */
export function visibleAccounts(accounts) {
  const list = Array.isArray(accounts) ? accounts.filter((a) => a && typeof a === 'object') : [];
  return list.some((a) => a.status !== 'unconnected') ? list : [];
}

/**
 * The message an account shows instead of (or under) its bars, or null when
 * the bars say it all. Stale bars stay on a transient error.
 * @param {{status?: string, main?: boolean, limits?: Array<object>}} account
 * @returns {string|null} i18n key
 */
export function accountMessageKey(account) {
  const status = account && account.status;
  const hasBars = Boolean(account && Array.isArray(account.limits) && account.limits.length > 0);
  if (status === 'reconnect') return account.main ? 'usage.account.reconnectMain' : 'usage.account.reconnect';
  if (status === 'unconnected') return 'usage.account.unconnected';
  if (hasBars) return null;
  if (status === 'unreported') return 'usage.google.unreported';
  return status === 'error' ? 'usage.unavailable' : 'usage.loading';
}

/**
 * Which provider's limits the tile shows for the active tab. `others` only
 * holds NON-Claude profiles (src/providerusage.js skips Claude, local models
 * and command-less profiles), so a profile found there gets its own block and
 * everything else - a Claude tab, no tab yet, a profile we hold no reading
 * for - falls back to Claude's rows, which is what the tile showed first
 * before it was split per provider. Never returns both.
 * @param {Array<object>} others the payload's `others` list
 * @param {string|null} profileId the active tab's profile
 * @returns {{provider: 'claude', entry: null} | {provider: 'other', entry: object}}
 */
export function selectVisibleUsage(others, profileId) {
  const entry = profileId && Array.isArray(others)
    ? others.find((o) => o && typeof o === 'object' && o.profileId === profileId)
    : null;
  return entry ? { provider: 'other', entry } : { provider: 'claude', entry: null };
}

/** Applies a fresh payload to module state. Pure state update, no render. */
function applyUsage(usage) {
  if (usage && Array.isArray(usage.others)) lastOthers = usage.others;
  if (usage && Array.isArray(usage.accounts)) lastAccounts = usage.accounts;
  if (usage && usage.status === 'ok') {
    lastGoodUsage = usage;
    lastError = null;
  } else if (usage && usage.status) {
    // Persistent error states that need user action
    lastError = usage.status; // 'unconfigured', 'error', 'unsupported'
  }
}

/** Humanises the time to reset (ISO -> "4d 2h" / "3h 12m" / "9m"). null once past. */
function fmtResetWhen(resetsAt) {
  if (!resetsAt) return null;
  const ms = new Date(resetsAt).getTime() - Date.now();
  if (!Number.isFinite(ms) || ms <= 0) return null;
  const min = Math.floor(ms / 60000);
  const d = Math.floor(min / 1440);
  const h = Math.floor((min % 1440) / 60);
  const m = min % 60;
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m`;
}

/**
 * Humanises elapsed time since updatedAt (ms epoch) -> "3s" / "42s" / "5m" /
 * "2h 5m". null when updatedAt is missing/invalid (nothing to show yet).
 * `now` is a param (not Date.now() inline) so this stays a pure, testable
 * function - same shape as formatBytes/formatUptime in modules/telemetry.js.
 */
export function fmtAgo(updatedAt, now = Date.now()) {
  if (typeof updatedAt !== 'number' || !Number.isFinite(updatedAt)) return null;
  const sec = Math.max(0, Math.round((now - updatedAt) / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m`;
  const h = Math.floor(min / 60);
  const m = min % 60;
  return `${h}h ${m}m`;
}

/** i18n keys for the windows every provider shares; others keep their label. */
const WINDOW_LABEL_KEYS = {
  '5h': 'usage.window.5h',
  daily: 'usage.window.day',
  weekly: 'usage.window.week',
  monthly: 'usage.window.month',
};

/** Short forms of the same windows, for the tile's narrow left column. */
const WINDOW_SHORT_KEYS = {
  '5h': 'usage.window.short.5h',
  daily: 'usage.window.short.day',
  weekly: 'usage.window.short.week',
  monthly: 'usage.window.short.month',
};

/** Group order: shortest window first; anything else follows in arrival order. */
const WINDOW_ORDER = ['5h', 'daily', 'weekly', 'monthly'];

/** Provider labels that just restate the window, so ours may replace them. */
const GENERIC_LABELS = ['5-hour window', 'Daily limit', 'Weekly limit', 'Monthly limit'];

/** One-line forms of the messages accountMessageKey() picks. */
const SHORT_MESSAGE_KEYS = {
  'usage.account.reconnect': 'usage.account.short.reconnect',
  'usage.account.reconnectMain': 'usage.account.short.reconnectMain',
  'usage.account.unconnected': 'usage.account.short.unconnected',
  'usage.unavailable': 'usage.account.short.unavailable',
  'usage.loading': 'usage.account.short.loading',
};

/** Settings anchor the muted row's arrow opens (index.html, Claude accounts). */
const ACCOUNTS_SETTINGS_ANCHOR = 'claude-accounts-section';

/** Joins a model group's name to a window label ("Argon · Weekly"). */
const GROUP_SEPARATOR = ' · ';

/**
 * The model group a limit belongs to (agy: "Argon"), or ''. The parser
 * prefixes such a label with the group (src/providerusageparse.js), so the
 * label without that prefix still says which window it is.
 */
function limitGroup(limit) {
  return limit && typeof limit.group === 'string' ? limit.group : '';
}

function hasGenericLabel(limit) {
  if (!limit || !WINDOW_LABEL_KEYS[limit.window]) return false;
  const group = limitGroup(limit);
  const prefix = group ? `${group}${GROUP_SEPARATOR}` : '';
  const label = typeof limit.label === 'string' && prefix && limit.label.startsWith(prefix)
    ? limit.label.slice(prefix.length)
    : limit.label;
  return !label || GENERIC_LABELS.includes(label);
}

/** Prefixes a localized window name with the limit's group, when it has one. */
function withGroup(limit, text) {
  const group = limitGroup(limit);
  return group ? `${group}${GROUP_SEPARATOR}${text}` : text;
}

/**
 * The row label: the localized window name when the provider's label is the
 * generic English one (with its model group, if any), otherwise the
 * provider's own (a model name, "MCP").
 */
export function limitLabel(limit, translate = t) {
  if (hasGenericLabel(limit)) return withGroup(limit, translate(WINDOW_LABEL_KEYS[limit.window]));
  return (limit && limit.label) || translate('usage.window.custom');
}

/**
 * The left-column label: "5h" / "wk" for shared windows, else limitLabel().
 * A grouped one puts the window FIRST ("wk · Argon"): the narrow column cuts
 * the end off, and the window is the part that must stay readable.
 */
export function windowShortLabel(limit, translate = t) {
  if (!hasGenericLabel(limit)) return limitLabel(limit, translate);
  const short = translate(WINDOW_SHORT_KEYS[limit.window]);
  const group = limitGroup(limit);
  return group ? `${short}${GROUP_SEPARATOR}${group}` : short;
}

/** The one-line key for a message key from accountMessageKey(). */
export function shortMessageKey(key) {
  return SHORT_MESSAGE_KEYS[key] || key;
}

/** Bar level by percent: neutral < 70, warn >= 70, bad >= 90. */
export function usageLevel(percent) {
  return percent >= 90 ? 'bad' : percent >= 70 ? 'warn' : 'good';
}

/**
 * Rows with the same key share a group: the window, window + model group for
 * a grouped one (its own meter, after the shared windows), or window + label
 * for custom ones.
 */
function groupKey(limit) {
  if (!hasGenericLabel(limit)) return `${limit.window || 'custom'}:${limit.label || ''}`;
  const group = limitGroup(limit);
  return group ? `${limit.window}:${group}` : limit.window;
}

/** A spent limit: its window has no room left until the reset. */
export function isExhausted(limit) {
  return Boolean(limit) && typeof limit.percentUsed === 'number' && limit.percentUsed >= 100;
}

/**
 * How one grid row is dimmed, or null for a plain row. A 5 h row behind a
 * spent week is 'blocked' until the WEEK resets (that is the later reset, so
 * it wins over the row's own); a spent row is 'exhausted' until its own reset.
 * `sole` says the row is its group's only one, so its window label dims too.
 * A row at or over its account's reserve cap is 'reserve' (with `cap`) until
 * its reset: LunaCore treats that account as limited (src/accountreserve.js).
 * @param {{account?: object|null, limit: object, blockedBy?: object|null}} row
 * @param {number} groupSize rows in the row's group
 * @returns {{kind: 'blocked'|'exhausted'|'reserve', resetsAt: string|null, sole: boolean, cap?: number}|null}
 */
export function rowDimState(row, groupSize) {
  if (!row || !row.limit) return null;
  const source = row.blockedBy ? row.blockedBy : isExhausted(row.limit) ? row.limit : null;
  if (!source) return reserveDimState(row, groupSize);
  return {
    kind: row.blockedBy ? 'blocked' : 'exhausted',
    resetsAt: typeof source.resetsAt === 'string' ? source.resetsAt : null,
    sole: groupSize === 1,
  };
}

/** rowDimState() for a row that is not spent: dimmed only at its reserve cap. */
function reserveDimState(row, groupSize) {
  const cap = reserveCapFor(row.account, row.limit);
  if (cap === null || typeof row.limit.percentUsed !== 'number' || row.limit.percentUsed < cap) return null;
  return {
    kind: 'reserve',
    resetsAt: typeof row.limit.resetsAt === 'string' ? row.limit.resetsAt : null,
    sole: groupSize === 1,
    cap,
  };
}

/**
 * The spent weekly limit that makes a 5 h reading moot, or null. With the
 * week at 100%, or at the account's weekly reserve cap (LunaCore stops using
 * the account there too), the 5 h room can't be used, so the tile dims that row.
 * @param {object} limit the row's limit
 * @param {Array<object>} siblings every limit of the same account / source
 * @param {object|null} [account] the row's account, for its reserve cap
 * @returns {object|null} the weekly limit doing the blocking
 */
export function blockingWeekly(limit, siblings, account = null) {
  if (!limit || limit.window !== '5h' || !Array.isArray(siblings)) return null;
  const group = limitGroup(limit);
  return siblings.find((l) => l && l.window === 'weekly' && hasGenericLabel(l)
    && limitGroup(l) === group && (isExhausted(l) || isAtReserveCap(account, l))) || null;
}

/** A limit at or over the account's reserve cap for its window. */
function isAtReserveCap(account, limit) {
  const cap = reserveCapFor(account, limit);
  return cap !== null && typeof limit.percentUsed === 'number' && limit.percentUsed >= cap;
}

function isDrawable(limit) {
  return Boolean(limit) && (typeof limit.percentUsed === 'number' || typeof limit.valueText === 'string');
}

/**
 * Regroups per-account limits into per-window groups: 5 h first, then daily,
 * weekly, monthly, then any other window in arrival order. Inside a group the
 * rows keep the account order. Accounts that have a message to show (see
 * accountMessageKey) land in `notices`, once each, whether or not they also
 * still have (stale) bars.
 * @param {Array<{account?: object|null, limits?: Array<object>}>} sources
 * Each row carries `blockedBy`: the spent weekly limit that makes a 5 h row
 * moot (see blockingWeekly), or null.
 * @returns {{groups: Array<{key: string, rows: Array<{account: object|null, limit: object, blockedBy: object|null}>}>,
 *   notices: Array<{account: object, key: string}>}}
 */
export function groupUsageRows(sources) {
  const byKey = new Map();
  const notices = [];
  for (const source of Array.isArray(sources) ? sources : []) {
    if (!source || typeof source !== 'object') continue;
    const account = source.account || null;
    const limits = Array.isArray(source.limits) ? source.limits : [];
    for (const limit of limits) {
      if (!isDrawable(limit)) continue;
      const key = groupKey(limit);
      if (!byKey.has(key)) byKey.set(key, []);
      byKey.get(key).push({ account, limit, blockedBy: blockingWeekly(limit, limits, account) });
    }
    const message = account ? accountMessageKey(account) : null;
    if (message) notices.push({ account, key: message });
  }
  const rank = (key) => {
    const i = WINDOW_ORDER.indexOf(key);
    return i === -1 ? WINDOW_ORDER.length : i;
  };
  const groups = [...byKey.keys()]
    .map((key, arrival) => ({ key, arrival }))
    .sort((a, b) => rank(a.key) - rank(b.key) || a.arrival - b.arrival)
    .map(({ key }) => ({ key, rows: byKey.get(key) }));
  return { groups, notices };
}

function span(className, text) {
  const el = document.createElement('span');
  el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
}

/**
 * Makes a Claude account the one new work runs on (main moves it to the top
 * of the order - src/claudeaccounts.js moveToTop). Resolves to main's answer,
 * or {ok:false} when the call is unavailable or fails.
 * @param {string} accountId
 * @param {{makeClaudeAccountActive?: (id: string) => Promise<object>}} [api]
 * @returns {Promise<{ok: boolean, error?: string}>}
 */
export async function switchToAccount(accountId, api = globalThis.window && window.lunacore) {
  if (!api || typeof api.makeClaudeAccountActive !== 'function') return { ok: false, error: 'unavailable' };
  try {
    const res = await api.makeClaudeAccountActive(accountId);
    return res && typeof res === 'object' ? res : { ok: false, error: 'noAnswer' };
  } catch (err) {
    console.error('[usage] could not switch the Claude account:', err);
    return { ok: false, error: 'failed' };
  }
}

/**
 * True when the row's account can be made active by a click: a stored Claude
 * account (it has an accountId) that new work does not run on yet.
 * @param {object|null} account
 */
export function isSwitchable(account) {
  return Boolean(account && typeof account.accountId === 'string' && account.accountId && !account.active);
}

/** The name cell as a button that makes the account active. */
function switchButton(account, label) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'usage-line__name usage-line__switch';
  btn.textContent = label;
  const hint = t('usage.account.switch', { name: label });
  btn.title = hint;
  btn.setAttribute('aria-label', hint);
  btn.addEventListener('click', () => {
    btn.disabled = true;
    // main answers with claudeAccounts:changed -> a usage repaint with the new dot.
    switchToAccount(account.accountId).finally(() => { btn.disabled = false; });
  });
  return btn;
}

/**
 * The marker + name cells of an account row (multi-account grid only). With
 * `switchable`, a non-active account's name is a button that makes it active.
 */
function accountCells(account, switchable = false) {
  const isActive = Boolean(account && account.active);
  const mark = span('usage-line__mark', isActive ? '●' : '');
  if (isActive) {
    mark.setAttribute('role', 'img');
    mark.setAttribute('aria-label', t('usage.account.active'));
  } else {
    mark.setAttribute('aria-hidden', 'true');
  }
  const label = (account && account.label) || '';
  if (switchable && isSwitchable(account)) return [mark, switchButton(account, label)];
  const name = span('usage-line__name', label);
  name.title = isActive ? `${label} - ${t('usage.account.active')}` : label;
  return [mark, name];
}

/** Reserve cap fields per window (src/accountreserve.js CAP_FIELDS). */
const RESERVE_FIELDS = { '5h': 'fiveHour', weekly: 'weekly' };

/**
 * The reserve cap (1-100) an account keeps on this limit's window, or null.
 * Only Claude's own 5 h / weekly windows carry one.
 * @param {object|null} account
 * @param {object|null} limit
 * @returns {number|null}
 */
export function reserveCapFor(account, limit) {
  const field = limit && RESERVE_FIELDS[limit.window];
  const reserve = account && account.reserve;
  const cap = field && reserve && typeof reserve === 'object' ? reserve[field] : null;
  return Number.isInteger(cap) && cap >= 1 && cap <= 100 ? cap : null;
}

/** A thin tick on the bar at the account's reserve cap. */
function capMarker(cap) {
  const mark = document.createElement('div');
  mark.className = 'usage-bar__cap';
  mark.style.setProperty('--cap', String(cap / 100));
  mark.setAttribute('aria-hidden', 'true');
  return mark;
}

/**
 * The bar, percent and reset cells of one limit (or one value cell). `cap`
 * draws the account's reserve cap on the bar (null: none).
 */
function limitCells(limit, cap = null) {
  if (typeof limit.percentUsed !== 'number') {
    return [span('usage-line__value', limit.valueText)];
  }
  const bar = document.createElement('div');
  bar.className = 'usage-bar';
  const fill = document.createElement('div');
  fill.className = 'usage-bar__fill';
  fill.style.setProperty('--usage', String(Math.min(100, Math.max(0, limit.percentUsed)) / 100));
  fill.dataset.level = usageLevel(limit.percentUsed);
  bar.appendChild(fill);
  if (cap !== null) {
    bar.appendChild(capMarker(cap));
    bar.title = t('usage.reserveCap', { cap });
  }
  const pct = span('usage-line__pct', `${limit.percentUsed}%`);
  // Only a real resetsAt from the provider is trustworthy. A "now + window"
  // fallback restarts on every repaint and pins the label at the full window.
  const when = fmtResetWhen(typeof limit.resetsAt === 'string' ? limit.resetsAt : null);
  const reset = span('usage-line__reset', when || t('usage.resetNow'));
  reset.title = when ? t('usage.resetIn', { when }) : t('usage.resetting');
  return [bar, pct, reset];
}

/**
 * One grid row. `win` is the window label, or null on a group's later rows.
 * `switchable`: the account name may be a "make active" button (limit rows;
 * notice rows keep their Settings link only).
 */
function usageLine({ win, account, withAccount, cells, switchable = false }) {
  const line = document.createElement('div');
  line.className = 'usage-line';
  const winCell = span('usage-line__win', win ? win.short : '');
  if (win) {
    line.classList.add('is-group-start');
    winCell.title = win.full;
  }
  line.appendChild(winCell);
  if (withAccount) line.append(...accountCells(account, switchable));
  line.classList.toggle('is-active', Boolean(account && account.active));
  line.append(...cells);
  return line;
}

/** Line class and tooltip key per rowDimState() kind. */
const DIM_STYLES = {
  blocked: { className: 'is-blocked', key: 'usage.blockedByWeekly' },
  exhausted: { className: 'is-exhausted', key: 'usage.limitReached' },
  // Same look as a spent limit: the account takes no new work until the reset.
  reserve: { className: 'is-exhausted', key: 'usage.reserveReached' },
};

/**
 * Dims a line that has no room (rowDimState); the tooltip and the accessible
 * name say why and until when.
 */
function markDimmed(line, state) {
  const style = DIM_STYLES[state.kind];
  line.classList.add(style.className);
  if (state.sole) line.classList.add('is-sole');
  const when = fmtResetWhen(state.resetsAt);
  const text = t(style.key, { when: when || t('usage.resetNow'), cap: state.cap });
  line.title = text;
  line.setAttribute('role', 'group');
  line.setAttribute('aria-label', text);
  // The cell tooltips (reset time, account name) would hide the line's one.
  // The window label keeps its own: it names the group, not this account; so
  // does the switch button, whose tooltip says what a click does.
  for (const cell of line.querySelectorAll(':not(.usage-line__win):not(.usage-line__switch)[title]')) cell.removeAttribute('title');
}

/** The muted one-line stand-in for an account's bars, with a Settings arrow. */
function noticeCells({ account, key }) {
  const msg = span('usage-line__msg', t(shortMessageKey(key)));
  msg.title = t(key);
  // Nothing in Settings fixes these, so no arrow to it.
  if (key === 'usage.loading' || key === 'usage.google.unreported') return [msg];
  const link = document.createElement('button');
  link.type = 'button';
  link.className = 'usage-line__link';
  link.textContent = '↗';
  link.title = t('usage.account.openSettings');
  link.setAttribute('aria-label', `${(account && account.label) || ''} - ${t('usage.account.openSettings')}`);
  link.addEventListener('click', () => {
    import('./termcustom.js')
      .then((m) => m.openSettingsAt(ACCOUNTS_SETTINGS_ANCHOR))
      .catch((err) => console.error('[usage] could not open Settings:', err));
  });
  return [msg, link];
}

/**
 * The grid's class: the account layout (dot + name columns), or the solo one
 * for the single ~/.claude read, whose window label spans those two columns
 * so its bar still lines up with an account grid's (styles.css .usage).
 * @param {boolean} withAccount
 * @returns {string}
 */
export function usageGridClass(withAccount) {
  return withAccount ? 'usage-grid' : 'usage-grid usage-grid--solo';
}

/** One limit's line: the window label on a group's first line, dimmed when spent. */
function limitLine(row, isFirst, groupSize, withAccount) {
  const { account, limit } = row;
  const win = isFirst ? { short: windowShortLabel(limit), full: limitLabel(limit) } : null;
  const cells = limitCells(limit, reserveCapFor(account, limit));
  const line = usageLine({ win, account, withAccount, cells, switchable: true });
  const dim = rowDimState(row, groupSize);
  if (dim) markDimmed(line, dim);
  return line;
}

/**
 * An agy row's label once its model family moves to the name column: '' for a
 * shared window (it localizes from `window`), else the bucket's own name
 * without the "Group · " prefix ("3 day", "Burst").
 */
function modelRowLabel(limit) {
  if (WINDOW_LABEL_KEYS[limit.window]) return '';
  const group = limitGroup(limit);
  const prefix = group ? `${group}${GROUP_SEPARATOR}` : '';
  const label = typeof limit.label === 'string' ? limit.label : '';
  return prefix && label.startsWith(prefix) ? label.slice(prefix.length) : label;
}

/**
 * agy usage rows in name-column order (src/agyFamilies.mjs): Opus, Gemini,
 * Neon, Argon. Only usageAlwaysListed rows show without a reading; any other
 * family (Neon, Argon) shows only when agy reports it.
 */
const AGY_MODEL_ORDER = Object.freeze(agyUsageRowOrder());
const AGY_ALWAYS_LISTED = Object.freeze(agyAlwaysListedUsageRows());

/**
 * agy rows regrouped like Claude's accounts: one "account" per model family
 * (Opus / Gemini / Neon / Argon, src/providerusageparse.js agyModelName) whose
 * short name fills the name column, so the window label shows once per group
 * and each family gets a row under it. The limits drop their model group and
 * label, so they group under the plain 5h / wk windows. Any row in
 * AGY_ALWAYS_LISTED is listed even without a reading (status 'unreported').
 * @param {Array<object>} limits drawable limits carrying `model`
 * @returns {Array<{account: object, limits: Array<object>}>}
 */
export function modelSources(limits) {
  const byModel = new Map();
  for (const limit of limits) {
    const model = (limit && typeof limit.model === 'string' && limit.model) || 'Antigravity';
    const plain = { ...limit, group: undefined, label: modelRowLabel(limit) };
    if (!byModel.has(model)) byModel.set(model, []);
    byModel.get(model).push(plain);
  }
  for (const row of AGY_ALWAYS_LISTED) {
    if (!byModel.has(row)) byModel.set(row, []);
  }
  const rank = (m) => {
    const i = AGY_MODEL_ORDER.indexOf(m);
    return i === -1 ? AGY_MODEL_ORDER.length : i;
  };
  return [...byModel.keys()]
    .sort((a, b) => rank(a) - rank(b))
    .map((model) => {
      const own = byModel.get(model);
      const status = own.length > 0 ? 'ok' : 'unreported';
      return { account: { label: model, status, active: false, limits: own }, limits: own };
    });
}

/**
 * The grid input for a non-Claude provider block. A signed-in account (the
 * agy Google email) takes the account column, so its rows use the same
 * column layout as Claude's accounts. A provider without one (Codex, GLM...)
 * keeps the solo layout: its heading already names it. Either way the bars
 * share the tile's one column grid (styles.css .usage), so they line up.
 * @param {object} entry one `others` entry
 * @param {Array<object>} limits its drawable limits
 * @returns {{sources: Array<{account: object|null, limits: Array<object>}>, withAccount: boolean}}
 */
export function providerSources(entry, limits) {
  if (limits.some((l) => l && typeof l.model === 'string' && l.model)) return { sources: modelSources(limits), withAccount: true };
  const email = entry && typeof entry.account === 'string' ? entry.account : '';
  if (!email) return { sources: [{ account: null, limits }], withAccount: false };
  // status 'ok' + limits: accountMessageKey() adds no notice line for it.
  const account = { label: email, status: 'ok', active: false, limits };
  return { sources: [{ account, limits }], withAccount: true };
}

/**
 * The compact grid: one line per (window, account), the window label only on
 * a group's first line, then one muted line per account with a message.
 * @param {Array<{account?: object|null, limits?: Array<object>}>} sources
 * @param {boolean} withAccount true for the multi-account view (marker + name columns)
 */
function usageGrid(sources, withAccount) {
  const grid = document.createElement('div');
  grid.className = usageGridClass(withAccount);
  const { groups, notices } = groupUsageRows(sources);
  for (const group of groups) {
    group.rows.forEach((row, i) => grid.appendChild(limitLine(row, i === 0, group.rows.length, withAccount)));
  }
  notices.forEach((notice, i) => {
    const line = usageLine({ win: null, account: notice.account, withAccount, cells: noticeCells(notice) });
    line.classList.add('is-muted');
    if (i === 0 && groups.length > 0) line.classList.add('is-group-start');
    grid.appendChild(line);
  });
  return grid;
}

/** The message key a provider block shows instead of bars. */
function providerMessageKey(entry) {
  if (entry.status === 'unconfigured') return 'usage.other.unconfigured';
  if (entry.status === 'error') return 'usage.unavailable';
  if (entry.providerId === 'codex') return 'usage.codex.unavailable';
  return entry.providerId === 'antigravity' ? 'usage.google.unavailable' : 'usage.other.notAvailable';
}

/**
 * One non-Claude provider: a heading, then its rows or "not available". The
 * heading is the profile name; the signed-in account (the agy Google email)
 * fills the rows' name column (providerSources) and the heading's tooltip.
 */
function usageProviderBlock(entry) {
  const block = document.createElement('div');
  block.className = 'usage-provider';
  const title = document.createElement('div');
  title.className = 'usage-provider__title';
  const name = loc(entry.displayName) || entry.profileId || '';
  const email = typeof entry.account === 'string' ? entry.account : '';
  // The rows' name column carries the account; the heading names the provider.
  title.textContent = name || email;
  title.title = email || name;
  block.appendChild(title);
  const limits = entry.status === 'ok' ? (entry.limits || []).filter(isDrawable) : [];
  if (limits.length > 0) {
    const { sources, withAccount } = providerSources(entry, limits);
    block.appendChild(usageGrid(sources, withAccount));
    // A last good reading kept while the login is expired (agy: src/agyusage.js,
    // Codex: its newest session log while the ChatGPT token is expired).
    if (entry.detail === 'stale') {
      const when = fmtAgo(entry.updatedAt);
      const staleKey = entry.providerId === 'codex' ? 'usage.codex.stale' : 'usage.google.stale';
      const msg = usageMessage(staleKey, { when: when || '?' });
      if (entry.errorMessage) msg.title = entry.errorMessage;
      block.appendChild(msg);
    }
  } else {
    const msg = usageMessage(providerMessageKey(entry));
    if (entry.errorMessage) msg.title = entry.errorMessage;
    block.appendChild(msg);
  }
  return block;
}

function usageMessage(key, params) {
  const p = document.createElement('p');
  p.className = 'hint';
  p.textContent = t(key, params);
  return p;
}

/** What the active tab shows: the sources (visibleUsageSources) and the entries behind them. */
function currentView() {
  const google = googleUsageEntry(lastOthers);
  const show = visibleUsageSources(usageTabKind(lastOthers, activeProfileId), usageVisibility, Boolean(google));
  const provider = show.provider ? selectVisibleUsage(lastOthers, activeProfileId).entry : null;
  return { show, google, provider };
}

/**
 * Puts "updated Xs ago" into the refresh button's tooltip. Only ever touches
 * one attribute - never rebuilds the tile - so it is safe to call every second
 * without risking the flicker a full renderUsage() would cause.
 */
function renderFreshness() {
  if (!els || !els.refresh) return;
  const { show, google, provider } = currentView();
  const accountTimes = visibleAccounts(lastAccounts).map((a) => a.updatedAt).filter((v) => typeof v === 'number');
  const newestAccount = accountTimes.length > 0 ? { updatedAt: Math.max(...accountTimes) } : null;
  const claudeSource = show.claude ? newestAccount || lastGoodUsage : null;
  const googleSource = show.google ? google : null;
  // Both shown: the older reading, so a stale Google one is not hidden behind Claude's.
  const both = claudeSource && googleSource && typeof claudeSource.updatedAt === 'number' && typeof googleSource.updatedAt === 'number';
  const source = provider || (both
    ? (claudeSource.updatedAt <= googleSource.updatedAt ? claudeSource : googleSource)
    : claudeSource || googleSource);
  const when = source ? fmtAgo(source.updatedAt) : null;
  const base = t('usage.refresh.title');
  els.refresh.title = when ? `${base} · ${t('usage.updatedAgo', { when })}` : base;
}

/**
 * Renders the tile from the current state: another provider's tab shows its
 * block alone; a Claude or agy tab shows Claude's rows and/or the Google block,
 * per the stored usageVisibility.
 */
function renderUsage() {
  if (!els) return; // not mounted - state is kept, the DOM is not ours
  const usageBody = els.body;
  usageBody.innerHTML = '';
  const { show, google, provider } = currentView();
  if (provider) {
    usageBody.appendChild(usageProviderBlock(provider));
  } else {
    if (show.claude) {
      const accounts = visibleAccounts(lastAccounts);
      if (accounts.length > 0) usageBody.appendChild(usageGrid(accounts.map((a) => ({ account: a, limits: a.limits })), true));
      else renderClaudeRows(usageBody);
    }
    if (show.google && google) usageBody.appendChild(usageProviderBlock(google));
  }
  renderFreshness();
}

/** Claude's rows. Error states become a message. */
function renderClaudeRows(usageBody) {
  if (!lastGoodUsage) {
    // Never had good data yet: show loading or last error
    const key =
      lastError === 'unconfigured'
        ? 'usage.unconfigured'
        : lastError === 'unsupported'
          ? 'usage.unsupported'
          : lastError === 'error'
            ? 'usage.unavailable'
            : 'usage.loading';
    usageBody.appendChild(usageMessage(key));
    return;
  }

  if (lastError === 'unconfigured' || lastError === 'unsupported') {
    // Persistent states - not a blip the 15 s heartbeat will fix
    usageBody.appendChild(
      usageMessage(lastError === 'unconfigured' ? 'usage.unconfigured' : 'usage.unsupported')
    );
    return;
  }

  const u = lastGoodUsage;
  const limits = (u.limits || []).filter((l) => l && typeof l.percentUsed === 'number');
  if (limits.length === 0) {
    usageBody.appendChild(usageMessage('usage.unavailable'));
    return;
  }
  usageBody.appendChild(usageGrid([{ account: null, limits }], false));

  // Show fallback indicator if applicable
  if (u.isFallback) {
    usageBody.appendChild(usageMessage('usage.fallback'));
  }
}

defineWidget({
  id: 'usage',
  titleKey: 'usage.title',
  template: 'w-usage',
  mount(root) {
    els = {
      body: root.querySelector('#usage-body'),
      refresh: root.querySelector('#usage-refresh'),
    };

    // Via feeds.js, not straight off IPC - see the note there on disposability.
    // It replays, so a remount repaints from the last poll instead of waiting
    // up to 90 s for the next one.
    const offUsage = onUsageUpdate((usage) => {
      applyUsage(usage);
      renderUsage();
    });

    const offLang = onLangChange(renderUsage);

    // Replays, so the first paint already knows the active tab's profile.
    const offProfile = onActiveProfile((profileId) => {
      activeProfileId = profileId || null;
      renderUsage();
    });

    // Replays the stored choice; a change in Settings repaints at once.
    const offVisibility = onUsageVisibility((value) => {
      usageVisibility = value || null;
      renderUsage();
    });

    els.refresh.addEventListener('click', async () => {
      const btn = els.refresh;
      btn.classList.add('is-spinning');
      try {
        const u = await window.lunacore.refreshUsage();
        if (u) {
          applyUsage(u);
          renderUsage(); // no-op if we were unmounted while awaiting
        }
      } catch (err) {
        // The watcher still emits on its next tick; the tile keeps its last read.
        console.warn('[usage] refresh failed:', (err && err.message) || err);
      } finally {
        // Purely decorative, and bound to a node inside root: if this widget is
        // gone by now the element goes with it. Nothing to flush (cf. the
        // scratchpad debounce, which does carry user intent).
        setTimeout(() => btn.classList.remove('is-spinning'), 400);
      }
    });

    // Refresh the reset labels every 30 s (the countdown is computed locally
    // from resetsAt, with no new network request).
    const stopCountdown = everyVisible(() => {
      if (lastGoodUsage || lastOthers.length > 0 || lastAccounts.length > 0) renderUsage();
    }, COUNTDOWN_MS);

    // Tick the "updated Xs ago" tooltip every second - a plain attribute
    // write, not a body rebuild, so it can't cause the flicker a full
    // renderUsage() on the same cadence would.
    const stopFreshness = everyVisible(renderFreshness, FRESHNESS_MS);

    renderUsage();

    return () => {
      offUsage();
      offLang();
      offProfile();
      offVisibility();
      stopCountdown();
      stopFreshness();
      els = null;
    };
  },
});
