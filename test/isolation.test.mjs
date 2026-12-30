// Integration test: real schema + real Worker code, with a tiny D1 shim
// over node:sqlite (Node >= 22.5). Proves bootstrap first-user admin,
// invite-only sign-up after that, per-user seeding, and that user B
// cannot read or modify user A's personal rows even by guessing ids.
// (No secret variables: env is just the DB binding.)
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

let alice, bob, aliceTxId, aliceSchedId, aliceWalletId;

before(async () => {
  // Bootstrap: first sign-up needs no invite and becomes admin.
  alice = await call('/api/signup', { method: 'POST', body: { email: 'Alice@Example.com', password: 'alice-password' } });
  assert.equal(alice.status, 201);
  assert.equal(alice.data.is_admin, true); // first user is admin

  // After that, sign-up is invite-only.
  assert.equal((await call('/api/signup', { method: 'POST', body: { email: 'bob@example.com', password: 'bob-password-1' } })).status, 403);
  assert.equal((await call('/api/signup', { method: 'POST', body: { email: 'bob@example.com', password: 'bob-password-1', invite_code: 'XXXX-XXXX-XXXX-XXXX' } })).status, 403);

  const invite = await call('/api/invites', { method: 'POST', cookie: alice.cookie, body: {} });
  assert.equal(invite.status, 201);
  bob = await call('/api/signup', { method: 'POST', body: { email: 'bob@example.com', password: 'bob-password-1', invite_code: invite.data.code.toLowerCase() } });
  assert.equal(bob.status, 201);
  assert.equal(bob.data.is_admin, false);

  // Invite is single-use.
  assert.equal((await call('/api/signup', { method: 'POST', body: { email: 'carol@example.com', password: 'carol-password', invite_code: invite.data.code } })).status, 403);

  // Duplicate email refused; wrong password refused; right password works.
  assert.equal((await call('/api/signup', { method: 'POST', body: { email: 'alice@example.com', password: 'alice-password' } })).status, 409);
  assert.equal((await call('/api/login', { method: 'POST', body: { email: 'alice@example.com', password: 'wrong-password' } })).status, 401);
  assert.equal((await call('/api/login', { method: 'POST', body: { email: 'alice@example.com', password: 'alice-password' } })).status, 200);

  // Passwords are hashed at rest, never plain.
  const row = sqlite.prepare('SELECT password_hash, salt, iterations FROM users WHERE email = ?').get('alice@example.com');
  assert.ok(row.password_hash && row.salt && row.iterations === 100000);
  assert.ok(!row.password_hash.includes('alice'));

  // Alice gets seeded defaults and creates data.
  const boot = await call('/api/bootstrap', { cookie: alice.cookie });
  assert.equal(boot.data.wallets.length, 1);
  assert.ok(boot.data.categories.length >= 16);
  aliceWalletId = boot.data.wallets[0].id;
  const catId = boot.data.categories[0].id;

  const tx = await call('/api/transactions', {
    method: 'POST', cookie: alice.cookie,
    body: { type: 'expense', amount_cents: 1234, wallet_id: aliceWalletId, category_id: catId, date: '2026-12-01', note: 'alice only' },
  });
  assert.equal(tx.status, 201);
  aliceTxId = tx.data.id;

  const sched = await call('/api/scheduled', {
    method: 'POST', cookie: alice.cookie,
    body: { name: 'Alice rent', type: 'expense', amount_cents: 100000, wallet_id: aliceWalletId, category_id: catId, frequency: 'monthly', start_date: '2099-01-01' },
  });
  assert.equal(sched.status, 201);
  aliceSchedId = sched.data.id;
});

test('user B sees none of user A data', async () => {
  const txs = await call('/api/transactions?month=2026-12', { cookie: bob.cookie });
  assert.equal(txs.data.transactions.length, 0);
  const overview = await call('/api/overview?month=2026-12', { cookie: bob.cookie });
  assert.equal(overview.data.expense_cents, 0);
  const sched = await call('/api/scheduled', { cookie: bob.cookie });
  assert.equal(sched.data.scheduled.length, 0);
  const boot = await call('/api/bootstrap', { cookie: bob.cookie });
  assert.ok(!boot.data.wallets.some((w) => w.id === aliceWalletId));
});

test('user B cannot modify or delete user A rows by id', async () => {
  const bobBoot = await call('/api/bootstrap', { cookie: bob.cookie });
  const bobWallet = bobBoot.data.wallets[0].id;

  const put = await call(`/api/transactions/${aliceTxId}`, {
    method: 'PUT', cookie: bob.cookie,
    body: { type: 'expense', amount_cents: 1, wallet_id: bobWallet, date: '2026-12-02' },
  });
  assert.equal(put.status, 404);

  const del = await call(`/api/transactions/${aliceTxId}`, { method: 'DELETE', cookie: bob.cookie });
  assert.equal(del.status, 404);

  const delSched = await call(`/api/scheduled/${aliceSchedId}`, { method: 'DELETE', cookie: bob.cookie });
  assert.equal(delSched.status, 404);

  // Bob cannot attach a transaction to Alice's wallet either.
  const forge = await call('/api/transactions', {
    method: 'POST', cookie: bob.cookie,
    body: { type: 'expense', amount_cents: 500, wallet_id: aliceWalletId, date: '2026-12-03' },
  });
  assert.equal(forge.status, 400);

  // Alice's data is untouched.
  const txs = await call('/api/transactions?month=2026-12', { cookie: alice.cookie });
  assert.equal(txs.data.transactions.length, 1);
  assert.equal(txs.data.transactions[0].amount_cents, 1234);
  const sched = await call('/api/scheduled', { cookie: alice.cookie });
  assert.equal(sched.data.scheduled[0].active, 1);
});

test('unauthenticated requests are refused', async () => {
  assert.equal((await call('/api/transactions')).status, 401);
  assert.equal((await call('/api/bootstrap')).status, 401);
  assert.equal((await call('/api/scheduled/run', { method: 'POST' })).status, 401);
});
