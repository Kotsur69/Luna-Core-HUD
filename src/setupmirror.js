// ============================================================================
// LunaCore - mirror the applied Claude setup into another agent CLI (engine)
// ----------------------------------------------------------------------------
// After `luna-setup use <profile>` rewrites ~/.claude (src/claudesetup.js), a
// mirror writes the same setup into another CLI's machine-wide config, so both
// follow it. The CLI-specific parts (where its files live, how its MCP config
// is merged) come from a target: src/agysetupmirror.js (Antigravity) and
// src/codexsetupmirror.js (Codex CLI). Everything below is shared:
//
//   * rules file: one marked block (src/lunasync.js upsertManagedBlock) with
//     ~/.claude/CLAUDE.md, the always-loaded rules inline (no `paths:`
//     frontmatter) and pointers to the path-scoped ones. Text outside the
//     block is never touched; a block without its end marker is a refusal.
//   * MCP config: the user-level Claude servers (~/.claude.json `mcpServers`),
//     merged by the target. Ownership is by NAME, recorded in the manifest.
//   * skills: copies of ~/.claude/skills (src/lunasyncio.js writeSkills); only
//     folders named in the manifest are ever removed.
//   * manifest (.lunacore-mirror.json): owned server and skill names, the
//     profile mirrored and when, plus whatever the target records.
//
// Safety: every file is read and every change computed before the first
// write. A target that exists but cannot be read, or config that does not
// parse, is a refusal - never "treat as empty and overwrite". Each file gets a
// one-time backup before LunaCore first changes it, and every write is temp
// file + rename. Nothing is created when the CLI is not installed.
//
// The on/off setting lives in LunaCore's own config dir (<target>.local.json).
// With no setting saved it is on exactly when the CLI is found. Results hold
// names and counts only, never MCP env/header values.
// ============================================================================

'use strict';

const nodeFs = require('fs');
const path = require('path');
const { buildInstructions, upsertManagedBlock, normalizeMcpServers, stripBom } = require('./lunasync');
const { readClaudeSetup, writeSkills } = require('./lunasyncio');

const MANIFEST_VERSION = 1;
const PROFILE_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/i;
const MAX_NAMES = 500;

const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const errCode = (err) => (err && typeof err.code === 'string' ? err.code : err instanceof Error ? err.message : String(err));

/** A planned refusal: the code the caller reports, plus a short detail (a file name). */
class MirrorRefusal extends Error {
  constructor(code, detail) {
    super(detail ? `${code}: ${detail}` : code);
    this.code = code;
    this.detail = detail || '';
  }
}

/** True when a rule file opens with frontmatter that scopes it to `paths:` (Claude loads it on demand only). */
function isPathScoped(text) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(stripBom(text));
  return !!m && /^paths\s*:/m.test(m[1]);
}

/** A list of unique, plain names from untrusted JSON. */
function nameList(value) {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((n) => typeof n === 'string' && n && n.length <= 100))].slice(0, MAX_NAMES);
}

/**
 * The target a mirror writes into.
 * @typedef {Object} MirrorTarget
 * @property {string} tag log prefix, e.g. 'agymirror'
 * @property {string} notFound error code when the CLI is not installed
 * @property {string} settingsFile file name of the on/off setting in LunaCore's config dir
 * @property {number} rulesByteCap a rules file past this size gets a warning
 * @property {string} rulesCapWarning the warning text for that
 * @property {{root:string, config:string, rules:string, mcp:string, skills:string,
 *   manifest:string, backups:string, claudeHome:string, claudeJson:string, setupState:string}} paths
 *   root: the CLI's home (backup names are relative to it); config: the folder the rules,
 *   MCP and manifest files live in (created on the first write)
 * @property {(exists:(file:string)=>boolean)=>boolean} available is the CLI installed?
 * @property {(args:{raw:string, servers:Object, manifest:Object}) => {text:string, written:string[],
 *   skipped:Array<{kind:string,name:string,reason:string}>, record?:Object}} mergeMcp
 *   raw: the MCP file's current text ('' = none); may throw MirrorRefusal; `record`
 *   is kept in the manifest and comes back as manifest.record next time
 * @property {(exists:(file:string)=>boolean)=>string[]} [extraWarnings]
 * @property {(raw:unknown)=>Object} [readRecord] validates the manifest's `record`
 */

