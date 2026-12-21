const BASE = 'http://return-path.invalid';

/**
 * Validates a post-login return target. Returns the path (pathname + search +
 * hash) only if it is an internal, same-origin path; otherwise null.
 * Never returns /login or /auth routes (avoids redirect loops).
 */
export function safeReturnPath(value: unknown): string | null {
  if (typeof value !== 'string' || value.length === 0) return null;
  if (!value.startsWith('/') || value.startsWith('//')) return null;
  if (value.includes(String.fromCharCode(92))) return null;
  if (/[\u0000-\u0020\u007f]/.test(value)) return null;

  let parsed: URL;
  try {
    parsed = new URL(value, BASE);
  } catch {
    return null;
  }
  if (parsed.origin !== BASE) return null;

  const path = parsed.pathname.toLowerCase();
  if (/^\/(login|auth)(\/|$)/.test(path)) return null;

  return value;
}
