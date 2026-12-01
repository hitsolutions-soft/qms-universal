const fs = require('fs');
const path = require('path');
const { readJsonObject } = require('./readJsonFile');
const {
  isPeshawarDev,
  isLahoreDev,
  isLahoreProduct,
  assertSafePeshawarDbConfig,
  assertSafeLahoreDbConfig,
  PESHAWAR_DB_NAME,
  LAHORE_DB_NAME,
  LAHORE_DIR_NAME,
  LAHORE_DEFAULT_DB_PORT,
} = require('./qmsRuntimePaths');

const DEFAULT_DB_PORT = 5433;

/**
 * Resolves the local database port from a single authoritative priority sequence:
 * Priority:
 * 1. env LOCAL_PG_PORT
 * 2. creds.port from branch ProgramData credentials.json
 * 3. databasePort from qms-runtime.json
 * 4. 5433 as the last resort (Branch 1 only)
 *
 * IBCC Peshawar development (QMS_PESHAWAR_DEV=1):
 *   LOCAL_PG_PORT only. Never reads Branch 1 ProgramData. Never falls back to 5433.
 * IBCC Lahore development (QMS_LAHORE_DEV=1):
 *   LOCAL_PG_PORT only. Never reads Branch 1/Peshawar paths. Never falls back to 5433/5434.
 *
 * @param {Object} [options]
 * @param {Object} [options.env] - Optional environment dictionary override
 * @param {string|null} [options.credentialsPath] - Optional credentials.json path override (null to skip)
 * @param {string|null} [options.runtimePath] - Optional qms-runtime.json path override (null to skip)
 * @returns {number}
 */
function resolveDatabasePort(options = {}) {
  const envSource = options.env !== undefined ? options.env : process.env;

  // Lahore isolated development: fail closed — env port only
  if (isLahoreDev(envSource)) {
    if (envSource && envSource.LOCAL_PG_PORT !== undefined && envSource.LOCAL_PG_PORT !== null && envSource.LOCAL_PG_PORT !== '') {
      const parsed = parseInt(envSource.LOCAL_PG_PORT, 10);
      if (!isNaN(parsed) && parsed > 0) {
        assertSafeLahoreDbConfig({
          port: parsed,
          database: envSource.LOCAL_PG_DATABASE || LAHORE_DB_NAME,
          host: envSource.LOCAL_PG_HOST || '127.0.0.1',
        }, envSource);
        return parsed;
      }
    }
    const err = new Error(
      'QMS_LAHORE_DEV=1 requires LOCAL_PG_PORT. Refusing fallback to Branch 1/Peshawar ports or ProgramData credentials.'
    );
    err.code = 'QMS_LAHORE_MISSING_DB_PORT';
    throw err;
  }

  // Peshawar isolated development: fail closed — env port only
  if (isPeshawarDev(envSource)) {
    if (envSource && envSource.LOCAL_PG_PORT !== undefined && envSource.LOCAL_PG_PORT !== null && envSource.LOCAL_PG_PORT !== '') {
      const parsed = parseInt(envSource.LOCAL_PG_PORT, 10);
      if (!isNaN(parsed) && parsed > 0) {
        assertSafePeshawarDbConfig({
          port: parsed,
          database: envSource.LOCAL_PG_DATABASE || PESHAWAR_DB_NAME,
          host: envSource.LOCAL_PG_HOST || '127.0.0.1',
        }, envSource);
        return parsed;
      }
    }
    const err = new Error(
      'QMS_PESHAWAR_DEV=1 requires LOCAL_PG_PORT. Refusing fallback to Branch 1 port 5433 or ProgramData credentials.'
    );
    err.code = 'QMS_PESHAWAR_MISSING_DB_PORT';
    throw err;
  }

  // 1. env LOCAL_PG_PORT
  if (envSource && envSource.LOCAL_PG_PORT !== undefined && envSource.LOCAL_PG_PORT !== null && envSource.LOCAL_PG_PORT !== '') {
    const parsed = parseInt(envSource.LOCAL_PG_PORT, 10);
    if (!isNaN(parsed) && parsed > 0) {
      return parsed;
    }
  }

  // 2. creds.port from branch ProgramData credentials.json
  const resolvedProgramData = (envSource && envSource.ALLUSERSPROFILE) || process.env.ALLUSERSPROFILE || 'C:\\ProgramData';
  const programDataAppDir = isLahoreProduct(envSource) ? LAHORE_DIR_NAME : 'HospitalQMS';
  const credsPath = options.credentialsPath !== undefined
    ? options.credentialsPath
    : path.join(resolvedProgramData, programDataAppDir, 'credentials.json');

  if (credsPath) {
    try {
      if (fs.existsSync(credsPath)) {
        const creds = readJsonObject(credsPath);
        if (creds && creds.port !== undefined && creds.port !== null && creds.port !== '') {
          const parsed = parseInt(creds.port, 10);
          if (!isNaN(parsed) && parsed > 0) {
            return parsed;
          }
        }
      }
    } catch (_) {}
  }

  // 3. databasePort from qms-runtime.json
  const runtimePath = options.runtimePath !== undefined
    ? options.runtimePath
    : path.join(resolvedProgramData, programDataAppDir, 'qms-runtime.json');

  if (runtimePath) {
    try {
      if (fs.existsSync(runtimePath)) {
        const rt = readJsonObject(runtimePath);
        if (rt && rt.databasePort !== undefined && rt.databasePort !== null && rt.databasePort !== '') {
          const parsed = parseInt(rt.databasePort, 10);
          if (!isNaN(parsed) && parsed > 0) {
            return parsed;
          }
        }
      }
    } catch (_) {}
  }

  // 4. Lahore product never falls back onto Branch 1 port 5433.
  if (isLahoreProduct(envSource) && !isPeshawarDev(envSource)) {
    return LAHORE_DEFAULT_DB_PORT;
  }
  return DEFAULT_DB_PORT;
}

module.exports = {
  resolveDatabasePort,
  DEFAULT_DB_PORT,
};
