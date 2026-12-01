# HitzQMS — Client Runtime Connectivity Root Cause Report

**Product:** HitzQMS — IBCC Peshawar  
**Version under investigation:** 1.0.24  
**Date:** 2026-11-04  
**Client installer SHA-256 (rebuilt for manual multi-PC acceptance):** `27FBA878D24B6824C4B764D8884FD13EAAD533F56354AE3695A6C9B800DBD2D3`  
**Previous client SHA-256:** `937EEFF2DB375A5CE9DC96CE027CFECF8C2FC7E9F2E44FB31CEE337101FAC094`  
**Artifact:** `dist-installer-client\HitzQMS-IBCC-Peshawar-Client-1.0.24-x64.exe`

**Protection posture:** Branch 1 `C:\ProgramData\HospitalQMS` was not modified. No production DB reset. No Supabase sync enabled. No PostgreSQL credentials exposed. No destructive tests against Branch 1.

---

## Executive verdict

The new **Client** installer is not the primary failure. Runtime connectivity fails because:

1. **The packaged / installed Main Server does not advertise UDP discovery** (`qmsLanDiscovery.js` missing from `dist-installer\win-unpacked` dated 2026-11-01, and from `C:\Program Files\Hospital-QMS`).
2. **Peshawar Main Server HTTP (5100) is not running** on the investigated host; only Branch 1 HTTP **5000** answers.
3. **Windows network profile is Public**, while existing Peshawar firewall rules (when present) are scoped to **Private/Domain only** — so even a correct Main Server can remain unreachable from other PCs.
4. **No Peshawar firewall rules exist** on this host for TCP 5100 or UDP 41234.

Client auto-discovery and “Search Network” therefore find **zero** servers. Manual connect to `localhost:5000` / Branch 1 is rejected by the new client (correct). The UI shows Not Reachable / Not configured — the same operational failure class as before, even though the silent `localhost` synthesis bug was already fixed in the client package.

**A new Client installer is NOT required to fix the primary root cause.**  
**A new Main Server installer/update IS required**, plus firewall setup on the Main Server PC.

Physical second-PC live LAN: **NOT TESTED** on this workstation (Branch 1 Main Server present; client installer correctly blocked by pgdata guard).

---

## Phase 1 — Installed / runtime reproduction

| Check | Result |
|-------|--------|
| 1. Executable actually running | `C:\Program Files\Hospital-QMS\Hospital-QMS.exe` (PID 8844) — **Branch 1 / full Main Server**, started 2026-10-31 |
| 2. Latest client installed? | **No.** `Hospital-QMS-Client.exe` / `HitzQMS Client` install paths absent |
| 3. Older instance still running? | Yes — Branch 1 Hospital-QMS on TCP 5000 |
| 4. Electron / package version | Installed Branch 1 `package.json` version **1.0.0** (not Peshawar 1.0.24 client) |
| 5. Config directory | Branch 1 userData: `%APPDATA%\hospital-queue-management-system` |
| 6. Saved server config (sanitized) | `serverHost=127.0.0.1`, `serverPort=5000`, `role=server`, `setupCompleted=true` |
| 7. `serverHost` | Loopback (server mode) — **not** a client LAN target |
| 8–10. UDP discovery | **UDP 41234 not bound**; discovery search → **0 responses** |
| 11. Discovered servers validated | N/A (none discovered) |
| 12. `/api/health` | `http://127.0.0.1:5000` and `http://192.168.1.8:5000` → **OK** (Branch 1). Port **5100** → **ECONNREFUSED** |
| 13. Socket.IO | Port 5000 engine.io polling → **OK**. Port 5100 → fail |

### Packaged client under test (not installed here)

| Item | Value |
|------|-------|
| Unpacked exe | `dist-installer-client\win-unpacked\Hospital-QMS-Client.exe` |
| `client-package.marker` | Present |
| `qmsLanDiscovery.js` | Present |
| Silent `serverHost \|\| 'localhost'` | **Removed** (verified) |
| Installer SHA-256 | Matches expected `937EEFF2…FAC094` |

### Timestamped diagnostics written

