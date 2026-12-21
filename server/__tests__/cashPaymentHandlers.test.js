import { describe, it, expect, vi } from 'vitest';
import { createInvoiceCashTicket, createAdhesionCashTicket } from '../cashPaymentHandlers.js';

const PLANS = [
  { id: 'p-fam', name: 'Familiar', plan_kind: 'familiar', payment_option: 'standard', paid_months: 1, is_offered: true, monthly_cost: 49999 },
  { id: 'p-ind', name: 'Individual', plan_kind: 'individual', payment_option: 'standard', paid_months: 1, is_offered: true, is_default: true, monthly_cost: 14999 },
  { id: 'p-card', name: 'Familiar Tarjeta', plan_kind: 'familiar', payment_option: 'card_debit', paid_months: 1, is_offered: true, monthly_cost: 39999 },
];

const EXPIRES = '2026-12-01T12:00:00.000Z';

/**
 * Chainable DB stub with per-RPC canned results. `rpc` records every call;
 * `writes` records inserts/updates so tests can prove nothing was written.
 */
function createDb({ invoice = null, request = null, rpcResults = {} } = {}) {
  const writes = [];
  const from = (table) => {
    const filters = { eq: {} };
    const rows = () => {
      if (table === 'plans') return PLANS.filter((p) => Object.entries(filters.eq).every(([c, v]) => p[c] === v));
      if (table === 'invoices') return invoice ? [invoice] : [];
      if (table === 'adhesion_requests') return request ? [request] : [];
      return [];
    };
    const b = {
      select: () => b,
      eq: (c, v) => { filters.eq[c] = v; return b; },
      is: () => b,
      limit: () => b,
      insert: (p) => { writes.push({ table, op: 'insert', p }); return b; },
      update: (p) => { writes.push({ table, op: 'update', p }); return b; },
      maybeSingle: async () => ({ data: rows()[0] ?? null, error: null }),
      single: async () => {
        const r = rows()[0] ?? null;
        return { data: r, error: r ? null : { message: 'not found' } };
      },
    };
    return b;
  };
  const rpc = vi.fn(async (name) => (Object.prototype.hasOwnProperty.call(rpcResults, name) ? rpcResults[name] : { data: null, error: null }));
  return { from, rpc, writes };
}

const reserved = { data: { claim: 'reserved', attempt_id: 'att-1', status: 'reserved', expires_at: EXPIRES }, error: null };
const recordOk = { data: { updated: true }, error: null };
const mpTicket = { id: 777, status: 'pending', transaction_details: { external_resource_url: 'https://mp/ticket/777', payment_method_reference_id: 'REF123' } };
const ctxOf = (db, mpFetch, publicAppUrl = 'https://app.test') => ({ supabaseAdmin: db, mpFetch, publicAppUrl });

const invoice = { id: 'inv-1', entity_type: 'affiliate', entity_id: 'user-1', status: 'issued', total_amount: 25000, period: '2026-11' };
const user = { id: 'user-1', email: 'u@x.com' };

const rpcNames = (db) => db.rpc.mock.calls.map((c) => c[0]);

