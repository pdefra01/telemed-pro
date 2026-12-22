-- pgTAP tests for 20261127030000_cash_link_period_notifications.sql
-- (odd/tasks/cash-payment-without-invoice.md, T4; S1, S4, S6). Self-contained: BEGIN ... ROLLBACK.
--
-- Fixture UUID registry (profiles d1..NN, auth users + patient profiles):
--   d1..01 owes 2026-11            d1..02 active debit        d1..03 cancelled (plan_status)
--   d1..04 bonus month in 2026-11  d1..05 no plan             d1..06 owes, already SENT for 2026-11
--   d1..07 owes, FAILED row        d1..08 owes, fresh SENDING row   d1..09 owes, STALE sending row
--   d1..10 owes, SKIPPED row       d1..11 issued invoice 2026-11 with a LEGACY invoice-keyed sent row
--   d1..12 suspended               d1..13 window opens NEXT month   d1..14 window opens THIS month
--   d1..15 payment_failed debit    d1..16 cancellation row          d1..17 claim/finish scratch (no window)
--   a0..01 plan monthly 45000 (1 paid, 0 bonus)   a0..02 plan 45000 (1 paid, 1 bonus)
--   e1..11 invoice of profile 11
-- Other profiles that may exist in the local DB are ignored: assertions filter on this registry.

BEGIN;
SELECT no_plan();

-- ── Grants ──────────────────────────────────────────────────────────────────
SELECT ok(NOT has_function_privilege('anon', 'public.claim_cash_link_period_notification(uuid,text)', 'EXECUTE'), 'claim: anon has NO EXECUTE');
SELECT ok(NOT has_function_privilege('authenticated', 'public.claim_cash_link_period_notification(uuid,text)', 'EXECUTE'), 'claim: authenticated has NO EXECUTE');
SELECT ok(has_function_privilege('service_role', 'public.claim_cash_link_period_notification(uuid,text)', 'EXECUTE'), 'claim: service_role HAS EXECUTE');
SELECT ok(NOT has_function_privilege('anon', 'public.finish_cash_link_period_notification(uuid,text,text,text,text)', 'EXECUTE'), 'finish: anon has NO EXECUTE');
SELECT ok(NOT has_function_privilege('authenticated', 'public.finish_cash_link_period_notification(uuid,text,text,text,text)', 'EXECUTE'), 'finish: authenticated has NO EXECUTE');
SELECT ok(has_function_privilege('service_role', 'public.finish_cash_link_period_notification(uuid,text,text,text,text)', 'EXECUTE'), 'finish: service_role HAS EXECUTE');
SELECT ok(NOT has_function_privilege('anon', 'public.list_cash_link_candidates(text,integer)', 'EXECUTE'), 'candidates: anon has NO EXECUTE');
SELECT ok(NOT has_function_privilege('authenticated', 'public.list_cash_link_candidates(text,integer)', 'EXECUTE'), 'candidates: authenticated has NO EXECUTE');
SELECT ok(has_function_privilege('service_role', 'public.list_cash_link_candidates(text,integer)', 'EXECUTE'), 'candidates: service_role HAS EXECUTE');

-- ── Fixtures (owner role) ───────────────────────────────────────────────────
INSERT INTO auth.users (instance_id, id, aud, role, email, encrypted_password, email_confirmed_at, created_at, updated_at)
SELECT '00000000-0000-0000-0000-000000000000', ('d1d1d1d1-0000-0000-0000-0000000000' || lpad(n::text, 2, '0'))::uuid,
       'authenticated', 'authenticated', 'cash-period-' || n || '@test.local', '', now(), now(), now()
  FROM generate_series(1, 17) n;

INSERT INTO public.plans (id, name, monthly_cost, bonified_consultations, max_family_members, paid_months, bonus_months, is_unlimited)
VALUES
  ('a0a0a0a0-0000-0000-0000-000000000001', 'Period Plan 1', 45000.00, 4, 0, 1, 0, false),
  ('a0a0a0a0-0000-0000-0000-000000000002', 'Period Plan 2', 45000.00, 4, 0, 1, 1, false);

INSERT INTO public.profiles (id, role, full_name, plan_id)
SELECT ('d1d1d1d1-0000-0000-0000-0000000000' || lpad(n::text, 2, '0'))::uuid, 'patient', 'Period ' || n,
       CASE WHEN n = 5 THEN NULL WHEN n = 4 THEN 'a0a0a0a0-0000-0000-0000-000000000002'::uuid
            ELSE 'a0a0a0a0-0000-0000-0000-000000000001'::uuid END
  FROM generate_series(1, 17) n
