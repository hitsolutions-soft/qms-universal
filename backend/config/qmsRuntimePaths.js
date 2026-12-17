'use strict';

/**
 * Central QMS runtime path + isolation helpers.
 *
 * Production / packaged installs:
 *   - Universal QMS product (default): C:\ProgramData\HitzQMS
 *   - Legacy Branch 1 default: C:\ProgramData\HospitalQMS
 *   - Legacy IBCC Lahore override (explicit env only): C:\ProgramData\HospitalQMS-IBCC-Lahore
 *
 * Isolated development:
 *   - QMS Development (QMS-Dev): QMS_DEV=1 (or legacy alias QMS_LAHORE_DEV=1) + QMS_RUNTIME_ROOT
 *   - Legacy Peshawar isolated dev: QMS_PESHAWAR_DEV=1 + QMS_RUNTIME_ROOT (.peshawar-dev)
 *
 * Never fall back across branches for ports, DB names, or ProgramData roots.
 */

const fs = require('fs');
const path = require('path');
const qmsInstance = require('./qmsInstance');

const BRANCH1_DIR_NAME = 'HospitalQMS';
const BRANCH1_DB_NAME = 'hospital_qms';
const BRANCH1_HTTP_PORT = 5000;
const BRANCH1_DB_PORT = 5433;

const PESHAWAR_DEFAULT_HTTP_PORT = 5100;
const PESHAWAR_DEFAULT_DB_PORT = 5434;
const PESHAWAR_DB_NAME = 'hospital_qms_peshawar_dev';
const PESHAWAR_DB_USER = 'qms_peshawar_dev';

const UNIVERSAL_DIR_NAME = 'HitzQMS';
const UNIVERSAL_DEFAULT_HTTP_PORT = 5200;
const UNIVERSAL_DEFAULT_DB_PORT = 5435;
const UNIVERSAL_BRANCH_KEY = 'qms-universal';
const UNIVERSAL_BRANCH_KEY_DEV = 'qms-dev';
const UNIVERSAL_PG_SERVICE = 'HitzQMS-PostgreSQL';
const UNIVERSAL_BACKEND_TASK = 'HitzQMS-Backend';

const LAHORE_DIR_NAME = 'HospitalQMS-IBCC-Lahore';
const LAHORE_DEFAULT_HTTP_PORT = UNIVERSAL_DEFAULT_HTTP_PORT;
const LAHORE_DEFAULT_DB_PORT = UNIVERSAL_DEFAULT_DB_PORT;
const LAHORE_DB_NAME = 'hospital_qms_lahore_dev';
const LAHORE_DB_USER = 'qms_lahore_dev';
const LAHORE_BRANCH_KEY = 'ibcc-lahore';
const LAHORE_BRANCH_KEY_DEV = 'ibcc-lahore-dev';

const QMS_DEV_DIR_NAME = '.qms-dev';
const QMS_DEV_LEGACY_DIR_NAME = '.lahore-dev';
const QMS_DEV_DEFAULT_HTTP_PORT = UNIVERSAL_DEFAULT_HTTP_PORT;
const QMS_DEV_DEFAULT_DB_PORT = UNIVERSAL_DEFAULT_DB_PORT;

function isPeshawarDev(env = process.env) {
  return String(env.QMS_PESHAWAR_DEV || '') === '1';
}

function isQmsDev(env = process.env) {
  return String(env.QMS_DEV || '') === '1' || String(env.QMS_LAHORE_DEV || '') === '1';
}

function isLahoreDev(env = process.env) {
  return isQmsDev(env);
}

function isIsolatedBranchDev(env = process.env) {
  return isPeshawarDev(env) || isLahoreDev(env);
}

function readPackageBranchKey() {
  try {
    const pkg = require(path.join(__dirname, '..', '..', 'package.json'));
    return String(pkg.qmsBranch || '').trim().toLowerCase();
  } catch (_) {
    return '';
  }
}

