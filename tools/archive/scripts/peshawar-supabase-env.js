'use strict';

/**
 * Shared paths/helpers for isolated Peshawar Supabase tooling.
 * Never reads/writes Branch 1 ProgramData\HospitalQMS.
 */

const fs = require('fs');
const path = require('path');

const WORKSPACE = path.resolve(__dirname, '..');
const RUNTIME = path.join(WORKSPACE, '.peshawar-dev', 'runtime');
const APP_ENV = path.join(RUNTIME, '.env');
const SUPABASE_ENV = path.join(RUNTIME, 'supabase.env');
const SUPABASE_ENV_EXAMPLE = path.join(RUNTIME, 'supabase.env.example');

function assertPeshawarIsolation() {
  if (!fs.existsSync(RUNTIME)) {
    throw new Error('Missing .peshawar-dev/runtime. Run: npm run dev:peshawar:init-db');
  }
}

function parseEnvFile(filePath) {
  const out = {};
  if (!fs.existsSync(filePath)) return out;
  for (const line of fs.readFileSync(filePath, 'utf8').split(/\r?\n/)) {
    if (!line || line.trim().startsWith('#')) continue;
    const m = line.match(/^([^=]+)=(.*)$/);
    if (!m) continue;
    out[m[1].trim()] = m[2].trim();
  }
  return out;
}

/**
 * Fail-closed cloud sync flag resolution.
 * Synchronization is ENABLED only when every explicit flag is "0".
 * If either file is paused/missing/ambiguous, effective state is PAUSED.
 */
function resolveEffectiveCloudSyncFlag(appEnv = {}, dedicatedEnv = {}) {
  const sources = [];
  if (Object.prototype.hasOwnProperty.call(dedicatedEnv, 'QMS_DISABLE_CLOUD_SYNC')) {
    sources.push({
      source: 'supabase.env',
      value: String(dedicatedEnv.QMS_DISABLE_CLOUD_SYNC).trim(),
    });
  }
  if (Object.prototype.hasOwnProperty.call(appEnv, 'QMS_DISABLE_CLOUD_SYNC')) {
    sources.push({
      source: '.env',
      value: String(appEnv.QMS_DISABLE_CLOUD_SYNC).trim(),
    });
  }
  if (!sources.length) {
    return {
      effective: '1',
      paused: true,
      enabled: false,
      reason: 'default_paused_unset',
      sources,
    };
  }
  const enabled = sources.every((s) => s.value === '0');
  return {
    effective: enabled ? '0' : '1',
    paused: !enabled,
    enabled,
    reason: enabled ? 'all_explicit_flags_zero' : 'fail_closed_pause',
    sources,
  };
}

function loadSupabaseEnv() {
  assertPeshawarIsolation();
  const fromDedicated = parseEnvFile(SUPABASE_ENV);
  const fromApp = parseEnvFile(APP_ENV);
  // Dedicated supabase.env wins over runtime .env for cloud keys/credentials.
  // Sync enable flag is fail-closed across both files (see resolveEffectiveCloudSyncFlag).
  const flag = resolveEffectiveCloudSyncFlag(fromApp, fromDedicated);
  return {
    ...fromApp,
    ...fromDedicated,
    QMS_PESHAWAR_DEV: '1',
    QMS_RUNTIME_ROOT: RUNTIME,
    QMS_DISABLE_CLOUD_SYNC: flag.effective,
  };
}

function writeEnvKey(filePath, key, value) {
  let text = fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8') : '';
  const line = `${key}=${value}`;
  const re = new RegExp(`^${key}=.*$`, 'm');
  if (re.test(text)) text = text.replace(re, line);
  else text = `${text.replace(/\s*$/, '')}\n${line}\n`;
  fs.writeFileSync(filePath, text, 'utf8');
}

/**
 * Persist cloud sync pause/enable into BOTH isolated runtime files.
 * Never touches ProgramData / Branch 1.
 */
function setPeshawarCloudSyncPaused(paused) {
  assertPeshawarIsolation();
  const value = paused ? '1' : '0';
  if (fs.existsSync(APP_ENV) || true) {
    writeEnvKey(APP_ENV, 'QMS_DISABLE_CLOUD_SYNC', value);
  }
  if (fs.existsSync(SUPABASE_ENV) || fs.existsSync(SUPABASE_ENV_EXAMPLE)) {
    if (!fs.existsSync(SUPABASE_ENV) && fs.existsSync(SUPABASE_ENV_EXAMPLE)) {
      fs.copyFileSync(SUPABASE_ENV_EXAMPLE, SUPABASE_ENV);
    }
    if (fs.existsSync(SUPABASE_ENV)) {
      writeEnvKey(SUPABASE_ENV, 'QMS_DISABLE_CLOUD_SYNC', value);
    }
  }
  return {
    value,
    appEnv: APP_ENV,
    supabaseEnv: SUPABASE_ENV,
  };
}

