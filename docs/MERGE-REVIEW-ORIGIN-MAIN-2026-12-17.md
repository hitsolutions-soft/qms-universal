# Merge Review — local Universal work ⇄ GitHub `main` (2026-12-17)

- Worktree: `C:\Users\bader\Desktop\HITZQMS_Universal Version-merge-review`.
- Branch: `review/merge-origin-main-20261217`.
- Parents:
  - `review/local-snapshot-20261217`: a commit of the uncommitted local working tree. 8 generated announcement MP3s from `backend/audio/ur/` were removed from the merge.
  - `origin/main` @ `6d9a1f1`.
- The original checkout and its uncommitted files were **not touched**. Nothing was pushed.

## What GitHub `main` contains (beyond the common base `d23b209`)

| Commit | Content | Merge outcome |
|---|---|---|
| `7d5fefe` | feat(updater): M1–M3 remote update infrastructure. This is an **older snapshot of the same installer/updater work** that continued locally. | Local is a strict superset in every conflicting hunk (checked hunk by hunk). Local side taken, except where noted below. |
| `b4790d2` | fix(ci): env-scrubbing test mock, plus universal `qmsBranch` recognition | Test mock: local already has it. **`qmsRuntimePaths.js` hunk reverted to local** (mis-merge; see "Second-pass review"). |
| `e72d312` | LICENSE | Auto-merged. |
| `d28f009` | fix(tests): deterministic manifest timestamps | **Combined** with local `maxSupportedMigration`, see below. |
| `7e5baa2` | **CodeQL #274**: validate trusted server navigation (`db-error.html`) | **Security fix kept**, and local starting-mode added on top of it. |
| `6d9a1f1` | **CodeQL #283/#284**: voice status filesystem access | Auto-merged (`server.js`, `voiceAnnouncementSystem.js`). |

## Conflict resolutions (21 files, 82 hunks)

These need an actual decision. Neither side was taken wholesale.

**`db-error.html`** (3 hunks)
- Kept GitHub's provenance-based trusted-origin registry and `navigateToTrustedServer()`. Raw `?server=` and `?port=` query parameters are never trusted again.
- Re-added the local `isStartingMode` (server role only), which:
  - skips the redirect while Electron performs setup/login navigation
  - treats starting mode as connecting
  - polls every 1 s.
- Dropped the local query-port URL builder. The custom port now comes from `electronAPI.getConfig().serverPort`, through GitHub's `deriveTrustedUrlFromElectronConfig`.

**`.github/workflows/qms-ci.yml`** (3 hunks)
- GitHub side: adds `feature/**` triggers and `dbErrorUrlSecurity`.
- PostgreSQL-dependent tests (`headOfficeConnectionSettings`, `migration047InstallerSecurity`) run only when the bundled binaries exist.

**Updater tests** (3 files)
- `TestEd25519KeyPair.CreateSignedManifest` now takes GitHub's **required** positional `releaseTimestampUtc`, which keeps timestamps deterministic, plus local's optional `maxSupportedMigration`.
- `UpdaterTestHarness`:
  - local `MigrationsReady` and `HealthStatusOverride`, and incompatible-schema health
  - passes `Clock.UtcNow.AddMinutes(-5)` positionally
  - forwards `maxSupportedMigration`.
- `ManifestVerificationTests`:
  - union of the `using` directives
  - GitHub's clock-based rogue-key call
  - **both** new test groups: local's schema-downgrade tests and GitHub's injected-clock timestamp test.

**Updater core** (`ReleaseManifest.cs`, `UpdaterModels.cs`, `UpdateOrchestrator.cs`, `InstalledVersionProvider.cs`, `QmsHealthVerifier.cs`, `release-manifest.v1.schema.json`)
- Local side. GitHub lacks schema-aware downgrade protection (`maxSupportedMigration`, `SCHEMA_DOWNGRADE_REJECTED`, `SCHEMA_INCOMPATIBLE` health).
- No GitHub-only logic existed in these files. The one GitHub-only line was the older 4-tuple return.

