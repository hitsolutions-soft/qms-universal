const https = require('https');
const http = require('http');
const { URL } = require('url');

/**
 * HeadOfficeClient — Secure Outbound HTTP/HTTPS Adapter for Head Office API.
 *
 * Security Guarantees:
 * 1. Strict HTTPS by default: Unencrypted HTTP is forbidden unless explicit test flag
 *    QMS_ALLOW_HTTP_HEAD_OFFICE=1 or NODE_ENV=test is present.
 * 2. TLS Certificate Validation: `rejectUnauthorized: true` is always enforced.
 * 3. URL Hardening: Embedded credentials (user:pass@) are rejected.
 * 4. Safe Redirects: Capped at 3 hops; redirect targets are re-validated strictly.
 * 5. Bounded Timeouts: Every request has an explicit timeout to prevent connection leaks.
 * 6. Zero Sensitive Logging: Authorization headers, tokens, and secrets are never logged.
 */
class HeadOfficeClient {
  constructor(options = {}) {
    this.defaultTimeoutMs = options.defaultTimeoutMs || 8000;
    this.maxRedirects = options.maxRedirects || 3;
  }

  /**
   * Validate destination URL.
   * Rejects embedded credentials, unsupported schemes, and invalid hosts.
   * @param {string} urlStr
   * @returns {URL}
   */
  validateDestinationUrl(urlStr) {
    if (!urlStr || typeof urlStr !== 'string') {
      throw new Error('Head Office URL is required and must be a string');
    }

    const trimmed = urlStr.trim();
    let parsed;
    try {
      parsed = new URL(trimmed);
    } catch (_) {
      throw new Error('Invalid URL format for Head Office service');
    }

    // Scheme Validation (allow http only for explicit test flags or local loopback test harnesses)
    const isLoopback = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1';
    const allowHttp = process.env.QMS_ALLOW_HTTP_HEAD_OFFICE === '1' || process.env.NODE_ENV === 'test' || isLoopback;
    if (parsed.protocol === 'http:') {
      if (!allowHttp) {
        throw new Error('Insecure HTTP protocol is not permitted for Head Office service. Please use HTTPS.');
      }
    } else if (parsed.protocol !== 'https:') {
      throw new Error(`Unsupported URL protocol '${parsed.protocol}'. Only HTTPS is permitted.`);
    }

    // Embedded Credentials Check
    if (parsed.username || parsed.password) {
      throw new Error('Embedded credentials (user:pass@) in Head Office service URL are strictly forbidden');
    }

    // Hostname Check
    if (!parsed.hostname || parsed.hostname.length === 0) {
      throw new Error('Head Office URL must have a valid hostname');
    }

    return parsed;
  }

