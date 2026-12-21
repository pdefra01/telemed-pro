// server/cashLinkCampaign.js
//
// Admin action run with the monthly billing cycle: sends the cash payment link
// (the /payments screen where the affiliate picks Rapipago or Pago Fácil) to
// every affiliate with a plan who OWES the period and has no active automatic
// debit, with or without an issued invoice
// (odd/tasks/cash-payment-without-invoice.md, S1, S4, S6).
//
// - The DB decides who owes: list_cash_link_candidates (built on cash_owed_cuota;
//   excludes cancelled, suspended, active debit, nothing owed and already notified).
// - Reuses the message builders of cashPaymentLink.js and the transports of
//   cashTicketDelivery.js; no ticket is created, no Mercado Pago call is made.
// - Idempotent per (profile, period): claim_cash_link_period_notification /
//   finish_cash_link_period_notification (table cash_link_notifications), so the
//   same affiliate is never notified twice for the same period.
// - Best effort: recipients are processed sequentially and each one is wrapped
//   so a failure marks it 'failed' (re-claimable on a later run) and the loop goes on.
// - `sendCashLinksForPeriod` NEVER throws and logs only masked recipients.

import { maskEmail } from './adhesionEmail.js';
import { deliverEmail, deliverWhatsApp, maskPhone } from './cashTicketDelivery.js';
import { buildCashLinkUrl, buildCashLinkEmail, buildCashLinkWhatsAppMessage } from './cashPaymentLink.js';

const PERIOD_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const MAX_CANDIDATES = 500;
const CHUNK = 100;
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

  // Fail closed: if the owing list cannot be read nothing is sent.
  const { data: listed, error: listError } = await supabaseAdmin.rpc('list_cash_link_candidates', {
    p_period: period,
    p_limit: MAX_CANDIDATES,
  });
  if (listError || !listed || typeof listed !== 'object' || !Array.isArray(listed.candidates)) {
    console.error('[cash-link-campaign] Candidates query failed:', listError?.message ?? 'malformed result');
    return fail(502, 'No se pudo consultar a los afiliados con cuota pendiente. No se envió ningún link.');
  }
  const candidates = listed.candidates;
  const truncated = listed.truncated === true;
  const excluded = Number(listed.excluded_active_debit) || 0;

  const profiles = new Map();
  for (const ids of chunks([...new Set(candidates.map((c) => c.profile_id))])) {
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
    total: candidates.length,
    sent: 0,
    skipped: 0,
    failed: 0,
    already_notified: 0,
    excluded_active_debit: excluded,
    truncated,
  };

  if (dryRun) {
    // Nothing is claimed, sent or recorded; contacts are masked.
    summary.candidates = candidates.map((candidate) => {
      const profile = profiles.get(candidate.profile_id);
      return {
        profile_id: candidate.profile_id,
        period: candidate.period,
        amount: candidate.amount,
        email: maskEmail(String(profile?.email ?? '')),
        phone: maskPhone(profile?.phone),
        has_contact: Boolean(String(profile?.email ?? '').trim() || String(profile?.phone ?? '').trim()),
      };
    });
    return { status: 200, body: summary };
  }

  const url = buildCashLinkUrl(ctx.publicAppUrl);
  for (const candidate of candidates) {
    const outcome = await processCandidate(ctx, candidate, profiles.get(candidate.profile_id), url);
    summary[outcome] += 1;
  }
  return { status: 200, body: summary };
}

/** @returns {Promise<'sent'|'skipped'|'failed'|'already_notified'>} Never throws. */
async function processCandidate(ctx, candidate, profile, url) {
  const { supabaseAdmin } = ctx;
  const { profile_id: profileId, period } = candidate;
  let claimed = false;
  try {
    const { data, error } = await supabaseAdmin.rpc('claim_cash_link_period_notification', {
      p_profile_id: profileId,
      p_period: period,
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
    await finish(supabaseAdmin, profileId, period, status, email, whatsapp);
    return status;
  } catch (err) {
    console.error('[cash-link-campaign] Recipient failed:', err?.message);
    if (claimed) {
      try {
        await finish(supabaseAdmin, profileId, period, 'failed', 'failed', 'failed');
      } catch (finishErr) {
        console.error('[cash-link-campaign] Could not mark failed:', finishErr?.message);
      }
    }
    return 'failed';
  }
}

async function finish(supabaseAdmin, profileId, period, status, email, whatsapp) {
  const { error } = await supabaseAdmin.rpc('finish_cash_link_period_notification', {
    p_profile_id: profileId,
    p_period: period,
    p_status: status,
    p_email_status: email,
    p_whatsapp_status: whatsapp,
  });
  if (error) throw new Error(error.message || 'finish failed');
}
