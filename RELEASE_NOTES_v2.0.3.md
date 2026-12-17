# HitzQMS 2.0.3 - Release Notes

**Installer:** `HitzQMS-Setup-v2.0.3-x64.exe` (`dist-installer-v2`)
**Replaces:** 2.0.2 (and the 2.0.0 / 2.0.1 installers)
**Upgrades in place from:** HitzQMS 2.0.x, and from the v1 builds "HitzQMS-IBCC-Peshawar" 1.0.24 (Main Server and Client)

This release fixes the installation failures seen on 2026-12-16/17. The first install after these fixes
must still be checked once on a real PC with administrator rights (see "Before you roll this out").

---

## Fixed

### The backend never started on any PC ("Stage 9", exit 255, empty diagnostic)
The 2.0.2 backend launcher (`start-backend-service.bat`) had a stray `)` in a log message inside a
`( ... )` block. Windows' command interpreter reads the whole block before running it, so that `)`
ended the block early. Every start then failed at once with *"... was unexpected at this time"*
(exit code 255), before the launcher could write a single log line. The installer waited for the
backend, timed out, and showed an empty diagnostic.

- The launcher is fixed and checked against paths and service names that contain `(` and `)`.
- Setup now **test-runs the launcher before registering the scheduled task**. A launcher that cannot
  run stops Setup at once, with the launcher's own error message.
- The scheduled task now writes the command interpreter's own output to
  `C:\ProgramData\HitzQMS\backend-launcher.log`. Errors that happen before the first log line are
  no longer lost.
- When the backend does not become healthy, the **last 100 lines** of `backend-service.log` and
  `backend-launcher.log` are copied into the installer log.

### Setup no longer creates a new, empty database where a real one was
If `pgdata` is missing but anything shows this PC had a database, Setup **stops** with
`EXISTING_DATABASE_MISSING`. The signs it checks:
- pre-upgrade backups or dumps;
- `credentials.json` written for a real cluster;
- `qms-runtime.json` recording applied migrations or a completed setup;
- vault secrets.

The message names each sign it found and how to recover: Recycle Bin, a copy, or a verified backup.
This is checked both by the orchestrator (exit 34) and by `install-pg.ps1` (exit 12).

### Credentials, vault and database are kept consistent (or Setup stops)
- `credentials.json` and `vault\cluster-binding.json` now record which cluster they belong to: the
  PostgreSQL "database system identifier".
- If they point at a different cluster, Setup stops with `CREDENTIALS_CLUSTER_MISMATCH` (exit 19)
  or `CONFIGURATION_INCONSISTENT` (exit 22). It never "fixes" this by creating something new.
- Before finishing, Setup checks that `credentials.json`, `qms-runtime.json`, `postgresql.conf`
  and the running cluster all agree on the port.
- Credentials written before `initdb` are marked `pending-initdb`. Credentials left behind by an
  earlier failed run (no cluster) are renamed `credentials.json.orphaned-<time>`, not reused.

### First-time database creation (initdb) no longer fails with "File exists" / "Permission denied"
initdb runs with a restricted token that drops the Administrators group, so it needs an explicit
grant on the data folder.
- The installing account is granted access **before** initdb on every path, and the grant is
  verified.
- After the installation succeeds, that temporary grant is removed again. The cluster ends up with
  least privilege: SYSTEM and Administrators only.
- If initdb still fails, the half-created folder is removed (or renamed `pgdata.failed-initdb-<time>`
  if it is not empty). The unused credentials are renamed too. The message says what was cleaned up.

### Pre-upgrade backup
- pg_dump's real error message is now in `backup.log`. In 2.0.2 it was written as unreadable
  UTF-16.
- If pg_dump is impossible but PostgreSQL reports the cluster was **shut down cleanly**, Setup takes
  a **verified file-level copy** instead (every file compared by SHA-256). A cluster that crashed or
  is still running is never copied this way, and the upgrade is blocked.
- A failed backup attempt is renamed `pre-upgrade-<time>-FAILED` and contains
  `NOT_A_VERIFIED_BACKUP.txt`. It can no longer be mistaken for a restore point.

### Low disk space
The Stage 1 message lists, per drive, how much is available and how much is needed, and what for.
It ends with *"Nothing was changed."* It also points to where the space went: the Recycle Bin (folders
deleted in Explorer still use the disk) and old `upgrade-backups`.

