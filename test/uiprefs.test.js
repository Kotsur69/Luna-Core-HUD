// clampTermPrefs() - the pure validator behind the Terminal Appearance
// Customizer (DONE_TERMINAL_CUSTOMIZER_PLAN.md). readUiPrefs()/writeUiPrefs()
// themselves are thin fs wrappers (same category as soundManager.js/tts.js)
// and are not covered here - only the pure sanitize-a-raw-object boundary is.

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  readUiPrefs,
  defaultTermFontFamily,
  DEFAULT_TERM_FONT_WIN,
  DEFAULT_TERM_FONT_MAC,
  clampTermPrefs,
  clampAutoCompactPrefs,
  cleanCollapsed,
  cleanLayoutSizes,
  cleanRailedRegions,
  cleanCustomLayouts,
  clampModifierPrefs,
  cleanEffectsStrength,
} = require('../src/uiprefs.js');
const { loadLayouts } = require('../src/layouts.js');

const DEFAULTS = {
  termFontFamily: defaultTermFontFamily(),
  termFontSize: 14,
  termLineHeight: 1.0,
  termLetterSpacing: 0,
  termCursorStyle: 'block',
  termCursorBlink: true,
  termScrollback: 5000,
  termBgOpacity: 100,
  termBgBlur: 0,
  termBgImage: null,
  // null is a state, not an absence: "follow whatever the active theme says".
  surfaceAlphaGround: null,
  surfaceAlphaEdge: null,
  surfaceAlphaPanel: null,
  surfaceAlphaTerm: null,
  surfaceAlphaChrome: null,
};

test('readUiPrefs hands back no undefined values (allowlist drift)', () => {
  // readUiPrefs() builds an EXPLICIT object rather than spreading DEFAULTS, so
  // a key added to DEFAULTS and to writeUiPrefs but forgotten here round-trips
  // to disk and then reads back undefined - silently, because every consumer
  // just sees a missing option. That is exactly how windowMaterial reached
  // createWindow as undefined on 2026-09-13. Any undefined in the result means
  // some key is written but not read; add it to readUiPrefs().
  const prefs = readUiPrefs();
  const undef = Object.keys(prefs).filter((k) => prefs[k] === undefined);
  assert.deepStrictEqual(undef, [], `written but never read back: ${undef.join(', ')}`);
});

test('surfaceAlpha*: a number clamps and rounds, everything else is null', () => {
  // The trap this guards: Number(null) is 0, so a naive clamp would turn
  // "follow the theme" into a fully see-through layer on every read.
  assert.equal(clampTermPrefs({ surfaceAlphaPanel: 62 }).surfaceAlphaPanel, 62);
  assert.equal(clampTermPrefs({ surfaceAlphaPanel: 61.6 }).surfaceAlphaPanel, 62);
  assert.equal(clampTermPrefs({ surfaceAlphaPanel: 140 }).surfaceAlphaPanel, 100);
  assert.equal(clampTermPrefs({ surfaceAlphaPanel: -5 }).surfaceAlphaPanel, 0);
  assert.equal(clampTermPrefs({ surfaceAlphaPanel: 0 }).surfaceAlphaPanel, 0, '0% is a real value');
  for (const notANumber of [null, undefined, '', 'x', {}, []]) {
    assert.equal(
      clampTermPrefs({ surfaceAlphaPanel: notANumber }).surfaceAlphaPanel,
      null,
      `${JSON.stringify(notANumber)} must mean "follow the theme"`
    );
  }
});

test('a missing/bad input object -> pure DEFAULTS', () => {
  for (const bad of [null, undefined, 42, 'x', []]) {
    assert.deepEqual(clampTermPrefs(bad), DEFAULTS);
  }
});

test('an empty object -> pure DEFAULTS (every field independent)', () => {
  assert.deepEqual(clampTermPrefs({}), DEFAULTS);
});

test('valid values pass through unchanged', () => {
  const raw = {
    termFontFamily: 'JetBrains Mono, monospace',
    termFontSize: 18,
    termLineHeight: 1.4,
    termLetterSpacing: 2,
    termCursorStyle: 'underline',
    termCursorBlink: false,
    termScrollback: 10000,
    termBgOpacity: 80,
    termBgBlur: 6,
    termBgImage: 'data:image/png;base64,AAAA',
    surfaceAlphaGround: 0,
    surfaceAlphaEdge: 30,
    surfaceAlphaPanel: 62,
    surfaceAlphaTerm: 55,
    surfaceAlphaChrome: 20,
  };
  assert.deepEqual(clampTermPrefs(raw), raw);
});

