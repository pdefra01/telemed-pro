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

export const APPLY_DISCOUNT_INVALID = 'El campo applyDiscount debe ser verdadero o falso.';

const DISCOUNT_OUTCOMES = {
  granted: null,
  already_granted: null,
  revoked: null,
  not_granted: null,
  already_subscribed: [409, 'El afiliado ya tiene una suscripcion activa: no se puede modificar el descuento.'],
  no_discount_available: [400, 'Este plan no admite descuento.'],
  forbidden: [403, 'No tenés acceso a este afiliado.'],
  not_found: [404, 'No se encontro la solicitud de adhesion.'],
};

/**
 * Grants/revokes the $5.000 discount (set_price_discount RPC, which re-checks
 * the grantor role and that nothing is subscribed). Returns null to continue
 * the send flow, or a { status, body } failure. Unknown outcomes fail closed.
 */
export async function applyPriceDiscount(supabaseAdmin, { requestId, applyDiscount, grantedBy }) {
  const { data: outcome, error } = await supabaseAdmin.rpc('set_price_discount', {
    p_request_id: requestId,
    p_apply: applyDiscount,
    p_granted_by: grantedBy,
  });
  if (error) {
    console.error('[payment-link] set_price_discount failed:', error.message);
    return fail(500, INTERNAL_ERROR);
  }
  if (!Object.hasOwn(DISCOUNT_OUTCOMES, outcome)) {
    console.error('[payment-link] set_price_discount returned an unknown outcome:', outcome);
    return fail(500, INTERNAL_ERROR);
  }
  const failure = DISCOUNT_OUTCOMES[outcome];
  return failure ? fail(failure[0], failure[1]) : null;
}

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
 * @param {{ callerId?: string, profileId?: string, adhesionRequestId?: string, channel?: 'whatsapp' | 'email' | 'copy', applyDiscount?: boolean }} params
 */
export async function sendAdvisorPaymentLink(ctx, { callerId, profileId, adhesionRequestId, channel, applyDiscount } = {}) {
  if (!CHANNELS.includes(channel)) {
    return fail(400, 'El campo channel debe ser "whatsapp", "email" o "copy".');
  }
  if (applyDiscount !== undefined && typeof applyDiscount !== 'boolean') {
    return fail(400, APPLY_DISCOUNT_INVALID);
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

  if (typeof applyDiscount === 'boolean') {
    const discountFailure = await applyPriceDiscount(ctx.supabaseAdmin, { requestId, applyDiscount, grantedBy: callerId });
    if (discountFailure) return discountFailure;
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
