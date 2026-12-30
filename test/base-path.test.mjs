// Subpath hosting (BASE_PATH=/expense): prefix stripping in the
// worker entry, relative frontend links/fetches so the same build
// works at a domain root or under a prefix.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { normaliseBasePath, stripBasePath } from '../src/lib/base-path.js';

const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');

test('normaliseBasePath', () => {
  assert.equal(normaliseBasePath(''), '');
  assert.equal(normaliseBasePath(undefined), '');
  assert.equal(normaliseBasePath('/expense'), '/expense');
  assert.equal(normaliseBasePath('/expense/'), '/expense');
  assert.equal(normaliseBasePath('expense'), '/expense');
});

test('stripBasePath: root deploy passes through', () => {
  assert.equal(stripBasePath('/', ''), '/');
  assert.equal(stripBasePath('/app', ''), '/app');
  assert.equal(stripBasePath('/api/me', ''), '/api/me');
});

test('stripBasePath: subpath deploy', () => {
  assert.equal(stripBasePath('/expense', '/expense'), '/');
  assert.equal(stripBasePath('/expense/', '/expense'), '/');
  assert.equal(stripBasePath('/expense/app', '/expense'), '/app');
  assert.equal(stripBasePath('/expense/api/me', '/expense'), '/api/me');
  assert.equal(stripBasePath('/expense/mcp', '/expense'), '/mcp');
  assert.equal(stripBasePath('/other', '/expense'), null);
  assert.equal(stripBasePath('/expenses', '/expense'), null);
});

test('frontend uses relative API paths and links (base-safe)', () => {
  const app = read('../src/pages/app.astro');
  assert.doesNotMatch(app, /'\/api\//);
  assert.doesNotMatch(app, /href="\//);
  assert.match(app, /api\('api\/me'\)/);
  const landing = read('../src/pages/index.astro');
  assert.doesNotMatch(landing, /href="\//);
  assert.match(landing, /href=\{base \+ 'app'\}/);
  const manifest = read('../public/manifest.webmanifest');
  assert.match(manifest, /"start_url": "app"/);
});
