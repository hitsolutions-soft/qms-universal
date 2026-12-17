# Offline Ed25519 Signing Key Ceremony & CI Credential Security Design

## 1. Non-Negotiable Principles

1. **Zero private keys in Git, installers, updater binaries, or branch PCs.**
2. **Offline root generation:** Ed25519 release signing keys are generated on an air-gapped workstation or HSM, never on a developer laptop or unapproved runner.
3. **Strict credential domain separation:**
   - **Branch Operational Sync Key** (`C:\ProgramData\HitzQMS\vault\branch_installation.dpapi`) — operational queue telemetry only. Never accepted by updater endpoints.
   - **Per-Installation Updater Credential** (`C:\ProgramData\HitzQMS\updater\vault\updater_credential.dpapi`, scope `hitzqms_updater_installation_v1`) — unique per machine; only its SHA-256 hash is stored in `updater_installations`.
   - **Restricted Release Publisher Credential** (scope `hitzqms_release_publisher_v1`) — CI/CD GitHub Environment secret only; only its SHA-256 hash is stored in `updater_publishers`.
   - **Supabase `service_role` Key** — exists exclusively inside Supabase Edge Function runtime secrets (`Deno.env`). Never shipped to branches or CI release signing jobs.

## 2. Offline Ed25519 Key Generation Ceremony

Perform on an air-gapped machine (network interfaces disabled, clean OS image, two custodians present):

1. Generate a 32-byte cryptographically random Ed25519 seed (`RandomNumberGenerator.GetBytes(32)` or HSM/YubiHSM Ed25519 key slot).
2. Derive the 32-byte Ed25519 public key (`Ed25519PrivateKeyParameters.GeneratePublicKey().GetEncoded()`).
3. Record:
   - `KeyId` (e.g., `release-key-prod-2026-v1`)
   - Public key Base64 (`44` characters, 32 raw bytes)
   - Public key SHA-256 fingerprint for verbal/written custody verification.
4. Store the private seed in **two** offline encrypted hardware backups (e.g., FIPS-validated USB/HSM split across two physical safes under dual custody).
5. Load the private seed into the protected GitHub Environment secret `HITZQMS_ED25519_PRIVATE_KEY_B64` (scoped strictly to the approval-gated release environments, never accessible to PR/push CI runs).
6. Pin the public key Base64 into `updater/config/updater-config.production.template.json` and the signed updater build configuration (`PinnedEd25519PublicKeys`).
7. Wipe RAM and ephemeral media on the air-gapped machine.

### Key Rotation Procedure

1. Generate `release-key-prod-2027-v2` offline.
2. Ship an updater release containing **both** `v1` and `v2` in `PinnedEd25519PublicKeys`.
3. Wait until fleet telemetry confirms installations have upgraded past the dual-key `minimumUpdaterVersion`.
4. Switch CI signing to `v2`, then retire `v1` in a subsequent updater release.

## 3. Authenticode Code Signing Integration

- Prefer **Azure Trusted Signing** or an **EV Code Signing certificate stored on an HSM/Cloud KMS** (never an unencrypted `.pfx` committed to Git).
- Sign both `HitzQMS.Updater.Service.exe` and `HitzQMS-Setup-v<version>-x64.exe` with SHA-256 file digest (`/fd SHA256`) and an RFC 3161 timestamp (`/tr http://timestamp.digicert.com /td SHA256`).
- Pin the exact certificate `SubjectName` and optional `ThumbprintSha256` inside every signed release manifest (`authenticodePublisher`).

## 4. CI/CD GitHub Environments & Approval Gates

| GitHub Environment | Trigger | Required Reviewers | Secrets Accessible | Rollout Effect |
|---|---|---|---|---|
| *(none — `qms-ci.yml`)* | `push`, `pull_request` | None | None (zero signing or publish secrets) | Tests & unsigned build verification only; **never deploys or installs** |
| `release-pilot` | `workflow_dispatch` / tag | >= 2 Release Approvers | Authenticode + Ed25519 signing + `UPDATER_PUBLISHER_TOKEN_PILOT` | Publishes to `pilot` cohort only |
| `release-limited` | Manual promotion | >= 2 Release Approvers | `UPDATER_PUBLISHER_TOKEN_LIMITED` | Promotes to `limited` rollout percentage |
| `release-stable` | Manual promotion | >= 2 Release Approvers | `UPDATER_PUBLISHER_TOKEN_STABLE` | Promotes to `stable` (100%) |
