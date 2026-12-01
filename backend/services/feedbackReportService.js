'use strict';

/**
 * ============================================================================
 * Universal Feedback Reporting & Export Service
 * ============================================================================
 *
 * Provides authoritative branch-level analytics (combining local dispenser
 * submissions and pulled cloud QR submissions):
 *   - KPIs: Total responses, satisfaction score (0-100 & 1-5), response rate,
 *           complaint count/rate, channel split, anonymous vs ticket-linked
 *   - Satisfaction trends (daily buckets in facility timezone)
 *   - Department & Service breakdown
 *   - Question-by-question breakdown across historical versions
 *   - Complaint driver breakdown
 *   - Paginated individual response review + detail inspection
 *   - ExcelJS multi-sheet (.xlsx) and RFC-4180 CSV (.csv) exports with
 *     spreadsheet formula-injection neutralization and UTF-8 BOM for Urdu.
 * ============================================================================
 */

const ExcelJS = require('exceljs');
const { format: formatCsv } = require('@fast-csv/format');
const dal = require('../config/dal');
const {
  parseZonedDayBoundary,
  sanitizeFormulaText
} = require('./analyticsReportService');
const {
  UUID_REGEX,
  getLocalizedText,
  createFeedbackError
} = require('./feedbackValidator');

const DEFAULT_TZ = 'Asia/Karachi';

function getPool(poolOverride = null) {
  const pool = poolOverride || dal.pool;
  if (!pool) {
    throw createFeedbackError('SERVICE_UNAVAILABLE', 'Database pool not connected.', 503);
  }
  return pool;
}

function buildFilterQuery(filters = {}) {
  const tz = filters.timezone || DEFAULT_TZ;
  const where = ['1=1'];
  const params = [];

  if (filters.startDate) {
    const start = parseZonedDayBoundary(filters.startDate, false, tz);
    if (!start) throw createFeedbackError('INVALID_DATE', 'Invalid startDate. Expected YYYY-MM-DD.', 400);
    params.push(start.toISOString());
    where.push(`s.submitted_at >= $${params.length}`);
  }
  if (filters.endDate) {
    const end = parseZonedDayBoundary(filters.endDate, true, tz);
    if (!end) throw createFeedbackError('INVALID_DATE', 'Invalid endDate. Expected YYYY-MM-DD.', 400);
    params.push(end.toISOString());
    where.push(`s.submitted_at <= $${params.length}`);
  }
  if (filters.departmentId && filters.departmentId !== 'all') {
    if (!UUID_REGEX.test(String(filters.departmentId))) {
      throw createFeedbackError('INVALID_DEPARTMENT_ID', 'Invalid departmentId filter.', 400);
    }
    params.push(filters.departmentId);
    where.push(`s.department_id = $${params.length}`);
  }
  if (filters.serviceId && filters.serviceId !== 'all') {
    if (!UUID_REGEX.test(String(filters.serviceId))) {
      throw createFeedbackError('INVALID_SERVICE_ID', 'Invalid serviceId filter.', 400);
    }
    params.push(filters.serviceId);
    where.push(`s.service_id = $${params.length}`);
  }
  if (filters.questionnaireId && filters.questionnaireId !== 'all') {
    if (!UUID_REGEX.test(String(filters.questionnaireId))) {
      throw createFeedbackError('INVALID_QUESTIONNAIRE_ID', 'Invalid questionnaireId filter.', 400);
    }
    params.push(filters.questionnaireId);
    where.push(`s.questionnaire_id = $${params.length}`);
  }
  if (filters.channel && filters.channel !== 'all' && ['qr', 'dispenser'].includes(filters.channel)) {
    params.push(filters.channel);
    where.push(`s.channel = $${params.length}`);
  }
  if (filters.linkType === 'ticket_linked') {
    where.push(`s.is_anonymous = FALSE`);
  } else if (filters.linkType === 'anonymous') {
    where.push(`s.is_anonymous = TRUE`);
  }
  if (filters.complaintsOnly === true || filters.complaintsOnly === 'true' || filters.complaintsOnly === '1') {
    where.push(`s.is_complaint = TRUE`);
  }
  if (filters.complaintStatus && ['open', 'reviewed', 'resolved'].includes(filters.complaintStatus)) {
    params.push(filters.complaintStatus);
    where.push(`s.complaint_status = $${params.length}`);
  }
  if (filters.search && typeof filters.search === 'string' && filters.search.trim()) {
    params.push(`%${filters.search.trim().slice(0, 80)}%`);
    const pIdx = params.length;
    where.push(`(
      COALESCE(s.ticket_number_snapshot, '') ILIKE $${pIdx}
      OR COALESCE(s.department_name_snapshot, '') ILIKE $${pIdx}
      OR COALESCE(s.service_name_snapshot, '') ILIKE $${pIdx}
      OR EXISTS (
        SELECT 1 FROM feedback_answers fa
        WHERE fa.submission_id = s.id AND COALESCE(fa.text_value, '') ILIKE $${pIdx}
      )
    )`);
  }

  return { whereSql: where.join(' AND '), params, tz };
}