function applyEnvToProcess(envMap) {
  for (const [k, v] of Object.entries(envMap)) {
    if (v !== undefined && v !== null && String(v).length) {
      process.env[k] = String(v);
    }
  }
  process.env.QMS_PESHAWAR_DEV = '1';
  process.env.QMS_RUNTIME_ROOT = RUNTIME;
}

function maskUrl(url) {
  if (!url) return '(empty)';
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.hostname}${u.pathname === '/' ? '' : u.pathname}`;
  } catch (_) {
    return '(invalid-url)';
  }
}

function redactDbUrl(url) {
  if (!url) return '(empty)';
  return String(url).replace(/:([^:@/]+)@/, ':***@');
}

function isPlaceholder(value) {
  const v = String(value || '').trim();
  if (!v) return true;
  return /YOUR_|YOUR-|changeme|example\.com|project_ref|PROJECT_REF|REPLACE/i.test(v);
}

function statusSummary(envMap, extras = {}) {
  const fromApp = parseEnvFile(APP_ENV);
  const fromDedicated = parseEnvFile(SUPABASE_ENV);
  const flag = resolveEffectiveCloudSyncFlag(fromApp, fromDedicated);

  const url = (envMap.SUPABASE_URL || fromDedicated.SUPABASE_URL || fromApp.SUPABASE_URL || '').trim();
  const key = (envMap.SUPABASE_SERVICE_ROLE_KEY || fromDedicated.SUPABASE_SERVICE_ROLE_KEY || fromApp.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  const anon = (envMap.SUPABASE_ANON_KEY || fromDedicated.SUPABASE_ANON_KEY || fromApp.SUPABASE_ANON_KEY || '').trim();
  const dbUrl = (envMap.SUPABASE_DB_URL || fromDedicated.SUPABASE_DB_URL || fromApp.SUPABASE_DB_URL || '').trim();
  const realUrl = Boolean(url) && !isPlaceholder(url) && url !== 'local' && url !== 'mock';
  const realKey = Boolean(key) && !isPlaceholder(key);
  const realAnon = Boolean(anon) && !isPlaceholder(anon);
  const realDb = Boolean(dbUrl) && !isPlaceholder(dbUrl);
  const provisioned = realUrl && realKey;
  const paused = flag.paused;
  const syncConfigured = provisioned; // credentials present for sync destination
  const syncEnabled = provisioned && !paused;
  const workerRunning = Boolean(extras.workerRunning);
  const apiReachable = extras.apiReachable;

  let syncStateLabel;
  if (!provisioned) syncStateLabel = 'NOT PROVISIONED';
  else if (paused) syncStateLabel = 'PAUSED';
  else if (workerRunning) syncStateLabel = 'ENABLED (worker reachable)';
  else syncStateLabel = 'ENABLED (flag only; worker not detected)';

  return {
    runtime: RUNTIME,
    supabaseEnvFile: fs.existsSync(SUPABASE_ENV) ? SUPABASE_ENV : '(missing — copy from supabase.env.example)',
    appEnvFile: fs.existsSync(APP_ENV) ? APP_ENV : '(missing)',
    projectUrl: realUrl ? maskUrl(url) : (url ? '(placeholder — edit supabase.env)' : '(empty)'),
    hasServiceRoleKey: realKey,
    hasAnonKey: realAnon,
    hasDbUrl: realDb,
    dbUrlMasked: realDb ? redactDbUrl(dbUrl) : (dbUrl ? '(placeholder — edit supabase.env)' : '(empty)'),
    // Independent states
    credentialsProvisioned: provisioned,
    syncConfigured,
    syncPaused: paused,
    syncEnabled,
    syncStateLabel,
    flagEnv: fromApp.QMS_DISABLE_CLOUD_SYNC || '(unset)',
    flagSupabaseEnv: fromDedicated.QMS_DISABLE_CLOUD_SYNC || '(unset)',
    flagEffective: flag.effective,
    flagReason: flag.reason,
    apiReachable: apiReachable === undefined ? null : Boolean(apiReachable),
    workerRunning,
    workerPort: extras.workerPort || 5100,
    // Back-compat aliases
    provisioned,
  };
}

function ensureExamplePresent() {
  if (!fs.existsSync(SUPABASE_ENV_EXAMPLE)) {
    throw new Error('Missing supabase.env.example under .peshawar-dev/runtime');
  }
  if (!fs.existsSync(SUPABASE_ENV)) {
    fs.copyFileSync(SUPABASE_ENV_EXAMPLE, SUPABASE_ENV);
    return { created: true, path: SUPABASE_ENV };
  }
  return { created: false, path: SUPABASE_ENV };
}

/**
 * Resolve effective cloud-sync launch environment for isolated Peshawar Electron/backend.
 *
 * Safety rules:
 *  - Default remains paused (QMS_DISABLE_CLOUD_SYNC=1) when unset.
 *  - Enable (0) requires real non-placeholder SUPABASE_URL + SERVICE_ROLE_KEY.
 *  - Missing/invalid credentials while enable is requested → force pause (fail closed).
 *  - Never invent Branch 1 / ProgramData credentials.
 *  - Returned map always sets explicit SUPABASE_* keys (empty when not provisioned)
 *    so inherited parent-process Branch 1 values cannot leak into the child.
 */
function resolveCloudLaunchEnv(envMap = {}, options = {}) {
  const appEnv = options.appEnv || {};
  const dedicatedEnv = options.dedicatedEnv || {};
  const url = String(envMap.SUPABASE_URL || dedicatedEnv.SUPABASE_URL || appEnv.SUPABASE_URL || '').trim();
  const anon = String(envMap.SUPABASE_ANON_KEY || dedicatedEnv.SUPABASE_ANON_KEY || appEnv.SUPABASE_ANON_KEY || '').trim();
  const service = String(
    envMap.SUPABASE_SERVICE_ROLE_KEY || dedicatedEnv.SUPABASE_SERVICE_ROLE_KEY || appEnv.SUPABASE_SERVICE_ROLE_KEY || ''
  ).trim();
  const legacyKey = String(envMap.SUPABASE_KEY || dedicatedEnv.SUPABASE_KEY || appEnv.SUPABASE_KEY || '').trim();

  // Prefer explicit dual-file fail-closed resolution when file maps are provided.
  const flagInfo =
    Object.keys(appEnv).length || Object.keys(dedicatedEnv).length
      ? resolveEffectiveCloudSyncFlag(appEnv, dedicatedEnv)
      : null;

  const requestedDisable = flagInfo
    ? flagInfo.effective
    : Object.prototype.hasOwnProperty.call(envMap, 'QMS_DISABLE_CLOUD_SYNC')
      ? String(envMap.QMS_DISABLE_CLOUD_SYNC).trim()
      : '1';

  const provisioned =
    Boolean(url) &&
    !isPlaceholder(url) &&
    url !== 'local' &&
    url !== 'mock' &&
    Boolean(service) &&
    !isPlaceholder(service);

  const warnings = [];
  let effectiveDisable = requestedDisable === '0' ? '0' : '1';

  if (effectiveDisable === '0' && !provisioned) {
    effectiveDisable = '1';
    warnings.push(
      'QMS_DISABLE_CLOUD_SYNC=0 requested but Supabase credentials are missing/invalid — keeping sync paused'
    );
  }

  const paused = effectiveDisable === '1';
  let bannerLabel;
  if (!provisioned) {
    bannerLabel = 'NOT PROVISIONED';
  } else if (paused) {
    bannerLabel = warnings.length ? 'PAUSED (credentials incomplete)' : 'PAUSED';
  } else {
    bannerLabel = 'ENABLED';
  }

  return {
    QMS_DISABLE_CLOUD_SYNC: effectiveDisable,
    SUPABASE_URL: provisioned ? url : '',
    SUPABASE_KEY: provisioned ? (legacyKey || service) : '',
    SUPABASE_ANON_KEY: provisioned ? anon : '',
    SUPABASE_SERVICE_ROLE_KEY: provisioned ? service : '',
    provisioned,
    paused,
    requestedEnabled: requestedDisable === '0',
    bannerLabel,
    warnings,
    projectUrlMasked: provisioned ? maskUrl(url) : '(none)',
    flagInfo,
  };
}

module.exports = {
  WORKSPACE,
  RUNTIME,
  APP_ENV,
  SUPABASE_ENV,
  SUPABASE_ENV_EXAMPLE,
  assertPeshawarIsolation,
  parseEnvFile,
  loadSupabaseEnv,
  applyEnvToProcess,
  maskUrl,
  redactDbUrl,
  isPlaceholder,
  statusSummary,
  ensureExamplePresent,
  resolveCloudLaunchEnv,
  resolveEffectiveCloudSyncFlag,
  setPeshawarCloudSyncPaused,
  writeEnvKey,
};
