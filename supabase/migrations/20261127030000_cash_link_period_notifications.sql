-- Migration: cash link notifications keyed by (profile, period), no invoice needed
-- (odd/tasks/cash-payment-without-invoice.md, T4; S1, S4, S6, S7).
--
-- The automatic cash-link campaign used to target ISSUED invoices and key its
-- idempotency on cash_link_notifications.invoice_id. It now targets every
-- affiliate who owes the period (cash_owed_cuota), invoice or not, so a row can
-- be keyed by (profile_id, period) instead. Existing invoice-keyed rows and the
-- two invoice RPCs (claim/finish_cash_link_notification) are untouched.

ALTER TABLE public.cash_link_notifications ALTER COLUMN invoice_id DROP NOT NULL;
ALTER TABLE public.cash_link_notifications ADD COLUMN IF NOT EXISTS period TEXT;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'cash_link_notifications_period_format'
                   AND conrelid = 'public.cash_link_notifications'::regclass) THEN
    ALTER TABLE public.cash_link_notifications
      ADD CONSTRAINT cash_link_notifications_period_format
      CHECK (period IS NULL OR period ~ '^[0-9]{4}-(0[1-9]|1[0-2])$');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'cash_link_notifications_target'
                   AND conrelid = 'public.cash_link_notifications'::regclass) THEN
    ALTER TABLE public.cash_link_notifications
      ADD CONSTRAINT cash_link_notifications_target
      CHECK (invoice_id IS NOT NULL OR (profile_id IS NOT NULL AND period IS NOT NULL));
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS cash_link_notifications_profile_period_key
  ON public.cash_link_notifications (profile_id, period)
  WHERE period IS NOT NULL;

-- Is there a notification that must NOT be repeated for (profile, period)?
-- sent / skipped / sending-not-stale, keyed by (profile, period) OR by the
-- profile's invoice of that period (rows written by the invoice-keyed RPCs).
CREATE OR REPLACE FUNCTION public.cash_link_already_notified(p_profile_id UUID, p_period TEXT)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1
      FROM public.cash_link_notifications n
     WHERE (n.status IN ('sent', 'skipped')
            OR (n.status = 'sending' AND n.updated_at >= now() - interval '10 minutes'))
       AND ((n.profile_id = p_profile_id AND n.period = p_period)
            OR n.invoice_id IN (SELECT i.id FROM public.invoices i
                                 WHERE i.entity_type = 'affiliate' AND i.entity_id = p_profile_id
                                   AND i.period = p_period))
  );
$$;

