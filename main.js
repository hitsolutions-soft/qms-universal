const { app, BrowserWindow, shell, ipcMain, dialog, powerSaveBlocker, powerMonitor, screen } = require('electron');
const path = require('path');
const http = require('http');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { resolveDatabasePort } = require('./backend/config/databasePort');
const {
  isPeshawarDev,
  isLahoreDev,
  isUniversalProduct,
  isLahoreProduct,
  applyUniversalProductDefaults,
  applyLahoreProductDefaults,
  getQmsDataDir,
  getUniversalProgramDataDir,
  getUniversalPgServiceName,
  getUniversalBackendTaskName,
  getLahoreProgramDataDir,
  getBranch1ProgramDataDir,
  assertSafePeshawarHttpPort,
  assertSafeLahoreHttpPort,
  resolveLahoreInstallationHttpPort,
  assertNotBranch1Path,
  assertNotForeignBranchPath,
  getPeshawarDefaults,
  getLahoreDefaults,
  PESHAWAR_DEFAULT_HTTP_PORT,
  LAHORE_DEFAULT_HTTP_PORT,
  UNIVERSAL_DEFAULT_HTTP_PORT,
  UNIVERSAL_PG_SERVICE,
  UNIVERSAL_BACKEND_TASK,
} = require('./backend/config/qmsRuntimePaths');
const {
  resolveActiveInstance,
  getInstanceUserDataDir,
} = require('./backend/config/qmsInstance');

// Capture genuine explicit OS/parent QMS_DISABLE_CLOUD_SYNC override BEFORE applying
// defaults or loading dev .env so Electron child spawns never mistake a cached default
// for an administrator override.
const explicitOsDisableCloudSync = (
  process.env.QMS_DISABLE_CLOUD_SYNC !== undefined &&
  String(process.env.QMS_DISABLE_CLOUD_SYNC).trim() !== ''
) ? String(process.env.QMS_DISABLE_CLOUD_SYNC).trim() : undefined;

// Apply universal QMS product defaults before path resolution.
applyUniversalProductDefaults(process.env);

// Unconditionally scrub all legacy SUPABASE_* variables from an environment object so neither
// Electron's main process nor any spawned child process retains Supabase credentials.
function scrubSupabaseEnv(targetEnv) {
  if (!targetEnv || typeof targetEnv !== 'object') return targetEnv;
  for (const envKey of Object.keys(targetEnv)) {
    if (/^SUPABASE_/i.test(envKey)) {
      delete targetEnv[envKey];
    }
  }
  return targetEnv;
}
scrubSupabaseEnv(process.env);
const {
  discoverQmsServers,
  isLoopbackHost,
  getDiscoveryPort,
  resolveBranchKey,
  validateQmsHealth,
} = require('./backend/utils/qmsLanDiscovery');
const {
  getNetworkInterfacesInfo,
  getServerIP: getSharedServerIP,
} = require('./backend/utils/networkInfo');
const {
  evaluateAppOrigin,
  isAllowedAppOrigin: isAllowedAppOriginPure,
} = require('./ipcSenderAuth');

// ── Isolated QMS Development (QMS-Dev) / legacy branch dev bootstrap ──────────
// Must run before any ProgramData / Branch 1 path resolution.
// Prefer .qms-dev when present; otherwise safely reuse existing .lahore-dev without moving PGDATA or DPAPI vaults.
const qmsDevCanonicalDir = path.join(__dirname, '.qms-dev');
const lahoreDevDir = path.join(__dirname, '.lahore-dev');
const activeQmsDevDir = fs.existsSync(path.join(qmsDevCanonicalDir, 'runtime'))
  ? qmsDevCanonicalDir
  : lahoreDevDir;
const unpackagedLahoreAuto =
  !app.isPackaged &&
  fs.existsSync(path.join(activeQmsDevDir, 'runtime')) &&
  !process.argv.includes('--peshawar-dev');
// Packaged builds must never inherit developer isolation flags from the shell.
if (app.isPackaged) {
  delete process.env.QMS_DEV;
  delete process.env.QMS_DEV_LABEL;
  delete process.env.QMS_DEV_USER_DATA;
  delete process.env.QMS_LAHORE_DEV;
  delete process.env.QMS_PESHAWAR_DEV;
  delete process.env.QMS_RUNTIME_ROOT;
  delete process.env.QMS_LAHORE_USER_DATA;
  delete process.env.QMS_PESHAWAR_USER_DATA;
  // The installed desktop app follows the installer's active-instance pointer only.
  delete process.env.QMS_INSTANCE_ID;
}

const isLahoreDevMode =
  !app.isPackaged && (isLahoreDev() || process.argv.includes('--qms-dev') || process.argv.includes('--lahore-dev') || unpackagedLahoreAuto);
const isPeshawarDevMode = !isLahoreDevMode && !app.isPackaged && (isPeshawarDev() || process.argv.includes('--peshawar-dev'));
if (isLahoreDevMode) {
  if (!process.env.QMS_RUNTIME_ROOT) {
    process.env.QMS_RUNTIME_ROOT = path.join(activeQmsDevDir, 'runtime');
  }
  if (!process.env.QMS_DEV_USER_DATA && !process.env.QMS_LAHORE_USER_DATA) {
    const defaultUserData = path.join(activeQmsDevDir, 'electron-user-data');
    process.env.QMS_DEV_USER_DATA = defaultUserData;
    process.env.QMS_LAHORE_USER_DATA = defaultUserData;
  }
  // Authoritative runtime .env (single source) — load before backend spawn.
  // Clear empty-string QMS_DISABLE_CLOUD_SYNC so dotenv can populate persisted settings.
  if (process.env.QMS_DISABLE_CLOUD_SYNC !== undefined && String(process.env.QMS_DISABLE_CLOUD_SYNC).trim() === '') {
    delete process.env.QMS_DISABLE_CLOUD_SYNC;
  }
  try {
    const runtimeEnvPath = path.join(process.env.QMS_RUNTIME_ROOT, '.env');
    if (fs.existsSync(runtimeEnvPath)) {
      const dotenvResult = require('dotenv').config({ path: runtimeEnvPath, override: false });
      if (dotenvResult && dotenvResult.parsed) {
        scrubSupabaseEnv(dotenvResult.parsed);
      }
    }
  } catch (_) { }
  scrubSupabaseEnv(process.env);
  if (!process.env.PORT) process.env.PORT = String(LAHORE_DEFAULT_HTTP_PORT);
  if (!process.env.LOCAL_PG_PORT) process.env.LOCAL_PG_PORT = String(getLahoreDefaults().dbPort);
  process.env.QMS_DEV = '1';
  process.env.QMS_DEV_LABEL = process.env.QMS_DEV_LABEL || 'QMS-Dev';
  process.env.QMS_LAHORE_DEV = '1';
  process.env.QMS_UNIVERSAL_PRODUCT = process.env.QMS_UNIVERSAL_PRODUCT || '1';
  process.env.QMS_BRANCH_KEY = process.env.QMS_BRANCH_KEY || 'qms-dev';
  if (process.env.QMS_DISABLE_CLOUD_SYNC === undefined || String(process.env.QMS_DISABLE_CLOUD_SYNC).trim() === '') {
    process.env.QMS_DISABLE_CLOUD_SYNC = '1';
  }
  const lahoreUserData = process.env.QMS_DEV_USER_DATA
    || process.env.QMS_LAHORE_USER_DATA
    || process.argv.find(a => a.startsWith('--user-data-dir='))?.split('=')[1];
  if (!lahoreUserData || !process.env.QMS_RUNTIME_ROOT) {
    console.error('❌ QMS-Dev requires QMS_RUNTIME_ROOT and QMS_DEV_USER_DATA. Run: npm run dev:qms:init-db once, then npm start');
    app.exit(1);
  }
  try {
    assertNotForeignBranchPath(process.env.QMS_RUNTIME_ROOT, 'QMS_RUNTIME_ROOT');
    assertNotForeignBranchPath(lahoreUserData, 'QMS-Dev userData');
    getQmsDataDir();
  } catch (isoErr) {
    console.error(`❌ ${isoErr.message}`);
    app.exit(1);
  }
  app.name = 'hitzqms-dev';
  if (!fs.existsSync(lahoreUserData)) fs.mkdirSync(lahoreUserData, { recursive: true });
  app.setPath('userData', path.resolve(lahoreUserData));
} else if (isPeshawarDevMode) {
  process.env.QMS_PESHAWAR_DEV = '1';
  if (!process.env.QMS_DISABLE_CLOUD_SYNC) {
    process.env.QMS_DISABLE_CLOUD_SYNC = '1';
  }
  const peshawarUserData = process.env.QMS_PESHAWAR_USER_DATA
    || process.argv.find(a => a.startsWith('--user-data-dir='))?.split('=')[1];
  if (!peshawarUserData || !process.env.QMS_RUNTIME_ROOT) {
    console.error('❌ QMS_PESHAWAR_DEV requires QMS_RUNTIME_ROOT and QMS_PESHAWAR_USER_DATA. Use: npm run dev:peshawar');
    app.exit(1);
  }
  try {
    assertNotBranch1Path(process.env.QMS_RUNTIME_ROOT, 'QMS_RUNTIME_ROOT');
    assertNotBranch1Path(peshawarUserData, 'Peshawar userData');
    getQmsDataDir(); // fail closed if root missing/invalid
  } catch (isoErr) {
    console.error(`❌ ${isoErr.message}`);
    app.exit(1);
  }
  app.name = 'hitzqms-ibcc-peshawar-dev';
  if (!fs.existsSync(peshawarUserData)) fs.mkdirSync(peshawarUserData, { recursive: true });
  app.setPath('userData', path.resolve(peshawarUserData));
}

// Final unconditional startup scrub before creating windows or spawning any child processes.
scrubSupabaseEnv(process.env);

const isIsolatedDevMode = isLahoreDevMode || isPeshawarDevMode;

// Packaged HitzQMS Universal uses a dedicated %APPDATA%\HitzQMS userData directory
// isolated from legacy v1 installs (which used port 5000).
// A Fresh Isolated Environment gets its own profile (%APPDATA%\HitzQMS-Instances\<id>) so
// the previous installation's saved server URL, port, device role and session are not reused.
if (app.isPackaged && isUniversalProduct() && !isLahoreDevMode && !isPeshawarDevMode) {
  const packagedUserData = getInstanceUserDataDir(app.getPath('appData')) || path.join(app.getPath('appData'), 'HitzQMS');
  try {
    if (!fs.existsSync(packagedUserData)) fs.mkdirSync(packagedUserData, { recursive: true });
    app.setPath('userData', packagedUserData);
  } catch (userDataErr) {
    console.error(`Failed to initialize HitzQMS userData: ${userDataErr.message}`);
  }
}

function isolatedDefaultHttpPort() {
  if (isLahoreProduct()) return LAHORE_DEFAULT_HTTP_PORT;
  if (isPeshawarDevMode) return PESHAWAR_DEFAULT_HTTP_PORT;
  return 5000;
}

function lahoreServerPort(rawPort) {
  return resolveLahoreInstallationHttpPort(rawPort, process.env);
}

// Keep the persisted endpoint and the actual listener on one authoritative port.
// Older shared Electron profiles may contain http://127.0.0.1:5000; that URL must
// not survive when this packaged Lahore product resolves its port to 5200 (or a
// later installer-selected 520x port).
function buildQmsServerUrl(preferredUrl, host, port) {
  const cleanHost = String(host || '').trim();
  if (!cleanHost) return '';
  const numericPort = Number(port);
  const effectivePort = Number.isFinite(numericPort) && numericPort > 0
    ? numericPort
    : isolatedDefaultHttpPort();
  const displayHost = cleanHost.includes(':') && !cleanHost.startsWith('[')
    ? `[${cleanHost}]`
    : cleanHost;

  try {
    const parsed = new URL(String(preferredUrl || ''));
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      const preferredPort = parsed.port
        ? Number(parsed.port)
        : (parsed.protocol === 'https:' ? 443 : 80);
      if (preferredPort === effectivePort) {
        return `${parsed.protocol}//${displayHost}:${effectivePort}`;
      }
    }
  } catch (_) {
    // Fall through to the canonical HTTP endpoint below.
  }
  return `http://${displayHost}:${effectivePort}`;
}

function assertIsolatedHttpPort(port) {
  if (isLahoreDevMode) return assertSafeLahoreHttpPort(port);
  if (isPeshawarDevMode) return assertSafePeshawarHttpPort(port);
  return Number(port);
}

function isolatedDevBanner(version) {
  const ver = version || require('./package.json').version || '2.0.3';
  if (isLahoreDevMode) return `IBCC Lahore — Development (v${ver})`;
  if (isPeshawarDevMode) return `IBCC Peshawar — Development (v${ver})`;
  return null;
}

// ── Setup Preview Isolation ──────────────────────────────────────────────────
// When QMS_SETUP_PREVIEW=1 or passed via arguments, use a separate app identity
// and userData path so the preview Electron instance does not conflict with operational.
const previewArgIndex = process.argv.findIndex(arg => arg.startsWith('--user-data-dir='));
const previewDirFromArg = previewArgIndex !== -1 ? process.argv[previewArgIndex].split('=')[1] : null;
const isSetupPreview = process.env.QMS_SETUP_PREVIEW === '1' || process.argv.includes('--setup-preview');
const previewConfigDir = process.env.QMS_PREVIEW_CONFIG_DIR || previewDirFromArg;

if (!isIsolatedDevMode && isSetupPreview && previewConfigDir) {
  app.name = 'hospital-qms-setup-preview';
  app.setPath('userData', path.resolve(previewConfigDir));
}

const isAudioTest = process.env.QMS_AUDIO_TEST === '1' || process.argv.includes('--test-audio-unattended');
if (!isIsolatedDevMode && isAudioTest) {
  app.name = 'hospital-qms-audio-test';
  const audioTestDir = path.join(__dirname, 'scratch', 'temp_audio_test_userdata');
  if (!fs.existsSync(audioTestDir)) fs.mkdirSync(audioTestDir, { recursive: true });
  app.setPath('userData', audioTestDir);
}

let mainWindow = null;
const trustedKioskWindows = new Set();
let serverStarted = false;
let systemServiceUnavailable = false;
const launchSessionId = typeof crypto.randomUUID === 'function' ? crypto.randomUUID() : ('launch_' + Date.now() + '_' + crypto.randomBytes(8).toString('hex'));

/**
 * Determine whether the running Electron GUI process is a packaged production server build
 * whose backend MUST run exclusively as the NT AUTHORITY\SYSTEM Scheduled Task
 * (HitzQMS-Backend) and NEVER via interactive-user startBackend() fallback.
 */
function isPackagedSystemBackendRequired({
  isPackaged = Boolean(app && app.isPackaged),
  isLahore = isLahoreProduct(),
  isIsolatedDev = isIsolatedDevMode,
  isClientPkg = isClientPackageBuild()
} = {}) {
  return Boolean(isPackaged && isLahore && !isIsolatedDev && !isClientPkg);
}
process.env.QMS_LAUNCH_SESSION_ID = launchSessionId;

