// Expense FX Tracker: framework-agnostic API core (multi-user).
// Astro pages/endpoints are thin wrappers around handleApiRequest();
// the daily Cron Trigger calls scheduledHandler() via the custom
// worker entry (src/worker-entry.js). Backed by D1 (binding DB).
//
// No Cloudflare secret variables: passwords, session tokens, invite
// codes and API tokens are all stored hashed in D1 (see src/lib/auth.js).
//
// Auth: session cookie (browser, full write) OR per-user API token
// (Authorization: Bearer st_..., scope read|write) for agents/scripts.
// Either way the same isolation + shared-wallet rules apply.
//
// Data isolation: personal rows are scoped to the session user. Shared
// household wallets are the one deliberate exception: a wallet is
// visible to its owner (wallets.user_id) plus wallet_members (editor =
// read/write, viewer = read-only). Everyone else gets 404 / empty, as
// if the wallet did not exist.

import {
  validateSignupInput, normaliseEmail, hashPassword, verifyPassword,
  createSession, getSessionUser, deleteSession,
  createInvite, listPendingInvites, revokeInvite,
  claimInvite, markInviteUsedBy, releaseInviteClaim,
  createApiToken, listApiTokens, revokeApiToken, getApiTokenUser,
  readBearerToken, sha256Hex, createRecoveryCode, resetPasswordWithRecovery,
  sessionCookieHeader, clearCookieHeader, readCookie, SESSION_COOKIE,
} from './auth.js';
import { collectDueOccurrences, isValidFrequency, parseDate, todayInSingapore } from './recurrence.js';
import { renderMarkdownExport, parseMarkdownTransactions } from './markdown.js';
import { OPENAPI } from './openapi.js';
import { handleMcp } from './mcp.js';
import { runBackup, dumpDatabase, backupStatus } from './backup.js';
import { canonicalCategoryName } from './categories.js';
import {
  DEMO_USER, DEMO_CATEGORIES, DEMO_WALLETS, DEMO_SCHEDULED,
  demoTransactionsInRange, demoMonthlyOverview,
} from './demo-data.js';

export { todayInSingapore };

// Every API/MCP response is private finance data (or auth): never
// cached by shared caches, never indexed. Public pages are static
// Astro output with their own cache headers (public/_headers).
export const PRIVATE_HEADERS = {
  'Cache-Control': 'private, no-store',
  'X-Robots-Tag': 'noindex, nofollow',
};
const json = (data, status = 200, extraHeaders = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', ...PRIVATE_HEADERS, ...extraHeaders },
  });
const bad = (msg, status = 400) => json({ error: msg }, status);

// One canonical set (migration 0005 dedupes imported variants):
// no near-duplicates (Food/Food & Drink,
// Grocery/Groceries, Healthcare/Health, Home/Housing,
// Family & Personal/Family). Aliases in categories.js map the
// merged-away names back here.
const DEFAULT_CATEGORIES = [
  ['Food & Drink', 'expense', '#ff7a59', 'food', 10],
  ['Groceries', 'expense', '#2fbf71', 'cart', 20],
  ['Transport', 'expense', '#4da3ff', 'bus', 30],
  ['Shopping', 'expense', '#b07dff', 'bag', 40],
  ['Bills & Fees', 'expense', '#2f9e8f', 'receipt', 50],
  ['Home', 'expense', '#8a6fd6', 'home', 60],
  ['Utilities', 'expense', '#ffd24d', 'bolt', 70],
  ['Healthcare', 'expense', '#e85d75', 'pill', 80],
  ['Car', 'expense', '#4da3ff', 'car', 90],
  ['Education', 'expense', '#3a6fd8', 'cap', 100],
  ['Entertainment', 'expense', '#5dd0ff', 'ticket', 110],
  ['Sport & Hobbies', 'expense', '#2fb457', 'ball', 120],
  ['Beauty', 'expense', '#c86dd7', 'lipstick', 130],
  ['Gifts', 'expense', '#e86a92', 'gift', 140],
  ['Family & Personal', 'expense', '#5b8def', 'person', 150],
  ['Work', 'expense', '#6b7c93', 'briefcase', 160],
  ['Subscriptions', 'expense', '#8a94a6', 'repeat', 170],
  ['Travel', 'expense', '#4dd0c4', 'plane', 180],
  ['Other', 'both', '#9aa5b1', 'dots', 190],
  ['Salary', 'income', '#2fbf71', 'briefcase', 210],
  ['Interest', 'income', '#4da3ff', 'percent', 220],
  ['Other Income', 'income', '#9aa5b1', 'plus', 230],
  ['Uncategorised', 'both', '#c0c7d1', 'tag', 999],
];

/** Give a brand-new user a Cash wallet + the default category set. */
export async function seedDefaults(db, userId) {
  await db.prepare(
    "INSERT OR IGNORE INTO wallets (user_id, name, currency, color, icon) VALUES (?, 'Cash', 'SGD', '#2fbf71', 'cash')",
  ).bind(userId).run();
  await db.prepare(`
    INSERT OR IGNORE INTO wallet_members (wallet_id, user_id, role)
    SELECT id, user_id, 'owner' FROM wallets WHERE user_id = ? AND name = 'Cash'`,
  ).bind(userId).run();
  for (const [name, kind, color, icon, sort] of DEFAULT_CATEGORIES) {
    await db.prepare(
      'INSERT OR IGNORE INTO categories (user_id, name, kind, color, icon, sort_order) VALUES (?, ?, ?, ?, ?, ?)',
    ).bind(userId, name, kind, color, icon, sort).run();
  }
}

function validTxInput(b) {
  if (!['expense', 'income', 'transfer'].includes(b.type)) return 'type must be expense, income or transfer';
  if (!Number.isInteger(b.amount_cents) || b.amount_cents <= 0) return 'amount_cents must be a positive integer';
  if (!b.wallet_id) return 'wallet_id is required';
  if (b.type === 'transfer' && !b.transfer_wallet_id) return 'transfer_wallet_id is required for transfers';
  if (b.type === 'transfer' && b.transfer_wallet_id === b.wallet_id) return 'transfer wallets must differ';
  if (b.currency && !/^[A-Za-z]{3}$/.test(b.currency)) return 'currency must be a 3-letter code';
  try { parseDate(b.date); } catch { return 'date must be YYYY-MM-DD'; }
  return null;
}

/** True only if row `id` in `table` belongs to this user. */
async function ownsRow(db, table, id, userId) {
  if (!id) return false;
  const row = await db.prepare(`SELECT id FROM ${table} WHERE id = ? AND user_id = ?`)
    .bind(id, userId).first();
  return !!row;
}

/**
 * The user's access to a wallet: { id, owner_id, role } where role is
 * 'owner' | 'editor' | 'viewer', or null for non-members. Owner counts
 * even without a wallet_members row (import-script wallets).
 */
async function walletAccess(db, walletId, userId) {
  if (!walletId) return null;
  const row = await db.prepare(`
    SELECT w.id, w.user_id AS owner_id,
           CASE WHEN w.user_id = ? THEN 'owner' ELSE m.role END AS role
    FROM wallets w
    LEFT JOIN wallet_members m ON m.wallet_id = w.id AND m.user_id = ?
    WHERE w.id = ? AND (w.user_id = ? OR m.user_id IS NOT NULL)`,
  ).bind(userId, userId, walletId, userId).first();
  return row || null;
}

