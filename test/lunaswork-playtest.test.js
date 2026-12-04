// ============================================================================
// Luna's Work headless Playtester: argv allows only the adapter's MCP tools,
// the prompt carries no code and no earlier verdicts, validation drops
// evidence-less scores and foreign screenshots, shipConfirm is always opus,
// screen diffs above the threshold become findings, and a broken answer yields
// an empty report instead of a crash; the desktop (electron) and game (unity)
// prompt variants, and a url-less electron run. `claude` is a fake exec; disk writes go
// to temp dirs, never the real config/ directory.
// ============================================================================

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { PassThrough } = require('stream');
const { PNG } = require('pngjs');

const P = require('../src/lunasworkPlaytest.js');
const A = require('../src/lunasworkAdapters.js');

const tmpDir = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));
const URL_ = 'http://localhost:5173';
const CODE_MARKER = 'SECRET_SOURCE_CODE_MARKER';
const SCORE_MARKER = 'PREVIOUS_SCORE_MARKER';

const TEST_PLAN = '# Test plan\n\n## Journeys\n\n### Make a quote\n1. Open the app\n2. Enter 10 m of steel\n';
const SHIP = '# Ship criteria\n\n## Core flows\n- [x] A quote can be made end to end\n- [ ] Totals are correct\n';

/** A project with a design pack, source code and an earlier playtest log. */
function fakeProject() {
  const dir = tmpDir('lw-pt-project-');
  fs.mkdirSync(path.join(dir, 'design'));
  fs.mkdirSync(path.join(dir, 'src'));
  fs.writeFileSync(path.join(dir, 'design', 'TEST_PLAN.md'), TEST_PLAN);
  fs.writeFileSync(path.join(dir, 'design', 'SHIP_CRITERIA.md'), SHIP);
  fs.writeFileSync(path.join(dir, 'design', 'PLAYTEST_LOG.md'), `## Iteration 1\nscore 7/10 ${SCORE_MARKER}\n`);
  fs.writeFileSync(path.join(dir, 'src', 'app.js'), `const x = '${CODE_MARKER}';\n`);
  return dir;
}

/**
 * A real web adapter, started against a fake server, so tools() carries the
 * --allowed-origins lock. Its evidence dir lives in a temp runs root.
 */
async function fakeAdapter({ start = true } = {}) {
  const adapter = A.createAdapter('web', {
    projectDir: tmpDir('lw-pt-adapter-'),
    runsRoot: path.join(tmpDir('lw-pt-runs-'), 'runs'),
    runId: 'run1',
    iteration: 1,
    spawn: () => Object.assign(new EventEmitter(), { pid: 4242, stdout: new PassThrough(), stderr: new PassThrough() }),
    fetch: async () => ({ status: 200 }),
    sleep: async () => {},
    execFile: (file, args, options, cb) => cb(null),
  });
  if (start) await adapter.start({ adapter: 'web', startCommand: 'npm run dev', url: URL_, readyTimeoutSec: 5 });
  return adapter;
}

function writePng(file, width, height, paint) {
  const png = new PNG({ width, height });
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const i = (y * width + x) * 4;
      const [r, g, b] = paint(x, y);
      png.data[i] = r;
      png.data[i + 1] = g;
      png.data[i + 2] = b;
      png.data[i + 3] = 255;
    }
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, PNG.sync.write(png));
}
const red = () => [255, 0, 0];

/**
 * A fake `claude`: records the call and the stdin prompt, lets `onCall`
 * write screenshots into the cwd (as Playwright MCP would), then answers.
 */
function fakeClaude({ raw, stdout, error, onCall } = {}) {
  const calls = [];
  const execImpl = (file, args, options, cb) => {
    const stdin = new PassThrough();
    const call = { file, args, options, prompt: '' };
    calls.push(call);
    stdin.on('data', (d) => {
      call.prompt += d;
    });
    stdin.on('finish', () => {
      if (onCall) onCall(options.cwd);
      const out = stdout !== undefined ? stdout : JSON.stringify({ structured_output: raw, total_cost_usd: 0.5 });
      setImmediate(() => cb(error || null, out));
    });
    return { stdin };
  };
  return { calls, execImpl };
}

const argAfter = (args, flag) => args[args.indexOf(flag) + 1];
/** A well-formed report: all four lists present. */
const full = (over = {}) => ({ findings: [], scores: [], journeys: [], screens: [], ...over });

// ---- argv -----------------------------------------------------------------------

test('argv allows the adapter MCP tools plus Read inside the evidence dir, and disallows every code tool', async () => {
  const tools = (await fakeAdapter()).tools();
  const args = P.buildPlaytestArgs({ model: 'sonnet', tools });

  assert.equal(argAfter(args, '--tools'), 'Read', 'Read is the only built-in');
  assert.ok(args.includes('--strict-mcp-config'));
  assert.equal(argAfter(args, '--permission-mode'), 'dontAsk');
  assert.equal(argAfter(args, '--setting-sources'), '');
  assert.deepEqual(JSON.parse(argAfter(args, '--mcp-config')), tools.mcpConfig);

  const allowed = argAfter(args, '--allowedTools').split(',');
  assert.ok(allowed.includes('Read(./**)'), 'Read scoped to the cwd (the evidence dir)');
  assert.ok(!allowed.includes('Read'), 'never an unscoped Read');
  const mcp = allowed.filter((t) => t !== 'Read(./**)');
  assert.ok(mcp.length > 0);
  for (const t of mcp) assert.match(t, /^mcp__playwright__browser_[a-z_]+$/);

  const denied = argAfter(args, '--disallowedTools').split(',');
  for (const t of ['Grep', 'Glob', 'Edit', 'MultiEdit', 'Write', 'NotebookEdit', 'Bash', 'PowerShell', 'Task', 'Agent']) {
    assert.ok(denied.includes(t), `${t} denied`);
  }
  assert.ok(!denied.includes('Read'), 'Read itself is not denied');
  assert.ok(denied.includes('Read(./**/*.log)'), 'the dev server log stays unreadable');
  assert.ok(denied.includes('Read(./unity-*.json)'), 'the Unity console dump stays unreadable');
  assert.ok(denied.includes('Read(./.playtest-control.json)'), 'the Electron bridge token stays unreadable');
  for (const t of denied) assert.ok(!allowed.includes(t));
  for (const t of ['Bash', 'Grep', 'Glob', 'Edit', 'Write', 'WebFetch']) {
    assert.ok(!allowed.some((a) => a === t || a.startsWith(`${t}(`)), `${t} not allowed`);
  }
});

test('built-in or foreign-server tools from the adapter never reach --allowedTools', () => {
  const tools = {
    mcpConfig: { mcpServers: { playwright: { command: 'npx', args: [] } } },
    allowedTools: ['Bash', 'Read', 'mcp__evil__run', 'mcp__playwright__browser_click', 42],
  };
  assert.deepEqual(P.allowedAdapterTools(tools), ['mcp__playwright__browser_click']);
  assert.throws(() => P.buildPlaytestArgs({ model: 'sonnet', tools: { mcpConfig: {}, allowedTools: ['Bash'] } }));
});

// ---- prompt ---------------------------------------------------------------------

test('runPlaytest runs outside the repo and its prompt carries no code and no earlier scores', async () => {
  const projectDir = fakeProject();
  const adapter = await fakeAdapter();
  const fake = fakeClaude({ raw: { findings: [], scores: [], journeys: [], screens: [] } });

  const res = await P.runPlaytest({ projectDir, adapter, url: URL_, execImpl: fake.execImpl });

  assert.equal(res.ok, true);
  const [call] = fake.calls;
  assert.equal(call.file, 'claude');
  assert.deepEqual(call.args, P.buildPlaytestArgs({ model: 'sonnet', tools: adapter.tools() }), 'the guarded argv is what runs');
  assert.equal(call.options.cwd, adapter.evidenceDir);
  assert.notEqual(path.resolve(call.options.cwd), path.resolve(projectDir));
  assert.ok(!call.args.join(' ').includes(projectDir), 'project path not in argv');

  assert.ok(call.prompt.includes(URL_));
  assert.ok(call.prompt.includes('Enter 10 m of steel'), 'test plan included');
  assert.ok(call.prompt.includes('Totals are correct'), 'ship criteria included');
  assert.ok(call.prompt.includes('1440') && call.prompt.includes('390'), 'both widths');
  assert.ok(!call.prompt.includes(CODE_MARKER), 'no source code');
  assert.ok(!call.prompt.includes(SCORE_MARKER), 'no playtest log / earlier scores');
  assert.ok(!call.prompt.includes(projectDir), 'no repo path');
  assert.ok(!/\[[xX]\]/.test(call.prompt), 'earlier gate verdicts cleared');
});

test('a design/ junction pointing elsewhere is not read into the prompt', async () => {
  const projectDir = tmpDir('lw-pt-linked-');
  const elsewhere = tmpDir('lw-pt-elsewhere-');
  fs.writeFileSync(path.join(elsewhere, 'TEST_PLAN.md'), `# Test plan\n${SCORE_MARKER}\n`);
  fs.symlinkSync(elsewhere, path.join(projectDir, 'design'), 'junction');
  const fake = fakeClaude({ raw: full() });

  const res = await P.runPlaytest({ projectDir, adapter: await fakeAdapter(), url: URL_, execImpl: fake.execImpl });
  assert.equal(res.error, 'noDesignPack');
  assert.equal(fake.calls.length, 0);
});

