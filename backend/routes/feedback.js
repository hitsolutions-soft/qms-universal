'use strict';

/**
 * ============================================================================
 * Universal Feedback Management API (/api/feedback)
 * ============================================================================
 *
 * Security & Authorization Boundaries:
 *  - Questionnaire Management & Reporting: authenticateToken + requireAdmin
 *  - Kiosk Config, Ticket Verification & Submissions: authenticateToken
 *    (bound dispenser session or admin) with strict kiosk-identity verification
 *  - Legacy POST /api/feedback/submit & GET /api/feedback/categories:
 *    preserved for Phase 06 backward compatibility (rate-limited, PII-scrubbed)
 * ============================================================================
 */

const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const dal = require('../config/dal');
const { authenticateToken, requireAdmin } = require('../middleware/auth');
const feedbackService = require('../services/feedbackService');
const feedbackReportService = require('../services/feedbackReportService');
const feedbackPosterService = require('../services/feedbackPosterService');
const { mapVisitorDepartments } = require('../utils/feedbackDepartmentMapper');
const { getPrimaryServerIp } = require('../utils/networkInfo');
const {
  QUESTION_TYPES,
  DEFAULT_SUBMISSION_RULES,
  DEFAULT_FEEDBACK_SETTINGS,
  sanitizeFeedbackText,
  UUID_REGEX
} = require('../services/feedbackValidator');

// Legacy Phase 06 static categories preserved for backward compatibility
const LEGACY_FEEDBACK_CATEGORIES = [
  { id: 'service_quality', title_en: 'Service Quality', title_ur: 'خدمات کا معیار', icon: 'award' },
  { id: 'waiting_time', title_en: 'Waiting Time', title_ur: 'انتظار کا وقت', icon: 'clock' },
  { id: 'staff_behavior', title_en: 'Staff Behavior', title_ur: 'عملے کا رویہ', icon: 'user-check' },
  { id: 'facilities', title_en: 'Facilities & Cleanliness', title_ur: 'سہولیات اور صفائی', icon: 'building' },
  { id: 'overall_experience', title_en: 'Overall Experience', title_ur: 'مجموعی تجربہ', icon: 'thumbs-up' }
];

// Simple in-memory rate limiter for kiosk/legacy submission endpoints
const submissionRateMap = new Map();
const RATE_WINDOW_MS = 60 * 1000;
const RATE_MAX_PER_WINDOW = 60;

function checkSubmissionRate(req) {
  const ip = req.ip || req.socket?.remoteAddress || 'local';
  const now = Date.now();
  const entry = submissionRateMap.get(ip) || { count: 0, resetAt: now + RATE_WINDOW_MS };
  if (now > entry.resetAt) {
    entry.count = 0;
    entry.resetAt = now + RATE_WINDOW_MS;
  }
  entry.count += 1;
  submissionRateMap.set(ip, entry);
  return entry.count <= RATE_MAX_PER_WINDOW;
}

setInterval(() => {
  const now = Date.now();
  for (const [k, v] of submissionRateMap.entries()) {
    if (now > v.resetAt) submissionRateMap.delete(k);
  }
}, 120000).unref();

// Export concurrency guard (per admin + filters + format)
const exportInFlight = new Map();
const EXPORT_GUARD_TTL_MS = 15000;

function beginExportGuard(key) {
  const now = Date.now();
  for (const [k, started] of exportInFlight.entries()) {
    if (now - started > EXPORT_GUARD_TTL_MS) exportInFlight.delete(k);
  }
  if (exportInFlight.has(key)) return false;
  exportInFlight.set(key, now);
  return true;
}

function handleFeedbackError(res, err, fallbackMessage = 'Feedback operation failed.') {
  const status = Number.isInteger(err?.status) ? err.status : 500;
  if (status >= 500) {
    console.error('❌ Feedback API error:', err?.message || err);
  }
  return res.status(status).json({
    success: false,
    code: err?.code || 'FEEDBACK_ERROR',
    error: err?.message || fallbackMessage,
    ...(err?.details ? { details: err.details } : {})
  });
}

