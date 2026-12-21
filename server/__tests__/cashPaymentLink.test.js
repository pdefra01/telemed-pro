import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../advisorAffiliateAccess.js', () => ({ authorizeAdvisorAccess: vi.fn() }));

import { authorizeAdvisorAccess } from '../advisorAffiliateAccess.js';
import { sendCashPaymentLink } from '../cashPaymentLink.js';

const inserts = [];
const PROFILE = { id: 'p1', first_name: 'Ana', last_name: 'Pérez', full_name: 'Ana Pérez', email: 'ana@example.com', phone: '+54 9 11 5555-1234' };
const OWED = { owed: true, reason: 'window_period', period: '2026-12', amount: 45000, invoice_id: null, source: 'window' };
const notOwed = (reason) => ({ owed: false, reason, period: null, amount: null, invoice_id: null, source: null });
const rpcCalls = [];
const LINK = 'https://app.test/#/payments';

function createDb({ profile = PROFILE, owed = OWED, rpcError = null, rpcThrows = false, insertError = null } = {}) {
  return {
    async rpc(name, args) {
      rpcCalls.push({ name, args });
      if (rpcThrows) throw new Error('rpc down');
      return { data: rpcError ? null : owed, error: rpcError };
    },
    from(table) {
      const chain = {
        select: () => chain,
        eq: () => chain,
        in: () => chain,
        order: () => chain,
        limit: () => chain,
        maybeSingle: async () => ({
          data: table === 'profiles' ? profile : null,
          error: null,
        }),
        insert: async (row) => { inserts.push({ table, row }); return { error: insertError }; },
      };
      return chain;
    },
  };
}

function makeCtx(opts = {}, { waha, sendMail } = {}) {
  const mail = sendMail ?? vi.fn().mockResolvedValue({});
  return {
    mail,
    ctx: {
      supabaseAdmin: createDb(opts),
      publicAppUrl: 'https://app.test',
      createMailTransporter: vi.fn(async () => ({ sendMail: mail })),
      fromAddress: 'no-reply@medinex.com',
      waha: waha === undefined ? { isSessionReady: vi.fn().mockResolvedValue(true), sendText: vi.fn().mockResolvedValue({}) } : waha,
    },
  };
}

const advisor = { callerId: 'adv-1', callerRole: 'advisor', profileId: 'p1' };

