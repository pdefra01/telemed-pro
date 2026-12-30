import express from 'express';
import cors from 'cors';
import { AccessToken } from 'livekit-server-sdk';
import { createClient } from '@supabase/supabase-js';
import { config } from 'dotenv';
import { fileURLToPath } from 'url';
import { dirname, resolve, join } from 'path';
import nodemailer from 'nodemailer';
import {
  verifyWebhookSignature,
  handleSubscriptionEvent,
  routeWebhookNotification,
  runDeferredReconciliation,
} from './server/mercadopago.js';
import { activateAdhesion } from './server/adhesionActivation.js';
import { autoActivateAdhesion } from './server/adhesionAutoActivation.js';
import { releaseStuckActivation } from './server/adhesionActivationRecovery.js';
import { createActivateAdhesionLimiter, createDniUploadUrlsLimiter } from './server/rateLimits.js';
import { createDniUploadUrls, cleanupOrphanDniPhotos, ORPHAN_CLEANUP_INTERVAL_MS } from './server/adhesionDniPhotos.js';
import { startProspectIntakeJob } from './server/prospectIntake.js';
import { cancelAffiliateHandler, startAffiliateCancellationJob } from './server/affiliateCancellation.js';
import { startDebitRejectionJob, DEBIT_REJECTIONS_INTERVAL_MS } from './server/debitRejections.js';
import { startDebitAdvisorAlertsJob } from './server/debitAdvisorAlerts.js';
import { normalizeEmail, isEmailVerificationRequired, generateOtpCode } from './server/emailVerification.js';
import { createWahaClient, sendPrescriptionViaWhatsApp } from './server/whatsapp.js';
import { createWhatsappSessionMonitor, buildSessionAlertEmail } from './server/whatsappSessionMonitor.js';
import { whatsappStatusHandler } from './server/whatsappStatus.js';
import { debitAlertTestHandler } from './server/debitAlertTestHandler.js';
import { createWhatsappBot, createSupabaseBotStore, whatsappWebhookHandler } from './server/whatsappBot.js';
import { createBotLlm } from './server/botLlm.js';
import { startWhatsappBotRetentionJob } from './server/whatsappBotRetention.js';
import { preapprovalTerms } from './server/pricing.js';
import { computeAdvisorStats } from './server/advisorStats.js';
import { createAdhesionPreapproval, createAdhesionCheckoutPreference } from './server/adhesionPayments.js';
import { createInvoiceCashTicket, createAdhesionCashTicket } from './server/cashPaymentHandlers.js';
import { createOwedCashTicket, getCashOwed } from './server/cashOwedTicket.js';
import { sendCashTicketDelivery } from './server/cashTicketDelivery.js';
import { sendAdhesionPaymentLink } from './server/adhesionPaymentLinkDelivery.js';
import { normalize, checkDuplicatesHandler } from './server/adhesionChecks.js';
import { updateAdhesionEmailHandler } from './server/adhesionEmail.js';
import { resendActivationHandler } from './server/resendActivation.js';
import { notifyDoctorAppointmentHandler } from './server/appointmentDoctorNotice.js';
import { livekitTokenHandler } from './server/livekitToken.js';
import { sendAffiliatePaymentLink } from './server/affiliatePaymentLink.js';
import { sendAdvisorPaymentLink } from './server/advisorPaymentLink.js';
import { sendCashPaymentLink } from './server/cashPaymentLink.js';
import { sendCashLinksForPeriod } from './server/cashLinkCampaign.js';
import { sendPaymentReceiptEmail } from './server/paymentReceipt.js';
import { createDebitPaymentNotifier, createDebitRejectionNotifier, parseAlertPhones } from './server/debitPaymentAlert.js';
import { applyProfileAccess } from './server/profileAccess.js';
import { buildRequireAdmin } from './server/auth.js';
import { setAdvisorStatusHandler, searchAdvisorsHandler, isAdvisorAccountActive } from './server/advisors.js';
import { createSupervisorHandler } from './server/supervisors.js';
import { updateEmailErrorResponse } from './server/updateEmailError.js';


const __dirname = dirname(fileURLToPath(import.meta.url));

// Load env variables only if not in production
if (process.env.NODE_ENV !== 'production') {
  config({ path: resolve(__dirname, '.env.local') });
}

const app = express();
// Coolify serves the app behind a single Traefik hop: trust exactly that hop so
// req.ip is the real client IP (used by the per-IP rate limits) and a client
// cannot spoof it with its own X-Forwarded-For entries.
app.set('trust proxy', 1);
app.use(cors());
// WAHA inbound webhook for the WhatsApp bot. Registered before express.json so
// the HMAC is verified on the raw bytes and the 10kb JSON cap does not apply.
// `whatsappWebhook` is defined below, once WAHA and Supabase are configured.
app.post('/api/whatsapp/webhook', express.raw({ type: '*/*', limit: '1mb' }), (req, res) => whatsappWebhook(req, res));
app.use(express.json({ limit: '10kb' }));

// Toggle to suspend email OTP verification without removing the feature.
// ON by default; set EMAIL_VERIFICATION_REQUIRED=false to suspend it.
// Mirrored by VITE_EMAIL_VERIFICATION_REQUIRED in src/pages/AdhesionForm.tsx — flip both together.
const EMAIL_VERIFICATION_REQUIRED = isEmailVerificationRequired(process.env);

/**
 * Returns an ISO 8601 timestamp for the next occurrence of the given day-of-month
 * in America/Argentina/Buenos_Aires (UTC-3, no DST).
 * If today IS the billing day, we still advance to next month so the affiliate
 * gets a full cycle before the first charge.
 * @param {number} billingDay - day of month (1-28) to charge (e.g. 10)
 * @returns {string} e.g. "2026-08-10T00:00:00.000-03:00"
 */
function nextBillingDate(billingDay) {
  const now = new Date();
  // Work in UTC-3 (Argentina, no DST)
  const offsetMs = -3 * 60 * 60 * 1000;
  const localNow = new Date(now.getTime() + offsetMs);
  let year = localNow.getUTCFullYear();
  let month = localNow.getUTCMonth(); // 0-indexed
  const today = localNow.getUTCDate();

  // Advance to next month if today >= billingDay (give the affiliate a full first cycle)
  if (today >= billingDay) {
    month += 1;
    if (month > 11) { month = 0; year += 1; }
  }

  const pad = (n) => String(n).padStart(2, '0');
  return `${year}-${pad(month + 1)}-${pad(billingDay)}T00:00:00.000-03:00`;
}


// Health check endpoint for Coolify
app.get('/health', (req, res) => {
  res.status(200).json({ status: 'ok', uptime: process.uptime() });
});

// Serve static files from Vite build
const distPath = resolve(__dirname, 'dist');
app.use(express.static(distPath));

const apiKey = process.env.LIVEKIT_API_KEY?.trim();
const apiSecret = process.env.LIVEKIT_API_SECRET?.trim();

if (!apiKey || !apiSecret) {
  console.warn("⚠️ WARNING: Missing LIVEKIT_API_KEY or LIVEKIT_API_SECRET in environment. Video tokens will fail.");
}

// --- Supabase Admin Client (uses service role key, NEVER exposed to frontend) ---
// VITE_SUPABASE_URL is a Docker build arg and not available at runtime.
// The project URL is not sensitive so we use it directly.
const supabaseUrl = process.env.SUPABASE_URL || 'https://fevdxgmtrhvwiuulopcf.supabase.co';
const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

console.log(`[Supabase] URL: ${supabaseUrl}`);
console.log(`[Supabase] Service role key present: ${!!serviceRoleKey}`);

let supabaseAdmin = null;
if (supabaseUrl && serviceRoleKey) {
  supabaseAdmin = createClient(supabaseUrl, serviceRoleKey, {
    auth: { autoRefreshToken: false, persistSession: false }
  });
  console.log("✅ Supabase Admin client initialized.");
} else {
  console.warn("⚠️ WARNING: Missing SUPABASE_SERVICE_ROLE_KEY. Staff creation endpoint will fail.");
}

/**
 * Middleware para validar autenticación JWT de Supabase
 */
const requireAuth = async (req, res, next) => {
  if (!supabaseAdmin) {
    return res.status(503).json({ error: 'Servicio de administración no configurado.' });
  }

  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Token de autorización requerido.' });
  }

  const token = authHeader.split(' ')[1];
  try {
    const { data: { user }, error } = await supabaseAdmin.auth.getUser(token);
    if (error || !user) {
      console.error('[requireAuth] Auth error:', error?.message || error);
      if (error && error.message && error.message.includes('fetch failed')) {
         return res.status(500).json({ error: 'Error de conexión con el servicio de autenticación (Backend).' });
      }
      return res.status(401).json({ error: 'Token de autenticación inválido o expirado.' });
    }
    req.user = user;
    next();
  } catch (err) {
    console.error('[requireAuth] Authentication exception:', err.message);
    return res.status(401).json({ error: 'Fallo de autenticación.' });
  }
};

/**
 * Middleware para exigir rol admin. Debe usarse después de requireAuth
 * (depende de req.user).
 */
const requireAdmin = buildRequireAdmin(supabaseAdmin);

