// Regression test for a regression report: typing "31+7.5" in
// the Add transaction amount did not work. parseFloat truncated it
// to 31, so the saved amount was silently wrong. Amount fields now
// evaluate simple arithmetic and reject anything unparseable.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  evaluateAmountExpression,
  amountExpressionToCents,
  isAmountExpression,
} from '../src/lib/amount-expression.js';

test('the reported case: 31+7.5 is 38.50', () => {
  assert.equal(evaluateAmountExpression('31+7.5'), 38.5);
  assert.equal(amountExpressionToCents('31+7.5'), 3850);
});

test('plain amounts still work', () => {
  assert.equal(amountExpressionToCents('38.50'), 3850);
  assert.equal(amountExpressionToCents('38'), 3800);
  assert.equal(amountExpressionToCents('.5'), 50);
  assert.equal(amountExpressionToCents('1,234.50'), 123450);
  assert.equal(amountExpressionToCents(' 12.30 '), 1230);
});

test('operators, precedence, parentheses, percent', () => {
  assert.equal(amountExpressionToCents('50-7.5'), 4250);
  assert.equal(amountExpressionToCents('12*3'), 3600);
  assert.equal(amountExpressionToCents('10/4'), 250);
  assert.equal(amountExpressionToCents('10+2*3'), 1600);
  assert.equal(amountExpressionToCents('(10+5)/3'), 500);
  assert.equal(amountExpressionToCents('12×3'), 3600);
  assert.equal(amountExpressionToCents('10÷4'), 250);
  assert.equal(amountExpressionToCents('200*10%'), 2000);
  assert.equal(amountExpressionToCents('31 + 7.5'), 3850);
  assert.equal(amountExpressionToCents('10/3'), 333);
});

test('invalid input is rejected, never truncated', () => {
  for (const bad of ['', ' ', '31+', '+', 'abc', '31+abc', '1/0', '(31+7', '31)', '31 7', '1.2.3', '--', '31++']) {
    assert.equal(evaluateAmountExpression(bad), null, JSON.stringify(bad));
    assert.equal(amountExpressionToCents(bad), null, JSON.stringify(bad));
  }
  assert.equal(evaluateAmountExpression(null), null);
  assert.equal(evaluateAmountExpression(38.5), null);
});

test('expression detection for the live preview', () => {
  assert.equal(isAmountExpression('31+7.5'), true);
  assert.equal(isAmountExpression('50-7.5'), true);
  assert.equal(isAmountExpression('12*3'), true);
  assert.equal(isAmountExpression('38.50'), false);
  assert.equal(isAmountExpression('-38.50'), false);
  assert.equal(isAmountExpression(''), false);
});

test('app form evaluates arithmetic instead of parseFloat', () => {
  const app = readFileSync(new URL('../src/pages/app.astro', import.meta.url), 'utf8');
  assert.match(app, /amountExpressionToCents/);
  assert.match(app, /tx-amount-preview/);
  assert.doesNotMatch(app, /parseFloat\(\$\('#tx-amount'\)/);
  assert.doesNotMatch(app, /parseFloat\(\$\('#sc-amount'\)/);
});
