// ============================================================================
// LunaCore - "Let Opus decide" IPC (main)
// ----------------------------------------------------------------------------
// The block over the memory inbox (renderer memoryjudgeview.js):
//
//   memory:judge-start    ()       -> {ok, total} | {ok:false, reason: 'busy'|'empty'|'failed'}
//                                     starts and returns; progress and the end arrive as memory:changed
//   memory:judge-stop     ()       -> {ok} | {ok:false, reason: 'not-running'}   after the call in flight
//   memory:judge-status   ()       -> {ok, status, busy, auto, keepDays, decisions, left} | {ok:false, reason}
//                                     decisions = the newest MAX_LISTED, without the memories they keep for
//                                     the undo; left = {<key>: {why, note}} of what waits for the user
//   memory:judge-undo     (id)     -> {ok, key} | {ok:false, reason: 'bad-key'|'not-found'|'undone'|'changed'|'busy'}
//   memory:judge-undo-run (run)    -> {ok, undone, kept} | {ok:false, reason}
//   memory:judge-auto     ({on})   -> {ok, auto} | {ok:false, reason}   the daily run, this PC only
//
// The renderer names a decision by its random id, never by a memory or a path;
// what an undo writes comes from main's own file (src/memoryjudgestore.js).
// ============================================================================

'use strict';

const { isId, KEEP_DAYS } = require('./memoryjudgestore');

/** Decisions one status answer lists. */
const MAX_LISTED = 200;

const errText = (err) => (err && (err.code || err.message)) || 'error';

/** One decision as the window shows it. */
const listed = ({ id, run, at, kind, verdict, key, project, type, title, note, reason, undone }) => ({
  id,
  run,
  at,
  kind,
  verdict,
  key,
  project,
  type,
  title,
  note,
  reason: reason || null,
  undone: Boolean(undone),
});

/**
 * @param {{ipcMain: object, judge: object, store: object}} deps
 *   judge = memoryjudge.createJudge(); store = memoryjudgestore.createJudgeStore()
 */
function registerMemoryJudgeIpc({ ipcMain, judge, store }) {
  const guarded = (label, fn) => {
    try {
      return fn();
    } catch (err) {
      console.error(`[memory] judge ${label} failed:`, errText(err));
      return { ok: false, reason: 'failed' };
    }
  };
  /** An undo during a run would race the batch that is being applied. */
  const undoing = (label, id, fn) => {
    if (!isId(id)) return { ok: false, reason: 'bad-key' };
    if (judge.status().running) return { ok: false, reason: 'busy' };
    return guarded(label, fn);
  };

  ipcMain.handle('memory:judge-start', () => guarded('start', () => judge.start()));
  ipcMain.handle('memory:judge-stop', () => guarded('stop', () => judge.stop()));
  ipcMain.handle('memory:judge-status', () =>
    guarded('status', () => {
      const { auto, decisions, left } = judge.journal();
      return {
        ok: true,
        status: judge.status(),
        busy: judge.busy(),
        auto,
        keepDays: KEEP_DAYS,
        decisions: decisions.slice(0, MAX_LISTED).map(listed),
        left: Object.fromEntries(Object.entries(left).map(([key, { why, note }]) => [key, { why, note }])),
      };
    }),
  );
  ipcMain.handle('memory:judge-undo', (_event, id) => undoing('undo', id, () => judge.undo(id)));
  ipcMain.handle('memory:judge-undo-run', (_event, run) => undoing('undo of a run', run, () => judge.undoRun(run)));
  ipcMain.handle('memory:judge-auto', (_event, req) => {
    if (!req || typeof req !== 'object' || typeof req.on !== 'boolean') return { ok: false, reason: 'bad-request' };
    return guarded('switch', () => ({ ok: true, auto: store.setAuto(req.on) }));
  });
}

module.exports = { registerMemoryJudgeIpc, MAX_LISTED };
