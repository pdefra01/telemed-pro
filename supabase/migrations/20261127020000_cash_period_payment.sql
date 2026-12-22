-- Migration: cash payment of a period with NO invoice yet
-- (odd/tasks/cash-payment-without-invoice.md, T2; S1, S5, S6, S7).
--
-- 1. cash_payment_attempts gets a third target kind: (profile_id, period).
--    Exactly ONE target kind per row; at most one OPEN attempt per
--    (profile_id, period). Existing rows and RPCs are untouched.
-- 2. claim_cash_payment_period_attempt: same semantics and return shape as
--    claim_cash_payment_attempt, keyed on (profile, period).
-- 3. post_cash_period_payment: settles a cash payment for a period without an
--    invoice, issuing the invoice AT PAYMENT TIME (same shape and charge ref
--    as the monthly cycle / issue_debito_period_invoice) and settling through
--    post_payment_movement_from_webhook. Service role only.

-- ── 1. Third target kind ────────────────────────────────────────────────────
ALTER TABLE public.cash_payment_attempts
  ADD COLUMN IF NOT EXISTS profile_id UUID REFERENCES public.profiles(id) ON DELETE CASCADE,
  ADD COLUMN IF NOT EXISTS period TEXT;

ALTER TABLE public.cash_payment_attempts DROP CONSTRAINT IF EXISTS cash_payment_attempts_one_target_check;
ALTER TABLE public.cash_payment_attempts DROP CONSTRAINT IF EXISTS cash_payment_attempts_period_format_check;
ALTER TABLE public.cash_payment_attempts
  ADD CONSTRAINT cash_payment_attempts_period_format_check
    CHECK (period IS NULL OR period ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
  ADD CONSTRAINT cash_payment_attempts_one_target_check
    CHECK (
      (invoice_id IS NOT NULL)::int
      + (adhesion_request_id IS NOT NULL)::int
      + (profile_id IS NOT NULL AND period IS NOT NULL)::int = 1
      AND (profile_id IS NULL) = (period IS NULL)
    );

CREATE UNIQUE INDEX IF NOT EXISTS cash_payment_attempts_one_open_period
  ON public.cash_payment_attempts (profile_id, period)
  WHERE profile_id IS NOT NULL AND status IN ('reserved', 'pending');

-- Same helper, same keys, plus profile_id and period (null for the old targets).
CREATE OR REPLACE FUNCTION public.cash_payment_attempt_json(p_row public.cash_payment_attempts, p_claim TEXT)
RETURNS JSONB
LANGUAGE sql
IMMUTABLE
SET search_path = public
AS $$
  SELECT jsonb_build_object(
    'claim', p_claim,
    'attempt_id', p_row.id,
    'status', p_row.status,
    'payment_method_id', p_row.payment_method_id,
    'amount', p_row.amount,
    'mp_payment_id', p_row.mp_payment_id,
    'ticket_url', p_row.ticket_url,
    'payment_method_reference_id', p_row.payment_method_reference_id,
    'expires_at', p_row.expires_at,
    'profile_id', p_row.profile_id,
    'period', p_row.period
  );
$$;

-- ── 2. Claim for a (profile, period) target ─────────────────────────────────
CREATE OR REPLACE FUNCTION public.claim_cash_payment_period_attempt(
  p_profile_id UUID,
  p_period TEXT,
  p_payment_method_id TEXT,
  p_amount NUMERIC,
  p_expires_at TIMESTAMPTZ
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_row public.cash_payment_attempts;
BEGIN
  IF NOT public.is_service_role() THEN
    RAISE EXCEPTION 'forbidden';
  END IF;

  IF p_profile_id IS NULL THEN
    RAISE EXCEPTION 'profile is required' USING ERRCODE = '22023';
  END IF;
  IF p_period IS NULL OR p_period !~ '^[0-9]{4}-(0[1-9]|1[0-2])$' THEN
    RAISE EXCEPTION 'period must be YYYY-MM' USING ERRCODE = '22023';
  END IF;
  IF p_payment_method_id IS NULL OR p_payment_method_id NOT IN ('rapipago', 'pagofacil') THEN
    RAISE EXCEPTION 'payment method must be rapipago or pagofacil' USING ERRCODE = '22023';
  END IF;
  IF p_amount IS NULL OR p_amount <= 0 THEN
    RAISE EXCEPTION 'amount must be positive' USING ERRCODE = '22023';
  END IF;
  IF p_expires_at IS NULL OR p_expires_at <= now() THEN
    RAISE EXCEPTION 'expiry must be in the future' USING ERRCODE = '22023';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('cash_attempt_period:' || p_profile_id::text || ':' || p_period));

  -- A ticket already paid for this target: never open another one.
  SELECT * INTO v_row FROM public.cash_payment_attempts
   WHERE status = 'approved' AND profile_id = p_profile_id AND period = p_period
   ORDER BY created_at DESC LIMIT 1;
  IF FOUND THEN
    RETURN public.cash_payment_attempt_json(v_row, 'already_paid');
  END IF;

  -- Close open attempts that can no longer be paid: past their expiry, or
  -- reserved for over two minutes without a ticket (the creating call died).
  UPDATE public.cash_payment_attempts
     SET status = CASE WHEN status = 'reserved' AND expires_at > now() THEN 'cancelled' ELSE 'expired' END,
         updated_at = now()
   WHERE status IN ('reserved', 'pending')
     AND profile_id = p_profile_id AND period = p_period
     AND (expires_at <= now()
       OR (status = 'reserved' AND mp_payment_id IS NULL AND created_at < now() - interval '2 minutes'));

  SELECT * INTO v_row FROM public.cash_payment_attempts
   WHERE status IN ('reserved', 'pending') AND profile_id = p_profile_id AND period = p_period
   ORDER BY created_at DESC LIMIT 1;
  IF FOUND THEN
    RETURN public.cash_payment_attempt_json(v_row, 'existing');
  END IF;

  INSERT INTO public.cash_payment_attempts
    (profile_id, period, payment_method_id, amount, expires_at)
  VALUES
    (p_profile_id, p_period, p_payment_method_id, p_amount, p_expires_at)
  RETURNING * INTO v_row;

  RETURN public.cash_payment_attempt_json(v_row, 'reserved');
END;
$$;

COMMENT ON FUNCTION public.claim_cash_payment_period_attempt IS
  'Service-role-only. Reserves the single open cash-ticket slot for a (profile, period) with no invoice, under an advisory lock before any Mercado Pago call. Same semantics and return shape as claim_cash_payment_attempt: claim = reserved | existing | already_paid.';

-- ── 3. Settle a cash payment for a period without an invoice ────────────────
CREATE OR REPLACE FUNCTION public.post_cash_period_payment(
  p_profile_id   UUID,
  p_period       TEXT,
  p_amount       NUMERIC,
  p_external_ref TEXT,
  p_source       TEXT,
  p_occurred_at  TIMESTAMPTZ
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_profile         public.profiles;
  v_window_id       UUID;
  v_invoice         public.invoices;
  v_invoice_created BOOLEAN;
  v_result          public.webhook_payment_result;
BEGIN
  IF NOT public.is_service_role() THEN
    RAISE EXCEPTION 'forbidden';
  END IF;

  IF p_profile_id IS NULL THEN
    RAISE EXCEPTION 'profile is required' USING ERRCODE = '22023';
  END IF;
  IF p_period IS NULL OR p_period !~ '^[0-9]{4}-(0[1-9]|1[0-2])$' THEN
    RAISE EXCEPTION 'period must be YYYY-MM' USING ERRCODE = '22023';
  END IF;
  IF p_amount IS NULL OR p_amount <= 0 THEN
    RAISE EXCEPTION 'amount must be positive' USING ERRCODE = '22023';
  END IF;
  IF p_external_ref IS NULL OR p_external_ref = '' THEN
    RAISE EXCEPTION 'external_ref is required' USING ERRCODE = '22023';
  END IF;
  IF p_source IS NULL OR p_source = '' THEN
    RAISE EXCEPTION 'source is required' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_profile FROM public.profiles WHERE id = p_profile_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'profile not found' USING ERRCODE = '22023';
  END IF;

  -- Locks, in the order renew_coverage_window and the webhook RPC use
  -- (family_coverage_windows THEN profiles), so there is no AB-BA deadlock:
  -- two concurrent payments for the same affiliate serialize here and the
  -- second one observes the committed window / invoice / movements.
  IF v_profile.family_group_id IS NOT NULL THEN
    SELECT id INTO v_window_id FROM public.family_coverage_windows
     WHERE family_group_id = v_profile.family_group_id FOR UPDATE;
  ELSE
    SELECT id INTO v_window_id FROM public.family_coverage_windows
     WHERE subject_profile_id = p_profile_id FOR UPDATE;
  END IF;
  -- Re-read under the profile row lock: state checks below see committed data.
  SELECT * INTO v_profile FROM public.profiles WHERE id = p_profile_id FOR UPDATE;

  -- Same criterion post_payment_movement_from_webhook / cash_owed_cuota use.
  IF v_profile.plan_status = 'cancelled'
     OR EXISTS (SELECT 1 FROM public.affiliate_cancellations c WHERE c.profile_id = p_profile_id) THEN
    RETURN jsonb_build_object('posted', false, 'deferred_reason', 'affiliate_cancelled',
      'invoice_id', NULL, 'invoice_created', false);
  END IF;
  IF v_profile.plan_status = 'suspended' THEN
    RETURN jsonb_build_object('posted', false, 'deferred_reason', 'suspended',
      'invoice_id', NULL, 'invoice_created', false);
  END IF;
  -- Never opens a window here: an admin resolves it.
  IF v_window_id IS NULL THEN
    RETURN jsonb_build_object('posted', false, 'deferred_reason', 'no_window',
      'invoice_id', NULL, 'invoice_created', false);
  END IF;

  -- Invoice upsert for the period, same shape as post_billing_charge. An
  -- invoice that already exists (issued earlier, or created meanwhile by the
  -- monthly cycle) is reused as is, whatever its amount.
  INSERT INTO public.invoices (entity_type, entity_id, period, net_amount, tax_amount, total_amount, status)
  VALUES ('affiliate', p_profile_id, p_period, p_amount, 0, p_amount, 'issued')
  ON CONFLICT (entity_type, entity_id, period) DO NOTHING
  RETURNING * INTO v_invoice;
  v_invoice_created := FOUND;
  IF NOT v_invoice_created THEN
    SELECT * INTO v_invoice FROM public.invoices
     WHERE entity_type = 'affiliate' AND entity_id = p_profile_id AND period = p_period;
  END IF;

  -- Charge movement with the EXACT ref the cycle uses, so a later monthly
  -- cycle for this period never duplicates it.
  INSERT INTO public.affiliate_account_movements
    (entity_type, entity_id, family_group_id, type, amount, external_ref, invoice_id, source, created_by)
  VALUES
    ('affiliate', p_profile_id, v_profile.family_group_id, 'charge', v_invoice.total_amount,
     'charge:affiliate:' || p_profile_id || ':' || p_period, v_invoice.id, p_source, NULL)
  ON CONFLICT (external_ref) WHERE external_ref IS NOT NULL DO NOTHING;

  -- Settle: posts the payment (idempotent by external_ref), flips the invoice
  -- and extends the window exactly once.
  v_result := public.post_payment_movement_from_webhook(
    v_invoice.id, 'affiliate', p_profile_id, p_amount::DECIMAL(12,2), p_external_ref, p_source, p_occurred_at);

  RETURN to_jsonb(v_result) || jsonb_build_object('invoice_id', v_invoice.id, 'invoice_created', v_invoice_created);
END;
$$;

COMMENT ON FUNCTION public.post_cash_period_payment IS
  'Service-role-only. Settles a cash payment for a period with no invoice yet: under the window and profile row locks, '
  'upserts the invoice for (affiliate, period) (reusing any existing one as is), writes the charge movement with the '
  'cycle ref charge:affiliate:<id>:<period> (ON CONFLICT DO NOTHING), then settles through '
  'post_payment_movement_from_webhook (idempotent by external_ref). Cancelled, suspended or window-less affiliates get '
  '{posted:false, deferred_reason} and no invoice. Returns the webhook result merged with {invoice_id, invoice_created}.';

REVOKE EXECUTE ON FUNCTION public.claim_cash_payment_period_attempt(UUID, TEXT, TEXT, NUMERIC, TIMESTAMPTZ) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_cash_payment_period_attempt(UUID, TEXT, TEXT, NUMERIC, TIMESTAMPTZ) TO service_role;
REVOKE EXECUTE ON FUNCTION public.post_cash_period_payment(UUID, TEXT, NUMERIC, TEXT, TEXT, TIMESTAMPTZ) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.post_cash_period_payment(UUID, TEXT, NUMERIC, TEXT, TEXT, TIMESTAMPTZ) TO service_role;
