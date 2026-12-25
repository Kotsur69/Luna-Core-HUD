// ============================================================================
// LunaCore - GPU usage sampling (System tab, "just like CPU")
// ----------------------------------------------------------------------------
// Windows only, vendor-agnostic: reads the same DXGI "GPU Engine" performance
// counters Task Manager's own GPU column reads - no NVIDIA/AMD SDK, no native
// dependency. Summed across the *engtype_3D instances (one per process/adapter)
// and capped at 100, mirroring how Task Manager derives its single headline
// "GPU" percentage from the same counter family.
//
// Passive Observer: read-only, no write, no network, no token cost - same
// spirit as telemetry.js's os.* calls. Node has no GPU counter API, so the
// reading comes from the shared PowerShell worker (src/pollWorker.js).
//
// Kept OUT of telemetry.js on purpose: that module's whole contract is a pure,
// synchronous sample() fed by os.* calls (see its own header comment) so it
// stays trivially testable. This one is asynchronous and can fail, so it runs
// on its own slower timer; main.js stamps the latest cached reading onto each
// telemetry tick's payload instead of this module ever touching IPC or the
// renderer. While no GPU meter is on screen the timer is stopped
// (src/feedgate.js) and there is no reading, rather than an old one.
// ============================================================================

'use strict';

const IS_WINDOWS = process.platform === 'win32';
const DARWIN_UNSUPPORTED = Object.freeze({ unsupported: true, reason: 'macos' });

/** Slower than telemetry.js's 2s: the percentage is an average over this span. */
const SAMPLE_MS = 3000;
/** Failure reasons logged once each, so a PC without the counter does not flood the log. */
const MAX_LOGGED_REASONS = 32;

/**
 * Parses the worker's 'gpu' answer into { percent } or null.
 * Null covers every "nothing to show" case alike (no counter, RDP session
 * with no GPU exposed, malformed output) - same one-shape-for-unknown rule
 * telemetry.js uses for a machine that cannot report its CPU.
 * @param {string} stdout
 * @returns {{percent:number}|null}
 */
function parseGpu(stdout) {
  if (!stdout || !stdout.trim()) return null;
  let data;
  try {
    data = JSON.parse(stdout);
  } catch {
    return null;
  }
  const percent = data && typeof data.percent === 'number' && Number.isFinite(data.percent) ? data.percent : null;
  if (percent === null) return null;
  return { percent: Math.max(0, Math.min(100, Math.round(percent))) };
}

/**
 * One-shot GPU sample.
 * - macOS: Macs do not expose Windows DXGI counters or nvidia-smi, so return
 *   an explicit unsupported state instead of fabricated zeros.
 * - Windows: asks the poll worker for the DXGI GPU Engine counters; rejects
 *   with the reason when it has no answer.
 * - Other OS: resolves null.
 * @param {{ platform?: string, query?: (name: string) => Promise<string> }} [deps]
 */
async function sampleGpu(deps = {}) {
  const platform = deps.platform || process.platform;
  if (platform === 'darwin') return DARWIN_UNSUPPORTED;
  if (platform !== 'win32' || typeof deps.query !== 'function') return null;
  return parseGpu(await deps.query('gpu'));
}

/**
 * Samples the GPU on its own timer and keeps the latest reading cached.
 * `current()` is a plain getter - main.js reads it once per telemetry tick
 * (see startTelemetryWatcher) rather than this class pushing anything itself.
 */
class GpuSampler {
  /**
   * @param {number} [intervalMs]
   * @param {{ platform?: string, query?: (name: string) => Promise<string>, log?: (msg: string) => void }} [deps]
   */
  constructor(intervalMs = SAMPLE_MS, deps = {}) {
    this.intervalMs = intervalMs;
    this.deps = deps;
    this.log = deps.log || ((msg) => console.warn(`[gpu] ${msg}`));
    this.loggedReasons = new Set();
    this.platform = deps.platform || process.platform;
    this.timer = null;
    this.latest = this.platform === 'darwin' ? DARWIN_UNSUPPORTED : null;
    this.busy = false;
  }

  start() {
    if (this.platform === 'darwin') {
      this.latest = DARWIN_UNSUPPORTED;
      return;
    }
    if (this.timer) return;
    this.timer = setInterval(() => this.tick(), this.intervalMs);
    if (this.timer.unref) this.timer.unref();
    this.tick(); // first reading immediately, do not wait a full interval
  }

  /** Stops sampling and forgets the reading: an old number must not pass for a current one. */
  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (this.platform !== 'darwin') this.latest = null;
  }

  async tick() {
    if (this.platform === 'darwin') {
      this.latest = DARWIN_UNSUPPORTED;
      return;
    }
    if (this.busy) return; // the last question is still open
    this.busy = true;
    try {
      const reading = await sampleGpu(this.deps);
      // Stopped while waiting: see stop().
      this.latest = this.timer ? reading : null;
    } catch (err) {
      this.latest = null;
      const reason = (err && err.message) || String(err);
      if (!this.loggedReasons.has(reason) && this.loggedReasons.size < MAX_LOGGED_REASONS) {
        this.loggedReasons.add(reason);
        this.log(`no reading: ${reason}`);
      }
    } finally {
      this.busy = false;
    }
  }

  /** Latest cached reading, unsupported state on macOS, or null before the first sample lands. */
  current() {
    return this.latest;
  }
}

module.exports = { sampleGpu, parseGpu, GpuSampler, IS_WINDOWS, DARWIN_UNSUPPORTED };
