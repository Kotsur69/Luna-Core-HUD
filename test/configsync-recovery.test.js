// ============================================================================
// LunaCore - config sync after a lost or broken file (src/configsync.js)
// ----------------------------------------------------------------------------
// A broken file that was saved over, or a file that is gone, must not reach the
// other PCs as deletions: that provider takes its entries back from its peers.
// Real removals still sync. Two simulated PCs in temp folders, fake cloud.
// ============================================================================

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createConfigSync } = require('../src/configsync.js');
const { createProjectsProvider } = require('../src/projectsync.js');
const { createNewsProvider, createMissionProjectsProvider } = require('../src/missionsync.js');
const { createHostDefaultProvider } = require('../src/hostdefault.js');
const { saveJson } = require('../src/safefile.js');
const news = require('../src/missionnewsstore.js');
const pins = require('../src/missionprojects.js');
const rows = require('../src/cloudrows.js');

const BASE = { activeProject: 'home', projects: [{ id: 'home', label: 'Home', path: '~' }, { id: 'shipped', label: 'Shipped', path: '~/shipped' }] };
const BROKEN = '{"oops":';

function fakeCloud() {
  const mirror = {};
  return {
    mirror,
    peers: () => [rows.lifePeer(mirror)],
    publish(doc) {
      for (const x of rows.lifeUnits(doc)) {
        if (mirror[x.k] && !(x.u > mirror[x.k].u)) continue;
        mirror[x.k] = { v: x.v, u: x.u, d: x.d };
      }
    },
  };
}

function pc(cloud, clock) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-recovery-'));
  const file = (name) => path.join(dir, name);
  const files = {
    projects: file('projects.local.json'),
    news: file('mission-news.local.json'),
    pins: file('mission-projects.local.json'),
    host: file('host-default.local.json'),
  };
  fs.writeFileSync(file('projects.json'), JSON.stringify(BASE));
  const sync = createConfigSync({
    providers: [
      createProjectsProvider({ baseFile: file('projects.json'), localFile: files.projects, remoteOf: () => null }),
      createNewsProvider(files.news),
      createMissionProjectsProvider(files.pins),
      createHostDefaultProvider(files.host),
    ],
    metaFile: file('config-sync.local.json'),
    now: () => clock.t,
    extraPeers: () => cloud.peers(),
    onPublish: (doc) => cloud.publish(doc),
  });
  const read = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
  return {
    files,
    sync: () => {
      clock.t += 60_000;
      return sync.syncOnce();
    },
    read,
    addProject(id) {
      const doc = fs.existsSync(files.projects) && fs.readFileSync(files.projects, 'utf8') !== BROKEN ? read(files.projects) : {};
      saveJson(files.projects, { ...doc, projects: [...(doc.projects || []), { id, label: id, path: `~/${id}` }] });
    },
    projects: () => (read(files.projects).projects || []).map((p) => p.id).sort(),
    queries: () => news.loadNews(files.news).topics.map((x) => x.query).sort(),
    pinned: () => pins.loadProjects(files.pins).pinned.map((p) => p.key).sort(),
  };
}

const topic = (id) => ({ id: `t-${id}`, query: id, platforms: [news.TOPIC_PLATFORMS[0]] });
const pin = (name) => ({ key: `git:github.com/kotsur69/${name}`, name, folders: [] });

/** Two PCs that both hold the same projects, news topic, pin and default host. */
function synced() {
  const cloud = fakeCloud();
  const clock = { t: Date.UTC(2026, 9, 15, 12) };
  const a = pc(cloud, clock);
  const b = pc(cloud, clock);
  a.addProject('alpha');
  news.saveNews({ sources: [], topics: [topic('rust')] }, a.files.news);
  pins.setPinned([pin('one')], a.files.pins);
  fs.writeFileSync(a.files.host, '{"machine":"DESK"}');
  a.sync();
  b.sync();
  a.sync();
  const gone = () => Object.entries(cloud.mirror).filter(([, row]) => row.d !== null).map(([k]) => k);
  return { cloud, clock, a, b, gone };
}

/** Sets the file's time to the fake clock, as a save at that moment would. */
const touch = (file, clock) => fs.utimesSync(file, new Date(clock.t), new Date(clock.t));

