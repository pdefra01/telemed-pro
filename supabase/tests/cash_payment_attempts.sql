-- pgTAP tests for 20261125010000_cash_payment_attempts.sql
-- (odd/tasks/rapipago-cash-payments.md, S2-S4, S6). Self-contained: BEGIN ... ROLLBACK.
--
-- Fixture UUID registry:
--   e1..  invoices   (e1..01 main, e1..02 expiry, e1..03 paid-by-ticket)
--   e2..  adhesion requests (e2..01)
--   e9..  unknown ids

BEGIN;
SELECT no_plan();

-- ── Structure and grants ────────────────────────────────────────────────────
SELECT has_table('public', 'cash_payment_attempts', 'attempts table exists');
SELECT ok((SELECT relrowsecurity FROM pg_class WHERE oid = 'public.cash_payment_attempts'::regclass),
  'RLS is enabled');
SELECT ok(has_table_privilege('service_role', 'public.cash_payment_attempts', 'INSERT'), 'server can insert');
SELECT ok(NOT has_table_privilege('authenticated', 'public.cash_payment_attempts', 'INSERT'), 'clients cannot insert');
SELECT policies_are('public', 'cash_payment_attempts', ARRAY['cash_payment_attempts_admin_select'], 'only the admin read policy exists (clients read through the server)');
SELECT ok(NOT has_table_privilege('anon', 'public.cash_payment_attempts', 'SELECT'), 'anon cannot read');

SELECT ok(NOT has_function_privilege('anon', 'public.claim_cash_payment_attempt(uuid,uuid,text,numeric,timestamptz)', 'EXECUTE'), 'claim: anon has NO EXECUTE');
SELECT ok(NOT has_function_privilege('authenticated', 'public.claim_cash_payment_attempt(uuid,uuid,text,numeric,timestamptz)', 'EXECUTE'), 'claim: authenticated has NO EXECUTE');
SELECT ok(has_function_privilege('service_role', 'public.claim_cash_payment_attempt(uuid,uuid,text,numeric,timestamptz)', 'EXECUTE'), 'claim: service_role HAS EXECUTE');
SELECT ok(NOT has_function_privilege('authenticated', 'public.record_cash_payment_ticket(uuid,text,text,text)', 'EXECUTE'), 'record: authenticated has NO EXECUTE');
SELECT ok(has_function_privilege('service_role', 'public.record_cash_payment_ticket(uuid,text,text,text)', 'EXECUTE'), 'record: service_role HAS EXECUTE');
SELECT ok(NOT has_function_privilege('authenticated', 'public.release_cash_payment_attempt(uuid)', 'EXECUTE'), 'release: authenticated has NO EXECUTE');
SELECT ok(has_function_privilege('service_role', 'public.release_cash_payment_attempt(uuid)', 'EXECUTE'), 'release: service_role HAS EXECUTE');
SELECT ok(NOT has_function_privilege('authenticated', 'public.sync_cash_payment_attempt_status(text,text)', 'EXECUTE'), 'sync: authenticated has NO EXECUTE');
SELECT ok(has_function_privilege('service_role', 'public.sync_cash_payment_attempt_status(text,text)', 'EXECUTE'), 'sync: service_role HAS EXECUTE');

-- ── Fixtures (owner role) ───────────────────────────────────────────────────
INSERT INTO storage.objects (bucket_id, name) VALUES
  ('adhesion-documents', 'e2e2e2e2-0000-0000-0000-000000000001/front.jpg'),
  ('adhesion-documents', 'e2e2e2e2-0000-0000-0000-000000000001/back.jpg');

INSERT INTO public.invoices (id, entity_type, entity_id, period, net_amount, tax_amount, total_amount, status)
VALUES
  ('e1e1e1e1-0000-0000-0000-000000000001', 'affiliate', 'f1f1f1f1-0000-0000-0000-000000000001', '2026-11', 49999.00, 0, 49999.00, 'issued'),
  ('e1e1e1e1-0000-0000-0000-000000000002', 'affiliate', 'f1f1f1f1-0000-0000-0000-000000000002', '2026-11', 49999.00, 0, 49999.00, 'issued'),
  ('e1e1e1e1-0000-0000-0000-000000000003', 'affiliate', 'f1f1f1f1-0000-0000-0000-000000000003', '2026-11', 49999.00, 0, 49999.00, 'issued');

INSERT INTO public.adhesion_requests
  (id, titular_name, titular_dni, titular_birth_date, titular_address, titular_locality,
   titular_neighborhood, titular_email, titular_phone, titular_civil_status, payment_method, signature_base64, status)
