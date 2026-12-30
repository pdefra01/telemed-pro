import { describe, it, expect, vi, afterEach } from 'vitest';
import { runDebitRejectionSync, startDebitRejectionJob } from '../debitRejections.js';

const SEARCH = (id) => `/authorized_payments/search?preapproval_id=${id}&offset=0&limit=10`;
const RECENT = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString();
const OLD = new Date(Date.now() - 200 * 24 * 60 * 60 * 1000).toISOString();

/** In-memory service client: the subscriptions query and the events lookup the job uses. */
function createSupabaseStub({ subscriptions = [], events = [], subscriptionsError = null } = {}) {
  const queries = [];
  const from = (table) => {
    const filters = [];
    let limitN = null;
    const builder = {
      select: () => builder,
      in: (col, vals) => { filters.push((r) => vals.includes(r[col])); return builder; },
      not: (col, op, val) => { if (op === 'is' && val === null) filters.push((r) => r[col] != null); return builder; },
      gt: (col, val) => { filters.push((r) => r[col] > val); return builder; },
      eq: (col, val) => { filters.push((r) => r[col] === val); return builder; },
      order: () => builder,
      limit: (n) => { limitN = n; return builder; },
      maybeSingle: async () => {
        const rows = (table === 'mercadopago_events' ? events : []).filter((r) => filters.every((f) => f(r)));
        return { data: rows[0] || null, error: null };
      },
      then: (resolve) => {
        queries.push(table);
        if (table === 'affiliate_payment_subscriptions' && subscriptionsError) {
          return resolve({ data: null, error: subscriptionsError });
        }
        let rows = (table === 'affiliate_payment_subscriptions' ? subscriptions : [])
          .filter((r) => filters.every((f) => f(r)))
          .sort((a, b) => (a.id > b.id ? 1 : -1));
        if (limitN != null) rows = rows.slice(0, limitN);
        return resolve({ data: rows, error: null });
      },
    };
    return builder;
  };
  const rpc = vi.fn(async () => ({ data: 'status_applied', error: null }));
  return { from, rpc, queries };
}

const quietLogger = () => ({ log: vi.fn(), error: vi.fn() });

afterEach(() => {
  vi.useRealTimers();
});

