// Framework-agnostic worker shape used by the node tests (and as the
// reference for src/worker-entry.js, the deploy entry that wraps the
// built Astro handler). Pages/static assets are Astro's job in prod;
// here fetch() serves only /api/* and /mcp.
import { handleApiRequest, scheduledHandler } from './lib/api.js';

export { handleApiRequest, scheduledHandler };

export default {
  fetch: (request, env) => handleApiRequest(request, env),
  scheduled: scheduledHandler,
};
