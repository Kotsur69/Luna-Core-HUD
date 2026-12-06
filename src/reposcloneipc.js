// ============================================================================
// LunaCore - clone a GitHub repo from a URL, from the HUD (main)
// ----------------------------------------------------------------------------
// repos:clone {url} -> {ok, name} | {ok:false, reason}
//
// PC first: the phone could clone (host command 'repo.clone'), the HUD could
// not. The same path serves both: hostactions' repo.clone (cloneUrl +
// hostrepos.parseRemote: https github.com only, into <repos root>/<repo>, an
// existing folder refused, the clone becomes a project entry with its
// remote). The renderer sends a URL only - never a folder - and Mati confirms
// the owner/repo natively before anything runs. Only the main window may call.
// ============================================================================

'use strict';

const { cloneUrl } = require('./hostactions');
const { parseRemote } = require('./hostrepos');

const MAX_URL = 300;

/** The {url} payload as the parsed remote, or null. */
function parseCloneRequest(req) {
  if (!req || typeof req !== 'object' || Array.isArray(req) || Object.keys(req).some((k) => k !== 'url')) return null;
  if (typeof req.url !== 'string' || req.url.length > MAX_URL) return null;
  const r = parseRemote(cloneUrl(req.url.trim()));
  return r ? { url: req.url.trim(), remote: r } : null;
}

/** A repo.clone {status} as an IPC answer. */
function answerOf(res) {
  const status = res && typeof res.status === 'string' ? res.status : '';
  if (status === 'cloned') return { ok: true, name: typeof res.name === 'string' ? res.name : null };
  if (status === 'refused: folder exists') return { ok: false, reason: 'folder-exists' };
  if (status === 'refused: invalid url') return { ok: false, reason: 'bad-url' };
  return { ok: false, reason: 'clone-failed' };
}

/**
 * @param {{ipcMain:object, clone:(payload:{url:string})=>Promise<object>,
 *   confirmClone:(r:{owner:string, name:string})=>Promise<boolean>,
 *   isTrustedSender?:(event:object)=>boolean}} deps clone: hostactions' 'repo.clone'
 */
function registerRepoCloneIpc({ ipcMain, clone, confirmClone, isTrustedSender }) {
  const trusted = (event) => typeof isTrustedSender !== 'function' || isTrustedSender(event) === true;
  let busy = false;
  ipcMain.handle('repos:clone', async (event, req) => {
    if (!trusted(event)) return { ok: false, reason: 'untrusted' };
    const p = parseCloneRequest(req);
    if (!p) return { ok: false, reason: 'bad-url' };
    if (busy || typeof confirmClone !== 'function') return { ok: false, reason: 'busy' };
    busy = true;
    try {
      const yes = (await confirmClone({ owner: p.remote.owner, name: p.remote.name })) === true;
      if (!yes) return { ok: false, reason: 'declined' };
      return answerOf(await clone({ url: p.url }));
    } catch (err) {
      console.error('[repos] clone failed:', err && err.message);
      return { ok: false, reason: 'clone-failed' };
    } finally {
      busy = false;
    }
  });
}

module.exports = { parseCloneRequest, registerRepoCloneIpc };
