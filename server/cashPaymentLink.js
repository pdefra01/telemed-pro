// server/cashPaymentLink.js
//
// Advisor / supervisor / admin action: send (WhatsApp/email) or copy the link
// that takes an affiliate to the app's Payments screen (/payments), where the
// affiliate chooses Rapipago or Pago Fácil (the cash ticket flow is reused
// unchanged; no ticket is created here and no Mercado Pago call is made).
// Ownership is decided by authorizeAdvisorAccess (admin skips it). Every attempt
// that passes the guard and the preconditions is recorded in
// payment_link_dispatches (who, what, channel, delivered).

import { authorizeAdvisorAccess } from './advisorAffiliateAccess.js';
import { normalizeEmail } from './adhesionEmail.js';
import { normalizeArgentinePhone } from './whatsapp.js';
import { deliverEmail, deliverWhatsApp, escapeHtml } from './cashTicketDelivery.js';
import { NOT_OWED_MESSAGES, NOT_OWED_DEFAULT } from './cashOwedTicket.js';

const CHANNELS = ['whatsapp', 'email', 'copy'];
// The app uses HashRouter: a path like /payments never reaches the router, so the link must carry the hash.
const PAYMENTS_ROUTE = '/#/payments';
const INSTRUCTION = 'Ingresá, elegí la sucursal y mostrá el código en ventanilla';
const fail = (status, error) => ({ status, body: { ok: false, error } });
const INTERNAL_ERROR = 'Error interno del servidor.';
const OWED_CHECK_ERROR = 'No se pudo verificar la cuota del afiliado. Intentá de nuevo en unos minutos.';
// The shared map (cashOwedTicket.js) speaks to the affiliate; here the audience
// is an advisor / admin, so the second-person messages are put in the third person.
const NOT_OWED_MESSAGES_FOR_STAFF = {
  ...NOT_OWED_MESSAGES,
  active_debit: 'El afiliado tiene el débito automático activo.',
  cancelled_affiliate: 'El afiliado no permite pagos en este momento.',
  suspended: 'El afiliado no permite pagos en este momento.',
};

async function recordDispatch(supabaseAdmin, row) {
  try {
    const { error } = await supabaseAdmin.from('payment_link_dispatches').insert(row);
    if (error) console.error('[cash-payment-link] Audit insert failed:', error.message);
  } catch (err) {
    console.error('[cash-payment-link] Audit insert failed:', err?.message);
  }
}

export function buildCashLinkUrl(publicAppUrl) {
  return `${String(publicAppUrl ?? '').replace(/\/+$/, '')}${PAYMENTS_ROUTE}`;
}

export function buildCashLinkWhatsAppMessage({ firstName, period, url }) {
  const greeting = firstName ? `Hola ${firstName},` : 'Hola,';
  return (
    `${greeting} ya podés pagar tu cuota ${period} de Medinex en efectivo en Rapipago o Pago Fácil.\n\n` +
    `${INSTRUCTION}:\n${url}`
  );
}

export function buildCashLinkEmail({ firstName, period, url }) {
  const name = firstName || 'afiliado';
  const subject = `Ya podés pagar tu cuota ${period} en efectivo - Medinex`;
  const text =
    `Hola ${name},\n\nya podés pagar tu cuota ${period} de Medinex en efectivo en Rapipago o Pago Fácil.\n\n` +
    `${INSTRUCTION}:\n${url}\n\nGracias por confiar en Medinex.`;
  const html = `
    <div style="font-family: 'Segoe UI', Arial, sans-serif; max-width: 480px; margin: 0 auto; background: #0f172a; color: #f1f5f9; border-radius: 16px; overflow: hidden;">
      <div style="background: linear-gradient(135deg, #10b981, #0d9488); padding: 32px; text-align: center;">
        <h1 style="margin: 0; font-size: 28px; letter-spacing: 0.05em;">MED<span style="color: #fff;">IN</span>EX</h1>
      </div>
      <div style="padding: 40px 32px;">
        <h2 style="margin: 0 0 8px; font-size: 20px; color: #f1f5f9;">¡Hola, ${escapeHtml(name)}!</h2>
        <p style="color: #94a3b8; font-size: 14px; line-height: 1.6;">Ya podés pagar tu cuota ${escapeHtml(period)} de Medinex en efectivo en Rapipago o Pago Fácil. ${INSTRUCTION}.</p>
        <div style="margin: 32px 0; text-align: center;">
          <a href="${escapeHtml(url)}" style="display: inline-block; background: #10b981; color: #0f172a; font-weight: 700; text-decoration: none; padding: 14px 28px; border-radius: 12px;">Pagar en efectivo</a>
        </div>
        <p style="color: #64748b; font-size: 12px; line-height: 1.6;">Si el botón no funciona, copiá y pegá este enlace en tu navegador:<br/><span style="word-break: break-all;">${escapeHtml(url)}</span></p>
      </div>
    </div>
  `;
  return { subject, text, html };
}

