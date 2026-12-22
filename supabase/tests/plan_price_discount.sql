-- pgTAP tests for 20261128030000_plan_price_discount.sql
-- (odd/tasks/plan-individual-plus.md, T3, S4-S7). Self-contained: BEGIN ... ROLLBACK.
--
-- Fixture UUID registry (prefix e2e2e2e2-0000-0000-0000-):
--   ...01 admin, ...02 supervisor, ...03 advisor, ...04 patient (not a grantor),
--   ...05 profile of request r2, ...06 profile of request r6
--   ...b1..b8 adhesion requests (see each comment)

BEGIN;
SELECT no_plan();

INSERT INTO auth.users (instance_id, id, aud, role, email, encrypted_password, email_confirmed_at, created_at, updated_at, raw_user_meta_data, raw_app_meta_data)
VALUES
  ('00000000-0000-0000-0000-000000000000', 'e2e2e2e2-0000-0000-0000-000000000001', 'authenticated', 'authenticated', 'disc-admin@test.local', '', now(), now(), now(), '{"full_name":"Disc Admin"}', '{"role":"admin"}'),
  ('00000000-0000-0000-0000-000000000000', 'e2e2e2e2-0000-0000-0000-000000000002', 'authenticated', 'authenticated', 'disc-sup@test.local', '', now(), now(), now(), '{"full_name":"Disc Supervisor"}', '{"role":"supervisor"}'),
  ('00000000-0000-0000-0000-000000000000', 'e2e2e2e2-0000-0000-0000-000000000003', 'authenticated', 'authenticated', 'disc-adv@test.local', '', now(), now(), now(), '{"full_name":"Disc Advisor"}', '{"role":"advisor"}'),
  ('00000000-0000-0000-0000-000000000000', 'e2e2e2e2-0000-0000-0000-000000000004', 'authenticated', 'authenticated', 'disc-pat@test.local', '', now(), now(), now(), '{"full_name":"Disc Patient"}', '{}'),
  ('00000000-0000-0000-0000-000000000000', 'e2e2e2e2-0000-0000-0000-000000000005', 'authenticated', 'authenticated', 'disc-p5@test.local', '', now(), now(), now(), '{"full_name":"Disc Five"}', '{}'),
  ('00000000-0000-0000-0000-000000000000', 'e2e2e2e2-0000-0000-0000-000000000006', 'authenticated', 'authenticated', 'disc-p6@test.local', '', now(), now(), now(), '{"full_name":"Disc Six"}', '{}');

-- Grantor roles must land in user_roles (the function reads them from there)
SELECT is((SELECT count(*)::int FROM public.user_roles
            WHERE user_id IN ('e2e2e2e2-0000-0000-0000-000000000001', 'e2e2e2e2-0000-0000-0000-000000000002', 'e2e2e2e2-0000-0000-0000-000000000003')
              AND role IN ('admin', 'supervisor', 'advisor')), 3, 'admin, supervisor and advisor have a user_roles row');
SELECT is((SELECT count(*)::int FROM public.user_roles
            WHERE user_id = 'e2e2e2e2-0000-0000-0000-000000000004' AND role IN ('advisor', 'supervisor', 'admin')), 0, 'the patient has no grantor role');

-- Catalog
SELECT has_column('public', 'plans', 'discounted_plan_id', 'plans has discounted_plan_id');
SELECT has_column('public', 'adhesion_requests', 'price_discount_granted_by', 'adhesion_requests has price_discount_granted_by');
SELECT has_column('public', 'adhesion_requests', 'price_discount_granted_at', 'adhesion_requests has price_discount_granted_at');
SELECT is((SELECT monthly_cost FROM public.plans WHERE name = 'Plan Individual Plus (descuento)'), 15000.00::numeric, 'discount plan costs 15.000');
SELECT is((SELECT is_offered FROM public.plans WHERE name = 'Plan Individual Plus (descuento)'), false, 'discount plan is hidden');
SELECT is((SELECT plan_tier || '/' || plan_kind || '/' || payment_option || '/' || paid_months || '/' || bonus_months || '/' || max_family_members || '/' || bonified_consultations || '/' || is_unlimited
             FROM public.plans WHERE name = 'Plan Individual Plus (descuento)'),
          'plus_discount/individual/standard/1/0/0/0/true', 'discount plan terms');
SELECT is((SELECT advisor_commission_amount FROM public.plans WHERE name = 'Plan Individual Plus (descuento)'), 7500.00::numeric, 'commission stays the Plus commission (S6)');
SELECT is((SELECT advisor_commission_amount FROM public.plans WHERE name = 'Plan Individual Plus (descuento)'),
          (SELECT advisor_commission_amount FROM public.plans WHERE name = 'Plan Individual Plus'), 'discount plan commission equals Plus');
