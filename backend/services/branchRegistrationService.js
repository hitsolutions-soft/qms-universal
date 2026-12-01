'use strict';

/**
 * ============================================================================
 * Branch Registration & Head Office Connection Service
 * ============================================================================
 *
 * Manages secure branch enrollment, one-time activation code exchange,
 * pre-issued credential provisioning, credential rotation, reachability/auth
 * probing, and clean disconnection using the single canonical Windows DPAPI
 * credential store (`branchVault.js`) and hardened HTTPS/TLS/SSRF transport
 * (`headOfficeUrlValidator.js`).
 *
 * SECURITY GUARANTEES:
 * 1. Universal multi-branch design: zero hardcoded branch names, IDs, URLs, or keys.
 * 2. Zero direct Supabase connections or Supabase Service Role credentials.
 * 3. Every outbound request uses `requestJsonWithSecurity` (HTTPS, TLS >= 1.2,
 *    DNS pinning / anti-rebinding, IPv4/IPv6 SSRF BlockList, 3xx redirect block).
 * 4. Raw installation API keys and activation codes are never persisted in
 *    PostgreSQL, browser storage, or unredacted logs.
 * 5. Fail-closed on DPAPI SYSTEM identity errors or invalid cloud responses.
 * ============================================================================
 */

const os = require('os');
const branchVault = require('./branchVault');
const headOfficeSyncPublisher = require('./headOfficeSyncPublisher');
const headOfficeFeedbackSyncWorker = require('./headOfficeFeedbackSyncWorker');
const {
  validateHeadOfficeUrl,
  resolveAndValidateHost,
  requestJsonWithSecurity,
  redactSensitiveError,
  redactEndpointForDisplay
} = require('../utils/headOfficeUrlValidator');

const ACTIVATION_CODE_REGEX = /^ACT-[A-F0-9]{8}-[A-F0-9]{8}$/;
const INSTALLATION_CODE_REGEX = /^[a-z0-9_-]{3,64}$/;
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function createServiceError(code, httpStatus, message, extra = {}) {
  const err = new Error(redactSensitiveError(String(message || 'Head Office operation failed')));
  err.code = code;
  err.httpStatus = httpStatus;
  Object.assign(err, extra);
  return err;
}

/**
 * Normalize and strictly validate a one-time activation code (ACT-XXXXXXXX-XXXXXXXX).
 */
function normalizeActivationCode(rawCode) {
  if (!rawCode || typeof rawCode !== 'string') {
    throw createServiceError(
      'QMS_INVALID_ACTIVATION_CODE',
      400,
      'One-time activation code is required (format: ACT-XXXXXXXX-XXXXXXXX).'
    );
  }
  const normalized = rawCode.trim().toUpperCase().replace(/\s+/g, '');
  if (!ACTIVATION_CODE_REGEX.test(normalized)) {
    throw createServiceError(
      'QMS_INVALID_ACTIVATION_CODE',
      400,
      'Invalid activation code format. Expected ACT-XXXXXXXX-XXXXXXXX from the Head Office Portal.'
    );
  }
  return normalized;
}

/**
 * Derive a deterministic, safe default installation code from the host machine name.
 */
function getDefaultInstallationCode() {
  const rawHost = String(os.hostname() || 'qms-branch').toLowerCase();
  let slug = rawHost.replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
  if (!slug || slug.length < 3) {
    slug = `qms-${slug || 'branch'}`;
  }
  if (!slug.startsWith('qms-') && slug.length <= 58) {
    slug = `qms-${slug}`;
  }
  return slug.slice(0, 64);
}

/**
 * Validate or generate a compliant installation code (`^[a-z0-9_-]{3,64}$`).
 */
function normalizeInstallationCode(rawCode) {
  if (rawCode === undefined || rawCode === null || String(rawCode).trim() === '') {
    return getDefaultInstallationCode();
  }
  const normalized = String(rawCode).trim().toLowerCase();
  if (!INSTALLATION_CODE_REGEX.test(normalized)) {
    throw createServiceError(
      'QMS_INVALID_INSTALLATION_CODE',
      400,
      'Installation code must be 3 to 64 characters using lowercase letters, digits, hyphens, or underscores.'
    );
  }
  return normalized;
}

