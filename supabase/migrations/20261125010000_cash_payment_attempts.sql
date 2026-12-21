-- Migration: cash payment attempts (Rapipago / Pago Facil tickets)
-- (odd/tasks/rapipago-cash-payments.md, S2-S4, S6).
--
-- One row per Mercado Pago cash ticket created server-side through the
-- Payments API. It stores what the affiliate needs to pay at a counter and to
-- reopen the ticket later (ticket URL + reference), and it guarantees at most
-- ONE open ticket per invoice / adhesion request so repeated clicks never
-- stack tickets. Settlement is NOT done here: the existing webhook path posts
-- the payment to the ledger; this table only mirrors the ticket status.
--
-- Only the server (service role) reads and writes; admins can read.

CREATE TABLE IF NOT EXISTS public.cash_payment_attempts (
  id                          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  invoice_id                  UUID REFERENCES public.invoices(id) ON DELETE CASCADE,
  adhesion_request_id         UUID REFERENCES public.adhesion_requests(id) ON DELETE CASCADE,
  payment_method_id           TEXT NOT NULL CHECK (payment_method_id IN ('rapipago', 'pagofacil')),
  amount                      NUMERIC(12,2) NOT NULL CHECK (amount > 0),
  status                      TEXT NOT NULL DEFAULT 'reserved'
    CHECK (status IN ('reserved', 'pending', 'approved', 'rejected', 'cancelled', 'expired')),
  mp_payment_id               TEXT,
  ticket_url                  TEXT,
  payment_method_reference_id TEXT,
  expires_at                  TIMESTAMPTZ NOT NULL,
  created_at                  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at                  TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT cash_payment_attempts_one_target_check
    CHECK ((invoice_id IS NOT NULL)::int + (adhesion_request_id IS NOT NULL)::int = 1)
);

-- At most one open attempt per target.
CREATE UNIQUE INDEX IF NOT EXISTS cash_payment_attempts_one_open_invoice
  ON public.cash_payment_attempts (invoice_id)
  WHERE invoice_id IS NOT NULL AND status IN ('reserved', 'pending');
CREATE UNIQUE INDEX IF NOT EXISTS cash_payment_attempts_one_open_adhesion
  ON public.cash_payment_attempts (adhesion_request_id)
  WHERE adhesion_request_id IS NOT NULL AND status IN ('reserved', 'pending');
CREATE UNIQUE INDEX IF NOT EXISTS cash_payment_attempts_mp_payment_id_key
  ON public.cash_payment_attempts (mp_payment_id)
  WHERE mp_payment_id IS NOT NULL;

ALTER TABLE public.cash_payment_attempts ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS cash_payment_attempts_admin_select ON public.cash_payment_attempts;
CREATE POLICY cash_payment_attempts_admin_select ON public.cash_payment_attempts
  FOR SELECT TO authenticated
  USING (public.is_admin());

REVOKE ALL ON public.cash_payment_attempts FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.cash_payment_attempts TO authenticated;
GRANT SELECT, INSERT, UPDATE ON public.cash_payment_attempts TO service_role;

-- JSON shape returned to the server for an attempt row.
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
    'expires_at', p_row.expires_at
  );
$$;

