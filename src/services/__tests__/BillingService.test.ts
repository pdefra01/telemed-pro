import { describe, it, expect, vi, beforeEach } from 'vitest';
import { billingService } from '../BillingService';
import { affiliateRepository } from '../../repositories/AffiliateRepository';
import { agreementRepository } from '../../repositories/AgreementRepository';
import { invoiceRepository } from '../../repositories/InvoiceRepository';
import { taxRepository } from '../../repositories/TaxRepository';
import { planRepository } from '../../repositories/PlanRepository';
import { accountMovementRepository } from '../../repositories/AccountMovementRepository';
import { billingCycleRunRepository } from '../../repositories/BillingCycleRunRepository';

vi.mock('../supabase', () => ({
  supabase: { auth: { getSession: vi.fn().mockResolvedValue({ data: { session: { access_token: 'tok-1' } } }) } },
}));

vi.mock('../../repositories/AffiliateRepository', () => ({
  affiliateRepository: {
    getAllAffiliates: vi.fn(),
    getDirectAffiliates: vi.fn(),
    updateAffiliate: vi.fn(),
    updateStatusByAgreement: vi.fn(),
    getCoverageWindowsForBilling: vi.fn(),
    getActiveAdvisorFamilyGroupIds: vi.fn(),
    getAffiliateCancellations: vi.fn(),
  },
}));

vi.mock('../../repositories/AgreementRepository', () => ({
  agreementRepository: { getAll: vi.fn() },
}));

vi.mock('../../repositories/InvoiceRepository', () => ({
  invoiceRepository: {
    getAll: vi.fn(),
    createBulk: vi.fn(),
    getById: vi.fn(),
    updateStatus: vi.fn(),
  },
}));

vi.mock('../../repositories/TaxRepository', () => ({
  taxRepository: { getAll: vi.fn() },
}));

vi.mock('../../repositories/PlanRepository', () => ({
  planRepository: { getAll: vi.fn() },
}));

vi.mock('../../repositories/AccountMovementRepository', () => ({
  accountMovementRepository: {
    postBillingCharge: vi.fn(),
    postPaymentMovement: vi.fn(),
    registerManualPayment: vi.fn(),
  },
}));

vi.mock('../../repositories/BillingCycleRunRepository', () => ({
  billingCycleRunRepository: {
    record: vi.fn(),
    hasRunForPeriod: vi.fn(),
  },
}));

vi.mock('../../repositories/BillingCycleRunRepository', () => ({
  billingCycleRunRepository: {
    record: vi.fn(),
    hasRunForPeriod: vi.fn(),
  },
}));