/**
 * Derive Head Office HTTPS endpoints from a configured Portal or Gateway URL.
 * Supports:
 *   - Base Portal/Gateway URL: https://headoffice.org -> /functions/v1/branch-activate & /functions/v1/branch-sync-ingest
 *   - Functions base URL:      https://gateway.org/functions/v1
 *   - Explicit ingest URL:     https://gateway.org/functions/v1/branch-sync-ingest
 *   - Explicit activate URL:   https://gateway.org/functions/v1/branch-activate
 */
function deriveHeadOfficeEndpoints(rawUrl, options = {}) {
  const parsed = validateHeadOfficeUrl(rawUrl, options);
  const cleanPath = parsed.pathname.replace(/\/+$/, '');
  const normalizedUrl = `${parsed.origin}${cleanPath}`;

  if (cleanPath.endsWith('/functions/v1/branch-sync-ingest')) {
    const fnBase = `${parsed.origin}${cleanPath.slice(0, -'/branch-sync-ingest'.length)}`;
    return {
      portalUrl: parsed.origin,
      activateEndpoint: `${fnBase}/branch-activate`,
      ingestEndpoint: normalizedUrl,
      revokeEndpoint: `${fnBase}/branch-revoke`,
      rotateEndpoint: `${fnBase}/branch-rotate-key`,
      healthEndpoint: `${parsed.origin}/api/v1/health`,
      explicitIngest: true
    };
  }

  if (cleanPath.endsWith('/functions/v1/branch-activate')) {
    const fnBase = `${parsed.origin}${cleanPath.slice(0, -'/branch-activate'.length)}`;
    return {
      portalUrl: parsed.origin,
      activateEndpoint: normalizedUrl,
      ingestEndpoint: `${fnBase}/branch-sync-ingest`,
      revokeEndpoint: `${fnBase}/branch-revoke`,
      rotateEndpoint: `${fnBase}/branch-rotate-key`,
      healthEndpoint: `${parsed.origin}/api/v1/health`,
      explicitIngest: false
    };
  }

  if (cleanPath.endsWith('/functions/v1')) {
    return {
      portalUrl: parsed.origin,
      activateEndpoint: `${normalizedUrl}/branch-activate`,
      ingestEndpoint: `${normalizedUrl}/branch-sync-ingest`,
      revokeEndpoint: `${normalizedUrl}/branch-revoke`,
      rotateEndpoint: `${normalizedUrl}/branch-rotate-key`,
      healthEndpoint: `${parsed.origin}/api/v1/health`,
      explicitIngest: false
    };
  }

  return {
    portalUrl: normalizedUrl,
    activateEndpoint: `${normalizedUrl}/functions/v1/branch-activate`,
    ingestEndpoint: `${normalizedUrl}/functions/v1/branch-sync-ingest`,
    revokeEndpoint: `${normalizedUrl}/functions/v1/branch-revoke`,
    rotateEndpoint: `${normalizedUrl}/functions/v1/branch-rotate-key`,
    healthEndpoint: `${normalizedUrl}/api/v1/health`,
    explicitIngest: false
  };
}

/**
 * Detect retired Mode C / direct Supabase credential attempts.
 */
function assertNoLegacySupabaseCredentials(payload = {}) {
  if (!payload || typeof payload !== 'object') return;
  const forbiddenKeys = [
    'supabaseServiceRoleKey',
    'supabase_service_role_key',
    'serviceRoleKey',
    'service_role_key',
    'supabaseAnonKey',
    'supabase_anon_key',
    'supabaseUrl',
    'supabase_url'
  ];
  for (const key of forbiddenKeys) {
    if (payload[key] !== undefined && payload[key] !== null && String(payload[key]).trim() !== '') {
      throw createServiceError(
        'QMS_MODE_C_RETIRED',
        410,
        'Direct Supabase connections and Service Role credentials are strictly prohibited in the branch application. Connect exclusively via the Head Office HTTPS integration.'
      );
    }
  }
}

