-- pgTAP tests for 20261127020000_cash_period_payment.sql
-- (odd/tasks/cash-payment-without-invoice.md, T2; S1, S5, S6, S7). Self-contained: BEGIN ... ROLLBACK.
--
-- Fixture UUID registry:
--   a0..01 plan monthly 45000 (paid 1, bonus 0)
--   d2..01 happy path: window, NO invoice (pays 2026-11)
--   d2..02 existing issued invoice 2026-11 (45000) + cycle charge
--   d2..03 cycle invoice 2026-11 WITHOUT its charge movement (crash between the two writes)
--   d2..04 cycle invoice 2026-11 WITH its charge movement
--   d2..05 plan_status cancelled      d2..06 affiliate_cancellations row
--   d2..07 suspended                  d2..08 no window
--   d2..09 partial payment vs an existing invoice (20000 of 45000)
--   d2..10 over payment vs an existing invoice (60000 of 45000)
--   d2..11 claim/attempt target profile (no ledger)
--   e3..NN invoices of the profile d2..NN
--   d9..99 unknown profile

BEGIN;
SELECT no_plan();

-- ── Structure and grants ────────────────────────────────────────────────────
SELECT has_column('public', 'cash_payment_attempts', 'profile_id', 'attempts has profile_id');
SELECT has_column('public', 'cash_payment_attempts', 'period', 'attempts has period');
SELECT has_function('public', 'claim_cash_payment_period_attempt', ARRAY['uuid','text','text','numeric','timestamp with time zone'], 'claim period fn exists');
SELECT has_function('public', 'post_cash_period_payment', ARRAY['uuid','text','numeric','text','text','timestamp with time zone'], 'post fn exists');
SELECT ok(NOT has_function_privilege('anon', 'public.claim_cash_payment_period_attempt(uuid,text,text,numeric,timestamptz)', 'EXECUTE'), 'claim period: anon has NO EXECUTE');
SELECT ok(NOT has_function_privilege('authenticated', 'public.claim_cash_payment_period_attempt(uuid,text,text,numeric,timestamptz)', 'EXECUTE'), 'claim period: authenticated has NO EXECUTE');
SELECT ok(has_function_privilege('service_role', 'public.claim_cash_payment_period_attempt(uuid,text,text,numeric,timestamptz)', 'EXECUTE'), 'claim period: service_role HAS EXECUTE');
SELECT ok(NOT has_function_privilege('anon', 'public.post_cash_period_payment(uuid,text,numeric,text,text,timestamptz)', 'EXECUTE'), 'post: anon has NO EXECUTE');
SELECT ok(NOT has_function_privilege('authenticated', 'public.post_cash_period_payment(uuid,text,numeric,text,text,timestamptz)', 'EXECUTE'), 'post: authenticated has NO EXECUTE');
SELECT ok(has_function_privilege('service_role', 'public.post_cash_period_payment(uuid,text,numeric,text,text,timestamptz)', 'EXECUTE'), 'post: service_role HAS EXECUTE');

-- ── Fixtures (owner role) ───────────────────────────────────────────────────
INSERT INTO auth.users (instance_id, id, aud, role, email, encrypted_password, email_confirmed_at, created_at, updated_at)
SELECT '00000000-0000-0000-0000-000000000000', ('d2d2d2d2-0000-0000-0000-0000000000' || lpad(n::text, 2, '0'))::uuid,
       'authenticated', 'authenticated', 'cash-period-' || n || '@test.local', '', now(), now(), now()
  FROM generate_series(1, 11) n;

INSERT INTO public.plans (id, name, monthly_cost, bonified_consultations, max_family_members, paid_months, bonus_months, is_unlimited)
VALUES ('a0a0a0a0-0000-0000-0000-000000000001', 'Period Plan', 45000.00, 4, 0, 1, 0, false);

INSERT INTO public.profiles (id, role, full_name, plan_id)
SELECT ('d2d2d2d2-0000-0000-0000-0000000000' || lpad(n::text, 2, '0'))::uuid, 'patient', 'Period ' || n,
       'a0a0a0a0-0000-0000-0000-000000000001'
  FROM generate_series(1, 11) n
ON CONFLICT (id) DO UPDATE SET plan_id = EXCLUDED.plan_id, full_name = EXCLUDED.full_name;

UPDATE public.profiles SET plan_status = 'cancelled' WHERE id = 'd2d2d2d2-0000-0000-0000-000000000005';
UPDATE public.profiles SET plan_status = 'suspended' WHERE id = 'd2d2d2d2-0000-0000-0000-000000000007';
INSERT INTO public.affiliate_cancellations (profile_id, titular_id, effective_at)
VALUES ('d2d2d2d2-0000-0000-0000-000000000006', 'd2d2d2d2-0000-0000-0000-000000000006', '2026-12-31T00:00:00Z');

