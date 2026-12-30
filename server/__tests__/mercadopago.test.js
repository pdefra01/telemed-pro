import { describe, it, expect, vi } from 'vitest';
import crypto from 'node:crypto';
import {
  verifyWebhookSignature,
  deriveSubscriptionEventKey,
  searchAuthorizedPayments,
  resolveOccurredAt,
  handlePaymentSettlement,
  handleSubscriptionEvent,
  routeWebhookNotification,
  runDeferredReconciliation,
  classifyPaymentSettlementOutcome,
} from '../mercadopago.js';

/**
 * Minimal fake Supabase query-builder chain sufficient for
 * handlePaymentSettlement's read/write pattern:
 * `.from(table).select().eq()...maybeSingle()` and `.rpc(name, args)`. Each
 * table gets ONE canned `maybeSingle` response per test — enough for these
 * scenarios, which never query the same table twice with different expected
 * results within one call.
 *
 * `rpc` is resolved PER RPC NAME via `rpcResults` (falling back to the
 * single `rpcResult` default when a name has no specific entry) — needed
 * because `handlePaymentSettlement` now calls two DIFFERENT RPCs in the same
 * invocation (`post_payment_movement_from_webhook` and
 * `record_mercadopago_payment_audit_event`), which may need different
 * canned responses within one test (e.g. to exercise the audit RPC's own
 * failure path independently of the ledger RPC's result).
 */
function createSupabaseStub({ tables = {}, rpcResult = { data: null, error: null }, rpcResults = {} } = {}) {
  const from = (table) => {
    const handlers = tables[table] || {};
    const builder = {
      select: () => builder,
      eq: () => builder,
      order: () => builder,
      limit: () => builder,
      maybeSingle: async () => (handlers.maybeSingle ? handlers.maybeSingle() : { data: null, error: null }),
      insert: async () => ({ data: null, error: null }),
    };
    return builder;
  };
  const rpc = vi.fn((name) =>
    Promise.resolve(Object.prototype.hasOwnProperty.call(rpcResults, name) ? rpcResults[name] : rpcResult)
  );
  return { from, rpc };
}

const SECRET = 'test-webhook-secret';

/**
 * Builds a valid x-signature header value the way Mercado Pago's docs
 * describe for the `payment` topic: manifest = `id:{dataId};request-id:{requestId};ts:{ts};`,
 * HMAC-SHA256 over that manifest, hex-encoded.
 */
function buildSignatureHeader({ dataId, requestId, ts, secret = SECRET }) {
  const manifest = `id:${dataId};request-id:${requestId};ts:${ts};`;
  const v1 = crypto.createHmac('sha256', secret).update(manifest).digest('hex');
  return `ts=${ts},v1=${v1}`;
}

describe('verifyWebhookSignature', () => {
  it('accepts a valid signature built from the documented manifest shape', () => {
    const ts = Math.floor(Date.now() / 1000);
    const headers = {
      'x-signature': buildSignatureHeader({ dataId: '12345', requestId: 'req-1', ts }),
      'x-request-id': 'req-1',
    };

    expect(verifyWebhookSignature(headers, '12345', SECRET)).toBe(true);
  });

  it('rejects when data.id was tampered with after signing', () => {
    const ts = Math.floor(Date.now() / 1000);
    const headers = {
      'x-signature': buildSignatureHeader({ dataId: '12345', requestId: 'req-1', ts }),
      'x-request-id': 'req-1',
    };

    // Signature was computed for dataId '12345', but the caller passes a
    // different id — this must fail even though the header itself is well-formed.
    expect(verifyWebhookSignature(headers, '99999', SECRET)).toBe(false);
  });

  it('rejects when verified with the wrong secret', () => {
    const ts = Math.floor(Date.now() / 1000);
    const headers = {
      'x-signature': buildSignatureHeader({ dataId: '12345', requestId: 'req-1', ts, secret: SECRET }),
      'x-request-id': 'req-1',
    };

    expect(verifyWebhookSignature(headers, '12345', 'wrong-secret')).toBe(false);
  });

  it('rejects when the ts is more than 300 seconds old', () => {
    const staleTs = Math.floor(Date.now() / 1000) - 301;
    const headers = {
      'x-signature': buildSignatureHeader({ dataId: '12345', requestId: 'req-1', ts: staleTs }),
      'x-request-id': 'req-1',
    };

    expect(verifyWebhookSignature(headers, '12345', SECRET)).toBe(false);
  });

  it('accepts when the ts skew is exactly at the 300 second boundary', () => {
    const boundaryTs = Math.floor(Date.now() / 1000) - 300;
    const headers = {
      'x-signature': buildSignatureHeader({ dataId: '12345', requestId: 'req-1', ts: boundaryTs }),
      'x-request-id': 'req-1',
    };

    expect(verifyWebhookSignature(headers, '12345', SECRET)).toBe(true);
  });

  it('rejects a malformed header missing the v1 component', () => {
    const ts = Math.floor(Date.now() / 1000);
    const headers = { 'x-signature': `ts=${ts}`, 'x-request-id': 'req-1' };

    expect(verifyWebhookSignature(headers, '12345', SECRET)).toBe(false);
  });

  it('rejects a completely malformed header with no key=value pairs', () => {
    const headers = { 'x-signature': 'not-a-valid-signature-header', 'x-request-id': 'req-1' };

    expect(verifyWebhookSignature(headers, '12345', SECRET)).toBe(false);
  });

  it('rejects when the x-signature header is absent entirely', () => {
    expect(verifyWebhookSignature({}, '12345', SECRET)).toBe(false);
  });

  it('does not throw when the provided v1 has a different byte length than expected (timingSafeEqual guard)', () => {
    const ts = Math.floor(Date.now() / 1000);
    // A short, clearly-wrong-length v1 value that would make Buffer.from(...,'hex')
    // produce a shorter buffer than the real HMAC digest.
    const headers = { 'x-signature': `ts=${ts},v1=ab`, 'x-request-id': 'req-1' };

    expect(() => verifyWebhookSignature(headers, '12345', SECRET)).not.toThrow();
    expect(verifyWebhookSignature(headers, '12345', SECRET)).toBe(false);
  });
});

describe('deriveSubscriptionEventKey', () => {
  it('maps a preapproval authorized status to subscription_preapproval_authorized', () => {
    const resource = { id: 'preap-1', status: 'authorized' };
    expect(deriveSubscriptionEventKey(resource, 'preapproval')).toEqual({
      eventType: 'subscription_preapproval_authorized',
      mpResourceId: 'preap-1',
      newStatus: 'authorized',
    });
  });

  it('maps a preapproval cancelled status to subscription_preapproval_cancelled', () => {
    const resource = { id: 'preap-2', status: 'cancelled' };
    expect(deriveSubscriptionEventKey(resource, 'preapproval')).toEqual({
      eventType: 'subscription_preapproval_cancelled',
      mpResourceId: 'preap-2',
      newStatus: 'cancelled',
    });
  });

  it('maps a preapproval paused status to its own event_type but target status cancelled (D-D)', () => {
    const resource = { id: 'preap-3', status: 'paused' };
    expect(deriveSubscriptionEventKey(resource, 'preapproval')).toEqual({
      eventType: 'subscription_preapproval_paused',
      mpResourceId: 'preap-3',
      newStatus: 'cancelled',
    });
  });

  it('returns null for a preapproval pending status (unmodelled, ack-only)', () => {
    const resource = { id: 'preap-4', status: 'pending' };
    expect(deriveSubscriptionEventKey(resource, 'preapproval')).toBeNull();
  });

  it('maps an authorized_payment processed status to subscription_authorized_payment_processed / authorized', () => {
    const resource = { id: 'ap-1', status: 'processed' };
    expect(deriveSubscriptionEventKey(resource, 'authorized_payment')).toEqual({
      eventType: 'subscription_authorized_payment_processed',
      mpResourceId: 'ap-1',
      newStatus: 'authorized',
    });
  });

  it('maps an authorized_payment rejected status to subscription_authorized_payment_rejected / payment_failed', () => {
    const resource = { id: 'ap-2', status: 'rejected' };
    expect(deriveSubscriptionEventKey(resource, 'authorized_payment')).toEqual({
      eventType: 'subscription_authorized_payment_rejected',
      mpResourceId: 'ap-2',
      newStatus: 'payment_failed',
    });
  });

  // MP docs: an invoice status is scheduled | processed | recycling | canceled; a debit that
  // fails every retry ends 'processed' with a rejected nested payment.
  // https://www.mercadopago.com.ar/developers/en/reference/online-payments/subscriptions/authorized-payment-search/get.md
  it('maps a processed authorized_payment whose payment was rejected to subscription_authorized_payment_rejected / payment_failed', () => {
    const resource = { id: 'ap-2b', status: 'processed', payment: { id: 'pay-2b', status: 'rejected' } };
    expect(deriveSubscriptionEventKey(resource, 'authorized_payment')).toEqual({
      eventType: 'subscription_authorized_payment_rejected',
      mpResourceId: 'ap-2b',
      newStatus: 'payment_failed',
    });
  });

  it('maps a processed authorized_payment whose payment was cancelled to payment_failed', () => {
    const resource = { id: 'ap-2d', status: 'processed', payment: { id: 'pay-2d', status: 'cancelled' } };
    expect(deriveSubscriptionEventKey(resource, 'authorized_payment')).toMatchObject({
      eventType: 'subscription_authorized_payment_rejected',
      newStatus: 'payment_failed',
    });
  });

  it('keeps a processed authorized_payment whose payment was later refunded or charged back as authorized (the payment topic escalates those)', () => {
    for (const status of ['refunded', 'charged_back']) {
      const resource = { id: `ap-${status}`, status: 'processed', payment: { id: 'pay-x', status } };
      expect(deriveSubscriptionEventKey(resource, 'authorized_payment')).toEqual({
        eventType: 'subscription_authorized_payment_processed',
        mpResourceId: `ap-${status}`,
        newStatus: 'authorized',
      });
    }
  });

  it('keeps mapping a processed authorized_payment whose payment was approved to authorized', () => {
    const resource = { id: 'ap-2c', status: 'processed', payment: { id: 'pay-2c', status: 'approved' } };
    expect(deriveSubscriptionEventKey(resource, 'authorized_payment')).toEqual({
      eventType: 'subscription_authorized_payment_processed',
      mpResourceId: 'ap-2c',
      newStatus: 'authorized',
    });
  });

  it('returns null for a scheduled authorized_payment (not charged yet)', () => {
    expect(deriveSubscriptionEventKey({ id: 'ap-3', status: 'scheduled' }, 'authorized_payment')).toBeNull();
  });

  // MP keeps a failed debit in 'recycling' while it retries it (up to 4 attempts), so the
  // first failed attempt is already a rejection. Same key as the final processed+rejected
  // state: dedup keeps one failure, and one advisor alert, per invoice.
  it('maps a recycling authorized_payment to subscription_authorized_payment_rejected / payment_failed', () => {
    const resource = { id: 'ap-4', status: 'recycling', payment: { id: 'pay-4', status: 'rejected' } };
    expect(deriveSubscriptionEventKey(resource, 'authorized_payment')).toEqual({
      eventType: 'subscription_authorized_payment_rejected',
      mpResourceId: 'ap-4',
      newStatus: 'payment_failed',
    });
  });

  it('maps a recycling authorized_payment without nested payment detail to payment_failed', () => {
    expect(deriveSubscriptionEventKey({ id: 'ap-5', status: 'recycling' }, 'authorized_payment')).toMatchObject({
      eventType: 'subscription_authorized_payment_rejected',
      newStatus: 'payment_failed',
    });
  });

  it('returns null for an unrecognized kind', () => {
    expect(deriveSubscriptionEventKey({ id: 'x', status: 'authorized' }, 'unknown_kind')).toBeNull();
  });

  it('returns null when the resource is missing an id or status', () => {
    expect(deriveSubscriptionEventKey(null, 'preapproval')).toBeNull();
    expect(deriveSubscriptionEventKey({ status: 'authorized' }, 'preapproval')).toBeNull();
    expect(deriveSubscriptionEventKey({ id: 'preap-5' }, 'preapproval')).toBeNull();
  });
});

describe('resolveOccurredAt', () => {
  describe('kind: payment', () => {
    it('prefers date_approved only when status is approved', () => {
      const resource = {
        status: 'approved',
        date_approved: '2026-03-15T10:00:00Z',
        date_last_updated: '2026-03-15T11:00:00Z',
        date_created: '2026-03-15T09:00:00Z',
      };
      expect(resolveOccurredAt(resource, 'payment')).toBe('2026-03-15T10:00:00Z');
    });

    it('falls back to date_last_updated when status is NOT approved even if date_approved is present', () => {
      const resource = {
        status: 'pending',
        date_approved: '2026-03-15T10:00:00Z',
        date_last_updated: '2026-03-15T11:00:00Z',
        date_created: '2026-03-15T09:00:00Z',
      };
      expect(resolveOccurredAt(resource, 'payment')).toBe('2026-03-15T11:00:00Z');
    });

    it('falls back to date_created when date_last_updated is absent', () => {
      const resource = { status: 'rejected', date_created: '2026-03-15T09:00:00Z' };
      expect(resolveOccurredAt(resource, 'payment')).toBe('2026-03-15T09:00:00Z');
    });

    it('returns null when every candidate is absent (R23 fail-closed input)', () => {
      expect(resolveOccurredAt({ status: 'approved' }, 'payment')).toBeNull();
    });
  });

  describe('kind: authorized_payment', () => {
    it('prefers last_modified over the nested payment fallback', () => {
      const resource = {
        last_modified: '2026-03-15T12:00:00Z',
        payment: { status: 'approved', date_approved: '2026-03-15T10:00:00Z' },
      };
      expect(resolveOccurredAt(resource, 'authorized_payment')).toBe('2026-03-15T12:00:00Z');
    });

    it('recurses into the nested payment object rather than naming its own payment fields', () => {
      const resource = {
        payment: { status: 'approved', date_approved: '2026-03-15T10:00:00Z', date_created: '2026-03-15T08:00:00Z' },
      };
      expect(resolveOccurredAt(resource, 'authorized_payment')).toBe('2026-03-15T10:00:00Z');
    });

    it('falls back to its own date_created when last_modified is absent and the nested payment resolves to nothing', () => {
      const resource = { payment: { status: 'pending' }, date_created: '2026-03-15T07:00:00Z' };
      expect(resolveOccurredAt(resource, 'authorized_payment')).toBe('2026-03-15T07:00:00Z');
    });

    it('returns null when every candidate, including the nested payment, is absent', () => {
      expect(resolveOccurredAt({}, 'authorized_payment')).toBeNull();
    });
  });

  describe('kind: preapproval', () => {
    it('prefers last_modified over date_created', () => {
      const resource = { last_modified: '2026-03-15T12:00:00Z', date_created: '2026-03-15T08:00:00Z' };
      expect(resolveOccurredAt(resource, 'preapproval')).toBe('2026-03-15T12:00:00Z');
    });

    it('falls back to date_created when last_modified is absent', () => {
      const resource = { date_created: '2026-03-15T08:00:00Z' };
      expect(resolveOccurredAt(resource, 'preapproval')).toBe('2026-03-15T08:00:00Z');
    });

    it('returns null when both are absent', () => {
      expect(resolveOccurredAt({}, 'preapproval')).toBeNull();
    });
  });

  it('returns null for a null/undefined resource or an unrecognized kind', () => {
    expect(resolveOccurredAt(null, 'payment')).toBeNull();
    expect(resolveOccurredAt({ date_created: '2026-01-01T00:00:00Z' }, 'unknown_kind')).toBeNull();
  });
});

