// ============================================================================
// LunaCore - chunked read of a JSONL transcript
// ----------------------------------------------------------------------------
// A long run's transcript grows past 512 MB, and V8 cannot hold a string that
// long: reading the file in one piece throws. This hands out the complete
// lines of a byte range in pieces that always fit. Used by the transcript
// watcher (src/observer.js) for its first read of a resumed conversation.
// ============================================================================

'use strict';

const fs = require('fs');

/** How much of a transcript is read and decoded at once. */
const READ_CHUNK_BYTES = 32 * 1024 * 1024;
const NEWLINE = 0x0a;

/**
 * The complete lines between byte `from` and byte `to`, in chunks. The last
 * line is left out while it has no newline yet - the CLI is still writing it.
 * Cut on newline bytes, so a multi-byte character is never split.
 * @param {number} fd an open file
 * @param {number} from byte offset of the first line
 * @param {number} to byte offset to stop at (the file size)
 * @param {{chunkBytes?: number}} [opts]
 * @yields {{text: string, end: number}} whole lines without the last newline,
 *   and the offset right after it
 */
function* completeLines(fd, from, to, { chunkBytes = READ_CHUNK_BYTES } = {}) {
  let offset = from;
  let want = chunkBytes;
  while (offset < to) {
    const buf = Buffer.alloc(Math.min(want, to - offset));
    const got = fs.readSync(fd, buf, 0, buf.length, offset);
    const cut = got > 0 ? buf.lastIndexOf(NEWLINE, got - 1) : -1;
    if (cut < 0) {
      if (got < buf.length || offset + got >= to) return;
      want *= 2; // one line longer than the chunk: take more of it
      continue;
    }
    offset += cut + 1;
    want = chunkBytes;
    yield { text: buf.toString('utf8', 0, cut), end: offset };
  }
}

module.exports = { completeLines, READ_CHUNK_BYTES };
