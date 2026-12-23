// Tests for the pure functions of the Passive Observer (no I/O, no PTY).
// TranscriptWatcher is deliberately NOT tested here - it touches the filesystem.

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  detectTools,
  detectApprovalPrompt,
  detectSignalEdges,
  encodeProjectDir,
  usageToMetrics,
  sumUsageLines,
  sumUsageByModel,
  toolsFromLines,
  toolEventsFromLines,
  foldToolEvents,
  mcpEventsFromLines,
  foldMcpEvents,
  hasTurnEnd,
  hasApiError,
  apiErrorAt,
  usageLimitFrom,
  parseResetAt,
  hasCompletedTurn,
  hasUserPromptStart,
  isLongTurn,
  CONTEXT_LIMIT,
} = require('../src/observer');

// ---- usageToMetrics ---------------------------------------------------------

test('usageToMetrics sums input + both kinds of cache', () => {
  const m = usageToMetrics({
    input_tokens: 100,
    cache_read_input_tokens: 900,
    cache_creation_input_tokens: 1000,
  });
  assert.equal(m.tokens, 2000);
  assert.equal(m.limit, CONTEXT_LIMIT);
  assert.equal(m.percent, 2000 / CONTEXT_LIMIT);
});

test('usageToMetrics treats missing fields as zero', () => {
  assert.equal(usageToMetrics({}).tokens, 0);
  assert.equal(usageToMetrics({}).percent, 0);
  assert.equal(usageToMetrics({ input_tokens: 5 }).tokens, 5);
});

test('usageToMetrics promotes the window instead of pinning the bar at 100% (B2)', () => {
  // The limit used to be a constant 200k, so 600k tokens produced a dead 100%.
  // Now the observation itself proves the window is bigger.
  const m = usageToMetrics({ input_tokens: 600000 });
  assert.equal(m.limit, 1000000);
  assert.equal(m.percent, 0.6);
});

test('usageToMetrics still clamps percent to 1 above the largest known window', () => {
  const m = usageToMetrics({ input_tokens: 5000000 });
  assert.equal(m.percent, 1);
  // tokens stays raw - we only clamp the value that draws the bar.
  assert.equal(m.tokens, 5000000);
});

test('usageToMetrics carries the model and its label into the metrics (B3)', () => {
  const m = usageToMetrics({ input_tokens: 1000 }, 'claude-opus-4-8');
  assert.equal(m.model, 'claude-opus-4-8');
  assert.equal(m.modelLabel, 'Opus 4.8');
  // 1M, not 200k: Opus 4.8 really does have a 1M window. The earlier 200k
  // assertion here was the bug, not the fix.
  assert.equal(m.limit, 1000000);
});

test('usageToMetrics without a model keeps the default 200k window', () => {
  const m = usageToMetrics({ input_tokens: 1000 });
  assert.equal(m.limit, CONTEXT_LIMIT);
  assert.equal(m.modelLabel, '');
});

test('usageToMetrics uses an explicit contextLimit override for local models', () => {
  // Override takes precedence over all inference
  const m = usageToMetrics({ input_tokens: 1000 }, 'qwen/qwen3-coder-next', 131072);
  assert.equal(m.tokens, 1000);
  assert.equal(m.limit, 131072);
  const expectedPercent = 1000 / 131072;
  assert.ok(Math.abs(m.percent - expectedPercent) < 0.0001, `percent ${m.percent} should be ~${expectedPercent}`);

  // Even for Claude models, override wins
  const m2 = usageToMetrics({ input_tokens: 600000 }, 'claude-sonnet-5', 131072);
  assert.equal(m2.limit, 131072); // not promoted to 1M
});

test('usageToMetrics clamps percent to 0..1 even with override', () => {
  const m = usageToMetrics({ input_tokens: 500000 }, '', 131072);
  assert.equal(m.percent, 1); // clamped at 1

  const m2 = usageToMetrics({ input_tokens: -100 }, 'qwen', 131072);
  assert.equal(m2.percent, 0); // clamped at 0 (tokens can't be negative)
});

// ---- encodeProjectDir -------------------------------------------------------
// This is the crux of multi-session support: a wrong directory name = someone else's session metrics.

test('encodeProjectDir replaces every non-alphanumeric character with a hyphen', () => {
  assert.equal(encodeProjectDir('C:\\Users\\mmazur\\.local\\bin'), 'C--Users-mmazur--local-bin');
  assert.equal(encodeProjectDir('C:\\Users\\mmazur\\repo\\'), 'C--Users-mmazur-repo');
  assert.equal(encodeProjectDir('C:\\'), 'C--');
});

test('encodeProjectDir handles POSIX / macOS paths and roots', () => {
  assert.equal(encodeProjectDir('/home/mati/repos/Luna-Core-HUD'), '-home-mati-repos-Luna-Core-HUD');
  assert.equal(encodeProjectDir('/Users/mati/Documents/Repos/Luna-Core-HUD'), '-Users-mati-Documents-Repos-Luna-Core-HUD');
  assert.equal(encodeProjectDir('/Users/mati/Documents/Repos/Luna-Core-HUD/'), '-Users-mati-Documents-Repos-Luna-Core-HUD');
  assert.equal(encodeProjectDir('/Users/mati/.local/share'), '-Users-mati--local-share');
  assert.equal(encodeProjectDir('/'), '-');
});

test('encodeProjectDir does not choke on empty/invalid input', () => {
  assert.equal(encodeProjectDir(''), '');
  assert.equal(encodeProjectDir(null), '');
  assert.equal(encodeProjectDir(undefined), '');
});

