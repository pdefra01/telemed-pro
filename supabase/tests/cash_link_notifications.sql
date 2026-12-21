-- pgTAP tests for 20261126010000_cash_link_notifications.sql
-- (odd/tasks/cash-payment-link-send.md, S2, S5, S7, S8). Self-contained: BEGIN ... ROLLBACK.
--
-- Fixture UUID registry:
--   d1..  invoices (d1..01 main, d1..02 failed, d1..03 stale, d1..04 skipped, d1..05 finish-without-row)
--   d2..  profile ids (not FK-bound: d2..01 .. d2..05, same suffix as the invoice)

BEGIN;
SELECT no_plan();

-- ── Structure and grants ────────────────────────────────────────────────────
SELECT has_table('public', 'cash_link_notifications', 'notifications table exists');
SELECT ok((SELECT relrowsecurity FROM pg_class WHERE oid = 'public.cash_link_notifications'::regclass), 'RLS is enabled');
SELECT policies_are('public', 'cash_link_notifications', ARRAY['cash_link_notifications_admin_select'], 'only the admin read policy exists');
SELECT ok(has_table_privilege('service_role', 'public.cash_link_notifications', 'INSERT'), 'server can insert');
SELECT ok(has_table_privilege('service_role', 'public.cash_link_notifications', 'UPDATE'), 'server can update');
SELECT ok(NOT has_table_privilege('authenticated', 'public.cash_link_notifications', 'INSERT'), 'clients cannot insert');
SELECT ok(has_table_privilege('authenticated', 'public.cash_link_notifications', 'SELECT'), 'authenticated has SELECT (RLS limits to admin)');
SELECT ok(NOT has_table_privilege('anon', 'public.cash_link_notifications', 'SELECT'), 'anon cannot read');

SELECT ok(NOT has_function_privilege('anon', 'public.claim_cash_link_notification(uuid,uuid)', 'EXECUTE'), 'claim: anon has NO EXECUTE');
SELECT ok(NOT has_function_privilege('authenticated', 'public.claim_cash_link_notification(uuid,uuid)', 'EXECUTE'), 'claim: authenticated has NO EXECUTE');
SELECT ok(has_function_privilege('service_role', 'public.claim_cash_link_notification(uuid,uuid)', 'EXECUTE'), 'claim: service_role HAS EXECUTE');
SELECT ok(NOT has_function_privilege('anon', 'public.finish_cash_link_notification(uuid,text,text,text)', 'EXECUTE'), 'finish: anon has NO EXECUTE');
SELECT ok(NOT has_function_privilege('authenticated', 'public.finish_cash_link_notification(uuid,text,text,text)', 'EXECUTE'), 'finish: authenticated has NO EXECUTE');
SELECT ok(has_function_privilege('service_role', 'public.finish_cash_link_notification(uuid,text,text,text)', 'EXECUTE'), 'finish: service_role HAS EXECUTE');

-- ── Fixtures (owner role) ───────────────────────────────────────────────────
INSERT INTO public.invoices (id, entity_type, entity_id, period, net_amount, tax_amount, total_amount, status)
VALUES
  ('d1d1d1d1-0000-0000-0000-000000000001', 'affiliate', 'd2d2d2d2-0000-0000-0000-000000000001', '2026-12', 49999.00, 0, 49999.00, 'issued'),
  ('d1d1d1d1-0000-0000-0000-000000000002', 'affiliate', 'd2d2d2d2-0000-0000-0000-000000000002', '2026-12', 49999.00, 0, 49999.00, 'issued'),
  ('d1d1d1d1-0000-0000-0000-000000000003', 'affiliate', 'd2d2d2d2-0000-0000-0000-000000000003', '2026-12', 49999.00, 0, 49999.00, 'issued'),
  ('d1d1d1d1-0000-0000-0000-000000000004', 'affiliate', 'd2d2d2d2-0000-0000-0000-000000000004', '2026-12', 49999.00, 0, 49999.00, 'issued'),
  ('d1d1d1d1-0000-0000-0000-000000000005', 'affiliate', 'd2d2d2d2-0000-0000-0000-000000000005', '2026-12', 49999.00, 0, 49999.00, 'issued');

-- ── Authorization guard ─────────────────────────────────────────────────────
SELECT set_config('request.jwt.claims', '{"role":"authenticated"}', true);
SELECT throws_ok($$SELECT public.claim_cash_link_notification('d1d1d1d1-0000-0000-0000-000000000001', 'd2d2d2d2-0000-0000-0000-000000000001')$$,
  'P0001'::char(5), NULL, 'claim rejected by the in-body is_service_role() guard');
SELECT throws_ok($$SELECT public.finish_cash_link_notification('d1d1d1d1-0000-0000-0000-000000000001', 'sent', 'sent', 'sent')$$,
  'P0001'::char(5), NULL, 'finish rejected by the in-body guard');

SELECT set_config('request.jwt.claims', '{"role":"service_role"}', true);
SELECT is((SELECT count(*)::int FROM public.cash_link_notifications), 0, 'rejected calls wrote no rows');

-- ── Claim ───────────────────────────────────────────────────────────────────
SELECT is(public.claim_cash_link_notification('d1d1d1d1-0000-0000-0000-000000000001', 'd2d2d2d2-0000-0000-0000-000000000001'), true, 'first claim returns true');
SELECT is((SELECT status FROM public.cash_link_notifications WHERE invoice_id = 'd1d1d1d1-0000-0000-0000-000000000001'), 'sending', 'claimed row is sending');
SELECT is(public.claim_cash_link_notification('d1d1d1d1-0000-0000-0000-000000000001', 'd2d2d2d2-0000-0000-0000-000000000001'), false, 'second claim while sending returns false');
SELECT is((SELECT count(*)::int FROM public.cash_link_notifications WHERE invoice_id = 'd1d1d1d1-0000-0000-0000-000000000001'), 1, 'still one row per invoice');