// ═══════════════════════════════════════════════════════════════════════
// Prescription delivery over WhatsApp (odd/whatsapp-prescription-delivery)
//
// Sent from the company phone through a self-hosted WAHA gateway that lives on
// the private network; the doctor's own number is never involved. All logic
// is in ./server/whatsapp.js.
// ═══════════════════════════════════════════════════════════════════════
const WHATSAPP_GATEWAY_URL = process.env.WHATSAPP_GATEWAY_URL;
const WHATSAPP_GATEWAY_API_KEY = process.env.WHATSAPP_GATEWAY_API_KEY;
const WHATSAPP_GATEWAY_SESSION = process.env.WHATSAPP_GATEWAY_SESSION || 'default';

const whatsappEnabled = Boolean(WHATSAPP_GATEWAY_URL && WHATSAPP_GATEWAY_API_KEY);
if (!whatsappEnabled) {
  console.warn('⚠️ WARNING: Missing WHATSAPP_GATEWAY_URL/WHATSAPP_GATEWAY_API_KEY — prescription WhatsApp delivery is disabled.');
}
const waha = whatsappEnabled
  ? createWahaClient({ baseUrl: WHATSAPP_GATEWAY_URL, apiKey: WHATSAPP_GATEWAY_API_KEY, session: WHATSAPP_GATEWAY_SESSION })
  : null;

// WhatsApp bot (odd/tasks/whatsapp-bot.md): off unless WHATSAPP_BOT_ENABLED=true
// and WAHA, Supabase, the LLM key and the webhook HMAC key are all configured.
const BOT_ADHESION_URL = process.env.BOT_ADHESION_URL || 'https://medinex.duckdns.org/#/adhesion?promoter=LANDING';
const WHATSAPP_WEBHOOK_HMAC_KEY = process.env.WHATSAPP_WEBHOOK_HMAC_KEY;
const whatsappBotRequested = process.env.WHATSAPP_BOT_ENABLED === 'true';
// The bot is optional: a bad BOT_LLM_PROVIDER disables it instead of stopping the server.
let botLlm = null;
if (whatsappBotRequested) {
  try {
    botLlm = createBotLlm({
      provider: process.env.BOT_LLM_PROVIDER || 'gemini',
      apiKey: process.env.GEMINI_API_KEY,
      model: process.env.BOT_LLM_MODEL,
      adhesionUrl: BOT_ADHESION_URL,
    });
  } catch (err) {
    console.error('❌ WhatsApp bot LLM not created:', err.message);
  }
}
const whatsappBot = whatsappBotRequested && waha && supabaseAdmin && botLlm && WHATSAPP_WEBHOOK_HMAC_KEY
  ? createWhatsappBot({ store: createSupabaseBotStore(supabaseAdmin), waha, llm: botLlm, adhesionUrl: BOT_ADHESION_URL })
  : null;
if (whatsappBotRequested && !whatsappBot) {
  console.warn('⚠️ WARNING: WHATSAPP_BOT_ENABLED=true but WAHA, SUPABASE_SERVICE_ROLE_KEY, GEMINI_API_KEY or WHATSAPP_WEBHOOK_HMAC_KEY is missing — the WhatsApp bot is disabled.');
}
const whatsappWebhook = whatsappWebhookHandler({ bot: whatsappBot, hmacKey: WHATSAPP_WEBHOOK_HMAC_KEY });

/**
 * POST /api/prescriptions/:id/send-whatsapp
 * Only the doctor who issued the prescription can trigger it.
 */
app.post('/api/prescriptions/:id/send-whatsapp', requireAuth, async (req, res) => {
  if (!waha) {
    return res.status(503).json({ status: 'failed', reason: 'whatsapp_disabled' });
  }
  try {
    const { status, body } = await sendPrescriptionViaWhatsApp(
      { supabaseAdmin, waha },
      { prescriptionId: req.params.id, requesterId: req.user.id }
    );
    return res.status(status).json(body);
  } catch (err) {
    console.error('[prescriptions/send-whatsapp] Unexpected error:', err);
    return res.status(500).json({ status: 'failed', reason: 'internal_error' });
  }
});

// ═══════════════════════════════════════════════════════════════════════
// Mercado Pago integration (sdd/mercadopago-integration, PR 3)
//
// All MP wire-format knowledge lives in ./server/mercadopago.js — this
// section holds only routing, auth (signature/JWT) and HTTP status mapping,
// per the design-appendix's File Changes note for server.js.
// ═══════════════════════════════════════════════════════════════════════

const MERCADOPAGO_ACCESS_TOKEN = process.env.MERCADOPAGO_ACCESS_TOKEN;
const MERCADOPAGO_WEBHOOK_SECRET = process.env.MERCADOPAGO_WEBHOOK_SECRET;
const PUBLIC_APP_URL = process.env.PUBLIC_APP_URL || '';
const MERCADOPAGO_API_BASE = 'https://api.mercadopago.com';

// D-C: missing credentials => every MP-facing endpoint self-disables (404
// for the webhook, 503 for the rest) instead of throwing at request time.
const mercadoPagoEnabled = Boolean(MERCADOPAGO_ACCESS_TOKEN && MERCADOPAGO_WEBHOOK_SECRET);
if (!mercadoPagoEnabled) {
  console.warn('⚠️ WARNING: Missing MERCADOPAGO_ACCESS_TOKEN/MERCADOPAGO_WEBHOOK_SECRET — Mercado Pago endpoints are disabled.');
}

// sdd/affiliate-credential-provisioning D1: PUBLIC_APP_URL graduates from
// "MP-only" to also being required for the affiliate activation email link.
if (!PUBLIC_APP_URL) {
  console.warn('⚠️ WARNING: Missing PUBLIC_APP_URL — activation emails will not include a working link.');
}

/**
 * Thin fetch wrapper around Mercado Pago's REST API. Matches the
 * `mpFetch: (path: string) => Promise<any>` contract `server/mercadopago.js`
 * depends on for its GET-only re-fetches; extended here with an optional
 * `init` so the endpoints below (create/cancel a preapproval, create a
 * Checkout Pro preference) can reuse the same auth-header wiring instead of
 * duplicating it per call site.
 */
async function mpFetch(path, init = {}) {
  const response = await fetch(`${MERCADOPAGO_API_BASE}${path}`, {
    ...init,
    headers: {
      'Authorization': `Bearer ${MERCADOPAGO_ACCESS_TOKEN}`,
      'Content-Type': 'application/json',
      ...(init.headers || {}),
    },
  });

  const payload = await response.json().catch(() => null);

  if (!response.ok) {
    const error = new Error(`Mercado Pago API error ${response.status}${payload?.message ? `: ${payload.message}` : ''}`);
    error.status = response.status;
    error.mpResponse = payload;
    throw error;
  }

  return payload;
}

/**
 * Receipt email for every payment the webhook circuit posts
 * (server/paymentReceipt.js). Passed in the settlement ctx; best-effort.
 */
const sendPaymentReceipt = (args) => sendPaymentReceiptEmail(
  { supabaseAdmin, createMailTransporter, fromAddress: FROM_ADDRESS, publicAppUrl: PUBLIC_APP_URL },
  args
);

/**
 * WhatsApp alert to the admin phones in DEBIT_PAYMENT_ALERT_PHONES when a
 * débito automático payment posts. Null (feature off) when the variable is
 * unset/empty or WhatsApp is not configured. Best-effort, never throws.
 */
const notifyDebitPayment = createDebitPaymentNotifier({
  supabaseAdmin,
  waha,
  phones: parseAlertPhones(process.env.DEBIT_PAYMENT_ALERT_PHONES).phones,
}) || undefined;

/**
 * Same admin phones, same gateway: WhatsApp alert when a débito automático charge is
 * rejected (first time MP reports that invoice as failed). Null (off) like the above.
 */
const notifyDebitRejection = createDebitRejectionNotifier({
  supabaseAdmin,
  waha,
  phones: parseAlertPhones(process.env.DEBIT_PAYMENT_ALERT_PHONES).phones,
}) || undefined;

/**
 * POST /api/webhooks/mercadopago
 * Signature-verified, session-free receiver (D-C). Mounted here — before any
 * requireAuth/requireAdmin usage in this file — because MP notifications
 * carry no Supabase user JWT. Never trusts the notification body beyond
 * `type`/`data.id`: routeWebhookNotification always re-fetches the
 * authoritative resource from MP before acting.
 */
app.post('/api/webhooks/mercadopago', async (req, res) => {
  if (!mercadoPagoEnabled) {
    return res.status(404).end();
  }

  const rawDataId = req.body?.data?.id;
  const dataId = rawDataId !== undefined && rawDataId !== null ? String(rawDataId) : null;
  const topic = req.body?.type;

  if (!dataId) {
    return res.status(400).json({ error: 'missing_data_id' });
  }

  // 401 before any DB access (D-C).
  if (!verifyWebhookSignature(req.headers, dataId, MERCADOPAGO_WEBHOOK_SECRET)) {
    return res.status(401).json({ error: 'invalid_signature' });
  }

  try {
    const { status, body } = await routeWebhookNotification({ supabaseAdmin, mpFetch, sendPaymentReceipt, notifyDebitPayment, notifyDebitRejection }, { topic, dataId });
    return res.status(status).json(body);
  } catch (err) {
    console.error('[webhooks/mercadopago] Unexpected error:', err);
    return res.status(500).json({ error: 'internal_error' });
  }
});

/**
 * POST /api/adhesion/preapproval
 * Public, mirrors /api/adhesion/check-duplicates. Serves EVERY subscription-type
 * sign-up (Individual, prepaid, card/debit/QR) with terms from preapprovalTerms
 * and records a subscription row with profile_id NULL (D-F). The payment step is
 * mandatory: MP failures are non-2xx so the form can block and retry.
 */
