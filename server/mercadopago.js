// server/mercadopago.js
//
// The ONLY module that knows Mercado Pago's wire format (design REV 6,
// design-appendix "File Changes" / "Interfaces"). Every function here is a
// plain function of its explicit arguments — no Express/request context is
// held anywhere in this file, so a future scheduler or Edge Function can call
// `runDeferredReconciliation` (PR 4) with zero refactor.
//
// PR 2 SCOPE: this file implements ONLY the wire-format primitives —
// signature verification, key derivation, timestamp resolution, and the two
// webhook-side handlers (`handlePaymentSettlement`, `handleSubscriptionEvent`).
//
// PR 3 ADDITION: `routeWebhookNotification` — the topic-to-re-fetch-to-
// handler dispatch table (D-C), factored out of `server.js` so it stays
// unit-testable without an Express/Supabase harness. `server.js` itself only
// verifies the signature and maps the returned `{status, body}` onto the
// HTTP response.
//
// PR 4 ADDITION: `runDeferredReconciliation` — the D-H reconciliation sweep's
// four passes (B, A, C, D). A plain function of `(ctx, options)` with no
// Express/request context, exactly like every other export here, so a future
// scheduler or Edge Function can call it with zero refactor. It reuses
// `handlePaymentSettlement`/`handleSubscriptionEvent`/`deriveSubscriptionEventKey`
// verbatim — it holds NO divergent replay logic of its own (design-appendix
// D-H/R22: a divergent path would derive its own dedup keys and lose the
// idempotency guarantee both the live webhook and this sweep depend on).
//
// Base: sdd/mercadopago-integration design REV 6 (D-A, D-B, D-C, D-D, D-H)
// and its appendix (Race Conditions & Recovery, Interfaces). Design is FINAL
// for this change.

import crypto from 'node:crypto';
import { postAdhesionCheckoutPayment } from './adhesionPayments.js';

// ── Constants ────────────────────────────────────────────────────────────

// MP payment statuses that will NEVER transition further — safe to mark
// resolution_state='final' immediately. Every other non-'approved' status
// (pending, in_process, in_mediation, authorized) is assumed to still become
// 'approved' (or a status in this list) later, so must stay 'pending' to
// remain visible to future redelivery/retry.
//
// Assumption (design-appendix Open Question 6): MP emits a follow-up
// notification when an 'authorized' (two-step, capture=false) payment expires
// without being captured. If MP ever lets one silently expire with no further
// webhook, that payment's audit row stays resolution_state='pending' forever —
// not a data-corruption risk (the row is simply never marked final), just
// wasted retry cycles in the D-H sweep.
// Exported (not just module-private) so runDeferredReconciliation's Pass A
// can classify a re-attempted `not_approved` settlement outcome using the
// SAME terminal-status list handlePaymentSettlement itself used to decide
// resolution_state, rather than maintaining a second copy that could drift.
export const TERMINAL_REJECTED_PAYMENT_STATUSES = ['rejected', 'cancelled', 'refunded', 'charged_back'];

// Settlement outcomes that posted the money but need a human decision.
const NEEDS_ADMIN_SETTLEMENT_OUTCOMES = ['window_reset', 'affiliate_cancelled'];

const SIGNATURE_MAX_SKEW_SECONDS = 300;

// ── verifyWebhookSignature ───────────────────────────────────────────────

/**
 * Verifies Mercado Pago's `x-signature` header before any DB access (D-C).
 *
 * Header shape: `ts=<unix>,v1=<hex>`. The signed manifest is
 * `id:{dataId};request-id:{x-request-id};ts:{ts};` — MP hashes this
 * manifest string, NOT the raw request body.
 *
 * Validated against MP sandbox (design-appendix Open Question 5): the manifest
 * shape and the `x-request-id` header are the same for the `payment`,
 * `subscription_preapproval` and `subscription_authorized_payment` topics. If a
 * notification is rejected here with an otherwise well-formed header, check
 * this assumption FIRST before assuming a bug in this function.
 *
 * @param {Record<string, string | undefined>} headers - lowercased request headers (Express convention)
 * @param {string} dataId - the resource id this notification is addressing (`data.id` from the webhook body)
 * @param {string} secret - `MERCADOPAGO_WEBHOOK_SECRET`
 * @returns {boolean}
 */
export function verifyWebhookSignature(headers, dataId, secret) {
  if (!headers || dataId === undefined || dataId === null || !secret) {
    return false;
  }

  const signatureHeader = headers['x-signature'];
  if (!signatureHeader || typeof signatureHeader !== 'string') {
    return false;
  }

  const parts = {};
  for (const segment of signatureHeader.split(',')) {
    const separatorIndex = segment.indexOf('=');
    if (separatorIndex === -1) continue;
    const key = segment.slice(0, separatorIndex).trim();
    const value = segment.slice(separatorIndex + 1).trim();
    if (key) parts[key] = value;
  }

  const ts = parts.ts;
  const providedV1 = parts.v1;
  if (!ts || !providedV1) {
    return false;
  }

  const tsNumber = Number(ts);
  if (!Number.isFinite(tsNumber)) {
    return false;
  }

  const nowSeconds = Math.floor(Date.now() / 1000);
  if (Math.abs(nowSeconds - tsNumber) > SIGNATURE_MAX_SKEW_SECONDS) {
    return false;
  }

  const requestId = headers['x-request-id'] || '';
  const manifest = `id:${dataId};request-id:${requestId};ts:${ts};`;
  const expectedV1 = crypto.createHmac('sha256', secret).update(manifest).digest('hex');

  const expectedBuffer = Buffer.from(expectedV1, 'hex');
  const providedBuffer = Buffer.from(providedV1, 'hex');

  // crypto.timingSafeEqual throws on unequal-length buffers — a length
  // mismatch is itself proof of an invalid signature, so short-circuit to
  // `false` instead of letting it throw.
  if (expectedBuffer.length !== providedBuffer.length) {
    return false;
  }

  return crypto.timingSafeEqual(expectedBuffer, providedBuffer);
}

// ── deriveSubscriptionEventKey ───────────────────────────────────────────

/**
 * The SINGLE, shared mapping from a re-fetched MP resource + status to a
 * `(event_type, mp_resource_id)` dedup key and a target subscription status
 * (D-D). The webhook, `/api/approve-adhesion`'s reconciliation (PR 3) and
 * every D-H sweep pass (PR 4) MUST all call this — none may build the
 * `event_type` string independently, or two derivations could produce
 * differently-shaped keys for the SAME logical transition and defeat the
 * composite dedup on `mercadopago_events`.
 *
 * `kind` is the RE-FETCHED resource kind (never the raw webhook `type`):
 * `'preapproval'` for `subscription_preapproval` notifications, or
 * `'authorized_payment'` for the lifecycle half of `subscription_authorized_payment`
 * notifications (its ledger-settlement half is handled separately by
 * `handlePaymentSettlement`, keyed by `external_ref`, not by this function).
 *
 * Assumption (design-appendix Open Question 3): MP emits
 * `preapproval.status === 'paused'` under the `subscription_preapproval`
 * topic — if pauses ever arrive under a different topic or shape, this branch
 * would never fire.
 *
 * @param {{ id: string | number, status: string } | null | undefined} resource
 * @param {'preapproval' | 'authorized_payment'} kind
 * @returns {{ eventType: string, mpResourceId: string | number, newStatus: string } | null}
 */
/**
 * Nested payment statuses that make a `processed` invoice a FAILED debit. Only a charge that
 * never went through: an approved debit later refunded or charged back also stays `processed`
 * (with a newer `last_modified`), and it must not flip a paying affiliate to payment_failed —
 * the payment topic already escalates refunds/chargebacks as needs_admin.
 */
const PROCESSED_DEBIT_FAILED_PAYMENT_STATUSES = ['rejected', 'cancelled'];

export function deriveSubscriptionEventKey(resource, kind) {
  if (!resource || resource.id === undefined || resource.id === null || !resource.status) {
    return null;
  }

  if (kind === 'preapproval') {
    switch (resource.status) {
      case 'authorized':
        return { eventType: 'subscription_preapproval_authorized', mpResourceId: resource.id, newStatus: 'authorized' };
      case 'cancelled':
        return { eventType: 'subscription_preapproval_cancelled', mpResourceId: resource.id, newStatus: 'cancelled' };
      case 'paused':
        // Routed to the SAME target status as a real cancellation (D-D:
        // "no functioning auto-debit ⇒ list price" is exactly what a pause
        // is), but under its OWN event_type so the dedup slot never collides
        // with an actual `cancelled` notification for the same preapproval.
        return { eventType: 'subscription_preapproval_paused', mpResourceId: resource.id, newStatus: 'cancelled' };
      default:
        return null; // 'pending' and any other status: ack, audit only, non-modelled
    }
  }

  if (kind === 'authorized_payment') {
    switch (resource.status) {
      case 'processed':
        // MP documents the invoice status as scheduled | processed | recycling | canceled:
        // a debit whose last retry failed ends 'processed' with a rejected nested payment
        // ("collected or exceeded retries"), never with a top-level 'rejected'.
        // https://www.mercadopago.com.ar/developers/en/reference/online-payments/subscriptions/authorized-payment-search/get.md
        // https://www.mercadopago.com.ar/developers/en/docs/subscriptions/integration-configuration/subscription-no-associated-plan/authorized-payments
        if (PROCESSED_DEBIT_FAILED_PAYMENT_STATUSES.includes(resource.payment?.status)) {
          return { eventType: 'subscription_authorized_payment_rejected', mpResourceId: resource.id, newStatus: 'payment_failed' };
        }
        return { eventType: 'subscription_authorized_payment_processed', mpResourceId: resource.id, newStatus: 'authorized' };
      case 'recycling':
        // MP keeps a failed debit in 'recycling' while it retries it (seen in production:
        // 4 attempts over 8 days before the final processed+rejected). The first failed
        // attempt is already a rejection the advisor must hear about. It shares the key of
        // the final processed+rejected state, so dedup keeps one failure per invoice.
      case 'rejected':
        // Kept for compatibility with the earlier sandbox observation; MP's reference does not list it.
        return { eventType: 'subscription_authorized_payment_rejected', mpResourceId: resource.id, newStatus: 'payment_failed' };
      default:
        return null; // 'scheduled': not charged yet, ack/audit only
    }
  }

  return null;
}

