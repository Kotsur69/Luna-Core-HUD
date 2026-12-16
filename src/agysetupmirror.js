// ============================================================================
// LunaCore - mirror the applied Claude setup into Antigravity (agy)
// ----------------------------------------------------------------------------
// The agy target of the setup mirror (src/setupmirror.js holds the shared
// engine: managed rules block, owned-by-name MCP servers, skills, manifest,
// backups, refusals). Where agy reads its global config (checked against
// agy's built-in `agy-customizations` docs and its changelog):
//
//   ~/.gemini/config/AGENTS.md          global rules (always on). agy also
//                                       reads ~/.gemini/GEMINI.md, but Gemini
//                                       CLI reads that one too - this file is
//                                       agy's alone.
//   ~/.gemini/config/mcp_config.json    {"mcpServers": {...}}
//   ~/.gemini/config/skills/<name>/     SKILL.md folders
//   ~/.gemini/config/.lunacore-mirror.json   the manifest
//
// mcp_config.json: agy's schema has no room for a tag key, so ownership is by
// NAME (manifest). A name the user already has is left alone and reported as
// `name-taken`; a managed server the user disabled in agy stays disabled.
// Backups go to ~/.gemini/lunacore-backup/. agy counts as installed when
// ~/.gemini/config or ~/.gemini/antigravity-cli exists. The on/off setting is
// agy-mirror.local.json in LunaCore's own config dir.
// ============================================================================

'use strict';

const os = require('os');
const path = require('path');
const { stripBom } = require('./lunasync');
const { createSetupMirror, MirrorRefusal, isPathScoped } = require('./setupmirror');

const AGY_HOME = '.gemini';
const AGY_CONFIG = 'config';
const AGY_CLI_DIR = 'antigravity-cli';
const RULES_FILE = 'AGENTS.md';
const MCP_FILE = 'mcp_config.json';
const SKILLS_DIR = 'skills';
const MANIFEST_FILE = '.lunacore-mirror.json';
const BACKUP_DIR = 'lunacore-backup';
const SETTINGS_FILE = 'agy-mirror.local.json';
const SETUP_STATE = ['.claude', 'luna-setup', 'state.json'];

/** agy truncates a rule file past this many bytes (agy-customizations docs, rules.md). */
const RULES_BYTE_CAP = 24000;

const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

/** All the paths, from one home dir. */
function layoutFor(home) {
  const agyHome = path.join(home, AGY_HOME);
  const config = path.join(agyHome, AGY_CONFIG);
  return {
    root: agyHome,
    agyHome,
    config,
    cliDir: path.join(agyHome, AGY_CLI_DIR),
    rules: path.join(config, RULES_FILE),
    mcp: path.join(config, MCP_FILE),
    skills: path.join(config, SKILLS_DIR),
    manifest: path.join(config, MANIFEST_FILE),
    backups: path.join(agyHome, BACKUP_DIR),
    claudeHome: path.join(home, '.claude'),
    claudeJson: path.join(home, '.claude.json'),
    setupState: path.join(home, ...SETUP_STATE),
  };
}

/** One neutral server (normalizeMcpServers) -> agy's mcp_config.json shape, or null when agy cannot run it. */
function toAgyServer(server, previous) {
  const disabled = isObj(previous) && previous.disabled === true ? { disabled: true } : {};
  if (server.kind === 'stdio') {
    const env = Object.keys(server.env).length ? { env: server.env } : {};
    return { command: server.command, args: server.args, ...env, ...disabled };
  }
  if (server.kind === 'http') {
    const headers = Object.keys(server.headers).length ? { headers: server.headers } : {};
    return { url: server.url, ...headers, ...disabled };
  }
  // agy speaks Streamable HTTP only; the legacy SSE transport is not supported.
  return null;
}

/**
 * Merges LunaCore's servers into agy's MCP config. Entries named in
 * `ownedNames` (what the previous sync wrote) are dropped and re-emitted;
 * every other entry and every other top-level key is kept as it was.
 * @param {Object|null} existing parsed mcp_config.json (null = none yet)
 * @param {Object<string,Object>} servers normalizeMcpServers() output
 * @param {string[]} ownedNames
 * @returns {{config:Object, written:string[], skipped:Array<{kind:string,name:string,reason:string}>}}
 */
function mergeMcpConfig(existing, servers, ownedNames) {
  const base = isObj(existing) ? existing : {};
  const current = isObj(base.mcpServers) ? base.mcpServers : {};
  const owned = new Set(ownedNames);
  // fromEntries defines own properties, so a "__proto__" key stays a plain key.
  const kept = Object.entries(current).filter(([name]) => !owned.has(name));
  const taken = new Set(kept.map(([name]) => name));
  const added = [];
  const written = [];
  const skipped = [];
  for (const [name, server] of Object.entries(servers)) {
    if (taken.has(name)) {
      skipped.push({ kind: 'mcp', name, reason: 'name-taken' });
      continue;
    }
    const previous = owned.has(name) && Object.prototype.hasOwnProperty.call(current, name) ? current[name] : null;
    const entry = toAgyServer(server, previous);
    if (!entry) {
      skipped.push({ kind: 'mcp', name, reason: 'sse-unsupported' });
      continue;
    }
    added.push([name, entry]);
    written.push(name);
  }
  return { config: { ...base, mcpServers: Object.fromEntries([...kept, ...added]) }, written, skipped };
}

/** mcp_config.json text -> object or null (missing/empty); anything else that is not an object is a refusal. */
function parseMcpConfig(raw) {
  const text = stripBom(raw);
  if (!text.trim()) return null;
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new MirrorRefusal('broken-json', MCP_FILE);
  }
  if (!isObj(data)) throw new MirrorRefusal('broken-json', MCP_FILE);
  if (data.mcpServers !== undefined && !isObj(data.mcpServers)) throw new MirrorRefusal('broken-json', MCP_FILE);
  return data;
}

/**
 * @param {{home?:string, fs?:typeof import('fs'), settingsFile?:string, now?:()=>Date,
 *   log?:(line:string)=>void, readSetup?:Function, copySkills?:Function}} [deps]
 */
function createAgyMirror(deps = {}) {
  const p = layoutFor(deps.home || os.homedir());
  return createSetupMirror({
    tag: 'agymirror',
    notFound: 'agy-not-found',
    settingsFile: SETTINGS_FILE,
    rulesByteCap: RULES_BYTE_CAP,
    rulesCapWarning: `${RULES_FILE} is over ${RULES_BYTE_CAP} bytes; agy truncates it`,
    paths: p,
    available: (exists) => exists(p.config) || exists(p.cliDir),
    mergeMcp: ({ raw, servers, manifest }) => {
      const merged = mergeMcpConfig(parseMcpConfig(raw), servers, manifest.servers);
      return { text: `${JSON.stringify(merged.config, null, 2)}\n`, written: merged.written, skipped: merged.skipped };
    },
  }, deps);
}

module.exports = {
  createAgyMirror,
  mergeMcpConfig,
  isPathScoped,
  layoutFor,
  RULES_BYTE_CAP,
  SETTINGS_FILE,
};
