import React, { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import {
  BarChart3,
  Clock,
  Users,
  UserCheck,
  UserX,
  Calendar,
  Printer,
  RefreshCw,
  Building2,
  Monitor,
  CheckCircle2,
  AlertTriangle,
  Layers,
  PieChart,
  Activity,
  Copy,
  Check,
  Search,
  Timer,
  Ticket,
  ChevronDown,
  AlertCircle,
  FileText,
  FileSpreadsheet,
  ChevronLeft,
  ChevronRight
} from 'lucide-react';
import { adminService } from '../services/adminService';
import { feedbackService } from '../services/feedbackService';
import { useSettings } from '../context/SettingsContext';
import FeedbackDashboard from './feedback/FeedbackDashboard';
import FeedbackResponsesTable from './feedback/FeedbackResponsesTable';
import './feedback/FeedbackManagement.css';
import '../styles/ReportsTab.css';

const DATE_PRESETS = [
  { label: 'Today', key: 'today' },
  { label: 'Yesterday', key: 'yesterday' },
  { label: 'Last 7 Days', key: '7days' },
  { label: 'Last 30 Days', key: '30days' },
  { label: 'This Month', key: 'month' }
];

const TABLE_PAGE_SIZE = 10;

const ReportsTab = () => {
  const { settings } = useSettings();
  const reportingTimezone = settings?.timezone || 'Asia/Karachi';
  const orgName = settings?.hospitalName?.trim() || 'Queue Management System';
  const orgLogo = settings?.hospitalLogo || '';

  // Calendar day in configured branch timezone (YYYY-MM-DD)
  const getLocalDateString = (d = new Date()) => {
    try {
      return new Intl.DateTimeFormat('en-CA', {
        timeZone: reportingTimezone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit'
      }).format(d);
    } catch (e) {
      const year = d.getFullYear();
      const month = String(d.getMonth() + 1).padStart(2, '0');
      const day = String(d.getDate()).padStart(2, '0');
      return `${year}-${month}-${day}`;
    }
  };

  const detectedTimezone = reportingTimezone;

  // Filters State
  const [filters, setFilters] = useState(() => {
    const today = getLocalDateString();
    return {
      startDate: today,
      endDate: today,
      department: 'all',
      counter: 'all',
      reportType: 'daily'
    };
  });

  const [activePreset, setActivePreset] = useState('today');
  const [datePopoverOpen, setDatePopoverOpen] = useState(false);
  const [customStart, setCustomStart] = useState(() => getLocalDateString());
  const [customEnd, setCustomEnd] = useState(() => getLocalDateString());

  // Sub-Navigation Tabs
  const [activeViewTab, setActiveViewTab] = useState('overview'); // 'overview' | 'departments' | 'counters' | 'wait-times' | 'tickets' | 'feedback'
  const [feedbackSubView, setFeedbackSubView] = useState('summary'); // 'summary' | 'responses'
  const [feedbackServices, setFeedbackServices] = useState([]);
  const [feedbackQuestionnaires, setFeedbackQuestionnaires] = useState([]);
  const [feedbackFilters, setFeedbackFilters] = useState(() => {
    const today = getLocalDateString();
    const past30 = getLocalDateString(new Date(Date.now() - 29 * 24 * 60 * 60 * 1000));
    return {
      startDate: past30,
      endDate: today,
      departmentId: 'all',
      serviceId: 'all',
      questionnaireId: 'all',
      channel: 'all'
    };
  });

  useEffect(() => {
    if (activeViewTab !== 'feedback') return;
    let active = true;
    Promise.all([
      feedbackService.listServices('all', 'all').catch(() => ({ services: [] })),
      feedbackService.listQuestionnaires({ includeInactive: 'true' }).catch(() => ({ questionnaires: [] }))
    ]).then(([svcRes, qRes]) => {
      if (!active) return;
      setFeedbackServices(svcRes?.services || []);
      setFeedbackQuestionnaires(qRes?.questionnaires || []);
    });
    return () => { active = false; };
  }, [activeViewTab]);

  // Data & Status State
  const [reportData, setReportData] = useState(null);
  const [departments, setDepartments] = useState([]);
  const [counters, setCounters] = useState([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const [copiedSummary, setCopiedSummary] = useState(false);
  const [searchFilter, setSearchFilter] = useState('');
  const [hoveredHour, setHoveredHour] = useState(null);
  const [exportingFormat, setExportingFormat] = useState(null); // 'pdf' | 'xlsx' | null
  const [exportError, setExportError] = useState(null);
  const [deptPage, setDeptPage] = useState(1);
  const [counterPage, setCounterPage] = useState(1);
  const [printMode, setPrintMode] = useState(false);
  const exportLockRef = useRef(false);

  const datePickerRef = useRef(null);
  const printRootRef = useRef(null);

  // Close date popover on outside click
  useEffect(() => {
    const handleClickOutside = (e) => {
      if (datePickerRef.current && !datePickerRef.current.contains(e.target)) {
        setDatePopoverOpen(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  useEffect(() => {
    setDeptPage(1);
    setCounterPage(1);
  }, [searchFilter, activeViewTab]);

  useEffect(() => {
    const onBeforePrint = () => setPrintMode(true);
    const onAfterPrint = () => setPrintMode(false);
    window.addEventListener('beforeprint', onBeforePrint);
    window.addEventListener('afterprint', onAfterPrint);
    return () => {
      window.removeEventListener('beforeprint', onBeforePrint);
      window.removeEventListener('afterprint', onAfterPrint);
    };
  }, []);

  // Helper date preset calculators (Karachi calendar days)
  const calculatePresetDates = useCallback((presetKey) => {
    const today = new Date();
    const todayStr = getLocalDateString(today);
    switch (presetKey) {
      case 'today': {
        return { startDate: todayStr, endDate: todayStr, reportType: 'daily' };
      }
      case 'yesterday': {
        const yest = new Date(today.getTime() - 24 * 60 * 60 * 1000);
        const d = getLocalDateString(yest);
        return { startDate: d, endDate: d, reportType: 'daily' };
      }
      case '7days': {
        const past7 = new Date(today.getTime() - 6 * 24 * 60 * 60 * 1000);
        return { startDate: getLocalDateString(past7), endDate: todayStr, reportType: 'weekly' };
      }
      case '30days': {
        const past30 = new Date(today.getTime() - 29 * 24 * 60 * 60 * 1000);
        return { startDate: getLocalDateString(past30), endDate: todayStr, reportType: 'monthly' };
      }
      case 'month': {
        const [y, m] = todayStr.split('-').map(Number);
        const firstOfMonth = `${y}-${String(m).padStart(2, '0')}-01`;
        return { startDate: firstOfMonth, endDate: todayStr, reportType: 'monthly' };
      }
      default:
        return null;
    }
  }, []);

  const handleApplyPreset = (presetKey) => {
    setActivePreset(presetKey);
    const dates = calculatePresetDates(presetKey);
    if (dates) {
      setFilters(prev => ({
        ...prev,
        ...dates
      }));
      setCustomStart(dates.startDate);
      setCustomEnd(dates.endDate);
      setDatePopoverOpen(false);
    }
  };

  const handleApplyCustomDates = () => {
    if (customStart && customEnd) {
      if (customStart > customEnd) {
        setError('Start date must be on or before end date.');
        return;
      }
      setActivePreset('custom');
      setFilters(prev => ({
        ...prev,
        startDate: customStart,
        endDate: customEnd
      }));
      setDatePopoverOpen(false);
    }
  };

  // Format date range string for filter button (e.g. "18 Sep 2026" or "12 Sep 2026 – 18 Sep 2026")
  const dateRangeDisplayStr = useMemo(() => {
    const formatDisplay = (dStr) => {
      if (!dStr) return '';
      const [y, m, d] = dStr.split('-').map(Number);
      const dt = new Date(y, m - 1, d);
      return dt.toLocaleDateString('en-US', { day: 'numeric', month: 'short', year: 'numeric' });
    };
    if (filters.startDate === filters.endDate) {
      return formatDisplay(filters.startDate);
    }
    return `${formatDisplay(filters.startDate)} – ${formatDisplay(filters.endDate)}`;
  }, [filters.startDate, filters.endDate]);

  // Load supplemental metadata (departments, counters)
  const loadMetadata = async () => {
    try {
      const [depts, cnts] = await Promise.allSettled([
        adminService.getDepartments(),
        adminService.getCounters()
      ]);
      if (depts.status === 'fulfilled' && Array.isArray(depts.value)) {
        setDepartments(depts.value);
      }
      if (cnts.status === 'fulfilled' && Array.isArray(cnts.value)) {
        setCounters(cnts.value);
      }
    } catch (err) {
      console.warn('Metadata fetch non-blocking warning:', err);
    }
  };

  // Generate Report query
  const generateReport = async () => {
    try {
      setLoading(true);
      setError(null);
      setExportError(null);

      if (filters.startDate && filters.endDate && filters.startDate > filters.endDate) {
        setError('Start date must be on or before end date.');
        setReportData(null);
        return;
      }

      const reportRes = await adminService.generateReport({
        ...filters,
        timezone: detectedTimezone
      });

      setReportData(reportRes);
      setDeptPage(1);
      setCounterPage(1);
    } catch (err) {
      console.error('Error generating clinical report:', err);
      const msg = err?.status === 401 || err?.status === 403
        ? 'You are not authorized to view analytics reports.'
        : (err?.message || 'Unable to load clinical report dataset. Please verify connection and retry.');
      setError(msg);
      setReportData(null);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadMetadata();
    generateReport();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Clean data representation with strict metric accuracy (authoritative values from API)
  const summary = useMemo(() => {
    const s = reportData?.summary || {};
    const ticketsIssued = Number(s.ticketsIssued ?? s.totalPatients ?? 0);
    const completedTickets = Number(s.completedTickets ?? s.servedPatients ?? 0);
    const waitingTickets = Number(s.waitingTickets ?? 0);
    const servingTickets = Number(s.servingTickets ?? 0);
    const holdTickets = Number(s.holdTickets ?? 0);
    const skippedTickets = Number(s.skippedTickets ?? 0);

    const averageWaitTime = (typeof s.averageWaitTime === 'number') ? s.averageWaitTime : null;
    const averageServiceTime = (typeof s.averageServiceTime === 'number') ? s.averageServiceTime : null;
    const efficiency = (ticketsIssued > 0 && typeof s.efficiency === 'number') ? s.efficiency : null;

    return {
      ticketsIssued,
      completedTickets,
      waitingTickets,
      servingTickets,
      holdTickets,
      skippedTickets,
      averageWaitTime,
      averageServiceTime,
      efficiency
    };
  }, [reportData]);

  // 24-Hour distribution
  const hourlyDistribution = useMemo(() => {
    if (Array.isArray(reportData?.hourlyDistribution) && reportData.hourlyDistribution.length === 24) {
      return reportData.hourlyDistribution;
    }
    return Array.from({ length: 24 }, (_, i) => ({ hour: i, count: 0 }));
  }, [reportData]);

  const maxHourlyCount = useMemo(() => {
    const counts = hourlyDistribution.map(h => Number(h.count || 0));
    return Math.max(...counts, 1);
  }, [hourlyDistribution]);

  const chartYTicks = useMemo(() => {
    const max = maxHourlyCount;
    const step = max <= 10 ? 2 : max <= 50 ? 10 : max <= 200 ? 25 : Math.ceil(max / 5 / 10) * 10 || 1;
    const top = Math.ceil(max / step) * step || step;
    const ticks = [];
    for (let v = top; v >= 0; v -= step) ticks.push(v);
    if (ticks[ticks.length - 1] !== 0) ticks.push(0);
    return ticks;
  }, [maxHourlyCount]);

  // Peak Hour calculation
  const peakHourData = useMemo(() => {
    let max = 0;
    let peakHour = null;
    hourlyDistribution.forEach(h => {
      const c = Number(h.count || 0);
      if (c > max) {
        max = c;
        peakHour = h.hour;
      }
    });

    if (peakHour === null || max === 0) {
      return { hourStr: null, count: 0 };
    }

    const ampm = peakHour >= 12 ? 'PM' : 'AM';
    const displayHr = peakHour % 12 === 0 ? 12 : peakHour % 12;
    return {
      hourStr: `${displayHr}:00 ${ampm}`,
      count: max,
      rawHour: peakHour
    };
  }, [hourlyDistribution]);

  // Priority Breakdown
  const priorityBreakdown = useMemo(() => {
    return Array.isArray(reportData?.priorityBreakdown) ? reportData.priorityBreakdown : [];
  }, [reportData]);

  // Department Stats
  const departmentStats = useMemo(() => {
    if (Array.isArray(reportData?.departmentStats) && reportData.departmentStats.length > 0) {
      return reportData.departmentStats;
    }
    // If report response didn't include departments yet, render loaded departments with 0
    return departments.map(d => ({
      id: d.id || d._id,
      name: d.name,
      code: d.code,
      ticketsIssued: 0,
      served: 0,
      avgWait: null,
      avgService: null,
      efficiency: null
    }));
  }, [reportData, departments]);

  // Filtered department list for table search
  const filteredDeptStats = useMemo(() => {
    if (!searchFilter.trim()) return departmentStats;
    const q = searchFilter.toLowerCase();
    return departmentStats.filter(d => (d.name || '').toLowerCase().includes(q) || (d.code || '').toLowerCase().includes(q));
  }, [departmentStats, searchFilter]);

  const pagedDeptStats = useMemo(() => {
    if (printMode) return filteredDeptStats;
    const start = (deptPage - 1) * TABLE_PAGE_SIZE;
    return filteredDeptStats.slice(start, start + TABLE_PAGE_SIZE);
  }, [filteredDeptStats, deptPage, printMode]);

  const deptPageCount = Math.max(1, Math.ceil(filteredDeptStats.length / TABLE_PAGE_SIZE));

  // Counter Stats
  const counterStats = useMemo(() => {
    if (Array.isArray(reportData?.counterStats) && reportData.counterStats.length > 0) {
      return reportData.counterStats;
    }
    return counters.map(c => {
      const deptName = typeof c.department === 'object' && c.department ? c.department.name : (c.departmentName || 'General');
      return {
        id: c.id,
        counterNumber: c.counterNumber,
        name: c.name || `Counter ${c.counterNumber}`,
        departmentName: deptName,
        status: c.status || 'offline',
        currentTicket: c.currentTicket,
        operator: c.operator || c.assignedUser || 'Unassigned',
        ticketsServed: c.servedCount || c.ticketsServed || 0,
        avgService: null
      };
    });
  }, [reportData, counters]);

  const filteredCounterStats = useMemo(() => {
    if (!searchFilter.trim()) return counterStats;
    const q = searchFilter.toLowerCase();
    return counterStats.filter(c => {
      const num = String(c.counterNumber || '');
      const name = String(c.name || '').toLowerCase();
      const dept = String(c.departmentName || '').toLowerCase();
      const op = String(c.operator || '').toLowerCase();
      return num.includes(q) || name.includes(q) || dept.includes(q) || op.includes(q);
    });
  }, [counterStats, searchFilter]);

  const pagedCounterStats = useMemo(() => {
    if (printMode) return filteredCounterStats;
    const start = (counterPage - 1) * TABLE_PAGE_SIZE;
    return filteredCounterStats.slice(start, start + TABLE_PAGE_SIZE);
  }, [filteredCounterStats, counterPage, printMode]);

  const counterPageCount = Math.max(1, Math.ceil(filteredCounterStats.length / TABLE_PAGE_SIZE));

  const filterLabels = useMemo(() => {
    const deptLabel = filters.department === 'all'
      ? 'All Departments'
      : (departments.find(d => (d.id || d._id) === filters.department)?.name || reportData?.filters?.departmentName || 'Filtered');
    const counterLabel = filters.counter === 'all'
      ? 'All Counters'
      : (counters.find(c => (c.id || c._id) === filters.counter)?.name || reportData?.filters?.counterName || 'Filtered');
    return { deptLabel, counterLabel };
  }, [filters, departments, counters, reportData]);

  const handleExport = async (format) => {
    if (exportLockRef.current || exportingFormat) {
      setExportError('An export is already in progress. Please wait for it to finish.');
      return;
    }
    if (!reportData) {
      setExportError('Run a report before exporting.');
      return;
    }
    exportLockRef.current = true;
    setExportingFormat(format);
    setExportError(null);
    try {
      const result = await adminService.exportReport({
        ...filters,
        timezone: detectedTimezone
      }, format);
      if (result.truncated) {
        setExportError(`Export completed, but results were truncated at the server ticket limit (${result.ticketCount || 'limit'} rows).`);
      }
    } catch (err) {
      console.error('Export failed:', err);
      setExportError(err?.message || `Unable to export ${format.toUpperCase()} report.`);
    } finally {
      setExportingFormat(null);
      exportLockRef.current = false;
    }
  };

  const handlePrint = () => {
    if (!reportData) {
      setExportError('Run a report before printing.');
      return;
    }
    setPrintMode(true);
    // Allow React to paint full tables before the print dialog captures layout
    setTimeout(() => {
      window.print();
    }, 80);
  };

  const copyExecutiveSummary = () => {
    const text = `${orgName.toUpperCase()} ANALYTICS REPORT (${filters.startDate} to ${filters.endDate})
• Tickets Issued: ${summary.ticketsIssued} tickets
• Completed Tickets: ${summary.completedTickets} (${summary.efficiency !== null ? `${summary.efficiency}% completion` : 'N/A'})
• Waiting Tickets: ${summary.waitingTickets}
• Average Wait: ${summary.averageWaitTime !== null ? `${summary.averageWaitTime} min` : '—'} | Average Service: ${summary.averageServiceTime !== null ? `${summary.averageServiceTime} min` : '—'}
• Peak Arrival Hour: ${peakHourData.hourStr || '—'} (${peakHourData.count} tickets)
• Reporting Timezone: ${detectedTimezone}
• Department: ${filterLabels.deptLabel} | Counter: ${filterLabels.counterLabel}`;

    navigator.clipboard.writeText(text).then(() => {
      setCopiedSummary(true);
      setTimeout(() => setCopiedSummary(false), 2500);
    }).catch(() => {
      setExportError('Unable to copy summary to clipboard.');
    });
  };

  const PaginationBar = ({ page, pageCount, onChange, total }) => (
    <div className="ra-pagination" role="navigation" aria-label="Table pagination">
      <span className="ra-pagination-meta">
        {total === 0 ? '0 records' : `Showing ${Math.min((page - 1) * TABLE_PAGE_SIZE + 1, total)}–${Math.min(page * TABLE_PAGE_SIZE, total)} of ${total}`}
      </span>
      <div className="ra-pagination-controls">
        <button
          type="button"
          className="ra-page-btn"
          disabled={page <= 1}
          onClick={() => onChange(Math.max(1, page - 1))}
          aria-label="Previous page"
        >
          <ChevronLeft size={14} />
        </button>
        <span className="ra-page-indicator">Page {page} / {pageCount}</span>
        <button
          type="button"
          className="ra-page-btn"
          disabled={page >= pageCount}
          onClick={() => onChange(Math.min(pageCount, page + 1))}
          aria-label="Next page"
        >
          <ChevronRight size={14} />
        </button>
      </div>
    </div>
  );

  return (
    <div className="ra-root" ref={printRootRef}>
      {/* Print-only branded header (hidden on screen) */}
      <div className="ra-print-header" aria-hidden="true">
        <div className="ra-print-brand">
          {orgLogo ? (
            <img src={orgLogo} alt="" className="ra-print-logo" />
          ) : null}
          <div>
            <div className="ra-print-org">{orgName}</div>
            <div className="ra-print-title">Reports & Analytics</div>
          </div>
        </div>
        <div className="ra-print-meta">
          <div>Period: {filters.startDate === filters.endDate ? filters.startDate : `${filters.startDate} – ${filters.endDate}`}</div>
          <div>Department: {filterLabels.deptLabel} · Counter: {filterLabels.counterLabel}</div>
          <div>Aggregation: {filters.reportType} · Timezone: {detectedTimezone}</div>
          <div>Generated: {reportData?.generatedAt ? new Date(reportData.generatedAt).toLocaleString() : new Date().toLocaleString()}</div>
        </div>
      </div>

      {/* 1. Page Header & Actions */}
      <div className="ra-header ra-no-print">
        <div className="ra-header-text">
          <h1 className="ra-title">Reports & Analytics</h1>
          <p className="ra-subtitle">{orgName}</p>
        </div>

        <div className="ra-header-actions">
          <button
            type="button"
            className={`ra-btn-action ${copiedSummary ? 'copied' : ''}`}
            onClick={copyExecutiveSummary}
            title="Copy Executive Summary to Clipboard"
            aria-label="Copy Summary"
            disabled={!reportData || !!exportingFormat}
          >
            {copiedSummary ? <Check size={16} /> : <Copy size={16} />}
            <span>{copiedSummary ? 'Copied' : 'Copy Summary'}</span>
          </button>

          <button
            type="button"
            className="ra-btn-action"
            onClick={() => handleExport('pdf')}
            title="Download PDF Report"
            aria-label="Export PDF"
            disabled={!reportData || !!exportingFormat || loading}
          >
            {exportingFormat === 'pdf' ? <RefreshCw size={16} className="ra-spin" /> : <FileText size={16} />}
            <span>{exportingFormat === 'pdf' ? 'Preparing PDF…' : 'Export PDF'}</span>
          </button>

          <button
            type="button"
            className="ra-btn-action"
            onClick={() => handleExport('xlsx')}
            title="Download Excel Workbook"
            aria-label="Export Excel"
            disabled={!reportData || !!exportingFormat || loading}
          >
            {exportingFormat === 'xlsx' ? <RefreshCw size={16} className="ra-spin" /> : <FileSpreadsheet size={16} />}
            <span>{exportingFormat === 'xlsx' ? 'Preparing Excel…' : 'Export Excel'}</span>
          </button>

          <button
            type="button"
            className="ra-btn-action"
            onClick={handlePrint}
            title="Print Report"
            aria-label="Print Report"
            disabled={!reportData || !!exportingFormat || loading}
          >
            <Printer size={16} />
            <span>Print</span>
          </button>
        </div>
      </div>

      {/* Error Banner */}
      {error && (
        <div className="ra-error-banner ra-no-print">
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            <AlertCircle size={18} />
            <span>{error}</span>
          </div>
          <button type="button" className="ra-btn-retry" onClick={generateReport}>
            Retry
          </button>
        </div>
      )}

      {exportError && (
        <div className="ra-error-banner ra-no-print" role="alert">
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            <AlertCircle size={18} />
            <span>{exportError}</span>
          </div>
          <button type="button" className="ra-btn-retry" onClick={() => setExportError(null)}>
            Dismiss
          </button>
        </div>
      )}

      {reportData?.truncated && (
        <div className="ra-warn-banner ra-no-print" role="status">
          <AlertTriangle size={16} />
          <span>
            Dataset truncated at {reportData.ticketLimit || 5000} tickets. Narrow the date range or filters for a complete export.
          </span>
        </div>
      )}

      {/* 2. Responsive Filter Panel */}
      <div className="ra-filter-card">
        <div className="ra-filter-row">
          {/* Date Range Dropdown / Popover */}
          <div className="ra-filter-group date-group" ref={datePickerRef}>
            <label className="ra-filter-label">Date Range</label>
            <button
              type="button"
              className={`ra-picker-btn ${datePopoverOpen ? 'open' : ''}`}
              onClick={() => setDatePopoverOpen(!datePopoverOpen)}
              title="Select Date Range"
            >
              <div className="ra-picker-btn-inner">
                <Calendar size={15} className="ra-icon-prefix" />
                <span>{dateRangeDisplayStr}</span>
              </div>
              <ChevronDown size={14} className="ra-icon-chevron" />
            </button>

            {datePopoverOpen && (
              <div className="ra-date-popover">
                <div className="ra-preset-strip">
                  {DATE_PRESETS.map(p => (
                    <button
                      key={p.key}
                      type="button"
                      className={`ra-preset-chip ${activePreset === p.key ? 'active' : ''}`}
                      onClick={() => handleApplyPreset(p.key)}
                    >
                      {p.label}
                    </button>
                  ))}
                </div>

                <div className="ra-date-custom-fields">
                  <div className="ra-custom-date-field">
                    <label>Start Date</label>
                    <input
                      type="date"
                      value={customStart}
                      onChange={(e) => setCustomStart(e.target.value)}
                    />
                  </div>
                  <div className="ra-custom-date-field">
                    <label>End Date</label>
                    <input
                      type="date"
                      value={customEnd}
                      onChange={(e) => setCustomEnd(e.target.value)}
                    />
                  </div>
                </div>

                <div className="ra-popover-footer">
                  <button
                    type="button"
                    className="ra-btn-sm cancel"
                    onClick={() => setDatePopoverOpen(false)}
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    className="ra-btn-sm apply"
                    onClick={handleApplyCustomDates}
                  >
                    Apply Range
                  </button>
                </div>
              </div>
            )}
          </div>

          {/* Departments Dropdown */}
          <div className="ra-filter-group dept-group">
            <label className="ra-filter-label">Departments</label>
            <div className="ra-select-wrapper">
              <Building2 size={15} className="ra-icon-prefix" />
              <select
                className="ra-native-select"
                value={filters.department}
                onChange={(e) => setFilters(prev => ({ ...prev, department: e.target.value }))}
              >
                <option value="all">All Departments</option>
                {departments.map(d => (
                  <option key={d.id || d._id} value={d.id || d._id}>
                    {d.name}
                  </option>
                ))}
              </select>
            </div>
          </div>

          {/* Counters Dropdown */}
          <div className="ra-filter-group counter-group">
            <label className="ra-filter-label">Counters</label>
            <div className="ra-select-wrapper">
              <Monitor size={15} className="ra-icon-prefix" />
              <select
                className="ra-native-select"
                value={filters.counter}
                onChange={(e) => setFilters(prev => ({ ...prev, counter: e.target.value }))}
              >
                <option value="all">All Counters</option>
                {counters.map(c => (
                  <option key={c.id || c._id} value={c.id || c._id}>
                    {c.name || `Counter ${c.counterNumber || ''}`}
                  </option>
                ))}
              </select>
            </div>
          </div>

          {/* Aggregation Dropdown */}
          <div className="ra-filter-group agg-group">
            <label className="ra-filter-label">Aggregation</label>
            <div className="ra-select-wrapper">
              <Layers size={15} className="ra-icon-prefix" />
              <select
                className="ra-native-select"
                value={filters.reportType}
                onChange={(e) => setFilters(prev => ({ ...prev, reportType: e.target.value }))}
              >
                <option value="daily">Daily Aggregation</option>
                <option value="weekly">Weekly Aggregation</option>
                <option value="monthly">Monthly Aggregation</option>
              </select>
            </div>
          </div>

          {/* Run Report Action */}
          <div className="ra-filter-group action-group">
            <button
              type="button"
              className="ra-btn-run"
              onClick={generateReport}
              disabled={loading}
              title="Execute Report Query"
            >
              {loading ? (
                <>
                  <RefreshCw size={15} style={{ animation: 'raSpin 0.8s linear infinite' }} />
                  <span>Running...</span>
                </>
              ) : (
                <span>Run Report</span>
              )}
            </button>
          </div>
        </div>

        {/* Filter Card Clean Footer */}
        <div className="ra-filter-footer">
          <div className="ra-filter-meta-left">
            <span className="ra-filter-tag">
              Active Scope: <strong>{filterLabels.deptLabel}</strong>
            </span>
            <span className="ra-filter-separator">•</span>
            <span className="ra-filter-tag">
              Counter: <strong>{filterLabels.counterLabel}</strong>
            </span>
          </div>
          <span className="ra-timezone-note">
            <Clock size={13} />
            <span>Reporting timezone: {detectedTimezone}</span>
          </span>
        </div>
      </div>

      {/* 3. Six Metric Cards Grid */}
      <div className="ra-kpi-grid">
        {/* Card 1: Tickets Issued */}
        <div className="ra-kpi-card">
          <div className="ra-kpi-icon-box blue">
            <Ticket size={24} />
          </div>
          <div className="ra-kpi-info">
            <span className="ra-kpi-label">Tickets Issued</span>
            <span className="ra-kpi-value">{summary.ticketsIssued}</span>
            <span className="ra-kpi-subtext">Issued in selected period</span>
          </div>
        </div>

        {/* Card 2: Completed Tickets */}
        <div className="ra-kpi-card">
          <div className="ra-kpi-icon-box green">
            <CheckCircle2 size={24} />
          </div>
          <div className="ra-kpi-info">
            <span className="ra-kpi-label">Completed Tickets</span>
            <span className="ra-kpi-value">{summary.completedTickets}</span>
            <span className="ra-kpi-subtext">
              {summary.completedTickets > 0 && summary.efficiency !== null
                ? `${summary.efficiency}% cohort completed`
                : (summary.completedTickets > 0 ? 'Completed of issued' : 'No eligible records')}
            </span>
          </div>
        </div>

        {/* Card 3: Waiting Tickets */}
        <div className="ra-kpi-card">
          <div className="ra-kpi-icon-box amber">
            <Users size={24} />
          </div>
          <div className="ra-kpi-info">
            <span className="ra-kpi-label">Waiting Tickets</span>
            <span className="ra-kpi-value">{summary.waitingTickets}</span>
            <span className="ra-kpi-subtext">
              {summary.waitingTickets > 0 ? 'Period cohort awaiting' : 'Zero backlog from period'}
            </span>
          </div>
        </div>

        {/* Card 4: Average Wait */}
        <div className="ra-kpi-card">
          <div className="ra-kpi-icon-box blue">
            <Clock size={24} />
          </div>
          <div className="ra-kpi-info">
            <span className="ra-kpi-label">Average Wait</span>
            <span className="ra-kpi-value">
              {summary.averageWaitTime !== null ? `${summary.averageWaitTime} min` : '—'}
            </span>
            <span className="ra-kpi-subtext">
              {summary.averageWaitTime !== null ? 'Observed queue wait' : 'No eligible records'}
            </span>
          </div>
        </div>

        {/* Card 5: Average Service Time */}
        <div className="ra-kpi-card">
          <div className="ra-kpi-icon-box blue">
            <Timer size={24} />
          </div>
          <div className="ra-kpi-info">
            <span className="ra-kpi-label">Average Service Time</span>
            <span className="ra-kpi-value">
              {summary.averageServiceTime !== null ? `${summary.averageServiceTime} min` : '—'}
            </span>
            <span className="ra-kpi-subtext">
              {summary.averageServiceTime !== null ? 'Observed consultation' : 'No eligible records'}
            </span>
          </div>
        </div>

        {/* Card 6: Peak Arrival Hour */}
        <div className="ra-kpi-card">
          <div className="ra-kpi-icon-box blue">
            <BarChart3 size={24} />
          </div>
          <div className="ra-kpi-info">
            <span className="ra-kpi-label">Peak Arrival Hour</span>
            <span className="ra-kpi-value">
              {peakHourData.hourStr || '—'}
            </span>
            <span className="ra-kpi-subtext">
              {peakHourData.hourStr ? `${peakHourData.count} tickets` : 'No arrivals'}
            </span>
          </div>
        </div>
      </div>

      {/* 4. Sub-Navigation Tabs */}
      <div className="ra-nav-strip">
        <button
          type="button"
          className={`ra-tab-btn ${activeViewTab === 'overview' ? 'active' : ''}`}
          onClick={() => setActiveViewTab('overview')}
        >
          Overview & Flow
        </button>

        <button
          type="button"
          className={`ra-tab-btn ${activeViewTab === 'departments' ? 'active' : ''}`}
          onClick={() => setActiveViewTab('departments')}
        >
          Department Performance
          <span className="ra-tab-badge">{departmentStats.length}</span>
        </button>

        <button
          type="button"
          className={`ra-tab-btn ${activeViewTab === 'counters' ? 'active' : ''}`}
          onClick={() => setActiveViewTab('counters')}
        >
          Counter Performance
          <span className="ra-tab-badge">{counterStats.length}</span>
        </button>

        <button
          type="button"
          className={`ra-tab-btn ${activeViewTab === 'wait-times' ? 'active' : ''}`}
          onClick={() => setActiveViewTab('wait-times')}
        >
          Waiting & Service Times
        </button>

        <button
          type="button"
          className={`ra-tab-btn ${activeViewTab === 'tickets' ? 'active' : ''}`}
          onClick={() => setActiveViewTab('tickets')}
        >
          Ticket Statistics
        </button>

        <button
          type="button"
          className={`ra-tab-btn ${activeViewTab === 'feedback' ? 'active' : ''}`}
          onClick={() => setActiveViewTab('feedback')}
        >
          Feedback Analytics
        </button>
      </div>

      {/* 5. Tab Content Views */}
      {loading ? (
        <div className="ra-loading-box">
          <div className="ra-spinner"></div>
          <span style={{ fontSize: '14px', fontWeight: 600 }}>Loading Clinical Analytics...</span>
          <span style={{ fontSize: '12px', color: '#94A3B8' }}>Aggregating ticket telemetry for the selected period</span>
        </div>
      ) : (
        <div className="ra-tab-content">
          {/* ==================== VIEW 1: OVERVIEW & FLOW ==================== */}
          <div className={`ra-view-panel ${activeViewTab === 'overview' ? 'active' : ''}`} data-view="overview">
            <>
              <div className="ra-overview-grid">
                {/* Hourly Ticket Arrivals Card */}
                <div className="ra-card">
                  <div className="ra-card-header">
                    <div className="ra-card-title-wrap">
                      <h3 className="ra-card-title">Hourly Ticket Arrivals</h3>
                      <p className="ra-card-subtitle">Tickets issued by hour for the selected period</p>
                    </div>
                    {peakHourData.hourStr && (
                      <span className="ra-badge-count">
                        Peak: {peakHourData.hourStr} ({peakHourData.count})
                      </span>
                    )}
                  </div>

                  <div className="ra-chart-area">
                    {/* Background Grid Lines & Y-Axis Labels */}
                    <div className="ra-chart-grid-bg">
                      {chartYTicks.map((val) => (
                        <div key={val} className="ra-grid-line-row">
                          <span className="ra-y-axis-label">{val}</span>
                          <div className="ra-grid-line"></div>
                        </div>
                      ))}
                    </div>

                    <span className="ra-y-axis-title">Tickets</span>

                    {/* Empty Chart Overlay */}
                    {summary.ticketsIssued === 0 ? (
                      <div className="ra-empty-chart-overlay">
                        <BarChart3 size={32} className="ra-empty-icon" />
                        <span className="ra-empty-primary-text">No tickets in the selected period</span>
                        <span className="ra-empty-secondary-text">Choose another date range to view activity.</span>
                      </div>
                    ) : (
                      /* Populated Interactive Bars */
                      <div className="ra-bars-container">
                        {hourlyDistribution.map((item, idx) => {
                          const count = Number(item.count || 0);
                          const scaleMax = chartYTicks[0] || maxHourlyCount || 1;
                          const heightPct = scaleMax > 0 ? (count / scaleMax) * 100 : 0;
                          const isPeak = count === peakHourData.count && count > 0;
                          const isHovered = hoveredHour === item.hour;
                          const ampm = item.hour >= 12 ? 'PM' : 'AM';
                          const displayHr = item.hour % 12 === 0 ? 12 : item.hour % 12;

                          return (
                            <div
                              key={idx}
                              className={`ra-bar-col ${isPeak ? 'peak' : ''}`}
                              onMouseEnter={() => setHoveredHour(item.hour)}
                              onMouseLeave={() => setHoveredHour(null)}
                            >
                              <div
                                className="ra-bar-fill"
                                style={{ height: `${Math.max(heightPct, count > 0 ? 4 : 0)}%` }}
                              ></div>

                              {isHovered && (
                                <div className="ra-bar-tooltip">
                                  <strong>{displayHr}:00 {ampm}</strong>: {count} tickets
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    )}

                    {/* X-Axis Ticks */}
                    <div className="ra-x-axis-row">
                      <span className="ra-x-axis-tick">00:00</span>
                      <span className="ra-x-axis-tick">06:00</span>
                      <span className="ra-x-axis-tick">12:00</span>
                      <span className="ra-x-axis-tick">18:00</span>
                      <span className="ra-x-axis-tick">23:00</span>
                    </div>
                  </div>
                </div>

                {/* Ticket Priority Breakdown Card */}
                <div className="ra-card">
                  <div className="ra-card-header">
                    <div className="ra-card-title-wrap">
                      <h3 className="ra-card-title">Ticket Priority Breakdown</h3>
                    </div>
                  </div>

                  <div className="ra-priority-content">
                    {summary.ticketsIssued === 0 || priorityBreakdown.length === 0 ? (
                      <div className="ra-empty-box">
                        <PieChart size={36} className="ra-empty-icon" />
                        <span>No categorized tickets in this period</span>
                      </div>
                    ) : (
                      <div className="ra-priority-list">
                        {priorityBreakdown.map((p, idx) => {
                          const colors = ['#0284C7', '#D97706', '#7C3AED', '#EF4444', '#059669'];
                          const color = colors[idx % colors.length];
                          return (
                            <div key={idx} className="ra-priority-item">
                              <div className="ra-priority-item-header">
                                <div className="ra-priority-name-wrap">
                                  <span className="ra-priority-dot" style={{ backgroundColor: color }}></span>
                                  <span>{p.priority}</span>
                                </div>
                                <span className="ra-priority-count-badge">
                                  {p.count} ({p.percentage}%)
                                </span>
                              </div>
                              <div className="ra-progress-track">
                                <div
                                  className="ra-progress-bar"
                                  style={{
                                    width: `${Math.max(p.percentage || 0, 4)}%`,
                                    backgroundColor: color
                                  }}
                                ></div>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                </div>
              </div>

              {/* Department Summary Card (Bottom) */}
              <div className="ra-card">
                <div className="ra-card-header">
                  <div className="ra-card-title-wrap">
                    <h3 className="ra-card-title">Department Summary</h3>
                    <p className="ra-card-subtitle">Recorded activity for the selected period</p>
                  </div>
                </div>

                <div className="ra-table-wrap">
                  <table className="ra-table">
                    <thead>
                      <tr>
                        <th>Department</th>
                        <th>Tickets Issued</th>
                        <th>Completed</th>
                        <th>Average Wait</th>
                        <th>Average Service</th>
                      </tr>
                    </thead>
                    <tbody>
                      {departmentStats.map((dept, idx) => (
                        <tr key={idx}>
                          <td>
                            <div className="ra-dept-name-cell">
                              <Building2 size={16} className="ra-icon-prefix" />
                              <span>{dept.name}</span>
                            </div>
                          </td>
                          <td>{dept.ticketsIssued ?? 0}</td>
                          <td>{dept.served ?? 0}</td>
                          <td>
                            {dept.served > 0 && dept.avgWait !== null ? (
                              `${dept.avgWait} min`
                            ) : (
                              <span className="ra-null-metric">—</span>
                            )}
                          </td>
                          <td>
                            {dept.served > 0 && dept.avgService !== null ? (
                              `${dept.avgService} min`
                            ) : (
                              <span className="ra-null-metric">—</span>
                            )}
                          </td>
                        </tr>
                      ))}
                      {departmentStats.length === 0 && (
                        <tr>
                          <td colSpan="5" style={{ textAlign: 'center', padding: '24px', color: '#94A3B8' }}>
                            No department records available.
                          </td>
                        </tr>
                      )}
                    </tbody>
                  </table>
                </div>
              </div>
            </>
          </div>

          {/* ==================== VIEW 2: DEPARTMENT PERFORMANCE ==================== */}
          <div className={`ra-view-panel ${activeViewTab === 'departments' ? 'active' : ''}`} data-view="departments">
            <div className="ra-card">
              <div className="ra-card-header">
                <div className="ra-card-title-wrap">
                  <h3 className="ra-card-title">Department Performance Metrics</h3>
                  <p className="ra-card-subtitle">Detailed breakdown of throughput, wait duration, and SLA benchmarks</p>
                </div>
                <div className="ra-badge-count">{filteredDeptStats.length} Departments</div>
              </div>

              <div className="ra-table-toolbar">
                <div className="ra-search-box">
                  <Search size={14} className="ra-icon-prefix" />
                  <input
                    type="text"
                    placeholder="Search departments..."
                    className="ra-search-input"
                    value={searchFilter}
                    onChange={(e) => setSearchFilter(e.target.value)}
                  />
                </div>
              </div>

              <div className="ra-table-wrap">
                <table className="ra-table">
                  <thead>
                    <tr>
                      <th>Department</th>
                      <th>Tickets Issued</th>
                      <th>Completed</th>
                      <th>Average Wait</th>
                      <th>Average Service</th>
                      <th>SLA Status</th>
                      <th>Service Efficiency</th>
                    </tr>
                  </thead>
                  <tbody>
                    {pagedDeptStats.map((dept, idx) => {
                      const hasRecords = dept.served > 0;
                      const isSlaMet = hasRecords && dept.avgWait !== null && dept.avgWait <= 20;

                      return (
                        <tr key={dept.id || idx}>
                          <td>
                            <div className="ra-dept-name-cell">
                              <Building2 size={16} className="ra-icon-prefix" />
                              <span>{dept.name}</span>
                            </div>
                          </td>
                          <td>{dept.ticketsIssued ?? 0}</td>
                          <td>{dept.served ?? 0}</td>
                          <td>
                            {dept.served > 0 && dept.avgWait !== null ? `${dept.avgWait} min` : <span className="ra-null-metric">—</span>}
                          </td>
                          <td>
                            {dept.served > 0 && dept.avgService !== null ? `${dept.avgService} min` : <span className="ra-null-metric">—</span>}
                          </td>
                          <td>
                            {hasRecords ? (
                              <span className={`ra-sla-tag ${isSlaMet ? 'pass' : 'warn'}`}>
                                {isSlaMet ? <CheckCircle2 size={12} /> : <AlertTriangle size={12} />}
                                <span>{isSlaMet ? 'Target Met (<20m)' : 'Attention Needed'}</span>
                              </span>
                            ) : (
                              <span className="ra-sla-tag none">—</span>
                            )}
                          </td>
                          <td>
                            {dept.efficiency !== null ? (
                              <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                                <div className="ra-progress-track" style={{ width: '80px' }}>
                                  <div
                                    className="ra-progress-bar"
                                    style={{
                                      width: `${dept.efficiency}%`,
                                      backgroundColor: dept.efficiency >= 80 ? '#10B981' : dept.efficiency >= 50 ? '#F59E0B' : '#EF4444'
                                    }}
                                  ></div>
                                </div>
                                <span style={{ fontSize: '13px', fontWeight: 600 }}>{dept.efficiency}%</span>
                              </div>
                            ) : (
                              <span className="ra-null-metric">—</span>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                    {filteredDeptStats.length === 0 && (
                      <tr>
                        <td colSpan="7" style={{ textAlign: 'center', padding: '24px', color: '#94A3B8' }}>
                          No departments matching the filter.
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
              <PaginationBar
                page={Math.min(deptPage, deptPageCount)}
                pageCount={deptPageCount}
                onChange={setDeptPage}
                total={filteredDeptStats.length}
              />
            </div>
          </div>

          {/* ==================== VIEW 3: COUNTER PERFORMANCE ==================== */}
          <div className={`ra-view-panel ${activeViewTab === 'counters' ? 'active' : ''}`} data-view="counters">
            <div className="ra-card">
              <div className="ra-card-header">
                <div className="ra-card-title-wrap">
                  <h3 className="ra-card-title">Counter Fleet Performance</h3>
                  <p className="ra-card-subtitle">Workstation status, operator allocations, and completed tokens</p>
                </div>
                <div className="ra-badge-count">{filteredCounterStats.length} Workstations</div>
              </div>

              <div className="ra-table-toolbar">
                <div className="ra-search-box">
                  <Search size={14} className="ra-icon-prefix" />
                  <input
                    type="text"
                    placeholder="Search counters..."
                    className="ra-search-input"
                    value={searchFilter}
                    onChange={(e) => setSearchFilter(e.target.value)}
                  />
                </div>
              </div>

              <div className="ra-table-wrap">
                <table className="ra-table">
                  <thead>
                    <tr>
                      <th>Counter #</th>
                      <th>Workstation</th>
                      <th>Department</th>
                      <th>Status</th>
                      <th>Current Token</th>
                      <th>Assigned Operator</th>
                      <th>Completed Tokens</th>
                    </tr>
                  </thead>
                  <tbody>
                    {pagedCounterStats.map((cnt, idx) => {
                      const st = (cnt.status || 'offline').toLowerCase();
                      const rawTicket = cnt.currentTicket;
                      const ticketNum = typeof rawTicket === 'object' && rawTicket !== null
                        ? (rawTicket.ticketNumber || rawTicket.number)
                        : (typeof rawTicket === 'string' && rawTicket ? rawTicket : null);

                      return (
                        <tr key={cnt.id || idx}>
                          <td>
                            <strong>#{cnt.counterNumber || (idx + 1)}</strong>
                          </td>
                          <td>
                            <div className="ra-dept-name-cell">
                              <Monitor size={15} className="ra-icon-prefix" />
                              <span>{cnt.name}</span>
                            </div>
                          </td>
                          <td>{cnt.departmentName}</td>
                          <td>
                            <span className={`ra-status-tag ${st}`}>
                              {st}
                            </span>
                          </td>
                          <td>
                            {ticketNum ? (
                              <span style={{ fontWeight: 600, color: '#0284C7' }}>Token {ticketNum}</span>
                            ) : (
                              <span className="ra-null-metric">Idle / Ready</span>
                            )}
                          </td>
                          <td>{cnt.operator}</td>
                          <td>
                            <strong>{cnt.ticketsServed || 0}</strong>
                          </td>
                        </tr>
                      );
                    })}
                    {filteredCounterStats.length === 0 && (
                      <tr>
                        <td colSpan="7" style={{ textAlign: 'center', padding: '24px', color: '#94A3B8' }}>
                          No counters found matching your filter.
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
              <PaginationBar
                page={Math.min(counterPage, counterPageCount)}
                pageCount={counterPageCount}
                onChange={setCounterPage}
                total={filteredCounterStats.length}
              />
            </div>
          </div>

          {/* ==================== VIEW 4: WAITING & SERVICE TIMES ==================== */}
          <div className={`ra-view-panel ${activeViewTab === 'wait-times' ? 'active' : ''}`} data-view="wait-times">
            <div className="ra-card">
              <div className="ra-card-header">
                <div className="ra-card-title-wrap">
                  <h3 className="ra-card-title">Waiting & Service Time Duration Analysis</h3>
                  <p className="ra-card-subtitle">Observed duration benchmarks and SLA compliance indicators</p>
                </div>
              </div>

              <div className="ra-duration-comparison-grid">
                <div className="ra-duration-box">
                  <div className="ra-duration-icon blue">
                    <Clock size={22} />
                  </div>
                  <div>
                    <span className="ra-duration-lbl">Average Queue Wait</span>
                    <div className="ra-duration-num">
                      {summary.averageWaitTime !== null ? `${summary.averageWaitTime} min` : '—'}
                    </div>
                    <span className="ra-duration-sub">Ticket issuance to counter call</span>
                  </div>
                </div>

                <div className="ra-duration-box">
                  <div className="ra-duration-icon indigo">
                    <Timer size={22} />
                  </div>
                  <div>
                    <span className="ra-duration-lbl">Average Service Duration</span>
                    <div className="ra-duration-num">
                      {summary.averageServiceTime !== null ? `${summary.averageServiceTime} min` : '—'}
                    </div>
                    <span className="ra-duration-sub">Counter call to ticket completion</span>
                  </div>
                </div>
              </div>

              {/* Department Wait Duration List */}
              <div className="ra-wait-telemetry-block">
                <h4 className="ra-wait-telemetry-title">Department Wait Time Telemetry</h4>
                <div className="ra-wait-telemetry-list">
                  {departmentStats.map((dept, idx) => {
                    const wait = dept.avgWait;
                    const maxScale = 45;
                    const pct = wait !== null ? Math.min(Math.round((wait / maxScale) * 100), 100) : 0;
                    const barClass =
                      wait === null
                        ? 'ra-progress-bar is-empty'
                        : wait > 20
                          ? 'ra-progress-bar is-warn'
                          : 'ra-progress-bar is-ok';

                    return (
                      <div key={idx} className="ra-wait-dept-row">
                        <div className="ra-wait-dept-header">
                          <span className="ra-wait-dept-name">{dept.name}</span>
                          <span className={`ra-wait-dept-value${wait === null ? ' is-empty' : ''}`}>
                            {wait !== null ? `${wait} min` : '—'}
                          </span>
                        </div>
                        <div className="ra-progress-track">
                          <div className={barClass} style={{ width: `${pct}%` }}></div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            </div>
          </div>

          {/* ==================== VIEW 5: TICKET STATISTICS ==================== */}
          <div className={`ra-view-panel ${activeViewTab === 'tickets' ? 'active' : ''}`} data-view="tickets">
            <>
              <div className="ra-ticket-stats-grid">
                <div className="ra-ticket-stat-box">
                  <div className="ra-ticket-stat-header">
                    <UserCheck size={16} color="#16A34A" />
                    <span>Completed</span>
                  </div>
                  <span className="ra-ticket-stat-num">{summary.completedTickets}</span>
                  <span className="ra-ticket-stat-sub">
                    {summary.efficiency !== null ? `${summary.efficiency}% of issued tickets` : 'No eligible records'}
                  </span>
                </div>

                <div className="ra-ticket-stat-box">
                  <div className="ra-ticket-stat-header">
                    <Clock size={16} color="#0284C7" />
                    <span>Waiting in Queue</span>
                  </div>
                  <span className="ra-ticket-stat-num">{summary.waitingTickets}</span>
                  <span className="ra-ticket-stat-sub">Awaiting counter call</span>
                </div>

                <div className="ra-ticket-stat-box">
                  <div className="ra-ticket-stat-header">
                    <Activity size={16} color="#6366F1" />
                    <span>Currently Serving</span>
                  </div>
                  <span className="ra-ticket-stat-num">{summary.servingTickets}</span>
                  <span className="ra-ticket-stat-sub">Active encounters</span>
                </div>

                <div className="ra-ticket-stat-box">
                  <div className="ra-ticket-stat-header">
                    <UserX size={16} color="#E11D48" />
                    <span>Skipped</span>
                  </div>
                  <span className="ra-ticket-stat-num">{summary.skippedTickets}</span>
                  <span className="ra-ticket-stat-sub">Unresponsive tokens</span>
                </div>
              </div>

              {/* Priority Classification Card */}
              <div className="ra-card">
                <div className="ra-card-header">
                  <div className="ra-card-title-wrap">
                    <h3 className="ra-card-title">Priority Classification</h3>
                    <p className="ra-card-subtitle">Volume breakdown by triage urgency</p>
                  </div>
                </div>

                <div className="ra-priority-content">
                  {summary.ticketsIssued === 0 || priorityBreakdown.length === 0 ? (
                    <div className="ra-empty-box">
                      <PieChart size={36} className="ra-empty-icon" />
                      <span>No priority breakdown records found for this period</span>
                    </div>
                  ) : (
                    <div className="ra-priority-list">
                      {priorityBreakdown.map((p, idx) => {
                        const colors = ['#0284C7', '#D97706', '#7C3AED', '#EF4444', '#059669'];
                        const color = colors[idx % colors.length];
                        return (
                          <div key={idx} className="ra-priority-item">
                            <div className="ra-priority-item-header">
                              <div className="ra-priority-name-wrap">
                                <span className="ra-priority-dot" style={{ backgroundColor: color }}></span>
                                <span>{p.priority}</span>
                              </div>
                              <span className="ra-priority-count-badge">
                                {p.count} tickets ({p.percentage}%)
                              </span>
                            </div>
                            <div className="ra-progress-track">
                              <div
                                className="ra-progress-bar"
                                style={{
                                  width: `${Math.max(p.percentage || 0, 4)}%`,
                                  backgroundColor: color
                                }}
                              ></div>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              </div>
            </>
          </div>

          {/* ==================== VIEW 6: FEEDBACK ANALYTICS ==================== */}
          <div className={`ra-view-panel ${activeViewTab === 'feedback' ? 'active' : ''}`} data-view="feedback">
            {activeViewTab === 'feedback' && (
              <div className="fb-mgmt-shell" style={{ padding: 0 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 14, flexWrap: 'wrap', gap: 10 }}>
                  <div>
                    <h3 style={{ margin: 0, fontSize: '1.02rem' }}>Customer Feedback Reports &amp; Responses</h3>
                    <p className="fb-muted" style={{ margin: '2px 0 0', fontSize: '0.82rem' }}>
                      Satisfaction trends, department scores, complaint review, and CSV/Excel exports
                    </p>
                  </div>
                  <div className="fb-subtabs" role="tablist">
                    <button
                      type="button"
                      role="tab"
                      aria-selected={feedbackSubView === 'summary'}
                      className={feedbackSubView === 'summary' ? 'active' : ''}
                      onClick={() => setFeedbackSubView('summary')}
                    >
                      Summary &amp; Trends
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={feedbackSubView === 'responses'}
                      className={feedbackSubView === 'responses' ? 'active' : ''}
                      onClick={() => setFeedbackSubView('responses')}
                    >
                      Responses &amp; Complaints
                    </button>
                  </div>
                </div>

                {feedbackSubView === 'summary' ? (
                  <FeedbackDashboard
                    filters={feedbackFilters}
                    onFiltersChange={setFeedbackFilters}
                    departments={departments}
                    services={feedbackServices}
                    questionnaires={feedbackQuestionnaires}
                  />
                ) : (
                  <FeedbackResponsesTable filters={feedbackFilters} />
                )}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
};

export default ReportsTab;