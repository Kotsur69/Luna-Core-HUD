// Tests for src/agyfolderevidence.js: whether an agy transcript names a tab's
// folder, the fallback the watcher uses when agy records no workspace.

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  mentionsFolder, folderEvidence, folderNeedles, foldText, firstMention, namedBetter, readTranscriptHead, MAX_EVIDENCE_BYTES,
} = require('../src/agyfolderevidence');

const WIN = process.platform === 'win32';
const WT = WIN ? 'C:\\wt\\pkg-a' : '/wt/pkg-a';
/** A transcript line as agy writes it: the folder inside a JSON string. */
const line = (text) => JSON.stringify({ type: 'GENERIC', content: text });

test('mentionsFolder finds the folder in a pwd output and in a tool path', () => {
  assert.equal(mentionsFolder(line(`Command output:\n${WT}\r\n`), [WT]), true);
  assert.equal(mentionsFolder(line(`${path.join(WT, 'package.json')}`), [WT]), true);
});

test('mentionsFolder finds the folder right after a JSON escape (agy\'s "Command output:\\n<pwd>")', () => {
  assert.equal(mentionsFolder(line(`Command exited with code 0.\n\nCommand output:\n${WT}\r\n`), [WT]), true);
  assert.equal(mentionsFolder(line(`\t${WT}`), [WT]), true);
  assert.equal(mentionsFolder(line(`"${WT}"`), [WT]), true);
});

test('mentionsFolder finds the folder in a file URL', () => {
  const url = require('url').pathToFileURL(path.join(WT, 'src', 'a.js')).href;
  assert.equal(mentionsFolder(line(`see [a.js](${url})`), [WT]), true);
});

test('mentionsFolder does not take a sibling folder that only starts the same', () => {
  assert.equal(mentionsFolder(line(`${WT}-2${path.sep}package.json`), [WT]), false);
  assert.equal(mentionsFolder(line(`${WT}b`), [WT]), false);
  assert.equal(mentionsFolder(line(`${WT}.old`), [WT]), false);
});

test('mentionsFolder does not take the folder as the tail of a longer path', () => {
  const longer = WIN ? 'D:\\x\\wt\\pkg-a' : '/x/wt/pkg-a';
  assert.equal(mentionsFolder(line(longer), [WIN ? '\\wt\\pkg-a' : WT]), false);
});

test('mentionsFolder: no folder, no text or another folder is no match', () => {
  assert.equal(mentionsFolder('', [WT]), false);
  assert.equal(mentionsFolder(line(WT), []), false);
  assert.equal(mentionsFolder(line(WT), ['']), false);
  assert.equal(mentionsFolder(line(WIN ? 'C:\\other' : '/other'), [WT]), false);
  assert.equal(mentionsFolder(null, [WT]), false);
});

test('folderEvidence: the folder as a working directory is exact, a file under it only inside', () => {
  assert.equal(folderEvidence(line(`Command output:\n${WT}\r\n`), [WT]), 'exact');
  assert.equal(folderEvidence(line(`"${WT}"`), [WT]), 'exact');
  assert.equal(folderEvidence(line(path.join(WT, 'src', 'a.js')), [WT]), 'inside');
  const url = require('url').pathToFileURL(path.join(WT, 'src', 'a.js')).href;
  assert.equal(folderEvidence(line(`[a.js](${url})`), [WT]), 'inside');
  assert.equal(folderEvidence(line(WIN ? 'C:\\other' : '/other'), [WT]), null);
  // The strongest mention wins, wherever it is.
  assert.equal(folderEvidence(line(path.join(WT, 'a.js')) + '\n' + line(`cwd ${WT}\n`), [WT]), 'exact');
});

test('folderEvidence: a folder cut off at the end of a truncated head is no evidence', () => {
  const text = line(`${WT}-2${path.sep}x`);
  const cut = text.slice(0, text.indexOf(WIN ? JSON.stringify(WT).slice(1, -1) : WT) + (WIN ? JSON.stringify(WT).length - 2 : WT.length));
  assert.equal(folderEvidence(cut, [WT], { truncated: true }), null);
  assert.equal(folderEvidence(cut, [WT]), 'exact');
});

test('folderEvidence: a path right after a \\u escape (Go writes > as \\u003e) counts', () => {
  const text = `{"content":"see \\u003c${JSON.stringify(WT).slice(1, -1)}\\u003e"}`;
  assert.equal(folderEvidence(text, [WT]), 'exact');
});

(WIN ? test.skip : test)('folderEvidence: macOS paths fold case and Unicode form (the default APFS volume does)', () => {
  const nfd = '/wt/Za\u0301\u0142o\u0301g'.normalize('NFD');
  assert.equal(folderEvidence(line('/WT/Z\u00e1\u0142\u00f3G'), [nfd]), process.platform === 'darwin' ? 'exact' : null);
});

test('firstMention reports the strongest evidence and where it first appears', () => {
  const text = line(path.join(WT, 'a.js')) + '\n' + line(`cwd ${WT}\n`) + '\n' + line(`again ${WT}\n`);
  const found = firstMention(foldText(text), [WT]);
  assert.equal(found.evidence, 'exact');
  assert.equal(found.at, foldText(text).indexOf(foldText(JSON.stringify(`cwd ${WT}`).slice(1, -1))) + 4);
  assert.equal(firstMention(foldText(line('nothing here')), [WT]), null);
  assert.equal(firstMention('', [WT]), null);
});

test('namedBetter: working directory over files under it, then earlier, then deeper', () => {
  assert.equal(namedBetter({ evidence: 'exact', at: 900, depth: 1 }, { evidence: 'inside', at: 1, depth: 9 }), true);
  assert.equal(namedBetter({ evidence: 'inside', at: 5, depth: 1 }, { evidence: 'inside', at: 9, depth: 9 }), true);
  assert.equal(namedBetter({ evidence: 'inside', at: 5, depth: 9 }, { evidence: 'inside', at: 5, depth: 4 }), true);
  assert.equal(namedBetter({ evidence: 'inside', at: 5, depth: 4 }, { evidence: 'inside', at: 5, depth: 4 }), false, 'a tie is no win');
});

test('folderNeedles keeps no relative or empty folder', () => {
  assert.deepEqual(folderNeedles(['', 'relative/dir', null]), []);
  assert.ok(folderNeedles([WT]).length > 0);
});

test('readTranscriptHead reads at most the cap and reports the size read', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lunacore-agy-ev-'));
  try {
    const file = path.join(dir, 't.jsonl');
    fs.writeFileSync(file, 'x'.repeat(100));
    assert.deepEqual(readTranscriptHead(file, 40), { text: 'x'.repeat(40), size: 100 });
    assert.deepEqual(readTranscriptHead(file), { text: 'x'.repeat(100), size: 100 });
    assert.ok(MAX_EVIDENCE_BYTES >= 64 * 1024);
    assert.throws(() => readTranscriptHead(path.join(dir, 'missing.jsonl')), /ENOENT/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
