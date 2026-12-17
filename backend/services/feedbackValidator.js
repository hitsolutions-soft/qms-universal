'use strict';

/**
 * ============================================================================
 * Canonical Feedback Validator, Scorer & PII Scrubber
 * ============================================================================
 *
 * Shared deterministic contract used across:
 *   - Branch Admin Questionnaire Builder & Publisher
 *   - Branch Touchscreen Feedback Dispenser submissions
 *   - Legacy v1 feedback adapter
 *   - Mirrored in Head Office public-feedback-submit Edge Function
 *
 * Supports all 7 confirmed question types:
 *   rating | emoji | multiple_choice | checkbox | yes_no | numeric_scale | free_text
 * ============================================================================
 */

const crypto = require('crypto');

const QUESTION_TYPES = Object.freeze([
  'rating',
  'emoji',
  'multiple_choice',
  'checkbox',
  'yes_no',
  'numeric_scale',
  'free_text'
]);

const QUESTION_TYPE_SET = new Set(QUESTION_TYPES);

const RTL_LANGUAGES = new Set(['ur', 'ar', 'ps', 'fa', 'sd', 'he']);

const DEFAULT_SUBMISSION_RULES = Object.freeze({
  allowAnonymous: true,
  requireTicketLink: false,
  allowMultiplePerTicket: false,
  ticketLinkWindowHours: 24,
  requireCompletedTicket: false,
  complaintScoreThreshold: 40,
  dispenserAutoResetSeconds: 6,
  dispenserInactivityTimeoutSeconds: 45,
  showDepartmentPickerWhenAnonymous: true,
  showServicePickerWhenAnonymous: false,
  stepByStep: false
});

const DEFAULT_FEEDBACK_SETTINGS = Object.freeze({
  enabled: true,
  publicBaseUrl: '',
  qrMode: 'unified_track_feedback', // 'unified_track_feedback' | 'dedicated_feedback'
  organizationProfile: 'universal', // 'hospital' | 'government' | 'banking' | 'universal'
  defaultLanguage: 'en',
  supportedLanguages: ['en', 'ur'],
  qrFallbackToAnonymous: true,
  defaultDispenserAutoResetSeconds: 6,
  defaultDispenserInactivityTimeoutSeconds: 45
});

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const QUESTION_KEY_REGEX = /^[a-z][a-z0-9_]{1,79}$/;
const LANG_CODE_REGEX = /^[a-z]{2,5}(-[a-zA-Z]{2,4})?$/;

function createFeedbackError(code, message, status = 400, details = null) {
  const err = new Error(message);
  err.code = code;
  err.status = status;
  if (details !== null) err.details = details;
  return err;
}

/**
 * Scrub direct applicant PII (Pakistani CNIC, phone numbers, emails),
 * recognizable credentials/secrets, and control chars from free-text feedback
 * before persistence or cloud transmission.
 */