- `scratch/runtime-diagnostics/runtime_20261104_130122.txt`
- `scratch/runtime-diagnostics/client-runtime_2026-11-04T08-03-13-983Z.json` (no advertiser → 0 UDP replies)
- `scratch/runtime-diagnostics/client-runtime_2026-11-04T08-03-21-831Z.json` (temp advertiser → 1 UDP reply)

---

## Phase 2 — Stale configuration lifecycle

| Topic | Finding |
|-------|---------|
| Electron `userData` | Product name / appId driven. Client package uses `com.hospital.queuemanagement.client` → separate from Branch 1 `hospital-queue-management-system` |
| Machine config | Packaged runtime still reads/writes `C:\ProgramData\HospitalQMS\qms-runtime.json` (compatibility). Client installer seeds empty `serverHost` only when file **missing** |
| NSIS reinstall | Does **not** wipe userData `qms-config.json`; prior client settings survive upgrades |
| Legacy localhost | Client `loadAppConfig` clears loopback `serverHost` unless `allowSameMachine` |
| Env overrides | `PORT` / Peshawar isolation env honored; client package forces client role via marker |
| Default URL | Unconfigured client → empty URL → discovery → wizard. **No silent localhost** in current client `main.js` |
| Safe reset | `reset-app-config` IPC now backs up `qms-config.json` under `config-backups/` and clears client server selection without deleting ProgramData/DB |

**Do not** delete all AppData as a fix. Use the backup reset path or clear only `serverHost` / `serverUrl` after backup.

---

## Phase 3 — Main Server discovery advertiser

| Check | Result |
|-------|--------|
| Source `backend/utils/qmsLanDiscovery.js` | Present; `server.js` starts advertiser in `onServerStarted` |
| Packaged Main Server `dist-installer\win-unpacked` (2026-11-01) | **`qmsLanDiscovery.js` ABSENT** |
| Packaged Main `server.js` discovery import | **ABSENT** (pre-discovery build) |
| Installed `Program Files\Hospital-QMS` | **`qmsLanDiscovery.js` ABSENT** |
| UDP 41234 bound | **No** |
| Advertises HTTP port / LAN IPv4 | N/A — advertiser not running |
| Survives restart | N/A until Main Server rebuilt |
| Desktop “QMS Branch 2 Peshawar” tree | Also **no** discovery module |

### Live proof

- Without advertiser: UDP responses = **0**
- With temporary advertiser (`--with-temp-advertiser`): UDP responses = **1** (client discovery code works)

**Conclusion:** Updating only the Client installer cannot make auto-discovery succeed against an older Main Server that never binds UDP 41234.

### Main Server update / rebuild instruction

On the **Peshawar Main Server build machine** (this source tree), after confirming Branch 1 is not the install target:

```bat
cd HITZQMS_IBCC_PESHAWAR_Source_v1.0.24
npm run test:peshawar-client-discovery
npm run dist
npm run verify:packaged
```

`verify:packaged` must now **PASS DISC-01 / DISC-02** (`qmsLanDiscovery.js` present + `server.js` imports advertiser).

Install/upgrade the resulting `dist-installer\HitzQMS-IBCC-Peshawar-1.0.24-x64.exe` on the **Peshawar Main Server PC only**. Confirm after start:

- TCP **5100** listening on `0.0.0.0`
- UDP **41234** bound
- `GET /api/health` includes `discoveryPort` / `discoveryEnabled` / `branchKey` / `instanceId`
- Run: `npm run peshawar:lan:diagnose`

---

## Phase 4 — Firewall and network profile

| Finding | Detail |
|---------|--------|
| Active profile | **Wi-Fi “HOME NET” → Public** |
| Peshawar TCP 5100 rule | **Missing** |
| Peshawar UDP 41234 rule | **Missing** |
| Script default profiles | Domain + Private, LocalSubnet only |
| Public mismatch | Private/Domain rules **do not apply** on Public |
| Firewall disabled? | **No** (and must not be) |

### Script update

`scripts/setup-peshawar-lan-firewall.ps1` now supports:

```powershell
# Preferred if staff network can be trusted as Private:
.\scripts\setup-peshawar-lan-firewall.ps1 -TrustCurrentNetwork

# If network must remain Public (admin explicit approval):
.\scripts\setup-peshawar-lan-firewall.ps1 -IncludePublicProfile
```

