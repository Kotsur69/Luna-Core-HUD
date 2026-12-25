// ============================================================================
// LunaCore - Passive Observer (Phase 3)
// ----------------------------------------------------------------------------
// Pure, passive metrics extraction. ZERO extra tokens:
//   * detectTools()          - detects tool names in raw PTY stdout
//                              (strip ANSI + match against known tools).
//   * TranscriptWatcher      - tails Claude Code's JSONL transcript file and
//                              computes real context-window usage from the usage field.
//
// Nothing here writes to `claude` or modifies its input - it only reads.
// ============================================================================

'use strict';

const fs = require('fs');
const path = require('path');
const {
  PROJECTS_DIR,
  SESSIONS_DIR,
  encodeProjectDir,
  projectTranscriptsDir,
  claudeProjectsDir,
  claudeSessionsDir,
} = require('./observerPaths');
const { completeLines, READ_CHUNK_BYTES } = require('./transcriptRead');
const { runInSlices } = require('./slices');
// Model knowledge: the real context window + a short label for the tile.
const { contextLimitFor, modelLabel, DEFAULT_CONTEXT_LIMIT } = require('./models');
// Price table for session cost estimation (B4). Reads only from config/, no network.
const { loadRates, rateFor, estimateCost } = require('./rates');
// Diff-stat extraction for the Active-Files Heatmap (DONE_ACTIVE_FILES_HEATMAP_PLAN.md).
const { fileStatFromEntry, estimateTokens } = require('./filestat');
// A short sanitized `detail` on tool start events (shell summary, agent type, search pattern).
const { claudeToolDetail, errorPrefix } = require('./tooldetail');
const { isAuthFailure } = require('./claudeauthfail');

// ---- 1. Tool detection from stdout -----------------------------------------

// ANSI/VT sequences: CSI (\x1b[...X), OSC (\x1b]...BEL/ST), and simple \x1b(B etc.
// We strip them so the tool regex works against clean TUI text.
const ANSI_RE =
  /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[()][0-9A-Za-z]|[\x00-\x08\x0b\x0c\x0e-\x1f]/g;

/**
 * Known Claude Code tools. In the TUI a call renders as "Name(args)".
 * Key = the tile label in the Skill Tracker (data-skill in index.html).
 * Value = a regex alternation of names that map to this tile.
 */
const TOOL_TILES = {
  Read: ['Read'],
  Edit: ['Edit', 'MultiEdit', 'NotebookEdit'],
  Write: ['Write'],
  // "Shell", not "Bash": on Windows the CLI reaches for the PowerShell tool for
  // most shell work. Counted across recent transcripts on this machine it was
  // PowerShell 49 vs Bash 19 - and PowerShell mapped to no tile at all, so the
  // shell tile simply never lit. One tile covers both; the label follows.
  Shell: ['Bash', 'BashOutput', 'KillShell', 'PowerShell'],
  Grep: ['Grep'],
  Glob: ['Glob'],
  Web: ['WebFetch', 'WebSearch'],
  Task: ['Task', 'Agent'],
};

// Reverse map: tool name -> tile. Plus a single regex for all of them.
const TOOL_TO_TILE = new Map();
for (const [tile, names] of Object.entries(TOOL_TILES)) {
  for (const n of names) TOOL_TO_TILE.set(n, tile);
}
const ALL_TOOL_NAMES = [...TOOL_TO_TILE.keys()];
// Matches "Name(" - the shape Claude Code writes an active tool as in the stream.
const TOOL_RE = new RegExp('\\b(' + ALL_TOOL_NAMES.join('|') + ')\\(', 'g');

/**
 * Returns the list of tiles that should light up for a given stdout chunk.
 * @param {string} raw raw data from ptyProcess.onData
 * @returns {string[]} unique tile labels (e.g. ["Shell", "Read"])
 */
function detectTools(raw) {
  if (!raw) return [];
  const clean = String(raw).replace(ANSI_RE, '');
  const tiles = new Set();
  let m;
  TOOL_RE.lastIndex = 0;
  while ((m = TOOL_RE.exec(clean)) !== null) {
    const tile = TOOL_TO_TILE.get(m[1]);
    if (tile) tiles.add(tile);
  }
  return [...tiles];
}

/**
 * Detects whether a raw stdout fragment contains an approval prompt (Claude
 * Code's y/n TUI). A heuristic over LITERAL substrings from
 * config/sound-triggers.json - see src/soundTriggers.js and
 * DONE_SOUNDS_IMPLEMENTATION_PLAN.md §3. Deliberately version-fragile: the TUI text
 * can change between CLI releases, which is why it is data (config), not a
 * constant in code.
 *
 * Whitespace on both sides is collapsed to single spaces before matching. The
 * TUI hard-wraps a long line at the viewport edge, so "API Error: Connection
 * lost mid-response" can reach us as two lines plus indentation, which a raw
 * includes() misses. Collapsing is what makes the match survive a reflow -
 * without it the same error is detected at one window width and not at
 * another, which is half of why auto-proceed only fired "sometimes".
 * @param {string} raw raw data from ptyProcess.onData
 * @param {string[]} patterns literal substrings, case-sensitive
 * @returns {boolean}
 */
function detectApprovalPrompt(raw, patterns) {
  if (!raw || !Array.isArray(patterns) || patterns.length === 0) return false;
  const clean = collapseWhitespace(String(raw).replace(ANSI_RE, ''));
  return patterns.some(
    (p) => typeof p === 'string' && p && clean.includes(collapseWhitespace(p)),
  );
}

/** Every run of whitespace (newlines and TUI padding included) -> one space. */
function collapseWhitespace(text) {
  return text.replace(/\s+/g, ' ');
}

/**
 * Edge detection over the trigger categories: which of them have just
 * APPEARED in this session's scan window, as opposed to merely still being in
 * it.
 *
 * This is the difference between an event and a state, and getting it wrong is
 * what made auto-proceed feel haunted. detectApprovalPrompt answers "is this
 * text on screen right now", and the TUI repaints its whole viewport on every
 * frame, so a single dropped connection kept re-announcing itself for as long
 * as the error line stayed in the 512-char window - long after the session had
 * recovered and was happily working again. Two things fell out of that:
 *
 *  - The renderer's silence windows (45s) eventually lapse while the ghost is
 *    still firing, so a healthy terminal gets a "continue" typed into it. That
 *    is the "it landed in the wrong window" report; the write was aimed
 *    correctly, the SIGNAL was the lie.
 *  - Every ghost burns one of that session's 3 retries, so the tab that really
 *    is stuck can find its budget already spent and sit there forever.
 *
 * The approval-prompt scan in main.js has had this guard from the start
 * (`session.approvalShowing`); this is the same idea, generalized so the
 * usage-limit and connection-error categories stop being the exception. A
 * category re-arms when its text leaves the window, i.e. when the session has
 * produced enough new output to scroll it away - which is exactly the evidence
 * that the next occurrence is a new one.
 *
 * Pure, and returns a fresh state map rather than mutating the caller's, so
 * the whole thing is pinnable without a PTY. `showing` for an unknown category
 * reads as false, so a new entry in config/sound-triggers.json needs no
 * migration.
 *
 * @param {string} scan tail + chunk, the same window detectApprovalPrompt sees
 * @param {Record<string, string[]>} categories from config/sound-triggers.json
 * @param {Record<string, boolean>} showing previous per-category presence
 * @returns {{ fire: string[], showing: Record<string, boolean> }}
 */
function detectSignalEdges(scan, categories, showing) {
  const prev = showing && typeof showing === 'object' ? showing : {};
  const next = {};
  const fire = [];
  if (!categories || typeof categories !== 'object') return { fire, showing: next };
  for (const [name, patterns] of Object.entries(categories)) {
    const present = detectApprovalPrompt(scan, patterns);
    if (present && prev[name] !== true) fire.push(name);
    next[name] = present;
  }
  return { fire, showing: next };
}