SELECT is((SELECT d.name FROM public.plans p JOIN public.plans d ON d.id = p.discounted_plan_id WHERE p.name = 'Plan Individual Plus'),
          'Plan Individual Plus (descuento)', 'Plus points to the discount plan');
SELECT is((SELECT discounted_plan_id FROM public.plans WHERE name = 'Plan Individual'), NULL::uuid, 'Plan Individual has no discounted plan');
SELECT is((SELECT count(*)::int FROM public.plans WHERE is_offered AND plan_kind = 'individual'), 2, 'still two offered Individual plans');

CREATE TEMP TABLE _costs AS SELECT id, monthly_cost FROM public.plans;
GRANT SELECT ON _costs TO PUBLIC;

-- Fixtures
UPDATE public.profiles SET plan_id = (SELECT id FROM public.plans WHERE name = 'Plan Individual Plus')
 WHERE id IN ('e2e2e2e2-0000-0000-0000-000000000005', 'e2e2e2e2-0000-0000-0000-000000000006');

INSERT INTO public.adhesion_requests (id, titular_name, titular_dni, titular_birth_date, titular_address, titular_locality, titular_neighborhood,
  titular_email, titular_phone, titular_civil_status, payment_method, signature_base64, status, plan_id, approved_profile_id)
VALUES
  -- b1 pending Plus, no profile
  ('e2e2e2e2-0000-0000-0000-0000000000b1', 'Disc One', '94000001', '1990-01-01', 'x', 'x', 'x', 'd1@test.local', '111', 'soltero', 'cash', 'sig', 'pending', (SELECT id FROM public.plans WHERE name = 'Plan Individual Plus'), NULL),
  -- b2 approved Plus with profile 05
  ('e2e2e2e2-0000-0000-0000-0000000000b2', 'Disc Two', '94000002', '1990-01-01', 'x', 'x', 'x', 'd2@test.local', '222', 'soltero', 'cash', 'sig', 'approved', (SELECT id FROM public.plans WHERE name = 'Plan Individual Plus'), 'e2e2e2e2-0000-0000-0000-000000000005'),
  -- b3 base Individual
  ('e2e2e2e2-0000-0000-0000-0000000000b3', 'Disc Three', '94000003', '1990-01-01', 'x', 'x', 'x', 'd3@test.local', '333', 'soltero', 'cash', 'sig', 'pending', (SELECT id FROM public.plans WHERE name = 'Plan Individual'), NULL),
  -- b4 no plan
  ('e2e2e2e2-0000-0000-0000-0000000000b4', 'Disc Four', '94000004', '1990-01-01', 'x', 'x', 'x', 'd4@test.local', '444', 'soltero', 'cash', 'sig', 'pending', NULL, NULL),
  -- b5 Plus, subscription linked by adhesion_request_id (authorized)
  ('e2e2e2e2-0000-0000-0000-0000000000b5', 'Disc Five', '94000005', '1990-01-01', 'x', 'x', 'x', 'd5@test.local', '555', 'soltero', 'cash', 'sig', 'pending', (SELECT id FROM public.plans WHERE name = 'Plan Individual Plus'), NULL),
  -- b6 approved Plus with profile 06, subscription by profile_id (payment_failed)
  ('e2e2e2e2-0000-0000-0000-0000000000b6', 'Disc Six', '94000006', '1990-01-01', 'x', 'x', 'x', 'd6@test.local', '666', 'soltero', 'cash', 'sig', 'approved', (SELECT id FROM public.plans WHERE name = 'Plan Individual Plus'), 'e2e2e2e2-0000-0000-0000-000000000006'),
  -- b7 Plus with only a cancelled subscription (does not block)
  ('e2e2e2e2-0000-0000-0000-0000000000b7', 'Disc Seven', '94000007', '1990-01-01', 'x', 'x', 'x', 'd7@test.local', '777', 'soltero', 'cash', 'sig', 'pending', (SELECT id FROM public.plans WHERE name = 'Plan Individual Plus'), NULL);

INSERT INTO public.affiliate_payment_subscriptions (profile_id, adhesion_request_id, status, mp_preapproval_id, discounted_monthly_cost, billing_day)
VALUES
  (NULL, 'e2e2e2e2-0000-0000-0000-0000000000b5', 'authorized', 'PA-DISC-5', 20000.00, 10),
  ('e2e2e2e2-0000-0000-0000-000000000006', NULL, 'payment_failed', 'PA-DISC-6', 20000.00, 10),
  (NULL, 'e2e2e2e2-0000-0000-0000-0000000000b7', 'cancelled', 'PA-DISC-7', 20000.00, 10);

