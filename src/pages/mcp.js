// MCP endpoint for agents (POST /mcp, JSON-RPC). Logic in
// src/lib/api.js + src/lib/mcp.js; Bearer API token or session auth.
import { env } from 'cloudflare:workers';
import { handleApiRequest } from '../lib/api.js';

export const prerender = false;

export const ALL = ({ request }) => handleApiRequest(request, env);
