// server/debitPaymentAlert.js
//
// Best-effort WhatsApp alert to admin phones when a débito automático payment
// posts to the ledger. Phones come from DEBIT_PAYMENT_ALERT_PHONES
// (comma-separated); unset/empty = feature off. NEVER throws and never logs a
// full phone number.
import { normalizeArgentinePhone } from './whatsapp.js';
import { formatReceiptNumber } from './paymentReceipt.js';

const LOG = '[debitPaymentAlert]';
const ENV_NAME = 'DEBIT_PAYMENT_ALERT_PHONES';

/** Last 4 digits only, safe for logs. */
const mask = (phone) => `***${String(phone).slice(-4)}`;
export const maskPhone = mask;

/**
 * @returns {{ phones: string[] }} normalized, deduplicated phones. Invalid
 * entries are skipped with a log line that carries no digits of the entry.
 */
export function parseAlertPhones(raw, { logger = console } = {}) {
  const phones = [];
  const entries = String(raw ?? '').split(',').map((entry) => entry.trim()).filter(Boolean);
  entries.forEach((entry, index) => {
    const phone = normalizeArgentinePhone(entry);
    if (!phone) {
      logger.warn?.(`${LOG} ${ENV_NAME} entry #${index + 1} is not a valid phone, skipped`);
      return;
    }
    if (!phones.includes(phone)) phones.push(phone);
  });
  return { phones };
}

function formatAmount(amount) {
  const [intPart, decPart] = Number(amount).toFixed(2).replace(/0+$/, '').replace(/\.$/, '').split('.');
  const grouped = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  return `$${grouped}${decPart ? `,${decPart}` : ''}`;
}

function formatDate(isoDate) {
  const date = new Date(isoDate);
  if (!isoDate || Number.isNaN(date.getTime())) return null;
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-GB', {
      timeZone: 'America/Argentina/Buenos_Aires', day: '2-digit', month: '2-digit', year: 'numeric',
    }).formatToParts(date).map((p) => [p.type, p.value])
  );
  return `${parts.day}/${parts.month}/${parts.year}`;
}

/** Pure builder of the single WhatsApp text. Optional lines are omitted when empty. */
export function buildDebitPaymentAlertMessage({ fullName, dni, planName, amount, period, receiptNumber, paidAt } = {}) {
  const date = formatDate(paidAt);
  return [
    '✅ Pago por débito automático acreditado',
    `Afiliado: ${fullName || 'sin nombre'}`,
    dni ? `DNI: ${dni}` : null,
    planName ? `Plan: ${planName}` : null,
    `Monto: ${formatAmount(amount)}`,
    period ? `Período: ${period}` : null,
    receiptNumber ? `Recibo N°: ${receiptNumber}` : null,
    date ? `Fecha: ${date}` : null,
  ].filter(Boolean).join('\n');
}

/** Pure builder of the rejection alert. Optional lines are omitted when empty. */
export function buildDebitRejectionAlertMessage({ fullName, linked = true, dni, planName, amount, attempt, reason, occurredAt, preapprovalRef } = {}) {
  const date = formatDate(occurredAt);
  let who;
  if (fullName) who = linked ? `Afiliado: ${fullName}` : `Afiliado sin vincular: ${fullName}`;
  else who = linked ? 'Afiliado: sin nombre' : 'Afiliado sin vincular';
  const hasAmount = amount !== null && amount !== undefined && amount !== '' && Number.isFinite(Number(amount));
  return [
    '⚠️ Débito automático rechazado',
    who,
    dni ? `DNI: ${dni}` : null,
    planName ? `Plan: ${planName}` : null,
    hasAmount ? `Monto: ${formatAmount(amount)}` : null,
    attempt ? `Intento ${attempt}` : null,
    reason ? `Motivo: ${reason}` : null,
    preapprovalRef ? `Suscripción MP: ${preapprovalRef}` : null,
    date ? `Fecha: ${date}` : null,
  ].filter(Boolean).join('\n');
}

/** Sends `text` to every phone; a failing phone is logged (masked) and skipped. */
async function sendToAll({ waha, phones, text, logger }) {
  for (const phone of phones) {
    try {
      await waha.sendText({ phone, text });
    } catch (err) {
      logger.error(`${LOG} WhatsApp alert to ${mask(phone)} failed:`, err?.message || String(err));
    }
  }
}

