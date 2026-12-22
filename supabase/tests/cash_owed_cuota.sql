-- pgTAP tests for 20261127010000_cash_owed_cuota.sql
-- (odd/tasks/cash-payment-without-invoice.md, T1; S2, S3, S6). Self-contained: BEGIN ... ROLLBACK.
--
-- Fixture UUID registry:
--   a0..01 plan monthly 45000 (paid 1, bonus 0)    a0..02 plan 45000 (paid 1, bonus 1)
--   a0..03 plan prepaid_6 (paid_months 6)
--   d1..01 issued invoices win (2 issued: 2026-09 / 2026-10) + window
--   d1..02 window paid month, no invoice (start 2026-10)
--   d1..03 bonus month        d1..04 expired window (start 2026-01)
--   d1..05 paid invoice + extended window (skips to next period)
--   d1..06 extended window without invoice (last_extended_period)
--   d1..07 nothing unpaid     d1..08 no plan      d1..09 no window
--   d1..10 cancellation row   d1..11 plan_status cancelled   d1..12 suspended
--   d1..13 active debit       d1..14 payment_failed debit    d1..15 cancelled (terminal) debit -> owed
--   d1..16 block plan         d1..17 paid invoice only (window paid 2, no last_extended_period)
--   d1..18 agreement-linked   d9..99 unknown profile

BEGIN;
SELECT no_plan();

-- ── Grants ──────────────────────────────────────────────────────────────────
SELECT ok(NOT has_function_privilege('anon', 'public.cash_owed_cuota(uuid,timestamptz)', 'EXECUTE'), 'anon has NO EXECUTE');
SELECT ok(NOT has_function_privilege('authenticated', 'public.cash_owed_cuota(uuid,timestamptz)', 'EXECUTE'), 'authenticated has NO EXECUTE');
SELECT ok(has_function_privilege('service_role', 'public.cash_owed_cuota(uuid,timestamptz)', 'EXECUTE'), 'service_role HAS EXECUTE');

-- ── Fixtures (owner role) ───────────────────────────────────────────────────
INSERT INTO auth.users (instance_id, id, aud, role, email, encrypted_password, email_confirmed_at, created_at, updated_at)
SELECT '00000000-0000-0000-0000-000000000000', ('d1d1d1d1-0000-0000-0000-0000000000' || lpad(n::text, 2, '0'))::uuid,
       'authenticated', 'authenticated', 'cash-owed-' || n || '@test.local', '', now(), now(), now()
  FROM generate_series(1, 18) n;

INSERT INTO public.plans (id, name, monthly_cost, bonified_consultations, max_family_members, paid_months, bonus_months, is_unlimited)
VALUES
  ('a0a0a0a0-0000-0000-0000-000000000001', 'Owed Plan 1', 45000.00, 4, 0, 1, 0, false),
  ('a0a0a0a0-0000-0000-0000-000000000002', 'Owed Plan 2', 45000.00, 4, 0, 1, 1, false),
  ('a0a0a0a0-0000-0000-0000-000000000003', 'Owed Plan 3', 40000.00, 4, 0, 6, 1, false);

INSERT INTO public.agreements (id, name) VALUES ('a9a9a9a9-0000-0000-0000-000000000001', 'Owed Agreement');

INSERT INTO public.profiles (id, role, full_name, plan_id)
SELECT ('d1d1d1d1-0000-0000-0000-0000000000' || lpad(n::text, 2, '0'))::uuid, 'patient', 'Owed ' || n,
       CASE WHEN n = 8 THEN NULL WHEN n = 16 THEN 'a0a0a0a0-0000-0000-0000-000000000003'::uuid
            WHEN n IN (3) THEN 'a0a0a0a0-0000-0000-0000-000000000002'::uuid
            ELSE 'a0a0a0a0-0000-0000-0000-000000000001'::uuid END
  FROM generate_series(1, 18) n
ON CONFLICT (id) DO UPDATE SET plan_id = EXCLUDED.plan_id, full_name = EXCLUDED.full_name;

UPDATE public.profiles SET plan_status = 'cancelled' WHERE id = 'd1d1d1d1-0000-0000-0000-000000000011';
UPDATE public.profiles SET plan_status = 'suspended' WHERE id = 'd1d1d1d1-0000-0000-0000-000000000012';
UPDATE public.profiles SET agreement_id = 'a9a9a9a9-0000-0000-0000-000000000001' WHERE id = 'd1d1d1d1-0000-0000-0000-000000000018';

