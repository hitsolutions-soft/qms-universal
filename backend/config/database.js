const EventEmitter = require('events');
const localPgPool = require('./localPgPool');

/**
 * Database Connection States (compatible with previous DB_STATES)
 */
const DB_STATES = {
  DISCONNECTED: 'DISCONNECTED',
  CONNECTING: 'CONNECTING',
  CONNECTED: 'CONNECTED',
  ERROR: 'ERROR',
  NOT_CONFIGURED: 'NOT_CONFIGURED'
};

/**
 * DatabaseManager — Local PostgreSQL Connection Manager.
 * Single source of truth for hospital queue operations.
 * Preserves the existing interface: connect, isConnected, waitForConnection, getHealthReport, close.
 */
class DatabaseManager extends EventEmitter {
  constructor() {
    super();
    // Proxy state changes from localPgPool
    localPgPool.on('stateChange', (newState, oldState) => {
      this.emit('stateChange', newState, oldState);
    });
  }

  get state() {
    return localPgPool.state;
  }

  isConnected() {
    return localPgPool.isConnected();
  }

  isConfigured() {
    return localPgPool.isConfigured();
  }

  async connect() {
    console.log('🔄 DatabaseManager: Initializing Local PostgreSQL connection pool...');
    const result = await localPgPool.initialize();
    return result;
  }

  waitForConnection(timeoutMs = 30000) {
    return new Promise((resolve, reject) => {
      if (this.isConnected()) {
        return resolve(true);
      }

      const timeout = setTimeout(() => {
        cleanup();
        reject(new Error(`Database connection timed out after ${timeoutMs}ms (state: ${this.state})`));
      }, timeoutMs);

      const onStateChange = (newState) => {
        if (newState === 'CONNECTED') {
          cleanup();
          resolve(true);
        }
      };

      const cleanup = () => {
        clearTimeout(timeout);
        this.removeListener('stateChange', onStateChange);
      };

      this.on('stateChange', onStateChange);
    });
  }

  get port() {
    return localPgPool.port;
  }

  get host() {
    return localPgPool.host;
  }

  getHealthReport() {
    const isConn = this.isConnected();
    const isInitializing = typeof localPgPool.isInitializing === 'function'
      ? localPgPool.isInitializing()
      : false;
    const port = localPgPool.port;
    const host = localPgPool.host;
    const dbName = (localPgPool._config && localPgPool._config.database) || process.env.LOCAL_PG_DATABASE || 'hospital_qms';
    return {
      dbState: this.state,
      dbConnected: isConn,
      isInitializing,
      isAuthFailure: Boolean(localPgPool._isAuthFailure),
      isStartupUnavailability: Boolean(localPgPool._isStartupUnavailability),
      retriesExhausted: Boolean(localPgPool._retriesExhausted),
      dbName: `${dbName} (Local PostgreSQL)`,
      dbHost: `${host}:${port} (Authoritative)`,
      dbPort: port,
      lastError: isInitializing ? null : localPgPool._lastError,
      startupDiagnostic: isInitializing ? localPgPool._lastError : null,
      connectedAt: localPgPool._connectedAt ? localPgPool._connectedAt.toISOString() : null,
      retryCount: localPgPool._reconnectAttempts,
      readyState: isConn ? 1 : 0,
      database: isConn ? 'Connected' : (isInitializing ? 'Connecting' : 'Disconnected'),
      isOfflineMode: false,
    };
  }

  async verifyLiveConnectivity(options = {}) {
    if (typeof localPgPool.verifyLiveConnectivity === 'function') {
      return localPgPool.verifyLiveConnectivity(options);
    }
    return { ok: this.isConnected(), latencyMs: null, error: null };
  }

  async close() {
    await localPgPool.close();
  }
}

const dbManager = new DatabaseManager();

module.exports = dbManager;
module.exports.DB_STATES = DB_STATES;