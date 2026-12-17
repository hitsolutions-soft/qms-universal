'use strict';

/**
 * ============================================================================
 * Standalone Printable QR Feedback Poster Service (Deployment Method B)
 * ============================================================================
 *
 * Generates standalone QR codes and print-ready A4 PDF posters for published
 * feedback questionnaires.
 *
 * Security & Architecture Guarantees:
 * - Never generates tickets, ticket numbers, or thermal receipts.
 * - Strictly enforces an internet-accessible public HTTPS endpoint via
 *   validateHeadOfficeUrl(..., { forceProduction: true }) so localhost and
 *   private LAN IP addresses can never be printed onto public QR posters.
 * - Zero applicant PII is embedded in poster payloads or URLs.
 * ============================================================================
 */

const QRCode = require('qrcode');
const PDFDocument = require('pdfkit');
const dal = require('../config/dal');
const feedbackService = require('./feedbackService');
const { DEFAULT_FEEDBACK_SETTINGS, UUID_REGEX } = require('./feedbackValidator');
const { validateHeadOfficeUrl } = require('../utils/headOfficeUrlValidator');

function createPosterError(code, message, status = 400) {
  const err = new Error(message);
  err.code = code;
  err.status = status;
  return err;
}

function pickLocale(map, lang = 'en') {
  if (!map || typeof map !== 'object') return '';
  return String(map[lang] || map.en || Object.values(map).find(Boolean) || '').trim();
}

/**
 * Validate and normalize the configured public HTTPS base URL for QR posters.
 */
function resolveValidatedPublicBaseUrl(fbSettings = {}) {
  const raw = String(
    fbSettings.publicBaseUrl ||
    process.env.PUBLIC_FEEDBACK_URL ||
    ''
  ).trim();

  if (!raw) {
    throw createPosterError(
      'PUBLIC_QR_URL_NOT_CONFIGURED',
      'Public HTTPS Feedback URL is not configured. Open Feedback Management → QR & Head Office Sync and set a public HTTPS portal URL before generating printable QR posters.',
      400
    );
  }

  let parsed;
  try {
    parsed = validateHeadOfficeUrl(raw, { forceProduction: true });
  } catch (err) {
    throw createPosterError(
      'INVALID_PUBLIC_QR_URL',
      `Invalid public QR endpoint (${err.message}). Printable QR posters require a public HTTPS domain — localhost and private LAN addresses are not permitted.`,
      400
    );
  }

  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
}

/**
 * Build standalone QR Feedback Poster payload (SVG + metadata) for a published questionnaire.
 */
