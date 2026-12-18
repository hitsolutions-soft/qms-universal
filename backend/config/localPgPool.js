const { Pool } = require('pg');
const EventEmitter = require('events');
const fs = require('fs');
const path = require('path');
const { execSync, execFileSync } = require('child_process');

function getScExe() {
  const sysRoot = process.env.SystemRoot || 'C:\\Windows';
  const candidate = path.join(sysRoot, 'System32', 'sc.exe');
  return fs.existsSync(candidate) ? candidate : 'sc.exe';
}
const { resolveDatabasePort } = require('./databasePort');
const { readJsonObject } = require('./readJsonFile');
const {
  isPeshawarDev,
  isLahoreDev,
  isUniversalProduct,
  isExplicitLegacyLahoreProduct,
  isLahoreProduct,
  getQmsDataDir,
  getUniversalProgramDataDir,
  getLegacyLahoreProgramDataDir,
  getLahoreProgramDataDir,
  getMachineProgramDataDir,
  getBranch1ProgramDataDir,
  assertSafePeshawarDbConfig,
  assertSafeLahoreDbConfig,
  assertNotBranch1Path,
  isForbiddenBranch1Path,
  UNIVERSAL_DEFAULT_DB_PORT,
  UNIVERSAL_PG_SERVICE,
  getUniversalPgServiceName,
} = require('./qmsRuntimePaths');
const { resolveActiveInstance } = require('./qmsInstance');

const BRANCH1_PG_SERVICE = 'HospitalQMS-PostgreSQL';
const LAHORE_PG_SERVICE = 'HospitalQMS-IBCC-Lahore-PostgreSQL';

function resolvePostgresServiceName(env = process.env) {
  if (isExplicitLegacyLahoreProduct(env)) return LAHORE_PG_SERVICE;
  if (isLahoreDev(env)) return UNIVERSAL_PG_SERVICE;
  if (isUniversalProduct(env)) return getUniversalPgServiceName(env);
  return BRANCH1_PG_SERVICE;
}

function getCredentialDiagnosticLogHint(env = process.env) {
  const dir = getMachineProgramDataDir(env);
  return (
    `Logs: C:\\ProgramData\\HitzQMS\\InstallerLogs and ${path.join(dir, 'pg-install.log')}. ` +
    'Cloud settings cannot create local PostgreSQL credentials. Offline mode still requires this database.'
  );
}

function assertLahoreProductCredentials(creds, env = process.env) {
  const port = Number(creds && creds.port);
  const database = String((creds && creds.database) || '');
  const logHint = getCredentialDiagnosticLogHint(env);
  if (database === 'hospital_qms_lahore_dev' || database === 'hospital_qms_peshawar_dev') {
    const err = new Error(
      `Refusing development database "${database}". Production HitzQMS will not attach to a development database. ${logHint}`
    );
    err.code = 'QMS_LAHORE_FOREIGN_DATABASE';
    throw err;
  }
  if (port === 5433 || port === 5434) {
    const err = new Error(
      `Refusing PostgreSQL port ${port}. That port belongs to another installation. HitzQMS uses ports 5435-5445. ${logHint}`
    );
    err.code = 'QMS_LAHORE_FOREIGN_PORT';
    throw err;
  }
}

/** True when this Node process was started to run a test file (node .../x.test.js). */
function isRunningTestScript() {
  const mainFile = (require.main && require.main.filename) || process.argv[1] || '';
  return /\.test\.js$/i.test(mainFile);
}

/** The PC's real ProgramData folder, independent of ALLUSERSPROFILE/PROGRAMDATA overrides. */
function getRealMachineProgramDataRoot() {
  const drive = String(process.env.SystemDrive || 'C:').replace(/[\\/]+$/, '');
  return path.join(`${drive}\\`, 'ProgramData');
}