-- Window opened 2026-10, 3 paid months, nothing extended yet (every profile except ...08).
INSERT INTO public.family_coverage_windows
  (subject_profile_id, plan_id_snapshot, period_start, paid_through, granted_quota, is_unlimited,
   paid_months_snapshot, bonus_months_snapshot, monthly_cost_snapshot)
SELECT ('d2d2d2d2-0000-0000-0000-0000000000' || lpad(n::text, 2, '0'))::uuid,
       'a0a0a0a0-0000-0000-0000-000000000001', '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z', 4, false, 3, 0, 45000.00
  FROM generate_series(1, 11) n WHERE n <> 8;

-- Existing invoices (+ cycle charge movements) for the reuse cases.
INSERT INTO public.invoices (id, entity_type, entity_id, period, net_amount, tax_amount, total_amount, status)
VALUES
  ('e3e3e3e3-0000-0000-0000-000000000002', 'affiliate', 'd2d2d2d2-0000-0000-0000-000000000002', '2026-11', 45000, 0, 45000, 'issued'),
  ('e3e3e3e3-0000-0000-0000-000000000003', 'affiliate', 'd2d2d2d2-0000-0000-0000-000000000003', '2026-11', 45000, 0, 45000, 'issued'),
  ('e3e3e3e3-0000-0000-0000-000000000004', 'affiliate', 'd2d2d2d2-0000-0000-0000-000000000004', '2026-11', 45000, 0, 45000, 'issued'),
  ('e3e3e3e3-0000-0000-0000-000000000009', 'affiliate', 'd2d2d2d2-0000-0000-0000-000000000009', '2026-11', 45000, 0, 45000, 'issued'),
  ('e3e3e3e3-0000-0000-0000-000000000010', 'affiliate', 'd2d2d2d2-0000-0000-0000-000000000010', '2026-11', 45000, 0, 45000, 'issued');
INSERT INTO public.affiliate_account_movements (entity_type, entity_id, type, amount, external_ref, invoice_id)
SELECT 'affiliate', ('d2d2d2d2-0000-0000-0000-0000000000' || n)::uuid, 'charge', 45000,
       'charge:affiliate:d2d2d2d2-0000-0000-0000-0000000000' || n || ':2026-11',
       ('e3e3e3e3-0000-0000-0000-0000000000' || n)::uuid
  FROM unnest(ARRAY['02','04','09','10']) n;

-- ── Authorization guard ─────────────────────────────────────────────────────
SELECT set_config('request.jwt.claims', '{"role":"authenticated"}', true);
SELECT throws_ok($$SELECT public.post_cash_period_payment('d2d2d2d2-0000-0000-0000-000000000001', '2026-11', 45000, 'payment:mercadopago:g1', 'mercadopago', now())$$,
  'P0001'::char(5), NULL, 'post rejected by the in-body is_service_role() guard');
SELECT throws_ok($$SELECT public.claim_cash_payment_period_attempt('d2d2d2d2-0000-0000-0000-000000000011', '2026-11', 'rapipago', 45000, now() + interval '3 days')$$,
  'P0001'::char(5), NULL, 'claim period rejected by the in-body guard');

SELECT set_config('request.jwt.claims', '{"role":"service_role"}', true);

-- ── New target kind: constraint and unique open index ───────────────────────
SELECT throws_ok($$INSERT INTO public.cash_payment_attempts (profile_id, payment_method_id, amount, expires_at)
  VALUES ('d2d2d2d2-0000-0000-0000-000000000011', 'rapipago', 1, now() + interval '3 days')$$,
  '23514'::char(5), NULL, 'profile without period violates the one-target check');
SELECT throws_ok($$INSERT INTO public.cash_payment_attempts (period, payment_method_id, amount, expires_at)
  VALUES ('2026-11', 'rapipago', 1, now() + interval '3 days')$$,
  '23514'::char(5), NULL, 'period without profile violates the one-target check');
SELECT throws_ok($$INSERT INTO public.cash_payment_attempts (profile_id, period, payment_method_id, amount, expires_at)
  VALUES ('d2d2d2d2-0000-0000-0000-000000000011', '2026-13', 'rapipago', 1, now() + interval '3 days')$$,
  '23514'::char(5), NULL, 'period must be YYYY-MM (month 13 rejected)');
