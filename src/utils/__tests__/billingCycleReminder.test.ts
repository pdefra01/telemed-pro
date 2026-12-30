import { describe, it, expect } from 'vitest';
import { firstBusinessDayOfMonth, shouldShowCycleReminder, billingCyclePeriod } from '../billingCycleReminder';

describe('firstBusinessDayOfMonth (year, month 1-12)', () => {
  it('is the 1st when the month starts on a weekday (Jan 1 is not a holiday here)', () => {
    expect(firstBusinessDayOfMonth(2026, 1)).toBe(1); // Thursday
    expect(firstBusinessDayOfMonth(2027, 1)).toBe(1); // Friday
    expect(firstBusinessDayOfMonth(2026, 6)).toBe(1); // Monday
  });
  it('skips to Monday the 3rd when the month starts on Saturday', () => {
    expect(firstBusinessDayOfMonth(2026, 8)).toBe(3);
  });
  it('skips to Monday the 2nd when the month starts on Sunday', () => {
    expect(firstBusinessDayOfMonth(2026, 2)).toBe(2);
  });
});

describe('billingCyclePeriod', () => {
  it('is the UTC month, the same rule as the cycle button', () => {
    expect(billingCyclePeriod(new Date('2027-05-01T01:00:00Z'))).toBe('2027-05');
    expect(billingCyclePeriod(new Date('2027-04-30T23:59:00Z'))).toBe('2027-04');
  });
});

describe('shouldShowCycleReminder', () => {
  const at = (iso: string, hasRunForPeriod = false) => shouldShowCycleReminder({ now: new Date(iso), hasRunForPeriod });

  it('shows on a business day with no recorded run', () => {
    expect(at('2026-12-02T15:00:00Z')).toBe(true); // Wed
  });
  it('hides when the period already has a recorded run', () => {
    expect(at('2026-12-02T15:00:00Z', true)).toBe(false);
  });
  it('hides on Saturday and Sunday', () => {
    expect(at('2026-12-05T15:00:00Z')).toBe(false);
    expect(at('2026-12-06T15:00:00Z')).toBe(false);
  });
  it('hides before the first business day of the month', () => {
    // Aug 2026 starts on Saturday: Fri Jul 31 is last month, Sat/Sun Aug 1-2 are weekend
    expect(at('2026-08-01T15:00:00Z')).toBe(false);
    expect(at('2026-08-02T15:00:00Z')).toBe(false);
    expect(at('2026-08-03T15:00:00Z')).toBe(true); // Monday, first business day
  });
  it('shows on the first business day when the month starts on a weekday (Jan 1)', () => {
    expect(at('2027-01-01T15:00:00Z')).toBe(true);
  });
  it('uses the Argentina calendar day: Mon 00:30 UTC is still Sunday in Argentina', () => {
    expect(at('2026-12-07T00:30:00Z')).toBe(false); // Sun 21:30 AR
    expect(at('2026-12-07T03:00:00Z')).toBe(true); // Mon 00:00 AR
  });
  it('hides at the UTC month boundary when Argentina is still in the previous month', () => {
    // Fri 2027-04-30 22:00 AR = 2027-05-01 01:00 UTC: UTC period is 2027-05, Argentina day is still April
    expect(at('2027-05-01T01:00:00Z')).toBe(false);
  });
  it('hides on Saturday Argentina evening that is already Sunday UTC', () => {
    expect(at('2026-12-06T01:00:00Z')).toBe(false); // Sat 22:00 AR
  });
});
