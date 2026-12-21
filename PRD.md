# Product Requirements Document (PRD) - TeleMed Pro

## Overview
TeleMed Pro is a high-end, premium telemedicine platform designed for doctors and patients. It prioritizes "Cinematic/Zen Dark" aesthetics, robustness, and a seamless user experience.

## Core Values
1. **Premium Aesthetics**: Every screen must feel expensive, professional, and "Zen" (Dark mode, glassmorphism, teal/emerald accents).
2. **Robustness**: The platform must be reliable under high load and varying network conditions.
3. **Privacy & Security**: HIPAA-compliant standards, encrypted connections, and clear visual indicators for patients.

### 1. Scaling & Concurrency (Critical)
- **Simultaneous Attention**: The platform must support concurrent sessions for many patients and doctors.
- **Robust Infrastructure**: The architecture (Supabase + LiveKit) must handle multiple rooms and high-traffic periods without degradation.
- **Doctor Multi-tasking**: Doctors must have tools to manage their queue while in a consultation (Waiting Room awareness).

### 2. Patient Experience
- **Zen Dark Dashboard**: Unified panel for medical history, payments, and appointments.
- **Premium Video Consultation**: High-fidelity video with HUD-style technical indicators (latency, signal strength).
- **Digital Credential**: Refractive/Glassy ID for quick identification.

### 3. Doctor Experience
- **Clinical Command Center**: Unified workspace with real-time patient queue and HUD overlays.
- **Post-Consultation Workflow**: Fast, AI-assisted registration of clinical evolution and prescriptions.

## 4. Administrative & Business Rules (Operational Command Center)

### 4.1. Subscription & Affiliate Management

- **Membership Model**: Patients pay a monthly fee (mensualidad) or prepay a fixed term. Prices are fixed per plan row; there are no discount formulas.
- **Plan Catalog** (5 sellable plans, unlimited consultations on both plan kinds):

| Plan / payment option | Price | Coverage |
|---|---|---|
| Individual (any method, month to month) | $14.999 | Titular only |
| Familiar standard (debit, QR auto debit, cash, transfer, Rapipago, link) | $49.999 | Titular + up to 4 |
| Familiar, credit-card auto debit | $39.999 / month | Titular + up to 4 |
| Familiar prepaid semester | 6 x 39.999 = $239.994 | 6 + 1 months, price frozen |
| Familiar prepaid annual | 12 x 39.999 = $479.988 | 12 + 2 months, price frozen |

- **Individual**: no payment-method question and no prepaid option; it is a monthly Mercado Pago subscription. The former 20% debit discount no longer exists.
- **Mandatory Mercado Pago step**: every sign-up ends in a Mercado Pago step, whatever the plan or payment option. The affiliation is not completed if the payment link cannot be created: the form shows an error and a "Reintentar" that repeats only the Mercado Pago call for the same request (never a second request). If Mercado Pago secrets are missing the endpoints return 503 and sign-ups cannot complete.
  - **Subscription (recurring preapproval)**: Individual, Familiar credit-card auto debit, debit and QR auto debit (monthly), and prepaid semester/annual as a recurring charge every 6 / 12 months (monthly price x months = $239.994 / $479.988). The 6/12-month recurrence is not explicitly documented by Mercado Pago and is unverified until the first real call.
  - **Checkout Pro first-period payment**: Familiar with cash, transfer, Rapipago and link; later periods are invoiced. The `payment` webhook (external reference `adhesion:<id>:checkout`) records the payment (including the amount actually paid) on the adhesion request and posts it into the affiliate ledger through the idempotent service-role RPC `post_adhesion_checkout_payment`: first invoice of the current month, charge and payment movements, invoice marked paid only when payments cover it, `plan_status` active, and a coverage window opened only if the affiliate has none (an existing one is never extended). Whichever happens second posts it: the webhook when the request is already approved, or approve-adhesion when the payment arrived first. RPC errors are retried by the deferred reconciliation (`ledger_post_failed`); business refusals (e.g. affiliate without a plan) go to admin review (`ledger_not_posted`, `needs_admin`). An overpayment leaves a credit; an existing invoice total is never changed.
