// ============================================================================
// LunaCore - Luna's Work on Unity: answer editor dialogs on a timer
// ----------------------------------------------------------------------------
// src/lunasworkUnityDialogs.js presses Reload on "The open scene(s) have been
// modified externally" when one of the playtest's own waits stalls. That
// leaves the editors no playtest wait is watching: seen in run lwmxazvgyn,
// the scene worker's OWN editor (.luna-worktrees/blade&bullet/scene-worker-*,
// src/lunasworkWorktreeEditors.js) got the dialog when its scene was rebuilt
// on disk, and sat blocked until Mati clicked.
//
// So while a Luna's Work run on a Unity project is active, every
// SWEEP_EVERY_MS one scan covers every editor under the repo's worktree root
// (<parent>/.luna-worktrees/<repo>, worktrees.js). Never the main checkout's
// editor: that one can be Mati's own (C11 wheel), and an unasked Reload there
// would drop his unsaved scene edits - it keeps the stall-only backstop,
// which fires only when the playtest is already blocked. No matching editor
// costs one process query (the scan answers before it compiles its C#
// helper). A pressed dialog is logged; a dialog LunaCore does not answer, or
// a failed scan, is logged once until it changes.
// ============================================================================

'use strict';

const path = require('path');
const { WORKTREE_DIR } = require('./worktrees');
const { stallOutcome } = require('./lunasworkUnityDialogs');

const SWEEP_EVERY_MS = 60 * 1000;
const LOG_PREFIX = '[lunaswork] Unity:';

const errText = (err) => (err instanceof Error ? err.message : String(err));

/**
 * What to sweep for the controller's status, or null: an active run on a
 * known project whose profile is the unity adapter. Never throws.
 * @param {{active?:boolean, projectId?:string}|null} status lunaswork.status()
 * @param {{projectOf:(id:string)=>{repoPath:string|null}|null, profileFor:(id:string)=>object|null}} deps
 * @returns {{roots:string[]}|null}
 */
function sweepTarget(status, { projectOf, profileFor }) {
  try {
    if (!status || status.active !== true || typeof status.projectId !== 'string') return null;
    const profile = profileFor(status.projectId);
    if (!profile || profile.adapter !== 'unity') return null;
    const project = projectOf(status.projectId);
    if (!project || typeof project.repoPath !== 'string' || !path.isAbsolute(project.repoPath)) return null;
    const repo = path.resolve(project.repoPath);
    // A worktree's Unity project may sit in a subfolder: the scan matches anything under the root.
    return { roots: [path.join(path.dirname(repo), WORKTREE_DIR, path.basename(repo))] };
  } catch {
    // A settings or project lookup that throws means nothing to sweep this tick.
    return null;
  }
}

/**
 * @param {{
 *   target: ()=>({roots:string[]}|null),
 *   answer: (dir:null, opts:{roots:string[]})=>Promise<object>,
 *   log?: (line:string)=>void,
 *   setTimer?: Function, clearTimer?: Function, everyMs?: number,
 * }} deps answer: lunasworkUnityDialogs.answerEditorDialogs (with exec / env bound)
 */
function createDialogSweep({ target, answer, log = () => {}, setTimer = setInterval, clearTimer = clearInterval, everyMs = SWEEP_EVERY_MS }) {
  let timer = null;
  let busy = false;
  // The last open-dialog / failure line logged: said once until it changes.
  let lastNote = null;

  const say = (line) => {
    try {
      log(`${LOG_PREFIX} ${line}`);
    } catch {
      // A broken logger must not stop the sweep.
    }
  };

  async function scan() {
    let res;
    try {
      const t = target();
      if (!t) {
        lastNote = null;
        return;
      }
      res = await answer(null, { roots: t.roots });
    } catch (err) {
      res = { ok: false, reason: errText(err) };
    }
    // No editor open is the normal state between playtests: nothing to say.
    if (res && res.ok === true && res.editor === false) {
      lastNote = null;
      return;
    }
    const { pressed, note } = stallOutcome(res);
    for (const line of pressed) say(line);
    if (note && note !== lastNote) say(note);
    lastNote = note;
  }

  /** One sweep; skipped while the last one still runs. Never rejects. */
  async function tick() {
    if (busy) return;
    busy = true;
    try {
      await scan();
    } finally {
      busy = false;
    }
  }

  function start() {
    if (timer) return;
    timer = setTimer(() => {
      tick();
    }, everyMs);
    // The sweep never keeps the app (or a test run) alive on its own.
    if (timer && typeof timer.unref === 'function') timer.unref();
  }

  function stop() {
    if (!timer) return;
    clearTimer(timer);
    timer = null;
  }

  return { start, stop, tick };
}

module.exports = { SWEEP_EVERY_MS, sweepTarget, createDialogSweep };