describe('runDebitRejectionSync', () => {
  it('replays a rejection whose webhook never arrived through the webhook handler', async () => {
    const supabaseAdmin = createSupabaseStub({
      subscriptions: [{ id: 's1', mp_preapproval_id: 'pre-1', status: 'authorized' }],
    });
    const rejected = {
      id: 'ap-1', status: 'processed', preapproval_id: 'pre-1', last_modified: RECENT,
      payment: { id: 'pay-1', status: 'rejected' },
    };
    const mpFetch = vi.fn(async (path) => {
      if (path === SEARCH('pre-1')) return { paging: { total: 1 }, results: [rejected] };
      if (path === '/authorized_payments/ap-1') return rejected;
      if (path === '/v1/payments/pay-1') return { id: 'pay-1', status: 'rejected' };
      throw new Error(`Unexpected path: ${path}`);
    });
    const logger = quietLogger();

    const result = await runDebitRejectionSync({ supabaseAdmin, mpFetch, logger });

    expect(result).toMatchObject({ ok: true, checked: 1, replayed: 1, rejected: 1, alreadyRecorded: 0, errors: 0 });
    // Same re-fetch the webhook does, then the same RPC with the same event key.
    expect(mpFetch).toHaveBeenCalledWith('/authorized_payments/ap-1');
    expect(supabaseAdmin.rpc).toHaveBeenCalledWith('record_mercadopago_subscription_event', expect.objectContaining({
      p_mp_preapproval_id: 'pre-1',
      p_event_type: 'subscription_authorized_payment_rejected',
      p_mp_resource_id: 'ap-1',
      p_new_status: 'payment_failed',
    }));
    expect(logger.log).toHaveBeenCalledTimes(1);
    expect(logger.log.mock.calls[0][0]).toContain('checked=1 replayed=1 rejected=1');
  });

  it('skips an invoice already recorded, a non-terminal one and an old one', async () => {
    const supabaseAdmin = createSupabaseStub({
      subscriptions: [{ id: 's1', mp_preapproval_id: 'pre-1', status: 'payment_failed' }],
      events: [{ id: 'e1', event_type: 'subscription_authorized_payment_rejected', mp_resource_id: 'ap-1' }],
    });
    const mpFetch = vi.fn(async (path) => {
      if (path === SEARCH('pre-1')) {
        return {
          results: [
            { id: 'ap-1', status: 'processed', last_modified: RECENT, payment: { id: 'pay-1', status: 'rejected' } },
            { id: 'ap-2', status: 'scheduled', last_modified: RECENT },
            { id: 'ap-0', status: 'processed', last_modified: OLD, payment: { id: 'pay-0', status: 'rejected' } },
          ],
        };
      }
      throw new Error(`Unexpected path: ${path}`);
    });

    const result = await runDebitRejectionSync({ supabaseAdmin, mpFetch, logger: quietLogger() });

    expect(result).toMatchObject({ ok: true, checked: 1, replayed: 0, alreadyRecorded: 1, errors: 0 });
    expect(mpFetch).toHaveBeenCalledTimes(1);
    expect(supabaseAdmin.rpc).not.toHaveBeenCalled();
  });

  it('replays a debit MP is still retrying (recycling) as a rejection', async () => {
    const supabaseAdmin = createSupabaseStub({
      subscriptions: [{ id: 's1', mp_preapproval_id: 'pre-1', status: 'authorized' }],
    });
    const retrying = {
      id: 'ap-7', status: 'recycling', preapproval_id: 'pre-1', last_modified: RECENT,
      payment: { status: 'rejected' },
    };
    const mpFetch = vi.fn(async (path) => {
      if (path === SEARCH('pre-1')) return { paging: { total: 1 }, results: [retrying] };
      if (path === '/authorized_payments/ap-7') return retrying;
      throw new Error(`Unexpected path: ${path}`);
    });

    const result = await runDebitRejectionSync({ supabaseAdmin, mpFetch, logger: quietLogger() });

    expect(result).toMatchObject({ ok: true, checked: 1, replayed: 1, rejected: 1, alreadyRecorded: 0, errors: 0 });
    expect(supabaseAdmin.rpc).toHaveBeenCalledWith('record_mercadopago_subscription_event', expect.objectContaining({
      p_mp_preapproval_id: 'pre-1',
      p_event_type: 'subscription_authorized_payment_rejected',
      p_mp_resource_id: 'ap-7',
      p_new_status: 'payment_failed',
    }));
  });

  it('skips a recycling debit whose rejection is already recorded', async () => {
    const supabaseAdmin = createSupabaseStub({
      subscriptions: [{ id: 's1', mp_preapproval_id: 'pre-1', status: 'payment_failed' }],
      events: [{ id: 'e7', event_type: 'subscription_authorized_payment_rejected', mp_resource_id: 'ap-7' }],
    });
    const mpFetch = vi.fn(async (path) => {
      if (path === SEARCH('pre-1')) {
        return { results: [{ id: 'ap-7', status: 'recycling', last_modified: RECENT, payment: { status: 'rejected' } }] };
      }
      throw new Error(`Unexpected path: ${path}`);
    });

    const result = await runDebitRejectionSync({ supabaseAdmin, mpFetch, logger: quietLogger() });

    expect(result).toMatchObject({ ok: true, replayed: 0, alreadyRecorded: 1, errors: 0 });
    expect(supabaseAdmin.rpc).not.toHaveBeenCalled();
  });

  it('only asks MP for live debit subscriptions and bounds the work per run', async () => {
    const supabaseAdmin = createSupabaseStub({
      subscriptions: [
        { id: 's1', mp_preapproval_id: 'pre-1', status: 'authorized' },
        { id: 's2', mp_preapproval_id: 'pre-2', status: 'payment_failed' },
        { id: 's3', mp_preapproval_id: 'pre-3', status: 'authorized' },
        { id: 's4', mp_preapproval_id: 'pre-4', status: 'cancelled' },
        { id: 's5', mp_preapproval_id: null, status: 'pending' },
      ],
    });
    const mpFetch = vi.fn(async () => ({ results: [] }));

    const first = await runDebitRejectionSync({ supabaseAdmin, mpFetch, logger: quietLogger(), batchSize: 2 });
    expect(mpFetch.mock.calls.map((c) => c[0])).toEqual([SEARCH('pre-1'), SEARCH('pre-2')]);
    expect(first).toMatchObject({ ok: true, checked: 2, nextAfterId: 's2' });

    mpFetch.mockClear();
    const second = await runDebitRejectionSync({ supabaseAdmin, mpFetch, logger: quietLogger(), batchSize: 2, afterId: first.nextAfterId });
    expect(mpFetch.mock.calls.map((c) => c[0])).toEqual([SEARCH('pre-3')]);
    // A short page means the roster was covered: the next run starts over.
    expect(second).toMatchObject({ ok: true, checked: 1, nextAfterId: null });
  });

  it('logs an MP error, keeps going with the next subscription and never throws', async () => {
    const supabaseAdmin = createSupabaseStub({
      subscriptions: [
        { id: 's1', mp_preapproval_id: 'pre-1', status: 'authorized' },
        { id: 's2', mp_preapproval_id: 'pre-2', status: 'authorized' },
      ],
    });
    const mpFetch = vi.fn(async (path) => {
      if (path === SEARCH('pre-1')) throw new Error('MP 500');
      return { results: [] };
    });
    const logger = quietLogger();

    const result = await runDebitRejectionSync({ supabaseAdmin, mpFetch, logger });

    expect(result).toMatchObject({ ok: true, checked: 2, errors: 1 });
    expect(mpFetch).toHaveBeenCalledWith(SEARCH('pre-2'));
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('[debit-rejections]'), expect.stringContaining('MP 500'));
  });

  it('re-fetches a processed invoice without payment status before deciding it is already recorded', async () => {
    const supabaseAdmin = createSupabaseStub({
      subscriptions: [{ id: 's1', mp_preapproval_id: 'pre-1', status: 'authorized' }],
      events: [{ id: 'e1', event_type: 'subscription_authorized_payment_processed', mp_resource_id: 'ap-1' }],
    });
    const full = { id: 'ap-1', status: 'processed', preapproval_id: 'pre-1', last_modified: RECENT, payment: { id: 'pay-1', status: 'rejected' } };
    const mpFetch = vi.fn(async (path) => {
      if (path === SEARCH('pre-1')) return { paging: { total: 1 }, results: [{ id: 'ap-1', status: 'processed', last_modified: RECENT }] };
      if (path === '/authorized_payments/ap-1') return full;
      if (path === '/v1/payments/pay-1') return { id: 'pay-1', status: 'rejected' };
      throw new Error(`Unexpected path: ${path}`);
    });

    const result = await runDebitRejectionSync({ supabaseAdmin, mpFetch, logger: quietLogger() });

    expect(result).toMatchObject({ ok: true, replayed: 1, rejected: 1, alreadyRecorded: 0 });
    expect(supabaseAdmin.rpc).toHaveBeenCalledWith('record_mercadopago_subscription_event', expect.objectContaining({
      p_event_type: 'subscription_authorized_payment_rejected',
    }));
  });

  it('compares the lookback window as instants, whatever offset MP uses', async () => {
    // Two hours inside the window, written with MP's -04:00 offset: as text it sorts before
    // the UTC cutoff, as an instant it is newer.
    const cutoff = Date.now() - 60 * 24 * 60 * 60 * 1000;
    const local = new Date(cutoff + 2 * 60 * 60 * 1000 - 4 * 60 * 60 * 1000).toISOString().replace('Z', '-04:00');
    const supabaseAdmin = createSupabaseStub({
      subscriptions: [{ id: 's1', mp_preapproval_id: 'pre-1', status: 'authorized' }],
    });
    const invoice = { id: 'ap-9', status: 'processed', preapproval_id: 'pre-1', last_modified: local, payment: { id: 'pay-9', status: 'rejected' } };
    const mpFetch = vi.fn(async (path) => {
      if (path === SEARCH('pre-1')) return { paging: { total: 1 }, results: [invoice] };
      if (path === '/authorized_payments/ap-9') return invoice;
      if (path === '/v1/payments/pay-9') return { id: 'pay-9', status: 'rejected' };
      throw new Error(`Unexpected path: ${path}`);
    });

    const result = await runDebitRejectionSync({ supabaseAdmin, mpFetch, logger: quietLogger() });

    expect(result).toMatchObject({ ok: true, replayed: 1 });
  });

  it('returns ok:false and logs when the subscriptions cannot be read', async () => {
    const supabaseAdmin = createSupabaseStub({ subscriptionsError: { message: 'db down' } });
    const logger = quietLogger();

    const result = await runDebitRejectionSync({ supabaseAdmin, mpFetch: vi.fn(), logger });

    expect(result).toEqual({ ok: false, error: 'db down' });
    expect(logger.error).toHaveBeenCalled();
  });
});

