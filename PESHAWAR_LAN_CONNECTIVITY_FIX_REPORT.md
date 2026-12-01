# IBCC Peshawar Branch 2 — LAN / Wi-Fi Connectivity Fix Report

**Product:** HitzQMS IBCC Peshawar Branch 2  
**Version:** 1.0.24  
**Date:** 2026-11-02  
**Scope:** Permanent LAN multi-PC operation + internet-independent local authority  
**Cloud sync:** Intentionally **PAUSED** (not enabled by this work)

---

## 1. Executive summary

LAN clients could not reliably reach Counter, Dispenser, Waiting, Department display, or Reception because the Peshawar development launcher forced Express to bind **loopback only**:

```text
HOST=127.0.0.1
```

That produces a listener usable only on the server PC (`localhost`). Other Wi-Fi / Ethernet PCs cannot connect, even when they are on the same router.

**Fix implemented:** Express now binds `0.0.0.0:5100`. PostgreSQL remains `127.0.0.1:5434`. Client mode continues to connect to the central server URL (never starts a second authoritative DB). Firewall + diagnostic scripts and regression tests were added.

Verified on this server host:

| Check | Result |
|-------|--------|
| Automated LAN regression tests | **11/11 PASS** |
| Isolation tests | **14/14 PASS** |
| Local health with `HOST=0.0.0.0` | **PASS** (`http://127.0.0.1:5100/api/health` → 200) |
| Same-host LAN-IP health | **PASS** (`http://192.168.217.81:5100/api/health` → 200) |
| Socket.IO via LAN IP | **PASS** (engine.io polling → 200) |
| PostgreSQL still loopback | **PASS** (`127.0.0.1:5434`) |
| Branch 1 ports untouched | **PASS** (5000 / 5433 left alone) |
| Cloud sync enabled? | **NO** (`QMS_DISABLE_CLOUD_SYNC=1`) |
| Windows firewall rule created | **Pending Admin UAC** on this machine |
| Second physical client PC | **Not available in this session — onsite required** |
| WAN-down operational drill | **Architecture verified; full outage drill onsite** |

---

## 2. Root cause

### Confirmed code root cause

| Location | Problem |
|----------|---------|
| `scripts/launch-peshawar-dev.js` | Wrote `HOST=127.0.0.1` into `.peshawar-dev/runtime/.env` and child env |
| Resulting listener | Express accepted only loopback connections |
| Client symptom | Other PCs timing out / connection refused to `http://SERVER_LAN_IP:5100` |

`backend/server.js` already defaulted to `HOST \|\| '0.0.0.0'` and already printed LAN URLs. The launcher overrode that default.

### Not the root cause (already healthy)

- Frontend `getBaseUrl.js` / `SocketContext.js` follow `window.location` / configured server URL for LAN.
- Electron **CLIENT MODE** already skips starting Express / PostgreSQL and loads the remote server URL.
- CORS / Socket.IO already allow LAN origins.
- Local PostgreSQL authority + paused cloud outbox path already support offline-WAN operation when LAN is up.

### External blockers that code cannot override

Detected on this host during diagnosis:

- Wi-Fi network profile: **Public** (`vivo`) — inbound LAN is often blocked until set to **Private** and/or firewall rule exists.
- Possible router/AP issues (must be checked onsite): AP/client isolation, guest SSID separation, VLAN split, DHCP IP drift, wireless↔wired isolation.

**Never** port-forward TCP 5100 to the public internet.

---

## 3. Code / config changes implemented

### 3.1 `scripts/launch-peshawar-dev.js`

- Express bind host set to `HTTP_BIND_HOST = '0.0.0.0'`.
- Runtime `.env` now writes `HOST=0.0.0.0` (PostgreSQL stays `LOCAL_PG_HOST=127.0.0.1`).
- Discovers active LAN IPv4 via `backend/utils/networkInfo.js` (excludes loopback, APIPA, prefers Ethernet/Wi-Fi over VPN/virtual).
- Persists advertise URL in isolated `qms-config.json` / `qms-runtime.json`.
- Preserves explicit **client** remote `serverHost` if already configured.
- Startup banner prints:

```text
QMS SERVER (other PCs on Wi-Fi / LAN):
  http://<detected-lan-ip>:5100
LOCAL (this server Electron / browser):
  http://localhost:5100
```

### 3.2 `main.js`

- Backend spawn no longer inherits a loopback `HOST`.
- Missing / loopback `HOST` → forced to `0.0.0.0`.
- Peshawar mode always sets `HOST=0.0.0.0`.
- Client mode unchanged: does **not** start Express or PostgreSQL.

### 3.3 Runtime env

- `.peshawar-dev/runtime/.env` updated: `HOST=0.0.0.0`.
- Cloud sync flag left paused.

### 3.4 New scripts

