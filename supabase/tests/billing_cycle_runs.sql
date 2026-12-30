-- pgTAP tests for billing_cycle_runs + record_billing_cycle_run
-- (odd/tasks/manual-transfer-payment.md, T10, S10).
-- Self-contained: BEGIN ... ROLLBACK. Never calls functions as anon (crashes local Postgres):
-- anon is checked with has_function_privilege / has_table_privilege.
--
-- Fixture UUID registry (prefix c1c1c1c1-0000-0000-0000-):
--   ...0001 admin
--   ...0002 non-admin patient

BEGIN;
SELECT no_plan();

SELECT has_table('public', 'billing_cycle_runs', 'billing_cycle_runs exists');
SELECT is((SELECT relrowsecurity FROM pg_class WHERE oid = 'public.billing_cycle_runs'::regclass), true, 'billing_cycle_runs has RLS enabled');
SELECT is((SELECT count(*)::int FROM pg_policies WHERE schemaname = 'public' AND tablename = 'billing_cycle_runs' AND cmd IN ('UPDATE', 'DELETE', 'ALL')),
  0, 'no UPDATE/DELETE/ALL policy exists');
SELECT is((SELECT count(*)::int FROM pg_policies WHERE schemaname = 'public' AND tablename = 'billing_cycle_runs' AND cmd IN ('SELECT', 'INSERT')),
  2, 'one SELECT and one INSERT policy exist');
SELECT is(has_function_privilege('anon', 'public.record_billing_cycle_run(text,jsonb)', 'EXECUTE'), false, 'anon cannot execute record_billing_cycle_run');
SELECT is(has_function_privilege('authenticated', 'public.record_billing_cycle_run(text,jsonb)', 'EXECUTE'), true, 'authenticated can execute record_billing_cycle_run');
SELECT is(has_table_privilege('anon', 'public.billing_cycle_runs', 'SELECT'), false, 'anon has no SELECT on billing_cycle_runs');
SELECT is(has_table_privilege('anon', 'public.billing_cycle_runs', 'INSERT'), false, 'anon has no INSERT on billing_cycle_runs');
SELECT is(has_table_privilege('authenticated', 'public.billing_cycle_runs', 'UPDATE'), false, 'authenticated has no UPDATE on billing_cycle_runs');
SELECT is(has_table_privilege('authenticated', 'public.billing_cycle_runs', 'DELETE'), false, 'authenticated has no DELETE on billing_cycle_runs');

INSERT INTO auth.users (instance_id, id, aud, role, email, encrypted_password, email_confirmed_at, created_at, updated_at, raw_user_meta_data, raw_app_meta_data)
SELECT '00000000-0000-0000-0000-000000000000', ('c1c1c1c1-0000-0000-0000-0000000000' || lpad(n::text, 2, '0'))::uuid,
       'authenticated', 'authenticated', 'bcr-' || n || '@test.local', '', now(), now(), now(),
       ('{"full_name":"Bcr ' || n || '"}')::jsonb, '{}'::jsonb
  FROM unnest(ARRAY[1, 2]) AS n;

UPDATE public.profiles SET role = 'patient', is_active = true WHERE id::text LIKE 'c1c1c1c1-%';
INSERT INTO public.user_roles (user_id, role) VALUES ('c1c1c1c1-0000-0000-0000-000000000001', 'admin')
ON CONFLICT (user_id) DO UPDATE SET role = 'admin';

-- ── Admin: records and reads ────────────────────────────────────────────────
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"c1c1c1c1-0000-0000-0000-000000000001","role":"authenticated"}', true);

SELECT lives_ok($$SELECT public.record_billing_cycle_run('2027-01', '{"processedIndividuals":3,"totalAmount":45000}'::jsonb)$$,
  'admin can record a run');
SELECT is((SELECT count(*)::int FROM public.billing_cycle_runs WHERE period = '2027-01'), 1, 'admin reads the recorded run');
SELECT is((SELECT run_by FROM public.billing_cycle_runs WHERE period = '2027-01'), 'c1c1c1c1-0000-0000-0000-000000000001'::uuid, 'run_by is the calling admin');
SELECT is((SELECT summary->>'totalAmount' FROM public.billing_cycle_runs WHERE period = '2027-01'), '45000', 'summary is stored');
SELECT ok((SELECT run_at FROM public.billing_cycle_runs WHERE period = '2027-01') IS NOT NULL, 'run_at defaults to now()');
SELECT lives_ok($$SELECT public.record_billing_cycle_run('2027-01', NULL)$$, 'a second run of the same period is recorded too (re-runs are allowed)');
SELECT is((SELECT count(*)::int FROM public.billing_cycle_runs WHERE period = '2027-01'), 2, 'both runs of the period are kept');

-- Invalid period rejected, nothing stored
SELECT throws_ok($$SELECT public.record_billing_cycle_run('2027-13', NULL)$$, 'P0001', NULL, 'month 13 is rejected');
SELECT throws_ok($$SELECT public.record_billing_cycle_run('2027-1', NULL)$$, 'P0001', NULL, 'a short period is rejected');
SELECT throws_ok($$SELECT public.record_billing_cycle_run('abc', NULL)$$, 'P0001', NULL, 'a non-period string is rejected');
SELECT throws_ok($$SELECT public.record_billing_cycle_run(NULL, NULL)$$, 'P0001', NULL, 'a null period is rejected');
SELECT throws_ok($$INSERT INTO public.billing_cycle_runs (period) VALUES ('2027-00')$$, '23514', NULL, 'the table CHECK rejects period 2027-00');
SELECT is((SELECT count(*)::int FROM public.billing_cycle_runs), 2, 'rejected input stored nothing');

-- Direct insert by an admin follows the policy; forging run_by is rejected
SELECT lives_ok($$INSERT INTO public.billing_cycle_runs (period, run_by) VALUES ('2027-02', 'c1c1c1c1-0000-0000-0000-000000000001')$$,
  'admin can insert directly with their own run_by');
SELECT throws_ok($$INSERT INTO public.billing_cycle_runs (period, run_by) VALUES ('2027-02', 'c1c1c1c1-0000-0000-0000-000000000002')$$,
  '42501', NULL, 'admin cannot insert a run attributed to someone else');

-- No UPDATE/DELETE path (no privilege)
SELECT throws_ok($$UPDATE public.billing_cycle_runs SET period = '2027-03'$$, '42501', NULL, 'admin cannot UPDATE runs');
SELECT throws_ok($$DELETE FROM public.billing_cycle_runs$$, '42501', NULL, 'admin cannot DELETE runs');

-- ── Non-admin: cannot record or read ────────────────────────────────────────
SELECT set_config('request.jwt.claims', '{"sub":"c1c1c1c1-0000-0000-0000-000000000002","role":"authenticated"}', true);

SELECT throws_ok($$SELECT public.record_billing_cycle_run('2027-04', NULL)$$, 'P0001', NULL, 'a non-admin cannot record a run');
SELECT throws_ok($$INSERT INTO public.billing_cycle_runs (period) VALUES ('2027-04')$$, '42501', NULL, 'a non-admin cannot insert directly');
SELECT is((SELECT count(*)::int FROM public.billing_cycle_runs), 0, 'a non-admin reads no runs');

RESET ROLE;
SELECT is((SELECT count(*)::int FROM public.billing_cycle_runs WHERE period = '2027-04'), 0, 'the non-admin attempts stored nothing');

SELECT * FROM finish();
ROLLBACK;
