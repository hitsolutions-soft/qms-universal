const express = require("express");
const http = require("http");
const socketIo = require("socket.io");
const cors = require("cors");
const path = require("path");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const fs = require("fs");
const multer = require("multer");
const bodyParser = require("body-parser");
const os = require("os");
const https = require("https");
const { URL } = require("url");
const execPath = process.execPath;
const isElectron = Boolean(process.versions && process.versions.electron);
// Reliable way to identify an executable produced by pkg or packaged Electron
const isExe = Boolean(process.pkg) || isElectron;
const setupTokenService = require("./services/setupTokenService");
const { emitPublicCounterUpdated } = require("./utils/counterDisplayPayload");
const jwtSecretService = require("./services/jwtSecretService");
const getJwtSecret = () => jwtSecretService.getJwtSecret();

// Safeguard against unhandled exceptions on unexpected connection terminations
process.on("unhandledRejection", (reason, promise) => {
  console.error("⚠️ [Server] Unhandled Promise Rejection (safeguarded):", reason?.message || reason);
});
process.on("uncaughtException", (err) => {
  console.error("⚠️ [Server] Uncaught Exception (safeguarded):", err?.message || err);
});

// Candidate paths for .env in development, pkg, and Electron packaged modes
let envResult = { parsed: {} };
let envPath = null;
let startupOsDisableCloudSync = undefined;
let startupDotenvDisableCloudSync = undefined;
if (process.env.NODE_ENV === 'test') {
  // In test mode: prevent test startup from loading live production credentials through dotenv override
  const testEnvPath = path.join(__dirname, '.env.test');
  if (fs.existsSync(testEnvPath)) {
    envPath = testEnvPath;
    envResult = require("dotenv").config({ path: testEnvPath });
  }
} else {
  // Production and development startup: keep intact
  // Capture genuine explicit Windows/process environment overrides BEFORE applying
  // any product defaults or loading .env so synthesized defaults can NEVER clobber
  // persisted .env settings (e.g. QMS_DISABLE_CLOUD_SYNC=0 across restarts/reboots).
  const readNonEmptyEnv = (key) => {
    const val = process.env[key];
    if (val === undefined || val === null) return undefined;
    const trimmed = String(val).trim();
    return trimmed === '' ? undefined : trimmed;
  };
  const explicitPort = readNonEmptyEnv('PORT');
  const explicitNodeEnv = readNonEmptyEnv('NODE_ENV');
  const explicitUniversalProduct = readNonEmptyEnv('QMS_UNIVERSAL_PRODUCT');
  const explicitLahoreProduct = readNonEmptyEnv('QMS_LAHORE_PRODUCT');
  const explicitBranchKey = readNonEmptyEnv('QMS_BRANCH_KEY');
  const explicitAllowEnvDb = readNonEmptyEnv('QMS_ALLOW_ENV_DB');
  const explicitLahoreAllowEnvDb = readNonEmptyEnv('QMS_LAHORE_ALLOW_ENV_DB');
  const explicitLocalPgDatabase = readNonEmptyEnv('LOCAL_PG_DATABASE');
  const explicitLocalPgHost = readNonEmptyEnv('LOCAL_PG_HOST');
  const explicitLocalPgPort = readNonEmptyEnv('LOCAL_PG_PORT');
  const explicitLocalPgUser = readNonEmptyEnv('LOCAL_PG_USER');
  const explicitLocalPgPassword = process.env.LOCAL_PG_PASSWORD;
  const explicitDisableCloudSync = readNonEmptyEnv('QMS_DISABLE_CLOUD_SYNC');
  startupOsDisableCloudSync = explicitDisableCloudSync;
  const explicitOfflineMode = readNonEmptyEnv('OFFLINE_MODE');
  const explicitRuntimeRoot = readNonEmptyEnv('QMS_RUNTIME_ROOT');
  const explicitPeshawarDev = readNonEmptyEnv('QMS_PESHAWAR_DEV');
  const explicitLahoreDev = readNonEmptyEnv('QMS_LAHORE_DEV');
  const explicitQmsDev = readNonEmptyEnv('QMS_DEV');

  // Clear empty-string QMS_DISABLE_CLOUD_SYNC so dotenv can populate persisted value
  if (explicitDisableCloudSync === undefined && process.env.QMS_DISABLE_CLOUD_SYNC !== undefined) {
    delete process.env.QMS_DISABLE_CLOUD_SYNC;
  }

  // Universal QMS product defaults before path resolution (never synthesizes QMS_DISABLE_CLOUD_SYNC).
  const qmsRuntimePaths = require('./config/qmsRuntimePaths');
  try {
    qmsRuntimePaths.applyUniversalProductDefaults(process.env);
  } catch (_) { }
  // Isolated development: NEVER load machine ProgramData\.env
  const isLahoreDevBoot = process.env.QMS_DEV === '1' || process.env.QMS_LAHORE_DEV === '1';
  const isPeshawarDevBoot = !isLahoreDevBoot && process.env.QMS_PESHAWAR_DEV === '1';
  const isIsolatedDevBoot = isLahoreDevBoot || isPeshawarDevBoot;
  // In isolated development, Electron forwards the persisted runtime .env value of
  // QMS_DISABLE_CLOUD_SYNC to this process. That is a mutable setting, not the immutable
  // Windows/OS kill-switch, so registering with Head Office may enable synchronization.
  if (isLahoreDevBoot && process.env.QMS_DISABLE_CLOUD_SYNC_SOURCE === 'runtime-env') {
    startupOsDisableCloudSync = undefined;
  }
  const envCandidates = isIsolatedDevBoot
    ? [
      process.env.DOTENV_CONFIG_PATH,
      process.env.QMS_RUNTIME_ROOT ? path.join(process.env.QMS_RUNTIME_ROOT, '.env') : null,
      isLahoreDevBoot ? path.join(__dirname, ".env.lahore") : path.join(__dirname, ".env.peshawar"),
    ].filter(Boolean)
    : [
      process.env.DOTENV_CONFIG_PATH,
      path.join(qmsRuntimePaths.getMachineProgramDataDir(process.env), '.env'),
      // A Fresh Isolated Environment never reads another installation's .env.
      ...(qmsRuntimePaths.isUniversalProduct(process.env) && !qmsRuntimePaths.isIsolatedInstanceActive(process.env)
        ? [path.join(qmsRuntimePaths.getLegacyLahoreProgramDataDir(process.env), '.env')]
        : []),
      path.join(__dirname, ".env"),
      path.join(__dirname, "..", ".env"),
      path.join(process.cwd(), ".env"),
      path.join(path.dirname(execPath), ".env"),
      ...(process.resourcesPath ? [
        path.join(process.resourcesPath, ".env"),
        path.join(process.resourcesPath, "app", ".env"),
        path.join(process.resourcesPath, "app", "backend", ".env")
      ] : [])
    ].filter(Boolean);

  if (isIsolatedDevBoot && !process.env.QMS_RUNTIME_ROOT) {
    console.error(`❌ ${isLahoreDevBoot ? 'QMS_LAHORE_DEV' : 'QMS_PESHAWAR_DEV'}=1 requires QMS_RUNTIME_ROOT. Refusing Branch 1 ProgramData fallback.`);
    process.exit(1);
  }

  envPath = envCandidates.find((p) => fs.existsSync(p)) || (isIsolatedDevBoot ? null : path.join(__dirname, ".env"));
  if (envPath) {
    envResult = require("dotenv").config({ path: envPath, override: true });
    if (envResult && envResult.parsed && Object.prototype.hasOwnProperty.call(envResult.parsed, 'QMS_DISABLE_CLOUD_SYNC')) {
      const parsedDotenvFlag = String(envResult.parsed.QMS_DISABLE_CLOUD_SYNC ?? '').trim();
      startupDotenvDisableCloudSync = parsedDotenvFlag === '' ? undefined : parsedDotenvFlag;
    }
  } else if (isIsolatedDevBoot) {
    console.log(`ℹ️ ${isLahoreDevBoot ? 'Lahore' : 'Peshawar'} isolated mode: using process environment only (no .env file yet).`);
  }
  if (explicitPort !== undefined) {
    process.env.PORT = explicitPort;
  }
  if (explicitNodeEnv !== undefined) {
    process.env.NODE_ENV = explicitNodeEnv;
  }
  if (explicitUniversalProduct !== undefined) {
    process.env.QMS_UNIVERSAL_PRODUCT = explicitUniversalProduct;
  }
  if (explicitBranchKey !== undefined) {
    process.env.QMS_BRANCH_KEY = explicitBranchKey;
  }
  // Protect Universal service startup from stale/legacy .env overrides
  // (e.g., an upgraded HospitalQMS-IBCC-Lahore\.env or stale .env setting QMS_DEV=1,
  // QMS_LAHORE_PRODUCT=1, QMS_ALLOW_ENV_DB=1, or stale LOCAL_PG_* / PG* values).
  const isStrictUniversalProdBoot =
    !isIsolatedDevBoot &&
    explicitUniversalProduct === '1' &&
    String(explicitNodeEnv || '').toLowerCase() !== 'test';
  if (isStrictUniversalProdBoot) {
    if (explicitQmsDev === undefined) delete process.env.QMS_DEV;
    if (explicitLahoreDev === undefined) delete process.env.QMS_LAHORE_DEV;
    if (explicitPeshawarDev === undefined) delete process.env.QMS_PESHAWAR_DEV;
    if (explicitRuntimeRoot === undefined) delete process.env.QMS_RUNTIME_ROOT;
    if (explicitLahoreProduct === undefined) delete process.env.QMS_LAHORE_PRODUCT;
    if (explicitAllowEnvDb === undefined) delete process.env.QMS_ALLOW_ENV_DB;
    if (explicitLahoreAllowEnvDb === undefined) delete process.env.QMS_LAHORE_ALLOW_ENV_DB;
    if (explicitAllowEnvDb !== '1' && explicitLahoreAllowEnvDb !== '1') {
      for (const k of [
        'LOCAL_PG_HOST', 'LOCAL_PG_PORT', 'LOCAL_PG_DATABASE', 'LOCAL_PG_USER', 'LOCAL_PG_PASSWORD',
        'PGHOST', 'PGPORT', 'PGDATABASE', 'PGUSER', 'PGPASSWORD', 'PGSSLMODE', 'DATABASE_URL'
      ]) {
        delete process.env[k];
      }
    }
  }
  if (explicitLocalPgDatabase !== undefined) {
    process.env.LOCAL_PG_DATABASE = explicitLocalPgDatabase;
  }
  if (explicitLocalPgHost !== undefined) {
    process.env.LOCAL_PG_HOST = explicitLocalPgHost;
  }
  if (explicitLocalPgPort !== undefined) {
    process.env.LOCAL_PG_PORT = explicitLocalPgPort;
  }
  if (explicitLocalPgUser !== undefined) {
    process.env.LOCAL_PG_USER = explicitLocalPgUser;
  }
  if (explicitLocalPgPassword !== undefined && !isStrictUniversalProdBoot) {
    process.env.LOCAL_PG_PASSWORD = explicitLocalPgPassword;
  } else if (explicitLocalPgPassword !== undefined && (explicitAllowEnvDb === '1' || explicitLahoreAllowEnvDb === '1')) {
    process.env.LOCAL_PG_PASSWORD = explicitLocalPgPassword;
  }
  if (explicitDisableCloudSync !== undefined) {
    process.env.QMS_DISABLE_CLOUD_SYNC = explicitDisableCloudSync;
  } else if (process.env.QMS_DISABLE_CLOUD_SYNC !== undefined) {
    const trimmedLoaded = String(process.env.QMS_DISABLE_CLOUD_SYNC).trim();
    if (trimmedLoaded === '') {
      delete process.env.QMS_DISABLE_CLOUD_SYNC;
    } else {
      process.env.QMS_DISABLE_CLOUD_SYNC = trimmedLoaded;
    }
  }
  if (explicitOfflineMode !== undefined) {
    process.env.OFFLINE_MODE = explicitOfflineMode;
  }
  if (explicitRuntimeRoot !== undefined) {
    process.env.QMS_RUNTIME_ROOT = explicitRuntimeRoot;
  }
  if (explicitPeshawarDev !== undefined) {
    process.env.QMS_PESHAWAR_DEV = explicitPeshawarDev;
  }
  if (explicitLahoreDev !== undefined) {
    process.env.QMS_LAHORE_DEV = explicitLahoreDev;
  }
  if (explicitQmsDev !== undefined) {
    process.env.QMS_DEV = explicitQmsDev;
  }
  if (isIsolatedDevBoot && process.env.QMS_DISABLE_CLOUD_SYNC === undefined) {
    process.env.QMS_DISABLE_CLOUD_SYNC = '1';
    if (startupDotenvDisableCloudSync === undefined) {
      startupDotenvDisableCloudSync = '1';
    }
  }
  if (envPath && envResult.error) {
    console.warn(`⚠️ Note on environment file: ${envPath} (${envResult.error.message})`);
  } else if (envPath) {
    console.log(`✅ Loaded environment file from: ${envPath}`);
  }
}

// Unconditionally scrub all legacy SUPABASE_* variables from process.env and parsed dotenv output
// so inherited env vars or upgraded .env files can never expose Supabase credentials to branch runtime.
for (const envKey of Object.keys(process.env)) {
  if (/^SUPABASE_/i.test(envKey)) {
    delete process.env[envKey];
  }
}
if (envResult && envResult.parsed && typeof envResult.parsed === 'object') {
  for (const parsedKey of Object.keys(envResult.parsed)) {
    if (/^SUPABASE_/i.test(parsedKey)) {
      delete envResult.parsed[parsedKey];
    }
  }
}

// Ensure cryptographically secure, persistent JWT signing keys are loaded/generated via DPAPI
jwtSecretService.initJwtSecrets();
const { defaultUsers, getDefaultAdmin, adminPermissions } = require("./config/defaultUsers");
const dbManager = require("./config/database");

// Ensure AUTO_UPDATE_FRONTEND_ENV exists in backend .env so user can control frontend writes.
// Never mutate a read-only legacy HospitalQMS-IBCC-Lahore\.env fallback file on upgraded Universal installs.
try {
  const qmsRuntimePathsForEnv = require('./config/qmsRuntimePaths');
  const legacyLahoreEnvPath = qmsRuntimePathsForEnv.isUniversalProduct(process.env)
    ? path.join(qmsRuntimePathsForEnv.getLegacyLahoreProgramDataDir(process.env), '.env')
    : null;
  const isReadOnlyLegacyEnv = Boolean(
    envPath &&
    legacyLahoreEnvPath &&
    path.resolve(envPath).toLowerCase() === path.resolve(legacyLahoreEnvPath).toLowerCase()
  );
  if (envPath && !isReadOnlyLegacyEnv && fs.existsSync(envPath)) {
    const envRaw = fs.readFileSync(envPath, "utf8");
    if (!/AUTO_UPDATE_FRONTEND_ENV\s*=/.test(envRaw)) {
      fs.appendFileSync(
        envPath,
        "\n# Whether server should automatically update ../frontend/.env with the detected SERVER_IP (true|false)\nAUTO_UPDATE_FRONTEND_ENV=false\n",
        "utf8"
      );
      console.log("ℹ️ AUTO_UPDATE_FRONTEND_ENV added to backend .env (default: false). Set to true to enable automatic frontend .env updates.");
    }
  }
} catch (e) {
  // ignore errors here
}

// ✅ ENHANCED: Configure portable Chromium resolution BEFORE loading Puppeteer
// Ensures Puppeteer uses bundled Chromium or Windows Edge without relying on developer user cache
let puppeteerCacheDir = null;
const { findChromiumExecutable, isValidChromiumBinary } = require("./services/printingService");
const portableChromiumPath = findChromiumExecutable();

if (portableChromiumPath) {
  process.env.PUPPETEER_EXECUTABLE_PATH = portableChromiumPath;
  console.log("📦 Portable Chromium configured:", portableChromiumPath);
} else {
  console.log("⚠️ Bundled Chromium not located; will rely on system browser or fallback");
}

// ✅ Puppeteer for HTML to PDF conversion
let puppeteer = null;
let browserInstance = null; // Reusable browser instance for faster printing
let browserLaunchPromise = null; // Prevent multiple simultaneous launches
let pdfGenerationQueue = []; // Queue for PDF generation to handle concurrent requests

try {
  puppeteer = require("puppeteer");
  console.log("✅ Puppeteer loaded successfully");
} catch (error) {
  console.log("⚠️ Puppeteer not installed. Run: npm install puppeteer");
  console.log("   HTML to PDF printing will not be available");
}

// Function to get or create browser instance (reused for speed)
async function getBrowserInstance() {
  if (browserInstance && browserInstance.isConnected()) {
    return browserInstance;
  }

  // If browser is launching, wait for it
  if (browserLaunchPromise) {
    return await browserLaunchPromise;
  }

  // Configure Puppeteer executable path for portable / dist / system mode
  let executablePath = null;
  try {
    executablePath = findChromiumExecutable();
    if (executablePath) {
      console.log("✅ Using portable Chromium at:", executablePath);
    } else {
      console.log("⚠️ No portable Chromium executable found. Falling back to default Puppeteer resolution");
    }
  } catch (exeError) {
    console.log("⚠️ Error resolving Chromium path:", exeError.message);
  }

  // Launch new browser with ULTRA-FAST options
  const launchOptions = {
    headless: true,
    args: [
      "--no-sandbox",
      "--disable-setuid-sandbox",
      "--disable-dev-shm-usage",
      "--disable-gpu",
      "--disable-software-rasterizer",
      "--disable-extensions",
      "--disable-background-networking",
      "--disable-background-timer-throttling",
      "--disable-renderer-backgrounding",
      "--disable-backgrounding-occluded-windows",
      "--disable-ipc-flooding-protection",
      "--disable-features=TranslateUI",
      "--disable-ipc-flooding-protection",
      "--disable-hang-monitor",
      "--disable-prompt-on-repost",
      "--disable-sync",
      "--disable-web-resources",
      "--metrics-recording-only",
      "--no-first-run",
      "--safebrowsing-disable-auto-update",
      "--enable-automation",
      "--disable-blink-features=AutomationControlled",
    ],
    timeout: 8000, // 8 seconds max for launch
  };

  // Add executable path if found (for .exe mode)
  if (executablePath) {
    launchOptions.executablePath = executablePath;
  }

  browserLaunchPromise = puppeteer.launch(launchOptions);

  browserInstance = await browserLaunchPromise;
  browserLaunchPromise = null;
  return browserInstance;
}

// Defer Chromium warm-up until AFTER database & migration startup readiness completes
// so Chromium launch never competes with Stage 9 installer / cold-boot DB readiness.
// First print still uses getBrowserInstance() (launch-on-demand); warm-up only
// reduces first-print latency after the server is already healthy.
let chromiumWarmupScheduled = false;
function triggerDeferredChromiumWarmup() {
  if (!puppeteer || chromiumWarmupScheduled) return;
  const defaultWarmupMs = (process.env.QMS_LAHORE_DEV === '1' || process.env.QMS_PESHAWAR_DEV === '1') ? 1500 : 2000;
  const delayMs = process.env.QMS_CHROMIUM_WARMUP_MS
    ? Number(process.env.QMS_CHROMIUM_WARMUP_MS)
    : defaultWarmupMs;
  if (!Number.isFinite(delayMs) || delayMs < 0) return;
  chromiumWarmupScheduled = true;
  const timer = setTimeout(() => {
    getBrowserInstance()
      .then(() => {
        console.log(
          "✅ Browser warm-up complete — ready for fast printing"
        );
      })
      .catch((err) => {
        console.log(
          "⚠️ Browser warm-up deferred/failed (will launch on first print):",
          err.message
        );
      });
  }, delayMs);
  if (typeof timer.unref === 'function') timer.unref();
}

// ✅ PDF to Printer for silent PDF printing
let pdfToPrinter = null;
try {
  pdfToPrinter = require("pdf-to-printer");
  console.log("✅ pdf-to-printer loaded successfully");
} catch (error) {
  console.log(
    "⚠️ pdf-to-printer not installed. Run: npm install pdf-to-printer"
  );
  console.log("   PDF printing will not be available");
}

const app = express();
const server = http.createServer(app);

const { getNetworkInterfacesInfo, getServerIP } = require("./utils/networkInfo");
const {
  createDiscoveryAdvertiser,
  getDiscoveryPort,
  makeInstanceId,
  resolveBranchKey,
} = require("./utils/qmsLanDiscovery");

const qmsDiscoveryInstanceId = makeInstanceId();
const qmsInstallationId = (() => {
  try {
    const inst = require('./config/qmsRuntimePaths').resolveActiveInstance(process.env);
    return inst.isolated ? (inst.instanceId || 'unresolved') : 'default';
  } catch (_) {
    return 'default';
  }
})();
const qmsBranchKey = resolveBranchKey();
let qmsDiscoveryAdvertiser = null;

// Network IP binding: allow localhost plus configured and all detected active physical LAN addresses.
const { createCorsPolicy } = require("./middleware/corsPolicy");
const { adminOperationLimiter, voiceOperationLimiter, healthCheckLimiter, printOperationLimiter } = require("./middleware/routeRateLimits");
const netInfo = getNetworkInterfacesInfo();
const detectedIps = (netInfo.interfaces || []).map(i => i.address);
const server_ip = process.env.SERVER_IP || getServerIP();
const allowedHosts = Array.from(new Set([
  'localhost',
  '127.0.0.1',
  '::1',
  server_ip,
  ...detectedIps,
  process.env.SERVER_IP,
].filter(Boolean)));
const allowedPorts = ['', ':3000', ':5000', ':5100', ':5200', ':5001', ':5173'];
const allowedOrigins = allowedHosts.flatMap((host) =>
  allowedPorts.map((port) => `http://${host}${port}`)
);

// Local/LAN CORS policy (see middleware/corsPolicy.js): the HTTP API never grants credentials,
// and credentialed Socket.IO connections refuse opaque ("null" / file://) origins.
const corsPolicy = createCorsPolicy({
  allowedHosts,
  extraAllowedOrigins: String(process.env.CORS_ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean),
});
const { isAllowedCorsOrigin } = corsPolicy;

const io = socketIo(server, {
  cors: {
    origin: function (origin, callback) {
      if (corsPolicy.isAllowedSocketOrigin(origin)) {
        return callback(null, true);
      }
      return callback(new Error('CORS origin not allowed'), false);
    },
    methods: ["GET", "POST"],
    credentials: true,
  },
  // Tolerate brief Chromium/Electron timer stalls on idle kiosk windows
  pingInterval: 25000,
  pingTimeout: 60000,
  connectTimeout: 20000,
});

// ✅ ENHANCED: Safe directory detection for executable / Electron mode
const isExecutable = Boolean(process.pkg) || isElectron;

// ✅ ENHANCED: Safe directory creation function with better error handling
const ensureDirectoryExists = (dirPath) => {
  try {
    if (!fs.existsSync(dirPath)) {
      fs.mkdirSync(dirPath, { recursive: true });
      console.log("✅ Created directory:", dirPath);
      return true;
    }
    return true;
  } catch (error) {
    console.error("❌ Error creating directory:", dirPath, error.message);
    return false;
  }
};

// ✅ ENHANCED: Dynamic & resilient path configuration for Dev, Electron, and Exe modes
let frontendBuildPath, uploadsPath, baseDir, audioDir, manualTicketsDir;
const configuredUploadsDir = process.env.UPLOADS_DIR || "uploads";

baseDir = __dirname;

/**
 * Resolve frontend static assets with explicit development vs installed separation.
 * Installed/packaged runtimes must NEVER follow a developer Desktop FRONTEND_BUILD_PATH.
 * Development uses the workspace frontend/build next to this backend folder.
 */
function resolveFrontendBuildPath() {
  const pathExists = (p) => {
    try {
      return Boolean(p) && fs.existsSync(p) && fs.existsSync(path.join(p, "index.html"));
    } catch (_) {
      return false;
    }
  };

  const installedCandidates = [
    ...(process.resourcesPath ? [path.join(process.resourcesPath, "app", "frontend", "build")] : []),
    path.join(__dirname, "../frontend/build"),
    path.join(__dirname, "frontend/build")
  ];

  const developmentCandidates = [
    path.join(__dirname, "../frontend/build"),
    path.join(__dirname, "frontend/build"),
    path.join(process.cwd(), "frontend", "build")
  ];

  const underProgramFiles = /[\\/]Program Files( \(x86\))?[\\/]/i.test(__dirname) ||
    (process.resourcesPath ? /[\\/]Program Files( \(x86\))?[\\/]/i.test(process.resourcesPath) : false);
  const isInstalledRuntime = Boolean(process.pkg) ||
    Boolean(process.resourcesPath) ||
    process.env.ELECTRON_RUN_AS_NODE === "1" ||
    underProgramFiles;

  const allowExplicitOverride = process.env.QMS_ALLOW_FRONTEND_BUILD_OVERRIDE === "1";
  const envOverride = process.env.FRONTEND_BUILD_PATH;

  if (isInstalledRuntime) {
    if (allowExplicitOverride && pathExists(envOverride)) {
      console.log("⚠️ FRONTEND_BUILD_PATH honored only because QMS_ALLOW_FRONTEND_BUILD_OVERRIDE=1");
      return path.resolve(envOverride);
    }
    if (envOverride && !allowExplicitOverride) {
      console.log("ℹ️ Ignoring FRONTEND_BUILD_PATH in installed/packaged runtime (use install-dir frontend/build)");
    }
    const installed = installedCandidates.find(pathExists);
    if (installed) return installed;
    return installedCandidates[0] || path.join(__dirname, "../frontend/build");
  }

  // Development / workspace: prefer local build; optional override for unusual layouts only
  if (pathExists(envOverride)) {
    console.log("ℹ️ Development FRONTEND_BUILD_PATH override active:", envOverride);
    return path.resolve(envOverride);
  }
  const development = developmentCandidates.find(pathExists);
  if (development) return development;
  return developmentCandidates[0];
}

frontendBuildPath = resolveFrontendBuildPath();

// Locate uploads directory safely
// Isolated branch development: force UPLOADS_DIR / QMS_RUNTIME_ROOT uploads only.
if (process.env.QMS_DEV === '1' || process.env.QMS_LAHORE_DEV === '1' || process.env.QMS_PESHAWAR_DEV === '1') {
  if (!process.env.QMS_RUNTIME_ROOT && !(path.isAbsolute(configuredUploadsDir))) {
    console.error(`❌ ${process.env.QMS_PESHAWAR_DEV === '1' ? 'QMS_PESHAWAR_DEV' : 'QMS_DEV'}=1 requires UPLOADS_DIR or QMS_RUNTIME_ROOT for uploads isolation.`);
    process.exit(1);
  }
  uploadsPath = path.isAbsolute(configuredUploadsDir)
    ? configuredUploadsDir
    : path.join(process.env.QMS_RUNTIME_ROOT, configuredUploadsDir === 'uploads' ? 'uploads' : configuredUploadsDir);
  ensureDirectoryExists(uploadsPath);
} else if (process.env.QMS_UNIVERSAL_PRODUCT === '1' || process.env.QMS_LAHORE_PRODUCT === '1') {
  const qmsPaths = require('./config/qmsRuntimePaths');
  const productDataRoot = qmsPaths.getMachineProgramDataDir(process.env);
  uploadsPath = path.isAbsolute(configuredUploadsDir)
    ? configuredUploadsDir
    : path.join(productDataRoot, configuredUploadsDir === 'uploads' ? 'uploads' : configuredUploadsDir);
  manualTicketsDir = path.join(productDataRoot, 'manual_tickets');
  ensureDirectoryExists(uploadsPath);
  ensureDirectoryExists(manualTicketsDir);
} else {
  const possibleUploadsPaths = [
    path.isAbsolute(configuredUploadsDir) ? configuredUploadsDir : null,
    (isElectron && process.env.APPDATA) ? path.join(process.env.APPDATA, "Hospital Queue Management System", configuredUploadsDir) : null,
    path.join(__dirname, configuredUploadsDir),
    path.join(process.cwd(), configuredUploadsDir),
    path.join(path.dirname(process.execPath), configuredUploadsDir)
  ].filter(Boolean);
  uploadsPath = possibleUploadsPaths.find((p) => fs.existsSync(p)) || (isElectron && process.env.APPDATA ? path.join(process.env.APPDATA, "Hospital Queue Management System", configuredUploadsDir) : (path.isAbsolute(configuredUploadsDir) ? configuredUploadsDir : path.join(__dirname, configuredUploadsDir)));
}

// Locate audio directory safely
const possibleAudioPaths = [
  path.join(__dirname, "audio", "ur"),
  path.join(process.cwd(), "audio", "ur"),
  path.join(path.dirname(process.execPath), "audio", "ur"),
  ...(process.resourcesPath ? [path.join(process.resourcesPath, "app", "backend", "audio", "ur")] : [])
];
audioDir = possibleAudioPaths.find((p) => fs.existsSync(p)) || path.join(__dirname, "audio", "ur");

// Locate manual tickets directory safely.
// Universal product keeps them under ProgramData, which the backend service can write.
if (!manualTicketsDir) {
  const possibleManualTicketsPaths = [
    path.join(__dirname, "manual_tickets"),
    path.join(process.cwd(), "manual_tickets"),
    path.join(path.dirname(process.execPath), "manual_tickets"),
    ...(process.resourcesPath ? [path.join(process.resourcesPath, "app", "backend", "manual_tickets")] : [])
  ];
  manualTicketsDir = possibleManualTicketsPaths.find((p) => fs.existsSync(p)) || path.join(__dirname, "manual_tickets");
}

console.log("📁 Production Environment paths resolved:");
console.log("   Base Dir:", baseDir);
console.log("   Frontend Build Path:", frontendBuildPath);
console.log("   Uploads Path:", uploadsPath);
console.log("   Audio Path:", audioDir);
console.log("   Manual Tickets Path:", manualTicketsDir);

// ✅ ENHANCED: Ensure all required directories exist
console.log("🔄 Creating required directories...");
ensureDirectoryExists(uploadsPath);
ensureDirectoryExists(audioDir);
ensureDirectoryExists(manualTicketsDir);

// Ensure video and temp uploads directory exists
const videoUploadsPath = path.join(uploadsPath, "videos");
ensureDirectoryExists(videoUploadsPath);
const tempUploadsPath = path.join(uploadsPath, "temp");
ensureDirectoryExists(tempUploadsPath);

// ✅ FIXED: Memory leak prevention for printing system
const MAX_QUEUE_SIZE = 50; // Prevent memory leaks

// ✅ ENHANCED: Safe multer configuration for executable mode
const getSafeUploadPath = (subDir = "") => {
  let basePath;
  if (path.isAbsolute(configuredUploadsDir)) {
    basePath = configuredUploadsDir;
  } else if (isElectron && process.env.APPDATA) {
    basePath = path.join(process.env.APPDATA, "Hospital Queue Management System", configuredUploadsDir);
  } else {
    basePath = path.join(isExecutable ? process.cwd() : __dirname, configuredUploadsDir);
  }
  const fullPath = subDir
    ? path.join(basePath, subDir)
    : basePath;
  ensureDirectoryExists(fullPath);
  return fullPath;
};

const storage = multer.diskStorage({
  destination: function (req, file, cb) {
    const uploadDir = getSafeUploadPath();
    cb(null, uploadDir);
  },
  filename: function (req, file, cb) {
    const uniqueSuffix = Date.now() + "-" + Math.round(Math.random() * 1e9);
    const filename = "logo-" + uniqueSuffix + path.extname(file.originalname);
    cb(null, filename);
  },
});

