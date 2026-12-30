import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import worker from '../src/worker.js';
import { backupKeysToPrune, dumpDatabase } from '../src/lib/backup.js';

const sqlite = new DatabaseSync(':memory:');
sqlite.exec(readFileSync(new URL('../migrations/0001_init.sql', import.meta.url), 'utf8'));
sqlite.exec(readFileSync(new URL('../migrations/0003_recovery_backup.sql', import.meta.url), 'utf8'));
const DB = { prepare(sql) { const stmt = sqlite.prepare(sql); let binds = [];
  return { bind(...a) { binds = a; return this; },
    async run() { const i = stmt.run(...binds); return { meta: { changes: Number(i.changes), last_row_id: Number(i.lastInsertRowid) } }; },
    async all() { return { results: stmt.all(...binds) }; },
    async first() { return stmt.get(...binds) ?? null; } }; } };
const env = { DB };
async function call(path, { method = 'GET', body, cookie } = {}) {
  const res = await worker.fetch(new Request('http://test' + path, { method,
    headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
    body: body ? JSON.stringify(body) : undefined }), env);
  const data = await res.json().catch(() => ({}));
  const sc = res.headers.get('set-cookie');
  return { status: res.status, data, cookie: sc ? sc.split(';')[0] : cookie };
}
let admin, bob, code;
before(async () => {
  admin = await call('/api/signup', { method: 'POST', body: { email: 'alice@example.com', password: 'alice-password-1' } });
  const inv = await call('/api/invites', { method: 'POST', cookie: admin.cookie, body: {} });
  bob = await call('/api/signup', { method: 'POST', body: { email: 'bob@example.com', password: 'bob-password-1', invite_code: inv.data.code } });
  assert.equal(bob.status, 201);
});
test('recovery code: wrong fails, correct resets, reuse fails, sessions invalidated', async () => {
  const created = await call('/api/recovery-code', { method: 'POST', cookie: bob.cookie, body: {} });
  assert.equal(created.status, 201); code = created.data.code;
  const wrong = await call('/api/reset-password', { method: 'POST', body: { email: 'bob@example.com', code: 'AAAA-AAAA-AAAA-AAAA', password: 'new-password-1' } });
  assert.equal(wrong.status, 401);
  const ok = await call('/api/reset-password', { method: 'POST', body: { email: 'bob@example.com', code, password: 'new-password-1' } });
  assert.equal(ok.status, 200);
  const reuse = await call('/api/reset-password', { method: 'POST', body: { email: 'bob@example.com', code, password: 'another-password' } });
  assert.equal(reuse.status, 401);
  const meOld = await call('/api/me', { cookie: bob.cookie });
  assert.equal(meOld.status, 401); // session invalidated
  const login = await call('/api/login', { method: 'POST', body: { email: 'bob@example.com', password: 'new-password-1' } });
  assert.equal(login.status, 200); bob = login;
});
test('non-admin cannot reset others; admin can generate code for bob', async () => {
  const users = await call('/api/admin/users', { cookie: admin.cookie });
  const bobId = users.data.users.find(u => u.email === 'bob@example.com').id;
  const denied = await call(`/api/admin/users/${bobId}/recovery-code`, { method: 'POST', cookie: bob.cookie, body: {} });
  assert.equal(denied.status, 403);
  const made = await call(`/api/admin/users/${bobId}/recovery-code`, { method: 'POST', cookie: admin.cookie, body: {} });
  assert.equal(made.status, 201);
  const ok = await call('/api/reset-password', { method: 'POST', body: { email: 'bob@example.com', code: made.data.code, password: 'bob-final-pass' } });
  assert.equal(ok.status, 200);
});
test('backup dump + pruning', async () => {
  const dump = await dumpDatabase(DB);
  assert.equal(dump.tables.users.length, 2);
  const daily = Array.from({ length: 35 }, (_, i) => `daily/2026-01-${String(i + 1).padStart(2, '0')}.json`);
  const monthly = Array.from({ length: 14 }, (_, i) => `monthly/${2025 + Math.floor(i / 12)}-${String(i % 12 + 1).padStart(2, '0')}.json`);
  const prune = backupKeysToPrune([...daily, ...monthly, 'annual/2025.json', 'annual/2026.json']);
  assert.equal(prune.filter(k => k.startsWith('daily/')).length, 5);
  assert.equal(prune.filter(k => k.startsWith('monthly/')).length, 2);
  assert.ok(!prune.some(k => k.startsWith('annual/'))); // annual indefinite
});

import { validateBackup, runBackup } from '../src/lib/backup.js';
test('backup gate: blank and count-drop rejected, annual never overwritten', async () => {
  assert.equal(validateBackup({ tables: { users: [], wallets: [], transactions: [] } }).ok, false);
  const good = { tables: { users: [{}], wallets: [{}], transactions: Array(100).fill({ type: 'expense', amount_cents: 100 }) } };
  assert.equal(validateBackup(good, { transactions: 100 }).ok, true);
  assert.equal(validateBackup({ tables: { users: [{}], wallets: [{}], transactions: [{}] } }, { transactions: 100 }).ok, false);
  // fake R2
  const store = new Map();
  const BACKUPS = {
    async put(k, v) { store.set(k, String(v)); },
    async get(k) { return store.has(k) ? { text: async () => store.get(k) } : null; },
    async head(k) { return store.has(k) ? {} : null; },
    async delete(k) { store.delete(k); },
    async list({ prefix }) { return { objects: [...store.keys()].filter(k => k.startsWith(prefix)).map(key => ({ key })) }; },
  };
  sqlite.exec("INSERT INTO transactions (user_id, wallet_id, type, amount_cents, date) SELECT id, (SELECT id FROM wallets LIMIT 1), 'expense', 500, '2026-12-01' FROM users LIMIT 1");
  const r1 = await runBackup({ DB, BACKUPS }, '2027-01-01');
  assert.ok(r1.key); assert.ok(store.has('annual/2026.json'));
  const annualBefore = store.get('annual/2026.json');
  await runBackup({ DB, BACKUPS }, '2027-01-02');
  assert.equal(store.get('annual/2026.json'), annualBefore); // never overwritten
  assert.ok(store.has('monthly/2027-01.json'));
});
