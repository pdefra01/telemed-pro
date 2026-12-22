// server/cashPaymentHandlers.js
//
// Cash tickets (Rapipago / Pago Facil) for monthly affiliate invoices and for
// the first payment of a sign-up (odd/tasks/rapipago-cash-payments.md, S1-S3).
// Same style as adhesionPayments.js: injected deps, `{ status, body }`, never
// throws. The open-attempt slot is claimed through the DB BEFORE calling MP so
// repeated clicks never stack tickets. Settlement is NOT done here: the
// existing `payment` webhook posts the ledger entry (S6).

import { resolveSellablePlan, requiresCheckoutPayment } from './pricing.js';
import { createCashTicket, cashTicketExpiry, CASH_PAYMENT_METHODS } from './cashPayments.js';

export const MP_ERROR = 'No se pudo generar el ticket de pago en efectivo. Intentá nuevamente.';

export const fail = (status, error) => ({ status, body: { ok: false, error } });

const ticketBody = (t) => ({ ok: true, ticket: t });

function payerEmailOf(request) {
  return request.titular_email?.trim() || `${String(request.titular_dni || '').trim()}@medinex-paciente.com`;
}

/**
 * Shared claim -> (re-serve | create at MP -> record | release) flow.
 * `target` is { invoiceId }, { adhesionRequestId } or { profileId, period }.
 */
export async function claimAndIssueTicket(ctx, { target, paymentMethodId, amount, externalReference, payerEmail, description, logTag, resolveRecipient }) {
  const { supabaseAdmin, mpFetch, publicAppUrl } = ctx;

  const expiresAt = cashTicketExpiry();
  const { data: claim, error: claimError } = target.period
    ? await supabaseAdmin.rpc('claim_cash_payment_period_attempt', {
      p_profile_id: target.profileId,
      p_period: target.period,
      p_payment_method_id: paymentMethodId,
      p_amount: amount,
      p_expires_at: expiresAt.toISOString(),
    })
    : await supabaseAdmin.rpc('claim_cash_payment_attempt', {
      p_invoice_id: target.invoiceId ?? null,
      p_adhesion_request_id: target.adhesionRequestId ?? null,
      p_payment_method_id: paymentMethodId,
      p_amount: amount,
      p_expires_at: expiresAt.toISOString(),
    });
  if (claimError || !claim) {
    console.error(`[${logTag}] claim_cash_payment_attempt failed:`, claimError?.message);
    return fail(502, MP_ERROR);
  }

  if (claim.claim === 'already_paid') {
    return fail(409, 'Esta deuda ya fue abonada.');
  }

  if (claim.claim === 'existing') {
    if (!claim.ticket_url) {
      return fail(409, 'El ticket está en proceso, reintentá en unos segundos.');
    }
    return {
      status: 200,
      body: ticketBody({
        paymentMethodId: claim.payment_method_id,
        ticketUrl: claim.ticket_url,
        reference: claim.payment_method_reference_id ?? null,
        expiresAt: claim.expires_at,
        status: claim.status,
      }),
    };
  }

  if (claim.claim !== 'reserved') {
    console.error(`[${logTag}] Unexpected claim result:`, claim.claim);
    return fail(502, MP_ERROR);
  }

  const release = async () => {
    try {
      await supabaseAdmin.rpc('release_cash_payment_attempt', { p_attempt_id: claim.attempt_id });
    } catch (err) {
      console.error(`[${logTag}] release_cash_payment_attempt failed:`, err?.message);
    }
  };

  let ticket;
  try {
    ticket = await createCashTicket(mpFetch, {
      attemptId: claim.attempt_id,
      paymentMethodId,
      amount,
      description,
      externalReference,
      payerEmail,
      expiresAt: new Date(claim.expires_at ?? expiresAt),
      ...(publicAppUrl ? { notificationUrl: `${publicAppUrl}/api/webhooks/mercadopago` } : {}),
    });
  } catch (err) {
    console.error(`[${logTag}] MP cash ticket creation failed:`, err?.message);
    await release();
    return fail(502, MP_ERROR);
  }

  let recorded;
  try {
    recorded = await supabaseAdmin.rpc('record_cash_payment_ticket', {
      p_attempt_id: claim.attempt_id,
      p_mp_payment_id: ticket.mpPaymentId,
      p_ticket_url: ticket.ticketUrl,
      p_reference: ticket.reference,
    });
  } catch (err) {
    recorded = { data: null, error: err };
  }
  if (recorded.error || recorded.data?.updated === false) {
    console.error(`[${logTag}] record_cash_payment_ticket failed:`, recorded.error?.message ?? 'not updated');
    // The ticket already exists at MP and can still be paid in cash. Cancel it
    // (best effort) before releasing the slot: a retry gets a new idempotency
    // key and would otherwise leave two payable tickets for one debt.
    try {
      await mpFetch(`/v1/payments/${ticket.mpPaymentId}`, {
        method: 'PUT',
        body: JSON.stringify({ status: 'cancelled' }),
      });
    } catch (err) {
      console.error(`[${logTag}] cancelling orphan MP ticket ${ticket.mpPaymentId} failed:`, err?.message);
    }
    await release();
    return fail(502, MP_ERROR);
  }

  const issued = {
    paymentMethodId,
    ticketUrl: ticket.ticketUrl,
    reference: ticket.reference,
    expiresAt: (claim.expires_at ? new Date(claim.expires_at) : expiresAt).toISOString(),
    status: ticket.status ?? 'pending',
  };
  const body = ticketBody(issued);
  const delivery = await deliverNewTicket(ctx, { resolveRecipient, ticket: issued, amount, logTag });
  if (delivery) body.delivery = delivery;
  return { status: 200, body };
}

