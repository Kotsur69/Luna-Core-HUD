// ============================================================================
// LunaCore - task intake MCP server (DONE_ORCHESTRATOR_PLAN.md, build slice 0)
// ----------------------------------------------------------------------------
// "Describe it to Claude, it lands in To-do." A tiny MCP server, hosted by the
// main process, that lets the `claude` running in a LunaCore tab write task
// cards straight into THAT tab's project to-do list.
//
// Transport: MCP Streamable HTTP, the stateless subset - every JSON-RPC POST
// gets a plain application/json answer, no SSE stream, no Mcp-Session-Id.
// That is all three tools need, and it keeps the server dependency-free.
//
// Identity: one random bearer token PER SESSION. The tab's generated
// --mcp-config file carries it; main resolves token -> session -> projectId on
// every call, so Claude never passes a path or an id it could get wrong, and
// a tab can only ever write its own project's list.
//
// Boundaries (same posture as src/lmstudioshim.js): binds 127.0.0.1 only,
// rejects foreign Host headers and any Origin header (DNS rebinding / browser
// pages), requires the bearer token on every request, caps the body, and
// never logs request contents. What the token does not stop: processes of the
// same OS user, which can read the config file - the same limit the shim has.
//
// The tool logic (applyAdd / applyUpdate / listView) is pure and exported so
// it is unit-testable without a socket; IntakeServer only does HTTP + auth.
//
// POST /recall (opt-in auto-recall): the tab's UserPromptSubmit hook posts
// its hook input with the same bearer token; src/intakerecall.js answers it.
// A God Mode token gets no recall (its memory is in the brief).
// ============================================================================

'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { normalizeTodo, normalizeTodos, MAX_ITEMS, MAX_TAGS } = require('./todo');
const {
  cleanTags,
  cardLimitError,
  MAX_TEXT_CHARS,
  MAX_DETAILS_CHARS,
  MAX_LIST_ENTRIES,
  MAX_ACCEPTANCE_CHARS,
  MAX_ENTRY_CHARS,
  MAX_FILES,
} = require('./todorows');
const { EFFORTS } = require('./efforts');
const { MEMORY_TOOLS, callMemoryTool } = require('./memorytools');
const { ASSET_TOOLS, callAssetTool } = require('./lunasworkAssetTools');
const { answerRecall, recallRequestOf, recallReply, RECALL_PATH, RECALL_HOOK_EVENT, MAX_RECALL_CONTEXT_CHARS } = require('./intakerecall');

const MCP_PATH = '/mcp';
const MAX_BODY_BYTES = 256 * 1024;
/** JSON-RPC messages one POST may carry; the CLI sends one, sometimes a handful. */
const MAX_BATCH_MESSAGES = 50;
const REQUEST_TIMEOUT_MS = 30 * 1000;
/** The title's schema entry: one line, but a pasted prompt may be long. */
const TEXT_PROPERTY = Object.freeze({ type: 'string', maxLength: MAX_TEXT_CHARS, description: `Short imperative title (one line, at most ${MAX_TEXT_CHARS} characters).` });
/** Cards one luna_todo_add call may create - a plan, not a backlog import. */
const MAX_TASKS_PER_CALL = 20;
/** Protocol revisions this server speaks; the first is offered by default. */
const PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const SERVER_NAME = 'lunacore';

// Fields a card may carry besides `text` - the ones luna_todo_update may touch.
const CARD_FIELDS = ['details', 'acceptance', 'files', 'verify', 'size', 'model', 'effort', 'dependsOn', 'manual', 'tags'];

// --- tool definitions ---------------------------------------------------------