- **Cash ticket (Rapipago / Pago Fácil)**: cash is the hybrid exception to Checkout Pro. The ticket is created server-side through the Mercado Pago Payments API (`payment_method_id` `rapipago` | `pagofacil`, `date_of_expiration` = 3 days, idempotency key derived from the attempt id) so its URL and reference can be stored and reopened. It covers monthly affiliate invoices (status `issued`, caller must own the invoice) and the first payment of a sign-up. The sign-up form offers Rapipago; Pago Fácil is available from the affiliate Payments screen. Details in 4.3.
- **Plan Duration**: Each plan defines a billed duration in months (`paidMonths`) plus an optional free duration (`bonusMonths`) added on top (e.g. the annual prepaid is 12+2 = 14 months for the price of 12).
- **Price Changes**: A change is a new plan version and applies to new sign-ups only. A plan in use cannot change price or terms (DB trigger); offering a new version automatically withdraws the previous one (`is_offered`). Affiliates keep the plan and price they signed up with.
- **Admin Plans Page**: Shows kind, payment option, offered flag, price, months, size and advisor commission. In-use plans are read-only and expose a "Crear nueva version" action that prefills a draft.
- **Public Adhesion Form**: Driven by the offered plan rows; the family section appears only for Familiar (max 4). The "PROMOCION AGOSTO" banner was removed.
- **Grace vs. Block**: The system must allow admins to toggle between "Grace Period" and "Immediate Blocking" for non-payment.
- **Affiliate Roster (Padrón)**: Supports individual registrations and bulk imports (CSV/Excel) for corporate agreements (convenios).
- **Cancellations**: Supports both immediate termination or end-of-month expiration.
- **Family Groups**: Membership includes the primary affiliate plus their 1st-degree family group.

