import { describe, it, expect } from 'vitest';
import { formatAltaDate, computeTenure } from '../affiliateFicha';

describe('formatAltaDate', () => {
  it('formats as d/m/yyyy without zero padding', () => {
    expect(formatAltaDate('2026-11-03T15:00:00Z')).toBe('3/11/2026');
    expect(formatAltaDate('2026-01-09T15:00:00Z')).toBe('9/1/2026');
  });
  it('uses Buenos Aires time, not UTC or the browser zone', () => {
    // 01:30 UTC on the 4th is 22:30 on the 3rd in Argentina (UTC-3)
    expect(formatAltaDate('2026-11-04T01:30:00Z')).toBe('3/11/2026');
    expect(formatAltaDate('2026-11-04T03:00:00Z')).toBe('4/11/2026');
  });
  it('returns null for empty or invalid input', () => {
    expect(formatAltaDate(null)).toBeNull();
    expect(formatAltaDate(undefined)).toBeNull();
    expect(formatAltaDate('nope')).toBeNull();
  });
});

describe('computeTenure', () => {
  const at = (alta: string, now: string) => computeTenure(alta, new Date(now));
  it('same day is 0 días', () => {
    expect(at('2026-01-10T15:00:00Z', '2026-01-10T20:00:00Z')).toBe('0 días');
  });
  it('1 day uses singular', () => {
    expect(at('2026-01-10T15:00:00Z', '2026-01-11T15:00:00Z')).toBe('1 día');
  });
  it('29, 30 and 31 days around a month boundary', () => {
    expect(at('2026-01-01T15:00:00Z', '2026-01-30T15:00:00Z')).toBe('29 días');
    expect(at('2026-01-01T15:00:00Z', '2026-01-31T15:00:00Z')).toBe('30 días');
    expect(at('2026-01-01T15:00:00Z', '2026-02-01T15:00:00Z')).toBe('1 mes');
    expect(at('2026-01-31T15:00:00Z', '2026-02-28T15:00:00Z')).toBe('28 días');
  });
  it('counts complete months', () => {
    expect(at('2026-01-15T15:00:00Z', '2026-03-14T15:00:00Z')).toBe('1 mes');
    expect(at('2026-01-15T15:00:00Z', '2026-03-15T15:00:00Z')).toBe('2 meses');
    expect(at('2026-01-15T15:00:00Z', '2026-12-14T15:00:00Z')).toBe('10 meses');
  });
  it('counts years and remaining months', () => {
    expect(at('2025-01-15T15:00:00Z', '2026-01-15T15:00:00Z')).toBe('1 año');
    expect(at('2025-01-15T15:00:00Z', '2026-02-15T15:00:00Z')).toBe('1 año y 1 mes');
    expect(at('2023-01-15T15:00:00Z', '2026-06-15T15:00:00Z')).toBe('3 años y 5 meses');
  });
  it('clamps a future alta date to 0 días', () => {
    expect(at('2026-05-10T15:00:00Z', '2026-01-10T15:00:00Z')).toBe('0 días');
  });
  it('uses the Buenos Aires calendar day', () => {
    // alta 22:30 ART on the 3rd (01:30Z on the 4th); now 00:30 ART on the 4th (03:30Z) -> 1 day
    expect(at('2026-11-04T01:30:00Z', '2026-11-04T03:30:00Z')).toBe('1 día');
  });
  it('returns null for empty or invalid input', () => {
    expect(computeTenure(null, new Date())).toBeNull();
    expect(computeTenure('nope', new Date())).toBeNull();
  });
});