// ── resolveOccurredAt ─────────────────────────────────────────────────────

/**
 * ONE ordered fallback chain per re-fetched resource kind (D-D), reconciling
 * REV 5's self-contradiction where two different rows named different
 * fallbacks for the SAME underlying MP payment object.
 *
 * | kind                | ordered fallback chain                                               |
 * |---------------------|-----------------------------------------------------------------------|
 * | `payment`           | `date_approved` (only when `status==='approved'`) → `date_last_updated` → `date_created` |
 * | `authorized_payment`| `last_modified` → `resolveOccurredAt(ap.payment,'payment')` → `date_created` |
 * | `preapproval`       | `last_modified` → `date_created`                                     |
 *
 * If every candidate is absent, returns `null` — callers (`record_mercadopago_subscription_event`)
 * MUST fail closed on `null` rather than substituting `now()`, which is
 * always newer than anything stored and would silently disable the recency
 * guard in the permissive direction (R23).
 *
 * Assumption (design-appendix Open Question 2): MP populates at least one of
 * these fields per resource kind. If a kind ever reliably lacks every
 * candidate, R23's fail-closed path becomes the NORMAL path rather than the
 * exception, and this chain needs an extra candidate.
 *
 * @param {Record<string, any> | null | undefined} resource
 * @param {'payment' | 'authorized_payment' | 'preapproval'} kind
 * @returns {string | null} ISO timestamp string, or null if unresolved
 */
export function resolveOccurredAt(resource, kind) {
  if (!resource) return null;

  if (kind === 'payment') {
    if (resource.status === 'approved' && resource.date_approved) return resource.date_approved;
    if (resource.date_last_updated) return resource.date_last_updated;
    if (resource.date_created) return resource.date_created;
    return null;
  }

  if (kind === 'authorized_payment') {
    if (resource.last_modified) return resource.last_modified;
    // The nested object IS a payment, so it re-enters the `payment` chain
    // above instead of this row naming its own payment-object fields.
    const nested = resolveOccurredAt(resource.payment, 'payment');
    if (nested) return nested;
    if (resource.date_created) return resource.date_created;
    return null;
  }

  if (kind === 'preapproval') {
    if (resource.last_modified) return resource.last_modified;
    if (resource.date_created) return resource.date_created;
    return null;
  }

  return null;
}

/**
 * MP preapproval ids are 32 lowercase hex chars. Used to tell a real id apart
 * from placeholder text (e.g. 'missing_preapproval_id') stored in an audit
 * row's `detail`, which must never be fed back as a lookup hint.
 */
export function isPreapprovalId(value) {
  return typeof value === 'string' && /^[0-9a-f]{32}$/.test(value);
}

/** Positive finite amount check (a 0-amount approved payment settles nothing). */
function isPositiveAmount(value) {
  // MP normally sends a number; accept a numeric string too so a real payment is never dropped as zero.
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  return typeof n === 'number' && Number.isFinite(n) && n > 0;
}

// ── handlePaymentSettlement ───────────────────────────────────────────────

const ADHESION_CHECKOUT_REFERENCE_PATTERN = /^adhesion:([^:]+):checkout$/;
const CHECKOUT_PRO_REFERENCE_PATTERN = /^affiliate:([^:]+):invoice:([^:]+)$/;
// Débito-automático charges inherit the preapproval's own external_reference
// (`adhesion:<id>`, server/adhesionPayments.js), unlike Checkout Pro payments.
const DEBIT_ADHESION_REFERENCE_PATTERN = /^adhesion:([^:]+)$/;
// Cash ticket for a period with no invoice yet (odd/cash-payment-without-invoice).
const CASH_PERIOD_REFERENCE_PATTERN = /^affiliate:([^:]+):period:(\d{4}-(?:0[1-9]|1[0-2]))$/;

/**
 * Refresh-on-redelivery audit write for the `mercadopago_events` table,
 * scoped to the `payment` topic only. Delegates to the
 * `record_mercadopago_payment_audit_event` SECURITY DEFINER RPC
 * (`20260727000000_mercadopago_payment_audit_rpc.sql`) rather than a
 * client-side `.upsert()` (Judgment Day Round 2): a bare client-side
 * `ON CONFLICT DO UPDATE` had no way to (a) guard a `'duplicate'` outcome
 * from clobbering a previously-recorded real outcome on the routine case of
 * an ordinary webhook redelivery, or (b) guard `resolution_state` from
 * regressing away from `'final'`. Both guards now live in the RPC, applied
 * server-side regardless of which fields a given call site happens to pass.
 *
 * Every `handlePaymentSettlement` call site passes the SAME literal
 * `event_type: 'payment'`, so the composite `(event_type, mp_resource_id)`
 * key degrades to a bare `mp_resource_id` key for this topic — every
 * redelivery for the same payment id refreshes the row with the latest
 * known outcome/resolution_state (subject to the RPC's monotonic guards),
 * never freezing at the first-seen delivery. Callers MUST pass the complete,
 * current field set (explicit `null` where a value is genuinely unknown) —
 * the RPC fully overwrites `detail`/`invoice_id`/`profile_id`/`amount` on
 * every call, it does not merge partial updates.
 *
 * @param {import('@supabase/supabase-js').SupabaseClient} supabaseAdmin
 * @param {{ mp_resource_id: string, mp_status?: string|null, outcome: string, resolution_state: string, detail?: string|null, invoice_id?: string|null, profile_id?: string|null, amount?: number|null }} row
 */
async function writeMercadopagoAuditEvent(supabaseAdmin, row) {
  return supabaseAdmin.rpc('record_mercadopago_payment_audit_event', {
    p_mp_resource_id: row.mp_resource_id,
    p_mp_status: row.mp_status ?? null,
    p_outcome: row.outcome,
    p_resolution_state: row.resolution_state,
    p_detail: row.detail ?? null,
    p_invoice_id: row.invoice_id ?? null,
    p_profile_id: row.profile_id ?? null,
    p_amount: row.amount ?? null,
  });
}

/**
 * Best-effort realtime notification for a settled payment. Mirrors the
 * `notifications` insert pattern used by the finalize-consultation edge
 * function: never throws, a failure here must not roll back or block the
 * settlement itself — the money has already been posted by the time this
 * runs.
 *
 * @param {import('@supabase/supabase-js').SupabaseClient} supabaseAdmin
 * @param {{ userId: string, amount: number }} params
 */
async function notifyPaymentSettled(supabaseAdmin, { userId, amount }) {
  try {
    const { error } = await supabaseAdmin.from('notifications').insert({
      user_id: userId,
      title: 'Pago acreditado',
      message: `Registramos tu pago de $${amount.toLocaleString()}. Tu cuenta corriente ya está actualizada.`,
      type: 'success',
      link: '/payments',
    });

    if (error) {
      console.error('[mercadopago] Error enviando notificación de pago:', error.message);
    }
  } catch (err) {
    console.error('[mercadopago] Error enviando notificación de pago:', err?.message || String(err));
  }
}

/**
 * Correlates a re-fetched, APPROVED payment to the invoice it should settle
 * (D-C "Invoice correlation"). Never trusts the parsed reference string for
 * WHO to bill — only for WHICH invoice to look up; the actual billed entity
 * always comes from the server-side re-read invoice row (R25).
 *
 * @returns {Promise<{ invoice: any | null, outcome: string | null, detail?: any }>}
 *   `outcome` is null when a payable invoice was found; otherwise it names
 *   the deferral/rejection reason for the caller to audit.
 */
