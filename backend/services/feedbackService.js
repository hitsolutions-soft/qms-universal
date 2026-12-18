'use strict';

/**
 * ============================================================================
 * Universal Feedback Service — Branch Authoritative Operations
 * ============================================================================
 *
 * Responsibilities:
 *  1. Questionnaire Management:
 *     - List/inspect Global (cached Head Office) & Branch questionnaires
 *     - Create branch questionnaires
 *     - Fork permitted global templates (preserving locked questions, never mutating global original)
 *     - Edit draft versions (add, edit, delete, reorder, enable/disable, translate questions)
 *     - Publish immutable versions with SHA-256 schema snapshots
 *  2. Resolution & Kiosk Config:
 *     - Priority questionnaire resolution: Service > Department > Channel > Branch Default > Global Default
 *     - Ticket QR / ticket number lookup with ZERO applicant PII disclosure
 *  3. Unified Transactional Submission:
 *     - Validates & scores via `feedbackValidator.js`
 *     - Enforces submission rules (anonymous, ticket-link, duplicate-ticket, ticket expiry, completed-only)
 *     - Commits `feedback_submissions` + `feedback_answers` + atomic `sync_outbox` bundle in ONE transaction
 *     - Supports legacy `/api/feedback/submit` adapter without breaking Phase 06 callers
 *  4. Cloud Pull Reconciliation:
 *     - Upserts Head Office global templates and cloud-originated QR submissions with
 *       `SET LOCAL hospital_qms.suppress_outbox = 'on'` (zero outbox echo loop)
 * ============================================================================
 */

const crypto = require('crypto');
const dal = require('../config/dal');
const {
  UUID_REGEX,
  DEFAULT_SUBMISSION_RULES,
  DEFAULT_FEEDBACK_SETTINGS,
  createFeedbackError,
  sanitizeFeedbackText,
  normalizeLocaleMap,
  normalizeSupportedLanguages,
  normalizeSubmissionRules,
  validateQuestionsList,
  computeSchemaChecksum,
  validateAndScoreSubmission
} = require('./feedbackValidator');

function getPool(poolOverride = null) {
  const pool = poolOverride || dal.pool;
  if (!pool) {
    throw createFeedbackError('SERVICE_UNAVAILABLE', 'Local PostgreSQL database pool is not connected.', 503);
  }
  return pool;
}

async function resolveBranchUuid(client) {
  const { rows } = await client.query(`
    SELECT COALESCE(
      (SELECT branch_uuid FROM system_settings WHERE branch_uuid IS NOT NULL ORDER BY updated_at DESC NULLS LAST LIMIT 1),
      (SELECT branch_uuid FROM head_office_config WHERE branch_uuid IS NOT NULL LIMIT 1)
    ) AS branch_uuid
  `);
  return rows[0]?.branch_uuid || '00000000-0000-0000-0000-000000000000';
}

/**
 * Explicitly write a single atomic bundle row to sync_outbox inside the caller's transaction.
 * Respects transaction-local `hospital_qms.suppress_outbox = 'on'` to prevent cloud-pull echo loops.
 */
async function enqueueAtomicOutboxEvent(client, entityType, entityId, operation, payload) {
  const { rows } = await client.query(`SELECT current_setting('hospital_qms.suppress_outbox', true) AS suppressed`);
  if (rows[0]?.suppressed === 'on') {
    return null;
  }
  const { rows: inserted } = await client.query(
    `INSERT INTO sync_outbox (entity_type, entity_id, operation, payload, created_at)
     VALUES ($1, $2, $3, $4::jsonb, NOW())
     RETURNING id, operation_id`,
    [entityType, entityId, operation, JSON.stringify(payload)]
  );
  return inserted[0] || null;
}

function formatQuestionRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    versionId: row.version_id,
    questionKey: row.question_key,
    questionType: row.question_type,
    displayOrder: row.display_order,
    isRequired: Boolean(row.is_required),
    isEnabled: Boolean(row.is_enabled),
    isLocked: Boolean(row.is_locked),
    isPrimaryScore: Boolean(row.is_primary_score),
    isComplaintTrigger: Boolean(row.is_complaint_trigger),
    label: row.label || {},
    helpText: row.help_text || {},
    config: row.config || {}
  };
}

function formatVersionRow(row, questions = []) {
  if (!row) return null;
  return {
    id: row.id,
    questionnaireId: row.questionnaire_id,
    versionNumber: row.version_number,
    status: row.status,
    title: row.title || {},
    welcomeText: row.welcome_text || {},
    thankYouText: row.thank_you_text || {},
    submissionRules: normalizeSubmissionRules(row.submission_rules || {}),
    schemaSnapshot: row.schema_snapshot || {},
    schemaChecksum: row.schema_checksum || null,
    publishedAt: row.published_at || null,
    publishedBy: row.published_by || null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    questions
  };
}

function formatQuestionnaireRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    scope: row.scope,
    ownerBranchId: row.owner_branch_id || null,
    code: row.code,
    parentTemplateId: row.parent_template_id || null,
    parentVersionId: row.parent_version_id || null,
    allowBranchCustomization: Boolean(row.allow_branch_customization),
    isMandatory: Boolean(row.is_mandatory),
    isDefault: Boolean(row.is_default),
    isActive: Boolean(row.is_active),
    isDeleted: Boolean(row.is_deleted),
    organizationProfile: row.organization_profile || 'universal',
    defaultLanguage: row.default_language || 'en',
    supportedLanguages: Array.isArray(row.supported_languages) ? row.supported_languages : ['en', 'ur'],
    title: row.title || {},
    description: row.description || {},
    channels: Array.isArray(row.channels) ? row.channels : ['qr', 'dispenser'],
    targetDepartmentIds: Array.isArray(row.target_department_ids) ? row.target_department_ids : [],
    targetServiceIds: Array.isArray(row.target_service_ids) ? row.target_service_ids : [],
    activeVersionId: row.active_version_id || null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    publishedVersionNumber: row.published_version_number ? Number(row.published_version_number) : null,
    draftVersionId: row.draft_version_id || null,
    draftVersionNumber: row.draft_version_number ? Number(row.draft_version_number) : null,
    responseCount: row.response_count !== undefined ? Number(row.response_count) : undefined
  };
}

function sanitizeCodeSlug(rawCode, fallbackTitle = 'questionnaire') {
  const base = String(rawCode || fallbackTitle || 'questionnaire')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  return base || `form-${crypto.randomBytes(3).toString('hex')}`;
}

function sanitizeUuidArray(arr) {
  if (!Array.isArray(arr)) return [];
  const out = [];
  const seen = new Set();
  for (const item of arr) {
    const str = String(item || '').trim();
    if (UUID_REGEX.test(str) && !seen.has(str.toLowerCase())) {
      seen.add(str.toLowerCase());
      out.push(str);
    }
  }
  return out;
}

function sanitizeChannels(arr) {
  if (!Array.isArray(arr) || arr.length === 0) return ['qr', 'dispenser'];
  const allowed = new Set(['qr', 'dispenser']);
  const out = Array.from(new Set(arr.map((c) => String(c || '').toLowerCase()).filter((c) => allowed.has(c))));
  return out.length > 0 ? out : ['qr', 'dispenser'];
}

// ============================================================================
// 1. QUESTIONNAIRE MANAGEMENT (LIST / GET / CREATE / FORK / DRAFT / PUBLISH)
// ============================================================================

async function listQuestionnaires({ includeInactive = true, scope = 'all' } = {}, poolOverride = null) {
  const pool = getPool(poolOverride);
  const where = ['q.is_deleted = FALSE'];
  const params = [];

  if (!includeInactive) {
    where.push('q.is_active = TRUE');
  }
  if (scope === 'global' || scope === 'branch') {
    params.push(scope);
    where.push(`q.scope = $${params.length}`);
  }

  const sql = `
    SELECT
      q.*,
      pv.version_number AS published_version_number,
      dv.id AS draft_version_id,
      dv.version_number AS draft_version_number,
      COALESCE(rc.cnt, 0)::int AS response_count
    FROM feedback_questionnaires q
    LEFT JOIN feedback_questionnaire_versions pv ON pv.id = q.active_version_id
    LEFT JOIN feedback_questionnaire_versions dv ON dv.questionnaire_id = q.id AND dv.status = 'draft'
    LEFT JOIN (
      SELECT questionnaire_id, COUNT(*)::int AS cnt
      FROM feedback_submissions
      GROUP BY questionnaire_id
    ) rc ON rc.questionnaire_id = q.id
    WHERE ${where.join(' AND ')}
    ORDER BY
      CASE WHEN q.scope = 'global' THEN 0 ELSE 1 END,
      q.is_default DESC,
      q.updated_at DESC
  `;

  const { rows } = await pool.query(sql, params);
  return rows.map(formatQuestionnaireRow);
}

