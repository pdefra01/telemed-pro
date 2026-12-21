// server/cashTicketDelivery.js
//
// Best-effort delivery of a freshly created Rapipago / Pago Facil ticket by
// email and WhatsApp (odd/tasks/rapipago-cash-payments.md, T5 / S5). Reuses the
// existing transports: the nodemailer transporter factory (injected, same as
// paymentReceipt.js) and the WAHA client (server/whatsapp.js) with its phone
// normalization and session-readiness check.
//
// `sendCashTicketDelivery` NEVER throws and logs only masked recipients.

import { normalizeArgentinePhone } from './whatsapp.js';
import { normalizeEmail, maskEmail } from './adhesionEmail.js';

const METHOD_LABELS = { rapipago: 'Rapipago', pagofacil: 'Pago Fácil' };
const COUNTER_INSTRUCTION = 'Mostrá este código en la ventanilla';

const methodLabel = (id) => METHOD_LABELS[id] || String(id || '');

function formatAmount(amount) {
  return `$${Number(amount).toLocaleString('es-AR', { minimumFractionDigits: 0, maximumFractionDigits: 2 })}`;
}

function formatDate(isoDate) {
  const date = new Date(isoDate);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleDateString('es-AR', { timeZone: 'America/Argentina/Buenos_Aires' });
}

export function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** '+54 9 11 5555-1234' -> '***234' (for logs). */
export function maskPhone(phone) {
  const digits = String(phone ?? '').replace(/\D/g, '');
  return digits ? `***${digits.slice(-3)}` : '';
}

/** Plain WhatsApp text of the ticket. */
export function buildCashTicketWhatsAppMessage({ fullName, paymentMethodId, amount, reference, expiresAt, ticketUrl } = {}) {
  const greeting = fullName ? `Hola ${fullName},` : 'Hola,';
  return (
    `${greeting} este es tu ticket para pagar en ${methodLabel(paymentMethodId)}:\n\n` +
    `Monto: ${formatAmount(amount)}\n` +
    `Código de pago: ${reference ?? '-'}\n` +
    `Vence: ${formatDate(expiresAt)}\n\n` +
    `Ticket: ${ticketUrl}\n\n` +
    `${COUNTER_INSTRUCTION}.`
  );
}

/** Email of the ticket; every interpolated value is HTML-escaped in `html`. */
export function buildCashTicketEmail({ fullName, paymentMethodId, amount, reference, expiresAt, ticketUrl } = {}) {
  const method = methodLabel(paymentMethodId);
  const name = fullName || 'afiliado';
  const subject = `Tu ticket de pago en ${method} - Medinex`;
  const expiry = formatDate(expiresAt);
  const refText = reference ?? '-';

  const text =
    `Hola ${name},\n\nGeneramos tu ticket para pagar en ${method}.\n\n` +
    `Monto: ${formatAmount(amount)}\nCódigo de pago: ${refText}\nVence: ${expiry}\n\n` +
    `Ticket: ${ticketUrl}\n\n${COUNTER_INSTRUCTION}.\n\nGracias por confiar en Medinex.`;

  const row = (label, value) =>
    `<tr><td style="color: #94a3b8; font-size: 13px; padding: 6px 0;">${label}</td><td style="color: #f1f5f9; font-size: 14px; font-weight: 700; text-align: right; padding: 6px 0;">${escapeHtml(value)}</td></tr>`;

  const html = `
    <div style="font-family: 'Segoe UI', Arial, sans-serif; max-width: 480px; margin: 0 auto; background: #0f172a; color: #f1f5f9; border-radius: 16px; overflow: hidden;">
      <div style="background: linear-gradient(135deg, #10b981, #0d9488); padding: 32px; text-align: center;">
        <h1 style="margin: 0; font-size: 28px; letter-spacing: 0.05em;">MED<span style="color: #fff;">IN</span>EX</h1>
        <p style="margin: 4px 0 0; font-size: 11px; letter-spacing: 0.2em; text-transform: uppercase; opacity: 0.8;">Salud Digital</p>
      </div>
      <div style="padding: 40px 32px;">
        <h2 style="margin: 0 0 8px; font-size: 20px; color: #f1f5f9;">¡Hola, ${escapeHtml(name)}!</h2>
        <p style="color: #94a3b8; font-size: 14px; line-height: 1.6;">Generamos tu ticket para pagar en ${escapeHtml(method)}. ${COUNTER_INSTRUCTION}.</p>
        <table style="width: 100%; margin: 24px 0; border-top: 1px solid #1e293b; border-bottom: 1px solid #1e293b;">${row('Medio de pago', method)}${row('Monto', formatAmount(amount))}${row('Código de pago', refText)}${row('Vence', expiry)}</table>
        <div style="margin: 32px 0; text-align: center;">
          <a href="${escapeHtml(ticketUrl)}" style="display: inline-block; background: #10b981; color: #0f172a; font-weight: 700; text-decoration: none; padding: 14px 28px; border-radius: 12px;">Ver mi ticket</a>
        </div>
        <p style="color: #64748b; font-size: 12px; line-height: 1.6;">Si el botón no funciona, copiá y pegá este enlace en tu navegador:<br/><span style="word-break: break-all;">${escapeHtml(ticketUrl)}</span></p>
      </div>
      <div style="border-top: 1px solid #1e293b; padding: 16px 32px; text-align: center;">
        <p style="color: #475569; font-size: 11px; margin: 0;">Medinex &mdash; Plataforma de Salud Digital</p>
      </div>
    </div>
  `;

  return { subject, text, html };
}