/**
 * Exchange a one-time activation code (`ACT-XXXXXXXX-XXXXXXXX`) with the Head Office
 * HTTPS registration gateway for unique, revocable installation credentials, then store
 * them securely in Windows DPAPI (`branchVault.js`).
 */
async function registerWithActivationCode({
  portalUrl,
  activationCode,
  installationCode,
  installationName,
  displayName,
  localBranchUuid,
  appVersion,
  requestOptions = {}
}) {
  const endpoints = deriveHeadOfficeEndpoints(portalUrl, requestOptions);
  const normalizedCode = normalizeActivationCode(activationCode);
  const normalizedInstallCode = normalizeInstallationCode(installationCode);
  const cleanInstallName = String(installationName || displayName || os.hostname() || 'QMS Branch Server')
    .trim()
    .slice(0, 120);

  // Pre-flight DNS validation before sending activation code
  await resolveAndValidateHost(new URL(endpoints.activateEndpoint).hostname, requestOptions);

  let response;
  try {
    response = await requestJsonWithSecurity(endpoints.activateEndpoint, {
      method: 'POST',
      body: {
        activation_code: normalizedCode,
        installation_code: normalizedInstallCode,
        display_name: cleanInstallName,
        hostname: os.hostname(),
        app_version: appVersion || '2.0.0',
        local_branch_uuid: localBranchUuid || null
      },
      timeoutMs: requestOptions.timeoutMs || 15000,
      ...requestOptions
    });
  } catch (netErr) {
    if (netErr.code === 'QMS_REDIRECT_BLOCKED' || String(netErr.code || '').startsWith('QMS_SSRF') || netErr.code === 'QMS_HTTPS_REQUIRED') {
      throw createServiceError(netErr.code, 400, netErr.message);
    }
    throw createServiceError(
      netErr.code || 'QMS_HEAD_OFFICE_UNREACHABLE',
      502,
      `Unable to reach Head Office registration endpoint: ${netErr.message}`
    );
  }

  const statusCode = Number(response && response.statusCode);
  const body = response && response.body && typeof response.body === 'object' ? response.body : {};

  if (statusCode === 404) {
    throw createServiceError(
      'QMS_ACTIVATION_ENDPOINT_NOT_FOUND',
      404,
      'Head Office activation endpoint (/functions/v1/branch-activate) was not found on this host. Verify the Head Office Gateway URL, or use Administrator Pre-Issued Installation Credentials if the portal has not deployed the activation exchange function yet.'
    );
  }

  if (statusCode < 200 || statusCode >= 300 || body.success === false) {
    const serverMsg = body.error || body.message || `Head Office rejected activation request (HTTP ${statusCode})`;
    const code = statusCode === 401 || statusCode === 403 || statusCode === 409 || statusCode === 410
      ? 'QMS_ACTIVATION_CODE_REJECTED'
      : 'QMS_ACTIVATION_FAILED';
    throw createServiceError(code, statusCode >= 400 && statusCode < 500 ? statusCode : 502, serverMsg);
  }

  // Extract credentials from canonical or nested response structures
  const credSource = body.credentials && typeof body.credentials === 'object' ? { ...body, ...body.credentials } : body;
  const branchId = String(credSource.branch_id || credSource.branchId || '').trim();
  const installationId = String(credSource.installation_id || credSource.installationId || '').trim();
  const apiKey = String(
    credSource.api_key ||
    credSource.x_branch_key ||
    credSource.branch_api_key ||
    credSource.apiKey ||
    ''
  ).trim();
  const returnedIngestEndpoint = String(
    credSource.ingest_endpoint ||
    credSource.sync_endpoint ||
    credSource.ingestEndpoint ||
    credSource.endpoint ||
    endpoints.ingestEndpoint
  ).trim();

  if (!UUID_REGEX.test(branchId) || !UUID_REGEX.test(installationId)) {
    throw createServiceError(
      'QMS_INVALID_ACTIVATION_RESPONSE',
      502,
      'Head Office returned an incomplete registration response (missing valid branch_id or installation_id).'
    );
  }

  if (!apiKey || !apiKey.startsWith('inst_live_') || apiKey.length < 32) {
    throw createServiceError(
      'QMS_INVALID_ACTIVATION_RESPONSE',
      502,
      'Head Office returned an invalid installation credential format.'
    );
  }

  // Strictly validate returned ingestion endpoint before committing to DPAPI vault
  validateHeadOfficeUrl(returnedIngestEndpoint, requestOptions);

  const registeredAt = credSource.registered_at || credSource.registeredAt || new Date().toISOString();
  const resolvedBranchCode = credSource.branch_code || credSource.branchCode || null;
  const resolvedBranchName = credSource.branch_name || credSource.branchName || displayName || null;
  const resolvedInstallCode = credSource.installation_code || credSource.installationCode || normalizedInstallCode;
  const resolvedInstallName = credSource.installation_name || credSource.display_name || cleanInstallName;

  const vaultPayload = {
    installationId,
    branchId,
    apiKey,
    endpoint: returnedIngestEndpoint.replace(/\/+$/, ''),
    portalUrl: endpoints.portalUrl,
    branchCode: resolvedBranchCode,
    branchName: resolvedBranchName,
    installationCode: resolvedInstallCode,
    installationName: resolvedInstallName,
    registeredAt
  };

  try {
    branchVault.saveCredentials(vaultPayload, requestOptions);
  } catch (vaultErr) {
    const httpCode = vaultErr.code === 'DPAPI_SYSTEM_IDENTITY_REQUIRED' ? 403 : 400;
    throw createServiceError(vaultErr.code || 'QMS_VAULT_SAVE_FAILED', httpCode, vaultErr.message);
  }

  // Clear prior revocation/auth errors on the publisher and verify live heartbeat
  if (typeof headOfficeSyncPublisher.clearRevocationState === 'function') {
    headOfficeSyncPublisher.clearRevocationState();
  }

  const probeResult = await headOfficeSyncPublisher.probeConnection(null, requestOptions);

  return {
    branchId,
    branchCode: resolvedBranchCode,
    branchName: resolvedBranchName,
    installationId,
    installationCode: resolvedInstallCode,
    installationName: resolvedInstallName,
    portalUrl: endpoints.portalUrl,
    ingestEndpointDisplay: redactEndpointForDisplay(vaultPayload.endpoint),
    maskedApiKey: branchVault.maskSecret(apiKey),
    registeredAt,
    verified: Boolean(probeResult.success),
    probeResult
  };
}

