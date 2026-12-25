// ============================================================================
// LunaCore - which system feeds are on screen (renderer half of feedgate.js)
// ----------------------------------------------------------------------------
// The ports, GPU and media samples cost work in the main process, so main takes
// them only for a feed somebody can see. A widget names its feed and an element
// of its BODY; an IntersectionObserver then answers every way of not being
// visible at once - scrolled out of the panel, folded (display: none on the
// body), a region collapsed to its rail, unmounted by a layout. Minimized and
// fully covered windows come in through document.hidden.
//
// Main always gets the full list, and only when it changed.
// ============================================================================

'use strict';

/**
 * @param {{send: (names: string[]) => void, doc: Document, Observer: typeof IntersectionObserver}} deps
 * @returns {{watch: (name: string, el: Element) => () => void}}
 */
export function createFeedWatch({ send, doc, Observer }) {
  /** element -> {name, shown} */
  const watched = new Map();
  let sent = '';

  function report() {
    const names = doc.hidden
      ? []
      : [...new Set([...watched.values()].filter((w) => w.shown).map((w) => w.name))].sort();
    const key = names.join();
    if (key === sent) return;
    sent = key;
    send(names);
  }

  const observer = new Observer((entries) => {
    for (const entry of entries) {
      const w = watched.get(entry.target);
      if (w) w.shown = entry.isIntersecting;
    }
    report();
  });
  doc.addEventListener('visibilitychange', report);

  return {
    /** Watches one element for one feed; the returned function ends it. */
    watch(name, el) {
      if (!el) return () => {};
      watched.set(el, { name, shown: false });
      observer.observe(el);
      return () => {
        observer.unobserve(el);
        watched.delete(el);
        report();
      };
    },
  };
}

let shared = null;

/**
 * The app's own watch, built on first use so node --test can import this file.
 * @param {'ports'|'gpu'|'media'} name
 * @param {Element|null} el an element of the widget's body, not its title
 * @returns {() => void} call it from the widget's cleanup
 */
export function watchFeed(name, el) {
  if (!shared) {
    shared = createFeedWatch({
      send: (names) => window.lunacore.watchFeeds(names),
      doc: document,
      Observer: IntersectionObserver,
    });
  }
  return shared.watch(name, el);
}
