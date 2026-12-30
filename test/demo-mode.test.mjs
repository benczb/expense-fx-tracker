// View-only demo (DEMO_MODE=1): synthetic full-year data, no login,
// and every mutation, sign-up, import, token or MCP write is refused
// before any database is touched (env here has no DB at all).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { handleApiRequest } from '../src/lib/api.js';
import { DEMO_TRANSACTIONS } from '../src/lib/demo-data.js';

const env = { DEMO_MODE: '1' };
const call = (path, init = {}) => handleApiRequest(
  new Request(`https://demo.example.com${path}`, init), env);
const post = (path, body) => call(path, {
  method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
});

test('synthetic data covers a full year', () => {
  const months = new Set(DEMO_TRANSACTIONS.map((t) => t.date.slice(0, 7)));
  assert.equal(months.size, 12);
  assert.ok(DEMO_TRANSACTIONS.length > 150);
  assert.ok(DEMO_TRANSACTIONS.every((t) => t.date.startsWith('2026-')));
});

test('no login needed: me, bootstrap, transactions, overview', async () => {
  const me = await (await call('/api/me')).json();
  assert.equal(me.demo, true);
  const boot = await (await call('/api/bootstrap')).json();
  assert.ok(boot.wallets.length >= 1 && boot.categories.length >= 10);
  const tx = await (await call('/api/transactions?from=2026-01-01&to=2026-12-31')).json();
  assert.equal(tx.transactions.length, DEMO_TRANSACTIONS.length);
  const ov = await (await call('/api/overview?month=2026-12')).json();
  assert.ok(ov.income_cents > 0 && ov.expense_cents > 0 && ov.by_category.length > 3);
});

test('every write is refused with 403', async () => {
  const writes = [
    ['/api/signup', { email: 'x@example.com', password: 'password-1' }],
    ['/api/login', { email: 'x@example.com', password: 'password-1' }],
    ['/api/reset-password', { email: 'x@example.com', code: 'AAAA', password: 'password-1' }],
    ['/api/transactions', { type: 'expense', amount_cents: 100, wallet_id: 1, date: '2026-12-01' }],
    ['/api/wallets', { name: 'Injected' }],
    ['/api/categories', { name: 'Injected' }],
    ['/api/scheduled', { name: 'Injected' }],
    ['/api/scheduled/run', {}],
    ['/api/tokens', { name: 'Injected', scope: 'write' }],
    ['/api/invites', {}],
    ['/api/import/markdown', { markdown: '- 2026-12-01 Food 1.00 injected', wallet_id: 1 }],
    ['/api/backup/run', {}],
    ['/api/recovery-code', {}],
    ['/api/logout', {}],
  ];
  for (const [path, body] of writes) {
    const res = await post(path, body);
    assert.equal(res.status, 403, path);
  }
  for (const method of ['PUT', 'DELETE', 'PATCH']) {
    const res = await call('/api/transactions/1', { method });
    assert.equal(res.status, 403, method);
  }
});

test('MCP: read tools work, add_expense is refused', async () => {
  const rpc = (method, params) => post('/mcp', { jsonrpc: '2.0', id: 1, method, params });
  const list = await (await rpc('tools/list')).json();
  assert.ok(!list.result.tools.some((t) => t.name === 'add_expense'));
  const read = await (await rpc('tools/call',
    { name: 'monthly_summary', arguments: { month: '2026-12' } })).json();
  assert.ok(JSON.parse(read.result.content[0].text).expense_cents > 0);
  const write = await (await rpc('tools/call',
    { name: 'add_expense', arguments: { amount: 1, category: 'Food & Drink' } })).json();
  assert.equal(write.result.isError, true);
});