async function correlateInvoice(supabaseAdmin, payment, preapprovalId, occurredAt = null) {
  const reference = payment.external_reference || null;

  // A débito charge carrying the preapproval's `adhesion:<id>` reference is
  // correlated through its subscription, exactly like a charge with no
  // reference. The adhesion id only selects WHICH subscription row to read;
  // the billed entity still comes from server-side rows (R25).
  const debitMatch = reference ? DEBIT_ADHESION_REFERENCE_PATTERN.exec(reference) : null;
  if (debitMatch) {
    const { data: adhesionSubscription, error: adhesionSubscriptionError } = await supabaseAdmin
      .from('affiliate_payment_subscriptions')
      .select('profile_id, mp_preapproval_id')
      .eq('adhesion_request_id', debitMatch[1])
      .maybeSingle();

    if (adhesionSubscriptionError) {
      return { invoice: null, outcome: 'rpc_error', detail: adhesionSubscriptionError.message };
    }
    if (!adhesionSubscription || !adhesionSubscription.mp_preapproval_id) {
      // detail is fed back by the D-H sweep as the preapproval hint for this
      // outcome, so it must never carry the raw `adhesion:<id>` reference.
      return { invoice: null, outcome: 'subscription_not_linked', detail: null };
    }
    if (preapprovalId && String(preapprovalId) !== String(adhesionSubscription.mp_preapproval_id)) {
      return { invoice: null, outcome: 'ref_mismatch', detail: reference };
    }
    preapprovalId = adhesionSubscription.mp_preapproval_id;
  }

  if (reference && !debitMatch) {
    const match = CHECKOUT_PRO_REFERENCE_PATTERN.exec(reference);
    if (!match) {
      return { invoice: null, outcome: 'ref_mismatch', detail: reference };
    }
    const [, parsedProfileId, parsedInvoiceId] = match;

    const { data: invoice, error } = await supabaseAdmin
      .from('invoices')
      .select('*')
      .eq('id', parsedInvoiceId)
      .maybeSingle();

    if (error) {
      return { invoice: null, outcome: 'rpc_error', detail: error.message };
    }
    if (!invoice) {
      return { invoice: null, outcome: 'invoice_not_found', detail: parsedInvoiceId };
    }

    // Authority rule (D-C): the billed entity is the RE-READ invoice row's
    // entity_id, never the parsed reference string. A disagreement is not a
    // "which affiliate" ambiguity to resolve — it is the exact signal R25
    // exists to catch, so it is refused outright rather than trusting either
    // side.
    if (String(invoice.entity_id) !== String(parsedProfileId)) {
      return { invoice: null, outcome: 'ref_mismatch', detail: reference };
    }

    return { invoice, outcome: null };
  }

  // No external_reference: this is a débito-automático (subscription)
  // charge. Correlate via the preapproval id instead of a reference string.
  if (!preapprovalId) {
    return { invoice: null, outcome: 'no_open_invoice', detail: 'missing_preapproval_id' };
  }

  const { data: subscription, error: subscriptionError } = await supabaseAdmin
    .from('affiliate_payment_subscriptions')
    .select('profile_id')
    .eq('mp_preapproval_id', preapprovalId)
    .maybeSingle();

  if (subscriptionError) {
    return { invoice: null, outcome: 'rpc_error', detail: subscriptionError.message };
  }

  if (!subscription || !subscription.profile_id) {
    // R1/R2: the signup→approval gap. profile_id is deliberately checked
    // for null rather than conflated with "subscription row not found".
    return { invoice: null, outcome: 'subscription_not_linked', detail: preapprovalId };
  }

  const { data: openInvoice, error: invoiceError } = await supabaseAdmin
    .from('invoices')
    .select('*')
    .eq('entity_type', 'affiliate')
    .eq('entity_id', subscription.profile_id)
    .eq('status', 'issued')
    .order('period', { ascending: true })
    .limit(1)
    .maybeSingle();

  if (invoiceError) {
    return { invoice: null, outcome: 'rpc_error', detail: invoiceError.message };
  }

  if (openInvoice) {
    return { invoice: openInvoice, outcome: null, viaSubscription: true };
  }

  // R3/R4: no invoice was issued for this charge (affiliates activated from an
  // adhesion have no coverage window, so the admin billing cycle skips them).
  // Issue the debit-month invoice here (odd/debito-charge-invoice). Any failure
  // keeps no_open_invoice with the preapproval id as detail, which is the hint
  // the D-H sweep (Pass A) needs to retry this payment.
  const noOpenInvoice = { invoice: null, outcome: 'no_open_invoice', detail: preapprovalId };

  const { data: issued, error: issueError } = await supabaseAdmin.rpc('issue_debito_period_invoice', {
    p_mp_preapproval_id: preapprovalId,
    p_occurred_at: occurredAt || new Date().toISOString(),
  });
  if (issueError) {
    console.error('[mercadopago] issue_debito_period_invoice failed:', issueError.message);
    return noOpenInvoice;
  }
  if (!issued?.issued || !issued.invoice_id) {
    return noOpenInvoice;
  }

  const { data: issuedInvoice, error: issuedReadError } = await supabaseAdmin
    .from('invoices')
    .select('*')
    .eq('id', issued.invoice_id)
    .maybeSingle();
  if (issuedReadError || !issuedInvoice) {
    return noOpenInvoice;
  }

  return { invoice: issuedInvoice, outcome: null, viaSubscription: true };
}

/**
 * Records a re-fetched Checkout Pro payment made for a sign-up (external_reference
 * `adhesion:<id>:checkout`) on its adhesion_requests row. No invoice or ledger
 * exists yet at sign-up, so this never touches them; the audit row carries
 * invoice_id null. Idempotent, and an approved request is never regressed by a
 * later non-approved notification. Never throws.
 */
async function handleAdhesionCheckoutPayment(ctx, payment, adhesionId) {
  const { supabaseAdmin } = ctx;
  const mpResourceId = String(payment.id);
  const audit = (row) => writeMercadopagoAuditEvent(supabaseAdmin, {
    mp_resource_id: mpResourceId,
    mp_status: payment.status,
    invoice_id: null,
    profile_id: null,
    detail: null,
    ...row,
  });
  const done = async (result, row) => {
    const { error } = await audit(row);
    return { posted: false, ...result, auditError: error ? error.message : null };
  };

  const { data: adhesion, error: readError } = await supabaseAdmin
    .from('adhesion_requests')
    .select('id, status, approved_profile_id, payment_status, mp_payment_id')
    .eq('id', adhesionId)
    .maybeSingle();

  if (readError) {
    return done({ outcome: 'rpc_error', detail: readError.message }, {
      outcome: 'rpc_error', resolution_state: 'pending', detail: readError.message, amount: payment.transaction_amount ?? null,
    });
  }
  if (!adhesion) {
    return done({ outcome: 'adhesion_not_found', detail: adhesionId }, {
      outcome: 'adhesion_not_found', resolution_state: 'needs_admin', detail: adhesionId, amount: payment.transaction_amount ?? null,
    });
  }

  if (payment.status === 'approved') {
    // A 0-amount approved checkout payment paid nothing: never mark the request paid.
    if (!isPositiveAmount(payment.transaction_amount)) {
      return done({ outcome: 'zero_amount' }, { outcome: 'zero_amount', resolution_state: 'final', amount: 0 });
    }
    if (adhesion.payment_status !== 'approved') {
      const { error: updateError } = await supabaseAdmin
        .from('adhesion_requests')
        .update({
          mp_payment_id: String(payment.id),
          payment_status: 'approved',
          paid_at: resolveOccurredAt(payment, 'payment'),
          mp_paid_amount: payment.transaction_amount ?? null,
        })
        .eq('id', adhesionId);
      if (updateError) {
        return done({ outcome: 'rpc_error', detail: updateError.message }, {
          outcome: 'rpc_error', resolution_state: 'pending', detail: updateError.message, amount: payment.transaction_amount ?? null,
        });
      }
    }
    const amount = payment.transaction_amount ?? null;
    // Not approved yet: approve-adhesion posts the payment when it runs.
    if (adhesion.status !== 'approved' || !adhesion.approved_profile_id) {
      return done({ outcome: 'adhesion_paid' }, { outcome: 'adhesion_paid', resolution_state: 'final', amount });
    }

    const ledger = await postAdhesionCheckoutPayment(supabaseAdmin, adhesionId);
    if (!ledger.ok) {
      // Leave the audit row retryable: Pass A re-fetches and calls the RPC again.
      return done({ outcome: 'ledger_post_failed', detail: ledger.error }, {
        outcome: 'ledger_post_failed', resolution_state: 'pending', detail: ledger.error, amount,
      });
    }
    if (!ledger.posted && ledger.reason !== 'already_posted') {
      return done({ outcome: 'ledger_not_posted', ledger: ledger.reason }, {
        outcome: 'ledger_not_posted', resolution_state: 'needs_admin', detail: `ledger:${ledger.reason}`, amount,
      });
    }
    if (ledger.posted && ledger.movementId && ctx.sendPaymentReceipt) {
      try {
        await ctx.sendPaymentReceipt({ movementId: ledger.movementId });
      } catch (err) {
        console.error('[mercadopago] Checkout receipt email failed:', err?.message || String(err));
      }
    }
    const ledgerState = ledger.posted ? 'posted' : 'already_posted';
    return done({ outcome: 'adhesion_paid', ledger: ledgerState }, {
      outcome: 'adhesion_paid', resolution_state: 'final', amount,
      detail: ledger.invoiceId ? `ledger:${ledgerState} invoice:${ledger.invoiceId}` : `ledger:${ledgerState}`,
    });
  }

  const mapped = TERMINAL_REJECTED_PAYMENT_STATUSES.includes(payment.status) ? 'rejected' : 'pending';
  if (adhesion.payment_status !== 'approved' && adhesion.payment_status !== mapped) {
    await supabaseAdmin.from('adhesion_requests').update({ payment_status: mapped }).eq('id', adhesionId);
  }
  return done({ outcome: 'not_approved', mpStatus: payment.status }, {
    outcome: 'not_approved',
    resolution_state: (payment.status === 'refunded' || payment.status === 'charged_back')
      ? 'needs_admin'
      : TERMINAL_REJECTED_PAYMENT_STATUSES.includes(payment.status) ? 'final' : 'pending',
    amount: null,
  });
}

