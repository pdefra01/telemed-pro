# Rapipago / Pago Facil cash payments (hybrid)
Affiliate pays in cash at a Rapipago or Pago Facil counter using the ticket received on the phone.
Hybrid: Checkout Pro stays for other methods; cash tickets are created server-side (MP Payments API) and stored per invoice / adhesion request.

## Specs
- S1: "un afiliado pueda pagar llevando su celular hasta un rapipago y pagar en ventanilla" - the affiliate can pay an invoice at a Rapipago or Pago Facil counter showing the ticket on the phone.
- S2: "vamos por el enfoque hibrido" - keep Checkout Pro for non-cash methods; create the cash ticket server-side (`payment_method_id` `rapipago` / `pagofacil`) and store the attempt (`mp_payment_id`, ticket URL, expiry, status). Reuse the open attempt per invoice; never create a second open ticket for the same invoice.
- S3: "Facturas mensuales y primer pago del alta" - scope covers monthly affiliate invoices (`/api/payments/...`, advisor link) AND the first payment of the sign-up (`adhesion_requests`).
- S4: "3 días" - ticket expiry is 3 days (`date_of_expiration`).
- S5: "Dentro de la app, Mail, WhatsApp" - the ticket (link + reference) reaches the affiliate in the app (reopenable), by email and by WhatsApp.
- S6: Settlement reuses the existing webhook path (pending -> approved, idempotent `external_ref = payment:mercadopago:<id>`); a pending ticket never posts to the ledger.
- S7 (project rules): new migration timestamp sorts after 20261124020000; no production migration/deploy without explicit authorization; tests via public interface.

## Tasks
- [x] T1 (S2,S4,S6,S7) migration: attempts table + RPC to claim/reuse open attempt per invoice and per adhesion request. Route: inline, test-first (pgTAP). Risk: item 1. Commit: bc55a73
- [x] T2 (S2,S4) server: MP Payments API client for ticket creation (idempotency key, 3-day expiry, extract `external_resource_url`/reference). Route: inline, test-first (vitest). Commit: 549aa03
- [x] T3 (S1,S2,S3,S6) server endpoints: affiliate invoice cash ticket + adhesion cash ticket, ownership re-check, reuse open attempt, webhook updates attempt status. Route: inline, test-first. Commit: 395cb1b
- [x] T4 (S1,S5) app UI: Payments.tsx cash option + ticket screen (link, reference, expiry) reopenable; AdhesionForm cash path. Route: inline, test-first. Commit: 51f2a50
- [x] T5 (S5) mail + WhatsApp delivery of the ticket, reusing payment_link_dispatches. Route: inline, test-first. Commit: fb1d2af
- [x] T6 (S1-S7) docs (MANUAL_DE_USUARIO, PRD), full vitest run, differential check of Checkout Pro paths. Route: inline. Commit: d0464d8

## Open verification (not blocking design)
- Physical test: cashier accepts the ticket shown on the phone.
- MP: commission for Payments API tickets equals Checkout rate; webhook `payment` topic fires on later approval.

## Log
- L1: necesito explorar la manera de que un afiliado pueda pagar llevando su celular hasta un rapipago y pagar en ventanilla
- L2: vamos por el enfoque hibrido
- L3: alcance = "Facturas mensuales y primer pago del alta"; vencimiento = "3 días"; canal = "Dentro de la app, Mail, WhatsApp"