| File | Purpose |
|------|---------|
| `scripts/setup-peshawar-lan-firewall.ps1` | Idempotent inbound TCP **5100**, Private/Domain, **LocalSubnet** only |
| `scripts/setup-peshawar-lan-firewall.bat` | User-friendly wrapper (UAC elevation) |
| `scripts/diagnose-peshawar-lan.ps1` | Safe diagnostics (no passwords / Supabase keys / DB URLs) |
| `scripts/diagnose-peshawar-lan.bat` | Wrapper |
| `scripts/smoke-peshawar-lan-bind.js` | Temporary bind smoke: local + LAN health + Socket.IO |
| `tests/peshawarLanConnectivity.test.js` | Automated regression suite |

### 3.5 `package.json` scripts

```bash
npm run test:peshawar-lan
npm run peshawar:lan:smoke
npm run peshawar:lan:firewall
npm run peshawar:lan:diagnose
```

### Explicitly unchanged / preserved

- Branch 1 HTTP **5000** / PostgreSQL **5433** / `C:\ProgramData\HospitalQMS` — not modified, not stopped.
- Peshawar PostgreSQL remains loopback **5434** (not opened in firewall).
- Ticket numbering, sequence reset, concurrency safeguards — not altered.
- Printing, voice, local auth — not altered.
- Supabase sync — **not enabled**.

---

## 4. Architecture (target)

```text
LAN / Wi-Fi (same subnet / staff SSID)
        |
        v
Main QMS Server  (Express + Socket.IO on 0.0.0.0:5100)
        |
        v
Local PostgreSQL (127.0.0.1:5434 only)
        |
        +--> Counter / Dispenser / Waiting / Department / Reception clients

Optional (PAUSED):
Local PostgreSQL --> sync_outbox --> Supabase cloud  (disabled; do not enable)
```

Internet/WAN outage with LAN still up:

- Ticket issue / call / skip / complete continue locally.
- Displays and Socket.IO continue on LAN.
- Cloud sync stays paused; outbox retained when/if later enabled by explicit config.

---

## 5. Test results

### A. Automated regression — PASSED

```bash
npm run test:peshawar-lan
# 11 passed, 0 failed
```

Coverage:

- Ports 5100/5434 vs Branch 1 5000/5433
- Launcher no longer forces loopback Express bind
- `main.js` / `server.js` HOST contract
- Firewall/diagnose script contracts
- LAN IP discovery filters
- Proof that `0.0.0.0` is LAN-reachable and `127.0.0.1` is not
- Client mode skips backend
- Cloud sync remains fail-closed / paused wiring

Also: `npm run test:peshawar-isolation` → **14/14 PASS**.

### B. Server-local / same-host LAN bind — PASSED

```bash
npm run peshawar:lan:smoke
```

Observed:

```text
PASS local health 200
PASS LAN health via http://192.168.217.81:5100/api/health 200
PASS Socket.IO LAN probe via 192.168.217.81 200
SMOKE OK
```

Listener contract during smoke: Express on all interfaces (`0.0.0.0:5100`); PostgreSQL remained `127.0.0.1:5434`.

### C. Second-PC Wi-Fi / wired client — NOT EXECUTED HERE

Requires a second hospital PC on the same staff LAN. Use Section 7 after firewall + Private profile.

### D. Real-time multi-role flow — READY AFTER C

Issue ticket → reception/admin → counter call → waiting/department update → skip/complete.  
Socket.IO reconnect + device presence: already implemented; validate onsite after C.

### E. Internet outage / recovery — ARCHITECTURE OK; FULL DRILL ONSITE

- Local authority path does not require Supabase for queue ops.
- Sync remains paused (`QMS_DISABLE_CLOUD_SYNC=1`).
- Onsite: disconnect WAN only, keep router/LAN, run ticket/call/display checks; restore WAN and confirm local ops still work with sync still paused.

### F. Branch isolation — PASSED

- Peshawar HTTP **5100**, DB **5434**.
- Branch 1 listeners (when present) left untouched.
- No ProgramData\HospitalQMS access from Peshawar launcher.

---

## 6. Firewall status on this machine

`scripts/setup-peshawar-lan-firewall.ps1` is ready and idempotent, but creating the rule requires **Administrator / UAC**.

Current status after attempt: **rule not yet present** (`HitzQMS IBCC Peshawar Backend (Port 5100)`).

Also detected: Wi-Fi profile **Public**. Even with correct Express bind, Public + missing rule commonly blocks other PCs.

**Operator action (main server, elevated):**

1. Right-click `scripts\setup-peshawar-lan-firewall.bat` → **Run as administrator**  
   or:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\setup-peshawar-lan-firewall.ps1 -TrustCurrentNetwork
```

2. Confirm rule: Private/Domain, TCP 5100, RemoteAddress LocalSubnet.
3. Re-run:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\diagnose-peshawar-lan.ps1
```

---

## 7. Deployment instructions

### 7.1 Main QMS server (authoritative)

1. On the server PC only:

```bash
npm run dev:peshawar
```

