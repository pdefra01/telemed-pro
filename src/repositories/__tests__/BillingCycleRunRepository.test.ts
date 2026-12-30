import { describe, it, expect, vi, beforeEach } from 'vitest';
import { billingCycleRunRepository } from '../BillingCycleRunRepository';
import { supabase } from '../../services/supabase';

vi.mock('../../services/supabase', () => ({
  supabase: { from: vi.fn(), rpc: vi.fn() },
}));

describe('BillingCycleRunRepository', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('record calls the admin RPC with period and summary', async () => {
    vi.mocked(supabase.rpc).mockResolvedValue({ data: 'run-1', error: null } as any);

    await billingCycleRunRepository.record('2026-12', { totalAmount: 10 });

    expect(supabase.rpc).toHaveBeenCalledWith('record_billing_cycle_run', { p_period: '2026-12', p_summary: { totalAmount: 10 } });
  });

  it('record throws the RPC error', async () => {
    vi.mocked(supabase.rpc).mockResolvedValue({ data: null, error: new Error('Acceso denegado') } as any);

    await expect(billingCycleRunRepository.record('2026-12', {})).rejects.toThrow('Acceso denegado');
  });

  it('hasRunForPeriod is true when a run row exists for the period', async () => {
    const limit = vi.fn().mockResolvedValue({ data: [{ id: 'r1' }], error: null });
    const eq = vi.fn().mockReturnValue({ limit });
    const select = vi.fn().mockReturnValue({ eq });
    vi.mocked(supabase.from).mockReturnValue({ select } as any);

    await expect(billingCycleRunRepository.hasRunForPeriod('2026-12')).resolves.toBe(true);
    expect(supabase.from).toHaveBeenCalledWith('billing_cycle_runs');
    expect(eq).toHaveBeenCalledWith('period', '2026-12');
  });

  it('hasRunForPeriod is false when there is none', async () => {
    const limit = vi.fn().mockResolvedValue({ data: [], error: null });
    vi.mocked(supabase.from).mockReturnValue({ select: () => ({ eq: () => ({ limit }) }) } as any);

    await expect(billingCycleRunRepository.hasRunForPeriod('2026-12')).resolves.toBe(false);
  });

  it('hasRunForPeriod throws on a read error so callers can hide the banner', async () => {
    const limit = vi.fn().mockResolvedValue({ data: null, error: new Error('rls') });
    vi.mocked(supabase.from).mockReturnValue({ select: () => ({ eq: () => ({ limit }) }) } as any);

    await expect(billingCycleRunRepository.hasRunForPeriod('2026-12')).rejects.toThrow('rls');
  });
});
