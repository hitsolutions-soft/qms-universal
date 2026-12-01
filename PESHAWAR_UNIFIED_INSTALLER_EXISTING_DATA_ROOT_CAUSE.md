# PESHAWAR UNIFIED INSTALLER — EXISTING-DATA DETECTION ROOT CAUSE

**Date:** 2026-11-04  
**Symptom:** Setup shows *“This IBCC Peshawar installer is for a fresh PC. Existing QMS data/configuration was found…”* and aborts.  
**Scope:** Investigation only for live ProgramData; **no deletion, move, or overwrite** of detected data.

---

## Exact trigger (pre-fix code)

In `installer/nsis/installer-hooks.nsh` → `!macro customInit`:

```nsis
SetShellVarContext all
IfFileExists "$APPDATA\HospitalQMS\pgdata\PG_VERSION" peshawar_existing_qms
IfFileExists "$APPDATA\HospitalQMS\qms-runtime.json" peshawar_existing_qms peshawar_fresh_ok
peshawar_existing_qms:
  MessageBox ... "This IBCC Peshawar installer is for a fresh PC..."
  Abort
```

### Path resolution

| NSIS context | Meaning |
|---|---|
| `SetShellVarContext all` | All-users shell folders |
| `$APPDATA` | **`C:\ProgramData`** (common Application Data) |
| Effective checks | `C:\ProgramData\HospitalQMS\pgdata\PG_VERSION` **OR** `C:\ProgramData\HospitalQMS\qms-runtime.json` |

**Either file alone caused a hard Abort.** There was no upgrade / workstation / repair branch.

---

## What was found on the investigated machine (read-only)

| Path | Present? | Role in block |
|---|---|---|
| `C:\ProgramData\HospitalQMS\pgdata\PG_VERSION` | **Yes** | Triggers as existing PostgreSQL cluster |
| `C:\ProgramData\HospitalQMS\qms-runtime.json` | **Yes** | Would also trigger even without pgdata |
| `C:\ProgramData\HospitalQMS\installation-mode.txt` | No | Not required for the abort |
| `C:\ProgramData\HospitalQMS\credentials.json` | **Yes** | Not checked by the abort (used later by `install-pg.ps1`) |

`qms-runtime.json` (non-secret fields observed): `role: server`, `serverPort: 5000`, `databasePort: 5433`, `setupCompleted: true`.  
This matches a **shared ProgramData Main Server layout** (often Branch 1 / prior hospital install). **Credentials content is intentionally not reproduced here.**

---

## Registry / other checks

| Check | Role |
|---|---|
| `resolve-installed-version.ps1` (HKLM/HKCU Uninstall 32/64) | Separate **downgrade** guard for genuine newer installs — not the fresh-PC message |
| Branch 1 path hardcode beyond ProgramData | Not used by this abort |
| Workstation-only config | **Also blocked** if only `qms-runtime.json` existed (too broad) |

---

## Why this was incorrect for a universal installer

1. **Upgrade impossible** — any existing `pgdata` aborted Setup before mode selection.  
2. **Workstation install blocked** by mere presence of `qms-runtime.json` (or shared ProgramData leftovers).  
3. **Protection intent was right** (do not wipe DB) but implemented as **“never install”** instead of **“choose safe action”**.  
4. `install-pg.ps1` already had **preserve-existing-cluster** logic that never ran because NSIS aborted first.

---

## Fix direction (implemented separately)

- Keep detection enabled.  
- Remove hard fresh-PC Abort.  
- Offer: Fresh Main Server / Upgrade Existing Main Server / Install Workstation / Repair.  
- Disable invalid modes (e.g. Fresh or Workstation when `pgdata` exists).  
- Backup before upgrade; never delete ProgramData to succeed.

---

## Verdict

| Item | Finding |
|---|---|
| Root cause | `customInit` Abort on `pgdata\PG_VERSION` **or** `qms-runtime.json` under `C:\ProgramData\HospitalQMS` |
| Data deleted by this investigation? | **No** |
| Detection too broad? | **Yes** — config-only runtime blocked all installs |
| Branch 1 / production risk if blindly upgrading? | **Yes** — same ProgramData path; upgrade requires explicit confirmation |
