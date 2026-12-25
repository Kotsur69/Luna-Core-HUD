// Guards for the CSS animations that never end. An easing curve on one of them
// repaints the page on every display frame, all day: with four such dots on
// screen that was half of the renderer's CPU and two thirds of the GPU
// process's. So every infinite animation steps, and rests while the window is
// blurred (brand.js puts .is-blurred on <html>).

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const DIR = path.join(__dirname, '..', 'src', 'renderer');
const css = fs
  .readdirSync(DIR)
  .filter((f) => f.endsWith('.css'))
  .map((f) => fs.readFileSync(path.join(DIR, f), 'utf8'))
  .join('\n')
  .replace(/\/\*[\s\S]*?\*\//g, '');

/** Most repaints per second one endless animation may cause. */
const MAX_STEPS_PER_SECOND = 21;

/** Blinks on purpose while the window is blurred: a session waits for an approval. */
const KEEPS_GOING = new Set(['.tab__status.is-approval']);

/** Every rule with an endless animation: {selectors, name, seconds, steps}. */
function endless() {
  const rules = [];
  for (const [, selector, body] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const m = /animation:\s*([\w-]+)\s+([\d.]+)s\s+([^;]*?)\s*infinite\s*(?:;|$)/.exec(body);
    if (m) {
      const steps = /^steps\((\d+)/.exec(m[3]);
      rules.push({ selectors: selector.trim().split(/,\s*/), name: m[1], seconds: Number(m[2]), steps: steps ? Number(steps[1]) : null });
    }
  }
  return rules;
}

/** The last compound of a selector, without the :root tier conditions. */
const target = (selector) => selector.replace(/:root(?:[.:][\w-]+(?:\([^)]*\))?)*\s*/g, '').trim();

/** How many timing-function intervals the keyframes have (0-100 % = 1, with a 50 % stop = 2). */
function intervals(name) {
  const body = new RegExp(`@keyframes ${name}\\s*\\{((?:[^{}]*\\{[^{}]*\\})*)`).exec(css);
  assert.ok(body, `@keyframes ${name}`);
  return /50%/.test(body[1]) ? 2 : 1;
}

test('the stylesheets still hold the endless animations this file is about', () => {
  assert.ok(endless().length >= 11, String(endless().length));
  assert.equal(css.match(/animation:[^;]*\binfinite\b/g).length, endless().length, 'one is written in a way this test cannot read');
});

test('every endless animation steps, and slowly', () => {
  for (const { selectors, name, seconds, steps } of endless()) {
    assert.ok(steps, `${selectors[0]}: "${name}" needs steps(), not a curve`);
    const perSecond = (steps * intervals(name)) / seconds;
    assert.ok(perSecond <= MAX_STEPS_PER_SECOND, `${selectors[0]}: ${perSecond.toFixed(1)} repaints a second`);
  }
});

test('every endless animation rests while the window is blurred', () => {
  const resting = new Set();
  for (const [, selector, body] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (!/is-blurred/.test(selector) || !/animation(?:-play-state)?:\s*(?:none|paused)/.test(body)) continue;
    for (const s of selector.trim().split(/,\s*/)) resting.add(target(s));
  }
  for (const { selectors } of endless()) {
    for (const s of selectors) {
      if (!KEEPS_GOING.has(target(s))) assert.ok(resting.has(target(s)), `${target(s)} keeps running while blurred`);
    }
  }
});