/**
 * Authoritative universal product detection.
 * True when package.json qmsBranch is "universal" (or QMS_UNIVERSAL_PRODUCT=1),
 * and not running in legacy Peshawar dev mode.
 */
function isUniversalProduct(env = process.env) {
  if (isPeshawarDev(env)) return false;
  if (isQmsDev(env)) return true;
  if (String(env.QMS_UNIVERSAL_PRODUCT || '') === '1') return true;
  if (String(env.QMS_LAHORE_PRODUCT || '') === '1') return true;
  const key = String(env.QMS_BRANCH_KEY || '').trim().toLowerCase();
  if (key === UNIVERSAL_BRANCH_KEY || key === UNIVERSAL_BRANCH_KEY_DEV || key.startsWith('qms-universal')) {
    return true;
  }
  const pkgBranch = readPackageBranchKey();
  if (!pkgBranch || pkgBranch === 'universal' || pkgBranch === UNIVERSAL_BRANCH_KEY) {
    return true;
  }
  return false;
}

/**
 * Legacy explicit Lahore product check (only true when explicitly forced via env
 * or a legacy Lahore-specific package.json).
 */
function isExplicitLegacyLahoreProduct(env = process.env) {
  if (isPeshawarDev(env) || isQmsDev(env)) return false;
  if (String(env.QMS_UNIVERSAL_PRODUCT || '') === '1') return false;
  const key = String(env.QMS_BRANCH_KEY || '').trim().toLowerCase();
  if (String(env.QMS_LAHORE_PRODUCT || '') === '1' && (key === LAHORE_BRANCH_KEY || key.startsWith('ibcc-lahore'))) {
    return true;
  }
  const pkgBranch = readPackageBranchKey();
  if (pkgBranch === LAHORE_BRANCH_KEY || pkgBranch.startsWith('ibcc-lahore')) {
    return true;
  }
  return false;
}

/**
 * Backward-compatible alias — returns true for both Universal product and legacy Lahore product.
 */
function isLahoreProduct(env = process.env) {
  return isUniversalProduct(env) || isExplicitLegacyLahoreProduct(env);
}

/**
 * Ensure universal product env markers are set for packaged/unpackaged runs
 * that are not Peshawar-isolated.
 *
 * IMPORTANT: Never synthesize QMS_DISABLE_CLOUD_SYNC here. Synthesizing a default
 * before dotenv loads .env causes startup env-precedence logic to mistake the
 * default for an explicit Windows override and clobber persisted
 * QMS_DISABLE_CLOUD_SYNC=0 settings across restarts and reboots.
 */
function applyUniversalProductDefaults(env = process.env) {
  if (isPeshawarDev(env)) return env;
  if (!isUniversalProduct(env)) return env;
  if (!env.QMS_UNIVERSAL_PRODUCT) env.QMS_UNIVERSAL_PRODUCT = '1';
  if (!env.QMS_BRANCH_KEY) {
    env.QMS_BRANCH_KEY = isQmsDev(env) ? UNIVERSAL_BRANCH_KEY_DEV : UNIVERSAL_BRANCH_KEY;
  }
  return env;
}

function applyLahoreProductDefaults(env = process.env) {
  return applyUniversalProductDefaults(env);
}

function getBranch1ProgramDataDir(env = process.env) {
  const root = env.ALLUSERSPROFILE || env.PROGRAMDATA || 'C:\\ProgramData';
  return path.join(root, BRANCH1_DIR_NAME);
}

/**
 * The original HitzQMS Universal data directory (C:\ProgramData\HitzQMS), regardless of
 * which installation identity is active. Only installer/diagnostic code should need this.
 */
function getDefaultUniversalProgramDataDir(env = process.env) {
  const root = env.ALLUSERSPROFILE || env.PROGRAMDATA || 'C:\\ProgramData';
  return path.join(root, UNIVERSAL_DIR_NAME);
}

