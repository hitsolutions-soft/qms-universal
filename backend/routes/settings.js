const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const dal = require('../config/dal');
const { authenticateToken, requireAdmin } = require('../middleware/auth');
const backupHelper = require('../utils/backupHelper');
const { requestCloudSync } = require('../utils/requestCloudSync');
const setupTokenService = require('../services/setupTokenService');
const analyticsRouter = require('./analytics');
const { normalizePatientCounterTheme } = require('../utils/patientCounterTheme');
const { emitPublicCounterUpdated } = require('../utils/counterDisplayPayload');

let isSetupInProgress = false;

const jwtSecretService = require('../services/jwtSecretService');

const getJwtSecret = () => jwtSecretService.getJwtSecret();
const getJwtRefreshSecret = () => jwtSecretService.getJwtRefreshSecret();

const MAX_VIDEO_UPLOAD_SIZE = 500 * 1024 * 1024; // 500MB limit
const isElectron = Boolean(process.versions && process.versions.electron);
const getUploadDir = (sub = '') => {
  let base;
  if (process.env.UPLOADS_DIR) {
    base = process.env.UPLOADS_DIR;
  } else if (isElectron && process.env.APPDATA) {
    base = path.join(process.env.APPDATA, 'Hospital Queue Management System', 'uploads');
  } else {
    base = path.join(process.cwd(), 'uploads');
  }
  const full = sub ? path.join(base, sub) : base;
  if (!fs.existsSync(full)) {
    fs.mkdirSync(full, { recursive: true });
  }
  return full;
};

// Configure multer for logo uploads
const logoStorage = multer.diskStorage({
  destination: function (req, file, cb) {
    cb(null, getUploadDir('logo'));
  },
  filename: function (req, file, cb) {
    const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
    cb(null, 'logo-' + uniqueSuffix + path.extname(file.originalname));
  }
});

// Configure multer for video uploads
const videoStorage = multer.diskStorage({
  destination: function (req, file, cb) {
    cb(null, getUploadDir('videos'));
  },
  filename: function (req, file, cb) {
    const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
    cb(null, 'video-' + uniqueSuffix + path.extname(file.originalname));
  }
});

const ALLOWED_LOGO_MIME = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/webp',
  'image/gif',
  'image/svg+xml'
]);

const imageFileFilter = (req, file, cb) => {
  const mime = String(file.mimetype || '').toLowerCase();
  if (ALLOWED_LOGO_MIME.has(mime) || mime.startsWith('image/')) {
    cb(null, true);
  } else {
    cb(new Error('Only image files are allowed (PNG, JPG, SVG, WebP, or GIF).'), false);
  }
};

const videoFileFilter = (req, file, cb) => {
  if (file.mimetype.startsWith('video/')) {
    cb(null, true);
  } else {
    cb(new Error('Only video files are allowed!'), false);
  }
};

const logoUpload = multer({
  storage: logoStorage,
  fileFilter: imageFileFilter,
  limits: { fileSize: 5 * 1024 * 1024 }
});

const videoUpload = multer({
  storage: videoStorage,
  fileFilter: videoFileFilter,
  limits: { fileSize: MAX_VIDEO_UPLOAD_SIZE }
});