VALUES
  ('e2e2e2e2-0000-0000-0000-000000000001', 'Cash Titular', '32000001', '1980-01-01', 'Calle 1', 'Loc',
   'Barrio', 'cash-attempt@example.com', '1155551234', 'single', 'cash', 'sig', 'pending');

-- ── Authorization guard ─────────────────────────────────────────────────────
SELECT set_config('request.jwt.claims', '{"role":"authenticated"}', true);
SELECT throws_ok($$SELECT public.claim_cash_payment_attempt('e1e1e1e1-0000-0000-0000-000000000001', NULL, 'rapipago', 49999.00, now() + interval '3 days')$$,
  'P0001'::char(5), NULL, 'claim rejected by the in-body is_service_role() guard');
SELECT throws_ok($$SELECT public.release_cash_payment_attempt('e9e9e9e9-0000-0000-0000-000000000009')$$,
  'P0001'::char(5), NULL, 'release rejected by the in-body guard');

SELECT set_config('request.jwt.claims', '{"role":"service_role"}', true);

-- ── Input validation ────────────────────────────────────────────────────────
SELECT throws_ok($$SELECT public.claim_cash_payment_attempt(NULL, NULL, 'rapipago', 100, now() + interval '3 days')$$,
  '22023'::char(5), NULL, 'no target -> rejected');
SELECT throws_ok($$SELECT public.claim_cash_payment_attempt('e1e1e1e1-0000-0000-0000-000000000001', 'e2e2e2e2-0000-0000-0000-000000000001', 'rapipago', 100, now() + interval '3 days')$$,
  '22023'::char(5), NULL, 'two targets -> rejected');
SELECT throws_ok($$SELECT public.claim_cash_payment_attempt('e1e1e1e1-0000-0000-0000-000000000001', NULL, 'visa', 100, now() + interval '3 days')$$,
  '22023'::char(5), NULL, 'non-cash method -> rejected');
SELECT throws_ok($$SELECT public.claim_cash_payment_attempt('e1e1e1e1-0000-0000-0000-000000000001', NULL, 'rapipago', 0, now() + interval '3 days')$$,
  '22023'::char(5), NULL, 'non-positive amount -> rejected');
SELECT is((SELECT count(*)::int FROM public.cash_payment_attempts), 0, 'rejected claims wrote no rows');

-- ── Claim / reuse (S2: never a second open ticket per invoice) ──────────────
CREATE TEMP TABLE c1 AS
  SELECT public.claim_cash_payment_attempt('e1e1e1e1-0000-0000-0000-000000000001', NULL, 'rapipago', 49999.00, now() + interval '3 days') AS r;
SELECT is((SELECT r ->> 'claim' FROM c1), 'reserved', 'first claim reserves a slot');
SELECT is((SELECT r ->> 'status' FROM c1), 'reserved', 'new attempt is reserved');

CREATE TEMP TABLE c2 AS
  SELECT public.claim_cash_payment_attempt('e1e1e1e1-0000-0000-0000-000000000001', NULL, 'pagofacil', 49999.00, now() + interval '3 days') AS r;
SELECT is((SELECT r ->> 'claim' FROM c2), 'existing', 'second claim reuses the open attempt');
SELECT is((SELECT r ->> 'attempt_id' FROM c2), (SELECT r ->> 'attempt_id' FROM c1), 'same attempt id returned');
SELECT is((SELECT r ->> 'payment_method_id' FROM c2), 'rapipago', 'reused attempt keeps its original method');
SELECT is((SELECT count(*)::int FROM public.cash_payment_attempts WHERE invoice_id = 'e1e1e1e1-0000-0000-0000-000000000001'), 1, 'still one row for the invoice');

SELECT throws_ok($$INSERT INTO public.cash_payment_attempts (invoice_id, payment_method_id, amount, expires_at)
  VALUES ('e1e1e1e1-0000-0000-0000-000000000001', 'rapipago', 1, now() + interval '3 days')$$,
  '23505'::char(5), NULL, 'unique index blocks a second open attempt on the same invoice');

-- ── Recording the ticket ────────────────────────────────────────────────────
SELECT is((public.record_cash_payment_ticket((SELECT (r ->> 'attempt_id')::uuid FROM c1), 'mp-cash-1',
  'https://www.mercadopago.com.ar/payments/1/ticket', '6004835002')) ->> 'updated', 'true', 'record marks the attempt');
SELECT is((SELECT status FROM public.cash_payment_attempts WHERE mp_payment_id = 'mp-cash-1'), 'pending', 'recorded attempt is pending');

CREATE TEMP TABLE c3 AS
  SELECT public.claim_cash_payment_attempt('e1e1e1e1-0000-0000-0000-000000000001', NULL, 'rapipago', 49999.00, now() + interval '3 days') AS r;
