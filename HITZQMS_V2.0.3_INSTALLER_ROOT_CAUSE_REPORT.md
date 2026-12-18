# HitzQMS v2 installer - why it kept failing, and what 2.0.3 changes

**Machine investigated:** DESKTOP-QR9CUAT (user `bader`)
**Installer investigated:** `HitzQMS-Setup-v2.0.2-x64.exe`
**Logs read:** `C:\ProgramData\HitzQMS\InstallerLogs` (12/16-12/17), `backend-service.log`, `pg-install.log`, the
deleted data folders in the Recycle Bin, and the earlier reports
- `PESHAWAR_V2_INSTALLATION_ROOT_CAUSE_REPORT.md`
- `PESHAWAR_UNIFIED_INSTALLER_EXISTING_DATA_ROOT_CAUSE.md`
- `PESHAWAR_V2_INSTALLATION_FAILURE_INJECTION_REPORT.md`

**Safety:** The investigation was read-only on every live data folder. Nothing under `C:\ProgramData\HitzQMS`,
`HitzQMS-Instances`, `HospitalQMS-IBCC-Lahore`, any `pgdata`, vault or backup folder, or the Recycle Bin was
deleted, moved, renamed or re-initialised. Every destructive scenario ran on copies in a temporary sandbox.

---

## 1. Summary

The install failed four times on 2026-12-17, each time for a different reason, and none of them was new:

| Run (12/17) | Action | Stopped at | Real cause |
|---|---|---|---|
| 04:14 | upgrade_server | Stage 3 backup | PostgreSQL was not running, so pg_dump got "connection refused". The error was written as unreadable UTF-16 |
| 13:41 | (pre-flight) | Stage 1 | 340 MB free on C:. Install folder on D:, data on C: |
| 18:36, 19:23 | fresh_server | Stage 5 initdb | initdb: *could not create directory ... File exists*. The installing account had no access to the data folder |
| 20:41 | fresh_server | **Stage 9** backend | **Launcher syntax error, exit 255** (section 2) |
| 20:48 | upgrade_server | **Stage 9** backend | the same |

They keep coming back for one reason. Each earlier fix made **one path** work. Nothing proved the
**other paths** or the **state left behind** by a failed attempt. And when something failed, the installer
reported fixed text instead of what was actually on disk.

---

## 2. Stage 9: exit 255 with an empty diagnostic (root cause, with proof)

### What happened
The scheduled task `HitzQMS-Backend` runs `cmd.exe /c start-backend-service.bat` as SYSTEM. Line 173 of
the **packaged 2.0.2** launcher, inside an `if exist "%ENSURE%" ( ... )` block, reads:

```bat
echo [%date% %time%] Ensuring HitzQMS PostgreSQL service (%PG_SERVICE%) at %PROGRAMDATA_DIR% is ready ...
```

cmd.exe reads a whole parenthesised block **before** running it. The `)` after `%PG_SERVICE%` closes the
`if` block early, and the rest of the line becomes an invalid command. cmd prints
*"at was unexpected at this time."* and exits with **255**. This happens before the launcher writes its first
log line, which is why `backend-service.log` held only installer lines. Nothing captured cmd.exe's own
error output, so the installer waited 90 s for `/api/health` and reported an empty diagnostic.

### Evidence
- `C:\ProgramData\HitzQMS\backend-service.log` has no launcher line at all. The launcher writes one before
  it does anything else, including on every missing-file error.
- **Reproduced on the shipped file:** `tests/fixtures/installer-v2.0.2/start-backend-service.bat` is a
  byte-identical copy of the launcher packaged in `dist-installer-v2` on 12/17 14:09 (SHA-256 `145180A9...16D`).
  Running it under cmd.exe with a fake install folder gives **exit 255**, output
  *"... was unexpected at this time."*, and no `backend-service.log`.
  - That is `tests/installerFailureInjection.test.js` scenario 1, which passes.
- The repo copy had been edited at 20:57, after both failed runs, to `^(%PG_SERVICE%^)`. That edit was
  never packaged.

