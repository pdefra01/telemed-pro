-- Migration: register_manual_payment opens the coverage window when the affiliate has none
-- (odd/tasks/manual-transfer-payment.md, S6, L9; user decision: affiliates who paid by
-- transfer must have coverage).
--
-- Before: p_extend_coverage=true with no row in family_coverage_windows deferred 'no_window',
-- so transfer-only affiliates never got coverage. Now the window is opened exactly like
-- issue_debito_period_invoice (anchored at the payment date, zero paid months, snapshots from
-- the profile's plan) and then extended one month with the usual last_extended_period guard
-- (paid_through = paid_at + 1 month (+ plan bonus months), paid_months_snapshot 1). A profile
-- without a plan keeps deferring 'no_window'. Affiliates WITH a window behave as before.
-- Same signature and grants as 20261230010000 (CREATE OR REPLACE keeps them).

CREATE OR REPLACE FUNCTION public.register_manual_payment(
  p_entity_id        UUID,
  p_period           TEXT,
  p_amount           NUMERIC,
  p_paid_at          TIMESTAMPTZ,
  p_method           TEXT,
  p_reference        TEXT,
  p_extend_coverage  BOOLEAN
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_profile        public.profiles;
  v_window         public.family_coverage_windows;
  v_invoice        public.invoices;
  v_movement       public.affiliate_account_movements;
  v_amount         NUMERIC(12,2);
  v_method         TEXT := COALESCE(NULLIF(lower(btrim(p_method)), ''), 'transferencia');
  v_reference      TEXT := NULLIF(btrim(p_reference), '');
  v_paid_at        TIMESTAMPTZ := COALESCE(p_paid_at, now());
  v_payment_ref    TEXT;
  v_paid_total     NUMERIC;
  v_window_found   BOOLEAN;
  v_deferred       TEXT := NULL;
  v_extended       BOOLEAN := false;
  v_opened         BOOLEAN := false;
  v_plan           public.plans;
BEGIN
  IF NOT public.is_admin() THEN
    RAISE EXCEPTION 'Acceso denegado: Solo administradores pueden registrar pagos manuales.';
  END IF;

  IF p_period IS NULL OR p_period !~ '^[0-9]{4}-(0[1-9]|1[0-2])$' THEN
    RAISE EXCEPTION 'Periodo invalido: se esperaba formato YYYY-MM (recibido: %)', COALESCE(p_period, '<nulo>');
  END IF;

  IF p_amount IS NULL OR p_amount <= 0 THEN
    RAISE EXCEPTION 'El monto debe ser mayor a cero (recibido: %)', COALESCE(p_amount::text, '<nulo>');
  END IF;
  v_amount := round(p_amount, 2);
  IF v_amount <= 0 THEN
    RAISE EXCEPTION 'El monto debe ser mayor a cero (recibido: %)', p_amount;
  END IF;

  SELECT * INTO v_profile FROM public.profiles WHERE id = p_entity_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Afiliado % no encontrado', p_entity_id;
  END IF;

  -- Mirrors post_payment_movement_from_webhook: a cancellation requested or
  -- applied means no new payment (and no coverage) is registered.
  IF EXISTS (SELECT 1 FROM public.affiliate_cancellations c WHERE c.profile_id = p_entity_id)
     OR v_profile.plan_status = 'cancelled' THEN
    RAISE EXCEPTION 'El afiliado % tiene una baja pendiente; no se puede registrar el pago.', p_entity_id;
  END IF;

  v_payment_ref := 'payment:transfer:' || p_entity_id || ':' || p_period;

  -- Replay: the payment already exists, nothing is posted or extended again.
  SELECT * INTO v_movement FROM public.affiliate_account_movements WHERE external_ref = v_payment_ref;
  IF FOUND THEN
    SELECT * INTO v_invoice FROM public.invoices WHERE id = v_movement.invoice_id;
    RETURN jsonb_build_object(
      'posted', false,
      'movement_id', v_movement.id,
      'invoice_id', v_movement.invoice_id,
      'invoice_status', v_invoice.status,
      'coverage_extended', false,
      'deferred_reason', 'already_posted'
    );
  END IF;

  -- Invoice upsert, same shape as post_billing_charge.
  INSERT INTO public.invoices (entity_type, entity_id, period, net_amount, tax_amount, total_amount, status)
  VALUES ('affiliate', p_entity_id, p_period, v_amount, 0, v_amount, 'issued')
  ON CONFLICT (entity_type, entity_id, period) DO NOTHING
  RETURNING * INTO v_invoice;
  IF NOT FOUND THEN
    SELECT * INTO v_invoice FROM public.invoices
     WHERE entity_type = 'affiliate' AND entity_id = p_entity_id AND period = p_period
       FOR UPDATE;
  END IF;

  IF v_invoice.status = 'cancelled' THEN
    RAISE EXCEPTION 'La factura del periodo % del afiliado % esta cancelada; no se registra el pago.', p_period, p_entity_id;
  END IF;
  IF v_invoice.status = 'paid' THEN
    RAISE EXCEPTION 'La factura del periodo % del afiliado % ya esta paga; no se registra otro pago.', p_period, p_entity_id;
  END IF;

  -- Charge movement, same external_ref as post_billing_charge.
  INSERT INTO public.affiliate_account_movements
    (entity_type, entity_id, family_group_id, type, amount, external_ref, invoice_id, created_by)
  VALUES
    ('affiliate', p_entity_id, v_profile.family_group_id, 'charge', v_invoice.total_amount,
     'charge:affiliate:' || p_entity_id || ':' || p_period, v_invoice.id, auth.uid())
  ON CONFLICT (external_ref) WHERE external_ref IS NOT NULL DO NOTHING;

  -- Payment movement: transfer date and bank reference are stored on the row.
  INSERT INTO public.affiliate_account_movements
    (entity_type, entity_id, family_group_id, type, amount, external_ref, invoice_id, source,
     created_by, receipt_number, paid_at, bank_reference)
  VALUES
    ('affiliate', p_entity_id, v_profile.family_group_id, 'payment', v_amount, v_payment_ref, v_invoice.id, v_method,
     auth.uid(), nextval('public.receipt_number_seq'), v_paid_at, v_reference)
  ON CONFLICT (external_ref) WHERE external_ref IS NOT NULL DO NOTHING
  RETURNING * INTO v_movement;
  IF NOT FOUND THEN
    SELECT * INTO v_movement FROM public.affiliate_account_movements WHERE external_ref = v_payment_ref;
    RETURN jsonb_build_object(
      'posted', false,
      'movement_id', v_movement.id,
      'invoice_id', v_movement.invoice_id,
      'invoice_status', v_invoice.status,
      'coverage_extended', false,
      'deferred_reason', 'already_posted'
    );
  END IF;

  SELECT COALESCE(SUM(amount), 0) INTO v_paid_total
    FROM public.affiliate_account_movements
   WHERE invoice_id = v_invoice.id AND type = 'payment';

  IF v_paid_total >= v_invoice.total_amount THEN
    UPDATE public.invoices SET status = 'paid' WHERE id = v_invoice.id;
    v_invoice.status := 'paid';
  END IF;

  IF NOT p_extend_coverage THEN
    -- Extension is an explicit choice: only the invoice/ledger side is touched.
    IF v_invoice.status = 'paid' THEN
      UPDATE public.profiles SET plan_status = 'active'
       WHERE id = p_entity_id AND COALESCE(plan_status, '') NOT IN ('suspended', 'cancelled');
    END IF;
  ELSIF v_invoice.status <> 'paid' THEN
    v_deferred := 'partial_payment';
  ELSE
    -- Same lock order as the webhook RPC: window first, then profiles.
    IF v_profile.family_group_id IS NOT NULL THEN
      SELECT * INTO v_window FROM public.family_coverage_windows w
       WHERE w.family_group_id = v_profile.family_group_id FOR UPDATE;
    ELSE
      SELECT * INTO v_window FROM public.family_coverage_windows w
       WHERE w.subject_profile_id = p_entity_id FOR UPDATE;
    END IF;
    v_window_found := FOUND;

    UPDATE public.profiles SET plan_status = 'active'
     WHERE id = p_entity_id AND COALESCE(plan_status, '') NOT IN ('suspended', 'cancelled');

    -- No window yet (affiliate who pays by transfer and never had one): open it
    -- like issue_debito_period_invoice (anchored at the payment date, zero paid
    -- months, snapshots from the profile's plan) and extend it below. Without a
    -- plan there is nothing truthful to snapshot, so keep deferring.
    IF NOT v_window_found THEN
      SELECT * INTO v_plan FROM public.plans WHERE id = v_profile.plan_id;
      IF v_profile.plan_id IS NOT NULL AND FOUND THEN
        INSERT INTO public.family_coverage_windows (
          family_group_id, subject_profile_id, plan_id_snapshot,
          period_start, paid_through, granted_quota, is_unlimited, created_by,
          paid_months_snapshot, bonus_months_snapshot, monthly_cost_snapshot
        ) VALUES (
          v_profile.family_group_id,
          CASE WHEN v_profile.family_group_id IS NULL THEN v_profile.id ELSE NULL END,
          v_plan.id,
          v_paid_at,
          v_paid_at,
          CASE WHEN v_plan.is_unlimited THEN NULL ELSE 0 END,
          v_plan.is_unlimited,
          auth.uid(),
          0,
          v_plan.bonus_months,
          v_plan.monthly_cost
        )
        RETURNING * INTO v_window;
        v_window_found := true;
        v_opened := true;
      END IF;
    END IF;

    IF NOT v_window_found THEN
      v_deferred := 'no_window';
    ELSIF NOT v_opened AND v_invoice.period < to_char(v_window.period_start, 'YYYY-MM') THEN
      v_deferred := 'window_reset';
    ELSIF NOT v_opened AND v_window.last_extended_period IS NOT NULL AND v_window.last_extended_period >= v_invoice.period THEN
      v_deferred := 'period_already_extended';
    ELSE
      UPDATE public.family_coverage_windows w SET
        paid_months_snapshot = w.paid_months_snapshot + 1,
        paid_through = w.period_start + make_interval(months =>
                         (w.paid_months_snapshot + 1) + w.bonus_months_snapshot),
        granted_quota = CASE WHEN w.is_unlimited THEN NULL
                        ELSE w.granted_quota + COALESCE((SELECT p.bonified_consultations
                          FROM public.plans p WHERE p.id = w.plan_id_snapshot), 0) END,
        last_extended_period = v_invoice.period
      WHERE w.id = v_window.id;
      v_extended := true;
    END IF;
  END IF;

  RETURN jsonb_build_object(
    'posted', true,
    'movement_id', v_movement.id,
    'invoice_id', v_invoice.id,
    'invoice_status', v_invoice.status,
    'coverage_extended', v_extended,
    'deferred_reason', v_deferred
  );
END;
$$;

COMMENT ON FUNCTION public.register_manual_payment IS
  'Admin-only, one transaction: upserts the affiliate period invoice and its charge movement '
  '(post_billing_charge semantics), posts the payment movement (source = method, default transferencia; '
  'paid_at = transfer date; bank_reference) idempotently by external_ref payment:transfer:{entity}:{period}, '
  'and extends coverage only when p_extend_coverage is true, with the webhook RPC guards '
  '(no_window, window_reset, period_already_extended, partial_payment). Refuses an affiliate with a '
  'pending cancellation, an invalid period (YYYY-MM) or a non-positive amount. Returns '
  '{posted, movement_id, invoice_id, invoice_status, coverage_extended, deferred_reason}; a replay returns '
  'posted=false with deferred_reason already_posted.';

REVOKE ALL ON FUNCTION public.register_manual_payment(UUID, TEXT, NUMERIC, TIMESTAMPTZ, TEXT, TEXT, BOOLEAN) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.register_manual_payment(UUID, TEXT, NUMERIC, TIMESTAMPTZ, TEXT, TEXT, BOOLEAN) TO authenticated;