const ALLOWED_LOGO_MIME_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/webp",
  "image/gif",
  "image/x-icon",
  "image/vnd.microsoft.icon"
]);
const ALLOWED_LOGO_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".ico"]);

const upload = multer({
  storage: storage,
  fileFilter: (req, file, cb) => {
    const mime = String(file.mimetype || "").toLowerCase();
    const ext = path.extname(String(file.originalname || "")).toLowerCase();
    if (ALLOWED_LOGO_MIME_TYPES.has(mime) && ALLOWED_LOGO_EXTENSIONS.has(ext)) {
      cb(null, true);
    } else {
      cb(new Error("Only raster image files (PNG, JPEG, WEBP, GIF, ICO) are allowed!"), false);
    }
  },
  limits: {
    fileSize: 5 * 1024 * 1024, // 5MB limit
  },
});

// Video upload configuration
const videoStorage = multer.diskStorage({
  destination: function (req, file, cb) {
    const uploadDir = getSafeUploadPath("videos");
    cb(null, uploadDir);
  },
  filename: function (req, file, cb) {
    const uniqueSuffix = Date.now() + "-" + Math.round(Math.random() * 1e9);
    const filename = "video-" + uniqueSuffix + path.extname(file.originalname);
    cb(null, filename);
  },
});

const videoUpload = multer({
  storage: videoStorage,
  fileFilter: (req, file, cb) => {
    if (file.mimetype.startsWith("video/")) {
      cb(null, true);
    } else {
      cb(new Error("Only video files are allowed!"), false);
    }
  },
  limits: {
    fileSize: 100 * 1024 * 1024, // 100MB limit for videos
  },
});

// ✅ Authoritative Database Connection: Local PostgreSQL via DatabaseManager
const Migrator = require('./db/migrator');
const localPgPool = require('./config/localPgPool');
const recoveryService = require('./services/recoveryService');
const headOfficeSyncPublisher = require('./services/headOfficeSyncPublisher');
const headOfficeFeedbackSyncWorker = require('./services/headOfficeFeedbackSyncWorker');

if (typeof headOfficeSyncPublisher.setEnvProvenance === 'function') {
  headOfficeSyncPublisher.setEnvProvenance({
    osDisableFlag: startupOsDisableCloudSync,
    dotenvDisableFlag: startupDotenvDisableCloudSync,
    envPath
  });
}

let cloudSyncConfigRetryTimer = null;
let cloudSyncPolicyEvaluated = false;
const CLOUD_SYNC_CONFIG_RETRY_MS = Math.max(
  1000,
  Number(process.env.QMS_CLOUD_SYNC_CONFIG_RETRY_MS) || 15000
);

function clearCloudSyncConfigRetryTimer() {
  if (cloudSyncConfigRetryTimer) {
    clearTimeout(cloudSyncConfigRetryTimer);
    cloudSyncConfigRetryTimer = null;
  }
}

async function evaluateAndStartCloudSync(triggerLabel = 'startup') {
  const branchVault = require('./services/branchVault');

  // Reconcile any durable local fail-closed pause intent BEFORE evaluating startup policy.
  // Guarantees a pause/disconnect/compensation-failure survives backend restarts even if
  // PostgreSQL was unavailable during the original request, and NEVER auto-resumes publishing.
  let activePauseIntent = typeof branchVault.readDurablePauseIntent === 'function'
    ? branchVault.readDurablePauseIntent()
    : null;

  if (activePauseIntent && activePauseIntent.active) {
    headOfficeSyncPublisher.setPolicyBlocked(true, 'pending_pause_reconciliation');
    try { headOfficeSyncPublisher.stop(); } catch (_) {}
    try { headOfficeFeedbackSyncWorker.stop(); } catch (_) {}

    if (activePauseIntent.corrupted || activePauseIntent.indeterminate) {
      console.error(
        `❌ [Cloud Sync] Durable pause intent state is ${activePauseIntent.corrupted ? 'corrupted' : 'indeterminate'} ` +
        `during ${triggerLabel} (${activePauseIntent.errorCode || activePauseIntent.reason}). ` +
        `Failing closed — publisher will NOT start until pause intent state is verified.`
      );
      clearCloudSyncConfigRetryTimer();
      if (activePauseIntent.indeterminate) {
        cloudSyncConfigRetryTimer = setTimeout(() => {
          cloudSyncConfigRetryTimer = null;
          evaluateAndStartCloudSync('pause_intent_retry').catch(() => {});
        }, CLOUD_SYNC_CONFIG_RETRY_MS);
        if (cloudSyncConfigRetryTimer && typeof cloudSyncConfigRetryTimer.unref === 'function') {
          cloudSyncConfigRetryTimer.unref();
        }
      }
      cloudSyncPolicyEvaluated = true;
      return headOfficeSyncPublisher.evaluateCloudSyncStartupPolicy({
        env: process.env,
        osDisableFlag: startupOsDisableCloudSync,
        dotenvDisableFlag: startupDotenvDisableCloudSync,
        headOfficeConfig: null,
        hasCredentials: headOfficeSyncPublisher.isConfigured(),
        durablePauseIntent: activePauseIntent
      });
    }

    try {
      const reconcilePayload = activePauseIntent.action === 'disconnect'
        ? {
            enabled: false,
            autoSyncEnabled: false,
            branchId: null,
            installationId: null,
            ingestEndpointDisplay: null,
            registeredAt: null,
            credentialsRotatedAt: null,
            pairingStatus: 'unpaired',
            pairingCode: null,
            pairingToken: null,
            pairingExpiresAt: null,
            lastSyncAt: null,
            lastError: `Reconciled durable disconnect intent (${activePauseIntent.reason || 'disconnect'}) after database recovery.`
          }
        : {
            enabled: false,
            autoSyncEnabled: false,
            lastError: `Reconciled durable fail-closed pause intent (${activePauseIntent.reason || 'admin_paused'}) after database recovery.`
          };

      await dal.upsertHeadOfficeConfig(reconcilePayload);

      // Best-effort mirror pause into .env (non-fatal because PostgreSQL now authoritatively holds paused state).
      try {
        const syncRouter = require('./routes/sync');
        if (syncRouter && typeof syncRouter.persistCloudSyncFlag === 'function') {
          syncRouter.persistCloudSyncFlag(false);
        }
      } catch (envMirrorErr) {
        console.warn(`⚠️ [Cloud Sync] Reconciled durable pause in PostgreSQL, but .env mirror failed: ${envMirrorErr.message}`);
      }

      // Clear the durable pause intent ONLY after PostgreSQL authoritatively persisted paused state.
      branchVault.clearDurablePauseIntent();
      activePauseIntent = null;
      console.log(`✅ [Cloud Sync] Reconciled durable local pause intent into PostgreSQL during ${triggerLabel}. Publishing remains paused.`);
    } catch (reconcileErr) {
      console.error(
        `❌ [Cloud Sync] Failed to reconcile durable pause intent to PostgreSQL during ${triggerLabel} (${reconcileErr.message}). ` +
        `Holding fail-closed and retrying in ${CLOUD_SYNC_CONFIG_RETRY_MS}ms.`
      );
      clearCloudSyncConfigRetryTimer();
      cloudSyncConfigRetryTimer = setTimeout(() => {
        cloudSyncConfigRetryTimer = null;
        evaluateAndStartCloudSync('pause_reconcile_retry').catch(() => {});
      }, CLOUD_SYNC_CONFIG_RETRY_MS);
      if (cloudSyncConfigRetryTimer && typeof cloudSyncConfigRetryTimer.unref === 'function') {
        cloudSyncConfigRetryTimer.unref();
      }
      cloudSyncPolicyEvaluated = true;
      return headOfficeSyncPublisher.evaluateCloudSyncStartupPolicy({
        env: process.env,
        osDisableFlag: startupOsDisableCloudSync,
        dotenvDisableFlag: startupDotenvDisableCloudSync,
        headOfficeConfig: null,
        hasCredentials: headOfficeSyncPublisher.isConfigured(),
        durablePauseIntent: activePauseIntent
      });
    }
  }

  let hoCfg = null;
  let hoCfgError = null;
  try {
    hoCfg = await dal.getHeadOfficeConfig();
  } catch (cfgErr) {
    hoCfgError = cfgErr;
  }

  const hasVaultCredentials = headOfficeSyncPublisher.isConfigured();
  const provenance = typeof headOfficeSyncPublisher.getEnvProvenance === 'function'
    ? headOfficeSyncPublisher.getEnvProvenance()
    : { osDisableFlag: startupOsDisableCloudSync, dotenvDisableFlag: startupDotenvDisableCloudSync };

  const syncPolicy = headOfficeSyncPublisher.evaluateCloudSyncStartupPolicy({
    env: process.env,
    osDisableFlag: provenance.osDisableFlag,
    dotenvDisableFlag: provenance.dotenvDisableFlag,
    headOfficeConfig: hoCfg,
    headOfficeConfigError: hoCfgError,
    hasCredentials: hasVaultCredentials,
    durablePauseIntent: activePauseIntent
  });

  if (syncPolicy.conflictWarning) {
    console.warn(`⚠️ [Cloud Sync] ${syncPolicy.conflictWarning}`);
  }

  if (syncPolicy.pauseReason === 'db_config_error' || syncPolicy.pauseReason === 'pending_pause_reconciliation') {
    headOfficeSyncPublisher.setPolicyBlocked(true, syncPolicy.pauseReason);
    try { headOfficeSyncPublisher.stop(); } catch (_) {}
    try { headOfficeFeedbackSyncWorker.stop(); } catch (_) {}
    console.error(
      `❌ [Cloud Sync] Startup policy held fail-closed (${syncPolicy.pauseReason}) during ${triggerLabel}${syncPolicy.configReadError ? ` (${syncPolicy.configReadError})` : ''}. ` +
      `Retrying in ${CLOUD_SYNC_CONFIG_RETRY_MS}ms.`
    );
    clearCloudSyncConfigRetryTimer();
    cloudSyncConfigRetryTimer = setTimeout(() => {
      cloudSyncConfigRetryTimer = null;
      evaluateAndStartCloudSync('config_retry').catch(() => {});
    }, CLOUD_SYNC_CONFIG_RETRY_MS);
    if (cloudSyncConfigRetryTimer && typeof cloudSyncConfigRetryTimer.unref === 'function') {
      cloudSyncConfigRetryTimer.unref();
    }
    cloudSyncPolicyEvaluated = true;
    return syncPolicy;
  }

  clearCloudSyncConfigRetryTimer();

  if (syncPolicy.shouldStart) {
    headOfficeSyncPublisher.setPolicyBlocked(false, null);
    let configuredIntervalMs = 5000;
    const sec = Number(hoCfg?.syncIntervalSeconds);
    if (Number.isFinite(sec) && sec >= 5 && sec <= 300) {
      configuredIntervalMs = sec * 1000;
    }
    headOfficeSyncPublisher.start(configuredIntervalMs);
    headOfficeFeedbackSyncWorker.start();
  } else if (syncPolicy.pauseReason === 'os_disabled') {
    headOfficeSyncPublisher.setPolicyBlocked(true, 'os_disabled');
    try { headOfficeSyncPublisher.stop(); } catch (_) {}
    try { headOfficeFeedbackSyncWorker.stop(); } catch (_) {}
    console.log('ℹ️ Cloud sync is disabled by explicit OS/service environment (QMS_DISABLE_CLOUD_SYNC=1).');
  } else if (syncPolicy.pauseReason === 'env_disabled') {
    headOfficeSyncPublisher.setPolicyBlocked(true, 'env_disabled');
    try { headOfficeSyncPublisher.stop(); } catch (_) {}
    try { headOfficeFeedbackSyncWorker.stop(); } catch (_) {}
    console.log('ℹ️ Cloud sync is paused for diagnostics/maintenance (persisted .env QMS_DISABLE_CLOUD_SYNC=1).');
  } else if (syncPolicy.pauseReason === 'db_paused') {
    headOfficeSyncPublisher.setPolicyBlocked(true, 'db_paused');
    try { headOfficeSyncPublisher.stop(); } catch (_) {}
    try { headOfficeFeedbackSyncWorker.stop(); } catch (_) {}
    console.log('ℹ️ Cloud sync is paused in Head Office settings (head_office_config).');
  } else {
    headOfficeSyncPublisher.setPolicyBlocked(false, null);
    try {
      const summary = branchVault.getVaultSummary();
      if (summary && summary.vaultFileExists && summary.vaultErrorCode && summary.vaultErrorCode !== 'CREDENTIALS_UNAVAILABLE') {
        console.warn(`⚠️ Head Office DPAPI vault exists but could not be unlocked (${summary.vaultErrorCode}): ${summary.vaultError || 'Ensure backend runs under NT AUTHORITY\\SYSTEM.'}`);
      } else {
        console.log('ℹ️ Head Office cloud sync unconfigured — running in standalone local-first mode.');
      }
    } catch (_) {
      console.log('ℹ️ Head Office cloud sync unconfigured — running in standalone local-first mode.');
    }
  }

  cloudSyncPolicyEvaluated = true;
  return syncPolicy;
}

let startupTasksExecuted = false;
let startupRetryTimer = null;
let publisherListenersAttached = false;
let pendingQueueReady = false;
const MAX_STARTUP_MIGRATION_ATTEMPTS = Math.max(
  1,
  Math.min(Number(process.env.QMS_STARTUP_MIGRATION_MAX_RETRIES) || 5, 10)
);
const startupMigrationState = {
  status: 'pending', // 'pending' | 'running' | 'ready' | 'failed' | 'incompatible'
  ready: false,
  fatalCode: null,
  error: null,
  progress: null,
  appliedCount: 0,
  totalFiles: 0,
  pendingCount: null,
  attempts: 0,
  maxAttempts: MAX_STARTUP_MIGRATION_ATTEMPTS,
  retriesExhausted: false,
  highestAppliedMigration: null,
  highestAppliedNumber: 0,
  highestSupportedMigration: null,
  highestSupportedNumber: 0,
  updatedAt: new Date().toISOString()
};

function clearStartupRetryTimer() {
  if (startupRetryTimer) {
    clearTimeout(startupRetryTimer);
    startupRetryTimer = null;
  }
}

async function runStartupDatabaseInitialization() {
  if (startupTasksExecuted) return;
  clearStartupRetryTimer();
  startupTasksExecuted = true;
  startupMigrationState.attempts += 1;
  startupMigrationState.status = 'running';
  startupMigrationState.ready = false;
  startupMigrationState.fatalCode = null;
  startupMigrationState.error = null;
  startupMigrationState.progress = null;
  startupMigrationState.retriesExhausted = false;
  startupMigrationState.updatedAt = new Date().toISOString();

  console.log("✅ Local PostgreSQL connection established. Initializing startup routines...");
  try {
    // 1. Run schema migrations (serialized via advisory lock, dedicated timeouts, checksum & schema checks)
    const migrator = new Migrator(localPgPool.getPool(), undefined, {
      onProgress: (ev) => {
        startupMigrationState.progress = ev;
        startupMigrationState.updatedAt = new Date().toISOString();
      }
    });
    const migrationResult = await migrator.migrate();
    startupMigrationState.highestAppliedMigration = migrationResult.highestAppliedMigration || null;
    startupMigrationState.highestAppliedNumber = Number(migrationResult.highestAppliedNumber || 0);
    startupMigrationState.highestSupportedMigration = migrationResult.highestSupportedMigration || null;
    startupMigrationState.highestSupportedNumber = Number(migrationResult.highestSupportedNumber || 0);
    if (migrationResult.errors.length) {
      const firstErr = migrationResult.errors[0];
      const fatalCode = migrationResult.fatalCode || (firstErr && firstErr.fatal ? firstErr.code : null);
      const isFatal = Boolean(fatalCode && Migrator.FATAL_MIGRATION_CODES && Migrator.FATAL_MIGRATION_CODES.has(fatalCode));
      startupMigrationState.status = isFatal ? 'incompatible' : 'failed';
      startupMigrationState.ready = false;
      startupMigrationState.fatalCode = fatalCode || (firstErr && firstErr.code) || 'MIGRATION_FAILED';
      startupMigrationState.error = (firstErr && firstErr.error) || 'Database migrations failed; inspect server log.';
      startupMigrationState.retriesExhausted = isFatal;
      startupMigrationState.updatedAt = new Date().toISOString();

      if (isFatal) {
        // Refuse operational startup permanently for this process (e.g., unsupported newer schema,
        // checksum mismatch, or missing object ownership). Cloud publisher stays stopped and /api/health returns 503.
        console.error(`🛑 FATAL SCHEMA/MIGRATION ERROR (${startupMigrationState.fatalCode}): ${startupMigrationState.error}`);
        return;
      }

      throw new Error(startupMigrationState.error);
    }

    // 1a. Positively verify migration ledger readiness before declaring schema ready
    const migrationStatus = await migrator.getStatus();
    startupMigrationState.appliedCount = Number(migrationStatus.applied || 0);
    startupMigrationState.totalFiles = Number(migrationStatus.totalFiles || 0);
    startupMigrationState.pendingCount = Number(migrationStatus.pending || 0);
    startupMigrationState.highestAppliedMigration = migrationStatus.highestAppliedMigration || startupMigrationState.highestAppliedMigration;
    startupMigrationState.highestAppliedNumber = Number(migrationStatus.highestAppliedNumber || startupMigrationState.highestAppliedNumber || 0);
    startupMigrationState.highestSupportedMigration = migrationStatus.highestSupportedMigration || startupMigrationState.highestSupportedMigration;
    startupMigrationState.highestSupportedNumber = Number(migrationStatus.highestSupportedNumber || startupMigrationState.highestSupportedNumber || 0);
    if (!migrationStatus.isCompatible || migrationStatus.pending > 0 || (migrationStatus.pendingOnlineSteps && migrationStatus.pendingOnlineSteps.length > 0)) {
      const detail = !migrationStatus.isCompatible
        ? `Incompatible database schema (unknown migrations: ${(migrationStatus.unknownApplied || []).join(', ')})`
        : `Incomplete migrations (${migrationStatus.pending} pending SQL, ${(migrationStatus.pendingOnlineSteps || []).length} pending online steps)`;
      startupMigrationState.status = !migrationStatus.isCompatible ? 'incompatible' : 'failed';
      startupMigrationState.ready = false;
      startupMigrationState.fatalCode = !migrationStatus.isCompatible ? 'UNSUPPORTED_NEWER_MIGRATIONS' : 'MIGRATIONS_INCOMPLETE';
      startupMigrationState.error = detail;
      startupMigrationState.retriesExhausted = !migrationStatus.isCompatible;
      startupMigrationState.updatedAt = new Date().toISOString();
      if (!migrationStatus.isCompatible) {
        console.error(`🛑 FATAL SCHEMA VERIFICATION ERROR: ${detail}`);
        return;
      }
      throw new Error(detail);
    }

    await localPgPool.getPool().query('SELECT queue_closed_at, queue_close_reason FROM tickets LIMIT 0');
    await localPgPool.getPool().query('SELECT id, result FROM qms_pending_clear_requests LIMIT 0');
    pendingQueueReady = true;

    // 1b. Migrate any legacy plaintext credentials to authenticated encryption envelopes (AES-256-GCM)
    const credentialVault = require('./utils/credentialVault');
    await credentialVault.migratePlaintextSecrets(localPgPool.getPool());

    // 2. Initialize essential seed / default data
    await initializeData();

    // 3. Perform server restart recovery
    await recoveryService.performStartupRecovery(dal, io);

    // 3b. Preload active counter cooldowns once database is connected
    try {
      const { preloadActiveCounterCooldowns } = require('./utils/counterCooldown');
      await preloadActiveCounterCooldowns(dal);
    } catch (cooldownErr) {
      console.warn('⚠️ Could not preload counter cooldowns during startup:', cooldownErr.message);
    }

    // 4. Initialize secure Head Office Portal cloud synchronization (Canonical M2.4 Publisher)
    headOfficeSyncPublisher.setPool(localPgPool.getPool());
    headOfficeFeedbackSyncWorker.setPool(localPgPool.getPool());

    // Forward connectivity & revocation changes to connected socket clients (attach once)
    if (!publisherListenersAttached) {
      publisherListenersAttached = true;
      headOfficeSyncPublisher.on('connectivityChange', (isOnline) => {
        if (io) {
          io.emit('network-status', { isOnline, status: isOnline ? 'online' : 'offline' });
          io.emit('head-office-status-changed', {
            isOnline,
            status: isOnline ? 'connected' : 'reconnecting',
            timestamp: new Date().toISOString()
          });
        }
      });

      require('./services/headOfficeLifecycleWiring').attachHeadOfficeLifecycleListeners({
        publisher: headOfficeSyncPublisher,
        feedbackWorker: headOfficeFeedbackSyncWorker,
        upsertConfig: (patch) => dal.upsertHeadOfficeConfig(patch),
        emit: (eventName, payload) => { if (io) io.emit(eventName, payload); }
      });
    }

    // Local PostgreSQL + all migrations + essential startup routines are verified ready.
    startupMigrationState.status = 'ready';
    startupMigrationState.ready = true;
    startupMigrationState.fatalCode = null;
    startupMigrationState.error = null;
    startupMigrationState.progress = null;
    startupMigrationState.retriesExhausted = false;
    startupMigrationState.updatedAt = new Date().toISOString();
    console.log(`✅ Startup database routines completed successfully (${startupMigrationState.appliedCount}/${startupMigrationState.totalFiles} migrations verified).`);

    // Now that DB + migrations are ready, warm up Chromium in the background for fast printing.
    triggerDeferredChromiumWarmup();

    // Evaluate cloud sync policy in isolation so Head Office sync/vault checks remain fail-closed
    // without blocking local Main Server readiness or falsely flagging migrations as failed.
    try {
      await evaluateAndStartCloudSync('startup');
    } catch (syncInitErr) {
      console.error(`⚠️ [Cloud Sync] Startup policy evaluation error (cloud sync held fail-closed; local QMS remains healthy): ${syncInitErr.message}`);
      try {
        headOfficeSyncPublisher.setPolicyBlocked(true, 'startup_eval_error');
        headOfficeSyncPublisher.stop();
        headOfficeFeedbackSyncWorker.stop();
      } catch (_) {}
      cloudSyncPolicyEvaluated = true;
    }
  } catch (startupErr) {
    startupTasksExecuted = false; // Allow retry on subsequent reconnect or bounded retry timer
    if (startupMigrationState.status === 'running') {
      startupMigrationState.status = 'failed';
      startupMigrationState.ready = false;
      startupMigrationState.error = startupErr.message;
      startupMigrationState.updatedAt = new Date().toISOString();
    }
    console.error(`❌ Error during startup database initialization (attempt ${startupMigrationState.attempts}/${startupMigrationState.maxAttempts}):`, startupErr);
    if (dbManager.getHealthReport().dbConnected && startupMigrationState.status !== 'incompatible') {
      if (startupMigrationState.attempts < startupMigrationState.maxAttempts) {
        const retryDelayMs = Math.min(2000 * Math.pow(2, Math.max(0, startupMigrationState.attempts - 1)), 15000);
        clearStartupRetryTimer();
        console.log(`🔄 Scheduling bounded startup migration retry in ${retryDelayMs}ms (attempt ${startupMigrationState.attempts + 1}/${startupMigrationState.maxAttempts})...`);
        startupRetryTimer = setTimeout(() => {
          startupRetryTimer = null;
          runStartupDatabaseInitialization().catch(() => {});
        }, retryDelayMs);
        if (typeof startupRetryTimer.unref === 'function') startupRetryTimer.unref();
      } else {
        startupMigrationState.retriesExhausted = true;
        startupMigrationState.updatedAt = new Date().toISOString();
        console.error(`🛑 Startup migration retry limit (${startupMigrationState.maxAttempts}) reached; holding HTTP 503 until database reconnects or service restarts.`);
      }
    }
  }
}

// Ensure startup tasks run on retry/reconnect if PostgreSQL wasn't ready immediately at boot,
// and forward database status to all connected Socket.IO clients for automatic recovery without manual reload.
dbManager.on('stateChange', async (newState, oldState) => {
  console.log(`📢 DatabaseManager state changed: ${oldState || 'INIT'} -> ${newState}`);
  if (io) {
    io.emit('database-status', {
      connected: newState === 'CONNECTED',
      state: newState,
      timestamp: new Date().toISOString()
    });
  }
  if (newState === 'CONNECTED') {
    if (!startupMigrationState.ready && startupMigrationState.status !== 'incompatible') {
      startupMigrationState.attempts = 0;
      startupMigrationState.retriesExhausted = false;
    }
    await runStartupDatabaseInitialization();
    // Printer/Head-Office sync is registered later once helpers exist (avoid TDZ on early connect).
    if (io) {
      io.emit('database-reconnected', { timestamp: new Date().toISOString() });
      io.emit('counter-updated', { reason: 'database-reconnected' });
      io.emit('queue-count-updated', { reason: 'database-reconnected' });
      io.emit('department-updated', { reason: 'database-reconnected' });
    }
  }
});

dbManager.connect().then(async (connected) => {
  if (connected) {
    await runStartupDatabaseInitialization();
  } else if (!dbManager.isConfigured()) {
    console.log("ℹ️ Local PostgreSQL not configured. Awaiting credentials or service initialization.");
  } else {
    console.warn("⏳ Local PostgreSQL not ready at initial startup. Reconnection listener and retry loop active.");
  }
}).catch((err) => {
  console.error("❌ Local PostgreSQL initial connect threw an unexpected error:", err && err.message ? err.message : err);
});

// Handle graceful application termination (idempotent across repeated signals)
let shutdownPromise = null;
const handleShutdown = (signal, options = {}) => {
  if (shutdownPromise) {
    return shutdownPromise;
  }

  const exitOnComplete = options.exitOnComplete !== false;
  const drainTimeoutMs = Number.isFinite(Number(options.drainTimeoutMs))
    ? Number(options.drainTimeoutMs)
    : 5000;

  shutdownPromise = (async () => {
    console.log(`\n🛑 [SHUTDOWN] Received ${signal} — performing graceful shutdown...`);
    try {
      if (io) {
        console.log('🔌 Disconnecting socket clients...');
        io.close();
      }
      if (server && server.listening) {
        console.log('🛑 Closing HTTP server...');
        server.close();
      }
      clearStartupRetryTimer();
      clearCloudSyncConfigRetryTimer();
      if (headOfficeWorker && typeof headOfficeWorker.stop === 'function') {
        try { await headOfficeWorker.stop(); } catch (_) { }
      }
      if (headOfficeFeedbackSyncWorker && typeof headOfficeFeedbackSyncWorker.shutdown === 'function') {
        await headOfficeFeedbackSyncWorker.shutdown();
      }
      if (headOfficeSyncPublisher && typeof headOfficeSyncPublisher.shutdown === 'function') {
        console.log('📡 Stopping Head Office sync publisher and draining in-flight delivery...');
        await headOfficeSyncPublisher.shutdown({ drainTimeoutMs });
      }
      if (browserInstance && typeof browserInstance.close === 'function') {
        try { await browserInstance.close(); } catch (e) { }
      }
      await dbManager.close();
      console.log('✅ Graceful shutdown completed cleanly.');
    } catch (err) {
      console.error('⚠️ Error during graceful shutdown:', err.message);
    } finally {
      if (exitOnComplete) {
        process.exit(0);
      }
    }
  })();

  return shutdownPromise;
};

process.on("SIGINT", () => handleShutdown("SIGINT"));
process.on("SIGTERM", () => handleShutdown("SIGTERM"));

// Middleware - Strict local/LAN CORS allowlisting (never credentialed; see middleware/corsPolicy.js)
app.use(corsPolicy.httpCorsMiddleware);

// Strict security: Block direct access to sensitive system, source, and environment files
app.use((req, res, next) => {
  const pathLower = (req.path || '').toLowerCase();
  if (
    pathLower.includes('.env') ||
    pathLower.startsWith('/backend') ||
    pathLower.startsWith('/config') ||
    pathLower === '/server.js' ||
    pathLower === '/main.js' ||
    pathLower === '/preload.js' ||
    pathLower === '/package.json' ||
    pathLower === '/package-lock.json' ||
    /\.(bak|zip|tar|gz|rar|7z|sql|sqlite|db)$/i.test(pathLower)
  ) {
    return res.status(403).json({ error: 'Access Denied: Sensitive resource' });
  }
  next();
});

app.use(express.json({ limit: "10mb" }));
app.use(express.urlencoded({ extended: true, limit: "10mb" }));

app.get("/runtime-config.js", (req, res) => {
  const origin = `${req.protocol}://${req.get("host")}`;
  let packagedVersion = "2.0.3";
  try {
    packagedVersion = require(path.join(__dirname, "..", "package.json")).version || packagedVersion;
  } catch (_) { }
  const lahoreDev = process.env.QMS_LAHORE_DEV === '1';
  const peshawarDev = process.env.QMS_PESHAWAR_DEV === '1';
  const devBanner = lahoreDev
    ? 'IBCC Lahore — Development'
    : (peshawarDev ? 'IBCC Peshawar — Development' : null);
  res.setHeader("Content-Type", "application/javascript; charset=utf-8");
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
  res.send(
    `window.__QMS_CONFIG__ = ${JSON.stringify({
      API_URL: `${origin}/api`,
      SOCKET_URL: origin,
      LAHORE_DEV: lahoreDev,
      PESHAWAR_DEV: peshawarDev,
      DEV_BANNER: devBanner,
      APP_VERSION: packagedVersion,
      CLOUD_SYNC_DISABLED: process.env.QMS_DISABLE_CLOUD_SYNC === '1',
    })};`
  );
});

// ✅ FIXED: PROPER STATIC FILE SERVING FOR AUDIO FILES
app.use(express.static(frontendBuildPath, {
  setHeaders: (res, filePath) => {
    if (filePath.endsWith("index.html")) {
      res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
    } else if (/\.(js|css)$/.test(filePath)) {
      res.setHeader("Cache-Control", "no-cache, must-revalidate");
    }
  },
}));
app.use("/uploads", express.static(getSafeUploadPath()));

// Also serve from cwd uploads and backend uploads if distinct
const cwdUploadsPath = path.join(process.cwd(), configuredUploadsDir);
if (fs.existsSync(cwdUploadsPath) && cwdUploadsPath !== getSafeUploadPath()) {
  app.use("/uploads", express.static(cwdUploadsPath));
}
const backendUploadsPath = path.join(__dirname, configuredUploadsDir);
if (fs.existsSync(backendUploadsPath) && backendUploadsPath !== getSafeUploadPath() && backendUploadsPath !== cwdUploadsPath) {
  app.use("/uploads", express.static(backendUploadsPath));
}

// ✅ CRITICAL FIX: Proper audio directory static serving
const audioStaticPath = fs.existsSync(audioDir)
  ? path.dirname(audioDir)
  : (isExecutable ? path.join(process.cwd(), "audio") : path.join(__dirname, "audio"));
ensureDirectoryExists(audioStaticPath);
app.use("/audio", express.static(audioStaticPath));

console.log("🔊 Audio static paths:");
console.log("   Audio Dir:", audioDir);
console.log("   Audio Static Path:", audioStaticPath);
console.log("   Audio URL: /audio/ur/");

app.use("/uploads/videos", express.static(getSafeUploadPath("videos")));

// Explicit 404 handler for uploads to prevent SPA index.html fallback
app.use("/uploads", (req, res) => {
  res.status(404).json({ success: false, error: "Uploaded asset not found" });
});

