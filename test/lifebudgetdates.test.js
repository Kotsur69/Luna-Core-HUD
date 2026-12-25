// ============================================================================
// Budget periods and bills (src/lifebudgetdates.js): every bill counts once
// ----------------------------------------------------------------------------
// Short months clamp both the payday and the due day, so with a payday of
// 29-31 a period can hold a bill's due date twice or not at all. Over the
// year each due date must still land in exactly one period.
// ============================================================================

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { periodFor, billMonths, dueDateIn, nextMonth } = require('../src/lifebudgetdates.js');
const { budgetSummary } = require('../src/lifebudgetcalc.js');

const NOW = new Date(2027, 3, 30, 12).getTime(); // 2027-04-30

/** The months from `from` on, `n` of them. */
function monthsFrom(from, n) {
  const out = [from];
  while (out.length < n) out.push(nextMonth(out.at(-1)));
  return out;
}

test('every due date falls in exactly one period, inside it, for every payday and due day', () => {
  const starts = monthsFrom('2026-12', 26); // over a normal and a leap February
  for (let payday = 1; payday <= 31; payday += 1) {
    const periods = starts.map((m) => periodFor(payday, m, NOW));
    for (let dueDay = 1; dueDay <= 31; dueDay += 1) {
      const counted = [];
      for (const p of periods) {
        for (const month of billMonths({ dueDay, every: 'month' }, p)) {
          const due = dueDateIn(month, dueDay);
          assert.ok(due >= p.start && due <= p.end, `payday ${payday}, due ${due} is outside ${p.start}..${p.end}`);
          counted.push(month);
        }
      }
      // The first and last month may belong to a period outside the range.
      const inner = counted.filter((m) => m > '2026-12' && m < '2029-01');
      assert.deepEqual(inner, monthsFrom('2027-01', 24), `payday ${payday}, due day ${dueDay}`);
    }
  }
});

test('a yearly bill counts once, in its own month', () => {
  const bill = { dueDay: 30, every: 'year', month: 4 };
  const counted = monthsFrom('2027-01', 12).flatMap((m) => billMonths(bill, periodFor(31, m, NOW)));
  assert.deepEqual(counted, ['2027-04']);
});

test('payday 31, rent on the 30th: one rent a month in the summary, the trend and the year', () => {
  const rent = { id: 'rent', name: 'Rent', kind: 'bill', expected: 500, every: 'month', dueDay: 30, month: 0 };
  const payments = Object.fromEntries(monthsFrom('2027-01', 4).map((m) => [m, { rent: { amount: 500, paidOn: dueDateIn(m, 30) } }]));
  const budget = { currency: 'PLN', income: { amount: 9000, payday: 31 }, categories: [{ id: 'food', name: 'Food', kind: 'planned', plan: 0 }], bills: [rent], payments, goals: [], deposits: [], expenses: [] };
  const rents = (month) => budgetSummary(budget, NOW, month).bills.map((b) => b.dueDate);
  assert.deepEqual(rents('2027-01'), []); // Jan 31 .. Feb 27
  assert.deepEqual(rents('2027-02'), ['2027-02-28', '2027-03-30']);
  assert.deepEqual(rents('2027-03'), []); // Mar 31 .. Apr 29
  assert.deepEqual(rents('2027-04'), ['2027-04-30', '2027-05-30']);

  const s = budgetSummary(budget, NOW, '2027-03');
  const fixed = Object.fromEntries(s.trend.map((r) => [r.month, r.fixed]));
  assert.equal(fixed['2027-02'], 1000);
  assert.equal(fixed['2027-03'], 0);
  assert.equal(s.year.bills.paid, 3, 'Feb, Mar and Apr 2027; the January rent belongs to the December period');
  assert.equal(s.year.bills.paidSum, 1500);
});
