'use strict';

/**
 * Shared Head Office cloud-worker safety helpers used by routes/headOffice.js and routes/sync.js.
 */
const headOfficeSyncPublisher = require('./headOfficeSyncPublisher');
const headOfficeFeedbackSyncWorker = require('./headOfficeFeedbackSyncWorker');
const dal = require('../config/dal');
const branchVault = require('./branchVault');
const { redactSensitiveError } = require('../utils/headOfficeUrlValidator');

/**
 * Stop both background cloud workers and verify their actual runtime state.
 * Never reports workers as stopped merely because stop() was invoked.
 */
function stopCloudWorkersSafely() {
  const stopErrors = {};
  try {
    headOfficeSyncPublisher.stop();
  } catch (err) {
    stopErrors.publisherStop = redactSensitiveError(err.message);
  }
  try {
    headOfficeFeedbackSyncWorker.stop();
  } catch (err) {
    stopErrors.feedbackWorkerStop = redactSensitiveError(err.message);
  }

  const publisherRunning = Boolean(headOfficeSyncPublisher.isRunning);
  const feedbackWorkerRunning = Boolean(headOfficeFeedbackSyncWorker.isRunning);
  if (publisherRunning && !stopErrors.publisherStop) {
    stopErrors.publisherStop = 'Head Office sync publisher remained running after stop() was invoked.';
  }
  if (feedbackWorkerRunning && !stopErrors.feedbackWorkerStop) {
    stopErrors.feedbackWorkerStop = 'Head Office feedback sync worker remained running after stop() was invoked.';
  }

  const publisherStopped = !publisherRunning && !stopErrors.publisherStop;
  const feedbackWorkerStopped = !feedbackWorkerRunning && !stopErrors.feedbackWorkerStop;
  const workersStopped = publisherStopped && feedbackWorkerStopped;

  return {
    publisherStopped,
    feedbackWorkerStopped,
    workersStopped,
    publisherRunning,
    feedbackWorkerRunning,
    stopErrors: Object.keys(stopErrors).length > 0 ? stopErrors : null
  };
}

/**
 * Phase 1A-R3/R4 safe enable precondition:
 * `persistFlag(enabled)` persists QMS_DISABLE_CLOUD_SYNC for the calling route.
 * Ensures PostgreSQL holds an authoritative paused state BEFORE clearing any active
 * durable local pause intent, and NEVER swallows marker-deletion failures.
 * If marker removal fails:
 *  - keeps both publisher and feedback worker stopped & policy-blocked
 *  - compensates PostgreSQL and .env back to disabled
 *  - reports both original and compensation errors accurately, along with verified worker state
 */
