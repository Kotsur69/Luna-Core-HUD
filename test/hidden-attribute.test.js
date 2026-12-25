// ============================================================================
// The `hidden` attribute must really hide (src/renderer/*.css)
// ----------------------------------------------------------------------------
// The browser hides [hidden] with a plain `display: none`, so ANY author rule
// that sets another `display` on the element's class wins and the element
// stays on screen: every provider and profile form showed the fields that do
// not apply. Each such class needs its own `.x[hidden] { display: none; }`.
// Checked for every element index.html marks `hidden` (or shows per Luna's
// Work adapter) and for the classes JavaScript hides on nodes it builds.
// ============================================================================

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const DIR = path.join(__dirname, '..', 'src', 'renderer');

/** Classes toggled with `.hidden = ...` on elements that are not `hidden` in index.html. */
const HIDDEN_BY_SCRIPT = {
  'ui-field': 'providersettings.js buildFieldRow, lunaswork.js adapter fields',
  'git-clone': 'git.js mountGitTools',
  'lw-run__decisions': 'lunasworkAsk.js history, lunasworkFeedbackForm.js list',
  'wm-inspect__lines': 'workmapPanel.js fillList',
  'wm-inspect__list': 'workmapPanel.js fillList',
  'wm-inspect': 'workmapPanel.js inspector',
  'wm-tick': 'workmapPanel.js ticker',
  'life-field': 'lifesettings.js, lifehabitsview.js',
  'life-month': 'lifepanel.js',
  'life-tab__badge': 'lifepanel.js',
  'lm-side': 'liveMapGodMode.js, liveWebView.js',
  'lm-tip': 'liveMapGodMode.js',
  'lm-stage__msg': 'liveMap*.js',
  'lm-stage__graph': 'liveMap*.js',
  'orchestra__body': 'orchestraLiveWeb.js',
  'tall-overlay': 'talloverlay.js',
};

/** Every `display` rule, split into the ones that show and the ones that hide [hidden]. */
function displayRules() {
  const shows = [];
  const guarded = new Set();
  for (const file of fs.readdirSync(DIR).filter((f) => f.endsWith('.css'))) {
    const css = fs.readFileSync(path.join(DIR, file), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    for (const [, selectors, body] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      const display = /(?:^|[;\s])display\s*:\s*([a-z-]+)/.exec(body);
      if (!display) continue;
      for (const selector of selectors.split(',').map((s) => s.trim())) {
        const target = selector.split(/[\s>+~]+/).pop();
        const classes = [...target.replace(/:(?:not|has|is|where)\([^)]*\)/g, '').matchAll(/\.([\w-]+)/g)].map((m) => m[1]);
        const onHidden = target.includes('[hidden]') && !target.includes(':not([hidden])');
        if (display[1] === 'none') {
          if (onHidden) classes.forEach((c) => guarded.add(c));
        } else if (!target.includes(':not([hidden])') && !target.includes('::') && classes.length) {
          shows.push({ file, selector, classes });
        }
      }
    }
  }
  return { shows, guarded };
}

const { shows, guarded } = displayRules();

/** The rule that keeps an element with these classes on screen although it is hidden, or null. */
function staysVisible(classes) {
  if (classes.some((c) => guarded.has(c))) return null;
  const rule = shows.find((r) => r.classes.every((c) => classes.includes(c)));
  return rule ? `${rule.file}: ${rule.selector}` : null;
}

test('elements marked hidden in index.html are not shown by a display rule', () => {
  const html = fs.readFileSync(path.join(DIR, 'index.html'), 'utf8').replace(/<!--[\s\S]*?-->/g, '');
  const wrong = [];
  let checked = 0;
  for (const [, tag, attrs] of html.matchAll(/<([a-z][a-z0-9]*)\s((?:[^>"]|"[^"]*")*)>/g)) {
    const bare = attrs.replace(/"[^"]*"/g, '""');
    if (!/(^|\s)hidden(?=\s|$|\/)/.test(bare) && !/data-lw-adapters=/.test(bare)) continue;
    checked += 1;
    const classes = ((/(?:^|\s)class="([^"]*)"/.exec(attrs) || [])[1] || '').split(/\s+/).filter(Boolean);
    const rule = staysVisible(classes);
    if (rule) wrong.push(`<${tag} class="${classes.join(' ')}"> stays visible: ${rule}`);
  }
  assert.ok(checked > 50, `hidden elements were found (${checked})`);
  assert.deepEqual([...new Set(wrong)], []);
});

test('classes JavaScript hides are not shown by a display rule', () => {
  const wrong = Object.entries(HIDDEN_BY_SCRIPT)
    .map(([cls, where]) => [staysVisible(cls === 'tall-overlay' ? ['termcustom', cls] : [cls]), where])
    .filter(([rule]) => rule)
    .map(([rule, where]) => `${rule} (${where})`);
  assert.deepEqual(wrong, []);
});
