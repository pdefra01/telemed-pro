import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

// The handler is unit-tested on its own; this guards that server.js actually registers the route
// behind requireAuth + requireAdmin (a missing registration made the admin button receive HTML).
describe('server.js wiring of POST /api/admin/debit-alert-test', () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const source = readFileSync(join(here, '..', '..', 'server.js'), 'utf8');

  it('registers the route with requireAuth and requireAdmin', () => {
    expect(source).toMatch(/app\.post\(\s*'\/api\/admin\/debit-alert-test'\s*,\s*requireAuth\s*,\s*requireAdmin\s*,\s*debitAlertTestHandler\(/);
  });
});
