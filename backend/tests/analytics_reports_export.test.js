/**
 * Isolated Reports & Analytics verification:
 * - Date boundary / duration helpers
 * - Formula-injection sanitization
 * - PDF + Excel generation against fixture dataset (no production DB writes)
 * - Dashboard payload consistency with export source
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const reportService = require('../services/analyticsReportService');

const OUT_DIR = path.join(__dirname, '..', '..', 'scratch', 'analytics_export_verify');
fs.mkdirSync(OUT_DIR, { recursive: true });

const {
  parseZonedDayBoundary,
  calculateDurationMinutes,
  sanitizeFormulaText,
  toDashboardPayload,
  generatePdfBuffer,
  generateXlsxBuffer
} = reportService;

function buildFixtureDataset() {
  const start = parseZonedDayBoundary('2026-09-18', false, 'Asia/Karachi');
  const end = parseZonedDayBoundary('2026-09-18', true, 'Asia/Karachi');
  assert.ok(start && end);

  const tickets = [
    {
      ticketNumber: 'P001',
      status: 'completed',
      priority: 'Normal',
      department: { name: 'Pharmacy' },
      assignedCounter: { name: 'Counter 1' },
      generatedAt: '2026-09-17T23:50:00.000Z',
      calledAt: '2026-09-18T00:05:00.000Z',
      servedAt: '2026-09-18T00:06:00.000Z',
      completedAt: '2026-09-18T00:20:00.000Z',
      waitMinutes: 15,
      serviceMinutes: 14
    },
    {
      ticketNumber: '=HYPERLINK("http://evil")',
      status: 'completed',
      priority: 'Urgent',
      department: { name: '+Reception' },
      assignedCounter: { name: '@Desk' },
      generatedAt: '2026-09-18T09:00:00.000Z',
      calledAt: '2026-09-18T09:00:00.000Z',
      servedAt: '2026-09-18T09:00:00.000Z',
      completedAt: '2026-09-18T09:00:00.000Z',
      waitMinutes: 0,
      serviceMinutes: 0
    },
    {
      ticketNumber: 'P002',
      status: 'waiting',
      priority: 'Normal',
      department: { name: 'Pharmacy' },
      assignedCounter: { name: '' },
      generatedAt: '2026-09-18T10:15:00.000Z',
      calledAt: null,
      servedAt: null,
      completedAt: null,
      waitMinutes: null,
      serviceMinutes: null
    }
  ];

  const departmentStats = [
    { name: 'Pharmacy', code: 'PH', ticketsIssued: 2, served: 1, avgWait: 15, avgService: 14, efficiency: 50 },
    { name: 'Reception', code: 'RC', ticketsIssued: 1, served: 1, avgWait: 0, avgService: 0, efficiency: 100 }
  ];
  const counterStats = [
    { counterNumber: 1, name: 'Counter 1', departmentName: 'Pharmacy', status: 'active', operator: 'Alice', ticketsServed: 1, avgService: 14 }
  ];
  const hourlyDistribution = Array.from({ length: 24 }, (_, hour) => ({
    hour,
    count: hour === 5 || hour === 14 ? 1 : (hour === 15 ? 1 : 0),
    label: `${((hour + 11) % 12) + 1}:00 ${hour >= 12 ? 'PM' : 'AM'}`
  }));

  return {
    summary: {
      ticketsIssued: 3,
      completedTickets: 2,
      waitingTickets: 1,
      servingTickets: 0,
      holdTickets: 0,
      skippedTickets: 0,
      averageWaitTime: 7.5,
      averageServiceTime: 7,
      efficiency: 67,
      validWaitSamples: 2,
      validServiceSamples: 2,
      peakHour: '5:00 AM',
      peakHourCount: 1
    },
    totals: {
      ticketsIssued: 3,
      completedTickets: 2,
      waitingTickets: 1,
      servingTickets: 0,
      holdTickets: 0,
      skippedTickets: 0,
      departmentTicketsIssued: 3,
      departmentCompleted: 2,
      counterTicketsServed: 1
    },
    departmentStats,
    counterStats,
    hourlyDistribution,
    priorityBreakdown: [
      { priority: 'Normal', count: 2, percentage: 67 },
      { priority: 'Urgent', count: 1, percentage: 33 }
    ],
    ticketRows: tickets,
    organization: { name: 'Test Hospital QMS', logoUrl: '', logoPath: null },
    filters: {
      startDate: '2026-09-18',
      endDate: '2026-09-18',
      department: 'all',
      departmentName: 'All Departments',
      counter: 'all',
      counterName: 'All Counters',
      reportType: 'daily',
      timezone: 'Asia/Karachi',
      periodLabel: '2026-09-18'
    },
    meta: {
      generatedAt: new Date().toISOString(),
      timezone: 'Asia/Karachi',
      dateRange: { start: start.toISOString(), end: end.toISOString() },
      truncated: false,
      ticketLimit: 5000,
      ticketCount: 3,
      reportTitle: 'Reports & Analytics'
    }
  };
}

async function main() {
  console.log('=== analytics_reports_export.test.js ===');

  // Date parsing
  const ymd = parseZonedDayBoundary('2026-10-12', false, 'Asia/Karachi');
  const iso = parseZonedDayBoundary('2026-10-12T16:00:00.000Z', false, 'Asia/Karachi');
  assert.ok(ymd && iso);
  assert.strictEqual(ymd.toISOString(), iso.toISOString());
  assert.strictEqual(parseZonedDayBoundary('bad', false), null);
  console.log('PASS date boundary parsing');

  // Durations
  assert.strictEqual(calculateDurationMinutes('2026-09-18T09:00:00.000Z', '2026-09-18T09:00:00.000Z'), 0);
  assert.strictEqual(calculateDurationMinutes('2026-09-18T09:00:00.000Z', '2026-09-18T09:10:00.000Z'), 10);
  assert.strictEqual(calculateDurationMinutes(null, '2026-09-18T09:10:00.000Z'), null);
  assert.strictEqual(calculateDurationMinutes('2026-09-18T09:10:00.000Z', '2026-09-18T09:00:00.000Z'), null);
  console.log('PASS duration calculations (incl. zero)');

  // Formula sanitization
  assert.strictEqual(sanitizeFormulaText('=1+1'), "'=1+1");
  assert.strictEqual(sanitizeFormulaText('+cmd'), "'+cmd");
  assert.strictEqual(sanitizeFormulaText('-1'), "'-1");
  assert.strictEqual(sanitizeFormulaText('@SUM'), "'@SUM");
  assert.strictEqual(sanitizeFormulaText('Normal'), 'Normal');
  console.log('PASS formula-like text sanitization');

  const dataset = buildFixtureDataset();
  const dashboard = toDashboardPayload(dataset);
  assert.strictEqual(dashboard.summary.ticketsIssued, dataset.summary.ticketsIssued);
  assert.strictEqual(dashboard.summary.averageWaitTime, dataset.summary.averageWaitTime);
  assert.strictEqual(dashboard.departmentStats.length, dataset.departmentStats.length);
  assert.strictEqual(dashboard.timezone, 'Asia/Karachi');
  console.log('PASS dashboard payload mirrors export dataset');

  // Empty dataset PDF/XLSX
  const emptyDataset = {
    ...dataset,
    summary: {
      ...dataset.summary,
      ticketsIssued: 0,
      completedTickets: 0,
      waitingTickets: 0,
      servingTickets: 0,
      holdTickets: 0,
      skippedTickets: 0,
      averageWaitTime: null,
      averageServiceTime: null,
      efficiency: null,
      peakHour: null,
      peakHourCount: 0,
      validWaitSamples: 0,
      validServiceSamples: 0
    },
    totals: {
      ...dataset.totals,
      ticketsIssued: 0,
      completedTickets: 0,
      departmentTicketsIssued: 0,
      departmentCompleted: 0,
      counterTicketsServed: 0
    },
    departmentStats: [],
    counterStats: [],
    hourlyDistribution: Array.from({ length: 24 }, (_, hour) => ({ hour, count: 0, label: String(hour) })),
    priorityBreakdown: [],
    ticketRows: [],
    meta: { ...dataset.meta, ticketCount: 0 }
  };

  const emptyPdf = await generatePdfBuffer(emptyDataset);
  assert.ok(Buffer.isBuffer(emptyPdf) && emptyPdf.length > 500);
  assert.ok(emptyPdf.slice(0, 4).toString() === '%PDF');
  assert.ok((emptyPdf.pageCount || 0) >= 1, 'empty PDF has at least 1 page');
  fs.writeFileSync(path.join(OUT_DIR, 'empty-report.pdf'), emptyPdf);
  console.log('PASS empty PDF generation', emptyPdf.length, 'bytes', 'pages=', emptyPdf.pageCount);

  const emptyXlsx = await generateXlsxBuffer(emptyDataset);
  assert.ok(Buffer.isBuffer(emptyXlsx) && emptyXlsx.length > 500);
  // xlsx is a zip
  assert.strictEqual(emptyXlsx[0], 0x50);
  assert.strictEqual(emptyXlsx[1], 0x4b);
  fs.writeFileSync(path.join(OUT_DIR, 'empty-report.xlsx'), emptyXlsx);
  console.log('PASS empty Excel generation', emptyXlsx.length, 'bytes');

  // Populated + formula-like text
  const pdf = await generatePdfBuffer(dataset);
  assert.ok(pdf.slice(0, 4).toString() === '%PDF');
  assert.ok((pdf.pageCount || 0) >= 1, 'fixture PDF has pages');
  fs.writeFileSync(path.join(OUT_DIR, 'fixture-report.pdf'), pdf);
  console.log('PASS fixture PDF generation', pdf.length, 'bytes', 'pages=', pdf.pageCount);

  const xlsx = await generateXlsxBuffer(dataset);
  assert.ok(xlsx[0] === 0x50 && xlsx[1] === 0x4b);
  fs.writeFileSync(path.join(OUT_DIR, 'fixture-report.xlsx'), xlsx);

  // Inspect workbook sheets + formula protection via ExcelJS
  const ExcelJS = require('exceljs');
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(xlsx);
  const sheetNames = wb.worksheets.map((s) => s.name);
  assert.deepStrictEqual(
    sheetNames.sort(),
    ['Counters', 'Departments', 'Hourly', 'Priorities', 'Summary', 'Tickets'].sort()
  );
  const ticketsSheet = wb.getWorksheet('Tickets');
  assert.ok(ticketsSheet);
  assert.ok(ticketsSheet.autoFilter, 'Tickets sheet has autoFilter');
  const formulaCell = ticketsSheet.getRow(3).getCell(1).value; // second data row (=HYPERLINK…)
  assert.ok(
    String(formulaCell).startsWith("'=") || String(formulaCell).startsWith("'"),
    `formula-like ticket number protected, got: ${formulaCell}`
  );
  const dateCell = ticketsSheet.getRow(2).getCell(6).value;
  assert.ok(dateCell instanceof Date || dateCell === null || typeof dateCell === 'object');
  console.log('PASS Excel sheets, filters, typed values, formula protection');

  // Large-ish dataset stress (not huge — keeps test fast)
  const largeRows = Array.from({ length: 250 }, (_, i) => ({
    ticketNumber: `T${String(i).padStart(4, '0')}`,
    status: i % 5 === 0 ? 'waiting' : 'completed',
    priority: i % 3 === 0 ? 'Urgent' : 'Normal',
    department: 'Pharmacy',
    counter: 'Counter 1',
    generatedAt: new Date(Date.UTC(2026, 8, 18, 4 + (i % 10), i % 60)).toISOString(),
    calledAt: new Date(Date.UTC(2026, 8, 18, 4 + (i % 10), (i % 60) + 5)).toISOString(),
    servedAt: new Date(Date.UTC(2026, 8, 18, 4 + (i % 10), (i % 60) + 6)).toISOString(),
    completedAt: new Date(Date.UTC(2026, 8, 18, 4 + (i % 10), (i % 60) + 15)).toISOString(),
    waitMinutes: 5,
    serviceMinutes: 9
  }));
  const largeDataset = {
    ...dataset,
    summary: { ...dataset.summary, ticketsIssued: largeRows.length, completedTickets: largeRows.filter(r => r.status === 'completed').length },
    ticketRows: largeRows,
    meta: { ...dataset.meta, ticketCount: largeRows.length }
  };
  const largePdf = await generatePdfBuffer(largeDataset);
  const largeXlsx = await generateXlsxBuffer(largeDataset);
  fs.writeFileSync(path.join(OUT_DIR, 'large-report.pdf'), largePdf);
  fs.writeFileSync(path.join(OUT_DIR, 'large-report.xlsx'), largeXlsx);
  assert.ok(largePdf.length > pdf.length);
  assert.ok(largeXlsx.length > xlsx.length);
  console.log('PASS large dataset PDF/Excel', largePdf.length, largeXlsx.length);

  console.log('\nArtifacts written to', OUT_DIR);
  console.log('✅ analytics_reports_export.test.js passed');
}

main().catch((err) => {
  console.error('❌ FAIL', err);
  process.exit(1);
});
