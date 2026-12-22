-- Migration: Plan Individual Plus (odd/tasks/plan-individual-plus.md, T1)
-- Description: A second Individual plan ($20.000) is sold next to the current one
-- ($14.999). The catalog allowed one offered plan per (plan_kind, payment_option);
-- a tier is added to that key so both coexist. Offering a new version still
-- withdraws the previous offered plan of the SAME tier. Existing plans are 'base'.

ALTER TABLE public.plans
  ADD COLUMN IF NOT EXISTS plan_tier TEXT NOT NULL DEFAULT 'base';

COMMENT ON COLUMN public.plans.plan_tier IS 'Sellable variant within (plan_kind, payment_option): base (original catalog) or plus. At most one offered plan per (plan_kind, payment_option, plan_tier).';

DROP INDEX IF EXISTS public.plans_one_offered_per_option_idx;
CREATE UNIQUE INDEX plans_one_offered_per_option_idx
  ON public.plans (plan_kind, payment_option, plan_tier)
  WHERE is_offered;

CREATE OR REPLACE FUNCTION public.withdraw_previous_offered_plan()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  UPDATE public.plans
  SET is_offered = false
  WHERE is_offered
    AND plan_kind = NEW.plan_kind
    AND payment_option = NEW.payment_option
    AND plan_tier = NEW.plan_tier
    AND id <> NEW.id;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS plans_withdraw_previous_offered ON public.plans;
CREATE TRIGGER plans_withdraw_previous_offered
  BEFORE INSERT OR UPDATE OF is_offered, plan_kind, payment_option, plan_tier ON public.plans
  FOR EACH ROW
  WHEN (NEW.is_offered)
  EXECUTE FUNCTION public.withdraw_previous_offered_plan();

INSERT INTO public.plans (
  name, monthly_cost, bonified_consultations, is_unlimited, max_family_members,
  paid_months, bonus_months, plan_kind, payment_option, plan_tier, is_offered, advisor_commission_amount
) VALUES
  ('Plan Individual Plus', 20000, 0, true, 0, 1, 0, 'individual', 'standard', 'plus', true, 7500)
ON CONFLICT (name) DO NOTHING;