function requireKioskOrAdmin(req, res, next) {
  const role = String(req.user?.role || '').toLowerCase();
  if (role === 'admin' || role === 'dispenser' || role === 'reception' || req.user?.permissions?.canGenerateTickets) {
    return next();
  }
  return res.status(403).json({
    success: false,
    code: 'INSUFFICIENT_PERMISSIONS',
    error: 'Dispenser kiosk or administrator authorization is required.'
  });
}

function resolveBoundDispenserId(req) {
  const role = String(req.user?.role || '').toLowerCase();
  const requested = req.query?.dispenserId || req.body?.dispenserId || null;
  if (role === 'dispenser') {
    const boundId = req.user.dispenser_id || req.user.dispenserId || req.user.dispenser?.id || null;
    if (requested && boundId && String(requested) !== String(boundId)) {
      const boundCode = req.user.dispenser?.dispenserId || req.user.dispenser?.dispenser_id || null;
      if (!boundCode || String(requested).toLowerCase() !== String(boundCode).toLowerCase()) {
        const err = new Error('Dispenser identity mismatch: session cannot act on behalf of another kiosk.');
        err.code = 'DISPENSER_IDENTITY_MISMATCH';
        err.status = 403;
        throw err;
      }
    }
    return boundId;
  }
  return requested && UUID_REGEX.test(String(requested)) ? String(requested) : null;
}

// ============================================================================
// METADATA & LEGACY COMPATIBILITY
// ============================================================================

// GET /api/feedback/meta - Supported question types & defaults
router.get('/meta', (req, res) => {
  res.json({
    success: true,
    questionTypes: QUESTION_TYPES,
    defaultSubmissionRules: DEFAULT_SUBMISSION_RULES,
    defaultFeedbackSettings: DEFAULT_FEEDBACK_SETTINGS
  });
});

// GET /api/feedback/categories - Legacy Phase 06 compatibility
router.get('/categories', (req, res) => {
  res.json({
    success: true,
    categories: LEGACY_FEEDBACK_CATEGORIES
  });
});

// POST /api/feedback/submit - Legacy Phase 06 compatibility adapter
router.post('/submit', async (req, res) => {
  try {
    if (!checkSubmissionRate(req)) {
      return res.status(429).json({ success: false, code: 'RATE_LIMITED', error: 'Too many submissions. Please wait.' });
    }
    const {
      ticketId,
      ticketNumber,
      departmentId,
      rating,
      categories,
      comments,
      channel = 'dispenser_kiosk',
      dispenserId,
      idempotencyKey
    } = req.body || {};

    const numRating = parseInt(rating, 10);
    if (isNaN(numRating) || numRating < 1 || numRating > 5) {
      return res.status(400).json({
        success: false,
        error: 'Rating must be an integer between 1 and 5.'
      });
    }

    const key = (typeof idempotencyKey === 'string' && UUID_REGEX.test(idempotencyKey.trim()))
      ? idempotencyKey.trim()
      : crypto.randomUUID();
    const sanitized = sanitizeFeedbackText(comments, 500);
    const safeCategories = Array.isArray(categories)
      ? categories.filter((c) => typeof c === 'string' && c.length <= 50)
      : [];

    // Persist via legacy DAL so existing v1 tests & outbox trigger continue working seamlessly
    const record = await dal.submitFeedback({
      ticketId: ticketId || null,
      ticketNumber: ticketNumber ? String(ticketNumber).slice(0, 30) : null,
      departmentId: departmentId || null,
      rating: numRating,
      categories: safeCategories,
      comments: sanitized,
      channel: channel || 'dispenser_kiosk',
      dispenserId: dispenserId || null,
      idempotencyKey: key
    });

    try {
      require('../utils/requestCloudSync').requestCloudSync('feedback_submitted');
    } catch (_) { }

    return res.json({
      success: true,
      message: 'Feedback recorded successfully.',
      feedbackId: record ? record.id : null,
      idempotencyKey: key
    });
  } catch (err) {
    return handleFeedbackError(res, err, 'Failed to record feedback.');
  }
});

// ============================================================================
// QUESTIONNAIRE MANAGEMENT (ADMIN ONLY)
// ============================================================================

