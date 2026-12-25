// Opening a clicked file:line link (src/editorLaunch.js). On Windows the
// default editor is `code.cmd`, which Node refuses to spawn without a shell
// (EINVAL), so the click did nothing. These pin the way it starts now, and
// that a path from the terminal can never become a second command.

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { EventEmitter } = require('node:events');

const { resolveWindowsCommand, launchPlan, createEditorOpener } = require('../src/editorLaunch');

const CODE = 'C:\\Program Files\\Microsoft VS Code\\bin\\code.cmd';
const ENV = { PATH: 'C:\\Windows\\System32;C:\\Program Files\\Microsoft VS Code\\bin;C:\\Tools', SystemRoot: 'C:\\Windows' };
const filesOf = (...files) => (f) => files.includes(f);

// ---- which program ---------------------------------------------------------------

test('a bare "code" is found as code.cmd on PATH', () => {
  assert.equal(resolveWindowsCommand('code', { env: ENV, isFile: filesOf(CODE, 'C:\\Tools\\code.exe') }), CODE);
  assert.equal(resolveWindowsCommand('code.cmd', { env: ENV, isFile: filesOf(CODE) }), CODE);
  assert.equal(resolveWindowsCommand('notepad++', { env: ENV, isFile: filesOf('C:\\Tools\\notepad++.exe') }), 'C:\\Tools\\notepad++.exe');
});

test('an absolute command is taken as it is, with or without its extension', () => {
  assert.equal(resolveWindowsCommand(CODE, { env: {}, isFile: filesOf(CODE) }), CODE);
  assert.equal(resolveWindowsCommand('C:\\Tools\\sub', { env: {}, isFile: filesOf('C:\\Tools\\sub.exe') }), 'C:\\Tools\\sub.exe');
});

test('nothing is looked up in the project: no relative command, no relative PATH entry', () => {
  const everything = () => true;
  assert.equal(resolveWindowsCommand('tools\\edit.cmd', { env: ENV, isFile: everything }), null);
  assert.equal(resolveWindowsCommand('..\\edit', { env: ENV, isFile: everything }), null);
  assert.equal(resolveWindowsCommand('code', { env: { PATH: '.;bin;\\\\server\\share' }, isFile: everything }), null);
  // The extensionless Unix shim next to code.cmd is not a program on Windows.
  assert.equal(resolveWindowsCommand('code', { env: ENV, isFile: filesOf(CODE.replace('.cmd', '')) }), null);
});

// ---- how it is started -------------------------------------------------------------

test('a .cmd launcher runs through the system cmd.exe with every argument quoted', () => {
  const plan = launchPlan({ cmd: 'code', args: ['-g', 'C:\\R&D (x86)\\a.js:3:1'] }, { platform: 'win32', env: ENV, cwd: 'C:\\R&D (x86)', isFile: filesOf(CODE) });
  assert.equal(plan.file, 'C:\\Windows\\System32\\cmd.exe');
  assert.deepEqual(plan.args, ['/d', '/v:off', '/s', '/c', `""${CODE}" "-g" "C:\\R&D (x86)\\a.js:3:1""`]);
  assert.equal(plan.options.windowsVerbatimArguments, true);
  assert.equal(plan.options.shell, false);
  assert.equal(plan.options.cwd, path.win32.dirname(CODE), 'never the project: cmd.exe looks there for a bare name first');
});

test('what cmd.exe would expand or end a quote with is refused', () => {
  for (const bad of ['C:\\a\\%PATH%.js:1', 'C:\\a\\x!y!.js:1', 'C:\\a\\x" & calc.js:1', 'C:\\a\\x\r\ncalc.js:1', 'C:\\a\\x\0.js:1']) {
    assert.equal(launchPlan({ cmd: 'code', args: ['-g', bad] }, { platform: 'win32', env: ENV, cwd: 'C:\\a', isFile: filesOf(CODE) }).unsafe, true, bad);
  }
});

test('an .exe editor starts directly, with a visible window', () => {
  const exe = 'C:\\Tools\\sub.exe';
  const plan = launchPlan({ cmd: 'sub', args: ['C:\\a\\100%.js:1'] }, { platform: 'win32', env: ENV, cwd: 'C:\\a', isFile: filesOf(exe) });
  assert.equal(plan.file, exe);
  assert.deepEqual(plan.args, ['C:\\a\\100%.js:1'], 'no shell, so nothing to refuse');
  assert.equal(plan.options.windowsHide, false);
  assert.equal(plan.options.detached, true);
});

test('macOS and Linux keep the plain spawn', () => {
  const plan = launchPlan({ cmd: 'code', args: ['-g', '/a/b.js:1'] }, { platform: 'darwin', env: {}, cwd: '/a' });
  assert.deepEqual([plan.file, plan.args, plan.options.cwd, plan.options.detached, plan.options.shell], ['code', ['-g', '/a/b.js:1'], '/a', true, false]);
});

test('no such editor: no plan', () => {
  assert.equal(launchPlan({ cmd: 'code', args: [] }, { platform: 'win32', env: ENV, cwd: 'C:\\a', isFile: () => false }), null);
});