// The limits are the store's (src/todorows.js). A field over its limit is
// refused with an error naming it - never stored cut - so the schema states
// every one of them.
const CARD_PROPERTIES = {
  details: {
    type: 'string',
    maxLength: MAX_DETAILS_CHARS,
    description:
      'Self-contained instructions: a worker with NO other context must be able to do the task from this alone. ' +
      `At most ${MAX_DETAILS_CHARS} characters; split bigger work into more cards.`,
  },
  acceptance: {
    type: 'array',
    maxItems: MAX_LIST_ENTRIES,
    items: { type: 'string', maxLength: MAX_ACCEPTANCE_CHARS },
    description: `Concrete, checkable definition-of-done bullets: at most ${MAX_LIST_ENTRIES} bullets of at most ${MAX_ACCEPTANCE_CHARS} characters each.`,
  },
  files: {
    type: 'array',
    maxItems: MAX_FILES,
    items: { type: 'string', maxLength: MAX_ENTRY_CHARS },
    description: `Repo-relative paths the task will most likely touch (at most ${MAX_FILES}, ${MAX_ENTRY_CHARS} characters each).`,
  },
  verify: {
    type: 'string',
    maxLength: MAX_ENTRY_CHARS,
    description: `Command that proves it works, e.g. "npm test". At most ${MAX_ENTRY_CHARS} characters.`,
  },
  size: { type: 'string', enum: ['S', 'M', 'L'], description: 'S < 30 min, M < 2 h, L larger.' },
  model: { type: 'string', enum: ['sonnet', 'opus'], description: 'Suggested worker model.' },
  effort: {
    type: 'string',
    enum: [...EFFORTS],
    description: 'Worker reasoning effort: medium for routine work, high/xhigh for hard work, max only for the heaviest.',
  },
  manual: { type: 'boolean', description: 'Keep out of God Mode/Orchestra; needs the user.' },
  tags: {
    type: 'array',
    maxItems: MAX_TAGS,
    items: { type: 'string', pattern: '^[a-z0-9][a-z0-9:_-]{0,39}$' },
    description: "Lowercase labels, e.g. `run:<runId>` (Luna's Work backlog) or `steer` (the user's steering). Invalid ones are dropped. On update the list REPLACES all tags: send the existing ones you want to keep (never drop `steer`), or use addTags/removeTags instead.",
  },
};

const TOOLS = [
  {
    name: 'luna_todo_add',
    description:
      "Append task cards to the user's LunaCore To-do list for the project this terminal is in. " +
      'Use when the user asks to plan, queue or note down work. Does not implement anything. ' +
      'A field over its limit is refused (nothing is saved) with an error naming the field, its length and the limit.',
    inputSchema: {
      type: 'object',
      properties: {
        tasks: {
          type: 'array',
          minItems: 1,
          maxItems: MAX_TASKS_PER_CALL,
          items: {
            type: 'object',
            properties: {
              text: TEXT_PROPERTY,
              ...CARD_PROPERTIES,
              dependsOn: {
                type: 'array',
                items: { type: 'number' },
                description:
                  'Tasks this one needs first: a 0-based index into THIS tasks array, or the `at` id of an existing card.',
              },
            },
            required: ['text'],
          },
        },
      },
      required: ['tasks'],
    },
  },
  {
    name: 'luna_todo_list',
    description: "Read this project's LunaCore To-do list (to avoid duplicates, or to answer what is queued).",
    inputSchema: {
      type: 'object',
      properties: {
        includeDone: { type: 'boolean', description: 'Also return completed items. Default false.' },
        tag: { type: 'string', description: 'Only cards carrying this tag, e.g. `steer` or `run:<runId>`.' },
      },
    },
  },
  {
    name: 'luna_todo_update',
    description:
      'Refine one existing card, identified by its `at` id from luna_todo_list. ' +
      'Only the fields given change; null removes a field. Cannot mark a card done (use luna_todo_done). ' +
      'A field over its limit is refused (the card stays as it was) with an error naming the field, its length and the limit.',
    inputSchema: {
      type: 'object',
      properties: {
        at: { type: 'number', description: 'The card id (`at`) from luna_todo_list.' },
        patch: {
          type: 'object',
          properties: {
            text: TEXT_PROPERTY,
            ...CARD_PROPERTIES,
            dependsOn: { type: 'array', items: { type: 'number' }, description: '`at` ids of other cards.' },
            addTags: {
              type: 'array',
              items: { type: 'string' },
              description:
                'Tags to ADD to the existing ones (case-insensitive, duplicates ignored, invalid ones dropped). ' +
                `Refused when the card would exceed ${MAX_TAGS} tags. Cannot be combined with \`tags\`.`,
            },
            removeTags: {
              type: 'array',
              items: { type: 'string' },
              description:
                'Tags to REMOVE (case-insensitive); other tags stay. Applied after addTags. Cannot be combined with `tags`.',
            },
            original: {
              type: 'string',
              maxLength: MAX_TEXT_CHARS,
              description:
                "The user's loose note this card was rewritten from. Set once; ignored if the card already has one.",
            },
          },
        },
      },
      required: ['at', 'patch'],
    },
  },
  {
    name: 'luna_todo_done',
    description:
      'Tick (or untick) one card, identified by its `at` id from luna_todo_list. ' +
      'Only when the user explicitly asks you to mark that card done or reopen it. ' +
      'Refused in God Mode worker tabs.',
    inputSchema: {
      type: 'object',
      properties: {
        at: { type: 'number', description: 'The card id (`at`) from luna_todo_list.' },
        done: { type: 'boolean', description: 'true = mark done (default), false = reopen.' },
      },
      required: ['at'],
    },
  },
];

