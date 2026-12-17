/**
 * Shared receipt HTML templates for QMS ticket printing.
 * Independent of screen themes. Supports Compact / Standard / Large Number
 * on 58mm and 80mm paper. Logo is optional (data URI or absolute http(s)/file URL).
 */

const PRINT_MODES = Object.freeze({
  ELECTRON_LOCAL: 'electron_local',
  BROWSER_BRIDGE: 'browser_bridge',
  SERVER_PRINTER: 'server_printer'
});

const RECEIPT_TEMPLATES = Object.freeze({
  COMPACT: 'compact',
  STANDARD: 'standard',
  LARGE_NUMBER: 'large_number'
});

function escapeHtml(str) {
  if (typeof str !== 'string') return '';
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

function formatTicketNumberWithZeros(numStr, prefix = '') {
  if (!numStr) return prefix ? `${prefix}001` : '001';
  const str = String(numStr).trim();
  const match = str.match(/^([A-Za-z]+)?(\d+)$/);
  if (match) {
    const p = match[1] || prefix || '';
    const digits = match[2].padStart(3, '0');
    return `${p}${digits}`;
  }
  return str;
}

function normalizePrintMode(raw, legacyUseLocalPrinter = false) {
  const value = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (value === PRINT_MODES.ELECTRON_LOCAL || value === PRINT_MODES.BROWSER_BRIDGE || value === PRINT_MODES.SERVER_PRINTER) {
    return value;
  }
  // Backward compatibility: boolean useLocalPrinter only
  if (legacyUseLocalPrinter === true || legacyUseLocalPrinter === 'true') {
    return PRINT_MODES.ELECTRON_LOCAL;
  }
  return PRINT_MODES.SERVER_PRINTER;
}

function normalizeReceiptTemplate(raw) {
  const value = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (value === RECEIPT_TEMPLATES.COMPACT || value === RECEIPT_TEMPLATES.LARGE_NUMBER) {
    return value;
  }
  // Map older DisplaySettings ticketLayout values
  if (value === 'detailed') return RECEIPT_TEMPLATES.STANDARD;
  return RECEIPT_TEMPLATES.STANDARD;
}

function normalizePaperWidth(raw) {
  return raw === '58mm' ? '58mm' : '80mm';
}

/**
 * Resolve dispenser print settings from opaque settings JSON.
 */
function resolveDispenserPrintSettings(settings = {}) {
  const s = settings && typeof settings === 'object' ? settings : {};
  const printMode = normalizePrintMode(s.printMode, s.useLocalPrinter);
  return {
    printMode,
    useLocalPrinter: printMode === PRINT_MODES.ELECTRON_LOCAL,
    printerName: typeof s.printerName === 'string' ? s.printerName.trim() : '',
    paperWidth: normalizePaperWidth(s.paperWidth),
    receiptTemplate: normalizeReceiptTemplate(s.receiptTemplate || s.ticketLayout),
    printEnabled: s.printEnabled !== false,
    autoPrint: s.autoPrint !== false,
    printerConfirmed: Boolean(s.printerConfirmed)
  };
}

function getTemplateMetrics(paperWidth, template) {
  const is58 = paperWidth === '58mm';
  const tpl = normalizeReceiptTemplate(template);

  if (tpl === RECEIPT_TEMPLATES.COMPACT) {
    return {
      pageWidth: is58 ? '58mm' : '80mm',
      bodyPadding: is58 ? '4px 3px' : '6px 5px',
      titleFontSize: is58 ? '11px' : '13px',
      numFontSize: is58 ? '28px' : '36px',
      deptFontSize: is58 ? '11px' : '12px',
      metaFontSize: '9px',
      logoMaxHeight: is58 ? '28px' : '36px',
      showTagline: false,
      showWaiting: false,
      showMessage: false
    };
  }

  if (tpl === RECEIPT_TEMPLATES.LARGE_NUMBER) {
    return {
      pageWidth: is58 ? '58mm' : '80mm',
      bodyPadding: is58 ? '6px 4px' : '10px 8px',
      titleFontSize: is58 ? '12px' : '14px',
      numFontSize: is58 ? '48px' : '64px',
      deptFontSize: is58 ? '12px' : '14px',
      metaFontSize: '10px',
      logoMaxHeight: is58 ? '32px' : '42px',
      showTagline: true,
      showWaiting: true,
      showMessage: true
    };
  }

  // standard
  return {
    pageWidth: is58 ? '58mm' : '80mm',
    bodyPadding: is58 ? '6px 4px' : '10px 8px',
    titleFontSize: is58 ? '13px' : '16px',
    numFontSize: is58 ? '36px' : '48px',
    deptFontSize: is58 ? '12px' : '13px',
    metaFontSize: '10px',
    logoMaxHeight: is58 ? '36px' : '48px',
    showTagline: true,
    showWaiting: true,
    showMessage: true
  };
}

let qrcodeLib = null;
try {
  qrcodeLib = require('qrcode');
} catch (_) {}

function generateQrSvgSync(text, sizePx = 140) {
  if (!text || !qrcodeLib) return '';
  try {
    const qr = qrcodeLib.create(text, { errorCorrectionLevel: 'M' });
    const moduleCount = qr.modules.size;
    const quietZone = 2; // Quiet zone modules for crisp 203dpi thermal scanning
    const totalModules = moduleCount + quietZone * 2;
    const cellSize = sizePx / totalModules;
    const cellStr = cellSize.toFixed(3);
    let rects = `<rect x="0" y="0" width="${sizePx}" height="${sizePx}" fill="#fff" />`;
    for (let r = 0; r < moduleCount; r++) {
      for (let c = 0; c < moduleCount; c++) {
        if (qr.modules.get(r, c)) {
          const x = ((c + quietZone) * cellSize).toFixed(3);
          const y = ((r + quietZone) * cellSize).toFixed(3);
          rects += `<rect x="${x}" y="${y}" width="${cellStr}" height="${cellStr}" fill="#000" />`;
        }
      }
    }
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${sizePx} ${sizePx}" width="${sizePx}" height="${sizePx}" shape-rendering="crispEdges" class="qr-code-svg">${rects}</svg>`;
  } catch (_) {
    return '';
  }
}

const DEFAULT_RECEIPT_CUSTOMIZATION = Object.freeze({
  template: 'standard', // 'compact', 'standard', 'large_number'
  paperWidth: '80mm',   // '58mm', '80mm'
  orgName: '',          // custom override or fallback to system hospitalName
  showLogo: true,
  customLogoUrl: '',    // optional custom logo or data URI
  logoMaxHeight: 40,    // px (15 - 90)
  ticketFontSize: 44,   // px (20 - 80)
  departmentFontSize: 13, // px (9 - 24)
  showDepartment: true,
  showDateTime: true,
  dateTimeFormat: 'standard', // 'standard', 'compact', 'date_only', 'time_only'
  alignment: 'center',  // 'left', 'center', 'right'
  contentSpacing: 'normal', // 'compact', 'normal', 'relaxed'
  customHeader: '',     // optional extra header line/tagline
  customFooter: '',     // optional extra footer text
  showFooter: true,
  showWaitingInfo: true,
  showQrTracking: true, // QR queue tracking on thermal slip
  printableWidthMm: 0, // 0 selects 72mm on 80mm paper, 48mm on 58mm
  horizontalOffsetMm: 0,
  organizationFontSize: 16,
  metadataFontSize: 10,
  borderStyle: 'dashed' // 'dashed', 'solid', 'none'
});

function getDefaultReceiptCustomization() {
  return { ...DEFAULT_RECEIPT_CUSTOMIZATION };
}

/**
 * Validate and sanitize logo source.
 * Restricts strictly to:
 * 1. Base64 data URIs: data:image/(png|jpeg|jpg|webp|gif|svg+xml);base64,... (<= 500KB)
 * 2. Approved server uploads: /uploads/logo/<safe-file> or /uploads/<safe-file>
 * Completely rejects file:, http:, https:, absolute system paths, and path traversal (..).
 */
function validateSafeLogoSource(rawLogo) {
  if (typeof rawLogo !== 'string') return '';
  const trimmed = rawLogo.trim();
  if (!trimmed) return '';

  // 1. Data URI validation: strictly allow only base64 images (png, jpeg, webp, gif, svg) <= 500KB
  if (/^data:image\/(png|jpe?g|webp|gif|svg\+xml);base64,[A-Za-z0-9+/=]+$/i.test(trimmed)) {
    return trimmed.length <= 500000 ? trimmed : '';
  }

  // 2. Reject arbitrary schemes and protocols (file:, http:, https:, etc.)
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/i.test(trimmed)) {
    return '';
  }

  // 3. Reject directory traversal, backslashes, percent-encoding, null bytes, drive letters
  if (trimmed.includes('..') || trimmed.includes('\\') || trimmed.includes('%') || trimmed.includes('\0') || /^[a-zA-Z]:/.test(trimmed)) {
    return '';
  }

  // 4. Must match approved upload pattern: /uploads/logo/<safe-filename> or /uploads/<safe-filename>
  const uploadPattern = /^\/?uploads\/(logo\/)?[a-zA-Z0-9_\-\.]+\.(png|jpe?g|webp|gif|svg)$/i;
  if (uploadPattern.test(trimmed)) {
    return trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
  }

  return '';
}

