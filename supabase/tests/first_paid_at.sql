-- pgTAP tests for profiles.first_paid_at (odd/tasks/manual-transfer-payment.md, T8, S9).
-- Self-contained: BEGIN ... ROLLBACK. Calls run as the owner role with the caller's JWT claims
-- set; never as anon (crashes local Postgres).
--
-- Fixture UUID registry (prefix f1f1f1f1-0000-0000-0000-):
--   ...0001 admin
--   ...0002 manual transfer payments (first / later / earlier / replay)
--   ...0003 webhook payments (first / replay / later / earlier)
--   ...0004 admin reconciliation (post_payment_movement)
--   ...0005 sign-up checkout (post_adhesion_checkout_payment)
--   ...0006 webhook with no occurred_at
--   ...0007 no payment until the final guard check (stays NULL, then admin-registered under the authenticated role)
--   ...00a1 plan

BEGIN;
SELECT no_plan();

SELECT has_column('public', 'profiles', 'first_paid_at', 'profiles has first_paid_at');
SELECT col_type_is('public', 'profiles', 'first_paid_at', 'timestamp with time zone', 'first_paid_at is timestamptz');
SELECT col_is_null('public', 'profiles', 'first_paid_at', 'first_paid_at is nullable');

INSERT INTO auth.users (instance_id, id, aud, role, email, encrypted_password, email_confirmed_at, created_at, updated_at, raw_user_meta_data, raw_app_meta_data)
SELECT '00000000-0000-0000-0000-000000000000', ('f1f1f1f1-0000-0000-0000-0000000000' || lpad(n::text, 2, '0'))::uuid,
       'authenticated', 'authenticated', 'fpa-' || n || '@test.local', '', now(), now(), now(),
       ('{"full_name":"Fpa ' || n || '"}')::jsonb, '{}'::jsonb
  FROM unnest(ARRAY[1, 2, 3, 4, 5, 6, 7]) AS n;

INSERT INTO public.plans (id, name, monthly_cost, bonified_consultations, max_family_members, paid_months, bonus_months, is_unlimited)
VALUES ('f1f1f1f1-0000-0000-0000-0000000000a1', 'Fpa Plan', 1000, 0, 4, 1, 0, true);

UPDATE public.profiles SET role = 'patient', is_active = true, plan_status = 'active',
       plan_id = 'f1f1f1f1-0000-0000-0000-0000000000a1'
 WHERE id::text LIKE 'f1f1f1f1-%';
INSERT INTO public.user_roles (user_id, role) VALUES ('f1f1f1f1-0000-0000-0000-000000000001', 'admin')
ON CONFLICT (user_id) DO UPDATE SET role = 'admin';

SELECT is((SELECT count(*)::int FROM public.profiles WHERE id::text LIKE 'f1f1f1f1-%' AND first_paid_at IS NOT NULL), 0,
  'no fixture has a first_paid_at before any payment (the migration does not backfill)');

-- ── register_manual_payment ─────────────────────────────────────────────────
SELECT set_config('request.jwt.claims', '{"sub":"f1f1f1f1-0000-0000-0000-000000000001","role":"authenticated"}', true);

SELECT public.register_manual_payment('f1f1f1f1-0000-0000-0000-000000000002', '2026-12', 1000, '2026-12-05 15:00+00', 'transferencia', 'R1', false);
SELECT is((SELECT first_paid_at FROM public.profiles WHERE id = 'f1f1f1f1-0000-0000-0000-000000000002'),
  '2026-12-05 15:00+00'::timestamptz, 'manual payment sets first_paid_at to p_paid_at');

SELECT public.register_manual_payment('f1f1f1f1-0000-0000-0000-000000000002', '2027-01', 1000, '2027-01-05 15:00+00', 'transferencia', 'R2', false);
SELECT is((SELECT first_paid_at FROM public.profiles WHERE id = 'f1f1f1f1-0000-0000-0000-000000000002'),
  '2026-12-05 15:00+00'::timestamptz, 'a later manual payment does not overwrite first_paid_at');

SELECT public.register_manual_payment('f1f1f1f1-0000-0000-0000-000000000002', '2026-11', 1000, '2026-11-03 12:00+00', 'transferencia', 'R3', false);
SELECT is((SELECT first_paid_at FROM public.profiles WHERE id = 'f1f1f1f1-0000-0000-0000-000000000002'),
  '2026-11-03 12:00+00'::timestamptz, 'an earlier-dated manual payment lowers first_paid_at');

SELECT is((public.register_manual_payment('f1f1f1f1-0000-0000-0000-000000000002', '2026-11', 1000, '2026-10-01 12:00+00', 'transferencia', 'R3', false))->>'deferred_reason',
  'already_posted', 'manual replay is still reported as already_posted');
SELECT is((SELECT first_paid_at FROM public.profiles WHERE id = 'f1f1f1f1-0000-0000-0000-000000000002'),
  '2026-11-03 12:00+00'::timestamptz, 'manual replay with an earlier date does not change first_paid_at');