/**
 * Best-effort delivery of a NEW ticket (never the re-serve path). The ticket is
 * already stored, so nothing here may throw or change the response status.
 * Returns undefined when no sender is wired (body stays exactly as before).
 */
async function deliverNewTicket(ctx, { resolveRecipient, ticket, amount, logTag }) {
  if (typeof ctx.sendCashTicket !== 'function') return undefined;
  try {
    const recipient = await resolveRecipient();
    const result = await ctx.sendCashTicket({ recipient, ticket, amount });
    return { email: result?.email ?? 'failed', whatsapp: result?.whatsapp ?? 'failed' };
  } catch (err) {
    console.error(`[${logTag}] cash ticket delivery failed:`, err?.message);
    return { email: 'failed', whatsapp: 'failed' };
  }
}

export const joinName = (first, last) => [first, last].filter(Boolean).join(' ').trim();

/**
 * Cash ticket for the caller's OWN monthly invoice (mirrors
 * POST /api/payments/checkout-preference).
 */
export async function createInvoiceCashTicket(ctx, { user, invoiceId, paymentMethodId } = {}) {
  const { supabaseAdmin } = ctx;
  if (!invoiceId || !paymentMethodId) return fail(400, 'Faltan los campos invoiceId y paymentMethodId.');
  if (!CASH_PAYMENT_METHODS.includes(paymentMethodId)) {
    return fail(400, 'El medio de pago debe ser rapipago o pagofacil.');
  }

  try {
    const { data: invoice, error: fetchError } = await supabaseAdmin
      .from('invoices')
      .select('*')
      .eq('id', invoiceId)
      .maybeSingle();
    if (fetchError) throw fetchError;
    if (!invoice) return fail(404, 'Factura no encontrada.');

    if (invoice.entity_type !== 'affiliate' || String(invoice.entity_id) !== String(user?.id)) {
      return fail(403, 'No autorizado para pagar esta factura.');
    }
    if (invoice.status !== 'issued') {
      return fail(409, `La factura no está en estado pagable (estado actual: ${invoice.status}).`);
    }

    return await claimAndIssueTicket(ctx, {
      target: { invoiceId: invoice.id },
      paymentMethodId,
      amount: invoice.total_amount,
      externalReference: `affiliate:${invoice.entity_id}:invoice:${invoice.id}`,
      payerEmail: user.email,
      description: `Medinex - Cuota ${invoice.period}`,
      logTag: 'payments/cash-ticket',
      resolveRecipient: async () => {
        let profile = null;
        try {
          const { data } = await supabaseAdmin
            .from('profiles')
            .select('email, phone, first_name, last_name, full_name')
            .eq('id', invoice.entity_id)
            .maybeSingle();
          profile = data;
        } catch (err) {
          console.error('[payments/cash-ticket] profile lookup for delivery failed:', err?.message);
        }
        return {
          email: profile?.email || user?.email || null,
          phone: profile?.phone || null,
          fullName: joinName(profile?.first_name, profile?.last_name) || profile?.full_name || null,
        };
      },
    });
  } catch (err) {
    console.error('[payments/cash-ticket] Unexpected error:', err?.message);
    return fail(500, 'Error al generar el ticket de pago.');
  }
}

