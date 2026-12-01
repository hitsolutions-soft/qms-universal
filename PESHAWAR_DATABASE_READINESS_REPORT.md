# HitzQMS IBCC Peshawar — Database Readiness Report

Date: 2026-11-03  
Scope: Pre-release readiness for Client 1.0.24 packaging  
Safety: Read-only / non-destructive checks only. Cloud sync left **paused**. Branch 1 not modified.

---

## A. Local PostgreSQL (authoritative)

### Peshawar isolated development (this workspace)

| Property | Value | Status |
|----------|--------|--------|
| Host | `127.0.0.1` | PASS |
| Port | `5434` | PASS |
| Database | `hospital_qms_peshawar_dev` | PASS |
| User | `qms_peshawar_dev` | PASS |
| Runtime root | `.peshawar-dev/runtime/` | PASS |
| Migrations | 35 applied | PASS |
| Public tables | 36 | PASS |
| Foreign keys | 47 | PASS |
| Ticket rows | 0 (fresh reset baseline) | PASS |
| LAN exposure of PG | Loopback-only by design | PASS (architecture) |

**Not claimed in this session:** live CRUD smoke against the running Express API (HTTP 5100 was not listening during DB status checks). Schema/migrator readiness is PASS from prior `dev:peshawar` init and isolated WAT test migrations on disposable `hospital_qms_test`.

### Production Main Server ProgramData

Packaged Main Server installations continue to use `C:\ProgramData\HospitalQMS` with installer-provisioned PostgreSQL (not the 5434 dev cluster).  
**Fresh production PG install verification:** NOT TESTED in this client-focused session.  
**Branch 1:** Do not use / do not modify. Isolation tests PASS.

### Client PC expectation

Client installer must **never** create or start a local authoritative database. Package verification confirms PostgreSQL binaries are absent.

---

## B. Supabase (cloud replica)

| Property | Value | Status |
|----------|--------|--------|
| Project | `https://gyfhbulsjpzbretqykjy.supabase.co` | Reachable/provisioned (status tool) |
| Credentials in `.peshawar-dev/runtime` | Present (redacted in logs) | PASS (server-side only) |
| `QMS_DISABLE_CLOUD_SYNC` `.env` | `1` | PASS paused |
| `QMS_DISABLE_CLOUD_SYNC` `supabase.env` | `1` | PASS paused |
| Effective flag | fail-closed PAUSED | PASS |
| Sync worker | Not running during check | N/A |
| Remote sensitive columns | password / tokens / patient fields still present | CONDITIONAL — historical risk |
| RLS completeness | Prior audits: incomplete; service_role bypasses RLS | FAIL vs hardened target (known) |
| Cloud nullable password migration | Prepared historically; not applied here | NOT TESTED / not authorized |
| Outbox #51 / #52 | Not disposed | BLOCKED pending separate approval |
| E2E replication | Not run | NOT PASS |

### Security posture for this release

- Push-time payload redaction tests: **PASS**
- Sync remains **paused** — no new cloud writes from this work
- Client package contains **no** Supabase secrets

---

## C. Combined readiness verdict

| Path | Ready for client candidate? | Ready to claim full dual-DB release? |
|------|------------------------------|--------------------------------------|
| Local PG (server-side) | YES for client dependency (dev cluster healthy) | Production ProgramData path still needs dedicated install verification |
| Supabase replica | Compatible while **paused** | **NO** — sync paused; remote sensitive schema/data risks unresolved |

**Client installer may ship as a candidate while cloud synchronization remains paused.**
