// View-only demo dataset (DEMO_MODE=1): a full synthetic year,
// generated deterministically in code. Nothing here is real, no
// database rows are read or written, and the API layer rejects
// every mutation in demo mode, so visitors cannot add, edit,
// import or inject anything.

export const DEMO_USER = { id: 0, email: 'demo@example.com', is_admin: false, demo: true };

export const DEMO_CATEGORIES = [
  ['Food & Drink', '#ff7a59', 'expense'], ['Groceries', '#2fbf71', 'expense'],
  ['Transport', '#4da3ff', 'expense'], ['Shopping', '#b07dff', 'expense'],
  ['Bills & Fees', '#2f9e8f', 'expense'], ['Home', '#8a6fd6', 'expense'],
  ['Utilities', '#ffd24d', 'expense'], ['Healthcare', '#e85d75', 'expense'],
  ['Entertainment', '#5dd0ff', 'expense'], ['Travel', '#4dd0c4', 'expense'],
  ['Subscriptions', '#8a94a6', 'expense'], ['Salary', '#2fbf71', 'income'],
  ['Other Income', '#9aa5b1', 'income'],
].map(([name, color, kind], i) => ({
  id: i + 1, name, color, kind, icon: 'tag', sort_order: (i + 1) * 10,
}));

const CAT = Object.fromEntries(DEMO_CATEGORIES.map((c) => [c.name, c]));

// Small deterministic PRNG so the demo year is stable between loads.
function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function buildTransactions() {
  const rand = rng(20260101);
  const txs = [];
  let id = 1;
  const add = (date, type, dollars, category, note, payee = '') => {
    txs.push({
      id: id++, date, type, amount_cents: Math.round(dollars * 100),
      currency: 'SGD', category_id: CAT[category].id, category_name: category,
      category_color: CAT[category].color, wallet_id: 1, wallet_name: 'Cash',
      note, payee, created_by_user_id: 0,
    });
  };
  const pad = (n) => String(n).padStart(2, '0');
  for (let month = 1; month <= 12; month++) {
    const m = pad(month);
    add(`2026-${m}-01`, 'income', 4200, 'Salary', 'Monthly salary', 'Example Co');
    if (month === 6) add(`2026-${m}-15`, 'income', 840, 'Other Income', 'Example bonus', 'Example Co');
    add(`2026-${m}-02`, 'expense', 1200, 'Home', 'Rent', 'Landlord');
    add(`2026-${m}-09`, 'expense', 59.9, 'Bills & Fees', 'Broadband', 'Example ISP');
    add(`2026-${m}-12`, 'expense', 68 + rand() * 40, 'Utilities', 'Electricity and water', 'Example Utilities');
    add(`2026-${m}-05`, 'expense', 15.9, 'Subscriptions', 'Music streaming', 'Example Music');
    for (const day of [3, 10, 17, 24]) {
      add(`2026-${m}-${pad(day)}`, 'expense', 55 + rand() * 70, 'Groceries', 'Weekly shop', 'Fresh Mart');
    }
    for (const day of [4, 8, 14, 19, 26]) {
      add(`2026-${m}-${pad(day)}`, 'expense', 9 + rand() * 22, 'Food & Drink',
        ['Lunch', 'Coffee and toast', 'Dinner with friends', 'Noodles', 'Brunch'][day % 5],
        ['Noodle House', 'Cafe', 'Bistro', 'Food Court', 'Bakery'][day % 5]);
    }
    for (const day of [6, 15, 27]) {
      add(`2026-${m}-${pad(day)}`, 'expense', 12 + rand() * 18, 'Transport',
        day === 6 ? 'Transit card top-up' : 'Taxi', '');
    }
    add(`2026-${m}-13`, 'expense', 35 + rand() * 90, 'Shopping', 'Example purchase', 'Example Store');
    add(`2026-${m}-20`, 'expense', 24 + rand() * 45, 'Entertainment', 'Cinema and games', '');
    if (month % 3 === 0) add(`2026-${m}-21`, 'expense', 85 + rand() * 60, 'Healthcare', 'Check-up', 'Example Clinic');
    if (month === 3 || month === 9) add(`2026-${m}-22`, 'expense', 420 + rand() * 260, 'Travel', 'Trip flights and hotel', 'Example Travel');
  }
  return txs.sort((a, b) => b.date.localeCompare(a.date) || b.id - a.id);
}

export const DEMO_TRANSACTIONS = buildTransactions();

export const DEMO_WALLETS = [
  { id: 1, name: 'Cash', currency: 'SGD', color: '#2fbf71', icon: 'cash',
    balance_cents: 524000, is_shared: false, my_role: 'viewer',
    members: [{ user_id: 0, email: 'demo@example.com', role: 'viewer' }] },
  { id: 2, name: 'Bank', currency: 'SGD', color: '#4da3ff', icon: 'bank',
    balance_cents: 1250000, is_shared: false, my_role: 'viewer',
    members: [{ user_id: 0, email: 'demo@example.com', role: 'viewer' }] },
];

export const DEMO_SCHEDULED = [
  { id: 1, name: 'Rent', type: 'expense', amount_cents: 120000, currency: 'SGD',
    category_name: 'Home', wallet_name: 'Cash', frequency: 'monthly',
    interval_count: 1, start_date: '2026-01-02', next_due: '2027-01-02',
    end_date: null, active: 1 },
  { id: 2, name: 'Salary', type: 'income', amount_cents: 420000, currency: 'SGD',
    category_name: 'Salary', wallet_name: 'Bank', frequency: 'monthly',
    interval_count: 1, start_date: '2026-01-01', next_due: '2027-01-01',
    end_date: null, active: 1 },
];

export function demoTransactionsInRange(from, to) {
  return DEMO_TRANSACTIONS.filter((t) => t.date >= from && t.date <= to);
}

export function demoMonthlyOverview(month) {
  const txs = DEMO_TRANSACTIONS.filter((t) => t.date.startsWith(month));
  const byCat = {};
  let income = 0;
  let expense = 0;
  for (const t of txs) {
    if (t.type === 'income') income += t.amount_cents;
    if (t.type === 'expense') {
      expense += t.amount_cents;
      byCat[t.category_name] = byCat[t.category_name] || {
        name: t.category_name, color: t.category_color, expense_cents: 0, count: 0,
      };
      byCat[t.category_name].expense_cents += t.amount_cents;
      byCat[t.category_name].count++;
    }
  }
  return {
    month, currency: 'SGD', income_cents: income, expense_cents: expense,
    by_category: Object.values(byCat).sort((a, b) => b.expense_cents - a.expense_cents),
    by_currency: [{ currency: 'SGD', income_cents: income, expense_cents: expense }],
  };
}
