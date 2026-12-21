import { describe, it, expect } from 'vitest';
import { safeReturnPath } from '../safeReturnPath';

describe('safeReturnPath', () => {
  it('accepts internal paths and keeps query and hash', () => {
    expect(safeReturnPath('/payments')).toBe('/payments');
    expect(safeReturnPath('/payments?plan=1&x=2#top')).toBe('/payments?plan=1&x=2#top');
    expect(safeReturnPath('/a/b/c')).toBe('/a/b/c');
  });

  it.each([
    '//evil.com',
    '///evil.com',
    '/\\evil.com',
    '\\evil.com',
    '\\\\evil.com',
    'https://evil.com',
    'http://evil.com/x',
    'javascript:alert(1)',
    'payments',
    '/ok\\evil',
    '/\t/evil.com',
    '/\n/evil.com',
    ' //evil.com',
  ])('rejects %j', (value) => {
    expect(safeReturnPath(value)).toBeNull();
  });

  it.each(['/login', '/login?x=1', '/login/', '/LOGIN', '/auth', '/auth/callback', '/auth?x=1#y'])(
    'rejects auth loop target %s',
    (value) => {
      expect(safeReturnPath(value)).toBeNull();
    }
  );

  it('does not reject paths that merely start with the same letters', () => {
    expect(safeReturnPath('/loginhelp')).toBe('/loginhelp');
    expect(safeReturnPath('/authors')).toBe('/authors');
  });

  it('returns null for empty, undefined, null and non-strings', () => {
    expect(safeReturnPath('')).toBeNull();
    expect(safeReturnPath(undefined)).toBeNull();
    expect(safeReturnPath(null)).toBeNull();
    expect(safeReturnPath(42)).toBeNull();
    expect(safeReturnPath({})).toBeNull();
  });
});
