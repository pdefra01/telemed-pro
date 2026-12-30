const AR_TZ = 'America/Argentina/Buenos_Aires';

/** Period (YYYY-MM) the monthly cycle bills: the UTC month, same rule as the OCCBilling button. */
export function billingCyclePeriod(now: Date): string {
  return now.toISOString().substring(0, 7);
}

/** Calendar date of `now` in Argentina: year, month (1-12), day, weekday (0=Sun..6=Sat). */
function argentinaDate(now: Date): { year: number; month: number; day: number; weekday: number } {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: AR_TZ, year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(now);
  const get = (type: string) => Number(parts.find(p => p.type === type)?.value);
  const year = get('year');
  const month = get('month');
  const day = get('day');
  return { year, month, day, weekday: new Date(Date.UTC(year, month - 1, day)).getUTCDay() };
}

/** First Monday-Friday day (1-based) of a month (month 1-12). No holiday table. */
export function firstBusinessDayOfMonth(year: number, month: number): number {
  const weekday = new Date(Date.UTC(year, month - 1, 1)).getUTCDay();
  if (weekday === 6) return 3;
  if (weekday === 0) return 2;
  return 1;
}

/**
 * The reminder shows when the cycle period (UTC month) has no recorded run and today
 * (Argentina calendar) is a business day on or after the first business day of the
 * Argentina month. It also requires the Argentina month to be the cycle period, so
 * the last evening of a month (already next month in UTC) never reminds early.
 */
export function shouldShowCycleReminder({ now, hasRunForPeriod }: { now: Date; hasRunForPeriod: boolean }): boolean {
  if (hasRunForPeriod) return false;
  const ar = argentinaDate(now);
  const arPeriod = `${ar.year}-${String(ar.month).padStart(2, '0')}`;
  if (arPeriod !== billingCyclePeriod(now)) return false;
  if (ar.weekday === 0 || ar.weekday === 6) return false;
  return ar.day >= firstBusinessDayOfMonth(ar.year, ar.month);
}
