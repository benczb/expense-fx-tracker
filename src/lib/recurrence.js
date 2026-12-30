// Recurrence math for scheduled transactions.
// Dates are plain calendar dates as 'YYYY-MM-DD' strings (no time zone),
// matching how the app stores transaction dates. All arithmetic is done
// in UTC so DST can never shift a due date.

const FREQUENCIES = ['daily', 'weekly', 'monthly', 'yearly'];

export function isValidFrequency(f) {
  return FREQUENCIES.includes(f);
}

export function parseDate(dateStr) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateStr || ''));
  if (!m) throw new Error(`Invalid date (expected YYYY-MM-DD): ${dateStr}`);
  const [, y, mo, d] = m.map(Number);
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) {
    throw new Error(`Invalid calendar date: ${dateStr}`);
  }
  return { y, m: mo, d };
}

export function formatDate(y, m, d) {
  return `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

function daysInMonth(y, m) {
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

function addDays(dateStr, days) {
  const { y, m, d } = parseDate(dateStr);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return formatDate(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate());
}

/**
 * Advance a due date by one recurrence step.
 *
 * Monthly/yearly steps clamp to the end of a short month, but the
 * original anchor day is preserved so the schedule recovers afterwards:
 *   monthly anchored on the 31st: Jan 31 -> Feb 28 -> Mar 31 -> Apr 30
 *   yearly anchored on Feb 29:    2024-02-29 -> 2025-02-28 -> 2028-02-29
 * Pass anchorDay (stored on the scheduled row) to get that behaviour;
 * without it, the day of `dateStr` is used as the anchor.
 */
export function advanceNextDue(dateStr, frequency, interval = 1, anchorDay = null) {
  if (!isValidFrequency(frequency)) throw new Error(`Invalid frequency: ${frequency}`);
  const step = Math.max(1, Math.floor(Number(interval) || 1));
  const { y, m, d } = parseDate(dateStr);
  const anchor = anchorDay ? Math.min(31, Math.max(1, Math.floor(anchorDay))) : d;

  switch (frequency) {
    case 'daily':
      return addDays(dateStr, step);
    case 'weekly':
      return addDays(dateStr, step * 7);
    case 'monthly': {
      const totalMonths = (y * 12 + (m - 1)) + step;
      const ny = Math.floor(totalMonths / 12);
      const nm = (totalMonths % 12) + 1;
      return formatDate(ny, nm, Math.min(anchor, daysInMonth(ny, nm)));
    }
    case 'yearly': {
      const ny = y + step;
      return formatDate(ny, m, Math.min(anchor, daysInMonth(ny, m)));
    }
  }
}

/**
 * List every occurrence due on or before `todayStr`, starting at
 * `nextDueStr`, honouring end_date. Returns { due: [...dates], nextDue }
 * where nextDue is the first occurrence after today (or null when the
 * schedule has ended). Capped to avoid a runaway loop on bad data.
 */
export function collectDueOccurrences(nextDueStr, frequency, interval, anchorDay, endDateStr, todayStr, cap = 366) {
  const due = [];
  let cursor = nextDueStr;
  while (cursor && cursor <= todayStr && due.length < cap) {
    if (endDateStr && cursor > endDateStr) return { due, nextDue: null };
    due.push(cursor);
    cursor = advanceNextDue(cursor, frequency, interval, anchorDay);
  }
  if (endDateStr && cursor > endDateStr) return { due, nextDue: null };
  return { due, nextDue: cursor };
}

/** Today's calendar date in Asia/Singapore, as YYYY-MM-DD. */
export function todayInSingapore(now = new Date()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Singapore', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(now);
}
