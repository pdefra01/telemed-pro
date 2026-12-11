-- pgTAP tests for advisor_pending_adhesions()
-- (odd/tasks/advisor-subscription-link.md, S3 / T4b). Self-contained: BEGIN ... ROLLBACK.
--
-- Fixture UUID registry:
--   e1..01 admin, e1..02 supervisor, e1..03 advisor 1 (promoter PEND-ONE, on the team),
--   e1..04 advisor 2 (promoter PEND-TWO, outside the team), e1..05 patient
--   e1..b1 pending request of advisor 1, b2 approved request of advisor 1,
--   b3 pending request of advisor 2, b4 pending request with no advisor

BEGIN;
SELECT plan(8);

INSERT INTO auth.users (instance_id, id, aud, role, email, encrypted_password, email_confirmed_at, created_at, updated_at, raw_user_meta_data, raw_app_meta_data)
VALUES
  ('00000000-0000-0000-0000-000000000000', 'e1e1e1e1-0000-0000-0000-000000000001', 'authenticated', 'authenticated', 'pend-admin@test.local', '', now(), now(), now(), '{"full_name":"Pend Admin"}', '{"role":"admin"}'),
  ('00000000-0000-0000-0000-000000000000', 'e1e1e1e1-0000-0000-0000-000000000002', 'authenticated', 'authenticated', 'pend-sup@test.local', '', now(), now(), now(), '{"full_name":"Pend Supervisor"}', '{"role":"supervisor"}'),
  ('00000000-0000-0000-0000-000000000000', 'e1e1e1e1-0000-0000-0000-000000000003', 'authenticated', 'authenticated', 'pend-adv-1@test.local', '', now(), now(), now(), '{"full_name":"Pend Advisor One"}', '{"role":"advisor"}'),
  ('00000000-0000-0000-0000-000000000000', 'e1e1e1e1-0000-0000-0000-000000000004', 'authenticated', 'authenticated', 'pend-adv-2@test.local', '', now(), now(), now(), '{"full_name":"Pend Advisor Two"}', '{"role":"advisor"}'),
  ('00000000-0000-0000-0000-000000000000', 'e1e1e1e1-0000-0000-0000-000000000005', 'authenticated', 'authenticated', 'pend-patient@test.local', '', now(), now(), now(), '{"full_name":"Pend Patient"}', '{}');

UPDATE public.profiles SET promoter_code = 'PEND-ONE', supervisor_id = 'e1e1e1e1-0000-0000-0000-000000000002' WHERE id = 'e1e1e1e1-0000-0000-0000-000000000003';
UPDATE public.profiles SET promoter_code = 'PEND-TWO' WHERE id = 'e1e1e1e1-0000-0000-0000-000000000004';

INSERT INTO public.adhesion_requests (id, titular_name, titular_dni, titular_birth_date, titular_address, titular_locality, titular_neighborhood,
  titular_email, titular_phone, titular_civil_status, payment_method, signature_base64, status, promoter_id, created_at)
VALUES
  ('e1e1e1e1-0000-0000-0000-0000000000b1', 'Pend One', '93000001', '1990-01-01', 'x', 'x', 'x', 'p1@test.local', '111', 'soltero', 'cash', 'sig', 'pending', 'PEND-ONE', '2026-11-02 12:00+00'),
  ('e1e1e1e1-0000-0000-0000-0000000000b2', 'Pend Two', '93000002', '1990-01-01', 'x', 'x', 'x', 'p2@test.local', '222', 'soltero', 'cash', 'sig', 'approved', 'PEND-ONE', '2026-11-02 13:00+00'),
  ('e1e1e1e1-0000-0000-0000-0000000000b3', 'Pend Three', '93000003', '1990-01-01', 'x', 'x', 'x', 'p3@test.local', '333', 'soltero', 'cash', 'sig', 'pending', 'PEND-TWO', '2026-11-03 12:00+00'),
  ('e1e1e1e1-0000-0000-0000-0000000000b4', 'Pend Four', '93000004', '1990-01-01', 'x', 'x', 'x', 'p4@test.local', '444', 'soltero', 'cash', 'sig', 'pending', NULL, '2026-11-04 12:00+00');

SET LOCAL ROLE authenticated;

SELECT set_config('request.jwt.claims', '{"sub":"e1e1e1e1-0000-0000-0000-000000000003","role":"authenticated"}', true);
SELECT results_eq(
  $$SELECT request_id, titular_name, advisor_id FROM public.advisor_pending_adhesions()$$,
  $$VALUES ('e1e1e1e1-0000-0000-0000-0000000000b1'::uuid, 'Pend One'::text, 'e1e1e1e1-0000-0000-0000-000000000003'::uuid)$$,
  'an advisor sees only their own pending request (not approved, not other advisors, not unattributed)'
);

SELECT set_config('request.jwt.claims', '{"sub":"e1e1e1e1-0000-0000-0000-000000000002","role":"authenticated"}', true);
SELECT results_eq(
  $$SELECT request_id FROM public.advisor_pending_adhesions()$$,
  $$VALUES ('e1e1e1e1-0000-0000-0000-0000000000b1'::uuid)$$,
  'a supervisor sees the pending requests of the advisors on their team only'
);

SELECT set_config('request.jwt.claims', '{"sub":"e1e1e1e1-0000-0000-0000-000000000004","role":"authenticated"}', true);
SELECT results_eq(
  $$SELECT request_id FROM public.advisor_pending_adhesions()$$,
  $$VALUES ('e1e1e1e1-0000-0000-0000-0000000000b3'::uuid)$$,
  'an advisor outside the team sees only their own'
);

SELECT set_config('request.jwt.claims', '{"sub":"e1e1e1e1-0000-0000-0000-000000000001","role":"authenticated"}', true);
SELECT results_eq(
  $$SELECT request_id FROM public.advisor_pending_adhesions() ORDER BY created_at$$,
  $$VALUES ('e1e1e1e1-0000-0000-0000-0000000000b1'::uuid), ('e1e1e1e1-0000-0000-0000-0000000000b3'::uuid)$$,
  'an admin sees every attributed pending request'
);

SELECT set_config('request.jwt.claims', '{"sub":"e1e1e1e1-0000-0000-0000-000000000005","role":"authenticated"}', true);
SELECT is_empty(
  $$SELECT 1 FROM public.advisor_pending_adhesions()$$,
  'a patient sees nothing'
);

RESET ROLE;
SELECT ok(NOT has_function_privilege('anon', 'public.advisor_pending_adhesions()', 'EXECUTE'), 'anon cannot execute');
SELECT ok(has_function_privilege('authenticated', 'public.advisor_pending_adhesions()', 'EXECUTE'), 'authenticated can execute');
SELECT ok(has_function_privilege('service_role', 'public.advisor_pending_adhesions()', 'EXECUTE'), 'service_role can execute');

SELECT * FROM finish();
ROLLBACK;