/**
 * Settles an APPROVED cash payment whose reference names a profile and period
 * (no invoice yet). Never throws; failures and deferrals are audited so an
 * admin can see them (a deferral writes nothing in the ledger).
 */
async function handleCashPeriodPayment(ctx, payment, { profileId, period, externalRef, occurredAt }) {
  const { supabaseAdmin } = ctx;
  const mpResourceId = String(payment.id);
  const audit = async (row) => {
    const { error } = await writeMercadopagoAuditEvent(supabaseAdmin, {
      event_type: 'payment',
      mp_resource_id: mpResourceId,
      mp_status: payment.status,
      profile_id: profileId,
      amount: payment.transaction_amount,
      ...row,
    });
    return error ? error.message : null;
  };

  // Fail closed: the paid amount must cover the amount the cash ticket of this
  // payment was issued for, and the attempt must belong to this profile+period.
  let attempt = null;
  let attemptError = null;
  try {
    ({ data: attempt, error: attemptError } = (await supabaseAdmin
      .from('cash_payment_attempts')
      .select('amount, profile_id, period, status')
      .eq('mp_payment_id', mpResourceId)
      .maybeSingle()) || {});
  } catch (err) {
    attemptError = { message: err?.message || String(err) };
  }
  if (attemptError) {
    const auditError = await audit({
      invoice_id: null,
      outcome: 'rpc_error',
      detail: `attempt_lookup_failed: ${attemptError.message}`,
      resolution_state: 'pending',
    });
    return { outcome: 'rpc_error', posted: false, detail: attemptError.message, auditError };
  }
  const deferPeriod = async (detail) => {
    const auditError = await audit({
      invoice_id: null,
      outcome: 'period_deferred',
      detail,
      resolution_state: 'needs_admin',
    });
    return { outcome: 'period_deferred', posted: false, detail, auditError };
  };
  if (
    !attempt
    || attempt.profile_id !== profileId
    || attempt.period !== period
    || !['pending', 'approved'].includes(attempt.status)
  ) {
    return deferPeriod('no_attempt');
  }
  const paidCents = Math.round(Number(payment.transaction_amount) * 100);
  const expectedCents = Math.round(Number(attempt.amount) * 100);
  if (!Number.isFinite(paidCents) || !Number.isFinite(expectedCents) || paidCents < expectedCents) {
    return deferPeriod('amount_mismatch');
  }

  let rpcResult;
  let rpcError;
  try {
    ({ data: rpcResult, error: rpcError } = (await supabaseAdmin.rpc('post_cash_period_payment', {
      p_profile_id: profileId,
      p_period: period,
      p_amount: payment.transaction_amount,
      p_external_ref: externalRef,
      p_source: 'mercadopago',
      p_occurred_at: occurredAt,
    })) || {});
  } catch (err) {
    rpcError = { message: err?.message || String(err) };
  }
  if (!rpcError && !rpcResult) rpcError = { message: 'empty_rpc_result' };

  if (rpcError) {
    const auditError = await audit({
      invoice_id: null,
      outcome: 'rpc_error',
      detail: rpcError.message,
      resolution_state: 'pending',
    });
    return { outcome: 'rpc_error', posted: false, detail: rpcError.message, auditError };
  }

  // Deferred by the period RPC itself: nothing was written, an admin decides.
  if (!rpcResult.posted && rpcResult.deferred_reason) {
    const auditError = await audit({
      invoice_id: rpcResult.invoice_id ?? null,
      outcome: 'period_deferred',
      detail: rpcResult.deferred_reason,
      resolution_state: 'needs_admin',
    });
    return { ...rpcResult, outcome: 'period_deferred', auditError };
  }

  const outcome = rpcResult.posted ? (rpcResult.deferred_reason || 'posted') : 'duplicate';

  if (rpcResult.posted) {
    await notifyPaymentSettled(supabaseAdmin, { userId: profileId, amount: payment.transaction_amount });
    if (ctx.sendPaymentReceipt && rpcResult.movement_id) {
      try {
        await ctx.sendPaymentReceipt({ movementId: rpcResult.movement_id });
      } catch (err) {
        console.error('[mercadopago] Payment receipt email failed (non-blocking):', err?.message || String(err));
      }
    }
  }

  const auditError = await audit({
    invoice_id: rpcResult.invoice_id ?? null,
    outcome,
    resolution_state: NEEDS_ADMIN_SETTLEMENT_OUTCOMES.includes(outcome) ? 'needs_admin' : 'final',
    detail: null,
  });
  return { outcome, ...rpcResult, auditError };
}

/**
 * Settles a re-fetched Mercado Pago payment against the receivables ledger
 * (D-A/D-B/D-C). Callable from BOTH the `payment` webhook topic (`paymentId`
 * known directly from the body) and the `subscription_authorized_payment`
 * topic's settlement half (`paymentId` is the id nested inside the
 * re-fetched authorized_payment's `payment.id`, validated against MP sandbox —
 * design-appendix Open Question 4). The caller (server.js, PR 3) resolves
 * `paymentId`/`preapprovalId` from the already re-fetched MP resource(s)
 * BEFORE calling this function; this function never re-derives them from a
 * raw webhook body, and never trusts webhook-body status/amount fields —
 * only the object it re-fetches itself (D-C's authority rule).
 *
 * @param {{ supabaseAdmin: import('@supabase/supabase-js').SupabaseClient, mpFetch: (path: string) => Promise<any> }} ctx
 * @param {{ paymentId: string, preapprovalId?: string | null }} params
 */
