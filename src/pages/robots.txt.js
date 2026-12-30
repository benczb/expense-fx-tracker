// Prerendered /robots.txt. Keep the app/API/MCP out of indexes.
export const prerender = true;
export const GET = () => new Response([
  'User-agent: *',
  'Allow: /$',
  'Disallow: /app',
  'Disallow: /api/',
  'Disallow: /mcp',
  'Disallow: /llms.txt',
  '',
].join('\n'), { headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