// Helper to generate unique device ID
function generateDeviceId() {
  if (typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return 'qms_dev_' + Date.now() + '_' + Math.random().toString(36).substring(2, 9);
}

/** Installation mode (server hosts DB; client connects to Main Server). Distinct from deviceRole. */
const WORKSTATION_DEVICE_ROLES = new Set(['counter', 'dispenser', 'reception', 'waiting', 'department']);

function getMachineProgramDataDir() {
  try {
    if (isIsolatedDevMode) return getQmsDataDir();
  } catch (_) { }
  if (isLahoreProduct()) return getLahoreProgramDataDir();
  return getBranch1ProgramDataDir();
}

function readInstallerInstallationMode() {
  if (isClientPackageBuild()) return 'client';
  if (isIsolatedDevMode) return 'server';
  try {
    const installModeFile = path.join(getMachineProgramDataDir(), 'installation-mode.txt');
    if (fs.existsSync(installModeFile)) {
      const modeContent = fs.readFileSync(installModeFile, 'utf8').trim().toLowerCase();
      if (modeContent === 'client') return 'client';
      if (modeContent === 'server') return 'server';
    }
  } catch (_) { }
  // Unpackaged / setup-preview: no NSIS lock — first-run wizard may offer all roles.
  if (!app.isPackaged) return null;
  return null;
}

function readLocalWorkstationEnabledMarker() {
  try {
    const marker = path.join(getMachineProgramDataDir(), 'local-workstation.enabled');
    if (fs.existsSync(marker)) {
      const raw = fs.readFileSync(marker, 'utf8').trim().toLowerCase();
      return raw === '1' || raw === 'true' || raw === 'yes' || raw === '';
    }
  } catch (_) { }
  return false;
}

function normalizeDeviceRole(rawRole, installationMode) {
  const role = String(rawRole || '').trim().toLowerCase();
  if (role === 'server' || WORKSTATION_DEVICE_ROLES.has(role)) return role;
  // Legacy sentinel used when a workstation package has not finished first-run role selection.
  if (role === 'client') return 'client';
  if (installationMode === 'client') return 'client';
  return 'server';
}

function isWorkstationRole(role) {
  return WORKSTATION_DEVICE_ROLES.has(String(role || '').trim().toLowerCase()) || String(role || '').trim().toLowerCase() === 'client';
}

/**
 * Combined Main Server + Local Workstation: installationMode stays "server"
 * (hosts PostgreSQL/Express/Socket.IO) while deviceRole is a local UI role.
 * Loopback http://127.0.0.1:ACTUAL_PORT is the supported same-machine URL.
 */
function isCombinedLocalWorkstation(config) {
  if (!config || typeof config !== 'object') return false;
  const mode = String(config.installationMode || readInstallerInstallationMode() || '').toLowerCase();
  if (mode === 'client') return false;
  if (isClientPackageBuild()) return false;
  const role = String(config.deviceRole || '').trim().toLowerCase();
  if (WORKSTATION_DEVICE_ROLES.has(role)) return true;
  return Boolean(config.localWorkstationEnabled || config.allowSameMachine);
}

// Strip sensitive database credentials or secrets from device config
function sanitizeConfig(config) {
  if (!config || typeof config !== 'object') return {};
  const sanitized = { ...config };
  delete sanitized.mongoUri;
  delete sanitized.mongodbUri;
  delete sanitized.supabaseKey;
  delete sanitized.supabaseServiceKey;
  delete sanitized.supabaseUrl;
  delete sanitized.password;
  delete sanitized.adminPassword;
  delete sanitized.dbPassword;
  delete sanitized.jwtSecret;
  delete sanitized.accessToken;
  delete sanitized.refreshToken;
  return sanitized;
}

// Path to persistent local configuration file in AppData
function getConfigFilePath() {
  // Peshawar / preview modes use isolated config directories — never Branch 1 AppData
  const configDir = isIsolatedDevMode
    ? app.getPath('userData')
    : ((isSetupPreview && process.env.QMS_PREVIEW_CONFIG_DIR)
      ? process.env.QMS_PREVIEW_CONFIG_DIR
      : app.getPath('userData'));
  if (!fs.existsSync(configDir)) {
    fs.mkdirSync(configDir, { recursive: true });
  }
  const configPath = path.join(configDir, 'qms-config.json');
  if (!fs.existsSync(configPath)) importLegacyV1ClientConfig(configPath);
  return configPath;
}

/** v1 Main Servers listened on 5000-5015 (client default 5100); v2 Main Servers use 5200-5215. */
function mapLegacyV1HttpPort(rawPort) {
  const n = Number(rawPort);
  if (n === 5100) return 5200;
  if (n >= 5000 && n <= 5015) return 5200 + (n - 5000);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/**
 * In-place upgrade from v1 (1.0.x, "HitzQMS-IBCC-Peshawar" / "-Client"): v1 kept per-user settings in
 * %APPDATA%\<v1 product>\qms-config.json. On the first start of v2 for this Windows user, carry over
 * the Main Server address, the device role and the device identity (deviceId), so the workstation
 * keeps its approved entry in registered_workstations instead of appearing as a new device.
 * Runs once (only while v2 has no qms-config.json); the v1 file is only read.
 */
let legacyV1ImportAttempted = false;
function importLegacyV1ClientConfig(targetPath) {
  if (legacyV1ImportAttempted) return false;
  legacyV1ImportAttempted = true;
  try {
    if (!app.isPackaged || isIsolatedDevMode || isSetupPreview) return false;
    if (getInstanceUserDataDir(app.getPath('appData'))) return false; // Fresh Isolated Environment: never reuse
    const appData = app.getPath('appData');
    for (const dirName of ['Hospital Queue Management System', 'hospital-queue-management-system']) {
      const legacyPath = path.join(appData, dirName, 'qms-config.json');
      if (!fs.existsSync(legacyPath)) continue;
      const legacy = JSON.parse(fs.readFileSync(legacyPath, 'utf8').replace(/^﻿/, ''));
      if (!legacy || typeof legacy !== 'object') continue;
      const port = mapLegacyV1HttpPort(legacy.serverPort);
      const host = String(legacy.serverHost || '').trim();
      const imported = sanitizeConfig({
        setupCompleted: Boolean(legacy.setupCompleted),
        deviceRole: legacy.deviceRole || undefined,
        serverHost: host,
        serverPort: port || undefined,
        serverUrl: host && port ? buildQmsServerUrl('', host, port) : '',
        deviceId: legacy.deviceId || undefined,
        hospitalName: legacy.hospitalName || '',
        allowSameMachine: Boolean(legacy.allowSameMachine),
        migratedFromLegacy: { source: legacyPath, legacyServerPort: Number(legacy.serverPort) || null, migratedAt: new Date().toISOString() },
      });
      for (const k of Object.keys(imported)) if (imported[k] === undefined) delete imported[k];
      fs.writeFileSync(targetPath, JSON.stringify(imported, null, 2), 'utf8');
      logMsg(`✅ Imported v1 settings from ${legacyPath} (server ${imported.serverUrl || '(not set)'}, role ${imported.deviceRole || '(not set)'}, device id kept).`);
      return true;
    }
  } catch (err) {
    logMsg(`⚠️ Could not import v1 settings: ${err.message}`, true);
  }
  return false;
}

// Shared Ethernet/Wi-Fi interface scoring (never assume Windows' first adapter is correct).
// getNetworkInterfacesInfo is imported from backend/utils/networkInfo.js.

// Get primary local IPv4 address dynamically using scored ranking
function getPrimaryIp() {
  const netInfo = getNetworkInterfacesInfo();
  return netInfo.primaryIp || getSharedServerIP() || '127.0.0.1';
}

// Load persistent local configuration
function loadAppConfig() {
  // 1. Check machine-wide runtime configuration (Lahore ProgramData or Branch 1).
  //    Isolated branch development MUST NOT read Branch 1 ProgramData.
  let machineConfig = {};
  if (!isIsolatedDevMode) {
    try {
      const runtimeConfigPath = path.join(getMachineProgramDataDir(), 'qms-runtime.json');
      if (fs.existsSync(runtimeConfigPath)) {
        const rawRuntime = fs.readFileSync(runtimeConfigPath, 'utf8').replace(/^\uFEFF/, '');
        machineConfig = JSON.parse(rawRuntime);
      }
    } catch (_) { }
  } else {
    try {
      const isolatedRuntime = path.join(getQmsDataDir(), 'qms-runtime.json');
      if (fs.existsSync(isolatedRuntime)) {
        machineConfig = JSON.parse(fs.readFileSync(isolatedRuntime, 'utf8').replace(/^\uFEFF/, ''));
      }
    } catch (_) { }
  }

  // 2. Installation mode from NSIS (server hosts DB; client never does).
  // deviceRole is separate and may be dispenser/counter/reception/waiting/department.
  const detectedMode = readInstallerInstallationMode();
  const installationMode = detectedMode
    || (machineConfig.installationMode === 'client' || machineConfig.role === 'client'
      ? 'client'
      : (machineConfig.installationMode === 'server' || machineConfig.role === 'server'
        ? 'server'
        : (app.isPackaged ? 'server' : 'server')));

  const defaultHost = installationMode === 'client' ? (machineConfig.serverHost || '') : '127.0.0.1';
  // Client packages for this product line use the Peshawar HTTP default as a UI/seed hint only.
  // Discovery always advertises the Main Server's actual listening port — never hard-require 5100/5000.
  const configuredDefaultPort = process.env.PORT
    ? Number(process.env.PORT)
    : (machineConfig.serverPort
      ? Number(machineConfig.serverPort)
      : (isIsolatedDevMode || installationMode === 'client' || isClientPackageBuild() || isLahoreProduct()
        ? isolatedDefaultHttpPort()
        : (isSetupPreview ? 5001 : 5000)));
  const defaultPort = lahoreServerPort(configuredDefaultPort);
  if (isIsolatedDevMode) {
    try {
      assertIsolatedHttpPort(defaultPort);
    } catch (e) {
      logMsg(`❌ ${e.message}`, true);
      throw e;
    }
  }

  try {
    const filePath = getConfigFilePath();
    if (fs.existsSync(filePath)) {
      const content = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
      const parsed = JSON.parse(content);
      let host = parsed.serverHost || (installationMode === 'client' ? (machineConfig.serverHost || '') : defaultHost);
      const port = lahoreServerPort(parsed.serverPort || defaultPort);
      // Preserve granular workstation roles; never coerce dispenser/counter/etc. back to "client".
      let role = normalizeDeviceRole(
        parsed.deviceRole || machineConfig.deviceRole || machineConfig.role || (installationMode === 'client' ? 'client' : 'server'),
        installationMode
      );
      if (installationMode === 'client' && role === 'server') {
        role = WORKSTATION_DEVICE_ROLES.has(String(parsed.deviceRole || '').toLowerCase())
          ? String(parsed.deviceRole).toLowerCase()
          : 'client';
      }
      const localWorkstationEnabled = Boolean(
        parsed.localWorkstationEnabled
        || machineConfig.localWorkstationEnabled
        || readLocalWorkstationEnabledMarker()
        || (installationMode === 'server' && WORKSTATION_DEVICE_ROLES.has(role))
      );
      // Legacy remote-client configs that stored localhost:5000 are treated as unconfigured.
      // Combined same-machine workstations intentionally keep loopback.
      if (installationMode === 'client' && isLoopbackHost(host) && !parsed.allowSameMachine && !localWorkstationEnabled) {
        host = '';
      }
      if (installationMode === 'server' && WORKSTATION_DEVICE_ROLES.has(role) && (!host || isLoopbackHost(host))) {
        host = '127.0.0.1';
      }
      return {
        setupCompleted: Boolean(parsed.setupCompleted || machineConfig.setupCompleted),
        installationMode,
        deviceRole: role,
        serverHost: host,
        serverPort: port,
        serverUrl: buildQmsServerUrl(parsed.serverUrl || machineConfig.serverUrl, host, port),
        deviceId: parsed.deviceId || generateDeviceId(),
        deviceToken: parsed.deviceToken || '',
        workstationStatus: parsed.workstationStatus || '',
        hospitalName: parsed.hospitalName || machineConfig.hospitalName || '',
        allowSameMachine: Boolean(parsed.allowSameMachine || (installationMode === 'server' && WORKSTATION_DEVICE_ROLES.has(role))),
        localWorkstationEnabled,
        isPackaged: Boolean(app.isPackaged),
        installerModeLocked: Boolean(detectedMode)
      };
    }
  } catch (err) {
    logMsg(`⚠️ Error reading local app config: ${err.message}`, true);
  }
  const localWorkstationEnabledDefault = Boolean(
    machineConfig.localWorkstationEnabled || readLocalWorkstationEnabledMarker()
  );
  const safeDefaultHost = (installationMode === 'client' && isLoopbackHost(defaultHost)) ? '' : defaultHost;
  // "Main Server + Dispenser" installs preset the local UI role (deviceRole=dispenser) in
  // qms-runtime.json; first launch then preselects it instead of asking again.
  const presetLocalRole = String(machineConfig.deviceRole || '').trim().toLowerCase();
  const usePresetLocalRole = installationMode === 'server'
    && localWorkstationEnabledDefault
    && WORKSTATION_DEVICE_ROLES.has(presetLocalRole);
  return {
    setupCompleted: Boolean(machineConfig.setupCompleted),
    installationMode,
    deviceRole: installationMode === 'client' ? 'client' : (usePresetLocalRole ? presetLocalRole : 'server'),
    serverHost: safeDefaultHost,
    serverPort: lahoreServerPort(defaultPort),
    serverUrl: buildQmsServerUrl(machineConfig.serverUrl, safeDefaultHost, defaultPort),
    deviceId: generateDeviceId(),
    deviceToken: '',
    workstationStatus: '',
    hospitalName: machineConfig.hospitalName || '',
    allowSameMachine: usePresetLocalRole,
    localWorkstationEnabled: localWorkstationEnabledDefault,
    isPackaged: Boolean(app.isPackaged),
    installerModeLocked: Boolean(detectedMode)
  };
}

// Save persistent local and machine-wide configuration
function saveAppConfig(newConfig) {
  try {
    const filePath = getConfigFilePath();
    const current = loadAppConfig();
    const cleanNewConfig = sanitizeConfig(newConfig);
    // Never demote a Main Server install to client merely because a local UI role was chosen.
    const installerMode = readInstallerInstallationMode();
    let installationMode = cleanNewConfig.installationMode
      || current.installationMode
      || installerMode
      || (isClientPackageBuild() ? 'client' : 'server');
    if (installerMode === 'server' || current.installationMode === 'server') {
      installationMode = 'server';
    }
    if (installerMode === 'client' || isClientPackageBuild()) {
      installationMode = 'client';
    }
    const role = normalizeDeviceRole(
      cleanNewConfig.deviceRole || current.deviceRole || (installationMode === 'client' ? 'client' : 'server'),
      installationMode
    );
    const combinedLocal = installationMode === 'server' && WORKSTATION_DEVICE_ROLES.has(role);
    const remoteClient = installationMode === 'client';
    const hostFallback = remoteClient ? '' : '127.0.0.1';
    let host = cleanNewConfig.serverHost !== undefined ? cleanNewConfig.serverHost : (current.serverHost || hostFallback);
    host = String(host || '').trim();
    const allowSameMachine = Boolean(
      cleanNewConfig.allowSameMachine
      || current.allowSameMachine
      || combinedLocal
      || cleanNewConfig.localWorkstationEnabled
      || current.localWorkstationEnabled
    );
    // Remote client workstations must never silently persist loopback as the Main Server.
    // Combined same-machine workstations intentionally use 127.0.0.1.
    if (remoteClient && isLoopbackHost(host) && !allowSameMachine) {
      host = '';
    }
    if (combinedLocal && (!host || isLoopbackHost(host))) {
      host = '127.0.0.1';
    }
    const port = lahoreServerPort(cleanNewConfig.serverPort
      ? Number(cleanNewConfig.serverPort)
      : (current.serverPort || (process.env.PORT ? Number(process.env.PORT) : (isIsolatedDevMode || remoteClient || isClientPackageBuild() || isLahoreProduct()
        ? isolatedDefaultHttpPort()
        : (isSetupPreview ? 5001 : LAHORE_DEFAULT_HTTP_PORT)))));
    if (isIsolatedDevMode) {
      assertIsolatedHttpPort(port);
    }
    const localWorkstationEnabled = Boolean(
      cleanNewConfig.localWorkstationEnabled
      || current.localWorkstationEnabled
      || combinedLocal
      || readLocalWorkstationEnabledMarker()
    );
    const merged = {
      ...current,
      ...cleanNewConfig,
      installationMode,
      deviceRole: role,
      serverHost: host,
      serverPort: port,
      serverUrl: host ? `http://${host}:${port}` : '',
      deviceId: current.deviceId || cleanNewConfig.deviceId || generateDeviceId(),
      deviceToken: cleanNewConfig.deviceToken !== undefined ? cleanNewConfig.deviceToken : (current.deviceToken || ''),
      workstationStatus: cleanNewConfig.workstationStatus !== undefined
        ? cleanNewConfig.workstationStatus
        : (current.workstationStatus || ''),
      allowSameMachine,
      localWorkstationEnabled,
      updatedAt: new Date().toISOString()
    };
    if (!merged.allowSameMachine) delete merged.allowSameMachine;
    if (!merged.localWorkstationEnabled) delete merged.localWorkstationEnabled;
    if (!merged.deviceToken) delete merged.deviceToken;
    if (!merged.workstationStatus) delete merged.workstationStatus;
    fs.writeFileSync(filePath, JSON.stringify(merged, null, 2), 'utf8');
    logMsg(`✅ Saved app configuration to ${filePath}`);

    // Mirror machine-wide configuration to C:\ProgramData\HospitalQMS\qms-runtime.json
    // Isolated branch development MUST NEVER write Branch 1 ProgramData.
    if (isIsolatedDevMode) {
      try {
        const qmsDir = getQmsDataDir();
        if (!fs.existsSync(qmsDir)) fs.mkdirSync(qmsDir, { recursive: true });
        const runtimeJsonPath = path.join(qmsDir, 'qms-runtime.json');
        let existingRuntime = {};
        if (fs.existsSync(runtimeJsonPath)) {
          try { existingRuntime = JSON.parse(fs.readFileSync(runtimeJsonPath, 'utf8')); } catch (_) { }
        }
        const runtimePayload = {
          ...existingRuntime,
          installationMode: merged.installationMode,
          role: merged.deviceRole || existingRuntime.role || 'server',
          deviceRole: merged.deviceRole || existingRuntime.deviceRole || existingRuntime.role || 'server',
          localWorkstationEnabled: Boolean(merged.localWorkstationEnabled || existingRuntime.localWorkstationEnabled),
          allowSameMachine: Boolean(merged.allowSameMachine || existingRuntime.allowSameMachine),
          serverPort: merged.serverPort,
          databasePort: Number(process.env.LOCAL_PG_PORT) || (isLahoreDevMode ? getLahoreDefaults().dbPort : getPeshawarDefaults().dbPort),
          serverHost: merged.serverHost,
          serverUrl: merged.serverUrl,
          hospitalName: merged.hospitalName || existingRuntime.hospitalName || '',
          setupCompleted: merged.setupCompleted !== undefined ? merged.setupCompleted : (existingRuntime.setupCompleted !== undefined ? existingRuntime.setupCompleted : false),
          peshawarDev: isPeshawarDevMode,
          lahoreDev: isLahoreDevMode,
          updatedAt: new Date().toISOString()
        };
        fs.writeFileSync(runtimeJsonPath, JSON.stringify(runtimePayload, null, 2), 'utf8');
        logMsg(`✅ Mirrored isolated branch runtime configuration to ${runtimeJsonPath}`);
      } catch (machineErr) {
        logMsg(`⚠️ Could not update isolated runtime config: ${machineErr.message}`);
      }
    } else {
      try {
        const qmsDir = getMachineProgramDataDir();
        if (!fs.existsSync(qmsDir)) fs.mkdirSync(qmsDir, { recursive: true });
        const runtimeJsonPath = path.join(qmsDir, 'qms-runtime.json');
        let existingRuntime = {};
        if (fs.existsSync(runtimeJsonPath)) {
          try { existingRuntime = JSON.parse(fs.readFileSync(runtimeJsonPath, 'utf8')); } catch (_) { }
        }
        const runtimePayload = {
          ...existingRuntime,
          installationMode: merged.installationMode,
          role: merged.deviceRole || existingRuntime.role || 'server',
          deviceRole: merged.deviceRole || existingRuntime.deviceRole || existingRuntime.role || 'server',
          localWorkstationEnabled: Boolean(merged.localWorkstationEnabled || existingRuntime.localWorkstationEnabled),
          allowSameMachine: Boolean(merged.allowSameMachine || existingRuntime.allowSameMachine),
          serverPort: merged.serverPort,
          databasePort: existingRuntime.databasePort !== undefined ? existingRuntime.databasePort : resolveDatabasePort(),
          serverHost: merged.serverHost,
          serverUrl: merged.serverUrl,
          hospitalName: merged.hospitalName || existingRuntime.hospitalName || '',
          setupCompleted: merged.setupCompleted !== undefined ? merged.setupCompleted : (existingRuntime.setupCompleted !== undefined ? existingRuntime.setupCompleted : false),
          updatedAt: new Date().toISOString()
        };
        fs.writeFileSync(runtimeJsonPath, JSON.stringify(runtimePayload, null, 2), 'utf8');
        logMsg(`✅ Mirrored machine-wide runtime configuration to ${runtimeJsonPath}`);
      } catch (machineErr) {
        logMsg(`⚠️ Could not update machine-wide runtime config: ${machineErr.message}`);
      }
    }

    return { success: true, config: merged };
  } catch (err) {
    logMsg(`❌ Failed to save app config: ${err.message}`, true);
    return { success: false, error: err.message };
  }
}

/**
 * Origin allow-list for IPC (packaged file:// wizard + frontend build, localhost, configured Main Server).
 * IMPORTANT: db-error.html is loaded via loadFile() at the app root — it must be trusted.
 * Never allow arbitrary external websites.
 */
function isAllowedAppOrigin(frameUrl, config) {
  return isAllowedAppOriginPure(frameUrl, config, {
    appRoot: __dirname,
    env: process.env,
    getLocalIps: () => {
      try {
        const netInfo = getNetworkInterfacesInfo();
        const ips = (netInfo.interfaces || []).map((i) => i.address).filter(Boolean);
        if (netInfo.primaryIp) ips.push(netInfo.primaryIp);
        return [...new Set(ips)];
      } catch (_) {
        return [];
      }
    }
  });
}

let _lastIpcDiagWriteAt = 0;

function recordIpcAuthDiagnostic(detail) {
  // Safe diagnostics only — never tokens/credentials. User-writable location.
  // Never block the Electron main thread with synchronous disk writes on hot IPC paths.
  try {
    const now = Date.now();
    if (detail && detail.authorized && now - _lastIpcDiagWriteAt < 15000) {
      return;
    }
    _lastIpcDiagWriteAt = now;
    const dir = path.join(
      process.env.LOCALAPPDATA || app.getPath('temp'),
      'HitzQMS',
      'Diagnostics'
    );
    const file = path.join(dir, 'ipc-auth-latest.json');
    const payload = {
      recordedAt: new Date().toISOString(),
      channel: detail.channel || null,
      authorized: Boolean(detail.authorized),
      reason: detail.reason || null,
      frameUrl: detail.frameUrl || null,
      isMainFrame: detail.isMainFrame,
      windowTrusted: detail.windowTrusted,
      originAllowed: detail.originAllowed,
      originReason: detail.originReason || null,
      senderId: detail.senderId != null ? detail.senderId : null
    };
    fs.promises.mkdir(dir, { recursive: true })
      .then(() => fs.promises.writeFile(file, JSON.stringify(payload, null, 2), 'utf8'))
      .catch(() => { });
  } catch (_) {
    // Diagnostics must never break IPC handling.
  }
}

// Helper to validate that IPC call originates from an authorized application BrowserWindow and trusted top-level frame.
// Security isolation is enforced via sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true,
// trusted window registry checks, top-level mainFrame verification, and origin whitelisting.
function isAuthorizedIpcSender(event, channel = 'unknown') {
  const frameUrl = (event && (event.senderFrame?.url || event.sender?.getURL?.())) || '';
  const baseDiag = {
    channel: String(channel || 'unknown'),
    frameUrl,
    authorized: false,
    reason: 'unknown',
    isMainFrame: null,
    windowTrusted: false,
    originAllowed: false,
    originReason: null,
    senderId: event && event.sender ? event.sender.id : null
  };

  if (!event || !event.sender) {
    baseDiag.reason = 'missing_sender';
    recordIpcAuthDiagnostic(baseDiag);
    logMsg(`🛑 [IPC] Rejected channel=${baseDiag.channel} reason=missing_sender`, true);
    return false;
  }

  // 1. Verify webContents belongs to a registered BrowserWindow created by this Electron application
  const senderWin = BrowserWindow.fromWebContents(event.sender);
  if (!senderWin || senderWin.isDestroyed()) {
    baseDiag.reason = 'no_browser_window';
    recordIpcAuthDiagnostic(baseDiag);
    logMsg(`🛑 [IPC] Rejected channel=${baseDiag.channel} reason=no_browser_window url=${frameUrl}`, true);
    return false;
  }
  if (senderWin !== mainWindow && !trustedKioskWindows.has(senderWin)) {
    baseDiag.reason = 'untrusted_window';
    recordIpcAuthDiagnostic(baseDiag);
    logMsg(`🛑 [IPC] Rejected channel=${baseDiag.channel} reason=untrusted_window url=${frameUrl}`, true);
    return false;
  }
  baseDiag.windowTrusted = true;

  // 2. Verify sender frame is strictly the top-level main frame (reject untrusted child frames/iframes)
  if (event.senderFrame) {
    if (event.senderFrame.parent !== null && event.senderFrame.parent !== undefined) {
      baseDiag.reason = 'nested_child_frame';
      baseDiag.isMainFrame = false;
      recordIpcAuthDiagnostic(baseDiag);
      logMsg(`🛑 [IPC] Rejected channel=${baseDiag.channel} reason=nested_child_frame url=${frameUrl}`, true);
      return false;
    }
    if (senderWin.webContents && senderWin.webContents.mainFrame && event.senderFrame !== senderWin.webContents.mainFrame) {
      baseDiag.reason = 'non_main_frame';
      baseDiag.isMainFrame = false;
      recordIpcAuthDiagnostic(baseDiag);
      logMsg(`🛑 [IPC] Rejected channel=${baseDiag.channel} reason=non_main_frame url=${frameUrl}`, true);
      return false;
    }
  }
  baseDiag.isMainFrame = true;

  // 3. Verify originating frame URL against configured / packaged application origins
  const config = loadAppConfig();
  const originEval = evaluateAppOrigin(frameUrl, config, {
    appRoot: __dirname,
    env: process.env,
    getLocalIps: () => {
      try {
        const netInfo = getNetworkInterfacesInfo();
        const ips = (netInfo.interfaces || []).map((i) => i.address).filter(Boolean);
        if (netInfo.primaryIp) ips.push(netInfo.primaryIp);
        return [...new Set(ips)];
      } catch (_) {
        return [];
      }
    }
  });
  baseDiag.originAllowed = Boolean(originEval.allowed);
  baseDiag.originReason = originEval.reason || null;
  if (!originEval.allowed) {
    baseDiag.reason = originEval.reason || 'unauthorized_origin';
    recordIpcAuthDiagnostic(baseDiag);
    logMsg(
      `🛑 [IPC] Rejected channel=${baseDiag.channel} reason=${baseDiag.reason} url=${frameUrl}`,
      true
    );
    return false;
  }

  baseDiag.authorized = true;
  baseDiag.reason = originEval.reason || 'authorized';
  // Successful path: keep a lightweight latest diagnostic for packaged troubleshooting
  recordIpcAuthDiagnostic(baseDiag);
  return true;
}

// IPC Handlers for Configuration & Control
ipcMain.handle('get-launch-session-id', async (event) => {
  if (!isAuthorizedIpcSender(event, 'get-launch-session-id')) {
    return null;
  }
  return launchSessionId;
});

ipcMain.handle('get-app-config', async (event) => {
  if (!isAuthorizedIpcSender(event, 'get-app-config')) {
    return { success: false, error: 'Unauthorized IPC sender' };
  }
  return loadAppConfig();
});

ipcMain.handle('save-app-config', async (event, configData) => {
  if (!isAuthorizedIpcSender(event, 'save-app-config')) {
    return { success: false, error: 'Unauthorized IPC sender' };
  }
  return saveAppConfig(configData);
});

ipcMain.handle('reset-app-config', async (event, options = {}) => {
  if (!isAuthorizedIpcSender(event, 'reset-app-config')) {
    return { success: false, error: 'Unauthorized IPC sender' };
  }
  // Safe targeted reset: backup qms-config.json, clear server selection for clients,
  // never wipe ProgramData databases / Branch 1 paths.
  try {
    const filePath = getConfigFilePath();
    const backupDir = path.join(path.dirname(filePath), 'config-backups');
    if (!fs.existsSync(backupDir)) fs.mkdirSync(backupDir, { recursive: true });
    let backupPath = null;
    if (fs.existsSync(filePath)) {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      backupPath = path.join(backupDir, `qms-config.backup.${stamp}.json`);
      fs.copyFileSync(filePath, backupPath);
      logMsg(`🧾 Backed up app config to ${backupPath}`);
    }
    const current = loadAppConfig();
    const installationMode = current.installationMode || readInstallerInstallationMode() || (isClientPackageBuild() ? 'client' : 'server');
    const role = installationMode === 'client'
      ? (WORKSTATION_DEVICE_ROLES.has(String(current.deviceRole || '').toLowerCase()) ? current.deviceRole : 'client')
      : (current.deviceRole || 'server');
    const clearServer = options && options.clearServer !== false && installationMode === 'client';
    const payload = {
      setupCompleted: false,
      installationMode,
      deviceRole: role,
      allowSameMachine: false
    };
    if (clearServer) {
      payload.serverHost = '';
      payload.serverUrl = '';
      // Keep last known port as a UI hint only when it is a valid non-zero port.
      if (current.serverPort && Number(current.serverPort) > 0) {
        payload.serverPort = Number(current.serverPort);
      }
      payload.lastConfigResetAt = new Date().toISOString();
      payload.lastConfigResetReason = String((options && options.reason) || 'user_reset');
    }
    const saved = saveAppConfig(payload);
    return {
      success: Boolean(saved && saved.success),
      backupPath,
      config: saved && saved.config,
      message: clearServer
        ? 'Client server selection cleared (backup saved). Discovery / manual entry required.'
        : 'Setup flag reset (backup saved).'
    };
  } catch (err) {
    logMsg(`❌ reset-app-config failed: ${err.message}`, true);
    return { success: false, error: err.message };
  }
});

ipcMain.handle('get-setup-token-status', async (event) => {
  const frameUrl = event.senderFrame?.url || event.sender?.getURL() || '';
  if (!isAuthorizedIpcSender(event, 'get-setup-token-status')) {
    logMsg(`🛑 [SETUP_TOKEN] get-setup-token-status rejected: unauthorized IPC sender (${frameUrl})`, true);
    return { ready: false, status: 'unauthorized', message: 'Unauthorized IPC sender' };
  }

  try {
    const parsed = new URL(frameUrl);
    const isStrictLocalOrigin = parsed.protocol === 'file:' ||
      parsed.hostname === 'localhost' ||
      parsed.hostname === '127.0.0.1';
    if (!isStrictLocalOrigin) {
      logMsg(`🛑 [SETUP_TOKEN] get-setup-token-status rejected: origin ${parsed.origin} is not a trusted local loopback origin.`, true);
      return { ready: false, status: 'unauthorized_origin', message: 'Untrusted non-local origin' };
    }
  } catch (urlErr) {
    return { ready: false, status: 'invalid_origin', message: 'Invalid origin URL' };
  }

  const config = loadAppConfig();
  const port = lahoreServerPort(process.env.PORT || config.serverPort || isolatedDefaultHttpPort());

  // 1. Check if backend is reachable and authoritative setup status
  let backendStatus = null;
  try {
    backendStatus = await new Promise((resolve) => {
      const req = http.get(`http://127.0.0.1:${port}/api/settings/setup-status`, { timeout: 3000 }, (res) => {
        let b = '';
        res.on('data', chunk => { b += chunk; });
        res.on('end', () => {
          try { resolve(JSON.parse(b)); } catch (_) { resolve(null); }
        });
      });
      req.on('error', () => resolve(null));
      req.on('timeout', () => { req.destroy(); resolve(null); });
    });
  } catch (_) {
    backendStatus = null;
  }

  if (!backendStatus || !backendStatus.success) {
    return {
      ready: false,
      status: 'backend_not_ready',
      message: 'Organization QMS backend is starting up or unreachable. Please wait a moment and retry.'
    };
  }

  // 2. Check if setup is already complete in authoritative backend
  const isComplete = Boolean(backendStatus.isSetupComplete || backendStatus.hasAdmin);
  if (isComplete) {
    return {
      ready: false,
      status: 'setup_completed',
      message: 'Initial administrator setup has already been completed. Setup is permanently locked. Please proceed to login.'
    };
  }

  // 3. Resolve shared ProgramData token location strictly
  //    Isolated branch development uses QMS_SETUP_TOKEN_PATH / QMS_RUNTIME_ROOT only.
  const tokenPath = isIsolatedDevMode
    ? (process.env.QMS_SETUP_TOKEN_PATH || path.join(getQmsDataDir(), 'setup-token.txt'))
    : path.join(getMachineProgramDataDir(), 'setup-token.txt');

  if (!fs.existsSync(tokenPath)) {
    return {
      ready: false,
      status: 'missing_token',
      message: isIsolatedDevMode
        ? `Setup token file not found at ${tokenPath}. The isolated branch backend has not initialized the token.`
        : `Setup token file not found at ${tokenPath}. The backend service has not initialized the token.`
    };
  }

  // 4. Test read access for designated operator / current user
  try {
    const token = fs.readFileSync(tokenPath, 'utf8').trim();
    if (!token) {
      return {
        ready: false,
        status: 'missing_token',
        message: 'Setup token file is empty.'
      };
    }
    return {
      ready: true,
      status: 'ready',
      message: 'Setup token verified and ready for initial administrator setup.'
    };
  } catch (err) {
    if (err.code === 'EACCES' || err.code === 'EPERM') {
      const user = process.env.USERNAME || 'Current user';
      return {
        ready: false,
        status: 'permission_denied',
        message: `Permission denied reading setup token at ${tokenPath}. Account '${user}' lacks authorized read permission.`
      };
    }
    return {
      ready: false,
      status: 'missing_token',
      message: `Failed to read setup token: ${err.message}`
    };
  }
});

ipcMain.handle('get-setup-token', async (event) => {
  const frameUrl = event.senderFrame?.url || event.sender?.getURL() || '';
  if (!isAuthorizedIpcSender(event, 'get-setup-token')) {
    logMsg(`🛑 [SETUP_TOKEN] get-setup-token rejected: unauthorized IPC sender (${frameUrl})`, true);
    return null;
  }

  // Strict local origin enforcement: Never expose the local machine's setup token
  // to an editable remote server address or remote frame origin.
  // Must strictly be packaged local file:// or local loopback (127.0.0.1 / localhost).
  try {
    const parsed = new URL(frameUrl);
    const isStrictLocalOrigin = parsed.protocol === 'file:' ||
      parsed.hostname === 'localhost' ||
      parsed.hostname === '127.0.0.1';
    if (!isStrictLocalOrigin) {
      logMsg(`🛑 [SETUP_TOKEN] get-setup-token rejected: origin ${parsed.origin} is not a trusted local loopback origin. An editable remote server address cannot retrieve the local machine's setup token.`, true);
      return null;
    }
  } catch (urlErr) {
    logMsg(`🛑 [SETUP_TOKEN] get-setup-token rejected: invalid origin URL (${frameUrl})`, true);
    return null;
  }

  // Use single shared location in ProgramData (or isolated branch runtime root)
  const tokenPath = isIsolatedDevMode
    ? (process.env.QMS_SETUP_TOKEN_PATH || path.join(getQmsDataDir(), 'setup-token.txt'))
    : path.join(getMachineProgramDataDir(), 'setup-token.txt');
  if (fs.existsSync(tokenPath)) {
    try {
      const token = fs.readFileSync(tokenPath, 'utf8').trim();
      if (token) {
        logMsg(`🔒 [SETUP_TOKEN] Securely retrieved one-time setup token for trusted renderer (length: ${token.length})`);
        return token;
      }
    } catch (err) {
      logMsg(`⚠️ [SETUP_TOKEN] Failed to read setup token at ${tokenPath}: ${err.message}`, true);
    }
  } else {
    logMsg(`⚠️ [SETUP_TOKEN] No setup token found at ${tokenPath}`, true);
  }
  return null;
});

ipcMain.handle('exit-app', async (event) => {
  if (!isAuthorizedIpcSender(event, 'exit-app')) {
    return { success: false, error: 'Unauthorized IPC sender' };
  }
  isAppQuitting = true;
  cancelReceiptPrintWindowPrewarm();
  resetReceiptPrintWindow();
  setImmediate(() => {
    app.quit();
  });
  return { success: true };
});

ipcMain.handle('relaunch-app', async (event) => {
  if (!isAuthorizedIpcSender(event, 'relaunch-app')) {
    return { success: false, error: 'Unauthorized IPC sender' };
  }
  app.relaunch();
  app.exit(0);
});

ipcMain.handle('get-network-interfaces', async (event) => {
  if (!isAuthorizedIpcSender(event, 'get-network-interfaces')) {
    return { success: false, error: 'Unauthorized IPC sender', primaryIp: '127.0.0.1' };
  }
  return getNetworkInterfacesInfo();
});

ipcMain.handle('discover-qms-servers', async (event, options = {}) => {
  if (!isAuthorizedIpcSender(event, 'discover-qms-servers')) {
    return { success: false, servers: [], error: 'Unauthorized IPC sender', message: 'Unauthorized IPC sender' };
  }
  try {
    const result = await discoverQmsServers({
      timeoutMs: Number(options && options.timeoutMs) || 3500,
      validate: options && options.validate === false ? false : true,
      allowLoopback: Boolean(options && options.allowLoopback),
      preferredBranchKey: (options && options.preferredBranchKey) || resolveBranchKey(),
      discoveryPort: (options && options.discoveryPort) || getDiscoveryPort()
    });
    return result;
  } catch (err) {
    return {
      success: false,
      servers: [],
      discoveryPort: getDiscoveryPort(),
      error: err.message || String(err),
      message: 'LAN discovery failed. Enter the Main Server address manually, or check firewall UDP rules / network isolation.'
    };
  }
});

ipcMain.handle('test-server-connection', async (event, targetUrl, options = {}) => {
  if (!isAuthorizedIpcSender(event, 'test-server-connection')) {
    return { success: false, reachable: false, apiAvailable: false, socketAvailable: false, errorType: 'unauthorized', message: 'Unauthorized IPC sender' };
  }
  // Support both testServerConnection(url) and testServerConnection({ url, allowSameMachine })
  let opts = options && typeof options === 'object' ? options : {};
  if (targetUrl && typeof targetUrl === 'object' && !Array.isArray(targetUrl)) {
    opts = targetUrl;
    targetUrl = opts.url || opts.targetUrl || '';
  }
  if (!targetUrl || !String(targetUrl).trim()) {
    return {
      success: false,
      reachable: false,
      apiAvailable: false,
      socketAvailable: false,
      errorType: 'not_configured',
      message: 'No server URL provided. Discover a Main Server on the LAN or enter its address manually.'
    };
  }
  let cleanUrl = String(targetUrl).trim().replace(/\/$/, '');
  try {
    const parsed = new URL(cleanUrl);
    const cfg = loadAppConfig();
    const remoteClient = isClientPackageBuild()
      || cfg.installationMode === 'client'
      || (cfg.deviceRole === 'client' && cfg.installationMode !== 'server');
    const allowSame = Boolean(
      opts.allowSameMachine
      || cfg.allowSameMachine
      || cfg.localWorkstationEnabled
      || isCombinedLocalWorkstation(cfg)
      || cfg.installationMode === 'server'
    );
    if (remoteClient && isLoopbackHost(parsed.hostname) && !allowSame) {
      return {
        success: false,
        reachable: false,
        apiAvailable: false,
        socketAvailable: false,
        errorType: 'loopback_rejected',
        message: 'Remote client workstations cannot use localhost / 127.0.0.1. Enter the Main Server LAN IP, hostname, or use automatic discovery. Same-machine combined mode uses 127.0.0.1 only when installationMode=server.'
      };
    }
  } catch (_) {
    return {
      success: false,
      reachable: false,
      apiAvailable: false,
      socketAvailable: false,
      errorType: 'invalid_url',
      message: 'Invalid server URL. Example: http://192.168.1.10:5100'
    };
  }
  const healthUrl = `${cleanUrl}/api/health`;

  return new Promise((resolve) => {
    const req = http.get(healthUrl, { timeout: 5000 }, (res) => {
      let body = '';
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => {
        try {
          const data = JSON.parse(body);
          const isQms = Boolean(
            data.app === 'hospital-qms' ||
            data.service === 'HitzQMS' ||
            data.service === 'Hospital Queue Management System' ||
            data.productName === 'HitzQMS' ||
            data.databaseProvider === 'local_postgresql'
          );
          if (!isQms) {
            return resolve({
              success: false,
              reachable: true,
              apiAvailable: false,
              socketAvailable: false,
              isQmsServer: false,
              errorType: 'incompatible_endpoint',
              message: 'Endpoint responded, but does not identify as an authentic HitzQMS server. Please verify the IP address and port.'
            });
          }

          const dbConnected = Boolean(data.database === 'Connected' || data.database === 'connected' || data.databaseStatus === 'CONNECTED' || (data.db && data.db.connected) || (data.localDatabase && data.localDatabase.connected));
          const migrationsReady = data.migrationsReady === undefined ? true : Boolean(data.migrationsReady);
          const isDbInitializing = Boolean(
            data.initializing ||
            data.status === 'starting' ||
            data.status === 'migrating' ||
            (data.db && data.db.initializing) ||
            (data.db && data.db.state === 'CONNECTING')
          );

          if (!dbConnected && isDbInitializing) {
            return resolve({
              success: false,
              reachable: true,
              apiAvailable: true,
              socketAvailable: false,
              isQmsServer: true,
              dbConnected: false,
              migrationsReady: false,
              initializing: true,
              errorType: 'database_initializing',
              serverVersion: data.version || '2.0.3',
              serverPort: data.port || lahoreServerPort(isolatedDefaultHttpPort()),
              message: data.message || 'HitzQMS server is starting up and initializing the local database. Please wait a moment and retry.'
            });
          }

          if (!dbConnected) {
            return resolve({
              success: false,
              reachable: true,
              apiAvailable: true,
              socketAvailable: false,
              isQmsServer: true,
              dbConnected: false,
              migrationsReady: false,
              initializing: false,
              errorType: 'database_unavailable',
              serverVersion: data.version || '2.0.3',
              serverPort: data.port || lahoreServerPort(isolatedDefaultHttpPort()),
              message: 'HitzQMS server is reachable, but its database is disconnected or unavailable. Please inspect the database service on the main server.'
            });
          }

          if (!migrationsReady) {
            const isIncompatible = data.status === 'incompatible_schema' || (data.migration && data.migration.status === 'incompatible');
            return resolve({
              success: false,
              reachable: true,
              apiAvailable: true,
              socketAvailable: false,
              isQmsServer: true,
              dbConnected: true,
              migrationsReady: false,
              initializing: !isIncompatible && isDbInitializing,
              errorType: isIncompatible ? 'database_unavailable' : 'database_initializing',
              serverVersion: data.version || '2.0.3',
              serverPort: data.port || lahoreServerPort(isolatedDefaultHttpPort()),
              message: data.message || 'HitzQMS database is preparing schema and startup routines. Please wait a moment and retry.'
            });
          }

          probeSocketIo(cleanUrl).then((socketResult) => {
            // Acceptance: HTTP API, DB-via-API, and Socket.IO must all pass before save/connect.
            if (!socketResult.ok) {
              return resolve({
                success: false,
                reachable: true,
                apiAvailable: true,
                socketAvailable: false,
                socketTransport: socketResult.transport || null,
                socketError: socketResult.error || null,
                isQmsServer: true,
                dbConnected: true,
                errorType: 'socket_unavailable',
                serverVersion: data.version || null,
                serverPort: data.port || null,
                message:
                  'HTTP API and database are reachable, but Socket.IO did not respond at this address. ' +
                  'Confirm the Main Server is running, the HTTP port is correct, and the firewall allows the same port for Socket.IO.'
              });
            }
            resolve({
              success: true,
              reachable: true,
              apiAvailable: true,
              socketAvailable: true,
              socketTransport: socketResult.transport || null,
              socketError: null,
              isQmsServer: true,
              dbConnected: true,
              httpOk: true,
              dbOk: true,
              socketOk: true,
              serverVersion: data.version || null,
              serverPort: data.port || null,
              // Never expose PostgreSQL to clients — report only that Main Server API says DB is up.
              databaseViaApi: true,
              message: 'HitzQMS HTTP API, database (via API), and Socket.IO verified. Safe to save this server.'
            });
          });
        } catch (e) {
          resolve({
            success: false,
            reachable: true,
            apiAvailable: false,
            socketAvailable: false,
            errorType: 'incompatible_endpoint',
            message: 'Server responded, but payload is not a valid HitzQMS health response.'
          });
        }
      });
    });

    req.on('error', (err) => {
      resolve({
        success: false,
        reachable: false,
        apiAvailable: false,
        socketAvailable: false,
        errorType: 'unreachable',
        message: `Connection failed: ${err.message}. Verify the server is running and the port is reachable.`
      });
    });

    req.on('timeout', () => {
      req.destroy();
      resolve({
        success: false,
        reachable: false,
        apiAvailable: false,
        socketAvailable: false,
        errorType: 'unreachable',
        message: 'Connection timed out after 5 seconds. Server unreachable.'
      });
    });
  });
});

// IPC handler to open backup directory in Windows File Explorer (restricted to verified backup directories)
ipcMain.handle('open-backup-folder', async (event, folderPath) => {
  if (!isAuthorizedIpcSender(event, 'open-backup-folder')) {
    return { success: false, error: 'Unauthorized IPC sender' };
  }
  try {
    const defaultBackupDir = path.resolve(
      process.env.QMS_RUNTIME_ROOT
        ? path.join(process.env.QMS_RUNTIME_ROOT, 'backups')
        : path.join(app.getPath('documents'), 'HospitalQMS_Backups')
    );
    let targetPath = defaultBackupDir;
    if (folderPath && typeof folderPath === 'string' && folderPath.trim()) {
      const candidate = path.resolve(folderPath.trim());
      const rel = path.relative(defaultBackupDir, candidate);
      const isInsideDefault = rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
      const isExistingNamedBackupDir =
        fs.existsSync(candidate) &&
        fs.statSync(candidate).isDirectory() &&
        /backup/i.test(path.basename(candidate));
      if (!isInsideDefault && !isExistingNamedBackupDir) {
        return { success: false, error: 'Requested folder is outside allowed backup directories' };
      }
      targetPath = candidate;
    }
    if (!fs.existsSync(targetPath)) {
      fs.mkdirSync(targetPath, { recursive: true });
    }
    if (!fs.statSync(targetPath).isDirectory()) {
      return { success: false, error: 'Target path is not a directory' };
    }
    await shell.openPath(targetPath);
    return { success: true };
  } catch (err) {
    console.error('Error opening backup folder:', err.message);
    return { success: false, error: err.message };
  }
});

// IPC handler to choose custom backup folder via Windows folder browser dialog
ipcMain.handle('select-backup-folder', async (event, defaultPath) => {
  if (!isAuthorizedIpcSender(event, 'select-backup-folder')) {
    return { success: false, error: 'Unauthorized IPC sender' };
  }
  try {
    const result = await dialog.showOpenDialog(mainWindow, {
      title: 'Select Backup Storage Folder',
      defaultPath: defaultPath || path.join(app.getPath('documents'), 'HospitalQMS_Backups'),
      properties: ['openDirectory', 'createDirectory']
    });

    if (result.canceled || !result.filePaths || result.filePaths.length === 0) {
      return { success: false, canceled: true };
    }

    const selectedFolder = result.filePaths[0];
    return { success: true, folderPath: selectedFolder };
  } catch (err) {
    console.error('Error selecting backup folder:', err.message);
    return { success: false, error: err.message };
  }
});

// IPC handler to explicitly open a URL in the default system browser (Admin action only)
ipcMain.handle('open-in-browser', async (event, targetUrl) => {
  if (!isAuthorizedIpcSender(event, 'open-in-browser')) {
    return { success: false, error: 'Unauthorized IPC sender' };
  }
  try {
    if (targetUrl && (targetUrl.startsWith('http://') || targetUrl.startsWith('https://'))) {
      logMsg(`🌐 Explicit user action to open URL in system browser: ${targetUrl}`);
      await shell.openExternal(targetUrl);
      return { success: true };
    }
    return { success: false, error: 'Invalid URL format' };
  } catch (err) {
    logMsg(`❌ Failed to open URL in external browser: ${err.message}`, true);
    return { success: false, error: err.message };
  }
});

// Shared receipt templates (logo, Compact/Standard/Large Number, 58/80mm)
let createReceiptHtml;
try {
  ({ createReceiptHtml } = require('./backend/utils/receiptTemplates'));
} catch (e) {
  try {
    ({ createReceiptHtml } = require('./utils/receiptTemplates'));
  } catch (e2) {
    createReceiptHtml = null;
  }
}

// Raw ESC/POS printing for thermal receipt printers (see backend/utils/thermalEscPos.js).
let thermalEscPos = null;
try {
  thermalEscPos = require('./backend/utils/thermalEscPos');
} catch (e) {
  thermalEscPos = null;
}

let classifyElectronPrinterStatus;
try {
  ({ classifyElectronPrinterStatus } = require('./backend/utils/printerReadiness'));
} catch (e) {
  try {
    ({ classifyElectronPrinterStatus } = require('./utils/printerReadiness'));
  } catch (e2) {
    classifyElectronPrinterStatus = (p) => ({
      ready: !(p && (p.isOffline || p.status === 7 || p.status === 'Offline')),
      isOffline: Boolean(p && (p.isOffline || p.status === 7 || p.status === 'Offline')),
      isError: false,
      code: p && (p.isOffline || p.status === 7 || p.status === 'Offline') ? 'PRINTER_OFFLINE' : null,
      label: 'fallback',
      message: null
    });
  }
}

function renderControlledReceiptHtml(ticketData) {
  if (typeof createReceiptHtml === 'function') {
    return createReceiptHtml(ticketData || {});
  }
  // Minimal fallback if shared module is missing from the package
  const t = ticketData || {};
  const num = String(t.ticketNumber || 'A001');
  const dept = String(t.departmentName || 'General');
  const organization = String(t.hospitalName || 'Queue Management System');
  return `<!DOCTYPE html><html><body style="font-family:Arial;text-align:center;padding:8px">
    <h3>${organization.replace(/</g, '')}</h3>
    <h1>${num.replace(/</g, '')}</h1>
    <h2>${dept.replace(/</g, '')}</h2>
  </body></html>`;
}

// ── Local print latency helpers (cache printers + reuse hidden print window) ──
const LOCAL_PRINTERS_CACHE_TTL_MS = 8000;
const RECEIPT_LOAD_TIMEOUT_MS = 5000;
let _localPrintersCache = null; // { at, raw, classified }
let _receiptPrintWin = null;
let _receiptPrintWinReadyPromise = null;
let _receiptPrintPrewarmTimer = null;
let _receiptPrintChain = Promise.resolve();
let isAppQuitting = false;
let _beforeQuitHandled = false;
const _electronLogoDataUriCache = new Map(); // cacheKey -> { at, dataUri }
const ELECTRON_LOGO_CACHE_TTL_MS = 5 * 60 * 1000;

function resolveLocalLogoFromDisk(normalizedPath) {
  try {
    const rel = normalizedPath.replace(/^\/?uploads[\\/]/, '');
    const roots = [
      process.env.UPLOADS_DIR,
      process.env.QMS_RUNTIME_ROOT ? path.join(process.env.QMS_RUNTIME_ROOT, 'uploads') : null,
      path.join(process.env.ALLUSERSPROFILE || 'C:\\ProgramData', 'HospitalQMS', 'uploads'),
      path.join(__dirname, 'backend', 'uploads'),
      path.join(process.cwd(), 'backend', 'uploads'),
      path.join(process.cwd(), 'uploads')
    ].filter(Boolean);
    for (const root of roots) {
      const resolvedRoot = path.resolve(root);
      const candidate = path.resolve(resolvedRoot, rel);
      if (candidate.startsWith(resolvedRoot + path.sep) && fs.existsSync(candidate)) {
        const stat = fs.statSync(candidate);
        if (stat.isFile() && stat.size > 0 && stat.size <= 380000) {
          const ext = path.extname(candidate).toLowerCase().replace('.', '') || 'png';
          const mime = ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg'
            : ext === 'gif' ? 'image/gif'
            : ext === 'webp' ? 'image/webp'
            : ext === 'svg' ? 'image/svg+xml'
            : 'image/png';
          return `data:${mime};base64,${fs.readFileSync(candidate).toString('base64')}`;
        }
      }
    }
  } catch (_) { }
  return null;
}

async function resolveElectronReceiptLogoDataUri(logoRef, senderOrigin) {
  if (!logoRef || typeof logoRef !== 'string') return null;
  const trimmed = logoRef.trim();
  if (!trimmed) return null;
  if (/^data:image\//i.test(trimmed)) return trimmed;
  // Only allow safe /uploads/... paths
  if (!/^\/?uploads\/(logo\/)?[a-zA-Z0-9_\-\.]+\.(png|jpe?g|webp|gif|svg)$/i.test(trimmed)) {
    return null;
  }
  const normalizedPath = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
  const cacheKey = `${senderOrigin || 'local'}|${normalizedPath}`;
  const cached = _electronLogoDataUriCache.get(cacheKey);
  if (cached && Date.now() - cached.at < ELECTRON_LOGO_CACHE_TTL_MS) {
    return cached.dataUri;
  }
  // 1. Try local disk (Main Server mode)
  const localUri = resolveLocalLogoFromDisk(normalizedPath);
  if (localUri) {
    _electronLogoDataUriCache.set(cacheKey, { at: Date.now(), dataUri: localUri });
    return localUri;
  }
  // 2. Client Workstation mode: fetch from trusted sender origin with bounded 1.2s timeout
  if (senderOrigin && /^https?:\/\//i.test(senderOrigin)) {
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 1200);
      try {
        const res = await fetch(`${senderOrigin.replace(/\/$/, '')}${normalizedPath}`, { signal: ctrl.signal });
        if (res.ok) {
          const ct = res.headers.get('content-type') || 'image/png';
          if (/^image\//i.test(ct)) {
            const arr = await res.arrayBuffer();
            if (arr.byteLength > 0 && arr.byteLength <= 380000) {
              const dataUri = `data:${ct.split(';')[0]};base64,${Buffer.from(arr).toString('base64')}`;
              if (_electronLogoDataUriCache.size >= 8) {
                const oldest = _electronLogoDataUriCache.keys().next().value;
                _electronLogoDataUriCache.delete(oldest);
              }
              _electronLogoDataUriCache.set(cacheKey, { at: Date.now(), dataUri });
              return dataUri;
            }
          }
        }
      } finally {
        clearTimeout(timer);
      }
    } catch (_) { }
  }
  return null;
}