export async function handlePaymentSettlement(ctx, { paymentId, preapprovalId = null }) {
  const { supabaseAdmin, mpFetch } = ctx;

  let payment;
  try {
    payment = await mpFetch(`/v1/payments/${paymentId}`);
  } catch (err) {
    // Transport failure: no audit row is written (nothing was learned about
    // this payment yet), so a retry/redelivery gets a clean second attempt.
    return { outcome: 'fetch_failed', posted: false, detail: err?.message || String(err) };
  }

  if (!payment || payment.id === undefined || payment.id === null) {
    return { outcome: 'fetch_failed', posted: false, detail: 'empty_payment_response' };
  }

  const mpResourceId = String(payment.id);

  // Cash tickets (Rapipago / Pago Facil): mirror the MP status onto the open
  // attempt. Best effort and never throws: it must not alter settlement.
  // pending / in_process / refunded / charged_back and anything else are skipped.
  const cashAttemptStatus = payment.status === 'cancelled' && payment.status_detail === 'expired'
    ? 'expired'
    : ['approved', 'rejected', 'cancelled'].includes(payment.status) ? payment.status : null;
  if (cashAttemptStatus) {
    try {
      const { error: syncError } = (await supabaseAdmin.rpc('sync_cash_payment_attempt_status', {
        p_mp_payment_id: mpResourceId,
        p_status: cashAttemptStatus,
      })) || {};
      if (syncError) console.error('[mercadopago] sync_cash_payment_attempt_status failed:', syncError.message);
    } catch (err) {
      console.error('[mercadopago] sync_cash_payment_attempt_status threw:', err?.message);
    }
  }

  // Sign-up first-period payment (Checkout Pro): recorded on the adhesion
  // request, never correlated to an invoice (none exists yet).
  const adhesionMatch = ADHESION_CHECKOUT_REFERENCE_PATTERN.exec(payment.external_reference || '');
  if (adhesionMatch) {
    return handleAdhesionCheckoutPayment(ctx, payment, adhesionMatch[1]);
  }

  if (payment.status !== 'approved') {
    const { error: auditWriteError } = await writeMercadopagoAuditEvent(supabaseAdmin, {
      event_type: 'payment',
      mp_resource_id: mpResourceId,
      mp_status: payment.status,
      outcome: 'not_approved',
      resolution_state: (payment.status === 'refunded' || payment.status === 'charged_back')
        ? 'needs_admin'
        : TERMINAL_REJECTED_PAYMENT_STATUSES.includes(payment.status) ? 'final' : 'pending',
      detail: null,
      invoice_id: null,
      profile_id: null,
      amount: null,
    });
    return {
      outcome: 'not_approved',
      mpStatus: payment.status,
      posted: false,
      auditError: auditWriteError ? auditWriteError.message : null,
    };
  }

  // An approved payment of amount 0 (not a finite number > 0) settles nothing:
  // no movement, receipt, notification or first_paid_at. Audited as final so
  // the sweep never retries it.
  if (!isPositiveAmount(payment.transaction_amount)) {
    const { error: auditWriteError } = await writeMercadopagoAuditEvent(supabaseAdmin, {
      event_type: 'payment',
      mp_resource_id: mpResourceId,
      mp_status: payment.status,
      outcome: 'zero_amount',
      resolution_state: 'final',
      detail: null,
      invoice_id: null,
      profile_id: null,
      amount: 0,
    });
    return {
      outcome: 'zero_amount',
      posted: false,
      auditError: auditWriteError ? auditWriteError.message : null,
    };
  }

  // The caller may not know the preapproval (payment-topic webhook with no
  // external_reference): fall back to the one the re-fetched payment carries.
  // Best effort: the exact field (preapproval_id / metadata.preapproval_id) is
  // UNVERIFIED against live Mercado Pago. The hint only selects the
  // subscription row; the billed entity still comes from that row (R25) and a
  // disagreeing adhesion subscription still refuses with ref_mismatch.
  if (!preapprovalId) {
    preapprovalId = payment.preapproval_id || payment.metadata?.preapproval_id || null;
  }

  const externalRef = `payment:mercadopago:${mpResourceId}`;
  const occurredAt = resolveOccurredAt(payment, 'payment');

  // Cash payment with no invoice: post_cash_period_payment issues the invoice
  // (or reuses the period's) and settles. Additive: other references skip this.
  const periodMatch = CASH_PERIOD_REFERENCE_PATTERN.exec(payment.external_reference || '');
  if (periodMatch) {
    return handleCashPeriodPayment(ctx, payment, { profileId: periodMatch[1], period: periodMatch[2], externalRef, occurredAt });
  }

  const correlation = await correlateInvoice(supabaseAdmin, payment, preapprovalId, occurredAt);

  if (!correlation.invoice) {
    const { error: auditWriteError } = await writeMercadopagoAuditEvent(supabaseAdmin, {
      event_type: 'payment',
      mp_resource_id: mpResourceId,
      mp_status: payment.status,
      detail: correlation.detail != null ? String(correlation.detail) : null,
      outcome: correlation.outcome,
      // A mismatched/stale reference is a human decision (R25); an
      // unlinked subscription or a not-yet-issued invoice self-heals once
      // the D-H sweep (PR 4) links/retries it — hence 'pending', not 'needs_admin'.
      resolution_state: correlation.outcome === 'ref_mismatch' || correlation.outcome === 'invoice_not_found'
        ? 'needs_admin'
        : 'pending',
      invoice_id: null,
      profile_id: null,
      amount: null,
    });
    return {
      outcome: correlation.outcome,
      posted: false,
      auditError: auditWriteError ? auditWriteError.message : null,
    };
  }

  const { invoice } = correlation;

  const { data: rpcResult, error: rpcError } = await supabaseAdmin.rpc('post_payment_movement_from_webhook', {
    p_invoice_id: invoice.id,
    p_entity_type: 'affiliate',
    p_entity_id: invoice.entity_id,
    p_amount: payment.transaction_amount,
    p_external_ref: externalRef,
    p_source: 'mercadopago',
    p_occurred_at: occurredAt,
  });

  if (rpcError) {
    // Transient DB failure — recorded as 'pending' (not 'final') so the D-H
    // sweep (PR 4) can re-attempt it; the money is real and must not be
    // silently dropped just because this one RPC call failed.
    const { error: auditWriteError } = await writeMercadopagoAuditEvent(supabaseAdmin, {
      event_type: 'payment',
      mp_resource_id: mpResourceId,
      mp_status: payment.status,
      invoice_id: invoice.id,
      profile_id: invoice.entity_id,
      amount: payment.transaction_amount,
      outcome: 'rpc_error',
      detail: rpcError.message,
      resolution_state: 'pending',
    });
    return {
      outcome: 'rpc_error',
      posted: false,
      detail: rpcError.message,
      auditError: auditWriteError ? auditWriteError.message : null,
    };
  }

  const outcome = rpcResult.posted ? (rpcResult.deferred_reason || 'posted') : 'duplicate';

  if (rpcResult.posted) {
    await notifyPaymentSettled(supabaseAdmin, {
      userId: invoice.entity_id,
      amount: payment.transaction_amount,
    });
    // Receipt email (odd/debito-charge-invoice, S6), injected by server.js.
    // Only a first posting reaches here, so a redelivery never resends it.
    if (ctx.sendPaymentReceipt && rpcResult.movement_id) {
      try {
        await ctx.sendPaymentReceipt({ movementId: rpcResult.movement_id });
      } catch (err) {
        console.error('[mercadopago] Payment receipt email failed (non-blocking):', err?.message || String(err));
      }
    }
    // Admin WhatsApp alert, only for débito automático (subscription path)
    // payments that really posted. Best effort: never blocks settlement.
    if (correlation.viaSubscription && ctx.notifyDebitPayment && rpcResult.movement_id) {
      try {
        await ctx.notifyDebitPayment({ movementId: rpcResult.movement_id });
      } catch (err) {
        console.error('[mercadopago] Debit payment alert failed (non-blocking):', err?.message || String(err));
      }
    }
  }

  const { error: auditWriteError } = await writeMercadopagoAuditEvent(supabaseAdmin, {
    event_type: 'payment',
    mp_resource_id: mpResourceId,
    mp_status: payment.status,
    profile_id: invoice.entity_id,
    invoice_id: invoice.id,
    amount: payment.transaction_amount,
    outcome,
    // R17: the settlement RPC posts the money correctly even on
    // 'window_reset', but a window reset mid-flight means a human should
    // confirm the reset didn't already cover this period — flag it for
    // admin review here at the source, instead of 'final'.
    // affiliate-cancellation S2: money from an affiliate whose cancellation was
    // already requested is recorded but extends nothing; an admin decides the
    // refund.
    resolution_state: NEEDS_ADMIN_SETTLEMENT_OUTCOMES.includes(outcome) ? 'needs_admin' : 'final',
    // Full-overwrite semantics (RPC comment): must be explicit so a stale
    // rpc_error/ref_mismatch detail from an earlier failed attempt against
    // this same mp_resource_id is actually cleared on success, not left
    // stuck.
    detail: null,
  });

  return { outcome, ...rpcResult, auditError: auditWriteError ? auditWriteError.message : null };
}

// ── handleSubscriptionEvent ───────────────────────────────────────────────

/** `to_char(now(),'YYYY-MM')` equivalent, computed once in JS and passed into
 * `record_mercadopago_subscription_event` — never recomputed inside the RPC,
 * so it can never drift across a month boundary between the status change
 * and any later read (D-E). Uses UTC for determinism regardless of server
 * timezone configuration. */
function currentPeriodString() {
  const now = new Date();
  const year = now.getUTCFullYear();
  const month = String(now.getUTCMonth() + 1).padStart(2, '0');
  return `${year}-${month}`;
}

/**
 * Applies a subscription lifecycle transition reported by MP. Routes
 * EXCLUSIVELY through `deriveSubscriptionEventKey` (the single-derivation
 * rule — D-D) and `record_mercadopago_subscription_event`; never builds an
 * `event_type` string of its own.
 *
 * For an `authorized_payment` resource, the preapproval id is read from its
 * `preapproval_id` field (validated against MP sandbox, same re-fetch chain as
 * `handlePaymentSettlement`'s `paymentId` resolution — design-appendix Open
 * Question 4).
 *
 * @param {{ supabaseAdmin: import('@supabase/supabase-js').SupabaseClient }} ctx
 * @param {{ resource: any, kind: 'preapproval' | 'authorized_payment' }} params
 */
export async function handleSubscriptionEvent(ctx, { resource, kind }) {
  const { supabaseAdmin } = ctx;

  const key = deriveSubscriptionEventKey(resource, kind);
  if (!key) {
    return { outcome: 'ignored', reason: 'unmodelled_status' };
  }

  const occurredAt = resolveOccurredAt(resource, kind);
  const mpPreapprovalId = kind === 'preapproval' ? resource.id : resource.preapproval_id;

  // D-E: the discount cutoff is supplied by the CALLER as the current
  // period, in the SAME call as the status change — never recomputed later
  // from a stored value. Only set for a cancellation target status.
  const discountThroughPeriod = key.newStatus === 'cancelled' ? currentPeriodString() : null;

  const { data, error } = await supabaseAdmin.rpc('record_mercadopago_subscription_event', {
    p_mp_preapproval_id: mpPreapprovalId,
    p_event_type: key.eventType,
    p_mp_resource_id: key.mpResourceId,
    p_new_status: key.newStatus,
    p_occurred_at: occurredAt,
    p_discount_through_period: discountThroughPeriod,
  });

  if (error) {
    return { outcome: 'rpc_error', error: error.message };
  }

  // Admin WhatsApp alert for a rejected débito charge. The RPC answers
  // 'status_applied' only the first time it sees this (event_type, resource id),
  // so that dedup is the at-most-once guarantee. Best effort: never changes the outcome.
  if (key.eventType === 'subscription_authorized_payment_rejected' && data === 'status_applied' && ctx.notifyDebitRejection) {
    try {
      await ctx.notifyDebitRejection({
        preapprovalId: mpPreapprovalId,
        authorizedPaymentId: resource.id,
        paymentStatus: resource.payment?.status ?? resource.status,
        statusDetail: resource.payment?.status_detail ?? null,
      });
    } catch (err) {
      console.error('[mercadopago] Debit rejection alert failed (non-blocking):', err?.message || String(err));
    }
  }

  return { outcome: data };
}

// ── routeWebhookNotification ─────────────────────────────────────────────

/**
 * PR 3: the webhook HTTP layer's ONLY remaining piece of MP wire-format
 * knowledge beyond `verifyWebhookSignature` — which endpoint to re-fetch for
 * a given notification `type`, and which handler consumes the result (D-C's
 * routing table). Deliberately still knows nothing about Express — factored
 * out here (rather than left inline in `server.js`) so it stays unit-testable
 * with the same stubbed-`ctx` pattern PR 2's tests already use, keeping
 * `server.js` itself down to routing/auth/HTTP-status mapping only, per the
 * design-appendix's File Changes note for `server.js`.
 *
 * `payment`-topic notifications correlate SOLELY via `external_reference`
 * (Checkout Pro) — no `preapprovalId` is threaded through for this topic.
 * A débito-automático charge's own correlation happens through the
 * `subscription_authorized_payment` topic below, which supplies
 * `preapproval_id` directly from the re-fetched authorized_payment resource.
 * This is a deliberate scope decision, documented here so a future reader
 * doesn't mistake the omission for a bug.
 *
 * @param {{ supabaseAdmin: import('@supabase/supabase-js').SupabaseClient, mpFetch: (path: string, init?: any) => Promise<any> }} ctx
 * @param {{ topic: string | undefined, dataId: string }} params
 * @returns {Promise<{ status: number, body: Record<string, any> }>}
 */
