// Tests for termgl.js: which pane is drawn with WebGL, and what happens when
// the GPU says no. Fake terminals and a fake add-on, no DOM.

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createGlPanes, hasFastWebgl, MAX_FAILURES } = require('../src/renderer/modules/termgl.js');

const root = path.join(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');

function fakeCanvas(log, { webgl = true } = {}) {
  return {
    getContext(type, attrs) {
      if (type !== 'webgl2' || !webgl) return null;
      log.push(attrs && attrs.failIfMajorPerformanceCaveat ? 'probe' : 'context');
      return { getExtension: (name) => (name === 'WEBGL_lose_context' ? { loseContext: () => log.push('freed') } : null) };
    },
  };
}

function fakePane(log, { refuse = false } = {}) {
  let canvases = [];
  return {
    el: { querySelectorAll: (sel) => (sel === '.xterm-screen canvas' ? canvases : []) },
    term: {
      options: { allowTransparency: true },
      loadAddon(addon) {
        assert.equal(this.options.allowTransparency, false, 'glyphs are drawn for an opaque ground');
        canvases = [fakeCanvas(log), fakeCanvas(log, { webgl: false })]; // the glyphs, and the 2D link layer
        if (refuse) throw new Error('WebGL2 not supported');
        addon.loaded = true;
      },
    },
    clearCanvases: () => { canvases = []; },
  };
}

function setup(over = {}) {
  const addons = [];
  const logs = [];
  const fallbacks = [];
  const panes = createGlPanes({
    createAddon: () => {
      const addon = {
        disposed: 0, cleared: 0,
        dispose() { this.disposed += 1; },
        clearTextureAtlas() { this.cleared += 1; },
        onContextLoss(cb) { this.lose = cb; },
      };
      addons.push(addon);
      return addon;
    },
    isFast: () => true,
    onFallback: (pane) => fallbacks.push(pane),
    log: (msg) => logs.push(msg),
    ...over,
  });
  return { panes, addons, logs, fallbacks };
}

test('attach loads one add-on, and showing the same pane again adds none', () => {
  const { panes, addons } = setup();
  const pane = fakePane([]);
  panes.attach(pane);
  panes.attach(pane);
  assert.equal(addons.length, 1);
  assert.equal(addons[0].loaded, true);
});

test('detach disposes the add-on, frees its context, and is safe on a pane without one', () => {
  const { panes, addons } = setup();
  const log = [];
  const pane = fakePane(log);
  assert.equal(panes.detach(pane), false);
  assert.equal(panes.attach(pane), true);
  assert.equal(panes.attach(pane), false, 'nothing changed, nothing to fit again');
  assert.equal(panes.detach(pane), true);
  assert.equal(panes.detach(pane), false);
  assert.equal(pane.term.options.allowTransparency, true);
  assert.equal(addons[0].disposed, 1);
  assert.equal(log.filter((x) => x === 'freed').length, 1);
  panes.attach(pane);
  assert.equal(addons.length, 2, 'coming back gets a fresh one');
});

test('a hundred tab switches leave no context behind', () => {
  const { panes, addons } = setup();
  const log = [];
  const tabs = [fakePane(log), fakePane(log)];
  for (let i = 0; i < 100; i += 1) {
    panes.detach(tabs[(i + 1) % 2]);
    panes.attach(tabs[i % 2]);
  }
  assert.equal(addons.length - addons.filter((a) => a.disposed).length, 1);
  assert.equal(log.filter((x) => x === 'freed').length, 99);
});

test('no GPU WebGL2: the DOM renderer stays, asked once, said once', () => {
  let asked = 0;
  const { panes, addons, logs } = setup({ isFast: () => { asked += 1; return false; } });
  panes.attach(fakePane([]));
  panes.attach(fakePane([]));
  assert.equal(addons.length, 0);
  assert.equal(asked, 1);
  assert.equal(logs.length, 1);
});

test('the add-on library missing altogether is not an error', () => {
  const { panes, logs } = setup({ createAddon: () => null });
  assert.doesNotThrow(() => panes.attach(fakePane([])));
  assert.deepEqual(logs, []);
});

test('an add-on that cannot start is cleaned up, and given up on after a few tries', () => {
  const { panes, addons } = setup();
  const pane = fakePane([], { refuse: true });
  for (let i = 0; i < MAX_FAILURES + 5; i += 1) panes.attach(pane);
  assert.equal(addons.length, MAX_FAILURES);
  assert.ok(addons.every((a) => a.disposed === 1));
});

test('a lost context goes back to the DOM renderer and has the pane fitted again', () => {
  const { panes, addons, fallbacks, logs } = setup();
  const pane = fakePane([]);
  panes.attach(pane);
  addons[0].lose();
  addons[0].lose();
  assert.equal(addons[0].disposed, 1);
  assert.deepEqual(fallbacks, [pane]);
  assert.equal(logs.length, 1);
  panes.attach(pane);
  assert.equal(addons.length, 2, 'one loss (a driver restart) does not end it');
});

test('contexts that keep getting lost end the attempts', () => {
  const { panes, addons } = setup();
  const pane = fakePane([]);
  for (let i = 0; i < MAX_FAILURES; i += 1) {
    panes.attach(pane);
    addons[i].lose();
  }
  panes.attach(pane);
  assert.equal(addons.length, MAX_FAILURES);
});

test('a loss reported for a pane that already left is ignored', () => {
  const { panes, addons, fallbacks } = setup();
  const pane = fakePane([]);
  panes.attach(pane);
  panes.detach(pane);
  addons[0].lose();
  assert.deepEqual(fallbacks, []);
});

test('an add-on whose dispose throws still lets go of its context', () => {
  const log = [];
  const { panes, addons, logs } = setup();
  const pane = fakePane(log);
  panes.attach(pane);
  addons[0].dispose = () => { throw new Error('half dead'); };
  assert.doesNotThrow(() => panes.detach(pane));
  assert.ok(log.includes('freed'));
  assert.match(logs[0], /half dead/);
});

test('a font that finished loading redraws the glyphs of the visible pane only', () => {
  const { panes, addons } = setup();
  const [a, b] = [fakePane([]), fakePane([])];
  panes.attach(a);
  panes.detach(a);
  panes.attach(b);
  panes.redrawGlyphs();
  assert.deepEqual(addons.map((x) => x.cleared), [0, 1]);
});

test('hasFastWebgl refuses software rendering and frees its probe', () => {
  const log = [];
  assert.equal(hasFastWebgl({ createElement: () => fakeCanvas(log) }), true);
  assert.deepEqual(log, ['probe', 'context', 'freed']);
  assert.equal(hasFastWebgl({ createElement: () => fakeCanvas([], { webgl: false }) }), false);
});

test('terminals.js: only a visible pane on an opaque ground, detached before it is disposed', () => {
  const src = read('src/renderer/modules/terminals.js');
  const show = src.slice(src.indexOf('export function showPane'), src.indexOf('export function pruneTerms'));
  assert.ok(show.indexOf('classList.toggle') < show.indexOf('syncGlPanes()'), 'the pane is on screen before it gets a canvas');
  assert.match(src, /visible && opaque \? glPanes\.attach\(s\) : glPanes\.detach\(s\)/);
  assert.match(src, /themeTermAlphaPct\(\) >= 100 && currentTermOpacity >= 100/);
  const ground = src.slice(src.indexOf('function applyOpacityToAllTabs'), src.indexOf('function isGroundOpaque'));
  assert.match(ground, /if \(syncGlPanes\(\)\) fitAndResize\(\);/, 'a theme or slider change re-decides');
  const prune = src.slice(src.indexOf('export function pruneTerms'));
  assert.ok(prune.indexOf('glPanes.detach(s)') < prune.indexOf('s.term.dispose()'));
});

test('the add-on is shipped: a runtime dependency, loaded before the modules', () => {
  const pkg = JSON.parse(read('package.json'));
  assert.ok(pkg.dependencies['@xterm/addon-webgl']);
  const file = '../../node_modules/@xterm/addon-webgl/lib/addon-webgl.js';
  const html = read('src/renderer/index.html');
  assert.ok(html.indexOf(file) > html.indexOf('/xterm/lib/xterm.js'));
  assert.ok(html.indexOf(file) < html.indexOf('src="renderer.js"'));
  assert.ok(fs.existsSync(path.join(root, 'src', 'renderer', file)));
});