function classifyLocalPrinters(rawPrinters) {
  return (rawPrinters || []).map((p) => {
    const nameUpper = (p.name || '').toUpperCase();
    const descUpper = (p.description || '').toUpperCase();
    const isVirtualOrPrompt =
      nameUpper.includes('MICROSOFT PRINT TO PDF') ||
      nameUpper.includes('MICROSOFT XPS') ||
      nameUpper.includes('ONENOTE') ||
      nameUpper.includes('FAX') ||
      nameUpper.includes('PDF') ||
      nameUpper.includes('XPS') ||
      descUpper.includes('PDF') ||
      descUpper.includes('XPS') ||
      descUpper.includes('FAX') ||
      descUpper.includes('ONENOTE');

    const readiness = classifyElectronPrinterStatus(p);
    const isOffline = readiness.isOffline;
    const isNotReady = !readiness.ready;

    return {
      name: p.name,
      displayName: p.displayName || p.name,
      description: p.description,
      status: p.status,
      isOffline,
      isNotReady,
      readinessCode: readiness.code,
      readinessLabel: readiness.label,
      isDefault: Boolean(p.isDefault),
      isVirtualOrPrompt,
      isEligible: !isVirtualOrPrompt,
      _raw: p
    };
  });
}

async function getCachedLocalPrinters(targetWin, { forceRefresh = false } = {}) {
  const now = Date.now();
  if (
    !forceRefresh &&
    _localPrintersCache &&
    now - _localPrintersCache.at < LOCAL_PRINTERS_CACHE_TTL_MS
  ) {
    return {
      raw: _localPrintersCache.raw,
      classified: _localPrintersCache.classified,
      fromCache: true
    };
  }
  if (!targetWin || targetWin.isDestroyed()) {
    throw new Error('Target window is not available');
  }
  const raw = (await targetWin.webContents.getPrintersAsync()) || [];
  const classified = classifyLocalPrinters(raw);
  _localPrintersCache = { at: now, raw, classified };
  return { raw, classified, fromCache: false };
}

