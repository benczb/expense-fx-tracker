// Regression test for a regression report: the phone add form
// kept posting duplicates, and the category grid pushed Save out of
// reach. Server side: one client_request_id per form must create at
// most one transaction, even when the same request arrives twice.
// Client side (static): Save is disabled while saving, the form sends
// its client_request_id, and picking a category collapses the grid.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import worker from '../src/worker.js';

const sqlite = new DatabaseSync(':memory:');
// Deliberately only the original schema: the client_request_id column
// must be added lazily, exactly as on the live D1 before migration
// 0004 is applied.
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

async function call(path, { method = 'GET', body, cookie } = {}) {
  const res = await worker.fetch(new Request('http://test' + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  }), env);
  const data = await res.json().catch(() => ({}));
  const setCookie = res.headers.get('set-cookie');
  return { status: res.status, data, cookie: setCookie ? setCookie.split(';')[0] : cookie };
}

let alice, bob, walletId, catId;
const txBody = (extra = {}) => ({
  type: 'expense', amount_cents: 450, wallet_id: walletId, category_id: catId,
  date: '2026-12-23', ...extra,
});
const txCount = () => sqlite.prepare('SELECT COUNT(*) AS n FROM transactions').get().n;

before(async () => {
  alice = await call('/api/signup', { method: 'POST', body: { email: 'alice@example.com', password: 'alice-password' } });
  assert.equal(alice.status, 201);
  const invite = await call('/api/invites', { method: 'POST', cookie: alice.cookie, body: {} });
  bob = await call('/api/signup', { method: 'POST', body: { email: 'bob@example.com', password: 'bob-password-1', invite_code: invite.data.code } });
  assert.equal(bob.status, 201);
  const boot = await call('/api/bootstrap', { cookie: alice.cookie });
  walletId = boot.data.wallets[0].id;
  catId = boot.data.categories[0].id;
});

test('same client_request_id twice creates one transaction', async () => {
  const first = await call('/api/transactions', {
    method: 'POST', cookie: alice.cookie, body: txBody({ client_request_id: 'form-0001-abcd' }),
  });
  assert.equal(first.status, 201);
  const again = await call('/api/transactions', {
    method: 'POST', cookie: alice.cookie, body: txBody({ client_request_id: 'form-0001-abcd' }),
  });
  assert.equal(again.status, 200);
  assert.equal(again.data.id, first.data.id);
  assert.equal(again.data.duplicate, true);
  assert.equal(txCount(), 1);
});

test('concurrent double-tap with one key creates one transaction', async () => {
  const [a, b] = await Promise.all([
    call('/api/transactions', { method: 'POST', cookie: alice.cookie, body: txBody({ client_request_id: 'form-0002-abcd' }) }),
    call('/api/transactions', { method: 'POST', cookie: alice.cookie, body: txBody({ client_request_id: 'form-0002-abcd' }) }),
  ]);
  assert.equal(a.data.id, b.data.id);
  assert.equal(txCount(), 2);
});

test('a different key, or no key, is a new transaction', async () => {
  const other = await call('/api/transactions', {
    method: 'POST', cookie: alice.cookie, body: txBody({ client_request_id: 'form-0003-abcd' }),
  });
  assert.equal(other.status, 201);
  const noKey = await call('/api/transactions', { method: 'POST', cookie: alice.cookie, body: txBody() });
  assert.equal(noKey.status, 201);
  assert.equal(txCount(), 4);
});

test('the same key under another user is their own transaction', async () => {
  const boot = await call('/api/bootstrap', { cookie: bob.cookie });
  const res = await call('/api/transactions', {
    method: 'POST', cookie: bob.cookie,
    body: {
      type: 'expense', amount_cents: 450, wallet_id: boot.data.wallets[0].id,
      category_id: boot.data.categories[0].id, date: '2026-12-23',
      client_request_id: 'form-0001-abcd',
    },
  });
  assert.equal(res.status, 201);
  assert.equal(txCount(), 5);
});

test('a malformed client_request_id is rejected, nothing inserted', async () => {
  const res = await call('/api/transactions', {
    method: 'POST', cookie: alice.cookie, body: txBody({ client_request_id: 'x' }),
  });
  assert.equal(res.status, 400);
  assert.equal(txCount(), 5);
});

test('app form: save guard, idempotency key, collapsing category grid', () => {
  const app = readFileSync(new URL('../src/pages/app.astro', import.meta.url), 'utf8');
  // Save cannot fire twice while a request is in flight.
  assert.match(app, /if\(state\.txSaving\)return/);
  assert.match(app, /saveBtn\.disabled=true;saveBtn\.textContent='Saving…'/);
  // The form sends its per-form key.
  assert.match(app, /body\.client_request_id=state\.txRequestId/);
  assert.match(app, /state\.txRequestId=existing\?null:newRequestId\(\)/);
  // Picking a category collapses the grid to the selected row.
  assert.match(app, /id="tx-cat-selected"/);
  assert.match(app, /state\.txCategory=Number\(b\.dataset\.cat\);state\.txCatsOpen=false;renderCatGrid\(\);focusAmount\(\)/);
  assert.match(app, /selBtn\.onclick=\(\)=>\{state\.txCatsOpen=true;renderCatGrid\(\)\}/);
  // Less tap, less scrolling (phone UX): a new entry starts
  // on the category grid with no keyboard covering it, picking a
  // category lands focus on the amount, Enter saves, and the form
  // rows are compact pairs instead of one field per row.
  assert.match(app, /if\(existing&&!viewOnly\)setTimeout\(focusAmount,50\)/);
  assert.match(app, /function focusAmount\(\)\{const a=\$\('#tx-amount'\);a\.focus\(\)/);
  assert.match(app, /e\.key==='Enter'.*\$\('#tx-save'\)\.click\(\)/);
  assert.match(app, /class="txamount"/);
  assert.equal((app.match(/class="txrow2"/g) || []).length, 2);
  // Category comes before Amount in the form, matching the flow.
  assert.ok(app.indexOf('id="tx-cats"') < app.indexOf('id="tx-amount"'));
});