// --- pure tool logic ----------------------------------------------------------

/**
 * Picks `at` ids for `count` new cards: strictly increasing, never colliding
 * with an existing card, and roughly "now" so they sort like hand-added ones.
 */
function freshAts(list, count, now) {
  const maxExisting = list.reduce((m, item) => Math.max(m, Number(item.at) || 0), 0);
  const start = Math.max(now, maxExisting + 1);
  return Array.from({ length: count }, (_v, i) => start + i);
}

/**
 * Resolves luna_todo_add's dependsOn: a small integer is an index into the
 * same batch, anything else must be an existing card's `at`.
 * @returns {{ok:true, deps:number[]}|{ok:false, error:string}}
 */
function resolveBatchDeps(raw, selfIndex, batchAts, existingAts) {
  if (raw === undefined || raw === null) return { ok: true, deps: [] };
  if (!Array.isArray(raw)) return { ok: false, error: `tasks[${selfIndex}].dependsOn must be an array` };
  const deps = [];
  for (const ref of raw) {
    if (typeof ref !== 'number' || !Number.isFinite(ref)) {
      return { ok: false, error: `tasks[${selfIndex}].dependsOn holds a non-number` };
    }
    const isIndex = Number.isInteger(ref) && ref >= 0 && ref < batchAts.length;
    if (isIndex && ref === selfIndex) return { ok: false, error: `tasks[${selfIndex}] depends on itself` };
    const at = isIndex ? batchAts[ref] : ref;
    if (!isIndex && !existingAts.has(at)) {
      return { ok: false, error: `tasks[${selfIndex}].dependsOn: no card with at=${ref}` };
    }
    if (!deps.includes(at)) deps.push(at);
  }
  return { ok: true, deps };
}

/**
 * luna_todo_add on a list. Never mutates `list`.
 * @param {Array} list current (normalized) list
 * @param {unknown} tasks the tool's `tasks` argument
 * @param {number} now
 * @returns {{ok:true, list:Array, added:Array}|{ok:false, error:string}}
 */
function applyAdd(list, tasks, now) {
  if (!Array.isArray(tasks) || tasks.length === 0) return { ok: false, error: 'tasks must be a non-empty array' };
  if (tasks.length > MAX_TASKS_PER_CALL) {
    return { ok: false, error: `at most ${MAX_TASKS_PER_CALL} tasks per call` };
  }
  if (list.length + tasks.length > MAX_ITEMS) {
    return { ok: false, error: `the list holds at most ${MAX_ITEMS} items (${list.length} already)` };
  }
  const batchAts = freshAts(list, tasks.length, now);
  const existingAts = new Set(list.map((item) => item.at));
  const added = [];
  for (let i = 0; i < tasks.length; i += 1) {
    const task = tasks[i];
    if (!task || typeof task !== 'object') return { ok: false, error: `tasks[${i}] must be an object` };
    const tooLong = cardLimitError(task, `tasks[${i}]`);
    if (tooLong) return { ok: false, error: tooLong };
    const deps = resolveBatchDeps(task.dependsOn, i, batchAts, existingAts);
    if (!deps.ok) return deps;
    const card = normalizeTodo({ ...task, done: false, at: batchAts[i], dependsOn: deps.deps });
    if (!card) return { ok: false, error: `tasks[${i}].text must be a non-empty string` };
    added.push(card);
  }
  return { ok: true, list: [...list, ...added], added };
}

/** Trimmed, lowercased tag for case-insensitive comparison (validity is checked by normalizeTodo). */
const tagKey = (tag) => tag.trim().toLowerCase();

/**
 * Validates patch.addTags / patch.removeTags at the boundary.
 * @returns {string|null} an error message, or null when they are usable
 */
function incrementalTagsError(patch) {
  const hasAdd = patch.addTags !== undefined;
  const hasRemove = patch.removeTags !== undefined;
  if (!hasAdd && !hasRemove) return null;
  if ('tags' in patch) {
    return 'patch.tags (replace all) cannot be combined with addTags/removeTags - use one or the other';
  }
  for (const key of ['addTags', 'removeTags']) {
    const value = patch[key];
    if (value === undefined) continue;
    if (!Array.isArray(value) || value.some((tag) => typeof tag !== 'string')) {
      return `patch.${key} must be an array of strings`;
    }
  }
  return null;
}