async function getFeedbackSummaryReport(filters = {}, poolOverride = null) {
  const pool = getPool(poolOverride);
  const { whereSql, params, tz } = buildFilterQuery(filters);
  const safeTz = /^[A-Za-z0-9_\/+-]{1,64}$/.test(tz) ? tz : DEFAULT_TZ;

  // 1. Headline KPIs
  const kpiSql = `
    SELECT
      COUNT(*)::int AS total_responses,
      ROUND(AVG(s.overall_score), 2) AS avg_satisfaction_score,
      ROUND(AVG(s.rating_equivalent), 2) AS avg_rating_equivalent,
      COUNT(*) FILTER (WHERE s.is_complaint = TRUE)::int AS total_complaints,
      COUNT(*) FILTER (WHERE s.is_complaint = TRUE AND s.complaint_status = 'open')::int AS open_complaints,
      COUNT(*) FILTER (WHERE s.is_complaint = TRUE AND s.complaint_status = 'resolved')::int AS resolved_complaints,
      COUNT(*) FILTER (WHERE s.channel = 'qr')::int AS qr_responses,
      COUNT(*) FILTER (WHERE s.channel = 'dispenser')::int AS dispenser_responses,
      COUNT(*) FILTER (WHERE s.is_anonymous = FALSE)::int AS ticket_linked_responses,
      COUNT(*) FILTER (WHERE s.is_anonymous = TRUE)::int AS anonymous_responses,
      COUNT(*) FILTER (WHERE ROUND(s.rating_equivalent) = 5)::int AS star_5,
      COUNT(*) FILTER (WHERE ROUND(s.rating_equivalent) = 4)::int AS star_4,
      COUNT(*) FILTER (WHERE ROUND(s.rating_equivalent) = 3)::int AS star_3,
      COUNT(*) FILTER (WHERE ROUND(s.rating_equivalent) = 2)::int AS star_2,
      COUNT(*) FILTER (WHERE ROUND(s.rating_equivalent) = 1)::int AS star_1
    FROM feedback_submissions s
    WHERE ${whereSql}
  `;

  // 2. Daily Satisfaction Trend
  const trendSql = `
    SELECT
      TO_CHAR(s.submitted_at AT TIME ZONE '${safeTz}', 'YYYY-MM-DD') AS day,
      COUNT(*)::int AS responses,
      ROUND(AVG(s.overall_score), 2) AS avg_score,
      ROUND(AVG(s.rating_equivalent), 2) AS avg_rating,
      COUNT(*) FILTER (WHERE s.is_complaint = TRUE)::int AS complaints,
      COUNT(*) FILTER (WHERE s.channel = 'qr')::int AS qr_count,
      COUNT(*) FILTER (WHERE s.channel = 'dispenser')::int AS dispenser_count
    FROM feedback_submissions s
    WHERE ${whereSql}
    GROUP BY 1
    ORDER BY 1 ASC
  `;

  // 3. Department Breakdown
  const deptSql = `
    SELECT
      s.department_id,
      COALESCE(d.name, s.department_name_snapshot, 'General / Unspecified') AS department_name,
      COUNT(*)::int AS responses,
      ROUND(AVG(s.overall_score), 2) AS avg_score,
      ROUND(AVG(s.rating_equivalent), 2) AS avg_rating,
      COUNT(*) FILTER (WHERE s.is_complaint = TRUE)::int AS complaints
    FROM feedback_submissions s
    LEFT JOIN departments d ON d.id = s.department_id
    WHERE ${whereSql}
    GROUP BY s.department_id, COALESCE(d.name, s.department_name_snapshot, 'General / Unspecified')
    ORDER BY responses DESC
  `;

  // 4. Service Breakdown
  const serviceSql = `
    SELECT
      s.service_id,
      COALESCE(sv.name, s.service_name_snapshot, 'General Service') AS service_name,
      COALESCE(d.name, s.department_name_snapshot, 'General') AS department_name,
      COUNT(*)::int AS responses,
      ROUND(AVG(s.overall_score), 2) AS avg_score,
      ROUND(AVG(s.rating_equivalent), 2) AS avg_rating,
      COUNT(*) FILTER (WHERE s.is_complaint = TRUE)::int AS complaints
    FROM feedback_submissions s
    LEFT JOIN services sv ON sv.id = s.service_id
    LEFT JOIN departments d ON d.id = s.department_id
    WHERE ${whereSql} AND s.service_id IS NOT NULL
    GROUP BY s.service_id, COALESCE(sv.name, s.service_name_snapshot, 'General Service'), COALESCE(d.name, s.department_name_snapshot, 'General')
    ORDER BY responses DESC
  `;

  // 5. Question-Level Breakdown (works cleanly across historical versions via question_key + latest snapshot)
  const questionSql = `
    SELECT
      a.question_key,
      a.question_type,
      (ARRAY_AGG(a.question_label_snapshot ORDER BY s.submitted_at DESC))[1] AS label_snapshot,
      COUNT(*)::int AS answer_count,
      ROUND(AVG(a.numeric_value), 2) AS avg_numeric,
      ROUND(AVG(a.normalized_score), 2) AS avg_score,
      COUNT(*) FILTER (WHERE a.boolean_value = TRUE)::int AS yes_count,
      COUNT(*) FILTER (WHERE a.boolean_value = FALSE)::int AS no_count,
      COUNT(*) FILTER (WHERE a.is_complaint_flag = TRUE)::int AS complaint_triggers
    FROM feedback_answers a
    INNER JOIN feedback_submissions s ON s.id = a.submission_id
    WHERE ${whereSql}
    GROUP BY a.question_key, a.question_type
    ORDER BY answer_count DESC
  `;

  // 6. Complaint Drivers Breakdown
  const complaintReasonsSql = `
    SELECT
      reason_val AS reason,
      COUNT(*)::int AS count
    FROM feedback_submissions s,
         LATERAL jsonb_array_elements_text(COALESCE(s.complaint_reasons, '[]'::jsonb)) AS reason_val
    WHERE ${whereSql} AND s.is_complaint = TRUE
    GROUP BY reason_val
    ORDER BY count DESC
    LIMIT 15
  `;

  // 7. Completed Tickets in matching date/department window for response rate
  const ticketWhere = [`t.status = 'completed'`];
  const ticketParams = [];
  if (filters.startDate) {
    const start = parseZonedDayBoundary(filters.startDate, false, tz);
    if (start) {
      ticketParams.push(start.toISOString());
      ticketWhere.push(`t.completed_at >= $${ticketParams.length}`);
    }
  }
  if (filters.endDate) {
    const end = parseZonedDayBoundary(filters.endDate, true, tz);
    if (end) {
      ticketParams.push(end.toISOString());
      ticketWhere.push(`t.completed_at <= $${ticketParams.length}`);
    }
  }
  if (filters.departmentId && filters.departmentId !== 'all' && UUID_REGEX.test(String(filters.departmentId))) {
    ticketParams.push(filters.departmentId);
    ticketWhere.push(`t.department_id = $${ticketParams.length}`);
  }
  const ticketCountSql = `SELECT COUNT(*)::int AS completed_tickets FROM tickets t WHERE ${ticketWhere.join(' AND ')}`;

  const [kpiRes, trendRes, deptRes, serviceRes, questionRes, complaintRes, ticketRes] = await Promise.all([
    pool.query(kpiSql, params),
    pool.query(trendSql, params),
    pool.query(deptSql, params),
    pool.query(serviceSql, params),
    pool.query(questionSql, params),
    pool.query(complaintReasonsSql, params),
    pool.query(ticketCountSql, ticketParams)
  ]);

  const k = kpiRes.rows[0] || {};
  const totalResponses = Number(k.total_responses || 0);
  const totalComplaints = Number(k.total_complaints || 0);
  const completedTickets = Number(ticketRes.rows[0]?.completed_tickets || 0);
  const ticketLinkedResponses = Number(k.ticket_linked_responses || 0);

  return {
    kpis: {
      totalResponses,
      avgSatisfactionScore: k.avg_satisfaction_score !== null ? Number(k.avg_satisfaction_score) : null,
      avgRatingEquivalent: k.avg_rating_equivalent !== null ? Number(k.avg_rating_equivalent) : null,
      totalComplaints,
      openComplaints: Number(k.open_complaints || 0),
      resolvedComplaints: Number(k.resolved_complaints || 0),
      complaintRatePct: totalResponses > 0 ? Number(((totalComplaints / totalResponses) * 100).toFixed(1)) : 0,
      qrResponses: Number(k.qr_responses || 0),
      dispenserResponses: Number(k.dispenser_responses || 0),
      ticketLinkedResponses,
      anonymousResponses: Number(k.anonymous_responses || 0),
      completedTicketsInPeriod: completedTickets,
      responseRatePct: completedTickets > 0 ? Number(((ticketLinkedResponses / completedTickets) * 100).toFixed(1)) : null
    },
    ratingDistribution: [
      { rating: 5, count: Number(k.star_5 || 0) },
      { rating: 4, count: Number(k.star_4 || 0) },
      { rating: 3, count: Number(k.star_3 || 0) },
      { rating: 2, count: Number(k.star_2 || 0) },
      { rating: 1, count: Number(k.star_1 || 0) }
    ],
    trends: trendRes.rows.map((r) => ({
      day: r.day,
      responses: Number(r.responses),
      avgScore: r.avg_score !== null ? Number(r.avg_score) : null,
      avgRating: r.avg_rating !== null ? Number(r.avg_rating) : null,
      complaints: Number(r.complaints),
      qrCount: Number(r.qr_count),
      dispenserCount: Number(r.dispenser_count)
    })),
    departmentBreakdown: deptRes.rows.map((r) => ({
      departmentId: r.department_id,
      departmentName: r.department_name,
      responses: Number(r.responses),
      avgScore: r.avg_score !== null ? Number(r.avg_score) : null,
      avgRating: r.avg_rating !== null ? Number(r.avg_rating) : null,
      complaints: Number(r.complaints),
      complaintRatePct: Number(r.responses) > 0 ? Number(((Number(r.complaints) / Number(r.responses)) * 100).toFixed(1)) : 0
    })),
    serviceBreakdown: serviceRes.rows.map((r) => ({
      serviceId: r.service_id,
      serviceName: r.service_name,
      departmentName: r.department_name,
      responses: Number(r.responses),
      avgScore: r.avg_score !== null ? Number(r.avg_score) : null,
      avgRating: r.avg_rating !== null ? Number(r.avg_rating) : null,
      complaints: Number(r.complaints)
    })),
    questionBreakdown: questionRes.rows.map((r) => ({
      questionKey: r.question_key,
      questionType: r.question_type,
      label: r.label_snapshot || {},
      answerCount: Number(r.answer_count),
      avgNumeric: r.avg_numeric !== null ? Number(r.avg_numeric) : null,
      avgScore: r.avg_score !== null ? Number(r.avg_score) : null,
      yesCount: Number(r.yes_count || 0),
      noCount: Number(r.no_count || 0),
      complaintTriggers: Number(r.complaint_triggers || 0)
    })),
    complaintDrivers: complaintRes.rows.map((r) => ({
      reason: r.reason,
      count: Number(r.count)
    }))
  };
}

