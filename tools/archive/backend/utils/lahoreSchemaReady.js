'use strict';

/**
 * Authoritative Lahore cloud schema-ready lifecycle.
 * Stamp QMS_CLOUD_SCHEMA_READY only after live validation against Supabase.
 * Always On, /sync/status, configure, and the launcher must share this rule:
 *   ready  <=>  process.env.QMS_CLOUD_SCHEMA_READY === '1'
 * Never invent readiness. Never log secrets.
 */

const fs = require('fs');
const path = require('path');
const { validateLahoreCloudDestination } = require('./lahoreCloudValidate');

function resolveEnvPaths() {
  const paths = [];
  try {
    const p = require('../config/resolveEnvPath').resolveQmsEnvPath();
    if (p) paths.push(p);
  } catch (_) {}
  if (process.env.QMS_RUNTIME_ROOT) {
    const appEnv = path.join(process.env.QMS_RUNTIME_ROOT, '.env');
    const sbEnv = path.join(process.env.QMS_RUNTIME_ROOT, 'supabase.env');
    if (!paths.includes(appEnv)) paths.push(appEnv);
    paths.push(sbEnv);
  }
  return paths;
}

function writeEnvKey(filePath, key, value) {
  if (!filePath) return;
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) return;
  // Allow creating supabase.env only if example or app env exists beside it
  if (!fs.existsSync(filePath) && !filePath.endsWith(`${path.sep}.env`)) {
    // still create supabase.env when runtime root exists
  }
  let text = fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8') : '';
  const line = `${key}=${value}`;
  const re = new RegExp(`^${key}=.*$`, 'm');
  if (re.test(text)) text = text.replace(re, line);
  else text = `${text.replace(/\s*$/, '')}\n${line}\n`;
  fs.writeFileSync(filePath, text, 'utf8');
}

function isSchemaReadyStamp() {
  return process.env.QMS_CLOUD_SCHEMA_READY === '1';
}

function persistSchemaReadyStamp(ready) {
  const value = ready ? '1' : '0';
  process.env.QMS_CLOUD_SCHEMA_READY = value;
  for (const p of resolveEnvPaths()) {
    try {
      writeEnvKey(p, 'QMS_CLOUD_SCHEMA_READY', value);
    } catch (_) {}
  }
  return value;
}

/**
 * Ensure schema readiness using a live probe when the stamp is missing/false,
 * or when forceRefresh is set. Persists the stamp on success/failure.
 */
async function ensureLahoreSchemaValidated(options = {}) {
  const forceRefresh = Boolean(options.forceRefresh);
  if (isSchemaReadyStamp() && !forceRefresh) {
    return {
      schemaReady: true,
      readyForSync: true,
      connectionOk: true,
      missingTables: [],
      stamped: true,
      validatedNow: false,
    };
  }

  const supabaseUrl = (process.env.SUPABASE_URL || '').trim();
  const supabaseServiceRoleKey = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  const supabaseAnonKey = (process.env.SUPABASE_ANON_KEY || '').trim();

  if (!supabaseUrl || supabaseUrl === 'local' || supabaseUrl === 'mock' || !supabaseServiceRoleKey) {
    persistSchemaReadyStamp(false);
    return {
      schemaReady: false,
      readyForSync: false,
      connectionOk: false,
      missingTables: [],
      stamped: true,
      validatedNow: true,
      error: 'Cloud credentials are not provisioned',
    };
  }

  let validation;
  try {
    validation = await validateLahoreCloudDestination({
      supabaseUrl,
      supabaseServiceRoleKey,
      supabaseAnonKey,
    });
  } catch (e) {
    persistSchemaReadyStamp(false);
    return {
      schemaReady: false,
      readyForSync: false,
      connectionOk: false,
      missingTables: [],
      stamped: true,
      validatedNow: true,
      error: e.message,
      code: e.code,
    };
  }

  persistSchemaReadyStamp(Boolean(validation.schemaReady && validation.connectionOk));

  return {
    ...validation,
    schemaReady: Boolean(validation.schemaReady && validation.connectionOk),
    readyForSync: Boolean(validation.schemaReady && validation.connectionOk),
    stamped: true,
    validatedNow: true,
  };
}

module.exports = {
  isSchemaReadyStamp,
  persistSchemaReadyStamp,
  ensureLahoreSchemaValidated,
};