/**
 * The card's tags after addTags then removeTags, built from a copy of
 * `currentTags`. Existing tags keep their order; new valid ones are appended.
 * @returns {{ok:true, tags:string[]}|{ok:false, error:string}}
 */
function mergeTags(currentTags, addTags = [], removeTags = []) {
  const removing = new Set(removeTags.map(tagKey));
  const merged = [];
  for (const tag of [...(currentTags || []), ...addTags]) {
    // Invalid tags are dropped here exactly as normalizeTodo would drop them.
    const clean = cleanTags([tag]);
    const key = clean ? clean[0] : null;
    if (key && !merged.includes(key)) merged.push(key);
  }
  const next = merged.filter((tag) => !removing.has(tag));
  if (next.length > MAX_TAGS) {
    return { ok: false, error: `a card holds at most ${MAX_TAGS} tags (this change would leave ${next.length})` };
  }
  return { ok: true, tags: next };
}

/**
 * luna_todo_update on a list. Never mutates `list`.
 * @returns {{ok:true, list:Array, card:object}|{ok:false, error:string}}
 */
function applyUpdate(list, at, patch) {
  if (typeof at !== 'number' || !Number.isFinite(at)) return { ok: false, error: 'at must be a number' };
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return { ok: false, error: 'patch must be an object' };
  const tagsError = incrementalTagsError(patch);
  if (tagsError) return { ok: false, error: tagsError };
  const index = list.findIndex((item) => item.at === at);
  if (index < 0) return { ok: false, error: `no card with at=${at}` };
  const tooLong = cardLimitError(patch, 'patch');
  if (tooLong) return { ok: false, error: tooLong };

  if (Array.isArray(patch.dependsOn)) {
    const others = new Set(list.filter((item) => item.at !== at).map((item) => item.at));
    const unknown = patch.dependsOn.filter((ref) => !others.has(ref));
    if (unknown.length) return { ok: false, error: `dependsOn: no other card with at=${unknown.join(', ')}` };
  }

  const current = list[index];
  const removed = new Set(CARD_FIELDS.filter((key) => patch[key] === null));
  const kept = Object.fromEntries(Object.entries(current).filter(([key]) => !removed.has(key)));
  const changes = Object.fromEntries(
    ['text', ...CARD_FIELDS].filter((key) => key in patch && patch[key] !== null).map((key) => [key, patch[key]]),
  );
  // `original` is write-once and not in CARD_FIELDS, so null cannot remove
  // it: it is the user's own words, the yardstick a later rewrite is
  // checked against, and no rewrite gets to move that yardstick.
  if (!current.original && typeof patch.original === 'string') changes.original = patch.original;
  if (patch.addTags !== undefined || patch.removeTags !== undefined) {
    const merged = mergeTags(current.tags, patch.addTags, patch.removeTags);
    if (!merged.ok) return merged;
    // An empty list makes normalizeTodo drop the field, same as tags: null.
    changes.tags = merged.tags;
  }
  // done/at are never patchable - ticking a card is the user's (or, later,
  // the run controller's) call, not the planning session's.
  const card = normalizeTodo({ ...kept, ...changes, done: current.done, at: current.at });
  if (!card) return { ok: false, error: 'patch.text must be a non-empty string' };
  return { ok: true, list: list.map((item, i) => (i === index ? card : item)), card };
}

/**
 * luna_todo_done on a list: same shape as the widget's checkbox (closing
 * stamps doneAt, reopening drops it). Never mutates `list`.
 * @returns {{ok:true, list:Array, card:object}|{ok:false, error:string}}
 */
function applyDone(list, at, done, now) {
  if (typeof at !== 'number' || !Number.isFinite(at)) return { ok: false, error: 'at must be a number' };
  if (done !== undefined && typeof done !== 'boolean') return { ok: false, error: 'done must be a boolean' };
  const index = list.findIndex((item) => item.at === at);
  if (index < 0) return { ok: false, error: `no card with at=${at}` };
  const { doneAt: _doneAt, ...rest } = list[index];
  const card = done === false ? { ...rest, done: false } : { ...rest, done: true, doneAt: now };
  return { ok: true, list: list.map((item, i) => (i === index ? card : item)), card };
}

/**
 * luna_todo_list's view: open cards only unless asked otherwise, and only
 * the ones carrying `tag` when one is given (matched case-insensitively,
 * like tags are stored).
 */