// GET /api/feedback/questionnaires
router.get('/questionnaires', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const scope = req.query.scope || 'all';
    const includeInactive = req.query.includeInactive !== 'false';
    const questionnaires = await feedbackService.listQuestionnaires({ scope, includeInactive });
    res.json({ success: true, questionnaires });
  } catch (err) {
    handleFeedbackError(res, err, 'Failed to list questionnaires.');
  }
});

// GET /api/feedback/questionnaires/:id
router.get('/questionnaires/:id', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const questionnaire = await feedbackService.getQuestionnaireDetail(req.params.id);
    res.json({ success: true, questionnaire });
  } catch (err) {
    handleFeedbackError(res, err, 'Failed to load questionnaire details.');
  }
});

// POST /api/feedback/questionnaires
router.post('/questionnaires', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const questionnaire = await feedbackService.createBranchQuestionnaire(req.body || {}, req.user);
    res.status(201).json({ success: true, questionnaire });
  } catch (err) {
    handleFeedbackError(res, err, 'Failed to create questionnaire.');
  }
});

// POST /api/feedback/questionnaires/:id/fork
router.post('/questionnaires/:id/fork', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const questionnaire = await feedbackService.forkGlobalTemplate(req.params.id, req.body || {}, req.user);
    res.status(201).json({ success: true, questionnaire });
  } catch (err) {
    handleFeedbackError(res, err, 'Failed to customize global template.');
  }
});

// PUT /api/feedback/questionnaires/:id/draft
router.put('/questionnaires/:id/draft', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const questionnaire = await feedbackService.saveQuestionnaireDraft(req.params.id, req.body || {}, req.user);
    res.json({ success: true, questionnaire });
  } catch (err) {
    handleFeedbackError(res, err, 'Failed to save questionnaire draft.');
  }
});

// POST /api/feedback/questionnaires/:id/publish
router.post('/questionnaires/:id/publish', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const questionnaire = await feedbackService.publishQuestionnaire(req.params.id, req.user);
    try {
      require('../utils/requestCloudSync').requestCloudSync('feedback_questionnaire_published');
    } catch (_) { }
    const io = req.app.get('io');
    if (io) {
      io.emit('feedback-questionnaire-updated', { questionnaireId: questionnaire.id, timestamp: new Date().toISOString() });
    }
    res.json({ success: true, questionnaire });
  } catch (err) {
    handleFeedbackError(res, err, 'Failed to publish questionnaire.');
  }
});

// PATCH /api/feedback/questionnaires/:id/status
router.patch('/questionnaires/:id/status', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const result = await feedbackService.updateQuestionnaireStatus(req.params.id, req.body || {}, req.user);
    const io = req.app.get('io');
    if (io) {
      io.emit('feedback-questionnaire-updated', { questionnaireId: req.params.id, timestamp: new Date().toISOString() });
    }
    res.json({ success: true, result });
  } catch (err) {
    handleFeedbackError(res, err, 'Failed to update questionnaire status.');
  }
});

// ============================================================================
// DEPLOYMENT METHOD B: PRINTABLE QR FEEDBACK POSTER (NO TICKET / NO RECEIPT)
// ============================================================================

// GET /api/feedback/questionnaires/:id/qr-poster
router.get('/questionnaires/:id/qr-poster', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const poster = await feedbackPosterService.buildQrPosterData(req.params.id, {
      departmentId: req.query.departmentId || null,
      serviceId: req.query.serviceId || null
    });
    res.json({ success: true, poster });
  } catch (err) {
    handleFeedbackError(res, err, 'Failed to generate printable QR feedback poster.');
  }
});

