import { describe, it, expect, vi } from 'vitest';
import { CASH_TICKET_EXPIRY_DAYS, cashTicketExpiry, createCashTicket } from '../cashPayments.js';

// odd/tasks/rapipago-cash-payments.md, S2 (server-side ticket), S4 (3 days).

const MP_RESPONSE = {
  id: 5466310457,
  status: 'pending',
  status_detail: 'pending_waiting_payment',
  transaction_details: {
    external_resource_url: 'https://www.mercadopago.com/mla/payments/ticket/helper?payment_id=5466310457',
    payment_method_reference_id: '6004835002',
  },
};

const PARAMS = {
  attemptId: 'att-1',
  paymentMethodId: 'rapipago',
  amount: 49999,
  description: 'Medinex - Cuota 2026-11',
  externalReference: 'affiliate:u1:invoice:inv1',
  payerEmail: 'afiliado@test.com',
  expiresAt: new Date('2026-11-28T15:00:00.000Z'),
  notificationUrl: 'https://medinex.test/api/webhooks/mercadopago',
};

describe('cashTicketExpiry', () => {
  it('is 3 days after the given instant', () => {
    expect(CASH_TICKET_EXPIRY_DAYS).toBe(3);
    const now = new Date('2026-11-25T12:00:00.000Z');
    expect(cashTicketExpiry(now).toISOString()).toBe('2026-11-28T12:00:00.000Z');
  });
});

describe('createCashTicket', () => {
  it('POSTs the payment to /v1/payments with an idempotency key tied to the attempt', async () => {
    const mpFetch = vi.fn().mockResolvedValue(MP_RESPONSE);
    await createCashTicket(mpFetch, PARAMS);

    expect(mpFetch).toHaveBeenCalledTimes(1);
    const [path, init] = mpFetch.mock.calls[0];
    expect(path).toBe('/v1/payments');
    expect(init.method).toBe('POST');
    expect(init.headers['X-Idempotency-Key']).toBe('cash-ticket:att-1');
    expect(JSON.parse(init.body)).toEqual({
      transaction_amount: 49999,
      description: 'Medinex - Cuota 2026-11',
      payment_method_id: 'rapipago',
      payer: { email: 'afiliado@test.com' },
      external_reference: 'affiliate:u1:invoice:inv1',
      date_of_expiration: '2026-11-28T15:00:00.000+00:00',
      notification_url: 'https://medinex.test/api/webhooks/mercadopago',
    });
  });

  it('returns the ticket data the affiliate needs to pay at the counter', async () => {
    const mpFetch = vi.fn().mockResolvedValue(MP_RESPONSE);
    const ticket = await createCashTicket(mpFetch, PARAMS);
    expect(ticket).toEqual({
      mpPaymentId: '5466310457',
      status: 'pending',
      ticketUrl: 'https://www.mercadopago.com/mla/payments/ticket/helper?payment_id=5466310457',
      reference: '6004835002',
    });
  });

  it('omits notification_url when none is configured', async () => {
    const mpFetch = vi.fn().mockResolvedValue(MP_RESPONSE);
    await createCashTicket(mpFetch, { ...PARAMS, notificationUrl: undefined });
    expect(JSON.parse(mpFetch.mock.calls[0][1].body)).not.toHaveProperty('notification_url');
  });

  it('pays Pago Facil too and rounds the amount to 2 decimals', async () => {
    const mpFetch = vi.fn().mockResolvedValue(MP_RESPONSE);
    await createCashTicket(mpFetch, { ...PARAMS, paymentMethodId: 'pagofacil', amount: '100.456' });
    const body = JSON.parse(mpFetch.mock.calls[0][1].body);
    expect(body.payment_method_id).toBe('pagofacil');
    expect(body.transaction_amount).toBe(100.46);
  });

  it('rejects a non-cash method without calling Mercado Pago', async () => {
    const mpFetch = vi.fn();
    await expect(createCashTicket(mpFetch, { ...PARAMS, paymentMethodId: 'visa' })).rejects.toThrow(/rapipago|pagofacil/);
    expect(mpFetch).not.toHaveBeenCalled();
  });

  it('rejects a response without a ticket URL so a broken ticket is never stored', async () => {
    const mpFetch = vi.fn().mockResolvedValue({ id: 1, status: 'pending', transaction_details: {} });
    await expect(createCashTicket(mpFetch, PARAMS)).rejects.toThrow(/ticket/i);
  });

  it('propagates Mercado Pago errors unchanged', async () => {
    const err = Object.assign(new Error('Mercado Pago API error 400'), { status: 400 });
    const mpFetch = vi.fn().mockRejectedValue(err);
    await expect(createCashTicket(mpFetch, PARAMS)).rejects.toBe(err);
  });
});
