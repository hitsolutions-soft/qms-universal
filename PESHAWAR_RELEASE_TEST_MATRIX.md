# HitzQMS IBCC Peshawar — Release Test Matrix (Client 1.0.24)

Legend: **PASS** | **FAIL** | **BLOCKED** | **NOT TESTED** | **CONDITIONAL**

Date: 2026-11-03

## Build & packaging

| ID | Test | Result | Notes |
|----|------|--------|-------|
| P1 | Frontend production build | PASS | CRA build succeeded with eslint warnings |
| P2 | Client electron-builder NSIS | PASS | Artifact produced |
| P3 | Client afterPack required files | PASS | 26 verified; PG forbidden on client |
| P4 | `verify:packaged:client` | PASS | Marker present; PG absent; no secret filenames |
| P5 | PostgreSQL absent from client package | PASS | `resources/pgsql` absent |
| P6 | Main Server `npm run dist` re-run | NOT TESTED | Existing server target left intact; not rebuilt this session |
| P7 | Code signing (org cert) | CONDITIONAL | signtool invoked; org trust not verified |

## Database — local PostgreSQL

| ID | Test | Result | Notes |
|----|------|--------|-------|
| D1 | Connect `hospital_qms_peshawar_dev:5434` | PASS | Read-only script |
| D2 | Migrations count = 35 | PASS | |
| D3 | FK constraints present | PASS | 47 FKs |
| D4 | CRUD / transactions live smoke | NOT TESTED | Avoided mutating fresh DB |
| D5 | Ticket issuance live | NOT TESTED | Server HTTP was down for most of session |
| D6 | Production ProgramData PG provisioning | NOT TESTED | |
| D7 | Branch 1 untouched | PASS | Isolation tests + refused 5433 in readonly check |

## Database — Supabase

| ID | Test | Result | Notes |
|----|------|--------|-------|
| S1 | Credentials provisioned (status) | PASS | URL + keys set (redacted) |
| S2 | Sync paused fail-closed | PASS | Both flags = 1 |
| S3 | REST/schema read-only probe | PASS | Script exit 0; sensitive columns still present |
| S4 | End-to-end sync | NOT TESTED | Must remain paused |
| S5 | Cloud migrations applied | NOT TESTED | Not authorized |
| S6 | Outbox #51/#52 disposition | NOT TESTED | Preserved |

## Automated Peshawar suites

| ID | Suite | Result |
|----|-------|--------|
| T1 | `test:peshawar-isolation` | PASS (14) |
| T2 | `test:peshawar-lan` | PASS (11) |
| T3 | `test:peshawar-cloud-redaction` | PASS (10) |
| T4 | `test:peshawar-cloud-status` | PASS (8) |
| T5 | `test:peshawar-cloud-launch` | PASS (8) |
| T6 | `test:peshawar-um-lan-links` | PASS (18) |
| T7 | `test:peshawar-sequence-reset-skipped` | PASS (13) |
| T8 | Waiting display branding | PASS (8) |
| T9 | Universal WAT video | PASS (16) |
| T10 | Fresh banner removed | PASS (2) |
| T11 | Karachi sequence day | PASS (6) |

## Functional modules (code + automated; live UI where noted)

| Module | Result | Notes |
|--------|--------|-------|
| Auth / lockout / sessions | CONDITIONAL | Covered by existing backend tests historically; live login NOT TESTED this session (HTTP 5100 down) |
| Departments / counters / dispensers | CONDITIONAL | Source + prior suites; live UI NOT TESTED |
| Ticket sequence / concurrency | PASS | Automated sequence-reset suite |
| Displays / branding / no banner | PASS | Automated |
| Universal WAT / Range / FFmpeg | PASS | Automated; physical 1h NOT TESTED |
| Printing hardware | NOT TESTED | |
| Voice hardware playback | NOT TESTED | Assets present; unattended audio not run |
| Reports export | NOT TESTED | |
| Backup/restore destructive | NOT TESTED | Intentionally not run |

## Network / client mode

| ID | Test | Result | Notes |
|----|------|--------|-------|
| N1 | getBaseUrl uses window host | PASS | Source test |
| N2 | Client mode skips backend | PASS | Source + main.js |
| N3 | No hardcoded 10.1.57.125 | PASS | UM LAN link tests |
| N4 | Socket.IO probe in IPC | PASS | Implemented; live probe NOT TESTED (server down) |
| N5 | Second-PC LAN with packaged client | NOT TESTED | |
| N6 | Client first-run wizard UX | CONDITIONAL | Implemented in `db-error.html`; packaged UI launch NOT TESTED |

## Windows installer quality

| ID | Test | Result |
|----|------|--------|
| W1 | Fresh clean Windows install | NOT TESTED |
| W2 | Desktop/Start shortcuts | NOT TESTED (NSIS configured to create them) |
| W3 | Config persistence / reboot | NOT TESTED |
| W4 | Reinstall / uninstall | NOT TESTED |
| W5 | No local PG service on client | CONDITIONAL | Package excludes PG; install-time behavior NOT TESTED on clean PC |

## Internet-independent operation

| ID | Test | Result | Notes |
|----|------|--------|-------|
| I1 | Cloud sync not required for queue ops | PASS | Sync paused; redaction/pause tests |
| I2 | Offline WAN with LAN up | NOT TESTED | Live multi-PC |

---

**Bottom line:** Automated isolation/LAN/cloud-pause/WAT/sequence suites **PASS**. Client EXE **PASS** build + package audit. Clean Windows + second-PC + hardware remain **NOT TESTED** and block full field certification.
