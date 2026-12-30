-- pgTAP tests for register_manual_payment (odd/tasks/manual-transfer-payment.md, T1/T2, S2-S6).
-- Self-contained: BEGIN ... ROLLBACK. Calls run as the owner role with the
-- caller's JWT claims set (the function is SECURITY DEFINER and is_admin()
-- reads auth.uid() from the claims); never as anon (crashes local Postgres).
--
-- Fixture UUID registry (prefix d7d7d7d7-0000-0000-0000-):
--   ...0001 admin            ...0002 plain patient (non-admin caller, also owns a paid invoice)
--   ...0011 renewal, window paid_through 2026-12-01, last_extended_period 2026-11
--   ...0012 first month, window already open (period_start 2026-12-01), never extended
--   ...0013 pending cancellation
--   ...0014 no coverage window, has plan (transfer-only affiliate: window opened on extend)
--   ...0015 window already extended for 2026-12 by another invoice
--   ...0016 invoice issued by the cycle (1000), partially paid by transfer
--   ...0017 no coverage window and no plan
--   ...0018 no coverage window, has plan, paid with extend=false
--   ...00a1 plan

BEGIN;
SELECT no_plan();

INSERT INTO auth.users (instance_id, id, aud, role, email, encrypted_password, email_confirmed_at, created_at, updated_at, raw_user_meta_data, raw_app_meta_data)
SELECT '00000000-0000-0000-0000-000000000000', ('d7d7d7d7-0000-0000-0000-0000000000' || lpad(n::text, 2, '0'))::uuid,
       'authenticated', 'authenticated', 'rmp-' || n || '@test.local', '', now(), now(), now(),
       ('{"full_name":"Rmp ' || n || '"}')::jsonb, '{}'::jsonb
  FROM unnest(ARRAY[1, 2, 11, 12, 13, 14, 15, 16, 17, 18]) AS n;

INSERT INTO public.plans (id, name, monthly_cost, bonified_consultations, max_family_members, paid_months, bonus_months, is_unlimited)
VALUES ('d7d7d7d7-0000-0000-0000-0000000000a1', 'Rmp Plan', 1000, 0, 4, 1, 0, true);

UPDATE public.profiles SET role = 'patient', is_active = true, plan_status = 'active',
       plan_id = 'd7d7d7d7-0000-0000-0000-0000000000a1'
 WHERE id::text LIKE 'd7d7d7d7-%';
UPDATE public.profiles SET plan_id = NULL WHERE id = 'd7d7d7d7-0000-0000-0000-000000000017';
INSERT INTO public.user_roles (user_id, role) VALUES ('d7d7d7d7-0000-0000-0000-000000000001', 'admin')
ON CONFLICT (user_id) DO UPDATE SET role = 'admin';

INSERT INTO public.family_coverage_windows
  (subject_profile_id, plan_id_snapshot, period_start, paid_through, granted_quota, is_unlimited,
   paid_months_snapshot, bonus_months_snapshot, monthly_cost_snapshot, last_extended_period)
VALUES
  ('d7d7d7d7-0000-0000-0000-000000000011', 'd7d7d7d7-0000-0000-0000-0000000000a1', '2026-11-01 00:00+00', '2026-12-01 00:00+00', NULL, true, 1, 0, 1000, '2026-11'),
  ('d7d7d7d7-0000-0000-0000-000000000012', 'd7d7d7d7-0000-0000-0000-0000000000a1', '2026-12-01 00:00+00', '2026-12-01 00:00+00', NULL, true, 0, 0, 1000, NULL),
  ('d7d7d7d7-0000-0000-0000-000000000013', 'd7d7d7d7-0000-0000-0000-0000000000a1', '2026-11-01 00:00+00', '2026-12-01 00:00+00', NULL, true, 1, 0, 1000, '2026-11'),
  ('d7d7d7d7-0000-0000-0000-000000000015', 'd7d7d7d7-0000-0000-0000-0000000000a1', '2026-11-01 00:00+00', '2027-01-01 00:00+00', NULL, true, 2, 0, 1000, '2026-12'),
  ('d7d7d7d7-0000-0000-0000-000000000016', 'd7d7d7d7-0000-0000-0000-0000000000a1', '2026-11-01 00:00+00', '2026-12-01 00:00+00', NULL, true, 1, 0, 1000, '2026-11');