function invalidateLocalPrintersCache() {
  _localPrintersCache = null;
}

function cancelReceiptPrintWindowPrewarm() {
  if (_receiptPrintPrewarmTimer) {
    clearTimeout(_receiptPrintPrewarmTimer);
    _receiptPrintPrewarmTimer = null;
  }
}

function resetReceiptPrintWindow() {
  const win = _receiptPrintWin;
  _receiptPrintWin = null;
  _receiptPrintWinReadyPromise = null;
  if (win && !win.isDestroyed()) {
    try { win.destroy(); } catch (_) { }
  }
}

function ensureReceiptPrintWindow() {
  if (isAppQuitting) {
    throw new Error('Application is shutting down');
  }
  if (_receiptPrintWin && !_receiptPrintWin.isDestroyed()) {
    return _receiptPrintWin;
  }
  _receiptPrintWin = new BrowserWindow({
    show: false,
    width: 350,
    height: 600,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
      backgroundThrottling: false,
      autoplayPolicy: 'user-gesture-required'
    }
  });
  const winRef = _receiptPrintWin;
  winRef.on('closed', () => {
    if (_receiptPrintWin === winRef) {
      _receiptPrintWin = null;
      _receiptPrintWinReadyPromise = null;
    }
  });
  // CRITICAL: Electron/Chromium executeJavaScript hangs indefinitely on a fresh
  // BrowserWindow whose webContents has never committed a navigation (url === '').
  // Always load about:blank immediately so the reusable print window is warm and ready.
  _receiptPrintWinReadyPromise = winRef.webContents.loadURL('about:blank').catch((err) => {
    if (_receiptPrintWin === winRef) {
      _receiptPrintWinReadyPromise = null;
    }
    if (isAppQuitting || winRef.isDestroyed()) {
      return;
    }
    throw err;
  });
  return _receiptPrintWin;
}

function prewarmReceiptPrintWindow() {
  if (isAppQuitting) return;
  try {
    ensureReceiptPrintWindow();
  } catch (_) {
    // Non-fatal; will initialize on demand
  }
}

function loadReceiptHtmlFast(printWin, receiptHtml) {
  return new Promise((resolve, reject) => {
    const wc = printWin.webContents;
    let settled = false;
    const failHandler = (_ev, errorCode, errorDescription) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error(`Failed to load receipt HTML: ${errorDescription} (${errorCode})`));
    };
    const timeoutId = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error(`Receipt HTML render timed out after ${RECEIPT_LOAD_TIMEOUT_MS}ms`));
    }, RECEIPT_LOAD_TIMEOUT_MS);
    const cleanup = () => {
      clearTimeout(timeoutId);
      try { wc.removeListener('did-fail-load', failHandler); } catch (_) { }
    };

    wc.once('did-fail-load', failHandler);

    // Prefer executeJavaScript document write on a warm about:blank page to avoid
    // creating a fresh BrowserWindow + Chromium navigation for every ticket.
    const inject = async () => {
      try {
        await wc.executeJavaScript(
          `(async () => {
            document.open();
            document.write(${JSON.stringify(receiptHtml)});
            document.close();
            const withTimeout = (p, ms) => Promise.race([p, new Promise((r) => setTimeout(r, ms))]);
            if (document.fonts && document.fonts.ready) {
              try { await withTimeout(document.fonts.ready, 1500); } catch (_) {}
            }
            const imgs = Array.from(document.images || []);
            if (imgs.length > 0) {
              await withTimeout(Promise.all(imgs.map((img) => {
                if (img.complete) return Promise.resolve();
                return new Promise((res) => {
                  img.addEventListener('load', () => res(), { once: true });
                  img.addEventListener('error', () => res(), { once: true });
                });
              })), 1500);
            }
            return true;
          })()`,
          true
        );
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      } catch (err) {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      }
    };

    const ensureReadyThenInject = async () => {
      if (_receiptPrintWin === printWin && _receiptPrintWinReadyPromise) {
        await _receiptPrintWinReadyPromise;
      }
      const url = wc.getURL() || '';
      if (url === 'about:blank' || url.startsWith('data:')) {
        await inject();
        return;
      }
      await wc.loadURL('about:blank');
      await inject();
    };

    ensureReadyThenInject().catch((err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    });
  });
}

// Thermal receipt printers must be given an explicit page the size of the ticket.
// Without one, Windows uses the driver's default paper: on an 80 mm printer that is
// often A4/Letter (the ticket lands outside the roll, so blank paper comes out) or a
// 3 m "continuous" roll (the printer keeps feeding). The page is always taller than
// it is wide (portrait) and capped so a job can never feed paper without end.
const RECEIPT_MAX_PAGE_HEIGHT_MM = 600;

async function applyReceiptPageSize(printWin) {
  let widthMm = 80;
  let contentMm = 0;
  try {
    const m = await printWin.webContents.executeJavaScript(`(() => {
      const pxToMm = (px) => px * 25.4 / 96;
      const de = document.documentElement;
      const b = document.body;
      const ticket = document.querySelector('.ticket');
      const ticketBottom = ticket ? ticket.getBoundingClientRect().bottom + window.scrollY : 0;
      const heightPx = Math.max(ticketBottom, b ? b.scrollHeight : 0, b ? b.offsetHeight : 0);
      return { widthMm: pxToMm(de.getBoundingClientRect().width || 0), heightMm: pxToMm(heightPx) };
    })()`, true);
    if (m && Number.isFinite(m.widthMm) && m.widthMm > 0 && m.widthMm < 70) widthMm = 58;
    if (m && Number.isFinite(m.heightMm)) contentMm = m.heightMm;
  } catch (_) { }

  const heightMm = Math.min(
    RECEIPT_MAX_PAGE_HEIGHT_MM,
    Math.max(Math.ceil(contentMm + 4), widthMm + 1)
  );

  // Make the document's own @page agree with the page size given to the printer.
  try {
    await printWin.webContents.executeJavaScript(`(() => {
      let s = document.getElementById('qms-receipt-page-size');
      if (!s) {
        s = document.createElement('style');
        s.id = 'qms-receipt-page-size';
        (document.head || document.documentElement).appendChild(s);
      }
      s.textContent = '@page { size: ${widthMm}mm ${heightMm}mm; margin: 0; }';
      return true;
    })()`, true);
  } catch (_) { }

  // Electron pageSize is in microns.
  return { widthMm, heightMm, pageSize: { width: widthMm * 1000, height: heightMm * 1000 } };
}

// Renders the receipt in an offscreen window and returns its pixels. Hidden windows cannot be
// captured reliably (UnknownVizError), offscreen rendering can. Zoom 2 gives the printer's
// 203 dpi enough detail; the window is destroyed after every ticket.
async function captureReceiptBitmap(receiptHtml, widthMm) {
  const cssWidth = widthMm === 58 ? 219 : 302;
  const zoom = 2;
  const win = new BrowserWindow({
    show: false,
    width: cssWidth * zoom,
    height: 600,
    webPreferences: {
      offscreen: true,
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
      backgroundThrottling: false
    }
  });
  try {
    win.webContents.setFrameRate(15);
    await win.webContents.loadURL('about:blank');
    await loadReceiptHtmlFast(win, receiptHtml);
    const cssHeight = await win.webContents.executeJavaScript(`(() => {
      document.body && (document.body.style.width = '${cssWidth}px');
      // Scrollbars would be captured and printed as a line under the ticket.
      const st = document.createElement('style');
      st.textContent = 'html,body{overflow:hidden !important}::-webkit-scrollbar{display:none !important}';
      (document.head || document.documentElement).appendChild(st);
      return Math.ceil(Math.max(document.documentElement.scrollHeight, document.body ? document.body.scrollHeight : 0));
    })()`, true);
    win.webContents.setZoomFactor(zoom);
    win.setContentSize(cssWidth * zoom, Math.max(20, Math.min(Number(cssHeight) || 600, 6000)) * zoom);
    await new Promise((r) => setTimeout(r, 250));
    const img = await win.webContents.capturePage();
    if (!img || img.isEmpty()) throw new Error('Receipt capture returned an empty image');
    const dip = img.getSize();
    const bitmap = img.toBitmap();
    const pixels = bitmap.length / 4;
    const ratio = Math.sqrt(pixels / (dip.width * dip.height));
    const width = Math.round(dip.width * ratio);
    const height = Math.floor(pixels / width);
    return { width, height, data: bitmap, channelOrder: 'bgra' };
  } finally {
    try { win.destroy(); } catch (_) { }
  }
}

function printReceiptSilent(printWin, printOptions) {
  return new Promise((resolve) => {
    printWin.webContents.print(printOptions, (success, failureReason) => {
      resolve({ success: Boolean(success), failureReason: failureReason || null });
    });
  });
}