describe('handlePaymentSettlement', () => {
  it('acks a non-approved re-fetched payment with a NON-terminal MP status (pending) without touching the ledger, and audits resolution_state=pending so it stays visible to future redelivery/retry', async () => {
    const mpFetch = vi.fn().mockResolvedValue({ id: 'pay-1', status: 'pending' });
    const supabaseAdmin = createSupabaseStub();

    const result = await handlePaymentSettlement({ supabaseAdmin, mpFetch }, { paymentId: 'pay-1' });

    expect(result).toMatchObject({ outcome: 'not_approved', posted: false });
    expect(supabaseAdmin.rpc).toHaveBeenCalledTimes(1);
    expect(supabaseAdmin.rpc).toHaveBeenCalledWith('record_mercadopago_payment_audit_event', {
      p_mp_resource_id: 'pay-1',
      p_mp_status: 'pending',
      p_outcome: 'not_approved',
      p_resolution_state: 'pending',
      p_detail: null,
      p_invoice_id: null,
      p_profile_id: null,
      p_amount: null,
    });
  });

  it('acks a non-approved re-fetched payment with a genuinely TERMINAL MP status (rejected) and audits resolution_state=final', async () => {
    const mpFetch = vi.fn().mockResolvedValue({ id: 'pay-1b', status: 'rejected' });
    const supabaseAdmin = createSupabaseStub();

    const result = await handlePaymentSettlement({ supabaseAdmin, mpFetch }, { paymentId: 'pay-1b' });

    expect(result).toMatchObject({ outcome: 'not_approved', posted: false });
    // Only the audit write plus the cash-attempt status mirror (rejected is mirrored); no ledger RPC.
    expect(supabaseAdmin.rpc.mock.calls.map(([n]) => n).sort()).toEqual(['record_mercadopago_payment_audit_event', 'sync_cash_payment_attempt_status']);
    expect(supabaseAdmin.rpc).toHaveBeenCalledWith('record_mercadopago_payment_audit_event', {
      p_mp_resource_id: 'pay-1b',
      p_mp_status: 'rejected',
      p_outcome: 'not_approved',
      p_resolution_state: 'final',
      p_detail: null,
      p_invoice_id: null,
      p_profile_id: null,
      p_amount: null,
    });
  });

  it('reports fetch_failed without any DB write when mpFetch throws', async () => {
    const mpFetch = vi.fn().mockRejectedValue(new Error('MP unreachable'));
    const supabaseAdmin = createSupabaseStub();

    const result = await handlePaymentSettlement({ supabaseAdmin, mpFetch }, { paymentId: 'pay-2' });

    expect(result).toMatchObject({ outcome: 'fetch_failed', posted: false });
    expect(supabaseAdmin.rpc).not.toHaveBeenCalled();
  });

  it('settles a Checkout Pro payment using the server re-read invoice.entity_id, and calls the webhook RPC and the audit RPC with a full field set', async () => {
    const invoice = { id: 'inv-1', entity_id: 'profile-1', entity_type: 'affiliate', status: 'issued', total_amount: 50000 };
    const mpFetch = vi.fn().mockResolvedValue({
      id: 'pay-3',
      status: 'approved',
      transaction_amount: 50000,
      external_reference: 'affiliate:profile-1:invoice:inv-1',
      date_approved: '2026-03-15T10:00:00Z',
    });
    const supabaseAdmin = createSupabaseStub({
      tables: { invoices: { maybeSingle: async () => ({ data: invoice, error: null }) } },
      rpcResult: {
        data: { posted: true, movement_id: 'mv-1', invoice_id: 'inv-1', invoice_status: 'paid', coverage_extended: true, deferred_reason: null },
        error: null,
      },
    });

    const result = await handlePaymentSettlement({ supabaseAdmin, mpFetch }, { paymentId: 'pay-3' });

    expect(supabaseAdmin.rpc).toHaveBeenCalledWith('post_payment_movement_from_webhook', {
      p_invoice_id: 'inv-1',
      p_entity_type: 'affiliate',
      p_entity_id: 'profile-1', // from the RE-READ invoice row, never the parsed reference string
      p_amount: 50000,
      p_external_ref: 'payment:mercadopago:pay-3',
      p_source: 'mercadopago',
      p_occurred_at: '2026-03-15T10:00:00Z',
    });
    expect(supabaseAdmin.rpc).toHaveBeenCalledWith('record_mercadopago_payment_audit_event', {
      p_mp_resource_id: 'pay-3',
      p_mp_status: 'approved',
      p_outcome: 'posted',
      p_resolution_state: 'final',
      // Success must explicitly clear detail (full-overwrite semantics) so a
      // stale rpc_error/ref_mismatch detail from an earlier attempt against
      // this same mp_resource_id never survives a later successful settlement.
      p_detail: null,
      p_invoice_id: 'inv-1',
      p_profile_id: 'profile-1',
      p_amount: 50000,
    });
    expect(result).toMatchObject({ outcome: 'posted', posted: true, coverage_extended: true, auditError: null });
  });

  it('defers with ref_mismatch, never calls the ledger RPC, and audits a complete field set when the parsed reference disagrees with the re-read invoice (R25)', async () => {
    const invoice = { id: 'inv-2', entity_id: 'profile-OWNER', entity_type: 'affiliate', status: 'issued', total_amount: 50000 };
    const mpFetch = vi.fn().mockResolvedValue({
      id: 'pay-4',
      status: 'approved',
      transaction_amount: 50000,
      external_reference: 'affiliate:profile-ATTACKER:invoice:inv-2',
    });
    const supabaseAdmin = createSupabaseStub({
      tables: { invoices: { maybeSingle: async () => ({ data: invoice, error: null }) } },
    });

    const result = await handlePaymentSettlement({ supabaseAdmin, mpFetch }, { paymentId: 'pay-4' });

    expect(result).toMatchObject({ outcome: 'ref_mismatch', posted: false });
    expect(supabaseAdmin.rpc).not.toHaveBeenCalledWith('post_payment_movement_from_webhook', expect.anything());
    expect(supabaseAdmin.rpc).toHaveBeenCalledWith('record_mercadopago_payment_audit_event', {
      p_mp_resource_id: 'pay-4',
      p_mp_status: 'approved',
      p_outcome: 'ref_mismatch',
      p_resolution_state: 'needs_admin',
      p_detail: 'affiliate:profile-ATTACKER:invoice:inv-2',
      p_invoice_id: null,
      p_profile_id: null,
      p_amount: null,
    });
  });

  it('defers with subscription_not_linked when the preapproval has no linked profile_id yet (R1), auditing a complete field set', async () => {
    const mpFetch = vi.fn().mockResolvedValue({ id: 'pay-5', status: 'approved', transaction_amount: 50000 });
    const supabaseAdmin = createSupabaseStub({
      tables: { affiliate_payment_subscriptions: { maybeSingle: async () => ({ data: null, error: null }) } },
    });

    const result = await handlePaymentSettlement(
      { supabaseAdmin, mpFetch },
      { paymentId: 'pay-5', preapprovalId: 'preap-orphan' }
    );

    expect(result).toMatchObject({ outcome: 'subscription_not_linked', posted: false });
    expect(supabaseAdmin.rpc).not.toHaveBeenCalledWith('post_payment_movement_from_webhook', expect.anything());
    expect(supabaseAdmin.rpc).toHaveBeenCalledWith('record_mercadopago_payment_audit_event', {
      p_mp_resource_id: 'pay-5',
      p_mp_status: 'approved',
      p_outcome: 'subscription_not_linked',
      p_resolution_state: 'pending',
      p_detail: 'preap-orphan',
      p_invoice_id: null,
      p_profile_id: null,
      p_amount: null,
    });
  });

  it('defers with no_open_invoice when the subscription is linked but no issued invoice exists yet (R3/R4), auditing a complete field set', async () => {
    const mpFetch = vi.fn().mockResolvedValue({ id: 'pay-6', status: 'approved', transaction_amount: 50000 });
    const supabaseAdmin = createSupabaseStub({
      tables: {
        affiliate_payment_subscriptions: { maybeSingle: async () => ({ data: { profile_id: 'profile-2' }, error: null }) },
        invoices: { maybeSingle: async () => ({ data: null, error: null }) },
      },
    });

    const result = await handlePaymentSettlement(
      { supabaseAdmin, mpFetch },
      { paymentId: 'pay-6', preapprovalId: 'preap-linked' }
    );

    expect(result).toMatchObject({ outcome: 'no_open_invoice', posted: false });
    expect(supabaseAdmin.rpc).not.toHaveBeenCalledWith('post_payment_movement_from_webhook', expect.anything());
    expect(supabaseAdmin.rpc).toHaveBeenCalledWith('record_mercadopago_payment_audit_event', {
      p_mp_resource_id: 'pay-6',
      p_mp_status: 'approved',
      p_outcome: 'no_open_invoice',
      p_resolution_state: 'pending',
      p_detail: 'preap-linked',
      p_invoice_id: null,
      p_profile_id: null,
      p_amount: null,
    });
  });

  it('issues the debit-month invoice when none is open and settles the charge through the webhook RPC (odd/debito-charge-invoice)', async () => {
    const mpFetch = vi.fn().mockResolvedValue({
      id: 'pay-9',
      status: 'approved',
      transaction_amount: 14999,
      date_approved: '2026-11-09T20:46:56Z',
    });
    const issuedInvoice = { id: 'inv-9', entity_id: 'profile-9', entity_type: 'affiliate', status: 'issued', total_amount: 14999 };
    let invoiceReads = 0;
    const supabaseAdmin = createSupabaseStub({
      tables: {
        affiliate_payment_subscriptions: { maybeSingle: async () => ({ data: { profile_id: 'profile-9' }, error: null }) },
        // First read: the open-invoice lookup finds nothing. Second: the re-read of the issued invoice.
        invoices: { maybeSingle: async () => ({ data: invoiceReads++ === 0 ? null : issuedInvoice, error: null }) },
      },
      rpcResults: {
        issue_debito_period_invoice: { data: { issued: true, reason: 'issued', invoice_id: 'inv-9' }, error: null },
        post_payment_movement_from_webhook: {
          data: { posted: true, movement_id: 'mv-9', invoice_id: 'inv-9', invoice_status: 'paid', coverage_extended: true, deferred_reason: null },
          error: null,
        },
        record_mercadopago_payment_audit_event: { data: null, error: null },
      },
    });

    const result = await handlePaymentSettlement(
      { supabaseAdmin, mpFetch },
      { paymentId: 'pay-9', preapprovalId: 'preap-9' }
    );

    expect(supabaseAdmin.rpc).toHaveBeenCalledWith('issue_debito_period_invoice', {
      p_mp_preapproval_id: 'preap-9',
      p_occurred_at: '2026-11-09T20:46:56Z',
    });
    expect(supabaseAdmin.rpc).toHaveBeenCalledWith('post_payment_movement_from_webhook', expect.objectContaining({
      p_invoice_id: 'inv-9',
      p_entity_id: 'profile-9',
      p_amount: 14999,
      p_external_ref: 'payment:mercadopago:pay-9',
    }));
    expect(result).toMatchObject({ outcome: 'posted', posted: true, coverage_extended: true });
  });

  describe('payment receipt email (odd/debito-charge-invoice, S6)', () => {
    const invoice = { id: 'inv-12', entity_id: 'profile-12', entity_type: 'affiliate', status: 'issued', total_amount: 14999 };
    const payment = { id: 'pay-12', status: 'approved', transaction_amount: 14999, date_approved: '2026-11-09T20:46:56Z' };
    const stubWith = (webhookResult) => createSupabaseStub({
      tables: {
        affiliate_payment_subscriptions: { maybeSingle: async () => ({ data: { profile_id: 'profile-12' }, error: null }) },
        invoices: { maybeSingle: async () => ({ data: invoice, error: null }) },
      },
      rpcResults: {
        post_payment_movement_from_webhook: { data: webhookResult, error: null },
        record_mercadopago_payment_audit_event: { data: null, error: null },
      },
    });

    it('sends the receipt for the new payment movement when the payment is posted', async () => {
      const sendPaymentReceipt = vi.fn().mockResolvedValue({ sent: true });
      const supabaseAdmin = stubWith({ posted: true, movement_id: 'mv-12', invoice_id: 'inv-12', invoice_status: 'paid', coverage_extended: true, deferred_reason: null });

      const result = await handlePaymentSettlement(
        { supabaseAdmin, mpFetch: vi.fn().mockResolvedValue(payment), sendPaymentReceipt },
        { paymentId: 'pay-12', preapprovalId: 'preap-12' }
      );

      expect(sendPaymentReceipt).toHaveBeenCalledWith({ movementId: 'mv-12' });
      expect(result).toMatchObject({ outcome: 'posted', posted: true });
    });

    it('sends nothing for a redelivered payment that is not posted again', async () => {
      const sendPaymentReceipt = vi.fn();
      const supabaseAdmin = stubWith({ posted: false, movement_id: null, invoice_id: 'inv-12', invoice_status: 'paid', coverage_extended: false, deferred_reason: null });

      const result = await handlePaymentSettlement(
        { supabaseAdmin, mpFetch: vi.fn().mockResolvedValue(payment), sendPaymentReceipt },
        { paymentId: 'pay-12', preapprovalId: 'preap-12' }
      );

      expect(sendPaymentReceipt).not.toHaveBeenCalled();
      expect(result).toMatchObject({ outcome: 'duplicate', posted: false });
    });

    it('still reports the posted payment when sending the receipt throws', async () => {
      const sendPaymentReceipt = vi.fn().mockRejectedValue(new Error('smtp down'));
      const supabaseAdmin = stubWith({ posted: true, movement_id: 'mv-12', invoice_id: 'inv-12', invoice_status: 'paid', coverage_extended: true, deferred_reason: null });

      const result = await handlePaymentSettlement(
        { supabaseAdmin, mpFetch: vi.fn().mockResolvedValue(payment), sendPaymentReceipt },
        { paymentId: 'pay-12', preapprovalId: 'preap-12' }
      );

      expect(result).toMatchObject({ outcome: 'posted', posted: true });
    });
  });

  it('keeps no_open_invoice (preapproval id as detail, for the sweep retry) when the invoice cannot be issued', async () => {
    const mpFetch = vi.fn().mockResolvedValue({ id: 'pay-10', status: 'approved', transaction_amount: 14999, date_approved: '2026-11-09T20:46:56Z' });
    const supabaseAdmin = createSupabaseStub({
      tables: {
        affiliate_payment_subscriptions: { maybeSingle: async () => ({ data: { profile_id: 'profile-10' }, error: null }) },
        invoices: { maybeSingle: async () => ({ data: null, error: null }) },
      },
      rpcResults: {
        issue_debito_period_invoice: { data: { issued: false, reason: 'no_plan', invoice_id: null }, error: null },
        record_mercadopago_payment_audit_event: { data: null, error: null },
      },
    });

    const result = await handlePaymentSettlement(
      { supabaseAdmin, mpFetch },
      { paymentId: 'pay-10', preapprovalId: 'preap-10' }
    );

    expect(result).toMatchObject({ outcome: 'no_open_invoice', posted: false });
    expect(supabaseAdmin.rpc).not.toHaveBeenCalledWith('post_payment_movement_from_webhook', expect.anything());
    expect(supabaseAdmin.rpc).toHaveBeenCalledWith('record_mercadopago_payment_audit_event', expect.objectContaining({
      p_outcome: 'no_open_invoice',
      p_resolution_state: 'pending',
      p_detail: 'preap-10',
    }));
  });

  it('keeps no_open_invoice when issuing the invoice fails with a database error', async () => {
    const mpFetch = vi.fn().mockResolvedValue({ id: 'pay-11', status: 'approved', transaction_amount: 14999, date_approved: '2026-11-09T20:46:56Z' });
    const supabaseAdmin = createSupabaseStub({
      tables: {
        affiliate_payment_subscriptions: { maybeSingle: async () => ({ data: { profile_id: 'profile-11' }, error: null }) },
        invoices: { maybeSingle: async () => ({ data: null, error: null }) },
      },
      rpcResults: {
        issue_debito_period_invoice: { data: null, error: { message: 'connection reset' } },
        record_mercadopago_payment_audit_event: { data: null, error: null },
      },
    });

    const result = await handlePaymentSettlement(
      { supabaseAdmin, mpFetch },
      { paymentId: 'pay-11', preapprovalId: 'preap-11' }
    );

    expect(result).toMatchObject({ outcome: 'no_open_invoice', posted: false });
    expect(supabaseAdmin.rpc).not.toHaveBeenCalledWith('post_payment_movement_from_webhook', expect.anything());
  });

  it('settles a débito-automático (subscription-correlated) payment with no external_reference through the preapproval->profile->invoice lookup, and calls the webhook RPC', async () => {
    const mpFetch = vi.fn().mockResolvedValue({
      id: 'pay-7',
      status: 'approved',
      transaction_amount: 40000,
      date_approved: '2026-03-15T10:00:00Z',
    });
    const invoice = { id: 'inv-7', entity_id: 'profile-7', entity_type: 'affiliate', status: 'issued', total_amount: 40000 };
    const supabaseAdmin = createSupabaseStub({
      tables: {
        affiliate_payment_subscriptions: { maybeSingle: async () => ({ data: { profile_id: 'profile-7' }, error: null }) },
        invoices: { maybeSingle: async () => ({ data: invoice, error: null }) },
      },
      rpcResult: {
        data: { posted: true, movement_id: 'mv-7', invoice_id: 'inv-7', invoice_status: 'paid', coverage_extended: true, deferred_reason: null },
        error: null,
      },
    });

    const result = await handlePaymentSettlement(
      { supabaseAdmin, mpFetch },
      { paymentId: 'pay-7', preapprovalId: 'preap-7' }
    );

    expect(supabaseAdmin.rpc).toHaveBeenCalledWith('post_payment_movement_from_webhook', {
      p_invoice_id: 'inv-7',
      p_entity_type: 'affiliate',
      p_entity_id: 'profile-7', // resolved via subscription -> profile_id, never a parsed reference
      p_amount: 40000,
      p_external_ref: 'payment:mercadopago:pay-7',
      p_source: 'mercadopago',
      p_occurred_at: '2026-03-15T10:00:00Z',
    });
    expect(result).toMatchObject({ outcome: 'posted', posted: true, coverage_extended: true, auditError: null });
  });

  it('reports rpc_error and records a pending audit row with a complete field set when post_payment_movement_from_webhook fails', async () => {
    const invoice = { id: 'inv-8', entity_id: 'profile-8', entity_type: 'affiliate', status: 'issued', total_amount: 50000 };
    const mpFetch = vi.fn().mockResolvedValue({
      id: 'pay-8',
      status: 'approved',
      transaction_amount: 50000,
      external_reference: 'affiliate:profile-8:invoice:inv-8',
      date_approved: '2026-03-15T10:00:00Z',
    });
    const supabaseAdmin = createSupabaseStub({
      tables: { invoices: { maybeSingle: async () => ({ data: invoice, error: null }) } },
      rpcResults: {
        post_payment_movement_from_webhook: { data: null, error: { message: 'connection reset' } },
        record_mercadopago_payment_audit_event: { data: null, error: null },
      },
    });

    const result = await handlePaymentSettlement({ supabaseAdmin, mpFetch }, { paymentId: 'pay-8' });

    expect(result).toMatchObject({ outcome: 'rpc_error', posted: false, detail: 'connection reset', auditError: null });
    expect(supabaseAdmin.rpc).toHaveBeenCalledWith('record_mercadopago_payment_audit_event', {
      p_mp_resource_id: 'pay-8',
      p_mp_status: 'approved',
      p_outcome: 'rpc_error',
      p_resolution_state: 'pending',
      p_detail: 'connection reset',
      p_invoice_id: 'inv-8',
      p_profile_id: 'profile-8',
      p_amount: 50000,
    });
  });

  it('surfaces auditError without throwing when record_mercadopago_payment_audit_event itself fails (Round 2: previously untested)', async () => {
    const invoice = { id: 'inv-9', entity_id: 'profile-9', entity_type: 'affiliate', status: 'issued', total_amount: 50000 };
    const mpFetch = vi.fn().mockResolvedValue({
      id: 'pay-9',
      status: 'approved',
      transaction_amount: 50000,
      external_reference: 'affiliate:profile-9:invoice:inv-9',
      date_approved: '2026-03-15T10:00:00Z',
    });
    const supabaseAdmin = createSupabaseStub({
      tables: { invoices: { maybeSingle: async () => ({ data: invoice, error: null }) } },
      rpcResults: {
        post_payment_movement_from_webhook: {
          data: { posted: true, movement_id: 'mv-9', invoice_id: 'inv-9', invoice_status: 'paid', coverage_extended: true, deferred_reason: null },
          error: null,
        },
        record_mercadopago_payment_audit_event: { data: null, error: { message: 'audit write failed' } },
      },
    });

    const result = await handlePaymentSettlement({ supabaseAdmin, mpFetch }, { paymentId: 'pay-9' });

    // The ledger settlement itself must still succeed and be reported —
    // an audit-write failure never masks or reverts the real payment posting.
    expect(result).toMatchObject({ outcome: 'posted', posted: true, coverage_extended: true, auditError: 'audit write failed' });
  });

  it('audits resolution_state=needs_admin (not final) when the settlement RPC posts the money but reports deferred_reason=window_reset (R17)', async () => {
    const invoice = { id: 'inv-10', entity_id: 'profile-10', entity_type: 'affiliate', status: 'issued', total_amount: 50000 };
    const mpFetch = vi.fn().mockResolvedValue({
      id: 'pay-10',
      status: 'approved',
      transaction_amount: 50000,
      external_reference: 'affiliate:profile-10:invoice:inv-10',
      date_approved: '2026-03-15T10:00:00Z',
    });
    const supabaseAdmin = createSupabaseStub({
      tables: { invoices: { maybeSingle: async () => ({ data: invoice, error: null }) } },
      rpcResult: {
        data: { posted: true, movement_id: 'mv-10', invoice_id: 'inv-10', invoice_status: 'paid', coverage_extended: true, deferred_reason: 'window_reset' },
        error: null,
      },
    });

    const result = await handlePaymentSettlement({ supabaseAdmin, mpFetch }, { paymentId: 'pay-10' });

    expect(supabaseAdmin.rpc).toHaveBeenCalledWith('record_mercadopago_payment_audit_event', {
      p_mp_resource_id: 'pay-10',
      p_mp_status: 'approved',
      p_outcome: 'window_reset',
      p_resolution_state: 'needs_admin',
      p_detail: null,
      p_invoice_id: 'inv-10',
      p_profile_id: 'profile-10',
      p_amount: 50000,
    });
    expect(result).toMatchObject({ outcome: 'window_reset', posted: true, coverage_extended: true, auditError: null });
  });

  it('audits resolution_state=needs_admin when a payment arrives after the affiliate cancellation was requested (affiliate-cancellation S2)', async () => {
    const invoice = { id: 'inv-12', entity_id: 'profile-12', entity_type: 'affiliate', status: 'issued', total_amount: 50000 };
    const mpFetch = vi.fn().mockResolvedValue({
      id: 'pay-12',
      status: 'approved',
      transaction_amount: 50000,
      external_reference: 'affiliate:profile-12:invoice:inv-12',
      date_approved: '2026-03-15T10:00:00Z',
    });
    const supabaseAdmin = createSupabaseStub({
      tables: { invoices: { maybeSingle: async () => ({ data: invoice, error: null }) } },
      rpcResult: {
        data: { posted: true, movement_id: 'mv-12', invoice_id: 'inv-12', invoice_status: 'paid', coverage_extended: false, deferred_reason: 'affiliate_cancelled' },
        error: null,
      },
    });

    const result = await handlePaymentSettlement({ supabaseAdmin, mpFetch }, { paymentId: 'pay-12' });

    expect(supabaseAdmin.rpc).toHaveBeenCalledWith('record_mercadopago_payment_audit_event', expect.objectContaining({
      p_mp_resource_id: 'pay-12',
      p_outcome: 'affiliate_cancelled',
      p_resolution_state: 'needs_admin',
    }));
    expect(result).toMatchObject({ outcome: 'affiliate_cancelled', posted: true, coverage_extended: false });
    expect(classifyPaymentSettlementOutcome(result)).toBe('needs_admin');
  });

  it('does not let an ordinary redelivery overwrite an already-needs_admin row back to final (Judgment Day Round 2 fix) — DB-level freeze is verified separately by the pgTAP "freeze-once-needs_admin" tests in supabase/tests/mercadopago.sql', async () => {
    // This file's shared createSupabaseStub() resolves each RPC name to a
    // single canned response regardless of call count — it does not model
    // real Postgres `ON CONFLICT ... DO UPDATE` freeze semantics. To prove
    // the end-to-end guarantee (a second call's write never actually lands
    // once the row is needs_admin/final), this test uses a small stateful
    // rpc stub, scoped locally to this test, that tracks the row's current
    // resolution_state across two sequential calls and no-ops
    // record_mercadopago_payment_audit_event once frozen — mirroring what
    // the 20260728000000 migration's CASE guard does in the real database.
    // handlePaymentSettlement's own logic (what it ATTEMPTS to write) is
    // unchanged and still asserted directly; the true persisted-value
    // guarantee is the pgTAP suite's responsibility.
    let currentResolutionState = null;
    const auditCalls = [];
    const invoice = { id: 'inv-11', entity_id: 'profile-11', entity_type: 'affiliate', status: 'issued', total_amount: 50000 };
    const mpFetch = vi.fn().mockResolvedValue({
      id: 'pay-11',
      status: 'approved',
      transaction_amount: 50000,
      external_reference: 'affiliate:profile-11:invoice:inv-11',
      date_approved: '2026-03-15T10:00:00Z',
    });

    const makeRpc = (ledgerResult) =>
      vi.fn((name, args) => {
        if (name === 'record_mercadopago_payment_audit_event') {
          auditCalls.push(args);
          const frozen = currentResolutionState === 'final' || currentResolutionState === 'needs_admin';
          if (!frozen) currentResolutionState = args.p_resolution_state;
          return Promise.resolve({ data: null, error: null });
        }
        if (name === 'post_payment_movement_from_webhook') {
          return Promise.resolve(ledgerResult);
        }
        return Promise.resolve({ data: null, error: null });
      });

    const supabaseAdmin = {
      from: (table) => {
        const handlers = { invoices: { maybeSingle: async () => ({ data: invoice, error: null }) } };
        const h = handlers[table] || {};
        const builder = {
          select: () => builder,
          eq: () => builder,
          order: () => builder,
          limit: () => builder,
          maybeSingle: async () => (h.maybeSingle ? h.maybeSingle() : { data: null, error: null }),
          insert: async () => ({ data: null, error: null }),
        };
        return builder;
      },
      rpc: makeRpc({
        data: { posted: true, movement_id: 'mv-11', invoice_id: 'inv-11', invoice_status: 'paid', coverage_extended: true, deferred_reason: 'window_reset' },
        error: null,
      }),
    };

    // First call: window_reset -> writes resolution_state=needs_admin.
    const firstResult = await handlePaymentSettlement({ supabaseAdmin, mpFetch }, { paymentId: 'pay-11' });
    expect(firstResult).toMatchObject({ outcome: 'window_reset', posted: true });
    expect(currentResolutionState).toBe('needs_admin');

    // Second call: an ordinary webhook redelivery of the SAME payment
    // (post_payment_movement_from_webhook's own idempotent
    // `ON CONFLICT (external_ref) DO NOTHING` guarantees posted:false on
    // redelivery).
    supabaseAdmin.rpc = makeRpc({
      data: { posted: false, movement_id: 'mv-11', invoice_id: 'inv-11', invoice_status: 'paid', coverage_extended: false, deferred_reason: null },
      error: null,
    });

    const secondResult = await handlePaymentSettlement({ supabaseAdmin, mpFetch }, { paymentId: 'pay-11' });

    // handlePaymentSettlement's OWN logic is unchanged and still computes
    // outcome='duplicate' / resolution_state='final' for this input — this
    // is what it ATTEMPTS to write on the second call.
    expect(secondResult).toMatchObject({ outcome: 'duplicate', posted: false });
    expect(auditCalls[1]).toMatchObject({ p_outcome: 'duplicate', p_resolution_state: 'final' });

    // But the row's ACTUAL tracked resolution_state never regresses from
    // needs_admin back to final — the freeze guard (real DB behavior
    // verified directly by the pgTAP "freeze-once-needs_admin" tests)
    // rejects the second write.
    expect(currentResolutionState).toBe('needs_admin');
  });
});

