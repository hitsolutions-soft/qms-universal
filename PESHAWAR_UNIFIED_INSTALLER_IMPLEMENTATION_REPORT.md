# PESHAWAR UNIFIED INSTALLER — IMPLEMENTATION REPORT

**Product:** HitzQMS IBCC Peshawar v1.0.24  
**Date:** 2026-11-04  
**Goal:** One Windows x64 installer for Main Server and all workstation roles

---

## Executive summary

The acceptance deliverable is a **single** NSIS Setup executable:

`dist-installer\HitzQMS-IBCC-Peshawar-Setup-1.0.24-x64.exe`

Build command: **`npm run dist:unified`** (alias of `npm run dist`).

NSIS selects **Main Server** vs **Workstation**. First-run `InitialSetup` selects the granular device role. Main Server manages registered workstations through authenticated pairing/approval and heartbeats. Installation role does not grant user permissions.

---

## Supported installation roles

| Installation / device role | How selected | Runtime |
|---|---|---|
| Main Server | NSIS → Main Server; wizard role `server` | Express + PostgreSQL + Socket.IO + discovery advertiser + Admin UI |
| Dispenser | NSIS → Workstation; wizard `dispenser` | Electron UI → Main Server API; **local** thermal print |
| Counter | NSIS → Workstation; wizard `counter` | Counter UI; ops against Main Server |
| Reception | NSIS → Workstation; wizard `reception` | Reception UI |
| Waiting Area Display | NSIS → Workstation; wizard `waiting` | Waiting display + live updates |
| Department Display | NSIS → Workstation; wizard `department` | Department display + live updates |

---

## Architecture changes

### 1. Installation mode ≠ device role (`main.js`)

- `installationMode`: `server` | `client` (from NSIS `installation-mode.txt`)
- `deviceRole`: `server` | `dispenser` | `counter` | `reception` | `waiting` | `department`
- Fixed prior bug where `installation-mode=client` coerced every granular role back to `client` and broke default routing
- `isServerMode()` refuses backend/DB host for client mode and workstation roles

### 2. Universal NSIS (`installer/nsis/installer-hooks.nsh`)

- Role page text lists all workstation types
- Server path: PostgreSQL + backend service
- Workstation path: skips DB/service
- Artifact renamed to include **Setup**

### 3. Workstation registry (new)

- Migration `036_registered_workstations.sql`
- API ` /api/workstations` — register, pairing-code, heartbeat, approve, disable, list, patch
- Admin UI: **Network & Screens → Registered Workstations**
- Client: register during InitialSetup (optional pairing code); `WorkstationHeartbeat` every 30s when approved

### 4. Local dispenser printing

- `resolveDispenserPrintSettings(..., { preferElectronLocal: true })` on Electron dispenser kiosks when no explicit `printMode`
- Ticket create remains on Main Server; print executes via `electronAPI.printLocalReceipt` on the dispenser PC
- Existing safe retry / request-id paths retained

### 5. Discovery / network (retained)

- UDP 41234 discovery optional
- Manual IP/hostname + HTTP port required path retained
- No hardcoded 5000/5100/static org IP as sole configuration

---

## Key files

| File | Change |
|---|---|
| `package.json` | `dist:unified`, Setup `artifactName` |
| `installer/nsis/installer-hooks.nsh` | Universal role page copy |
| `main.js` | installationMode / deviceRole split |
| `backend/db/migrations/036_registered_workstations.sql` | New |
| `backend/routes/workstations.js` | New |
| `backend/config/localDAL.js` | Workstation DAL methods |
| `backend/server.js` | Mount `/api/workstations` |
| `frontend/src/components/InitialSetup.js` | Role lock + pairing + register |
| `frontend/src/components/ConnectionCenter.js` | Fleet management panel |
| `frontend/src/components/WorkstationHeartbeat.js` | New |
| `frontend/src/services/workstationService.js` | New |
| `frontend/src/utils/printRouting.js` | preferElectronLocal |
| `frontend/src/pages/TicketDispenser.js` | Local print preference |
| `frontend/src/context/SettingsContext.js` | deviceId/token/mode |
| `frontend/src/App.js` | Heartbeat mount |
| `tests/peshawarUnifiedInstaller.test.js` | New |
| `BUILD_PESHAWAR_UNIFIED_INSTALLER.bat` | New |

---

## Protection compliance

| Requirement | Status |
|---|---|
| Do not modify Branch 1 production | Honored (no Branch 1 paths written by build) |
| Do not touch live `C:\ProgramData\HospitalQMS` during this work | Honored |
| Do not reset/delete DB / tickets / backups | Honored |
| Do not enable Supabase sync | Honored |
| Do not put production secrets in installer | Honored (exclude filters) |
| Do not expose PostgreSQL to workstation installs | Honored (not started on workstation) |

---

## Known limitations

1. Universal package still **ships** PostgreSQL binaries for Main Server installs; workstations skip activation but the Setup file is large (~336 MB).
2. Legacy `npm run dist:client` remains in repo; it is **not** the acceptance deliverable.
3. Physical multi-PC / thermal printer validation requires onsite hardware (see test report).
4. Admin approval issues a one-time device token in the UI; operator must transfer it to the workstation if pairing code was not used at register time (pairing-code path auto-stores token during setup).

---

## Acceptance mapping

| Acceptance condition | Implementation |
|---|---|
| Same installer on every PC | Setup exe above |
| First PC = Main Server | NSIS Main Server |
| Subsequent PCs = same installer, role config | NSIS Workstation + wizard role |
| Secure registration + heartbeat | `/api/workstations` + Connection Center |
| Dispenser local print | Electron local print preference |
| Live queue on Main Server DB | Client never starts local Express/PG |
| Ethernet / Wi-Fi / mixed | Existing networkInfo + discovery + manual URL |