SELECT throws_ok($$INSERT INTO public.cash_payment_attempts (profile_id, period, payment_method_id, amount, expires_at)
  VALUES ('d2d2d2d2-0000-0000-0000-000000000011', '2026-1', 'rapipago', 1, now() + interval '3 days')$$,
  '23514'::char(5), NULL, 'period must be YYYY-MM (short format rejected)');
SELECT throws_ok($$INSERT INTO public.cash_payment_attempts (invoice_id, profile_id, period, payment_method_id, amount, expires_at)
  VALUES ('e3e3e3e3-0000-0000-0000-000000000002', 'd2d2d2d2-0000-0000-0000-000000000011', '2026-11', 'rapipago', 1, now() + interval '3 days')$$,
  '23514'::char(5), NULL, 'invoice + profile/period violates the one-target check');
SELECT is((SELECT count(*)::int FROM public.cash_payment_attempts), 0, 'rejected inserts wrote no rows');

SELECT lives_ok($$INSERT INTO public.cash_payment_attempts (profile_id, period, payment_method_id, amount, status, expires_at)
  VALUES ('d2d2d2d2-0000-0000-0000-000000000011', '2026-09', 'rapipago', 1, 'expired', now() + interval '3 days')$$,
  'closed attempts do not count for the unique open index');
SELECT lives_ok($$INSERT INTO public.cash_payment_attempts (profile_id, period, payment_method_id, amount, status, expires_at)
  VALUES ('d2d2d2d2-0000-0000-0000-000000000011', '2026-09', 'rapipago', 1, 'pending', now() + interval '3 days')$$,
  'one open attempt per (profile, period)');
SELECT throws_ok($$INSERT INTO public.cash_payment_attempts (profile_id, period, payment_method_id, amount, status, expires_at)
  VALUES ('d2d2d2d2-0000-0000-0000-000000000011', '2026-09', 'pagofacil', 1, 'reserved', now() + interval '3 days')$$,
  '23505'::char(5), NULL, 'unique index blocks a second open attempt on the same (profile, period)');
SELECT lives_ok($$INSERT INTO public.cash_payment_attempts (profile_id, period, payment_method_id, amount, status, expires_at)
  VALUES ('d2d2d2d2-0000-0000-0000-000000000011', '2026-08', 'pagofacil', 1, 'reserved', now() + interval '3 days')$$,
  'another period of the same profile is a different target');
DELETE FROM public.cash_payment_attempts;

-- ── claim_cash_payment_period_attempt: validation ───────────────────────────
SELECT throws_ok($$SELECT public.claim_cash_payment_period_attempt(NULL, '2026-11', 'rapipago', 100, now() + interval '3 days')$$,
  '22023'::char(5), NULL, 'no profile -> rejected');
SELECT throws_ok($$SELECT public.claim_cash_payment_period_attempt('d2d2d2d2-0000-0000-0000-000000000011', NULL, 'rapipago', 100, now() + interval '3 days')$$,
  '22023'::char(5), NULL, 'no period -> rejected');
SELECT throws_ok($$SELECT public.claim_cash_payment_period_attempt('d2d2d2d2-0000-0000-0000-000000000011', '2026-13', 'rapipago', 100, now() + interval '3 days')$$,
  '22023'::char(5), NULL, 'bad period -> rejected');
SELECT throws_ok($$SELECT public.claim_cash_payment_period_attempt('d2d2d2d2-0000-0000-0000-000000000011', '2026-11', 'visa', 100, now() + interval '3 days')$$,
  '22023'::char(5), NULL, 'non-cash method -> rejected');
SELECT throws_ok($$SELECT public.claim_cash_payment_period_attempt('d2d2d2d2-0000-0000-0000-000000000011', '2026-11', 'rapipago', 0, now() + interval '3 days')$$,
  '22023'::char(5), NULL, 'non-positive amount -> rejected');
SELECT throws_ok($$SELECT public.claim_cash_payment_period_attempt('d2d2d2d2-0000-0000-0000-000000000011', '2026-11', 'rapipago', 100, now() - interval '1 hour')$$,
  '22023'::char(5), NULL, 'past expiry -> rejected');
SELECT is((SELECT count(*)::int FROM public.cash_payment_attempts), 0, 'rejected claims wrote no rows');

-- ── claim: reserved / existing / already_paid / expiry ──────────────────────
CREATE TEMP TABLE p1 AS
  SELECT public.claim_cash_payment_period_attempt('d2d2d2d2-0000-0000-0000-000000000011', '2026-11', 'rapipago', 45000, now() + interval '3 days') AS r;
