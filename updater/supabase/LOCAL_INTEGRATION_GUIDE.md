# Local Supabase Integration Environment (HitzQMS-Updater)

> **Never link or deploy to production Supabase from a developer workstation.**
> This environment targets `http://127.0.0.1:54321` (`project_id = "hitzqms-updater-local"`).

## 1. Automated Zero-Dependency Integration Suite (Runs Locally & in CI)

Executes the actual TypeScript Edge Function handlers (`updater-manifest`, `updater-authorize`, `updater-signed-url`, `updater-status`, `updater-publish-release`, and `_shared/updaterAuth.ts`) plus SQL schema verification against a local in-memory PostgreSQL + Private Storage engine:

```powershell
node updater/supabase/tests/edgeFunctionsIntegration.test.js
```

## 2. Full Docker / Supabase CLI Local Stack (On Staging Workstation with Docker)

1. Start local Supabase using the isolated updater config:
   ```powershell
   supabase start --workdir updater
   ```
2. Apply the M2 schema migration and local-only synthetic test seed:
   ```powershell
   supabase db reset --workdir updater
   psql "postgresql://postgres:postgres@127.0.0.1:54322/postgres" -f updater/supabase/seed.local.sql
   ```
3. Serve all five Edge Functions locally:
   ```powershell
   supabase functions serve --workdir updater --no-verify-jwt
   ```
4. Verify direct public/anon access to `qms-universal-releases` fails (HTTP 400/401/403), while short-lived signed URLs minted by `updater-signed-url` succeed for the authorized installation only.
5. Tear down when done:
   ```powershell
   supabase stop --workdir updater
   ```
