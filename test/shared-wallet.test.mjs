// Shared household wallets: owner/editor/viewer roles, member removal,
// creator recording, scheduled items on shared wallets, and personal
// isolation staying intact.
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

async function signup(email, password, adminCookie) {
  let invite_code;
  if (adminCookie) {
    const inv = await call('/api/invites', { method: 'POST', cookie: adminCookie, body: {} });
    assert.equal(inv.status, 201);
    invite_code = inv.data.code;
  }
  const r = await call('/api/signup', { method: 'POST', body: { email, password, invite_code } });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  const me = await call('/api/me', { cookie: r.cookie });
  return { ...r, id: me.data.id, email };
}

let alice, bob, viewer, outsider, householdId, aliceCat, bobCat, householdTxId;

before(async () => {
  alice = await signup('alice@example.com', 'alice-password-1');
  bob = await signup('bob@example.com', 'bob-password-1', alice.cookie);
  viewer = await signup('viewer@example.com', 'viewer-password', alice.cookie);
  outsider = await signup('outsider@example.com', 'outsider-password', alice.cookie);

  const w = await call('/api/wallets', {
    method: 'POST', cookie: alice.cookie,
    body: { name: 'Household', initial_balance_cents: 100000 },
  });
  assert.equal(w.status, 201);
  householdId = w.data.id;

  aliceCat = (await call('/api/bootstrap', { cookie: alice.cookie })).data.categories
    .find((c) => c.name === 'Groceries').id;
  bobCat = (await call('/api/bootstrap', { cookie: bob.cookie })).data.categories
    .find((c) => c.name === 'Food & Drink').id;
});

test('owner adds editor + viewer by email; bad cases refused', async () => {
  assert.equal((await call(`/api/wallets/${householdId}/members`, {
    method: 'POST', cookie: alice.cookie, body: { email: 'bob@example.com', role: 'editor' },
  })).status, 201);
  assert.equal((await call(`/api/wallets/${householdId}/members`, {
    method: 'POST', cookie: alice.cookie, body: { email: 'viewer@example.com', role: 'viewer' },
  })).status, 201);
  // Unknown email, owner re-add, non-owner adding, non-member probing.
  assert.equal((await call(`/api/wallets/${householdId}/members`, {
    method: 'POST', cookie: alice.cookie, body: { email: 'nobody@example.com' },
  })).status, 404);
  assert.equal((await call(`/api/wallets/${householdId}/members`, {
    method: 'POST', cookie: alice.cookie, body: { email: 'alice@example.com' },
  })).status, 400);
  assert.equal((await call(`/api/wallets/${householdId}/members`, {
    method: 'POST', cookie: bob.cookie, body: { email: 'outsider@example.com' },
  })).status, 403);
  assert.equal((await call(`/api/wallets/${householdId}/members`, { cookie: outsider.cookie })).status, 404);

  const members = await call(`/api/wallets/${householdId}/members`, { cookie: bob.cookie });
  assert.equal(members.data.my_role, 'editor');
  assert.deepEqual(members.data.members.map((m) => m.role), ['owner', 'editor', 'viewer']);
});