// ---- 2. Tailing the JSONL transcript (real tokens) -------------------------

// Default context window. No longer a hard constant used for computation -
// the real limit is determined by models.contextLimitFor() from the model in
// the transcript and the observed usage. Kept as a default value/export.
const CONTEXT_LIMIT = DEFAULT_CONTEXT_LIMIT;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Parses one CLI state file; null when missing, unreadable or malformed. */
function readCliState(file) {
  try {
    const state = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!state || typeof state.sessionId !== 'string' || !UUID_RE.test(state.sessionId)) return null;
    return { sessionId: state.sessionId, procStart: String(state.procStart ?? '') };
  } catch {
    return null;
  }
}

/**
 * Finds the state file of the CLI process currently on `sessionId`.
 * @returns {{file:string, procStart:string}|null}
 */
function findCliState(sessionId, dir) {
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return null;
  }
  for (const name of names) {
    if (!/^\d+\.json$/.test(name)) continue;
    const file = path.join(dir, name);
    const state = readCliState(file);
    if (state && state.sessionId === sessionId) return { file, procStart: state.procStart };
  }
  return null;
}

// How many bytes from the end of the file we read while looking for the last usage entry.
const TAIL_BYTES = 128 * 1024;

/**
 * Transcript files already claimed by live watchers.
 *
 * The transcript directory is keyed by FOLDER, and the file by SESSION - so
 * two tabs open on the same repo see the same directory holding two files.
 * Without a reservation both would pick the "newest one" and show the same
 * session. All watchers live in the same main process, so a plain Set is
 * enough as a registry: each file can have only one owner.
 */
const claimedTranscripts = new Set();

/** Returns [{ full, mtimeMs, birthMs }] for the .jsonl files in a directory. */
function listJsonl(dir) {
  let files;
  try {
    files = fs.readdirSync(dir);
  } catch {
    return []; // the session directory does not exist yet
  }
  const out = [];
  for (const file of files) {
    if (!file.endsWith('.jsonl')) continue;
    const full = path.join(dir, file);
    try {
      const st = fs.statSync(full);
      out.push({ full, mtimeMs: st.mtimeMs, birthMs: st.birthtimeMs || st.ctimeMs });
    } catch {
      /* file vanished between readdir and stat - ignore */
    }
  }
  return out;
}

/** Finds the newest .jsonl file across the ~/.claude/projects tree. */
function findNewestTranscript(projectsDir = PROJECTS_DIR) {
  let newest = null;
  let newestMtime = 0;
  let projectDirs;
  try {
    projectDirs = fs.readdirSync(projectsDir, { withFileTypes: true });
  } catch {
    return null; // directory does not exist yet
  }
  for (const dirent of projectDirs) {
    if (!dirent.isDirectory()) continue;
    const dir = path.join(projectsDir, dirent.name);
    let files;
    try {
      files = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const file of files) {
      if (!file.endsWith('.jsonl')) continue;
      const full = path.join(dir, file);
      try {
        const st = fs.statSync(full);
        if (st.mtimeMs > newestMtime) {
          newestMtime = st.mtimeMs;
          newest = full;
        }
      } catch {
        /* file vanished between readdir and stat - ignore */
      }
    }
  }
  return newest;
}

/**
 * Reads the tail of a file and returns the latest sample: { usage, model } (or null).
 * The model is taken from the same line as usage - one parse, two payoffs:
 * the real context window (B2) and the model badge (B3).
 */
function readLatestSample(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    const start = Math.max(0, size - TAIL_BYTES);
    const length = size - start;
    if (length <= 0) return null;
    const buf = Buffer.alloc(length);
    fs.readSync(fd, buf, 0, length, start);
    const text = buf.toString('utf8');
    const lines = text.split('\n');
    // Walk from the end - we want the most recent entry that carries usage.
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i].trim();
      if (!line || !line.includes('"usage"')) continue;
      try {
        const obj = JSON.parse(line);
        const message = obj && obj.message;
        const usage = message && message.usage;
        if (usage && typeof usage.input_tokens === 'number') {
          return { usage, model: typeof message.model === 'string' ? message.model : '' };
        }
      } catch {
        /* incomplete/corrupt line (e.g. a truncated write) - keep trying */
      }
    }
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
  return null;
}

/**
 * Sums token usage from a JSONL fragment, bucketed BY MODEL (B4).
 *
 * Why separate from readLatestSample: the context bar needs the LAST entry (the
 * current composition of the window), while cost needs the SUM over the whole
 * session. Two different numbers from one file - confusing them would shrink the
 * cost down to a single turn.
 *
 * Why per model: switching with `/model` mid-session is normal, and the session
 * then holds turns billed at different rates. Pricing one cumulative total at
 * the LAST seen model's rate re-prices history on every switch - the displayed
 * cost would visibly DROP going Opus -> Sonnet, which is nonsense: spent money
 * does not come back.
 *
 * Pure function: text -> counters, so it is testable without touching disk.
 * @param {string} text fragment of the JSONL file (whole lines)
 * @returns {Map<string, {input:number,output:number,cacheRead:number,cacheWrite:number}>}
 */
function sumUsageByModel(text) {
  const byModel = new Map();
  for (const raw of String(text || '').split('\n')) {
    const line = raw.trim();
    if (!line || !line.includes('"usage"')) continue;
    try {
      const obj = JSON.parse(line);
      const message = obj && obj.message;
      const usage = message && message.usage;
      if (!usage) continue;
      const model = typeof message.model === 'string' ? message.model : '';
      let totals = byModel.get(model);
      if (!totals) {
        totals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
        byModel.set(model, totals);
      }
      totals.input += usage.input_tokens || 0;
      totals.output += usage.output_tokens || 0;
      totals.cacheRead += usage.cache_read_input_tokens || 0;
      totals.cacheWrite += usage.cache_creation_input_tokens || 0;
    } catch {
      /* incomplete/corrupt line - skip */
    }
  }
  return byModel;
}

/**
 * Extracts Skill Tracker tiles from `tool_use` entries in a JSONL fragment.
 *
 * Why not stdout: detectTools() scrapes the TUI for the literal "Name(" shape,
 * which ties us to how Claude Code happens to render a tool call this release -
 * change the rendering and the tiles silently stop lighting. The transcript
 * carries the same fact as structured data (`message.content[].type ===
 * "tool_use"`, with `name`), so we read that instead and keep the stdout scan
 * only as a backstop.
 *
 * Unknown names (MCP tools like `mcp__server__thing`) map to no tile and are
 * skipped - the tracker shows the built-in tools it has tiles for.
 * @param {string} text fragment of the JSONL file (whole lines)
 * @returns {string[]} unique tile labels
 */
function toolsFromLines(text) {
  const tiles = new Set();
  for (const ev of toolEventsFromLines(text)) {
    // A tile-less start (the Skill tool: Live Work Map only) lights no tile.
    if (ev.phase === 'start' && ev.tile) tiles.add(ev.tile);
  }
  return [...tiles];
}

/** A built-in tool with no Skill Tracker tile whose lifecycle the Live Work Map still wants. */
const WORKMAP_ONLY_TOOL = 'Skill';

/**
 * What a tool_result says about a failure, for the end event: `isError`
 * always, and only when set the entry's `toolDenialKind` (a hook refusal is
 * written with one) and a short secret-scrubbed prefix of the message.
 * @param {object} part the tool_result block
 * @param {object} entry the whole transcript line
 * @returns {{isError:boolean, toolDenialKind?:string, error?:string}}
 */
function errorFields(part, entry) {
  const isError = Boolean(part.is_error);
  const kind = entry && typeof entry.toolDenialKind === 'string' ? entry.toolDenialKind : '';
  const error = isError ? errorPrefix(part.content) : '';
  return { isError, ...(kind ? { toolDenialKind: kind } : {}), ...(error ? { error } : {}) };
}