describe('BillingService.runMonthlyBillingCycle', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(agreementRepository.getAll).mockResolvedValue([]);
    vi.mocked(affiliateRepository.getAllAffiliates).mockResolvedValue([]);
    vi.mocked(affiliateRepository.getDirectAffiliates).mockResolvedValue([]);
    vi.mocked(affiliateRepository.getCoverageWindowsForBilling).mockResolvedValue(new Map());
    vi.mocked(affiliateRepository.getActiveAdvisorFamilyGroupIds).mockResolvedValue(new Set());
    vi.mocked(affiliateRepository.getAffiliateCancellations).mockResolvedValue(new Map());
    vi.mocked(invoiceRepository.getAll).mockResolvedValue([]);
    vi.mocked(invoiceRepository.createBulk).mockResolvedValue(undefined as any);
    vi.mocked(taxRepository.getAll).mockResolvedValue([]);
    vi.mocked(planRepository.getAll).mockResolvedValue([]);
    vi.mocked(accountMovementRepository.postBillingCharge).mockResolvedValue({} as any);
  });

  describe('family groups of an active advisor (advisor-affiliate-plan S2)', () => {
    it('never charges a family member of an active advisor, and still charges everyone else', async () => {
      vi.mocked(planRepository.getAll).mockResolvedValue([{ id: 'plan-1', monthlyCost: 15000 } as any]);
      vi.mocked(affiliateRepository.getActiveAdvisorFamilyGroupIds).mockResolvedValue(new Set(['fg-advisor']));
      vi.mocked(affiliateRepository.getDirectAffiliates).mockResolvedValue([
        { id: 'aff-member', name: 'Hijo de asesora', planId: 'plan-1', familyGroupId: 'fg-advisor' } as any,
        { id: 'aff-1', name: 'Ana', planId: 'plan-1', familyGroupId: 'fg-other' } as any,
      ]);
      const window = { periodStart: '2026-07-01T00:00:00.000Z', paidMonthsSnapshot: 12, bonusMonthsSnapshot: 2, monthlyCostSnapshot: 15000 };
      vi.mocked(affiliateRepository.getCoverageWindowsForBilling).mockResolvedValue(new Map([['aff-member', window], ['aff-1', window]]));

      const result = await billingService.runMonthlyBillingCycle('2026-07');

      expect(accountMovementRepository.postBillingCharge).toHaveBeenCalledTimes(1);
      expect(accountMovementRepository.postBillingCharge).toHaveBeenCalledWith(expect.objectContaining({ entityId: 'aff-1' }));
      expect(result.processedIndividuals).toBe(1);
      expect(result.totalAmount).toBe(15000);
      expect(result.skippedNoWindow).toEqual([]);
    });
  });

  describe('cancelled affiliates (affiliate-cancellation S1)', () => {
    it('never charges an affiliate whose cancellation was requested, and still charges everyone else', async () => {
      vi.mocked(planRepository.getAll).mockResolvedValue([{ id: 'plan-1', monthlyCost: 15000 } as any]);
      vi.mocked(affiliateRepository.getAffiliateCancellations).mockResolvedValue(new Map([
        ['aff-cancelled', { effectiveAt: '2026-08-10T00:00:00.000Z', appliedAt: null }],
      ]));
      vi.mocked(affiliateRepository.getDirectAffiliates).mockResolvedValue([
        { id: 'aff-cancelled', name: 'Dado de baja', planId: 'plan-1' } as any,
        { id: 'aff-1', name: 'Ana', planId: 'plan-1' } as any,
      ]);
      const window = { periodStart: '2026-07-01T00:00:00.000Z', paidMonthsSnapshot: 12, bonusMonthsSnapshot: 2, monthlyCostSnapshot: 15000 };
      vi.mocked(affiliateRepository.getCoverageWindowsForBilling).mockResolvedValue(new Map([['aff-cancelled', window], ['aff-1', window]]));

      const result = await billingService.runMonthlyBillingCycle('2026-07');

      expect(accountMovementRepository.postBillingCharge).toHaveBeenCalledTimes(1);
      expect(accountMovementRepository.postBillingCharge).toHaveBeenCalledWith(expect.objectContaining({ entityId: 'aff-1' }));
      expect(result.processedIndividuals).toBe(1);
      expect(result.totalAmount).toBe(15000);
      expect(result.skippedNoWindow).toEqual([]);
    });
  });

  describe('direct affiliate plan validity (legacy safety net, preserved)', () => {
    it('never fabricates a fallback cost — skips billing an affiliate whose plan_id does not resolve to a real plan', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      vi.mocked(planRepository.getAll).mockResolvedValue([
        { id: 'plan-1', name: 'Plan Familiar Medinex', monthlyCost: 50000, bonifiedConsultations: 6, isUnlimited: false, maxFamilyMembers: 4 } as any,
      ]);
      vi.mocked(affiliateRepository.getDirectAffiliates).mockResolvedValue([
        { id: 'aff-no-plan', name: 'Sin Plan', planId: undefined, planName: 'Plan Base' } as any,
      ]);

      const result = await billingService.runMonthlyBillingCycle('2026-07');

      expect(result.processedIndividuals).toBe(0);
      expect(result.totalAmount).toBe(0);
      expect(accountMovementRepository.postBillingCharge).not.toHaveBeenCalled();
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('aff-no-plan'));
    });
  });

  describe('bonus-month-aware charge scheduling (D6/D9 — reads the FROZEN window snapshot, never the live plan)', () => {
    it('posts a charge for the snapshot monthly cost during a paid month, via post_billing_charge', async () => {
      vi.mocked(planRepository.getAll).mockResolvedValue([{ id: 'plan-1', monthlyCost: 999999 } as any]); // decoy: live plan cost must be ignored
      vi.mocked(affiliateRepository.getDirectAffiliates).mockResolvedValue([{ id: 'aff-1', name: 'Ana', planId: 'plan-1' } as any]);
      vi.mocked(affiliateRepository.getCoverageWindowsForBilling).mockResolvedValue(new Map([
        ['aff-1', { periodStart: '2026-07-01T00:00:00.000Z', paidMonthsSnapshot: 12, bonusMonthsSnapshot: 2, monthlyCostSnapshot: 15000 }],
      ]));

      const result = await billingService.runMonthlyBillingCycle('2026-07');

      expect(accountMovementRepository.postBillingCharge).toHaveBeenCalledWith({
        entityId: 'aff-1',
        period: '2026-07',
        amount: 15000,
        externalRef: 'charge:affiliate:aff-1:2026-07',
      });
      expect(result.processedIndividuals).toBe(1);
      expect(result.totalAmount).toBe(15000);
      expect(result.skippedNoWindow).toEqual([]);
    });

    it('posts a $0 charge during a bonus month (still emits the compliance invoice, via post_billing_charge)', async () => {
      vi.mocked(planRepository.getAll).mockResolvedValue([{ id: 'plan-1', monthlyCost: 15000 } as any]);
      vi.mocked(affiliateRepository.getDirectAffiliates).mockResolvedValue([{ id: 'aff-1', name: 'Ana', planId: 'plan-1' } as any]);
      // periodStart 2026-01, billed period 2026-07 -> elapsed=6, paid=6 -> in the bonus range [6,8)
      vi.mocked(affiliateRepository.getCoverageWindowsForBilling).mockResolvedValue(new Map([
        ['aff-1', { periodStart: '2026-01-01T00:00:00.000Z', paidMonthsSnapshot: 6, bonusMonthsSnapshot: 2, monthlyCostSnapshot: 15000 }],
      ]));

      const result = await billingService.runMonthlyBillingCycle('2026-07');

      expect(accountMovementRepository.postBillingCharge).toHaveBeenCalledWith({
        entityId: 'aff-1',
        period: '2026-07',
        amount: 0,
        externalRef: 'charge:affiliate:aff-1:2026-07',
      });
      expect(result.totalAmount).toBe(0);
      expect(result.processedIndividuals).toBe(1);
    });

    it('never bills an expired window — skips without posting a charge or listing it under skippedNoWindow', async () => {
      vi.mocked(planRepository.getAll).mockResolvedValue([{ id: 'plan-1', monthlyCost: 15000 } as any]);
      vi.mocked(affiliateRepository.getDirectAffiliates).mockResolvedValue([{ id: 'aff-1', name: 'Ana', planId: 'plan-1' } as any]);
      vi.mocked(affiliateRepository.getCoverageWindowsForBilling).mockResolvedValue(new Map([
        ['aff-1', { periodStart: '2020-01-01T00:00:00.000Z', paidMonthsSnapshot: 1, bonusMonthsSnapshot: 0, monthlyCostSnapshot: 15000 }],
      ]));

      const result = await billingService.runMonthlyBillingCycle('2026-07');

      expect(accountMovementRepository.postBillingCharge).not.toHaveBeenCalled();
      expect(result.processedIndividuals).toBe(0);
      expect(result.skippedNoWindow).toEqual([]);
    });

    it('is not blocked by the app-layer "already invoiced" pre-filter — idempotency for affiliates now lives in the DB (D5b, self-heals on re-run)', async () => {
      vi.mocked(planRepository.getAll).mockResolvedValue([{ id: 'plan-1', monthlyCost: 15000 } as any]);
      vi.mocked(affiliateRepository.getDirectAffiliates).mockResolvedValue([{ id: 'aff-1', name: 'Ana', planId: 'plan-1' } as any]);
      vi.mocked(affiliateRepository.getCoverageWindowsForBilling).mockResolvedValue(new Map([
        ['aff-1', { periodStart: '2026-07-01T00:00:00.000Z', paidMonthsSnapshot: 12, bonusMonthsSnapshot: 2, monthlyCostSnapshot: 15000 }],
      ]));
      // An invoice already exists for this affiliate/period — under the OLD
      // code this would have suppressed billing entirely for them.
      vi.mocked(invoiceRepository.getAll).mockResolvedValue([
        { id: 'inv-existing', entityType: 'affiliate', entityId: 'aff-1', period: '2026-07' } as any,
      ]);

      await billingService.runMonthlyBillingCycle('2026-07');

      expect(accountMovementRepository.postBillingCharge).toHaveBeenCalledWith(
        expect.objectContaining({ entityId: 'aff-1' })
      );
    });
  });

  describe('no-coverage-window affiliates (spec: Affiliate With No Coverage Window Is Skipped And Surfaced)', () => {
    it('skips an affiliate with a valid plan but no window and surfaces them in skippedNoWindow, without fabricating a charge', async () => {
      vi.mocked(planRepository.getAll).mockResolvedValue([{ id: 'plan-1', monthlyCost: 15000 } as any]);
      vi.mocked(affiliateRepository.getDirectAffiliates).mockResolvedValue([{ id: 'aff-1', name: 'Sin Ventana', planId: 'plan-1' } as any]);
      vi.mocked(affiliateRepository.getCoverageWindowsForBilling).mockResolvedValue(new Map());
    vi.mocked(affiliateRepository.getActiveAdvisorFamilyGroupIds).mockResolvedValue(new Set());

      const result = await billingService.runMonthlyBillingCycle('2026-07');

      expect(accountMovementRepository.postBillingCharge).not.toHaveBeenCalled();
      expect(result.skippedNoWindow).toEqual([{ id: 'aff-1', name: 'Sin Ventana' }]);
      expect(result.processedIndividuals).toBe(0);
    });
  });

  describe('agreement path (legacy, untouched — Scope Boundary)', () => {
    it('still bills agreements through calculateAgreementTotal + createBulk, and never routes them through post_billing_charge', async () => {
      vi.mocked(agreementRepository.getAll).mockResolvedValue([{ id: 'agr-1', status: 'active', baseCostPerAffiliate: 5000 } as any]);
      vi.mocked(affiliateRepository.getAllAffiliates).mockResolvedValue([
        { id: 'aff-a', agreementId: 'agr-1' } as any,
        { id: 'aff-b', agreementId: 'agr-1' } as any,
      ]);

      const result = await billingService.runMonthlyBillingCycle('2026-07');

      expect(result.processedAgreements).toBe(1);
      expect(invoiceRepository.createBulk).toHaveBeenCalledWith([
        expect.objectContaining({ entityId: 'agr-1', entityType: 'agreement', netAmount: 10000 }),
      ]);
      expect(accountMovementRepository.postBillingCharge).not.toHaveBeenCalled();
    });

    it('does not double-push affiliate invoices into createBulk (R3 #6) — affiliate invoices come exclusively from post_billing_charge', async () => {
      vi.mocked(planRepository.getAll).mockResolvedValue([{ id: 'plan-1', monthlyCost: 15000 } as any]);
      vi.mocked(affiliateRepository.getDirectAffiliates).mockResolvedValue([{ id: 'aff-1', name: 'Ana', planId: 'plan-1' } as any]);
      vi.mocked(affiliateRepository.getCoverageWindowsForBilling).mockResolvedValue(new Map([
        ['aff-1', { periodStart: '2026-07-01T00:00:00.000Z', paidMonthsSnapshot: 12, bonusMonthsSnapshot: 2, monthlyCostSnapshot: 15000 }],
      ]));

      await billingService.runMonthlyBillingCycle('2026-07');

      // No agreements this run -> createBulk must never be called at all,
      // proving the affiliate charge did NOT also flow through createBulk.
      expect(invoiceRepository.createBulk).not.toHaveBeenCalled();
    });
  });
});