**`installer/postgresql/backup-before-upgrade.ps1`** (22 hunks)
- Local side: verified backups with schema v2.0, SHA-256 per file, the applied-migration list and the verified restore path.
- GitHub's version ends with `exit 0` ("always succeed if config copies were attempted"). That is the unsafe behaviour the local hardening removed.

**`installer/nsis/install-orchestrator.ps1`**
- Local side: an unverified pre-upgrade backup **blocks** the upgrade unless `-AllowUnverifiedBackup` is passed explicitly. GitHub only logged a warning and continued.

**`installer/backend/install-backend-service.ps1`** (6 hunks)
- Local `Stop-QmsProcessTree` plus `Test-IsStoppableUniversalBackendProcess`, which excludes dev runtimes and Branch-1 ProgramData.
- Local protected ACLs on `sync-state/`, and `-MaxWaitSeconds 30`.
- GitHub's ACL comment kept.

**`installer/backend/qms-endpoint.ps1`, `start-backend-service.bat`, `enable-local-workstation.ps1`, `installer-hooks.nsh`, `scripts/build-universal-v2.js`, `package.json`**
- Local side: configurable ProgramData and service name, numeric port validation, `QMS_UNIVERSAL_PRODUCT=1` build preflight, PG env scrubbing, schema-compatibility arguments to `resolve-installed-version.ps1`, and version **2.0.1**.

## Second-pass review (2026-12-17)

**The local-snapshot parent is faithful.** The full main-checkout working tree, untracked files included, was compared against `review/local-snapshot-20261217` through a throwaway index. The only difference is the 8 generated MP3s that were deliberately excluded.

**Every file GitHub touched was classified** (106 files):
- 74 are identical on both sides.
- 4 took GitHub's side: LICENSE, voice-status hardening and its two new tests.
- 10 were combined.
- 18 took the local side. For each, every line GitHub added was checked against the merged result. What is missing is only one of:
  - superseded hardcoded paths
  - the 2.0.0 → 2.0.1 version bump
  - the older 4-tuple health return
  - GitHub's `backup-before-upgrade.ps1` text, which local replaced with the verified-backup flow. That flow includes superuser capture of `qms_supervisor_override_*` and the partial-dump fallback.
  - GitHub's `start-backend-service.bat` readiness pre-check, which local keeps in a parameterised form with JSON port parsing.

**Fixed: silent mis-merge in `backend/config/qmsRuntimePaths.js`.**
- GitHub's `b4790d2` added `universal`/`qms-universal` to `isLahoreProduct()` *in the base*, where `qmsBranch` was `ibcc-lahore`.
- Locally, that function was later split into `isUniversalProduct()` (which already recognises `universal`) and `isExplicitLegacyLahoreProduct()`.
- Git applied the hunk cleanly to the look-alike `isExplicitLegacyLahoreProduct()`. Because `package.json` has `qmsBranch: "universal"`, any process without `QMS_UNIVERSAL_PRODUCT=1` then resolved:
  - its data dir to `C:\ProgramData\HospitalQMS-IBCC-Lahore` instead of `C:\ProgramData\HitzQMS`
  - its PostgreSQL service to the legacy Lahore one.
- `main.js` and `server.js` set the env early, which hid this at runtime, but standalone scripts and early-loaded modules were affected.
- **Resolution:** the file is restored to the local side. GitHub's intent (recognise `universal`) is already met by `isUniversalProduct()`/`isLahoreProduct()`.
- Verified with a clean-env probe:
  - before the fix: `legacyLahore=true`, `dataDir=…\HospitalQMS-IBCC-Lahore`
  - after the fix: `legacyLahore=false`, `dataDir=…\HitzQMS`
  - an explicit `QMS_LAHORE_PRODUCT=1` with `ibcc-lahore` still selects legacy.

**Other auto-merged hunks:**
- `server.js` voice route: there is exactly one `/api/voice/status` registration, and `createVoiceStatusHandler` is exported.
- `install-backend-service.ps1`: comment only.
- `.ps1` UTF-8 BOMs come from GitHub. They are beneficial: `resolve-installed-version.ps1` contains non-ASCII, which Windows PowerShell 5.1 misreads without a BOM.
- The CI test list is identical to GitHub's.

