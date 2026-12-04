// ============================================================================
// Tests: src/agyCallServers.js - a `claude -p` call's --mcp-config servers
// written into agy's own MCP config for the length of one agy call, so an agy
// role (Playtester, Researcher, Lighthouse) gets the same tools Claude gets.
// ============================================================================

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  CALL_SERVER_PREFIX,
  serversFromArgs,
  createAgyCallServers,
  sharedAgyCallServers,
  setSharedAgyCallServers,
  toolsNote,
} = require('../src/agyCallServers');

const tmpFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'agy-call-')), 'config', 'mcp_config.json');
const readDoc = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const writeDoc = (file, doc) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(doc, null, 2));
};
const argsWith = (config) => ['-p', '--model', 'agy', '--strict-mcp-config', '--mcp-config', JSON.stringify(config)];

const UNITY = {
  mcpServers: {
    'unity-game': {
      type: 'stdio',
      // LunaCore's own binary runs the bridge (src/lunasworkBridge.js nodeBinary).
      command: process.execPath,
      args: ['bridge.js', '--backend', 'unity', '--evidence-dir', 'C:\\ev'],
      env: { ELECTRON_RUN_AS_NODE: '1' },
    },
  },
};

test('serversFromArgs: a stdio and an http server become agy entries; type is dropped', () => {
  const servers = serversFromArgs(argsWith({
    mcpServers: {
      ...UNITY.mcpServers,
      remote: { type: 'http', url: 'https://example.test/mcp', headers: { Authorization: 'Bearer x' } },
    },
  }));
  assert.deepEqual(servers['unity-game'], {
    command: process.execPath,
    args: ['bridge.js', '--backend', 'unity', '--evidence-dir', 'C:\\ev'],
    env: { ELECTRON_RUN_AS_NODE: '1' },
  });
  assert.deepEqual(servers.remote, { url: 'https://example.test/mcp', headers: { Authorization: 'Bearer x' } });
});

test('serversFromArgs: nothing usable is no server - empty config, a path, bad JSON, SSE, bad shapes', () => {
  assert.deepEqual(serversFromArgs(['-p', '--model', 'agy']), {});
  assert.deepEqual(serversFromArgs(argsWith({ mcpServers: {} })), {});
  assert.deepEqual(serversFromArgs(['--mcp-config', 'C:\\some\\file.json']), {}, 'a file path is not read');
  assert.deepEqual(serversFromArgs(['--mcp-config', '{not json']), {});
  assert.deepEqual(serversFromArgs(argsWith({
    mcpServers: {
      legacy: { type: 'sse', url: 'https://example.test/sse' },
      noCommand: { type: 'stdio', args: [] },
      badArgs: { command: 'node', args: [1, 2] },
      badEnv: { command: 'node', env: { A: 1 } },
      fileUrl: { type: 'http', url: 'file:///etc/passwd' },
      'bad name!': { command: 'node' },
    },
  })), {});
});

test('serversFromArgs: only LunaCore\'s own binary, node or npx may be written - agy runs whatever the file names', () => {
  const only = (command) => Object.keys(serversFromArgs(argsWith({ mcpServers: { s: { command } } })));
  assert.deepEqual(only(process.execPath), ['s']);
  assert.deepEqual(only('npx'), ['s']);
  assert.deepEqual(only('node.exe'), ['s']);
  for (const bad of ['powershell', 'cmd.exe', 'C:\\repo\\evil.exe', '/tmp/npx', 'npx; calc', 'uvx']) {
    assert.deepEqual(only(bad), [], bad);
  }
  // A caller may widen it on purpose.
  assert.deepEqual(Object.keys(serversFromArgs(argsWith({ mcpServers: { s: { command: 'uvx' } } }), { isAllowedCommand: () => true })), ['s']);
});

test('the sweep removes only LunaCore\'s exact names, never a user server that merely starts alike', async () => {
  const file = tmpFile();
  writeDoc(file, { mcpServers: { 'luna-tools-mine': { command: 'uvx' }, [`${CALL_SERVER_PREFIX}abcdef01-old`]: { command: 'x' } } });
  const reg = createAgyCallServers({ file, nonce: () => '22222222' });
  await reg.withServers(serversFromArgs(argsWith(UNITY)), async () => {});
  assert.deepEqual(readDoc(file).mcpServers, { 'luna-tools-mine': { command: 'uvx' } });
});

test('an entry a failed removal left behind is removed before the next call', async () => {
  const file = tmpFile();
  const lines = [];
  const reg = createAgyCallServers({ file, nonce: () => '33333333', log: (l) => lines.push(l) });
  const name = `${CALL_SERVER_PREFIX}33333333-unity-game`;
  let good = '';
  await reg.withServers(serversFromArgs(argsWith(UNITY)), async () => {
    good = fs.readFileSync(file, 'utf8');
    // Mati is mid-save: the file is not plain JSON when the call ends.
    fs.writeFileSync(file, `${good.trim()},`);
  });
  assert.match(lines.join('\n'), /unregister: agy MCP config not changed/);
  fs.writeFileSync(file, good);
  assert.ok(readDoc(file).mcpServers[name], 'still there after the failed removal');
  await reg.withServers({}, async () => {});
  assert.deepEqual(readDoc(file).mcpServers, {});
});

