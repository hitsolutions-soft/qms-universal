import { apiService } from './apiService';

/**
 * Service for communicating with branch backend Head Office Connection endpoints.
 * All requests require server-side administrator JWT authorization.
 *
 * SECURITY:
 * - Installation API keys are encrypted on the branch backend via Windows DPAPI.
 * - Raw credentials and Supabase service-role material are NEVER returned to or
 *   stored by the browser.
 */
export const headOfficeService = {
  /**
   * Fetch current Head Office connection settings, identity, DPAPI protection summary,
   * transactional outbox telemetry, and synchronization health.
   */
  async getConfig() {
    return apiService.request('/settings/head-office', {
      method: 'GET'
    });
  },

  /**
   * Update non-secret configuration parameters (Portal URL, display name, sync interval).
   */
  async updateConfig(payload) {
    return apiService.request('/settings/head-office', {
      method: 'PUT',
      body: payload
    });
  },

  /**
   * Probe a Head Office Portal HTTPS URL for dynamic endpoint discovery
   * (`/.well-known/qms-head-office.json` -> `/api/branch/discover` -> fallback).
   */
  async discoverPortal(portalUrl) {
    return apiService.request('/settings/head-office/discover', {
      method: 'POST',
      body: { portalUrl }
    });
  },

  /**
   * Test Head Office connectivity:
   * - Authenticated heartbeat against active DPAPI gateway when configured
   * - Hardened HTTPS/SSRF reachability probe when testing a candidate Portal URL
   */
  async testConnection(payloadOrUrl) {
    const body = typeof payloadOrUrl === 'string'
      ? { portalUrl: payloadOrUrl, serviceUrl: payloadOrUrl }
      : (payloadOrUrl || {});
    return apiService.request('/settings/head-office/test', {
      method: 'POST',
      body
    });
  },

  /**
   * Register this branch using a Head Office one-time activation code (`ACT-XXXXXXXX-XXXXXXXX`).
   */
  async registerBranch(payload) {
    return apiService.request('/settings/head-office/register', {
      method: 'POST',
      body: payload
    });
  },

  /**
   * Enroll administrator pre-issued installation credentials into the Windows DPAPI vault.
   */
  async provisionCredentials(payload) {
    return apiService.request('/settings/head-office/provision', {
      method: 'POST',
      body: payload
    });
  },

  /**
   * Trigger an immediate transactional outbox flush and feedback pull.
   */
  async syncNow() {
    return apiService.request('/settings/head-office/sync-now', {
      method: 'POST',
      body: {}
    });
  },

  /**
   * Enable or pause automatic background synchronization.
   */
  async setAutoSync(enabled, syncIntervalSeconds) {
    const body = { enabled: Boolean(enabled) };
    if (syncIntervalSeconds !== undefined && syncIntervalSeconds !== null) {
      body.syncIntervalSeconds = Number(syncIntervalSeconds);
    }
    return apiService.request('/settings/head-office/auto-sync', {
      method: 'POST',
      body
    });
  },

  /**
   * Rotate installation credentials via either a rotated installation key or a new activation code.
   */
  async rotateCredentials(payload) {
    return apiService.request('/settings/head-office/rotate-key', {
      method: 'POST',
      body: payload
    });
  },

  /**
   * List blocked/quarantined outbox delivery events (secret-free).
   */
  async getBlockedEvents(limit = 25, offset = 0) {
    return apiService.request(`/settings/head-office/blocked-events?limit=${encodeURIComponent(limit)}&offset=${encodeURIComponent(offset)}`, {
      method: 'GET'
    });
  },

  /**
   * Explicitly requeue a targeted blocked outbox event by outboxId or operationId.
   */
  async requeueBlockedEvents(payload) {
    return apiService.request('/settings/head-office/blocked-events/requeue', {
      method: 'POST',
      body: payload
    });
  },

  /**
   * Disconnect from Head Office with remote revocation attempt and local DPAPI purge.
   */
  async disconnect(payload = {}) {
    return apiService.request('/settings/head-office/disconnect', {
      method: 'POST',
      body: payload
    });
  },

  /**
   * Detailed cloud ingestion diagnostics.
   */
  async getCloudDiagnostics() {
    return apiService.request('/settings/head-office/cloud-sync-status', {
      method: 'GET'
    });
  },

  /**
   * Legacy compatibility pairing request.
   */
  async requestPairing(payload = {}) {
    return apiService.request('/settings/head-office/pair', {
      method: 'POST',
      body: payload
    });
  }
};
