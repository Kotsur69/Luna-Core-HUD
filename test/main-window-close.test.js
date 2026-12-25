// ============================================================================
// src/main.js: closing the last window. Its handler shuts everything down -
// tabs, watchers, sound, the intake server, Luna's Work. On macOS the app then
// stayed alive, and a Dock click made a new window over nothing: no usage, no
// ports, no telemetry, no sound, no to-do tools in the tabs. So it quits on
// every platform; the next start brings all of it back. main.js boots
// Electron and has no test seam, so the handler is cut out of its source and
// run with fakes. Never run on a real Mac.
// ============================================================================

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const MAIN = fs.readFileSync(path.join(__dirname, '..', 'src', 'main.js'), 'utf8');

/** Runs the window-all-closed handler as `platform`; every other name it uses is a recording fake. */
function closeLastWindow(platform) {
  const body = MAIN.match(/app\.on\('window-all-closed', \(\) => \{([\s\S]*?)\n\}\);/);
  assert.ok(body, 'the handler is there');
  const calls = [];
  // Any property chain, call or iteration works on it.
  const anything = () => new Proxy(function fake() {}, {
    get: (_t, key) => (key === Symbol.iterator ? function* none() {} : key === Symbol.toPrimitive ? () => 0 : anything()),
    apply: () => anything(),
  });
  const scope = new Proxy({}, {
    has: (_t, key) => typeof key === 'string',
    get: (_t, key) => {
      if (key === Symbol.unscopables) return undefined;
      if (key === 'process') return { platform };
      if (key === 'app') return { quit: () => calls.push('quit') };
      if (key === 'stopSystemWidgets') return () => calls.push('stopSystemWidgets');
      return anything();
    },
    set: () => true,
  });
  // `with` needs sloppy mode, which new Function gives.
  new Function('scope', `with (scope) {${body[1]}\n}`)(scope);
  return calls;
}

for (const platform of ['win32', 'darwin', 'linux']) {
  test(`closing the last window on ${platform} stops everything, then quits`, () => {
    assert.deepEqual(closeLastWindow(platform), ['stopSystemWidgets', 'quit']);
  });
}

test('nothing opens a new window over a HUD that was shut down', () => {
  assert.equal((MAIN.match(/\bcreateWindow\(\);/g) || []).length, 1, 'only the start opens the HUD window');
});
