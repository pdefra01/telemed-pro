-- Migration: record the date of each affiliate's first collection
-- (odd/tasks/manual-transfer-payment.md, T8, S9 "para el primer cobro si o si").
--
-- Adds profiles.first_paid_at (nullable) and sets it from the real payment date, keeping the
-- EARLIEST one when payments arrive out of order (set when NULL or when the new date is earlier).
-- Existing rows are NOT backfilled here (needs explicit user authorization and verified dates).
--
-- Functions replaced (full latest definitions copied; the only change is the first_paid_at update;
-- CREATE OR REPLACE keeps signatures, comments and grants):
--   register_manual_payment             (20261230020000)  date: p_paid_at
--   post_payment_movement_from_webhook  (20261113010000)  date: p_occurred_at (now() if NULL); also
--                                       reached by post_cash_period_payment and the MP webhook
--   post_payment_movement               (20260722010000)  'Conciliar Pago': receives no date, so now()
--   post_adhesion_checkout_payment      (20261121020000)  date: adhesion_requests.paid_at (now() if NULL)
-- Also replaced: guard_profile_privileged_columns (20261111000000) now guards first_paid_at.
-- Not touched: post_manual_adjustment (generic ledger correction, no invoice, no payment date;
-- would invent a date), issue_debito_period_invoice and post_billing_charge (charges only).

ALTER TABLE public.profiles ADD COLUMN IF NOT EXISTS first_paid_at TIMESTAMPTZ;
COMMENT ON COLUMN public.profiles.first_paid_at IS
  'Date of the affiliate''s first real collection (earliest payment date seen by the ledger RPCs). NULL until a payment is recorded; not backfilled automatically.';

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

  -- first_paid_at: keep the EARLIEST real collection date (only reached when this call posted).
  UPDATE public.profiles SET first_paid_at = v_paid_at
   WHERE id = p_entity_id AND (first_paid_at IS NULL OR first_paid_at > v_paid_at);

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

CREATE OR REPLACE FUNCTION public.post_payment_movement_from_webhook(
  p_invoice_id    UUID,
  p_entity_type   TEXT,
  p_entity_id     UUID,
  p_amount        DECIMAL(12,2),
  p_external_ref  TEXT,
  p_source        TEXT DEFAULT 'mercadopago',
  p_occurred_at   TIMESTAMPTZ DEFAULT NULL
)
RETURNS public.webhook_payment_result
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_invoice                 public.invoices;
  v_movement                public.affiliate_account_movements;
  v_family_group_id         UUID;
  v_profile                 public.profiles;
  v_window                  public.family_coverage_windows;
  v_policy                  JSONB;
  v_mode                    TEXT;
  v_balance                 NUMERIC;
  v_posted                  BOOLEAN;
  v_invoice_was_paid_before BOOLEAN;
  v_invoice_was_cancelled   BOOLEAN;
  v_window_found            BOOLEAN;
  v_paid_total              NUMERIC;
  v_result                  public.webhook_payment_result;
  v_receipt_number          INTEGER;  -- [NEW] correlative receipt number
