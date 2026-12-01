# HitzQMS Version 2.0.0 — Network & Device Verification

**Date:** 2026-11-04  

---

## Network detection (code)

| Item | Status |
|------|--------|
| Dynamic adapter scoring (Ethernet/Wi-Fi, skip APIPA/VPN/virtual) | **PASS** — `backend/utils/networkInfo.js` |
| No hardcoded `192.168.1.10/42/100` as universal defaults | **PASS** |
| Port taken from runtime / health (not assumed fixed 5000/5100 only) | **PASS** (bounded selection 5000–5015 when needed) |
| UDP discovery module packaged | **PASS** — `qmsLanDiscovery.js` |
| Firewall TCP LocalSubnet Domain/Private | **PASS** (V2 backend installer) |
| Firewall UDP 41234 LocalSubnet | **PASS** (V2 backend installer) |
| Auto Public→Private reclassification | **Not done** (by design — forbidden) |
| Multi-PC physical LAN matrix | **NOT TESTED** |
| Public-profile Wi-Fi clients | **PARTIALLY VERIFIED** (prior reports; use diagnose script / `-IncludePublicProfile` with admin approval) |

---

## Combined Main Server + Local Workstation

| Item | Status |
|------|--------|
| NSIS mode present | **PASS** |
| `installationMode=server` + `deviceRole` separate | **PASS** (main.js + InitialSetup + combined tests) |
| Loopback `127.0.0.1:ACTUAL_PORT` for local UI | **PASS** (logic tests) |
| Single PostgreSQL / Express | **PASS** (architecture; no second cluster) |
| Live hardware dispenser on same PC after V2 Setup | **NOT TESTED** |

---

## Workstation roles

| Role | Installer support | Live physical |
|------|-------------------|---------------|
| Dispenser | **PASS** (mode + registration API) | **NOT TESTED** |
| Counter | **PASS** | **NOT TESTED** |
| Reception | **PASS** | **NOT TESTED** |
| Waiting Display | **PASS** | **NOT TESTED** |
| Department Display | **PASS** | **NOT TESTED** |

### Field screenshot (Client Workstation → localhost:5000)

**Classification:** Expected failure for **remote** Client Workstation.  
**Correct action:** Enter Main Server LAN IPv4 + actual HTTP port, or use Combined mode on the Main Server PC (`127.0.0.1`).  
Do not point a client-only install at `localhost` unless Express is running on that same machine.

---

## Onsite checklist

1. On Main Server: confirm `/api/health` shows `version=2.0.0`, `displayVersion=Version 2`, real `serverIP` / `port`, `discoveryPort=41234`.
2. Confirm Windows Firewall Domain/Private rules for TCP HTTP + UDP 41234 LocalSubnet.
3. From a second PC: discovery or manual connect; never use Branch 1 credentials/DB.
4. Combined PC: local role via `127.0.0.1`; remote PCs via LAN IP.
