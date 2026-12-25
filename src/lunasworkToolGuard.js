// ============================================================================
// LunaCore - Luna's Work tool guardrails inside a run (src/lunaswork.js uses
// it; the pure rules are in src/lunasworkToolkit.js)
// ----------------------------------------------------------------------------
//   recordSpend({tool, costUsd})  books one paid generation (Higgsfield, Meshy)
//                                 against the run's cap, pinned at start
//                                 (run.spendCaps). Past the cap: refused, the
//                                 tool goes to run.spendCapped - every later
//                                 worker of the run has it denied - and ONE
//                                 card per tool is filed. The asset work calls
//                                 this BEFORE it generates
//   recordAsset(entry)            logs one made asset (tool, prompt, seed,
//                                 cost, path) in run.assets for the run report
//   cappedTools()                 run.spendCapped, for the next build
//   recordJudgeVerdict(verdict)   keeps one luna_asset_judge verdict in
//                                 run.judgeVerdicts, apart from run.assets:
//                                 the asset log keeps only the newest
//                                 MAX_ASSET_ENTRIES of every tool, so an early
//                                 free pass would fall out of it on a long run.
//                                 Bounded per asset (src/lunasworkJudgeGuard.js
//                                 compactVerdicts). A run from before the list
//                                 (null) has its asset log's judge entries
//                                 carried over first
//   judgeVerdicts()               {runId, verdicts, entries}: run.judgeVerdicts
//                                 (null for a run from before it) and the judge
//                                 entries of run.assets (validated, oldest
//                                 first), so the Higgsfield cost guard survives
//                                 a restart and spans the run's worktrees
//   higgsfieldResults()           {runId, entries}: the run's saved
//                                 luna_asset_higgsfield entries of run.assets,
//                                 so luna_asset_blender can check that a
//                                 `from` record is a genuine result
//   toolDown(result, role)        a step result that says a kit tool is down
//                                 pauses the run (the usage-limit wait path:
//                                 armWait, waitReason 'toolDown') for
//                                 TOOL_DOWN_WAIT_MS with a notification, instead
//                                 of retryLater's quick retries. true = handled.
//                                 At most MAX_TOOL_DOWN_PAUSES per run: past
//                                 that it returns false and the caller's usual
//                                 failure path (retryLater -> STOP) takes over
//   environmentDown(env, role, tool)  an inconclusive playtest (the editor did
//                                 not compile, stayed busy, the app did not
//                                 start, missing scripts): the same pause,
//                                 counter and notification (down.environment =
//                                 the reason). Past the cap false: the caller
//                                 goes on without a score
//
// Never throws: a failed hook or card write is a run-log line.
// ============================================================================

'use strict';

const { checkSpend, spendCapCard, toolDownOf, normalizeSpend, normalizeSpendCaps, PAID_TOOLS } = require('./lunasworkToolkit');
const { cleanAssetEntry } = require('./lunasworkAssetPipeline');
const { cleanJudgeVerdict, cleanJudgeVerdicts, compactVerdicts, legacyVerdicts } = require('./lunasworkJudgeGuard');

const TOOL_DOWN_WAIT_MS = 30 * 60 * 1000;
// The run report's asset log (lunasworkAssetPipeline): the newest entries win.
const MAX_ASSET_ENTRIES = 500;
const TOOL_DOWN_REASON = 'toolDown';
// 6 x 30 min: a tool still down after three hours is a setup problem, not a blip.
const MAX_TOOL_DOWN_PAUSES = 6;
/** A tool name the panel may show: an adapter or kit tool id, never free text. */
const TOOL_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/i;
const DONE_PHASE = 'done';

const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const errText = (err) => (err instanceof Error ? err.message : String(err));

/**
 * The desktop notification text for one pause (the onToolDown hooks' `down`):
 * a tool that is down, or an inconclusive playtest whose environment failed.
 * @param {{tool?:string, role?:string, environment?:string, detail?:string}} down
 * @returns {string}
 */
function toolDownNotice(down, lang) {
  const d = isObj(down) ? down : {};
  const tool = typeof d.tool === 'string' && d.tool ? d.tool : 'a tool';
  if (tool === 'checkout') {
    const why = typeof d.detail === 'string' && d.detail ? ` (${d.detail.slice(0, 120)})` : '';
    return lang === 'pl'
      ? `Nie udalo sie zaktualizowac folderu projektu${why}. Nic nie rusza na starym kodzie. Run czeka i sprobuje ponownie.`
      : `The project checkout could not be updated${why}. Nothing runs on old code. The run waits and tries again later.`;
  }
  if (typeof d.environment === 'string' && d.environment) {
    const detail = typeof d.detail === 'string' && d.detail ? `: ${d.detail.slice(0, 120)}` : '';
    return `Playtest inconclusive - the ${tool} environment is not ready (${d.environment}${detail}). No score, no rollback. The run waits and tries again later.`;
  }
  return `${tool} is down (${d.role || 'run'}). The run waits and tries again later.`;
}

/**
 * What a stored run keeps of the guard: the caps pinned at start, the spend,
 * the capped tools, the asset log and the judge verdicts (null for a run
 * recorded before that list: its verdicts are the asset log's judge entries).
 */