INSERT INTO public.affiliate_cancellations (profile_id, titular_id, effective_at)
VALUES ('d1d1d1d1-0000-0000-0000-000000000010', 'd1d1d1d1-0000-0000-0000-000000000010', '2026-12-31T00:00:00Z');

INSERT INTO public.affiliate_payment_subscriptions (profile_id, mp_preapproval_id, status) VALUES
  ('d1d1d1d1-0000-0000-0000-000000000013', 'pre-owed-13', 'authorized'),
  ('d1d1d1d1-0000-0000-0000-000000000014', 'pre-owed-14', 'payment_failed'),
  ('d1d1d1d1-0000-0000-0000-000000000015', 'pre-owed-15', 'cancelled');

-- Windows: (profile, plan, period_start, paid, bonus, cost, last_extended_period)
CREATE OR REPLACE FUNCTION pg_temp.mk_window(p_n INT, p_plan TEXT, p_start TIMESTAMPTZ, p_paid INT, p_bonus INT, p_last TEXT)
RETURNS VOID LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO public.family_coverage_windows
    (subject_profile_id, plan_id_snapshot, period_start, paid_through, granted_quota, is_unlimited,
     paid_months_snapshot, bonus_months_snapshot, monthly_cost_snapshot, last_extended_period)
  VALUES
    (('d1d1d1d1-0000-0000-0000-0000000000' || lpad(p_n::text, 2, '0'))::uuid,
     ('a0a0a0a0-0000-0000-0000-00000000000' || p_plan)::uuid,
     p_start, p_start + make_interval(months => p_paid + p_bonus), 4, false, p_paid, p_bonus, 45000.00, p_last);
END;
$$;

CREATE OR REPLACE FUNCTION pg_temp.mk_invoice(p_n INT, p_period TEXT, p_total NUMERIC, p_status TEXT, p_id UUID DEFAULT gen_random_uuid())
RETURNS VOID LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO public.invoices (id, entity_type, entity_id, period, net_amount, tax_amount, total_amount, status)
  VALUES (p_id, 'affiliate', ('d1d1d1d1-0000-0000-0000-0000000000' || lpad(p_n::text, 2, '0'))::uuid, p_period, p_total, 0, p_total, p_status);
END;
$$;

SELECT pg_temp.mk_window(1,  '1', '2026-10-01T00:00:00Z', 1, 0, NULL);
SELECT pg_temp.mk_window(2,  '1', '2026-10-01T00:00:00Z', 1, 0, NULL);
SELECT pg_temp.mk_window(3,  '2', '2026-10-01T00:00:00Z', 1, 1, NULL);
SELECT pg_temp.mk_window(4,  '1', '2026-01-01T00:00:00Z', 1, 0, NULL);
SELECT pg_temp.mk_window(5,  '1', '2026-10-01T00:00:00Z', 2, 0, '2026-10');
SELECT pg_temp.mk_window(6,  '1', '2026-10-01T00:00:00Z', 2, 0, '2026-10');
SELECT pg_temp.mk_window(7,  '1', '2026-10-01T00:00:00Z', 1, 0, '2026-10');
SELECT pg_temp.mk_window(10, '1', '2026-10-01T00:00:00Z', 1, 0, NULL);
SELECT pg_temp.mk_window(11, '1', '2026-10-01T00:00:00Z', 1, 0, NULL);
SELECT pg_temp.mk_window(12, '1', '2026-10-01T00:00:00Z', 1, 0, NULL);
SELECT pg_temp.mk_window(13, '1', '2026-10-01T00:00:00Z', 1, 0, NULL);
SELECT pg_temp.mk_window(14, '1', '2026-10-01T00:00:00Z', 1, 0, NULL);
SELECT pg_temp.mk_window(15, '1', '2026-10-01T00:00:00Z', 1, 0, NULL);
SELECT pg_temp.mk_window(16, '3', '2026-10-01T00:00:00Z', 6, 1, NULL);
SELECT pg_temp.mk_window(17, '1', '2026-10-01T00:00:00Z', 2, 0, NULL);
SELECT pg_temp.mk_window(18, '1', '2026-10-01T00:00:00Z', 1, 0, NULL);

SELECT pg_temp.mk_invoice(1, '2026-10', 30000.00, 'issued', 'e1e1e1e1-0000-0000-0000-000000000002');
SELECT pg_temp.mk_invoice(1, '2026-09', 20000.00, 'issued', 'e1e1e1e1-0000-0000-0000-000000000001');
SELECT pg_temp.mk_invoice(3, '2026-10', 45000.00, 'paid');
SELECT pg_temp.mk_invoice(4, '2026-01', 45000.00, 'paid');
SELECT pg_temp.mk_invoice(5, '2026-10', 45000.00, 'paid');
SELECT pg_temp.mk_invoice(17, '2026-10', 45000.00, 'paid');
SELECT pg_temp.mk_invoice(14, '2026-09', 45000.00, 'issued');