// IPC handler to enumerate local printers via Electron (validates sender & classifies virtual devices)
ipcMain.handle('get-local-printers', async (event, options = {}) => {
  try {
    if (!isAuthorizedIpcSender(event, 'get-local-printers')) {
      logMsg('⚠️ Unauthorized IPC invocation for get-local-printers', true);
      return { success: false, error: 'Unauthorized IPC sender' };
    }

    const targetWin = BrowserWindow.fromWebContents(event.sender) || mainWindow;
    if (targetWin && !targetWin.isDestroyed()) {
      const forceRefresh = Boolean(options && options.forceRefresh);
      const { classified, fromCache } = await getCachedLocalPrinters(targetWin, { forceRefresh });
      const printers = classified.map(({ _raw, ...rest }) => rest);
      return {
        success: true,
        printers,
        eligiblePrinters: printers.filter(p => p.isEligible),
        fromCache
      };
    }
    return { success: false, error: 'Target window is not available' };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

// IPC handler for local silent receipt printing in Electron (with sender & structured payload validation)
ipcMain.handle('print-local-receipt', async (event, payload, options = {}) => {
  const run = async () => {
    const t0 = process.hrtime.bigint();
    const timings = {
      printersMs: 0,
      htmlMs: 0,
      renderMs: 0,
      spoolSubmitMs: 0,
      totalMs: 0,
      printersFromCache: false
    };
    const printRequestId =
      (payload && typeof payload.printRequestId === 'string' && payload.printRequestId.slice(0, 64)) ||
      `el_${Date.now().toString(36)}`;

    try {
      if (!isAuthorizedIpcSender(event, 'print-local-receipt')) {
        logMsg('⚠️ Unauthorized IPC invocation for print-local-receipt', true);
        return { success: false, submitted: false, error: 'Unauthorized IPC sender', printRequestId };
      }

      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        return { success: false, submitted: false, error: 'Invalid receipt payload (must be structured ticket data object)', printRequestId };
      }

      const ticketNumber = typeof payload.ticketNumber === 'string' ? payload.ticketNumber.trim() : '';
      const departmentName = typeof payload.departmentName === 'string' ? payload.departmentName.trim() : '';

      if (!ticketNumber || ticketNumber.length > 64) {
        return { success: false, submitted: false, error: 'Invalid or missing ticketNumber in receipt payload', printRequestId };
      }
      if (!departmentName || departmentName.length > 128) {
        return { success: false, submitted: false, error: 'Invalid or missing departmentName in receipt payload', printRequestId };
      }

      const safeOptions = typeof options === 'object' && options !== null ? options : {};
      const forcePrinterRefresh = Boolean(safeOptions.forcePrinterRefresh);
      // After a successful preflight in the same second, reuse the short-TTL printer cache
      // instead of calling getPrintersAsync again (often 1–3s on Windows).
      const preferCache = safeOptions.preferPrinterCache !== false;

      const targetCallerWin = BrowserWindow.fromWebContents(event.sender) || mainWindow;
      const tPrinters0 = process.hrtime.bigint();
      let allPrintersRaw = [];
      let classified = [];
      try {
        const listed = await getCachedLocalPrinters(targetCallerWin, {
          forceRefresh: forcePrinterRefresh || !preferCache
        });
        allPrintersRaw = listed.raw;
        classified = listed.classified;
        timings.printersFromCache = Boolean(listed.fromCache);
      } catch (_) {
        invalidateLocalPrintersCache();
        return {
          success: false,
          submitted: false,
          code: 'PRINTER_DISCOVERY_FAILED',
          error: 'Could not enumerate local printers',
          printRequestId,
          timings
        };
      }
      timings.printersMs = Number(process.hrtime.bigint() - tPrinters0) / 1e6;

      const eligiblePrinters = classified.filter((p) => p.isEligible);
      const rawPrinterName = safeOptions.printerName || payload.printerName;
      let targetDevice = undefined;

      if (typeof rawPrinterName === 'string' && rawPrinterName.trim()) {
        const cleanName = rawPrinterName.trim();
        if (!/^[\w\s\-\.\(\)\\\/:]+$/i.test(cleanName) || cleanName.length > 128) {
          return { success: false, submitted: false, code: 'INVALID_PRINTER_NAME', error: 'Invalid printer name format', printRequestId, timings };
        }
        const matched = classified.find(p => (p.name || '').toLowerCase() === cleanName.toLowerCase());
        if (!matched) {
          invalidateLocalPrintersCache();
          return {
            success: false,
            submitted: false,
            code: 'PRINTER_MISSING',
            error: `Configured printer "${cleanName}" is not installed or disconnected.`,
            printRequestId,
            timings
          };
        }
        if (matched.isVirtualOrPrompt) {
          return {
            success: false,
            submitted: false,
            code: 'REJECTED_VIRTUAL',
            error: `Configured printer "${cleanName}" is a virtual/file prompt printer and cannot print silently.`,
            printRequestId,
            timings
          };
        }
        const matchedReady = classifyElectronPrinterStatus(matched._raw || matched);
        if (!matchedReady.ready) {
          invalidateLocalPrintersCache();
          return {
            success: false,
            submitted: false,
            code: matchedReady.code || 'PRINTER_NOT_READY',
            error: matchedReady.message ||
              `Configured printer "${cleanName}" is not ready (${matchedReady.label}).`,
            printRequestId,
            timings
          };
        }
        targetDevice = matched.name;
      } else if (eligiblePrinters.length === 1) {
        const single = eligiblePrinters[0];
        const singleReady = classifyElectronPrinterStatus(single._raw || single);
        if (!singleReady.ready) {
          invalidateLocalPrintersCache();
          return {
            success: false,
            submitted: false,
            code: singleReady.code || 'PRINTER_NOT_READY',
            error: singleReady.message ||
              `Detected receipt printer "${single.name}" is not ready (${singleReady.label}).`,
            printRequestId,
            timings
          };
        }
        const receiptKeywords = [
          'THERMAL', 'RECEIPT', 'POS', 'TICKET', '80MM', '58MM',
          'TM-', 'TSP', 'STAR ', 'BIXOLON', 'SRP-', 'CITIZEN', 'CTS',
          'RONGTA', 'RP-', 'XPRINTER', 'XP-', 'ZEBRA', 'ESC/POS'
        ];
        const sNameUpper = (single.name || '').toUpperCase();
        const sDescUpper = (single.description || '').toUpperCase();
        const isThermal = receiptKeywords.some(kw => sNameUpper.includes(kw) || sDescUpper.includes(kw));
        if (!isThermal) {
          return {
            success: false,
            submitted: false,
            code: 'ADMIN_CONFIRMATION_REQUIRED',
            error: `Detected printer "${single.name}" has unknown receipt capability. Administrator must save an explicit printer name in dispenser settings.`,
            printRequestId,
            timings
          };
        }
        targetDevice = single.name;
      } else if (eligiblePrinters.length > 1) {
        const names = eligiblePrinters.map(p => `"${p.name}"`).join(', ');
        return {
          success: false,
          submitted: false,
          code: 'ADMIN_SELECTION_REQUIRED',
          error: `Multiple eligible receipt printers detected (${names}). Administrator selection is required in dispenser settings.`,
          printRequestId,
          timings
        };
      } else {
        invalidateLocalPrintersCache();
        return {
          success: false,
          submitted: false,
          code: 'NO_ELIGIBLE_PRINTER',
          error: 'No physical receipt printer found on local PC. Virtual printers (Print to PDF / XPS / Fax / OneNote) are excluded.',
          printRequestId,
          timings
        };
      }

      if (!payload.uniqueDocId) {
        payload.uniqueDocId = `qms_electron_${payload.ticketNumber || 'T'}_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
      }

      // Resolve relative /uploads/... logo to an inline data URI (cached) so about:blank prints the logo cleanly
      let effectivePayload = payload;
      if (!payload.logoDataUri && typeof payload.hospitalLogo === 'string' && payload.hospitalLogo.trim() && !/^data:image\//i.test(payload.hospitalLogo.trim())) {
        let senderOrigin = null;
        try {
          const senderUrl = event?.senderFrame?.url || event?.sender?.getURL?.() || '';
          if (senderUrl && /^https?:\/\//i.test(senderUrl)) {
            senderOrigin = new URL(senderUrl).origin;
          }
        } catch (_) { }
        const resolvedLogo = await resolveElectronReceiptLogoDataUri(payload.hospitalLogo, senderOrigin);
        if (resolvedLogo) {
          effectivePayload = { ...payload, logoDataUri: resolvedLogo };
        }
      }

      const tHtml0 = process.hrtime.bigint();
      const receiptHtml = renderControlledReceiptHtml(effectivePayload);
      timings.htmlMs = Number(process.hrtime.bigint() - tHtml0) / 1e6;

      const printWin = ensureReceiptPrintWindow();
      const tRender0 = process.hrtime.bigint();
      try {
        await loadReceiptHtmlFast(printWin, receiptHtml);
      } catch (loadErr) {
        // Recover from a poisoned reusable window once
        resetReceiptPrintWindow();
        const retryWin = ensureReceiptPrintWindow();
        await loadReceiptHtmlFast(retryWin, receiptHtml);
      }
      timings.renderMs = Number(process.hrtime.bigint() - tRender0) / 1e6;

      const copies = payload.isTestPrint ? 1 : 2;
      const receiptPage = await applyReceiptPageSize(_receiptPrintWin || printWin);
      const printOptions = {
        silent: true,
        printBackground: true,
        deviceName: targetDevice,
        copies,
        landscape: false,
        pageSize: receiptPage.pageSize,
        margins: { marginType: 'none' }
      };

      // Thermal receipt printers: raw ESC/POS (ticket image + cut). A driver-sized page lets
      // drivers like the Xprinter XP-80 pick their 3276 mm roll form and feed blank paper.
      const targetInfo = (allPrintersRaw || []).find((p) => p && p.name === targetDevice) || { name: targetDevice };
      const targetOpts = targetInfo.options || {};
      const useEscPos = Boolean(thermalEscPos) && thermalEscPos.shouldUseEscPos({
        name: targetInfo.name,
        displayName: targetInfo.displayName,
        description: targetInfo.description,
        driverName: targetOpts['printer-make-and-model'] || targetOpts['driver-name'] || ''
      });

      const tSpool0 = process.hrtime.bigint();
      let printMethod = 'electron-driver';
      let printResult;
      if (useEscPos) {
        printMethod = 'escpos-raw';
        try {
          const bitmap = await captureReceiptBitmap(receiptHtml, receiptPage.widthMm);
          const mono = thermalEscPos.rasterizeToMono(
            bitmap,
            thermalEscPos.PRINT_DOTS[receiptPage.widthMm === 58 ? '58mm' : '80mm']
          );
          const job = thermalEscPos.buildEscPosJob(mono, { copies });
          await thermalEscPos.submitRawToWindowsPrinter(targetDevice, job, {
            docName: `HitzQMS ${ticketNumber || 'ticket'} ${printRequestId}`
          });
          printResult = { success: true, failureReason: null };
        } catch (rawErr) {
          logMsg(`⚠️ [ESC/POS PRINT] req=${printRequestId} printer="${targetDevice}" failed: ${rawErr.message}`, true);
          printResult = {
            success: false,
            failureReason: rawErr.message,
            timedOut: rawErr.code === 'PRINT_TIMEOUT'
          };
        }
      } else {
        printResult = await Promise.race([
          printReceiptSilent(_receiptPrintWin || printWin, printOptions),
          new Promise((resolve) =>
            setTimeout(() => resolve({ success: false, failureReason: 'PRINT_TIMEOUT', timedOut: true }), 10000)
          )
        ]);
      }
      timings.spoolSubmitMs = Number(process.hrtime.bigint() - tSpool0) / 1e6;
      timings.totalMs = Number(process.hrtime.bigint() - t0) / 1e6;

      const round = (n) => Number(Number(n).toFixed(1));
      const timingOut = {
        printersMs: round(timings.printersMs),
        htmlMs: round(timings.htmlMs),
        renderMs: round(timings.renderMs),
        spoolSubmitMs: round(timings.spoolSubmitMs),
        totalMs: round(timings.totalMs),
        printersFromCache: timings.printersFromCache,
        copies,
        note: 'spoolSubmitMs ends at Electron print callback (Windows spool acceptance), not physical paper start'
      };

      logMsg(
        `🖨️ [ELECTRON PRINT] req=${printRequestId} ticket=${ticketNumber} printer="${targetDevice}" copies=${copies} ` +
        `method=${printMethod} page=${receiptPage.widthMm}x${receiptPage.heightMm}mm portrait ` +
        `printers=${timingOut.printersMs}ms(cache=${timingOut.printersFromCache}) html=${timingOut.htmlMs}ms ` +
        `render=${timingOut.renderMs}ms spoolSubmit=${timingOut.spoolSubmitMs}ms total=${timingOut.totalMs}ms`
      );

      if (printResult.timedOut) {
        invalidateLocalPrintersCache();
        // Tear down wedged print window so the next print gets a clean Chromium renderer
        resetReceiptPrintWindow();
        return {
          success: false,
          submitted: false,
          isUncertain: true,
          code: 'PRINT_TIMEOUT',
          error: 'Local receipt printing timed out after 10s',
          printRequestId,
          timings: timingOut,
          physicalOutputConfirmed: false
        };
      }

      if (printResult.success) {
        return {
          success: true,
          submitted: true,
          isUncertain: false,
          uniqueDocId: payload.uniqueDocId,
          printerName: targetDevice || 'Default',
          copies,
          printRequestId,
          timings: timingOut,
          physicalOutputConfirmed: false,
          statusNote:
            'Submitted to local Electron printer (spool acceptance). Physical paper start is not confirmed by this callback.'
        };
      }

      invalidateLocalPrintersCache();
      return {
        success: false,
        submitted: false,
        isUncertain: false,
        code: 'LOCAL_PRINT_FAILED',
        error: printResult.failureReason || 'Print failed in Electron',
        printRequestId,
        timings: timingOut,
        physicalOutputConfirmed: false
      };
    } catch (err) {
      timings.totalMs = Number(process.hrtime.bigint() - t0) / 1e6;
      return {
        success: false,
        submitted: false,
        isUncertain: false,
        error: err.message,
        printRequestId,
        timings: {
          printersMs: Number(timings.printersMs.toFixed(1)),
          htmlMs: Number(timings.htmlMs.toFixed(1)),
          renderMs: Number(timings.renderMs.toFixed(1)),
          spoolSubmitMs: Number(timings.spoolSubmitMs.toFixed(1)),
          totalMs: Number(timings.totalMs.toFixed(1)),
          printersFromCache: timings.printersFromCache
        },
        physicalOutputConfirmed: false
      };
    }
  };

  // Serialize so concurrent taps cannot mix receipt HTML in the shared window
  const job = _receiptPrintChain.then(run, run);
  _receiptPrintChain = job.then(() => undefined, () => undefined);
  return job;
});

// Keep the native Electron window inside the selected monitor's logical pixels.
function qmsWindowOptions(preferredWidth, preferredHeight, anchorWindow = null) {
  const display = anchorWindow && !anchorWindow.isDestroyed()
    ? screen.getDisplayMatching(anchorWindow.getBounds()) : screen.getPrimaryDisplay();
  const area = display.workArea;
  const width = Math.min(Math.max(320, Number(preferredWidth) || 1280), area.width);
  const height = Math.min(Math.max(240, Number(preferredHeight) || 800), area.height);
  return {
    width, height, minWidth: Math.min(320, area.width), minHeight: Math.min(240, area.height),
    x: area.x + Math.floor((area.width - width) / 2), y: area.y + Math.floor((area.height - height) / 2)
  };
}

function qmsTrackWindowDisplay(win) {
  const fit = () => {
    if (win.isDestroyed()) return;
    const bounds = win.getBounds();
    const area = screen.getDisplayMatching(bounds).workArea;
    win.setMinimumSize(Math.min(320, area.width), Math.min(240, area.height));
    // Windows manages native maximized/fullscreen bounds after a rotation.
    if (win.isFullScreen() || win.isMaximized() || win.isMinimized()) return;
    const width = Math.min(bounds.width, area.width);
    const height = Math.min(bounds.height, area.height);
    const x = Math.max(area.x, Math.min(bounds.x, area.x + area.width - width));
    const y = Math.max(area.y, Math.min(bounds.y, area.y + area.height - height));
    if (x !== bounds.x || y !== bounds.y || width !== bounds.width || height !== bounds.height) {
      win.setBounds({ x, y, width, height });
    }
  };
  screen.on('display-metrics-changed', fit);
  screen.on('display-removed', fit);
  win.on('moved', fit);
  win.on('leave-full-screen', fit);
  win.on('unmaximize', fit);
  win.on('closed', () => {
    screen.removeListener('display-metrics-changed', fit);
    screen.removeListener('display-removed', fit);
  });
  fit();
}

// IPC handler to open a dedicated kiosk or dispenser window inside Electron with full security and preload
ipcMain.handle('open-kiosk-window', async (event, targetUrl, options = {}) => {
  try {
    if (!isAuthorizedIpcSender(event, 'open-kiosk-window')) {
      logMsg('⚠️ Unauthorized IPC invocation for open-kiosk-window', true);
      return { success: false, error: 'Unauthorized IPC sender' };
    }

    if (!targetUrl || typeof targetUrl !== 'string') {
      return { success: false, error: 'Invalid target URL' };
    }

    const config = loadAppConfig();
    if (!isAllowedAppOrigin(targetUrl, config)) {
      logMsg(`🛑 Blocked open-kiosk-window to unauthorized origin: ${targetUrl}`, true);
      return { success: false, error: 'Unauthorized target URL origin' };
    }

    logMsg(`🖥️ Opening dedicated Electron kiosk window: ${targetUrl}`);
    const width = options.width || 1280;
    const height = options.height || 800;

    const kioskWin = new BrowserWindow({
      ...qmsWindowOptions(width, height, BrowserWindow.fromWebContents(event.sender)),
      title: options.title || 'HitzQMS — Dispenser Kiosk',
      autoHideMenuBar: true,
      backgroundThrottling: false,
      webPreferences: {
        preload: path.join(__dirname, 'preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webSecurity: true,
        backgroundThrottling: false,
        autoplayPolicy: 'no-user-gesture-required'
      }
    });

    qmsTrackWindowDisplay(kioskWin);

    trustedKioskWindows.add(kioskWin);
    kioskWin.on('closed', () => {
      trustedKioskWindows.delete(kioskWin);
    });

    kioskWin.loadURL(targetUrl);
    return { success: true };
  } catch (err) {
    logMsg(`❌ Failed to open kiosk window: ${err.message}`, true);
    return { success: false, error: err.message };
  }
});

// Dedicated client installer ships packaging/client-package.marker (and/or CLIENT_PACKAGE).
// Markers in the source tree must NOT force client mode during `npm run dev:peshawar`.
function isClientPackageBuild() {
  if (process.env.QMS_CLIENT_PACKAGE === '1') return true;
  if (!app.isPackaged) return false;
  const markers = [
    path.join(__dirname, 'packaging', 'client-package.marker'),
    path.join(__dirname, 'CLIENT_PACKAGE'),
    process.resourcesPath ? path.join(process.resourcesPath, 'app', 'packaging', 'client-package.marker') : null,
    process.resourcesPath ? path.join(process.resourcesPath, 'app', 'CLIENT_PACKAGE') : null
  ].filter(Boolean);
  return markers.some((p) => {
    try { return fs.existsSync(p); } catch (_) { return false; }
  });
}

// Determine whether this PC hosts the Main Server backend (PostgreSQL/Express/Socket.IO).
// Installation mode (NSIS) is authoritative for hosting.
// Device role only selects the local UI (admin vs dispenser/counter/display) and must NOT
// disable hosting — that is how Combined Main Server + Local Workstation works.
function isServerMode(config) {
  if (isClientPackageBuild()) return false;
  if (!config) return true;
  const mode = config.installationMode || readInstallerInstallationMode();
  if (mode === 'client') return false;
  // Legacy: transport sentinel "client" without an explicit server install.
  if (String(config.deviceRole || '').toLowerCase() === 'client' && mode !== 'server') return false;
  return true;
}

// Simple safe logger for production diagnostic log
function logMsg(msg, isError = false) {
  const timestamp = new Date().toISOString();
  const line = `[${timestamp}] ${msg}\n`;
  if (isError) {
    console.error(line);
  } else {
    console.log(line);
  }
  try {
    const logDir = app.getPath('userData');
    if (!fs.existsSync(logDir)) fs.mkdirSync(logDir, { recursive: true });
    fs.appendFileSync(path.join(logDir, 'app.log'), line, 'utf8');
  } catch (e) {
    // Ignore log file write failure
  }
}

let didElectronStartBackend = false;

// One probe of the installed backend. A miss is not final; callers retry within a bound.
function probeBackendHealth(port = isolatedDefaultHttpPort(), timeoutMs = 1500) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const req = http.get(`http://127.0.0.1:${port}/api/health`, { timeout: timeoutMs }, (res) => {
      let body = '';
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => {
        try {
          const data = JSON.parse(body);
          const isQms = Boolean(
            data.app === 'hospital-qms' ||
            data.service === 'HitzQMS' ||
            data.service === 'Hospital Queue Management System' ||
            data.productName === 'HitzQMS' ||
            data.databaseProvider === 'local_postgresql'
          );
          finish(isQms && (res.statusCode === 503 || (res.statusCode >= 200 && res.statusCode < 500)));
        } catch (_) {
          finish(false);
        }
      });
    });
    req.on('error', () => finish(false));
    req.on('timeout', () => {
      req.destroy();
    });
  });
}

// Check if backend is already running. Early boot refusals are retried before deciding it is down.
function isBackendAlreadyRunning(port = isolatedDefaultHttpPort()) {
  const maxAttempts = 8;
  const retryDelayMs = 500;
  return (async () => {
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (await probeBackendHealth(port, 1500)) return true;
      if (attempt < maxAttempts) {
        await new Promise((r) => setTimeout(r, retryDelayMs));
      }
    }
    return false;
  })();
}

// Retrieve listening PIDs for a specific TCP port using netstat
function getListeningPidsForPort(port = isolatedDefaultHttpPort()) {
  try {
    const safePort = parseInt(port, 10);
    if (!Number.isFinite(safePort) || safePort <= 0 || safePort > 65535) return [];
    const { execFileSync } = require('child_process');
    const sysRoot = process.env.SystemRoot || 'C:\\Windows';
    const netstatExe = path.join(sysRoot, 'System32', 'netstat.exe');
    const exe = fs.existsSync(netstatExe) ? netstatExe : 'netstat.exe';
    const netstatOut = execFileSync(exe, ['-ano', '-p', 'tcp'], {
      encoding: 'utf8',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000
    });
    if (!netstatOut) return [];
    const portMarker = `:${safePort}`;
    const lines = netstatOut.split('\n').map(l => l.trim()).filter(Boolean);
    const pids = new Set();
    for (const line of lines) {
      if (line.includes(portMarker) && line.includes('LISTENING')) {
        const parts = line.split(/\s+/);
        const pid = parts[parts.length - 1];
        if (pid && pid !== '0' && Number(pid) !== process.pid) {
          pids.add(Number(pid));
        }
      }
    }
    return Array.from(pids);
  } catch (_) {
    return [];
  }
}

function safeTaskKill(pid) {
  const safePid = parseInt(pid, 10);
  if (!Number.isFinite(safePid) || safePid <= 0) return;
  try {
    const { execFileSync } = require('child_process');
    const sysRoot = process.env.SystemRoot || 'C:\\Windows';
    const taskkillExe = path.join(sysRoot, 'System32', 'taskkill.exe');
    const exe = fs.existsSync(taskkillExe) ? taskkillExe : 'taskkill.exe';
    execFileSync(exe, ['/F', '/PID', String(safePid), '/T'], {
      windowsHide: true,
      stdio: 'ignore',
      timeout: 5000
    });
  } catch (_) {}
}

// Safely retrieve full process identity (Name, Path, CommandLine, OwnerUser, ServiceName, ParentProcess)
function getProcessFullIdentity(pid) {
  if (!pid || pid === '0' || Number(pid) === process.pid) return null;
  try {
    const { execFileSync } = require('child_process');
    const script = `
      $proc = Get-CimInstance Win32_Process -Filter "ProcessId = ${pid}" -ErrorAction SilentlyContinue
      if (-not $proc) { return "{}" }
      $owner = Invoke-CimMethod -InputObject $proc -MethodName GetOwner -ErrorAction SilentlyContinue
      $svc = Get-CimInstance Win32_Service -Filter "ProcessId = ${pid}" -ErrorAction SilentlyContinue
      $parent = if ($proc.ParentProcessId) { Get-CimInstance Win32_Process -Filter "ProcessId = $($proc.ParentProcessId)" -ErrorAction SilentlyContinue } else { $null }
      
      [PSCustomObject]@{
        ProcessId = $proc.ProcessId
        ParentProcessId = $proc.ParentProcessId
        ParentName = if ($parent) { $parent.Name } else { $null }
        Name = $proc.Name
        ExecutablePath = $proc.ExecutablePath
        CommandLine = $proc.CommandLine
        OwnerUser = if ($owner) { $owner.User } else { $null }
        OwnerDomain = if ($owner) { $owner.Domain } else { $null }
        ServiceName = if ($svc) { $svc.Name } else { $null }
        ServiceDisplayName = if ($svc) { $svc.DisplayName } else { $null }
      } | ConvertTo-Json -Compress
    `;
    const out = execFileSync('powershell.exe', ['-NoProfile', '-Command', script], {
      encoding: 'utf8',
      timeout: 4000,
      windowsHide: true
    }).trim();
    if (!out) return null;
    const res = JSON.parse(out);
    return res.ProcessId ? res : null;
  } catch (_) {
    return null;
  }
}

