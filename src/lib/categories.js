// Canonical expense categories.
//
// Imports can bring near-duplicate category names (Food, Grocery,
// Health, Housing, Family) on top of the seeded defaults (Food &
// Drink, Groceries, Healthcare, Home, Family & Personal).
// Migration 0006 merges each pair into the canonical name,
// retagging every
// transaction and scheduled item first. This alias map stops the
// merged-away names coming back through category creation, markdown
// import, or the MCP add_expense tool.
export const CATEGORY_ALIASES = {
  'food': 'Food & Drink',
  'grocery': 'Groceries',
  'health': 'Healthcare',
  'housing': 'Home',
  'family': 'Family & Personal',
  'uncategorized': 'Uncategorised',
};

/** Map a category name to its canonical form (trimmed, alias-resolved). */
export function canonicalCategoryName(name) {
  const trimmed = String(name ?? '').trim();
  return CATEGORY_ALIASES[trimmed.toLowerCase()] || trimmed;
}