/**
 * Enroll administrator pre-issued installation credentials (issued via Head Office Portal
 * `Register Installation` dialog) into the exact same Windows DPAPI vault and publisher.
 */
async function provisionInstallationCredentials({
  portalUrl,
  ingestEndpoint,
  branchId,
  branchCode,
  branchName,
  installationId,
  installationCode,
  installationName,
  apiKey,
  verifyConnection = true,
  requestOptions = {}
}) {
  assertNoLegacySupabaseCredentials({ portalUrl, ingestEndpoint, branchId, installationId, apiKey });

  const rawEndpoint = String(ingestEndpoint || '').trim() ||
    (portalUrl ? deriveHeadOfficeEndpoints(portalUrl, requestOptions).ingestEndpoint : '');

  if (!rawEndpoint) {
    throw createServiceError('QMS_INVALID_URL', 400, 'Head Office Gateway / Ingestion HTTPS URL is required.');
  }

  validateHeadOfficeUrl(rawEndpoint, requestOptions);
  const derivedPortalUrl = portalUrl
    ? deriveHeadOfficeEndpoints(portalUrl, requestOptions).portalUrl
    : deriveHeadOfficeEndpoints(rawEndpoint, requestOptions).portalUrl;

  const cleanBranchId = String(branchId || '').trim();
  const cleanInstallationId = String(installationId || '').trim();
  const cleanApiKey = String(apiKey || '').trim();
  const cleanInstallCode = normalizeInstallationCode(installationCode);
  const cleanInstallName = String(installationName || branchName || os.hostname() || 'QMS Branch Server')
    .trim()
    .slice(0, 120);

  const candidateCreds = {
    installationId: cleanInstallationId,
    branchId: cleanBranchId,
    apiKey: cleanApiKey,
    endpoint: rawEndpoint.replace(/\/+$/, ''),
    portalUrl: derivedPortalUrl,
    branchCode: branchCode ? String(branchCode).trim() : null,
    branchName: branchName ? String(branchName).trim() : null,
    installationCode: cleanInstallCode,
    installationName: cleanInstallName,
    registeredAt: new Date().toISOString()
  };

  // Validate schema strictly before touching network or disk
  try {
    branchVault.validateCredentialPayload(candidateCreds, requestOptions);
  } catch (valErr) {
    throw createServiceError('QMS_INVALID_CREDENTIALS', 400, valErr.message);
  }

  let probeResult = null;
  if (verifyConnection !== false) {
    probeResult = await headOfficeSyncPublisher.probeConnection(candidateCreds, requestOptions);
    if (!probeResult.success) {
      const httpCode = probeResult.statusCode === 401 || probeResult.statusCode === 403
        ? probeResult.statusCode
        : (probeResult.code && String(probeResult.code).startsWith('QMS_SSRF') ? 400 : 502);
      throw createServiceError(
        probeResult.isRevoked
          ? 'QMS_INSTALLATION_REVOKED'
          : probeResult.isSuspended
            ? 'QMS_INSTALLATION_SUSPENDED'
            : probeResult.branchMismatch
              ? 'QMS_BRANCH_ID_MISMATCH'
              : 'QMS_CREDENTIAL_VERIFICATION_FAILED',
        httpCode,
        probeResult.message || 'Head Office rejected the supplied installation credentials.'
      );
    }
  }

  try {
    branchVault.saveCredentials(candidateCreds, requestOptions);
  } catch (vaultErr) {
    const httpCode = vaultErr.code === 'DPAPI_SYSTEM_IDENTITY_REQUIRED' ? 403 : 400;
    throw createServiceError(vaultErr.code || 'QMS_VAULT_SAVE_FAILED', httpCode, vaultErr.message);
  }

  if (typeof headOfficeSyncPublisher.clearRevocationState === 'function') {
    headOfficeSyncPublisher.clearRevocationState();
  }

  if (verifyConnection !== false) {
    probeResult = await headOfficeSyncPublisher.probeConnection(null, requestOptions);
  }

  return {
    branchId: cleanBranchId,
    branchCode: candidateCreds.branchCode,
    branchName: candidateCreds.branchName,
    installationId: cleanInstallationId,
    installationCode: cleanInstallCode,
    installationName: cleanInstallName,
    portalUrl: derivedPortalUrl,
    ingestEndpointDisplay: redactEndpointForDisplay(candidateCreds.endpoint),
    maskedApiKey: branchVault.maskSecret(cleanApiKey),
    registeredAt: candidateCreds.registeredAt,
    verified: Boolean(probeResult && probeResult.success),
    probeResult
  };
}