/**
 * Data directory of the ACTIVE HitzQMS installation identity.
 * Default identity: C:\ProgramData\HitzQMS. Fresh Isolated Environment:
 * C:\ProgramData\HitzQMS-Instances\<instanceId> (see qmsInstance.js). An isolated
 * identity never falls back to the default directory.
 */
function getUniversalProgramDataDir(env = process.env) {
  const inst = qmsInstance.resolveActiveInstance(env);
  if (inst.isolated) return inst.programDataDir;
  return getDefaultUniversalProgramDataDir(env);
}

function getUniversalPgServiceName(env = process.env) {
  return qmsInstance.resolveActiveInstance(env).pgServiceName;
}

function getUniversalBackendTaskName(env = process.env) {
  return qmsInstance.resolveActiveInstance(env).backendTaskName;
}

/**
 * Literal legacy IBCC Lahore ProgramData directory (C:\ProgramData\HospitalQMS-IBCC-Lahore).
 * Used strictly for read-only backward-compatibility fallback on upgraded installations
 * so existing credentials/config are never lost, moved, or deleted.
 */
function getLegacyLahoreProgramDataDir(env = process.env) {
  const root = env.ALLUSERSPROFILE || env.PROGRAMDATA || 'C:\\ProgramData';
  return path.join(root, LAHORE_DIR_NAME);
}

function getLahoreProgramDataDir(env = process.env) {
  if (isExplicitLegacyLahoreProduct(env)) {
    return getLegacyLahoreProgramDataDir(env);
  }
  return getUniversalProgramDataDir(env);
}

function normalizePath(p) {
  try {
    return path.resolve(String(p || '')).replace(/[/\\]+$/, '').toLowerCase();
  } catch (_) {
    return '';
  }
}

function isUnderDir(candidate, parentDir) {
  const c = normalizePath(candidate);
  const p = normalizePath(parentDir);
  if (!c || !p) return false;
  return c === p || c.startsWith(p + path.sep.toLowerCase()) || c.startsWith(p + '\\') || c.startsWith(p + '/');
}

function isForbiddenBranch1Path(candidate, env = process.env) {
  if (!candidate) return false;
  const branch1 = getBranch1ProgramDataDir(env);
  if (isUnderDir(candidate, branch1)) return true;
  const n = normalizePath(candidate);
  if (n.includes('\\programdata\\hospitalqms') || n.includes('/programdata/hospitalqms')) {
    // Allow HospitalQMS-IBCC-Lahore (contains hospitalqms as prefix only via hyphenated name)
    if (n.includes('\\programdata\\hospitalqms-ibcc-lahore') || n.includes('/programdata/hospitalqms-ibcc-lahore')) {
      return false;
    }
    // Exact Branch 1 folder only
    if (
      n.endsWith('\\programdata\\hospitalqms') ||
      n.endsWith('/programdata/hospitalqms') ||
      n.includes('\\programdata\\hospitalqms\\') ||
      n.includes('/programdata/hospitalqms/')
    ) {
      return true;
    }
  }
  return false;
}

function isForbiddenPeshawarRuntimePath(candidate) {
  if (!candidate) return false;
  const n = normalizePath(candidate);
  return (
    n.includes('\\.peshawar-dev\\') ||
    n.includes('/.peshawar-dev/') ||
    n.endsWith('\\.peshawar-dev') ||
    n.endsWith('/.peshawar-dev') ||
    n.includes('.peshawar-dev.copied_from_branch2')
  );
}

function assertNotBranch1Path(candidate, label = 'path', env = process.env) {
  if (isForbiddenBranch1Path(candidate, env)) {
    const err = new Error(
      `Branch isolation: refusing Branch 1 ${label}: ${candidate}. ` +
      'Never reuse C:\\ProgramData\\HospitalQMS or Branch 1 runtime files.'
    );
    err.code = isLahoreDev(env) ? 'QMS_LAHORE_ISOLATION_VIOLATION' : 'QMS_PESHAWAR_ISOLATION_VIOLATION';
    throw err;
  }
}

