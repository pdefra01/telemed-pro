// server/cashLinkCampaign.js
//
// Admin action run with the monthly billing cycle: sends the cash payment link
// (the /payments screen where the affiliate picks Rapipago or Pago Fácil) to
// every affiliate with an ISSUED invoice for the period and NO active automatic
// debit (odd/tasks/cash-payment-link-send.md, S2, S5, S8).
//
// - Reuses the message builders of cashPaymentLink.js and the transports of
//   cashTicketDelivery.js; no ticket is created, no Mercado Pago call is made.
// - Idempotent per invoice: claim_cash_link_notification / finish_cash_link_notification
//   (table cash_link_notifications) so the same invoice is never notified twice.
// - Best effort: recipients are processed sequentially and each one is wrapped
//   so a failure marks it 'failed' (re-claimable on a later run) and the loop goes on.
// - `sendCashLinksForPeriod` NEVER throws and logs only masked recipients.

import { maskEmail } from './adhesionEmail.js';
import { deliverEmail, deliverWhatsApp, maskPhone } from './cashTicketDelivery.js';
import { buildCashLinkUrl, buildCashLinkEmail, buildCashLinkWhatsAppMessage } from './cashPaymentLink.js';

const PERIOD_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const MAX_INVOICES = 500;
const CHUNK = 100;
// payment_failed counts as active: the debit exists and MP keeps retrying it.
const ACTIVE_DEBIT_STATUSES = ['authorized', 'payment_failed'];
const INTERNAL_ERROR = 'Error interno del servidor.';
const fail = (status, error) => ({ status, body: { ok: false, error } });

const chunks = (list) => {
  const out = [];
  for (let i = 0; i < list.length; i += CHUNK) out.push(list.slice(i, i + CHUNK));
  return out;
};

/**
 * @param {{ supabaseAdmin: any, publicAppUrl: string, createMailTransporter: Function, fromAddress: string, waha: any }} ctx
 * @param {{ period?: string, dryRun?: boolean }} params
 * @returns {Promise<{ status: number, body: object }>}
 */
export async function sendCashLinksForPeriod(ctx, { period, dryRun = false } = {}) {
  try {
    return await run(ctx, { period, dryRun: dryRun === true });
  } catch (err) {
    console.error('[cash-link-campaign] Unexpected error:', err?.message);
    return fail(500, INTERNAL_ERROR);
  }
}

