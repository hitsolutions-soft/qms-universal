const express = require('express');
const router = express.Router();
const dal = require('../config/dal');
const { authenticateToken, requireAdmin } = require('../middleware/auth');
const reportService = require('../services/analyticsReportService');

const {
  parseZonedDayBoundary,
  isValidTimestamp,
  calculateDurationMinutes,
  buildReportDataset,
  toDashboardPayload,
  generatePdfBuffer,
  generateXlsxBuffer
} = reportService;

// Short-lived in-memory cache for analytics stats (3 seconds TTL)
let analyticsStatsCache = null;
let analyticsStatsCacheTime = 0;
const ANALYTICS_CACHE_TTL = 3000;

// In-flight export guard (per process) to reduce duplicate concurrent exports
const exportInFlight = new Map();
const EXPORT_GUARD_TTL_MS = 15000;

function getKarachiHour(dateInput) {
  if (!dateInput) return -1;
  const d = new Date(dateInput);
  if (isNaN(d.getTime())) return -1;
  const dtf = new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Karachi', hour: 'numeric', hourCycle: 'h23' });
  const hr = parseInt(dtf.format(d), 10);
  return (hr >= 0 && hr < 24) ? hr : -1;
}

function beginExportGuard(key) {
  const now = Date.now();
  for (const [k, started] of exportInFlight.entries()) {
    if (now - started > EXPORT_GUARD_TTL_MS) exportInFlight.delete(k);
  }
  if (exportInFlight.has(key)) return false;
  exportInFlight.set(key, now);
  return true;
}

function endExportGuard(key) {
  exportInFlight.delete(key);
}

function exportGuardKey(req, format) {
  const userId = req.user?.id || req.user?.userId || 'anon';
  const body = req.body || {};
  return [
    userId,
    format,
    body.startDate || '',
    body.endDate || '',
    body.department || 'all',
    body.counter || 'all',
    body.timezone || ''
  ].join('|');
}