/**
 * Securely rotate credentials in Windows DPAPI vault:
 * - Supports either a new pre-rotated `inst_live_...` API key (verified against Head Office
 *   before committing by default so typos never break an active branch)
 * - OR re-activation with a fresh one-time activation code (`ACT-XXXXXXXX-XXXXXXXX`) to recover
 *   from revoked/compromised credentials.
 */
async function rotateInstallationCredentials({
  newApiKey,
  activationCode,
  portalUrl,
  installationCode,
  installationName,
  displayName,
  localBranchUuid,
  appVersion,
  verifyBeforeCommit = true,
  requestOptions = {}
}) {
  if (activationCode && String(activationCode).trim()) {
    let targetPortalUrl = portalUrl;
    if (!targetPortalUrl) {
      const summary = branchVault.getVaultSummary(requestOptions);
      if (summary.portalUrl) {
        targetPortalUrl = summary.portalUrl;
      } else if (branchVault.hasCredentials(requestOptions)) {
        targetPortalUrl = branchVault.getCredentials(requestOptions).endpoint;
      }
    }
    if (!targetPortalUrl) {
      throw createServiceError('QMS_MISSING_PORTAL_URL', 400, 'Head Office Portal URL is required to rotate via activation code.');
    }
    const reg = await registerWithActivationCode({
      portalUrl: targetPortalUrl,
      activationCode,
      installationCode,
      installationName,
      displayName,
      localBranchUuid,
      appVersion,
      requestOptions
    });
    return {
      mode: 'activation_code',
      rotatedAt: new Date().toISOString(),
      ...reg
    };
  }

  const cleanKey = String(newApiKey || '').trim();
  if (!cleanKey || !cleanKey.startsWith('inst_live_') || cleanKey.length < 32) {
    throw createServiceError(
      'QMS_INVALID_API_KEY',
      400,
      'Invalid installation API key (must start with inst_live_ and be at least 32 characters).'
    );
  }

  let current;
  try {
    current = branchVault.getCredentials(requestOptions);
  } catch (vaultErr) {
    const httpCode = vaultErr.code === 'DPAPI_SYSTEM_IDENTITY_REQUIRED' ? 403 : 400;
    throw createServiceError(vaultErr.code || 'CREDENTIALS_UNAVAILABLE', httpCode, vaultErr.message);
  }

  let probeResult = null;
  if (verifyBeforeCommit !== false) {
    probeResult = await headOfficeSyncPublisher.probeConnection(
      { ...current, apiKey: cleanKey },
      requestOptions
    );
    if (!probeResult.success) {
      const httpCode = probeResult.statusCode === 401 || probeResult.statusCode === 403 ? probeResult.statusCode : 502;
      throw createServiceError(
        'QMS_ROTATION_VERIFICATION_FAILED',
        httpCode,
        `New installation key failed Head Office verification; existing credentials were preserved. (${probeResult.message})`
      );
    }
  }

  try {
    branchVault.rotateCredentials(cleanKey, requestOptions);
  } catch (rotErr) {
    const httpCode = rotErr.code === 'DPAPI_SYSTEM_IDENTITY_REQUIRED' ? 403 : 400;
    throw createServiceError(rotErr.code || 'QMS_KEY_ROTATION_FAILED', httpCode, rotErr.message);
  }

  if (typeof headOfficeSyncPublisher.clearRevocationState === 'function') {
    headOfficeSyncPublisher.clearRevocationState();
  }

  if (verifyBeforeCommit !== false) {
    probeResult = await headOfficeSyncPublisher.probeConnection(null, requestOptions);
  }

  return {
    mode: 'api_key',
    rotatedAt: new Date().toISOString(),
    branchId: current.branchId,
    installationId: current.installationId,
    maskedApiKey: branchVault.maskSecret(cleanKey),
    verified: Boolean(probeResult && probeResult.success),
    probeResult
  };
}