async function buildQrPosterData(questionnaireId, { departmentId = null, serviceId = null } = {}, poolOverride = null) {
  if (!UUID_REGEX.test(String(questionnaireId || ''))) {
    throw createPosterError('INVALID_ID', 'Invalid questionnaire ID.', 400);
  }

  const pool = poolOverride || dal.pool;
  const questionnaire = await feedbackService.getQuestionnaireDetail(questionnaireId, pool);
  if (!questionnaire || !questionnaire.activeVersion || questionnaire.activeVersion.status !== 'published') {
    throw createPosterError(
      'QUESTIONNAIRE_NOT_PUBLISHED',
      'Publish this questionnaire before generating a printable QR feedback poster.',
      400
    );
  }
  if (!questionnaire.isActive) {
    throw createPosterError(
      'QUESTIONNAIRE_INACTIVE',
      'Activate this questionnaire before generating a printable QR feedback poster.',
      400
    );
  }

  const settings = await dal.getSystemSettings();
  const fbSettings = {
    ...DEFAULT_FEEDBACK_SETTINGS,
    ...(settings?.feedbackSettings || settings?.feedback_settings || {})
  };

  let branchUuid = settings?.branchUuid || settings?.branch_uuid || null;
  let branchCode = null;
  let hoPortalFallback = null;
  try {
    const branchVault = require('./branchVault');
    const summary = branchVault.getVaultSummary();
    if (summary?.branchId) branchUuid = summary.branchId;
    if (summary?.branchCode) branchCode = summary.branchCode;
    if (summary?.portalUrl) hoPortalFallback = summary.portalUrl;
  } catch (_) {}
  try {
    const { rows: hoRows } = await pool.query(
      `SELECT branch_uuid, branch_id, branch_code, portal_url, service_url FROM head_office_config ORDER BY id ASC LIMIT 1`
    );
    if (hoRows[0]) {
      branchUuid = hoRows[0].branch_id || branchUuid || hoRows[0].branch_uuid || null;
      branchCode = branchCode || hoRows[0].branch_code || null;
      hoPortalFallback = hoPortalFallback || hoRows[0].portal_url || hoRows[0].service_url || null;
    }
  } catch (_) {}

  if (!fbSettings.publicBaseUrl && hoPortalFallback) {
    fbSettings.publicBaseUrl = hoPortalFallback;
  }
  const publicBaseUrl = resolveValidatedPublicBaseUrl(fbSettings);

  let departmentName = null;
  let validDeptId = null;
  if (departmentId && UUID_REGEX.test(String(departmentId))) {
    const { rows: dRows } = await pool.query(
      `SELECT id, name FROM departments WHERE id = $1 LIMIT 1`,
      [departmentId]
    );
    if (dRows[0]) {
      validDeptId = dRows[0].id;
      departmentName = dRows[0].name;
    }
  }

  let serviceName = null;
  let validServiceId = null;
  if (serviceId && UUID_REGEX.test(String(serviceId))) {
    const { rows: sRows } = await pool.query(
      `SELECT id, name FROM services WHERE id = $1 AND is_deleted = FALSE LIMIT 1`,
      [serviceId]
    );
    if (sRows[0]) {
      validServiceId = sRows[0].id;
      serviceName = sRows[0].name;
    }
  }

  const params = new URLSearchParams();
  params.set('q', questionnaire.code);
  if (branchUuid) params.set('b', branchUuid);
  if (validDeptId) params.set('d', validDeptId);
  if (validServiceId) params.set('s', validServiceId);

  const posterUrl = `${publicBaseUrl}/#/feedback?${params.toString()}`;
  const qrSvg = await QRCode.toString(posterUrl, {
    type: 'svg',
    errorCorrectionLevel: 'M',
    margin: 2,
    width: 320,
    color: {
      dark: '#0f172a',
      light: '#ffffff'
    }
  });

  return {
    url: posterUrl,
    qrSvg,
    organizationName: settings?.hospitalName || settings?.hospital_name || 'Queue Management System',
    organizationLogo: settings?.hospitalLogo || settings?.hospital_logo || '',
    organizationTagline: settings?.hospitalTagline || settings?.hospital_tagline || '',
    branchCode,
    questionnaireId: questionnaire.id,
    questionnaireCode: questionnaire.code,
    versionNumber: questionnaire.activeVersion.versionNumber,
    title: questionnaire.activeVersion.title || questionnaire.title || {},
    description: questionnaire.description || {},
    welcomeText: questionnaire.activeVersion.welcomeText || {},
    supportedLanguages: questionnaire.supportedLanguages || ['en', 'ur'],
    departmentId: validDeptId,
    departmentName,
    serviceId: validServiceId,
    serviceName,
    generatedAt: new Date().toISOString()
  };
}

/**
 * Render a clean, print-ready A4 PDF poster for the standalone QR feedback form.
 */
