// ============================================================================
// LunaCore - a `claude -p` call's MCP servers, handed to one agy call
// ----------------------------------------------------------------------------
// Luna's Work roles get their tools through `--mcp-config <inline JSON>`:
// the Playtester its app bridge (src/lunasworkBridge.js, Playwright for the
// web), the Researcher its browser, Lighthouse its server. agy has no such
// flag - it reads MCP servers only from ~/.gemini/config/mcp_config.json - so
// before this, a role set to agy silently ran with none of them (run
// lwmx9g2oaj: four Playtester passes, no game tools, PLATEAU).
//
// For the length of ONE agy call, each of the call's servers is written into
// that file under a LunaCore-owned name, and removed when the call ends,
// throws or times out:
//
//   luna-tools-<8 hex nonce>-<server name>
//
//   serversFromArgs(args)    the argv's inline --mcp-config -> agy entries
//                            (stdio: command/args/env, http: url/headers;
//                            SSE, file paths and bad shapes are skipped)
//   createAgyCallServers()   withServers(servers, fn): write, run, remove
//   toolsNote(names)         a prompt line naming the call's servers
//   shared / setShared       main sets the process-wide instance; until then
//                            it is off, so tests never touch the user's file
//
// The file's safety rules are agyintake's (readAgyConfig / writeAgyConfig):
// a file that is not plain JSON or not the expected shape is left untouched
// (the call runs without tools, logged); only our own keys change; writes are
// a temp file renamed over the original, through a symlink to its target.
// Reads and writes are synchronous, so two calls of this process never
// interleave a read-modify-write. The first call of a process sweeps entries
// a crashed LunaCore left behind (LunaCore is single-instance).
//
// Known limits, the same as agyintake's: the file is global, so another agy
// session of this OS user sees the entries while a call runs; agy has no
// per-call server list, so the user's own servers stay visible next to ours.
// Headless agy cannot ask before an MCP tool call, so execAgy pre-approves
// the argv's allowed tools on these servers (serverOfCallName, `--settings`).
// ============================================================================

'use strict';

const fs = require('fs');
const crypto = require('crypto');
const { agyMcpConfigPath, readAgyConfig, writeAgyConfig } = require('./agyintake');

const CALL_SERVER_PREFIX = 'luna-tools-';
/** A server name as it may appear inside an entry name. */
const SERVER_NAME_RE = /^[A-Za-z0-9_-]{1,40}$/;
const NONCE_RE = /^[0-9a-f]{8}$/;
// Exactly the names register() writes: a user's own 'luna-tools-…' server is never swept.
const OWNED_NAME_RE = /^luna-tools-[0-9a-f]{8}-([A-Za-z0-9_-]{1,40})$/;
const MAX_SERVERS = 8;
const MAX_ARGS = 64;
const MAX_ARG_CHARS = 4096;
const MAX_ENV_KEYS = 32;
const MAX_HEADERS = 16;
const HTTP_URL_RE = /^https?:\/\/[^\s]+$/i;
const MAX_URL_CHARS = 2048;
// The commands Luna's Work's own builders use: LunaCore's binary (the playtest
// bridge, src/lunasworkBridge.js) or a bare node / npx (Playwright, Lighthouse).
// agy runs whatever this file names, so nothing else is ever written there.
const BARE_COMMAND_RE = /^(?:node|npx)(?:\.exe|\.cmd)?$/i;
const defaultAllowedCommand = (command) => command === process.execPath || BARE_COMMAND_RE.test(command);

const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
// Code or class name only: a config's text can hold tokens.
const errCode = (err) => (err && (err.code || err.name)) || 'error';

/** The value right after `flag` in an argv, else null. */
function argValue(args, flag) {
  const list = Array.isArray(args) ? args : [];
  const i = list.indexOf(flag);
  return i >= 0 && i + 1 < list.length && typeof list[i + 1] === 'string' ? list[i + 1] : null;
}

/** A plain {string: string} map, capped; null when any value is not a string. */
function stringMap(raw, max) {
  if (raw === undefined) return {};
  if (!isObj(raw)) return null;
  const entries = Object.entries(raw);
  if (entries.length > max || entries.some(([k, v]) => !k || typeof v !== 'string')) return null;
  return Object.fromEntries(entries);
}

/** One server of a Claude --mcp-config -> agy's entry shape, or null when agy cannot (or may not) run it. */
function toAgyEntry(server, isAllowedCommand) {
  if (!isObj(server)) return null;
  const type = typeof server.type === 'string' ? server.type : server.url ? 'http' : 'stdio';
  if (type === 'stdio') {
    if (typeof server.command !== 'string' || !server.command.trim() || !isAllowedCommand(server.command)) return null;
    const args = server.args === undefined ? [] : server.args;
    if (!Array.isArray(args) || args.length > MAX_ARGS || args.some((a) => typeof a !== 'string' || a.length > MAX_ARG_CHARS)) return null;
    const env = stringMap(server.env, MAX_ENV_KEYS);
    if (env === null) return null;
    return { command: server.command, args: [...args], ...(Object.keys(env).length ? { env } : {}) };
  }
  if (type === 'http') {
    if (typeof server.url !== 'string' || server.url.length > MAX_URL_CHARS || !HTTP_URL_RE.test(server.url)) return null;
    const headers = stringMap(server.headers, MAX_HEADERS);
    if (headers === null) return null;
    return { url: server.url, ...(Object.keys(headers).length ? { headers } : {}) };
  }
  // agy speaks Streamable HTTP and stdio only; the legacy SSE transport is not supported.
  return null;
}