### Failure dialog tells the truth about your data
2.0.2 always said *"Existing databases and credentials were preserved."* 2.0.3 shows the stage, the
reason, and **only statements it has checked on disk**, for example:
- "The existing database in ... was kept; it was not deleted or re-created."
- "No database existed before this run."
- "Verified backup taken before any change: ..."

If it cannot check, it says so.

### v1 upgrade copy on real data folders
- The copy of the v1 folder uses two robocopy passes with retries, logged to `robocopy.log`.
- Hashing is retried while antivirus briefly holds a freshly copied file.
- Any copy error is written to the migration log. Before, a failed real-data copy left only *"could
  not rename incomplete copy"*.

### Other fixes
- Stage marker files are written without a byte-order mark, so the NSIS dialog no longer shows
  "ï»¿Stage ...".

---

## New: upgrade from HitzQMS v1 (1.0.24)

**Main Server** (`C:\ProgramData\HospitalQMS`, service `HospitalQMS-PostgreSQL`, task `HospitalQMS-Backend`):
1. Setup detects the v1 database and offers **Upgrade**. Fresh is refused, because it would create a
   second, empty database beside it.
2. **Verified backup** of the v1 database first (pg_dump + SHA-256). If it cannot be verified,
   nothing is changed.
3. The v1 service and task are stopped and disabled. The whole v1 folder is copied to
   `C:\ProgramData\HitzQMS`, and every database file is verified by SHA-256. This includes the
   database, credentials, vault, uploads, media and settings.
4. Only migrations **037-055** are applied. v1's 001-036 are not re-run. The early v1 revision of
   `005_seed_data.sql` (seed rows only) is accepted, as found on a real v1 database.
5. Before the application starts, the row count of **every table** is compared with the backup.
   - Fewer rows in a business table (tickets, sync outbox, users, departments, counters, settings,
     media, displays, ticket history, patients, ...) stops Setup with `ROWS_MISSING_AFTER_UPGRADE`.
   - Any other table is reported in the log.
6. Only after the whole installation succeeds:
   - the v1 service, task and firewall rules are removed;
   - the v1 "Add/Remove Programs" entry is exported to a `.reg` file, then removed.

   The v1 folder itself is **not modified**. It stays as a rollback copy, labelled
   `MIGRATED_TO_HITZQMS_V2.txt`.
7. The database keeps the v1 port (5433) and password. The backend moves from 5000 to 5200.
8. If Setup stops after the copy, run it again: it continues with the verified copy. If v1 was
   started again in between, Setup stops with `LEGACY_DATA_NEWER_THAN_COPY` rather than upgrade an
   older copy. v1 cannot be restarted in place: v1 and v2 share `C:\Program Files\Hospital-QMS`, and
   the v1 files are already replaced.

**Client:**
- The v1 client's Main Server address and device role are carried over.
- v1's server port 5000 becomes v2's 5200.
- A leftover v1 backend task is disabled, and the v1 uninstall entry is removed the same way as on
  the server.
- On first start, the app imports each Windows user's v1 settings from `%APPDATA%\Hospital Queue
  Management System\qms-config.json`. This includes the server address, role, hospital name and
  **device id**, so the workstation approvals on the server stay valid. The v1 client port 5100 also
  maps to 5200.

---

## Before you roll this out
- Run the 2.0.3 installer once, **as administrator**, on a test PC:
  - in Upgrade mode over a 2.0.x install;
  - over a v1 1.0.24 Main Server;
  - over a v1 client.

  The automated tests run without administrator rights. They cover the scripts, but not Windows
  service and scheduled-task registration.
- Upgrade the **Main Server and its clients together**. A v1 client that is not yet upgraded still
  looks for the server on port 5000.
- v1 sent its sync outbox directly to Supabase; v2 sends it to the Head Office gateway. Pending v1
  outbox rows are kept and are delivered once the branch is registered with Head Office.

## Tests
`npm run test:installer-failure-injection` (14 scenarios, real PostgreSQL 15, sandboxed). Scenario 13
runs the v1 upgrade on a copy of real v1 data. See `HITZQMS_V2.0.3_INSTALLER_TEST_REPORT.md`,
`HITZQMS_V2.0.3_INSTALLER_ROOT_CAUSE_REPORT.md` and `HITZQMS_V1_TO_V2_UPGRADE_REPORT.md`.