async function listFeedbackResponses(filters = {}, { page = 1, pageSize = 20 } = {}, poolOverride = null) {
  const pool = getPool(poolOverride);
  const { whereSql, params } = buildFilterQuery(filters);
  const safePage = Math.max(1, parseInt(page, 10) || 1);
  const safePageSize = Math.min(100, Math.max(1, parseInt(pageSize, 10) || 20));
  const offset = (safePage - 1) * safePageSize;

  const countSql = `SELECT COUNT(*)::int AS total FROM feedback_submissions s WHERE ${whereSql}`;
  const dataSql = `
    SELECT
      s.*,
      q.code AS questionnaire_code,
      q.title AS questionnaire_title,
      v.version_number,
      COALESCE(d.name, s.department_name_snapshot) AS department_name,
      COALESCE(sv.name, s.service_name_snapshot) AS service_name,
      (
        SELECT a.text_value
        FROM feedback_answers a
        WHERE a.submission_id = s.id AND a.question_type = 'free_text' AND a.text_value IS NOT NULL
        ORDER BY a.created_at ASC
        LIMIT 1
      ) AS comment_preview
    FROM feedback_submissions s
    LEFT JOIN feedback_questionnaires q ON q.id = s.questionnaire_id
    LEFT JOIN feedback_questionnaire_versions v ON v.id = s.questionnaire_version_id
    LEFT JOIN departments d ON d.id = s.department_id
    LEFT JOIN services sv ON sv.id = s.service_id
    WHERE ${whereSql}
    ORDER BY s.submitted_at DESC
    LIMIT $${params.length + 1} OFFSET $${params.length + 2}
  `;

  const [countRes, rowsRes] = await Promise.all([
    pool.query(countSql, params),
    pool.query(dataSql, [...params, safePageSize, offset])
  ]);

  const total = Number(countRes.rows[0]?.total || 0);
  return {
    total,
    page: safePage,
    pageSize: safePageSize,
    totalPages: Math.max(1, Math.ceil(total / safePageSize)),
    items: rowsRes.rows.map((r) => ({
      id: r.id,
      questionnaireId: r.questionnaire_id,
      questionnaireVersionId: r.questionnaire_version_id,
      questionnaireCode: r.questionnaire_code,
      questionnaireTitle: r.questionnaire_title || {},
      versionNumber: r.version_number,
      ticketId: r.ticket_id,
      ticketNumber: r.ticket_number_snapshot,
      departmentId: r.department_id,
      departmentName: r.department_name || 'General',
      serviceId: r.service_id,
      serviceName: r.service_name || null,
      dispenserId: r.dispenser_id,
      channel: r.channel,
      originSource: r.origin_source,
      isAnonymous: Boolean(r.is_anonymous),
      language: r.language,
      overallScore: r.overall_score !== null ? Number(r.overall_score) : null,
      ratingEquivalent: r.rating_equivalent !== null ? Number(r.rating_equivalent) : null,
      isComplaint: Boolean(r.is_complaint),
      complaintReasons: r.complaint_reasons || [],
      complaintStatus: r.complaint_status,
      resolutionNotes: r.resolution_notes || null,
      resolvedAt: r.resolved_at || null,
      commentPreview: r.comment_preview || null,
      submittedAt: r.submitted_at
    }))
  };
}