  /**
   * Execute an HTTP/HTTPS request with timeouts and safe redirect following.
   * @private
   */
  async _request(method, targetUrl, options = {}, redirectCount = 0) {
    if (redirectCount > this.maxRedirects) {
      throw new Error(`Exceeded maximum allowed redirects (${this.maxRedirects})`);
    }

    const parsedUrl = this.validateDestinationUrl(typeof targetUrl === 'string' ? targetUrl : targetUrl.toString());
    const isHttps = parsedUrl.protocol === 'https:';
    const client = isHttps ? https : http;

    const timeoutMs = options.timeoutMs || this.defaultTimeoutMs;
    const headers = { ...(options.headers || {}) };

    let bodyData = null;
    if (options.body) {
      if (typeof options.body === 'string') {
        bodyData = options.body;
      } else {
        bodyData = JSON.stringify(options.body);
        if (!headers['Content-Type'] && !headers['content-type']) {
          headers['Content-Type'] = 'application/json';
        }
      }
      headers['Content-Length'] = Buffer.byteLength(bodyData);
    }

    const requestOptions = {
      protocol: parsedUrl.protocol,
      hostname: parsedUrl.hostname,
      port: parsedUrl.port || (isHttps ? 443 : 80),
      path: `${parsedUrl.pathname}${parsedUrl.search}`,
      method: method.toUpperCase(),
      headers,
      timeout: timeoutMs,
      rejectUnauthorized: true, // Strictly enforce TLS certificate validation
    };

    return new Promise((resolve, reject) => {
      let isDone = false;
      const done = (err, result) => {
        if (!isDone) {
          isDone = true;
          if (err) reject(err);
          else resolve(result);
        }
      };

      const req = client.request(requestOptions, (res) => {
        // Handle Redirects
        if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
          res.resume(); // Drain stream
          try {
            const redirectTargetUrl = new URL(res.headers.location, parsedUrl);
            const redirectTarget = redirectTargetUrl.toString();

            // SECURITY SAFEGUARD: Reject cross-origin redirects for pairing and authenticated / POST requests
            // Prevents leaking pairing tokens, metrics snapshots, credentials, or payloads in request bodies
            const isCrossOrigin = redirectTargetUrl.origin !== parsedUrl.origin;
            const hasAuthHeader = Boolean(headers['Authorization'] || headers['authorization']);
            const hasBody = Boolean(options.body);
            const isSensitive = method === 'POST' || hasAuthHeader || hasBody || options.sensitive;

            if (isCrossOrigin && isSensitive) {
              return done(new Error(`Cross-origin redirect rejected: Redirect from ${parsedUrl.origin} to different origin ${redirectTargetUrl.origin} is forbidden for sensitive requests`));
            }

            // 303 always redirects with GET; others preserve method unless 301/302 where GET is conventional
            const nextMethod = (res.statusCode === 303 || ((res.statusCode === 301 || res.statusCode === 302) && method === 'POST'))
              ? 'GET'
              : method;

            // Defense in depth: Never forward credentials across origins even for benign GETs
            const nextHeaders = { ...headers };
            if (isCrossOrigin) {
              delete nextHeaders['Authorization'];
              delete nextHeaders['authorization'];
              delete nextHeaders['Cookie'];
              delete nextHeaders['cookie'];
            }

            const nextOptions = {
              ...options,
              headers: nextHeaders,
              body: nextMethod === 'GET' ? null : options.body
            };
            return resolve(this._request(nextMethod, redirectTarget, nextOptions, redirectCount + 1));
          } catch (redirErr) {
            return done(new Error(`Failed to follow redirect: ${redirErr.message}`));
          }
        }

        let raw = '';
        res.setEncoding('utf8');
        res.on('data', chunk => { raw += chunk; });
        res.on('end', () => {
          let data = null;
          const contentType = res.headers['content-type'] || '';
          if (contentType.includes('application/json')) {
            try {
              data = JSON.parse(raw);
            } catch (_) {
              data = { raw };
            }
          } else {
            data = raw;
          }

          done(null, {
            statusCode: res.statusCode,
            headers: res.headers,
            data
          });
        });
      });

      req.on('timeout', () => {
        req.destroy();
        done(new Error(`Connection to Head Office timed out after ${timeoutMs}ms`));
      });

      req.on('error', (err) => {
        done(new Error(`Network error connecting to Head Office: ${err.message}`));
      });

      if (bodyData) {
        req.write(bodyData);
      }
      req.end();
    });
  }

  /**
   * Test connection to Head Office service (health probe).
   * @param {string} serviceUrl
   * @returns {Promise<{ success: boolean, latencyMs: number, message: string }>}
   */
  async testConnection(serviceUrl) {
    const startTime = Date.now();
    try {
      const parsed = this.validateDestinationUrl(serviceUrl);
      const probeUrl = new URL('/api/v1/health', parsed).toString();
      const res = await this._request('GET', probeUrl, { timeoutMs: 5000 });
      const latencyMs = Date.now() - startTime;

      if (res.statusCode >= 200 && res.statusCode < 300) {
        return {
          success: true,
          statusCode: res.statusCode,
          latencyMs,
          message: 'Head Office service reached successfully.'
        };
      }
      return {
        success: false,
        statusCode: res.statusCode,
        latencyMs,
        message: `Head Office service returned status HTTP ${res.statusCode}`
      };
    } catch (err) {
      return {
        success: false,
        latencyMs: Date.now() - startTime,
        message: err.message
      };
    }
  }

  /**
   * Request pairing code and token from Head Office service.
   * @param {string} serviceUrl
   * @param {{ branchUuid: string, displayName: string, appVersion: string }} payload
   * @returns {Promise<{ success: boolean, pairingCode: string, pairingToken: string, pairingUrl: string, expiresAt: string }>}
   */
  async requestPairing(serviceUrl, { branchUuid, displayName, appVersion }) {
    const parsed = this.validateDestinationUrl(serviceUrl);
    const endpoint = new URL('/api/v1/pairing/request', parsed).toString();

    const res = await this._request('POST', endpoint, {
      body: {
        branchUuid,
        displayName,
        appVersion: appVersion || '1.0.6'
      },
      timeoutMs: 8000
    });

    if (res.statusCode >= 200 && res.statusCode < 300 && res.data && res.data.success) {
      return {
        success: true,
        pairingCode: res.data.pairingCode,
        pairingToken: res.data.pairingToken,
        pairingUrl: res.data.pairingUrl,
        expiresAt: res.data.expiresAt
      };
    }

    const errMsg = res.data?.message || `Head Office rejected pairing request (HTTP ${res.statusCode})`;
    throw new Error(errMsg);
  }

  /**
   * Poll pairing approval status.
   * @param {string} serviceUrl
   * @param {{ branchUuid: string, pairingCode: string, pairingToken: string }} payload
   * @returns {Promise<{ success: boolean, status: 'pending'|'approved'|'expired', credentials?: object, message?: string }>}
   */
  async pollPairingStatus(serviceUrl, { branchUuid, pairingCode, pairingToken }) {
    const parsed = this.validateDestinationUrl(serviceUrl);
    const endpoint = new URL('/api/v1/pairing/status', parsed).toString();

    const res = await this._request('POST', endpoint, {
      body: {
        branchUuid,
        pairingCode,
        pairingToken
      },
      timeoutMs: 6000
    });

    if (res.statusCode >= 200 && res.statusCode < 300 && res.data) {
      return res.data;
    }

    if (res.statusCode === 400 || res.statusCode === 404 || res.statusCode === 410) {
      return {
        success: false,
        status: 'expired',
        message: res.data?.message || 'Pairing code expired or invalid'
      };
    }

    throw new Error(res.data?.message || `Error polling pairing status (HTTP ${res.statusCode})`);
  }

  /**
   * Upload heartbeat and metrics snapshot.
   * @param {string} serviceUrl
   * @param {string} branchApiKey
   * @param {object} snapshot
   * @returns {Promise<{ success: boolean, snapshotId: string, acknowledgedAt: string }>}
   */
  async sendMetricsSnapshot(serviceUrl, branchApiKey, snapshot) {
    if (!branchApiKey || typeof branchApiKey !== 'string') {
      throw new Error('Valid branch API key is required to send metrics');
    }

    const parsed = this.validateDestinationUrl(serviceUrl);
    const endpoint = new URL('/api/v1/branches/metrics', parsed).toString();

    const res = await this._request('POST', endpoint, {
      headers: {
        'Authorization': `Bearer ${branchApiKey.trim()}`,
        'X-Request-Id': snapshot.requestId || ''
      },
      body: snapshot,
      timeoutMs: 10000
    });

    if (res.statusCode === 401 || res.statusCode === 403) {
      const err = new Error('Credentials revoked or expired by Head Office');
      err.code = 'CREDENTIALS_REVOKED';
      err.statusCode = res.statusCode;
      throw err;
    }

    if (res.statusCode >= 200 && res.statusCode < 300) {
      return {
        success: true,
        snapshotId: res.data?.snapshotId || snapshot.requestId,
        acknowledgedAt: res.data?.acknowledgedAt || new Date().toISOString()
      };
    }

    throw new Error(res.data?.message || `Head Office returned HTTP ${res.statusCode}`);
  }

  /**
   * Request remote credential revocation during branch disconnect.
   * Bounded timeout (5000ms).
   * @param {string} serviceUrl
   * @param {string} branchApiKey
   * @param {string} branchUuid
   * @returns {Promise<{ success: boolean, confirmed: boolean }>}
   */
  async revokeCredentials(serviceUrl, branchApiKey, branchUuid) {
    if (!serviceUrl || !branchApiKey) {
      return { success: true, confirmed: false };
    }

    try {
      const parsed = this.validateDestinationUrl(serviceUrl);
      const endpoint = new URL('/api/v1/branches/revoke', parsed).toString();

      const res = await this._request('POST', endpoint, {
        headers: {
          'Authorization': `Bearer ${branchApiKey.trim()}`
        },
        body: {
          branchUuid,
          reason: 'administrator_disconnected'
        },
        timeoutMs: 5000
      });

      const confirmed = res.statusCode >= 200 && res.statusCode < 300;
      return { success: true, confirmed };
    } catch (_) {
      // Unreachable or timed out: report unconfirmed
      return { success: false, confirmed: false };
    }
  }
}

module.exports = new HeadOfficeClient();
module.exports.HeadOfficeClient = HeadOfficeClient;
