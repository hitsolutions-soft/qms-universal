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
      watermarksEndpoint: `${fnBase}/branch-sync-watermarks`,
      feedbackSyncEndpoint: `${fnBase}/branch-feedback-sync`,
      revokeEndpoint: `${fnBase}/branch-revoke`,
      rotateEndpoint: `${fnBase}/branch-rotate-key`,
      healthEndpoint: `${parsed.origin}/api/v1/health`,
      publicTrackingBaseUrl: parsed.origin,
      explicitIngest: true,
      explicitFunctionsUrl: true
    };
  }

  if (cleanPath.endsWith('/functions/v1/branch-activate')) {
    const fnBase = `${parsed.origin}${cleanPath.slice(0, -'/branch-activate'.length)}`;
    return {
      portalUrl: parsed.origin,
      activateEndpoint: normalizedUrl,
      ingestEndpoint: `${fnBase}/branch-sync-ingest`,
      watermarksEndpoint: `${fnBase}/branch-sync-watermarks`,
      feedbackSyncEndpoint: `${fnBase}/branch-feedback-sync`,
      revokeEndpoint: `${fnBase}/branch-revoke`,
      rotateEndpoint: `${fnBase}/branch-rotate-key`,
      healthEndpoint: `${parsed.origin}/api/v1/health`,
      publicTrackingBaseUrl: parsed.origin,
      explicitIngest: false,
      explicitFunctionsUrl: true
    };
  }

  if (cleanPath.endsWith('/functions/v1')) {
    return {
      portalUrl: parsed.origin,
      activateEndpoint: `${normalizedUrl}/branch-activate`,
      ingestEndpoint: `${normalizedUrl}/branch-sync-ingest`,
      watermarksEndpoint: `${normalizedUrl}/branch-sync-watermarks`,
      feedbackSyncEndpoint: `${normalizedUrl}/branch-feedback-sync`,
      revokeEndpoint: `${normalizedUrl}/branch-revoke`,
      rotateEndpoint: `${normalizedUrl}/branch-rotate-key`,
      healthEndpoint: `${parsed.origin}/api/v1/health`,
      publicTrackingBaseUrl: parsed.origin,
      explicitIngest: false,
      explicitFunctionsUrl: true
    };
  }

  return {
    portalUrl: normalizedUrl,
    activateEndpoint: `${normalizedUrl}/functions/v1/branch-activate`,
    ingestEndpoint: `${normalizedUrl}/functions/v1/branch-sync-ingest`,
    watermarksEndpoint: `${normalizedUrl}/functions/v1/branch-sync-watermarks`,
    feedbackSyncEndpoint: `${normalizedUrl}/functions/v1/branch-feedback-sync`,
    revokeEndpoint: `${normalizedUrl}/functions/v1/branch-revoke`,
    rotateEndpoint: `${normalizedUrl}/functions/v1/branch-rotate-key`,
    healthEndpoint: `${normalizedUrl}/api/v1/health`,
    publicTrackingBaseUrl: normalizedUrl,
    explicitIngest: false,
    explicitFunctionsUrl: false
  };
}

/**
 * Parse and validate a Head Office discovery payload returned from
 * `/.well-known/qms-head-office.json` or `/api/branch/discover`.
 * Every discovered HTTPS endpoint is strictly validated for HTTPS/TLS/SSRF safety.
 */