describe('createInvoiceCashTicket', () => {
  it('400 when invoiceId or paymentMethodId is missing, with no rpc / MP calls', async () => {
    for (const params of [{ paymentMethodId: 'rapipago' }, { invoiceId: 'inv-1' }]) {
      const db = createDb({ invoice }); const mp = vi.fn();
      const r = await createInvoiceCashTicket(ctxOf(db, mp), { user, ...params });
      expect(r.status).toBe(400);
      expect(r.body.ok).toBe(false);
      expect(db.rpc).not.toHaveBeenCalled();
      expect(mp).not.toHaveBeenCalled();
    }
  });

  it('400 when the method is not rapipago / pagofacil', async () => {
    const db = createDb({ invoice }); const mp = vi.fn();
    const r = await createInvoiceCashTicket(ctxOf(db, mp), { user, invoiceId: 'inv-1', paymentMethodId: 'visa' });
    expect(r.status).toBe(400);
    expect(db.rpc).not.toHaveBeenCalled();
    expect(mp).not.toHaveBeenCalled();
  });

  it('404 when the invoice does not exist', async () => {
    const db = createDb({ invoice: null }); const mp = vi.fn();
    const r = await createInvoiceCashTicket(ctxOf(db, mp), { user, invoiceId: 'nope', paymentMethodId: 'rapipago' });
    expect(r.status).toBe(404);
    expect(db.rpc).not.toHaveBeenCalled();
    expect(mp).not.toHaveBeenCalled();
  });

  it('403 when the invoice belongs to another affiliate or is not an affiliate invoice; no rpc / MP calls', async () => {
    for (const inv of [{ ...invoice, entity_id: 'someone-else' }, { ...invoice, entity_type: 'doctor' }]) {
      const db = createDb({ invoice: inv }); const mp = vi.fn();
      const r = await createInvoiceCashTicket(ctxOf(db, mp), { user, invoiceId: 'inv-1', paymentMethodId: 'rapipago' });
      expect(r.status).toBe(403);
      expect(db.rpc).not.toHaveBeenCalled();
      expect(mp).not.toHaveBeenCalled();
    }
  });

  it('409 when the invoice is not issued; no rpc / MP calls', async () => {
    const db = createDb({ invoice: { ...invoice, status: 'paid' } }); const mp = vi.fn();
    const r = await createInvoiceCashTicket(ctxOf(db, mp), { user, invoiceId: 'inv-1', paymentMethodId: 'rapipago' });
    expect(r.status).toBe(409);
    expect(db.rpc).not.toHaveBeenCalled();
    expect(mp).not.toHaveBeenCalled();
  });

  it('reserved: creates the ticket at MP with the webhook reference, records it and returns it', async () => {
    const db = createDb({ invoice, rpcResults: { claim_cash_payment_attempt: reserved, record_cash_payment_ticket: recordOk } });
    const mp = vi.fn().mockResolvedValue(mpTicket);
    const r = await createInvoiceCashTicket(ctxOf(db, mp), { user, invoiceId: 'inv-1', paymentMethodId: 'pagofacil' });

    expect(r).toEqual({
      status: 200,
      body: { ok: true, ticket: { paymentMethodId: 'pagofacil', ticketUrl: 'https://mp/ticket/777', reference: 'REF123', expiresAt: EXPIRES, status: 'pending' } },
    });
    expect(db.rpc.mock.calls[0][0]).toBe('claim_cash_payment_attempt');
    const claimArgs = db.rpc.mock.calls[0][1];
    expect(claimArgs).toMatchObject({ p_invoice_id: 'inv-1', p_adhesion_request_id: null, p_payment_method_id: 'pagofacil', p_amount: 25000 });
    expect(new Date(claimArgs.p_expires_at).getTime()).toBeGreaterThan(Date.now() + 2.9 * 86400000);

    expect(mp).toHaveBeenCalledTimes(1);
    expect(mp.mock.calls[0][0]).toBe('/v1/payments');
    const body = JSON.parse(mp.mock.calls[0][1].body);
    expect(body).toMatchObject({
      payment_method_id: 'pagofacil',
      transaction_amount: 25000,
      external_reference: 'affiliate:user-1:invoice:inv-1',
      payer: { email: 'u@x.com' },
      notification_url: 'https://app.test/api/webhooks/mercadopago',
      description: 'Medinex - Cuota 2026-11',
    });
    expect(mp.mock.calls[0][1].headers['X-Idempotency-Key']).toBe('cash-ticket:att-1');

    expect(db.rpc).toHaveBeenLastCalledWith('record_cash_payment_ticket', {
      p_attempt_id: 'att-1', p_mp_payment_id: '777', p_ticket_url: 'https://mp/ticket/777', p_reference: 'REF123',
    });
    expect(rpcNames(db)).not.toContain('release_cash_payment_attempt');
  });

  it('omits notification_url when there is no public app url', async () => {
    const db = createDb({ invoice, rpcResults: { claim_cash_payment_attempt: reserved, record_cash_payment_ticket: recordOk } });
    const mp = vi.fn().mockResolvedValue(mpTicket);
    await createInvoiceCashTicket(ctxOf(db, mp, ''), { user, invoiceId: 'inv-1', paymentMethodId: 'rapipago' });
    expect(JSON.parse(mp.mock.calls[0][1].body)).not.toHaveProperty('notification_url');
  });

  it('existing with a stored ticket: re-serves it without calling MP', async () => {
    const existing = { data: { claim: 'existing', attempt_id: 'att-0', status: 'pending', payment_method_id: 'rapipago', ticket_url: 'https://mp/old', payment_method_reference_id: 'OLDREF', expires_at: EXPIRES }, error: null };
    const db = createDb({ invoice, rpcResults: { claim_cash_payment_attempt: existing } }); const mp = vi.fn();
    const r = await createInvoiceCashTicket(ctxOf(db, mp), { user, invoiceId: 'inv-1', paymentMethodId: 'rapipago' });
    expect(r).toEqual({
      status: 200,
      body: { ok: true, ticket: { paymentMethodId: 'rapipago', ticketUrl: 'https://mp/old', reference: 'OLDREF', expiresAt: EXPIRES, status: 'pending' } },
    });
    expect(mp).not.toHaveBeenCalled();
    expect(rpcNames(db)).toEqual(['claim_cash_payment_attempt']);
  });

  it('existing still reserved (no ticket yet): 409 "en proceso", no MP call', async () => {
    const existing = { data: { claim: 'existing', attempt_id: 'att-0', status: 'reserved', ticket_url: null, expires_at: EXPIRES }, error: null };
    const db = createDb({ invoice, rpcResults: { claim_cash_payment_attempt: existing } }); const mp = vi.fn();
    const r = await createInvoiceCashTicket(ctxOf(db, mp), { user, invoiceId: 'inv-1', paymentMethodId: 'rapipago' });
    expect(r.status).toBe(409);
    expect(r.body.error).toContain('en proceso, reintentá en unos segundos');
    expect(mp).not.toHaveBeenCalled();
  });

  it('already_paid: 409 and no MP call', async () => {
    const db = createDb({ invoice, rpcResults: { claim_cash_payment_attempt: { data: { claim: 'already_paid' }, error: null } } }); const mp = vi.fn();
    const r = await createInvoiceCashTicket(ctxOf(db, mp), { user, invoiceId: 'inv-1', paymentMethodId: 'rapipago' });
    expect(r.status).toBe(409);
    expect(mp).not.toHaveBeenCalled();
  });

  it('MP failure: releases the reserved attempt and answers 502', async () => {
    const db = createDb({ invoice, rpcResults: { claim_cash_payment_attempt: reserved } });
    const mp = vi.fn().mockRejectedValue(new Error('mp down'));
    const r = await createInvoiceCashTicket(ctxOf(db, mp), { user, invoiceId: 'inv-1', paymentMethodId: 'rapipago' });
    expect(r.status).toBe(502);
    expect(r.body.ok).toBe(false);
    expect(db.rpc).toHaveBeenLastCalledWith('release_cash_payment_attempt', { p_attempt_id: 'att-1' });
    expect(rpcNames(db)).not.toContain('record_cash_payment_ticket');
  });

  it('MP answering without a ticket URL is a failure: release + 502', async () => {
    const db = createDb({ invoice, rpcResults: { claim_cash_payment_attempt: reserved } });
    const mp = vi.fn().mockResolvedValue({ id: 5, status: 'pending' });
    const r = await createInvoiceCashTicket(ctxOf(db, mp), { user, invoiceId: 'inv-1', paymentMethodId: 'rapipago' });
    expect(r.status).toBe(502);
    expect(rpcNames(db)).toContain('release_cash_payment_attempt');
  });

  it('record failure: cancels the live MP ticket so a retry cannot leave two payable tickets for one debt', async () => {
    const db = createDb({ invoice, rpcResults: { claim_cash_payment_attempt: reserved, record_cash_payment_ticket: { data: null, error: { message: 'db down' } } } });
    const mp = vi.fn().mockResolvedValueOnce(mpTicket).mockResolvedValue({ id: 777, status: 'cancelled' });
    const r = await createInvoiceCashTicket(ctxOf(db, mp), { user, invoiceId: 'inv-1', paymentMethodId: 'rapipago' });
    expect(r.status).toBe(502);
    expect(mp).toHaveBeenCalledTimes(2);
    const [path, init] = mp.mock.calls[1];
    expect(path).toBe('/v1/payments/777');
    expect(init.method).toBe('PUT');
    expect(JSON.parse(init.body)).toEqual({ status: 'cancelled' });
    expect(rpcNames(db)).toContain('release_cash_payment_attempt');
  });

  it('record not updated (updated=false): also cancels the live MP ticket', async () => {
    const db = createDb({ invoice, rpcResults: { claim_cash_payment_attempt: reserved, record_cash_payment_ticket: { data: { updated: false }, error: null } } });
    const mp = vi.fn().mockResolvedValueOnce(mpTicket).mockResolvedValue({ id: 777, status: 'cancelled' });
    const r = await createInvoiceCashTicket(ctxOf(db, mp), { user, invoiceId: 'inv-1', paymentMethodId: 'rapipago' });
    expect(r.status).toBe(502);
    expect(mp.mock.calls[1][0]).toBe('/v1/payments/777');
  });

  it('record failure: a failing MP cancel never changes the 502 and the attempt is still released', async () => {
    const db = createDb({ invoice, rpcResults: { claim_cash_payment_attempt: reserved, record_cash_payment_ticket: { data: null, error: { message: 'db down' } } } });
    const mp = vi.fn().mockResolvedValueOnce(mpTicket).mockRejectedValue(new Error('MP cancel down'));
    const r = await createInvoiceCashTicket(ctxOf(db, mp), { user, invoiceId: 'inv-1', paymentMethodId: 'rapipago' });
    expect(r.status).toBe(502);
    expect(rpcNames(db)).toContain('release_cash_payment_attempt');
  });

  it('MP ticket creation failure: there is nothing to cancel, no second MP call', async () => {
    const db = createDb({ invoice, rpcResults: { claim_cash_payment_attempt: reserved } });
    const mp = vi.fn().mockRejectedValue(new Error('MP down'));
    const r = await createInvoiceCashTicket(ctxOf(db, mp), { user, invoiceId: 'inv-1', paymentMethodId: 'rapipago' });
    expect(r.status).toBe(502);
    expect(mp).toHaveBeenCalledTimes(1);
  });

  it('record failure: releases (best effort, even if release throws) and answers 502', async () => {
    const db = createDb({ invoice, rpcResults: { claim_cash_payment_attempt: reserved, record_cash_payment_ticket: { data: null, error: { message: 'db down' } } } });
    const orig = db.rpc.getMockImplementation();
    db.rpc.mockImplementation(async (name, args) => {
      if (name === 'release_cash_payment_attempt') throw new Error('release boom');
      return orig(name, args);
    });
    const mp = vi.fn().mockResolvedValue(mpTicket);
    const r = await createInvoiceCashTicket(ctxOf(db, mp), { user, invoiceId: 'inv-1', paymentMethodId: 'rapipago' });
    expect(r.status).toBe(502);
    expect(rpcNames(db)).toContain('release_cash_payment_attempt');
  });

  it('claim RPC error: 502 and no MP call', async () => {
    const db = createDb({ invoice, rpcResults: { claim_cash_payment_attempt: { data: null, error: { message: 'boom' } } } }); const mp = vi.fn();
    const r = await createInvoiceCashTicket(ctxOf(db, mp), { user, invoiceId: 'inv-1', paymentMethodId: 'rapipago' });
    expect(r.status).toBe(502);
    expect(mp).not.toHaveBeenCalled();
  });
});

