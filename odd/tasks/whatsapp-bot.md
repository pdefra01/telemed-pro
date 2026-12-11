# WhatsApp bot on the Medinex number

Objective: an LLM bot (Gemini Flash) answers inbound WhatsApp messages on the existing Medinex WAHA number: first contact, FAQ from medinexsalud.com, referral to the adhesion form or round-robin handoff to an advisor.
Branch: `feat/whatsapp-bot`. Delivery strategy: ask-on-risk. Test runner: Vitest (`npx vitest run`).

## Specs

- **S1 Entry point.** Inbound messages to the Medinex number `wa.me/5493874123873` (the link on medinexsalud.com, same number as the WAHA session) reach the bot: "Tengo la página medinexsalud.com con el vínculo a WhatsApp con el número de Medinex, ahi quiero engancharlo". Requires a WAHA inbound webhook into `server.js`; group chats, status updates and own messages are ignored. Assumption: the WAHA session is logged in with that number.
- **S2 Scope.** "Debe haber el primer contacto, aclarar dudas (basadas en la info de medinexsalud.com) y derivar al formulario de adhesion o a un asesor".
  - Answers only from medinexsalud.com content (5 services, 8 home FAQs, the disclaimer that it does not replace emergencies or in-person specialized care). No prices exist on the site, so price questions go to an advisor.
  - Adhesion referral link: `https://medinex.duckdns.org/#/adhesion?promoter=LANDING`.
- **S3 LLM provider.** "Gemini flash". The provider sits behind an interface selected by env var. The Gemini API key is a paid-tier (billing enabled) AI Studio key; the user's Google AI Plus subscription does not cover API use.
- **S4 Handoff.** "Prospecto CRM + aviso": the bot creates a CRM prospect with the name, phone and a conversation summary, notifies an advisor by WhatsApp so they contact the person, and stops replying in that chat.
- **S5 Assignment.** "Rotativo entre asesores", restricted to "Los que el admin marque": an admin toggle "Recibe leads del bot" on the advisor; only active advisors (`producers.status = 'active'`) with the toggle on enter the rotation.
- **S6 Affiliates.** "Responde con menú de afiliado": when the sender's phone belongs to an affiliate profile, the bot replies with a fixed message pointing to the app for turnos and recetas and to support for anything else, and does not run the sales flow.
- **S7 Retention and hardening.** "Bájalo a 15" (was "Borrar a los 30 días"): a daily job deletes bot conversations with no activity for 15 days and old processed message ids; the CRM prospect keeps only the summary (no message transcript). Also: an invalid BOT_LLM_PROVIDER must not stop the server, and the LLM call gets a timeout.

## Tasks

| ID | Specs | Route | Status | Commit |
|----|-------|-------|--------|--------|
| T1 | S4, S5 | inline | done (SQL not executed: no local DB; applies on prod push) | d65be74 |
| T2 | S5 | inline | done, RED 2 → GREEN 21/21 | 319052a |
| T3 | S1, S6 | inline | done, RED → GREEN 19/19 | 26dbee9 |
| T4 | S2, S3 | inline | done, RED → GREEN 5/5 | 12871af |
| T5 | S4, S5 | inline | done (in whatsappBot.js) | 26dbee9 |
| T6 | S1, S3 | inline | done | 07ac9ac |
| T7 | S7 | inline | done, RED 2+4 → GREEN, server 615/615 | (see log) |

- T1 Migration: `producers.receives_bot_leads`, prospect source `whatsapp_bot`, bot conversation state table, atomic round-robin assignment RPC. Risk: items 1 and 4 (prod migration, concurrent assignment).
- T2 Admin toggle "Recibe leads del bot" on the advisor card.
- T3 WAHA inbound webhook route with shared-secret check, message filtering, affiliate lookup and affiliate menu. Risk: item 2 (public endpoint).
- T4 LLM provider interface, Gemini adapter, medinexsalud.com knowledge prompt, structured intent (answer / adhesion / handoff).
- T5 Handoff: create the prospect through the RPC, notify the advisor via WAHA, silence the chat.
- T6 Env vars, WAHA webhook configuration and deploy docs.

## Log

- L1 (2026-11-15) "necesito montar bot sobre el whatsapp actual de Medinex"
- L2 "Debe haber el primer contacto, aclarar dudas (basadas en la info de medinexsalud.com) y derivar al formulario de adhesion o a un asesor"
- L3 (2026-11-16) LLM provider: "Gemini flash". User has "una suscripción google ai plus"; verified it does not include Gemini API usage, so a billed AI Studio API key is needed.
- L4 Handoff: "Prospecto CRM + aviso (Recommended)".
- L5 "Tengo la página medinexsalud.com con el vínculo a WhatsApp con el número de Medinex, ahi quiero engancharlo"
- L6 Assignment: "Rotativo entre asesores"; rotation: "Los que el admin marque (Recommended)".
- L7 Affiliates: "Responde con menú de afiliado".
- Risks noted: WAHA is unofficial; heavy automated replies may get the number banned, and it is the same number that sends recetas.
- L8 Assumptions (not asked): staff profiles (advisor/doctor/admin phone) get no bot reply, since advisors receive the lead notices from this number; the bot resumes 7 days after a handoff; affiliate messages are not stored; affiliate menu at most every 12 h; at most 10 bot replies per chat per hour; emergencies → 107/911.
- L9 Evidence: server suite 606/606; ProducersAdmin 21/21; DashboardRepository.test.ts fails on master too (pre-existing); tsc error in Affiliates.cancellation.test.tsx pre-existing. WAHA docs (context7): HMAC sha512 header X-Webhook-Hmac, global env WHATSAPP_HOOK_URL/EVENTS/HMAC_KEY, GET /api/{session}/lids/{lid}. prospects_source_check name confirmed in prod (read-only).
- L10 Branch size ~1136 lines (> 400): delivery chain strategy pending the user's choice. review assess: high (item 2 escalated); independent verifier launched.
- L11 Verifier: S1-S4, S6 covered; S5 reuse branch partial. Blocker: hourly cap broken under flood (probe 60 msgs → 50 replies). Correction 157cc19: bot_reply_times column, reuse only by an advisor still in rotation, links stripped from advisor notice, foreign phones with + for SQL, Gemini thinkingBudget 0. Recheck: flood regression test 10/10, server 608/608. Open advisories: whatsapp_bot_inbound has no pruning; failures after markInbound are not retried.
- L12 Native review (risk, resilience, reliability) granted by user, approved and acknowledged (lineage review-d638ab43f4c2bb6f, authority burned). Non-blocking follow-ups: unknown-contact message text stored without retention (R1-001); links kept in prospect name/notes (R1-002); handoff not atomic if final reply/save fails (R3/R4); message marked before processing, lost on transient failure (R3/R4); no Gemini timeout (R4); invalid BOT_LLM_PROVIDER throws at server start (R4); contact_kind full scan on profiles (R4); unresolved @lid treated as unknown (R3); createSupabaseBotStore untested (R3).
- L13 (2026-11-16) Retention: "Borrar a los 30 días (Recommended)" → S7/T7.
- L14 T7 committed: retention job (30d conversations, 7d inbound ids), CRM notes summary-only with links stripped, 20s LLM timeout, provider error no longer stops the server. Server suite 615/615.
- Next: user: Gemini key, migration push authorization, Coolify/WAHA env.
- L14 (2026-11-16) User: "Bájalo a 15" → S7 retention 30 → 15 days, on PR #119.