/**
 * Extracts the tool LIFECYCLE from a JSONL fragment (B8).
 *
 * The tiles above answer "which tool ran". They cannot answer "is it still
 * running", which is why a two-minute Bash used to look exactly like an instant
 * Read. The transcript does carry the missing half: a `tool_use` block has an
 * `id`, and the tool_result that closes it - in a later user message - carries
 * the same value as `tool_use_id`. Pairing them gives a real start and a real
 * end, still purely by reading, so this stays Passive Observer.
 *
 * A `tool_result` does NOT repeat the tool's name, so an end event has no tile
 * of its own; foldToolEvents() resolves it from the id that opened it.
 *
 * Also carries file identity + diff stats for the Active-Files Heatmap
 * (DONE_ACTIVE_FILES_HEATMAP_PLAN.md §3.2): a start event's `file` comes from the
 * tool's own `input.file_path` (the documented tool schema); an end event's
 * `added`/`removed` come from the entry's top-level `toolUseResult` (an
 * undocumented CLI artefact - see plan §12/R4), read via fileStatFromEntry()
 * ONLY when the entry holds exactly one tool_result block, since that is the
 * only case where the single top-level `toolUseResult` is unambiguously
 * attributable to it (plan §2.5). Ambiguous or resultless entries still emit
 * their end event, just with file:'' and added/removed:0 - a dim row, not a
 * missing one.
 *
 * @param {string} text fragment of the JSONL file (whole lines)
 * @returns {{phase:'start'|'end', id:string, tile?:string, at:number|null, file:string, added?:number, removed?:number}[]}
 *   events in file order
 */
function toolEventsFromLines(text) {
  const events = [];
  for (const raw of String(text || '').split('\n')) {
    const line = raw.trim();
    // Cheap pre-filter: most transcript lines carry neither shape.
    if (!line || (!line.includes('"tool_use"') && !line.includes('"tool_result"'))) continue;
    try {
      const obj = JSON.parse(line);
      const content = obj && obj.message && obj.message.content;
      if (!Array.isArray(content)) continue;
      // Wall-clock from the entry itself, not from when we happened to read it:
      // the watcher polls every 1.5 s, so read time is far too coarse to time a
      // tool with.
      const at = Date.parse(obj.timestamp) || null;
      const resultCount = content.reduce((n, p) => n + (p && p.type === 'tool_result' ? 1 : 0), 0);
      const stat = resultCount === 1 ? fileStatFromEntry(obj.toolUseResult) : null;
      for (const part of content) {
        if (!part) continue;
        if (part.type === 'tool_use' && typeof part.id === 'string') {
          // The Skill tool has no Skill Tracker tile: it is forwarded with an
          // empty tile for the Live Work Map, and the tile consumers (the
          // tracker, toolsFromLines) skip an event whose tile is empty.
          const tile = TOOL_TO_TILE.get(part.name) || (part.name === WORKMAP_ONLY_TOOL ? '' : undefined);
          // No tile (an MCP tool, say) means nothing to light - and skipping the
          // start means its end is later ignored as an orphan, which is correct.
          if (tile !== undefined) {
            const file = part.input && typeof part.input.file_path === 'string' ? part.input.file_path : '';
            // At most 80 characters, scrubbed of secrets (src/tooldetail.js); none for most tools.
            const detail = claudeToolDetail(part.name, part.input);
            const start = { phase: 'start', id: part.id, tile, toolName: part.name, at, file };
            events.push(detail ? { ...start, detail } : start);
          }
        } else if (part.type === 'tool_result' && typeof part.tool_use_id === 'string') {
          events.push({
            phase: 'end',
            id: part.tool_use_id,
            at,
            ...errorFields(part, obj),
            file: stat ? stat.file : '',
            added: stat ? stat.added : 0,
            removed: stat ? stat.removed : 0,
            // What this call put into the context window - non-zero only for a
            // Read. See the per-file weight note in src/filestat.js.
            //
            // The token ESTIMATE is made here rather than in the renderer so the
            // chars-per-token ratio has exactly one home. The renderer only ever
            // sums what it is given; it never re-derives the number, which is
            // how two parts of one HUD end up disagreeing about it.
            contextChars: stat ? stat.contextChars || 0 : 0,
            contextTokens: stat ? estimateTokens(stat.contextChars || 0, stat.file) : 0,
          });
        }
      }
    } catch {
      /* incomplete/corrupt line - skip */
    }
  }
  return events;
}

/**
 * Folds raw events into the set of tools currently in flight and returns the
 * transitions worth sending to the renderer.
 *
 * `open` is the caller's id -> tile map and IS mutated: it has to survive across
 * ticks, because a tool routinely starts in one appended chunk and ends in
 * another. Duplicate starts, and ends for ids we never saw open, are dropped -
 * so the renderer only ever receives balanced pairs.
 *
 * `open`'s value is `{tile, file}`, not a bare tile string, so the file
 * identity survives the same cross-chunk gap the tile already does - the
 * file path is the identical "the end doesn't repeat what the start said"
 * problem the tile has, so it belongs here rather than in a per-widget join
 * map in the renderer (DONE_ACTIVE_FILES_HEATMAP_PLAN.md §3.2). The diff stat
 * itself (`added`/`removed`) is NOT joined through `open` - it travels on
 * the end event directly, straight from toolEventsFromLines().
 *
 * @param {Map<string,{tile:string, file:string, toolName?:string}>} open live id -> {tile, file, toolName} map, mutated in place
 * @param {{phase:string, id:string, tile?:string, at:number|null, file?:string, added?:number, removed?:number}[]} events
 * @returns {{phase:'start'|'end', id:string, tile:string, at:number|null, file:string, added?:number, removed?:number}[]}
 */
function foldToolEvents(open, events) {
  const out = [];
  for (const ev of events || []) {
    if (ev.phase === 'start') {
      if (open.has(ev.id)) continue; // already counted - re-read of the same line
      const file = ev.file || '';
      const toolName = ev.toolName || '';
      open.set(ev.id, { tile: ev.tile, file, toolName });
      const start = { phase: 'start', id: ev.id, tile: ev.tile, toolName, at: ev.at, file };
      out.push(ev.detail ? { ...start, detail: ev.detail } : start);
    } else {
      const opened = open.get(ev.id);
      if (!opened) continue; // orphan: started before we attached, or has no tile
      open.delete(ev.id);
      out.push({
        phase: 'end',
        id: ev.id,
        tile: opened.tile,
        toolName: opened.toolName || '',
        at: ev.at,
        file: opened.file,
        added: ev.added || 0,
        removed: ev.removed || 0,
        isError: ev.isError === true,
        ...(ev.toolDenialKind ? { toolDenialKind: ev.toolDenialKind } : {}),
        ...(ev.error ? { error: ev.error } : {}),
      });
    }
  }
  return out;
}

// ---- MCP call lifecycle (docs/done_docs/DONE_MCP_DEBUGGER_PLAN.md, safe half: no interception,
// no config writes - just the same transcript tailing every other Passive
// Observer here already does) -------------------------------------------------

// Non-greedy up to the first `__` - same rule mcphealth.js's NAME_RE anchors
// on, so a server name containing its own single underscores (e.g.
// `codebase-memory-mcp`, `claude_ai_Bigdata_com`) still splits correctly.
const MCP_NAME_RE = /^mcp__(.+?)__(.+)$/;

/**
 * Extracts MCP tool call lifecycle from a JSONL fragment - the same start/end
 * split as toolEventsFromLines()/foldToolEvents() (B8), but for MCP tools
 * specifically. toolEventsFromLines() skips them outright (an MCP name maps
 * to no Skill Tracker tile); this reads the same two entry shapes for the
 * server/tool/input/result payload instead of a tile.
 *
 * A tool_result entry never repeats the call's name (toolEventsFromLines'
 * own comment on this still applies), so every tool_result is emitted as an
 * end CANDIDATE regardless of what closed it, and left for foldMcpEvents() to
 * match against an open MCP call - or drop as an orphan when it closes some
 * other (non-MCP) tool instead. There is deliberately no 'mcp__' prefilter on
 * the whole line for this reason: a result line for an MCP call does not
 * itself contain that substring.
 *
 * @param {string} text fragment of the JSONL file (whole lines)
 * @returns {{phase:'start', id:string, at:number|null, server:string, tool:string, input:object}
 *         | {phase:'end', id:string, at:number|null, content:*, ok:boolean}[]}
 */