ON CONFLICT (id) DO UPDATE SET plan_id = EXCLUDED.plan_id, full_name = EXCLUDED.full_name;

UPDATE public.profiles SET plan_status = 'cancelled' WHERE id = 'd1d1d1d1-0000-0000-0000-000000000003';
UPDATE public.profiles SET plan_status = 'suspended' WHERE id = 'd1d1d1d1-0000-0000-0000-000000000012';
INSERT INTO public.affiliate_cancellations (profile_id, titular_id, effective_at)
VALUES ('d1d1d1d1-0000-0000-0000-000000000016', 'd1d1d1d1-0000-0000-0000-000000000016', '2026-12-31T00:00:00Z');
INSERT INTO public.affiliate_payment_subscriptions (profile_id, mp_preapproval_id, status) VALUES
  ('d1d1d1d1-0000-0000-0000-000000000002', 'pre-period-2', 'authorized'),
  ('d1d1d1d1-0000-0000-0000-000000000015', 'pre-period-15', 'payment_failed');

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

-- owing profiles: window opens 2026-11 (1 paid month)
SELECT pg_temp.mk_window(n, '1', '2026-11-01T00:00:00Z', 1, 0, NULL) FROM unnest(ARRAY[1, 2, 3, 6, 7, 8, 9, 10, 12, 15, 16]) n;
-- bonus month in 2026-11: opened 2026-10, paid month already extended
SELECT pg_temp.mk_window(4, '2', '2026-10-01T00:00:00Z', 1, 1, '2026-10');
-- window opening next month / this month (UTC)
SELECT pg_temp.mk_window(13, '1', (date_trunc('month', now() AT TIME ZONE 'UTC') + interval '1 month') AT TIME ZONE 'UTC', 1, 0, NULL);
SELECT pg_temp.mk_window(14, '1', date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC', 1, 0, NULL);

INSERT INTO public.invoices (id, entity_type, entity_id, period, net_amount, tax_amount, total_amount, status)
VALUES ('e1e1e1e1-0000-0000-0000-000000000011', 'affiliate', 'd1d1d1d1-0000-0000-0000-000000000011', '2026-11', 45000.00, 0, 45000.00, 'issued');

-- ── Authorization guard ─────────────────────────────────────────────────────
SELECT set_config('request.jwt.claims', '{"role":"authenticated"}', true);
SELECT throws_ok($$SELECT public.claim_cash_link_period_notification('d1d1d1d1-0000-0000-0000-000000000017', '2026-11')$$,
  'P0001'::char(5), NULL, 'claim rejected by the in-body is_service_role() guard');
SELECT throws_ok($$SELECT public.finish_cash_link_period_notification('d1d1d1d1-0000-0000-0000-000000000017', '2026-11', 'sent', 'sent', 'sent')$$,
  'P0001'::char(5), NULL, 'finish rejected by the in-body guard');
SELECT throws_ok($$SELECT public.list_cash_link_candidates('2026-11', 10)$$,
  'P0001'::char(5), NULL, 'candidates rejected by the in-body guard');
SELECT set_config('request.jwt.claims', '{"role":"service_role"}', true);
SELECT is((SELECT count(*)::int FROM public.cash_link_notifications WHERE profile_id = 'd1d1d1d1-0000-0000-0000-000000000017'), 0, 'rejected calls wrote no rows');

-- ── Table shape ─────────────────────────────────────────────────────────────
SELECT col_is_null('public', 'cash_link_notifications', 'invoice_id', 'invoice_id is nullable');
SELECT col_type_is('public', 'cash_link_notifications', 'period', 'text', 'period column exists');
SELECT throws_ok($$INSERT INTO public.cash_link_notifications (profile_id, status) VALUES ('d1d1d1d1-0000-0000-0000-000000000017', 'sending')$$,
  '23514'::char(5), NULL, 'a row needs an invoice or (profile and period)');
SELECT throws_ok($$INSERT INTO public.cash_link_notifications (period, status) VALUES ('2026-11', 'sending')$$,
  '23514'::char(5), NULL, 'period without profile is rejected');
SELECT throws_ok($$INSERT INTO public.cash_link_notifications (profile_id, period, status) VALUES ('d1d1d1d1-0000-0000-0000-000000000017', '2026-13', 'sending')$$,
  '23514'::char(5), NULL, 'invalid period format rejected');

-- ── Claim ───────────────────────────────────────────────────────────────────
SELECT throws_ok($$SELECT public.claim_cash_link_period_notification(NULL, '2026-11')$$, '22023'::char(5), NULL, 'claim: NULL profile rejected');
SELECT throws_ok($$SELECT public.claim_cash_link_period_notification('d1d1d1d1-0000-0000-0000-000000000017', '2026-1')$$, '22023'::char(5), NULL, 'claim: invalid period rejected');
SELECT throws_ok($$SELECT public.claim_cash_link_period_notification('d1d1d1d1-0000-0000-0000-000000000017', NULL)$$, '22023'::char(5), NULL, 'claim: NULL period rejected');
SELECT is((SELECT count(*)::int FROM public.cash_link_notifications WHERE profile_id = 'd1d1d1d1-0000-0000-0000-000000000017'), 0, 'rejected claims wrote no rows');

SELECT is(public.claim_cash_link_period_notification('d1d1d1d1-0000-0000-0000-000000000017', '2026-11'), true, 'first claim returns true');
SELECT is((SELECT status || '/' || (invoice_id IS NULL)::text FROM public.cash_link_notifications
            WHERE profile_id = 'd1d1d1d1-0000-0000-0000-000000000017' AND period = '2026-11'), 'sending/true', 'claimed row is sending, no invoice');
SELECT is(public.claim_cash_link_period_notification('d1d1d1d1-0000-0000-0000-000000000017', '2026-11'), false, 'second claim while sending returns false');
SELECT is(public.claim_cash_link_period_notification('d1d1d1d1-0000-0000-0000-000000000017', '2026-12'), true, 'another period of the same profile is a different claim');
SELECT is((SELECT count(*)::int FROM public.cash_link_notifications WHERE profile_id = 'd1d1d1d1-0000-0000-0000-000000000017' AND period = '2026-11'), 1, 'one row per (profile, period)');

-- ── Finish validation ───────────────────────────────────────────────────────
SELECT throws_ok($$SELECT public.finish_cash_link_period_notification('d1d1d1d1-0000-0000-0000-000000000017', '2026-11', 'bogus', 'sent', 'sent')$$, '22023'::char(5), NULL, 'invalid status rejected');
SELECT throws_ok($$SELECT public.finish_cash_link_period_notification('d1d1d1d1-0000-0000-0000-000000000017', '2026-11', 'sending', 'sent', 'sent')$$, '22023'::char(5), NULL, 'sending is not a final status');
SELECT throws_ok($$SELECT public.finish_cash_link_period_notification('d1d1d1d1-0000-0000-0000-000000000017', '2026-11', 'sent', 'bogus', 'sent')$$, '22023'::char(5), NULL, 'invalid email status rejected');
SELECT throws_ok($$SELECT public.finish_cash_link_period_notification('d1d1d1d1-0000-0000-0000-000000000017', '2026-11', 'sent', 'sent', 'bogus')$$, '22023'::char(5), NULL, 'invalid whatsapp status rejected');
SELECT throws_ok($$SELECT public.finish_cash_link_period_notification('d1d1d1d1-0000-0000-0000-000000000017', 'xx', 'sent', 'sent', 'sent')$$, '22023'::char(5), NULL, 'invalid period rejected');
SELECT is((SELECT status FROM public.cash_link_notifications WHERE profile_id = 'd1d1d1d1-0000-0000-0000-000000000017' AND period = '2026-11'), 'sending', 'rejected finish left the row unchanged');

-- ── Finish moves only sending ───────────────────────────────────────────────
SELECT is(public.finish_cash_link_period_notification('d1d1d1d1-0000-0000-0000-000000000017', '2026-11', 'sent', 'sent', 'skipped'), true, 'finish moves a sending row');
SELECT is((SELECT status || '/' || email_status || '/' || whatsapp_status FROM public.cash_link_notifications WHERE profile_id = 'd1d1d1d1-0000-0000-0000-000000000017' AND period = '2026-11'), 'sent/sent/skipped', 'statuses stored');
SELECT is(public.finish_cash_link_period_notification('d1d1d1d1-0000-0000-0000-000000000017', '2026-11', 'failed', 'failed', 'failed'), false, 'finish does not move a sent row');
SELECT is((SELECT status FROM public.cash_link_notifications WHERE profile_id = 'd1d1d1d1-0000-0000-0000-000000000017' AND period = '2026-11'), 'sent', 'sent row unchanged');
SELECT is(public.finish_cash_link_period_notification('d1d1d1d1-0000-0000-0000-000000000017', '2027-05', 'sent', NULL, NULL), false, 'finish without a row returns false');
SELECT is(public.claim_cash_link_period_notification('d1d1d1d1-0000-0000-0000-000000000017', '2026-11'), false, 'sent is never re-claimed');

-- ── Re-claim after failed and after stale ───────────────────────────────────
SELECT public.claim_cash_link_period_notification('d1d1d1d1-0000-0000-0000-000000000017', '2026-12');
SELECT public.finish_cash_link_period_notification('d1d1d1d1-0000-0000-0000-000000000017', '2026-12', 'failed', 'failed', 'failed');
SELECT is(public.claim_cash_link_period_notification('d1d1d1d1-0000-0000-0000-000000000017', '2026-12'), true, 'failed row is re-claimed');
SELECT is((SELECT status || '/' || coalesce(email_status, 'null') FROM public.cash_link_notifications WHERE profile_id = 'd1d1d1d1-0000-0000-0000-000000000017' AND period = '2026-12'), 'sending/null', 're-claimed row is sending with cleared channels');
SELECT is(public.claim_cash_link_period_notification('d1d1d1d1-0000-0000-0000-000000000017', '2026-12'), false, 'cannot be claimed twice after the re-claim');
UPDATE public.cash_link_notifications SET updated_at = now() - interval '5 minutes' WHERE profile_id = 'd1d1d1d1-0000-0000-0000-000000000017' AND period = '2026-12';
SELECT is(public.claim_cash_link_period_notification('d1d1d1d1-0000-0000-0000-000000000017', '2026-12'), false, 'sending under 10 minutes is not re-claimed');
UPDATE public.cash_link_notifications SET updated_at = now() - interval '11 minutes' WHERE profile_id = 'd1d1d1d1-0000-0000-0000-000000000017' AND period = '2026-12';
SELECT is(public.claim_cash_link_period_notification('d1d1d1d1-0000-0000-0000-000000000017', '2026-12'), true, 'stale sending is re-claimed');
SELECT public.finish_cash_link_period_notification('d1d1d1d1-0000-0000-0000-000000000017', '2026-12', 'skipped', 'skipped', 'skipped');
SELECT is(public.claim_cash_link_period_notification('d1d1d1d1-0000-0000-0000-000000000017', '2026-12'), false, 'skipped is never re-claimed');

-- ── Legacy invoice-keyed rows keep working and count for the same period ───
SELECT public.claim_cash_link_notification('e1e1e1e1-0000-0000-0000-000000000011', 'd1d1d1d1-0000-0000-0000-000000000011');
SELECT public.finish_cash_link_notification('e1e1e1e1-0000-0000-0000-000000000011', 'sent', 'sent', 'sent');
SELECT is((SELECT status || '/' || coalesce(period, 'null') FROM public.cash_link_notifications WHERE invoice_id = 'e1e1e1e1-0000-0000-0000-000000000011'),
  'sent/null', 'legacy invoice-keyed claim/finish still work');
SELECT is(public.claim_cash_link_notification('e1e1e1e1-0000-0000-0000-000000000011', 'd1d1d1d1-0000-0000-0000-000000000011'), false, 'legacy sent row is not re-claimed by the legacy RPC');
SELECT is(public.claim_cash_link_period_notification('d1d1d1d1-0000-0000-0000-000000000011', '2026-11'), false, 'period claim is false when the legacy row for that invoice period was already sent');

-- ── Candidates: validation ──────────────────────────────────────────────────
SELECT throws_ok($$SELECT public.list_cash_link_candidates('2026-13', 10)$$, '22023'::char(5), NULL, 'invalid period rejected');
SELECT throws_ok($$SELECT public.list_cash_link_candidates(NULL, 10)$$, '22023'::char(5), NULL, 'NULL period rejected');
SELECT throws_ok($$SELECT public.list_cash_link_candidates('2026-11', 0)$$, '22023'::char(5), NULL, 'limit 0 rejected');

-- ── Candidates: notification states for period 2026-11 ─────────────────────
INSERT INTO public.cash_link_notifications (profile_id, period, status) VALUES
  ('d1d1d1d1-0000-0000-0000-000000000006', '2026-11', 'sent'),
  ('d1d1d1d1-0000-0000-0000-000000000007', '2026-11', 'failed'),
  ('d1d1d1d1-0000-0000-0000-000000000008', '2026-11', 'sending'),
  ('d1d1d1d1-0000-0000-0000-000000000009', '2026-11', 'sending'),
  ('d1d1d1d1-0000-0000-0000-000000000010', '2026-11', 'skipped');
UPDATE public.cash_link_notifications SET updated_at = now() - interval '11 minutes' WHERE profile_id = 'd1d1d1d1-0000-0000-0000-000000000009';

CREATE TEMP TABLE cand AS SELECT public.list_cash_link_candidates('2026-11', 500) AS r;
GRANT ALL ON cand TO PUBLIC;
CREATE OR REPLACE FUNCTION pg_temp.cand_ids(p_r JSONB) RETURNS TEXT[] LANGUAGE sql AS $$
  SELECT coalesce(array_agg(right(c ->> 'profile_id', 2) ORDER BY c ->> 'profile_id'), ARRAY[]::text[])
    FROM jsonb_array_elements(p_r -> 'candidates') c
   WHERE (c ->> 'profile_id') LIKE 'd1d1d1d1-0000-0000-0000-0000000000%';
$$;

SELECT is(ARRAY(SELECT x FROM unnest(pg_temp.cand_ids((SELECT r FROM cand))) x WHERE x NOT IN ('13', '14') ORDER BY x), ARRAY['01', '07', '09'],
  'candidates (2026-11): owing, failed and stale-sending in; active debit, cancelled, suspended, bonus, no plan, sent, skipped, fresh sending, legacy-sent out');
SELECT is((SELECT (c ->> 'period') || '/' || (c ->> 'amount')::numeric FROM jsonb_array_elements((SELECT r FROM cand) -> 'candidates') c
            WHERE c ->> 'profile_id' = 'd1d1d1d1-0000-0000-0000-000000000001'), '2026-11/45000.00', 'candidate carries the owed period and amount');
SELECT is(jsonb_typeof((SELECT r FROM cand) -> 'truncated'), 'boolean', 'truncated is a boolean');
SELECT is(((SELECT r FROM cand) ->> 'total_owed')::int >= 4, true, 'total_owed counts the owing affiliates');
SELECT is(((SELECT r FROM cand) ->> 'excluded_active_debit')::int >= 2, true, 'excluded_active_debit counts authorized and payment_failed debits');
SELECT is((SELECT r FROM cand) ->> 'truncated', 'false', 'not truncated under the cap');

-- ── Candidates: cap and truncated ───────────────────────────────────────────
SELECT is(jsonb_array_length(public.list_cash_link_candidates('2026-11', 1) -> 'candidates'), 1, 'p_limit 1 returns one candidate');
SELECT is(public.list_cash_link_candidates('2026-11', 1) ->> 'truncated', 'true', 'p_limit 1 reports truncated');
SELECT is(public.list_cash_link_candidates('2026-11', 1) -> 'candidates' -> 0 ->> 'profile_id',
  (SELECT min(c ->> 'profile_id') FROM jsonb_array_elements((SELECT r FROM cand) -> 'candidates') c), 'the cap keeps the lowest profile id first');

-- ── Candidates: p_now per period ────────────────────────────────────────────
-- 2026-10 is before the 2026-11 windows opened: nothing owed for them (expired_window).
SELECT is(pg_temp.cand_ids(public.list_cash_link_candidates('2026-10', 500)) && ARRAY['01', '07', '09'], false,
  'period before the window opened: those affiliates do not owe it');
-- Window opening NEXT month: not owed for the current month, owed for the next one.
SELECT is(pg_temp.cand_ids(public.list_cash_link_candidates(to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM'), 500)) && ARRAY['13'], false,
  'current month: window opening next month is not owed');
SELECT is(pg_temp.cand_ids(public.list_cash_link_candidates(to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM'), 500)) && ARRAY['14'], true,
  'current month (p_now = now): window opening this month is owed');
SELECT is(pg_temp.cand_ids(public.list_cash_link_candidates(to_char((now() AT TIME ZONE 'UTC') + interval '1 month', 'YYYY-MM'), 500)) && ARRAY['13'], true,
  'next month (p_now = last instant of it): window opening then is owed');

-- ── Candidates are read-only ────────────────────────────────────────────────
SELECT is((SELECT count(*)::int FROM public.cash_link_notifications WHERE profile_id = 'd1d1d1d1-0000-0000-0000-000000000001'), 0, 'listing candidates created no notification rows');

SELECT * FROM finish();
ROLLBACK;
