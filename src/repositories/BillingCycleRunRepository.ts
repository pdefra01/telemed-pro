import { supabase } from '../services/supabase';

/**
 * Records of each run of the monthly billing cycle (`billing_cycle_runs`,
 * admin-only). Writes go through the admin RPC `record_billing_cycle_run`;
 * the table has no INSERT/UPDATE/DELETE path for the client.
 */
export class BillingCycleRunRepository {
  async record(period: string, summary: Record<string, unknown> | null): Promise<void> {
    const { error } = await supabase.rpc('record_billing_cycle_run', {
      p_period: period,
      p_summary: summary,
    });
    if (error) throw error;
  }

  /** True when at least one run is recorded for the period (YYYY-MM). Throws on read errors. */
  async hasRunForPeriod(period: string): Promise<boolean> {
    const { data, error } = await supabase
      .from('billing_cycle_runs')
      .select('id')
      .eq('period', period)
      .limit(1);
    if (error) throw error;
    return (data?.length ?? 0) > 0;
  }
}

export const billingCycleRunRepository = new BillingCycleRunRepository();