INSERT INTO public.affiliate_cancellations (profile_id, titular_id, effective_at)
VALUES ('d7d7d7d7-0000-0000-0000-000000000013', 'd7d7d7d7-0000-0000-0000-000000000013', '2026-12-01 00:00+00');

-- 16: invoice 2026-12 already issued by the monthly cycle for 1000.
INSERT INTO public.invoices (id, entity_type, entity_id, period, net_amount, tax_amount, total_amount, status)
VALUES ('d7d7d7d7-0000-0000-0000-0000000000c1', 'affiliate', 'd7d7d7d7-0000-0000-0000-000000000016', '2026-12', 1000, 0, 1000, 'issued');
INSERT INTO public.affiliate_account_movements (entity_type, entity_id, type, amount, external_ref, invoice_id)
VALUES ('affiliate', 'd7d7d7d7-0000-0000-0000-000000000016', 'charge', 1000,
        'charge:affiliate:d7d7d7d7-0000-0000-0000-000000000016:2026-12', 'd7d7d7d7-0000-0000-0000-0000000000c1');

-- 2: period already settled through another route.
INSERT INTO public.invoices (entity_type, entity_id, period, net_amount, tax_amount, total_amount, status)
VALUES ('affiliate', 'd7d7d7d7-0000-0000-0000-000000000002', '2026-12', 1000, 0, 1000, 'paid');

-- ── Privileges (S2: admin-only; never call as anon) ─────────────────────────
SELECT is(has_function_privilege('anon', 'public.register_manual_payment(uuid,text,numeric,timestamptz,text,text,boolean)', 'EXECUTE'),
  false, 'anon cannot execute register_manual_payment');
SELECT is(has_function_privilege('authenticated', 'public.register_manual_payment(uuid,text,numeric,timestamptz,text,text,boolean)', 'EXECUTE'),
  true, 'authenticated can execute (is_admin gate inside)');

-- ── Non-admin caller is rejected and the ledger stays unchanged ─────────────
SELECT set_config('request.jwt.claims', '{"sub":"d7d7d7d7-0000-0000-0000-000000000002","role":"authenticated"}', true);
SELECT throws_ok(
  $$SELECT public.register_manual_payment('d7d7d7d7-0000-0000-0000-000000000011', '2026-12', 1000, '2026-12-05 15:00+00', 'transferencia', 'REF-1', false)$$,
  'Acceso denegado: Solo administradores pueden registrar pagos manuales.',
  'non-admin is rejected');
SELECT is((SELECT count(*)::int FROM public.affiliate_account_movements WHERE entity_id = 'd7d7d7d7-0000-0000-0000-000000000011'), 0, 'non-admin call leaves no movement');
SELECT is((SELECT count(*)::int FROM public.invoices WHERE entity_id = 'd7d7d7d7-0000-0000-0000-000000000011'), 0, 'non-admin call leaves no invoice');

-- ── Admin: validation rejects without touching the ledger ───────────────────
SELECT set_config('request.jwt.claims', '{"sub":"d7d7d7d7-0000-0000-0000-000000000001","role":"authenticated"}', true);
SELECT throws_ok(
  $$SELECT public.register_manual_payment('d7d7d7d7-0000-0000-0000-000000000011', '2026-13', 1000, '2026-12-05 15:00+00', 'transferencia', NULL, false)$$,
  'Periodo invalido: se esperaba formato YYYY-MM (recibido: 2026-13)', 'month 13 rejected');
SELECT throws_ok(
  $$SELECT public.register_manual_payment('d7d7d7d7-0000-0000-0000-000000000011', '2026-1', 1000, '2026-12-05 15:00+00', 'transferencia', NULL, false)$$,
  'Periodo invalido: se esperaba formato YYYY-MM (recibido: 2026-1)', 'short period rejected');