app.post('/api/adhesion/preapproval', async (req, res) => {
  if (!mercadoPagoEnabled) {
    return res.status(503).json({ ok: false, error: 'Servicio de pagos no configurado.' });
  }
  const { status, body } = await createAdhesionPreapproval(
    { supabaseAdmin, mpFetch, publicAppUrl: PUBLIC_APP_URL, nextBillingDate },
    { adhesionRequestId: req.body?.adhesionRequestId }
  );
  return res.status(status).json(body);
});

/**
 * POST /api/adhesion/checkout-preference
 * Public. Checkout Pro preference for the first period of a manual-method
 * sign-up (cash, transfer, Rapipago, link). Idempotent per adhesion request.
 */
app.post('/api/adhesion/checkout-preference', async (req, res) => {
  if (!mercadoPagoEnabled) {
    return res.status(503).json({ ok: false, error: 'Servicio de pagos no configurado.' });
  }
  const { status, body } = await createAdhesionCheckoutPreference(
    { supabaseAdmin, mpFetch, publicAppUrl: PUBLIC_APP_URL },
    { adhesionRequestId: req.body?.adhesionRequestId }
  );
  return res.status(status).json(body);
});

// Best-effort cash ticket delivery (email + WhatsApp); reuses the shared transporter and WAHA client.
const sendCashTicket = (params) =>
  sendCashTicketDelivery({ createMailTransporter, fromAddress: FROM_ADDRESS, waha }, params);

/**
 * POST /api/adhesion/cash-ticket
 * Public. Rapipago / Pago Facil ticket for the first period of a sign-up,
 * created through the MP Payments API; reuses the open attempt.
 */
app.post('/api/adhesion/cash-ticket', async (req, res) => {
  if (!mercadoPagoEnabled) {
    return res.status(503).json({ ok: false, error: 'Servicio de pagos no configurado.' });
  }
  const { status, body } = await createAdhesionCashTicket(
    { supabaseAdmin, mpFetch, publicAppUrl: PUBLIC_APP_URL, sendCashTicket },
    { adhesionRequestId: req.body?.adhesionRequestId, paymentMethodId: req.body?.paymentMethodId }
  );
  return res.status(status).json(body);
});

/**
 * POST /api/adhesion/:id/send-payment-link
 * Public, mirrors /api/adhesion/preapproval. Re-fetches (or creates) a fresh
 * MP payment link for the adhesion request (server/adhesionPaymentLinkDelivery.js)
 * and dispatches it through the requested channel (`whatsapp` | `email`)
 * instead of only showing it in the browser that completed the form.
 */
app.post('/api/adhesion/:id/send-payment-link', async (req, res) => {
  if (!mercadoPagoEnabled) {
    return res.status(503).json({ ok: false, error: 'Servicio de pagos no configurado.' });
  }
  if (req.body?.channel === 'whatsapp' && !waha) {
    return res.status(503).json({ ok: false, error: 'Servicio de WhatsApp no configurado.' });
  }
  const { status, body } = await sendAdhesionPaymentLink(
    { supabaseAdmin, mpFetch, publicAppUrl: PUBLIC_APP_URL, nextBillingDate, waha, createMailTransporter, fromAddress: FROM_ADDRESS },
    { adhesionRequestId: req.params.id, channel: req.body?.channel }
  );
  return res.status(status).json(body);
});

/**
 * POST /api/affiliates/:id/send-payment-link
 * Admin. Resends the MP payment link of an already-approved affiliate that
 * never finished paying (the adhesion form blocks a retry: the DNI exists).
 */
app.get('/api/admin/whatsapp-status', requireAuth, requireAdmin, whatsappStatusHandler({ waha }));
// Test message for the débito automático WhatsApp alerts (admin-only, 30 s cooldown).
app.post('/api/admin/debit-alert-test', requireAuth, requireAdmin, debitAlertTestHandler({ waha, phonesEnv: process.env.DEBIT_PAYMENT_ALERT_PHONES }));

app.post('/api/affiliates/:id/send-payment-link', requireAuth, requireAdmin, async (req, res) => {
  if (!mercadoPagoEnabled) {
    return res.status(503).json({ ok: false, error: 'Servicio de pagos no configurado.' });
  }
  if (req.body?.channel === 'whatsapp' && !waha) {
    return res.status(503).json({ ok: false, error: 'Servicio de WhatsApp no configurado.' });
  }
  const { status, body } = await sendAffiliatePaymentLink(
    { supabaseAdmin, mpFetch, publicAppUrl: PUBLIC_APP_URL, nextBillingDate, waha, createMailTransporter, fromAddress: FROM_ADDRESS },
    { profileId: req.params.id, channel: req.body?.channel, callerId: req.user.id, applyDiscount: req.body?.applyDiscount }
  );
  return res.status(status).json(body);
});

/**
 * POST /api/advisor/affiliates/:id/send-payment-link
 * POST /api/advisor/adhesion-requests/:id/send-payment-link
 * requireAuth. Advisor (owner) or supervisor (of the owning advisor) sends or
 * copies the MP subscription link of an approved affiliate or an in-progress
 * adhesion request. Ownership is checked in server/advisorAffiliateAccess.js
 * (service role bypasses RLS). channel: whatsapp | email | copy.
 */
const advisorPaymentLinkHandler = (target) => async (req, res) => {
  if (!mercadoPagoEnabled) {
    return res.status(503).json({ ok: false, error: 'Servicio de pagos no configurado.' });
  }
  if (req.body?.channel === 'whatsapp' && !waha) {
    return res.status(503).json({ ok: false, error: 'Servicio de WhatsApp no configurado.' });
  }
  try {
    const { status, body } = await sendAdvisorPaymentLink(
      { supabaseAdmin, mpFetch, publicAppUrl: PUBLIC_APP_URL, nextBillingDate, waha, createMailTransporter, fromAddress: FROM_ADDRESS },
      { callerId: req.user.id, [target]: req.params.id, channel: req.body?.channel, applyDiscount: req.body?.applyDiscount }
    );
    return res.status(status).json(body);
  } catch (err) {
    console.error('[advisor/send-payment-link] Error:', err);
    return res.status(500).json({ ok: false, error: 'Error interno del servidor.' });
  }
};
app.post('/api/advisor/affiliates/:id/send-payment-link', requireAuth, advisorPaymentLinkHandler('profileId'));
app.post('/api/advisor/adhesion-requests/:id/send-payment-link', requireAuth, advisorPaymentLinkHandler('adhesionRequestId'));

/**
 * POST /api/advisor/affiliates/:id/send-cash-link  (requireAuth; advisor owner or supervisor)
 * POST /api/affiliates/:id/send-cash-link          (requireAdmin)
 * Sends / copies the link to the affiliate Payments screen (/payments) where the
 * affiliate picks Rapipago or Pago Facil. No MP call here. Body: { channel }.
 */
const cashLinkCtx = () => ({ supabaseAdmin, publicAppUrl: PUBLIC_APP_URL, waha, createMailTransporter, fromAddress: FROM_ADDRESS });
app.post('/api/advisor/affiliates/:id/send-cash-link', requireAuth, async (req, res) => {
  try {
    const { data: caller, error } = await supabaseAdmin.from('profiles').select('role').eq('id', req.user.id).maybeSingle();
    if (error) throw error;
    const { status, body } = await sendCashPaymentLink(cashLinkCtx(), {
      callerId: req.user.id,
      callerRole: caller?.role,
      profileId: req.params.id,
      channel: req.body?.channel,
    });
    return res.status(status).json(body);
  } catch (err) {
    console.error('[advisor/send-cash-link] Error:', err);
    return res.status(500).json({ ok: false, error: 'Error interno del servidor.' });
  }
});
app.post('/api/affiliates/:id/send-cash-link', requireAuth, requireAdmin, async (req, res) => {
  const { status, body } = await sendCashPaymentLink(cashLinkCtx(), {
    callerId: req.user.id,
    callerRole: 'admin',
    profileId: req.params.id,
    channel: req.body?.channel,
  });
  return res.status(status).json(body);
});

/**
 * POST /api/admin/billing/send-cash-links  (requireAdmin)
 * Monthly cycle: sends the cash payment link for the period to affiliates with an
 * issued invoice and no active automatic debit; once per invoice. Body: { period, dryRun }.
 */
app.post('/api/admin/billing/send-cash-links', requireAuth, requireAdmin, async (req, res) => {
  const { status, body } = await sendCashLinksForPeriod(cashLinkCtx(), {
    period: req.body?.period,
    dryRun: req.body?.dryRun === true,
  });
  return res.status(status).json(body);
});

/**
 * POST /api/payments/cash-ticket
 * requireAuth. Rapipago / Pago Facil ticket for the caller's OWN invoice
 * (ownership re-checked server-side); reuses the open attempt.
 */
app.post('/api/payments/cash-ticket', requireAuth, async (req, res) => {
  if (!mercadoPagoEnabled) {
    return res.status(503).json({ ok: false, error: 'Servicio de pagos no configurado.' });
  }
  const cashCtx = { supabaseAdmin, mpFetch, publicAppUrl: PUBLIC_APP_URL, sendCashTicket };
  // Without invoiceId: the oldest unpaid cuota (cash_owed_cuota), invoice or not.
  const { status, body } = req.body?.invoiceId
    ? await createInvoiceCashTicket(cashCtx, { user: req.user, invoiceId: req.body.invoiceId, paymentMethodId: req.body?.paymentMethodId })
    : await createOwedCashTicket(cashCtx, { user: req.user, paymentMethodId: req.body?.paymentMethodId });
  return res.status(status).json(body);
});

