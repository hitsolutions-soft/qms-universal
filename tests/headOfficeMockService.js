const http = require('http');
const crypto = require('crypto');

/**
 * HeadOfficeMockService — Contract-compatible isolated Head Office test service.
 * Strictly adheres to HEAD_OFFICE_API_SPEC.md.
 */
class HeadOfficeMockService {
  constructor(port = 9876) {
    this.port = port;
    this.server = null;
    this.pairingSessions = new Map(); // pairingCode -> session
    this.activeCredentials = new Map(); // apiKey -> { branchUuid, orgId, issuedAt, revoked }
    this.receivedSnapshots = [];
    this.revocationLog = [];
    this.baseUrl = `http://127.0.0.1:${port}`;
  }

  start() {
    return new Promise((resolve, reject) => {
      this.server = http.createServer((req, res) => {
        let rawBody = '';
        req.on('data', chunk => { rawBody += chunk; });
        req.on('end', () => {
          let body = {};
          if (rawBody) {
            try { body = JSON.parse(rawBody); } catch (_) { body = { raw: rawBody }; }
          }
          this._handleRequest(req, res, body);
        });
      });

      this.server.on('error', reject);
      this.server.listen(this.port, '127.0.0.1', () => {
        resolve(this.baseUrl);
      });
    });
  }

  stop() {
    return new Promise((resolve) => {
      if (!this.server) return resolve();
      this.server.close(() => resolve());
    });
  }

  clear() {
    this.pairingSessions.clear();
    this.activeCredentials.clear();
    this.receivedSnapshots = [];
    this.revocationLog = [];
  }

  approvePairing(pairingCode, apiKey = 'ho_sec_test_valid_key_999') {
    const session = this.pairingSessions.get(pairingCode);
    if (!session) throw new Error(`Pairing session not found for code: ${pairingCode}`);
    session.status = 'approved';
    session.apiKey = apiKey;
    this.activeCredentials.set(apiKey, {
      branchUuid: session.branchUuid,
      organizationId: 'org-test-enterprise-550e',
      branchId: session.branchUuid,
      issuedAt: new Date().toISOString(),
      revoked: false
    });
  }

  expirePairing(pairingCode) {
    const session = this.pairingSessions.get(pairingCode);
    if (session) {
      session.status = 'expired';
      session.expiresAt = new Date(Date.now() - 1000).toISOString();
    }
  }

  _sendJson(res, statusCode, data) {
    res.writeHead(statusCode, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(data));
  }

  _handleRequest(req, res, body) {
    const url = new URL(req.url, this.baseUrl);
    const pathname = url.pathname;
    const method = req.method.toUpperCase();

    // 1. Health Probe — GET /api/v1/health
    if (pathname === '/api/v1/health' && (method === 'GET' || method === 'HEAD')) {
      return this._sendJson(res, 200, {
        status: 'ok',
        service: 'head-office-monitoring',
        version: '1.0.0'
      });
    }

    // 2. Pairing Request — POST /api/v1/pairing/request
    if (pathname === '/api/v1/pairing/request' && method === 'POST') {
      if (!body.branchUuid || !body.displayName) {
        return this._sendJson(res, 400, {
          success: false,
          error: 'Missing branchUuid or displayName'
        });
      }

      const pairingCode = 'HO-PAIR-' + crypto.randomBytes(3).toString('hex').toUpperCase();
      const pairingToken = 'poll_tok_' + crypto.randomBytes(8).toString('hex');
      const expiresAt = new Date(Date.now() + 5 * 60 * 1000).toISOString();
      const pairingUrl = `${this.baseUrl}/pair?code=${pairingCode}`;

      const session = {
        branchUuid: body.branchUuid,
        displayName: body.displayName,
        appVersion: body.appVersion,
        pairingCode,
        pairingToken,
        expiresAt,
        status: 'pending',
        createdAt: new Date().toISOString()
      };

      this.pairingSessions.set(pairingCode, session);

      return this._sendJson(res, 200, {
        success: true,
        pairingCode,
        pairingToken,
        pairingUrl,
        expiresAt
      });
    }

    // 3. Pairing Status Poll — POST /api/v1/pairing/status
    if (pathname === '/api/v1/pairing/status' && method === 'POST') {
      const { branchUuid, pairingCode, pairingToken } = body;
      const session = this.pairingSessions.get(pairingCode);

      if (!session || session.pairingToken !== pairingToken) {
        return this._sendJson(res, 400, {
          success: false,
          status: 'expired',
          message: 'Pairing request expired or invalid token'
        });
      }

      if (session.status === 'expired' || new Date(session.expiresAt).getTime() <= Date.now()) {
        return this._sendJson(res, 200, {
          success: false,
          status: 'expired',
          message: 'Pairing request expired or was rejected by administrator.'
        });
      }

      if (session.status === 'approved') {
        return this._sendJson(res, 200, {
          success: true,
          status: 'approved',
          credentials: {
            branchApiKey: session.apiKey,
            organizationId: 'org-test-enterprise-550e',
            branchId: branchUuid,
            issuedAt: new Date().toISOString()
          }
        });
      }

      // Default: still pending
      return this._sendJson(res, 200, {
        success: true,
        status: 'pending',
        expiresAt: session.expiresAt
      });
    }

    // 4. Metrics Snapshot — POST /api/v1/branches/metrics
    if (pathname === '/api/v1/branches/metrics' && method === 'POST') {
      const authHeader = req.headers['authorization'] || '';
      const match = authHeader.match(/^Bearer\s+(.+)$/i);
      const apiKey = match ? match[1] : null;

      if (!apiKey || !this.activeCredentials.has(apiKey)) {
        return this._sendJson(res, 401, {
          success: false,
          error: 'Missing or invalid branchApiKey'
        });
      }

      const cred = this.activeCredentials.get(apiKey);
      if (cred.revoked) {
        return this._sendJson(res, 401, {
          success: false,
          error: 'Credentials revoked by Head Office'
        });
      }

      const requestId = body.requestId || req.headers['x-request-id'] || `req_${Date.now()}`;
      const acknowledgedAt = new Date().toISOString();

      this.receivedSnapshots.push({
        requestId,
        branchUuid: body.branchUuid,
        displayName: body.displayName,
        operationalDate: body.operationalDate,
        metrics: body.metrics,
        acknowledgedAt
      });

      return this._sendJson(res, 200, {
        success: true,
        acknowledgedAt,
        snapshotId: requestId
      });
    }

    // 5. Remote Revocation — POST /api/v1/branches/revoke
    if (pathname === '/api/v1/branches/revoke' && method === 'POST') {
      const authHeader = req.headers['authorization'] || '';
      const match = authHeader.match(/^Bearer\s+(.+)$/i);
      const apiKey = match ? match[1] : null;

      if (apiKey && this.activeCredentials.has(apiKey)) {
        const cred = this.activeCredentials.get(apiKey);
        cred.revoked = true;
      }

      this.revocationLog.push({
        branchUuid: body.branchUuid,
        reason: body.reason,
        revokedAt: new Date().toISOString()
      });

      return this._sendJson(res, 200, {
        success: true,
        revoked: true,
        timestamp: new Date().toISOString()
      });
    }

    // 404 for unknown endpoints
    return this._sendJson(res, 404, {
      success: false,
      error: `Unknown mock endpoint: ${method} ${pathname}`
    });
  }
}

module.exports = HeadOfficeMockService;