SELECT is((SELECT r ->> 'claim' FROM p1), 'reserved', 'first claim reserves a slot');
SELECT is((SELECT r ->> 'status' FROM p1), 'reserved', 'new attempt is reserved');
SELECT is((SELECT r ->> 'profile_id' FROM p1), 'd2d2d2d2-0000-0000-0000-000000000011', 'json carries profile_id');
SELECT is((SELECT r ->> 'period' FROM p1), '2026-11', 'json carries period');
SELECT is((SELECT r ->> 'amount' FROM p1), '45000.00', 'json carries the amount');

CREATE TEMP TABLE p2 AS
  SELECT public.claim_cash_payment_period_attempt('d2d2d2d2-0000-0000-0000-000000000011', '2026-11', 'pagofacil', 45000, now() + interval '3 days') AS r;
SELECT is((SELECT r ->> 'claim' FROM p2), 'existing', 'second claim reuses the open attempt');
SELECT is((SELECT r ->> 'attempt_id' FROM p2), (SELECT r ->> 'attempt_id' FROM p1), 'same attempt id returned');
SELECT is((SELECT r ->> 'payment_method_id' FROM p2), 'rapipago', 'reused attempt keeps its original method');
SELECT is((SELECT count(*)::int FROM public.cash_payment_attempts WHERE profile_id = 'd2d2d2d2-0000-0000-0000-000000000011' AND period = '2026-11'), 1, 'still one row for (profile, period)');

SELECT is((public.record_cash_payment_ticket((SELECT (r ->> 'attempt_id')::uuid FROM p1), 'mp-period-1', 'https://mp/p1', '7001')) ->> 'updated', 'true', 'existing record RPC works on a period attempt');
CREATE TEMP TABLE p3 AS
  SELECT public.claim_cash_payment_period_attempt('d2d2d2d2-0000-0000-0000-000000000011', '2026-11', 'rapipago', 45000, now() + interval '3 days') AS r;
SELECT is((SELECT r ->> 'claim' FROM p3), 'existing', 'claim after record reuses the pending attempt');
SELECT is((SELECT r ->> 'ticket_url' FROM p3), 'https://mp/p1', 'ticket url is served for re-display');

-- A different period is an independent target; a reserved slot can be released.
CREATE TEMP TABLE p5 AS
  SELECT public.claim_cash_payment_period_attempt('d2d2d2d2-0000-0000-0000-000000000011', '2026-12', 'rapipago', 45000, now() + interval '3 days') AS r;
SELECT is((SELECT r ->> 'claim' FROM p5), 'reserved', 'another period reserves its own slot');
SELECT is((public.release_cash_payment_attempt((SELECT (r ->> 'attempt_id')::uuid FROM p5))) ->> 'released',
  'true', 'existing release RPC frees a reserved period attempt');

-- Expiry: a stale open attempt is expired and replaced.
UPDATE public.cash_payment_attempts SET expires_at = now() - interval '1 hour'
  WHERE profile_id = 'd2d2d2d2-0000-0000-0000-000000000011' AND period = '2026-11';
CREATE TEMP TABLE p4 AS
  SELECT public.claim_cash_payment_period_attempt('d2d2d2d2-0000-0000-0000-000000000011', '2026-11', 'rapipago', 45000, now() + interval '3 days') AS r;
SELECT is((SELECT r ->> 'claim' FROM p4), 'reserved', 'claim after expiry reserves a fresh slot');
SELECT is((SELECT status FROM public.cash_payment_attempts WHERE mp_payment_id = 'mp-period-1'), 'expired', 'stale attempt marked expired');

-- already_paid after the ticket is approved.
SELECT public.record_cash_payment_ticket((SELECT (r ->> 'attempt_id')::uuid FROM p4), 'mp-period-2', 'https://mp/p2', '7002');
SELECT is((public.sync_cash_payment_attempt_status('mp-period-2', 'approved')) ->> 'updated', 'true', 'existing sync RPC approves a period attempt');
SELECT is((SELECT public.claim_cash_payment_period_attempt('d2d2d2d2-0000-0000-0000-000000000011', '2026-11', 'rapipago', 45000, now() + interval '3 days') ->> 'claim'),
  'already_paid', 'claim on a (profile, period) with an approved ticket -> already_paid');
SELECT is((SELECT count(*)::int FROM public.cash_payment_attempts WHERE profile_id = 'd2d2d2d2-0000-0000-0000-000000000011' AND period = '2026-11' AND status IN ('reserved','pending')),
  0, 'no open attempt after already_paid');

-- Existing invoice target keeps working next to the new one.
CREATE TEMP TABLE i1 AS
  SELECT public.claim_cash_payment_attempt('e3e3e3e3-0000-0000-0000-000000000002', NULL, 'rapipago', 45000, now() + interval '3 days') AS r;