/**
 * GET /api/payments/cash-owed
 * requireAuth. What the caller owes in cash right now (no invoice needed).
 */
app.get('/api/payments/cash-owed', requireAuth, async (req, res) => {
  const { status, body } = await getCashOwed({ supabaseAdmin }, { user: req.user });
  return res.status(status).json(body);
});

/**
 * POST /api/payments/checkout-preference
 * requireAuth. Creates a Checkout Pro preference for the caller's OWN
 * invoice. Re-verifies ownership server-side via supabaseAdmin — never
 * trusts a client-supplied owner id (D-G/R25, titular-only).
 */
app.post('/api/payments/checkout-preference', requireAuth, async (req, res) => {
  if (!mercadoPagoEnabled) {
    return res.status(503).json({ error: 'Servicio de pagos no configurado.' });
  }

  const { invoiceId } = req.body;
  if (!invoiceId) {
    return res.status(400).json({ error: 'Falta el campo invoiceId.' });
  }

  try {
    const { data: invoice, error: fetchError } = await supabaseAdmin
      .from('invoices')
      .select('*')
      .eq('id', invoiceId)
      .maybeSingle();

    if (fetchError) throw fetchError;
    if (!invoice) {
      return res.status(404).json({ error: 'Factura no encontrada.' });
    }

    if (invoice.entity_type !== 'affiliate' || String(invoice.entity_id) !== String(req.user.id)) {
      return res.status(403).json({ error: 'No autorizado para pagar esta factura.' });
    }

    if (invoice.status !== 'issued') {
      return res.status(409).json({ error: `La factura no está en estado pagable (estado actual: ${invoice.status}).` });
    }

    const preference = await mpFetch('/checkout/preferences', {
      method: 'POST',
      body: JSON.stringify({
        items: [{
          title: `Medinex - Cuota ${invoice.period}`,
          quantity: 1,
          unit_price: Number(invoice.total_amount),
          currency_id: 'ARS',
        }],
        // D-C's invoice-correlation contract: entity comes from the re-read
        // invoice row, this reference string is only ever a cross-check.
        external_reference: `affiliate:${invoice.entity_id}:invoice:${invoice.id}`,
        payer: { email: req.user.email },
        back_urls: {
          success: `${PUBLIC_APP_URL}/`,
          pending: `${PUBLIC_APP_URL}/`,
          failure: `${PUBLIC_APP_URL}/`,
        },
        auto_return: 'approved',
      }),
    });

    return res.status(200).json({ initPoint: preference.init_point });
  } catch (err) {
    console.error('[payments/checkout-preference] Error:', err.message);
    return res.status(500).json({ error: 'Error al generar el link de pago.' });
  }
});

/**
 * Creates the MP preapproval for an already-reserved enrollment slot
 * (D-F "reserved" branch) and finalizes it. Shared by both the fresh
 * reservation path and the stale_pending re-claim path in
 * POST /api/payments/subscribe below.
 */
async function createAndFinalizeSubscription(req, res, reservationId) {
  const { data: profile, error: profileError } = await supabaseAdmin
    .from('profiles')
    .select('plan_id, email')
    .eq('id', req.user.id)
    .maybeSingle();

  if (profileError || !profile?.plan_id) {
    await supabaseAdmin.rpc('release_subscription_reservation', { p_reservation_id: reservationId });
    return res.status(400).json({ ok: false, error: 'El afiliado no tiene un plan asignado.' });
  }

  const { data: plan, error: planError } = await supabaseAdmin
    .from('plans')
    .select('name, monthly_cost, plan_kind, paid_months')
    .eq('id', profile.plan_id)
    .maybeSingle();

  if (planError || !plan) {
    await supabaseAdmin.rpc('release_subscription_reservation', { p_reservation_id: reservationId });
    return res.status(400).json({ ok: false, error: 'No se pudo resolver el plan del afiliado.' });
  }

  const terms = preapprovalTerms(plan);
  const planAmount = terms.amount;

  let preapproval;
  try {
    preapproval = await mpFetch('/preapproval', {
      method: 'POST',
      body: JSON.stringify({
        reason: `Medinex - ${plan.name} - Débito Automático`,
        external_reference: `affiliate:${req.user.id}`,
        payer_email: profile.email || req.user.email,
        back_url: `${PUBLIC_APP_URL}/`,
        auto_recurring: {
          frequency: terms.frequency,
          frequency_type: terms.frequencyType,
          transaction_amount: planAmount,
          currency_id: 'ARS',
          start_date: nextBillingDate(10),
        },
        status: 'pending',
      }),
    });
  } catch (err) {
    console.error('[payments/subscribe] MP preapproval creation failed:', err.message);
    await supabaseAdmin.rpc('release_subscription_reservation', { p_reservation_id: reservationId });
    return res.status(502).json({ ok: false, error: 'No se pudo crear la suscripción en Mercado Pago.' });
  }

  const { data: finalizeResult, error: finalizeError } = await supabaseAdmin.rpc('finalize_subscription_enrollment', {
    p_reservation_id: reservationId,
    p_mp_preapproval_id: String(preapproval.id),
    p_discounted_monthly_cost: planAmount, // DB contract name; holds the plan price
  });

  if (finalizeError) {
    // Judgment Day Round 1: a transient failure of the finalize RPC call
    // itself (network blip, DB timeout) still leaves a real, live MP
    // preapproval created above with mp_preapproval_id never written to any
    // row. Compensate exactly like the reservation_missing branch below:
    // cancel the orphaned preapproval and release the reservation so it
    // isn't left stuck in its pre-finalize state.
    console.error('[payments/subscribe] finalize_subscription_enrollment RPC call failed:', finalizeError.message);
    try {
      await mpFetch(`/preapproval/${preapproval.id}`, {
        method: 'PUT',
        body: JSON.stringify({ status: 'cancelled' }),
      });
    } catch (err) {
      console.error('[payments/subscribe] Failed to cancel orphaned preapproval after finalizeError:', err.message);
    }
    await supabaseAdmin.rpc('release_subscription_reservation', { p_reservation_id: reservationId });
    return res.status(502).json({ ok: false, error: 'No se pudo finalizar la suscripción en Mercado Pago.' });
  }

  if (finalizeResult === 'reservation_missing') {
    // R21: the reservation was garbage-collected (sweep Pass D, PR 4) before
    // this call arrived. Cancel the just-created preapproval and fail
    // closed — never insert a replacement row.
    try {
      await mpFetch(`/preapproval/${preapproval.id}`, {
        method: 'PUT',
        body: JSON.stringify({ status: 'cancelled' }),
      });
    } catch (err) {
      console.error('[payments/subscribe] Failed to cancel orphaned preapproval after reservation_missing:', err.message);
    }
    return res.status(409).json({ ok: false, reason: 'reservation_missing' });
  }

  return res.status(200).json({ ok: true, initPoint: preapproval.init_point });
}

/**
 * POST /api/payments/subscribe
 * requireAuth. D-F's re-enrollment flow: reserve-before-any-MP-call via
 * claim_subscription_enrollment, so two concurrent calls can never both
 * create a live preapproval for the same affiliate (R8/R9).
 */
app.post('/api/payments/subscribe', requireAuth, async (req, res) => {
  if (!mercadoPagoEnabled) {
    return res.status(503).json({ ok: false, error: 'Servicio de pagos no configurado.' });
  }

  try {
    const { data: claim, error: claimError } = await supabaseAdmin.rpc('claim_subscription_enrollment', {
      p_profile_id: req.user.id,
    });
    if (claimError) throw claimError;

    if (claim.claim === 'already_live') {
      return res.status(409).json({
        ok: false,
        reason: 'already_subscribed',
        status: claim.existing_status,
        mpPreapprovalId: claim.existing_mp_id,
      });
    }

    if (claim.claim === 'stale_pending') {
      // R11: cancel the abandoned preapproval at MP FIRST; fail closed if
      // that cancel fails — never create a second preapproval beside one
      // that can still activate.
      // UNVERIFIED (design-appendix Open Question 6): assumes MP accepts
      // PUT /preapproval/{id} { status: 'cancelled' } from a never-authorized
      // ('pending') preapproval. If MP rejects that transition, this branch
      // always 409s and re-enrollment stays blocked until the abandoned
      // authorization expires on MP's own side.
      let cancelledResource;
      try {
        cancelledResource = await mpFetch(`/preapproval/${claim.existing_mp_id}`, {
          method: 'PUT',
          body: JSON.stringify({ status: 'cancelled' }),
        });
      } catch (err) {
        console.error('[payments/subscribe] Failed to cancel stale preapproval at MP:', err.message);
        return res.status(409).json({ ok: false, reason: 'stale_pending_cancel_failed' });
      }

      // Records the cancellation through the SAME guarded RPC the webhook
      // uses (never a raw UPDATE), per D-F.
      await handleSubscriptionEvent({ supabaseAdmin }, { resource: cancelledResource, kind: 'preapproval' });

      const { data: reclaim, error: reclaimError } = await supabaseAdmin.rpc('claim_subscription_enrollment', {
        p_profile_id: req.user.id,
      });
      if (reclaimError) throw reclaimError;

      if (reclaim.claim !== 'reserved') {
        // Still not reservable (e.g. it re-activated at MP right before our
        // cancel landed) — fail closed rather than risk a double preapproval.
        return res.status(409).json({ ok: false, reason: 'stale_pending_reclaim_failed' });
      }

      return await createAndFinalizeSubscription(req, res, reclaim.reservation_id);
    }

    // 'reserved'
    return await createAndFinalizeSubscription(req, res, claim.reservation_id);
  } catch (err) {
    console.error('[payments/subscribe] Unexpected error:', err);
    return res.status(500).json({ ok: false, error: 'Error interno del servidor.' });
  }
});

