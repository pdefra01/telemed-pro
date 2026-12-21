import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  buildCashTicketEmail,
  buildCashTicketWhatsAppMessage,
  maskPhone,
  sendCashTicketDelivery,
} from '../cashTicketDelivery.js';

const ticket = {
  paymentMethodId: 'rapipago',
  ticketUrl: 'https://mp/ticket/777?a=1&b=2',
  reference: 'REF123',
  expiresAt: '2026-12-01T15:00:00.000Z',
};
const amount = 25000;

function deps({ waha, sendMail } = {}) {
  const mail = sendMail ?? vi.fn().mockResolvedValue({});
  return {
    mail,
    d: {
      createMailTransporter: vi.fn(async () => ({ sendMail: mail })),
      fromAddress: 'no-reply@medinex.com',
      waha: waha === undefined ? { isSessionReady: vi.fn().mockResolvedValue(true), sendText: vi.fn().mockResolvedValue({}) } : waha,
    },
  };
}

describe('message builders', () => {
  it('WhatsApp text has method, amount, reference, es-AR expiry, URL and the counter instruction', () => {
    const text = buildCashTicketWhatsAppMessage({ fullName: 'Ana', paymentMethodId: 'pagofacil', amount, reference: 'REF123', expiresAt: ticket.expiresAt, ticketUrl: ticket.ticketUrl });
    expect(text).toContain('Hola Ana,');
    expect(text).toContain('Pago Fácil');
    expect(text).toContain('$25.000');
    expect(text).toContain('REF123');
    expect(text).toContain('1/12/2026');
    expect(text).toContain('https://mp/ticket/777?a=1&b=2');
    expect(text).toContain('Mostrá este código en la ventanilla');
  });

  it('email escapes interpolated values and keeps the raw ones in the text part', () => {
    const { subject, text, html } = buildCashTicketEmail({
      fullName: '<b>Ana</b>', paymentMethodId: 'rapipago', amount, reference: 'R<1>', expiresAt: ticket.expiresAt, ticketUrl: 'https://mp/t?a=1&b="2"',
    });
    expect(subject).toContain('Rapipago');
    expect(html).toContain('&lt;b&gt;Ana&lt;/b&gt;');
    expect(html).not.toContain('<b>Ana</b>');
    expect(html).toContain('R&lt;1&gt;');
    expect(html).toContain('a=1&amp;b=&quot;2&quot;');
    expect(html).toContain('Mostrá este código en la ventanilla');
    expect(text).toContain('R<1>');
    expect(text).toContain('$25.000');
    expect(text).toContain('Mostrá este código en la ventanilla');
  });

  it('maskPhone keeps only the last 3 digits', () => {
    expect(maskPhone('+54 9 11 5555-1234')).toBe('***234');
    expect(maskPhone(null)).toBe('');
  });
});

describe('sendCashTicketDelivery', () => {
  let errSpy;
  let logSpy;
  beforeEach(() => {
    errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());

  it('sends both channels: normalized phone, email to the recipient', async () => {
    const { d, mail } = deps();
    const r = await sendCashTicketDelivery(d, { recipient: { email: 'ana@x.com', phone: '011 15 5555-1234', fullName: 'Ana' }, ticket, amount });
    expect(r).toEqual({ email: 'sent', whatsapp: 'sent' });
    expect(mail).toHaveBeenCalledWith(expect.objectContaining({ to: 'ana@x.com', from: '"Medinex" <no-reply@medinex.com>' }));
    expect(d.waha.sendText).toHaveBeenCalledWith({ phone: '5491155551234', text: expect.stringContaining('REF123') });
  });

  it('missing email / phone are skipped and nothing is sent for them', async () => {
    const { d, mail } = deps();
    const r = await sendCashTicketDelivery(d, { recipient: { email: null, phone: '' }, ticket, amount });
    expect(r).toEqual({ email: 'skipped', whatsapp: 'skipped' });
    expect(mail).not.toHaveBeenCalled();
    expect(d.waha.sendText).not.toHaveBeenCalled();
  });

  it('WhatsApp not configured is skipped; session not ready is failed without sending', async () => {
    let { d } = deps({ waha: null });
    expect((await sendCashTicketDelivery(d, { recipient: { phone: '1155551234' }, ticket, amount })).whatsapp).toBe('skipped');

    const waha = { isSessionReady: vi.fn().mockResolvedValue(false), sendText: vi.fn() };
    ({ d } = deps({ waha }));
    expect((await sendCashTicketDelivery(d, { recipient: { phone: '1155551234' }, ticket, amount })).whatsapp).toBe('failed');
    expect(waha.sendText).not.toHaveBeenCalled();
  });

  it('invalid phone / email are failed and never sent', async () => {
    const { d, mail } = deps();
    const r = await sendCashTicketDelivery(d, { recipient: { email: 'nope', phone: '123' }, ticket, amount });
    expect(r).toEqual({ email: 'failed', whatsapp: 'failed' });
    expect(mail).not.toHaveBeenCalled();
    expect(d.waha.sendText).not.toHaveBeenCalled();
  });

  it('a throwing channel is reported failed, never throws, and one channel does not block the other; logs are masked', async () => {
    const waha = { isSessionReady: vi.fn().mockResolvedValue(true), sendText: vi.fn().mockRejectedValue(new Error('WAHA 500')) };
    const { d } = deps({ waha, sendMail: vi.fn().mockRejectedValue(new Error('smtp down')) });
    const r = await sendCashTicketDelivery(d, { recipient: { email: 'ana@x.com', phone: '1155551234' }, ticket, amount });
    expect(r).toEqual({ email: 'failed', whatsapp: 'failed' });
    const logged = [...errSpy.mock.calls, ...logSpy.mock.calls].flat().join(' ');
    expect(logged).not.toContain('ana@x.com');
    expect(logged).not.toContain('1155551234');
  });

  it('a transporter factory that throws is a failed email', async () => {
    const { d } = deps();
    d.createMailTransporter = vi.fn().mockRejectedValue(new Error('no smtp'));
    const r = await sendCashTicketDelivery(d, { recipient: { email: 'ana@x.com' }, ticket, amount });
    expect(r.email).toBe('failed');
  });
});
