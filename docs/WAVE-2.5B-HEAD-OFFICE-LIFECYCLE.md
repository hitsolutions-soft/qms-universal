# Wave 2.5B — Universal Head Office Lifecycle Integration

Status: **implemented locally, not committed**. Nothing was pushed or deployed, and no installer was built. The Head Office Portal repository was only read.

## 1. Portal contracts (read from the Portal, not changed)

Every endpoint that authenticates with a branch key returns `{ success:false, code, error }` on failure. The endpoints are `branch-sync-ingest`, `branch-sync-watermarks`, `branch-feedback-sync` and `branch-rotate-key`.

| HTTP | `code` | Meaning | Universal behaviour |
|---|---|---|---|
| 403 | `INSTALLATION_SUSPENDED` | Temporary | Hold the outbox and keep the credentials. The heartbeat keeps probing and recovery is automatic. |
| 403 | `INSTALLATION_INACTIVE`, `BRANCH_INACTIVE` | Temporary | Same as suspended. |
| 403 | `INSTALLATION_REVOKED` | **Permanent.** The Portal refuses to reactivate a revoked installation. | Stop both loops and never send that key again. Pending events are kept. |
| 401 | `INVALID_BRANCH_CREDENTIALS` | Unknown key, or a key replaced by rotation | Existing auth-error handling: backoff, and outbox rows are not used up. |
| 403 | `CROSS_BRANCH_ACCESS_REJECTED`, `INSTALLATION_MISMATCH`, `SYNC_PROTOCOL_DOWNGRADE_REJECTED` | Not a lifecycle state | Existing handling, unchanged. |

The other two endpoints have their own responses:
- **`branch-revoke`** (branch disconnect) returns `200 { revoked, already_revoked, revoked_at }`. It also works when the installation is suspended or already revoked.
- **`branch-rotate-key`** returns a key generated on the server, `api_key`, together with the endpoint URLs. A key supplied by the client is rejected with `CLIENT_SUPPLIED_KEY_FORBIDDEN`.

## 2. What was wrong

1. Lifecycle states were found by matching words in the error text, in 5 places in the publisher and once in the feedback worker. `INSTALLATION_INACTIVE` and `BRANCH_INACTIVE` were treated as generic auth errors.
2. A suspension was stored as `pairingStatus: 'revoked'`.
3. The feedback worker stopped itself on suspension, and nothing restarted it after reactivation.
4. A permanently revoked branch kept sending its dead key every 5 s, and again after every restart.
5. Disconnect ignored the structured `branch-revoke` response, including `already_revoked`.
6. There was no client for the Portal's `branch-rotate-key` endpoint. Rotation only accepted a pasted key or an activation code.

## 3. Changes (Universal only)

### `backend/services/headOfficeSyncPublisher.js`
- **`classifyHeadOfficeLifecycleResponse(status, body)`** (exported) classifies by `code` first. The text fallback only runs when the body has no `code`, which keeps older Portals working. Any other structured 403 is never treated as a lifecycle state.
- **`_enterLifecycleHold()`** replaces the 5 duplicated blocks. It sets the hold flags and records `lifecycleState`, `lifecycleCode` and `lifecycleChangedAt`. It still emits `revocation`, as before, and also emits a new `lifecycleChange` event, once per transition.
  - It **never** touches DPAPI credentials or outbox rows.
  - On permanent revocation, `_haltForPermanentRevocation()` clears the heartbeat and sync timers.
- **`_noteLifecycleRecovered()`** runs when a heartbeat or active probe gets HTTP 200 after a temporary hold. It sets the state to active, saves `idle`, and emits `reactivated`. The heartbeat loop already drains the outbox immediately once connectivity is restored.
- **Revoked key refused locally.** The SHA-256 fingerprint of the revoked key is kept in memory. `_postBatchToEndpoint()` and the heartbeat refuse that key without any network request, so a manual Sync Now, a restart of the loops, or re-saving the same key all stay local.
  - Any different key, such as one from re-activation, clears the fingerprint automatically.
  - After a process restart, one heartbeat is sent; its 403 restores the refusal.
- `getStatus()` adds `isPermanentlyRevoked`, `lifecycleState`, `lifecycleCode` and `lifecycleChangedAt`.

### `backend/services/headOfficeFeedbackSyncWorker.js`
- Uses the same classifier and tells temporary holds apart from permanent revocation.
- New `holdForLifecycle()` and `resumeAfterReactivation()`. Resuming is refused after a permanent revocation.

### `backend/services/headOfficeLifecycleWiring.js` (new) and `backend/server.js`
- The server's lifecycle listeners were moved into `attachHeadOfficeLifecycleListeners()`, so the real wiring can be tested.
  - **Permanent revocation:** sets `pairingStatus: 'revoked'` and stops the feedback worker.
  - **Temporary hold:** keeps the registration and pauses the feedback worker.
  - **`reactivated`:** sets `pairingStatus: 'registered'`, resumes the feedback worker and notifies the UI.

