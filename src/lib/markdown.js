// Markdown in / markdown out — dependency-free.
//
// Export: Obsidian-friendly document with YAML frontmatter, one
// section per day, and a table that round-trips through the importer.
// Import: paste lines like
//   - 2026-12-18 Food & Drink 12.30 lunch with Sam
//   - 2026-12-18 +5000 Salary December pay     (+ = income)
//   - 2026-12-18 -70 Bills & Fees broadband    (- = expense)
// Unsigned amounts in list lines are expenses (the common case when
// jotting spending). Markdown tables are also accepted:
//   | Date | Category | Amount | Note |
//   | 2026-12-18 | Food & Drink | -12.30 | lunch |
// In tables a Type column wins; otherwise negative = expense and
// positive = income (matching the signed amounts the exporter writes).
//
// Note rendering: a SAFE subset (bold, italic, code, links, lists).
// HTML is escaped first, so a note can never inject markup; links are
// only linked for http/https/mailto.

import { parseAmountToCents, normaliseDate } from './csv.js';

export function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

/** Render a transaction note (safe markdown subset) to HTML. */
export function renderMarkdownNote(note) {
  const lines = String(note ?? '').split(/\r?\n/);
  const out = [];
  let list = null;
  const inline = (s) => escapeHtml(s)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+|mailto:[^\s)]+)\)/g,
      '<a href="$2" rel="noopener noreferrer" target="_blank">$1</a>');
  for (const raw of lines) {
    const item = /^\s*[-*]\s+(.*)$/.exec(raw);
    if (item) {
      if (!list) { list = []; out.push(list); }
      list.push(`<li>${inline(item[1])}</li>`);
    } else {
      list = null;
      if (raw.trim()) out.push(`<p>${inline(raw.trim())}</p>`);
    }
  }
  return out.map((b) => (Array.isArray(b) ? `<ul>${b.join('')}</ul>` : b)).join('');
}

const money = (cents, currency = 'SGD') =>
  `${currency} ${(cents / 100).toFixed(2)}`;
const signed = (t) =>
  `${t.type === 'expense' ? '-' : t.type === 'income' ? '+' : ''}${(t.amount_cents / 100).toFixed(2)}`;