-- not_found
SELECT is(public.set_price_discount('e2e2e2e2-0000-0000-0000-0000000000ff', true, 'e2e2e2e2-0000-0000-0000-000000000003'), 'not_found', 'unknown request: not_found');

-- forbidden: patient and unknown user; nothing changes
SELECT is(public.set_price_discount('e2e2e2e2-0000-0000-0000-0000000000b1', true, 'e2e2e2e2-0000-0000-0000-000000000004'), 'forbidden', 'a patient cannot grant');
SELECT is(public.set_price_discount('e2e2e2e2-0000-0000-0000-0000000000b1', true, 'e2e2e2e2-0000-0000-0000-0000000000aa'), 'forbidden', 'an unknown user cannot grant');
SELECT is((SELECT plan_id FROM public.adhesion_requests WHERE id = 'e2e2e2e2-0000-0000-0000-0000000000b1'),
          (SELECT id FROM public.plans WHERE name = 'Plan Individual Plus'), 'forbidden leaves the request plan unchanged');
SELECT is((SELECT price_discount_granted_by FROM public.adhesion_requests WHERE id = 'e2e2e2e2-0000-0000-0000-0000000000b1'), NULL::uuid, 'forbidden records no grantor');

-- no_discount_available: base plan and no plan
SELECT is(public.set_price_discount('e2e2e2e2-0000-0000-0000-0000000000b3', true, 'e2e2e2e2-0000-0000-0000-000000000003'), 'no_discount_available', 'base Individual: no_discount_available');
SELECT is((SELECT plan_id FROM public.adhesion_requests WHERE id = 'e2e2e2e2-0000-0000-0000-0000000000b3'),
          (SELECT id FROM public.plans WHERE name = 'Plan Individual'), 'base Individual request unchanged');
SELECT is(public.set_price_discount('e2e2e2e2-0000-0000-0000-0000000000b4', true, 'e2e2e2e2-0000-0000-0000-000000000003'), 'no_discount_available', 'request without plan (apply): no_discount_available');
SELECT is(public.set_price_discount('e2e2e2e2-0000-0000-0000-0000000000b4', false, 'e2e2e2e2-0000-0000-0000-000000000003'), 'no_discount_available', 'request without plan (revoke): no_discount_available');
SELECT is((SELECT plan_id FROM public.adhesion_requests WHERE id = 'e2e2e2e2-0000-0000-0000-0000000000b4'), NULL::uuid, 'request without plan unchanged');

-- already_subscribed (by adhesion request and by profile), no change
SELECT is(public.set_price_discount('e2e2e2e2-0000-0000-0000-0000000000b5', true, 'e2e2e2e2-0000-0000-0000-000000000003'), 'already_subscribed', 'authorized subscription by request: already_subscribed');
SELECT is((SELECT plan_id FROM public.adhesion_requests WHERE id = 'e2e2e2e2-0000-0000-0000-0000000000b5'),
          (SELECT id FROM public.plans WHERE name = 'Plan Individual Plus'), 'subscribed request keeps its plan');
SELECT is(public.set_price_discount('e2e2e2e2-0000-0000-0000-0000000000b6', true, 'e2e2e2e2-0000-0000-0000-000000000003'), 'already_subscribed', 'payment_failed subscription by profile: already_subscribed');
SELECT is((SELECT plan_id FROM public.profiles WHERE id = 'e2e2e2e2-0000-0000-0000-000000000006'),
          (SELECT id FROM public.plans WHERE name = 'Plan Individual Plus'), 'subscribed profile keeps its plan');
SELECT is(public.set_price_discount('e2e2e2e2-0000-0000-0000-0000000000b6', false, 'e2e2e2e2-0000-0000-0000-000000000003'), 'already_subscribed', 'revoke is also blocked once subscribed');

-- not_granted on a non-discounted request
SELECT is(public.set_price_discount('e2e2e2e2-0000-0000-0000-0000000000b1', false, 'e2e2e2e2-0000-0000-0000-000000000003'), 'not_granted', 'revoke without a grant: not_granted');

-- granted (advisor), request without profile
SELECT is(public.set_price_discount('e2e2e2e2-0000-0000-0000-0000000000b1', true, 'e2e2e2e2-0000-0000-0000-000000000003'), 'granted', 'advisor grants');
SELECT is((SELECT plan_id FROM public.adhesion_requests WHERE id = 'e2e2e2e2-0000-0000-0000-0000000000b1'),
          (SELECT id FROM public.plans WHERE name = 'Plan Individual Plus (descuento)'), 'request switched to the discount plan');