SELECT is((SELECT first_paid_at FROM public.profiles WHERE id = 'f1f1f1f1-0000-0000-0000-000000000007'), NULL,
  'an affiliate without payments keeps first_paid_at NULL');

-- ── post_payment_movement_from_webhook (also reached by the cash and MP flows) ──
INSERT INTO public.invoices (id, entity_type, entity_id, period, net_amount, tax_amount, total_amount, status)
VALUES
  ('f1f1f1f1-0000-0000-0000-0000000000c1', 'affiliate', 'f1f1f1f1-0000-0000-0000-000000000003', '2026-12', 1000, 0, 1000, 'issued'),
  ('f1f1f1f1-0000-0000-0000-0000000000c2', 'affiliate', 'f1f1f1f1-0000-0000-0000-000000000003', '2027-01', 1000, 0, 1000, 'issued'),
  ('f1f1f1f1-0000-0000-0000-0000000000c3', 'affiliate', 'f1f1f1f1-0000-0000-0000-000000000003', '2026-11', 1000, 0, 1000, 'issued'),
  ('f1f1f1f1-0000-0000-0000-0000000000c6', 'affiliate', 'f1f1f1f1-0000-0000-0000-000000000006', '2026-12', 1000, 0, 1000, 'issued');

SELECT set_config('request.jwt.claims', '{"role":"service_role"}', true);

SELECT public.post_payment_movement_from_webhook('f1f1f1f1-0000-0000-0000-0000000000c1', 'affiliate', 'f1f1f1f1-0000-0000-0000-000000000003',
  1000, 'payment:mercadopago:fpa-1', 'mercadopago', '2026-12-10 10:00+00');
SELECT is((SELECT first_paid_at FROM public.profiles WHERE id = 'f1f1f1f1-0000-0000-0000-000000000003'),
  '2026-12-10 10:00+00'::timestamptz, 'webhook payment sets first_paid_at to p_occurred_at');

SELECT is((SELECT posted FROM public.post_payment_movement_from_webhook('f1f1f1f1-0000-0000-0000-0000000000c1', 'affiliate', 'f1f1f1f1-0000-0000-0000-000000000003',
  1000, 'payment:mercadopago:fpa-1', 'mercadopago', '2026-01-01 00:00+00')), false, 'webhook replay is reported as not posted');
SELECT is((SELECT first_paid_at FROM public.profiles WHERE id = 'f1f1f1f1-0000-0000-0000-000000000003'),
  '2026-12-10 10:00+00'::timestamptz, 'webhook replay (earlier date) does not change first_paid_at');

SELECT public.post_payment_movement_from_webhook('f1f1f1f1-0000-0000-0000-0000000000c2', 'affiliate', 'f1f1f1f1-0000-0000-0000-000000000003',
  1000, 'payment:mercadopago:fpa-2', 'mercadopago', '2027-01-10 10:00+00');
SELECT is((SELECT first_paid_at FROM public.profiles WHERE id = 'f1f1f1f1-0000-0000-0000-000000000003'),
  '2026-12-10 10:00+00'::timestamptz, 'a later webhook payment does not overwrite first_paid_at');

SELECT public.post_payment_movement_from_webhook('f1f1f1f1-0000-0000-0000-0000000000c3', 'affiliate', 'f1f1f1f1-0000-0000-0000-000000000003',
  1000, 'payment:mercadopago:fpa-3', 'mercadopago', '2026-11-20 10:00+00');
SELECT is((SELECT first_paid_at FROM public.profiles WHERE id = 'f1f1f1f1-0000-0000-0000-000000000003'),
  '2026-11-20 10:00+00'::timestamptz, 'an earlier-dated webhook payment lowers first_paid_at');

SELECT public.post_payment_movement_from_webhook('f1f1f1f1-0000-0000-0000-0000000000c6', 'affiliate', 'f1f1f1f1-0000-0000-0000-000000000006',
  1000, 'payment:mercadopago:fpa-6', 'mercadopago', NULL);
SELECT ok((SELECT first_paid_at FROM public.profiles WHERE id = 'f1f1f1f1-0000-0000-0000-000000000006') BETWEEN now() - interval '1 minute' AND now() + interval '1 minute',
  'webhook payment without p_occurred_at falls back to now()');

-- ── post_payment_movement (Conciliar Pago: no date is supplied, posting time is used) ──
INSERT INTO public.invoices (id, entity_type, entity_id, period, net_amount, tax_amount, total_amount, status)
VALUES ('f1f1f1f1-0000-0000-0000-0000000000c4', 'affiliate', 'f1f1f1f1-0000-0000-0000-000000000004', '2026-12', 1000, 0, 1000, 'issued');
SELECT set_config('request.jwt.claims', '{"sub":"f1f1f1f1-0000-0000-0000-000000000001","role":"authenticated"}', true);
SELECT public.post_payment_movement('f1f1f1f1-0000-0000-0000-0000000000c4', 'affiliate', 'f1f1f1f1-0000-0000-0000-000000000004', 1000, 'payment:manual:fpa-4', NULL);
SELECT ok((SELECT first_paid_at FROM public.profiles WHERE id = 'f1f1f1f1-0000-0000-0000-000000000004') BETWEEN now() - interval '1 minute' AND now() + interval '1 minute',
  'Conciliar Pago sets first_paid_at (posting time, the RPC has no date)');