describe('handlePaymentSettlement: adhesion checkout payments', () => {
  const REF = 'adhesion:adh-1:checkout';

  /** Stub with an adhesion_requests row and a recorder for its updates. */
  function adhesionStub(row, { updateError = null } = {}) {
    const updates = [];
    const from = (table) => {
      const builder = {
        select: () => builder,
        eq: () => builder,
        update: (payload) => { updates.push({ table, payload }); return builder; },
        maybeSingle: async () => ({ data: table === 'adhesion_requests' ? row : null, error: null }),
        then: (resolve, reject) => Promise.resolve({ data: null, error: updateError }).then(resolve, reject),
      };
      return builder;
    };
    const rpc = vi.fn(() => Promise.resolve({ data: null, error: null }));
    return { from, rpc, updates };
  }

  const auditCall = (db) => db.rpc.mock.calls.find(([name]) => name === 'record_mercadopago_payment_audit_event')?.[1];

  it('records an approved payment on the adhesion request and audits it without an invoice, skipping the ledger', async () => {
    const db = adhesionStub({ id: 'adh-1', payment_status: 'pending', mp_payment_id: null });
    const mpFetch = vi.fn().mockResolvedValue({ id: 900, status: 'approved', transaction_amount: 49999, external_reference: REF, date_approved: '2026-09-20T10:00:00Z' });

    const result = await handlePaymentSettlement({ supabaseAdmin: db, mpFetch }, { paymentId: '900' });

    expect(result).toMatchObject({ outcome: 'adhesion_paid', posted: false });
    expect(db.updates).toHaveLength(1);
    expect(db.updates[0].table).toBe('adhesion_requests');
    expect(db.updates[0].payload).toMatchObject({ mp_payment_id: '900', payment_status: 'approved' });
    expect(new Date(db.updates[0].payload.paid_at).toISOString()).toBe('2026-09-20T10:00:00.000Z');
    expect(db.rpc).not.toHaveBeenCalledWith('post_payment_movement_from_webhook', expect.anything());
    expect(auditCall(db)).toMatchObject({ p_mp_resource_id: '900', p_outcome: 'adhesion_paid', p_resolution_state: 'final', p_invoice_id: null, p_amount: 49999 });
  });

  it('is idempotent: a repeated approved notification does not rewrite the request', async () => {
    const db = adhesionStub({ id: 'adh-1', payment_status: 'approved', mp_payment_id: '900' });
    const mpFetch = vi.fn().mockResolvedValue({ id: 900, status: 'approved', transaction_amount: 49999, external_reference: REF });

    const result = await handlePaymentSettlement({ supabaseAdmin: db, mpFetch }, { paymentId: '900' });

    expect(result.outcome).toBe('adhesion_paid');
    expect(db.updates).toHaveLength(0);
    expect(auditCall(db)).toMatchObject({ p_outcome: 'adhesion_paid', p_resolution_state: 'final' });
  });

  it('a non-approved status updates payment_status (rejected) but never regresses an approved one', async () => {
    const pending = adhesionStub({ id: 'adh-1', payment_status: 'pending', mp_payment_id: null });
    await handlePaymentSettlement({ supabaseAdmin: pending, mpFetch: vi.fn().mockResolvedValue({ id: 901, status: 'rejected', external_reference: REF }) }, { paymentId: '901' });
    expect(pending.updates[0].payload).toEqual({ payment_status: 'rejected' });
    expect(auditCall(pending)).toMatchObject({ p_outcome: 'not_approved', p_resolution_state: 'final', p_invoice_id: null });

    const approved = adhesionStub({ id: 'adh-1', payment_status: 'approved', mp_payment_id: '900' });
    const res = await handlePaymentSettlement({ supabaseAdmin: approved, mpFetch: vi.fn().mockResolvedValue({ id: 902, status: 'refunded', external_reference: REF }) }, { paymentId: '902' });
    expect(res).toMatchObject({ outcome: 'not_approved', mpStatus: 'refunded' });
    expect(approved.updates).toHaveLength(0);
    expect(auditCall(approved)).toMatchObject({ p_outcome: 'not_approved', p_resolution_state: 'needs_admin' });
  });

  it('an in-flight status (in_process) keeps the request pending and the audit row pending', async () => {
    const db = adhesionStub({ id: 'adh-1', payment_status: null, mp_payment_id: null });
    await handlePaymentSettlement({ supabaseAdmin: db, mpFetch: vi.fn().mockResolvedValue({ id: 903, status: 'in_process', external_reference: REF }) }, { paymentId: '903' });
    expect(db.updates[0].payload).toEqual({ payment_status: 'pending' });
    expect(auditCall(db)).toMatchObject({ p_resolution_state: 'pending' });
  });

  it('an unknown adhesion id is audited for an admin and does not throw', async () => {
    const db = adhesionStub(null);
    const result = await handlePaymentSettlement({ supabaseAdmin: db, mpFetch: vi.fn().mockResolvedValue({ id: 904, status: 'approved', transaction_amount: 1, external_reference: 'adhesion:ghost:checkout' }) }, { paymentId: '904' });
    expect(result).toMatchObject({ outcome: 'adhesion_not_found', posted: false });
    expect(db.updates).toHaveLength(0);
    expect(auditCall(db)).toMatchObject({ p_outcome: 'adhesion_not_found', p_resolution_state: 'needs_admin', p_invoice_id: null });
  });

  it('a failed update is audited as rpc_error/pending so the sweep retries it', async () => {
    const db = adhesionStub({ id: 'adh-1', payment_status: 'pending', mp_payment_id: null }, { updateError: { message: 'db down' } });
    const result = await handlePaymentSettlement({ supabaseAdmin: db, mpFetch: vi.fn().mockResolvedValue({ id: 905, status: 'approved', transaction_amount: 5, external_reference: REF }) }, { paymentId: '905' });
    expect(result).toMatchObject({ outcome: 'rpc_error', posted: false });
    expect(auditCall(db)).toMatchObject({ p_outcome: 'rpc_error', p_resolution_state: 'pending' });
  });

  /** adhesionStub whose rpc also answers the ledger RPC. */
  function ledgerStub(row, ledgerAnswer) {
    const db = adhesionStub(row);
    db.rpc = vi.fn((name) => Promise.resolve(
      name === 'post_adhesion_checkout_payment' ? ledgerAnswer : { data: null, error: null },
    ));
    return db;
  }
  const APPROVED_ROW = { id: 'adh-1', status: 'approved', approved_profile_id: 'prof-1', payment_status: 'pending', mp_payment_id: null };
  const approvedPayment = { id: 910, status: 'approved', transaction_amount: 49999.5, external_reference: REF, date_approved: '2026-09-20T10:00:00Z' };
  const ledgerCall = (db) => db.rpc.mock.calls.find(([name]) => name === 'post_adhesion_checkout_payment');

  it('stores mp_paid_amount = transaction_amount together with the approved payment', async () => {
    const db = adhesionStub({ id: 'adh-1', status: 'pending', approved_profile_id: null, payment_status: 'pending', mp_payment_id: null });
    await handlePaymentSettlement({ supabaseAdmin: db, mpFetch: vi.fn().mockResolvedValue(approvedPayment) }, { paymentId: '910' });
    expect(db.updates[0].payload).toMatchObject({ mp_payment_id: '910', payment_status: 'approved', mp_paid_amount: 49999.5 });
  });

  it('a request not yet approved keeps the final adhesion_paid outcome and does not call the ledger RPC', async () => {
    const db = ledgerStub({ id: 'adh-1', status: 'pending', approved_profile_id: null, payment_status: 'pending', mp_payment_id: null }, { data: null, error: null });
    const result = await handlePaymentSettlement({ supabaseAdmin: db, mpFetch: vi.fn().mockResolvedValue(approvedPayment) }, { paymentId: '910' });
    expect(result.outcome).toBe('adhesion_paid');
    expect(ledgerCall(db)).toBeUndefined();
    expect(auditCall(db)).toMatchObject({ p_outcome: 'adhesion_paid', p_resolution_state: 'final' });
  });

  it('an already approved request posts to the ledger after recording the payment and audits the result', async () => {
    const db = ledgerStub(APPROVED_ROW, { data: { posted: true, reason: 'posted', invoice_id: 'inv-9' }, error: null });
    const result = await handlePaymentSettlement({ supabaseAdmin: db, mpFetch: vi.fn().mockResolvedValue(approvedPayment) }, { paymentId: '910' });
    expect(ledgerCall(db)[1]).toEqual({ p_adhesion_request_id: 'adh-1' });
    expect(result).toMatchObject({ outcome: 'adhesion_paid', ledger: 'posted' });
    expect(auditCall(db)).toMatchObject({ p_outcome: 'adhesion_paid', p_resolution_state: 'final' });
    expect(auditCall(db).p_detail).toContain('posted');
    expect(auditCall(db).p_detail).toContain('inv-9');
  });

  describe('payment receipt email for the sign-up checkout payment', () => {
    const withMovement = (db, movement) => {
      const baseFrom = db.from;
      db.from = (table) => {
        if (table !== 'affiliate_account_movements') return baseFrom(table);
        const builder = { select: () => builder, eq: () => builder, maybeSingle: async () => ({ data: movement, error: null }) };
        return builder;
      };
      return db;
    };

    it('emails the receipt when the checkout payment is posted', async () => {
      const db = withMovement(ledgerStub(APPROVED_ROW, { data: { posted: true, reason: 'posted', invoice_id: 'inv-9' }, error: null }), { id: 'mv-77' });
      const sendPaymentReceipt = vi.fn().mockResolvedValue({ sent: true });
      const result = await handlePaymentSettlement({ supabaseAdmin: db, mpFetch: vi.fn().mockResolvedValue(approvedPayment), sendPaymentReceipt }, { paymentId: '910' });
      expect(result).toMatchObject({ outcome: 'adhesion_paid', ledger: 'posted' });
      expect(sendPaymentReceipt).toHaveBeenCalledWith({ movementId: 'mv-77' });
    });

    it('does not email again when the payment was already posted', async () => {
      const db = withMovement(ledgerStub({ ...APPROVED_ROW, payment_status: 'approved', mp_payment_id: '910' }, { data: { posted: false, reason: 'already_posted', invoice_id: null }, error: null }), { id: 'mv-77' });
      const sendPaymentReceipt = vi.fn();
      await handlePaymentSettlement({ supabaseAdmin: db, mpFetch: vi.fn().mockResolvedValue(approvedPayment), sendPaymentReceipt }, { paymentId: '910' });
      expect(sendPaymentReceipt).not.toHaveBeenCalled();
    });

    it('a failing receipt email never changes the settlement outcome', async () => {
      const db = withMovement(ledgerStub(APPROVED_ROW, { data: { posted: true, reason: 'posted', invoice_id: 'inv-9' }, error: null }), { id: 'mv-77' });
      const sendPaymentReceipt = vi.fn().mockRejectedValue(new Error('smtp down'));
      const result = await handlePaymentSettlement({ supabaseAdmin: db, mpFetch: vi.fn().mockResolvedValue(approvedPayment), sendPaymentReceipt }, { paymentId: '910' });
      expect(result).toMatchObject({ outcome: 'adhesion_paid', ledger: 'posted' });
      expect(auditCall(db)).toMatchObject({ p_outcome: 'adhesion_paid', p_resolution_state: 'final' });
    });
  });

  it('already_posted is a normal final outcome', async () => {
    const db = ledgerStub({ ...APPROVED_ROW, payment_status: 'approved', mp_payment_id: '910' }, { data: { posted: false, reason: 'already_posted', invoice_id: null }, error: null });
    const result = await handlePaymentSettlement({ supabaseAdmin: db, mpFetch: vi.fn().mockResolvedValue(approvedPayment) }, { paymentId: '910' });
    expect(db.updates).toHaveLength(0);
    expect(result).toMatchObject({ outcome: 'adhesion_paid', ledger: 'already_posted' });
    expect(auditCall(db)).toMatchObject({ p_outcome: 'adhesion_paid', p_resolution_state: 'final' });
  });

  it('a ledger RPC error does not throw and leaves the audit row pending as ledger_post_failed', async () => {
    const db = ledgerStub(APPROVED_ROW, { data: null, error: { message: 'ledger down' } });
    const result = await handlePaymentSettlement({ supabaseAdmin: db, mpFetch: vi.fn().mockResolvedValue(approvedPayment) }, { paymentId: '910' });
    expect(result).toMatchObject({ outcome: 'ledger_post_failed', posted: false });
    expect(auditCall(db)).toMatchObject({ p_outcome: 'ledger_post_failed', p_resolution_state: 'pending' });
    expect(auditCall(db).p_detail).toContain('ledger down');
  });

  it('a thrown ledger RPC is contained the same way', async () => {
    const db = adhesionStub(APPROVED_ROW);
    db.rpc = vi.fn((name) => (name === 'post_adhesion_checkout_payment' ? Promise.reject(new Error('boom')) : Promise.resolve({ data: null, error: null })));
    const result = await handlePaymentSettlement({ supabaseAdmin: db, mpFetch: vi.fn().mockResolvedValue(approvedPayment) }, { paymentId: '910' });
    expect(result.outcome).toBe('ledger_post_failed');
    expect(auditCall(db)).toMatchObject({ p_resolution_state: 'pending' });
  });

  it('a business refusal from the ledger (e.g. no_plan) is escalated to an admin, not retried forever', async () => {
    const db = ledgerStub(APPROVED_ROW, { data: { posted: false, reason: 'no_plan', invoice_id: null }, error: null });
    const result = await handlePaymentSettlement({ supabaseAdmin: db, mpFetch: vi.fn().mockResolvedValue(approvedPayment) }, { paymentId: '910' });
    expect(result).toMatchObject({ outcome: 'ledger_not_posted', ledger: 'no_plan' });
    expect(auditCall(db)).toMatchObject({ p_outcome: 'ledger_not_posted', p_resolution_state: 'needs_admin' });
  });

  it('classifyPaymentSettlementOutcome: ledger_post_failed retries, ledger_not_posted needs an admin', () => {
    expect(classifyPaymentSettlementOutcome({ outcome: 'ledger_post_failed' })).toBe('still_pending');
    expect(classifyPaymentSettlementOutcome({ outcome: 'ledger_not_posted' })).toBe('needs_admin');
    expect(classifyPaymentSettlementOutcome({ outcome: 'adhesion_paid' })).toBe('resolved');
  });

  it('routes the payment topic through the adhesion branch', async () => {
    const db = adhesionStub({ id: 'adh-1', payment_status: 'pending', mp_payment_id: null });
    const mpFetch = vi.fn().mockResolvedValue({ id: 906, status: 'approved', transaction_amount: 5, external_reference: REF });
    const result = await routeWebhookNotification({ supabaseAdmin: db, mpFetch }, { topic: 'payment', dataId: '906' });
    expect(result).toEqual({ status: 200, body: { outcome: 'adhesion_paid' } });
  });
});