function parseAndValidateDiscoveryDocument(doc, fallbackEndpoints, options = {}) {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    return null;
  }
  const src = doc.endpoints && typeof doc.endpoints === 'object' ? { ...doc, ...doc.endpoints } : doc;
  const pickStr = (...keys) => {
    for (const k of keys) {
      if (typeof src[k] === 'string' && src[k].trim()) return src[k].trim().replace(/\/+$/, '');
    }
    return null;
  };

  const activateEndpoint = pickStr('activate_endpoint', 'activateEndpoint', 'branch_activate_url', 'activate');
  const ingestEndpoint = pickStr('ingest_endpoint', 'sync_endpoint', 'ingestEndpoint', 'branch_sync_ingest_url', 'ingest');
  const watermarksEndpoint = pickStr('watermarks_endpoint', 'watermarksEndpoint', 'branch_sync_watermarks_url', 'watermarks');
  const feedbackSyncEndpoint = pickStr('feedback_sync_endpoint', 'feedbackSyncEndpoint', 'branch_feedback_sync_url', 'feedbackSync');
  const revokeEndpoint = pickStr('revoke_endpoint', 'revokeEndpoint', 'branch_revoke_url', 'revoke');
  const rotateEndpoint = pickStr('rotate_endpoint', 'rotateEndpoint', 'branch_rotate_key_url', 'rotate');
  const healthEndpoint = pickStr('health_endpoint', 'healthEndpoint', 'health');
  const publicTrackingBaseUrl = pickStr('public_tracking_base_url', 'publicTrackingBaseUrl', 'public_base_url', 'publicBaseUrl');
  const gatewayBaseUrl = pickStr('gateway_url', 'gatewayUrl', 'functions_base_url', 'functionsBaseUrl', 'api_base_url');

  // Must expose at least one authoritative endpoint or gateway base URL to count as a valid discovery doc
  if (!activateEndpoint && !ingestEndpoint && !gatewayBaseUrl) {
    return null;
  }

  const discoveryValidateOpts = { ...options, allowDiscoveredSupabaseHost: true };
  let derivedFromGateway = null;
  if (gatewayBaseUrl) {
    validateHeadOfficeUrl(gatewayBaseUrl, discoveryValidateOpts);
    derivedFromGateway = deriveHeadOfficeEndpoints(gatewayBaseUrl, discoveryValidateOpts);
  }

  const resolvedActivate = activateEndpoint || derivedFromGateway?.activateEndpoint || fallbackEndpoints.activateEndpoint;
  const resolvedIngest = ingestEndpoint || derivedFromGateway?.ingestEndpoint || fallbackEndpoints.ingestEndpoint;
  const resolvedWatermarks = watermarksEndpoint || derivedFromGateway?.watermarksEndpoint ||
    (resolvedIngest.endsWith('/branch-sync-ingest')
      ? resolvedIngest.replace(/\/branch-sync-ingest$/, '/branch-sync-watermarks')
      : fallbackEndpoints.watermarksEndpoint);
  const resolvedFeedbackSync = feedbackSyncEndpoint || derivedFromGateway?.feedbackSyncEndpoint ||
    (resolvedIngest.endsWith('/branch-sync-ingest')
      ? resolvedIngest.replace(/\/branch-sync-ingest$/, '/branch-feedback-sync')
      : fallbackEndpoints.feedbackSyncEndpoint);
  const resolvedRevoke = revokeEndpoint || derivedFromGateway?.revokeEndpoint ||
    (resolvedIngest.endsWith('/branch-sync-ingest')
      ? resolvedIngest.replace(/\/branch-sync-ingest$/, '/branch-revoke')
      : fallbackEndpoints.revokeEndpoint);
  const resolvedRotate = rotateEndpoint || derivedFromGateway?.rotateEndpoint ||
    (resolvedIngest.endsWith('/branch-sync-ingest')
      ? resolvedIngest.replace(/\/branch-sync-ingest$/, '/branch-rotate-key')
      : fallbackEndpoints.rotateEndpoint);
  const resolvedHealth = healthEndpoint || fallbackEndpoints.healthEndpoint;
  const resolvedPublicBase = publicTrackingBaseUrl || fallbackEndpoints.portalUrl;

  // Fail closed if ANY discovered endpoint fails HTTPS/SSRF/anti-spoofing validation
  validateHeadOfficeUrl(resolvedActivate, discoveryValidateOpts);
  validateHeadOfficeUrl(resolvedIngest, discoveryValidateOpts);
  validateHeadOfficeUrl(resolvedWatermarks, discoveryValidateOpts);
  validateHeadOfficeUrl(resolvedFeedbackSync, discoveryValidateOpts);
  validateHeadOfficeUrl(resolvedRevoke, discoveryValidateOpts);
  validateHeadOfficeUrl(resolvedRotate, discoveryValidateOpts);
  validateHeadOfficeUrl(resolvedHealth, discoveryValidateOpts);
  validateHeadOfficeUrl(resolvedPublicBase, discoveryValidateOpts);

  return {
    portalUrl: fallbackEndpoints.portalUrl,
    activateEndpoint: resolvedActivate,
    ingestEndpoint: resolvedIngest,
    watermarksEndpoint: resolvedWatermarks,
    feedbackSyncEndpoint: resolvedFeedbackSync,
    revokeEndpoint: resolvedRevoke,
    rotateEndpoint: resolvedRotate,
    healthEndpoint: resolvedHealth,
    publicTrackingBaseUrl: resolvedPublicBase,
    portalName: typeof doc.portal_name === 'string' ? doc.portal_name.trim().slice(0, 120) : (typeof doc.portalName === 'string' ? doc.portalName.trim().slice(0, 120) : null),
    apiVersion: typeof doc.version === 'string' ? doc.version.trim().slice(0, 32) : (typeof doc.api_version === 'string' ? doc.api_version.trim().slice(0, 32) : null),
    explicitIngest: false,
    explicitFunctionsUrl: false,
    discovered: true
  };
}