async function getFeedbackResponseDetail(submissionId, poolOverride = null) {
  if (!UUID_REGEX.test(String(submissionId || ''))) {
    throw createFeedbackError('INVALID_ID', 'Invalid submission ID.', 400);
  }
  const pool = getPool(poolOverride);

  const { rows: subRows } = await pool.query(
    `SELECT
      s.*,
      q.code AS questionnaire_code,
      q.title AS questionnaire_title,
      v.version_number,
      COALESCE(d.name, s.department_name_snapshot) AS department_name,
      COALESCE(sv.name, s.service_name_snapshot) AS service_name
     FROM feedback_submissions s
     LEFT JOIN feedback_questionnaires q ON q.id = s.questionnaire_id
     LEFT JOIN feedback_questionnaire_versions v ON v.id = s.questionnaire_version_id
     LEFT JOIN departments d ON d.id = s.department_id
     LEFT JOIN services sv ON sv.id = s.service_id
     WHERE s.id = $1
     LIMIT 1`,
    [submissionId]
  );

  const r = subRows[0];
  if (!r) {
    throw createFeedbackError('NOT_FOUND', 'Feedback response not found.', 404);
  }

  const { rows: ansRows } = await pool.query(
    `SELECT * FROM feedback_answers WHERE submission_id = $1 ORDER BY created_at ASC`,
    [submissionId]
  );

  return {
    id: r.id,
    questionnaireId: r.questionnaire_id,
    questionnaireVersionId: r.questionnaire_version_id,
    questionnaireCode: r.questionnaire_code,
    questionnaireTitle: r.questionnaire_title || {},
    versionNumber: r.version_number,
    ticketId: r.ticket_id,
    ticketNumber: r.ticket_number_snapshot,
    departmentId: r.department_id,
    departmentName: r.department_name || 'General',
    serviceId: r.service_id,
    serviceName: r.service_name || null,
    dispenserId: r.dispenser_id,
    channel: r.channel,
    originSource: r.origin_source,
    isAnonymous: Boolean(r.is_anonymous),
    language: r.language,
    overallScore: r.overall_score !== null ? Number(r.overall_score) : null,
    ratingEquivalent: r.rating_equivalent !== null ? Number(r.rating_equivalent) : null,
    isComplaint: Boolean(r.is_complaint),
    complaintReasons: r.complaint_reasons || [],
    complaintStatus: r.complaint_status,
    resolutionNotes: r.resolution_notes || null,
    resolvedAt: r.resolved_at || null,
    submittedAt: r.submitted_at,
    answers: ansRows.map((a) => ({
      id: a.id,
      questionId: a.question_id,
      questionKey: a.question_key,
      questionType: a.question_type,
      label: a.question_label_snapshot || {},
      numericValue: a.numeric_value !== null ? Number(a.numeric_value) : null,
      normalizedScore: a.normalized_score !== null ? Number(a.normalized_score) : null,
      booleanValue: a.boolean_value,
      optionValues: a.option_values,
      textValue: a.text_value,
      isComplaintFlag: Boolean(a.is_complaint_flag)
    }))
  };
}

