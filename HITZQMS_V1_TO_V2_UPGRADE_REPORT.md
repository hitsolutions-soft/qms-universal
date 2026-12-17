# HitzQMS v1 (1.0.24) → v2.0.3: upgrading in place

## 1. What v1 looks like on disk, and what v2 2.0.2 did with it

| | v1 1.0.24 ("HitzQMS-IBCC-Peshawar") | v2 |
|---|---|---|
| Data folder | `C:\ProgramData\HospitalQMS` | `C:\ProgramData\HitzQMS` |
| Program folder | `C:\Program Files\Hospital-QMS` | **the same folder** |
| PostgreSQL | 15, service `HospitalQMS-PostgreSQL`, port 5433-5445, md5 | 15, service `HitzQMS-PostgreSQL`, port 5435-5445, scram |
| Backend | task `HospitalQMS-Backend`, HTTP 5000-5015 | task `HitzQMS-Backend`, HTTP 5200-5215 |
| Schema | migrations 001-036 | 001-055 (001-036 byte-identical to v1's) |
| Sync | `syncService.js`: outbox → Supabase directly | outbox → Head Office publisher (migration 042/054/055) |
| Client settings | machine `HospitalQMS\qms-runtime.json`, per-user `%APPDATA%\Hospital Queue Management System\qms-config.json` | machine `HitzQMS\qms-runtime.json`, per-user `%APPDATA%\<v2 app>\qms-config.json` |

**v2.0.2** looked only at `C:\ProgramData\HitzQMS`, so a v1 server looked like "no database":
- **Upgrade** refused.
- **Fresh** created a second, empty database beside the v1 one.
- The v1 data stayed in `HospitalQMS`, unused.

## 2. Feature parity (v1 server / v1 client / v2.0.3)

| Area | v1 server | v1 client | v2.0.3 | Gap closed in 2.0.3 |
|---|---|---|---|---|
| Electron IPC (17 channels) | ✓ | ✓ | ✓ identical | - |
| Backend routes (16) | ✓ | - | ✓ same 16 + `feedback`, `services` | - |
| Tickets, counters, departments, displays, dispensers, media, analytics, backup, pending queue, workstations | ✓ | via server | ✓ | - |
| Database schema | 001-036 | - | 001-055 | **037-055 applied on upgrade, nothing re-applied** |
| Sync outbox | Supabase direct | - | Head Office publisher; 054 numbers existing rows; only *delivered* rows are pruned (after 7 days) | **all outbox rows carried over, pending ones still pending** (counts below) |
| Workstation approvals (`registered_workstations`, keyed by `device_id`) | ✓ | sends `deviceId` | ✓ | **client `deviceId` carried over** (per-user import in `main.js`), so approvals survive |
| Credentials, DPAPI vault, JWT keys, branch identity | ✓ | - | ✓ | **copied byte-for-byte; cluster binding written** |
| Uploads, media, print jobs, confirmed printers, `.env` | ✓ | - | ✓ (same file names under the data folder) | **copied with the folder** |
| Server HTTP port | 5000-5015 | connects to 5000 | 5200-5215 | **5000+n → 5200+n in runtime; client 5000/5100 → 5200** |
| Database port | 5433 | - | 5435-5445 (fresh) | **kept at the v1 port (5433)**; v1 service is stopped and disabled, so the port is free |
| Feedback module, QR tracking | - | - | ✓ | new (048/049; legacy feedback rows back-filled) |
| Remote updater service | - | - | ✓ | new |
| Supervisor override with cryptographic trust | - | - | ✓ | new (046/047) |
| Direct Supabase `syncService.js` | ✓ | - | ✗ (replaced by Head Office) | **behaviour change**, see 5 |
| `backend/manual_tickets` folder | empty folder | - | ✗ | nothing to carry over |

Nothing v1 does is missing from v2. The one deliberate change is where the outbox is delivered (section 5).

## 3. How the upgrade works (2.0.3)

**Server** (NSIS detects `HospitalQMS\pgdata\PG_VERSION`, or the orchestrator does when `HitzQMS` has no
database). Script: `installer/postgresql/migrate-legacy-v1.ps1`.

1. **Checks.** The v1 cluster must be PostgreSQL 15. The v2 folder must hold no database. There must be
   enough disk for the copy plus the backup. Otherwise: exit 35, *"Nothing was changed."*
2. **Verified backup first.** A complete `pg_dump` of v1 goes to
   `HitzQMS\upgrade-backups\v1-migration-<run>\v1-backup`. Its SHA-256 and row counts per table are
   recorded in `manifest.json`. No verified backup, no upgrade.
3. **Stop v1.** The v1 task and service are stopped and disabled. Their start modes are recorded.
4. **Copy.** The v1 folder is copied to `HitzQMS` (v1 logs and old backups excluded), then the database
   folder is copied in full. **Every one of the database files is compared by SHA-256.**
   - Leftovers from failed v2 runs are moved aside, never merged.
   - A failed copy is renamed `pgdata.v1-migration-incomplete-*` and the v1 database service is put back.
5. **Runtime.** v1 settings are kept. The HTTP port is mapped. The fingerprint of v1's `pg_control` and the
   backup location are recorded. The v1 folder is labelled `MIGRATED_TO_HITZQMS_V2.txt` and **otherwise
   left unchanged** as a rollback copy.
6. **install-pg.ps1** registers `HitzQMS-PostgreSQL` for the copied cluster and keeps its port and password.
   It applies **only migrations 037-055**. The v1 ledger rows 001-036 stay as they are.
7. **Stage 8b** counts every table again and compares with the backup's counts. Fewer rows in a business
   table (tickets, sync_outbox, users, departments, counters, settings, media, displays, patients, ...)
   stops Setup with `ROWS_MISSING_AFTER_UPGRADE`, before the application starts.
8. **Only after v2 is healthy:**
   - the disabled v1 service and task are deleted (so there are no duplicates);
   - v1's Add/Remove Programs entry is exported to a `.reg` file and removed (it would uninstall v2's files);
   - the upgrade is marked completed.

