# Cash payment (Rapipago / Pago Facil) without a pre-issued invoice
The affiliate can pay the cuota in cash with no invoice issued beforehand; the invoice is issued afterwards, when the payment is credited. Extends the cash ticket flow merged in #146-#149 and the link sending of #150-#154, which today REQUIRE an invoice with status 'issued'.

## Specs
- S1: "estamos suponiendo que el afiliado debe tener una factura, no quiero eso, que se emita la factura posteriormente" - cash ticket, manual link and automatic link must work with NO issued invoice; the invoice is issued when the payment is credited.
- S2: "El costo mensual de su ventana de cobertura" - the amount of a cuota without invoice is the one the monthly cycle would post for that period (window `monthly_cost_snapshot` for a paid month, 0 for a bonus month = nothing to pay). The ticket amount and the invoice later issued come from the SAME computed value.
- S3: "El más antiguo impago" - one ticket covers the oldest unpaid period; when it is paid the next one is offered.
- S4: "A todo afiliado con plan que deba el período" - the automatic send of the monthly cycle reaches every affiliate with a plan who owes the period and has no active automatic debit, no longer depending on an existing invoice (keeps the checkbox and dryRun).
- S5 (derived): an existing issued invoice is still used when present (same amount). An invoice created at payment time uses the same charge ref as the cycle (`charge:affiliate:<id>:<period>`) and the unique (entity_type, entity_id, period), so a later cycle reuses it and never duplicates the charge.
- S6 (derived, safety): never for cancelled or suspended affiliates, never with an active automatic debit, never opens a coverage window twice (profile row lock), never posts a payment twice (idempotent external_ref).
- S7 (project rules): any new migration timestamp sorts after 20261126010000; no production migration or deploy without explicit authorization; tests through the public interface; help text and docs updated; pgTAP only specific files (never doctor_patient_chart_data), never call functions as anon inside throws_ok.

## Tasks
- [x] T1 (S2,S3,S6) DB: service-role RPC computing the oldest unpaid period + amount for a profile (existing issued invoice first, else window-based exactly as the cycle classifies; null when nothing owed: bonus, expired window, no plan, cancelled/suspended, active debit). pgTAP. Risk: item 1. Commit: c3adb13
- [x] T2 (S1,S5,S6) DB: RPC that, for a payment with no invoice, issues the invoice (upsert by period, charge movement with the cycle's charge ref, window only if none, profile lock) and settles through post_payment_movement_from_webhook; cash_payment_attempts gets a profile+period target. pgTAP. Risk: item 1. Commit: ac91b72
- [x] T3 (S1,S3,S5) server: webhook correlation for a no-invoice reference (e.g. `affiliate:<profileId>:period:<YYYY-MM>`) calling T2; cash ticket endpoint without invoiceId; GET owed endpoint for the Payments screen. Risk: item 1 + item 3 (shared webhook, needs a differential check against master). Commit: ecc658b
- [x] T4 (S1,S4) server: manual cash link and the automatic campaign stop requiring an issued invoice and use the T1 rule. Commit: 553c871
- [x] T5 (S1,S3) UI: Payments.tsx offers cash when something is owed (no pendingInvoice needed). Commit: 42c4845
- [ ] T6 (S1-S7) docs (manual, PRD, instructivo), full vitest, differential check of handlePaymentSettlement, native review (risk) and independent verifier. Commit: -

## Open verification (not blocking)
- Exact classification of paid / bonus / expired periods and block-mode plans (prepaid_6, prepaid_12): read src/services/CoverageWindowBilling.ts before T1; the RPC must reproduce it.
- That the later monthly cycle reuses an invoice created at payment time (unique (entity_type, entity_id, period)).

## Log
- L1: estamos suponiendo que el afiliado debe tener una factura, no quiero eso, que se emita la factura posteriormente
- L2: monto = "El costo mensual de su ventana de cobertura"; período = "El más antiguo impago"; envío masivo = "A todo afiliado con plan que deba el período"