function formatAnswerForExport(a) {
  if (a.text_value) return a.text_value;
  if (Array.isArray(a.option_values) && a.option_values.length > 0) return a.option_values.join(', ');
  if (a.boolean_value !== null && a.boolean_value !== undefined) return a.boolean_value ? 'Yes' : 'No';
  if (a.numeric_value !== null && a.numeric_value !== undefined) return String(a.numeric_value);
  return '';
}

async function fetchFullExportRows(filters = {}, poolOverride = null) {
  const pool = getPool(poolOverride);
  const { whereSql, params } = buildFilterQuery(filters);

  const { rows: subs } = await pool.query(
    `SELECT
      s.id, s.submitted_at, s.channel, s.origin_source, s.is_anonymous, s.language,
      s.ticket_number_snapshot, s.overall_score, s.rating_equivalent,
      s.is_complaint, s.complaint_status, s.complaint_reasons, s.resolution_notes,
      q.code AS questionnaire_code, q.title AS questionnaire_title,
      v.version_number,
      COALESCE(d.name, s.department_name_snapshot, 'General') AS department_name,
      COALESCE(sv.name, s.service_name_snapshot, '') AS service_name
     FROM feedback_submissions s
     LEFT JOIN feedback_questionnaires q ON q.id = s.questionnaire_id
     LEFT JOIN feedback_questionnaire_versions v ON v.id = s.questionnaire_version_id
     LEFT JOIN departments d ON d.id = s.department_id
     LEFT JOIN services sv ON sv.id = s.service_id
     WHERE ${whereSql}
     ORDER BY s.submitted_at DESC
     LIMIT 10000`,
    params
  );

  const subIds = subs.map((s) => s.id);
  const answersBySub = new Map();
  if (subIds.length > 0) {
    const { rows: ansRows } = await pool.query(
      `SELECT submission_id, question_key, question_type, question_label_snapshot,
              numeric_value, boolean_value, option_values, text_value
       FROM feedback_answers
       WHERE submission_id = ANY($1::uuid[])
       ORDER BY created_at ASC`,
      [subIds]
    );
    for (const a of ansRows) {
      if (!answersBySub.has(a.submission_id)) answersBySub.set(a.submission_id, []);
      answersBySub.get(a.submission_id).push(a);
    }
  }

  return subs.map((s) => {
    const ans = answersBySub.get(s.id) || [];
    const answersSummary = ans
      .map((a) => `${getLocalizedText(a.question_label_snapshot, 'en') || a.question_key}: ${formatAnswerForExport(a)}`)
      .join(' | ');
    const comments = ans.filter((a) => a.question_type === 'free_text' && a.text_value).map((a) => a.text_value).join(' ; ');
    return {
      submissionId: s.id,
      submittedAt: new Date(s.submitted_at).toISOString(),
      questionnaire: getLocalizedText(s.questionnaire_title, 'en') || s.questionnaire_code || '',
      version: s.version_number ? `v${s.version_number}` : '',
      department: s.department_name || '',
      service: s.service_name || '',
      channel: s.channel,
      linkType: s.is_anonymous ? 'Anonymous' : 'Ticket-Linked',
      ticketNumber: s.ticket_number_snapshot || '',
      language: s.language || 'en',
      satisfactionScore: s.overall_score !== null ? Number(s.overall_score) : '',
      ratingEquivalent: s.rating_equivalent !== null ? Number(s.rating_equivalent) : '',
      isComplaint: s.is_complaint ? 'Yes' : 'No',
      complaintStatus: s.complaint_status || 'none',
      complaintReasons: Array.isArray(s.complaint_reasons) ? s.complaint_reasons.join(', ') : '',
      comments,
      resolutionNotes: s.resolution_notes || '',
      answersSummary
    };
  });
}

