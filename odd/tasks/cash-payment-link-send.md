# Send the cash payment link (Rapipago / Pago Facil) manually and automatically
An advisor, supervisor or admin can send an affiliate a message with a link to pay their open invoice in cash; the monthly billing cycle can send it automatically. The affiliate opens the link in the app and chooses Rapipago or Pago Facil there (the cash ticket flow already merged in PRs #146-#149).

## Specs
- S1: "quiero un boton \"enviar link de pago\" para el caso efectivo en Rapipago/Pagofacil" - a button that sends the affiliate the cash payment link (WhatsApp / email, like the existing link buttons), for the cash Rapipago / Pago Facil case.
- S2: "lo de automatizar el envio de este tipo de link si lo quiero implementar" - the same kind of link is also sent automatically.
- S3: "Asesor dueño del afiliado, Supervisor del asesor, Admin" - who can use the button (same ownership guard as the existing advisor send-payment-link; admin for any affiliate).
- S4: "Al correr el ciclo mensual del admin" - the automatic send is triggered when the admin runs the monthly billing cycle (OCCBilling `runMonthlyBillingCycle`); no new scheduled job.
- S5: "Los que no tienen débito automático activo" - automatic recipients are affiliates with an issued invoice for the period and NO active automatic-debit subscription.
- S6: "Que elija el afiliado al abrirlo" - the message carries a link to the app where the affiliate chooses Rapipago or Pago Facil; no ticket is pre-created and the existing cash ticket flow is reused unchanged.
- S7 (project rules): any new migration timestamp sorts after 20261125010000; no production migration or deploy without explicit authorization; tests through the public interface; help text and docs updated.
- S8 (derived, not user text): the automatic send never sends twice for the same invoice, and one failed recipient never stops the rest.

## Tasks
- [x] T1 (S1,S3,S6) server: cash link message builder + send route for advisor/supervisor/admin (ownership guard reused, open issued invoice required, 409 if automatic debit is active, audit row in payment_link_dispatches). Route: inline/worker, test-first. Commit: 45c3118
- [x] T2 (S1,S3) UI: "Enviar link de efectivo" button in advisor Collections (PaymentLinkActions) and the admin Affiliates modal. Route: worker, test-first. Commit: dd06ffd
- [x] T3 (S2,S5,S7,S8) migration + server: idempotency table per invoice and admin endpoint that sends the links for a period to affiliates without active debit. Risk: item 1 (new table). Route: worker, test-first (pgTAP + vitest). Commit: f646614
- [x] T4 (S2,S4) UI: after the monthly cycle in OCCBilling, call the endpoint and show the summary (sent / skipped / failed). Route: worker, test-first. Commit: 0daa25f
- [ ] T5 (S1-S8) docs, full vitest, differential check of the existing send-payment-link paths. Commit: -

## Open verification (not blocking)
- Where the link points inside the app (affiliate Payments screen route) and that it works for a logged-out affiliate.
- How "active automatic debit" is read (affiliate_payment_subscriptions status in authorized / pending / payment_failed).
- Real WhatsApp / SMTP sends are never run in tests.

## Log
- L1: como se dispara ese link al afiliado?
- L2: tenemos emision de factura en algun lado?, por otra parte: quiero un boton "enviar link de pago" para el caso efectivo en Rapipago/Pagofacil, lo de automatizar el envio de este tipo de link si lo quiero implementar
- L3: quien = "Asesor dueño del afiliado, Supervisor del asesor, Admin"; disparador = "Al correr el ciclo mensual del admin"; destinatarios = "Los que no tienen débito automático activo"; red = "Que elija el afiliado al abrirlo"
