// Agent access: API tokens (scope, isolation, revocation), MCP
// tools/list + tools/call, markdown export/import endpoints, and
// private/noindex headers on authenticated routes.
// Real schema + real API code over a node:sqlite D1 shim.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import worker from '../src/worker.js';

const sqlite = new DatabaseSync(':memory:');
sqlite.exec(readFileSync(new URL('../migrations/0001_init.sql', import.meta.url), 'utf8'));

const DB = {
  prepare(sql) {
    const stmt = sqlite.prepare(sql);
    let binds = [];
    return {
      bind(...args) { binds = args; return this; },
      async run() {
        const info = stmt.run(...binds);
        return { meta: { changes: Number(info.changes), last_row_id: Number(info.lastInsertRowid) } };
      },
      async all() { return { results: stmt.all(...binds) }; },
      async first() { return stmt.get(...binds) ?? null; },
    };
  },
};
const env = { DB };

async function call(path, { method = 'GET', body, cookie, token, headers = {} } = {}) {
  const res = await worker.fetch(new Request('http://test' + path, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(cookie ? { Cookie: cookie } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: body === undefined ? undefined
      : (typeof body === 'string' ? body : JSON.stringify(body)),
  }), env);
  const text = await res.text();
  let data = {};
  try { data = JSON.parse(text); } catch { /* markdown etc. */ }
  const setCookie = res.headers.get('set-cookie');
  return {
    status: res.status, data, text, headers: res.headers,
    cookie: setCookie ? setCookie.split(';')[0] : cookie,
  };
}
const mcp = (token, method, params, id = 1) =>
  call('/mcp', { method: 'POST', token, body: { jsonrpc: '2.0', id, method, params } });

let alice, bob, aliceWallet, readToken, writeToken, bobToken;

before(async () => {
  alice = await call('/api/signup', { method: 'POST',
    body: { email: 'alice@example.com', password: 'alice-password' } });
  assert.equal(alice.status, 201);
  const invite = await call('/api/invites', { method: 'POST', cookie: alice.cookie, body: {} });
  bob = await call('/api/signup', { method: 'POST',
    body: { email: 'bob@example.com', password: 'bob-password-1', invite_code: invite.data.code } });
  assert.equal(bob.status, 201);

  const boot = await call('/api/bootstrap', { cookie: alice.cookie });
  aliceWallet = boot.data.wallets[0].id;
  const food = boot.data.categories.find((c) => c.name === 'Food & Drink');
  const tx = await call('/api/transactions', { method: 'POST', cookie: alice.cookie, body: {
    type: 'expense', amount_cents: 1230, wallet_id: aliceWallet,
    category_id: food.id, date: '2026-12-18', note: 'lunch **with** Sam',
  } });
  assert.equal(tx.status, 201);

  readToken = (await call('/api/tokens', { method: 'POST', cookie: alice.cookie,
    body: { name: 'reader', scope: 'read' } })).data;
  writeToken = (await call('/api/tokens', { method: 'POST', cookie: alice.cookie,
    body: { name: 'writer', scope: 'write' } })).data;
  bobToken = (await call('/api/tokens', { method: 'POST', cookie: bob.cookie,
    body: { name: 'bob agent', scope: 'write' } })).data;
  assert.match(readToken.token, /^st_/);
});

test('tokens: stored hashed, listed without secrets, session-only management', async () => {
  const row = sqlite.prepare('SELECT token_hash FROM api_tokens WHERE id = ?')
    .get(readToken.id);
  assert.notEqual(row.token_hash, readToken.token);
  assert.match(row.token_hash, /^[0-9a-f]{64}$/);

  const list = await call('/api/tokens', { cookie: alice.cookie });
  assert.equal(list.data.tokens.length, 2);
  assert.equal(JSON.stringify(list.data).includes(readToken.token), false);
  assert.equal(JSON.stringify(list.data).includes('token_hash'), false);

  // A token cannot mint or list tokens, even a write token.
  assert.equal((await call('/api/tokens', { method: 'POST', token: writeToken.token,
    body: { name: 'evil', scope: 'write' } })).status, 403);
  assert.equal((await call('/api/tokens', { token: writeToken.token })).status, 403);
  // Nor invite codes.
  assert.equal((await call('/api/invites', { method: 'POST', token: writeToken.token,
    body: {} })).status, 403);
});

test('read token reads but cannot write; write token writes as its user', async () => {
  const me = await call('/api/me', { token: readToken.token });
  assert.equal(me.status, 200);
  assert.equal(me.data.email, 'alice@example.com');
  assert.equal(me.data.scope, 'read');

  const txs = await call('/api/transactions?month=2026-12', { token: readToken.token });
  assert.equal(txs.data.transactions.length, 1);

  const denied = await call('/api/transactions', { method: 'POST', token: readToken.token, body: {
    type: 'expense', amount_cents: 100, wallet_id: aliceWallet, date: '2026-12-18',
  } });
  assert.equal(denied.status, 403);

  const added = await call('/api/transactions', { method: 'POST', token: writeToken.token, body: {
    type: 'expense', amount_cents: 190, wallet_id: aliceWallet, date: '2026-12-18', note: 'bus',
  } });
  assert.equal(added.status, 201);
});

