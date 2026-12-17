/**
 * Analytics report dataset builder + professional PDF / Excel exporters.
 * All metrics are derived from the filtered ticket cohort (authoritative DB via DAL).
 */
const path = require('path');
const fs = require('fs');
const PDFDocument = require('pdfkit');

const REPORTING_TZ_DEFAULT = 'Asia/Karachi';
const TICKET_SOFT_LIMIT = 5000;

function isValidTimestamp(val) {
  if (val === null || val === undefined || val === '') return false;
  const time = new Date(val).getTime();
  return Number.isFinite(time) && time > 0;
}

function calculateDurationMinutes(startVal, endVal) {
  if (!isValidTimestamp(startVal) || !isValidTimestamp(endVal)) return null;
  const startMs = new Date(startVal).getTime();
  const endMs = new Date(endVal).getTime();
  const diffMins = (endMs - startMs) / (1000 * 60);
  if (!Number.isFinite(diffMins) || diffMins < 0) return null;
  return diffMins;
}

function parseZonedDayBoundary(dateStr, isEnd, timeZone = REPORTING_TZ_DEFAULT) {
  if (!dateStr) return null;
  const dayPart = String(dateStr).trim().slice(0, 10);
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dayPart);
  if (!match) return null;
  const y = parseInt(match[1], 10);
  const m = parseInt(match[2], 10);
  const d = parseInt(match[3], 10);
  if (!y || !m || !d) return null;
  const hr = isEnd ? 23 : 0;
  const min = isEnd ? 59 : 0;
  const sec = isEnd ? 59 : 0;
  const ms = isEnd ? 999 : 0;
  const utcDate = new Date(Date.UTC(y, m - 1, d, hr, min, sec, ms));
  try {
    const dtf = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric', month: 'numeric', day: 'numeric',
      hour: 'numeric', minute: 'numeric', second: 'numeric',
      hourCycle: 'h23'
    });
    const parts = dtf.formatToParts(utcDate);
    const p = {};
    parts.forEach((pt) => { p[pt.type] = pt.value; });
    const tzAsUtc = new Date(Date.UTC(
      parseInt(p.year, 10),
      parseInt(p.month, 10) - 1,
      parseInt(p.day, 10),
      parseInt(p.hour, 10),
      parseInt(p.minute, 10),
      parseInt(p.second, 10),
      ms
    ));
    const offsetMs = tzAsUtc.getTime() - utcDate.getTime();
    return new Date(utcDate.getTime() - offsetMs);
  } catch (e) {
    return isEnd
      ? new Date(y, m - 1, d, 23, 59, 59, 999)
      : new Date(y, m - 1, d, 0, 0, 0, 0);
  }
}

function formatHourLabel(hour) {
  const ampm = hour >= 12 ? 'PM' : 'AM';
  const displayHr = hour % 12 === 0 ? 12 : hour % 12;
  return `${displayHr}:00 ${ampm}`;
}

function sanitizeFormulaText(value) {
  if (value === null || value === undefined) return '';
  const str = String(value);
  if (/^[=+\-@]/.test(str) || str.startsWith('\t') || str.startsWith('\r')) {
    return `'${str}`;
  }
  return str;
}

function resolveLogoAbsolutePath(logoUrl) {
  if (!logoUrl || typeof logoUrl !== 'string') return null;
  const cleaned = logoUrl.split('?')[0].replace(/^\//, '');
  const candidates = [
    path.join(__dirname, '..', cleaned),
    path.join(__dirname, '..', 'uploads', 'logo', path.basename(cleaned)),
    path.join(process.cwd(), cleaned),
    path.join(process.cwd(), 'uploads', 'logo', path.basename(cleaned))
  ];
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return candidate;
      }
    } catch (_) { /* ignore */ }
  }
  return null;
}

function resolveDateRange(body) {
  const tz = body.timezone || REPORTING_TZ_DEFAULT;
  const { startDate, endDate, reportType } = body;
  const today = new Date();
  let start;
  let end;
  let periodLabel;

  if (startDate && endDate) {
    start = parseZonedDayBoundary(startDate, false, tz);
    end = parseZonedDayBoundary(endDate, true, tz);
    if (!start || !end || Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) {
      const err = new Error('Invalid startDate or endDate. Use YYYY-MM-DD.');
      err.code = 'INVALID_REPORT_DATE_RANGE';
      err.status = 400;
      throw err;
    }
    if (start.getTime() > end.getTime()) {
      const err = new Error('startDate must be on or before endDate.');
      err.code = 'INVALID_REPORT_DATE_RANGE';
      err.status = 400;
      throw err;
    }
    periodLabel = startDate === endDate
      ? String(startDate).slice(0, 10)
      : `${String(startDate).slice(0, 10)} – ${String(endDate).slice(0, 10)}`;
  } else if (reportType === 'weekly') {
    start = new Date(today);
    start.setDate(today.getDate() - 6);
    start.setHours(0, 0, 0, 0);
    end = new Date(today);
    end.setHours(23, 59, 59, 999);
    periodLabel = 'Last 7 Days';
  } else if (reportType === 'monthly') {
    start = new Date(today);
    start.setDate(today.getDate() - 29);
    start.setHours(0, 0, 0, 0);
    end = new Date(today);
    end.setHours(23, 59, 59, 999);
    periodLabel = 'Last 30 Days';
  } else {
    start = new Date(today);
    start.setHours(0, 0, 0, 0);
    end = new Date(today);
    end.setHours(23, 59, 59, 999);
    periodLabel = 'Today';
  }

  return { start, end, tz, periodLabel };
}

