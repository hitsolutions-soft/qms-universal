'use strict';

/**
 * Fire-and-forget kick for transactional outbox delivery after a local commit.
 * Delegated to the authorized Head Office Sync Publisher.
 * Never throws into request handlers. Never claims cloud success.
 */
function requestCloudSync(reason = 'local_commit') {
  try {
    if (process.env.QMS_DISABLE_CLOUD_SYNC === '1') return false;
    const headOfficeSyncPublisher = require('../services/headOfficeSyncPublisher');
    if (!headOfficeSyncPublisher || typeof headOfficeSyncPublisher.requestImmediateSync !== 'function') return false;
    headOfficeSyncPublisher.requestImmediateSync(reason);
    return true;
  } catch (_) {
    return false;
  }
}

module.exports = { requestCloudSync };