test('observerPaths resolves ~/.claude paths for both darwin and win32 and stays backwards-compatible with observer.js', () => {
  const observerPaths = require('../src/observerPaths');
  const observer = require('../src/observer');
  assert.equal(observer.encodeProjectDir, observerPaths.encodeProjectDir);
  assert.equal(observer.PROJECTS_DIR, observerPaths.PROJECTS_DIR);
  assert.equal(observer.SESSIONS_DIR, observerPaths.SESSIONS_DIR);

  assert.equal(
    observerPaths.claudeProjectsDir({ platform: 'darwin', homeDir: '/Users/mati' }),
    '/Users/mati/.claude/projects',
  );
  assert.equal(
    observerPaths.claudeSessionsDir({ platform: 'darwin', homeDir: '/Users/mati' }),
    '/Users/mati/.claude/sessions',
  );
  assert.equal(
    observerPaths.projectTranscriptsDir('/Users/mati/Documents/Repos/app', { platform: 'darwin', homeDir: '/Users/mati' }),
    '/Users/mati/.claude/projects/-Users-mati-Documents-Repos-app',
  );
  assert.equal(
    observerPaths.sessionTranscriptPath('/Users/mati/Documents/Repos/app', 'sess-123', { platform: 'darwin', homeDir: '/Users/mati' }),
    '/Users/mati/.claude/projects/-Users-mati-Documents-Repos-app/sess-123.jsonl',
  );
  assert.equal(
    observerPaths.claudeProjectsDir({ platform: 'win32', env: { USERPROFILE: 'C:\\Users\\mati' } }),
    'C:\\Users\\mati\\.claude\\projects',
  );
  assert.equal(
    observerPaths.projectTranscriptsDir('C:\\Users\\mati\\repo', { platform: 'win32', homeDir: 'C:\\Users\\mati' }),
    'C:\\Users\\mati\\.claude\\projects\\C--Users-mati-repo',
  );
  assert.equal(observerPaths.projectTranscriptsDir('', { platform: 'darwin', homeDir: '/Users/mati' }), null);
  assert.equal(observerPaths.sessionTranscriptPath('/Users/mati/repo', '', { platform: 'darwin', homeDir: '/Users/mati' }), null);
  assert.equal(observerPaths.sessionTranscriptPath('/Users/mati/repo', '../../etc/passwd', { platform: 'darwin', homeDir: '/Users/mati' }), null);
  assert.equal(observerPaths.sessionTranscriptPath('/Users/mati/repo', 'bad\0id', { platform: 'darwin', homeDir: '/Users/mati' }), null);
  assert.equal(typeof observerPaths.resolveHomeDir(null), 'string');
});

// ---- detectTools ------------------------------------------------------------

test('detectTools detects a tool in raw stdout', () => {
  assert.deepEqual(detectTools('Bash(ls -la)'), ['Shell']);
});

test('detectTools strips ANSI sequences before matching', () => {
  // This is what a real TUI stream looks like - the tool name is colored.
  assert.deepEqual(detectTools('\x1b[32mGrep(pattern)'), ['Grep']);
  assert.deepEqual(detectTools('\x1b[1m\x1b[38;5;208mRead(file.js)'), ['Read']);
});

test('detectTools maps aliases onto a shared tile', () => {
  assert.deepEqual(detectTools('MultiEdit(a)'), ['Edit']);
  assert.deepEqual(detectTools('NotebookEdit(a)'), ['Edit']);
  assert.deepEqual(detectTools('WebFetch(url)'), ['Web']);
  assert.deepEqual(detectTools('WebSearch(q)'), ['Web']);
  assert.deepEqual(detectTools('BashOutput(id)'), ['Shell']);
});

test('detectTools deduplicates repeats', () => {
  assert.deepEqual(detectTools('Read(a) Read(b) Read(c)'), ['Read']);
});

test('detectTools returns multiple tiles from one chunk of data', () => {
  const tiles = detectTools('Read(a) then Bash(ls) then Write(b)');
  assert.deepEqual(tiles.sort(), ['Read', 'Shell', 'Write']);
});

test('detectTools requires a parenthesis - a bare name in a sentence does not light a tile', () => {
  assert.deepEqual(detectTools('I will read the file and write a summary'), []);
  assert.deepEqual(detectTools('Bash'), []);
});

test('detectTools does not choke on empty input', () => {
  assert.deepEqual(detectTools(''), []);
  assert.deepEqual(detectTools(null), []);
});

test('detectTools is resilient to repeated calls (the /g regex has state)', () => {
  // TOOL_RE lives at module scope - without resetting lastIndex, a second call
  // would drop matches. This test guards exactly that.
  assert.deepEqual(detectTools('Bash(ls)'), ['Shell']);
  assert.deepEqual(detectTools('Bash(ls)'), ['Shell']);
  assert.deepEqual(detectTools('Bash(ls)'), ['Shell']);
});

// ---- detectApprovalPrompt (§4.2) --------------------------------------------

const APPROVAL_PATTERNS = [
  'Do you want to proceed',
  'Do you want to make this edit',
  'Do you want to create',
  'Do you trust the files in this folder',
];

test('detectApprovalPrompt detects a literal substring match', () => {
  assert.equal(
    detectApprovalPrompt('│ Do you want to proceed?          │', APPROVAL_PATTERNS),
    true,
  );
});

test('detectApprovalPrompt strips ANSI sequences before matching', () => {
  assert.equal(
    detectApprovalPrompt('\x1b[1mDo you want to make this edit\x1b[0m to file.js?', APPROVAL_PATTERNS),
    true,
  );
});

test('detectApprovalPrompt checks every pattern in the list', () => {
  assert.equal(detectApprovalPrompt('Do you want to create foo.js?', APPROVAL_PATTERNS), true);
  assert.equal(
    detectApprovalPrompt('Do you trust the files in this folder?', APPROVAL_PATTERNS),
    true,
  );
});

test('detectApprovalPrompt returns false when nothing matches', () => {
  assert.equal(detectApprovalPrompt('Reading file.js...', APPROVAL_PATTERNS), false);
});

test('detectApprovalPrompt does not choke on empty/missing input', () => {
  assert.equal(detectApprovalPrompt('', APPROVAL_PATTERNS), false);
  assert.equal(detectApprovalPrompt(null, APPROVAL_PATTERNS), false);
  assert.equal(detectApprovalPrompt('Do you want to proceed?', null), false);
  assert.equal(detectApprovalPrompt('Do you want to proceed?', []), false);
  assert.equal(detectApprovalPrompt('Do you want to proceed?', undefined), false);
});

test('detectApprovalPrompt ignores patterns that are not strings', () => {
  assert.equal(detectApprovalPrompt('Do you want to proceed?', ['Do you want to proceed', 42, null]), true);
});

test('detectApprovalPrompt is case-sensitive (deliberately - a literal substring)', () => {
  assert.equal(detectApprovalPrompt('do you want to proceed?', APPROVAL_PATTERNS), false);
});

// ---- detectSignalEdges ------------------------------------------------------
//
// The guard that turns "this text is on screen" into "this text just
// appeared". Without it a recovered session keeps signalling off the error
// line still sitting in its scan window, and auto-proceed eventually injects
// "continue" into a terminal that is perfectly healthy.

const SIGNAL_CATEGORIES = {
  usageLimit: ['usage limit reached'],
  connectionError: ['Connection lost mid-response', 'API Error: 529'],
};

const DROPPED = 'API Error: Connection lost mid-response';

test('detectSignalEdges fires on the first appearance', () => {
  const out = detectSignalEdges(DROPPED, SIGNAL_CATEGORIES, {});
  assert.deepEqual(out.fire, ['connectionError']);
  assert.equal(out.showing.connectionError, true);
});

