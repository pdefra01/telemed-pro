-- pgTAP tests for the advisor payment link audit table
-- (odd/tasks/advisor-subscription-link.md, S5). Self-contained: BEGIN ... ROLLBACK.
-- Privileges are checked with has_table_privilege (no role switching).

BEGIN;
SELECT plan(9);

SELECT has_table('public', 'payment_link_dispatches', 'audit table exists');
SELECT ok(
  (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.payment_link_dispatches'::regclass),
  'RLS is enabled'
);
SELECT policies_are('public', 'payment_link_dispatches', ARRAY['payment_link_dispatches_admin_select'], 'only the admin read policy exists');

SELECT ok(has_table_privilege('service_role', 'public.payment_link_dispatches', 'INSERT'), 'server can insert');
SELECT ok(NOT has_table_privilege('authenticated', 'public.payment_link_dispatches', 'INSERT'), 'clients cannot insert');
SELECT ok(NOT has_table_privilege('authenticated', 'public.payment_link_dispatches', 'UPDATE'), 'clients cannot update');
SELECT ok(NOT has_table_privilege('authenticated', 'public.payment_link_dispatches', 'DELETE'), 'clients cannot delete');
SELECT ok(NOT has_table_privilege('anon', 'public.payment_link_dispatches', 'SELECT'), 'anon cannot read');

INSERT INTO auth.users (instance_id, id, aud, role, email, encrypted_password, email_confirmed_at, created_at, updated_at, raw_user_meta_data, raw_app_meta_data)
VALUES ('00000000-0000-0000-0000-000000000000', 'd1d1d1d1-0000-0000-0000-000000000001', 'authenticated', 'authenticated', 'pld-adv@test.local', '', now(), now(), now(), '{"full_name":"Pld Advisor"}', '{"role":"advisor"}');

SELECT throws_ok(
  $$INSERT INTO public.payment_link_dispatches (actor_id, channel, delivered) VALUES ('d1d1d1d1-0000-0000-0000-000000000001', 'copy', true)$$,
  '23514',
  NULL,
  'a row without a target is rejected'
);

SELECT * FROM finish();
ROLLBACK;
