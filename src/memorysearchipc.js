// ============================================================================
// LunaCore - Luna Core Memory search from the HUD (main)
// ----------------------------------------------------------------------------
// memory:search {query, project?, limit?} -> {ok, results:[...]} | {ok:false, reason}
//
// PC first: the phone could search memory (host command 'memory.search'), the
// HUD could not. This serves the HUD through the very same handler the phone
// uses (src/hostmemory.js createHostMemory().handlers['memory.search']): the
// same strict payload check (searchArgs), the same reader, the same result
// shape - only confirmed memories' text. Only the main window may call.
// ============================================================================

'use strict';

const REASONS = new Set(['badPayload', 'badQuery', 'badProject', 'badLimit']);

/**
 * @param {{ipcMain:object, memory:{handlers:Object<string,Function>},
 *   isTrustedSender?:(event:object)=>boolean}} deps memory: main's phoneMemory
 */
function registerMemorySearchIpc({ ipcMain, memory, isTrustedSender }) {
  const trusted = (event) => typeof isTrustedSender !== 'function' || isTrustedSender(event) === true;
  ipcMain.handle('memory:search', async (event, req) => {
    try {
      if (!trusted(event)) return { ok: false, reason: 'untrusted' };
      const res = await memory.handlers['memory.search'](req);
      if (res && res.status === 'found' && Array.isArray(res.results)) return { ok: true, results: res.results };
      return { ok: false, reason: res && REASONS.has(res.error) ? res.error : 'failed' };
    } catch (err) {
      console.error('[memory] search failed:', err && err.message);
      return { ok: false, reason: 'failed' };
    }
  });
}

module.exports = { registerMemorySearchIpc };
