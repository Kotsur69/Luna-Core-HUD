// Tests for src/codexsetupmirror.js: the applied Claude setup mirrored into
// ~/.codex (AGENTS.md block, config.toml servers owned by name, skills).

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createCodexMirror, mergeCodexConfig } = require('../src/codexsetupmirror');

const START = '<!-- lunacore:start';
const END = '<!-- lunacore:end -->';

const homes = [];
test.after(async () => {
  await Promise.all(homes.map((h) => fs.promises.rm(h, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })));
});

/** A fresh temp home with Codex installed (an empty ~/.codex) unless told otherwise. */
function makeHome({ codex = true } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'codexmirror-'));
  homes.push(home);
  if (codex) fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
  return home;
}

function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

const read = (file) => fs.readFileSync(file, 'utf8');
const readJson = (file) => JSON.parse(read(file));

function claudeSetup(home, { servers, skills = ['alpha'], profile = 'coding' } = {}) {
  const claude = path.join(home, '.claude');
  write(path.join(claude, 'CLAUDE.md'), '# Global\nCall me Mati.\n');
  write(path.join(claude, 'rules', 'luna', 'engineering.md'), '# Engineering rules\nSmall diffs.\n');
  fs.rmSync(path.join(claude, 'skills'), { recursive: true, force: true });
  for (const name of skills) write(path.join(claude, 'skills', name, 'SKILL.md'), `---\nname: ${name}\ndescription: ${name}\n---\nBody\n`);
  const mcpServers = servers || {
    files: { type: 'stdio', command: 'npx', args: ['-y', 'files-mcp'] },
    remote: { type: 'http', url: 'https://mcp.example.test/mcp' },
  };
  write(path.join(home, '.claude.json'), JSON.stringify({ mcpServers }));
  write(path.join(claude, 'luna-setup', 'state.json'), JSON.stringify({ profile }));
}

function mirrorFor(home) {
  const logs = [];
  const mirror = createCodexMirror({
    home,
    settingsFile: path.join(home, 'lunacore-config', 'codex-mirror.local.json'),
    now: () => new Date('2026-12-16T10:00:00Z'),
    log: (line) => logs.push(line),
  });
  return { mirror, logs, p: mirror.paths };
}

const USER_TOML = [
  'model = "gpt-5"',
  '',
  "[projects.'C:\\repo']",
  'trust_level = "trusted"',
  '',
  '[mcp_servers.codebase-memory-mcp]',
  'command = "cbm"',
  '',
].join('\n');

test('first sync: block in AGENTS.md, servers above the first table, skills, manifest', () => {
  const home = makeHome();
  claudeSetup(home);
  const { mirror, p } = mirrorFor(home);
  write(p.rules, '<!-- codebase-memory-mcp:start -->\nUser block\n<!-- codebase-memory-mcp:end -->\n');
  write(p.mcp, USER_TOML);

  const res = mirror.sync('coding');
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.deepEqual(res.servers, ['files', 'remote']);
  assert.deepEqual(res.skills, ['alpha']);

  const agents = read(p.rules);
  assert.ok(agents.includes('User block'));
  assert.ok(agents.includes(START) && agents.includes(END));
  assert.ok(agents.includes('Call me Mati.'));
  assert.ok(agents.includes('Small diffs.'));

  const toml = read(p.mcp);
  const firstTable = toml.indexOf('[projects.');
  assert.ok(toml.indexOf('mcp_servers.files = {') < firstTable);
  assert.ok(toml.indexOf('mcp_servers.remote = {') < firstTable);
  assert.ok(toml.includes('project_doc_fallback_filenames = ["CLAUDE.md"]'));
  assert.ok(toml.includes('model = "gpt-5"'));
  assert.ok(toml.includes('[mcp_servers.codebase-memory-mcp]'));
  assert.ok(fs.existsSync(path.join(p.skills, 'alpha', 'SKILL.md')));

  const manifest = readJson(p.manifest);
  assert.deepEqual(manifest.servers, ['files', 'remote']);
  assert.deepEqual(manifest.record, { docFallback: true });
  assert.equal(manifest.profile, 'coding');
});

test('a re-run changes nothing, and a server dropped from Claude is removed', () => {
  const home = makeHome();
  claudeSetup(home);
  const { mirror, p } = mirrorFor(home);
  write(p.mcp, USER_TOML);
  assert.equal(mirror.sync('coding').ok, true);
  const first = read(p.mcp);
  assert.equal(mirror.sync('coding').ok, true);
  assert.equal(read(p.mcp), first);

  claudeSetup(home, { servers: { files: { type: 'stdio', command: 'npx', args: ['-y', 'files-mcp'] } } });
  const res = mirror.sync('coding');
  assert.deepEqual(res.servers, ['files']);
  const toml = read(p.mcp);
  assert.ok(!toml.includes('mcp_servers.remote'));
  assert.ok(toml.includes('[mcp_servers.codebase-memory-mcp]'));
  assert.equal((toml.match(/project_doc_fallback_filenames/g) || []).length, 1);
});

test('a user server of the same name - line or table - is never replaced', () => {
  const home = makeHome();
  claudeSetup(home, {
    servers: {
      mine: { type: 'stdio', command: 'npx', args: ['claude-version'] },
      'codebase-memory-mcp': { type: 'stdio', command: 'other' },
    },
  });
  const { mirror, p } = mirrorFor(home);
  write(p.mcp, `mcp_servers.mine = { command = "user-version" }\n\n${USER_TOML}`);
  const res = mirror.sync('coding');
  assert.equal(res.ok, true);
  assert.deepEqual(res.servers, []);
  assert.equal(res.skipped.filter((s) => s.reason === 'name-taken').length, 2);
  const toml = read(p.mcp);
  assert.ok(toml.includes('mcp_servers.mine = { command = "user-version" }'));
  assert.ok(!toml.includes('claude-version'));
});