describe('BillingService.reconcileInvoice', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('affiliate invoices: posts a payment movement via post_payment_movement (atomic — replaces the old two-write path)', async () => {
    vi.mocked(invoiceRepository.getById).mockResolvedValue({ id: 'inv-1', entityType: 'affiliate', entityId: 'aff-1', totalAmount: 15000 } as any);
    vi.mocked(accountMovementRepository.postPaymentMovement).mockResolvedValue({} as any);

    await billingService.reconcileInvoice('inv-1');

    expect(accountMovementRepository.postPaymentMovement).toHaveBeenCalledWith({
      invoiceId: 'inv-1',
      entityId: 'aff-1',
      amount: 15000,
      externalRef: 'payment:manual:inv-1',
    });
    expect(invoiceRepository.updateStatus).not.toHaveBeenCalled();
    expect(affiliateRepository.updateAffiliate).not.toHaveBeenCalled();
  });

  it('agreement invoices: keeps the OLD unmodified path (status flip + updateStatusByAgreement), never posts a ledger movement', async () => {
    vi.mocked(invoiceRepository.getById).mockResolvedValue({ id: 'inv-2', entityType: 'agreement', entityId: 'agr-1', totalAmount: 30000 } as any);

    await billingService.reconcileInvoice('inv-2');

    expect(invoiceRepository.updateStatus).toHaveBeenCalledWith('inv-2', 'paid');
    expect(affiliateRepository.updateStatusByAgreement).toHaveBeenCalledWith('agr-1', 'active');
    expect(accountMovementRepository.postPaymentMovement).not.toHaveBeenCalled();
  });

  it('throws when the invoice is not found', async () => {
    vi.mocked(invoiceRepository.getById).mockResolvedValue(null);

    await expect(billingService.reconcileInvoice('missing')).rejects.toThrow('Factura no encontrada');
  });
});

