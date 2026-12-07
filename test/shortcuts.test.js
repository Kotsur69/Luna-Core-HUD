// ============================================================================
// LunaCore - keyboard-shortcut reference tests
// ----------------------------------------------------------------------------
// modules/shortcuts.js only DESCRIBES chords that live in other files. The
// point of this file, like test/modifiers.test.js, is the drift guards:
//
//   1. every row's `source.marker` still appears in the file that implements
//      the chord - so renaming or deleting a binding fails here until the
//      reference list is updated;
//   2. every i18n key the table names is defined in BOTH languages in
//      src/renderer/i18n.js - so a row can never render as a raw key.
//
// Plus the cheap structural checks that keep the data shape honest.
// ============================================================================

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const {
  SHORTCUT_GROUPS,
  FEATURED_SHORTCUT,
  flattenShortcuts,
  formatShortcutToken,
  formatChordsForPlatform,
  descKeyForPlatform,
  macNoteKeyForPlatform,
} = require('../src/renderer/modules/shortcuts.js');
const {
  hasPrimaryModifier,
  isTerminalMarkChord,
  isTerminalCopyChord,
  isTerminalPasteChord,
} = require('../src/renderer/modules/terminals.js');

const ROOT = path.join(__dirname, '..');
const readRepoFile = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

// --- i18n dictionary, split into its two language halves --------------------
const I18N_SRC = readRepoFile('src/renderer/i18n.js');
const EN_AT = I18N_SRC.indexOf('\n  en: {');
assert.ok(EN_AT > 0, 'i18n.js should have a `pl` block followed by an `en` block');
const I18N_PL = I18N_SRC.slice(0, EN_AT);
const I18N_EN = I18N_SRC.slice(EN_AT);

/** Every i18n key the table references (group titles, row descriptions, and
 *  any localized `{ t }` token), plus the section's own static keys. */
function referencedI18nKeys() {
  const keys = new Set([
    'shortcuts.title',
    'shortcuts.macNote',
    'shortcuts.macNote.mac',
    'shortcuts.featured.title',
    FEATURED_SHORTCUT.descKey,
    FEATURED_SHORTCUT.hintKey,
  ]);
  for (const group of SHORTCUT_GROUPS) {
    keys.add(group.titleKey);
    for (const row of group.rows) {
      keys.add(row.descKey);
      if (row.macDescKey) keys.add(row.macDescKey);
      for (const alt of row.chords) {
        for (const token of alt) {
          if (token && typeof token === 'object') keys.add(token.t);
        }
      }
    }
  }
  return [...keys];
}

test('every group is well formed', () => {
  assert.ok(SHORTCUT_GROUPS.length > 0);
  const ids = new Set();
  for (const group of SHORTCUT_GROUPS) {
    assert.equal(typeof group.id, 'string');
    assert.ok(group.id.length > 0);
    assert.ok(!ids.has(group.id), `duplicate group id: ${group.id}`);
    ids.add(group.id);
    assert.match(group.titleKey, /^shortcuts\./);
    assert.ok(Array.isArray(group.rows) && group.rows.length > 0);
  }
});

test('every row is well formed', () => {
  for (const row of flattenShortcuts()) {
    assert.match(row.descKey, /^shortcuts\./);
    assert.ok(Array.isArray(row.chords) && row.chords.length > 0, row.descKey);
    for (const alt of row.chords) {
      assert.ok(Array.isArray(alt) && alt.length > 0, `empty alternative in ${row.descKey}`);
      for (const token of alt) {
        const ok =
          (typeof token === 'string' && token.length > 0) ||
          (token && typeof token === 'object' && typeof token.t === 'string');
        assert.ok(ok, `bad token in ${row.descKey}: ${JSON.stringify(token)}`);
      }
    }
    assert.equal(typeof row.source.file, 'string');
    assert.ok(row.source.marker.length > 0);
  }
});

test('the God Mode kill switch is featured first (Mati, 2026-11-02)', () => {
  assert.deepEqual(FEATURED_SHORTCUT.chords, [['Ctrl', 'Shift', 'K']]);
  assert.equal(FEATURED_SHORTCUT.descKey, 'shortcuts.killGodMode');
  assert.match(FEATURED_SHORTCUT.hintKey, /^shortcuts\./);
  // First in the flattened list, so the drift guard and the row checks
  // below cover it like any other row.
  assert.equal(flattenShortcuts()[0], FEATURED_SHORTCUT);
});

test('row descriptions are unique', () => {
  const seen = new Set();
  for (const row of flattenShortcuts()) {
    assert.ok(!seen.has(row.descKey), `duplicate descKey: ${row.descKey}`);
    seen.add(row.descKey);
  }
});

