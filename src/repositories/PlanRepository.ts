import { supabase } from '../services/supabase';
import { Plan } from '../types';

export class PlanRepository {
  async getAll(): Promise<Plan[]> {
    const { data, error } = await supabase
      .from('plans')
      .select('*')
      .order('name');

    if (error) throw error;
    return (data || []).map(row => this.mapRowToPlan(row));
  }

  /** Plans sellable to new sign-ups (is_offered = true), cheapest first. */
  async getOffered(): Promise<Plan[]> {
    const { data, error } = await supabase
      .from('plans')
      .select('*')
      .eq('is_offered', true)
      .order('monthly_cost');

    if (error) throw error;
    return (data || []).map(row => this.mapRowToPlan(row));
  }

  async getById(id: string): Promise<Plan | null> {
    const { data, error } = await supabase
      .from('plans')
      .select('*')
      .eq('id', id)
      .single();

    if (error) throw error;
    return data ? this.mapRowToPlan(data) : null;
  }

  async create(plan: Omit<Plan, 'id'>): Promise<Plan> {
    const { data, error } = await supabase
      .from('plans')
      .insert([this.mapPlanToRow(plan)])
      .select()
      .single();

    if (error) throw error;
    return this.mapRowToPlan(data);
  }

  async update(id: string, plan: Partial<Plan>): Promise<Plan> {
    const { data, error } = await supabase
      .from('plans')
      .update(this.mapPlanToRow(plan))
      .eq('id', id)
      .select()
      .single();

    if (error) throw error;
    return this.mapRowToPlan(data);
  }

  async delete(id: string): Promise<void> {
    const { error } = await supabase
      .from('plans')
      .delete()
      .eq('id', id);

    if (error) throw error;
  }

  /**
   * True when affiliates have the plan or a coverage window froze it. Mirrors
   * the DB guard_plan_in_use trigger: such a plan keeps its price/terms.
   */
  async isInUse(id: string): Promise<boolean> {
    const [profiles, windows] = await Promise.all([
      supabase.from('profiles').select('id', { count: 'exact', head: true }).eq('plan_id', id),
      supabase.from('family_coverage_windows').select('id', { count: 'exact', head: true }).eq('plan_id_snapshot', id),
    ]);
    if (profiles.error) throw profiles.error;
    if (windows.error) throw windows.error;
    return (profiles.count ?? 0) > 0 || (windows.count ?? 0) > 0;
  }

  /**
   * Marca `id` como el plan por defecto, desmarcando el anterior. Delegado a
   * la RPC `set_default_plan` (SECURITY DEFINER) que hace el toggle en una
   * única sentencia UPDATE atómica — evita la ventana de dos UPDATEs
   * secuenciales que podía dejar la tabla sin ningún plan por defecto si el
   * segundo paso fallaba o el id ya no existía.
   */
  async setDefault(id: string): Promise<void> {
    const { data, error } = await supabase.rpc('set_default_plan', { p_plan_id: id });

    if (error) throw error;
    if (!data) throw new Error(`No se pudo marcar el plan ${id} como predeterminado: no encontrado.`);
  }

  private mapRowToPlan(row: any): Plan {
    return {
      id: row.id,
      name: row.name,
      monthlyCost: row.monthly_cost,
      bonifiedConsultations: row.bonified_consultations,
      isUnlimited: row.is_unlimited,
      maxFamilyMembers: row.max_family_members,
      isDefault: row.is_default,
      // Rows predating the billing-period migration may still come back as
      // null/undefined even though the DB column now has a NOT NULL DEFAULT —
      // default defensively rather than propagate null, per spec.
      paidMonths: row.paid_months ?? 1,
      bonusMonths: row.bonus_months ?? 0,
      planKind: row.plan_kind,
      paymentOption: row.payment_option,
      planTier: row.plan_tier ?? 'base',
      isOffered: row.is_offered,
      advisorCommissionAmount: row.advisor_commission_amount,
      // NUMERIC comes back from PostgREST as a string.
      pharmacyDiscountPercent: row.pharmacy_discount_percent == null ? undefined : Number(row.pharmacy_discount_percent),
      metadata: row.metadata,
    };
  }

  private mapPlanToRow(plan: Partial<Plan>): Record<string, any> {
    const row: Record<string, any> = {};
    if (plan.name !== undefined) row.name = plan.name;
    if (plan.monthlyCost !== undefined) row.monthly_cost = plan.monthlyCost;
    if (plan.bonifiedConsultations !== undefined) row.bonified_consultations = plan.bonifiedConsultations;
    if (plan.isUnlimited !== undefined) row.is_unlimited = plan.isUnlimited;
    if (plan.maxFamilyMembers !== undefined) row.max_family_members = plan.maxFamilyMembers;
    if (plan.paidMonths !== undefined) row.paid_months = plan.paidMonths;
    if (plan.bonusMonths !== undefined) row.bonus_months = plan.bonusMonths;
    if (plan.planKind !== undefined) row.plan_kind = plan.planKind;
    if (plan.paymentOption !== undefined) row.payment_option = plan.paymentOption;
    if (plan.planTier !== undefined) row.plan_tier = plan.planTier;
    if (plan.isOffered !== undefined) row.is_offered = plan.isOffered;
    if (plan.advisorCommissionAmount !== undefined) row.advisor_commission_amount = plan.advisorCommissionAmount;
    if (plan.pharmacyDiscountPercent !== undefined) row.pharmacy_discount_percent = plan.pharmacyDiscountPercent;
    if (plan.metadata !== undefined) row.metadata = plan.metadata;
    return row;
  }
}

export const planRepository = new PlanRepository();