describe('handleSubscriptionEvent', () => {
  it('acks without any RPC call when deriveSubscriptionEventKey returns null (unmodelled status)', async () => {
    const supabaseAdmin = createSupabaseStub();
    const result = await handleSubscriptionEvent(
      { supabaseAdmin },
      { resource: { id: 'preap-9', status: 'pending' }, kind: 'preapproval' }
    );

    expect(result).toMatchObject({ outcome: 'ignored' });
    expect(supabaseAdmin.rpc).not.toHaveBeenCalled();
  });

  it('routes a preapproval authorized transition through record_mercadopago_subscription_event with no discount cutoff', async () => {
    const supabaseAdmin = createSupabaseStub({ rpcResult: { data: 'status_applied', error: null } });
    const resource = { id: 'preap-10', status: 'authorized', last_modified: '2026-03-15T12:00:00Z' };

    const result = await handleSubscriptionEvent({ supabaseAdmin }, { resource, kind: 'preapproval' });

    expect(supabaseAdmin.rpc).toHaveBeenCalledWith('record_mercadopago_subscription_event', {
      p_mp_preapproval_id: 'preap-10',
      p_event_type: 'subscription_preapproval_authorized',
      p_mp_resource_id: 'preap-10',
      p_new_status: 'authorized',
      p_occurred_at: '2026-03-15T12:00:00Z',
      p_discount_through_period: null,
    });
    expect(result).toEqual({ outcome: 'status_applied' });
  });

  it('supplies the current YYYY-MM as discount_through_period on a cancellation (D-E)', async () => {
    vi.setSystemTime(new Date('2026-06-20T00:00:00Z'));
    const supabaseAdmin = createSupabaseStub({ rpcResult: { data: 'status_applied', error: null } });
    const resource = { id: 'preap-11', status: 'cancelled', last_modified: '2026-06-20T00:00:00Z' };

    await handleSubscriptionEvent({ supabaseAdmin }, { resource, kind: 'preapproval' });

    expect(supabaseAdmin.rpc).toHaveBeenCalledWith(
      'record_mercadopago_subscription_event',
      expect.objectContaining({ p_new_status: 'cancelled', p_discount_through_period: '2026-06' })
    );
    vi.useRealTimers();
  });

  it('reads the preapproval id from the nested field for an authorized_payment resource', async () => {
    const supabaseAdmin = createSupabaseStub({ rpcResult: { data: 'status_applied', error: null } });
    const resource = { id: 'ap-20', status: 'processed', preapproval_id: 'preap-12', last_modified: '2026-03-15T13:00:00Z' };

    await handleSubscriptionEvent({ supabaseAdmin }, { resource, kind: 'authorized_payment' });

    expect(supabaseAdmin.rpc).toHaveBeenCalledWith('record_mercadopago_subscription_event', {
      p_mp_preapproval_id: 'preap-12',
      p_event_type: 'subscription_authorized_payment_processed',
      p_mp_resource_id: 'ap-20',
      p_new_status: 'authorized',
      p_occurred_at: '2026-03-15T13:00:00Z',
      p_discount_through_period: null,
    });
  });

  it('surfaces an RPC error without throwing', async () => {
    const supabaseAdmin = createSupabaseStub({ rpcResult: { data: null, error: { message: 'connection reset' } } });
    const resource = { id: 'preap-13', status: 'authorized', last_modified: '2026-03-15T12:00:00Z' };

    const result = await handleSubscriptionEvent({ supabaseAdmin }, { resource, kind: 'preapproval' });

    expect(result).toEqual({ outcome: 'rpc_error', error: 'connection reset' });
  });
});

describe('routeWebhookNotification', () => {
  /** Dispatches a canned response (or throws) per re-fetch path, so a single
   * test can cover a multi-hop chain (e.g. authorized_payments -> nested
   * payment) with distinct responses for each call. */
  function createMpFetchStub(responses) {
    return vi.fn(async (path) => {
      if (!Object.prototype.hasOwnProperty.call(responses, path)) {
        throw new Error(`Unexpected mpFetch path in test: ${path}`);
      }
      const entry = responses[path];
      if (entry instanceof Error) throw entry;
      return entry;
    });
  }

  it('routes a payment topic straight into handlePaymentSettlement with the raw data.id, no preapprovalId', async () => {
    const mpFetch = createMpFetchStub({
      '/v1/payments/pay-100': { id: 'pay-100', status: 'pending' },
    });
    const supabaseAdmin = createSupabaseStub();

    const result = await routeWebhookNotification({ supabaseAdmin, mpFetch }, { topic: 'payment', dataId: 'pay-100' });

    expect(result).toEqual({ status: 200, body: { outcome: 'not_approved' } });
  });

  it('re-fetches /authorized_payments/{id} for subscription_authorized_payment, settles the ledger THEN records the authorized transition, in that order (D-C)', async () => {
    const callOrder = [];
    const mpFetch = vi.fn(async (path) => {
      callOrder.push(path);
      if (path === '/authorized_payments/ap-1') {
        return { id: 'ap-1', status: 'processed', preapproval_id: 'preap-1', payment: { id: 'pay-1' } };
      }
      if (path === '/v1/payments/pay-1') {
        return { id: 'pay-1', status: 'pending' };
      }
      throw new Error(`Unexpected path: ${path}`);
    });
    const supabaseAdmin = createSupabaseStub({ rpcResult: { data: 'status_applied', error: null } });

    const result = await routeWebhookNotification(
      { supabaseAdmin, mpFetch },
      { topic: 'subscription_authorized_payment', dataId: 'ap-1' }
    );

    expect(callOrder).toEqual(['/authorized_payments/ap-1', '/v1/payments/pay-1']);
    expect(result).toEqual({ status: 200, body: { outcome: 'not_approved', lifecycleOutcome: 'status_applied' } });
    // The lifecycle write must carry the preapproval_id read from the
    // re-fetched authorized_payment, not a value invented by the router.
    expect(supabaseAdmin.rpc).toHaveBeenCalledWith(
      'record_mercadopago_subscription_event',
      expect.objectContaining({ p_mp_preapproval_id: 'preap-1', p_new_status: 'authorized' })
    );
  });

  it('routes a rejected authorized_payment straight to the lifecycle transition, never touching the ledger', async () => {
    const mpFetch = createMpFetchStub({
      '/authorized_payments/ap-2': { id: 'ap-2', status: 'rejected', preapproval_id: 'preap-2' },
    });
    const supabaseAdmin = createSupabaseStub({ rpcResult: { data: 'status_applied', error: null } });

    const result = await routeWebhookNotification(
      { supabaseAdmin, mpFetch },
      { topic: 'subscription_authorized_payment', dataId: 'ap-2' }
    );

    expect(result).toEqual({ status: 200, body: { outcome: 'status_applied' } });
    expect(supabaseAdmin.rpc).not.toHaveBeenCalledWith('post_payment_movement_from_webhook', expect.anything());
    expect(supabaseAdmin.rpc).toHaveBeenCalledWith(
      'record_mercadopago_subscription_event',
      expect.objectContaining({ p_new_status: 'payment_failed' })
    );
  });

  it('records a processed authorized_payment with a rejected payment as payment_failed, never posting to the ledger', async () => {
    const mpFetch = createMpFetchStub({
      '/authorized_payments/ap-2r': {
        id: 'ap-2r', status: 'processed', preapproval_id: 'preap-2r',
        last_modified: '2026-10-10T12:00:00Z', payment: { id: 'pay-2r', status: 'rejected' },
      },
      '/v1/payments/pay-2r': { id: 'pay-2r', status: 'rejected' },
    });
    const supabaseAdmin = createSupabaseStub({ rpcResult: { data: 'status_applied', error: null } });

    const result = await routeWebhookNotification(
      { supabaseAdmin, mpFetch },
      { topic: 'subscription_authorized_payment', dataId: 'ap-2r' }
    );

    expect(result).toEqual({ status: 200, body: { outcome: 'not_approved', lifecycleOutcome: 'status_applied' } });
    expect(supabaseAdmin.rpc).not.toHaveBeenCalledWith('post_payment_movement_from_webhook', expect.anything());
    // The RPC sets last_failure_at = p_occurred_at and increments failure_count for payment_failed.
    expect(supabaseAdmin.rpc).toHaveBeenCalledWith('record_mercadopago_subscription_event', expect.objectContaining({
      p_mp_preapproval_id: 'preap-2r',
      p_event_type: 'subscription_authorized_payment_rejected',
      p_mp_resource_id: 'ap-2r',
      p_new_status: 'payment_failed',
      p_occurred_at: '2026-10-10T12:00:00Z',
    }));
  });

  it('records a recycling authorized_payment (MP retrying a failed debit) as payment_failed', async () => {
    const mpFetch = createMpFetchStub({
      '/authorized_payments/ap-rc': {
        id: 'ap-rc',
        status: 'recycling',
        preapproval_id: 'preap-rc',
        last_modified: '2026-11-10T12:00:00Z',
        payment: { status: 'rejected', status_detail: 'insufficient_amount' },
      },
    });
    const supabaseAdmin = createSupabaseStub();

    await routeWebhookNotification(
      { supabaseAdmin, mpFetch },
      { topic: 'subscription_authorized_payment', dataId: 'ap-rc' }
    );

    expect(supabaseAdmin.rpc).toHaveBeenCalledWith('record_mercadopago_subscription_event', expect.objectContaining({
      p_mp_preapproval_id: 'preap-rc',
      p_event_type: 'subscription_authorized_payment_rejected',
      p_mp_resource_id: 'ap-rc',
      p_new_status: 'payment_failed',
      p_occurred_at: '2026-11-10T12:00:00Z',
    }));
  });

  it('acks a scheduled authorized_payment without any RPC call', async () => {
    const mpFetch = createMpFetchStub({
      '/authorized_payments/ap-3': { id: 'ap-3', status: 'scheduled', preapproval_id: 'preap-3' },
    });
    const supabaseAdmin = createSupabaseStub();

    const result = await routeWebhookNotification(
      { supabaseAdmin, mpFetch },
      { topic: 'subscription_authorized_payment', dataId: 'ap-3' }
    );

    expect(result).toEqual({ status: 200, body: { outcome: 'ignored' } });
    expect(supabaseAdmin.rpc).not.toHaveBeenCalled();
  });

  it('acks without settling when a processed authorized_payment is missing the nested payment.id', async () => {
    const mpFetch = createMpFetchStub({
      '/authorized_payments/ap-4': { id: 'ap-4', status: 'processed', preapproval_id: 'preap-4' },
    });
    const supabaseAdmin = createSupabaseStub();

    const result = await routeWebhookNotification(
      { supabaseAdmin, mpFetch },
      { topic: 'subscription_authorized_payment', dataId: 'ap-4' }
    );

    expect(result).toEqual({ status: 200, body: { outcome: 'ignored', reason: 'missing_nested_payment_id' } });
    expect(supabaseAdmin.rpc).not.toHaveBeenCalled();
  });

  it('returns 502 without any DB access when the authorized_payments re-fetch fails', async () => {
    const mpFetch = createMpFetchStub({ '/authorized_payments/ap-5': new Error('MP timeout') });
    const supabaseAdmin = createSupabaseStub();

    const result = await routeWebhookNotification(
      { supabaseAdmin, mpFetch },
      { topic: 'subscription_authorized_payment', dataId: 'ap-5' }
    );

    expect(result.status).toBe(502);
    expect(supabaseAdmin.rpc).not.toHaveBeenCalled();
  });

  it('re-fetches /preapproval/{id} for subscription_preapproval and routes the lifecycle transition', async () => {
    const mpFetch = createMpFetchStub({
      '/preapproval/preap-6': { id: 'preap-6', status: 'authorized', last_modified: '2026-03-15T12:00:00Z' },
    });
    const supabaseAdmin = createSupabaseStub({ rpcResult: { data: 'status_applied', error: null } });

    const result = await routeWebhookNotification(
      { supabaseAdmin, mpFetch },
      { topic: 'subscription_preapproval', dataId: 'preap-6' }
    );

    expect(result).toEqual({ status: 200, body: { outcome: 'status_applied' } });
    expect(supabaseAdmin.rpc).toHaveBeenCalledWith(
      'record_mercadopago_subscription_event',
      expect.objectContaining({ p_mp_preapproval_id: 'preap-6', p_event_type: 'subscription_preapproval_authorized' })
    );
  });

  it('returns 502 without any DB access when the preapproval re-fetch fails', async () => {
    const mpFetch = createMpFetchStub({ '/preapproval/preap-7': new Error('MP 500') });
    const supabaseAdmin = createSupabaseStub();

    const result = await routeWebhookNotification(
      { supabaseAdmin, mpFetch },
      { topic: 'subscription_preapproval', dataId: 'preap-7' }
    );

    expect(result.status).toBe(502);
    expect(supabaseAdmin.rpc).not.toHaveBeenCalled();
  });

  it('acks an unrecognized topic without any re-fetch or DB access (D-C "other" row)', async () => {
    const mpFetch = vi.fn();
    const supabaseAdmin = createSupabaseStub();

    const result = await routeWebhookNotification(
      { supabaseAdmin, mpFetch },
      { topic: 'some_future_topic', dataId: 'x-1' }
    );

    expect(result).toEqual({ status: 200, body: { outcome: 'ignored', reason: 'unrecognized_topic' } });
    expect(mpFetch).not.toHaveBeenCalled();
    expect(supabaseAdmin.rpc).not.toHaveBeenCalled();
  });
});