function assertNotForeignBranchPath(candidate, label = 'path', env = process.env) {
  assertNotBranch1Path(candidate, label, env);
  if (isLahoreDev(env) && isForbiddenPeshawarRuntimePath(candidate)) {
    const err = new Error(
      `IBCC Lahore isolation: refusing Peshawar runtime ${label}: ${candidate}. Use .lahore-dev only.`
    );
    err.code = 'QMS_LAHORE_ISOLATION_VIOLATION';
    throw err;
  }
}

/**
 * Authoritative machine-wide / isolated runtime directory.
 * - Isolated dev (QMS_DEV / QMS_LAHORE_DEV / QMS_PESHAWAR_DEV): QMS_RUNTIME_ROOT (required; fail closed)
 * - Universal QMS product (default packaged): C:\ProgramData\HitzQMS
 * - Legacy explicit Lahore override: C:\ProgramData\HospitalQMS-IBCC-Lahore
 * - Otherwise: C:\ProgramData\HospitalQMS
 */
function getQmsDataDir(env = process.env) {
  if (isIsolatedBranchDev(env)) {
    const root = String(env.QMS_RUNTIME_ROOT || '').trim();
    const flag = isLahoreDev(env) ? 'QMS_LAHORE_DEV' : 'QMS_PESHAWAR_DEV';
    if (!root) {
      const err = new Error(
        `${flag}=1 requires QMS_RUNTIME_ROOT. Refusing fallback to Branch 1 ProgramData.`
      );
      err.code = isLahoreDev(env) ? 'QMS_LAHORE_MISSING_RUNTIME_ROOT' : 'QMS_PESHAWAR_MISSING_RUNTIME_ROOT';
      throw err;
    }
    const resolved = path.resolve(root);
    assertNotForeignBranchPath(resolved, 'QMS_RUNTIME_ROOT', env);
    return resolved;
  }
  if (isExplicitLegacyLahoreProduct(env)) {
    const root = env.ALLUSERSPROFILE || env.PROGRAMDATA || 'C:\\ProgramData';
    return path.join(root, LAHORE_DIR_NAME);
  }
  if (isUniversalProduct(env)) {
    return getUniversalProgramDataDir(env);
  }
  return getBranch1ProgramDataDir(env);
}

function getMachineProgramDataDir(env = process.env) {
  try {
    if (isIsolatedBranchDev(env)) return getQmsDataDir(env);
  } catch (_) {}
  if (isExplicitLegacyLahoreProduct(env)) {
    const root = env.ALLUSERSPROFILE || env.PROGRAMDATA || 'C:\\ProgramData';
    return path.join(root, LAHORE_DIR_NAME);
  }
  if (isUniversalProduct(env)) return getUniversalProgramDataDir(env);
  return getBranch1ProgramDataDir(env);
}

function joinQmsDataDir(...parts) {
  return path.join(getQmsDataDir(), ...parts);
}

function ensureQmsDataDir(...parts) {
  const dir = parts.length ? joinQmsDataDir(...parts) : getQmsDataDir();
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return dir;
}

function getPeshawarDefaults() {
  return {
    httpPort: PESHAWAR_DEFAULT_HTTP_PORT,
    dbPort: PESHAWAR_DEFAULT_DB_PORT,
    database: PESHAWAR_DB_NAME,
    user: PESHAWAR_DB_USER,
    branch1HttpPort: BRANCH1_HTTP_PORT,
    branch1DbPort: BRANCH1_DB_PORT,
    branch1Database: BRANCH1_DB_NAME,
    branch1DirName: BRANCH1_DIR_NAME,
  };
}

