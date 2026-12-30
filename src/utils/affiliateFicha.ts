/**
 * Affiliate ficha helpers (alta, antigüedad). Calendar days are always taken
 * in America/Argentina/Buenos_Aires so the UI never shifts with the browser zone.
 */

const AR_TZ = 'America/Argentina/Buenos_Aires';

const partsFormatter = new Intl.DateTimeFormat('en-US', {
  timeZone: AR_TZ,
  year: 'numeric',
  month: 'numeric',
  day: 'numeric',
});

interface Ymd { y: number; m: number; d: number }

function arParts(input: string | Date | null | undefined): Ymd | null {
  if (!input) return null;
  const date = input instanceof Date ? input : new Date(input);
  if (Number.isNaN(date.getTime())) return null;
  const parts = partsFormatter.formatToParts(date);
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value);
  return { y: get('year'), m: get('month'), d: get('day') };
}

/** `d/m/yyyy` in Buenos Aires time, or null for empty/invalid input. */
export function formatAltaDate(iso: string | null | undefined): string | null {
  const p = arParts(iso);
  return p ? `${p.d}/${p.m}/${p.y}` : null;
}

const dayNumber = (p: Ymd) => Date.UTC(p.y, p.m - 1, p.d) / 86_400_000;
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/**
 * Time since `alta`, by Buenos Aires calendar days: "N días" under a month,
 * "N meses" up to a year, then "N años [y M meses]". Future dates clamp to
 * "0 días". Returns null for empty/invalid input.
 */
export function computeTenure(alta: string | null | undefined, now: Date): string | null {
  const a = arParts(alta);
  const n = arParts(now);
  if (!a || !n) return null;

  let months = (n.y - a.y) * 12 + (n.m - a.m);
  if (n.d < a.d) months -= 1;

  if (months < 1) {
    const days = Math.max(0, dayNumber(n) - dayNumber(a));
    return plural(days, 'día', 'días');
  }
  const years = Math.floor(months / 12);
  const rest = months % 12;
  if (years === 0) return plural(months, 'mes', 'meses');
  const y = plural(years, 'año', 'años');
  return rest === 0 ? y : `${y} y ${plural(rest, 'mes', 'meses')}`;
}
