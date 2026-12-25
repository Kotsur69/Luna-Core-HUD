// The phone's push subscription (mobile/src/push.js): a lost one is made again
// without a tap, a dead one is replaced, and nothing happens without permission.
import { test, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

const ENV = { VITE_VAPID_PUBLIC_KEY: 'B'.repeat(87) };
const HOUR = 60 * 60 * 1000;
const disk = new Map();
/** The browser's side: the subscription it holds, and how often it made one. */
const phone = { sub: null, made: 0, dropped: [], subscribeFails: false };
let push;

function fakeIndexedDB() {
  const db = {
    transaction: () => {
      const tx = {};
      const later = (fn) => {
        const req = {};
        setImmediate(() => {
          req.result = fn();
          tx.oncomplete();
        });
        return req;
      };
      tx.objectStore = () => ({ get: (k) => later(() => disk.get(k)), put: (v, k) => later(() => void disk.set(k, v)) });
      return tx;
    },
  };
  return { open: () => { const req = { result: db }; setImmediate(() => req.onsuccess()); return req; } };
}

function newSub() {
  const endpoint = `https://web.push.apple.com/${++phone.made}`;
  return {
    endpoint,
    getKey: (name) => new Uint8Array(name === 'auth' ? 16 : 65).buffer,
    unsubscribe: async () => {
      phone.dropped.push(endpoint);
      phone.sub = null;
      return true;
    },
  };
}

const set = (name, value) => Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });

before(async () => {
  set('window', globalThis);
  set('indexedDB', fakeIndexedDB());
  set('PushManager', class {});
  set('Notification', { permission: 'granted', requestPermission: async () => Notification.permission });
  const pushManager = {
    getSubscription: async () => phone.sub,
    subscribe: async () => {
      if (phone.subscribeFails) throw new Error('push service down');
      return (phone.sub = newSub());
    },
  };
  set('navigator', { onLine: true, serviceWorker: { ready: Promise.resolve({ pushManager }), getRegistration: async () => (phone.noWorker ? undefined : { pushManager }) } });
  push = await import('../mobile/src/push.js');
});

beforeEach(() => {
  disk.clear();
  Object.assign(phone, { sub: null, made: 0, dropped: [], subscribeFails: false });
  Notification.permission = 'granted';
});

/** The server's push_subscriptions of this account. */
function fakeCloud() {
  const rows = new Set();
  const asked = [];
  return {
    rows,
    asked,
    hasPush: async (endpoint) => (asked.push(endpoint), rows.has(endpoint)),
    savePush: async (s) => void rows.add(s.endpoint),
  };
}
/** Each test on its own clock, so an earlier test's check never counts as recent. */
let clock = 1_800_000_000_000;
const restore = (cloud, later = 0) => push.restorePush(cloud, { env: ENV, now: (clock += later) });
const DAY = 24 * HOUR;

test('allowed, but the subscription is gone: made and stored again, without a tap', async () => {
  const cloud = fakeCloud();
  assert.equal(await restore(cloud, DAY), 'ok');
  assert.deepEqual([...cloud.rows], [phone.sub.endpoint]);
});

test('the server lost the row but the phone still has the subscription: stored again', async () => {
  phone.sub = newSub();
  const { endpoint } = phone.sub;
  const cloud = fakeCloud();
  assert.equal(await restore(cloud, DAY), 'ok');
  assert.deepEqual([...cloud.rows], [endpoint]);
  assert.equal(phone.made, 1, 'the same subscription');
});

test('a subscription the server had and dropped is dead: replaced by a new one', async () => {
  const cloud = fakeCloud();
  await restore(cloud, DAY);
  const dead = phone.sub.endpoint;
  cloud.rows.delete(dead); // the push function: 404 / 410
  assert.equal(await restore(cloud, DAY), 'ok');
  assert.deepEqual(phone.dropped, [dead]);
  assert.deepEqual([...cloud.rows], [phone.sub.endpoint]);
  assert.notEqual(phone.sub.endpoint, dead);
});

test('all well: one look, then none for 12 hours', async () => {
  const cloud = fakeCloud();
  await restore(cloud, DAY);
  await restore(cloud, HOUR);
  await restore(cloud, HOUR);
  assert.equal(phone.made, 1);
  assert.equal(cloud.asked.length, 0, 'the first round made it, the next two were too soon');
  await restore(cloud, 12 * HOUR);
  assert.equal(cloud.asked.length, 1);
  assert.equal(phone.made, 1);
});

test('without permission nothing is asked and nothing is made', async () => {
  const cloud = fakeCloud();
  for (const permission of ['default', 'denied']) {
    Notification.permission = permission;
    assert.equal(await restore(cloud, DAY), 'off');
  }
  assert.equal(phone.made, 0);
});

test('failed: said so, tried again later; offline is no failure', async (t) => {
  t.mock.method(console, 'warn', () => {});
  phone.subscribeFails = true;
  const cloud = fakeCloud();
  assert.equal(await restore(cloud, DAY), 'failed');
  phone.subscribeFails = false;
  assert.equal(await restore(cloud), 'failed', 'not at once again');
  assert.equal(await restore(cloud, HOUR), 'ok');

  phone.sub = null;
  const cut = { ...fakeCloud(), savePush: async () => { throw new Error('offline'); } };
  assert.equal(await restore(cut, DAY), 'offline');
  assert.equal(await restore(fakeCloud()), 'ok', 'tried again right away');
});

test('two pages asking at once make one subscription', async () => {
  const cloud = fakeCloud();
  clock += DAY;
  assert.deepEqual(await Promise.all([restore(cloud), restore(cloud)]), ['ok', 'ok']);
  assert.equal(phone.made, 1);
});

test('the button asks, subscribes, and repairs a dead subscription the same way', async () => {
  const cloud = fakeCloud();
  assert.equal(await push.enablePush(cloud, ENV), 'granted');
  const first = phone.sub.endpoint;
  cloud.rows.delete(first);
  assert.equal(await push.enablePush(cloud, ENV), 'granted');
  assert.deepEqual([...cloud.rows], [phone.sub.endpoint]);
  assert.notEqual(phone.sub.endpoint, first);
  Notification.permission = 'denied';
  assert.equal(await push.enablePush(cloud, ENV), 'denied');
});

test('logout ends the subscription: the next account gets an endpoint of its own, at once', async () => {
  const first = fakeCloud();
  await restore(first, DAY);
  const { endpoint } = phone.sub;
  await push.dropPush();
  disk.clear(); // cloud.logout wipes the rest
  assert.deepEqual(phone.dropped, [endpoint]);
  const second = fakeCloud();
  assert.equal(await restore(second), 'ok');
  assert.equal(second.rows.has(endpoint), false);
  assert.equal(second.rows.size, 1);
});

test('logout without a service worker or a subscription does nothing and does not wait', async () => {
  await push.dropPush();
  phone.noWorker = true;
  await push.dropPush();
  phone.noWorker = false;
  assert.deepEqual(phone.dropped, []);
});

test('cloud.logout ends it only when the user logs out, not when the session ended by itself', async () => {
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('../mobile/src/cloud.js', import.meta.url), 'utf8');
  assert.match(src, /if \(!keepQueued\) await dropPush\(\)\.catch\(/);
});
