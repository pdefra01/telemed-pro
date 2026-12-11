# advisor-subscription-link
Status: delivery 1 MERGED (PRs #142, #143; migrations applied to production); delivery 2 (S6) paused on the T5 spike. Branch: feat/advisor-subscription-link.
Goal: advisors and supervisors can generate/send the Mercado Pago subscription link of their affiliates (approved profiles and in-progress adhesion requests); later, optionally, load the card on the affiliate's behalf.

## Specs
- S1 "un asesor pueda generar el link para la suscripcion del afiliado, dado que a veces le cuesta a este hacerlo y el asesor le podria enviar el link": an advisor can send (WhatsApp/email) or copy the subscription link of an affiliate.
- S2 "supervisores tambien": a supervisor can do the same for the affiliates of advisors it supervises (`profiles.supervisor_id`, one level).
- S3 "cubre ambos casos": covers approved affiliates (profiles) and adhesion requests still in progress without a profile.
- S4 (derived): ownership is explicit server-side (service role bypasses RLS). Affiliate -> advisor via `advisor_for_affiliate(profile)`; request -> advisor whose `promoter_code = adhesion_requests.promoter_id`. A non-owner advisor or non-supervising supervisor gets 403; an affiliate with an active debit gets 409.
- S5 (derived): every dispatch leaves an audit row (actor, target, channel, time).
- S6 "el mismo llenarle los datos necesarios (numero de tarjeta y codigo de autorizacion y demas)" + "codigo de autorizacion es el CVV": DELIVERY 2, gated by a sandbox spike. Card number and CVV are tokenized in the advisor's browser (MP.js); the server only receives `card_token_id`; never stored or logged. Needs consent evidence. Not started.

## Tasks
- T1 (S4) Pure ownership guard `server/advisorAffiliateAccess.js` + vitest. Route: inline, test-first. Risk: item 2. Commit: 117b6a2.
- T2 (S1,S3,S4) Advisor/supervisor service functions + routes `POST /api/advisor/affiliates/:profileId/send-payment-link` and `POST /api/advisor/adhesion-requests/:id/send-payment-link` (channel whatsapp|email|copy). Route: inline, test-first. Risk: item 2. Commit: 1f2a8d4 (pgTAP not run locally).
- T3 (S5) Migration `payment_link_dispatches` (admin read RLS) + pgTAP, written by T2. Risk: none for existing data (new table). Commit: 1f2a8d4 (pgTAP not run locally).
- T4 (S1,S2,S3) UI: "Enviar link" in advisor/supervisor Collections (affiliates) and the adhesion-request list; repository methods + vitest. Route: inline. Commit: 76d52ab (T4a Collections; T4b RPC 167da4f, UI 7df16b4).
- T5 (S6) Sandbox spike: does MP accept `card_token_id` for a preapproval created by a third party? Needs the user's MP sandbox; ask before. Result: BLOCKED (see L8). Commit: n/a (scratch spike, not committed).
- T6 (S6) Card entry (only if T5 passes): MERCADOPAGO_PUBLIC_KEY, MP.js Secure Fields, token endpoint, consent record. Risk: items 1,2. Own PR + native review. Commit: pending.

## Log
- L1 (original request): "necesito que exploremos como implementar esto: un asesor pueda generar el link para la suscripcion del afiliado, dado que a veces le cuesta a este hacerlo y el asesor le podria enviar el link o incluso el mismo llenarle los datos necesarios (numero de tarjeta y codigo de autorizacion y demas)"
- L2: "codigo de autorizacion es el CVV, supervisores tambien, cubre ambos casos (punto 4),"
- L3: "dale como propones arrancá"
- L4: native review of T1-T3 (lineage review-2eb16c4b42b60e20) approved with 6 non-blocking findings; R1-002/R3-001/R3-002 fixed in fb1df81. Open follow-ups: R1-001 (or() string interpolation, UUID-validate ids), R3-003 (duplicate promoter_code), R3-004 (profile->request vs advisor_for_affiliate divergence). Slice boundary: T1-T3 (~523 lines) is slice 1; T4 UI is slice 2.
- L5: T4 split. T4a (Collections, approved affiliates) done in 76d52ab via reusable PaymentLinkActions. T4b (in-progress adhesion requests) needs a list source: Prospects exposes no adhesion_request_id, so a new RPC for advisor/supervisor is required. Slice 2 = T4.
- L6: T3 pgTAP run on local Supabase after db reset: payment_link_dispatches + advisor_pending_adhesions, 17 tests PASS. T4b done: RPC 167da4f, UI 7df16b4 (worker task, parent re-verified 156 tests). Known gap: pending list not refreshed after a send.
- L7: native review of T4b (lineage review-5b23ab23bf728f51) approved, 3 non-blocking findings: R1-001/R3-002 duplicate promoter_code could list one request under two advisors (same root as R3-003; fix with a UNIQUE constraint on profiles.promoter_code if absent, check prod data first) and the 200-row cap has no truncation signal; R3-001 pending list not refreshed after a send and a load failure is silent (no retry).
- L8: T5 spike blocked. In sandbox, /preapproval with payer_email TESTUSER2884018889848040608@testuser.com and test_user_3577327981@testuser.com (variant pending, no token) both return 400 "User bad request"; without payer_email 400 "payer_email is required"; a bare username gives "must be a valid email address". The full variant (card_token + authorized) was never reached. MP docs: Subscriptions sandbox needs the seller test account's production credentials (APP_USR-) and the test buyer's real email as payer_email. Decision: pause S6/T6; find the buyer's real email or ask MP support; no production test of card entry (irreversible third-party charge + open legal question).
- L9: Delivery 1 merged to master (PR #142 guard/endpoints/audit migration, PR #143 UI/RPC migration). Migrations 20261124010000 and 20261124020000 applied to production after a dry-run showed only those two. Pending: app redeploy in Coolify (user) and a real test (copy channel first). Commit 4b08152 accidentally included four unrelated odd/tasks docs (docs only).