-- ── Finish validation ───────────────────────────────────────────────────────
SELECT throws_ok($$SELECT public.finish_cash_link_notification('d1d1d1d1-0000-0000-0000-000000000001', 'bogus', 'sent', 'sent')$$,
  '22023'::char(5), NULL, 'invalid status rejected');
SELECT throws_ok($$SELECT public.finish_cash_link_notification('d1d1d1d1-0000-0000-0000-000000000001', 'sending', 'sent', 'sent')$$,
  '22023'::char(5), NULL, 'sending is not a valid final status');
SELECT throws_ok($$SELECT public.finish_cash_link_notification('d1d1d1d1-0000-0000-0000-000000000001', 'sent', 'bogus', 'sent')$$,
  '22023'::char(5), NULL, 'invalid email status rejected');
SELECT throws_ok($$SELECT public.finish_cash_link_notification('d1d1d1d1-0000-0000-0000-000000000001', 'sent', 'sent', 'bogus')$$,
  '22023'::char(5), NULL, 'invalid whatsapp status rejected');
SELECT is((SELECT status FROM public.cash_link_notifications WHERE invoice_id = 'd1d1d1d1-0000-0000-0000-000000000001'), 'sending', 'rejected finish left the row unchanged');

-- ── Finish moves only sending ───────────────────────────────────────────────
SELECT is(public.finish_cash_link_notification('d1d1d1d1-0000-0000-0000-000000000001', 'sent', 'sent', 'skipped'), true, 'finish moves a sending row');
SELECT is((SELECT status || '/' || email_status || '/' || whatsapp_status FROM public.cash_link_notifications WHERE invoice_id = 'd1d1d1d1-0000-0000-0000-000000000001'), 'sent/sent/skipped', 'statuses stored');
SELECT is(public.finish_cash_link_notification('d1d1d1d1-0000-0000-0000-000000000001', 'failed', 'failed', 'failed'), false, 'finish does not move a sent row');
SELECT is((SELECT status FROM public.cash_link_notifications WHERE invoice_id = 'd1d1d1d1-0000-0000-0000-000000000001'), 'sent', 'sent row unchanged');
SELECT is(public.finish_cash_link_notification('d1d1d1d1-0000-0000-0000-000000000005', 'sent', NULL, NULL), false, 'finish without a row returns false');

-- ── Sent is never re-claimed ────────────────────────────────────────────────
SELECT is(public.claim_cash_link_notification('d1d1d1d1-0000-0000-0000-000000000001', 'd2d2d2d2-0000-0000-0000-000000000001'), false, 'sent invoice is never re-claimed');

-- ── Re-claim after failed ───────────────────────────────────────────────────
SELECT public.claim_cash_link_notification('d1d1d1d1-0000-0000-0000-000000000002', 'd2d2d2d2-0000-0000-0000-000000000002');
SELECT public.finish_cash_link_notification('d1d1d1d1-0000-0000-0000-000000000002', 'failed', 'failed', 'failed');
SELECT is(public.claim_cash_link_notification('d1d1d1d1-0000-0000-0000-000000000002', 'd2d2d2d2-0000-0000-0000-000000000002'), true, 'failed row is re-claimed');
SELECT is((SELECT status FROM public.cash_link_notifications WHERE invoice_id = 'd1d1d1d1-0000-0000-0000-000000000002'), 'sending', 're-claimed row is sending again');
SELECT is(public.claim_cash_link_notification('d1d1d1d1-0000-0000-0000-000000000002', 'd2d2d2d2-0000-0000-0000-000000000002'), false, 'cannot be claimed twice after the re-claim');

-- ── Skipped is never re-claimed ─────────────────────────────────────────────
SELECT public.claim_cash_link_notification('d1d1d1d1-0000-0000-0000-000000000004', 'd2d2d2d2-0000-0000-0000-000000000004');
SELECT public.finish_cash_link_notification('d1d1d1d1-0000-0000-0000-000000000004', 'skipped', 'skipped', 'skipped');
SELECT is(public.claim_cash_link_notification('d1d1d1d1-0000-0000-0000-000000000004', 'd2d2d2d2-0000-0000-0000-000000000004'), false, 'skipped invoice is not re-claimed');

-- ── Stale sending re-claim ──────────────────────────────────────────────────
SELECT public.claim_cash_link_notification('d1d1d1d1-0000-0000-0000-000000000003', 'd2d2d2d2-0000-0000-0000-000000000003');
UPDATE public.cash_link_notifications SET updated_at = now() - interval '5 minutes' WHERE invoice_id = 'd1d1d1d1-0000-0000-0000-000000000003';
SELECT is(public.claim_cash_link_notification('d1d1d1d1-0000-0000-0000-000000000003', 'd2d2d2d2-0000-0000-0000-000000000003'), false, 'sending under 10 minutes is not re-claimed');
UPDATE public.cash_link_notifications SET updated_at = now() - interval '11 minutes' WHERE invoice_id = 'd1d1d1d1-0000-0000-0000-000000000003';
SELECT is(public.claim_cash_link_notification('d1d1d1d1-0000-0000-0000-000000000003', 'd2d2d2d2-0000-0000-0000-000000000003'), true, 'sending older than 10 minutes is re-claimed');
SELECT ok((SELECT updated_at FROM public.cash_link_notifications WHERE invoice_id = 'd1d1d1d1-0000-0000-0000-000000000003') > now() - interval '1 minute', 're-claim refreshes updated_at');

SELECT * FROM finish();
ROLLBACK;
