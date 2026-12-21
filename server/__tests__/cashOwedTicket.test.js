import { describe, it, expect, vi } from 'vitest';
import { createOwedCashTicket, getCashOwed } from '../cashOwedTicket.js';

const EXPIRES = '2026-12-01T12:00:00.000Z';
const user = { id: 'user-1', email: 'u@x.com' };
const invoice = { id: 'inv-1', entity_type: 'affiliate', entity_id: 'user-1', status: 'issued', total_amount: 25000, period: '2026-11' };

/** DB stub: per-RPC canned results; `writes` proves nothing was written. */
function createDb({ invoiceRow = null, rpcResults = {} } = {}) {
  const writes = [];
  const from = (table) => {
    const b = {
      select: () => b,
      eq: () => b,
      insert: (p) => { writes.push({ table, op: 'insert', p }); return b; },
      update: (p) => { writes.push({ table, op: 'update', p }); return b; },
      maybeSingle: async () => ({ data: table === 'invoices' ? invoiceRow : null, error: null }),
    };
    return b;
  };
  const rpc = vi.fn(async (name) => (Object.prototype.hasOwnProperty.call(rpcResults, name) ? rpcResults[name] : { data: null, error: null }));
  return { from, rpc, writes };
}

const ok = (data) => ({ data, error: null });
const reserved = ok({ claim: 'reserved', attempt_id: 'att-1', status: 'reserved', expires_at: EXPIRES });
const recordOk = ok({ updated: true });
const mpTicket = { id: 777, status: 'pending', transaction_details: { external_resource_url: 'https://mp/ticket/777', payment_method_reference_id: 'REF123' } };
const ctxOf = (db, mpFetch) => ({ supabaseAdmin: db, mpFetch, publicAppUrl: 'https://app.test' });
const rpcNames = (db) => db.rpc.mock.calls.map((c) => c[0]);
const sideEffects = (db) => rpcNames(db).filter((n) => n !== 'cash_owed_cuota');
const claimPeriod = (db) => db.rpc.mock.calls.filter(([n]) => n === 'claim_cash_payment_period_attempt');

const owedWindow = { owed: true, reason: null, period: '2026-12', amount: 14999, invoice_id: null, source: 'window' };
const owedInvoice = { owed: true, reason: null, period: '2026-11', amount: 25000, invoice_id: 'inv-1', source: 'invoice' };
const notOwed = (reason) => ({ owed: false, reason, period: null, amount: null, invoice_id: null, source: null });

