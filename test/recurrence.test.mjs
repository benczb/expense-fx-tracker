import { test } from 'node:test';
import assert from 'node:assert/strict';
import { advanceNextDue, collectDueOccurrences } from '../src/lib/recurrence.js';

test('daily and weekly steps, with interval', () => {
  assert.equal(advanceNextDue('2026-01-31', 'daily', 1), '2026-02-01');
  assert.equal(advanceNextDue('2026-01-31', 'daily', 10), '2026-02-10');
  assert.equal(advanceNextDue('2026-01-01', 'weekly', 1), '2026-01-08');
  assert.equal(advanceNextDue('2026-01-01', 'weekly', 2), '2026-01-15'); // fortnightly
});

test('monthly month-end clamp recovers via anchor day', () => {
  // Anchored on the 31st: Feb clamps, March recovers.
  assert.equal(advanceNextDue('2026-01-31', 'monthly', 1, 31), '2026-02-28');
  assert.equal(advanceNextDue('2026-02-28', 'monthly', 1, 31), '2026-03-31');
  assert.equal(advanceNextDue('2026-03-31', 'monthly', 1, 31), '2026-04-30');
  assert.equal(advanceNextDue('2026-04-30', 'monthly', 1, 31), '2026-05-31');
  // Leap year February.
  assert.equal(advanceNextDue('2024-01-31', 'monthly', 1, 31), '2024-02-29');
  // Quarterly.
  assert.equal(advanceNextDue('2026-01-15', 'monthly', 3, 15), '2026-04-15');
  // Year rollover.
  assert.equal(advanceNextDue('2026-12-15', 'monthly', 1, 15), '2027-01-15');
});

test('yearly leap-day clamp recovers', () => {
  assert.equal(advanceNextDue('2024-02-29', 'yearly', 1, 29), '2025-02-28');
  assert.equal(advanceNextDue('2025-02-28', 'yearly', 1, 29), '2026-02-28');
  assert.equal(advanceNextDue('2027-02-28', 'yearly', 1, 29), '2028-02-29');
});

test('collectDueOccurrences catches up missed months', () => {
  const { due, nextDue } = collectDueOccurrences('2026-01-31', 'monthly', 1, 31, null, '2026-04-15');
  assert.deepEqual(due, ['2026-01-31', '2026-02-28', '2026-03-31']);
  assert.equal(nextDue, '2026-04-30');
});

test('collectDueOccurrences honours end_date and finishes', () => {
  const { due, nextDue } = collectDueOccurrences('2026-01-01', 'monthly', 1, 1, '2026-03-01', '2026-06-01');
  assert.deepEqual(due, ['2026-01-01', '2026-02-01', '2026-03-01']);
  assert.equal(nextDue, null);
});

test('collectDueOccurrences: nothing due yet', () => {
  const { due, nextDue } = collectDueOccurrences('2026-05-01', 'monthly', 1, 1, null, '2026-04-15');
  assert.deepEqual(due, []);
  assert.equal(nextDue, '2026-05-01');
});

test('invalid input throws', () => {
  assert.throws(() => advanceNextDue('2026-02-30', 'monthly', 1));
  assert.throws(() => advanceNextDue('2026-01-01', 'fortnightly', 1));
});
