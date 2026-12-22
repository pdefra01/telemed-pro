-- Migration: cash_owed_cuota (odd/tasks/cash-payment-without-invoice.md, T1; S2, S3, S6, S7).
--
-- Read-only, service-role-only RPC that says what an affiliate owes for ONE
-- cash payment, with no invoice required:
--   * an existing 'issued' invoice wins (the OLDEST by period): its amount;
--   * otherwise the window-based rule of the monthly billing cycle
--     (BillingService.runMonthlyBillingCycle + CoverageWindowBilling):
--       elapsed = whole months between the window's period_start month and the
--       period (UTC); elapsed < paid_months_snapshot -> 'paid' month (cycle
--       posts monthly_cost_snapshot); then bonus_months_snapshot -> 'bonus'
--       (posts 0, nothing to pay); anything else (or elapsed < 0) -> 'expired'
--       (the cycle never bills it).
--     The oldest period, from the window's opening month up to the month of
--     p_now, that is a paid month with amount > 0 and is not already covered
--     (a paid/cancelled invoice for it, or period <= last_extended_period, the
--     same test post_payment_movement_from_webhook uses to not extend twice)
--     is the one owed, for monthly_cost_snapshot.
-- Never raises for a non-payable state: it returns owed=false with a reason.
-- It writes nothing.

