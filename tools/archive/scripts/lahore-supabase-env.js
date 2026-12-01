'use strict';

/**
 * Shared paths/helpers for isolated Lahore Supabase tooling.
 * Never reads/writes Branch 1 ProgramData\HospitalQMS or Peshawar runtimes.
 * Never prints secrets.
 */

const fs = require('fs');
const path = require('path');

const WORKSPACE = path.resolve(__dirname, '..');
const RUNTIME = path.join(WORKSPACE, '.lahore-dev', 'runtime');
const APP_ENV = path.join(RUNTIME, '.env');
const SUPABASE_ENV = path.join(RUNTIME, 'supabase.env');
const SUPABASE_ENV_EXAMPLE = path.join(RUNTIME, 'supabase.env.example');

/** Known Branch 2 Peshawar Supabase project ref — never accept as Lahore destination. */
const FORBIDDEN_PESHAWAR_PROJECT_REFS = Object.freeze([
  'gyfhbulsjpzbretqykjy',
]);

function assertLahoreIsolation() {
  if (!fs.existsSync(RUNTIME)) {
    throw new Error('Missing .lahore-dev/runtime. Run: npm run dev:lahore:init-db');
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

function extractSupabaseProjectRef(value) {
  const v = String(value || '').trim();
  if (!v) return null;
  try {
    const host = new URL(v).hostname.toLowerCase();
    const m = host.match(/^([a-z0-9]+)\.supabase\.co$/i);
    if (m) return m[1];
  } catch (_) {}
  const pooler = v.match(/postgres\.([a-z0-9]+):/i) || v.match(/@db\.([a-z0-9]+)\.supabase\.co/i);
  if (pooler) return pooler[1].toLowerCase();
  const bare = v.match(/\b([a-z0-9]{15,})\.supabase\.co\b/i);
  if (bare) return bare[1].toLowerCase();
  return null;
}

function collectTargetStrings(envMap = {}) {
  return [
    envMap.SUPABASE_URL,
    envMap.SUPABASE_DB_URL,
    envMap.SUPABASE_KEY,
    envMap.SUPABASE_ANON_KEY,
    envMap.SUPABASE_SERVICE_ROLE_KEY,
  ]
    .map((v) => String(v || '').trim())
    .filter(Boolean);
}

/**
 * Fail closed: refuse Branch 1, known Peshawar cloud project, and Peshawar local paths/ports.
 * Does not print secret values.
 */
function assertSafeLahoreSupabaseTarget(envMap = {}, options = {}) {
  const requireProvisioned = Boolean(options.requireProvisioned);
  const targets = collectTargetStrings(envMap);
  const blob = targets.join('\n').toLowerCase();

  for (const ref of FORBIDDEN_PESHAWAR_PROJECT_REFS) {
    if (blob.includes(ref.toLowerCase())) {
      const err = new Error(
        `Refusing known Peshawar Supabase project (ref ${ref}). ` +
          'Configure a NEW Lahore-only project in .lahore-dev/runtime/supabase.env. ' +
          'The Peshawar cloud project must not be modified or reused.'
      );
      err.code = 'QMS_LAHORE_FORBIDDEN_PESHAWAR_SUPABASE';
      throw err;
    }
  }

  if (/[\\/]\.peshawar-dev([\\/]|$)/i.test(blob) || /\.peshawar-dev\.copied_from_branch2/i.test(blob)) {
    const err = new Error('Refusing Peshawar runtime path as Lahore Supabase destination.');
    err.code = 'QMS_LAHORE_FORBIDDEN_PESHAWAR_PATH';
    throw err;
  }

  const url = String(envMap.SUPABASE_URL || '').trim();
  const dbUrl = String(envMap.SUPABASE_DB_URL || '').trim();

  if (dbUrl) {
    if (/:(5433)\b/.test(dbUrl) || /\/hospital_qms(?![_a-z])/i.test(dbUrl)) {
      const err = new Error('Refusing DB URL that looks like Branch 1 (port 5433 / hospital_qms).');
      err.code = 'QMS_LAHORE_FORBIDDEN_BRANCH1_DB';
      throw err;
    }
    if (/:(5434)\b/.test(dbUrl) || /hospital_qms_peshawar/i.test(dbUrl) || /qms_peshawar/i.test(dbUrl)) {
      const err = new Error('Refusing DB URL that looks like Peshawar local/dev database.');
      err.code = 'QMS_LAHORE_FORBIDDEN_PESHAWAR_DB';
      throw err;
    }
  }

  for (const value of [url, dbUrl]) {
    const ref = extractSupabaseProjectRef(value);
    if (ref && FORBIDDEN_PESHAWAR_PROJECT_REFS.includes(ref)) {
      const err = new Error(
        `Refusing known Peshawar Supabase project ref "${ref}". Use a Lahore-only project.`
      );
      err.code = 'QMS_LAHORE_FORBIDDEN_PESHAWAR_SUPABASE';
      throw err;
    }
  }

  if (requireProvisioned) {
    if (isPlaceholder(url) || isPlaceholder(envMap.SUPABASE_SERVICE_ROLE_KEY)) {
      const err = new Error(
        'Lahore Supabase credentials are missing/placeholder. Edit .lahore-dev/runtime/supabase.env first.'
      );
      err.code = 'QMS_LAHORE_SUPABASE_NOT_PROVISIONED';
      throw err;
    }
  }

  return {
    ok: true,
    projectRef: extractSupabaseProjectRef(url) || extractSupabaseProjectRef(dbUrl),
    projectUrlMasked: maskUrl(url),
    dbUrlMasked: redactDbUrl(dbUrl),
  };
}

function loadSupabaseEnv(options = {}) {
  assertLahoreIsolation();
  const fromDedicated = parseEnvFile(SUPABASE_ENV);
  const fromApp = parseEnvFile(APP_ENV);
  const flag = resolveEffectiveCloudSyncFlag(fromApp, fromDedicated);
  const merged = {
    ...fromApp,
    ...fromDedicated,
    QMS_LAHORE_DEV: '1',
    QMS_LAHORE_PRODUCT: '1',
    QMS_BRANCH_KEY: fromDedicated.QMS_BRANCH_KEY || fromApp.QMS_BRANCH_KEY || 'ibcc-lahore-dev',
    QMS_RUNTIME_ROOT: RUNTIME,
    QMS_DISABLE_CLOUD_SYNC: flag.effective,
  };
  if (options.validate !== false) {
    assertSafeLahoreSupabaseTarget(merged, { requireProvisioned: false });
  }
  return merged;
}

function writeEnvKey(filePath, key, value) {
  let text = fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8') : '';
  const line = `${key}=${value}`;
  const re = new RegExp(`^${key}=.*$`, 'm');
  if (re.test(text)) text = text.replace(re, line);
  else text = `${text.replace(/\s*$/, '')}\n${line}\n`;
  fs.writeFileSync(filePath, text, 'utf8');
}

function setLahoreCloudSyncPaused(paused) {
  assertLahoreIsolation();
  const value = paused ? '1' : '0';
  writeEnvKey(APP_ENV, 'QMS_DISABLE_CLOUD_SYNC', value);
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
  process.env.QMS_LAHORE_DEV = '1';
  process.env.QMS_LAHORE_PRODUCT = '1';
  process.env.QMS_RUNTIME_ROOT = RUNTIME;
  // Never leave Peshawar isolation flags active in Lahore tooling.
  delete process.env.QMS_PESHAWAR_DEV;
  delete process.env.QMS_PESHAWAR_CLOUD_PROVISION;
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
  return /YOUR_|YOUR-|changeme|example\.com|project_ref|PROJECT_REF|REPLACE|LAHORE_PROJECT_REF/i.test(v);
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
  const syncConfigured = provisioned;
  const syncEnabled = provisioned && !paused;
  const workerRunning = Boolean(extras.workerRunning);

  let forbidden = null;
  try {
    assertSafeLahoreSupabaseTarget({
      SUPABASE_URL: url,
      SUPABASE_DB_URL: dbUrl,
      SUPABASE_SERVICE_ROLE_KEY: key,
      SUPABASE_ANON_KEY: anon,
    });
  } catch (e) {
    forbidden = { code: e.code || 'QMS_LAHORE_FORBIDDEN_TARGET', message: e.message };
  }

  let syncStateLabel;
  if (forbidden) syncStateLabel = 'BLOCKED (forbidden destination)';
  else if (!provisioned) syncStateLabel = 'NOT PROVISIONED';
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
    credentialsProvisioned: provisioned,
    syncConfigured,
    syncPaused: paused,
    syncEnabled,
    syncStateLabel,
    flagEnv: fromApp.QMS_DISABLE_CLOUD_SYNC || '(unset)',
    flagSupabaseEnv: fromDedicated.QMS_DISABLE_CLOUD_SYNC || '(unset)',
    flagEffective: flag.effective,
    flagReason: flag.reason,
    apiReachable: extras.apiReachable === undefined ? null : Boolean(extras.apiReachable),
    workerRunning,
    workerPort: extras.workerPort || 5200,
    forbiddenTarget: forbidden,
    provisioned,
  };
}

function ensureExamplePresent() {
  if (!fs.existsSync(SUPABASE_ENV_EXAMPLE)) {
    throw new Error('Missing supabase.env.example under .lahore-dev/runtime');
  }
  if (!fs.existsSync(SUPABASE_ENV)) {
    fs.copyFileSync(SUPABASE_ENV_EXAMPLE, SUPABASE_ENV);
    return { created: true, path: SUPABASE_ENV };
  }
  return { created: false, path: SUPABASE_ENV };
}

function resolveCloudLaunchEnv(envMap = {}, options = {}) {
  const appEnv = options.appEnv || {};
  const dedicatedEnv = options.dedicatedEnv || {};
  const url = String(envMap.SUPABASE_URL || dedicatedEnv.SUPABASE_URL || appEnv.SUPABASE_URL || '').trim();
  const anon = String(envMap.SUPABASE_ANON_KEY || dedicatedEnv.SUPABASE_ANON_KEY || appEnv.SUPABASE_ANON_KEY || '').trim();
  const service = String(
    envMap.SUPABASE_SERVICE_ROLE_KEY || dedicatedEnv.SUPABASE_SERVICE_ROLE_KEY || appEnv.SUPABASE_SERVICE_ROLE_KEY || ''
  ).trim();
  const legacyKey = String(envMap.SUPABASE_KEY || dedicatedEnv.SUPABASE_KEY || appEnv.SUPABASE_KEY || '').trim();

  const flagInfo =
    Object.keys(appEnv).length || Object.keys(dedicatedEnv).length
      ? resolveEffectiveCloudSyncFlag(appEnv, dedicatedEnv)
      : null;

  const requestedDisable = flagInfo
    ? flagInfo.effective
    : Object.prototype.hasOwnProperty.call(envMap, 'QMS_DISABLE_CLOUD_SYNC')
      ? String(envMap.QMS_DISABLE_CLOUD_SYNC).trim()
      : '1';

  let forbidden = null;
  try {
    assertSafeLahoreSupabaseTarget({
      SUPABASE_URL: url,
      SUPABASE_DB_URL: envMap.SUPABASE_DB_URL || dedicatedEnv.SUPABASE_DB_URL || appEnv.SUPABASE_DB_URL || '',
      SUPABASE_SERVICE_ROLE_KEY: service,
      SUPABASE_ANON_KEY: anon,
    });
  } catch (e) {
    forbidden = e;
  }

  const provisioned =
    !forbidden &&
    Boolean(url) &&
    !isPlaceholder(url) &&
    url !== 'local' &&
    url !== 'mock' &&
    Boolean(service) &&
    !isPlaceholder(service);

  const warnings = [];
  let effectiveDisable = requestedDisable === '0' ? '0' : '1';

  if (forbidden) {
    effectiveDisable = '1';
    warnings.push(forbidden.message);
  } else if (effectiveDisable === '0' && !provisioned) {
    effectiveDisable = '1';
    warnings.push(
      'QMS_DISABLE_CLOUD_SYNC=0 requested but Supabase credentials are missing/invalid — keeping sync paused'
    );
  }

  const paused = effectiveDisable === '1';
  let bannerLabel;
  if (forbidden) bannerLabel = 'BLOCKED (forbidden destination)';
  else if (!provisioned) bannerLabel = 'NOT PROVISIONED';
  else if (paused) bannerLabel = warnings.length ? 'PAUSED (credentials incomplete)' : 'PAUSED';
  else bannerLabel = 'ENABLED';

  const schemaReadyRaw = String(
    dedicatedEnv.QMS_CLOUD_SCHEMA_READY ||
      envMap.QMS_CLOUD_SCHEMA_READY ||
      appEnv.QMS_CLOUD_SCHEMA_READY ||
      ''
  ).trim();
  // Never invent readiness — only forward an explicit stamp.
  const schemaReadyStamp = schemaReadyRaw === '1' ? '1' : schemaReadyRaw === '0' ? '0' : '';

  return {
    QMS_DISABLE_CLOUD_SYNC: effectiveDisable,
    QMS_CLOUD_SCHEMA_READY: schemaReadyStamp,
    // Service role stays in process env for backend child only; never invent values.
    SUPABASE_URL: provisioned ? url : '',
    SUPABASE_KEY: provisioned ? (legacyKey || service) : '',
    SUPABASE_ANON_KEY: provisioned ? anon : '',
    SUPABASE_SERVICE_ROLE_KEY: provisioned ? service : '',
    provisioned,
    schemaReady: schemaReadyStamp === '1',
    paused,
    requestedEnabled: requestedDisable === '0',
    bannerLabel,
    warnings,
    projectUrlMasked: provisioned ? maskUrl(url) : '(none)',
    flagInfo,
    forbiddenTarget: forbidden
      ? { code: forbidden.code || 'QMS_LAHORE_FORBIDDEN_TARGET', message: forbidden.message }
      : null,
  };
}

module.exports = {
  WORKSPACE,
  RUNTIME,
  APP_ENV,
  SUPABASE_ENV,
  SUPABASE_ENV_EXAMPLE,
  FORBIDDEN_PESHAWAR_PROJECT_REFS,
  assertLahoreIsolation,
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
  setLahoreCloudSyncPaused,
  writeEnvKey,
  assertSafeLahoreSupabaseTarget,
  extractSupabaseProjectRef,
};
