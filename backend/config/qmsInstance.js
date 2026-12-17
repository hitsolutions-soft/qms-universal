'use strict';

/**
 * HitzQMS installation identity (Fresh Isolated Environment support).
 *
 * A normal HitzQMS Main Server keeps its data in C:\ProgramData\HitzQMS and uses the
 * HitzQMS-PostgreSQL service and the HitzQMS-Backend task ("default" identity).
 *
 * "Fresh Isolated Environment" installs a brand-new identity next to it:
 *   data      C:\ProgramData\HitzQMS-Instances\<instanceId>\
 *   database  HitzQMS-PostgreSQL-<instanceId>  (own cluster, own port, own password)
 *   backend   HitzQMS-Backend-<instanceId>     (own HTTP port)
 *   UI data   %APPDATA%\HitzQMS-Instances\<instanceId>
 * The installer records the active identity in
 *   C:\ProgramData\HitzQMS-Instances\active-instance.txt   (one line: the instanceId)
 * only after the new instance passed its health gate. Nothing is written to, read
 * from, or deleted in the previous installation's directory.
 *
 * Resolution order:
 *   1. QMS_INSTANCE_ID env ("default" or a valid id). The backend task always sets it,
 *      so a backend can never drift onto another installation's data.
 *   2. active-instance.txt pointer.
 *   3. No pointer: the default identity (unchanged behaviour for existing installs).
 *
 * Fail closed: a pointer that is unreadable, malformed or names a missing directory
 * resolves to a non-existent isolated directory, so the app reports "not provisioned"
 * instead of silently opening the previous installation's database.
 */

const fs = require('fs');
const path = require('path');

const INSTANCES_DIR_NAME = 'HitzQMS-Instances';
const ACTIVE_POINTER_FILE = 'active-instance.txt';
const INSTANCE_ID_PATTERN = /^iso-[0-9]{8}-[0-9a-f]{6,12}$/;
const DEFAULT_INSTANCE_ID = 'default';
const INVALID_POINTER_DIR_NAME = '_invalid-active-instance';
const PG_SERVICE_BASE = 'HitzQMS-PostgreSQL';
const BACKEND_TASK_BASE = 'HitzQMS-Backend';

// Isolated instances never share the default ranges (HTTP 5200-5215, DB 5435-5445),
// so a leftover listener from a previous installation can never answer for them.
const ISOLATED_HTTP_PORT_RANGE = Object.freeze({ start: 5220, end: 5299 });
const ISOLATED_DB_PORT_RANGE = Object.freeze({ start: 5450, end: 5499 });

function getProgramDataRoot(env = process.env) {
  return env.ALLUSERSPROFILE || env.PROGRAMDATA || 'C:\\ProgramData';
}

function getInstancesRoot(env = process.env) {
  return path.join(getProgramDataRoot(env), INSTANCES_DIR_NAME);
}

function getActivePointerPath(env = process.env) {
  return path.join(getInstancesRoot(env), ACTIVE_POINTER_FILE);
}

function isValidInstanceId(id) {
  return typeof id === 'string' && INSTANCE_ID_PATTERN.test(id);
}

function getInstanceDir(instanceId, env = process.env) {
  if (!isValidInstanceId(instanceId)) {
    const err = new Error(`Invalid HitzQMS instance id "${instanceId}".`);
    err.code = 'QMS_INSTANCE_INVALID_ID';
    throw err;
  }
  return path.join(getInstancesRoot(env), instanceId);
}

function getPgServiceNameForInstance(instanceId) {
  return isValidInstanceId(instanceId) ? `${PG_SERVICE_BASE}-${instanceId}` : PG_SERVICE_BASE;
}

function getBackendTaskNameForInstance(instanceId) {
  return isValidInstanceId(instanceId) ? `${BACKEND_TASK_BASE}-${instanceId}` : BACKEND_TASK_BASE;
}

function describeDefault(source) {
  return {
    isolated: false,
    valid: true,
    instanceId: DEFAULT_INSTANCE_ID,
    source,
    programDataDir: null,
    pgServiceName: PG_SERVICE_BASE,
    backendTaskName: BACKEND_TASK_BASE,
    error: null,
  };
}

