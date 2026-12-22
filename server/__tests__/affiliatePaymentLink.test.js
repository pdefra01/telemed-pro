import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../adhesionPaymentLinkDelivery.js', () => ({
  sendAdhesionPaymentLink: vi.fn(),
}));

import { sendAdhesionPaymentLink } from '../adhesionPaymentLinkDelivery.js';
import { sendAffiliatePaymentLink } from '../affiliatePaymentLink.js';

const guardFilters = [];
const rpcCalls = [];

function createSupabaseStub({ request = { id: 'adh-1' }, authorized = null, rpcResult = { data: 'granted', error: null } } = {}) {
  const rpc = async (name, args) => { rpcCalls.push({ name, args }); return rpcResult; };
  const from = (table) => {
    const chain = {
      select: () => chain,
      eq: () => chain,
      or: (filter) => { guardFilters.push({ or: filter }); return chain; },
      in: (_col, statuses) => { guardFilters.push({ statuses }); return chain; },
      order: () => chain,
      limit: () => chain,
      maybeSingle: async () => ({
        data: table === 'adhesion_requests' ? request : authorized,
        error: null,
      }),
    };
    return chain;
  };
  return { from, rpc };
}

const ctx = (db) => ({ supabaseAdmin: createSupabaseStub(db), mpFetch: vi.fn() });

describe('sendAffiliatePaymentLink', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    guardFilters.length = 0;
    rpcCalls.length = 0;
    sendAdhesionPaymentLink.mockResolvedValue({ status: 200, body: { ok: true, status: 'sent' } });
  });

  it('sends the link of the request that approved this affiliate', async () => {
    const result = await sendAffiliatePaymentLink(ctx(), { profileId: 'p1', channel: 'whatsapp' });
    expect(result).toEqual({ status: 200, body: { ok: true, status: 'sent' } });
    expect(sendAdhesionPaymentLink).toHaveBeenCalledWith(
      expect.objectContaining({ mpFetch: expect.any(Function) }),
      { adhesionRequestId: 'adh-1', channel: 'whatsapp' }
    );
  });

  it('returns 404 when the affiliate has no adhesion request', async () => {
    const result = await sendAffiliatePaymentLink(ctx({ request: null }), { profileId: 'p1', channel: 'email' });
    expect(result.status).toBe(404);
    expect(result.body.ok).toBe(false);
    expect(sendAdhesionPaymentLink).not.toHaveBeenCalled();
  });

  it('returns 409 when the débito automático is already authorized', async () => {
    const result = await sendAffiliatePaymentLink(ctx({ authorized: { status: 'authorized' } }), { profileId: 'p1', channel: 'email' });
    expect(result.status).toBe(409);
    expect(result.body.error).toMatch(/ya tiene/i);
    expect(sendAdhesionPaymentLink).not.toHaveBeenCalled();
  });

  it('looks for an active subscription by profile (in-app enrollment) or by request, including payment_failed', async () => {
    await sendAffiliatePaymentLink(ctx(), { profileId: 'p1', channel: 'email' });
    expect(guardFilters).toContainEqual({ or: 'profile_id.eq.p1,adhesion_request_id.eq.adh-1' });
    expect(guardFilters).toContainEqual({ statuses: ['authorized', 'payment_failed'] });
  });

  describe('applyDiscount', () => {
    const run = (db, extra = {}) => sendAffiliatePaymentLink(ctx(db), { profileId: 'p1', channel: 'email', callerId: 'admin-1', ...extra });

    it('does not call the RPC when applyDiscount is undefined', async () => {
      const r = await run();
      expect(r.status).toBe(200);
      expect(rpcCalls).toEqual([]);
    });

    it('rejects a non-boolean applyDiscount with 400', async () => {
      for (const bad of ['true', 1, null]) {
        const r = await run(undefined, { applyDiscount: bad });
        expect(r).toEqual({ status: 400, body: { ok: false, error: 'El campo applyDiscount debe ser verdadero o falso.' } });
      }
      expect(rpcCalls).toEqual([]);
      expect(sendAdhesionPaymentLink).not.toHaveBeenCalled();
    });

    it.each([true, false])('grants/revokes for the affiliate request with the admin as grantor (apply=%s), then sends', async (apply) => {
      const r = await run(undefined, { applyDiscount: apply });
      expect(r.status).toBe(200);
      expect(rpcCalls).toEqual([{ name: 'set_price_discount', args: { p_request_id: 'adh-1', p_apply: apply, p_granted_by: 'admin-1' } }]);
      expect(sendAdhesionPaymentLink).toHaveBeenCalled();
    });

    it.each(['already_granted', 'revoked', 'not_granted'])('continues on %s', async (outcome) => {
      const r = await run({ rpcResult: { data: outcome, error: null } }, { applyDiscount: true });
      expect(r.status).toBe(200);
    });

    it.each([
      ['already_subscribed', 409, 'El afiliado ya tiene una suscripcion activa: no se puede modificar el descuento.'],
      ['no_discount_available', 400, 'Este plan no admite descuento.'],
      ['forbidden', 403, 'No tenés acceso a este afiliado.'],
      ['not_found', 404, 'No se encontro la solicitud de adhesion.'],
    ])('maps %s to %i and sends nothing', async (outcome, status, error) => {
      const r = await run({ rpcResult: { data: outcome, error: null } }, { applyDiscount: true });
      expect(r).toEqual({ status, body: { ok: false, error } });
      expect(sendAdhesionPaymentLink).not.toHaveBeenCalled();
    });

    it('returns 500 on an RPC error and sends nothing', async () => {
      const err = vi.spyOn(console, 'error').mockImplementation(() => {});
      const r = await run({ rpcResult: { data: null, error: { message: 'x' } } }, { applyDiscount: false });
      expect(r).toEqual({ status: 500, body: { ok: false, error: 'Error interno del servidor.' } });
      expect(sendAdhesionPaymentLink).not.toHaveBeenCalled();
      err.mockRestore();
    });
  });

  it('returns 400 when the profile id is missing', async () => {
    const result = await sendAffiliatePaymentLink(ctx(), { channel: 'email' });
    expect(result.status).toBe(400);
    expect(sendAdhesionPaymentLink).not.toHaveBeenCalled();
  });
});
