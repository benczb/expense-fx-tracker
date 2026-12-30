// Subpath hosting helpers (BASE_PATH=/expense). Kept framework-free
// so they are unit-testable without the Astro/Cloudflare handler.

/** Normalise a BASE_PATH value: "" or "/expense" (no trailing slash). */
export function normaliseBasePath(value) {
  const v = String(value || '').trim().replace(/\/+$/, '');
  return v && !v.startsWith('/') ? `/${v}` : v;
}

/**
 * Strip the base prefix from a pathname.
 * Returns the internal pathname, or null when the request is
 * outside the base path.
 */
export function stripBasePath(pathname, basePath) {
  const base = normaliseBasePath(basePath);
  if (!base) return pathname;
  if (pathname === base) return '/';
  if (pathname.startsWith(`${base}/`)) return pathname.slice(base.length);
  return null;
}
