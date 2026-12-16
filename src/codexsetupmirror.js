// ============================================================================
// LunaCore - mirror the applied Claude setup into Codex CLI
// ----------------------------------------------------------------------------
// The Codex target of the setup mirror (src/setupmirror.js holds the shared
// engine), the Codex counterpart of src/agysetupmirror.js. Where Codex 0.146
// reads its user-level config (openai/codex sources: codex-home instructions,
// ext/skills host_roots):
//
//   ~/.codex/AGENTS.md          global instructions. AGENTS.override.md in the
//                               same folder wins over it - reported as a warning.
//   ~/.codex/config.toml        `mcp_servers.<name>` + everything else Codex keeps
//   ~/.codex/skills/<name>/     SKILL.md folders (user scope; the folder Codex's
//                               own skill installer writes to)
//   ~/.codex/.lunacore-mirror.json   the manifest
//
// config.toml is the user's file: LunaCore adds one-line top-level entries
// above the first [table] (src/lunasync.js codexConfigMerge) and owns them by
// NAME - Codex rewrites the file and re-attaches comments, so no comment can
// mark ownership. A user's own server line or [mcp_servers.x] table of the same
// name is never replaced (`name-taken`). `project_doc_fallback_filenames =
// ["CLAUDE.md"]` lets Codex read a repo's CLAUDE.md when it has no AGENTS.md;
// a user's own fallback line is left alone. A bare [mcp_servers] table header
// cannot coexist with the dotted lines (TOML forbids redefining that table),
// so it is a refusal. Codex counts as installed when ~/.codex exists. The
// on/off setting is codex-mirror.local.json in LunaCore's own config dir.
// ============================================================================

'use strict';

const os = require('os');
const path = require('path');
const { codexConfigMerge, stripBom, hasRootDocFallback } = require('./lunasync');
const { createSetupMirror, MirrorRefusal } = require('./setupmirror');

const CODEX_HOME = '.codex';
const RULES_FILE = 'AGENTS.md';
const OVERRIDE_FILE = 'AGENTS.override.md';
const MCP_FILE = 'config.toml';
const SKILLS_DIR = 'skills';
const MANIFEST_FILE = '.lunacore-mirror.json';
const BACKUP_DIR = 'lunacore-backup';
const SETTINGS_FILE = 'codex-mirror.local.json';
const SETUP_STATE = ['.claude', 'luna-setup', 'state.json'];

/** Codex's default project_doc_max_bytes; past it Codex warns about the combined instructions. */
const RULES_BYTE_CAP = 32768;
const BARE_MCP_TABLE_RE = /^\s*\[\s*mcp_servers\s*\]\s*(?:#.*)?$/m;

const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

/** All the paths, from one home dir. */
function layoutFor(home) {
  const root = path.join(home, CODEX_HOME);
  return {
    root,
    config: root,
    rules: path.join(root, RULES_FILE),
    override: path.join(root, OVERRIDE_FILE),
    mcp: path.join(root, MCP_FILE),
    skills: path.join(root, SKILLS_DIR),
    manifest: path.join(root, MANIFEST_FILE),
    backups: path.join(root, BACKUP_DIR),
    claudeHome: path.join(home, '.claude'),
    claudeJson: path.join(home, '.claude.json'),
    setupState: path.join(home, ...SETUP_STATE),
  };
}

/** The manifest's `record`: whether LunaCore wrote the doc fallback line. */
function readRecord(raw) {
  return { docFallback: isObj(raw) && raw.docFallback === true };
}

/**
 * Merges the Claude servers into config.toml text, owned by name.
 * @param {{raw:string, servers:Object, manifest:{servers:string[], record:{docFallback:boolean}}}} args
 * @returns {{text:string, written:string[], skipped:Array<{kind:string,name:string,reason:string}>, record:{docFallback:boolean}}}
 */
function mergeCodexConfig({ raw, servers, manifest }) {
  const text = stripBom(raw);
  if (BARE_MCP_TABLE_RE.test(text)) throw new MirrorRefusal('toml-mcp-table', MCP_FILE);
  // A fallback line LunaCore never wrote is the user's: keep it, add none.
  const userFallback = !manifest.record.docFallback && hasRootDocFallback(text);
  const docFallback = !userFallback;
  const merged = codexConfigMerge(text, servers, manifest.servers, { docFallback, replaceUnowned: false });
  return {
    text: merged.text,
    written: merged.written,
    skipped: merged.skipped.map((s) => ({ kind: 'mcp', name: s.name, reason: s.reason })),
    record: { docFallback },
  };
}

/**
 * @param {{home?:string, fs?:typeof import('fs'), settingsFile?:string, now?:()=>Date,
 *   log?:(line:string)=>void, readSetup?:Function, copySkills?:Function}} [deps]
 */
function createCodexMirror(deps = {}) {
  const p = layoutFor(deps.home || os.homedir());
  return createSetupMirror({
    tag: 'codexmirror',
    notFound: 'codex-not-found',
    settingsFile: SETTINGS_FILE,
    rulesByteCap: RULES_BYTE_CAP,
    rulesCapWarning: `${RULES_FILE} is over ${RULES_BYTE_CAP} bytes; Codex warns past project_doc_max_bytes`,
    paths: p,
    available: (exists) => exists(p.root),
    extraWarnings: (exists) => (exists(p.override) ? [`${OVERRIDE_FILE} exists; Codex reads it instead of ${RULES_FILE}`] : []),
    readRecord,
    mergeMcp: mergeCodexConfig,
  }, deps);
}

module.exports = { createCodexMirror, mergeCodexConfig, layoutFor, RULES_BYTE_CAP, SETTINGS_FILE };