function mcpEventsFromLines(text) {
  const events = [];
  for (const raw of String(text || '').split('\n')) {
    const line = raw.trim();
    if (!line || (!line.includes('"tool_use"') && !line.includes('"tool_result"'))) continue;
    try {
      const obj = JSON.parse(line);
      const content = obj && obj.message && obj.message.content;
      if (!Array.isArray(content)) continue;
      const at = Date.parse(obj.timestamp) || null;
      for (const part of content) {
        if (!part) continue;
        if (part.type === 'tool_use' && typeof part.id === 'string' && typeof part.name === 'string') {
          const m = MCP_NAME_RE.exec(part.name);
          if (!m) continue; // not an MCP tool - toolEventsFromLines() already covers those
          events.push({ phase: 'start', id: part.id, server: m[1], tool: m[2], input: part.input || {}, at });
        } else if (part.type === 'tool_result' && typeof part.tool_use_id === 'string') {
          events.push({ phase: 'end', id: part.tool_use_id, at, content: part.content, ok: part.is_error !== true });
        }
      }
    } catch {
      /* incomplete/corrupt line - skip */
    }
  }
  return events;
}

/**
 * Folds raw mcpEventsFromLines() output into balanced start/end pairs,
 * mirroring foldToolEvents()'s open-map-spans-ticks reasoning (a call
 * routinely starts in one appended chunk and finishes in a later one), but
 * carrying MCP payload (server/tool/input on start, content/ok/latency on
 * end) instead of a tile.
 *
 * @param {Map<string,{server:string, tool:string, input:object, at:number|null}>} open mutated in place
 * @param {ReturnType<typeof mcpEventsFromLines>} events
 * @returns {object[]} balanced start/end events, in file order
 */
function foldMcpEvents(open, events) {
  const out = [];
  for (const ev of events || []) {
    if (ev.phase === 'start') {
      if (open.has(ev.id)) continue; // already counted - re-read of the same line
      open.set(ev.id, { server: ev.server, tool: ev.tool, input: ev.input, at: ev.at });
      out.push({ phase: 'start', id: ev.id, server: ev.server, tool: ev.tool, input: ev.input, at: ev.at });
    } else {
      const opened = open.get(ev.id);
      if (!opened) continue; // orphan: this tool_result closed something else, or a call from before we attached
      open.delete(ev.id);
      out.push({
        phase: 'end',
        id: ev.id,
        server: opened.server,
        tool: opened.tool,
        input: opened.input,
        at: ev.at,
        ms: ev.at && opened.at ? ev.at - opened.at : null,
        ok: ev.ok !== false,
        content: ev.content,
      });
    }
  }
  return out;
}

// ---- 3. Task-complete detection (turn start/end, DONE_SOUNDS_IMPLEMENTATION_PLAN.md §3) --

/**
 * True for the synthetic entry Claude Code writes when a request dies
 * mid-flight - "API Error: Connection lost mid-response", a timeout, a
 * 500/503/529. It is shaped like an ordinary assistant message and carries a
 * TERMINAL stop_reason ("stop_sequence"), so hasTurnEnd() below read it as a
 * finished turn: the exact opposite of what it means.
 *
 * That misread is what killed auto-proceed. A drop arms a "continue" on a
 * backoff timer; this entry reaches the watcher ~1.5s later (intervalMs), gets
 * reported as a turn end, and autoproceed.js cancels the
 * pending injection for a session that never recovered. The session then sits
 * idle producing no new stdout, so main.js's connectionError edge never fires
 * again and the drop is never recovered - the "armed, and nothing happens for
 * twenty minutes" case. See test/observer.test.js.
 *
 * @param {object} obj a parsed transcript line
 * @returns {boolean}
 */
function isApiErrorEntry(obj) {
  if (!obj || typeof obj !== 'object') return false;
  if (obj.isApiErrorMessage === true) return true;
  // Belt and braces: the flag is the newer of the two fields, but every
  // synthetic entry is also stamped with this model id.
  return Boolean(obj.message && obj.message.model === '<synthetic>');
}

/**
 * True if this fragment contains an assistant message whose turn is fully
 * done - `stop_reason` present and not `"tool_use"` (which means the turn
 * still has a pending tool call, control has not returned to Mati yet).
 * More reliable than regexing stdout for "is Claude done talking", and reuses
 * the same JSONL file TranscriptWatcher already tails - no new file I/O.
 * @param {string} text fragment of the JSONL file (whole lines)
 * @returns {boolean}
 */
function hasTurnEnd(text) {
  for (const raw of String(text || '').split('\n')) {
    const line = raw.trim();
    if (!line || !line.includes('"stop_reason"')) continue;
    try {
      const obj = JSON.parse(line);
      // A dropped turn is not a finished turn - see isApiErrorEntry().
      if (isApiErrorEntry(obj)) continue;
      const reason = obj && obj.message && obj.message.stop_reason;
      if (reason && reason !== 'tool_use') return true;
    } catch {
      /* incomplete line - skip */
    }
  }
  return false;
}

/**
 * Wall-clock of the LAST API-error entry in this fragment, read from the
 * entry's own `timestamp`, or null if there is none (or none carries a
 * parseable one).
 *
 * The renderer needs the drop's own time, not the time we happened to read it:
 * autoproceed.js compares it against the timestamps on tool events to tell
 * "the session moved again" from "the dying turn is still flushing its tail".
 * At read time those look identical - the watcher polls every 1.5s and can hand
 * over a batch spanning several seconds of transcript - and mistaking the
 * second for the first cancels a recovery that nothing will ever re-arm.
 *
 * @param {string} text fragment of the JSONL file (whole lines)
 * @returns {number|null} epoch ms
 */
function apiErrorAt(text) {
  let at = null;
  for (const raw of String(text || '').split('\n')) {
    const line = raw.trim();
    if (!line || (!line.includes('isApiErrorMessage') && !line.includes('<synthetic>'))) continue;
    try {
      const obj = JSON.parse(line);
      if (!isApiErrorEntry(obj)) continue;
      const t = Date.parse(obj.timestamp);
      if (Number.isFinite(t) && (at === null || t > at)) at = t;
    } catch {
      /* incomplete line - skip */
    }
  }
  return at;
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const LIMIT_TEXT = /hit your .*limit|usage limit|limit reached/i;
const RESET_TEXT = /(?:resets|continue automatically at)\s+(?:([a-z]{3})[a-z]*\s+(\d{1,2}),?\s+(?:at\s+)?)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)/i;

/**
 * Epoch ms of the reset time in a limit message ("resets 12:10pm (Europe/
 * Warsaw)", "resets Oct 9, 5am"), read as LOCAL time - the CLI prints it in
 * the machine's own zone. A bare clock time already past today means
 * tomorrow. Null when the message names no reset time.
 * @param {string} text
 * @param {number} [now] epoch ms
 * @returns {number|null}
 */
function parseResetAt(text, now = Date.now()) {
  const m = RESET_TEXT.exec(String(text || ''));
  if (!m) return null;
  let hour = Number(m[3]) % 12;
  if (m[5].toLowerCase() === 'pm') hour += 12;
  const minute = m[4] ? Number(m[4]) : 0;
  const base = new Date(now);
  const at = new Date(base.getFullYear(), base.getMonth(), base.getDate(), hour, minute, 0, 0);
  if (m[1]) {
    const month = MONTHS.indexOf(m[1].toLowerCase());
    if (month === -1) return null;
    at.setMonth(month, Number(m[2]));
    // "Jan 2" read in late December is next year's.
    if (at.getTime() < now - 24 * 60 * 60 * 1000) at.setFullYear(at.getFullYear() + 1);
  } else if (at.getTime() <= now) {
    at.setDate(at.getDate() + 1);
  }
  return at.getTime();
}

