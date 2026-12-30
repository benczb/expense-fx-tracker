-- Dedupe repeated categories (canonical set, screenshot of the
-- Add-transaction grid). A CSV import can bring its own category
-- names on top of the seeded defaults, leaving near-duplicate pairs:
--   Food -> Food & Drink, Grocery -> Groceries,
--   Health -> Healthcare, Housing -> Home, Family -> Family & Personal
-- (survivor = the name the canonical set uses; counts on the day:
-- Food & Drink 2,331 tx vs Food 14, Groceries 639 vs Grocery 8,
-- Healthcare 113 + 1 scheduled vs Health 0, Home 75 vs Housing 0,
-- Family & Personal 5 vs Family 0).
--
-- For each pair, per user: create the survivor if missing (copy of
-- the loser row), retag EVERY transaction and scheduled item from
-- loser to survivor, then delete the loser. No transaction loses its
-- category: the delete only runs after both retags, and a loser with
-- no survivor for that user becomes the survivor instead.
-- src/lib/categories.js aliases the loser names so category creation,
-- markdown import and MCP add_expense cannot recreate them.

-- Food -> Food & Drink
INSERT OR IGNORE INTO categories (user_id, name, kind, color, icon, sort_order, archived)
  SELECT user_id, 'Food & Drink', kind, color, icon, sort_order, 0 FROM categories WHERE name = 'Food';
UPDATE transactions SET category_id = (
  SELECT s.id FROM categories s JOIN categories l ON l.user_id = s.user_id
  WHERE l.id = transactions.category_id AND s.name = 'Food & Drink')
  WHERE category_id IN (SELECT id FROM categories WHERE name = 'Food');
UPDATE scheduled_transactions SET category_id = (
  SELECT s.id FROM categories s JOIN categories l ON l.user_id = s.user_id
  WHERE l.id = scheduled_transactions.category_id AND s.name = 'Food & Drink')
  WHERE category_id IN (SELECT id FROM categories WHERE name = 'Food');
DELETE FROM categories WHERE name = 'Food';

-- Grocery -> Groceries
INSERT OR IGNORE INTO categories (user_id, name, kind, color, icon, sort_order, archived)
  SELECT user_id, 'Groceries', kind, color, icon, sort_order, 0 FROM categories WHERE name = 'Grocery';
UPDATE transactions SET category_id = (
  SELECT s.id FROM categories s JOIN categories l ON l.user_id = s.user_id
  WHERE l.id = transactions.category_id AND s.name = 'Groceries')
  WHERE category_id IN (SELECT id FROM categories WHERE name = 'Grocery');
UPDATE scheduled_transactions SET category_id = (
  SELECT s.id FROM categories s JOIN categories l ON l.user_id = s.user_id
  WHERE l.id = scheduled_transactions.category_id AND s.name = 'Groceries')
  WHERE category_id IN (SELECT id FROM categories WHERE name = 'Grocery');
DELETE FROM categories WHERE name = 'Grocery';

-- Health -> Healthcare
INSERT OR IGNORE INTO categories (user_id, name, kind, color, icon, sort_order, archived)
  SELECT user_id, 'Healthcare', kind, color, icon, sort_order, 0 FROM categories WHERE name = 'Health';
UPDATE transactions SET category_id = (
  SELECT s.id FROM categories s JOIN categories l ON l.user_id = s.user_id
  WHERE l.id = transactions.category_id AND s.name = 'Healthcare')
  WHERE category_id IN (SELECT id FROM categories WHERE name = 'Health');
UPDATE scheduled_transactions SET category_id = (
  SELECT s.id FROM categories s JOIN categories l ON l.user_id = s.user_id
  WHERE l.id = scheduled_transactions.category_id AND s.name = 'Healthcare')
  WHERE category_id IN (SELECT id FROM categories WHERE name = 'Health');
DELETE FROM categories WHERE name = 'Health';

-- Housing -> Home
INSERT OR IGNORE INTO categories (user_id, name, kind, color, icon, sort_order, archived)
  SELECT user_id, 'Home', kind, color, icon, sort_order, 0 FROM categories WHERE name = 'Housing';
UPDATE transactions SET category_id = (
  SELECT s.id FROM categories s JOIN categories l ON l.user_id = s.user_id
  WHERE l.id = transactions.category_id AND s.name = 'Home')
  WHERE category_id IN (SELECT id FROM categories WHERE name = 'Housing');
UPDATE scheduled_transactions SET category_id = (
  SELECT s.id FROM categories s JOIN categories l ON l.user_id = s.user_id
  WHERE l.id = scheduled_transactions.category_id AND s.name = 'Home')
  WHERE category_id IN (SELECT id FROM categories WHERE name = 'Housing');
DELETE FROM categories WHERE name = 'Housing';

-- Family -> Family & Personal
INSERT OR IGNORE INTO categories (user_id, name, kind, color, icon, sort_order, archived)
  SELECT user_id, 'Family & Personal', kind, color, icon, sort_order, 0 FROM categories WHERE name = 'Family';
UPDATE transactions SET category_id = (
  SELECT s.id FROM categories s JOIN categories l ON l.user_id = s.user_id
  WHERE l.id = transactions.category_id AND s.name = 'Family & Personal')
  WHERE category_id IN (SELECT id FROM categories WHERE name = 'Family');
UPDATE scheduled_transactions SET category_id = (
  SELECT s.id FROM categories s JOIN categories l ON l.user_id = s.user_id
  WHERE l.id = scheduled_transactions.category_id AND s.name = 'Family & Personal')
  WHERE category_id IN (SELECT id FROM categories WHERE name = 'Family');
DELETE FROM categories WHERE name = 'Family';

-- One grid order for the surviving set (matches DEFAULT_CATEGORIES in
-- src/lib/api.js; imported categories previously sat at sort_order 0).
UPDATE categories SET sort_order = CASE name
  WHEN 'Food & Drink' THEN 10 WHEN 'Groceries' THEN 20
  WHEN 'Transport' THEN 30 WHEN 'Shopping' THEN 40
  WHEN 'Bills & Fees' THEN 50 WHEN 'Home' THEN 60
  WHEN 'Utilities' THEN 70 WHEN 'Healthcare' THEN 80
  WHEN 'Car' THEN 90 WHEN 'Education' THEN 100
  WHEN 'Entertainment' THEN 110 WHEN 'Sport & Hobbies' THEN 120
  WHEN 'Beauty' THEN 130 WHEN 'Gifts' THEN 140
  WHEN 'Family & Personal' THEN 150 WHEN 'Work' THEN 160
  WHEN 'Subscriptions' THEN 170 WHEN 'Travel' THEN 180
  WHEN 'Other' THEN 190 WHEN 'Salary' THEN 210
  WHEN 'Interest' THEN 220 WHEN 'Other Income' THEN 230
  WHEN 'Uncategorised' THEN 999 ELSE sort_order END
  WHERE name IN ('Food & Drink','Groceries','Transport','Shopping',
    'Bills & Fees','Home','Utilities','Healthcare','Car','Education',
    'Entertainment','Sport & Hobbies','Beauty','Gifts',
    'Family & Personal','Work','Subscriptions','Travel','Other',
    'Salary','Interest','Other Income','Uncategorised');