// GET /api/analytics/stats - Dashboard statistics (Optimized Batched Query with Asia/Karachi Precision)
router.get('/stats', authenticateToken, async (req, res) => {
  const now = Date.now();
  const isRefresh = req.query.refresh === 'true' || req.query.refresh === '1';
  if (!isRefresh && analyticsStatsCache && (now - analyticsStatsCacheTime < ANALYTICS_CACHE_TTL)) {
    return res.json(analyticsStatsCache);
  }

  try {
    const todayPKT = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Karachi' }).format(new Date());
    const todayStartISO = (dal.getTodayStartISO ? dal.getTodayStartISO('Asia/Karachi') : null) || parseZonedDayBoundary(todayPKT, false, 'Asia/Karachi').toISOString();
    const todayEndISO = (dal.getTodayEndISO ? dal.getTodayEndISO('Asia/Karachi') : null) || parseZonedDayBoundary(todayPKT, true, 'Asia/Karachi').toISOString();

    const [
      departments,
      counters,
      dispensers,
      todayTicketsResult,
      activeTicketsResult,
      completedTodayTickets
    ] = await Promise.all([
      dal.getDepartments({ active: true }),
      dal.getCounters(),
      dal.getDispensers().catch(() => []),
      dal.client
        .from('tickets')
        .select('id, status, generated_at, called_at, served_at')
        .gte('generated_at', todayStartISO)
        .lte('generated_at', todayEndISO),
      dal.client
        .from('tickets')
        .select('id, status, generated_at, called_at, served_at')
        .in('status', ['waiting', 'called', 'serving', 'hold']),
      dal.getTickets({
        status: 'completed',
        completed_at_gte: todayStartISO,
        completed_at_lte: todayEndISO
      })
    ]);

    const todayTickets = todayTicketsResult.data || [];
    const activeTickets = activeTicketsResult.data || [];
    const completedTickets = Array.isArray(completedTodayTickets) ? completedTodayTickets : [];

    const openTicketsMap = new Map();
    for (const t of activeTickets) {
      openTicketsMap.set(t.id, t);
    }

    let totalWaiting = 0;
    let totalServing = 0;
    let totalHold = 0;

    for (const t of openTicketsMap.values()) {
      const status = t.status;
      if (status === 'waiting') totalWaiting++;
      else if (status === 'called' || status === 'serving') totalServing++;
      else if (status === 'hold') totalHold++;
    }

    const servedToday = completedTickets.length;
    let totalWaitTime = 0;
    let validWaitCount = 0;

    for (const t of completedTickets) {
      const genTime = t.generatedAt || t.generated_at ? new Date(t.generatedAt || t.generated_at).getTime() : null;
      const callTime = t.calledAt || t.called_at
        ? new Date(t.calledAt || t.called_at).getTime()
        : (t.servedAt || t.served_at ? new Date(t.servedAt || t.served_at).getTime() : null);
      if (genTime && callTime && callTime >= genTime) {
        totalWaitTime += (callTime - genTime) / (1000 * 60);
        validWaitCount++;
      }
    }

    let skippedToday = 0;
    const hourlyCounts = Array(24).fill(0);
    let peakHourIndex = -1;
    let maxHourCount = 0;

    for (const t of todayTickets) {
      if (t.status === 'skipped') skippedToday++;
      if (t.generated_at) {
        const hr = getKarachiHour(t.generated_at);
        if (hr >= 0 && hr < 24) {
          hourlyCounts[hr] += 1;
          if (hourlyCounts[hr] > maxHourCount) {
            maxHourCount = hourlyCounts[hr];
            peakHourIndex = hr;
          }
        }
      }
    }

    const totalDepartments = departments.length;
    const totalCounters = counters.length;
    const activeCounters = counters.filter(c => ['active', 'busy', 'serving', 'available'].includes(c.status) && c.enabled !== false).length;
    const availableCounters = counters.filter(c => ['active', 'available'].includes(c.status) && c.enabled !== false && !c.currentTicket).length;
    const busyCounters = counters.filter(c => (['busy', 'serving'].includes(c.status) || Boolean(c.currentTicket)) && c.enabled !== false).length;
    const offlineCounters = counters.filter(c => c.status === 'offline' || !c.status).length;
    const disabledCounters = counters.filter(c => c.status === 'disabled' || c.enabled === false).length;

    const safeDispensers = Array.isArray(dispensers) ? dispensers : [];
    const totalDispensers = safeDispensers.length;
    const activeDispensers = safeDispensers.filter(d => d.enabled !== false && d.status !== 'disabled').length;

    const avgWaitTime = validWaitCount > 0 ? Math.round(totalWaitTime / validWaitCount) : 0;

    let peakTimeStr = '—';
    if (peakHourIndex !== -1 && maxHourCount > 0) {
      const ampm = peakHourIndex >= 12 ? 'PM' : 'AM';
      const displayHr = peakHourIndex % 12 === 0 ? 12 : peakHourIndex % 12;
      peakTimeStr = `${displayHr}:00 ${ampm}`;
    }

    const result = {
      totalDepartments,
      totalWaiting,
      totalServing,
      calledPatients: totalServing,
      totalHold,
      servedToday,
      completedToday: servedToday,
      skippedToday,
      totalTicketsToday: todayTickets.length,
      activeCounters,
      availableCounters,
      busyCounters,
      offlineCounters,
      disabledCounters,
      totalCounters,
      activeDispensers,
      totalDispensers,
      avgWaitTime,
      hourlyDistribution: hourlyCounts,
      peakTime: peakTimeStr
    };

    analyticsStatsCache = result;
    analyticsStatsCacheTime = now;

    res.json(result);
  } catch (error) {
    console.error('❌ Error fetching analytics stats:', error);
    res.status(500).json({ error: error.message });
  }
});

