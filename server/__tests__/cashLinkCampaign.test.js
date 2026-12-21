import { describe, it, expect, vi, beforeEach } from 'vitest';
import { sendCashLinksForPeriod } from '../cashLinkCampaign.js';

const PERIOD = '2026-12';
const LINK = 'https://app.test/#/payments';

function profileOf(n, over = {}) {
  return {
    id: `p${n}`,
    first_name: `Nombre${n}`,
    last_name: 'Pérez',
    full_name: `Nombre${n} Pérez`,
    email: `afiliado${n}@example.com`,
    phone: `+54 9 11 5555-123${n % 10}`,
    ...over,
  };
}

function invoiceOf(n, over = {}) {
  return { id: `inv${n}`, entity_id: `p${n}`, period: PERIOD, status: 'issued', entity_type: 'affiliate', ...over };
}

/**
 * Chainable query double. Filters are applied for real so the tests prove the
 * query shape (entity_type / status / period) and not only the canned data.
 */
function createDb({ invoices = [], profiles = [], subscriptions = [], subscriptionError = null, invoiceError = null, claims = {}, claimThrows = [], finishThrows = [] } = {}) {
  const rpcCalls = [];
  const queries = [];
  const db = {
    rpcCalls,
    queries,
    from(table) {
      const filters = { eq: [], in: [], limit: null };
      const run = () => {
        queries.push({ table, filters });
        if (table === 'invoices') {
          if (invoiceError) return { data: null, error: invoiceError };
          let rows = invoices;
          for (const [col, val] of filters.eq) rows = rows.filter((r) => r[col] === val);
          if (filters.limit != null) rows = rows.slice(0, filters.limit);
          return { data: rows, error: null };
        }
        if (table === 'affiliate_payment_subscriptions') {
          if (subscriptionError) return { data: null, error: subscriptionError };
          let rows = subscriptions;
          for (const [col, vals] of filters.in) rows = rows.filter((r) => vals.includes(r[col]));
          return { data: rows, error: null };
        }
        if (table === 'profiles') {
          let rows = profiles;
          for (const [col, vals] of filters.in) rows = rows.filter((r) => vals.includes(r[col]));
          return { data: rows, error: null };
        }
        return { data: [], error: null };
      };
      const chain = {
        select: () => chain,
        eq: (c, v) => { filters.eq.push([c, v]); return chain; },
        in: (c, v) => { filters.in.push([c, v]); return chain; },
        order: () => chain,
        limit: (n) => { filters.limit = n; return chain; },
        then: (resolve, reject) => Promise.resolve(run()).then(resolve, reject),
      };
      return chain;
    },
    async rpc(name, args) {
      rpcCalls.push({ name, args });
      if (name === 'claim_cash_link_notification') {
        if (claimThrows.includes(args.p_invoice_id)) throw new Error('boom claim');
        return { data: claims[args.p_invoice_id] ?? true, error: null };
      }
      if (name === 'finish_cash_link_notification') {
        if (finishThrows.includes(args.p_invoice_id)) throw new Error('boom finish');
        return { data: true, error: null };
      }
      return { data: null, error: { message: 'unknown rpc' } };
    },
  };
  return db;
}

function makeCtx(dbOpts = {}, { waha, sendMail } = {}) {
  const mail = sendMail ?? vi.fn().mockResolvedValue({});
  const db = createDb(dbOpts);
  const wahaStub = waha === undefined
    ? { isSessionReady: vi.fn().mockResolvedValue(true), sendText: vi.fn().mockResolvedValue({}) }
    : waha;
  return {
    db,
    mail,
    waha: wahaStub,
    ctx: {
      supabaseAdmin: db,
      publicAppUrl: 'https://app.test',
      createMailTransporter: vi.fn(async () => ({ sendMail: mail })),
      fromAddress: 'no-reply@medinex.com',
      waha: wahaStub,
    },
  };
}

const finishes = (db) => db.rpcCalls.filter((c) => c.name === 'finish_cash_link_notification').map((c) => c.args);
const claimsOf = (db) => db.rpcCalls.filter((c) => c.name === 'claim_cash_link_notification').map((c) => c.args);

