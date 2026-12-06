// ============================================================================
// LunaCore - control phone-started chat sessions from the HUD (main)
// ----------------------------------------------------------------------------
// A Claude session started from the phone (src/hostchat.js) shows on the HUD
// as a read-only tab (src/hostchattabs.js). PC first: what the phone can do
// with it, the HUD can too.
//
// hostChat:pending   {tabId}                     -> {ok, items:[card]}
// hostChat:approve   {tabId, requestId, decision} -> {ok} | {ok:false, reason}
// hostChat:send      {tabId, text}               -> {ok} | {ok:false, reason}
// hostChat:interrupt {tabId}                     -> {ok} | {ok:false, reason}
// hostChat:end       {tabId}                     -> {ok} | {ok:false, reason}
// hostChat:event     main -> renderer {tabId}: the tab's approvals or status changed
//
// The renderer names a HUD tab, never a phone session id; main maps it. An
// approval uses the card this host emitted (hostchat.pendingCard), never one
// the renderer sends, and only a request of that tab's own session. "always"
// (stop asking for that tool) takes a native yes. Only the main window may call.
// ============================================================================

'use strict';

const { DECISIONS, REQUEST_RE, validPrompt } = require('./hostchat');

const TAB_RE = /^[A-Za-z0-9_-]{1,64}$/;
const DONE = new Set(['answered', 'sent', 'interrupting', 'ending']);

const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const hasOnly = (obj, keys) => Object.keys(obj).every((k) => keys.includes(k));

/** The payload with exactly `keys` and a valid tabId, or null. */
function parseTab(req, keys) {
  if (!isObj(req) || !hasOnly(req, keys) || typeof req.tabId !== 'string' || !TAB_RE.test(req.tabId)) return null;
  return req;
}

function parseApprove(req) {
  const p = parseTab(req, ['tabId', 'requestId', 'decision']);
  if (!p || typeof p.requestId !== 'string' || !REQUEST_RE.test(p.requestId) || !DECISIONS.includes(p.decision)) return null;
  return p;
}

function parseSend(req) {
  const p = parseTab(req, ['tabId', 'text']);
  return p && validPrompt(p.text) ? p : null;
}

/** A hostchat handler's {status} as an IPC answer. */
function answerOf(res) {
  const status = isObj(res) && typeof res.status === 'string' ? res.status : '';
  if (DONE.has(status)) return { ok: true };
  if (status === 'refused: no session' || status === 'refused: no such request') return { ok: false, reason: 'gone' };
  return { ok: false, reason: 'refused' };
}

/**
 * @param {{ipcMain:object,
 *   tabs:{sessionForTab:(tabId:string)=>string|null, chat:()=>object|null},
 *   isTrustedSender?:(event:object)=>boolean,
 *   confirmAlways?:(card:{tool:string, summary:string})=>Promise<boolean>}} deps
 */
function registerHostChatIpc({ ipcMain, tabs, isTrustedSender, confirmAlways }) {
  const trusted = (event) => typeof isTrustedSender !== 'function' || isTrustedSender(event) === true;
  /** The phone session and hostchat behind a HUD tab, or null. */
  const target = (tabId) => {
    const chat = tabs.chat();
    const sessionId = chat ? tabs.sessionForTab(tabId) : null;
    return chat && sessionId ? { chat, sessionId } : null;
  };

  const handle = (channel, parse, fn) => {
    ipcMain.handle(channel, async (event, req) => {
      try {
        if (!trusted(event)) return { ok: false, reason: 'untrusted' };
        const p = parse(req);
        if (!p) return { ok: false, reason: 'bad-request' };
        const t = target(p.tabId);
        if (!t) return { ok: false, reason: 'gone' };
        return await fn(p, t);
      } catch (err) {
        console.error(`[hostchatipc] ${channel} failed:`, err && err.message);
        return { ok: false, reason: 'failed' };
      }
    });
  };

  handle('hostChat:pending', (req) => parseTab(req, ['tabId']), (_p, { chat, sessionId }) => {
    const items = typeof chat.pending === 'function' ? chat.pending(sessionId) : null;
    return { ok: true, items: Array.isArray(items) ? items : [] };
  });

  // One "always" confirmation at a time.
  let confirming = false;
  handle('hostChat:approve', parseApprove, async (p, { chat, sessionId }) => {
    // Only a request this tab's session is waiting on, answered with the host's own card.
    const mine = (typeof chat.pending === 'function' ? chat.pending(sessionId) : null) || [];
    if (!mine.some((c) => c.requestId === p.requestId)) return { ok: false, reason: 'gone' };
    const card = chat.pendingCard(p.requestId);
    if (!card) return { ok: false, reason: 'gone' };
    if (p.decision === 'always') {
      if (typeof confirmAlways !== 'function' || confirming) return { ok: false, reason: 'busy' };
      confirming = true;
      let yes = false;
      try {
        yes = (await confirmAlways({ tool: card.tool, summary: card.summary })) === true;
      } finally {
        confirming = false;
      }
      if (!yes) return { ok: false, reason: 'declined' };
    }
    return answerOf(await chat.handlers['chat.approve']({ requestId: p.requestId, decision: p.decision, card }));
  });

  handle('hostChat:send', parseSend, async (p, { chat, sessionId }) => answerOf(await chat.handlers['chat.send']({ sessionId, text: p.text })));
  handle('hostChat:interrupt', (req) => parseTab(req, ['tabId']), async (_p, { chat, sessionId }) => answerOf(await chat.handlers['chat.interrupt']({ sessionId })));
  handle('hostChat:end', (req) => parseTab(req, ['tabId']), async (_p, { chat, sessionId }) => answerOf(await chat.handlers['chat.end']({ sessionId })));
}

module.exports = { TAB_RE, parseApprove, parseSend, registerHostChatIpc };