export async function routeWebhookNotification(ctx, { topic, dataId }) {
  const { mpFetch } = ctx;

  if (topic === 'payment') {
    const result = await handlePaymentSettlement(ctx, { paymentId: dataId });
    return { status: 200, body: { outcome: result.outcome } };
  }

  if (topic === 'subscription_authorized_payment') {
    let authorizedPayment;
    try {
      // Validated against MP sandbox (design-appendix Open Question 4):
      // data.id on this topic IS the authorized_payment id, re-fetched here.
      // If MP ever sends the payment id directly instead, this re-fetch chain
      // and handlePaymentSettlement's paymentId resolution both need
      // correcting together.
      authorizedPayment = await mpFetch(`/authorized_payments/${dataId}`);
    } catch (err) {
      return { status: 502, body: { error: 'mp_fetch_failed', detail: err?.message || String(err) } };
    }

    if (!authorizedPayment || authorizedPayment.status === undefined || authorizedPayment.status === null) {
      return { status: 200, body: { outcome: 'ignored', reason: 'empty_authorized_payment_response' } };
    }

    if (authorizedPayment.status === 'processed') {
      const nestedPaymentId = authorizedPayment.payment?.id;
      if (nestedPaymentId === undefined || nestedPaymentId === null) {
        return { status: 200, body: { outcome: 'ignored', reason: 'missing_nested_payment_id' } };
      }
      // "processed performs TWO writes in TWO transactions: ledger first
      // (money is the priority), subscription second" (D-C). Their dedup
      // keys are independent, so a crash between them self-heals on
      // redelivery or the D-H sweep (PR 4).
      const settlement = await handlePaymentSettlement(ctx, {
        paymentId: String(nestedPaymentId),
        preapprovalId: authorizedPayment.preapproval_id ?? null,
      });
      const lifecycle = await handleSubscriptionEvent(ctx, { resource: authorizedPayment, kind: 'authorized_payment' });
      return { status: 200, body: { outcome: settlement.outcome, lifecycleOutcome: lifecycle.outcome } };
    }

    // 'recycling'/'rejected' -> payment_failed (no ledger write); 'scheduled'
    // -> deriveSubscriptionEventKey returns null, handleSubscriptionEvent
    // no-ops as 'ignored'.
    const lifecycle = await handleSubscriptionEvent(ctx, { resource: authorizedPayment, kind: 'authorized_payment' });
    return { status: 200, body: { outcome: lifecycle.outcome } };
  }

  if (topic === 'subscription_preapproval') {
    let preapproval;
    try {
      preapproval = await mpFetch(`/preapproval/${dataId}`);
    } catch (err) {
      return { status: 502, body: { error: 'mp_fetch_failed', detail: err?.message || String(err) } };
    }

    if (!preapproval || preapproval.status === undefined || preapproval.status === null) {
      return { status: 200, body: { outcome: 'ignored', reason: 'empty_preapproval_response' } };
    }

    const lifecycle = await handleSubscriptionEvent(ctx, { resource: preapproval, kind: 'preapproval' });
    return { status: 200, body: { outcome: lifecycle.outcome } };
  }

  // Unrecognized topic (D-C "other" row): ack without further processing.
  return { status: 200, body: { outcome: 'ignored', reason: 'unrecognized_topic' } };
}

// ── runDeferredReconciliation ────────────────────────────────────────────

/** After this many sweep attempts a still-blocked deferral is escalated to
 * `needs_admin` instead of retried forever (design-appendix Pass A). */
const RECONCILIATION_ATTEMPT_CEILING = 12;

/** Pass C only re-checks a live subscription once its most recently known
 * event is at least this old, or entirely absent — bounds MP API cost to the
 * problem, not the roster (design-appendix Pass C). */
const PASS_C_STALE_DAYS = 35;

/** Mirrors `claim_subscription_enrollment`'s own 30-minute TTL for when a
 * reservation counts as abandoned (design-appendix Pass D / D-F). */
const RESERVATION_TTL_MINUTES = 30;

/**
 * Strips a `mercadopago_events.mp_resource_id` suffix (`:unlinked`,
 * `:unknown`, `:noclock` — written by `record_mercadopago_subscription_event`
 * when it deliberately leaves the REAL dedup slot free, D-D) back down to the
 * bare MP resource id a re-fetch actually needs.
 *
 * @param {string} mpResourceId
 * @returns {string}
 */
function baseResourceId(mpResourceId) {
  const separatorIndex = mpResourceId.indexOf(':');
  return separatorIndex === -1 ? mpResourceId : mpResourceId.slice(0, separatorIndex);
}

/**
 * Which re-fetch kind a subscription-flavoured `mercadopago_events.event_type`
 * belongs to — the inverse of `deriveSubscriptionEventKey`'s own mapping.
 * Never applied to the `'payment'` event_type, which has no `kind` (D-C).
 *
 * @param {string} eventType
 * @returns {'preapproval' | 'authorized_payment' | null}
 */
function subscriptionKindForEventType(eventType) {
  if (eventType.startsWith('subscription_authorized_payment')) return 'authorized_payment';
  if (eventType.startsWith('subscription_preapproval')) return 'preapproval';
  return null;
}

/**
 * Classifies a `handlePaymentSettlement` result for Pass A's own sweep
 * bookkeeping (never for the payment-topic audit row itself — that write
 * already happened inside `handlePaymentSettlement`, freeze-once-final,
 * D-C/`20260727000000`).
 *
 * @returns {'resolved' | 'still_pending' | 'needs_admin'}
 */
export function classifyPaymentSettlementOutcome(result) {
  if (result.outcome === 'fetch_failed') return 'still_pending';

  // An approved payment of amount 0 settles nothing and never will.
  if (result.outcome === 'zero_amount') return 'resolved';

  if (result.outcome === 'not_approved') {
    // A non-terminal MP status (pending/in_process/authorized/in_mediation)
    // may still become 'approved' later — worth another attempt. A terminal
    // status is a real, final answer; nothing further will ever arrive.
    return TERMINAL_REJECTED_PAYMENT_STATUSES.includes(result.mpStatus) ? 'resolved' : 'still_pending';
  }

  // R25: a mismatched or stale reference, or an invoice that no longer
  // exists, is a human decision — never something a re-fetch resolves.
  if (result.outcome === 'ref_mismatch' || result.outcome === 'invoice_not_found' || result.outcome === 'adhesion_not_found' || result.outcome === 'ledger_not_posted' || result.outcome === 'period_deferred') return 'needs_admin';

  // R1-R5: still blocked on a dependency (link, invoice, coverage window) or
  // a transient DB error reading them — worth another attempt.
  if (
    result.outcome === 'subscription_not_linked'
    || result.outcome === 'no_open_invoice'
    || result.outcome === 'rpc_error'
    || result.outcome === 'ledger_post_failed'
  ) {
    return 'still_pending';
  }

  // R17: the settlement RPC ran and posted the money correctly, and
  // `handlePaymentSettlement` already writes resolution_state:'needs_admin'
  // (not 'final') directly on the row for this outcome, so a human can
  // confirm the reset didn't already cover this period.
  if (NEEDS_ADMIN_SETTLEMENT_OUTCOMES.includes(result.outcome)) return 'needs_admin';

  // Every remaining outcome ('posted', 'duplicate', or any other
  // deferred_reason: 'no_window', 'balance_due', 'partial_payment',
  // 'invoice_already_paid', 'invoice_cancelled', 'period_already_extended')
  // means the settlement RPC actually ran and reached a final, legitimate
  // business determination. Nothing more to retry.
  return 'resolved';
}

/**
 * Classifies a `handleSubscriptionEvent` outcome string for Pass A/C's own
 * sweep bookkeeping.
 *
 * @returns {'resolved' | 'still_pending' | 'needs_admin'}
 */
function classifySubscriptionEventOutcome(outcome) {
  // R23: fail closed — a re-fetch will never populate a field MP never sends.
  if (outcome === 'occurred_at_unresolved') return 'needs_admin';
  // R1/R2: Pass B may link this subscription on a later run within the same
  // or a future sweep.
  if (outcome === 'subscription_not_linked') return 'still_pending';
  if (outcome === 'unknown_subscription' || outcome === 'rpc_error') return 'still_pending';
  // The re-fetched resource now carries an unmodelled status (e.g. reverted
  // to 'pending') — try again later in case it changes.
  if (outcome === 'ignored') return 'still_pending';
  // 'status_applied' (transition applied), 'transition_ignored' (correctly
  // superseded by a newer state under the terminal/recency guard) and
  // 'duplicate_event' (already recorded, likely by a race with the live
  // webhook — R22) are all "nothing more to do" states.
  return 'resolved';
}

