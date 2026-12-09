# HitzQMS-Updater (M1: Remote Software Update Infrastructure)

Standalone `.NET 10 LTS` Windows Worker Service (`HitzQMS-Updater`) providing the foundation for secure, independent remote software updates across all IBCC QMS Universal installations.

## Architecture Overview

- **`HitzQMS.Updater.Core`**: Domain models, versioned release manifest schema + validator, detached Ed25519 manifest signature verifier (`BouncyCastle.Cryptography`), streaming SHA-512 + Win32 Authenticode (`WinVerifyTrust`) verifier, Windows DPAPI (`DataProtectionScope.CurrentUser`) credential store with `NT AUTHORITY\SYSTEM` (`S-1-5-18`) guard, non-destructive backup orchestrator, maintenance-window & active queue detector, safe installer executor (no arbitrary remote PowerShell/shell), post-install backend + PostgreSQL health verifier, local JSONL audit log, and M1 mock HTTP control plane.
- **`HitzQMS.Updater.Service`**: Independent Windows Service (`HitzQMS-Updater`) running under `NT AUTHORITY\SYSTEM` with cryptographic polling jitter and resilient offline handling.
- **`HitzQMS.Updater.Tests`**: Comprehensive xUnit test suite covering cryptographic failures, package tampering, Authenticode mismatches, downgrade/unsupported versions, interrupted downloads, offline resilience, disabled cloud sync, DPAPI/credential isolation, database/outbox/vault preservation, installer failure, and post-failure recovery.

## Protected Configuration Layout

Default machine root: `C:\ProgramData\HitzQMS\updater` (NTFS ACLs restricted to `NT AUTHORITY\SYSTEM` and `BUILTIN\Administrators`):

- `updater-config.json` — Channel, polling interval, jitter ratio, maintenance window, pinned Ed25519 public keys (NEVER private keys).
- `vault\updater_credential.dpapi` — Dedicated per-installation credential encrypted via Windows DPAPI `CurrentUser` under `SYSTEM`. Strictly isolated from `C:\ProgramData\HitzQMS\vault\branch_installation.dpapi` and rejects branch ingestion keys / Supabase `service_role` keys.
- `staging\` — Protected staging directory for atomic `.part` download and cryptographic validation.
- `retained-installers\` — Retains verified previous installers for safe recovery without destructive database rollback.
- `logs\update-attempts.jsonl` — Append-only local audit log of every update attempt and outcome.
- `state\updater-state.json` — Persisted updater state including failure counters and non-destructive recovery metadata.

## M1 Boundaries

- Uses mock HTTP services (`UseMockHttpServices = true`); production Supabase endpoints (`.supabase.co`) are blocked in M1.
- No private Ed25519 signing keys or Authenticode code-signing certificates are stored in this repository.
- No installer build, service deployment, or production branch changes are performed in M1.

## Build & Test

```powershell
dotnet test updater\HitzQMS.Updater.sln --configuration Release
```
