# Isolated Windows Staging Verification Runbook (HitzQMS Universal + HitzQMS-Updater)

> **Isolation Rule:** Run exclusively on a dedicated, isolated Windows 10/11 x64 staging VM connected only to the staging/local Supabase test project. **Never** run against production branches, live IBCC workstations, or production Supabase.

---

## Prerequisites

1. Clean Windows 10/11 x64 VM snapshot (`SNAPSHOT-CLEAN-OS`) with >= 20 GB free disk space.
2. Internal staging installer bundle downloaded from the `qms-staging-packaging.yml` GitHub Actions run (`HitzQMS-Setup-v<ver>-x64.exe`, signed with **staging-only** Authenticode & Ed25519 keys).
3. Local/staging Supabase instance running `20261209000001_updater_infrastructure.sql` + all five Edge Functions (`updater-manifest`, `updater-authorize`, `updater-signed-url`, `updater-status`, `updater-publish-release`).
4. Staging test certificate imported into VM `LocalMachine\Root` (staging VM only) so `WinVerifyTrust` validates the staging Authenticode chain.

---

## Phase 1 — Fresh Installation Verification

1. Restore `SNAPSHOT-CLEAN-OS`. Confirm `C:\ProgramData\HitzQMS` does not exist.
2. Run staging `HitzQMS-Setup-v2.0.0-x64.exe` → choose **Fresh Main Server**.
3. Run the automated verifier in pre-reboot fresh mode:
   ```powershell
   powershell -NoProfile -ExecutionPolicy Bypass -File updater\staging\verify-staging-updater.ps1 -Phase fresh
   ```
4. Confirm:
   - `C:\Program Files\HitzQMS\resources\updater\HitzQMS.Updater.Service.exe` exists.
   - `C:\Program Files\HitzQMS\resources\installer\updater\install-updater-service.ps1` exists.
   - `C:\Program Files\HitzQMS\resources\updater\config\updater-config.production.template.json` exists.
   - Windows Services `HitzQMS-PostgreSQL` and `HitzQMS-Updater` are `Running`.
   - `HitzQMS-Updater` runs under `LocalSystem` (`NT AUTHORITY\SYSTEM`), startup `Automatic (Delayed Start)`, with failure recovery enabled.
   - `C:\ProgramData\HitzQMS\updater` ACLs permit only `NT AUTHORITY\SYSTEM` and `BUILTIN\Administrators`.
   - `http://127.0.0.1:5200/api/health` returns `200 OK` with `db.connected = true`.

---

## Phase 2 — Seed Existing Data, Cloud Sync Disabled & DPAPI Verification

1. Create sample tickets, counters, `sync_outbox` rows, and `head_office_sync_delivery` rows in local PostgreSQL (`hospital_qms`).
2. Confirm `C:\ProgramData\HitzQMS\vault\branch_installation.dpapi` and `C:\ProgramData\HitzQMS\branch-identity.json` exist; record their SHA-256 hashes and PostgreSQL table row counts.
3. Set `QMS_DISABLE_CLOUD_SYNC=1` in `C:\ProgramData\HitzQMS\.env` to prove the updater operates independently when operational cloud sync is disabled.
4. Provision a unique staging updater credential (`inst-staging-vm-01`) into `C:\ProgramData\HitzQMS\updater\vault\updater_credential.dpapi` under `NT AUTHORITY\SYSTEM` (DPAPI `CurrentUser`), and place the staging `updater-config.json` with the pinned **staging** Ed25519 public key and staging Supabase URL.
5. Verify DPAPI isolation:
   - Attempt to decrypt `updater_credential.dpapi` from an interactive Administrator PowerShell session → **MUST FAIL** (`CryptographicException` — proves `CurrentUser` DPAPI bound to `S-1-5-18`).
   - Confirm `HitzQMS-Updater` running under `NT AUTHORITY\SYSTEM` loads `updater_credential.dpapi` cleanly without touching `C:\ProgramData\HitzQMS\vault\branch_installation.dpapi`.

---

