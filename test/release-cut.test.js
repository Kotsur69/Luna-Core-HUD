// ============================================================================
// LunaCore - release cut (src/releaseCut.js) and its two ways in:
//   - the post-merge 'release' step ("Create a new release after finish",
//     orchestraFinalize.js releaseGate + orchestraPostMerge.js)
//   - "Release now" (orchestra:release-now in src/orchestraFinishIpc.js)
// git, gh, npm and the file system are fakes: nothing is pushed, built or
// published, and no real repo is touched.
// ============================================================================

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

const release = require('../src/releaseCut.js');
const { createFinalizer, releaseGate, postMergeContext, POST_MERGE_STEPS } = require('../src/orchestraFinalize.js');
const { createPostMergeServices } = require('../src/orchestraPostMerge.js');
const { buildReport } = require('../src/orchestraReport.js');
const finishIpc = require('../src/orchestraFinishIpc.js');

const REPO = path.resolve('/repo');
const LANDED = 'c'.repeat(40);
const HEAD_SHA = 'a1'.repeat(20);
const RELEASE_SHA = 'b2'.repeat(20);
const MOVED_SHA = 'd4'.repeat(20);
const README = [
  '# LunaCore',
  '',
  'Intro line.',
  '',
  '> **Current release: v0.20.0 — two accounts, one God Mode.**',
  '> - **Account failover:** store several Claude logins.',
  '>',
  '> **v0.19.0 — Luna\'s Work goes from build to launch.**',
  '> - Staging.',
  '',
  '## Rest',
  '',
].join('\n');
const SUBJECTS = [
  'feat: release after finish',
  'chore: luna wip',
  'fix(report): keep the email line',
  "Merge branch 'luna/x' into main",
  'docs: readme typo',
  'feat(gm): resend the report email',
];

/**
 * Fake git / gh / npm / fs. `opts` flips single answers to model a refusal.
 * Every call is logged as a string ('git status --porcelain', 'npm test', ...).
 */
function fakeTools(opts = {}) {
  const files = new Map([
    [path.join(REPO, 'package.json'), JSON.stringify({ name: 'lunacore', version: opts.version || '0.20.0', scripts: opts.scripts || { test: 'node --test', dist: 'electron-builder --win' } })],
    [path.join(REPO, 'package-lock.json'), '{"version":"0.20.0"}'],
    [path.join(REPO, 'README.md'), README],
  ]);
  const calls = [];
  const writes = [];
  const subjects = opts.subjects || SUBJECTS;
  let head = HEAD_SHA;
  let clock = 1000;
  let verifyAttempts = 0;
  let testsRan = false;
  const ok = (stdout = '') => ({ ok: true, code: 0, stdout, stderr: '' });
  const no = (stderr = 'failed', code = 1) => ({ ok: false, code, stdout: '', stderr });
  const fs = {
    readFileSync: (f) => {
      if (!files.has(f)) throw Object.assign(new Error(`ENOENT ${f}`), { code: 'ENOENT' });
      return files.get(f);
    },
    writeFileSync: (f, text) => {
      writes.push(f);
      files.set(f, String(text));
    },
    existsSync: (f) => files.has(f),
    lstatSync: (f) => {
      if (!files.has(f)) throw Object.assign(new Error(`ENOENT ${f}`), { code: 'ENOENT' });
      return { isFile: () => !(opts.linkedAsset && f.endsWith(opts.linkedAsset)) };
    },
    copyFileSync: (from, to) => {
      calls.push(`copy ${path.basename(from)} -> ${path.basename(to)}`);
      files.set(to, files.get(from));
    },
  };
  const gitAnswer = (args) => {
    const [cmd, ...rest] = args;
    const line = args.join(' ');
    if (cmd === 'update-index') return opts.refreshFails ? no('fatal: Unable to create index.lock: File exists.') : ok();
    if (cmd === 'status') {
      if (opts.statusFails) return no('fatal: not a git repository');
      if (testsRan && opts.statusAfterTests !== undefined) return ok(opts.statusAfterTests);
      if (opts.status !== undefined) return ok(opts.status);
      return ok(opts.dirty ? ' M src/main.js\n' : '');
    }
    if (cmd === 'symbolic-ref') return ok(`${opts.branch || 'main'}\n`);
    if (cmd === 'merge-base') return opts.notLanded ? no('') : ok();
    if (cmd === 'fetch') return opts.fetchFails ? no('fatal: unable to access https://user:ghp_abcdefghijklmnopqrstuvwxyz0123@github.com/o/r') : ok();
    if (cmd === 'rev-parse' && rest[0] === 'HEAD') return ok(`${head}
`);
    if (cmd === 'rev-list' && rest[1].startsWith('HEAD..')) return ok(`${opts.behind || 0}\n`);
    if (cmd === 'describe') return opts.noTag ? no('fatal: No names found') : ok('v0.20.0\n');
    if (cmd === 'rev-list') return ok(`${opts.count === undefined ? subjects.length : opts.count}\n`);
    if (cmd === 'log') return ok(`${subjects.join('\n')}\n`);
    if (cmd === 'rev-parse') return opts.tagExists ? ok('deadbeef\n') : no('');
    if (cmd === 'push' && opts.pushFails) return no('! [rejected] main -> main (non-fast-forward)');
    if (cmd === 'commit') head = RELEASE_SHA;
    if (['add', 'commit', 'tag', 'push'].includes(cmd)) return ok();
    return no(`unexpected git ${line}`);
  };
  const exec = async (bin, args, o) => {
    if (bin === 'git') {
      assert.deepEqual(args.slice(0, 2), ['-C', REPO]);
      calls.push(`git ${args.slice(2).join(' ')}`);
      return gitAnswer(args.slice(2));
    }
    calls.push(`${bin} ${args.join(' ')}`);
    assert.equal(o.cwd, REPO);
    if (bin === 'gh' && args[0] === 'auth') {
      if (opts.noGh) return { ok: false, code: 'ENOENT', stdout: '', stderr: '' };
      return opts.noAuth ? no('You are not logged into any GitHub hosts.') : ok('Logged in');
    }
    if (bin === 'gh' && args[0] === 'release' && args[1] === 'create') {
      const tag = args[2];
      return ok(`https://github.com/Kotsur69/Luna-Core-HUD/releases/tag/${tag}\n`);
    }
    if (bin === 'gh' && args[0] === 'release' && args[1] === 'view') {
      verifyAttempts += 1;
      const tag = args[2];
      const v = tag.replace(/^v/, '');
      const allAssets = [
        { name: 'latest.yml' },
        { name: `LunaCore-${v}-portable.exe` },
        { name: `LunaCore-Setup-${v}.exe` },
        { name: `LunaCore-Setup-${v}.exe.blockmap` },
      ];
      if (typeof opts.verifyView === 'function') return opts.verifyView(verifyAttempts, tag, allAssets);
      const isDraft = opts.verifyDraft === true;
      const assets = opts.verifyMissingAsset ? allAssets.filter((a) => a.name !== opts.verifyMissingAsset) : allAssets;
      return ok(JSON.stringify({ isDraft, assets }));
    }
    if (bin === 'gh' && args[0] === 'api' && args[1].endsWith('/releases/latest')) {
      const v = JSON.parse(files.get(path.join(REPO, 'package.json'))).version;
      const tag = `v${v}`;
      if (typeof opts.verifyLatest === 'function') return opts.verifyLatest(verifyAttempts, tag);
      const latestTag = opts.verifyLatestTag !== undefined ? opts.verifyLatestTag : tag;
      return ok(JSON.stringify({ tag_name: latestTag }));
    }
    if (bin === 'gh' && args[0] === 'release' && args[1] === 'list') {
      const drafts = Array.isArray(opts.staleDrafts) ? opts.staleDrafts : [];
      return ok(JSON.stringify(drafts.map((tagName) => ({ tagName, isDraft: true }))));
    }
    return no(`unexpected ${bin} ${args.join(' ')}`);
  };
  const shell = async (command, o) => {
    calls.push(command);
    assert.equal(o.cwd, REPO);
    if (command === 'npm test') {
      testsRan = true;
      if (opts.moved) head = MOVED_SHA;
      return { ok: !opts.redTests, output: opts.redTests ? '# fail 2' : '# pass 10', timedOut: false };
    }
    const bump = /^npm version (\S+) --no-git-tag-version$/.exec(command);
    if (bump) {
      const pkg = JSON.parse(files.get(path.join(REPO, 'package.json')));
      files.set(path.join(REPO, 'package.json'), JSON.stringify({ ...pkg, version: bump[1] }));
      return { ok: true, output: `v${bump[1]}`, timedOut: false };
    }
    const build = /^npm run dist -- -c\.directories\.output=dist\/release-v(\d+\.\d+\.\d+)$/.exec(command);
    if (build) {
      const v = JSON.parse(files.get(path.join(REPO, 'package.json'))).version;
      assert.equal(build[1], v, 'the build folder is the bumped version');
      if (opts.distFails) return { ok: false, output: opts.distFails, timedOut: false };
      const dist = (name) => path.join(REPO, 'dist', `release-v${v}`, name);
      files.set(dist(`LunaCore Setup ${v}.exe`), 'EXE');
      files.set(dist(`LunaCore Setup ${v}.exe.blockmap`), 'MAP');
      files.set(dist(`LunaCore-${v}-portable.exe`), 'PORTABLE');
      files.set(dist('latest.yml'), opts.badLatest ? `path: LunaCore Setup ${v}.exe\n` : `version: ${v}\nfiles:\n  - url: LunaCore-Setup-${v}.exe\npath: LunaCore-Setup-${v}.exe\n`);
      return { ok: true, output: 'built', timedOut: false };
    }
    return { ok: false, output: `unexpected ${command}`, timedOut: false };
  };
  const lockHolders = async (file) => {
    calls.push(`lockHolders ${file}`);
    if (opts.lockHolders instanceof Error) throw opts.lockHolders;
    return opts.lockHolders || { ok: true, holders: [] };
  };
  const sleep = async (ms) => {
    calls.push(`sleep ${ms}`);
    clock += ms;
  };
  const now = () => clock;
  return { deps: { exec, shell, fs, lockHolders, sleep, now }, calls, writes, files };
}