// Strictly verify whether a process PID matches the exact workspace backend script and runtime.
// Rejects any installed services, Windows Services (e.g. HospitalQMS-Backend), scheduled tasks, foreign user accounts, system accounts, or external apps.
function isExactWorkspaceDevBackend(pid, details) {
  if (!pid || !details) return false;

  const name = String(details.Name || '').toLowerCase();
  const cmdLine = String(details.CommandLine || '').toLowerCase().replace(/\\/g, '/');
  const exePath = String(details.ExecutablePath || '').toLowerCase().replace(/\\/g, '/');
  const workspacePath = __dirname.toLowerCase().replace(/\\/g, '/');
  const exactBackendScript = path.resolve(__dirname, 'backend', 'server.js').toLowerCase().replace(/\\/g, '/');

  // 1. Executable must be node.exe or electron.exe
  if (!name.includes('node') && !name.includes('electron')) {
    return false;
  }

  // 2. Exact match of this workspace's backend/server.js script
  if (!cmdLine.includes(exactBackendScript) && !(cmdLine.includes('backend/server.js') && cmdLine.includes(workspacePath))) {
    return false;
  }

  // 3. Must reside within this workspace directory root
  if (!cmdLine.includes(workspacePath)) {
    return false;
  }

  // 4. Must NOT be an installed service or packaged program directory (e.g. Program Files / ProgramData)
  if (cmdLine.includes('program files/hospitalqms') || cmdLine.includes('programdata/hospitalqms') || exePath.includes('program files/hospitalqms')) {
    return false;
  }

  // 5. Must NOT be associated with any registered Windows Service
  if (details.ServiceName) {
    return false;
  }

  // 6. Service / Task Scheduler association check:
  // Parent process must not be services.exe, svchost.exe, taskhostw.exe, or taskeng.exe
  const parentName = String(details.ParentName || '').toLowerCase();
  if (parentName.includes('services.exe') || parentName.includes('svchost.exe') || parentName.includes('taskhost') || parentName.includes('taskeng.exe')) {
    return false;
  }

  // 7. Ownership verification:
  // Prefer same interactive user. WMI owner lookup often fails without elevation
  // ("Owner: Unknown") even for our own ELECTRON_RUN_AS_NODE backend — do NOT
  // reject an exact workspace script match solely because owner is unresolved.
  const currentUser = (process.env.USERNAME || (os.userInfo && os.userInfo().username) || '').toLowerCase();
  const owner = String(details.OwnerUser || '').toLowerCase();
  if (owner.includes('system') || owner.includes('local service') || owner.includes('network service')) {
    return false;
  }
  if (owner && currentUser && owner !== currentUser) {
    return false;
  }

  return true;
}

// Validate QMS application identity and compatible runtime on a port before reusing it
/** Database port of this workspace's isolated development database (null outside dev mode). */
function expectedDevDatabasePort() {
  if (!isIsolatedDevMode) return null;
  const fromEnv = parseInt(process.env.LOCAL_PG_PORT || '', 10);
  if (Number.isFinite(fromEnv) && fromEnv > 0) return fromEnv;
  try {
    const creds = JSON.parse(fs.readFileSync(path.join(getQmsDataDir(), 'credentials.json'), 'utf8'));
    const p = parseInt(creds && creds.port, 10);
    return Number.isFinite(p) && p > 0 ? p : null;
  } catch (_) {
    return null;
  }
}

/** True in dev mode when a health response comes from a server on a different database. */
function isForeignDatabaseForDevMode(healthData) {
  const expected = expectedDevDatabasePort();
  if (!expected) return false;
  const reported = parseInt(healthData && healthData.db && healthData.db.port, 10);
  return Number.isFinite(reported) && reported > 0 && reported !== expected;
}

function validateQmsRuntime(port = isolatedDefaultHttpPort(), timeoutMs = 2500) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    const req = http.get(`http://127.0.0.1:${port}/api/health`, { timeout: timeoutMs }, (res) => {
      let body = '';
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => {
        try {
          const data = JSON.parse(body);
          const isQms = Boolean(
            data && (
              data.app === 'hospital-qms' ||
              data.service === 'HitzQMS' ||
              data.service === 'Hospital Queue Management System' ||
              data.productName === 'HitzQMS' ||
              data.databaseProvider === 'local_postgresql'
            )
          );
          const dbConnected = Boolean(
            isQms && (
              data.database === 'Connected' ||
              data.database === 'connected' ||
              data.databaseStatus === 'CONNECTED' ||
              (data.db && data.db.connected) ||
              (data.localDatabase && data.localDatabase.connected)
            )
          );
          const migrationsReady = Boolean(
            isQms && (data.migrationsReady === undefined ? true : Boolean(data.migrationsReady))
          );
          const initializing = Boolean(
            isQms && (
              data.initializing ||
              data.status === 'starting' ||
              data.status === 'migrating' ||
              (data.db && data.db.initializing) ||
              (data.db && data.db.state === 'CONNECTING')
            )
          );
          // Development must only ever use its own backend. An installed HitzQMS on this PC can
          // answer on the same port; attaching to it mixes the dev app with the installed
          // database (setup then looks for its token in the wrong folder).
          const foreignDatabase = isQms && isForeignDatabaseForDevMode(data);
          if (foreignDatabase) {
            logMsg(`🛑 [DEV ISOLATION] The QMS server on port ${port} uses database port ${data.db && data.db.port}, not this workspace's development database (${expectedDevDatabasePort()}). It is not reused.`, true);
          }
          finish({
            isValid: isQms && !foreignDatabase && (res.statusCode === 503 || (res.statusCode >= 200 && res.statusCode < 500)),
            foreignDatabase,
            dbConnected,
            migrationsReady,
            initializing,
            statusCode: res.statusCode,
            data
          });
        } catch (_) {
          finish({ isValid: false, dbConnected: false, statusCode: res.statusCode, data: null });
        }
      });
    });

    req.on('error', () => finish({ isValid: false, dbConnected: false, statusCode: 0, data: null }));
    req.on('timeout', () => {
      req.destroy();
      finish({ isValid: false, dbConnected: false, statusCode: 0, data: null });
    });
  });
}

let backendChildProcess = null;

// Auto-start backend Express server as an independent, detached child process
function readRuntimeEnvDisableCloudSyncFlag(runtimeRoot) {
  if (!runtimeRoot) return undefined;
  try {
    const runtimeEnvPath = path.join(runtimeRoot, '.env');
    if (!fs.existsSync(runtimeEnvPath)) return undefined;
    const parsed = require('dotenv').parse(fs.readFileSync(runtimeEnvPath, 'utf8'));
    if (parsed && Object.prototype.hasOwnProperty.call(parsed, 'QMS_DISABLE_CLOUD_SYNC')) {
      const val = String(parsed.QMS_DISABLE_CLOUD_SYNC ?? '').trim();
      return val !== '' ? val : undefined;
    }
  } catch (_) {}
  return undefined;
}

function buildBackendChildEnv({
  baseEnv = process.env,
  portToUse,
  backendDir,
  packaged = app.isPackaged,
  lahoreDev = isLahoreDevMode,
  peshawarDev = isPeshawarDevMode,
  universalProduct = isUniversalProduct(baseEnv),
  explicitOsFlag = explicitOsDisableCloudSync,
} = {}) {
  const isolatedDev = Boolean(lahoreDev || peshawarDev);
  const childEnv = {
    ...baseEnv,
    PORT: String(portToUse),
    ELECTRON_RUN_AS_NODE: '1',
    NODE_ENV: baseEnv.NODE_ENV || (isolatedDev ? 'development' : 'production'),
    // Prefer packaged modules; do not inherit workspace/dev NODE_PATH overrides
    NODE_PATH: path.join(backendDir, 'node_modules')
  };
  // Server mode must accept LAN clients. Loopback-only HOST breaks counters/displays on Wi-Fi.
  // PostgreSQL remains bound to 127.0.0.1 separately and is never exposed here.
  const requestedHost = String(baseEnv.HOST || '').trim();
  if (!requestedHost || requestedHost === '127.0.0.1' || requestedHost === 'localhost' || requestedHost === '::1') {
    childEnv.HOST = '0.0.0.0';
  } else {
    childEnv.HOST = requestedHost;
  }
  if (lahoreDev) {
    childEnv.QMS_DEV = '1';
    childEnv.QMS_LAHORE_DEV = '1';
    childEnv.QMS_UNIVERSAL_PRODUCT = '1';
    childEnv.QMS_BRANCH_KEY = baseEnv.QMS_BRANCH_KEY || 'qms-dev';
    const freshRuntimeFlag = explicitOsFlag === undefined
      ? readRuntimeEnvDisableCloudSyncFlag(baseEnv.QMS_RUNTIME_ROOT)
      : undefined;
    const fallbackFlag = baseEnv.QMS_DISABLE_CLOUD_SYNC !== undefined
      ? String(baseEnv.QMS_DISABLE_CLOUD_SYNC).trim()
      : '';
    const resolvedDevSyncFlag = explicitOsFlag !== undefined
      ? explicitOsFlag
      : (freshRuntimeFlag !== undefined ? freshRuntimeFlag : fallbackFlag);
    childEnv.QMS_DISABLE_CLOUD_SYNC = resolvedDevSyncFlag !== '' ? resolvedDevSyncFlag : '1';
    // Tell the backend whether this value is a real OS/administrator override or just the
    // persisted runtime .env setting (which Connect / Always On are allowed to change).
    if (explicitOsFlag === undefined) {
      childEnv.QMS_DISABLE_CLOUD_SYNC_SOURCE = 'runtime-env';
    } else {
      delete childEnv.QMS_DISABLE_CLOUD_SYNC_SOURCE;
    }
    childEnv.HOST = '0.0.0.0';
  } else if (packaged && universalProduct) {
    // Production HitzQMS Universal: C:\ProgramData\HitzQMS, never dev directories
    childEnv.QMS_UNIVERSAL_PRODUCT = '1';
    childEnv.QMS_BRANCH_KEY = baseEnv.QMS_BRANCH_KEY || 'qms-universal';
    delete childEnv.QMS_DEV;
    delete childEnv.QMS_LAHORE_DEV;
    delete childEnv.QMS_LAHORE_PRODUCT;
    delete childEnv.QMS_PESHAWAR_DEV;
    delete childEnv.QMS_RUNTIME_ROOT;
    delete childEnv.LOCAL_PG_HOST;
    delete childEnv.LOCAL_PG_PORT;
    delete childEnv.LOCAL_PG_DATABASE;
    delete childEnv.LOCAL_PG_USER;
    delete childEnv.LOCAL_PG_PASSWORD;
    // Never synthesize QMS_DISABLE_CLOUD_SYNC=1 for packaged production spawns;
    // preserve an explicit Windows environment override ('0' or '1') and otherwise
    // leave unset so backend/server.js loads persisted C:\ProgramData\HitzQMS\.env.
    if (childEnv.QMS_DISABLE_CLOUD_SYNC !== undefined) {
      const trimmedProdFlag = String(childEnv.QMS_DISABLE_CLOUD_SYNC).trim();
      if (trimmedProdFlag === '') {
        delete childEnv.QMS_DISABLE_CLOUD_SYNC;
      } else {
        childEnv.QMS_DISABLE_CLOUD_SYNC = trimmedProdFlag;
      }
    }
    childEnv.HOST = '0.0.0.0';
    childEnv.NODE_ENV = 'production';
  } else if (peshawarDev) {
    childEnv.QMS_PESHAWAR_DEV = '1';
    const peshSyncFlag = baseEnv.QMS_DISABLE_CLOUD_SYNC !== undefined
      ? String(baseEnv.QMS_DISABLE_CLOUD_SYNC).trim()
      : '';
    childEnv.QMS_DISABLE_CLOUD_SYNC = peshSyncFlag !== '' ? peshSyncFlag : '1';
    // Peshawar always advertises/binds for LAN multi-PC use on port 5100.
    childEnv.HOST = '0.0.0.0';
  } else if (childEnv.QMS_DISABLE_CLOUD_SYNC !== undefined) {
    // Non-isolated unpackaged / legacy spawn: never synthesize '1'; strip empty strings
    // so backend/server.js loads the persisted .env file cleanly.
    const trimmedOtherFlag = String(childEnv.QMS_DISABLE_CLOUD_SYNC).trim();
    if (trimmedOtherFlag === '') {
      delete childEnv.QMS_DISABLE_CLOUD_SYNC;
    } else {
      childEnv.QMS_DISABLE_CLOUD_SYNC = trimmedOtherFlag;
    }
  }
  // Unconditionally scrub all legacy SUPABASE_* env vars across every launch mode —
  // branch operates on local PostgreSQL and communicates only via the Head Office HTTPS publisher.
  scrubSupabaseEnv(childEnv);
  // Strip frontend/dev overrides that must not affect packaged backend
  delete childEnv.REACT_APP_API_URL;
  delete childEnv.REACT_APP_SOCKET_URL;
  delete childEnv.BROWSER;
  delete childEnv.ELECTRON_START_URL;
  return childEnv;
}

function startBackend(customPort) {
  // Belt-and-suspenders: packaged Client Workstation must never spawn Express/PostgreSQL.
  if (isClientPackageBuild()) {
    logMsg('🛑 [CLIENT PACKAGE] Refusing to start local Express backend on a Client Workstation.', true);
    return;
  }
  const modeCfg = loadAppConfig();
  // Combined mode keeps installationMode=server with a workstation deviceRole — still start Express once.
  if (modeCfg && modeCfg.installationMode === 'client') {
    logMsg('🛑 [CLIENT MODE] Refusing to start local Express backend on a client device.', true);
    return;
  }
  if (modeCfg && String(modeCfg.deviceRole || '').toLowerCase() === 'client' && modeCfg.installationMode !== 'server') {
    logMsg('🛑 [CLIENT MODE] Refusing to start local Express backend on a client device.', true);
    return;
  }
  if (modeCfg && isCombinedLocalWorkstation(modeCfg)) {
    logMsg('ℹ️ [COMBINED MODE] Hosting Main Server backend while local workstation UI role is active.');
  }
  if (isPackagedSystemBackendRequired()) {
    systemServiceUnavailable = true;
    logMsg(
      `🛑 [SYSTEM VAULT GUARD] Packaged production server prohibits interactive-user backend fallback. Start the "${getUniversalBackendTaskName()}" Scheduled Task (NT AUTHORITY\\SYSTEM).`,
      true
    );
    return false;
  }
  if (serverStarted) return;
  serverStarted = true;
  didElectronStartBackend = true;
  const config = modeCfg;
  const requestedPort = customPort || config.serverPort || isolatedDefaultHttpPort();
  let portToUse = lahoreServerPort(requestedPort);
  if (app.isPackaged && isUniversalProduct() && Number(portToUse) !== Number(requestedPort)) {
    logMsg(`Refusing legacy HTTP port ${requestedPort} for HitzQMS Universal. Using port ${portToUse}.`);
  }
  if (isIsolatedDevMode) {
    assertIsolatedHttpPort(portToUse);
  }
  logMsg(`🚀 Spawning detached Express backend server process on port ${portToUse}...`);
  try {
    const backendDir = path.resolve(__dirname, 'backend');
    const backendScript = path.join(backendDir, 'server.js');
    const expressPkg = path.join(backendDir, 'node_modules', 'express', 'package.json');

    if (!fs.existsSync(backendScript)) {
      throw new Error(`backend/server.js missing at ${backendScript}`);
    }
    if (!fs.existsSync(expressPkg)) {
      throw new Error(`backend/node_modules/express missing at ${expressPkg} — packaged runtime incomplete`);
    }

    // Packaged Electron-as-Node requires V8 snapshots beside Hospital-QMS.exe
    if (app.isPackaged) {
      const exeDir = path.dirname(process.execPath);
      const v8Snap = path.join(exeDir, 'v8_context_snapshot.bin');
      const snapBlob = path.join(exeDir, 'snapshot_blob.bin');
      if (!fs.existsSync(v8Snap) || !fs.existsSync(snapBlob)) {
        throw new Error(
          `Electron V8 snapshots missing beside ${process.execPath} ` +
          `(v8_context_snapshot.bin / snapshot_blob.bin). Backend launcher cannot use ELECTRON_RUN_AS_NODE.`
        );
      }
    }

    const childEnv = buildBackendChildEnv({
      baseEnv: process.env,
      portToUse,
      backendDir,
      packaged: app.isPackaged,
      lahoreDev: isLahoreDevMode,
      peshawarDev: isPeshawarDevMode,
      universalProduct: isUniversalProduct(),
      explicitOsFlag: explicitOsDisableCloudSync
    });

    let childStdio = 'ignore';
    let backendLogFd = null;
    try {
      const logDir = app.getPath('userData');
      if (!fs.existsSync(logDir)) fs.mkdirSync(logDir, { recursive: true });
      const backendLogFile = path.join(logDir, 'backend.log');
      backendLogFd = fs.openSync(backendLogFile, 'a');
      childStdio = ['ignore', backendLogFd, backendLogFd];
    } catch (_) {
      childStdio = 'ignore';
    }

    backendChildProcess = spawn(process.execPath, [backendScript], {
      detached: Boolean(app.isPackaged),
      stdio: childStdio,
      env: childEnv,
      cwd: backendDir,
      windowsHide: true
    });

    if (backendLogFd !== null) {
      try { fs.closeSync(backendLogFd); } catch (_) { }
    }

    backendChildProcess.on('exit', (code, signal) => {
      logMsg(`⚠️ Backend child process exited with code ${code}, signal ${signal}`, true);
    });

    backendChildProcess.on('error', (spawnErr) => {
      logMsg(`❌ Backend process spawn error: ${spawnErr.message}`, true);
    });

    if (app.isPackaged) {
      backendChildProcess.unref();
      logMsg(`✅ Detached Express backend process spawned successfully (PID: ${backendChildProcess.pid})`);
    } else {
      logMsg(`✅ Dev Express backend process spawned successfully (PID: ${backendChildProcess.pid})`);
    }
  } catch (err) {
    logMsg(`⚠️ Detached spawn failed: ${err.message}. Falling back to in-process initialization...`, true);
    try {
      require('./backend/server.js');
      logMsg('✅ Express backend initialized in-process as fallback');
    } catch (innerErr) {
      logMsg(`❌ In-process fallback failed: ${innerErr.message}`, true);
    }
  }
}

// Poll /api/health until the database is connected, or the bounded attempt window ends.
// An early refusal, timeout, or incomplete payload is retried. It is not a final failure.
// Returns: { reachable: boolean, dbConnected: boolean, isQms: boolean }
/**
 * Lightweight Socket.IO handshake probe (polling transport).
 * Confirms the central QMS Socket.IO endpoint answers without requiring browser WebSocket.
 */
function probeSocketIo(baseUrl, timeoutMs = 4000) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    try {
      const root = String(baseUrl || '').replace(/\/$/, '');
      const probeUrl = `${root}/socket.io/?EIO=4&transport=polling`;
      const req = http.get(probeUrl, { timeout: timeoutMs }, (res) => {
        let body = '';
        res.on('data', (c) => { body += c; });
        res.on('end', () => {
          const ok = res.statusCode >= 200 && res.statusCode < 500 && (
            /sid/i.test(body) ||
            body.includes('0{') ||
            (res.headers['content-type'] || '').includes('javascript') ||
            (res.headers['content-type'] || '').includes('json')
          );
          finish(ok
            ? { ok: true, transport: 'polling' }
            : { ok: false, error: `Unexpected Socket.IO response (HTTP ${res.statusCode})` });
        });
      });
      req.on('error', (err) => finish({ ok: false, error: err.message }));
      req.on('timeout', () => {
        req.destroy();
        finish({ ok: false, error: 'Socket.IO probe timed out' });
      });
    } catch (err) {
      finish({ ok: false, error: err.message });
    }
  });
}

/**
 * Installation id the LOCAL backend must report, or null when no check applies
 * (default identity, remote Main Server, development).
 */
function expectedLocalInstallationId(url) {
  if (!app.isPackaged || isIsolatedDevMode) return null;
  let host = '';
  try { host = new URL(url).hostname; } catch (_) { return null; }
  if (!isLoopbackHost(host)) return null;
  const inst = resolveActiveInstance();
  if (!inst.isolated) return null;
  return inst.valid ? inst.instanceId : 'unresolved';
}