/**
 * The agy entries of a `claude -p` argv's inline `--mcp-config`. Only inline
 * JSON is read (Luna's Work passes it that way); a file path is not.
 * @param {unknown} args
 * @param {{isAllowedCommand?:(command:string)=>boolean}} [opts] which stdio commands may be
 *   written (default: LunaCore's own binary, node, npx)
 * @returns {Record<string, object>} server name -> agy entry
 */
function serversFromArgs(args, { isAllowedCommand = defaultAllowedCommand } = {}) {
  const raw = argValue(args, '--mcp-config');
  if (raw === null || !raw.trim().startsWith('{')) return {};
  let doc;
  try {
    doc = JSON.parse(raw);
  } catch {
    return {};
  }
  if (!isObj(doc) || !isObj(doc.mcpServers)) return {};
  const out = {};
  for (const [name, server] of Object.entries(doc.mcpServers).slice(0, MAX_SERVERS)) {
    if (!SERVER_NAME_RE.test(name)) continue;
    const entry = toAgyEntry(server, isAllowedCommand);
    if (entry) out[name] = entry;
  }
  return out;
}

/** A prompt line that names the call's servers, so agy picks them over the user's own. */
function toolsNote(names) {
  const list = (Array.isArray(names) ? names : []).filter((n) => typeof n === 'string' && n);
  if (!list.length) return '';
  return `Your tools for this task are on the MCP server(s) named ${list.join(', ')}. Use those; other MCP servers you may see are not part of this task.`;
}

/**
 * @param {{file?:string, fsImpl?:object, log?:(line:string)=>void, nonce?:()=>string}} [opts]
 */
function createAgyCallServers({
  file = agyMcpConfigPath(),
  fsImpl = fs,
  log = () => {},
  nonce = () => crypto.randomBytes(4).toString('hex'),
} = {}) {
  let swept = false;

  /** Writes `mutate(servers)` back; false (logged) when the file cannot be read or written. */
  function rewrite(what, mutate) {
    const read = readAgyConfig(file, fsImpl);
    if (!read.ok) {
      log(`[agy-tools] ${what}: agy MCP config not changed (${read.error})`);
      return false;
    }
    const servers = isObj(read.doc.mcpServers) ? read.doc.mcpServers : {};
    const next = mutate(servers);
    if (next === null) return true;
    try {
      writeAgyConfig(file, { ...read.doc, mcpServers: next }, fsImpl);
      return true;
    } catch (err) {
      log(`[agy-tools] ${what}: agy MCP config not written (${errCode(err)})`);
      return false;
    }
  }

  /** Removes the entries a crashed process left (once per process, before the first write). */
  function sweepOnce() {
    if (swept) return;
    swept = true;
    rewrite('sweep', (servers) => {
      const stale = Object.keys(servers).filter((n) => OWNED_NAME_RE.test(n));
      if (!stale.length) return null;
      log(`[agy-tools] removed ${stale.length} entr${stale.length === 1 ? 'y' : 'ies'} left by an earlier LunaCore`);
      return Object.fromEntries(Object.entries(servers).filter(([n]) => !OWNED_NAME_RE.test(n)));
    });
  }

  function register(servers) {
    const entries = Object.entries(isObj(servers) ? servers : {});
    if (!entries.length) return [];
    sweepOnce();
    const id = String(nonce());
    if (!NONCE_RE.test(id)) throw new Error('agy call server nonce must be 8 hex characters');
    const named = entries.map(([name, entry]) => [`${CALL_SERVER_PREFIX}${id}-${name}`, entry]);
    const ok = rewrite('register', (current) => ({ ...current, ...Object.fromEntries(named) }));
    return ok ? named.map(([name]) => name) : [];
  }

  /** Names a failed removal left in the file; retried before the next call. */
  const leftover = new Set();

  function unregister(names) {
    if (!names.length) return;
    const own = new Set(names);
    const removed = rewrite('unregister', (current) => Object.fromEntries(Object.entries(current).filter(([n]) => !own.has(n))));
    if (!removed) names.forEach((n) => leftover.add(n));
  }

  function retryLeftover() {
    if (!leftover.size) return;
    const names = [...leftover];
    leftover.clear();
    unregister(names);
  }

  /**
   * Runs `fn(names)` with the servers in agy's config; they are removed
   * afterwards, whether `fn` resolves or throws. No servers = no file access.
   * @template T
   * @param {Record<string, object>} servers serversFromArgs() output
   * @param {(names:string[]) => Promise<T>} fn
   * @returns {Promise<T>}
   */
  async function withServers(servers, fn) {
    retryLeftover();
    const names = register(servers);
    try {
      return await fn(names);
    } finally {
      unregister(names);
    }
  }

  return { withServers };
}

/** The argv's server name behind one of register()'s names, else null. */
function serverOfCallName(name) {
  const m = typeof name === 'string' ? name.match(OWNED_NAME_RE) : null;
  return m ? m[1] : null;
}

/** Off until main sets one: nothing is written, the call runs without the servers. */
const OFF = Object.freeze({ withServers: async (_servers, fn) => fn([]) });
let shared = null;

/** The process-wide instance main set, else the off one. */
function sharedAgyCallServers() {
  return shared || OFF;
}

/** main only: the instance every agy call uses (null turns it off again). */
function setSharedAgyCallServers(instance) {
  shared = instance && typeof instance.withServers === 'function' ? instance : null;
}

module.exports = {
  CALL_SERVER_PREFIX,
  serversFromArgs,
  toolsNote,
  serverOfCallName,
  createAgyCallServers,
  sharedAgyCallServers,
  setSharedAgyCallServers,
};