CREATE TEMP TABLE before_counts AS
  SELECT (SELECT count(*) FROM public.invoices) AS inv,
         (SELECT count(*) FROM public.affiliate_account_movements) AS mov,
         (SELECT count(*) FROM public.family_coverage_windows) AS win;
GRANT ALL ON before_counts TO PUBLIC;

-- ── Authorization guard ─────────────────────────────────────────────────────
SELECT set_config('request.jwt.claims', '{"role":"authenticated"}', true);
SELECT throws_ok($$SELECT public.cash_owed_cuota('d1d1d1d1-0000-0000-0000-000000000001')$$,
  'P0001'::char(5), NULL, 'rejected by the in-body is_service_role() guard');
SELECT set_config('request.jwt.claims', '{"role":"service_role"}', true);

-- ── Issued invoice wins; the OLDEST by period ───────────────────────────────
SELECT is((public.cash_owed_cuota('d1d1d1d1-0000-0000-0000-000000000001', '2026-10-15T12:00:00Z')),
  jsonb_build_object('owed', true, 'reason', 'issued_invoice', 'period', '2026-09', 'amount', 20000.00,
                     'invoice_id', 'e1e1e1e1-0000-0000-0000-000000000001', 'source', 'invoice'),
  'oldest of several issued invoices wins (its amount and id, source invoice)');

-- ── Window-based: paid month without invoice ───────────────────────────────
SELECT is((public.cash_owed_cuota('d1d1d1d1-0000-0000-0000-000000000002', '2026-10-15T12:00:00Z')),
  jsonb_build_object('owed', true, 'reason', 'window_period', 'period', '2026-10', 'amount', 45000.00,
                     'invoice_id', NULL, 'source', 'window'),
  'window paid month, no invoice: monthly_cost_snapshot, right period, source window');
SELECT is((public.cash_owed_cuota('d1d1d1d1-0000-0000-0000-000000000002', '2026-11-20T12:00:00Z')) ->> 'reason',
  'window_period', 'p_now later: the oldest unpaid period is still owed (2026-10)');
SELECT is((public.cash_owed_cuota('d1d1d1d1-0000-0000-0000-000000000002', '2026-11-20T12:00:00Z')) ->> 'period',
  '2026-10', 'p_now later: period stays the oldest unpaid');
SELECT is((public.cash_owed_cuota('d1d1d1d1-0000-0000-0000-000000000002', '2026-09-10T12:00:00Z')) ->> 'reason',
  'expired_window', 'p_now before the window opened: expired (cycle never bills it)');
SELECT is((public.cash_owed_cuota('d1d1d1d1-0000-0000-0000-000000000002', '2026-10-31T23:30:00Z')) ->> 'period',
  '2026-10', 'p_now at the end of the month (UTC) still resolves to that month');

-- ── Bonus month, expired window, nothing unpaid ─────────────────────────────
SELECT is((public.cash_owed_cuota('d1d1d1d1-0000-0000-0000-000000000003', '2026-11-10T12:00:00Z')) ->> 'reason',
  'bonus_month', 'bonus month: nothing to pay');
SELECT is((public.cash_owed_cuota('d1d1d1d1-0000-0000-0000-000000000003', '2026-11-10T12:00:00Z')) ->> 'owed',
  'false', 'bonus month: owed false');
SELECT is((public.cash_owed_cuota('d1d1d1d1-0000-0000-0000-000000000003', '2026-12-10T12:00:00Z')) ->> 'reason',
  'expired_window', 'past the bonus month: expired');
SELECT is((public.cash_owed_cuota('d1d1d1d1-0000-0000-0000-000000000004', '2026-11-10T12:00:00Z')) ->> 'reason',
  'expired_window', 'window long expired: expired_window');
SELECT is((public.cash_owed_cuota('d1d1d1d1-0000-0000-0000-000000000007', '2026-10-20T12:00:00Z')) ->> 'reason',
  'nothing_unpaid', 'current period already covered by the extended window: nothing_unpaid');
SELECT is((public.cash_owed_cuota('d1d1d1d1-0000-0000-0000-000000000007', '2026-10-20T12:00:00Z')) ->> 'owed',
  'false', 'nothing_unpaid: owed false');