/** One lookup that never throws: null on error or when the row is missing. */
async function safeRow(logger, label, run) {
  try {
    const { data } = await run();
    return data || null;
  } catch (err) {
    logger.error(`${LOG} ${label} lookup failed:`, err?.message || String(err));
    return null;
  }
}

/**
 * Builds `notifyDebitRejection({ preapprovalId, authorizedPaymentId, paymentStatus, statusDetail })`,
 * or null when there is no waha client or no phone (feature off). Reads the subscription
 * row AFTER the failure counter was incremented, so `failure_count` is the attempt number.
 */
export function createDebitRejectionNotifier({ supabaseAdmin, waha, phones, logger = console }) {
  if (!waha || !phones?.length) return null;

  return async function notifyDebitRejection({ preapprovalId, statusDetail } = {}) {
    try {
      const sub = await safeRow(logger, 'subscription', () => supabaseAdmin
        .from('affiliate_payment_subscriptions')
        .select('profile_id, adhesion_request_id, discounted_monthly_cost, failure_count')
        .eq('mp_preapproval_id', preapprovalId)
        .maybeSingle());

      let who = { linked: false, fullName: null, dni: null, planName: null };
      if (sub?.profile_id) {
        const profile = await safeRow(logger, 'profile', () => supabaseAdmin
          .from('profiles')
          .select('first_name, last_name, full_name, dni, plan_name')
          .eq('id', sub.profile_id)
          .maybeSingle());
        if (profile) {
          who = {
            linked: true,
            fullName: `${profile.first_name || ''} ${profile.last_name || ''}`.trim() || profile.full_name || null,
            dni: profile.dni || null,
            planName: profile.plan_name || null,
          };
        }
      } else if (sub?.adhesion_request_id) {
        const adhesion = await safeRow(logger, 'adhesion', () => supabaseAdmin
          .from('adhesion_requests')
          .select('titular_name, titular_dni, plan_type')
          .eq('id', sub.adhesion_request_id)
          .maybeSingle());
        if (adhesion) {
          who = { linked: false, fullName: adhesion.titular_name || null, dni: adhesion.titular_dni || null, planName: adhesion.plan_type || null };
        }
      }

      const noData = !who.fullName && !who.dni;
      const text = buildDebitRejectionAlertMessage({
        ...who,
        amount: sub?.discounted_monthly_cost ?? null,
        attempt: sub?.failure_count || null,
        reason: statusDetail || null,
        occurredAt: new Date().toISOString(),
        preapprovalRef: noData && preapprovalId ? mask(preapprovalId) : null,
      });
      await sendToAll({ waha, phones, text, logger });
    } catch (err) {
      logger.error(`${LOG} rejection alert failed:`, err?.message || String(err));
    }
  };
}

/**
 * Builds `notifyDebitPayment({ movementId })`, or null when there is no waha
 * client or no phone (feature off).
 */
export function createDebitPaymentNotifier({ supabaseAdmin, waha, phones, logger = console }) {
  if (!waha || !phones?.length) return null;

  return async function notifyDebitPayment({ movementId }) {
    try {
      const { data: movement } = await supabaseAdmin
        .from('affiliate_account_movements')
        .select('id, entity_id, amount, receipt_number, invoice_id, created_at')
        .eq('id', movementId)
        .maybeSingle();
      if (!movement) return;

      const { data: profile } = await supabaseAdmin
        .from('profiles')
        .select('first_name, last_name, full_name, dni, plan_name')
        .eq('id', movement.entity_id)
        .maybeSingle();

      let period = null;
      if (movement.invoice_id) {
        const { data: invoice } = await supabaseAdmin
          .from('invoices')
          .select('period')
          .eq('id', movement.invoice_id)
          .maybeSingle();
        period = invoice?.period || null;
      }

      const fullName = `${profile?.first_name || ''} ${profile?.last_name || ''}`.trim() || profile?.full_name || null;
      const text = buildDebitPaymentAlertMessage({
        fullName,
        dni: profile?.dni || null,
        planName: profile?.plan_name || null,
        amount: movement.amount,
        period,
        receiptNumber: formatReceiptNumber(movement.receipt_number),
        paidAt: movement.created_at,
      });

      for (const phone of phones) {
        try {
          await waha.sendText({ phone, text });
        } catch (err) {
          logger.error(`${LOG} WhatsApp alert to ${mask(phone)} failed:`, err?.message || String(err));
        }
      }
    } catch (err) {
      logger.error(`${LOG} alert failed:`, err?.message || String(err));
    }
  };
}