// GET /api/feedback/questionnaires/:id/qr-poster/pdf
router.get('/questionnaires/:id/qr-poster/pdf', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const poster = await feedbackPosterService.buildQrPosterData(req.params.id, {
      departmentId: req.query.departmentId || null,
      serviceId: req.query.serviceId || null
    });
    const pdfBuf = await feedbackPosterService.generateQrPosterPdfBuffer(poster);
    const safeCode = String(poster.questionnaireCode || 'feedback').replace(/[^a-z0-9-_]/gi, '-').toLowerCase();
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="feedback-qr-poster-${safeCode}-v${poster.versionNumber}.pdf"`);
    res.setHeader('Content-Length', pdfBuf.length);
    return res.send(pdfBuf);
  } catch (err) {
    return handleFeedbackError(res, err, 'Failed to generate printable QR feedback poster PDF.');
  }
});

// ============================================================================
// FEEDBACK DEVICE INVENTORY & QUESTIONNAIRE-TO-DEVICE ASSIGNMENT
// ============================================================================

// GET /api/feedback/devices - List dispensers configured for feedback (feedback or hybrid)
router.get('/devices', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const ip = getPrimaryServerIp(req);
    const port = process.env.PORT || 5000;
    const { rows } = await dal.pool.query(
      `SELECT id, dispenser_id, name, location, device_mode, feedback_settings, enabled, status, device_login_token, last_ping
       FROM dispensers
       WHERE is_deleted = FALSE
         AND COALESCE(device_mode, 'ticket') IN ('feedback', 'hybrid')
       ORDER BY created_at ASC`
    );

    const devices = rows.map((row) => {
      const fbSettings = row.feedback_settings && typeof row.feedback_settings === 'object' ? row.feedback_settings : {};
      const code = row.dispenser_id;
      const loginUrl = row.device_login_token
        ? `http://${ip}:${port}/#/login/dispenser?t=${encodeURIComponent(row.device_login_token)}`
        : `http://${ip}:${port}/#/login/dispenser`;
      return {
        id: row.id,
        dispenserId: code,
        name: row.name,
        location: row.location || '',
        deviceMode: row.device_mode || 'feedback',
        enabled: row.enabled !== false,
        status: row.status || 'offline',
        lastPing: row.last_ping || null,
        feedbackSettings: fbSettings,
        assignedQuestionnaireId: fbSettings.questionnaireId || null,
        feedbackKioskUrl: `http://${ip}:${port}/#/feedback-kiosk/${code}`,
        loginUrl
      };
    });

    res.json({
      success: true,
      serverOrigin: `http://${ip}:${port}`,
      devices
    });
  } catch (err) {
    handleFeedbackError(res, err, 'Failed to load feedback kiosk devices.');
  }
});

// PUT /api/feedback/questionnaires/:id/assign-devices
router.put('/questionnaires/:id/assign-devices', authenticateToken, requireAdmin, async (req, res) => {
  const questionnaireId = req.params.id;
  if (!UUID_REGEX.test(String(questionnaireId || ''))) {
    return res.status(400).json({ success: false, code: 'INVALID_ID', error: 'Invalid questionnaire ID.' });
  }
  const rawIds = Array.isArray(req.body?.dispenserIds) ? req.body.dispenserIds : [];
  const selectedIds = [...new Set(rawIds.map((v) => String(v).trim()).filter((v) => UUID_REGEX.test(v)))];

  const client = await dal.pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: qRows } = await client.query(
      `SELECT id FROM feedback_questionnaires WHERE id = $1 AND is_deleted = FALSE LIMIT 1`,
      [questionnaireId]
    );
    if (!qRows[0]) {
      await client.query('ROLLBACK');
      return res.status(404).json({ success: false, code: 'NOT_FOUND', error: 'Questionnaire not found.' });
    }

    // Remove this questionnaire from feedback/hybrid devices that were deselected
    if (selectedIds.length > 0) {
      await client.query(
        `UPDATE dispensers
         SET feedback_settings = COALESCE(feedback_settings, '{}'::jsonb) - 'questionnaireId',
             updated_at = NOW()
         WHERE is_deleted = FALSE
           AND COALESCE(device_mode, 'ticket') IN ('feedback', 'hybrid')
           AND feedback_settings->>'questionnaireId' = $1
           AND NOT (id = ANY($2::uuid[]))`,
        [questionnaireId, selectedIds]
      );
      // Assign this questionnaire to selected feedback/hybrid devices
      await client.query(
        `UPDATE dispensers
         SET feedback_settings = jsonb_set(COALESCE(feedback_settings, '{}'::jsonb), '{questionnaireId}', to_jsonb($1::text), TRUE),
             updated_at = NOW()
         WHERE is_deleted = FALSE
           AND COALESCE(device_mode, 'ticket') IN ('feedback', 'hybrid')
           AND id = ANY($2::uuid[])`,
        [questionnaireId, selectedIds]
      );
    } else {
      await client.query(
        `UPDATE dispensers
         SET feedback_settings = COALESCE(feedback_settings, '{}'::jsonb) - 'questionnaireId',
             updated_at = NOW()
         WHERE is_deleted = FALSE
           AND COALESCE(device_mode, 'ticket') IN ('feedback', 'hybrid')
           AND feedback_settings->>'questionnaireId' = $1`,
        [questionnaireId]
      );
    }

    await client.query('COMMIT');

    const io = req.app.get('io');
    if (io) {
      io.emit('feedback-questionnaire-updated', { questionnaireId, timestamp: new Date().toISOString() });
      io.emit('dispenser-updated', { type: 'feedback-assignment', questionnaireId, dispenserIds: selectedIds });
    }

    res.json({
      success: true,
      questionnaireId,
      assignedDispenserIds: selectedIds
    });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    handleFeedbackError(res, err, 'Failed to assign questionnaire to feedback devices.');
  } finally {
    client.release();
  }
});

