// ============================================================================
// LunaCore - one long-lived PowerShell that answers the pollers (Windows)
// ----------------------------------------------------------------------------
// ports.js, gpu.js and media.js ask it by name (request('ports')) instead of
// starting powershell.exe for every sample. The script and the line protocol
// are in src/pollWorkerScript.js.
//
//   * Started by the first request, not at boot.
//   * One request at a time; the others wait their turn in arrival order.
//   * A request that is not answered in time kills the process: a hung call
//     inside PowerShell cannot be cancelled any other way.
//   * After a death the next start waits (2 s, 4 s, ... 60 s). Requests made
//     meanwhile are refused at once, so a poller just misses a sample. The
//     first good answer resets the wait.
//   * No request for IDLE_STOP_MS (window hidden) ends it: ~100 MB back.
//   * stop() kills it for good. If LunaCore dies without calling stop(), its
//     end of stdin closes and the script ends by itself.
// ============================================================================

'use strict';

const childProcess = require('child_process');
const { StringDecoder } = require('string_decoder');
const { windowsPowerShellPath } = require('./platform');
const { POLL_NAMES, POLL_WORKER_SCRIPT } = require('./pollWorkerScript');

/** A cold powershell.exe on a busy laptop was measured at 5-20 s. */
const START_TIMEOUT_MS = 60 * 1000;
/** The first ports / GPU call loads its module, 5-10 s on a busy laptop. */
const REQUEST_TIMEOUT_MS = 20 * 1000;
const IDLE_STOP_MS = 5 * 60 * 1000;
const BACKOFF_FIRST_MS = 2000;
const BACKOFF_MAX_MS = 60 * 1000;
/** An answer longer than this is not one of ours. */
const MAX_LINE_CHARS = 4 * 1024 * 1024;
const MAX_STDERR_CHARS = 400;

/** How long to wait before start number `failures` + 1. Pure. */
function backoffMs(failures) {
  if (failures <= 0) return 0;
  return Math.min(BACKOFF_MAX_MS, BACKOFF_FIRST_MS * 2 ** (failures - 1));
}

class PollWorker {
  /**
   * @param {{spawn?: Function, env?: Record<string, string|undefined>, now?: () => number,
   *   setTimeout?: Function, clearTimeout?: Function, log?: (msg: string) => void,
   *   startTimeoutMs?: number, requestTimeoutMs?: number, idleStopMs?: number}} [deps]
   */
  constructor(deps = {}) {
    this.spawn = deps.spawn || childProcess.spawn;
    this.env = deps.env || process.env;
    this.now = deps.now || Date.now;
    this.setTimer = deps.setTimeout || setTimeout;
    this.clearTimer = deps.clearTimeout || clearTimeout;
    this.log = deps.log || ((msg) => console.warn(`[pollworker] ${msg}`));
    this.startTimeoutMs = deps.startTimeoutMs || START_TIMEOUT_MS;
    this.requestTimeoutMs = deps.requestTimeoutMs || REQUEST_TIMEOUT_MS;
    this.idleStopMs = deps.idleStopMs || IDLE_STOP_MS;

    this.child = null;
    this.ready = false;
    /** The request the process is working on: {id, name, resolve, reject} or null. */
    this.current = null;
    this.queue = [];
    this.nextId = 1;
    /** Deaths since the last good answer, and when the next start is allowed. */
    this.failures = 0;
    this.notBefore = 0;
    this.stopped = false;
    this.watchdog = null;
    this.idleTimer = null;
    /** Processes started so far - the "one process, many samples" tests read it. */
    this.starts = 0;
  }

  /**
   * One sample. Resolves with the JSON text ('' = nothing to report) and
   * rejects with the reason when there is none this time.
   * @param {'ports'|'gpu'|'media'} name
   * @returns {Promise<string>}
   */
  request(name) {
    if (!POLL_NAMES.includes(name)) return Promise.reject(new RangeError(`unknown poll request: ${name}`));
    if (this.stopped) return Promise.reject(new Error('the poll worker is stopped'));
    if (!this.child && this.now() < this.notBefore) {
      // One fixed text: the callers log each reason once.
      return Promise.reject(new Error('the poll worker is waiting to restart'));
    }
    return new Promise((resolve, reject) => {
      this.queue.push({ id: this.nextId++, name, resolve, reject });
      this.disarmIdle();
      if (this.child) this.pump();
      else this.start();
    });
  }

  /** Ends the process and refuses everything from now on. Safe to call twice. */
  stop() {
    this.stopped = true;
    this.end(new Error('the poll worker is stopped'));
  }