test('editor sees, adds and edits shared transactions; creator recorded', async () => {
  const tx = await call('/api/transactions', {
    method: 'POST', cookie: alice.cookie,
    body: { type: 'expense', amount_cents: 5000, wallet_id: householdId, category_id: aliceCat, date: '2026-12-10', note: 'weekly shop' },
  });
  assert.equal(tx.status, 201);
  householdTxId = tx.data.id;

  // Bob sees it, with the owner's category name and creator.
  let list = await call('/api/transactions?month=2026-12', { cookie: bob.cookie });
  let row = list.data.transactions.find((t) => t.id === householdTxId);
  assert.ok(row);
  assert.equal(row.category_name, 'Groceries'); // the owner's category, visible to member
  assert.equal(row.creator_email, 'alice@example.com');
  assert.equal(row.is_shared, 1);
  assert.equal(row.my_role, 'editor');

  // Bob adds with HER category; the owner sees name + creator.
  const tx2 = await call('/api/transactions', {
    method: 'POST', cookie: bob.cookie,
    body: { type: 'expense', amount_cents: 1800, wallet_id: householdId, category_id: bobCat, date: '2026-12-11', note: 'lunch' },
  });
  assert.equal(tx2.status, 201);
  list = await call('/api/transactions?month=2026-12', { cookie: alice.cookie });
  row = list.data.transactions.find((t) => t.id === tx2.data.id);
  assert.equal(row.category_name, 'Food & Drink');
  assert.equal(row.creator_email, 'bob@example.com');
  assert.equal(row.user_id, alice.id); // wallet owner scope
  assert.equal(row.created_by_user_id, bob.id);

  // Editor can edit and delete household rows.
  assert.equal((await call(`/api/transactions/${householdTxId}`, {
    method: 'PUT', cookie: bob.cookie,
    body: { type: 'expense', amount_cents: 5500, wallet_id: householdId, category_id: bobCat, date: '2026-12-10' },
  })).status, 200);
  assert.equal((await call(`/api/transactions/${tx2.data.id}`, { method: 'DELETE', cookie: bob.cookie })).status, 200);

  // Overview + wallet balance include the shared wallet for members.
  const overview = await call('/api/overview?month=2026-12', { cookie: bob.cookie });
  assert.equal(overview.data.expense_cents, 5500);
  const boot = await call('/api/bootstrap', { cookie: bob.cookie });
  const household = boot.data.wallets.find((w) => w.id === householdId);
  assert.equal(household.balance_cents, 100000 - 5500);
  assert.equal(household.is_shared, true);
  assert.equal(household.members.length, 3);
});

test('viewer is read-only', async () => {
  const list = await call('/api/transactions?month=2026-12', { cookie: viewer.cookie });
  assert.ok(list.data.transactions.some((t) => t.id === householdTxId));
  const boot = await call('/api/bootstrap', { cookie: viewer.cookie });
  const viewerCat = boot.data.categories[0].id;
  assert.equal((await call('/api/transactions', {
    method: 'POST', cookie: viewer.cookie,
    body: { type: 'expense', amount_cents: 100, wallet_id: householdId, category_id: viewerCat, date: '2026-12-12' },
  })).status, 403);
  assert.equal((await call(`/api/transactions/${householdTxId}`, {
    method: 'PUT', cookie: viewer.cookie,
    body: { type: 'expense', amount_cents: 1, wallet_id: householdId, date: '2026-12-12' },
  })).status, 403);
  assert.equal((await call(`/api/transactions/${householdTxId}`, { method: 'DELETE', cookie: viewer.cookie })).status, 403);
  assert.equal((await call('/api/scheduled', {
    method: 'POST', cookie: viewer.cookie,
    body: { name: 'Nope', type: 'expense', amount_cents: 100, wallet_id: householdId, frequency: 'monthly', start_date: '2099-01-01' },
  })).status, 403);
});

test('non-member cannot see or access the shared wallet by id', async () => {
  const list = await call('/api/transactions?month=2026-12', { cookie: outsider.cookie });
  assert.equal(list.data.transactions.length, 0);
  assert.equal((await call('/api/overview?month=2026-12', { cookie: outsider.cookie })).data.expense_cents, 0);
  const boot = await call('/api/bootstrap', { cookie: outsider.cookie });
  assert.ok(!boot.data.wallets.some((w) => w.id === householdId));
  assert.equal((await call('/api/transactions', {
    method: 'POST', cookie: outsider.cookie,
    body: { type: 'expense', amount_cents: 100, wallet_id: householdId, date: '2026-12-12' },
  })).status, 400);
  assert.equal((await call(`/api/transactions/${householdTxId}`, { method: 'DELETE', cookie: outsider.cookie })).status, 404);
});

test('personal wallets stay private', async () => {
  const aliceBoot = await call('/api/bootstrap', { cookie: alice.cookie });
  const aliceCash = aliceBoot.data.wallets.find((w) => w.name === 'Cash');
  assert.equal(aliceCash.is_shared, false);
  const tx = await call('/api/transactions', {
    method: 'POST', cookie: alice.cookie,
    body: { type: 'expense', amount_cents: 999, wallet_id: aliceCash.id, category_id: aliceCat, date: '2026-12-13', note: 'personal' },
  });
  assert.equal(tx.status, 201);
  const bobList = await call('/api/transactions?month=2026-12', { cookie: bob.cookie });
  assert.ok(!bobList.data.transactions.some((t) => t.id === tx.data.id));
});

