// Server-side sessions + invite codes, no secret variables anywhere:
// env is only the DB binding. Raw tokens/codes must never be in the DB.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import worker from '../src/worker.js';
import { sha256Hex } from '../src/lib/auth.js';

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
  return { status: res.status, data, cookie: setCookie ? setCookie.split(';')[0] : cookie, setCookie };
}

let admin, bob;

before(async () => {
  admin = await call('/api/signup', { method: 'POST', body: { email: 'alice@example.com', password: 'alice-password-1' } });
  assert.equal(admin.status, 201);
  assert.equal(admin.data.is_admin, true);
});

test('bootstrap: second sign-up without invite is refused', async () => {
  const r = await call('/api/signup', { method: 'POST', body: { email: 'bob@example.com', password: 'bob-password-1' } });
  assert.equal(r.status, 403);
  assert.match(r.data.error, /invite-only/);
});

test('invite lifecycle: create, list without code, redeem once', async () => {
  const created = await call('/api/invites', { method: 'POST', cookie: admin.cookie, body: {} });
  assert.equal(created.status, 201);
  assert.match(created.data.code, /^[A-Z2-9]{4}(-[A-Z2-9]{4}){3}$/);

  // Only the hash is stored; the plaintext code is nowhere in the row.
  const row = sqlite.prepare('SELECT * FROM invites WHERE id = ?').get(created.data.id);
  assert.ok(!JSON.stringify(row).includes(created.data.code.replace(/-/g, '')));
  assert.equal(row.code_hash, await sha256Hex(created.data.code.replace(/-/g, '')));

  const list = await call('/api/invites', { cookie: admin.cookie });
  assert.equal(list.data.invites.length, 1);
  assert.ok(!JSON.stringify(list.data).includes(created.data.code));

  bob = await call('/api/signup', {
    method: 'POST',
    body: { email: 'bob@example.com', password: 'bob-password-1', invite_code: created.data.code },
  });
  assert.equal(bob.status, 201);
  assert.equal(bob.data.is_admin, false);

  // Single-use, and no longer listed as pending.
  const reuse = await call('/api/signup', {
    method: 'POST',
    body: { email: 'other@example.com', password: 'other-password', invite_code: created.data.code },
  });
  assert.equal(reuse.status, 403);
  assert.equal((await call('/api/invites', { cookie: admin.cookie })).data.invites.length, 0);
  // Revoking a used invite fails.
  assert.equal((await call(`/api/invites/${created.data.id}`, { method: 'DELETE', cookie: admin.cookie })).status, 404);
});

test('invite management is admin-only', async () => {
  assert.equal((await call('/api/invites', { method: 'POST', cookie: bob.cookie, body: {} })).status, 403);
  assert.equal((await call('/api/invites', { cookie: bob.cookie })).status, 403);
  assert.equal((await call('/api/invites/1', { method: 'DELETE', cookie: bob.cookie })).status, 403);
  assert.equal((await call('/api/invites', { method: 'POST', body: {} })).status, 401);
});

test('expired and revoked invites cannot be redeemed', async () => {
  const a = await call('/api/invites', { method: 'POST', cookie: admin.cookie, body: {} });
  sqlite.prepare("UPDATE invites SET expires_at = '2000-01-01T00:00:00.000Z' WHERE id = ?").run(a.data.id);
  assert.equal((await call('/api/signup', {
    method: 'POST', body: { email: 'x@example.com', password: 'x-password-1', invite_code: a.data.code },
  })).status, 403);

  const b = await call('/api/invites', { method: 'POST', cookie: admin.cookie, body: {} });
  assert.equal((await call(`/api/invites/${b.data.id}`, { method: 'DELETE', cookie: admin.cookie })).status, 200);
  assert.equal((await call('/api/signup', {
    method: 'POST', body: { email: 'y@example.com', password: 'y-password-1', invite_code: b.data.code },
  })).status, 403);
});

test('session: raw token only in cookie, hash in DB', async () => {
  const login = await call('/api/login', { method: 'POST', body: { email: 'alice@example.com', password: 'alice-password-1' } });
  assert.equal(login.status, 200);
  assert.match(login.setCookie, /HttpOnly/);
  assert.match(login.setCookie, /Secure/);
  assert.match(login.setCookie, /SameSite=Lax/);
  const rawToken = login.cookie.split('=')[1];
  const rows = sqlite.prepare('SELECT * FROM sessions').all();
  assert.ok(rows.length >= 1);
  for (const row of rows) assert.ok(!JSON.stringify(row).includes(rawToken));
  assert.ok(rows.every((r) => /^[0-9a-f]{64}$/.test(r.token_hash)));
  const expectedHash = await sha256Hex(rawToken);
  assert.ok(rows.some((r) => r.token_hash === expectedHash));
  const mine = rows.find((r) => r.user_id === 1);
  assert.ok(mine);
  assert.equal((await call('/api/me', { cookie: login.cookie })).status, 200);
  assert.equal((await call('/api/me', { cookie: 'session=garbage-token' })).status, 401);
  assert.equal((await call('/api/me', { cookie: `session=${rawToken}x` })).status, 401);
});

test('logout revokes that session only', async () => {
  const one = await call('/api/login', { method: 'POST', body: { email: 'bob@example.com', password: 'bob-password-1' } });
  const two = await call('/api/login', { method: 'POST', body: { email: 'bob@example.com', password: 'bob-password-1' } });
  assert.notEqual(one.cookie, two.cookie);
  assert.equal((await call('/api/logout', { method: 'POST', cookie: one.cookie })).status, 200);
  assert.equal((await call('/api/me', { cookie: one.cookie })).status, 401); // revoked
  assert.equal((await call('/api/me', { cookie: two.cookie })).status, 200); // other device fine
});

test('expired session is refused and cleaned up', async () => {
  const login = await call('/api/login', { method: 'POST', body: { email: 'bob@example.com', password: 'bob-password-1' } });
  const rawToken = login.cookie.split('=')[1];
  const hash = await sha256Hex(rawToken);
  sqlite.prepare("UPDATE sessions SET expires_at = '2000-01-01T00:00:00.000Z' WHERE token_hash = ?").run(hash);
  assert.equal((await call('/api/me', { cookie: login.cookie })).status, 401);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM sessions WHERE token_hash = ?').get(hash).n, 0);
});
