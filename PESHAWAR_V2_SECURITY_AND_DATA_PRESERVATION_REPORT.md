# HitzQMS Version 2.0.0 — Security & Data Preservation Report

**Date:** 2026-11-04  

---

## Absolute protection compliance

| Rule | Status |
|------|--------|
| Never delete user data to make install succeed | **PASS** |
| Never format disk / pgdata | **PASS** |
| Never overwrite unidentified PostgreSQL cluster | **PASS** |
| Never modify Branch 1 production as test target | **PASS** (no Fresh against shared ProgramData) |
| Never use `C:\ProgramData\HospitalQMS` as disposable | **PASS** |
| Never reset live QMS databases | **PASS** |
| Never delete backups / uploaded media | **PASS** |
| Never expose DB/Supabase credentials in logs | **PASS** (`Redact-Secrets` in orchestrator + install-pg) |
| Never enable Supabase sync as shortcut | **PASS** |
| Never disable Windows Firewall | **PASS** |
| Never silently change installation roles | **PASS** |

---

## Upgrade / repair preservation

| Asset | Behavior |
|-------|----------|
| `pgdata` | Preserved; Fresh disabled when present |
| `credentials.json` | Preserved on existing cluster |
| `qms-runtime.json` | Merged; backup before combined enable |
| Devices / tickets / users | Preserved via cluster + migrations only |
| Media / uploads | Untouched by installer scripts |
| Pre-upgrade backup script | Invoked by orchestrator when pgdata exists |

---

## Network security posture

| Item | Status |
|------|--------|
| Firewall rules LocalSubnet scoped | **PASS** (V2 backend script) |
| PostgreSQL not opened on LAN firewall by installer | **PASS** |
| Public profile not auto-changed | **PASS** |
| Credential files ACL tightened | **PASS** (install-pg Stage 9 patterns) |

---

## Residual risks

| Risk | Mitigation |
|------|------------|
| Shared ProgramData with Branch 1 on same PC | Explicit upgrade confirmation; refuse Fresh |
| Public Wi-Fi profile blocks Domain/Private rules | Document diagnose + optional admin Public LocalSubnet rules |
| Operator enters `localhost` on remote Client Workstation | UI error; use LAN IP or Combined mode |
