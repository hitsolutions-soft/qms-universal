'use strict';

/**
 * Local/LAN CORS policy for the HitzQMS backend.
 *
 * The HTTP API authenticates with Authorization / x-access-token headers and sets no
 * cookies, so it never needs credentialed CORS. It therefore never sends
 * Access-Control-Allow-Credentials: an allowed origin (including the "null" origin of the
 * Electron file:// db-error page) may read responses, but a browser will not attach
 * cookies or HTTP auth for it. Reflecting "null" together with Allow-Credentials would let
 * any sandboxed iframe on any website make credentialed requests (CodeQL
 * js/cors-misconfiguration-for-credentials).
 *
 * Socket.IO is configured with credentials, so its origin check refuses "null" and
 * file:// origins; no file:// page opens a socket.
 */

const CORS_ALLOW_METHODS = 'GET,POST,PUT,PATCH,DELETE,OPTIONS';
const CORS_ALLOW_HEADERS = 'Content-Type,Authorization,X-Requested-With,x-access-token,x-auth-token,X-Request-Timestamp,X-Setup-Token';

function createCorsPolicy({ allowedHosts = [], extraAllowedOrigins = [] } = {}) {
  const hostSet = new Set(allowedHosts.filter(Boolean).map((h) => String(h).toLowerCase()));
  const extraOrigins = new Set(extraAllowedOrigins.filter(Boolean).map((o) => String(o).trim()));

  function isPrivateOrLocalHostname(rawHost) {
    if (!rawHost || typeof rawHost !== 'string') return false;
    const host = rawHost.trim().toLowerCase().replace(/^\[|\]$/g, '');
    if (host === 'localhost' || host === '127.0.0.1' || host === '::1') return true;
    if (hostSet.has(host)) return true;
    if (/^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)) return true;
    if (/^192\.168\.\d{1,3}\.\d{1,3}$/.test(host)) return true;
    const m172 = host.match(/^172\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/);
    if (m172) {
      const oct = Number(m172[1]);
      if (oct >= 16 && oct <= 31) return true;
    }
    if (/^169\.254\.\d{1,3}\.\d{1,3}$/.test(host)) return true;
    if (host.endsWith('.local') || host.endsWith('.lan')) return true;
    return false;
  }

  function isOpaqueOrigin(origin) {
    const trimmed = String(origin).trim();
    return trimmed === 'null' || trimmed.startsWith('file://');
  }

  /** Origins that may read HTTP API responses (no credentials are ever granted). */
  function isAllowedCorsOrigin(origin, reqHostHeader = '') {
    if (!origin) return true; // Non-browser / same-origin requests without Origin header
    const trimmed = String(origin).trim();
    if (isOpaqueOrigin(trimmed)) return true; // Electron file:// renderer (db-error.html health checks)
    if (extraOrigins.has(trimmed)) return true;
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
      if (reqHostHeader) {
        const reqHostOnly = String(reqHostHeader).split(':')[0].toLowerCase();
        if (reqHostOnly && parsed.hostname.toLowerCase() === reqHostOnly) return true;
      }
      return isPrivateOrLocalHostname(parsed.hostname);
    } catch (_) {
      return false;
    }
  }

  /** Origins allowed to open a credentialed Socket.IO connection: never opaque origins. */
  function isAllowedSocketOrigin(origin) {
    if (!origin) return true;
    if (isOpaqueOrigin(origin)) return false;
    return isAllowedCorsOrigin(origin);
  }

  function httpCorsMiddleware(req, res, next) {
    try {
      const originHeader = req.headers.origin;
      if (originHeader) {
        if (!isAllowedCorsOrigin(originHeader, req.headers.host || '')) {
          if (req.method === 'OPTIONS') {
            return res.status(403).json({ success: false, error: 'Origin not allowed by CORS policy' });
          }
          return next();
        }
        res.setHeader('Access-Control-Allow-Origin', String(originHeader).trim());
        res.setHeader('Vary', 'Origin');
        res.setHeader('Access-Control-Allow-Methods', CORS_ALLOW_METHODS);
        res.setHeader('Access-Control-Allow-Headers', CORS_ALLOW_HEADERS);
      }
      if (req.method === 'OPTIONS') {
        return res.sendStatus(200);
      }
      return next();
    } catch (e) {
      return res.status(500).send('CORS middleware error');
    }
  }

  return { isPrivateOrLocalHostname, isAllowedCorsOrigin, isAllowedSocketOrigin, httpCorsMiddleware };
}

module.exports = { createCorsPolicy, CORS_ALLOW_METHODS, CORS_ALLOW_HEADERS };
