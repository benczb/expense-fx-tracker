// Multi-user auth: sign-up, login, sessions, invites.
//
// NO Cloudflare secret variables anywhere in this design. Everything
// sensitive lives hashed in D1:
//   - passwords:   PBKDF2-SHA256, per-user random salt (see below)
//   - sessions:    cookie holds a random 32-byte token; D1 stores only
//                  its SHA-256 hash. Logout deletes the row, so sessions
//                  are truly revocable. No signing key needed.
//   - invite codes: shown once when the admin creates one; D1 stores
//                  only the SHA-256 hash of the normalised code.
//
// Sign-up rules: the FIRST account is open and becomes admin
// (bootstrap — sign up immediately after deploying, before sharing the
// URL). Every later sign-up needs a valid, unused, unexpired invite
// code created by the admin.
//
// Passwords: PBKDF2-SHA256 via WebCrypto with a per-user 16-byte random
// salt. 100,000 iterations is the maximum Cloudflare Workers allows for
// PBKDF2, so that is what we use; the count is stored per user so it
// can be raised later without breaking existing hashes.

export const SESSION_COOKIE = 'session';
export const SESSION_TTL_SECONDS = 30 * 24 * 60 * 60; // 30 days
export const INVITE_DEFAULT_DAYS = 7;
export const PBKDF2_ITERATIONS = 100_000;
export const MIN_PASSWORD_LENGTH = 8;

const enc = new TextEncoder();

function base64(bytes) {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}
function base64Decode(str) {
  return Uint8Array.from(atob(str), (c) => c.charCodeAt(0));
}
function base64url(bytes) {
  return base64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Constant-time-ish comparison; length itself leaks, which is fine here. */
export function timingSafeEqual(a, b) {
  const ab = enc.encode(String(a));
  const bb = enc.encode(String(b));
  let diff = ab.length ^ bb.length;
  const len = Math.max(ab.length, bb.length) || 1;
  for (let i = 0; i < len; i++) diff |= (ab[i % (ab.length || 1)] || 0) ^ (bb[i % (bb.length || 1)] || 0);
  return diff === 0;
}

export async function sha256Hex(text) {
  const digest = await crypto.subtle.digest('SHA-256', enc.encode(String(text)));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function pbkdf2(password, saltBytes, iterations) {
  const key = await crypto.subtle.importKey('raw', enc.encode(String(password)), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt: saltBytes, iterations }, key, 256,
  );
  return new Uint8Array(bits);
}

/** Hash a new password. Returns { password_hash, salt, iterations } (base64). */
export async function hashPassword(password, iterations = PBKDF2_ITERATIONS) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const hash = await pbkdf2(password, salt, iterations);
  return { password_hash: base64(hash), salt: base64(salt), iterations };
}

export async function verifyPassword(password, saltB64, hashB64, iterations = PBKDF2_ITERATIONS) {
  try {
    const computed = await pbkdf2(password, base64Decode(saltB64), iterations);
    return timingSafeEqual(base64(computed), hashB64);
  } catch {
    return false;
  }
}

export function normaliseEmail(email) {
  return String(email || '').trim().toLowerCase();
}

export function validateSignupInput(email, password) {
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normaliseEmail(email))) return 'Enter a valid email address';
  if (!password || String(password).length < MIN_PASSWORD_LENGTH) {
    return `Password must be at least ${MIN_PASSWORD_LENGTH} characters`;
  }
  return null;
}

// --- Server-side sessions (D1) ---

/** A fresh raw session token. Only its hash is ever stored. */
export function generateSessionToken() {
  return base64url(crypto.getRandomValues(new Uint8Array(32)));
}

/**
 * Create a session row for the user and return the RAW token for the
 * cookie. Expired sessions are cleaned up opportunistically here.
 */