test('the user\'s own fallback line is kept and none is added', () => {
  const merged = mergeCodexConfig({
    raw: `project_doc_fallback_filenames = ["README.md"]\n${USER_TOML}`,
    servers: {},
    manifest: { servers: [], record: { docFallback: false } },
  });
  assert.ok(merged.text.includes('project_doc_fallback_filenames = ["README.md"]'));
  assert.ok(!merged.text.includes('"CLAUDE.md"'));
  assert.deepEqual(merged.record, { docFallback: false });
});

test('a bare [mcp_servers] table is refused and config.toml is left alone', () => {
  const home = makeHome();
  claudeSetup(home);
  const { mirror, p } = mirrorFor(home);
  const raw = '[mcp_servers]\nfoo = { command = "x" }\n';
  write(p.mcp, raw);
  const res = mirror.sync('coding');
  assert.deepEqual(res, { ok: false, error: 'toml-mcp-table', detail: 'config.toml' });
  assert.equal(read(p.mcp), raw);
  assert.equal(fs.existsSync(p.manifest), false);
});

test('no ~/.codex on this machine: nothing is created', () => {
  const home = makeHome({ codex: false });
  claudeSetup(home);
  const { mirror } = mirrorFor(home);
  assert.deepEqual(mirror.sync('coding'), { ok: false, error: 'codex-not-found' });
  assert.equal(fs.existsSync(path.join(home, '.codex')), false);
  assert.equal(mirror.isEnabled(), false);
});

test('AGENTS.override.md is reported, and the first write backs up config.toml once', () => {
  const home = makeHome();
  claudeSetup(home);
  const { mirror, p } = mirrorFor(home);
  write(p.override, 'override');
  write(p.mcp, USER_TOML);
  const res = mirror.sync('coding');
  assert.ok(res.warnings.some((w) => /AGENTS\.override\.md/.test(w)));
  const backup = path.join(p.backups, 'config.toml.bak');
  assert.equal(read(backup), USER_TOML);
  claudeSetup(home, { servers: {} });
  mirror.sync('coding');
  assert.equal(read(backup), USER_TOML);
});

test('enabled defaults to on with Codex installed, then follows the saved setting; status reports the mirror', () => {
  const home = makeHome();
  claudeSetup(home);
  const { mirror } = mirrorFor(home);
  assert.equal(mirror.isEnabled(), true);
  mirror.setEnabled(false);
  assert.equal(mirror.isEnabled(), false);
  mirror.sync(null);
  const st = mirror.status();
  assert.equal(st.available, true);
  assert.equal(st.profile, 'coding');
  assert.equal(st.mirroredAt, '2026-12-16T10:00:00.000Z');
});

// ---- review fixes: the user's config.toml must never get a duplicate key ---------

const ONE = { x: { kind: 'stdio', command: 'claude-x', args: [], env: {}, headers: {} } };
const NOTHING_OWNED = { servers: [], record: { docFallback: false } };

test('every form of a user server of the same name counts as taken (no duplicate TOML key)', () => {
  for (const raw of [
    '[mcp_servers.x] # mine\ncommand = "b"\n',
    'mcp_servers.x.command = "b"\n',
    '[ mcp_servers.x ]\ncommand = "b"\n',
    '[mcp_servers."x".tools.t]\nk = 1\n',
    '  mcp_servers.x = { command = "b" }\n',
  ]) {
    const merged = mergeCodexConfig({ raw, servers: ONE, manifest: NOTHING_OWNED });
    assert.deepEqual(merged.written, [], raw);
    assert.ok(!merged.text.includes('claude-x'), raw);
  }
  const other = mergeCodexConfig({ raw: '[mcp_servers.xy]\ncommand = "b"\n', servers: ONE, manifest: NOTHING_OWNED });
  assert.deepEqual(other.written, ['x'], 'a longer name is a different server');
});

test('a fallback key inside a user table is the user\'s: never removed, never read as the root key', () => {
  const raw = '[profiles.p]\nproject_doc_fallback_filenames = ["A.md"]\n';
  const first = mergeCodexConfig({ raw, servers: {}, manifest: NOTHING_OWNED });
  assert.deepEqual(first.record, { docFallback: true });
  assert.ok(first.text.includes('[profiles.p]\nproject_doc_fallback_filenames = ["A.md"]'));
  const again = mergeCodexConfig({ raw: first.text, servers: {}, manifest: { servers: [], record: first.record } });
  assert.ok(again.text.includes('project_doc_fallback_filenames = ["A.md"]'));
  assert.equal((again.text.match(/^project_doc_fallback_filenames = \["CLAUDE\.md"\]/gm) || []).length, 1);
});

test('a CRLF config.toml stays CRLF, and a user "# lunacore ..." note survives', () => {
  const raw = 'model = "m"\r\n# lunacore notes by me\r\n[projects.a]\r\ntrust_level = "trusted"\r\n';
  const merged = mergeCodexConfig({ raw, servers: ONE, manifest: NOTHING_OWNED });
  assert.ok(!/[^\r]\n/.test(merged.text), 'no bare LF');
  assert.ok(merged.text.includes('# lunacore notes by me'));
  assert.ok(merged.text.includes('[projects.a]\r\ntrust_level = "trusted"'));
});