function getUniversalDefaults() {
  return {
    httpPort: UNIVERSAL_DEFAULT_HTTP_PORT,
    dbPort: UNIVERSAL_DEFAULT_DB_PORT,
    database: BRANCH1_DB_NAME,
    user: 'qms_app',
    branchKey: UNIVERSAL_BRANCH_KEY,
    branchKeyDev: UNIVERSAL_BRANCH_KEY_DEV,
    programDataDirName: UNIVERSAL_DIR_NAME,
    pgServiceName: UNIVERSAL_PG_SERVICE,
    backendTaskName: UNIVERSAL_BACKEND_TASK,
    branch1HttpPort: BRANCH1_HTTP_PORT,
    branch1DbPort: BRANCH1_DB_PORT,
    branch1Database: BRANCH1_DB_NAME,
    branch1DirName: BRANCH1_DIR_NAME,
    peshawarHttpPort: PESHAWAR_DEFAULT_HTTP_PORT,
    peshawarDbPort: PESHAWAR_DEFAULT_DB_PORT,
    peshawarDatabase: PESHAWAR_DB_NAME,
  };
}

function getLahoreDefaults() {
  return {
    httpPort: LAHORE_DEFAULT_HTTP_PORT,
    dbPort: LAHORE_DEFAULT_DB_PORT,
    database: LAHORE_DB_NAME,
    user: LAHORE_DB_USER,
    branchKey: UNIVERSAL_BRANCH_KEY,
    branchKeyDev: UNIVERSAL_BRANCH_KEY_DEV,
    programDataDirName: UNIVERSAL_DIR_NAME,
    branch1HttpPort: BRANCH1_HTTP_PORT,
    branch1DbPort: BRANCH1_DB_PORT,
    branch1Database: BRANCH1_DB_NAME,
    branch1DirName: BRANCH1_DIR_NAME,
    peshawarHttpPort: PESHAWAR_DEFAULT_HTTP_PORT,
    peshawarDbPort: PESHAWAR_DEFAULT_DB_PORT,
    peshawarDatabase: PESHAWAR_DB_NAME,
  };
}

/**
 * Fail closed for Peshawar development database targets.
 */
function assertSafePeshawarDbConfig(config = {}, env = process.env) {
  if (!isPeshawarDev(env)) return config;

  const port = Number(config.port);
  const database = String(config.database || '').trim();
  const host = String(config.host || '127.0.0.1').trim();
  const credentialsPath = config.credentialsPath ? String(config.credentialsPath) : null;

  if (!port || Number.isNaN(port)) {
    const err = new Error('QMS_PESHAWAR_DEV=1 requires an explicit LOCAL_PG_PORT (default isolated port 5434).');
    err.code = 'QMS_PESHAWAR_MISSING_DB_PORT';
    throw err;
  }
  if (port === BRANCH1_DB_PORT) {
    const err = new Error(
      `QMS_PESHAWAR_DEV isolation: refusing PostgreSQL port ${BRANCH1_DB_PORT} (Branch 1). Use an isolated instance (default ${PESHAWAR_DEFAULT_DB_PORT}).`
    );
    err.code = 'QMS_PESHAWAR_FORBIDDEN_DB_PORT';
    throw err;
  }
  if (!database) {
    const err = new Error('QMS_PESHAWAR_DEV=1 requires LOCAL_PG_DATABASE (isolated database name).');
    err.code = 'QMS_PESHAWAR_MISSING_DB_NAME';
    throw err;
  }
  if (database.toLowerCase() === BRANCH1_DB_NAME) {
    const err = new Error(
      `QMS_PESHAWAR_DEV isolation: refusing database "${BRANCH1_DB_NAME}" (Branch 1). Use "${PESHAWAR_DB_NAME}".`
    );
    err.code = 'QMS_PESHAWAR_FORBIDDEN_DB_NAME';
    throw err;
  }
  if (credentialsPath) {
    assertNotBranch1Path(credentialsPath, 'database credentials path', env);
  }
  if (host && host !== '127.0.0.1' && host !== 'localhost') {
    const err = new Error(`QMS_PESHAWAR_DEV isolation: refusing non-loopback DB host "${host}".`);
    err.code = 'QMS_PESHAWAR_FORBIDDEN_DB_HOST';
    throw err;
  }
  return config;
}

