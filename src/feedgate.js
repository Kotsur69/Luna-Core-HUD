// ============================================================================
// LunaCore - the system pollers run only while somebody uses their data
// ----------------------------------------------------------------------------
// The ports, GPU and media samplers used to run from launch to quit, minimized
// or not. Same idea as sessionProcsIpc.js: the renderer says which of the three
// feeds are on screen right now (modules/feedwatch.js), and a sampler whose feed
// nobody shows is stopped. Starting one takes a sample at once, so a widget
// that comes back is never left with an old picture for a whole interval.
//
//   feeds:watch   renderer -> main, the FULL list of feeds on screen
//
// A full list instead of subscribe / unsubscribe calls: there is no count to get
// wrong, and one lost message is put right by the next.
// Only the main window's own webContents may send it (isTrustedSender).
//
// Two more things decide besides the list:
//   * The window. The page already reports nothing while it is hidden, but its
//     document stays "visible" while an overnight run holds background
//     throttling off (src/overnight.js), so minimize / hide count here too.
//   * hold(): main's own need. Voice ducking asks whether something is playing
//     whether or not the Media widget is on screen.
// ============================================================================

'use strict';

const FEEDS = Object.freeze(['ports', 'gpu', 'media']);

class FeedGate {
  constructor() {
    /** feed name -> {start, stop} */
    this.samplers = new Map();
    /** sender id -> Set of feeds it shows */
    this.watchers = new Map();
    /** feeds main itself needs, window or no window */
    this.held = new Set();
    this.windowVisible = true;
    /** feeds whose sampler runs now */
    this.running = new Set();
  }

  /** Hands a sampler over: from here on the gate starts and stops it. The page may have asked already. */
  attach(name, sampler) {
    if (!FEEDS.includes(name)) throw new RangeError(`unknown feed: ${name}`);
    this.samplers.set(name, sampler);
    this.sync();
  }

  /** Stops every sampler for good (LunaCore quits). */
  close() {
    for (const name of this.running) this.samplers.get(name).stop();
    this.running.clear();
    this.samplers.clear();
  }

  /** One window's feeds on screen, replacing what it said before. Unknown names are dropped. */
  watch(id, names) {
    const known = Array.isArray(names) ? FEEDS.filter((f) => names.includes(f)) : [];
    if (known.length) this.watchers.set(id, new Set(known));
    else this.watchers.delete(id);
    this.sync();
  }

  /** That window went away. */
  drop(id) {
    if (this.watchers.delete(id)) this.sync();
  }

  setWindowVisible(visible) {
    this.windowVisible = visible === true;
    this.sync();
  }

  /** Main's own need for a feed, on or off. */
  hold(name, on) {
    if (!FEEDS.includes(name)) return;
    if (on) this.held.add(name);
    else this.held.delete(name);
    this.sync();
  }

  wants(name) {
    if (this.held.has(name)) return true;
    return this.windowVisible && [...this.watchers.values()].some((feeds) => feeds.has(name));
  }

  /** Starts and stops samplers so that exactly the wanted ones run. */
  sync() {
    for (const [name, sampler] of this.samplers) {
      const wanted = this.wants(name);
      if (wanted === this.running.has(name)) continue;
      if (wanted) {
        this.running.add(name);
        sampler.start();
      } else {
        this.running.delete(name);
        sampler.stop();
      }
    }
  }
}

/**
 * Registers feeds:watch.
 * @param {{ipcMain: object, gate: FeedGate, isTrustedSender: (event: object) => boolean}} deps
 */
function registerFeedGateIpc({ ipcMain, gate, isTrustedSender }) {
  const known = new Set();
  ipcMain.on('feeds:watch', (event, names) => {
    if (typeof isTrustedSender !== 'function' || isTrustedSender(event) !== true) return;
    const sender = event.sender;
    const id = sender.id;
    if (!known.has(id)) {
      known.add(id);
      // A reloaded page starts with nothing on screen and reports for itself.
      sender.on('did-navigate', () => gate.drop(id));
      sender.once('destroyed', () => {
        known.delete(id);
        gate.drop(id);
      });
    }
    gate.watch(id, names);
  });
}

/** Keeps the gate in step with a window being minimized, hidden and brought back. */
function followWindow(win, gate) {
  const sync = () => {
    if (!win.isDestroyed()) gate.setWindowVisible(win.isVisible() && !win.isMinimized());
  };
  for (const event of ['minimize', 'restore', 'show', 'hide']) win.on(event, sync);
}

module.exports = { FeedGate, registerFeedGateIpc, followWindow, FEEDS };