async function generateFeedbackXlsxBuffer(filters = {}, poolOverride = null) {
  const [summary, rows] = await Promise.all([
    getFeedbackSummaryReport(filters, poolOverride),
    fetchFullExportRows(filters, poolOverride)
  ]);

  const wb = new ExcelJS.Workbook();
  wb.creator = 'HitzQMS Universal Feedback Module';
  wb.created = new Date();

  // Sheet 1: Executive Summary
  const s1 = wb.addWorksheet('Executive Summary');
  s1.columns = [
    { header: 'Metric', key: 'metric', width: 32 },
    { header: 'Value', key: 'value', width: 24 }
  ];
  s1.getRow(1).font = { bold: true };
  s1.addRows([
    { metric: 'Total Responses', value: summary.kpis.totalResponses },
    { metric: 'Average Satisfaction Score (0-100)', value: summary.kpis.avgSatisfactionScore ?? 'N/A' },
    { metric: 'Average Rating Equivalent (1-5)', value: summary.kpis.avgRatingEquivalent ?? 'N/A' },
    { metric: 'Total Complaints', value: summary.kpis.totalComplaints },
    { metric: 'Open Complaints', value: summary.kpis.openComplaints },
    { metric: 'Resolved Complaints', value: summary.kpis.resolvedComplaints },
    { metric: 'Complaint Rate (%)', value: summary.kpis.complaintRatePct },
    { metric: 'QR Channel Responses', value: summary.kpis.qrResponses },
    { metric: 'Dispenser Channel Responses', value: summary.kpis.dispenserResponses },
    { metric: 'Ticket-Linked Responses', value: summary.kpis.ticketLinkedResponses },
    { metric: 'Anonymous Responses', value: summary.kpis.anonymousResponses }
  ]);

  // Sheet 2: Department Breakdown
  const s2 = wb.addWorksheet('Departments');
  s2.columns = [
    { header: 'Department', key: 'departmentName', width: 28 },
    { header: 'Responses', key: 'responses', width: 14 },
    { header: 'Avg Score (%)', key: 'avgScore', width: 16 },
    { header: 'Avg Rating (1-5)', key: 'avgRating', width: 18 },
    { header: 'Complaints', key: 'complaints', width: 14 },
    { header: 'Complaint Rate (%)', key: 'complaintRatePct', width: 18 }
  ];
  s2.getRow(1).font = { bold: true };
  for (const d of summary.departmentBreakdown) {
    s2.addRow({
      ...d,
      departmentName: sanitizeFormulaText(d.departmentName)
    });
  }

  // Sheet 3: Question Analytics
  const s3 = wb.addWorksheet('Question Analytics');
  s3.columns = [
    { header: 'Question Key', key: 'questionKey', width: 24 },
    { header: 'Question Label (EN)', key: 'labelEn', width: 42 },
    { header: 'Type', key: 'questionType', width: 16 },
    { header: 'Answers', key: 'answerCount', width: 12 },
    { header: 'Avg Score (%)', key: 'avgScore', width: 15 },
    { header: 'Complaint Triggers', key: 'complaintTriggers', width: 18 }
  ];
  s3.getRow(1).font = { bold: true };
  for (const q of summary.questionBreakdown) {
    s3.addRow({
      questionKey: sanitizeFormulaText(q.questionKey),
      labelEn: sanitizeFormulaText(getLocalizedText(q.label, 'en')),
      questionType: q.questionType,
      answerCount: q.answerCount,
      avgScore: q.avgScore ?? '',
      complaintTriggers: q.complaintTriggers
    });
  }

  // Sheet 4: Individual Responses
  const s4 = wb.addWorksheet('Individual Responses');
  s4.columns = [
    { header: 'Submitted At (UTC)', key: 'submittedAt', width: 24 },
    { header: 'Questionnaire', key: 'questionnaire', width: 28 },
    { header: 'Version', key: 'version', width: 10 },
    { header: 'Department', key: 'department', width: 22 },
    { header: 'Service', key: 'service', width: 20 },
    { header: 'Channel', key: 'channel', width: 12 },
    { header: 'Link Type', key: 'linkType', width: 15 },
    { header: 'Ticket #', key: 'ticketNumber', width: 12 },
    { header: 'Language', key: 'language', width: 10 },
    { header: 'Score (%)', key: 'satisfactionScore', width: 12 },
    { header: 'Rating (1-5)', key: 'ratingEquivalent', width: 13 },
    { header: 'Complaint', key: 'isComplaint', width: 12 },
    { header: 'Complaint Status', key: 'complaintStatus', width: 16 },
    { header: 'Comments', key: 'comments', width: 40 },
    { header: 'All Answers', key: 'answersSummary', width: 60 }
  ];
  s4.getRow(1).font = { bold: true };
  for (const row of rows) {
    s4.addRow({
      submittedAt: row.submittedAt,
      questionnaire: sanitizeFormulaText(row.questionnaire),
      version: row.version,
      department: sanitizeFormulaText(row.department),
      service: sanitizeFormulaText(row.service),
      channel: row.channel,
      linkType: row.linkType,
      ticketNumber: sanitizeFormulaText(row.ticketNumber),
      language: row.language,
      satisfactionScore: row.satisfactionScore,
      ratingEquivalent: row.ratingEquivalent,
      isComplaint: row.isComplaint,
      complaintStatus: row.complaintStatus,
      comments: sanitizeFormulaText(row.comments),
      answersSummary: sanitizeFormulaText(row.answersSummary)
    });
  }

  const buffer = await wb.xlsx.writeBuffer();
  return Buffer.from(buffer);
}