SELECT throws_ok(
  $$SELECT public.register_manual_payment('d7d7d7d7-0000-0000-0000-000000000011', NULL, 1000, '2026-12-05 15:00+00', 'transferencia', NULL, false)$$,
  'Periodo invalido: se esperaba formato YYYY-MM (recibido: <nulo>)', 'null period rejected');
SELECT throws_ok(
  $$SELECT public.register_manual_payment('d7d7d7d7-0000-0000-0000-000000000011', '2026-12', 0, '2026-12-05 15:00+00', 'transferencia', NULL, false)$$,
  'El monto debe ser mayor a cero (recibido: 0)', 'zero amount rejected');
SELECT throws_ok(
  $$SELECT public.register_manual_payment('d7d7d7d7-0000-0000-0000-000000000011', '2026-12', -5, '2026-12-05 15:00+00', 'transferencia', NULL, false)$$,
  'El monto debe ser mayor a cero (recibido: -5)', 'negative amount rejected');
SELECT throws_ok(
  $$SELECT public.register_manual_payment('d7d7d7d7-0000-0000-0000-000000000011', '2026-12', NULL, '2026-12-05 15:00+00', 'transferencia', NULL, false)$$,
  'El monto debe ser mayor a cero (recibido: <nulo>)', 'null amount rejected');
SELECT throws_ok(
  $$SELECT public.register_manual_payment('d7d7d7d7-0000-0000-0000-0000000000ff', '2026-12', 1000, '2026-12-05 15:00+00', 'transferencia', NULL, false)$$,
  'Afiliado d7d7d7d7-0000-0000-0000-0000000000ff no encontrado', 'unknown affiliate rejected');
SELECT is((SELECT count(*)::int FROM public.affiliate_account_movements WHERE entity_id = 'd7d7d7d7-0000-0000-0000-000000000011'), 0, 'rejected input leaves no movement');
SELECT is((SELECT count(*)::int FROM public.invoices WHERE entity_id = 'd7d7d7d7-0000-0000-0000-000000000011'), 0, 'rejected input leaves no invoice');

-- ── Cancellation refusal (S5) ───────────────────────────────────────────────
SELECT throws_ok(
  $$SELECT public.register_manual_payment('d7d7d7d7-0000-0000-0000-000000000013', '2026-12', 1000, '2026-12-05 15:00+00', 'transferencia', 'REF-C', true)$$,
  'El afiliado d7d7d7d7-0000-0000-0000-000000000013 tiene una baja pendiente; no se puede registrar el pago.',
  'pending cancellation is refused');
SELECT is((SELECT count(*)::int FROM public.affiliate_account_movements WHERE entity_id = 'd7d7d7d7-0000-0000-0000-000000000013'), 0, 'refusal leaves no movement');
SELECT is((SELECT count(*)::int FROM public.invoices WHERE entity_id = 'd7d7d7d7-0000-0000-0000-000000000013'), 0, 'refusal leaves no invoice');
SELECT is((SELECT paid_months_snapshot FROM public.family_coverage_windows WHERE subject_profile_id = 'd7d7d7d7-0000-0000-0000-000000000013'), 1, 'refusal leaves the window untouched');

-- ── Already-settled period is refused (the ref is per period) ───────────────
SELECT throws_ok(
  $$SELECT public.register_manual_payment('d7d7d7d7-0000-0000-0000-000000000002', '2026-12', 1000, '2026-12-05 15:00+00', 'transferencia', NULL, false)$$,
  'La factura del periodo 2026-12 del afiliado d7d7d7d7-0000-0000-0000-000000000002 ya esta paga; no se registra otro pago.',
  'already paid invoice is refused');
SELECT is((SELECT count(*)::int FROM public.affiliate_account_movements WHERE entity_id = 'd7d7d7d7-0000-0000-0000-000000000002'), 0, 'already-paid refusal leaves no movement');