## Phase 3 — Existing Installation Upgrade & Verified Full PostgreSQL Backup

1. Run staging upgrade installer (e.g. `HitzQMS-Setup-v2.0.1-x64.exe`) in **Upgrade Existing Main Server** mode.
2. Run verifier in upgrade mode:
   ```powershell
   powershell -NoProfile -ExecutionPolicy Bypass -File updater\staging\verify-staging-updater.ps1 -Phase upgrade
   ```
3. Confirm:
   - `C:\ProgramData\HitzQMS\upgrade-backups\pre-upgrade-*\manifest.json` exists with `pgDumpSucceeded = true`, `backupCompleteness = "complete"`, `excludedTables = []`, and dump file SHA-256 matches `dumpSha256`.
   - `HitzQMS-PostgreSQL` remained intact; all seeded ticket, `sync_outbox`, and `head_office_sync_delivery` row counts match pre-upgrade counts.
   - `vault\branch_installation.dpapi`, `branch-identity.json`, `credentials.json`, and `updater\vault\updater_credential.dpapi` SHA-256 hashes are identical to pre-upgrade values.
   - `QMS_DISABLE_CLOUD_SYNC=1` was preserved in `.env`.

---

## Phase 4 — Actual Windows Reboot Persistence Test

1. Perform an actual OS reboot of the staging VM:
   ```powershell
   Restart-Computer -Force
   ```
2. Wait 90 seconds after Windows reaches the login screen (allowing `delayed-auto` start of `HitzQMS-Updater`).
3. Run verifier in post-reboot mode:
   ```powershell
   powershell -NoProfile -ExecutionPolicy Bypass -File updater\staging\verify-staging-updater.ps1 -Phase post-reboot
   ```
4. Confirm:
   - `HitzQMS-PostgreSQL`, `HitzQMS-Backend` scheduled task, and `HitzQMS-Updater` are all running automatically after reboot.
   - `http://127.0.0.1:5200/api/health` returns `200 OK` with `cloudSync.disabled = true`.

---

## Phase 5 — Automatic Remote Update Check, Installation & Health Verification

1. Publish a staging-signed update (e.g. `2.1.0`) to the staging Supabase `pilot` cohort via `updater-publish-release`.
2. Ensure no active waiting tickets or active counters exist and the VM local clock is inside the configured maintenance window (`StartHourLocal`–`EndHourLocal`).
3. Allow `HitzQMS-Updater` to perform its scheduled jittered poll automatically (do not manually launch the installer).
4. Run final verifier:
   ```powershell
   powershell -NoProfile -ExecutionPolicy Bypass -File updater\staging\verify-staging-updater.ps1 -Phase post-update -ExpectedVersion "2.1.0"
   ```
5. Confirm:
   - `C:\ProgramData\HitzQMS\updater\logs\update-attempts.jsonl` contains an `InstalledAndVerified` record with `OperationalCloudSyncDisabled = true`, `PostgreSqlPreserved = true`, `DatabasePreserved = true`, `VaultPreserved = true`.
   - `C:\ProgramData\HitzQMS\updater\state\updater-state.json` records `LastInstalledVersion = "2.1.0"`, `RecoveryPending = false`, `ConsecutiveFailures = 0`.
   - `C:\ProgramData\HitzQMS\updater\retained-installers\` retains the verified installer.
   - A verified complete PostgreSQL backup (`backupCompleteness = "complete"`) was created immediately before installer execution.
   - `http://127.0.0.1:5200/api/health` reports version `2.1.0` and `db.connected = true`.
   - `updater_status_reports` in staging Supabase recorded the `InstalledAndVerified` report for `inst-staging-vm-01`.
   - All pre-existing database rows (`tickets`, `sync_outbox`, `head_office_sync_delivery`) and DPAPI vault hashes are 100% preserved.

---

## Acceptance Gate Sign-Off

All 5 phases must exit `0` from `verify-staging-updater.ps1` with zero failures before proceeding to production Ed25519 key ceremony and pilot branch rollout.
