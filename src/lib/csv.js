// Minimal, dependency-free CSV parsing + CSV-export normalisation.
// Shared by scripts/import-csv.mjs and the tests.

/** Parse CSV text into an array of row objects keyed by header name. */
export function parseCsv(text) {
  const rows = [];
  let row = [], field = '', inQuotes = false;
  const src = String(text).replace(/^\uFEFF/, ''); // strip BOM
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (inQuotes) {
      if (c === '"') {
        if (src[i + 1] === '"') { field += '"'; i++; } else inQuotes = false;
      } else field += c;
    } else if (c === '"') inQuotes = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && src[i + 1] === '\n') i++;
      row.push(field); field = '';
      if (row.some((f) => f.trim() !== '')) rows.push(row);
      row = [];
    } else field += c;
  }
  row.push(field);
  if (row.some((f) => f.trim() !== '')) rows.push(row);
  if (!rows.length) return { headers: [], records: [] };
  const headers = rows[0].map((h) => h.trim());
  const records = rows.slice(1).map((r) => {
    const obj = {};
    headers.forEach((h, i) => { obj[h] = (r[i] ?? '').trim(); });
    return obj;
  });
  return { headers, records };
}

// Header aliases seen across CSV exports / locales. Matched case-insensitively.
const ALIASES = {
  date: ['date', 'datetime', 'time', 'transaction date'],
  wallet: ['wallet', 'account', 'wallet name'],
  type: ['type', 'transaction type'],
  category: ['category', 'category name'],
  amount: ['amount', 'value', 'sum'],
  currency: ['currency', 'currency code'],
  note: ['note', 'notes', 'description', 'memo'],
  labels: ['labels', 'label', 'tags', 'tag'],
  payee: ['payee', 'merchant', 'counterparty'],
};

function pick(record, field) {
  const byLower = {};
  for (const [k, v] of Object.entries(record)) byLower[k.toLowerCase()] = v;
  for (const alias of ALIASES[field]) if (byLower[alias]) return byLower[alias];
  return '';
}

/** Normalise the many date shapes an export might contain to YYYY-MM-DD. */
export function normaliseDate(raw) {
  const s = String(raw || '').trim();
  let m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s); // 2024-01-31 [ 12:00:00]
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = /^(\d{1,2})[/.](\d{1,2})[/.](\d{4})/.exec(s); // 31/01/2024 or 31.01.2024 (day-first, SG/EU style)
  if (m) return `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
  const parsed = new Date(s);
  if (!Number.isNaN(parsed.getTime())) return parsed.toISOString().slice(0, 10);
  return null;
}

/** Parse an amount like "-12.34", "S$1,234.50", "(12.00)" into signed cents. */
export function parseAmountToCents(raw) {
  let s = String(raw ?? '').trim();
  if (!s) return null;
  let negative = false;
  if (/^\(.*\)$/.test(s)) { negative = true; s = s.slice(1, -1); }
  s = s.replace(/[^0-9.,-]/g, '');
  // Treat a trailing decimal comma ("12,34") as the decimal separator.
  if (/^-?\d+,\d{1,2}$/.test(s)) s = s.replace(',', '.');
  else s = s.replace(/,/g, '');
  const value = Number.parseFloat(s);
  if (Number.isNaN(value)) return null;
  return Math.round((negative ? -Math.abs(value) : value) * 100);
}

export function normaliseType(rawType, signedCents) {
  const t = String(rawType || '').trim().toLowerCase();
  if (t.startsWith('exp') || t === 'out' || t === 'debit') return 'expense';
  if (t.startsWith('inc') || t === 'in' || t === 'credit') return 'income';
  if (t.startsWith('trans')) return 'transfer';
  return signedCents < 0 ? 'expense' : 'income';
}

/**
 * Turn raw CSV records into normalised transactions.
 * Amounts are stored as positive cents + a type; the sign lives in `type`.
 * Returns { transactions, skipped: [{row, reason}] }.
 */
export function normaliseCsvRecords(records) {
  const transactions = [], skipped = [];
  records.forEach((record, idx) => {
    const date = normaliseDate(pick(record, 'date'));
    const signedCents = parseAmountToCents(pick(record, 'amount'));
    if (!date) { skipped.push({ row: idx + 2, reason: `unparseable date "${pick(record, 'date')}"` }); return; }
    if (signedCents === null || signedCents === 0) { skipped.push({ row: idx + 2, reason: `unparseable/zero amount "${pick(record, 'amount')}"` }); return; }
    const labelsRaw = pick(record, 'labels');
    transactions.push({
      date,
      wallet: pick(record, 'wallet') || 'Cash',
      type: normaliseType(pick(record, 'type'), signedCents),
      category: pick(record, 'category') || 'Uncategorised',
      amount_cents: Math.abs(signedCents),
      currency: (pick(record, 'currency') || 'SGD').toUpperCase().slice(0, 3),
      note: pick(record, 'note'),
      payee: pick(record, 'payee'),
      labels: labelsRaw ? labelsRaw.split(/[;|]/).map((l) => l.trim()).filter(Boolean) : [],
    });
  });
  return { transactions, skipped };
}