async function getQuestionnaireDetail(questionnaireId, poolOverride = null) {
  if (!UUID_REGEX.test(String(questionnaireId || ''))) {
    throw createFeedbackError('INVALID_ID', 'Invalid questionnaire ID.', 400);
  }
  const pool = getPool(poolOverride);
  const { rows: qRows } = await pool.query(
    `SELECT q.*,
            pv.version_number AS published_version_number,
            dv.id AS draft_version_id,
            dv.version_number AS draft_version_number
     FROM feedback_questionnaires q
     LEFT JOIN feedback_questionnaire_versions pv ON pv.id = q.active_version_id
     LEFT JOIN feedback_questionnaire_versions dv ON dv.questionnaire_id = q.id AND dv.status = 'draft'
     WHERE q.id = $1 AND q.is_deleted = FALSE`,
    [questionnaireId]
  );
  if (!qRows[0]) {
    throw createFeedbackError('NOT_FOUND', 'Questionnaire not found.', 404);
  }

  const { rows: vRows } = await pool.query(
    `SELECT * FROM feedback_questionnaire_versions
     WHERE questionnaire_id = $1
     ORDER BY version_number DESC`,
    [questionnaireId]
  );

  const versionIds = vRows.map((v) => v.id);
  const questionsByVersion = new Map();
  if (versionIds.length > 0) {
    const { rows: questionRows } = await pool.query(
      `SELECT * FROM feedback_questions
       WHERE version_id = ANY($1::uuid[])
       ORDER BY display_order ASC, created_at ASC`,
      [versionIds]
    );
    for (const qr of questionRows) {
      if (!questionsByVersion.has(qr.version_id)) questionsByVersion.set(qr.version_id, []);
      questionsByVersion.get(qr.version_id).push(formatQuestionRow(qr));
    }
  }

  const versions = vRows.map((v) => formatVersionRow(v, questionsByVersion.get(v.id) || []));
  const activeVersion = versions.find((v) => v.id === qRows[0].active_version_id) || null;
  const draftVersion = versions.find((v) => v.status === 'draft') || null;

  return {
    ...formatQuestionnaireRow(qRows[0]),
    activeVersion,
    draftVersion,
    versions
  };
}