test('real cmd.exe: the launcher gets the arguments letter by letter, and nothing else runs', { skip: process.platform !== 'win32' }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-editor-'));
  t.after(() => fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const bin = path.join(root, 'My Editor & Co');
  fs.mkdirSync(bin);
  // Shaped like VS Code's own code.cmd: a program next to it, called with %*.
  fs.writeFileSync(path.join(bin, 'code.cmd'), `@echo off\r\nsetlocal\r\n"${process.execPath}" "%~dp0argv.js" %*\r\n`);
  fs.writeFileSync(path.join(bin, 'argv.js'), "require('fs').writeFileSync(__dirname + '/got.json', JSON.stringify(process.argv.slice(2)));");
  const args = ['-g', `${root}\\a&echo x>pwned&b ^ (1) 'q' zażółć.js:12:3`];
  const plan = launchPlan({ cmd: 'code', args }, { env: { ...process.env, PATH: bin }, cwd: root });
  const code = await new Promise((resolve, reject) => {
    spawn(plan.file, plan.args, plan.options).on('error', reject).on('exit', resolve);
  });
  assert.equal(code, 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(bin, 'got.json'), 'utf8')), args);
  assert.deepEqual(fs.readdirSync(bin).sort(), ['argv.js', 'code.cmd', 'got.json']);
  assert.deepEqual(fs.readdirSync(root), ['My Editor & Co']);
});

// ---- the whole click ------------------------------------------------------------------

const REPO = path.join(__dirname, '..');

/** An opener with fakes; `outcome` is what the fake process does: 'spawn' or an error code. */
function opener(outcome = 'spawn', over = {}) {
  const calls = { spawned: [], revealed: [], logs: [] };
  const open = createEditorOpener({
    cwdOf: (id) => (id === 's1' ? REPO : null),
    reveal: (file) => calls.revealed.push(file),
    loadConfig: () => ({ command: 'code', args: ['-g', '{file}:{line}:{col}'] }),
    platform: 'win32',
    env: ENV,
    isFile: filesOf(CODE),
    log: (line) => calls.logs.push(line),
    spawn: (file, args, options) => {
      calls.spawned.push({ file, args, options });
      const child = Object.assign(new EventEmitter(), { unref() {} });
      setImmediate(() => (outcome === 'spawn' ? child.emit('spawn') : child.emit('error', Object.assign(new Error(outcome), { code: outcome }))));
      return child;
    },
    ...over,
  });
  return { open, calls };
}
const LINK = { sessionId: 's1', file: 'src/editor.js', line: 12, col: 3 };
const FILE = path.join(REPO, 'src', 'editor.js');

test('a click opens the file in the editor at its line', async () => {
  const { open, calls } = opener();
  assert.deepEqual(await open(LINK), { ok: true });
  assert.equal(calls.spawned.length, 1);
  assert.ok(calls.spawned[0].args.at(-1).includes(`"${FILE}:12:3"`));
  assert.deepEqual(calls.revealed, []);
});

test('no editor installed: the folder opens with the file selected, and the HUD says why', async () => {
  const { open, calls } = opener('spawn', { isFile: () => false });
  assert.deepEqual(await open(LINK), { ok: false, reason: 'noEditor' });
  assert.deepEqual([calls.spawned, calls.revealed], [[], [FILE]]);
});

test('no editor configured at all: the same', async () => {
  const saved = [process.env.VISUAL, process.env.EDITOR];
  delete process.env.VISUAL;
  delete process.env.EDITOR;
  try {
    const { open, calls } = opener('spawn', { loadConfig: () => ({ command: '', args: [] }) });
    assert.deepEqual(await open(LINK), { ok: false, reason: 'noEditor' });
    assert.deepEqual(calls.revealed, [FILE]);
  } finally {
    if (saved[0] !== undefined) process.env.VISUAL = saved[0];
    if (saved[1] !== undefined) process.env.EDITOR = saved[1];
  }
});

test('an editor that does not start is reported and logged, not answered with ok', async () => {
  const missing = opener('ENOENT', { platform: 'darwin' });
  assert.deepEqual(await missing.open(LINK), { ok: false, reason: 'noEditor' });
  const denied = opener('EACCES');
  assert.deepEqual(await denied.open(LINK), { ok: false, reason: 'spawnFailed' });
  assert.deepEqual(denied.calls.revealed, [FILE]);
  assert.match(denied.calls.logs[0], /EACCES/);
  const threw = opener('spawn', { spawn: () => { throw Object.assign(new Error('spawn EINVAL'), { code: 'EINVAL' }); } });
  assert.deepEqual(await threw.open(LINK), { ok: false, reason: 'spawnFailed' });
  assert.match(threw.calls.logs[0], /EINVAL/);
});

test('a link outside the tab\'s folder, a missing file or an unknown tab opens nothing at all', async () => {
  const { open, calls } = opener();
  assert.deepEqual(await open({ ...LINK, file: '../../secret.txt' }), { ok: false, reason: 'badPath' });
  assert.deepEqual(await open({ ...LINK, file: 'src/not-there.js' }), { ok: false, reason: 'badPath' });
  assert.deepEqual(await open({ ...LINK, file: 7 }), { ok: false, reason: 'badPath' });
  assert.deepEqual(await open({ ...LINK, sessionId: 'gone' }), { ok: false, reason: 'noSession' });
  assert.deepEqual(await open(null), { ok: false, reason: 'noSession' });
  assert.deepEqual([calls.spawned, calls.revealed], [[], []]);
});

test('main.js hands the click to the opener and only ever reveals the file itself', () => {
  const main = fs.readFileSync(path.join(REPO, 'src', 'main.js'), 'utf8');
  const wired = main.match(/createEditorOpener\(\{[\s\S]*?\n {2}\}\);/);
  assert.ok(wired, 'the opener is wired');
  assert.match(wired[0], /reveal: \(file\) => shell\.showItemInFolder\(file\)/);
  assert.doesNotMatch(wired[0], /openPath|openExternal/, 'opening a file with the OS default could run it');
  assert.match(main, /ipcMain\.handle\('editor:open', \(_event, payload\) => openFileLink\(payload\)\);/);
});
