// ============================================================================
// i18n dictionaries: no key may appear twice in one language block
// ----------------------------------------------------------------------------
// A repeated key in an object literal is not an error: the last one silently
// wins, so another panel's text shows up (weekly goals were titled "Savings").
// The dictionaries are read as source, because the loaded object has already
// lost the first value.
// ============================================================================

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');

const TOKEN_RE = /\/\/[^\n]*|\/\*[\s\S]*?\*\/|'(?:[^'\\\n]|\\[\s\S])*'|"(?:[^"\\\n]|\\[\s\S])*"|`(?:[^`\\]|\\[\s\S])*`|[A-Za-z_$][\w$]*|\d[\w.]*|\s+|[\s\S]/g;

/**
 * Keys repeated within one object literal, for the literal opened by `marker`
 * and everything nested in it.
 * @returns {{duplicates: string[], blocks: Record<string, number>}} duplicates as "path.key (line n)"
 */
function scanDictionary(source, marker) {
  const start = source.indexOf(marker);
  assert.ok(start >= 0, `dictionary "${marker}" not found`);
  const from = start + marker.length - 1; // the opening brace
  const stack = [];
  const duplicates = [];
  const blocks = {};
  let line = source.slice(0, from).split('\n').length;
  let previous = '';
  let pending = null; // a string / name that is a key if ':' follows
  let lastKey = '';
  for (const [token] of source.slice(from).matchAll(TOKEN_RE)) {
    const at = line;
    line += token.split('\n').length - 1;
    if (/^\s/.test(token) || token.startsWith('//') || token.startsWith('/*')) continue;
    const top = stack[stack.length - 1];
    if (token === ':' && pending) {
      if (top.keys.has(pending.key)) duplicates.push(`${top.path}${pending.key} (line ${pending.line})`);
      top.keys.add(pending.key);
      lastKey = pending.key;
    }
    pending = null;
    if (token === '{') {
      stack.push({ keys: new Set(), path: stack.length ? `${top.path}${lastKey}.` : '' });
    } else if (token === '}') {
      stack.pop();
      if (stack.length === 1) blocks[lastKeyOf(top.path)] = top.keys.size;
      if (!stack.length) return { duplicates, blocks };
    } else if ((previous === '{' || previous === ',') && /^['"\w$]/.test(token)) {
      pending = { key: /^['"]/.test(token) ? token.slice(1, -1) : token, line: at };
    }
    previous = token;
  }
  throw new Error(`dictionary "${marker}" is not closed`);
}

const lastKeyOf = (dotted) => dotted.split('.').filter(Boolean).pop();

test('the scanner sees repeated keys, and not the same key in another block', () => {
  const source = "const D = {\n  pl: { 'a.b': 'x: {', // 'c': 'no'\n    c: 'y', 'a.b': 'z' },\n  en: { 'a.b': `t: ,`, c: 'y' },\n};";
  assert.deepEqual(scanDictionary(source, 'const D = {'), { duplicates: ['pl.a.b (line 3)'], blocks: { pl: 2, en: 2 } });
});

for (const [name, file, marker] of [
  ['HUD', 'src/renderer/i18n.js', 'const I18N_DICT = {'],
  ['phone', 'mobile/src/i18n.js', 'const STRINGS = {'],
]) {
  test(`the ${name} dictionary has no duplicate key`, () => {
    const { duplicates, blocks } = scanDictionary(read(file), marker);
    assert.ok(blocks.pl > 100 && blocks.en > 100, `both languages were read: ${JSON.stringify(blocks)}`);
    assert.deepEqual(duplicates, []);
  });
}

test('weekly goals and savings pots each have their own texts', () => {
  const win = {};
  new Function('window', 'document', read('src/renderer/i18n.js'))(win, {});
  const texts = (lang, keys) => {
    win.i18n.setLang(lang);
    return keys.map((key) => win.i18n.t(key));
  };
  const goals = ['life.goals.title', 'life.goals.done', 'life.goals.none'];
  assert.deepEqual(texts('en', goals), ['Goals this week', 'Done', 'No goals for this week.']);
  assert.deepEqual(texts('pl', goals), ['Cele tygodnia', 'Zrobione', 'Brak celow na ten tydzien.']);
  const pots = ['life.pots.title', 'life.pots.reached', 'life.pots.none'];
  assert.deepEqual(texts('en', pots).slice(0, 2), ['Savings', 'goal reached']);
  assert.deepEqual(texts('pl', pots).slice(0, 2), ['Oszczednosci', 'cel osiagniety']);
  const bills = read('src/renderer/modules/lifebills.js');
  for (const key of goals) assert.ok(!bills.includes(`'${key}'`), `lifebills.js draws the pots, not ${key}`);
});
