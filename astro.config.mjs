import { defineConfig } from 'astro/config';
import cloudflare from '@astrojs/cloudflare';

// Expense FX Tracker: one Astro app on Cloudflare Workers.
// Landing page and app shell are prerendered; only the API/MCP
// routes run on the server. Set SITE_URL to your deployed origin
// (used for canonical/OG URLs) before building. For subpath
// hosting (e.g. https://example.com/expense), also set
// BASE_PATH=/expense for both the build and the Worker binding.
export default defineConfig({
  site: process.env.SITE_URL || 'http://localhost:4321',
  base: process.env.BASE_PATH || undefined,
  output: 'server',
  session: false,
  adapter: cloudflare({ imageService: 'passthrough' }),
  build: { inlineStylesheets: 'auto' },
  vite: { define: { 'import.meta.env.DEMO_MODE': JSON.stringify(process.env.DEMO_MODE || '') } },
});
