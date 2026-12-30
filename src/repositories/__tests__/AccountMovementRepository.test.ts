import { describe, it, expect, vi, beforeEach } from 'vitest';
import { accountMovementRepository } from '../AccountMovementRepository';
import { supabase } from '../../services/supabase';

vi.mock('../../services/supabase', () => {
  return {
    supabase: {
      from: vi.fn(),
      rpc: vi.fn(),
    },
  };
});

describe('AccountMovementRepository', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  describe('getBalance', () => {
    it('reads the computed balance from affiliate_account_balances for the given affiliate', async () => {
      const maybeSingle = vi.fn().mockResolvedValue({ data: { balance: 4500 }, error: null });
      const eq2 = vi.fn().mockReturnValue({ maybeSingle });
      const eq1 = vi.fn().mockReturnValue({ eq: eq2 });
      const select = vi.fn().mockReturnValue({ eq: eq1 });
      vi.mocked(supabase.from).mockReturnValue({ select } as any);

      const result = await accountMovementRepository.getBalance('aff-1');

      expect(supabase.from).toHaveBeenCalledWith('affiliate_account_balances');
      expect(eq1).toHaveBeenCalledWith('entity_type', 'affiliate');
      expect(eq2).toHaveBeenCalledWith('entity_id', 'aff-1');
      expect(result).toBe(4500);
    });

    it('returns 0 (never a fabricated positive/negative number) when the affiliate has no ledger rows at all', async () => {
      const maybeSingle = vi.fn().mockResolvedValue({ data: null, error: null });
      const eq2 = vi.fn().mockReturnValue({ maybeSingle });
      const eq1 = vi.fn().mockReturnValue({ eq: eq2 });
      const select = vi.fn().mockReturnValue({ eq: eq1 });
      vi.mocked(supabase.from).mockReturnValue({ select } as any);

      const result = await accountMovementRepository.getBalance('aff-no-movements');

      expect(result).toBe(0);
    });
  });

  describe('postBillingCharge', () => {
    it('calls post_billing_charge with entity_type=affiliate and maps the returned movement row', async () => {
      vi.mocked(supabase.rpc).mockResolvedValue({
        data: {
          id: 'mov-1',
          entity_type: 'affiliate',
          entity_id: 'aff-1',
          type: 'charge',
          amount: '15000.00',
          external_ref: 'charge:affiliate:aff-1:2026-07',
          invoice_id: 'inv-1',
          source: null,
          created_at: '2026-07-01T00:00:00.000Z',
        },
        error: null,
      } as any);

      const result = await accountMovementRepository.postBillingCharge({
        entityId: 'aff-1',
        period: '2026-07',
        amount: 15000,
        externalRef: 'charge:affiliate:aff-1:2026-07',
      });

      expect(supabase.rpc).toHaveBeenCalledWith('post_billing_charge', {
        p_entity_type: 'affiliate',
        p_entity_id: 'aff-1',
        p_period: '2026-07',
        p_amount: 15000,
        p_external_ref: 'charge:affiliate:aff-1:2026-07',
      });
      expect(result.id).toBe('mov-1');
      expect(result.amount).toBe(15000);
      expect(result.invoiceId).toBe('inv-1');
    });

    it('throws instead of silently succeeding when the RPC reports an error', async () => {
      vi.mocked(supabase.rpc).mockResolvedValue({ data: null, error: { message: 'boom' } } as any);

      await expect(
        accountMovementRepository.postBillingCharge({ entityId: 'aff-1', period: '2026-07', amount: 100, externalRef: 'ref' })
      ).rejects.toBeTruthy();
    });
  });

  describe('postPaymentMovement', () => {
    it('calls post_payment_movement with entity_type=affiliate and the provided source', async () => {
      vi.mocked(supabase.rpc).mockResolvedValue({
        data: {
          id: 'mov-2',
          entity_type: 'affiliate',
          entity_id: 'aff-1',
          type: 'payment',
          amount: '15000.00',
          external_ref: 'payment:manual:inv-1',
          invoice_id: 'inv-1',
          source: 'manual',
          created_at: '2026-07-05T00:00:00.000Z',
        },
        error: null,
      } as any);

      const result = await accountMovementRepository.postPaymentMovement({
        invoiceId: 'inv-1',
        entityId: 'aff-1',
        amount: 15000,
        externalRef: 'payment:manual:inv-1',
        source: 'manual',
      });

      expect(supabase.rpc).toHaveBeenCalledWith('post_payment_movement', {
        p_invoice_id: 'inv-1',
        p_entity_type: 'affiliate',
        p_entity_id: 'aff-1',
        p_amount: 15000,
        p_external_ref: 'payment:manual:inv-1',
        p_source: 'manual',
      });
      expect(result.type).toBe('payment');
      expect(result.source).toBe('manual');
    });
  });

  describe('registerManualPayment', () => {
    const params = {
      entityId: 'aff-1', period: '2026-12', amount: 14999, paidAt: '2026-12-03T15:00:00.000Z',
      method: 'transferencia', reference: 'REF-1', extendCoverage: true,
    };

    it('calls register_manual_payment with the p_* args and maps the jsonb result', async () => {
      vi.mocked(supabase.rpc).mockResolvedValue({
        data: { posted: true, movement_id: 'm1', invoice_id: 'i1', invoice_status: 'paid', coverage_extended: true, deferred_reason: null },
        error: null,
      } as any);

      const result = await accountMovementRepository.registerManualPayment(params);

      expect(supabase.rpc).toHaveBeenCalledWith('register_manual_payment', {
        p_entity_id: 'aff-1', p_period: '2026-12', p_amount: 14999, p_paid_at: '2026-12-03T15:00:00.000Z',
        p_method: 'transferencia', p_reference: 'REF-1', p_extend_coverage: true,
      });
      expect(result).toEqual({ posted: true, movementId: 'm1', invoiceId: 'i1', invoiceStatus: 'paid', coverageExtended: true, deferredReason: null });
    });

    it('throws the RPC error untouched', async () => {
      const err = { message: 'boom' };
      vi.mocked(supabase.rpc).mockResolvedValue({ data: null, error: err } as any);

      await expect(accountMovementRepository.registerManualPayment(params)).rejects.toBe(err);
    });
  });

  describe('getMovements', () => {
    const chain = (rows: any[]) => {
      const order = vi.fn().mockResolvedValue({ data: rows, error: null });
      const eq2 = vi.fn().mockReturnValue({ order });
      const eq1 = vi.fn().mockReturnValue({ eq: eq2 });
      const select = vi.fn().mockReturnValue({ eq: eq1 });
      vi.mocked(supabase.from).mockReturnValue({ select } as any);
      return { select, eq1, eq2 };
    };
    const row = (extra: Record<string, any> = {}) => ({
      id: 'm1', entity_type: 'affiliate', entity_id: 'aff-1', type: 'payment', amount: '14999',
      external_ref: 'payment:transfer:aff-1:2026-12', invoice_id: 'inv-1', source: 'transferencia',
      created_at: '2026-12-20T15:00:00Z', ...extra,
    });

    it('maps paid_at and bank_reference to paidAt/bankReference', async () => {
      const q = chain([row({ paid_at: '2026-12-05T02:00:00Z', bank_reference: 'REF-1' })]);
      const result = await accountMovementRepository.getMovements('aff-1');
      expect(supabase.from).toHaveBeenCalledWith('affiliate_account_movements');
      expect(q.eq2).toHaveBeenCalledWith('entity_id', 'aff-1');
      expect(result[0].paidAt).toBe('2026-12-05T02:00:00Z');
      expect(result[0].bankReference).toBe('REF-1');
      expect(result[0].createdAt).toBe('2026-12-20T15:00:00Z');
      expect(result[0].amount).toBe(14999);
    });

    it('maps rows without the new columns to null (never undefined)', async () => {
      chain([row()]);
      const result = await accountMovementRepository.getMovements('aff-1');
      expect(result[0].paidAt).toBeNull();
      expect(result[0].bankReference).toBeNull();
    });
  });

  describe('getPaymentStatus', () => {
    it('reads the derived status from affiliate_payment_status for the given affiliate', async () => {
      const maybeSingle = vi.fn().mockResolvedValue({ data: { payment_status: 'overdue' }, error: null });
      const eq = vi.fn().mockReturnValue({ maybeSingle });
      const select = vi.fn().mockReturnValue({ eq });
      vi.mocked(supabase.from).mockReturnValue({ select } as any);

      const result = await accountMovementRepository.getPaymentStatus('aff-1');

      expect(supabase.from).toHaveBeenCalledWith('affiliate_payment_status');
      expect(result).toBe('overdue');
    });

    it('returns null (not a fabricated default) when the affiliate has no row in the view', async () => {
      const maybeSingle = vi.fn().mockResolvedValue({ data: null, error: null });
      const eq = vi.fn().mockReturnValue({ maybeSingle });
      const select = vi.fn().mockReturnValue({ eq });
      vi.mocked(supabase.from).mockReturnValue({ select } as any);

      const result = await accountMovementRepository.getPaymentStatus('aff-no-row');

      expect(result).toBeNull();
    });
  });
});