// ── runDeferredReconciliation ─────────────────────────────────────────────

/**
 * A small in-memory fixture DB, richer than `createSupabaseStub` above:
 * `runDeferredReconciliation`'s four passes issue `.is()`/`.not()`/`.or()`/
 * `.lt()`/`.order()`/`.limit()`/`.update()` queries this repo's other tests
 * never needed. Each `.from(table)` call returns a fresh chainable builder
 * over a SHARED, mutable fixture array (so `.update()` side effects are
 * observable across the rest of one test), and the builder itself is
 * `await`-able (implements `.then()`) to match real supabase-js query
 * builders, since production code does `const { data } = await query`
 * without always calling `.maybeSingle()`.
 */
function createReconciliationStub({ tables = {}, rpcHandler } = {}) {
  function sortByCol(rows, col, ascending) {
    const sorted = [...rows].sort((a, b) => (a[col] > b[col] ? 1 : a[col] < b[col] ? -1 : 0));
    return ascending === false ? sorted.reverse() : sorted;
  }

  function evalOrClause(row, clause) {
    const match = /^([a-zA-Z_]+)\.(ilike|eq)\.(.*)$/.exec(clause);
    if (!match) return false;
    const [, col, op, rawVal] = match;
    if (op === 'eq') return row[col] !== undefined && row[col] !== null && String(row[col]) === rawVal;
    // Only a trailing '%' wildcard is supported — the only shape this module ever emits.
    const pattern = rawVal.endsWith('%') ? rawVal.slice(0, -1) : rawVal;
    return typeof row[col] === 'string' && row[col].startsWith(pattern);
  }

  function makeBuilder(tableName) {
    const rows = tables[tableName] || (tables[tableName] = []);
    let predicate = () => true;
    let orderCol = null;
    let orderAscending = true;
    let limitN = null;

    const addPredicate = (fn) => {
      const prev = predicate;
      predicate = (row) => prev(row) && fn(row);
    };

    const materialize = () => {
      let result = rows.filter(predicate);
      if (orderCol) result = sortByCol(result, orderCol, orderAscending);
      if (limitN != null) result = result.slice(0, limitN);
      return result;
    };

    const builder = {
      select: () => builder,
      eq: (col, val) => { addPredicate((row) => row[col] === val); return builder; },
      is: (col, val) => {
        addPredicate((row) => (val === null ? row[col] === null || row[col] === undefined : row[col] === val));
        return builder;
      },
      not: (col, op, val) => {
        if (op === 'is' && val === null) addPredicate((row) => row[col] !== null && row[col] !== undefined);
        return builder;
      },
      lt: (col, val) => { addPredicate((row) => row[col] < val); return builder; },
      or: (expr) => {
        const clauses = expr.split(',');
        addPredicate((row) => clauses.some((clause) => evalOrClause(row, clause)));
        return builder;
      },
      order: (col, opts) => { orderCol = col; orderAscending = opts?.ascending !== false; return builder; },
      limit: (n) => { limitN = n; return builder; },
      maybeSingle: async () => {
        const result = materialize();
        return { data: result[0] || null, error: null };
      },
      update: (patch) => ({
        eq: async (col, val) => {
          const targets = rows.filter((row) => predicate(row) && row[col] === val);
          targets.forEach((row) => Object.assign(row, patch));
          return { data: targets, error: null };
        },
      }),
      insert: async (row) => { rows.push(row); return { data: row, error: null }; },
      then: (resolve) => resolve({ data: materialize(), error: null }),
    };
    return builder;
  }

  const from = (tableName) => makeBuilder(tableName);
  const rpc = vi.fn(async (name, args) => (rpcHandler ? rpcHandler(name, args) : { data: null, error: null }));
  return { from, rpc, tables };
}

describe('runDeferredReconciliation', () => {
  it('returns an all-zero summary with the documented shape when there is nothing to do', async () => {
    const supabaseAdmin = createReconciliationStub({ tables: {} });
    const mpFetch = vi.fn();

    const summary = await runDeferredReconciliation({ supabaseAdmin, mpFetch }, {});

    expect(summary).toEqual({
      resolved: 0,
      stillPending: 0,
      needsAdmin: 0,
      fetchFailures: 0,
      linked: 0,
      cancelledAtMp: 0,
      reservationsReleased: 0,
      chargesRecovered: 0,
    });
    expect(mpFetch).not.toHaveBeenCalled();
  });

  describe('Pass A — resolves deferred mercadopago_events', () => {
    it('resolves a payment-topic deferral by re-entering handlePaymentSettlement, using detail as the preapproval hint (R1/R3)', async () => {
      const tables = {
        mercadopago_events: [
          { id: 'evt-1', event_type: 'payment', mp_resource_id: 'pay-500', outcome: 'no_open_invoice', detail: '0123456789abcdef0123456789abcdef', resolution_state: 'pending', attempt_count: 1, created_at: '2026-07-01T00:00:00Z' },
        ],
        affiliate_payment_subscriptions: [
          { id: 'sub-500', profile_id: 'prof-1', mp_preapproval_id: '0123456789abcdef0123456789abcdef', status: 'authorized' },
        ],
        invoices: [
          { id: 'inv-1', entity_type: 'affiliate', entity_id: 'prof-1', status: 'issued', period: '2026-07', total_amount: 1000 },
        ],
      };
      const mpFetch = vi.fn(async (path) => {
        if (path === '/v1/payments/pay-500') {
          return { id: 'pay-500', status: 'approved', transaction_amount: 1000, external_reference: null, date_approved: '2026-07-05T00:00:00Z' };
        }
        throw new Error(`Unexpected path: ${path}`);
      });
      const rpcHandler = (name) => {
        if (name === 'post_payment_movement_from_webhook') {
          return { data: { posted: true, movement_id: 'mv-1', invoice_id: 'inv-1', invoice_status: 'paid', coverage_extended: true, deferred_reason: null }, error: null };
        }
        if (name === 'record_mercadopago_payment_audit_event') return { data: null, error: null };
        if (name === 'mark_mercadopago_event_resolution') return { data: true, error: null };
        throw new Error(`Unexpected RPC: ${name}`);
      };
      const supabaseAdmin = createReconciliationStub({ tables, rpcHandler });

      const summary = await runDeferredReconciliation({ supabaseAdmin, mpFetch }, {});

      expect(summary.resolved).toBe(1);
      expect(summary.stillPending).toBe(0);
      expect(supabaseAdmin.rpc).toHaveBeenCalledWith('mark_mercadopago_event_resolution', {
        p_event_id: 'evt-1',
        p_resolution_state: 'resolved',
        p_outcome: 'posted',
        p_resolved_by_ref: 'payment:mercadopago:pay-500',
      });
    });

    it('keeps a still-blocked payment deferral pending and rewrites its outcome to the current blocking reason (R3)', async () => {
      const tables = {
        mercadopago_events: [
          { id: 'evt-2', event_type: 'payment', mp_resource_id: 'pay-501', outcome: 'subscription_not_linked', detail: 'preap-501', resolution_state: 'pending', attempt_count: 0, created_at: '2026-07-01T00:00:00Z' },
        ],
        affiliate_payment_subscriptions: [
          { id: 'sub-501', profile_id: 'prof-2', mp_preapproval_id: 'preap-501', status: 'authorized' },
        ],
        invoices: [], // no open invoice yet — this is exactly the R3 "linked but still no invoice" case
      };
      const mpFetch = vi.fn(async (path) => {
        if (path === '/v1/payments/pay-501') {
          return { id: 'pay-501', status: 'approved', transaction_amount: 1000, external_reference: null, date_approved: '2026-07-05T00:00:00Z' };
        }
        throw new Error(`Unexpected path: ${path}`);
      });
      const rpcHandler = (name) => {
        // The invoice cannot be issued either (e.g. the profile has no plan), so the payment stays blocked.
        if (name === 'issue_debito_period_invoice') return { data: { issued: false, reason: 'no_plan', invoice_id: null }, error: null };
        if (name === 'record_mercadopago_payment_audit_event') return { data: null, error: null };
        if (name === 'mark_mercadopago_event_resolution') return { data: true, error: null };
        throw new Error(`Unexpected RPC: ${name}`);
      };
      const supabaseAdmin = createReconciliationStub({ tables, rpcHandler });

      const summary = await runDeferredReconciliation({ supabaseAdmin, mpFetch }, {});

      expect(summary.stillPending).toBe(1);
      expect(summary.resolved).toBe(0);
      expect(supabaseAdmin.rpc).toHaveBeenCalledWith('mark_mercadopago_event_resolution', {
        p_event_id: 'evt-2',
        p_resolution_state: 'pending',
        p_outcome: 'no_open_invoice',
        p_resolved_by_ref: null,
      });
    });

    it('resolves a subscription-flavoured deferral by stripping the audit suffix and re-fetching the bare resource id (R2)', async () => {
      const tables = {
        mercadopago_events: [
          { id: 'evt-3', event_type: 'subscription_authorized_payment_processed', mp_resource_id: 'ap-700:unlinked', outcome: 'subscription_not_linked', detail: 'preap-700', resolution_state: 'pending', attempt_count: 0, created_at: '2026-07-01T00:00:00Z' },
        ],
      };
      const mpFetch = vi.fn(async (path) => {
        if (path === '/authorized_payments/ap-700') {
          return { id: 'ap-700', status: 'processed', preapproval_id: 'preap-700', payment: { id: 'pay-700' }, last_modified: '2026-07-05T00:00:00Z' };
        }
        throw new Error(`Unexpected path: ${path}`);
      });
      const rpcHandler = (name) => {
        if (name === 'record_mercadopago_subscription_event') return { data: 'status_applied', error: null };
        if (name === 'mark_mercadopago_event_resolution') return { data: true, error: null };
        throw new Error(`Unexpected RPC: ${name}`);
      };
      const supabaseAdmin = createReconciliationStub({ tables, rpcHandler });

      const summary = await runDeferredReconciliation({ supabaseAdmin, mpFetch }, {});

      expect(mpFetch).toHaveBeenCalledWith('/authorized_payments/ap-700');
      expect(summary.resolved).toBe(1);
      expect(supabaseAdmin.rpc).toHaveBeenCalledWith('mark_mercadopago_event_resolution', {
        p_event_id: 'evt-3',
        p_resolution_state: 'resolved',
        p_outcome: 'status_applied',
        p_resolved_by_ref: 'subscription_authorized_payment_processed:ap-700',
      });
    });

    it('escalates occurred_at_unresolved to needs_admin on first sight (R23 — a re-fetch will never populate a missing field)', async () => {
      const tables = {
        mercadopago_events: [
          { id: 'evt-4', event_type: 'subscription_preapproval_authorized', mp_resource_id: 'preap-800', outcome: 'status_applied', detail: null, resolution_state: 'pending', attempt_count: 2, created_at: '2026-07-01T00:00:00Z' },
        ],
      };
      const mpFetch = vi.fn(async () => ({ id: 'preap-800', status: 'authorized' })); // no last_modified/date_created -> resolveOccurredAt -> null
      const rpcHandler = (name) => {
        if (name === 'record_mercadopago_subscription_event') return { data: 'occurred_at_unresolved', error: null };
        if (name === 'mark_mercadopago_event_resolution') return { data: true, error: null };
        throw new Error(`Unexpected RPC: ${name}`);
      };
      const supabaseAdmin = createReconciliationStub({ tables, rpcHandler });

      const summary = await runDeferredReconciliation({ supabaseAdmin, mpFetch }, {});

      expect(summary.needsAdmin).toBe(1);
      expect(supabaseAdmin.rpc).toHaveBeenCalledWith('mark_mercadopago_event_resolution', {
        p_event_id: 'evt-4',
        p_resolution_state: 'needs_admin',
        p_outcome: 'occurred_at_unresolved',
        p_resolved_by_ref: null,
      });
    });

    it('escalates a permanently-blocked deferral to needs_admin once attempt_count reaches the ceiling (R24)', async () => {
      const tables = {
        mercadopago_events: [
          { id: 'evt-5', event_type: 'payment', mp_resource_id: 'pay-502', outcome: 'no_open_invoice', detail: 'preap-502', resolution_state: 'pending', attempt_count: 11, created_at: '2026-07-01T00:00:00Z' },
        ],
        affiliate_payment_subscriptions: [
          { id: 'sub-502', profile_id: 'prof-3', mp_preapproval_id: 'preap-502', status: 'authorized' },
        ],
        invoices: [],
      };
      const mpFetch = vi.fn(async () => ({ id: 'pay-502', status: 'approved', transaction_amount: 1000, external_reference: null, date_approved: '2026-07-05T00:00:00Z' }));
      const rpcHandler = (name) => {
        if (name === 'record_mercadopago_payment_audit_event') return { data: null, error: null };
        if (name === 'mark_mercadopago_event_resolution') return { data: true, error: null };
        throw new Error(`Unexpected RPC: ${name}`);
      };
      const supabaseAdmin = createReconciliationStub({ tables, rpcHandler });

      const summary = await runDeferredReconciliation({ supabaseAdmin, mpFetch }, {});

      expect(summary.needsAdmin).toBe(1);
      expect(summary.stillPending).toBe(0);
      expect(supabaseAdmin.rpc).toHaveBeenCalledWith('mark_mercadopago_event_resolution', expect.objectContaining({
        p_event_id: 'evt-5',
        p_resolution_state: 'needs_admin',
      }));
    });

    it('counts a transport failure as a fetch failure, not a blocked deferral, and never aborts the rest of the pass (R24)', async () => {
      const tables = {
        mercadopago_events: [
          { id: 'evt-6', event_type: 'subscription_preapproval_authorized', mp_resource_id: 'preap-900', outcome: 'status_applied', detail: null, resolution_state: 'pending', attempt_count: 0, created_at: '2026-07-01T00:00:00Z' },
          { id: 'evt-7', event_type: 'subscription_preapproval_authorized', mp_resource_id: 'preap-901', outcome: 'status_applied', detail: null, resolution_state: 'pending', attempt_count: 0, created_at: '2026-07-02T00:00:00Z' },
        ],
      };
      const mpFetch = vi.fn(async (path) => {
        if (path === '/preapproval/preap-900') throw new Error('MP timeout');
        if (path === '/preapproval/preap-901') return { id: 'preap-901', status: 'authorized', last_modified: '2026-07-05T00:00:00Z' };
        throw new Error(`Unexpected path: ${path}`);
      });
      const rpcHandler = (name) => {
        if (name === 'record_mercadopago_subscription_event') return { data: 'status_applied', error: null };
        if (name === 'mark_mercadopago_event_resolution') return { data: true, error: null };
        throw new Error(`Unexpected RPC: ${name}`);
      };
      const supabaseAdmin = createReconciliationStub({ tables, rpcHandler });

      const summary = await runDeferredReconciliation({ supabaseAdmin, mpFetch }, {});

      expect(summary.fetchFailures).toBe(1);
      expect(summary.stillPending).toBe(0);
      expect(summary.resolved).toBe(1);
    });
  });

  describe('Pass B — link/orphan reconciliation', () => {
    it('back-fills profile_id once the adhesion is approved, then re-applies the CURRENT MP state (fact 9 / R7)', async () => {
      const tables = {
        affiliate_payment_subscriptions: [
          { id: 'sub-1', profile_id: null, adhesion_request_id: 'adh-1', mp_preapproval_id: 'preap-800', status: 'pending', created_at: '2026-06-01T00:00:00Z' },
        ],
        adhesion_requests: [
          { id: 'adh-1', status: 'approved', approved_profile_id: 'prof-9', created_at: '2026-06-01T00:00:00Z' },
        ],
      };
      const mpFetch = vi.fn(async (path) => {
        if (path === '/preapproval/preap-800') return { id: 'preap-800', status: 'authorized', last_modified: '2026-06-02T00:00:00Z' };
        throw new Error(`Unexpected path: ${path}`);
      });
      const rpcHandler = (name) => {
        if (name === 'record_mercadopago_subscription_event') return { data: 'status_applied', error: null };
        throw new Error(`Unexpected RPC: ${name}`);
      };
      const supabaseAdmin = createReconciliationStub({ tables, rpcHandler });

      const summary = await runDeferredReconciliation({ supabaseAdmin, mpFetch }, {});

      expect(summary.linked).toBe(1);
      expect(tables.affiliate_payment_subscriptions[0].profile_id).toBe('prof-9');
      expect(supabaseAdmin.rpc).toHaveBeenCalledWith('record_mercadopago_subscription_event', expect.objectContaining({
        p_mp_preapproval_id: 'preap-800',
        p_new_status: 'authorized',
      }));
    });

    it('cancels the preapproval at MP and escalates related deferrals when the adhesion was rejected instead (R6)', async () => {
      const tables = {
        affiliate_payment_subscriptions: [
          { id: 'sub-2', profile_id: null, adhesion_request_id: 'adh-2', mp_preapproval_id: 'preap-900', status: 'pending', created_at: '2026-06-01T00:00:00Z' },
        ],
        adhesion_requests: [
          { id: 'adh-2', status: 'rejected', approved_profile_id: null, created_at: '2026-06-01T00:00:00Z' },
        ],
        mercadopago_events: [
          { id: 'evt-linked', event_type: 'subscription_preapproval_authorized', mp_resource_id: 'preap-900:unlinked', outcome: 'subscription_not_linked', detail: null, resolution_state: 'pending', attempt_count: 0, created_at: '2026-06-01T00:00:00Z' },
          { id: 'evt-payment', event_type: 'payment', mp_resource_id: 'pay-999', outcome: 'no_open_invoice', detail: 'preap-900', resolution_state: 'pending', attempt_count: 0, created_at: '2026-06-01T00:00:00Z' },
        ],
      };
      const mpFetch = vi.fn(async (path, init) => {
        if (path === '/preapproval/preap-900' && init?.method === 'PUT') {
          return { id: 'preap-900', status: 'cancelled', last_modified: '2026-06-03T00:00:00Z' };
        }
        throw new Error(`Unexpected call: ${path} ${JSON.stringify(init)}`);
      });
      const rpcHandler = (name) => {
        if (name === 'record_mercadopago_subscription_event') return { data: 'status_applied', error: null };
        if (name === 'mark_mercadopago_event_resolution') return { data: true, error: null };
        throw new Error(`Unexpected RPC: ${name}`);
      };
      const supabaseAdmin = createReconciliationStub({ tables, rpcHandler });

      // Scoped to this one preapproval so Pass A's own query only ever sees
      // the two rows genuinely correlated to it (the same best-effort
      // ilike/detail correlation Pass B itself uses), keeping this test
      // focused on Pass B's own escalation behaviour.
      const summary = await runDeferredReconciliation({ supabaseAdmin, mpFetch }, { preapprovalId: 'preap-900' });

      expect(summary.cancelledAtMp).toBe(1);
      expect(summary.needsAdmin).toBe(2);
      expect(supabaseAdmin.rpc).toHaveBeenCalledWith('mark_mercadopago_event_resolution', {
        p_event_id: 'evt-linked',
        p_resolution_state: 'needs_admin',
        p_outcome: 'adhesion_rejected',
      });
      expect(supabaseAdmin.rpc).toHaveBeenCalledWith('mark_mercadopago_event_resolution', {
        p_event_id: 'evt-payment',
        p_resolution_state: 'needs_admin',
        p_outcome: 'adhesion_rejected',
      });
    });
  });

  describe('Pass C — recovers charges whose webhook never arrived', () => {
    it('lists the invoices through the documented /authorized_payments/search endpoint and replays a rejected one', async () => {
      // https://www.mercadopago.com.ar/developers/en/reference/online-payments/subscriptions/authorized-payment-search/get.md
      const tables = {
        affiliate_payment_subscriptions: [
          { id: 'sub-c1', profile_id: 'prof-c1', mp_preapproval_id: 'preap-c1', status: 'authorized' },
        ],
        mercadopago_events: [],
      };
      const mpFetch = vi.fn(async (path) => {
        if (path === '/authorized_payments/search?preapproval_id=preap-c1&offset=0&limit=10') {
          return {
            paging: { offset: 0, limit: 30, total: 2 },
            results: [
              { id: 'ap-c1', status: 'processed', preapproval_id: 'preap-c1', last_modified: '2026-10-10T12:00:00Z', payment: { id: 'pay-c1', status: 'rejected' } },
              { id: 'ap-c2', status: 'scheduled', preapproval_id: 'preap-c1' },
            ],
          };
        }
        if (path === '/v1/payments/pay-c1') return { id: 'pay-c1', status: 'rejected' };
        throw new Error(`Unexpected path: ${path}`);
      });
      const rpcHandler = (name) => {
        if (name === 'record_mercadopago_subscription_event') return { data: 'status_applied', error: null };
        if (name === 'record_mercadopago_payment_audit_event') return { data: null, error: null };
        throw new Error(`Unexpected RPC: ${name}`);
      };
      const supabaseAdmin = createReconciliationStub({ tables, rpcHandler });

      const summary = await runDeferredReconciliation({ supabaseAdmin, mpFetch }, {});

      expect(mpFetch).toHaveBeenCalledWith('/authorized_payments/search?preapproval_id=preap-c1&offset=0&limit=10');
      expect(summary.chargesRecovered).toBe(1);
      expect(supabaseAdmin.rpc).toHaveBeenCalledWith('record_mercadopago_subscription_event', expect.objectContaining({
        p_event_type: 'subscription_authorized_payment_rejected',
        p_mp_resource_id: 'ap-c1',
        p_new_status: 'payment_failed',
      }));
    });
  });

  describe('Pass C — incomplete search results', () => {
    it('re-fetches a processed invoice without payment status, so an existing processed row does not hide a rejection', async () => {
      const tables = {
        affiliate_payment_subscriptions: [
          { id: 'sub-c3', profile_id: 'prof-c3', mp_preapproval_id: 'preap-c3', status: 'authorized' },
        ],
        mercadopago_events: [
          { id: 'e-c3', event_type: 'subscription_authorized_payment_processed', mp_resource_id: 'ap-c3', created_at: '2020-01-01T00:00:00Z' },
        ],
      };
      const full = { id: 'ap-c3', status: 'processed', preapproval_id: 'preap-c3', last_modified: '2026-10-10T12:00:00Z', payment: { id: 'pay-c3', status: 'rejected' } };
      const mpFetch = vi.fn(async (path) => {
        if (path === '/authorized_payments/search?preapproval_id=preap-c3&offset=0&limit=10') {
          return { paging: { total: 1 }, results: [{ id: 'ap-c3', status: 'processed', payment: { id: 'pay-c3' } }] };
        }
        if (path === '/authorized_payments/ap-c3') return full;
        if (path === '/v1/payments/pay-c3') return { id: 'pay-c3', status: 'rejected' };
        throw new Error(`Unexpected path: ${path}`);
      });
      const rpcHandler = (name) => {
        if (name === 'record_mercadopago_subscription_event') return { data: 'status_applied', error: null };
        if (name === 'record_mercadopago_payment_audit_event') return { data: null, error: null };
        throw new Error(`Unexpected RPC: ${name}`);
      };
      const supabaseAdmin = createReconciliationStub({ tables, rpcHandler });

      await runDeferredReconciliation({ supabaseAdmin, mpFetch }, {});

      expect(mpFetch).toHaveBeenCalledWith('/authorized_payments/ap-c3');
      expect(supabaseAdmin.rpc).toHaveBeenCalledWith('record_mercadopago_subscription_event', expect.objectContaining({
        p_event_type: 'subscription_authorized_payment_rejected',
        p_new_status: 'payment_failed',
      }));
    });
  });

  describe('Pass D — release stale reservations', () => {
    it('releases only a reservation older than the 30-minute TTL, never a fresh one (R10/R21)', async () => {
      const oldTs = new Date(Date.now() - 40 * 60 * 1000).toISOString();
      const freshTs = new Date(Date.now() - 5 * 60 * 1000).toISOString();
      const tables = {
        affiliate_payment_subscriptions: [
          { id: 'res-old', profile_id: 'prof-x', mp_preapproval_id: null, status: 'pending', created_at: oldTs },
          { id: 'res-fresh', profile_id: 'prof-y', mp_preapproval_id: null, status: 'pending', created_at: freshTs },
        ],
      };
      const rpcHandler = (name, args) => {
        if (name === 'release_subscription_reservation') {
          return { data: args.p_reservation_id === 'res-old', error: null };
        }
        throw new Error(`Unexpected RPC: ${name}`);
      };
      const supabaseAdmin = createReconciliationStub({ tables, rpcHandler });
      const mpFetch = vi.fn();

      // Unscoped (global) sweep — Pass D never runs for a scoped call.
      const summary = await runDeferredReconciliation({ supabaseAdmin, mpFetch }, {});

      expect(summary.reservationsReleased).toBe(1);
      expect(supabaseAdmin.rpc).toHaveBeenCalledWith('release_subscription_reservation', { p_reservation_id: 'res-old' });
      expect(supabaseAdmin.rpc).not.toHaveBeenCalledWith('release_subscription_reservation', { p_reservation_id: 'res-fresh' });
    });

    it('is skipped entirely for a scoped (preapprovalId) sweep call, since a reservation has no preapproval id to scope to', async () => {
      const oldTs = new Date(Date.now() - 40 * 60 * 1000).toISOString();
      const tables = {
        affiliate_payment_subscriptions: [
          { id: 'res-old', profile_id: null, mp_preapproval_id: null, status: 'pending', created_at: oldTs },
        ],
      };
      const supabaseAdmin = createReconciliationStub({ tables, rpcHandler: () => ({ data: null, error: null }) });
      const mpFetch = vi.fn();

      const summary = await runDeferredReconciliation({ supabaseAdmin, mpFetch }, { preapprovalId: 'some-preapproval' });

      expect(summary.reservationsReleased).toBe(0);
      expect(supabaseAdmin.rpc).not.toHaveBeenCalledWith('release_subscription_reservation', expect.anything());
    });
  });
});