BEGIN
  IF NOT public.is_service_role() THEN
    RAISE EXCEPTION 'forbidden';
  END IF;

  IF p_entity_type <> 'affiliate' THEN
    RAISE EXCEPTION 'post_payment_movement_from_webhook solo soporta entity_type=affiliate (recibido: %)', p_entity_type;
  END IF;

  IF p_external_ref IS NULL OR p_external_ref = '' THEN
    RAISE EXCEPTION 'post_payment_movement_from_webhook requiere un external_ref no vacio para garantizar idempotencia.';
  END IF;

  -- Row-lock the invoice for the duration of this transaction — mirrors
  -- post_payment_movement:256-263 and, by locking the SAME row, serializes
  -- against the admin manual-reconciliation path racing on one invoice
  -- (R16): whichever commits second observes the committed status below.
  SELECT * INTO v_invoice FROM public.invoices WHERE id = p_invoice_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Factura % no encontrada', p_invoice_id;
  END IF;

  -- I10: captured BEFORE this movement's own flip, so a second genuinely
  -- distinct payment against an already-paid invoice (R15) still posts (the
  -- credit is real) but never extends coverage a second time.
  v_invoice_was_paid_before := (v_invoice.status = 'paid');

  -- Fix 2: cancelled invoices must never be silently resurrected to 'paid'
  -- by a stray/redelivered webhook payment against an admin-cancelled
  -- invoice — captured alongside v_invoice_was_paid_before, BEFORE this
  -- movement's own flip.
  v_invoice_was_cancelled := (v_invoice.status = 'cancelled');

  SELECT family_group_id INTO v_family_group_id FROM public.profiles WHERE id = p_entity_id;

  -- [NEW] Assign a correlative receipt number from the shared sequence.
  -- nextval() is called BEFORE the INSERT so that ON CONFLICT DO NOTHING
  -- (idempotent replay) never retries the insert and never wastes a second
  -- sequence number. The value is consumed once; if the insert is skipped by
  -- ON CONFLICT the sequence gap is intentional and harmless (same behavior
  -- as post_manual_adjustment).
  v_receipt_number := nextval('public.receipt_number_seq');

  -- Idempotent insert (D4 pattern). Unlike post_payment_movement, this path
  -- never RAISEs when the invoice is already paid — MP redelivery (R13) and
  -- a second legitimate payment (R15) must both be able to reach this insert
  -- and let ON CONFLICT decide, not an exception.
  INSERT INTO public.affiliate_account_movements
    (entity_type, entity_id, family_group_id, type, amount, external_ref, invoice_id, source, created_by, receipt_number)
  VALUES
    (p_entity_type, p_entity_id, v_family_group_id, 'payment', p_amount, p_external_ref, p_invoice_id, p_source, NULL, v_receipt_number)
  ON CONFLICT (external_ref) WHERE external_ref IS NOT NULL DO NOTHING
  RETURNING * INTO v_movement;

  IF FOUND THEN
    v_posted := true;
  ELSE
    v_posted := false;
    SELECT * INTO v_movement
    FROM public.affiliate_account_movements
    WHERE external_ref = p_external_ref;
  END IF;

  -- Defensive: external_ref is globally unique, but guard against an
  -- app-layer bug reusing a ref across different invoices.
  IF v_movement.invoice_id IS DISTINCT FROM p_invoice_id THEN
    RAISE EXCEPTION 'external_ref % ya pertenece a la factura %, no a %; posible reuso de referencia entre facturas.', p_external_ref, v_movement.invoice_id, p_invoice_id;
  END IF;

  -- first_paid_at: keep the EARLIEST real collection date. Only the call that posted the
  -- movement writes it, so a replay never changes it.
  IF v_posted THEN
    UPDATE public.profiles SET first_paid_at = COALESCE(p_occurred_at, now())
     WHERE id = p_entity_id
       AND (first_paid_at IS NULL OR first_paid_at > COALESCE(p_occurred_at, now()));
  END IF;

  -- Fix 1: the status-flip and partial-payment determination must be based
  -- on the CUMULATIVE sum of every 'payment'-type movement posted against
  -- this invoice (including the one just inserted/found above), not on
  -- p_amount alone — otherwise a second, later, distinct partial payment
  -- that completes the invoice would never flip it to 'paid'.
  SELECT COALESCE(SUM(amount), 0) INTO v_paid_total
  FROM public.affiliate_account_movements
  WHERE invoice_id = p_invoice_id AND type = 'payment';

  -- I9: flip to paid / reactivate the plan ONLY when the cumulative payments
  -- cover the invoice in full, and never when the invoice was cancelled
  -- (Fix 2). A partial payment posts the real amount but leaves the
  -- invoice 'issued'.
  IF v_posted AND NOT v_invoice_was_cancelled AND v_paid_total >= v_invoice.total_amount THEN
    UPDATE public.invoices SET status = 'paid' WHERE id = p_invoice_id;
    v_invoice.status := 'paid';
  END IF;

  v_result.posted := v_posted;
  v_result.movement_id := v_movement.id;
  v_result.invoice_id := p_invoice_id;
  v_result.invoice_status := v_invoice.status;
  v_result.coverage_extended := false;
  v_result.deferred_reason := NULL;

  -- I6: extension runs ONLY when THIS call is the one that actually posted
  -- the movement (FOUND after ON CONFLICT DO NOTHING). A duplicate/replayed
  -- call never re-extends (R12/R13).
  IF NOT v_posted THEN
    RETURN v_result;
  END IF;

  -- Fix 2: the movement is still posted (money received is real), but a
  -- cancelled invoice must never be resurrected to 'paid' nor have its
  -- coverage extended by a stray/redelivered payment.
  IF v_invoice_was_cancelled THEN
    v_result.deferred_reason := 'invoice_cancelled';
    RETURN v_result;
  END IF;

  -- I10 (continued): the payment is a legitimate second credit (R15/R16),
  -- but coverage was already extended for this invoice by an earlier,
  -- distinct payment.
  IF v_invoice_was_paid_before THEN
    -- R-JD5: this is a legitimate, distinct second payment against an
    -- invoice that was already 'paid' (e.g. by an earlier payment or by
    -- admin manual reconciliation). It returns BEFORE the family_coverage_windows
    -- lock below, so it never participates in the lock-order guarded by the
    -- deadlock fix further down — reactivating the profile here is safe and
    -- does not need to wait for that ordering.
    -- Never reactivates a suspended or cancelled affiliate (affiliate-cancellation S2).
    UPDATE public.profiles SET plan_status = 'active'
     WHERE id = p_entity_id
       AND COALESCE(plan_status, '') NOT IN ('suspended', 'cancelled')
       AND NOT EXISTS (SELECT 1 FROM public.affiliate_cancellations c WHERE c.profile_id = p_entity_id);
    v_result.deferred_reason := 'invoice_already_paid';
    RETURN v_result;
  END IF;

  -- I9 (continued): a partial payment never triggers extension. Uses the
  -- CUMULATIVE paid total (Fix 1), so this only holds while the sum of all
  -- payments against this invoice still falls short of the total.
  IF v_paid_total < v_invoice.total_amount THEN
    v_result.deferred_reason := 'partial_payment';
    RETURN v_result;
  END IF;

  SELECT * INTO v_profile FROM public.profiles WHERE id = p_entity_id;

  -- R18: lock the window BEFORE the balance read, so the balance guard, the
  -- I10 capture and this UPDATE all observe one committed row version — the
  -- second of two concurrent extensions blocks here until the first commits,
  -- then re-reads the COMMITTED paid_months_snapshot.
  IF v_profile.family_group_id IS NOT NULL THEN
    SELECT * INTO v_window FROM public.family_coverage_windows w
     WHERE w.family_group_id = v_profile.family_group_id FOR UPDATE;
  ELSE
    SELECT * INTO v_window FROM public.family_coverage_windows w
     WHERE w.subject_profile_id = p_entity_id FOR UPDATE;
  END IF;
  -- Captured immediately: the profiles UPDATE below also sets FOUND (to
  -- whether it affected a row), which would otherwise clobber the window
  -- lookup's FOUND before the NOT FOUND check further down can read it.
  v_window_found := FOUND;

  -- Deadlock fix: this UPDATE used to run immediately after the invoice
  -- status flip, BEFORE the window lock above — the exact opposite lock
  -- order from renew_coverage_window (family_coverage_windows THEN
  -- profiles). Two concurrent transactions taking opposite lock orders on
  -- the same two rows (an admin renewal and a webhook payment against the
  -- same profile/family) is a textbook AB-BA deadlock. Moved here, AFTER
  -- the window lock, so both functions always acquire
  -- family_coverage_windows before profiles. Reaching this point already
  -- guarantees v_posted, NOT v_invoice_was_cancelled, v_paid_total >=
  -- v_invoice.total_amount AND NOT v_invoice_was_paid_before — that last
  -- condition returns earlier above with its OWN profiles reactivation
  -- (see the invoice_was_paid_before branch), precisely because that path
  -- never reaches the window lock and therefore needs no lock-ordering
  -- protection. This UPDATE preserves the original
  -- unconditional-on-full-payment behavior for the remaining path,
  -- including running even when no window exists for this profile (the
  -- NOT FOUND check below still fires on the CAPTURED v_window_found, not
  -- on this UPDATE's own FOUND).
  -- Never reactivates a suspended or cancelled affiliate (affiliate-cancellation S2).
  UPDATE public.profiles SET plan_status = 'active'
   WHERE id = p_entity_id
     AND COALESCE(plan_status, '') NOT IN ('suspended', 'cancelled')
     AND NOT EXISTS (SELECT 1 FROM public.affiliate_cancellations c WHERE c.profile_id = p_entity_id);

  IF NOT v_window_found THEN
    v_result.deferred_reason := 'no_window';
    RETURN v_result;
  END IF;

  -- affiliate-cancellation S2: a payment that arrives after the cancellation
  -- was requested is recorded (it already is, above) but never extends
  -- coverage: the affiliate keeps only the period paid before the request.
  IF EXISTS (SELECT 1 FROM public.affiliate_cancellations c WHERE c.profile_id = p_entity_id) THEN
    v_result.deferred_reason := 'affiliate_cancelled';
    RETURN v_result;
  END IF;

  -- R17: an admin ran renew_coverage_window (a full-term reset) after this
  -- invoice's period was issued — the window no longer represents that term.
  -- Extending it now would grant a free month on top of the reset.
  IF v_invoice.period < to_char(v_window.period_start, 'YYYY-MM') THEN
    v_result.deferred_reason := 'window_reset';
    RETURN v_result;
  END IF;

  -- Fix 3: a shared family_coverage_windows row can be reached independently
  -- by DIFFERENT invoices (different family members, different
  -- external_refs) for the SAME billing period — v_invoice_was_paid_before
  -- and the R17 check above are both per-invoice/per-invoice-vs-window-period
  -- and do not catch this. last_extended_period records which invoice-period
  -- most recently extended this SAME window; if some other invoice already
  -- extended it for this period (or a later one), this call must not extend
  -- it again.
  IF v_window.last_extended_period IS NOT NULL AND v_window.last_extended_period >= v_invoice.period THEN
    v_result.deferred_reason := 'period_already_extended';
    RETURN v_result;
  END IF;

  -- I7: balance guard, shape-robust read mirroring renew_coverage_window
  -- (20260722010000:393-403). The balance SUM already reflects THIS payment
  -- (I5), since the movement insert above is in the same transaction.
  SELECT value INTO v_policy FROM public.system_settings WHERE key = 'delinquency_policy';
  v_mode := CASE
    WHEN v_policy IS NULL THEN NULL
    WHEN jsonb_typeof(v_policy) = 'object' THEN v_policy ->> 'mode'
    ELSE v_policy #>> '{}'
  END;
  IF v_mode IS NULL OR v_mode NOT IN ('block', 'grace_period') THEN
    v_mode := 'grace_period';
  END IF;

  v_balance := COALESCE((
    SELECT balance FROM public.affiliate_account_balances
    WHERE entity_type = 'affiliate' AND entity_id = p_entity_id
  ), 0);

  IF v_mode = 'block' AND v_balance > 0 THEN
    v_result.deferred_reason := 'balance_due';
    RETURN v_result;
  END IF;

  -- I1/I2/I3/I4: one-month extension recomputed from the FIXED period_start
  -- anchor, never accumulated onto paid_through. period_start itself is
  -- never modified here. All derived columns are computed inside this single
  -- UPDATE from paid_months_snapshot + 1, never from a value read earlier.
  UPDATE public.family_coverage_windows w SET
    paid_months_snapshot = w.paid_months_snapshot + 1,
    paid_through = w.period_start + make_interval(months =>
                     (w.paid_months_snapshot + 1) + w.bonus_months_snapshot),
    granted_quota = CASE WHEN w.is_unlimited THEN NULL
                    ELSE w.granted_quota + COALESCE((SELECT p.bonified_consultations
                      FROM public.plans p WHERE p.id = w.plan_id_snapshot), 0) END,
    last_extended_period = v_invoice.period
  WHERE w.id = v_window.id;

  v_result.coverage_extended := true;
  RETURN v_result;
END;
$$;

CREATE OR REPLACE FUNCTION public.post_payment_movement(
  p_invoice_id    UUID,
  p_entity_type   TEXT,
  p_entity_id     UUID,
  p_amount        DECIMAL(12,2),
  p_external_ref  TEXT,
  p_source        TEXT DEFAULT NULL
)
RETURNS public.affiliate_account_movements
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_invoice          public.invoices;
  v_movement         public.affiliate_account_movements;
  v_family_group_id  UUID;
BEGIN
  IF NOT public.is_admin() THEN
    RAISE EXCEPTION 'Acceso denegado: Solo administradores pueden conciliar pagos.';
  END IF;

  IF p_entity_type <> 'affiliate' THEN
    RAISE EXCEPTION 'post_payment_movement solo soporta entity_type=affiliate (recibido: %)', p_entity_type;
  END IF;

  IF p_external_ref IS NULL OR p_external_ref = '' THEN
    RAISE EXCEPTION 'post_payment_movement requiere un external_ref no vacio para garantizar idempotencia.';
  END IF;

  -- Row-lock the invoice for the duration of this transaction: without it,
  -- two concurrent calls with DIFFERENT external_refs could both read
  -- status<>'paid', both pass the no-op check below, and both post a
  -- movement for what should be a single settlement.
  SELECT * INTO v_invoice FROM public.invoices WHERE id = p_invoice_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Factura % no encontrada', p_invoice_id;
  END IF;

  SELECT family_group_id INTO v_family_group_id FROM public.profiles WHERE id = p_entity_id;

  -- No-op if the invoice is already paid AND this is the same request being
  -- retried (external_ref matches a movement already posted for it) — no
  -- new movement, no re-flip, no redundant reactivation write. A DIFFERENT
  -- external_ref against an already-paid invoice is a distinct, unexpected
  -- event (e.g. a duplicate/erroneous payment attempt) and must be raised,
  -- never silently dropped or reported back as if it were the request that
  -- was actually submitted.
  IF v_invoice.status = 'paid' THEN
    SELECT * INTO v_movement
    FROM public.affiliate_account_movements
    WHERE external_ref = p_external_ref;
    IF FOUND THEN
      RETURN v_movement;
    END IF;

    RAISE EXCEPTION 'La factura % ya esta paga y no tiene un movimiento con external_ref=%; no se puede conciliar un pago distinto sobre una factura ya cerrada.', p_invoice_id, p_external_ref;
  END IF;

  -- Payment movement — idempotent per external_ref (D4 pattern).
  INSERT INTO public.affiliate_account_movements (entity_type, entity_id, family_group_id, type, amount, external_ref, invoice_id, source, created_by)
  VALUES (p_entity_type, p_entity_id, v_family_group_id, 'payment', p_amount, p_external_ref, p_invoice_id, p_source, auth.uid())
  ON CONFLICT (external_ref) WHERE external_ref IS NOT NULL DO NOTHING
  RETURNING * INTO v_movement;

  IF NOT FOUND THEN
    SELECT * INTO v_movement
    FROM public.affiliate_account_movements
    WHERE external_ref = p_external_ref;
  END IF;

  -- first_paid_at: this RPC receives no payment date, so the posting time is the best
  -- available one. Keeps the EARLIEST date; an idempotent replay leaves it unchanged.
  UPDATE public.profiles SET first_paid_at = now()
   WHERE id = p_entity_id AND first_paid_at IS NULL;

  -- Defensive: external_ref is globally unique, but guard against an
  -- app-layer bug reusing a ref across different invoices — never flip a
  -- DIFFERENT invoice's status based on a mismatched movement.
  IF v_movement.invoice_id IS DISTINCT FROM p_invoice_id THEN
    RAISE EXCEPTION 'external_ref % ya pertenece a la factura %, no a %; posible reuso de referencia entre facturas.', p_external_ref, v_movement.invoice_id, p_invoice_id;
  END IF;

  -- Same transaction: flip the invoice AND reactivate the affiliate's plan
  -- status — carries forward what BillingService.reconcileInvoice does
  -- today for entity_type='affiliate', now atomic with the ledger write.
  UPDATE public.invoices SET status = 'paid' WHERE id = p_invoice_id;
  UPDATE public.profiles SET plan_status = 'active' WHERE id = p_entity_id;

  RETURN v_movement;
END;
$$;

CREATE OR REPLACE FUNCTION public.post_adhesion_checkout_payment(p_adhesion_request_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_req             public.adhesion_requests;
  v_profile         public.profiles;
  v_plan            public.plans;
  v_invoice         public.invoices;
  v_window_exists   BOOLEAN;
  v_expected        NUMERIC(12,2);
  v_paid            NUMERIC(12,2);
  v_paid_total      NUMERIC;
  v_period          TEXT := to_char(now(), 'YYYY-MM');
  v_charge_ref      TEXT;
  v_total_months    INTEGER;
  v_cancelled       BOOLEAN;
  v_deferred        TEXT;
  v_result          JSONB;
BEGIN
  IF NOT public.is_service_role() THEN
    RAISE EXCEPTION 'forbidden';
  END IF;

  -- Row lock: concurrent calls for one request serialize here, so the second
  -- one observes ledger_posted_at and returns already_posted.
  SELECT * INTO v_req FROM public.adhesion_requests WHERE id = p_adhesion_request_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('posted', false, 'reason', 'not_found', 'invoice_id', NULL);
  END IF;

  IF v_req.status IS DISTINCT FROM 'approved' THEN
    RETURN jsonb_build_object('posted', false, 'reason', 'not_approved', 'invoice_id', NULL);
  END IF;
  IF v_req.approved_profile_id IS NULL THEN
    RETURN jsonb_build_object('posted', false, 'reason', 'no_profile', 'invoice_id', NULL);
  END IF;
  IF v_req.payment_status IS DISTINCT FROM 'approved' OR v_req.mp_payment_id IS NULL OR v_req.mp_payment_id = '' THEN
    RETURN jsonb_build_object('posted', false, 'reason', 'not_paid', 'invoice_id', NULL);
  END IF;
  IF v_req.ledger_posted_at IS NOT NULL THEN
    RETURN jsonb_build_object('posted', false, 'reason', 'already_posted', 'invoice_id', NULL);
  END IF;

  SELECT * INTO v_profile FROM public.profiles WHERE id = v_req.approved_profile_id;
  IF NOT FOUND OR v_profile.plan_id IS NULL THEN
    RETURN jsonb_build_object('posted', false, 'reason', 'no_plan', 'invoice_id', NULL);
  END IF;
  SELECT * INTO v_plan FROM public.plans WHERE id = v_profile.plan_id;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('posted', false, 'reason', 'no_plan', 'invoice_id', NULL);
  END IF;

  v_expected := v_plan.monthly_cost * v_plan.paid_months;
  -- Requests paid before mp_paid_amount existed have no recorded amount: assume the expected charge.
  v_paid := COALESCE(v_req.mp_paid_amount, v_expected);
  v_charge_ref := 'charge:affiliate:' || v_profile.id || ':' || v_period;

  -- Invoice upsert, same shape as post_billing_charge.
  INSERT INTO public.invoices (entity_type, entity_id, period, net_amount, tax_amount, total_amount, status)
  VALUES ('affiliate', v_profile.id, v_period, v_expected, 0, v_expected,
          CASE WHEN v_expected = 0 THEN 'paid' ELSE 'issued' END)
  ON CONFLICT (entity_type, entity_id, period) DO NOTHING
  RETURNING * INTO v_invoice;
  IF NOT FOUND THEN
    SELECT * INTO v_invoice FROM public.invoices
    WHERE entity_type = 'affiliate' AND entity_id = v_profile.id AND period = v_period;
  END IF;

  INSERT INTO public.affiliate_account_movements
    (entity_type, entity_id, family_group_id, type, amount, external_ref, invoice_id, source, created_by)
  VALUES
    ('affiliate', v_profile.id, v_profile.family_group_id, 'charge', v_expected, v_charge_ref, v_invoice.id, 'mercadopago', NULL)
  ON CONFLICT (external_ref) WHERE external_ref IS NOT NULL DO NOTHING;

  -- The receipt number is drawn only when the insert is not a replay (the
  -- request lock plus ledger_posted_at already make a replay a no-op; ON
  -- CONFLICT is the second line of defense).
  INSERT INTO public.affiliate_account_movements
    (entity_type, entity_id, family_group_id, type, amount, external_ref, invoice_id, source, created_by, receipt_number, created_at)
  VALUES
    ('affiliate', v_profile.id, v_profile.family_group_id, 'payment', v_paid,
     'payment:mercadopago:' || v_req.mp_payment_id, v_invoice.id, 'mercadopago', NULL,
     nextval('public.receipt_number_seq'), COALESCE(v_req.paid_at, now()))
  ON CONFLICT (external_ref) WHERE external_ref IS NOT NULL DO NOTHING;

  -- first_paid_at: keep the EARLIEST real collection date (the request's paid_at, as used for
  -- the movement's created_at). A replay is already stopped by ledger_posted_at above.
  UPDATE public.profiles SET first_paid_at = COALESCE(v_req.paid_at, now())
   WHERE id = v_profile.id
     AND (first_paid_at IS NULL OR first_paid_at > COALESCE(v_req.paid_at, now()));

  SELECT COALESCE(SUM(amount), 0) INTO v_paid_total
  FROM public.affiliate_account_movements
  WHERE invoice_id = v_invoice.id AND type = 'payment';

  IF v_invoice.status = 'issued' AND v_paid_total >= v_invoice.total_amount THEN
    UPDATE public.invoices SET status = 'paid' WHERE id = v_invoice.id;
  END IF;

  -- Never reactivates a suspended or cancelled affiliate, nor one whose cancellation was
  -- requested (same guard as post_payment_movement_from_webhook, affiliate-cancellation S2).
  v_cancelled := EXISTS (SELECT 1 FROM public.affiliate_cancellations c WHERE c.profile_id = v_profile.id);
  IF v_cancelled OR v_profile.plan_status = 'cancelled' THEN
    v_deferred := 'affiliate_cancelled';
  ELSIF v_profile.plan_status = 'suspended' THEN
    v_deferred := 'affiliate_suspended';
  ELSE
    -- The guard is repeated in the WHERE so a cancellation committed after the profile was read
    -- still wins (same shape as the webhook).
    UPDATE public.profiles SET plan_status = 'active'
     WHERE id = v_profile.id
       AND COALESCE(plan_status, '') NOT IN ('suspended', 'cancelled')
       AND NOT EXISTS (SELECT 1 FROM public.affiliate_cancellations c WHERE c.profile_id = v_profile.id);
  END IF;

  -- Open the coverage window only when the subject has none (mirrors assign_plan);
  -- an existing window is never extended here, and a cancelled affiliate gets none.
  IF NOT v_cancelled THEN
    IF v_profile.family_group_id IS NOT NULL THEN
      SELECT EXISTS (SELECT 1 FROM public.family_coverage_windows WHERE family_group_id = v_profile.family_group_id)
        INTO v_window_exists;
    ELSE
      SELECT EXISTS (SELECT 1 FROM public.family_coverage_windows WHERE subject_profile_id = v_profile.id)
        INTO v_window_exists;
    END IF;

    IF NOT v_window_exists THEN
      v_total_months := v_plan.paid_months + v_plan.bonus_months;
      INSERT INTO public.family_coverage_windows (
        family_group_id, subject_profile_id, plan_id_snapshot,
        period_start, paid_through, granted_quota, is_unlimited, created_by,
        paid_months_snapshot, bonus_months_snapshot, monthly_cost_snapshot
      ) VALUES (
        v_profile.family_group_id,
        CASE WHEN v_profile.family_group_id IS NULL THEN v_profile.id ELSE NULL END,
        v_plan.id,
        now(),
        now() + make_interval(months => v_total_months),
        CASE WHEN v_plan.is_unlimited THEN NULL ELSE v_plan.bonified_consultations * v_total_months END,
        v_plan.is_unlimited,
        NULL,
        v_plan.paid_months,
        v_plan.bonus_months,
        v_plan.monthly_cost
      );
    END IF;
  END IF;

  UPDATE public.adhesion_requests SET ledger_posted_at = now() WHERE id = v_req.id;

  v_result := jsonb_build_object('posted', true, 'reason', 'posted', 'invoice_id', v_invoice.id);
  IF v_deferred IS NOT NULL THEN
    v_result := v_result || jsonb_build_object('deferred_reason', v_deferred);
  END IF;
  RETURN v_result;
END;
$$;

-- first_paid_at is privileged like plan_status: a patient (self-update RLS policy) must not edit it
-- through the API. Full latest definition (20261111000000) plus the one column; the payment RPCs
-- are SECURITY DEFINER (current_user = owner), so they are not restricted. Grants/comment are kept.
CREATE OR REPLACE FUNCTION public.guard_profile_privileged_columns()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  -- Only direct writes through the API roles are restricted.
  IF current_user NOT IN ('anon', 'authenticated') OR public.is_admin() THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'INSERT' THEN
    -- Profiles are created only by handle_new_user (SECURITY DEFINER). A direct
    -- insert would let a user delete their row and re-create it with any value
    -- (the Self manage policy also allows DELETE), so it is always rejected.
    RAISE EXCEPTION 'No tenés permiso para crear perfiles.' USING ERRCODE = '42501';
  END IF;

  IF NEW.role                IS DISTINCT FROM OLD.role
     OR NEW.is_active          IS DISTINCT FROM OLD.is_active
     OR NEW.plan_id            IS DISTINCT FROM OLD.plan_id
     OR NEW.plan_name          IS DISTINCT FROM OLD.plan_name
     OR NEW.plan_status        IS DISTINCT FROM OLD.plan_status
     OR NEW.payment_status     IS DISTINCT FROM OLD.payment_status
     OR NEW.subscription_status IS DISTINCT FROM OLD.subscription_status
     OR NEW.agreement_id       IS DISTINCT FROM OLD.agreement_id
     OR NEW.producer_id        IS DISTINCT FROM OLD.producer_id
     OR NEW.supervisor_id      IS DISTINCT FROM OLD.supervisor_id
     OR NEW.promoter_code      IS DISTINCT FROM OLD.promoter_code
     OR NEW.is_verified        IS DISTINCT FROM OLD.is_verified
     OR NEW.is_dni_verified    IS DISTINCT FROM OLD.is_dni_verified
     OR NEW.credential_issued_at IS DISTINCT FROM OLD.credential_issued_at
     OR NEW.credential_hash    IS DISTINCT FROM OLD.credential_hash
     OR NEW.rating             IS DISTINCT FROM OLD.rating
     OR NEW.review_count       IS DISTINCT FROM OLD.review_count
     OR NEW.consultation_fee   IS DISTINCT FROM OLD.consultation_fee
     OR NEW.contract_start_date IS DISTINCT FROM OLD.contract_start_date
     OR NEW.contract_end_date  IS DISTINCT FROM OLD.contract_end_date
     OR NEW.first_paid_at      IS DISTINCT FROM OLD.first_paid_at THEN
    RAISE EXCEPTION 'No tenés permiso para modificar esos datos del perfil.' USING ERRCODE = '42501';
  END IF;

  IF NEW.family_group_id IS DISTINCT FROM OLD.family_group_id
     AND NOT EXISTS (
       SELECT 1 FROM public.family_groups
       WHERE id = NEW.family_group_id AND primary_affiliate_id = NEW.id
     ) THEN
    RAISE EXCEPTION 'Solo podés vincular tu perfil a un grupo familiar del que sos titular.' USING ERRCODE = '42501';
  END IF;

  IF NEW.current_period_quota_used IS DISTINCT FROM OLD.current_period_quota_used
     AND COALESCE(NEW.current_period_quota_used, 0) < COALESCE(OLD.current_period_quota_used, 0) THEN
    RAISE EXCEPTION 'No tenés permiso para modificar esos datos del perfil.' USING ERRCODE = '42501';
  END IF;

  RETURN NEW;
END;
$$;