REVOKE EXECUTE ON FUNCTION public.cash_payment_attempt_json(public.cash_payment_attempts, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.cash_payment_attempt_json(public.cash_payment_attempts, TEXT) TO service_role;

-- Reserves the single open attempt slot for an invoice OR an adhesion request
-- under an advisory lock BEFORE any Mercado Pago call is made.
--   claim = 'reserved'     -> caller must create the MP ticket, then record it
--   claim = 'existing'     -> an open attempt already exists; re-serve it
--   claim = 'already_paid' -> an attempt for this target was already approved
CREATE OR REPLACE FUNCTION public.claim_cash_payment_attempt(
  p_invoice_id UUID,
  p_adhesion_request_id UUID,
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
  v_key TEXT;
BEGIN
  IF NOT public.is_service_role() THEN
    RAISE EXCEPTION 'forbidden';
  END IF;

  IF (p_invoice_id IS NOT NULL)::int + (p_adhesion_request_id IS NOT NULL)::int <> 1 THEN
    RAISE EXCEPTION 'exactly one target is required' USING ERRCODE = '22023';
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

  v_key := 'cash_attempt:' || COALESCE(p_invoice_id::text, p_adhesion_request_id::text);
  PERFORM pg_advisory_xact_lock(hashtext(v_key));

  -- A ticket already paid for this target: never open another one.
  SELECT * INTO v_row FROM public.cash_payment_attempts
   WHERE status = 'approved'
     AND ((p_invoice_id IS NOT NULL AND invoice_id = p_invoice_id)
       OR (p_adhesion_request_id IS NOT NULL AND adhesion_request_id = p_adhesion_request_id))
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
     AND ((p_invoice_id IS NOT NULL AND invoice_id = p_invoice_id)
       OR (p_adhesion_request_id IS NOT NULL AND adhesion_request_id = p_adhesion_request_id))
     AND (expires_at <= now()
       OR (status = 'reserved' AND mp_payment_id IS NULL AND created_at < now() - interval '2 minutes'));

  SELECT * INTO v_row FROM public.cash_payment_attempts
   WHERE status IN ('reserved', 'pending')
     AND ((p_invoice_id IS NOT NULL AND invoice_id = p_invoice_id)
       OR (p_adhesion_request_id IS NOT NULL AND adhesion_request_id = p_adhesion_request_id))
   ORDER BY created_at DESC LIMIT 1;
  IF FOUND THEN
    RETURN public.cash_payment_attempt_json(v_row, 'existing');
  END IF;

  INSERT INTO public.cash_payment_attempts
    (invoice_id, adhesion_request_id, payment_method_id, amount, expires_at)
  VALUES
    (p_invoice_id, p_adhesion_request_id, p_payment_method_id, p_amount, p_expires_at)
  RETURNING * INTO v_row;

  RETURN public.cash_payment_attempt_json(v_row, 'reserved');
END;
$$;

COMMENT ON FUNCTION public.claim_cash_payment_attempt IS
  'Service-role-only. Reserves the single open cash-ticket slot for an invoice or adhesion request under an advisory lock before any Mercado Pago call, so repeated clicks never stack tickets. Returns claim = reserved | existing | already_paid.';

-- Stores the Mercado Pago ticket on a reserved attempt and marks it pending.
CREATE OR REPLACE FUNCTION public.record_cash_payment_ticket(
  p_attempt_id UUID,
  p_mp_payment_id TEXT,
  p_ticket_url TEXT,
  p_reference TEXT
)
RETURNS JSONB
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

  UPDATE public.cash_payment_attempts
     SET status = 'pending',
         mp_payment_id = p_mp_payment_id,
         ticket_url = p_ticket_url,
         payment_method_reference_id = p_reference,
         updated_at = now()
   WHERE id = p_attempt_id AND status = 'reserved';
  GET DIAGNOSTICS v_count = ROW_COUNT;

  RETURN jsonb_build_object('updated', v_count = 1);
END;
$$;

COMMENT ON FUNCTION public.record_cash_payment_ticket IS
  'Service-role-only. Stores the MP payment id, ticket URL and reference on a reserved attempt and marks it pending.';

-- Frees a reserved slot when the Mercado Pago call failed before a ticket existed.
CREATE OR REPLACE FUNCTION public.release_cash_payment_attempt(p_attempt_id UUID)
RETURNS JSONB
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

  UPDATE public.cash_payment_attempts
     SET status = 'cancelled', updated_at = now()
   WHERE id = p_attempt_id AND status = 'reserved' AND mp_payment_id IS NULL;
  GET DIAGNOSTICS v_count = ROW_COUNT;

  RETURN jsonb_build_object('released', v_count = 1);
END;
$$;

COMMENT ON FUNCTION public.release_cash_payment_attempt IS
  'Service-role-only. Cancels a reserved attempt that never received a ticket (MP call failed). A pending attempt with a ticket is never released.';

-- Mirrors the Mercado Pago payment status onto the attempt (webhook path).
-- Only open attempts move, so a repeated or late notification is a no-op and a
-- settled (approved) attempt is never overwritten.
CREATE OR REPLACE FUNCTION public.sync_cash_payment_attempt_status(p_mp_payment_id TEXT, p_status TEXT)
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
  IF p_status IS NULL OR p_status NOT IN ('approved', 'rejected', 'cancelled', 'expired') THEN
    RAISE EXCEPTION 'unsupported status' USING ERRCODE = '22023';
  END IF;

  UPDATE public.cash_payment_attempts
     SET status = p_status, updated_at = now()
   WHERE mp_payment_id = p_mp_payment_id AND status IN ('reserved', 'pending')
   RETURNING * INTO v_row;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('updated', false);
  END IF;
  RETURN jsonb_build_object('updated', true, 'attempt_id', v_row.id);
END;
$$;

COMMENT ON FUNCTION public.sync_cash_payment_attempt_status IS
  'Service-role-only. Mirrors an MP payment status (approved/rejected/cancelled/expired) onto its open cash attempt; idempotent, never overwrites a settled attempt.';

REVOKE EXECUTE ON FUNCTION public.claim_cash_payment_attempt(UUID, UUID, TEXT, NUMERIC, TIMESTAMPTZ) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_cash_payment_attempt(UUID, UUID, TEXT, NUMERIC, TIMESTAMPTZ) TO service_role;
REVOKE EXECUTE ON FUNCTION public.record_cash_payment_ticket(UUID, TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_cash_payment_ticket(UUID, TEXT, TEXT, TEXT) TO service_role;
REVOKE EXECUTE ON FUNCTION public.release_cash_payment_attempt(UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.release_cash_payment_attempt(UUID) TO service_role;
REVOKE EXECUTE ON FUNCTION public.sync_cash_payment_attempt_status(TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sync_cash_payment_attempt_status(TEXT, TEXT) TO service_role;