`-IncludePublicProfile` adds **separate** Public-profile rules for TCP HTTP + UDP 41234, still **LocalSubnet only**. It does **not** auto-reclassify Public→Private and does **not** open PostgreSQL.

If campus policy blocks inbound LAN access even with LocalSubnet Public rules, that is an external limitation — report to site IT (AP isolation / VLAN).

---

## Phase 5 — Separated HTTP / UDP / Socket.IO / DB

| Layer | Result |
|-------|--------|
| UDP discovery started (client diagnostic) | Yes |
| UDP search sent | Yes |
| UDP responses (no Main advertiser) | **0** |
| UDP responses (temp advertiser) | **1** (HTTP port advertised 5100) |
| Candidate validation vs 5100 | Fail — nothing listening on 5100 |
| HTTP `/api/health` :5000 | Reachable; HitzQMS; DB Connected; **no discovery fields** |
| HTTP `/api/health` :5100 | Unreachable |
| Socket.IO :5000 | Handshake OK |
| Socket.IO :5100 | Fail |
| Database | Via API only on :5000 → Connected. Client never opens PostgreSQL |

---

## Phase 6 — Configuration precedence (current client source)

1. Explicit user-selected validated server  
2. Previously saved validated config  
3. Auto-discovered + health-validated server  
4. Manual entry wizard  
5. Unconfigured state  

Failed/stale loopback config → treated as unconfigured → discovery (not silent localhost). Valid manual selection is not overwritten by a different discovery candidate unless rediscovery runs after the saved server becomes unreachable.

---

## Phase 7 — Fallback when UDP fails

Client `db-error.html` wizard:

- Explains LAN / firewall / Main Server discovery requirements  
- Manual IP/hostname + HTTP port  
- Independent Test & Save (HTTP + Socket.IO via IPC)  
- Saves only after validation  
- Loopback blocked unless “Allow same-machine server”

UDP is **not** mandatory across VLANs / guest Wi-Fi.

---

## Phase 8 — Test results

| Suite / check | Result |
|---------------|--------|
| `npm run test:peshawar-client-discovery` | **12/12 PASS** |
| `npm run verify:packaged:client` | **PASS** (includes discovery module checks) |
| `npm run verify:packaged` (current Main `dist-installer`) | **FAIL DISC-01, DISC-02** (proves stale Main package) |
| `npm run peshawar:client:runtime-diagnose` | Exit 2 — package asymmetry + 0 UDP replies |
| `npm run peshawar:client:runtime-diagnose:advertiser` | 1 UDP reply; confirms client discovery path |
| `scripts/diagnose-peshawar-lan.ps1` | Public profile; no 5100; no UDP 41234; missing firewall rules |
| Fresh client install on this PC | **NOT TESTED** (pgdata guard / Branch 1 present) |
| Second-PC live LAN | **NOT TESTED** |
| Public-profile rule creation elevated | **NOT TESTED** (requires admin approval) |

---

## Exact code / script changes made in this investigation

| File | Change |
|------|--------|
| `scripts/setup-peshawar-lan-firewall.ps1` | `-IncludePublicProfile` narrowly scoped Public LocalSubnet rules |
| `scripts/diagnose-peshawar-lan.ps1` | Public mismatch reporting; UDP 41234 listener check; Public rule presence |
| `scripts/diagnose-peshawar-client-runtime.js` | **New** separated UDP/HTTP/Socket/DB diagnostic |
| `scripts/verify_packaged_runtime.js` | DISC-01 / DISC-02 Main Server discovery packaging gates |
| `scripts/verify_client_packaged_runtime.js` | Assert discovery module + no localhost fallback |
| `main.js` | Safe `reset-app-config`; Socket.IO hard-required before success; refuse Express spawn on client; manual-primary client boot path |
| `db-error.html` | Manual IP/port is primary; discovery optional; save only if HTTP+DB+Socket OK |
| `package.json` | `peshawar:client:runtime-diagnose` + `test:peshawar-client-manual-deploy` |
| `tests/peshawarClientDiscovery.test.js` | Assert `IncludePublicProfile`; never disable firewall |
| `tests/peshawarClientManualDeploy.test.js` | **New** multi-PC manual deploy acceptance contracts |