### The six hypotheses in the task
| Hypothesis | Result | Evidence |
|---|---|---|
| Backend cannot read `credentials.json` or the vault as SYSTEM (ACL / DPAPI) | **Not the cause** | The backend process never started: there is no launcher line and no Node output. An ACL or DPAPI failure would be logged by `server.js` |
| Config/runtime mismatch (5436 vs 5435, stale `qms-runtime.json`) | **Not the cause of Stage 9**, but a real risk (section 3.3) | Port 5435 is held by the developer PostgreSQL (`.qms-dev\pgdata`, PID 30228), so the cluster went to 5436. The launcher died before reading any of it |
| Missing/unreadable Node runtime or resources in `C:\Program Files\Hospital-QMS` | **Not the cause** | The launcher checks each file and logs a precise error. None was logged. The files are present |
| A migration or schema check failing at backend startup | **Not the cause** | Same as above: `server.js` never ran |
| Port or firewall conflict | **Not the cause** | No process holds 5200. A conflict would show in Node's output |
| Antivirus / Controlled Folder Access | **Not the cause** | `EnableControlledFolderAccess = 0`. There are no Defender CFA events (1123/1124/1127) since 12/16 |
| **cmd.exe parse error in the launcher** | **Root cause** | Reproduced on the shipped file (exit 255, no log) |

Task Scheduler history is disabled on this PC (no events for `HitzQMS-Backend`). The elevated
`start-backend-service.bat` run requested by the task needs an administrator prompt, which this session
does not have. The reproduction above runs the same file through the same interpreter.

### Fix (2.0.3)
- **Launcher:** inside blocks, only `!VAR!` (delayed expansion) and no literal parentheses in echo text.
  It is checked with `(` and `)` in the ProgramData path and the service name (scenario 2).
- **Dry run before registering the task:** `install-backend-service.ps1` runs the launcher with
  `QMS_LAUNCHER_DRYRUN=1`. Every block is parsed and every file check runs; it stops before starting
  Express. If the result is not `QMS_LAUNCHER_DRYRUN_OK`, Setup stops with the launcher's own output.
- **cmd.exe output is captured:** the task runs `cmd.exe /d /c ""launcher" >> backend-launcher.log 2>&1"`.
  Scenario 1 shows this new command line captures the 2.0.2 error text.
- **Last 100 lines in the installer log:** on a failed health check, the last 100 lines of
  `backend-service.log` and `backend-launcher.log` are copied into the installer log. If a file is missing
  or empty, it says so instead of printing nothing.
  - A crashing backend's own stderr and exit code reach the log (scenario 3).

---

## 3. Why the same classes of failure came back

### 3.1 Earlier fixes that did not hold
| Earlier fix (report) | What held | What did not, and why |
|---|---|---|
| "Backend readiness gate" (`PESHAWAR_V2_INSTALLATION_ROOT_CAUSE_REPORT`, RC-4) | The gate correctly failed Stage 9 instead of claiming success | Its diagnostic was only what the launcher wrote itself. A launcher that dies while being parsed writes nothing. No test ever ran the packaged launcher under cmd.exe |
| "Insufficient disk: PASS (code path), live NOT TESTED" (failure-injection report) | Stage 1 refused at 13:41 | The message did not say where the space was. 21 seconds later three data folders were deleted in Explorer (13:42:11-13:42:45). They went to the **Recycle Bin**, freeing nothing. It now holds ~6.9 GB |
| "Never delete DB on failure: PASS (design)" | Setup never deleted data | Once `pgdata` was gone, Setup **created a new empty cluster** in its place (18:36-20:41) although backups, credentials and a vault from the old one were present. The dialog then said *"Existing databases and credentials were preserved"*, a fixed sentence printed on every failure |
| Existing-data detection with modes (`PESHAWAR_UNIFIED_INSTALLER_EXISTING_DATA_ROOT_CAUSE`) | Upgrade/Repair/Workstation choices replaced the hard abort | It was written for `C:\ProgramData\HospitalQMS` (v1). v2 moved to `C:\ProgramData\HitzQMS` and only looks there. A v1 server is "no database": Upgrade refuses and Fresh would create a second, empty database |
| Verified pre-upgrade backup (exit 13 gate) | The 04:14 upgrade was blocked | The real reason was unreadable: `2>>` writes UTF-16 in PowerShell 5.1. Four `pre-upgrade-*` folders with **no dump** were left beside the data and looked like backups. Nothing could back up a cluster that would not start |
| initdb pre-grant | Present on one path | Not on every path: the fresh default path failed at 18:36 and 19:23 ("File exists"), the isolated path at 19:07 ("could not change permissions"). The grant was **never removed** afterwards: the live `pgdata` still gives `bader` FullControl |