test('detectSignalEdges stays silent while the same text is repainted', () => {
  const first = detectSignalEdges(DROPPED, SIGNAL_CATEGORIES, {});
  // The TUI redraws its viewport constantly; every repaint carries the same
  // error line, and each one used to be a fresh "continue" signal.
  const repaint = detectSignalEdges(DROPPED, SIGNAL_CATEGORIES, first.showing);
  assert.deepEqual(repaint.fire, []);
  assert.equal(repaint.showing.connectionError, true);
});

test('detectSignalEdges re-arms once the text scrolls out of the window', () => {
  const first = detectSignalEdges(DROPPED, SIGNAL_CATEGORIES, {});
  const cleared = detectSignalEdges('Reading file.js...', SIGNAL_CATEGORIES, first.showing);
  assert.deepEqual(cleared.fire, []);
  assert.equal(cleared.showing.connectionError, false);

  // A genuinely new drop, after the session moved on, must signal again.
  const second = detectSignalEdges(DROPPED, SIGNAL_CATEGORIES, cleared.showing);
  assert.deepEqual(second.fire, ['connectionError']);
});

test('detectSignalEdges tracks each category independently', () => {
  const limit = detectSignalEdges('usage limit reached', SIGNAL_CATEGORIES, {});
  assert.deepEqual(limit.fire, ['usageLimit']);

  // The connection error arrives while the usage-limit line is still showing:
  // one category being latched must not mask the other.
  const both = detectSignalEdges(
    `usage limit reached\n${DROPPED}`,
    SIGNAL_CATEGORIES,
    limit.showing,
  );
  assert.deepEqual(both.fire, ['connectionError']);
  assert.equal(both.showing.usageLimit, true);
  assert.equal(both.showing.connectionError, true);
});

test('detectSignalEdges matches any pattern in a category', () => {
  const out = detectSignalEdges('API Error: 529 overloaded', SIGNAL_CATEGORIES, {});
  assert.deepEqual(out.fire, ['connectionError']);
});

test('detectSignalEdges survives a reflow, like detectApprovalPrompt does', () => {
  // Same hard-wrap the plain detector tolerates - the edge guard must not
  // reintroduce the whitespace sensitivity that was fixed in 7c1edfe.
  const wrapped = 'API Error: Connection lost\n     mid-response';
  assert.deepEqual(detectSignalEdges(wrapped, SIGNAL_CATEGORIES, {}).fire, ['connectionError']);
});

test('detectSignalEdges does not choke on empty or missing input', () => {
  assert.deepEqual(detectSignalEdges('', SIGNAL_CATEGORIES, {}).fire, []);
  assert.deepEqual(detectSignalEdges(null, SIGNAL_CATEGORIES, {}).fire, []);
  assert.deepEqual(detectSignalEdges(DROPPED, null, {}).fire, []);
  assert.deepEqual(detectSignalEdges(DROPPED, SIGNAL_CATEGORIES, null).fire, ['connectionError']);
});

test('detectSignalEdges returns a fresh showing map, never mutating the caller\'s', () => {
  const showing = {};
  const out = detectSignalEdges(DROPPED, SIGNAL_CATEGORIES, showing);
  assert.deepEqual(showing, {}, 'the state passed in must be left alone');
  assert.notEqual(out.showing, showing);
});

// The TUI hard-wraps at the viewport edge and the PTY splits stdout at
// arbitrary boundaries, so the same phrase reaches us reflowed or in halves.
// Both used to miss, which is why auto-proceed fired only "sometimes".

const CONNECTION_PATTERNS = ['Connection lost mid-response', 'API Error: Connection error'];

test('detectApprovalPrompt matches across a TUI line wrap', () => {
  assert.equal(
    detectApprovalPrompt('API Error: Connection lost\n     mid-response', CONNECTION_PATTERNS),
    true,
  );
});

test('detectApprovalPrompt matches when the phrase is padded or split by a newline', () => {
  assert.equal(detectApprovalPrompt('API Error:\nConnection error', CONNECTION_PATTERNS), true);
  assert.equal(detectApprovalPrompt('  Connection   lost  mid-response  ', CONNECTION_PATTERNS), true);
});

test('detectApprovalPrompt still misses a phrase split across two chunks', () => {
  // Guards main.js's scan tail: this function only ever sees the text it is
  // handed, so joining the chunks is the CALLER's job (src/main.js SCAN_TAIL_CHARS).
  assert.equal(detectApprovalPrompt('API Error: Connection lo', CONNECTION_PATTERNS), false);
  assert.equal(
    detectApprovalPrompt('API Error: Connection lo' + 'st mid-response', CONNECTION_PATTERNS),
    true,
  );
});

// ---- sumUsageByModel / sumUsageLines (B4) -----------------------------------

/** Builds one transcript line the way Claude Code writes it. */
const line = (model, usage) => JSON.stringify({ message: { model, usage } });

test('sumUsageByModel keeps each model in its own bucket', () => {
  const text = [
    line('claude-opus-5', { input_tokens: 100, output_tokens: 10 }),
    line('claude-sonnet-5', { input_tokens: 200, output_tokens: 20 }),
    line('claude-opus-5', { input_tokens: 5, output_tokens: 1 }),
  ].join('\n');

  const byModel = sumUsageByModel(text);
  assert.equal(byModel.size, 2);
  assert.equal(byModel.get('claude-opus-5').input, 105);
  assert.equal(byModel.get('claude-opus-5').output, 11);
  assert.equal(byModel.get('claude-sonnet-5').input, 200);
});

test('sumUsageByModel counts both kinds of cache tokens per model', () => {
  const text = line('claude-opus-5', {
    input_tokens: 1,
    output_tokens: 2,
    cache_read_input_tokens: 300,
    cache_creation_input_tokens: 40,
  });
  const bucket = sumUsageByModel(text).get('claude-opus-5');
  assert.deepEqual(bucket, { input: 1, output: 2, cacheRead: 300, cacheWrite: 40 });
});

test('sumUsageByModel files an entry without a model under the empty key', () => {
  // A local backend may not report a model at all. It still burns tokens, so it
  // must be counted - it simply cannot be priced later.
  const byModel = sumUsageByModel(line(undefined, { input_tokens: 7 }));
  assert.equal(byModel.get('').input, 7);
});

test('sumUsageByModel skips malformed lines instead of throwing', () => {
  const text = [
    line('claude-opus-5', { input_tokens: 10 }),
    '{"message":{"usage":', // torn write, mid-flush
    '',
    line('claude-opus-5', { input_tokens: 5 }),
  ].join('\n');
  assert.equal(sumUsageByModel(text).get('claude-opus-5').input, 15);
});

// ---- toolsFromLines (Skill Tracker from the transcript) ---------------------