CREATE OR REPLACE FUNCTION public.cash_owed_cuota(
  p_profile_id UUID,
  p_now        TIMESTAMPTZ DEFAULT now()
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_profile      public.profiles;
  v_plan         public.plans;
  v_snap_plan    public.plans;
  v_window       public.family_coverage_windows;
  v_invoice      public.invoices;
  v_start_month  DATE;
  v_cur_month    DATE;
  v_cur_elapsed  INTEGER;
  v_last         INTEGER;
  v_i            INTEGER;
  v_period       TEXT;
BEGIN
  IF NOT public.is_service_role() THEN
    RAISE EXCEPTION 'forbidden';
  END IF;

  SELECT * INTO v_profile FROM public.profiles WHERE id = p_profile_id;
  IF NOT FOUND OR v_profile.role IS DISTINCT FROM 'patient' THEN
    RETURN jsonb_build_object('owed', false, 'reason', 'no_profile', 'period', NULL,
      'amount', NULL, 'invoice_id', NULL, 'source', NULL);
  END IF;

  -- Same criterion post_payment_movement_from_webhook uses for "cancelled".
  IF v_profile.plan_status = 'cancelled'
     OR EXISTS (SELECT 1 FROM public.affiliate_cancellations c WHERE c.profile_id = p_profile_id) THEN
    RETURN jsonb_build_object('owed', false, 'reason', 'cancelled_affiliate', 'period', NULL,
      'amount', NULL, 'invoice_id', NULL, 'source', NULL);
  END IF;

  IF v_profile.plan_status = 'suspended' THEN
    RETURN jsonb_build_object('owed', false, 'reason', 'suspended', 'period', NULL,
      'amount', NULL, 'invoice_id', NULL, 'source', NULL);
  END IF;

  IF EXISTS (SELECT 1 FROM public.affiliate_payment_subscriptions s
              WHERE s.profile_id = p_profile_id AND s.status IN ('authorized', 'payment_failed')) THEN
    RETURN jsonb_build_object('owed', false, 'reason', 'active_debit', 'period', NULL,
      'amount', NULL, 'invoice_id', NULL, 'source', NULL);
  END IF;

  -- An issued invoice wins: the OLDEST by period.
  SELECT * INTO v_invoice FROM public.invoices
   WHERE entity_type = 'affiliate' AND entity_id = p_profile_id AND status = 'issued'
   ORDER BY period ASC, created_at ASC, id ASC
   LIMIT 1;
  IF FOUND THEN
    RETURN jsonb_build_object('owed', true, 'reason', 'issued_invoice', 'period', v_invoice.period,
      'amount', v_invoice.total_amount, 'invoice_id', v_invoice.id, 'source', 'invoice');
  END IF;

  -- Window-based rule: only what the monthly cycle itself would bill
  -- (direct affiliates, not free advisor family groups, with a plan and a window).
  IF v_profile.agreement_id IS NOT NULL THEN
    RETURN jsonb_build_object('owed', false, 'reason', 'agreement_affiliate', 'period', NULL,
      'amount', NULL, 'invoice_id', NULL, 'source', NULL);
  END IF;
  IF v_profile.family_group_id IS NOT NULL AND EXISTS (
       SELECT 1 FROM public.profiles a
        WHERE a.role = 'advisor' AND a.is_active = true AND a.family_group_id = v_profile.family_group_id) THEN
    RETURN jsonb_build_object('owed', false, 'reason', 'advisor_family_group', 'period', NULL,
      'amount', NULL, 'invoice_id', NULL, 'source', NULL);
  END IF;

  IF v_profile.plan_id IS NOT NULL THEN
    SELECT * INTO v_plan FROM public.plans WHERE id = v_profile.plan_id;
  END IF;
  IF v_plan.id IS NULL THEN
    RETURN jsonb_build_object('owed', false, 'reason', 'no_plan', 'period', NULL,
      'amount', NULL, 'invoice_id', NULL, 'source', NULL);
  END IF;

  IF v_profile.family_group_id IS NOT NULL THEN
    SELECT * INTO v_window FROM public.family_coverage_windows w WHERE w.family_group_id = v_profile.family_group_id;
  ELSE
    SELECT * INTO v_window FROM public.family_coverage_windows w WHERE w.subject_profile_id = p_profile_id;
  END IF;
  -- NULL snapshots are "no window" for the cycle (never bill an unverifiable amount).
  IF v_window.id IS NULL
     OR v_window.paid_months_snapshot IS NULL
     OR v_window.bonus_months_snapshot IS NULL
     OR v_window.monthly_cost_snapshot IS NULL THEN
    RETURN jsonb_build_object('owed', false, 'reason', 'no_window', 'period', NULL,
      'amount', NULL, 'invoice_id', NULL, 'source', NULL);
  END IF;

  -- Block plans (one payment covers several months): not supported, never guessed.
  IF v_plan.paid_months > 1 OR v_plan.payment_option IN ('prepaid_6', 'prepaid_12') THEN
    RETURN jsonb_build_object('owed', false, 'reason', 'block_plan_unsupported', 'period', NULL,
      'amount', NULL, 'invoice_id', NULL, 'source', NULL);
  END IF;
  IF v_window.plan_id_snapshot IS NOT NULL THEN
    SELECT * INTO v_snap_plan FROM public.plans WHERE id = v_window.plan_id_snapshot;
    IF FOUND AND (v_snap_plan.paid_months > 1 OR v_snap_plan.payment_option IN ('prepaid_6', 'prepaid_12')) THEN
      RETURN jsonb_build_object('owed', false, 'reason', 'block_plan_unsupported', 'period', NULL,
        'amount', NULL, 'invoice_id', NULL, 'source', NULL);
    END IF;
  END IF;

  -- Calendar months in UTC, like calculateElapsedMonths (getUTCFullYear/getUTCMonth).
  v_start_month := date_trunc('month', v_window.period_start AT TIME ZONE 'UTC')::date;
  v_cur_month   := date_trunc('month', p_now AT TIME ZONE 'UTC')::date;
  v_cur_elapsed := (EXTRACT(YEAR FROM v_cur_month)::int - EXTRACT(YEAR FROM v_start_month)::int) * 12
                 + (EXTRACT(MONTH FROM v_cur_month)::int - EXTRACT(MONTH FROM v_start_month)::int);

  -- elapsed = v_i; periods before the opening month are 'expired', never billed.
  IF v_cur_elapsed >= 0 AND v_window.monthly_cost_snapshot > 0 THEN
    v_last := LEAST(v_cur_elapsed, v_window.paid_months_snapshot - 1);
    FOR v_i IN 0..v_last LOOP
      v_period := to_char((v_start_month + make_interval(months => v_i))::date, 'YYYY-MM');
      -- Already extended for this period (same test as the webhook RPC).
      IF v_window.last_extended_period IS NOT NULL AND v_window.last_extended_period >= v_period THEN
        CONTINUE;
      END IF;
      -- Already settled (paid) or closed (cancelled) invoice for the period.
      IF EXISTS (SELECT 1 FROM public.invoices i
                  WHERE i.entity_type = 'affiliate' AND i.entity_id = p_profile_id
                    AND i.period = v_period AND i.status IN ('paid', 'cancelled')) THEN
        CONTINUE;
      END IF;
      RETURN jsonb_build_object('owed', true, 'reason', 'window_period', 'period', v_period,
        'amount', v_window.monthly_cost_snapshot, 'invoice_id', NULL, 'source', 'window');
    END LOOP;
  END IF;

  -- Nothing owed: classify the current month for the reason.
  IF v_cur_elapsed >= 0
     AND v_cur_elapsed >= v_window.paid_months_snapshot
     AND v_cur_elapsed < v_window.paid_months_snapshot + v_window.bonus_months_snapshot THEN
    RETURN jsonb_build_object('owed', false, 'reason', 'bonus_month', 'period', NULL,
      'amount', NULL, 'invoice_id', NULL, 'source', NULL);
  END IF;
  IF v_cur_elapsed < 0 OR v_cur_elapsed >= v_window.paid_months_snapshot + v_window.bonus_months_snapshot THEN
    RETURN jsonb_build_object('owed', false, 'reason', 'expired_window', 'period', NULL,
      'amount', NULL, 'invoice_id', NULL, 'source', NULL);
  END IF;
  RETURN jsonb_build_object('owed', false, 'reason', 'nothing_unpaid', 'period', NULL,
    'amount', NULL, 'invoice_id', NULL, 'source', NULL);
END;
$$;

COMMENT ON FUNCTION public.cash_owed_cuota IS
  'Service-role-only, read-only. What an affiliate owes for ONE cash payment with no invoice required: '
  '{owed, reason, period, amount, invoice_id, source}. The oldest issued invoice wins (source invoice); '
  'otherwise the oldest unpaid period the coverage window classifies as a paid month, for '
  'monthly_cost_snapshot (source window), exactly as the monthly billing cycle classifies it. Returns '
  'owed=false with a reason (no_profile, cancelled_affiliate, suspended, active_debit, agreement_affiliate, '
  'advisor_family_group, no_plan, no_window, block_plan_unsupported, bonus_month, expired_window, '
  'nothing_unpaid) instead of raising.';

REVOKE EXECUTE ON FUNCTION public.cash_owed_cuota(UUID, TIMESTAMPTZ) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.cash_owed_cuota(UUID, TIMESTAMPTZ) TO service_role;