/**
 * @param {MirrorTarget} target
 * @param {{fs?:typeof nodeFs, settingsFile?:string, now?:()=>Date, log?:(line:string)=>void,
 *   readSetup?:typeof readClaudeSetup, copySkills?:typeof writeSkills}} [deps]
 */
function createSetupMirror(target, deps = {}) {
  const fs = deps.fs || nodeFs;
  const now = deps.now || (() => new Date());
  const log = deps.log || ((line) => console.error(line));
  const readSetup = deps.readSetup || readClaudeSetup;
  const copySkills = deps.copySkills || writeSkills;
  const settingsFile = () => deps.settingsFile || require('./paths').local(target.settingsFile);
  const readRecord = target.readRecord || (() => ({}));
  const p = target.paths;
  const tag = `[${target.tag}]`;
  const rulesName = path.basename(p.rules);
  const settingsName = target.settingsFile;
  let lastError = null;

  function exists(file) {
    try {
      return fs.existsSync(file);
    } catch (err) {
      log(`${tag} cannot check ${file}: ${errCode(err)}`);
      return false;
    }
  }

  /** A target's text: '' when missing, a refusal when present but unreadable. */
  function readTarget(file) {
    try {
      return fs.readFileSync(file, 'utf8');
    } catch (err) {
      if (err && err.code === 'ENOENT') return '';
      throw new MirrorRefusal('unreadable', `${path.basename(file)} (${errCode(err)})`);
    }
  }

  function writeAtomic(file, text) {
    const tmp = `${file}.${process.pid}.lunacore-tmp`;
    try {
      // A leftover from a crashed run would keep its old mode: remove it, then
      // create the temp file fresh ('wx') so the 0600 mode really applies.
      fs.rmSync(tmp, { force: true });
      fs.writeFileSync(tmp, text, { mode: 0o600, flag: 'wx' });
      fs.renameSync(tmp, file);
    } catch (err) {
      try {
        fs.unlinkSync(tmp);
      } catch (cleanupErr) {
        if (!cleanupErr || cleanupErr.code !== 'ENOENT') log(`${tag} could not remove ${tmp}: ${errCode(cleanupErr)}`);
      }
      throw err;
    }
  }

  /** Copies `file` into the backup folder once; a backup already there is the original and is kept. */
  function backupOnce(file, made) {
    if (!exists(file)) return;
    const rel = path.relative(p.root, file).split(path.sep).join('__');
    const dest = path.join(p.backups, `${rel}.bak`);
    if (exists(dest)) return;
    fs.mkdirSync(p.backups, { recursive: true });
    fs.copyFileSync(file, dest, nodeFs.constants.COPYFILE_EXCL);
    // MCP config holds env/header values: the backup is owner-only too.
    fs.chmodSync(dest, 0o600);
    made.push(dest);
  }

  const available = () => target.available(exists);

  /** The saved on/off, or null when never set. A broken settings file reads as off (and is logged). */
  function savedEnabled() {
    let text;
    try {
      text = fs.readFileSync(settingsFile(), 'utf8');
    } catch (err) {
      if (err && err.code === 'ENOENT') return null;
      log(`${tag} cannot read ${settingsName}: ${errCode(err)} - treating the mirror as off`);
      return false;
    }
    try {
      const data = JSON.parse(stripBom(text));
      if (isObj(data) && typeof data.enabled === 'boolean') return data.enabled;
    } catch {
      /* reported below */
    }
    log(`${tag} ${settingsName} is not valid - treating the mirror as off`);
    return false;
  }

  /** On when saved on; with nothing saved, on exactly when the CLI is installed. */
  function isEnabled() {
    const saved = savedEnabled();
    return saved === null ? available() : saved;
  }

  function setEnabled(on) {
    if (typeof on !== 'boolean') throw new TypeError('setEnabled expects a boolean');
    const file = settingsFile();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    writeAtomic(file, `${JSON.stringify({ enabled: on }, null, 2)}\n`);
  }

  /** The manifest, validated. Missing = nothing owned yet. */
  function readManifest() {
    const text = stripBom(readTarget(p.manifest));
    let data = {};
    if (text.trim()) {
      try {
        data = JSON.parse(text);
      } catch {
        throw new MirrorRefusal('broken-json', path.basename(p.manifest));
      }
      if (!isObj(data)) throw new MirrorRefusal('broken-json', path.basename(p.manifest));
    }
    return {
      servers: nameList(data.servers),
      skills: nameList(data.skills),
      profile: typeof data.profile === 'string' && PROFILE_RE.test(data.profile) ? data.profile : null,
      mirroredAt: typeof data.mirroredAt === 'string' ? data.mirroredAt.slice(0, 40) : null,
      record: readRecord(data.record),
    };
  }

  /** The profile luna-setup last applied, or null. Only used for a manual sync. */
  function appliedProfile() {
    try {
      const data = JSON.parse(stripBom(fs.readFileSync(p.setupState, 'utf8')));
      return isObj(data) && typeof data.profile === 'string' && PROFILE_RE.test(data.profile) ? data.profile : null;
    } catch (err) {
      if (!err || err.code !== 'ENOENT') log(`${tag} cannot read luna-setup state: ${errCode(err)}`);
      return null;
    }
  }

  /** User-level Claude servers. Missing file = none; a broken one is a refusal (it would drop every managed server). */
  function readClaudeServers() {
    let text;
    try {
      text = fs.readFileSync(p.claudeJson, 'utf8');
    } catch (err) {
      if (err && err.code === 'ENOENT') return {};
      throw new MirrorRefusal('source-unreadable', `.claude.json (${errCode(err)})`);
    }
    let data;
    try {
      data = JSON.parse(stripBom(text));
    } catch {
      throw new MirrorRefusal('source-unreadable', '.claude.json');
    }
    return normalizeMcpServers(isObj(data) ? data.mcpServers : null);
  }

  /** Always-loaded rules go inline; path-scoped ones become pointers to their ~/.claude file. */
  function splitRules(rules, skipped) {
    const inlineRules = [];
    const referencedRules = [];
    for (const rule of rules) {
      let text;
      try {
        text = fs.readFileSync(rule.abs, 'utf8');
      } catch (err) {
        skipped.push({ kind: 'rule', name: rule.rel, reason: 'unreadable' });
        log(`${tag} skipped rule ${rule.rel}: ${errCode(err)}`);
        continue;
      }
      if (isPathScoped(text)) referencedRules.push({ rel: rule.rel, path: rule.abs.split(path.sep).join('/') });
      else inlineRules.push({ rel: rule.rel, text });
    }
    return { inlineRules, referencedRules };
  }

  /**
   * A folder LunaCore writes or deletes in must be a real folder: through a
   * symlink or junction, a managed skill removal would land in its target.
   */
  function refuseLinked(dir) {
    let stat;
    try {
      stat = fs.lstatSync(dir);
    } catch (err) {
      if (err && err.code === 'ENOENT') return;
      throw new MirrorRefusal('unreadable', `${path.basename(dir)} (${errCode(err)})`);
    }
    if (stat.isSymbolicLink()) throw new MirrorRefusal('linked-folder', path.relative(p.root, dir).split(path.sep).join('/'));
  }

  /** Reads everything and computes every write. Throws MirrorRefusal; writes nothing. */
  function plan(profile) {
    // A linked rules or MCP file would be replaced by a plain file (temp +
    // rename); a linked folder would take deletions into its target.
    for (const file of [p.config, p.skills, p.rules, p.mcp, p.manifest]) refuseLinked(file);
    const manifest = readManifest();
    const setup = readSetup({ claudeHome: p.claudeHome, claudeJson: p.claudeJson });
    const servers = readClaudeServers();
    const skipped = [];
    const warnings = target.extraWarnings ? target.extraWarnings(exists) : [];

    const rulesBefore = readTarget(p.rules);
    const { inlineRules, referencedRules } = splitRules(Array.isArray(setup.rules) ? setup.rules : [], skipped);
    const body = buildInstructions({ globalMd: setup.globalMd, inlineRules, referencedRules });
    const rulesText = upsertManagedBlock(rulesBefore, body);
    if (rulesText === null) throw new MirrorRefusal('block-damaged', rulesName);
    if (Buffer.byteLength(rulesText, 'utf8') > target.rulesByteCap) warnings.push(target.rulesCapWarning);

    const mcpBefore = readTarget(p.mcp);
    const merged = target.mergeMcp({ raw: mcpBefore, servers, manifest });
    skipped.push(...merged.skipped);

    return {
      profile,
      manifest,
      skills: Array.isArray(setup.personalSkills) ? setup.personalSkills : [],
      rules: { before: rulesBefore, text: rulesText },
      mcp: { before: mcpBefore, text: merged.text, written: merged.written, record: merged.record || {} },
      skipped,
      warnings,
    };
  }

  /** The manifest; `record` only when the target keeps one, so an agy manifest keeps its old shape. */
  function writeManifest({ record, ...data }) {
    const extra = record && Object.keys(record).length ? { record } : {};
    writeAtomic(p.manifest, `${JSON.stringify({ v: MANIFEST_VERSION, ...data, ...extra }, null, 2)}\n`);
  }

  /** Applies a plan. Ownership is recorded before each write, so a crash midway leaves nothing orphaned. */
  function apply(work) {
    const backups = [];
    fs.mkdirSync(p.config, { recursive: true });
    // A folder the user already has under that name is theirs: never record it
    // as owned, or a crash before the final manifest would get it removed next run.
    const owned = new Set(work.manifest.skills);
    const intendedSkills = work.skills
      .map((s) => s.name)
      .filter((n) => owned.has(n) || !exists(path.join(p.skills, n)));
    writeManifest({
      profile: work.manifest.profile,
      mirroredAt: work.manifest.mirroredAt,
      servers: [...new Set([...work.manifest.servers, ...work.mcp.written])],
      skills: [...new Set([...work.manifest.skills, ...intendedSkills])],
      // Old and new claims at once until the MCP file is written: either state is covered.
      record: { ...work.manifest.record, ...work.mcp.record },
    });
    if (work.rules.text !== work.rules.before) {
      backupOnce(p.rules, backups);
      writeAtomic(p.rules, work.rules.text);
    }
    if (work.mcp.text !== work.mcp.before) {
      backupOnce(p.mcp, backups);
      writeAtomic(p.mcp, work.mcp.text);
    }
    const copied = copySkills(p.skills, work.manifest.skills, work.skills, {
      onCopyError: (name, err) => log(`${tag} could not copy skill ${name}: ${errCode(err)}`),
    });
    const at = now().toISOString();
    writeManifest({ profile: work.profile, mirroredAt: at, servers: work.mcp.written, skills: copied.copied, record: work.mcp.record });
    return {
      ok: true,
      profile: work.profile,
      mirroredAt: at,
      rulesFile: p.rules,
      servers: work.mcp.written,
      skills: copied.copied,
      skipped: [...work.skipped, ...copied.skipped],
      warnings: work.warnings,
      backups,
    };
  }

  /**
   * Mirrors the applied Claude setup into the target CLI. Never throws.
   * @param {string|null} [profile] the profile just applied; null = read luna-setup's state
   * @returns {{ok:true, profile:string|null, mirroredAt:string, rulesFile:string, servers:string[],
   *   skills:string[], skipped:Array, warnings:string[], backups:string[]}
   *   |{ok:false, error:string, detail?:string}}
   */
  function sync(profile = null) {
    const name = typeof profile === 'string' && PROFILE_RE.test(profile) ? profile : appliedProfile();
    let res;
    let phase = 'read';
    try {
      if (!available()) {
        res = { ok: false, error: target.notFound };
      } else {
        const work = plan(name);
        phase = 'write';
        res = apply(work);
      }
    } catch (err) {
      if (err instanceof MirrorRefusal) res = { ok: false, error: err.code, detail: err.detail };
      else res = { ok: false, error: phase === 'write' ? 'write-failed' : 'failed', detail: errCode(err) };
    }
    if (res.ok) lastError = null;
    else {
      lastError = { error: res.error, detail: res.detail || '' };
      log(`${tag} sync failed: ${res.error}${res.detail ? ` (${res.detail})` : ''}`);
    }
    return res;
  }

  /** What the widget shows: installed, on/off, the last mirror, the last error. Never throws. */
  function status() {
    let manifest = { profile: null, mirroredAt: null };
    let manifestError = null;
    try {
      manifest = readManifest();
    } catch (err) {
      manifestError = err instanceof MirrorRefusal ? { error: err.code, detail: err.detail } : { error: 'failed', detail: errCode(err) };
    }
    return {
      ok: true,
      available: available(),
      enabled: isEnabled(),
      profile: manifest.profile,
      mirroredAt: manifest.mirroredAt,
      lastError: lastError || manifestError,
    };
  }

  return { available, isEnabled, setEnabled, sync, status, paths: p };
}

module.exports = { createSetupMirror, MirrorRefusal, isPathScoped };