async function ensurePauseIntentClearedBeforeEnable({ routeLabel, currentConfig, dbAlreadyPaused = false, persistFlag }) {
  const pauseIntent = branchVault.readDurablePauseIntent();
  const hasActiveIntent = Boolean(pauseIntent && pauseIntent.active);

  // If a durable pause intent is active (or indeterminate), ensure PostgreSQL is authoritatively
  // paused BEFORE attempting to remove the local pause intent file.
  if (hasActiveIntent && !dbAlreadyPaused) {
    const needsDbPause = Boolean(
      !currentConfig ||
      currentConfig.enabled !== false ||
      currentConfig.autoSyncEnabled !== false
    );
    if (needsDbPause) {
      try {
        await dal.upsertHeadOfficeConfig({
          enabled: false,
          autoSyncEnabled: false
        });
      } catch (prePauseErr) {
        headOfficeSyncPublisher.setPolicyBlocked(true, 'pause_intent_clear_failed');
        const stopState = stopCloudWorkersSafely();
        const safeErr = redactSensitiveError(prePauseErr.message);
        let envCompensated = false;
        let envCompensationError = null;
        try {
          persistFlag(false);
          envCompensated = true;
        } catch (envCompErr) {
          envCompensationError = redactSensitiveError(envCompErr.message);
          console.error(`❌ [${routeLabel}] .env disable compensation failed after pre-enable DB pause error:`, envCompensationError);
        }
        console.error(`❌ [${routeLabel}] Failed to ensure PostgreSQL paused before clearing durable pause intent:`, safeErr);
        const pausePending = branchVault.hasDurablePauseIntent();
        return {
          ok: false,
          httpStatus: 500,
          body: {
            success: false,
            code: prePauseErr.code || 'QMS_DB_PERSISTENCE_FAILED',
            pauseIntentCleared: false,
            pauseIntentPending: pausePending,
            publisherStopped: stopState.publisherStopped,
            feedbackWorkerStopped: stopState.feedbackWorkerStopped,
            workersStopped: stopState.workersStopped,
            publisherRunning: stopState.publisherRunning,
            stopErrors: stopState.stopErrors,
            compensationSucceeded: envCompensated,
            compensationError: envCompensationError,
            dbCompensated: false,
            dbCompensationError: safeErr,
            envCompensated,
            envCompensationError,
            durablePausePersisted: pausePending,
            error: `Unable to confirm PostgreSQL paused state before clearing durable pause intent (${safeErr}). Publishing remains blocked.`
          }
        };
      }
    }
  }

  // Always invoke clearDurablePauseIntent() before committing an enable transition so any
  // indeterminate or unwritable marker deletion error is surfaced fail-closed.
  try {
    branchVault.clearDurablePauseIntent();
  } catch (clearErr) {
    headOfficeSyncPublisher.setPolicyBlocked(true, 'pause_intent_clear_failed');
    const stopState = stopCloudWorkersSafely();

    const safeClearErr = redactSensitiveError(clearErr.message);
    let dbCompensated = false;
    let dbCompensationError = null;
    try {
      await dal.upsertHeadOfficeConfig({
        enabled: false,
        autoSyncEnabled: false,
        lastError: `Enable aborted: failed to clear durable pause intent (${clearErr.code || 'PAUSE_INTENT_CLEAR_FAILED'}).`
      });
      dbCompensated = true;
    } catch (dbCompErr) {
      dbCompensationError = redactSensitiveError(dbCompErr.message);
      console.error(`❌ [${routeLabel}] PostgreSQL compensation failed after pause-intent clear error:`, dbCompensationError);
    }

    let envCompensated = false;
    let envCompensationError = null;
    try {
      persistFlag(false);
      envCompensated = true;
    } catch (envCompErr) {
      envCompensationError = redactSensitiveError(envCompErr.message);
      console.error(`❌ [${routeLabel}] .env compensation failed after pause-intent clear error:`, envCompensationError);
    }

    let durablePausePersisted = branchVault.hasDurablePauseIntent();
    let durablePauseError = null;
    if (!durablePausePersisted) {
      try {
        branchVault.writeDurablePauseIntent({
          action: 'compensation_failed',
          reason: 'pause_intent_clear_failed'
        });
        durablePausePersisted = true;
      } catch (reWriteErr) {
        durablePauseError = redactSensitiveError(reWriteErr.message);
        console.error(`❌ [${routeLabel}] Unable to re-establish durable pause intent:`, durablePauseError);
      }
    }

    const compensationSucceeded = dbCompensated && envCompensated;
    const compErrors = [dbCompensationError, envCompensationError, durablePauseError].filter(Boolean);
    const compensationError = compErrors.length ? compErrors.join('; ') : null;

    console.error(`❌ [${routeLabel}] Failed to clear durable pause intent during enable:`, safeClearErr);
    return {
      ok: false,
      httpStatus: 500,
      body: {
        success: false,
        code: clearErr.code || 'PAUSE_INTENT_CLEAR_FAILED',
        pauseIntentCleared: false,
        pauseIntentPending: durablePausePersisted || true,
        publisherStopped: stopState.publisherStopped,
        feedbackWorkerStopped: stopState.feedbackWorkerStopped,
        workersStopped: stopState.workersStopped,
        publisherRunning: stopState.publisherRunning,
        stopErrors: stopState.stopErrors,
        compensationSucceeded,
        compensationError,
        dbCompensated,
        dbCompensationError,
        envCompensated,
        envCompensationError,
        durablePausePersisted,
        error: compensationSucceeded
          ? `Failed to clear durable pause intent (${safeClearErr}). PostgreSQL and .env were compensated to disabled; publisher was not started.`
          : `Failed to clear durable pause intent (${safeClearErr}) AND compensation also failed (${compensationError}). Publishing remains blocked fail-closed.`
      }
    };
  }

  return { ok: true, cleared: hasActiveIntent };
}

module.exports = {
  stopCloudWorkersSafely,
  ensurePauseIntentClearedBeforeEnable
};
