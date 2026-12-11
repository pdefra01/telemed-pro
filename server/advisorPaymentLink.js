// server/advisorPaymentLink.js
//
// Advisor / supervisor action: send (WhatsApp/email) or copy the Mercado Pago
// subscription link of an affiliate they own. Ownership is decided by
// authorizeAdvisorAccess; delivery reuses the admin/adhesion pipeline
// (adhesionPaymentLinkDelivery.js). Every attempt that passes the guard is
// recorded in payment_link_dispatches (who, what, channel, delivered).

import { sendAdhesionPaymentLink, createAdhesionPaymentUrl } from './adhesionPaymentLinkDelivery.js';
import { authorizeAdvisorAccess } from './advisorAffiliateAccess.js';

const CHANNELS = ['whatsapp', 'email', 'copy'];
const fail = (status, error) => ({ status, body: { ok: false, error } });
const INTERNAL_ERROR = 'Error interno del servidor.';

async function recordDispatch(supabaseAdmin, row) {
  try {
    const { error } = await supabaseAdmin.from('payment_link_dispatches').insert(row);
    if (error) console.error('[advisor/payment-link] Audit insert failed:', error.message);
  } catch (err) {
    console.error('[advisor/payment-link] Audit insert failed:', err?.message);
  }
}

/**
 * @param {Parameters<typeof sendAdhesionPaymentLink>[0]} ctx
 * @param {{ callerId?: string, profileId?: string, adhesionRequestId?: string, channel?: 'whatsapp' | 'email' | 'copy' }} params
 */
export async function sendAdvisorPaymentLink(ctx, { callerId, profileId, adhesionRequestId, channel } = {}) {
  if (!CHANNELS.includes(channel)) {
    return fail(400, 'El campo channel debe ser "whatsapp", "email" o "copy".');
  }

  const access = await authorizeAdvisorAccess(ctx, { callerId, profileId, adhesionRequestId });
  if (!access.ok) return { status: access.status, body: access.body };

  let requestId = adhesionRequestId;
  if (profileId) {
    const { data: request, error: requestError } = await ctx.supabaseAdmin
      .from('adhesion_requests')
      .select('id')
      .eq('approved_profile_id', profileId)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (requestError) {
      console.error('[advisor/payment-link] Adhesion request lookup failed:', requestError.message);
      return fail(500, INTERNAL_ERROR);
    }
    if (!request) return fail(404, 'Este afiliado no tiene una solicitud de adhesión asociada.');
    requestId = request.id;
  }

  // payment_failed counts as active, like the enrollment logic: the debit
  // exists and MP keeps retrying it.
  const subscriptionKey = profileId
    ? `profile_id.eq.${profileId},adhesion_request_id.eq.${requestId}`
    : `adhesion_request_id.eq.${requestId}`;
  const { data: authorized, error: subscriptionError } = await ctx.supabaseAdmin
    .from('affiliate_payment_subscriptions')
    .select('status')
    .or(subscriptionKey)
    .in('status', ['authorized', 'payment_failed'])
    .limit(1)
    .maybeSingle();
  // Fail closed: a failed check must never let a link go out to an active debit.
  if (subscriptionError) {
    console.error('[advisor/payment-link] Subscription check failed:', subscriptionError.message);
    return fail(500, INTERNAL_ERROR);
  }
  if (authorized) return fail(409, 'El afiliado ya tiene el débito automático activo.');

  let result;
  try {
    if (channel === 'copy') {
      const created = await createAdhesionPaymentUrl(ctx, { adhesionRequestId: requestId });
      result = created.status === 200
        ? { status: 200, body: { ok: true, paymentUrl: created.paymentUrl } }
        : { status: created.status, body: created.body };
    } else {
      result = await sendAdhesionPaymentLink(ctx, { adhesionRequestId: requestId, channel });
    }
  } catch (err) {
    console.error('[advisor/payment-link] Delivery threw:', err?.message);
    result = fail(500, INTERNAL_ERROR);
  }

  await recordDispatch(ctx.supabaseAdmin, {
    actor_id: callerId,
    profile_id: profileId ?? null,
    adhesion_request_id: requestId,
    channel,
    delivered: result.body?.ok === true,
  });

  return result;
}