### `backend/services/branchRegistrationService.js`
- **`revokeRemoteInstallation()`** reads the structured response: `alreadyRevoked`, `revokedAt` and `code`. It also returns `remoteCredentialAlreadyUnusable` for a 401 `INVALID_BRANCH_CREDENTIALS`. `disconnectInstallation()` passes these through.
- **`rotateKeyWithHeadOffice()`** (new) performs a branch-initiated rotation through `branch-rotate-key`:
  1. Authenticates with the current key. The Portal generates the new key.
  2. Checks that the installation and branch in the response match the vault.
  3. Saves the key to DPAPI straight away, with one retry.
  4. Verifies the new key with a heartbeat.
- **Its error handling:**
  - A suspended or revoked installation is rejected with the Portal's code, and the existing key is kept.
  - A **lost response is never retried blindly**. The current key is probed to tell "not rotated" (`QMS_ROTATION_NOT_APPLIED`) from "rotated, new key lost" (`QMS_ROTATION_OUTCOME_UNKNOWN`).
  - A DPAPI save failure after the Portal has rotated fails loudly with `QMS_ROTATION_COMMIT_FAILED` and recovery guidance.
- `POST /api/settings/head-office/rotate-key` accepts `{ "mode": "head_office" }`. The existing pasted-key and activation-code modes are unchanged.

## 4. Verification (local only)

- **`phase1aCloudSyncPersistence`**, the result left open from the previous task: **24/24 passed**.
- **New `tests/headOfficeLifecycle25b.test.js`: 14/14.** It uses a loopback fake Portal with the exact structured responses. It covers:
  - classification
  - suspension: one event per transition, credentials and outbox untouched, heartbeat still running
  - the feedback worker pausing
  - reactivation: drain, plus feedback worker resume
  - the inactive branch and installation states
  - permanent revocation: loops halted, zero further requests with the key, even after `clearRevocationState()` and a re-saved key
  - new credentials superseding the revoked key
  - all structured disconnect outcomes
  - rotation: success, while suspended, identity mismatch, lost response, DPAPI retry, and DPAPI failure
- **New `tests/headOfficeLifecycleCrossRepo.test.js`: 6/6, with real code on both sides.**
  - Universal side: an isolated PostgreSQL with all migrations and real outbox triggers, a real DPAPI vault, the real publisher with its 5 s heartbeat, the feedback worker, the registration service and the server wiring.
  - Portal side: `tests/helpers/portalLifecycleGateway.ts` runs the real Portal handlers and admin RPCs on an ephemeral PostgreSQL with every Portal migration.
  - **Suspension** was detected in 3.2 s. Pending events stayed pending, none was quarantined, nothing was ingested, and DPAPI was unchanged.
  - **Reactivation** was detected in 2.2 s. Every held cloud event was delivered exactly once, matched by `event_id`, and the feedback worker resumed.
  - **Branch-initiated rotation** was verified, and the old key now gets 401.
  - **Revocation** was detected in 2.9 s. The revoked key reached the Portal **0 times** afterwards, even with a forced `start()` and `checkConnectivity()`. The pending event was kept, and the Portal lists the key in `revoked_branch_api_keys`.
  - **Disconnect** after revocation returned `already_revoked: true`, and local credentials were purged.
- Regression results for the existing suites are in §6.

## 5. Review points
- **Revoked installations keep their vault.** A permanent revocation stops all use of the key, but it does not wipe DPAPI or the outbox, so a re-activation with a new activation code can deliver the held events. Disconnect still purges as before.
- **One heartbeat per restart after revocation.** The in-memory fingerprint does not survive a process restart. A persisted marker would remove that one request, but it would mean changing the DPAPI or anchor layout, which is security-sensitive.
- **Portal reactivation with a new key.** `admin_reactivate_branch_installation(p_new_raw_api_key)` makes the old key return 401. The branch then shows the auth error, and the operator enters the new key through the existing paste-key rotation. That path was not automated.
- **Portal-side observation (read-only, not changed).** `branch-rotate-key` returns `KEY_ROTATION_PROVISION_ERROR` *after* its RPC has already rotated the hash. If that ever happened, the branch would hold only a retired key. Universal reports this as a rotation failure. Recovery needs an admin reactivation or a new activation code.
- No UI was added for `mode: "head_office"` rotation. It is available through the API only.

## 6. Regression comparison (against the pre-change baseline)

| Suite | Result |
|---|---|
| headOfficeLifecycle25b (new) | 14/14 |
| headOfficeLifecycleCrossRepo (new) | 6/6 |
| headOfficeHeartbeatLoop | 5/5 |
| phase1aCloudSyncPersistence | 24/24 |
| c4WatermarkBootstrapAndRecovery | 13/13 |
| headOfficeConnectionSettings, c3OutboxTransientOutageResilience | pass |
| m24aSyncDecoupling | 17 failures, the same set as baseline |
| m24aIndependentAudit | 6 failures, the same set as baseline |
| m24dStageA1Security | 3 failures, the same set as baseline |
| m24dStageA2Reliability | 9 failures. The 8 that were also in the baseline failed again; the 9th, A2-04.3 ("Connection terminated"), is flaky and passes on rerun. |
| qmsUniversalSyncReliability | 2 failures (1/13 fresh install, 2/13 upgrade), both also in the baseline; installer and environment scripts. 7/13 timed out once while booting and passes on rerun. |
| headOfficeIntegration, headOfficeSafetyAndFreshness | Not run: they need a shared PostgreSQL on 127.0.0.1:5433, which is not running on this machine |

No new regressions.