describe('searchAuthorizedPayments', () => {
  const url = (offset, limit) => `/authorized_payments/search?preapproval_id=pre-1&offset=${offset}&limit=${limit}`;

  it('pages the documented search endpoint until paging.total', async () => {
    const mpFetch = vi.fn(async (path) => {
      if (path === url(0, 2)) return { paging: { offset: 0, limit: 2, total: 3 }, results: [{ id: 'a' }, { id: 'b' }] };
      if (path === url(2, 2)) return { paging: { offset: 2, limit: 2, total: 3 }, results: [{ id: 'c' }] };
      throw new Error(`Unexpected path: ${path}`);
    });

    const items = await searchAuthorizedPayments(mpFetch, 'pre-1', { pageSize: 2 });

    expect(items.map((i) => i.id)).toEqual(['a', 'b', 'c']);
    expect(mpFetch).toHaveBeenCalledTimes(2);
  });

  // Verified against production on 2026-11-19: MP answers 400 "Invalid value for limit"
  // for any limit above 15, so the default page must stay at or below it.
  it('asks MP for pages of at most 15 by default', async () => {
    const mpFetch = vi.fn(async () => ({ paging: { total: 0 }, results: [] }));

    await searchAuthorizedPayments(mpFetch, 'pre-1');

    const limit = Number(/limit=(\d+)/.exec(mpFetch.mock.calls[0][0])[1]);
    expect(limit).toBeGreaterThan(0);
    expect(limit).toBeLessThanOrEqual(15);
  });

  it('stops at the page bound even if MP reports more', async () => {
    const mpFetch = vi.fn(async (path) => {
      const offset = Number(/offset=(\d+)/.exec(path)[1]);
      return { paging: { total: 1000 }, results: [{ id: `i${offset}` }, { id: `j${offset}` }] };
    });

    const items = await searchAuthorizedPayments(mpFetch, 'pre-1', { pageSize: 2, maxPages: 3 });

    expect(items).toHaveLength(6);
    expect(mpFetch).toHaveBeenCalledTimes(3);
  });
});

describe('handlePaymentSettlement: cash ticket attempt sync', () => {
  const REF = 'adhesion:adh-1:checkout';
  const syncCalls = (db) => db.rpc.mock.calls.filter(([name]) => name === 'sync_cash_payment_attempt_status');

  /** Stub with an adhesion_requests row; updates are accepted and ignored. */
  function stubWithAdhesion(rpcResults = {}) {
    const from = (table) => {
      const builder = {
        select: () => builder,
        eq: () => builder,
        update: () => builder,
        maybeSingle: async () => ({ data: table === 'adhesion_requests' ? { id: 'adh-1', payment_status: 'pending', mp_payment_id: null } : null, error: null }),
        then: (resolve, reject) => Promise.resolve({ data: null, error: null }).then(resolve, reject),
      };
      return builder;
    };
    const rpc = vi.fn((name) => Promise.resolve(Object.prototype.hasOwnProperty.call(rpcResults, name) ? rpcResults[name] : { data: null, error: null }));
    return { from, rpc };
  }

  it.each([
    [{ status: 'approved' }, 'approved'],
    [{ status: 'rejected' }, 'rejected'],
    [{ status: 'cancelled' }, 'cancelled'],
    [{ status: 'cancelled', status_detail: 'expired' }, 'expired'],
  ])('mirrors %j as %s on the cash attempt keyed by the MP payment id', async (mpFields, expected) => {
    const db = stubWithAdhesion();
    const mpFetch = vi.fn().mockResolvedValue({ id: 4242, transaction_amount: 10, external_reference: REF, ...mpFields });
    await handlePaymentSettlement({ supabaseAdmin: db, mpFetch }, { paymentId: '4242' });
    expect(syncCalls(db)).toEqual([['sync_cash_payment_attempt_status', { p_mp_payment_id: '4242', p_status: expected }]]);
  });

  it.each(['pending', 'in_process', 'refunded', 'charged_back', 'authorized'])('does not call the sync for %s', async (status) => {
    const db = stubWithAdhesion();
    const mpFetch = vi.fn().mockResolvedValue({ id: 4243, status, transaction_amount: 10, external_reference: REF });
    await handlePaymentSettlement({ supabaseAdmin: db, mpFetch }, { paymentId: '4243' });
    expect(syncCalls(db)).toHaveLength(0);
  });

  it('syncs before any branch (also non-adhesion payments)', async () => {
    const db = createSupabaseStub();
    const mpFetch = vi.fn().mockResolvedValue({ id: 4245, status: 'rejected' });
    const result = await handlePaymentSettlement({ supabaseAdmin: db, mpFetch }, { paymentId: '4245' });
    expect(result).toMatchObject({ outcome: 'not_approved', posted: false });
    expect(syncCalls(db)).toEqual([['sync_cash_payment_attempt_status', { p_mp_payment_id: '4245', p_status: 'rejected' }]]);
  });

  it('a failing sync (error result or throw) does not change the settlement result', async () => {
    const payment = { id: 4244, status: 'approved', transaction_amount: 10, external_reference: REF };
    const baseline = stubWithAdhesion();
    const expected = await handlePaymentSettlement({ supabaseAdmin: baseline, mpFetch: vi.fn().mockResolvedValue(payment) }, { paymentId: '4244' });
    expect(expected).toMatchObject({ outcome: 'adhesion_paid' });

    const erroring = stubWithAdhesion({ sync_cash_payment_attempt_status: { data: null, error: { message: 'sync down' } } });
    expect(await handlePaymentSettlement({ supabaseAdmin: erroring, mpFetch: vi.fn().mockResolvedValue(payment) }, { paymentId: '4244' })).toEqual(expected);

    const throwing = stubWithAdhesion();
    const orig = throwing.rpc.getMockImplementation();
    throwing.rpc.mockImplementation((name, args) => {
      if (name === 'sync_cash_payment_attempt_status') throw new Error('sync boom');
      return orig(name, args);
    });
    expect(await handlePaymentSettlement({ supabaseAdmin: throwing, mpFetch: vi.fn().mockResolvedValue(payment) }, { paymentId: '4244' })).toEqual(expected);
  });
});