function validateReceiptCustomization(input = {}) {
  const c = input && typeof input === 'object' ? input : {};
  const validated = { ...DEFAULT_RECEIPT_CUSTOMIZATION };

  if (typeof c.template === 'string') {
    validated.template = normalizeReceiptTemplate(c.template);
  }
  if (typeof c.paperWidth === 'string') {
    validated.paperWidth = normalizePaperWidth(c.paperWidth);
  }
  if (typeof c.orgName === 'string') {
    validated.orgName = c.orgName.trim().slice(0, 80);
  }
  if (typeof c.showLogo === 'boolean') {
    validated.showLogo = c.showLogo;
  }
  if (typeof c.customLogoUrl === 'string') {
    validated.customLogoUrl = validateSafeLogoSource(c.customLogoUrl);
  }

  const numTicketFont = parseInt(c.ticketFontSize, 10);
  if (!isNaN(numTicketFont)) {
    validated.ticketFontSize = Math.min(80, Math.max(20, numTicketFont));
  }

  const numDeptFont = parseInt(c.departmentFontSize, 10);
  if (!isNaN(numDeptFont)) {
    validated.departmentFontSize = Math.min(24, Math.max(9, numDeptFont));
  }

  const numLogoHeight = parseInt(c.logoMaxHeight, 10);
  if (!isNaN(numLogoHeight)) {
    validated.logoMaxHeight = Math.min(90, Math.max(15, numLogoHeight));
  }

  if (typeof c.showDepartment === 'boolean') {
    validated.showDepartment = c.showDepartment;
  }
  if (typeof c.showDateTime === 'boolean') {
    validated.showDateTime = c.showDateTime;
  }
  if (['standard', 'compact', 'date_only', 'time_only'].includes(c.dateTimeFormat)) {
    validated.dateTimeFormat = c.dateTimeFormat;
  }
  if (['left', 'center', 'right'].includes(c.alignment)) {
    validated.alignment = c.alignment;
  }
  if (['compact', 'normal', 'relaxed'].includes(c.contentSpacing)) {
    validated.contentSpacing = c.contentSpacing;
  }
  if (['dashed', 'solid', 'none'].includes(c.borderStyle)) {
    validated.borderStyle = c.borderStyle;
  }
  if (typeof c.customHeader === 'string') {
    validated.customHeader = c.customHeader.trim().slice(0, 120);
  }
  if (typeof c.customFooter === 'string') {
    validated.customFooter = c.customFooter.trim().slice(0, 200);
  }
  if (typeof c.showFooter === 'boolean') {
    validated.showFooter = c.showFooter;
  }
  if (typeof c.showWaitingInfo === 'boolean') {
    validated.showWaitingInfo = c.showWaitingInfo;
  }
  if (typeof c.showQrTracking === 'boolean') {
    validated.showQrTracking = c.showQrTracking;
  }

  const printable = Number(c.printableWidthMm);
  const maxPrintable = validated.paperWidth === '58mm' ? 54 : 76;
  validated.printableWidthMm = Number.isFinite(printable) && printable > 0 ? Math.min(maxPrintable, Math.max(35, printable)) : 0;
  const offset = Number(c.horizontalOffsetMm);
  validated.horizontalOffsetMm = Number.isFinite(offset) ? Math.min(4, Math.max(-4, offset)) : 0;
  for (const [key, min, max] of [['organizationFontSize',10,30],['metadataFontSize',8,18]]) {
    const value=Number(c[key]); if(Number.isFinite(value)) validated[key]=Math.min(max,Math.max(min,value));
  }
  return validated;
}