// ============================================================================
// DEPLOYMENT METHOD C: EXISTING SCREEN / TABLET FEEDBACK-ONLY STATION
// (No ticket dispenser registration or ticket functionality required)
// ============================================================================

async function listPublishedDispenserQuestionnaires(anonymousOnly = false) {
  const { rows } = await dal.pool.query(
    `SELECT q.id, q.code, q.title, q.description, q.supported_languages, q.default_language,
            q.is_default, q.target_department_ids, q.target_service_ids,
            v.id AS active_version_id, v.version_number, v.submission_rules
     FROM feedback_questionnaires q
     INNER JOIN feedback_questionnaire_versions v ON v.id = q.active_version_id AND v.status = 'published'
     WHERE q.is_deleted = FALSE
       AND q.is_active = TRUE
       AND 'dispenser' = ANY(q.channels)
     ORDER BY q.is_default DESC, q.updated_at DESC`
  );

  return rows
    .filter((r) => {
      if (!anonymousOnly) return true;
      const rules = r.submission_rules && typeof r.submission_rules === 'object' ? r.submission_rules : {};
      return rules.allowAnonymous !== false && rules.requireTicketLink !== true;
    })
    .map((r) => ({
      id: r.id,
      code: r.code,
      title: r.title || {},
      description: r.description || {},
      supportedLanguages: r.supported_languages || ['en', 'ur'],
      defaultLanguage: r.default_language || 'en',
      isDefault: Boolean(r.is_default),
      versionNumber: r.version_number,
      targetDepartmentIds: r.target_department_ids || [],
      targetServiceIds: r.target_service_ids || []
    }));
}

