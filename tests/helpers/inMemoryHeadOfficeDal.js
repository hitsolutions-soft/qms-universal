'use strict';

/**
 * In-memory stand-in for the PostgreSQL-backed head_office_config DAL methods.
 *
 * Since Phase 1A, PostgreSQL is authoritative (fail-closed) for Head Office
 * sync configuration: routes such as POST /api/sync/configure, /trigger and
 * /always-on read and write head_office_config and return HTTP 500 when the
 * database is unavailable. Route-level unit suites that run without a local
 * PostgreSQL cluster install this stand-in so they exercise route logic
 * instead of the "database unavailable" branch.
 *
 * Rows mirror localDAL.normalizeRow(): snake_case columns plus camelCase aliases.
 */

const CAMEL_TO_SNAKE = {
  enabled: 'enabled',
  autoSyncEnabled: 'auto_sync_enabled',
  branchId: 'branch_id',
  branchCode: 'branch_code',
  branchName: 'branch_name',
  installationId: 'installation_id',
  installationCode: 'installation_code',
  installationName: 'installation_name',
  ingestEndpointDisplay: 'ingest_endpoint_display',
  pairingStatus: 'pairing_status',
  connectionMode: 'connection_mode',
  lastError: 'last_error',
  lastSyncAt: 'last_sync_at',
  displayName: 'display_name',
  serviceUrl: 'service_url',
  portalUrl: 'portal_url',
  registeredAt: 'registered_at',
  credentialsRotatedAt: 'credentials_rotated_at',
  syncIntervalSeconds: 'sync_interval_seconds'
};

function snakeToCamel(key) {
  return key.replace(/_([a-z])/g, (_, c) => c.toUpperCase());
}

function normalize(row) {
  const out = { ...row };
  for (const [k, v] of Object.entries(row)) {
    if (k.includes('_')) out[snakeToCamel(k)] = v;
  }
  return out;
}

function defaultRow(overrides = {}) {
  return {
    id: '00000000-0000-4000-8000-0000000000c0',
    enabled: false,
    auto_sync_enabled: false,
    display_name: 'Queue Management System',
    pairing_status: 'unpaired',
    connection_mode: null,
    branch_id: null,
    installation_id: null,
    ingest_endpoint_display: null,
    last_error: null,
    last_sync_at: null,
    sync_interval_seconds: 30,
    ...overrides
  };
}

/**
 * Installs the stand-in on the shared DAL singleton.
 * @param {object} dal      backend/config/dal module
 * @param {object} initial  snake_case column overrides for the starting row
 * @returns {{ row: () => object, set: (patch: object) => void, failNext: (method: string, err?: Error) => void, restore: () => void }}
 */
function installInMemoryHeadOfficeDal(dal, initial = {}) {
  const originals = {
    getHeadOfficeConfig: dal.getHeadOfficeConfig,
    upsertHeadOfficeConfig: dal.upsertHeadOfficeConfig
  };
  let row = defaultRow(initial);
  const pendingFailures = new Map();

  const maybeFail = (method) => {
    if (pendingFailures.has(method)) {
      const err = pendingFailures.get(method);
      pendingFailures.delete(method);
      throw err;
    }
  };

  dal.getHeadOfficeConfig = async () => {
    maybeFail('getHeadOfficeConfig');
    return normalize(row);
  };

  dal.upsertHeadOfficeConfig = async (data = {}) => {
    maybeFail('upsertHeadOfficeConfig');
    const next = { ...row };
    for (const [key, value] of Object.entries(data)) {
      if (value === undefined) continue;
      const column = CAMEL_TO_SNAKE[key] || key;
      next[column] = value;
    }
    row = next;
    return normalize(row);
  };

  return {
    row: () => normalize(row),
    set: (patch) => { row = { ...row, ...patch }; },
    failNext: (method, err = new Error('Simulated PostgreSQL outage')) => { pendingFailures.set(method, err); },
    restore: () => {
      dal.getHeadOfficeConfig = originals.getHeadOfficeConfig;
      dal.upsertHeadOfficeConfig = originals.upsertHeadOfficeConfig;
    }
  };
}

module.exports = { installInMemoryHeadOfficeDal };