  start() {
    this.starts += 1;
    let child;
    try {
      child = this.spawn(
        windowsPowerShellPath(this.env),
        ['-NoProfile', '-NonInteractive', '-Command', POLL_WORKER_SCRIPT],
        { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] },
      );
    } catch (err) {
      this.fail(`could not start: ${(err && err.message) || err}`);
      return;
    }
    this.child = child;
    this.ready = false;
    let pending = '';
    let stderr = '';
    const decoder = new StringDecoder('utf8');
    // Every handler checks that this child is still the current one: a killed
    // process may still deliver output and its exit after the next one started.
    child.stdout.on('data', (chunk) => {
      if (this.child !== child) return;
      pending += decoder.write(chunk);
      let at = pending.indexOf('\n');
      while (at !== -1 && this.child === child) {
        const line = pending.slice(0, at).trim();
        pending = pending.slice(at + 1);
        this.onLine(line);
        at = pending.indexOf('\n');
      }
      if (this.child === child && pending.length > MAX_LINE_CHARS) this.fail('sent an endless line');
    });
    child.stderr.on('data', (chunk) => {
      if (stderr.length < MAX_STDERR_CHARS) stderr = (stderr + chunk).slice(0, MAX_STDERR_CHARS);
    });
    child.on('error', (err) => {
      if (this.child === child) this.fail(`failed: ${(err && err.message) || err}`);
    });
    child.on('exit', (code) => {
      const detail = stderr.replace(/\s+/g, ' ').trim();
      if (this.child === child) this.fail(`exited with ${code}${detail ? `: ${detail}` : ''}`);
    });
    // A write to a process that just died reports here; its exit says the rest.
    child.stdin.on('error', () => {});
    this.arm(this.startTimeoutMs, 'did not start in time');
  }

  onLine(line) {
    if (!this.ready) {
      // Anything before "ready" is noise from the console host.
      if (line !== 'ready') return;
      this.ready = true;
      this.disarm();
      this.pump();
      return;
    }
    const match = /^(\d+) (ok|error)(?: (.*))?$/.exec(line);
    if (!match || !this.current || Number(match[1]) !== this.current.id) return;
    const { resolve, reject } = this.current;
    this.current = null;
    this.disarm();
    const text = match[3] || '';
    if (match[2] === 'ok') {
      this.failures = 0;
      resolve(text);
    } else {
      // The process is fine, this one query is not (no counter on this PC).
      reject(new Error(text || 'the query failed'));
    }
    this.pump();
  }

  /** Hands the next waiting request to the process, or starts the idle countdown. */
  pump() {
    if (!this.child || !this.ready || this.current) return;
    const next = this.queue.shift();
    if (!next) {
      this.armIdle();
      return;
    }
    this.current = next;
    this.arm(this.requestTimeoutMs, `did not answer '${next.name}' in time`);
    this.child.stdin.write(`${next.id} ${next.name}\n`);
  }

  /** The process is gone or useless: refuse what waited, delay the next start. */
  fail(reason) {
    this.failures += 1;
    const wait = backoffMs(this.failures);
    this.notBefore = this.now() + wait;
    this.log(`${reason} - next start in ${wait / 1000} s at the earliest`);
    this.end(new Error(`the poll worker ${reason}`));
  }

  /** Drops the process (killing it if it still runs) and rejects every open request. */
  end(error) {
    this.disarm();
    this.disarmIdle();
    const child = this.child;
    const open = this.current ? [this.current, ...this.queue] : this.queue;
    this.child = null;
    this.ready = false;
    this.current = null;
    this.queue = [];
    if (child) {
      try {
        child.stdin.end();
        child.kill();
      } catch (err) {
        this.log(`could not kill the process: ${(err && err.message) || err}`);
      }
    }
    for (const { reject } of open) reject(error);
  }

  arm(ms, reason) {
    this.disarm();
    this.watchdog = this.setTimer(() => {
      this.watchdog = null;
      this.fail(reason);
    }, ms);
    if (this.watchdog && this.watchdog.unref) this.watchdog.unref();
  }

  disarm() {
    if (this.watchdog) this.clearTimer(this.watchdog);
    this.watchdog = null;
  }

  armIdle() {
    this.disarmIdle();
    this.idleTimer = this.setTimer(() => {
      this.idleTimer = null;
      this.end(new Error('the poll worker went idle'));
    }, this.idleStopMs);
    if (this.idleTimer && this.idleTimer.unref) this.idleTimer.unref();
  }

  disarmIdle() {
    if (this.idleTimer) this.clearTimer(this.idleTimer);
    this.idleTimer = null;
  }
}

module.exports = { PollWorker, backoffMs, START_TIMEOUT_MS, REQUEST_TIMEOUT_MS, IDLE_STOP_MS, BACKOFF_MAX_MS };