function listView(list, includeDone, tag) {
  const open = includeDone === true ? list : list.filter((item) => !item.done);
  if (typeof tag !== 'string' || !tag.trim()) return open;
  const wanted = tag.trim().toLowerCase();
  return open.filter((item) => Array.isArray(item.tags) && item.tags.includes(wanted));
}

// --- JSON-RPC -----------------------------------------------------------------

function rpcResult(id, result) {
  return { jsonrpc: '2.0', id, result };
}

function rpcError(id, code, message) {
  return { jsonrpc: '2.0', id: id === undefined ? null : id, error: { code, message } };
}

function toolText(payload, isError = false) {
  const text = typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2);
  return isError ? { content: [{ type: 'text', text }], isError: true } : { content: [{ type: 'text', text }] };
}

/**
 * Runs one tool against a project's store.
 * @param {string} name
 * @param {object} args
 * @param {{read:() => Array, write:(list:Array) => boolean, now?:() => number,
 *   canMarkDone?:boolean, memory?:object, assets?:object}} store canMarkDone must be true for
 *   luna_todo_done (main sets it false for God Mode worker tabs, which must not
 *   tick cards); memory = the reader behind memory_search / memory_get
 *   (src/memorytools.js), absent when the tab has no memory tools; assets =
 *   the asset pipeline of a Luna's Work asset worker (src/lunasworkAssetTools.js)
 */
function callTool(name, args, store) {
  const a = args && typeof args === 'object' ? args : {};
  const recalled = store.memory ? callMemoryTool(name, a, store.memory) : null;
  const recalledText = (res) => (res.ok ? toolText(res.payload) : toolText(res.error, true));
  // A memory search that embeds its question answers later (src/memorytools.js).
  if (recalled) return typeof recalled.then === 'function' ? recalled.then(recalledText) : recalledText(recalled);
  // Luna's Work asset tools (src/lunasworkAssetTools.js): only a build's asset worker has them.
  const made = store.assets ? callAssetTool(name, a, store.assets) : null;
  if (made) return made.then(recalledText);
  if (name === 'luna_todo_list') return toolText(listView(normalizeTodos(store.read()), a.includeDone, a.tag));

  let outcome;
  if (name === 'luna_todo_add') {
    outcome = applyAdd(normalizeTodos(store.read()), a.tasks, store.now ? store.now() : Date.now());
  } else if (name === 'luna_todo_update') {
    outcome = applyUpdate(normalizeTodos(store.read()), a.at, a.patch);
  } else if (name === 'luna_todo_done') {
    if (store.canMarkDone !== true) return toolText('ticking cards is not allowed in this tab', true);
    outcome = applyDone(normalizeTodos(store.read()), a.at, a.done, store.now ? store.now() : Date.now());
  } else {
    return null; // unknown tool - the caller answers with a protocol error
  }
  if (!outcome.ok) return toolText(outcome.error, true);
  if (!store.write(outcome.list)) return toolText('could not save the to-do list', true);
  if (name === 'luna_todo_add') return toolText({ added: outcome.added });
  return toolText(name === 'luna_todo_done' ? { ticked: outcome.card } : { updated: outcome.card });
}

// --- scoped tokens (God Mode sessions, src/orchestraFollowups.js) ------------

/** Token scopes besides the full one: a God Mode session with / without the follow-up channel. */
const TOKEN_SCOPES = Object.freeze(['worker', 'godmode']);
const SCOPE_RUN_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const SCOPE_PACKAGE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

/**
 * A validated token scope, or null for the full (tab) scope.
 * @param {unknown} raw issueToken's options
 * @returns {{scope:string, runId:string, packageId:string}|null}
 * @throws {TypeError} for scope options that are present but invalid
 */
function normalizeTokenScope(raw) {
  if (raw === undefined || raw === null) return null;
  const o = typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  if (!TOKEN_SCOPES.includes(o.scope)) throw new TypeError('token scope must be "worker" or "godmode"');
  if (typeof o.runId !== 'string' || !SCOPE_RUN_ID_RE.test(o.runId)) throw new TypeError('token scope needs a valid runId');
  if (typeof o.packageId !== 'string' || !SCOPE_PACKAGE_ID_RE.test(o.packageId)) {
    throw new TypeError('token scope needs a valid packageId');
  }
  return { scope: o.scope, runId: o.runId, packageId: o.packageId };
}

/** The memory / asset tools the session's own store grants (same rule as the full scope). */
function sessionTools(store) {
  return [...(store.memory ? MEMORY_TOOLS : []), ...(store.assets ? ASSET_TOOLS : [])];
}

