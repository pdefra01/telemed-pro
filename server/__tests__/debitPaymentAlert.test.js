import { describe, it, expect, vi } from 'vitest';
import {
  parseAlertPhones,
  buildDebitPaymentAlertMessage,
  createDebitPaymentNotifier,
} from '../debitPaymentAlert.js';

// Fake numbers only: the real admin phone lives in an env var, never in code.
const PHONE_A = '5493870000001';
const PHONE_B = '5493870000002';

describe('parseAlertPhones', () => {
  it('returns [] when unset or empty (feature off)', () => {
    expect(parseAlertPhones(undefined).phones).toEqual([]);
    expect(parseAlertPhones('').phones).toEqual([]);
    expect(parseAlertPhones('  ,  ').phones).toEqual([]);
  });

  it('normalizes each comma-separated entry', () => {
    const { phones } = parseAlertPhones(`+${PHONE_A}, ${PHONE_B}`);
    expect(phones).toEqual([PHONE_A, PHONE_B]);
  });

  it('skips invalid entries and logs without the full number', () => {
    const logger = { log: vi.fn(), error: vi.fn(), warn: vi.fn() };
    const { phones } = parseAlertPhones(`12345, ${PHONE_A}`, { logger });
    expect(phones).toEqual([PHONE_A]);
    const logged = [...logger.log.mock.calls, ...logger.error.mock.calls, ...logger.warn.mock.calls]
      .flat().join(' ');
    expect(logged).toContain('DEBIT_PAYMENT_ALERT_PHONES');
    expect(logged).not.toContain('12345');
  });
});

describe('buildDebitPaymentAlertMessage', () => {
  it('builds the exact text', () => {
    expect(buildDebitPaymentAlertMessage({
      fullName: 'Juan Pérez',
      dni: '12345678',
      planName: 'Plan Familiar',
      amount: 14999,
      period: '2026-11',
      receiptNumber: '0001-00000012',
      paidAt: '2026-11-10T01:30:00Z',
    })).toBe([
      '✅ Pago por débito automático acreditado',
      'Afiliado: Juan Pérez',
      'DNI: 12345678',
      'Plan: Plan Familiar',
      'Monto: $14.999',
      'Período: 2026-11',
      'Recibo N°: 0001-00000012',
      'Fecha: 09/11/2026',
    ].join('\n'));
  });

  it('omits missing optional lines and formats decimals', () => {
    expect(buildDebitPaymentAlertMessage({
      fullName: 'Ana', dni: null, planName: null, amount: 1500.5, period: null, receiptNumber: null, paidAt: null,
    })).toBe([
      '✅ Pago por débito automático acreditado',
      'Afiliado: Ana',
      'Monto: $1.500,5',
    ].join('\n'));
  });
});

function stub({ movement, profile, invoice }) {
  const tables = {
    affiliate_account_movements: movement,
    profiles: profile,
    invoices: invoice,
  };
  return {
    from: (table) => {
      const b = { select: () => b, eq: () => b, maybeSingle: async () => ({ data: tables[table] ?? null, error: null }) };
      return b;
    },
  };
}

describe('createDebitPaymentNotifier', () => {
  const supabaseAdmin = stub({
    movement: { id: 'mv-1', entity_id: 'p-1', amount: 14999, receipt_number: 12, invoice_id: 'inv-1', created_at: '2026-11-10T01:30:00Z' },
    profile: { first_name: 'Juan', last_name: 'Pérez', full_name: 'X', dni: '12345678', plan_name: 'Plan Familiar' },
    invoice: { period: '2026-11' },
  });

  it('sends one message to each phone', async () => {
    const waha = { sendText: vi.fn().mockResolvedValue({}) };
    const notify = createDebitPaymentNotifier({ supabaseAdmin, waha, phones: [PHONE_A, PHONE_B] });
    await notify({ movementId: 'mv-1' });
    expect(waha.sendText).toHaveBeenCalledTimes(2);
    expect(waha.sendText.mock.calls[0][0].phone).toBe(PHONE_A);
    expect(waha.sendText.mock.calls[1][0].phone).toBe(PHONE_B);
    expect(waha.sendText.mock.calls[0][0].text).toContain('Afiliado: Juan Pérez');
    expect(waha.sendText.mock.calls[0][0].text).toContain('Recibo N°: 0001-00000012');
  });

  it('is a no-op without waha or phones', async () => {
    expect(createDebitPaymentNotifier({ supabaseAdmin, waha: null, phones: [PHONE_A] })).toBeNull();
    expect(createDebitPaymentNotifier({ supabaseAdmin, waha: { sendText: vi.fn() }, phones: [] })).toBeNull();
  });

  it('never throws and never logs the full phone when sending fails', async () => {
    const logger = { log: vi.fn(), error: vi.fn(), warn: vi.fn() };
    const waha = { sendText: vi.fn().mockRejectedValue(new Error('gateway down')) };
    const notify = createDebitPaymentNotifier({ supabaseAdmin, waha, phones: [PHONE_A], logger });
    await expect(notify({ movementId: 'mv-1' })).resolves.toBeUndefined();
    const logged = logger.error.mock.calls.flat().join(' ');
    expect(logged).toContain('gateway down');
    expect(logged).not.toContain(PHONE_A);
  });

  it('does not send when the movement is not found', async () => {
    const waha = { sendText: vi.fn() };
    const notify = createDebitPaymentNotifier({ supabaseAdmin: stub({}), waha, phones: [PHONE_A] });
    await notify({ movementId: 'nope' });
    expect(waha.sendText).not.toHaveBeenCalled();
  });
});
