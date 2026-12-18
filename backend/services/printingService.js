/**
 * printingService.js
 * PrintingSystem service module for QMS.
 *
 * Handles receipt generation (HTML -> PDF via prewarmed Puppeteer),
 * Windows printer discovery & validation (brand-independent),
 * silent spooler submission via SumatraPDF CLI, pdf-to-printer, and fast PowerShell fallback.
 * Supports configurable 80mm and 58mm paper layouts.
 */

const thermalEscPos = require('../utils/thermalEscPos');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawn, execSync, exec, execFile, execFileSync } = require('child_process');

function getPowerShellExe() {
  const sysRoot = process.env.SystemRoot || 'C:\\Windows';
  const candidate = path.join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return fs.existsSync(candidate) ? candidate : 'powershell.exe';
}
const {
  createReceiptHtml,
  formatTicketNumberWithZeros,
  normalizePaperWidth,
  normalizeReceiptTemplate,
  listReceiptTemplates,
  PRINT_MODES
} = require('../utils/receiptTemplates');
const {
  classifyGetPrinterStatus,
  isPrintOutcomeUncertain
} = require('../utils/printerReadiness');
const { printJobTracker, JOB_STATES } = require('./printJobTracker');

/**
 * Validates whether a file is a genuine Windows PE executable (SumatraPDF)
 * Rejects corrupt HTML redirect files (< 1MB or missing 'MZ' header)
 */
function isValidSumatraBinary(filePath) {
  try {
    if (!filePath || typeof filePath !== 'string' || !fs.existsSync(filePath)) {
      return false;
    }
    const stats = fs.statSync(filePath);
    if (stats.size < 1000000) {
      // Real SumatraPDF 3.4.6 is ~12.6 MB. Corrupt 302 redirect HTML is 125 bytes.
      return false;
    }
    const buf = Buffer.alloc(16);
    const fd = fs.openSync(filePath, 'r');
    fs.readSync(fd, buf, 0, 16, 0);
    fs.closeSync(fd);
    // Valid Windows PE executable begins with 'MZ' (0x4D, 0x5A)
    return buf[0] === 0x4d && buf[1] === 0x5a;
  } catch (e) {
    return false;
  }
}

/**
 * Validates whether a file is a genuine Windows PE executable (Chromium / Chrome / Edge)
 * Rejects non-existent or truncated files (< 500KB or missing 'MZ' header)
 */
function isValidChromiumBinary(filePath) {
  try {
    if (!filePath || typeof filePath !== 'string' || !fs.existsSync(filePath)) {
      return false;
    }
    const stats = fs.statSync(filePath);
    if (stats.size < 500000) {
      return false;
    }
    const buf = Buffer.alloc(16);
    const fd = fs.openSync(filePath, 'r');
    fs.readSync(fd, buf, 0, 16, 0);
    fs.closeSync(fd);
    return buf[0] === 0x4d && buf[1] === 0x5a;
  } catch (e) {
    return false;
  }
}

/**
 * Discovers portable or system Chromium executable without depending on developer user cache
 */
function findChromiumExecutable() {
  if (process.env.PUPPETEER_EXECUTABLE_PATH && isValidChromiumBinary(process.env.PUPPETEER_EXECUTABLE_PATH)) {
    return process.env.PUPPETEER_EXECUTABLE_PATH;
  }

  const execPath = process.execPath;
  const baseDir = path.dirname(execPath);

  // Search candidate root directories for bundled portable Chromium
  const candidateDirs = [
    path.join(__dirname, '..', 'dist', 'puppeteer'),
    path.join(__dirname, 'dist', 'puppeteer'),
    path.join(process.cwd(), 'dist', 'puppeteer'),
    path.join(process.cwd(), 'backend', 'dist', 'puppeteer'),
    path.join(__dirname, '..', 'puppeteer'),
    path.join(__dirname, 'puppeteer'),
    path.join(process.cwd(), 'puppeteer'),
    path.join(process.cwd(), 'backend', 'puppeteer'),
    path.join(baseDir, 'puppeteer'),
    path.join(baseDir, 'dist', 'puppeteer'),
    path.join(baseDir, 'resources', 'app', 'backend', 'dist', 'puppeteer'),
    ...(process.resourcesPath ? [
      path.join(process.resourcesPath, 'app', 'backend', 'dist', 'puppeteer'),
      path.join(process.resourcesPath, 'app', 'dist', 'puppeteer')
    ] : []),
    path.join(process.env.PROGRAMDATA || 'C:\\ProgramData', 'HospitalQMS', 'puppeteer'),
    path.join(process.env.LOCALAPPDATA || '', 'HospitalQMS', 'puppeteer')
  ];

  for (const dir of candidateDirs) {
    if (fs.existsSync(dir)) {
      try {
        const entries = fs.readdirSync(dir, { withFileTypes: true });
        for (const entry of entries) {
          if (entry.isDirectory()) {
            const sub = path.join(dir, entry.name);
            const candidates = [
              path.join(sub, 'chrome-win64', 'chrome.exe'),
              path.join(sub, 'chrome-win', 'chrome.exe'),
              path.join(sub, 'chrome-win32', 'chrome.exe'),
              path.join(sub, 'chrome.exe'),
            ];
            for (const c of candidates) {
              if (isValidChromiumBinary(c)) return c;
            }
          }
        }
        const directCandidate = path.join(dir, 'chrome.exe');
        if (isValidChromiumBinary(directCandidate)) return directCandidate;
      } catch (e) {}
    }
  }

  // Fallback to standard Windows preinstalled Edge or Chrome if portable binary is absent
  const systemCandidates = [
    path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Google', 'Chrome', 'Application', 'chrome.exe'),
  ];

  for (const sc of systemCandidates) {
    if (isValidChromiumBinary(sc)) return sc;
  }

  return null;
}

/**
 * Resolve hospital logo path/URL to a data URI for offline Puppeteer rendering.
 * Returns null when logo is missing or unreadable.
 */
const logoDataUriCache = new Map(); // key → { mtimeMs, dataUri }
const LOGO_CACHE_MAX = 8;

function resolveLogoDataUri(logoRef, uploadsRoot) {
  try {
    if (!logoRef || typeof logoRef !== 'string') return null;
    const trimmed = logoRef.trim();
    if (/^data:image\//i.test(trimmed)) return trimmed;

    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/i.test(trimmed)) {
      // Arbitrary protocols (file:, http:, https:) are not fetched here
      return null;
    }
    // Block directory traversal, backslashes, percent-encoding, null bytes, absolute Windows paths
    if (trimmed.includes('..') || trimmed.includes('\\') || trimmed.includes('%') || trimmed.includes('\0') || /^[a-zA-Z]:/.test(trimmed)) {
      return null;
    }

    let filePath = null;
    if (trimmed.startsWith('/uploads/') || trimmed.startsWith('uploads/')) {
      const rel = trimmed.replace(/^\/?uploads[\\/]/, '');
      const roots = [
        uploadsRoot,
        process.env.UPLOADS_DIR,
        path.join(process.env.ALLUSERSPROFILE || 'C:\\ProgramData', 'HospitalQMS', 'uploads'),
        path.join(__dirname, '..', 'uploads'),
        path.join(process.cwd(), 'backend', 'uploads'),
        path.join(process.cwd(), 'uploads')
      ].filter(Boolean);
      for (const root of roots) {
        const resolvedRoot = path.resolve(root);
        const candidate = path.resolve(resolvedRoot, rel);
        if (candidate.startsWith(resolvedRoot) && fs.existsSync(candidate)) {
          filePath = candidate;
          break;
        }
      }
    }

    if (!filePath) return null;
    const stat = fs.statSync(filePath);
    const cacheKey = `${filePath}|${stat.mtimeMs}|${stat.size}`;
    const cached = logoDataUriCache.get(cacheKey);
    if (cached) return cached;

    const ext = path.extname(filePath).toLowerCase().replace('.', '') || 'png';
    const mime = ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg'
      : ext === 'gif' ? 'image/gif'
      : ext === 'webp' ? 'image/webp'
      : 'image/png';
    const buf = fs.readFileSync(filePath);
    const dataUri = `data:${mime};base64,${buf.toString('base64')}`;
    if (logoDataUriCache.size >= LOGO_CACHE_MAX) {
      const oldest = logoDataUriCache.keys().next().value;
      logoDataUriCache.delete(oldest);
    }
    logoDataUriCache.set(cacheKey, dataUri);
    return dataUri;
  } catch (_) {
    return null;
  }
}

