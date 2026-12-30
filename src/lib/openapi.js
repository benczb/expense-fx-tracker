// OpenAPI 3.1 description of the HTTP API, served at
// GET /api/openapi.json (public, contains no user data).
// Keep in sync with src/lib/api.js when routes change; AGENTS.md and
// public/llms.txt are the human/agent-readable companions.

const err = { description: 'Error', content: { 'application/json': {
  schema: { type: 'object', properties: { error: { type: 'string' } } } } } };
const ok = (description, schema) => ({ description, content: {
  'application/json': { schema: schema || { type: 'object' } } } });
const idParam = (name) => ({ name, in: 'path', required: true,
  schema: { type: 'integer' } });
const monthParam = { name: 'month', in: 'query', required: false,
  description: 'YYYY-MM', schema: { type: 'string', pattern: '^\\d{4}-\\d{2}$' } };
const txBody = { required: true, content: { 'application/json': { schema: {
  type: 'object',
  required: ['type', 'amount_cents', 'wallet_id', 'date'],
  properties: {
    type: { type: 'string', enum: ['expense', 'income', 'transfer'] },
    amount_cents: { type: 'integer', minimum: 1,
      description: 'Positive integer cents; the sign lives in type.' },
    wallet_id: { type: 'integer' },
    transfer_wallet_id: { type: 'integer', nullable: true },
    category_id: { type: 'integer', nullable: true },
    date: { type: 'string', format: 'date', example: '2026-12-18' },
    currency: { type: 'string', default: 'SGD' },
    note: { type: 'string' }, payee: { type: 'string' },
    client_request_id: { type: 'string',
      description: 'POST only, optional idempotency key: reusing the same id returns the original transaction (200, duplicate:true) instead of creating a second copy.' },
  },
} } } };