describe('BillingService.sendCashLinksForPeriod (cash-payment-link-send S2, S4, S8)', () => {
  const summary = {
    ok: true, period: '2026-05', dryRun: false, total: 10, sent: 6, skipped: 2,
    failed: 1, already_notified: 1, excluded_active_debit: 3, truncated: false,
  };
  const mockFetch = vi.fn();

  beforeEach(() => {
    mockFetch.mockReset();
    vi.stubGlobal('fetch', mockFetch);
  });

  it('posts the period with the Bearer token and returns the server summary', async () => {
    mockFetch.mockResolvedValue({ ok: true, json: async () => summary });

    const result = await billingService.sendCashLinksForPeriod('2026-05');

    expect(mockFetch).toHaveBeenCalledTimes(1);
    const [url, init] = mockFetch.mock.calls[0];
    expect(url).toBe('/api/admin/billing/send-cash-links');
    expect(init.method).toBe('POST');
    expect(init.headers.Authorization).toBe('Bearer tok-1');
    expect(JSON.parse(init.body)).toEqual({ period: '2026-05', dryRun: false });
    expect(result).toEqual(summary);
  });

  it('forwards dryRun', async () => {
    mockFetch.mockResolvedValue({ ok: true, json: async () => ({ ...summary, dryRun: true }) });

    await billingService.sendCashLinksForPeriod('2026-05', { dryRun: true });

    expect(JSON.parse(mockFetch.mock.calls[0][1].body)).toEqual({ period: '2026-05', dryRun: true });
  });

  it('throws the server Spanish error message on failure', async () => {
    mockFetch.mockResolvedValue({ ok: false, json: async () => ({ error: 'Período inválido.' }) });

    await expect(billingService.sendCashLinksForPeriod('x')).rejects.toThrow('Período inválido.');
  });

  it('throws a generic Spanish message when the server gives none', async () => {
    mockFetch.mockResolvedValue({ ok: false, json: async () => { throw new Error('bad json'); } });

    await expect(billingService.sendCashLinksForPeriod('2026-05')).rejects.toThrow('No pudimos enviar los links de efectivo.');
  });
});