describe('createOwedCashTicket', () => {
  it.each([
    ['no_plan', 'No hay una cuota para pagar.'],
    ['no_window', 'No hay una cuota para pagar.'],
    ['nothing_unpaid', 'No hay una cuota para pagar.'],
    ['bonus_month', 'Este mes no tiene cuota para pagar.'],
    ['active_debit', 'Tenés el débito automático activo.'],
    ['cancelled_affiliate', 'Tu cuenta no permite pagos en este momento.'],
    ['suspended', 'Tu cuenta no permite pagos en este momento.'],
    ['no_profile', 'No se puede pagar esta cuota en efectivo.'],
    ['block_plan_unsupported', 'No se puede pagar esta cuota en efectivo.'],
    ['expired_window', 'No se puede pagar esta cuota en efectivo.'],
    ['agreement_affiliate', 'No se puede pagar esta cuota en efectivo.'],
    ['advisor_family_group', 'No se puede pagar esta cuota en efectivo.'],
    ['something_new', 'No se puede pagar esta cuota en efectivo.'],
  ])('409 for %s with no claim, no MP call and no write', async (reason, message) => {
    const db = createDb({ rpcResults: { cash_owed_cuota: ok(notOwed(reason)) } });
    const mp = vi.fn();
    const r = await createOwedCashTicket(ctxOf(db, mp), { user, paymentMethodId: 'rapipago' });
    expect(r).toEqual({ status: 409, body: { ok: false, error: message } });
    expect(rpcNames(db)).toEqual(['cash_owed_cuota']);
    expect(db.rpc).toHaveBeenCalledWith('cash_owed_cuota', { p_profile_id: 'user-1' });
    expect(mp).not.toHaveBeenCalled();
    expect(db.writes).toEqual([]);
  });

  it('400 for a missing or invalid method without any rpc', async () => {
    const db = createDb();
    const mp = vi.fn();
    for (const paymentMethodId of [undefined, 'visa']) {
      const r = await createOwedCashTicket(ctxOf(db, mp), { user, paymentMethodId });
      expect(r.status).toBe(400);
      expect(r.body.ok).toBe(false);
    }
    expect(db.rpc).not.toHaveBeenCalled();
    expect(mp).not.toHaveBeenCalled();
  });

  it('fails closed: a cash_owed_cuota error or empty result is 502 and creates nothing', async () => {
    for (const res of [{ data: null, error: { message: 'down' } }, { data: null, error: null }]) {
      const db = createDb({ rpcResults: { cash_owed_cuota: res } });
      const mp = vi.fn();
      const r = await createOwedCashTicket(ctxOf(db, mp), { user, paymentMethodId: 'rapipago' });
      expect(r.status).toBe(502);
      expect(r.body.ok).toBe(false);
      expect(sideEffects(db)).toEqual([]);
      expect(mp).not.toHaveBeenCalled();
    }
  });

  it('source invoice delegates to the invoice flow with that invoice (period RPC never used)', async () => {
    const db = createDb({ invoiceRow: invoice, rpcResults: { cash_owed_cuota: ok(owedInvoice), claim_cash_payment_attempt: reserved, record_cash_payment_ticket: recordOk } });
    const mp = vi.fn().mockResolvedValue(mpTicket);
    const r = await createOwedCashTicket(ctxOf(db, mp), { user, paymentMethodId: 'pagofacil' });
    expect(r.status).toBe(200);
    expect(db.rpc).toHaveBeenCalledWith('claim_cash_payment_attempt', expect.objectContaining({ p_invoice_id: 'inv-1', p_adhesion_request_id: null, p_payment_method_id: 'pagofacil', p_amount: 25000 }));
    expect(claimPeriod(db)).toHaveLength(0);
    expect(JSON.parse(mp.mock.calls[0][1].body).external_reference).toBe('affiliate:user-1:invoice:inv-1');
  });

  it('source window: claims the period attempt, creates at MP, records, answers with period and amount', async () => {
    const db = createDb({ rpcResults: { cash_owed_cuota: ok(owedWindow), claim_cash_payment_period_attempt: reserved, record_cash_payment_ticket: recordOk } });
    const mp = vi.fn().mockResolvedValue(mpTicket);
    const r = await createOwedCashTicket(ctxOf(db, mp), { user, paymentMethodId: 'rapipago' });

    expect(claimPeriod(db)).toEqual([['claim_cash_payment_period_attempt', {
      p_profile_id: 'user-1', p_period: '2026-12', p_payment_method_id: 'rapipago', p_amount: 14999, p_expires_at: expect.any(String),
    }]]);
    expect(rpcNames(db)).not.toContain('claim_cash_payment_attempt');
    expect(JSON.parse(mp.mock.calls[0][1].body)).toMatchObject({
      transaction_amount: 14999,
      description: 'Medinex - Cuota 2026-12',
      payment_method_id: 'rapipago',
      external_reference: 'affiliate:user-1:period:2026-12',
    });
    expect(db.rpc).toHaveBeenCalledWith('record_cash_payment_ticket', { p_attempt_id: 'att-1', p_mp_payment_id: '777', p_ticket_url: 'https://mp/ticket/777', p_reference: 'REF123' });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ ok: true, period: '2026-12', amount: 14999, ticket: { paymentMethodId: 'rapipago', ticketUrl: 'https://mp/ticket/777', reference: 'REF123' } });
    expect(db.writes).toEqual([]);
  });

  it('an existing attempt is re-served with no MP call, no record and no delivery', async () => {
    const existing = ok({ claim: 'existing', attempt_id: 'att-0', payment_method_id: 'rapipago', ticket_url: 'https://mp/t/0', payment_method_reference_id: 'R0', expires_at: EXPIRES, status: 'pending' });
    const db = createDb({ rpcResults: { cash_owed_cuota: ok(owedWindow), claim_cash_payment_period_attempt: existing } });
    const mp = vi.fn();
    const sendCashTicket = vi.fn();
    const r = await createOwedCashTicket({ ...ctxOf(db, mp), sendCashTicket }, { user, paymentMethodId: 'rapipago' });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ ok: true, period: '2026-12', amount: 14999, ticket: { ticketUrl: 'https://mp/t/0', reference: 'R0' } });
    expect(mp).not.toHaveBeenCalled();
    expect(sendCashTicket).not.toHaveBeenCalled();
    expect(sideEffects(db)).toEqual(['claim_cash_payment_period_attempt']);
  });

  it('already_paid is 409 with no MP call', async () => {
    const db = createDb({ rpcResults: { cash_owed_cuota: ok(owedWindow), claim_cash_payment_period_attempt: ok({ claim: 'already_paid' }) } });
    const mp = vi.fn();
    const r = await createOwedCashTicket(ctxOf(db, mp), { user, paymentMethodId: 'rapipago' });
    expect(r).toEqual({ status: 409, body: { ok: false, error: 'Esta deuda ya fue abonada.' } });
    expect(mp).not.toHaveBeenCalled();
  });

  it('a claim error is 502 and nothing is created', async () => {
    const db = createDb({ rpcResults: { cash_owed_cuota: ok(owedWindow), claim_cash_payment_period_attempt: { data: null, error: { message: 'x' } } } });
    const mp = vi.fn();
    const r = await createOwedCashTicket(ctxOf(db, mp), { user, paymentMethodId: 'rapipago' });
    expect(r.status).toBe(502);
    expect(mp).not.toHaveBeenCalled();
  });

  it('an MP failure releases the attempt and records nothing', async () => {
    const db = createDb({ rpcResults: { cash_owed_cuota: ok(owedWindow), claim_cash_payment_period_attempt: reserved } });
    const mp = vi.fn().mockRejectedValue(new Error('mp down'));
    const r = await createOwedCashTicket(ctxOf(db, mp), { user, paymentMethodId: 'rapipago' });
    expect(r.status).toBe(502);
    expect(db.rpc).toHaveBeenCalledWith('release_cash_payment_attempt', { p_attempt_id: 'att-1' });
    expect(rpcNames(db)).not.toContain('record_cash_payment_ticket');
  });

  it('a record failure cancels the ticket at MP and releases the attempt', async () => {
    const db = createDb({ rpcResults: { cash_owed_cuota: ok(owedWindow), claim_cash_payment_period_attempt: reserved, record_cash_payment_ticket: { data: null, error: { message: 'x' } } } });
    const mp = vi.fn().mockResolvedValue(mpTicket);
    const r = await createOwedCashTicket(ctxOf(db, mp), { user, paymentMethodId: 'rapipago' });
    expect(r.status).toBe(502);
    expect(mp).toHaveBeenCalledWith('/v1/payments/777', { method: 'PUT', body: JSON.stringify({ status: 'cancelled' }) });
    expect(db.rpc).toHaveBeenCalledWith('release_cash_payment_attempt', { p_attempt_id: 'att-1' });
  });

  it('delivers only a newly reserved ticket, with the profile recipient and the amount', async () => {
    const db = createDb({ rpcResults: { cash_owed_cuota: ok(owedWindow), claim_cash_payment_period_attempt: reserved, record_cash_payment_ticket: recordOk } });
    const mp = vi.fn().mockResolvedValue(mpTicket);
    const sendCashTicket = vi.fn().mockResolvedValue({ email: 'sent', whatsapp: 'skipped' });
    const r = await createOwedCashTicket({ ...ctxOf(db, mp), sendCashTicket }, { user, paymentMethodId: 'rapipago' });
    expect(sendCashTicket).toHaveBeenCalledTimes(1);
    expect(sendCashTicket.mock.calls[0][0]).toMatchObject({ amount: 14999, ticket: { ticketUrl: 'https://mp/ticket/777' }, recipient: { email: 'u@x.com' } });
    expect(r.body.delivery).toEqual({ email: 'sent', whatsapp: 'skipped' });
  });
});

