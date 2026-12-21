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

// What list_cash_link_candidates returns per affiliate (the DB already applied
// the owed / active-debit / cancelled / already-notified rules).
function candOf(n, over = {}) {
  return { profile_id: `p${n}`, period: PERIOD, amount: 45000, ...over };
}

/**
 * Query double. The candidates RPC is canned (the rules live in the DB and are
 * proven by pgTAP); the double records every call so the tests prove which
 * RPCs run, with which arguments, and that nothing else is queried.
 */
function createDb({
  candidates = [],
  totalOwed,
  excludedActiveDebit = 0,
  truncated = false,
  candidatesError = null,
  candidatesResult,
  profiles = [],
  profileError = null,
  claims = {},
  claimThrows = [],
  finishThrows = [],
} = {}) {
  const rpcCalls = [];
  const queries = [];
  const db = {
    rpcCalls,
    queries,
    from(table) {
      const filters = { eq: [], in: [] };
      const run = () => {
        queries.push({ table, filters });
        if (table === 'profiles') {
          if (profileError) return { data: null, error: profileError };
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
        then: (resolve, reject) => Promise.resolve(run()).then(resolve, reject),
      };
      return chain;
    },
    async rpc(name, args) {
      rpcCalls.push({ name, args });
      if (name === 'list_cash_link_candidates') {
        if (candidatesError) return { data: null, error: candidatesError };
        if (candidatesResult !== undefined) return { data: candidatesResult, error: null };
        return {
          data: {
            candidates,
            total_owed: totalOwed ?? candidates.length,
            excluded_active_debit: excludedActiveDebit,
            truncated,
          },
          error: null,
        };
      }
      if (name === 'claim_cash_link_period_notification') {
        if (claimThrows.includes(args.p_profile_id)) throw new Error('boom claim');
        return { data: claims[args.p_profile_id] ?? true, error: null };
      }
      if (name === 'finish_cash_link_period_notification') {
        if (finishThrows.includes(args.p_profile_id)) throw new Error('boom finish');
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

const finishes = (db) => db.rpcCalls.filter((c) => c.name === 'finish_cash_link_period_notification').map((c) => c.args);
const claimsOf = (db) => db.rpcCalls.filter((c) => c.name === 'claim_cash_link_period_notification').map((c) => c.args);

describe('sendCashLinksForPeriod', () => {
  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  it.each([undefined, '', '2026-13', '2026-00', '26-12', '2026-1', '2026-12-01', 202612])('rejects period %j with 400 and does nothing', async (period) => {
    const { ctx, db, mail } = makeCtx({ candidates: [candOf(1)], profiles: [profileOf(1)] });
    const r = await sendCashLinksForPeriod(ctx, { period, dryRun: false });
    expect(r.status).toBe(400);
    expect(r.body.ok).toBe(false);
    expect(typeof r.body.error).toBe('string');
    expect(db.queries).toHaveLength(0);
    expect(db.rpcCalls).toHaveLength(0);
    expect(mail).not.toHaveBeenCalled();
  });

  it('S4: asks the DB for the owing affiliates (no invoices table involved), capped at 500', async () => {
    const { ctx, db } = makeCtx({ candidates: [candOf(1)], profiles: [profileOf(1)] });
    await sendCashLinksForPeriod(ctx, { period: PERIOD, dryRun: false });
    expect(db.rpcCalls[0]).toEqual({ name: 'list_cash_link_candidates', args: { p_period: PERIOD, p_limit: 500 } });
    expect(db.queries.map((q) => q.table)).toEqual(['profiles']);
  });

  it('S1/S4: sends to an affiliate who owes with NO invoice, claiming by (profile, period) and using the candidate period', async () => {
    const { ctx, db, mail, waha } = makeCtx({
      candidates: [candOf(1, { period: '2026-11' })],
      profiles: [profileOf(1)],
    });
    const r = await sendCashLinksForPeriod(ctx, { period: PERIOD, dryRun: false });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ ok: true, period: PERIOD, dryRun: false, total: 1, sent: 1, skipped: 0, failed: 0, already_notified: 0, excluded_active_debit: 0, truncated: false });
    expect(claimsOf(db)).toEqual([{ p_profile_id: 'p1', p_period: '2026-11' }]);
    expect(mail.mock.calls[0][0].text).toContain('cuota 2026-11');
    expect(waha.sendText.mock.calls[0][0].text).toContain('cuota 2026-11');
    expect(db.rpcCalls.some((c) => c.name === 'claim_cash_link_notification' || c.name === 'finish_cash_link_notification')).toBe(false);
  });

  it('only messages the candidates the DB returned (nothing for anyone else)', async () => {
    const { ctx, db, mail } = makeCtx({
      candidates: [candOf(2)],
      profiles: [profileOf(1), profileOf(2), profileOf(3)],
    });
    await sendCashLinksForPeriod(ctx, { period: PERIOD, dryRun: false });
    expect(claimsOf(db).map((c) => c.p_profile_id)).toEqual(['p2']);
    expect(mail).toHaveBeenCalledTimes(1);
    expect(mail.mock.calls[0][0].to).toBe('afiliado2@example.com');
  });

  it('reports excluded_active_debit from the DB', async () => {
    const { ctx } = makeCtx({ candidates: [candOf(1)], profiles: [profileOf(1)], excludedActiveDebit: 3 });
    const r = await sendCashLinksForPeriod(ctx, { period: PERIOD, dryRun: false });
    expect(r.body.excluded_active_debit).toBe(3);
  });

  it('fails closed with 502 and sends/claims nothing when the candidates RPC errors', async () => {
    const { ctx, db, mail, waha } = makeCtx({
      candidates: [candOf(1)],
      profiles: [profileOf(1)],
      candidatesError: { message: 'db down' },
    });
    const r = await sendCashLinksForPeriod(ctx, { period: PERIOD, dryRun: false });
    expect(r.status).toBe(502);
    expect(r.body.ok).toBe(false);
    expect(claimsOf(db)).toHaveLength(0);
    expect(finishes(db)).toHaveLength(0);
    expect(mail).not.toHaveBeenCalled();
    expect(waha.sendText).not.toHaveBeenCalled();
  });

  it.each([null, 'nope', { candidates: 'x' }])('fails closed with 502 on a malformed candidates result %j', async (candidatesResult) => {
    const { ctx, db, mail } = makeCtx({ candidatesResult, profiles: [profileOf(1)] });
    const r = await sendCashLinksForPeriod(ctx, { period: PERIOD, dryRun: false });
    expect(r.status).toBe(502);
    expect(claimsOf(db)).toHaveLength(0);
    expect(mail).not.toHaveBeenCalled();
  });

  it('returns 502 without sending when the profiles query errors', async () => {
    const { ctx, db, mail } = makeCtx({ candidates: [candOf(1)], profileError: { message: 'db down' } });
    const r = await sendCashLinksForPeriod(ctx, { period: PERIOD, dryRun: false });
    expect(r.status).toBe(502);
    expect(claimsOf(db)).toHaveLength(0);
    expect(mail).not.toHaveBeenCalled();
  });

  it('sends nothing for a candidate whose claim returns false and counts it already_notified', async () => {
    const { ctx, db, mail, waha } = makeCtx({
      candidates: [candOf(1), candOf(2)],
      profiles: [profileOf(1), profileOf(2)],
      claims: { p1: false },
    });
    const r = await sendCashLinksForPeriod(ctx, { period: PERIOD, dryRun: false });
    expect(r.body).toMatchObject({ total: 2, sent: 1, already_notified: 1, failed: 0 });
    expect(mail).toHaveBeenCalledTimes(1);
    expect(mail.mock.calls[0][0].to).toBe('afiliado2@example.com');
    expect(waha.sendText).toHaveBeenCalledTimes(1);
    expect(finishes(db).map((f) => f.p_profile_id)).toEqual(['p2']);
  });

  it('sends both email and WhatsApp with the period and the /payments link, then finishes as sent', async () => {
    const { ctx, db, mail, waha } = makeCtx({ candidates: [candOf(1)], profiles: [profileOf(1)] });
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
      { p_profile_id: 'p1', p_period: PERIOD, p_status: 'sent', p_email_status: 'sent', p_whatsapp_status: 'sent' },
    ]);
  });

  it('skips the channel without a contact and sends the other', async () => {
    const { ctx, db, mail, waha } = makeCtx({
      candidates: [candOf(1)],
      profiles: [profileOf(1, { phone: null })],
    });
    const r = await sendCashLinksForPeriod(ctx, { period: PERIOD, dryRun: false });
    expect(r.body).toMatchObject({ sent: 1, skipped: 0, failed: 0 });
    expect(mail).toHaveBeenCalledTimes(1);
    expect(waha.sendText).not.toHaveBeenCalled();
    expect(finishes(db)[0]).toMatchObject({ p_status: 'sent', p_email_status: 'sent', p_whatsapp_status: 'skipped' });
  });

  it('marks the notification skipped when the affiliate has no contact at all', async () => {
    const { ctx, db, mail, waha } = makeCtx({
      candidates: [candOf(1)],
      profiles: [profileOf(1, { phone: null, email: null })],
    });
    const r = await sendCashLinksForPeriod(ctx, { period: PERIOD, dryRun: false });
    expect(r.body).toMatchObject({ sent: 0, skipped: 1, failed: 0 });
    expect(mail).not.toHaveBeenCalled();
    expect(waha.sendText).not.toHaveBeenCalled();
    expect(finishes(db)).toEqual([
      { p_profile_id: 'p1', p_period: PERIOD, p_status: 'skipped', p_email_status: 'skipped', p_whatsapp_status: 'skipped' },
    ]);
  });

  it('marks failed (re-claimable) when every attempted channel fails', async () => {
    const sendMail = vi.fn().mockRejectedValue(new Error('smtp down'));
    const waha = { isSessionReady: vi.fn().mockResolvedValue(false), sendText: vi.fn() };
    const { ctx, db } = makeCtx({ candidates: [candOf(1)], profiles: [profileOf(1)] }, { sendMail, waha });
    const r = await sendCashLinksForPeriod(ctx, { period: PERIOD, dryRun: false });
    expect(r.body).toMatchObject({ sent: 0, failed: 1 });
    expect(finishes(db)).toEqual([
      { p_profile_id: 'p1', p_period: PERIOD, p_status: 'failed', p_email_status: 'failed', p_whatsapp_status: 'failed' },
    ]);
  });

  it('counts it sent when one channel succeeds and the other fails (no double send later)', async () => {
    const waha = { isSessionReady: vi.fn().mockResolvedValue(false), sendText: vi.fn() };
    const { ctx, db } = makeCtx({ candidates: [candOf(1)], profiles: [profileOf(1)] }, { waha });
    const r = await sendCashLinksForPeriod(ctx, { period: PERIOD, dryRun: false });
    expect(r.body).toMatchObject({ sent: 1, failed: 0 });
    expect(finishes(db)[0]).toMatchObject({ p_status: 'sent', p_email_status: 'sent', p_whatsapp_status: 'failed' });
  });

  it('one recipient throwing does not stop the others and is marked failed', async () => {
    const sendMail = vi.fn()
      .mockImplementationOnce(() => { throw new Error('sync explosion'); })
      .mockResolvedValue({});
    const { ctx, db } = makeCtx({
      candidates: [candOf(1), candOf(2), candOf(3)],
      profiles: [profileOf(1, { phone: null }), profileOf(2), profileOf(3)],
      claimThrows: ['p2'],
    }, { sendMail });
    const r = await sendCashLinksForPeriod(ctx, { period: PERIOD, dryRun: false });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ total: 3, sent: 1, failed: 2 });
    const byProfile = Object.fromEntries(finishes(db).map((f) => [f.p_profile_id, f.p_status]));
    expect(byProfile.p1).toBe('failed');
    expect(byProfile.p3).toBe('sent');
  });

  it('survives a finish call that throws and still processes the rest', async () => {
    const { ctx, mail } = makeCtx({
      candidates: [candOf(1), candOf(2)],
      profiles: [profileOf(1), profileOf(2)],
      finishThrows: ['p1'],
    });
    const r = await sendCashLinksForPeriod(ctx, { period: PERIOD, dryRun: false });
    expect(r.status).toBe(200);
    expect(r.body.failed).toBe(1);
    expect(r.body.sent).toBe(1);
    expect(mail).toHaveBeenCalledTimes(2);
  });

  it('dryRun claims, sends and finishes nothing and exposes no full contact data', async () => {
    const { ctx, db, mail, waha } = makeCtx({
      candidates: [candOf(1), candOf(2)],
      profiles: [profileOf(1), profileOf(2, { email: null, phone: null })],
      excludedActiveDebit: 1,
    });
    const r = await sendCashLinksForPeriod(ctx, { period: PERIOD, dryRun: true });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ ok: true, period: PERIOD, dryRun: true, total: 2, excluded_active_debit: 1, truncated: false });
    expect(claimsOf(db)).toHaveLength(0);
    expect(finishes(db)).toHaveLength(0);
    expect(db.rpcCalls.map((c) => c.name)).toEqual(['list_cash_link_candidates']);
    expect(mail).not.toHaveBeenCalled();
    expect(ctx.createMailTransporter).not.toHaveBeenCalled();
    expect(waha.sendText).not.toHaveBeenCalled();
    expect(waha.isSessionReady).not.toHaveBeenCalled();

    const serialized = JSON.stringify(r.body);
    expect(serialized).not.toContain('afiliado1@example.com');
    expect(serialized).not.toContain('5555-123');
    expect(serialized).not.toContain('1111'); // raw digits of a phone
    expect(r.body.candidates).toHaveLength(2);
    expect(r.body.candidates[0]).toMatchObject({ profile_id: 'p1', period: PERIOD, amount: 45000, has_contact: true });
    expect(r.body.candidates[1]).toMatchObject({ profile_id: 'p2', has_contact: false });
  });

  it('reports truncated from the DB and total as the candidates handled', async () => {
    const candidates = Array.from({ length: 500 }, (_, i) => candOf(i + 1));
    const profiles = Array.from({ length: 500 }, (_, i) => profileOf(i + 1));
    const { ctx, db } = makeCtx({ candidates, profiles, truncated: true });
    const r = await sendCashLinksForPeriod(ctx, { period: PERIOD, dryRun: true });
    expect(r.body.total).toBe(500);
    expect(r.body.truncated).toBe(true);
    expect(claimsOf(db)).toHaveLength(0);
  });

  it('does not report truncated when the DB does not', async () => {
    const { ctx } = makeCtx({ candidates: [candOf(1)], profiles: [profileOf(1)] });
    const r = await sendCashLinksForPeriod(ctx, { period: PERIOD, dryRun: true });
    expect(r.body.truncated).toBe(false);
  });

  it('summary counts add up across mixed outcomes', async () => {
    const { ctx } = makeCtx({
      candidates: [candOf(1), candOf(2), candOf(3), candOf(4)],
      profiles: [profileOf(1), profileOf(2), profileOf(3, { email: null, phone: null }), profileOf(4)],
      excludedActiveDebit: 1,
      claims: { p2: false },
    });
    const r = await sendCashLinksForPeriod(ctx, { period: PERIOD, dryRun: false });
    expect(r.body).toEqual({
      ok: true,
      period: PERIOD,
      dryRun: false,
      total: 4,
      sent: 2,
      skipped: 1,
      failed: 0,
      already_notified: 1,
      excluded_active_debit: 1,
      truncated: false,
    });
  });

  it('never throws: an unexpected error becomes a 500 body', async () => {
    const r = await sendCashLinksForPeriod({ supabaseAdmin: { rpc() { throw new Error('kaboom'); } }, publicAppUrl: 'https://app.test' }, { period: PERIOD, dryRun: false });
    expect(r.status).toBe(500);
    expect(r.body.ok).toBe(false);
  });
});
