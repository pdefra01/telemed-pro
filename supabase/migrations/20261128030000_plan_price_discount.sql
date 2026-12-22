-- Migration: Plan price discount (odd/tasks/plan-individual-plus.md, T3, S4-S7)
-- Description: The $5.000 all-or-nothing discount is a hidden plan row (price 15.000)
-- instead of a per-subscription amount (L3). Every charge path already reads
-- plans.monthly_cost, so none changes; the commission stays the plan's fixed amount.
-- Granting = switching the adhesion request (and its approved profile) to that plan.

ALTER TABLE public.plans
  ADD COLUMN IF NOT EXISTS discounted_plan_id UUID REFERENCES public.plans(id);

COMMENT ON COLUMN public.plans.discounted_plan_id IS 'The hidden plan an advisor may switch a sale to in order to grant the price discount. NULL when the plan allows no discount.';

INSERT INTO public.plans (
  name, monthly_cost, bonified_consultations, is_unlimited, max_family_members,
  paid_months, bonus_months, plan_kind, payment_option, plan_tier, is_offered, advisor_commission_amount
) VALUES
  ('Plan Individual Plus (descuento)', 15000, 0, true, 0, 1, 0, 'individual', 'standard', 'plus_discount', false, 7500)
ON CONFLICT (name) DO NOTHING;

UPDATE public.plans
SET discounted_plan_id = (SELECT id FROM public.plans WHERE name = 'Plan Individual Plus (descuento)')
WHERE name = 'Plan Individual Plus';

ALTER TABLE public.adhesion_requests
  ADD COLUMN IF NOT EXISTS price_discount_granted_by UUID REFERENCES public.profiles(id),
  ADD COLUMN IF NOT EXISTS price_discount_granted_at TIMESTAMPTZ;

COMMENT ON COLUMN public.adhesion_requests.price_discount_granted_by IS 'Advisor, supervisor or admin who granted the price discount (request switched to the plan''s discounted plan). NULL when not granted.';
COMMENT ON COLUMN public.adhesion_requests.price_discount_granted_at IS 'When the price discount was granted. NULL when not granted.';

CREATE OR REPLACE FUNCTION public.set_price_discount(
  p_request_id uuid,
  p_apply boolean,
  p_granted_by uuid
) RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
VOLATILE
AS $$
DECLARE
  v_req public.adhesion_requests%ROWTYPE;
  v_discounted uuid;
  v_base uuid;
BEGIN
  SELECT * INTO v_req FROM public.adhesion_requests WHERE id = p_request_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN 'not_found';
  END IF;

  IF p_granted_by IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.user_roles
    WHERE user_id = p_granted_by AND role IN ('advisor', 'supervisor', 'admin')
  ) THEN
    RETURN 'forbidden';
  END IF;

  IF v_req.plan_id IS NULL THEN
    RETURN 'no_discount_available';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.affiliate_payment_subscriptions s
    WHERE s.status IN ('authorized', 'payment_failed')
      AND (s.adhesion_request_id = p_request_id
           OR (v_req.approved_profile_id IS NOT NULL AND s.profile_id = v_req.approved_profile_id))
  ) THEN
    RETURN 'already_subscribed';
  END IF;

  SELECT id INTO v_base FROM public.plans WHERE discounted_plan_id = v_req.plan_id LIMIT 1;

  IF p_apply THEN
    IF v_base IS NOT NULL THEN
      RETURN 'already_granted';
    END IF;
    SELECT discounted_plan_id INTO v_discounted FROM public.plans WHERE id = v_req.plan_id;
    IF v_discounted IS NULL THEN
      RETURN 'no_discount_available';
    END IF;

    UPDATE public.adhesion_requests
    SET plan_id = v_discounted, price_discount_granted_by = p_granted_by, price_discount_granted_at = now()
    WHERE id = p_request_id;
    IF v_req.approved_profile_id IS NOT NULL THEN
      UPDATE public.profiles SET plan_id = v_discounted WHERE id = v_req.approved_profile_id;
    END IF;
    RETURN 'granted';
  END IF;

  IF v_base IS NULL THEN
    RETURN 'not_granted';
  END IF;

  UPDATE public.adhesion_requests
  SET plan_id = v_base, price_discount_granted_by = NULL, price_discount_granted_at = NULL
  WHERE id = p_request_id;
  IF v_req.approved_profile_id IS NOT NULL THEN
    UPDATE public.profiles SET plan_id = v_base WHERE id = v_req.approved_profile_id;
  END IF;
  RETURN 'revoked';
END;
$$;

COMMENT ON FUNCTION public.set_price_discount IS 'Grants/revokes the all-or-nothing price discount by switching the adhesion request (and approved profile) between a plan and its discounted plan. Service role only; the caller (server) passes the verified grantor, whose role is read from user_roles. Outcomes: not_found, forbidden, no_discount_available, already_subscribed, already_granted, granted, revoked, not_granted.';

REVOKE EXECUTE ON FUNCTION public.set_price_discount(uuid, boolean, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.set_price_discount(uuid, boolean, uuid) TO service_role;