function waitForServer(url, timeoutMs = 60000) {
  const startTime = Date.now();
  const retryDelayMs = 1000;
  const maxAttempts = Math.max(1, Math.ceil(timeoutMs / retryDelayMs));
  return new Promise((resolve) => {
    let attempt = 0;
    let consecutivePersistentErrors = 0;

    const windowClosed = () => attempt >= maxAttempts || (Date.now() - startTime) >= timeoutMs;

    const retryOrFinish = (result) => {
      if (!windowClosed()) {
        setTimeout(check, retryDelayMs);
        return;
      }
      resolve(result);
    };

    const check = () => {
      attempt += 1;
      let settled = false;
      const finish = (result, ready, abortEarly = false) => {
        if (settled) return;
        settled = true;
        if (ready || abortEarly) return resolve(result);
        const elapsedSec = Math.round((Date.now() - startTime) / 1000);
        const phaseNote = result.healthStatus ? ` status=${result.healthStatus}` : '';
        logMsg(`⏳ Backend readiness retry ${attempt}/${maxAttempts} (elapsed: ${elapsedSec}s${phaseNote})`);
        retryOrFinish(result);
      };

      const req = http.get(url, { timeout: 4000 }, (res) => {
        let body = '';
        res.on('data', chunk => { body += chunk; });
        res.on('end', () => {
          let data = null;
          try { data = JSON.parse(body); } catch (_) { data = null; }
          const isQms = Boolean(data && (
            data.app === 'hospital-qms' ||
            data.service === 'HitzQMS' ||
            data.service === 'Hospital Queue Management System' ||
            data.productName === 'HitzQMS' ||
            data.databaseProvider === 'local_postgresql'
          ));
          const dbConnected = Boolean(isQms && (
            data.database === 'Connected' ||
            data.database === 'connected' ||
            data.databaseStatus === 'CONNECTED' ||
            (data.db && data.db.connected) ||
            (data.localDatabase && data.localDatabase.connected)
          ));
          const migrationsReady = Boolean(
            isQms && (data.migrationsReady === undefined ? true : Boolean(data.migrationsReady))
          );
          const dbState = (data && data.db && data.db.state) || (dbConnected ? 'CONNECTED' : 'UNKNOWN');
          const healthStatus = (data && data.status) || '';
          const hasExplicitInitFlag = typeof data.initializing === 'boolean' || (data.db && typeof data.db.initializing === 'boolean');
          const isInitializing = Boolean(isQms && (
            data.initializing === true ||
            healthStatus === 'starting' ||
            healthStatus === 'migrating' ||
            (data.db && data.db.initializing === true) ||
            (!hasExplicitInitFlag && dbState === 'CONNECTING')
          ));
          const isAuthFailure = Boolean(data && data.db && data.db.isAuthFailure);
          const lastError = (data && ((data.localDatabase && data.localDatabase.lastError) || (data.db && data.db.lastError) || (data.migration && data.migration.error))) || null;

          const expectedInstallationId = expectedLocalInstallationId(url);
          if (isQms && expectedInstallationId && data.installationId !== expectedInstallationId) {
            logMsg(`🛑 ${url} answered as installation "${data.installationId || 'default'}", expected "${expectedInstallationId}". Not using another installation's backend.`, true);
            return finish({
              reachable: false,
              dbConnected: false,
              migrationsReady: false,
              healthStatus: 'wrong_installation',
              lastError: `Port answered by another HitzQMS installation (${data.installationId || 'default'})`
            }, false);
          }

          if (isQms && isForeignDatabaseForDevMode(data)) {
            logMsg(`🛑 ${url} is a QMS server on database port ${data.db && data.db.port}, not this workspace's development database (${expectedDevDatabasePort()}). Not using it.`, true);
            return finish({
              reachable: false,
              dbConnected: false,
              migrationsReady: false,
              healthStatus: 'wrong_installation',
              lastError: `Port answered by another HitzQMS server (database port ${data.db && data.db.port})`
            }, false);
          }

          if (dbConnected && migrationsReady) {
            logMsg(`✅ Backend health check passed — verified HitzQMS database connected and migrations ready`);
            return finish({
              reachable: true,
              dbConnected: true,
              migrationsReady: true,
              isQms: true,
              initializing: false,
              persistentFailure: false,
              healthStatus: healthStatus || 'ok',
              dbState,
              lastError: null,
              message: data.message || null
            }, true);
          }

          if (!isQms) {
            consecutivePersistentErrors = 0;
            return finish({
              reachable: false,
              dbConnected: false,
              migrationsReady: false,
              isQms: false,
              initializing: false,
              persistentFailure: false,
              healthStatus: '',
              dbState: 'UNKNOWN',
              lastError: null,
              message: null
            }, false);
          }

          const isImmediateFatal =
            healthStatus === 'incompatible_schema' ||
            isAuthFailure ||
            dbState === 'NOT_CONFIGURED';

          const isConfirmedPersistentDbFailure =
            (!dbConnected && !isInitializing && (dbState === 'ERROR' || dbState === 'DISCONNECTED')) ||
            (dbConnected && !migrationsReady && healthStatus === 'migration_failed');

          if (isImmediateFatal) {
            logMsg(`❌ Backend reported fatal startup error (status=${healthStatus}, dbState=${dbState}): ${lastError || data.message || 'unknown'}`, true);
            return finish({
              reachable: true,
              dbConnected,
              migrationsReady,
              isQms: true,
              initializing: false,
              persistentFailure: true,
              healthStatus,
              dbState,
              lastError: lastError || data.message || null,
              message: data.message || null
            }, false, true);
          }

          if (isConfirmedPersistentDbFailure) {
            consecutivePersistentErrors += 1;
            const threshold = healthStatus === 'migration_failed' ? 3 : 2;
            if (consecutivePersistentErrors >= threshold) {
              logMsg(`❌ Backend confirmed persistent database failure after startup grace (status=${healthStatus}, dbState=${dbState}): ${lastError || data.message || 'unavailable'}`, true);
              return finish({
                reachable: true,
                dbConnected,
                migrationsReady,
                isQms: true,
                initializing: false,
                persistentFailure: true,
                healthStatus,
                dbState,
                lastError: lastError || data.message || null,
                message: data.message || null
              }, false, true);
            }
          } else {
            consecutivePersistentErrors = 0;
          }

          finish({
            reachable: true,
            dbConnected,
            migrationsReady,
            isQms: true,
            initializing: isInitializing,
            persistentFailure: false,
            healthStatus,
            dbState,
            lastError,
            message: data.message || null
          }, false);
        });
      });
      req.on('error', () => {
        consecutivePersistentErrors = 0;
        finish({
          reachable: false,
          dbConnected: false,
          migrationsReady: false,
          isQms: false,
          initializing: false,
          persistentFailure: false,
          healthStatus: '',
          dbState: 'UNKNOWN',
          lastError: null,
          message: null
        }, false);
      });
      req.on('timeout', () => req.destroy());
    };

    check();
  });
}

function createWindow(portConflictDetails = null) {
  const candidateIconPaths = [
    path.join(__dirname, 'build', 'icon.ico'),
    path.join(__dirname, 'build', 'icon.png'),
    ...(process.resourcesPath ? [
      path.join(process.resourcesPath, 'app', 'build', 'icon.ico'),
      path.join(process.resourcesPath, 'app', 'build', 'icon.png')
    ] : [])
  ];
  const iconPath = candidateIconPaths.find(p => fs.existsSync(p)) || path.join(__dirname, 'build', 'icon.ico');
  const initialTitle = isIsolatedDevMode
    ? isolatedDevBanner()
    : (isSetupPreview ? 'HitzQMS — Setup Preview' : 'HitzQMS');

  const mainWindowWebPreferences = {
    preload: path.join(__dirname, 'preload.js'),
    contextIsolation: true,
    nodeIntegration: false,
    sandbox: true,
    webSecurity: true,
    backgroundThrottling: false, // Keep kiosk/dispenser/display sockets alive while idle
    autoplayPolicy: 'no-user-gesture-required' // QMS-009: Scoped to QMS audio display window
  };

  mainWindow = new BrowserWindow({
    ...qmsWindowOptions(1366, 768),
    title: initialTitle,
    icon: iconPath,
    autoHideMenuBar: true,
    backgroundThrottling: false,
    webPreferences: mainWindowWebPreferences
  });

  qmsTrackWindowDisplay(mainWindow);

  trustedKioskWindows.add(mainWindow);

  // Prevent Chromium from throttling timers/WebSockets on idle or occluded kiosk windows
  if (mainWindow.webContents && typeof mainWindow.webContents.setBackgroundThrottling === 'function') {
    mainWindow.webContents.setBackgroundThrottling(false);
  }

  // Keep display/session alive for unattended dispenser and TV displays
  if (typeof global.__qmsPowerSaveBlockerId !== 'number' && powerSaveBlocker && typeof powerSaveBlocker.start === 'function') {
    try {
      global.__qmsPowerSaveBlockerId = powerSaveBlocker.start('prevent-display-sleep');
      logMsg(`💡 powerSaveBlocker started (id=${global.__qmsPowerSaveBlockerId})`);
    } catch (err) {
      logMsg(`⚠️ powerSaveBlocker unavailable: ${err.message}`, true);
    }
  }

  // On OS wake, nudge renderer to reconnect sockets / renew session without a click
  if (powerMonitor && typeof powerMonitor.on === 'function') {
    const notifyResume = (reason) => {
      try {
        if (mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents) {
          mainWindow.webContents.executeJavaScript(
            `window.dispatchEvent(new CustomEvent('qms:connection-status',{detail:{status:'reconnecting',reason:${JSON.stringify(reason)}}}));` +
            `window.dispatchEvent(new Event('online'));`,
            true
          ).catch(() => { });
        }
      } catch (_) {
        /* ignore */
      }
    };
    powerMonitor.on('resume', () => notifyResume('os-resume'));
    powerMonitor.on('unlock-screen', () => notifyResume('os-unlock'));
  }

  // Ensure audio is unmuted for unattended kiosk display announcements
  if (mainWindow.webContents && typeof mainWindow.webContents.setAudioMuted === 'function') {
    mainWindow.webContents.setAudioMuted(false);
  }

  mainWindow.on('page-title-updated', (event) => {
    if (isIsolatedDevMode) {
      event.preventDefault();
      mainWindow.setTitle(isolatedDevBanner());
      return;
    }
    if (isSetupPreview) {
      event.preventDefault();
      const currentConfig = loadAppConfig();
      if (!currentConfig.setupCompleted) {
        mainWindow.setTitle('HitzQMS — Setup Preview');
      } else {
        const brandName = currentConfig.hospitalName ? `${currentConfig.hospitalName} — HitzQMS` : 'HitzQMS';
        mainWindow.setTitle(brandName);
      }
    }
  });

  // Block unauthorized navigation to prevent attacker-controlled external pages from retaining privileged IPC access
  mainWindow.webContents.on('will-navigate', (navEvent, navigationUrl) => {
    const currentConfig = loadAppConfig();
    if (!isAllowedAppOrigin(navigationUrl, currentConfig)) {
      navEvent.preventDefault();
      logMsg(`🛑 Blocked unauthorized navigation to external/untrusted URL: ${navigationUrl}`, true);
    }
  });

  // Allow internal application kiosk windows with secure preload; block unauthorized popups
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    const currentConfig = loadAppConfig();
    if (isAllowedAppOrigin(url, currentConfig)) {
      logMsg(`🖥️ Allowing internal Electron window for: ${url}`);
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          autoHideMenuBar: true,
          webPreferences: {
            preload: path.join(__dirname, 'preload.js'),
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
            webSecurity: true,
            backgroundThrottling: false,
            autoplayPolicy: 'no-user-gesture-required'
          }
        }
      };
    }
    logMsg(`🛑 Denied unauthorized popup window creation to: ${url}`, true);
    return { action: 'deny' };
  });

  // Trust internal child windows allowed by setWindowOpenHandler so kiosk IPC works reliably
  mainWindow.webContents.on('did-create-window', (childWin) => {
    try {
      if (childWin && !childWin.isDestroyed()) {
        trustedKioskWindows.add(childWin);
        childWin.on('closed', () => trustedKioskWindows.delete(childWin));
      }
    } catch (_) { }
  });

  // Prewarm hidden receipt print window asynchronously once UI loads so first print is instant
  mainWindow.webContents.once('did-finish-load', () => {
    cancelReceiptPrintWindowPrewarm();
    if (isAppQuitting) return;
    _receiptPrintPrewarmTimer = setTimeout(() => {
      _receiptPrintPrewarmTimer = null;
      if (isAppQuitting || !mainWindow || mainWindow.isDestroyed()) return;
      prewarmReceiptPrintWindow();
    }, 1200);
    if (typeof _receiptPrintPrewarmTimer.unref === 'function') {
      _receiptPrintPrewarmTimer.unref();
    }
  });

  const config = loadAppConfig();
  const serverMode = isServerMode(config);
  const combinedLocal = isCombinedLocalWorkstation(config);
  const port = lahoreServerPort(process.env.PORT || config.serverPort || (isIsolatedDevMode || isClientPackageBuild() || config.installationMode === 'client' || isLahoreProduct()
    ? isolatedDefaultHttpPort()
    : LAHORE_DEFAULT_HTTP_PORT));
  // SERVER / COMBINED MODE: local Express is always on this machine — use validated loopback.
  // REMOTE CLIENT MODE: never synthesize localhost — empty host means unconfigured.
  let targetServerUrl = '';
  if (serverMode) {
    // Requirement: same-machine workstation connects via http://127.0.0.1:ACTUAL_SERVER_PORT
    targetServerUrl = `http://127.0.0.1:${port}`;
  } else if (config.allowSameMachine && config.serverHost && isLoopbackHost(config.serverHost)) {
    targetServerUrl = `http://127.0.0.1:${port}`;
  } else if (config.serverHost && !isLoopbackHost(config.serverHost)) {
    targetServerUrl = `http://${config.serverHost}:${port}`;
  } else if (config.serverUrl && !isLoopbackHost((() => { try { return new URL(config.serverUrl).hostname; } catch (_) { return ''; } })())) {
    targetServerUrl = String(config.serverUrl).replace(/\/$/, '');
  }

  const dispIdx = process.argv.indexOf('--dispenser');
  const targetDispCode = dispIdx !== -1 && process.argv[dispIdx + 1] ? process.argv[dispIdx + 1] : null;

  const isSetupMode = process.argv.includes('--setup') || process.env.SETUP_MODE === '1' || !config.setupCompleted;
  const isAudioTestMode = process.env.QMS_AUDIO_TEST === '1' || process.argv.includes('--test-audio-unattended');
  const appStartUrl = !targetServerUrl
    ? ''
    : (targetDispCode
      ? `${targetServerUrl}/#/dispenser/${encodeURIComponent(targetDispCode)}`
      : (isAudioTestMode ? `${targetServerUrl}/#/waiting-area` : (isSetupMode ? `${targetServerUrl}/#/setup` : targetServerUrl)));

  logMsg(`🎯 Architecture Mode: ${serverMode
    ? (combinedLocal
      ? `COMBINED MODE (Main Server + Local ${String(config.deviceRole || 'workstation').toUpperCase()})`
      : 'SERVER MODE (Central Host)')
    : 'CLIENT MODE (Terminal Client)'}`);
  logMsg(`🌐 Target server URL for renderer: ${appStartUrl || '(not configured — connection wizard)'}`);
  logMsg(`📡 LAN discovery UDP port: ${getDiscoveryPort()}`);

  if (serverMode) {
    if (portConflictDetails) {
      logMsg(`⚠️ [SERVER MODE] Port conflict detected on port ${portConflictDetails.port}. Presenting diagnostic conflict screen.`);
      const dbErrorPage = path.join(__dirname, 'db-error.html');
      if (fs.existsSync(dbErrorPage)) {
        mainWindow.loadFile(dbErrorPage, {
          query: {
            server: targetServerUrl,
            role: 'server',
            conflict: 'true',
            port: String(portConflictDetails.port),
            pid: String(portConflictDetails.pid),
            proc: portConflictDetails.name || 'External Process'
          }
        });
        return;
      }
    }

    // SERVER MODE: Display a clear non-error startup status screen while waiting for
    // local backend, PostgreSQL, and schema migrations to become genuinely ready.
    const dbErrorPageStartup = path.join(__dirname, 'db-error.html');
    if (fs.existsSync(dbErrorPageStartup)) {
      mainWindow.loadFile(dbErrorPageStartup, {
        query: {
          mode: 'starting',
          role: 'server',
          port: String(port)
        }
      });
    }

    // On cold Windows boot, the AtStartup SYSTEM task (HitzQMS-Backend) may still be
    // starting PostgreSQL and Express when the user signs in, so give it a full 45s grace window.
    const initialHealthWaitMs = Number(process.env.QMS_SERVER_READY_WAIT_MS) ||
      Number(process.env.QMS_SYSTEM_BOOT_WAIT_MS) ||
      (systemServiceUnavailable
        ? (String(process.env.NODE_ENV || '').toLowerCase() === 'test' ? 5000 : 45000)
        : 60000);
    waitForServer(`${targetServerUrl}/api/health`, initialHealthWaitMs).then(async (result) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        if (result.reachable && result.dbConnected && result.migrationsReady !== false) {
          systemServiceUnavailable = false;
          // Read authoritative setup status directly from central database
          let resolvedStartUrl = targetServerUrl;
          if (targetDispCode) {
            resolvedStartUrl = `${targetServerUrl}/#/dispenser/${encodeURIComponent(targetDispCode)}`;
          } else if (isAudioTestMode) {
            resolvedStartUrl = `${targetServerUrl}/#/waiting-area`;
          } else {
            try {
              const statusData = await new Promise((resolve) => {
                const sReq = http.get(`${targetServerUrl}/api/settings/setup-status`, { timeout: 4000 }, (res) => {
                  let b = '';
                  res.on('data', chunk => { b += chunk; });
                  res.on('end', () => {
                    try { resolve(JSON.parse(b)); } catch (_) { resolve(null); }
                  });
                });
                sReq.on('error', () => resolve(null));
                sReq.on('timeout', () => { sReq.destroy(); resolve(null); });
              });

              if (statusData && statusData.success) {
                const isAuthoritativeComplete = Boolean(statusData.isSetupComplete || statusData.hasAdmin);
                if (isAuthoritativeComplete) {
                  logMsg('ℹ️ [AUTHORITATIVE_SETUP] System setup is already completed in database. Loading login view.');
                  resolvedStartUrl = `${targetServerUrl}/#/login`;
                  saveAppConfig({ setupCompleted: true });
                } else {
                  logMsg('ℹ️ [AUTHORITATIVE_SETUP] System is unconfigured in authoritative database. Loading setup wizard.');
                  resolvedStartUrl = `${targetServerUrl}/#/setup`;
                  saveAppConfig({ setupCompleted: false });
                }
              } else {
                resolvedStartUrl = isSetupMode ? `${targetServerUrl}/#/setup` : targetServerUrl;
              }
            } catch (authErr) {
              resolvedStartUrl = isSetupMode ? `${targetServerUrl}/#/setup` : targetServerUrl;
            }
          }
          logMsg(`🌐 [SERVER MODE] Loading main application URL: ${resolvedStartUrl}`);
          mainWindow.loadURL(resolvedStartUrl);
        } else if (result.reachable && (!result.dbConnected || result.migrationsReady === false)) {
          logMsg(`⚠️ [SERVER MODE] Server reachable but database is unavailable or startup failed (status=${result.healthStatus || 'degraded'}, dbState=${result.dbState || 'UNKNOWN'}). Showing error status screen.`, true);
          const dbErrorPage = path.join(__dirname, 'db-error.html');
          if (fs.existsSync(dbErrorPage)) {
            let stageName = '';
            const programDataDir = getMachineProgramDataDir();
            const stageFile = path.join(programDataDir, 'last-install-stage.txt');
            const logPath = path.join(programDataDir, 'pg-install.log');
            if (fs.existsSync(stageFile)) {
              try { stageName = fs.readFileSync(stageFile, 'utf8').trim(); } catch (_) { }
            }
            const errQuery = { server: targetServerUrl, role: 'server', stage: stageName, logPath: logPath };
            if (result.healthStatus) errQuery.healthStatus = result.healthStatus;
            if (result.lastError) errQuery.errorDetail = String(result.lastError).slice(0, 300);
            mainWindow.loadFile(dbErrorPage, {
              query: errQuery
            });
          } else {
            mainWindow.loadURL(targetServerUrl);
          }
        } else {
          logMsg(
            systemServiceUnavailable
              ? `❌ [SERVER MODE] Required NT AUTHORITY\\SYSTEM background backend service (${getUniversalBackendTaskName()}) is unavailable.`
              : '❌ [SERVER MODE] Local backend failed to start or respond.',
            true
          );
          const dbErrorPage = path.join(__dirname, 'db-error.html');
          if (fs.existsSync(dbErrorPage)) {
            let stageName = '';
            const programDataDir = getMachineProgramDataDir();
            const stageFile = path.join(programDataDir, 'last-install-stage.txt');
            const logPath = path.join(programDataDir, 'pg-install.log');
            if (fs.existsSync(stageFile)) {
              try { stageName = fs.readFileSync(stageFile, 'utf8').trim(); } catch (_) { }
            }
            const errorQuery = { server: targetServerUrl, role: 'server', stage: stageName, logPath: logPath };
            if (systemServiceUnavailable) {
              errorQuery.serviceUnavailable = '1';
              errorQuery.taskName = getUniversalBackendTaskName();
              errorQuery.serviceName = getUniversalPgServiceName();
            }
            mainWindow.loadFile(dbErrorPage, {
              query: errorQuery
            });
          }
        }
      }
    });
  } else {
    // CLIENT MODE: Connect to remote Main Server only — NEVER start local backend
    const openClientWizard = (serverHint, extraQuery = {}) => {
      const dbErrorPage = path.join(__dirname, 'db-error.html');
      if (!fs.existsSync(dbErrorPage)) return;
      const query = { role: 'client', discovery: '1', ...extraQuery };
      if (serverHint && !isLoopbackHost((() => { try { return new URL(serverHint).hostname; } catch (_) { return serverHint; } })())) {
        query.server = serverHint;
      }
      mainWindow.loadFile(dbErrorPage, { query });
    };

    const tryAutoDiscoverAndConnect = async () => {
      logMsg('🔎 [CLIENT MODE] Starting LAN discovery for HitzQMS Main Server...');
      try {
        const discovered = await discoverQmsServers({
          timeoutMs: 3500,
          validate: true,
          allowLoopback: false,
          preferredBranchKey: resolveBranchKey()
        });
        const servers = (discovered && discovered.servers) || [];
        const healthy = servers.filter((s) => s.validated && s.dbConnected && s.baseUrl);
        if (healthy.length === 1) {
          const chosen = healthy[0];
          const url = new URL(chosen.baseUrl);
          logMsg(`✅ [CLIENT MODE] Auto-discovered single Main Server: ${chosen.baseUrl}`);
          // Preserve functional workstation role (dispenser/counter/...). Never coerce back to
          // transport sentinel "client" or mark setup complete before role selection.
          const prior = loadAppConfig();
          const priorRole = String(prior.deviceRole || '').toLowerCase();
          const preservedRole = WORKSTATION_DEVICE_ROLES.has(priorRole) ? priorRole : 'client';
          const setupCompleted = WORKSTATION_DEVICE_ROLES.has(preservedRole)
            ? Boolean(prior.setupCompleted)
            : false;
          saveAppConfig({
            installationMode: 'client',
            deviceRole: preservedRole,
            serverHost: url.hostname,
            serverPort: Number(url.port) || chosen.confirmedPort || chosen.advertisedPort,
            serverUrl: chosen.baseUrl,
            setupCompleted,
            lastDiscoveryAt: new Date().toISOString(),
            lastInstanceId: chosen.healthInstanceId || chosen.instanceId || '',
            lastBranchKey: chosen.healthBranchKey || chosen.branchKey || ''
          });
          if (mainWindow && !mainWindow.isDestroyed()) {
            const launchHash = setupCompleted ? '' : '/#/setup';
            mainWindow.loadURL(chosen.baseUrl.replace(/\/$/, '') + launchHash);
          }
          return true;
        }
        if (healthy.length > 1) {
          logMsg(`ℹ️ [CLIENT MODE] Multiple Main Servers discovered (${healthy.length}). Opening selection wizard.`);
          openClientWizard('', { multi: String(healthy.length) });
          return false;
        }
      } catch (discErr) {
        logMsg(`⚠️ [CLIENT MODE] Discovery error: ${discErr.message}`, true);
      }
      return false;
    };

    if (!targetServerUrl) {
      // Manual configuration is the supported deployment path. Optional UDP discovery may help
      // when the network allows it, but the wizard always accepts typed IP/hostname + port.
      logMsg('ℹ️ [CLIENT MODE] Remote server not configured. Opening connection wizard (optional LAN discovery may run).');
      tryAutoDiscoverAndConnect().then((connected) => {
        if (!connected && mainWindow && !mainWindow.isDestroyed()) {
          openClientWizard('');
        }
      });
    } else {
      logMsg(`🔌 [CLIENT MODE] Connecting to saved Main Server at ${targetServerUrl}...`);
      waitForServer(`${targetServerUrl}/api/health`, 15000).then(async (result) => {
        if (!(mainWindow && !mainWindow.isDestroyed())) return;
        if (result.reachable && result.dbConnected && result.isQms) {
          const cfgNow = loadAppConfig();
          const needsSetup = !cfgNow.setupCompleted
            || !WORKSTATION_DEVICE_ROLES.has(String(cfgNow.deviceRole || '').toLowerCase());
          const clientLaunchUrl = needsSetup
            ? `${String(targetServerUrl).replace(/\/$/, '')}/#/setup`
            : targetServerUrl;
          logMsg(`🌐 [CLIENT MODE] Saved server reachable. Loading interface from: ${clientLaunchUrl}`);
          mainWindow.loadURL(clientLaunchUrl);
          return;
        }
        // Keep the saved address visible in the wizard. Rediscovery is optional convenience —
        // it must not be the only recovery path (manual re-entry always available).
        logMsg(`⚠️ [CLIENT MODE] Saved server (${targetServerUrl}) unreachable. Opening wizard; optional rediscovery may still run.`, true);
        const rediscovered = await tryAutoDiscoverAndConnect();
        if (!rediscovered && mainWindow && !mainWindow.isDestroyed()) {
          openClientWizard(targetServerUrl, { unreachable: '1' });
        }
      });
    }
  }

  if (isAudioTestMode) {
    mainWindow.webContents.once('did-finish-load', async () => {
      try {
        logMsg('🧪 [QMS_AUDIO_TEST] Real mainWindow loaded. Starting verification...');
        await new Promise(r => setTimeout(r, 4000));

        // Effective webPreferences configured on this BrowserWindow instance
        const effectivePrefs = {
          autoplayPolicy: mainWindowWebPreferences.autoplayPolicy,
          sandbox: mainWindowWebPreferences.sandbox,
          contextIsolation: mainWindowWebPreferences.contextIsolation,
          nodeIntegration: mainWindowWebPreferences.nodeIntegration,
          webSecurity: mainWindowWebPreferences.webSecurity
        };

        const rendererEnvironment = await mainWindow.webContents.executeJavaScript(`
          (() => {
            return {
              hasNodeRequire: typeof window.require !== 'undefined',
              hasNodeProcess: typeof process !== 'undefined',
              isElectronAPIExposed: Boolean(window.electronAPI),
              isElectron: window.electronAPI ? window.electronAPI.isElectron : false,
              platform: window.electronAPI ? window.electronAPI.platform : null,
              contextIsolationVerified: typeof window.require === 'undefined' && Boolean(window.electronAPI)
            };
          })()
        `);

        const ipcResult = await mainWindow.webContents.executeJavaScript(`
          (async () => {
            const hasElectronAPI = Boolean(window.electronAPI);
            const isElectron = window.electronAPI ? window.electronAPI.isElectron : false;
            const platform = window.electronAPI ? window.electronAPI.platform : null;
            let configResult = null;
            let configError = null;
            try {
              configResult = await window.electronAPI.getConfig();
            } catch (e) {
              configError = e.message;
            }
            return { hasElectronAPI, isElectron, platform, hasConfig: Boolean(configResult), configError };
          })()
        `);

        const playResult = await mainWindow.webContents.executeJavaScript(`
          (async () => {
            const vs = window._universalVoiceService;
            if (!vs) return { error: 'voiceService not found on window' };
            const audioUrl = vs.convertToAbsoluteAudioUrl('/audio/ur/C001-counter1.mp3');
            const res = await vs.playMP3Announcement({
              ticketNumber: 'C001',
              counterNumber: 1,
              audioUrl,
              isRecall: false
            });
            const status = vs.getVoiceStatus();
            return {
              playSuccess: res.success,
              playMethod: res.method,
              autoplayBlocked: status.autoplayBlocked,
              audioPipelineUnlocked: status.audioPipelineUnlocked
            };
          })()
        `);

        const image = await mainWindow.webContents.capturePage();
        const screenshotPath = path.join(__dirname, 'scratch', 'qms009_screenshots', 'qms009_C_electron_unattended_ready.png');
        fs.mkdirSync(path.dirname(screenshotPath), { recursive: true });
        fs.writeFileSync(screenshotPath, image.toPNG());

        const results = {
          realWindowPath: true,
          effectiveWebPreferences: effectivePrefs,
          rendererEnvironment,
          ipcResult,
          playResult,
          screenshotPath
        };

        const outPath = path.join(__dirname, 'scratch', 'qms009_real_electron_results.json');
        fs.writeFileSync(outPath, JSON.stringify(results, null, 2));
        logMsg(`🧪 [QMS_AUDIO_TEST] Real mainWindow verification completed. Results saved to ${outPath}`);
        console.log('REAL_MAIN_WINDOW_VERIFICATION_COMPLETE:', JSON.stringify(results));

        setTimeout(() => app.exit(0), 500);
      } catch (err) {
        logMsg(`❌ [QMS_AUDIO_TEST] Error in test verification: ${err.message}`, true);
        console.error('REAL_MAIN_WINDOW_VERIFICATION_ERROR:', err);
        app.exit(1);
      }
    });
  }

  mainWindow.on('closed', () => {
    trustedKioskWindows.delete(mainWindow);
    mainWindow = null;
    cancelReceiptPrintWindowPrewarm();
    // Destroy the hidden receipt print helper window when no visible app windows remain
    // so closing the main window never strands an invisible Electron process.
    const hasOtherVisibleWindows = BrowserWindow.getAllWindows().some(
      (win) => win && !win.isDestroyed() && win !== _receiptPrintWin
    );
    if (!hasOtherVisibleWindows) {
      resetReceiptPrintWindow();
    }
  });
}

