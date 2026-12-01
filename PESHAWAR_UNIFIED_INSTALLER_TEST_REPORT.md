# PESHAWAR UNIFIED INSTALLER — TEST REPORT

**Product:** HitzQMS IBCC Peshawar v1.0.24  
**Date:** 2026-11-04  
**Installer under test:** `dist-installer\HitzQMS-IBCC-Peshawar-Setup-1.0.24-x64.exe`  
**SHA-256:** `6C661A8E024C853C6DE01565495DD729A87C93A4764D3F3889E13B225FC8F470`  
**Size / time:** 352,502,827 bytes · 2026-11-04 14:07:54 +05:00

Status vocabulary: **PASS** · **FAIL** · **NOT TESTED** · **BLOCKED** · **PARTIALLY VERIFIED**

---

## 1. Build verification

| Test | Result | Evidence |
|---|---|---|
| `npm run dist:unified` completes | **PASS** | electron-builder exit 0; NSIS target built |
| Exact Setup artifact path | **PASS** | `dist-installer\HitzQMS-IBCC-Peshawar-Setup-1.0.24-x64.exe` |
| Single universal deliverable (no separate server/client required) | **PASS** | One Setup exe; roles in NSIS + wizard |
| Package does not embed `.env` / live credentials | **PASS** | `package.json` exclude filters; package audit |

---

## 2. Automated tests (non-destructive)

| Suite | Result | Notes |
|---|---|---|
| `npm run test:peshawar-unified-installer` | **PASS** | 8/8 |
| `tests/peshawarClientManualDeploy.test.js` | **PASS** | 11/11 (contract) |
| `tests/peshawarClientDiscovery.test.js` | **PASS** | 12/12 |

No automated suite in this run touched Branch 1 production, deleted tickets, or wrote to live `C:\ProgramData\HospitalQMS`.

---

## 3. Installation tests (physical)

| Scenario | Result | Notes |
|---|---|---|
| Same installer on Main Server PC | **NOT TESTED** | Requires clean VM/PC; NSIS aborts if existing `HospitalQMS` pgdata present |
| Same installer on Dispenser PC | **NOT TESTED** | Multi-PC lab required |
| Same installer on Counter PC | **NOT TESTED** | |
| Same installer on Reception PC | **NOT TESTED** | |
| Same installer on Waiting Area Display PC | **NOT TESTED** | |
| Same installer on Department Display PC | **NOT TESTED** | |

Static/code verification of role paths: **PASS** (NSIS + InitialSetup + main.js).

---

## 4. Registration / fleet management

| Test | Result | Notes |
|---|---|---|
| API + migration present | **PASS** | `036_registered_workstations.sql`, `/api/workstations` |
| Admin UI Registered Workstations panel | **PASS** (code) | Connection Center |
| Pairing code issue / consume | **PARTIALLY VERIFIED** | Implemented; not exercised against live Main Server DB in this session |
| Pending → Approve → device token | **PARTIALLY VERIFIED** | Code path present |
| Heartbeat / online-offline window (90s) | **PARTIALLY VERIFIED** | `WorkstationHeartbeat` + enrich logic |
| Duplicate device_id upsert | **PASS** (code) | Unique `device_id` + upsert |
| UDP discovery alone ≠ authorization | **PASS** | Register requires pairing or pending approval |

---

## 5. Functional tests

### Dispenser

| Test | Result |
|---|---|
| Ticket creation on Main Server API | **NOT TESTED** (physical) |
| Local Electron print preference when unset | **PASS** (code) |
| Safe print retry without duplicate ticket | **PARTIALLY VERIFIED** | Existing request-id / recovery paths retained; physical reprint **NOT TESTED** |
| Printer offline / not configured UX | **NOT TESTED** |

### Counter

| Test | Result |
|---|---|
| Call / serve / skip / hold / recall / transfer against Main Server | **NOT TESTED** |

### Displays

| Test | Result |
|---|---|
| Assignment + live Socket.IO updates | **NOT TESTED** |
| Local audio/video on display PC | **NOT TESTED** |

---

## 6. Network tests

| Test | Result |
|---|---|
| Discovery unit contracts | **PASS** (automated) |
| Manual IP/hostname + port path | **PASS** (automated contracts) |
| Ethernet / Wi-Fi / mixed live | **NOT TESTED** |
| DHCP / static IP change recovery | **NOT TESTED** |
| Offline LAN without internet | **NOT TESTED** |
| Discovery across VLANs | **NOT TESTED** (and not promised) |

---

## 7. Multi-workstation acceptance

| Requirement | Result |
|---|---|
| 1 Main Server + ≥1 Dispenser + ≥1 Counter + ≥1 Display | **NOT TESTED** / **BLOCKED** on single-dev host without multi-PC lab |
| End-to-end ticket → DB → local print → call → display | **NOT TESTED** |

---

## 8. Safety checks during this engagement

| Check | Result |
|---|---|
| Branch 1 production unmodified | **PASS** |
| No destructive DB scripts run | **PASS** |
| Supabase sync not enabled | **PASS** |
| Installer not executed against live ProgramData | **PASS** |

---

## Summary scorecard

| Area | Status |
|---|---|
| Unified Setup build | **PASS** |
| Packaging / role model / registration code | **PASS** / **PARTIALLY VERIFIED** |
| Automated contract tests | **PASS** |
| Physical multi-PC / thermal / mixed-network | **NOT TESTED** |

**Overall for code + package deliverable:** **PASS** with physical acceptance remaining **NOT TESTED**.

---

## Recommended onsite checklist (physical)

1. Clean VM/PC #1: install Setup → Main Server → complete wizard → confirm PG service + admin UI.  
2. Issue pairing code from Network & Screens.  
3. Clean PC #2–N: same Setup → Workstation → role → enter server IP/port → pairing code → confirm Approved + heartbeat.  
4. Dispenser: configure `electron_local` printer → issue ticket → confirm DB row + local print only.  
5. Counter: call/serve; Display: live update.  
6. Disconnect NIC briefly; confirm reconnect + offline→online.  
7. Repeat across Ethernet/Wi-Fi mix if available.
