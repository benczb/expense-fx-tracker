// Thin Astro wrapper: all /api/* logic lives in src/lib/api.js
// (framework-agnostic, unit-tested with node --test).
import { env } from 'cloudflare:workers';
import { handleApiRequest } from '../../lib/api.js';

export const prerender = false;

export const ALL = ({ request }) => handleApiRequest(request, env);
