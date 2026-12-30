import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  hashPassword, verifyPassword, validateSignupInput, timingSafeEqual,
  sha256Hex, generateSessionToken, generateInviteCode,
  normaliseInviteCode, hashInviteCode, PBKDF2_ITERATIONS,
} from '../src/lib/auth.js';

// Low iteration count in tests only, for speed; production uses the default.
const FAST = 1000;

test('password hash/verify: correct passes, wrong fails, salt is random', async () => {
  const a = await hashPassword('correct horse battery', FAST);
  const b = await hashPassword('correct horse battery', FAST);
  assert.notEqual(a.salt, b.salt); // per-user random salt
  assert.notEqual(a.password_hash, b.password_hash);
  assert.equal(a.iterations, FAST);
  assert.ok(!a.password_hash.includes('correct')); // never stored plain
  assert.equal(await verifyPassword('correct horse battery', a.salt, a.password_hash, a.iterations), true);
  assert.equal(await verifyPassword('wrong password', a.salt, a.password_hash, a.iterations), false);
  assert.equal(await verifyPassword('correct horse battery', 'garbage', 'garbage', FAST), false);
});

test('default iteration count is the Workers PBKDF2 maximum', () => {
  assert.equal(PBKDF2_ITERATIONS, 100_000);
});

test('signup input validation', () => {
  assert.equal(validateSignupInput('bob@example.com', 'long-enough'), null);
  assert.match(validateSignupInput('not-an-email', 'long-enough'), /email/);
  assert.match(validateSignupInput('bob@example.com', 'short'), /at least/);
});

test('sha256Hex matches the known SHA-256 of "abc"', async () => {
  assert.equal(await sha256Hex('abc'),
    'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
});

test('session tokens are long, url-safe and unique', () => {
  const a = generateSessionToken();
  const b = generateSessionToken();
  assert.notEqual(a, b);
  assert.ok(a.length >= 43); // 32 random bytes, base64url
  assert.match(a, /^[A-Za-z0-9_-]+$/);
});

test('invite codes are grouped, readable and unique', () => {
  const a = generateInviteCode();
  const b = generateInviteCode();
  assert.notEqual(a, b);
  assert.match(a, /^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/);
  assert.ok(!/[01ILO]/.test(a)); // no ambiguous characters
});

test('invite code normalisation: case/dashes/spaces do not matter', async () => {
  assert.equal(normaliseInviteCode('k7qx-4mnp 9rtw'), 'K7QX4MNP9RTW');
  assert.equal(await hashInviteCode('k7qx-4mnp-9rtw-2hjd'),
    await hashInviteCode('K7QX 4MNP 9RTW 2HJD'));
  assert.notEqual(await hashInviteCode('K7QX-4MNP-9RTW-2HJD'),
    await hashInviteCode('K7QX-4MNP-9RTW-2HJE'));
});

test('timingSafeEqual basics', () => {
  assert.equal(timingSafeEqual('abc', 'abc'), true);
  assert.equal(timingSafeEqual('abc', 'abd'), false);
  assert.equal(timingSafeEqual('abc', 'abcd'), false);
});
