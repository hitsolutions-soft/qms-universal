'use strict';

/**
 * Current public tracking base URL advertised by the Head Office Portal.
 *
 * A branch stores `publicTrackingBaseUrl` only when it is activated, so a branch
 * activated before the Portal moved public tracking to its own site would keep
 * printing the old address. This re-reads the Portal's discovery document in the
 * background (at most every 6 hours, never awaited on the ticket path) and keeps
 * the validated value in memory only. Nothing is written to the vault.
 */

const REFRESH_MS = 6 * 60 * 60 * 1000;
const RETRY_AFTER_FAILURE_MS = 10 * 60 * 1000;

let cachedBase = null;
let cachedForPortal = null;
let nextRefreshAt = 0;
let inflight = null;

function normalizePortal(url) {
  return typeof url === 'string' ? url.trim().replace(/\/+$/, '') : '';
}

/**
 * Returns the last discovered public tracking base for `portalUrl` (or null), and
 * starts a background refresh when it is due. Never throws, never blocks.
 */
function getDiscoveredPublicTrackingBase(portalUrl, now = Date.now()) {
  const portal = normalizePortal(portalUrl);
  if (!portal) return null;

  if (portal !== cachedForPortal) {
    cachedBase = null;
    cachedForPortal = portal;
    nextRefreshAt = 0;
  }

  if (!inflight && now >= nextRefreshAt) {
    inflight = (async () => {
      try {
        const { discoverHeadOfficeEndpoints } = require('./branchRegistrationService');
        const discovered = await discoverHeadOfficeEndpoints(portal, { discoveryTimeoutMs: 5000 });
        if (portal === cachedForPortal) {
          cachedBase = (discovered && discovered.discovered && typeof discovered.publicTrackingBaseUrl === 'string')
            ? discovered.publicTrackingBaseUrl.trim().replace(/\/+$/, '') || null
            : cachedBase;
          nextRefreshAt = Date.now() + REFRESH_MS;
        }
      } catch (_) {
        nextRefreshAt = Date.now() + RETRY_AFTER_FAILURE_MS;
      } finally {
        inflight = null;
      }
    })();
  }

  return cachedBase;
}

function _waitForRefreshForTests() {
  return inflight || Promise.resolve();
}

function _resetForTests() {
  cachedBase = null;
  cachedForPortal = null;
  nextRefreshAt = 0;
  inflight = null;
}

module.exports = {
  getDiscoveredPublicTrackingBase,
  _waitForRefreshForTests,
  _resetForTests,
};
