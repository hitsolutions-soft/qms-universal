# PESHAWAR UNIFIED INSTALLER — PACKAGE AUDIT

**Product:** HitzQMS IBCC Peshawar  
**Version:** 1.0.24  
**Date:** 2026-11-04  
**Auditor scope:** Packaging architecture only (no production DB mutation)

---

## Final deliverable

| Field | Value |
|---|---|
| Path | `dist-installer\HitzQMS-IBCC-Peshawar-Setup-1.0.24-x64.exe` |
| Size | 352,502,827 bytes (336.17 MB) |
| Timestamp | 2026-11-04T14:07:54+05:00 |
| SHA-256 | `6C661A8E024C853C6DE01565495DD729A87C93A4764D3F3889E13B225FC8F470` |
| Arch | Windows x64 NSIS |
| Build command | `npm run dist:unified` |

---

## Packaging model

| Item | Finding | Status |
|---|---|---|
| Single universal installer | One NSIS artifact from `package.json` `build` / `npm run dist:unified` | **PASS** |
| Separate Main Server installer required? | No — same Setup exe | **PASS** |
| Separate Client / Dispenser / Counter installers required? | No — role selected in NSIS (server vs workstation) + first-run wizard | **PASS** |
| Legacy `electron-builder.client.yml` | Still present for internal/legacy Client builds; **not** the acceptance deliverable | Noted |
| Artifact name | `HitzQMS-IBCC-Peshawar-Setup-${version}-x64.${ext}` | **PASS** |
| App ID | `com.hospital.queuemanagement` (upgrade-compatible) | **PASS** |
| Executable name | `Hospital-QMS.exe` (internal path preserved) | **PASS** |

---

## Payload contents (universal)

| Component | Bundled in Setup exe? | Activated on Main Server? | Activated on Workstation? |
|---|---|---|---|
| Electron shell + React UI | Yes | Yes | Yes |
| Express backend sources | Yes | Yes (service) | **No** (not started) |
| PostgreSQL binaries (`resources/pgsql`) | Yes | Yes (provisioned) | **No** (not provisioned/started) |
| Socket.IO (via backend) | Yes | Yes | Client connects to Main Server |
| UDP discovery (41234) | Yes | Advertises | Discovers / optional |
| SumatraPDF / Puppeteer print stack | Yes | Available | Local Electron print path |
| Live DB / passwords / Supabase secrets | **Excluded** (`!.env*`, credentials filters) | Generated at install on server only | Not copied |

---

## Role-specific install behavior

### NSIS page (`installer/nsis/installer-hooks.nsh`)

1. **Main Server** — writes `installation-mode.txt=server`, runs `install-pg.ps1`, backend Windows service/firewall, startup shortcut.
2. **Workstation** — writes `installation-mode.txt=client`, **skips** PostgreSQL and backend service.

### First-run wizard (`InitialSetup.js`)

When installer mode is locked by NSIS:

- Main Server → device role **server** only.
- Workstation → **reception / counter / dispenser / waiting / department**.

Device role ≠ user auth role. Login permissions remain server-authoritative.

---

## Secrets / safety audit

| Check | Result |
|---|---|
| `.env*` excluded from package | **PASS** |
| `credentials.json` / `pg-credentials.json` / `supabase.env` excluded | **PASS** |
| Branch 1 `C:\ProgramData\HospitalQMS` not modified by this build | **PASS** (build only) |
| Cloud sync / Supabase not enabled by packaging | **PASS** |
| PostgreSQL not exposed by workstation install path | **PASS** (not started) |

---

## Related non-deliverable artifacts

| Path | Notes |
|---|---|
| `dist-installer\HitzQMS-IBCC-Peshawar-1.0.24-x64.exe` | Older pre-Setup-named build (2026-11-01); supersede with Setup artifact |
| `dist-installer-client\HitzQMS-IBCC-Peshawar-Client-1.0.24-x64.exe` | Legacy dedicated client package; not required for acceptance |

---

## Verdict

**PASS** — One universal Setup installer contains all role payloads; NSIS + first-run configure only the components needed for the selected installation mode/device role.