function sanitizeFeedbackText(rawText, maxLength = 500) {
  if (rawText === null || rawText === undefined) return null;
  if (typeof rawText !== 'string') return null;

  const safeCap = Math.min(1000, Math.max(10, parseInt(maxLength, 10) || 500));
  const preRedactionCap = Math.max(safeCap * 4, 4000);
  let text = rawText
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .trim()
    .slice(0, preRedactionCap);

  if (!text) return null;

  // 1. Redact recognizable credentials & secret tokens BEFORE email/phone passes
  //    so embedded '@' or digits inside URLs/JWTs/secrets never cause partial leaks.
  text = text.replace(
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/gi,
    '[REDACTED_CREDENTIAL]'
  );
  text = text.replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/gi, '[REDACTED_CREDENTIAL]');
  text = text.replace(
    /(https?|postgres(?:ql)?|mysql|redis|amqps?|ftp):\/\/[^\s/@:]+:[^\s@]+@/gi,
    '$1://[REDACTED_CREDENTIAL]@'
  );
  text = text.replace(
    /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{6,}/g,
    '[REDACTED_CREDENTIAL]'
  );
  text = text.replace(/\binst_(?:live|test)_[A-Za-z0-9_-]{6,}/gi, '[REDACTED_CREDENTIAL]');
  text = text.replace(/\bACT-[A-Za-z0-9]{4,}-[A-Za-z0-9]{4,}\b/gi, '[REDACTED_CREDENTIAL]');
  text = text.replace(/\bsb_(?:secret|publishable)_[A-Za-z0-9_-]{12,}/gi, '[REDACTED_CREDENTIAL]');
  text = text.replace(/\bsbp_[A-Za-z0-9]{20,}/gi, '[REDACTED_CREDENTIAL]');
  text = text.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 [REDACTED_CREDENTIAL]');
  text = text.replace(
    /\b(?:(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9_-]{12,}|sk-(?:proj-)?[A-Za-z0-9_-]{20,})/g,
    '[REDACTED_CREDENTIAL]'
  );
  text = text.replace(
    /\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})/g,
    '[REDACTED_CREDENTIAL]'
  );
  text = text.replace(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, '[REDACTED_CREDENTIAL]');
  text = text.replace(/\bAIza[0-9A-Za-z_-]{35}\b/g, '[REDACTED_CREDENTIAL]');
  text = text.replace(/\bxox[baprs]-[A-Za-z0-9-]{10,}/g, '[REDACTED_CREDENTIAL]');
  // Explicit key=value / key:value secret assignments (excludes bare "token" so queue ticket tokens stay intact)
  text = text.replace(
    /\b((?:user_?|encrypted_?)?password|passwd|passphrase|api[_-]?key|api[_-]?secret|client[_-]?secret|shared[_-]?secret|secret[_-]?key|private[_-]?key|access[_-]?token|refresh[_-]?token|session[_-]?token|auth(?:entication)?[_-]?token|bearer[_-]?token|device[_-]?(?:login[_-]?)?token|operator[_-]?login[_-]?token|view[_-]?token|x-branch-key|x-api-key)\s*[:=]\s*["']?[^\s,;'"`]{4,}["']?/gi,
    '$1=[REDACTED_CREDENTIAL]'
  );
  text = text.replace(
    /\b((?:user|device|auth)[_-]?pin|pin)\s*[:=]\s*["']?\d{4,8}["']?/gi,
    '$1=[REDACTED_CREDENTIAL]'
  );

  // 2. Redact Pakistani CNIC formats: 12345-1234567-1 or 12345 1234567 1
  text = text.replace(/\b\d{5}[\s-]+\d{7}[\s-]+\d\b/g, '[REDACTED_ID]');

  // 3. Redact email addresses
  text = text.replace(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g, '[REDACTED_EMAIL]');

  // 4. Redact international, parenthesized, spaced, hyphenated, and bare phone numbers (9 to 15 digits)
  text = text.replace(/\+?\(?\d(?:[\s().-]*\d){8,14}/g, (match) => {
    const digits = match.replace(/\D/g, '');
    return digits.length >= 9 && digits.length <= 15 ? '[REDACTED_PHONE]' : match;
  });
  text = text.replace(/\b\d{9,15}\b/g, '[REDACTED_PHONE]');

  const finalText = text.trim().slice(0, safeCap);
  return finalText || null;
}

function isRtlLanguage(langCode) {
  const base = String(langCode || 'en').trim().toLowerCase().split('-')[0];
  return RTL_LANGUAGES.has(base);
}

/**
 * Normalize a multilingual JSONB map { en: "...", ur: "..." }
 */
function normalizeLocaleMap(input, maxLen = 300) {
  const result = {};
  if (typeof input === 'string') {
    const trimmed = input.trim().slice(0, maxLen);
    if (trimmed) result.en = trimmed;
    return result;
  }
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return result;
  }
  for (const [k, v] of Object.entries(input)) {
    const lang = String(k || '').trim().toLowerCase();
    if (!LANG_CODE_REGEX.test(lang)) continue;
    if (typeof v === 'string') {
      const cleaned = v.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim().slice(0, maxLen);
      if (cleaned) result[lang] = cleaned;
    }
  }
  return result;
}

function getLocalizedText(localeMap, preferredLang = 'en', fallbackLang = 'en') {
  if (!localeMap) return '';
  if (typeof localeMap === 'string') return localeMap;
  const pref = String(preferredLang || 'en').toLowerCase();
  const fb = String(fallbackLang || 'en').toLowerCase();
  if (localeMap[pref]) return localeMap[pref];
  if (localeMap[fb]) return localeMap[fb];
  if (localeMap.en) return localeMap.en;
  const firstVal = Object.values(localeMap).find((v) => typeof v === 'string' && v.trim());
  return firstVal || '';
}

function normalizeSupportedLanguages(input) {
  const list = Array.isArray(input) ? input : ['en', 'ur'];
  const deduped = [];
  const seen = new Set();
  for (const item of list) {
    const lang = String(item || '').trim().toLowerCase();
    if (LANG_CODE_REGEX.test(lang) && !seen.has(lang)) {
      seen.add(lang);
      deduped.push(lang);
    }
  }
  return deduped.length > 0 ? deduped : ['en', 'ur'];
}

function normalizeSubmissionRules(raw = {}) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const clampInt = (val, def, min, max) => {
    const n = parseInt(val, 10);
    return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : def;
  };
  const clampNum = (val, def, min, max) => {
    const n = Number(val);
    return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : def;
  };

  return {
    allowAnonymous: r.allowAnonymous !== undefined ? Boolean(r.allowAnonymous) : DEFAULT_SUBMISSION_RULES.allowAnonymous,
    requireTicketLink: r.requireTicketLink !== undefined ? Boolean(r.requireTicketLink) : DEFAULT_SUBMISSION_RULES.requireTicketLink,
    allowMultiplePerTicket: r.allowMultiplePerTicket !== undefined ? Boolean(r.allowMultiplePerTicket) : DEFAULT_SUBMISSION_RULES.allowMultiplePerTicket,
    ticketLinkWindowHours: clampInt(r.ticketLinkWindowHours, DEFAULT_SUBMISSION_RULES.ticketLinkWindowHours, 1, 168),
    requireCompletedTicket: r.requireCompletedTicket !== undefined ? Boolean(r.requireCompletedTicket) : DEFAULT_SUBMISSION_RULES.requireCompletedTicket,
    complaintScoreThreshold: clampNum(r.complaintScoreThreshold, DEFAULT_SUBMISSION_RULES.complaintScoreThreshold, 0, 100),
    dispenserAutoResetSeconds: clampInt(r.dispenserAutoResetSeconds, DEFAULT_SUBMISSION_RULES.dispenserAutoResetSeconds, 3, 30),
    dispenserInactivityTimeoutSeconds: clampInt(r.dispenserInactivityTimeoutSeconds, DEFAULT_SUBMISSION_RULES.dispenserInactivityTimeoutSeconds, 15, 180),
    showDepartmentPickerWhenAnonymous: r.showDepartmentPickerWhenAnonymous !== undefined ? Boolean(r.showDepartmentPickerWhenAnonymous) : DEFAULT_SUBMISSION_RULES.showDepartmentPickerWhenAnonymous,
    showServicePickerWhenAnonymous: r.showServicePickerWhenAnonymous !== undefined ? Boolean(r.showServicePickerWhenAnonymous) : DEFAULT_SUBMISSION_RULES.showServicePickerWhenAnonymous,
    stepByStep: r.stepByStep !== undefined ? Boolean(r.stepByStep) : DEFAULT_SUBMISSION_RULES.stepByStep
  };
}

/**
 * Validate and normalize a single question definition for draft save or publish.
 */
function validateQuestionDefinition(raw, index, supportedLanguages = ['en'], strictPublish = false) {
  if (!raw || typeof raw !== 'object') {
    throw createFeedbackError('INVALID_QUESTION', `Question #${index + 1} must be an object.`);
  }

  const questionType = String(raw.questionType || raw.question_type || '').trim().toLowerCase();
  if (!QUESTION_TYPE_SET.has(questionType)) {
    throw createFeedbackError(
      'INVALID_QUESTION_TYPE',
      `Question #${index + 1} has unsupported type "${questionType}". Supported: ${QUESTION_TYPES.join(', ')}.`
    );
  }

  let questionKey = String(raw.questionKey || raw.question_key || '').trim().toLowerCase();
  if (!questionKey) {
    questionKey = `q_${index + 1}_${crypto.randomBytes(3).toString('hex')}`;
  }
  if (!QUESTION_KEY_REGEX.test(questionKey)) {
    throw createFeedbackError(
      'INVALID_QUESTION_KEY',
      `Question key "${questionKey}" must start with a letter and contain only lowercase letters, numbers, and underscores (2-80 chars).`
    );
  }

  const label = normalizeLocaleMap(raw.label, 300);
  const helpText = normalizeLocaleMap(raw.helpText || raw.help_text, 400);
  const isEnabled = raw.isEnabled !== undefined ? Boolean(raw.isEnabled) : (raw.is_enabled !== undefined ? Boolean(raw.is_enabled) : true);
  const isRequired = raw.isRequired !== undefined ? Boolean(raw.isRequired) : Boolean(raw.is_required);
  const isLocked = raw.isLocked !== undefined ? Boolean(raw.isLocked) : Boolean(raw.is_locked);
  const isPrimaryScore = raw.isPrimaryScore !== undefined ? Boolean(raw.isPrimaryScore) : Boolean(raw.is_primary_score);
  const isComplaintTrigger = raw.isComplaintTrigger !== undefined ? Boolean(raw.isComplaintTrigger) : Boolean(raw.is_complaint_trigger);
  const displayOrder = Number.isInteger(Number(raw.displayOrder ?? raw.display_order))
    ? Number(raw.displayOrder ?? raw.display_order)
    : index + 1;

  if (isEnabled && Object.keys(label).length === 0) {
    throw createFeedbackError('MISSING_QUESTION_LABEL', `Question "${questionKey}" requires at least one localized label.`);
  }
  if (strictPublish && isEnabled) {
    const primaryLang = supportedLanguages[0] || 'en';
    if (!label[primaryLang]) {
      throw createFeedbackError(
        'MISSING_REQUIRED_TRANSLATION',
        `Enabled question "${questionKey}" is missing label for default language "${primaryLang}".`
      );
    }
  }

  const rawCfg = raw.config && typeof raw.config === 'object' ? raw.config : {};
  const config = {};

  switch (questionType) {
    case 'rating': {
      const maxStars = parseInt(rawCfg.maxStars, 10) === 10 ? 10 : 5;
      config.maxStars = maxStars;
      if (rawCfg.complaintThreshold !== undefined && rawCfg.complaintThreshold !== null && rawCfg.complaintThreshold !== '') {
        const ct = Number(rawCfg.complaintThreshold);
        if (Number.isFinite(ct)) config.complaintThreshold = Math.min(maxStars, Math.max(1, ct));
      }
      break;
    }
    case 'emoji': {
      const scale = parseInt(rawCfg.scale, 10) === 3 ? 3 : 5;
      config.scale = scale;
      if (rawCfg.complaintThreshold !== undefined && rawCfg.complaintThreshold !== null && rawCfg.complaintThreshold !== '') {
        const ct = Number(rawCfg.complaintThreshold);
        if (Number.isFinite(ct)) config.complaintThreshold = Math.min(scale, Math.max(1, ct));
      }
      break;
    }
    case 'numeric_scale': {
      const min = Number.isFinite(Number(rawCfg.min)) ? Math.max(0, Math.min(10, Math.floor(Number(rawCfg.min)))) : 0;
      const max = Number.isFinite(Number(rawCfg.max)) ? Math.max(min + 1, Math.min(10, Math.floor(Number(rawCfg.max)))) : 10;
      config.min = min;
      config.max = max;
      config.minLabel = normalizeLocaleMap(rawCfg.minLabel, 80);
      config.maxLabel = normalizeLocaleMap(rawCfg.maxLabel, 80);
      if (rawCfg.complaintThreshold !== undefined && rawCfg.complaintThreshold !== null && rawCfg.complaintThreshold !== '') {
        const ct = Number(rawCfg.complaintThreshold);
        if (Number.isFinite(ct)) config.complaintThreshold = Math.min(max, Math.max(min, ct));
      }
      break;
    }
    case 'yes_no': {
      config.positiveValue = rawCfg.positiveValue !== undefined ? Boolean(rawCfg.positiveValue) : true;
      config.yesLabel = Object.keys(normalizeLocaleMap(rawCfg.yesLabel, 60)).length
        ? normalizeLocaleMap(rawCfg.yesLabel, 60)
        : { en: 'Yes', ur: 'جی ہاں' };
      config.noLabel = Object.keys(normalizeLocaleMap(rawCfg.noLabel, 60)).length
        ? normalizeLocaleMap(rawCfg.noLabel, 60)
        : { en: 'No', ur: 'نہیں' };
      config.complaintOnNegative = rawCfg.complaintOnNegative === true;
      break;
    }
    case 'multiple_choice':
    case 'checkbox': {
      const rawOptions = Array.isArray(rawCfg.options) ? rawCfg.options : [];
      if (strictPublish && isEnabled && rawOptions.length < 2) {
        throw createFeedbackError(
          'INSUFFICIENT_OPTIONS',
          `Question "${questionKey}" (${questionType}) must have at least 2 options before publishing.`
        );
      }
      const seenKeys = new Set();
      config.options = rawOptions.map((opt, optIdx) => {
        if (!opt || typeof opt !== 'object') {
          throw createFeedbackError('INVALID_OPTION', `Option #${optIdx + 1} in "${questionKey}" is invalid.`);
        }
        const optKey = String(opt.key || `opt_${optIdx + 1}`).trim().toLowerCase().replace(/[^a-z0-9_-]/g, '_').slice(0, 60);
        if (!optKey || seenKeys.has(optKey)) {
          throw createFeedbackError('DUPLICATE_OPTION_KEY', `Duplicate or empty option key "${optKey}" in "${questionKey}".`);
        }
        seenKeys.add(optKey);
        const optLabels = normalizeLocaleMap(opt.labels || opt.label, 120);
        if (strictPublish && isEnabled && Object.keys(optLabels).length === 0) {
          throw createFeedbackError('MISSING_OPTION_LABEL', `Option "${optKey}" in "${questionKey}" requires a label.`);
        }
        const cleanedOpt = {
          key: optKey,
          labels: optLabels,
          isComplaintTrigger: Boolean(opt.isComplaintTrigger)
        };
        if (opt.scoreWeight !== undefined && opt.scoreWeight !== null && opt.scoreWeight !== '') {
          const sw = Number(opt.scoreWeight);
          if (Number.isFinite(sw)) cleanedOpt.scoreWeight = Math.min(100, Math.max(0, sw));
        }
        return cleanedOpt;
      });
      if (questionType === 'checkbox') {
        const minSel = parseInt(rawCfg.minSelect, 10);
        const maxSel = parseInt(rawCfg.maxSelect, 10);
        if (Number.isFinite(minSel) && minSel >= 0) config.minSelect = minSel;
        if (Number.isFinite(maxSel) && maxSel >= 1) config.maxSelect = maxSel;
      }
      break;
    }
    case 'free_text': {
      const maxLength = parseInt(rawCfg.maxLength, 10);
      config.maxLength = Number.isFinite(maxLength) ? Math.min(1000, Math.max(20, maxLength)) : 500;
      config.placeholder = normalizeLocaleMap(rawCfg.placeholder, 160);
      config.isComplaintField = Boolean(rawCfg.isComplaintField);
      break;
    }
  }

  return {
    id: raw.id && UUID_REGEX.test(String(raw.id)) ? String(raw.id) : undefined,
    questionKey,
    questionType,
    displayOrder,
    isRequired,
    isEnabled,
    isLocked,
    isPrimaryScore,
    isComplaintTrigger,
    label,
    helpText,
    config
  };
}

