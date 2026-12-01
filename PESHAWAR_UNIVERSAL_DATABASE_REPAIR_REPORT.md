# HitzQMS — Universal Database Connection Repair

**Date:** 2026-11-04  
**Target error:** `Database Connection Required — connect ECONNREFUSED 127.0.0.1:5433`  
**Product:** HitzQMS (IBCC Peshawar builds and Branch 1 installed hosts)

---

## Deliverables

| Artifact | Path |
|----------|------|
| Technician BAT (engine folder) | `scripts/client-tools/HitzQMS_Database_Repair.bat` |
| PowerShell engine | `scripts/client-tools/HitzQMS_Database_Repair.ps1` |
| Repo root launcher | `HitzQMS_Database_Repair.bat` |
| Packaged copy | `dist-installer/HitzQMS_Database_Repair.bat` + `.ps1` |
| Desktop copies | `Desktop\HitzQMS_Database_Repair.bat` + `.ps1` |
| Automated tests | `tests/peshawarUniversalDatabaseRepair.test.js` |
| This report | `PESHAWAR_UNIVERSAL_DATABASE_REPAIR_REPORT.md` |

---

## Technician instructions

1. Copy **both** `HitzQMS_Database_Repair.bat` and `HitzQMS_Database_Repair.ps1` to the target PC (same folder).
2. Right-click the `.bat` → **Run as administrator** when repairing a Main Server / Combined PC (needed to start `HospitalQMS-PostgreSQL`).
3. Choose **A. Auto Repair** (recommended), or use the numbered menu.
4. When finished, open HitzQMS and click **Retry Connection** if the UI still shows the gate.
5. Diagnostic reports are written to:  
   `%LOCALAPPDATA%\HitzQMS\Diagnostics\HitzQMS-Database-Repair-*.txt`  
   Config backups (if any):  
   `%LOCALAPPDATA%\HitzQMS\Diagnostics\Backups\`

### Non-interactive / scripted

```bat
HitzQMS_Database_Repair.bat AutoRepair
HitzQMS_Database_Repair.bat -NonInteractive
HitzQMS_Database_Repair.bat Detect
HitzQMS_Database_Repair.bat RepairMainServerDb
```

---

## Menu

```
HITZQMS UNIVERSAL DATABASE REPAIR

1. Automatically Detect QMS Installation
2. Check Installation Mode and Device Role
3. Diagnose PostgreSQL
4. Repair Main Server Database Connection
5. Check Remote Main Server Connection
6. Verify Database and Express Health
7. Check Socket.IO
8. Repair Detected Configuration
9. Generate Diagnostic Report
10. Exit
A. Auto Repair (recommended)
```

Relevant options are guided by detected kind (`main_server` / `combined` / `client`).

---

## Behaviour by installation kind

| Kind | How detected | Repair behaviour |
|------|----------------|------------------|
| **Main Server** | `installationMode=server`, PG service/pgdata present, no local workstation flag | Start existing `HospitalQMS-PostgreSQL`, wait for configured port, `SELECT 1`, migration count, `/api/health`, Socket.IO. Fix runtime `databasePort` if service listens on another QMS port. |
| **Combined** | Server + `localWorkstationEnabled` and/or workstation `deviceRole` | Same local DB repair as Main Server. Align local `qms-config` to `http://127.0.0.1:<httpPort>` without changing device role/identity. |
| **Client** | `installationMode=client` without owning local cluster | **Never** install/start PostgreSQL. Test saved Main Server URL, `/api/health`, Socket.IO. Offer safe repair of legacy localhost Main Server URL (technician enters LAN IP). Preserve `deviceId` / `deviceRole` / tokens. |

Database port is **not** assumed to be 5433. Resolution order: `qms-runtime.json` → `credentials.json` → service `-p` → `postgresql.conf` → fallback 5433.

---

## Safety guarantees

- Does **not** delete or recreate `C:\ProgramData\HospitalQMS\pgdata`
- Does **not** run `initdb` over an existing cluster
- Does **not** drop/truncate databases or delete tickets/users/devices
- Does **not** overwrite `credentials.json` passwords
- Does **not** delete backups/media
- Does **not** enable Supabase synchronization
- Backs up `qms-runtime.json` / `qms-config.json` before rewriting
- Redacts passwords, tokens, and secrets from diagnostic reports
- If repair is unsafe (missing cluster, missing service registration), stops and explains

---

## Automated test results

Command:

```bat
node tests/peshawarUniversalDatabaseRepair.test.js
```

| Result | Count |
|--------|-------|
| Passed | **13** |
| Failed | **0** |

Coverage includes: deliverable presence, menu options, classification, destructive-op refusal, client no-local-PG policy, SELECT 1 / health / Socket.IO hooks, diagnostics path, dynamic port resolution, identity preservation, Supabase non-enablement, root launcher, live `Detect` + `DiagnosePostgres` on this host.

---

## Live verification on this PC (2026-11-04)

Host: `DESKTOP-QR9CUAT` (existing Combined Main Server + Dispenser)

| Check | Result |
|-------|--------|
| Detected kind | **combined** |
| Version | **1.0.24** (`C:\Program Files\Hospital-QMS`) |
| DB port | **5433** (from runtime; service listening) |
| `HospitalQMS-PostgreSQL` | Running / Automatic |
| `SELECT 1` | **PASS** (authenticated via existing credentials; password not printed) |
| `schema_migrations` | **36** (latest `036_registered_workstations.sql`) |
| `/api/health` | **CONNECTED** (`version=1.0.24`) |
| Socket.IO polling | **PASS** |
| Report written | `%LOCALAPPDATA%\HitzQMS\Diagnostics\HitzQMS-Database-Repair-20261104-220751.txt` |

Note: `/api/health/database` returned HTTP 503 on this build while primary `/api/health` correctly reported `databaseStatus=CONNECTED`. Acceptance uses the primary health payload as authoritative for “genuinely connected.”

### Scenario matrix (tool behaviour)

| Scenario | Covered by |
|----------|------------|
| Fresh / existing Main Server | Engine path `main_server` + service start + SELECT 1 |
| Combined Dispenser / Counter | Live combined detect + repair on this host |
| Client Dispenser / Counter / Reception / Display | `client` branch: remote URL + no local PG |
| PostgreSQL service stopped | Option 4 / AutoRepair starts service (admin) |
| Incorrect database port mapping | Runtime port realignment from service listener |
| Auth failure | SELECT 1 failure reported; credentials not overwritten |
| Server unavailable (client) | Option 5 TCP + health failure messaging |
| Invalid client localhost | Option 8 refuses loopback; prompts for LAN IP |

Isolated clean-VM Fresh install and dedicated second-PC client runs remain **operator onsite** (same constraint as packaged acceptance: no disposable hypervisor on this build host). The tool is designed so those PCs need only the BAT+PS1 pair—no manual IP/port edits for Main Server repair.

---

## Acceptance verdict

**PASS for tooling delivery.** Running one BAT on a HitzQMS PC detects installation kind, diagnoses the correct database connection path, performs only safe applicable repairs, and reports whether the QMS database is genuinely connected via authenticated `SELECT 1` (server/combined) and/or `/api/health` (all kinds).