**If it stops after the copy.** v1 cannot simply be restarted: NSIS has already replaced the v1 program
files, and v1's task would start the v2 launcher. The final dialog says so. Running Setup again continues
with the verified copy. **If v1 was started again in between**, its `pg_control` no longer matches the
fingerprint. Setup then stops with `LEGACY_DATA_NEWER_THAN_COPY` instead of upgrading an older copy
(scenario 14).

**Client** (no database):
- The orchestrator merges `HospitalQMS\qms-runtime.json` into the v2 runtime: server address, device role
  and counter, port 5000 → 5200.
- On first start, the app imports the v1 per-user `qms-config.json`: server, role, `deviceId`, hospital
  name, setup state.
- The v1 files are not changed.

## 4. Results

### Synthetic v1.0.24 server (scenario 11)
Built the way v1 builds its servers:
- the PG15 cluster runs with md5 auth;
- migrations 001-036 come from the packaged 1.0.24 build, with MD5 ledger rows;
- the vault is DPAPI; uploads are included.

Seeded with 40 tickets and 17 outbox rows; triggers add more, 61 in total.

| | before (v1) | after (v2) |
|---|---|---|
| tickets | 40 | 40 |
| sync_outbox | 61 | 61 |
| sync_outbox pending | 56 | 56 |
| departments / counters | 1 / 1 | 1 / 1 |
| roles / hospitals / system_settings | 6 / 1 / 1 | 6 / 1 / 1 |
| migrations | 36 (highest 036) | 55 (highest 055) |

The v1 ledger is unchanged. Password and port are kept. The vault is byte-identical. The v1 folder is
untouched apart from the label. The backup is a complete, SHA-verified `pg_dump`.

### Copy of REAL v1 data (scenario 13)
**Source:** the v1 `HospitalQMS` folder the user deleted on 12/17 13:42, which is still in the Recycle Bin
(`$RDDUVA2`, 318 MB, PostgreSQL 15, port 5433, highest migration 036).
- It was **only read**: robocopied into a temporary sandbox.
- The upgrade ran on that sandbox copy.

| | before (v1, from the verified backup) | after (v2) |
|---|---|---|
| tickets | 18 | 18 |
| **sync_outbox** | **6,016** | **6,016** |
| sync_outbox pending (never delivered) | 6,016 | 6,016 |
| users | 13 | 13 |
| departments / counters | 2 / 1 | 2 / 1 |
| migrations | 36 (highest 036) | 55 (highest 055) |
| database files copied and SHA-256 verified | 11,770 (298 MB) | - |

- **Backup:** complete `pg_dump`, 6.5 MB, 34 tables, SHA-256 verified.
- **Stage 8b:** every table compared, no table lost rows.
- **Name kept:** the organization name was not changed. 037/040/041 rename only unconfigured sites with no
  users and no tickets.
- **Not delivered:** v1 had **never delivered any** of its 6,016 outbox rows. All of them are still pending
  in v2.
- **Run time:** 13 min, non-elevated, on this PC (backup + copy + verification ~9 min, migrations 037-055 ~3 min).

**Found by this test, and fixed:**
1. **Migration checksum drift.** The real database ledger records `005_seed_data.sql` with MD5 `77441a…`,
   applied on 2026-09-19 by an earlier v1 build. The 1.0.24 / v2 file hashes `8dc253…`. v2 correctly refused
   (`MIGRATION_CHECKSUM_MISMATCH`, nothing modified), but every v1 server installed from that early build
   would fail the upgrade the same way.
   - **Evidence that the old revision is harmless:** 005 only seeds rows. The 6 roles and the default
     hospital in the real database match the current file. No user dates from the seed (the first user was
     created 2026-10-18). The other 35 ledger rows match exactly.
   - **Fix:** 2.0.3 accepts that one historical hash for that one file. It is listed in the same allowlist
     as the existing 054 revision, in `migrator.js` and `install-pg.ps1`.
2. **Copy verification on a real data folder.** The first attempt copied only 50 of the 11,770 database
   files before it stopped. The copy now:
   - runs in two robocopy passes with retries, logged to `robocopy.log`;
   - retries hashing when antivirus briefly holds a file;
   - logs the actual error.
   Second attempt: all 11,770 files copied (298 MB) and verified by SHA-256.

## 5. Decisions for the person rolling this out

1. **Upgrade the server and all v1 clients in the same window.**
   - v1 clients that are not upgraded still look for port 5000.
   - The v2 server listens on 5200.
   - Upgraded clients are moved to 5200 automatically.
2. **Outbox destination changes.** v1 sent the outbox straight to Supabase. v2 sends it to the Head Office
   service.
   - Pending rows are kept and will be delivered by v2. On the real v1 data that is **all 6,016 rows**:
     v1 had never delivered any. Expect a large first upload once Head Office is connected.
   - They need a configured Head Office connection on the upgraded server.
   - Rows that v1 never delivered are not sent to Supabase any more.
3. **Database port stays 5433** on an upgraded v1 server. Nothing outside the server uses it, so no action
   is needed. It is recorded in `credentials.json` and `qms-runtime.json`.
4. **The v1 folder `C:\ProgramData\HospitalQMS` stays** as a rollback copy. Delete it only after the
   upgraded server has run for a while. The verified dump in `HitzQMS\upgrade-backups\v1-migration-*`
   stays as well.
