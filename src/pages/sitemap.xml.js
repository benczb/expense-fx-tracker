// Prerendered sitemap: landing page only. No app, API or MCP.
export const prerender = true;
export const GET = ({ site }) => {
  const base = (site?.toString() || 'http://localhost:4321/').replace(/\/$/, '');
  return new Response(
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">` +
    `<url><loc>${base}/</loc><changefreq>monthly</changefreq><priority>1.0</priority></url>` +
    `</urlset>\n`,
    { headers: { 'Content-Type': 'application/xml; charset=utf-8' } },
  );
};
