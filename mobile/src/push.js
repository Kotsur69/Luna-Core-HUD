// ============================================================================
// LunaCore phone - Web Push subscription (REMOTE_HOST_PLAN H4)
// ----------------------------------------------------------------------------
// iOS 16.4+ delivers Web Push only to the installed PWA (Add to Home Screen).
// After Mati allows notifications (a tap: iOS asks only from a user gesture),
// the service worker's PushManager subscribes with the VAPID public key from
// the build (VITE_VAPID_PUBLIC_KEY) and the subscription goes to
// push_subscriptions. The `push` edge function sends; public/push-sw.js shows.
//
// A subscription can get lost: iOS drops it, or the push service calls it gone
// and the function deletes the row. The permission stays, so restorePush()
// looks from time to time and subscribes again without a tap.
// ============================================================================

import * as idb from './idb.js';

const KEY_RE = /^[A-Za-z0-9_-]{80,100}$/;
/** The endpoint last stored on the server; wiped on logout with the rest of IndexedDB. */
const SAVED_KEY = 'push:saved';
/** A good subscription is looked at again after this long, a failed one sooner. */
const CHECK_EVERY_MS = 12 * 60 * 60 * 1000;
const RETRY_FAILED_MS = 10 * 60 * 1000;

/** VAPID public key (base64url) -> the bytes PushManager wants. */
function keyBytes(b64u) {
  const bin = atob(b64u.replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

function b64u(buf) {
  let bin = '';
  for (const b of new Uint8Array(buf)) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** 'unsupported' | 'unconfigured' | 'denied' | 'default' | 'granted' */
export function pushState(env = import.meta.env) {
  if (typeof window === 'undefined' || !('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) return 'unsupported';
  if (!KEY_RE.test(env.VITE_VAPID_PUBLIC_KEY || '')) return 'unconfigured';
  return Notification.permission;
}

/** This device's subscription, live and known to the server. Needs the permission. */
async function ensureSubscription(cloud, env) {
  const { pushManager } = await navigator.serviceWorker.ready;
  let sub = await pushManager.getSubscription();
  if (sub && (await cloud.hasPush(sub.endpoint))) return;
  // Stored before and gone from the server: the push service refused it, storing it again would not help.
  if (sub && (await idb.get(SAVED_KEY)) === sub.endpoint) {
    await sub.unsubscribe();
    sub = null;
  }
  sub ??= await pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(env.VITE_VAPID_PUBLIC_KEY) });
  await cloud.savePush({ endpoint: sub.endpoint, p256dh: b64u(sub.getKey('p256dh')), auth: b64u(sub.getKey('auth')) });
  await idb.put(SAVED_KEY, sub.endpoint);
}

/**
 * On logout: this device's subscription ends, so the next account on this
 * phone does not take over an endpoint the last one still gets alerts on.
 * getRegistration, not `ready`: that one waits forever without a service worker.
 */
export async function dropPush() {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return;
  const registration = await navigator.serviceWorker.getRegistration();
  const sub = registration && registration.pushManager ? await registration.pushManager.getSubscription() : null;
  if (sub) await sub.unsubscribe();
  // The next login on this page checks again at once.
  last = { at: 0, result: null };
}

let restoring = null;
/** The last answer of restorePush and when it was given. */
let last = { at: 0, result: null };

const isRecent = (now) => {
  const age = now - last.at;
  return age >= 0 && ((last.result === 'ok' && age < CHECK_EVERY_MS) || (last.result === 'failed' && age < RETRY_FAILED_MS));
};

async function restoreOnce(cloud, env, now) {
  let result = 'ok';
  try {
    await ensureSubscription(cloud, env);
  } catch (err) {
    result = navigator.onLine === false || err.message === 'offline' ? 'offline' : 'failed';
    if (result === 'failed') console.warn('[push] the subscription could not be restored:', err.message);
  }
  last = { at: now, result };
  return result;
}

/**
 * Makes sure an allowed subscription still exists, here and on the server.
 * Cheap to call often: it looks only every CHECK_EVERY_MS. Never throws.
 * @returns {Promise<'ok'|'off'|'offline'|'failed'>} 'off' = not allowed or not possible here
 */
export async function restorePush(cloud, { env = import.meta.env, now = Date.now() } = {}) {
  if (pushState(env) !== 'granted') return 'off';
  if (restoring) return restoring;
  if (isRecent(now)) return last.result;
  restoring = restoreOnce(cloud, env, now).finally(() => {
    restoring = null;
  });
  return restoring;
}

/**
 * Asks for permission (call from a tap), subscribes and stores the
 * subscription. Resolves 'granted' or the state that stopped it.
 */
export async function enablePush(cloud, env = import.meta.env) {
  const state = pushState(env);
  if (state === 'unsupported' || state === 'unconfigured' || state === 'denied') return state;
  const permission = await Notification.requestPermission();
  if (permission !== 'granted') return permission;
  await ensureSubscription(cloud, env);
  last = { at: Date.now(), result: 'ok' };
  return 'granted';
}