/** Builds an assistant line carrying tool_use blocks, as the CLI writes them. */
const toolLine = (...names) =>
  JSON.stringify({
    message: {
      role: 'assistant',
      content: names.map((name, i) => ({ type: 'tool_use', id: `t${i}`, name, input: {} })),
    },
  });

test('toolsFromLines reads a tool call from structured transcript data', () => {
  // The stdout scan missed these because it matched the TUI's "Name(" shape.
  assert.deepEqual(toolsFromLines(toolLine('Read')), ['Read']);
});

test('toolsFromLines lights the Shell tile for PowerShell, not just Bash', () => {
  // The tile map predated the PowerShell tool, so on Windows the shell tile
  // never lit at all: counted across recent transcripts on this machine it was
  // PowerShell 49 vs Bash 19. Nothing in the suite noticed, because every test
  // fed it the name it already knew.
  assert.deepEqual(toolsFromLines(toolLine('PowerShell')), ['Shell']);
  assert.deepEqual(toolsFromLines(toolLine('Bash')), ['Shell']);
});

test('toolsFromLines maps aliases onto their shared tile', () => {
  assert.deepEqual(toolsFromLines(toolLine('MultiEdit')), ['Edit']);
  assert.deepEqual(toolsFromLines(toolLine('WebSearch')), ['Web']);
});

test('toolsFromLines deduplicates and handles several calls in one line', () => {
  assert.deepEqual(toolsFromLines(toolLine('Read', 'Read', 'Bash')), ['Read', 'Shell']);
});

test('toolsFromLines ignores tools with no tile, such as MCP servers', () => {
  assert.deepEqual(toolsFromLines(toolLine('mcp__shadcn__search_items')), []);
});

test('toolsFromLines ignores lines that are not tool calls', () => {
  const text = [
    JSON.stringify({ message: { role: 'user', content: 'Read the file please' } }),
    line('claude-opus-5', { input_tokens: 10 }),
  ].join('\n');
  assert.deepEqual(toolsFromLines(text), []);
});

test('toolsFromLines survives a torn line mid-write', () => {
  const text = [toolLine('Bash'), '{"message":{"content":[{"type":"tool_'].join('\n');
  assert.deepEqual(toolsFromLines(text), ['Shell']);
});

test('toolsFromLines returns nothing for empty input', () => {
  assert.deepEqual(toolsFromLines(''), []);
  assert.deepEqual(toolsFromLines(null), []);
});

test('sumUsageLines still returns the flat aggregate across models', () => {
  // Guards the older contract: per-model bucketing must not change this number.
  const text = [
    line('claude-opus-5', { input_tokens: 100, output_tokens: 10 }),
    line('claude-sonnet-5', { input_tokens: 200, output_tokens: 20 }),
  ].join('\n');
  assert.deepEqual(sumUsageLines(text), {
    input: 300,
    output: 30,
    cacheRead: 0,
    cacheWrite: 0,
  });
});

// ---- toolEventsFromLines / foldToolEvents (B8: duration, not a blink) -------

const TS = '2026-01-01T00:00:00.000Z';

/** Assistant line opening one or more tool calls, as the CLI writes them.
 *  Each pair is [id, name] or [id, name, input] when a file_path matters. */
const useLine = (...pairs) =>
  JSON.stringify({
    timestamp: TS,
    message: {
      role: 'assistant',
      content: pairs.map(([id, name, input]) => ({ type: 'tool_use', id, name, input: input || {} })),
    },
  });

/** User line closing tool calls. Note it carries NO tool name - only the id. */
const resLine = (...ids) =>
  JSON.stringify({
    timestamp: TS,
    message: {
      role: 'user',
      content: ids.map((id) => ({ type: 'tool_result', tool_use_id: id, content: 'ok' })),
    },
  });

/** User line closing exactly ONE tool call, carrying the entry's top-level
 *  `toolUseResult` (the CLI's diff-stat payload) - only ever single-id,
 *  since toolEventsFromLines() only reads toolUseResult when the entry
 *  holds exactly one tool_result block (plan §2.5). */
const resLineWithResult = (id, toolUseResult) =>
  JSON.stringify({
    timestamp: TS,
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] },
    toolUseResult,
  });

test('toolEventsFromLines pairs a tool_use with the tool_result that closes it', () => {
  const events = toolEventsFromLines([useLine(['t0', 'Bash']), resLine('t0')].join('\n'));
  assert.deepEqual(
    events.map((e) => [e.phase, e.id, e.tile]),
    [
      ['start', 't0', 'Shell'],
      ['end', 't0', undefined],
    ]
  );
});

test('toolEventsFromLines takes the time from the entry, not from when we read it', () => {
  // The watcher polls every 1.5 s, so read time is far too coarse to time a tool.
  const [start] = toolEventsFromLines(useLine(['t0', 'Read']));
  assert.equal(start.at, Date.parse(TS));
});

test('toolEventsFromLines skips a start with no tile, so its end is an orphan', () => {
  const text = [useLine(['t0', 'mcp__shadcn__search_items']), resLine('t0')].join('\n');
  assert.deepEqual(
    toolEventsFromLines(text).map((e) => e.phase),
    ['end']
  );
  // ...and the fold drops that orphan rather than inventing a tile for it.
  assert.deepEqual(foldToolEvents(new Map(), toolEventsFromLines(text)), []);
});

test('toolEventsFromLines survives a torn line mid-write', () => {
  const text = [useLine(['t0', 'Grep']), '{"message":{"content":[{"type":"tool_'].join('\n');
  assert.equal(toolEventsFromLines(text).length, 1);
});

test('foldToolEvents resolves an end tile from the id that opened it', () => {
  const open = new Map();
  const out = foldToolEvents(open, toolEventsFromLines(useLine(['t0', 'MultiEdit'])));
  assert.deepEqual(out, [{ phase: 'start', id: 't0', tile: 'Edit', toolName: 'MultiEdit', at: Date.parse(TS), file: '' }]);

  const closed = foldToolEvents(open, toolEventsFromLines(resLine('t0')));
  assert.equal(closed[0].tile, 'Edit'); // the alias still maps to the Edit tile
  assert.equal(open.size, 0);
});

test('foldToolEvents keeps a tool open ACROSS chunks', () => {
  // The whole point: a long Bash starts in one appended chunk and ends in a
  // later one. If the map did not survive the tick, the tile could never stay
  // lit for the tool's real duration.
  const open = new Map();
  foldToolEvents(open, toolEventsFromLines(useLine(['t0', 'Bash'])));
  foldToolEvents(open, toolEventsFromLines(''));
  assert.equal(open.size, 1, 'still running after an empty tick');
  foldToolEvents(open, toolEventsFromLines(resLine('t0')));
  assert.equal(open.size, 0);
});