SELECT is((SELECT r ->> 'claim' FROM i1), 'reserved', 'invoice target still reserves');
SELECT is((SELECT r ->> 'profile_id' FROM i1), NULL, 'invoice attempt json has a null profile_id');
SELECT is((SELECT r ->> 'period' FROM i1), NULL, 'invoice attempt json has a null period');
SELECT is((SELECT r ->> 'amount' FROM i1), '45000.00', 'invoice attempt json keeps its original keys');

-- ── post_cash_period_payment: validation ────────────────────────────────────
SELECT throws_ok($$SELECT public.post_cash_period_payment(NULL, '2026-11', 45000, 'payment:mercadopago:v1', 'mercadopago', now())$$,
  '22023'::char(5), NULL, 'post: no profile -> rejected');
SELECT throws_ok($$SELECT public.post_cash_period_payment('d2d2d2d2-0000-0000-0000-000000000001', '2026-1', 45000, 'payment:mercadopago:v1', 'mercadopago', now())$$,
  '22023'::char(5), NULL, 'post: bad period -> rejected');
SELECT throws_ok($$SELECT public.post_cash_period_payment('d2d2d2d2-0000-0000-0000-000000000001', '2026-11', 0, 'payment:mercadopago:v1', 'mercadopago', now())$$,
  '22023'::char(5), NULL, 'post: non-positive amount -> rejected');
SELECT throws_ok($$SELECT public.post_cash_period_payment('d2d2d2d2-0000-0000-0000-000000000001', '2026-11', 45000, '', 'mercadopago', now())$$,
  '22023'::char(5), NULL, 'post: empty external_ref -> rejected');
SELECT throws_ok($$SELECT public.post_cash_period_payment('d2d2d2d2-0000-0000-0000-000000000001', '2026-11', 45000, 'payment:mercadopago:v1', NULL, now())$$,
  '22023'::char(5), NULL, 'post: no source -> rejected');
SELECT throws_ok($$SELECT public.post_cash_period_payment('d9d9d9d9-0000-0000-0000-000000000099', '2026-11', 45000, 'payment:mercadopago:v1', 'mercadopago', now())$$,
  '22023'::char(5), NULL, 'post: unknown profile -> rejected');
SELECT is((SELECT count(*)::int FROM public.invoices WHERE entity_id = 'd2d2d2d2-0000-0000-0000-000000000001'), 0, 'rejected calls created no invoice');
SELECT is((SELECT count(*)::int FROM public.affiliate_account_movements WHERE entity_id = 'd2d2d2d2-0000-0000-0000-000000000001'), 0, 'rejected calls wrote no movements');

-- ── Happy path: no invoice -> issued at payment time ────────────────────────
CREATE TEMP TABLE h1 AS
  SELECT public.post_cash_period_payment('d2d2d2d2-0000-0000-0000-000000000001', '2026-11', 45000, 'payment:mercadopago:h1', 'mercadopago', '2026-11-10T12:00:00Z') AS r;
SELECT is((SELECT r ->> 'posted' FROM h1), 'true', 'happy: posted');
SELECT is((SELECT r ->> 'invoice_created' FROM h1), 'true', 'happy: invoice_created');
SELECT is((SELECT r ->> 'coverage_extended' FROM h1), 'true', 'happy: coverage_extended');
SELECT is((SELECT r ->> 'deferred_reason' FROM h1), NULL, 'happy: no deferred reason');
SELECT is((SELECT r ->> 'invoice_id' FROM h1), (SELECT id::text FROM public.invoices WHERE entity_id = 'd2d2d2d2-0000-0000-0000-000000000001' AND period = '2026-11'), 'happy: invoice_id returned');
SELECT is((SELECT status || ':' || total_amount || ':' || net_amount || ':' || tax_amount FROM public.invoices WHERE entity_id = 'd2d2d2d2-0000-0000-0000-000000000001' AND period = '2026-11'),
  'paid:45000.00:45000.00:0.00', 'happy: invoice paid, total = amount, net = total, tax 0');
SELECT is((SELECT count(*)::int FROM public.invoices WHERE entity_id = 'd2d2d2d2-0000-0000-0000-000000000001'), 1, 'happy: exactly one invoice');
SELECT is((SELECT amount || ':' || invoice_id::text FROM public.affiliate_account_movements
  WHERE external_ref = 'charge:affiliate:d2d2d2d2-0000-0000-0000-000000000001:2026-11' AND type = 'charge'),
  '45000.00:' || (SELECT r ->> 'invoice_id' FROM h1), 'happy: charge movement with the cycle ref on the invoice');