function cleanGuardFields(raw) {
  const r = isObj(raw) ? raw : {};
  return {
    spendCaps: normalizeSpendCaps(r.spendCaps),
    spend: normalizeSpend(r.spend),
    spendCapped: [...new Set((Array.isArray(r.spendCapped) ? r.spendCapped : []).filter((t) => PAID_TOOLS.includes(t)))],
    toolDownPauses: Number.isInteger(r.toolDownPauses) && r.toolDownPauses > 0 ? Math.min(r.toolDownPauses, MAX_TOOL_DOWN_PAUSES) : 0,
    // Failed checkout syncs in a row, counted apart from the tools.
    checkoutPauses: Number.isInteger(r.checkoutPauses) && r.checkoutPauses > 0 ? Math.min(r.checkoutPauses, MAX_TOOL_DOWN_PAUSES) : 0,
    // The tool of the latest pause, for the panel's "unity not ready" line.
    toolDownTool: typeof r.toolDownTool === 'string' && TOOL_NAME_RE.test(r.toolDownTool) ? r.toolDownTool : null,
    assets: (Array.isArray(r.assets) ? r.assets : []).map(cleanAssetEntry).filter(Boolean).slice(-MAX_ASSET_ENTRIES),
    judgeVerdicts: cleanJudgeVerdicts(r.judgeVerdicts),
  };
}

/**
 * @param {{run:()=>object|null, update:(fields:object)=>void, logEvent:(text:string)=>void,
 *   armWait:(until:number, reason:string)=>void, fileCards:(cards:object[])=>number[],
 *   now:()=>number, onToolDown?:Array<(run:object, down:object)=>void>, log?:(line:string)=>void}} ctx
 */
