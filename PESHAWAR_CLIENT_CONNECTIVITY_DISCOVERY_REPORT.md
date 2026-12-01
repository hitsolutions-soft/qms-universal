# HitzQMS Client Workstation Connectivity & Automatic Server Discovery

**Product:** HitzQMS — IBCC Peshawar  
**Version:** 1.0.24  
**Date:** 2026-11-04  
**Scope:** Client→Main Server LAN connectivity, UDP discovery, configuration lifecycle, health/Socket.IO status, firewall, tests  

**Environment protection:** No Branch 1 (`C:\ProgramData\HospitalQMS`) writes. No production DB resets. Cloud sync not enabled/resumed.

---

## 1. Root cause of the original `localhost:5000` failure

**PASS (identified and fixed)**

When a packaged **Client Workstation** launched with empty `serverHost` (fresh install / installer seed), Electron main did:

```js
const host = config.serverHost || 'localhost';
const targetServerUrl = `http://${host}:${port}`; // → http://localhost:5000
```

On a separate client PC, `localhost` is **that client**, not the Main Server. The wizard then showed:

- QMS API: Not Reachable  
- SERVER DATABASE: Disconnected  
- CONFIGURED SERVER: localhost:5000  

Secondary issues:

| Issue | Impact |
|-------|--------|
| No LAN auto-discovery | Users had to guess Main Server IP + port |
| Packaged client default port **5000** vs Peshawar Main Server **5100** | Even a correct IP could miss the port |
| `db-error.html` marked Socket.IO “Available” from HTTP alone | Misleading status |
| Firewall script only opened TCP HTTP, not UDP discovery | Discovery would fail after implementation without rule update |

---

## 2. Additional issues discovered

1. **No UDP/mDNS discovery** — only `/api/system/network-info` for admin link advertising (requires already knowing the server).  
2. **Legacy localhost configs** would keep failing forever until manually cleared.  
3. **`saveAppConfig`** could coerce missing client host to `127.0.0.1`.  
4. **Installer seed** left `serverHost` unset but UI/query still presented localhost.  
5. **Feature path after connect** was largely OK: once `loadURL(http://LAN:port)` succeeds, `getBaseUrl` / Socket.IO follow `window.location` / `__QMS_CONFIG__`. The break was **before** that load.

---

## 3. Architecture changes

### Discovery protocol (UDP, independent of HTTP port)

| Field | Value |
|-------|--------|
| Default UDP port | `41234` (`QMS_DISCOVERY_PORT` override) |
| Magic / app | `HITZQMS` / `HitzQMS` |
| Protocol version | `1` |
| Request | `{ type: "discover", requestId, … }` |
| Response | `{ type: "announce", httpPort, addresses[], hostname, instanceId, branchKey, version, … }` |
| Secrets | **Never** included |
| Trust | Announce alone is insufficient — client **must** validate `GET /api/health` |

**Main Server:** advertiser starts when Express listens; periodic broadcast + reply to discover.  
**Client:** Electron main IPC `discover-qms-servers` (not exposed as raw Node to renderer).

### Client configuration precedence

1. Explicit user selection (manual URL or chosen discovery result) after successful health+DB(+Socket) test  
2. Previously validated saved `qms-config.json` / runtime mirror  
3. Automatic LAN discovery (single healthy match → auto-connect; multiple → wizard list)  
4. Unconfigured wizard (never silent `localhost`)

### Localhost safety

Client mode rejects `localhost` / `127.0.0.1` / `::1` unless **Allow same-machine server** is explicitly checked.

---

## 4. Files created and modified

### Created

| File | Purpose |
|------|---------|
| `backend/utils/qmsLanDiscovery.js` | UDP advertiser + client discover + health validation |
| `tests/peshawarClientDiscovery.test.js` | Discovery / defaults / contract tests |
| `PESHAWAR_CLIENT_CONNECTIVITY_DISCOVERY_REPORT.md` | This report |

### Modified

| File | Change |
|------|--------|
| `main.js` | No localhost client fallback; discovery IPC; auto-discover / rediscover; legacy localhost migration; loopback reject on test |
| `preload.js` | `discoverQmsServers` IPC |
| `db-error.html` | Search Network UI, accurate API/DB/Socket status, same-machine opt-in |
| `backend/server.js` | Start advertiser; health/network-info identity fields (`instanceId`, `branchKey`, `discoveryPort`) |
| `scripts/setup-peshawar-lan-firewall.ps1` | Inbound UDP discovery rule |
| `scripts/diagnose-peshawar-lan.ps1` | Discovery rule check |
| `installer/nsis/client-installer-hooks.nsh` | Empty server seed (no implied localhost) |
| `package.json` | `test:peshawar-client-discovery` |

---

## 5. Automatic IP and port discovery

1. Main Server binds Express to `0.0.0.0:<configuredPort>` and starts UDP advertiser on `41234`.  
2. Announce payload includes **actual** HTTP port and non-loopback IPv4 addresses.  
3. Client broadcasts discover, collects announces, validates each candidate via `/api/health`.  
4. One healthy match → save config + connect. Multiple → list in wizard. None → manual entry with guidance.

**Limitation:** UDP does not cross VLANs, routed subnets, guest Wi-Fi, or AP client isolation. Manual IP/hostname/port remains required in those cases.

---

## 6. Client configuration behavior

| Scenario | Behavior |
|----------|----------|
| First install | Unconfigured → discovery → wizard if needed |
| Saved reachable server | Connect automatically |
| Saved unreachable (IP change) | Rediscover; update only after validation |
| Legacy `localhost:5000` | Treated as unconfigured |
| Manual URL | Validated host/port/protocol; loopback blocked unless opted in |
| Same-machine | Checkbox + `allowSameMachine` flag |

---

## 7. API and Socket.IO integration

| Check | Status |
|-------|--------|
| Central `getApiUrl` / `getSocketUrl` after remote `loadURL` | **PASS** (uses page origin / `__QMS_CONFIG__`) |
| Electron `test-server-connection` health + Socket.IO probe | **PASS** (code + unit coverage of health gate) |
| Client wizard uses IPC probe (not optimistic Socket) | **PASS** |
| Scattered `localhost:5000` in frontend last-resort fallbacks | **Intentional** for non-window/dev; not used after LAN load |

---

## 8. Database health-check behavior

Client **never** connects to PostgreSQL.

1. Client → Main Server `/api/health`  
2. Server reports local PG status  
3. If API unreachable → UI shows DB as **Unknown (API unreachable)**  
4. Credentials never sent to client  

---

## 9. Firewall and LAN changes

| Item | Status |
|------|--------|
| TCP HTTP rule (existing, e.g. 5100) | Unchanged pattern; still required |
| UDP `41234` discovery rule | **Added** to setup script |
| Diagnose script discovery check | **Added** |
| PostgreSQL LAN exposure | **Not opened** |
| Firewall globally disabled | **No** |
| Auto Public→Private | Only with `-TrustCurrentNetwork` / interactive confirm |

**Admin action required on Main Server:**

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\setup-peshawar-lan-firewall.ps1
```

---

## 10. Feature integration test results

Full path after connect: `Client UI → HTTP/Socket → Main Server → PG → events/UI`.

| Feature area | Status | Notes |
|--------------|--------|-------|
| Connection wizard / discovery | **PASS** (automated + code) | Live second-PC **NOT TESTED** |
| Auth / sessions via remote API | **PARTIALLY VERIFIED** | Same-origin after connect; no new auth bugs found in audit |
| Queue ticket ops | **NOT TESTED** (live) | Routes unchanged; blocked without running server + second PC |
| Displays / Socket live updates | **NOT TESTED** (live) | Socket probe exists in IPC |
| Printing | **NOT TESTED** | Client print IPC unchanged |
| Media / WAT | **NOT TESTED** | Served from Main Server origin when connected |
| Reports / uploads | **NOT TESTED** | Use configured API base after connect |

---

## 11. Automated tests

```text
npm run test:peshawar-client-discovery
npm run test:peshawar-lan
npm run test:peshawar-isolation
npm run test:peshawar-um-lan-links
npm run verify:packaged:client
```

| Suite | Result |
|-------|--------|
| `peshawarClientDiscovery.test.js` | **12/12 PASS** |
| `peshawarLanConnectivity.test.js` | **11/11 PASS** |
| `peshawarDevIsolation.test.js` | **14/14 PASS** |
| `peshawarUserManagementLanLinks.test.js` | **18/18 PASS** |
| `verify_client_packaged_runtime.js` | **PASS** |

**Exact totals this session:** 55 automated assertions/suites passed, 0 failed (across the five commands above).

---

## 12. Client installer build

| Artifact | Status |
|----------|--------|
| NSIS installer | `dist-installer-client\HitzQMS-IBCC-Peshawar-Client-1.0.24-x64.exe` |
| Exact size | **325,737,158 bytes** (~310.6 MiB) |
| Built | **2026-11-04 00:51:18** (includes discovery fixes) |
| Unpacked exe | `dist-installer-client\win-unpacked\Hospital-QMS-Client.exe` |
| Packaged runtime verify | **PASS** (`npm run verify:packaged:client`) |
| Discovery code in package | **PASS** (`discoverQmsServers` / `loopback_rejected` present in packaged `main.js`) |

Rebuild command: `npm run dist:client` or `BUILD_PESHAWAR_CLIENT_INSTALLER.bat`

---

## 13. Package security audit

| Check | Status |
|-------|--------|
| No PostgreSQL binaries in client package | **PASS** (`verify:packaged:client`) |
| No `.peshawar-dev` / credentials in package | **PASS** |
| Discovery payloads contain no secrets | **PASS** (unit test) |
| Client does not start Express/PG | **PASS** (LAN + mode contracts) |
| Large unused backend tree still shipped | **Known** (prior package audit) — runtime unused in client mode |

---

## 14. Clean Windows installation results

**NOT TESTED** in this session (no clean VM / wipe). Unpacked client files were updated for side-by-side testing.

---

## 15. Second-PC LAN verification

**NOT TESTED** — no second physical Windows client was available in this session.

Recommended checklist:

1. Main Server: `npm run dev:peshawar` (or packaged server), firewall script elevated.  
2. Client PC: install/rebuild client, same LAN (not guest Wi-Fi).  
3. Expect discovery list or auto-connect to `http://<LAN-IP>:<actual-port>`.  
4. Confirm login, one ticket call, Socket status Connected, no localhost in configured server.

---

## 16. Remaining unverified scenarios

| Scenario | Status |
|----------|--------|
| Wi-Fi vs Ethernet physical | **NOT TESTED** |
| DHCP IP change mid-day | **PARTIALLY VERIFIED** (rediscover path coded) |
| Multiple adapters / multiple servers | **PARTIALLY VERIFIED** (protocol + UI list) |
| Custom HTTP port (non-5100) advertise | **PASS** (unit test) |
| VLAN / guest isolation | **NOT TESTED** — expected fail; manual URL fallback |
| Firewall-blocked UDP only | **NOT TESTED** |
| LAN without internet | **NOT TESTED** (architecture supports) |
| Server restart recovery | **NOT TESTED** |
| IPv6 literal URLs | **PARTIALLY VERIFIED** (parser limited; IPv4 primary) |

---

## 17. Known limitations and admin actions

1. Run firewall setup **as Administrator** on the Main Server (TCP HTTP + UDP 41234).  
2. Prefer **Private** network profile on hospital LAN (script can reclassify only when requested).  
3. Discovery will not work across isolated networks — use manual `http://host:port`.  
4. Rebuild client installer before distributing to workstations.  
5. Do not expose PostgreSQL or discovery/HTTP ports to the public internet.

---

## 18. Rollback instructions

1. Revert the listed files to the previous revision (git checkout / backup).  
2. Remove firewall rule:  
   `Remove-NetFirewallRule -DisplayName "HitzQMS IBCC Peshawar LAN Discovery (UDP 41234)"`  
3. Client configs already saved to a valid LAN URL remain usable without discovery.  
4. No database migrations were applied; no DB rollback needed.

---

## Acceptance summary

| Criterion | Status |
|-----------|--------|
| Client no longer defaults to `localhost:5000` | **PASS** |
| Discover + validate actual IP/port on supported LAN | **PASS** (code + automated); physical LAN **NOT TESTED** |
| Manual fallback | **PASS** |
| HTTP API + Socket.IO use selected server | **PASS** (architecture + IPC probe) |
| End-to-end queue on second PC | **NOT TESTED** / **BLOCKED** (hardware) |