describe('handlePaymentSettlement: cash payment without invoice (reference affiliate:<id>:period:<YYYY-MM>)', () => {
  const REF = 'affiliate:profile-9:period:2026-12';
  const approved = { id: 9001, status: 'approved', transaction_amount: 14999.5, external_reference: REF, date_approved: '2026-12-02T15:00:00Z' };
  const periodCalls = (db) => db.rpc.mock.calls.filter(([n]) => n === 'post_cash_period_payment');
  const auditArgs = (db) => db.rpc.mock.calls.filter(([n]) => n === 'record_mercadopago_payment_audit_event').map(([, a]) => a);
  const posted = { posted: true, movement_id: 'mv-9', invoice_id: 'inv-9', invoice_created: true, invoice_status: 'paid', coverage_extended: false, deferred_reason: null };
  // The period branch now verifies the cash attempt of the payment first, so
  // every stub provides it (equal amount by default) unless a test overrides it.
  const attemptRow = { amount: 14999.5, profile_id: 'profile-9', period: '2026-12', status: 'pending' };
  const stubWith = (result, attempt = { data: attemptRow, error: null }) => createSupabaseStub({
    tables: { cash_payment_attempts: { maybeSingle: async () => attempt } },
    rpcResults: { post_cash_period_payment: result, record_mercadopago_payment_audit_event: { data: null, error: null } },
  });

  it('posts an approved payment once with the exact args, audits it final and sends the receipt', async () => {
    const db = stubWith({ data: posted, error: null });
    const sendPaymentReceipt = vi.fn().mockResolvedValue({ sent: true });
    const result = await handlePaymentSettlement({ supabaseAdmin: db, mpFetch: vi.fn().mockResolvedValue(approved), sendPaymentReceipt }, { paymentId: '9001' });

    expect(periodCalls(db)).toEqual([['post_cash_period_payment', {
      p_profile_id: 'profile-9',
      p_period: '2026-12',
      p_amount: 14999.5,
      p_external_ref: 'payment:mercadopago:9001',
      p_source: 'mercadopago',
      p_occurred_at: '2026-12-02T15:00:00Z',
    }]]);
    expect(db.rpc.mock.calls.map(([n]) => n)).not.toContain('post_payment_movement_from_webhook');
    expect(result).toMatchObject({ outcome: 'posted', posted: true, invoice_id: 'inv-9', invoice_created: true });
    expect(auditArgs(db)).toEqual([expect.objectContaining({
      p_mp_resource_id: '9001', p_outcome: 'posted', p_resolution_state: 'final', p_invoice_id: 'inv-9', p_profile_id: 'profile-9', p_amount: 14999.5, p_detail: null,
    })]);
    expect(sendPaymentReceipt).toHaveBeenCalledWith({ movementId: 'mv-9' });
  });

  it('a redelivery (posted false, no deferral) is a duplicate: no receipt', async () => {
    const db = stubWith({ data: { ...posted, posted: false, movement_id: null, invoice_created: false }, error: null });
    const sendPaymentReceipt = vi.fn();
    const result = await handlePaymentSettlement({ supabaseAdmin: db, mpFetch: vi.fn().mockResolvedValue(approved), sendPaymentReceipt }, { paymentId: '9001' });
    expect(result).toMatchObject({ outcome: 'duplicate', posted: false });
    expect(sendPaymentReceipt).not.toHaveBeenCalled();
    expect(auditArgs(db)[0]).toMatchObject({ p_outcome: 'duplicate', p_resolution_state: 'final' });
  });

  it.each(['affiliate_cancelled', 'suspended', 'no_window'])('records the %s deferral for an admin and sends nothing', async (reason) => {
    const db = stubWith({ data: { posted: false, deferred_reason: reason, invoice_id: null, invoice_created: false }, error: null });
    const sendPaymentReceipt = vi.fn();
    const result = await handlePaymentSettlement({ supabaseAdmin: db, mpFetch: vi.fn().mockResolvedValue(approved), sendPaymentReceipt }, { paymentId: '9001' });
    expect(result).toMatchObject({ outcome: 'period_deferred', posted: false, deferred_reason: reason });
    expect(classifyPaymentSettlementOutcome(result)).toBe('needs_admin');
    expect(sendPaymentReceipt).not.toHaveBeenCalled();
    expect(auditArgs(db)).toEqual([expect.objectContaining({
      p_outcome: 'period_deferred', p_detail: reason, p_resolution_state: 'needs_admin', p_profile_id: 'profile-9', p_amount: 14999.5,
    })]);
  });

  it('records a webhook-RPC deferral of a posted payment (window_reset) as needs_admin', async () => {
    const db = stubWith({ data: { ...posted, deferred_reason: 'window_reset' }, error: null });
    const result = await handlePaymentSettlement({ supabaseAdmin: db, mpFetch: vi.fn().mockResolvedValue(approved) }, { paymentId: '9001' });
    expect(result).toMatchObject({ outcome: 'window_reset', posted: true });
    expect(auditArgs(db)[0]).toMatchObject({ p_outcome: 'window_reset', p_resolution_state: 'needs_admin' });
  });

  it.each([
    ['an RPC error', { data: null, error: { message: 'db down' } }],
    ['a thrown RPC', null],
  ])('%s does not throw: audited rpc_error pending and retried later', async (_label, result) => {
    const db = stubWith(result);
    if (!result) {
      const orig = db.rpc.getMockImplementation();
      db.rpc.mockImplementation((n, a) => { if (n === 'post_cash_period_payment') throw new Error('boom'); return orig(n, a); });
    }
    const out = await handlePaymentSettlement({ supabaseAdmin: db, mpFetch: vi.fn().mockResolvedValue(approved) }, { paymentId: '9001' });
    expect(out).toMatchObject({ outcome: 'rpc_error', posted: false });
    expect(classifyPaymentSettlementOutcome(out)).toBe('still_pending');
    expect(auditArgs(db)).toEqual([expect.objectContaining({ p_outcome: 'rpc_error', p_resolution_state: 'pending', p_profile_id: 'profile-9' })]);
  });

  describe('amount / attempt verification (fail closed)', () => {
    const run = (db, payment = approved) => handlePaymentSettlement({ supabaseAdmin: db, mpFetch: vi.fn().mockResolvedValue(payment) }, { paymentId: '9001' });

    it('an approved attempt (already synced) with equal amount posts once', async () => {
      const db = stubWith({ data: posted, error: null }, { data: { ...attemptRow, status: 'approved' }, error: null });
      expect(await run(db)).toMatchObject({ outcome: 'posted', posted: true });
      expect(periodCalls(db)).toHaveLength(1);
    });

    it('a higher paid amount still posts, with the paid amount', async () => {
      const db = stubWith({ data: posted, error: null });
      const result = await run(db, { ...approved, transaction_amount: 20000 });
      expect(result).toMatchObject({ outcome: 'posted', posted: true });
      expect(periodCalls(db)[0][1]).toMatchObject({ p_amount: 20000 });
    });

    it('float noise on an equal amount does not defer (compared in cents)', async () => {
      const db = stubWith({ data: posted, error: null }, { data: { ...attemptRow, amount: '14999.50' }, error: null });
      expect(await run(db, { ...approved, transaction_amount: 14999.499999999998 })).toMatchObject({ outcome: 'posted' });
    });

    it('a lower amount defers as amount_mismatch and never calls the RPC', async () => {
      const db = stubWith({ data: posted, error: null });
      const sendPaymentReceipt = vi.fn();
      const result = await handlePaymentSettlement({ supabaseAdmin: db, mpFetch: vi.fn().mockResolvedValue({ ...approved, transaction_amount: 100 }), sendPaymentReceipt }, { paymentId: '9001' });
      expect(result).toMatchObject({ outcome: 'period_deferred', posted: false, detail: 'amount_mismatch' });
      expect(classifyPaymentSettlementOutcome(result)).toBe('needs_admin');
      expect(periodCalls(db)).toHaveLength(0);
      expect(sendPaymentReceipt).not.toHaveBeenCalled();
      expect(auditArgs(db)).toEqual([expect.objectContaining({
        p_outcome: 'period_deferred', p_detail: 'amount_mismatch', p_resolution_state: 'needs_admin', p_profile_id: 'profile-9', p_amount: 100,
      })]);
    });

    it.each([
      ['no attempt row', { data: null, error: null }],
      ['an attempt of another profile', { data: { ...attemptRow, profile_id: 'other' }, error: null }],
      ['an attempt of another period', { data: { ...attemptRow, period: '2026-11' }, error: null }],
      ['a rejected attempt', { data: { ...attemptRow, status: 'rejected' }, error: null }],
    ])('%s defers as no_attempt and never calls the RPC', async (_l, attempt) => {
      const db = stubWith({ data: posted, error: null }, attempt);
      const result = await run(db);
      expect(result).toMatchObject({ outcome: 'period_deferred', posted: false, detail: 'no_attempt' });
      expect(classifyPaymentSettlementOutcome(result)).toBe('needs_admin');
      expect(periodCalls(db)).toHaveLength(0);
      expect(auditArgs(db)).toEqual([expect.objectContaining({ p_outcome: 'period_deferred', p_detail: 'no_attempt', p_resolution_state: 'needs_admin' })]);
    });

    it.each([
      ['a query error', async () => ({ data: null, error: { message: 'db down' } })],
      ['a thrown query', async () => { throw new Error('boom'); }],
    ])('%s is audited retryable, never throws and never posts', async (_l, maybeSingle) => {
      const db = createSupabaseStub({
        tables: { cash_payment_attempts: { maybeSingle } },
        rpcResults: { post_cash_period_payment: { data: posted, error: null }, record_mercadopago_payment_audit_event: { data: null, error: null } },
      });
      const result = await run(db);
      expect(result).toMatchObject({ outcome: 'rpc_error', posted: false });
      expect(classifyPaymentSettlementOutcome(result)).toBe('still_pending');
      expect(periodCalls(db)).toHaveLength(0);
      expect(auditArgs(db)).toEqual([expect.objectContaining({ p_outcome: 'rpc_error', p_resolution_state: 'pending', p_profile_id: 'profile-9' })]);
    });
  });

  it.each(['pending', 'in_process', 'rejected', 'cancelled'])('%s is only audited, never posted', async (status) => {
    const db = stubWith({ data: posted, error: null });
    const result = await handlePaymentSettlement({ supabaseAdmin: db, mpFetch: vi.fn().mockResolvedValue({ ...approved, status }) }, { paymentId: '9001' });
    expect(result).toMatchObject({ outcome: 'not_approved', posted: false });
    expect(periodCalls(db)).toHaveLength(0);
    expect(auditArgs(db)[0]).toMatchObject({ p_outcome: 'not_approved' });
  });

  it('a malformed period reference is not treated as a period payment (existing ref_mismatch path)', async () => {
    const db = stubWith({ data: posted, error: null });
    const result = await handlePaymentSettlement({ supabaseAdmin: db, mpFetch: vi.fn().mockResolvedValue({ ...approved, external_reference: 'affiliate:profile-9:period:2026-13' }) }, { paymentId: '9001' });
    expect(result).toMatchObject({ outcome: 'ref_mismatch', posted: false });
    expect(periodCalls(db)).toHaveLength(0);
  });

  it('preserves the invoice reference path: webhook RPC, never the period RPC', async () => {
    const invoice = { id: 'inv-1', entity_id: 'profile-1', entity_type: 'affiliate', status: 'issued' };
    const db = createSupabaseStub({
      tables: { invoices: { maybeSingle: async () => ({ data: invoice, error: null }) } },
      rpcResult: { data: { posted: true, movement_id: 'mv-1', invoice_id: 'inv-1', deferred_reason: null }, error: null },
    });
    const result = await handlePaymentSettlement({ supabaseAdmin: db, mpFetch: vi.fn().mockResolvedValue({ id: 5, status: 'approved', transaction_amount: 10, external_reference: 'affiliate:profile-1:invoice:inv-1', date_approved: '2026-03-15T10:00:00Z' }) }, { paymentId: '5' });
    expect(result).toMatchObject({ outcome: 'posted', posted: true });
    expect(periodCalls(db)).toHaveLength(0);
    expect(db.rpc.mock.calls.map(([n]) => n)).toContain('post_payment_movement_from_webhook');
  });
});

describe('handlePaymentSettlement: débito automático payments carrying the preapproval reference adhesion:<id>', () => {
  const REF = 'adhesion:adh-1';
  const approved = { id: 'pay-d1', status: 'approved', transaction_amount: 14999, external_reference: REF, date_approved: '2026-12-09T14:34:00Z' };
  const subscription = { profile_id: 'profile-d1', mp_preapproval_id: 'preap-d1' };
  const invoice = { id: 'inv-d1', entity_id: 'profile-d1', entity_type: 'affiliate', status: 'issued', total_amount: 14999 };
  const posted = { data: { posted: true, movement_id: 'mv-d1', invoice_id: 'inv-d1', invoice_status: 'paid', coverage_extended: true, deferred_reason: null }, error: null };
  const stubWith = ({ sub = subscription } = {}) =>
    createSupabaseStub({
      tables: {
        affiliate_payment_subscriptions: { maybeSingle: async () => ({ data: sub, error: null }) },
        invoices: { maybeSingle: async () => ({ data: invoice, error: null }) },
      },
      rpcResult: posted,
    });

  it('settles a payment-topic notification (no preapprovalId) by resolving the subscription from the adhesion reference', async () => {
    const supabaseAdmin = stubWith();
    const result = await handlePaymentSettlement({ supabaseAdmin, mpFetch: vi.fn().mockResolvedValue(approved) }, { paymentId: 'pay-d1' });

    expect(result).toMatchObject({ outcome: 'posted', posted: true });
    expect(supabaseAdmin.rpc).toHaveBeenCalledWith('post_payment_movement_from_webhook', expect.objectContaining({
      p_invoice_id: 'inv-d1',
      p_entity_id: 'profile-d1',
      p_amount: 14999,
      p_external_ref: 'payment:mercadopago:pay-d1',
    }));
  });

  it('settles an authorized_payment notification whose preapprovalId matches the adhesion subscription', async () => {
    const supabaseAdmin = stubWith();
    const result = await handlePaymentSettlement({ supabaseAdmin, mpFetch: vi.fn().mockResolvedValue(approved) }, { paymentId: 'pay-d1', preapprovalId: 'preap-d1' });

    expect(result).toMatchObject({ outcome: 'posted', posted: true });
  });

  it('refuses with ref_mismatch, never posting, when the notified preapproval is not the adhesion subscription', async () => {
    const supabaseAdmin = stubWith();
    const result = await handlePaymentSettlement({ supabaseAdmin, mpFetch: vi.fn().mockResolvedValue(approved) }, { paymentId: 'pay-d1', preapprovalId: 'preap-OTHER' });

    expect(result).toMatchObject({ outcome: 'ref_mismatch', posted: false });
    expect(supabaseAdmin.rpc).not.toHaveBeenCalledWith('post_payment_movement_from_webhook', expect.anything());
  });

  it('defers as subscription_not_linked (pending, not needs_admin) when no subscription exists for the adhesion yet', async () => {
    const supabaseAdmin = stubWith({ sub: null });
    const result = await handlePaymentSettlement({ supabaseAdmin, mpFetch: vi.fn().mockResolvedValue(approved) }, { paymentId: 'pay-d1' });

    expect(result).toMatchObject({ outcome: 'subscription_not_linked', posted: false });
    expect(supabaseAdmin.rpc).not.toHaveBeenCalledWith('post_payment_movement_from_webhook', expect.anything());
    expect(supabaseAdmin.rpc).toHaveBeenCalledWith('record_mercadopago_payment_audit_event', expect.objectContaining({ p_outcome: 'subscription_not_linked', p_resolution_state: 'pending' }));
  });

  it('reports rpc_error, never posting, when the adhesion subscription lookup fails', async () => {
    const supabaseAdmin = createSupabaseStub({
      tables: { affiliate_payment_subscriptions: { maybeSingle: async () => ({ data: null, error: { message: 'boom' } }) } },
      rpcResult: posted,
    });
    const result = await handlePaymentSettlement({ supabaseAdmin, mpFetch: vi.fn().mockResolvedValue(approved) }, { paymentId: 'pay-d1' });

    expect(result).toMatchObject({ outcome: 'rpc_error', posted: false });
    expect(supabaseAdmin.rpc).not.toHaveBeenCalledWith('post_payment_movement_from_webhook', expect.anything());
  });

  it('defers as subscription_not_linked when the adhesion subscription has no preapproval id yet (reserved enrollment)', async () => {
    const supabaseAdmin = stubWith({ sub: { profile_id: 'profile-d1', mp_preapproval_id: null } });
    const result = await handlePaymentSettlement({ supabaseAdmin, mpFetch: vi.fn().mockResolvedValue(approved) }, { paymentId: 'pay-d1' });

    expect(result).toMatchObject({ outcome: 'subscription_not_linked', posted: false });
    expect(supabaseAdmin.rpc).not.toHaveBeenCalledWith('post_payment_movement_from_webhook', expect.anything());
  });

  it('keeps a deferred adhesion debit charge retryable: the audited detail fed back as preapprovalId by the sweep must not turn it into ref_mismatch', async () => {
    const first = stubWith({ sub: { profile_id: 'profile-d1', mp_preapproval_id: null } });
    const deferred = await handlePaymentSettlement({ supabaseAdmin: first, mpFetch: vi.fn().mockResolvedValue(approved) }, { paymentId: 'pay-d1' });
    expect(deferred.outcome).toBe('subscription_not_linked');
    const audit = first.rpc.mock.calls.find(([name]) => name === 'record_mercadopago_payment_audit_event')[1];

    // Pass A re-enters with row.detail as the preapproval hint for this outcome.
    const retry = stubWith();
    const result = await handlePaymentSettlement(
      { supabaseAdmin: retry, mpFetch: vi.fn().mockResolvedValue(approved) },
      { paymentId: 'pay-d1', preapprovalId: audit.p_detail }
    );

    expect(result).toMatchObject({ outcome: 'posted', posted: true });
  });

  it('still refuses any other unrecognised reference with ref_mismatch', async () => {
    const supabaseAdmin = stubWith();
    const result = await handlePaymentSettlement(
      { supabaseAdmin, mpFetch: vi.fn().mockResolvedValue({ ...approved, external_reference: 'something-else' }) },
      { paymentId: 'pay-d1' }
    );

    expect(result).toMatchObject({ outcome: 'ref_mismatch', posted: false });
    expect(supabaseAdmin.rpc).not.toHaveBeenCalledWith('post_payment_movement_from_webhook', expect.anything());
  });
});

describe('handlePaymentSettlement: débito payment without external_reference resolves the preapproval from the payment itself', () => {
  const PREAP = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
  const approved = { id: 'pay-u1', status: 'approved', transaction_amount: 5000, external_reference: null, date_approved: '2026-12-09T14:34:00Z' };
  const subscription = { profile_id: 'profile-u1', mp_preapproval_id: PREAP };
  const invoice = { id: 'inv-u1', entity_id: 'profile-u1', entity_type: 'affiliate', status: 'issued', total_amount: 5000 };
  const posted = { data: { posted: true, movement_id: 'mv-u1', invoice_id: 'inv-u1', invoice_status: 'paid', coverage_extended: true, deferred_reason: null }, error: null };
  const stub = () => createSupabaseStub({
    tables: {
      affiliate_payment_subscriptions: { maybeSingle: async () => ({ data: subscription, error: null }) },
      invoices: { maybeSingle: async () => ({ data: invoice, error: null }) },
    },
    rpcResult: posted,
  });
  const run = (supabaseAdmin, payment, args = {}) =>
    handlePaymentSettlement({ supabaseAdmin, mpFetch: vi.fn().mockResolvedValue(payment) }, { paymentId: 'pay-u1', ...args });

  it('posts through the subscription using payment.preapproval_id when no preapprovalId argument is given', async () => {
    const supabaseAdmin = stub();
    const result = await run(supabaseAdmin, { ...approved, preapproval_id: PREAP });
    expect(result).toMatchObject({ outcome: 'posted', posted: true });
    expect(supabaseAdmin.rpc).toHaveBeenCalledWith('post_payment_movement_from_webhook', expect.objectContaining({ p_entity_id: 'profile-u1', p_invoice_id: 'inv-u1' }));
  });

  it('falls back to payment.metadata.preapproval_id', async () => {
    const result = await run(stub(), { ...approved, metadata: { preapproval_id: PREAP } });
    expect(result).toMatchObject({ outcome: 'posted', posted: true });
  });

  it('still reports no_open_invoice/missing_preapproval_id when neither argument nor payment carry an id', async () => {
    const supabaseAdmin = stub();
    const result = await run(supabaseAdmin, approved);
    expect(result).toMatchObject({ outcome: 'no_open_invoice', posted: false });
    expect(supabaseAdmin.rpc).toHaveBeenCalledWith('record_mercadopago_payment_audit_event', expect.objectContaining({ p_detail: 'missing_preapproval_id' }));
    expect(supabaseAdmin.rpc).not.toHaveBeenCalledWith('post_payment_movement_from_webhook', expect.anything());
  });

  it('the explicit preapprovalId argument wins over the payment field', async () => {
    const supabaseAdmin = stub();
    const result = await run(supabaseAdmin, { ...approved, preapproval_id: 'f'.repeat(32) }, { preapprovalId: PREAP });
    expect(result).toMatchObject({ outcome: 'posted', posted: true });
  });

  it('a preapproval on the payment that disagrees with the adhesion subscription still refuses with ref_mismatch', async () => {
    const supabaseAdmin = stub();
    const result = await run(supabaseAdmin, { ...approved, external_reference: 'adhesion:adh-1', preapproval_id: 'f'.repeat(32) });
    expect(result).toMatchObject({ outcome: 'ref_mismatch', posted: false });
    expect(supabaseAdmin.rpc).not.toHaveBeenCalledWith('post_payment_movement_from_webhook', expect.anything());
  });
});