test('saving over broken files deletes nothing elsewhere and brings the entries back', () => {
  const { clock, a, b, gone } = synced();
  for (const f of [a.files.projects, a.files.news, a.files.pins]) fs.writeFileSync(f, BROKEN);
  clock.t += 1000;
  a.addProject('beta');
  news.saveNews({ sources: [], topics: [topic('zig')] }, a.files.news);
  pins.setPinned([pin('two')], a.files.pins);
  for (const f of [a.files.projects, a.files.news, a.files.pins]) touch(f, clock);
  a.sync();
  b.sync();
  a.sync();
  assert.deepEqual(gone(), []);
  for (const p of [a, b]) {
    assert.deepEqual(p.projects().filter((id) => id !== 'home' && id !== 'shipped'), ['alpha', 'beta']);
    assert.deepEqual(p.queries(), ['rust', 'zig']);
    assert.deepEqual(p.pinned(), [pin('one').key, pin('two').key]);
  }
});

test('it settles after one pass: later removals sync although the broken copy stays', () => {
  const { a, b } = synced();
  fs.writeFileSync(a.files.news, BROKEN);
  news.saveNews({ sources: [], topics: [] }, a.files.news);
  a.sync();
  assert.deepEqual(a.queries(), ['rust']);
  assert.deepEqual(a.sync(), []);
  news.saveNews({ sources: [], topics: [] }, a.files.news);
  a.sync();
  b.sync();
  assert.deepEqual(a.queries(), []);
  assert.deepEqual(b.queries(), []);
});

test('a project removed after the break is still removed everywhere', () => {
  const { a, b, gone } = synced();
  fs.writeFileSync(a.files.projects, BROKEN);
  saveJson(a.files.projects, { projects: [], removedIds: ['shipped'] });
  a.sync();
  b.sync();
  assert.deepEqual(gone(), ['proj:entry:shipped']);
  assert.deepEqual(b.projects(), ['alpha']);
});

test('missing files are restored from the peers, not spread as deletions', () => {
  const { a, b, gone } = synced();
  for (const f of Object.values(a.files)) fs.rmSync(f);
  a.sync();
  b.sync();
  assert.deepEqual(gone(), []);
  for (const p of [a, b]) {
    assert.ok(p.projects().includes('alpha'));
    assert.deepEqual(p.queries(), ['rust']);
    assert.deepEqual(p.pinned(), [pin('one').key]);
    assert.equal(p.read(p.files.host).machine, 'DESK');
  }
});

test('a normal removal still syncs as a deletion', () => {
  const { a, b, gone } = synced();
  news.saveNews({ sources: [], topics: [] }, a.files.news);
  pins.setPinned([], a.files.pins);
  a.sync();
  b.sync();
  assert.deepEqual(gone().sort(), ['news:topic:t-rust', 'proj:pinned']);
  assert.deepEqual(b.queries(), []);
  assert.deepEqual(b.pinned(), []);
});

test('a removed shipped default stays removed after a break; a real re-add wins', () => {
  const { a, b, clock } = synced();
  saveJson(a.files.projects, { ...a.read(a.files.projects), removedIds: ['shipped'] });
  a.sync();
  b.sync();
  a.sync();
  fs.writeFileSync(a.files.projects, BROKEN);
  clock.t += 1000;
  a.addProject('beta');
  touch(a.files.projects, clock);
  a.sync();
  b.sync();
  a.sync();
  for (const p of [a, b]) assert.ok(p.read(p.files.projects).removedIds.includes('shipped'));
  // The same break, then the user adds the removed project again.
  fs.writeFileSync(a.files.projects, BROKEN);
  clock.t += 1000;
  a.addProject('shipped');
  touch(a.files.projects, clock);
  a.sync();
  b.sync();
  for (const p of [a, b]) assert.ok(!p.read(p.files.projects).removedIds.includes('shipped'));
});

test('a locked meta file skips the pass instead of reading as a first sync', (t) => {
  const { a, gone } = synced();
  const real = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (f, ...rest) => {
    if (String(f).endsWith('config-sync.local.json')) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    return real(f, ...rest);
  });
  news.saveNews({ sources: [], topics: [] }, a.files.news);
  assert.throws(() => a.sync(), /busy/);
  assert.deepEqual(gone(), []);
});

test('a second break is seen even when the clock was set back', () => {
  const { a, gone } = synced();
  const breakAndSave = (stamp) => {
    fs.writeFileSync(a.files.news, BROKEN);
    saveJson(a.files.news, { sources: [], topics: [] }, stamp);
    a.sync();
  };
  breakAndSave(5_000_000);
  breakAndSave(1_000_000);
  assert.deepEqual(gone(), []);
  assert.deepEqual(a.queries(), ['rust']);
});