describe('createAdhesionCashTicket', () => {
  const request = { titular_email: 'a@b.com', titular_dni: '123', plan_type: 'familiar', payment_method: 'rapipago', payment_status: 'pending' };

  it('400 without adhesionRequestId / paymentMethodId or with a non-cash method', async () => {
    for (const params of [{ paymentMethodId: 'rapipago' }, { adhesionRequestId: 'adh-1' }, { adhesionRequestId: 'adh-1', paymentMethodId: 'visa' }]) {
      const db = createDb({ request }); const mp = vi.fn();
      const r = await createAdhesionCashTicket(ctxOf(db, mp), params);
      expect(r.status).toBe(400);
      expect(db.rpc).not.toHaveBeenCalled();
      expect(mp).not.toHaveBeenCalled();
    }
  });

  it('404 when the request does not exist', async () => {
    const db = createDb({ request: null }); const mp = vi.fn();
    const r = await createAdhesionCashTicket(ctxOf(db, mp), { adhesionRequestId: 'ghost', paymentMethodId: 'rapipago' });
    expect(r.status).toBe(404);
    expect(db.rpc).not.toHaveBeenCalled();
  });

  it('400 when the plan is a subscription (no one-off checkout payment)', async () => {
    const db = createDb({ request: { ...request, plan_type: 'familiar', payment_method: 'card_debit' } }); const mp = vi.fn();
    const r = await createAdhesionCashTicket(ctxOf(db, mp), { adhesionRequestId: 'adh-1', paymentMethodId: 'rapipago' });
    expect(r.status).toBe(400);
    expect(db.rpc).not.toHaveBeenCalled();
    expect(mp).not.toHaveBeenCalled();
  });

  it('409 when the first payment is already approved', async () => {
    const db = createDb({ request: { ...request, payment_status: 'approved' } }); const mp = vi.fn();
    const r = await createAdhesionCashTicket(ctxOf(db, mp), { adhesionRequestId: 'adh-1', paymentMethodId: 'rapipago' });
    expect(r.status).toBe(409);
    expect(db.rpc).not.toHaveBeenCalled();
    expect(mp).not.toHaveBeenCalled();
  });

  it('reserved: creates the ticket with the exact adhesion reference, plan amount and payer email; never writes adhesion_requests', async () => {
    const db = createDb({ request, rpcResults: { claim_cash_payment_attempt: reserved, record_cash_payment_ticket: recordOk } });
    const mp = vi.fn().mockResolvedValue(mpTicket);
    const r = await createAdhesionCashTicket(ctxOf(db, mp), { adhesionRequestId: 'adh-1', paymentMethodId: 'rapipago' });

    expect(r).toEqual({
      status: 200,
      body: { ok: true, ticket: { paymentMethodId: 'rapipago', ticketUrl: 'https://mp/ticket/777', reference: 'REF123', expiresAt: EXPIRES, status: 'pending' } },
    });
    expect(db.rpc.mock.calls[0][1]).toMatchObject({ p_invoice_id: null, p_adhesion_request_id: 'adh-1', p_payment_method_id: 'rapipago', p_amount: 49999 });
    const body = JSON.parse(mp.mock.calls[0][1].body);
    expect(body.external_reference).toBe('adhesion:adh-1:checkout');
    expect(body.payer).toEqual({ email: 'a@b.com' });
    expect(body.transaction_amount).toBe(49999);
    expect(body.notification_url).toBe('https://app.test/api/webhooks/mercadopago');
    expect(db.writes).toEqual([]);
  });

  it('falls back to the DNI-based payer email when the request has none', async () => {
    const db = createDb({ request: { ...request, titular_email: '  ' }, rpcResults: { claim_cash_payment_attempt: reserved, record_cash_payment_ticket: recordOk } });
    const mp = vi.fn().mockResolvedValue(mpTicket);
    await createAdhesionCashTicket(ctxOf(db, mp), { adhesionRequestId: 'adh-1', paymentMethodId: 'rapipago' });
    expect(JSON.parse(mp.mock.calls[0][1].body).payer.email).toBe('123@medinex-paciente.com');
  });

  it('existing with ticket: re-serves without MP; existing reserved: 409; already_paid: 409', async () => {
    const withTicket = { data: { claim: 'existing', status: 'pending', payment_method_id: 'pagofacil', ticket_url: 'https://mp/old', payment_method_reference_id: 'R', expires_at: EXPIRES }, error: null };
    const mp = vi.fn();
    let db = createDb({ request, rpcResults: { claim_cash_payment_attempt: withTicket } });
    let r = await createAdhesionCashTicket(ctxOf(db, mp), { adhesionRequestId: 'adh-1', paymentMethodId: 'rapipago' });
    expect(r.status).toBe(200);
    expect(r.body.ticket).toEqual({ paymentMethodId: 'pagofacil', ticketUrl: 'https://mp/old', reference: 'R', expiresAt: EXPIRES, status: 'pending' });

    db = createDb({ request, rpcResults: { claim_cash_payment_attempt: { data: { claim: 'existing', status: 'reserved', ticket_url: null }, error: null } } });
    r = await createAdhesionCashTicket(ctxOf(db, mp), { adhesionRequestId: 'adh-1', paymentMethodId: 'rapipago' });
    expect(r.status).toBe(409);

    db = createDb({ request, rpcResults: { claim_cash_payment_attempt: { data: { claim: 'already_paid' }, error: null } } });
    r = await createAdhesionCashTicket(ctxOf(db, mp), { adhesionRequestId: 'adh-1', paymentMethodId: 'rapipago' });
    expect(r.status).toBe(409);
    expect(mp).not.toHaveBeenCalled();
  });

  it('MP failure: releases the attempt and answers 502', async () => {
    const db = createDb({ request, rpcResults: { claim_cash_payment_attempt: reserved } });
    const mp = vi.fn().mockRejectedValue(new Error('mp down'));
    const r = await createAdhesionCashTicket(ctxOf(db, mp), { adhesionRequestId: 'adh-1', paymentMethodId: 'rapipago' });
    expect(r.status).toBe(502);
    expect(db.rpc).toHaveBeenLastCalledWith('release_cash_payment_attempt', { p_attempt_id: 'att-1' });
  });
});