// Data Access Layer (Authoritative Local PostgreSQL with Outbox Replication)
const dal = require("./config/dal");

let _healthPublisherCache = { at: 0, value: null };

// Health check route for Electron & monitoring
app.get("/api/health", healthCheckLimiter, async (req, res) => {
  let dbHealth = dbManager.getHealthReport();
  const migrationsReady = Boolean(startupMigrationState.ready);
  let liveProbe = null;
  if (dbHealth.dbConnected && migrationsReady) {
    // Positively verify live PostgreSQL connectivity (coalesced & briefly cached)
    // so /api/health never reports healthy if PostgreSQL stopped or became unreachable.
    liveProbe = await dbManager.verifyLiveConnectivity({
      cacheTtlMs: 1500,
      timeoutMs: 2500,
      force: Boolean(req.query && String(req.query.live) === '1')
    });
    if (!liveProbe.ok) {
      dbHealth = dbManager.getHealthReport();
    }
  }
  const isDbConnected = Boolean(dbHealth.dbConnected && (!liveProbe || liveProbe.ok));
  const isHealthy = isDbConnected && migrationsReady;
  const isDbInitializing = Boolean(!isDbConnected && dbHealth.isInitializing);
  const isMigrationInitializing = Boolean(
    isDbConnected &&
    !migrationsReady &&
    (startupMigrationState.status === "running" || startupMigrationState.status === "pending")
  );
  const isInitializing = !isHealthy && (isDbInitializing || isMigrationInitializing);
  const statusCode = isHealthy ? 200 : 503;
  const healthStatus = isHealthy
    ? "ok"
    : (!isDbConnected
      ? (isDbInitializing ? "starting" : "degraded")
      : (startupMigrationState.status === "incompatible"
        ? "incompatible_schema"
        : (isMigrationInitializing
          ? "migrating"
          : "migration_failed")));
  const healthMessage = isHealthy
    ? "Server running (Local PostgreSQL Authoritative Engine)"
    : (!isDbConnected
      ? (isDbInitializing
        ? "Server starting: waiting for local PostgreSQL database to initialize"
        : `Server running, database not connected${dbHealth.lastError ? `: ${dbHealth.lastError}` : ""}`)
      : (startupMigrationState.status === "incompatible"
        ? `Startup blocked: ${startupMigrationState.error || "Incompatible database schema"}`
        : (isMigrationInitializing
          ? "Server starting: database migrations in progress"
          : `Database migrations failed: ${startupMigrationState.error || "check server log"}`)));
  const currentIp = getServerIP();
  const activePort = Number(PORT);
  const lanAddress = `http://${currentIp}:${activePort}`;

  let publisherStatus = null;
  if (typeof headOfficeSyncPublisher !== 'undefined' && headOfficeSyncPublisher) {
    if (!isHealthy) {
      // Never block /api/health with synchronous DPAPI/registry subprocesses while
      // PostgreSQL or startup migrations are still initializing or degraded.
      const osKill = typeof headOfficeSyncPublisher.isOsKillSwitchActive === 'function'
        ? headOfficeSyncPublisher.isOsKillSwitchActive()
        : startupOsDisableCloudSync === '1';
      publisherStatus = {
        configured: false,
        isRunning: Boolean(headOfficeSyncPublisher.isRunning),
        isOnline: Boolean(headOfficeSyncPublisher.isOnline),
        isSyncing: Boolean(headOfficeSyncPublisher.isSyncing),
        osKillSwitchActive: Boolean(osKill),
        durablePauseActive: false,
        policyBlocked: Boolean(headOfficeSyncPublisher._policyBlocked || osKill),
        policyPauseReason: osKill ? 'os_disabled' : (headOfficeSyncPublisher._policyPauseReason || null),
      };
    } else {
      const nowMs = Date.now();
      if (_healthPublisherCache.value && (nowMs - _healthPublisherCache.at) < 2000) {
        publisherStatus = _healthPublisherCache.value;
      } else {
        publisherStatus = headOfficeSyncPublisher.getStatus();
        _healthPublisherCache = { at: nowMs, value: publisherStatus };
      }
    }
  }
  const isCloudOnline = publisherStatus ? Boolean(publisherStatus.isOnline) : false;
  const isCloudSyncing = publisherStatus ? Boolean(publisherStatus.isSyncing) : false;
  const hasCloudConfig = publisherStatus ? Boolean(publisherStatus.configured) : false;

  const qmsPathsMod = require('./config/qmsRuntimePaths');
  const universalProduct = qmsPathsMod.isUniversalProduct(process.env);
  const activeDbPort = (dbManager && dbManager.port)
    ? dbManager.port
    : ((process.env.QMS_LAHORE_DEV === '1' || process.env.QMS_PESHAWAR_DEV === '1')
      ? Number(process.env.LOCAL_PG_PORT)
      : (universalProduct ? qmsPathsMod.UNIVERSAL_DEFAULT_DB_PORT : 5433));
  let packagedVersion = "2.0.3";
  let packagedDisplayVersion = "Version 2";
  try {
    const pkgMeta = require(path.join(__dirname, "..", "package.json"));
    packagedVersion = pkgMeta.version || packagedVersion;
    packagedDisplayVersion = pkgMeta.displayVersion || packagedDisplayVersion;
  } catch (_) {
    try {
      const pkgMeta = require("./package.json");
      packagedVersion = pkgMeta.version || packagedVersion;
      packagedDisplayVersion = pkgMeta.displayVersion || packagedDisplayVersion;
    } catch (__) { }
  }
  const qmsDev = process.env.QMS_DEV === '1' || process.env.QMS_LAHORE_DEV === '1';
  const peshawarDev = !qmsDev && process.env.QMS_PESHAWAR_DEV === '1';
  res.status(statusCode).json({
    app: "hospital-qms",
    service: "HitzQMS",
    productName: "HitzQMS",
    displayVersion: packagedDisplayVersion,
    version: packagedVersion,
    status: healthStatus,
    initializing: isInitializing,
    startupReady: isHealthy,
    migrationsReady,
    migration: {
      status: startupMigrationState.status,
      ready: migrationsReady,
      fatalCode: startupMigrationState.fatalCode,
      error: startupMigrationState.error,
      progress: startupMigrationState.progress,
      appliedCount: startupMigrationState.appliedCount,
      totalFiles: startupMigrationState.totalFiles,
      pendingCount: startupMigrationState.pendingCount,
      attempts: startupMigrationState.attempts,
      maxAttempts: startupMigrationState.maxAttempts,
      retriesExhausted: Boolean(startupMigrationState.retriesExhausted),
      highestAppliedMigration: startupMigrationState.highestAppliedMigration,
      highestAppliedNumber: startupMigrationState.highestAppliedNumber,
      highestSupportedMigration: startupMigrationState.highestSupportedMigration,
      highestSupportedNumber: startupMigrationState.highestSupportedNumber,
      compatible: startupMigrationState.status !== 'incompatible',
      updatedAt: startupMigrationState.updatedAt
    },
    serverStatus: "ONLINE",
    databaseStatus: isDbConnected ? "CONNECTED" : (isDbInitializing ? "CONNECTING" : "DISCONNECTED"),
    databaseProvider: "local_postgresql",
    socketStatus: "CONNECTED",
    environment: isExecutable ? "EXECUTABLE" : (isElectron ? "ELECTRON" : "DEVELOPMENT"),
    mode: isExecutable ? "EXECUTABLE" : (isElectron ? "ELECTRON" : "DEVELOPMENT"),
    universalProduct,
    qmsDev,
    peshawarDev,
    developmentBanner: qmsDev
      ? "QMS Development"
      : (peshawarDev ? "IBCC Peshawar — Development" : null),
    instanceId: qmsDiscoveryInstanceId,
    // Installation identity ("default" or the Fresh Isolated Environment id). Installers
    // and the desktop app use it to make sure they reached THIS installation's backend.
    installationId: qmsInstallationId,
    branchKey: qmsBranchKey,
    hostname: os.hostname() || null,
    discoveryPort: getDiscoveryPort(),
    serverIP: currentIp,
    host: currentIp,
    port: activePort,
    lanUrl: lanAddress,
    message: healthMessage,
    timestamp: new Date().toISOString(),
    // Legacy field for backward compat with Electron main.js
    database: isDbConnected ? "Connected" : (isDbInitializing ? "Connecting" : "Disconnected"),
    // Full database health report
    db: {
      provider: "local_postgresql",
      state: dbHealth.dbState,
      connected: isDbConnected,
      initializing: isDbInitializing,
      isAuthFailure: Boolean(dbHealth.isAuthFailure),
      isStartupUnavailability: Boolean(dbHealth.isStartupUnavailability),
      retriesExhausted: Boolean(dbHealth.retriesExhausted),
      latencyMs: liveProbe && liveProbe.ok ? liveProbe.latencyMs : null,
      isOfflineMode: true,
      name: dbHealth.dbName,
      host: dbHealth.dbHost,
      port: activeDbPort,
      lastError: dbHealth.lastError,
      connectedAt: dbHealth.connectedAt,
      retryCount: dbHealth.retryCount,
    },
    localDatabase: {
      connected: isDbConnected,
      initializing: isDbInitializing,
      state: dbHealth.dbState,
      port: activeDbPort,
      host: "127.0.0.1",
      // Must reflect the actual connected database (LOCAL_PG_DATABASE overrides for tests).
      name: (localPgPool._config && localPgPool._config.database) || process.env.LOCAL_PG_DATABASE || dbHealth.dbName || "hospital_qms",
      lastError: dbHealth.lastError,
    },
    cloudSync: (() => {
      const osKillSwitchActive = Boolean(
        (publisherStatus && publisherStatus.osKillSwitchActive) || startupOsDisableCloudSync === '1'
      );
      const durablePauseActive = Boolean(publisherStatus && publisherStatus.durablePauseActive);
      const policyBlocked = Boolean((publisherStatus && publisherStatus.policyBlocked) || osKillSwitchActive || durablePauseActive);
      const fallbackPauseReason = osKillSwitchActive
        ? 'os_disabled'
        : (durablePauseActive
          ? 'pending_pause_reconciliation'
          : ((startupDotenvDisableCloudSync === '1' || process.env.QMS_DISABLE_CLOUD_SYNC === '1') ? 'env_disabled' : null));
      const pauseReason = cloudSyncPolicyEvaluated
        ? (publisherStatus?.policyPauseReason || (osKillSwitchActive ? 'os_disabled' : (durablePauseActive ? 'pending_pause_reconciliation' : null)))
        : (publisherStatus?.policyPauseReason || fallbackPauseReason);
      const isConfigErr = pauseReason === 'db_config_error';
      const isDisabled = !isConfigErr && (cloudSyncPolicyEvaluated ? policyBlocked : (policyBlocked || Boolean(fallbackPauseReason)));
      let cloudStatus;
      if (isConfigErr) {
        cloudStatus = "CONFIG_ERROR";
      } else if (isDisabled) {
        cloudStatus = "DISABLED";
      } else if (!hasCloudConfig) {
        cloudStatus = "UNCONFIGURED";
      } else if (isCloudOnline) {
        cloudStatus = isCloudSyncing ? "SYNCING" : "ONLINE";
      } else {
        cloudStatus = "OFFLINE";
      }
      return {
        configured: hasCloudConfig,
        running: Boolean(publisherStatus && publisherStatus.isRunning),
        online: isDisabled ? false : isCloudOnline,
        syncing: isDisabled ? false : isCloudSyncing,
        disabled: isDisabled,
        osKillSwitchActive,
        durablePauseActive,
        pauseReason,
        policyEvaluated: cloudSyncPolicyEvaluated,
        status: cloudStatus,
      };
    })(),
    directories: {
      uploads: uploadsPath,
      audio: audioDir,
      manualTickets: manualTicketsDir,
      runtimeRoot: process.env.QMS_RUNTIME_ROOT || null,
    }
  });
});

// Network information endpoint for remote client discovery, connection center, and system maintenance
app.get(["/api/system/network-info", "/system/network-info"], (req, res) => {
  const netInfo = getNetworkInterfacesInfo();
  const primaryIp = getServerIP(req);
  // Prefer the live listening port (set in onServerStarted) over stale env defaults.
  const port = Number(PORT) || Number(process.env.PORT) || (require('./config/qmsRuntimePaths').isLahoreProduct() ? require('./config/qmsRuntimePaths').LAHORE_DEFAULT_HTTP_PORT : 5000);
  const baseUrl = `http://${primaryIp}:${port}`;
  const ipv4List = (netInfo.interfaces || []).map(iface => ({
    name: iface.name,
    address: iface.address,
    netmask: iface.netmask,
    media: iface.media,
    isEthernet: iface.isEthernet,
    isWifi: iface.isWifi,
    cidr: iface.cidr,
    broadcast: iface.broadcast,
    suitableForLan: iface.suitableForLan,
    isVirtualOrVpn: iface.isVirtualOrVpn,
    score: iface.score
  }));

  const screens = [
    {
      id: 'waiting',
      name: 'Waiting Area Display',
      description: 'Main waiting hall TV screen for applicant ticket calling & audio announcements',
      route: '/#/waiting',
      url: `${baseUrl}/#/waiting`,
      directUrl: `${baseUrl}/waiting`,
      icon: 'tv',
      recommendedDevice: 'Android TV / Smart TV / Large Monitor Browser'
    },
    {
      id: 'department',
      name: 'Department Display',
      description: 'Department-specific queue display for specialized waiting areas',
      route: '/#/department/MAIN',
      url: `${baseUrl}/#/department/MAIN`,
      directUrl: `${baseUrl}/department/MAIN`,
      icon: 'building',
      recommendedDevice: 'Department TV / Tablet / Monitor Browser'
    },
    {
      id: 'reception',
      name: 'Reception Display',
      description: 'Overview display for reception counter & general inquiries',
      route: '/#/reception',
      url: `${baseUrl}/#/reception`,
      directUrl: `${baseUrl}/reception`,
      icon: 'concierge-bell',
      recommendedDevice: 'Reception PC / Display Screen'
    },
    {
      id: 'dispenser',
      name: 'Ticket Dispenser',
      description: 'Applicant self-service kiosk for selecting services and printing tickets',
      route: '/#/dispenser',
      url: `${baseUrl}/#/dispenser`,
      directUrl: `${baseUrl}/dispenser`,
      icon: 'ticket-alt',
      recommendedDevice: 'Touchscreen Kiosk / Tablet / PC'
    },
    {
      id: 'counter',
      name: 'Counter / Operator Screen',
      description: 'Operator station screen for calling, recalling, skipping & completing tickets',
      route: '/#/counter/select',
      url: `${baseUrl}/#/counter/select`,
      directUrl: `${baseUrl}/counter/select`,
      icon: 'desktop',
      recommendedDevice: 'Counter PC / Tablet'
    },
    {
      id: 'queueControl',
      name: 'Queue Control Console',
      description: 'Central supervisor control console for real-time queue overview & management',
      route: '/#/queue-control',
      url: `${baseUrl}/#/queue-control`,
      directUrl: `${baseUrl}/queue-control`,
      icon: 'sliders-h',
      recommendedDevice: 'Admin / Supervisor PC'
    }
  ];

  const localBaseUrl = `http://localhost:${port}`;
  const hasLan = Boolean(primaryIp) && primaryIp !== '127.0.0.1' && primaryIp !== 'localhost' && !String(primaryIp).startsWith('169.254.');

  res.json({
    success: true,
    hostname: netInfo.hostname || os.hostname() || 'SERVER-PC',
    primaryIp: primaryIp,
    serverIP: primaryIp,
    port: Number(port),
    instanceId: qmsDiscoveryInstanceId,
    branchKey: qmsBranchKey,
    discoveryPort: getDiscoveryPort(),
    discoveryEnabled: Boolean(qmsDiscoveryAdvertiser),
    baseUrl: baseUrl,
    lanBaseUrl: hasLan ? baseUrl : null,
    localBaseUrl: localBaseUrl,
    hasLan: hasLan,
    interfaces: netInfo.interfaces,
    ethernet: netInfo.ethernet || [],
    wifi: netInfo.wifi || [],
    fingerprint: netInfo.fingerprint || null,
    guidance: netInfo.guidance || [],
    allInterfaces: ipv4List,
    mixedNetworkSupport: {
      ethernetAndWifi: true,
      expressBind: String(process.env.HOST || '0.0.0.0'),
      udpDiscoveryPort: getDiscoveryPort(),
      udpCrossesVlans: false,
      manualConfigAlwaysSupported: true
    },
    screens: screens,
    timestamp: new Date().toISOString()
  });
});

// ─── Local PostgreSQL Database Health Endpoint ────────────────────────────────
app.get("/api/health/database", async (req, res) => {
  try {
    const report = await localPgPool.getHealthReport();
    const statusCode = report.connected ? 200 : 503;

    res.status(statusCode).json({
      provider: report.provider || 'local_postgresql',
      status: report.status || (report.connected ? 'CONNECTED' : 'DISCONNECTED'),
      connected: Boolean(report.connected),
      configured: Boolean(report.configured),
      initializing: Boolean(report.isInitializing),
      latencyMs: report.latencyMs !== undefined ? report.latencyMs : null,
      connectedAt: report.connectedAt || null,
      timestamp: report.timestamp || new Date().toISOString(),
      // Intentionally omitted: keys, passwords, connection strings, secrets
    });
  } catch (err) {
    res.status(500).json({
      provider: 'local_postgresql',
      status: 'ERROR',
      connected: false,
      error: 'Health check failed: ' + (err.message || err),
      timestamp: new Date().toISOString(),
    });
  }
});

// Routes
app.use("/api/tickets", require("./routes/tickets"));
app.use("/api/dispensers", require("./routes/dispensers"));
app.use("/api/counters", require("./routes/counters"));
app.use("/api/departments", require("./routes/departments"));
app.use("/api/displays", require("./routes/displays"));
app.use("/api/analytics", require("./routes/analytics"));
app.use("/api/activities", require("./routes/activities"));
app.use("/api/settings/head-office", require("./routes/headOffice"));
app.get('/api/maintenance-readiness', (req, res) => {
  const address = req.socket.remoteAddress;
  if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(address)) return res.sendStatus(403);
  res.status(pendingQueueReady ? 200 : 503).json({ ready: pendingQueueReady, feature: 'pending-clear-v1' });
});
app.use('/api/pending-queue', require('./routes/pendingQueue'));
// The legacy action deletes reporting history; reject it before the old router.
app.use(['/api/settings/reset-all-tickets', '/api/settings/reset-ticket-numbers', '/api/system/reset'], (req, res) => res.status(410).json({ error: 'Reset All Tickets is disabled. Use Clear Pending Tickets in the administrator header.' }));
app.use("/api/settings", require("./routes/settings"));
app.use("/api/system", require("./routes/system"));
app.use("/api/workstations", require("./routes/workstations"));
app.use("/api/ui-presence", require("./routes/uiPresence"));
// "Forgot username or password?" with the developer key (server PC only).
app.use("/api/auth/recovery", adminOperationLimiter, require("./routes/accountRecovery"));
app.use("/api/auth", require("./routes/auth"));
app.use("/api/backup", require("./routes/backup"));
app.use("/api/sync", require("./routes/sync"));
app.use("/api/media", require("./routes/media"));
app.use("/api/services", require("./routes/services"));
app.use("/api/feedback", require("./routes/feedback"));


// SPA Catch-all fallback for client-side React routes
app.get('*', (req, res, next) => {
  if (req.path.startsWith('/api') || req.path.startsWith('/uploads') || req.path.startsWith('/audio') || req.path.startsWith('/socket.io')) {
    return next();
  }
  const indexPath = path.join(frontendBuildPath, 'index.html');
  if (fs.existsSync(indexPath)) {
    return res.sendFile(indexPath);
  }
  return next();
});

// ✅ Extracted to dedicated service module: backend/services/printingService.js
const { PrintingSystem, resolveLogoDataUri, printJobTracker, JOB_STATES } = require("./services/printingService");
const {
  resolveDispenserPrintSettings,
  PRINT_MODES,
  listReceiptTemplates,
  createReceiptHtml,
  normalizeReceiptTemplate,
  normalizePaperWidth,
  DEFAULT_RECEIPT_CUSTOMIZATION,
  getDefaultReceiptCustomization,
  validateReceiptCustomization
} = require("./utils/receiptTemplates");
const printingSystem = new PrintingSystem({
  puppeteer,
  pdfToPrinter,
  getBrowserInstance: puppeteer ? getBrowserInstance : null,
  configuredPrinter: process.env.PRINTER_NAME || null,
  paperWidth: process.env.PAPER_WIDTH || '80mm',
});
app.set("printingSystem", printingSystem);

// Sync persistent printer settings from database once PostgreSQL is ready
const syncPrinterSettings = () => {
  dal.getSystemSettings().then((s) => {
    if (s) {
      if (s.printerName || s.printer_name) printingSystem.setConfiguredPrinter(s.printerName || s.printer_name);
      if (s.paperWidth || s.paper_width) printingSystem.setPaperWidth(s.paperWidth || s.paper_width);
    }
  }).catch(() => { });
};

// Head Office Connection Worker (Optional background monitoring)
const headOfficeWorker = require("./services/headOfficeWorker");
const syncHeadOfficeSettings = () => {
  headOfficeWorker.init(dal.pool, io).catch((err) => {
    console.warn('⚠️ HeadOfficeWorker init warning:', err.message);
  });
};

if (dbManager.isConnected()) {
  syncPrinterSettings();
  syncHeadOfficeSettings();
} else {
  dbManager.on('stateChange', (newState) => {
    if (newState === 'CONNECTED') {
      syncPrinterSettings();
      syncHeadOfficeSettings();
    }
  });
}

// ✅ Extracted to dedicated service module: backend/services/urduAudioGenerator.js
const { UrduAudioGenerator } = require("./services/urduAudioGenerator");
const audioGenerator = new UrduAudioGenerator(audioDir, ensureDirectoryExists);

// ✅ Extracted to dedicated service module: backend/services/voiceAnnouncementSystem.js
const {
  CentralizedVoiceAnnouncementSystem,
  createVoiceStatusHandler,
} = require("./services/voiceAnnouncementSystem");
const {
  createLanguageResolver,
  getEnglishAnnouncementMessage,
} = require("./utils/voiceLanguage");
const voiceLanguageResolver = createLanguageResolver(
  async () => {
    if (dal && typeof dal.getSystemSettings === "function") {
      return dal.getSystemSettings();
    }
    return null;
  },
  {
    ttlMs: process.env.NODE_ENV === "test" ? 100 : 5000,
    fallback: "ur",
  }
);

const centralizedVoiceSystem = new CentralizedVoiceAnnouncementSystem({
  audioGenerator,
  io,
  getUrduAnnouncementMessage,
  getEnglishAnnouncementMessage,
  resolveLanguage: () => voiceLanguageResolver.resolveFromSettings(),
});
app.set("voiceLanguageResolver", voiceLanguageResolver);

// ✅ Extracted to dedicated service module: backend/services/ultraFastQueueSystem.js
const { UltraFastQueueSystem } = require("./services/ultraFastQueueSystem");
const ultraFastQueueSystem = new UltraFastQueueSystem({
  dal,
  io,
  voiceSystem: centralizedVoiceSystem,
});

// ✅ FIXED: CENTRALIZED DATABASE SYSTEM (Local PostgreSQL)
class CentralizedDatabaseSystem {
  constructor() {
    this.isProcessing = false;
    this.processingDelay = 1000;
    this.audioDir = audioDir;
    this.ensureAudioDirectory();
  }

  ensureAudioDirectory() {
    ensureDirectoryExists(this.audioDir);
  }

  // ✅ STORE CALL REQUEST IN DATABASE
  async storeCallRequest(data) {
    if (!dbManager.isConnected()) {
      throw new Error("Database not connected");
    }

    try {
      const { ticket, counter, isRecall = false, source = "unknown" } = data;

      const isImmediate = data.immediate !== false;
      const newRequest = {
        ticket_id: ticket.id || ticket._id,
        ticket_number: ticket.ticketNumber || ticket.number,
        counter_id: counter.id || counter._id,
        counter_number: counter.counterNumber,
        department_id: ticket.department?.id || ticket.department?._id || ticket.departmentId,
        department_name: ticket.department?.name || "General",
        patient_name: ticket.patientName || "Applicant",
        priority: ticket.priority === "urgent" ? 100 : ticket.priority === "vip" ? 90 : 50,
        is_recall: isRecall,
        status: isImmediate ? "processing" : "pending",
        source: source,
        requested_at: new Date().toISOString(),
      };

      const { data: tempRequest, error } = await dal.client
        .from('temporary_call_requests')
        .insert([newRequest])
        .select()
        .single();

      if (error) {
        console.error("❌ Database error storing call request:", error);
        throw error;
      }

      console.log(
        `✅ CENTRALIZED: Call request stored in DB: ${ticket.ticketNumber} -> Counter ${counter.counterNumber}`
      );

      io.emit("new-call-request-available", {
        requestId: tempRequest.id,
        ticketNumber: ticket.ticketNumber,
        counterNumber: counter.counterNumber,
        isRecall: isRecall,
      });

      // Event-driven processing trigger only if not already being processed immediately
      if (!isImmediate) {
        setImmediate(() => {
          this.processPendingRequests().catch(err => console.error("Error in event-driven processing:", err));
        });
      }

      return tempRequest;
    } catch (error) {
      console.error("❌ Error storing call request in database:", error);
      throw error;
    }
  }

  // ✅ PROCESS PENDING REQUESTS (Guarded against overlapping executions)
  async processPendingRequests() {
    if (!dbManager.isConnected()) return;
    if (this.isProcessing) return;

    this.isProcessing = true;

    try {
      const { data: pendingRequests, error } = await dal.client
        .from('temporary_call_requests')
        .select('*, ticket:tickets(*), counter:counters(*)')
        .eq('status', 'pending')
        .order('requested_at', { ascending: true })
        .limit(10);

      if (error || !pendingRequests || pendingRequests.length === 0) return;

      console.log(
        `🔍 CENTRALIZED: Found ${pendingRequests.length} pending requests`
      );

      for (const request of pendingRequests) {
        try {
          await dal.client
            .from('temporary_call_requests')
            .update({
              status: "processing",
              processing_started_at: new Date().toISOString(),
              processed_by: `waiting_screen_${Math.random().toString(36).substr(2, 9)}`
            })
            .eq('id', request.id);

          console.log(
            `🎯 CENTRALIZED: Processing request: ${request.ticket_number} -> Counter ${request.counter_number}`
          );

          await centralizedVoiceSystem.playUrduAnnouncement(
            request.ticket_number,
            request.counter_number,
            request.is_recall,
            {
              departmentId: request.department_id || request.departmentId || request.ticket?.department_id,
              departmentName: request.department_name || request.ticket?.department?.name,
              counterId: request.counter_id || request.counterId || request.counter?.id,
              language: request.language || null
            }
          );

          if (!request.is_recall && request.ticket && request.counter) {
            await this.updateDatabaseAfterCall(request);
          }

          await dal.client
            .from('temporary_call_requests')
            .update({
              status: "completed",
              completed_at: new Date().toISOString()
            })
            .eq('id', request.id);

          console.log(
            `✅ CENTRALIZED: Request completed: ${request.ticket_number}`
          );

          await new Promise((resolve) =>
            setTimeout(resolve, this.processingDelay)
          );
        } catch (error) {
          console.error(`❌ Error processing request ${request.id}:`, error);
          await dal.client
            .from('temporary_call_requests')
            .update({
              status: "failed",
              error: error.message
            })
            .eq('id', request.id);
        }
      }
    } catch (error) {
      console.error("❌ Error in processPendingRequests:", error);
    } finally {
      this.isProcessing = false;
    }
  }

  // ✅ CRITICAL FIX: UPDATE DATABASE AFTER CALL
  async updateDatabaseAfterCall(request) {
    try {
      const now = new Date().toISOString();
      const ticketId = request.ticket_id || request.ticket?.id;
      const counterId = request.counter_id || request.counter?.id;

      await dal.client
        .from('tickets')
        .update({
          status: "called",
          assigned_counter_id: counterId,
          called_at: now
        })
        .eq('id', ticketId);

      await dal.client
        .from('counters')
        .update({
          current_ticket_id: ticketId,
          status: "busy",
          last_activity: now
        })
        .eq('id', counterId);

      const updatedTicket = await dal.getTicketById(ticketId);
      const updatedCounter = await dal.getCounterById(counterId);

      console.log(
        `✅ CENTRALIZED: Updated database for ${request.ticket_number}`
      );

      io.emit("ticket-status-updated", {
        ticket: updatedTicket,
        counter: updatedCounter,
        isFirstCall: true,
        immediate: true,
        source: "centralized_system",
      });

      io.to(`counter-${counterId}`).emit("counter-immediate-update", {
        counter: updatedCounter,
        activeTicket: updatedTicket,
        timestamp: new Date().toISOString(),
        source: "centralized_system",
      });

      io.emit("active-ticket-updated", {
        ticket: updatedTicket,
        counter: updatedCounter,
        action: "called",
        source: "centralized_system",
      });
    } catch (error) {
      console.error("❌ Error updating database after call:", error);
      throw error;
    }
  }

  // ✅ GET SYSTEM STATUS
  async getSystemStatus() {
    if (!dbManager.isConnected()) {
      return { pending: 0, processing: 0, completed: 0, failed: 0, total: 0, isProcessing: false, dbConnected: false };
    }

    try {
      const [
        { count: pendingCount },
        { count: processingCount },
        { count: completedCount },
        { count: failedCount }
      ] = await Promise.all([
        dal.client.from('temporary_call_requests').select('*', { count: 'exact', head: true }).eq('status', 'pending'),
        dal.client.from('temporary_call_requests').select('*', { count: 'exact', head: true }).eq('status', 'processing'),
        dal.client.from('temporary_call_requests').select('*', { count: 'exact', head: true }).eq('status', 'completed'),
        dal.client.from('temporary_call_requests').select('*', { count: 'exact', head: true }).eq('status', 'failed')
      ]);

      const pending = pendingCount || 0;
      const processing = processingCount || 0;
      const completed = completedCount || 0;
      const failed = failedCount || 0;

      return {
        pending,
        processing,
        completed,
        failed,
        total: pending + processing + completed + failed,
        isProcessing: this.isProcessing,
        dbConnected: true,
      };
    } catch (e) {
      return { pending: 0, processing: 0, completed: 0, failed: 0, total: 0, isProcessing: false, dbConnected: false };
    }
  }

  // ✅ CLEANUP OLD REQUESTS
  async cleanupOldRequests() {
    if (!dbManager.isConnected() || this.isCleaningUp) return 0;
    this.isCleaningUp = true;
    try {
      const twentyFourHoursAgo = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
      const { data, error } = await dal.client
        .from('temporary_call_requests')
        .delete()
        .lt('created_at', twentyFourHoursAgo)
        .select();

      const count = data?.length || 0;
      console.log(`🧹 Cleaned up ${count} old requests`);
      return count;
    } catch (error) {
      console.error("❌ Error cleaning up old requests:", error);
      return 0;
    } finally {
      this.isCleaningUp = false;
    }
  }
}

// Initialize centralized system
const centralizedSystem = new CentralizedDatabaseSystem();

// Initial check on boot
setImmediate(() => {
  centralizedSystem.processPendingRequests().catch(() => { });
});

// Periodic safety background fallback check (every 30s instead of constant 3s polling)
setInterval(() => {
  centralizedSystem.processPendingRequests().catch(() => { });
}, 30000);