test('the url must be the started app origin', async () => {
  const fake = fakeClaude({ raw: full() });
  const run = async (adapter, url) => P.runPlaytest({ projectDir: fakeProject(), adapter, url, execImpl: fake.execImpl });
  assert.equal((await run(await fakeAdapter({ start: false }), URL_)).error, 'badUrl', 'unstarted adapter has no origin lock');
  assert.equal((await run(await fakeAdapter(), 'http://localhost:9999')).error, 'badUrl');
  assert.equal(fake.calls.length, 0);
});

test('shipConfirm prompt is built from the ship criteria only', () => {
  const prompt = P.buildPlaytestPrompt({ mode: 'shipConfirm', url: URL_, testPlan: TEST_PLAN, shipCriteria: SHIP });
  assert.ok(prompt.includes('Totals are correct'));
  assert.ok(!prompt.includes('Enter 10 m of steel'));
});

// ---- desktop app / game prompt variants (LW 3.35 / 3.36b) --------------------------

test('desktop prompt: two window sizes, keyboard shortcuts, menus, every window - no browser, no url', () => {
  const prompt = P.buildPlaytestPrompt({ mode: 'explore', target: 'electron', url: '', testPlan: TEST_PLAN, shipCriteria: SHIP });
  assert.match(prompt, /desktop app \(Electron\)/);
  assert.ok(prompt.includes(`resize_window ${P.WINDOW_WIDE.width}x${P.WINDOW_WIDE.height}`));
  assert.ok(prompt.includes(`resize_window ${P.WINDOW_COMPACT.width}x${P.WINDOW_COMPACT.height}`));
  assert.match(prompt, /keyboard/i);
  assert.match(prompt, /shortcut/i);
  assert.match(prompt, /list_menu/);
  assert.match(prompt, /tray/);
  assert.match(prompt, /list_windows/);
  assert.match(prompt, /<screen>-wide" \/ "<screen>-compact"/);
  assert.ok(prompt.includes('Enter 10 m of steel') && prompt.includes('Totals are correct'));
  assert.ok(!/Playwright|browser|localhost|http:/i.test(prompt), 'nothing web-only');

  const ship = P.buildPlaytestPrompt({ mode: 'shipConfirm', target: 'electron', testPlan: TEST_PLAN, shipCriteria: SHIP });
  assert.match(ship, /SHIP confirmation tester for a desktop app/);
  assert.ok(ship.includes('Totals are correct') && !ship.includes('Enter 10 m of steel'));
  assert.match(ship, /both window sizes/);
});

test('game prompt: drives the PlaytestDriver tools and judges by screenshot and game state', () => {
  const prompt = P.buildPlaytestPrompt({ mode: 'explore', target: 'unity', testPlan: TEST_PLAN, shipCriteria: SHIP });
  assert.match(prompt, /Unity game running in play mode/);
  for (const tool of ['send_input', 'game_state', 'screenshot', 'console_errors']) assert.ok(prompt.includes(tool), tool);
  assert.ok(!/Playwright|resize_window|browser/i.test(prompt));
  assert.deepEqual(P.TARGETS, ['web', 'electron', 'unity']);
});

/** A real electron adapter on fakes: the app prints the wrapper's ready line. */
function electronAdapter() {
  const runsRoot = path.join(tmpDir('lw-pt-runs-'), 'runs');
  return A.createAdapter('electron', {
    projectDir: tmpDir('lw-pt-desktop-'),
    runsRoot,
    runId: 'run1',
    iteration: 1,
    spawn: () => {
      const child = Object.assign(new EventEmitter(), { pid: 4242, stdout: new PassThrough(), stderr: new PassThrough() });
      child.stdout.write('[luna-playtest] ready {"port":51234,"windows":1}\n');
      return child;
    },
    sleep: () => new Promise((resolve) => setImmediate(resolve)),
    execFile: (file, args, options, cb) => cb(null),
    env: {},
    callControl: async (control, tool) => (tool === 'list_windows' ? { windows: [] } : {}),
  });
}

test('an electron run needs no url: the desktop prompt and the bridge tools only', async () => {
  const adapter = electronAdapter();
  const fake = fakeClaude({ raw: full() });
  const unstarted = await P.runPlaytest({ projectDir: fakeProject(), adapter, execImpl: fake.execImpl });
  assert.equal(unstarted.error, 'badAdapter', 'no tools before the app runs');
  assert.equal(fake.calls.length, 0);

  await adapter.start({ adapter: 'electron', startCommand: 'npm start', readyTimeoutSec: 5 });
  try {
    const res = await P.runPlaytest({ projectDir: fakeProject(), adapter, execImpl: fake.execImpl });
    assert.equal(res.ok, true, JSON.stringify(res.error));
    const [call] = fake.calls;
    assert.match(call.prompt, /desktop app \(Electron\)/);
    assert.ok(!call.prompt.includes('Playwright'));
    const allowed = argAfter(call.args, '--allowedTools').split(',').filter((t) => t !== 'Read(./**)');
    assert.ok(allowed.length > 0 && allowed.every((t) => t.startsWith('mcp__electron-app__')), allowed.join(','));
    assert.equal(call.options.cwd, adapter.evidenceDir);
    // No browser matrix for a desktop app: core journeys only, fixed finding fields.
    assert.deepEqual(res.report.personas.map((p) => p.id), ['core']);
    assert.deepEqual(res.report.matrix, []);
    assert.match(call.prompt, /persona "core", engine "chromium"/);
  } finally {
    await adapter.stop();
  }
});

// ---- models ---------------------------------------------------------------------

test('shipConfirm always uses opus, whatever the playtester setting', async () => {
  for (const playtester of ['haiku', 'sonnet', 'auto', 'opus']) {
    assert.equal(P.playtestModel('shipConfirm', { playtester }).model, 'opus');
  }
  const fake = fakeClaude({ raw: { findings: [], scores: [], journeys: [], screens: [] } });
  const res = await P.runPlaytest({
    projectDir: fakeProject(),
    adapter: await fakeAdapter(),
    url: URL_,
    mode: 'shipConfirm',
    models: { playtester: 'haiku' },
    execImpl: fake.execImpl,
  });
  assert.equal(res.model, 'opus');
  assert.equal(argAfter(fake.calls[0].args, '--model'), 'opus');
  assert.equal(res.screenDiff, null, 'the ship pass does not diff screens');
});

test('a Playtester set to agy plays on agy in the agy env; the SHIP pass stays on opus', async () => {
  const { AGY_BIN } = require('../src/orchestraAgy');
  const report = { findings: [], scores: [], journeys: [], screens: [] };
  // agy answers with the bare JSON object, not Claude's envelope.
  const fake = fakeClaude({ stdout: JSON.stringify(report) });
  const agyEnv = { AGY_PROFILE: 'agy-test' };
  const res = await P.runPlaytest({
    projectDir: fakeProject(),
    adapter: await fakeAdapter(),
    url: URL_,
    models: { playtester: 'agy' },
    env: { CLAUDE: '1' },
    agyEnv,
    execImpl: fake.execImpl,
  });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.model, 'agy');
  assert.match(res.modelReason, /^setting; on agy: adapter tools through agy's MCP config, no read sandbox/, 'the run log says what agy loses');
  assert.match(P.playtestModel('explore', { playtester: 'agy:gemini-4-argon-medium' }).reason, /^setting; on agy: adapter tools through agy's MCP config, no read sandbox/);
  assert.equal(P.playtestModel('explore', { playtester: 'agy:gemini-4-argon-medium' }).model, 'agy:gemini-4-argon-medium');
  assert.equal(fake.calls[0].file, AGY_BIN);
  assert.deepEqual(fake.calls[0].options.env, agyEnv, 'the Claude env never reaches agy');
  assert.equal(fake.calls[0].args.includes('--print'), false);
  assert.equal(fake.calls[0].args.includes('accept-edits'), false, 'the Playtester never edits code');
  assert.match(fake.calls[0].prompt, /exactly ONE JSON object/, 'the report schema travels in the prompt');

  const ship = fakeClaude({ raw: report });
  const shipRes = await P.runPlaytest({
    projectDir: fakeProject(),
    adapter: await fakeAdapter(),
    url: URL_,
    mode: 'shipConfirm',
    models: { playtester: 'agy' },
    agyEnv,
    execImpl: ship.execImpl,
  });
  assert.equal(shipRes.model, 'opus');
  assert.notEqual(ship.calls[0].file, AGY_BIN);
});

test('a Playtester set to agy without an agy profile fails the pass, never plays on claude', async () => {
  const fake = fakeClaude({ stdout: '{}' });
  const res = await P.runPlaytest({ projectDir: fakeProject(), adapter: await fakeAdapter(), url: URL_, models: { playtester: 'agy' }, execImpl: fake.execImpl });
  assert.equal(res.ok, false);
  assert.equal(res.error, 'noAgyProfile');
  assert.equal(fake.calls.length, 0);
});

test('explore follows the playtester setting, default sonnet', () => {
  assert.equal(P.playtestModel('explore', undefined).model, 'sonnet');
  assert.equal(P.playtestModel('explore', { playtester: 'haiku' }).model, 'haiku');
  assert.equal(P.playtestModel('explore', { playtester: 'auto' }).model, 'sonnet');
});

// ---- validation -----------------------------------------------------------------

function evidenceWorld() {
  const evidenceDir = tmpDir('lw-pt-evidence-');
  writePng(path.join(evidenceDir, 'f1.png'), 4, 4, red);
  const outside = path.join(tmpDir('lw-pt-outside-'), 'x.png');
  writePng(outside, 4, 4, red);
  return { evidenceDir, outside };
}

const ev = (screenshot, steps = ['Open the app']) => ({ screenshot, steps });

test('scores without evidence are dropped', () => {
  const { evidenceDir } = evidenceWorld();
  const raw = full({
    scores: [
      { milestone: 'Core flows', criterion: 'ok', score: 8, evidence: ev('f1.png') },
      { milestone: 'Core flows', criterion: 'no shot', score: 9, evidence: ev('') },
      { milestone: 'Core flows', criterion: 'no steps', score: 9, evidence: ev('f1.png', []) },
      { milestone: 'Core flows', criterion: 'no evidence', score: 9 },
      { milestone: 'Core flows', criterion: 'out of range', score: 11, evidence: ev('f1.png') },
    ],
  });
  const report = P.validateReport(raw, { evidenceDir });
  assert.deepEqual(report.scores.map((s) => s.criterion), ['ok']);
  assert.equal(report.scores[0].evidence.screenshot, fs.realpathSync(path.join(evidenceDir, 'f1.png')));
  assert.equal(report.warnings.filter((w) => w.code === 'noEvidence').length, 3);
});

test('screenshot paths outside the evidence dir, missing or stale are dropped', () => {
  const { evidenceDir, outside } = evidenceWorld();
  const stale = path.join(evidenceDir, 'old.png');
  writePng(stale, 4, 4, red);
  const past = new Date(Date.now() - 60 * 60 * 1000);
  fs.utimesSync(stale, past, past);
  const since = Date.now() - 10 * 60 * 1000;

  // Escapes through links: a junction (no privilege needed) and, where the OS
  // allows it, a file symlink.
  fs.symlinkSync(path.dirname(outside), path.join(evidenceDir, 'lnk'), 'junction');
  let fileLink = null;
  try {
    fs.symlinkSync(outside, path.join(evidenceDir, 'link.png'), 'file');
    fileLink = 'link.png';
  } catch {
    // EPERM without Developer Mode on Windows - the junction case still runs.
  }
  fs.writeFileSync(path.join(evidenceDir, 'text.png'), 'console dump, not an image');

  const score = (screenshot) => ({ milestone: 'M', criterion: screenshot, score: 5, evidence: ev(screenshot) });
  const cited = ['f1.png', outside, '../x.png', 'missing.png', 'old.png', 'server.log', 'lnk/x.png', 'text.png'];
  if (fileLink) cited.push(fileLink);
  const raw = full({
    scores: cited.map(score),
    findings: [{ kind: 'bug', severity: 'high', title: 'Broken', steps: ['a'], screenshot: outside, consoleErrors: [] }],
  });
  const report = P.validateReport(raw, { evidenceDir, since });
  assert.deepEqual(report.scores.map((s) => s.criterion), ['f1.png']);
  assert.equal(report.findings.length, 1, 'the finding itself is kept');
  assert.equal(report.findings[0].screenshot, null, 'its foreign screenshot is not');
});

/** A minimal file with a real PDF header (validation checks the first bytes only). */
function writePdf(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\ntrailer << /Root 1 0 R >>\n%%EOF\n');
}

test('a finding may cite a real PDF of this run; a fake, foreign or old PDF is dropped', () => {
  const { evidenceDir } = evidenceWorld();
  writePdf(path.join(evidenceDir, 'invoice-42.pdf'));
  fs.writeFileSync(path.join(evidenceDir, 'fake.pdf'), 'just text named like a PDF');
  const outside = path.join(tmpDir('lw-pt-outside-pdf-'), 'other.pdf');
  writePdf(outside);
  const old = path.join(evidenceDir, 'old.pdf');
  writePdf(old);
  const past = new Date(Date.now() - 60 * 60 * 1000);
  fs.utimesSync(old, past, past);
  fs.symlinkSync(path.dirname(outside), path.join(evidenceDir, 'lnk'), 'junction');
  const since = Date.now() - 10 * 60 * 1000;

  const finding = (files) => ({
    kind: 'bug', severity: 'high', title: 'Invoice total wrong', steps: ['Download the invoice'],
    screenshot: 'f1.png', consoleErrors: [], files,
  });
  const first = ['invoice-42.pdf', 'fake.pdf', outside, '../other.pdf', 'lnk/other.pdf'];
  const second = ['old.pdf', 'missing.pdf', 'f1.png', 'invoice-42.pdf', 'invoice-42.pdf'];
  const raw = full({ findings: [finding(first), finding(second), finding(undefined), finding([...second, 'invoice-42.pdf'])] });
  const report = P.validateReport(raw, { evidenceDir, since });
  const real = fs.realpathSync.native(path.join(evidenceDir, 'invoice-42.pdf'));

  assert.equal(report.findings.length, 4, 'the findings themselves are kept');
  assert.deepEqual(report.findings[0].files, [real]);
  assert.equal(report.findings[0].screenshot, fs.realpathSync.native(path.join(evidenceDir, 'f1.png')));
  assert.deepEqual(report.findings[1].files, [real], 'a file cited twice is listed once');
  assert.deepEqual(report.findings[2].files, [], 'no files cited -> an empty list');
  assert.equal(report.findings[3].files.length, 1, 'at most five names are looked at');
  // first: 4 bad; second and fourth: old, missing, f1.png each.
  assert.equal(report.warnings.filter((w) => w.code === 'badFile').length, 4 + 3 + 3);
});

test('a PDF is never a screenshot: scores still need an image', () => {
  const { evidenceDir } = evidenceWorld();
  writePdf(path.join(evidenceDir, 'invoice.pdf'));
  const raw = full({
    scores: [{ milestone: 'M', criterion: 'pdf only', score: 9, evidence: ev('invoice.pdf') }],
    journeys: [{ name: 'Invoice', passed: true, evidence: ev('invoice.pdf') }],
  });
  const report = P.validateReport(raw, { evidenceDir });
  assert.deepEqual(report.scores, []);
  assert.equal(report.journeys[0].passed, false);
});

test('the web prompt tells the Playtester to open downloads with Read and check their contents', () => {
  const prompt = P.buildPlaytestPrompt({ mode: 'explore', url: URL_, testPlan: TEST_PLAN, shipCriteria: SHIP });
  assert.match(prompt, /Downloaded files are saved in the current folder/);
  assert.match(prompt, /Read tool/);
  assert.match(prompt, /line items/);
  assert.match(prompt, /totals/);
  assert.match(prompt, /language/);
  assert.match(prompt, /"files"/);
  assert.ok(P.PLAYTEST_SCHEMA.properties.findings.items.properties.files, 'findings may list files');
  assert.ok(!P.PLAYTEST_SCHEMA.properties.findings.items.required.includes('files'), 'files is optional');
});

test('a PDF downloaded during the pass is kept on its finding end to end', async () => {
  const adapter = await fakeAdapter();
  const fake = fakeClaude({
    onCall: (cwd) => {
      writePng(path.join(cwd, 'f1.png'), 4, 4, red);
      writePdf(path.join(cwd, 'offer.pdf'));
    },
    raw: full({
      findings: [{
        kind: 'bug', severity: 'high', title: 'Offer PDF lost the Polish letters', steps: ['Download the offer'],
        screenshot: 'f1.png', consoleErrors: [], persona: 'core', engine: 'chromium', width: 1440, engineOnly: false,
        files: ['offer.pdf'],
      }],
    }),
  });
  const res = await P.runPlaytest({ projectDir: fakeProject(), adapter, url: URL_, execImpl: fake.execImpl });
  assert.equal(res.ok, true, JSON.stringify(res.error));
  assert.equal(path.basename(res.report.findings[0].files[0]), 'offer.pdf');
});

test('a journey claimed as passed without evidence does not count as passed', () => {
  const { evidenceDir } = evidenceWorld();
  const raw = full({
    journeys: [
      { name: 'Proven', passed: true, evidence: ev('f1.png') },
      { name: 'Claimed', passed: true, evidence: ev('', []) },
      { name: 'Failed', passed: false, evidence: ev('', []) },
    ],
  });
  const report = P.validateReport(raw, { evidenceDir });
  assert.deepEqual(report.journeys.map((j) => [j.name, j.passed]), [['Proven', true], ['Claimed', false], ['Failed', false]]);
  assert.ok(report.warnings.some((w) => w.code === 'noEvidence' && w.journey === 'Claimed'));
});

test('text fields are capped and malformed records dropped', () => {
  const { evidenceDir } = evidenceWorld();
  const long = 'x'.repeat(5000);
  const raw = full({
    findings: [
      {
        kind: 'bug',
        severity: 'low',
        title: long,
        steps: Array(50).fill(long),
        screenshot: 'f1.png',
        consoleErrors: Array(50).fill(long),
      },
      { kind: 'nonsense', severity: 'low', title: 'x' },
      { kind: 'bug', severity: 'urgent', title: 'x' },
      null,
    ],
    journeys: [{ name: 'Make a quote', passed: true, evidence: ev('f1.png') }, { name: 'x', passed: 'yes' }],
  });
  const report = P.validateReport(raw, { evidenceDir });
  const [f] = report.findings;
  assert.equal(report.findings.length, 1);
  assert.ok(f.title.length <= 200);
  assert.ok(f.steps.length <= 20 && f.steps.every((s) => s.length <= 300));
  assert.ok(f.consoleErrors.length <= 20 && f.consoleErrors.every((s) => s.length <= 500));
  assert.deepEqual(report.journeys.map((j) => j.name), ['Make a quote']);
});

// ---- failures never crash -------------------------------------------------------

test('malformed output yields an empty report with an error note', async () => {
  const cases = [
    { stdout: 'not json at all' },
    { stdout: JSON.stringify({ result: '{oops' }) },
    { stdout: JSON.stringify({ is_error: true, result: 'boom' }) },
    { error: Object.assign(new Error('spawn claude ENOENT'), { code: 'ENOENT' }), stdout: '' },
    { error: Object.assign(new Error('maxBuffer'), { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER', killed: true }), stdout: '' },
    // The `result` fallback skips the schema: `{}` is malformed, not "nothing found".
    { stdout: JSON.stringify({ result: '{}' }) },
    { raw: { findings: [] } },
  ];
  for (const c of cases) {
    const fake = fakeClaude(c);
    const res = await P.runPlaytest({ projectDir: fakeProject(), adapter: await fakeAdapter(), url: URL_, execImpl: fake.execImpl });
    assert.equal(res.ok, false);
    assert.deepEqual(res.report.findings, []);
    assert.deepEqual(res.report.scores, []);
    assert.equal(res.report.errors.length, 1);
    assert.equal(res.report.errors[0].code, res.error);
  }
});

test('a structured answer of the wrong shape validates to an empty report', () => {
  const report = P.validateReport('just text', { evidenceDir: tmpDir('lw-pt-e-') });
  assert.deepEqual(report.findings, []);
  assert.equal(report.errors[0].code, 'badReport');
});

test('bad url, missing pack or missing ship criteria fail without calling claude', async () => {
  const fake = fakeClaude({ raw: {} });
  const empty = tmpDir('lw-pt-empty-');
  const run = async (over) =>
    P.runPlaytest({ projectDir: fakeProject(), adapter: await fakeAdapter(), url: URL_, execImpl: fake.execImpl, ...over });
  assert.equal((await run({ url: 'file:///etc/passwd' })).error, 'badUrl');
  assert.equal((await run({ mode: 'yolo' })).error, 'badMode');
  assert.equal((await run({ projectDir: empty })).error, 'noDesignPack');
  assert.equal((await run({ projectDir: empty, mode: 'shipConfirm' })).error, 'noShipCriteria');
  assert.equal(fake.calls.length, 0);
});

test('a timeout kills the whole process tree and reports timeout', async () => {
  const killed = [];
  let finish = null;
  const execImpl = (file, args, options, cb) => {
    finish = cb;
    return { pid: 777, stdin: new PassThrough() };
  };
  const res = await P.runPlaytest({
    projectDir: fakeProject(),
    adapter: await fakeAdapter(),
    url: URL_,
    execImpl,
    timeoutMs: 5,
    killTreeImpl: (pid) => {
      killed.push(pid);
      finish(Object.assign(new Error('killed'), { code: 1 }), '');
    },
  });
  assert.deepEqual(killed, [777]);
  assert.equal(res.ok, false);
  assert.equal(res.error, 'timeout');
});

test('a screenshot from before this pass started is not evidence of it', async () => {
  const adapter = await fakeAdapter();
  fs.mkdirSync(adapter.evidenceDir, { recursive: true });
  const earlier = path.join(adapter.evidenceDir, 'explore-pass.png');
  writePng(earlier, 4, 4, red);
  const oneSecondAgo = new Date(Date.now() - 1000);
  fs.utimesSync(earlier, oneSecondAgo, oneSecondAgo);

  const fake = fakeClaude({
    onCall: (cwd) => writePng(path.join(cwd, 'ship-1.png'), 4, 4, red),
    // Real gate items of SHIP: a score under any other text is rejected before evidence matters.
    raw: full({
      scores: [
        { milestone: 'Core flows', criterion: 'Totals are correct', score: 9, evidence: ev('ship-1.png') },
        { milestone: 'Core flows', criterion: 'A quote can be made end to end', score: 9, evidence: ev('explore-pass.png') },
      ],
    }),
  });
  const res = await P.runPlaytest({ projectDir: fakeProject(), adapter, url: URL_, mode: 'shipConfirm', execImpl: fake.execImpl });
  assert.deepEqual(res.report.scores.map((s) => s.criterion), ['Totals are correct']);
});

// ---- screen comparison ----------------------------------------------------------

function screenWorld() {
  const evidenceDir = tmpDir('lw-pt-diff-');
  const baselinesDir = path.join(tmpDir('lw-pt-base-'), 'baselines');
  return { evidenceDir, baselinesDir };
}

test('first run stores the baseline and reports nothing', () => {
  const { evidenceDir, baselinesDir } = screenWorld();
  writePng(path.join(evidenceDir, 'home.png'), 20, 20, red);
  const out = P.compareScreens([{ name: 'home-desktop', screenshot: path.join(evidenceDir, 'home.png') }], {
    evidenceDir,
    baselinesDir,
  });
  assert.deepEqual(out.findings, []);
  assert.equal(out.results[0].status, 'baseline');
  assert.ok(fs.existsSync(path.join(baselinesDir, 'home-desktop.png')));
});

test('a screen diff above the threshold yields a finding with both images', () => {
  const { evidenceDir, baselinesDir } = screenWorld();
  writePng(path.join(baselinesDir, 'home-desktop.png'), 20, 20, red);
  // Left half turns blue: 50% of pixels differ.
  writePng(path.join(evidenceDir, 'home.png'), 20, 20, (x) => (x < 10 ? [0, 0, 255] : [255, 0, 0]));

  const out = P.compareScreens([{ name: 'home-desktop', screenshot: path.join(evidenceDir, 'home.png') }], {
    evidenceDir,
    baselinesDir,
  });
  assert.equal(out.findings.length, 1);
  const [f] = out.findings;
  assert.equal(out.results[0].status, 'changed');
  assert.ok(Math.abs(out.results[0].ratio - 0.5) < 1e-9);
  assert.match(f.title, /home-desktop.*50\.0%/);
  assert.ok(fs.existsSync(f.screenshot) && fs.existsSync(f.baseline) && fs.existsSync(f.diff));
  assert.ok(f.baseline.startsWith(evidenceDir) && f.diff.startsWith(evidenceDir), 'images kept as evidence');
  // The baseline rolled forward to the new screenshot.
  assert.deepEqual(fs.readFileSync(path.join(baselinesDir, 'home-desktop.png')), fs.readFileSync(f.screenshot));
});

test('a diff below the threshold is not a finding', () => {
  const { evidenceDir, baselinesDir } = screenWorld();
  writePng(path.join(baselinesDir, 'home-desktop.png'), 20, 20, red);
  // One pixel of 400 = 0.25%, under the 2% default.
  writePng(path.join(evidenceDir, 'home.png'), 20, 20, (x, y) => (x === 0 && y === 0 ? [0, 0, 255] : [255, 0, 0]));
  const screens = [{ name: 'home-desktop', screenshot: path.join(evidenceDir, 'home.png') }];

  const out = P.compareScreens(screens, { evidenceDir, baselinesDir });
  assert.deepEqual(out.findings, []);
  assert.equal(out.results[0].status, 'same');

  // The same change with a stricter threshold is one.
  writePng(path.join(baselinesDir, 'home-desktop.png'), 20, 20, red);
  assert.equal(P.compareScreens(screens, { evidenceDir, baselinesDir, threshold: 0.001 }).findings.length, 1);
});

test('a size change is a finding; a broken image is skipped, never thrown', () => {
  const { evidenceDir, baselinesDir } = screenWorld();
  writePng(path.join(baselinesDir, 'a.png'), 20, 20, red);
  writePng(path.join(evidenceDir, 'a.png'), 20, 30, red);
  fs.writeFileSync(path.join(evidenceDir, 'b.png'), 'not a png');
  const out = P.compareScreens(
    [
      { name: 'a', screenshot: path.join(evidenceDir, 'a.png') },
      { name: 'b', screenshot: path.join(evidenceDir, 'b.png') },
    ],
    { evidenceDir, baselinesDir },
  );
  assert.equal(out.findings.length, 1);
  assert.match(out.findings[0].title, /20x20 to 20x30/);
  assert.equal(out.findings[0].diff, null);
  assert.equal(out.results[1].status, 'skipped');
  assert.equal(out.warnings[0].code, 'diffFailed');
});

test('an oversized PNG is refused from its header, before decoding', () => {
  const { evidenceDir, baselinesDir } = screenWorld();
  const file = path.join(evidenceDir, 'bomb.png');
  writePng(file, 4, 4, red);
  // Claim 20000x20000 in IHDR: tiny on disk, ~1.6 GB if it were decoded.
  const buf = fs.readFileSync(file);
  buf.writeUInt32BE(20000, 16);
  buf.writeUInt32BE(20000, 20);
  fs.writeFileSync(file, buf);

  const out = P.compareScreens([{ name: 'bomb', screenshot: file }], { evidenceDir, baselinesDir });
  assert.equal(out.results[0].status, 'skipped');
  assert.match(out.warnings[0].detail, /too large/);
});

test('a screen name cannot climb out of the baselines folder', () => {
  const { evidenceDir, baselinesDir } = screenWorld();
  writePng(path.join(evidenceDir, 'home.png'), 4, 4, red);
  const out = P.compareScreens([{ name: '../../evil', screenshot: path.join(evidenceDir, 'home.png') }], {
    evidenceDir,
    baselinesDir,
  });
  assert.equal(out.results[0].name, 'evil');
  assert.ok(fs.existsSync(path.join(baselinesDir, 'evil.png')));
  assert.ok(!fs.existsSync(path.join(baselinesDir, '..', '..', 'evil.png')));
});

test('end to end: explore run validates screenshots and turns a changed screen into a finding', async () => {
  const adapter = await fakeAdapter();
  const baselines = P.baselinesDirFor(adapter.evidenceDir);
  assert.equal(path.basename(baselines), 'baselines');
  assert.equal(path.basename(path.dirname(baselines)), 'lunaswork-run1');
  writePng(path.join(baselines, 'home-desktop.png'), 20, 20, red);

  const fake = fakeClaude({
    onCall: (cwd) => {
      writePng(path.join(cwd, 'home-desktop.png'), 20, 20, () => [0, 0, 255]);
      writePng(path.join(cwd, 'f1.png'), 4, 4, red);
    },
    raw: {
      findings: [{ kind: 'bug', severity: 'high', title: 'Total is NaN', steps: ['Enter 10'], screenshot: 'f1.png', consoleErrors: ['TypeError'] }],
      scores: [
        { milestone: 'Core flows', criterion: 'Totals are correct', score: 2, evidence: ev('f1.png', ['Enter 10']) },
        { milestone: 'Core flows', criterion: 'A quote can be made', score: 10, evidence: ev('', []) },
      ],
      journeys: [{ name: 'Make a quote', passed: false, evidence: ev('f1.png') }],
      screens: [{ name: 'Home Desktop', screenshot: 'home-desktop.png' }],
    },
  });
  const res = await P.runPlaytest({ projectDir: fakeProject(), adapter, url: URL_, execImpl: fake.execImpl });

  assert.equal(res.ok, true);
  assert.equal(res.costUsd, 0.5);
  assert.deepEqual(res.report.scores.map((s) => s.criterion), ['Totals are correct']);
  assert.equal(res.report.findings.length, 2);
  assert.equal(res.report.findings[1].kind, 'feel');
  assert.match(res.report.findings[1].title, /home-desktop/);
  assert.equal(res.screenDiff.results[0].status, 'changed');
});

// ---- personas and browser matrix ------------------------------------------------------

const R = require('../src/lunasworkRules.js');

test('the prompt carries the personas and every browser x width of the pass', () => {
  const prompt = P.buildPlaytestPrompt({
    mode: 'explore',
    url: URL_,
    testPlan: TEST_PLAN,
    shipCriteria: SHIP,
    personas: R.personasFor(0, true),
    matrix: R.matrixFor(0, true),
    tools: {
      mcpConfig: {
        mcpServers: {
          playwright: { args: ['--browser', 'chromium'] },
          'playwright-webkit': { args: ['--browser', 'webkit'] },
        },
      },
    },
  });
  for (const p of R.PERSONAS) assert.ok(prompt.includes(p.prompt), p.id);
  assert.ok(prompt.includes('persona "a11y"'));
  assert.ok(prompt.includes('firefox at 820px'));
  assert.ok(prompt.includes('webkit at 390px (phone, browser_resize 390x844)'));
  assert.ok(prompt.includes('mcp__playwright-webkit__*'));
  assert.ok(prompt.includes('engineOnly'));
});

test('runPlaytest rotates one persona and one combo by the adapter iteration; the report lists them', async () => {
  const adapter = await fakeAdapter();
  const fake = fakeClaude({ raw: full() });
  const res = await P.runPlaytest({ projectDir: fakeProject(), adapter, url: URL_, execImpl: fake.execImpl });

  assert.equal(res.ok, true);
  const prompt = fake.calls[0].prompt;
  assert.ok(prompt.includes('Core journeys (persona "core")'));
  assert.ok(prompt.includes('Power user (persona "power")'), 'iteration 1 -> the second persona');
  assert.ok(!prompt.includes('persona "breakIt"'));
  assert.deepEqual(res.report.personas.map((p) => p.id), ['core', 'power']);
  assert.deepEqual(res.report.matrix.map((c) => `${c.engine}@${c.width}`), ['chromium@1440', 'chromium@820']);
});

test('the SHIP confirmation is the milestone gate: all personas, every engine x width', async () => {
  const adapter = await fakeAdapter();
  const fake = fakeClaude({ raw: full() });
  const res = await P.runPlaytest({ projectDir: fakeProject(), adapter, url: URL_, mode: 'shipConfirm', execImpl: fake.execImpl });

  assert.equal(res.ok, true);
  assert.equal(res.report.personas.length, 6);
  assert.equal(res.report.matrix.length, 9);
  const servers = JSON.parse(argAfter(fake.calls[0].args, '--mcp-config')).mcpServers;
  assert.deepEqual(Object.keys(servers).sort(), ['playwright', 'playwright-firefox', 'playwright-webkit']);
  // An explicit isGate wins over the mode default.
  const plain = P.passPlan({ mode: 'shipConfirm', isGate: false, iteration: 2 });
  assert.equal(plain.personas.length, 2);
  assert.equal(plain.matrix.length, 2);
  assert.deepEqual(P.passPlan({}).personas.map((p) => p.id), ['core', 'firstTime'], 'no iteration -> 0');
});

test('findings carry persona, engine and width; an engine-only bug says so in its title', () => {
  const { evidenceDir } = evidenceWorld();
  const finding = (over) => ({
    kind: 'bug', severity: 'high', title: 'Total is blank', steps: ['Open'], screenshot: 'f1.png', consoleErrors: [], ...over,
  });
  const raw = full({
    findings: [
      finding({ persona: 'power', engine: 'webkit', width: 390, engineOnly: true }),
      finding({ title: 'Firefox drops the cart', persona: 'core', engine: 'firefox', width: 820, engineOnly: true }),
      finding({ persona: 'breakIt', engine: 'opera', width: 777, engineOnly: true }),
    ],
  });
  const report = P.validateReport(raw, { evidenceDir, personas: R.personasFor(1, false), matrix: R.matrixFor(1, false) });
  const [a, b, c] = report.findings;
  assert.deepEqual([a.persona, a.engine, a.width, a.engineOnly], ['power', 'webkit', 390, true]);
  assert.equal(a.title, 'Total is blank [webkit only, 390px]');
  assert.equal(b.title, 'Firefox drops the cart', 'already names the engine');
  assert.deepEqual([c.persona, c.engine, c.width, c.engineOnly], [null, null, null, false], 'not run / unknown');
  assert.equal(c.title, 'Total is blank');
  assert.deepEqual(report.personas.map((p) => p.id), ['core', 'power']);
});

test('PLAYTEST_SCHEMA requires persona, engine and width on every finding', () => {
  const item = P.PLAYTEST_SCHEMA.properties.findings.items;
  for (const key of ['persona', 'engine', 'width', 'engineOnly']) assert.ok(item.required.includes(key), key);
  assert.deepEqual(item.properties.engine.enum, ['chromium', 'firefox', 'webkit']);
  assert.deepEqual(item.properties.width.enum, [390, 820, 1440]);
});

test('every browser server must be origin-locked - one open engine refuses the pass', async () => {
  const adapter = await fakeAdapter();
  const fake = fakeClaude({ raw: full() });
  const leaky = {
    ...adapter,
    tools: (opts) => {
      const t = adapter.tools(opts);
      t.mcpConfig.mcpServers['playwright-firefox'] = { type: 'stdio', command: 'npx', args: ['--browser', 'firefox'] };
      t.allowedTools.push('mcp__playwright-firefox__browser_navigate');
      return t;
    },
  };
  const res = await P.runPlaytest({ projectDir: fakeProject(), adapter: leaky, url: URL_, execImpl: fake.execImpl });
  assert.equal(res.error, 'badUrl');
  assert.equal(fake.calls.length, 0);
});

// ---- LW 2.19a: design match --------------------------------------------------------

const DM = require('../src/lunasworkDesignMatch.js');

const MAPPING = '# References\n\n| Screen | Route | Mockup file |\n| --- | --- | --- |\n| Home | /home | home.png |\n';

/** A project whose references map "Home" to a 40x20 mockup. */
function mockupProject(paint = red) {
  const dir = fakeProject();
  fs.mkdirSync(path.join(dir, 'design', 'references'));
  fs.writeFileSync(path.join(dir, 'design', 'references', 'README.md'), MAPPING);
  writePng(path.join(dir, 'design', 'references', 'home.png'), 40, 20, paint);
  return dir;
}

/** The pieces of one valid design-match entry inside `evidenceDir`. */
function matchWorld() {
  const evidenceDir = tmpDir('lw-pt-match-');
  writePng(path.join(evidenceDir, 'mockup-home.png'), 8, 4, red);
  writePng(path.join(evidenceDir, 'design-home.png'), 8, 4, red);
  fs.writeFileSync(path.join(evidenceDir, 'notes.png'), 'not an image');
  const outside = path.join(tmpDir('lw-pt-outside-'), 'x.png');
  writePng(outside, 4, 4, red);
  const entry = { screen: 'Home', route: '/home', mockup: 'mockup-home.png', screenshot: 'design-home.png', score: 7, pixelDiff: 0.1 };
  return { evidenceDir, outside, entry };
}

test('LW 2.19a: a designMatch entry is valid only with BOTH images inside the evidence dir', () => {
  const { evidenceDir, outside, entry } = matchWorld();
  const ok = DM.validateDesignMatch([entry], { evidenceDir });
  assert.equal(ok.entries.length, 1);
  assert.equal(ok.entries[0].mockup, fs.realpathSync.native(path.join(evidenceDir, 'mockup-home.png')));
  assert.equal(ok.entries[0].score, 7);

  const broken = [
    { ...entry, mockup: undefined },
    { ...entry, screenshot: '' },
    { ...entry, mockup: 'missing.png' },
    { ...entry, screenshot: outside },
    { ...entry, mockup: '../x.png' },
    { ...entry, screenshot: 'notes.png' },
    { ...entry, screen: '' },
    'junk',
  ];
  const res = DM.validateDesignMatch(broken, { evidenceDir });
  assert.deepEqual(res.entries, []);
  assert.equal(res.warnings.filter((w) => w.code === 'badDesignMatch').length, broken.length);
});

test('LW 2.19a: scores outside 0-10 and pixel diffs outside 0-1 become null, never a number', () => {
  const { evidenceDir, entry } = matchWorld();
  const [e] = DM.validateDesignMatch([{ ...entry, score: 11, previousScore: -1, pixelDiff: 2, diff: 'nope.png' }], { evidenceDir }).entries;
  assert.equal(e.score, null);
  assert.equal(e.previousScore, null);
  assert.equal(e.pixelDiff, null);
  assert.equal(e.diff, null);
});

test('LW 2.19a: the schema offers designShots; the explore prompt asks for each screen at its mockup width', () => {
  assert.ok(P.PLAYTEST_SCHEMA.properties.designShots);
  assert.ok(!P.PLAYTEST_SCHEMA.required.includes('designShots'), 'optional: a pass without mockups leaves it out');
  const { targets } = DM.designTargets(mockupProject());
  assert.deepEqual(targets.map((t) => [t.screen, t.route, t.width, t.height]), [['Home', '/home', 40, 20]]);
  const prompt = P.buildPlaytestPrompt({ mode: 'explore', url: URL_, testPlan: TEST_PLAN, shipCriteria: SHIP, designTargets: targets });
  assert.match(prompt, /"Home": route \/home, browser_resize 40x20, screenshot "design-home\.png"/);
  assert.doesNotMatch(P.buildPlaytestPrompt({ mode: 'explore', url: URL_, testPlan: TEST_PLAN, shipCriteria: SHIP }), /Design match/);
});

test('LW 2.19a: a mockup outside design/references or not an image is not a target', () => {
  const dir = mockupProject();
  fs.writeFileSync(path.join(dir, 'design', 'references', 'fake.png'), 'text');
  const res = DM.designTargets(dir, [
    { screen: 'Fake', route: '/', mockup: 'fake.png' },
    { screen: 'Gone', route: '/', mockup: 'gone.png' },
    { screen: 'Home', route: '/home', mockup: 'home.png' },
  ]);
  assert.deepEqual(res.targets.map((t) => t.screen), ['Home']);
  assert.deepEqual(res.warnings.map((w) => w.screen), ['Fake', 'Gone']);
});

/** A fake `claude` for the playtest call and the judge call (told apart by the judge's Read-only allow list). */
function designClaude({ playtest, judge, shot = (x) => (x < 20 ? [255, 0, 0] : [0, 0, 255]) }) {
  const calls = [];
  const execImpl = (file, args, options, cb) => {
    const stdin = new PassThrough();
    const call = { file, args, options, prompt: '' };
    calls.push(call);
    stdin.on('data', (d) => {
      call.prompt += d;
    });
    stdin.on('finish', () => {
      // Both calls get `--tools Read`; only the judge has no MCP tool to allow.
      const isJudge = argAfter(args, '--allowedTools') === 'Read(./**)';
      if (!isJudge) writePng(path.join(options.cwd, 'design-home.png'), 40, 20, shot);
      const raw = isJudge ? judge : playtest;
      setImmediate(() => cb(null, JSON.stringify({ structured_output: raw, total_cost_usd: 0.5 })));
    });
    return { stdin };
  };
  return { calls, execImpl };
}

test('LW 2.19a end to end: capture, mockup copy, structural diff and a 0-10 score from the Playtester model', async () => {
  const adapter = await fakeAdapter();
  const fake = designClaude({
    playtest: full({ designShots: [{ screen: 'Home', screenshot: 'design-home.png' }] }),
    judge: { screens: [{ screen: 'Home', score: 4, notes: 'The header is twice as tall and the CTA is grey.' }] },
  });
  const res = await P.runPlaytest({ projectDir: mockupProject(), adapter, url: URL_, execImpl: fake.execImpl });

  assert.equal(res.ok, true);
  assert.equal(fake.calls.length, 2, 'the playtest, then one judge call');
  const judge = fake.calls[1];
  assert.equal(argAfter(judge.args, '--model'), 'sonnet', "the Playtester's model");
  assert.equal(argAfter(judge.args, '--allowedTools'), 'Read(./**)');
  assert.equal(judge.options.cwd, adapter.evidenceDir, 'only the evidence dir');
  assert.match(judge.prompt, /mockup mockup-home\.png, screenshot design-home\.png, pixel diff 50\.0%/);

  const [entry] = res.report.designMatch;
  assert.equal(entry.screen, 'Home');
  assert.equal(entry.score, 4);
  assert.equal(entry.previousScore, null);
  assert.equal(entry.pixelDiff, 0.5);
  for (const file of [entry.mockup, entry.screenshot, entry.diff]) {
    assert.ok(fs.existsSync(file), file);
    assert.equal(path.dirname(file), fs.realpathSync.native(adapter.evidenceDir));
  }
  assert.equal(path.basename(entry.mockup), 'mockup-home.png');
  assert.equal(res.costUsd, 1, 'both calls are counted');
});

test('LW 2.19a: the next iteration carries the previous score; a failed judge leaves the score null', async () => {
  const first = await fakeAdapter();
  const project = mockupProject();
  const shots = full({ designShots: [{ screen: 'Home', screenshot: 'design-home.png' }] });
  await P.runPlaytest({ projectDir: project, adapter: first, url: URL_, execImpl: designClaude({ playtest: shots, judge: { screens: [{ screen: 'Home', score: 8, notes: '' }] } }).execImpl });
  // Same run, next iteration: its evidence dir is a sibling, so the baselines folder is shared.
  const second = A.createAdapter('web', {
    projectDir: tmpDir('lw-pt-adapter-'),
    runsRoot: path.dirname(path.dirname(first.evidenceDir)),
    runId: 'run1',
    iteration: 2,
    spawn: () => Object.assign(new EventEmitter(), { pid: 4243, stdout: new PassThrough(), stderr: new PassThrough() }),
    fetch: async () => ({ status: 200 }),
    sleep: async () => {},
    execFile: (file, args, options, cb) => cb(null),
  });
  await second.start({ adapter: 'web', startCommand: 'npm run dev', url: URL_, readyTimeoutSec: 5 });
  const res = await P.runPlaytest({ projectDir: project, adapter: second, url: URL_, execImpl: designClaude({ playtest: shots, judge: { screens: [{ screen: 'Home', score: 5, notes: '' }] } }).execImpl });
  assert.equal(res.report.designMatch[0].previousScore, 8);
  assert.equal(res.report.designMatch[0].score, 5);

  const broken = await P.runPlaytest({ projectDir: mockupProject(), adapter: await fakeAdapter(), url: URL_, execImpl: designClaude({ playtest: shots, judge: 'not a judgement' }).execImpl });
  assert.equal(broken.ok, true, 'a judge failure never fails the playtest');
  assert.equal(broken.report.designMatch[0].score, null);
  assert.ok(broken.report.designMatch[0].mockup && broken.report.designMatch[0].screenshot, 'the evidence is still there');
});

test('LW 2.19a: a capture the Playtester did not take is not an entry; the SHIP pass does no design match', async () => {
  const fake = designClaude({ playtest: full({ designShots: [{ screen: 'Home', screenshot: 'nope.png' }] }), judge: { screens: [] } });
  const res = await P.runPlaytest({ projectDir: mockupProject(), adapter: await fakeAdapter(), url: URL_, execImpl: fake.execImpl });
  assert.deepEqual(res.report.designMatch, []);
  assert.ok(res.report.warnings.some((w) => w.code === 'badDesignShot'));
  assert.equal(fake.calls.length, 1, 'no pair, no judge call');

  const ship = designClaude({ playtest: full(), judge: { screens: [] } });
  const shipRes = await P.runPlaytest({ projectDir: mockupProject(), adapter: await fakeAdapter(), url: URL_, mode: 'shipConfirm', execImpl: ship.execImpl });
  assert.equal(ship.calls.length, 1);
  assert.doesNotMatch(ship.calls[0].prompt, /Design match/);
  assert.deepEqual(shipRes.report.designMatch, []);
});

// ---- the account reserve gate -------------------------------------------------------

test('a gate that holds the account: no claude -p, the pass fails with the limit and keeps its resumeAt', async () => {
  const fake = fakeClaude({ raw: full() });
  const resumeAt = Date.UTC(2026, 10, 22, 15, 0, 0);
  const envs = [];
  const gate = (env) => {
    envs.push(env);
    return { error: 'limit', detail: 'the Claude account is at its usage reserve', resumeAt };
  };
  const env = { PATH: 'x', MARK: 'pt-env' };
  const res = await P.runPlaytest({ projectDir: fakeProject(), adapter: await fakeAdapter(), url: URL_, env, gate, execImpl: fake.execImpl });
  assert.equal(fake.calls.length, 0);
  assert.equal(res.ok, false);
  assert.equal(res.error, 'limit');
  assert.equal(res.resumeAt, resumeAt);
  assert.match(res.detail, /reserve/);
  assert.equal(envs[0], env, 'the gate sees the env the call would spawn with');
});

test('a gate that lets the account through plays as before; an agy Playtester is never asked', async () => {
  const fake = fakeClaude({ raw: full() });
  const res = await P.runPlaytest({ projectDir: fakeProject(), adapter: await fakeAdapter(), url: URL_, gate: () => null, execImpl: fake.execImpl });
  assert.equal(res.ok, true);
  assert.equal(fake.calls.length, 1);

  let asked = 0;
  const agy = await P.runPlaytest({
    projectDir: fakeProject(), adapter: await fakeAdapter(), url: URL_, models: { playtester: 'agy' },
    gate: () => { asked += 1; return { error: 'limit', resumeAt: 1 }; }, execImpl: fakeClaude({ stdout: '{}' }).execImpl,
  });
  assert.equal(asked, 0, 'a Claude account reserve does not gate agy');
  assert.equal(agy.error, 'noAgyProfile');
});

// ---- current milestone first, exact criteria, coverage, one check per built card ----

const Plan = require('../src/lunasworkPlaytestPlan.js');
const Checks = require('../src/lunasworkChecks.js');
const { cleanReport } = require('../src/lunasworkRun.js');

const LADDER = [
  '# Ship criteria',
  '',
  '## Milestone 1: Skeleton',
  '',
  '- [ ] The game starts with a clean Console',
  '- [ ] Scripted input moves the player',
  '',
  '## Milestone 2: Core flows',
  '',
  '- [ ] Hits show feedback',
  '',
].join('\n');

/**
 * Like the game plan that was played 4 journeys deep: a Milestone 2 journey
 * first, 25 harness journeys (over 20000 characters), the Milestone 1
 * journeys last - one by its "Scores:" line, one by its heading.
 */
function longPlan() {
  const filler = Array.from({ length: 25 }, (_, i) => `### Harness check ${i + 1}\n\n${'Step. '.repeat(170)}\n`);
  return [
    '# Test plan', '', '## Journeys', '',
    '### Hit the dummy', '', 'Scores: Hits show feedback', '', '1. Attack', '',
    ...filler,
    '### Start clean', '', 'Scores: The game starts with a clean Console', '', '1. Enter play mode', '',
    '### Milestone 1 regression sweep', '', '1. Move, jump, dash', '',
  ].join('\n');
}

function ladderProject() {
  const dir = fakeProject();
  fs.writeFileSync(path.join(dir, 'design', 'TEST_PLAN.md'), longPlan());
  fs.writeFileSync(path.join(dir, 'design', 'SHIP_CRITERIA.md'), LADDER);
  return dir;
}

const planOf = (prompt) => prompt.slice(prompt.indexOf('Test plan (design/TEST_PLAN.md'));

test('the current milestone\'s journeys and gate criteria come first, even from the end of a long plan', () => {
  const testPlan = longPlan();
  assert.ok(testPlan.length > 20000, 'longer than the old fixed cut');
  const prompt = P.buildPlaytestPrompt({ mode: 'explore', target: 'unity', testPlan, shipCriteria: LADDER, milestone: 'Milestone 1: Skeleton' });
  const plan = planOf(prompt);
  assert.ok(plan.indexOf('### Start clean') < plan.indexOf('### Hit the dummy'));
  assert.ok(plan.indexOf('### Milestone 1 regression sweep') < plan.indexOf('### Harness check 1\n'));
  for (let i = 1; i <= 25; i += 1) assert.ok(plan.includes(`### Harness check ${i}\n`), `journey ${i} is in the prompt`);
  // The order and the exact criteria are spelled out before the plan itself.
  const first = prompt.indexOf('CURRENT MILESTONE FIRST - "Milestone 1: Skeleton"');
  assert.ok(first > 0 && first < prompt.indexOf('Test plan (design/TEST_PLAN.md'));
  assert.match(prompt, /in this order \(they open the test plan below\): "Start clean", "Milestone 1 regression sweep"\./);
  assert.ok(prompt.indexOf('  - The game starts with a clean Console') > first);
  assert.ok(prompt.indexOf('  - Scripted input moves the player') > first);
  assert.match(prompt, /copy the text below word for word/);
  assert.match(prompt, /notScored/);
  assert.match(prompt, /journeysNotRun/);
});

test('the run\'s milestone picks what goes first; without one the first rung does', () => {
  const m2 = P.buildPlaytestPrompt({ mode: 'explore', url: URL_, testPlan: longPlan(), shipCriteria: LADDER, milestone: 'Core flows' });
  assert.match(m2, /CURRENT MILESTONE FIRST - "Milestone 2: Core flows"/);
  assert.match(m2, /in this order \(they open the test plan below\): "Hit the dummy"\./);
  assert.match(m2, / {2}- Hits show feedback/);
  const plain = P.buildPlaytestPrompt({ mode: 'explore', url: URL_, testPlan: longPlan(), shipCriteria: LADDER });
  assert.match(plain, /CURRENT MILESTONE FIRST - "Milestone 1: Skeleton"/);
  const plan = planOf(plain);
  assert.ok(plan.indexOf('### Start clean') < plan.indexOf('### Hit the dummy'));
});

test('a plan too long for the prompt drops whole journeys from its end, never the current milestone\'s', () => {
  const plan = Plan.buildPlan({ testPlan: longPlan(), shipCriteria: LADDER, milestone: 'Skeleton', maxChars: 8000 });
  assert.deepEqual(plan.first, ['Start clean', 'Milestone 1 regression sweep']);
  assert.equal(plan.planned.length, 28);
  assert.deepEqual(plan.planned.slice(0, 2), plan.first);
  assert.ok(plan.cut.length > 0);
  assert.ok(!plan.cut.some((name) => plan.first.includes(name)));
  assert.match(plan.text, /journey\(s\) left out of this pass for length/);
  for (const name of plan.cut) assert.ok(!plan.text.includes(`### ${name}\n`), `${name} is cut whole`);
  // A heading inside a comment or a code fence is no journey.
  const fenced = Plan.parseTestPlan('## Journeys\n\n### Real\n<!-- ### Not one -->\n```\n### Nor this\n```\n## Notes\n');
  assert.deepEqual(fenced.journeys.map((j) => j.name), ['Real']);
});

test('a milestone is named only as a whole: never by "Milestone 10", a bare word or a number in another title', () => {
  const gates = [{ name: 'Milestone 1 - Skeleton', criteria: ['Player can move'] }, { name: 'Milestone 2 - 1 boss', criteria: ['Boss dies'] }];
  for (const label of ['Milestone 1 - Skeleton', 'milestone 1', 'M1', '1', 'Skeleton', 'M1 Skeleton']) {
    assert.ok(Plan.milestoneMatches(gates[0].name, label), label);
  }
  for (const label of ['Milestone 10', 'Milestone', '2', 'boss', '']) assert.ok(!Plan.milestoneMatches(gates[0].name, label), label);
  assert.equal(Plan.matchCriterion(gates, '1', 'Boss dies'), null);
  assert.deepEqual(Plan.matchCriterion(gates, '2', 'Boss dies'), { milestone: 'Milestone 2 - 1 boss', criterion: 'Boss dies' });
  const plan = Plan.buildPlan({
    testPlan: '## Journeys\n\n### Walk\nMilestone: 1\n\n### Fight\n- Scores: "Player can move", "Boss dies"\n\n### Other <!-- old name -->\n1. x\n',
    shipCriteria: '## Milestone 1 - Skeleton\n- [ ] Player can move\n\n## Milestone 2 - 1 boss\n- [ ] Boss dies\n',
    milestone: 'Milestone 2 - 1 boss',
  });
  assert.deepEqual(plan.first, ['Fight'], '"Milestone: 1" is no Milestone 2 journey; a two-criteria Scores line is read per criterion');
  assert.ok(plan.planned.includes('Other'), 'a comment on the heading line is not part of the name');
});

test('a run milestone that names no gate puts nothing first; the plan keeps its file order', () => {
  const plan = Plan.buildPlan({ testPlan: longPlan(), shipCriteria: LADDER, milestone: 'Final polish' });
  assert.equal(plan.milestone, null);
  assert.deepEqual(plan.first, []);
  assert.equal(plan.planned[0], 'Hit the dummy');
  const prompt = P.buildPlaytestPrompt({ mode: 'explore', target: 'unity', testPlan: longPlan(), shipCriteria: LADDER, milestone: 'Final polish' });
  assert.ok(!prompt.includes('CURRENT MILESTONE FIRST'));
});

test('a score under reworded criterion text is rejected and flagged; the exact text counts', () => {
  const { evidenceDir } = evidenceWorld();
  const gates = Plan.gatesOf(LADDER);
  const raw = full({
    scores: [
      // Case and punctuation aside, word for word: kept, rewritten to the gate's own text.
      { milestone: 'Skeleton', criterion: 'the game starts with a clean console.', score: 9, evidence: ev('f1.png') },
      { milestone: 'Milestone 1: Skeleton', criterion: 'Game starts cleanly', score: 9, evidence: ev('f1.png') },
      { milestone: 'Milestone 1: Skeleton', criterion: 'Hits show feedback', score: 9, evidence: ev('f1.png') },
    ],
    notScored: [
      { milestone: 'Skeleton', criterion: 'Scripted input moves the player', reason: 'send_input failed' },
      { milestone: 'Skeleton', criterion: 'Input works', reason: 'reworded' },
      { milestone: 'Skeleton', criterion: 'The game starts with a clean Console', reason: 'scored after all' },
    ],
  });
  const report = P.validateReport(raw, { evidenceDir, gates });
  assert.deepEqual(report.scores.map((s) => [s.milestone, s.criterion]), [['Milestone 1: Skeleton', 'The game starts with a clean Console']]);
  assert.deepEqual(report.unmatchedScores.map((s) => [s.criterion, s.reason]), [
    ['Game starts cleanly', 'not the exact text of a gate item'],
    ['Hits show feedback', 'that milestone has no such gate item'],
  ]);
  assert.equal(report.warnings.filter((w) => w.code === 'unknownCriterion').length, 3);
  assert.deepEqual(report.notScored, [{ milestone: 'Milestone 1: Skeleton', criterion: 'Scripted input moves the player', reason: 'send_input failed' }]);
});

test('end to end: the report carries journeys planned vs run and one check per built card', async () => {
  const adapter = await fakeAdapter();
  const checks = Checks.checkList([
    { at: 101, text: 'Dash trail', acceptance: ['The dash leaves a trail', 'A test reproduces the bug'] },
    { at: 102, text: 'Pause menu', acceptance: ['Escape opens the pause menu'] },
  ]);
  const fake = fakeClaude({
    onCall: (cwd) => writePng(path.join(cwd, 'f1.png'), 4, 4, red),
    raw: full({
      scores: [{ milestone: 'Milestone 1: Skeleton', criterion: 'The game starts with a clean Console', score: 9, evidence: ev('f1.png') }],
      journeys: [
        { name: 'Start clean', passed: true, evidence: ev('f1.png') },
        { name: 'Hit the dummy', passed: false, evidence: ev('f1.png') },
      ],
      journeysNotRun: [{ name: 'Milestone 1 regression sweep', reason: 'out of time' }, { name: 'Not in the plan', reason: 'x' }],
      notScored: [{ milestone: 'Milestone 1: Skeleton', criterion: 'Scripted input moves the player', reason: 'not reached' }],
      checks: [
        { card: 101, result: 'pass', reason: '', evidence: ev('f1.png') },
        { card: '102', result: 'notRun', reason: 'no pause key in the tools', evidence: ev('') },
      ],
    }),
  });
  const res = await P.runPlaytest({
    projectDir: ladderProject(), adapter, url: URL_, checks, milestone: 'Milestone 1: Skeleton', execImpl: fake.execImpl,
  });
  assert.equal(res.ok, true);
  const c = res.report.coverage;
  assert.deepEqual(
    [c.planned, c.run, c.milestone, c.milestonePlanned, c.milestoneRun, c.criteria, c.criteriaScored, c.cardsAsked, c.cardsAnswered],
    [28, 2, 'Milestone 1: Skeleton', 2, 1, 2, 1, 2, 2],
  );
  assert.deepEqual(c.notRun.find((r) => r.name === 'Milestone 1 regression sweep'), { name: 'Milestone 1 regression sweep', reason: 'out of time' });
  assert.equal(c.notRun.find((r) => r.name === 'Harness check 1').reason, 'not reported');
  assert.deepEqual(res.report.journeysNotRun.map((r) => r.name), ['Milestone 1 regression sweep']);
  assert.deepEqual(res.report.checks.map((r) => [r.card, r.result, r.reason]), [[101, 'pass', ''], [102, 'notRun', 'no pause key in the tools']]);
  // Every built card with its acceptance, and one check asked of each.
  const { prompt, args } = fake.calls[0];
  assert.match(prompt, /exactly ONE entry per card below, 2 in all/);
  assert.match(prompt, /card 101: Dash trail\n {2}- The dash leaves a trail/);
  assert.match(prompt, /card 102: Pause menu\n {2}- Escape opens the pause menu/);
  assert.ok(!prompt.includes('A test reproduces the bug'), 'code checks are not the Playtester\'s');
  assert.ok(prompt.indexOf('Built cards to confirm') < prompt.indexOf('Test plan (design/TEST_PLAN.md'), 'asked before the long plan');
  const schema = JSON.parse(argAfter(args, '--json-schema'));
  for (const key of ['checks', 'notScored', 'journeysNotRun']) assert.ok(schema.required.includes(key), `${key} is a required answer`);
  assert.deepEqual(schema.properties.checks.items.required, ['card', 'result', 'reason', 'evidence']);
  assert.deepEqual(schema.properties.checks.items.properties.result.enum, ['pass', 'fail', 'notRun']);
});

test('asked built cards with no checks answered is a warning; the ship pass has no coverage', async () => {
  const { evidenceDir } = evidenceWorld();
  const checks = [{ card: 7, text: 'x', checks: ['y'] }];
  const report = P.validateReport(full(), { evidenceDir, checks, plan: Plan.buildPlan({ testPlan: TEST_PLAN, shipCriteria: SHIP }) });
  assert.ok(report.warnings.some((w) => w.code === 'noChecks'));
  assert.deepEqual([report.coverage.planned, report.coverage.run, report.coverage.cardsAsked, report.coverage.cardsAnswered], [1, 0, 1, 0]);

  const adapter = await fakeAdapter();
  const fake = fakeClaude({ raw: full() });
  const ship = await P.runPlaytest({ projectDir: fakeProject(), adapter, url: URL_, mode: 'shipConfirm', execImpl: fake.execImpl });
  assert.equal(ship.report.coverage, null);
});

test('a report from before coverage and per-card checks still validates and loads', () => {
  const { evidenceDir } = evidenceWorld();
  const report = P.validateReport(full({ journeys: [{ name: 'Make a quote', passed: true, evidence: ev('f1.png') }] }), { evidenceDir });
  assert.deepEqual([report.checks, report.notScored, report.journeysNotRun, report.unmatchedScores, report.coverage], [[], [], [], [], null]);
  const stored = cleanReport({ mode: 'explore', findings: [], scores: [], journeys: [{ name: 'a', passed: true }], screens: [] });
  assert.deepEqual([stored.checks, stored.notScored, stored.coverage], [[], [], null]);
  const kept = cleanReport({ coverage: { planned: 20, run: 4, milestone: 'M1', notRun: [{ name: 'b', reason: 'c' }, 'junk'], cardsAsked: 3, cardsAnswered: 1 } });
  assert.deepEqual([kept.coverage.planned, kept.coverage.run, kept.coverage.notRun, kept.coverage.cardsAsked], [20, 4, [{ name: 'b', reason: 'c' }], 3]);
  assert.equal(cleanReport({ coverage: { planned: -1, run: 'x' } }).coverage.planned, 0);
});