test('termFontSize: clamps to 8-32, rounds', () => {
  assert.equal(clampTermPrefs({ termFontSize: 4 }).termFontSize, 8);
  assert.equal(clampTermPrefs({ termFontSize: 999 }).termFontSize, 32);
  assert.equal(clampTermPrefs({ termFontSize: 20.6 }).termFontSize, 21);
  assert.equal(clampTermPrefs({ termFontSize: 'nan' }).termFontSize, DEFAULTS.termFontSize);
});

test('termLineHeight: clamps to 0.8-3, no rounding', () => {
  assert.equal(clampTermPrefs({ termLineHeight: 0.1 }).termLineHeight, 0.8);
  assert.equal(clampTermPrefs({ termLineHeight: 9 }).termLineHeight, 3);
  assert.equal(clampTermPrefs({ termLineHeight: 1.25 }).termLineHeight, 1.25);
});

test('termLetterSpacing: clamps to -5..20', () => {
  assert.equal(clampTermPrefs({ termLetterSpacing: -100 }).termLetterSpacing, -5);
  assert.equal(clampTermPrefs({ termLetterSpacing: 100 }).termLetterSpacing, 20);
});

test('termScrollback: clamps negatives to 0, rejects non-numbers, rounds', () => {
  // Matches the existing clampVolume precedent: out-of-range numbers clamp
  // into range, only a non-number falls back to DEFAULT.
  assert.equal(clampTermPrefs({ termScrollback: -1 }).termScrollback, 0);
  assert.equal(clampTermPrefs({ termScrollback: 0 }).termScrollback, 0);
  assert.equal(clampTermPrefs({ termScrollback: 2500.9 }).termScrollback, 2501);
  assert.equal(clampTermPrefs({ termScrollback: 'lots' }).termScrollback, DEFAULTS.termScrollback);
});

test('termBgOpacity/termBgBlur: clamp to their own ranges', () => {
  assert.equal(clampTermPrefs({ termBgOpacity: -10 }).termBgOpacity, 0);
  assert.equal(clampTermPrefs({ termBgOpacity: 250 }).termBgOpacity, 100);
  assert.equal(clampTermPrefs({ termBgBlur: -5 }).termBgBlur, 0);
  assert.equal(clampTermPrefs({ termBgBlur: 50 }).termBgBlur, 20);
});

test('termCursorStyle: only block/underline/bar, otherwise DEFAULT', () => {
  assert.equal(clampTermPrefs({ termCursorStyle: 'bar' }).termCursorStyle, 'bar');
  assert.equal(clampTermPrefs({ termCursorStyle: 'laser' }).termCursorStyle, DEFAULTS.termCursorStyle);
  assert.equal(clampTermPrefs({ termCursorStyle: 42 }).termCursorStyle, DEFAULTS.termCursorStyle);
});

test('termCursorBlink: only boolean, otherwise DEFAULT', () => {
  assert.equal(clampTermPrefs({ termCursorBlink: false }).termCursorBlink, false);
  assert.equal(clampTermPrefs({ termCursorBlink: 'no' }).termCursorBlink, DEFAULTS.termCursorBlink);
});

test('termFontFamily: empty/bad string -> DEFAULT, whitespace also rejected', () => {
  assert.equal(clampTermPrefs({ termFontFamily: '' }).termFontFamily, DEFAULTS.termFontFamily);
  assert.equal(clampTermPrefs({ termFontFamily: '   ' }).termFontFamily, DEFAULTS.termFontFamily);
  assert.equal(clampTermPrefs({ termFontFamily: 42 }).termFontFamily, DEFAULTS.termFontFamily);
  assert.equal(clampTermPrefs({ termFontFamily: 'Fira Code' }).termFontFamily, 'Fira Code');
});