-- ── Happy path, renewal with coverage extension (S3, S4, S6) ────────────────
CREATE TEMP TABLE rmp_result AS
SELECT public.register_manual_payment('d7d7d7d7-0000-0000-0000-000000000011', '2026-12', 1000, '2026-12-05 15:00+00', 'transferencia', 'BANK-123', true) AS j;

SELECT is((SELECT (j ->> 'posted')::boolean FROM rmp_result), true, 'happy path: posted');
SELECT is((SELECT j ->> 'invoice_status' FROM rmp_result), 'paid', 'happy path: invoice paid');
SELECT is((SELECT (j ->> 'coverage_extended')::boolean FROM rmp_result), true, 'happy path: coverage extended');
SELECT is((SELECT jsonb_typeof(j -> 'deferred_reason') FROM rmp_result), 'null', 'happy path: no deferred reason');
SELECT results_eq(
  $$SELECT period, net_amount, total_amount, status FROM public.invoices
     WHERE entity_type = 'affiliate' AND entity_id = 'd7d7d7d7-0000-0000-0000-000000000011'$$,
  $$VALUES ('2026-12'::text, 1000.00::numeric(12,2), 1000.00::numeric(12,2), 'paid'::text)$$,
  'one period invoice, paid');
SELECT results_eq(
  $$SELECT type, amount, external_ref FROM public.affiliate_account_movements
     WHERE entity_id = 'd7d7d7d7-0000-0000-0000-000000000011' ORDER BY type$$,
  $$VALUES ('charge'::text, 1000.00::numeric(12,2), 'charge:affiliate:d7d7d7d7-0000-0000-0000-000000000011:2026-12'::text),
           ('payment'::text, 1000.00::numeric(12,2), 'payment:transfer:d7d7d7d7-0000-0000-0000-000000000011:2026-12'::text)$$,
  'charge + payment movements with the documented external_refs');
SELECT results_eq(
  $$SELECT source, paid_at, bank_reference,
           invoice_id = (SELECT (j ->> 'invoice_id')::uuid FROM rmp_result),
           id = (SELECT (j ->> 'movement_id')::uuid FROM rmp_result)
      FROM public.affiliate_account_movements
     WHERE entity_id = 'd7d7d7d7-0000-0000-0000-000000000011' AND type = 'payment'$$,
  $$VALUES ('transferencia'::text, '2026-12-05 15:00+00'::timestamptz, 'BANK-123'::text, true, true)$$,
  'payment keeps method, transfer date (not posting time), bank reference and links to the returned ids');
SELECT is((SELECT created_by FROM public.affiliate_account_movements WHERE entity_id = 'd7d7d7d7-0000-0000-0000-000000000011' AND type = 'payment'),
  'd7d7d7d7-0000-0000-0000-000000000001'::uuid, 'payment records the admin as created_by');
SELECT is((SELECT receipt_number IS NOT NULL FROM public.affiliate_account_movements WHERE entity_id = 'd7d7d7d7-0000-0000-0000-000000000011' AND type = 'payment'),
  true, 'payment gets a correlative receipt number');
SELECT is((SELECT balance FROM public.affiliate_account_balances WHERE entity_id = 'd7d7d7d7-0000-0000-0000-000000000011'), 0.00::numeric, 'balance is zero after charge + payment');
SELECT results_eq(
  $$SELECT paid_months_snapshot, paid_through, last_extended_period FROM public.family_coverage_windows
     WHERE subject_profile_id = 'd7d7d7d7-0000-0000-0000-000000000011'$$,
  $$VALUES (2, '2027-01-01 00:00+00'::timestamptz, '2026-12'::text)$$,
  'window extended one month and last_extended_period recorded');

