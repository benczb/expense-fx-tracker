import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseCsv, normaliseCsvRecords, parseAmountToCents, normaliseDate } from '../src/lib/csv.js';
import { transactionsToSql } from '../scripts/import-csv.mjs';
import { scheduledToSql } from '../scripts/import-scheduled.mjs';

// Fake CSV export. All rows invented for tests, no real data.
const FAKE_CSV = [
  'Date,Wallet,Type,Category,Amount,Currency,Note,Labels',
  '2023-01-02 08:30:00,Cash,Expense,Food & Drink,-12.50,SGD,"Coffee, toast",breakfast;daily',
  '2023-01-25,Example Bank,Income,Salary,"5,000.00",SGD,January salary,',
  '02/02/2023,Cash,Expense,Transport,-1.89,SGD,Bus fare,',
  'not-a-date,Cash,Expense,Other,-9.99,SGD,broken row,',
  '2023-02-03,Cash,,Shopping,-45.00,SGD,,',
].join('\n');

test('parseCsv handles quotes and commas inside fields', () => {
  const { headers, records } = parseCsv(FAKE_CSV);
  assert.deepEqual(headers, ['Date', 'Wallet', 'Type', 'Category', 'Amount', 'Currency', 'Note', 'Labels']);
  assert.equal(records.length, 5);
  assert.equal(records[0].Note, 'Coffee, toast');
});

test('normaliseCsvRecords maps types, signs, dates, labels', () => {
  const { transactions, skipped } = normaliseCsvRecords(parseCsv(FAKE_CSV).records);
  assert.equal(transactions.length, 4);
  assert.equal(skipped.length, 1);
  assert.deepEqual(transactions[0], {
    date: '2023-01-02', wallet: 'Cash', type: 'expense', category: 'Food & Drink',
    amount_cents: 1250, currency: 'SGD', note: 'Coffee, toast', payee: '',
    labels: ['breakfast', 'daily'],
  });
  assert.equal(transactions[1].type, 'income');
  assert.equal(transactions[1].amount_cents, 500000);
  assert.equal(transactions[2].date, '2023-02-02'); // day-first
  assert.equal(transactions[3].type, 'expense'); // inferred from negative sign
});

test('amount and date parsing edge cases', () => {
  assert.equal(parseAmountToCents('S$1,234.50'), 123450);
  assert.equal(parseAmountToCents('(12.00)'), -1200);
  assert.equal(parseAmountToCents('12,34'), 1234);
  assert.equal(parseAmountToCents(''), null);
  assert.equal(normaliseDate('2024-12-31'), '2024-12-31');
  assert.equal(normaliseDate('31.12.2024'), '2024-12-31');
  assert.equal(normaliseDate('garbage'), null);
});

test('transactionsToSql is idempotent-shaped and escapes quotes', () => {
  const { transactions } = normaliseCsvRecords(parseCsv(FAKE_CSV).records);
  transactions[0].note = "it's a test";
  const sql = transactionsToSql(transactions, 42);
  assert.match(sql, /INSERT OR IGNORE INTO wallets/);
  assert.match(sql, /INSERT OR IGNORE INTO transactions/);
  assert.match(sql, /it''s a test/);
  assert.match(sql, /import_hash/);
  // Same input -> same hashes -> re-import is a no-op.
  assert.equal(sql, transactionsToSql(transactions, 42));
  assert.match(sql, /user_id = 42/); // scoped to the importing user
  assert.throws(() => transactionsToSql(transactions)); // userId is required
});

test('scheduledToSql validates and emits anchor_day', () => {
  const sql = scheduledToSql([{
    name: 'Fake Rent', amount: 1800, type: 'expense', category: 'Housing',
    wallet: 'Cash', frequency: 'monthly', interval: 1, start_date: '2026-01-31',
  }], { userId: 42, today: '2026-04-15' });
  assert.match(sql, /INSERT INTO scheduled_transactions/);
  assert.match(sql, /180000/);
  assert.match(sql, /, 31\);/);
  // Default: next_due skips past occurrences (already in imported history).
  assert.match(sql, /'2026-01-31', '2026-04-30'/);
  // --backfill keeps next_due at start_date.
  const backfilled = scheduledToSql([{
    name: 'Fake Rent', amount: 1800, frequency: 'monthly', start_date: '2026-01-31',
  }], { userId: 42, today: '2026-04-15', backfill: true });
  assert.match(backfilled, /'2026-01-31', '2026-01-31'/);
  assert.throws(() => scheduledToSql([{ name: 'x', amount: 1, frequency: 'weekly-ish', start_date: '2026-01-01' }], { userId: 42 }));
  assert.throws(() => scheduledToSql([{ name: 'x', amount: 1, frequency: 'weekly', start_date: '2026-01-01' }])); // userId required
});