test('termBgImage: only a data:image/ string, otherwise null (CSP img-src)', () => {
  assert.equal(clampTermPrefs({}).termBgImage, null);
  assert.equal(clampTermPrefs({ termBgImage: null }).termBgImage, null);
  assert.equal(clampTermPrefs({ termBgImage: 'file:///C:/photo.png' }).termBgImage, null);
  assert.equal(clampTermPrefs({ termBgImage: 'not an image' }).termBgImage, null);
  assert.equal(clampTermPrefs({ termBgImage: 42 }).termBgImage, null);
  assert.equal(
    clampTermPrefs({ termBgImage: 'data:image/png;base64,AAAA' }).termBgImage,
    'data:image/png;base64,AAAA'
  );
});

// ---- Feature #4: auto-compact trigger mode --------------------------------
//
// Same reject-and-repair boundary as clampTermPrefs: an out-of-range number
// clamps into range, a non-number falls back to its default, every field
// independent. The arm TOGGLE is not here - it stays per-session.

const AC_DEFAULTS = {
  autoCompactMode: 'context',
  autoCompactEveryTurns: 20,
  autoCompactAfterMinutes: 30,
};

test('clampAutoCompactPrefs: a missing/bad input object -> pure DEFAULTS', () => {
  for (const bad of [null, undefined, 42, 'x', []]) {
    assert.deepEqual(clampAutoCompactPrefs(bad), AC_DEFAULTS);
  }
});

test('clampAutoCompactPrefs: an empty object -> pure DEFAULTS', () => {
  assert.deepEqual(clampAutoCompactPrefs({}), AC_DEFAULTS);
});

test('clampAutoCompactPrefs: valid values pass through unchanged', () => {
  const raw = {
    autoCompactMode: 'turns',
    autoCompactEveryTurns: 12,
    autoCompactAfterMinutes: 45,
  };
  assert.deepEqual(clampAutoCompactPrefs(raw), raw);
});

test('clampAutoCompactPrefs: mode must be context/turns/time, else context', () => {
  assert.equal(clampAutoCompactPrefs({ autoCompactMode: 'time' }).autoCompactMode, 'time');
  assert.equal(clampAutoCompactPrefs({ autoCompactMode: 'nonsense' }).autoCompactMode, 'context');
  assert.equal(clampAutoCompactPrefs({ autoCompactMode: 7 }).autoCompactMode, 'context');
});

test('clampAutoCompactPrefs: everyTurns clamps to 1..999, rounds, rejects non-numbers', () => {
  assert.equal(clampAutoCompactPrefs({ autoCompactEveryTurns: 0 }).autoCompactEveryTurns, 1);
  assert.equal(clampAutoCompactPrefs({ autoCompactEveryTurns: -5 }).autoCompactEveryTurns, 1);
  assert.equal(clampAutoCompactPrefs({ autoCompactEveryTurns: 5000 }).autoCompactEveryTurns, 999);
  assert.equal(clampAutoCompactPrefs({ autoCompactEveryTurns: 12.7 }).autoCompactEveryTurns, 13);
  assert.equal(clampAutoCompactPrefs({ autoCompactEveryTurns: 'lots' }).autoCompactEveryTurns, 20);
});

test('clampAutoCompactPrefs: afterMinutes clamps to 1..1440, rounds, rejects non-numbers', () => {
  assert.equal(clampAutoCompactPrefs({ autoCompactAfterMinutes: 0 }).autoCompactAfterMinutes, 1);
  assert.equal(clampAutoCompactPrefs({ autoCompactAfterMinutes: 99999 }).autoCompactAfterMinutes, 1440);
  assert.equal(clampAutoCompactPrefs({ autoCompactAfterMinutes: 30.4 }).autoCompactAfterMinutes, 30);
  // Matches clampTermPrefs' precedent: Number('soon') is NaN -> fall back; a
  // numeric-ish value clamps instead (readUiPrefs also type-guards the key).
  assert.equal(clampAutoCompactPrefs({ autoCompactAfterMinutes: 'soon' }).autoCompactAfterMinutes, 30);
});

// ---- C2: collapsed / layoutSizes -------------------------------------------
//
// Same reject-don't-repair boundary as clampTermPrefs above. Both of these come
// out of a hand-editable file AND back in over IPC, and layoutSizes ends up in
// an inline style, so neither may be trusted on the way through.

test('cleanCollapsed: keeps ids, drops junk, dedupes', () => {
  assert.deepEqual(cleanCollapsed(['ports', 'ports', '', null, 42, 'todo']), ['ports', 'todo']);
});