SELECT is((SELECT r ->> 'claim' FROM c3), 'existing', 'claim after record reuses the pending attempt');
SELECT is((SELECT r ->> 'ticket_url' FROM c3), 'https://www.mercadopago.com.ar/payments/1/ticket', 'ticket url is served for re-display');
SELECT is((SELECT r ->> 'payment_method_reference_id' FROM c3), '6004835002', 'reference is served for re-display');

-- ── Release (MP call failed before a ticket existed) ────────────────────────
CREATE TEMP TABLE c4 AS
  SELECT public.claim_cash_payment_attempt('e1e1e1e1-0000-0000-0000-000000000002', NULL, 'pagofacil', 49999.00, now() + interval '3 days') AS r;
SELECT is((public.release_cash_payment_attempt((SELECT (r ->> 'attempt_id')::uuid FROM c4))) ->> 'released', 'true', 'reserved attempt can be released');
SELECT is((SELECT status FROM public.cash_payment_attempts WHERE id = (SELECT (r ->> 'attempt_id')::uuid FROM c4)), 'cancelled', 'released attempt is cancelled');
SELECT is((public.release_cash_payment_attempt((SELECT (r ->> 'attempt_id')::uuid FROM c1))) ->> 'released', 'false', 'a pending attempt with a ticket is NOT released');
SELECT is((SELECT status FROM public.cash_payment_attempts WHERE mp_payment_id = 'mp-cash-1'), 'pending', 'pending attempt untouched');

-- ── Expiry: a stale open attempt is expired and replaced ────────────────────
UPDATE public.cash_payment_attempts SET expires_at = now() - interval '1 hour'
  WHERE invoice_id = 'e1e1e1e1-0000-0000-0000-000000000001';
CREATE TEMP TABLE c5 AS
  SELECT public.claim_cash_payment_attempt('e1e1e1e1-0000-0000-0000-000000000001', NULL, 'rapipago', 49999.00, now() + interval '3 days') AS r;
SELECT is((SELECT r ->> 'claim' FROM c5), 'reserved', 'claim after expiry reserves a fresh slot');
SELECT is((SELECT status FROM public.cash_payment_attempts WHERE mp_payment_id = 'mp-cash-1'), 'expired', 'stale attempt marked expired');
SELECT is((SELECT count(*)::int FROM public.cash_payment_attempts
  WHERE invoice_id = 'e1e1e1e1-0000-0000-0000-000000000001' AND status IN ('reserved', 'pending')), 1, 'exactly one open attempt');

-- ── Settlement status sync (S6) ─────────────────────────────────────────────
CREATE TEMP TABLE c6 AS
  SELECT public.claim_cash_payment_attempt('e1e1e1e1-0000-0000-0000-000000000003', NULL, 'rapipago', 49999.00, now() + interval '3 days') AS r;
SELECT public.record_cash_payment_ticket((SELECT (r ->> 'attempt_id')::uuid FROM c6), 'mp-cash-3', 'https://mp/3', '3003');
SELECT is((public.sync_cash_payment_attempt_status('mp-cash-3', 'approved')) ->> 'updated', 'true', 'sync to approved updates');
SELECT is((SELECT status FROM public.cash_payment_attempts WHERE mp_payment_id = 'mp-cash-3'), 'approved', 'attempt approved');
SELECT is((public.sync_cash_payment_attempt_status('mp-cash-3', 'approved')) ->> 'updated', 'false', 'repeat sync is idempotent (no change)');
SELECT is((public.sync_cash_payment_attempt_status('mp-unknown', 'approved')) ->> 'updated', 'false', 'unknown payment id is a no-op');
SELECT throws_ok($$SELECT public.sync_cash_payment_attempt_status('mp-cash-3', 'bogus')$$,
  '22023'::char(5), NULL, 'unknown status rejected');
SELECT is((SELECT public.claim_cash_payment_attempt('e1e1e1e1-0000-0000-0000-000000000003', NULL, 'rapipago', 49999.00, now() + interval '3 days') ->> 'claim'),
  'already_paid', 'claim on an invoice with an approved ticket -> already_paid');

-- ── Adhesion request target (S3) ────────────────────────────────────────────
CREATE TEMP TABLE c7 AS
  SELECT public.claim_cash_payment_attempt(NULL, 'e2e2e2e2-0000-0000-0000-000000000001', 'pagofacil', 100000.00, now() + interval '3 days') AS r;
SELECT is((SELECT r ->> 'claim' FROM c7), 'reserved', 'adhesion request claim reserves a slot');
SELECT is((SELECT count(*)::int FROM public.cash_payment_attempts
  WHERE adhesion_request_id = 'e2e2e2e2-0000-0000-0000-000000000001'), 1, 'one attempt for the adhesion request');

SELECT * FROM finish();
ROLLBACK;