async function generateFeedbackCsvBuffer(filters = {}, poolOverride = null) {
  const rows = await fetchFullExportRows(filters, poolOverride);
  return new Promise((resolve, reject) => {
    const chunks = [];
    const csvStream = formatCsv({ headers: true });
    csvStream.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8')));
    csvStream.on('error', reject);
    csvStream.on('end', () => {
      // Prepend UTF-8 BOM so Excel opens Urdu/Unicode characters cleanly
      const bom = Buffer.from([0xEF, 0xBB, 0xBF]);
      resolve(Buffer.concat([bom, ...chunks]));
    });

    for (const r of rows) {
      csvStream.write({
        submitted_at: r.submittedAt,
        questionnaire: sanitizeFormulaText(r.questionnaire),
        version: r.version,
        department: sanitizeFormulaText(r.department),
        service: sanitizeFormulaText(r.service),
        channel: r.channel,
        link_type: r.linkType,
        ticket_number: sanitizeFormulaText(r.ticketNumber),
        language: r.language,
        satisfaction_score: r.satisfactionScore,
        rating_equivalent: r.ratingEquivalent,
        is_complaint: r.isComplaint,
        complaint_status: r.complaintStatus,
        complaint_reasons: sanitizeFormulaText(r.complaintReasons),
        comments: sanitizeFormulaText(r.comments),
        resolution_notes: sanitizeFormulaText(r.resolutionNotes),
        all_answers: sanitizeFormulaText(r.answersSummary)
      });
    }
    csvStream.end();
  });
}

module.exports = {
  getFeedbackSummaryReport,
  listFeedbackResponses,
  getFeedbackResponseDetail,
  generateFeedbackXlsxBuffer,
  generateFeedbackCsvBuffer
};
