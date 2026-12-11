# Prescriptions-only plan

Objective: a sellable plan without video consultations whose affiliates request prescriptions from a doctor, plus a prescription-request flow open to every active affiliate.
Branch: `feat/prescriptions-only-plan` (not created yet). Delivery: ask-on-risk, expected chained PRs (one per task). Test runners: Vitest (`npx vitest run`), pgTAP (`npx supabase test db`).
Status: PLANNED, implementation not authorized yet ("deja armado el plan, yo te aviso cuando implementamos").

## Specs

- **S1 Plan.** "poder tener un plan de solo solicitudes de recetas al medico". A new `plans.plan_scope` column ('full' | 'prescriptions_only'), orthogonal to `plan_kind`, so both "Recetas Individual" and "Recetas Familiar" can exist. Existing plans become 'full'. Editable in `src/pages/admin/PlanFormModal.tsx`; the `guard_plan_in_use` trigger must treat it as a term of the plan.
- **S2 Price.** "va a tener un valor diferente al de los planes actuales en principio". Each scope is its own `plans` row with its own `monthly_cost` and `advisor_commission_amount`; no hardcoded prices.
- **S3 Sale.** The offered-plan unique index (`20260920020000_new_plan_catalog.sql:57-59`, one offered plan per kind + payment option) includes `plan_scope`. `resolveSellablePlan` (`server/pricing.js:34-68`) filters by scope as well, and `src/pages/AdhesionForm.tsx` lets the person choose full or prescriptions-only and sends it. The Mercado Pago integration itself does not change; the amount still comes from the chosen plan.
- **S4 No consultations.** Affiliates on a 'prescriptions_only' plan (or family members inheriting it) cannot book appointments: blocked server-side in the INSERT branch of `guard_appointment_writes` (`20261122010000_appointments_write_guard.sql`) and hidden in the patient booking UI (`src/pages/patient/PatientDashboard.tsx:1230-1249`). Check `createDemoAppointment` (`AppointmentRepository.ts:240-279`) as a second insert path.
- **S5 Request flow, for everyone.** "si, los afiliados con plan completo tambien podrian pedir solo recetas". Any active affiliate (any plan) can request a prescription: new table `prescription_requests` with status pending | issued | rejected and RLS. Assumptions (proposed, not confirmed): the titular or a family member can request; fields medication, dose, reason; optional attachment in the private `medical-documents` bucket (sign on read); no monthly request limit.
- **S6 Doctor inbox.** The doctor sees requests, issues the prescription through the existing `issue-prescription` edge function (linking it to the request), or rejects with a reason. The patient gets a notification with the result.
- **S7 Routing, configurable.** "hacelo parametrizable" / "global". One global setting in `system_settings` (key/JSONB table): 'pool' (any doctor takes requests from a shared inbox) or 'assigned' (only the affiliate's assigned doctor sees them). Needs a new affiliate → assigned doctor relation and an admin screen to assign doctors and switch the mode. Fallback (proposed): with 'assigned', a request whose affiliate has no assigned doctor, or whose doctor is inactive, goes to the shared inbox.
- Out of scope: monthly request quota enforcement, changes to the Mercado Pago integration.

## Tasks

| ID | Specs | Route | Status | Commit |
|----|-------|-------|--------|--------|
| T1 | S1-S4 | inline | pending | — |
| T2 | S5 | inline | pending | — |
| T3 | S6-S7 | inline | pending | — |

Risk notes: T1 changes a CHECK/unique index on `plans` and the sale path (item 3, contracts; item 1 if existing rows are backfilled); T2/T3 add RLS and storage policies (item 2, security). Each needs an independent verifier.

## Log

- L1 2026-11-24 user: "necesito otro feature: poder tener un plan de solo solicitudes de recetas al medico, exploremos esto a ver que plan armamos"
- L2 2026-11-24 exploration findings: plans only gate billing (price, family size, pharmacy discount); consultation quota is display-only and booking never checks the plan; patients cannot request prescriptions today (no table, status or UI); `issue-prescription` is doctor-only and supports no appointment; plan kinds and payment options are hardcoded in DB CHECKs, `server/pricing.js` and `AdhesionForm.tsx`.
- L3 2026-11-24 user: "va a tener un valor diferente al de los planes actuales en principio"
- L4 2026-11-24 asked pool vs assigned doctor; user: "hacelo parametrizable"
- L5 2026-11-24 asked global vs per plan; user: "global"
- L6 2026-11-24 asked if full plans can also request; user: "si, los afiliados con plan completo tambien podrian pedir solo recetas"
- L7 2026-11-24 user asked why checkout changes; answered: only plan selection (`resolveSellablePlan` picks by kind + payment option and would be ambiguous), not the payment integration.
- L8 2026-11-24 user: "deja armado el plan, yo te aviso cuando implementamos". Next step: on go-ahead, branch `feat/prescriptions-only-plan` from master and start T1 with RED tests.
