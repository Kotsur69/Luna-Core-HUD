// The phone build (mobile/vite.config.js) converts only the CommonJS files its
// SHARED pattern names. A CommonJS file under src/ that the phone reaches but
// SHARED misses ships a raw `require(...)` to the browser, and the whole app
// dies at startup with "require is not defined" (a blank page).
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const MOBILE_SRC = path.join(ROOT, 'mobile', 'src');
const SRC = path.join(ROOT, 'src');

const IMPORT_RE = /(?:^|[\s;])(?:import\s[^'"]*?from\s*|import\s*|export\s[^'"]*?from\s*)['"](\.[^'"]+)['"]/g;
const REQUIRE_RE = /require\(\s*['"](\.[^'"]+)['"]\s*\)/g;

function sharedPattern() {
  const text = fs.readFileSync(path.join(ROOT, 'mobile', 'vite.config.js'), 'utf8');
  const m = text.match(/const SHARED = \/(.+)\/;/);
  assert.ok(m, 'mobile/vite.config.js no longer declares `const SHARED = /.../;`');
  return new RegExp(m[1]);
}

function listJs(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return listJs(p);
    return /\.(m?js)$/.test(e.name) ? [p] : [];
  });
}

/** Resolves a relative specifier the way Vite does for these files (.js / .mjs, or none given). */
function resolveSpec(from, spec) {
  const base = path.resolve(path.dirname(from), spec);
  for (const p of [base, `${base}.js`, `${base}.mjs`]) {
    if (fs.existsSync(p) && fs.statSync(p).isFile()) return p;
  }
  return null;
}

function specsOf(text) {
  return [...text.matchAll(IMPORT_RE), ...text.matchAll(REQUIRE_RE)].map((m) => m[1]);
}

/** Every file under src/ the phone reaches, by import or require, from mobile/src. */
function reachedSrcFiles() {
  const seen = new Set();
  const queue = listJs(MOBILE_SRC);
  const reached = [];
  while (queue.length) {
    const file = queue.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    if (file.startsWith(SRC + path.sep)) reached.push(file);
    for (const spec of specsOf(fs.readFileSync(file, 'utf8'))) {
      const next = resolveSpec(file, spec);
      if (next && !seen.has(next)) queue.push(next);
    }
  }
  return reached;
}

const isCommonJs = (text) => /module\.exports|\brequire\(\s*['"]/.test(text) && !/^export\s/m.test(text);

test('phone build: every CommonJS file the phone reaches under src/ is converted by SHARED', () => {
  const shared = sharedPattern();
  const reached = reachedSrcFiles();
  assert.ok(reached.length > 10, `the import walk found too few src files (${reached.length})`);
  const missing = reached
    .filter((f) => isCommonJs(fs.readFileSync(f, 'utf8')))
    .filter((f) => !shared.test(f))
    .map((f) => path.relative(ROOT, f).replace(/\\/g, '/'))
    .sort();
  assert.deepEqual(missing, [], `add these to SHARED in mobile/vite.config.js: ${missing.join(', ')}`);
});