---

## Is a new installer required?

| Package | Rebuild now? | Reason |
|---------|--------------|--------|
| **Main Server** (`npm run dist`) | **YES — required** | Current `dist-installer` lacks discovery advertiser; clients cannot auto-find it |
| **Client** (`npm run dist:client`) | **DONE** — SHA `27FBA878…DBD2D3` | Socket.IO hard gate; manual entry primary; Express spawn refused on client. Prior SHA `937EEFF2…` obsolete for acceptance |

Do **not** treat unit-test or package-verify PASS on the **client** alone as proof of multi-PC connectivity.

---

## Normal multi-PC Client deployment (acceptance)

### Required technician workflow

1. Install the **same** Client Workstation NSIS on any Windows 10/11 x64 PC (no Express/PostgreSQL on that PC).  
2. On first launch, enter the Main Server’s **actual** LAN IP or hostname and **actual** HTTP port  
   (example format only: `http://192.168.1.100:5000` — never hardcoded).  
3. Click **Test & Save Server Connection**.  
4. Client independently validates: HTTP `/api/health` → DB status via that API → Socket.IO.  
5. Save occurs **only** if all three pass; address persists across restart and NSIS upgrade.  
6. Application loads from the configured Main Server; all clients share that one server.

### Contract status (automated)

| Requirement | Status |
|-------------|--------|
| Manual IP/hostname + custom HTTP port without rebuild | **PASS** (source + tests) |
| UDP discovery optional / not mandatory | **PASS** |
| Validate HTTP + DB-via-API + Socket.IO before save | **PASS** (hard fail if Socket.IO down) |
| No silent localhost fallback | **PASS** |
| Client never starts Express/PostgreSQL | **PASS** (package marker + startBackend guard) |
| Config fields persist (`serverHost` / `serverPort` / `serverUrl`) | **PASS** (contract) |
| `npm run test:peshawar-client-manual-deploy` | **11/11 PASS** |
| Physical multi-workstation live LAN + queue ops | **NOT TESTED** |

### Exact update steps (Main Server + Client Workstation)

#### A. Main Server PC (Peshawar Branch 2)

1. Build/verify Main Server from this source (`npm run dist` → `verify:packaged` must pass DISC-*).  
2. Install/upgrade Main Server NSIS on the **Peshawar server PC** (never onto Branch 1 production paths).  
3. Start Main Server; confirm its real HTTP port listening on `0.0.0.0` (commonly 5100 for Peshawar).  
4. Elevated firewall setup for that HTTP port (+ UDP 41234 if discovery desired).  
   If Wi-Fi is Public: `-IncludePublicProfile` (admin-approved) or `-TrustCurrentNetwork`.  
5. Run `scripts\diagnose-peshawar-lan.ps1` until HTTP LAN health + Socket.IO pass.  
6. Reserve/DHCP-fix the server LAN IPv4 and give that address to technicians.

#### B. Every Client Workstation

1. Install the **rebuilt** Client NSIS (post Socket.IO-gate / manual-primary wizard).  
2. Enter `http://<SERVER_LAN_IP_OR_HOSTNAME>:<ACTUAL_HTTP_PORT>` (or host + port fields).  
3. **Test & Save** — must show HTTP, Database (via API), and Socket.IO all OK.  
4. Confirm after restart the same server loads without prompting for localhost.  
5. Repeat on additional workstations with the **same** installer and **same** Main Server address.  
6. Live queue/Socket.IO operations across PCs: mark **PASS** only after onsite evidence.

#### C. What not to do

- Do not require UDP discovery for go-live.  
- Do not hardcode any LAN IP/port into source or installer seeds.  
- Do not install Client on the Main Server PC that already hosts `pgdata`.  
- Do not point Peshawar clients at unrelated Branch 1 production unless that is the intentional Main Server.  
- Do not disable Windows Firewall or open PostgreSQL to the LAN.  
- Do not enable Supabase sync as part of this fix.  
- Do not delete `C:\ProgramData\HospitalQMS` on Branch 1.