### 4.2. Consultations & Quotas
- **Consultations**: Both plan kinds include unlimited consultations (`is_unlimited`). The quota mechanism remains available for plans configured with a finite number.
- **Over-quota logic**: Beyond the quota, consultations follow the standard pricing or a discounted rate (TBD).
- **Coverage Window**: Assigning a plan to an affiliate (or family group) for the first time opens a coverage window — a snapshot of period start, expiration date (derived from the plan's `paidMonths` + `bonusMonths`), and granted quota. This snapshot, not the live plan, is the source of truth for quota and expiry: editing a plan later never retroactively changes coverage already granted to an affiliate mid-window.
- **Explicit Coverage States**: The system always reports one of three states — active (with real remaining quota), expired (never reports leftover quota from an expired window as available), or no window yet (plan assigned but coverage never opened) — instead of fabricating a number.
- **Manual Renewal**: Once a window expires, an admin can trigger an explicit "Renovar Cobertura" action from the affiliate roster to open a fresh window sourced from the affiliate's currently assigned plan and reset consumed quota. There is no automatic renewal (no scheduler yet) — it is always a deliberate admin action.

### 4.3. Payment & Billing
- **Hybrid Payments**: Every new sign-up goes through Mercado Pago (subscription or Checkout Pro, see 4.1); manual reconciliation via bank file imports remains available for later periods and other gateways.
- **Cash Tickets (Rapipago / Pago Fácil)**:
  - Endpoints: `POST /api/payments/cash-ticket` (authenticated, own invoice) and `POST /api/adhesion/cash-ticket` (public, sign-up first payment).
  - `cash_payment_attempts` table: at most one open (`reserved` | `pending`) attempt per invoice / adhesion request (partial unique indexes), storing ticket URL + reference + expiry. The slot is claimed through `claim_cash_payment_attempt` before calling Mercado Pago; a repeated request re-serves the stored ticket instead of creating another, and an already-paid target returns 409. A failed Mercado Pago call releases the slot. Service-role access only (admins can read).
  - Status mirroring: the `payment` webhook mirrors approved / rejected / cancelled / expired onto the attempt via `sync_cash_payment_attempt_status` (idempotent; a settled attempt is never overwritten).
  - Settlement is unchanged: the existing webhook posts to the ledger, keyed by `external_reference` `affiliate:<id>:invoice:<id>` or `adhesion:<id>:checkout`. A pending ticket never posts; credit is not instant, it follows the counter payment.
  - Delivery: on a newly created ticket (never on re-serve) the link and reference are sent by email and WhatsApp, best effort (`sendCashTicketDelivery`); a delivery failure never fails the request and the ticket stays reopenable in the app.
  - Deploy (manual, in order): apply migration `20261125010000_cash_payment_attempts.sql`, then redeploy the app in Coolify. No edge function changes.
- **Cash Link Send (Rapipago / Pago Fácil)**: sends the affiliate a link to the Payments screen (`/#/payments`, login required) where the affiliate picks Rapipago or Pago Fácil; no ticket is created and no Mercado Pago call is made (the cash ticket flow above is reused unchanged).
  - Manual routes: `POST /api/advisor/affiliates/:id/send-cash-link` (advisor owner or the advisor's supervisor, via `authorizeAdvisorAccess`) and `POST /api/affiliates/:id/send-cash-link` (admin, any affiliate). Body `{ channel: 'whatsapp' | 'email' | 'copy' }`; `copy` returns the URL. Requires an `issued` invoice (409 otherwise) and no active automatic debit (409). A missing valid phone/email returns 422, a failed delivery 502. Every attempt that passes the guard and preconditions is audited in `payment_link_dispatches` (actor, profile, channel, delivered).
  - Campaign route: `POST /api/admin/billing/send-cash-links` (admin). Body `{ period: 'YYYY-MM', dryRun?: boolean }`. Processes at most 500 issued affiliate invoices of the period (`truncated` flags the cut). Summary: `total`, `sent`, `skipped`, `failed`, `already_notified`, `excluded_active_debit`, `truncated`; with `dryRun` nothing is claimed or sent and masked `candidates` are returned. The admin UI calls it after `runMonthlyBillingCycle` when the (default-on) OCCBilling checkbox is checked; invoices are only issued by that admin cycle, there is no scheduled job. A campaign failure never changes the cycle result.
  - Recipients: affiliates with an `issued` invoice for the period and no active automatic debit, i.e. no `affiliate_payment_subscriptions` row with status `authorized` or `payment_failed` (fails closed if the check errors). Both email and WhatsApp are attempted; one delivered channel counts as `sent`, none attempted as `skipped` (no contact), all attempted failed as `failed`.
  - `cash_link_notifications` table: one row per invoice (`UNIQUE(invoice_id)`), statuses `sending` | `sent` | `failed` | `skipped` with per-channel `email_status` / `whatsapp_status`. `claim_cash_link_notification` (atomic, idempotent per invoice) returns true only for a new row, a `failed` row, or a `sending` row stale for more than 10 minutes; `finish_cash_link_notification` moves a `sending` row to its outcome. Service-role access only (admins can read). Recipients are processed sequentially and one failure never stops the rest.
  - Deploy (manual, in order): apply migration `20261126010000_cash_link_notifications.sql`, then redeploy the app in Coolify. No edge function changes.
- **Billing Methods**: Supports billing by **Individual Affiliate** and by **Agreement (Convenio/Company)**.
- **Tax Engine**: Must account for local and national taxes (IVA, IIBB, etc.) in invoice generation.
- **Accounting Export**: Ability to generate accounting records/exports for external accounting firms (Estudio Contable).
- **Revenue Tracking**: Admin must have real-time visibility into MRR (Monthly Recurring Revenue) and delinquency (morosidad).

### 4.4. Duplicate Prevention & Identity Validation (Adhesion Requests)
- **Problem Solved**: The public adhesion form previously had no duplicate-prevention logic and did not collect the CUIL (Argentine tax/labor ID), which led to duplicate affiliate registrations and manual data cleanup.
- **Identifiers Collected**: The titular and each family member (up to 4 per request) now provide both DNI and CUIL.
- **Duplicate Checks**: On submission, both DNI and CUIL are checked independently — a match on either one is enough to block the request — against active affiliates, existing family members, and pending adhesion requests. Requests where the only match is a previously **rejected** application are allowed to resubmit.
- **Enforcement**: Primary validation runs at the application layer (`POST /api/adhesion/check-duplicates`); the database enforces the same rules with unique indexes and triggers, so they hold even under race conditions.
- **Identity Rules (DB)**: A DNI/CUIL exists once across affiliates and family members (never in two plans or groups). A titular phone is unique (normalized with `normalize_ar_phone()`). Family size is capped by the titular's plan (0 for Individual, 4 for Familiar).
- **Known Limitations**: Two people sharing a phone cannot each take Individual (accepted). A CUIL is not cross-matched against another person's DNI.

## Technical Stack
- **Frontend**: React 19, TypeScript, Vite, React Router 7.
- **Styling**: Vanilla CSS (Cinematic/Zen Dark system).
- **Backend**: Supabase (Auth, DB, Real-time).
- **Video**: LiveKit.
- **AI**: Gemini (for medical notes assistance).

## 5. Advisor Experience (Perfil Asesor)

### 5.1. Dashboard del Asesor
- **Indicadores de Venta**: Panel visual que muestra las adhesiones capturadas por el asesor mediante su código/ID de promotor, permitiéndole dar seguimiento a sus comisiones e ingresos acumulados.
- **Comisión fija por plan**: La comisión es un monto fijo por plan vendido (Individual $7.500, Familiar $25.000, semestral $30.000, anual $35.000). El `commission_rate` del asesor ya no la escala.
- **Cartelera de Anuncios**: Sección para visualizar comunicaciones, instructivos y cambios operativos enviados por la Gerencia y la Administración.
- **Autogestión**: Panel que permite al asesor actualizar sus datos personales (teléfono, domicilio, correo) y gestionar su contraseña de forma segura.

---

## Pendientes Prioritarios (Backlog)

1. **[PENDIENTE] Perfil "Asesor"**:
   - Diseñar esquema de base de datos para registrar métricas de ventas y comisiones asociadas a promotores.
   - Implementar panel de control visual para asesores con indicadores de rendimiento (KPIs).
   - Crear sistema de anuncios administrativos/gerenciales en el Operational Command Center con destino a la cartelera del Asesor.
   - Desarrollar la autogestión de perfil y datos personales en la interfaz de asesor.
