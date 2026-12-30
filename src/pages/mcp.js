// MCP endpoint for agents (POST mcp, JSON-RPC). Logic in
// src/lib/api.js + src/lib/mcp.js; Bearer <redacted> token or session auth.
// BASE_PATH prefix is stripped like the API wrapper.
import { env } from 'cloudflare:workers';
import { handleApiRequest } from '../lib/api.js';
import { stripBasePath } from '../lib/base-path.js';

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