async function generateQrPosterPdfBuffer(poster) {
  const qrPngBuffer = await QRCode.toBuffer(poster.url, {
    type: 'png',
    errorCorrectionLevel: 'M',
    margin: 2,
    width: 480,
    color: {
      dark: '#0f172a',
      light: '#ffffff'
    }
  });

  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({
      size: 'A4',
      margins: { top: 44, bottom: 40, left: 48, right: 48 },
      info: {
        Title: `Feedback QR Poster - ${pickLocale(poster.title, 'en') || poster.questionnaireCode}`,
        Author: poster.organizationName || 'QMS Universal'
      }
    });

    const chunks = [];
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    const pageWidth = doc.page.width;
    const contentWidth = pageWidth - 96;

    // Top brand accent strip
    doc.rect(0, 0, pageWidth, 16).fill('#0f766e');
    doc.rect(0, 16, pageWidth, 4).fill('#14b8a6');

    let y = 48;

    // Optional Organization Logo (PNG/JPEG data URL)
    if (poster.organizationLogo && /^data:image\/(png|jpe?g);base64,/i.test(poster.organizationLogo)) {
      try {
        const b64 = poster.organizationLogo.split(',')[1];
        const logoBuf = Buffer.from(b64, 'base64');
        doc.image(logoBuf, (pageWidth - 64) / 2, y, { fit: [64, 64], align: 'center' });
        y += 74;
      } catch (_) {}
    }

    // Organization Name & Tagline
    doc
      .fillColor('#0f172a')
      .font('Helvetica-Bold')
      .fontSize(22)
      .text(poster.organizationName || 'Customer Feedback', 48, y, {
        width: contentWidth,
        align: 'center'
      });
    y = doc.y + 4;

    if (poster.organizationTagline) {
      doc
        .fillColor('#475569')
        .font('Helvetica')
        .fontSize(11)
        .text(poster.organizationTagline, 48, y, {
          width: contentWidth,
          align: 'center'
        });
      y = doc.y + 10;
    } else {
      y += 8;
    }

    // Pill badge: CUSTOMER EXPERIENCE SURVEY
    const badgeText = 'SHARE YOUR FEEDBACK';
    const badgeWidth = 190;
    const badgeX = (pageWidth - badgeWidth) / 2;
    doc.roundedRect(badgeX, y, badgeWidth, 26, 13).fill('#f0fdfa');
    doc.roundedRect(badgeX, y, badgeWidth, 26, 13).lineWidth(1).stroke('#5eead4');
    doc
      .fillColor('#0f766e')
      .font('Helvetica-Bold')
      .fontSize(10.5)
      .text(badgeText, badgeX, y + 7.5, { width: badgeWidth, align: 'center' });
    y += 42;

    // Questionnaire Title
    const titleEn = pickLocale(poster.title, 'en') || 'Customer Satisfaction Survey';
    doc
      .fillColor('#0f172a')
      .font('Helvetica-Bold')
      .fontSize(26)
      .text(titleEn, 48, y, { width: contentWidth, align: 'center' });
    y = doc.y + 8;

    const subtitleEn =
      pickLocale(poster.welcomeText, 'en') ||
      pickLocale(poster.description, 'en') ||
      'Scan the QR code below with your smartphone camera to share your experience in under a minute.';
    doc
      .fillColor('#334155')
      .font('Helvetica')
      .fontSize(12.5)
      .text(subtitleEn, 64, y, { width: contentWidth - 32, align: 'center', lineGap: 3 });
    y = doc.y + 14;

    // Optional Department / Service Scope pill
    if (poster.departmentName || poster.serviceName) {
      const scopeLabel = [poster.departmentName, poster.serviceName].filter(Boolean).join(' • ');
      const scopeW = Math.min(contentWidth, Math.max(180, scopeLabel.length * 7.5 + 36));
      const scopeX = (pageWidth - scopeW) / 2;
      doc.roundedRect(scopeX, y, scopeW, 24, 12).fill('#f1f5f9');
      doc
        .fillColor('#334155')
        .font('Helvetica-Bold')
        .fontSize(10.5)
        .text(scopeLabel, scopeX, y + 6.5, { width: scopeW, align: 'center' });
      y += 36;
    } else {
      y += 6;
    }

    // Framed QR Code Card
    const cardSize = 276;
    const cardX = (pageWidth - cardSize) / 2;
    doc.roundedRect(cardX, y, cardSize, cardSize, 18).fill('#ffffff');
    doc.roundedRect(cardX, y, cardSize, cardSize, 18).lineWidth(2).stroke('#0f766e');
    const qrSize = 232;
    doc.image(qrPngBuffer, cardX + (cardSize - qrSize) / 2, y + (cardSize - qrSize) / 2, {
      width: qrSize,
      height: qrSize
    });
    y += cardSize + 24;

    // 3-step instructions bar
    const stepBoxW = (contentWidth - 24) / 3;
    const steps = [
      { num: '1', title: 'Open Camera', desc: 'Point your phone camera at the QR code' },
      { num: '2', title: 'Tap Link', desc: 'Open the secure feedback page' },
      { num: '3', title: 'Submit', desc: 'Rate your visit in English or Urdu' }
    ];
    steps.forEach((st, idx) => {
      const sx = 48 + idx * (stepBoxW + 12);
      doc.roundedRect(sx, y, stepBoxW, 68, 10).fill('#f8fafc');
      doc.roundedRect(sx, y, stepBoxW, 68, 10).lineWidth(1).stroke('#e2e8f0');
      doc.circle(sx + 20, y + 20, 10).fill('#0f766e');
      doc
        .fillColor('#ffffff')
        .font('Helvetica-Bold')
        .fontSize(10)
        .text(st.num, sx + 10, y + 15.5, { width: 20, align: 'center' });
      doc
        .fillColor('#0f172a')
        .font('Helvetica-Bold')
        .fontSize(11)
        .text(st.title, sx + 36, y + 14, { width: stepBoxW - 44 });
      doc
        .fillColor('#475569')
        .font('Helvetica')
        .fontSize(9.5)
        .text(st.desc, sx + 12, y + 36, { width: stepBoxW - 24, lineGap: 2 });
    });

    // Footer with direct HTTPS link and version metadata
    const footerY = doc.page.height - 68;
    doc.moveTo(48, footerY).lineTo(pageWidth - 48, footerY).lineWidth(0.75).stroke('#cbd5e1');
    doc
      .fillColor('#64748b')
      .font('Helvetica')
      .fontSize(8.5)
      .text(poster.url, 48, footerY + 10, { width: contentWidth, align: 'center' });
    doc
      .fillColor('#94a3b8')
      .font('Helvetica')
      .fontSize(8)
      .text(
        `Questionnaire: ${poster.questionnaireCode} (v${poster.versionNumber})  •  Languages: ${(poster.supportedLanguages || ['en', 'ur']).map((l) => l.toUpperCase()).join(' / ')}  •  Anonymous & Secure`,
        48,
        footerY + 24,
        { width: contentWidth, align: 'center' }
      );

    doc.end();
  });
}

module.exports = {
  buildQrPosterData,
  generateQrPosterPdfBuffer,
  resolveValidatedPublicBaseUrl
};