/**
 * Test connectivity:
 * - If authenticated credentials exist and caller is testing the configured destination
 *   (or omitted targetUrl), executes an authenticated heartbeat probe against `branch-sync-ingest`.
 * - Otherwise, executes a strictly SSRF/HTTPS-validated unauthenticated reachability probe
 *   (zero credentials sent) against the candidate Head Office URL.
 */
async function testHeadOfficeConnection({ targetUrl = null, forceUnauthenticated = false, requestOptions = {} } = {}) {
  const startTime = Date.now();
  const hasVault = branchVault.hasCredentials(requestOptions);

  if (!forceUnauthenticated && hasVault) {
    let creds = null;
    try {
      creds = branchVault.getCredentials(requestOptions);
    } catch (_) {
      creds = null;
    }

    if (creds) {
      const trimmedTarget = targetUrl ? String(targetUrl).trim().replace(/\/+$/, '') : '';
      const matchesCurrent = !trimmedTarget ||
        trimmedTarget === creds.endpoint.replace(/\/+$/, '') ||
        (creds.portalUrl && trimmedTarget === creds.portalUrl.replace(/\/+$/, ''));

      if (matchesCurrent) {
        const probe = await headOfficeSyncPublisher.probeConnection(null, requestOptions);
        return {
          ...probe,
          mode: 'authenticated'
        };
      }
    }
  }

  if (!targetUrl || typeof targetUrl !== 'string' || !targetUrl.trim()) {
    throw createServiceError('QMS_INVALID_URL', 400, 'Please enter or configure a Head Office HTTPS URL to test.');
  }

  const endpoints = deriveHeadOfficeEndpoints(targetUrl.trim(), requestOptions);
  const parsedTarget = validateHeadOfficeUrl(targetUrl.trim(), requestOptions);
  await resolveAndValidateHost(parsedTarget.hostname, requestOptions);

  // If caller explicitly supplied the ingest endpoint URL, probe it directly with an empty payload
  // (HTTP 401 confirms the HTTPS gateway is online and enforcing x-branch-key auth).
  if (endpoints.explicitIngest) {
    try {
      const res = await requestJsonWithSecurity(endpoints.ingestEndpoint, {
        method: 'POST',
        body: [],
        timeoutMs: requestOptions.timeoutMs || 6000,
        ...requestOptions
      });
      const latencyMs = Date.now() - startTime;
      const reachable = res.statusCode === 200 || res.statusCode === 401 || res.statusCode === 403;
      return {
        success: reachable,
        reachable,
        authenticated: false,
        mode: 'reachability',
        statusCode: res.statusCode,
        latencyMs,
        message: res.statusCode === 401
          ? 'Head Office HTTPS ingestion gateway reached and enforcing branch authentication.'
          : (res.statusCode === 200
            ? 'Head Office service reached successfully.'
            : `Head Office gateway responded with HTTP ${res.statusCode}.`)
      };
    } catch (netErr) {
      if (netErr.code === 'QMS_REDIRECT_BLOCKED' || String(netErr.code || '').startsWith('QMS_SSRF') || netErr.code === 'QMS_HTTPS_REQUIRED') {
        throw createServiceError(netErr.code, 400, netErr.message);
      }
      return {
        success: false,
        reachable: false,
        authenticated: false,
        mode: 'reachability',
        latencyMs: Date.now() - startTime,
        message: redactSensitiveError(netErr.message)
      };
    }
  }

  // Probe standard /api/v1/health first (backward-compatible with existing health probes),
  // then fall back to checking /functions/v1/branch-sync-ingest on 404.
  try {
    const healthRes = await requestJsonWithSecurity(endpoints.healthEndpoint, {
      method: 'GET',
      timeoutMs: requestOptions.timeoutMs || 5000,
      ...requestOptions
    });
    const latencyMs = Date.now() - startTime;
    if (healthRes.statusCode >= 200 && healthRes.statusCode < 300) {
      return {
        success: true,
        reachable: true,
        authenticated: false,
        mode: 'reachability',
        statusCode: healthRes.statusCode,
        latencyMs,
        message: 'Head Office service reached successfully.'
      };
    }

    if (healthRes.statusCode === 404) {
      const gwRes = await requestJsonWithSecurity(endpoints.ingestEndpoint, {
        method: 'POST',
        body: [],
        timeoutMs: requestOptions.timeoutMs || 5000,
        ...requestOptions
      });
      const totalLatencyMs = Date.now() - startTime;
      if (gwRes.statusCode === 401 || gwRes.statusCode === 200) {
        return {
          success: true,
          reachable: true,
          authenticated: false,
          mode: 'reachability',
          statusCode: gwRes.statusCode,
          latencyMs: totalLatencyMs,
          message: 'Head Office HTTPS gateway reached and ready for branch registration.'
        };
      }
      return {
        success: false,
        reachable: false,
        authenticated: false,
        mode: 'reachability',
        statusCode: gwRes.statusCode,
        latencyMs: totalLatencyMs,
        message: `Head Office gateway returned HTTP ${gwRes.statusCode}.`
      };
    }

    return {
      success: false,
      reachable: false,
      authenticated: false,
      mode: 'reachability',
      statusCode: healthRes.statusCode,
      latencyMs,
      message: `Head Office service returned status HTTP ${healthRes.statusCode}`
    };
  } catch (netErr) {
    if (netErr.code === 'QMS_REDIRECT_BLOCKED' || String(netErr.code || '').startsWith('QMS_SSRF') || netErr.code === 'QMS_HTTPS_REQUIRED') {
      throw createServiceError(netErr.code, 400, netErr.message);
    }
    return {
      success: false,
      reachable: false,
      authenticated: false,
      mode: 'reachability',
      latencyMs: Date.now() - startTime,
      message: redactSensitiveError(netErr.message)
    };
  }
}