// The whole left rail of the `classic` layout. A fresh HUD opens tidy and the
// user unfolds what they use; see the comment on DEFAULTS.collapsed.
const LEFT_RAIL = ['actions', 'appearance', 'project', 'profile', 'setup', 'cheatsheets', 'prompts', 'skills', 'memory'];

test('cleanCollapsed: nothing stored means the first-run left rail, folded', () => {
  for (const missing of [null, undefined, 'ports', 42, {}]) {
    assert.deepEqual(cleanCollapsed(missing), LEFT_RAIL);
  }
});

test('cleanCollapsed: the first-run defaults are the classic left rail exactly', () => {
  // Read from the real layout config rather than a second copy of the list, so
  // adding a widget to the left rail fails here instead of silently shipping
  // that one panel open on every new install.
  const classic = loadLayouts().layouts.find((l) => l.id === 'classic');
  assert.deepEqual([...cleanCollapsed(null)].sort(), [...classic.slots.left].sort());
});

test('cleanCollapsed: the live readout is never folded by default', () => {
  const first = cleanCollapsed(null);
  for (const live of ['context', 'usage', 'telemetry', 'terminal']) {
    assert.equal(first.includes(live), false, `${live} must ship open`);
  }
});

test('cleanCollapsed: an arranged list wins over the defaults, empty included', () => {
  // An empty array is "I opened everything", not "nothing stored" - the second
  // launch after unfolding the rail must not fold it all back up.
  assert.deepEqual(cleanCollapsed([]), []);
  assert.deepEqual(cleanCollapsed(['skills']), ['skills']);
});

test('cleanCollapsed: the defaults array cannot be mutated by a caller', () => {
  cleanCollapsed(null).push('terminal');
  assert.equal(cleanCollapsed(null).includes('terminal'), false);
});

test('cleanCollapsed: caps the list and the id length', () => {
  const many = Array.from({ length: 200 }, (_v, i) => `w${i}`);
  assert.equal(cleanCollapsed(many).length, 64);
  assert.deepEqual(cleanCollapsed(['x'.repeat(65)]), []);
});

test('cleanLayoutSizes: keeps a plausible columns string', () => {
  assert.deepEqual(cleanLayoutSizes({ classic: '300px 1fr 280px' }), {
    classic: '300px 1fr 280px',
  });
});

test('cleanLayoutSizes: drops anything that could carry CSS of its own', () => {
  assert.deepEqual(cleanLayoutSizes({ classic: '1fr; background: url(http://x)' }), {});
  assert.deepEqual(cleanLayoutSizes({ classic: 'var(--x) 1fr' }), {});
  assert.deepEqual(cleanLayoutSizes({ classic: 'x'.repeat(200) }), {});
  assert.deepEqual(cleanLayoutSizes({ classic: 42 }), {});
  assert.deepEqual(cleanLayoutSizes({ classic: '' }), {});
});

test('cleanLayoutSizes: a non-object is an empty map', () => {
  for (const bad of [null, undefined, 'classic', 42, ['1fr']]) {
    assert.deepEqual(cleanLayoutSizes(bad), {});
  }
});

// ---- clampModifierPrefs (v0.10) -------------------------------------------
// The four axes are a pure whitelist per axis, and deliberately the strictest
// clamp in this file. An id that is not on the list has no [data-*] block in
// styles.css to match, so letting one through would not produce a wrong look -
// it would produce the DEFAULT look while the prefs file and the Settings
// select both insist otherwise. Silent disagreement is the thing to block.

const MOD_DEFAULTS = { density: 'cozy', fontPack: 'theme', glow: 'full', motion: 'full' };

test('clampModifierPrefs: a missing/bad input object -> pure DEFAULTS', () => {
  for (const bad of [null, undefined, 42, 'x', []]) {
    assert.deepEqual(clampModifierPrefs(bad), MOD_DEFAULTS);
  }
});

test('clampModifierPrefs: an empty object -> pure DEFAULTS', () => {
  assert.deepEqual(clampModifierPrefs({}), MOD_DEFAULTS);
});

test('clampModifierPrefs: valid ids pass through unchanged', () => {
  const raw = { density: 'dense', fontPack: 'mono', glow: 'off', motion: 'reduced' };
  assert.deepEqual(clampModifierPrefs(raw), raw);
});