const cut = (tools, over = {}) => release.cutRelease({ repoPath: REPO, base: 'main', landedSha: LANDED, ...over }, tools.deps);

const assertNothingChanged = (tools) => {
  assert.deepEqual(tools.writes, [], 'no file written');
  for (const c of tools.calls) {
    assert.ok(!/^git (add|commit|tag|push)\b/.test(c), `unexpected ${c}`);
    assert.ok(!/^npm (version|run dist)/.test(c), `unexpected ${c}`);
    assert.ok(!/^gh release/.test(c), `unexpected ${c}`);
  }
};

// ---------------------------------------------------------------------------
// Pure parts
// ---------------------------------------------------------------------------

test('version bump: minor when any feat: since the last tag, else patch', () => {
  assert.equal(release.nextVersion('0.20.0', ['fix: a', 'feat(x): b']), '0.21.0');
  assert.equal(release.nextVersion('0.20.3', ['fix: a', 'docs: b']), '0.20.4');
  assert.equal(release.nextVersion('1.4.2', ['feat!: breaking']), '1.5.0');
  // A feat only inside a merge subject or a wip commit does not count.
  assert.equal(release.nextVersion('0.20.0', ["Merge branch 'feat: x'", 'chore: luna wip']), '0.20.1');
  assert.equal(release.nextVersion('v0.20.0', ['feat: a']), null);
  assert.equal(release.nextVersion('0.20', ['feat: a']), null);
});

test('notes: feat/fix subjects only, wip commits and merges left out, prefixes stripped', () => {
  const notes = release.buildNotes(SUBJECTS);
  assert.deepEqual(notes.features, ['release after finish', 'resend the report email']);
  assert.deepEqual(notes.fixes, ['keep the email line']);
  assert.equal(release.releaseTitle(notes), 'Release after finish');
  assert.equal(release.releaseTitle({ features: [], fixes: ['Stop the chip stretching.'] }), 'Stop the chip stretching');
  assert.equal(release.releaseTitle({ features: [], fixes: [] }), 'Maintenance release');
  assert.ok(release.isSkippedSubject('chore: luna wip'));
  assert.ok(release.isSkippedSubject("Merge pull request #4 from x"));
});

test('README: new current block on top, the previous one demoted, its dash kept', () => {
  const notes = release.buildNotes(SUBJECTS);
  const out = release.updateReadme(README, '0.21.0', 'release after finish', notes);
  const lines = out.split('\n');
  const at = lines.indexOf('> **Current release: v0.21.0 — release after finish.**');
  assert.equal(at, 4);
  assert.deepEqual(lines.slice(at + 1, at + 4), ['> - release after finish', '> - resend the report email', '> - Fix: keep the email line']);
  assert.equal(lines[at + 4], '>');
  assert.equal(lines[at + 5], '> **v0.20.0 — two accounts, one God Mode.**');
  assert.equal(out.match(/Current release:/g).length, 1);
  assert.ok(out.includes("> **v0.19.0 — Luna's Work goes from build to launch.**"));
  assert.ok(out.endsWith('## Rest\n'));
});

test('README without a release block gets one under the intro; long bullets wrap', () => {
  const long = 'x '.repeat(60).trim();
  const out = release.updateReadme('# App\n\nIntro.\n\n## Use\n', '1.0.0', 'first', { features: [long], fixes: [] });
  const lines = out.split('\n');
  assert.equal(lines[4], '> **Current release: v1.0.0 - first.**');
  assert.ok(lines[5].startsWith('> - x'));
  assert.ok(lines[6].startsWith('>   x'), 'continuation line indented');
  assert.ok(lines.every((l) => l.length <= 78));
});