describe('BillingService.registerManualPayment (manual-transfer-payment S1, S4, S6)', () => {
  const base = {
    entityId: 'aff-1',
    period: '2026-12',
    amount: 14999,
    paidAt: '2026-12-03T15:00:00.000Z',
    method: 'transferencia',
    reference: 'REF-123',
    extendCoverage: false,
  };
  const rpcOk = {
    posted: true, movementId: 'mov-1', invoiceId: 'inv-1', invoiceStatus: 'paid',
    coverageExtended: false, deferredReason: null,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(accountMovementRepository.registerManualPayment).mockResolvedValue(rpcOk as any);
  });

  it('forwards the validated input to the RPC and returns the typed result', async () => {
    const result = await billingService.registerManualPayment({ ...base, paidAt: new Date('2026-12-03T15:00:00.000Z') });

    expect(accountMovementRepository.registerManualPayment).toHaveBeenCalledTimes(1);
    expect(accountMovementRepository.registerManualPayment).toHaveBeenCalledWith({
      entityId: 'aff-1', period: '2026-12', amount: 14999,
      paidAt: '2026-12-03T15:00:00.000Z', method: 'transferencia', reference: 'REF-123', extendCoverage: false,
    });
    expect(result).toEqual(rpcOk);
  });

  it.each([
    ['amount 0', { amount: 0 }, 'El monto debe ser mayor a cero.'],
    ['negative amount', { amount: -5 }, 'El monto debe ser mayor a cero.'],
    ['NaN amount', { amount: NaN }, 'El monto debe ser mayor a cero.'],
    ['period without month', { period: '2026' }, 'Período inválido: se esperaba el formato AAAA-MM.'],
    ['period month 13', { period: '2026-13' }, 'Período inválido: se esperaba el formato AAAA-MM.'],
    ['period with day', { period: '2026-12-01' }, 'Período inválido: se esperaba el formato AAAA-MM.'],
    ['invalid date', { paidAt: 'no-es-fecha' }, 'La fecha de la transferencia no es válida.'],
    ['invalid Date object', { paidAt: new Date('x') }, 'La fecha de la transferencia no es válida.'],
    ['empty entity', { entityId: '' }, 'Falta seleccionar el afiliado.'],
  ])('rejects %s without calling the RPC', async (_name, patch, message) => {
    await expect(billingService.registerManualPayment({ ...base, ...patch } as any)).rejects.toThrow(message);
    expect(accountMovementRepository.registerManualPayment).not.toHaveBeenCalled();
  });

  it.each([
    ['Acceso denegado: Solo administradores pueden registrar pagos manuales.', 'Acceso denegado: solo los administradores pueden registrar pagos manuales.'],
    ['El afiliado abc tiene una baja pendiente; no se puede registrar el pago.', 'El afiliado tiene una baja pendiente; no se puede registrar el pago.'],
    ['La factura del periodo 2026-12 del afiliado abc esta cancelada; no se registra el pago.', 'La factura del período 2026-12 está cancelada; no se registra el pago.'],
    ['La factura del periodo 2026-12 del afiliado abc ya esta paga; no se registra otro pago.', 'La factura del período 2026-12 ya está paga; no se registra otro pago.'],
    ['Periodo invalido: se esperaba formato YYYY-MM (recibido: x)', 'Período inválido: se esperaba el formato AAAA-MM.'],
    ['El monto debe ser mayor a cero (recibido: 0)', 'El monto debe ser mayor a cero.'],
    ['Afiliado abc no encontrado', 'Afiliado no encontrado.'],
    ['connection reset', 'No pudimos registrar la transferencia: connection reset'],
  ])('maps the RPC error %j to a Spanish message', async (raw, expected) => {
    vi.mocked(accountMovementRepository.registerManualPayment).mockRejectedValue({ message: raw });

    await expect(billingService.registerManualPayment(base)).rejects.toThrow(expected);
  });

  it.each([
    ['already_posted', { posted: false, deferredReason: 'already_posted', coverageExtended: false }],
    ['partial_payment', { posted: true, invoiceStatus: 'issued', deferredReason: 'partial_payment', coverageExtended: false }],
    ['no_window', { posted: true, deferredReason: 'no_window', coverageExtended: false }],
    ['window_reset', { posted: true, deferredReason: 'window_reset', coverageExtended: false }],
    ['period_already_extended', { posted: true, deferredReason: 'period_already_extended', coverageExtended: false }],
  ])('passes through the %s outcome unchanged', async (reason, patch) => {
    vi.mocked(accountMovementRepository.registerManualPayment).mockResolvedValue({ ...rpcOk, ...patch } as any);

    const result = await billingService.registerManualPayment({ ...base, extendCoverage: true });

    expect(result.deferredReason).toBe(reason);
    expect(result.coverageExtended).toBe(false);
    expect(result.posted).toBe(patch.posted);
  });
});