describe('sendCashLinksForPeriod', () => {
  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  it.each([undefined, '', '2026-13', '2026-00', '26-12', '2026-1', '2026-12-01', 202612])('rejects period %j with 400 and does nothing', async (period) => {
    const { ctx, db, mail } = makeCtx({ invoices: [invoiceOf(1)], profiles: [profileOf(1)] });
    const r = await sendCashLinksForPeriod(ctx, { period, dryRun: false });
    expect(r.status).toBe(400);
    expect(r.body.ok).toBe(false);
    expect(typeof r.body.error).toBe('string');
    expect(db.queries).toHaveLength(0);
    expect(db.rpcCalls).toHaveLength(0);
    expect(mail).not.toHaveBeenCalled();
  });

  it('sends only for issued affiliate invoices of the requested period', async () => {
    const { ctx, db, mail } = makeCtx({
      invoices: [
        invoiceOf(1),
        invoiceOf(2, { period: '2026-11' }),
        invoiceOf(3, { status: 'paid' }),
        invoiceOf(4, { entity_type: 'doctor' }),
      ],
      profiles: [profileOf(1), profileOf(2), profileOf(3), profileOf(4)],
    });
    const r = await sendCashLinksForPeriod(ctx, { period: PERIOD, dryRun: false });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ ok: true, period: PERIOD, dryRun: false, total: 1, sent: 1, skipped: 0, failed: 0, already_notified: 0, excluded_active_debit: 0, truncated: false });
    expect(claimsOf(db)).toEqual([{ p_invoice_id: 'inv1', p_profile_id: 'p1' }]);
    expect(mail).toHaveBeenCalledTimes(1);
  });

  it('excludes affiliates with an authorized or payment_failed subscription, not pending/cancelled', async () => {
    const { ctx, db, mail } = makeCtx({
      invoices: [invoiceOf(1), invoiceOf(2), invoiceOf(3), invoiceOf(4)],
      profiles: [profileOf(1), profileOf(2), profileOf(3), profileOf(4)],
      subscriptions: [
        { profile_id: 'p1', status: 'authorized' },
        { profile_id: 'p2', status: 'payment_failed' },
        { profile_id: 'p3', status: 'cancelled' },
      ],
    });
    const r = await sendCashLinksForPeriod(ctx, { period: PERIOD, dryRun: false });
    // The subscription query itself must filter on the two active statuses.
    const subQuery = db.queries.find((q) => q.table === 'affiliate_payment_subscriptions');
    expect(subQuery.filters.in.find(([c]) => c === 'status')[1].sort()).toEqual(['authorized', 'payment_failed']);
    expect(r.body.excluded_active_debit).toBe(2);
    expect(r.body.sent).toBe(2);
    expect(claimsOf(db).map((c) => c.p_profile_id).sort()).toEqual(['p3', 'p4']);
    expect(mail).toHaveBeenCalledTimes(2);
  });

  it('fails closed with 502 and sends/claims nothing when the subscription query errors', async () => {
    const { ctx, db, mail, waha } = makeCtx({
      invoices: [invoiceOf(1)],
      profiles: [profileOf(1)],
      subscriptionError: { message: 'db down' },
    });
    const r = await sendCashLinksForPeriod(ctx, { period: PERIOD, dryRun: false });
    expect(r.status).toBe(502);
    expect(r.body.ok).toBe(false);
    expect(db.rpcCalls).toHaveLength(0);
    expect(mail).not.toHaveBeenCalled();
    expect(waha.sendText).not.toHaveBeenCalled();
  });

  it('returns 502 without sending when the invoices query errors', async () => {
    const { ctx, db, mail } = makeCtx({ invoiceError: { message: 'db down' } });
    const r = await sendCashLinksForPeriod(ctx, { period: PERIOD, dryRun: false });
    expect(r.status).toBe(502);
    expect(db.rpcCalls).toHaveLength(0);
    expect(mail).not.toHaveBeenCalled();
  });

  it('sends nothing for an invoice whose claim returns false and counts it already_notified', async () => {
    const { ctx, db, mail, waha } = makeCtx({
      invoices: [invoiceOf(1), invoiceOf(2)],
      profiles: [profileOf(1), profileOf(2)],
      claims: { inv1: false },
    });
    const r = await sendCashLinksForPeriod(ctx, { period: PERIOD, dryRun: false });
    expect(r.body).toMatchObject({ total: 2, sent: 1, already_notified: 1, failed: 0 });
    expect(mail).toHaveBeenCalledTimes(1);
    expect(mail.mock.calls[0][0].to).toBe('afiliado2@example.com');
    expect(waha.sendText).toHaveBeenCalledTimes(1);
    expect(finishes(db).map((f) => f.p_invoice_id)).toEqual(['inv2']);
  });

  it('sends both email and WhatsApp with the period and the /payments link, then finishes as sent', async () => {
    const { ctx, db, mail, waha } = makeCtx({ invoices: [invoiceOf(1)], profiles: [profileOf(1)] });
    const r = await sendCashLinksForPeriod(ctx, { period: PERIOD, dryRun: false });
    expect(r.body.sent).toBe(1);

    const email = mail.mock.calls[0][0];
    expect(email.to).toBe('afiliado1@example.com');
    expect(email.subject).toContain(PERIOD);
    expect(email.text).toContain(PERIOD);
    expect(email.text).toContain(LINK);
    expect(email.html).toContain(LINK);

    const wa = waha.sendText.mock.calls[0][0];
    expect(wa.text).toContain(PERIOD);
    expect(wa.text).toContain(LINK);
    expect(wa.text).toContain('Nombre1');

    expect(finishes(db)).toEqual([
      { p_invoice_id: 'inv1', p_status: 'sent', p_email_status: 'sent', p_whatsapp_status: 'sent' },
    ]);
  });

  it('skips the channel without a contact and sends the other', async () => {
    const { ctx, db, mail, waha } = makeCtx({
      invoices: [invoiceOf(1)],
      profiles: [profileOf(1, { phone: null })],
    });
    const r = await sendCashLinksForPeriod(ctx, { period: PERIOD, dryRun: false });
    expect(r.body).toMatchObject({ sent: 1, skipped: 0, failed: 0 });
    expect(mail).toHaveBeenCalledTimes(1);
    expect(waha.sendText).not.toHaveBeenCalled();
    expect(finishes(db)[0]).toMatchObject({ p_status: 'sent', p_email_status: 'sent', p_whatsapp_status: 'skipped' });
  });

  it('marks the invoice skipped when the affiliate has no contact at all', async () => {
    const { ctx, db, mail, waha } = makeCtx({
      invoices: [invoiceOf(1)],
      profiles: [profileOf(1, { phone: null, email: null })],
    });
    const r = await sendCashLinksForPeriod(ctx, { period: PERIOD, dryRun: false });
    expect(r.body).toMatchObject({ sent: 0, skipped: 1, failed: 0 });
    expect(mail).not.toHaveBeenCalled();
    expect(waha.sendText).not.toHaveBeenCalled();
    expect(finishes(db)).toEqual([
      { p_invoice_id: 'inv1', p_status: 'skipped', p_email_status: 'skipped', p_whatsapp_status: 'skipped' },
    ]);
  });

  it('marks failed (re-claimable) when every attempted channel fails', async () => {
    const sendMail = vi.fn().mockRejectedValue(new Error('smtp down'));
    const waha = { isSessionReady: vi.fn().mockResolvedValue(false), sendText: vi.fn() };
    const { ctx, db } = makeCtx({ invoices: [invoiceOf(1)], profiles: [profileOf(1)] }, { sendMail, waha });
    const r = await sendCashLinksForPeriod(ctx, { period: PERIOD, dryRun: false });
    expect(r.body).toMatchObject({ sent: 0, failed: 1 });
    expect(finishes(db)).toEqual([
      { p_invoice_id: 'inv1', p_status: 'failed', p_email_status: 'failed', p_whatsapp_status: 'failed' },
    ]);
  });

  it('counts the invoice sent when one channel succeeds and the other fails (no double send later)', async () => {
    const waha = { isSessionReady: vi.fn().mockResolvedValue(false), sendText: vi.fn() };
    const { ctx, db } = makeCtx({ invoices: [invoiceOf(1)], profiles: [profileOf(1)] }, { waha });
    const r = await sendCashLinksForPeriod(ctx, { period: PERIOD, dryRun: false });
    expect(r.body).toMatchObject({ sent: 1, failed: 0 });
    expect(finishes(db)[0]).toMatchObject({ p_status: 'sent', p_email_status: 'sent', p_whatsapp_status: 'failed' });
  });

  it('one recipient throwing does not stop the others and is marked failed', async () => {
    const sendMail = vi.fn()
      .mockImplementationOnce(() => { throw new Error('sync explosion'); })
      .mockResolvedValue({});
    const { ctx, db } = makeCtx({
      invoices: [invoiceOf(1), invoiceOf(2), invoiceOf(3)],
      profiles: [profileOf(1, { phone: null }), profileOf(2), profileOf(3)],
      claimThrows: ['inv2'],
    }, { sendMail });
    const r = await sendCashLinksForPeriod(ctx, { period: PERIOD, dryRun: false });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ total: 3, sent: 1, failed: 2 });
    const byInvoice = Object.fromEntries(finishes(db).map((f) => [f.p_invoice_id, f.p_status]));
    expect(byInvoice.inv1).toBe('failed');
    expect(byInvoice.inv3).toBe('sent');
  });

  it('survives a finish call that throws and still processes the rest', async () => {
    const { ctx, mail } = makeCtx({
      invoices: [invoiceOf(1), invoiceOf(2)],
      profiles: [profileOf(1), profileOf(2)],
      finishThrows: ['inv1'],
    });
    const r = await sendCashLinksForPeriod(ctx, { period: PERIOD, dryRun: false });
    expect(r.status).toBe(200);
    expect(r.body.failed).toBe(1);
    expect(r.body.sent).toBe(1);
    expect(mail).toHaveBeenCalledTimes(2);
  });

  it('dryRun claims, sends and finishes nothing and exposes no full contact data', async () => {
    const { ctx, db, mail, waha } = makeCtx({
      invoices: [invoiceOf(1), invoiceOf(2), invoiceOf(3)],
      profiles: [profileOf(1), profileOf(2, { email: null, phone: null }), profileOf(3)],
      subscriptions: [{ profile_id: 'p3', status: 'authorized' }],
    });
    const r = await sendCashLinksForPeriod(ctx, { period: PERIOD, dryRun: true });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ ok: true, period: PERIOD, dryRun: true, total: 3, excluded_active_debit: 1, truncated: false });
    expect(db.rpcCalls).toHaveLength(0);
    expect(mail).not.toHaveBeenCalled();
    expect(ctx.createMailTransporter).not.toHaveBeenCalled();
    expect(waha.sendText).not.toHaveBeenCalled();
    expect(waha.isSessionReady).not.toHaveBeenCalled();

    const serialized = JSON.stringify(r.body);
    expect(serialized).not.toContain('afiliado1@example.com');
    expect(serialized).not.toContain('5555-123');
    expect(serialized).not.toContain('1111'); // raw digits of a phone
    expect(Array.isArray(r.body.candidates)).toBe(true);
    expect(r.body.candidates).toHaveLength(2);
  });

  it('caps one call at 500 invoices and reports truncated', async () => {
    const invoices = Array.from({ length: 501 }, (_, i) => invoiceOf(i + 1));
    const profiles = Array.from({ length: 501 }, (_, i) => profileOf(i + 1));
    const { ctx, db } = makeCtx({ invoices, profiles });
    const r = await sendCashLinksForPeriod(ctx, { period: PERIOD, dryRun: true });
    expect(r.body.total).toBe(500);
    expect(r.body.truncated).toBe(true);
    expect(db.rpcCalls).toHaveLength(0);
  });

  it('does not report truncated at exactly 500 invoices', async () => {
    const invoices = Array.from({ length: 500 }, (_, i) => invoiceOf(i + 1));
    const profiles = Array.from({ length: 500 }, (_, i) => profileOf(i + 1));
    const { ctx } = makeCtx({ invoices, profiles });
    const r = await sendCashLinksForPeriod(ctx, { period: PERIOD, dryRun: true });
    expect(r.body.total).toBe(500);
    expect(r.body.truncated).toBe(false);
  });

  it('summary counts add up across mixed outcomes', async () => {
    const { ctx } = makeCtx({
      invoices: [invoiceOf(1), invoiceOf(2), invoiceOf(3), invoiceOf(4), invoiceOf(5)],
      profiles: [
        profileOf(1),
        profileOf(2),
        profileOf(3, { email: null, phone: null }),
        profileOf(4),
        profileOf(5),
      ],
      subscriptions: [{ profile_id: 'p5', status: 'authorized' }],
      claims: { inv2: false },
    });
    const r = await sendCashLinksForPeriod(ctx, { period: PERIOD, dryRun: false });
    expect(r.body).toEqual({
      ok: true,
      period: PERIOD,
      dryRun: false,
      total: 5,
      sent: 2,
      skipped: 1,
      failed: 0,
      already_notified: 1,
      excluded_active_debit: 1,
      truncated: false,
    });
  });

  it('never throws: an unexpected error becomes a 500 body', async () => {
    const r = await sendCashLinksForPeriod({ supabaseAdmin: { from() { throw new Error('kaboom'); } }, publicAppUrl: 'https://app.test' }, { period: PERIOD, dryRun: false });
    expect(r.status).toBe(500);
    expect(r.body.ok).toBe(false);
  });
});