### 3.2 Pre-flight and disk-space accounting
- Requirements are added up **per drive**: application on the install drive, database and backup on the
  data drive. For an upgrade, the backup is sized from the real `pgdata` size plus 512 MB. For v1, it is
  the v1 folder twice plus 512 MB.
- 2.0.3 adds where the space went: the Recycle Bin size, and the size of old `upgrade-backups`. Every
  Stage 1 message ends with *"Nothing was changed."* (Scenario 4.)
- Also on this PC: test runs had left **91 `qms*`/`hitzqms*` folders, 2.5 GB, in `%TEMP%`**. The new test
  suite deletes its sandbox when it passes, and refuses to start without enough free space.

### 3.3 Permissions for initdb and the service account
- initdb and postgres.exe run with a **restricted token**: the Administrators group is dropped.
  `C:\ProgramData\HitzQMS` has inheritance removed, and Users can only read. Without an explicit grant
  for the installing account, initdb fails with "File exists" (it cannot see the directory it just made)
  or "Permission denied".
- 2.0.3:
  - grants the installing account on **every** path and **verifies** the grant (`INITDB_ACCESS_NOT_GRANTED` if not);
  - when the installation has succeeded, **removes** the grant. The final ACL is SYSTEM and Administrators.
    The service runs as LocalSystem.
- If initdb still fails, the half-made folder is removed if empty, or renamed `pgdata.failed-initdb-<time>`.
  The pending credentials are renamed `credentials.json.failed-initdb-<time>`. The message lists both.
  (Scenario 9 injects "permission denied" with a deny ACE.)

### 3.4 Credentials and vault across reinstalls
- In 2.0.2, `credentials.json` was written **before** initdb (18:36, port 5435). initdb failed, and every
  later run "preserved" those credentials for a cluster that did not exist. The final cluster ended up
  on 5436.
- 2.0.3:
  - Credentials carry `status` (`pending-initdb` / `active`) and `clusterSystemIdentifier`, the ID
    PostgreSQL stores in `global/pg_control`.
  - Credentials for a cluster that does not exist are renamed `.orphaned-<time>`, never reused.
  - Credentials for another cluster: `CREDENTIALS_CLUSTER_MISMATCH`, exit 19 (scenario 8).
  - `vault\cluster-binding.json` ties the DPAPI vault (JWT keys, branch identity, supervisor key) to
    the same cluster ID. A vault from another database stops Setup with `CONFIGURATION_INCONSISTENT`,
    exit 22 (scenario 8).
  - Before finishing, the port in `credentials.json`, `qms-runtime.json` and `postgresql.conf` must
    match the running cluster.
- The vault is created by the backend on its first start, so a fresh install binds it at the next
  Repair/Upgrade. Until then the guard in 3.6 also treats vault `*.dpapi` files as evidence of a database.

### 3.5 Detection of existing installs after renames
| Install | Data folder | Service | Task | DB ports | HTTP |
|---|---|---|---|---|---|
| v1 1.0.24 | `C:\ProgramData\HospitalQMS` | `HospitalQMS-PostgreSQL` | `HospitalQMS-Backend` | 5433-5445 | 5000-5015 |
| v2 | `C:\ProgramData\HitzQMS` | `HitzQMS-PostgreSQL` | `HitzQMS-Backend` | 5435-5445 | 5200-5215 |
| v2 isolated | `C:\ProgramData\HitzQMS-Instances\iso-*` | `...-iso-*` | `...-iso-*` | 5450-5499 | 5220-5299 |

- v1 and v2 also use different electron-builder app IDs: `com.hospital.queuemanagement` and
  `com.hitzqms.universal`. They install to the **same** `C:\Program Files\Hospital-QMS`.