test('scheduled item on shared wallet: members see it, only creator deletes', async () => {
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Singapore' });
  const sched = await call('/api/scheduled', {
    method: 'POST', cookie: bob.cookie,
    body: { name: 'Household rent', type: 'expense', amount_cents: 200000, wallet_id: householdId, category_id: bobCat, frequency: 'monthly', start_date: today },
  });
  assert.equal(sched.status, 201);

  // Posted immediately (due today); the owner sees it, created by bob.
  const aliceList = await call('/api/transactions', { cookie: alice.cookie });
  const posted = aliceList.data.transactions.find((t) => t.scheduled_id === sched.data.id);
  assert.ok(posted);
  assert.equal(posted.creator_email, 'bob@example.com');
  assert.equal(posted.category_name, 'Food & Drink');

  const aliceSched = await call('/api/scheduled', { cookie: alice.cookie });
  const seen = aliceSched.data.scheduled.find((s) => s.id === sched.data.id);
  assert.ok(seen);
  assert.equal(seen.can_edit, 0);
  assert.equal(seen.creator_email, 'bob@example.com');
  assert.equal((await call(`/api/scheduled/${sched.data.id}`, { method: 'DELETE', cookie: alice.cookie })).status, 403);
  assert.equal((await call(`/api/scheduled/${sched.data.id}`, { method: 'DELETE', cookie: outsider.cookie })).status, 404);
  assert.equal((await call(`/api/scheduled/${sched.data.id}`, { method: 'DELETE', cookie: bob.cookie })).status, 200);
});

test('role change, removal and leaving cut access immediately', async () => {
  // Downgrade bob to viewer: writes stop.
  assert.equal((await call(`/api/wallets/${householdId}/members/${bob.id}`, {
    method: 'PUT', cookie: alice.cookie, body: { role: 'viewer' },
  })).status, 200);
  assert.equal((await call('/api/transactions', {
    method: 'POST', cookie: bob.cookie,
    body: { type: 'expense', amount_cents: 100, wallet_id: householdId, category_id: bobCat, date: '2026-12-14' },
  })).status, 403);
  // Back to editor, then remove her entirely.
  await call(`/api/wallets/${householdId}/members/${bob.id}`, {
    method: 'PUT', cookie: alice.cookie, body: { role: 'editor' },
  });
  assert.equal((await call(`/api/wallets/${householdId}/members/${bob.id}`, {
    method: 'DELETE', cookie: alice.cookie,
  })).status, 200);
  const list = await call('/api/transactions?month=2026-12', { cookie: bob.cookie });
  assert.ok(!list.data.transactions.some((t) => t.wallet_id === householdId));
  assert.equal((await call('/api/transactions', {
    method: 'POST', cookie: bob.cookie,
    body: { type: 'expense', amount_cents: 100, wallet_id: householdId, category_id: bobCat, date: '2026-12-14' },
  })).status, 400);
  // Her past household rows remain for the owner.
  const aliceList = await call('/api/transactions?month=2026-12', { cookie: alice.cookie });
  assert.ok(aliceList.data.transactions.some((t) => t.id === householdTxId));

  // Viewer leaves voluntarily; owner cannot be removed.
  assert.equal((await call(`/api/wallets/${householdId}/members/${viewer.id}`, {
    method: 'DELETE', cookie: viewer.cookie,
  })).status, 200);
  assert.equal((await call(`/api/wallets/${householdId}/members/${alice.id}`, {
    method: 'DELETE', cookie: alice.cookie,
  })).status, 400);
  // A member cannot remove someone else.
  await call(`/api/wallets/${householdId}/members`, {
    method: 'POST', cookie: alice.cookie, body: { email: 'bob@example.com', role: 'editor' },
  });
  await call(`/api/wallets/${householdId}/members`, {
    method: 'POST', cookie: alice.cookie, body: { email: 'viewer@example.com', role: 'viewer' },
  });
  assert.equal((await call(`/api/wallets/${householdId}/members/${viewer.id}`, {
    method: 'DELETE', cookie: bob.cookie,
  })).status, 403);
});
