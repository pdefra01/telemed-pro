// server/adhesionPaymentLinkDelivery.js
//
// M4 (odd/adhesion-payment-link-delivery): thin composition endpoint for
// POST /api/adhesion/:id/send-payment-link. It never reimplements Mercado
// Pago calls or channel delivery — it only:
//   1. re-fetches (or creates) a fresh init point the same way the client
//      already does today, via the existing idempotent
//      createAdhesionPreapproval / createAdhesionCheckoutPreference
//      (server/adhesionPayments.js), choosing between them with the same
//      requiresCheckoutPayment(payment_method, plan.plan_kind) branch those
//      functions already use internally;
//   2. dispatches that init point through the requested channel via the
//      existing sendPaymentLinkViaWhatsApp (server/whatsapp.js) or
//      sendPaymentLinkEmail (server/affiliateActivation.js), and returns
//      whichever `{ status, body }` that channel function produced.

import { resolveSellablePlan, requiresCheckoutPayment } from './pricing.js';
import { createAdhesionPreapproval, createAdhesionCheckoutPreference } from './adhesionPayments.js';
import { sendPaymentLinkViaWhatsApp } from './whatsapp.js';
import { sendPaymentLinkEmail } from './affiliateActivation.js';

const CHANNELS = ['whatsapp', 'email'];

const fail = (status, error) => ({ status, body: { ok: false, error } });

const GENERIC_DELIVERY_ERROR = 'No pudimos enviar el enlace. Reintentá en unos minutos.';

const DELIVERY_ERRORS = {
  session_not_ready: 'El servicio de WhatsApp no está disponible en este momento. Probá con otro medio o reintentá más tarde.',
  invalid_phone: 'El teléfono del titular no es válido para WhatsApp. Revisalo o usá otro medio.',
  invalid_email: 'El email del titular no es válido. Revisalo o usá otro medio.',
};

/**
 * The channel functions answer `{ status: 'sent' | 'failed' | 'already_sent', reason? }`,
 * shared with the prescription delivery. The adhesion form reads `{ ok, error }`, so the
 * channel outcome is translated here instead of leaking the internal reason codes.
 */
function toClientResult({ status, body }) {
  if (body?.status === 'sent') return { status, body: { ok: true, status: 'sent' } };
  if (body?.status === 'already_sent') {
    return {
      status,
      body: { ok: false, status: 'already_sent', error: 'El enlace ya se envió hace instantes. Esperá un minuto antes de reenviarlo.' },
    };
  }
  return {
    status,
    body: { ok: false, status: 'failed', error: DELIVERY_ERRORS[body?.reason] || GENERIC_DELIVERY_ERROR },
  };
}

/** Same fallback chain used by sendPaymentLinkViaWhatsApp's WhatsApp text. */
function titularFullName(request) {
  return (
    [request.titular_first_name, request.titular_last_name].filter(Boolean).join(' ').trim() ||
    request.titular_name ||
    undefined
  );
}

/**
 * Resolves (creating when needed) the Mercado Pago payment URL of an adhesion
 * request. Shared by the delivery below and by the advisor "copy link" action,
 * so it never leaves this module's idempotent preapproval/preference choice.
 *
 * @returns {Promise<{ status: number, body: any, request?: any, paymentUrl?: string }>}
 *   On success `status` is 200 and `request`/`paymentUrl` are set; otherwise
 *   `{ status, body }` is the failure to return to the client.
 */
export async function createAdhesionPaymentUrl(ctx, { adhesionRequestId } = {}) {
  const { supabaseAdmin, mpFetch, publicAppUrl, nextBillingDate } = ctx;

  const { data: request, error: fetchError } = await supabaseAdmin
    .from('adhesion_requests')
    .select('titular_email, titular_phone, titular_first_name, titular_last_name, titular_name, plan_type, plan_id, payment_method')
    .eq('id', adhesionRequestId)
    .maybeSingle();

  if (fetchError || !request) {
    console.error('[adhesion/send-payment-link] Adhesion request not found:', fetchError?.message);
    return fail(404, 'No se encontró la solicitud de adhesión.');
  }

  const plan = await resolveSellablePlan(supabaseAdmin, { planType: request.plan_type, paymentMethod: request.payment_method, planId: request.plan_id });
  if (!plan) {
    console.error('[adhesion/send-payment-link] No plan resolved for adhesion', adhesionRequestId);
    return fail(500, 'No se pudo resolver el plan de la solicitud.');
  }

  const mpResult = requiresCheckoutPayment(request.payment_method, plan.plan_kind)
    ? await createAdhesionCheckoutPreference({ supabaseAdmin, mpFetch, publicAppUrl }, { adhesionRequestId })
    : await createAdhesionPreapproval({ supabaseAdmin, mpFetch, publicAppUrl, nextBillingDate }, { adhesionRequestId });

  if (mpResult.status !== 200) {
    return mpResult;
  }

  return { status: 200, body: { ok: true }, request, paymentUrl: mpResult.body.initPoint };
}

/**
 * Sends the Mercado Pago payment link of an adhesion request through the
 * requested channel. Public, no auth — mirrors /api/adhesion/preapproval
 * (the adhesion form itself is public).
 *
 * @param {{ supabaseAdmin: any, mpFetch: Function, publicAppUrl: string, nextBillingDate: (day: number) => string, waha: any, createMailTransporter: Function, fromAddress: string }} ctx
 * @param {{ adhesionRequestId?: string, channel?: 'whatsapp' | 'email' }} params
 */
export async function sendAdhesionPaymentLink(ctx, { adhesionRequestId, channel } = {}) {
  const { supabaseAdmin, waha, createMailTransporter, fromAddress } = ctx;

  if (!CHANNELS.includes(channel)) {
    return fail(400, 'El campo channel debe ser "whatsapp" o "email".');
  }

  const created = await createAdhesionPaymentUrl(ctx, { adhesionRequestId });
  if (created.status !== 200) {
    return created;
  }
  const { request, paymentUrl } = created;

  if (channel === 'whatsapp') {
    return toClientResult(await sendPaymentLinkViaWhatsApp({ supabaseAdmin, waha }, { adhesionRequestId, paymentUrl }));
  }

  return toClientResult(
    await sendPaymentLinkEmail(
      { supabaseAdmin, createMailTransporter, fromAddress },
      {
        adhesionRequestId,
        email: request.titular_email,
        fullName: titularFullName(request),
        paymentUrl,
      }
    )
  );
}
