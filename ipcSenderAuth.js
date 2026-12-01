'use strict';

/**
 * Pure IPC sender origin helpers for HitzQMS Electron.
 * Used by main.js and automated tests (no Electron dependency).
 *
 * Trusted file:// pages include:
 *  - <appRoot>/db-error.html  (connection wizard)
 *  - <appRoot>/frontend/build/** (packaged React UI when loaded from disk)
 *
 * External http(s) origins remain restricted to localhost/dev ports,
 * configured Main Server URL, or this machine's LAN IPs on the active port.
 */

const path = require('path');
const { pathToFileURL } = require('url');

function resolveFileUrlToFsPath(frameUrl) {
  if (!frameUrl || typeof frameUrl !== 'string') return null;
  let parsed;
  try {
    parsed = new URL(frameUrl);
  } catch (_) {
    return null;
  }
  if (parsed.protocol !== 'file:') return null;

  let parsedPath = decodeURIComponent(parsed.pathname || '');
  // Chromium on Windows: file:///C:/foo → pathname "/C:/foo"
  if (process.platform === 'win32') {
    if (/^\/[A-Za-z]:/.test(parsedPath)) {
      parsedPath = parsedPath.slice(1);
    }
    parsedPath = parsedPath.replace(/\//g, '\\');
  }
  try {
    return path.normalize(parsedPath);
  } catch (_) {
    return null;
  }
}

function isPathInsideDir(candidatePath, dirPath) {
  if (!candidatePath || !dirPath) return false;
  const resolvedCandidate = path.resolve(candidatePath);
  const resolvedDir = path.resolve(dirPath);
  if (resolvedCandidate === resolvedDir) return true;
  const rel = path.relative(resolvedDir, resolvedCandidate);
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * Whether a file:// URL is a trusted packaged application page.
 * @param {string} frameUrl
 * @param {string} appRoot Absolute path to Electron app root (directory containing main.js / db-error.html)
 */
function isTrustedAppFileUrl(frameUrl, appRoot) {
  const filePath = resolveFileUrlToFsPath(frameUrl);
  if (!filePath || !appRoot) {
    return { allowed: false, reason: 'invalid_file_url', filePath: null };
  }
  const root = path.resolve(appRoot);
  const buildDir = path.join(root, 'frontend', 'build');

  if (!isPathInsideDir(filePath, root)) {
    return { allowed: false, reason: 'file_outside_app_root', filePath };
  }

  const rel = path.relative(root, path.resolve(filePath)).replace(/\\/g, '/').toLowerCase();
  if (rel === 'db-error.html') {
    return { allowed: true, reason: 'trusted_connection_wizard', filePath, relativePath: rel };
  }
  if (rel.startsWith('frontend/build/') || isPathInsideDir(filePath, buildDir)) {
    return { allowed: true, reason: 'trusted_frontend_build', filePath, relativePath: rel };
  }

  return { allowed: false, reason: 'unlisted_app_file', filePath, relativePath: rel };
}

/**
 * @param {string} frameUrl
 * @param {object} config loadAppConfig() result
 * @param {object} options
 * @param {string} options.appRoot
 * @param {function} [options.getLocalIps] () => string[]
 * @param {object} [options.env] process.env-like
 */
function isAllowedAppOrigin(frameUrl, config, options = {}) {
  const detail = evaluateAppOrigin(frameUrl, config, options);
  return detail.allowed;
}

function evaluateAppOrigin(frameUrl, config, options = {}) {
  const appRoot = options.appRoot || process.cwd();
  const env = options.env || process.env || {};
  const getLocalIps = typeof options.getLocalIps === 'function'
    ? options.getLocalIps
    : () => [];

  if (!frameUrl || typeof frameUrl !== 'string') {
    return { allowed: false, reason: 'empty_url', frameUrl: frameUrl || '' };
  }

  let parsed;
  try {
    parsed = new URL(frameUrl);
  } catch (_) {
    return { allowed: false, reason: 'unparseable_url', frameUrl };
  }

  // Trusted packaged / local HTML (connection wizard + offline build)
  if (parsed.protocol === 'file:') {
    const fileCheck = isTrustedAppFileUrl(frameUrl, appRoot);
    return {
      allowed: fileCheck.allowed,
      reason: fileCheck.reason,
      frameUrl,
      protocol: 'file:',
      filePath: fileCheck.filePath || null,
      relativePath: fileCheck.relativePath || null
    };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { allowed: false, reason: 'unsupported_protocol', frameUrl, protocol: parsed.protocol };
  }

  const localhostOrigins = new Set([
    'http://localhost:3000',
    'http://localhost:5000',
    'http://127.0.0.1:5000',
    'http://localhost:5001',
    'http://127.0.0.1:5001',
    'http://localhost:5100',
    'http://127.0.0.1:5100',
    'http://localhost:5200',
    'http://127.0.0.1:5200'
  ]);
  if (config && config.serverPort) {
    localhostOrigins.add(`http://localhost:${config.serverPort}`);
    localhostOrigins.add(`http://127.0.0.1:${config.serverPort}`);
  }
  if (env.PORT) {
    localhostOrigins.add(`http://localhost:${env.PORT}`);
    localhostOrigins.add(`http://127.0.0.1:${env.PORT}`);
  }
  if (localhostOrigins.has(parsed.origin)) {
    return { allowed: true, reason: 'localhost_dev_origin', frameUrl, origin: parsed.origin };
  }

  if (config && config.serverUrl) {
    try {
      const confParsed = new URL(config.serverUrl);
      if (parsed.origin === confParsed.origin) {
        return { allowed: true, reason: 'configured_server_url', frameUrl, origin: parsed.origin };
      }
    } catch (_) {}
  }

  if (config && config.serverHost) {
    const sPort = config.serverPort || 5000;
    if (parsed.origin === `http://${config.serverHost}:${sPort}`) {
      return { allowed: true, reason: 'configured_server_host', frameUrl, origin: parsed.origin };
    }
  }

  const portToCheck = String((config && config.serverPort) || env.PORT || 5000);
  if (parsed.port === portToCheck || (parsed.port === '' && portToCheck === '80')) {
    const localIps = getLocalIps() || [];
    if (localIps.includes(parsed.hostname)) {
      return { allowed: true, reason: 'local_lan_ip', frameUrl, origin: parsed.origin };
    }
  }

  return {
    allowed: false,
    reason: 'unauthorized_origin',
    frameUrl,
    origin: parsed.origin,
    protocol: parsed.protocol
  };
}

/** Build a file:// URL for tests / diagnostics (no secrets). */
function fileUrlForAppFile(appRoot, relativeFile) {
  return pathToFileURL(path.join(appRoot, relativeFile)).href;
}

module.exports = {
  resolveFileUrlToFsPath,
  isPathInsideDir,
  isTrustedAppFileUrl,
  isAllowedAppOrigin,
  evaluateAppOrigin,
  fileUrlForAppFile
};