function describeIsolated(instanceId, source, env) {
  return {
    isolated: true,
    valid: true,
    instanceId,
    source,
    programDataDir: getInstanceDir(instanceId, env),
    pgServiceName: getPgServiceNameForInstance(instanceId),
    backendTaskName: getBackendTaskNameForInstance(instanceId),
    error: null,
  };
}

function describeInvalid(source, error, env) {
  return {
    isolated: true,
    valid: false,
    instanceId: null,
    source,
    // Deliberately a directory that is never created: every lookup fails closed.
    programDataDir: path.join(getInstancesRoot(env), INVALID_POINTER_DIR_NAME),
    pgServiceName: `${PG_SERVICE_BASE}-unresolved`,
    backendTaskName: `${BACKEND_TASK_BASE}-unresolved`,
    error,
  };
}

let pointerCache = null;

function readPointerFile(env) {
  const pointerPath = getActivePointerPath(env);
  let stat;
  try {
    stat = fs.statSync(pointerPath);
  } catch (err) {
    if (err && err.code === 'ENOENT') return { exists: false };
    return { exists: true, error: `cannot read ${pointerPath} (${err.code || err.message})` };
  }
  const key = `${pointerPath}|${stat.mtimeMs}|${stat.size}`;
  if (pointerCache && pointerCache.key === key) return pointerCache.value;
  let value;
  try {
    const raw = fs.readFileSync(pointerPath, 'utf8').replace(/^\uFEFF/, '').trim();
    value = { exists: true, raw };
  } catch (err) {
    value = { exists: true, error: `cannot read ${pointerPath} (${err.code || err.message})` };
  }
  pointerCache = { key, value };
  return value;
}

/**
 * Resolve which installation identity this process belongs to.
 * Never throws.
 */
function resolveActiveInstance(env = process.env) {
  const explicit = String(env.QMS_INSTANCE_ID || '').trim();
  if (explicit) {
    if (explicit.toLowerCase() === DEFAULT_INSTANCE_ID) return describeDefault('env');
    if (!isValidInstanceId(explicit)) {
      return describeInvalid('env', `QMS_INSTANCE_ID "${explicit}" is not a valid HitzQMS instance id.`, env);
    }
    return describeIsolated(explicit, 'env', env);
  }

  const pointer = readPointerFile(env);
  if (!pointer.exists) return describeDefault('none');
  if (pointer.error) return describeInvalid('pointer', pointer.error, env);
  const id = String(pointer.raw || '').split(/\r?\n/)[0].trim();
  if (!isValidInstanceId(id)) {
    return describeInvalid('pointer', `${getActivePointerPath(env)} does not contain a valid instance id.`, env);
  }
  const described = describeIsolated(id, 'pointer', env);
  if (!fs.existsSync(described.programDataDir)) {
    return describeInvalid('pointer', `Active HitzQMS instance directory ${described.programDataDir} is missing.`, env);
  }
  return described;
}

function isIsolatedInstanceActive(env = process.env) {
  return resolveActiveInstance(env).isolated;
}

/**
 * Electron userData directory for the active identity, or null for the default one.
 * Kept outside %APPDATA%\HitzQMS so the previous installation's profile is never touched.
 */
function getInstanceUserDataDir(appDataDir, env = process.env) {
  const inst = resolveActiveInstance(env);
  if (!inst.isolated) return null;
  const name = inst.valid ? inst.instanceId : INVALID_POINTER_DIR_NAME;
  return path.join(appDataDir, INSTANCES_DIR_NAME, name);
}

function _resetInstanceCacheForTests() {
  pointerCache = null;
}

module.exports = {
  INSTANCES_DIR_NAME,
  ACTIVE_POINTER_FILE,
  INSTANCE_ID_PATTERN,
  DEFAULT_INSTANCE_ID,
  ISOLATED_HTTP_PORT_RANGE,
  ISOLATED_DB_PORT_RANGE,
  PG_SERVICE_BASE,
  BACKEND_TASK_BASE,
  getProgramDataRoot,
  getInstancesRoot,
  getActivePointerPath,
  isValidInstanceId,
  getInstanceDir,
  getPgServiceNameForInstance,
  getBackendTaskNameForInstance,
  resolveActiveInstance,
  isIsolatedInstanceActive,
  getInstanceUserDataDir,
  _resetInstanceCacheForTests,
};
