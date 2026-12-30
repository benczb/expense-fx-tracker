// Category dedupe (canonical set): repeated categories from the
// CSV import + seeded defaults merge into one canonical set,
// past transactions/scheduled items keep their tag under the survivor,
// and alias names cannot recreate the duplicates.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { canonicalCategoryName } from '../src/lib/categories.js';
import worker from '../src/worker.js';

test('alias names resolve to the canonical category', () => {
  assert.equal(canonicalCategoryName('Food'), 'Food & Drink');
  assert.equal(canonicalCategoryName(' grocery '), 'Groceries');
  assert.equal(canonicalCategoryName('HEALTH'), 'Healthcare');
  assert.equal(canonicalCategoryName('Housing'), 'Home');
  assert.equal(canonicalCategoryName('Family'), 'Family & Personal');
  assert.equal(canonicalCategoryName('Uncategorized'), 'Uncategorised');
  // Canonical and unrelated names pass through untouched.
  assert.equal(canonicalCategoryName('Food & Drink'), 'Food & Drink');
  assert.equal(canonicalCategoryName('Coffee Beans'), 'Coffee Beans');
});

function fixtureDb() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(readFileSync(new URL('../migrations/0001_init.sql', import.meta.url), 'utf8'));
  return sqlite;
}

test('migration 0006 retags transactions + scheduled, deletes losers', () => {
  const db = fixtureDb();
  // User 1 has both sides of every pair (a typical imported shape).
  db.exec(`
    INSERT INTO users (id, email, password_hash, salt) VALUES (1, 'a@example.com', 'x', 'y');
    INSERT INTO users (id, email, password_hash, salt) VALUES (2, 'b@example.com', 'x', 'y');
    INSERT INTO wallets (id, user_id, name) VALUES (1, 1, 'Cash'), (2, 2, 'Cash');
    INSERT INTO categories (id, user_id, name) VALUES
      (1, 1, 'Food & Drink'), (2, 1, 'Food'),
      (3, 1, 'Groceries'), (4, 1, 'Grocery'),
      (5, 1, 'Healthcare'), (6, 1, 'Health'),
      (7, 1, 'Home'), (8, 1, 'Housing'),
      (9, 1, 'Family & Personal'), (10, 1, 'Family'),
      (11, 1, 'Transport');
    -- User 2 has only loser names (old defaults, no import).
    INSERT INTO categories (id, user_id, name) VALUES
      (21, 2, 'Health'), (22, 2, 'Housing'), (23, 2, 'Family');
    INSERT INTO transactions (user_id, date, amount_cents, type, category_id, wallet_id) VALUES
      (1, '2026-01-01', 100, 'expense', 1, 1),
      (1, '2026-01-02', 200, 'expense', 2, 1),
      (1, '2026-01-03', 300, 'expense', 4, 1),
      (1, '2026-01-04', 400, 'expense', 6, 1),
      (1, '2026-01-05', 500, 'expense', 8, 1),
      (1, '2026-01-06', 600, 'expense', 10, 1),
      (1, '2026-01-07', 700, 'expense', 11, 1),
      (2, '2026-01-01', 800, 'expense', 21, 2),
      (2, '2026-01-02', 900, 'expense', 22, 2),
      (2, '2026-01-03', 1000, 'expense', 23, 2);
    INSERT INTO scheduled_transactions
      (user_id, name, amount_cents, type, category_id, wallet_id, frequency, start_date) VALUES
      (1, 'Clinic', 5000, 'expense', 6, 1, 'monthly', '2026-02-01'),
      (1, 'Rent', 90000, 'expense', 8, 1, 'monthly', '2026-02-01');
  `);
  const before = db.prepare(
    'SELECT COUNT(*) AS n, SUM(amount_cents) AS total FROM transactions').get();

  db.exec(readFileSync(new URL('../migrations/0006_dedupe_categories.sql', import.meta.url), 'utf8'));

  // No transaction lost or untagged; totals unchanged.
  const after = db.prepare(
    'SELECT COUNT(*) AS n, SUM(amount_cents) AS total FROM transactions').get();
  assert.deepEqual({ ...after }, { ...before });
  assert.equal(db.prepare(
    'SELECT COUNT(*) AS n FROM transactions WHERE category_id IS NULL').get().n, 0);
  assert.equal(db.prepare(
    'SELECT COUNT(*) AS n FROM scheduled_transactions WHERE category_id IS NULL').get().n, 0);

  // Every row now sits under the survivor name, per user.
  const names = db.prepare(`
    SELECT t.user_id, c.name, COUNT(*) AS n FROM transactions t
    JOIN categories c ON c.id = t.category_id
    GROUP BY t.user_id, c.name ORDER BY t.user_id, c.name`).all()
    .map((r) => `${r.user_id}|${r.name}|${r.n}`);
  assert.deepEqual(names, [
    '1|Family & Personal|1', '1|Food & Drink|2', '1|Groceries|1',
    '1|Healthcare|1', '1|Home|1', '1|Transport|1',
    '2|Family & Personal|1', '2|Healthcare|1', '2|Home|1',
  ]);
  const sched = db.prepare(`
    SELECT c.name FROM scheduled_transactions s
    JOIN categories c ON c.id = s.category_id ORDER BY s.name`).all()
    .map((r) => r.name);
  assert.deepEqual(sched, ['Healthcare', 'Home']);

  // Loser categories are gone for both users.
  const losers = db.prepare(`
    SELECT COUNT(*) AS n FROM categories
    WHERE name IN ('Food','Grocery','Health','Housing','Family')`).get().n;
  assert.equal(losers, 0);
});

test('seeded defaults have no duplicates; creating an alias returns the canonical', async () => {
  const sqlite = fixtureDb();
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
  const call = async (path, { method = 'GET', body, cookie } = {}) => {
    const res = await worker.fetch(new Request('http://test' + path, {
      method,
      headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    }), { DB });
    const data = await res.json().catch(() => ({}));
    const setCookie = res.headers.get('set-cookie');
    return { status: res.status, data, cookie: setCookie ? setCookie.split(';')[0] : cookie };
  };

  const alice = await call('/api/signup', {
    method: 'POST', body: { email: 'alice@example.com', password: 'alice-password' },
  });
  assert.equal(alice.status, 201);
  const boot = await call('/api/bootstrap', { cookie: alice.cookie });
  const names = boot.data.categories.map((c) => c.name);
  assert.equal(new Set(names).size, names.length);
  for (const loser of ['Food', 'Grocery', 'Health', 'Housing', 'Family']) {
    assert.ok(!names.includes(loser), `default set must not contain ${loser}`);
  }
  for (const survivor of ['Food & Drink', 'Groceries', 'Healthcare', 'Home', 'Family & Personal']) {
    assert.ok(names.includes(survivor), `default set must contain ${survivor}`);
  }

  // Creating 'Health' returns the existing Healthcare, no new row.
  const healthcare = boot.data.categories.find((c) => c.name === 'Healthcare');
  const created = await call('/api/categories', {
    method: 'POST', cookie: alice.cookie, body: { name: 'Health' },
  });
  assert.equal(created.status, 201);
  assert.equal(created.data.id, healthcare.id);
  assert.equal(created.data.name, 'Healthcare');
  const boot2 = await call('/api/bootstrap', { cookie: alice.cookie });
  assert.equal(boot2.data.categories.length, boot.data.categories.length);
});
