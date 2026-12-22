-- pgTAP tests for 20261128010000_plan_individual_plus.sql
-- (odd/tasks/plan-individual-plus.md, T1, S1-S2). Self-contained: BEGIN ... ROLLBACK.

BEGIN;
SELECT no_plan();

SELECT has_column('public', 'plans', 'plan_tier', 'plans has plan_tier');

SELECT is((SELECT monthly_cost FROM public.plans WHERE name = 'Plan Individual Plus'), 20000.00::numeric, 'Plus costs 20.000');
SELECT is((SELECT plan_kind || '/' || payment_option || '/' || paid_months || '/' || max_family_members FROM public.plans WHERE name = 'Plan Individual Plus'),
          'individual/standard/1/0', 'Plus is a monthly Individual for the titular only');
SELECT is((SELECT is_offered FROM public.plans WHERE name = 'Plan Individual Plus'), true, 'Plus is offered');
SELECT is((SELECT is_offered FROM public.plans WHERE name = 'Plan Individual'), true, 'the previous Individual stays offered');
SELECT is((SELECT monthly_cost FROM public.plans WHERE name = 'Plan Individual'), 14999.00::numeric, 'the previous Individual keeps its price');
SELECT is((SELECT count(*)::int FROM public.plans WHERE is_offered AND plan_kind = 'individual'), 2, 'two Individual plans are offered');
SELECT is((SELECT advisor_commission_amount FROM public.plans WHERE name = 'Plan Individual Plus'), 7500.00::numeric, 'Plus keeps the Individual commission');
SELECT is((SELECT count(*)::int FROM public.plans WHERE is_default), 1, 'the default plan is unchanged');
SELECT is((SELECT is_default FROM public.plans WHERE name = 'Plan Individual Plus'), false, 'Plus is not the default plan');

-- One offered plan per (kind, option, tier): a second plan of the same tier replaces the first
SELECT lives_ok(
  $$INSERT INTO public.plans (name, monthly_cost, plan_kind, payment_option, plan_tier, is_offered)
    VALUES ('Plus v2', 21000, 'individual', 'standard', 'plus', true)$$,
  'offering a new version of the plus tier is accepted');
SELECT is((SELECT is_offered FROM public.plans WHERE name = 'Plan Individual Plus'), false, 'the previous plus version is withdrawn');
SELECT is((SELECT is_offered FROM public.plans WHERE name = 'Plan Individual'), true, 'the base tier is not touched');

SELECT * FROM finish();
ROLLBACK;
