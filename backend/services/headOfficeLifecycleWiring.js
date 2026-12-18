'use strict';

/**
 * Wave 2.5B — wires Head Office installation lifecycle events from the sync
 * publisher to the rest of the branch server.
 *
 *  - Permanent revocation: pairing marked `revoked`, feedback worker stopped and
 *    never auto-resumed (only new credentials / re-activation recover).
 *  - Suspension / inactive (temporary): pairing stays `registered`; DPAPI
 *    credentials and pending outbox rows are preserved; feedback worker paused.
 *  - Reactivation (detected by the 5 s authenticated heartbeat): pairing restored,
 *    feedback worker resumed, UI notified. The publisher itself drains the
 *    pending outbox immediately on the restored heartbeat.
 */
function attachHeadOfficeLifecycleListeners({
  publisher,
  feedbackWorker,
  upsertConfig = async () => {},
  emit = () => {}
}) {
  publisher.on('revocation', (reason) => {
    const permanent = Boolean(publisher.isPermanentlyRevoked);
    const lifecycleState = publisher.lifecycleState || (permanent ? 'revoked' : 'suspended');
    const message = reason || 'Installation credential revoked by Head Office';
    Promise.resolve(upsertConfig({
      ...(permanent ? { pairingStatus: 'revoked' } : {}),
      lastError: message
    })).catch(() => {});
    if (feedbackWorker && typeof feedbackWorker.holdForLifecycle === 'function') {
      feedbackWorker.holdForLifecycle({ state: lifecycleState, permanent, reason: message });
    }
    emit('head-office-status-changed', {
      isOnline: false,
      isRevoked: permanent,
      isSuspended: !permanent,
      lifecycleState,
      status: permanent ? 'revoked' : 'suspended',
      reason: message,
      timestamp: new Date().toISOString()
    });
  });

  publisher.on('reactivated', (ev) => {
    Promise.resolve(upsertConfig({ pairingStatus: 'registered', lastError: null })).catch(() => {});
    if (feedbackWorker && typeof feedbackWorker.resumeAfterReactivation === 'function') {
      feedbackWorker.resumeAfterReactivation();
    }
    emit('head-office-status-changed', {
      isOnline: true,
      isRevoked: false,
      isSuspended: false,
      lifecycleState: 'active',
      recoveredFrom: ev && ev.recoveredFrom,
      status: 'connected',
      timestamp: new Date().toISOString()
    });
  });
}

module.exports = { attachHeadOfficeLifecycleListeners };