SELECT is((SELECT amount FROM public.affiliate_account_movements WHERE external_ref = 'payment:mercadopago:h1' AND type = 'payment'),
  45000.00::numeric, 'happy: payment movement posted');
SELECT is((SELECT source FROM public.affiliate_account_movements WHERE external_ref = 'payment:mercadopago:h1'), 'mercadopago', 'happy: payment source');
SELECT ok((SELECT receipt_number IS NOT NULL FROM public.affiliate_account_movements WHERE external_ref = 'payment:mercadopago:h1'), 'happy: payment has a receipt number');
SELECT is((SELECT paid_months_snapshot || ':' || last_extended_period FROM public.family_coverage_windows WHERE subject_profile_id = 'd2d2d2d2-0000-0000-0000-000000000001'),
  '4:2026-11', 'happy: window extended once');
SELECT is((SELECT paid_through FROM public.family_coverage_windows WHERE subject_profile_id = 'd2d2d2d2-0000-0000-0000-000000000001'),
  '2027-02-01T00:00:00Z'::timestamptz, 'happy: paid_through = period_start + 4 months');
SELECT is((SELECT balance FROM public.affiliate_account_balances WHERE entity_id = 'd2d2d2d2-0000-0000-0000-000000000001'), 0.00::numeric, 'happy: balance settled');

-- ── Idempotent replay (same external_ref) ───────────────────────────────────
CREATE TEMP TABLE h2 AS
  SELECT public.post_cash_period_payment('d2d2d2d2-0000-0000-0000-000000000001', '2026-11', 45000, 'payment:mercadopago:h1', 'mercadopago', '2026-11-10T12:00:00Z') AS r;
SELECT is((SELECT r ->> 'posted' FROM h2), 'false', 'replay: posted=false');
SELECT is((SELECT r ->> 'invoice_created' FROM h2), 'false', 'replay: invoice not created again');
SELECT is((SELECT r ->> 'coverage_extended' FROM h2), 'false', 'replay: no extension');
SELECT is((SELECT r ->> 'invoice_id' FROM h2), (SELECT r ->> 'invoice_id' FROM h1), 'replay: same invoice');
SELECT is((SELECT count(*)::int FROM public.invoices WHERE entity_id = 'd2d2d2d2-0000-0000-0000-000000000001'), 1, 'replay: still one invoice');
SELECT is((SELECT count(*)::int FROM public.affiliate_account_movements WHERE entity_id = 'd2d2d2d2-0000-0000-0000-000000000001' AND type = 'charge'), 1, 'replay: still one charge');
SELECT is((SELECT count(*)::int FROM public.affiliate_account_movements WHERE entity_id = 'd2d2d2d2-0000-0000-0000-000000000001' AND type = 'payment'), 1, 'replay: still one payment');
SELECT is((SELECT count(*)::int FROM public.affiliate_account_movements WHERE entity_id = 'd2d2d2d2-0000-0000-0000-000000000001' AND receipt_number IS NOT NULL), 1, 'replay: still one receipt');
SELECT is((SELECT paid_months_snapshot FROM public.family_coverage_windows WHERE subject_profile_id = 'd2d2d2d2-0000-0000-0000-000000000001'), 4, 'replay: window not extended again');

-- A distinct second payment for the same (now paid) period: credit is real, no second extension.
CREATE TEMP TABLE h3 AS
  SELECT public.post_cash_period_payment('d2d2d2d2-0000-0000-0000-000000000001', '2026-11', 45000, 'payment:mercadopago:h3', 'mercadopago', now()) AS r;
SELECT is((SELECT r ->> 'deferred_reason' FROM h3), 'invoice_already_paid', 'second distinct payment -> invoice_already_paid');
SELECT is((SELECT r ->> 'coverage_extended' FROM h3), 'false', 'second distinct payment never extends again');
SELECT is((SELECT paid_months_snapshot FROM public.family_coverage_windows WHERE subject_profile_id = 'd2d2d2d2-0000-0000-0000-000000000001'), 4, 'window still extended once');
SELECT is((SELECT count(*)::int FROM public.affiliate_account_movements WHERE entity_id = 'd2d2d2d2-0000-0000-0000-000000000001' AND type = 'charge'), 1, 'still one charge');
SELECT is((SELECT count(*)::int FROM public.invoices WHERE entity_id = 'd2d2d2d2-0000-0000-0000-000000000001'), 1, 'still one invoice');

-- ── Existing issued invoice is reused as is ─────────────────────────────────
CREATE TEMP TABLE r2 AS
  SELECT public.post_cash_period_payment('d2d2d2d2-0000-0000-0000-000000000002', '2026-11', 45000, 'payment:mercadopago:r2', 'mercadopago', now()) AS r;