export async function createSession(db, userId, now = Date.now()) {
  await db.prepare('DELETE FROM sessions WHERE expires_at <= ?')
    .bind(new Date(now).toISOString()).run();
  const token = generateSessionToken();
  const expiresAt = new Date(now + SESSION_TTL_SECONDS * 1000).toISOString();
  await db.prepare(
    'INSERT INTO sessions (user_id, token_hash, created_at, expires_at, last_seen_at) VALUES (?, ?, ?, ?, ?)',
  ).bind(userId, await sha256Hex(token), new Date(now).toISOString(), expiresAt,
    new Date(now).toISOString()).run();
  return token;
}

/**
 * Resolve a cookie token to its user, or null. Expired sessions are
 * deleted on sight; last_seen_at is refreshed at most hourly to avoid
 * a write on every request.
 */
export async function getSessionUser(db, token, now = Date.now()) {
  if (!token || typeof token !== 'string') return null;
  const row = await db.prepare(`
    SELECT s.id AS session_id, s.expires_at, s.last_seen_at,
           u.id, u.email, u.is_admin
    FROM sessions s JOIN users u ON u.id = s.user_id
    WHERE s.token_hash = ?`).bind(await sha256Hex(token)).first();
  if (!row) return null;
  if (Date.parse(row.expires_at) <= now) {
    await db.prepare('DELETE FROM sessions WHERE id = ?').bind(row.session_id).run();
    return null;
  }
  if (!row.last_seen_at || now - Date.parse(row.last_seen_at) > 60 * 60 * 1000) {
    await db.prepare('UPDATE sessions SET last_seen_at = ? WHERE id = ?')
      .bind(new Date(now).toISOString(), row.session_id).run();
  }
  return { id: row.id, email: row.email, is_admin: row.is_admin, session_id: row.session_id };
}

/** Logout: delete the session row so the cookie stops working at once. */
export async function deleteSession(db, token) {
  if (!token || typeof token !== 'string') return;
  await db.prepare('DELETE FROM sessions WHERE token_hash = ?')
    .bind(await sha256Hex(token)).run();
}

export function sessionCookieHeader(token) {
  return `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${SESSION_TTL_SECONDS}`;
}

export function clearCookieHeader() {
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;
}

export function readCookie(request, name) {
  const header = request.headers.get('Cookie') || '';
  for (const part of header.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return v.join('=');
  }
  return null;
}

// --- Invite codes (D1) ---

// Unambiguous alphabet (no 0/O, 1/I/L): 16 chars ≈ 79 bits of entropy.
const INVITE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

/** e.g. "K7QX-4MNP-9RTW-2HJD" — readable aloud, shown once at creation. */
export function generateInviteCode() {
  const chars = [];
  while (chars.length < 16) {
    for (const b of crypto.getRandomValues(new Uint8Array(16))) {
      // Rejection sampling: 248 = 31 * 8, so accepted bytes map evenly.
      if (b < 248 && chars.length < 16) chars.push(INVITE_ALPHABET[b % INVITE_ALPHABET.length]);
    }
  }
  return [0, 4, 8, 12].map((i) => chars.slice(i, i + 4).join('')).join('-');
}