2. Confirm banner shows `HTTP bind: 0.0.0.0:5100` and a **QMS SERVER** URL like `http://192.168.x.x:5100` (IP will vary — do not hardcode).
3. Run firewall setup as Administrator (Section 6).
4. Run diagnostics; expect listener `0.0.0.0:5100` (or server LAN IPv4), PostgreSQL `127.0.0.1:5434`.
5. On the router: create a **DHCP reservation** for the server NIC so the LAN IP stays stable.
6. Local Electron UI may keep using `http://localhost:5100`.

### 7.2 Client PCs (counter / dispenser / waiting / department / reception)

**Do not** start a second authoritative database on clients.

#### Option A — Browser / kiosk on LAN

Open the server URL from the banner, for example:

```text
http://192.168.217.81:5100
```

Then navigate to the role route (admin / dispenser / waiting / counter as deployed).

#### Option B — Electron CLIENT mode

1. Install/start the app in **client** role (not server).
2. Set:

```text
Mode: CLIENT
Server URL: http://<SERVER_LAN_IP>:5100
Role: DISPENSER | COUNTER | WAITING | RECEPTION | ...
```

3. Persist configuration (existing `qms-config.json` client fields).
4. Verify HTTP + Socket.IO reach the **server**, not `localhost` on the client PC.
5. If the server DHCP IP changes, update the client Server URL (or fix DHCP reservation).

**Important:** `localhost` on a client means that client PC, not the hospital server.

### 7.3 Verify multi-PC operations

1. Dispenser issues ticket on client A.
2. Reception/admin on client B sees the ticket.
3. Counter on client C calls next; waiting + department displays update immediately.
4. Skip/complete behave correctly; no duplicate ticket numbers.
5. Disconnect one client briefly; confirm Socket.IO reconnect and device presence recovery.

### 7.4 Internet-independent check

1. Disconnect WAN/internet uplink only.
2. Keep router + switch + Wi-Fi LAN up.
3. Confirm ticket/call/display/print/voice/local login/local reports still work.
4. Confirm app does not block on Supabase (sync remains paused).
5. Restore WAN; local QMS stays up; **do not enable cloud sync**.

---

## 8. Router / AP checklist (onsite IT)

If server-local LAN-IP health works but a second PC fails:

1. **AP / client isolation** off on the staff SSID.
2. Clients not on **Guest** Wi-Fi.
3. Same **VLAN / subnet** as the server.
4. Router LAN firewall allows client → server TCP **5100**.
5. Server IP reserved in DHCP.
6. No wireless-to-wired isolation denying paths.
7. Windows profile **Private** on the server (and preferably clients).

Code fixes cannot override AP isolation or guest-network separation.

**Do not** expose QMS via WAN port forwarding / public IP.

---

## 9. Safety compliance

| Rule | Status |
|------|--------|
| Never modify Branch 1 | Observed |
| Never stop Branch 1 services | Observed |
| Never access `C:\ProgramData\HospitalQMS` from Peshawar path | Observed |
| Never bind PostgreSQL to `0.0.0.0` | Observed (`127.0.0.1:5434`) |
| Never expose 5434 to LAN / firewall | Observed (no DB rule added) |
| Never disable Windows Firewall globally | Observed |
| Never expose Supabase service-role to clients | Observed |
| Never enable cloud sync | Observed (remains paused) |
| Never delete/reset databases | Observed |

---

## 10. Deliverables checklist

- [x] `PESHAWAR_LAN_CONNECTIVITY_FIX_REPORT.md` (this file)
- [x] `scripts/setup-peshawar-lan-firewall.ps1`
- [x] `scripts/setup-peshawar-lan-firewall.bat`
- [x] `scripts/diagnose-peshawar-lan.ps1`
- [x] `scripts/diagnose-peshawar-lan.bat`
- [x] `scripts/smoke-peshawar-lan-bind.js`
- [x] `tests/peshawarLanConnectivity.test.js`
- [x] Launcher + Electron HOST bind fixes
- [x] Automated tests passed
- [x] Server-local + same-host LAN IP tests passed
- [ ] Firewall rule applied (requires Admin on server)
- [ ] Second-PC LAN tests (onsite)
- [ ] WAN-outage operational drill (onsite)
- [ ] Router isolation checks (onsite)

---

## 11. Immediate next actions for hospital IT

1. Restart main server with `npm run dev:peshawar` (picks up `HOST=0.0.0.0`).
2. Run `scripts\setup-peshawar-lan-firewall.bat` as Administrator (approve UAC; use `-TrustCurrentNetwork` if Wi-Fi is still Public).
3. Run `scripts\diagnose-peshawar-lan.bat` and confirm `0.0.0.0:5100 LISTENING`.
4. From a second PC on the **same staff Wi-Fi/LAN**, open `http://<SERVER_LAN_IP>:5100/api/health`.
5. Configure DHCP reservation for the server.
6. Keep cloud synchronization **paused**.