/**
 * Claude Code 2.1.339+ grace-allowance wall: when the limit hits mid-turn the
 * CLI lets the turn wrap up, then writes only this system entry ("Usage limit
 * reached · set to continue automatically at 2:50pm"). The 429 API-error entry
 * follows only on the NEXT request, so without this the tab sat on the limit
 * until someone typed. The "[Usage limit reached; a short grace allowance ...]"
 * user note before it is deliberately not a limit: the grace turn must finish.
 * @param {object} obj parsed transcript entry
 * @returns {boolean}
 */
function isLimitNoticeEntry(obj) {
  return Boolean(obj && obj.type === 'system' && obj.subtype === 'informational'
    && typeof obj.content === 'string' && LIMIT_TEXT.test(obj.content));
}

/** All the text of an entry's message content, whatever its shape. */
function entryText(obj) {
  const content = obj && obj.message && obj.message.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((part) => (part && typeof part.text === 'string' ? part.text : '')).join(' ');
}

/**
 * The usage-limit wall, if this fragment hit it. The CLI records the wall as
 * an API-error entry like a dropped request ("You've hit your session limit ·
 * resets 12:10pm", apiErrorStatus 429) - but it is NOT a drop: "continue"
 * just hits the wall again until the reset. Telling them apart is what lets
 * God Mode wait the limit out instead of burning its connection retries and
 * stalling.
 *
 * `since` (epoch ms) keeps only entries written at or after it: an entry
 * whose timestamp is older, missing or unparseable is history then. The
 * watcher's first read of a transcript uses it (see accumulate()).
 * @param {string} text fragment of the JSONL file (whole lines)
 * @param {number} [now] epoch ms
 * @param {number|null} [since] epoch ms
 * @returns {{resetsAt:number|null}|null}
 */
function usageLimitFrom(text, now = Date.now(), since = null) {
  let found = null;
  for (const raw of String(text || '').split('\n')) {
    const line = raw.trim();
    if (!line || (!line.includes('isApiErrorMessage') && !line.includes('<synthetic>') && !line.includes('"informational"'))) continue;
    try {
      const obj = JSON.parse(line);
      const notice = isLimitNoticeEntry(obj);
      if (!notice && !isApiErrorEntry(obj)) continue;
      if (Number.isFinite(since)) {
        const at = Date.parse(obj.timestamp);
        if (!Number.isFinite(at) || at < since) continue;
      }
      const body = notice ? obj.content : entryText(obj);
      if (!notice && obj.apiErrorStatus !== 429 && !LIMIT_TEXT.test(body)) continue;
      found = { resetsAt: parseResetAt(body, now) };
    } catch {
      /* incomplete line - skip */
    }
  }
  return found;
}

/**
 * True when this fragment holds a rejected-token entry (401 "OAuth access
 * token is invalid"): written like a drop, but "continue" cannot fix it - see
 * src/claudeauthfail.js. `since` works as in usageLimitFrom().
 * @param {string} text fragment of the JSONL file (whole lines)
 * @param {number|null} [since] epoch ms
 * @returns {boolean}
 */
function authFailureFrom(text, since = null) {
  for (const raw of String(text || '').split('\n')) {
    const line = raw.trim();
    if (!line || (!line.includes('isApiErrorMessage') && !line.includes('<synthetic>'))) continue;
    try {
      const obj = JSON.parse(line);
      if (!isApiErrorEntry(obj)) continue;
      if (Number.isFinite(since) && !(Date.parse(obj.timestamp) >= since)) continue;
      if (isAuthFailure(obj, entryText(obj))) return true;
    } catch {
      /* incomplete line - skip */
    }
  }
  return false;
}

/**
 * True if this fragment contains the synthetic entry the CLI writes when a
 * request dies mid-flight (isApiErrorEntry above).
 *
 * Kept separate from apiErrorAt() on purpose: an error entry whose timestamp is
 * missing or malformed must still count as a drop, and folding the two would
 * make "no usable timestamp" silently read as "no drop".
 *
 * @param {string} text fragment of the JSONL file (whole lines)
 * @returns {boolean}
 */
function hasApiError(text) {
  for (const raw of String(text || '').split('\n')) {
    const line = raw.trim();
    // Cheap pre-filter, same shape as hasTurnEnd's: only a line that could
    // possibly be an error entry is worth parsing.
    if (!line || (!line.includes('isApiErrorMessage') && !line.includes('<synthetic>'))) continue;
    try {
      if (isApiErrorEntry(JSON.parse(line))) return true;
    } catch {
      /* incomplete line - skip */
    }
  }
  return false;
}

/**
 * "This fragment contains a turn that actually FINISHED" - hasTurnEnd() minus
 * the turns that only look finished because the connection died.
 *
 * This is the distinction auto-proceed lives or dies on, and hasTurnEnd()
 * alone cannot make it. When a request dies mid-response the CLI flushes the
 * partial assistant message it had so far and stamps it with a perfectly
 * ordinary terminal stop_reason - "end_turn", usually over nothing but a
 * thinking block - and only THEN appends the API-error entry. Across the 242
 * real drops in Mati's own transcripts, 90% are preceded by exactly such an
 * entry, and half of those land in the same 1.5s watcher tick as the error.
 *
 * So the truncated stream announced a finished turn, autoproceed.js cancelled
 * the "continue" it had just armed, the session sat there dead, and - because
 * a stalled session prints nothing more - no further signal ever arrived to
 * re-arm it. That is the "armed, waited twenty minutes, nothing happened" case.
 *
 * The error entry is written last, so a fragment carrying one invalidates every
 * turn end in it. A genuine recovery arrives in a LATER fragment with no error
 * entry, and reports normally.
 *
 * @param {string} text fragment of the JSONL file (whole lines)
 * @returns {boolean}
 */
function hasCompletedTurn(text) {
  if (hasApiError(text)) return false;
  return hasTurnEnd(text);
}

/** The whole text of the entry the CLI writes when Esc stops a turn. */
const INTERRUPT_TEXT = /^\[Request interrupted by user[^\]]*\]$/;
/**
 * A built-in slash command (/usage, /effort ...) and its output: the CLI answers
 * it itself, no turn runs. A skill command starts with <command-message> and is
 * followed by its prompt, so it stays a turn start.
 */
const BUILT_IN_COMMAND = /^<(?:command-name|local-command-[a-z]+)>/;

/** Text of a `user` entry that the CLI wrote and that starts no turn. */
const startsNoTurn = (text) => typeof text === 'string'
  && (INTERRUPT_TEXT.test(text.trim()) || BUILT_IN_COMMAND.test(text.trim()));

/**
 * True if this fragment contains a genuine user-authored prompt - a
 * `role: 'user'` message whose content is NOT purely `tool_result` blocks.
 * Claude Code also writes a `role: 'user'` entry to re-inject a finished
 * tool's output (see `resLine()` in test/observer.test.js) - that is the CLI
 * talking to itself, not Mati, so it must not reset the turn-start clock the
 * long-task announcement (§11.1) times against. Nor do the entry an Esc leaves
 * behind and a built-in command start a turn (startsNoTurn).
 * @param {string} text fragment of the JSONL file (whole lines)
 * @returns {boolean}
 */
function hasUserPromptStart(text) {
  for (const raw of String(text || '').split('\n')) {
    const line = raw.trim();
    if (!line || !line.includes('"role"')) continue;
    try {
      const obj = JSON.parse(line);
      const message = obj && obj.message;
      if (!message || message.role !== 'user') continue;
      const content = message.content;
      if (typeof content === 'string' && content.trim() && !startsNoTurn(content)) return true;
      if (Array.isArray(content) && content.some((p) => p && p.type && p.type !== 'tool_result' && !startsNoTurn(p.text))) {
        return true;
      }
    } catch {
      /* incomplete line - skip */
    }
  }
  return false;
}

