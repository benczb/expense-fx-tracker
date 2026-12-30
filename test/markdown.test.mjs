// Markdown export/import parsing + safe note rendering.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseMarkdownTransactions, renderMarkdownExport, renderMarkdownNote, escapeHtml,
} from '../src/lib/markdown.js';

test('list lines: unsigned = expense, + = income, multi-word categories', () => {
  const { transactions, skipped } = parseMarkdownTransactions([
    '- 2026-12-18 Food & Drink 12.30 lunch with Sam',
    '- 2026-12-18 Transport 1.90',
    '- 2026-12-01 +5000 Salary December pay',
    '- 2026-12-02 -70 Bills & Fees broadband',
    'not a transaction line',
    '- 2026-12-03 Groceries 1,234.50 big shop',
  ].join('\n'), ['Food & Drink', 'Transport', 'Salary', 'Bills & Fees', 'Groceries']);
  assert.equal(transactions.length, 5);
  assert.deepEqual(transactions[0], {
    date: '2026-12-18', category: 'Food & Drink', type: 'expense',
    amount_cents: 1230, note: 'lunch with Sam', wallet: '',
  });
  assert.equal(transactions[2].type, 'income');
  assert.equal(transactions[2].amount_cents, 500000);
  assert.equal(transactions[3].type, 'expense');
  assert.equal(transactions[4].amount_cents, 123450);
  assert.equal(skipped.length, 1);
});

test('unknown category falls back to words before the amount', () => {
  const { transactions } = parseMarkdownTransactions('- 2026-12-18 Coffee Beans 18.00 bag');
  assert.equal(transactions[0].category, 'Coffee Beans');
  assert.equal(transactions[0].note, 'bag');
});

test('markdown table import, Type column wins, sign otherwise', () => {
  const { transactions, skipped } = parseMarkdownTransactions([
    '| Date | Category | Amount | Note |',
    '| --- | --- | ---: | --- |',
    '| 2026-12-18 | Food & Drink | -12.30 | lunch |',
    '| 2026-12-01 | Salary | 5000.00 | pay |',
    '',
    '| Date | Category | Wallet | Type | Amount | Note |',
    '| --- | --- | --- | --- | ---: | --- |',
    '| 2026-12-05 | Gifts | Cash | expense | 25.00 | present |',
  ].join('\n'));
  assert.equal(skipped.length, 0);
  assert.equal(transactions[0].type, 'expense');
  assert.equal(transactions[1].type, 'income');
  assert.equal(transactions[2].type, 'expense'); // Type beats positive sign
  assert.equal(transactions[2].wallet, 'Cash');
});

test('export has frontmatter + daily tables and round-trips', () => {
  const tx = [
    { date: '2026-12-01', type: 'income', amount_cents: 500000, currency: 'SGD',
      category_name: 'Salary', wallet_name: 'Cash', note: 'pay', payee: '' },
    { date: '2026-12-18', type: 'expense', amount_cents: 1230, currency: 'SGD',
      category_name: 'Food & Drink', wallet_name: 'Cash', note: 'lunch | with Sam', payee: '' },
  ];
  const md = renderMarkdownExport({
    title: 'Expense FX Tracker', period: '2026-12', from: '2026-12-01', to: '2026-12-31',
    transactions: tx,
  });
  assert.match(md, /^---\ntitle: "Expense FX Tracker"/);
  assert.match(md, /income: 5000\.00/);
  assert.match(md, /expenses: 12\.30/);
  assert.match(md, /## 2026-12-18/);
  assert.match(md, /lunch \\\| with Sam/); // pipe escaped in table cell

  const back = parseMarkdownTransactions(md);
  assert.equal(back.skipped.length, 0, JSON.stringify(back.skipped));
  assert.equal(back.transactions.length, 2);
  assert.equal(back.transactions[0].type, 'income');
  assert.equal(back.transactions[1].amount_cents, 1230);
  assert.equal(back.transactions[1].category, 'Food & Drink');
});

test('note rendering: safe subset, HTML escaped, bad links not linked', () => {
  assert.equal(escapeHtml('<b>&"'), '&lt;b&gt;&amp;&quot;');
  const html = renderMarkdownNote(
    '**bold** and *italic* and `code` [site](https://example.com)\n' +
    '<script>alert(1)</script> [x](javascript:alert(1))');
  assert.match(html, /<strong>bold<\/strong>/);
  assert.match(html, /<em>italic<\/em>/);
  assert.match(html, /<code>code<\/code>/);
  assert.match(html, /<a href="https:\/\/example\.com"[^>]*>site<\/a>/);
  assert.doesNotMatch(html, /<script>/);
  assert.match(html, /&lt;script&gt;/);
  assert.doesNotMatch(html, /href="javascript:/);

  const list = renderMarkdownNote('- one\n- two');
  assert.equal(list, '<ul><li>one</li><li>two</li></ul>');
  assert.equal(renderMarkdownNote(''), '');
});