SELECT is((SELECT price_discount_granted_by FROM public.adhesion_requests WHERE id = 'e2e2e2e2-0000-0000-0000-0000000000b1'),
          'e2e2e2e2-0000-0000-0000-000000000003'::uuid, 'grantor recorded');
SELECT ok((SELECT price_discount_granted_at IS NOT NULL FROM public.adhesion_requests WHERE id = 'e2e2e2e2-0000-0000-0000-0000000000b1'), 'grant time recorded');
SELECT is(public.set_price_discount('e2e2e2e2-0000-0000-0000-0000000000b1', true, 'e2e2e2e2-0000-0000-0000-000000000001'), 'already_granted', 'granting twice: already_granted');
SELECT is((SELECT price_discount_granted_by FROM public.adhesion_requests WHERE id = 'e2e2e2e2-0000-0000-0000-0000000000b1'),
          'e2e2e2e2-0000-0000-0000-000000000003'::uuid, 'already_granted keeps the original grantor');

-- revoked
SELECT is(public.set_price_discount('e2e2e2e2-0000-0000-0000-0000000000b1', false, 'e2e2e2e2-0000-0000-0000-000000000002'), 'revoked', 'supervisor revokes');
SELECT is((SELECT plan_id FROM public.adhesion_requests WHERE id = 'e2e2e2e2-0000-0000-0000-0000000000b1'),
          (SELECT id FROM public.plans WHERE name = 'Plan Individual Plus'), 'request back on Plus');
SELECT is((SELECT price_discount_granted_by FROM public.adhesion_requests WHERE id = 'e2e2e2e2-0000-0000-0000-0000000000b1'), NULL::uuid, 'grantor cleared');
SELECT is((SELECT price_discount_granted_at FROM public.adhesion_requests WHERE id = 'e2e2e2e2-0000-0000-0000-0000000000b1'), NULL::timestamptz, 'grant time cleared');

-- admin grants on a request with an approved profile: profile follows, then reverts
SELECT is(public.set_price_discount('e2e2e2e2-0000-0000-0000-0000000000b2', true, 'e2e2e2e2-0000-0000-0000-000000000001'), 'granted', 'admin grants');
SELECT is((SELECT plan_id FROM public.profiles WHERE id = 'e2e2e2e2-0000-0000-0000-000000000005'),
          (SELECT id FROM public.plans WHERE name = 'Plan Individual Plus (descuento)'), 'approved profile switched to the discount plan');
SELECT is(public.set_price_discount('e2e2e2e2-0000-0000-0000-0000000000b2', false, 'e2e2e2e2-0000-0000-0000-000000000001'), 'revoked', 'admin revokes');
SELECT is((SELECT plan_id FROM public.profiles WHERE id = 'e2e2e2e2-0000-0000-0000-000000000005'),
          (SELECT id FROM public.plans WHERE name = 'Plan Individual Plus'), 'approved profile back on Plus');
SELECT is((SELECT plan_id FROM public.adhesion_requests WHERE id = 'e2e2e2e2-0000-0000-0000-0000000000b2'),
          (SELECT id FROM public.plans WHERE name = 'Plan Individual Plus'), 'approved request back on Plus');

-- a cancelled subscription does not block
SELECT is(public.set_price_discount('e2e2e2e2-0000-0000-0000-0000000000b7', true, 'e2e2e2e2-0000-0000-0000-000000000003'), 'granted', 'cancelled subscription does not block the grant');

-- S5/S6: granting never edits a price
SELECT is((SELECT count(*)::int FROM public.plans p JOIN _costs c USING (id) WHERE p.monthly_cost IS DISTINCT FROM c.monthly_cost), 0, 'no plan monthly_cost changed');
SELECT is((SELECT advisor_commission_amount FROM public.plans WHERE name = 'Plan Individual Plus (descuento)'), 7500.00::numeric, 'commission still fixed after grants');

-- Privileges (never call it as anon: it crashes local Postgres)
SELECT ok(NOT has_function_privilege('anon', 'public.set_price_discount(uuid, boolean, uuid)', 'EXECUTE'), 'anon cannot execute');
SELECT ok(NOT has_function_privilege('authenticated', 'public.set_price_discount(uuid, boolean, uuid)', 'EXECUTE'), 'authenticated cannot execute');
SELECT ok(has_function_privilege('service_role', 'public.set_price_discount(uuid, boolean, uuid)', 'EXECUTE'), 'service_role can execute');

SELECT * FROM finish();
ROLLBACK;