// POST /api/settings/upload-logo
router.post('/upload-logo', authenticateToken, requireAdmin, logoUpload.single('logo'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({
        success: false,
        error: 'No file uploaded. Please select a valid image file.'
      });
    }

    const logoUrl = `/uploads/logo/${req.file.filename}`;
    const settings = await dal.upsertSystemSettings({ hospitalLogo: logoUrl });

    const io = req.app.get('io');
    if (io) io.emit('settings-updated', settings);

    res.json({
      success: true,
      message: 'Logo uploaded successfully',
      logoUrl: settings.hospitalLogo || settings.hospital_logo,
      settings: settings
    });
  } catch (error) {
    console.error('❌ Error uploading logo:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// POST /api/settings/upload-video
router.post('/upload-video', authenticateToken, requireAdmin, videoUpload.single('video'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ success: false, error: 'No video file uploaded' });
    }

    res.json({
      success: true,
      message: 'Video uploaded successfully',
      videoUrl: `/uploads/videos/${req.file.filename}`,
      filename: req.file.filename
    });
  } catch (error) {
    console.error('❌ Error uploading video:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// POST /api/settings/upload-background
router.post('/upload-background', authenticateToken, requireAdmin, logoUpload.single('background'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ success: false, error: 'No background image uploaded' });
    }

    res.json({
      success: true,
      message: 'Background image uploaded successfully',
      imageUrl: `/uploads/logo/${req.file.filename}`,
      filename: req.file.filename
    });
  } catch (error) {
    console.error('❌ Error uploading background image:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// DELETE /api/settings/logo
router.delete('/logo', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const current = await dal.getSystemSettings();
    const oldLogo = current?.hospitalLogo;

    // 1. Update database first to guarantee atomic state transition
    const settings = await dal.upsertSystemSettings({ hospitalLogo: '' });

    // 2. Safely remove file from approved upload directory if path is local
    if (oldLogo && typeof oldLogo === 'string' && oldLogo.includes('/uploads/logo/')) {
      const filename = path.basename(oldLogo);
      const safeDir = path.resolve(getUploadDir('logo'));
      const targetPath = path.resolve(safeDir, filename);

      // Strict containment check: targetPath must remain inside safeDir
      if (targetPath.startsWith(safeDir) && fs.existsSync(targetPath)) {
        try {
          fs.unlinkSync(targetPath);
        } catch (unlinkErr) {
          console.warn('⚠️ Could not remove logo file from disk:', unlinkErr.message);
        }
      }
    }

    const io = req.app.get('io');
    if (io) io.emit('settings-updated', settings);
    res.json({
      success: true,
      message: 'Logo removed successfully',
      settings
    });
  } catch (error) {
    console.error('❌ Error deleting logo:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// DELETE /api/settings/background/:screenType
router.delete('/background/:screenType', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const { screenType } = req.params;
    const validScreens = ['waitingScreen', 'dispenserSettings', 'counterScreen', 'individualWaiting'];
    if (!validScreens.includes(screenType)) {
      return res.status(400).json({ success: false, error: 'Invalid screen type' });
    }
    const current = await dal.getSystemSettings();
    const updatedScreenObj = { ...(current[screenType] || {}), backgroundImage: '' };
    const settings = await dal.upsertSystemSettings({ [screenType]: updatedScreenObj });
    const io = req.app.get('io');
    if (io) io.emit('settings-updated', settings);
    res.json({
      success: true,
      message: 'Background removed successfully',
      settings
    });
  } catch (error) {
    console.error('❌ Error deleting background image:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// GET /api/settings
router.get('/', async (req, res) => {
  try {
    let settings = await dal.getSystemSettings();
    if (!settings) {
      settings = await dal.upsertSystemSettings({
        hospitalName: 'Queue Management System',
        hospitalLogo: '',
        language: 'en',
        isSetupComplete: false,
        maxWaitTime: 30,
        soundNotifications: true
      });
    }
    res.json(settings);
  } catch (error) {
    console.error('❌ Error fetching settings:', error);
    res.status(500).json({ error: error.message });
  }
});

// PUT /api/settings
router.put('/', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const body = { ...req.body };
    const nameCandidate = body.hospitalName !== undefined ? body.hospitalName : body.hospital_name;
    if (nameCandidate !== undefined) {
      const trimmedName = typeof nameCandidate === 'string' ? nameCandidate.trim() : '';
      if (!trimmedName) {
        return res.status(400).json({
          success: false,
          error: 'Organization name is required'
        });
      }
      if (trimmedName.length > 60) {
        return res.status(400).json({
          success: false,
          error: 'Organization name must be 60 characters or fewer'
        });
      }
      body.hospitalName = trimmedName;
      delete body.hospital_name;
    }
    if (body.maxWaitTime !== undefined || body.max_wait_time !== undefined) {
      const waitRaw = body.maxWaitTime !== undefined ? body.maxWaitTime : body.max_wait_time;
      const wait = parseInt(waitRaw, 10);
      if (!Number.isFinite(wait) || wait < 5 || wait > 120) {
        return res.status(400).json({
          success: false,
          error: 'Estimated wait display cap must be between 5 and 120 minutes'
        });
      }
      body.maxWaitTime = wait;
      delete body.max_wait_time;
    }
    if (body.patientCounterScreen !== undefined || body.patient_counter_screen !== undefined) {
      try {
        body.patientCounterScreen = normalizePatientCounterTheme(
          body.patientCounterScreen !== undefined ? body.patientCounterScreen : body.patient_counter_screen
        );
      } catch (themeError) {
        return res.status(themeError.status || 400).json({
          success: false,
          error: themeError.message
        });
      }
    }
    if (body.feedbackSettings !== undefined || body.feedback_settings !== undefined) {
      const rawFb = body.feedbackSettings !== undefined ? body.feedbackSettings : body.feedback_settings;
      if (rawFb && typeof rawFb === 'object') {
        const { DEFAULT_FEEDBACK_SETTINGS, normalizeSupportedLanguages } = require('../services/feedbackValidator');
        const { validateHeadOfficeUrl } = require('../utils/headOfficeUrlValidator');
        const mergedFb = { ...DEFAULT_FEEDBACK_SETTINGS, ...rawFb };
        const rawUrl = typeof mergedFb.publicBaseUrl === 'string' ? mergedFb.publicBaseUrl.trim() : '';
        if (rawUrl) {
          try {
            const parsed = validateHeadOfficeUrl(rawUrl, { forceProduction: true });
            mergedFb.publicBaseUrl = (parsed.origin + parsed.pathname).replace(/\/+$/, '');
          } catch (urlErr) {
            return res.status(400).json({
              success: false,
              code: urlErr.code || 'INVALID_PUBLIC_QR_URL',
              error: `Public QR Feedback URL must be an internet-accessible HTTPS URL (no localhost or private LAN IP): ${urlErr.message}`
            });
          }
        } else {
          mergedFb.publicBaseUrl = '';
        }
        mergedFb.qrMode = mergedFb.qrMode === 'dedicated_feedback' ? 'dedicated_feedback' : 'unified_track_feedback';
        mergedFb.organizationProfile = ['hospital', 'government', 'banking', 'universal'].includes(mergedFb.organizationProfile)
          ? mergedFb.organizationProfile
          : 'universal';
        mergedFb.supportedLanguages = normalizeSupportedLanguages(mergedFb.supportedLanguages);
        mergedFb.defaultLanguage = mergedFb.supportedLanguages.includes(String(mergedFb.defaultLanguage || 'en').toLowerCase())
          ? String(mergedFb.defaultLanguage || 'en').toLowerCase()
          : mergedFb.supportedLanguages[0];
        mergedFb.enabled = mergedFb.enabled !== false;
        mergedFb.qrFallbackToAnonymous = mergedFb.qrFallbackToAnonymous !== false;
        const autoReset = parseInt(mergedFb.defaultDispenserAutoResetSeconds, 10);
        mergedFb.defaultDispenserAutoResetSeconds = Number.isFinite(autoReset) ? Math.min(30, Math.max(3, autoReset)) : 6;
        const inactivity = parseInt(mergedFb.defaultDispenserInactivityTimeoutSeconds, 10);
        mergedFb.defaultDispenserInactivityTimeoutSeconds = Number.isFinite(inactivity) ? Math.min(180, Math.max(15, inactivity)) : 45;
        body.feedbackSettings = mergedFb;
        delete body.feedback_settings;
      }
    }
    const settings = await dal.upsertSystemSettings(body);

    const printingSystem = req.app.get('printingSystem');
    if (printingSystem) {
      if (req.body.printerName !== undefined) printingSystem.setConfiguredPrinter(req.body.printerName);
      if (req.body.paperWidth !== undefined) printingSystem.setPaperWidth(req.body.paperWidth);
    }

    const voiceLanguageResolver = req.app.get('voiceLanguageResolver');
    if (voiceLanguageResolver && typeof voiceLanguageResolver.invalidate === 'function') {
      voiceLanguageResolver.invalidate();
    }

    const io = req.app.get('io');
    if (io) io.emit('settings-updated', settings);

    res.json(settings);
  } catch (error) {
    console.error('❌ Error updating settings:', error);
    res.status(500).json({ error: error.message });
  }
});

// POST /api/settings/patient-counter-theme/apply
// Saves the organization patient-screen theme and clears per-counter overrides.
router.post('/patient-counter-theme/apply', authenticateToken, requireAdmin, async (req, res) => {
  try {
    let theme;
    try {
      theme = normalizePatientCounterTheme(req.body || {});
    } catch (themeError) {
      return res.status(themeError.status || 400).json({
        success: false,
        error: themeError.message
      });
    }

    const settings = await dal.upsertSystemSettings({ patientCounterScreen: theme });
    const cleared = typeof dal.clearCounterPatientThemeOverrides === 'function'
      ? await dal.clearCounterPatientThemeOverrides()
      : [];
    const counters = await dal.getCounters();

    const io = req.app.get('io');
    if (io) {
      io.emit('settings-updated', settings);
      io.emit('patient-counter-theme', {
        theme,
        overridesCleared: true,
        clearedCount: cleared.length
      });
      counters.forEach((counter) => emitPublicCounterUpdated(io, counter));
    }

    try {
      await dal.createActivity({
        action: 'PATIENT_COUNTER_THEME_APPLIED',
        details: `Applicant counter screens set to ${theme.preset}${theme.customColor ? ` ${theme.customColor}` : ''}; cleared ${cleared.length} per-counter theme override${cleared.length === 1 ? '' : 's'}`,
        user: req.user
      });
    } catch (activityError) {
      console.warn('⚠️ Applicant counter theme saved but activity log failed:', activityError.message);
    }

    res.json({
      success: true,
      theme,
      overridesCleared: cleared.length,
      counterCount: counters.length,
      settings
    });
  } catch (error) {
    console.error('❌ Error applying applicant counter theme:', error);
    res.status(500).json({
      success: false,
      error: error.message || 'Failed to apply applicant counter theme'
    });
  }
});

// PUT /api/settings/advertisements
router.put('/advertisements', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const advertisements = req.body.advertisements || [];
    const settings = await dal.upsertSystemSettings({ advertisements });

    const io = req.app.get('io');
    if (io) io.emit('advertisements-updated', advertisements);

    res.json(settings);
  } catch (error) {
    console.error('❌ Error updating advertisements:', error);
    res.status(500).json({ error: error.message });
  }
});

// POST /api/settings/reset
router.post('/reset', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const defaultSettings = await dal.upsertSystemSettings({
      hospitalName: 'Queue Management System',
      hospitalLogo: '',
      isSetupComplete: false,
      language: 'en',
      maxWaitTime: 30,
      soundNotifications: true
    });

    const io = req.app.get('io');
    if (io) io.emit('settings-updated', defaultSettings);

    res.json(defaultSettings);
  } catch (error) {
    console.error('❌ Error resetting settings:', error);
    res.status(500).json({ error: error.message });
  }
});