test('foldToolEvents drops a duplicate start and an end for an unknown id', () => {
  const open = new Map();
  const starts = toolEventsFromLines(useLine(['t0', 'Read']));
  assert.equal(foldToolEvents(open, starts).length, 1);
  assert.equal(foldToolEvents(open, starts).length, 0, 're-read of the same line');
  assert.equal(foldToolEvents(open, toolEventsFromLines(resLine('nope'))).length, 0);
  assert.equal(open.size, 1);
});

test('foldToolEvents tracks concurrent tools sharing one tile', () => {
  // Edit / MultiEdit / NotebookEdit all light the Edit tile, so the tile may
  // only go dark when the LAST of them closes.
  const open = new Map();
  foldToolEvents(open, toolEventsFromLines(useLine(['t0', 'Edit'], ['t1', 'NotebookEdit'])));
  assert.equal(open.size, 2);
  assert.deepEqual(
    [...open.values()],
    [
      { tile: 'Edit', file: '', toolName: 'Edit' },
      { tile: 'Edit', file: '', toolName: 'NotebookEdit' },
    ]
  );

  foldToolEvents(open, toolEventsFromLines(resLine('t0')));
  assert.equal(open.size, 1, 'one Edit call is still outstanding');
  foldToolEvents(open, toolEventsFromLines(resLine('t1')));
  assert.equal(open.size, 0);
});

test('foldToolEvents handles a tool that starts and ends inside one tick', () => {
  // Fast tools do this constantly; both events arrive in the same chunk and the
  // renderer needs the pair, not a silent no-op.
  const open = new Map();
  const out = foldToolEvents(
    open,
    toolEventsFromLines([useLine(['t0', 'Read']), resLine('t0')].join('\n'))
  );
  assert.deepEqual(
    out.map((e) => e.phase),
    ['start', 'end']
  );
  assert.equal(open.size, 0);
});

// ---- file identity + diff stats (Active-Files Heatmap, DONE_ACTIVE_FILES_HEATMAP_PLAN.md §3.2) --

test('toolEventsFromLines carries input.file_path onto the start event', () => {
  const [start] = toolEventsFromLines(useLine(['t0', 'Edit', { file_path: 'C:\\repo\\a.js' }]));
  assert.equal(start.file, 'C:\\repo\\a.js');
});

test('toolEventsFromLines yields file: "" for a tool with no file_path (Bash)', () => {
  const [start] = toolEventsFromLines(useLine(['t0', 'Bash', { command: 'ls' }]));
  assert.equal(start.file, '');
});

test('toolEventsFromLines carries added/removed onto the end event from toolUseResult', () => {
  const toolUseResult = {
    filePath: 'C:\\repo\\a.js',
    structuredPatch: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ['+one', '+two', '-three'] }],
  };
  const [end] = toolEventsFromLines(resLineWithResult('t0', toolUseResult));
  assert.equal(end.file, 'C:\\repo\\a.js');
  assert.equal(end.added, 2);
  assert.equal(end.removed, 1);
});

test('toolEventsFromLines does not attribute toolUseResult when the entry holds two tool_result blocks (§2.5 guard)', () => {
  const line = JSON.stringify({
    timestamp: TS,
    message: {
      role: 'user',
      content: [
        { type: 'tool_result', tool_use_id: 't0', content: 'ok' },
        { type: 'tool_result', tool_use_id: 't1', content: 'ok' },
      ],
    },
    toolUseResult: { filePath: 'C:\\repo\\a.js', structuredPatch: [{ lines: ['+x'] }] },
  });
  const events = toolEventsFromLines(line);
  assert.deepEqual(
    events.map((e) => [e.file, e.added, e.removed]),
    [
      ['', 0, 0],
      ['', 0, 0],
    ]
  );
});

test("foldToolEvents resolves the end event's file from the id that opened it, across chunks", () => {
  const open = new Map();
  foldToolEvents(open, toolEventsFromLines(useLine(['t0', 'Edit', { file_path: 'C:\\repo\\a.js' }])));
  const toolUseResult = { filePath: 'C:\\repo\\a.js', structuredPatch: [{ lines: ['+one'] }] };
  const [end] = foldToolEvents(open, toolEventsFromLines(resLineWithResult('t0', toolUseResult)));
  assert.equal(end.file, 'C:\\repo\\a.js');
  assert.equal(end.added, 1);
  assert.equal(end.removed, 0);
});

test('foldToolEvents drops an orphan end, stat and all', () => {
  const open = new Map();
  const toolUseResult = { filePath: 'C:\\repo\\a.js', structuredPatch: [{ lines: ['+one'] }] };
  const out = foldToolEvents(open, toolEventsFromLines(resLineWithResult('nope', toolUseResult)));
  assert.deepEqual(out, []);
});

// ---- mcpEventsFromLines / foldMcpEvents (docs/done_docs/DONE_MCP_DEBUGGER_PLAN.md safe half) --

/** User line closing one MCP tool call with a specific result payload and
 *  error flag - resLine() above always writes content:'ok', ok:true. */
const mcpResLine = (id, content, isError) =>
  JSON.stringify({
    timestamp: TS,
    message: {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: id, content, ...(isError ? { is_error: true } : {}) }],
    },
  });

test('mcpEventsFromLines splits an mcp__ name into server/tool, non-greedy on the first __', () => {
  const [start] = mcpEventsFromLines(useLine(['t0', 'mcp__codebase-memory-mcp__list_projects', { a: 1 }]));
  assert.deepEqual(start, {
    phase: 'start',
    id: 't0',
    server: 'codebase-memory-mcp',
    tool: 'list_projects',
    input: { a: 1 },
    at: Date.parse(TS),
  });
});

test('mcpEventsFromLines ignores a non-mcp tool_use (toolEventsFromLines already covers those)', () => {
  assert.deepEqual(mcpEventsFromLines(useLine(['t0', 'Bash'])), []);
});

test('mcpEventsFromLines emits every tool_result as an end candidate, mcp or not', () => {
  // No 'mcp__' prefilter on the whole line - a result line never repeats the
  // call's name, so this must not be gated on that substring.
  const events = mcpEventsFromLines(resLine('t0'));
  assert.deepEqual(events, [{ phase: 'end', id: 't0', at: Date.parse(TS), content: 'ok', ok: true }]);
});

test('mcpEventsFromLines reads is_error onto the end candidate', () => {
  const [end] = mcpEventsFromLines(mcpResLine('t0', 'boom', true));
  assert.equal(end.ok, false);
  assert.equal(end.content, 'boom');
});