describe('sendCashPaymentLink', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    inserts.length = 0;
    rpcCalls.length = 0;
    authorizeAdvisorAccess.mockResolvedValue({ ok: true, advisorId: 'adv-1' });
  });

  it('rejects an unknown channel with 400 before touching anything', async () => {
    const { ctx } = makeCtx();
    const r = await sendCashPaymentLink(ctx, { ...advisor, channel: 'sms' });
    expect(r.status).toBe(400);
    expect(r.body.ok).toBe(false);
    expect(authorizeAdvisorAccess).not.toHaveBeenCalled();
    expect(inserts).toEqual([]);
  });

  it('returns the guard failure untouched and sends and audits nothing', async () => {
    const denied = { ok: false, status: 403, body: { ok: false, error: 'No tenés acceso a este afiliado.' } };
    authorizeAdvisorAccess.mockResolvedValue(denied);
    const { ctx, mail } = makeCtx();
    const r = await sendCashPaymentLink(ctx, { ...advisor, channel: 'whatsapp' });
    expect(r).toEqual({ status: 403, body: denied.body });
    expect(ctx.waha.sendText).not.toHaveBeenCalled();
    expect(mail).not.toHaveBeenCalled();
    expect(inserts).toEqual([]);
  });

  it('uses the same guard for supervisors', async () => {
    const { ctx } = makeCtx();
    await sendCashPaymentLink(ctx, { callerId: 's1', callerRole: 'supervisor', profileId: 'p1', channel: 'copy' });
    expect(authorizeAdvisorAccess).toHaveBeenCalledWith(ctx, { callerId: 's1', profileId: 'p1' });
  });

  it('denies an unknown caller role without sending', async () => {
    const { ctx } = makeCtx();
    const r = await sendCashPaymentLink(ctx, { callerId: 'x', callerRole: 'patient', profileId: 'p1', channel: 'copy' });
    expect(r.status).toBe(403);
    expect(inserts).toEqual([]);
  });

  it('admin skips the ownership guard and is audited', async () => {
    const { ctx } = makeCtx();
    const r = await sendCashPaymentLink(ctx, { callerId: 'adm-1', callerRole: 'admin', profileId: 'p1', channel: 'copy' });
    expect(r).toEqual({ status: 200, body: { ok: true, url: LINK } });
    expect(authorizeAdvisorAccess).not.toHaveBeenCalled();
    expect(inserts).toEqual([{
      table: 'payment_link_dispatches',
      row: { actor_id: 'adm-1', profile_id: 'p1', channel: 'copy', delivered: true },
    }]);
  });

  it('404 when the affiliate does not exist', async () => {
    const { ctx } = makeCtx({ profile: null });
    const r = await sendCashPaymentLink(ctx, { ...advisor, channel: 'copy' });
    expect(r.status).toBe(404);
    expect(inserts).toEqual([]);
  });

  it('S1: sends with NO issued invoice when the cuota is owed (window), using the RPC period', async () => {
    const { ctx } = makeCtx({ owed: OWED });
    const r = await sendCashPaymentLink(ctx, { ...advisor, channel: 'whatsapp' });
    expect(r.status).toBe(200);
    expect(rpcCalls).toEqual([{ name: 'cash_owed_cuota', args: { p_profile_id: 'p1' } }]);
    expect(ctx.waha.sendText.mock.calls[0][0].text).toContain('tu cuota 2026-12');
  });

  it.each([
    ['active_debit', 'El afiliado tiene el débito automático activo.'],
    ['nothing_unpaid', 'No hay una cuota para pagar.'],
    ['no_plan', 'No hay una cuota para pagar.'],
    ['bonus_month', 'Este mes no tiene cuota para pagar.'],
    ['cancelled_affiliate', 'El afiliado no permite pagos en este momento.'],
    ['suspended', 'El afiliado no permite pagos en este momento.'],
    ['expired_window', 'No se puede pagar esta cuota en efectivo.'],
    ['block_plan_unsupported', 'No se puede pagar esta cuota en efectivo.'],
    ['some_future_reason', 'No se puede pagar esta cuota en efectivo.'],
  ])('409 when not owed (%s), sending and auditing nothing', async (reason, message) => {
    const { ctx, mail } = makeCtx({ owed: notOwed(reason) });
    const r = await sendCashPaymentLink(ctx, { ...advisor, channel: 'email' });
    expect(r).toEqual({ status: 409, body: { ok: false, error: message } });
    expect(mail).not.toHaveBeenCalled();
    expect(ctx.waha.sendText).not.toHaveBeenCalled();
    expect(inserts).toEqual([]);
  });

  it('fails closed (502) and sends nothing when the owed RPC errors', async () => {
    const { ctx, mail } = makeCtx({ rpcError: { message: 'db down' } });
    const r = await sendCashPaymentLink(ctx, { ...advisor, channel: 'whatsapp' });
    expect(r.status).toBe(502);
    expect(r.body.ok).toBe(false);
    expect(mail).not.toHaveBeenCalled();
    expect(ctx.waha.sendText).not.toHaveBeenCalled();
    expect(inserts).toEqual([]);
  });

  it('fails closed on an empty RPC result, even for the copy channel', async () => {
    const { ctx } = makeCtx({ owed: null });
    const r = await sendCashPaymentLink(ctx, { ...advisor, channel: 'copy' });
    expect(r.status).toBe(502);
    expect(inserts).toEqual([]);
  });

  it('fails closed when the owed RPC throws', async () => {
    const { ctx } = makeCtx({ rpcThrows: true });
    const r = await sendCashPaymentLink(ctx, { ...advisor, channel: 'copy' });
    expect(r.status).toBe(500);
    expect(r.body.ok).toBe(false);
    expect(inserts).toEqual([]);
  });

  it('copy returns the url and sends nothing', async () => {
    const { ctx, mail } = makeCtx();
    const r = await sendCashPaymentLink(ctx, { ...advisor, channel: 'copy' });
    expect(r).toEqual({ status: 200, body: { ok: true, url: LINK } });
    expect(mail).not.toHaveBeenCalled();
    expect(ctx.waha.sendText).not.toHaveBeenCalled();
    expect(inserts[0].row).toEqual({ actor_id: 'adv-1', profile_id: 'p1', channel: 'copy', delivered: true });
  });

  it('whatsapp sends greeting, period, instruction and exact link, and audits', async () => {
    const { ctx } = makeCtx();
    const r = await sendCashPaymentLink(ctx, { ...advisor, channel: 'whatsapp' });
    expect(r.status).toBe(200);
    expect(r.body.ok).toBe(true);
    const { phone, text } = ctx.waha.sendText.mock.calls[0][0];
    expect(phone).toBeTruthy();
    expect(text).toContain('Hola Ana');
    expect(text).toContain('ya podés pagar tu cuota 2026-12 de Medinex en efectivo en Rapipago o Pago Fácil');
    expect(text).toContain('Ingresá, elegí la sucursal y mostrá el código en ventanilla');
    expect(text).toContain(LINK);
    expect(inserts).toEqual([{
      table: 'payment_link_dispatches',
      row: { actor_id: 'adv-1', profile_id: 'p1', channel: 'whatsapp', delivered: true },
    }]);
  });

  it('email sends to the affiliate with period and link', async () => {
    const { ctx, mail } = makeCtx();
    const r = await sendCashPaymentLink(ctx, { ...advisor, channel: 'email' });
    expect(r.status).toBe(200);
    const msg = mail.mock.calls[0][0];
    expect(msg.to).toBe('ana@example.com');
    expect(msg.text).toContain('2026-12');
    expect(msg.text).toContain(LINK);
    expect(msg.html).toContain(LINK);
    expect(msg.html).toContain('Ingresá, elegí la sucursal y mostrá el código en ventanilla');
    expect(inserts[0].row).toEqual({ actor_id: 'adv-1', profile_id: 'p1', channel: 'email', delivered: true });
  });

  it('escapes HTML in the email', async () => {
    const { ctx, mail } = makeCtx({ profile: { ...PROFILE, first_name: '<b>Ana</b>' }, owed: { ...OWED, period: '<i>2026</i>' } });
    await sendCashPaymentLink(ctx, { ...advisor, channel: 'email' });
    const { html } = mail.mock.calls[0][0];
    expect(html).toContain('&lt;b&gt;Ana&lt;/b&gt;');
    expect(html).toContain('&lt;i&gt;2026&lt;/i&gt;');
    expect(html).not.toContain('<b>Ana</b>');
    expect(html).not.toContain('<i>2026</i>');
  });

  it('422 when the phone is missing, sending nothing', async () => {
    const { ctx } = makeCtx({ profile: { ...PROFILE, phone: null } });
    const r = await sendCashPaymentLink(ctx, { ...advisor, channel: 'whatsapp' });
    expect(r.status).toBe(422);
    expect(r.body.ok).toBe(false);
    expect(r.body.error).toMatch(/teléfono/);
    expect(ctx.waha.sendText).not.toHaveBeenCalled();
  });

  it('422 when the email is missing, sending nothing', async () => {
    const { ctx, mail } = makeCtx({ profile: { ...PROFILE, email: ' ' } });
    const r = await sendCashPaymentLink(ctx, { ...advisor, channel: 'email' });
    expect(r.status).toBe(422);
    expect(r.body.error).toMatch(/email/);
    expect(mail).not.toHaveBeenCalled();
  });

  it('502 when WhatsApp is not configured, session not ready or send fails; audit delivered=false', async () => {
    const none = makeCtx({}, { waha: null });
    expect((await sendCashPaymentLink(none.ctx, { ...advisor, channel: 'whatsapp' })).status).toBe(502);

    const notReady = makeCtx({}, { waha: { isSessionReady: vi.fn().mockResolvedValue(false), sendText: vi.fn() } });
    expect((await sendCashPaymentLink(notReady.ctx, { ...advisor, channel: 'whatsapp' })).status).toBe(502);
    expect(notReady.ctx.waha.sendText).not.toHaveBeenCalled();

    inserts.length = 0;
    const boom = makeCtx({}, { waha: { isSessionReady: vi.fn().mockResolvedValue(true), sendText: vi.fn().mockRejectedValue(new Error('x')) } });
    const r = await sendCashPaymentLink(boom.ctx, { ...advisor, channel: 'whatsapp' });
    expect(r.status).toBe(502);
    expect(r.body.ok).toBe(false);
    expect(inserts[0].row.delivered).toBe(false);
  });

  it('502 when the email transport fails', async () => {
    const { ctx } = makeCtx({}, { sendMail: vi.fn().mockRejectedValue(new Error('smtp')) });
    const r = await sendCashPaymentLink(ctx, { ...advisor, channel: 'email' });
    expect(r.status).toBe(502);
  });

  it('an audit failure never fails the response', async () => {
    const { ctx } = makeCtx({ insertError: { message: 'boom' } });
    const r = await sendCashPaymentLink(ctx, { ...advisor, channel: 'copy' });
    expect(r.status).toBe(200);
  });

  it('never throws: a guard exception becomes 500', async () => {
    authorizeAdvisorAccess.mockRejectedValue(new Error('db down'));
    const { ctx } = makeCtx();
    const r = await sendCashPaymentLink(ctx, { ...advisor, channel: 'copy' });
    expect(r.status).toBe(500);
    expect(r.body.ok).toBe(false);
  });
});