test('token cannot cross users: bob sees none of alice data', async () => {
  const txs = await call('/api/transactions', { token: bobToken.token });
  assert.equal(txs.data.transactions.length, 0);
  // Bob's write token cannot spend from Alice's wallet by id.
  const forge = await call('/api/transactions', { method: 'POST', token: bobToken.token, body: {
    type: 'expense', amount_cents: 100, wallet_id: aliceWallet, date: '2026-12-18',
  } });
  assert.equal(forge.status, 400);
  const overview = await call('/api/overview?month=2026-12', { token: bobToken.token });
  assert.equal(overview.data.expense_cents, 0);
});

test('revoked and bogus tokens are refused', async () => {
  const temp = (await call('/api/tokens', { method: 'POST', cookie: alice.cookie,
    body: { name: 'temp', scope: 'read' } })).data;
  assert.equal((await call('/api/me', { token: temp.token })).status, 200);
  assert.equal((await call(`/api/tokens/${temp.id}`,
    { method: 'DELETE', cookie: alice.cookie })).status, 200);
  assert.equal((await call('/api/me', { token: temp.token })).status, 401);
  assert.equal((await call('/api/me', { token: 'st_not-a-real-token' })).status, 401);
  assert.equal((await call('/mcp', { method: 'POST', body: '{}' })).status, 401);
});

test('markdown export endpoint + Accept negotiation, private headers', async () => {
  const res = await call('/api/export.md?month=2026-12', { token: readToken.token });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/markdown/);
  assert.match(res.headers.get('content-disposition'), /expense-fx-tracker-2026-12\.md/);
  assert.match(res.text, /^---\ntitle:/);
  assert.match(res.text, /Food & Drink/);
  assert.equal(res.headers.get('x-robots-tag'), 'noindex, nofollow');
  assert.equal(res.headers.get('cache-control'), 'private, no-store');

  const negotiated = await call('/api/transactions?month=2026-12',
    { token: readToken.token, headers: { Accept: 'text/markdown' } });
  assert.match(negotiated.headers.get('content-type'), /text\/markdown/);
  assert.match(negotiated.text, /## 2026-12-18/);

  // Bob exporting the same month gets an empty document, not Alice's rows.
  const bobExport = await call('/api/export.md?month=2026-12', { token: bobToken.token });
  assert.doesNotMatch(bobExport.text, /Food & Drink/);
});

test('markdown import endpoint inserts once, dedupes on re-paste', async () => {
  const markdown = '- 2026-12-19 Groceries 45.60 weekly shop\n- 2026-12-19 Transport 1.90 bus';
  const first = await call('/api/import/markdown', { method: 'POST', token: writeToken.token,
    body: { markdown, wallet_id: aliceWallet } });
  assert.equal(first.status, 200);
  assert.equal(first.data.inserted, 2);
  const second = await call('/api/import/markdown', { method: 'POST', token: writeToken.token,
    body: { markdown, wallet_id: aliceWallet } });
  assert.equal(second.data.inserted, 0);
  assert.equal(second.data.duplicates, 2);
  // Read token cannot import.
  assert.equal((await call('/api/import/markdown', { method: 'POST', token: readToken.token,
    body: { markdown, wallet_id: aliceWallet } })).status, 403);
});

test('MCP initialize, tools/list, tools/call with scope + isolation', async () => {
  const init = await mcp(readToken.token, 'initialize', { protocolVersion: '2025-03-26' });
  assert.equal(init.data.result.serverInfo.name, 'expense-fx-tracker');

  const list = await mcp(readToken.token, 'tools/list', {});
  const names = list.data.result.tools.map((t) => t.name);
  assert.deepEqual(names.sort(),
    ['add_expense', 'list_scheduled', 'list_transactions', 'list_wallets', 'monthly_summary']);

  const summary = await mcp(readToken.token, 'tools/call',
    { name: 'monthly_summary', arguments: { month: '2026-12' } });
  assert.ok(summary.data.result.structuredContent.expense_cents >= 1230);

  // Read token: add_expense is a tool error, not a silent write.
  const denied = await mcp(readToken.token, 'tools/call',
    { name: 'add_expense', arguments: { amount: 5, category: 'Food & Drink' } });
  assert.equal(denied.data.result.isError, true);

  const added = await mcp(writeToken.token, 'tools/call',
    { name: 'add_expense', arguments: {
      amount: 3.50, category: 'Food & Drink', date: '2026-12-20', note: 'coffee' } });
  assert.equal(added.data.result.structuredContent.ok, true);

  // Bob's token over MCP sees only Bob's (empty) data.
  const bobList = await mcp(bobToken.token, 'tools/call',
    { name: 'list_transactions', arguments: {} });
  assert.equal(bobList.data.result.structuredContent.transactions.length, 0);

  const unknown = await mcp(readToken.token, 'tools/call', { name: 'nope', arguments: {} });
  assert.equal(unknown.data.error.code, -32602);
});

test('openapi is public and describes agent endpoints', async () => {
  const res = await call('/api/openapi.json');
  assert.equal(res.status, 200);
  assert.equal(res.data.openapi, '3.1.0');
  assert.ok(res.data.paths['/mcp']);
  assert.ok(res.data.paths['/api/export.md']);
  assert.ok(res.data.components.securitySchemes.bearerToken);
});

test('authenticated API responses are noindex + no-store', async () => {
  const res = await call('/api/me', { cookie: alice.cookie });
  assert.equal(res.headers.get('x-robots-tag'), 'noindex, nofollow');
  assert.equal(res.headers.get('cache-control'), 'private, no-store');
});