class PrintingSystem {
  constructor(options = {}) {
    this.puppeteer = options.puppeteer !== undefined ? options.puppeteer : null;
    this.pdfToPrinter = options.pdfToPrinter !== undefined ? options.pdfToPrinter : null;
    this.getBrowserInstance = options.getBrowserInstance || null;
    this.configuredPrinter = options.configuredPrinter || process.env.PRINTER_NAME || null;
    this.defaultPaperWidth = options.paperWidth || process.env.PAPER_WIDTH || '80mm';

    this.isProcessingPdf = false;
    this.queue = [];
    this.isProcessing = false;
    this.timeout = 8000;
    this.consecutivePrints = 0;
    this.lastPrintTime = 0;
    this.maxConsecutivePrints = 100;
    this.cleanupInterval = setInterval(() => this.cleanup(), 30000);
    if (this.cleanupInterval && typeof this.cleanupInterval.unref === 'function') {
      this.cleanupInterval.unref();
    }
    this.printQueueProcessed = 0;
    this.browserResetCounter = 0;
    this._puppeteerVerifiedUsable = undefined;

    // Cache discovered SumatraPDF path
    this.cachedSumatraPath = null;
    this.findSumatraExecutable();

    // Cache discovered Chromium path
    this.cachedChromiumPath = null;
    this.findChromiumExecutable();

    // Internal browser management if getBrowserInstance not externally supplied
    this.internalBrowser = null;
    this.internalBrowserPromise = null;
    this._receiptPage = null;
    this._receiptPageBusy = false;

    // Printer enumeration cache. Measured cold Get-Printer on this host ≈ 1.1–1.7s;
    // customer gaps often exceed a few seconds, so keep a longer TTL and refresh in background.
    this._printersCache = null;
    this._printersCacheAt = 0;
    this.printersCacheTtlMs =
      options.printersCacheTtlMs !== undefined ? Number(options.printersCacheTtlMs) : 60000;
    this._printersRefreshInFlight = null;
    this._printersBgTimer = null;
    if (options.enablePrinterBackgroundRefresh !== false) {
      const bgMs =
        options.printersBackgroundRefreshMs !== undefined
          ? Number(options.printersBackgroundRefreshMs)
          : 15000;
      if (Number.isFinite(bgMs) && bgMs >= 3000) {
        this._printersBgTimer = setInterval(() => {
          this.getPrinters(true).catch(() => {});
        }, bgMs);
        if (typeof this._printersBgTimer.unref === 'function') this._printersBgTimer.unref();
      }
    }

    // Persisted administrator receipt printer confirmations
    this.confirmedPrintersFile = this._resolveConfirmedPrintersFile();
    this.confirmedPrinters = this._loadConfirmedPrinters();
  }

  invalidatePrintersCache() {
    this._printersCache = null;
    this._printersCacheAt = 0;
  }

  _resolveConfirmedPrintersFile() {
    const { getMachineProgramDataDir } = require('../config/qmsRuntimePaths');
    if (process.env.QMS_DEV === '1' || process.env.QMS_LAHORE_DEV === '1' || process.env.QMS_PESHAWAR_DEV === '1') {
      if (!process.env.QMS_RUNTIME_ROOT) {
        throw new Error(`${process.env.QMS_PESHAWAR_DEV === '1' ? 'QMS_PESHAWAR_DEV' : 'QMS_DEV'}=1 requires QMS_RUNTIME_ROOT for printer confirmation isolation.`);
      }
      return path.join(process.env.QMS_RUNTIME_ROOT, 'confirmed-printers.json');
    }
    const defaultDir = getMachineProgramDataDir();
    const candidates = [
      path.join(defaultDir, 'confirmed-printers.json'),
      path.join(__dirname, '..', 'data', 'confirmed-printers.json'),
      path.join(process.cwd(), 'backend', 'data', 'confirmed-printers.json')
    ];
    for (const c of candidates) {
      if (fs.existsSync(c)) return c;
    }
    if (fs.existsSync(defaultDir)) {
      return path.join(defaultDir, 'confirmed-printers.json');
    }
    return path.join(__dirname, '..', 'data', 'confirmed-printers.json');
  }

