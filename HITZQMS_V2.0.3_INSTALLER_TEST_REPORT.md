# HitzQMS v2.0.3 installer - test report

**Date:** 2026-12-17
**PC:** DESKTOP-QR9CUAT, Windows 10, **not elevated**
**Suite:** `npm run test:installer-failure-injection` (`tests/installerFailureInjection.test.js`)
**Evidence JSON:** `test-results/installer-failure-injection*.json`

Every scenario runs in a temporary sandbox under `%TEMP%`:
- real PostgreSQL 15 binaries (`installer/postgresql/pgsql`);
- the real scripts: orchestrator, install-pg, backup-before-upgrade, migrate-legacy-v1, the launcher;
- service and task names suffixed `-fitest-<random>`;
- ProgramData, the v1 folder and the log folder passed explicitly.

Nothing under `C:\ProgramData` was read or written by the tests.

## 1. Failure injection and upgrade scenarios

| # | Scenario (what is injected) | Expected | Result |
|---|---|---|---|
| 1 | **Stage 9 root cause:** the byte-identical packaged 2.0.2 launcher under cmd.exe | exit 255, *"was unexpected at this time"*, no log line. The 2.0.3 task command captures the error | PASS |
| 2 | `(` `)` in ProgramData path and service name, 2.0.3 launcher dry run | parses, `QMS_LAUNCHER_DRYRUN_OK` | PASS |
| 3 | **Backend crash:** server exits 3 with an error at startup | error text + exit code in `backend-service.log`; launcher restarts | PASS |
| 4 | **Low disk:** 200 MB free reported | Stage 1 exit 11, MB needed/available, nothing created, stage file without BOM | PASS |
| 5 | **Missing PG_VERSION with backups, credentials and vault present** | orchestrator exit 34, install-pg exit 12, **no new database** | PASS |
| 6 | **Fresh install** | new cluster, credentials `active` and bound to its system id, 55 migrations, ports agree | PASS |
| 7 | **Repair:** rerun install-pg | same password, cluster id and rows | PASS |
| 8 | **Credential mismatch:** credentials for another cluster; vault bound to another cluster | exit 19 / exit 22, cluster and data untouched | PASS |
| 9 | **initdb permission denied** (deny ACE) | precise error, no cluster, pending credentials renamed `.failed-initdb-*` | PASS |
| 10 | **pg_dump failure:** PG unreachable. (a) cluster shut down cleanly (b) crashed | (a) verified file-level copy, exit 0 (b) no copy, exit 13, backup labelled `-FAILED` | PASS |
| 11 | **v1.0.24 server upgrade** via the orchestrator (synthetic v1: md5, 001-036 from the packaged 1.0.24 build) | verified backup; only 037-055 applied; Stage 8b compares all tables; tickets/outbox/vault/password/port kept; v1 folder untouched | PASS |
| 12 | **v1.0.24 client upgrade** | server address, role, counter carried over; 5000 → 5200; no database; v1 file untouched; `main.js` imports per-user v1 config with `deviceId` | PASS |
| 13 | **Copy of REAL v1 data** (Recycle Bin `$RDDUVA2`, read-only source) | as 11, on real data | PASS (see 2) |
| 14 | **Rerun after an unfinished v1 upgrade:** (a) v1 untouched (b) v1 started again in between | (a) continues with the verified copy, same cluster and rows (b) exit 12 `LEGACY_DATA_NEWER_THAN_COPY`, v2 copy and credentials byte-identical | PASS |

**Runs:**
- **Full suite (1-13):** run once at 22:20 with 11 PASS, 1 FAIL (scenario 11), 1 SKIP (13).
  - Scenario 11 failed because the sandbox package was missing `lahore-port.ps1`. The fix: install-pg now
    reports a missing helper explicitly.
  - Scenario 11 then passed alone at 22:27.
- **Scenarios 14 and 13** passed alone at 23:08 and 23:25, after the last script changes.
- **Not rerun as a whole after the last changes:** scenarios 1-10 and 12. The later changes:
  - the stale-copy guard, which runs only when the v2 runtime records an unfinished v1 upgrade;
  - Stage 8b;
  - the robocopy/verify changes in `migrate-legacy-v1.ps1`;
  - the 005 checksum allowlist.

  None of these is on the code path of 1-10 or 12, but the whole suite should be run once more before
  release.

## 2. v1 upgrade: before and after counts

| | Synthetic v1 (11) before → after | **Real v1 data copy (13)** before → after |
|---|---|---|
| tickets | 40 → 40 | **18 → 18** |
| sync_outbox | 61 → 61 | **6,016 → 6,016** |
| sync_outbox pending | 56 → 56 | **6,016 → 6,016** |
| users | 0 → 0 | 13 → 13 |
| departments / counters | 1 / 1 → 1 / 1 | 2 / 1 → 2 / 1 |
| migrations | 36 → 55 | 36 → 55 |

**Real data:**
- complete pg_dump, verified, 34 tables;
- 11,770 database files copied and verified by SHA-256.

**Two defects found by scenario 13 and fixed:**
1. The early v1 revision of `005_seed_data.sql` was refused as checksum drift.
2. The copy step failed on a real data folder: only 50 of 11,770 files were copied, and the error was not
   logged.

## 3. Existing tests after the changes

| Test | Result |
|---|---|
| peshawarV2InstallerOrchestration | 13/13 PASS |
| peshawarUnifiedInstallerUpgradeSafety | 8/8 PASS |
| freshIsolatedInstallation | 20/20 PASS |
| c4UpgradeDowngradeRollbackProtection | 10/10 PASS (before the Stage 8b / 005 changes) |
| installerBackendReadinessIntegration | 5 PASS / 3 FAIL - **inconclusive**, see below |
| migration047InstallerSecurity | 3 PASS / 2 FAIL - **inconclusive**, see below |
| peshawarUnifiedInstaller | FAIL before this work ("unexpected artifactName"), unchanged |
| lahoreInstallerRegression | FAIL before this work (expects `$script:LahoreProgramData`, absent at HEAD), unchanged |

**Why two results are inconclusive:**
- Both tests passed earlier in this work.
- Both start their own PostgreSQL and backend. Their failing run overlapped with scenario 13, which held
  ports 5433+ and heavy disk I/O.
- The isolated reruns were stopped before they finished.
- They must be rerun on their own before release.

## 4. Not covered here (needs an administrator)

The tests run without elevation, so Windows service and scheduled-task **registration** and the ACL
changes made as SYSTEM are not exercised. Before release, run the built installer once as administrator:
1. Upgrade over a 2.0.x install.
2. Over a v1 1.0.24 Main Server: a test PC, or a VM with a copy of a v1 `HospitalQMS` folder.
3. Over a v1 client.

Check each time:
- the installer log;
- `backend-launcher.log`;
- `/api/health`.