## Verification on the merged tree
- No conflict markers remain. `git diff --diff-filter=U` is empty.
- `node --check` passes on every merged JS file. The PowerShell parser reports 0 errors across `installer/` and `scripts/` (first pass).
- **Updater .NET suite.** The SDK 10.0.405 at `%USERPROFILE%\.dotnet` was used.
  - Clean `--no-incremental` Release build: 0 warnings, 0 errors.
  - `dotnet test updater/HitzQMS.Updater.sln -c Release`: **58/58 passed**.
- **Regression suites:** see the results table below.

### The 21 regression suites (merged tree, after the `qmsRuntimePaths.js` fix)

Columns:
- **Merged, this machine:** the merged tree against the real `C:\ProgramData`. This machine has a real HitzQMS install with a SYSTEM-only vault.
- **Merged, clean ProgramData:** `ALLUSERSPROFILE`/`PROGRAMDATA` pointed at an empty temp dir, emulating a CI runner.
- **Pre-merge local baseline:** the untouched main checkout (`e87ac7a` content) against the real ProgramData.

| Suite | Merged, this machine | Merged, clean ProgramData | Pre-merge local baseline |
|---|---|---|---|
| dbErrorUrlSecurity, voiceStatusPathSecurity, phase1bcSecurityAndDiscovery, peshawarV2InstallerOrchestration, peshawarUnifiedInstallerUpgradeSafety, m3UpdaterPackaging, edgeFunctionsIntegration, migration047InstallerSecurity, headOfficeConnectionSettings, headOfficeLifecycle25b, headOfficeHeartbeatLoop, headOfficeLifecycleCrossRepo, c4WatermarkBootstrapAndRecovery (13) | **pass** | n/a | n/a |
| supabaseEnvScrubbing | 1 fail (EPERM on the real vault) | **pass 6/6** | same 1 fail |
| c3OutboxTransientOutageResilience | 1 timing fail (T2) | **pass 9/9** | pass |
| phase1aCloudSyncPersistence | 1 fail (EPERM pause intent) | **pass** | 1 fail (test 7) |
| m24dStageA1Security | 3 fail | 3 fail | **same 3 fail** |
| m24aSyncDecoupling | 17 fail | 17 fail | **same 17 fail** |
| m24aIndependentAudit | 6 fail | 6 fail | **same 6 fail** |
| m24dStageA2Reliability | 8 fail | 9 fail | **same 9 fail** |
| qmsUniversalSyncReliability | 2 fail | 2 fail | **same 2 fail** |

**Merge verdict (first pass):**
- 16/21 passed on a clean machine.
- The other 5 failed on exactly the same named tests in the pre-merge local tree, so **the merge introduced no regression.** They were pre-existing gaps where local Universal code changed deliberately and the tests were not updated.

### Fixing the 5 pre-existing suite failures (tests only, no product code changed)

Each change follows a deliberate, documented code change. No assertion was loosened to hide a regression.