test('every referenced i18n key is defined in both pl and en', () => {
  for (const key of referencedI18nKeys()) {
    const needle = `'${key}':`;
    assert.ok(I18N_PL.includes(needle), `missing pl translation: ${key}`);
    assert.ok(I18N_EN.includes(needle), `missing en translation: ${key}`);
  }
});

test('drift guard: each source marker still exists in its file', () => {
  const cache = new Map();
  for (const row of flattenShortcuts()) {
    const { file, marker } = row.source;
    if (!cache.has(file)) cache.set(file, readRepoFile(file));
    assert.ok(
      cache.get(file).includes(marker),
      `${row.descKey}: "${marker}" no longer found in ${file} - update modules/shortcuts.js`
    );
  }
});

test('shortcuts format Ctrl as Cmd on darwin and keep Ctrl on win32', () => {
  assert.equal(formatShortcutToken('Ctrl', 'darwin'), 'Cmd');
  assert.equal(formatShortcutToken('Ctrl', 'win32'), 'Ctrl');
  assert.equal(formatShortcutToken('Alt', 'darwin'), 'Alt');
  assert.deepEqual(formatChordsForPlatform(FEATURED_SHORTCUT.chords, 'darwin'), [['Cmd', 'Shift', 'K']]);
  assert.deepEqual(formatChordsForPlatform(FEATURED_SHORTCUT.chords, 'win32'), [['Ctrl', 'Shift', 'K']]);
  assert.equal(macNoteKeyForPlatform('darwin'), 'shortcuts.macNote.mac');
  assert.equal(macNoteKeyForPlatform('win32'), 'shortcuts.macNote');

  const pasteRow = flattenShortcuts().find((r) => r.descKey === 'shortcuts.pasteShot');
  assert.equal(descKeyForPlatform(pasteRow, 'darwin'), 'shortcuts.pasteShot.mac');
  assert.equal(descKeyForPlatform(pasteRow, 'win32'), 'shortcuts.pasteShot');
});

test('terminal chords use Cmd on darwin (preserving Ctrl+C SIGINT) and Ctrl on win32', () => {
  const cmdC = { key: 'c', metaKey: true, ctrlKey: false, altKey: false, shiftKey: false };
  const ctrlC = { key: 'c', metaKey: false, ctrlKey: true, altKey: false, shiftKey: false };
  const cmdV = { key: 'v', metaKey: true, ctrlKey: false, altKey: false, shiftKey: false };
  const ctrlV = { key: 'v', metaKey: false, ctrlKey: true, altKey: false, shiftKey: false };
  const cmdShiftLeft = { key: 'ArrowLeft', metaKey: true, ctrlKey: false, altKey: false, shiftKey: true };
  const ctrlShiftLeft = { key: 'ArrowLeft', metaKey: false, ctrlKey: true, altKey: false, shiftKey: true };

  // macOS: Cmd drives copy/paste/mark; Ctrl+C stays free for SIGINT.
  assert.equal(hasPrimaryModifier(cmdC, 'darwin'), true);
  assert.equal(hasPrimaryModifier(ctrlC, 'darwin'), false);
  assert.equal(isTerminalCopyChord(cmdC, 'darwin'), true);
  assert.equal(isTerminalCopyChord(ctrlC, 'darwin'), false);
  assert.equal(isTerminalPasteChord(cmdV, 'darwin'), true);
  assert.equal(isTerminalPasteChord(ctrlV, 'darwin'), false);
  assert.equal(isTerminalMarkChord(cmdShiftLeft, 'darwin'), true);
  assert.equal(isTerminalMarkChord(ctrlShiftLeft, 'darwin'), false);

  // Windows: Ctrl continues to drive copy/paste/mark.
  assert.equal(hasPrimaryModifier(ctrlC, 'win32'), true);
  assert.equal(isTerminalCopyChord(ctrlC, 'win32'), true);
  assert.equal(isTerminalPasteChord(ctrlV, 'win32'), true);
  assert.equal(isTerminalMarkChord(ctrlShiftLeft, 'win32'), true);
});

test('Polish macOS shortcut translations carry no Polish diacritics', () => {
  const macLines = I18N_PL.split('\n').filter((l) => l.includes(".mac':"));
  assert.ok(macLines.length >= 10, 'expected macOS i18n keys in pl block');
  for (const line of macLines) {
    assert.doesNotMatch(line, /[ąćęłńóśźżĄĆĘŁŃÓŚŹŻ]/, line.trim());
  }
});
