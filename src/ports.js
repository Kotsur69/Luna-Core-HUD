// ============================================================================
// LunaCore - localhost port tracker (Phase 7B / backlog)
// ----------------------------------------------------------------------------
// Passive view of listening ports on this machine (dev servers etc.):
//   * scanPorts()   - one-shot scan -> list of { port, procId, name, system }.
//   * pidOnPort()   - PID listening on a specific TCP port (via platform.js).
//   * PortWatcher   - periodic scan with a callback (like TranscriptWatcher).
//   * killProcess() - kills a process tree by PID (only on an explicit user action).
//
// In the spirit of the Passive Observer: this only reads system state
// (Get-NetTCPConnection on Windows / lsof on macOS & POSIX via src/platform.js).
// Zero tokens, nothing reaches the model.
// ============================================================================

'use strict';

const {
  scanListeningPorts,
  parseWindowsPorts,
  parsePosixPorts,
  dedupeByPort,
  pidOnPort,
  killTree,
  isValidPid,
} = require('./platform');

// B5: processes that listen on a dev machine but are never the thing you are
// looking for. The panel answers "where is my app running" - svchost and its
// friends only bury the answer. Classified HERE (one place, unit-tested) and
// shipped as a flag; whether to hide them stays a renderer-side view decision,
// so the filter is a toggle and never a silent drop.
const SYSTEM_PROCS = new Set([
  // Windows
  'system', 'idle', 'svchost', 'services', 'lsass', 'wininit', 'smss', 'csrss',
  'winlogon', 'spoolsv', 'dashost', 'searchapp', 'searchhost', 'sihost',
  'msmpeng', 'wslservice', 'vmms', 'vmcompute', 'mssense', 'officeclicktorun',
  // macOS / Linux
  'launchd', 'systemd', 'systemd-resolve', 'systemd-resolved', 'rapportd',
  'controlce', 'controlcenter', 'sshd', 'cupsd', 'mdnsresponder',
  'avahi-daemon', 'rpcbind', 'rpc.statd', 'dnsmasq',
]);

// Ports that belong to the user even when the range rule below says otherwise -
// a local nginx/Caddy/Docker on 80 or 443 is exactly what you want to see.
const DEV_PORTS = new Set([
  80, 443, 3000, 3001, 4000, 4200, 5000, 5173, 5174, 5432, 6379, 7860,
  8000, 8080, 8081, 8888, 9000, 11434,
]);

/**
 * B5: is this row OS noise rather than something the user started?
 *
 * Three signals, cheapest first: a known system process name, the privileged
 * range below 1024 (binding it needs admin, so on a dev box it is the OS), and
 * the dynamic/ephemeral range from 49152 up, which on Windows is almost all
 * RPC. DEV_PORTS wins over both ranges - a heuristic that hides your own web
 * server is worse than no heuristic at all.
 *
 * @param {{port:number, name?:string}} row
 * @returns {boolean}
 */
function isSystemPort(row) {
  if (!row) return false;
  const port = row.port | 0;
  if (DEV_PORTS.has(port)) return false;
  if (SYSTEM_PROCS.has(String(row.name || '').toLowerCase())) return true;
  return port < 1024 || port >= 49152;
}

/**
 * One-shot scan of listening localhost ports.
 * Rows carry the B5 `system` flag; the parsers stay untagged so they remain
 * pure text -> rows, and the classification lives in exactly one place.
 *
 * @param {{platform?:string, env?:Record<string, string|undefined>, execFileImpl?:Function, timeoutMs?:number}} [opts]
 * @returns {Promise<Array<{port:number, procId:number, name:string, system:boolean}>>}
 */
async function scanPorts(opts = {}) {
  const rows = await scanListeningPorts(opts);
  return rows.map((r) => ({ ...r, system: isSystemPort(r) }));
}

/**
 * The same scan through the shared PowerShell worker (src/pollWorker.js), for
 * the periodic watcher on Windows: scanPorts() starts a powershell.exe per call.
 *
 * @param {(name: string) => Promise<string>} query
 * @returns {Promise<Array<{port:number, procId:number, name:string, system:boolean}>>}
 */
async function scanPortsVia(query) {
  return parseWindowsPorts(await query('ports')).map((r) => ({ ...r, system: isSystemPort(r) }));
}

/**
 * Kills a process tree by PID via `src/platform.js`. Resolves to whether it worked.
 * @param {number} pid
 * @param {{platform?:string, execFileImpl?:Function, killImpl?:Function, log?:(msg:string) => void}} [opts]
 * @returns {Promise<boolean>}
 */
async function killProcess(pid, opts = {}) {
  if (!isValidPid(pid)) return false;
  const res = await killTree(pid, opts);
  if (!res.ok) {
    const log = typeof opts.log === 'function' ? opts.log : (msg) => console.warn(`[ports] ${msg}`);
    log(`killProcess(${pid}) failed: ${res.reason || 'unknown error'}`);
  }
  return res.ok;
}

/**
 * Periodically scans ports and emits the list whenever it changes.
 * Emitting only on a real change keeps IPC and DOM churn down.
 */
class PortWatcher {
  /**
   * @param {(ports: Array<{port:number,procId:number,name:string,system:boolean}>) => void} onUpdate
   * @param {number} [intervalMs]
   * @param {{scan?:Function, log?:(msg:string) => void, platform?:string}} [opts]
   */
  constructor(onUpdate, intervalMs = 4000, opts = {}) {
    this.onUpdate = onUpdate;
    this.intervalMs = intervalMs;
    this.scan = typeof opts.scan === 'function' ? opts.scan : () => scanPorts(opts.platform ? { platform: opts.platform } : {});
    this.log = typeof opts.log === 'function' ? opts.log : (msg) => console.warn(`[ports] ${msg}`);
    this.timer = null;
    this.lastJson = '';
    this.busy = false;
    this.loggedErrors = new Set();
  }

  start() {
    if (this.timer) return;
    this.lastJson = ''; // whoever just started watching gets the first scan, changed or not
    this.timer = setInterval(() => this.tick(), this.intervalMs);
    this.tick(); // first scan immediately
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async tick() {
    if (this.busy) return; // do not overlap scans if the previous one is running
    this.busy = true;
    try {
      const ports = await this.scan();
      const json = JSON.stringify(ports);
      if (json !== this.lastJson) {
        this.lastJson = json;
        this.onUpdate(ports);
      }
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      if (!this.loggedErrors.has(reason) && this.loggedErrors.size < 32) {
        this.loggedErrors.add(reason);
        this.log(`port scan failed: ${reason}`);
      }
    } finally {
      this.busy = false;
    }
  }

  /** Forces an immediate scan (e.g. right after killing a process). */
  refresh() {
    this.lastJson = ''; // force an emit on the next scan
    this.tick();
  }
}

module.exports = {
  scanPorts,
  scanPortsVia,
  pidOnPort,
  killProcess,
  PortWatcher,
  parseWindows: parseWindowsPorts,
  parsePosix: parsePosixPorts,
  dedupeByPort,
  isSystemPort,
};