  _loadConfirmedPrinters() {
    try {
      if (this.confirmedPrintersFile && fs.existsSync(this.confirmedPrintersFile)) {
        const raw = fs.readFileSync(this.confirmedPrintersFile, 'utf8');
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          return new Set(parsed.map((p) => String(p).trim().toLowerCase()));
        }
      }
    } catch (_) {}
    return new Set();
  }

  confirmPrinter(printerName, isConfirmed = true) {
    if (!printerName || typeof printerName !== 'string') return;
    const norm = printerName.trim().toLowerCase();
    const alreadyConfirmed = this.confirmedPrinters.has(norm);
    if (Boolean(isConfirmed) === alreadyConfirmed) {
      return; // No state change — avoid redundant cache mutation or disk writes
    }
    if (isConfirmed) {
      this.confirmedPrinters.add(norm);
    } else {
      this.confirmedPrinters.delete(norm);
    }
    // Update cached printer metadata in-place instead of invalidating the entire cache
    // (avoids triggering a cold 1-2s PowerShell Get-Printer query on the very next ticket).
    if (this._printersCache && Array.isArray(this._printersCache.printers)) {
      for (const p of this._printersCache.printers) {
        if (p && typeof p.name === 'string' && p.name.trim().toLowerCase() === norm && !p.isVirtualOrPrompt) {
          p.isConfirmedByAdmin = Boolean(isConfirmed);
          p.isThermalReceipt = Boolean(isConfirmed);
          p.receiptCapability = isConfirmed ? 'CONFIRMED_THERMAL' : (p.hasCapabilityHint ? 'CAPABILITY_HINT' : 'UNKNOWN');
        }
      }
    }
    try {
      if (this.confirmedPrintersFile) {
        const dir = path.dirname(this.confirmedPrintersFile);
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(this.confirmedPrintersFile, JSON.stringify(Array.from(this.confirmedPrinters), null, 2), 'utf8');
      }
    } catch (e) {
      console.warn('⚠️ Could not persist confirmed printers file:', e.message);
    }
  }

  isPrinterConfirmed(printerName) {
    if (!printerName || typeof printerName !== 'string') return false;
    const norm = printerName.trim().toLowerCase();
    if (this.confirmedPrinters.has(norm)) return true;
    if (this.configuredPrinter && this.configuredPrinter.trim().toLowerCase() === norm) return true;
    return false;
  }

  /**
   * Discovers and validates SumatraPDF binary across known project locations
   */
  findSumatraExecutable() {
    if (this.cachedSumatraPath && isValidSumatraBinary(this.cachedSumatraPath)) {
      return this.cachedSumatraPath;
    }

    const execPath = process.execPath;
    const baseDir = path.dirname(execPath);

    const possiblePaths = [
      path.join(__dirname, 'SumatraPDF-3.4.6-32.exe'),
      path.join(__dirname, '..', 'SumatraPDF-3.4.6-32.exe'),
      path.join(process.cwd(), 'SumatraPDF-3.4.6-32.exe'),
      path.join(process.cwd(), 'backend', 'SumatraPDF-3.4.6-32.exe'),
      path.join(process.cwd(), 'backend', 'dist', 'SumatraPDF-3.4.6-32.exe'),
      path.join(process.cwd(), 'dist', 'SumatraPDF-3.4.6-32.exe'),
      path.join(__dirname, '..', 'node_modules', 'pdf-to-printer', 'dist', 'SumatraPDF-3.4.6-32.exe'),
      path.join(process.cwd(), 'backend', 'node_modules', 'pdf-to-printer', 'dist', 'SumatraPDF-3.4.6-32.exe'),
      path.join(baseDir, 'SumatraPDF-3.4.6-32.exe'),
      path.join(baseDir, '..', 'SumatraPDF-3.4.6-32.exe'),
      path.join(baseDir, 'resources', 'app', 'backend', 'SumatraPDF-3.4.6-32.exe'),
      ...(process.resourcesPath ? [
        path.join(process.resourcesPath, 'app', 'backend', 'SumatraPDF-3.4.6-32.exe')
      ] : [])
    ];

    for (const p of possiblePaths) {
      if (isValidSumatraBinary(p)) {
        this.cachedSumatraPath = p;
        return p;
      }
    }

    this.cachedSumatraPath = null;
    return null;
  }

  /**
   * Discovers and validates Chromium binary across known project locations
   */
  findChromiumExecutable() {
    if (this.cachedChromiumPath && isValidChromiumBinary(this.cachedChromiumPath)) {
      return this.cachedChromiumPath;
    }
    this.cachedChromiumPath = findChromiumExecutable();
    return this.cachedChromiumPath;
  }

  /**
   * Verifies that Puppeteer is actually usable:
   * 1. Confirms the puppeteer module loads cleanly without throwing.
   * 2. Launches the Chromium browser process and confirms browser.isConnected() === true.
   * 3. Confirms page creation and IPC responsiveness.
   *
   * Finding a Chromium executable does not prove Puppeteer is usable. This method
   * actively proves module loading and browser launching.
   *
   * Returns: Promise<{ usable: boolean, error?: string, executablePath?: string, version?: string }>
   */
  async verifyPuppeteerUsable() {
    let puppeteerModule = null;
    try {
      puppeteerModule = this.puppeteer || require('puppeteer');
      this.puppeteer = puppeteerModule;
    } catch (err) {
      this._puppeteerVerifiedUsable = false;
      return {
        usable: false,
        error: `Puppeteer module failed to load: ${err.message}`,
        executablePath: null
      };
    }

    const executablePath = this.findChromiumExecutable();
    let testBrowser = null;
    try {
      if (this.internalBrowser && this.internalBrowser.isConnected()) {
        const page = await this.internalBrowser.newPage();
        await page.close();
        const version = await this.internalBrowser.version();
        this._puppeteerVerifiedUsable = true;
        return {
          usable: true,
          executablePath,
          version
        };
      }

      const launchOptions = {
        headless: true,
        args: [
          '--no-sandbox',
          '--disable-setuid-sandbox',
          '--disable-dev-shm-usage',
          '--disable-gpu',
          '--disable-software-rasterizer',
          '--disable-extensions'
        ],
        timeout: 8000
      };
      if (executablePath) {
        launchOptions.executablePath = executablePath;
      }

      testBrowser = await puppeteerModule.launch(launchOptions);
      if (!testBrowser || !testBrowser.isConnected()) {
        throw new Error('Chromium process spawned but failed to establish IPC connection');
      }

      const page = await testBrowser.newPage();
      await page.close();
      const version = await testBrowser.version();

      if (!this.internalBrowser || !this.internalBrowser.isConnected()) {
        this.internalBrowser = testBrowser;
      } else {
        await testBrowser.close();
      }

      this._puppeteerVerifiedUsable = true;
      return {
        usable: true,
        executablePath,
        version
      };
    } catch (err) {
      if (testBrowser) {
        try { await testBrowser.close(); } catch (_) {}
      }
      this._puppeteerVerifiedUsable = false;
      return {
        usable: false,
        error: `Chromium browser launch failed: ${err.message}`,
        executablePath: executablePath || null
      };
    }
  }

  /**
   * Internal browser manager if getBrowserInstance not externally supplied
   */
  async getBrowserInstanceInternal() {
    if (this.internalBrowser && this.internalBrowser.isConnected()) {
      return this.internalBrowser;
    }
    if (this.internalBrowserPromise) {
      return await this.internalBrowserPromise;
    }
    if (!this.puppeteer) {
      try {
        this.puppeteer = require('puppeteer');
      } catch (e) {
        throw new Error('Puppeteer rendering engine not available');
      }
    }
    const executablePath = this.findChromiumExecutable();
    const launchOptions = {
      headless: true,
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--disable-gpu',
        '--disable-software-rasterizer',
        '--disable-extensions'
      ],
      timeout: 8000
    };
    if (executablePath) {
      launchOptions.executablePath = executablePath;
    }
    this.internalBrowserPromise = this.puppeteer.launch(launchOptions);
    this.internalBrowser = await this.internalBrowserPromise;
    this.internalBrowserPromise = null;
    return this.internalBrowser;
  }

  setConfiguredPrinter(printerName) {
    this.configuredPrinter = printerName || null;
  }

  setPaperWidth(paperWidth) {
    if (paperWidth === '58mm' || paperWidth === '80mm') {
      this.defaultPaperWidth = paperWidth;
    }
  }

  /**
   * Enumerate installed Windows printers asynchronously (non-blocking) and classify them as
   * eligible thermal/receipt vs virtual/file-prompt printers, detecting offline and disconnected states.
   */
  async getPrinters(forceRefresh = false) {
    const now = Date.now();
    if (
      !forceRefresh &&
      this._printersCache &&
      now - this._printersCacheAt < this.printersCacheTtlMs
    ) {
      return { ...this._printersCache, fromCache: true };
    }

    if (this._printersRefreshInFlight) {
      return this._printersRefreshInFlight;
    }

    const runRefresh = async () => {
      try {
        const pwshExe = getPowerShellExe();
        const stdout = await new Promise((resolve, reject) => {
          execFile(
            pwshExe,
            [
              '-NoProfile',
              '-NonInteractive',
              '-ExecutionPolicy',
              'Bypass',
              '-Command',
              'Get-Printer | Select-Object Name, DriverName, PortName, Shared, PrinterStatus, WorkOffline, Default | ConvertTo-Json -Compress'
            ],
            { encoding: 'utf8', timeout: 5000, windowsHide: true, maxBuffer: 2 * 1024 * 1024 },
            (err, out) => {
              if (err) return reject(err);
              resolve(String(out || '').trim());
            }
          );
        });

        const refreshedAt = Date.now();
        if (!stdout) {
          const empty = { printers: [], eligiblePrinters: [], selectedPrinter: null, status: 'NO_PRINTERS' };
          this._printersCache = empty;
          this._printersCacheAt = refreshedAt;
          return { ...empty, fromCache: false };
        }

        let parsed = JSON.parse(stdout);
        if (!Array.isArray(parsed)) {
          parsed = [parsed];
        }

        const printers = parsed.map((p) => {
          const name = (p.Name || '').trim();
          const port = (p.PortName || '').trim();
          const driver = (p.DriverName || '').trim();
          const isDefault = Boolean(p.Default);

          // Classify virtual or prompt-based printers
          const portUpper = port.toUpperCase();
          const nameUpper = name.toUpperCase();
          const driverUpper = driver.toUpperCase();

          const isVirtualOrPrompt =
            portUpper.includes('PORTPROMPT') ||
            portUpper.includes('NUL:') ||
            portUpper.includes('SHRFAX') ||
            portUpper.includes('FILE:') ||
            portUpper.startsWith('MICROSOFT.OFFICE') ||
            nameUpper.includes('MICROSOFT PRINT TO PDF') ||
            nameUpper.includes('MICROSOFT XPS') ||
            nameUpper.includes('ONENOTE') ||
            nameUpper.includes('FAX') ||
            nameUpper.includes('PDF') ||
            nameUpper.includes('XPS') ||
            driverUpper.includes('PRINT TO PDF') ||
            driverUpper.includes('XPS DOCUMENT') ||
            driverUpper.includes('ONENOTE') ||
            driverUpper.includes('FAX') ||
            driverUpper.includes('PDF') ||
            driverUpper.includes('XPS');

          // Get-Printer PrinterStatus is an enum (Error=2, Offline=8). Do NOT use Win32_Printer numbering.
          const readiness = classifyGetPrinterStatus({
            PrinterStatus: p.PrinterStatus,
            WorkOffline: p.WorkOffline
          });
          const isOffline = readiness.isOffline;
          const isNotReady = !readiness.ready;

          // Known thermal receipt printer keyword signatures (treated strictly as capability HINTS, not confirmed support)
          const receiptKeywords = [
            'THERMAL', 'RECEIPT', 'POS', 'TICKET', '80MM', '58MM',
            'TM-', 'TSP', 'STAR ', 'BIXOLON', 'SRP-', 'CITIZEN', 'CTS',
            'RONGTA', 'RP-', 'XPRINTER', 'XP-', 'ZEBRA', 'ESC/POS'
          ];

          const hasCapabilityHint = !isVirtualOrPrompt && receiptKeywords.some(kw =>
            nameUpper.includes(kw) || driverUpper.includes(kw)
          );

          const isConfirmedByAdmin = !isVirtualOrPrompt && (
            this.isPrinterConfirmed(name) ||
            (this.configuredPrinter && this.configuredPrinter.trim().toLowerCase() === name.toLowerCase())
          );

          let receiptCapability = 'UNKNOWN';
          if (isVirtualOrPrompt) {
            receiptCapability = 'VIRTUAL';
          } else if (isConfirmedByAdmin) {
            receiptCapability = 'CONFIRMED_THERMAL';
          } else if (hasCapabilityHint) {
            receiptCapability = 'CAPABILITY_HINT';
          } else {
            receiptCapability = 'UNKNOWN';
          }

          return {
            name,
            driverName: driver,
            portName: port,
            isDefault,
            isEligible: !isVirtualOrPrompt,
            isVirtualOrPrompt,
            driverInstalled: true,
            physicalHardwareAttached: false, // Windows driver presence does NOT prove physical device connection
            physicalHardwareStatus: isNotReady
              ? (isOffline ? 'OFFLINE_OR_DISCONNECTED' : 'ERROR_OR_NOT_READY')
              : 'DRIVER_INSTALLED_HARDWARE_UNCONFIRMED',
            isThermalReceipt: isConfirmedByAdmin, // True ONLY when confirmed by administrator
            hasCapabilityHint,
            receiptCapability,
            isConfirmedByAdmin,
            isOffline,
            isNotReady,
            readinessCode: readiness.code,
            readinessLabel: readiness.label,
            status: isNotReady ? (readiness.label || 'NotReady') : (readiness.label || 'Ready'),
            statusNote: isNotReady
              ? (readiness.message || 'Windows driver queue installed but printer is not ready for silent printing.')
              : 'Windows driver queue installed. Physical hardware presence unverified.'
          };
        });

        const eligiblePrinters = printers.filter((p) => p.isEligible);
        const targetSelection = this.determineTargetPrinterSync(printers, eligiblePrinters, this.configuredPrinter);

        const result = {
          printers,
          eligiblePrinters,
          selectedPrinter: targetSelection.printer ? targetSelection.printer.name : null,
          selectionMode: targetSelection.mode,
          selectionMessage: targetSelection.message || null,
          paperWidth: this.defaultPaperWidth,
          sumatraAvailable: Boolean(this.findSumatraExecutable()),
          puppeteerAvailable: Boolean(
            (this.internalBrowser && this.internalBrowser.isConnected()) ||
            this._puppeteerVerifiedUsable
          )
        };
        this._printersCache = result;
        this._printersCacheAt = refreshedAt;
        return { ...result, fromCache: false };
      } catch (err) {
        console.warn('⚠️ Error querying Windows printers:', err.message);
        this.invalidatePrintersCache();
        return {
          printers: [],
          eligiblePrinters: [],
          selectedPrinter: null,
          status: 'QUERY_ERROR',
          error: err.message,
          fromCache: false
        };
      }
    };

    const inflight = runRefresh().finally(() => {
      if (this._printersRefreshInFlight === inflight) {
        this._printersRefreshInFlight = null;
      }
    });
    this._printersRefreshInFlight = inflight;
    return inflight;
  }

  /**
   * Determines the target printer brand-independently without hardcoding.
   * - Prefers the saved/configured printer if provided (admin selection acts as explicit confirmation and is persisted).
   * - Treats printer-name matches as capability hints, NOT confirmed thermal support.
   * - Requires administrator confirmation for ambiguous devices and persists that choice.
   * - Auto-selects ONLY when exactly one eligible printer exists AND its thermal receipt capability has been confirmed.
   * - Otherwise requires administrator selection or confirmation.
   * - Excludes PDF/XPS/Fax/OneNote virtual printers.
   * - Detects and handles missing, offline, and disconnected printers.
   */
  determineTargetPrinterSync(allPrinters, eligiblePrinters, requestedPrinterName) {
    const targetName = (requestedPrinterName || this.configuredPrinter || '').trim();

    // 1. Prefer the saved/configured printer if specified (persists administrator confirmation)
    if (targetName) {
      const match = (allPrinters || []).find((p) => (p.name || '').toLowerCase() === targetName.toLowerCase());
      if (!match) {
        return {
          printer: null,
          mode: 'PRINTER_MISSING',
          message: `Configured printer "${targetName}" is not installed or disconnected. Please check physical connection or select an eligible printer in settings.`
        };
      }

      if (match.isVirtualOrPrompt) {
        return {
          printer: null,
          mode: 'REJECTED_VIRTUAL',
          message: `Selected printer "${match.name}" uses port "${match.portName}", which requires interactive dialogs and cannot print silently.`
        };
      }

      if (match.isOffline || match.isNotReady) {
        return {
          printer: null,
          mode: match.readinessCode || (match.isOffline ? 'PRINTER_OFFLINE' : 'PRINTER_NOT_READY'),
          message: match.statusNote || (match.isOffline
            ? `Configured printer "${match.name}" is offline or disconnected (status: ${match.readinessLabel || match.status || 'Offline'}). Check power, cables, and Work Offline mode.`
            : `Configured printer "${match.name}" is not ready (status: ${match.readinessLabel || match.status}). Clear printer errors and stuck jobs before printing.`)
        };
      }

      // Persist administrator confirmation choice (explicit saved name = confirmation)
      this.confirmPrinter(match.name, true);

      return {
        printer: match,
        mode: 'SAVED_CONFIG',
        message: `Using configured printer "${match.name}".`
      };
    }

    // 2. Exactly one eligible physical printer installed -> Auto-select ONLY IF administrator-confirmed
    if (eligiblePrinters && eligiblePrinters.length === 1) {
      const single = eligiblePrinters[0];
      if (single.isOffline || single.isNotReady) {
        return {
          printer: null,
          mode: single.readinessCode || (single.isOffline ? 'PRINTER_OFFLINE' : 'PRINTER_NOT_READY'),
          message: single.statusNote ||
            `Detected receipt printer "${single.name}" is not ready (status: ${single.readinessLabel || single.status}).`
        };
      }

      // Check whether this printer has been confirmed by administrator
      const isConfirmed = single.receiptCapability === 'CONFIRMED_THERMAL' ||
                          single.isConfirmedByAdmin ||
                          this.isPrinterConfirmed(single.name);

      if (!isConfirmed) {
        // Name match is a capability hint only, not confirmed thermal support
        return {
          printer: null,
          mode: 'ADMIN_CONFIRMATION_REQUIRED',
          message: `Detected printer "${single.name}" has capability hint from name/driver matching, but requires administrator confirmation in dispenser settings before silent printing is enabled.`
        };
      }

      return {
        printer: single,
        mode: 'AUTO_SELECTED_SINGLE',
        message: `Auto-selected administrator-confirmed physical receipt printer "${single.name}".`
      };
    }

    // 3. Multiple eligible physical printers installed and none explicitly saved -> Require admin selection
    if (eligiblePrinters && eligiblePrinters.length > 1) {
      const names = eligiblePrinters.map((p) => `"${p.name}"`).join(', ');
      return {
        printer: null,
        mode: 'ADMIN_SELECTION_REQUIRED',
        message: `Multiple eligible receipt printers detected (${names}). Administrator selection is required in dispenser settings.`
      };
    }

    // 4. Zero eligible physical printers
    return {
      printer: null,
      mode: 'NO_ELIGIBLE_PRINTER',
      message: 'No physical receipt printer found. Virtual printers (Print to PDF / XPS / Fax / OneNote) are excluded.'
    };
  }

  async determineTargetPrinter(requestedPrinterName) {
    const info = await this.getPrinters();
    return this.determineTargetPrinterSync(info.printers, info.eligiblePrinters, requestedPrinterName);
  }

  /**
   * Synchronously process ticket print request through queue serialization.
   * Awaits real submission to the Windows spooler and returns verified result.
   */
  async printTicketDirectly(printData) {
    const t0 = process.hrtime.bigint();
    const paperWidth = normalizePaperWidth(printData.paperWidth || this.defaultPaperWidth || '80mm');
    const receiptTemplate = normalizeReceiptTemplate(printData.receiptTemplate);

    // Job ledger: idempotency + recoverable status (server_printer path)
    const { job: trackedJob, duplicate } = printJobTracker.beginJob({
      ticketId: printData.ticketId,
      ticketNumber: printData.ticketNumber,
      printRequestId: printData.printRequestId,
      isReprint: Boolean(printData.isReprint),
      printMode: PRINT_MODES.SERVER_PRINTER,
      printerName: printData.printerName || this.configuredPrinter,
      dispenserId: printData.dispenserId
    });

    if (duplicate) {
      return {
        success: trackedJob.status === JOB_STATES.SUBMITTED,
        submitted: trackedJob.status === JOB_STATES.SUBMITTED,
        duplicate: true,
        jobId: trackedJob.jobId,
        status: trackedJob.status,
        physicalOutputConfirmed: false,
        statusNote: trackedJob.statusNote || 'Duplicate print request — returning prior job status.',
        error: trackedJob.status === JOB_STATES.SUBMITTED
          ? undefined
          : (trackedJob.error || 'Prior print job still in progress or failed'),
        code: trackedJob.status === JOB_STATES.SUBMITTED ? 'DUPLICATE_PRINT_JOB' : (trackedJob.code || 'DUPLICATE_PRINT_JOB'),
        printerName: trackedJob.printerName || null
      };
    }

    // Determine target printer (uses short-TTL Get-Printer cache)
    const tSelect0 = process.hrtime.bigint();
    const targetInfo = await this.determineTargetPrinter(printData.printerName);
    const printerSelectMs = Number(process.hrtime.bigint() - tSelect0) / 1e6;
    if (!targetInfo.printer) {
      printJobTracker.markFailed(
        trackedJob.jobId,
        targetInfo.message || 'No eligible physical printer found for silent receipt printing.',
        targetInfo.mode || 'NO_ELIGIBLE_PRINTER'
      );
      return {
        success: false,
        submitted: false,
        jobId: trackedJob.jobId,
        status: JOB_STATES.FAILED,
        physicalOutputConfirmed: false,
        error: targetInfo.message || 'No eligible physical printer found for silent receipt printing.',
        code: targetInfo.mode || 'NO_ELIGIBLE_PRINTER',
        printerName: null
      };
    }

    const targetPrinter = targetInfo.printer;
    if (trackedJob.printerName !== targetPrinter.name) {
      printJobTracker.updateJob(trackedJob.jobId, { printerName: targetPrinter.name });
    }

    // Resolve logo for embedding (optional)
    let logoDataUri = printData.logoDataUri || null;
    if (!logoDataUri && printData.hospitalLogo) {
      logoDataUri = resolveLogoDataUri(printData.hospitalLogo, printData.uploadsRoot);
    }

    // Queue synchronization to avoid overlapping Puppeteer/spooler contention
    return new Promise((resolve) => {
      const job = {
        id: trackedJob.jobId,
        trackedJobId: trackedJob.jobId,
        data: {
          ...printData,
          targetPrinter,
          paperWidth,
          receiptTemplate,
          logoDataUri,
          _printerSelectMs: printerSelectMs
        },
        status: 'pending',
        addedAt: new Date(),
        resolve,
        startTime: t0
      };

      this.queue.push(job);
      if (!this.isProcessing) {
        setImmediate(() => this.processQueue());
      }
    });
  }

  async processQueue() {
    if (this.isProcessing || this.queue.length === 0) return;
    this.isProcessing = true;

    while (this.queue.length > 0) {
      const job = this.queue[0];
      job.status = 'processing';

      try {
        const result = await this.executePrintJob(job.data, job.startTime);
        if (job.trackedJobId) {
          if (result.success && result.submitted) {
            printJobTracker.markSubmitted(job.trackedJobId, {
              printerName: result.printerName,
              method: result.method
            });
            result.jobId = job.trackedJobId;
            result.status = JOB_STATES.SUBMITTED;
            result.physicalOutputConfirmed = false;
          } else if (result.isUncertain) {
            printJobTracker.markUncertain(job.trackedJobId, result.error, result.code || 'PRINT_UNCERTAIN');
            result.jobId = job.trackedJobId;
            result.status = JOB_STATES.UNCERTAIN;
            result.physicalOutputConfirmed = false;
          } else {
            printJobTracker.markFailed(job.trackedJobId, result.error, result.code || 'PRINT_FAILED');
            result.jobId = job.trackedJobId;
            result.status = JOB_STATES.FAILED;
            result.physicalOutputConfirmed = false;
          }
        }
        job.resolve(result);
        if (result.success) {
          this.printQueueProcessed++;
          this.consecutivePrints++;
          this.lastPrintTime = Date.now();
        }
      } catch (err) {
        const isUncertain = isPrintOutcomeUncertain(err);
        if (job.trackedJobId) {
          if (isUncertain) {
            printJobTracker.markUncertain(job.trackedJobId, err.message, 'PRINT_EXECUTION_TIMEOUT');
          } else {
            printJobTracker.markFailed(job.trackedJobId, err.message, 'PRINT_EXECUTION_ERROR');
          }
        }
        job.resolve({
          success: false,
          submitted: false,
          isUncertain,
          jobId: job.trackedJobId || null,
          status: isUncertain ? JOB_STATES.UNCERTAIN : JOB_STATES.FAILED,
          physicalOutputConfirmed: false,
          error: err.message,
          code: isUncertain ? 'PRINT_EXECUTION_TIMEOUT' : 'PRINT_EXECUTION_ERROR'
        });
      } finally {
        this.queue.shift();
      }
    }

    this.isProcessing = false;
  }

  /**
   * Executes receipt printing via prewarmed Puppeteer and SumatraPDF
   */
  async _getReusableReceiptPage(browser, paperWidth) {
    const viewportWidth = paperWidth === '58mm' ? 219 : 302;
    try {
      if (this._receiptPage && !this._receiptPage.isClosed()) {
        await this._receiptPage.setViewport({ width: viewportWidth, height: 10, deviceScaleFactor: 1 });
        return this._receiptPage;
      }
    } catch (_) {
      this._receiptPage = null;
    }
    const page = await browser.newPage();
    page.setDefaultTimeout(8000);
    await page.setViewport({ width: viewportWidth, height: 10, deviceScaleFactor: 1 });
    this._receiptPage = page;
    return page;
  }

  async executePrintJob(printData, startHrTime) {
    const {
      ticketNumber,
      departmentName,
      date,
      time,
      departmentCode,
      hospitalName,
      city,
      address,
      hospitalTagline,
      hospitalContact,
      phone,
      targetPrinter,
      paperWidth,
      receiptTemplate,
      logoDataUri,
      isTestPrint,
      isReprint,
      waitingCount,
      waitTime,
      customization,
      printRequestId,
      trackingUrl,
      qrCodeDataUri,
      qrCodeSvg,
      showQrTracking,
      qrLabelEn,
      qrLabelUr
    } = printData;

    const tStart = startHrTime || process.hrtime.bigint();
    const reqId = (typeof printRequestId === 'string' && printRequestId.slice(0, 64)) || `srv_${Date.now().toString(36)}`;
    const printerSelectMs = Number(printData._printerSelectMs) || 0;

    // 1. Generate HTML (shared templates — independent of screen themes)
    const tHtml0 = process.hrtime.bigint();
    const htmlContent = this.createTicketContent({
      ticketNumber,
      departmentName,
      date,
      time,
      departmentCode,
      hospitalName,
      city,
      address,
      hospitalTagline,
      hospitalContact,
      phone,
      paperWidth,
      receiptTemplate,
      logoDataUri,
      isTestPrint,
      isReprint,
      waitingCount,
      waitTime,
      customization,
      trackingUrl,
      qrCodeDataUri,
      qrCodeSvg,
      showQrTracking,
      qrLabelEn,
      qrLabelUr
    });
    const htmlMs = Number(process.hrtime.bigint() - tHtml0) / 1e6;

    // 2. Generate PDF via Puppeteer (reused page + setContent; wait for fonts/images)
    const tPdf0 = process.hrtime.bigint();
    const tempDir = os.tmpdir();
    const uniqueDocId = `qms_ticket_${ticketNumber}_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    const tempPdf = path.join(tempDir, `${uniqueDocId}.pdf`);
    const submissionStartTime = Date.now();

    let browser = null;
    let page = null;
    let createdEphemeralPage = false;
    // Thermal receipt printers get raw ESC/POS (image + cut), never a driver-sized page:
    // their drivers offer 3276 mm roll forms and would feed metres of blank paper.
    const useEscPos = thermalEscPos.shouldUseEscPos(targetPrinter);
    let escposJob = null;

    try {
      if (typeof this.getBrowserInstance === 'function') {
        browser = await this.getBrowserInstance();
      } else {
        browser = await this.getBrowserInstanceInternal();
      }

      if (!browser || !browser.isConnected()) {
        throw new Error('Prewarmed browser instance is unavailable');
      }

      if (this._receiptPageBusy) {
        page = await browser.newPage();
        createdEphemeralPage = true;
        page.setDefaultTimeout(8000);
        const viewportWidth = paperWidth === '58mm' ? 219 : 302;
        await page.setViewport({ width: viewportWidth, height: 10, deviceScaleFactor: 1 });
      } else {
        this._receiptPageBusy = true;
        page = await this._getReusableReceiptPage(browser, paperWidth);
      }

      // setContent avoids data: URL encode + full navigation cost of page.goto
      await page.setContent(htmlContent, { waitUntil: 'domcontentloaded', timeout: 8000 });
      try {
        await page.evaluate(async () => {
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
        });
      } catch (_) {}

      let fullHeight = 200;
      try {
        fullHeight = await page.evaluate(() =>
          Math.max(
            document.body.scrollHeight,
            document.documentElement.scrollHeight,
            document.body.offsetHeight
          )
        );
      } catch (e) {
        fullHeight = 200;
      }

      const pdfWidthMm = paperWidth === '58mm' ? 58 : 80;
      // Never let a short ticket produce a page wider than tall (landscape).
      const pdfHeightMm = Math.max(Math.ceil(fullHeight * 25.4 / 96 + 4), pdfWidthMm + 1);
      if (useEscPos) {
        const viewportWidth = paperWidth === '58mm' ? 219 : 302;
        await page.setViewport({ width: viewportWidth, height: Math.max(10, Math.ceil(fullHeight)), deviceScaleFactor: 2 });
        const png = await page.screenshot({ type: 'png', fullPage: true, omitBackground: false });
        const mono = thermalEscPos.rasterizeToMono(
          thermalEscPos.decodePng(Buffer.from(png)),
          thermalEscPos.PRINT_DOTS[paperWidth === '58mm' ? '58mm' : '80mm']
        );
        escposJob = thermalEscPos.buildEscPosJob(mono, { copies: isTestPrint ? 1 : 2 });
      } else await page.pdf({
        path: tempPdf,
        width: paperWidth === '58mm' ? '58mm' : '80mm',
        height: `${pdfHeightMm}mm`,
        landscape: false,
        margin: { top: '0mm', right: '0mm', bottom: '0mm', left: '0mm' },
        printBackground: true
      });

      if (createdEphemeralPage) {
        try { await page.close(); } catch (_) {}
      }
      page = null;
    } catch (renderError) {
      if (page && createdEphemeralPage) {
        try { await page.close(); } catch (e) {}
      }
      // Drop poisoned reusable page so the next job recreates it
      if (!createdEphemeralPage) {
        try {
          if (this._receiptPage && !this._receiptPage.isClosed()) await this._receiptPage.close();
        } catch (_) {}
        this._receiptPage = null;
      }
      try { if (fs.existsSync(tempPdf)) fs.unlinkSync(tempPdf); } catch (e) {}
      throw new Error(`PDF rendering failed: ${renderError.message}`);
    } finally {
      if (!createdEphemeralPage) {
        this._receiptPageBusy = false;
      }
    }

    const renderMs = Number(process.hrtime.bigint() - tPdf0) / 1e6;

    // 3. Submit PDF to Windows Spooler via SumatraPDF or pdf-to-printer
    const tSpool0 = process.hrtime.bigint();
    const sumatraExe = this.findSumatraExecutable();
    let printMethodUsed = 'SumatraPDF';
    const copies = isTestPrint ? 1 : 2;

    try {
      if (escposJob) {
        printMethodUsed = 'ESC/POS-RAW';
        await thermalEscPos.submitRawToWindowsPrinter(targetPrinter.name, escposJob, { docName: uniqueDocId });
      } else if (sumatraExe) {
        await this.submitViaSumatra(sumatraExe, tempPdf, targetPrinter.name, copies);
      } else if (this.pdfToPrinter) {
        printMethodUsed = 'pdf-to-printer';
        await this.pdfToPrinter.print(tempPdf, {
          printer: targetPrinter.name,
          copies,
          silent: true
        });
      } else {
        printMethodUsed = 'PowerShell-Raw';
        throw new Error('Two-copy receipt printing requires SumatraPDF or pdf-to-printer. No plaintext fallback submitted.');
      }
    } catch (spoolErr) {
      this.invalidatePrintersCache();
      setTimeout(() => {
        try { if (fs.existsSync(tempPdf)) fs.unlinkSync(tempPdf); } catch (e) {}
      }, 2000);
      const isUncertain = isPrintOutcomeUncertain(spoolErr);
      console.warn(`⚠️ [SPOOLER SUBMIT NOTICE] ${isUncertain ? 'UNCERTAIN' : 'FAILED'}: ${spoolErr.message}`);
      return {
        success: false,
        submitted: false,
        isUncertain,
        printerName: targetPrinter.name,
        code: spoolErr.code || (isUncertain ? 'PRINT_TIMEOUT' : 'SPOOLER_SUBMIT_FAILED'),
        error: spoolErr.message || 'Spooler submission failed',
        method: printMethodUsed,
        printRequestId: reqId,
        physicalOutputConfirmed: false,
        timings: {
          htmlMs: Number(htmlMs.toFixed(1)),
          renderMs: Number(renderMs.toFixed(1)),
          spoolerMs: Number((Number(process.hrtime.bigint() - tSpool0) / 1e6).toFixed(1)),
          totalMs: Number((Number(process.hrtime.bigint() - tStart) / 1e6).toFixed(1))
        }
      };
    }

    const spoolerMs = Number(process.hrtime.bigint() - tSpool0) / 1e6;
    const totalMs = Number(process.hrtime.bigint() - tStart) / 1e6;

    // Asynchronously delete temp PDF after brief retention for spooler reading
    setTimeout(() => {
      try { if (fs.existsSync(tempPdf)) fs.unlinkSync(tempPdf); } catch (e) {}
    }, 4000);

    // Do NOT await Get-PrintJob here. Measured execSync Get-PrintJob ≈ 1.1–1.5s and
    // blocks the Node event loop, so Promise.race timeouts cannot interrupt it.
    // Evidence is best-effort and logged asynchronously after the client already gets submit success.
    // Sumatra/pdf-to-printer success still only means spool acceptance — not paper motion.
    const spoolerEvidence = {
      deferred: true,
      verified: false,
      correlated: false,
      matchedJob: null,
      reason: 'evidence_deferred_after_submit'
    };
    const spoolerAcceptedClaim = false;
    const spoolerEvidenceMs = 0;

    setImmediate(() => {
      const tEv = process.hrtime.bigint();
      this.querySpoolerJobsAsync(targetPrinter.name, {
        uniqueDocId,
        submissionStartTime
      }).then((evidence) => {
        const evMs = Number(process.hrtime.bigint() - tEv) / 1e6;
        if (evidence && evidence.verified && evidence.correlated && evidence.matchedJob) {
          console.log(
            `🖨️ [SPOOL EVIDENCE] req=${reqId} correlated job=${evidence.matchedJob.id} evidenceMs=${evMs.toFixed(1)} (async; did not delay submit response)`
          );
        } else {
          console.log(
            `🖨️ [SPOOL EVIDENCE] req=${reqId} not_correlated evidenceMs=${evMs.toFixed(1)} reason=${(evidence && evidence.reason) || 'none'} (async)`
          );
        }
      }).catch((evErr) => {
        console.log(`🖨️ [SPOOL EVIDENCE] req=${reqId} error=${evErr.message} (async)`);
      });
    });

    console.log(
      `🖨️ [PRINT SUBMITTED] req=${reqId} Ticket: ${ticketNumber} | Doc: "${uniqueDocId}" | Printer: "${targetPrinter.name}" | Copies: ${copies} | Method: ${printMethodUsed} | HTML: ${htmlMs.toFixed(1)}ms, PDF: ${renderMs.toFixed(1)}ms, Spooler: ${spoolerMs.toFixed(1)}ms, Evidence: deferred, Total: ${totalMs.toFixed(1)}ms | paperStart=unconfirmed`
    );

    const statusNote =
      "Print command completed successfully (spool submission). Windows spooler job correlation runs asynchronously and does not confirm physical paper start/delivery.";

    return {
      success: true,
      submitted: true,
      isUncertain: false,
      printerName: targetPrinter.name,
      message: "Print command completed successfully.",
      statusNote,
      spoolerAcceptedClaim,
      spoolerEvidence,
      uniqueDocId,
      correlatedSpoolerJob: null,
      ticketNumber,
      paperWidth,
      copies,
      method: printMethodUsed,
      printRequestId: reqId,
      physicalOutputConfirmed: false,
      timings: {
        printerSelectMs,
        htmlMs: Number(htmlMs.toFixed(1)),
        renderMs: Number(renderMs.toFixed(1)),
        spoolerMs: Number(spoolerMs.toFixed(1)),
        spoolerEvidenceMs,
        totalMs: Number(totalMs.toFixed(1)),
        note: 'totalMs ends at spool submit; evidence deferred; physical paper start is not measured'
      }
    };
  }

  _parseSpoolerJobsOutput(out, options = {}) {
    const { uniqueDocId, submissionStartTime } = options;
    if (!out) {
      return { verified: true, jobCount: 0, correlated: false, matchedJob: null, jobs: [] };
    }
    let parsed = JSON.parse(out);
    if (!Array.isArray(parsed)) parsed = [parsed];

    const mappedJobs = parsed.map(j => {
      let submittedEpoch = null;
      if (typeof j.SubmittedTime === 'string') {
        const match = j.SubmittedTime.match(/\/Date\((\d+)\)\//);
        if (match) {
          submittedEpoch = Number(match[1]);
        } else {
          const parsedDate = Date.parse(j.SubmittedTime);
          if (!Number.isNaN(parsedDate)) submittedEpoch = parsedDate;
        }
      }
      return {
        id: j.Id,
        status: j.JobStatus,
        document: j.DocumentName,
        submitted: j.SubmittedTime,
        submittedEpoch
      };
    });

    let matchedJob = null;
    if (uniqueDocId) {
      const needle = String(uniqueDocId).toLowerCase();
      matchedJob = mappedJobs.find(j => {
        if (!j.document) return false;
        const docLower = String(j.document).toLowerCase();
        const docMatches = docLower.includes(needle) || needle.includes(docLower);
        if (!docMatches) return false;
        if (submissionStartTime && j.submittedEpoch) {
          return j.submittedEpoch >= (submissionStartTime - 5000);
        }
        return true;
      });
    }

    return {
      verified: true,
      jobCount: mappedJobs.length,
      correlated: Boolean(matchedJob),
      matchedJob: matchedJob || null,
      jobs: mappedJobs
    };
  }

  /**
   * Non-blocking async Windows Spooler job query — never blocks the Node event loop.
   */
  querySpoolerJobsAsync(printerName, options = {}) {
    if (!printerName || process.platform !== 'win32') {
      return Promise.resolve({ verified: false, jobCount: 0, correlated: false, matchedJob: null, reason: 'Unsupported platform or empty printer' });
    }
    return new Promise((resolve) => {
      const psScript = `
$raw = [Console]::In.ReadToEnd() | ConvertFrom-Json
Get-PrintJob -PrinterName $raw.printerName -ErrorAction SilentlyContinue | Select-Object -Property Id, JobStatus, DocumentName, SubmittedTime | ConvertTo-Json -Compress
`.trim();
      const pwshExe = getPowerShellExe();
      const child = execFile(
        pwshExe,
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', psScript],
        { encoding: 'utf8', timeout: 3000, windowsHide: true, maxBuffer: 1024 * 1024 },
        (err, stdout) => {
          if (err) {
            return resolve({ verified: false, jobCount: 0, correlated: false, matchedJob: null, error: err.message });
          }
          try {
            resolve(this._parseSpoolerJobsOutput(String(stdout || '').trim(), options));
          } catch (parseErr) {
            resolve({ verified: false, jobCount: 0, correlated: false, matchedJob: null, error: parseErr.message });
          }
        }
      );
      try {
        child.stdin.setEncoding('utf8');
        child.stdin.write(JSON.stringify({ printerName: String(printerName || '') }));
        child.stdin.end();
      } catch (pipeErr) {
        resolve({ verified: false, jobCount: 0, correlated: false, matchedJob: null, error: pipeErr.message });
      }
    });
  }

  /**
   * Queries the Windows Spooler for active print jobs to obtain concrete correlated evidence.
   * Correlates submission with unique document identifier, printer name, and submission time.
   */
  querySpoolerJobs(printerName, options = {}) {
    if (!printerName || process.platform !== 'win32') {
      return { verified: false, jobCount: 0, correlated: false, matchedJob: null, reason: 'Unsupported platform or empty printer' };
    }
    try {
      const psScript = `
$raw = [Console]::In.ReadToEnd() | ConvertFrom-Json
Get-PrintJob -PrinterName $raw.printerName -ErrorAction SilentlyContinue | Select-Object -Property Id, JobStatus, DocumentName, SubmittedTime | ConvertTo-Json -Compress
`.trim();
      const pwshExe = getPowerShellExe();
      const out = execFileSync(
        pwshExe,
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', psScript],
        {
          input: JSON.stringify({ printerName: String(printerName || '') }),
          encoding: 'utf8',
          timeout: 3000,
          windowsHide: true
        }
      ).trim();
      return this._parseSpoolerJobsOutput(out, options);
    } catch (e) {
      return { verified: false, jobCount: 0, correlated: false, matchedJob: null, error: e.message };
    }
  }

  /**
   * Spawns SumatraPDF to print directly to the target printer silently
   */
  submitViaSumatra(sumatraExe, pdfPath, printerName, copies = 2) {
    return new Promise((resolve, reject) => {
      const args = ['-print-to', printerName, '-print-settings', String(copies) + 'x,portrait', '-silent', '-exit-when-done', pdfPath];
      const proc = spawn(sumatraExe, args, { timeout: 8000, windowsVerbatimArguments: false });

      let stderrData = '';
      proc.stderr.on('data', (d) => { stderrData += d.toString(); });

      proc.on('error', (err) => {
        const error = new Error(`SumatraPDF process error: ${err.message}`);
        error.code = 'SUMATRA_SPAWN_ERROR';
        error.isUncertain = false;
        reject(error);
      });

      proc.on('close', (code, signal) => {
        if (code === 0) {
          resolve(true);
        } else if (signal === 'SIGTERM' || proc.killed) {
          const timeoutErr = new Error(`SumatraPDF spooling timed out after 8s: ${stderrData}`);
          timeoutErr.code = 'PRINT_TIMEOUT';
          timeoutErr.isUncertain = true;
          reject(timeoutErr);
        } else {
          const exitErr = new Error(`SumatraPDF exited with code ${code}: ${stderrData}`);
          exitErr.code = 'SUMATRA_EXEC_FAILED';
          exitErr.isUncertain = false;
          reject(exitErr);
        }
      });
    });
  }

  /**
   * Fast PowerShell plaintext fallback without arbitrary sleep delays
   */
  submitViaPowerShell(htmlContent, printerName) {
    return new Promise((resolve, reject) => {
      const plainText = this.extractTextFromHTML(htmlContent);
      const uniqueSuffix = `${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
      const tempTxt = path.join(os.tmpdir(), `qms_ticket_${uniqueSuffix}.txt`);
      fs.writeFileSync(tempTxt, plainText, 'utf8');

      const psScript = `
$raw = [Console]::In.ReadToEnd() | ConvertFrom-Json
Get-Content $raw.filePath -Raw | Out-Printer -Name $raw.printerName
`.trim();

      const pwshExe = getPowerShellExe();
      const child = execFile(
        pwshExe,
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', psScript],
        { timeout: 5000, windowsHide: true },
        (err) => {
          try { if (fs.existsSync(tempTxt)) fs.unlinkSync(tempTxt); } catch (e) {}
          if (err) {
            return reject(new Error(`PowerShell Out-Printer failed: ${err.message}`));
          }
          resolve(true);
        }
      );

      try {
        child.stdin.setEncoding('utf8');
        child.stdin.write(JSON.stringify({ filePath: tempTxt, printerName: String(printerName || '') }));
        child.stdin.end();
      } catch (pipeErr) {
        try { if (fs.existsSync(tempTxt)) fs.unlinkSync(tempTxt); } catch (e) {}
        return reject(pipeErr);
      }
    });
  }

  /**
   * Brand-independent receipt HTML generator (58/80mm + Compact/Standard/Large Number).
   * Screen themes are intentionally ignored.
   */
  createTicketContent(ticketData, options = {}) {
    return createReceiptHtml(ticketData, options);
  }

  /** Admin preview helper — returns HTML without spooling */
  previewReceipt(ticketData = {}, options = {}) {
    return createReceiptHtml(ticketData, options);
  }

  listTemplates() {
    return listReceiptTemplates();
  }

  extractTextFromHTML(html) {
    let text = html
      .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '')
      .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, '')
      .replace(/<[^>]+>/g, '\n')
      .replace(/&nbsp;/g, ' ')
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/\n\s*\n\s*\n/g, '\n\n')
      .trim();

    return text
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
      .join('\n');
  }

  // Legacy addToQueue support for backward compatibility with external scripts
  async addToQueue(printData) {
    const job = {
      id: Date.now() + Math.random(),
      data: printData,
      status: 'pending',
      retries: 0,
      addedAt: new Date()
    };
    this.queue.push(job);
    if (!this.isProcessing) {
      setImmediate(() => this.processQueue());
    }
    return job.id;
  }

  cleanup() {
    const now = new Date();
    if (this.queue.length > 0) {
      this.queue = this.queue.filter((job) => now - job.addedAt <= 300000);
    }
    if (this.consecutivePrints > 0 && now - this.lastPrintTime > 60000) {
      this.consecutivePrints = 0;
    }
  }

  getStatus() {
    return {
      queueLength: this.queue.length,
      isProcessing: this.isProcessing,
      totalProcessed: this.printQueueProcessed,
      consecutivePrints: this.consecutivePrints,
      configuredPrinter: this.configuredPrinter,
      defaultPaperWidth: this.defaultPaperWidth,
      sumatraExecutable: this.findSumatraExecutable(),
      puppeteerLoaded: Boolean(this.puppeteer),
      puppeteerUsable: Boolean((this.internalBrowser && this.internalBrowser.isConnected()) || this._puppeteerVerifiedUsable),
      jobLedger: printJobTracker.getStatusSummary(),
      features: [
        'brand_independent_printing',
        'puppeteer_pdf_pipeline',
        'sumatra_silent_printing',
        'virtual_printer_exclusion',
        '58mm_80mm_layouts',
        'receipt_templates_compact_standard_large',
        'print_job_idempotency',
        'reprint_same_ticket',
        'explicit_print_modes'
      ]
    };
  }

  clearQueue() {
    const cleared = this.queue.length;
    this.queue = [];
    this.isProcessing = false;
    return cleared;
  }

  async resetBrowserQueue() {
    this.consecutivePrints = 0;
    this.lastPrintTime = 0;
    this.browserResetCounter++;
    return { success: true, message: 'Browser print queue reset' };
  }
}

async function verifyPuppeteerUsable(printingSystemInstance) {
  const ps = printingSystemInstance || new PrintingSystem();
  return await ps.verifyPuppeteerUsable();
}

module.exports = {
  PrintingSystem,
  isValidSumatraBinary,
  isValidChromiumBinary,
  findChromiumExecutable,
  verifyPuppeteerUsable,
  resolveLogoDataUri,
  formatTicketNumberWithZeros,
  createReceiptHtml,
  printJobTracker,
  JOB_STATES,
  PRINT_MODES
};