test('foldMcpEvents pairs a start with the end that closes it, computing latency', () => {
  const open = new Map();
  const text = [useLine(['t0', 'mcp__shadcn__search_items', { q: 'button' }]), mcpResLine('t0', '{"n":3}')].join(
    '\n'
  );
  const out = foldMcpEvents(open, mcpEventsFromLines(text));
  assert.deepEqual(out, [
    { phase: 'start', id: 't0', server: 'shadcn', tool: 'search_items', input: { q: 'button' }, at: Date.parse(TS) },
    {
      phase: 'end',
      id: 't0',
      server: 'shadcn',
      tool: 'search_items',
      input: { q: 'button' },
      at: Date.parse(TS),
      ms: 0, // same fixture timestamp on both lines
      ok: true,
      content: '{"n":3}',
    },
  ]);
  assert.equal(open.size, 0);
});

test('foldMcpEvents keeps a call open ACROSS chunks (starts in one appended fragment, ends in the next)', () => {
  const open = new Map();
  foldMcpEvents(open, mcpEventsFromLines(useLine(['t0', 'mcp__x__y'])));
  assert.equal(open.size, 1);
  const closed = foldMcpEvents(open, mcpEventsFromLines(mcpResLine('t0', 'ok')));
  assert.equal(closed.length, 1);
  assert.equal(closed[0].phase, 'end');
  assert.equal(open.size, 0);
});

test('foldMcpEvents drops a tool_result that closes some other (non-MCP) tool as an orphan', () => {
  const open = new Map();
  // Bash's own tool_result never opened anything in openMcp.
  const out = foldMcpEvents(open, mcpEventsFromLines(resLine('bash-id')));
  assert.deepEqual(out, []);
});

test('foldMcpEvents drops a duplicate start (re-read of the same appended line)', () => {
  const open = new Map();
  const starts = mcpEventsFromLines(useLine(['t0', 'mcp__x__y']));
  assert.equal(foldMcpEvents(open, starts).length, 1);
  assert.equal(foldMcpEvents(open, starts).length, 0);
});

// ---- hasTurnEnd / hasUserPromptStart / isLongTurn (DONE_SOUNDS_IMPLEMENTATION_PLAN.md §3) --

const endLine = (reason) =>
  JSON.stringify({ timestamp: TS, message: { role: 'assistant', stop_reason: reason } });

const promptLine = (text) => JSON.stringify({ timestamp: TS, message: { role: 'user', content: text } });

const promptBlocksLine = (...types) =>
  JSON.stringify({
    timestamp: TS,
    message: { role: 'user', content: types.map((type) => ({ type })) },
  });

test('hasTurnEnd is false when stop_reason is tool_use (turn still has a pending tool call)', () => {
  assert.equal(hasTurnEnd(endLine('tool_use')), false);
});

test('hasTurnEnd is true for a terminal stop_reason', () => {
  assert.equal(hasTurnEnd(endLine('end_turn')), true);
});

test('hasTurnEnd is false with no stop_reason at all', () => {
  assert.equal(hasTurnEnd(useLine(['t0', 'Read'])), false);
});

test('hasTurnEnd survives a torn line mid-write', () => {
  assert.equal(hasTurnEnd('{"message":{"stop_reason":"end_'), false);
});

// ---- hasTurnEnd vs. a dropped connection ------------------------------------
// The entry Claude Code writes when a request dies mid-flight LOOKS like a
// finished turn - role assistant, stop_reason "stop_sequence" - and reading it
// as one is what used to cancel auto-proceed's pending "continue" ~1.5s after
// a drop, leaving the session stalled forever. Shape copied verbatim from a
// transcript the CLI actually wrote.

const apiErrorLine = (extra = {}) =>
  JSON.stringify({
    type: 'assistant',
    timestamp: TS,
    message: {
      model: '<synthetic>',
      role: 'assistant',
      stop_reason: 'stop_sequence',
      content: [{ type: 'text', text: 'API Error: Connection lost mid-response. The response above may be incomplete.' }],
    },
    error: 'server_error',
    isApiErrorMessage: true,
    ...extra,
  });

test('hasTurnEnd is false for the synthetic API-error entry (a drop is not a turn end)', () => {
  assert.equal(hasTurnEnd(apiErrorLine()), false);
});

test('hasTurnEnd is false for a synthetic entry even without the isApiErrorMessage flag', () => {
  assert.equal(hasTurnEnd(apiErrorLine({ isApiErrorMessage: undefined })), false);
});

test('a real turn end in the same fragment still counts alongside an error entry', () => {
  // The guard skips the error line, it does not abandon the whole fragment -
  // hasTurnEnd stays a narrow "is there a terminal stop_reason here" answer.
  const fragment = [apiErrorLine(), endLine('end_turn')].join('\n');
  assert.equal(hasTurnEnd(fragment), true);
});

test('hasApiError finds the error entry, and ignores an ordinary turn', () => {
  assert.equal(hasApiError(apiErrorLine()), true);
  assert.equal(hasApiError(endLine('end_turn')), false);
  assert.equal(hasApiError(''), false);
  assert.equal(hasApiError('{"isApiErrorMessage":tr'), false); // torn line mid-write
});

// ---- apiErrorAt: WHEN the drop happened ------------------------------------
// The renderer dates a drop against the tool events in the same fragment to
// tell "the session moved again" from "the dying turn is still flushing its
// tail" (src/renderer/modules/autoproceed.js). Read time is useless for that:
// the watcher polls every 1.5s and hands over batches spanning several seconds
// of transcript, so the timestamp has to come from the entry itself.

test('apiErrorAt reads the error entry own timestamp', () => {
  assert.equal(apiErrorAt(apiErrorLine()), Date.parse(TS));
});

test('apiErrorAt is null when there is no error entry', () => {
  assert.equal(apiErrorAt(endLine('end_turn')), null);
  assert.equal(apiErrorAt(''), null);
  assert.equal(apiErrorAt('{"isApiErrorMessage":tr'), null); // torn line mid-write
});

test('apiErrorAt takes the NEWEST entry when a fragment carries several', () => {
  // One dead request can write more than once inside a single 1.5s tick; the
  // last of them is the one the recovery has to be dated against.
  const older = apiErrorLine({ timestamp: '2026-01-01T00:00:00.000Z' });
  const newer = apiErrorLine({ timestamp: '2026-01-01T00:00:05.000Z' });
  assert.equal(apiErrorAt([newer, older].join('\n')), Date.parse('2026-01-01T00:00:05.000Z'));
});

test('apiErrorAt is null for an error entry with an unusable timestamp', () => {
  // hasApiError must still call it a drop - the two are kept separate so a
  // missing timestamp costs precision, never the recovery itself.
  const undated = apiErrorLine({ timestamp: 'not-a-date' });
  assert.equal(apiErrorAt(undated), null);
  assert.equal(hasApiError(undated), true);
});