-- ── Idempotent replay: no second posting, no second extension ───────────────
CREATE TEMP TABLE rmp_replay AS
SELECT public.register_manual_payment('d7d7d7d7-0000-0000-0000-000000000011', '2026-12', 1000, '2026-12-05 15:00+00', 'transferencia', 'BANK-123', true) AS j;
SELECT is((SELECT (j ->> 'posted')::boolean FROM rmp_replay), false, 'replay: not posted again');
SELECT is((SELECT j ->> 'movement_id' FROM rmp_replay), (SELECT j ->> 'movement_id' FROM rmp_result), 'replay: returns the original movement');
SELECT is((SELECT (j ->> 'coverage_extended')::boolean FROM rmp_replay), false, 'replay: coverage not extended again');
SELECT is((SELECT count(*)::int FROM public.affiliate_account_movements WHERE entity_id = 'd7d7d7d7-0000-0000-0000-000000000011'), 2, 'replay: still 2 movements');
SELECT is((SELECT paid_months_snapshot FROM public.family_coverage_windows WHERE subject_profile_id = 'd7d7d7d7-0000-0000-0000-000000000011'), 2, 'replay: window unchanged');

-- ── First month, window already open, extend=false: not extended (S6) ───────
CREATE TEMP TABLE rmp_first AS
SELECT public.register_manual_payment('d7d7d7d7-0000-0000-0000-000000000012', '2026-12', 1000, '2026-12-03 10:00+00', NULL, NULL, false) AS j;
SELECT is((SELECT (j ->> 'posted')::boolean FROM rmp_first), true, 'first month: posted');
SELECT is((SELECT (j ->> 'coverage_extended')::boolean FROM rmp_first), false, 'first month: coverage not extended when not asked');
SELECT results_eq(
  $$SELECT paid_months_snapshot, paid_through, last_extended_period FROM public.family_coverage_windows
     WHERE subject_profile_id = 'd7d7d7d7-0000-0000-0000-000000000012'$$,
  $$VALUES (0, '2026-12-01 00:00+00'::timestamptz, NULL::text)$$,
  'first month: window untouched');
SELECT results_eq(
  $$SELECT source, bank_reference FROM public.affiliate_account_movements
     WHERE entity_id = 'd7d7d7d7-0000-0000-0000-000000000012' AND type = 'payment'$$,
  $$VALUES ('transferencia'::text, NULL::text)$$,
  'default method is transferencia, reference optional');

-- ── extend=true guards (S6) ─────────────────────────────────────────────────
SELECT is(public.register_manual_payment('d7d7d7d7-0000-0000-0000-000000000017', '2026-12', 1000, '2026-12-03 10:00+00', 'transferencia', NULL, true) ->> 'deferred_reason',
  'no_window', 'extend requested without a window and without a plan: deferred no_window');
SELECT is((SELECT count(*)::int FROM public.affiliate_account_movements WHERE entity_id = 'd7d7d7d7-0000-0000-0000-000000000017' AND type = 'payment'), 1, 'no_window: payment still posted');
SELECT is((SELECT count(*)::int FROM public.family_coverage_windows WHERE subject_profile_id = 'd7d7d7d7-0000-0000-0000-000000000017'), 0, 'no plan: no window invented');

-- ── No window + plan + extend: the window is opened and extended (L9) ───────
CREATE TEMP TABLE rmp_open AS
SELECT public.register_manual_payment('d7d7d7d7-0000-0000-0000-000000000014', '2026-11', 1000, '2026-11-20 15:00+00', 'transferencia', 'T-NOV', true) AS j;
SELECT is((SELECT (j ->> 'coverage_extended')::boolean FROM rmp_open), true, 'no window: coverage_extended true');
SELECT is((SELECT jsonb_typeof(j -> 'deferred_reason') FROM rmp_open), 'null', 'no window: no deferred reason');
SELECT is((SELECT (j ->> 'posted')::boolean FROM rmp_open), true, 'no window: payment posted');
SELECT is((SELECT count(*)::int FROM public.family_coverage_windows WHERE subject_profile_id = 'd7d7d7d7-0000-0000-0000-000000000014'), 1, 'no window: exactly one window opened');
SELECT results_eq(
  $$SELECT period_start, paid_through, paid_months_snapshot, bonus_months_snapshot, monthly_cost_snapshot,
           plan_id_snapshot, is_unlimited, last_extended_period, created_by
      FROM public.family_coverage_windows WHERE subject_profile_id = 'd7d7d7d7-0000-0000-0000-000000000014'$$,
  $$VALUES ('2026-11-20 15:00+00'::timestamptz, '2026-12-20 15:00+00'::timestamptz, 1, 0, 1000.00::numeric,
            'd7d7d7d7-0000-0000-0000-0000000000a1'::uuid, true, '2026-11'::text, 'd7d7d7d7-0000-0000-0000-000000000001'::uuid)$$,
  'opened window anchored at paid_at, extended one month, snapshots from the profile plan');

