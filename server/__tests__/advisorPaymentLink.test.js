import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../adhesionPaymentLinkDelivery.js', () => ({
  sendAdhesionPaymentLink: vi.fn(),
  createAdhesionPaymentUrl: vi.fn(),
}));
vi.mock('../advisorAffiliateAccess.js', () => ({ authorizeAdvisorAccess: vi.fn() }));

import { sendAdhesionPaymentLink, createAdhesionPaymentUrl } from '../adhesionPaymentLinkDelivery.js';
import { authorizeAdvisorAccess } from '../advisorAffiliateAccess.js';
import { sendAdvisorPaymentLink } from '../advisorPaymentLink.js';

const inserts = [];
const rpcCalls = [];

function createDb({ request = { id: 'adh-1' }, authorized = null, insertError = null, requestError = null, subscriptionError = null, rpcResult = { data: 'granted', error: null } } = {}) {
  return {
    rpc: async (name, args) => { rpcCalls.push({ name, args }); return rpcResult; },
    from(table) {
      const chain = {
        select: () => chain,
        eq: () => chain,
        or: () => chain,
        in: () => chain,
        order: () => chain,
        limit: () => chain,
        maybeSingle: async () => (table === 'adhesion_requests'
          ? { data: request, error: requestError }
          : { data: authorized, error: subscriptionError }),
        insert: async (row) => { inserts.push({ table, row }); return { error: insertError }; },
      };
      return chain;
    },
  };
}

const ctx = (db) => ({ supabaseAdmin: createDb(db), mpFetch: vi.fn() });