// ---- hasCompletedTurn: the actual "waited 20 minutes" regression ------------
// A drop does NOT just append the error entry. The CLI first flushes whatever
// of the response it had, stamped with an ordinary terminal stop_reason -
// "end_turn", often over nothing but a thinking block - and appends the error
// entry immediately after. 90% of the 242 real drops in the transcripts on
// this machine look like this, and half of them land in one 1.5s watcher tick.
//
// So hasTurnEnd() alone reports a finished turn for a session that just died:
// autoproceed.js cancels the "continue" it armed, and since a stalled session
// prints nothing more, nothing ever re-arms it. hasCompletedTurn is the
// predicate the watcher actually reports turn ends from.

const truncatedFlush = () =>
  JSON.stringify({
    type: 'assistant',
    timestamp: TS,
    message: {
      model: 'claude-opus-5',
      role: 'assistant',
      stop_reason: 'end_turn',
      content: [{ type: 'thinking', thinking: 'half a thought' }],
    },
  });

test('hasCompletedTurn is false for a turn that only ended because the request died', () => {
  const dyingTurn = [truncatedFlush(), apiErrorLine()].join('\n');
  assert.equal(hasTurnEnd(dyingTurn), true, 'the flush really does look like a turn end');
  assert.equal(hasCompletedTurn(dyingTurn), false, 'but the error entry invalidates it');
});

test('hasCompletedTurn is true for an ordinary finished turn', () => {
  assert.equal(hasCompletedTurn(endLine('end_turn')), true);
});

test('hasCompletedTurn is false while a tool call is still pending', () => {
  assert.equal(hasCompletedTurn(endLine('tool_use')), false);
});

test('a recovery arriving in a later, error-free fragment reports normally', () => {
  // The drop and the recovery are separate watcher ticks: only the fragment
  // carrying the error entry is suppressed, not everything after it.
  assert.equal(hasCompletedTurn([truncatedFlush(), apiErrorLine()].join('\n')), false);
  assert.equal(hasCompletedTurn(endLine('end_turn')), true);
});

test('hasUserPromptStart is true for a plain string prompt', () => {
  assert.equal(hasUserPromptStart(promptLine('fix the bug')), true);
});

test('hasUserPromptStart is true for a text content block', () => {
  assert.equal(hasUserPromptStart(promptBlocksLine('text')), true);
});

test('hasUserPromptStart is false for a tool_result-only user line (CLI re-injecting tool output)', () => {
  assert.equal(hasUserPromptStart(resLine('t0')), false);
});

test('hasUserPromptStart is true when real text is mixed with a tool_result in one content array', () => {
  const line = JSON.stringify({
    timestamp: TS,
    message: {
      role: 'user',
      content: [
        { type: 'tool_result', tool_use_id: 't0', content: 'ok' },
        { type: 'text', text: 'also do X' },
      ],
    },
  });
  assert.equal(hasUserPromptStart(line), true);
});

test('hasUserPromptStart is false for a blank string prompt', () => {
  assert.equal(hasUserPromptStart(promptLine('   ')), false);
});

// The CLI writes these when Esc stops a turn. Read as a new turn, LunaCore's own
// reserve stop looked like fresh work and the tab got a second Esc.
test('hasUserPromptStart is false for the interrupt entry an Esc leaves behind', () => {
  for (const text of ['[Request interrupted by user]', '[Request interrupted by user for tool use]']) {
    const blocks = JSON.stringify({ timestamp: TS, message: { role: 'user', content: [{ type: 'text', text }] } });
    assert.equal(hasUserPromptStart(blocks), false, text);
    assert.equal(hasUserPromptStart(promptLine(text)), false, text);
  }
});

// /usage, /rate-limit-options and the like answer from the CLI itself, no turn
// runs. Read as a turn, one of them ended a tab's wait for the limit reset.
test('hasUserPromptStart is false for a built-in slash command and its output', () => {
  const entries = [
    '<local-command-caveat>Caveat: The messages below were generated by the user</local-command-caveat>',
    '<command-name>/rate-limit-options</command-name>\n<command-message>rate-limit-options</command-message>\n<command-args></command-args>',
    '<local-command-stdout>Claude Code will continue automatically at 5:50am</local-command-stdout>',
  ];
  for (const text of entries) assert.equal(hasUserPromptStart(promptLine(text)), false, text);
  assert.equal(hasUserPromptStart(entries.map(promptLine).join('\n')), false);
});

test('hasUserPromptStart is true for a skill command, which does start a turn', () => {
  assert.equal(hasUserPromptStart(promptLine('<command-message>ecc:plan</command-message>\n<command-name>/ecc:plan</command-name>')), true);
});

test('hasUserPromptStart is true for a prompt that only quotes the interrupt text', () => {
  assert.equal(hasUserPromptStart(promptLine('why does it say [Request interrupted by user]?')), true);
});

test('hasUserPromptStart is true for a real prompt after an interrupt entry in one fragment', () => {
  const fragment = `${promptLine('[Request interrupted by user]')}\n${promptLine('go on')}`;
  assert.equal(hasUserPromptStart(fragment), true);
});

test('hasUserPromptStart is false for an assistant line', () => {
  assert.equal(hasUserPromptStart(useLine(['t0', 'Read'])), false);
});

test('isLongTurn is false with no observed start (unknown duration)', () => {
  assert.equal(isLongTurn(0, Date.now(), 10), false);
});

test('isLongTurn is false when the turn ran under the threshold', () => {
  const start = 1_000_000;
  assert.equal(isLongTurn(start, start + 5 * 60000, 10), false);
});

test('isLongTurn is true when the turn ran at/over the threshold', () => {
  const start = 1_000_000;
  assert.equal(isLongTurn(start, start + 10 * 60000, 10), true);
});

test('isLongTurn treats a 0-minute threshold as "announce every turn"', () => {
  const start = 1_000_000;
  assert.equal(isLongTurn(start, start + 1, 0), true);
});

test('isLongTurn is false if endedAt is before startedAt (clock oddity)', () => {
  assert.equal(isLongTurn(2000, 1000, 10), false);
});

// ---- usage-limit wall vs dropped request ------------------------------------

const MORNING = new Date(2026, 9, 5, 9, 0).getTime();

function limitEntry(text, extra = {}) {
  return JSON.stringify({
    type: 'assistant',
    isApiErrorMessage: true,
    message: { model: '<synthetic>', content: [{ type: 'text', text }] },
    ...extra,
  });
}

test('a 429 limit entry is a usage limit with its reset time, not a drop', () => {
  const line = limitEntry("You've hit your session limit · resets 12:10pm (Europe/Warsaw)", { apiErrorStatus: 429 });
  assert.deepEqual(usageLimitFrom(line, MORNING), { resetsAt: new Date(2026, 9, 5, 12, 10).getTime() });
});