const canWriteWallet = (access) => access && (access.role === 'owner' || access.role === 'editor');

/** SQL fragment + binds are awkward to share; this subquery lists wallet ids the user can see. */
const ACCESSIBLE_WALLETS_SQL = `(
  SELECT id FROM wallets WHERE user_id = ?
  UNION SELECT wallet_id FROM wallet_members WHERE user_id = ?
)`;

/**
 * Wallet references must be wallets the user can WRITE (owner/editor);
 * the category must be the user's own (categories stay per-user — other
 * members still see its name via the join when listing transactions).
 * Returns { error } or { wallet, transferWallet } access objects.
 */
async function checkReferences(db, b, userId) {
  const wallet = await walletAccess(db, b.wallet_id, userId);
  if (!wallet) return { error: 'wallet not found' };
  if (!canWriteWallet(wallet)) return { error: 'You have view-only access to this wallet', status: 403 };
  let transferWallet = null;
  if (b.transfer_wallet_id) {
    transferWallet = await walletAccess(db, b.transfer_wallet_id, userId);
    if (!transferWallet) return { error: 'transfer wallet not found' };
    if (!canWriteWallet(transferWallet)) return { error: 'You have view-only access to the transfer wallet', status: 403 };
  }
  if (b.category_id && !(await ownsRow(db, 'categories', b.category_id, userId))) {
    return { error: 'category not found' };
  }
  return { wallet, transferWallet };
}

export async function listWallets(db, userId) {
  const { results } = await db.prepare(`
    SELECT w.*,
      CASE WHEN w.user_id = ? THEN 'owner' ELSE m.role END AS my_role,
      w.initial_balance_cents
      + COALESCE((SELECT SUM(amount_cents) FROM transactions t WHERE t.wallet_id = w.id AND t.type = 'income' AND t.currency = w.currency), 0)
      - COALESCE((SELECT SUM(amount_cents) FROM transactions t WHERE t.wallet_id = w.id AND t.type = 'expense' AND t.currency = w.currency), 0)
      - COALESCE((SELECT SUM(amount_cents) FROM transactions t WHERE t.wallet_id = w.id AND t.type = 'transfer' AND t.currency = w.currency), 0)
      + COALESCE((SELECT SUM(amount_cents) FROM transactions t WHERE t.transfer_wallet_id = w.id AND t.type = 'transfer' AND t.currency = w.currency), 0)
      AS balance_cents
    FROM wallets w
    LEFT JOIN wallet_members m ON m.wallet_id = w.id AND m.user_id = ?
    WHERE (w.user_id = ? OR m.user_id IS NOT NULL) AND w.archived = 0 ORDER BY w.id`,
  ).bind(userId, userId, userId).all();
  if (results.length) {
    const ids = results.map((w) => w.id);
    const { results: members } = await db.prepare(`
      SELECT wm.wallet_id, wm.user_id, wm.role, u.email
      FROM wallet_members wm JOIN users u ON u.id = wm.user_id
      WHERE wm.wallet_id IN (${ids.map(() => '?').join(',')})
      ORDER BY CASE wm.role WHEN 'owner' THEN 0 WHEN 'editor' THEN 1 ELSE 2 END, u.email`,
    ).bind(...ids).all();
    for (const w of results) {
      w.members = members.filter((m) => m.wallet_id === w.id)
        .map(({ user_id, role, email }) => ({ user_id, role, email }));
      // Shared = someone besides the owner can see it (or it isn't mine).
      w.is_shared = w.user_id !== userId || w.members.some((m) => m.user_id !== w.user_id);
    }
  }
  return results;
}

/**
 * Post every scheduled occurrence due on or before today (Singapore).
 * userId = null (cron) posts for all users; a userId scopes it to that
 * user (manual "post now", and after creating an item).
 * Idempotent: scheduled_posting_log has UNIQUE(scheduled_id, due_date)
 * and transactions has a matching unique index, so running this twice —
 * cron retry, manual run, overlapping runs — never double-posts.
 * Returns the number of transactions actually created.
 */
