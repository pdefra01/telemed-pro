-- Migration: list of in-progress adhesion requests for advisors and supervisors
-- (odd/tasks/advisor-subscription-link.md, S3 / T4b).
--
-- An adhesion request that was started but not approved has no profile yet, so
-- it never shows up in advisor_collections(). This lists the pending requests
-- of the advisors the caller may see (same visibility rule as
-- advisor_collections: the advisor itself, its supervisor, or an admin), so the
-- advisor can send or copy the subscription link from the UI.

CREATE OR REPLACE FUNCTION public.advisor_pending_adhesions()
RETURNS TABLE (
  request_id     UUID,
  titular_name   TEXT,
  titular_phone  TEXT,
  plan_type      TEXT,
  created_at     TIMESTAMPTZ,
  advisor_id     UUID,
  advisor_name   TEXT
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT ar.id,
         ar.titular_name::text,
         ar.titular_phone::text,
         ar.plan_type::text,
         ar.created_at,
         a.id,
         a.full_name::text
    FROM public.adhesion_requests ar
    JOIN public.profiles a ON a.promoter_code = ar.promoter_id AND a.role = 'advisor'
   WHERE ar.status = 'pending'
     AND (a.id = auth.uid() OR public.is_supervisor_of(a.id) OR public.is_admin())
   ORDER BY ar.created_at DESC
   LIMIT 200;
$$;

REVOKE ALL ON FUNCTION public.advisor_pending_adhesions() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.advisor_pending_adhesions() TO authenticated, service_role;

COMMENT ON FUNCTION public.advisor_pending_adhesions() IS 'Pending adhesion requests of the advisors visible to the caller (self, supervised, admin), newest first, capped at 200.';