const gotTheLock = app.requestSingleInstanceLock();

if (!gotTheLock) {
  logMsg('⚠️ Another instance is already running. Quitting duplicate instance.');
  app.quit();
} else {
  app.on('second-instance', async () => {
    logMsg('ℹ️ Second instance detected. Restoring and focusing existing window.');
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
    const config = loadAppConfig();
    if (isServerMode(config)) {
      const port = lahoreServerPort(process.env.PORT || config.serverPort || isolatedDefaultHttpPort());
      const isAlive = await probeBackendHealth(port, 1000);
      if (!isAlive) {
        if (isPackagedSystemBackendRequired()) {
          systemServiceUnavailable = true;
          logMsg('❌ [SYSTEM VAULT GUARD] Backend not responsive during second-instance wakeup; interactive fallback blocked in packaged production.', true);
        } else {
          logMsg(`⚠️ Backend not responsive on port ${port} during second-instance wakeup. Restarting backend...`);
          serverStarted = false;
          startBackend(port);
        }
      }
    }
  });

  app.whenReady().then(async () => {
    logMsg('📱 Electron app ready event triggered');
    const config = loadAppConfig();
    const serverMode = isServerMode(config);
    const primaryIp = getPrimaryIp();
    const port = lahoreServerPort(process.env.PORT || config.serverPort || isolatedDefaultHttpPort());
    if (isIsolatedDevMode) {
      assertIsolatedHttpPort(port);
      logMsg(isLahoreDevMode
        ? '🧪 IBCC Lahore — Development isolation active (Branch 1/Peshawar ProgramData & ports untouched)'
        : '🧪 IBCC Peshawar — Development isolation active (Branch 1 ProgramData/5000/5433 untouched)');
    }

    const combinedLocalBoot = isCombinedLocalWorkstation(config);
    logMsg('====================================================');
    logMsg(`🖥️ Architecture Mode: ${serverMode
      ? (combinedLocalBoot
        ? `COMBINED (MAIN SERVER + LOCAL ${String(config.deviceRole || 'workstation').toUpperCase()})`
        : 'MAIN SERVER')
      : `CLIENT DEVICE (${(config.deviceRole || 'client').toUpperCase()})`}`);
    logMsg(`📋 Local Device ID: ${config.deviceId}`);
    logMsg(`📋 installationMode=${config.installationMode || 'server'} deviceRole=${config.deviceRole || 'server'}`);
    if (serverMode) {
      logMsg('Server Status: STARTING (single PostgreSQL + Express instance)');
      logMsg('Database: PENDING_VERIFICATION');
      logMsg('Socket.IO: PENDING_VERIFICATION');
      logMsg(`Loopback Address: http://127.0.0.1:${port}`);
      logMsg(`LAN Address: http://${primaryIp}:${port}`);
      if (combinedLocalBoot) {
        logMsg(`Local workstation UI role: ${config.deviceRole} (connects via loopback; remote PCs use LAN Address)`);
      }
    } else {
      logMsg('Server Status: CLIENT MODE');
      logMsg(`Target Server URL: ${config.serverUrl}`);
    }
    logMsg('====================================================');

    let portConflictDetails = null;

    // In SERVER MODE: check if backend is already running before starting local instance
    // In CLIENT MODE: do NOT start backend server
    if (serverMode) {
      const listeningPids = getListeningPidsForPort(port);
      if (listeningPids.length > 0) {
        let stoppedAnyStale = false;
        for (const pid of listeningPids) {
          const procDetails = getProcessFullIdentity(pid);
          // Unpackaged/Peshawar: reclaim ONLY this workspace's exact backend/server.js.
          // Never kill Branch 1, Windows services, or foreign apps.
          if (!app.isPackaged && !isSetupPreview && isExactWorkspaceDevBackend(pid, procDetails)) {
            logMsg(`🛑 Terminating verified stale workspace dev backend PID ${pid} (Script: ${procDetails.CommandLine || 'n/a'})...`);
            try {
              safeTaskKill(pid);
              stoppedAnyStale = true;
            } catch (kErr) {
              logMsg(`⚠️ Note clearing dev process on port ${port}: ${kErr.message}`);
            }
          } else {
            const desc = procDetails?.ServiceName ? `Windows Service: ${procDetails.ServiceName}` : (procDetails?.Name || 'Process');
            logMsg(`ℹ️ Process PID ${pid} on port ${port} is NOT this workspace's dev backend (${desc}, Owner: ${procDetails?.OwnerUser || 'Unknown'}). Leaving untouched.`);
          }
        }

        if (stoppedAnyStale) {
          await new Promise(r => setTimeout(r, 800));
          // Re-check: if still busy with a healthy QMS, reuse; else start fresh
          const stillListening = getListeningPidsForPort(port);
          if (stillListening.length === 0) {
            startBackend(port);
          } else {
            const qmsValidation = await validateQmsRuntime(port);
            if (qmsValidation.isValid) {
              serverStarted = true;
              logMsg(`ℹ️ [SERVER MODE] Compatible QMS runtime still healthy on port ${port} after reclaim attempt. Reusing.`);
            } else {
              // Unhealthy leftover that we already tried to reclaim — conflict only if foreign
              const firstPid = stillListening[0];
              const firstDetails = getProcessFullIdentity(firstPid);
              if (!app.isPackaged && !isSetupPreview && isExactWorkspaceDevBackend(firstPid, firstDetails)) {
                logMsg(`🛑 Retry reclaim of unhealthy workspace backend PID ${firstPid}...`);
                try {
                  safeTaskKill(firstPid);
                  await new Promise(r => setTimeout(r, 800));
                } catch (_) { }
                if (getListeningPidsForPort(port).length === 0) {
                  startBackend(port);
                } else {
                  portConflictDetails = {
                    port,
                    pid: firstPid,
                    name: firstDetails?.Name || 'External Application',
                    owner: firstDetails?.OwnerUser || 'Unknown',
                    service: firstDetails?.ServiceName || null
                  };
                }
              } else {
                portConflictDetails = {
                  port,
                  pid: firstPid,
                  name: firstDetails?.Name || 'External Application',
                  owner: firstDetails?.OwnerUser || 'Unknown',
                  service: firstDetails?.ServiceName || null
                };
                logMsg(`❌ [PORT CONFLICT] Port ${port} is occupied by an external/incompatible process (PID: ${firstPid}, Name: ${portConflictDetails.name}, Service: ${portConflictDetails.service || 'None'}). Application identity does NOT match QMS. Leaving process untouched.`, true);
              }
            }
          }
        } else {
          // Port is occupied by a process that was NOT stopped.
          // Validate QMS application identity and compatible runtime before reusing port,
          // retrying briefly if the backend socket just started accepting connections:
          let qmsValidation = await validateQmsRuntime(port);
          for (let vAttempt = 1; vAttempt < 3 && !qmsValidation.isValid && qmsValidation.statusCode === 0; vAttempt++) {
            await new Promise((r) => setTimeout(r, 500));
            qmsValidation = await validateQmsRuntime(port);
          }
          if (qmsValidation.isValid) {
            serverStarted = true;
            logMsg(`ℹ️ [SERVER MODE] Compatible QMS application runtime verified on port ${port}${qmsValidation.initializing ? ' (initializing)' : ''}. Connecting directly without starting duplicate.`);
          } else {
            // Unhealthy occupant: if it is still our workspace script, reclaim; else conflict.
            let reclaimedUnhealthy = false;
            for (const pid of listeningPids) {
              const procDetails = getProcessFullIdentity(pid);
              if (!app.isPackaged && !isSetupPreview && isExactWorkspaceDevBackend(pid, procDetails)) {
                logMsg(`🛑 Reclaiming unhealthy workspace backend PID ${pid} on port ${port}...`);
                try {
                  safeTaskKill(pid);
                  reclaimedUnhealthy = true;
                } catch (kErr) {
                  logMsg(`⚠️ Failed reclaiming PID ${pid}: ${kErr.message}`);
                }
              }
            }
            if (reclaimedUnhealthy) {
              await new Promise(r => setTimeout(r, 800));
              if (getListeningPidsForPort(port).length === 0) {
                startBackend(port);
              } else {
                const firstPid = getListeningPidsForPort(port)[0];
                const firstDetails = getProcessFullIdentity(firstPid);
                portConflictDetails = {
                  port,
                  pid: firstPid,
                  name: firstDetails?.Name || 'External Application',
                  owner: firstDetails?.OwnerUser || 'Unknown',
                  service: firstDetails?.ServiceName || null
                };
                logMsg(`❌ [PORT CONFLICT] Port ${port} still occupied after reclaim (PID: ${firstPid}).`, true);
              }
            } else {
              const firstPid = listeningPids[0];
              const firstDetails = getProcessFullIdentity(firstPid);
              portConflictDetails = {
                port,
                pid: firstPid,
                name: firstDetails?.Name || 'External Application',
                owner: firstDetails?.OwnerUser || 'Unknown',
                service: firstDetails?.ServiceName || null
              };
              logMsg(`❌ [PORT CONFLICT] Port ${port} is occupied by an external/incompatible process (PID: ${firstPid}, Name: ${portConflictDetails.name}, Service: ${portConflictDetails.service || 'None'}). Application identity does NOT match QMS. Leaving process untouched.`, true);
            }
          }
        }
      } else if (isPackagedSystemBackendRequired()) {
        systemServiceUnavailable = true;
        logMsg(
          `⏳ [SYSTEM VAULT GUARD] Background service "${getUniversalBackendTaskName()}" (NT AUTHORITY\\SYSTEM) is not listening yet on port ${port}; waiting for startup before showing recovery UI (interactive user fallback remains disabled).`,
          true
        );
      } else {
        startBackend(port);
      }
    } else {
      logMsg('ℹ️ [CLIENT MODE] Skipping local Express backend startup. Connecting to central server.');
    }
    createWindow(portConflictDetails);
  });
}

app.on('before-quit', async () => {
  isAppQuitting = true;
  cancelReceiptPrintWindowPrewarm();
  resetReceiptPrintWindow();
  if (_beforeQuitHandled) return;
  _beforeQuitHandled = true;

  logMsg('🛑 Application shutting down...');
  if (
    typeof global.__qmsPowerSaveBlockerId === 'number' &&
    powerSaveBlocker &&
    typeof powerSaveBlocker.isStarted === 'function' &&
    powerSaveBlocker.isStarted(global.__qmsPowerSaveBlockerId)
  ) {
    try {
      powerSaveBlocker.stop(global.__qmsPowerSaveBlockerId);
    } catch (_) { }
    global.__qmsPowerSaveBlockerId = null;
  }
  if (!app.isPackaged && !isSetupPreview && backendChildProcess && backendChildProcess.pid) {
    const procDetails = getProcessFullIdentity(backendChildProcess.pid);
    if (isExactWorkspaceDevBackend(backendChildProcess.pid, procDetails)) {
      try {
        logMsg(`🛑 Terminating dev backend child process (PID ${backendChildProcess.pid})...`);
        safeTaskKill(backendChildProcess.pid);
      } catch (_) { }
    } else {
      logMsg(`ℹ️ Process PID ${backendChildProcess.pid} is not this workspace's dev backend. Leaving untouched.`);
    }
  } else if (backendChildProcess && backendChildProcess.pid) {
    logMsg(`ℹ️ Detached backend process (PID ${backendChildProcess.pid}) preserved for remote LAN/terminal clients.`);
  } else if (didElectronStartBackend && !backendChildProcess) {
    try {
      const dbManager = require('./backend/config/database');
      if (dbManager && typeof dbManager.close === 'function') {
        await dbManager.close();
      }
      // Stop the PostgreSQL server ONLY for an exclusively owned development instance.
      // It must NEVER stop:
      // 1. The installed PostgreSQL Windows service (HospitalQMS-PostgreSQL)
      // 2. An existing externally managed instance
      // 3. A database serving the unattended backend (HospitalQMS-Backend)
      if (!app.isPackaged && !isSetupPreview) {
        const localPgPool = require('./backend/config/localPgPool');
        if (typeof localPgPool.stopPostgres === 'function') {
          localPgPool.stopPostgres();
        }
      } else {
        logMsg('ℹ️ Packaged mode: PostgreSQL lifecycle is managed by Windows Service Control Manager. Preserving service.');
      }
    } catch (e) {
      // Ignore cleanup error on exit
    }
  } else {
    logMsg('ℹ️ Background backend service/scheduled task left running.');
  }
});

app.on('window-all-closed', () => {
  logMsg('🛑 All windows closed');
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) {
    createWindow();
  }
});

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    loadAppConfig,
    saveAppConfig,
    getConfigFilePath,
    resolveDatabasePort,
    qmsWindowOptions,
    qmsTrackWindowDisplay,
    isServerMode,
    isCombinedLocalWorkstation,
    isWorkstationRole,
    normalizeDeviceRole,
    isPackagedSystemBackendRequired,
    scrubSupabaseEnv,
    buildBackendChildEnv,
    startBackend,
    waitForServer,
    validateQmsRuntime,
    probeBackendHealth,
    WORKSTATION_DEVICE_ROLES
  };
}


