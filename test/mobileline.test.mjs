// The phone's "offline" notice (mobile/src/line.js): what turns it on and off,
// and when the page should pull again.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLine } from '../mobile/src/line.js';

function setup(answers) {
  const shown = [];
  const line = createLine({ reachable: async () => answers.shift()(), onChange: (offline) => shown.push(offline) });
  return { line, shown };
}
const yes = () => true;
const no = () => false;

test('the notice follows the line and changes only when the line does', async () => {
  const { line, shown } = setup([yes, no, no, yes, yes]);
  assert.equal(await line.check(), 'online');
  assert.deepEqual(shown, [], 'online from the start: nothing to say');
  assert.equal(await line.check(), 'offline');
  assert.equal(await line.check(), 'offline');
  assert.equal(await line.check(), 'back', 'time to pull what was missed');
  assert.equal(await line.check(), 'online');
  assert.deepEqual(shown, [true, false]);
});

test('an answer that comes late does not overrule a newer one', async () => {
  let slow;
  const { line, shown } = setup([() => new Promise((r) => (slow = r)), no]);
  const first = line.check();
  await line.check();
  slow(true);
  assert.equal(await first, 'online');
  assert.deepEqual(shown, [true], 'still offline');
});

test('a check that throws counts as offline and says why', async (t) => {
  const warned = t.mock.method(console, 'warn', () => {});
  const { line, shown } = setup([() => { throw new Error('storage'); }]);
  assert.equal(await line.check(), 'offline');
  assert.deepEqual(shown, [true]);
  assert.match(String(warned.mock.calls[0].arguments.join(' ')), /storage/);
});