test('release notes file and the dist asset names', () => {
  const text = release.releaseNotes('0.21.0', 'release after finish', release.buildNotes(SUBJECTS));
  assert.match(text, /^## LunaCore v0\.21\.0 - release after finish\n\n### Features\n\n- release after finish\n- resend the report email\n\n### Fixes\n\n- keep the email line\n$/);
  assert.deepEqual(release.distAssets('0.21.0'), {
    dir: 'dist/release-v0.21.0',
    setup: 'LunaCore Setup 0.21.0.exe',
    setupBlockmap: 'LunaCore Setup 0.21.0.exe.blockmap',
    dashedSetup: 'LunaCore-Setup-0.21.0.exe',
    dashedBlockmap: 'LunaCore-Setup-0.21.0.exe.blockmap',
    portable: 'LunaCore-0.21.0-portable.exe',
    latest: 'latest.yml',
    notes: 'release-notes-v0.21.0.md',
  });
});

// ---------------------------------------------------------------------------
// cutRelease
// ---------------------------------------------------------------------------

test('a release runs exactly the manual steps, in order, and never forces', async () => {
  const tools = fakeTools();
  const res = await cut(tools);
  assert.deepEqual(res, {
    ok: true,
    version: '0.21.0',
    tag: 'v0.21.0',
    title: 'Release after finish',
    url: 'https://github.com/Kotsur69/Luna-Core-HUD/releases/tag/v0.21.0',
    verified: {
      draft: false,
      latest: 'v0.21.0',
      assets: ['latest.yml', 'LunaCore-0.21.0-portable.exe', 'LunaCore-Setup-0.21.0.exe', 'LunaCore-Setup-0.21.0.exe.blockmap'],
    },
  });
  const order = (needle) => tools.calls.findIndex((c) => c.startsWith(needle));
  const steps = [
    'git status --porcelain',
    'git merge-base --is-ancestor',
    'git fetch --quiet origin refs/heads/main:refs/remotes/origin/main',
    'gh auth status',
    'npm test',
    'npm version 0.21.0 --no-git-tag-version',
    'git add -- package.json README.md package-lock.json',
    'git commit',
    'git tag -a v0.21.0',
    `git push origin ${RELEASE_SHA}:refs/heads/main`,
    'git push origin refs/tags/v0.21.0',
    'npm run dist -- -c.directories.output=dist/release-v0.21.0',
    'copy LunaCore Setup 0.21.0.exe -> LunaCore-Setup-0.21.0.exe',
    'copy LunaCore Setup 0.21.0.exe.blockmap -> LunaCore-Setup-0.21.0.exe.blockmap',
    'gh release create v0.21.0',
  ];
  const at = steps.map(order);
  assert.ok(at.every((i) => i >= 0), `missing step: ${steps[at.indexOf(-1)]}`);
  assert.deepEqual([...at].sort((a, b) => a - b), at, 'steps in order');

  assert.ok(tools.calls.includes(`git tag -a v0.21.0 -m v0.21.0 - Release after finish ${RELEASE_SHA}`), 'the tag names the release commit');
  assert.match(tools.files.get(path.join(REPO, 'dist', 'release-v0.21.0', 'release-notes-v0.21.0.md')), /^## LunaCore v0.21.0/);
  const commit = tools.calls.find((c) => c.startsWith('git commit'));
  assert.equal(commit, `git commit -m chore(release): v0.21.0 - Release after finish -m ${release.CO_AUTHOR}`);
  const gh = tools.calls.find((c) => c.startsWith('gh release'));
  assert.equal(
    gh,
    [
      'gh release create v0.21.0 --title LunaCore v0.21.0 --notes-file',
      path.join('dist', 'release-v0.21.0', 'release-notes-v0.21.0.md'),
      '--latest',
      path.join('dist', 'release-v0.21.0', 'latest.yml'),
      path.join('dist', 'release-v0.21.0', 'LunaCore-0.21.0-portable.exe'),
      path.join('dist', 'release-v0.21.0', 'LunaCore-Setup-0.21.0.exe'),
      path.join('dist', 'release-v0.21.0', 'LunaCore-Setup-0.21.0.exe.blockmap'),
    ].join(' '),
  );
  for (const c of tools.calls) {
    assert.ok(!/(^|\s)(--force|-f|--force-with-lease)(\s|$)/.test(c), `forced: ${c}`);
    assert.ok(!/^git (reset|stash|checkout|clean)\b/.test(c), `unexpected: ${c}`);
  }
  assert.match(tools.files.get(path.join(REPO, 'README.md')), /^> \*\*Current release: v0\.21\.0 — Release after finish\.\*\*$/m);
  assert.equal(JSON.parse(tools.files.get(path.join(REPO, 'package.json'))).version, '0.21.0');
  assert.equal(tools.files.get(path.join(REPO, 'dist', 'release-v0.21.0', 'LunaCore-Setup-0.21.0.exe')), 'EXE');
});

test('patch release when only fixes came since the last tag', async () => {
  const tools = fakeTools({ subjects: ['fix: one', 'chore: luna wip'] });
  const res = await cut(tools);
  assert.equal(res.version, '0.20.1');
  assert.ok(tools.calls.includes('npm version 0.20.1 --no-git-tag-version'));
});

test('refusals: nothing is written, committed, tagged, pushed, built or published', async () => {
  const cases = [
    [{ dirty: true }, {}, 'uncommitted changes:  M src/main.js'],
    [{ redTests: true }, {}, 'tests failed'],
    [{ noAuth: true }, {}, 'gh not authenticated (gh auth login)'],
    [{ noGh: true }, {}, 'gh not installed'],
    [{ notLanded: true }, {}, 'run not landed on base'],
    [{}, { landedSha: null }, 'run not landed on base'],
    [{ scripts: { test: 'node --test' } }, {}, 'no dist script in package.json'],
    [{ branch: 'feature' }, {}, 'not on main'],
    [{ behind: 2 }, {}, 'local main is behind origin'],
    [{ count: 0 }, {}, 'nothing new since v0.20.0'],
    [{ noTag: true }, {}, 'no previous v* tag'],
    [{ tagExists: true }, {}, 'v0.21.0 already exists'],
    [{ fetchFails: true }, {}, 'could not fetch origin/main'],
    [{ moved: true }, {}, 'main moved during the tests'],
    [{}, { base: '--upload-pack=x' }, 'bad base branch'],
    [{}, { repoPath: 'relative/repo' }, 'no repo'],
  ];
  for (const [opts, over, reason] of cases) {
    const tools = fakeTools(opts);
    const res = await cut(tools, over);
    assert.equal(res.ok, false, reason);
    assert.equal(res.refused, true, reason);
    assert.equal(res.reason, reason);
    assertNothingChanged(tools);
  }
});

test('red tests are checked before any change; a dirty tree before the tests run', async () => {
  const red = fakeTools({ redTests: true });
  await cut(red);
  assert.ok(red.calls.includes('npm test'));
  const dirty = fakeTools({ dirty: true });
  await cut(dirty);
  assert.ok(!dirty.calls.includes('npm test'), 'no test run on a dirty tree');
});

test('every status check is preceded by an index refresh (stat-only changes never count)', async () => {
  const tools = fakeTools();
  const res = await cut(tools);
  assert.equal(res.ok, true);
  const statusAt = tools.calls.flatMap((c, i) => (c === 'git status --porcelain' ? [i] : []));
  assert.equal(statusAt.length, 2, 'one status before and one after the tests');
  for (const i of statusAt) assert.equal(tools.calls[i - 1], 'git update-index -q --refresh', `refresh right before status #${i}`);
  assert.ok(statusAt[0] < tools.calls.indexOf('npm test') && statusAt[1] > tools.calls.indexOf('npm test'));
});

test('a dirty checkout names its paths with porcelain codes; a real change still blocks', async () => {
  const tools = fakeTools({ status: ' M config/x.local.json\r\n?? logs/run.txt\nA  src/new.js\n' });
  const res = await cut(tools);
  assert.deepEqual(res, {
    ok: false,
    refused: true,
    stage: 'status',
    reason: 'uncommitted changes:  M config/x.local.json, ?? logs/run.txt, A  src/new.js',
  });
  assert.ok(res.reason.startsWith('uncommitted changes'), 'existing prefix kept for matchers');
  assert.ok(!tools.calls.includes('npm test'));
  assertNothingChanged(tools);
  assert.deepEqual(release.releaseResult(res), { skipped: res.reason });
});

test('a rename keeps both names, each capped; token-shaped names are redacted', async () => {
  const long = `src/${'n'.repeat(150)}.js`;
  const token = ['ghp', 'A'.repeat(30)].join('_');
  const res = await cut(fakeTools({ status: `R  ${long} -> src/short.js
?? notes/${token}.txt
` }));
  assert.equal(res.reason, `uncommitted changes: R  ${long.slice(0, 100)} -> src/short.js, ?? notes/***.txt`);
  assert.ok(!res.reason.includes(token));
});

test('a dirty checkout lists at most 10 paths, then "+N more"', async () => {
  const status = Array.from({ length: 13 }, (_, i) => `?? logs/run-${i}.txt`).join('\n');
  const res = await cut(fakeTools({ status }));
  const shown = Array.from({ length: 10 }, (_, i) => `?? logs/run-${i}.txt`).join(', ');
  assert.equal(res.reason, `uncommitted changes: ${shown} (+3 more)`);
  assert.ok(!res.reason.includes('run-10'));
});

test('a checkout that turns dirty during the tests is refused with the paths', async () => {
  const tools = fakeTools({ statusAfterTests: ' M package.json\n?? coverage/out.json\n' });
  const res = await cut(tools);
  assert.equal(res.refused, true);
  assert.equal(res.stage, 'branch');
  assert.equal(res.reason, 'the checkout changed during the tests (uncommitted changes):  M package.json, ?? coverage/out.json');
  assertNothingChanged(tools);
});

test('a failed index refresh is logged, never hidden; status still decides', async () => {
  const logged = [];
  const clean = fakeTools({ refreshFails: true });
  const ok = await release.cutRelease({ repoPath: REPO, base: 'main', landedSha: LANDED }, { ...clean.deps, log: (l) => logged.push(l) });
  assert.equal(ok.ok, true, 'a clean status still releases');
  assert.ok(logged.some((l) => /update-index --refresh failed: fatal: Unable to create index\.lock/.test(l)), logged.join('\n'));

  const dirty = await cut(fakeTools({ refreshFails: true, dirty: true }));
  assert.equal(dirty.reason, 'uncommitted changes:  M src/main.js (git update-index --refresh failed: fatal: Unable to create index.lock: File exists.)');

  const broken = await cut(fakeTools({ refreshFails: true, statusFails: true }));
  assert.equal(broken.stage, 'status');
  assert.match(broken.reason, /^git status failed \(git update-index --refresh failed: fatal: Unable to create index\.lock/);
});

test('the dirty paths reach the run report and the Release now line', () => {
  const reason = `uncommitted changes: ${Array.from({ length: 10 }, (_, i) => `?? logs/a-rather-long-folder-name/run-${i}.txt`).join(', ')} (+2 more)`;
  assert.ok(reason.length > 300);
  const view = { id: 'p1', repoPath: '/r', baseBranch: 'main', packages: [], integration: { state: 'done', postMerge: { release: { skipped: reason } } } };
  assert.ok(buildReport(view, { now: 1 }).includes(`- Release skipped: ${reason}`), 'report line not cut');
  assert.equal(finishIpc.releaseLine({ ok: false, refused: true, stage: 'status', reason }), `- Release skipped: ${reason}`);
});

test('release now answers the renderer with the whole dirty-paths reason', async () => {
  const reason = `uncommitted changes: ${Array.from({ length: 10 }, (_, i) => `?? logs/a-rather-long-folder-name/run-${i}.txt`).join(', ')} (+2 more)`;
  const { ipcMain, log } = releaseIpc({ cutRelease: async () => ({ ok: false, refused: true, stage: 'status', reason }) });
  assert.deepEqual(await ipcMain.call('orchestra:release-now', 'luna'), { ok: false, reason });
  assert.equal(log.appended[0][1], `- Release skipped: ${reason}`);
});

test('latest.yml not naming the dashed setup stops before gh release', async () => {
  const tools = fakeTools({ badLatest: true });
  const res = await cut(tools);
  assert.equal(res.ok, false);
  assert.equal(res.refused, false);
  assert.equal(res.stage, 'assets');
  assert.ok(!tools.calls.some((c) => c.startsWith('gh release')));
});

test('a rejected push is a failure with its stage, never retried with force', async () => {
  const tools = fakeTools({ pushFails: true });
  const res = await cut(tools);
  assert.equal(res.ok, false);
  assert.equal(res.stage, 'push');
  assert.equal(tools.calls.filter((c) => c.startsWith('git push')).length, 1);
  assert.ok(!tools.calls.some((c) => c.startsWith('npm run dist')));
});

test('releaseResult: released / skipped (refusal) / error', () => {
  assert.deepEqual(release.releaseResult({ ok: true, version: '0.21.0', tag: 'v0.21.0', title: 't', url: 'u' }), {
    released: true, version: '0.21.0', tag: 'v0.21.0', title: 't', url: 'u',
  });
  assert.deepEqual(release.releaseResult({ ok: false, refused: true, stage: 'tests', reason: 'tests failed' }), { skipped: 'tests failed' });
  assert.deepEqual(release.releaseResult({ ok: false, refused: false, stage: 'push', reason: 'rejected' }), { error: 'push: rejected' });
});

test('unreleasedCount: commits since the last v* tag, read-only', async () => {
  const tools = fakeTools({ count: 7 });
  assert.deepEqual(await release.unreleasedCount(REPO, tools.deps), { ok: true, tag: 'v0.20.0', count: 7 });
  assert.deepEqual(await release.unreleasedCount(REPO, fakeTools({ noTag: true }).deps), { ok: false, reason: 'no previous v* tag' });
  assertNothingChanged(tools);
});

// ---------------------------------------------------------------------------
// After finish: the post-merge release step
// ---------------------------------------------------------------------------

test('releaseGate: ticked only, once per run, never on a red self-check', () => {
  const done = [{ id: 'core', state: 'pushed', merged: true, skipped: false }];
  const ctx = (over) => ({ options: { releaseAfter: true }, previous: {}, selfCheck: { tests: 'ok', syntax: 'ok', smoke: 'skipped' }, packages: done, ...over });
  assert.equal(releaseGate(ctx()), true);
  assert.equal(releaseGate(ctx({ options: {} })), false);
  assert.equal(releaseGate(ctx({ previous: { release: { released: true } } })), false);
  assert.equal(releaseGate(ctx({ previous: { release: { skipped: 'tests failed' } } })), true, 'a skipped release may run again');
  assert.equal(releaseGate(ctx({ selfCheck: { tests: 'failed' } })), 'self-check failed');
  assert.equal(releaseGate(ctx({ selfCheck: null })), 'self-check did not run');
  assert.equal(releaseGate(ctx({ selfCheck: { tests: 'skipped', syntax: 'ok', smoke: 'ok' } })), 'self-check tests did not run');
  assert.deepEqual(POST_MERGE_STEPS.map((s) => s.name), ['localBase', 'cleanup', 'supabase', 'release']);
});

test('releaseGate: an unfinished run is skipped with a reason, never released', () => {
  const ok = { selfCheck: { tests: 'ok', syntax: 'ok', smoke: 'ok' }, options: { releaseAfter: true }, previous: {} };
  const pkg = (id, state, merged, skipped = false) => ({ id, state, merged, skipped });
  const merged = pkg('core', 'pushed', true);
  for (const other of [
    pkg('ui', 'stalled', false),
    pkg('ui', 'failed', false),
    pkg('ui', 'pending', false),
    pkg('ui', 'launched', false),
    pkg('ui', 'finishing', false),
    pkg('ui', 'killed', false),
    pkg('ui', 'closed', false),
    // Pushed, but skipped from this merge pass (conflict / red verify).
    pkg('ui', 'pushed', false, true),
    // Pushed, not merged yet (no pass took it).
    pkg('ui', 'pushed', false),
  ]) {
    assert.equal(releaseGate({ ...ok, packages: [merged, other] }), 'run not finished: 1 package(s) not merged (ui)', `${other.state}`);
  }
  assert.equal(
    releaseGate({ ...ok, packages: [pkg('a', 'stalled', false), pkg('b', 'pending', false), merged] }),
    'run not finished: 2 package(s) not merged (a, b)',
  );
  assert.equal(releaseGate({ ...ok, packages: [] }), 'run not finished: no packages');
  assert.equal(releaseGate({ ...ok, packages: undefined }), 'run not finished: no packages');
  // The tick and the once-per-run guard still come first.
  assert.equal(releaseGate({ ...ok, options: {}, packages: [pkg('ui', 'stalled', false)] }), false);
  assert.equal(releaseGate({ ...ok, previous: { release: { released: true } }, packages: [pkg('ui', 'stalled', false)] }), false);
  // Every package merged (in this or an earlier pass): released.
  assert.equal(releaseGate({ ...ok, packages: [merged, pkg('ui', 'pushed', true)] }), true);
});

function finalizePlan(over = {}) {
  return {
    id: 'pabc123',
    projectId: 'proj1',
    repoPath: REPO,
    baseBranch: 'main',
    integrationMode: 'merge',
    workerModel: 'opus',
    permissionMode: 'bypassPermissions',
    notes: '',
    approvalLog: [],
    options: { releaseAfter: true },
    integration: { state: 'idle', error: null, detail: null, at: null, selfCheck: { tests: 'ok', syntax: 'ok', smoke: 'skipped', fixups: 0, tail: '' } },
    packages: [
      { id: 'core', title: 'Core', state: 'pushed', branch: 'luna/core-ab12c', dependsOn: [], verify: 'npm test', merged: false },
      { id: 'ui', title: 'UI', state: 'pushed', branch: 'luna/ui-cd34e', dependsOn: [], verify: 'npm test', merged: false },
    ],
    ...over,
  };
}

function runFinalize(plan, integrateMerge, impl) {
  const order = [];
  const reports = [];
  const finalizer = createFinalizer({
    getPlan: () => plan,
    patch: (id, fields) => Object.assign(plan.packages.find((p) => p.id === id), fields),
    commit: () => {},
    view: () => ({ ...plan, packages: plan.packages.map((p) => ({ ...p })), integration: { ...plan.integration } }),
    onRunEvent: () => {},
    now: () => 5000,
    integrateMerge,
    writeReport: (_id, text) => reports.push(text),
    postMerge: {
      updateLocalBase: async () => (order.push('localBase'), { updated: true, from: 'a'.repeat(40), to: LANDED }),
      cleanupMergedRun: async () => (order.push('cleanup'), { worktree: 'none', deleted: [], kept: [] }),
      releaseAfterMerge: async (ctx) => (order.push('release'), impl(ctx)),
    },
    sleep: async () => {},
  });
  return { finalizer, order, reports };
}

const landed = (skipped = []) => async () => ({ ok: true, merged: ['core', 'ui'].filter((id) => !skipped.some((s) => s.id === id)), skipped, headSha: LANDED });

test('ticked: after merge + local base update the release runs once and lands in the report', async () => {
  const plan = finalizePlan();
  const seen = [];
  const { finalizer, order, reports } = runFinalize(plan, landed(), (ctx) => {
    seen.push(ctx);
    return { released: true, version: '0.21.0', tag: 'v0.21.0', url: 'https://github.com/o/r/releases/tag/v0.21.0' };
  });
  await finalizer.finalize();
  assert.deepEqual(order, ['localBase', 'cleanup', 'release']);
  assert.equal(seen[0].headSha, LANDED);
  assert.equal(seen[0].results.localBase.updated, true);
  assert.equal(plan.integration.postMerge.release.released, true);
  assert.match(reports[reports.length - 1], /- Released `v0\.21\.0`: https:\/\/github\.com\/o\/r\/releases\/tag\/v0\.21\.0/);

  // A second pass (more merges) does not release again.
  plan.packages.push({ id: 'late', title: 'Late', state: 'pushed', branch: 'luna/late-1', dependsOn: [], verify: 'npm test', merged: false });
  const again = runFinalize(plan, async () => ({ ok: true, merged: ['late'], skipped: [], headSha: LANDED }), () => assert.fail('released twice'));
  await again.finalizer.finalize();
  assert.deepEqual(again.order, ['localBase', 'cleanup']);
});

test('a partial run (a package skipped from the merge) does not release; a failed run or an unticked one does not either', async () => {
  const partial = runFinalize(finalizePlan(), landed([{ id: 'ui', stage: 'conflict', detail: 'x', files: [] }]), () => assert.fail('released a partial run'));
  await partial.finalizer.finalize();
  assert.deepEqual(partial.order, ['localBase', 'cleanup']);
  assert.equal(partial.finalizer.isRunning(), false);
  assert.match(partial.reports[partial.reports.length - 1], /- Release skipped: run not finished: 1 package\(s\) not merged \(ui\)/);

  const failed = runFinalize(finalizePlan(), async () => ({ ok: false, merged: [], skipped: [], stage: 'verify', detail: 'red' }), () => assert.fail('released a failed run'));
  await failed.finalizer.finalize();
  assert.deepEqual(failed.order, []);

  const off = runFinalize(finalizePlan({ options: {} }), landed(), () => assert.fail('released without the tick'));
  await off.finalizer.finalize();
  assert.deepEqual(off.order, ['localBase', 'cleanup']);
});

test('a stalled run merges what is done but releases only once a later pass finishes the run', async () => {
  // "Finish run" while one package is stalled: the pushed one merges, no release.
  const plan = finalizePlan();
  plan.packages[1] = { ...plan.packages[1], state: 'stalled', error: 'noMarker' };
  const first = runFinalize(plan, async () => ({ ok: true, merged: ['core'], skipped: [], headSha: LANDED }), () => assert.fail('released a stalled run'));
  await first.finalizer.finalize();
  assert.deepEqual(first.order, ['localBase', 'cleanup']);
  assert.equal(plan.packages[0].merged, true);
  assert.deepEqual(plan.integration.postMerge.release.skipped, 'run not finished: 1 package(s) not merged (ui)');
  assert.notEqual(plan.integration.postMerge.release.released, true);

  // Retry -> the stalled one pushes; the next pass merges it and the run is complete.
  plan.packages[1] = { ...plan.packages[1], state: 'pushed', error: null };
  let releases = 0;
  const second = runFinalize(plan, async () => ({ ok: true, merged: ['ui'], skipped: [], headSha: LANDED }), () => {
    releases += 1;
    return { released: true, version: '0.22.0', tag: 'v0.22.0', url: 'u' };
  });
  await second.finalizer.finalize();
  assert.deepEqual(second.order, ['localBase', 'cleanup', 'release']);
  assert.equal(releases, 1);
  assert.equal(plan.integration.postMerge.release.released, true);

  // A further pass never releases the same run again.
  plan.packages.push({ id: 'late', title: 'Late', state: 'pushed', branch: 'luna/late-1', dependsOn: [], verify: 'npm test', merged: false });
  const third = runFinalize(plan, async () => ({ ok: true, merged: ['late'], skipped: [], headSha: LANDED }), () => assert.fail('released twice'));
  await third.finalizer.finalize();
  assert.deepEqual(third.order, ['localBase', 'cleanup']);
});

test('postMergeContext carries each package state for the release gate', () => {
  const plan = finalizePlan();
  plan.packages[0] = { ...plan.packages[0], merged: true };
  plan.packages[1] = { ...plan.packages[1], state: 'stalled' };
  const ctx = postMergeContext(plan, { skipped: [{ id: 'ui' }], headSha: LANDED }, 'pabc123');
  assert.deepEqual(ctx.packages.map((p) => [p.id, p.state, p.merged, p.skipped]), [
    ['core', 'pushed', true, false],
    ['ui', 'stalled', false, true],
  ]);
});

test('createPostMergeServices releases only the landed head and maps the answer', async () => {
  const asked = [];
  const services = createPostMergeServices({
    release: async (opts) => (asked.push(opts), { ok: false, refused: true, stage: 'status', reason: 'uncommitted changes' }),
  });
  const result = await services.impls.releaseAfterMerge({ repoPath: REPO, base: 'main', headSha: LANDED });
  assert.deepEqual(asked, [{ repoPath: REPO, base: 'main', landedSha: LANDED }]);
  assert.deepEqual(result, { skipped: 'uncommitted changes' });
});

test('the report says "Release skipped" / "Released" from the stored step result', () => {
  const view = (release) => ({ id: 'p1', repoPath: '/r', baseBranch: 'main', packages: [], integration: { state: 'done', postMerge: { release } } });
  assert.match(buildReport(view({ skipped: 'gh not authenticated (gh auth login)' }), { now: 1 }), /- Release skipped: gh not authenticated/);
  assert.match(buildReport(view({ released: true, tag: 'v1.2.0', url: 'https://github.com/o/r/releases/tag/v1.2.0' }), { now: 1 }), /- Released `v1\.2\.0`: https/);
  assert.match(buildReport(view({ released: true, tag: 'v1.2.0', url: 'javascript:alert(1)' }), { now: 1 }), /- Released `v1\.2\.0`: no release URL/);
  const failedReport = buildReport(view({ error: 'verify: Latest is v1.1.0, expected v1.2.0' }), { now: 1 });
  assert.match(failedReport, /## Needs you[\s\S]*- Release failed: verify: Latest is v1\.1\.0, expected v1\.2\.0/);
  assert.match(failedReport, /## After the merge[\s\S]*- Release failed: verify: Latest is v1\.1\.0, expected v1\.2\.0/);
  assert.doesNotMatch(failedReport, /- Released /);
  const draftReport = buildReport(view({ released: true, tag: 'v1.2.0', url: 'https://github.com/o/r/releases/tag/v1.2.0', staleDrafts: ['v0.28.0', 'v0.26.0'] }), { now: 1 });
  assert.match(draftReport, /## Manual actions[\s\S]*Delete stale GitHub draft release\(s\): v0\.28\.0, v0\.26\.0/);
});

// ---------------------------------------------------------------------------
// Release now (IPC) - the project id is never trusted
// ---------------------------------------------------------------------------

function fakeIpcMain() {
  const handlers = new Map();
  return { handle: (ch, fn) => handlers.set(ch, fn), call: (ch, ...args) => handlers.get(ch)({}, ...args) };
}

function releaseIpc(over = {}) {
  const log = { cuts: [], recorded: [], appended: [], confirms: [] };
  const target = {
    planId: 'pabc123', projectId: 'luna', repoPath: REPO, base: 'main', headSha: LANDED,
    landed: true, releaseAfter: false, released: false, busy: false, ...(over.target || {}),
  };
  const ipcMain = fakeIpcMain();
  finishIpc.register(ipcMain, {
    runsDir: () => null,
    resendRunEmail: async () => ({ ok: false }),
    projects: () => [{ id: 'luna', path: REPO }, { id: 'other', path: path.resolve('/other') }],
    releaseTarget: () => (over.noRun ? null : target),
    unreleasedCount: async () => ({ ok: true, count: 4, tag: 'v0.20.0' }),
    cutRelease: over.cutRelease || (async (opts) => (log.cuts.push(opts), { ok: true, version: '0.21.0', tag: 'v0.21.0', url: 'https://github.com/o/r/releases/tag/v0.21.0' })),
    releaseResult: release.releaseResult,
    recordRelease: (planId, result) => log.recorded.push([planId, result]),
    appendReport: (planId, line) => log.appended.push([planId, line]),
    confirmRelease: async (info) => (log.confirms.push(info), over.declined !== true),
  });
  return { ipcMain, log };
}

test('release now: unknown or foreign project ids, no landed run, already released are refused', async () => {
  for (const bad of [null, 7, '', '../luna', 'nope', 'x'.repeat(101)]) {
    const { ipcMain, log } = releaseIpc();
    assert.deepEqual(await ipcMain.call('orchestra:release-now', bad), { ok: false, reason: 'unknownProject' }, String(bad));
    assert.equal(log.cuts.length, 0);
  }
  const cases = [
    [{}, 'other', 'noRun'],
    [{ noRun: true }, 'luna', 'noRun'],
    [{ target: { landed: false } }, 'luna', 'run not landed on base'],
    [{ target: { released: true } }, 'luna', 'already released'],
    [{ target: { busy: true } }, 'luna', 'busy'],
    [{ target: { repoPath: path.resolve('/elsewhere') } }, 'luna', 'noRun'],
  ];
  for (const [over, id, reason] of cases) {
    const { ipcMain, log } = releaseIpc(over);
    assert.deepEqual(await ipcMain.call('orchestra:release-now', id), { ok: false, reason }, reason);
    assert.equal(log.cuts.length, 0);
    assert.equal(log.confirms.length, 0);
  }
});

test('release now asks natively first; declined means nothing runs', async () => {
  const declined = releaseIpc({ declined: true });
  assert.deepEqual(await declined.ipcMain.call('orchestra:release-now', 'luna'), { ok: false, reason: 'declined' });
  assert.deepEqual(declined.log.confirms, [{ base: 'main', count: 4 }]);
  assert.equal(declined.log.cuts.length, 0);
});

test('release now cuts the landed head, records the result on the run and in its report', async () => {
  const { ipcMain, log } = releaseIpc();
  const res = await ipcMain.call('orchestra:release-now', 'luna');
  assert.deepEqual(res, { ok: true, version: '0.21.0', tag: 'v0.21.0', url: 'https://github.com/o/r/releases/tag/v0.21.0' });
  assert.deepEqual(log.cuts, [{ repoPath: REPO, base: 'main', landedSha: LANDED }]);
  assert.equal(log.recorded[0][0], 'pabc123');
  assert.equal(log.recorded[0][1].released, true);
  assert.deepEqual(log.appended, [['pabc123', '- Released v0.21.0: https://github.com/o/r/releases/tag/v0.21.0']]);

  const refused = releaseIpc({ cutRelease: async () => ({ ok: false, refused: true, stage: 'tests', reason: 'tests failed' }) });
  assert.deepEqual(await refused.ipcMain.call('orchestra:release-now', 'luna'), { ok: false, reason: 'tests failed' });
  assert.deepEqual(refused.log.recorded[0][1], { skipped: 'tests failed' });
  assert.deepEqual(refused.log.appended[0][1], '- Release skipped: tests failed');
});

test('release now runs one at a time', async () => {
  let finish;
  const { ipcMain } = releaseIpc({ cutRelease: () => new Promise((r) => (finish = r)) });
  const first = ipcMain.call('orchestra:release-now', 'luna');
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(await ipcMain.call('orchestra:release-now', 'luna'), { ok: false, reason: 'busy' });
  finish({ ok: false, refused: true, stage: 'gh', reason: 'gh not installed' });
  assert.deepEqual(await first, { ok: false, reason: 'gh not installed' });
});

test('unreleased count: registered projects only', async () => {
  const { ipcMain } = releaseIpc();
  assert.deepEqual(await ipcMain.call('orchestra:unreleased-count', 'luna'), { ok: true, count: 4, tag: 'v0.20.0' });
  assert.deepEqual(await ipcMain.call('orchestra:unreleased-count', '../luna'), { ok: false, reason: 'unknownProject' });
  assert.deepEqual(await ipcMain.call('orchestra:unreleased-count', { id: 'luna' }), { ok: false, reason: 'unknownProject' });
});

// ---------------------------------------------------------------------------
// Hardening (security review)
// ---------------------------------------------------------------------------

test('tool output that reaches the board is redacted', async () => {
  assert.equal(release.redact('fatal: https://bob:ghp_abcdefghijklmnopqrstuvwxyz0123@github.com/o/r'), 'fatal: https://***@github.com/o/r');
  assert.equal(release.redact('token github_pat_ABCDEFGHIJKLMNOPQRSTUV_xyz leaked'), 'token *** leaked');
  const tools = fakeTools({ pushFails: true });
  const res = await cut(tools);
  assert.equal(res.stage, 'push');
  assert.doesNotMatch(res.reason, /ghp_|github_pat_/);
});

test('a dist asset that is a link is never copied or published', async () => {
  const tools = fakeTools({ linkedAsset: 'latest.yml' });
  const res = await cut(tools);
  assert.equal(res.ok, false);
  assert.equal(res.stage, 'assets');
  assert.match(res.reason, /latest\.yml missing or not a regular file/);
  assert.ok(!tools.calls.some((c) => c.startsWith('gh release') || c.startsWith('copy ')));
});

test('commit subjects lose bidi / zero-width characters before the README and the commit', () => {
  const notes = release.buildNotes(['feat: safe\u202Etxt.exe name\u200Bhere']);
  assert.equal(notes.features[0], 'safe txt.exe name here');
});

test('after a decline the release dialog does not come back for a while', async () => {
  let clock = 0;
  const confirms = [];
  const ipcMain = fakeIpcMain();
  finishIpc.register(ipcMain, {
    runsDir: () => null,
    resendRunEmail: async () => ({ ok: false }),
    projects: () => [{ id: 'luna', path: REPO }],
    releaseTarget: () => ({ planId: 'pabc123', projectId: 'luna', repoPath: REPO, base: 'main', headSha: LANDED, landed: true, released: false, busy: false }),
    cutRelease: async () => assert.fail('no release after a decline'),
    confirmRelease: async (info) => (confirms.push(info), false),
    now: () => clock,
  });
  assert.deepEqual(await ipcMain.call('orchestra:release-now', 'luna'), { ok: false, reason: 'declined' });
  clock += 5000;
  assert.deepEqual(await ipcMain.call('orchestra:release-now', 'luna'), { ok: false, reason: 'declined' });
  assert.equal(confirms.length, 1, 'no second dialog inside the cooldown');
  clock += 60 * 1000;
  await ipcMain.call('orchestra:release-now', 'luna');
  assert.equal(confirms.length, 2);
});

test('the run is checked again after the dialog: a changed board cancels the release', async () => {
  let target = { planId: 'pabc123', projectId: 'luna', repoPath: REPO, base: 'main', headSha: LANDED, landed: true, released: false, busy: false };
  const cuts = [];
  const ipcMain = fakeIpcMain();
  finishIpc.register(ipcMain, {
    runsDir: () => null,
    resendRunEmail: async () => ({ ok: false }),
    projects: () => [{ id: 'luna', path: REPO }],
    releaseTarget: () => target,
    cutRelease: async (o) => (cuts.push(o), { ok: true }),
    confirmRelease: async () => {
      // While the dialog is open a finalize starts on the run.
      target = { ...target, busy: true };
      return true;
    },
  });
  assert.deepEqual(await ipcMain.call('orchestra:release-now', 'luna'), { ok: false, reason: 'busy' });
  assert.deepEqual(cuts, []);
});

// ---------------------------------------------------------------------------
// Release title: whole words, the subject's own casing (v0.31.0 regression)
// ---------------------------------------------------------------------------

const V031_SUBJECT = 'feat(memory): God Mode run capture reports the memories a run made obsolete';

test('v0.31.0 subject: long single subject ends on a whole word with ellipsis, never mid-word', () => {
  const title = release.releaseTitle(release.buildNotes([V031_SUBJECT]));
  assert.ok(title.startsWith('God Mode'), title);
  assert.ok(title.length <= 60, title);
  assert.ok(title.endsWith('...'), title);
  const words = 'God Mode run capture reports the memories a run made obsolete'.split(' ');
  for (const word of title.replace(/\.\.\.$/, '').split(' ')) assert.ok(words.includes(word), `partial word "${word}" in "${title}"`);
  assert.equal(title, 'God Mode run capture reports the memories a run made...');
  const readme = release.updateReadme('# App\n\nIntro.\n', '0.31.0', title, { features: [V031_SUBJECT.replace(/^feat\(memory\): /, '')], fixes: [] });
  assert.ok(readme.includes(`> **Current release: v0.31.0 - ${title}**`), 'no double dot after ellipsis');
  assert.ok(!readme.includes('....'), 'no four dots in README');
});

test('releaseTitle prefers a shorter feature or fix subject before truncating with ellipsis', () => {
  const longFeat = 'feat: Ctrl+L Report models pickers for the weekly review and daily brief';
  const shortFeat = 'feat: open the charted God Mode run report';
  assert.equal(release.releaseTitle(release.buildNotes([longFeat, shortFeat])), 'Open the charted God Mode run report');

  const shortFix = 'fix: keep the email line';
  assert.equal(release.releaseTitle(release.buildNotes([longFeat, shortFix])), 'Keep the email line');

  const long = 'fix: keep the IPC payload checks in sync with the preload bridge when a renderer module reloads mid-run';
  const title = release.releaseTitle(release.buildNotes([long]));
  assert.equal(title, 'Keep the IPC payload checks in sync with the preload...');
  assert.ok(title.length <= 60);
  assert.equal(release.truncateWords('alpha beta gamma', 11), 'alpha beta');
  assert.equal(release.truncateWords('alpha beta, gamma', 12), 'alpha beta', 'trailing punctuation dropped');
  assert.equal(release.truncateWords('alpha beta gamma', 14, { ellipsis: true }), 'alpha beta...');
  assert.equal(release.truncateWords('short', 60), 'short');
  assert.equal(release.truncateWords('x'.repeat(70), 60), 'x'.repeat(70), 'never cuts inside a single oversized word');
  assert.equal(release.truncateWords(`${'x'.repeat(70)} tail`, 60, { ellipsis: true }), `${'x'.repeat(70)}...`, 'oversized first word kept whole');
  assert.equal(release.releaseTitle({ features: ['iOS widget lands'], fixes: [] }), 'IOS widget lands');
  assert.equal(release.releaseTitle({ features: ['LunaCore gets a map'], fixes: [] }), 'LunaCore gets a map');
});

test('a release from the v0.31.0 subject carries the whole-word title into the commit and the tag', async () => {
  const tools = fakeTools({ subjects: [V031_SUBJECT] });
  const res = await cut(tools);
  assert.equal(res.ok, true);
  assert.equal(res.title, 'God Mode run capture reports the memories a run made...');
  assert.ok(tools.calls.includes(`git commit -m chore(release): v0.21.0 - ${res.title} -m ${release.CO_AUTHOR}`));
});

// ---------------------------------------------------------------------------
// Build output folder, version check, EBUSY reporting
// ---------------------------------------------------------------------------

test('distCommand builds into dist/release-v<version> and refuses anything but x.y.z', () => {
  assert.equal(release.distCommand('0.31.0'), 'npm run dist -- -c.directories.output=dist/release-v0.31.0');
  for (const bad of ['0.31', 'v0.31.0', '0.31.0 && calc', '0.31.0\n', '', null, undefined, 31, '../0.1.0']) {
    assert.equal(release.distCommand(bad), null, String(bad));
  }
});

// What `npm run dist -- <args>` hands electron-builder: the dist script's own
// arguments, then everything after `--` appended to it.
const builderArgv = (script, command) => [...script.trim().split(/\s+/).slice(1), ...command.split(' -- ')[1].split(/\s+/)];
const REAL_SCRIPTS = JSON.parse(require('fs').readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8')).scripts;

test('distCommand output folder is the version folder, never dist/ or dist/win-unpacked', () => {
  const cmd = release.distCommand('0.33.0');
  const out = /-c\.directories\.output=(\S+)$/.exec(cmd)[1];
  assert.equal(out, release.distAssets('0.33.0').dir);
  assert.equal(path.posix.dirname(out), 'dist');
  assert.notEqual(path.posix.normalize(out), 'dist');
  // electron-builder writes win-unpacked INSIDE the output folder.
  const unpacked = path.posix.join(out, 'win-unpacked');
  assert.notEqual(unpacked, 'dist/win-unpacked');
  assert.ok(path.posix.relative('dist/win-unpacked', unpacked).startsWith('..'));
});

test("the repo's dist script is one electron-builder command, so the override reaches it", () => {
  assert.equal(release.distScriptProblem(REAL_SCRIPTS), null);
  assert.deepEqual(builderArgv(REAL_SCRIPTS.dist, release.distCommand('0.33.0')), ['--win', '-c.directories.output=dist/release-v0.33.0']);
});

test("electron-builder's own CLI parser puts the override into config.directories.output", () => {
  const builder = require('electron-builder/out/builder.js');
  const argv = builderArgv(REAL_SCRIPTS.dist, release.distCommand('0.33.0'));
  const parsed = builder.configureBuildCommand(builder.createYargs()).parse(argv);
  const opts = builder.normalizeOptions(parsed);
  assert.equal(opts.config.directories.output, 'dist/release-v0.33.0');
});

test('distScriptProblem: a chained, wrapped or self-configured dist script, or a pre/post step, is refused', () => {
  const ok = { dist: 'electron-builder --win' };
  assert.equal(release.distScriptProblem(ok), null);
  assert.equal(release.distScriptProblem({ dist: '  electron-builder  ' }), null);
  assert.equal(release.distScriptProblem({}), 'no dist script in package.json');
  assert.equal(release.distScriptProblem(null), 'no dist script in package.json');
  assert.equal(release.distScriptProblem({ dist: 42 }), 'no dist script in package.json');
  const notSingle = /not a single electron-builder command/;
  for (const dist of [
    'electron-builder --win && node scripts/after.js',
    'rimraf dist && electron-builder --win',
    'electron-builder --win || exit 0',
    'electron-builder --win; echo done',
    'electron-builder --win | tee build.log',
    'electron-builder --win > build.log',
    'electron-builder --win & echo',
    'electron-builder --win\nnode x.js',
    'node scripts/dist.js',
    'npx electron-builder --win',
    'electron-builder-x --win',
  ]) {
    assert.match(release.distScriptProblem({ dist }), notSingle, dist);
  }
  assert.equal(release.distScriptProblem({ dist: 'electron-builder --win -c.directories.output=dist' }), 'the dist script sets its own output folder');
  assert.match(release.distScriptProblem({ ...ok, predist: 'rimraf dist' }), /predist script/);
  assert.match(release.distScriptProblem({ ...ok, postdist: 'node x.js' }), /postdist script/);
});

test('a dist script the override cannot reach refuses the release before anything changes', async () => {
  const tools = fakeTools({ scripts: { test: 'node --test', dist: 'rimraf dist && electron-builder --win' } });
  const res = await cut(tools);
  assert.equal(res.ok, false);
  assert.equal(res.refused, true);
  assert.equal(res.stage, 'package');
  assert.match(res.reason, /not a single electron-builder command/);
  assert.ok(!tools.calls.includes('npm test'), 'refused before the tests');
  assertNothingChanged(tools);
});

test('gh release create uploads exactly latest.yml, the portable exe and the DASHED setup + blockmap, never a #label', async () => {
  const tools = fakeTools();
  const ghCalls = [];
  const exec = tools.deps.exec;
  const res = await release.cutRelease(
    { repoPath: REPO, base: 'main', landedSha: LANDED },
    {
      ...tools.deps,
      exec: (bin, args, o) => {
        if (bin === 'gh' && args[0] === 'release' && args[1] === 'create') ghCalls.push(args);
        return exec(bin, args, o);
      },
    },
  );
  assert.equal(res.ok, true);
  assert.equal(ghCalls.length, 1, 'one gh release call, no separate upload');
  const args = ghCalls[0];
  assert.equal(args[1], 'create');
  // Positional args after the tag are the assets; --title / --notes-file take a value, --latest does not.
  const VALUE_FLAGS = new Set(['--title', '--notes-file']);
  const assets = args.slice(3).filter((a, i, all) => !a.startsWith('--') && !VALUE_FLAGS.has(all[i - 1]));
  assert.deepEqual(
    assets.map((a) => path.basename(a)),
    ['latest.yml', 'LunaCore-0.21.0-portable.exe', 'LunaCore-Setup-0.21.0.exe', 'LunaCore-Setup-0.21.0.exe.blockmap'],
  );
  for (const a of assets) {
    assert.equal(path.dirname(a), path.join('dist', 'release-v0.21.0'), `${a} comes from the version folder`);
    assert.ok(!a.includes('#'), `no gh #label on ${a}`);
    assert.ok(!/\s/.test(a), `no space in ${a}`);
  }
  for (const a of args) assert.ok(!a.includes('#'), `no #label in gh args: ${a}`);
});

test('latest.yml naming the spaced setup (not the dashed one) is refused: no copy, no gh release', async () => {
  const tools = fakeTools({ badLatest: true });
  const res = await cut(tools);
  assert.equal(res.ok, false);
  assert.equal(res.stage, 'assets');
  assert.equal(res.reason, 'dist/release-v0.21.0/latest.yml does not point to LunaCore-Setup-0.21.0.exe');
  assert.ok(!tools.calls.some((c) => c.startsWith('copy ')), 'no dashed copy made');
  assert.ok(!tools.calls.some((c) => c.startsWith('gh release')));
});

test('a dist failure says the tag is already pushed; no gh release follows', async () => {
  const tools = fakeTools({ distFails: 'electron-builder\n  ⨯ cannot find icon' });
  const res = await cut(tools);
  assert.equal(res.ok, false);
  assert.equal(res.stage, 'dist');
  assert.match(res.reason, /tag v0\.21\.0 is already pushed, publish the GitHub release by hand/);
  assert.match(res.reason, /cannot find icon/);
  assert.ok(!tools.calls.some((c) => c.startsWith('lockHolders')), 'no lock lookup without EBUSY');
  assert.ok(!tools.calls.some((c) => c.startsWith('gh release')));
});

const ebusyOutput = (file) => `  ⨯ EBUSY: resource busy or locked, unlink '${file}'  failedTask=build`;
const LOCKED = path.join(REPO, 'dist', 'release-v0.21.0', 'win-unpacked', 'resources', 'app.asar');

test('an EBUSY dist failure names the holding process and the pushed tag', async () => {
  const tools = fakeTools({
    distFails: ebusyOutput(LOCKED),
    lockHolders: { ok: true, holders: [{ pid: 4242, app: 'Electron', exe: 'electron.exe' }] },
  });
  const res = await cut(tools);
  assert.equal(res.stage, 'dist');
  assert.ok(tools.calls.includes(`lockHolders ${LOCKED}`), 'the holder is asked about the locked file');
  assert.match(res.reason, /tag v0\.21\.0 is already pushed/);
  assert.match(res.reason, /EBUSY, held by electron\.exe \(pid 4242\), on dist[\\/]release-v0\.21\.0[\\/]win-unpacked[\\/]resources[\\/]app\.asar$/);
});

test('an EBUSY path outside the repo (a UNC share too) is never looked up', async () => {
  for (const outside of ['\\\\host\\share\\app.asar', path.resolve('/elsewhere/app.asar')]) {
    const tools = fakeTools({ distFails: ebusyOutput(outside) });
    const res = await cut(tools);
    assert.equal(res.stage, 'dist');
    assert.ok(!tools.calls.some((c) => c.startsWith('lockHolders')), outside);
    assert.match(res.reason, /already pushed.*EBUSY, holder not looked up \(outside the repo\)/);
  }
});

test('an EBUSY failure whose holder lookup fails or throws still answers plainly', async () => {
  const failed = await cut(fakeTools({ distFails: ebusyOutput(LOCKED), lockHolders: { ok: false, reason: 'lock holder lookup failed: lookup timed out' } }));
  assert.equal(failed.stage, 'dist');
  assert.match(failed.reason, /already pushed.*EBUSY, lock holder lookup failed: lookup timed out, on .*app\.asar$/);
  const thrown = await cut(fakeTools({ distFails: ebusyOutput(LOCKED), lockHolders: new Error('boom') }));
  assert.equal(thrown.stage, 'dist');
  assert.match(thrown.reason, /lock holder lookup failed: boom/);
  const none = await cut(fakeTools({ distFails: ebusyOutput(LOCKED) }));
  assert.match(none.reason, /holder not found/);
});

test('fileLockHolder: EBUSY path, holder lines and words are parsed; no Windows means no lookup', async () => {
  const holder = require('../src/fileLockHolder.js');
  assert.equal(holder.lockedPathOf(ebusyOutput('C:\\r\\dist\\win-unpacked\\resources\\app.asar')), 'C:\\r\\dist\\win-unpacked\\resources\\app.asar');
  assert.equal(holder.lockedPathOf("x EBUSY: resource busy or locked, open 'C:\\Users\\O'Brien\\app.asar' failedTask=build"), "C:\\Users\\O'Brien\\app.asar");
  assert.equal(holder.lockedPathOf('npm ERR! code 1'), null);
  assert.deepEqual(holder.parseHolders('4242\tElectron\telectron.exe\r\nnoise\n17\tCode\t\n'), [
    { pid: 4242, app: 'Electron', exe: 'electron.exe' },
    { pid: 17, app: 'Code', exe: '' },
  ]);
  assert.equal(holder.describeHolders([{ pid: 1, app: 'A', exe: 'a.exe' }, { pid: 2, app: 'B', exe: '' }]), 'a.exe (pid 1), B (pid 2)');
  assert.deepEqual(await holder.findLockHolders('/x/app.asar', { platform: 'linux' }), { ok: false, reason: 'lookup needs Windows' });
  const seen = [];
  const exec = (bin, args, opts, cb) => {
    seen.push({ bin, args, file: opts.env.LUNA_LOCKED_FILE, timeout: opts.timeout });
    cb(null, '4242\tElectron\telectron.exe\n', '');
  };
  const res = await holder.findLockHolders('C:\\r\\app.asar', { platform: 'win32', exec, env: {} });
  assert.deepEqual(res, { ok: true, holders: [{ pid: 4242, app: 'Electron', exe: 'electron.exe' }] });
  assert.equal(path.win32.basename(seen[0].bin), 'powershell.exe');
  assert.ok(path.win32.isAbsolute(seen[0].bin), 'the system powershell by full path');
  assert.ok(!seen[0].args.some((a) => a.includes('app.asar')), 'the path never reaches the command line');
  assert.equal(seen[0].file, 'C:\\r\\app.asar');
  assert.equal(seen[0].timeout, holder.LOOKUP_TIMEOUT_MS);
  const failing = (bin, args, opts, cb) => cb(Object.assign(new Error('spawn failed'), { killed: true }), '', '');
  assert.deepEqual(await holder.findLockHolders('C:\\r\\app.asar', { platform: 'win32', exec: failing, env: {} }), { ok: false, reason: 'lock holder lookup failed: lookup timed out' });
  const throwing = () => { throw new Error('EACCES'); };
  assert.deepEqual(await holder.findLockHolders('C:\\r\\app.asar', { platform: 'win32', exec: throwing, env: {} }), { ok: false, reason: 'lock holder lookup failed: EACCES' });
});

// ---------------------------------------------------------------------------
// Post-publish release verification + stale draft reporting
// ---------------------------------------------------------------------------

test('verifyRelease retries when Latest lags behind and succeeds once GitHub catches up', async () => {
  const tools = fakeTools({
    verifyLatest: (attempt, tag) => ({
      ok: true,
      code: 0,
      stdout: JSON.stringify({ tag_name: attempt < 3 ? 'v0.20.0' : tag }),
      stderr: '',
    }),
    staleDrafts: ['v0.28.0', 'v0.26.0', 'v0.24.0'],
  });
  const res = await cut(tools);
  assert.equal(res.ok, true);
  assert.deepEqual(res.verified, {
    draft: false,
    latest: 'v0.21.0',
    assets: ['latest.yml', 'LunaCore-0.21.0-portable.exe', 'LunaCore-Setup-0.21.0.exe', 'LunaCore-Setup-0.21.0.exe.blockmap'],
  });
  assert.deepEqual(res.staleDrafts, ['v0.28.0', 'v0.26.0', 'v0.24.0']);
  assert.equal(tools.calls.filter((c) => c.startsWith('gh release view v0.21.0')).length, 3);
  assert.equal(tools.calls.filter((c) => c.startsWith('gh api repos/Kotsur69/Luna-Core-HUD/releases/latest')).length, 3);
  assert.equal(tools.calls.filter((c) => c.startsWith('sleep ')).length, 2);
});

test('verifyRelease fails cutRelease when draft is true, an asset is missing, or Latest never updates', async () => {
  const draftRes = await cut(fakeTools({ verifyDraft: true }));
  assert.equal(draftRes.ok, false);
  assert.equal(draftRes.refused, false);
  assert.equal(draftRes.stage, 'verify');
  assert.match(draftRes.reason, /v0\.21\.0 is a draft/);
  assert.deepEqual(release.releaseResult(draftRes), { error: 'verify: v0.21.0 is a draft' });

  const missingAssetRes = await cut(fakeTools({ verifyMissingAsset: 'LunaCore-Setup-0.21.0.exe.blockmap' }));
  assert.equal(missingAssetRes.ok, false);
  assert.equal(missingAssetRes.stage, 'verify');
  assert.match(missingAssetRes.reason, /missing assets: LunaCore-Setup-0\.21\.0\.exe\.blockmap/);

  const wrongLatestRes = await cut(fakeTools({ verifyLatestTag: 'v0.20.0' }));
  assert.equal(wrongLatestRes.ok, false);
  assert.equal(wrongLatestRes.stage, 'verify');
  assert.match(wrongLatestRes.reason, /Latest is v0\.20\.0, expected v0\.21\.0/);

  // Non-object JSON (null / primitive) and invalid tags never pass verification.
  const nullJsonRes = await cut(
    fakeTools({
      verifyView: () => ({ ok: true, code: 0, stdout: 'null', stderr: '' }),
      verifyLatest: () => ({ ok: true, code: 0, stdout: 'true', stderr: '' }),
    }),
  );
  assert.equal(nullJsonRes.ok, false);
  assert.equal(nullJsonRes.stage, 'verify');
  assert.match(nullJsonRes.reason, /unexpected JSON/);

  const badTag = await release.verifyRelease({ exec: async () => assert.fail('should not exec'), sleep: async () => {}, now: () => 0 }, REPO, '--flag', [], null);
  assert.deepEqual(badTag, { ok: false, reason: 'bad tag' });
});