/**
 * Pass B (D-H, runs FIRST): links an orphaned subscription
 * (`profile_id IS NULL`) to the profile its adhesion created, once that
 * adhesion is approved (fact 9 / R7) — or cancels it at MP and escalates its
 * related deferrals when the adhesion was instead rejected (R6, since
 * `AdhesionRepository.rejectApplication` never touches MP itself).
 *
 * @param {{ supabaseAdmin: any, mpFetch: (path: string, init?: any) => Promise<any> }} ctx
 * @param {{ preapprovalId?: string }} options
 * @param {Record<string, number>} summary
 */
async function runPassB(ctx, options, summary) {
  const { supabaseAdmin, mpFetch } = ctx;

  let query = supabaseAdmin
    .from('affiliate_payment_subscriptions')
    .select('id, adhesion_request_id, mp_preapproval_id, created_at')
    .is('profile_id', null)
    .not('mp_preapproval_id', 'is', null);
  if (options.preapprovalId) query = query.eq('mp_preapproval_id', options.preapprovalId);

  const { data: orphanRows, error } = await query;
  if (error || !orphanRows) return;

  for (const sub of orphanRows) {
    if (!sub.adhesion_request_id) continue;

    const { data: adhesion } = await supabaseAdmin
      .from('adhesion_requests')
      .select('status, approved_profile_id, created_at')
      .eq('id', sub.adhesion_request_id)
      .maybeSingle();

    if (!adhesion) continue;

    if (adhesion.status === 'approved' && adhesion.approved_profile_id) {
      const { error: updateError } = await supabaseAdmin
        .from('affiliate_payment_subscriptions')
        .update({ profile_id: adhesion.approved_profile_id })
        .eq('id', sub.id);

      if (!updateError) {
        summary.linked++;
        // Mirrors /api/approve-adhesion's own step (c): now that this row
        // can finally be linked, re-fetch its CURRENT state at MP and apply
        // it — best-effort. A failure here does not undo the just-committed
        // profile_id back-fill; Pass A (below, same run) or a later sweep
        // still picks up any deferred events this unblocks.
        try {
          const preapproval = await mpFetch(`/preapproval/${sub.mp_preapproval_id}`);
          await handleSubscriptionEvent(ctx, { resource: preapproval, kind: 'preapproval' });
        } catch (err) {
          summary.fetchFailures++;
        }
      }
      continue;
    }

    if (adhesion.status === 'rejected') {
      // R6: money charged to a non-member is a refund decision, never
      // automatic. Cancel the preapproval at MP, record the cancellation
      // through the SAME guarded RPC the webhook uses, then escalate any of
      // this subscription's still-pending deferrals instead of retrying them
      // forever against an applicant who was never onboarded.
      let cancelledResource;
      try {
        cancelledResource = await mpFetch(`/preapproval/${sub.mp_preapproval_id}`, {
          method: 'PUT',
          body: JSON.stringify({ status: 'cancelled' }),
        });
      } catch (err) {
        summary.fetchFailures++;
        continue;
      }

      await handleSubscriptionEvent(ctx, { resource: cancelledResource, kind: 'preapproval' });
      summary.cancelledAtMp++;

      // Best-effort correlation: subscription-flavoured deferrals key their
      // audit row's mp_resource_id off this preapproval id (bare or
      // ':unlinked'/':unknown' suffixed); payment-flavoured deferrals that
      // came from this same subscription store the preapproval id in
      // `detail` instead (see Pass A). mercadopago_events has no direct FK
      // to affiliate_payment_subscriptions, so both shapes are checked.
      const { data: relatedDeferrals } = await supabaseAdmin
        .from('mercadopago_events')
        .select('id')
        .eq('resolution_state', 'pending')
        .or(`mp_resource_id.eq.${sub.mp_preapproval_id},mp_resource_id.ilike.${sub.mp_preapproval_id}:%,detail.eq.${sub.mp_preapproval_id}`);

      for (const deferral of relatedDeferrals || []) {
        await supabaseAdmin.rpc('mark_mercadopago_event_resolution', {
          p_event_id: deferral.id,
          p_resolution_state: 'needs_admin',
          p_outcome: 'adhesion_rejected',
        });
        summary.needsAdmin++;
      }
      continue;
    }

    // adhesion.status is still 'pending' (or any other non-terminal value):
    // no state change here. Only reported once stale beyond 30 days, so a
    // normal in-flight signup review isn't flagged as a problem.
    const ageMs = Date.now() - new Date(adhesion.created_at).getTime();
    if (ageMs > 30 * 24 * 60 * 60 * 1000) {
      summary.stillPending++;
    }
  }
}

/**
 * Pass A (D-H, runs SECOND): re-attempts every `resolution_state='pending'`
 * `mercadopago_events` row by re-entering the SAME functions the live
 * webhook calls — never a divergent replay path (R22). Runs after Pass B so
 * a `subscription_not_linked`/`no_open_invoice` deferral just unblocked by
 * linking can resolve within this same run.
 *
 * @param {{ supabaseAdmin: any, mpFetch: (path: string, init?: any) => Promise<any> }} ctx
 * @param {{ preapprovalId?: string, limit?: number }} options
 * @param {Record<string, number>} summary
 */
async function runPassA(ctx, options, summary) {
  const { supabaseAdmin, mpFetch } = ctx;
  const limit = options.limit ?? 200;

  let query = supabaseAdmin
    .from('mercadopago_events')
    .select('*')
    .eq('resolution_state', 'pending')
    .order('created_at', { ascending: true })
    .limit(limit);

  if (options.preapprovalId) {
    // Same best-effort correlation as Pass B: a subscription-flavoured row's
    // mp_resource_id is (a suffixed variant of) the preapproval id itself; a
    // payment-flavoured row instead carries it in `detail`.
    query = query.or(`mp_resource_id.eq.${options.preapprovalId},mp_resource_id.ilike.${options.preapprovalId}:%,detail.eq.${options.preapprovalId}`);
  }

  const { data: pendingEvents, error } = await query;
  if (error || !pendingEvents) return;

  for (const row of pendingEvents) {
    let classification;
    let reasonText;
    let resolvedByRef = null;
    let isFetchFailure = false;

    try {
      if (row.event_type === 'payment') {
        // `detail` carries the preapproval id ONLY on the two outcomes that
        // came from the subscription-correlation branch of `correlateInvoice`
        // — there is nowhere else this row remembers it.
        // A placeholder such as 'missing_preapproval_id' is not an id: pass null so
        // handlePaymentSettlement can resolve it from the payment itself.
        const preapprovalHint = (row.outcome === 'subscription_not_linked' || row.outcome === 'no_open_invoice')
          && isPreapprovalId(row.detail)
          ? row.detail
          : null;

        const settlement = await handlePaymentSettlement(ctx, {
          paymentId: baseResourceId(row.mp_resource_id),
          preapprovalId: preapprovalHint,
        });

        classification = classifyPaymentSettlementOutcome(settlement);
        reasonText = settlement.outcome;
        isFetchFailure = settlement.outcome === 'fetch_failed';
        if (classification === 'resolved') {
          resolvedByRef = `payment:mercadopago:${baseResourceId(row.mp_resource_id)}`;
        }
      } else {
        const kind = subscriptionKindForEventType(row.event_type);
        if (!kind) {
          classification = 'needs_admin';
          reasonText = 'unrecognized_event_type';
        } else {
          const baseId = baseResourceId(row.mp_resource_id);
          const path = kind === 'authorized_payment' ? `/authorized_payments/${baseId}` : `/preapproval/${baseId}`;
          const resource = await mpFetch(path);
          const lifecycle = await handleSubscriptionEvent(ctx, { resource, kind });
          classification = classifySubscriptionEventOutcome(lifecycle.outcome);
          reasonText = lifecycle.outcome;
          if (classification === 'resolved') resolvedByRef = `${row.event_type}:${baseId}`;
        }
      }
    } catch (err) {
      // R24: a bad MP re-fetch must not abort the whole pass — record it
      // against this row only and continue to the next one.
      classification = 'still_pending';
      reasonText = `fetch_failed:${err?.message || String(err)}`;
      isFetchFailure = true;
    }

    const nextAttemptCount = row.attempt_count + 1;
    let targetState = classification === 'resolved' ? 'resolved'
      : classification === 'needs_admin' ? 'needs_admin'
      : 'pending';
    if (targetState === 'pending' && nextAttemptCount >= RECONCILIATION_ATTEMPT_CEILING) {
      // R24: a permanently unresolvable resource escalates carrying its last
      // blocking reason, rather than retrying forever.
      targetState = 'needs_admin';
    }

    // Safe unconditionally, including for payment-topic rows whose own
    // internal audit write (inside handlePaymentSettlement, via
    // record_mercadopago_payment_audit_event) may already have moved this
    // exact row past 'pending' — mark_mercadopago_event_resolution's own
    // `WHERE resolution_state = 'pending'` guard (R19) makes the call a
    // no-op in that case. It is still the ONLY place attempt_count/
    // last_attempt_at get bumped for this sweep's own retry bookkeeping.
    await supabaseAdmin.rpc('mark_mercadopago_event_resolution', {
      p_event_id: row.id,
      p_resolution_state: targetState,
      p_outcome: reasonText,
      p_resolved_by_ref: resolvedByRef,
    });

    if (targetState === 'resolved') summary.resolved++;
    else if (targetState === 'needs_admin') summary.needsAdmin++;
    else if (isFetchFailure) summary.fetchFailures++;
    else summary.stillPending++;
  }
}