async function createBranchQuestionnaire(payload = {}, actorUser = null, poolOverride = null) {
  const pool = getPool(poolOverride);
  const title = normalizeLocaleMap(payload.title, 200);
  if (Object.keys(title).length === 0) {
    throw createFeedbackError('MISSING_TITLE', 'Questionnaire title is required.', 400);
  }

  const supportedLanguages = normalizeSupportedLanguages(payload.supportedLanguages);
  const defaultLanguage = supportedLanguages.includes(String(payload.defaultLanguage || 'en').toLowerCase())
    ? String(payload.defaultLanguage || 'en').toLowerCase()
    : supportedLanguages[0];
  const description = normalizeLocaleMap(payload.description, 400);
  const welcomeText = normalizeLocaleMap(payload.welcomeText, 300);
  const thankYouText = normalizeLocaleMap(payload.thankYouText, 300);
  const submissionRules = normalizeSubmissionRules(payload.submissionRules);
  const channels = sanitizeChannels(payload.channels);
  const targetDepartmentIds = sanitizeUuidArray(payload.targetDepartmentIds);
  const targetServiceIds = sanitizeUuidArray(payload.targetServiceIds);
  const organizationProfile = ['hospital', 'government', 'banking', 'universal'].includes(payload.organizationProfile)
    ? payload.organizationProfile
    : 'universal';
  const questions = validateQuestionsList(Array.isArray(payload.questions) ? payload.questions : [], supportedLanguages, false);
  const actorId = actorUser?.id && UUID_REGEX.test(String(actorUser.id)) ? String(actorUser.id) : null;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const branchUuid = await resolveBranchUuid(client);
    let code = sanitizeCodeSlug(payload.code, title.en || Object.values(title)[0]);

    // Ensure unique branch code
    const { rows: existingCode } = await client.query(
      `SELECT id FROM feedback_questionnaires WHERE scope = 'branch' AND LOWER(code) = LOWER($1) AND is_deleted = FALSE LIMIT 1`,
      [code]
    );
    if (existingCode[0]) {
      code = `${code}-${crypto.randomBytes(2).toString('hex')}`;
    }

    if (payload.isDefault === true) {
      await client.query(
        `UPDATE feedback_questionnaires SET is_default = FALSE WHERE scope = 'branch' AND is_default = TRUE`
      );
    }

    const { rows: qRows } = await client.query(
      `INSERT INTO feedback_questionnaires (
        scope, owner_branch_id, code, allow_branch_customization, is_mandatory,
        is_default, is_active, organization_profile, default_language, supported_languages,
        title, description, channels, target_department_ids, target_service_ids,
        created_by, updated_by
      ) VALUES (
        'branch', $1, $2, TRUE, FALSE,
        $3, $4, $5, $6, $7::text[],
        $8::jsonb, $9::jsonb, $10::text[], $11::uuid[], $12::uuid[],
        $13, $13
      ) RETURNING *`,
      [
        branchUuid === '00000000-0000-0000-0000-000000000000' ? null : branchUuid,
        code,
        Boolean(payload.isDefault),
        payload.isActive !== false,
        organizationProfile,
        defaultLanguage,
        supportedLanguages,
        JSON.stringify(title),
        JSON.stringify(description),
        channels,
        targetDepartmentIds,
        targetServiceIds,
        actorId
      ]
    );
    const questionnaire = qRows[0];

    const { rows: vRows } = await client.query(
      `INSERT INTO feedback_questionnaire_versions (
        questionnaire_id, version_number, status, title, welcome_text, thank_you_text, submission_rules, schema_snapshot
      ) VALUES ($1, 1, 'draft', $2::jsonb, $3::jsonb, $4::jsonb, $5::jsonb, '{}'::jsonb)
      RETURNING *`,
      [
        questionnaire.id,
        JSON.stringify(title),
        JSON.stringify(welcomeText),
        JSON.stringify(thankYouText),
        JSON.stringify(submissionRules)
      ]
    );
    const version = vRows[0];

    for (const q of questions) {
      await client.query(
        `INSERT INTO feedback_questions (
          version_id, question_key, question_type, display_order,
          is_required, is_enabled, is_locked, is_primary_score, is_complaint_trigger,
          label, help_text, config
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11::jsonb, $12::jsonb)`,
        [
          version.id, q.questionKey, q.questionType, q.displayOrder,
          q.isRequired, q.isEnabled, false, q.isPrimaryScore, q.isComplaintTrigger,
          JSON.stringify(q.label), JSON.stringify(q.helpText), JSON.stringify(q.config)
        ]
      );
    }

    await client.query('COMMIT');

    if (payload.publishImmediately === true && questions.filter((q) => q.isEnabled).length > 0) {
      return await publishQuestionnaire(questionnaire.id, actorUser, pool);
    }

    return await getQuestionnaireDetail(questionnaire.id, pool);
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Fork a permitted Head Office global template into a branch-owned questionnaire
 * without modifying the original global template or its versions.
 */
async function forkGlobalTemplate(templateId, overrides = {}, actorUser = null, poolOverride = null) {
  if (!UUID_REGEX.test(String(templateId || ''))) {
    throw createFeedbackError('INVALID_ID', 'Invalid global template ID.', 400);
  }
  const pool = getPool(poolOverride);
  const source = await getQuestionnaireDetail(templateId, pool);

  if (source.scope !== 'global') {
    throw createFeedbackError('NOT_GLOBAL_TEMPLATE', 'Only global Head Office templates can be forked with this operation.', 400);
  }
  if (!source.allowBranchCustomization) {
    throw createFeedbackError('CUSTOMIZATION_NOT_PERMITTED', 'Head Office has locked this global template against branch customization.', 403);
  }

  const sourceVersion = source.activeVersion || source.versions[0];
  if (!sourceVersion) {
    throw createFeedbackError('NO_TEMPLATE_VERSION', 'Global template has no version available to customize.', 400);
  }

  const actorId = actorUser?.id && UUID_REGEX.test(String(actorUser.id)) ? String(actorUser.id) : null;
  const customTitle = overrides.title && Object.keys(normalizeLocaleMap(overrides.title, 200)).length > 0
    ? normalizeLocaleMap(overrides.title, 200)
    : {
        ...source.title,
        en: `${source.title.en || source.code} (Branch Customized)`
      };

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const branchUuid = await resolveBranchUuid(client);
    let code = sanitizeCodeSlug(overrides.code || `${source.code}-branch`, customTitle.en);
    const { rows: clash } = await client.query(
      `SELECT id FROM feedback_questionnaires WHERE scope = 'branch' AND LOWER(code) = LOWER($1) AND is_deleted = FALSE LIMIT 1`,
      [code]
    );
    if (clash[0]) {
      code = `${code}-${crypto.randomBytes(2).toString('hex')}`;
    }

    const { rows: qRows } = await client.query(
      `INSERT INTO feedback_questionnaires (
        scope, owner_branch_id, code, parent_template_id, parent_version_id,
        allow_branch_customization, is_mandatory, is_default, is_active,
        organization_profile, default_language, supported_languages,
        title, description, channels, target_department_ids, target_service_ids,
        created_by, updated_by
      ) VALUES (
        'branch', $1, $2, $3, $4,
        TRUE, $5, $6, TRUE,
        $7, $8, $9::text[],
        $10::jsonb, $11::jsonb, $12::text[], $13::uuid[], $14::uuid[],
        $15, $15
      ) RETURNING *`,
      [
        branchUuid === '00000000-0000-0000-0000-000000000000' ? null : branchUuid,
        code,
        source.id,
        sourceVersion.id,
        Boolean(source.isMandatory),
        Boolean(overrides.isDefault),
        source.organizationProfile,
        source.defaultLanguage,
        source.supportedLanguages,
        JSON.stringify(customTitle),
        JSON.stringify(source.description || {}),
        sanitizeChannels(overrides.channels || source.channels),
        sanitizeUuidArray(overrides.targetDepartmentIds || source.targetDepartmentIds),
        sanitizeUuidArray(overrides.targetServiceIds || source.targetServiceIds),
        actorId
      ]
    );
    const forked = qRows[0];

    const { rows: vRows } = await client.query(
      `INSERT INTO feedback_questionnaire_versions (
        questionnaire_id, version_number, status, title, welcome_text, thank_you_text, submission_rules, schema_snapshot
      ) VALUES ($1, 1, 'draft', $2::jsonb, $3::jsonb, $4::jsonb, $5::jsonb, '{}'::jsonb)
      RETURNING *`,
      [
        forked.id,
        JSON.stringify(customTitle),
        JSON.stringify(sourceVersion.welcomeText || {}),
        JSON.stringify(sourceVersion.thankYouText || {}),
        JSON.stringify(sourceVersion.submissionRules || DEFAULT_SUBMISSION_RULES)
      ]
    );
    const draftVersion = vRows[0];

    for (const q of sourceVersion.questions || []) {
      await client.query(
        `INSERT INTO feedback_questions (
          version_id, question_key, question_type, display_order,
          is_required, is_enabled, is_locked, is_primary_score, is_complaint_trigger,
          label, help_text, config
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11::jsonb, $12::jsonb)`,
        [
          draftVersion.id,
          q.questionKey,
          q.questionType,
          q.displayOrder,
          q.isRequired,
          q.isEnabled,
          Boolean(q.isLocked || source.isMandatory),
          q.isPrimaryScore,
          q.isComplaintTrigger,
          JSON.stringify(q.label || {}),
          JSON.stringify(q.helpText || {}),
          JSON.stringify(q.config || {})
        ]
      );
    }

    await client.query('COMMIT');
    return await getQuestionnaireDetail(forked.id, pool);
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Update (or auto-create) the draft version of a branch-owned questionnaire.
 * Strictly forbids mutating Head Office global templates (`scope = 'global'`).
 */
async function saveQuestionnaireDraft(questionnaireId, payload = {}, actorUser = null, poolOverride = null) {
  if (!UUID_REGEX.test(String(questionnaireId || ''))) {
    throw createFeedbackError('INVALID_ID', 'Invalid questionnaire ID.', 400);
  }
  const pool = getPool(poolOverride);
  const actorId = actorUser?.id && UUID_REGEX.test(String(actorUser.id)) ? String(actorUser.id) : null;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const { rows: qRows } = await client.query(
      `SELECT * FROM feedback_questionnaires WHERE id = $1 AND is_deleted = FALSE FOR UPDATE`,
      [questionnaireId]
    );
    const questionnaire = qRows[0];
    if (!questionnaire) {
      throw createFeedbackError('NOT_FOUND', 'Questionnaire not found.', 404);
    }
    if (questionnaire.scope === 'global') {
      throw createFeedbackError(
        'GLOBAL_TEMPLATE_IMMUTABLE',
        'Global Head Office templates cannot be modified directly. Fork the template to create a branch customization.',
        403
      );
    }

    const supportedLanguages = payload.supportedLanguages !== undefined
      ? normalizeSupportedLanguages(payload.supportedLanguages)
      : (Array.isArray(questionnaire.supported_languages) ? questionnaire.supported_languages : ['en', 'ur']);

    const defaultLanguage = payload.defaultLanguage !== undefined
      ? (supportedLanguages.includes(String(payload.defaultLanguage).toLowerCase()) ? String(payload.defaultLanguage).toLowerCase() : supportedLanguages[0])
      : questionnaire.default_language;

    const title = payload.title !== undefined ? normalizeLocaleMap(payload.title, 200) : (questionnaire.title || {});
    const description = payload.description !== undefined ? normalizeLocaleMap(payload.description, 400) : (questionnaire.description || {});
    const channels = payload.channels !== undefined ? sanitizeChannels(payload.channels) : questionnaire.channels;
    const targetDepartmentIds = payload.targetDepartmentIds !== undefined ? sanitizeUuidArray(payload.targetDepartmentIds) : questionnaire.target_department_ids;
    const targetServiceIds = payload.targetServiceIds !== undefined ? sanitizeUuidArray(payload.targetServiceIds) : questionnaire.target_service_ids;
    const organizationProfile = payload.organizationProfile && ['hospital', 'government', 'banking', 'universal'].includes(payload.organizationProfile)
      ? payload.organizationProfile
      : questionnaire.organization_profile;

    if (payload.isDefault === true) {
      await client.query(
        `UPDATE feedback_questionnaires SET is_default = FALSE WHERE scope = 'branch' AND id <> $1 AND is_default = TRUE`,
        [questionnaireId]
      );
    }

    await client.query(
      `UPDATE feedback_questionnaires
       SET title = $1::jsonb,
           description = $2::jsonb,
           supported_languages = $3::text[],
           default_language = $4,
           channels = $5::text[],
           target_department_ids = $6::uuid[],
           target_service_ids = $7::uuid[],
           organization_profile = $8,
           is_default = COALESCE($9, is_default),
           is_active = COALESCE($10, is_active),
           updated_by = $11,
           updated_at = NOW()
       WHERE id = $12`,
      [
        JSON.stringify(title),
        JSON.stringify(description),
        supportedLanguages,
        defaultLanguage,
        channels,
        targetDepartmentIds,
        targetServiceIds,
        organizationProfile,
        payload.isDefault !== undefined ? Boolean(payload.isDefault) : null,
        payload.isActive !== undefined ? Boolean(payload.isActive) : null,
        actorId,
        questionnaireId
      ]
    );

    // Find existing draft or clone latest published version into a new draft
    let { rows: draftRows } = await client.query(
      `SELECT * FROM feedback_questionnaire_versions
       WHERE questionnaire_id = $1 AND status = 'draft'
       FOR UPDATE`,
      [questionnaireId]
    );

    let draftVersion = draftRows[0] || null;
    let lockedQuestionKeys = new Set();

    if (!draftVersion) {
      const { rows: maxRows } = await client.query(
        `SELECT COALESCE(MAX(version_number), 0)::int AS max_ver FROM feedback_questionnaire_versions WHERE questionnaire_id = $1`,
        [questionnaireId]
      );
      const nextVersionNum = (maxRows[0]?.max_ver || 0) + 1;

      // Inherit welcome/thankYou/rules/locked keys from active version if present
      let prevVersion = null;
      if (questionnaire.active_version_id) {
        const { rows: pvRows } = await client.query(
          `SELECT * FROM feedback_questionnaire_versions WHERE id = $1`,
          [questionnaire.active_version_id]
        );
        prevVersion = pvRows[0] || null;
        const { rows: prevQs } = await client.query(
          `SELECT question_key FROM feedback_questions WHERE version_id = $1 AND is_locked = TRUE`,
          [questionnaire.active_version_id]
        );
        prevQs.forEach((r) => lockedQuestionKeys.add(String(r.question_key).toLowerCase()));
      }

      const { rows: newDraftRows } = await client.query(
        `INSERT INTO feedback_questionnaire_versions (
          questionnaire_id, version_number, status, title, welcome_text, thank_you_text, submission_rules, schema_snapshot
        ) VALUES ($1, $2, 'draft', $3::jsonb, $4::jsonb, $5::jsonb, $6::jsonb, '{}'::jsonb)
        RETURNING *`,
        [
          questionnaireId,
          nextVersionNum,
          JSON.stringify(title),
          JSON.stringify(payload.welcomeText !== undefined ? normalizeLocaleMap(payload.welcomeText, 300) : (prevVersion?.welcome_text || {})),
          JSON.stringify(payload.thankYouText !== undefined ? normalizeLocaleMap(payload.thankYouText, 300) : (prevVersion?.thank_you_text || {})),
          JSON.stringify(payload.submissionRules !== undefined ? normalizeSubmissionRules(payload.submissionRules) : (prevVersion?.submission_rules || DEFAULT_SUBMISSION_RULES))
        ]
      );
      draftVersion = newDraftRows[0];

      // If caller did not pass questions, copy existing active version's questions into the new draft
      if (payload.questions === undefined && prevVersion) {
        await client.query(
          `INSERT INTO feedback_questions (
            version_id, question_key, question_type, display_order,
            is_required, is_enabled, is_locked, is_primary_score, is_complaint_trigger,
            label, help_text, config
          )
          SELECT $1, question_key, question_type, display_order,
                 is_required, is_enabled, is_locked, is_primary_score, is_complaint_trigger,
                 label, help_text, config
          FROM feedback_questions
          WHERE version_id = $2
          ORDER BY display_order ASC`,
          [draftVersion.id, prevVersion.id]
        );
      }
    } else {
      const { rows: curLocked } = await client.query(
        `SELECT question_key FROM feedback_questions WHERE version_id = $1 AND is_locked = TRUE`,
        [draftVersion.id]
      );
      curLocked.forEach((r) => lockedQuestionKeys.add(String(r.question_key).toLowerCase()));

      await client.query(
        `UPDATE feedback_questionnaire_versions
         SET title = $1::jsonb,
             welcome_text = COALESCE($2::jsonb, welcome_text),
             thank_you_text = COALESCE($3::jsonb, thank_you_text),
             submission_rules = COALESCE($4::jsonb, submission_rules),
             updated_at = NOW()
         WHERE id = $5`,
        [
          JSON.stringify(title),
          payload.welcomeText !== undefined ? JSON.stringify(normalizeLocaleMap(payload.welcomeText, 300)) : null,
          payload.thankYouText !== undefined ? JSON.stringify(normalizeLocaleMap(payload.thankYouText, 300)) : null,
          payload.submissionRules !== undefined ? JSON.stringify(normalizeSubmissionRules(payload.submissionRules)) : null,
          draftVersion.id
        ]
      );
    }

    if (Array.isArray(payload.questions)) {
      const validatedQs = validateQuestionsList(payload.questions, supportedLanguages, false);
      // Enforce mandatory locked Head Office questions cannot be deleted or disabled on forked mandatory templates
      if (lockedQuestionKeys.size > 0) {
        const incomingMap = new Map(validatedQs.map((q) => [q.questionKey, q]));
        for (const lockedKey of lockedQuestionKeys) {
          const found = incomingMap.get(lockedKey);
          if (!found || !found.isEnabled) {
            throw createFeedbackError(
              'LOCKED_GLOBAL_QUESTION',
              `Mandatory Head Office question "${lockedKey}" cannot be removed or disabled.`,
              403
            );
          }
          found.isLocked = true;
        }
      }

      await client.query(`DELETE FROM feedback_questions WHERE version_id = $1`, [draftVersion.id]);
      for (const q of validatedQs) {
        await client.query(
          `INSERT INTO feedback_questions (
            version_id, question_key, question_type, display_order,
            is_required, is_enabled, is_locked, is_primary_score, is_complaint_trigger,
            label, help_text, config
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11::jsonb, $12::jsonb)`,
          [
            draftVersion.id, q.questionKey, q.questionType, q.displayOrder,
            q.isRequired, q.isEnabled, q.isLocked, q.isPrimaryScore, q.isComplaintTrigger,
            JSON.stringify(q.label), JSON.stringify(q.helpText), JSON.stringify(q.config)
          ]
        );
      }
    }

    await client.query('COMMIT');
    return await getQuestionnaireDetail(questionnaireId, pool);
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Publish the active draft version of a branch questionnaire.
 * Freezes an immutable schema snapshot + SHA-256 checksum, archives the prior published version,
 * and enqueues `feedback_questionnaire` to `sync_outbox` for Head Office reporting sync.
 */
async function publishQuestionnaire(questionnaireId, actorUser = null, poolOverride = null) {
  if (!UUID_REGEX.test(String(questionnaireId || ''))) {
    throw createFeedbackError('INVALID_ID', 'Invalid questionnaire ID.', 400);
  }
  const pool = getPool(poolOverride);
  const actorId = actorUser?.id && UUID_REGEX.test(String(actorUser.id)) ? String(actorUser.id) : null;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const { rows: qRows } = await client.query(
      `SELECT * FROM feedback_questionnaires WHERE id = $1 AND is_deleted = FALSE FOR UPDATE`,
      [questionnaireId]
    );
    const questionnaire = qRows[0];
    if (!questionnaire) {
      throw createFeedbackError('NOT_FOUND', 'Questionnaire not found.', 404);
    }
    if (questionnaire.scope === 'global') {
      throw createFeedbackError('GLOBAL_TEMPLATE_IMMUTABLE', 'Only Head Office can publish global templates.', 403);
    }

    const { rows: draftRows } = await client.query(
      `SELECT * FROM feedback_questionnaire_versions
       WHERE questionnaire_id = $1 AND status = 'draft'
       FOR UPDATE`,
      [questionnaireId]
    );
    const draft = draftRows[0];
    if (!draft) {
      throw createFeedbackError('NO_DRAFT_TO_PUBLISH', 'No draft version exists to publish. Edit the questionnaire first.', 400);
    }

    const { rows: qItems } = await client.query(
      `SELECT * FROM feedback_questions WHERE version_id = $1 ORDER BY display_order ASC`,
      [draft.id]
    );
    const supportedLanguages = Array.isArray(questionnaire.supported_languages) ? questionnaire.supported_languages : ['en', 'ur'];
    // Strict publish validation
    validateQuestionsList(qItems.map(formatQuestionRow), supportedLanguages, true);

    const snapshot = {
      questionnaireId: questionnaire.id,
      versionId: draft.id,
      versionNumber: draft.version_number,
      title: draft.title || questionnaire.title || {},
      welcomeText: draft.welcome_text || {},
      thankYouText: draft.thank_you_text || {},
      submissionRules: normalizeSubmissionRules(draft.submission_rules || {}),
      supportedLanguages,
      defaultLanguage: questionnaire.default_language || 'en',
      questions: qItems.map(formatQuestionRow)
    };
    const checksum = computeSchemaChecksum(snapshot);

    // Archive prior published version (allowed by DB trigger)
    await client.query(
      `UPDATE feedback_questionnaire_versions
       SET status = 'archived', updated_at = NOW()
       WHERE questionnaire_id = $1 AND status = 'published'`,
      [questionnaireId]
    );

    const { rows: pubRows } = await client.query(
      `UPDATE feedback_questionnaire_versions
       SET status = 'published',
           schema_snapshot = $1::jsonb,
           schema_checksum = $2,
           published_at = NOW(),
           published_by = $3,
           updated_at = NOW()
       WHERE id = $4
       RETURNING *`,
      [JSON.stringify(snapshot), checksum, actorId, draft.id]
    );

    await client.query(
      `UPDATE feedback_questionnaires
       SET active_version_id = $1,
           updated_by = $2,
           updated_at = NOW()
       WHERE id = $3`,
      [draft.id, actorId, questionnaireId]
    );

    // Enqueue single atomic outbox event so Head Office Portal has exact branch questionnaire metadata/versions
    await enqueueAtomicOutboxEvent(client, 'feedback_questionnaire', questionnaire.id, 'PUBLISH', {
      questionnaire: {
        id: questionnaire.id,
        scope: questionnaire.scope,
        code: questionnaire.code,
        parent_template_id: questionnaire.parent_template_id,
        parent_version_id: questionnaire.parent_version_id,
        is_default: questionnaire.is_default,
        is_active: questionnaire.is_active,
        organization_profile: questionnaire.organization_profile,
        default_language: questionnaire.default_language,
        supported_languages: questionnaire.supported_languages,
        title: questionnaire.title,
        description: questionnaire.description,
        channels: questionnaire.channels,
        target_department_ids: questionnaire.target_department_ids,
        target_service_ids: questionnaire.target_service_ids
      },
      version: {
        id: pubRows[0].id,
        version_number: pubRows[0].version_number,
        status: 'published',
        title: pubRows[0].title,
        welcome_text: pubRows[0].welcome_text,
        thank_you_text: pubRows[0].thank_you_text,
        submission_rules: pubRows[0].submission_rules,
        schema_snapshot: snapshot,
        schema_checksum: checksum,
        published_at: pubRows[0].published_at
      },
      questions: snapshot.questions
    });

    await client.query('COMMIT');
    return await getQuestionnaireDetail(questionnaireId, pool);
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function updateQuestionnaireStatus(questionnaireId, { isActive, isDefault, isDeleted } = {}, actorUser = null, poolOverride = null) {
  if (!UUID_REGEX.test(String(questionnaireId || ''))) {
    throw createFeedbackError('INVALID_ID', 'Invalid questionnaire ID.', 400);
  }
  const pool = getPool(poolOverride);
  const actorId = actorUser?.id && UUID_REGEX.test(String(actorUser.id)) ? String(actorUser.id) : null;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      `SELECT * FROM feedback_questionnaires WHERE id = $1 FOR UPDATE`,
      [questionnaireId]
    );
    const q = rows[0];
    if (!q || q.is_deleted) {
      throw createFeedbackError('NOT_FOUND', 'Questionnaire not found.', 404);
    }
    if (q.scope === 'global' && isDeleted === true) {
      throw createFeedbackError('GLOBAL_TEMPLATE_IMMUTABLE', 'Global Head Office templates cannot be deleted by branch administrators.', 403);
    }
    if (q.is_mandatory && (isActive === false || isDeleted === true)) {
      throw createFeedbackError('MANDATORY_TEMPLATE', 'Mandatory questionnaires cannot be disabled or deleted.', 403);
    }

    if (isDefault === true) {
      await client.query(
        `UPDATE feedback_questionnaires SET is_default = FALSE WHERE id <> $1 AND is_default = TRUE AND scope = $2`,
        [questionnaireId, q.scope]
      );
    }

    await client.query(
      `UPDATE feedback_questionnaires
       SET is_active = COALESCE($1, is_active),
           is_default = COALESCE($2, is_default),
           is_deleted = COALESCE($3, is_deleted),
           updated_by = $4,
           updated_at = NOW()
       WHERE id = $5`,
      [
        isActive !== undefined ? Boolean(isActive) : null,
        isDefault !== undefined ? Boolean(isDefault) : null,
        isDeleted !== undefined ? Boolean(isDeleted) : null,
        actorId,
        questionnaireId
      ]
    );

    await client.query('COMMIT');
    if (isDeleted === true) {
      return { id: questionnaireId, deleted: true };
    }
    return await getQuestionnaireDetail(questionnaireId, pool);
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

// ============================================================================
// 2. TARGETING RESOLUTION & KIOSK TICKET LOOKUP (ZERO PII)
// ============================================================================

/**
 * Resolve the highest-priority published questionnaire for a given context:
 * Priority: Explicit ID > Service match > Department match > Branch Default > Global Default > Any active published.
 */
async function resolveActiveQuestionnaire({ questionnaireId = null, departmentId = null, serviceId = null, channel = 'dispenser' } = {}, poolOverride = null) {
  const pool = getPool(poolOverride);
  const safeChannel = channel === 'qr' ? 'qr' : 'dispenser';

  if (questionnaireId && UUID_REGEX.test(String(questionnaireId))) {
    const detail = await getQuestionnaireDetail(questionnaireId, pool).catch(() => null);
    if (detail && detail.isActive && detail.activeVersion) {
      return detail;
    }
  }

  const { rows } = await pool.query(
    `SELECT q.id, q.scope, q.is_default, q.target_department_ids, q.target_service_ids, q.channels
     FROM feedback_questionnaires q
     INNER JOIN feedback_questionnaire_versions v ON v.id = q.active_version_id AND v.status = 'published'
     WHERE q.is_deleted = FALSE
       AND q.is_active = TRUE
       AND ($1 = ANY(q.channels))`,
    [safeChannel]
  );

  if (rows.length === 0) {
    return null;
  }

  const scoreCandidate = (row) => {
    let score = 0;
    const svcIds = Array.isArray(row.target_service_ids) ? row.target_service_ids : [];
    const deptIds = Array.isArray(row.target_department_ids) ? row.target_department_ids : [];

    if (serviceId && svcIds.includes(serviceId)) score += 1000;
    else if (svcIds.length > 0 && serviceId) score -= 500;

    if (departmentId && deptIds.includes(departmentId)) score += 500;
    else if (deptIds.length > 0 && !departmentId) score -= 200;
    else if (deptIds.length > 0 && departmentId && !deptIds.includes(departmentId)) score -= 500;

    if (row.scope === 'branch') score += 50; // Branch customization overrides global template
    if (row.is_default) score += 25;
    return score;
  };

  rows.sort((a, b) => scoreCandidate(b) - scoreCandidate(a));
  return await getQuestionnaireDetail(rows[0].id, pool);
}

/**
 * Verify a ticket on the local touchscreen feedback dispenser via QR token OR today's ticket number.
 * SECURITY: Never returns patient_name, patient_phone, patient_id, or any applicant PII.
 */
async function verifyTicketForKiosk({ qrToken = null, ticketNumber = null, dispenserId = null } = {}, poolOverride = null) {
  const pool = getPool(poolOverride);
  let ticket = null;

  if (qrToken && typeof qrToken === 'string' && qrToken.trim().length >= 12) {
    const tokenHash = crypto.createHash('sha256').update(qrToken.trim()).digest('hex');
    const { rows } = await pool.query(
      `SELECT t.id, t.ticket_number, t.department_id, t.status, t.generated_at, t.completed_at, t.qr_token_revoked_at,
              d.name AS department_name, d.code AS department_code
       FROM tickets t
       LEFT JOIN departments d ON d.id = t.department_id
       WHERE t.qr_token_hash = $1
       LIMIT 1`,
      [tokenHash]
    );
    ticket = rows[0] || null;
    if (ticket && ticket.qr_token_revoked_at) {
      throw createFeedbackError('TICKET_TOKEN_REVOKED', 'This ticket QR code is no longer active.', 410);
    }
  } else if (ticketNumber && typeof ticketNumber === 'string' && ticketNumber.trim().length >= 1) {
    const normalizedNum = ticketNumber.trim().toUpperCase().slice(0, 30);
    const { rows } = await pool.query(
      `SELECT t.id, t.ticket_number, t.department_id, t.status, t.generated_at, t.completed_at, t.qr_token_revoked_at,
              d.name AS department_name, d.code AS department_code
       FROM tickets t
       LEFT JOIN departments d ON d.id = t.department_id
       WHERE UPPER(t.ticket_number) = $1
         AND t.generated_at >= NOW() - INTERVAL '48 hours'
       ORDER BY t.generated_at DESC
       LIMIT 1`,
      [normalizedNum]
    );
    ticket = rows[0] || null;
  } else {
    throw createFeedbackError('TICKET_IDENTIFIER_REQUIRED', 'Please scan a ticket QR code or enter a ticket number.', 400);
  }

  if (!ticket) {
    throw createFeedbackError('TICKET_NOT_FOUND', 'Ticket not found or outside the valid feedback window.', 404);
  }

  // Resolve questionnaire for this ticket's department
  let explicitQId = null;
  if (dispenserId && UUID_REGEX.test(String(dispenserId))) {
    const { rows: dRows } = await pool.query(`SELECT feedback_settings FROM dispensers WHERE id = $1`, [dispenserId]);
    explicitQId = dRows[0]?.feedback_settings?.questionnaireId || null;
  }

  const questionnaire = await resolveActiveQuestionnaire({
    questionnaireId: explicitQId,
    departmentId: ticket.department_id,
    channel: 'dispenser'
  }, pool);

  const rules = normalizeSubmissionRules(questionnaire?.activeVersion?.submissionRules || {});

  // Check link window expiry
  const ageHours = (Date.now() - new Date(ticket.generated_at).getTime()) / (1000 * 60 * 60);
  if (ageHours > rules.ticketLinkWindowHours) {
    throw createFeedbackError('TICKET_TOKEN_EXPIRED', 'The feedback submission window for this ticket has expired.', 410);
  }

  if (rules.requireCompletedTicket && ticket.status !== 'completed') {
    throw createFeedbackError('TICKET_NOT_COMPLETED', 'Feedback can be submitted once your service is completed.', 400);
  }

  let alreadySubmitted = false;
  if (questionnaire) {
    const { rows: existingSub } = await pool.query(
      `SELECT id FROM feedback_submissions
       WHERE ticket_id = $1 AND questionnaire_id = $2
       LIMIT 1`,
      [ticket.id, questionnaire.id]
    );
    alreadySubmitted = existingSub.length > 0;
  }

  return {
    valid: true,
    ticket: {
      id: ticket.id,
      ticketNumber: ticket.ticket_number,
      departmentId: ticket.department_id,
      departmentName: ticket.department_name || 'Department',
      status: ticket.status,
      generatedAt: ticket.generated_at
    },
    alreadySubmitted,
    allowMultiplePerTicket: rules.allowMultiplePerTicket,
    questionnaire
  };
}

// ============================================================================
// 3. UNIFIED TRANSACTIONAL FEEDBACK SUBMISSION
// ============================================================================

async function submitFeedbackSubmission(payload = {}, poolOverride = null) {
  const pool = getPool(poolOverride);

  const channel = payload.channel === 'qr' ? 'qr' : 'dispenser';
  const language = String(payload.language || 'en').trim().toLowerCase().slice(0, 10) || 'en';
  const idempotencyKey = (typeof payload.idempotencyKey === 'string' && UUID_REGEX.test(payload.idempotencyKey.trim()))
    ? payload.idempotencyKey.trim()
    : crypto.randomUUID();
  const dispenserId = payload.dispenserId && UUID_REGEX.test(String(payload.dispenserId)) ? String(payload.dispenserId) : null;
  let departmentId = payload.departmentId && UUID_REGEX.test(String(payload.departmentId)) ? String(payload.departmentId) : null;
  const serviceId = payload.serviceId && UUID_REGEX.test(String(payload.serviceId)) ? String(payload.serviceId) : null;
  let ticketId = payload.ticketId && UUID_REGEX.test(String(payload.ticketId)) ? String(payload.ticketId) : null;
  const rawTicketIdProvided = payload.ticketId !== undefined && payload.ticketId !== null && String(payload.ticketId).trim() !== '';
  const rawTicketNumberProvided = typeof payload.ticketNumber === 'string' && payload.ticketNumber.trim().length > 0;
  let ticketNumberSnapshot = null;

  if (rawTicketIdProvided && !ticketId) {
    throw createFeedbackError('INVALID_TICKET_ID', 'Invalid ticket identifier format.', 400);
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // 1. Idempotency short-circuit
    const { rows: existingIdemp } = await client.query(
      `SELECT * FROM feedback_submissions WHERE idempotency_key = $1 LIMIT 1`,
      [idempotencyKey]
    );
    if (existingIdemp[0]) {
      await client.query('COMMIT');
      return {
        replayed: true,
        submissionId: existingIdemp[0].id,
        idempotencyKey,
        overallScore: existingIdemp[0].overall_score !== null ? Number(existingIdemp[0].overall_score) : null,
        ratingEquivalent: existingIdemp[0].rating_equivalent !== null ? Number(existingIdemp[0].rating_equivalent) : null,
        isComplaint: Boolean(existingIdemp[0].is_complaint)
      };
    }

    // 2. Authoritatively resolve & validate ticket if qrToken, ticketId, or ticketNumber supplied.
    //    Never persist unverified caller-supplied ticket numbers as verified ticket references.
    let ticketRow = null;
    if (payload.qrToken && typeof payload.qrToken === 'string' && payload.qrToken.trim().length >= 12) {
      const tokenHash = crypto.createHash('sha256').update(payload.qrToken.trim()).digest('hex');
      const { rows: tRows } = await client.query(
        `SELECT id, ticket_number, department_id, status, generated_at, qr_token_revoked_at
         FROM tickets WHERE qr_token_hash = $1 LIMIT 1`,
        [tokenHash]
      );
      ticketRow = tRows[0] || null;
      if (!ticketRow) {
        throw createFeedbackError('TICKET_NOT_FOUND', 'Ticket QR token is invalid.', 404);
      }
      if (ticketRow.qr_token_revoked_at) {
        throw createFeedbackError('TICKET_TOKEN_REVOKED', 'Ticket QR token has been revoked.', 410);
      }
    } else if (ticketId) {
      const { rows: tRows } = await client.query(
        `SELECT id, ticket_number, department_id, status, generated_at, qr_token_revoked_at
         FROM tickets WHERE id = $1 LIMIT 1`,
        [ticketId]
      );
      ticketRow = tRows[0] || null;
      if (!ticketRow) {
        throw createFeedbackError('TICKET_NOT_FOUND', 'Ticket not found in local branch records.', 404);
      }
    } else if (rawTicketNumberProvided) {
      const normalizedNum = String(payload.ticketNumber).trim().toUpperCase().slice(0, 30);
      const { rows: tRows } = await client.query(
        `SELECT id, ticket_number, department_id, status, generated_at, qr_token_revoked_at
         FROM tickets
         WHERE UPPER(ticket_number) = $1
           AND generated_at >= NOW() - INTERVAL '48 hours'
         ORDER BY generated_at DESC
         LIMIT 1`,
        [normalizedNum]
      );
      ticketRow = tRows[0] || null;
      if (!ticketRow) {
        throw createFeedbackError('TICKET_NOT_FOUND', 'Ticket not found or outside the valid feedback window.', 404);
      }
    }

    if (ticketRow) {
      ticketId = ticketRow.id;
      ticketNumberSnapshot = ticketRow.ticket_number;
      if (!departmentId) departmentId = ticketRow.department_id;
    }

    // 3. Load exact published questionnaire version
    let versionRow = null;
    if (payload.questionnaireVersionId && UUID_REGEX.test(String(payload.questionnaireVersionId))) {
      const { rows: vRows } = await client.query(
        `SELECT * FROM feedback_questionnaire_versions WHERE id = $1 AND status = 'published' LIMIT 1`,
        [payload.questionnaireVersionId]
      );
      versionRow = vRows[0] || null;
    } else {
      const resolved = await resolveActiveQuestionnaire({
        questionnaireId: payload.questionnaireId || null,
        departmentId,
        serviceId,
        channel
      }, pool);
      if (resolved?.activeVersion) {
        const { rows: vRows } = await client.query(
          `SELECT * FROM feedback_questionnaire_versions WHERE id = $1 AND status = 'published' LIMIT 1`,
          [resolved.activeVersion.id]
        );
        versionRow = vRows[0] || null;
      }
    }

    if (!versionRow) {
      throw createFeedbackError('QUESTIONNAIRE_NOT_FOUND', 'No active published feedback questionnaire found.', 404);
    }

    const { rows: qItems } = await client.query(
      `SELECT * FROM feedback_questions WHERE version_id = $1 ORDER BY display_order ASC`,
      [versionRow.id]
    );
    const formattedVersion = formatVersionRow(versionRow, qItems.map(formatQuestionRow));
    const rules = formattedVersion.submissionRules;

    // 4. Enforce submission rules
    const isAnonymous = !ticketId;
    if (isAnonymous && !rules.allowAnonymous) {
      throw createFeedbackError('TICKET_REQUIRED', 'Anonymous feedback is disabled for this questionnaire; please link a ticket.', 400);
    }
    if (isAnonymous && rules.requireTicketLink) {
      throw createFeedbackError('TICKET_REQUIRED', 'A valid ticket is required to submit this questionnaire.', 400);
    }
    if (ticketRow) {
      const ageHours = (Date.now() - new Date(ticketRow.generated_at).getTime()) / (1000 * 60 * 60);
      if (ageHours > rules.ticketLinkWindowHours) {
        throw createFeedbackError('TICKET_TOKEN_EXPIRED', 'The feedback submission window for this ticket has expired.', 410);
      }
      if (rules.requireCompletedTicket && ticketRow.status !== 'completed') {
        throw createFeedbackError('TICKET_NOT_COMPLETED', 'Feedback can only be submitted after your ticket is completed.', 400);
      }
      if (!rules.allowMultiplePerTicket) {
        // Advisory lock on ticket + questionnaire to prevent concurrent duplicate submissions
        await client.query(`SELECT pg_advisory_xact_lock(hashtext('fb_ticket_' || $1 || '_' || $2))`, [ticketId, versionRow.questionnaire_id]);
        const { rows: dupRows } = await client.query(
          `SELECT id FROM feedback_submissions WHERE ticket_id = $1 AND questionnaire_id = $2 LIMIT 1`,
          [ticketId, versionRow.questionnaire_id]
        );
        if (dupRows[0]) {
          throw createFeedbackError('TICKET_ALREADY_SUBMITTED', 'Feedback has already been submitted for this ticket.', 409);
        }
      }
    }

    // 5. Validate & score all answers canonically
    const scored = validateAndScoreSubmission(formattedVersion, payload.answers);

    // 6. Snapshot department & service names
    let deptNameSnapshot = null;
    if (departmentId) {
      const { rows: dRows } = await client.query(`SELECT name FROM departments WHERE id = $1 LIMIT 1`, [departmentId]);
      deptNameSnapshot = dRows[0]?.name || null;
    }
    let serviceNameSnapshot = null;
    if (serviceId) {
      const { rows: sRows } = await client.query(`SELECT name, department_id FROM services WHERE id = $1 LIMIT 1`, [serviceId]);
      if (sRows[0]) {
        serviceNameSnapshot = sRows[0].name;
        if (!departmentId) {
          departmentId = sRows[0].department_id;
          const { rows: dRows } = await client.query(`SELECT name FROM departments WHERE id = $1 LIMIT 1`, [departmentId]);
          deptNameSnapshot = dRows[0]?.name || null;
        }
      }
    }

    const branchUuid = await resolveBranchUuid(client);
    const submittedAt = payload.submittedAt ? new Date(payload.submittedAt).toISOString() : new Date().toISOString();

    const { rows: subRows } = await client.query(
      `INSERT INTO feedback_submissions (
        branch_uuid, questionnaire_id, questionnaire_version_id,
        ticket_id, ticket_number_snapshot, department_id, department_name_snapshot,
        service_id, service_name_snapshot, dispenser_id,
        channel, origin_source, is_anonymous, language,
        overall_score, rating_equivalent, is_complaint, complaint_reasons, complaint_status,
        idempotency_key, submitted_at
      ) VALUES (
        $1, $2, $3,
        $4, $5, $6, $7,
        $8, $9, $10,
        $11, 'branch_dispenser', $12, $13,
        $14, $15, $16, $17::jsonb, $18,
        $19, $20
      ) RETURNING *`,
      [
        branchUuid,
        versionRow.questionnaire_id,
        versionRow.id,
        ticketId,
        ticketNumberSnapshot,
        departmentId,
        deptNameSnapshot,
        serviceId,
        serviceNameSnapshot,
        dispenserId,
        channel,
        isAnonymous,
        language,
        scored.overallScore,
        scored.ratingEquivalent,
        scored.isComplaint,
        JSON.stringify(scored.complaintReasons),
        scored.isComplaint ? 'open' : 'none',
        idempotencyKey,
        submittedAt
      ]
    );
    const submission = subRows[0];

    const insertedAnswers = [];
    for (const ans of scored.validatedAnswers) {
      const { rows: ansRows } = await client.query(
        `INSERT INTO feedback_answers (
          submission_id, question_id, question_key, question_type,
          question_label_snapshot, numeric_value, normalized_score,
          boolean_value, option_values, text_value, is_complaint_flag
        ) VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8, $9::jsonb, $10, $11)
        RETURNING *`,
        [
          submission.id,
          ans.questionId,
          ans.questionKey,
          ans.questionType,
          JSON.stringify(ans.questionLabelSnapshot || {}),
          ans.numericValue,
          ans.normalizedScore,
          ans.booleanValue,
          ans.optionValues !== null ? JSON.stringify(ans.optionValues) : null,
          ans.textValue,
          ans.isComplaintFlag
        ]
      );
      insertedAnswers.push(ansRows[0]);
    }

    // 7. Single atomic outbox bundle (submission + answers) in same DB transaction
    await enqueueAtomicOutboxEvent(client, 'feedback_submission', submission.id, 'INSERT', {
      submission: {
        id: submission.id,
        branch_uuid: submission.branch_uuid,
        questionnaire_id: submission.questionnaire_id,
        questionnaire_version_id: submission.questionnaire_version_id,
        ticket_id: submission.ticket_id,
        ticket_number_snapshot: submission.ticket_number_snapshot,
        department_id: submission.department_id,
        department_name_snapshot: submission.department_name_snapshot,
        service_id: submission.service_id,
        service_name_snapshot: submission.service_name_snapshot,
        dispenser_id: submission.dispenser_id,
        channel: submission.channel,
        origin_source: submission.origin_source,
        is_anonymous: submission.is_anonymous,
        language: submission.language,
        overall_score: submission.overall_score !== null ? Number(submission.overall_score) : null,
        rating_equivalent: submission.rating_equivalent !== null ? Number(submission.rating_equivalent) : null,
        is_complaint: submission.is_complaint,
        complaint_reasons: submission.complaint_reasons,
        complaint_status: submission.complaint_status,
        idempotency_key: submission.idempotency_key,
        submitted_at: submission.submitted_at
      },
      answers: insertedAnswers.map((a) => ({
        id: a.id,
        question_id: a.question_id,
        question_key: a.question_key,
        question_type: a.question_type,
        question_label_snapshot: a.question_label_snapshot,
        numeric_value: a.numeric_value !== null ? Number(a.numeric_value) : null,
        normalized_score: a.normalized_score !== null ? Number(a.normalized_score) : null,
        boolean_value: a.boolean_value,
        option_values: a.option_values,
        text_value: a.text_value,
        is_complaint_flag: a.is_complaint_flag
      }))
    });

    await client.query('COMMIT');

    // Fire-and-forget immediate cloud sync kick
    try {
      require('../utils/requestCloudSync').requestCloudSync('feedback_submitted');
    } catch (_) {}

    return {
      replayed: false,
      submissionId: submission.id,
      idempotencyKey,
      questionnaireId: submission.questionnaire_id,
      questionnaireVersionId: submission.questionnaire_version_id,
      overallScore: scored.overallScore,
      ratingEquivalent: scored.ratingEquivalent,
      isComplaint: scored.isComplaint,
      submittedAt: submission.submitted_at
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Update complaint triage status on a submission (Branch Admin) + emit outbox event.
 */
async function updateComplaintStatus(submissionId, { complaintStatus, resolutionNotes }, actorUser = null, poolOverride = null) {
  if (!UUID_REGEX.test(String(submissionId || ''))) {
    throw createFeedbackError('INVALID_ID', 'Invalid submission ID.', 400);
  }
  const allowed = new Set(['open', 'reviewed', 'resolved']);
  if (!allowed.has(complaintStatus)) {
    throw createFeedbackError('INVALID_COMPLAINT_STATUS', 'complaintStatus must be open, reviewed, or resolved.', 400);
  }
  const pool = getPool(poolOverride);
  const actorId = actorUser?.id && UUID_REGEX.test(String(actorUser.id)) ? String(actorUser.id) : null;
  const safeNotes = sanitizeFeedbackText(resolutionNotes, 500);

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      `UPDATE feedback_submissions
       SET complaint_status = $1,
           resolution_notes = COALESCE($2, resolution_notes),
           resolved_by = CASE WHEN $1 = 'resolved' THEN $3 ELSE resolved_by END,
           resolved_at = CASE WHEN $1 = 'resolved' THEN NOW() ELSE resolved_at END,
           updated_at = NOW()
       WHERE id = $4
       RETURNING *`,
      [complaintStatus, safeNotes, actorId, submissionId]
    );
    if (!rows[0]) {
      throw createFeedbackError('NOT_FOUND', 'Feedback submission not found.', 404);
    }

    await enqueueAtomicOutboxEvent(client, 'feedback_complaint', rows[0].id, 'UPDATE', {
      submission_id: rows[0].id,
      idempotency_key: rows[0].idempotency_key,
      complaint_status: rows[0].complaint_status,
      resolution_notes: rows[0].resolution_notes,
      resolved_at: rows[0].resolved_at,
      updated_by_username: actorUser?.username || 'admin'
    });

    await client.query(
      `INSERT INTO activities (user_id, action, details, "user", user_name)
       VALUES ($1, 'FEEDBACK_COMPLAINT_UPDATED', $2, $3, $3)`,
      [
        actorId,
        `Feedback ${submissionId} complaint status updated to '${complaintStatus}'`,
        actorUser?.username || 'admin'
      ]
    );

    await client.query('COMMIT');
    return rows[0];
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

// ============================================================================
// 4. CLOUD-TO-BRANCH PULL RECONCILIATION (ZERO OUTBOX ECHO LOOP)
// ============================================================================

/**
 * Reconcile Head Office global templates & cloud-originated QR submissions into local PostgreSQL.
 * Runs with `SET LOCAL hospital_qms.suppress_outbox = 'on'` and `hospital_qms.allow_published_seed = 'on'`.
 */
async function reconcileCloudFeedbackPull({ globalTemplates = [], qrSubmissions = [], templatesCursor = null, qrCursor = null } = {}, poolOverride = null) {
  const pool = getPool(poolOverride);
  const client = await pool.connect();
  let templatesUpserted = 0;
  let qrSubmissionsUpserted = 0;

  try {
    await client.query('BEGIN');
    await client.query(`SET LOCAL hospital_qms.suppress_outbox = 'on'`);
    await client.query(`SET LOCAL hospital_qms.allow_published_seed = 'on'`);

    // 1. Upsert Head Office global templates (scope = 'global')
    for (const tpl of Array.isArray(globalTemplates) ? globalTemplates : []) {
      if (!tpl || !UUID_REGEX.test(String(tpl.id || ''))) continue;

      await client.query(
        `INSERT INTO feedback_questionnaires (
          id, scope, owner_branch_id, code, allow_branch_customization, is_mandatory,
          is_default, is_active, is_deleted, organization_profile, default_language,
          supported_languages, title, description, channels, source_updated_at
        ) VALUES (
          $1, 'global', NULL, $2, $3, $4,
          $5, $6, $7, $8, $9,
          $10::text[], $11::jsonb, $12::jsonb, $13::text[], $14
        )
        ON CONFLICT (id) DO UPDATE SET
          code = EXCLUDED.code,
          allow_branch_customization = EXCLUDED.allow_branch_customization,
          is_mandatory = EXCLUDED.is_mandatory,
          is_default = EXCLUDED.is_default,
          is_active = EXCLUDED.is_active,
          is_deleted = EXCLUDED.is_deleted,
          organization_profile = EXCLUDED.organization_profile,
          default_language = EXCLUDED.default_language,
          supported_languages = EXCLUDED.supported_languages,
          title = EXCLUDED.title,
          description = EXCLUDED.description,
          channels = EXCLUDED.channels,
          source_updated_at = EXCLUDED.source_updated_at,
          updated_at = NOW()
        WHERE feedback_questionnaires.scope = 'global'`,
        [
          tpl.id,
          sanitizeCodeSlug(tpl.code, 'global-template'),
          tpl.allowBranchCustomization !== false,
          Boolean(tpl.isMandatory),
          Boolean(tpl.isDefault),
          tpl.isActive !== false,
          Boolean(tpl.isDeleted),
          tpl.organizationProfile || 'universal',
          tpl.defaultLanguage || 'en',
          normalizeSupportedLanguages(tpl.supportedLanguages),
          JSON.stringify(normalizeLocaleMap(tpl.title, 200)),
          JSON.stringify(normalizeLocaleMap(tpl.description, 400)),
          sanitizeChannels(tpl.channels),
          tpl.updatedAt || new Date().toISOString()
        ]
      );

      for (const ver of Array.isArray(tpl.versions) ? tpl.versions : []) {
        if (!ver || !UUID_REGEX.test(String(ver.id || ''))) continue;

        const { rows: existsVer } = await client.query(
          `SELECT id, status FROM feedback_questionnaire_versions WHERE id = $1 LIMIT 1`,
          [ver.id]
        );
        if (!existsVer[0]) {
          // Archive any previous published version before inserting new published global version
          if (ver.status === 'published') {
            await client.query(
              `UPDATE feedback_questionnaire_versions
               SET status = 'archived', updated_at = NOW()
               WHERE questionnaire_id = $1 AND status = 'published'`,
              [tpl.id]
            );
          }

          await client.query(
            `INSERT INTO feedback_questionnaire_versions (
              id, questionnaire_id, version_number, status, title, welcome_text,
              thank_you_text, submission_rules, schema_snapshot, schema_checksum, published_at
            ) VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7::jsonb, $8::jsonb, $9::jsonb, $10, $11)`,
            [
              ver.id,
              tpl.id,
              parseInt(ver.versionNumber, 10) || 1,
              ver.status === 'archived' ? 'archived' : 'published',
              JSON.stringify(ver.title || tpl.title || {}),
              JSON.stringify(ver.welcomeText || {}),
              JSON.stringify(ver.thankYouText || {}),
              JSON.stringify(normalizeSubmissionRules(ver.submissionRules || {})),
              JSON.stringify(ver.schemaSnapshot || {}),
              ver.schemaChecksum || null,
              ver.publishedAt || new Date().toISOString()
            ]
          );

          for (const q of Array.isArray(ver.questions) ? ver.questions : []) {
            if (!q || !q.questionKey) continue;
            await client.query(
              `INSERT INTO feedback_questions (
                id, version_id, question_key, question_type, display_order,
                is_required, is_enabled, is_locked, is_primary_score, is_complaint_trigger,
                label, help_text, config
              ) VALUES (
                COALESCE($1::uuid, gen_random_uuid()), $2, $3, $4, $5,
                $6, $7, $8, $9, $10,
                $11::jsonb, $12::jsonb, $13::jsonb
              ) ON CONFLICT (version_id, question_key) DO NOTHING`,
              [
                q.id && UUID_REGEX.test(String(q.id)) ? q.id : null,
                ver.id,
                q.questionKey,
                q.questionType,
                parseInt(q.displayOrder, 10) || 1,
                Boolean(q.isRequired),
                q.isEnabled !== false,
                Boolean(q.isLocked),
                Boolean(q.isPrimaryScore),
                Boolean(q.isComplaintTrigger),
                JSON.stringify(q.label || {}),
                JSON.stringify(q.helpText || {}),
                JSON.stringify(q.config || {})
              ]
            );
          }

          if (ver.status === 'published') {
            await client.query(
              `UPDATE feedback_questionnaires SET active_version_id = $1 WHERE id = $2`,
              [ver.id, tpl.id]
            );
          }
        }
      }
      templatesUpserted++;
    }

    // 2. Upsert Cloud-Originated QR Feedback Submissions (origin_source = 'cloud_qr')
    const localBranchUuid = await resolveBranchUuid(client);
    for (const sub of Array.isArray(qrSubmissions) ? qrSubmissions : []) {
      if (!sub || !UUID_REGEX.test(String(sub.idempotencyKey || ''))) continue;
      if (!UUID_REGEX.test(String(sub.questionnaireId || '')) || !UUID_REGEX.test(String(sub.questionnaireVersionId || ''))) continue;

      // Verify referenced questionnaire version exists locally before inserting
      const { rows: verCheck } = await client.query(
        `SELECT id FROM feedback_questionnaire_versions WHERE id = $1 LIMIT 1`,
        [sub.questionnaireVersionId]
      );
      if (!verCheck[0]) continue;

      // Validate optional foreign keys locally to avoid FK violation if ticket/dept was pruned
      let safeTicketId = null;
      if (sub.ticketId && UUID_REGEX.test(String(sub.ticketId))) {
        const { rows: tk } = await client.query(`SELECT id FROM tickets WHERE id = $1 LIMIT 1`, [sub.ticketId]);
        if (tk[0]) safeTicketId = tk[0].id;
      }
      let safeDeptId = null;
      if (sub.departmentId && UUID_REGEX.test(String(sub.departmentId))) {
        const { rows: dp } = await client.query(`SELECT id FROM departments WHERE id = $1 LIMIT 1`, [sub.departmentId]);
        if (dp[0]) safeDeptId = dp[0].id;
      }
      let safeSvcId = null;
      if (sub.serviceId && UUID_REGEX.test(String(sub.serviceId))) {
        const { rows: sv } = await client.query(`SELECT id FROM services WHERE id = $1 LIMIT 1`, [sub.serviceId]);
        if (sv[0]) safeSvcId = sv[0].id;
      }

      const { rows: insSub } = await client.query(
        `INSERT INTO feedback_submissions (
          id, branch_uuid, questionnaire_id, questionnaire_version_id,
          ticket_id, ticket_number_snapshot, department_id, department_name_snapshot,
          service_id, service_name_snapshot, channel, origin_source,
          is_anonymous, language, overall_score, rating_equivalent,
          is_complaint, complaint_reasons, complaint_status,
          idempotency_key, submitted_at
        ) VALUES (
          COALESCE($1::uuid, gen_random_uuid()), $2, $3, $4,
          $5, $6, $7, $8,
          $9, $10, 'qr', 'cloud_qr',
          $11, $12, $13, $14,
          $15, $16::jsonb, $17,
          $18, $19
        )
        ON CONFLICT (idempotency_key) DO NOTHING
        RETURNING id`,
        [
          sub.id && UUID_REGEX.test(String(sub.id)) ? sub.id : null,
          sub.branchId && UUID_REGEX.test(String(sub.branchId)) ? sub.branchId : localBranchUuid,
          sub.questionnaireId,
          sub.questionnaireVersionId,
          safeTicketId,
          sub.ticketNumberSnapshot ? String(sub.ticketNumberSnapshot).slice(0, 30) : null,
          safeDeptId,
          sub.departmentNameSnapshot || null,
          safeSvcId,
          sub.serviceNameSnapshot || null,
          sub.isAnonymous !== undefined ? Boolean(sub.isAnonymous) : !safeTicketId,
          String(sub.language || 'en').slice(0, 10),
          sub.overallScore !== undefined && sub.overallScore !== null ? Number(sub.overallScore) : null,
          sub.ratingEquivalent !== undefined && sub.ratingEquivalent !== null ? Number(sub.ratingEquivalent) : null,
          Boolean(sub.isComplaint),
          JSON.stringify(Array.isArray(sub.complaintReasons) ? sub.complaintReasons : []),
          Boolean(sub.isComplaint) ? (sub.complaintStatus || 'open') : 'none',
          sub.idempotencyKey,
          sub.submittedAt || new Date().toISOString()
        ]
      );

      if (insSub[0]) {
        const subId = insSub[0].id;
        for (const ans of Array.isArray(sub.answers) ? sub.answers : []) {
          if (!ans || !ans.questionKey || !ans.questionType) continue;
          let safeQId = null;
          if (ans.questionId && UUID_REGEX.test(String(ans.questionId))) {
            const { rows: qCheck } = await client.query(`SELECT id FROM feedback_questions WHERE id = $1 LIMIT 1`, [ans.questionId]);
            if (qCheck[0]) safeQId = qCheck[0].id;
          }
          await client.query(
            `INSERT INTO feedback_answers (
              submission_id, question_id, question_key, question_type,
              question_label_snapshot, numeric_value, normalized_score,
              boolean_value, option_values, text_value, is_complaint_flag
            ) VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8, $9::jsonb, $10, $11)`,
            [
              subId,
              safeQId,
              ans.questionKey,
              ans.questionType,
              JSON.stringify(ans.questionLabelSnapshot || {}),
              ans.numericValue !== undefined && ans.numericValue !== null ? Number(ans.numericValue) : null,
              ans.normalizedScore !== undefined && ans.normalizedScore !== null ? Number(ans.normalizedScore) : null,
              ans.booleanValue !== undefined ? ans.booleanValue : null,
              ans.optionValues !== undefined && ans.optionValues !== null ? JSON.stringify(ans.optionValues) : null,
              ans.textValue ? sanitizeFeedbackText(ans.textValue, 1000) : null,
              Boolean(ans.isComplaintFlag)
            ]
          );
        }
        qrSubmissionsUpserted++;
      }
    }

    await client.query(
      `UPDATE head_office_feedback_sync_state
       SET last_templates_sync_at = CASE WHEN $1::text IS NOT NULL OR $3 > 0 THEN NOW() ELSE last_templates_sync_at END,
           last_templates_cursor = COALESCE($1, last_templates_cursor),
           last_qr_feedback_sync_at = CASE WHEN $2::text IS NOT NULL OR $4 > 0 THEN NOW() ELSE last_qr_feedback_sync_at END,
           last_qr_feedback_cursor = COALESCE($2, last_qr_feedback_cursor),
           total_templates_synced = total_templates_synced + $3,
           total_qr_submissions_pulled = total_qr_submissions_pulled + $4,
           last_error = NULL,
           updated_at = NOW()
       WHERE id = 1`,
      [templatesCursor, qrCursor, templatesUpserted, qrSubmissionsUpserted]
    );

    await client.query('COMMIT');
    return { templatesUpserted, qrSubmissionsUpserted };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

module.exports = {
  listQuestionnaires,
  getQuestionnaireDetail,
  createBranchQuestionnaire,
  forkGlobalTemplate,
  saveQuestionnaireDraft,
  publishQuestionnaire,
  updateQuestionnaireStatus,
  resolveActiveQuestionnaire,
  verifyTicketForKiosk,
  submitFeedbackSubmission,
  updateComplaintStatus,
  reconcileCloudFeedbackPull,
  DEFAULT_FEEDBACK_SETTINGS
};