test('clampModifierPrefs: every default is the no-op value', () => {
  // Not cosmetic: it is what makes an existing install render exactly as it did
  // before v0.10, and what lets modifiers.js write no attribute at all.
  assert.equal(MOD_DEFAULTS.density, 'cozy');
  assert.equal(MOD_DEFAULTS.fontPack, 'theme');
  assert.deepEqual(clampModifierPrefs({}), MOD_DEFAULTS);
});

test('clampModifierPrefs: an unknown id costs its own axis, not the others', () => {
  const out = clampModifierPrefs({ density: 'ultra', fontPack: 'mono', glow: 'off' });
  assert.equal(out.density, 'cozy');
  assert.equal(out.fontPack, 'mono');
  assert.equal(out.glow, 'off');
  assert.equal(out.motion, 'full');
});

test('clampModifierPrefs: a value from the wrong axis is still rejected', () => {
  // `dense` is a real id - just not one this axis has a block for.
  assert.equal(clampModifierPrefs({ glow: 'dense' }).glow, 'full');
  assert.equal(clampModifierPrefs({ density: 'off' }).density, 'cozy');
});

// ---- v0.10 3.4: railedRegions ----------------------------------------------
//
// Same reject-don't-repair boundary as the rest of this file. A region name is
// deliberately NOT checked against a preset here - panels.js resolves names
// against the live layout and finds no column for a stale one, which is the
// only place that actually knows which regions exist.

test('cleanRailedRegions: a missing or bad input -> nothing railed', () => {
  for (const bad of [null, undefined, 42, 'x', []]) {
    assert.deepEqual(cleanRailedRegions(bad), {});
  }
});

test('cleanRailedRegions keeps a well-formed map and dedupes within a preset', () => {
  assert.deepEqual(cleanRailedRegions({ classic: ['right', 'right', 'left'] }), {
    classic: ['right', 'left'],
  });
});

test('cleanRailedRegions drops an empty list rather than persisting noise', () => {
  // Otherwise the file grows one key per preset the user has ever opened.
  assert.deepEqual(cleanRailedRegions({ classic: [], focus: ['side'] }), { focus: ['side'] });
});

test('cleanRailedRegions rejects anything that is not id-shaped', () => {
  assert.deepEqual(cleanRailedRegions({ classic: ['ok', '', 42, 'x'.repeat(65)] }), {
    classic: ['ok'],
  });
  assert.deepEqual(cleanRailedRegions({ '': ['side'] }), {});
  assert.deepEqual(cleanRailedRegions({ classic: 'right' }), {});
  assert.deepEqual(cleanRailedRegions({ classic: null }), {});
});

test('cleanRailedRegions caps how much one hand-edited preset may store', () => {
  const many = [...Array(40)].map((_, i) => `r${i}`);
  assert.equal(cleanRailedRegions({ classic: many }).classic.length, 16);
});

// ---- cleanCustomLayouts (v0.10 4.2) -----------------------------------------
//
// The boundary this file draws is deliberately shallow: shape and size only.
// Whether a saved layout MEANS anything is normalizeLayout()'s call, made when
// it is loaded - so a spec that is structurally fine but semantically doomed
// (ragged areas, no terminal) must still survive the write. Storing it and
// dropping it at load is what lets the rules change without stranding a file.

/** A structurally valid saved layout; tests override one field at a time. */
function saved(over = {}) {
  return {
    label: { pl: 'Moj uklad', en: 'My setup' },
    grid: { columns: '300px 1fr', rows: '1fr', areas: ['side main'] },
    slots: { side: ['appearance'], main: ['terminal'] },
    ...over,
  };
}

test('cleanCustomLayouts: a missing or bad input -> nothing saved', () => {
  for (const bad of [undefined, null, 42, 'x', [], true]) {
    assert.deepEqual(cleanCustomLayouts(bad), {});
  }
});

test('cleanCustomLayouts passes a valid entry through', () => {
  const out = cleanCustomLayouts({ 'my-setup': saved() });
  assert.deepEqual(out['my-setup'].grid.areas, ['side main']);
  assert.deepEqual(out['my-setup'].label, { pl: 'Moj uklad', en: 'My setup' });
  assert.deepEqual(out['my-setup'].slots, { side: ['appearance'], main: ['terminal'] });
});