/**
 * tools/list and tools/call for a scoped token. Memory and asset tools stay
 * exactly what the session's store grants (a God Mode worker had them before
 * scopes existed); every to-do tool goes through the channel, which decides
 * what this scope may do. No channel = no to-do tool at all (fail closed).
 * @param {{scope:object, channel:object|null}} scoped
 */
function scopedTools(store, scoped) {
  const own = scoped.channel ? scoped.channel.tools(scoped.scope) : [];
  return [...own, ...sessionTools(store)];
}

function callScoped(name, args, store, scoped) {
  if (sessionTools(store).some((tool) => tool.name === name)) return callTool(name, args, store);
  const out = scoped.channel ? scoped.channel.call(name, args && typeof args === 'object' ? args : {}, store, scoped.scope) : null;
  return out || toolText(`${String(name).slice(0, 80)} is not available to God Mode sessions`, true);
}

/**
 * Answers one JSON-RPC message. Returns null for a notification (no reply).
 * @param {unknown} msg
 * @param {{read:Function, write:Function, now?:Function}} store
 * @param {string} version server version for serverInfo
 * @param {{scope:object, channel:object|null}|null} [scoped] set for a scoped
 *   (God Mode) token: its tool list and calls go through callScoped
 */
function handleRpc(msg, store, version = '0.0.0', scoped = null) {
  if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
    return rpcError(msg && msg.id, -32600, 'Invalid Request');
  }
  const isNotification = !('id' in msg);
  if (isNotification) return null;
  const { id, method } = msg;
  const params = msg.params && typeof msg.params === 'object' ? msg.params : {};

  switch (method) {
    case 'initialize': {
      const asked = params.protocolVersion;
      return rpcResult(id, {
        protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: SERVER_NAME, version },
      });
    }
    case 'ping':
      return rpcResult(id, {});
    case 'tools/list':
      return rpcResult(id, { tools: scoped ? scopedTools(store, scoped) : [...TOOLS, ...sessionTools(store)] });
    case 'tools/call': {
      const result = scoped ? callScoped(params.name, params.arguments, store, scoped) : callTool(params.name, params.arguments, store);
      const reply = (done) => (done ? rpcResult(id, done) : rpcError(id, -32602, `Unknown tool: ${params.name}`));
      // A memory search and the asset tools are asynchronous; every other tool answers at once.
      return result && typeof result.then === 'function' ? result.then(reply) : reply(result);
    }
    default:
      return rpcError(id, -32601, `Method not found: ${method}`);
  }
}

// --- HTTP ---------------------------------------------------------------------

function hashToken(token) {
  return crypto.createHash('sha256').update(String(token), 'utf8').digest('hex');
}

/** The bearer token from an Authorization header, or null. */
function bearerToken(header) {
  if (typeof header !== 'string') return null;
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return match ? match[1] : null;
}

function sendJson(res, status, body, extraHeaders = {}) {
  res.writeHead(status, { 'content-type': 'application/json', ...extraHeaders });
  res.end(body === undefined ? undefined : JSON.stringify(body));
}

class IntakeServer {
  /**
   * @param {{storeFor:(sessionId:string) => ({read:Function, write:Function}|null),
   *   version?:string, httpImpl?:Object, channel?:object}} opts storeFor resolves a session to
   *   its project's list store, or null once the session is gone. channel =
   *   the God Mode follow-up channel (src/orchestraFollowups.js
   *   createFollowupChannel) that serves scoped tokens' to-do tools; without
   *   one a scoped token gets no to-do tool at all.
   */
  constructor({ storeFor, version = '0.0.0', httpImpl = http, channel = null }) {
    this.storeFor = storeFor;
    this.version = version;
    this.httpImpl = httpImpl;
    this.channel = channel;
    this.server = null;
    this.port = null;
    this.starting = null;
    this.sockets = new Set();
    // sha256(token) -> {sessionId, scope}. Hashed so a lookup never compares
    // the raw secret byte by byte against attacker-chosen input. scope null =
    // the full tab scope; otherwise normalizeTokenScope()'s shape.
    this.tokens = new Map();
  }

