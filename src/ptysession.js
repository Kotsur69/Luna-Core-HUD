// ============================================================================
// LunaCore - a tab and the terminal process behind it
// ----------------------------------------------------------------------------
// One tab outlives several processes: a restart, a profile switch and an
// account move each kill the old one and start another. This module owns what
// must not survive that change: the scan state of the old output, and the old
// process's own late output. Used by spawnInto() / teardownSession() in main.js.
// ============================================================================

'use strict';

const { detectApprovalPrompt, detectSignalEdges } = require('./observer');

// How much of a session's previous stdout chunk is prepended to the next one
// before the sound/God-Mode trigger scan runs. Only has to comfortably exceed
// the longest pattern in config/sound-triggers.json - it exists so a phrase
// split across two PTY chunks still matches.
const SCAN_TAIL_CHARS = 512;

/** The scan state of a process that has printed nothing yet. */
function freshScan() {
  return {
    // Tail of the recent stdout, so a trigger phrase split across two PTY
    // chunks still matches.
    scanTail: '',
    // Which signal categories are currently showing in that tail, so each one
    // is announced when it appears rather than on every repaint that still
    // carries it. See detectSignalEdges (observer.js).
    signalShowing: {},
    // §4.2: true while an approval-prompt match is still on screen, so a TUI
    // redraw repeating the same text doesn't replay the sound on every stdout
    // chunk. Cleared on the session's next input (noteInput in main.js).
    approvalShowing: false,
  };
}

/**
 * Scans one stdout chunk for the approval prompt and the signal phrases, and
 * keeps the session's scan state. Both are reported once per APPEARANCE: the
 * TUI redraws the whole viewport all the time, so the same text comes by again
 * and again while the user is still reading it.
 *
 * The PTY hands us stdout in arbitrary chunks, so a phrase can straddle a
 * chunk boundary and match neither half. Scanning `tail + chunk` closes that
 * gap. The tail is kept raw (not ANSI-stripped) because detectApprovalPrompt
 * strips before matching anyway.
 *
 * usageLimit is the ONLY signal category. connectionError used to be scanned
 * here too, and that was the "continue appeared out of nowhere" bug: this
 * matcher sees raw stdout and has no idea WHO printed the phrase, so a config
 * dump, a grep hit, a code comment or Claude simply writing "API Error:
 * Connection lost mid-response" in a reply all read as a live drop and got a
 * "continue" typed into a perfectly healthy session. A drop is now taken from
 * the transcript instead (TranscriptWatcher's onApiError in main.js), which is
 * the CLI's own record of what happened and cannot be faked by rendered text.
 *
 * @param {{scanTail:string, signalShowing:object, approvalShowing:boolean}} session
 * @param {string} data raw stdout chunk
 * @param {{approvalPrompt:string[], usageLimit:string[]}} triggers loadSoundTriggers()
 * @returns {{approval:boolean, signals:string[]}} what has just appeared
 */
function scanOutput(session, data, triggers) {
  const scan = session.scanTail + data;
  session.scanTail = scan.slice(-SCAN_TAIL_CHARS);

  const approval = !session.approvalShowing && detectApprovalPrompt(scan, triggers.approvalPrompt);
  if (approval) session.approvalShowing = true;

  const edges = detectSignalEdges(scan, { usageLimit: triggers.usageLimit }, session.signalShowing);
  session.signalShowing = edges.showing;
  return { approval, signals: edges.fire };
}

/**
 * Makes `proc` the process this tab listens to, with a scan state of its own:
 * anything left from the old process (an unanswered approval prompt, a limit
 * line) would hide the new one's first signal.
 * @param {object} session
 * @param {{onData: (fn:(data:string)=>void) => {dispose:()=>void}}} proc a node-pty process
 * @param {(data:string) => void} onData
 */
function connectOutput(session, proc, onData) {
  Object.assign(session, freshScan());
  session.output = proc.onData(onData);
}

/**
 * Stops listening to the tab's process. A killed process still flushes what it
 * had buffered, and that text would land in the new process's terminal.
 */
function disconnectOutput(session) {
  if (session.output) session.output.dispose();
  session.output = null;
}

/**
 * Resizes a terminal. node-pty throws once the process has exited, and its exit
 * event only comes about a second later: in between the tab still has it.
 * @param {{resize:(cols:number, rows:number)=>void}|null} proc
 * @returns {boolean} whether the size was applied
 */
function resizePty(proc, cols, rows, log = (line) => console.warn(line)) {
  if (!proc) return false;
  try {
    proc.resize(cols, rows);
    return true;
  } catch (err) {
    log(`[pty] resize to ${cols}x${rows} not applied: ${(err && err.message) || err}`);
    return false;
  }
}

module.exports = { freshScan, scanOutput, connectOutput, disconnectOutput, resizePty };