CREATE TEMP TABLE rmp_open2 AS
SELECT public.register_manual_payment('d7d7d7d7-0000-0000-0000-000000000014', '2026-12', 1000, '2026-12-18 10:00+00', 'transferencia', 'T-DIC', true) AS j;
SELECT is((SELECT (j ->> 'coverage_extended')::boolean FROM rmp_open2), true, 'second period: extended again');
SELECT results_eq(
  $$SELECT count(*)::int, max(paid_months_snapshot), max(paid_through), max(last_extended_period)
      FROM public.family_coverage_windows WHERE subject_profile_id = 'd7d7d7d7-0000-0000-0000-000000000014'$$,
  $$VALUES (1, 2, '2027-01-20 15:00+00'::timestamptz, '2026-12'::text)$$,
  'second period extends the same window by another month');

-- ── No window + extend=false: nothing is opened ─────────────────────────────
SELECT is(public.register_manual_payment('d7d7d7d7-0000-0000-0000-000000000018', '2026-12', 1000, '2026-12-03 10:00+00', 'transferencia', NULL, false) ->> 'coverage_extended',
  'false', 'no window, extend=false: not extended');
SELECT is((SELECT count(*)::int FROM public.family_coverage_windows WHERE subject_profile_id = 'd7d7d7d7-0000-0000-0000-000000000018'), 0, 'no window, extend=false: no window created');
SELECT is((SELECT count(*)::int FROM public.affiliate_account_movements WHERE entity_id = 'd7d7d7d7-0000-0000-0000-000000000018' AND type = 'payment'), 1, 'no window, extend=false: payment still posted');

SELECT is(public.register_manual_payment('d7d7d7d7-0000-0000-0000-000000000015', '2026-12', 1000, '2026-12-03 10:00+00', 'transferencia', NULL, true) ->> 'deferred_reason',
  'period_already_extended', 'last_extended_period guard defers a second extension for the period');
SELECT is((SELECT paid_months_snapshot FROM public.family_coverage_windows WHERE subject_profile_id = 'd7d7d7d7-0000-0000-0000-000000000015'), 2, 'guard: window unchanged');

-- ── Partial payment against a cycle-issued invoice: posted, invoice stays issued, no extension ──
CREATE TEMP TABLE rmp_partial AS
SELECT public.register_manual_payment('d7d7d7d7-0000-0000-0000-000000000016', '2026-12', 400, '2026-12-03 10:00+00', 'transferencia', 'P1', true) AS j;
SELECT is((SELECT j ->> 'invoice_status' FROM rmp_partial), 'issued', 'partial: invoice stays issued');
SELECT is((SELECT j ->> 'deferred_reason' FROM rmp_partial), 'partial_payment', 'partial: coverage deferred');
SELECT is((SELECT j ->> 'invoice_id' FROM rmp_partial), 'd7d7d7d7-0000-0000-0000-0000000000c1', 'partial: reuses the cycle invoice');
SELECT is((SELECT count(*)::int FROM public.affiliate_account_movements WHERE entity_id = 'd7d7d7d7-0000-0000-0000-000000000016' AND type = 'charge'), 1, 'partial: charge not duplicated');
SELECT is((SELECT balance FROM public.affiliate_account_balances WHERE entity_id = 'd7d7d7d7-0000-0000-0000-000000000016'), 600.00::numeric, 'partial: balance is the unpaid remainder');
SELECT is((SELECT paid_months_snapshot FROM public.family_coverage_windows WHERE subject_profile_id = 'd7d7d7d7-0000-0000-0000-000000000016'), 1, 'partial: window untouched');

SELECT * FROM finish();
ROLLBACK;
