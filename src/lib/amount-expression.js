// Amount fields accept simple arithmetic, the way calculator keypads
// does: "31+7.5" is 38.50, "(10+5)/3" is 5, "12*3" is 36.
// It was reported that "31+7.5" did not work: the form used
// parseFloat, which silently truncated the expression to 31.
//
// Grammar (no eval, nothing else is accepted):
//   expr   := term (('+' | '-') term)*
//   term   := factor (('*' | '/' | '×' | '÷') factor)*
//   factor := ('+' | '-') factor | postfix
//   postfix:= primary ('%')*
//   primary:= number | '(' expr ')'
// Numbers may carry thousands commas ("1,234.50"). A trailing '%'
// divides by 100, so "50+10%" is 50.10 and "200*10%" is 20.
// Returns null for anything unparseable, empty, or non-finite
// (including division by zero), so callers can show an error
// instead of saving a truncated amount.

export function evaluateAmountExpression(input) {
  if (typeof input !== 'string') return null;
  const s = input.trim();
  if (!s) return null;
  let i = 0;

  function skipSpaces() {
    while (i < s.length && /\s/.test(s[i])) i++;
  }

  function parseExpr() {
    let value = parseTerm();
    if (value === null) return null;
    for (;;) {
      skipSpaces();
      const op = s[i];
      if (op !== '+' && op !== '-') return value;
      i++;
      const rhs = parseTerm();
      if (rhs === null) return null;
      value = op === '+' ? value + rhs : value - rhs;
    }
  }

  function parseTerm() {
    let value = parseFactor();
    if (value === null) return null;
    for (;;) {
      skipSpaces();
      const op = s[i];
      if (op !== '*' && op !== '/' && op !== '×' && op !== '÷') return value;
      i++;
      const rhs = parseFactor();
      if (rhs === null) return null;
      if (op === '*' || op === '×') value *= rhs;
      else {
        if (rhs === 0) return null;
        value /= rhs;
      }
    }
  }

  function parseFactor() {
    skipSpaces();
    if (s[i] === '+') { i++; return parseFactor(); }
    if (s[i] === '-') {
      i++;
      const value = parseFactor();
      return value === null ? null : -value;
    }
    return parsePostfix();
  }

  function parsePostfix() {
    let value = parsePrimary();
    if (value === null) return null;
    for (;;) {
      skipSpaces();
      if (s[i] !== '%') return value;
      i++;
      value /= 100;
    }
  }

  function parsePrimary() {
    skipSpaces();
    if (s[i] === '(') {
      i++;
      const value = parseExpr();
      if (value === null) return null;
      skipSpaces();
      if (s[i] !== ')') return null;
      i++;
      return value;
    }
    const match = /^(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d*)?|^\.\d+/.exec(s.slice(i));
    if (!match) return null;
    i += match[0].length;
    return Number(match[0].replace(/,/g, ''));
  }

  const value = parseExpr();
  if (value === null) return null;
  skipSpaces();
  if (i !== s.length) return null;
  return Number.isFinite(value) ? value : null;
}

/** Expression (or plain amount) to integer cents, or null if invalid. */
export function amountExpressionToCents(input) {
  const value = evaluateAmountExpression(input);
  return value === null ? null : Math.round(value * 100);
}

/** True when the text uses an operator, so a "= total" preview helps. */
export function isAmountExpression(input) {
  return typeof input === 'string' && /[+*/×÷%]/.test(input.replace(/^\s*[+-]/, ''))
    || (typeof input === 'string' && /\d\s*-\s*\d/.test(input));
}