/**
 * POST /api/payments/reconcile-deferred
 * requireAuth, requireAdmin. HTTP surface for the D-H reconciliation sweep
 * (design-appendix). Must be server-side (never mirror `runMonthlyBillingCycle`'s
 * browser-side shape): it needs both the MP access token and the
 * service-role RPCs `runDeferredReconciliation` calls internally, neither of
 * which may reach the browser. `server.js` holds only auth/routing here —
 * every pass lives in `server/mercadopago.js`, unchanged, so a future
 * scheduler or Edge Function can call the same function directly.
 */
app.post('/api/payments/reconcile-deferred', requireAuth, requireAdmin, async (req, res) => {
  if (!mercadoPagoEnabled) {
    return res.status(503).json({ error: 'Servicio de pagos no configurado.' });
  }

  try {
    const summary = await runDeferredReconciliation({ supabaseAdmin, mpFetch, sendPaymentReceipt, notifyDebitPayment, notifyDebitRejection });
    return res.status(200).json(summary);
  } catch (err) {
    console.error('[payments/reconcile-deferred] Unexpected error:', err);
    return res.status(500).json({ error: 'Error interno del servidor.' });
  }
});

// Rechazar métodos distintos a POST explícitamente
app.all('/api/livekit-token', (req, res, next) => {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: `Method ${req.method} not allowed` });
  }
  next();
});


// Video consultation room token: only the patient or the doctor of the appointment.
app.post('/api/livekit-token', requireAuth, livekitTokenHandler({ supabaseAdmin, apiKey, apiSecret, AccessToken }));

/**
 * POST /api/create-staff
 * Crea un nuevo usuario de staff (médico o admin) en Supabase Auth.
 * El trigger handle_new_user crea automáticamente el perfil en public.profiles.
 * 
 * Body: { email, password, full_name, role, specialty? }
 */
app.post('/api/create-staff', requireAuth, requireAdmin, async (req, res) => {
  if (!supabaseAdmin) {
    return res.status(503).json({ error: 'Servicio de administración no configurado.' });
  }

  const { email, password, full_name, role, specialty } = req.body;

  // Validaciones básicas
  if (!email || !password || !full_name || !role) {
    return res.status(400).json({ error: 'Campos requeridos: email, password, full_name, role.' });
  }

  if (!['doctor', 'admin'].includes(role)) {
    return res.status(400).json({ error: 'Rol inválido. Debe ser "doctor" o "admin".' });
  }

  if (password.length < 6) {
    return res.status(400).json({ error: 'La contraseña debe tener al menos 6 caracteres.' });
  }

  try {
    const metadata = { full_name, role };
    if (specialty) metadata.specialty = specialty;

    const { data, error } = await supabaseAdmin.auth.admin.createUser({
      email,
      password,
      email_confirm: true, // Auto-confirma el email para que el médico pueda ingresar de inmediato
      user_metadata: metadata,
    });

    if (error) {
      console.error('[create-staff] Supabase error:', error.message);
      return res.status(400).json({ error: error.message });
    }

    // handle_new_user creates every profile as an inactive patient; grant the role here.
    const access = await applyProfileAccess(supabaseAdmin, data.user.id, { role, isActive: true });
    if (!access.ok) {
      console.error('[create-staff] Setting the profile role failed:', access.error);
      return res.status(500).json({ error: 'No se pudo asignar el rol al usuario.' });
    }

    console.log(`[create-staff] Usuario ${role} creado: ${email} (${data.user.id})`);
    res.status(201).json({ id: data.user.id, email: data.user.email });
  } catch (err) {
    console.error('[create-staff] Unexpected error:', err);
    res.status(500).json({ error: 'Error interno del servidor.' });
  }
});

/**
 * POST /api/create-patient
 * Crea un nuevo usuario paciente en Supabase Auth.
 * Si el email no se proporciona, autogenera uno basado en el DNI ([DNI]@medinex-paciente.com).
 * El trigger handle_new_user crea automáticamente el perfil en public.profiles.
 */
app.post('/api/create-patient', requireAuth, requireAdmin, async (req, res) => {
  if (!supabaseAdmin) {
    return res.status(503).json({ error: 'Servicio de administración no configurado.' });
  }

  const { email, password, full_name, dni, phone, address } = req.body;

  if (!full_name || !dni || !password) {
    return res.status(400).json({ error: 'Campos requeridos: full_name, dni, password.' });
  }

  if (password.length < 6) {
    return res.status(400).json({ error: 'La contraseña debe tener al menos 6 caracteres.' });
  }

  try {
    const targetEmail = email || `${dni.trim()}@medinex-paciente.com`;
    
    const metadata = { 
      full_name, 
      role: 'patient',
      dni: dni.trim(),
      is_active: true
    };
    if (phone) metadata.phone = phone;
    if (address) metadata.address = address;

    const { data, error } = await supabaseAdmin.auth.admin.createUser({
      email: targetEmail,
      password,
      email_confirm: true,
      user_metadata: metadata,
    });

    if (error) {
      console.error('[create-patient] Supabase error:', error.message);
      return res.status(400).json({ error: error.message });
    }

    // handle_new_user creates every profile inactive; an admin-created patient starts active.
    const access = await applyProfileAccess(supabaseAdmin, data.user.id, { role: 'patient', isActive: true });
    if (!access.ok) {
      console.error('[create-patient] Activating the profile failed:', access.error);
      return res.status(500).json({ error: 'No se pudo activar el paciente.' });
    }

    console.log(`[create-patient] Paciente creado: ${targetEmail} (${data.user.id})`);
    res.status(201).json({ id: data.user.id, email: data.user.email, dni: dni.trim() });
  } catch (err) {
    console.error('[create-patient] Unexpected error:', err);
    res.status(500).json({ error: 'Error interno del servidor.' });
  }
});

/**
 * POST /api/create-patient-bulk
 * Crea múltiples pacientes en Supabase Auth a partir de un array de JSON.
 * Procesa en lotes secuenciales de a 5 para evitar rate limits de la API de autenticación.
 */
app.post('/api/create-patient-bulk', requireAuth, requireAdmin, async (req, res) => {
  if (!supabaseAdmin) {
    return res.status(503).json({ error: 'Servicio de administración no configurado.' });
  }

  const patients = req.body;

  if (!Array.isArray(patients)) {
    return res.status(400).json({ error: 'El cuerpo de la petición debe ser un array de pacientes.' });
  }

  console.log(`[create-patient-bulk] Iniciando importación masiva de ${patients.length} pacientes...`);

  const results = {
    summary: { total: patients.length, success: 0, failed: 0 },
    successful: [],
    failures: []
  };

  const createSinglePatient = async (patient, index) => {
    const { name, email, dni, phone, address, password } = patient;

    if (!name || !dni) {
      results.failures.push({
        index,
        dni: dni || 'S/D',
        name: name || 'S/N',
        error: 'Campos obligatorios faltantes: name o dni.'
      });
      results.summary.failed++;
      return;
    }

    const targetPassword = password || dni.trim();
    if (targetPassword.length < 6) {
      results.failures.push({
        index,
        dni: dni.trim(),
        name,
        error: 'La contraseña (o DNI fallback) debe tener al menos 6 caracteres.'
      });
      results.summary.failed++;
      return;
    }

    const targetEmail = email || `${dni.trim()}@medinex-paciente.com`;

    try {
      const metadata = {
        full_name: name,
        role: 'patient',
        dni: dni.trim(),
        is_active: true
      };
      if (phone) metadata.phone = phone;
      if (address) metadata.address = address;

      const { data, error } = await supabaseAdmin.auth.admin.createUser({
        email: targetEmail,
        password: targetPassword,
        email_confirm: true,
        user_metadata: metadata
      });

      const access = error
        ? null
        : await applyProfileAccess(supabaseAdmin, data.user.id, { role: 'patient', isActive: true });

      if (error || !access.ok) {
        results.failures.push({
          index,
          dni: dni.trim(),
          name,
          error: error ? error.message : access.error
        });
        results.summary.failed++;
      } else {
        results.successful.push({
          dni: dni.trim(),
          id: data.user.id
        });
        results.summary.success++;
      }
    } catch (err) {
      results.failures.push({
        index,
        dni: dni.trim(),
        name,
        error: err.message || 'Error inesperado.'
      });
      results.summary.failed++;
    }
  };

  try {
    const batchSize = 5;
    for (let i = 0; i < patients.length; i += batchSize) {
      const batch = patients.slice(i, i + batchSize);
      await Promise.all(batch.map((p, idx) => createSinglePatient(p, i + idx)));
    }

    console.log(`[create-patient-bulk] Importación finalizada. Éxito: ${results.summary.success}, Fallidos: ${results.summary.failed}`);
    res.status(207).json(results);
  } catch (err) {
    console.error('[create-patient-bulk] Unexpected error:', err);
    res.status(500).json({ error: 'Error interno del servidor al procesar el lote.' });
  }
});

