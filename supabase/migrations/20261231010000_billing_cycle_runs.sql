-- Migration: record each run of the monthly billing cycle
-- (odd/tasks/manual-transfer-payment.md, T10, S10 "recordatorio de corrida de proceso").
--
-- The OCCBilling banner reminds the admin when the current period (UTC month, the same rule
-- as the "Procesar Ciclo Mensual" button) has no recorded run. Admin-only: SELECT and INSERT
-- policies use is_admin() (roles come from user_roles); there is no UPDATE/DELETE policy.
-- The UI records a run through record_billing_cycle_run, after the cycle call succeeded.

CREATE TABLE IF NOT EXISTS public.billing_cycle_runs (
  id      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  period  TEXT NOT NULL CHECK (period ~ '^\d{4}-(0[1-9]|1[0-2])$'),
  run_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  run_by  UUID REFERENCES public.profiles(id) ON DELETE SET NULL,
  summary JSONB
);

COMMENT ON TABLE public.billing_cycle_runs IS 'One row per completed run of the monthly billing cycle (period = UTC month YYYY-MM). Admin-only; written by record_billing_cycle_run.';

CREATE INDEX IF NOT EXISTS billing_cycle_runs_period_idx ON public.billing_cycle_runs (period);

ALTER TABLE public.billing_cycle_runs ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Admins can read billing cycle runs" ON public.billing_cycle_runs;
CREATE POLICY "Admins can read billing cycle runs"
  ON public.billing_cycle_runs FOR SELECT TO authenticated
  USING (public.is_admin());

DROP POLICY IF EXISTS "Admins can insert billing cycle runs" ON public.billing_cycle_runs;
CREATE POLICY "Admins can insert billing cycle runs"
  ON public.billing_cycle_runs FOR INSERT TO authenticated
  WITH CHECK (public.is_admin() AND (run_by IS NULL OR run_by = auth.uid()));

-- No anon access; authenticated only reads and inserts (policies gate it to admins).
REVOKE ALL ON public.billing_cycle_runs FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT ON public.billing_cycle_runs TO authenticated;
GRANT ALL ON public.billing_cycle_runs TO service_role;

CREATE OR REPLACE FUNCTION public.record_billing_cycle_run(p_period TEXT, p_summary JSONB DEFAULT NULL)
RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_id UUID;
BEGIN
  IF NOT public.is_admin() THEN
    RAISE EXCEPTION 'Acceso denegado: Solo administradores pueden registrar corridas del ciclo de facturacion.';
  END IF;

  IF p_period IS NULL OR p_period !~ '^[0-9]{4}-(0[1-9]|1[0-2])$' THEN
    RAISE EXCEPTION 'Periodo invalido: se esperaba formato YYYY-MM (recibido: %)', COALESCE(p_period, '<nulo>');
  END IF;

  INSERT INTO public.billing_cycle_runs (period, run_by, summary)
  VALUES (p_period, auth.uid(), p_summary)
  RETURNING id INTO v_id;

  RETURN v_id;
END;
$$;

REVOKE ALL ON FUNCTION public.record_billing_cycle_run(TEXT, JSONB) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.record_billing_cycle_run(TEXT, JSONB) TO authenticated;