describe('Pass A: preapproval hint sanity for unlinked débito rows', () => {
  const PREAP = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
  const build = ({ detail, payment, outcome = 'no_open_invoice' }) => {
    const tables = {
      mercadopago_events: [
        { id: 'evt-h', event_type: 'payment', mp_resource_id: 'pay-h', outcome, detail, resolution_state: 'pending', attempt_count: 3, created_at: '2026-07-01T00:00:00Z' },
      ],
      affiliate_payment_subscriptions: [{ id: 'sub-h', profile_id: 'prof-h', mp_preapproval_id: PREAP, status: 'authorized' }],
      invoices: [{ id: 'inv-h', entity_type: 'affiliate', entity_id: 'prof-h', status: 'issued', period: '2026-07', total_amount: 1000 }],
    };
    const mpFetch = vi.fn(async (path) => {
      if (path === '/v1/payments/pay-h') return payment;
      throw new Error(`Unexpected path: ${path}`);
    });
    const rpcHandler = (name) => {
      if (name === 'post_payment_movement_from_webhook') return { data: { posted: true, movement_id: 'mv-h', invoice_id: 'inv-h', invoice_status: 'paid', coverage_extended: true, deferred_reason: null }, error: null };
      if (name === 'record_mercadopago_payment_audit_event') return { data: null, error: null };
      if (name === 'mark_mercadopago_event_resolution') return { data: true, error: null };
      if (name === 'issue_debito_period_invoice') return { data: { issued: false, reason: 'no_plan', invoice_id: null }, error: null };
      throw new Error(`Unexpected RPC: ${name}`);
    };
    const supabaseAdmin = createReconciliationStub({ tables, rpcHandler });
    const lookedUp = [];
    const origFrom = supabaseAdmin.from;
    supabaseAdmin.from = (t) => {
      const b = origFrom(t);
      if (t !== 'affiliate_payment_subscriptions') return b;
      const origEq = b.eq;
      b.eq = (col, val) => { if (col === 'mp_preapproval_id') lookedUp.push(val); return origEq(col, val); };
      return b;
    };
    return { supabaseAdmin, mpFetch, lookedUp };
  };
  const base = { id: 'pay-h', status: 'approved', transaction_amount: 1000, external_reference: null, date_approved: '2026-07-05T00:00:00Z' };

  it("resolves a row whose detail is the 'missing_preapproval_id' placeholder from payment.preapproval_id, never looking up the placeholder", async () => {
    const { supabaseAdmin, mpFetch, lookedUp } = build({ detail: 'missing_preapproval_id', payment: { ...base, preapproval_id: PREAP } });
    const summary = await runDeferredReconciliation({ supabaseAdmin, mpFetch }, {});
    expect(summary.resolved).toBe(1);
    expect(lookedUp).not.toContain('missing_preapproval_id');
    expect(lookedUp).toContain(PREAP);
  });

  it('keeps the row pending, never looking up the placeholder, when no id exists anywhere', async () => {
    const { supabaseAdmin, mpFetch, lookedUp } = build({ detail: 'missing_preapproval_id', payment: base });
    const summary = await runDeferredReconciliation({ supabaseAdmin, mpFetch }, {});
    expect(summary.resolved).toBe(0);
    expect(summary.stillPending).toBe(1);
    expect(lookedUp).toEqual([]);
    expect(supabaseAdmin.rpc).toHaveBeenCalledWith('mark_mercadopago_event_resolution', expect.objectContaining({ p_resolution_state: 'pending', p_outcome: 'no_open_invoice' }));
  });

  it('still uses a real 32-hex detail as the hint, as before', async () => {
    const { supabaseAdmin, mpFetch, lookedUp } = build({ detail: PREAP, payment: base, outcome: 'subscription_not_linked' });
    const summary = await runDeferredReconciliation({ supabaseAdmin, mpFetch }, {});
    expect(summary.resolved).toBe(1);
    expect(lookedUp).toContain(PREAP);
  });
});

describe('handlePaymentSettlement: approved zero-amount payments', () => {
  const posted = { data: { posted: true, movement_id: 'mv-z', invoice_id: 'inv-z', invoice_status: 'paid', coverage_extended: true, deferred_reason: null }, error: null };
  const invoice = { id: 'inv-z', entity_id: 'profile-z', entity_type: 'affiliate', status: 'issued', total_amount: 0 };
  const stubZ = () => {
    const stub = createSupabaseStub({
      tables: {
        affiliate_payment_subscriptions: { maybeSingle: async () => ({ data: { profile_id: 'profile-z', mp_preapproval_id: 'p'.repeat(32) }, error: null }) },
        invoices: { maybeSingle: async () => ({ data: invoice, error: null }) },
      },
      rpcResult: posted,
    });
    const inserted = [];
    const origFrom = stub.from;
    stub.from = (t) => {
      const b = origFrom(t);
      if (t === 'notifications') b.insert = async (row) => { inserted.push(row); return { data: null, error: null }; };
      return b;
    };
    return { stub, inserted };
  };

  for (const amount of [0, null, undefined, 'abc', -5]) {
    it('audits zero_amount (final) and posts nothing for approved amount ' + String(amount), async () => {
      const { stub, inserted } = stubZ();
      const sendPaymentReceipt = vi.fn();
      const payment = { id: 'pay-z', status: 'approved', transaction_amount: amount, external_reference: null, preapproval_id: 'p'.repeat(32), date_approved: '2026-07-05T00:00:00Z' };
      const result = await handlePaymentSettlement({ supabaseAdmin: stub, mpFetch: vi.fn().mockResolvedValue(payment), sendPaymentReceipt }, { paymentId: 'pay-z' });

      expect(result).toMatchObject({ outcome: 'zero_amount', posted: false });
      expect(stub.rpc).not.toHaveBeenCalledWith('post_payment_movement_from_webhook', expect.anything());
      expect(stub.rpc).not.toHaveBeenCalledWith('issue_debito_period_invoice', expect.anything());
      expect(sendPaymentReceipt).not.toHaveBeenCalled();
      expect(inserted).toEqual([]);
      expect(stub.rpc).toHaveBeenCalledWith('record_mercadopago_payment_audit_event', expect.objectContaining({
        p_outcome: 'zero_amount', p_resolution_state: 'final', p_amount: 0, p_mp_resource_id: 'pay-z',
      }));
    });
  }

  it('still settles an approved payment whose amount arrives as a positive numeric string', async () => {
    const { stub } = stubZ();
    const payment = { id: 'pay-z', status: 'approved', transaction_amount: '14999.00', preapproval_id: 'p'.repeat(32), date_approved: '2026-12-09T14:34:00Z' };
    const result = await handlePaymentSettlement({ supabaseAdmin: stub, mpFetch: vi.fn().mockResolvedValue(payment) }, { paymentId: 'pay-z' });
    expect(result.outcome).not.toBe('zero_amount');
    expect(stub.rpc).toHaveBeenCalledWith('post_payment_movement_from_webhook', expect.anything());
  });

  it('does not mark an adhesion checkout payment of amount 0 as paid', async () => {
    const { stub } = stubZ();
    const update = vi.fn();
    const origFrom = stub.from;
    stub.from = (t) => {
      const b = origFrom(t);
      if (t === 'adhesion_requests') {
        b.maybeSingle = async () => ({ data: { id: 'adh-z', status: 'pending', approved_profile_id: null, payment_status: 'pending', mp_payment_id: null }, error: null });
        b.update = (...a) => { update(...a); return b; };
      }
      return b;
    };
    const payment = { id: 'pay-z', status: 'approved', transaction_amount: 0, external_reference: 'adhesion:adh-z:checkout' };
    const result = await handlePaymentSettlement({ supabaseAdmin: stub, mpFetch: vi.fn().mockResolvedValue(payment) }, { paymentId: 'pay-z' });
    expect(result).toMatchObject({ outcome: 'zero_amount', posted: false });
    expect(update).not.toHaveBeenCalled();
  });

  it('classifies zero_amount as resolved for the sweep', () => {
    expect(classifyPaymentSettlementOutcome({ outcome: 'zero_amount', posted: false })).toBe('resolved');
  });

  it('leaves a positive amount unchanged (posts and notifies)', async () => {
    const { stub, inserted } = stubZ();
    const payment = { id: 'pay-z', status: 'approved', transaction_amount: 10, external_reference: null, preapproval_id: 'p'.repeat(32), date_approved: '2026-07-05T00:00:00Z' };
    const result = await handlePaymentSettlement({ supabaseAdmin: stub, mpFetch: vi.fn().mockResolvedValue(payment) }, { paymentId: 'pay-z' });
    expect(result).toMatchObject({ outcome: 'posted', posted: true });
    expect(inserted.length).toBe(1);
  });
});

describe('handlePaymentSettlement: admin alert for débito automático payments (notifyDebitPayment)', () => {
  const invoice = { id: 'inv-a', entity_id: 'profile-a', entity_type: 'affiliate', status: 'issued', total_amount: 14999 };
  const posted = { posted: true, movement_id: 'mv-a', invoice_id: 'inv-a', invoice_status: 'paid', coverage_extended: true, deferred_reason: null };
  const stubWith = (webhookResult) => createSupabaseStub({
    tables: {
      affiliate_payment_subscriptions: { maybeSingle: async () => ({ data: { profile_id: 'profile-a', mp_preapproval_id: 'preap-a' }, error: null }) },
      invoices: { maybeSingle: async () => ({ data: invoice, error: null }) },
    },
    rpcResults: {
      post_payment_movement_from_webhook: { data: webhookResult, error: null },
      post_cash_period_payment: { data: posted, error: null },
      record_mercadopago_payment_audit_event: { data: null, error: null },
    },
  });
  const run = (ctxExtra, paymentExtra, db = stubWith(posted)) => handlePaymentSettlement(
    { supabaseAdmin: db, mpFetch: vi.fn().mockResolvedValue({ id: 'pay-a', status: 'approved', transaction_amount: 14999, date_approved: '2026-11-09T20:46:56Z', ...paymentExtra }), ...ctxExtra },
    { paymentId: 'pay-a', preapprovalId: 'preap-a' }
  );

  it.each([
    ['no reference', {}],
    ['adhesion:<id> reference', { external_reference: 'adhesion:adh-a' }],
  ])('alerts once with the movement for a posted subscription payment (%s)', async (_label, extra) => {
    const notifyDebitPayment = vi.fn().mockResolvedValue(undefined);
    const result = await run({ notifyDebitPayment }, extra);
    expect(notifyDebitPayment).toHaveBeenCalledTimes(1);
    expect(notifyDebitPayment).toHaveBeenCalledWith({ movementId: 'mv-a' });
    expect(result).toMatchObject({ outcome: 'posted', posted: true });
  });

  it.each([
    ['Checkout Pro invoice reference', { external_reference: 'affiliate:profile-a:invoice:inv-a' }],
    ['cash period reference', { external_reference: 'affiliate:profile-a:period:2026-11' }],
    ['adhesion checkout reference', { external_reference: 'adhesion:adh-a:checkout' }],
  ])('does not alert for %s', async (_label, extra) => {
    const notifyDebitPayment = vi.fn();
    await run({ notifyDebitPayment }, extra);
    expect(notifyDebitPayment).not.toHaveBeenCalled();
  });

  it('does not alert for a duplicate (posted false)', async () => {
    const notifyDebitPayment = vi.fn();
    const result = await run({ notifyDebitPayment }, {}, stubWith({ ...posted, posted: false, movement_id: null }));
    expect(notifyDebitPayment).not.toHaveBeenCalled();
    expect(result).toMatchObject({ outcome: 'duplicate', posted: false });
  });

  it('does not alert for zero_amount', async () => {
    const notifyDebitPayment = vi.fn();
    const result = await run({ notifyDebitPayment }, { transaction_amount: 0 });
    expect(notifyDebitPayment).not.toHaveBeenCalled();
    expect(result).toMatchObject({ outcome: 'zero_amount', posted: false });
  });

  it('does not alert for a deferred outcome that did not post', async () => {
    const notifyDebitPayment = vi.fn();
    await run({ notifyDebitPayment }, {}, stubWith({ ...posted, posted: false, movement_id: null, deferred_reason: 'affiliate_cancelled' }));
    expect(notifyDebitPayment).not.toHaveBeenCalled();
  });

  it('settles normally when no notifier is injected', async () => {
    const result = await run({}, {});
    expect(result).toMatchObject({ outcome: 'posted', posted: true });
  });

  it('keeps the settlement result when the notifier throws', async () => {
    const notifyDebitPayment = vi.fn().mockRejectedValue(new Error('waha down'));
    const result = await run({ notifyDebitPayment }, {});
    expect(notifyDebitPayment).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ outcome: 'posted', posted: true, movement_id: 'mv-a' });
  });
});


describe('handleSubscriptionEvent: admin alert for rejected débito charges (notifyDebitRejection)', () => {
  const rejectedProcessed = {
    id: 'ap-30', status: 'processed', preapproval_id: 'preap-30', last_modified: '2026-03-15T13:00:00Z',
    payment: { id: 'pay-30', status: 'rejected', status_detail: 'cc_rejected_insufficient_amount' },
  };
  const db = (data) => createSupabaseStub({ rpcResult: { data, error: null } });

  it('notifies once with the rejection data on processed + rejected nested payment (status_applied)', async () => {
    const notifyDebitRejection = vi.fn().mockResolvedValue(undefined);
    const result = await handleSubscriptionEvent({ supabaseAdmin: db('status_applied'), notifyDebitRejection }, { resource: rejectedProcessed, kind: 'authorized_payment' });
    expect(result).toEqual({ outcome: 'status_applied' });
    expect(notifyDebitRejection).toHaveBeenCalledTimes(1);
    expect(notifyDebitRejection).toHaveBeenCalledWith({
      preapprovalId: 'preap-30', authorizedPaymentId: 'ap-30', paymentStatus: 'rejected', statusDetail: 'cc_rejected_insufficient_amount',
    });
  });

  it('notifies on a recycling invoice (status_applied) with the invoice status and no detail', async () => {
    const notifyDebitRejection = vi.fn();
    await handleSubscriptionEvent(
      { supabaseAdmin: db('status_applied'), notifyDebitRejection },
      { resource: { id: 'ap-31', status: 'recycling', preapproval_id: 'preap-31', last_modified: '2026-03-15T13:00:00Z' }, kind: 'authorized_payment' }
    );
    expect(notifyDebitRejection).toHaveBeenCalledWith({
      preapprovalId: 'preap-31', authorizedPaymentId: 'ap-31', paymentStatus: 'recycling', statusDetail: null,
    });
  });

  it.each(['duplicate_event', 'transition_ignored', 'unknown_subscription'])('does not notify when the RPC returns %s', async (data) => {
    const notifyDebitRejection = vi.fn();
    const result = await handleSubscriptionEvent({ supabaseAdmin: db(data), notifyDebitRejection }, { resource: rejectedProcessed, kind: 'authorized_payment' });
    expect(result).toEqual({ outcome: data });
    expect(notifyDebitRejection).not.toHaveBeenCalled();
  });

  it('does not notify on an RPC error', async () => {
    const notifyDebitRejection = vi.fn();
    const supabaseAdmin = createSupabaseStub({ rpcResult: { data: null, error: { message: 'boom' } } });
    await handleSubscriptionEvent({ supabaseAdmin, notifyDebitRejection }, { resource: rejectedProcessed, kind: 'authorized_payment' });
    expect(notifyDebitRejection).not.toHaveBeenCalled();
  });

  it.each([
    ['preapproval cancelled', { id: 'preap-32', status: 'cancelled' }, 'preapproval'],
    ['preapproval paused', { id: 'preap-33', status: 'paused' }, 'preapproval'],
    ['preapproval authorized', { id: 'preap-34', status: 'authorized' }, 'preapproval'],
    ['scheduled invoice', { id: 'ap-35', status: 'scheduled', preapproval_id: 'preap-35' }, 'authorized_payment'],
    ['successful processed invoice', { id: 'ap-36', status: 'processed', preapproval_id: 'preap-36', payment: { id: 'p', status: 'approved' } }, 'authorized_payment'],
  ])('does not notify for %s', async (_name, resource, kind) => {
    const notifyDebitRejection = vi.fn();
    await handleSubscriptionEvent({ supabaseAdmin: db('status_applied'), notifyDebitRejection }, { resource, kind });
    expect(notifyDebitRejection).not.toHaveBeenCalled();
  });

  it('a throwing or rejecting notifier never changes the outcome', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    for (const notifyDebitRejection of [vi.fn(() => { throw new Error('sync'); }), vi.fn().mockRejectedValue(new Error('async'))]) {
      const result = await handleSubscriptionEvent({ supabaseAdmin: db('status_applied'), notifyDebitRejection }, { resource: rejectedProcessed, kind: 'authorized_payment' });
      expect(result).toEqual({ outcome: 'status_applied' });
      expect(notifyDebitRejection).toHaveBeenCalledTimes(1);
    }
    errSpy.mockRestore();
  });

  it('works unchanged when no notifier is injected', async () => {
    const result = await handleSubscriptionEvent({ supabaseAdmin: db('status_applied') }, { resource: rejectedProcessed, kind: 'authorized_payment' });
    expect(result).toEqual({ outcome: 'status_applied' });
  });
});