test('withServers: the entries exist only while the call runs; every other key and server survives', async () => {
  const file = tmpFile();
  writeDoc(file, { theme: 'dark', mcpServers: { blender: { command: 'uvx', args: ['blender-mcp'] } } });
  const reg = createAgyCallServers({ file, nonce: () => 'ab12cd34' });
  let during = null;
  const out = await reg.withServers(serversFromArgs(argsWith(UNITY)), async (names) => {
    during = readDoc(file);
    return { names, answer: 42 };
  });
  const name = `${CALL_SERVER_PREFIX}ab12cd34-unity-game`;
  assert.deepEqual(out, { names: [name], answer: 42 });
  assert.equal(during.mcpServers[name].command, process.execPath);
  assert.ok(during.mcpServers.blender, 'the user\'s own server stays during the call');
  const after = readDoc(file);
  assert.deepEqual(after, { theme: 'dark', mcpServers: { blender: { command: 'uvx', args: ['blender-mcp'] } } });
});

test('withServers: the entries are removed when the call throws', async () => {
  const file = tmpFile();
  const reg = createAgyCallServers({ file, nonce: () => 'deadbeef' });
  await assert.rejects(reg.withServers(serversFromArgs(argsWith(UNITY)), async () => {
    throw new Error('agy crashed');
  }), /agy crashed/);
  assert.deepEqual(readDoc(file).mcpServers, {});
});

test('withServers: no servers never touches the file', async () => {
  const file = tmpFile();
  const reg = createAgyCallServers({ file });
  const out = await reg.withServers({}, async (names) => names);
  assert.deepEqual(out, []);
  assert.equal(fs.existsSync(file), false);
});

test('withServers: a config that is not plain JSON is left alone, the call still runs without tools and it is logged', async () => {
  const file = tmpFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const text = '{\n  // my servers\n  "mcpServers": {},\n}\n';
  fs.writeFileSync(file, text);
  const lines = [];
  const reg = createAgyCallServers({ file, log: (l) => lines.push(l) });
  const out = await reg.withServers(serversFromArgs(argsWith(UNITY)), async (names) => names);
  assert.deepEqual(out, []);
  assert.equal(fs.readFileSync(file, 'utf8'), text);
  assert.match(lines.join('\n'), /notPlainJson/);
});

test('withServers: two calls at once keep their own entries; each removes only its own', async () => {
  const file = tmpFile();
  let n = 0;
  const reg = createAgyCallServers({ file, nonce: () => `0000000${++n}` });
  let releaseA;
  const holdA = new Promise((r) => { releaseA = r; });
  const a = reg.withServers(serversFromArgs(argsWith(UNITY)), async () => holdA);
  await reg.withServers(serversFromArgs(argsWith(UNITY)), async () => {
    assert.equal(Object.keys(readDoc(file).mcpServers).length, 2);
  });
  assert.deepEqual(Object.keys(readDoc(file).mcpServers), [`${CALL_SERVER_PREFIX}00000001-unity-game`]);
  releaseA();
  await a;
  assert.deepEqual(readDoc(file).mcpServers, {});
});

test('the first call of a process sweeps entries a crashed LunaCore left behind', async () => {
  const file = tmpFile();
  writeDoc(file, { mcpServers: { [`${CALL_SERVER_PREFIX}99999999-unity-game`]: { command: 'old' }, blender: { command: 'uvx' } } });
  const reg = createAgyCallServers({ file, nonce: () => '11111111' });
  await reg.withServers(serversFromArgs(argsWith(UNITY)), async () => {
    const names = Object.keys(readDoc(file).mcpServers).sort();
    assert.deepEqual(names, ['blender', `${CALL_SERVER_PREFIX}11111111-unity-game`]);
  });
  assert.deepEqual(readDoc(file).mcpServers, { blender: { command: 'uvx' } });
});

test('toolsNote: names the call\'s servers for agy; nothing when there are none', () => {
  assert.equal(toolsNote([]), '');
  const note = toolsNote([`${CALL_SERVER_PREFIX}ab12cd34-unity-game`]);
  assert.match(note, /luna-tools-ab12cd34-unity-game/);
  assert.match(note, /other MCP servers/i);
});

test('the shared instance is off until main sets one: tests and tools never write the user\'s agy config', async () => {
  const off = sharedAgyCallServers();
  const out = await off.withServers(serversFromArgs(argsWith(UNITY)), async (names) => names);
  assert.deepEqual(out, []);
  const file = tmpFile();
  const reg = createAgyCallServers({ file });
  setSharedAgyCallServers(reg);
  try {
    assert.equal(sharedAgyCallServers(), reg);
  } finally {
    setSharedAgyCallServers(null);
  }
  assert.notEqual(sharedAgyCallServers(), reg);
});