describe('BillingService billing cycle run record (manual-transfer-payment S10)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(agreementRepository.getAll).mockResolvedValue([]);
    vi.mocked(affiliateRepository.getAllAffiliates).mockResolvedValue([]);
    vi.mocked(affiliateRepository.getDirectAffiliates).mockResolvedValue([]);
    vi.mocked(affiliateRepository.getCoverageWindowsForBilling).mockResolvedValue(new Map());
    vi.mocked(affiliateRepository.getActiveAdvisorFamilyGroupIds).mockResolvedValue(new Set());
    vi.mocked(affiliateRepository.getAffiliateCancellations).mockResolvedValue(new Map());
    vi.mocked(invoiceRepository.getAll).mockResolvedValue([]);
    vi.mocked(taxRepository.getAll).mockResolvedValue([]);
    vi.mocked(planRepository.getAll).mockResolvedValue([]);
    vi.mocked(billingCycleRunRepository.record).mockResolvedValue(undefined);
  });

  it('records the run with the period and a summary after the cycle completes, even when it invoiced nothing', async () => {
    const result = await billingService.runMonthlyBillingCycle('2026-07');

    expect(result.processedIndividuals).toBe(0);
    expect(billingCycleRunRepository.record).toHaveBeenCalledTimes(1);
    expect(billingCycleRunRepository.record).toHaveBeenCalledWith('2026-07', {
      processedAgreements: 0,
      processedIndividuals: 0,
      totalAmount: 0,
      skippedNoWindow: 0,
    });
  });

  it('does not record when the cycle throws', async () => {
    vi.mocked(planRepository.getAll).mockRejectedValue(new Error('boom'));

    await expect(billingService.runMonthlyBillingCycle('2026-07')).rejects.toThrow('boom');
    expect(billingCycleRunRepository.record).not.toHaveBeenCalled();
  });

  it('still returns the cycle result when recording the run fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(billingCycleRunRepository.record).mockRejectedValue(new Error('rls'));

    const result = await billingService.runMonthlyBillingCycle('2026-07');

    expect(result).toEqual({ processedAgreements: 0, processedIndividuals: 0, totalAmount: 0, skippedNoWindow: [] });
  });

  it('hasCycleRunForPeriod reads the recorded runs of the period', async () => {
    vi.mocked(billingCycleRunRepository.hasRunForPeriod).mockResolvedValue(true);

    await expect(billingService.hasCycleRunForPeriod('2026-07')).resolves.toBe(true);
    expect(billingCycleRunRepository.hasRunForPeriod).toHaveBeenCalledWith('2026-07');
  });
});
