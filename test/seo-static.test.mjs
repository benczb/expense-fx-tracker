// Static privacy checks against source files (build output is
// verified separately; these run without a build). The whole site
// sits behind the site lock; /app, /api, /mcp stay out of indexes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';

const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');

test('robots.txt allows landing, disallows app/api/mcp/llms', () => {
  const robots = read('../src/pages/robots.txt.js');
  assert.match(robots, /Allow: \/\$/);
  assert.match(robots, /Disallow: \/app/);
  assert.match(robots, /Disallow: \/api\//);
  assert.match(robots, /Disallow: \/mcp/);
  assert.match(robots, /Disallow: \/llms\.txt/);
  assert.match(robots, /prerender = true/);
});

test('sitemap lists only the landing page', () => {
  const sitemap = read('../src/pages/sitemap.xml.js');
  assert.match(sitemap, /prerender = true/);
  assert.doesNotMatch(sitemap, /\$\{base\}\/(app|api|mcp)/);
});

test('llms.txt describes API, MCP, markdown and token auth, no user data', () => {
  const llms = read('../public/llms.txt');
  assert.match(llms, /POST \/mcp/);
  assert.match(llms, /add_expense/);
  assert.match(llms, /\/api\/openapi\.json/);
  assert.match(llms, /\/api\/export\.md/);
  assert.match(llms, /\/api\/import\/markdown/);
  assert.match(llms, /Authorization: Bearer/);
  assert.doesNotMatch(llms, /@gmail|@hotmail|password is/i);
});

test('landing page: meta, canonical, OG, JSON-LD, prerendered, no external requests', () => {
  const landing = read('../src/pages/index.astro');
  assert.match(landing, /prerender = true/);
  assert.match(landing, /name="description"/);
  assert.match(landing, /rel="canonical"/);
  assert.match(landing, /og:title/);
  assert.match(landing, /twitter:card/);
  assert.match(landing, /application\/ld\+json/);
  assert.match(landing, /<h1>/);
  assert.doesNotMatch(landing, /src="https?:|href="https?:\/\/[^"]*\.css|fonts\./);
});

test('app shell is prerendered, noindex, manifest + favicon linked', () => {
  const app = read('../src/pages/app.astro');
  assert.match(app, /prerender = true/);
  assert.match(app, /name="robots" content="noindex, nofollow"/);
  assert.match(app, /manifest\.webmanifest/);
  assert.match(app, /favicon\.svg/);
  assert.ok(existsSync(new URL('../public/favicon.svg', import.meta.url)));
  assert.ok(existsSync(new URL('../public/manifest.webmanifest', import.meta.url)));
});

test('_headers: immutable hashed assets, private app and roots', () => {
  const headers = read('../public/_headers');
  assert.match(headers, /\/_astro\/\*[\s\S]*immutable/);
  assert.match(headers, /\/app[\s\S]*private, no-store/);
  assert.match(headers, /\/app[\s\S]*X-Robots-Tag: noindex/);
  assert.match(headers, /^\/\n {2}Cache-Control: private, no-store/m);
});

test('no client redirect flicker: server-side session redirect, ?about shows landing', () => {
  const landing = read('../src/pages/index.astro');
  assert.doesNotMatch(landing, /fetch\('\/api\/me'\)/);
  assert.doesNotMatch(landing, /location\.replace/);
  const entry = read('../src/worker-entry.js');
  assert.match(entry, /searchParams\.has\('about'\)/);
  assert.match(entry, /location: '\/app'/);
  assert.match(entry, /siteLockGate/);
});