UPDATE public.profiles SET first_paid_at = '2020-01-01 00:00+00' WHERE id = 'f1f1f1f1-0000-0000-0000-000000000004';
SELECT public.post_payment_movement('f1f1f1f1-0000-0000-0000-0000000000c4', 'affiliate', 'f1f1f1f1-0000-0000-0000-000000000004', 1000, 'payment:manual:fpa-4', NULL);
SELECT is((SELECT first_paid_at FROM public.profiles WHERE id = 'f1f1f1f1-0000-0000-0000-000000000004'),
  '2020-01-01 00:00+00'::timestamptz, 'Conciliar Pago replay does not change first_paid_at');

-- ── post_adhesion_checkout_payment (sign-up Checkout Pro) ───────────────────
INSERT INTO public.adhesion_requests
  (id, titular_name, titular_dni, titular_birth_date, titular_address, titular_locality,
   titular_neighborhood, titular_email, titular_phone, titular_civil_status, payment_method, signature_base64,
   status, approved_profile_id, payment_status, mp_payment_id, mp_paid_amount, paid_at)
VALUES
  ('f1f1f1f1-0000-0000-0000-0000000000d5', 'Fpa Titular', '41000005', '1980-01-01', 'Calle 1', 'Loc',
   'Barrio', 'fpa5@example.com', '1155551234', 'single', 'cash', 'sig',
   'approved', 'f1f1f1f1-0000-0000-0000-000000000005', 'approved', 'mp-fpa-5', 1000, '2026-09-20T12:00:00Z');
SELECT set_config('request.jwt.claims', '{"role":"service_role"}', true);
SELECT is((public.post_adhesion_checkout_payment('f1f1f1f1-0000-0000-0000-0000000000d5'))->>'posted', 'true', 'checkout payment posted');
SELECT is((SELECT first_paid_at FROM public.profiles WHERE id = 'f1f1f1f1-0000-0000-0000-000000000005'),
  '2026-09-20T12:00:00Z'::timestamptz, 'checkout payment sets first_paid_at to the request paid_at');
SELECT is((public.post_adhesion_checkout_payment('f1f1f1f1-0000-0000-0000-0000000000d5'))->>'reason', 'already_posted', 'checkout replay is a no-op');
SELECT is((SELECT first_paid_at FROM public.profiles WHERE id = 'f1f1f1f1-0000-0000-0000-000000000005'),
  '2026-09-20T12:00:00Z'::timestamptz, 'checkout replay does not change first_paid_at');

-- ── Guard: first_paid_at is privileged like plan_status (patient self-update rejected) ──
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"f1f1f1f1-0000-0000-0000-000000000005","role":"authenticated"}', true);
SELECT throws_ok($$UPDATE public.profiles SET first_paid_at = '2000-01-01 00:00+00' WHERE id = 'f1f1f1f1-0000-0000-0000-000000000005'$$,
  '42501', NULL, 'a patient cannot edit its own first_paid_at');
SELECT throws_ok($$UPDATE public.profiles SET first_paid_at = NULL WHERE id = 'f1f1f1f1-0000-0000-0000-000000000005'$$,
  '42501', NULL, 'a patient cannot clear its own first_paid_at');
SELECT lives_ok($$UPDATE public.profiles SET first_paid_at = first_paid_at WHERE id = 'f1f1f1f1-0000-0000-0000-000000000005'$$,
  'a patient update that leaves first_paid_at unchanged is not rejected');
SELECT is((SELECT first_paid_at FROM public.profiles WHERE id = 'f1f1f1f1-0000-0000-0000-000000000005'),
  '2026-09-20T12:00:00Z'::timestamptz, 'rejected self-updates leave first_paid_at unchanged');

-- The definer RPCs still set it when invoked through an API role (admin caller).
SELECT set_config('request.jwt.claims', '{"sub":"f1f1f1f1-0000-0000-0000-000000000001","role":"authenticated"}', true);
SELECT public.register_manual_payment('f1f1f1f1-0000-0000-0000-000000000007', '2026-12', 1000, '2026-12-07 09:00+00', 'transferencia', 'R7', false);
SELECT is((SELECT first_paid_at FROM public.profiles WHERE id = 'f1f1f1f1-0000-0000-0000-000000000007'),
  '2026-12-07 09:00+00'::timestamptz, 'register_manual_payment still sets first_paid_at under the authenticated role');
RESET ROLE;

SELECT * FROM finish();
ROLLBACK;