-- ── Already paid periods are skipped to the next unpaid one ────────────────
SELECT is((public.cash_owed_cuota('d1d1d1d1-0000-0000-0000-000000000005', '2026-11-10T12:00:00Z')),
  jsonb_build_object('owed', true, 'reason', 'window_period', 'period', '2026-11', 'amount', 45000.00,
                     'invoice_id', NULL, 'source', 'window'),
  'paid invoice + extended window: skips to the next period');
SELECT is((public.cash_owed_cuota('d1d1d1d1-0000-0000-0000-000000000006', '2026-11-10T12:00:00Z')) ->> 'period',
  '2026-11', 'extended window (last_extended_period) without invoice: 2026-10 skipped');
SELECT is((public.cash_owed_cuota('d1d1d1d1-0000-0000-0000-000000000017', '2026-11-10T12:00:00Z')) ->> 'period',
  '2026-11', 'paid invoice alone covers its period: next one owed');

-- ── Not payable states: owed false with a reason, never raising ────────────
SELECT is((public.cash_owed_cuota('d1d1d1d1-0000-0000-0000-000000000008', '2026-10-15T12:00:00Z')) ->> 'reason',
  'no_plan', 'no plan');
SELECT is((public.cash_owed_cuota('d1d1d1d1-0000-0000-0000-000000000009', '2026-10-15T12:00:00Z')) ->> 'reason',
  'no_window', 'plan but no window');
SELECT is((public.cash_owed_cuota('d1d1d1d1-0000-0000-0000-000000000010', '2026-10-15T12:00:00Z')) ->> 'reason',
  'cancelled_affiliate', 'affiliate_cancellations row');
SELECT is((public.cash_owed_cuota('d1d1d1d1-0000-0000-0000-000000000011', '2026-10-15T12:00:00Z')) ->> 'reason',
  'cancelled_affiliate', 'plan_status cancelled');
SELECT is((public.cash_owed_cuota('d1d1d1d1-0000-0000-0000-000000000012', '2026-10-15T12:00:00Z')) ->> 'reason',
  'suspended', 'suspended');
SELECT is((public.cash_owed_cuota('d1d1d1d1-0000-0000-0000-000000000013', '2026-10-15T12:00:00Z')) ->> 'reason',
  'active_debit', 'authorized debit');
SELECT is((public.cash_owed_cuota('d1d1d1d1-0000-0000-0000-000000000014', '2026-10-15T12:00:00Z')) ->> 'reason',
  'active_debit', 'payment_failed debit (even with an issued invoice)');
SELECT is((public.cash_owed_cuota('d1d1d1d1-0000-0000-0000-000000000015', '2026-10-15T12:00:00Z')) ->> 'owed',
  'true', 'a cancelled (terminal) subscription is not an active debit');
SELECT is((public.cash_owed_cuota('d1d1d1d1-0000-0000-0000-000000000016', '2026-10-15T12:00:00Z')) ->> 'reason',
  'block_plan_unsupported', 'block (prepaid) plan');
SELECT is((public.cash_owed_cuota('d1d1d1d1-0000-0000-0000-000000000018', '2026-10-15T12:00:00Z')) ->> 'reason',
  'agreement_affiliate', 'agreement-linked profile is not billed by the direct cycle');
SELECT is((public.cash_owed_cuota('d9d9d9d9-0000-0000-0000-000000000099', '2026-10-15T12:00:00Z')) ->> 'reason',
  'no_profile', 'unknown profile');
SELECT is((public.cash_owed_cuota(NULL, '2026-10-15T12:00:00Z')) ->> 'reason',
  'no_profile', 'NULL profile');
SELECT is((public.cash_owed_cuota('d1d1d1d1-0000-0000-0000-000000000008', '2026-10-15T12:00:00Z')) -> 'amount',
  'null'::jsonb, 'owed false: amount null');

-- ── Read-only ───────────────────────────────────────────────────────────────
SELECT is((SELECT (SELECT count(*) FROM public.invoices) - inv FROM before_counts), 0::bigint, 'wrote no invoices');
SELECT is((SELECT (SELECT count(*) FROM public.affiliate_account_movements) - mov FROM before_counts), 0::bigint, 'wrote no movements');
SELECT is((SELECT (SELECT count(*) FROM public.family_coverage_windows) - win FROM before_counts), 0::bigint, 'wrote no windows');
SELECT is((SELECT paid_months_snapshot FROM public.family_coverage_windows WHERE subject_profile_id = 'd1d1d1d1-0000-0000-0000-000000000002'),
  1, 'window untouched');

SELECT * FROM finish();
ROLLBACK;