/** Case/dash/space-insensitive: "k7qx 4mnp" and "K7QX-4MNP" are the same code. */
export function normaliseInviteCode(code) {
  return String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

export async function hashInviteCode(code) {
  return sha256Hex(normaliseInviteCode(code));
}

/** Create an invite; returns the plaintext code (shown once, never stored). */
export async function createInvite(db, createdBy, days = INVITE_DEFAULT_DAYS, now = Date.now()) {
  const clampedDays = Math.min(30, Math.max(1, Math.floor(days) || INVITE_DEFAULT_DAYS));
  const code = generateInviteCode();
  const expiresAt = new Date(now + clampedDays * 24 * 60 * 60 * 1000).toISOString();
  const inserted = await db.prepare(
    'INSERT INTO invites (code_hash, created_by, created_at, expires_at) VALUES (?, ?, ?, ?)',
  ).bind(await hashInviteCode(code), createdBy, new Date(now).toISOString(), expiresAt).run();
  return { id: inserted.meta.last_row_id, code, expires_at: expiresAt };
}

/** Pending (unused, unexpired) invites. Never returns codes or hashes. */
export async function listPendingInvites(db, now = Date.now()) {
  const { results } = await db.prepare(`
    SELECT i.id, i.created_at, i.expires_at, u.email AS created_by_email
    FROM invites i LEFT JOIN users u ON u.id = i.created_by
    WHERE i.used_by IS NULL AND i.used_at IS NULL AND i.expires_at > ?
    ORDER BY i.id DESC`).bind(new Date(now).toISOString()).all();
  return results;
}

/** Revoke a pending invite. Returns false if used/unknown. */
export async function revokeInvite(db, id) {
  const r = await db.prepare(
    'DELETE FROM invites WHERE id = ? AND used_by IS NULL AND used_at IS NULL',
  ).bind(id).run();
  return !!r.meta.changes;
}

/**
 * Atomically claim an invite for a sign-up in progress: marks used_at
 * only if still unused and unexpired, so two people racing the same
 * code cannot both get in. Returns the invite id, or null.
 * The caller then creates the user and calls markInviteUsedBy(); if
 * user creation fails, releaseInviteClaim() puts the code back.
 */
export async function claimInvite(db, code, now = Date.now()) {
  if (!normaliseInviteCode(code)) return null;
  const nowIso = new Date(now).toISOString();
  const r = await db.prepare(`
    UPDATE invites SET used_at = ?
    WHERE code_hash = ? AND used_by IS NULL AND used_at IS NULL AND expires_at > ?`,
  ).bind(nowIso, await hashInviteCode(code), nowIso).run();
  if (!r.meta.changes) return null;
  const row = await db.prepare('SELECT id FROM invites WHERE code_hash = ?')
    .bind(await hashInviteCode(code)).first();
  return row ? row.id : null;
}

export async function markInviteUsedBy(db, inviteId, userId) {
  await db.prepare('UPDATE invites SET used_by = ? WHERE id = ?').bind(userId, inviteId).run();
}

export async function releaseInviteClaim(db, inviteId) {
  await db.prepare('UPDATE invites SET used_at = NULL WHERE id = ? AND used_by IS NULL')
    .bind(inviteId).run();
}

// --- Per-user API tokens (for agents / scripts) ---
// Same pattern as sessions: the raw token is shown once at creation;
// D1 stores only its SHA-256 hash plus a short prefix for display.
// Scope is 'read' (GET + read-only MCP tools) or 'write' (mutations
// too). A token acts as its user, with exactly the same data
// isolation and shared-wallet roles as the web UI. Token management
// endpoints themselves require a browser session, so a leaked token
// cannot mint more tokens.

export const API_TOKEN_PREFIX = 'st_';

export async function createApiToken(db, userId, name, scope, now = Date.now()) {
  const cleanScope = scope === 'write' ? 'write' : 'read';
  const cleanName = String(name || '').trim().slice(0, 80) || 'API token';
  const token = API_TOKEN_PREFIX + base64url(crypto.getRandomValues(new Uint8Array(32)));
  const inserted = await db.prepare(
    `INSERT INTO api_tokens (user_id, name, scope, token_hash, token_prefix, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).bind(userId, cleanName, cleanScope, await sha256Hex(token),
    token.slice(0, 11), new Date(now).toISOString()).run();
  // Plaintext returned exactly once, here.
  return { id: inserted.meta.last_row_id, name: cleanName, scope: cleanScope, token };
}

/** Token metadata for the owner. Never returns hashes or raw tokens. */
export async function listApiTokens(db, userId) {
  const { results } = await db.prepare(`
    SELECT id, name, scope, token_prefix, created_at, last_used_at, revoked_at
    FROM api_tokens WHERE user_id = ? ORDER BY id DESC`).bind(userId).all();
  return results;
}

export async function revokeApiToken(db, userId, id, now = Date.now()) {
  const r = await db.prepare(
    'UPDATE api_tokens SET revoked_at = ? WHERE id = ? AND user_id = ? AND revoked_at IS NULL',
  ).bind(new Date(now).toISOString(), id, userId).run();
  return !!r.meta.changes;
}

/**
 * Resolve a Bearer token to { id, email, is_admin, scope, token_id }
 * or null. Revoked tokens never resolve. last_used_at is refreshed at
 * most hourly, like sessions.
 */
export async function getApiTokenUser(db, token, now = Date.now()) {
  if (!token || typeof token !== 'string' || !token.startsWith(API_TOKEN_PREFIX)) return null;
  const row = await db.prepare(`
    SELECT t.id AS token_id, t.scope, t.last_used_at, t.revoked_at,
           u.id, u.email, u.is_admin
    FROM api_tokens t JOIN users u ON u.id = t.user_id
    WHERE t.token_hash = ?`).bind(await sha256Hex(token)).first();
  if (!row || row.revoked_at) return null;
  if (!row.last_used_at || now - Date.parse(row.last_used_at) > 60 * 60 * 1000) {
    await db.prepare('UPDATE api_tokens SET last_used_at = ? WHERE id = ?')
      .bind(new Date(now).toISOString(), row.token_id).run();
  }
  return { id: row.id, email: row.email, is_admin: row.is_admin,
           scope: row.scope, token_id: row.token_id };
}

/** Extract "Bearer <token>" from an Authorization header, or null. */
export function readBearerToken(request) {
  const header = request.headers.get('Authorization') || '';
  const m = /^Bearer\s+(.+)$/i.exec(header.trim());
  return m ? m[1].trim() : null;
}

// --- Recovery codes (shown once, hash only, single-use, lockout) ---
export async function createRecoveryCode(db, userId, now = Date.now()) {
  const code = generateInviteCode();
  await db.prepare(`INSERT INTO recovery_codes (user_id, code_hash, created_at, failed_attempts, locked_until)
    VALUES (?, ?, ?, 0, NULL) ON CONFLICT(user_id) DO UPDATE SET code_hash=excluded.code_hash,
    created_at=excluded.created_at, failed_attempts=0, locked_until=NULL`)
    .bind(userId, await hashInviteCode(code), new Date(now).toISOString()).run();
  return { code };
}
export async function resetPasswordWithRecovery(db, email, code, newPassword, now = Date.now()) {
  const user = await db.prepare('SELECT * FROM users WHERE email = ?').bind(normaliseEmail(email)).first();
  if (!user) return { error: 'Wrong email or recovery code' };
  const row = await db.prepare('SELECT * FROM recovery_codes WHERE user_id = ?').bind(user.id).first();
  if (!row) return { error: 'No recovery code set for this account. Ask the admin to reset it.' };
  if (row.locked_until && row.locked_until > new Date(now).toISOString())
    return { error: 'Too many failed attempts. Try again in 15 minutes.' };
  if ((await hashInviteCode(code)) !== row.code_hash) {
    const fails = (row.failed_attempts || 0) + 1;
    const locked = fails >= 5 ? new Date(now + 15 * 60 * 1000).toISOString() : null;
    await db.prepare('UPDATE recovery_codes SET failed_attempts = ?, locked_until = ? WHERE user_id = ?')
      .bind(locked ? 0 : fails, locked, user.id).run();
    return { error: 'Wrong email or recovery code' };
  }
  const invalid = validateSignupInput(email, newPassword);
  if (invalid) return { error: invalid };
  const { password_hash, salt, iterations } = await hashPassword(newPassword);
  await db.prepare('UPDATE users SET password_hash = ?, salt = ?, iterations = ? WHERE id = ?')
    .bind(password_hash, salt, iterations, user.id).run();
  await db.prepare('DELETE FROM recovery_codes WHERE user_id = ?').bind(user.id).run(); // single-use
  await db.prepare('DELETE FROM sessions WHERE user_id = ?').bind(user.id).run();
  return { ok: true, user_id: user.id };
}
