// Minimal MCP (Model Context Protocol) server over HTTP POST /mcp.
// Dependency-free JSON-RPC 2.0: initialize, ping, tools/list,
// tools/call. Auth is resolved by src/lib/api.js (Bearer API token or
// session cookie) and passed in as `auth` = { id, email, scope };
// every tool runs with that user's isolation + shared-wallet roles,
// exactly like the web UI. Write tools require scope 'write'
// (browser sessions count as write).
//
// `helpers` are the data functions from src/lib/api.js, injected to
// avoid a circular import.
import { canonicalCategoryName } from './categories.js';

export const MCP_TOOLS = [
  {
    name: 'add_expense',
    description: 'Add an expense (or income) transaction. Amount is in dollars ' +
      '(e.g. 12.30) unless amount_cents is given. Category and wallet may be ' +
      'names or ids; a missing category is created. Defaults: today ' +
      '(Asia/Singapore), your first writable wallet, SGD.',
    inputSchema: {
      type: 'object',
      properties: {
        amount: { type: 'number', description: 'Amount in dollars, e.g. 12.30' },
        amount_cents: { type: 'integer', description: 'Amount in cents (alternative to amount)' },
        category: { type: 'string', description: 'Category name, e.g. "Food & Drink"' },
        category_id: { type: 'integer' },
        wallet: { type: 'string', description: 'Wallet name (must be writable by you)' },
        wallet_id: { type: 'integer' },
        date: { type: 'string', description: 'YYYY-MM-DD, default today (Asia/Singapore)' },
        type: { type: 'string', enum: ['expense', 'income'], default: 'expense' },
        note: { type: 'string' },
        payee: { type: 'string' },
        currency: { type: 'string', default: 'SGD' },
        client_request_id: { type: 'string',
          description: 'Optional idempotency key: reuse the same id on a retry and the original transaction is returned instead of a duplicate.' },
      },
    },
  },
  {
    name: 'list_transactions',
    description: 'List transactions visible to you (own + shared wallets), newest first.',
    inputSchema: {
      type: 'object',
      properties: {
        month: { type: 'string', description: 'YYYY-MM filter' },
        limit: { type: 'integer', default: 100, maximum: 1000 },
      },
    },
  },
  {
    name: 'monthly_summary',
    description: 'Income, expenses and spending by category for one month.',
    inputSchema: {
      type: 'object',
      properties: { month: { type: 'string', description: 'YYYY-MM, default current month' } },
    },
  },
  {
    name: 'list_scheduled',
    description: 'Scheduled (recurring) income/expenses and their next due dates.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'list_wallets',
    description: 'Wallets you own or share, with balances and your role on each.',
    inputSchema: { type: 'object', properties: {} },
  },
];

const rpcResult = (id, result) => ({ jsonrpc: '2.0', id, result });
const rpcError = (id, code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });
const toolText = (data) => ({
  content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
  structuredContent: data,
});
const toolError = (message) => ({
  content: [{ type: 'text', text: message }], isError: true,
});