describe('startDebitRejectionJob', () => {
  it('is skipped without Mercado Pago or without a service client', () => {
    expect(startDebitRejectionJob({ supabaseAdmin: createSupabaseStub(), mpFetch: null }).skipped).toBe(true);
    expect(startDebitRejectionJob({ supabaseAdmin: null, mpFetch: vi.fn() }).skipped).toBe(true);
  });

  it('keeps taking batches within one tick until the roster is covered', async () => {
    const mpFetch = vi.fn(async () => ({ results: [] }));
    const supabaseAdmin = createSupabaseStub({
      subscriptions: [
        { id: 's1', mp_preapproval_id: 'pre-1', status: 'authorized' },
        { id: 's2', mp_preapproval_id: 'pre-2', status: 'authorized' },
        { id: 's3', mp_preapproval_id: 'pre-3', status: 'authorized' },
      ],
    });

    const job = startDebitRejectionJob({ supabaseAdmin, mpFetch, batchSize: 2, intervalMs: 60_000, logger: quietLogger() });
    await vi.waitFor(() => expect(mpFetch).toHaveBeenCalledTimes(3));
    job.stop();

    expect(mpFetch.mock.calls.map((c) => c[0])).toEqual([SEARCH('pre-1'), SEARCH('pre-2'), SEARCH('pre-3')]);
  });

  it('runs at start and on every interval, never overlapping a run still in flight', async () => {
    vi.useFakeTimers();
    let release;
    const mpFetch = vi.fn(() => new Promise((resolve) => { release = () => resolve({ results: [] }); }));
    const supabaseAdmin = createSupabaseStub({ subscriptions: [{ id: 's1', mp_preapproval_id: 'pre-1', status: 'authorized' }] });

    const job = startDebitRejectionJob({ supabaseAdmin, mpFetch, intervalMs: 1000, logger: quietLogger() });
    await vi.advanceTimersByTimeAsync(0);
    expect(mpFetch).toHaveBeenCalledTimes(1);

    // The first run is still waiting on MP: the next tick does not start another.
    await vi.advanceTimersByTimeAsync(1000);
    expect(mpFetch).toHaveBeenCalledTimes(1);

    release();
    await vi.advanceTimersByTimeAsync(1000);
    expect(mpFetch).toHaveBeenCalledTimes(2);

    job.stop();
  });
});