/**
 * Fail closed for Lahore development database targets.
 * Refuses Branch 1 and Peshawar ports/DB names.
 */
function assertSafeLahoreDbConfig(config = {}, env = process.env) {
  if (!isLahoreDev(env)) return config;

  const port = Number(config.port);
  const database = String(config.database || '').trim();
  const host = String(config.host || '127.0.0.1').trim();
  const credentialsPath = config.credentialsPath ? String(config.credentialsPath) : null;

  if (!port || Number.isNaN(port)) {
    const err = new Error('QMS_LAHORE_DEV=1 requires an explicit LOCAL_PG_PORT (default isolated port 5435).');
    err.code = 'QMS_LAHORE_MISSING_DB_PORT';
    throw err;
  }
  if (port === BRANCH1_DB_PORT) {
    const err = new Error(
      `QMS_LAHORE_DEV isolation: refusing PostgreSQL port ${BRANCH1_DB_PORT} (Branch 1). Use ${LAHORE_DEFAULT_DB_PORT}.`
    );
    err.code = 'QMS_LAHORE_FORBIDDEN_DB_PORT';
    throw err;
  }
  if (port === PESHAWAR_DEFAULT_DB_PORT) {
    const err = new Error(
      `QMS_LAHORE_DEV isolation: refusing PostgreSQL port ${PESHAWAR_DEFAULT_DB_PORT} (Peshawar). Use ${LAHORE_DEFAULT_DB_PORT}.`
    );
    err.code = 'QMS_LAHORE_FORBIDDEN_DB_PORT';
    throw err;
  }
  if (!database) {
    const err = new Error('QMS_LAHORE_DEV=1 requires LOCAL_PG_DATABASE (isolated database name).');
    err.code = 'QMS_LAHORE_MISSING_DB_NAME';
    throw err;
  }
  const dbLower = database.toLowerCase();
  if (dbLower === BRANCH1_DB_NAME) {
    const err = new Error(
      `QMS_LAHORE_DEV isolation: refusing database "${BRANCH1_DB_NAME}" (Branch 1). Use "${LAHORE_DB_NAME}".`
    );
    err.code = 'QMS_LAHORE_FORBIDDEN_DB_NAME';
    throw err;
  }
  if (dbLower === PESHAWAR_DB_NAME.toLowerCase() || dbLower.includes('peshawar')) {
    const err = new Error(
      `QMS_LAHORE_DEV isolation: refusing Peshawar database "${database}". Use "${LAHORE_DB_NAME}".`
    );
    err.code = 'QMS_LAHORE_FORBIDDEN_DB_NAME';
    throw err;
  }
  if (credentialsPath) {
    assertNotForeignBranchPath(credentialsPath, 'database credentials path', env);
  }
  if (host && host !== '127.0.0.1' && host !== 'localhost') {
    const err = new Error(`QMS_LAHORE_DEV isolation: refusing non-loopback DB host "${host}".`);
    err.code = 'QMS_LAHORE_FORBIDDEN_DB_HOST';
    throw err;
  }
  return config;
}

function assertSafePeshawarHttpPort(port, env = process.env) {
  if (!isPeshawarDev(env)) return Number(port);
  const n = Number(port);
  if (!n || Number.isNaN(n)) {
    const err = new Error('QMS_PESHAWAR_DEV=1 requires an explicit PORT (default isolated port 5100).');
    err.code = 'QMS_PESHAWAR_MISSING_HTTP_PORT';
    throw err;
  }
  if (n === BRANCH1_HTTP_PORT) {
    const err = new Error(
      `QMS_PESHAWAR_DEV isolation: refusing HTTP port ${BRANCH1_HTTP_PORT} (Branch 1). Use isolated port ${PESHAWAR_DEFAULT_HTTP_PORT}.`
    );
    err.code = 'QMS_PESHAWAR_FORBIDDEN_HTTP_PORT';
    throw err;
  }
  return n;
}

