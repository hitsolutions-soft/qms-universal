# PESHAWAR UNIFIED INSTALLER — FINAL RELEASE REPORT

**Product:** HitzQMS IBCC Peshawar v1.0.24  
**Report date:** 2026-11-04  
**Purpose:** Fresh rebuild after device-role preservation patch (`main.js` + `db-error.html`)

---

## 1. Final installer artifact

| Field | Value |
|---|---|
| **Path** | `dist-installer\HitzQMS-IBCC-Peshawar-Setup-1.0.24-x64.exe` |
| **Absolute path** | `C:\Users\bader\Desktop\HITZQMS_IBCC_PESHAWAR_Source_v1.0.24\dist-installer\HitzQMS-IBCC-Peshawar-Setup-1.0.24-x64.exe` |
| **Fresh build confirmation** | **YES** — electron-builder NSIS target rebuilt (`building target=nsis file=...Setup-1.0.24-x64.exe`); not a rename of the prior package |
| **Build command** | `npm run dist:unified` |
| **Build timestamp** | 2026-11-04T14:52:39.1377800+05:00 |
| **Size (bytes)** | 352,503,166 |
| **Size (MB)** | 336.17 |
| **SHA-256** | `801F240A7677AC5BE6EE1CF4D28C78ADDDD8D61699DEE692059F7814A7B0207D` |

### Hash comparison (must not reuse old hash)

| Build | SHA-256 |
|---|---|
| Previous accepted build (pre–role-preservation patch) | `6C661A8E024C853C6DE01565495DD729A87C93A4764D3F3889E13B225FC8F470` |
| **This release** | `801F240A7677AC5BE6EE1CF4D28C78ADDDD8D61699DEE692059F7814A7B0207D` |

Hashes **differ** → fresh NSIS binary confirmed.

---

## 2. Source requirement verification (pre-build)

| # | Requirement | Result |
|---|---|---|
| 1 | LAN discovery must not force `deviceRole: 'client'` | **PASS** — preserves functional role; sets `installationMode: 'client'` |
| 2 | `installationMode: 'client'` separate from device role | **PASS** |
| 3 | Dispenser / Counter / Reception / Waiting / Department preserved | **PASS** — `WORKSTATION_DEVICE_ROLES` |
| 4 | Connection test must not mark setup complete before role selection | **PASS** — `db-error.html` uses `setupCompleted` only if functional role already chosen |
| 5 | Unconfigured workstation opens `/#/setup` | **PASS** — discovery + saved-server client boot |
| 6 | Completing role selection persists selected role | **PASS** — InitialSetup `saveDeviceConfig` |
| 7 | Reopen preserves selected role | **PASS** — loadAppConfig no longer coerces granular roles to `client` |
| 8 | Main Server install unaffected | **PASS** — NSIS server path + `isServerMode` unchanged for `installationMode: server` |

---

## 3. Packaged source verification (post-build)

Inspected files inside `dist-installer\win-unpacked\resources\app\`:

| Check | Result |
|---|---|
| Packaged `main.js` contains `Preserve functional workstation role` | **PASS** |
| Packaged `main.js` contains `installationMode: 'client'` on discovery save | **PASS** |
| Packaged `main.js` contains `/#/setup` launch when setup incomplete | **PASS** |
| Packaged `db-error.html` contains `preservedRole` + `installationMode: 'client'` | **PASS** |
| Packaged `db-error.html` does **not** hardcode `saveConfig({ deviceRole: 'client'` | **PASS** |
| No `CLIENT_PACKAGE` / `client-package.marker` (universal, not client-only package) | **PASS** |
| `/api/workstations` mounted in packaged `backend/server.js` | **PASS** |
| Migration `036_registered_workstations.sql` packaged | **PASS** |
| Fresh NSIS exe written (builder log line for Setup x64) | **PASS** |

---

## 4. Automated test results (this session — not copied from prior reports)

### Role / unified packaging contracts — `tests/peshawarUnifiedInstaller.test.js`

**9 passed, 0 failed**

1. package.json exposes dist:unified and Setup artifact name — PASS  
2. NSIS hooks offer Main Server and Workstation roles — PASS  
3. main.js separates installationMode from deviceRole — PASS  
4. db-error connection wizard preserves functional deviceRole — PASS  
5. InitialSetup exposes all device roles — PASS  
6. workstation registration API and migration exist — PASS  
7. ConnectionCenter manages registered workstations — PASS  
8. dispenser print routing supports local Electron preference — PASS  
9. unified deliverable is not the Client-only artifact name — PASS  

### Workstation / client deploy contracts — `tests/peshawarClientManualDeploy.test.js`

**11 passed, 0 failed**

### LAN discovery / defaults — `tests/peshawarClientDiscovery.test.js`

**12 passed, 0 failed**

### Mixed-network compatibility contracts — `tests/peshawarMixedNetworkCompatibility.test.js`

**10 passed, 0 failed** (physical matrix rows remain NOT TESTED)

### Aggregate automated checks this session

| Suite | Count | Result |
|---|---|---|
| Unified installer | 9 | PASS |
| Client manual deploy | 11 | PASS |
| Client discovery | 12 | PASS |
| Mixed network | 10 | PASS |
| **Subtotal static/contract** | **42** | **PASS** |

### Packaged runtime verification — `npm run verify:packaged`

**25/25 PASS** (isolated port **5017**; does not bind production 5000)

Includes: V8 blobs, Hospital-QMS.exe, main/backend/express/pgsql/Sumatra, branding, discovery advertiser, exclusions (`.peshawar-dev`, credentials), executable health boot as `EXECUTABLE` / HitzQMS 1.0.24.

### Package security sample

| Check | Result |
|---|---|
| No live `.env` / `credentials.json` / `pg-credentials.json` / `supabase.env` outside `node_modules` | **PASS** |
| Branch 1 / `C:\ProgramData\HospitalQMS` not modified by build | **PASS** (build-only) |
| Production `C:\Program Files\Hospital-QMS` not terminated/overwritten | **PASS** |
| Supabase sync not enabled by packaging | **PASS** |

**Combined automated verification this session:** 42 contract + 25 packaged runtime = **67 PASS**, **0 FAIL**.

---

## 5. Known untested physical scenarios

All remain **NOT TESTED** until performed onsite:

- Same Setup installer on separate Main Server / Dispenser / Counter / Reception / Display PCs  
- Multi-workstation acceptance (1 server + dispenser + counter + display)  
- Thermal ticket printing (Xprinter / USB / network) and safe reprint  
- Ethernet / Wi-Fi / mixed-path live matrix  
- DHCP vs static IP change recovery  
- Offline LAN without internet (live)  
- Pairing-code + heartbeat against a freshly installed Main Server DB  

---

## 6. Release decision

| Criterion | Status |
|---|---|
| Exactly one universal Setup installer | **PASS** |
| Contains latest device-role preservation patch in packaged files | **PASS** |
| New SHA-256 ≠ previous `6C661A8E…` | **PASS** |
| Separate Main Server / Client deliverables required | **No** |
| Physical multi-PC / printer acceptance | **NOT TESTED** |

**Release status for package + automated verification:** **COMPLETE** for the rebuilt universal installer artifact above.  
**Operational acceptance on multi-PC hardware:** still **NOT TESTED**.