export const OPENAPI = {
  openapi: '3.1.0',
  info: {
    title: 'Expense FX Tracker API',
    version: '1.0.0',
    description:
      'Self-hosted multi-user expense tracker. Authenticate with a ' +
      'session cookie (browser) or a per-user API token: ' +
      '`Authorization: Bearer st_...` (create one in the app under ' +
      'More > API tokens; scope read or write). A token acts as its ' +
      'user with identical data isolation and shared-wallet roles. ' +
      'Money is integer cents. Agents may prefer the MCP endpoint ' +
      'at POST /mcp or markdown at GET /api/export.md.',
  },
  servers: [{ url: '/' }],
  security: [{ bearerToken: [] }, { sessionCookie: [] }],
  components: {
    securitySchemes: {
      bearerToken: { type: 'http', scheme: 'bearer',
        description: 'Per-user API token (st_...), scope read or write.' },
      sessionCookie: { type: 'apiKey', in: 'cookie', name: 'session' },
    },
  },
  paths: {
    '/api/signup': { post: { summary: 'Create account (first = admin; later need invite_code)',
      security: [], responses: { 201: ok('Created + session cookie'), 403: err, 409: err } } },
    '/api/login': { post: { summary: 'Sign in (session cookie)', security: [],
      responses: { 200: ok('Signed in'), 401: err } } },
    '/api/logout': { post: { summary: 'Sign out (revokes session; session auth only)',
      responses: { 200: ok('Signed out') } } },
    '/api/me': { get: { summary: 'Current user', responses: { 200: ok('User'), 401: err } } },
    '/api/bootstrap': { get: { summary: 'Wallets (with balances/members) + categories',
      responses: { 200: ok('Bootstrap data') } } },
    '/api/transactions': {
      get: { summary: 'List transactions visible to you (own + shared wallets). ' +
               'Send Accept: text/markdown for a markdown document instead.',
        parameters: [monthParam], responses: { 200: ok('Transactions + summary') } },
      post: { summary: 'Add a transaction (write scope)', requestBody: txBody,
        responses: { 201: ok('Created, {id}'), 400: err, 403: err } },
    },
    '/api/transactions/{id}': {
      put: { summary: 'Edit a transaction (write scope)', parameters: [idParam('id')],
        requestBody: txBody, responses: { 200: ok('Updated'), 403: err, 404: err } },
      delete: { summary: 'Delete a transaction (write scope)', parameters: [idParam('id')],
        responses: { 200: ok('Deleted'), 403: err, 404: err } },
    },
    '/api/overview': { get: { summary: 'Monthly income/expense totals + by-category',
      parameters: [monthParam], responses: { 200: ok('Overview') } } },
    '/api/wallets': { post: { summary: 'Create a wallet (write scope)',
      responses: { 201: ok('Created, {id}') } } },
    '/api/wallets/{id}/members': {
      get: { summary: 'List shared-wallet members', parameters: [idParam('id')],
        responses: { 200: ok('Members'), 404: err } },
      post: { summary: 'Add member by email (owner only, write scope)',
        parameters: [idParam('id')], responses: { 201: ok('Added'), 403: err, 404: err } },
    },
    '/api/categories': { post: { summary: 'Create a category (write scope)',
      responses: { 201: ok('Created, {id}') } } },
    '/api/scheduled': {
      get: { summary: 'Scheduled (recurring) items, incl. read-only shared ones',
        responses: { 200: ok('Scheduled items') } },
      post: { summary: 'Create a scheduled item (write scope); due items post immediately',
        responses: { 201: ok('Created, {id}'), 400: err } },
    },
    '/api/scheduled/run': { post: { summary: 'Post anything due now for your account (write scope)',
      responses: { 200: ok('{posted: n}') } } },
    '/api/scheduled/{id}': { delete: { summary: 'Deactivate a scheduled item (creator only)',
      parameters: [idParam('id')], responses: { 200: ok('Deactivated'), 403: err, 404: err } } },
    '/api/export.md': { get: {
      summary: 'Markdown export (Obsidian-friendly, YAML frontmatter, daily tables)',
      parameters: [monthParam,
        { name: 'from', in: 'query', schema: { type: 'string', format: 'date' } },
        { name: 'to', in: 'query', schema: { type: 'string', format: 'date' } },
        { name: 'wallet_id', in: 'query', schema: { type: 'integer' } }],
      responses: { 200: { description: 'Markdown document', content: {
        'text/markdown': { schema: { type: 'string' } } } } } } },
    '/api/import/markdown': { post: {
      summary: 'Import pasted markdown lines/table into a wallet (write scope, deduped)',
      requestBody: { required: true, content: { 'application/json': { schema: {
        type: 'object', required: ['markdown', 'wallet_id'],
        properties: { markdown: { type: 'string',
            example: '- 2026-12-18 Food & Drink 12.30 lunch' },
          wallet_id: { type: 'integer' }, currency: { type: 'string', default: 'SGD' } },
      } } } },
      responses: { 200: ok('{inserted, duplicates, skipped[]}'), 403: err, 404: err } } },
    '/api/tokens': {
      get: { summary: 'List your API tokens (metadata only; session auth only)',
        responses: { 200: ok('Tokens') } },
      post: { summary: 'Create an API token; plaintext shown once (session auth only)',
        requestBody: { required: true, content: { 'application/json': { schema: {
          type: 'object', properties: {
            name: { type: 'string' },
            scope: { type: 'string', enum: ['read', 'write'], default: 'read' } } } } } },
        responses: { 201: ok('{id, name, scope, token}') } },
    },
    '/api/tokens/{id}': { delete: { summary: 'Revoke an API token (session auth only)',
      parameters: [idParam('id')], responses: { 200: ok('Revoked'), 404: err } } },
    '/api/invites': {
      get: { summary: 'Pending invite codes (admin, session auth only)',
        responses: { 200: ok('Invites'), 403: err } },
      post: { summary: 'Create an invite code, shown once (admin, session auth only)',
        responses: { 201: ok('{id, code, expires_at}'), 403: err } },
    },
    '/mcp': { post: { summary: 'MCP endpoint (JSON-RPC: initialize, tools/list, tools/call). ' +
        'Tools: add_expense, list_transactions, monthly_summary, list_scheduled, list_wallets.',
      responses: { 200: ok('JSON-RPC response'), 401: err } } },
    '/api/openapi.json': { get: { summary: 'This document', security: [],
      responses: { 200: ok('OpenAPI') } } },
  },
};