- So v1's uninstall entry stays in Add/Remove Programs after v2 is installed, and would delete v2's files
  if used.
- 2.0.3 detects the v1 server and client by folder (NSIS and orchestrator) and upgrades them in place
  (see `HITZQMS_V1_TO_V2_UPGRADE_REPORT.md`). After success, it exports the v1 uninstall entry to a
  `.reg` file and then removes it.

### 3.6 State left behind by failed runs
| Left behind | 2.0.2 | 2.0.3 |
|---|---|---|
| `credentials.json` from a failed initdb | Reused as valid | Renamed `.failed-initdb-*` / `.orphaned-*` |
| Half-made `pgdata` | Next initdb failed "File exists" | Removed if empty, else renamed `pgdata.failed-initdb-*` |
| `pre-upgrade-*` without a dump | Looked like a backup | Renamed `*-FAILED`, with `NOT_A_VERIFIED_BACKUP.txt` |
| Missing `pgdata` with backups/credentials/vault present | New empty cluster created | **Stops**: `EXISTING_DATABASE_MISSING`, lists the evidence and how to recover (scenario 5) |
| Partial v1 copy | (no v1 upgrade) | Renamed `pgdata.v1-migration-incomplete-*`. If it cannot be renamed, its `PG_VERSION` is, so it is never taken for a database |
| Stage files with BOM | Dialog showed "ï»¿Stage" | Written without BOM. NSIS also skips a BOM |
| Failure dialog | Fixed "data preserved" sentence | Only facts checked on disk (`last-install-outcome.txt`) |

### 3.7 Developer PostgreSQL on the same PC
- **Yes, it interferes.**
- `.qms-dev\pgdata` from this repo runs on **5435**, the first port of the v2 range. A developer cluster
  on 5432 (`postgresql-x64-15`) is also running.
- The installer correctly treats both as "not ours" and does not touch them. But the production cluster
  then moved to 5436, while the orphaned 2.0.2 credentials still said 5435. 2.0.3's consistency check
  (3.4) turns that into a clear stop instead of a backend that opens the wrong database.
- The stopped service `HospitalQMS-IBCC-Lahore-PostgreSQL` is set to **Automatic** and points at a folder
  that is now in the Recycle Bin, so it fails at every boot. That is a decision for the user (see the
  summary). The installer does not touch other products' services.

---

## 4. What changed (files)
- `installer/backend/start-backend-service.bat`: parse-safe blocks; dry-run mode.
- `installer/backend/install-backend-service.ps1`:
  - dry run before task registration;
  - task captures cmd.exe output;
  - 100-line tails;
  - separate install log.
- `installer/postgresql/install-pg.ps1`:
  - evidence guard (exit 12);
  - credential status and cluster ID;
  - pre-grant on every path, verified and later removed;
  - clean-up after initdb failure;
  - mismatch stop (exit 19);
  - new Stage 12 consistency check (exit 22);
  - explicit error for an incomplete package.
- `installer/postgresql/backup-before-upgrade.ps1`:
  - real pg_dump errors;
  - verified file-level copy, only for a cleanly shut-down cluster.
- `installer/postgresql/migrate-legacy-v1.ps1` (new): v1 server to v2.
- `installer/nsis/install-orchestrator.ps1`:
  - v1 detection, upgrade and post-upgrade row check (Stage 8b);
  - evidence guard (exit 34);
  - disk hints;
  - labelled failed backups;
  - outcome file;
  - v1 clean-up after success;
  - test-only name/port overrides.
- `installer/nsis/installer-hooks.nsh`:
  - v1 detection;
  - BOM-safe reads;
  - a failure dialog built from the outcome file.
- `main.js`: imports the v1 per-user client settings, keeping `deviceId`.
- Version 2.0.3 across package, backend, frontend, build scripts.

## 5. Proof
`tests/installerFailureInjection.test.js`: 14 scenarios on real PostgreSQL 15, sandboxed, including one on
a copy of real v1 data. Results are in `HITZQMS_V2.0.3_INSTALLER_TEST_REPORT.md`. The v1 upgrade and the
parity table are in `HITZQMS_V1_TO_V2_UPGRADE_REPORT.md`.