/**
 * Cash ticket for the first payment of a sign-up (mirrors
 * createAdhesionCheckoutPreference validation). Does not touch
 * adhesion_requests.payment_status: the webhook owns that.
 */
export async function createAdhesionCashTicket(ctx, { adhesionRequestId, paymentMethodId } = {}) {
  const { supabaseAdmin } = ctx;
  if (!adhesionRequestId || !paymentMethodId) return fail(400, 'Faltan los campos adhesionRequestId y paymentMethodId.');
  if (!CASH_PAYMENT_METHODS.includes(paymentMethodId)) {
    return fail(400, 'El medio de pago debe ser rapipago o pagofacil.');
  }

  try {
    const { data: request, error: fetchError } = await supabaseAdmin
      .from('adhesion_requests')
      .select('titular_email, titular_phone, titular_first_name, titular_last_name, titular_name, titular_dni, plan_type, plan_id, payment_method, payment_status')
      .eq('id', adhesionRequestId)
      .single();
    if (fetchError || !request) {
      console.error('[adhesion/cash-ticket] Adhesion request not found:', fetchError?.message);
      return fail(404, 'No se encontró la solicitud de adhesión.');
    }

    const plan = await resolveSellablePlan(supabaseAdmin, { planType: request.plan_type, paymentMethod: request.payment_method, planId: request.plan_id });
    if (!plan) {
      console.error('[adhesion/cash-ticket] No plan resolved for adhesion', adhesionRequestId);
      return fail(500, 'No se pudo resolver el plan de la solicitud.');
    }
    if (!requiresCheckoutPayment(request.payment_method, plan.plan_kind)) {
      return fail(400, 'Este medio de pago se abona con suscripción, no con un pago único.');
    }
    if (request.payment_status === 'approved') {
      return fail(409, 'El primer pago de esta solicitud ya fue acreditado.');
    }

    return await claimAndIssueTicket(ctx, {
      target: { adhesionRequestId },
      paymentMethodId,
      amount: plan.monthly_cost,
      // Correlation contract for the `payment` webhook (mercadopago.js).
      externalReference: `adhesion:${adhesionRequestId}:checkout`,
      payerEmail: payerEmailOf(request),
      description: `Medinex - ${plan.name} - Primer pago`,
      logTag: 'adhesion/cash-ticket',
      resolveRecipient: async () => ({
        email: request.titular_email?.trim() || null,
        phone: request.titular_phone || null,
        fullName: joinName(request.titular_first_name, request.titular_last_name) || request.titular_name || null,
      }),
    });
  } catch (err) {
    console.error('[adhesion/cash-ticket] Unexpected error:', err?.message);
    return fail(502, MP_ERROR);
  }
}