describe('sendAdvisorPaymentLink', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    inserts.length = 0;
    rpcCalls.length = 0;
    authorizeAdvisorAccess.mockResolvedValue({ ok: true, advisorId: 'adv-1' });
    sendAdhesionPaymentLink.mockResolvedValue({ status: 200, body: { ok: true, status: 'sent' } });
    createAdhesionPaymentUrl.mockResolvedValue({ status: 200, body: { ok: true }, paymentUrl: 'https://mp.test/pay' });
  });

  it('rejects an unknown channel with 400 before touching anything', async () => {
    const r = await sendAdvisorPaymentLink(ctx(), { callerId: 'adv-1', profileId: 'p1', channel: 'sms' });
    expect(r.status).toBe(400);
    expect(authorizeAdvisorAccess).not.toHaveBeenCalled();
    expect(inserts).toEqual([]);
  });

  it('returns the guard failure untouched and sends and audits nothing', async () => {
    const denied = { ok: false, status: 403, body: { ok: false, error: 'No tenés acceso a este afiliado.' } };
    authorizeAdvisorAccess.mockResolvedValue(denied);
    const r = await sendAdvisorPaymentLink(ctx(), { callerId: 'adv-2', profileId: 'p1', channel: 'whatsapp' });
    expect(r).toEqual({ status: 403, body: denied.body });
    expect(sendAdhesionPaymentLink).not.toHaveBeenCalled();
    expect(inserts).toEqual([]);
  });

  it('sends the link of the request that approved the affiliate and audits it', async () => {
    const r = await sendAdvisorPaymentLink(ctx(), { callerId: 'adv-1', profileId: 'p1', channel: 'whatsapp' });
    expect(r).toEqual({ status: 200, body: { ok: true, status: 'sent' } });
    expect(sendAdhesionPaymentLink).toHaveBeenCalledWith(expect.anything(), { adhesionRequestId: 'adh-1', channel: 'whatsapp' });
    expect(inserts).toEqual([{
      table: 'payment_link_dispatches',
      row: { actor_id: 'adv-1', profile_id: 'p1', adhesion_request_id: 'adh-1', channel: 'whatsapp', delivered: true },
    }]);
  });

  it('sends an in-progress adhesion request directly', async () => {
    const r = await sendAdvisorPaymentLink(ctx(), { callerId: 'adv-1', adhesionRequestId: 'adh-9', channel: 'email' });
    expect(r.status).toBe(200);
    expect(sendAdhesionPaymentLink).toHaveBeenCalledWith(expect.anything(), { adhesionRequestId: 'adh-9', channel: 'email' });
    expect(inserts[0].row).toMatchObject({ actor_id: 'adv-1', profile_id: null, adhesion_request_id: 'adh-9', channel: 'email' });
  });

  it('copy returns the payment url without sending anything', async () => {
    const r = await sendAdvisorPaymentLink(ctx(), { callerId: 'adv-1', adhesionRequestId: 'adh-9', channel: 'copy' });
    expect(r).toEqual({ status: 200, body: { ok: true, paymentUrl: 'https://mp.test/pay' } });
    expect(sendAdhesionPaymentLink).not.toHaveBeenCalled();
    expect(inserts[0].row).toMatchObject({ channel: 'copy', delivered: true });
  });

  it('audits a failed delivery as not delivered and returns the failure', async () => {
    sendAdhesionPaymentLink.mockResolvedValue({ status: 502, body: { ok: false, status: 'failed', error: 'x' } });
    const r = await sendAdvisorPaymentLink(ctx(), { callerId: 'adv-1', profileId: 'p1', channel: 'email' });
    expect(r.status).toBe(502);
    expect(inserts[0].row.delivered).toBe(false);
  });

  it('returns 404 when the approved affiliate has no adhesion request', async () => {
    const r = await sendAdvisorPaymentLink(ctx({ request: null }), { callerId: 'adv-1', profileId: 'p1', channel: 'email' });
    expect(r.status).toBe(404);
    expect(sendAdhesionPaymentLink).not.toHaveBeenCalled();
    expect(inserts).toEqual([]);
  });

  it('returns 409 when the débito automático is already active, for every channel', async () => {
    for (const channel of ['whatsapp', 'email', 'copy']) {
      const r = await sendAdvisorPaymentLink(ctx({ authorized: { status: 'authorized' } }), { callerId: 'adv-1', profileId: 'p1', channel });
      expect(r.status).toBe(409);
      expect(r.body.error).toMatch(/ya tiene/i);
    }
    expect(sendAdhesionPaymentLink).not.toHaveBeenCalled();
    expect(createAdhesionPaymentUrl).not.toHaveBeenCalled();
    expect(inserts).toEqual([]);
  });

  it('does not fail the send when the audit insert fails', async () => {
    const r = await sendAdvisorPaymentLink(ctx({ insertError: { message: 'db down' } }), { callerId: 'adv-1', profileId: 'p1', channel: 'whatsapp' });
    expect(r.status).toBe(200);
  });

  it('fails closed with 500 when the active-debit check errors, sending and auditing nothing', async () => {
    const r = await sendAdvisorPaymentLink(ctx({ subscriptionError: { message: 'db down' } }), { callerId: 'adv-1', profileId: 'p1', channel: 'whatsapp' });
    expect(r.status).toBe(500);
    expect(r.body.ok).toBe(false);
    expect(sendAdhesionPaymentLink).not.toHaveBeenCalled();
    expect(inserts).toEqual([]);
  });

  it('returns 500, not a misleading 404, when the adhesion request lookup errors', async () => {
    const r = await sendAdvisorPaymentLink(ctx({ request: null, requestError: { message: 'db down' } }), { callerId: 'adv-1', profileId: 'p1', channel: 'email' });
    expect(r.status).toBe(500);
    expect(sendAdhesionPaymentLink).not.toHaveBeenCalled();
  });

  describe('applyDiscount', () => {
    const run = (db, extra = {}) => sendAdvisorPaymentLink(ctx(db), { callerId: 'adv-1', profileId: 'p1', channel: 'whatsapp', ...extra });

    it('does not call the RPC and keeps the flow when applyDiscount is undefined', async () => {
      const r = await run();
      expect(r.status).toBe(200);
      expect(rpcCalls).toEqual([]);
      expect(sendAdhesionPaymentLink).toHaveBeenCalledTimes(1);
    });

    it('rejects a non-boolean applyDiscount with 400 before anything else', async () => {
      for (const bad of ['true', 1, null, {}]) {
        const r = await run(undefined, { applyDiscount: bad });
        expect(r).toEqual({ status: 400, body: { ok: false, error: 'El campo applyDiscount debe ser verdadero o falso.' } });
      }
      expect(rpcCalls).toEqual([]);
      expect(authorizeAdvisorAccess).not.toHaveBeenCalled();
      expect(sendAdhesionPaymentLink).not.toHaveBeenCalled();
    });

    it.each([true, false])('calls set_price_discount with the resolved request id and the caller (apply=%s), then sends', async (apply) => {
      const r = await run(undefined, { applyDiscount: apply });
      expect(r.status).toBe(200);
      expect(rpcCalls).toEqual([{ name: 'set_price_discount', args: { p_request_id: 'adh-1', p_apply: apply, p_granted_by: 'adv-1' } }]);
      expect(sendAdhesionPaymentLink).toHaveBeenCalledWith(expect.anything(), { adhesionRequestId: 'adh-1', channel: 'whatsapp' });
    });

    it('uses the adhesion request id directly for in-progress requests', async () => {
      await sendAdvisorPaymentLink(ctx(), { callerId: 'adv-1', adhesionRequestId: 'adh-9', channel: 'copy', applyDiscount: true });
      expect(rpcCalls[0].args.p_request_id).toBe('adh-9');
    });

    it.each(['granted', 'already_granted', 'revoked', 'not_granted'])('continues the flow on %s', async (outcome) => {
      const r = await run({ rpcResult: { data: outcome, error: null } }, { applyDiscount: true });
      expect(r.status).toBe(200);
      expect(sendAdhesionPaymentLink).toHaveBeenCalled();
    });

    it.each([
      ['already_subscribed', 409, 'El afiliado ya tiene una suscripcion activa: no se puede modificar el descuento.'],
      ['no_discount_available', 400, 'Este plan no admite descuento.'],
      ['forbidden', 403, 'No tenés acceso a este afiliado.'],
      ['not_found', 404, 'No se encontro la solicitud de adhesion.'],
    ])('maps %s to %i and sends/audits nothing', async (outcome, status, error) => {
      const r = await run({ rpcResult: { data: outcome, error: null } }, { applyDiscount: true });
      expect(r).toEqual({ status, body: { ok: false, error } });
      expect(sendAdhesionPaymentLink).not.toHaveBeenCalled();
      expect(createAdhesionPaymentUrl).not.toHaveBeenCalled();
      expect(inserts).toEqual([]);
    });

    it('returns 500 on an RPC error and sends nothing', async () => {
      const err = vi.spyOn(console, 'error').mockImplementation(() => {});
      const r = await run({ rpcResult: { data: null, error: { message: 'db down' } } }, { applyDiscount: true });
      expect(r).toEqual({ status: 500, body: { ok: false, error: 'Error interno del servidor.' } });
      expect(sendAdhesionPaymentLink).not.toHaveBeenCalled();
      err.mockRestore();
    });

    it('treats an unknown outcome as 500 (fail closed)', async () => {
      const err = vi.spyOn(console, 'error').mockImplementation(() => {});
      const r = await run({ rpcResult: { data: 'weird', error: null } }, { applyDiscount: true });
      expect(r.status).toBe(500);
      expect(sendAdhesionPaymentLink).not.toHaveBeenCalled();
      err.mockRestore();
    });
  });

  it('audits a throwing delivery as not delivered and returns 500', async () => {
    sendAdhesionPaymentLink.mockRejectedValue(new Error('boom'));
    const r = await sendAdvisorPaymentLink(ctx(), { callerId: 'adv-1', profileId: 'p1', channel: 'whatsapp' });
    expect(r.status).toBe(500);
    expect(r.body.ok).toBe(false);
    expect(inserts).toHaveLength(1);
    expect(inserts[0].row).toMatchObject({ actor_id: 'adv-1', channel: 'whatsapp', delivered: false });
  });
});