/**
 * Build monochrome receipt HTML. Screen themes are intentionally ignored.
 */
function createReceiptHtml(ticketData = {}, options = {}) {
  const data = { ...ticketData, ...options };
  const custRaw = options.customization || ticketData.customization || null;
  const cust = custRaw ? validateReceiptCustomization(custRaw) : null;

  const paperWidth = normalizePaperWidth(cust ? cust.paperWidth : data.paperWidth);
  const template = normalizeReceiptTemplate(cust ? cust.template : (data.receiptTemplate || data.template));
  const m = getTemplateMetrics(paperWidth, template);
  const paperMm = paperWidth === '58mm' ? 58 : 80;
  const printableMm = (cust && cust.printableWidthMm) || (paperMm === 58 ? 48 : 72);
  const spareMm = (paperMm-printableMm)/2;
  const offsetMm = Math.max(-spareMm+1,Math.min(spareMm-1,(cust && cust.horizontalOffsetMm)||0));


  // Apply customization overrides if provided
  const numFontSize = cust ? `${cust.ticketFontSize}px` : m.numFontSize;
  const deptFontSize = cust ? `${cust.departmentFontSize}px` : m.deptFontSize;
  const logoMaxHeight = cust ? `${cust.logoMaxHeight}px` : m.logoMaxHeight;
  const alignment = cust ? cust.alignment : 'center';
  const showLogo = cust ? cust.showLogo : true;
  const showDepartment = cust ? cust.showDepartment : true;
  const showDateTime = cust ? cust.showDateTime : true;
  const dateTimeFormat = cust ? cust.dateTimeFormat : 'standard';
  const showWaiting = cust ? cust.showWaitingInfo : m.showWaiting;
  const showFooter = cust ? cust.showFooter : true;
  const borderStyle = cust ? cust.borderStyle : 'dashed';
  const contentSpacing = cust ? cust.contentSpacing : 'normal';

  // Compute spacing adjustments
  let bodyPadding = m.bodyPadding;
  let blockMargin = '6px 0';
  let dividerMargin = '6px 0';
  if (contentSpacing === 'compact') {
    bodyPadding = paperWidth === '58mm' ? '3px 2px' : '4px 3px';
    blockMargin = '3px 0';
    dividerMargin = '3px 0';
  } else if (contentSpacing === 'relaxed') {
    bodyPadding = paperWidth === '58mm' ? '8px 5px' : '12px 9px';
    blockMargin = '8px 0';
    dividerMargin = '8px 0';
  }

  const borderCss = borderStyle === 'none' 
    ? 'border: none;' 
    : (borderStyle === 'solid' ? 'border: 1px solid #000;' : 'border: 1px dashed #000;');

  const organization = escapeHtml((cust && cust.orgName) ? cust.orgName : (data.hospitalName || 'Queue Management System'));
  const tagline = escapeHtml((cust && cust.customHeader) ? cust.customHeader : (data.hospitalTagline || data.tagline || ''));
  const location = escapeHtml(data.city || data.address || '');
  const contact = escapeHtml(data.hospitalContact || data.phone || '');
  const ticketNumber = escapeHtml(
    formatTicketNumberWithZeros(data.ticketNumber, data.departmentCode || '')
  );
  const departmentName = escapeHtml(data.departmentName || 'General');

  // Format date and time
  const rawDate = escapeHtml(data.date || new Date().toLocaleDateString('en-PK'));
  const rawTime = escapeHtml(data.time || new Date().toLocaleTimeString('en-PK'));
  let dateTimeHtml = '';
  if (showDateTime) {
    if (dateTimeFormat === 'date_only') {
      dateTimeHtml = `<div class="meta-row single-line"><span>Date: ${rawDate}</span></div>`;
    } else if (dateTimeFormat === 'time_only') {
      dateTimeHtml = `<div class="meta-row single-line"><span>Time: ${rawTime}</span></div>`;
    } else if (dateTimeFormat === 'compact') {
      dateTimeHtml = `<div class="meta-row compact-dt"><span>${rawDate} ${rawTime}</span></div>`;
    } else {
      dateTimeHtml = `<div class="meta-row"><span>Date: ${rawDate}</span><span>Time: ${rawTime}</span></div>`;
    }
  }

  const isTestPrint = Boolean(data.isTestPrint);
  const isReprint = Boolean(data.isReprint);
  const waitingCount = typeof data.waitingCount === 'number' ? data.waitingCount : null;
  const waitTime = typeof data.waitTime === 'number' ? data.waitTime : null;

  // Applicant name if available
  const applicantName = escapeHtml(data.applicantName || data.patientName || '');

  // Logo: strictly validated image data URIs or approved server uploads
  let logoHtml = '';
  if (showLogo) {
    let rawLogo = (cust && cust.customLogoUrl) ? cust.customLogoUrl : '';
    if (!rawLogo) {
      rawLogo = typeof data.logoDataUri === 'string'
        ? data.logoDataUri
        : (typeof data.hospitalLogo === 'string' ? data.hospitalLogo : '');
    }
    const safeSrc = validateSafeLogoSource(rawLogo);
    if (safeSrc) {
      logoHtml = `<img class="logo" src="${escapeHtml(safeSrc)}" alt="" />`;
    }
  }

  const ticketMessage = isTestPrint
    ? '*** TEST PRINT - PRINTER VERIFIED ***'
    : 'Please watch the display screen and wait for your ticket to be called.';

  const badge = isTestPrint
    ? '<div class="test-badge">HARDWARE TEST RECEIPT</div>'
    : (isReprint ? '<div class="reprint-badge">REPRINT SLIP</div>' : '');

  const waitingRows = (showWaiting && (waitingCount !== null || waitTime !== null))
    ? `<div class="meta-extra">
        ${waitingCount !== null ? `<div class="meta-row"><span>Waiting:</span><strong>${waitingCount}</strong></div>` : ''}
        ${waitTime !== null ? `<div class="meta-row"><span>Est. wait:</span><strong>~${waitTime} min</strong></div>` : ''}
      </div>`
    : '';

  const customFooterText = (cust && cust.customFooter) ? escapeHtml(cust.customFooter) : '';

  return `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<title>${escapeHtml(data.uniqueDocId || `qms_ticket_${data.ticketNumber || 'T'}`)}</title>
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data: 'self' http://localhost:* http://127.0.0.1:*; style-src 'unsafe-inline';">
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: ${paperWidth};
    margin: 0;
    padding: 0;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Arial, sans-serif;
    background: #fff;
    color: #000;
    -webkit-print-color-adjust: exact;
    print-color-adjust: exact;
  }
  @page { size: portrait; margin: 0; }
  .ticket {
    width: ${printableMm}mm;
    margin: 2mm 0 2mm ${spareMm+offsetMm}mm;
    padding: ${bodyPadding};
    overflow-wrap: anywhere;
    ${borderCss}
    display: block;
    text-align: ${alignment};
  }
  .header { text-align: ${alignment}; margin-bottom: 4px; }
  .logo {
    display: block;
    margin: ${alignment === 'center' ? '0 auto 4px auto' : (alignment === 'right' ? '0 0 4px auto' : '0 auto 4px 0')};
    max-height: ${logoMaxHeight};
    max-width: 90%;
    width: auto;
    height: auto;
    filter: grayscale(100%) contrast(1.15);
  }
  .title {
    font-size: ${cust ? cust.organizationFontSize + 'px' : m.titleFontSize};
    font-weight: 800;
    text-transform: uppercase;
    line-height: 1.2;
  }
  .subtitle { font-size: 11px; font-weight: 600; margin-top: 2px; }
  .test-badge, .reprint-badge {
    text-align: center;
    font-size: 10px;
    font-weight: 800;
    background: #000;
    color: #fff;
    padding: 2px 4px;
    margin: 4px 0;
    letter-spacing: 1px;
  }
  .divider { border-top: 1px dashed #000; margin: ${dividerMargin}; }
  .number {
    text-align: ${alignment};
    font-size: ${numFontSize};
    font-weight: 900;
    letter-spacing: 0;
    overflow-wrap: anywhere;
    line-height: 1.05;
    margin: ${blockMargin};
    font-family: "Courier New", Consolas, monospace;
  }
  .dept {
    text-align: ${alignment};
    font-size: ${deptFontSize};
    font-weight: 700;
    text-transform: uppercase;
    margin: ${blockMargin};
  }
  .meta-row {
    display: flex;
    justify-content: ${alignment === 'center' ? 'space-between' : (alignment === 'right' ? 'flex-end' : 'flex-start')};
    gap: 8px;
    font-size: ${cust ? cust.metadataFontSize + 'px' : m.metaFontSize};
    margin: 3px 0;
    font-weight: 600;
  }
  .meta-row.single-line {
    justify-content: ${alignment === 'center' ? 'center' : (alignment === 'right' ? 'flex-end' : 'flex-start')};
  }
  .meta-row.compact-dt {
    justify-content: ${alignment === 'center' ? 'center' : (alignment === 'right' ? 'flex-end' : 'flex-start')};
  }
  .meta-extra { margin-top: 2px; }
  .message {
    text-align: ${alignment};
    font-size: 10px;
    font-weight: 600;
    margin: ${blockMargin};
    line-height: 1.3;
  }
  .footer {
    text-align: ${alignment};
    font-size: 9px;
    color: #333;
    margin-top: 4px;
  }
  .custom-footer {
    font-weight: 600;
    color: #111;
  }
  .tpl-label {
    text-align: center;
    font-size: 8px;
    color: #555;
    margin-top: 2px;
    text-transform: uppercase;
    letter-spacing: 0.5px;
  }
  .qr-section {
    text-align: center;
    margin: 4px 0 2px 0;
  }
  .qr-wrapper {
    display: inline-block;
    padding: 2px;
    background: #fff;
  }
  .qr-code-svg, .qr-code-img {
    display: block;
    margin: 0 auto;
    width: ${paperWidth === '58mm' ? '100px' : '135px'};
    height: ${paperWidth === '58mm' ? '100px' : '135px'};
  }
  .qr-label {
    font-size: 8px;
    font-weight: 800;
    letter-spacing: 0.5px;
    color: #000;
    margin-top: 2px;
  }
  .qr-label-ur {
    font-size: 9px;
    font-weight: 700;
    color: #111;
    direction: rtl;
    margin-top: 1px;
    font-family: "Jameel Noori Nastaleeq", "Noto Nastaliq Urdu", "Segoe UI", Arial, sans-serif;
  }
</style>
</head>
<body>
  <div class="ticket">
    <div class="header">
      ${logoHtml}
      <div class="title">${organization}</div>
      ${(tagline) ? `<div class="subtitle">${tagline}</div>` : ''}
      ${location ? `<div class="subtitle">${location}</div>` : ''}
      ${badge}
    </div>
    <div class="divider"></div>
    <div class="number">${ticketNumber}</div>
    ${showDepartment ? `<div class="dept">${departmentName}</div>` : ''}
    ${applicantName ? `<div class="meta-row single-line"><span>Applicant: <strong>${applicantName}</strong></span></div>` : ''}
    ${showDateTime ? `<div class="divider"></div>${dateTimeHtml}` : ''}
    ${waitingRows}
    ${m.showMessage ? `<div class="divider"></div><div class="message">${ticketMessage}</div>` : ''}
    ${(() => {
      const showQr = cust ? cust.showQrTracking !== false : (data.showQrTracking !== false);
      // SECURITY & UNIVERSALITY: Never synthesize a hardcoded organization domain or localhost URL.
      // QR is printed only when an explicit validated internet-accessible HTTPS trackingUrl/QR image is provided.
      const trackingUrl = (typeof data.trackingUrl === 'string' && /^https:\/\//i.test(data.trackingUrl.trim()))
        ? data.trackingUrl.trim()
        : '';
      if (showQr && (trackingUrl || data.qrCodeDataUri || data.qrCodeSvg)) {
        const qrSvg = data.qrCodeSvg || (trackingUrl ? generateQrSvgSync(trackingUrl, paperWidth === '58mm' ? 100 : 135) : '');
        const qrDisplay = data.qrCodeDataUri
          ? `<img class="qr-code-img" src="${escapeHtml(data.qrCodeDataUri)}" alt="Queue & Feedback QR" />`
          : qrSvg;
        if (qrDisplay) {
          const qrLabelEn = escapeHtml(data.qrLabelEn || 'SCAN FOR LIVE QUEUE & FEEDBACK');
          const qrLabelUr = escapeHtml(data.qrLabelUr || 'لائیو قطار اور رائے کے لیے اسکین کریں');
          return `
            <div class="divider"></div>
            <div class="qr-section">
              <div class="qr-wrapper">${qrDisplay}</div>
              <div class="qr-label">${qrLabelEn}</div>
              <div class="qr-label-ur">${qrLabelUr}</div>
            </div>
          `;
        }
      }
      return '';
    })()}
    ${showFooter ? `
      ${contact ? `<div class="footer">Helpline: ${contact}</div>` : ''}
      ${customFooterText ? `<div class="footer custom-footer">${customFooterText}</div>` : ''}
      <div class="footer">QMS Dispenser</div>
      <div class="tpl-label">${escapeHtml(template)} · ${escapeHtml(paperWidth)}</div>
    ` : ''}
  </div>
</body>
</html>`;
}

function listReceiptTemplates() {
  return [
    {
      id: RECEIPT_TEMPLATES.COMPACT,
      name: 'Compact',
      description: 'Minimal slip — org name, ticket number, department, date/time.'
    },
    {
      id: RECEIPT_TEMPLATES.STANDARD,
      name: 'Standard',
      description: 'Balanced layout with logo, tagline, waiting info, and message.'
    },
    {
      id: RECEIPT_TEMPLATES.LARGE_NUMBER,
      name: 'Large Number',
      description: 'Oversized queue number for maximum readability at a distance.'
    }
  ];
}

module.exports = {
  PRINT_MODES,
  RECEIPT_TEMPLATES,
  DEFAULT_RECEIPT_CUSTOMIZATION,
  getDefaultReceiptCustomization,
  validateReceiptCustomization,
  validateSafeLogoSource,
  escapeHtml,
  formatTicketNumberWithZeros,
  normalizePrintMode,
  normalizeReceiptTemplate,
  normalizePaperWidth,
  resolveDispenserPrintSettings,
  getTemplateMetrics,
  createReceiptHtml,
  listReceiptTemplates
};