| Suite | Root cause | Test change |
|---|---|---|
| qmsUniversalSyncReliability (2) | (a) The bat file now contains `set "QMS_LAHORE_PRODUCT="` (clearing it), and the build preflight regex already allows that. (b) The hardened `backup-before-upgrade.ps1` exits 13 for partial or unverified backups. | Preflight regex aligned with `scripts/build-universal-v2.js`. The partial-backup step asserts exit 13, `BACKUP_FAILED\|…partial…\|verified=False`, and `manifest.verified === false`. |
| m24aSyncDecoupling (17) | (a) PostgreSQL is authoritative and fail-closed for `head_office_config` (Phase 1A), so the routes returned 500 with no DB. (b) All `/api/sync/*` are admin-only. (c) Enabling requires enrolled credentials. (d) `/api/system/update-credentials` (Mode C) is retired and returns 410. (e) The debounce test relied on publisher state leaked by an earlier test. | New `tests/helpers/inMemoryHeadOfficeDal.js` (in-memory `head_office_config`). Admin auth on status and connectivity. `isConfigured` stubs where the test targets another branch. Added a test: enabling without credentials returns 400. The enable test enrolls throwaway credentials into the sandbox vault through `branchVault.saveCredentials` (stubbing `isConfigured` alone correctly fails closed: `migration_anchor_missing`), keeps the publisher offline, and removes the isolated HKCU anchor at the end. The 4 Mode C tests now assert 410 `QMS_MODE_C_RETIRED` for every payload, including a well-formed one; destination validation lives in `/api/sync/configure` (A1 G5.7). The debounce test starts the publisher explicitly, because a stopped publisher correctly ignores immediate triggers. |
| m24aIndependentAudit (6) | Same as m24a. | Same pattern. |
| m24dStageA1Security (3) | (G2.1) `main.js` now calls `webContents.once` and first shows a non-error `mode=starting` screen. (G5.3) Fail-closed DB config. (G5.5) `/api/health` adds policy fields, and while the DB is down it deliberately reports `configured:false` rather than block on DPAPI (local change, documented in `server.js`). | The mock gains `once`. The test waits past the starting screen and asserts it appears first. In-memory DAL. Allowlist extended to `durablePauseActive`, `osKillSwitchActive`, `pauseReason`, `policyEvaluated` and `running`. **New guard:** every flag must be a boolean, and `pauseReason` must match `^[a-z][a-z0-9_]{0,63}$`; every `setPolicyBlocked` / startup-policy source was checked to be a constant token, and DB error text goes to `configReadError`, which health does not expose. The degraded-health `configured:false` contract is asserted explicitly. |
| m24dStageA2Reliability (9) | (a) The C-4 watermark gate fails closed before any heartbeat or batch when the schema state is unknown. (b) The fake clock flushed only 8 zero-delay ticks, fewer than the real PostgreSQL I/O in `syncOnce` now needs. (c) A2-04.1 called `pub.stop()` only on success, so its leaked publisher corrupted A2-04.2. | Watermark state stubbed `post_055`/reconciled, as `headOfficeHeartbeatLoop` and `headOfficeLifecycle25b` already do. The fake clock gains a bounded (5 s) busy probe on real timers. `pub.stop()` moved to `finally`. |

### Final run (all fixes applied, clean ProgramData, 2026-12-17)

| Suite | Result |
|---|---|
| dbErrorUrlSecurity | 9/9 |
| voiceStatusPathSecurity | 7/7 |
| supabaseEnvScrubbing | 6/6 |
| phase1bcSecurityAndDiscovery | 10/10 |
| peshawarV2InstallerOrchestration | 11/11 |
| peshawarUnifiedInstallerUpgradeSafety | 8/8 |
| m3UpdaterPackaging | 3/3 |
| edgeFunctionsIntegration (`updater/supabase/tests/`) | 7/7 |
| migration047InstallerSecurity | 5/5 |
| headOfficeConnectionSettings | 12/12 |
| headOfficeLifecycle25b | 14/14 |
| headOfficeHeartbeatLoop | 5/5 |
| headOfficeLifecycleCrossRepo | 6/6 |
| c4WatermarkBootstrapAndRecovery | 13/13 |
| c3OutboxTransientOutageResilience | 9/9 |
| phase1aCloudSyncPersistence | 24/24 |
| m24dStageA1Security | 26/26 |
| m24aSyncDecoupling | 61/61 |
| m24aIndependentAudit | 22/22 |
| m24dStageA2Reliability | 19/19 |
| qmsUniversalSyncReliability | 13/13 |

**21/21 suites pass on a clean machine.** In the first-pass run on this dev machine (not repeated after the fixes), `supabaseEnvScrubbing` and `phase1aCloudSyncPersistence` hit EPERM on the real SYSTEM-only `C:\ProgramData\HitzQMS` vault (an environment issue, see below), and `c3` T2 is timing-sensitive under load. The main checkout's `git status` is byte-identical before and after.

**Test-isolation gap:** `supabaseEnvScrubbing` (and probably others) spawns `server.js` without isolating ProgramData. Against a clean ProgramData it created `HitzQMS\vault\jwt_secrets.dpapi`. On a dev machine with a writable install it would touch the real vault. No real ProgramData files changed during these runs.