test('cleanCustomLayouts accepts a plain string label', () => {
  const out = cleanCustomLayouts({ mine: saved({ label: 'Mine' }) });
  assert.equal(out.mine.label, 'Mine');
});

test('cleanCustomLayouts falls back to the id when the label is unusable', () => {
  // An entry with no readable name is still a layout; losing it over its label
  // would be a worse outcome than showing the id in the picker.
  for (const label of [undefined, null, 42, {}, { de: 'Nein' }, '   ']) {
    assert.equal(cleanCustomLayouts({ mine: saved({ label }) }).mine.label, 'mine');
  }
});

test('cleanCustomLayouts requires a grid with columns, rows and areas', () => {
  assert.deepEqual(cleanCustomLayouts({ mine: saved({ grid: undefined }) }), {});
  assert.deepEqual(cleanCustomLayouts({ mine: saved({ grid: { columns: '1fr' } }) }), {});
  assert.deepEqual(
    cleanCustomLayouts({ mine: saved({ grid: { columns: '1fr', rows: '1fr', areas: [] } }) }),
    {}
  );
});

test('cleanCustomLayouts rejects a columns string that is not track-shaped', () => {
  // Same coarse gate as layoutSizes: this is the "do not persist a novel" pass,
  // not the strict grammar that decides what may reach an inline style.
  const bad = saved({ grid: { columns: 'url(evil)', rows: '1fr', areas: ['side main'] } });
  assert.deepEqual(cleanCustomLayouts({ mine: bad }), {});
});

test('cleanCustomLayouts drops area rows that are not area-shaped', () => {
  const out = cleanCustomLayouts({
    mine: saved({ grid: { columns: '1fr 1fr', rows: '1fr 1fr', areas: ['a b', 42, '', 'c d'] } }),
  });
  assert.deepEqual(out.mine.grid.areas, ['a b', 'c d']);
});

test('cleanCustomLayouts keeps the CSS null cell', () => {
  const out = cleanCustomLayouts({
    mine: saved({ grid: { columns: '1fr 1fr', rows: '1fr', areas: ['main .'] } }),
  });
  assert.deepEqual(out.mine.grid.areas, ['main .']);
});

test('cleanCustomLayouts requires at least one usable slot', () => {
  assert.deepEqual(cleanCustomLayouts({ mine: saved({ slots: undefined }) }), {});
  assert.deepEqual(cleanCustomLayouts({ mine: saved({ slots: {} }) }), {});
});

test('cleanCustomLayouts refuses to file one widget under two slots', () => {
  // cleanWidgetSlots owns this rule; the reuse is the point of the test.
  const out = cleanCustomLayouts({
    mine: saved({ slots: { side: ['appearance'], main: ['terminal', 'appearance'] } }),
  });
  assert.deepEqual(out.mine.slots, { side: ['appearance'], main: ['terminal'] });
});

test('cleanCustomLayouts keeps chrome only when it names something', () => {
  assert.equal(cleanCustomLayouts({ mine: saved() }).mine.chrome, undefined);
  assert.deepEqual(cleanCustomLayouts({ mine: saved({ chrome: { brand: 'side' } }) }).mine.chrome, {
    brand: 'side',
  });
  assert.equal(
    cleanCustomLayouts({ mine: saved({ chrome: { brand: 42 } }) }).mine.chrome,
    undefined
  );
});

test('cleanCustomLayouts stores a spec normalizeLayout will later reject', () => {
  // Ragged areas: valid shape, invalid layout. It must SURVIVE the write and be
  // dropped at load, so tightening the rules later cannot strand a saved file.
  const ragged = saved({ grid: { columns: '1fr 1fr', rows: '1fr 1fr', areas: ['a b', 'c'] } });
  assert.deepEqual(cleanCustomLayouts({ mine: ragged }).mine.grid.areas, ['a b', 'c']);
});

test('cleanCustomLayouts caps how many layouts a hand-edited file may hold', () => {
  const many = {};
  for (let i = 0; i < 40; i += 1) many[`l${i}`] = saved();
  assert.equal(Object.keys(cleanCustomLayouts(many)).length, 16);
});

test('cleanCustomLayouts caps how many area rows one layout may hold', () => {
  const areas = [...Array(40)].map(() => 'side main');
  const out = cleanCustomLayouts({
    mine: saved({ grid: { columns: '1fr 1fr', rows: '1fr', areas } }),
  });
  assert.equal(out.mine.grid.areas.length, 12);
});