/**
 * HTTP port the running Lahore installation must use.
 * Packaged Lahore used to keep 5000 from the shared Electron userData file
 * (the other branch) and then open http://127.0.0.1:5000 while Express
 * listened on 5200. A saved Lahore port other than 5000/5100 is preserved.
 * Lahore development still goes through assertSafeLahoreHttpPort.
 */
function resolveLahoreInstallationHttpPort(port, env = process.env) {
  if (isPeshawarDev(env)) {
    const peshawarPort = Number(port);
    return Number.isFinite(peshawarPort) && peshawarPort > 0
      ? peshawarPort
      : PESHAWAR_DEFAULT_HTTP_PORT;
  }
  if (isLahoreDev(env)) return assertSafeLahoreHttpPort(port, env);
  if (!isLahoreProduct(env)) {
    const otherPort = Number(port);
    return Number.isFinite(otherPort) && otherPort > 0 ? otherPort : BRANCH1_HTTP_PORT;
  }
  const n = Number(port);
  if (!Number.isFinite(n) || n <= 0 || n === BRANCH1_HTTP_PORT || n === PESHAWAR_DEFAULT_HTTP_PORT) {
    return LAHORE_DEFAULT_HTTP_PORT;
  }
  return n;
}

function assertSafeLahoreHttpPort(port, env = process.env) {
  if (!isLahoreDev(env)) return Number(port);
  const n = Number(port);
  if (!n || Number.isNaN(n)) {
    const err = new Error('QMS_LAHORE_DEV=1 requires an explicit PORT (default isolated port 5200).');
    err.code = 'QMS_LAHORE_MISSING_HTTP_PORT';
    throw err;
  }
  if (n === BRANCH1_HTTP_PORT) {
    const err = new Error(
      `QMS_LAHORE_DEV isolation: refusing HTTP port ${BRANCH1_HTTP_PORT} (Branch 1). Use ${LAHORE_DEFAULT_HTTP_PORT}.`
    );
    err.code = 'QMS_LAHORE_FORBIDDEN_HTTP_PORT';
    throw err;
  }
  if (n === PESHAWAR_DEFAULT_HTTP_PORT) {
    const err = new Error(
      `QMS_LAHORE_DEV isolation: refusing HTTP port ${PESHAWAR_DEFAULT_HTTP_PORT} (Peshawar). Use ${LAHORE_DEFAULT_HTTP_PORT}.`
    );
    err.code = 'QMS_LAHORE_FORBIDDEN_HTTP_PORT';
    throw err;
  }
  return n;
}

function resolveIsolatedAwareDatabasePort(options = {}) {
  const env = options.env || process.env;
  if (isLahoreDev(env)) {
    const fromEnv = env.LOCAL_PG_PORT;
    const fromOpt = options.port;
    const raw = fromEnv !== undefined && fromEnv !== null && fromEnv !== ''
      ? fromEnv
      : fromOpt;
    const parsed = parseInt(raw, 10);
    if (!parsed || Number.isNaN(parsed)) {
      const err = new Error(
        'QMS_LAHORE_DEV=1 requires LOCAL_PG_PORT. Refusing fallback to Branch 1/Peshawar ports or ProgramData credentials.'
      );
      err.code = 'QMS_LAHORE_MISSING_DB_PORT';
      throw err;
    }
    assertSafeLahoreDbConfig({
      port: parsed,
      database: env.LOCAL_PG_DATABASE || LAHORE_DB_NAME,
      host: env.LOCAL_PG_HOST || '127.0.0.1',
    }, env);
    return parsed;
  }
  if (isPeshawarDev(env)) {
    const fromEnv = env.LOCAL_PG_PORT;
    const fromOpt = options.port;
    const raw = fromEnv !== undefined && fromEnv !== null && fromEnv !== ''
      ? fromEnv
      : fromOpt;
    const parsed = parseInt(raw, 10);
    if (!parsed || Number.isNaN(parsed)) {
      const err = new Error(
        'QMS_PESHAWAR_DEV=1 requires LOCAL_PG_PORT. Refusing fallback to Branch 1 port 5433 or ProgramData credentials.'
      );
      err.code = 'QMS_PESHAWAR_MISSING_DB_PORT';
      throw err;
    }
    assertSafePeshawarDbConfig({
      port: parsed,
      database: env.LOCAL_PG_DATABASE || PESHAWAR_DB_NAME,
      host: env.LOCAL_PG_HOST || '127.0.0.1',
    }, env);
    return parsed;
  }

  const { resolveDatabasePort } = require('./databasePort');
  return resolveDatabasePort(options);
}