describe('getCashOwed', () => {
  it('returns only owed, reason, period, amount and source', async () => {
    const db = createDb({ rpcResults: { cash_owed_cuota: ok({ ...owedWindow, invoice_id: 'secret', extra: 1 }) } });
    const r = await getCashOwed({ supabaseAdmin: db }, { user });
    expect(r).toEqual({ status: 200, body: { owed: true, reason: null, period: '2026-12', amount: 14999, source: 'window' } });
    expect(db.rpc).toHaveBeenCalledWith('cash_owed_cuota', { p_profile_id: 'user-1' });
  });

  it('returns the not-owed reason', async () => {
    const db = createDb({ rpcResults: { cash_owed_cuota: ok(notOwed('active_debit')) } });
    const r = await getCashOwed({ supabaseAdmin: db }, { user });
    expect(r).toEqual({ status: 200, body: { owed: false, reason: 'active_debit', period: null, amount: null, source: null } });
  });

  it('is 502 on an RPC error or empty result', async () => {
    for (const res of [{ data: null, error: { message: 'x' } }, { data: null, error: null }]) {
      const r = await getCashOwed({ supabaseAdmin: createDb({ rpcResults: { cash_owed_cuota: res } }) }, { user });
      expect(r.status).toBe(502);
      expect(r.body.owed).toBeUndefined();
    }
  });
});
