import { describe, it, expect } from 'vitest';
import { authorizeAdvisorAccess } from '../advisorAffiliateAccess.js';

// Minimal in-memory Supabase stub: tables are row arrays, eq() filters AND together.
function createDb({ profiles = [], requests = [], affiliateAdvisor = {} } = {}) {
  const rowsOf = { profiles, adhesion_requests: requests };
  return {
    from(table) {
      const filters = [];
      const chain = {
        select: () => chain,
        eq: (col, val) => { filters.push([col, val]); return chain; },
        maybeSingle: async () => ({
          data: (rowsOf[table] ?? []).find((r) => filters.every(([c, v]) => r[c] === v)) ?? null,
          error: null,
        }),
      };
      return chain;
    },
    rpc: async (fn, args) => {
      if (fn !== 'advisor_for_affiliate') throw new Error(`unexpected rpc ${fn}`);
      return { data: affiliateAdvisor[args.p_affiliate_id] ?? null, error: null };
    },
  };
}

const base = {
  profiles: [
    { id: 'adv-1', role: 'advisor', is_active: true, promoter_code: 'PROMO1', supervisor_id: 'sup-1' },
    { id: 'adv-2', role: 'advisor', is_active: true, promoter_code: 'PROMO2', supervisor_id: 'sup-2' },
    { id: 'sup-1', role: 'supervisor', is_active: true, promoter_code: null, supervisor_id: null },
    { id: 'pat-1', role: 'patient', is_active: true, promoter_code: null, supervisor_id: null },
  ],
  requests: [{ id: 'req-1', promoter_id: 'PROMO1' }, { id: 'req-nobody', promoter_id: 'NOPE' }],
  affiliateAdvisor: { 'aff-1': 'adv-1' },
};

const run = (callerId, target, db = base) => authorizeAdvisorAccess({ supabaseAdmin: createDb(db) }, { callerId, ...target });

describe('authorizeAdvisorAccess', () => {
  it('lets the owning advisor reach an approved affiliate', async () => {
    expect(await run('adv-1', { profileId: 'aff-1' })).toEqual({ ok: true, advisorId: 'adv-1' });
  });

  it('lets the owning advisor reach an in-progress adhesion request', async () => {
    expect(await run('adv-1', { adhesionRequestId: 'req-1' })).toEqual({ ok: true, advisorId: 'adv-1' });
  });

  it('lets the supervisor of the owning advisor reach both kinds of target', async () => {
    expect(await run('sup-1', { profileId: 'aff-1' })).toEqual({ ok: true, advisorId: 'adv-1' });
    expect(await run('sup-1', { adhesionRequestId: 'req-1' })).toEqual({ ok: true, advisorId: 'adv-1' });
  });

  it('rejects another advisor with 403', async () => {
    const r = await run('adv-2', { profileId: 'aff-1' });
    expect(r.ok).toBe(false);
    expect(r.status).toBe(403);
    expect(r.body).toEqual({ ok: false, error: 'No tenés acceso a este afiliado.' });
  });

  it('rejects a supervisor that does not supervise the owning advisor', async () => {
    const db = { ...base, profiles: [...base.profiles, { id: 'sup-9', role: 'supervisor', is_active: true, supervisor_id: null }] };
    expect((await run('sup-9', { adhesionRequestId: 'req-1' }, db)).status).toBe(403);
  });

  it('rejects patients and unknown callers with 403', async () => {
    expect((await run('pat-1', { profileId: 'aff-1' })).status).toBe(403);
    expect((await run('ghost', { profileId: 'aff-1' })).status).toBe(403);
  });

  it('rejects a deactivated advisor with 403', async () => {
    const db = { ...base, profiles: base.profiles.map((p) => (p.id === 'adv-1' ? { ...p, is_active: false } : p)) };
    expect((await run('adv-1', { profileId: 'aff-1' }, db)).status).toBe(403);
  });

  it('rejects a target with no attributed advisor with 403', async () => {
    expect((await run('adv-1', { profileId: 'aff-orphan' })).status).toBe(403);
    expect((await run('adv-1', { adhesionRequestId: 'req-nobody' })).status).toBe(403);
  });

  it('returns 404 for an unknown adhesion request and 400 without a target', async () => {
    const missing = await run('adv-1', { adhesionRequestId: 'nope' });
    expect(missing.status).toBe(404);
    expect(missing.body.ok).toBe(false);
    expect((await run('adv-1', {})).status).toBe(400);
  });
});
