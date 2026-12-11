# vercel-migration
Migrate Medinex (React/Vite + Express `server.js`) from Coolify to Vercel, in stages. Plan only until the user authorizes implementation.

## Specs
- S1: "lo ideal es que no queden en coolify" (nothing may remain on Coolify; WAHA and LiveKit must move elsewhere).
- S2: "ideal hobby" -> decided: Vercel Pro (commercial use via MercadoPago; Hobby ToS and daily-only cron).
- S3: "supabase" -> recurring jobs run on Supabase (`pg_cron` + `pg_net`), not Vercel Cron.
- S4: WhatsApp gateway: WAHA on Fly/Railway (no code change). Cloud API is an optional later phase.
- S5: Own domain (not duckdns): portal.medinexsalud.com (CNAME on Hostinger DNS to Vercel; root site and mail untouched).
- S6: Staged cutover: front first, then API, then jobs.
- S7: Production migrations, deploys and env changes require explicit user authorization (CLAUDE.md).

## Tasks
- [ ] T1 (S6) Phase 1: Vercel project, Vite build, VITE_* env, `vercel.json` rewrite `/api/*` to current backend. Route: inline.
- [ ] T2 (S1) LiveKit Cloud: new keys, `VITE_LIVEKIT_URL`, LIVEKIT_API_KEY/SECRET. Route: inline.
- [ ] T3 (S4) WAHA container on Fly/Railway; update WHATSAPP_GATEWAY_* and webhook HMAC. Route: inline.
- [ ] T4 (S6) Phase 2: split `server.js` into `app.js` (no listen/jobs) + `server.js`; Vercel function entry; remove `express.static`; verify raw-body webhooks (WAHA, MercadoPago). Risk: item 3/5.
- [ ] T5 (S6) Shared rate-limit store (replace in-memory `express-rate-limit`). Route: inline.
- [ ] T6 (S3) Phase 3: convert each `start*Job` and the orphan DNI sweep into idempotent protected endpoints or edge functions, scheduled by `pg_cron`/`pg_net`. Audit `whatsappSessionMonitor` and `adhesionActivationRecovery` for in-memory state. Risk: item 1/4 (money, messages).
- [ ] T7 (S5, S7) Phase 4 cutover: domain, MercadoPago and WAHA webhook URLs, `PUBLIC_APP_URL`, `BOT_ADHESION_URL`, Supabase Auth redirect URLs, CORS; disable Coolify jobs before enabling new ones; keep Coolify as rollback. Risk: item 5.
- [ ] T8 (S1) Phase 5: update CLAUDE.md Deploy section, replace COOLIFY_DEPLOYMENT.md, decide on Dockerfile; shut down Coolify.

## Log
- L1: "analiza el proyecto y hagamos un plan para migrar a vercel"
- L2: "1_ lo ideal es que no queden en coolify  2_ ideal hobby"
- L3: "3_ supabase"
- L4: Decisions: WAHA on Fly/Railway; Vercel Pro; own domain; staged cutover.
- L5: "me voy por portal.medinexsalud.com" (root medinexsalud.com is an existing Hostinger site, so the app uses a subdomain).