test('cleanCustomLayouts rejects an id that is not id-shaped', () => {
  assert.deepEqual(cleanCustomLayouts({ '': saved() }), {});
  assert.deepEqual(cleanCustomLayouts({ ['x'.repeat(65)]: saved() }), {});
});

// ---- effectsStrength: the Appearance panel's global texture slider ----------

test('cleanEffectsStrength keeps an integer 0..100, including both ends', () => {
  for (const ok of [0, 1, 55, 99, 100]) assert.equal(cleanEffectsStrength(ok), ok);
});

test('cleanEffectsStrength turns anything else into the default 100', () => {
  // 0 is a deliberate "no texture at all", so the fallback must never be a
  // coercion that could land there by accident (Number(null) is 0).
  for (const bad of [-1, 101, 55.5, '50', null, undefined, NaN, Infinity, {}, [], true]) {
    assert.equal(cleanEffectsStrength(bad), 100, `${String(bad)} must read as the default`);
  }
});

test('readUiPrefs always hands back a valid effectsStrength', () => {
  const { effectsStrength } = readUiPrefs();
  assert.ok(Number.isInteger(effectsStrength) && effectsStrength >= 0 && effectsStrength <= 100);
});

// --- usageVisibility (Settings -> Usage limits shown) ------------------------------

const { cleanUsageVisibility, USAGE_VISIBILITY_DEFAULTS } = require('../src/usagevisibility.js');

test('cleanUsageVisibility: missing or garbage -> Claude tab Claude only, agy tab Google only', () => {
  const defaults = { claudeTab: { claude: true, google: false }, agyTab: { claude: false, google: true } };
  for (const raw of [undefined, null, 'all', 42, [], { claudeTab: 'x', agyTab: [true] }]) {
    assert.deepEqual(cleanUsageVisibility(raw), defaults, JSON.stringify(raw));
  }
  assert.deepEqual(cleanUsageVisibility(USAGE_VISIBILITY_DEFAULTS), defaults);
});

test('cleanUsageVisibility keeps valid choices for each tab kind independently', () => {
  assert.deepEqual(
    cleanUsageVisibility({ claudeTab: { claude: true, google: true }, agyTab: { claude: true, google: true } }),
    { claudeTab: { claude: true, google: true }, agyTab: { claude: true, google: true } },
  );
  assert.deepEqual(
    cleanUsageVisibility({ claudeTab: { claude: false, google: true } }),
    { claudeTab: { claude: false, google: true }, agyTab: { claude: false, google: true } },
  );
});

test('cleanUsageVisibility repairs non-booleans per field and an all-off tab to its default', () => {
  const out = cleanUsageVisibility({
    claudeTab: { claude: 'yes', google: true, extra: 1 },
    agyTab: { claude: false, google: false },
    other: { claude: true },
  });
  assert.deepEqual(out, { claudeTab: { claude: true, google: true }, agyTab: { claude: false, google: true } });
});

test('readUiPrefs always hands back a valid usageVisibility', () => {
  const { usageVisibility } = readUiPrefs();
  assert.deepEqual(usageVisibility, cleanUsageVisibility(usageVisibility));
});

test('defaultTermFontFamily and clampTermPrefs pick native font defaults for darwin vs win32', () => {
  assert.equal(defaultTermFontFamily({ platform: 'darwin' }), DEFAULT_TERM_FONT_MAC);
  assert.equal(defaultTermFontFamily({ platform: 'win32' }), DEFAULT_TERM_FONT_WIN);
  assert.match(DEFAULT_TERM_FONT_MAC, /SF Mono/);
  assert.doesNotMatch(DEFAULT_TERM_FONT_MAC, /Cascadia|Consolas/);
  assert.equal(clampTermPrefs({}, { platform: 'darwin' }).termFontFamily, DEFAULT_TERM_FONT_MAC);
  assert.equal(clampTermPrefs({}, { platform: 'win32' }).termFontFamily, DEFAULT_TERM_FONT_WIN);
  assert.equal(clampTermPrefs({ termFontFamily: 'JetBrains Mono' }, { platform: 'darwin' }).termFontFamily, 'JetBrains Mono');
});
