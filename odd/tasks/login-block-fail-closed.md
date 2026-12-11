# Login block fail closed

Objective: the affiliate login block never lets a cancelled affiliate in when its lookup fails, and a blocked login leaves no live session.
Branch: fix/login-block-fail-closed. Delivery: ask-on-risk. Test runner: vitest (`npx vitest run`).

## Specs

- S1 Pending item (affiliate cancellation #109 follow-up): "The client-side login block fails open when its lookup errors."
- S1 user request: "dale, arreglá el bloqueo de login".
  - In `AuthRepository.login`, when the `affiliate_cancellations` lookup for a patient returns an error, the login is rejected with "No pudimos verificar el estado de tu afiliación. Intentá de nuevo en unos minutos."
- S2 A blocked login (inactive account, effective cancellation, or failed cancellation lookup) calls `supabase.auth.signOut()` before throwing, so the session created by `signInWithPassword` does not stay valid.
- S3 user request (reply "si" to the verifier note 1 proposal: the blocked login must not leave the session stored when signOut fails): when `signOut()` returns `{ error }` or throws, the blocked login clears the stored auth session directly (`clearStoredAuthSession`) and still throws the block message. Revised per L6: `signOut({ scope: 'local' })` does not clear storage on a network failure.
- Out of scope: server-side enforcement of cancelled affiliates on API calls.

## Tasks

- [x] T1 S1,S2 inline: AuthRepository change + vitest (RED first). Commit 19b9a5d.
- [x] T2 S1,S2 delegated: independent verifier (Risk item 2, auth guard). S1 PASS, S2 PASS, no blockers.
- [x] T3 S3 inline: local sign-out fallback + vitest (RED first, GREEN 16/16). Commits 386437b, f8544c6 (storage clear).

## Log

- L1 (2026-11-21) "dale, arreglá el bloqueo de login"
- L2 (2026-11-21) Exploration: src/repositories/AuthRepository.ts:114-123 ignores the lookup error; the inactive (108-110) and cancelled (120-122) throws leave the Supabase session from signInWithPassword alive (App.tsx only clears on SIGNED_OUT).
- L3 (2026-11-21) T1 done in 19b9a5d. AuthRepository.test.ts 14/14 pass. Full suite: 1681 pass, 5 fail (VideoRoom 3, DashboardRepository 1, crypto 1), all known failures on master.
- L4 (2026-11-21) Verifier: S1 PASS, S2 PASS, no blockers. Notes: (1) auth-js 2.104.1 signOut() returns { error } instead of throwing on network/5xx and keeps the local session; rejectLogin ignores it (possible fallback: signOut({ scope: 'local' })). (2) pre-existing: the profiles self-healing branch (AuthRepository.ts:85-105) skips the inactive/cancellation checks. (3) no test for signOut failing. Auth.login.test.tsx 4/4 pass.
- L5 (2026-11-21) User: "si" (add the signOut({ scope: 'local' }) fallback). T3 done in 386437b: RED 2 failing, then GREEN; AuthRepository + Auth.login 20/20; full suite 1683 pass, 5 known master failures; tsc only the known Affiliates.cancellation.test.tsx error.
- L6 (2026-11-21) Verifier recheck of 386437b: S3 FAIL. auth-js 2.104.1 GoTrueClient.js:3167-3176: signOut sends POST /logout for every scope and returns { error } before _removeSession() unless 401/403/404, so scope 'local' does not help on a network failure (confirmed by reading the source). Correction f8544c6: new clearStoredAuthSession() in src/services/supabase.ts removes sb-*-auth-token(-code-verifier) from localStorage and sessionStorage; rejectLogin calls it when signOut fails. RED 3 failing, then GREEN; focused 25/25; full suite 1684 pass, 5 known master failures; tsc only the known error.
- L7 (2026-11-21) Verifier recheck of f8544c6: S3 PASS, no blockers. auth-js reads the session from the custom storage on every _useSession (GoTrueClient.js:2303,2322), the refresh ticker stops with no session (4173-4176), and the default key sb-<host>-auth-token matches the regex. Feature complete; push and PR pending user decision.
- L8 (2026-11-21) User: "si" (push + PR). Pushed fix/login-block-fail-closed, opened PR #128. Deploy after merge: Coolify app redeploy only.
- L9 (2026-11-21) Merged #128 as cfd47d2 (squash). User redeployed the app in Coolify; production bundle index-BGslpa1R.js contains the new lookup message and the clearStoredAuthSession regex. Done.