describe('ticket delivery (S5: mail + WhatsApp)', () => {
  const okDelivery = { email: 'sent', whatsapp: 'sent' };
  const existing = { data: { claim: 'existing', attempt_id: 'att-0', status: 'pending', payment_method_id: 'rapipago', ticket_url: 'https://mp/old', payment_method_reference_id: 'OLDREF', expires_at: EXPIRES }, error: null };
  const baseTicket = { paymentMethodId: 'rapipago', ticketUrl: 'https://mp/ticket/777', reference: 'REF123', expiresAt: EXPIRES, status: 'pending' };
  const profile = { id: 'user-1', email: 'p@x.com', phone: '1155551234', first_name: 'Ana', last_name: 'Paz', full_name: 'Ana Paz' };
  const okRpc = { claim_cash_payment_attempt: reserved, record_cash_payment_ticket: recordOk };

  function withProfile(db, row) {
    const orig = db.from;
    db.from = (table) => {
      if (table !== 'profiles') return orig(table);
      const b = { select: () => b, eq: () => b, maybeSingle: async () => ({ data: row, error: null }) };
      return b;
    };
    return db;
  }
  const mpOk = () => vi.fn().mockResolvedValue(mpTicket);

  it('invoice reserved: delivers once to the profile email/phone with the ticket; adds delivery to the body', async () => {
    const db = withProfile(createDb({ invoice, rpcResults: okRpc }), profile);
    const sendCashTicket = vi.fn().mockResolvedValue(okDelivery);
    const r = await createInvoiceCashTicket({ ...ctxOf(db, mpOk()), sendCashTicket }, { user, invoiceId: 'inv-1', paymentMethodId: 'rapipago' });
    expect(r.status).toBe(200);
    expect(r.body.ok).toBe(true);
    expect(r.body.ticket).toEqual(baseTicket);
    expect(r.body.delivery).toEqual(okDelivery);
    expect(sendCashTicket).toHaveBeenCalledTimes(1);
    expect(sendCashTicket.mock.calls[0][0]).toEqual({
      recipient: { email: 'p@x.com', phone: '1155551234', fullName: 'Ana Paz' },
      ticket: baseTicket,
      amount: 25000,
    });
  });

  it('invoice: falls back to req.user.email when the profile has no email', async () => {
    const db = withProfile(createDb({ invoice, rpcResults: okRpc }), { ...profile, email: null, phone: null });
    const sendCashTicket = vi.fn().mockResolvedValue({ email: 'sent', whatsapp: 'skipped' });
    await createInvoiceCashTicket({ ...ctxOf(db, mpOk()), sendCashTicket }, { user, invoiceId: 'inv-1', paymentMethodId: 'rapipago' });
    expect(sendCashTicket.mock.calls[0][0].recipient).toMatchObject({ email: 'u@x.com', phone: null });
  });

  it('adhesion reserved: delivers to titular_email / titular_phone with the plan amount', async () => {
    const request = { titular_email: 'a@b.com', titular_phone: '1144443333', titular_first_name: 'Beto', titular_last_name: 'Gil', titular_dni: '123', plan_type: 'familiar', payment_method: 'rapipago', payment_status: 'pending' };
    const db = createDb({ request, rpcResults: okRpc });
    const sendCashTicket = vi.fn().mockResolvedValue(okDelivery);
    const r = await createAdhesionCashTicket({ ...ctxOf(db, mpOk()), sendCashTicket }, { adhesionRequestId: 'adh-1', paymentMethodId: 'rapipago' });
    expect(r.body.delivery).toEqual(okDelivery);
    expect(sendCashTicket.mock.calls[0][0]).toEqual({
      recipient: { email: 'a@b.com', phone: '1144443333', fullName: 'Beto Gil' },
      ticket: baseTicket,
      amount: 49999,
    });
  });

  it('re-serve (existing): never delivers and adds no delivery field', async () => {
    const sendCashTicket = vi.fn();
    const db = withProfile(createDb({ invoice, rpcResults: { claim_cash_payment_attempt: existing } }), profile);
    const r1 = await createInvoiceCashTicket({ ...ctxOf(db, vi.fn()), sendCashTicket }, { user, invoiceId: 'inv-1', paymentMethodId: 'rapipago' });
    const request = { titular_email: 'a@b.com', titular_phone: '1', titular_dni: '123', plan_type: 'familiar', payment_method: 'rapipago', payment_status: 'pending' };
    const r2 = await createAdhesionCashTicket({ ...ctxOf(createDb({ request, rpcResults: { claim_cash_payment_attempt: existing } }), vi.fn()), sendCashTicket }, { adhesionRequestId: 'adh-1', paymentMethodId: 'rapipago' });
    for (const r of [r1, r2]) {
      expect(r.status).toBe(200);
      expect(r.body).not.toHaveProperty('delivery');
    }
    expect(sendCashTicket).not.toHaveBeenCalled();
  });

  it('a throwing sender still answers 200 with the original fields (delivery reported failed)', async () => {
    const db = withProfile(createDb({ invoice, rpcResults: okRpc }), profile);
    const sendCashTicket = vi.fn().mockRejectedValue(new Error('boom'));
    const r = await createInvoiceCashTicket({ ...ctxOf(db, mpOk()), sendCashTicket }, { user, invoiceId: 'inv-1', paymentMethodId: 'rapipago' });
    expect(r.status).toBe(200);
    expect(r.body.ok).toBe(true);
    expect(r.body.ticket).toEqual(baseTicket);
    expect(r.body.delivery).toEqual({ email: 'failed', whatsapp: 'failed' });
  });

  it('a failed delivery result is passed through; the ticket body is untouched', async () => {
    const db = withProfile(createDb({ invoice, rpcResults: okRpc }), profile);
    const sendCashTicket = vi.fn().mockResolvedValue({ email: 'failed', whatsapp: 'skipped' });
    const r = await createInvoiceCashTicket({ ...ctxOf(db, mpOk()), sendCashTicket }, { user, invoiceId: 'inv-1', paymentMethodId: 'rapipago' });
    expect(r.status).toBe(200);
    expect(r.body.delivery).toEqual({ email: 'failed', whatsapp: 'skipped' });
    expect(r.body.ticket).toEqual(baseTicket);
  });

  it('a failing profile lookup does not block the ticket (falls back to user email)', async () => {
    const db = createDb({ invoice, rpcResults: okRpc });
    const orig = db.from;
    db.from = (t) => (t === 'profiles' ? { select() { throw new Error('db down'); } } : orig(t));
    const sendCashTicket = vi.fn().mockResolvedValue({ email: 'sent', whatsapp: 'skipped' });
    const r = await createInvoiceCashTicket({ ...ctxOf(db, mpOk()), sendCashTicket }, { user, invoiceId: 'inv-1', paymentMethodId: 'rapipago' });
    expect(r.status).toBe(200);
    expect(sendCashTicket.mock.calls[0][0].recipient).toMatchObject({ email: 'u@x.com', phone: null });
  });

  it('delivery is not attempted when MP fails', async () => {
    const sendCashTicket = vi.fn();
    const db = createDb({ invoice, rpcResults: { claim_cash_payment_attempt: reserved } });
    const r = await createInvoiceCashTicket({ ...ctxOf(db, vi.fn().mockRejectedValue(new Error('x'))), sendCashTicket }, { user, invoiceId: 'inv-1', paymentMethodId: 'rapipago' });
    expect(r.status).toBe(502);
    expect(sendCashTicket).not.toHaveBeenCalled();
  });
});