/**
 * Gate for the "All done" announcement (§11.1): only fire when the completed
 * turn ran at least `thresholdMinutes` - Mati does not want a chime after
 * every quick back-and-forth, only after a long one ("like 10 mins Claude
 * cogitated"). `startedAt` of 0 means no user prompt was ever observed for
 * this turn (e.g. the watcher attached mid-turn on app restart) - treated as
 * unknown duration, so it does NOT announce rather than guessing.
 * @param {number} startedAt Date.now() when hasUserPromptStart() last fired, or 0
 * @param {number} endedAt Date.now() when hasTurnEnd() fired
 * @param {number} thresholdMinutes from the soundLongTaskMinutes preference
 * @returns {boolean}
 */
function isLongTurn(startedAt, endedAt, thresholdMinutes) {
  if (!startedAt || !endedAt || endedAt < startedAt) return false;
  const minutes = typeof thresholdMinutes === 'number' && thresholdMinutes >= 0 ? thresholdMinutes : 10;
  return endedAt - startedAt >= minutes * 60000;
}

/** Aggregate across every model - the plain token counters shown in the UI. */
function sumUsageLines(text) {
  const totals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  for (const t of sumUsageByModel(text).values()) {
    totals.input += t.input;
    totals.output += t.output;
    totals.cacheRead += t.cacheRead;
    totals.cacheWrite += t.cacheWrite;
  }
  return totals;
}

// The price table is loaded once per process (the config file does not change mid-session).
let ratesCache = null;

/**
 * Estimates session cost from per-model buckets.
 *
 * Each bucket is priced with ITS OWN model's rate and the results are summed, so
 * a mid-session `/model` switch keeps the earlier turns at the price actually
 * paid for them. A model missing from the price table contributes nothing and
 * flags the result `partial` - a silently incomplete number would read as a
 * complete one.
 * @param {Map<string, object>} byModel
 * @returns {{usd:number, partial:boolean}|null} null when nothing could be priced
 */
function estimateSessionCost(byModel) {
  if (!ratesCache) ratesCache = loadRates();
  const mult = {
    cacheReadMultiplier: ratesCache.cacheReadMultiplier,
    cacheWriteMultiplier: ratesCache.cacheWriteMultiplier,
  };

  let usd = 0;
  let priced = 0;
  let unpriced = 0;
  for (const [model, totals] of byModel) {
    const rate = rateFor(model, ratesCache.rates);
    if (!rate) {
      unpriced++;
      continue;
    }
    const part = estimateCost(totals, rate, mult);
    if (part) {
      usd += part.usd;
      priced++;
    }
  }
  if (priced === 0) return null;
  return { usd, partial: unpriced > 0 };
}

/**
 * Turns a usage object into context-window metrics.
 * @param {object} usage the `usage` field from the transcript
 * @param {string} [model] model id from the same line - determines the real window
 * @param {number} [contextLimit] optional known context limit override for local models
 */
function usageToMetrics(usage, model = '', contextLimit) {
  const tokens =
    (usage.input_tokens || 0) +
    (usage.cache_read_input_tokens || 0) +
    (usage.cache_creation_input_tokens || 0);
  // Window computed from the model AND from observation - see the comment in models.js.
  // If contextLimit is a positive integer, it overrides all window inference
  // (used for local LM Studio models whose real window is loadedContext).
  const limit = contextLimitFor(model, tokens, contextLimit);
  // Clamp percent to 0..1 range
  const percent = Math.min(1, Math.max(0, tokens / limit));
  return { tokens, limit, percent, model: String(model || ''), modelLabel: modelLabel(model) };
}

// Piece size of the first read (history): it parses in a few ms, so the read
// can pause between pieces. Newer lines are read in one piece: a turn's end and
// the error entry that revokes it must be seen together (hasCompletedTurn).
const HISTORY_CHUNK_BYTES = 256 * 1024;

/**
 * Periodically checks the transcript and emits context-window metrics when
 * the file changes. Purely local, no calls to the model.
 *
 * Two modes:
 *   * with `cwd`    - looks ONLY in that working directory's transcript folder.
 *                     Required by multi-session mode: with two live tabs, "the
 *                     newest across the whole tree" would show the metrics of
 *                     whichever one last did something - someone else's numbers.
 *   * without cwd   - the old behaviour (newest across the whole tree). Also
 *                     serves as a fallback until the session directory exists:
 *                     the CLI only creates it on the first exchange, and until
 *                     then there is nothing to tail.
 */
class TranscriptWatcher {
  /**
   * @param {(metrics: {tokens:number,limit:number,percent:number}) => void} onMetrics
   * @param {{cwd?: string, intervalMs?: number, contextLimit?: number}} [options]
   */
  constructor(onMetrics, options = {}) {
    // Backward compatibility: the second argument used to be a bare interval in ms.
    const opts = typeof options === 'number' ? { intervalMs: options } : options || {};
    this.onMetrics = onMetrics;
    // Optional: called with Skill Tracker start/end events from newly appended
    // lines - never a bare tile list, the renderer needs both halves (B8).
    this.onTools = typeof opts.onTools === 'function' ? opts.onTools : null;
    // B8: tools currently in flight, id -> tile. Spans ticks by design - a tool
    // routinely starts in one appended chunk and finishes in a later one.
    this.openTools = new Map();
    // Optional: called with MCP call start/end events (docs/done_docs/DONE_MCP_DEBUGGER_PLAN.md,
    // safe half) - same shape/reasoning as onTools, for mcp__ calls specifically.
    this.onMcp = typeof opts.onMcp === 'function' ? opts.onMcp : null;
    this.openMcp = new Map();
    // Optional: called with { startedAt, endedAt } when hasTurnEnd() fires on
    // newly appended lines (§4.3/§11.1's "All done" announcement).
    this.onTurnEnd = typeof opts.onTurnEnd === 'function' ? opts.onTurnEnd : null;
    // Optional: called when a newly appended fragment carries the CLI's own
    // API-error entry - i.e. this session's request really did die, as opposed
    // to the phrase merely having been printed to the terminal by something
    // else. main.js forwards it as the connectionError signal the recovery UI
    // already listens for.
    this.onApiError = typeof opts.onApiError === 'function' ? opts.onApiError : null;
    this.onUsageLimit = typeof opts.onUsageLimit === 'function' ? opts.onUsageLimit : null;
    // A rejected token (401): not a drop, so never onApiError's "continue".
    this.onAuthFailure = typeof opts.onAuthFailure === 'function' ? opts.onAuthFailure : null;
    // Optional: called whenever hasUserPromptStart() fires on newly appended
    // lines - a genuine new turn began, ours or Mati's own typing. autoproceed.js
    // uses this as proof the injected "continue" was consumed, independent of
    // whether the resulting turn ever calls a tool: a turn that only thinks or
    // answers in plain text before dying again produces no onTools event at all,
    // and without this the module has no way to tell that drop apart from the
    // dying original request's own tail (see test/autoproceed.test.js, the
    // "cogitated 14s" case from 2026-09-14).
    this.onTurnStart = typeof opts.onTurnStart === 'function' ? opts.onTurnStart : null;
    // Wall-clock of the last genuine user prompt seen (hasUserPromptStart()).
    // 0 = none observed yet this session/tick-history, so a turn end right
    // now has an unknown duration (isLongTurn() treats that as "don't fire").
    this.turnStartedAt = 0;
    this.intervalMs = opts.intervalMs || 1500;
    this.projectsDir = opts.projectsDir || PROJECTS_DIR;
    this.scopeDir = opts.cwd
      ? projectTranscriptsDir(opts.cwd, { projectsDir: this.projectsDir })
      : null;
    // Session id we asked the CLI for via `--session-id`. The transcript is
    // named after it, so this turns file selection from a guess into a lookup.
    this.sessionUuid = opts.sessionUuid || null;
    // The CLI process behind sessionUuid ({file, procStart}), found once and
    // then re-read each tick to follow /clear - see followSessionSwitch().
    this.sessionsDir = opts.sessionsDir || SESSIONS_DIR;
    this.cliState = null;
    // Optional: known context limit override (e.g., LM Studio's loadedContext).
    // Stored as a number or updated via setContextLimit().
    this.contextLimit = typeof opts.contextLimit === 'number' ? opts.contextLimit : null;
    this.timer = null;
    this.currentFile = null;
    this.lastMtime = 0;
    // The file permanently assigned to this session (see pickFile).
    this.pinned = null;
    this.baseline = new Map();
    this.startedAt = 0;
    // B4: per-model usage for this session + how far we have already summed.
    this.byModel = new Map();
    this.totals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    this.costOffset = 0;
    this.costFile = null;
    this.readChunkBytes = opts.readChunkBytes || READ_CHUNK_BYTES;
    // What the first pass found so far, null once it is through - see accumulate().
    this.history = null;
    // The read still going on in slices ({file, run}), or null - see tick().
    this.reading = null;
    this.lastReadError = null;
  }

