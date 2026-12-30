import { describe, it, expect, vi } from 'vitest';
import { debitAlertTestHandler, buildDebitAlertTestMessage } from '../debitAlertTestHandler.js';

const P1 = '5493870000001';
const P2 = '5493870000002';

function setup({ waha, phonesEnv, start = 1_000_000 } = {}) {
  let t = start;
  const logger = { warn: vi.fn(), error: vi.fn(), log: vi.fn(), info: vi.fn() };
  const handler = debitAlertTestHandler({ waha, phonesEnv, now: () => t, logger });
  const call = async () => {
    const res = { status: vi.fn().mockReturnThis(), json: vi.fn().mockReturnThis() };
    await handler({}, res);
    return { res, status: res.status.mock.calls[0][0], body: res.json.mock.calls[0][0] };
  };
  return { call, logger, advance: (ms) => { t += ms; } };
}
const okWaha = () => ({ sendText: vi.fn().mockResolvedValue({}) });

describe('buildDebitAlertTestMessage', () => {
  it('is the exact marked test text', () => {
    expect(buildDebitAlertTestMessage()).toBe(
      '🧪 Mensaje de prueba: los avisos de débito automático están activos. No es un cobro real.'
    );
  });
});

describe('debitAlertTestHandler', () => {
  it('503 without waha', async () => {
    const { call } = setup({ waha: null, phonesEnv: P1 });
    expect(await call()).toMatchObject({ status: 503, body: { error: 'El gateway de WhatsApp no está configurado.' } });
  });

  it.each([undefined, '', '   ', 'abc,12'])('400 without valid phones (%s)', async (phonesEnv) => {
    const waha = okWaha();
    const { call } = setup({ waha, phonesEnv });
    expect(await call()).toMatchObject({
      status: 400,
      body: { error: 'DEBIT_PAYMENT_ALERT_PHONES no está configurada o no tiene números válidos.' },
    });
    expect(waha.sendText).not.toHaveBeenCalled();
  });

  it('200 sends one test message per phone with masked recipients', async () => {
    const waha = okWaha();
    const { call, logger } = setup({ waha, phonesEnv: `${P1}, ${P2}, ${P1}` });
    const { status, body } = await call();
    expect(status).toBe(200);
    expect(body).toEqual({ sent: 2, failed: 0, recipients: ['***0001', '***0002'] });
    expect(waha.sendText).toHaveBeenCalledTimes(2);
    expect(waha.sendText).toHaveBeenCalledWith({ phone: P1, text: buildDebitAlertTestMessage() });
    expect(waha.sendText).toHaveBeenCalledWith({ phone: P2, text: buildDebitAlertTestMessage() });
    const out = JSON.stringify([body, logger.warn.mock.calls, logger.error.mock.calls, logger.log.mock.calls]);
    expect(out).not.toContain(P1);
    expect(out).not.toContain(P2);
  });

  it('counts partial failures without leaking numbers', async () => {
    const waha = { sendText: vi.fn().mockRejectedValueOnce(new Error(`boom ${P1}`)).mockResolvedValue({}) };
    const { call, logger } = setup({ waha, phonesEnv: `${P1},${P2}` });
    const { status, body } = await call();
    expect(status).toBe(200);
    expect(body).toEqual({ sent: 1, failed: 1, recipients: ['***0001', '***0002'] });
    expect(logger.error).toHaveBeenCalled();
    expect(JSON.stringify(logger.error.mock.calls)).not.toContain(P1);
  });

  it('429 within the 30s cooldown, allowed again after', async () => {
    const waha = okWaha();
    const { call, advance } = setup({ waha, phonesEnv: P1 });
    expect((await call()).status).toBe(200);
    advance(29_999);
    expect(await call()).toMatchObject({ status: 429, body: { error: 'Esperá unos segundos antes de volver a probar.' } });
    expect(waha.sendText).toHaveBeenCalledTimes(1);
    advance(1);
    expect((await call()).status).toBe(200);
    expect(waha.sendText).toHaveBeenCalledTimes(2);
  });

  it('validation errors do not start the cooldown', async () => {
    const { call } = setup({ waha: null, phonesEnv: P1 });
    await call();
    expect((await call()).status).toBe(503);
  });

  it('never throws', async () => {
    const res = { status: vi.fn(() => { throw new Error('x'); }), json: vi.fn() };
    const handler = debitAlertTestHandler({ waha: okWaha(), phonesEnv: P1, logger: { warn() {}, error() {} } });
    await expect(handler({}, res)).resolves.toBeUndefined();
  });
});