// POST /api/settings/reset-ticket-numbers
router.post('/reset-ticket-numbers', authenticateToken, requireAdmin, async (req, res) => {
  try {
    await dal.resetTicketNumbers();

    const io = req.app.get('io');
    if (io) {
      io.emit('ticket-numbers-reset', { timestamp: new Date() });
      io.emit('tickets-cleared', []);
      io.emit('counters-updated', []);
    }

    res.json({
      success: true,
      message: 'Ticket numbers reset successfully.'
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// GET /api/settings/setup-status
router.get('/setup-status', async (req, res) => {
  try {
    const settings = await dal.getSystemSettings();
    const adminUsers = await dal.getUsers({ role: 'admin' });
    const hasAdmin = Array.isArray(adminUsers) && adminUsers.length > 0;

    if (!settings) {
      return res.json({
        success: true,
        isSetupComplete: false,
        hasAdmin: false,
        hospitalName: '',
        settings: null
      });
    }

    // Keep setup closed after initialization (Requirement 3):
    // Even if an administrator is later deactivated or deleted, persistent completion flag remains authoritative.
    // Absence of an active admin must NOT automatically reopen bootstrap.
    const isPersistentComplete = Boolean(settings.isSetupComplete || settings.is_setup_complete);
    const isSetupComplete = isPersistentComplete || hasAdmin;

    let tokenReady = false;
    if (!isSetupComplete) {
      try {
        const initResult = await setupTokenService.ensureSetupTokenInitialized(false);
        tokenReady = Boolean(initResult && initResult.ready);
      } catch (err) {
        console.warn('⚠️ [SETUP_STATUS] Error ensuring setup token:', err.message);
      }
    } else {
      setupTokenService.purgeSetupToken();
    }

    res.json({
      success: true,
      isSetupComplete,
      hasAdmin,
      tokenReady,
      hospitalName: settings.hospitalName || settings.hospital_name || '',
      settings
    });
  } catch (error) {
    const isTransientUnavailable = error && (error.status === 503 || error.code === 'SERVICE_UNAVAILABLE');
    if (isTransientUnavailable) {
      return res.status(503).json({
        success: false,
        code: 'SERVICE_UNAVAILABLE',
        error: 'Database is still initializing. Please retry shortly.'
      });
    }
    console.error('❌ Error checking setup status:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// POST /api/settings/complete-setup
router.post('/complete-setup', async (req, res) => {
  if (isSetupInProgress) {
    return res.status(409).json({
      success: false,
      error: 'Administrator creation is already in progress. Concurrent setup requests are blocked.'
    });
  }

  isSetupInProgress = true;
  try {
    console.log('🚀 ========== FIRST-RUN SETUP SUBMITTED ==========');
    const {
      hospitalInfo,
      departments,
      counters,
      queueSettings,
      adminAccount
    } = req.body;

    // Requirement 1: Require the one-time setup token for EVERY complete-setup request, including localhost.
    // Keep token retrieval restricted to the trusted local Electron setup window.
    // Never expose or log the token.
    const expectedToken = setupTokenService.readExpectedSetupToken();

    const rawIp = (req.socket && req.socket.remoteAddress) || (req.connection && req.connection.remoteAddress) || '';
    const isLoopbackIp = rawIp === '127.0.0.1' || rawIp === '::1' || rawIp === '::ffff:127.0.0.1';
    if (!isLoopbackIp) {
      console.warn(`🛑 Rejected setup attempt: non-loopback IP ${rawIp}`);
      return res.status(403).json({
        success: false,
        error: 'Forbidden: Initial administrator setup is only permitted from the local machine.'
      });
    }

    const port = process.env.PORT || 5000;
    const localPort = (req.socket && req.socket.localPort) || port;
    const origin = (req.headers.origin || '').toLowerCase();
    console.log(`[SETUP_ORIGIN_DIAG] Complete-setup incoming request: Origin='${req.headers.origin}', Host='${req.headers.host}', Port='${port}', LocalPort='${localPort}', RemoteAddress='${rawIp}'`);
    if (origin) {
      const allowedOrigins = [
        `http://localhost:${port}`,
        `http://127.0.0.1:${port}`,
        `http://localhost:${localPort}`,
        `http://127.0.0.1:${localPort}`
      ];
      if (!allowedOrigins.includes(origin)) {
        console.warn(`🛑 Rejected setup attempt: unauthorized Origin (${origin})`);
        return res.status(403).json({
          success: false,
          error: 'Forbidden: Initial administrator setup is only permitted from the local packaged application.'
        });
      }
    }

    const providedToken = (req.headers['x-setup-token'] || req.body.setupToken || '').toString().trim();

    const tokensMatch = Boolean(
      expectedToken &&
      providedToken &&
      expectedToken.length === providedToken.length &&
      crypto.timingSafeEqual(Buffer.from(providedToken), Buffer.from(expectedToken))
    );

    if (!tokensMatch) {
      console.warn(`🛑 Rejected setup attempt: missing or invalid setup token (origin IP: ${rawIp})`);
      return res.status(403).json({
        success: false,
        error: 'Unauthorized: A valid one-time setup token is required to complete initial administrator setup.'
      });
    }

    // Requirement 3: Ensure setup has not already been completed AND no administrator exists
    const currentSettings = await dal.getSystemSettings();
    const isAlreadyComplete = Boolean(currentSettings && (currentSettings.isSetupComplete || currentSettings.is_setup_complete));
    if (isAlreadyComplete) {
      return res.status(403).json({
        success: false,
        error: 'System setup has already been completed. Initial administrator creation is permanently locked.'
      });
    }

    const existingAdmins = await dal.getUsers({ role: 'admin' });
    if (Array.isArray(existingAdmins) && existingAdmins.length > 0) {
      return res.status(403).json({
        success: false,
        error: 'An administrator account already exists. Initial administrator creation is permanently locked.'
      });
    }

    if (!hospitalInfo || !hospitalInfo.hospitalName || !hospitalInfo.hospitalName.trim()) {
      return res.status(400).json({ success: false, error: 'Organization name is required' });
    }

    if (!adminAccount || typeof adminAccount !== 'object') {
      return res.status(400).json({ success: false, error: 'Administrator account details are required.' });
    }

    const targetUsername = (adminAccount.username || '').toString().trim();
    const trimmedPassword = (adminAccount.password || '').toString().trim();

    if (!targetUsername || targetUsername.length < 3 || targetUsername.length > 50) {
      return res.status(400).json({
        success: false,
        error: 'Administrator username must be between 3 and 50 characters in length.'
      });
    }

    // Prohibit shared default or trivial passwords
    if (trimmedPassword === 'admin123' || trimmedPassword.toLowerCase() === 'admin' || trimmedPassword.toLowerCase() === 'password' || trimmedPassword.toLowerCase() === '12345678') {
      return res.status(400).json({
        success: false,
        error: 'Default or trivial administrator passwords (e.g. admin123, password) are strictly prohibited. Please provide a secure password.'
      });
    }

    if (trimmedPassword.length < 8 || trimmedPassword.length > 128) {
      return res.status(400).json({
        success: false,
        error: 'Administrator password must be at least 8 characters in length.'
      });
    }

    const hashedPassword = await bcrypt.hash(trimmedPassword, 12);

    const adminPermissions = {
      canGenerateTickets: true,
      canCallTokens: true,
      canManageCounters: true,
      canViewReports: true,
      canManageUsers: true,
      canManageSettings: true,
      canManageAutoCall: true,
      canManageSmartSystem: true,
      canManageAudio: true,
      canManageQueues: true,
    };

    // Requirement 2: Database-Atomic Bootstrap Execution
    // Executes inside a single transaction with pg_advisory_xact_lock(84729103)
    const { settings, adminUser } = await dal.completeInitialSetupAtomic({
      hospitalInfo,
      queueSettings,
      departments: (departments && Array.isArray(departments)) ? departments : [],
      counters: (counters && Array.isArray(counters)) ? counters : [],
      targetUsername,
      hashedPassword,
      adminPermissions
    });

    console.log(`✅ Database-atomic bootstrap committed successfully for administrator: ${targetUsername}`);

    // Invalidate the setup token after successful commit (Requirement 2)
    setupTokenService.purgeSetupToken();

    // Generate JWT Auth Tokens
    const accessToken = jwt.sign(
      { userId: adminUser.id, username: adminUser.username, role: adminUser.role },
      getJwtSecret(),
      { algorithm: 'HS256', expiresIn: process.env.JWT_EXPIRES_IN || '24h' }
    );
    const refreshToken = jwt.sign(
      { userId: adminUser.id },
      getJwtRefreshSecret(),
      { algorithm: 'HS256', expiresIn: process.env.JWT_REFRESH_EXPIRES_IN || '30d' }
    );

    // Socket Notifications
    const io = req.app.get('io');
    if (io) {
      io.emit('settings-updated', settings);
      io.emit('departments-updated');
      io.emit('counters-updated');
      io.emit('system-setup-completed', { timestamp: new Date() });
    }

    res.json({
      success: true,
      message: 'Organization setup completed successfully',
      settings,
      accessToken,
      refreshToken,
      user: {
        id: adminUser.id,
        _id: adminUser.id,
        username: adminUser.username,
        role: adminUser.role,
        permissions: adminPermissions
      }
    });

  } catch (error) {
    console.error('❌ Error completing initial setup:', error);
    const statusCode = error.status || (error.code === 'SETUP_ALREADY_COMPLETED' || error.code === 'ADMIN_ALREADY_EXISTS' ? 403 : 500);
    res.status(statusCode).json({
      success: false,
      message: 'Failed to complete setup: ' + error.message,
      error: error.message
    });
  } finally {
    isSetupInProgress = false;
  }
});

// DELETE /api/settings/delete-all-data
router.delete('/delete-all-data', authenticateToken, requireAdmin, async (req, res) => {
  try {
    await dal.deleteAllData();

    const io = req.app.get('io');
    if (io) {
      io.emit('system-data-reset', { message: 'All system data has been deleted' });
      io.emit('tickets-cleared', []);
      io.emit('counters-updated', []);
      io.emit('departments-updated', []);
    }

    res.json({
      success: true,
      message: 'All system data deleted successfully'
    });
  } catch (error) {
    console.error('❌ Error deleting all data:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// GET /api/settings/reset-all-tickets/preview - Preview affected ticket counts & explanation
router.get('/reset-all-tickets/preview', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const preview = await dal.getTicketResetPreview();
    const printingSystem = req.app.get('printingSystem');
    const pendingPrintJobs = printingSystem && typeof printingSystem.getStatus === 'function'
      ? (printingSystem.getStatus()?.queueLength || 0)
      : 0;

    res.json({
      success: true,
      preview: {
        ...preview,
        pendingPrintJobs
      },
      explanation: {
        title: 'Reset All Tickets Across All Departments',
        clearedScope: 'All active and historical tickets (waiting, called, serving, held, skipped, completed, cancelled) and ticket-based analytics will be cleared.',
        preservedScope: 'Departments, counters, users, login credentials, permanent links, displays, dispensers, media, audio files, settings, and historical security audit records will remain preserved.',
        sequenceScope: 'Department ticket sequences will restart at 001 using each department\'s existing prefix.',
        backupPolicy: 'A verified recoverable database backup is automatically created and verified before execution. If backup fails, the operation aborts with zero data altered.',
        printSpoolerNote: 'Already-spooled print jobs sent to the physical Windows print queue cannot be recalled by the software.'
      }
    });
  } catch (error) {
    console.error('❌ Error fetching reset preview:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// POST /api/settings/reset-all-tickets - Administrator-only guarded ticket reset
router.post('/reset-all-tickets', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const { password, confirmation } = req.body || {};
    const requestId = (req.body?.requestId || req.headers['x-request-id'] || req.headers['idempotency-key'] || '').toString().trim() || null;

    // 1. Validate confirmation phrase
    if (!confirmation || confirmation.trim() !== 'RESET ALL TICKETS') {
      return res.status(400).json({
        success: false,
        code: 'CONFIRMATION_MISMATCH',
        error: 'Confirmation phrase mismatch. You must type RESET ALL TICKETS exactly.'
      });
    }

    // 2. Validate administrator password
    if (!password || typeof password !== 'string') {
      return res.status(400).json({
        success: false,
        code: 'PASSWORD_REQUIRED',
        error: 'Current administrator password is required to authorize this operation.'
      });
    }

    const adminUser = await dal.getUserByIdWithPassword(req.user.id);
    if (!adminUser || !adminUser.password) {
      return res.status(401).json({
        success: false,
        code: 'ADMIN_NOT_FOUND',
        error: 'Administrator record not found or inaccessible.'
      });
    }

    const isPasswordValid = await bcrypt.compare(password, adminUser.password);
    if (!isPasswordValid) {
      return res.status(401).json({
        success: false,
        code: 'INVALID_PASSWORD',
        error: 'Invalid administrator password. Operation aborted.'
      });
    }

    // 3. Idempotency Check: prevent duplicate reset execution on network retry
    if (requestId) {
      const existing = await dal.getIdempotentReset(requestId);
      if (existing) {
        if (existing.status === 'completed') {
          console.log(`🔄 [ResetAllTickets] Idempotent replay for requestId: ${requestId}`);
          const payload = typeof existing.response_payload === 'string'
            ? JSON.parse(existing.response_payload)
            : (existing.response_payload || {});
          return res.json({
            ...payload,
            idempotentReplay: true,
            completedAt: existing.completed_at
          });
        }
        if (existing.status === 'in_progress') {
          return res.status(409).json({
            success: false,
            code: 'RESET_ALREADY_IN_PROGRESS',
            error: 'A reset operation with this request ID is currently running.'
          });
        }
      }
    }

    // 4. In-Memory Print Queue Inspection
    const printingSystem = req.app.get('printingSystem');
    let pendingPrintJobsCount = 0;
    if (printingSystem) {
      if (typeof printingSystem.getStatus === 'function') {
        pendingPrintJobsCount = printingSystem.getStatus()?.queueLength || 0;
      }
      if (typeof printingSystem.clearQueue === 'function') {
        printingSystem.clearQueue();
      }
    }

    const initialResponsePayload = {
      success: true,
      message: 'All tickets have been successfully reset across every department.',
      scope: 'ALL_DEPARTMENTS',
      resetAt: new Date().toISOString(),
      admin: {
        id: adminUser.id,
        username: adminUser.username
      },
      pendingPrintJobsCleared: pendingPrintJobsCount,
      printSpoolerNote: 'Already-submitted print jobs sent to the physical Windows print queue are not cancelled by this reset.'
    };

    // 5. Execute Local Cleanup Atomically with Database-backed Serialization & In-Lock Backup
    let resetResult;
    try {
      resetResult = await dal.resetAllTickets({
        adminId: adminUser.id,
        adminUsername: adminUser.username,
        adminName: adminUser.name || adminUser.username,
        requestId,
        createBackup: true,
        responsePayload: initialResponsePayload
      });
    } catch (resetErr) {
      if (resetErr.code === 'RESET_ALREADY_IN_PROGRESS') {
        return res.status(409).json({
          success: false,
          code: 'RESET_ALREADY_IN_PROGRESS',
          error: resetErr.message
        });
      }
      if (resetErr.message && (resetErr.message.includes('Backup verification failed') || resetErr.message.includes('Pre-execution backup failed'))) {
        return res.status(500).json({
          success: false,
          code: 'BACKUP_FAILED',
          error: `Pre-execution backup failed: ${resetErr.message}. Operation aborted; no operational tickets were modified.`
        });
      }
      throw resetErr;
    }

    // If an idempotent replay occurred inside the locked transaction, return cached result
    if (resetResult && resetResult.isIdempotentReplay) {
      console.log(`🔄 [ResetAllTickets] Idempotent replay for requestId: ${requestId}`);
      return res.json({
        ...resetResult.cachedPayload,
        idempotentReplay: true,
        completedAt: resetResult.completedAt
      });
    }

    const responsePayload = {
      ...initialResponsePayload,
      ticketsCleared: resetResult.ticketsCleared,
      departmentsReset: resetResult.departmentsReset,
      countersReset: resetResult.countersReset,
      backup: resetResult.backupResult ? {
        filename: resetResult.backupResult.filename,
        filePath: resetResult.backupResult.filePath,
        fileSize: resetResult.backupResult.fileSize,
        formattedSize: resetResult.backupResult.formattedSize,
        checksum: resetResult.backupResult.checksum,
        verified: true
      } : null
    };

    // Invalidate analytics stats cache so fresh zeroes are computed from DB immediately
    if (typeof analyticsRouter.invalidateCache === 'function') {
      analyticsRouter.invalidateCache();
    }

    // 7. Cloud Sync Handling (Rely exclusively on local transactional outbox event: sequence.global_reset)
    let cloudResult = {
      attempted: true,
      status: 'queued_in_outbox',
      message: 'Reset boundary recorded locally; queued for cloud delivery via transactional outbox'
    };
    try {
      requestCloudSync('reset_all_tickets');
    } catch (_) {}
    responsePayload.cloudSync = cloudResult;


    // 8. In-Memory Voice Announcements Flush
    const voiceSystem = req.app.get('centralizedVoiceSystem');
    if (voiceSystem && typeof voiceSystem.clearVoiceQueue === 'function') {
      voiceSystem.clearVoiceQueue();
    }

    // 9. Broadcast Authorized Reset Events to Live Screens and Counter Consoles
    const io = req.app.get('io');
    if (io) {
      io.emit('all-tickets-reset', {
        message: 'All tickets have been reset by administrator',
        timestamp: responsePayload.resetAt,
        adminId: adminUser.id
      });
      io.emit('ticket-numbers-reset', { timestamp: new Date() });
      io.emit('tickets-cleared', []);
      io.emit('reload-all-counters');
      io.emit('reload-counter-data');
      io.emit('reload-display-data');
      io.emit('force-reload-waiting');
      io.emit('clear-announcements');
      io.emit('queue-count-updated', {
        waitingCount: 0,
        timestamp: new Date().toISOString()
      });
      io.emit('queue-updated', { queueStatus: 'active' });
      io.emit('counters-updated', []);
      io.emit('departments-updated', []);
    }

    res.json(responsePayload);
  } catch (error) {
    console.error('❌ Error executing Reset All Tickets:', error);
    res.status(500).json({ success: false, error: error.message || 'Reset All Tickets failed' });
  }
});

module.exports = router;