function createToolGuard(ctx) {
  const log = ctx.log || (() => {});
  const hooks = Array.isArray(ctx.onToolDown) ? ctx.onToolDown : [];

  /**
   * @param {{tool?:unknown, costUsd?:unknown}} payload untrusted
   * @returns {{ok:boolean, reason:string|null, tool?:string, spent?:number, cap?:number|null, remaining?:number|null}}
   */
  function recordSpend(payload) {
    const run = ctx.run();
    // A finished run books nothing: its workers are gone.
    if (!run || run.phase === DONE_PHASE) return { ok: false, reason: 'noRun' };
    const p = isObj(payload) ? payload : {};
    const fields = cleanGuardFields(run);
    if (fields.spendCapped.includes(p.tool)) return { ok: false, reason: 'capReached', tool: p.tool };
    const res = checkSpend(fields, p.tool, p.costUsd);
    const out = { ok: res.ok, reason: res.reason, tool: res.tool, spent: res.spent, cap: res.cap, remaining: res.remaining };
    if (res.ok) {
      if (PAID_TOOLS.includes(res.tool)) ctx.update({ spend: res.spend });
      return out;
    }
    if (res.reason === 'capReached') capReached(res, fields);
    return out;
  }

  function capReached(res, fields) {
    ctx.update({ spendCapped: [...fields.spendCapped, res.tool] });
    ctx.logEvent(`${res.tool} spend cap reached ($${res.spent.toFixed(2)} of $${res.cap.toFixed(2)}): generation stopped for this run`);
    try {
      const ats = ctx.fileCards([spendCapCard(res.tool, res.spent, res.cap)]);
      if (!ats.length) ctx.logEvent(`${res.tool} spend cap: the card could not be filed`);
    } catch (err) {
      ctx.logEvent(`${res.tool} spend cap: the card could not be filed (${errText(err).slice(0, 150)})`);
    }
  }

  const cappedTools = () => cleanGuardFields(ctx.run()).spendCapped;

  /**
   * Logs one made asset for the run report (tool, prompt, seed, cost, path).
   * @param {unknown} entry untrusted: validated by cleanAssetEntry
   * @returns {boolean} whether it was kept
   */
  function recordAsset(entry) {
    const run = ctx.run();
    if (!run || run.phase === DONE_PHASE) return false;
    const clean = cleanAssetEntry(entry);
    if (!clean) return false;
    ctx.update({ assets: [...cleanGuardFields(run).assets, clean].slice(-MAX_ASSET_ENTRIES) });
    return true;
  }

  /**
   * Keeps one luna_asset_judge verdict for the Higgsfield cost guard (see the header).
   * @param {unknown} verdict untrusted: validated by cleanJudgeVerdict
   * @returns {boolean} whether it was kept
   */
  function recordJudgeVerdict(verdict) {
    const run = ctx.run();
    if (!run || run.phase === DONE_PHASE) return false;
    const at = typeof ctx.now === 'function' ? ctx.now() : Date.now();
    const clean = cleanJudgeVerdict({ ...(isObj(verdict) ? verdict : {}), at });
    if (!clean) return false;
    const fields = cleanGuardFields(run);
    // A run from before the list: its verdicts so far are only in the asset log, carried over once.
    const kept = fields.judgeVerdicts || legacyVerdicts(fields.assets);
    ctx.update({ judgeVerdicts: compactVerdicts([...kept, clean]) });
    return true;
  }

  /**
   * The run's judge verdicts, read back from the run record (it may have been
   * restored from a run file: every entry is validated again).
   * @returns {{runId:string, verdicts:object[]|null, entries:object[]}|null} null without a run;
   *   verdicts null = a run from before run.judgeVerdicts (entries are its verdicts)
   */
  function judgeVerdicts() {
    const run = ctx.run();
    if (!run || typeof run.id !== 'string' || !run.id) return null;
    const fields = cleanGuardFields(run);
    return { runId: run.id, verdicts: fields.judgeVerdicts, entries: fields.assets.filter((e) => e.tool === 'judge') };
  }

  /**
   * The run's saved Higgsfield results, read back from the run record (every
   * entry through cleanAssetEntry again): the provenance of a luna_asset_blender
   * `from` (src/lunasworkBlenderFrom.js runHiggsfieldMade).
   * @returns {{runId:string, entries:object[]}|null} null without a run
   */
  function higgsfieldResults() {
    const run = ctx.run();
    if (!run || typeof run.id !== 'string' || !run.id) return null;
    // The log keeps the newest MAX_ASSET_ENTRIES: an older result that fell out reads as "claimed" (fails safe).
    return { runId: run.id, entries: cleanGuardFields(run).assets.filter((e) => e.tool === 'higgsfield' && !e.unsaved) };
  }

  /** @returns {boolean} true when the result meant a tool is down and the run now waits */
  function toolDown(result, role) {
    const down = toolDownOf(result);
    if (!down || !ctx.run()) return false;
    return pause(down, role, `${down.tool} is down (${down.detail.slice(0, 150)})`, `${down.tool} still down`);
  }

  /**
   * An inconclusive playtest (lunasworkRules.playtestEnvironment): the tool's
   * environment failed (compile, stale editor, no start). Same pause, cap and
   * notification as a tool that is down; the hooks get `environment` = the
   * reason. Past the cap false: the caller goes on without a score.
   * @param {{reason:string, detail:string}} env
   * @param {string} role
   * @param {string} tool the adapter's name ('unity', 'web', ...)
   * @returns {boolean} true when the run now waits
   */
  function environmentDown(env, role, tool) {
    if (!isObj(env) || typeof env.reason !== 'string' || !ctx.run()) return false;
    const name = typeof tool === 'string' && tool ? tool.slice(0, 40) : 'app';
    const detail = String(env.detail || env.reason).slice(0, 300);
    const down = { tool: name, detail, environment: env.reason };
    return pause(down, role, `${name} environment not ready (${env.reason}: ${detail.slice(0, 150)}) - playtest inconclusive`, `${name} environment still not ready`);
  }

  /**
   * The project checkout could not be fast-forwarded to main: same pause, cap
   * and notification. Past the cap false: the caller stops the run.
   * @param {string} detail git's reason
   * @returns {boolean} true when the run now waits
   */
  function checkoutDown(detail) {
    if (!ctx.run()) return false;
    const text = String(detail || 'failed').slice(0, 300);
    const what = `the project checkout is not on main's latest commit (${text.slice(0, 150)}) - nothing runs on old code`;
    return pause({ tool: 'checkout', detail: text }, 'sync', what, 'checkout still not updated', 'checkoutPauses');
  }

  /** The shared tool-down pause: counted, logged, announced, then armWait. */
  function pause(down, role, what, still, counter = 'toolDownPauses') {
    const run = ctx.run();
    const pauses = cleanGuardFields(run)[counter];
    if (pauses >= MAX_TOOL_DOWN_PAUSES) {
      ctx.logEvent(`${role}: ${still} after ${pauses} pauses - no more waiting, the usual failure path takes over`);
      return false;
    }
    ctx.update({ [counter]: pauses + 1, toolDownTool: TOOL_NAME_RE.test(down.tool) ? down.tool : null });
    const minutes = Math.round(TOOL_DOWN_WAIT_MS / 60000);
    ctx.logEvent(`${role}: ${what} - the run pauses ${minutes} min instead of retrying (${pauses + 1} of ${MAX_TOOL_DOWN_PAUSES})`);
    for (const fn of hooks) {
      try {
        Promise.resolve(fn({ ...run }, { ...down, role })).catch((err) => log(`[lunaswork] onToolDown failed: ${errText(err)}`));
      } catch (err) {
        log(`[lunaswork] onToolDown failed: ${errText(err)}`);
      }
    }
    ctx.armWait(ctx.now() + TOOL_DOWN_WAIT_MS, TOOL_DOWN_REASON);
    return true;
  }

  return {
    recordSpend, recordAsset, cappedTools, recordJudgeVerdict, judgeVerdicts, higgsfieldResults,
    toolDown, environmentDown, checkoutDown, toolDownOf,
  };
}

module.exports = { TOOL_DOWN_WAIT_MS, TOOL_DOWN_REASON, MAX_TOOL_DOWN_PAUSES, MAX_ASSET_ENTRIES, cleanGuardFields, createToolGuard, toolDownNotice };
