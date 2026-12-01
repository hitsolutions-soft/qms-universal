# PESHAWAR UNIFIED INSTALLER — UPGRADE SAFETY REPORT

**Date:** 2026-11-04  
**Installer target:** Single universal NSIS Setup (`npm run dist:unified`)

---

## Design summary

| Mode | When valid | Behavior |
|---|---|---|
| Fresh Main Server | No `pgdata` | Initialize PostgreSQL + backend; first-admin wizard |
| Upgrade Existing Main Server | `pgdata` present | Confirm → backup → `install-pg.ps1` preserve mode → backend service |
| Install Workstation | No `pgdata` | Write `installation-mode=client`; **no** local PG/backend |
| Repair | `pgdata` or runtime | Same preserve paths; reinstall app files/services |

### Hard refusals (data preserved)

- Fresh Main Server when `pgdata` exists  
- Workstation when `pgdata` exists (no silent Main Server → workstation conversion)  
- Downgrade over genuine newer registered install  

---

## Data protection matrix

| Asset | Fresh | Upgrade/Repair | Workstation | Uninstall |
|---|---|---|---|---|
| `pgdata` | Created new | **Preserved** | Untouched (blocked if present) | **Preserved** (service stopped only) |
| `credentials.json` | Created | **Preserved** by `install-pg.ps1` | Untouched | **Preserved** |
| `qms-runtime.json` | Written | Updated carefully | Seeded only if missing | Version field cleared only |
| Tickets / users / devices | N/A | Via non-destructive migrations | N/A | Preserved in DB |
| Backups | N/A | Written under `upgrade-backups\` | N/A | Preserved |
| Branch 1 ProgramData | Must not be targeted in tests | Explicit YES confirmation on upgrade | Blocked if pgdata | Preserved |

---

## Backup

`installer/postgresql/backup-before-upgrade.ps1`

- Copies runtime/config markers into `C:\ProgramData\HospitalQMS\upgrade-backups\pre-upgrade-<stamp>\`  
- Optional `pg_dump` when credentials + `pg_dump.exe` available  
- **Never** deletes or relocates source `pgdata`  
- Isolated dry-run verified in automated tests (temp dir only)

---

## NSIS / uninstall inspection

| Risk | Mitigation |
|---|---|
| `RMDir` on ProgramData/pgdata | **Not present** in hooks |
| Delete credentials on uninstall | **Not present** |
| Uninstall clears only `installation-mode.txt` + strips runtime `version` | Intentional; DB kept |
| `install-pg.ps1` fresh init over non-empty dir | Blocked with FATAL preserve message |

---

## Device role / workstation identity

- Upgrade/repair keep server installation mode  
- Workstation install does not start PG/Express  
- Application-level `deviceRole` preservation remains in `main.js` / `db-error.html` (prior patch)  
- Upgrades must not silently change workstation roles (NSIS does not rewrite per-user `qms-config.json` device roles)

---

## Known limits

1. Physical upgrade against a live hospital DB was **not** executed in this engagement (protects Branch 1 / ProgramData).  
2. Converting a Main Server PC into a Workstation requires a separate, explicit migration plan — Setup refuses.  
3. Failed mid-upgrade leaves prior `pgdata` in place; restore from `upgrade-backups` + service repair as needed.