// GET /api/feedback/station/config - Standalone tablet/screen feedback-only config (no ticket dispenser required)
router.get('/station/config', async (req, res) => {
  try {
    if (!checkSubmissionRate(req)) {
      return res.status(429).json({ success: false, code: 'RATE_LIMITED', error: 'Too many requests. Please wait.' });
    }

    const settings = await dal.getSystemSettings();
    const fbSettings = {
      ...DEFAULT_FEEDBACK_SETTINGS,
      ...(settings?.feedbackSettings || settings?.feedback_settings || {})
    };
    const rawDepartments = await dal.getDepartments({ active: true });
    const { rows: serviceRows } = await dal.pool.query(
      `SELECT id, department_id, name, code, labels, display_order
       FROM services
       WHERE is_deleted = FALSE AND active = TRUE
       ORDER BY display_order ASC, name ASC`
    );
    const departments = mapVisitorDepartments(rawDepartments, { services: serviceRows });
    const visibleDeptIds = new Set(departments.map((d) => d.id));
    const visibleServices = serviceRows.filter((s) => visibleDeptIds.has(String(s.department_id)));

    const requestedDeptId = req.query.departmentId && UUID_REGEX.test(String(req.query.departmentId))
      ? String(req.query.departmentId)
      : (departments.length === 1 ? departments[0].id : null);
    const requestedServiceId = req.query.serviceId && UUID_REGEX.test(String(req.query.serviceId))
      ? String(req.query.serviceId)
      : null;

    let requestedQuestionnaireId = req.query.questionnaireId && UUID_REGEX.test(String(req.query.questionnaireId))
      ? String(req.query.questionnaireId)
      : null;

    // Also allow selecting questionnaire by human-readable code (?q=code)
    if (!requestedQuestionnaireId && req.query.q) {
      const { rows: byCode } = await dal.pool.query(
        `SELECT id FROM feedback_questionnaires WHERE LOWER(code) = LOWER($1) AND is_deleted = FALSE AND is_active = TRUE LIMIT 1`,
        [String(req.query.q).trim()]
      );
      if (byCode[0]) requestedQuestionnaireId = byCode[0].id;
    }

    const availableQuestionnaires = await listPublishedDispenserQuestionnaires(true);
    let questionnaire = await feedbackService.resolveActiveQuestionnaire({
      questionnaireId: requestedQuestionnaireId,
      departmentId: requestedDeptId,
      serviceId: requestedServiceId,
      channel: 'dispenser'
    });

    // If resolved questionnaire requires ticket link, fall back to first anonymous-capable questionnaire
    const resolvedRules = questionnaire?.activeVersion?.submissionRules || {};
    if (questionnaire && (resolvedRules.allowAnonymous === false || resolvedRules.requireTicketLink === true)) {
      if (availableQuestionnaires[0]) {
        questionnaire = await feedbackService.getQuestionnaireDetail(availableQuestionnaires[0].id);
      } else {
        questionnaire = null;
      }
    }

    res.json({
      success: true,
      mode: 'station',
      organization: {
        name: settings?.hospitalName || settings?.hospital_name || 'Queue Management System',
        logo: settings?.hospitalLogo || settings?.hospital_logo || '',
        tagline: settings?.hospitalTagline || settings?.hospital_tagline || '',
        profile: fbSettings.organizationProfile || 'universal'
      },
      dispenser: null,
      feedbackSettings: fbSettings,
      departments,
      services: visibleServices.map((s) => ({
        id: s.id,
        departmentId: s.department_id,
        name: s.name,
        code: s.code,
        labels: s.labels || {}
      })),
      availableQuestionnaires,
      questionnaire
    });
  } catch (err) {
    handleFeedbackError(res, err, 'Failed to load feedback station configuration.');
  }
});

// POST /api/feedback/station/submissions - Anonymous feedback from any compatible screen/tablet (reuses unified engine)
router.post('/station/submissions', async (req, res) => {
  try {
    if (!checkSubmissionRate(req)) {
      return res.status(429).json({ success: false, code: 'RATE_LIMITED', error: 'Too many submissions. Please wait a moment.' });
    }

    const body = req.body || {};
    // Enforce anonymous-only submission on unauthenticated tablet/screen station
    const result = await feedbackService.submitFeedbackSubmission({
      questionnaireId: body.questionnaireId || null,
      questionnaireVersionId: body.questionnaireVersionId || null,
      departmentId: body.departmentId || null,
      serviceId: body.serviceId || null,
      ticketId: null,
      ticketNumber: null,
      dispenserId: null,
      channel: 'dispenser',
      language: body.language || 'en',
      idempotencyKey: body.idempotencyKey || null,
      answers: body.answers || {}
    });

    const io = req.app.get('io');
    if (io && !result.replayed) {
      io.emit('feedback-submitted', {
        submissionId: result.submissionId,
        channel: 'dispenser',
        isComplaint: result.isComplaint,
        submittedAt: result.submittedAt
      });
    }

    res.status(result.replayed ? 200 : 201).json({
      success: true,
      ...result
    });
  } catch (err) {
    handleFeedbackError(res, err, 'Failed to submit feedback.');
  }
});

// ============================================================================
// TOUCHSCREEN FEEDBACK DISPENSER KIOSK ENDPOINTS
// ============================================================================