/**
 * Pass C (D-H, runs THIRD): Pass A can only re-attempt what was already
 * logged — a webhook notification MP never delivered (or gave up
 * redelivering) leaves NO `mercadopago_events` row to find. Bounded to
 * live (`status='authorized'`) subscriptions whose most recently known event
 * is stale or absent, so MP API cost is proportional to the problem, not the
 * roster.
 *
 * Lists the invoices through the documented search endpoint
 * `GET /authorized_payments/search?preapproval_id={id}`, whose response is
 * `{ paging: { offset, limit, total }, results: [...] }`
 * (https://www.mercadopago.com.ar/developers/en/reference/online-payments/subscriptions/authorized-payment-search/get.md).
 * A single bad fetch only skips that one subscription rather than aborting
 * the pass.
 *
 * @param {{ supabaseAdmin: any, mpFetch: (path: string, init?: any) => Promise<any> }} ctx
 * @param {{ preapprovalId?: string }} options
 * @param {Record<string, number>} summary
 */
/** Page size and page bound for `searchAuthorizedPayments`: one invoice per month, so 10 pages
 * of 10 cover about 8 years; the bound only protects against a misbehaving `paging.total`.
 * MP answers 400 "Invalid value for limit" above 15 (verified in production, 2026-11-19). */
const AUTHORIZED_PAYMENTS_PAGE_SIZE = 10;
const AUTHORIZED_PAYMENTS_MAX_PAGES = 10;

/**
 * Lists every invoice of a preapproval through the documented search endpoint, paging with
 * `offset`/`limit` until `paging.total` (or a short/empty page), bounded by `maxPages`.
 * https://www.mercadopago.com.ar/developers/en/reference/online-payments/subscriptions/authorized-payment-search/get.md
 * Throws when a page cannot be fetched, so the caller skips that subscription.
 *
 * @param {(path: string) => Promise<any>} mpFetch
 * @param {string} preapprovalId
 * @param {{ pageSize?: number, maxPages?: number }} [options]
 * @returns {Promise<any[]>}
 */
export async function searchAuthorizedPayments(mpFetch, preapprovalId, { pageSize = AUTHORIZED_PAYMENTS_PAGE_SIZE, maxPages = AUTHORIZED_PAYMENTS_MAX_PAGES } = {}) {
  const items = [];
  for (let page = 0; page < maxPages; page++) {
    const offset = page * pageSize;
    const response = await mpFetch(
      `/authorized_payments/search?preapproval_id=${encodeURIComponent(preapprovalId)}&offset=${offset}&limit=${pageSize}`
    );
    const results = Array.isArray(response?.results) ? response.results : [];
    items.push(...results);
    const total = Number(response?.paging?.total);
    if (results.length < pageSize) break;
    if (Number.isFinite(total) && offset + results.length >= total) break;
  }
  return items;
}

/**
 * The search result may omit the nested payment detail the single-invoice endpoint includes.
 * A `processed` invoice needs it to tell a collected debit from a failed one, so it is
 * re-fetched before deriving its event key; anything else is returned as is.
 *
 * @param {(path: string) => Promise<any>} mpFetch
 * @param {any} item
 */
export async function completeAuthorizedPayment(mpFetch, item) {
  const missingPayment = item.payment?.id === undefined || item.payment?.id === null || !item.payment?.status;
  if (item.status !== 'processed' || !missingPayment) return item;
  return mpFetch(`/authorized_payments/${item.id}`);
}

async function runPassC(ctx, options, summary) {
  const { supabaseAdmin, mpFetch } = ctx;
  const staleCutoff = new Date(Date.now() - PASS_C_STALE_DAYS * 24 * 60 * 60 * 1000).toISOString();

  let query = supabaseAdmin
    .from('affiliate_payment_subscriptions')
    .select('id, profile_id, mp_preapproval_id')
    .eq('status', 'authorized')
    .not('mp_preapproval_id', 'is', null);
  if (options.preapprovalId) query = query.eq('mp_preapproval_id', options.preapprovalId);

  const { data: liveSubs, error } = await query;
  if (error || !liveSubs) return;

  for (const sub of liveSubs) {
    let isStale = true;
    if (sub.profile_id) {
      // Correlates via profile_id (the only column mercadopago_events shares
      // with a subscription row) rather than mp_preapproval_id, which the
      // events table does not store directly.
      const { data: latestEvent } = await supabaseAdmin
        .from('mercadopago_events')
        .select('created_at')
        .eq('profile_id', sub.profile_id)
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle();
      if (latestEvent && latestEvent.created_at >= staleCutoff) {
        isStale = false;
      }
    }
    if (!isStale) continue;

    let items;
    try {
      items = await searchAuthorizedPayments(mpFetch, sub.mp_preapproval_id);
    } catch (err) {
      summary.fetchFailures++;
      continue;
    }

    for (const item of items) {
      if (item?.id === undefined || item?.id === null || !item?.status) continue;

      // Complete a processed invoice BEFORE deriving its key: without the nested payment
      // status a failed debit would look collected, and an existing `_processed` row would
      // then hide the rejection.
      let resource;
      try {
        resource = await completeAuthorizedPayment(mpFetch, item);
      } catch (err) {
        summary.fetchFailures++;
        continue;
      }

      const key = deriveSubscriptionEventKey(resource, 'authorized_payment');
      if (!key) continue; // non-terminal (scheduled/recycling): nothing to recover yet

      const { data: existing } = await supabaseAdmin
        .from('mercadopago_events')
        .select('id')
        .eq('event_type', key.eventType)
        .eq('mp_resource_id', String(key.mpResourceId))
        .maybeSingle();
      if (existing) continue; // already known — Pass A owns its retry, not Pass C

      if (resource.status === 'processed' && resource.payment?.id !== undefined && resource.payment?.id !== null) {
        // Same ordering as routeWebhookNotification's 'processed' branch:
        // ledger first, subscription second (D-C).
        await handlePaymentSettlement(ctx, {
          paymentId: String(resource.payment.id),
          preapprovalId: resource.preapproval_id ?? sub.mp_preapproval_id,
        });
      }
      await handleSubscriptionEvent(ctx, { resource, kind: 'authorized_payment' });
      summary.chargesRecovered++;
    }
  }
}

/**
 * Pass D (D-H, runs LAST, only for a GLOBAL sweep): deletes unfinalized
 * enrollment reservations (`mp_preapproval_id IS NULL AND status='pending'`)
 * older than the TTL — nothing exists at MP for them, so deletion is safe
 * (R10/R21). By definition a reservation carries no preapproval id, so this
 * pass has nothing to scope to for a single-subscription sweep call and is
 * skipped entirely when `options.preapprovalId` is set.
 *
 * @param {{ supabaseAdmin: any }} ctx
 * @param {Record<string, number>} summary
 */
async function runPassD(ctx, summary) {
  const { supabaseAdmin } = ctx;
  const cutoff = new Date(Date.now() - RESERVATION_TTL_MINUTES * 60 * 1000).toISOString();

  const { data: staleReservations, error } = await supabaseAdmin
    .from('affiliate_payment_subscriptions')
    .select('id')
    .is('mp_preapproval_id', null)
    .eq('status', 'pending')
    .lt('created_at', cutoff);
  if (error || !staleReservations) return;

  for (const reservation of staleReservations) {
    const { data: released } = await supabaseAdmin.rpc('release_subscription_reservation', {
      p_reservation_id: reservation.id,
    });
    if (released) summary.reservationsReleased++;
  }
}

/**
 * The D-H reconciliation sweep. A plain function of `(ctx, options)` — no
 * Express/request context, so a future scheduler or Edge Function can call
 * it with zero refactor (design-appendix Interfaces). Idempotent by
 * construction: every write this function makes goes through the SAME two
 * unique-key primitives the live webhook uses (`external_ref` UNIQUE on
 * `affiliate_account_movements`, composite `(event_type, mp_resource_id)`
 * UNIQUE on `mercadopago_events`) via the SAME shared functions
 * (`handlePaymentSettlement`, `handleSubscriptionEvent`,
 * `deriveSubscriptionEventKey`) — never a divergent replay path (R19/R22).
 *
 * Passes run in a fixed order — B before A before C, D last — because that
 * order is what lets ONE run resolve a whole dependency chain (e.g. R1→R3:
 * Pass B links an orphaned subscription, then Pass A's retry of its
 * `subscription_not_linked` deferral succeeds within the same call).
 *
 * @param {{ supabaseAdmin: import('@supabase/supabase-js').SupabaseClient, mpFetch: (path: string, init?: any) => Promise<any> }} ctx
 * @param {{ preapprovalId?: string, limit?: number }} [options] - omitting `preapprovalId` sweeps globally; supplying it scopes every applicable pass to one subscription (used by `/api/approve-adhesion`). Pass D never runs for a scoped call (it has no preapproval id to scope to).
 * @returns {Promise<{ resolved: number, stillPending: number, needsAdmin: number, fetchFailures: number, linked: number, cancelledAtMp: number, reservationsReleased: number, chargesRecovered: number }>}
 */
export async function runDeferredReconciliation(ctx, options = {}) {
  const summary = {
    resolved: 0,
    stillPending: 0,
    needsAdmin: 0,
    fetchFailures: 0,
    linked: 0,
    cancelledAtMp: 0,
    reservationsReleased: 0,
    chargesRecovered: 0,
  };

  await runPassB(ctx, options, summary);
  await runPassA(ctx, options, summary);
  await runPassC(ctx, options, summary);
  if (!options.preapprovalId) {
    await runPassD(ctx, summary);
  }

  return summary;
}
