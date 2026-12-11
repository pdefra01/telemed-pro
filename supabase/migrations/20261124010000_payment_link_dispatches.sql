-- Migration: audit trail of subscription links sent by advisors and supervisors
-- (odd/tasks/advisor-subscription-link.md, S5).
--
-- server/advisorPaymentLink.js records one row per attempt that passed the
-- ownership guard: who acted, on which affiliate / adhesion request, through
-- which channel, and whether the link was delivered (or copied). Only the
-- server (service role) writes; only admins read.

CREATE TABLE IF NOT EXISTS public.payment_link_dispatches (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  actor_id            UUID NOT NULL REFERENCES public.profiles(id),
  profile_id          UUID REFERENCES public.profiles(id) ON DELETE SET NULL,
  adhesion_request_id UUID REFERENCES public.adhesion_requests(id) ON DELETE SET NULL,
  channel             TEXT NOT NULL CHECK (channel IN ('whatsapp', 'email', 'copy')),
  delivered           BOOLEAN NOT NULL,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT payment_link_dispatches_target_check
    CHECK (profile_id IS NOT NULL OR adhesion_request_id IS NOT NULL)
);

CREATE INDEX IF NOT EXISTS payment_link_dispatches_actor_idx
  ON public.payment_link_dispatches (actor_id, created_at DESC);

ALTER TABLE public.payment_link_dispatches ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS payment_link_dispatches_admin_select ON public.payment_link_dispatches;
CREATE POLICY payment_link_dispatches_admin_select ON public.payment_link_dispatches
  FOR SELECT TO authenticated
  USING (public.is_admin());

REVOKE ALL ON public.payment_link_dispatches FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.payment_link_dispatches TO authenticated;
GRANT SELECT, INSERT ON public.payment_link_dispatches TO service_role;