// GET /api/feedback/kiosk/config
router.get('/kiosk/config', authenticateToken, requireKioskOrAdmin, async (req, res) => {
  try {
    const boundDispenserId = resolveBoundDispenserId(req);
    let dispenser = null;
    if (boundDispenserId) {
      dispenser = await dal.getDispenserById(boundDispenserId);
    } else if (req.query.dispenserId) {
      dispenser = await dal.getDispenserById(req.query.dispenserId);
    }

    const settings = await dal.getSystemSettings();
    const fbSettings = {
      ...DEFAULT_FEEDBACK_SETTINGS,
      ...(settings?.feedbackSettings || settings?.feedback_settings || {})
    };
    const dispFbSettings = dispenser?.feedbackSettings || dispenser?.feedback_settings || {};

    const rawDepartments = await dal.getDepartments({ active: true });
    const { rows: serviceRows } = await dal.pool.query(
      `SELECT id, department_id, name, code, labels, display_order
       FROM services
       WHERE is_deleted = FALSE AND active = TRUE
       ORDER BY display_order ASC, name ASC`
    );
    const departments = mapVisitorDepartments(rawDepartments, {
      allowedDepartments: dispenser?.departments || null,
      services: serviceRows
    });
    const visibleDeptIds = new Set(departments.map((d) => d.id));
    const visibleServices = serviceRows.filter((s) => visibleDeptIds.has(String(s.department_id)));

    const requestedDeptId = req.query.departmentId && UUID_REGEX.test(String(req.query.departmentId))
      ? String(req.query.departmentId)
      : (departments.length === 1 ? departments[0].id : null);
    const requestedServiceId = req.query.serviceId && UUID_REGEX.test(String(req.query.serviceId))
      ? String(req.query.serviceId)
      : null;

    const explicitQueryQId = req.query.questionnaireId && UUID_REGEX.test(String(req.query.questionnaireId))
      ? String(req.query.questionnaireId)
      : null;

    const [questionnaire, availableQuestionnaires] = await Promise.all([
      feedbackService.resolveActiveQuestionnaire({
        questionnaireId: explicitQueryQId || dispFbSettings.questionnaireId || null,
        departmentId: requestedDeptId,
        serviceId: requestedServiceId,
        channel: 'dispenser'
      }),
      listPublishedDispenserQuestionnaires(false)
    ]);

    res.json({
      success: true,
      mode: 'kiosk',
      organization: {
        name: settings?.hospitalName || settings?.hospital_name || 'Queue Management System',
        logo: settings?.hospitalLogo || settings?.hospital_logo || '',
        tagline: settings?.hospitalTagline || settings?.hospital_tagline || '',
        profile: fbSettings.organizationProfile || 'universal'
      },
      dispenser: dispenser ? {
        id: dispenser.id,
        dispenserId: dispenser.dispenserId,
        name: dispenser.name,
        location: dispenser.location || '',
        deviceMode: dispenser.deviceMode || dispenser.device_mode || 'feedback',
        feedbackSettings: dispFbSettings
      } : null,
      feedbackSettings: fbSettings,
      departments,
      services: visibleServices.map((s) => ({
        id: s.id,
        departmentId: s.department_id,
        name: s.name,
        code: s.code,
        labels: s.labels || {}
      })),
      availableQuestionnaires,
      questionnaire
    });
  } catch (err) {
    handleFeedbackError(res, err, 'Failed to load feedback kiosk configuration.');
  }
});

// POST /api/feedback/kiosk/verify-ticket
router.post('/kiosk/verify-ticket', authenticateToken, requireKioskOrAdmin, async (req, res) => {
  try {
    const boundDispenserId = resolveBoundDispenserId(req);
    const result = await feedbackService.verifyTicketForKiosk({
      qrToken: req.body?.qrToken || null,
      ticketNumber: req.body?.ticketNumber || null,
      dispenserId: boundDispenserId
    });
    res.json({ success: true, ...result });
  } catch (err) {
    handleFeedbackError(res, err, 'Failed to verify ticket.');
  }
});

// POST /api/feedback/submissions - Unified Canonical Submission Endpoint
router.post('/submissions', authenticateToken, requireKioskOrAdmin, async (req, res) => {
  try {
    if (!checkSubmissionRate(req)) {
      return res.status(429).json({ success: false, code: 'RATE_LIMITED', error: 'Too many submissions. Please wait a moment.' });
    }
    const boundDispenserId = resolveBoundDispenserId(req);
    const result = await feedbackService.submitFeedbackSubmission({
      ...req.body,
      channel: 'dispenser',
      dispenserId: boundDispenserId || req.body?.dispenserId || null
    });

    const io = req.app.get('io');
    if (io && !result.replayed) {
      io.emit('feedback-submitted', {
        submissionId: result.submissionId,
        channel: 'dispenser',
        isComplaint: result.isComplaint,
        submittedAt: result.submittedAt
      });
    }

    res.status(result.replayed ? 200 : 201).json({
      success: true,
      ...result
    });
  } catch (err) {
    handleFeedbackError(res, err, 'Failed to submit feedback.');
  }
});

