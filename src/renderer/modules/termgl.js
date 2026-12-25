// ============================================================================
// LunaCore - WebGL drawing for the terminal on screen
// ----------------------------------------------------------------------------
// xterm's DOM renderer rebuilds a row of <span>s for every changed line, and
// Claude Code redraws its spinner and status line 10-20 times a second. The
// WebGL renderer draws the same cells for about a third of the renderer
// process's CPU.
//
// Only the VISIBLE pane has it: a page may hold about 16 WebGL contexts before
// Chromium drops the oldest, and a hidden terminal draws nothing anyway. A tab
// that is left goes back to the DOM renderer; its buffer, scrollback, selection
// and links live in xterm's core and never notice.
//
// Only on an OPAQUE ground: on a see-through one xterm 5.5's WebGL renderer
// paints the ground twice, puts a solid box behind every dim word and bleaches
// half-transparent pixels. The caller decides that (terminals.js); in here the
// glyphs are always drawn for an opaque ground, which is what
// `allowTransparency` means to the add-on. The DOM renderer does not read it.
//
// It is an extra, never a requirement. No WebGL2, only software WebGL (dearer
// than the DOM renderer), a context the GPU took away and did not give back
// within 3 s (the add-on waits that long): the pane stays on or returns to the
// DOM renderer. After MAX_FAILURES of those it is not tried again.
// ============================================================================

'use strict';

/** Lost or refused contexts before this window stops asking for one. */
export const MAX_FAILURES = 3;

/** Hands a context back now; the garbage collector would, some day. */
function freeContext(canvas) {
  const gl = canvas.getContext('webgl2');
  const ext = gl && gl.getExtension('WEBGL_lose_context');
  if (ext) ext.loseContext();
}

/** Whether WebGL2 runs on the GPU here, and not in software. */
export function hasFastWebgl(doc) {
  const canvas = doc.createElement('canvas');
  const gl = canvas.getContext('webgl2', { failIfMajorPerformanceCaveat: true });
  if (!gl) return false;
  freeContext(canvas);
  return true;
}

/**
 * @param {{createAddon: () => object|null, isFast: () => boolean,
 *   onFallback?: (pane: object) => void, log?: (msg: string) => void}} deps
 *   createAddon: a new WebglAddon, or null when the library is not there
 *   onFallback: a visible pane went back to the DOM renderer, whose cells have another size
 */
export function createGlPanes({ createAddon, isFast, onFallback, log = (msg) => console.warn(`[termgl] ${msg}`) }) {
  /** pane ({term, el}) -> its live add-on */
  const live = new Map();
  let failures = 0;
  let fast = null; // unknown until the first pane is shown

  function usable() {
    if (failures >= MAX_FAILURES) return false;
    if (fast === null) {
      fast = isFast();
      if (!fast) log('no GPU WebGL2 here - terminals use the DOM renderer');
    }
    return fast;
  }

  function fail(reason) {
    failures += 1;
    log(`${reason} - DOM renderer instead (${failures}/${MAX_FAILURES})`);
  }

  function dispose(pane, addon) {
    const canvases = [...pane.el.querySelectorAll('.xterm-screen canvas')];
    try {
      addon.dispose(); // puts the DOM renderer back
    } catch (err) {
      log(`dispose failed: ${(err && err.message) || err}`);
    }
    canvases.forEach(freeContext);
    pane.term.options.allowTransparency = true;
  }

  function detach(pane) {
    const addon = live.get(pane);
    if (!addon) return false;
    live.delete(pane);
    dispose(pane, addon);
    return true;
  }

  return {
    /**
     * Draws this pane with WebGL. The pane must be on screen already.
     * @returns {boolean} whether the renderer changed - then its cells have another size
     */
    attach(pane) {
      if (live.has(pane) || !usable()) return false;
      const addon = createAddon();
      if (!addon) return false;
      pane.term.options.allowTransparency = false;
      try {
        pane.term.loadAddon(addon);
      } catch (err) {
        fail(`could not start: ${(err && err.message) || err}`);
        dispose(pane, addon);
        return false;
      }
      live.set(pane, addon);
      addon.onContextLoss(() => {
        if (live.get(pane) !== addon) return;
        fail('the GPU context was lost');
        detach(pane);
        if (onFallback) onFallback(pane);
      });
      return true;
    },

    /**
     * Back to the DOM renderer; call it before a pane's terminal is disposed.
     * @returns {boolean} whether the renderer changed
     */
    detach,

    /** A web font arrived: glyphs drawn before it are cached in the fallback font. */
    redrawGlyphs() {
      for (const addon of live.values()) addon.clearTextureAtlas();
    },
  };
}