/**
 * Safely disconnect this branch from Head Office:
 * - Stops background publisher & feedback pull worker
 * - Attempts bounded 5s remote revocation notification (never blocks local disconnect)
 * - Wipes DPAPI vault credentials from memory and disk
 */
async function disconnectInstallation({ attemptRemoteRevoke = true, requestOptions = {} } = {}) {
  try { headOfficeSyncPublisher.stop(); } catch (_) {}
  try { headOfficeFeedbackSyncWorker.stop(); } catch (_) {}

  let remoteRevocationConfirmed = false;

  if (attemptRemoteRevoke && branchVault.hasCredentials(requestOptions)) {
    try {
      const creds = branchVault.getCredentials(requestOptions);
      if (creds && creds.endpoint && creds.apiKey) {
        const endpoints = deriveHeadOfficeEndpoints(creds.endpoint, requestOptions);
        const revokeRes = await requestJsonWithSecurity(endpoints.revokeEndpoint, {
          method: 'POST',
          headers: {
            'x-branch-key': creds.apiKey
          },
          body: {
            installation_id: creds.installationId,
            branch_id: creds.branchId,
            reason: 'branch_administrator_disconnected'
          },
          timeoutMs: 5000,
          ...requestOptions
        });
        remoteRevocationConfirmed = revokeRes.statusCode >= 200 && revokeRes.statusCode < 300;
      }
    } catch (_) {
      remoteRevocationConfirmed = false;
    }
  }

  try {
    branchVault.clearCredentials(requestOptions);
  } catch (err) {
    if (err.code === 'DPAPI_SYSTEM_IDENTITY_REQUIRED') {
      throw createServiceError(err.code, 403, err.message);
    }
    throw createServiceError(err.code || 'QMS_VAULT_CLEAR_FAILED', 500, err.message);
  }

  if (typeof headOfficeSyncPublisher.clearRevocationState === 'function') {
    headOfficeSyncPublisher.clearRevocationState();
  }
  headOfficeSyncPublisher._isOnline = false;

  return {
    success: true,
    remoteRevocationConfirmed,
    message: remoteRevocationConfirmed
      ? 'Disconnected successfully. Local DPAPI credentials purged and remote revocation confirmed.'
      : 'Disconnected locally and purged Windows DPAPI credentials. Local operations continue uninterrupted.'
  };
}

module.exports = {
  ACTIVATION_CODE_REGEX,
  INSTALLATION_CODE_REGEX,
  normalizeActivationCode,
  normalizeInstallationCode,
  getDefaultInstallationCode,
  deriveHeadOfficeEndpoints,
  assertNoLegacySupabaseCredentials,
  registerWithActivationCode,
  provisionInstallationCredentials,
  rotateInstallationCredentials,
  testHeadOfficeConnection,
  disconnectInstallation
};
