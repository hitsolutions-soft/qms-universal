'use strict';

/**
 * Single authoritative resolver for the QMS .env file location.
 * Lahore product → ProgramData\HospitalQMS-IBCC-Lahore\.env (or QMS_RUNTIME_ROOT\.env in isolated dev).
 * Never falls back to Branch 1 / Peshawar paths for Lahore.
 */

const fs = require('fs');
const path = require('path');
const {
  isLahoreDev,
  isPeshawarDev,
  isLahoreProduct,
  getLahoreProgramDataDir,
  getBranch1ProgramDataDir,
} = require('./qmsRuntimePaths');

function resolveQmsEnvPath(env = process.env) {
  if (isLahoreDev(env) || isPeshawarDev(env)) {
    if (!env.QMS_RUNTIME_ROOT) {
      const err = new Error('Isolated branch mode requires QMS_RUNTIME_ROOT for .env resolution.');
      err.code = 'QMS_MISSING_RUNTIME_ROOT';
      throw err;
    }
    return path.join(env.QMS_RUNTIME_ROOT, '.env');
  }
  if (isLahoreProduct(env)) {
    return path.join(getLahoreProgramDataDir(env), '.env');
  }
  const programDataEnv = path.join(getBranch1ProgramDataDir(env), '.env');
  const backendEnv = path.join(__dirname, '..', '.env');
  if (fs.existsSync(backendEnv) && env.NODE_ENV !== 'production') {
    return backendEnv;
  }
  return programDataEnv;
}

function ensureEnvDir(envPath) {
  const dir = path.dirname(envPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return dir;
}

module.exports = {
  resolveQmsEnvPath,
  ensureEnvDir,
};