---

## Root cause (one paragraph)

The Client 1.0.24 installer correctly ships LAN discovery and refuses silent `localhost` fallback, but the **Main Server package and installed Main Server binaries still predate the discovery advertiser**, so UDP 41234 never answers. On the investigated network the profile is **Public** and **no Peshawar firewall rules exist**, and Peshawar HTTP **5100** is not listening—only Branch 1 **5000** answers without discovery metadata. **Normal deployment does not depend on UDP:** technicians enter the Main Server IP/hostname and HTTP port, Test & Save (HTTP + DB-via-API + Socket.IO), and continue. That manual path is now the primary acceptance workflow; discovery remains optional convenience once the Main Server advertiser and firewall are updated.

---

## Wired Ethernet + Wi-Fi + mixed-network compatibility

### Supported deployment paths (design)

| Main Server | Client | Design expectation |
|-------------|--------|--------------------|
| Ethernet | Ethernet | Connect via scored LAN IPv4 + manual URL |
| Wi-Fi | Wi-Fi | Connect (same SSID/broadcast domain for discovery) |
| Ethernet | Wi-Fi | Connect when same routable LAN; discovery if same L2 domain |
| Wi-Fi | Ethernet | Connect when same routable LAN; discovery if same L2 domain |
| Ethernet | Multiple Wi-Fi clients | Same as above |
| Wi-Fi | Multiple Ethernet clients | Same as above |
| DHCP or static | DHCP or static | Supported; stale saved IPs rediscover/manual re-entry |

Same Client installer for all paths. Manual IP/hostname + HTTP port always supported when TCP is permitted.

### Implementation updates (this pass)

| Area | Behavior |
|------|----------|
| `backend/utils/networkInfo.js` | Classifies Ethernet vs Wi-Fi; excludes loopback/APIPA/virtual; fingerprint; guidance; same-subnet ranking |
| `backend/utils/qmsLanDiscovery.js` | Advertises Ethernet+Wi-Fi addresses (not virtual); per-subnet broadcast; refresh on interface/IP change; clients prefer reachable same-subnet URL |
| Express bind | Remains `0.0.0.0` so both adapter families can reach HTTP/Socket.IO |
| PostgreSQL | Remains server-local only; clients never connect directly |
| Firewall/diagnostics | Public-profile option retained; host-firewall vs infrastructure blockers explained; Ethernet/Wi-Fi adapter inventory |
| Wizard | Documents Ethernet/Wi-Fi + guest/AP isolation / VLAN limits |
| Tests | `npm run test:peshawar-mixed-network` → **10/10 PASS** |

### Physical hardware matrix

| Scenario | Status |
|----------|--------|
| Main Eth → Client Eth | **NOT TESTED** |
| Main Wi-Fi → Client Wi-Fi | **NOT TESTED** |
| Main Eth → Client Wi-Fi | **NOT TESTED** |
| Main Wi-Fi → Client Eth | **NOT TESTED** |
| Multi client mixed media | **NOT TESTED** |
| DHCP / static addressing | **NOT TESTED** |
| Auth + tickets + live display + reconnect | **NOT TESTED** |

Contract/unit evidence does **not** replace onsite Ethernet/Wi-Fi validation.

### Wi-Fi limitations (explicit)

Discovery is **not** guaranteed on guest Wi-Fi, AP client isolation, or cross-VLAN paths. Manual configuration must still work whenever HTTP/Socket.IO are routed and firewalled correctly.

---

## Follow-up (shipping)

1. Rebuild **Client** (`npm run dist:client`) → `verify:packaged:client` → record Client SHA-256 (include mixed-network client files).  
2. Rebuild **Main Server** (`npm run dist`) → `verify:packaged` DISC-* PASS → record Main Server SHA-256 (advertiser refresh + dual-media ads).  
3. Re-run `test:peshawar-client-manual-deploy`, `test:peshawar-client-discovery`, `test:peshawar-mixed-network`.  
4. Perform physical Ethernet/Wi-Fi matrix + second-PC live queue/Socket.IO ops; replace **NOT TESTED** with dated evidence.