// ============================================================================
// BRANCH REPORTING, RESPONSE REVIEW & EXCEL/CSV EXPORTS (ADMIN ONLY)
// ============================================================================

// GET /api/feedback/reports/summary
router.get('/reports/summary', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const report = await feedbackReportService.getFeedbackSummaryReport(req.query || {});
    res.json({ success: true, report });
  } catch (err) {
    handleFeedbackError(res, err, 'Failed to generate feedback summary report.');
  }
});

// GET /api/feedback/reports/responses
router.get('/reports/responses', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const { page, pageSize, ...filters } = req.query || {};
    const result = await feedbackReportService.listFeedbackResponses(filters, { page, pageSize });
    res.json({ success: true, ...result });
  } catch (err) {
    handleFeedbackError(res, err, 'Failed to fetch feedback responses.');
  }
});

// GET /api/feedback/reports/responses/:id
router.get('/reports/responses/:id', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const response = await feedbackReportService.getFeedbackResponseDetail(req.params.id);
    res.json({ success: true, response });
  } catch (err) {
    handleFeedbackError(res, err, 'Failed to load response detail.');
  }
});

// PATCH /api/feedback/reports/responses/:id/complaint
router.patch('/reports/responses/:id/complaint', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const updated = await feedbackService.updateComplaintStatus(req.params.id, req.body || {}, req.user);
    try {
      require('../utils/requestCloudSync').requestCloudSync('feedback_complaint_updated');
    } catch (_) { }
    res.json({ success: true, submission: updated });
  } catch (err) {
    handleFeedbackError(res, err, 'Failed to update complaint status.');
  }
});

// POST /api/feedback/reports/export
router.post('/reports/export', authenticateToken, requireAdmin, async (req, res) => {
  const format = String(req.body?.format || req.query?.format || 'xlsx').toLowerCase();
  if (!['xlsx', 'excel', 'csv'].includes(format)) {
    return res.status(400).json({ success: false, code: 'INVALID_EXPORT_FORMAT', error: 'Supported export formats: xlsx, csv.' });
  }
  const normalizedFormat = format === 'excel' ? 'xlsx' : format;
  const guardKey = `${req.user?.id || 'admin'}|${normalizedFormat}|${JSON.stringify(req.body || {})}`;
  if (!beginExportGuard(guardKey)) {
    return res.status(429).json({ success: false, code: 'EXPORT_IN_PROGRESS', error: 'An identical export is already running.' });
  }

  try {
    const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
    if (normalizedFormat === 'csv') {
      const buf = await feedbackReportService.generateFeedbackCsvBuffer(req.body || {});
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="feedback-report-${stamp}.csv"`);
      res.setHeader('Content-Length', buf.length);
      return res.send(buf);
    }

    const buf = await feedbackReportService.generateFeedbackXlsxBuffer(req.body || {});
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="feedback-report-${stamp}.xlsx"`);
    res.setHeader('Content-Length', buf.length);
    return res.send(buf);
  } catch (err) {
    return handleFeedbackError(res, err, 'Failed to export feedback report.');
  } finally {
    exportInFlight.delete(guardKey);
  }
});

// GET /api/feedback/sync/status & POST /api/feedback/sync/pull
router.get('/sync/status', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const worker = require('../services/headOfficeFeedbackSyncWorker');
    const status = await worker.getStatus();
    res.json({ success: true, status });
  } catch (err) {
    handleFeedbackError(res, err, 'Failed to load feedback sync status.');
  }
});

router.post('/sync/pull', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const worker = require('../services/headOfficeFeedbackSyncWorker');
    const result = await worker.pullOnce({ force: true });
    res.json({ success: true, result });
  } catch (err) {
    handleFeedbackError(res, err, 'Failed to pull feedback updates from Head Office.');
  }
});

module.exports = router;
