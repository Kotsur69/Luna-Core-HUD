// ============================================================================
// LunaCore phone - the QR scanner (camera -> text)
// ----------------------------------------------------------------------------
// iOS has no BarcodeDetector, so frames go through the `qr` package, loaded
// only when a scan starts. Pictures stay in this page: nothing is stored or
// sent. The camera stops on the first code, on stop() and when the app goes
// to the background.
// ============================================================================

/** About eight looks a second: quick enough, and the phone stays cool. */
const FRAME_MS = 120;
/**
 * What to decode, one per frame in turn: how much of the frame's middle square,
 * scaled to how many pixels. The decoder is picky about how a tilted code falls
 * on the pixel grid: any one size read about 80 % of simulated pictures, all of
 * them together 97 %.
 */
const LOOKS = [
  { part: 1, side: 480 },
  { part: 0.7, side: 640 },
  { part: 1, side: 720 },
  { part: 1, side: 640 },
  { part: 1, side: 960 },
  { part: 0.7, side: 480 },
];

/**
 * Starts the back camera in `video`. Rejects when there is no camera or no
 * permission (a DOMException from getUserMedia, or Error('no-camera')).
 * @param {HTMLVideoElement} video
 * @param {{onText: (text: string) => boolean, onStop?: () => void}} hooks
 *   onText answers whether the text was the wanted code; false keeps looking
 * @returns {Promise<() => void>} stop
 */
export async function startScan(video, { onText, onStop = () => {} }) {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) throw new Error('no-camera');
  const { default: decodeQR } = await import('qr/decode.js');
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: false,
    video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } },
  });
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  let turn = 0;
  let timer = 0;
  let stopped = false;

  function stop() {
    if (stopped) return;
    stopped = true;
    clearTimeout(timer);
    document.removeEventListener('visibilitychange', onHide);
    for (const track of stream.getTracks()) track.stop();
    video.srcObject = null;
    onStop();
  }
  function onHide() {
    if (document.visibilityState === 'hidden') stop();
  }

  function look() {
    if (stopped) return;
    const whole = Math.min(video.videoWidth, video.videoHeight);
    if (whole) {
      const { part, side } = LOOKS[turn++ % LOOKS.length];
      const cut = whole * part;
      canvas.width = side;
      canvas.height = side;
      ctx.drawImage(video, (video.videoWidth - cut) / 2, (video.videoHeight - cut) / 2, cut, cut, 0, 0, side, side);
      let text = null;
      try {
        text = decodeQR(ctx.getImageData(0, 0, side, side));
      } catch {
        // No code in this frame.
      }
      if (text && onText(text)) return stop();
    }
    timer = setTimeout(look, FRAME_MS);
  }

  document.addEventListener('visibilitychange', onHide);
  // The app may have gone to the background while the phone asked for permission.
  if (document.visibilityState === 'hidden') {
    stop();
    return stop;
  }
  video.srcObject = stream;
  try {
    await video.play();
  } catch (err) {
    stop();
    throw err;
  }
  look();
  return stop;
}