  start() {
    if (this.starting) return this.starting;
    this.starting = new Promise((resolve) => {
      const server = this.httpImpl.createServer((req, res) => this.handle(req, res));
      server.requestTimeout = REQUEST_TIMEOUT_MS;
      server.on('connection', (socket) => {
        this.sockets.add(socket);
        socket.on('close', () => this.sockets.delete(socket));
      });
      server.once('error', () => {
        this.starting = null;
        resolve({ ok: false });
      });
      server.listen(0, '127.0.0.1', () => {
        this.server = server;
        this.port = server.address().port;
        resolve({ ok: true, url: this.url() });
      });
    });
    return this.starting;
  }

  async stop() {
    const pending = this.starting;
    this.starting = null;
    if (pending) await pending;
    const server = this.server;
    this.server = null;
    this.port = null;
    this.tokens.clear();
    if (!server) return;
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();
    await new Promise((resolve) => server.close(() => resolve()));
  }

  url() {
    return this.port ? `http://127.0.0.1:${this.port}${MCP_PATH}` : null;
  }

  /** The auto-recall endpoint a tab's UserPromptSubmit hook posts to, or null while stopped. */
  recallUrl() {
    return this.port ? `http://127.0.0.1:${this.port}${RECALL_PATH}` : null;
  }

  /**
   * A fresh token for a session, replacing any it had (a restarted tab): a
   * session never holds two tokens, so a scoped one is never next to a full one.
   * @param {string} sessionId
   * @param {{scope:'worker'|'godmode', runId:string, packageId:string}} [scopeOpts]
   *   omitted = the full tab scope
   * @throws {TypeError} for invalid scope options (nothing is issued)
   */
  issueToken(sessionId, scopeOpts) {
    const scope = normalizeTokenScope(scopeOpts);
    this.revoke(sessionId);
    const token = crypto.randomBytes(32).toString('hex');
    this.tokens.set(hashToken(token), { sessionId, scope });
    return token;
  }

  revoke(sessionId) {
    for (const [hash, entry] of this.tokens) {
      if (entry.sessionId === sessionId) this.tokens.delete(hash);
    }
  }

  /**
   * Drops a session's scoped token only when it belongs to this run and
   * package: a settled package never revokes a newer worker's token, nor a
   * user tab's token.
   * @returns {number} how many tokens were dropped
   */
  revokeScoped(sessionId, { runId, packageId } = {}) {
    let dropped = 0;
    for (const [hash, entry] of this.tokens) {
      const s = entry.scope;
      if (entry.sessionId === sessionId && s && s.runId === runId && s.packageId === packageId) {
        this.tokens.delete(hash);
        dropped += 1;
      }
    }
    return dropped;
  }

  /**
   * Drops every scoped token of one run (restart recovery, discard). Matched
   * by run id, never by session id: session ids start over after a restart.
   * @returns {number}
   */
  revokeRun(runId) {
    let dropped = 0;
    for (const [hash, entry] of this.tokens) {
      if (entry.scope && entry.scope.runId === runId) {
        this.tokens.delete(hash);
        dropped += 1;
      }
    }
    return dropped;
  }

  /**
   * The cards God Mode sessions filed during one run, in filing order.
   * @param {string} runId
   * @param {string} [packageId] only this package's
   * @returns {Array<{runId:string, packageId:string, kind:string, title:string, at:number}>}
   */
  followupsFor(runId, packageId) {
    return this.channel && typeof this.channel.followupsFor === 'function' ? this.channel.followupsFor(runId, packageId) : [];
  }

  isAllowedHost(host) {
    return host === `127.0.0.1:${this.port}` || host === `localhost:${this.port}`;
  }

  handle(req, res) {
    req.on('error', () => res.destroy());
    const pathname = String(req.url || '').split('?')[0];
    const recall = pathname === RECALL_PATH;
    // The MCP path answers in JSON-RPC; the recall hook reads plain JSON.
    const refuse = (status, code, message, headers) => {
      req.resume();
      sendJson(res, status, recall ? { error: message } : rpcError(null, code, message), headers);
    };
    // A browser page can reach loopback; the CLI never sends Origin.
    if (!this.isAllowedHost(req.headers.host) || req.headers.origin !== undefined || (pathname !== MCP_PATH && !recall)) {
      refuse(403, -32000, 'Forbidden');
      return;
    }
    const token = bearerToken(req.headers.authorization);
    const entry = token ? this.tokens.get(hashToken(token)) : undefined;
    const store = entry ? this.storeFor(entry.sessionId) : null;
    if (!store) {
      refuse(401, -32001, 'Unauthorized');
      return;
    }
    if (req.method !== 'POST') {
      refuse(405, -32000, 'Method not allowed', { allow: 'POST' });
      return;
    }
    if (recall) {
      // A God Mode session's memory is in its brief: a scoped token never recalls.
      if (entry.scope) refuse(403, -32000, 'Forbidden');
      else this.readBody(req, res, (body) => answerRecall(body, store, (status, reply) => !res.headersSent && sendJson(res, status, reply)), { error: 'Request body too large' });
      return;
    }
    const scoped = entry.scope ? { scope: entry.scope, channel: this.channel } : null;
    this.readBody(req, res, (body) => this.answer(res, body, store, scoped));
  }