  /**
   * Reads ONLY what was appended since the last tick and adds it to the total.
   * Reading the whole file every 1.5 s would be wasteful over a long session,
   * and the sum is incremental anyway. The offset only ever advances to the
   * last complete "\n" - a truncated line gets picked up on the next tick.
   * @param {string} file
   */
  accumulate(file) {
    const steps = this.readSteps(file);
    while (!steps.next().done) { /* no pause: all of it in one go */ }
  }

  /**
   * accumulate() as steps: yields wherever the read may pause because there is
   * more to come. The counters are whole at every pause, so a read that is cut
   * short goes on from there the next time.
   * @param {string} file
   */
  *readSteps(file) {
    // A file change (restart / claiming a different session) = start counting from zero.
    if (file !== this.costFile) {
      this.costFile = file;
      this.costOffset = 0;
      this.totals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
      this.byModel = new Map();
      this.openTools.clear();
      this.openMcp.clear();
      this.turnStartedAt = 0;
      // The first pass over an existing file is HISTORY, not live activity: it
      // would flash every tile the session ever used. Tokens still count (the
      // spend is real); tiles do not. Set until that pass is through.
      this.history = { limit: null, authFailed: false };
    }
    let fd;
    try {
      fd = fs.openSync(file, 'r');
      const size = fs.fstatSync(fd).size;
      // File got truncated (rare, but let's not assume otherwise) - recompute from scratch.
      if (size < this.costOffset) {
        this.costOffset = 0;
        this.totals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
        this.byModel = new Map();
      }
      const chunkBytes = this.history ? Math.min(this.readChunkBytes, HISTORY_CHUNK_BYTES) : this.readChunkBytes;
      for (const { text, end } of completeLines(fd, this.costOffset, size, { chunkBytes })) {
        this.costOffset = end;
        this.addUsage(text);
        if (this.history) this.noteHistory(text);
        else this.reportLive(text);
        if (end < size) yield;
      }
      if (this.history && this.costOffset > 0) {
        const { limit, authFailed } = this.history;
        this.history = null;
        if (authFailed) this.onAuthFailure();
        else if (limit) this.onUsageLimit(limit);
      }
    } catch (err) {
      this.logReadError(file, err);
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
  }

  /** Adds a fragment's token usage to the session totals, per model. */
  addUsage(complete) {
    for (const [model, add] of sumUsageByModel(complete)) {
      let bucket = this.byModel.get(model);
      if (!bucket) {
        bucket = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
        this.byModel.set(model, bucket);
      }
      for (const key of ['input', 'output', 'cacheRead', 'cacheWrite']) {
        bucket[key] += add[key];
        this.totals[key] += add[key];
      }
    }
  }

  /**
   * A fragment of the first read: past turns, tools and MCP calls are not
   * replayed (nor parsed - tool output is most of a long transcript). Only a
   * rejected token or a limit on the very first turn counts: the CLI writes
   * the brief and the limit banner within a second, so the first read of a
   * fresh transcript already holds both - swallowed, the God Mode worker sat
   * idle on it. Only an entry written after this watcher started is live; a
   * resumed conversation's old banner (an account move) is history.
   */
  noteHistory(complete) {
    if (!(this.startedAt > 0)) return;
    if (this.onAuthFailure && authFailureFrom(complete, this.startedAt)) this.history.authFailed = true;
    if (this.onUsageLimit) this.history.limit = usageLimitFrom(complete, Date.now(), this.startedAt) || this.history.limit;
  }

  /** A newly appended fragment: everything in it just happened. */
  reportLive(complete) {
    if (this.onTools) {
      const events = foldToolEvents(this.openTools, toolEventsFromLines(complete));
      if (events.length > 0) this.onTools(events);
    }
    if (this.onMcp) {
      const mcpEvents = foldMcpEvents(this.openMcp, mcpEventsFromLines(complete));
      if (mcpEvents.length > 0) this.onMcp(mcpEvents);
    }
    if (hasUserPromptStart(complete)) {
      this.turnStartedAt = Date.now();
      if (this.onTurnStart) this.onTurnStart({ at: this.turnStartedAt });
    }
    if (this.onTurnEnd && hasCompletedTurn(complete)) {
      const startedAt = this.turnStartedAt;
      // Consumed: the NEXT end without a fresh start in between has an
      // unknown duration (isLongTurn() then correctly refuses to fire).
      this.turnStartedAt = 0;
      // `text` is the raw newly-appended fragment - §11.2's
      // ttsExtract.extractSpokenText() reads it to speak the turn aloud.
      // Passed through verbatim rather than parsed here: this watcher
      // stays a dumb signal source, the same split hasTurnEnd()/
      // isLongTurn() already use (detect here, decide at the call site).
      this.onTurnEnd({ startedAt, endedAt: Date.now(), text: complete });
    }
    // Fired LAST on purpose. onTools/onTurnEnd above are what the renderer
    // reads as "this session is alive", and a dying turn flushes both in
    // this very fragment; announcing the drop after them means that stale
    // liveness is consumed BEFORE recovery is armed, instead of cancelling
    // it a moment later.
    // `at` is the ERROR ENTRY's own timestamp, not read time: the renderer
    // compares it against tool-event timestamps from this same fragment to
    // decide whether the session moved after the drop. Date.now() is only
    // the fallback for an entry with no parseable timestamp.
    // A usage-limit wall is written as an API error too, but must not be
    // treated as a drop - see usageLimitFrom().
    const errored = hasApiError(complete);
    // Not gated on `errored`: CLI 2.1.339+ writes the wall as a system
    // notice with no API-error entry (see isLimitNoticeEntry()).
    const limit = usageLimitFrom(complete);
    if (limit && this.onUsageLimit) {
      this.onUsageLimit(limit);
    } else if (errored && authFailureFrom(complete)) {
      // Even with no listener: a rejected token must never arm "continue".
      if (this.onAuthFailure) this.onAuthFailure();
    } else if (this.onApiError && errored) {
      this.onApiError({ at: apiErrorAt(complete) ?? Date.now() });
    }
  }

  /**
   * Says once per reason that a transcript could not be read: without it the
   * tab silently loses its limit, turn-end and cost signals.
   */
  logReadError(file, err) {
    if (err && err.code === 'ENOENT') return; // vanished between the look and the read
    const reason = (err && err.message) || String(err);
    if (reason === this.lastReadError) return;
    this.lastReadError = reason;
    console.warn(`[observer] ${path.basename(file)}: read failed (${reason})`);
  }

  /**
   * A snapshot of the directory's state at session start. Everything that was
   * here already belongs to someone else's sessions - unless it starts growing
   * after our start, which means a resume (--continue) into exactly this file.
   */
  snapshotBaseline() {
    this.startedAt = Date.now();
    this.baseline = new Map();
    if (!this.scopeDir) return;
    for (const f of listJsonl(this.scopeDir)) this.baseline.set(f.full, f.mtimeMs);
  }

  /**
   * Picks the file to tail and PINS it permanently.
   *
   * Without pinning, every tick would pick "the newest in the directory" - and
   * with two tabs on the same folder, the newest is whichever one last had
   * something written to it, which is often someone else's. Then the context
   * bar lies, and an armed auto-compact can fire /compact into a session that
   * is not actually full.
   *
   * Selection order:
   *   1. a file created AFTER the session started  -> a new session, definitely ours
   *   2. a baseline file that grew AFTER the start  -> a resume (--continue)
   * Files claimed by other watchers are skipped. When there is no candidate,
   * returns null: a fresh session that has not exchanged a message yet really is 0%.
   */
  pickFile() {
    if (this.pinned) return this.pinned;

    // Deterministic path: we told the CLI which session id to use, and the
    // transcript is named `<session-id>.jsonl`, so there is nothing to infer.
    // The heuristics below cannot distinguish two sessions started moments
    // apart in ONE folder - whichever watcher happens to tick first claims the
    // new file, regardless of which PTY actually created it. That race is what
    // swapped the readings between an Opus tab and a Sonnet tab.
    if (this.sessionUuid && this.scopeDir) {
      const target = path.join(this.scopeDir, `${this.sessionUuid}.jsonl`);
      if (!fs.existsSync(target)) return null; // not written yet - a fresh session really is 0%
      this.pinned = target;
      claimedTranscripts.add(target);
      return this.pinned;
    }

    if (!this.scopeDir) return findNewestTranscript(this.projectsDir);

    const free = listJsonl(this.scopeDir).filter((f) => !claimedTranscripts.has(f.full));
    const fresh = free.filter((f) => !this.baseline.has(f.full) || f.birthMs >= this.startedAt);
    const resumed = free.filter(
      (f) => this.baseline.has(f.full) && f.mtimeMs > this.baseline.get(f.full)
    );
    const pool = fresh.length > 0 ? fresh : resumed;
    if (pool.length === 0) {
      // Directory does not exist yet - as long as that holds, the old global
      // fallback cannot mix up sessions, since there are no other tabs on this folder.
      return fs.existsSync(this.scopeDir) ? null : findNewestTranscript(this.projectsDir);
    }

    pool.sort((a, b) => b.mtimeMs - a.mtimeMs);
    this.pinned = pool[0].full;
    claimedTranscripts.add(this.pinned);
    return this.pinned;
  }

  start() {
    if (this.timer) return;
    this.snapshotBaseline();
    this.timer = setInterval(() => this.tick(), this.intervalMs);
    this.tick(); // first attempt immediately
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.cancelReading();
    // Release the reservation so a restart of the same tab can reclaim it.
    if (this.pinned) claimedTranscripts.delete(this.pinned);
    this.pinned = null;
  }

  /**
   * Updates the context limit override for local LM Studio models.
   * @param {number} limit
   */
  setContextLimit(limit) {
    this.contextLimit = typeof limit === 'number' && limit > 0 ? limit : null;
  }

  /**
   * Follows this tab's CLI onto a new session id after /clear (or /resume).
   *
   * Without this the watcher stays pinned to the pre-clear transcript, which
   * never grows again: the context bar freezes, and onTurnEnd - what God Mode
   * and the "All done" voice wait on - never fires for the rest of the tab.
   * Tracked by the CLI's own <pid>.json, so a neighbour tab in the same folder
   * clearing at the same moment can never be mistaken for ours.
   * @returns {boolean} true when the watcher moved to a new session id
   */
  followSessionSwitch() {
    if (!this.sessionUuid) return false;
    if (!this.cliState) {
      this.cliState = findCliState(this.sessionUuid, this.sessionsDir);
      return false;
    }
    const state = readCliState(this.cliState.file);
    if (!state) return false; // process exited (file removed) or mid-write
    if (state.procStart !== this.cliState.procStart) {
      // The pid now belongs to another process - stop trusting the file.
      this.cliState = null;
      return false;
    }
    if (state.sessionId === this.sessionUuid) return false;

    this.cancelReading();
    if (this.pinned) claimedTranscripts.delete(this.pinned);
    this.pinned = null;
    this.currentFile = null;
    this.lastMtime = 0;
    this.sessionUuid = state.sessionId;
    return true;
  }

  /** Context reading for a session that has not exchanged a message yet. */
  emptyMetrics() {
    const metrics = usageToMetrics({}, this.lastModel || '', this.contextLimit);
    metrics.file = this.scopeDir ? path.join(this.scopeDir, `${this.sessionUuid}.jsonl`) : null;
    metrics.totals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    metrics.elapsedMs = this.startedAt ? Date.now() - this.startedAt : 0;
    return metrics;
  }

  /** Ends a read that is still going on in slices; the next tick starts it again. */
  cancelReading() {
    if (!this.reading) return;
    this.reading.run.cancel();
    this.reading = null;
    this.lastMtime = 0; // the rest is unread, whatever the file's date says
  }

  tick() {
    if (this.followSessionSwitch()) this.onMetrics(this.emptyMetrics());
    const file = this.pickFile();
    if (!file) return;
    if (this.reading) {
      if (this.reading.file === file) return; // still reading: its end reports
      this.cancelReading();
    }
    let mtime;
    try {
      mtime = fs.statSync(file).mtimeMs;
    } catch {
      return;
    }
    // Nothing changed since the last read - skip parsing.
    if (file === this.currentFile && mtime === this.lastMtime) return;
    this.currentFile = file;
    this.lastMtime = mtime;

    // B4: add the new lines to the session total. A long first read goes on in
    // slices after this tick, so parsing megabytes of history freezes nothing.
    const run = runInSlices(this.readSteps(file), {
      onDone: () => {
        this.reading = null;
        this.reportMetrics(file);
      },
    });
    if (!run.done) this.reading = { file, run };
  }

  /** Emits the context reading and the session totals after a finished read. */
  reportMetrics(file) {
    const sample = readLatestSample(file);
    if (!sample) return;

    this.lastModel = sample.model;
    const metrics = usageToMetrics(sample.usage, sample.model, this.contextLimit);
    // B6: which file these numbers came from. The renderer offers it as a
    // copy button - the pinning rules make "which transcript is this tab on"
    // a real question, and the answer is worth one click instead of a hunt.
    metrics.file = file;
    metrics.totals = { ...this.totals };
    // The same totals per model (God Mode books a worker tab's tokens from it).
    metrics.byModel = Object.fromEntries([...this.byModel].map(([model, t]) => [model, { ...t }]));
    metrics.elapsedMs = this.startedAt ? Date.now() - this.startedAt : 0;
    // Cost only for models in the price table - an unknown backend gets no made-up amount.
    // Priced per model, so switching mid-session does not re-price the history.
    const cost = estimateSessionCost(this.byModel);
    if (cost) metrics.cost = cost;
    this.onMetrics(metrics);
  }
}

module.exports = {
  detectTools,
  detectApprovalPrompt,
  detectSignalEdges,
  TranscriptWatcher,
  encodeProjectDir,
  PROJECTS_DIR,
  SESSIONS_DIR,
  claudeProjectsDir,
  claudeSessionsDir,
  projectTranscriptsDir,
  usageToMetrics,
  sumUsageLines,
  sumUsageByModel,
  // Exported for the session -> Markdown export (src/sessionExport.js) so the
  // per-model pricing loop has exactly one home, not a second copy.
  estimateSessionCost,
  toolsFromLines,
  toolEventsFromLines,
  foldToolEvents,
  mcpEventsFromLines,
  foldMcpEvents,
  hasTurnEnd,
  hasApiError,
  apiErrorAt,
  usageLimitFrom,
  authFailureFrom,
  parseResetAt,
  hasCompletedTurn,
  hasUserPromptStart,
  isLongTurn,
  CONTEXT_LIMIT,
  TOOL_TILES,
};