const cell = (s) => String(s ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');

/**
 * Build the markdown export document.
 * transactions: rows with date, type, amount_cents, currency,
 * category_name, wallet_name, note, payee (ascending date order).
 */
export function renderMarkdownExport({ title, period, from, to, transactions }) {
  const income = transactions.filter((t) => t.type === 'income')
    .reduce((s, t) => s + t.amount_cents, 0);
  const expense = transactions.filter((t) => t.type === 'expense')
    .reduce((s, t) => s + t.amount_cents, 0);
  const currency = transactions[0]?.currency || 'SGD';
  const lines = [
    '---',
    `title: ${JSON.stringify(title || 'Expense FX Tracker export')}`,
    `period: ${JSON.stringify(period || `${from} to ${to}`)}`,
    `from: ${from}`,
    `to: ${to}`,
    `transactions: ${transactions.length}`,
    `income: ${(income / 100).toFixed(2)}`,
    `expenses: ${(expense / 100).toFixed(2)}`,
    `net: ${((income - expense) / 100).toFixed(2)}`,
    `currency: ${currency}`,
    'source: expense-fx-tracker',
    '---',
    '',
    `# ${title || 'Expense FX Tracker'} — ${period || `${from} to ${to}`}`,
    '',
    `Income ${money(income, currency)} · Expenses ${money(expense, currency)} · ` +
      `Net ${money(income - expense, currency)} · ${transactions.length} transaction(s)`,
    '',
  ];
  let day = null;
  for (const t of transactions) {
    if (t.date !== day) {
      day = t.date;
      const dayTx = transactions.filter((x) => x.date === day);
      const net = dayTx.reduce((s, x) =>
        s + (x.type === 'income' ? x.amount_cents : x.type === 'expense' ? -x.amount_cents : 0), 0);
      lines.push(`## ${day} (${net < 0 ? '-' : '+'}${money(Math.abs(net), currency)})`, '',
        '| Date | Category | Wallet | Type | Amount | Note |',
        '| --- | --- | --- | --- | ---: | --- |');
    }
    const note = [t.payee, t.note].filter(Boolean).join(' — ');
    lines.push(`| ${t.date} | ${cell(t.category_name || 'Uncategorised')} | ` +
      `${cell(t.wallet_name || '')} | ${t.type} | ${signed(t)} | ${cell(note)} |`);
  }
  if (!transactions.length) lines.push('_No transactions in this period._');
  lines.push('');
  return lines.join('\n');
}

const DATE_RE = /(\d{4}-\d{2}-\d{2}|\d{1,2}[/.]\d{1,2}[/.]\d{4})/;
const AMOUNT_RE = /([+-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{1,2})?)/;

/**
 * Parse pasted markdown into normalised transactions.
 * knownCategories (optional) lets multi-word categories match exactly;
 * otherwise everything between the date and the amount is the category.
 * Returns { transactions, skipped: [{line, reason}] }.
 */
export function parseMarkdownTransactions(text, knownCategories = []) {
  const transactions = [], skipped = [];
  const cats = [...knownCategories].sort((a, b) => b.length - a.length);
  const rawLines = String(text ?? '').split(/\r?\n/);
  let tableHeaders = null;
  let inFrontmatter = false;
  let seenContent = false;

  const push = (lineNo, { date, category, signedCents, explicitType, note, wallet }) => {
    if (!date) { skipped.push({ line: lineNo, reason: 'unparseable date' }); return; }
    if (signedCents === null || signedCents === 0) {
      skipped.push({ line: lineNo, reason: 'unparseable/zero amount' }); return;
    }
    const type = explicitType
      || (signedCents < 0 ? 'expense' : 'income');
    transactions.push({
      date, category: (category || 'Uncategorised').trim() || 'Uncategorised',
      type, amount_cents: Math.abs(signedCents), note: (note || '').trim(),
      wallet: (wallet || '').trim(),
    });
  };

  rawLines.forEach((raw, idx) => {
    const lineNo = idx + 1;
    const line = raw.trim();
    if (!line || line.startsWith('#')) return;
    if (line === '---') {
      if (!seenContent) inFrontmatter = !inFrontmatter;
      return;
    }
    if (inFrontmatter) return;
    seenContent = true;
    // Export summary line, e.g. "Income SGD 1.00 · Expenses ..." — not a row.
    if (/^Income .*Expenses/.test(line)) return;

    // --- markdown table rows ---
    if (line.startsWith('|')) {
      const cells = line.replace(/^\||\|$/g, '').split('|')
        .map((c) => c.trim().replace(/\\\|/g, '|'));
      if (cells.every((c) => /^:?-{2,}:?$/.test(c))) return; // separator
      const lower = cells.map((c) => c.toLowerCase());
      if (lower.includes('date') && lower.includes('amount')) {
        tableHeaders = lower; return;
      }
      if (!tableHeaders) { skipped.push({ line: lineNo, reason: 'table row without header' }); return; }
      const get = (name) => {
        const i = tableHeaders.indexOf(name);
        return i >= 0 ? cells[i] || '' : '';
      };
      const typeRaw = get('type').toLowerCase();
      push(lineNo, {
        date: normaliseDate(get('date')),
        category: get('category'),
        signedCents: parseAmountToCents(get('amount')),
        explicitType: ['expense', 'income', 'transfer'].includes(typeRaw) ? typeRaw : null,
        note: get('note'),
        wallet: get('wallet'),
      });
      return;
    }
    tableHeaders = null;

    // --- list / plain lines ---
    const body = line.replace(/^[-*+]\s+/, '').replace(/^\[[ xX]\]\s+/, '');
    const dateMatch = DATE_RE.exec(body);
    if (!dateMatch) { skipped.push({ line: lineNo, reason: 'no date found' }); return; }
    const date = normaliseDate(dateMatch[1]);
    let rest = (body.slice(0, dateMatch.index) + ' ' + body.slice(dateMatch.index + dateMatch[1].length))
      .replace(/\s+/g, ' ').trim();

    // Optional explicit type word.
    let explicitType = null;
    const typeMatch = /^(expense|income|transfer)\b[:\s]*/i.exec(rest);
    if (typeMatch) { explicitType = typeMatch[1].toLowerCase(); rest = rest.slice(typeMatch[0].length); }

    // Known category prefix wins (handles "Food & Drink" exactly).
    let category = '';
    for (const c of cats) {
      if (rest.toLowerCase().startsWith(c.toLowerCase())) {
        const after = rest.slice(c.length);
        if (!after || /^[\s:|-]/.test(after)) {
          category = c; rest = after.replace(/^[\s:|-]+/, ''); break;
        }
      }
    }
    const amountMatch = AMOUNT_RE.exec(rest);
    if (!amountMatch) { skipped.push({ line: lineNo, reason: 'no amount found' }); return; }
    if (!category) category = rest.slice(0, amountMatch.index).replace(/[\s:|-]+$/, '').trim();
    const note = rest.slice(amountMatch.index + amountMatch[1].length)
      .replace(/^[\s:|-]+/, '').trim();
    const signedCents = parseAmountToCents(amountMatch[1]);
    // List lines: unsigned = expense (jotting spending); + = income.
    const type = explicitType
      || (amountMatch[1].startsWith('+') ? 'income' : 'expense');
    push(lineNo, { date, category, signedCents, explicitType: type, note });
  });

  return { transactions, skipped };
}