/**
 * Validate a complete question list for a draft or publish operation.
 */
function validateQuestionsList(questions, supportedLanguages = ['en', 'ur'], strictPublish = false) {
  if (!Array.isArray(questions)) {
    throw createFeedbackError('INVALID_QUESTIONS', 'Questions must be an array.');
  }
  const normalized = [];
  const seenKeys = new Set();
  for (let i = 0; i < questions.length; i++) {
    const q = validateQuestionDefinition(questions[i], i, supportedLanguages, strictPublish);
    if (seenKeys.has(q.questionKey)) {
      throw createFeedbackError('DUPLICATE_QUESTION_KEY', `Duplicate questionKey "${q.questionKey}" within questionnaire version.`);
    }
    seenKeys.add(q.questionKey);
    normalized.push({ ...q, displayOrder: i + 1 });
  }
  const enabledCount = normalized.filter((q) => q.isEnabled).length;
  if (strictPublish && enabledCount === 0) {
    throw createFeedbackError('NO_ENABLED_QUESTIONS', 'At least one enabled question is required to publish a questionnaire.');
  }
  return normalized;
}

/**
 * Compute deterministic SHA-256 checksum for an immutable published snapshot.
 */
function computeSchemaChecksum(snapshot) {
  const canonical = JSON.stringify(snapshot);
  return crypto.createHash('sha256').update(canonical).digest('hex');
}