  readBody(req, res, done, tooLarge = rpcError(null, -32000, 'Request body too large')) {
    const chunks = [];
    let size = 0;
    let rejected = false;
    req.on('data', (chunk) => {
      if (rejected) return;
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        rejected = true;
        chunks.length = 0;
        sendJson(res, 413, tooLarge, { connection: 'close' });
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!rejected) done(Buffer.concat(chunks).toString('utf8'));
    });
  }

  answer(res, body, store, scoped = null) {
    let parsed;
    try {
      parsed = JSON.parse(body);
    } catch {
      sendJson(res, 400, rpcError(null, -32700, 'Parse error'));
      return;
    }
    const messages = Array.isArray(parsed) ? parsed : [parsed];
    const send = (answers) => {
      const replies = answers.filter((r) => r !== null);
      if (replies.length === 0) {
        res.writeHead(202);
        res.end();
        return;
      }
      sendJson(res, 200, Array.isArray(parsed) ? replies : replies[0]);
    };
    if (messages.length > MAX_BATCH_MESSAGES) {
      sendJson(res, 400, rpcError(null, -32600, 'Too many messages in one batch'));
      return;
    }
    let answers;
    try {
      answers = messages.map((msg) => handleRpc(msg, store, this.version, scoped));
    } catch (err) {
      // A throwing tool must not take the main process down with it.
      console.error('[intake] tool call failed:', (err && (err.code || err.message)) || 'error');
      sendJson(res, 500, rpcError(null, -32603, 'Internal error'));
      return;
    }
    if (!answers.some((r) => r && typeof r.then === 'function')) return send(answers);
    Promise.all(answers)
      .then(send)
      .catch((err) => {
        console.error('[intake] tool call failed:', (err && (err.code || err.message)) || 'error');
        if (!res.headersSent) sendJson(res, 500, rpcError(null, -32603, 'Internal error'));
      });
  }
}

/**
 * The --mcp-config document for one tab.
 * @param {string} url
 * @param {string} token
 */
function mcpConfigFor(url, token) {
  return {
    mcpServers: {
      [SERVER_NAME]: { type: 'http', url, headers: { Authorization: `Bearer ${token}` } },
    },
  };
}

/**
 * Where one tab's --mcp-config file lives. `.local.json` so the repo's
 * config/*.local.json ignore rule keeps a dev clone's tokens out of git.
 * The session id is LunaCore's own `s<n>`, never user input.
 */
function sessionConfigPath(dir, sessionId) {
  return path.join(dir, `mcp-intake-${sessionId}.local.json`);
}

/**
 * Writes one tab's --mcp-config file.
 * @returns {string|null} its path, or null when it could not be written
 */
function writeSessionConfig(dir, sessionId, url, token, fsImpl = fs) {
  try {
    const file = sessionConfigPath(dir, sessionId);
    fsImpl.writeFileSync(file, JSON.stringify(mcpConfigFor(url, token)), { encoding: 'utf8', mode: 0o600 });
    return file;
  } catch {
    return null;
  }
}

/** Deletes one tab's --mcp-config file; a missing file is fine. */
function removeSessionConfig(dir, sessionId, fsImpl = fs) {
  try {
    fsImpl.unlinkSync(sessionConfigPath(dir, sessionId));
  } catch {
    /* already gone, or never written */
  }
}

module.exports = {
  TOKEN_SCOPES,
  normalizeTokenScope,
  sessionConfigPath,
  writeSessionConfig,
  removeSessionConfig,
  MAX_TASKS_PER_CALL,
  PROTOCOL_VERSIONS,
  SERVER_NAME,
  TOOLS,
  freshAts,
  applyAdd,
  applyUpdate,
  applyDone,
  listView,
  callTool,
  toolText,
  handleRpc,
  bearerToken,
  mcpConfigFor,
  recallRequestOf,
  recallReply,
  RECALL_PATH,
  RECALL_HOOK_EVENT,
  MAX_RECALL_CONTEXT_CHARS,
  IntakeServer,
};