function isPathInside(candidate, root) {
  if (!candidate || !root) return false;
  const rel = path.relative(path.resolve(root).toLowerCase(), path.resolve(candidate).toLowerCase());
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function resolveProgramDataCredentialsPath(env = process.env) {
  if (isLahoreDev(env) || isPeshawarDev(env)) {
    return path.join(getQmsDataDir(env), 'credentials.json');
  }
  return path.join(getMachineProgramDataDir(env), 'credentials.json');
}

/**
 * Connection States (compatible with database.js proxy)
 */
const PG_STATES = {
  DISCONNECTED: 'DISCONNECTED',
  CONNECTING: 'CONNECTING',
  CONNECTED: 'CONNECTED',
  ERROR: 'ERROR',
  NOT_CONFIGURED: 'NOT_CONFIGURED',
};

/**
 * LocalPgPool — Singleton PostgreSQL connection pool manager.
 *
 * Provides:
 *  - State machine: NOT_CONFIGURED | DISCONNECTED → CONNECTING → CONNECTED | ERROR
 *  - Connection pool via node-postgres (pg)
 *  - Health check with latency measurement
 *  - Event emitter for state changes
 *  - Credential loading from secure config file or environment variables
 *  - Auto-reconnect with exponential backoff
 *
 * SECURITY:
 *  - Database credentials are NEVER logged or returned via health reports.
 *  - Credentials loaded from ACL-protected file or env vars.
 */
class LocalPgPool extends EventEmitter {
  constructor() {
    super();
    this._state = PG_STATES.NOT_CONFIGURED;
    this._lastError = null;
    this._connectedAt = null;
    this._latencyMs = null;

    /** @type {Pool | null} */
    this._pool = null;
    /** @type {Set<Pool>} Set of pools undergoing drainage */
    this._drainingPools = new Set();
    this._isAuthFailure = false;
    this._isStartupUnavailability = false;
    this._startupBeganAt = null;
    this._hasEverConnected = false;
    this._isStartupInitializing = false;

    this._config = null;
    this._reconnectTimer = null;
    this._reconnectAttempts = 0;
    this._graceAttempts = 0;
    this._postGraceReconnectAttempts = 0;
    this._authFailureAttempts = 0;
    this._maxAuthFailureRetries = 3;
    this._retriesExhausted = false;
    this._detectedServicePortOverride = null;
    this._lastCredentialsPath = null;
    this._lastCredentialsMtimeMs = null;
    this._isTransientCredentialError = false;
    this._liveHealthCache = { at: 0, ok: false, latencyMs: null, error: null };
    this._liveHealthPromise = null;
    this._maxReconnectDelay = 30000;
    this._initPromise = null;
    this._isStartingService = false;
    this._didStartPostgres = false;
    this._pgCtlBin = null;
    this._pgDataDir = null;
  }

  _getMaxAuthFailureRetries() {
    const raw = Number(process.env.QMS_DB_MAX_AUTH_RETRIES);
    if (Number.isFinite(raw) && raw >= 1) {
      return Math.min(Math.trunc(raw), 10);
    }
    return this._maxAuthFailureRetries;
  }

  _getCredentialsFileMtimeMs(filePath) {
    if (!filePath) return null;
    try {
      const st = fs.statSync(filePath);
      return st ? st.mtimeMs : null;
    } catch (_) {
      return null;
    }
  }

  _hasCredentialsFileChangedOnDisk() {
    if (!this._lastCredentialsPath) return false;
    const currentMtime = this._getCredentialsFileMtimeMs(this._lastCredentialsPath);
    if (currentMtime === null) return false;
    return this._lastCredentialsMtimeMs === null || currentMtime !== this._lastCredentialsMtimeMs;
  }

  _getStartupGraceMs() {
    const raw = Number(process.env.QMS_DB_STARTUP_GRACE_MS);
    if (Number.isFinite(raw) && raw >= 0) {
      return Math.min(raw, 120000);
    }
    return 25000;
  }

  _isWithinStartupGraceWindow() {
    if (this._hasEverConnected) return false;
    if (!this._startupBeganAt) return false;
    const graceMs = this._getStartupGraceMs();
    if (graceMs <= 0) return false;
    return (Date.now() - this._startupBeganAt) < graceMs;
  }

  isInitializing() {
    return Boolean(this._isStartupInitializing && !this.isConnected() && this._state === PG_STATES.CONNECTING);
  }

  /** Current state string */
  get state() {
    return this._state;
  }

  /** True only when state is CONNECTED */
  isConnected() {
    return this._state === PG_STATES.CONNECTED;
  }

  /** True if PostgreSQL connection is configured */
  isConfigured() {
    return this._config !== null;
  }

  get port() {
    return this._config ? this._config.port : resolveDatabasePort();
  }

  get host() {
    return this._config ? this._config.host : '127.0.0.1';
  }

  /**
   * Get the underlying pg Pool for direct query access.
   * Throws if not connected.
   * @returns {Pool}
   */
  getPool() {
    if (!this.isConnected() || !this._pool) {
      const err = new Error(
        `Database unavailable: Local PostgreSQL is not connected (state: ${this._state}${
          this._lastError ? `, error: ${this._lastError}` : ''
        })`
      );
      err.status = 503;
      err.code = 'SERVICE_UNAVAILABLE';
      throw err;
    }
    return this._pool;
  }

  /**
   * Getter for pool property
   */
  get pool() {
    return this.getPool();
  }

  /**
   * Execute query directly on the pool with connection drop interception
   */
  async query(text, params) {
    try {
      return await this.getPool().query(text, params);
    } catch (err) {
      this._handleConnectionError(err);
      throw err;
    }
  }

  /**
   * Check if an error indicates that the underlying PostgreSQL connection was dropped or terminated.
   */
  _handleConnectionError(err) {
    if (!err) return;
    const msg = (err.message || '').toLowerCase();
    const code = err.code;
    const isConnDrop =
      code === '57P01' || // admin_shutdown
      code === '57P02' || // crash_shutdown
      code === '57P03' || // cannot_connect_now
      code === 'ECONNREFUSED' ||
      code === 'ECONNRESET' ||
      code === 'ETIMEDOUT' ||
      code === 'EPIPE' ||
      msg.includes('terminating connection') ||
      msg.includes('connection terminated') ||
      msg.includes('client was closed') ||
      msg.includes('socket has been ended') ||
      msg.includes('unexpected postmaster exit');

    if (isConnDrop) {
      this._lastError = err.message;
      if (this._state === PG_STATES.CONNECTED) {
        console.warn(`⚠️ LocalPgPool: Detected dropped connection during query (${err.message}) — transitioning to ERROR and scheduling reconnect`);
        this._setState(PG_STATES.ERROR);
        this._scheduleReconnect();
      }
    }
  }

  /**
   * Acquire client from the pool
   */
  async connect() {
    return this.getPool().connect();
  }

  /**
   * Load database credentials from the secure config file or environment variables.
   * Priority: env vars > credential files > default dev config
   *
   * QMS_PESHAWAR_DEV=1: env/runtime-root credentials only. Never Branch 1 ProgramData,
   * never hospital_qms@5433, never silent production fallbacks.
   */
  _loadCredentials(env = process.env) {
    this._credentialDiagnostic = null;
    this._isTransientCredentialError = false;
    this._lastCredentialsPath = null;
    this._lastCredentialsMtimeMs = null;
    // ── IBCC Peshawar isolated development (fail closed) ───────────────────
    if (isPeshawarDev(env)) {
      let runtimeRoot;
      try {
        runtimeRoot = getQmsDataDir();
      } catch (e) {
        throw e;
      }

      const isolatedCredPath = path.join(runtimeRoot, 'credentials.json');
      let fromFile = null;
      try {
        if (fs.existsSync(isolatedCredPath)) {
          assertNotBranch1Path(isolatedCredPath, 'Peshawar credentials');
          fromFile = JSON.parse(fs.readFileSync(isolatedCredPath, 'utf8'));
        }
      } catch (e) {
        if (e.code && String(e.code).startsWith('QMS_PESHAWAR_')) throw e;
        fromFile = null;
      }

      const host = env.LOCAL_PG_HOST || (fromFile && fromFile.host) || '127.0.0.1';
      const port = parseInt(env.LOCAL_PG_PORT || (fromFile && fromFile.port) || '', 10);
      const database = env.LOCAL_PG_DATABASE || (fromFile && fromFile.database) || '';
      const user = env.LOCAL_PG_USER || (fromFile && fromFile.user) || '';
      const password = env.LOCAL_PG_PASSWORD !== undefined
        ? env.LOCAL_PG_PASSWORD
        : ((fromFile && fromFile.password) || '');

      if (!env.LOCAL_PG_PORT && !(fromFile && fromFile.port)) {
        const err = new Error('QMS_PESHAWAR_DEV=1 requires LOCAL_PG_PORT or isolated credentials.json under QMS_RUNTIME_ROOT.');
        err.code = 'QMS_PESHAWAR_MISSING_DB_PORT';
        throw err;
      }
      if (!database) {
        const err = new Error('QMS_PESHAWAR_DEV=1 requires LOCAL_PG_DATABASE or isolated credentials.json under QMS_RUNTIME_ROOT.');
        err.code = 'QMS_PESHAWAR_MISSING_DB_NAME';
        throw err;
      }
      if (!user) {
        const err = new Error('QMS_PESHAWAR_DEV=1 requires LOCAL_PG_USER or isolated credentials.json under QMS_RUNTIME_ROOT.');
        err.code = 'QMS_PESHAWAR_MISSING_DB_USER';
        throw err;
      }

      const creds = { host, port, database, user, password, credentialsPath: isolatedCredPath };
      assertSafePeshawarDbConfig(creds);
      console.log(`✅ LocalPgPool: Peshawar isolated credentials loaded (db=${database}, port=${port})`);
      return {
        host: creds.host,
        port: creds.port,
        database: creds.database,
        user: creds.user,
        password: creds.password,
      };
    }

    // ── IBCC Lahore isolated development (fail closed) ─────────────────────
    if (isLahoreDev(env)) {
      const runtimeRoot = getQmsDataDir(env);
      const isolatedCredPath = path.join(runtimeRoot, 'credentials.json');
      let fromFile = null;
      try {
        if (fs.existsSync(isolatedCredPath)) {
          assertNotBranch1Path(isolatedCredPath, 'Lahore credentials');
          fromFile = JSON.parse(fs.readFileSync(isolatedCredPath, 'utf8'));
        }
      } catch (e) {
        if (e.code && String(e.code).startsWith('QMS_LAHORE_')) throw e;
        fromFile = null;
      }

      const host = env.LOCAL_PG_HOST || (fromFile && fromFile.host) || '127.0.0.1';
      const port = parseInt(env.LOCAL_PG_PORT || (fromFile && fromFile.port) || '', 10);
      const database = env.LOCAL_PG_DATABASE || (fromFile && fromFile.database) || '';
      const user = env.LOCAL_PG_USER || (fromFile && fromFile.user) || '';
      const password = env.LOCAL_PG_PASSWORD !== undefined
        ? env.LOCAL_PG_PASSWORD
        : ((fromFile && fromFile.password) || '');

      if (!env.LOCAL_PG_PORT && !(fromFile && fromFile.port)) {
        const err = new Error('QMS_LAHORE_DEV=1 requires LOCAL_PG_PORT or isolated credentials.json under QMS_RUNTIME_ROOT.');
        err.code = 'QMS_LAHORE_MISSING_DB_PORT';
        throw err;
      }
      if (!database || !user) {
        const err = new Error('QMS_LAHORE_DEV=1 requires database/user via env or isolated credentials.json.');
        err.code = 'QMS_LAHORE_MISSING_DB_CREDS';
        throw err;
      }

      const creds = { host, port, database, user, password, credentialsPath: isolatedCredPath };
      assertSafeLahoreDbConfig(creds);
      if (fs.existsSync(isolatedCredPath)) {
        this._lastCredentialsPath = isolatedCredPath;
        this._lastCredentialsMtimeMs = this._getCredentialsFileMtimeMs(isolatedCredPath);
      }
      console.log(`✅ LocalPgPool: Isolated development credentials loaded (db=${database}, port=${port})`);
      return {
        host: creds.host,
        port: creds.port,
        database: creds.database,
        user: creds.user,
        password: creds.password,
      };
    }

    const universalProduct = isUniversalProduct(env) || isLahoreProduct(env);
    // Fresh Isolated Environment: only this instance's own credentials.json is ever used.
    const isolatedInstance = universalProduct && resolveActiveInstance(env).isolated;
    const allowEnvDb = String(env.QMS_ALLOW_ENV_DB || env.QMS_LAHORE_ALLOW_ENV_DB || '') === '1';
    const logHint = getCredentialDiagnosticLogHint(env);

    // Production credentials come from ProgramData. Inherited LOCAL_PG_* values
    // are ignored so a developer shell cannot point the installed app at another database.
    if (!isolatedInstance && (!universalProduct || allowEnvDb) && env.LOCAL_PG_HOST && env.LOCAL_PG_DATABASE) {
      const fromEnv = {
        host: env.LOCAL_PG_HOST,
        port: resolveDatabasePort({ env }),
        database: env.LOCAL_PG_DATABASE,
        user: env.LOCAL_PG_USER || 'qms_app',
        password: env.LOCAL_PG_PASSWORD || '',
      };
      if (universalProduct) assertLahoreProductCredentials(fromEnv, env);
      return fromEnv;
    }

    // 2. Authoritative ProgramData credentials for this installation only.
    const candidatePaths = [];
    const primaryCredPath = resolveProgramDataCredentialsPath(env);
    candidatePaths.push(primaryCredPath);
    let primaryExists = false;
    try {
      primaryExists = Boolean(primaryCredPath && fs.existsSync(primaryCredPath));
    } catch (_) {
      primaryExists = false;
    }
    // Read-only backward-compatibility fallback for existing pre-Universal installations
    // upgraded from C:\ProgramData\HospitalQMS-IBCC-Lahore — ONLY when primary HitzQMS
    // credentials.json does not exist yet (never mask a present primary file with a stale
    // legacy cluster's port/password, and never touch Branch 1 C:\ProgramData\HospitalQMS).
    if (universalProduct && !isolatedInstance && !isExplicitLegacyLahoreProduct(env) && !primaryExists) {
      const legacyLahoreCredPath = path.join(getLegacyLahoreProgramDataDir(env), 'credentials.json');
      if (path.resolve(legacyLahoreCredPath).toLowerCase() !== path.resolve(primaryCredPath).toLowerCase()) {
        candidatePaths.push(legacyLahoreCredPath);
      }
    }
    if (!universalProduct) {
      candidatePaths.push(path.join(getBranch1ProgramDataDir(env), 'qms-runtime.json'));
      candidatePaths.push(
        path.join(__dirname, '..', 'data', 'pg-credentials.json'),
        path.join(process.cwd(), 'backend', 'data', 'pg-credentials.json'),
        path.join(process.cwd(), 'data', 'pg-credentials.json')
      );
      if (env.APPDATA) {
        candidatePaths.push(
          path.join(env.APPDATA, 'Hospital Queue Management System', 'credentials.json'),
          path.join(env.APPDATA, 'HospitalQMS', 'credentials.json')
        );
      }
    }

    // A test script must never reach the database of a real installation on this PC
    // (e.g. C:\ProgramData\HitzQMS). Tests that left accounts there made the installed
    // app skip its first-run setup and show a login nobody could use.
    if (isRunningTestScript() && env.QMS_ALLOW_INSTALLED_DB_IN_TESTS !== '1') {
      const realProgramData = getRealMachineProgramDataRoot();
      const blocked = candidatePaths.filter((p) => isPathInside(p, realProgramData));
      if (blocked.length > 0) {
        const err = new Error(
          `Refusing to use an installed HitzQMS database from a test (${blocked[0]}). ` +
          'Point the test at an isolated database (QMS_DEV/QMS_LAHORE_DEV with QMS_RUNTIME_ROOT, or a temporary ALLUSERSPROFILE).'
        );
        err.code = 'QMS_TEST_INSTALLED_DB_REFUSED';
        throw err;
      }
    }

    let primaryUnreadable = null;
    for (const credPath of candidatePaths) {
      try {
        if (universalProduct && isForbiddenBranch1Path(credPath, env)) {
          continue;
        }
        if (!fs.existsSync(credPath)) continue;
        const creds = readJsonObject(credPath);
        if (creds && (creds.host || creds.port || creds.databasePort) && (creds.database || creds.databaseName) && creds.password) {
          let port = parseInt(
            creds.port ||
              creds.databasePort ||
              (universalProduct ? String(UNIVERSAL_DEFAULT_DB_PORT) : resolveDatabasePort({ env })),
            10
          );
          const mtimeMs = this._getCredentialsFileMtimeMs(credPath);
          if (
            this._detectedServicePortOverride &&
            this._detectedServicePortOverride.basePort === port &&
            this._detectedServicePortOverride.mtimeMs === mtimeMs &&
            (creds.host || '127.0.0.1') === '127.0.0.1'
          ) {
            port = this._detectedServicePortOverride.port;
          }
          const loaded = {
            host: creds.host || '127.0.0.1',
            port,
            database: creds.database || creds.databaseName || 'hospital_qms',
            user: creds.user || 'qms_app',
            password: creds.password,
          };
          if (universalProduct) assertLahoreProductCredentials(loaded, env);
          this._lastCredentialsPath = credPath;
          this._lastCredentialsMtimeMs = mtimeMs;
          console.log(`✅ LocalPgPool: Loaded credentials from ${credPath}`);
          return loaded;
        }
        if (credPath === primaryCredPath) {
          primaryUnreadable = `PostgreSQL credentials file at ${primaryCredPath} is incomplete. Re-run HitzQMS Setup (Repair). ${logHint}`;
        }
      } catch (e) {
        if (credPath !== primaryCredPath) continue;
        if (e && (e.code === 'EBUSY' || e.code === 'EAGAIN' || e.code === 'EMFILE' || e.code === 'ENFILE')) {
          this._isTransientCredentialError = true;
          primaryUnreadable = `PostgreSQL credentials file at ${primaryCredPath} is temporarily busy (${e.code}). Retrying.`;
        } else if (e && (e.code === 'EPERM' || e.code === 'EACCES')) {
          primaryUnreadable =
            `PostgreSQL credentials file exists but this Windows account cannot read ${primaryCredPath}. ` +
            `Run HitzQMS Setup as administrator so SYSTEM and Administrators can read it. ${logHint}`;
        } else if (e && (e.code === 'QMS_LAHORE_FOREIGN_DATABASE' || e.code === 'QMS_LAHORE_FOREIGN_PORT')) {
          throw e;
        } else {
          primaryUnreadable =
            `PostgreSQL credentials file at ${primaryCredPath} could not be read (${e.message}). ${logHint}`;
        }
      }
    }

    if (universalProduct) {
      this._credentialDiagnostic = primaryUnreadable ||
        `No PostgreSQL credentials found at ${primaryCredPath}. The local HitzQMS database has not been provisioned. ` +
        `Run HitzQMS Setup and choose Main Server. Do not reuse another installation's PostgreSQL. ${logHint}`;
      console.warn(`⚠️ LocalPgPool: ${this._credentialDiagnostic}`);
      return null;
    }

    // 3. Check explicit LOCAL_PG_PASSWORD in env even if other vars not set
    if (env.LOCAL_PG_PASSWORD) {
      return {
        host: env.LOCAL_PG_HOST || '127.0.0.1',
        port: resolveDatabasePort({ env }),
        database: env.LOCAL_PG_DATABASE || 'hospital_qms',
        user: env.LOCAL_PG_USER || 'qms_app',
        password: env.LOCAL_PG_PASSWORD,
      };
    }

    // 4. Default config (for development with local PG on default settings)
    if (env.NODE_ENV !== 'production') {
      return {
        host: '127.0.0.1',
        port: resolveDatabasePort({ env }),
        database: 'hospital_qms',
        user: 'qms_app',
        password: env.LOCAL_PG_PASSWORD || 'dev_password',
      };
    }

    return null;
  }

  /**
   * Test if the postmaster process from postmaster.pid is actively alive.
   */
  _isPostmasterProcessRunning(dataDir) {
    try {
      const pidFile = path.join(dataDir, 'postmaster.pid');
      if (fs.existsSync(pidFile)) {
        try {
          const content = fs.readFileSync(pidFile, 'utf8');
          const lines = content.split('\n');
          const pid = parseInt(lines[0].trim(), 10);
          if (pid > 0) {
            try {
              process.kill(pid, 0); // Signal 0 checks if process exists
              return true;
            } catch (e) {
              if (e.code === 'EPERM') return true; // Process exists but owned by system/other user
            }
          }
        } catch (readErr) {
          // If reading postmaster.pid failed with EPERM, it is secured by SYSTEM/Windows Service
          if (readErr.code === 'EPERM') {
            try {
              const scOut = execFileSync(getScExe(), ['query', resolvePostgresServiceName()], {
                windowsHide: true,
                stdio: ['ignore', 'pipe', 'ignore'],
                timeout: 2000,
                encoding: 'utf8'
              });
              if (scOut.includes('RUNNING')) return true;
            } catch (_) {}
            return true;
          }
        }
      }
    } catch (_) {}
    return false;
  }

  /**
   * INVARIANT: this method must not spawn postgres.exe or pg_ctl.
   * Connection recovery asks Service Control Manager separately, and only when a
   * loopback connection is refused.
   */
  _tryStartLocalService(port) {
    console.log(`ℹ️ LocalPgPool: PostgreSQL process launch from the app is disabled. ${resolvePostgresServiceName()} remains the service owner.`);
    return false;
  }

  _requestInstalledServiceStart() {
    if (process.platform !== 'win32' || isPeshawarDev() || isLahoreDev()) return false;
    const now = Date.now();
    if (this._lastServiceStartAttemptAt && (now - this._lastServiceStartAttemptAt) < 30000) {
      return false;
    }
    const serviceName = resolvePostgresServiceName();
    try {
      const query = execFileSync(getScExe(), ['query', serviceName], {
        windowsHide: true,
        timeout: 4000,
        stdio: ['ignore', 'pipe', 'pipe'],
        encoding: 'utf8'
      });
      if (/STATE\s+:\s+\d+\s+RUNNING/i.test(query)) return false;
      if (!/STATE\s+:\s+\d+\s+STOPPED/i.test(query)) return false;
      this._lastServiceStartAttemptAt = now;
      // Ensure service is not stuck Disabled before requesting start (SYSTEM has SCM rights)
      try {
        const qc = execFileSync(getScExe(), ['qc', serviceName], {
          windowsHide: true,
          timeout: 4000,
          stdio: ['ignore', 'pipe', 'pipe'],
          encoding: 'utf8'
        });
        if (/START_TYPE\s+:\s+4\s+DISABLED/i.test(qc)) {
          execFileSync(getScExe(), ['config', serviceName, 'start=', 'auto'], {
            windowsHide: true,
            timeout: 8000,
            stdio: ['ignore', 'pipe', 'pipe'],
            encoding: 'utf8'
          });
          console.log(`ℹ️ LocalPgPool: Re-enabled disabled Windows service ${serviceName} (start=auto)`);
        }
      } catch (_) {}
      execFileSync(getScExe(), ['start', serviceName], {
        windowsHide: true,
        timeout: 20000,
        stdio: ['ignore', 'pipe', 'pipe'],
        encoding: 'utf8'
      });
      console.log(`ℹ️ LocalPgPool: Started Windows service ${serviceName}`);
      return true;
    } catch (err) {
      console.warn(`ℹ️ LocalPgPool: ${serviceName} was not started by this process (${err.message})`);
      return false;
    }
  }

  _detectInstalledServicePort() {
    if (process.platform !== 'win32' || isPeshawarDev() || isLahoreDev()) return 0;
    try {
      const qc = execFileSync(getScExe(), ['qc', resolvePostgresServiceName()], {
        windowsHide: true,
        timeout: 4000,
        stdio: ['ignore', 'pipe', 'pipe'],
        encoding: 'utf8'
      });
      const match = qc.match(/-p\s+(\d+)/);
      const port = match ? parseInt(match[1], 10) : 0;
      return Number.isFinite(port) && port > 0 ? port : 0;
    } catch (_) {
      return 0;
    }
  }

  /**
   * INVARIANT: Windows Service (HospitalQMS-PostgreSQL) is the sole owner of PostgreSQL.
   * The application only connects; it NEVER stops the database engine.
   */
  _stopLocalService() {
    return false;
  }

  /**
   * Public method: Stop the PostgreSQL server if this instance started it.
   * STRICT INVARIANTS:
   *  - Applies ONLY to an exclusively owned development instance started by this process.
   *  - Must NEVER stop the installed PostgreSQL Windows service (HospitalQMS-PostgreSQL).
   *  - Must NEVER stop an existing externally managed instance.
   *  - Must NEVER stop a database serving the unattended backend.
   * If this process did not explicitly start PostgreSQL (_didStartPostgres === false),
   * this is a strict no-op.
   * @returns {boolean} true if stopped, false if not our responsibility
   */
  stopPostgres() {
    if (!this._didStartPostgres) {
      console.log('ℹ️ LocalPgPool: PostgreSQL was not started by this instance. Leaving it running.');
      return false;
    }

    // Defense-in-depth: Never stop if the product PostgreSQL Windows service is active
    try {
      const serviceName = resolvePostgresServiceName();
      const scOutput = execFileSync(getScExe(), ['query', serviceName], {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 3000,
        encoding: 'utf8'
      });
      if (scOutput.includes('STATE') && (scOutput.includes('RUNNING') || scOutput.includes('START_PENDING'))) {
        console.log(`ℹ️ LocalPgPool: ${serviceName} is running as a Windows service. Leaving it running.`);
        this._didStartPostgres = false;
        return false;
      }
    } catch (_) {
      // Service not installed or sc query error — expected in development
    }

    return this._stopLocalService();
  }

  /**
   * Initialize the connection pool.
   * Coalesces concurrent calls into a single in-flight Promise.
   * Returns true if initialization and connectivity check succeed.
   */
  initialize() {
    if (this._initPromise) {
      return this._initPromise;
    }
    this._initPromise = this._doInitialize().finally(() => {
      this._initPromise = null;
    });
    return this._initPromise;
  }

  /**
   * Forcibly destroys all active and idle client socket streams in a pool.
   * Ensures that dead or hung connections never prevent pool destruction or leak handles.
   * @param {Pool} pool
   */
  _forceDestroyPool(pool) {
    if (!pool) return;
    try {
      pool.removeAllListeners();
      pool.on('error', () => {}); // swallow late socket errors

      // Cancel pending acquisition requests
      if (Array.isArray(pool._pendingQueue)) {
        while (pool._pendingQueue.length > 0) {
          const item = pool._pendingQueue.shift();
          if (item && typeof item.callback === 'function') {
            try { item.callback(new Error('Connection pool was forcibly destroyed')); } catch (_) {}
          }
        }
      }

      // Collect all active and idle clients
      const allClients = [
        ...(Array.isArray(pool._clients) ? pool._clients : []),
        ...(Array.isArray(pool._idle) ? pool._idle : [])
      ];
      const seen = new Set();
      for (const client of allClients) {
        if (!client || seen.has(client)) continue;
        seen.add(client);
        try {
          client.removeAllListeners();
          client.on('error', () => {});
          if (client.connection && client.connection.stream && typeof client.connection.stream.destroy === 'function') {
            client.connection.stream.destroy();
          } else if (typeof client.end === 'function') {
            client.end();
          }
        } catch (_) {}
      }

      if (!pool.ending) {
        pool.end().catch(() => {});
      }
    } catch (_) {}
  }

  /**
   * Drains an obsolete pool with a bounded timeout.
   * If pool.end() does not complete in time, forcibly tears down all client sockets
   * so abandoned pools never accumulate across repeated reconnects.
   * @param {Pool} obsoletePool
   */
  async _drainPool(obsoletePool) {
    if (!obsoletePool) return;
    try {
      obsoletePool.removeAllListeners();
      obsoletePool.on('error', () => {});
    } catch (_) {}

    this._drainingPools.add(obsoletePool);

    try {
      let timeoutId;
      const timeoutPromise = new Promise((_, reject) => {
        timeoutId = setTimeout(() => reject(new Error('Pool drain timeout')), 1500);
      });
      await Promise.race([obsoletePool.end(), timeoutPromise]).finally(() => {
        if (timeoutId) clearTimeout(timeoutId);
      });
    } catch (_) {
      // Timeout or error: force-destroy client sockets immediately to ensure no leak
      this._forceDestroyPool(obsoletePool);
    } finally {
      this._drainingPools.delete(obsoletePool);
    }
  }

  /**
   * Internal connection pool initialization implementation.
   */
  async _doInitialize() {
    if (!this._startupBeganAt) {
      this._startupBeganAt = Date.now();
    }
    let creds = null;
    try {
      creds = this._loadCredentials();
    } catch (credErr) {
      this._lastError = credErr.message || String(credErr);
      this._isStartupInitializing = false;
      this._isAuthFailure = false;
      this._retriesExhausted = true;
      this._setState(PG_STATES.ERROR);
      console.error(`❌ LocalPgPool: Credential configuration error — ${this._lastError}`);
      return false;
    }

    if (!creds) {
      if (this._isTransientCredentialError && this._isWithinStartupGraceWindow()) {
        this._isStartupInitializing = true;
        this._isStartupUnavailability = true;
        this._lastError = this._credentialDiagnostic || 'PostgreSQL credentials temporarily busy';
        this._setState(PG_STATES.CONNECTING);
        this._scheduleReconnect({ isAuthError: false, isStartupGrace: true });
        return false;
      }
      this._isStartupInitializing = false;
      this._setState(PG_STATES.NOT_CONFIGURED);
      this._lastError = this._credentialDiagnostic || 'No PostgreSQL credentials found';
      console.log(`ℹ️ LocalPgPool: Not configured (${this._lastError})`);
      return false;
    }

    this._config = creds;
    this._retriesExhausted = false;
    const withinStartupGrace = !this._hasEverConnected && this._isWithinStartupGraceWindow();
    this._isStartupInitializing = withinStartupGrace;
    // Stay in ERROR during post-grace background reconnect probes so persistent
    // database failures do not oscillate between ERROR and CONNECTING.
    if (this._state !== PG_STATES.ERROR || withinStartupGrace) {
      this._setState(PG_STATES.CONNECTING);
    }
    console.log(`🔄 LocalPgPool: Connecting to PostgreSQL at ${creds.host}:${creds.port}/${creds.database}...`);

    // Guarantee no abandoned pools linger from previous reconnect attempts
    for (const p of this._drainingPools) {
      this._forceDestroyPool(p);
    }
    this._drainingPools.clear();

    // Safely dispose and drain obsolete pool before recreating
    if (this._pool) {
      const obsoletePool = this._pool;
      this._pool = null;
      await this._drainPool(obsoletePool);
    }

    const createPoolForCreds = (targetCreds) => {
      const pool = new Pool({
        host: targetCreds.host,
        port: targetCreds.port,
        database: targetCreds.database,
        user: targetCreds.user,
        password: targetCreds.password,
        max: 20,                         // Maximum pool size
        idleTimeoutMillis: 30000,        // Close idle clients after 30s
        connectionTimeoutMillis: 5000,   // Bounded connect timeout for responsive startup retries
        statement_timeout: 30000,        // Statement timeout 30s
      });
      // Handle pool errors (connection drops after connect)
      pool.on('error', (err) => {
        if (this._pool !== pool) return;
        this._lastError = err.message;
        if (!this._hasEverConnected && this._isWithinStartupGraceWindow()) {
          this._isStartupInitializing = true;
          this._setState(PG_STATES.CONNECTING);
          this._scheduleReconnect({ isAuthError: false, isStartupGrace: true });
          return;
        }
        console.error('❌ LocalPgPool: Unexpected pool error:', err.message);
        this._isStartupInitializing = false;
        this._setState(PG_STATES.ERROR);
        this._scheduleReconnect();
      });
      return pool;
    };

    try {
      // Create connection pool
      this._pool = createPoolForCreds(creds);

      // Verify connectivity with error classification
      let check = await this._verifyConnection();

      // If database is starting up or in recovery mode:
      // DO NOT launch any new database instance! Wait with bounded backoff while staying in CONNECTING.
      let recoveryAttempts = 0;
      const maxRecoveryAttempts = 15;
      while (check.status === 'RECOVERING' && recoveryAttempts < maxRecoveryAttempts) {
        recoveryAttempts++;
        console.log(`⏳ LocalPgPool: Database is recovering/starting. Awaiting ready state (attempt ${recoveryAttempts}/${maxRecoveryAttempts})...`);
        await new Promise(r => setTimeout(r, 1500));
        check = await this._verifyConnection();
      }

      // If database is confirmed stopped on loopback:
      // Note: Windows Service (HospitalQMS-PostgreSQL) is the sole owner of PostgreSQL.
      // The application only connects; it NEVER starts or stops the database engine directly.
      if (check.status === 'STOPPED' && (creds.host === '127.0.0.1' || creds.host === 'localhost')) {
        const started = this._requestInstalledServiceStart();
        const detectedPort = this._detectInstalledServicePort();
        if (detectedPort > 0 && detectedPort !== Number(creds.port)) {
          const originalPort = Number(creds.port);
          console.log(`ℹ️ LocalPgPool: Installed service is configured for port ${detectedPort}; ${creds.host}:${creds.port} refused the connection. Retrying on port ${detectedPort}.`);
          this._config.port = detectedPort;
          creds.port = detectedPort;
          const stalePool = this._pool;
          this._pool = createPoolForCreds(creds);
          if (stalePool) await this._drainPool(stalePool);
          check = await this._verifyConnection();
          if (check.status === 'CONNECTED') {
            this._detectedServicePortOverride = {
              basePort: originalPort,
              port: detectedPort,
              mtimeMs: this._lastCredentialsMtimeMs
            };
          }
        } else if (started) {
          console.log(`ℹ️ LocalPgPool: ${resolvePostgresServiceName()} start requested. Retrying when the port accepts connections.`);
        } else {
          console.log(`ℹ️ LocalPgPool: Database is not yet accepting connections on loopback. Awaiting PostgreSQL readiness (${resolvePostgresServiceName()}).`);
        }
      }

      if (check.status === 'CONNECTED') {
        this._hasEverConnected = true;
        this._isStartupInitializing = false;
        this._setState(PG_STATES.CONNECTED);
        this._connectedAt = new Date();
        this._lastError = null;
        this._reconnectAttempts = 0;
        this._graceAttempts = 0;
        this._postGraceReconnectAttempts = 0;
        this._authFailureAttempts = 0;
        this._retriesExhausted = false;
        this._isAuthFailure = false;
        this._isStartupUnavailability = false;
        this._liveHealthCache = { at: Date.now(), ok: true, latencyMs: this._latencyMs, error: null };
        console.log('✅ LocalPgPool: Connected successfully');
        return true;
      } else if (check.status === 'AUTH_ERROR') {
        this._isAuthFailure = true;
        this._isStartupUnavailability = false;
        this._isStartupInitializing = false;
        this._authFailureAttempts++;
        const maxAuthRetries = this._getMaxAuthFailureRetries();
        this._setState(PG_STATES.ERROR);
        console.error(`❌ LocalPgPool: Genuine authentication failure (invalid credentials, attempt ${this._authFailureAttempts}/${maxAuthRetries}) — ${this._lastError}`);
        if (this._authFailureAttempts < maxAuthRetries) {
          this._retriesExhausted = false;
          this._scheduleReconnect({ isAuthError: true });
        } else {
          this._retriesExhausted = true;
          console.error(`🛑 LocalPgPool: Bounded authentication retry limit (${maxAuthRetries}) reached. Holding ERROR state; will automatically retry if credentials file changes on disk.`);
          this._scheduleCredentialsWatchPoll();
        }
        return false;
      } else if ((check.status === 'STOPPED' || check.status === 'RECOVERING') && this._isWithinStartupGraceWindow()) {
        this._isAuthFailure = false;
        this._isStartupUnavailability = true;
        this._isStartupInitializing = true;
        this._retriesExhausted = false;
        this._setState(PG_STATES.CONNECTING);
        const elapsedSec = Math.round((Date.now() - this._startupBeganAt) / 1000);
        const graceSec = Math.round(this._getStartupGraceMs() / 1000);
        console.log(`⏳ LocalPgPool: PostgreSQL is still starting (${elapsedSec}s/${graceSec}s grace window) — retrying safely...`);
        this._scheduleReconnect({ isAuthError: false, isStartupGrace: true });
        return false;
      } else {
        this._isAuthFailure = false;
        this._isStartupUnavailability = !this._hasEverConnected;
        this._isStartupInitializing = false;
        this._retriesExhausted = false;
        this._setState(PG_STATES.ERROR);
        console.error(`❌ LocalPgPool: Database connection unavailable — ${this._lastError}`);
        this._scheduleReconnect({ isAuthError: false });
        return false;
      }
    } catch (err) {
      this._lastError = err.message || String(err);
      this._isStartupInitializing = false;
      this._setState(PG_STATES.ERROR);
      console.error(`❌ LocalPgPool: Initialization failed — ${this._lastError}`);
      this._scheduleReconnect();
      return false;
    }
  }

  /**
   * Verify that PostgreSQL is reachable with a lightweight query.
   * Classifies result into: CONNECTED | RECOVERING | AUTH_ERROR | STOPPED | UNKNOWN_ERROR
   * Distinguishes genuine invalid credentials from startup unavailability.
   * @returns {Promise<{ status: string, latencyMs?: number, isAuthFailure?: boolean, isStartupUnavailability?: boolean, error?: string }>}
   */
  /**
   * Fresh Isolated Environment guard: the connected database must carry this
   * instance's identity marker (written by the installer). Anything else (the previous
   * installation's database, another PostgreSQL on a reused port) is refused.
   * The default identity has no marker and is not checked.
   */
  async _verifyInstanceIdentity() {
    let inst;
    try {
      if (!(isUniversalProduct() || isLahoreProduct()) || isLahoreDev() || isPeshawarDev()) return { ok: true };
      inst = resolveActiveInstance();
    } catch (_) {
      return { ok: true };
    }
    if (!inst.isolated) return { ok: true };
    if (!inst.valid) {
      return { ok: false, error: `Installation identity unresolved: ${inst.error}. Refusing to use any database.` };
    }
    try {
      const res = await this._pool.query('SELECT instance_id FROM public.qms_installation_identity LIMIT 2');
      const ids = (res && res.rows ? res.rows : []).map((r) => String(r.instance_id || ''));
      if (ids.length === 1 && ids[0] === inst.instanceId) return { ok: true };
      return {
        ok: false,
        error: `Database identity mismatch: expected instance ${inst.instanceId}, database reports [${ids.join(', ') || 'none'}]. ` +
          'Refusing to use a database that belongs to another HitzQMS installation.'
      };
    } catch (err) {
      return {
        ok: false,
        error: `Database identity marker missing for instance ${inst.instanceId} (${err.code || err.message}). ` +
          'Refusing to use a database that was not created for this installation.'
      };
    }
  }

  async _verifyConnection() {
    try {
      const start = Date.now();
      const result = await this._pool.query('SELECT 1 AS ok');
      this._latencyMs = Date.now() - start;

      if (result && result.rows && result.rows[0] && result.rows[0].ok === 1) {
        const identity = await this._verifyInstanceIdentity();
        if (!identity.ok) {
          this._lastError = identity.error;
          console.error(`🛑 LocalPgPool: ${identity.error}`);
          return { status: 'IDENTITY_MISMATCH', isAuthFailure: false, isStartupUnavailability: false, error: this._lastError };
        }
        console.log(`✅ LocalPgPool: Connectivity verified (latency: ${this._latencyMs}ms)`);
        return { status: 'CONNECTED', latencyMs: this._latencyMs, isAuthFailure: false, isStartupUnavailability: false };
      }

      this._lastError = 'Unexpected query result from PostgreSQL';
      return { status: 'UNKNOWN_ERROR', error: this._lastError };
    } catch (err) {
      this._lastError = err.message || 'PostgreSQL unreachable';
      const msg = (err.message || '').toLowerCase();
      const code = err.code;

      // 1. Genuine authentication or catalog failure (PostgreSQL is running and rejected credentials)
      if (
        code === '28P01' || // invalid_password
        code === '28000' || // invalid_authorization_specification
        code === '3D000' || // invalid_catalog_name
        code === '28006' ||
        msg.includes('password authentication failed') ||
        (msg.includes('role') && msg.includes('does not exist'))
      ) {
        return {
          status: 'AUTH_ERROR',
          isAuthFailure: true,
          isStartupUnavailability: false,
          error: this._lastError
        };
      }

      // 2. Recovering / starting up (PostgreSQL is in the process of starting up)
      if (
        code === '57P03' || // cannot_connect_now
        msg.includes('recovery mode') ||
        msg.includes('not yet accepting connections') ||
        msg.includes('starting up') ||
        msg.includes('shutting down')
      ) {
        console.log(`⏳ LocalPgPool: PostgreSQL is starting up / in recovery mode (${this._lastError}).`);
        return {
          status: 'RECOVERING',
          isAuthFailure: false,
          isStartupUnavailability: true,
          error: this._lastError
        };
      }

      // 3. Socket / Refused / Stopped / Connect Timeout (Temporary service unavailability or reboot)
      if (
        code === 'ECONNREFUSED' ||
        code === 'ETIMEDOUT' ||
        code === 'ENOTFOUND' ||
        code === 'ECONNRESET' ||
        code === '57P01' ||
        code === '57P02' ||
        msg.includes('econnrefused') ||
        msg.includes('connection timeout') ||
        msg.includes('timeout expired') ||
        msg.includes('connection terminated unexpectedly') ||
        msg.includes('etimedout')
      ) {
        return {
          status: 'STOPPED',
          isAuthFailure: false,
          isStartupUnavailability: true,
          error: this._lastError
        };
      }

      console.error(`❌ LocalPgPool: Connectivity check failed — ${this._lastError}`);
      return {
        status: 'UNKNOWN_ERROR',
        isAuthFailure: false,
        isStartupUnavailability: true,
        error: this._lastError
      };
    }
  }

  /**
   * Schedule a reconnection attempt with bounded exponential backoff.
   * Distinguishes auth error backoff from temporary startup unavailability backoff.
   * @param {Object} [options]
   * @param {boolean} [options.isAuthError]
   */
  _scheduleReconnect(options = {}) {
    if (this._reconnectTimer) return;

    this._reconnectAttempts++;
    const isAuth = options.isAuthError || this._isAuthFailure;
    const isStartupGrace = Boolean(options.isStartupGrace && this._isWithinStartupGraceWindow());
    let delay;
    if (isStartupGrace) {
      this._graceAttempts++;
      delay = 1000;
    } else if (isAuth) {
      delay = Math.min(2000 * Math.pow(2, Math.max(0, this._authFailureAttempts - 1)), 10000);
    } else {
      this._postGraceReconnectAttempts++;
      // Smooth bounded exponential backoff after grace window: 2s -> 4s -> 8s -> 15s -> 30s
      delay = Math.min(
        2000 * Math.pow(2, Math.max(0, this._postGraceReconnectAttempts - 1)),
        this._maxReconnectDelay
      );
    }

    if (isStartupGrace) {
      console.log(`⏳ LocalPgPool: Retrying PostgreSQL startup check in ${delay}ms (grace attempt ${this._graceAttempts})`);
    } else {
      console.log(`🔄 LocalPgPool: Scheduling reconnect in ${delay}ms (attempt ${this._reconnectAttempts}, isAuthFailure: ${isAuth})`);
    }

    this._reconnectTimer = setTimeout(async () => {
      this._reconnectTimer = null;
      try {
        await this.initialize();
      } catch (err) {
        console.error('❌ LocalPgPool: Reconnect attempt failed:', err.message);
      }
    }, delay);
    if (typeof this._reconnectTimer.unref === 'function') {
      this._reconnectTimer.unref();
    }
  }

  /**
   * Low-cost credentials file change watcher used after auth retries are exhausted.
   * Does not hammer PostgreSQL with invalid credentials; immediately triggers one
   * fresh initialize() cycle if credentials.json is updated on disk (e.g., installer repair).
   */
  _scheduleCredentialsWatchPoll() {
    if (this._reconnectTimer || !this._lastCredentialsPath) return;
    const pollMs = Math.max(1000, Math.min(Number(process.env.QMS_DB_CRED_WATCH_MS) || 3000, 15000));
    this._reconnectTimer = setTimeout(async () => {
      this._reconnectTimer = null;
      if (this.isConnected() || !this._isAuthFailure) return;
      if (this._hasCredentialsFileChangedOnDisk()) {
        console.log(`🔄 LocalPgPool: Detected updated credentials file on disk (${this._lastCredentialsPath}); retrying PostgreSQL authentication...`);
        this._authFailureAttempts = 0;
        this._retriesExhausted = false;
        try {
          await this.initialize();
        } catch (err) {
          console.error('❌ LocalPgPool: Credentials-reload reconnect failed:', err.message);
        }
        return;
      }
      this._scheduleCredentialsWatchPoll();
    }, pollMs);
    if (typeof this._reconnectTimer.unref === 'function') {
      this._reconnectTimer.unref();
    }
  }

  /**
   * Bounded live PostgreSQL connectivity probe for /api/health.
   * Coalesces concurrent probes and caches positive results briefly (default 1500ms)
   * so /api/health never reports false healthy when PostgreSQL stops, while avoiding
   * query storms under rapid polling.
   */
  async verifyLiveConnectivity(options = {}) {
    const cacheTtlMs = Number.isFinite(Number(options.cacheTtlMs)) ? Number(options.cacheTtlMs) : 1500;
    const timeoutMs = Number.isFinite(Number(options.timeoutMs)) ? Number(options.timeoutMs) : 2500;

    if (!this.isConnected() || !this._pool) {
      return {
        ok: false,
        latencyMs: null,
        error: this._lastError || `Local PostgreSQL not connected (state: ${this._state})`
      };
    }

    const now = Date.now();
    if (!options.force && this._liveHealthCache.ok && (now - this._liveHealthCache.at) < cacheTtlMs) {
      return { ok: true, latencyMs: this._liveHealthCache.latencyMs, error: null, cached: true };
    }

    if (this._liveHealthPromise) {
      return this._liveHealthPromise;
    }

    const poolRef = this._pool;
    this._liveHealthPromise = (async () => {
      const started = Date.now();
      let timer = null;
      try {
        const timeoutPromise = new Promise((_, reject) => {
          timer = setTimeout(() => {
            const err = new Error(`PostgreSQL health probe timed out after ${timeoutMs}ms`);
            err.code = 'ETIMEDOUT';
            reject(err);
          }, timeoutMs);
        });
        await Promise.race([poolRef.query('SELECT 1 AS ok'), timeoutPromise]);
        const latencyMs = Date.now() - started;
        this._latencyMs = latencyMs;
        this._liveHealthCache = { at: Date.now(), ok: true, latencyMs, error: null };
        return { ok: true, latencyMs, error: null, cached: false };
      } catch (err) {
        const message = (err && err.message) || 'PostgreSQL live health probe failed';
        this._liveHealthCache = { at: Date.now(), ok: false, latencyMs: null, error: message };
        if (this._pool === poolRef) {
          this._lastError = message;
          if (this._state === PG_STATES.CONNECTED) {
            console.warn(`⚠️ LocalPgPool: Live health probe failed (${message}) — transitioning to ERROR and scheduling reconnect`);
            this._setState(PG_STATES.ERROR);
            this._scheduleReconnect({ isAuthError: false });
          }
        }
        return { ok: false, latencyMs: null, error: message, cached: false };
      } finally {
        if (timer) clearTimeout(timer);
        this._liveHealthPromise = null;
      }
    })();

    return this._liveHealthPromise;
  }

  /**
   * Health report for API endpoints.
   * SECURITY: No passwords or connection strings included.
   */
  async getHealthReport() {
    const isInitializing = this.isInitializing();
    const report = {
      provider: 'local_postgresql',
      status: this._state,
      connected: this.isConnected(),
      configured: this.isConfigured(),
      initializing: isInitializing,
      isInitializing,
      isOfflineMode: false,
      latencyMs: null,
      connectedAt: this._connectedAt ? this._connectedAt.toISOString() : null,
      lastError: isInitializing ? null : this._lastError,
      isAuthFailure: Boolean(this._isAuthFailure),
      isStartupUnavailability: Boolean(this._isStartupUnavailability),
      abandonedPoolsCount: this._drainingPools.size,
      timestamp: new Date().toISOString(),
    };

    // Measure live latency if connected
    if (this.isConnected() && this._pool) {
      try {
        const start = Date.now();
        await this._pool.query('SELECT 1');
        report.latencyMs = Date.now() - start;
        this._latencyMs = report.latencyMs;
      } catch (err) {
        report.connected = false;
        report.status = PG_STATES.ERROR;
        report.lastError = 'Health probe failed';
      }
    }

    return report;
  }

  /**
   * Graceful shutdown — drain and close pool.
   */
  async close() {
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
    for (const p of this._drainingPools) {
      this._forceDestroyPool(p);
    }
    this._drainingPools.clear();
    if (this._pool) {
      const p = this._pool;
      this._pool = null;
      await this._drainPool(p);
    }
    this._isStartupInitializing = false;
    this._setState(PG_STATES.DISCONNECTED);
    this._connectedAt = null;
    console.log('🛑 LocalPgPool: Connection pool closed');
  }

  // ──── Internal helpers ────

  _setState(newState) {
    if (this._state !== newState) {
      const oldState = this._state;
      this._state = newState;
      this.emit('stateChange', newState, oldState);
    }
  }
}

// Singleton instance
const localPgPool = new LocalPgPool();

module.exports = localPgPool;
module.exports.PG_STATES = PG_STATES;
module.exports.resolveDatabasePort = resolveDatabasePort;
module.exports.LocalPgPool = LocalPgPool;