SELECT is((SELECT r ->> 'invoice_created' FROM r2), 'false', 'existing invoice: not created');
SELECT is((SELECT r ->> 'invoice_id' FROM r2), 'e3e3e3e3-0000-0000-0000-000000000002', 'existing invoice: reused');
SELECT is((SELECT status FROM public.invoices WHERE id = 'e3e3e3e3-0000-0000-0000-000000000002'), 'paid', 'existing invoice: paid');
SELECT is((SELECT count(*)::int FROM public.affiliate_account_movements WHERE entity_id = 'd2d2d2d2-0000-0000-0000-000000000002' AND type = 'charge'), 1, 'existing invoice: charge not duplicated');
SELECT is((SELECT r ->> 'coverage_extended' FROM r2), 'true', 'existing invoice: window extended');

-- ── Invoice from the cycle without its charge: payment writes the cycle ref once ─
CREATE TEMP TABLE r3 AS
  SELECT public.post_cash_period_payment('d2d2d2d2-0000-0000-0000-000000000003', '2026-11', 45000, 'payment:mercadopago:r3', 'mercadopago', now()) AS r;
SELECT is((SELECT r ->> 'invoice_created' FROM r3), 'false', 'cycle invoice without charge: reused');
SELECT is((SELECT count(*)::int FROM public.affiliate_account_movements
  WHERE external_ref = 'charge:affiliate:d2d2d2d2-0000-0000-0000-000000000003:2026-11'), 1, 'cycle invoice without charge: charge written with the cycle ref');