export async function postDueScheduled(env, today = todayInSingapore(), userId = null) {
  const db = env.DB;
  const scope = userId ? 'AND s.user_id = ?' : '';
  const binds = userId ? [today, userId] : [today];
  // The schedule's creator must still be able to WRITE its wallet(s):
  // owner or editor member. If they were removed from a shared wallet,
  // posting pauses (next_due stays) until access is restored.
  const { results: due } = await db.prepare(
    `SELECT s.*, w.user_id AS wallet_owner_id FROM scheduled_transactions s
     JOIN wallets w ON w.id = s.wallet_id
     WHERE s.active = 1 AND s.next_due IS NOT NULL AND s.next_due <= ? ${scope}
       AND (w.user_id = s.user_id OR EXISTS (
         SELECT 1 FROM wallet_members m
         WHERE m.wallet_id = s.wallet_id AND m.user_id = s.user_id AND m.role IN ('owner','editor')))
       AND (s.transfer_wallet_id IS NULL OR EXISTS (
         SELECT 1 FROM wallets tw WHERE tw.id = s.transfer_wallet_id AND (
           tw.user_id = s.user_id OR EXISTS (
             SELECT 1 FROM wallet_members m2
             WHERE m2.wallet_id = tw.id AND m2.user_id = s.user_id AND m2.role IN ('owner','editor')))))
     ORDER BY s.next_due`,
  ).bind(...binds).all();

  let posted = 0;
  for (const s of due) {
    const { due: occurrences, nextDue } = collectDueOccurrences(
      s.next_due, s.frequency, s.interval_count, s.anchor_day, s.end_date, today,
    );
    for (const dueDate of occurrences) {
      // Claim this occurrence first; if another run already claimed it,
      // changes = 0 and we skip creating the transaction.
      const claim = await db.prepare(
        'INSERT OR IGNORE INTO scheduled_posting_log (scheduled_id, due_date) VALUES (?, ?)',
      ).bind(s.id, dueDate).run();
      if (!claim.meta.changes) continue;
      const inserted = await db.prepare(`
        INSERT OR IGNORE INTO transactions
          (user_id, date, amount_cents, currency, type, category_id, wallet_id, transfer_wallet_id,
           note, payee, created_by_user_id, scheduled_id, scheduled_due_date)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(s.wallet_owner_id, dueDate, s.amount_cents, s.currency, s.type, s.category_id, s.wallet_id,
        s.transfer_wallet_id, s.note || s.name, s.payee || '', s.user_id, s.id, dueDate).run();
      if (inserted.meta.changes) {
        posted++;
        await db.prepare(
          'UPDATE scheduled_posting_log SET transaction_id = ? WHERE scheduled_id = ? AND due_date = ?',
        ).bind(inserted.meta.last_row_id, s.id, dueDate).run();
      }
    }
    await db.prepare(
      `UPDATE scheduled_transactions
       SET next_due = ?, active = CASE WHEN ? IS NULL THEN 0 ELSE active END,
           updated_at = datetime('now')
       WHERE id = ?`,
    ).bind(nextDue, nextDue, s.id).run();
  }
  return posted;
}


/**
 * Transactions visible to the user (own + shared wallets), newest
 * first unless order='asc'. Filters: month (YYYY-MM), from/to dates,
 * walletId. Category join is deliberately NOT user-scoped: categories
 * stay per-user, but household members must see the category
 * name/colour on shared-wallet rows (that is all this exposes).
 */
export async function listTransactions(db, userId, opts = {}) {
  const clauses = [];
  const clauseBinds = [];
  if (opts.month && /^\d{4}-\d{2}$/.test(opts.month)) {
    clauses.push('AND substr(t.date, 1, 7) = ?'); clauseBinds.push(opts.month);
  }
  if (opts.from) { clauses.push('AND t.date >= ?'); clauseBinds.push(opts.from); }
  if (opts.to) { clauses.push('AND t.date <= ?'); clauseBinds.push(opts.to); }
  if (opts.walletId) {
    clauses.push('AND (t.wallet_id = ? OR t.transfer_wallet_id = ?)');
    clauseBinds.push(opts.walletId, opts.walletId);
  }
  const limit = Math.min(10000, Math.max(1, Math.floor(opts.limit) || 1000));
  const direction = opts.order === 'asc' ? 'ASC' : 'DESC';
  // 3 binds in SELECT (role/shared/member join) + 2 per accessible-wallets subquery.
  const binds = [...Array(7).fill(userId), ...clauseBinds];
  const { results } = await db.prepare(`
    SELECT t.*, c.name AS category_name, c.color AS category_color,
           w.name AS wallet_name, tw.name AS transfer_wallet_name,
           creator.email AS creator_email,
           CASE WHEN w.user_id = ? THEN 'owner' ELSE m.role END AS my_role,
           (w.user_id != ? OR EXISTS (
             SELECT 1 FROM wallet_members sm
             WHERE sm.wallet_id = w.id AND sm.user_id != w.user_id)) AS is_shared
    FROM transactions t
    LEFT JOIN categories c ON c.id = t.category_id
    LEFT JOIN wallets w ON w.id = t.wallet_id
    LEFT JOIN wallets tw ON tw.id = t.transfer_wallet_id
    LEFT JOIN users creator ON creator.id = COALESCE(t.created_by_user_id, t.user_id)
    LEFT JOIN wallet_members m ON m.wallet_id = t.wallet_id AND m.user_id = ?
    WHERE (t.wallet_id IN ${ACCESSIBLE_WALLETS_SQL}
           OR t.transfer_wallet_id IN ${ACCESSIBLE_WALLETS_SQL}) ${clauses.join(' ')}
    ORDER BY t.date ${direction}, t.id ${direction} LIMIT ${limit}`).bind(...binds).all();
  // Summary totals are SGD only; other currencies separate in by_currency.
  const summary = { currency: 'SGD', income_cents: 0, expense_cents: 0, by_currency: [] };
  const byCur = {};
  for (const t of results) {
    const cur = t.currency || 'SGD';
    byCur[cur] = byCur[cur] || { currency: cur, income_cents: 0, expense_cents: 0 };
    if (t.type === 'income') byCur[cur].income_cents += t.amount_cents;
    if (t.type === 'expense') byCur[cur].expense_cents += t.amount_cents;
    if (cur !== 'SGD') continue;
    if (t.type === 'income') summary.income_cents += t.amount_cents;
    if (t.type === 'expense') summary.expense_cents += t.amount_cents;
  }
  summary.by_currency = Object.values(byCur).sort((a,b)=>a.currency.localeCompare(b.currency));
  return { transactions: results, summary };
}

export async function monthlyOverview(db, userId, month) {
  const visible = `(wallet_id IN ${ACCESSIBLE_WALLETS_SQL} OR transfer_wallet_id IN ${ACCESSIBLE_WALLETS_SQL})`;
  const totals = await db.prepare(`
    SELECT
      COALESCE(SUM(CASE WHEN type='income' THEN amount_cents END),0) AS income_cents,
      COALESCE(SUM(CASE WHEN type='expense' THEN amount_cents END),0) AS expense_cents
    FROM transactions WHERE ${visible} AND substr(date,1,7)=? AND currency='SGD'`)
    .bind(userId, userId, userId, userId, month).first();
  const { results: byCategory } = await db.prepare(`
    SELECT COALESCE(c.name,'Uncategorised') AS name, c.color,
           SUM(t.amount_cents) AS expense_cents, COUNT(*) AS count
    FROM transactions t
    LEFT JOIN categories c ON c.id = t.category_id
    WHERE (t.wallet_id IN ${ACCESSIBLE_WALLETS_SQL}
           OR t.transfer_wallet_id IN ${ACCESSIBLE_WALLETS_SQL})
      AND substr(t.date,1,7)=? AND t.type='expense' AND t.currency='SGD'
    GROUP BY COALESCE(c.name,'Uncategorised'), c.color ORDER BY expense_cents DESC`)
    .bind(userId, userId, userId, userId, month).all();
  const { results: byCurrency } = await db.prepare(`
    SELECT currency,
      COALESCE(SUM(CASE WHEN type='income' THEN amount_cents END),0) AS income_cents,
      COALESCE(SUM(CASE WHEN type='expense' THEN amount_cents END),0) AS expense_cents
    FROM transactions WHERE ${visible} AND substr(date,1,7)=? GROUP BY currency ORDER BY currency`)
    .bind(userId, userId, userId, userId, month).all();
  // Main totals are SGD only; other currencies are reported separately, never converted or mixed in.
  return { month, currency: 'SGD', ...totals, by_category: byCategory, by_currency: byCurrency };
}

export async function listScheduled(db, userId) {
  // Own schedules, plus (read-only) schedules targeting a wallet
  // shared with me, so household members can see what will post.
  const { results } = await db.prepare(`
    SELECT s.*, c.name AS category_name, w.name AS wallet_name,
           creator.email AS creator_email,
           (s.user_id = ?) AS can_edit
    FROM scheduled_transactions s
    LEFT JOIN categories c ON c.id = s.category_id
    LEFT JOIN wallets w ON w.id = s.wallet_id
    LEFT JOIN users creator ON creator.id = s.user_id
    WHERE s.user_id = ? OR s.wallet_id IN ${ACCESSIBLE_WALLETS_SQL}
    ORDER BY s.active DESC, s.next_due`).bind(userId, userId, userId, userId).all();
  return results;
}

// Idempotency for transaction creation (phone UX: the phone
// form kept posting duplicates). The web form sends one
// client_request_id per add-transaction form; a double-tap on Save, a
// browser retry, or a resend after a lost response reuses the same id
// and gets the original row back instead of a second copy. The unique
// index is the real guard; the column is created lazily (like
// recovery_codes) so this works even before migration 0004 is
// applied remotely, and creates without an id never touch it.
let clientRequestColumnReady = null;
async function ensureClientRequestColumn(db) {
  if (!clientRequestColumnReady) {
    clientRequestColumnReady = (async () => {
      const hasColumn = async () => {
        const { results } = await db.prepare('PRAGMA table_info(transactions)').all();
        return results.some((c) => c.name === 'client_request_id');
      };
      if (!(await hasColumn())) {
        try {
          await db.prepare('ALTER TABLE transactions ADD COLUMN client_request_id TEXT').run();
        } catch (e) {
          // Another isolate may have added it first; only fail if it
          // is still missing.
          if (!(await hasColumn())) throw e;
        }
      }
      await db.prepare(
        `CREATE UNIQUE INDEX IF NOT EXISTS idx_tx_client_request
         ON transactions(created_by_user_id, client_request_id)
         WHERE client_request_id IS NOT NULL`,
      ).run();
    })().catch((e) => { clientRequestColumnReady = null; throw e; });
  }
  return clientRequestColumnReady;
}

/**
 * Create a transaction as this user. Returns { id } (plus
 * duplicate:true when client_request_id already created it) or
 * { error, status }. Shared by the REST route, markdown import
 * (via its own deduped insert) and the MCP add_expense tool.
 * user_id = wallet owner (row survives member removal);
 * created_by_user_id = who actually added it.
 */
export async function createTransaction(db, userId, b) {
  const invalid = validTxInput(b);
  if (invalid) return { error: invalid, status: 400 };
  const clientRequestId = typeof b.client_request_id === 'string' && b.client_request_id
    ? b.client_request_id : null;
  if (clientRequestId && !/^[A-Za-z0-9_-]{8,128}$/.test(clientRequestId)) {
    return { error: 'client_request_id must be 8-128 letters, digits, - or _', status: 400 };
  }
  const refs = await checkReferences(db, b, userId);
  if (refs.error) return { error: refs.error, status: refs.status || 400 };
  const values = [
    refs.wallet.owner_id, b.date, b.amount_cents, (b.currency || 'SGD').toUpperCase(), b.type,
    b.category_id || null, b.wallet_id, b.transfer_wallet_id || null, b.note || '', b.payee || '', userId,
  ];
  if (!clientRequestId) {
    const r = await db.prepare(`
      INSERT INTO transactions (user_id, date, amount_cents, currency, type, category_id, wallet_id, transfer_wallet_id, note, payee, created_by_user_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).bind(...values).run();
    return { id: r.meta.last_row_id };
  }
  await ensureClientRequestColumn(db);
  const findExisting = () => db.prepare(
    'SELECT id FROM transactions WHERE created_by_user_id = ? AND client_request_id = ?',
  ).bind(userId, clientRequestId).first();
  const existing = await findExisting();
  if (existing) return { id: existing.id, duplicate: true };
  try {
    const r = await db.prepare(`
      INSERT INTO transactions (user_id, date, amount_cents, currency, type, category_id, wallet_id, transfer_wallet_id, note, payee, created_by_user_id, client_request_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).bind(...values, clientRequestId).run();
    return { id: r.meta.last_row_id };
  } catch (e) {
    // Two identical requests raced past the check above; the unique
    // index let one win. Return the winner instead of an error.
    const winner = await findExisting();
    if (winner) return { id: winner.id, duplicate: true };
    throw e;
  }
}


// View-only demo (DEMO_MODE=1): synthetic full-year data generated
// in code, no login, and every mutation is rejected here before it
// can touch a database. Sign-up/login/tokens/imports/backups are
// all closed; MCP read tools answer from the synthetic set and
// add_expense is refused.
async function handleDemo(request, url) {
  const path = url.pathname;
  const method = request.method;
  const readOnly = () => bad('This is a view-only demo with synthetic data. Nothing can be added or changed.', 403);
  if (path === '/api/openapi.json' && method === 'GET') {
    return json(OPENAPI, 200, { 'Cache-Control': 'public, max-age=3600' });
  }
  if (path === '/mcp') {
    if (method !== 'POST') return bad('MCP endpoint: POST JSON-RPC here.', 405);
    const payload = await request.json().catch(() => null);
    const rpc = (result) => json({ jsonrpc: '2.0', id: payload?.id ?? null, result });
    if (!payload || payload.jsonrpc !== '2.0') {
      return json({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } }, 400);
    }
    if (payload.method === 'initialize') {
      return rpc({ protocolVersion: '2024-11-05', capabilities: { tools: {} },
        serverInfo: { name: 'expense-fx-tracker-demo', version: '1.0.0' } });
    }
    if (payload.method === 'ping') return rpc({});
    if (payload.method === 'tools/list') {
      return rpc({ tools: [
        { name: 'list_transactions', description: 'List synthetic demo transactions (view-only).', inputSchema: { type: 'object', properties: { month: { type: 'string' }, limit: { type: 'integer' } } } },
        { name: 'monthly_summary', description: 'Synthetic demo monthly summary (view-only).', inputSchema: { type: 'object', properties: { month: { type: 'string' } } } },
        { name: 'list_scheduled', description: 'Synthetic demo scheduled items (view-only).', inputSchema: { type: 'object', properties: {} } },
        { name: 'list_wallets', description: 'Synthetic demo wallets (view-only).', inputSchema: { type: 'object', properties: {} } },
      ] });
    }
    if (payload.method === 'tools/call') {
      const name = payload.params?.name;
      const args = payload.params?.arguments || {};
      const text = (o) => rpc({ content: [{ type: 'text', text: JSON.stringify(o) }] });
      if (name === 'list_transactions') {
        const month = /^\d{4}-\d{2}$/.test(args.month || '') ? args.month : '2026-12';
        const limit = Math.min(1000, Math.max(1, Number(args.limit) || 100));
        return text({ transactions: demoTransactionsInRange(`${month}-01`, `${month}-31`).slice(0, limit) });
      }
      if (name === 'monthly_summary') {
        const month = /^\d{4}-\d{2}$/.test(args.month || '') ? args.month : '2026-12';
        return text(demoMonthlyOverview(month));
      }
      if (name === 'list_scheduled') return text({ scheduled: DEMO_SCHEDULED });
      if (name === 'list_wallets') return text({ wallets: DEMO_WALLETS });
      // add_expense and anything else: refused, nothing is stored.
      return rpc({ content: [{ type: 'text', text: 'View-only demo: adding or changing data is disabled.' }], isError: true });
    }
    return json({ jsonrpc: '2.0', id: payload.id ?? null,
      error: { code: -32601, message: 'Method not found' } }, 404);
  }
  if (method !== 'GET') return readOnly();
  if (path === '/api/me') return json(DEMO_USER);
  if (path === '/api/bootstrap') return json({ wallets: DEMO_WALLETS, categories: DEMO_CATEGORIES });
  if (path === '/api/transactions') {
    const from = url.searchParams.get('from') || '2000-01-01';
    const to = url.searchParams.get('to') || '2099-12-31';
    if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) return bad('from/to must be YYYY-MM-DD');
    return json({ transactions: demoTransactionsInRange(from, to) });
  }
  if (path === '/api/scheduled') return json({ scheduled: DEMO_SCHEDULED });
  if (path === '/api/overview') {
    const month = url.searchParams.get('month') || '2026-12';
    if (!/^\d{4}-\d{2}$/.test(month)) return bad('month must be YYYY-MM');
    return json(demoMonthlyOverview(month));
  }
  if (path === '/api/export.md') {
    const month = url.searchParams.get('month') || '2026-12';
    if (!/^\d{4}-\d{2}$/.test(month)) return bad('month must be YYYY-MM');
    const txs = demoTransactionsInRange(`${month}-01`, `${month}-31`)
      .slice().sort((a, b) => a.date.localeCompare(b.date));
    const md = renderMarkdownExport({ title: 'Expense FX Tracker demo (synthetic data)',
      period: month, from: `${month}-01`, to: `${month}-31`, transactions: txs });
    return new Response(md, { headers: { 'Content-Type': 'text/markdown; charset=utf-8',
      'Content-Disposition': `attachment; filename="expense-fx-tracker-demo-${month}.md"`,
      ...PRIVATE_HEADERS } });
  }
  if (path === '/api/tokens') return json({ tokens: [] });
  if (path === '/api/recovery-code') return json({ has_code: false, created_at: null });
  if (path === '/api/backup/status') return json({ configured: false, demo: true });
  return bad('Not found', 404);
}

async function handleApi(request, env, url) {
  if (env.DEMO_MODE === '1') return handleDemo(request, url);
  const db = env.DB;
  const path = url.pathname;
  const method = request.method;

  // --- public: OpenAPI doc (no user data), sign-up, login ---
  if (path === '/api/openapi.json' && method === 'GET') {
    return json(OPENAPI, 200, { 'Cache-Control': 'public, max-age=3600' });
  }
  // NOTE: no built-in rate limiting on either. Defences: invite-only
  // sign-up after the first account, long passwords, and optionally
  // Cloudflare Access / a WAF rate-limit rule (README "Security").
  if (path === '/api/signup' && method === 'POST') {
    const b = await request.json().catch(() => ({}));
    const invalid = validateSignupInput(b.email, b.password);
    if (invalid) return bad(invalid);
    const email = normaliseEmail(b.email);
    const existing = await db.prepare('SELECT id FROM users WHERE email = ?').bind(email).first();
    if (existing) return bad('An account with this email already exists', 409);
    const { password_hash, salt, iterations } = await hashPassword(b.password);

    // Invite path: atomically claim the code first (single-use even
    // under races), then create the user, then record who used it.
    const inviteId = await claimInvite(db, b.invite_code);
    if (inviteId) {
      let user;
      try {
        const inserted = await db.prepare(
          'INSERT INTO users (email, password_hash, salt, iterations, is_admin) VALUES (?, ?, ?, ?, 0)',
        ).bind(email, password_hash, salt, iterations).run();
        user = { id: inserted.meta.last_row_id, email, is_admin: 0 };
      } catch (e) {
        await releaseInviteClaim(db, inviteId); // don't burn the code
        throw e;
      }
      await markInviteUsedBy(db, inviteId, user.id);
      await seedDefaults(db, user.id);
      const token = await createSession(db, user.id);
      return json({ ok: true, email, is_admin: false }, 201,
        { 'Set-Cookie': sessionCookieHeader(token) });
    }

    // Bootstrap path: only while zero users exist, decided atomically
    // in SQL so two racing first sign-ups can't both slip in. The
    // first account becomes admin — sign up immediately after deploy,
    // before sharing the URL (README).
    const inserted = await db.prepare(`
      INSERT INTO users (email, password_hash, salt, iterations, is_admin)
      SELECT ?, ?, ?, ?, 1 WHERE NOT EXISTS (SELECT 1 FROM users)`,
    ).bind(email, password_hash, salt, iterations).run();
    if (!inserted.meta.changes) {
      return bad('Sign-up is invite-only. Ask the admin for an invite code.', 403);
    }
    const user = { id: inserted.meta.last_row_id, email, is_admin: 1 };
    await seedDefaults(db, user.id);
    const token = await createSession(db, user.id);
    return json({ ok: true, email, is_admin: true }, 201,
      { 'Set-Cookie': sessionCookieHeader(token) });
  }

  if (path === '/api/login' && method === 'POST') {
    const b = await request.json().catch(() => ({}));
    const user = await db.prepare('SELECT * FROM users WHERE email = ?')
      .bind(normaliseEmail(b.email)).first();
    // Verify against a dummy hash when the email is unknown, so timing
    // doesn't reveal which emails are registered.
    const ok = user
      ? await verifyPassword(b.password || '', user.salt, user.password_hash, user.iterations)
      : await verifyPassword(b.password || '', 'AAAAAAAAAAAAAAAAAAAAAA==',
          'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=', 100000);
    if (!user || !ok) return bad('Wrong email or password', 401);
    const token = await createSession(db, user.id);
    return json({ ok: true, email: user.email, is_admin: !!user.is_admin }, 200,
      { 'Set-Cookie': sessionCookieHeader(token) });
  }

  if (path === '/api/reset-password' && method === 'POST') {
    const b = await request.json().catch(() => ({}));
    const r = await resetPasswordWithRecovery(db, b.email, b.code, b.password);
    if (r.error) return bad(r.error, 401);
    return json({ ok: true });
  }
  // --- everything below requires auth: session cookie OR API token ---
  const cookieToken = readCookie(request, SESSION_COOKIE);
  const bearer = readBearerToken(request);
  const sessionUser = bearer ? null : await getSessionUser(db, cookieToken);
  const tokenUser = bearer ? await getApiTokenUser(db, bearer) : null;
  const authUser = sessionUser || tokenUser;
  if (!authUser) return bad(bearer ? 'Invalid or revoked API token' : 'Not signed in', 401);
  const userId = authUser.id;
  const isAdmin = !!authUser.is_admin;
  const viaToken = !!tokenUser;
  const scope = viaToken ? tokenUser.scope : 'write'; // sessions are full write
  // Read-scope tokens: GET/HEAD only, except MCP (read tools checked
  // per-tool in src/lib/mcp.js so one endpoint can serve both scopes).
  if (viaToken && scope !== 'write' && !['GET', 'HEAD'].includes(method) && path !== '/mcp') {
    return bad('This API token is read-only. Create a write-scope token for changes.', 403);
  }
  // Token + invite management require a browser session, so a leaked
  // token cannot mint tokens/invites or revoke the owner's access.
  const sessionOnly = () => (viaToken
    ? bad('This action requires signing in in the browser, not an API token.', 403) : null);

  if (path === '/api/logout' && method === 'POST') {
    const denied = sessionOnly(); if (denied) return denied;
    await deleteSession(db, cookieToken); // real revocation
    return json({ ok: true }, 200, { 'Set-Cookie': clearCookieHeader() });
  }
  if (path === '/api/me' && method === 'GET') {
    return json({ id: userId, email: authUser.email, is_admin: isAdmin, scope });
  }

  if (path === '/api/recovery-code' && method === 'POST') {
    const denied = sessionOnly(); if (denied) return denied;
    return json(await createRecoveryCode(db, userId), 201);
  }
  if (path === '/api/recovery-code' && method === 'GET') {
    const denied = sessionOnly(); if (denied) return denied;
    const row = await db.prepare('SELECT created_at FROM recovery_codes WHERE user_id = ?').bind(userId).first();
    return json({ has_code: !!row, created_at: row?.created_at || null });
  }
  const adminReset = /^\/api\/admin\/users\/(\d+)\/recovery-code$/.exec(path);
  if (adminReset && method === 'POST') {
    const denied = sessionOnly(); if (denied) return denied;
    if (!isAdmin) return bad('Only the admin can reset other users', 403);
    const target = await db.prepare('SELECT id, email FROM users WHERE id = ?').bind(Number(adminReset[1])).first();
    if (!target) return bad('User not found', 404);
    const { code } = await createRecoveryCode(db, target.id);
    return json({ code, email: target.email }, 201);
  }
  if (path === '/api/admin/users' && method === 'GET') {
    const denied = sessionOnly(); if (denied) return denied;
    if (!isAdmin) return bad('Only the admin can list users', 403);
    const { results } = await db.prepare('SELECT id, email, is_admin, created_at FROM users ORDER BY id').all();
    return json({ users: results });
  }
  if (path === '/api/backup/download' && method === 'GET') {
    const denied = sessionOnly(); if (denied) return denied;
    // own-data export (admin gets full dump for restore)
    let dump;
    if (isAdmin) dump = await dumpDatabase(db);
    else {
      const q = async (sql) => (await db.prepare(sql).bind(userId).all()).results;
      dump = { version: 1, exported_at: new Date().toISOString(), user_id: userId, tables: {
        wallets: await q('SELECT * FROM wallets WHERE user_id = ?'),
        categories: await q('SELECT * FROM categories WHERE user_id = ?'),
        transactions: await q('SELECT * FROM transactions WHERE user_id = ?'),
        scheduled_transactions: await q('SELECT * FROM scheduled_transactions WHERE user_id = ?'),
      }};
    }
    return new Response(JSON.stringify(dump), { headers: { 'Content-Type': 'application/json',
      'Content-Disposition': 'attachment; filename="expense-fx-tracker-backup.json"', ...PRIVATE_HEADERS } });
  }
  if (path === '/api/backup/status' && method === 'GET') {
    const denied = sessionOnly(); if (denied) return denied;
    return json(await backupStatus(env));
  }
  if (path === '/api/backup/run' && method === 'POST') {
    const denied = sessionOnly(); if (denied) return denied;
    if (!isAdmin) return bad('Only the admin can run a backup', 403);
    return json(await runBackup(env, todayInSingapore()));
  }
  // --- invite codes (admin only) ---
  if (path === '/api/invites' && method === 'POST') {
    const denied = sessionOnly(); if (denied) return denied;
    if (!isAdmin) return bad('Only the admin can create invite codes', 403);
    const b = await request.json().catch(() => ({}));
    const invite = await createInvite(db, userId, b.expires_days);
    // The plaintext code is returned exactly once, here.
    return json(invite, 201);
  }
  if (path === '/api/invites' && method === 'GET') {
    const denied = sessionOnly(); if (denied) return denied;
    if (!isAdmin) return bad('Only the admin can view invite codes', 403);
    return json({ invites: await listPendingInvites(db) });
  }
  const inviteMatch = /^\/api\/invites\/(\d+)$/.exec(path);
  if (inviteMatch && method === 'DELETE') {
    const denied = sessionOnly(); if (denied) return denied;
    if (!isAdmin) return bad('Only the admin can revoke invite codes', 403);
    if (!(await revokeInvite(db, Number(inviteMatch[1])))) return bad('Invite not found or already used', 404);
    return json({ ok: true });
  }

  if (path === '/api/bootstrap' && method === 'GET') {
    const [wallets, cats] = await Promise.all([
      listWallets(db, userId),
      db.prepare('SELECT * FROM categories WHERE user_id = ? AND archived = 0 ORDER BY sort_order, name')
        .bind(userId).all(),
    ]);
    return json({ wallets, categories: cats.results });
  }

  if (path === '/api/wallets' && method === 'POST') {
    const b = await request.json().catch(() => ({}));
    if (!b.name?.trim()) return bad('name is required');
    const r = await db.prepare(
      'INSERT OR IGNORE INTO wallets (user_id, name, currency, color, initial_balance_cents) VALUES (?, ?, ?, ?, ?)',
    ).bind(userId, b.name.trim(), (b.currency || 'SGD').toUpperCase(), b.color || '#2fbf71',
      Number.isInteger(b.initial_balance_cents) ? b.initial_balance_cents : 0).run();
    const wallet = await db.prepare('SELECT id FROM wallets WHERE user_id = ? AND name = ?')
      .bind(userId, b.name.trim()).first();
    await db.prepare(
      "INSERT OR IGNORE INTO wallet_members (wallet_id, user_id, role) VALUES (?, ?, 'owner')",
    ).bind(wallet.id, userId).run();
    return json({ id: wallet.id }, 201);
  }

  // --- shared wallet members ---
  // Owner adds/removes/changes roles; a member may leave. Non-members
  // get 404 (the wallet does not exist, as far as they can tell).
  const membersMatch = /^\/api\/wallets\/(\d+)\/members$/.exec(path);
  if (membersMatch && method === 'GET') {
    const access = await walletAccess(db, Number(membersMatch[1]), userId);
    if (!access) return bad('Not found', 404);
    const { results } = await db.prepare(`
      SELECT wm.user_id, wm.role, u.email FROM wallet_members wm
      JOIN users u ON u.id = wm.user_id WHERE wm.wallet_id = ?
      ORDER BY CASE wm.role WHEN 'owner' THEN 0 WHEN 'editor' THEN 1 ELSE 2 END, u.email`,
    ).bind(access.id).all();
    return json({ members: results, my_role: access.role, owner_id: access.owner_id });
  }
  if (membersMatch && method === 'POST') {
    const access = await walletAccess(db, Number(membersMatch[1]), userId);
    if (!access) return bad('Not found', 404);
    if (access.role !== 'owner') return bad('Only the wallet owner can add members', 403);
    const b = await request.json().catch(() => ({}));
    const role = ['editor', 'viewer'].includes(b.role) ? b.role : 'editor';
    const target = await db.prepare('SELECT id, email FROM users WHERE email = ?')
      .bind(normaliseEmail(b.email)).first();
    if (!target) return bad('No account with that email. They need to sign up first (create an invite code in More).', 404);
    if (target.id === access.owner_id) return bad('That is the wallet owner already');
    await db.prepare(`
      INSERT INTO wallet_members (wallet_id, user_id, role) VALUES (?, ?, ?)
      ON CONFLICT(wallet_id, user_id) DO UPDATE SET role = excluded.role`,
    ).bind(access.id, target.id, role).run();
    return json({ ok: true, user_id: target.id, email: target.email, role }, 201);
  }
  const memberMatch = /^\/api\/wallets\/(\d+)\/members\/(\d+)$/.exec(path);
  if (memberMatch && (method === 'PUT' || method === 'DELETE')) {
    const walletId = Number(memberMatch[1]);
    const targetUserId = Number(memberMatch[2]);
    const access = await walletAccess(db, walletId, userId);
    if (!access) return bad('Not found', 404);
    if (targetUserId === access.owner_id) return bad('The owner cannot be removed or change role');
    if (method === 'PUT') {
      if (access.role !== 'owner') return bad('Only the wallet owner can change roles', 403);
      const b = await request.json().catch(() => ({}));
      if (!['editor', 'viewer'].includes(b.role)) return bad('role must be editor or viewer');
      const r = await db.prepare(
        'UPDATE wallet_members SET role = ? WHERE wallet_id = ? AND user_id = ?',
      ).bind(b.role, walletId, targetUserId).run();
      if (!r.meta.changes) return bad('Member not found', 404);
      return json({ ok: true, role: b.role });
    }
    // DELETE: owner removes someone, or a member leaves.
    if (access.role !== 'owner' && targetUserId !== userId) {
      return bad('Only the wallet owner can remove members', 403);
    }
    const r = await db.prepare(
      'DELETE FROM wallet_members WHERE wallet_id = ? AND user_id = ?',
    ).bind(walletId, targetUserId).run();
    if (!r.meta.changes) return bad('Member not found', 404);
    return json({ ok: true });
  }

  if (path === '/api/categories' && method === 'POST') {
    const b = await request.json().catch(() => ({}));
    if (!b.name?.trim()) return bad('name is required');
    // Alias names (Food, Health, Housing, ...) resolve to the
    // canonical category instead of recreating a duplicate.
    const name = canonicalCategoryName(b.name);
    await db.prepare(
      'INSERT OR IGNORE INTO categories (user_id, name, kind, color) VALUES (?, ?, ?, ?)',
    ).bind(userId, name, ['expense', 'income', 'both'].includes(b.kind) ? b.kind : 'both',
      b.color || '#8a94a6').run();
    const row = await db.prepare(
      'SELECT id, name FROM categories WHERE user_id = ? AND name = ?',
    ).bind(userId, name).first();
    return json({ id: row?.id, name }, 201);
  }

  if (path === '/api/transactions' && method === 'GET') {
    const month = url.searchParams.get('month'); // YYYY-MM, optional
    const from = url.searchParams.get('from');
    const to = url.searchParams.get('to');
    const dateRe = /^\d{4}-\d{2}-\d{2}$/;
    if ((from && !dateRe.test(from)) || (to && !dateRe.test(to))) return bad('from/to must be YYYY-MM-DD');
    const limit = Math.min(10000, Math.max(1, Number(url.searchParams.get('limit')) || 1000));
    const { transactions, summary } = await listTransactions(db, userId, { month, from, to, limit });
    // Content negotiation: agents/Obsidian can ask for markdown.
    if ((request.headers.get('Accept') || '').includes('text/markdown')) {
      const period = month && /^\d{4}-\d{2}$/.test(month) ? month : 'all history';
      const asc = [...transactions].reverse();
      return new Response(renderMarkdownExport({
        title: 'Expense FX Tracker', period,
        from: asc[0]?.date || '', to: asc[asc.length - 1]?.date || '',
        transactions: asc,
      }), { headers: { 'Content-Type': 'text/markdown; charset=utf-8', ...PRIVATE_HEADERS } });
    }
    return json({ transactions, summary });
  }

  if (path === '/api/transactions' && method === 'POST') {
    const b = await request.json().catch(() => ({}));
    const result = await createTransaction(db, userId, b);
    if (result.error) return bad(result.error, result.status || 400);
    // Same client_request_id as an earlier create: return that row
    // with 200 instead of posting a duplicate.
    return json({ id: result.id, ...(result.duplicate ? { duplicate: true } : {}) },
      result.duplicate ? 200 : 201);
  }

  const txMatch = /^\/api\/transactions\/(\d+)$/.exec(path);
  if (txMatch && (method === 'PUT' || method === 'DELETE')) {
    const existing = await db.prepare('SELECT * FROM transactions WHERE id = ?')
      .bind(Number(txMatch[1])).first();
    if (!existing) return bad('Not found', 404);
    // Must be able to write the wallet(s) it currently sits in.
    // Non-members: 404. Viewers: 403 (they can see it, just not edit).
    for (const wid of [existing.wallet_id, existing.transfer_wallet_id].filter(Boolean)) {
      const access = await walletAccess(db, wid, userId);
      if (!access) return bad('Not found', 404);
      if (!canWriteWallet(access)) return bad('You have view-only access to this wallet', 403);
    }
    if (method === 'DELETE') {
      await db.prepare('DELETE FROM transactions WHERE id = ?').bind(existing.id).run();
      return json({ ok: true });
    }
    const b = await request.json().catch(() => ({}));
    const invalid = validTxInput(b);
    if (invalid) return bad(invalid);
    const refs = await checkReferences(db, b, userId);
    if (refs.error) return bad(refs.error, refs.status || 400);
    await db.prepare(`
      UPDATE transactions SET user_id=?, date=?, amount_cents=?, currency=?, type=?, category_id=?,
        wallet_id=?, transfer_wallet_id=?, note=?, payee=?, updated_at=datetime('now')
      WHERE id=?`).bind(refs.wallet.owner_id, b.date, b.amount_cents, (b.currency || 'SGD').toUpperCase(), b.type,
      b.category_id || null, b.wallet_id, b.transfer_wallet_id || null, b.note || '', b.payee || '',
      existing.id).run();
    return json({ ok: true });
  }

  if (path === '/api/overview' && method === 'GET') {
    const month = url.searchParams.get('month') || todayInSingapore().slice(0, 7);
    if (!/^\d{4}-\d{2}$/.test(month)) return bad('month must be YYYY-MM');
    return json(await monthlyOverview(db, userId, month));
  }

  if (path === '/api/scheduled' && method === 'GET') {
    return json({ scheduled: await listScheduled(db, userId) });
  }

  if (path === '/api/scheduled' && method === 'POST') {
    const b = await request.json().catch(() => ({}));
    if (!b.name?.trim()) return bad('name is required');
    if (!isValidFrequency(b.frequency)) return bad('frequency must be daily, weekly, monthly or yearly');
    const invalid = validTxInput({ ...b, date: b.start_date });
    if (invalid) return bad(invalid);
    // Target wallet may be a shared wallet, but must be writable.
    const refs = await checkReferences(db, b, userId);
    if (refs.error) return bad(refs.error, refs.status || 400);
    if (b.end_date) { try { parseDate(b.end_date); } catch { return bad('end_date must be YYYY-MM-DD'); } }
    const anchorDay = parseDate(b.start_date).d;
    const r = await db.prepare(`
      INSERT INTO scheduled_transactions
        (user_id, name, amount_cents, currency, type, category_id, wallet_id, transfer_wallet_id,
         note, payee, frequency, interval_count, start_date, next_due, end_date, anchor_day)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).bind(
      userId, b.name.trim(), b.amount_cents, (b.currency || 'SGD').toUpperCase(), b.type,
      b.category_id || null, b.wallet_id, b.transfer_wallet_id || null, b.note || '', b.payee || '',
      b.frequency, Math.max(1, Math.floor(b.interval_count) || 1),
      b.start_date, b.start_date, b.end_date || null, anchorDay).run();
    // If the first occurrence is already due, post it straight away.
    await postDueScheduled(env, todayInSingapore(), userId);
    return json({ id: r.meta.last_row_id }, 201);
  }

  if (path === '/api/scheduled/run' && method === 'POST') {
    return json({ posted: await postDueScheduled(env, todayInSingapore(), userId) });
  }

  const schedMatch = /^\/api\/scheduled\/(\d+)$/.exec(path);
  if (schedMatch && method === 'DELETE') {
    const existing = await db.prepare('SELECT * FROM scheduled_transactions WHERE id = ?')
      .bind(Number(schedMatch[1])).first();
    if (!existing) return bad('Not found', 404);
    if (existing.user_id !== userId) {
      // Visible via a shared wallet, but only its creator can delete it;
      // invisible otherwise.
      const access = await walletAccess(db, existing.wallet_id, userId);
      return access ? bad('Only the person who created this scheduled item can delete it', 403)
                    : bad('Not found', 404);
    }
    // Keep history: deactivate rather than delete rows that already posted.
    await db.prepare(
      'UPDATE scheduled_transactions SET active = 0, next_due = NULL WHERE id = ?',
    ).bind(existing.id).run();
    return json({ ok: true });
  }


  // --- API tokens (session auth only; see sessionOnly above) ---
  if (path === '/api/tokens' && method === 'POST') {
    const denied = sessionOnly(); if (denied) return denied;
    const b = await request.json().catch(() => ({}));
    if (b.scope && !['read', 'write'].includes(b.scope)) return bad('scope must be read or write');
    // Plaintext token returned exactly once, here.
    return json(await createApiToken(db, userId, b.name, b.scope), 201);
  }
  if (path === '/api/tokens' && method === 'GET') {
    const denied = sessionOnly(); if (denied) return denied;
    return json({ tokens: await listApiTokens(db, userId) });
  }
  const tokenMatch = /^\/api\/tokens\/(\d+)$/.exec(path);
  if (tokenMatch && method === 'DELETE') {
    const denied = sessionOnly(); if (denied) return denied;
    if (!(await revokeApiToken(db, userId, Number(tokenMatch[1])))) {
      return bad('Token not found or already revoked', 404);
    }
    return json({ ok: true });
  }

  // --- markdown export: GET /api/export.md?month=YYYY-MM | ?from&to ---
  if (path === '/api/export.md' && method === 'GET') {
    const month = url.searchParams.get('month');
    let from = url.searchParams.get('from');
    let to = url.searchParams.get('to');
    let period;
    if (month) {
      if (!/^\d{4}-\d{2}$/.test(month)) return bad('month must be YYYY-MM');
      const [y, m] = month.split('-').map(Number);
      from = `${month}-01`;
      to = `${month}-${String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, '0')}`;
      period = month;
    } else {
      from = from || '1970-01-01';
      to = to || todayInSingapore();
      try { parseDate(from); parseDate(to); } catch { return bad('from/to must be YYYY-MM-DD'); }
      period = `${from} to ${to}`;
    }
    const walletId = Number(url.searchParams.get('wallet_id')) || null;
    if (walletId && !(await walletAccess(db, walletId, userId))) return bad('Not found', 404);
    const { transactions } = await listTransactions(db, userId, {
      from, to, walletId, order: 'asc', limit: 10000,
    });
    const filename = `expense-fx-tracker-${period.replace(/[^0-9A-Za-z-]+/g, '_')}.md`;
    return new Response(renderMarkdownExport({
      title: 'Expense FX Tracker', period, from, to, transactions,
    }), { headers: {
      'Content-Type': 'text/markdown; charset=utf-8',
      'Content-Disposition': `attachment; filename="${filename}"`,
      ...PRIVATE_HEADERS,
    } });
  }

  // --- markdown import: POST /api/import/markdown {markdown, wallet_id} ---
  if (path === '/api/import/markdown' && method === 'POST') {
    const b = await request.json().catch(() => ({}));
    if (!b.markdown || typeof b.markdown !== 'string') return bad('markdown text is required');
    const access = await walletAccess(db, b.wallet_id, userId);
    if (!access) return bad('wallet not found', 404);
    if (!canWriteWallet(access)) return bad('You have view-only access to this wallet', 403);
    const { results: cats } = await db.prepare(
      'SELECT id, name FROM categories WHERE user_id = ? AND archived = 0',
    ).bind(userId).all();
    const { transactions, skipped } = parseMarkdownTransactions(
      b.markdown, cats.map((c) => c.name));
    const catByName = new Map(cats.map((c) => [c.name.toLowerCase(), c.id]));
    let inserted = 0, duplicates = 0;
    for (const t of transactions) {
      if (t.type === 'transfer') {
        skipped.push({ line: null, reason: `transfer rows need two wallets, skipped: ${t.date} ${t.category}` });
        continue;
      }
      // Alias names from old exports (Food, Grocery, Health, ...)
      // land on the canonical category, never a recreated duplicate.
      t.category = canonicalCategoryName(t.category);
      let categoryId = catByName.get(t.category.toLowerCase());
      if (!categoryId) {
        const r = await db.prepare(
          'INSERT OR IGNORE INTO categories (user_id, name, kind) VALUES (?, ?, ?)',
        ).bind(userId, t.category, t.type).run();
        categoryId = r.meta.last_row_id
          || (await db.prepare('SELECT id FROM categories WHERE user_id = ? AND name = ?')
            .bind(userId, t.category).first())?.id;
        catByName.set(t.category.toLowerCase(), categoryId);
      }
      // Deduped like the CSV importer: import_hash is unique per user,
      // so pasting the same markdown twice inserts nothing the 2nd time.
      // (Two truly identical same-day expenses also dedupe — documented.)
      const importHash = await sha256Hex(
        ['markdown', userId, access.id, t.date, t.type, t.amount_cents,
         t.category.toLowerCase(), t.note].join('|'));
      const r = await db.prepare(`
        INSERT OR IGNORE INTO transactions
          (user_id, date, amount_cents, currency, type, category_id, wallet_id,
           note, created_by_user_id, import_hash)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).bind(
        access.owner_id, t.date, t.amount_cents,
        (b.currency || 'SGD').toUpperCase().slice(0, 3), t.type, categoryId,
        access.id, t.note, userId, importHash).run();
      if (r.meta.changes) inserted++; else duplicates++;
    }
    return json({ inserted, duplicates, parsed: transactions.length, skipped });
  }

  // --- MCP endpoint for agents: POST /mcp (JSON-RPC) ---
  if (path === '/mcp') {
    if (method !== 'POST') {
      return json({ error: 'MCP endpoint: POST JSON-RPC here. See /llms.txt' }, 405,
        { Allow: 'POST' });
    }
    const payload = await request.json().catch(() => null);
    const { status, body } = await handleMcp(db,
      { id: userId, email: authUser.email, scope },
      payload,
      { listWallets, listScheduled, listTransactions, monthlyOverview,
        createTransaction, todayInSingapore });
    if (!body) return new Response(null, { status, headers: PRIVATE_HEADERS });
    return json(body, status);
  }

  return bad('Not found', 404);
}

/**
 * Entry point for Astro endpoints (src/pages/api/[...path].js and
 * src/pages/mcp.js) and for tests. Handles /api/* and /mcp only;
 * pages/static assets are Astro's job.
 */
export async function handleApiRequest(request, env) {
  const url = new URL(request.url);
  if (!url.pathname.startsWith('/api/') && url.pathname !== '/mcp') {
    return bad('Not found', 404);
  }
  try { return await handleApi(request, env, url); }
  catch (e) { return bad(`Server error: ${e.message}`, 500); }
}

/**
 * Daily Cron Trigger handler (cloudflare.config.ts: 16:05 UTC = 00:05
 * Asia/Singapore). Wired up in src/worker-entry.js alongside the
 * Astro fetch handler. Posts due items for ALL users, idempotently.
 */
export async function scheduledHandler(event, env, ctx) {
  if (env.DEMO_MODE === '1') return; // view-only demo: never write
  ctx.waitUntil((async () => {
    const n = await postDueScheduled(env);
    console.log(`scheduled: posted ${n} transaction(s)`);
    const b = await runBackup(env, todayInSingapore());
    console.log('backup:', JSON.stringify(b));
  })().catch((e) => console.error('scheduled failed:', e)));
}
