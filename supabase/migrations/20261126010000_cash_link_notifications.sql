-- Migration: cash payment link notifications
-- (odd/tasks/cash-payment-link-send.md, S2, S5, S7, S8).
--
-- One row per invoice for which the monthly billing cycle sent (or tried to
-- send) the cash payment link automatically. UNIQUE(invoice_id) plus the
-- claim RPC guarantee the link is never sent twice for the same invoice, even
-- with two concurrent runs. A 'failed' row (or a 'sending' row whose run died,
-- older than 10 minutes) can be claimed again by a later run.
--
-- Only the server (service role) reads and writes; admins can read.

CREATE TABLE IF NOT EXISTS public.cash_link_notifications (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  invoice_id       UUID NOT NULL UNIQUE REFERENCES public.invoices(id) ON DELETE CASCADE,
  profile_id       UUID,
  status           TEXT NOT NULL DEFAULT 'sending'
    CHECK (status IN ('sending', 'sent', 'failed', 'skipped')),
  email_status     TEXT CHECK (email_status IN ('sent', 'failed', 'skipped')),
  whatsapp_status  TEXT CHECK (whatsapp_status IN ('sent', 'failed', 'skipped')),
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE public.cash_link_notifications ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS cash_link_notifications_admin_select ON public.cash_link_notifications;
CREATE POLICY cash_link_notifications_admin_select ON public.cash_link_notifications
  FOR SELECT TO authenticated
  USING (public.is_admin());

REVOKE ALL ON public.cash_link_notifications FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.cash_link_notifications TO authenticated;
GRANT SELECT, INSERT, UPDATE ON public.cash_link_notifications TO service_role;

-- true  -> the caller must send the link (new row, failed row, or stale 'sending' row)
-- false -> already sent / skipped / being sent by another run
-- INSERT ... ON CONFLICT DO UPDATE ... WHERE is atomic per row: two concurrent
-- callers can never both get a row back.
CREATE OR REPLACE FUNCTION public.claim_cash_link_notification(p_invoice_id UUID, p_profile_id UUID)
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
  IF p_invoice_id IS NULL THEN
    RAISE EXCEPTION 'invoice is required' USING ERRCODE = '22023';
  END IF;

  INSERT INTO public.cash_link_notifications AS n (invoice_id, profile_id, status)
  VALUES (p_invoice_id, p_profile_id, 'sending')
  ON CONFLICT (invoice_id) DO UPDATE
     SET status = 'sending',
         profile_id = EXCLUDED.profile_id,
         email_status = NULL,
         whatsapp_status = NULL,
         updated_at = now()
   WHERE n.status = 'failed'
      OR (n.status = 'sending' AND n.updated_at < now() - interval '10 minutes')
  RETURNING n.id INTO v_id;

  RETURN v_id IS NOT NULL;
END;
$$;

COMMENT ON FUNCTION public.claim_cash_link_notification IS
  'Service-role-only. Returns true when the caller must send the cash link for the invoice (new, failed, or stale sending row); false when it was already sent, skipped or is being sent.';

-- Records the outcome of a send. Only a 'sending' row moves.
CREATE OR REPLACE FUNCTION public.finish_cash_link_notification(
  p_invoice_id UUID,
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
   WHERE invoice_id = p_invoice_id AND status = 'sending';
  GET DIAGNOSTICS v_count = ROW_COUNT;

  RETURN v_count = 1;
END;
$$;

COMMENT ON FUNCTION public.finish_cash_link_notification IS
  'Service-role-only. Moves a sending notification to sent / failed / skipped with per-channel outcomes; any other row is left untouched (returns false).';

REVOKE EXECUTE ON FUNCTION public.claim_cash_link_notification(UUID, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_cash_link_notification(UUID, UUID) TO service_role;
REVOKE EXECUTE ON FUNCTION public.finish_cash_link_notification(UUID, TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.finish_cash_link_notification(UUID, TEXT, TEXT, TEXT) TO service_role;