// Cleanup every hour (guarded inside method)
setInterval(() => {
  centralizedSystem.cleanupOldRequests().catch(() => { });
}, 60 * 60 * 1000);

// ==================== ROUTES ====================

// ✅ CENTRALIZED SYSTEM STATUS ENDPOINT
app.get("/api/centralized/status", async (req, res) => {
  try {
    const status = await centralizedSystem.getSystemStatus();
    res.json({
      success: true,
      ...status,
      system: "centralized_database_system",
      features: [
        "multi_pc_support",
        "database_storage",
        "auto_processing",
        "voice_generation",
        "real_time_broadcast",
      ],
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// ✅ CENTRALIZED: MANUAL PROCESSING TRIGGER
app.post("/api/centralized/process-requests", async (req, res) => {
  try {
    console.log("🔄 Manual processing triggered via API");
    await centralizedSystem.processPendingRequests();
    const status = await centralizedSystem.getSystemStatus();

    res.json({
      success: true,
      message: "Manual processing completed",
      ...status,
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// ✅ CENTRALIZED: CLEANUP REQUESTS
app.delete("/api/centralized/cleanup", async (req, res) => {
  try {
    const cleaned = await centralizedSystem.cleanupOldRequests();
    res.json({
      success: true,
      message: `Cleaned ${cleaned} old requests`,
      cleaned,
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// Note: All /api/auth routes are handled by routes/auth.js using local DAL
const { authenticateToken, requireAdmin } = require("./middleware/auth");

// ✅ PRINTER DISCOVERY & ENUMERATION ENDPOINT (ADMIN PROTECTED)
app.get("/api/printers", authenticateToken, requireAdmin, async (req, res) => {
  try {
    const printerInfo = await printingSystem.getPrinters();
    res.json({
      success: true,
      ...printerInfo
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// ✅ ADMIN PRINTER CAPABILITY CONFIRMATION ENDPOINT (PERSISTS ADMIN CHOICE)
app.post("/api/printers/confirm", authenticateToken, requireAdmin, async (req, res) => {
  try {
    const { printerName, confirmed = true } = req.body;
    if (!printerName || typeof printerName !== 'string') {
      return res.status(400).json({ success: false, error: "Missing printerName in request" });
    }
    printingSystem.confirmPrinter(printerName.trim(), Boolean(confirmed));
    res.json({
      success: true,
      printerName: printerName.trim(),
      confirmed: Boolean(confirmed),
      message: `Printer "${printerName.trim()}" confirmation persisted: ${Boolean(confirmed)}`
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// ✅ BRAND-INDEPENDENT SILENT TICKET PRINT ENDPOINT (STRICT AUTHORIZATION & AUTHORITATIVE SERVER RECORDS)
app.post("/api/print-ticket", printOperationLimiter, async (req, res) => {
  try {
    const {
      ticketId,
      printToken,
      printerName,
      paperWidth,
      receiptTemplate,
      printRequestId,
      isReprint = false
    } = req.body;

    if (!ticketId || typeof ticketId !== 'string' || ticketId.trim().length === 0 || ticketId.length > 64) {
      return res.status(400).json({
        success: false,
        submitted: false,
        error: "Missing or invalid ticketId in print request",
        code: "INVALID_TICKET_ID"
      });
    }

    const cleanTicketId = ticketId.trim();

    // 1. Authenticate & Authorize Print Request
    // Must have either:
    // A) Valid user JWT in Authorization header (Admin, Staff, or Dispenser)
    // B) Valid scoped printToken tied strictly to cleanTicketId
    let isAuthorized = false;
    let authUser = null;
    let tokenDispenserId = null;
    let tokenTrackingUrl = null;

    const authHeader = req.headers['authorization'] || req.headers['Authorization'];
    const bearerToken = authHeader ? authHeader.replace(/^Bearer\s+/i, '').trim() : null;
    const tokenToVerify = bearerToken || (typeof printToken === 'string' ? printToken.trim() : null);

    // Always inspect scoped printToken if provided so QR trackingUrl is preserved even when Authorization header is also sent
    if (typeof printToken === 'string' && printToken.trim()) {
      try {
        const decodedPrint = jwt.verify(printToken.trim(), getJwtSecret(), { algorithms: ['HS256'] });
        if (decodedPrint?.purpose === 'ticket_print' && String(decodedPrint.ticketId) === String(cleanTicketId)) {
          if (typeof decodedPrint.trackingUrl === 'string' && /^https:\/\//i.test(decodedPrint.trackingUrl.trim())) {
            tokenTrackingUrl = decodedPrint.trackingUrl.trim();
          }
        }
      } catch (_) { }
    }

    if (tokenToVerify) {
      try {
        const decoded = require('jsonwebtoken').verify(
          tokenToVerify,
          getJwtSecret(),
          { algorithms: ['HS256'] }
        );

        if (decoded) {
          if (decoded.role === 'admin' || decoded.role === 'staff') {
            isAuthorized = true;
            authUser = decoded;
          } else if (decoded.role === 'dispenser') {
            isAuthorized = true;
            authUser = decoded;
            tokenDispenserId = decoded.dispenserId || null;
          } else if (decoded.purpose === 'ticket_print') {
            // Scoped print token: must match this exact ticketId
            if (String(decoded.ticketId) === String(cleanTicketId)) {
              isAuthorized = true;
              tokenDispenserId = decoded.dispenserId || null;
            } else {
              return res.status(403).json({
                success: false,
                submitted: false,
                error: "Print token does not match requested ticket ID",
                code: "PRINT_TOKEN_MISMATCH"
              });
            }
          }
        }
      } catch (tokenErr) {
        console.warn("Print token verification failed:", tokenErr.message);
      }
    }

    if (!isAuthorized) {
      return res.status(401).json({
        success: false,
        submitted: false,
        error: "Unauthorized: Valid dispenser authentication or ticket print token required",
        code: "UNAUTHORIZED_PRINT"
      });
    }

    // 2. Resolve Ticket by Immutable Ticket ID from Authoritative Database Records
    const ticket = await dal.getTicketById(cleanTicketId);
    if (!ticket) {
      return res.status(404).json({
        success: false,
        submitted: false,
        error: `Ticket with ID "${cleanTicketId}" not found in queue system`,
        code: "TICKET_NOT_FOUND"
      });
    }

    // Device binding: dispenser sessions and scoped print tokens may only print for their own kiosk
    const ticketDispId = ticket.dispenser_id || ticket.dispenserId || null;
    if (ticketDispId && (authUser?.role === 'dispenser' || tokenDispenserId)) {
      const candidates = [
        authUser?.dispenserId,
        authUser?.dispenserCode,
        tokenDispenserId
      ].filter(Boolean).map((v) => String(v).toLowerCase());
      const ticketKeys = [String(ticketDispId).toLowerCase()];
      const matches = candidates.some((c) => ticketKeys.includes(c));
      if (!matches) {
        return res.status(403).json({
          success: false,
          submitted: false,
          error: "Dispenser not authorized to print tickets from another dispenser",
          code: "DISPENSER_MISMATCH"
        });
      }
    }

    // 3. Load Authoritative Receipt Data from Server Records
    const authoritativeTicketNumber = ticket.ticket_number || ticket.ticketNumber;
    const departmentObj = ticket.department || (ticket.department_id ? await dal.getDepartmentById(ticket.department_id) : null);
    const authoritativeDeptName = departmentObj?.name || 'General';
    const authoritativeDeptCode = departmentObj?.prefix || 'GEN';

    // Load branding from system_settings (reused below for receipt customization — avoid duplicate query)
    let authoritativeHospitalName = 'Queue Management System';
    let authoritativeCity = '';
    let authoritativeTagline = '';
    let authoritativeContact = '';
    let authoritativeAddress = '';
    let authoritativeLogo = '';
    let branchTimezone = 'Asia/Karachi';
    let cachedSystemSettings = null;
    try {
      const settings = await dal.getSystemSettings();
      cachedSystemSettings = settings || null;
      if (settings?.hospital_name || settings?.hospitalName) authoritativeHospitalName = settings.hospital_name || settings.hospitalName;
      if (settings?.city) authoritativeCity = settings.city;
      if (settings?.hospitalTagline || settings?.hospital_tagline) {
        authoritativeTagline = settings.hospitalTagline || settings.hospital_tagline;
      }
      if (settings?.hospitalContact || settings?.phone) {
        authoritativeContact = settings.hospitalContact || settings.phone;
      }
      if (settings?.address) authoritativeAddress = settings.address;
      if (settings?.hospitalLogo || settings?.hospital_logo) {
        authoritativeLogo = settings.hospitalLogo || settings.hospital_logo;
      }
      if (settings?.timezone) branchTimezone = settings.timezone;
      if (!authoritativeCity && authoritativeAddress) authoritativeCity = authoritativeAddress;
    } catch (_) { }

    // Authoritative timestamps (branch timezone when available)
    const rawTimestamp = ticket.generated_at || ticket.created_at || new Date().toISOString();
    const dateObj = new Date(rawTimestamp);
    let authoritativeDate;
    let authoritativeTime;
    try {
      authoritativeDate = dateObj.toLocaleDateString('en-GB', {
        day: '2-digit', month: 'short', year: 'numeric', timeZone: branchTimezone
      });
      authoritativeTime = dateObj.toLocaleTimeString('en-GB', {
        hour: '2-digit', minute: '2-digit', hour12: true, timeZone: branchTimezone
      });
    } catch (_) {
      authoritativeDate = dateObj.toLocaleDateString('en-PK', { day: '2-digit', month: 'short', year: 'numeric' });
      authoritativeTime = dateObj.toLocaleTimeString('en-PK', { hour: '2-digit', minute: '2-digit', hour12: true });
    }

    // 4. Resolve per-dispenser print mode — never silently redirect local kiosk jobs to server
    const safePaperWidth = normalizePaperWidth(paperWidth);
    const safeTemplate = normalizeReceiptTemplate(receiptTemplate);

    let safePrinterName = undefined;
    if (typeof printerName === 'string' && printerName.trim().length > 0) {
      const cleanPrinter = printerName.trim();
      if (!/^[\w\s\-\.\(\)\\\/:]+$/i.test(cleanPrinter) || cleanPrinter.length > 128) {
        return res.status(400).json({
          success: false,
          submitted: false,
          error: "Invalid printer name format"
        });
      }
      safePrinterName = cleanPrinter;
    }

    const dispenserId = ticket.dispenser_id || ticket.dispenserId || tokenDispenserId;
    let permittedPrinter = process.env.PRINTER_NAME || undefined;
    let dispenserPrint = resolveDispenserPrintSettings({});
    let resolvedDispenserId = dispenserId || null;

    if (dispenserId) {
      try {
        let dispenser = null;
        if (typeof dal.getDispenserById === 'function') {
          dispenser = await dal.getDispenserById(dispenserId);
        }
        if (!dispenser && typeof dal.getDispenserByCode === 'function') {
          dispenser = await dal.getDispenserByCode(dispenserId);
        }
        if (dispenser) {
          resolvedDispenserId = dispenser.id || dispenser._id || dispenser.dispenserId || dispenserId;
          if (dispenser.enabled === false) {
            return res.status(403).json({
              success: false,
              submitted: false,
              error: "Associated ticket dispenser is disabled by administrator",
              code: "DISPENSER_DISABLED"
            });
          }
          dispenserPrint = resolveDispenserPrintSettings(dispenser.settings || {});
          if (dispenserPrint.printerName) {
            permittedPrinter = dispenserPrint.printerName;
          }
        }
      } catch (dispErr) {
        console.warn("Dispenser lookup notice:", dispErr.message);
      }
    }

    // Enforce explicit print mode: server endpoint only serves server_printer
    if (dispenserPrint.printMode === PRINT_MODES.ELECTRON_LOCAL) {
      return res.status(422).json({
        success: false,
        submitted: false,
        error: "This dispenser is configured for Electron local printing. Refusing to print on the server printer.",
        code: "PRINT_MODE_ELECTRON_LOCAL",
        printMode: PRINT_MODES.ELECTRON_LOCAL
      });
    }
    if (dispenserPrint.printMode === PRINT_MODES.BROWSER_BRIDGE) {
      return res.status(422).json({
        success: false,
        submitted: false,
        error: "This dispenser is configured for browser print bridge (QZ Tray). Refusing to print on the server printer.",
        code: "PRINT_MODE_BROWSER_BRIDGE",
        printMode: PRINT_MODES.BROWSER_BRIDGE
      });
    }

    // Prefer dispenser-saved paper/template when client omitted them
    const effectivePaperWidth = paperWidth
      ? safePaperWidth
      : normalizePaperWidth(dispenserPrint.paperWidth);
    const effectiveTemplate = receiptTemplate
      ? safeTemplate
      : normalizeReceiptTemplate(dispenserPrint.receiptTemplate);

    // If caller specified a printerName, ensure it matches permitted target (unless admin)
    if (safePrinterName && permittedPrinter && authUser?.role !== 'admin') {
      if (safePrinterName.toLowerCase() !== permittedPrinter.toLowerCase()) {
        return res.status(403).json({
          success: false,
          submitted: false,
          error: `Target printer "${safePrinterName}" is not permitted. Configured printer is "${permittedPrinter}".`,
          code: "DISALLOWED_PRINTER"
        });
      }
    }

    const targetPrinter = safePrinterName || permittedPrinter;
    const logoDataUri = resolveLogoDataUri(authoritativeLogo);

    console.log(`🖨️ [AUTHORIZED PRINT] Ticket: ${authoritativeTicketNumber} (ID: ${cleanTicketId})${isReprint ? ' (REPRINT)' : ''} | Mode: server_printer | Target: ${targetPrinter || 'Auto-Detect'}`);

    // 5. Check for prior uncertain jobs on this ticket before submitting a reprint.
    // Reconciliation must use actual evidence or an explicit operator decision.
    // Automatically marking an uncertain job failed before retrying can produce duplicate receipts.
    if (isReprint) {
      try {
        const priorJobs = printJobTracker.getJobsForTicket(cleanTicketId);
        const uncertainJob = priorJobs.find(pj => pj.status === JOB_STATES.UNCERTAIN);
        if (uncertainJob) {
          const operatorDecision = req.body.operatorDecision || req.body.reconciliationDecision;
          if (!operatorDecision) {
            return res.status(409).json({
              success: false,
              submitted: false,
              code: "UNCERTAIN_JOB_REQUIRES_RECONCILIATION",
              jobId: uncertainJob.jobId,
              ticketNumber: authoritativeTicketNumber,
              error: "Prior print job for this ticket is in an uncertain state. To prevent duplicate receipts, an explicit operator verification is required confirming whether physical paper was printed."
            });
          }

          // Explicit decision provided: reconcile prior uncertain job
          const operatorActor = req.body.operatorActor || (req.user ? { id: req.user.id, username: req.user.username, role: req.user.role } : null);
          printJobTracker.reconcileJob(uncertainJob.jobId, {
            status: JOB_STATES.RECONCILED,
            operatorDecision,
            operatorActor,
            operatorNotes: req.body.operatorNotes || null,
            statusNote: `Reconciled via explicit operator decision: ${operatorDecision}${operatorActor?.username ? ` (by ${operatorActor.username})` : ''}`
          });
        }
      } catch (_) { }
    }

    let systemCustomization = null;
    try {
      const sysSettings = cachedSystemSettings || await dal.getSystemSettings();
      const rawSysDisp = sysSettings?.dispenser_settings || sysSettings?.dispenserSettings || {};
      systemCustomization = rawSysDisp.receiptCustomization || null;
      if (!dispenserId && rawSysDisp) {
        dispenserPrint = resolveDispenserPrintSettings(rawSysDisp);
      }
    } catch (_) { }

    // 6. Submit to Printing System with Authoritative Data
    const printResult = await printingSystem.printTicketDirectly({
      ticketId: cleanTicketId,
      printRequestId: typeof printRequestId === 'string' ? printRequestId.trim() : undefined,
      dispenserId: resolvedDispenserId,
      ticketNumber: authoritativeTicketNumber,
      departmentName: authoritativeDeptName,
      hospitalName: authoritativeHospitalName,
      city: authoritativeCity,
      address: authoritativeAddress,
      hospitalTagline: authoritativeTagline,
      hospitalContact: authoritativeContact,
      phone: authoritativeContact,
      hospitalLogo: authoritativeLogo,
      logoDataUri,
      date: authoritativeDate,
      time: authoritativeTime,
      departmentCode: authoritativeDeptCode,
      printerName: targetPrinter,
      paperWidth: effectivePaperWidth,
      receiptTemplate: effectiveTemplate,
      customization: dispenserPrint.receiptCustomization || systemCustomization || undefined,
      trackingUrl: tokenTrackingUrl || (typeof req.body?.trackingUrl === 'string' && /^https:\/\//i.test(req.body.trackingUrl.trim()) ? req.body.trackingUrl.trim() : undefined),
      isReprint
    });

    if (printResult.success && printResult.submitted) {
      res.json({
        success: true,
        submitted: true,
        isUncertain: false,
        duplicate: Boolean(printResult.duplicate),
        jobId: printResult.jobId || null,
        status: printResult.status || 'submitted',
        message: printResult.message || `Ticket ${authoritativeTicketNumber} submitted to printer "${printResult.printerName}"`,
        statusNote: printResult.statusNote || "Submitted to printer spooler. Confirmed physical paper delivery requires hardware sensors.",
        physicalOutputConfirmed: false,
        printerName: printResult.printerName,
        method: printResult.method,
        paperWidth: printResult.paperWidth,
        receiptTemplate: effectiveTemplate,
        printMode: PRINT_MODES.SERVER_PRINTER,
        timings: printResult.timings,
        isReprint
      });
    } else {
      const isUncertain = Boolean(printResult.isUncertain);
      const statusCode = printResult.duplicate && printResult.status === 'submitted' ? 200 : 422;
      res.status(statusCode).json({
        success: false,
        submitted: Boolean(printResult.submitted),
        duplicate: Boolean(printResult.duplicate),
        isUncertain,
        jobId: printResult.jobId || null,
        status: isUncertain ? 'uncertain' : (printResult.status || 'failed'),
        physicalOutputConfirmed: false,
        error: printResult.error || (isUncertain ? "Print outcome uncertain" : "Print submission failed"),
        code: printResult.code || (isUncertain ? "PRINT_UNCERTAIN" : "PRINT_FAILED"),
        printerName: printResult.printerName,
        printMode: PRINT_MODES.SERVER_PRINTER,
        isReprint
      });
    }
  } catch (error) {
    console.error("❌ Print endpoint error:", error);
    res.status(500).json({
      success: false,
      submitted: false,
      error: error.message || "Internal printing server error",
      code: "SERVER_PRINT_ERROR"
    });
  }
});

// ✅ DEDICATED HARDWARE TEST PRINT ENDPOINT (ADMIN PROTECTED, NON-APPLICANT DATA)
app.post("/api/print-test", authenticateToken, requireAdmin, async (req, res) => {
  try {
    const { printerName, paperWidth = '80mm', receiptTemplate = 'standard' } = req.body;
    console.log(`🖨️ [TEST PRINT REQUEST] Target Printer: ${printerName || 'Auto-Detect'} | Layout: ${paperWidth} | Template: ${receiptTemplate}`);

    // Input validation: paperWidth
    const safePaperWidth = normalizePaperWidth(paperWidth);
    const safeTemplate = normalizeReceiptTemplate(receiptTemplate);

    // Input validation: printerName
    let safePrinterName = undefined;
    if (typeof printerName === 'string' && printerName.trim().length > 0) {
      const cleanPrinter = printerName.trim();
      if (!/^[\w\s\-\.\(\)\\\/:]+$/i.test(cleanPrinter) || cleanPrinter.length > 128) {
        return res.status(400).json({
          success: false,
          submitted: false,
          error: "Invalid printer name format"
        });
      }
      safePrinterName = cleanPrinter;
    }

    let effectiveCust = null;
    try {
      const s = await dal.getSystemSettings();
      if (s?.hospital_name || s?.hospitalName) fallbackHospital = s.hospital_name || s.hospitalName;
      if (s?.city) fallbackCity = s.city;
      if (s?.address && !fallbackCity) fallbackCity = s.address;
      if (s?.hospitalTagline || s?.hospital_tagline) fallbackTagline = s.hospitalTagline || s.hospital_tagline;
      if (s?.hospitalContact || s?.phone) fallbackContact = s.hospitalContact || s.phone;

      const rawDispenser = s?.dispenser_settings || s?.dispenserSettings || {};
      const storedCust = rawDispenser.receiptCustomization || null;
      if (req.body.customization || storedCust) {
        effectiveCust = validateReceiptCustomization({
          ...(storedCust || {}),
          ...(req.body.customization || {}),
          ...(req.body.paperWidth ? { paperWidth: safePaperWidth } : {}),
          ...(req.body.receiptTemplate ? { template: safeTemplate } : {})
        });
      }
    } catch (_) { }

    const testTicketData = {
      ticketNumber: "TEST-001",
      departmentName: "TEST RECEIPT",
      departmentCode: "TST",
      hospitalName: effectiveCust?.orgName || fallbackHospital,
      city: fallbackCity,
      hospitalTagline: effectiveCust?.customHeader || fallbackTagline,
      hospitalContact: fallbackContact,
      phone: fallbackContact,
      date: new Date().toLocaleDateString("en-PK", { day: "2-digit", month: "short", year: "numeric" }),
      time: new Date().toLocaleTimeString("en-PK", { hour: "2-digit", minute: "2-digit", hour12: true }),
      printerName: safePrinterName,
      paperWidth: effectiveCust ? effectiveCust.paperWidth : safePaperWidth,
      receiptTemplate: effectiveCust ? effectiveCust.template : safeTemplate,
      customization: effectiveCust || undefined,
      isTestPrint: true
    };

    const result = await printingSystem.printTicketDirectly(testTicketData);

    if (result.success) {
      res.json({
        success: true,
        submitted: true,
        message: `Test receipt submitted to Windows spooler on "${result.printerName}"`,
        printerName: result.printerName,
        paperWidth: result.paperWidth,
        timings: result.timings
      });
    } else {
      res.status(422).json({
        success: false,
        submitted: false,
        error: result.error || "Test print failed",
        code: result.code || "TEST_PRINT_FAILED"
      });
    }
  } catch (error) {
    console.error("❌ Test print error:", error);
    res.status(500).json({
      success: false,
      submitted: false,
      error: error.message || "Failed to execute test print"
    });
  }
});

// ✅ BROWSER QUEUE RESET ENDPOINT (ADMIN PROTECTED)
app.post("/api/reset-print-queue", authenticateToken, requireAdmin, async (req, res) => {
  try {
    const result = await printingSystem.resetBrowserQueue();
    res.json({
      success: true,
      message: "Browser print queue reset successfully",
      ...result,
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// ✅ PRINT SYSTEM STATUS
app.get("/api/printing-status", (req, res) => {
  try {
    const status = printingSystem.getStatus();

    res.json({
      success: true,
      ...status,
      system: "ultra_fast_print_system",
      browserQueueProtection: true,
      autoReset: true,
      maxConsecutivePrints: 50,
      cooldown: "300ms",
      memoryProtection: true,
      hardwareChecks: {
        physicalDetection: "NOT_TESTED",
        paperOutput: "NOT_TESTED",
        cutting: "NOT_TESTED",
        speedTargetMs: "NOT_TESTED"
      }
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// ✅ PRINT JOB STATUS & RECONCILIATION ENDPOINTS
app.get("/api/print-jobs/:jobId/status", async (req, res) => {
  try {
    const job = printJobTracker.getJob(req.params.jobId);
    if (!job) {
      return res.status(404).json({ success: false, error: "Print job not found", code: "JOB_NOT_FOUND" });
    }
    res.json({ success: true, job });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post("/api/print-jobs", async (req, res) => {
  try {
    const {
      ticketId,
      ticketNumber,
      printRequestId,
      isReprint,
      printMode,
      printerName,
      dispenserId,
      status,
      statusNote,
      error,
      code,
      uniqueDocId,
      spoolerEvidence
    } = req.body || {};

    let authUser = req.user;
    if (!authUser) {
      const authHeader = req.headers['authorization'] || req.headers['Authorization'];
      const bearerToken = authHeader ? authHeader.replace(/^Bearer\s+/i, '').trim() : null;
      const token = bearerToken || (req.body && req.body.token ? String(req.body.token).trim() : null);
      if (token) {
        try {
          authUser = jwt.verify(
            token,
            getJwtSecret(),
            { algorithms: ['HS256'] }
          );
        } catch (_) { }
      }
    }

    let resolvedDispenserId = dispenserId || null;
    if (authUser && authUser.role === 'dispenser') {
      resolvedDispenserId = authUser.dispenserId || authUser.id || resolvedDispenserId;
    }

    const { job, duplicate } = printJobTracker.beginJob({
      ticketId,
      ticketNumber,
      printRequestId,
      isReprint: Boolean(isReprint),
      printMode: printMode || 'electron_local',
      printerName: printerName || null,
      dispenserId: resolvedDispenserId
    });

    if (duplicate) {
      if (job.status === JOB_STATES.UNCERTAIN) {
        return res.status(409).json({
          success: false,
          duplicate: true,
          status: JOB_STATES.UNCERTAIN,
          code: 'UNCERTAIN_JOB_REQUIRES_RECONCILIATION',
          error: 'Previous print submission was interrupted during restart/crash. Operator must verify printer tray and reconcile before retrying or reprinting.',
          job
        });
      }
      return res.json({
        success: job.status === JOB_STATES.SUBMITTED,
        duplicate: true,
        job,
        status: job.status
      });
    }

    if (status && status !== JOB_STATES.QUEUED) {
      printJobTracker.updateJob(job.jobId, {
        status,
        statusNote: statusNote || undefined,
        error: error || undefined,
        code: code || undefined,
        uniqueDocId: uniqueDocId || undefined,
        spoolerEvidence: spoolerEvidence || undefined,
        physicalOutputConfirmed: false
      });
    }

    res.json({
      success: true,
      duplicate: false,
      job: printJobTracker.getJob(job.jobId)
    });
  } catch (err) {
    if (err.message && err.message.includes('PERSISTENCE_FAILED')) {
      return res.status(503).json({
        success: false,
        code: 'PERSISTENCE_FAILED',
        error: 'Storage persistence failed: refusing print submission to prevent duplicate receipts.'
      });
    }
    res.status(500).json({ success: false, error: err.message });
  }
});

async function verifyActiveUserJwt(rawToken) {
  if (!rawToken || rawToken === 'null' || rawToken === 'undefined') return null;
  try {
    const decoded = jwt.verify(String(rawToken).trim(), getJwtSecret(), { algorithms: ['HS256'] });
    if (!decoded || !decoded.userId) return null;
    const user = await dal.getUserById(decoded.userId, { skipCache: true });
    if (!user || user.isActive === false || user.is_active === false || user.isDeleted === true || user.is_deleted === true) {
      return null;
    }
    if (decoded.familyId && dal && typeof dal.isFamilyRevoked === 'function') {
      if (await dal.isFamilyRevoked(decoded.familyId)) return null;
    }
    const currentTokenVersion = (typeof user.token_version === 'number')
      ? user.token_version
      : ((user.permissions && typeof user.permissions.token_version === 'number') ? user.permissions.token_version : 1);
    const tokenValidAfter = user.token_valid_after || user.permissions?.token_valid_after || 0;
    if (decoded.tokenVersion !== undefined) {
      if (decoded.tokenVersion !== currentTokenVersion) return null;
    } else if (currentTokenVersion > 1 || (tokenValidAfter && (!decoded.iat || decoded.iat < tokenValidAfter))) {
      return null;
    }
    if (user.lockUntil && new Date(user.lockUntil).getTime() > Date.now()) return null;
    const sessionExpiry = user.sessionExpiry || user.session_expiry;
    if (sessionExpiry && new Date(sessionExpiry).getTime() <= Date.now()) return null;
    delete user.password;
    return { user, decoded };
  } catch (_) {
    return null;
  }
}

// ✅ EXPLICIT PRINT RESERVATION (Must persist before invoking device printing)
app.post("/api/print-jobs/reserve", printOperationLimiter, async (req, res) => {
  try {
    const {
      ticketId,
      ticketNumber,
      printRequestId,
      isReprint,
      printMode,
      printerName,
      dispenserId,
      uniqueDocId,
      printToken
    } = req.body || {};

    let authUser = req.user || null;
    let tokenDispenserId = null;
    if (!authUser) {
      const authHeader = req.headers['authorization'] || req.headers['Authorization'];
      const bearerToken = authHeader ? authHeader.replace(/^Bearer\s+/i, '').trim() : null;
      const candidate = bearerToken || (req.body && req.body.token ? String(req.body.token).trim() : null);
      if (candidate) {
        const verified = await verifyActiveUserJwt(candidate);
        if (verified) authUser = verified.user;
      }
      if (!authUser && typeof printToken === 'string' && printToken.trim()) {
        try {
          const decodedPrint = jwt.verify(printToken.trim(), getJwtSecret(), { algorithms: ['HS256'] });
          if (decodedPrint?.purpose === 'ticket_print' && (!ticketId || String(decodedPrint.ticketId) === String(ticketId))) {
            authUser = { role: 'dispenser', id: decodedPrint.dispenserId || 'ticket_print_token', dispenserId: decodedPrint.dispenserId || null };
            tokenDispenserId = decodedPrint.dispenserId || null;
          }
        } catch (_) { }
      }
    }

    if (!authUser) {
      return res.status(401).json({
        success: false,
        code: 'AUTH_REQUIRED',
        error: 'Authentication required to reserve a print job.'
      });
    }

    let resolvedDispenserId = tokenDispenserId || dispenserId || null;
    if (authUser && authUser.role === 'dispenser') {
      resolvedDispenserId = authUser.dispenserId || authUser.dispenser_id || authUser.id || resolvedDispenserId;
    }

    const { job, duplicate } = printJobTracker.beginJob({
      ticketId,
      ticketNumber,
      printRequestId,
      isReprint: Boolean(isReprint),
      printMode: printMode || 'electron_local',
      printerName: printerName || null,
      dispenserId: resolvedDispenserId
    });

    if (uniqueDocId && job) {
      job.uniqueDocId = uniqueDocId;
    }

    if (duplicate) {
      if (job.status === JOB_STATES.UNCERTAIN) {
        return res.status(409).json({
          success: false,
          duplicate: true,
          status: JOB_STATES.UNCERTAIN,
          code: 'UNCERTAIN_JOB_REQUIRES_RECONCILIATION',
          error: 'Previous print submission was interrupted during restart/crash. Operator must verify printer tray and reconcile before retrying or reprinting.',
          job
        });
      }
      return res.json({
        success: job.status === JOB_STATES.SUBMITTED,
        duplicate: true,
        job,
        status: job.status
      });
    }

    res.json({
      success: true,
      duplicate: false,
      job
    });
  } catch (err) {
    if (err.message && err.message.includes('PERSISTENCE_FAILED')) {
      return res.status(503).json({
        success: false,
        code: 'PERSISTENCE_FAILED',
        error: 'Storage persistence failed: refusing print reservation to prevent duplicate receipts.'
      });
    }
    res.status(500).json({ success: false, error: err.message });
  }
});

// ✅ COMPLETE RECORDING (Records device outcome after reservation)
app.post("/api/print-jobs/:jobId/complete", printOperationLimiter, async (req, res) => {
  try {
    const { jobId } = req.params;
    const {
      status,
      printerName,
      uniqueDocId,
      statusNote,
      error,
      code,
      spoolerEvidence
    } = req.body || {};

    const job = printJobTracker.getJob(jobId);
    if (!job) {
      return res.status(404).json({ success: false, error: "Print job not found", code: "JOB_NOT_FOUND" });
    }

    const authResult = await resolveAuthenticatedPrintActor(req, job.dispenserId, job.ticketId);
    if (authResult.error) {
      return res.status(authResult.statusCode).json({
        success: false,
        code: authResult.code,
        error: authResult.error
      });
    }

    const updated = printJobTracker.updateJob(jobId, {
      status: status || JOB_STATES.SUBMITTED,
      printerName: printerName || job.printerName,
      uniqueDocId: uniqueDocId || job.uniqueDocId,
      statusNote: statusNote || (status === JOB_STATES.SUBMITTED ? 'Submitted to local printer.' : 'Print failed or uncertain.'),
      error: error || null,
      code: code || null,
      spoolerEvidence: spoolerEvidence || undefined,
      physicalOutputConfirmed: false
    });

    res.json({
      success: true,
      job: updated
    });
  } catch (err) {
    if (err.message && err.message.includes('PERSISTENCE_FAILED')) {
      return res.status(503).json({
        success: false,
        code: 'PERSISTENCE_FAILED',
        error: 'Storage persistence failed: refusing completion update.'
      });
    }
    res.status(500).json({ success: false, error: err.message });
  }
});

async function resolveAuthenticatedPrintActor(req, targetDispenserId, expectedTicketId = null) {
  let authUser = req.user || null;
  if (!authUser) {
    const authHeader = req.headers['authorization'] || req.headers['Authorization'];
    const bearerToken = authHeader ? authHeader.replace(/^Bearer\s+/i, '').trim() : null;
    const token = bearerToken || (req.body && req.body.token ? String(req.body.token).trim() : null);
    if (token) {
      const verified = await verifyActiveUserJwt(token);
      if (verified) {
        authUser = verified.user;
      } else {
        // Allow scoped single-ticket printToken if no user session token matched
        try {
          const decoded = jwt.verify(token, getJwtSecret(), { algorithms: ['HS256'] });
          if (
            decoded?.purpose === 'ticket_print' &&
            expectedTicketId &&
            String(decoded.ticketId) === String(expectedTicketId)
          ) {
            authUser = {
              id: decoded.dispenserId || 'ticket_print_token',
              role: 'dispenser',
              dispenserId: decoded.dispenserId || null
            };
          } else if (!decoded?.userId && (decoded?.role === 'admin' || decoded?.role === 'supervisor' || decoded?.role === 'dispenser')) {
            // Backward compatibility for test-signed stateless service tokens without userId
            if (process.env.NODE_ENV === 'test') {
              authUser = decoded;
            }
          }
        } catch (_) { }
      }
    }
    if (!authUser && req.body && typeof req.body.printToken === 'string' && req.body.printToken.trim() && expectedTicketId) {
      try {
        const decodedPrint = jwt.verify(req.body.printToken.trim(), getJwtSecret(), { algorithms: ['HS256'] });
        if (decodedPrint?.purpose === 'ticket_print' && String(decodedPrint.ticketId) === String(expectedTicketId)) {
          authUser = {
            id: decodedPrint.dispenserId || 'ticket_print_token',
            role: 'dispenser',
            dispenserId: decodedPrint.dispenserId || null
          };
        }
      } catch (_) { }
    }
  }

  if (!authUser) {
    return {
      error: 'Authentication required to reconcile print jobs',
      statusCode: 401,
      code: 'AUTH_REQUIRED'
    };
  }

  // Enforce dispenser/job ownership:
  // Admin and supervisor have global privilege across all dispensers.
  const isGlobalOperator = authUser.role === 'admin' || authUser.role === 'supervisor';
  if (!isGlobalOperator && targetDispenserId) {
    const userDispenserId = authUser.dispenserId || authUser.dispenser_id || (authUser.role === 'dispenser' ? authUser.id : null);
    if (!userDispenserId || String(userDispenserId) !== String(targetDispenserId)) {
      return {
        error: `Forbidden: Authenticated actor does not own dispenser "${targetDispenserId}"`,
        statusCode: 403,
        code: 'DISPENSER_OWNERSHIP_MISMATCH'
      };
    }
  }

  // Derive audit actor strictly from authenticated session
  const actor = {
    id: authUser.id || authUser.userId || authUser.sub || 'authenticated_operator',
    username: authUser.username || (authUser.role === 'dispenser' ? `dispenser_${authUser.dispenserId || authUser.id}` : 'operator'),
    role: authUser.role || 'operator',
    dispenserId: authUser.dispenserId || authUser.dispenser_id || null
  };

  return { actor };
}

app.post("/api/print-jobs/:jobId/reconcile", printOperationLimiter, async (req, res) => {
  try {
    const { jobId } = req.params;
    const { action, status, error, code, operatorDecision, operatorNotes, checkSpooler } = req.body || {};
    const job = printJobTracker.getJob(jobId);
    if (!job) {
      return res.status(404).json({ success: false, error: "Print job not found", code: "JOB_NOT_FOUND" });
    }

    // Authenticate actor and enforce dispenser/job ownership strictly
    const authResult = await resolveAuthenticatedPrintActor(req, job.dispenserId, job.ticketId);
    if (authResult.error) {
      return res.status(authResult.statusCode).json({
        success: false,
        error: authResult.error,
        code: authResult.code
      });
    }
    const actor = authResult.actor;

    let spoolerEvidence = null;
    if (checkSpooler && job.printerName && printingSystem) {
      try {
        spoolerEvidence = printingSystem.querySpoolerJobs(job.printerName);
      } catch (_) { }
    }

    const decision = operatorDecision || action;
    const resolvedStatus = status || (decision === 'confirm_failed' || decision === 'operator_confirmed_no_receipt' ? JOB_STATES.FAILED : (decision === 'confirm_submitted' || decision === 'operator_confirmed_receipt_printed' ? JOB_STATES.SUBMITTED : JOB_STATES.RECONCILED));

    const updated = printJobTracker.reconcileJob(jobId, {
      status: resolvedStatus,
      operatorDecision: decision || null,
      operatorActor: actor,
      operatorNotes: operatorNotes || null,
      spoolerEvidence,
      error: error || job.error,
      code: code || job.code,
      statusNote: decision
        ? `Reconciled via operator decision (${decision}) by ${actor.username}.`
        : (spoolerEvidence ? `Reconciled with spooler evidence (${spoolerEvidence.jobCount} job(s) in queue).` : 'Reconciled.')
    });
    res.json({ success: true, job: updated, spoolerEvidence });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post("/api/print-ticket/reconcile", printOperationLimiter, async (req, res) => {
  try {
    const { ticketId, ticketNumber, operatorDecision, operatorNotes } = req.body || {};
    if (!ticketId && !ticketNumber) {
      return res.status(400).json({ success: false, error: "ticketId or ticketNumber is required" });
    }
    const cleanId = String(ticketId || '').trim();
    const jobs = printJobTracker.getJobsForTicket(cleanId);
    const targetJob = jobs.find(j => j.status === JOB_STATES.UNCERTAIN) || jobs[0];
    if (!targetJob) {
      return res.status(404).json({ success: false, error: "No print job found for this ticket" });
    }

    // Authenticate actor and enforce dispenser/job ownership strictly
    const authResult = await resolveAuthenticatedPrintActor(req, targetJob.dispenserId, targetJob.ticketId);
    if (authResult.error) {
      return res.status(authResult.statusCode).json({
        success: false,
        error: authResult.error,
        code: authResult.code
      });
    }
    const actor = authResult.actor;

    const decision = operatorDecision || 'operator_confirmed_receipt_printed';
    const resolvedStatus = (decision === 'operator_confirmed_receipt_printed' ? JOB_STATES.SUBMITTED : (decision === 'operator_confirmed_no_receipt' ? JOB_STATES.FAILED : JOB_STATES.RECONCILED));
    const updated = printJobTracker.reconcileJob(targetJob.jobId, {
      status: resolvedStatus,
      operatorDecision: decision,
      operatorActor: actor,
      operatorNotes: operatorNotes || null,
      statusNote: `Reconciled via operator decision: ${decision} by ${actor.username}`
    });
    res.json({ success: true, job: updated, reconciled: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ✅ RECEIPT TEMPLATE LIST + ADMIN PREVIEW (no spooler — HTML only)
// Receipt HTML for local/bridge printers (auth: admin JWT OR ticket printToken — no spooler)
app.post("/api/print-receipt-html", printOperationLimiter, async (req, res) => {
  try {
    const {
      ticketId,
      printToken,
      paperWidth,
      receiptTemplate,
      customization: bodyCustomization,
      isReprint = false
    } = req.body || {};

    if (!ticketId || typeof ticketId !== 'string') {
      return res.status(400).json({ success: false, error: "ticketId required", code: "INVALID_TICKET_ID" });
    }

    let isAuthorized = false;
    let tokenDispenserId = null;
    let tokenTrackingUrl = null;
    const authHeader = req.headers['authorization'] || req.headers['Authorization'];
    const bearerToken = authHeader ? authHeader.replace(/^Bearer\s+/i, '').trim() : null;
    const tokenToVerify = bearerToken || (typeof printToken === 'string' ? printToken.trim() : null);

    if (typeof printToken === 'string' && printToken.trim()) {
      try {
        const decodedPrint = jwt.verify(printToken.trim(), getJwtSecret(), { algorithms: ['HS256'] });
        if (decodedPrint?.purpose === 'ticket_print' && String(decodedPrint.ticketId) === String(ticketId.trim())) {
          if (typeof decodedPrint.trackingUrl === 'string' && /^https:\/\//i.test(decodedPrint.trackingUrl.trim())) {
            tokenTrackingUrl = decodedPrint.trackingUrl.trim();
          }
        }
      } catch (_) { }
    }

    if (tokenToVerify) {
      const verified = await verifyActiveUserJwt(tokenToVerify);
      if (verified && ['admin', 'staff', 'dispenser', 'operator', 'reception'].includes(verified.user.role)) {
        isAuthorized = true;
        tokenDispenserId = verified.user.dispenserId || verified.user.dispenser_id || null;
      } else {
        try {
          const decoded = jwt.verify(
            tokenToVerify,
            getJwtSecret(),
            { algorithms: ['HS256'] }
          );
          if (decoded?.purpose === 'ticket_print' && String(decoded.ticketId) === String(ticketId.trim())) {
            isAuthorized = true;
            tokenDispenserId = decoded.dispenserId || null;
          }
        } catch (_) { }
      }
    }
    if (!isAuthorized) {
      return res.status(401).json({ success: false, error: "Unauthorized", code: "UNAUTHORIZED_PRINT" });
    }

    const ticket = await dal.getTicketById(ticketId.trim());
    if (!ticket) {
      return res.status(404).json({ success: false, error: "Ticket not found", code: "TICKET_NOT_FOUND" });
    }

    const departmentObj = ticket.department || (ticket.department_id ? await dal.getDepartmentById(ticket.department_id) : null);
    let hospitalName = 'Queue Management System';
    let hospitalTagline = '';
    let city = '';
    let address = '';
    let hospitalContact = '';
    let hospitalLogo = '';
    let branchTimezone = 'Asia/Karachi';
    let dispenserPrint = resolveDispenserPrintSettings({});
    try {
      const settings = await dal.getSystemSettings();
      hospitalName = settings?.hospital_name || settings?.hospitalName || hospitalName;
      hospitalTagline = settings?.hospitalTagline || settings?.hospital_tagline || '';
      city = settings?.city || '';
      address = settings?.address || '';
      hospitalContact = settings?.hospitalContact || settings?.phone || '';
      hospitalLogo = settings?.hospitalLogo || settings?.hospital_logo || '';
      if (settings?.timezone) branchTimezone = settings.timezone;
    } catch (_) { }

    const dispId = ticket.dispenser_id || ticket.dispenserId || tokenDispenserId;
    if (dispId) {
      try {
        const dispenser = (typeof dal.getDispenserById === 'function' && await dal.getDispenserById(dispId))
          || (typeof dal.getDispenserByCode === 'function' && await dal.getDispenserByCode(dispId))
          || null;
        if (dispenser?.settings) dispenserPrint = resolveDispenserPrintSettings(dispenser.settings);
      } catch (_) { }
    }

    const rawTimestamp = ticket.generated_at || ticket.created_at || new Date().toISOString();
    const dateObj = new Date(rawTimestamp);
    let dateStr;
    let timeStr;
    try {
      dateStr = dateObj.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric', timeZone: branchTimezone });
      timeStr = dateObj.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', hour12: true, timeZone: branchTimezone });
    } catch (_) {
      dateStr = dateObj.toLocaleDateString('en-PK', { day: '2-digit', month: 'short', year: 'numeric' });
      timeStr = dateObj.toLocaleTimeString('en-PK', { hour: '2-digit', minute: '2-digit', hour12: true });
    }

    let effectiveCust = null;
    const storedCust = dispenserPrint?.receiptCustomization || (await dal.getSystemSettings().catch(() => null))?.dispenser_settings?.receiptCustomization || null;
    if (bodyCustomization || storedCust) {
      effectiveCust = validateReceiptCustomization({
        ...(storedCust || {}),
        ...(bodyCustomization || {})
      });
    }

    const effectivePaper = effectiveCust?.paperWidth || (paperWidth ? normalizePaperWidth(paperWidth) : normalizePaperWidth(dispenserPrint.paperWidth));
    const effectiveTemplate = effectiveCust?.template || (receiptTemplate
      ? normalizeReceiptTemplate(receiptTemplate)
      : normalizeReceiptTemplate(dispenserPrint.receiptTemplate));
    const effectiveLogo = effectiveCust?.customLogoUrl || hospitalLogo;
    const logoDataUri = resolveLogoDataUri(effectiveLogo);

    const html = createReceiptHtml({
      ticketNumber: ticket.ticket_number || ticket.ticketNumber,
      applicantName: ticket.applicant_name || ticket.applicantName || ticket.patient_name || ticket.patientName || '',
      departmentName: departmentObj?.name || 'General',
      departmentCode: departmentObj?.prefix || 'GEN',
      hospitalName: effectiveCust?.orgName || hospitalName,
      hospitalTagline: effectiveCust?.customHeader || hospitalTagline,
      city: city || address,
      address,
      hospitalContact,
      logoDataUri,
      paperWidth: effectivePaper,
      receiptTemplate: effectiveTemplate,
      date: dateStr,
      time: timeStr,
      isReprint: Boolean(isReprint),
      isTestPrint: false,
      trackingUrl: tokenTrackingUrl || (typeof req.body?.trackingUrl === 'string' && /^https:\/\//i.test(req.body.trackingUrl.trim()) ? req.body.trackingUrl.trim() : undefined),
      customization: effectiveCust
    });

    res.json({
      success: true,
      html,
      paperWidth: effectivePaper,
      receiptTemplate: effectiveTemplate,
      customization: effectiveCust,
      physicalOutput: "NOT_APPLICABLE"
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

app.get("/api/print-templates", authenticateToken, requireAdmin, (req, res) => {
  try {
    res.json({
      success: true,
      templates: listReceiptTemplates(),
      paperWidths: ['58mm', '80mm'],
      printModes: Object.values(PRINT_MODES),
      defaultCustomization: getDefaultReceiptCustomization(),
      note: "Receipt styling is independent of screen themes."
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// ✅ RECEIPT TEMPLATES ADMIN SETTINGS & PREVIEW ENDPOINTS
app.get("/api/receipt-templates/settings", authenticateToken, requireAdmin, async (req, res) => {
  try {
    const settings = await dal.getSystemSettings();
    const rawDispenser = settings?.dispenser_settings || settings?.dispenserSettings || {};
    const storedCustomization = rawDispenser.receiptCustomization || {};
    const customization = {
      ...getDefaultReceiptCustomization(),
      ...storedCustomization,
      orgName: storedCustomization.orgName !== undefined ? storedCustomization.orgName : (settings?.hospital_name || settings?.hospitalName || '')
    };
    res.json({
      success: true,
      customization,
      defaultCustomization: getDefaultReceiptCustomization(),
      templates: listReceiptTemplates(),
      paperWidths: ['58mm', '80mm'],
      printModes: Object.values(PRINT_MODES)
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// QR printing on/off switch for ticket receipts (Ticket Dispensers page).
// Stored as dispenser_settings.qrPrintingEnabled (default ON); also mirrored to the
// Receipt Settings "Print QR Code" checkbox so both screens agree.
app.get("/api/receipt-templates/qr-printing", adminOperationLimiter, authenticateToken, requireAdmin, async (req, res) => {
  try {
    const settings = await dal.getSystemSettings();
    const rawDispenser = settings?.dispenser_settings || settings?.dispenserSettings || {};
    res.json({ success: true, enabled: rawDispenser.qrPrintingEnabled !== false });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

app.put("/api/receipt-templates/qr-printing", adminOperationLimiter, authenticateToken, requireAdmin, async (req, res) => {
  try {
    if (typeof req.body?.enabled !== 'boolean') {
      return res.status(400).json({ success: false, error: 'enabled must be true or false' });
    }
    const enabled = req.body.enabled;
    const currentSettings = await dal.getSystemSettings();
    const currentDispenser = currentSettings?.dispenser_settings || currentSettings?.dispenserSettings || {};
    const updatedDispenser = { ...currentDispenser, qrPrintingEnabled: enabled };
    if (currentDispenser.receiptCustomization && typeof currentDispenser.receiptCustomization === 'object') {
      updatedDispenser.receiptCustomization = { ...currentDispenser.receiptCustomization, showQrTracking: enabled };
    }
    const updatedSettings = await dal.upsertSystemSettings({ dispenser_settings: updatedDispenser });
    if (io) {
      io.emit('settings-updated', updatedSettings);
    }
    res.json({ success: true, enabled });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

app.put("/api/receipt-templates/settings", authenticateToken, requireAdmin, async (req, res) => {
  try {
    const validatedCustomization = validateReceiptCustomization(req.body);
    const currentSettings = await dal.getSystemSettings();
    const currentDispenser = currentSettings?.dispenser_settings || currentSettings?.dispenserSettings || {};
    const updatedDispenser = {
      ...currentDispenser,
      receiptCustomization: validatedCustomization,
      paperWidth: validatedCustomization.paperWidth,
      receiptTemplate: validatedCustomization.template
    };
    const updatedSettings = await dal.upsertSystemSettings({
      dispenser_settings: updatedDispenser
    });

    if (printingSystem && validatedCustomization.paperWidth) {
      printingSystem.setPaperWidth(validatedCustomization.paperWidth);
    }

    if (io) {
      io.emit('settings-updated', updatedSettings);
    }

    res.json({
      success: true,
      message: "Receipt template settings saved successfully",
      customization: validatedCustomization
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

app.post("/api/receipt-templates/reset", authenticateToken, requireAdmin, async (req, res) => {
  try {
    const defaultCust = getDefaultReceiptCustomization();
    const currentSettings = await dal.getSystemSettings();
    const currentDispenser = currentSettings?.dispenser_settings || currentSettings?.dispenserSettings || {};
    const updatedDispenser = {
      ...currentDispenser,
      receiptCustomization: defaultCust,
      paperWidth: defaultCust.paperWidth,
      receiptTemplate: defaultCust.template
    };
    const updatedSettings = await dal.upsertSystemSettings({
      dispenser_settings: updatedDispenser
    });

    if (printingSystem && defaultCust.paperWidth) {
      printingSystem.setPaperWidth(defaultCust.paperWidth);
    }

    if (io) {
      io.emit('settings-updated', updatedSettings);
    }

    res.json({
      success: true,
      message: "Receipt template reset to defaults",
      customization: defaultCust
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

app.post("/api/receipt-templates/preview", authenticateToken, requireAdmin, async (req, res) => {
  try {
    const {
      customization: bodyCustomization,
      paperWidth,
      receiptTemplate,
      ticketNumber = 'A001',
      departmentName = 'General',
      departmentCode = 'A',
      hospitalName,
      hospitalTagline,
      city,
      address,
      hospitalContact,
      isReprint = false,
      isTestPrint = true
    } = req.body || {};

    let settings = null;
    try {
      settings = await dal.getSystemSettings();
    } catch (_) { }

    const rawDispenser = settings?.dispenser_settings || settings?.dispenserSettings || {};
    const storedCust = rawDispenser.receiptCustomization || {};
    const effectiveCust = validateReceiptCustomization({
      ...storedCust,
      ...(bodyCustomization || {}),
      ...(paperWidth ? { paperWidth } : {}),
      ...(receiptTemplate ? { template: receiptTemplate } : {})
    });

    let orgName = effectiveCust.orgName || hospitalName || settings?.hospital_name || settings?.hospitalName || 'Queue Management System';
    let orgTagline = effectiveCust.customHeader || hospitalTagline || settings?.hospitalTagline || settings?.hospital_tagline || '';
    let orgCity = city || settings?.city || '';
    let orgAddress = address || settings?.address || '';
    let orgContact = hospitalContact || settings?.hospitalContact || settings?.phone || '';
    let orgLogo = effectiveCust.customLogoUrl || settings?.hospitalLogo || settings?.hospital_logo || '';

    const logoDataUri = resolveLogoDataUri(orgLogo);
    const now = new Date();
    const html = createReceiptHtml({
      ticketNumber,
      departmentName,
      departmentCode,
      hospitalName: orgName,
      hospitalTagline: orgTagline,
      city: orgCity || orgAddress,
      address: orgAddress,
      hospitalContact: orgContact,
      logoDataUri,
      paperWidth: effectiveCust.paperWidth,
      receiptTemplate: effectiveCust.template,
      date: now.toLocaleDateString('en-PK', { day: '2-digit', month: 'short', year: 'numeric' }),
      time: now.toLocaleTimeString('en-PK', { hour: '2-digit', minute: '2-digit', hour12: true }),
      isReprint: Boolean(isReprint),
      isTestPrint: Boolean(isTestPrint),
      waitingCount: 3,
      waitTime: 12,
      trackingUrl: effectiveCust?.showQrTracking !== false ? 'https://portal.example.org/#/track?t=SAMPLE_PREVIEW_TOKEN' : undefined,
      customization: effectiveCust
    });

    res.json({
      success: true,
      html,
      paperWidth: effectiveCust.paperWidth,
      receiptTemplate: effectiveCust.template,
      customization: effectiveCust,
      physicalOutput: "NOT_TESTED"
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

app.post("/api/receipt-templates/test-print", authenticateToken, requireAdmin, async (req, res) => {
  try {
    const { printerName, dispenserId, customization: bodyCustomization } = req.body || {};
    let settings = null;
    try {
      settings = await dal.getSystemSettings();
    } catch (_) { }

    let effectiveTargetPrinter = printerName;

    let dispenser = null;
    let dSettings = null;

    // If a dispenser is explicitly specified, resolve dispenser and its saved route
    if (dispenserId) {
      if (typeof dal.getDispenserById === 'function') {
        try { dispenser = await dal.getDispenserById(dispenserId); } catch (_) { }
      }
      if (!dispenser && typeof dal.getDispenserByCode === 'function') {
        try { dispenser = await dal.getDispenserByCode(dispenserId); } catch (_) { }
      }
      if (!dispenser && typeof dal.getAllDispensers === 'function') {
        try {
          const all = await dal.getAllDispensers();
          const list = Array.isArray(all) ? all : (all?.dispensers || []);
          dispenser = list.find(d => String(d.id) === String(dispenserId) || d.dispenserId === dispenserId);
        } catch (_) { }
      }
      if (!dispenser) {
        return res.status(404).json({
          success: false,
          submitted: false,
          error: `Dispenser "${dispenserId}" was not found.`
        });
      }
      dSettings = resolveDispenserPrintSettings(dispenser.settings || {});
      if (!effectiveTargetPrinter && dSettings.printerName) {
        effectiveTargetPrinter = dSettings.printerName;
      }
    }

    const rawDispenser = settings?.dispenser_settings || settings?.dispenserSettings || {};
    const storedCust = rawDispenser.receiptCustomization || {};
    const effectiveCust = validateReceiptCustomization({
      ...storedCust,
      ...(bodyCustomization || {})
    });

    let safePrinterName = undefined;
    if (typeof effectiveTargetPrinter === 'string' && effectiveTargetPrinter.trim().length > 0) {
      const cleanPrinter = effectiveTargetPrinter.trim();
      if (!/^[\w\s\-\.\(\)\\\/:]+$/i.test(cleanPrinter) || cleanPrinter.length > 128) {
        return res.status(400).json({
          success: false,
          submitted: false,
          error: "Invalid printer name format"
        });
      }
      safePrinterName = cleanPrinter;
    }

    const testTicketData = {
      ticketNumber: "TEST-001",
      departmentName: "TEST RECEIPT",
      departmentCode: "TST",
      hospitalName: effectiveCust.orgName || settings?.hospital_name || settings?.hospitalName || 'Queue Management System',
      city: settings?.city || '',
      hospitalTagline: effectiveCust.customHeader || settings?.hospitalTagline || settings?.hospital_tagline || '',
      hospitalContact: settings?.hospitalContact || settings?.phone || '',
      phone: settings?.hospitalContact || settings?.phone || '',
      date: new Date().toLocaleDateString("en-PK", { day: "2-digit", month: "short", year: "numeric" }),
      time: new Date().toLocaleTimeString("en-PK", { hour: "2-digit", minute: "2-digit", hour12: true }),
      printerName: safePrinterName,
      paperWidth: effectiveCust.paperWidth,
      receiptTemplate: effectiveCust.template,
      customization: effectiveCust,
      isTestPrint: true
    };

    // If dispenser is in electron_local or browser_bridge mode, route to the physical dispenser device via socket
    if (dispenser && dSettings && (dSettings.printMode === PRINT_MODES.ELECTRON_LOCAL || dSettings.printMode === PRINT_MODES.BROWSER_BRIDGE)) {
      const canonicalId = dispenser.id;
      const code = dispenser.dispenserId;
      const io = req.app.get('io');
      const pendingTestPrints = req.app.get('pendingDispenserTestPrints') || pendingDispenserTestPrints;

      // Find all active sockets authorized for this dispenser
      const matchingSockets = [];
      if (io && io.sockets) {
        for (const [sId, p] of dispenserPresenceMap.entries()) {
          if (String(p.canonicalId) === String(canonicalId) || (code && String(p.code) === String(code))) {
            const liveSocket = io.sockets.sockets.get ? io.sockets.sockets.get(sId) : io.sockets.connected?.[sId];
            if (liveSocket && liveSocket.connected) {
              let deviceScore = 0;
              if (p.verifiedPrintingDevice) deviceScore += 1000;
              if (p.isPrintingCapable) deviceScore += 500;
              if (p.clientType === 'electron' || p.clientType === 'hardware_bridge') deviceScore += 300;
              if (p.reportedPrinter && dSettings?.printerName && String(p.reportedPrinter).toLowerCase() === String(dSettings.printerName).toLowerCase()) {
                deviceScore += 200;
              }

              matchingSockets.push({
                socketId: sId,
                lastHeartbeat: p.lastHeartbeat || 0,
                joinedAt: p.joinedAt || 0,
                verifiedPrintingDevice: Boolean(p.verifiedPrintingDevice),
                isPrintingCapable: Boolean(p.isPrintingCapable),
                deviceScore
              });
            }
          }
        }
      }

      if (matchingSockets.length === 0 || !io) {
        return res.status(422).json({
          success: false,
          submitted: false,
          error: `Dispenser device "${dispenser.dispenser_name || dispenser.dispenserName || code}" is currently offline or disconnected from the server. Local/Bridge hardware test prints require the physical kiosk PC to be active and connected. Silent fallback to server printer is disabled.`,
          code: "DISPENSER_OFFLINE",
          printMode: dSettings.printMode,
          targetPrinter: dSettings.printerName
        });
      }

      // Prioritize verified printing devices; do not use newest heartbeat alone
      const verifiedSockets = matchingSockets.filter(s => s.verifiedPrintingDevice || s.isPrintingCapable || s.deviceScore > 0);
      const candidates = verifiedSockets.length > 0 ? verifiedSockets : matchingSockets;

      candidates.sort((a, b) => {
        // 1. Highest deviceScore (verified printing device priority)
        if (b.deviceScore !== a.deviceScore) {
          return b.deviceScore - a.deviceScore;
        }
        // 2. Connection stability (earlier established hardware connection)
        if (a.joinedAt && b.joinedAt && a.joinedAt !== b.joinedAt) {
          return a.joinedAt - b.joinedAt;
        }
        // 3. Heartbeat freshness as final tiebreaker among equally qualified devices
        return (b.lastHeartbeat || 0) - (a.lastHeartbeat || 0);
      });

      const targetSocketId = candidates[0].socketId;

      // Generate receipt HTML for the remote device
      const html = await createReceiptHtml(testTicketData);
      const testPrintRequestId = crypto.randomBytes(6).toString('hex');
      const checkEmitter = req.app.get('dispenserTestPrintEmitter');

      // Track pending request bound specifically to targetSocketId
      pendingTestPrints.set(testPrintRequestId, {
        targetSocketId,
        dispenserId: canonicalId,
        code,
        createdAt: Date.now()
      });

      const remoteResult = await new Promise((resolve) => {
        let settled = false;
        const timer = setTimeout(() => {
          if (!settled) {
            settled = true;
            pendingTestPrints.delete(testPrintRequestId);
            if (checkEmitter) checkEmitter.off(`result-${testPrintRequestId}`, handler);
            resolve({
              success: false,
              submitted: false,
              status: "UNCERTAIN",
              code: "PRINT_OUTCOME_UNCERTAIN",
              error: `Physical dispenser device "${dispenser.dispenser_name || code}" did not acknowledge test print within timeout (6s). Hardware outcome is uncertain. Automatic reprinting or fallback to server printer is disabled to prevent duplicate tickets.`
            });
          }
        }, 6000);

        const handler = (data) => {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            if (checkEmitter) checkEmitter.off(`result-${testPrintRequestId}`, handler);
            resolve(data);
          }
        };

        if (checkEmitter) {
          checkEmitter.once(`result-${testPrintRequestId}`, handler);
        }

        // Send to EXACTLY ONE authenticated socket (no dual-room broadcast)
        io.to(targetSocketId).emit('print-dispenser-test-receipt', {
          requestId: testPrintRequestId,
          printSettings: dSettings,
          testTicketData,
          html
        });
      });

      if (remoteResult.status === "UNCERTAIN") {
        return res.status(504).json({
          success: false,
          submitted: false,
          status: "UNCERTAIN",
          code: "PRINT_OUTCOME_UNCERTAIN",
          error: remoteResult.error
        });
      }

      if (remoteResult.success) {
        return res.json({
          success: true,
          submitted: true,
          message: remoteResult.message || `Test receipt submitted on remote dispenser hardware "${dispenser.dispenser_name || code}" via ${dSettings.printMode}.`,
          printerName: remoteResult.printerName || dSettings.printerName,
          paperWidth: effectiveCust.paperWidth,
          targetDevice: `Remote Kiosk (${dispenser.dispenser_name || code})`
        });
      } else {
        return res.status(422).json({
          success: false,
          submitted: false,
          error: remoteResult.error || "Remote dispenser rejected test print",
          code: "REMOTE_PRINT_FAILED"
        });
      }
    }

    const result = await printingSystem.printTicketDirectly(testTicketData);

    if (result.success) {
      res.json({
        success: true,
        submitted: true,
        message: `Test receipt submitted to Windows spooler on "${result.printerName}"`,
        printerName: result.printerName,
        paperWidth: result.paperWidth,
        timings: result.timings
      });
    } else {
      res.status(422).json({
        success: false,
        submitted: false,
        error: result.error || "Test print failed",
        code: result.code || "TEST_PRINT_FAILED"
      });
    }
  } catch (error) {
    res.status(500).json({
      success: false,
      submitted: false,
      error: error.message || "Failed to execute test print"
    });
  }
});

app.post("/api/print-preview", authenticateToken, requireAdmin, async (req, res) => {
  try {
    const {
      paperWidth = '80mm',
      receiptTemplate = 'standard',
      ticketNumber = 'A001',
      departmentName = 'General',
      departmentCode = 'A',
      hospitalName,
      hospitalTagline,
      city,
      address,
      hospitalContact,
      isReprint = false,
      isTestPrint = true,
      customization
    } = req.body || {};

    let orgName = hospitalName || 'Queue Management System';
    let orgTagline = hospitalTagline || '';
    let orgCity = city || '';
    let orgAddress = address || '';
    let orgContact = hospitalContact || '';
    let orgLogo = '';
    let effectiveCust = null;
    try {
      const settings = await dal.getSystemSettings();
      if (!hospitalName && (settings?.hospital_name || settings?.hospitalName)) {
        orgName = settings.hospital_name || settings.hospitalName;
      }
      if (!hospitalTagline && (settings?.hospitalTagline || settings?.hospital_tagline)) {
        orgTagline = settings.hospitalTagline || settings.hospital_tagline;
      }
      if (!city && settings?.city) orgCity = settings.city;
      if (!address && settings?.address) orgAddress = settings.address;
      if (!hospitalContact && (settings?.hospitalContact || settings?.phone)) {
        orgContact = settings.hospitalContact || settings.phone;
      }
      orgLogo = settings?.hospitalLogo || settings?.hospital_logo || '';

      const rawDispenser = settings?.dispenser_settings || settings?.dispenserSettings || {};
      const storedCust = rawDispenser.receiptCustomization || null;
      if (customization || storedCust) {
        effectiveCust = validateReceiptCustomization({
          ...(storedCust || {}),
          ...(customization || {})
        });
      }
    } catch (_) { }

    const logoDataUri = resolveLogoDataUri(effectiveCust?.customLogoUrl || orgLogo);
    const now = new Date();
    const effectivePaper = effectiveCust ? effectiveCust.paperWidth : normalizePaperWidth(paperWidth);
    const effectiveTpl = effectiveCust ? effectiveCust.template : normalizeReceiptTemplate(receiptTemplate);

    const html = createReceiptHtml({
      ticketNumber,
      departmentName,
      departmentCode,
      hospitalName: effectiveCust?.orgName || orgName,
      hospitalTagline: effectiveCust?.customHeader || orgTagline,
      city: orgCity || orgAddress,
      address: orgAddress,
      hospitalContact: orgContact,
      logoDataUri,
      paperWidth: effectivePaper,
      receiptTemplate: effectiveTpl,
      date: now.toLocaleDateString('en-PK', { day: '2-digit', month: 'short', year: 'numeric' }),
      time: now.toLocaleTimeString('en-PK', { hour: '2-digit', minute: '2-digit', hour12: true }),
      isReprint: Boolean(isReprint),
      isTestPrint: Boolean(isTestPrint),
      waitingCount: 3,
      waitTime: 12,
      trackingUrl: effectiveCust?.showQrTracking !== false ? 'https://portal.example.org/#/track?t=SAMPLE_PREVIEW_TOKEN' : undefined,
      customization: effectiveCust
    });

    res.json({
      success: true,
      html,
      paperWidth: effectivePaper,
      receiptTemplate: effectiveTpl,
      customization: effectiveCust,
      physicalOutput: "NOT_TESTED"
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

app.get("/api/print-jobs/:jobId", authenticateToken, requireAdmin, (req, res) => {
  try {
    const job = printJobTracker.getJob(req.params.jobId);
    if (!job) {
      return res.status(404).json({ success: false, error: "Print job not found", code: "JOB_NOT_FOUND" });
    }
    res.json({ success: true, job, physicalOutputConfirmed: false });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

app.get("/api/print-jobs/ticket/:ticketId", authenticateToken, requireAdmin, (req, res) => {
  try {
    const jobs = printJobTracker.getJobsForTicket(req.params.ticketId);
    res.json({ success: true, jobs, physicalOutputConfirmed: false });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// ✅ FIXED: MANUAL QUEUE CLEARING ENDPOINT (ADMIN PROTECTED)
app.post("/api/clear-print-queue", authenticateToken, requireAdmin, (req, res) => {
  try {
    const cleared = printingSystem.clearQueue();
    res.json({
      success: true,
      message: `Cleared ${cleared} items from print queue`,
      cleared,
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// File Upload Endpoints (admin-only; primary handler lives in routes/settings.js)
app.post(
  "/api/settings/upload-logo",
  authenticateToken,
  requireAdmin,
  upload.single("logo"),
  async (req, res) => {
    try {
      console.log("🔄 Processing logo upload...");

      if (!req.file) {
        return res.status(400).json({
          success: false,
          error: "No logo file uploaded",
        });
      }

      console.log("✅ Logo uploaded successfully:", req.file.filename);

      res.json({
        success: true,
        message: "Logo uploaded successfully",
        logoUrl: `/uploads/${req.file.filename}`,
        filename: req.file.filename,
      });
    } catch (error) {
      console.error("Error uploading logo:", error);
      res.status(500).json({
        success: false,
        error: error.message,
      });
    }
  }
);

// Both upload entry points use the same background preparation and validation.
app.post('/api/settings/upload-video', authenticateToken, requireAdmin,
  require('./routes/media').handleProcessedUpload);

// ✅ FIXED: VOICE SYSTEM ENDPOINTS WITH MP3 SUPPORT
app.get(
  "/api/voice/status/:ticket/:counter",
  createVoiceStatusHandler(centralizedVoiceSystem)
);

app.post("/api/voice/generate", voiceOperationLimiter, authenticateToken, async (req, res) => {
  try {
    const { ticket, counter, isRecall = false } = req.body;

    if (!ticket || !counter) {
      return res.status(400).json({
        success: false,
        error: "Ticket and counter are required",
      });
    }

    const result = await centralizedVoiceSystem.playUrduAnnouncement(
      ticket,
      parseInt(counter),
      isRecall,
      {
        announcementId: req.body?.announcementId || null,
        departmentId: req.body?.departmentId || req.body?.department_id || null,
        departmentName: req.body?.departmentName || null,
        counterId: req.body?.counterId || null,
        language: req.body?.language || null
      }
    );

    res.json({
      success: Boolean(result && result.success),
      generated: result,
      voiceDelivery: {
        callValid: true,
        announcementDelivered: Boolean(result && result.announcementDelivered),
        announcementAccepted: Boolean(result && (result.queued || result.announcementAccepted || result.success)),
        queued: Boolean(result && result.queued),
        reason: (result && result.reason) || null,
        retryable: Boolean(result && result.retryable),
        failureId: result && result.failureId ? result.failureId : null,
      },
      ticket,
      counter,
      isRecall,
      system: "centralized_voice_system",
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * Retry announcement delivery only (no ticket call / no queue advance).
 * Safe after voice-queue-overload or broadcast failure for the same logical call.
 */
app.post("/api/voice/retry-announcement", voiceOperationLimiter, authenticateToken, async (req, res) => {
  try {
    if (
      !centralizedVoiceSystem ||
      typeof centralizedVoiceSystem.retryFailedAnnouncement !== "function"
    ) {
      return res.status(503).json({
        success: false,
        error: "Voice system unavailable",
        callValid: true,
        announcementDelivered: false,
      });
    }

    const result = await centralizedVoiceSystem.retryFailedAnnouncement({
      failureId: req.body?.failureId || null,
      counterId: req.body?.counterId || null,
      ticketNumber: req.body?.ticketNumber || req.body?.ticket || null,
      counterNumber: req.body?.counterNumber || req.body?.counter || null,
      isRecall: Boolean(req.body?.isRecall),
      departmentId: req.body?.departmentId || req.body?.department_id || null,
      departmentName: req.body?.departmentName || null,
      language: req.body?.language || null,
      reason: req.body?.reason || null,
      allowManualReplay: req.body?.allowManualReplay !== undefined ? Boolean(req.body.allowManualReplay) : true,
    });

    // Always 200 with structured voiceDelivery so clients can distinguish
    // already_delivered / no_retryable_failure without treating as transport errors.
    res.json({
      success: Boolean(result && result.success),
      voiceDelivery: {
        callValid: true,
        announcementDelivered: Boolean(
          result && (result.success || result.reason === "already_delivered")
        ),
        queued: Boolean(result && result.queued),
        reason: (result && result.reason) || null,
        retryable: Boolean(result && result.retryable),
        failureId: result && result.failureId ? result.failureId : null,
      },
      result,
      system: "centralized_voice_system",
      note: "Announcement-only retry; does not call or advance tickets.",
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// ✅ FIXED: GET ALL AUDIO FILES
app.get("/api/voice/files", (req, res) => {
  try {
    const files = centralizedVoiceSystem.listAudioFiles();
    res.json({
      success: true,
      files,
      total: files.length,
      audioBaseUrl: "/audio/ur/",
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// ✅ NEW: SCAN AUDIO FILES ENDPOINT
app.get("/api/voice/scan", (req, res) => {
  try {
    const files = centralizedVoiceSystem.scanAudioFiles();
    res.json({
      success: true,
      files,
      total: files.length,
      validFiles: files.filter((f) => f.isValid).length,
      invalidFiles: files.filter((f) => !f.isValid).length,
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// ✅ ENHANCED: CENTRALIZED VOICE QUEUE MANAGEMENT ENDPOINTS
app.get("/api/voice-queue/status", (req, res) => {
  try {
    const status = centralizedVoiceSystem.getVoiceQueueStatus();
    res.json({
      success: true,
      ...status,
      system: "centralized_voice_system",
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

app.delete("/api/voice-queue/clear", adminOperationLimiter, authenticateToken, requireAdmin, (req, res) => {
  try {
    const cleared = centralizedVoiceSystem.clearVoiceQueue();
    res.json({
      success: true,
      message: `Cleared ${cleared} announcements from voice queue`,
      cleared,
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// ✅ VOICE SYSTEM STATS
app.get("/api/voice/stats", (req, res) => {
  try {
    const stats = centralizedVoiceSystem.getSystemStats();
    res.json({
      success: true,
      ...stats,
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// Announcement diagnostics (no applicant PII / credentials)
app.get("/api/voice/diagnostics", (req, res) => {
  try {
    const limit = parseInt(req.query.limit, 10) || 50;
    const diagnostics =
      centralizedVoiceSystem &&
        typeof centralizedVoiceSystem.getAnnouncementDiagnostics === "function"
        ? centralizedVoiceSystem.getAnnouncementDiagnostics(limit)
        : [];
    res.json({
      success: true,
      count: diagnostics.length,
      diagnostics,
      note: "Operational announcement diagnostics only; no patient-sensitive fields.",
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// ✅ ADDED: ULTRA-FAST QUEUE MANAGEMENT ENDPOINTS
app.get("/api/queue/status/:counterId?", (req, res) => {
  try {
    const { counterId } = req.params;
    const status = ultraFastQueueSystem.getQueueStatus(counterId);
    res.json({
      success: true,
      ...status,
      system: "ultra_fast_queue_system",
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

app.delete("/api/queue/clear/:counterId", adminOperationLimiter, authenticateToken, requireAdmin, (req, res) => {
  try {
    const { counterId } = req.params;
    const cleared = ultraFastQueueSystem.clearCounterQueue(counterId);
    res.json({
      success: true,
      message: `Cleared ${cleared} requests from counter ${counterId} queue`,
      cleared,
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

app.delete("/api/queue/clear-history", adminOperationLimiter, authenticateToken, requireAdmin, (req, res) => {
  try {
    const cleared = ultraFastQueueSystem.clearCallHistory();
    res.json({
      success: true,
      message: `Cleared ${cleared} entries from call history`,
      cleared,
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// Test authentication endpoint
app.get("/api/auth/test", (req, res) => {
  res.json({
    message: "Authentication API is working",
    timestamp: new Date().toISOString(),
  });
});

// Debug routes (strictly admin-authenticated; disabled in production unless QMS_ENABLE_DEBUG_ROUTES=1)
app.get("/api/debug/users", adminOperationLimiter, authenticateToken, requireAdmin, async (req, res) => {
  if (process.env.NODE_ENV === "production" && process.env.QMS_ENABLE_DEBUG_ROUTES !== "1") {
    return res.status(404).json({ success: false, error: "Not found" });
  }
  try {
    const users = await dal.getUsers();
    const safeUsers = users.map(u => {
      const { password, ...safe } = u;
      return safe;
    });
    res.json({
      total: safeUsers.length,
      users: safeUsers,
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Debug route to see all available routes (strictly admin-authenticated)
app.get("/api/debug/routes", adminOperationLimiter, authenticateToken, requireAdmin, (req, res) => {
  if (process.env.NODE_ENV === "production" && process.env.QMS_ENABLE_DEBUG_ROUTES !== "1") {
    return res.status(404).json({ success: false, error: "Not found" });
  }
  const routes = [];

  app._router.stack.forEach((middleware) => {
    if (middleware.route) {
      routes.push({
        path: middleware.route.path,
        methods: Object.keys(middleware.route.methods),
      });
    } else if (middleware.name === "router") {
      if (middleware.handle && middleware.handle.stack) {
        middleware.handle.stack.forEach((handler) => {
          if (handler.route) {
            const routePath = middleware.regexp.toString().split("\\")[1] || "";
            const fullPath =
              "/api" +
              routePath.replace(/\\/g, "").replace(/\?\/$/, "") +
              handler.route.path;
            routes.push({
              path: fullPath,
              methods: Object.keys(handler.route.methods),
            });
          }
        });
      }
    }
  });

  res.json({
    message: "Available API routes",
    totalRoutes: routes.length,
    routes: routes.sort((a, b) => a.path.localeCompare(b.path)),
  });
});

// Test upload endpoint
app.get("/api/settings/upload-test", (req, res) => {
  res.json({
    success: true,
    message: "Upload endpoint is accessible",
    timestamp: new Date().toISOString(),
  });
});

// ✅ NEW: AUTO-RELOAD STATUS ENDPOINT
app.get("/api/system/auto-reload-status", (req, res) => {
  res.json({
    success: true,
    autoReload: {
      enabled: true,
      interval: 20000,
      lastAnnouncement: centralizedVoiceSystem.lastAnnouncementTime,
      voiceSystem: centralizedVoiceSystem.getVoiceQueueStatus(),
      queueSystem: ultraFastQueueSystem.getSystemStats(),
      centralizedSystem: "ACTIVE",
    },
    features: [
      "mp3_voice_support",
      "tts_fallback",
      "centralized_voice_broadcast",
      "ultra_fast_processing",
      "auto_reload_after_voice",
      "browser_queue_protection",
      "multi_pc_database_support",
    ],
  });
});

// Serve React App
app.get("*", (req, res, next) => {
  if (req.path.startsWith('/api') || req.path.startsWith('/uploads') || req.path.startsWith('/audio') || req.path.startsWith('/socket.io')) {
    return next();
  }
  res.sendFile(path.join(frontendBuildPath, "index.html"));
});

// ✅ ENHANCED SOCKET.IO HANDLING WITH MP3 VOICE SUPPORT

// Counter, Dispenser & Display Presence Tracking
const counterPresenceMap = new Map(); // socketId → { counterId, lastHeartbeat }
const counterDisconnectTimers = new Map(); // counterId → timeout handle
const COUNTER_OFFLINE_GRACE_SECONDS = 45;

const dispenserPresenceMap = new Map(); // socketId → { dispenserId, lastHeartbeat }
const dispenserDisconnectTimers = new Map(); // dispenserId → timeout handle
const DISPENSER_OFFLINE_GRACE_SECONDS = 45;

const displayPresenceMap = new Map(); // socketId → { displayId, lastHeartbeat }
const displayDisconnectTimers = new Map(); // displayId → timeout handle
const DISPLAY_OFFLINE_GRACE_SECONDS = 45;

// Expose authoritative presence snapshot getter on app for REST & internal use
function getPresenceSnapshot() {
  const displays = new Set();
  for (const item of displayPresenceMap.values()) {
    if (item.displayId) displays.add(String(item.displayId));
    if (item.id) displays.add(String(item.id));
    if (item.code) displays.add(String(item.code));
  }
  const dispensers = new Set();
  for (const item of dispenserPresenceMap.values()) {
    if (item.dispenserId) dispensers.add(String(item.dispenserId));
    if (item.id) dispensers.add(String(item.id));
    if (item.code) dispensers.add(String(item.code));
  }
  const counters = new Set();
  for (const item of counterPresenceMap.values()) {
    if (item.counterId) counters.add(String(item.counterId));
    if (item.id) counters.add(String(item.id));
    if (item.counterNumber) counters.add(String(item.counterNumber));
  }
  return {
    displays: Array.from(displays),
    dispensers: Array.from(dispensers),
    counters: Array.from(counters),
    timestamp: new Date().toISOString()
  };
}
app.set("getPresenceSnapshot", getPresenceSnapshot);
app.set("io", io);

const EventEmitter = require('events');
const dispenserPrinterCheckEmitter = new EventEmitter();
app.set("dispenserPrinterCheckEmitter", dispenserPrinterCheckEmitter);
const dispenserTestPrintEmitter = new EventEmitter();
app.set("dispenserTestPrintEmitter", dispenserTestPrintEmitter);
const pendingDispenserTestPrints = new Map();
app.set("pendingDispenserTestPrints", pendingDispenserTestPrints);

const { isTransientInfraError } = require('./utils/transientErrors');

/**
 * Handshake auth MUST run in io.use (before "connection") so socket.data.user is
 * available when the client immediately emits join-counter on connect.
 * Unauthenticated sockets remain allowed for public display screens.
 */
io.use(async (socket, next) => {
  try {
    const rawToken = socket.handshake?.auth?.token ||
      (socket.handshake?.headers?.authorization ? socket.handshake.headers.authorization.replace(/^Bearer\s+/i, '') : null);

    if (!rawToken || rawToken === 'null' || rawToken === 'undefined' || String(rawToken).trim() === '') {
      socket.data.user = null;
      return next();
    }

    const secret = getJwtSecret();
    const decoded = jwt.verify(String(rawToken).trim(), secret, { algorithms: ['HS256'] });
    const user = await dal.getUserById(decoded.userId, { skipCache: true });
    const currentTokenVersion = (typeof user?.token_version === 'number')
      ? user.token_version
      : ((user?.permissions && typeof user.permissions.token_version === 'number') ? user.permissions.token_version : 1);
    const tokenValidAfter = user?.token_valid_after || user?.permissions?.token_valid_after || 0;

    let isRevoked = false;
    if (decoded.tokenVersion !== undefined) {
      if (decoded.tokenVersion !== currentTokenVersion) {
        isRevoked = true;
      }
    } else if (currentTokenVersion > 1 || tokenValidAfter > 0) {
      isRevoked = true;
    } else if (tokenValidAfter && decoded.iat && decoded.iat < tokenValidAfter) {
      isRevoked = true;
    }

    if (decoded.familyId && dal && typeof dal.isFamilyRevoked === 'function') {
      const isFamRevoked = await dal.isFamilyRevoked(decoded.familyId);
      if (isFamRevoked) isRevoked = true;
    }

    if (user && !isRevoked && user.isActive !== false && user.is_active !== false && !user.isDeleted && !user.is_deleted) {
      delete user.password;
      socket.data.user = user;
      socket.data.userId = user.id;
      if (decoded.familyId) {
        socket.data.familyId = decoded.familyId;
      }
      console.log(`👤 Socket handshake authenticated: ${user.username} (${user.role})`);
    } else {
      socket.data.user = null;
    }
  } catch (authInitErr) {
    // Non-blocking: public display screens or expired token awaiting renewal
    socket.data.user = null;
  }
  return next();
});

io.on("connection", async (socket) => {
  console.log(`🔌 Client connected: ${socket.id}`);

  // Room membership after connection (join APIs require an established socket)
  try {
    if (socket.data?.userId) {
      socket.join(`user-${socket.data.userId}`);
    }
    if (socket.data?.familyId) {
      socket.join(`session-${socket.data.familyId}`);
    }
  } catch (_) { }

  // Allow client to update access token after renewal without reconnecting
  socket.on("update-token", async (data, callback) => {
    const cb = typeof data === "function" ? data : callback;
    const token = typeof data === "object" && data !== null ? data.token : data;

    try {
      if (!token || token === 'null' || token === 'undefined' || typeof token !== 'string') {
        socket.data.user = null;
        if (typeof cb === "function") cb({ success: false, code: "AUTH_REQUIRED" });
        return;
      }

      const secret = getJwtSecret();
      const decoded = jwt.verify(token.trim(), secret, { algorithms: ['HS256'] });
      const user = await dal.getUserById(decoded.userId, { skipCache: true });

      const currentTokenVersion = (typeof user?.token_version === 'number')
        ? user.token_version
        : ((user?.permissions && typeof user.permissions.token_version === 'number') ? user.permissions.token_version : 1);
      const tokenValidAfter = user?.token_valid_after || user?.permissions?.token_valid_after || 0;

      let isRevoked = false;
      if (decoded.tokenVersion !== undefined) {
        if (decoded.tokenVersion !== currentTokenVersion) {
          isRevoked = true;
        }
      } else {
        if (currentTokenVersion > 1 || tokenValidAfter > 0) {
          isRevoked = true;
        } else if (tokenValidAfter && decoded.iat && decoded.iat < tokenValidAfter) {
          isRevoked = true;
        }
      }

      if (decoded.familyId && dal && typeof dal.isFamilyRevoked === 'function') {
        const isFamRevoked = await dal.isFamilyRevoked(decoded.familyId);
        if (isFamRevoked) isRevoked = true;
      }

      if (!user || isRevoked || user.isActive === false || user.is_active === false || user.isDeleted === true || user.is_deleted === true) {
        socket.data.user = null;
        const reason = isRevoked ? "password_reset" : "account_disabled";
        socket.emit("user-session-revoked", { reason });
        if (typeof cb === "function") cb({ success: false, code: isRevoked ? "TOKEN_REVOKED" : "USER_DISABLED" });
        return;
      }

      // Reject identity changes: a socket bound to user A cannot silently rebind to user B
      if (socket.data.userId && String(socket.data.userId) !== String(user.id)) {
        console.warn(`🚨 [Socket] Identity change rejected on ${socket.id}: was user-${socket.data.userId}, token claims user-${user.id}`);
        socket.emit("user-session-revoked", { reason: "identity_mismatch" });
        if (typeof cb === "function") cb({ success: false, code: "IDENTITY_MISMATCH", message: "Token identity does not match socket session." });
        return;
      }

      delete user.password;
      socket.data.user = user;
      socket.data.userId = user.id;
      socket.join(`user-${user.id}`);
      if (decoded.familyId) {
        if (socket.data.familyId && socket.data.familyId !== decoded.familyId) {
          socket.leave(`session-${socket.data.familyId}`);
        }
        socket.data.familyId = decoded.familyId;
        socket.join(`session-${decoded.familyId}`);
      }

      if (typeof cb === "function") cb({ success: true, user: { id: user.id, username: user.username, role: user.role } });
    } catch (err) {
      const isExpired = err.name === "TokenExpiredError";
      const transient = isTransientInfraError(err);
      if (typeof cb === "function") {
        cb({
          success: false,
          code: transient ? "SERVICE_UNAVAILABLE" : (isExpired ? "TOKEN_EXPIRED" : "TOKEN_INVALID"),
          error: err.message
        });
      }
    }
  });

  // Allow authenticated admin clients to request current active socket presence snapshot
  socket.on("request-presence-snapshot", async (payload, callback) => {
    const cb = typeof payload === "function" ? payload : callback;
    const data = typeof payload === "object" && payload !== null ? payload : {};

    try {
      const token = data.token || socket.handshake?.auth?.token ||
        (socket.handshake?.headers?.authorization ? socket.handshake.headers.authorization.replace(/^Bearer\s+/i, '') : null);

      if (!token || token === 'null' || token === 'undefined') {
        const errPayload = { success: false, error: 'Authentication required' };
        if (typeof cb === "function") cb(errPayload);
        return;
      }

      const secret = getJwtSecret();
      const decoded = jwt.verify(token, secret, { algorithms: ['HS256'] });
      const user = await dal.getUserById(decoded.userId, { skipCache: true });

      if (!user || user.isActive === false || user.is_active === false) {
        const errPayload = { success: false, error: 'User account disabled or session expired' };
        if (typeof cb === "function") cb(errPayload);
        return;
      }

      const currentTokenVersion = (typeof user?.token_version === 'number')
        ? user.token_version
        : ((user?.permissions && typeof user.permissions.token_version === 'number') ? user.permissions.token_version : 1);
      if (decoded.tokenVersion !== undefined && decoded.tokenVersion !== currentTokenVersion) {
        const errPayload = { success: false, error: 'Session revoked' };
        if (typeof cb === "function") cb(errPayload);
        return;
      }

      if (decoded.role !== 'admin' || user.role !== 'admin') {
        const errPayload = { success: false, error: 'Administrative access required' };
        if (typeof cb === "function") cb(errPayload);
        return;
      }

      const snapshot = getPresenceSnapshot();
      if (typeof cb === "function") {
        cb({ success: true, presence: snapshot });
      } else {
        socket.emit("presence-snapshot", snapshot);
      }
    } catch (err) {
      const errPayload = { success: false, error: err.message || 'Authentication failed' };
      if (typeof cb === "function") cb(errPayload);
    }
  });

  // Room & Presence: Displays — strictly resolve registered display; do NOT default to WAIT-01 or arbitrary display
  socket.on("join-display", async (displayId) => {
    if (!displayId || typeof displayId !== 'string' || !displayId.trim()) {
      socket.emit('display-unavailable', {
        code: 'DISPLAY_UNIDENTIFIED',
        message: 'Display screen identity not specified. Please link to a valid registered display ID.'
      });
      console.warn('🛑 Rejected join-display: missing display identity');
      return;
    }

    const targetDisplayId = displayId.trim();
    try {
      let display = await dal.getDisplayById(targetDisplayId);
      if (!display && typeof dal.getAllDisplays === 'function') {
        const all = await dal.getAllDisplays();
        const list = Array.isArray(all) ? all : (all?.displays || []);
        display = list.find(d => d.displayId === targetDisplayId || d.id === targetDisplayId || d.viewToken === targetDisplayId || d.view_token === targetDisplayId);
      }
      if (!display || display.isDeleted) {
        socket.emit('display-unavailable', {
          code: 'DISPLAY_UNAVAILABLE',
          displayId: targetDisplayId,
          message: `Display screen "${targetDisplayId}" is not registered or has been removed.`
        });
        console.warn(`🛑 Rejected join-display for unknown/deleted display "${targetDisplayId}"`);
        return;
      }
      if (display.enabled === false) {
        socket.emit('display-unavailable', {
          code: 'DISPLAY_DISABLED',
          displayId: display.displayId,
          message: 'This waiting display is currently disabled.'
        });
        console.warn(`🛑 Rejected join-display for disabled display "${display.displayId}"`);
        return;
      }

      const canonicalId = display.id;
      const code = display.displayId || null;
      const viewToken = display.viewToken || display.view_token || null;

      socket.join(`display-${canonicalId}`);
      if (code && code !== canonicalId) socket.join(`display-${code}`);
      if (viewToken && viewToken !== code && viewToken !== canonicalId) {
        socket.join(`display-${viewToken}`);
      }

      displayPresenceMap.set(socket.id, {
        displayId: canonicalId,
        canonicalId,
        code,
        viewToken,
        id: canonicalId,
        lastHeartbeat: Date.now()
      });

      // Clear disconnect timers for canonical ID and aliases
      [canonicalId, code, viewToken, displayId].forEach(id => {
        if (id && displayDisconnectTimers.has(id)) {
          clearTimeout(displayDisconnectTimers.get(id));
          displayDisconnectTimers.delete(id);
          console.log(`✅ Display ${id} reconnected — cancelled offline timer`);
        }
      });

      await dal.updateDisplay(display.id, { status: 'online', last_ping: new Date().toISOString() });
      io.emit('display-status-updated', {
        displayId: display.displayId,
        enabled: true,
        status: 'online',
        timestamp: new Date().toISOString()
      });
      console.log(`📺 Display ${canonicalId} (code: ${code || displayId}) joined: ${socket.id}`);
    } catch (err) {
      console.error(`❌ Error marking display ${displayId} online:`, err.message);
    }
  });

  socket.on("display-heartbeat", (displayId) => {
    const presence = displayPresenceMap.get(socket.id);
    if (presence) {
      presence.lastHeartbeat = Date.now();
    }
  });

  socket.on("display-updated", (data) => {
    if (String(socket.data?.user?.role || '').toLowerCase() !== 'admin') {
      return;
    }
    io.emit("display-updated", data);
  });

  socket.on("display-status-updated", (data) => {
    if (String(socket.data?.user?.role || '').toLowerCase() !== 'admin') {
      return;
    }
    io.emit("display-status-updated", data);
  });

  socket.on("join-counter", async (counterPayload) => {
    if (!counterPayload) return;
    const counterId = typeof counterPayload === 'object' && counterPayload !== null
      ? (counterPayload.counterId || counterPayload.id)
      : counterPayload;
    if (!counterId) return;
    try {
      const existingCounter = await dal.getCounterById(counterId);
      const canonicalId = existingCounter?.id || counterId;
      const counterNumber = existingCounter?.counterNumber ? String(existingCounter.counterNumber) : null;

      // Resolve socket user if missing (fixes auth race during reconnection)
      let socketUser = socket.data?.user || null;
      if (!socketUser) {
        const tokenCandidate = (typeof counterPayload === 'object' && counterPayload?.token) ||
          socket.handshake?.auth?.token ||
          (socket.handshake?.headers?.authorization ? socket.handshake.headers.authorization.replace(/^Bearer\s+/i, '') : null);
        if (tokenCandidate && tokenCandidate !== 'null' && tokenCandidate !== 'undefined') {
          const verified = await verifyActiveUserJwt(tokenCandidate);
          if (verified && verified.user) {
            socket.data.user = verified.user;
            socket.data.userId = verified.user.id;
            socketUser = verified.user;
            socket.join(`user-${verified.user.id}`);
          }
        }
      }

      // Authenticated non-admin operators may only subscribe to their assigned counter.
      // Unauthenticated sockets (applicant / waiting displays) remain allowed for display-safe live updates.
      const socketRole = String(socketUser?.role || '').toLowerCase();
      if (socketUser && socketRole !== 'admin') {
        const assignedId = socketUser.counter_id ||
          socketUser.counterId ||
          socketUser.counter?.id ||
          socketUser.counter?._id ||
          (typeof socketUser.counter === 'string' ? socketUser.counter : null);
        if (!assignedId || String(assignedId) !== String(canonicalId)) {
          console.warn(`🛑 Socket join-counter denied: user ${socketUser.username || socketUser.id} cannot join counter ${canonicalId}`);
          socket.emit('counter-join-denied', {
            counterId: canonicalId,
            code: 'INSUFFICIENT_PERMISSIONS',
            message: 'Access denied. You are not authorized to subscribe to this counter.'
          });
          return;
        }
      }

      socket.join(`counter-${canonicalId}`);
      if (counterId && String(counterId).startsWith('counter-') && counterId !== `counter-${canonicalId}`) {
        socket.join(String(counterId));
      }

      // Only authenticated operator sockets for this counter update online presence.
      // Public display joins receive events but must not flip operator presence.
      const isOperatorPresenceJoin = Boolean(
        socketUser &&
        (socketRole === 'admin' ||
          String(socketUser.counter_id || socketUser.counterId || '') === String(canonicalId))
      );

      if (isOperatorPresenceJoin) {
        counterPresenceMap.set(socket.id, {
          counterId: canonicalId,
          canonicalId,
          counterNumber,
          id: canonicalId,
          lastHeartbeat: Date.now()
        });

        // Cancel any pending offline timers strictly for canonical ID
        if (canonicalId && counterDisconnectTimers.has(canonicalId)) {
          const timerData = counterDisconnectTimers.get(canonicalId);
          if (timerData && timerData.timeoutId) {
            clearTimeout(timerData.timeoutId);
          } else {
            clearTimeout(timerData);
          }
          counterDisconnectTimers.delete(canonicalId);
          console.log(`✅ Counter ${canonicalId} reconnected — cancelled offline timer`);
        }

        if (existingCounter) {
          let newStatus = 'active';
          if (existingCounter.enabled === false) {
            newStatus = 'disabled';
          } else if (existingCounter.status === 'break') {
            newStatus = 'break';
          } else if (existingCounter.current_ticket_id || existingCounter.currentTicketId) {
            const currentTicketId = existingCounter.current_ticket_id || existingCounter.currentTicketId;
            const activeTicket = await dal.getTicketById(currentTicketId);
            if (activeTicket && (activeTicket.status === 'called' || activeTicket.status === 'serving')) {
              newStatus = 'serving';
            } else {
              console.log(`⚠️ Stale ticket ${currentTicketId} on counter ${canonicalId} (status: ${activeTicket?.status || 'not_found'}); clearing current_ticket_id`);
              await dal.updateCounter(existingCounter.id, { current_ticket_id: null, status: 'active' });
              newStatus = 'active';
            }
          } else {
            newStatus = 'active';
          }
          await dal.updateCounter(existingCounter.id, { status: newStatus });
          io.emit('counter-status-changed', {
            counterId: existingCounter.id,
            counterNumber: existingCounter.counterNumber,
            status: newStatus,
            online: true,
            timestamp: new Date().toISOString()
          });
        }
      }

      console.log(`🎯 Counter ${canonicalId} (number: ${counterNumber || counterId}) joined: ${socket.id} (operatorPresence=${isOperatorPresenceJoin})`);
    } catch (err) {
      console.error(`❌ Error marking counter ${counterId} online:`, err.message);
    }
  });

  // Counter heartbeat
  socket.on("counter-heartbeat", async (data) => {
    let presence = counterPresenceMap.get(socket.id);
    if (presence) {
      presence.lastHeartbeat = Date.now();
    } else if (data) {
      const counterId = typeof data === 'object' ? (data.counterId || data.id) : data;
      if (counterId) {
        try {
          const existingCounter = await dal.getCounterById(counterId);
          const canonicalId = existingCounter?.id || counterId;
          const counterNumber = existingCounter?.counterNumber ? String(existingCounter.counterNumber) : null;
          let socketUser = socket.data?.user || null;
          if (!socketUser && typeof data === 'object' && data.token) {
            const verified = await verifyActiveUserJwt(data.token);
            if (verified && verified.user) {
              socket.data.user = verified.user;
              socket.data.userId = verified.user.id;
              socketUser = verified.user;
            }
          }
          const socketRole = String(socketUser?.role || '').toLowerCase();
          const isOperatorPresenceJoin = Boolean(
            socketUser &&
            (socketRole === 'admin' ||
              String(socketUser.counter_id || socketUser.counterId || '') === String(canonicalId))
          );
          if (isOperatorPresenceJoin) {
            counterPresenceMap.set(socket.id, {
              counterId: canonicalId,
              canonicalId,
              counterNumber,
              id: canonicalId,
              lastHeartbeat: Date.now()
            });
            if (canonicalId && counterDisconnectTimers.has(canonicalId)) {
              const timerData = counterDisconnectTimers.get(canonicalId);
              if (timerData && timerData.timeoutId) clearTimeout(timerData.timeoutId);
              else clearTimeout(timerData);
              counterDisconnectTimers.delete(canonicalId);
            }
            // Presence came back through a heartbeat (e.g. the socket re-authenticated after a
            // network outage) while the grace timer had already stored 'offline': restore it as
            // join-counter does, so the operator is not left unable to call tickets.
            if (existingCounter && existingCounter.enabled !== false &&
                String(existingCounter.status || '').toLowerCase() === 'offline') {
              const hasTicket = Boolean(existingCounter.current_ticket_id || existingCounter.currentTicketId);
              const restoredStatus = hasTicket ? 'serving' : 'active';
              await dal.updateCounter(existingCounter.id, { status: restoredStatus });
              io.emit('counter-status-changed', {
                counterId: existingCounter.id,
                counterNumber: existingCounter.counterNumber,
                status: restoredStatus,
                online: true,
                timestamp: new Date().toISOString()
              });
              console.log(`✅ Counter ${canonicalId} presence restored by heartbeat — status ${restoredStatus}`);
            }
          }
        } catch (_) { }
      }
    }
  });

  // Room & Presence: Dispensers (Secured with Token Validation & Verified Printing Device Tracking)
  socket.on("join-dispenser", async (dispenserPayload) => {
    // 1. Resolve requested dispenser ID
    const requestedId = (typeof dispenserPayload === 'object' && dispenserPayload !== null)
      ? (dispenserPayload.dispenserId || dispenserPayload.id)
      : dispenserPayload;

    if (!requestedId || (typeof requestedId === 'string' && requestedId.trim() === '')) {
      console.warn(`🛑 [Dispenser] Join rejected: missing dispenserId from socket ${socket.id}`);
      socket.emit('dispenser-join-denied', {
        code: 'DISPENSER_ID_REQUIRED',
        message: 'Dispenser ID is required to join.'
      });
      return;
    }

    const cleanRequestedId = String(requestedId).trim();

    try {
      // 2. Query dispenser from database
      let dispenser = null;
      if (typeof dal.getDispenserById === 'function') {
        try { dispenser = await dal.getDispenserById(cleanRequestedId); } catch (_) { }
      }
      if (!dispenser && typeof dal.getDispenserByCode === 'function') {
        try { dispenser = await dal.getDispenserByCode(cleanRequestedId); } catch (_) { }
      }
      if (!dispenser && typeof dal.getAllDispensers === 'function') {
        try {
          const all = await dal.getAllDispensers();
          const list = Array.isArray(all) ? all : (all?.dispensers || []);
          dispenser = list.find(d => String(d.id) === cleanRequestedId || String(d.dispenserId) === cleanRequestedId);
        } catch (_) { }
      }

      // Reject nonexistent or deleted dispensers before joining rooms or recording presence
      if (!dispenser || dispenser.isDeleted || dispenser.is_deleted) {
        console.warn(`🛑 [Dispenser] Join rejected: Dispenser "${cleanRequestedId}" not found or deleted (socket: ${socket.id})`);
        socket.emit('dispenser-join-denied', {
          dispenserId: cleanRequestedId,
          code: 'DISPENSER_NOT_FOUND',
          message: `Ticket Dispenser "${cleanRequestedId}" not found or has been removed.`
        });
        return;
      }

      // Reject disabled dispensers before joining rooms or recording presence
      if (dispenser.enabled === false || dispenser.status === 'disabled' || dispenser.status === 'inactive') {
        console.warn(`🛑 [Dispenser] Join rejected: Dispenser "${dispenser.dispenserId || cleanRequestedId}" is disabled (socket: ${socket.id})`);
        socket.emit('dispenser-join-denied', {
          dispenserId: cleanRequestedId,
          code: 'DISPENSER_DISABLED',
          message: `Ticket Dispenser "${dispenser.dispenserId || cleanRequestedId}" is currently disabled by administrator.`
        });
        return;
      }

      // 3. Authenticate and validate session/device token against the requested dispenser
      const canonicalId = String(dispenser.id);
      const code = dispenser.dispenserId ? String(dispenser.dispenserId) : null;

      const tokenCandidate = (typeof dispenserPayload === 'object' && dispenserPayload !== null && (dispenserPayload.token || dispenserPayload.deviceToken)) ||
        socket.handshake?.auth?.token ||
        socket.handshake?.auth?.deviceToken ||
        (socket.handshake?.headers?.authorization ? socket.handshake.headers.authorization.replace(/^Bearer\s+/i, '') : null);

      let isAuthorized = false;
      let authenticatedUser = socket.data?.user || null;
      let authType = null;

      // Check device token / device login token
      const dispDeviceToken = dispenser.deviceToken || dispenser.device_token || null;
      const dispDeviceLoginToken = dispenser.deviceLoginToken || dispenser.device_login_token || null;

      if (tokenCandidate && (
        (dispDeviceToken && String(tokenCandidate).trim() === String(dispDeviceToken).trim()) ||
        (dispDeviceLoginToken && String(tokenCandidate).trim() === String(dispDeviceLoginToken).trim())
      )) {
        isAuthorized = true;
        authType = 'device_token';
      }

      // Validate JWT token candidate
      if (!isAuthorized && tokenCandidate && tokenCandidate !== 'null' && tokenCandidate !== 'undefined') {
        try {
          const secret = getJwtSecret();
          const decoded = jwt.verify(String(tokenCandidate).trim(), secret, { algorithms: ['HS256'] });
          if (decoded && decoded.userId) {
            const user = await dal.getUserById(decoded.userId, { skipCache: true });
            if (user && user.isActive !== false && user.is_active !== false && !user.isDeleted && !user.is_deleted) {
              const role = String(user.role || decoded.role || '').toLowerCase();
              if (role === 'admin') {
                isAuthorized = true;
                authType = 'jwt_admin';
                authenticatedUser = user;
              } else if (role === 'dispenser' || role === 'reception') {
                const userDispId = String(user.dispenser_id || user.dispenserId || user.dispenser?.id || decoded.dispenserId || '').toLowerCase();
                const userDispCode = String(user.dispenser?.dispenserId || decoded.dispenserCode || '').toLowerCase();

                const matchesThisDispenser = (
                  (userDispId && (userDispId === canonicalId.toLowerCase() || (code && userDispId === code.toLowerCase()))) ||
                  (userDispCode && code && userDispCode === code.toLowerCase()) ||
                  (userDispCode && userDispCode === canonicalId.toLowerCase())
                );

                if (matchesThisDispenser) {
                  isAuthorized = true;
                  authType = 'jwt_dispenser';
                  authenticatedUser = user;
                } else {
                  console.warn(`🛑 [Dispenser] Join denied: User ${user.username} (assigned to "${userDispCode || userDispId}") tried to join dispenser "${code || canonicalId}"`);
                }
              }
            }
          }
        } catch (_) { }
      }

      // Check pre-authenticated socket.data.user
      if (!isAuthorized && socket.data?.user) {
        const user = socket.data.user;
        const role = String(user.role || '').toLowerCase();
        if (role === 'admin') {
          isAuthorized = true;
          authType = 'jwt_admin';
          authenticatedUser = user;
        } else if (role === 'dispenser' || role === 'reception') {
          const userDispId = String(user.dispenser_id || user.dispenserId || user.dispenser?.id || '').toLowerCase();
          const userDispCode = String(user.dispenser?.dispenserId || '').toLowerCase();
          if (
            (userDispId && (userDispId === canonicalId.toLowerCase() || (code && userDispId === code.toLowerCase()))) ||
            (userDispCode && code && userDispCode === code.toLowerCase())
          ) {
            isAuthorized = true;
            authType = 'jwt_dispenser';
            authenticatedUser = user;
          }
        }
      }

      // Reject unauthorized dispensers before joining rooms or recording presence!
      if (!isAuthorized) {
        console.warn(`🛑 [Dispenser] Join rejected: Unauthorized attempt to join dispenser "${code || canonicalId}" from socket ${socket.id}`);
        socket.emit('dispenser-join-denied', {
          dispenserId: cleanRequestedId,
          code: 'UNAUTHORIZED_DISPENSER',
          message: `Access denied. Sockets must present an authenticated session or device token authorized for dispenser "${code || canonicalId}".`
        });
        return;
      }

      // 4. Authorized: NOW join rooms and record presence
      socket.join("dispenser-room");
      socket.join(`dispenser-${canonicalId}`);
      if (code && code !== canonicalId) socket.join(`dispenser-${code}`);

      // Extract verified printing device attributes
      const isPrintingCapable = typeof dispenserPayload === 'object' && dispenserPayload !== null
        ? Boolean(dispenserPayload.isPrintingCapable || dispenserPayload.isPrintingDevice || dispenserPayload.hasLocalPrinter || dispenserPayload.hasPrinter)
        : false;

      const clientType = typeof dispenserPayload === 'object' && dispenserPayload !== null && dispenserPayload.clientType
        ? String(dispenserPayload.clientType)
        : 'unknown';

      const reportedPrinter = typeof dispenserPayload === 'object' && dispenserPayload !== null && dispenserPayload.printerName
        ? String(dispenserPayload.printerName)
        : null;

      const verifiedPrintingDevice = Boolean(
        isPrintingCapable ||
        clientType === 'electron' ||
        clientType === 'hardware_bridge' ||
        (reportedPrinter && reportedPrinter.trim().length > 0)
      );

      dispenserPresenceMap.set(socket.id, {
        dispenserId: canonicalId,
        canonicalId,
        code,
        id: canonicalId,
        authType,
        userId: authenticatedUser?.id || null,
        isPrintingCapable,
        clientType,
        reportedPrinter,
        verifiedPrintingDevice,
        joinedAt: Date.now(),
        lastHeartbeat: Date.now()
      });

      // Cancel any pending offline timers
      [canonicalId, code, cleanRequestedId].forEach(id => {
        if (id && dispenserDisconnectTimers.has(id)) {
          clearTimeout(dispenserDisconnectTimers.get(id));
          dispenserDisconnectTimers.delete(id);
          console.log(`✅ Dispenser ${id} reconnected — cancelled offline timer`);
        }
      });

      if (dispenser && dispenser.enabled !== false) {
        await dal.updateDispenser(dispenser.id, { status: 'online', last_ping: new Date().toISOString() });
        io.emit('dispenser-status-updated', {
          dispenserId: dispenser.dispenserId,
          enabled: true,
          status: 'online',
          timestamp: new Date().toISOString()
        });
      }
      console.log(`🎫 Dispenser ${canonicalId} (code: ${code || cleanRequestedId}) authorized & joined: ${socket.id} (verifiedPrinter: ${verifiedPrintingDevice})`);
      socket.emit('dispenser-join-confirmed', {
        dispenserId: canonicalId,
        code,
        status: 'online',
        verifiedPrintingDevice
      });
    } catch (err) {
      console.error(`❌ Error in join-dispenser for ${requestedId}:`, err.message);
      socket.emit('dispenser-join-denied', {
        dispenserId: requestedId,
        code: 'INTERNAL_ERROR',
        message: err.message
      });
    }
  });

  socket.on("dispenser-heartbeat", (heartbeatPayload) => {
    const presence = dispenserPresenceMap.get(socket.id);
    if (presence) {
      presence.lastHeartbeat = Date.now();
      if (typeof heartbeatPayload === 'object' && heartbeatPayload !== null) {
        if (heartbeatPayload.isPrintingCapable !== undefined) {
          presence.isPrintingCapable = Boolean(heartbeatPayload.isPrintingCapable);
        }
        if (heartbeatPayload.clientType) {
          presence.clientType = String(heartbeatPayload.clientType);
        }
        if (heartbeatPayload.printerName) {
          presence.reportedPrinter = String(heartbeatPayload.printerName);
        }
        if (presence.isPrintingCapable || presence.clientType === 'electron' || presence.clientType === 'hardware_bridge' || presence.reportedPrinter) {
          presence.verifiedPrintingDevice = true;
        }
      }
    }
  });

  socket.on("dispenser-printer-result", (data) => {
    const isKnownDispenser = dispenserPresenceMap.has(socket.id);
    const socketRole = String(socket.data?.user?.role || '').toLowerCase();
    if (!isKnownDispenser && socketRole !== 'admin' && socketRole !== 'dispenser') {
      return;
    }
    if (data && data.requestId) {
      dispenserPrinterCheckEmitter.emit(`result-${data.requestId}`, data);
    }
  });

  socket.on("dispenser-test-print-result", (data) => {
    if (!data || !data.requestId) return;
    const pending = pendingDispenserTestPrints.get(data.requestId);
    if (!pending) {
      console.warn(`⚠️ [TestPrint] Result received for unknown/expired request: ${data.requestId}`);
      return;
    }
    // Accept acknowledgements only from that selected socket for its pending request
    if (socket.id !== pending.targetSocketId) {
      console.warn(`🛑 [TestPrint] SECURITY: Rejected forged/mismatched acknowledgement for request ${data.requestId} from unauthorized socket ${socket.id} (expected ${pending.targetSocketId})`);
      return;
    }
    pendingDispenserTestPrints.delete(data.requestId);
    dispenserTestPrintEmitter.emit(`result-${data.requestId}`, data);
  });

  socket.on("join-department", (departmentId) => {
    socket.join(`department-${departmentId}`);
  });

  socket.on("join-auto-call", () => {
    socket.join("auto-call-system");
  });

  // ✅ WAITING SCREEN JOINING — validate display identity; do NOT default to WAIT-01 or arbitrary display
  socket.on("join-waiting-screen", async (screenId) => {
    if (!screenId || typeof screenId !== 'string' || !screenId.trim()) {
      socket.emit('display-unavailable', {
        code: 'DISPLAY_UNIDENTIFIED',
        message: 'Display screen identity not specified. Please link to a valid registered display ID.'
      });
      console.warn('🛑 Rejected join-waiting-screen: missing screenId');
      return;
    }

    const targetDisplayId = screenId.trim();
    socket.join("waiting-screens");

    try {
      let display = await dal.getDisplayById(targetDisplayId);
      if (!display && typeof dal.getAllDisplays === 'function') {
        const all = await dal.getAllDisplays();
        const list = Array.isArray(all) ? all : (all?.displays || []);
        display = list.find(d => d.displayId === targetDisplayId || d.id === targetDisplayId || d.viewToken === targetDisplayId || d.view_token === targetDisplayId);
      }
      if (!display || display.isDeleted) {
        socket.emit('display-unavailable', {
          code: 'DISPLAY_UNAVAILABLE',
          displayId: targetDisplayId,
          message: `Display screen "${targetDisplayId}" is not registered or has been removed.`
        });
        console.warn(`🛑 Rejected join-waiting-screen for unknown/deleted "${targetDisplayId}"`);
        return;
      }
      if (display.enabled === false) {
        socket.emit('display-unavailable', {
          code: 'DISPLAY_DISABLED',
          displayId: display.displayId,
          message: 'This waiting display is currently disabled.'
        });
        console.warn(`🛑 Rejected join-waiting-screen for disabled "${display.displayId}"`);
        return;
      }

      const canonicalId = display.id;
      const code = display.displayId || null;
      const viewToken = display.viewToken || display.view_token || null;

      socket.join(`display-${canonicalId}`);
      if (code && code !== canonicalId) socket.join(`display-${code}`);
      if (viewToken && viewToken !== code && viewToken !== canonicalId) {
        socket.join(`display-${viewToken}`);
      }

      displayPresenceMap.set(socket.id, {
        displayId: canonicalId,
        canonicalId,
        code,
        viewToken,
        id: canonicalId,
        lastHeartbeat: Date.now()
      });

      [canonicalId, code, viewToken, targetDisplayId].forEach(id => {
        if (id && displayDisconnectTimers.has(id)) {
          clearTimeout(displayDisconnectTimers.get(id));
          displayDisconnectTimers.delete(id);
          console.log(`✅ Waiting Display ${id} reconnected — cancelled offline timer`);
        }
      });

      await dal.updateDisplay(display.id, { status: 'online', last_ping: new Date().toISOString() });
      io.emit('display-status-updated', {
        displayId: display.displayId,
        enabled: true,
        status: 'online',
        timestamp: new Date().toISOString()
      });
    } catch (err) {
      console.error(`❌ Error marking display ${targetDisplayId} online:`, err.message);
    }

    console.log(
      `📺 Waiting screen ${targetDisplayId} joined centralized system: ${socket.id}`
    );

    socket.emit("centralized-system-ready", {
      message: "Connected to centralized database system",
      status: "ready",
      screenId: targetDisplayId,
    });
  });

  socket.on("waiting-screen-ready", async (data) => {
    const rawId = typeof data === 'string' ? data.trim() : (data?.screenId ? String(data.screenId).trim() : null);
    if (!rawId) {
      console.warn('⚠️ waiting-screen-ready emitted without valid screenId; ignored');
      return;
    }
    const screenId = rawId;
    console.log(`✅ Waiting screen ready: ${screenId}`);
    socket.join("active-waiting-screens");
    socket.join(`display-${screenId}`);
    displayPresenceMap.set(socket.id, { displayId: screenId, lastHeartbeat: Date.now() });
    try {
      const display = await dal.getDisplayById(screenId);
      if (display && display.enabled !== false) {
        await dal.updateDisplay(display.id, { status: 'online', last_ping: new Date().toISOString() });
        io.emit('display-status-updated', {
          displayId: display.displayId,
          enabled: display.enabled !== false,
          status: 'online',
          timestamp: new Date().toISOString()
        });
      }
    } catch (e) { }
  });

  // ✅ FIXED: AUTO-RECOVERY SYSTEM (Admin authenticated only)
  socket.on("request-system-recovery", () => {
    if (String(socket.data?.user?.role || '').toLowerCase() !== 'admin') {
      socket.emit("system-recovered", {
        success: false,
        code: "ADMIN_REQUIRED",
        message: "Administrator authentication is required to trigger system recovery."
      });
      return;
    }
    console.log(`🔄 System recovery requested by admin socket: ${socket.id}`);

    const clearedPrints = printingSystem.clearQueue();
    printingSystem.resetBrowserQueue();
    const clearedVoice = centralizedVoiceSystem.clearVoiceQueue();

    socket.emit("system-recovered", {
      success: true,
      message: `System recovered. Cleared ${clearedPrints} prints, ${clearedVoice} voice announcements.`,
      timestamp: new Date().toISOString(),
    });

    console.log(`✅ System recovery completed for: ${socket.id}`);
  });

  // Print status updates
  socket.on("get-print-status", () => {
    const status = printingSystem.getStatus();
    socket.emit("print-status-update", status);
  });

  // ✅ CENTRALIZED: CALL REQUEST FROM COUNTER PC - STORES IN DATABASE
  socket.on("request-voice-call", async (data) => {
    try {
      console.log("🎯 CENTRALIZED CALL REQUEST from Counter:", {
        ticket: data.ticket?.ticketNumber,
        counter: data.counter?.counterNumber,
        isRecall: false,
        source: "counter_pc",
      });

      if (!data.ticket || !data.counter) {
        socket.emit("call-request-error", {
          error: "Missing ticket or counter data",
          ticketNumber: data.ticket?.ticketNumber,
        });
        return;
      }

      // ✅ STORE IN CENTRALIZED DATABASE for waiting screens to process
      const storedRequest = await centralizedSystem.storeCallRequest({
        ...data,
        isRecall: false,
        source: `counter_${socket.id}`,
      });

      socket.emit("call-request-stored", {
        requestId: storedRequest.id || storedRequest._id,
        ticketNumber: data.ticket.ticketNumber,
        status: "stored_in_database",
        message:
          "Call request stored. Waiting screen will process it automatically.",
      });

      console.log("✅ CENTRALIZED: Call request stored in database");

      // ✅ IMMEDIATE PROCESSING: Process directly instead of waiting for database query
      try {
        console.log("🚀 IMMEDIATE: Processing call announcement directly");

        await centralizedVoiceSystem.playUrduAnnouncement(
          data.ticket.ticketNumber,
          data.counter.counterNumber,
          false, // isRecall
          {
            departmentId: data.ticket?.department_id || data.ticket?.departmentId || data.counter?.department_id || data.counter?.departmentId,
            departmentName: data.ticket?.department?.name || data.counter?.department?.name,
            counterId: data.counter?.id || data.counter?._id,
            language: data.language || null
          }
        );

        // Update database for call
        if (data.ticket.id || data.ticket._id) {
          await ultraFastQueueSystem.updateDatabaseForCall(data.ticket, data.counter);
        }

        // Mark request as completed
        if (storedRequest.id || storedRequest._id) {
          await dal.client
            .from('temporary_call_requests')
            .update({
              status: "completed",
              completed_at: new Date().toISOString(),
            })
            .eq('id', storedRequest.id || storedRequest._id);
        }

        console.log("✅ IMMEDIATE: Call announcement processed successfully");

        // Also trigger regular processing to catch any edge cases
        setTimeout(async () => {
          await centralizedSystem.processPendingRequests();
        }, 1000);
      } catch (error) {
        console.error("❌ IMMEDIATE: Error processing call directly:", error);
        // Fallback to regular processing
        setTimeout(async () => {
          await centralizedSystem.processPendingRequests();
        }, 1000);
      }
    } catch (error) {
      console.error("❌ Error storing call request:", error);
      socket.emit("call-request-error", {
        error: error.message,
        ticketNumber: data.ticket?.ticketNumber,
      });
    }
  });

  // Legacy socket recall → authoritative HTTP-equivalent path (fn_recall_ticket).
  // Never announce client-supplied ticket numbers — they can be stale vs DB.
  socket.on("request-voice-recall", async (data) => {
    try {
      const counterId = data.counter?.id || data.counter?._id || data.counterId;
      console.log("🎯 CENTRALIZED RECALL REQUEST from Counter:", {
        counterId,
        clientTicketHint: data.ticket?.ticketNumber || null,
        isRecall: true,
        source: "counter_pc",
      });

      if (!counterId) {
        socket.emit("recall-request-error", {
          error: "Missing counter id",
          ticketNumber: data.ticket?.ticketNumber,
        });
        return;
      }

      const requestId =
        data.requestId ||
        `socket-recall-${counterId}-${Date.now()}-${Math.random().toString(36).substr(2, 8)}`;
      const actorName = data.actorName || data.username || "socket";
      const { RECALL_COOLDOWN_DURATION_MS } = require("./utils/counterCooldown");
      const result = await dal.recallTicket(
        counterId,
        actorName,
        requestId,
        RECALL_COOLDOWN_DURATION_MS
      );

      if (!result || !result.ticket) {
        socket.emit("recall-request-error", {
          error: "No active ticket to recall on this counter",
          code: "NO_ACTIVE_TICKET",
        });
        return;
      }

      const ticket = result.ticket;
      const counter = result.counter;
      const ticketNumber = String(ticket.ticketNumber || ticket.ticket_number || "").toUpperCase();
      const counterNumber = counter?.counterNumber;
      const callCount = ticket.call_count || ticket.callCount || 1;
      const attentionEventId = result.idempotentReplay
        ? `${ticket.id}-recall-${callCount}-idempotent-${requestId}`
        : `${ticket.id}-recall-${callCount}-${Date.now()}`;
      const resolvedDeptId =
        ticket.department_id ||
        ticket.departmentId ||
        counter?.department_id ||
        counter?.departmentId;

      const publicRecallPayload = {
        eventId: attentionEventId,
        announcementId: attentionEventId,
        attentionEventId,
        eventType: "RECALL",
        isRecall: true,
        ticketId: ticket.id || ticket._id,
        ticketNumber,
        ticketPrefix: (ticketNumber.match(/^([A-Z]+)/) || [])[1] || null,
        departmentId: resolvedDeptId || null,
        counterId,
        counterNumber,
        timestamp: new Date().toISOString(),
        ticket: { ...ticket, ticketNumber, isRecall: true },
        counter,
        requestId,
        idempotentReplay: Boolean(result.idempotentReplay),
      };

      if (io) {
        io.emit("token-recalled", publicRecallPayload);
        io.emit("ticket-recalled", publicRecallPayload);
        io.to(`counter-${counterId}`).emit("counter-ticket-recalled", publicRecallPayload);
      }

      socket.emit("recall-request-stored", {
        requestId,
        ticketNumber,
        status: "completed_authoritative",
        message: "Recall applied via database for this counter's current ticket.",
      });

      if (!result.idempotentReplay && centralizedVoiceSystem) {
        await centralizedVoiceSystem.playUrduAnnouncement(
          ticketNumber,
          counterNumber,
          true,
          {
            announcementId: attentionEventId,
            departmentId: resolvedDeptId,
            departmentName: ticket.department?.name || counter?.department?.name,
            counterId,
            language: data.language || null,
          }
        );
      }

      console.log(`✅ Authoritative socket recall: ${ticketNumber} @ counter ${counterNumber}`);
    } catch (error) {
      console.error("❌ Error in authoritative socket recall:", error);
      socket.emit("recall-request-error", {
        error: error.message,
        ticketNumber: data.ticket?.ticketNumber,
      });
    }
  });

  // ✅ ADDED: ULTRA-FAST DIRECT VOICE CALL (for single PC setup)
  socket.on("request-direct-voice-call", async (data) => {
    try {
      const counterId = data.counter?.id || data.counter?._id;
      console.log("🎯 ULTRA-FAST DIRECT CALL REQUEST:", {
        ticket: data.ticket?.ticketNumber,
        counter: data.counter?.counterNumber,
      });

      const request = await ultraFastQueueSystem.addToCounterQueue(
        counterId,
        {
          ...data,
          isRecall: false,
        }
      );

      if (request._id === "duplicate") {
        socket.emit("call-request-received", {
          requestId: "duplicate",
          ticketNumber: data.ticket.ticketNumber,
          status: "duplicate_skipped",
          message: "First call was already made recently",
        });
        return;
      }

      socket.emit("call-request-received", {
        requestId: request.id,
        ticketNumber: data.ticket.ticketNumber,
        status: "queued",
        queuePosition:
          ultraFastQueueSystem.getQueueStatus(counterId).queueLength || 0,
        system: "ultra_fast_queue_system",
      });
    } catch (error) {
      console.error("❌ Error processing direct call request:", error);
      socket.emit("call-request-error", {
        error: error.message,
        ticketNumber: data.ticket?.ticketNumber,
      });
    }
  });

  // Ultra-fast direct recall → authoritative DB recall for THIS counter only
  socket.on("request-direct-recall", async (data) => {
    try {
      const counterId = data.counter?.id || data.counter?._id || data.counterId;
      console.log("🎯 ULTRA-FAST DIRECT RECALL REQUEST:", {
        counterId,
        clientTicketHint: data.ticket?.ticketNumber || null,
      });
      if (!counterId) {
        socket.emit("recall-request-error", {
          error: "Missing counter id",
          ticketNumber: data.ticket?.ticketNumber,
        });
        return;
      }

      const result = await ultraFastQueueSystem.updateDatabaseForRecall(
        { id: counterId, counterNumber: data.counter?.counterNumber },
        { actorName: data.actorName || "direct-recall", requestId: data.requestId }
      );
      if (!result || !result.ticket) {
        socket.emit("recall-request-error", {
          error: "No active ticket to recall on this counter",
          code: "NO_ACTIVE_TICKET",
        });
        return;
      }

      const ticketNumber = String(
        result.ticket.ticketNumber || result.ticket.ticket_number || ""
      ).toUpperCase();
      if (!result.idempotentReplay && centralizedVoiceSystem) {
        await centralizedVoiceSystem.playUrduAnnouncement(
          ticketNumber,
          result.counter?.counterNumber,
          true,
          {
            announcementId: `${result.ticket.id}-recall-direct-${Date.now()}`,
            departmentId:
              result.ticket.department_id ||
              result.ticket.departmentId ||
              result.counter?.department_id,
            counterId,
            language: data.language || null,
          }
        );
      }

      socket.emit("recall-request-received", {
        requestId: data.requestId || null,
        ticketNumber,
        status: "completed_authoritative",
        message: "Recall applied for this counter's current ticket",
        system: "ultra_fast_queue_system",
      });
    } catch (error) {
      console.error("❌ Error processing direct recall request:", error);
      socket.emit("recall-request-error", {
        error: error.message,
        ticketNumber: data.ticket?.ticketNumber,
      });
    }
  });

  // ✅ MANUAL PROCESSING TRIGGER
  socket.on("process-pending-requests", async () => {
    console.log("🔄 Manual processing triggered by client");
    await centralizedSystem.processPendingRequests();
  });

  // ✅ REQUEST CENTRALIZED SYSTEM STATUS
  socket.on("get-centralized-status", async () => {
    try {
      const status = await centralizedSystem.getSystemStatus();
      socket.emit("centralized-status-update", status);
    } catch (error) {
      console.error("Error getting centralized status:", error);
    }
  });

  // ✅ LISTEN FOR CENTRALIZED ANNOUNCEMENTS
  socket.on("join-centralized-system", () => {
    console.log(`🔊 Client joined centralized system: ${socket.id}`);
    socket.emit("centralized-system-ready", {
      message: "Connected to centralized database system",
      status: "ready",
    });
  });

  // Complete ticket (secured with token / presence verification)
  socket.on("complete-token", async ({ counterId, ticketId, token }) => {
    try {
      if (!counterId) {
        return socket.emit("complete-error", { counterId, error: "counterId is required" });
      }

      // Authorization guard: Require valid auth token or matching socket presence
      let authorized = false;
      const presence = counterPresenceMap.get(socket.id);
      if (presence && (presence.id === counterId || presence.canonicalId === counterId)) {
        authorized = true;
      } else if (token) {
        try {
          const decoded = jwt.verify(token, getJwtSecret(), { algorithms: ['HS256'] });
          if (decoded && (decoded.role === 'admin' || decoded.counterId === counterId)) {
            authorized = true;
          }
        } catch (e) {
          authorized = false;
        }
      }

      if (!authorized) {
        console.warn(`⛔ Unauthorized attempt to complete token for counter ${counterId} from socket ${socket.id}`);
        return socket.emit("complete-error", {
          counterId,
          error: "Unauthorized: Counter control requires authenticated session for this desk",
          code: "UNAUTHORIZED"
        });
      }

      const result = await dal.completeTicket(counterId, "socket_user");
      if (result && result.ticket) {
        const { ticket, counter: updatedCounter } = result;
        const targetDeptId = ticket.departmentId || ticket.department?.id || counterId;
        const waitingCount = await dal.getWaitingCount(targetDeptId);

        io.emit("token-completed", {
          ticket,
          counter: updatedCounter,
        });

        emitPublicCounterUpdated(io, updatedCounter);
        io.emit("queue-count-updated", {
          departmentId: targetDeptId ? targetDeptId.toString() : '',
          waitingCount,
          timestamp: new Date().toISOString(),
        });

        io.to(`counter-${counterId}`).emit("counter-ticket-completed", {
          ticket,
          counter: updatedCounter,
          queueCount: waitingCount,
        });

        // Target counter update
        socket.emit("reload-counter-data", { counterId });

        console.log(
          `✅ Ticket ${ticket.ticketNumber} completed by Counter ${updatedCounter?.counterNumber || counterId}`
        );
      }
    } catch (error) {
      console.error("Error completing token via socket:", error);
      socket.emit("complete-error", { counterId, error: error.message });
    }
  });

  // Manual reload
  socket.on("request-counter-reload", (counterId) => {
    socket.emit("reload-counter-data", { counterId });
  });

  socket.on("request-full-reload", () => {
    console.log(`🔄 Full page reload requested by: ${socket.id}`);
    socket.emit("full-page-reload");
  });

  // Voice queue status
  socket.on("voice-announcement-completed", (payload = {}) => {
    try {
      if (
        centralizedVoiceSystem &&
        typeof centralizedVoiceSystem.notifyClientAnnouncementCompleted === "function"
      ) {
        centralizedVoiceSystem.notifyClientAnnouncementCompleted(payload || {});
      }
    } catch (err) {
      console.warn("voice-announcement-completed handler error:", err.message);
    }
  });

  socket.on("get-voice-queue-status", () => {
    const status = centralizedVoiceSystem.getVoiceQueueStatus();
    socket.emit("voice-queue-status-update", status);
  });

  // ✅ VOICE SYSTEM STATS
  socket.on("get-voice-stats", () => {
    const stats = centralizedVoiceSystem.getSystemStats();
    socket.emit("voice-stats-update", stats);
  });

  // ✅ SCAN AUDIO FILES
  socket.on("scan-audio-files", () => {
    const files = centralizedVoiceSystem.scanAudioFiles();
    socket.emit("audio-files-scanned", files);
  });

  // ✅ AUTO-RELOAD STATUS
  socket.on("get-auto-reload-status", () => {
    const status = {
      voiceSystem: centralizedVoiceSystem.getSystemStats(),
      queueSystem: ultraFastQueueSystem.getSystemStats(),
      printingSystem: printingSystem.getStatus(),
      centralizedSystem: "ACTIVE",
      autoReload: {
        enabled: true,
        interval: 20000,
        lastAnnouncement: centralizedVoiceSystem.lastAnnouncementTime,
      },
    };
    socket.emit("auto-reload-status-update", status);
  });

  // ✅ DATABASE UPDATED NOTIFICATION (Targeted)
  socket.on("database-updated", () => {
    console.log("🔄 Database update notification received");
  });

  // ✅ RELOAD DISPLAY DATA
  socket.on("reload-display-data", () => {
    console.log("🔄 Reloading display data for all waiting screens");
    io.to("waiting-screens").emit("reload-display-data");
  });

  // ✅ NEW: REQUEST IMMEDIATE COUNTER UPDATE
  socket.on("request-immediate-counter-update", async (counterId) => {
    try {
      console.log(`🔄 Immediate counter update requested for: ${counterId}`);

      const counter = await dal.getCounterById(counterId);

      if (counter) {
        socket.emit("counter-immediate-update", {
          counter: counter,
          activeTicket: counter.currentTicket,
          timestamp: new Date().toISOString(),
        });
        console.log(`✅ Immediate update sent for counter: ${counterId}`);
      }
    } catch (error) {
      console.error("❌ Error in immediate counter update:", error);
    }
  });

  socket.on("disconnect", async (reason) => {
    console.log(`🔌 Client disconnected: ${socket.id} - Reason: ${reason}`);

    // 1. Check if this socket was a counter
    const counterPresence = counterPresenceMap.get(socket.id);
    if (counterPresence) {
      const { canonicalId, counterNumber, counterId } = counterPresence;
      const targetId = canonicalId || counterId;
      counterPresenceMap.delete(socket.id);

      // Check if another socket is still connected for this exact counter desk (strictly by canonicalId)
      const stillConnected = Array.from(counterPresenceMap.values()).some(
        p => targetId && p.canonicalId === targetId
      );

      if (!stillConnected) {
        console.log(`⏳ Counter ${targetId} disconnected — starting ${COUNTER_OFFLINE_GRACE_SECONDS}s grace period`);

        const timerEpoch = Date.now();
        const timeoutId = setTimeout(async () => {
          const currentTimer = counterDisconnectTimers.get(targetId);
          // If a newer timer was registered, or timer was cleared, abort
          if (!currentTimer || currentTimer.epoch !== timerEpoch) {
            return;
          }
          counterDisconnectTimers.delete(targetId);

          const reconnected = Array.from(counterPresenceMap.values()).some(
            p => targetId && p.canonicalId === targetId
          );

          if (!reconnected) {
            console.log(`📴 Counter ${targetId} marked OFFLINE after grace period`);
            try {
              const counter = await dal.getCounterById(targetId);
              if (counter && counter.enabled !== false && counter.status !== 'disabled') {
                const isServing = Boolean(counter.current_ticket_id || counter.currentTicketId || counter.currentTicket);
                if (isServing) {
                  // Keep status as 'serving' so operational ticket state is never corrupted or cleared, but mark online: false
                  io.emit('counter-status-changed', {
                    counterId: counter.id,
                    counterNumber: counter.counterNumber,
                    status: 'serving',
                    online: false,
                    timestamp: new Date().toISOString()
                  });
                } else if (counter.status === 'break') {
                  // Keep operational status as 'break' - do not confuse break with network presence
                  io.emit('counter-status-changed', {
                    counterId: counter.id,
                    counterNumber: counter.counterNumber,
                    status: 'break',
                    online: false,
                    timestamp: new Date().toISOString()
                  });
                } else {
                  await dal.updateCounter(counter.id, { status: 'offline' });
                  io.emit('counter-status-changed', {
                    counterId: counter.id,
                    counterNumber: counter.counterNumber,
                    status: 'offline',
                    online: false,
                    timestamp: new Date().toISOString()
                  });
                }
              }
            } catch (err) {
              console.error(`❌ Error marking counter ${targetId} offline:`, err.message);
            }
          }
        }, COUNTER_OFFLINE_GRACE_SECONDS * 1000);

        counterDisconnectTimers.set(targetId, { timeoutId, epoch: timerEpoch });
      }
    }

    // 2. Check if this socket was a dispenser
    const dispenserPresence = dispenserPresenceMap.get(socket.id);
    if (dispenserPresence) {
      const { canonicalId, code, dispenserId } = dispenserPresence;
      const targetId = canonicalId || dispenserId;
      dispenserPresenceMap.delete(socket.id);

      const stillConnected = Array.from(dispenserPresenceMap.values()).some(
        p => (targetId && (p.canonicalId === targetId || p.dispenserId === targetId)) ||
          (code && p.code === code)
      );

      if (!stillConnected) {
        console.log(`⏳ Dispenser ${targetId} disconnected — starting ${DISPENSER_OFFLINE_GRACE_SECONDS}s grace period`);
        const timer = setTimeout(async () => {
          dispenserDisconnectTimers.delete(targetId);
          if (code) dispenserDisconnectTimers.delete(code);

          const reconnected = Array.from(dispenserPresenceMap.values()).some(
            p => (targetId && (p.canonicalId === targetId || p.dispenserId === targetId)) ||
              (code && p.code === code)
          );

          if (!reconnected) {
            console.log(`📴 Dispenser ${targetId} marked OFFLINE after grace period`);
            try {
              const dispenser = await dal.getDispenserById(targetId);
              if (dispenser && dispenser.enabled !== false && !dispenser.isDeleted) {
                await dal.updateDispenser(dispenser.id, { status: 'offline' });
                io.emit('dispenser-status-updated', {
                  dispenserId: dispenser.dispenserId,
                  enabled: dispenser.enabled !== false,
                  status: 'offline',
                  timestamp: new Date().toISOString()
                });
              }
            } catch (err) {
              console.error(`❌ Error marking dispenser ${targetId} offline:`, err.message);
            }
          }
        }, DISPENSER_OFFLINE_GRACE_SECONDS * 1000);

        dispenserDisconnectTimers.set(targetId, timer);
        if (code) dispenserDisconnectTimers.set(code, timer);
      }
    }

    // 3. Check if this socket was a display
    const displayPresence = displayPresenceMap.get(socket.id);
    if (displayPresence) {
      const { canonicalId, code, displayId } = displayPresence;
      const targetId = canonicalId || displayId;
      displayPresenceMap.delete(socket.id);

      const stillConnected = Array.from(displayPresenceMap.values()).some(
        p => (targetId && (p.canonicalId === targetId || p.displayId === targetId)) ||
          (code && p.code === code)
      );

      if (!stillConnected) {
        console.log(`⏳ Display ${targetId} disconnected — starting ${DISPLAY_OFFLINE_GRACE_SECONDS}s grace period`);
        const timer = setTimeout(async () => {
          displayDisconnectTimers.delete(targetId);
          if (code) displayDisconnectTimers.delete(code);

          const reconnected = Array.from(displayPresenceMap.values()).some(
            p => (targetId && (p.canonicalId === targetId || p.displayId === targetId)) ||
              (code && p.code === code)
          );

          if (!reconnected) {
            console.log(`📴 Display ${targetId} marked OFFLINE after grace period`);
            try {
              const display = await dal.getDisplayById(targetId);
              if (display && display.enabled !== false && !display.isDeleted) {
                await dal.updateDisplay(display.id, { status: 'offline' });
                io.emit('display-status-updated', {
                  displayId: display.displayId,
                  enabled: display.enabled !== false,
                  status: 'offline',
                  timestamp: new Date().toISOString()
                });
              }
            } catch (err) {
              console.error(`❌ Error marking display ${targetId} offline:`, err.message);
            }
          }
        }, DISPLAY_OFFLINE_GRACE_SECONDS * 1000);

        displayDisconnectTimers.set(targetId, timer);
        if (code) displayDisconnectTimers.set(code, timer);
      }
    }
  });
});

// ✅ FIXED: URDU VOICE ANNOUNCEMENT GENERATION
function getUrduAnnouncementMessage(ticketNumber, counterNumber, isRecall) {
  const convertToUrduPronunciation = (text) => {
    if (!text) return text;

    let result = "";

    for (let i = 0; i < text.length; i++) {
      const char = text[i];

      switch (char.toUpperCase()) {
        case "A":
          result += "ای ";
          break;
        case "B":
          result += "بی ";
          break;
        case "C":
          result += "سی ";
          break;
        case "D":
          result += "ڈی ";
          break;
        case "E":
          result += "ای ";
          break;
        case "F":
          result += "ایف ";
          break;
        case "G":
          result += "جی ";
          break;
        case "H":
          result += "ایچ ";
          break;
        case "I":
          result += "آئی ";
          break;
        case "J":
          result += "جے ";
          break;
        case "K":
          result += "کے ";
          break;
        case "L":
          result += "ایل ";
          break;
        case "M":
          result += "ایم ";
          break;
        case "N":
          result += "این ";
          break;
        case "O":
          result += "او ";
          break;
        case "P":
          result += "پی ";
          break;
        case "Q":
          result += "کیو ";
          break;
        case "R":
          result += "آر ";
          break;
        case "S":
          result += "ایس ";
          break;
        case "T":
          result += "ٹی ";
          break;
        case "U":
          result += "یو ";
          break;
        case "V":
          result += "وی ";
          break;
        case "W":
          result += "ڈبلیو ";
          break;
        case "X":
          result += "ایکس ";
          break;
        case "Y":
          result += "وائے ";
          break;
        case "Z":
          result += "زیڈ ";
          break;
        case "0":
          result += "زیرو ";
          break;
        case "1":
          result += "ایک ";
          break;
        case "2":
          result += "دو ";
          break;
        case "3":
          result += "تین ";
          break;
        case "4":
          result += "چار ";
          break;
        case "5":
          result += "پانچ ";
          break;
        case "6":
          result += "چھ ";
          break;
        case "7":
          result += "سات ";
          break;
        case "8":
          result += "آٹھ ";
          break;
        case "9":
          result += "نو ";
          break;
        case "-":
          result += "  ";
          break;
        case " ":
          result += "  ";
          break;
        default:
          result += char + " ";
          break;
      }
    }

    return result.trim();
  };

  const urduTicketNumber = convertToUrduPronunciation(ticketNumber);
  const urduCounterNumber = convertToUrduPronunciation(
    counterNumber.toString()
  );

  if (isRecall) {
    return `ٹکٹ نمبر ${urduTicketNumber} برائے کرم فوری طور پر کاؤنٹر نمبر ${urduCounterNumber} پر تشریف لائیں۔ شکریہ۔`;
  } else {
    return `ٹکٹ نمبر ${urduTicketNumber} برائے کرم کاؤنٹر نمبر ${urduCounterNumber} پر تشریف لائیں۔ شکریہ۔`;
  }
}

// ✅ AUTOMATIC SYSTEM RECOVERY MECHANISM
setInterval(() => {
  const printStatus = printingSystem.getStatus();
  const voiceQueueStatus = centralizedVoiceSystem.getVoiceQueueStatus();

  if (printStatus.queueLength > 10 && !printStatus.isProcessing) {
    console.log("🔄 AUTO-RECOVERY: Clearing stuck print queue");
    printingSystem.clearQueue();
    printingSystem.resetBrowserQueue();
  }

  if (voiceQueueStatus.queueLength > 20) {
    console.log("🔄 AUTO-RECOVERY: Clearing excessive voice queue");
    centralizedVoiceSystem.clearVoiceQueue();
  }

  // Clean old call history periodically
  const now = Date.now();
  let cleaned = 0;
  ultraFastQueueSystem.callHistory.forEach((timestamp, ticketId) => {
    if (now - timestamp > 300000) {
      ultraFastQueueSystem.callHistory.delete(ticketId);
      cleaned++;
    }
  });

  if (cleaned > 0) {
    console.log(`🧹 Auto-cleaned ${cleaned} old entries from call history`);
  }

  // Clean old queues
  ultraFastQueueSystem.cleanupOldQueues();

  // ✅ AUTO-RELOAD FOR DISPENSERS EVERY 20 SECONDS
  console.log("🔄 AUTO-RELOAD: Checking for dispenser reload...");
  io.emit("dispenser-auto-reload-check", {
    timestamp: new Date().toISOString(),
    interval: 20000,
  });
}, 30000);

// ✅ ENHANCED: Data Initialization Function (Authoritative Local PostgreSQL)
async function initializeData() {
  try {
    console.log("🔄 Checking for essential data in Local PostgreSQL...");

    if (!dbManager.isConnected()) {
      console.log("⏳ initializeData: Waiting for database connection...");
      try {
        await dbManager.waitForConnection(30000);
      } catch (e) {
        console.error("❌ initializeData: " + e.message);
        return;
      }
    }

    console.log("✅ Database connected, checking for system configuration...");

    let defaultSettings = await dal.getSystemSettings();
    if (!defaultSettings) {
      console.log("⚙️ Creating default system settings (unconfigured)...");
      defaultSettings = await dal.upsertSystemSettings({
        hospitalName: "Queue Management System",
        isSetupComplete: false,
        maxWaitTime: 30,
        soundNotifications: true,
        language: "en",
        themes: {
          primaryColor: "#2980b9",
          secondaryColor: "#2c3e50",
          backgroundColor: "#ecf0f1",
        }
      });
      console.log("✅ Initial unconfigured system settings created");
    } else if (defaultSettings.isSetupComplete === undefined && defaultSettings.is_setup_complete === undefined) {
      defaultSettings = await dal.upsertSystemSettings({ isSetupComplete: false });
    }

    const isPersistentComplete = Boolean(defaultSettings && (defaultSettings.isSetupComplete || defaultSettings.is_setup_complete));
    const allAdmins = await dal.getUsers({ role: 'admin' });
    const hasAdmin = Array.isArray(allAdmins) && allAdmins.length > 0;
    const isAuthoritativeSetupComplete = isPersistentComplete || hasAdmin;

    if (isAuthoritativeSetupComplete) {
      console.log(`ℹ️ System setup is complete (${hasAdmin ? allAdmins.length + ' admin(s) present' : 'persistent flag complete'}). Setup remains closed.`);
      setupTokenService.purgeSetupToken();
    } else {
      console.log("ℹ️ No administrator exists in authoritative database and setup is uninitialized. System requires First-Run Setup.");
      try {
        const initResult = await setupTokenService.ensureSetupTokenInitialized(false);
        if (initResult.created) {
          console.log(`🔒 First-Run Setup: Generated secure bootstrap token at ${initResult.tokenPath} for authorized setup operator.`);
        } else {
          console.log(`🔒 First-Run Setup: Securely reused existing bootstrap token at ${initResult.tokenPath} across restart.`);
        }
      } catch (tokenErr) {
        console.warn('⚠️ Could not initialize setup token:', tokenErr.message);
      }
    }

    // Run safe daily queue reset and purge of stale prior-day operational states
    await dal.performDailyQueueReset();

    console.log("✅ Essential data check completed");
  } catch (error) {
    console.error("❌ Error initializing data:", error);
  }
};

// Schedule branch-local midnight maintenance check + periodic 15-minute safety net.
// Note: Authoritative rollover is enforced atomically inside PostgreSQL fn_generate_ticket
// so even restarts or offline windows across midnight always allocate the new day's sequence.
let midnightMaintenanceTimer = null;
async function scheduleNextBranchMidnightMaintenance() {
  if (midnightMaintenanceTimer) {
    clearTimeout(midnightMaintenanceTimer);
    midnightMaintenanceTimer = null;
  }
  try {
    const { getTodayBounds } = require('./utils/branchTimezone');
    const tz = dbManager.isConnected() ? await dal.getBranchTimezone() : 'Asia/Karachi';
    const bounds = getTodayBounds(tz, new Date());
    // Fire ~1.5s after local midnight (bounded to <= 6h so timezone updates are noticed promptly)
    const delayMs = Math.min(Math.max(1500, bounds.msUntilNextMidnight + 1500), 6 * 60 * 60 * 1000);
    midnightMaintenanceTimer = setTimeout(async () => {
      if (dbManager.isConnected()) {
        try {
          const res = await dal.performDailyQueueReset();
          if (res?.rolledOverCount > 0 && io) {
            io.emit('ticket-sequence-rolled-over', {
              timezone: res.timezone,
              date: res.todayDate,
              rolledOverCount: res.rolledOverCount,
              timestamp: new Date().toISOString()
            });
          }
        } catch (_) {}
      }
      scheduleNextBranchMidnightMaintenance();
    }, delayMs);
    if (midnightMaintenanceTimer.unref) midnightMaintenanceTimer.unref();
  } catch (_) {}
}
scheduleNextBranchMidnightMaintenance();

// Periodic daily queue check every 15 minutes
setInterval(async () => {
  if (dbManager.isConnected()) {
    try {
      await dal.performDailyQueueReset();
    } catch (e) {
      // ignore
    }
  }
}, 15 * 60 * 1000).unref();

// Attach io and centralizedVoiceSystem to app
app.set("io", io);
app.set("centralizedVoiceSystem", centralizedVoiceSystem);

// Start Server with Dynamic Port & Bounded Range Fallback
let initialPort = process.env.PORT ? parseInt(process.env.PORT, 10) : null;
if (!initialPort && (process.env.QMS_LAHORE_DEV === '1' || process.env.QMS_PESHAWAR_DEV === '1')) {
  console.error(`❌ ${process.env.QMS_LAHORE_DEV === '1' ? 'QMS_LAHORE_DEV' : 'QMS_PESHAWAR_DEV'}=1 requires explicit PORT (Lahore 5200 / Peshawar 5100). Refusing Branch 1 port 5000 fallback.`);
  process.exit(1);
}
if (!initialPort) {
  try {
    const { getMachineProgramDataDir } = require('./config/qmsRuntimePaths');
    const runtimeConfigPath = path.join(getMachineProgramDataDir(), 'qms-runtime.json');
    if (fs.existsSync(runtimeConfigPath)) {
      const rtData = require('./config/readJsonFile').readJsonObject(runtimeConfigPath);
      if (rtData && rtData.serverPort) {
        initialPort = parseInt(rtData.serverPort, 10);
      }
    }
  } catch (_) { }
}
let PORT = initialPort || (require('./config/qmsRuntimePaths').isUniversalProduct() ? require('./config/qmsRuntimePaths').UNIVERSAL_DEFAULT_HTTP_PORT : 5000);
if (require('./config/qmsRuntimePaths').isUniversalProduct() && process.env.QMS_DEV !== '1' && process.env.QMS_LAHORE_DEV !== '1' && process.env.QMS_PESHAWAR_DEV !== '1' && (PORT === 5000 || PORT === 5100)) {
  const universalHttpPort = require('./config/qmsRuntimePaths').UNIVERSAL_DEFAULT_HTTP_PORT;
  console.error(`❌ Refusing legacy HTTP port ${PORT} for HitzQMS Universal. Using universal port ${universalHttpPort}.`);
  PORT = universalHttpPort;
}
if ((process.env.QMS_LAHORE_DEV === '1' || process.env.QMS_PESHAWAR_DEV === '1') && PORT === 5000) {
  console.error(`❌ ${process.env.QMS_LAHORE_DEV === '1' ? 'QMS_LAHORE_DEV' : 'QMS_PESHAWAR_DEV'} isolation: refusing HTTP port 5000 (Branch 1).`);
  process.exit(1);
}
if (process.env.QMS_LAHORE_DEV === '1' && PORT === 5100) {
  console.error('❌ QMS_LAHORE_DEV isolation: refusing HTTP port 5100 (Peshawar).');
  process.exit(1);
}
const HOST = (process.env.HOST || '0.0.0.0').split('/')[0];
let serverIP = getServerIP();

function onServerStarted(activePort) {
  PORT = activePort;
  serverIP = getServerIP();
  const isDbConnected = dbManager.isConnected();
  console.log(`====================================================`);
  console.log(`🚀 HitzQMS — Main Server`);
  console.log(`====================================================`);
  console.log(`Server Status: ONLINE`);
  console.log(`Database: ${isDbConnected ? 'CONNECTED' : 'CONNECTING'}`);
  console.log(`Socket.IO: CONNECTED`);
  console.log(`LAN Address: http://${serverIP}:${PORT}`);
  console.log(`Local Address: http://localhost:${PORT}`);
  console.log(`Binding Host: ${HOST}:${PORT} (0.0.0.0 for LAN multi-PC access)`);
  console.log(`Environment: ${isExecutable ? "EXECUTABLE" : (isElectron ? "ELECTRON" : "DEVELOPMENT")}`);
  console.log(`Branch Key: ${qmsBranchKey}`);
  console.log(`Instance ID: ${qmsDiscoveryInstanceId}`);
  console.log(`====================================================`);
  console.log(`📁 Audio Directory: ${audioDir}`);
  console.log(`🔗 Audio URL: http://${serverIP}:${PORT}/audio/ur/`);
  console.log(`\n📋 Access URLs:`);
  console.log(`   Main: http://${serverIP}:${PORT}`);
  console.log(`   Admin: http://${serverIP}:${PORT}/admin`);
  console.log(`   Dispenser: http://${serverIP}:${PORT}/dispenser`);
  console.log(`   Waiting: http://${serverIP}:${PORT}/waiting`);
  console.log(`🔄 PROCESSING: Automatic every 3 seconds from database`);
  console.log(`🔄 IMMEDIATE COUNTER UPDATES: ENABLED - Real-time synchronization`);

  // Start / refresh UDP LAN discovery advertiser (independent of HTTP port)
  try {
    if (!qmsDiscoveryAdvertiser) {
      let packagedVersion = '2.0.3';
      try {
        packagedVersion = require(path.join(__dirname, '..', 'package.json')).version || packagedVersion;
      } catch (_) { }
      qmsDiscoveryAdvertiser = createDiscoveryAdvertiser({
        httpPort: PORT,
        getHttpPort: () => PORT,
        instanceId: qmsDiscoveryInstanceId,
        branchKey: qmsBranchKey,
        version: packagedVersion,
        log: (m) => console.log(`📡 ${m}`),
      });
      qmsDiscoveryAdvertiser.start();
    } else {
      qmsDiscoveryAdvertiser.setHttpPort(PORT);
      qmsDiscoveryAdvertiser.broadcastAnnounce(null);
    }
    console.log(`📡 LAN Discovery: UDP ${getDiscoveryPort()} (clients can auto-find this server)`);
  } catch (discErr) {
    console.warn(`⚠️ LAN discovery advertiser failed to start: ${discErr.message}`);
  }

  // Preload active counter cooldowns only when database is already connected;
  // otherwise runStartupDatabaseInitialization() loads them once PostgreSQL is ready.
  if (dbManager.isConnected()) {
    try {
      const dal = require('./config/dal');
      const { preloadActiveCounterCooldowns } = require('./utils/counterCooldown');
      preloadActiveCounterCooldowns(dal);
    } catch (err) {
      console.warn('⚠️ Could not preload counter cooldowns on boot:', err.message);
    }
  }

  // Scan audio files on startup
  setTimeout(() => {
    console.log("🔊 Scanning existing MP3 files...");
    const audioFiles = centralizedVoiceSystem.scanAudioFiles();
    console.log(
      `✅ Found ${audioFiles.length} MP3 files, ${audioFiles.filter((f) => f.isValid).length
      } valid`
    );
  }, 2000);
}

function startServerListening(targetPort) {
  server.removeAllListeners('error');
  server.once('error', async (err) => {
    if (err.code === 'EADDRINUSE') {
      const existingProbe = await new Promise((resolve) => {
        const req = http.get(`http://127.0.0.1:${targetPort}/api/health`, { timeout: 1500 }, (res) => {
          let b = '';
          res.on('data', c => b += c);
          res.on('end', () => {
            try {
              const data = JSON.parse(b);
              const isQms = Boolean(data && (data.app === 'hospital-qms' || data.databaseProvider === 'local_postgresql'));
              resolve({ isQms, statusCode: res.statusCode, status: data?.status, dbPort: data?.db?.port, instanceId: data?.instanceId });
            } catch (_) { resolve({ isQms: false, statusCode: res.statusCode }); }
          });
        });
        req.on('error', () => resolve({ isQms: false }));
        req.on('timeout', () => { req.destroy(); resolve({ isQms: false }); });
      });

      if (existingProbe.isQms) {
        console.warn(`ℹ️ Port ${targetPort} is already in use by an active Organization QMS backend (HTTP ${existingProbe.statusCode}, status=${existingProbe.status || 'unknown'}, dbPort=${existingProbe.dbPort || 'unknown'}, instanceId=${existingProbe.instanceId || 'unknown'}). Exiting duplicate process cleanly.`);
        process.exit(0);
      }

      console.warn(`⚠️ Port ${targetPort} is currently occupied. Retrying socket bind to maintain established organization server port...`);
      for (let attempt = 1; attempt <= 5; attempt++) {
        await new Promise(r => setTimeout(r, 1000));
        const free = await new Promise((resolve) => {
          const tester = http.createServer();
          tester.once('error', () => resolve(false));
          tester.once('listening', () => { tester.close(() => resolve(true)); });
          tester.listen(targetPort, HOST);
        });
        if (free) {
          console.log(`✅ Port ${targetPort} is now free (attempt ${attempt}/5). Starting server...`);
          return startServerListening(targetPort);
        }
      }

      console.error(`❌ Port ${targetPort} is occupied by an external process. Organization QMS will not silently alter established server port to avoid breaking connected client terminals. Please free port ${targetPort} or update configuration.`);
      process.exit(1);
    } else {
      console.error('❌ Express server fatal error:', err);
      process.exit(1);
    }
  });

  // Bounded large-video request-body window for slower LAN uploads.
  // Header timeout and route authentication/file validation remain unchanged.
  server.requestTimeout = 35 * 60 * 1000;
  server.listen(targetPort, HOST, () => {
    onServerStarted(targetPort);
  });
}

startServerListening(PORT);

module.exports = {
  app,
  initializeData,
  centralizedVoiceSystem,
  centralizedSystem,
  ultraFastQueueSystem,
  audioGenerator,
  printingSystem,
  CentralizedVoiceAnnouncementSystem,
  UltraFastQueueSystem,
  headOfficeWorker,
  handleShutdown,
  headOfficeSyncPublisher,
};
