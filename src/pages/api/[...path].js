// Thin Astro wrapper: all api/* logic lives in src/lib/api.js
// (framework-agnostic, unit-tested with node --test). Under a
// BASE_PATH subpath the prefix is stripped so the API core always
// sees root paths (/api/...).
import { env } from 'cloudflare:workers';
import { handleApiRequest } from '../../lib/api.js';
import { stripBasePath } from '../../lib/base-path.js';

export const prerender = false;

export const ALL = ({ request }) => {
  const url = new URL(request.url);
  const pathname = stripBasePath(url.pathname, env.BASE_PATH);
  if (pathname && pathname !== url.pathname) {
    url.pathname = pathname;
    request = new Request(url, request);
  }
  return handleApiRequest(request, env);
};