/**
 * POST /api/reset-user-password
 * Restablece la contraseña de cualquier usuario (médico o paciente) en Supabase Auth de forma administrativa.
 */
app.post('/api/reset-user-password', requireAuth, requireAdmin, async (req, res) => {
  if (!supabaseAdmin) {
    return res.status(503).json({ error: 'Servicio de administración no configurado.' });
  }

  const { userId, newPassword } = req.body;

  if (!userId || !newPassword) {
    return res.status(400).json({ error: 'Campos requeridos: userId, newPassword.' });
  }

  if (newPassword.length < 6) {
    return res.status(400).json({ error: 'La nueva contraseña debe tener al menos 6 caracteres.' });
  }

  try {
    const { data, error } = await supabaseAdmin.auth.admin.updateUserById(
      userId,
      { password: newPassword }
    );

    if (error) {
      console.error('[reset-user-password] Supabase error:', error.message);
      return res.status(400).json({ error: error.message });
    }

    console.log(`[reset-user-password] Contraseña restablecida exitosamente para usuario ID: ${userId}`);
    res.status(200).json({ message: 'Contraseña actualizada exitosamente' });
  } catch (err) {
    console.error('[reset-user-password] Unexpected error:', err);
    res.status(500).json({ error: 'Error interno del servidor.' });
  }
});

/**
 * POST /api/update-user-email
 * Actualiza el email de acceso (Supabase Auth) de cualquier usuario de forma
 * administrativa. Debe llamarse junto con la actualización de profiles.email
 * — editar solo profiles.email deja al usuario sin poder loguearse con el
 * nuevo email, porque Auth nunca se entera del cambio.
 */
app.post('/api/update-user-email', requireAuth, requireAdmin, async (req, res) => {
  if (!supabaseAdmin) {
    return res.status(503).json({ error: 'Servicio de administración no configurado.' });
  }

  const { userId, newEmail } = req.body;

  if (!userId || !newEmail) {
    return res.status(400).json({ error: 'Campos requeridos: userId, newEmail.' });
  }

  try {
    const { data, error } = await supabaseAdmin.auth.admin.updateUserById(
      userId,
      { email: newEmail, email_confirm: true }
    );

    if (error) {
      console.error('[update-user-email] Supabase error:', error.code, error.message);
      const { status, error: message } = updateEmailErrorResponse(error);
      return res.status(status).json({ error: message });
    }

    console.log(`[update-user-email] Email actualizado exitosamente para usuario ID: ${userId}`);
    res.status(200).json({ message: 'Email actualizado exitosamente' });
  } catch (err) {
    console.error('[update-user-email] Unexpected error:', err);
    res.status(500).json({ error: 'Error interno del servidor.' });
  }
});

/**
 * Build a Nodemailer transporter.
 * Priority:
 *   1. SMTP_HOST env vars (production corporate account)
 *   2. Ethereal fake SMTP (automatic dev fallback — preview URL logged to console)
 */
async function createMailTransporter() {
  if (process.env.SMTP_HOST) {
    return nodemailer.createTransport({
      host: process.env.SMTP_HOST,
      port: parseInt(process.env.SMTP_PORT || '587', 10),
      secure: process.env.SMTP_SECURE === 'true', // true = TLS 465, false = STARTTLS
      auth: {
        user: process.env.SMTP_USER,
        pass: process.env.SMTP_PASS,
      },
    });
  }
  // Dev fallback: Ethereal (generates a free disposable inbox)
  const testAccount = await nodemailer.createTestAccount();
  console.log('[Mailer] Using Ethereal test account:', testAccount.user);
  return nodemailer.createTransport({
    host: 'smtp.ethereal.email',
    port: 587,
    secure: false,
    auth: { user: testAccount.user, pass: testAccount.pass },
  });
}

const FROM_ADDRESS = process.env.SMTP_FROM || process.env.SMTP_USER || 'no-reply@medinex.com';

/**
 * POST /api/email-verification/send
 * Genera un código OTP para el correo del pre-afiliado
 */
app.post('/api/email-verification/send', async (req, res) => {
  if (!supabaseAdmin) {
    return res.status(503).json({ error: 'Servicio de administración no configurado.' });
  }

  const { email } = req.body;
  if (!email) {
    return res.status(400).json({ error: 'El campo email es requerido.' });
  }

  const cleanEmail = normalizeEmail(email);
  const otpCode = generateOtpCode();

  try {
    const { error } = await supabaseAdmin
      .from('contact_verifications')
      .insert({
        channel: 'email',
        contact_value: cleanEmail,
        otp_code: otpCode,
        attempts: 0,
        // TEMPORAL: ventana extendida a 24hs durante pruebas pre-lanzamiento. Volver a 15 min antes de ir a producción real.
        expires_at: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString()
      });

    if (error) {
      console.error('[email-verification/send] Error inserting verification:', error.message);
      return res.status(500).json({ error: `Fallo al generar el código: ${error.message}` });
    }

    // Send OTP via email using Nodemailer
    try {
      const transporter = await createMailTransporter();
      const info = await transporter.sendMail({
        from: `"Medinex" <${FROM_ADDRESS}>`,
        to: cleanEmail,
        subject: 'Tu código de verificación — Medinex',
        text: `Tu código de verificación es: ${otpCode}\n\nVálido por 24 horas. Si no solicitaste este código, ignorá este mensaje.`,
        html: `
          <div style="font-family: 'Segoe UI', Arial, sans-serif; max-width: 480px; margin: 0 auto; background: #0f172a; color: #f1f5f9; border-radius: 16px; overflow: hidden;">
            <div style="background: linear-gradient(135deg, #10b981, #0d9488); padding: 32px; text-align: center;">
              <h1 style="margin: 0; font-size: 28px; letter-spacing: 0.05em;">MED<span style="color: #fff;">IN</span>EX</h1>
              <p style="margin: 4px 0 0; font-size: 11px; letter-spacing: 0.2em; text-transform: uppercase; opacity: 0.8;">Salud Digital</p>
            </div>
            <div style="padding: 40px 32px;">
              <h2 style="margin: 0 0 8px; font-size: 20px; color: #f1f5f9;">Verificación de correo electrónico</h2>
              <p style="color: #94a3b8; font-size: 14px; line-height: 1.6;">Ingresá el siguiente código en el formulario de adhesión para verificar tu correo.</p>
              <div style="margin: 32px 0; text-align: center; background: #1e293b; border: 1px solid #334155; border-radius: 12px; padding: 24px;">
                <span style="font-size: 42px; font-weight: 900; letter-spacing: 12px; color: #10b981; font-family: monospace;">${otpCode}</span>
              </div>
              <p style="color: #64748b; font-size: 12px; text-align: center;">Este código vence en <strong>24 horas</strong>. Si no solicitaste este código, ignorá este mensaje.</p>
            </div>
            <div style="border-top: 1px solid #1e293b; padding: 16px 32px; text-align: center;">
              <p style="color: #475569; font-size: 11px; margin: 0;">Medinex &mdash; Plataforma de Salud Digital</p>
            </div>
          </div>
        `,
      });

      const previewUrl = nodemailer.getTestMessageUrl(info);
      if (previewUrl) {
        console.log(`[Mailer][DEV] Preview OTP email: ${previewUrl}`);
      } else {
        console.log(`[Mailer] OTP enviado a ${cleanEmail} via SMTP.`);
      }
    } catch (mailErr) {
      console.error('[email-verification/send] Fallo al enviar email:', mailErr.message);
      // OTP ya insertado en DB — loguear código en dev para no bloquear el flujo
      if (process.env.NODE_ENV !== 'production') {
        console.log(`[Mailer][DEV FALLBACK] OTP para ${cleanEmail}: ${otpCode}`);
      } else {
        // En producción, eliminar el OTP si no pudo enviarse
        await supabaseAdmin.from('contact_verifications').delete().eq('contact_value', cleanEmail).is('verified_at', null);
        return res.status(500).json({ error: 'No se pudo enviar el código. Intentá nuevamente.' });
      }
    }

    res.status(200).json({ success: true, message: 'Código enviado exitosamente.' });
  } catch (err) {
    console.error('[email-verification/send] Unexpected error:', err);
    res.status(500).json({ error: 'Error interno al generar código OTP.' });
  }
});


/**
 * POST /api/email-verification/verify
 * Valida el código OTP enviado al correo del pre-afiliado
 */
app.post('/api/email-verification/verify', async (req, res) => {
  if (!supabaseAdmin) {
    return res.status(503).json({ error: 'Servicio de administración no configurado.' });
  }

  const { email, code } = req.body;
  if (!email || !code) {
    return res.status(400).json({ error: 'Faltan los campos email y code.' });
  }

  const cleanEmail = normalizeEmail(email);
  const cleanCode = code.trim();

  try {
    // Buscar desafío activo más reciente
    const { data: challenges, error } = await supabaseAdmin
      .from('contact_verifications')
      .select('*')
      .eq('contact_value', cleanEmail)
      .eq('channel', 'email')
      .is('verified_at', null)
      .gt('expires_at', new Date().toISOString())
      .order('created_at', { ascending: false })
      .limit(1);

    if (error || !challenges || challenges.length === 0) {
      return res.status(400).json({ error: 'El código ha expirado o no existe. Solicitá uno nuevo.' });
    }

    const challenge = challenges[0];

    if (challenge.attempts >= 5) {
      return res.status(400).json({ error: 'Superaste el número máximo de intentos. Solicitá un nuevo código.' });
    }

    if (challenge.otp_code === cleanCode) {
      // Marcar desafío como verificado
      await supabaseAdmin
        .from('contact_verifications')
        .update({ verified_at: new Date().toISOString() })
        .eq('id', challenge.id);

      res.status(200).json({ success: true, message: 'Correo verificado con éxito.' });
    } else {
      // Incrementar intentos fallidos
      await supabaseAdmin
        .from('contact_verifications')
        .update({ attempts: challenge.attempts + 1 })
        .eq('id', challenge.id);

      res.status(400).json({ error: 'Código incorrecto.' });
    }
  } catch (err) {
    console.error('[email-verification/verify] Unexpected error:', err);
    res.status(500).json({ error: 'Error interno al validar código OTP.' });
  }
});