test('limit wording alone is enough when the status is missing', () => {
  const line = limitEntry("You've hit your weekly limit · resets Oct 9, 5am");
  assert.deepEqual(usageLimitFrom(line, MORNING), { resetsAt: new Date(2026, 9, 9, 5, 0).getTime() });
});

test('an ordinary connection error is not a usage limit', () => {
  assert.equal(usageLimitFrom(limitEntry('API Error: Connection error'), MORNING), null);
});

test('a limit with no reset time is still a limit', () => {
  assert.deepEqual(usageLimitFrom(limitEntry('Usage limit reached', { apiErrorStatus: 429 }), MORNING), { resetsAt: null });
});

test('a bare reset clock time already past today means tomorrow', () => {
  assert.equal(parseResetAt('resets 5am', MORNING), new Date(2026, 9, 6, 5, 0).getTime());
});

test('12am and 12pm parse as midnight and noon', () => {
  assert.equal(parseResetAt('resets 12pm', MORNING), new Date(2026, 9, 5, 12, 0).getTime());
  assert.equal(parseResetAt('resets 12am', MORNING), new Date(2026, 9, 6, 0, 0).getTime());
});

// ---- transcript dispatch: Claude tabs keep their reader, agy tabs get agy's --------

const { transcriptKindFor, conversationIdFromCommand } = require('../src/agytranscript');

test('transcriptKindFor keeps the Claude rule exactly: a claude command or a bare shell', () => {
  for (const cmd of ['claude', 'claude --model opus', 'C:\\Users\\me\\.local\\bin\\claude.exe -c', '', null, undefined]) {
    assert.equal(transcriptKindFor(cmd), 'claude', String(cmd));
  }
});

test('transcriptKindFor sends an agy tab to the agy reader, in every spelling', () => {
  for (const cmd of ['agy', 'agy --continue', 'AGY.EXE -i "hi"', 'C:\\Users\\me\\AppData\\Local\\agy\\bin\\agy.exe', '"agy.cmd" --mode accept-edits']) {
    assert.equal(transcriptKindFor(cmd), 'agy', cmd);
  }
});

test('transcriptKindFor gives other agent CLIs no reader at all', () => {
  for (const cmd of ['codex', 'gemini --yolo', 'pwsh', 'agyx', 'claude-code']) {
    assert.equal(transcriptKindFor(cmd), null, cmd);
  }
});

test('conversationIdFromCommand reads an agy resume id in both flag forms', () => {
  const id = '38b6ac70-2dba-438b-afaf-8354bb8230db';
  assert.equal(conversationIdFromCommand(`agy --conversation=${id}`), id);
  assert.equal(conversationIdFromCommand(`agy --conversation ${id.toUpperCase()} -i "go"`), id);
  assert.equal(conversationIdFromCommand(`agy --conversation="${id}"`), id);
  assert.equal(conversationIdFromCommand('agy --continue'), null);
  assert.equal(conversationIdFromCommand('agy --conversation=not-a-uuid'), null);
  assert.equal(conversationIdFromCommand(`agy --conversationx=${id}`), null);
  assert.equal(conversationIdFromCommand(undefined), null);
});

// ---- Live Work Map: tool names, errors, hook refusals and the Skill tool ------

/** User line closing ONE tool call with an error result; `extra` lands on the entry itself. */
const errLine = (id, content, extra = {}) =>
  JSON.stringify({
    timestamp: TS,
    ...extra,
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, is_error: true, content }] },
  });

test('toolEventsFromLines names the tool on every start event', () => {
  const events = toolEventsFromLines(useLine(['t0', 'PowerShell'], ['t1', 'Read']));
  assert.deepEqual(events.map((e) => [e.tile, e.toolName]), [['Shell', 'PowerShell'], ['Read', 'Read']]);
});

test('the Skill tool starts and ends with an empty tile, so no Skill Tracker tile lights', () => {
  const text = [useLine(['s0', 'Skill', { skill: 'ecc:plan' }]), resLine('s0')].join('\n');
  const events = toolEventsFromLines(text);
  assert.deepEqual(events.map((e) => [e.phase, e.tile, e.toolName]), [['start', '', 'Skill'], ['end', undefined, undefined]]);
  assert.equal(events[0].detail, 'ecc:plan');
  const folded = foldToolEvents(new Map(), events);
  assert.deepEqual(folded.map((e) => [e.phase, e.tile, e.toolName]), [['start', '', 'Skill'], ['end', '', 'Skill']]);
  // The tile counter ignores it, alone or beside a real tool.
  assert.deepEqual(toolsFromLines(useLine(['s0', 'Skill'])), []);
  assert.deepEqual(toolsFromLines(useLine(['s0', 'Skill'], ['t1', 'Edit'])), ['Edit']);
});

test('an end carries isError false for a clean result and no error fields', () => {
  const [, end] = toolEventsFromLines([useLine(['t0', 'Read']), resLine('t0')].join('\n'));
  assert.equal(end.isError, false);
  assert.equal('toolDenialKind' in end, false);
  assert.equal('error' in end, false);
});

test('an error result carries isError and a short error prefix', () => {
  const [, end] = toolEventsFromLines([useLine(['t0', 'Bash']), errLine('t0', 'Exit code 1\nboom')].join('\n'));
  assert.equal(end.isError, true);
  assert.equal(end.error, 'Exit code 1 boom');
});

test('a hook refusal carries its toolDenialKind and the PreToolUse prefix, through the fold', () => {
  const text = [
    useLine(['t0', 'Edit', { file_path: 'C:/repo/a.js' }]),
    errLine('t0', [{ type: 'text', text: 'PreToolUse:Edit hook error: [gate] present the facts first' }], { toolDenialKind: 'hook' }),
  ].join('\n');
  const [, end] = foldToolEvents(new Map(), toolEventsFromLines(text));
  assert.equal(end.isError, true);
  assert.equal(end.toolDenialKind, 'hook');
  assert.ok(end.error.startsWith('PreToolUse:Edit hook error:'));
  assert.equal(end.toolName, 'Edit');
});

test('the error prefix is at most 160 characters and scrubbed of secrets', () => {
  // Assembled at run time: a secret-shaped literal must never sit in the source.
  const secret = ['gh', 'p_'].join('') + 'Ab1'.repeat(14);
  const long = `Failed with ${secret} ${'x'.repeat(400)}`;
  const [, end] = toolEventsFromLines([useLine(['t0', 'Bash']), errLine('t0', long)].join('\n'));
  assert.ok(end.error.length <= 160, String(end.error.length));
  assert.ok(!end.error.includes(secret));
  assert.ok(end.error.startsWith('Failed with'));
});