async function loadOrganization(dal) {
  try {
    const settings = await dal.getSystemSettings();
    if (!settings) {
      return { name: 'Queue Management System', logoUrl: '', logoPath: null };
    }
    const name = (settings.hospitalName || settings.hospital_name || '').trim() || 'Queue Management System';
    const logoUrl = settings.hospitalLogo || settings.hospital_logo || '';
    return { name, logoUrl, logoPath: resolveLogoAbsolutePath(logoUrl) };
  } catch (_) {
    return { name: 'Queue Management System', logoUrl: '', logoPath: null };
  }
}

/**
 * Build the authoritative analytics dataset from DB tickets for the given filters.
 */
async function buildReportDataset(dal, body = {}) {
  const { start, end, tz, periodLabel } = resolveDateRange(body);
  const department = body.department || 'all';
  const counter = body.counter || 'all';
  const reportType = body.reportType || 'daily';
  const limit = null; // Complete selected period; never silently truncate report history.

  const filter = {
    startDate: start.toISOString(),
    endDate: end.toISOString()
  };
  if (department && department !== 'all') filter.departmentId = department;
  if (counter && counter !== 'all') filter.assignedCounterId = counter;

  const [tickets, departments, counters, organization] = await Promise.all([
    dal.getTickets(filter, { limit, orderBy: 'generated_at', ascending: true }),
    dal.getDepartments(),
    dal.getCounters(),
    loadOrganization(dal)
  ]);

  const truncated = false;

  const ticketsIssued = tickets.length;
  const completedTickets = tickets.filter((t) => t.status === 'completed');
  const waitingTickets = tickets.filter((t) => t.status === 'waiting');
  const servingTickets = tickets.filter((t) => ['serving', 'called'].includes(t.status));
  const holdTickets = tickets.filter((t) => t.status === 'hold');
  const skippedTickets = tickets.filter((t) => t.status === 'skipped');

  let totalWaitTime = 0;
  let validWaitCount = 0;
  let totalServiceTime = 0;
  let validServiceCount = 0;

  const resolveServiceStart = (t) => {
    const served = t.servedAt || t.served_at || null;
    const called = t.calledAt || t.called_at || null;
    const completed = t.completedAt || t.completed_at || null;
    if (served && completed) {
      const sMs = new Date(served).getTime();
      const cMs = new Date(completed).getTime();
      if (Number.isFinite(sMs) && Number.isFinite(cMs) && sMs < cMs) {
        return served;
      }
      if (called) return called;
    }
    return served || called;
  };

  for (const t of completedTickets) {
    const gen = t.generatedAt || t.generated_at;
    const call = t.calledAt || t.called_at || t.servedAt || t.served_at;
    const waitMins = calculateDurationMinutes(gen, call);
    if (waitMins !== null) {
      totalWaitTime += waitMins;
      validWaitCount++;
    }
    const startServ = resolveServiceStart(t);
    const endServ = t.completedAt || t.completed_at;
    const servMins = calculateDurationMinutes(startServ, endServ);
    if (servMins !== null) {
      totalServiceTime += servMins;
      validServiceCount++;
    }
  }

  const averageWaitTime = validWaitCount > 0
    ? Math.round((totalWaitTime / validWaitCount) * 10) / 10
    : null;
  const averageServiceTime = validServiceCount > 0
    ? Math.round((totalServiceTime / validServiceCount) * 10) / 10
    : null;
  const efficiency = ticketsIssued > 0
    ? Math.round((completedTickets.length / ticketsIssued) * 100)
    : null;

  const deptSource = (department && department !== 'all')
    ? departments.filter((d) => d.id === department)
    : departments;

  const departmentStats = deptSource.map((dept) => {
    const deptTickets = tickets.filter(
      (t) => (t.departmentId || t.department_id || t.department?.id) === dept.id
    );
    const deptIssued = deptTickets.length;
    const deptCompleted = deptTickets.filter((t) => t.status === 'completed');
    let deptWaitTotal = 0;
    let deptWaitCount = 0;
    let deptServTotal = 0;
    let deptServCount = 0;
    for (const t of deptCompleted) {
      const gen = t.generatedAt || t.generated_at;
      const call = t.calledAt || t.called_at || t.servedAt || t.served_at;
      const waitMins = calculateDurationMinutes(gen, call);
      if (waitMins !== null) {
        deptWaitTotal += waitMins;
        deptWaitCount++;
      }
      const startServ = resolveServiceStart(t);
      const endServ = t.completedAt || t.completed_at;
      const servMins = calculateDurationMinutes(startServ, endServ);
      if (servMins !== null) {
        deptServTotal += servMins;
        deptServCount++;
      }
    }
    return {
      id: dept.id,
      name: dept.name,
      code: dept.code,
      ticketsIssued: deptIssued,
      served: deptCompleted.length,
      avgWait: deptWaitCount > 0 ? Math.round((deptWaitTotal / deptWaitCount) * 10) / 10 : null,
      avgService: deptServCount > 0 ? Math.round((deptServTotal / deptServCount) * 10) / 10 : null,
      efficiency: deptIssued > 0 ? Math.round((deptCompleted.length / deptIssued) * 100) : null,
      estimatedWaitTime: dept.estimatedWaitTime || null
    };
  });

  const counterSource = (counter && counter !== 'all')
    ? counters.filter((c) => c.id === counter)
    : counters;

  const counterStats = counterSource.map((cnt) => {
    const cntTickets = tickets.filter(
      (t) => (t.assignedCounterId || t.assigned_counter_id || t.assignedCounter?.id) === cnt.id
    );
    const cntCompleted = cntTickets.filter((t) => t.status === 'completed');
    let cntServTotal = 0;
    let cntServCount = 0;
    for (const t of cntCompleted) {
      const startServ = resolveServiceStart(t);
      const endServ = t.completedAt || t.completed_at;
      const servMins = calculateDurationMinutes(startServ, endServ);
      if (servMins !== null) {
        cntServTotal += servMins;
        cntServCount++;
      }
    }
    const deptObj = cnt.department || {};
    return {
      id: cnt.id,
      counterNumber: cnt.counterNumber || cnt.counter_number,
      name: cnt.name,
      departmentId: cnt.departmentId || cnt.department_id,
      departmentName: deptObj.name || cnt.departmentName || 'General',
      status: cnt.status || 'offline',
      currentTicket: cnt.currentTicket || cnt.current_ticket,
      operator: cnt.operator || cnt.assignedUser || 'Unassigned',
      ticketsServed: cntCompleted.length,
      avgService: cntServCount > 0 ? Math.round((cntServTotal / cntServCount) * 10) / 10 : null
    };
  });

  const hourlyDistribution = Array.from({ length: 24 }, (_, hour) => {
    const count = tickets.filter((ticket) => {
      const gen = ticket.generatedAt || ticket.generated_at;
      if (!gen) return false;
      try {
        const ticketHour = parseInt(
          new Intl.DateTimeFormat('en-US', { hour: 'numeric', hourCycle: 'h23', timeZone: tz })
            .format(new Date(gen)),
          10
        );
        return ticketHour === hour;
      } catch (e) {
        return new Date(gen).getHours() === hour;
      }
    }).length;
    return { hour, count, label: formatHourLabel(hour) };
  });

  const priorityCounts = {};
  tickets.forEach((ticket) => {
    const p = (ticket.priority || 'Normal').toLowerCase();
    const normalized = p.charAt(0).toUpperCase() + p.slice(1);
    priorityCounts[normalized] = (priorityCounts[normalized] || 0) + 1;
  });
  const priorityBreakdown = Object.entries(priorityCounts).map(([priority, count]) => ({
    priority,
    count,
    percentage: ticketsIssued > 0 ? Math.round((count / ticketsIssued) * 100) : 0
  }));

  const deptName = department === 'all'
    ? 'All Departments'
    : (departments.find((d) => d.id === department)?.name || department);
  const counterName = counter === 'all'
    ? 'All Counters'
    : (counters.find((c) => c.id === counter)?.name
      || `Counter ${counters.find((c) => c.id === counter)?.counterNumber || counter}`);

  const ticketRows = tickets.map((t) => {
    const gen = t.generatedAt || t.generated_at;
    const call = t.calledAt || t.called_at;
    const served = t.servedAt || t.served_at;
    const completed = t.completedAt || t.completed_at;
    const wait = calculateDurationMinutes(gen, call || served);
    const service = calculateDurationMinutes(resolveServiceStart(t), completed);
    return {
      ticketNumber: t.ticketNumber || t.ticket_number || '',
      status: (t.queueClosedAt || t.queue_closed_at) ? 'Closed without service' : (t.status || ''),
      priority: t.priority || 'Normal',
      department: t.department?.name || '',
      counter: t.assignedCounter?.name
        || t.assigned_counter?.name
        || (t.assignedCounterId || t.assigned_counter_id ? String(t.assignedCounterId || t.assigned_counter_id) : ''),
      generatedAt: gen || null,
      calledAt: call || null,
      servedAt: served || null,
      completedAt: completed || null,
      waitMinutes: wait,
      serviceMinutes: service
    };
  });

  const peak = hourlyDistribution.reduce(
    (acc, h) => (h.count > acc.count ? { hour: h.hour, count: h.count, label: h.label } : acc),
    { hour: null, count: 0, label: null }
  );

  const generatedAt = new Date().toISOString();
  const filters = {
    startDate: body.startDate || null,
    endDate: body.endDate || null,
    department,
    departmentName: deptName,
    counter,
    counterName,
    reportType,
    timezone: tz,
    periodLabel
  };

  const summary = {
    ticketsIssued,
    totalPatients: ticketsIssued,
    servedPatients: completedTickets.length,
    completedTickets: completedTickets.length,
    waitingTickets: waitingTickets.length,
    servingTickets: servingTickets.length,
    holdTickets: holdTickets.length,
    skippedTickets: skippedTickets.length,
    closedWithoutService: tickets.filter(t => t.queueClosedAt || t.queue_closed_at).length,
    cancelledTickets: tickets.filter(t => t.status === 'cancelled').length,
    averageWaitTime,
    averageServiceTime,
    efficiency,
    validWaitSamples: validWaitCount,
    validServiceSamples: validServiceCount,
    peakHour: peak.count > 0 ? peak.label : null,
    peakHourCount: peak.count
  };

  const totals = {
    ticketsIssued,
    completedTickets: completedTickets.length,
    waitingTickets: waitingTickets.length,
    servingTickets: servingTickets.length,
    holdTickets: holdTickets.length,
    skippedTickets: skippedTickets.length,
    closedWithoutService: tickets.filter(t => t.queueClosedAt || t.queue_closed_at).length,
    cancelledTickets: tickets.filter(t => t.status === 'cancelled').length,
    departmentTicketsIssued: departmentStats.reduce((s, d) => s + (d.ticketsIssued || 0), 0),
    departmentCompleted: departmentStats.reduce((s, d) => s + (d.served || 0), 0),
    counterTicketsServed: counterStats.reduce((s, c) => s + (c.ticketsServed || 0), 0)
  };

  return {
    summary,
    totals,
    departmentStats,
    counterStats,
    hourlyDistribution,
    priorityBreakdown,
    ticketRows,
    organization,
    filters,
    meta: {
      generatedAt,
      timezone: tz,
      dateRange: { start: start.toISOString(), end: end.toISOString() },
      truncated,
      ticketLimit: limit,
      ticketCount: ticketsIssued,
      reportTitle: 'Reports & Analytics'
    }
  };
}