async function run(ctx, { period, dryRun }) {
  const { supabaseAdmin } = ctx;
  if (typeof period !== 'string' || !PERIOD_RE.test(period)) {
    return fail(400, 'El período debe tener el formato AAAA-MM (por ejemplo 2026-12).');
  }

  // One extra row tells us whether the cap cut the list.
  const { data: invoiceRows, error: invoiceError } = await supabaseAdmin
    .from('invoices')
    .select('id, entity_id, period')
    .eq('entity_type', 'affiliate')
    .eq('status', 'issued')
    .eq('period', period)
    .order('created_at', { ascending: true })
    .limit(MAX_INVOICES + 1);
  if (invoiceError) {
    console.error('[cash-link-campaign] Invoice query failed:', invoiceError.message);
    return fail(502, 'No se pudieron consultar las facturas. No se envió ningún link.');
  }
  const all = invoiceRows ?? [];
  const truncated = all.length > MAX_INVOICES;
  const invoices = all.slice(0, MAX_INVOICES);
  const profileIds = [...new Set(invoices.map((i) => i.entity_id))];

  // Active automatic debit -> excluded. Fail closed: if the check cannot be
  // done nothing is sent.
  const activeIds = new Set();
  for (const ids of chunks(profileIds)) {
    const { data, error } = await supabaseAdmin
      .from('affiliate_payment_subscriptions')
      .select('profile_id, status')
      .in('profile_id', ids)
      .in('status', ACTIVE_DEBIT_STATUSES);
    if (error) {
      console.error('[cash-link-campaign] Subscription check failed:', error.message);
      return fail(502, 'No se pudo verificar el débito automático. No se envió ningún link.');
    }
    for (const row of data ?? []) activeIds.add(row.profile_id);
  }

  const candidates = invoices.filter((i) => !activeIds.has(i.entity_id));
  const excluded = invoices.length - candidates.length;

  const profiles = new Map();
  for (const ids of chunks([...new Set(candidates.map((i) => i.entity_id))])) {
    const { data, error } = await supabaseAdmin
      .from('profiles')
      .select('id, first_name, last_name, full_name, email, phone')
      .in('id', ids);
    if (error) {
      console.error('[cash-link-campaign] Profile query failed:', error.message);
      return fail(502, 'No se pudieron consultar los afiliados. No se envió ningún link.');
    }
    for (const row of data ?? []) profiles.set(row.id, row);
  }

  const summary = {
    ok: true,
    period,
    dryRun,
    total: invoices.length,
    sent: 0,
    skipped: 0,
    failed: 0,
    already_notified: 0,
    excluded_active_debit: excluded,
    truncated,
  };

  if (dryRun) {
    // Nothing is claimed, sent or recorded; contacts are masked.
    summary.candidates = candidates.map((invoice) => {
      const profile = profiles.get(invoice.entity_id);
      return {
        invoice_id: invoice.id,
        profile_id: invoice.entity_id,
        email: maskEmail(String(profile?.email ?? '')),
        phone: maskPhone(profile?.phone),
        has_contact: Boolean(String(profile?.email ?? '').trim() || String(profile?.phone ?? '').trim()),
      };
    });
    return { status: 200, body: summary };
  }

  const url = buildCashLinkUrl(ctx.publicAppUrl);
  for (const invoice of candidates) {
    const outcome = await processInvoice(ctx, invoice, profiles.get(invoice.entity_id), period, url);
    summary[outcome] += 1;
  }
  return { status: 200, body: summary };
}

/** @returns {Promise<'sent'|'skipped'|'failed'|'already_notified'>} Never throws. */
async function processInvoice(ctx, invoice, profile, period, url) {
  const { supabaseAdmin } = ctx;
  let claimed = false;
  try {
    const { data, error } = await supabaseAdmin.rpc('claim_cash_link_notification', {
      p_invoice_id: invoice.id,
      p_profile_id: invoice.entity_id,
    });
    if (error) throw new Error(error.message || 'claim failed');
    if (data !== true) return 'already_notified';
    claimed = true;

    const recipient = profile ?? {};
    const firstName = recipient.first_name || (recipient.full_name ? String(recipient.full_name).split(' ')[0] : '');
    const fields = { firstName, period, url };
    const email = await deliverEmail(ctx, recipient, buildCashLinkEmail(fields));
    const whatsapp = await deliverWhatsApp(ctx, recipient, buildCashLinkWhatsAppMessage(fields));

    // Any delivered channel counts as sent so the affiliate is never messaged
    // twice; only when every attempted channel failed is it re-claimable.
    const status = [email, whatsapp].includes('sent')
      ? 'sent'
      : [email, whatsapp].includes('failed') ? 'failed' : 'skipped';
    await finish(supabaseAdmin, invoice.id, status, email, whatsapp);
    return status;
  } catch (err) {
    console.error('[cash-link-campaign] Recipient failed:', err?.message);
    if (claimed) {
      try {
        await finish(supabaseAdmin, invoice.id, 'failed', 'failed', 'failed');
      } catch (finishErr) {
        console.error('[cash-link-campaign] Could not mark failed:', finishErr?.message);
      }
    }
    return 'failed';
  }
}

async function finish(supabaseAdmin, invoiceId, status, email, whatsapp) {
  const { error } = await supabaseAdmin.rpc('finish_cash_link_notification', {
    p_invoice_id: invoiceId,
    p_status: status,
    p_email_status: email,
    p_whatsapp_status: whatsapp,
  });
  if (error) throw new Error(error.message || 'finish failed');
}