// GET /api/analytics/departments - Department analytics
router.get('/departments', authenticateToken, async (req, res) => {
  try {
    const departments = await dal.getDepartments();
    const todayStartISO = dal.getTodayStartISO ? dal.getTodayStartISO('Asia/Karachi') : new Date().toISOString();
    const todayEndISO = dal.getTodayEndISO ? dal.getTodayEndISO('Asia/Karachi') : new Date().toISOString();

    const departmentAnalytics = await Promise.all(
      departments.map(async (dept) => {
        const waitingCount = await dal.countTickets({
          department_id: dept.id,
          status: 'waiting'
        });

        const servedToday = await dal.countTickets({
          department_id: dept.id,
          status: 'completed',
          completed_at_gte: todayStartISO,
          completed_at_lte: todayEndISO
        });

        return {
          ...dept,
          waitingCount,
          servedToday,
          avgWaitTime: dept.estimatedWaitTime || 15
        };
      })
    );

    res.json(departmentAnalytics);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// POST /api/analytics/reports - Generate report (same dataset as PDF/Excel/print)
router.post('/reports', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const dataset = await buildReportDataset(dal, req.body || {});
    res.json(toDashboardPayload(dataset));
  } catch (error) {
    console.error('Error generating report:', error);
    const status = error.status || 500;
    res.status(status).json({
      error: error.message,
      code: error.code || 'REPORT_GENERATION_FAILED'
    });
  }
});

// POST /api/analytics/reports/export — professional PDF or Excel from same filtered dataset
router.post('/reports/export', authenticateToken, requireAdmin, async (req, res) => {
  const format = String(req.body?.format || req.query?.format || 'pdf').toLowerCase();
  if (!['pdf', 'xlsx', 'excel'].includes(format)) {
    return res.status(400).json({
      error: 'Unsupported export format. Use pdf or xlsx.',
      code: 'INVALID_EXPORT_FORMAT'
    });
  }

  const normalizedFormat = format === 'excel' ? 'xlsx' : format;
  const guardKey = exportGuardKey(req, normalizedFormat);
  if (!beginExportGuard(guardKey)) {
    return res.status(429).json({
      error: 'An export with the same filters is already in progress. Please wait.',
      code: 'EXPORT_IN_PROGRESS'
    });
  }

  try {
    const dataset = await buildReportDataset(dal, req.body || {});
    const orgSlug = String(dataset.organization.name || 'qms')
      .replace(/[^a-z0-9]+/gi, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 40)
      .toLowerCase() || 'qms';
    const period = (dataset.filters.periodLabel || 'report')
      .replace(/[^a-z0-9]+/gi, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 40)
      .toLowerCase();
    const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');

    if (normalizedFormat === 'pdf') {
      const buffer = await generatePdfBuffer(dataset);
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `attachment; filename="${orgSlug}-analytics-${period}-${stamp}.pdf"`);
      res.setHeader('Content-Length', buffer.length);
      res.setHeader('X-Report-Ticket-Count', String(dataset.meta.ticketCount));
      res.setHeader('X-Report-Truncated', dataset.meta.truncated ? '1' : '0');
      return res.send(buffer);
    }

    const buffer = await generateXlsxBuffer(dataset);
    res.setHeader(
      'Content-Type',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    );
    res.setHeader('Content-Disposition', `attachment; filename="${orgSlug}-analytics-${period}-${stamp}.xlsx"`);
    res.setHeader('Content-Length', buffer.length);
    res.setHeader('X-Report-Ticket-Count', String(dataset.meta.ticketCount));
    res.setHeader('X-Report-Truncated', dataset.meta.truncated ? '1' : '0');
    return res.send(buffer);
  } catch (error) {
    console.error('Error exporting report:', error);
    const status = error.status || 500;
    return res.status(status).json({
      error: error.message,
      code: error.code || 'REPORT_EXPORT_FAILED'
    });
  } finally {
    endExportGuard(guardKey);
  }
});

function invalidateAnalyticsStatsCache() {
  analyticsStatsCache = null;
  analyticsStatsCacheTime = 0;
}

router.parseZonedDayBoundary = parseZonedDayBoundary;
router.isValidTimestamp = isValidTimestamp;
router.calculateDurationMinutes = calculateDurationMinutes;
router.invalidateCache = invalidateAnalyticsStatsCache;

module.exports = router;
module.exports.parseZonedDayBoundary = parseZonedDayBoundary;
module.exports.isValidTimestamp = isValidTimestamp;
module.exports.calculateDurationMinutes = calculateDurationMinutes;
module.exports.invalidateCache = invalidateAnalyticsStatsCache;