function toDashboardPayload(dataset) {
  return {
    summary: dataset.summary,
    totals: dataset.totals,
    departmentStats: dataset.departmentStats,
    counterStats: dataset.counterStats,
    hourlyDistribution: dataset.hourlyDistribution,
    priorityBreakdown: dataset.priorityBreakdown,
    filters: dataset.filters,
    organization: {
      name: dataset.organization.name,
      logoUrl: dataset.organization.logoUrl
    },
    generatedAt: dataset.meta.generatedAt,
    dateRange: dataset.meta.dateRange,
    timezone: dataset.meta.timezone,
    truncated: dataset.meta.truncated,
    ticketLimit: dataset.meta.ticketLimit,
    ticketCount: dataset.meta.ticketCount
  };
}

function drawPdfTable(doc, columns, rows, opts = {}) {
  const startX = opts.startX || doc.page.margins.left;
  const pageBottom = doc.page.height - doc.page.margins.bottom - 24;
  const rowHeight = opts.rowHeight || 18;
  const headerHeight = opts.headerHeight || 20;
  const fontSize = opts.fontSize || 8;
  const totalWidth = columns.reduce((s, c) => s + c.width, 0);

  const drawHeader = () => {
    let x = startX;
    doc.save();
    doc.rect(startX, doc.y, totalWidth, headerHeight).fill('#0F172A');
    doc.fillColor('#FFFFFF').font('Helvetica-Bold').fontSize(fontSize);
    columns.forEach((col) => {
      doc.text(col.header, x + 3, doc.y + 5, { width: col.width - 6, ellipsis: true, lineBreak: false });
      x += col.width;
    });
    doc.restore();
    doc.y += headerHeight;
    doc.fillColor('#0F172A').font('Helvetica').fontSize(fontSize);
  };

  const ensureSpace = (needed) => {
    if (doc.y + needed > pageBottom) {
      doc.addPage();
      drawHeader();
    }
  };

  drawHeader();

  rows.forEach((row, idx) => {
    ensureSpace(rowHeight);
    let x = startX;
    if (idx % 2 === 0) {
      doc.save();
      doc.rect(startX, doc.y, totalWidth, rowHeight).fill('#F8FAFC');
      doc.restore();
    }
    doc.fillColor('#0F172A').font('Helvetica').fontSize(fontSize);
    columns.forEach((col) => {
      const raw = row[col.key];
      const text = raw === null || raw === undefined || raw === '' ? '—' : String(raw);
      doc.text(text, x + 3, doc.y + 4, {
        width: col.width - 6,
        ellipsis: true,
        lineBreak: false,
        align: col.align || 'left'
      });
      x += col.width;
    });
    doc.y += rowHeight;
  });
}