/**
 * @param {{ supabaseAdmin: any, publicAppUrl: string, createMailTransporter: Function, fromAddress: string, waha: any }} ctx
 * @param {{ callerId?: string, callerRole?: string, profileId?: string, channel?: 'whatsapp' | 'email' | 'copy' }} params
 * @returns {Promise<{ status: number, body: object }>}
 */
export async function sendCashPaymentLink(ctx, { callerId, callerRole, profileId, channel } = {}) {
  try {
    return await run(ctx, { callerId, callerRole, profileId, channel });
  } catch (err) {
    console.error('[cash-payment-link] Unexpected error:', err?.message);
    return fail(500, INTERNAL_ERROR);
  }
}

async function run(ctx, { callerId, callerRole, profileId, channel }) {
  const { supabaseAdmin } = ctx;
  if (!CHANNELS.includes(channel)) {
    return fail(400, 'El campo channel debe ser "whatsapp", "email" o "copy".');
  }
  if (!profileId) return fail(400, 'Falta el identificador del afiliado.');

  if (callerRole === 'admin') {
    // Admin: any affiliate, no ownership check.
  } else if (callerRole === 'advisor' || callerRole === 'supervisor') {
    const access = await authorizeAdvisorAccess(ctx, { callerId, profileId });
    if (!access.ok) return { status: access.status, body: access.body };
  } else {
    return fail(403, 'No tenés acceso a este afiliado.');
  }

  const { data: profile, error: profileError } = await supabaseAdmin
    .from('profiles')
    .select('id, first_name, last_name, full_name, email, phone')
    .eq('id', profileId)
    .maybeSingle();
  if (profileError) {
    console.error('[cash-payment-link] Profile lookup failed:', profileError.message);
    return fail(500, INTERNAL_ERROR);
  }
  if (!profile) return fail(404, 'No se encontró al afiliado.');

  // The DB decides what is owed (no invoice needed). Fail closed: an RPC error
  // or an empty result must never let a link go out.
  const { data: owed, error: owedError } = await supabaseAdmin.rpc('cash_owed_cuota', { p_profile_id: profileId });
  if (owedError || !owed || typeof owed !== 'object') {
    console.error('[cash-payment-link] cash_owed_cuota failed:', owedError?.message ?? 'empty result');
    return fail(502, OWED_CHECK_ERROR);
  }
  if (owed.owed !== true) return fail(409, NOT_OWED_MESSAGES_FOR_STAFF[owed.reason] ?? NOT_OWED_DEFAULT);
  if (!owed.period) {
    console.error('[cash-payment-link] cash_owed_cuota returned owed without a period');
    return fail(502, OWED_CHECK_ERROR);
  }

  const url = buildCashLinkUrl(ctx.publicAppUrl);
  const firstName = profile.first_name || (profile.full_name ? String(profile.full_name).split(' ')[0] : '');
  const fields = { firstName, period: owed.period, url };

  let result;
  if (channel === 'copy') {
    result = { status: 200, body: { ok: true, url } };
  } else if (channel === 'email') {
    if (!profile.email || !normalizeEmail(profile.email)) {
      result = fail(422, 'El afiliado no tiene un email válido cargado.');
    } else {
      const outcome = await deliverEmail(ctx, profile, buildCashLinkEmail(fields));
      result = outcome === 'sent'
        ? { status: 200, body: { ok: true, status: 'sent' } }
        : fail(502, 'No se pudo enviar el email. Intentá de nuevo en unos minutos.');
    }
  } else if (!profile.phone || !normalizeArgentinePhone(profile.phone)) {
    result = fail(422, 'El afiliado no tiene un teléfono válido cargado.');
  } else {
    const outcome = await deliverWhatsApp(ctx, profile, buildCashLinkWhatsAppMessage(fields));
    result = outcome === 'sent'
      ? { status: 200, body: { ok: true, status: 'sent' } }
      : fail(502, 'No se pudo enviar el mensaje de WhatsApp. Intentá de nuevo en unos minutos.');
  }

  await recordDispatch(supabaseAdmin, {
    actor_id: callerId,
    profile_id: profileId,
    channel,
    delivered: result.body?.ok === true,
  });

  return result;
}