app.post('/api/adhesion/check-duplicates', checkDuplicatesHandler({ supabaseAdmin }));

// PATCH /api/adhesion-requests/:id/email — admin corrects the email of a pending request.
app.patch('/api/adhesion-requests/:id/email', requireAuth, requireAdmin, updateAdhesionEmailHandler({ supabaseAdmin }));

// Patient: heads-up WhatsApp to the doctor (opt-in per doctor) after booking an appointment.
app.post('/api/appointments/:id/notify-doctor', requireAuth, (req, res, next) => {
  if (!waha) return res.status(503).json({ status: 'failed', reason: 'whatsapp_not_configured' });
  return notifyDoctorAppointmentHandler({ supabaseAdmin, waha })(req, res, next);
});

// Admin: resend the activation email to an approved affiliate without a password.
app.post(
  '/api/resend-activation',
  requireAuth,
  requireAdmin,
  resendActivationHandler({ supabaseAdmin, createMailTransporter, fromAddress: FROM_ADDRESS, publicAppUrl: PUBLIC_APP_URL })
);

/**
 * POST /api/approve-adhesion
 * Aprueba una solicitud de adhesión (fallback manual del admin). The activation
 * itself lives in server/adhesionActivation.js, shared with auto-activation.
 */
app.post('/api/approve-adhesion', requireAuth, requireAdmin, async (req, res) => {
  const { status, body } = await activateAdhesion(
    {
      supabaseAdmin,
      mercadoPagoEnabled,
      mpFetch,
      createMailTransporter,
      fromAddress: FROM_ADDRESS,
      publicAppUrl: PUBLIC_APP_URL,
      emailVerificationRequired: EMAIL_VERIFICATION_REQUIRED,
    },
    req.body?.adhesionId,
    { source: 'admin' }
  );
  res.status(status).json(body);
});

/**
 * POST /api/adhesion-requests/:id/release-activation
 * Admin: releases an activation that crashed after creating the auth user
 * (stale claim). Deletes the orphan account only when it is provably that
 * orphan, then clears the claim so "Aprobar" can run again
 * (server/adhesionActivationRecovery.js documents the checks and contract).
 */
app.post('/api/adhesion-requests/:id/release-activation', requireAuth, requireAdmin, async (req, res) => {
  const { status, body } = await releaseStuckActivation({ supabaseAdmin }, req.params.id);
  res.status(status).json(body);
});

/**
 * POST /api/adhesion/:id/activate
 * Public, mirrors /api/adhesion/preapproval (the adhesion form has no session).
 * Activates the request right after submit once the titular email is verified
 * server-side and the DNI/CUIL are not registered yet
 * (server/adhesionAutoActivation.js documents the response contract).
 * Rate-limited per client IP (server/rateLimits.js).
 */
const activateAdhesionLimiter = createActivateAdhesionLimiter();
app.post('/api/adhesion/:id/activate', activateAdhesionLimiter, async (req, res) => {
  const { status, body } = await autoActivateAdhesion(
    {
      supabaseAdmin,
      mercadoPagoEnabled,
      mpFetch,
      createMailTransporter,
      fromAddress: FROM_ADDRESS,
      publicAppUrl: PUBLIC_APP_URL,
      emailVerificationRequired: EMAIL_VERIFICATION_REQUIRED,
    },
    req.params.id
  );
  res.status(status).json(body);
});

/**
 * POST /api/adhesion/dni-upload-urls
 * Public (the adhesion form has no session). Reserves the adhesion request id
 * and returns signed upload URLs for the titular's DNI photos, the only way
 * to write to the private bucket (server/adhesionDniPhotos.js).
 * Rate-limited per client IP (server/rateLimits.js).
 */
const dniUploadUrlsLimiter = createDniUploadUrlsLimiter();
app.post('/api/adhesion/dni-upload-urls', dniUploadUrlsLimiter, async (req, res) => {
  const { status, body } = await createDniUploadUrls({ supabaseAdmin }, req.body);
  res.status(status).json(body);
});

/**
 * GET /api/advisor/stats
 * Devuelve indicadores de ventas y comisiones acumuladas del asesor comercial autenticado
 */
app.get('/api/advisor/stats', requireAuth, async (req, res) => {
  try {
    res.status(200).json(await computeAdvisorStats({ supabaseAdmin }, req.user.id));
  } catch (err) {
    console.error('[advisor/stats] Error:', err);
    res.status(500).json({ error: 'Error al recuperar estadísticas de venta.' });
  }
});

/**
 * POST /api/advisor/increment-share
 * Incrementa en 1 el contador de enlaces compartidos del asesor autenticado
 */
app.post('/api/advisor/increment-share', requireAuth, async (req, res) => {
  try {
    // Role check via JWT metadata (already validated by requireAuth — no extra DB query needed)
    const role = req.user.user_metadata?.role;
    if (role !== 'advisor') {
      return res.status(403).json({ error: 'Acceso denegado. Se requiere rol de asesor comercial.' });
    }

    // Commission-freeze "Corte 2" (sdd/advisor-auto-provisioning, design 3.7,
    // Esc.10): a deactivated advisor's session is not closed on the spot, but
    // must stop generating new activity/metrics from here on.
    const { data: callerProfile, error: callerProfileError } = await supabaseAdmin
      .from('profiles')
      .select('is_active')
      .eq('id', req.user.id)
      .maybeSingle();

    if (callerProfileError) throw callerProfileError;

    if (!isAdvisorAccountActive(callerProfile)) {
      return res.status(403).json({ error: 'Cuenta de asesor desactivada.' });
    }

    // Atomic increment via direct RPC call — PostgreSQL handles the increment server-side
    const { data: newCount, error: rpcErr } = await supabaseAdmin
      .rpc('increment_links_shared', { row_id: req.user.id });

    if (rpcErr) {
      // No read-then-write fallback here on purpose: it would reintroduce
      // the exact lost-update race the increment_links_shared RPC exists to
      // eliminate. Failing loudly beats silently reintroducing the bug.
      console.error('[advisor/increment-share] RPC error:', rpcErr);
      return res.status(500).json({ error: 'Error al registrar compartición de enlace.' });
    }

    if (newCount === null || newCount === undefined) {
      return res.status(404).json({ error: 'Ficha comercial de asesor no encontrada.' });
    }

    res.status(200).json({ success: true, linksSharedCount: newCount });
  } catch (err) {
    console.error('[advisor/increment-share] Error:', err);
    res.status(500).json({ error: 'Error al registrar compartición de enlace.' });
  }
});


/**
 * GET /api/announcements
 * Lista todos los comunicados oficiales mapeando la bandera de leído/no leído
 */
app.get('/api/announcements', requireAuth, async (req, res) => {
  try {
    const { data: announcements, error: annError } = await supabaseAdmin
      .from('announcements')
      .select('*')
      .order('created_at', { ascending: false });

    if (annError) throw annError;

    const { data: reads, error: readsError } = await supabaseAdmin
      .from('announcement_reads')
      .select('announcement_id')
      .eq('user_id', req.user.id);

    if (readsError) throw readsError;

    const readIds = new Set((reads || []).map(r => r.announcement_id));

    const enrichedAnnouncements = announcements.map(ann => ({
      ...ann,
      read: readIds.has(ann.id)
    }));

    res.status(200).json(enrichedAnnouncements);
  } catch (err) {
    console.error('[announcements] Error:', err);
    res.status(500).json({ error: 'Error al recuperar comunicados.' });
  }
});

/**
 * POST /api/announcements/:id/read
 * Marca un comunicado como leído para el asesor autenticado
 */
app.post('/api/announcements/:id/read', requireAuth, async (req, res) => {
  const { id: announcementId } = req.params;
  try {
    const { error } = await supabaseAdmin
      .from('announcement_reads')
      .upsert(
        { announcement_id: announcementId, user_id: req.user.id },
        { onConflict: 'announcement_id,user_id' }
      );

    if (error) throw error;
    res.status(200).json({ success: true });
  } catch (err) {
    console.error('[announcements/read] Error:', err);
    res.status(500).json({ error: 'Error al marcar comunicado como leído.' });
  }
});