describe('notifiers wiring', () => {
  it('hands both notifiers to the replay ctx of the sync run', async () => {
    const notifyDebitPayment = vi.fn();
    const notifyDebitRejection = vi.fn().mockResolvedValue(undefined);
    const supabaseAdmin = createSupabaseStub({
      subscriptions: [{ id: 's1', mp_preapproval_id: 'pre-1', status: 'authorized' }],
    });
    const rejected = {
      id: 'ap-9', status: 'processed', preapproval_id: 'pre-1', last_modified: RECENT,
      payment: { id: 'pay-9', status: 'rejected', status_detail: 'cc_rejected_other_reason' },
    };
    const mpFetch = vi.fn(async (path) => {
      if (path === SEARCH('pre-1')) return { paging: { total: 1 }, results: [rejected] };
      if (path === '/authorized_payments/ap-9') return rejected;
      if (path === '/v1/payments/pay-9') return { id: 'pay-9', status: 'rejected' };
      throw new Error('unexpected ' + path);
    });
    await runDebitRejectionSync({ supabaseAdmin, mpFetch, logger: quietLogger(), notifyDebitPayment, notifyDebitRejection });
    expect(notifyDebitRejection).toHaveBeenCalledWith({
      preapprovalId: 'pre-1', authorizedPaymentId: 'ap-9', paymentStatus: 'rejected', statusDetail: 'cc_rejected_other_reason',
    });
  });

  it('hands both notifiers through the job tick', async () => {
    const notifyDebitRejection = vi.fn().mockResolvedValue(undefined);
    const rejected = { id: 'ap-8', status: 'recycling', preapproval_id: 'pre-1', last_modified: RECENT };
    const mpFetch = vi.fn(async (path) => {
      if (path === SEARCH('pre-1')) return { paging: { total: 1 }, results: [rejected] };
      if (path === '/authorized_payments/ap-8') return rejected;
      throw new Error('unexpected ' + path);
    });
    const supabaseAdmin = createSupabaseStub({ subscriptions: [{ id: 's1', mp_preapproval_id: 'pre-1', status: 'authorized' }] });
    const job = startDebitRejectionJob({ supabaseAdmin, mpFetch, intervalMs: 60_000, logger: quietLogger(), notifyDebitPayment: vi.fn(), notifyDebitRejection });
    await vi.waitFor(() => expect(notifyDebitRejection).toHaveBeenCalledTimes(1));
    job.stop();
  });
});