function getQmsDevDefaults() {
  return {
    ...getLahoreDefaults(),
    runtimeDirName: QMS_DEV_DIR_NAME,
    legacyRuntimeDirName: QMS_DEV_LEGACY_DIR_NAME,
    envLabel: 'QMS-Dev',
  };
}

module.exports = {
  // Installation identity (Fresh Isolated Environment); see qmsInstance.js.
  isIsolatedInstanceActive: (env = process.env) => qmsInstance.isIsolatedInstanceActive(env),
  resolveActiveInstance: (env = process.env) => qmsInstance.resolveActiveInstance(env),
  isPeshawarDev,
  isQmsDev,
  isLahoreDev,
  isIsolatedBranchDev,
  isUniversalProduct,
  isExplicitLegacyLahoreProduct,
  isLahoreProduct,
  applyUniversalProductDefaults,
  applyLahoreProductDefaults,
  readPackageBranchKey,
  getBranch1ProgramDataDir,
  getUniversalProgramDataDir,
  getDefaultUniversalProgramDataDir,
  getUniversalPgServiceName,
  getUniversalBackendTaskName,
  getLegacyLahoreProgramDataDir,
  getLahoreProgramDataDir,
  getMachineProgramDataDir,
  getQmsDataDir,
  joinQmsDataDir,
  ensureQmsDataDir,
  isForbiddenBranch1Path,
  isForbiddenPeshawarRuntimePath,
  assertNotBranch1Path,
  assertNotForeignBranchPath,
  assertSafePeshawarDbConfig,
  assertSafeLahoreDbConfig,
  assertSafePeshawarHttpPort,
  assertSafeLahoreHttpPort,
  resolveUniversalInstallationHttpPort: resolveLahoreInstallationHttpPort,
  resolveLahoreInstallationHttpPort,
  resolveIsolatedAwareDatabasePort,
  getPeshawarDefaults,
  getUniversalDefaults,
  getLahoreDefaults,
  getQmsDevDefaults,
  BRANCH1_DIR_NAME,
  BRANCH1_DB_NAME,
  BRANCH1_HTTP_PORT,
  BRANCH1_DB_PORT,
  PESHAWAR_DEFAULT_HTTP_PORT,
  PESHAWAR_DEFAULT_DB_PORT,
  PESHAWAR_DB_NAME,
  PESHAWAR_DB_USER,
  UNIVERSAL_DIR_NAME,
  UNIVERSAL_DEFAULT_HTTP_PORT,
  UNIVERSAL_DEFAULT_DB_PORT,
  UNIVERSAL_BRANCH_KEY,
  UNIVERSAL_BRANCH_KEY_DEV,
  UNIVERSAL_PG_SERVICE,
  UNIVERSAL_BACKEND_TASK,
  LAHORE_DIR_NAME,
  LAHORE_DEFAULT_HTTP_PORT,
  LAHORE_DEFAULT_DB_PORT,
  LAHORE_DB_NAME,
  LAHORE_DB_USER,
  LAHORE_BRANCH_KEY,
  LAHORE_BRANCH_KEY_DEV,
  QMS_DEV_DIR_NAME,
  QMS_DEV_LEGACY_DIR_NAME,
  QMS_DEV_DEFAULT_HTTP_PORT,
  QMS_DEV_DEFAULT_DB_PORT,
};