/**
 * Validate and score a feedback submission against an immutable published questionnaire version.
 *
 * @param {Object} version - Published version with `questions` array and `submissionRules`
 * @param {Array|Object} rawAnswers - Array of `{ questionKey, value }` or map `{ [questionKey]: value }`
 * @returns {{
 *   validatedAnswers: Array<Object>,
 *   overallScore: number|null,
 *   ratingEquivalent: number|null,
 *   isComplaint: boolean,
 *   complaintReasons: string[]
 * }}
 */
function validateAndScoreSubmission(version, rawAnswers) {
  if (!version || !Array.isArray(version.questions)) {
    throw createFeedbackError('INVALID_QUESTIONNAIRE_VERSION', 'Published questionnaire version with questions is required.');
  }

  const rules = normalizeSubmissionRules(version.submissionRules || version.submission_rules || {});
  const answerMap = new Map();

  if (Array.isArray(rawAnswers)) {
    for (const entry of rawAnswers) {
      if (!entry || typeof entry !== 'object') continue;
      const key = String(entry.questionKey || entry.question_key || '').trim().toLowerCase();
      if (key) {
        answerMap.set(key, entry.value !== undefined ? entry.value : (
          entry.numericValue ?? entry.booleanValue ?? entry.optionValues ?? entry.textValue ?? null
        ));
      }
    }
  } else if (rawAnswers && typeof rawAnswers === 'object') {
    for (const [k, v] of Object.entries(rawAnswers)) {
      answerMap.set(String(k).trim().toLowerCase(), v);
    }
  } else {
    throw createFeedbackError('INVALID_ANSWERS', 'Answers must be an array or key-value map.');
  }

  const errors = [];
  const validatedAnswers = [];
  const complaintReasons = new Set();
  const primaryScores = [];
  const allScores = [];

  for (const q of version.questions) {
    const isEnabled = q.isEnabled !== undefined ? Boolean(q.isEnabled) : q.is_enabled !== false;
    if (!isEnabled) continue;

    const qKey = String(q.questionKey || q.question_key).toLowerCase();
    const qType = String(q.questionType || q.question_type).toLowerCase();
    const isRequired = Boolean(q.isRequired ?? q.is_required);
    const isPrimaryScore = Boolean(q.isPrimaryScore ?? q.is_primary_score);
    const isComplaintTrigger = Boolean(q.isComplaintTrigger ?? q.is_complaint_trigger);
    const cfg = q.config || {};
    const labelSnapshot = q.label || {};

    const rawVal = answerMap.has(qKey) ? answerMap.get(qKey) : undefined;
    const isMissing =
      rawVal === undefined ||
      rawVal === null ||
      (typeof rawVal === 'string' && rawVal.trim() === '') ||
      (Array.isArray(rawVal) && rawVal.length === 0);

    if (isMissing) {
      if (isRequired) {
        errors.push({ questionKey: qKey, code: 'REQUIRED', message: `Answer is required for "${getLocalizedText(labelSnapshot) || qKey}".` });
      }
      continue;
    }

    let numericValue = null;
    let normalizedScore = null;
    let booleanValue = null;
    let optionValues = null;
    let textValue = null;
    let answerComplaint = false;

    if (qType === 'rating') {
      const maxStars = parseInt(cfg.maxStars, 10) === 10 ? 10 : 5;
      const n = Number(rawVal);
      if (!Number.isInteger(n) || n < 1 || n > maxStars) {
        errors.push({ questionKey: qKey, code: 'OUT_OF_RANGE', message: `Rating must be an integer between 1 and ${maxStars}.` });
        continue;
      }
      numericValue = n;
      normalizedScore = Number((((n - 1) / (maxStars - 1)) * 100).toFixed(2));
      const threshold = Number.isFinite(Number(cfg.complaintThreshold)) ? Number(cfg.complaintThreshold) : Math.ceil(maxStars * 0.4);
      if (isComplaintTrigger && n <= threshold) {
        answerComplaint = true;
        complaintReasons.add(`low_rating:${qKey}`);
      }
    } else if (qType === 'emoji') {
      const scale = parseInt(cfg.scale, 10) === 3 ? 3 : 5;
      const n = Number(rawVal);
      if (!Number.isInteger(n) || n < 1 || n > scale) {
        errors.push({ questionKey: qKey, code: 'OUT_OF_RANGE', message: `Emoji selection must be an integer between 1 and ${scale}.` });
        continue;
      }
      numericValue = n;
      normalizedScore = Number((((n - 1) / (scale - 1)) * 100).toFixed(2));
      optionValues = [`emoji_${scale}_${n}`];
      const threshold = Number.isFinite(Number(cfg.complaintThreshold)) ? Number(cfg.complaintThreshold) : (scale === 3 ? 1 : 2);
      if (isComplaintTrigger && n <= threshold) {
        answerComplaint = true;
        complaintReasons.add(`negative_emoji:${qKey}`);
      }
    } else if (qType === 'numeric_scale') {
      const min = Number.isFinite(Number(cfg.min)) ? Number(cfg.min) : 0;
      const max = Number.isFinite(Number(cfg.max)) ? Number(cfg.max) : 10;
      const n = Number(rawVal);
      if (!Number.isFinite(n) || !Number.isInteger(n) || n < min || n > max) {
        errors.push({ questionKey: qKey, code: 'OUT_OF_RANGE', message: `Value must be an integer between ${min} and ${max}.` });
        continue;
      }
      numericValue = n;
      normalizedScore = max > min ? Number((((n - min) / (max - min)) * 100).toFixed(2)) : 100;
      const threshold = Number.isFinite(Number(cfg.complaintThreshold))
        ? Number(cfg.complaintThreshold)
        : Math.floor(min + (max - min) * 0.4);
      if (isComplaintTrigger && n <= threshold) {
        answerComplaint = true;
        complaintReasons.add(`low_scale:${qKey}`);
      }
    } else if (qType === 'yes_no') {
      let boolVal;
      if (typeof rawVal === 'boolean') {
        boolVal = rawVal;
      } else if (rawVal === 'true' || rawVal === 'yes' || rawVal === 1 || rawVal === '1') {
        boolVal = true;
      } else if (rawVal === 'false' || rawVal === 'no' || rawVal === 0 || rawVal === '0') {
        boolVal = false;
      } else {
        errors.push({ questionKey: qKey, code: 'INVALID_BOOLEAN', message: 'Answer must be Yes or No.' });
        continue;
      }
      const positiveValue = cfg.positiveValue !== undefined ? Boolean(cfg.positiveValue) : true;
      booleanValue = boolVal;
      numericValue = boolVal ? 1 : 0;
      normalizedScore = (boolVal === positiveValue) ? 100 : 0;
      if ((isComplaintTrigger || cfg.complaintOnNegative) && boolVal !== positiveValue) {
        answerComplaint = true;
        complaintReasons.add(`negative_yes_no:${qKey}`);
      }
    } else if (qType === 'multiple_choice') {
      const selected = String(rawVal).trim().toLowerCase();
      const options = Array.isArray(cfg.options) ? cfg.options : [];
      const matched = options.find((o) => String(o.key).toLowerCase() === selected);
      if (!matched) {
        errors.push({ questionKey: qKey, code: 'INVALID_OPTION', message: `Invalid choice "${selected}" for "${qKey}".` });
        continue;
      }
      optionValues = [matched.key];
      if (Number.isFinite(Number(matched.scoreWeight))) {
        normalizedScore = Number(Number(matched.scoreWeight).toFixed(2));
        numericValue = normalizedScore;
      }
      if (matched.isComplaintTrigger || (isComplaintTrigger && normalizedScore !== null && normalizedScore <= rules.complaintScoreThreshold)) {
        answerComplaint = true;
        complaintReasons.add(`choice:${qKey}:${matched.key}`);
      }
    } else if (qType === 'checkbox') {
      const selectedArr = Array.isArray(rawVal) ? rawVal : [rawVal];
      const options = Array.isArray(cfg.options) ? cfg.options : [];
      const optionByKey = new Map(options.map((o) => [String(o.key).toLowerCase(), o]));
      const deduped = [];
      const seen = new Set();
      let invalidOpt = null;
      for (const item of selectedArr) {
        const key = String(item || '').trim().toLowerCase();
        if (!optionByKey.has(key)) {
          invalidOpt = key;
          break;
        }
        if (!seen.has(key)) {
          seen.add(key);
          deduped.push(optionByKey.get(key));
        }
      }
      if (invalidOpt !== null) {
        errors.push({ questionKey: qKey, code: 'INVALID_OPTION', message: `Invalid option "${invalidOpt}" for "${qKey}".` });
        continue;
      }
      if (Number.isFinite(Number(cfg.minSelect)) && deduped.length < Number(cfg.minSelect)) {
        errors.push({ questionKey: qKey, code: 'MIN_SELECT', message: `Select at least ${cfg.minSelect} option(s).` });
        continue;
      }
      if (Number.isFinite(Number(cfg.maxSelect)) && deduped.length > Number(cfg.maxSelect)) {
        errors.push({ questionKey: qKey, code: 'MAX_SELECT', message: `Select at most ${cfg.maxSelect} option(s).` });
        continue;
      }
      optionValues = deduped.map((o) => o.key);
      for (const opt of deduped) {
        if (opt.isComplaintTrigger) {
          answerComplaint = true;
          complaintReasons.add(`tag:${qKey}:${opt.key}`);
        }
      }
    } else if (qType === 'free_text') {
      if (typeof rawVal !== 'string') {
        errors.push({ questionKey: qKey, code: 'INVALID_TEXT', message: 'Text answer must be a string.' });
        continue;
      }
      const maxLength = parseInt(cfg.maxLength, 10) || 500;
      const scrubbed = sanitizeFeedbackText(rawVal, maxLength);
      if (!scrubbed && isRequired) {
        errors.push({ questionKey: qKey, code: 'REQUIRED', message: `Answer is required for "${getLocalizedText(labelSnapshot) || qKey}".` });
        continue;
      }
      textValue = scrubbed;
    }

    if (normalizedScore !== null) {
      allScores.push(normalizedScore);
      if (isPrimaryScore) primaryScores.push(normalizedScore);
    }

    validatedAnswers.push({
      questionId: q.id || null,
      questionKey: qKey,
      questionType: qType,
      questionLabelSnapshot: labelSnapshot,
      numericValue,
      normalizedScore,
      booleanValue,
      optionValues,
      textValue,
      isComplaintFlag: answerComplaint
    });
  }

  if (errors.length > 0) {
    throw createFeedbackError(
      'FEEDBACK_VALIDATION_FAILED',
      errors[0].message || 'Feedback validation failed.',
      400,
      errors
    );
  }

  if (validatedAnswers.length === 0) {
    throw createFeedbackError('EMPTY_SUBMISSION', 'Please answer at least one question before submitting.', 400);
  }

  const scoreSource = primaryScores.length > 0 ? primaryScores : allScores;
  let overallScore = null;
  let ratingEquivalent = null;
  if (scoreSource.length > 0) {
    const avg = scoreSource.reduce((acc, s) => acc + s, 0) / scoreSource.length;
    overallScore = Number(avg.toFixed(2));
    // Map 0..100 linearly to 1.00..5.00
    ratingEquivalent = Number((1 + (overallScore / 100) * 4).toFixed(2));
    if (overallScore <= rules.complaintScoreThreshold) {
      complaintReasons.add('overall_low_satisfaction');
    }
  }

  const isComplaint = complaintReasons.size > 0;

  return {
    validatedAnswers,
    overallScore,
    ratingEquivalent,
    isComplaint,
    complaintReasons: Array.from(complaintReasons)
  };
}

module.exports = {
  QUESTION_TYPES,
  QUESTION_TYPE_SET,
  RTL_LANGUAGES,
  DEFAULT_SUBMISSION_RULES,
  DEFAULT_FEEDBACK_SETTINGS,
  UUID_REGEX,
  createFeedbackError,
  sanitizeFeedbackText,
  isRtlLanguage,
  normalizeLocaleMap,
  getLocalizedText,
  normalizeSupportedLanguages,
  normalizeSubmissionRules,
  validateQuestionDefinition,
  validateQuestionsList,
  computeSchemaChecksum,
  validateAndScoreSubmission
};
