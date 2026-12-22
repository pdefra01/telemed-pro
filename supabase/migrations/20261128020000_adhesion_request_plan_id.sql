-- Migration: adhesion_requests.plan_id (odd/tasks/plan-individual-plus.md, T2)
-- Description: With two Individual plans on sale, plan_type ('individual') no
-- longer says which one the applicant chose. plan_id records it explicitly.
-- Nullable: existing and legacy requests keep resolving by plan_type.

ALTER TABLE public.adhesion_requests
  ADD COLUMN IF NOT EXISTS plan_id UUID REFERENCES public.plans(id);

COMMENT ON COLUMN public.adhesion_requests.plan_id IS 'Plan the applicant chose. NULL = resolve by plan_type (legacy requests).';