export async function deliverEmail({ createMailTransporter, fromAddress }, recipient, message) {
  if (!recipient.email || !String(recipient.email).trim()) return 'skipped';
  const to = normalizeEmail(recipient.email);
  if (!to) {
    console.error('[cashTicketDelivery] invalid email', maskEmail(String(recipient.email)));
    return 'failed';
  }
  try {
    const transporter = await createMailTransporter();
    await transporter.sendMail({ from: `"Medinex" <${fromAddress}>`, to, subject: message.subject, text: message.text, html: message.html });
    return 'sent';
  } catch (err) {
    console.error('[cashTicketDelivery] email failed', maskEmail(to), err?.message || String(err));
    return 'failed';
  }
}

export async function deliverWhatsApp({ waha }, recipient, text) {
  if (!recipient.phone || !String(recipient.phone).trim()) return 'skipped';
  // WhatsApp gateway not configured on this deployment: nothing to attempt.
  if (!waha) return 'skipped';
  const phone = normalizeArgentinePhone(recipient.phone);
  if (!phone) {
    console.error('[cashTicketDelivery] invalid phone', maskPhone(recipient.phone));
    return 'failed';
  }
  try {
    if (!(await waha.isSessionReady())) {
      console.error('[cashTicketDelivery] whatsapp session not ready', maskPhone(phone));
      return 'failed';
    }
    await waha.sendText({ phone, text });
    return 'sent';
  } catch (err) {
    console.error('[cashTicketDelivery] whatsapp failed', maskPhone(phone), err?.message || String(err));
    return 'failed';
  }
}

/**
 * @param {{ createMailTransporter: Function, fromAddress: string, waha: any }} deps
 * @param {{ recipient: { email?: string|null, phone?: string|null, fullName?: string|null },
 *           ticket: { paymentMethodId: string, ticketUrl: string, reference?: string|null, expiresAt: string },
 *           amount: number }} params
 * @returns {Promise<{ email: 'sent'|'failed'|'skipped', whatsapp: 'sent'|'failed'|'skipped' }>}
 */
export async function sendCashTicketDelivery(deps, { recipient = {}, ticket, amount } = {}) {
  const fields = {
    fullName: recipient?.fullName || undefined,
    paymentMethodId: ticket?.paymentMethodId,
    amount,
    reference: ticket?.reference,
    expiresAt: ticket?.expiresAt,
    ticketUrl: ticket?.ticketUrl,
  };
  const safe = async (fn) => {
    try {
      return await fn();
    } catch (err) {
      console.error('[cashTicketDelivery] unexpected error:', err?.message || String(err));
      return 'failed';
    }
  };
  const r = recipient || {};
  const [email, whatsapp] = await Promise.all([
    safe(() => deliverEmail(deps, r, buildCashTicketEmail(fields))),
    safe(() => deliverWhatsApp(deps, r, buildCashTicketWhatsAppMessage(fields))),
  ]);
  return { email, whatsapp };
}