async function callTool(name, args, db, auth, helpers) {
  const userId = auth.id;
  switch (name) {
    case 'list_wallets':
      return toolText({ wallets: await helpers.listWallets(db, userId) });
    case 'list_scheduled':
      return toolText({ scheduled: await helpers.listScheduled(db, userId) });
    case 'monthly_summary': {
      const month = args.month || helpers.todayInSingapore().slice(0, 7);
      if (!/^\d{4}-\d{2}$/.test(month)) return toolError('month must be YYYY-MM');
      return toolText(await helpers.monthlyOverview(db, userId, month));
    }
    case 'list_transactions': {
      const { transactions, summary } = await helpers.listTransactions(db, userId, {
        month: args.month || null,
        limit: Math.min(1000, Math.max(1, Math.floor(args.limit) || 100)),
      });
      return toolText({ transactions, summary });
    }
    case 'add_expense': {
      if (auth.scope !== 'write') {
        return toolError('This API token is read-only. Create a write-scope token to add expenses.');
      }
      const amountCents = Number.isInteger(args.amount_cents)
        ? args.amount_cents
        : (typeof args.amount === 'number' ? Math.round(args.amount * 100) : NaN);
      if (!Number.isInteger(amountCents) || amountCents <= 0) {
        return toolError('Provide a positive amount (dollars) or amount_cents.');
      }
      const wallets = await helpers.listWallets(db, userId);
      const writable = wallets.filter((w) => w.my_role === 'owner' || w.my_role === 'editor');
      let wallet = null;
      if (args.wallet_id) wallet = writable.find((w) => w.id === args.wallet_id);
      else if (args.wallet) {
        wallet = writable.find((w) => w.name.toLowerCase() === String(args.wallet).toLowerCase());
      } else wallet = writable[0];
      if (!wallet) return toolError('Wallet not found or not writable by you. Use list_wallets.');

      let categoryId = args.category_id || null;
      if (!categoryId && args.category) {
        const type = args.type === 'income' ? 'income' : 'expense';
        // Alias names (Food, Health, Housing, ...) resolve to the
        // canonical category instead of recreating a duplicate.
        const categoryName = canonicalCategoryName(args.category);
        const existing = await db.prepare(
          'SELECT id FROM categories WHERE user_id = ? AND lower(name) = lower(?)',
        ).bind(userId, categoryName).first();
        if (existing) categoryId = existing.id;
        else {
          const inserted = await db.prepare(
            'INSERT INTO categories (user_id, name, kind) VALUES (?, ?, ?)',
          ).bind(userId, categoryName, type).run();
          categoryId = inserted.meta.last_row_id;
        }
      }
      const result = await helpers.createTransaction(db, userId, {
        type: args.type === 'income' ? 'income' : 'expense',
        amount_cents: amountCents,
        wallet_id: wallet.id,
        category_id: categoryId,
        date: args.date || helpers.todayInSingapore(),
        currency: args.currency || wallet.currency || 'SGD',
        note: args.note || '',
        payee: args.payee || '',
        client_request_id: args.client_request_id || null,
      });
      if (result.error) return toolError(result.error);
      return toolText({ ok: true, id: result.id, ...(result.duplicate ? { duplicate: true } : {}), wallet: wallet.name,
        amount_cents: amountCents, date: args.date || helpers.todayInSingapore() });
    }
    default:
      return null; // unknown tool
  }
}

/**
 * Handle one JSON-RPC message. Returns { status, body } where body is
 * a JSON-RPC response object, or null for notifications (HTTP 202).
 */
export async function handleMcp(db, auth, payload, helpers) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { status: 400, body: rpcError(null, -32600, 'Invalid Request: expected one JSON-RPC object') };
  }
  const { id, method, params } = payload;
  const isNotification = id === undefined || id === null;
  switch (method) {
    case 'initialize':
      return { status: 200, body: rpcResult(id, {
        protocolVersion: params?.protocolVersion || '2025-03-26',
        capabilities: { tools: {} },
        serverInfo: { name: 'expense-fx-tracker', version: '1.0.0' },
        instructions: 'Personal expense tracker. Use add_expense to log spending, ' +
          'monthly_summary / list_transactions to read. Data is scoped to the token owner.',
      }) };
    case 'notifications/initialized':
    case 'notifications/cancelled':
      return { status: 202, body: null };
    case 'ping':
      return { status: 200, body: rpcResult(id, {}) };
    case 'tools/list':
      return { status: 200, body: rpcResult(id, { tools: MCP_TOOLS }) };
    case 'tools/call': {
      const name = params?.name;
      if (!MCP_TOOLS.some((t) => t.name === name)) {
        return { status: 200, body: rpcError(id, -32602, `Unknown tool: ${name}`) };
      }
      try {
        const result = await callTool(name, params?.arguments || {}, db, auth, helpers);
        return { status: 200, body: rpcResult(id, result) };
      } catch (e) {
        return { status: 200, body: rpcResult(id, toolError(`Tool failed: ${e.message}`)) };
      }
    }
    default:
      if (isNotification) return { status: 202, body: null };
      return { status: 200, body: rpcError(id, -32601, `Method not found: ${method}`) };
  }
}