REVOKE EXECUTE ON FUNCTION public.cash_link_already_notified(UUID, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.cash_link_already_notified(UUID, TEXT) TO service_role;

-- true  -> the caller must send the link (new, failed, or stale 'sending' row)
-- false -> already sent / skipped / being sent (also by an invoice-keyed row of that period)
CREATE OR REPLACE FUNCTION public.claim_cash_link_period_notification(p_profile_id UUID, p_period TEXT)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_id UUID;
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

  -- A legacy invoice-keyed notification of the same period counts as notified.
  IF EXISTS (
    SELECT 1 FROM public.cash_link_notifications n
     WHERE (n.status IN ('sent', 'skipped')
            OR (n.status = 'sending' AND n.updated_at >= now() - interval '10 minutes'))
       AND n.invoice_id IN (SELECT i.id FROM public.invoices i
                             WHERE i.entity_type = 'affiliate' AND i.entity_id = p_profile_id
                               AND i.period = p_period)
  ) THEN
    RETURN false;
  END IF;

  INSERT INTO public.cash_link_notifications AS n (profile_id, period, status)
  VALUES (p_profile_id, p_period, 'sending')
  ON CONFLICT (profile_id, period) WHERE period IS NOT NULL DO UPDATE
     SET status = 'sending',
         email_status = NULL,
         whatsapp_status = NULL,
         updated_at = now()
   WHERE n.status = 'failed'
      OR (n.status = 'sending' AND n.updated_at < now() - interval '10 minutes')
  RETURNING n.id INTO v_id;

  RETURN v_id IS NOT NULL;
END;
$$;

COMMENT ON FUNCTION public.claim_cash_link_period_notification IS
  'Service-role-only. Returns true when the caller must send the cash link for (profile, period) (new, failed, or stale sending row); false when it was already sent, skipped, or is being sent.';

CREATE OR REPLACE FUNCTION public.finish_cash_link_period_notification(
  p_profile_id UUID,
  p_period TEXT,
  p_status TEXT,
  p_email_status TEXT,
  p_whatsapp_status TEXT
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_count INTEGER;
BEGIN
  IF NOT public.is_service_role() THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  IF p_period IS NULL OR p_period !~ '^[0-9]{4}-(0[1-9]|1[0-2])$' THEN
    RAISE EXCEPTION 'period must be YYYY-MM' USING ERRCODE = '22023';
  END IF;
  IF p_status IS NULL OR p_status NOT IN ('sent', 'failed', 'skipped') THEN
    RAISE EXCEPTION 'status must be sent, failed or skipped' USING ERRCODE = '22023';
  END IF;
  IF p_email_status IS NOT NULL AND p_email_status NOT IN ('sent', 'failed', 'skipped') THEN
    RAISE EXCEPTION 'invalid email status' USING ERRCODE = '22023';
  END IF;
  IF p_whatsapp_status IS NOT NULL AND p_whatsapp_status NOT IN ('sent', 'failed', 'skipped') THEN
    RAISE EXCEPTION 'invalid whatsapp status' USING ERRCODE = '22023';
  END IF;

  UPDATE public.cash_link_notifications
     SET status = p_status,
         email_status = p_email_status,
         whatsapp_status = p_whatsapp_status,
         updated_at = now()
   WHERE profile_id = p_profile_id AND period = p_period AND status = 'sending';
  GET DIAGNOSTICS v_count = ROW_COUNT;

  RETURN v_count = 1;
END;
$$;

COMMENT ON FUNCTION public.finish_cash_link_period_notification IS
  'Service-role-only. Moves a sending (profile, period) notification to sent / failed / skipped with per-channel outcomes; any other row is left untouched (returns false).';

-- The affiliates who owe, set-based: patients with a plan evaluated by
-- cash_owed_cuota. p_now = now() for the current UTC month, otherwise the last
-- instant of the requested month. Excludes the already notified (failed and
-- stale rows are candidates again). Ordered by profile id, capped at p_limit.
-- total_owed = every owing affiliate (notified or not); truncated = more
-- candidates than p_limit.
CREATE OR REPLACE FUNCTION public.list_cash_link_candidates(p_period TEXT, p_limit INT DEFAULT 500)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_now        TIMESTAMPTZ;
  v_month      TIMESTAMPTZ;
  v_candidates JSONB;
  v_total_owed INT;
  v_total_cand INT;
  v_excluded   INT;
BEGIN
  IF NOT public.is_service_role() THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  IF p_period IS NULL OR p_period !~ '^[0-9]{4}-(0[1-9]|1[0-2])$' THEN
    RAISE EXCEPTION 'period must be YYYY-MM' USING ERRCODE = '22023';
  END IF;
  IF p_limit IS NULL OR p_limit < 1 THEN
    RAISE EXCEPTION 'limit must be at least 1' USING ERRCODE = '22023';
  END IF;

  IF p_period = to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM') THEN
    v_now := now();
  ELSE
    v_month := (to_date(p_period || '-01', 'YYYY-MM-DD')::timestamp) AT TIME ZONE 'UTC';
    v_now := v_month + interval '1 month' - interval '1 microsecond';
  END IF;

  WITH eval AS MATERIALIZED (
    SELECT p.id AS profile_id, (o ->> 'owed')::boolean AS owed, o ->> 'reason' AS reason,
           o ->> 'period' AS period, (o ->> 'amount')::numeric AS amount
      FROM public.profiles p
     CROSS JOIN LATERAL public.cash_owed_cuota(p.id, v_now) o
     WHERE p.role = 'patient' AND p.plan_id IS NOT NULL
  ), cand AS MATERIALIZED (
    SELECT e.profile_id, e.period, e.amount
      FROM eval e
     WHERE e.owed AND NOT public.cash_link_already_notified(e.profile_id, e.period)
  )
  SELECT (SELECT count(*) FROM eval WHERE owed),
         (SELECT count(*) FROM eval WHERE NOT owed AND reason = 'active_debit'),
         (SELECT count(*) FROM cand),
         coalesce((SELECT jsonb_agg(jsonb_build_object('profile_id', c.profile_id, 'period', c.period, 'amount', c.amount)
                                    ORDER BY c.profile_id)
                     FROM (SELECT * FROM cand ORDER BY profile_id LIMIT p_limit) c), '[]'::jsonb)
    INTO v_total_owed, v_excluded, v_total_cand, v_candidates;

  RETURN jsonb_build_object(
    'candidates', v_candidates,
    'total_owed', v_total_owed,
    'excluded_active_debit', v_excluded,
    'truncated', v_total_cand > p_limit
  );
END;
$$;

COMMENT ON FUNCTION public.list_cash_link_candidates IS
  'Service-role-only, read-only. Patients with a plan that cash_owed_cuota says owe (p_now = now() for the current UTC month, else the last instant of p_period), minus those already notified for (profile, owed period). {candidates:[{profile_id,period,amount}], total_owed, excluded_active_debit, truncated}.';

REVOKE EXECUTE ON FUNCTION public.claim_cash_link_period_notification(UUID, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_cash_link_period_notification(UUID, TEXT) TO service_role;
REVOKE EXECUTE ON FUNCTION public.finish_cash_link_period_notification(UUID, TEXT, TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.finish_cash_link_period_notification(UUID, TEXT, TEXT, TEXT, TEXT) TO service_role;
REVOKE EXECUTE ON FUNCTION public.list_cash_link_candidates(TEXT, INT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.list_cash_link_candidates(TEXT, INT) TO service_role;