/**
 * Dynamically discover Head Office HTTPS endpoints from a Portal URL:
 * 1. Probe `GET <portalUrl>/.well-known/qms-head-office.json`
 * 2. Fallback probe `GET <portalUrl>/api/branch/discover`
 * 3. Backward-compatible fallback to static `/functions/v1/*` derivation
 *
 * Security: Enforces strict HTTPS, TLS 1.2+, DNS pinning, SSRF BlockList, and zero redirects
 * on both the portal origin and every discovered target endpoint.
 */
async function discoverHeadOfficeEndpoints(rawUrl, options = {}) {
  const fallback = deriveHeadOfficeEndpoints(rawUrl, options);

  // If admin directly supplied a /functions/v1/* gateway URL, skip portal discovery probes
  if (fallback.explicitFunctionsUrl) {
    return {
      ...fallback,
      discovered: false,
      discoverySource: 'explicit_functions_url'
    };
  }

  const parsedPortal = new URL(fallback.portalUrl);
  await resolveAndValidateHost(parsedPortal.hostname, options);

  const probePaths = [
    { path: '/.well-known/qms-head-office.json', source: 'well_known' },
    { path: '/api/branch/discover', source: 'api_branch_discover' }
  ];

  const discoveryTimeoutMs = Math.min(8000, Number(options.discoveryTimeoutMs || options.timeoutMs) || 5000);

  for (const candidate of probePaths) {
    const probeUrl = `${fallback.portalUrl}${candidate.path}`;
    try {
      const res = await requestJsonWithSecurity(probeUrl, {
        method: 'GET',
        timeoutMs: discoveryTimeoutMs,
        ...options
      });
      if (res.statusCode >= 200 && res.statusCode < 300 && res.body && typeof res.body === 'object') {
        const validated = parseAndValidateDiscoveryDocument(res.body, fallback, options);
        if (validated) {
          return {
            ...validated,
            discoverySource: candidate.source,
            discoveryUrl: probeUrl
          };
        }
      }
    } catch (err) {
      // Security policy violations (SSRF, redirect, HTTPS required, untrusted spoofed host) must fail closed immediately
      if (
        err.code === 'QMS_REDIRECT_BLOCKED' ||
        err.code === 'QMS_HTTPS_REQUIRED' ||
        err.code === 'QMS_UNTRUSTED_SUPABASE_HOST' ||
        err.code === 'QMS_LAHORE_FORBIDDEN_PESHAWAR_SUPABASE' ||
        String(err.code || '').startsWith('QMS_SSRF')
      ) {
        throw createServiceError(err.code, 400, err.message);
      }
      // Network/timeout/404/parse issues on a discovery probe fall through to the next candidate or static fallback
    }
  }

  return {
    ...fallback,
    discovered: false,
    discoverySource: 'static_fallback'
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
  const endpoints = await discoverHeadOfficeEndpoints(portalUrl, requestOptions);
  const discoveredTransportOpts = {
    ...requestOptions,
    allowDiscoveredSupabaseHost: Boolean(endpoints.discovered || requestOptions.allowDiscoveredSupabaseHost)
  };
  const normalizedCode = normalizeActivationCode(activationCode);
  const normalizedInstallCode = normalizeInstallationCode(installationCode);
  const cleanInstallName = String(installationName || displayName || os.hostname() || 'QMS Branch Server')
    .trim()
    .slice(0, 120);

  // Pre-flight DNS validation before sending activation code
  await resolveAndValidateHost(new URL(endpoints.activateEndpoint).hostname, discoveredTransportOpts);

  let response;
  try {
    response = await requestJsonWithSecurity(endpoints.activateEndpoint, {
      method: 'POST',
      body: {
        activation_code: normalizedCode,
        installation_code: normalizedInstallCode,
        display_name: cleanInstallName,
        hostname: os.hostname(),
        app_version: appVersion || '2.0.1',
        local_branch_uuid: localBranchUuid || null
      },
      timeoutMs: requestOptions.timeoutMs || 15000,
      ...discoveredTransportOpts
    });
  } catch (netErr) {
    if (
      netErr.code === 'QMS_REDIRECT_BLOCKED' ||
      String(netErr.code || '').startsWith('QMS_SSRF') ||
      netErr.code === 'QMS_HTTPS_REQUIRED' ||
      netErr.code === 'QMS_UNTRUSTED_SUPABASE_HOST'
    ) {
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

  const returnedWatermarksEndpoint = String(
    credSource.watermarks_endpoint ||
    credSource.watermarksEndpoint ||
    (returnedIngestEndpoint.endsWith('/branch-sync-ingest')
      ? returnedIngestEndpoint.replace(/\/branch-sync-ingest$/, '/branch-sync-watermarks')
      : '') ||
    endpoints.watermarksEndpoint ||
    ''
  ).trim();
  const returnedFeedbackEndpoint = String(
    credSource.feedback_sync_endpoint ||
    credSource.feedbackSyncEndpoint ||
    endpoints.feedbackSyncEndpoint ||
    ''
  ).trim();
  const returnedRevokeEndpoint = String(
    credSource.revoke_endpoint ||
    credSource.revokeEndpoint ||
    endpoints.revokeEndpoint ||
    ''
  ).trim();
  const returnedPublicTrackingBaseUrl = String(
    credSource.public_tracking_base_url ||
    credSource.publicTrackingBaseUrl ||
    endpoints.publicTrackingBaseUrl ||
    endpoints.portalUrl ||
    ''
  ).trim();

  // Strictly validate returned ingestion endpoint before committing to DPAPI vault
  const postActivationValidateOpts = {
    ...discoveredTransportOpts,
    allowDiscoveredSupabaseHost: Boolean(endpoints.discovered || !new URL(endpoints.portalUrl).hostname.endsWith('.supabase.co'))
  };
  validateHeadOfficeUrl(returnedIngestEndpoint, postActivationValidateOpts);
  if (returnedWatermarksEndpoint) {
    validateHeadOfficeUrl(returnedWatermarksEndpoint, postActivationValidateOpts);
  }
  if (returnedFeedbackEndpoint) {
    validateHeadOfficeUrl(returnedFeedbackEndpoint, postActivationValidateOpts);
  }
  if (returnedRevokeEndpoint) {
    validateHeadOfficeUrl(returnedRevokeEndpoint, postActivationValidateOpts);
  }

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
    ...(returnedWatermarksEndpoint ? { watermarksEndpoint: returnedWatermarksEndpoint.replace(/\/+$/, '') } : {}),
    ...(returnedFeedbackEndpoint ? { feedbackSyncEndpoint: returnedFeedbackEndpoint.replace(/\/+$/, '') } : {}),
    ...(returnedRevokeEndpoint ? { revokeEndpoint: returnedRevokeEndpoint.replace(/\/+$/, '') } : {}),
    ...(returnedPublicTrackingBaseUrl ? { publicTrackingBaseUrl: returnedPublicTrackingBaseUrl.replace(/\/+$/, '') } : {}),
    ...(postActivationValidateOpts.allowDiscoveredSupabaseHost ? { discoveredViaPortal: true } : {}),
    branchCode: resolvedBranchCode,
    branchName: resolvedBranchName,
    installationCode: resolvedInstallCode,
    installationName: resolvedInstallName,
    registeredAt
  };

  try {
    branchVault.saveCredentials(vaultPayload, postActivationValidateOpts);
  } catch (vaultErr) {
    const httpCode = vaultErr.code === 'DPAPI_SYSTEM_IDENTITY_REQUIRED' ? 403 : 400;
    throw createServiceError(vaultErr.code || 'QMS_VAULT_SAVE_FAILED', httpCode, vaultErr.message);
  }

  // Clear prior revocation/auth errors on the publisher and feedback worker, then verify live heartbeat
  if (typeof headOfficeSyncPublisher.clearRevocationState === 'function') {
    headOfficeSyncPublisher.clearRevocationState();
  }
  if (typeof headOfficeFeedbackSyncWorker.clearRevocationState === 'function') {
    headOfficeFeedbackSyncWorker.clearRevocationState();
  }

  const probeResult = await headOfficeSyncPublisher.probeConnection(null, postActivationValidateOpts);

  return {
    branchId,
    branchCode: resolvedBranchCode,
    branchName: resolvedBranchName,
    installationId,
    installationCode: resolvedInstallCode,
    installationName: resolvedInstallName,
    portalUrl: endpoints.portalUrl,
    discoverySource: endpoints.discoverySource || 'static_fallback',
    discovered: Boolean(endpoints.discovered),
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

  const endpoints = await discoverHeadOfficeEndpoints(targetUrl.trim(), requestOptions);
  const probeTransportOpts = {
    ...requestOptions,
    allowDiscoveredSupabaseHost: Boolean(endpoints.discovered || requestOptions.allowDiscoveredSupabaseHost)
  };
  const parsedTarget = validateHeadOfficeUrl(targetUrl.trim(), requestOptions);
  await resolveAndValidateHost(parsedTarget.hostname, requestOptions);

  // If Portal discovery resolved separate gateway endpoints, verify the discovered ingestion gateway directly
  if (endpoints.discovered) {
    try {
      const gwRes = await requestJsonWithSecurity(endpoints.ingestEndpoint, {
        method: 'POST',
        body: [],
        timeoutMs: requestOptions.timeoutMs || 6000,
        ...probeTransportOpts
      });
      const latencyMs = Date.now() - startTime;
      const reachable = gwRes.statusCode === 200 || gwRes.statusCode === 401 || gwRes.statusCode === 403;
      return {
        success: reachable,
        reachable,
        authenticated: false,
        discovered: true,
        discoverySource: endpoints.discoverySource,
        ingestEndpointDisplay: redactEndpointForDisplay(endpoints.ingestEndpoint),
        activateEndpointDisplay: redactEndpointForDisplay(endpoints.activateEndpoint),
        mode: 'reachability',
        statusCode: gwRes.statusCode,
        latencyMs,
        message: reachable
          ? `Head Office Portal discovered (${endpoints.discoverySource}) and HTTPS gateway is ready for branch activation.`
          : `Head Office Portal discovered (${endpoints.discoverySource}), but gateway returned HTTP ${gwRes.statusCode}.`
      };
    } catch (netErr) {
      if (netErr.code === 'QMS_REDIRECT_BLOCKED' || String(netErr.code || '').startsWith('QMS_SSRF') || netErr.code === 'QMS_HTTPS_REQUIRED') {
        throw createServiceError(netErr.code, 400, netErr.message);
      }
      return {
        success: false,
        reachable: false,
        authenticated: false,
        discovered: true,
        discoverySource: endpoints.discoverySource,
        mode: 'reachability',
        latencyMs: Date.now() - startTime,
        message: redactSensitiveError(netErr.message)
      };
    }
  }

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
 * Stop both background cloud workers and verify their actual runtime state.
 * Never reports a worker as stopped merely because stop() was invoked.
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
 * Independently attempt bounded 5s remote installation revocation at Head Office.
 * Never throws and never skips local credential invalidation.
 */
async function revokeRemoteInstallation({ creds = null, requestOptions = {} } = {}) {
  let targetCreds = creds;
  if (!targetCreds) {
    if (!branchVault.hasCredentials(requestOptions)) {
      return {
        attempted: false,
        remoteRevocationConfirmed: false,
        remoteRevocationError: null,
        statusCode: null
      };
    }
    try {
      targetCreds = branchVault.getCredentials(requestOptions);
    } catch (readErr) {
      return {
        attempted: false,
        remoteRevocationConfirmed: false,
        remoteRevocationError: redactSensitiveError(readErr.message),
        statusCode: null
      };
    }
  }

  if (!targetCreds || !targetCreds.endpoint || !targetCreds.apiKey) {
    return {
      attempted: false,
      remoteRevocationConfirmed: false,
      remoteRevocationError: null,
      statusCode: null
    };
  }

  try {
    const revokeOpts = {
      ...requestOptions,
      allowDiscoveredSupabaseHost: Boolean(targetCreds.discoveredViaPortal || requestOptions.allowDiscoveredSupabaseHost)
    };
    const endpoints = deriveHeadOfficeEndpoints(targetCreds.endpoint, revokeOpts);
    const revokeUrl = targetCreds.revokeEndpoint || endpoints.revokeEndpoint;
    const revokeRes = await requestJsonWithSecurity(revokeUrl, {
      method: 'POST',
      headers: {
        'x-branch-key': targetCreds.apiKey
      },
      body: {
        installation_id: targetCreds.installationId,
        branch_id: targetCreds.branchId,
        reason: 'branch_administrator_disconnected'
      },
      timeoutMs: 5000,
      ...revokeOpts
    });
    // Wave 2.5B: interpret the Portal's structured branch-revoke response.
    //   200 { success, revoked, already_revoked, revoked_at }  -> confirmed
    //   401 INVALID_BRANCH_CREDENTIALS -> key already unusable (rotated away / unknown)
    //   403 CROSS_BRANCH_ACCESS_REJECTED / INSTALLATION_MISMATCH -> identity mismatch
    const body = revokeRes.body && typeof revokeRes.body === 'object' ? revokeRes.body : {};
    const code = typeof body.code === 'string' ? body.code : null;
    const confirmed = revokeRes.statusCode >= 200 && revokeRes.statusCode < 300 &&
      body.success !== false && body.revoked !== false;
    const credentialAlreadyUnusable = revokeRes.statusCode === 401 && code === 'INVALID_BRANCH_CREDENTIALS';
    return {
      attempted: true,
      remoteRevocationConfirmed: confirmed,
      alreadyRevoked: confirmed ? Boolean(body.already_revoked) : false,
      revokedAt: confirmed ? (body.revoked_at || null) : null,
      remoteCredentialAlreadyUnusable: credentialAlreadyUnusable,
      code,
      remoteRevocationError: confirmed
        ? null
        : redactSensitiveError(
          `Head Office remote revocation returned HTTP ${revokeRes.statusCode}${code ? ` (${code})` : ''}.`
        ),
      statusCode: revokeRes.statusCode
    };
  } catch (netErr) {
    return {
      attempted: true,
      remoteRevocationConfirmed: false,
      remoteRevocationError: redactSensitiveError(netErr.message),
      statusCode: null
    };
  }
}

/**
 * Wave 2.5B — branch-initiated key rotation through the Portal `branch-rotate-key`
 * endpoint (the Portal generates the replacement key server-side).
 *
 * Ordering is chosen so the branch can never be left holding only a retired key:
 *  1. POST with the CURRENT key (no client-supplied key; Portal forbids it).
 *  2. Validate the structured 200 response (identity must match the vault).
 *  3. Commit the new key to the DPAPI vault immediately (one bounded retry).
 *  4. Verify the new key with an authenticated heartbeat, then resume workers.
 * A lost response (timeout/network) is NOT retried blindly: the current key is
 * probed to tell "not rotated" (still accepted) from "rotated, key lost".
 */
async function rotateKeyWithHeadOffice({ reason = 'branch_initiated_rotation', requestOptions = {} } = {}) {
  let current;
  try {
    current = branchVault.getCredentials(requestOptions);
  } catch (vaultErr) {
    const httpCode = vaultErr.code === 'DPAPI_SYSTEM_IDENTITY_REQUIRED' ? 403 : 400;
    throw createServiceError(vaultErr.code || 'CREDENTIALS_UNAVAILABLE', httpCode, vaultErr.message);
  }
  if (!current || !current.apiKey || !current.endpoint) {
    throw createServiceError('CREDENTIALS_UNAVAILABLE', 400, 'Branch installation credentials are not configured.');
  }
  if (
    headOfficeSyncPublisher.isPermanentlyRevoked ||
    (typeof headOfficeSyncPublisher._isRevokedCredential === 'function' && headOfficeSyncPublisher._isRevokedCredential(current))
  ) {
    throw createServiceError(
      'INSTALLATION_REVOKED',
      403,
      'This installation was permanently revoked by Head Office. Re-activate with a new activation code.'
    );
  }

  const rotateOpts = {
    ...requestOptions,
    allowDiscoveredSupabaseHost: Boolean(current.discoveredViaPortal || requestOptions.allowDiscoveredSupabaseHost)
  };
  const endpoints = deriveHeadOfficeEndpoints(current.endpoint, rotateOpts);
  const rotateUrl = current.rotateEndpoint || endpoints.rotateEndpoint;

  let res;
  try {
    res = await requestJsonWithSecurity(rotateUrl, {
      method: 'POST',
      headers: { 'x-branch-key': current.apiKey },
      body: {
        installation_id: current.installationId,
        branch_id: current.branchId,
        reason: String(reason || 'branch_initiated_rotation').slice(0, 200)
      },
      timeoutMs: 15000,
      ...rotateOpts
    });
  } catch (netErr) {
    // Outcome unknown: find out whether the current key is still accepted.
    const probe = await headOfficeSyncPublisher.probeConnection(null, requestOptions).catch(() => null);
    const stillValid = Boolean(probe && probe.success);
    const err = createServiceError(
      stillValid ? 'QMS_ROTATION_NOT_APPLIED' : 'QMS_ROTATION_OUTCOME_UNKNOWN',
      502,
      stillValid
        ? `Head Office key rotation did not complete (${redactSensitiveError(netErr.message)}); the existing key is still valid and was kept.`
        : 'Head Office key rotation response was lost and the existing key is no longer accepted. ' +
          'Ask the Head Office administrator to reactivate this installation with a new key or issue a new activation code.'
    );
    err.currentKeyStillValid = stillValid;
    throw err;
  }

  const body = res.body && typeof res.body === 'object' ? res.body : {};
  if (res.statusCode !== 200 || body.success !== true || body.rotated !== true) {
    const code = typeof body.code === 'string' ? body.code : null;
    const lifecycle = typeof headOfficeSyncPublisher.classifyHeadOfficeLifecycleResponse === 'function'
      ? headOfficeSyncPublisher.classifyHeadOfficeLifecycleResponse(res.statusCode, body)
      : null;
    const httpCode = [400, 401, 403, 409, 410, 413].includes(res.statusCode) ? res.statusCode : 502;
    const err = createServiceError(
      code || 'QMS_KEY_ROTATION_REJECTED',
      httpCode,
      redactSensitiveError(String(body.error || `Head Office key rotation failed (HTTP ${res.statusCode}).`)) +
        ' Existing credentials were preserved.'
    );
    err.lifecycleState = lifecycle ? lifecycle.state : null;
    throw err;
  }

  const newApiKey = typeof body.api_key === 'string' ? body.api_key.trim() : '';
  if (!newApiKey.startsWith('inst_live_') || newApiKey.length < 32) {
    throw createServiceError('QMS_ROTATION_INVALID_RESPONSE', 502, 'Head Office returned an invalid replacement key.');
  }
  const sameId = (a, b) => !a || !b || String(a).toLowerCase() === String(b).toLowerCase();
  if (!sameId(body.installation_id, current.installationId) || !sameId(body.branch_id, current.branchId)) {
    throw createServiceError(
      'QMS_ROTATION_IDENTITY_MISMATCH',
      502,
      'Head Office rotation response does not match this branch installation; credentials were not changed.'
    );
  }

  let committed = false;
  let commitError = null;
  for (let attempt = 0; attempt < 2 && !committed; attempt++) {
    try {
      branchVault.rotateCredentials(newApiKey, requestOptions);
      committed = true;
    } catch (rotErr) {
      commitError = rotErr;
    }
  }
  if (!committed) {
    const err = createServiceError(
      'QMS_ROTATION_COMMIT_FAILED',
      500,
      'Head Office rotated the installation key but it could not be saved to the Windows DPAPI vault ' +
        `(${redactSensitiveError(commitError && commitError.message)}). Ask the Head Office administrator to reactivate ` +
        'this installation with a new key or issue a new activation code.'
    );
    throw err;
  }

  if (typeof headOfficeSyncPublisher.clearRevocationState === 'function') {
    headOfficeSyncPublisher.clearRevocationState();
  }
  if (typeof headOfficeFeedbackSyncWorker.clearRevocationState === 'function') {
    headOfficeFeedbackSyncWorker.clearRevocationState();
  }
  const probeResult = await headOfficeSyncPublisher.probeConnection(null, requestOptions).catch(() => null);

  return {
    mode: 'head_office',
    rotatedAt: body.rotated_at || new Date().toISOString(),
    branchId: current.branchId,
    installationId: current.installationId,
    branchCode: body.branch_code || null,
    branchName: body.branch_name || null,
    installationCode: body.installation_code || null,
    maskedApiKey: branchVault.maskSecret(newApiKey),
    previousApiKeyPrefix: body.previous_api_key_prefix || null,
    verified: Boolean(probeResult && probeResult.success),
    probeResult
  };
}

/**
 * Safely disconnect this branch from Head Office:
 * - Blocks and stops both background cloud workers while verifying actual worker state
 * - Attempts bounded 5s remote revocation notification independently (network errors never skip local invalidation)
 * - Unconditionally invalidates and wipes DPAPI vault credentials from memory and disk
 */
async function disconnectInstallation({ attemptRemoteRevoke = true, requestOptions = {} } = {}) {
  headOfficeSyncPublisher.setPolicyBlocked(true, 'disconnected');
  const stopState = stopCloudWorkersSafely();

  // Step 1: Independent remote revocation (cannot throw or prevent local credential invalidation)
  let remoteRevocationConfirmed = false;
  let remoteRevocationError = null;
  let remoteRevocation = null;
  if (attemptRemoteRevoke) {
    const revokeOutcome = await revokeRemoteInstallation({ requestOptions });
    remoteRevocation = revokeOutcome;
    remoteRevocationConfirmed = Boolean(revokeOutcome.remoteRevocationConfirmed);
    remoteRevocationError = revokeOutcome.remoteRevocationError || null;
  }

  // Step 2: Unconditional local DPAPI credential invalidation regardless of remote revocation outcome
  let invalidationMarkerWritten = false;
  try {
    branchVault.clearCredentials({ ...requestOptions, reason: 'disconnect' });
    invalidationMarkerWritten = branchVault.isVaultInvalidated(requestOptions);
    if (branchVault.hasCredentials(requestOptions)) {
      const stillUsableErr = createServiceError(
        'VAULT_CREDENTIALS_STILL_USABLE',
        500,
        'Credentials remain usable after local disconnect invalidation attempt.'
      );
      stillUsableErr.remoteRevocationConfirmed = remoteRevocationConfirmed;
      stillUsableErr.remoteRevocationError = remoteRevocationError;
      stillUsableErr.credentialsInvalidated = false;
      stillUsableErr.invalidationMarkerWritten = invalidationMarkerWritten;
      stillUsableErr.stopState = stopState;
      throw stillUsableErr;
    }
  } catch (err) {
    if (err.code === 'VAULT_CREDENTIALS_STILL_USABLE') {
      throw err;
    }
    const status = err.code === 'DPAPI_SYSTEM_IDENTITY_REQUIRED' ? 403 : 500;
    const wrapped = createServiceError(err.code || 'QMS_VAULT_CLEAR_FAILED', status, err.message);
    wrapped.remoteRevocationConfirmed = remoteRevocationConfirmed;
    wrapped.remoteRevocationError = remoteRevocationError;
    wrapped.credentialsInvalidated = false;
    wrapped.invalidationMarkerWritten = Boolean(err && err.invalidationMarkerWritten) || branchVault.isVaultInvalidated(requestOptions);
    wrapped.stopState = stopState;
    throw wrapped;
  }

  if (typeof headOfficeSyncPublisher.clearRevocationState === 'function') {
    headOfficeSyncPublisher.clearRevocationState();
  }
  if (typeof headOfficeFeedbackSyncWorker.clearRevocationState === 'function') {
    headOfficeFeedbackSyncWorker.clearRevocationState();
  }
  headOfficeSyncPublisher._isOnline = false;

  return {
    success: stopState.workersStopped,
    remoteRevocationConfirmed,
    remoteRevocationError,
    alreadyRevoked: Boolean(remoteRevocation && remoteRevocation.alreadyRevoked),
    remoteRevokedAt: remoteRevocation ? remoteRevocation.revokedAt || null : null,
    remoteCredentialAlreadyUnusable: Boolean(remoteRevocation && remoteRevocation.remoteCredentialAlreadyUnusable),
    remoteRevocationCode: remoteRevocation ? remoteRevocation.code || null : null,
    credentialsInvalidated: true,
    invalidationMarkerWritten,
    publisherStopped: stopState.publisherStopped,
    feedbackWorkerStopped: stopState.feedbackWorkerStopped,
    workersStopped: stopState.workersStopped,
    stopErrors: stopState.stopErrors,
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
  discoverHeadOfficeEndpoints,
  parseAndValidateDiscoveryDocument,
  assertNoLegacySupabaseCredentials,
  registerWithActivationCode,
  provisionInstallationCredentials,
  rotateInstallationCredentials,
  testHeadOfficeConnection,
  stopCloudWorkersSafely,
  revokeRemoteInstallation,
  rotateKeyWithHeadOffice,
  disconnectInstallation
};
