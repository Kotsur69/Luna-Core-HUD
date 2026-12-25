// ============================================================================
// aria-labels in index.html follow the UI language
// ----------------------------------------------------------------------------
// The markup carries the Polish text; i18n.js applyStatic() replaces it only
// where the element also names a key in `data-i18n-aria`. Without one a
// screen reader reads Polish to somebody who uses the HUD in English.
// ============================================================================

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const read = (rel) => fs.readFileSync(path.join(__dirname, '../src/renderer', rel), 'utf8');

/** Product names: the same in every language. */
const NAMES = new Set([
  'Feedback', 'Sketchfab API token', 'Poly Pizza API key', 'Freesound API key', 'Smithsonian 3D API key', 'BlenderKit API key', 'Lots of Sounds API key',
]);
/** Labels with a live count in them, written by their module. */
const BY_SCRIPT = { 'hub-open': 'modules/hubicon.js', 'phone-open': 'modules/hostchatcontrols.js' };

const attr = (attrs, name) => (new RegExp(`(?:^|\\s)${name}="([^"]*)"`).exec(attrs) || [])[1];
const labelled = [...read('index.html').replace(/<!--[\s\S]*?-->/g, '').matchAll(/<[a-z][a-z0-9]*\s((?:[^>"]|"[^"]*")*)>/g)]
  .map(([, attrs]) => ({ id: attr(attrs, 'id'), label: attr(attrs, 'aria-label'), key: attr(attrs, 'data-i18n-aria') }))
  .filter((x) => x.label !== undefined || x.key !== undefined);

test('every aria-label has a translation key, is a product name, or is written by its module', () => {
  assert.ok(labelled.length > 40, `labels were found (${labelled.length})`);
  const wrong = labelled.filter((x) => !x.key && !NAMES.has(x.label) && !BY_SCRIPT[x.id]).map((x) => x.label);
  assert.deepEqual(wrong, []);
  for (const file of Object.values(BY_SCRIPT)) assert.match(read(file), /setAttribute\('aria-label'/);
});

test('every aria-label key exists in Polish and English', () => {
  const win = {};
  new Function('window', 'document', read('i18n.js'))(win, {});
  for (const { key } of labelled.filter((x) => x.key)) assert.equal(win.i18n.tAll(key).length, 2, key);
});