-- The later monthly cycle writes (post_billing_charge's statements): no duplicate invoice or charge.
INSERT INTO public.invoices (entity_type, entity_id, period, net_amount, tax_amount, total_amount, status)
VALUES ('affiliate', 'd2d2d2d2-0000-0000-0000-000000000003', '2026-11', 45000, 0, 45000, 'issued')
ON CONFLICT (entity_type, entity_id, period) DO NOTHING;
INSERT INTO public.affiliate_account_movements (entity_type, entity_id, type, amount, external_ref, invoice_id)
VALUES ('affiliate', 'd2d2d2d2-0000-0000-0000-000000000003', 'charge', 45000,
        'charge:affiliate:d2d2d2d2-0000-0000-0000-000000000003:2026-11', 'e3e3e3e3-0000-0000-0000-000000000003')
ON CONFLICT (external_ref) WHERE external_ref IS NOT NULL DO NOTHING;
SELECT is((SELECT count(*)::int FROM public.invoices WHERE entity_id = 'd2d2d2d2-0000-0000-0000-000000000003'), 1, 'later cycle: no duplicate invoice');
SELECT is((SELECT count(*)::int FROM public.affiliate_account_movements WHERE entity_id = 'd2d2d2d2-0000-0000-0000-000000000003' AND type = 'charge'), 1, 'later cycle: no duplicate charge');
SELECT is((SELECT balance FROM public.affiliate_account_balances WHERE entity_id = 'd2d2d2d2-0000-0000-0000-000000000003'), 0.00::numeric, 'later cycle: balance still settled');

-- Invoice + charge already from the cycle.
CREATE TEMP TABLE r4 AS
  SELECT public.post_cash_period_payment('d2d2d2d2-0000-0000-0000-000000000004', '2026-11', 45000, 'payment:mercadopago:r4', 'mercadopago', now()) AS r;
SELECT is((SELECT r ->> 'invoice_created' FROM r4), 'false', 'cycle invoice with charge: reused');
SELECT is((SELECT count(*)::int FROM public.affiliate_account_movements WHERE entity_id = 'd2d2d2d2-0000-0000-0000-000000000004' AND type = 'charge'), 1, 'cycle invoice with charge: charge not duplicated');
SELECT is((SELECT count(*)::int FROM public.invoices WHERE entity_id = 'd2d2d2d2-0000-0000-0000-000000000004'), 1, 'cycle invoice with charge: one invoice');

-- ── Cancelled / suspended / no window: deferred, NO invoice ─────────────────
CREATE TEMP TABLE x5 AS SELECT public.post_cash_period_payment('d2d2d2d2-0000-0000-0000-000000000005', '2026-11', 45000, 'payment:mercadopago:x5', 'mercadopago', now()) AS r;
CREATE TEMP TABLE x6 AS SELECT public.post_cash_period_payment('d2d2d2d2-0000-0000-0000-000000000006', '2026-11', 45000, 'payment:mercadopago:x6', 'mercadopago', now()) AS r;
CREATE TEMP TABLE x7 AS SELECT public.post_cash_period_payment('d2d2d2d2-0000-0000-0000-000000000007', '2026-11', 45000, 'payment:mercadopago:x7', 'mercadopago', now()) AS r;
CREATE TEMP TABLE x8 AS SELECT public.post_cash_period_payment('d2d2d2d2-0000-0000-0000-000000000008', '2026-11', 45000, 'payment:mercadopago:x8', 'mercadopago', now()) AS r;
SELECT is((SELECT r ->> 'deferred_reason' FROM x5), 'affiliate_cancelled', 'cancelled plan_status -> affiliate_cancelled');
SELECT is((SELECT r ->> 'deferred_reason' FROM x6), 'affiliate_cancelled', 'cancellation request -> affiliate_cancelled');
SELECT is((SELECT r ->> 'deferred_reason' FROM x7), 'suspended', 'suspended -> suspended');
SELECT is((SELECT r ->> 'deferred_reason' FROM x8), 'no_window', 'no window -> no_window');
SELECT is((SELECT string_agg(r ->> 'posted', ',') FROM (SELECT r FROM x5 UNION ALL SELECT r FROM x6 UNION ALL SELECT r FROM x7 UNION ALL SELECT r FROM x8) t), 'false,false,false,false', 'all four -> posted=false');
SELECT is((SELECT count(*)::int FROM public.invoices WHERE entity_id IN (
  'd2d2d2d2-0000-0000-0000-000000000005', 'd2d2d2d2-0000-0000-0000-000000000006',
  'd2d2d2d2-0000-0000-0000-000000000007', 'd2d2d2d2-0000-0000-0000-000000000008')), 0, 'no invoice row for cancelled/suspended/no-window affiliates');
SELECT is((SELECT count(*)::int FROM public.affiliate_account_movements WHERE entity_id IN (
  'd2d2d2d2-0000-0000-0000-000000000005', 'd2d2d2d2-0000-0000-0000-000000000006',
  'd2d2d2d2-0000-0000-0000-000000000007', 'd2d2d2d2-0000-0000-0000-000000000008')), 0, 'no movement for cancelled/suspended/no-window affiliates');
SELECT is((SELECT count(*)::int FROM public.family_coverage_windows WHERE subject_profile_id = 'd2d2d2d2-0000-0000-0000-000000000008'), 0, 'no window opened for the no-window affiliate');
SELECT is((SELECT plan_status FROM public.profiles WHERE id = 'd2d2d2d2-0000-0000-0000-000000000007'), 'suspended', 'suspended affiliate stays suspended');

-- ── Partial and over payment follow the webhook RPC ─────────────────────────
CREATE TEMP TABLE pp AS
  SELECT public.post_cash_period_payment('d2d2d2d2-0000-0000-0000-000000000009', '2026-11', 20000, 'payment:mercadopago:pp', 'mercadopago', now()) AS r;
SELECT is((SELECT (r ->> 'posted') || ':' || (r ->> 'deferred_reason') || ':' || (r ->> 'invoice_status') || ':' || (r ->> 'invoice_created') FROM pp),
  'true:partial_payment:issued:false', 'partial: posted, invoice stays issued, deferred partial_payment');
SELECT is((SELECT paid_months_snapshot FROM public.family_coverage_windows WHERE subject_profile_id = 'd2d2d2d2-0000-0000-0000-000000000009'), 3, 'partial: window not extended');
SELECT is((SELECT balance FROM public.affiliate_account_balances WHERE entity_id = 'd2d2d2d2-0000-0000-0000-000000000009'), 25000.00::numeric, 'partial: balance keeps the remainder');

CREATE TEMP TABLE op AS
  SELECT public.post_cash_period_payment('d2d2d2d2-0000-0000-0000-000000000010', '2026-11', 60000, 'payment:mercadopago:op', 'mercadopago', now()) AS r;
SELECT is((SELECT (r ->> 'posted') || ':' || (r ->> 'invoice_status') || ':' || (r ->> 'coverage_extended') FROM op), 'true:paid:true', 'over: posted, invoice paid, extended once');
SELECT is((SELECT balance FROM public.affiliate_account_balances WHERE entity_id = 'd2d2d2d2-0000-0000-0000-000000000010'), -15000.00::numeric, 'over: surplus shows as credit');
SELECT is((SELECT total_amount FROM public.invoices WHERE id = 'e3e3e3e3-0000-0000-0000-000000000010'), 45000.00::numeric, 'over: invoice total unchanged');

SELECT * FROM finish();
ROLLBACK;