function addPdfPageNumbers(doc) {
  const range = doc.bufferedPageRange();
  for (let i = 0; i < range.count; i++) {
    doc.switchToPage(range.start + i);
    const label = `Page ${i + 1} of ${range.count}`;
    // Temporarily clear bottom margin so footer text does not trigger auto page breaks.
    const savedBottom = doc.page.margins.bottom;
    doc.page.margins.bottom = 0;
    doc.save();
    doc.font('Helvetica').fontSize(8).fillColor('#64748B');
    doc.text(
      label,
      doc.page.margins.left,
      doc.page.height - 28,
      {
        width: doc.page.width - doc.page.margins.left - doc.page.margins.right,
        align: 'center',
        lineBreak: false
      }
    );
    doc.restore();
    doc.page.margins.bottom = savedBottom;
  }
  return range.count;
}

async function generatePdfBuffer(dataset) {
  return new Promise((resolve, reject) => {
    try {
      const doc = new PDFDocument({
        size: 'A4',
        layout: 'landscape',
        margin: 36,
        bufferPages: true,
        info: {
          Title: `${dataset.organization.name} — ${dataset.meta.reportTitle}`,
          Author: dataset.organization.name,
          Creator: 'Organization QMS Analytics'
        }
      });
      const chunks = [];
      let pageCount = 0;
      doc.on('data', (c) => chunks.push(c));
      doc.on('error', reject);
      doc.on('end', () => {
        const buffer = Buffer.concat(chunks);
        buffer.pageCount = pageCount;
        resolve(buffer);
      });

      const { organization, filters, summary, meta, departmentStats, counterStats, hourlyDistribution, priorityBreakdown, totals } = dataset;
      const contentWidth = doc.page.width - doc.page.margins.left - doc.page.margins.right;

      // Header branding
      let textLeft = doc.page.margins.left;
      if (organization.logoPath) {
        try {
          doc.image(organization.logoPath, doc.page.margins.left, doc.page.margins.top, {
            fit: [48, 48]
          });
          textLeft += 58;
        } catch (_) { /* skip broken logo */ }
      }
      doc.font('Helvetica-Bold').fontSize(16).fillColor('#0F172A')
        .text(organization.name, textLeft, doc.page.margins.top, { width: contentWidth - (textLeft - doc.page.margins.left) });
      doc.font('Helvetica-Bold').fontSize(12).fillColor('#0284C7')
        .text(meta.reportTitle, textLeft, doc.y + 2, { width: contentWidth - 60 });
      doc.moveDown(0.4);

      doc.font('Helvetica').fontSize(9).fillColor('#334155');
      const metaLines = [
        `Reporting period: ${filters.periodLabel}`,
        `Filters: Department = ${filters.departmentName}; Counter = ${filters.counterName}; Aggregation = ${filters.reportType}`,
        `Timezone: ${filters.timezone}`,
        `Generated: ${new Date(meta.generatedAt).toLocaleString('en-GB', { timeZone: filters.timezone })}`,
        meta.truncated ? `Note: Results truncated at ${meta.ticketLimit} tickets` : null
      ].filter(Boolean);
      metaLines.forEach((line) => {
        doc.text(line, doc.page.margins.left, doc.y, { width: contentWidth });
      });
      doc.moveDown(0.6);

      // Summary KPIs
      doc.font('Helvetica-Bold').fontSize(11).fillColor('#0F172A').text('Executive Summary');
      doc.moveDown(0.3);
      const kpiCols = [
        { header: 'Metric', key: 'metric', width: 220 },
        { header: 'Value', key: 'value', width: 120, align: 'right' },
        { header: 'Notes', key: 'notes', width: 400 }
      ];
      const kpiRows = [
        { metric: 'Tickets Issued', value: summary.ticketsIssued, notes: 'Issued in selected period' },
        { metric: 'Completed Tickets', value: summary.completedTickets, notes: summary.efficiency !== null ? `${summary.efficiency}% completion` : '—' },
        { metric: 'Waiting Tickets', value: summary.waitingTickets, notes: 'Still waiting from period cohort' },
        { metric: 'Serving / Called', value: summary.servingTickets, notes: 'Active encounters' },
        { metric: 'On Hold', value: summary.holdTickets, notes: 'Held tokens' },
        { metric: 'Skipped', value: summary.skippedTickets, notes: 'Unresponsive tokens' },
        { metric: 'Closed without service', value: summary.closedWithoutService, notes: 'Pending queue cleared; history retained' },
        { metric: 'Average Wait (min)', value: summary.averageWaitTime !== null ? summary.averageWaitTime : '—', notes: `${summary.validWaitSamples || 0} samples` },
        { metric: 'Average Service (min)', value: summary.averageServiceTime !== null ? summary.averageServiceTime : '—', notes: `${summary.validServiceSamples || 0} samples` },
        { metric: 'Peak Arrival Hour', value: summary.peakHour || '—', notes: summary.peakHour ? `${summary.peakHourCount} tickets` : 'No arrivals' }
      ];
      drawPdfTable(doc, kpiCols, kpiRows);
      doc.moveDown(0.8);

      doc.font('Helvetica-Bold').fontSize(11).fillColor('#0F172A').text('Department Performance');
      doc.moveDown(0.3);
      drawPdfTable(doc, [
        { header: 'Department', key: 'name', width: 180 },
        { header: 'Issued', key: 'ticketsIssued', width: 70, align: 'right' },
        { header: 'Completed', key: 'served', width: 80, align: 'right' },
        { header: 'Avg Wait', key: 'avgWait', width: 80, align: 'right' },
        { header: 'Avg Service', key: 'avgService', width: 90, align: 'right' },
        { header: 'Efficiency %', key: 'efficiency', width: 90, align: 'right' }
      ], departmentStats.map((d) => ({
        name: d.name,
        ticketsIssued: d.ticketsIssued,
        served: d.served,
        avgWait: d.avgWait !== null ? d.avgWait : '—',
        avgService: d.avgService !== null ? d.avgService : '—',
        efficiency: d.efficiency !== null ? d.efficiency : '—'
      })).concat([{
        name: 'TOTAL',
        ticketsIssued: totals.departmentTicketsIssued,
        served: totals.departmentCompleted,
        avgWait: '—',
        avgService: '—',
        efficiency: '—'
      }]));
      doc.moveDown(0.8);

      doc.font('Helvetica-Bold').fontSize(11).fillColor('#0F172A').text('Counter Performance');
      doc.moveDown(0.3);
      drawPdfTable(doc, [
        { header: 'Counter #', key: 'counterNumber', width: 70 },
        { header: 'Workstation', key: 'name', width: 150 },
        { header: 'Department', key: 'departmentName', width: 140 },
        { header: 'Status', key: 'status', width: 80 },
        { header: 'Operator', key: 'operator', width: 120 },
        { header: 'Served', key: 'ticketsServed', width: 70, align: 'right' },
        { header: 'Avg Service', key: 'avgService', width: 90, align: 'right' }
      ], counterStats.map((c) => ({
        counterNumber: c.counterNumber ?? '—',
        name: c.name || '—',
        departmentName: c.departmentName || '—',
        status: c.status || 'offline',
        operator: c.operator || '—',
        ticketsServed: c.ticketsServed || 0,
        avgService: c.avgService !== null ? c.avgService : '—'
      })).concat([{
        counterNumber: '',
        name: 'TOTAL',
        departmentName: '',
        status: '',
        operator: '',
        ticketsServed: totals.counterTicketsServed,
        avgService: '—'
      }]));
      doc.moveDown(0.8);

      doc.font('Helvetica-Bold').fontSize(11).fillColor('#0F172A').text('Hourly Ticket Arrivals');
      doc.moveDown(0.3);
      drawPdfTable(doc, [
        { header: 'Hour', key: 'label', width: 120 },
        { header: 'Tickets Issued', key: 'count', width: 120, align: 'right' }
      ], hourlyDistribution.filter((h) => h.count > 0).length
        ? hourlyDistribution
        : [{ label: '—', count: 0 }]);
      doc.moveDown(0.8);

      doc.font('Helvetica-Bold').fontSize(11).fillColor('#0F172A').text('Priority Breakdown');
      doc.moveDown(0.3);
      drawPdfTable(doc, [
        { header: 'Priority', key: 'priority', width: 160 },
        { header: 'Count', key: 'count', width: 80, align: 'right' },
        { header: 'Percentage', key: 'percentage', width: 100, align: 'right' }
      ], (priorityBreakdown.length ? priorityBreakdown : [{ priority: '—', count: 0, percentage: 0 }])
        .map((p) => ({
          priority: p.priority,
          count: p.count,
          percentage: `${p.percentage}%`
        })));

      pageCount = addPdfPageNumbers(doc) || 1;
      doc.end();
    } catch (err) {
      reject(err);
    }
  });
}

