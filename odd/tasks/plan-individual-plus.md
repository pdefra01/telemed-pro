# Plan Individual Plus
Objective: sell a second Individual plan ($20.000) next to the current one, with an optional all-or-nothing $5.000 discount applied by advisor/supervisor/admin when sending the payment link.
Branch: feat/plan-individual-plus. Delivery: commits per work unit, no push. Runner: `npx vitest run`, `npx supabase test db` (local).

## Specs
- S1 "necesito un nuevo plan individual que costará $ 20.000". New plan row "Plan Individual Plus", monthly_cost 20000, kind individual, payment standard, paid_months 1, max_family_members 0, offered.
- S2 "no se puede confundir con el anterior plan indivual que continua". "Plan Individual" ($14.999) stays offered; both coexist. Plan name for the new one: "Plan Individual Plus". Catalog allows one offered plan per (kind, option, tier).
- S3 Plan selection is explicit: when two Individual plans are offered the request says which one (plan id); no silent `.limit(1)`.
- S4 "con la posibilidad de hacer un descuento de $ 5000 a discrecion del asesor". All or nothing: $0 or exactly $5.000, only on plans that allow it (Plus). Granted by advisor, supervisor or admin when sending the payment link; the grantor is recorded.
- S5 Discount lasts all cycles: the recurring Mercado Pago amount and every later charge (debit invoice, cash cuota, checkout expected amount) is $15.000.
- S6 Advisor commission stays fixed (plans.advisor_commission_amount); discount does not change it.
- S7 CRM metrics (advisor_monthly_metrics) count the effective price.

## Tasks
- [ ] T1 S1,S2 DB catalog: plan_tier column, index/trigger per tier, Plan Individual Plus row + pgTAP. Route: inline.
- [ ] T2 S3 server+client plan selection by plan id + tests. Route: inline.
- [ ] T3 S4,S5,S6,S7 DB discount: plans.discounted_plan_id, hidden plan row 'Plan Individual Plus (descuento)' $15.000 (commission 7.500), grant_price_discount RPC (service role only) + pgTAP. Route: inline. Risk: item 1/5.
- [ ] T4 S4,S5 server: grant endpoint/flag on send-payment-link (roles advisor/supervisor/admin, recorded grantor), resolveSellablePlan accepts the discounted plan of an offered plan + tests.
- [ ] T5 S4 UI: "aplicar descuento" on send link + display.
- [ ] T6 S7 metrics: nothing to change if revenue reads the assigned plan price (verify).

## Log
- L1 (2026-11) "necesito un nuevo plan individual que costará $ 20.000, con la posibilidad de hacer un descuento de $ 5000 a discrecion del asesor, exploremos la implementacion de esto"
- L2 Decisions: coexists with current Individual; all-or-nothing; all cycles; commission fixed; advisors+supervisors+admin; name "Plan Individual Plus"; applied when sending the payment link; metrics use effective price.
- L3 Design change (technical, same outcome): the discount is a hidden plan row (price 15.000, fixed per plan like every other price) instead of a per-subscription amount. Every charge path (MP preapproval, checkout, debit invoice, cash cuota, coverage windows, metrics) already reads plans.monthly_cost, so none of them changes; commission stays the plan's fixed 7.500. Granting = switching the adhesion request (and an unpaid profile) to that plan, recorded with the grantor.
- L4 T1 committed 0ded733. T2 server+client done: resolveSellablePlan planId, adhesion_requests.plan_id, AdhesionForm shows both Individual cards.