// Alta y provisión automatizada de asesores comerciales (OCC Admin Only)
app.post('/api/create-advisor', requireAuth, requireAdmin, async (req, res) => {
  try {
    if (!supabaseAdmin) {
      return res.status(503).json({ error: 'Servicio de autenticación no disponible temporalmente.' });
    }

    const { email, password, firstName, lastName, promoterCode, dni, phone, address } = req.body;

    // 2. Validaciones de campos requeridos — se testea el valor trimmeado
    // para que un valor solo con espacios no pase el check y termine
    // escribiéndose como cadena vacía (password se testea crudo, no tiene
    // semántica de trim)
    if (!email?.trim() || !password || !firstName?.trim() || !lastName?.trim() || !promoterCode?.trim() || !dni?.trim() || !phone?.trim() || !address?.trim()) {
      return res.status(400).json({ error: 'Faltan campos obligatorios para dar de alta al asesor.' });
    }

    const cleanCode = promoterCode.trim().toUpperCase();

    // 3. Validar duplicidad de código de promotor (la constraint UNIQUE real
    // vive en producers.producer_code — profiles.promoter_code no la cubre,
    // p.ej. un producer placeholder sin profile vinculado como 'LANDING'
    // sería invisible a ese chequeo)
    const { data: existingProducer } = await supabaseAdmin
      .from('producers')
      .select('id')
      .eq('producer_code', cleanCode)
      .maybeSingle();

    if (existingProducer) {
      return res.status(400).json({ error: `El código de promotor '${cleanCode}' ya se encuentra asignado.` });
    }

    // 4. Crear usuario en Supabase Auth
    const fullName = `${firstName.trim()} ${lastName.trim()}`;
    const { data: newAuthUser, error: createUserError } = await supabaseAdmin.auth.admin.createUser({
      email: email.trim(),
      password: password,
      email_confirm: true,
      user_metadata: { role: 'advisor', full_name: fullName }
    });

    if (createUserError) {
      return res.status(400).json({ error: createUserError.message });
    }

    const newUserId = newAuthUser.user.id;

    // 5. Actualizar el perfil del asesor en `profiles`
    const { error: updateProfileError } = await supabaseAdmin
      .from('profiles')
      .update({
        role: 'advisor',
        promoter_code: cleanCode,
        first_name: firstName.trim(),
        last_name: lastName.trim(),
        dni: normalize(dni),
        phone: phone.trim(),
        address: address.trim(),
        is_active: true
      })
      .eq('id', newUserId);

    if (updateProfileError) {
      // Revertir creación de auth ante fallos
      const { error: rollbackAuthError } = await supabaseAdmin.auth.admin.deleteUser(newUserId);
      if (rollbackAuthError) {
        console.error('CRITICAL: rollback failed, orphaned auth user/profile may remain:', rollbackAuthError);
      }
      return res.status(500).json({ error: 'Error al actualizar el perfil de base de datos del asesor.' });
    }

    // 6. Insertar en tabla comercial `producers`
    const { error: insertProducerError } = await supabaseAdmin
      .from('producers')
      .insert({
        id: newUserId,
        name: fullName,
        producer_code: cleanCode,
        email: email.trim(),
        phone: phone.trim(),
        commission_rate: 10.00, // Comisión fija default 10%
        status: 'active',
        links_shared_count: 0
      });

    if (insertProducerError) {
      // Revertir perfil y auth para consistencia total. is_active: false
      // porque el rol se revierte a 'patient' y, por handle_new_user(), un
      // paciente recién creado es inactivo por defecto (requiere
      // aprobación) — dejar is_active en `true` (el valor que puso el update
      // de aprovisionamiento) dejaría el perfil revertido a medias.
      const { error: rollbackProfileError } = await supabaseAdmin
        .from('profiles')
        .update({
          role: 'patient',
          promoter_code: null,
          first_name: null,
          last_name: null,
          dni: null,
          phone: null,
          address: null,
          is_active: false
        })
        .eq('id', newUserId);
      if (rollbackProfileError) {
        console.error('CRITICAL: rollback failed, orphaned auth user/profile may remain:', rollbackProfileError);
      }
      const { error: rollbackAuthError } = await supabaseAdmin.auth.admin.deleteUser(newUserId);
      if (rollbackAuthError) {
        console.error('CRITICAL: rollback failed, orphaned auth user/profile may remain:', rollbackAuthError);
      }
      return res.status(500).json({ error: 'Error al registrar la ficha comercial del productor.' });
    }

    res.status(201).json({ success: true, id: newUserId });
  } catch (err) {
    console.error('[create-advisor] Error inesperado:', err);
    res.status(500).json({ error: 'Error interno en el servidor.' });
  }
});

// Alta de supervisores comerciales (OCC Admin Only). Logic: server/supervisors.js
app.post('/api/create-supervisor', requireAuth, requireAdmin, (req, res) =>
  createSupervisorHandler(supabaseAdmin, req, res)
);

/**
 * POST /api/affiliates/:id/cancel
 * "Dar de baja": cancels the MercadoPago automatic debit first (fail closed),
 * then records the cancellation, effective at the end of the paid coverage
 * (server/affiliateCancellation.js, odd/tasks/affiliate-cancellation.md).
 */
app.post('/api/affiliates/:id/cancel', requireAuth, requireAdmin, async (req, res) => {
  try {
    await cancelAffiliateHandler(req, res, {
      supabaseAdmin,
      mpFetch: mercadoPagoEnabled ? mpFetch : null,
      handleSubscriptionEvent,
    });
  } catch (err) {
    console.error('[affiliate-cancel] Error inesperado:', err);
    res.status(500).json({ error: 'Error interno en el servidor.' });
  }
});

/**
 * PATCH /api/advisors/:id/status
 * Activa/desactiva un asesor comercial de forma atómica (sdd/advisor-auto-provisioning,
 * design 3.3). Business logic lives in server/advisors.js — this route only
 * wires the admin-only gate.
 */
app.patch('/api/advisors/:id/status', requireAuth, requireAdmin, async (req, res) => {
  try {
    await setAdvisorStatusHandler(req, res, { supabaseAdmin });
  } catch (err) {
    console.error('[advisors/status] Error inesperado:', err);
    res.status(500).json({ error: 'Error interno en el servidor.' });
  }
});

/**
 * GET /api/advisors/search
 * Búsqueda ampliada de asesores por nombre, apellido, DNI, código o email,
 * incluyendo inactivos (sdd/advisor-auto-provisioning, design 3.4).
 */
app.get('/api/advisors/search', requireAuth, requireAdmin, async (req, res) => {
  try {
    await searchAdvisorsHandler(req, res, { supabaseAdmin });
  } catch (err) {
    console.error('[advisors/search] Error inesperado:', err);
    res.status(500).json({ error: 'Error interno en el servidor.' });
  }
});

// Catch-all middleware to serve index.html for SPA routing
// This is the most compatible way for Express 5
app.use((req, res) => {
  res.sendFile(join(distPath, 'index.html'));
});

const PORT = process.env.PORT || (process.env.NODE_ENV === 'production' ? 3000 : 3001);
app.listen(PORT, '0.0.0.0', () => {
  console.log(`🚀 TeleMed Pro corriendo en puerto ${PORT}`);
  console.log(`🌍 Entorno: ${process.env.NODE_ENV || 'development'}`);
  if (process.env.NODE_ENV === 'production') {
    console.log(`📁 Sirviendo archivos estáticos desde: ${distPath}`);
  }

  // Emails the admin when the WhatsApp (WAHA) session stays down. Opt-in: needs WHATSAPP_ALERT_EMAIL.
  const alertEmail = process.env.WHATSAPP_ALERT_EMAIL;
  if (waha && alertEmail) {
    createWhatsappSessionMonitor({
      waha,
      sendAlert: async (event) => {
        const transporter = await createMailTransporter();
        await transporter.sendMail({ from: `"Medinex" <${FROM_ADDRESS}>`, to: alertEmail, ...buildSessionAlertEmail(event) });
      },
    }).start();
    console.log('📡 Monitor de sesión de WhatsApp activo');
  } else if (waha) {
    console.warn('⚠️ WHATSAPP_ALERT_EMAIL no configurado: no habrá aviso si cae la sesión de WhatsApp.');
  }
});

// Hourly sweep of DNI photo folders that never got an adhesion row.
if (supabaseAdmin) {
  const sweepOrphanDniPhotos = () =>
    cleanupOrphanDniPhotos({ supabaseAdmin })
      .then(({ removed }) => {
        if (removed.length) console.log(`[dni-photos] Removed ${removed.length} orphan file(s).`);
      })
      .catch((err) => console.error('[dni-photos] Orphan cleanup failed:', err?.message || err));
  sweepOrphanDniPhotos();
  setInterval(sweepOrphanDniPhotos, ORPHAN_CLEANUP_INTERVAL_MS).unref();
}

// Automatic prospect intake: lead surveys with consent become prospects and adhesions advance them.
startProspectIntakeJob({ supabaseAdmin });

// WhatsApp bot retention: conversations idle for 15 days are deleted (may carry health data).
if (whatsappBot) {
  startWhatsappBotRetentionJob({ supabaseAdmin });
}

// Affiliate cancellations: blocks the login once a scheduled "baja" is due.
startAffiliateCancellationJob({ supabaseAdmin });

// Periodic Mercado Pago query: records debit rejections (and charges) whose webhook never arrived.
const debitRejectionsHours = Number(process.env.MP_DEBIT_SYNC_INTERVAL_HOURS);
startDebitRejectionJob({
  supabaseAdmin,
  mpFetch: mercadoPagoEnabled ? mpFetch : null,
  sendPaymentReceipt,
  notifyDebitPayment,
  notifyDebitRejection,
  intervalMs: debitRejectionsHours > 0 ? debitRejectionsHours * 60 * 60 * 1000 : DEBIT_REJECTIONS_INTERVAL_MS,
});

// Debit alerts: tells the affiliate's advisor (in-app + WhatsApp) when the debit was never
// completed after a day, was rejected, or was cancelled without a baja.
startDebitAdvisorAlertsJob({ supabaseAdmin, waha });