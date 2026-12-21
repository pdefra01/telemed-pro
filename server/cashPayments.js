// Cash tickets (Rapipago / Pago Facil) through the Mercado Pago Payments API
// (odd/tasks/rapipago-cash-payments.md, S2, S4).
//
// The ticket is created server-side so we can store its URL and reference and
// re-display it later, instead of leaving it on Checkout Pro's page. Settlement
// is NOT done here: the existing `payment` webhook posts the ledger entry when
// MP reports the ticket as approved, keyed by `external_reference`.

export const CASH_TICKET_EXPIRY_DAYS = 3;
export const CASH_PAYMENT_METHODS = ['rapipago', 'pagofacil'];

/** Expiry instant of a ticket created at `now` (S4: 3 days). */
export function cashTicketExpiry(now = new Date()) {
  return new Date(now.getTime() + CASH_TICKET_EXPIRY_DAYS * 24 * 60 * 60 * 1000);
}

// MP documents date_of_expiration with an explicit UTC offset.
function toMpDate(date) {
  return date.toISOString().replace('Z', '+00:00');
}

/**
 * Creates the cash ticket. The idempotency key is derived from the attempt id,
 * so a retried call for the same reserved attempt never issues a second ticket.
 *
 * @param {(path: string, init?: object) => Promise<any>} mpFetch
 * @param {{ attemptId: string, paymentMethodId: 'rapipago'|'pagofacil', amount: number|string,
 *           description: string, externalReference: string, payerEmail: string,
 *           expiresAt: Date, notificationUrl?: string }} params
 * @returns {Promise<{ mpPaymentId: string, status: string, ticketUrl: string, reference: string|null }>}
 */
export async function createCashTicket(mpFetch, params) {
  const { attemptId, paymentMethodId, amount, description, externalReference, payerEmail, expiresAt, notificationUrl } = params;

  if (!CASH_PAYMENT_METHODS.includes(paymentMethodId)) {
    throw new Error(`Cash ticket method must be one of: ${CASH_PAYMENT_METHODS.join(', ')}`);
  }

  const payment = await mpFetch('/v1/payments', {
    method: 'POST',
    headers: { 'X-Idempotency-Key': `cash-ticket:${attemptId}` },
    body: JSON.stringify({
      transaction_amount: Number(Number(amount).toFixed(2)),
      description,
      payment_method_id: paymentMethodId,
      payer: { email: payerEmail },
      external_reference: externalReference,
      date_of_expiration: toMpDate(expiresAt),
      ...(notificationUrl ? { notification_url: notificationUrl } : {}),
    }),
  });

  const ticketUrl = payment?.transaction_details?.external_resource_url;
  if (!payment?.id || !ticketUrl) {
    throw new Error('Mercado Pago did not return a cash ticket (missing payment id or ticket URL).');
  }

  return {
    mpPaymentId: String(payment.id),
    status: payment.status,
    ticketUrl,
    reference: payment.transaction_details.payment_method_reference_id ?? null,
  };
}