async function generateXlsxBuffer(dataset) {
  let ExcelJS;
  try {
    ExcelJS = require('exceljs');
  } catch (e) {
    const detail = e && e.message ? e.message : 'unknown require error';
    const err = new Error(`Excel export unavailable: ${detail}`);
    err.code = 'EXCELJS_MISSING';
    err.status = 500;
    err.cause = e;
    throw err;
  }

  const workbook = new ExcelJS.Workbook();
  workbook.creator = dataset.organization.name;
  workbook.created = new Date(dataset.meta.generatedAt);
  workbook.modified = new Date(dataset.meta.generatedAt);

  const { organization, filters, summary, meta, departmentStats, counterStats, hourlyDistribution, priorityBreakdown, ticketRows, totals } = dataset;

  // Cover / Summary sheet
  const summarySheet = workbook.addWorksheet('Summary', {
    views: [{ state: 'frozen', ySplit: 1 }]
  });
  summarySheet.columns = [
    { header: 'Field', key: 'field', width: 28 },
    { header: 'Value', key: 'value', width: 48 }
  ];
  summarySheet.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };
  summarySheet.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F172A' } };

  const coverRows = [
    ['Organization', organization.name],
    ['Report Title', meta.reportTitle],
    ['Reporting Period', filters.periodLabel],
    ['Start Date', filters.startDate || ''],
    ['End Date', filters.endDate || ''],
    ['Department Filter', filters.departmentName],
    ['Counter Filter', filters.counterName],
    ['Aggregation', filters.reportType],
    ['Timezone', filters.timezone],
    ['Generated At', new Date(meta.generatedAt)],
    ['Tickets Issued', summary.ticketsIssued],
    ['Completed Tickets', summary.completedTickets],
    ['Waiting Tickets', summary.waitingTickets],
    ['Serving / Called', summary.servingTickets],
    ['On Hold', summary.holdTickets],
    ['Skipped', summary.skippedTickets],
    ['Closed without service', summary.closedWithoutService],
    ['Cancelled (including closed without service)', summary.cancelledTickets],
    ['Average Wait (min)', summary.averageWaitTime],
    ['Average Service (min)', summary.averageServiceTime],
    ['Completion Efficiency (%)', summary.efficiency],
    ['Peak Arrival Hour', summary.peakHour || ''],
    ['Peak Hour Ticket Count', summary.peakHourCount || 0],
    ['Truncated', meta.truncated ? 'Yes' : 'No']
  ];
  coverRows.forEach(([field, value]) => {
    const row = summarySheet.addRow({
      field: sanitizeFormulaText(field),
      value: typeof value === 'string' ? sanitizeFormulaText(value) : value
    });
    if (value instanceof Date) {
      row.getCell(2).numFmt = 'yyyy-mm-dd hh:mm:ss';
    } else if (typeof value === 'number') {
      row.getCell(2).numFmt = Number.isInteger(value) ? '0' : '0.0';
    }
  });
  summarySheet.autoFilter = { from: 'A1', to: 'B1' };

  const deptSheet = workbook.addWorksheet('Departments', { views: [{ state: 'frozen', ySplit: 1 }] });
  deptSheet.columns = [
    { header: 'Department', key: 'name', width: 28 },
    { header: 'Code', key: 'code', width: 12 },
    { header: 'Tickets Issued', key: 'ticketsIssued', width: 16 },
    { header: 'Completed', key: 'served', width: 12 },
    { header: 'Avg Wait (min)', key: 'avgWait', width: 16 },
    { header: 'Avg Service (min)', key: 'avgService', width: 18 },
    { header: 'Efficiency (%)', key: 'efficiency', width: 14 }
  ];
  styleHeader(deptSheet);
  departmentStats.forEach((d) => {
    const row = deptSheet.addRow({
      name: sanitizeFormulaText(d.name),
      code: sanitizeFormulaText(d.code || ''),
      ticketsIssued: d.ticketsIssued || 0,
      served: d.served || 0,
      avgWait: d.avgWait,
      avgService: d.avgService,
      efficiency: d.efficiency
    });
    ['avgWait', 'avgService'].forEach((k) => { if (row.getCell(k).value !== null) row.getCell(k).numFmt = '0.0'; });
  });
  deptSheet.addRow({
    name: 'TOTAL',
    code: '',
    ticketsIssued: totals.departmentTicketsIssued,
    served: totals.departmentCompleted,
    avgWait: null,
    avgService: null,
    efficiency: null
  }).font = { bold: true };
  deptSheet.autoFilter = {
    from: { row: 1, column: 1 },
    to: { row: 1, column: 7 }
  };

  const cntSheet = workbook.addWorksheet('Counters', { views: [{ state: 'frozen', ySplit: 1 }] });
  cntSheet.columns = [
    { header: 'Counter #', key: 'counterNumber', width: 12 },
    { header: 'Workstation', key: 'name', width: 24 },
    { header: 'Department', key: 'departmentName', width: 22 },
    { header: 'Status', key: 'status', width: 12 },
    { header: 'Operator', key: 'operator', width: 20 },
    { header: 'Tickets Served', key: 'ticketsServed', width: 16 },
    { header: 'Avg Service (min)', key: 'avgService', width: 18 }
  ];
  styleHeader(cntSheet);
  counterStats.forEach((c) => {
    const row = cntSheet.addRow({
      counterNumber: c.counterNumber ?? '',
      name: sanitizeFormulaText(c.name || ''),
      departmentName: sanitizeFormulaText(c.departmentName || ''),
      status: sanitizeFormulaText(c.status || ''),
      operator: sanitizeFormulaText(c.operator || ''),
      ticketsServed: c.ticketsServed || 0,
      avgService: c.avgService
    });
    if (row.getCell('avgService').value !== null) row.getCell('avgService').numFmt = '0.0';
  });
  cntSheet.addRow({
    counterNumber: '',
    name: 'TOTAL',
    departmentName: '',
    status: '',
    operator: '',
    ticketsServed: totals.counterTicketsServed,
    avgService: null
  }).font = { bold: true };
  cntSheet.autoFilter = {
    from: { row: 1, column: 1 },
    to: { row: 1, column: 7 }
  };

  const hourSheet = workbook.addWorksheet('Hourly', { views: [{ state: 'frozen', ySplit: 1 }] });
  hourSheet.columns = [
    { header: 'Hour', key: 'label', width: 14 },
    { header: 'Hour (0-23)', key: 'hour', width: 12 },
    { header: 'Tickets Issued', key: 'count', width: 16 }
  ];
  styleHeader(hourSheet);
  hourlyDistribution.forEach((h) => hourSheet.addRow(h));
  hourSheet.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: 3 } };

  const priSheet = workbook.addWorksheet('Priorities', { views: [{ state: 'frozen', ySplit: 1 }] });
  priSheet.columns = [
    { header: 'Priority', key: 'priority', width: 18 },
    { header: 'Count', key: 'count', width: 12 },
    { header: 'Percentage', key: 'percentage', width: 12 }
  ];
  styleHeader(priSheet);
  priorityBreakdown.forEach((p) => {
    priSheet.addRow({
      priority: sanitizeFormulaText(p.priority),
      count: p.count,
      percentage: p.percentage
    });
  });
  priSheet.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: 3 } };

  const ticketSheet = workbook.addWorksheet('Tickets', { views: [{ state: 'frozen', ySplit: 1 }] });
  ticketSheet.columns = [
    { header: 'Ticket #', key: 'ticketNumber', width: 12 },
    { header: 'Status', key: 'status', width: 12 },
    { header: 'Priority', key: 'priority', width: 12 },
    { header: 'Department', key: 'department', width: 22 },
    { header: 'Counter', key: 'counter', width: 18 },
    { header: 'Generated At', key: 'generatedAt', width: 22 },
    { header: 'Called At', key: 'calledAt', width: 22 },
    { header: 'Served At', key: 'servedAt', width: 22 },
    { header: 'Completed At', key: 'completedAt', width: 22 },
    { header: 'Wait (min)', key: 'waitMinutes', width: 12 },
    { header: 'Service (min)', key: 'serviceMinutes', width: 14 }
  ];
  styleHeader(ticketSheet);
  ticketRows.forEach((t) => {
    const row = ticketSheet.addRow({
      ticketNumber: sanitizeFormulaText(t.ticketNumber),
      status: sanitizeFormulaText(t.status),
      priority: sanitizeFormulaText(t.priority),
      department: sanitizeFormulaText(t.department),
      counter: sanitizeFormulaText(t.counter),
      generatedAt: t.generatedAt ? new Date(t.generatedAt) : null,
      calledAt: t.calledAt ? new Date(t.calledAt) : null,
      servedAt: t.servedAt ? new Date(t.servedAt) : null,
      completedAt: t.completedAt ? new Date(t.completedAt) : null,
      waitMinutes: t.waitMinutes,
      serviceMinutes: t.serviceMinutes
    });
    ['generatedAt', 'calledAt', 'servedAt', 'completedAt'].forEach((k) => {
      if (row.getCell(k).value) row.getCell(k).numFmt = 'yyyy-mm-dd hh:mm:ss';
    });
    ['waitMinutes', 'serviceMinutes'].forEach((k) => {
      if (row.getCell(k).value !== null && row.getCell(k).value !== undefined) {
        row.getCell(k).numFmt = '0.0';
      }
    });
  });
  if (ticketRows.length > 0) {
    ticketSheet.autoFilter = {
      from: { row: 1, column: 1 },
      to: { row: 1, column: 11 }
    };
  }

  const buffer = await workbook.xlsx.writeBuffer();
  return Buffer.from(buffer);
}

function styleHeader(sheet) {
  const row = sheet.getRow(1);
  row.font = { bold: true, color: { argb: 'FFFFFFFF' } };
  row.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F172A' } };
  row.alignment = { vertical: 'middle' };
}

module.exports = {
  REPORTING_TZ_DEFAULT,
  TICKET_SOFT_LIMIT,
  isValidTimestamp,
  calculateDurationMinutes,
  parseZonedDayBoundary,
  sanitizeFormulaText,
  buildReportDataset,
  toDashboardPayload,
  generatePdfBuffer,
  generateXlsxBuffer,
  loadOrganization
};
