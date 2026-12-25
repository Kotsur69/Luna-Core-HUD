// ============================================================================
// LunaCore - the "Pair a phone" window: a QR code on this screen (main)
// ----------------------------------------------------------------------------
// The code holds a link with a one-time secret (src/hostpairing.js, QR mode).
// It is drawn again every ROTATE_MS, sooner than a secret runs out, so what is
// on screen always works. The page is one data: URL with no script at all:
// its only control, "no camera", is a link this file catches and never opens.
// The window is kept out of screenshots and screen sharing where the system
// can do that, because whoever sees the code could try to pair.
// ============================================================================

'use strict';

const ROTATE_MS = 2 * 60 * 1000;
/** Never loaded: will-navigate stops it. `.invalid` cannot resolve anyway. */
const CODE_LINK = 'https://lunacore.invalid/use-code';
const QUIET = 4;

const escapeHtml = (text) => String(text).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** qrcode.js {size, bits} -> an SVG with the quiet zone scanners need. */
function qrSvg({ size, bits }, label) {
  const side = size + QUIET * 2;
  let d = '';
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) if (bits[y * size + x] === '1') d += `M${x + QUIET} ${y + QUIET}h1v1h-1z`;
  }
  return `<svg viewBox="0 0 ${side} ${side}" role="img" aria-label="${escapeHtml(label)}" shape-rendering="crispEdges"><path fill="#fff" d="M0 0h${side}v${side}H0z"/><path fill="#0a0710" d="${d}"/></svg>`;
}

/**
 * The whole page.
 * @param {{size: number, bits: string}} qr
 * @param {{lang: string, title: string, steps: string[], qrLabel: string, noCamera: string, machine: string}} text
 */
function pairPage(qr, text) {
  const e = escapeHtml;
  return `<!doctype html><html lang="${e(text.lang)}"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><title>${e(text.title)}</title><style>
*{box-sizing:border-box}body{margin:0;min-height:100vh;display:flex;flex-direction:column;align-items:center;gap:14px;padding:22px 26px 18px;background:#0a0710;color:#e6dcff;font:15px/1.45 system-ui,'Segoe UI',sans-serif;user-select:none}
h1{margin:0;font-size:19px;font-weight:600}.pc{margin:-10px 0 0;color:#9b8bc0;font-size:13px}
svg{display:block;width:272px;height:272px;border-radius:12px;box-shadow:0 0 32px rgba(199,116,255,.32)}
ol{align-self:stretch;margin:2px 0 0;padding-left:22px}li{padding:2px 0}li::marker{color:#c774ff;font-weight:600}
a{margin-top:auto;padding:6px 10px;color:#5ff2d6;font-size:13px;border-radius:6px}a:focus-visible{outline:2px solid #5ff2d6}
</style></head><body><h1>${e(text.title)}</h1><p class="pc">${e(text.machine)}</p>${qrSvg(qr, text.qrLabel)}<ol>${text.steps.map((s) => `<li>${e(s)}</li>`).join('')}</ol><a href="${CODE_LINK}">${e(text.noCamera)}</a></body></html>`;
}

/**
 * @param {{
 *   BrowserWindow: Function,
 *   nextQr: () => ({size: number, bits: string}|null),   a new code, or null when pairing is not open
 *   text: object,                                        pairPage's strings
 *   onNoCamera: () => void,
 *   onUserClose: () => void,                             Mati closed the window, nothing else did
 *   setTimer?: Function, clearTimer?: Function, log?: (...a: unknown[]) => void,
 * }} deps
 */
function createPairWindow({ BrowserWindow, nextQr, text, onNoCamera, onUserClose, setTimer = setInterval, clearTimer = clearInterval, log = console.error }) {
  let win = null;
  let timer = null;

  /** @returns {boolean} whether a code is on screen */
  function draw() {
    const qr = nextQr();
    if (!qr || !win) return false;
    win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(pairPage(qr, text))}`).catch((err) => log('[hostpairwindow] drawing the code failed:', err && err.message));
    return true;
  }

  function close() {
    clearTimer(timer);
    timer = null;
    const w = win;
    win = null; // first: 'closed' below then knows it was not Mati
    if (w && !w.isDestroyed()) w.close();
  }

  function build() {
    const w = new BrowserWindow({
      width: 380,
      height: 600,
      useContentSize: true,
      resizable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      alwaysOnTop: true,
      show: false,
      autoHideMenuBar: true,
      backgroundColor: '#0a0710',
      title: text.title,
      webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, javascript: false, devTools: false },
    });
    w.setContentProtection(true);
    w.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    w.webContents.on('will-navigate', (event, url) => {
      event.preventDefault();
      if (url === CODE_LINK && win === w) onNoCamera();
    });
    w.once('ready-to-show', () => {
      if (win !== w) return;
      w.show();
      w.focus();
    });
    w.on('closed', () => {
      if (win !== w) return;
      win = null;
      close();
      onUserClose();
    });
    return w;
  }

  return {
    /** Shows a fresh code; an open window gets a new one. False = no code could be made. */
    show() {
      close();
      win = build();
      if (!draw()) {
        close();
        return false;
      }
      timer = setTimer(() => {
        if (!draw()) close();
      }, ROTATE_MS);
      return true;
    },
    close,
    isOpen: () => win !== null,
  };
}

module.exports = { createPairWindow, pairPage, qrSvg, ROTATE_MS, CODE_LINK };
