import React, { useState, useEffect, useMemo } from 'react';
import {
  Users,
  UserCheck,
  Clock,
  CheckCircle2,
  AlertTriangle,
  Activity,
  Building2,
  Monitor,
  Ticket,
  TrendingUp,
  RefreshCw,
  Zap,
  UserX,
  Stethoscope,
  Timer,
  Tv,
  ChevronDown,
  Search
} from 'lucide-react';
import '../../styles/Dashboard.css';

/**
 * Professional Organization Queue Management Operations Dashboard (UI/UX Pro Max)
 * High-density, real-time, compact, responsive clinical command center.
 */
const DashboardView = ({
  statistics = {},
  departments = [],
  counters = [],
  displays = [],
  activities = [],
  loading = false,
  isSyncing = false,
  serverError = null,
  sectionErrors = {},
  hospitalName = 'Queue Management System',
  onManualRefresh
}) => {
  // Local state for counter filtering & search
  const [counterFilter, setCounterFilter] = useState('all'); // 'all' | 'serving' | 'available' | 'break' | 'offline'
  const [deptFilter, setDeptFilter] = useState('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [activeTabSection, setActiveTabSection] = useState('departments'); // 'departments' | 'activities'
  const [hoveredHour, setHoveredHour] = useState(null);

  // Live timer tick every 5 seconds for smooth counter elapsed time updates
  const [, setTimerTick] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => setTimerTick(t => t + 1), 5000);
    return () => clearInterval(timer);
  }, []);

  // Safe data extraction
  const totalWaiting = statistics?.totalWaiting ?? 0;
  const totalServing = statistics?.totalServing ?? (statistics?.calledPatients ?? 0);
  const servedToday = statistics?.servedToday ?? (statistics?.completedToday ?? 0);
  const skippedToday = statistics?.skippedToday ?? 0;
  const avgWait = statistics?.avgWaitTime ?? 0;
  const totalTicketsToday = typeof statistics?.totalTicketsToday === 'number'
    ? statistics.totalTicketsToday
    : (totalWaiting + totalServing + servedToday + skippedToday);

  const formatAvgWait = (val) => (val > 0 ? `${val} min` : '—');

  const displayCounters = useMemo(() => Array.isArray(counters) ? counters : [], [counters]);
  const displayDepts = useMemo(() => Array.isArray(departments) ? departments : [], [departments]);
  const displayDisplays = useMemo(() => Array.isArray(displays) ? displays : [], [displays]);
  const displayActivities = useMemo(() => Array.isArray(activities) ? activities : [], [activities]);

  const totalCountersCount = statistics?.totalCounters ?? displayCounters.length;
  const activeCountersCount = statistics?.activeCounters ?? displayCounters.filter(c =>
    (c.status === 'active' || c.status === 'busy' || c.status === 'serving' || c.status === 'available') && c.enabled !== false
  ).length;

  const availableCountersCount = statistics?.availableCounters ?? displayCounters.filter(c =>
    (c.status === 'active' || c.status === 'available') && c.enabled !== false && !c.currentTicket
  ).length;

  const busyCountersCount = statistics?.busyCounters ?? displayCounters.filter(c =>
    (c.status === 'busy' || c.status === 'serving' || Boolean(c.currentTicket)) && c.enabled !== false
  ).length;

  const breakCountersCount = displayCounters.filter(c =>
    (c.status === 'break' || c.status === 'paused') && c.enabled !== false
  ).length;

  const offlineCountersCount = displayCounters.filter(c =>
    c.status === 'offline' || c.status === 'disabled' || c.enabled === false
  ).length;

  const totalDeptsCount = statistics?.totalDepartments ?? displayDepts.length;
  const activeDeptsCount = displayDepts.filter(d => d.active !== false).length;

  const totalDisplaysCount = displayDisplays.length;
  const activeDisplaysCount = displayDisplays.filter(d => d.enabled !== false && d.status !== 'disabled').length;

  const fleetUtilization = totalCountersCount > 0
    ? Math.round((activeCountersCount / totalCountersCount) * 100)
    : 0;

  const completionRate = totalTicketsToday > 0
    ? Math.round((servedToday / totalTicketsToday) * 100)
    : 0;

  // Filtered counters calculation
  const filteredCounters = useMemo(() => {
    return displayCounters.filter(c => {
      const isEnabled = c.enabled !== false && c.status !== 'disabled';
      const rawTicket = c.currentTicket;
      const hasTicket = Boolean(
        (typeof rawTicket === 'object' && rawTicket !== null && (rawTicket.ticketNumber || rawTicket.number)) ||
        (typeof rawTicket === 'string' && rawTicket.length > 0)
      );
      const rawStatus = (c.status || 'offline').toLowerCase();

      // Department filter
      if (deptFilter !== 'all') {
        const cDeptId = c.departmentId || c.department_id || (typeof c.department === 'object' ? c.department?.id || c.department?._id : c.department);
        if (String(cDeptId) !== String(deptFilter)) return false;
      }

      // Search query (counter number or name or dept)
      if (searchQuery.trim()) {
        const q = searchQuery.toLowerCase();
        const cNum = String(c.counterNumber || '');
        const cName = String(c.name || '').toLowerCase();
        const deptName = typeof c.department === 'object' && c.department !== null
          ? String(c.department.name || '').toLowerCase()
          : String(c.departmentName || c.department || '').toLowerCase();
        if (!cNum.includes(q) && !cName.includes(q) && !deptName.includes(q)) return false;
      }

      // Status filter
      if (counterFilter === 'all') return true;
      if (counterFilter === 'serving') return hasTicket || rawStatus === 'busy' || rawStatus === 'serving';
      if (counterFilter === 'available') return isEnabled && (rawStatus === 'active' || rawStatus === 'available') && !hasTicket;
      if (counterFilter === 'break') return rawStatus === 'break' || rawStatus === 'paused';
      if (counterFilter === 'offline') return !isEnabled || rawStatus === 'offline' || rawStatus === 'disabled';
      return true;
    });
  }, [displayCounters, counterFilter, deptFilter, searchQuery]);

  // Hourly Flow Chart Data
  const hourlyData = useMemo(() => {
    if (Array.isArray(statistics?.hourlyDistribution) && statistics.hourlyDistribution.length === 24) {
      return statistics.hourlyDistribution;
    }
    return Array(24).fill(0);
  }, [statistics?.hourlyDistribution]);

  const maxVal = Math.max(...hourlyData, 10);
  const chartWidth = 560;
  const chartHeight = 130;
  const chartPaddingX = 35;
  const chartPaddingTop = 15;
  const chartPaddingBottom = 25;
  const usableWidth = chartWidth - (chartPaddingX * 2);
  const usableHeight = chartHeight - chartPaddingTop - chartPaddingBottom;

  const graphPoints = useMemo(() => {
    return hourlyData.map((val, idx) => {
      const x = chartPaddingX + (idx * (usableWidth / 23));
      const y = (chartHeight - chartPaddingBottom) - ((val / maxVal) * usableHeight);
      return { x: Math.round(x * 10) / 10, y: Math.round(y * 10) / 10, val, hour: idx };
    });
  }, [hourlyData, maxVal, usableWidth, usableHeight]);

  const pathD = useMemo(() => {
    return graphPoints.reduce((acc, pt, i) => {
      if (i === 0) return `M ${pt.x} ${pt.y}`;
      // Smooth curve using cubic bezier control points
      const prev = graphPoints[i - 1];
      const cx1 = prev.x + (pt.x - prev.x) / 2;
      const cy1 = prev.y;
      const cx2 = prev.x + (pt.x - prev.x) / 2;
      const cy2 = pt.y;
      return `${acc} C ${cx1} ${cy1}, ${cx2} ${cy2}, ${pt.x} ${pt.y}`;
    }, '');
  }, [graphPoints]);

  const areaD = useMemo(() => {
    const lastPt = graphPoints[graphPoints.length - 1];
    const firstPt = graphPoints[0];
    return `${pathD} L ${lastPt.x} ${chartHeight - chartPaddingBottom} L ${firstPt.x} ${chartHeight - chartPaddingBottom} Z`;
  }, [pathD, graphPoints]);

  // Loading skeleton state
  if (loading) {
    return (
      <div className="qms-dashboard-skeleton">
        <div className="skeleton-grid-5">
          {[1, 2, 3, 4, 5].map(n => (
            <div key={n} className="skeleton-kpi-card pulse-shimmer"></div>
          ))}
        </div>
        <div className="skeleton-grid-4">
          {[1, 2, 3, 4].map(n => (
            <div key={n} className="skeleton-kpi-card pulse-shimmer"></div>
          ))}
        </div>
        <div className="skeleton-card pulse-shimmer" style={{ height: '180px' }}></div>
        <div className="skeleton-two-col">
          <div className="skeleton-card pulse-shimmer" style={{ height: '220px' }}></div>
          <div className="skeleton-card pulse-shimmer" style={{ height: '220px' }}></div>
        </div>
      </div>
    );
  }

  return (
    <div className="qms-dashboard-root">
      {/* 1. Page Header with Title and Operational Subtitle */}
      <div className="qms-page-header">
        <h1 className="qms-page-heading">Dashboard</h1>
      </div>

      {/* Connection Error Banner */}
      {serverError && (
        <div className="qms-error-alert-banner">
          <div className="qms-error-icon-box">
            <AlertTriangle size={18} />
          </div>
          <div className="qms-error-content">
            <span className="qms-error-heading">Database Offline / Connection Interrupted</span>
            <p className="qms-error-desc">
              {serverError}. Displaying cached snapshot. System is retrying automatically.
            </p>
          </div>
          <button className="qms-btn-error-retry" onClick={onManualRefresh} disabled={isSyncing}>
            <RefreshCw size={13} className={isSyncing ? 'spin-icon' : ''} />
            <span>{isSyncing ? 'Reconnecting...' : 'Retry Connection'}</span>
          </button>
        </div>
      )}

      {/* 2. Primary KPI Metric Cards (5 Columns) */}
      <section className="qms-kpi-grid-5" aria-label="Queue KPI Statistics">
        {/* Waiting Tickets */}
        <div className="qms-kpi-card">
          <div className="kpi-icon-box icon-blue">
            <Users size={18} />
          </div>
          <div className="kpi-info-stack">
            <span className="kpi-label">Waiting</span>
            <span className="kpi-value-huge">{totalWaiting}</span>
          </div>
        </div>

        {/* Currently Serving */}
        <div className="qms-kpi-card">
          <div className="kpi-icon-box icon-emerald">
            <UserCheck size={18} />
          </div>
          <div className="kpi-info-stack">
            <span className="kpi-label">Serving</span>
            <span className="kpi-value-huge">{totalServing}</span>
          </div>
        </div>

        {/* Completed Today */}
        <div className="qms-kpi-card">
          <div className="kpi-icon-box icon-sky">
            <CheckCircle2 size={18} />
          </div>
          <div className="kpi-info-stack">
            <span className="kpi-label">Completed Today</span>
            <span className="kpi-value-huge">{servedToday}</span>
          </div>
        </div>

        {/* Skipped / Absent */}
        <div className="qms-kpi-card">
          <div className="kpi-icon-box icon-orange">
            <UserX size={18} />
          </div>
          <div className="kpi-info-stack">
            <span className="kpi-label">Skipped / Absent</span>
            <span className="kpi-value-huge">{skippedToday}</span>
          </div>
        </div>

        {/* Average Wait Time */}
        <div className="qms-kpi-card">
          <div className="kpi-icon-box icon-indigo">
            <Clock size={18} />
          </div>
          <div className="kpi-info-stack">
            <span className="kpi-label">Average Wait</span>
            <span className="kpi-value-huge">{formatAvgWait(avgWait)}</span>
          </div>
        </div>
      </section>

      {/* 3. Compact Secondary Summary Row (4 Columns) */}
      <section className="qms-infra-grid-4" aria-label="System Infrastructure">
        {/* Service Counters */}
        <div className="qms-infra-card">
          <div className="infra-icon-box">
            <Monitor size={18} />
          </div>
          <div className="infra-info-stack">
            <span className="infra-label">Service Counters</span>
            <span className="infra-big-val">{totalCountersCount}</span>
            <span className="infra-sub-desc">{availableCountersCount} available</span>
          </div>
        </div>

        {/* Clinical Departments */}
        <div className="qms-infra-card">
          <div className="infra-icon-box">
            <Building2 size={18} />
          </div>
          <div className="infra-info-stack">
            <span className="infra-label">Active Departments</span>
            <span className="infra-big-val">{activeDeptsCount}</span>
            {totalDeptsCount > activeDeptsCount && (
              <span className="infra-sub-desc">{totalDeptsCount} total</span>
            )}
          </div>
        </div>

        {/* Connected Displays */}
        <div className="qms-infra-card">
          <div className="infra-icon-box">
            <Tv size={18} />
          </div>
          <div className="infra-info-stack">
            <span className="infra-label">Connected Displays</span>
            <span className="infra-big-val">{activeDisplaysCount || totalDisplaysCount}</span>
            {totalDisplaysCount > activeDisplaysCount && (
              <span className="infra-sub-desc">{totalDisplaysCount} registered</span>
            )}
          </div>
        </div>

        {/* Tickets Issued Today */}
        <div className="qms-infra-card">
          <div className="infra-icon-box">
            <Ticket size={18} />
          </div>
          <div className="infra-info-stack">
            <span className="infra-label">Tickets Issued</span>
            <span className="infra-big-val">{totalTicketsToday}</span>
            {statistics?.peakTime && (
              <span className="infra-sub-desc">Peak {statistics.peakTime}</span>
            )}
          </div>
        </div>
      </section>

      {/* 4. Main Content Row: Balanced 2-Panel Grid (Left: Chart, Right: Live Counters) */}
      <div className="qms-main-content-row">
        {/* Left Column: Tickets Issued by Hour Chart */}
        <section className="qms-section-box chart-section-card" aria-label="Applicant Flow Analytics">
          <div className="qms-section-header">
            <div className="section-title-wrap">
              <div className="section-title-text-group">
                <h3 className="section-main-heading">Tickets Issued by Hour</h3>
              </div>
            </div>
          </div>

          {/* SVG Smooth Flow Curve or Empty State */}
          {totalTicketsToday === 0 || hourlyData.every(v => v === 0) ? (
            <div className="qms-chart-empty-state">
              <div className="empty-chart-icon-wrap">
                <Ticket size={32} className="empty-chart-icon" />
              </div>
              <span className="empty-chart-title">No tickets issued today</span>
              <span className="empty-chart-subtitle">There is no ticket activity to display yet.</span>
            </div>
          ) : (
            <div className="qms-chart-canvas-box">
              <svg
                viewBox={`0 0 ${chartWidth} ${chartHeight}`}
                className="qms-patient-flow-vector"
                preserveAspectRatio="none"
              >
                <defs>
                  <linearGradient id="qmsFlowGradient" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0%" stopColor="#0284c7" stopOpacity="0.25" />
                    <stop offset="60%" stopColor="#0284c7" stopOpacity="0.06" />
                    <stop offset="100%" stopColor="#0284c7" stopOpacity="0.0" />
                  </linearGradient>
                </defs>

                {/* Horizontal Grid lines */}
                <line x1={chartPaddingX} y1={chartPaddingTop} x2={chartWidth - chartPaddingX} y2={chartPaddingTop} stroke="#e2e8f0" strokeDasharray="3,3" />
                <line x1={chartPaddingX} y1={chartPaddingTop + usableHeight * 0.33} x2={chartWidth - chartPaddingX} y2={chartPaddingTop + usableHeight * 0.33} stroke="#e2e8f0" strokeDasharray="3,3" />
                <line x1={chartPaddingX} y1={chartPaddingTop + usableHeight * 0.66} x2={chartWidth - chartPaddingX} y2={chartPaddingTop + usableHeight * 0.66} stroke="#e2e8f0" strokeDasharray="3,3" />
                <line x1={chartPaddingX} y1={chartHeight - chartPaddingBottom} x2={chartWidth - chartPaddingX} y2={chartHeight - chartPaddingBottom} stroke="#cbd5e1" />

                {/* Y Axis Value Labels */}
                <text x={chartPaddingX - 6} y={chartPaddingTop + 3} textAnchor="end" fill="#94a3b8" fontSize="9" fontWeight="600">{maxVal}</text>
                <text x={chartPaddingX - 6} y={chartPaddingTop + usableHeight * 0.5 + 3} textAnchor="end" fill="#94a3b8" fontSize="9" fontWeight="600">{Math.round(maxVal / 2)}</text>
                <text x={chartPaddingX - 6} y={chartHeight - chartPaddingBottom + 3} textAnchor="end" fill="#94a3b8" fontSize="9" fontWeight="600">0</text>

                {/* Area Gradient & Main Line Path */}
                <path d={areaD} fill="url(#qmsFlowGradient)" />
                <path d={pathD} fill="none" stroke="#0284c7" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" />

                {/* Interactive Hour Data Points */}
                {graphPoints.map((pt, i) => {
                  const isHovered = hoveredHour === i;
                  const isKeyHour = i % 3 === 0 || pt.val > 0;
                  if (!isKeyHour && !isHovered) return null;
                  return (
                    <g key={i} className="chart-data-point-group">
                      <circle
                        cx={pt.x}
                        cy={pt.y}
                        r={isHovered ? 5 : (pt.val > 0 ? 3.5 : 2)}
                        fill={pt.val > 0 ? "#0284c7" : "#cbd5e1"}
                        stroke="#ffffff"
                        strokeWidth="1.5"
                        onMouseEnter={() => setHoveredHour(i)}
                        onMouseLeave={() => setHoveredHour(null)}
                        style={{ cursor: 'pointer', transition: 'r 0.15s ease' }}
                      />
                      {isHovered && (
                        <g>
                          <rect
                            x={Math.max(10, Math.min(chartWidth - 70, pt.x - 30))}
                            y={Math.max(5, pt.y - 28)}
                            width="60"
                            height="20"
                            rx="4"
                            fill="#0f172a"
                          />
                          <text
                            x={Math.max(40, Math.min(chartWidth - 40, pt.x))}
                            y={Math.max(18, pt.y - 15)}
                            textAnchor="middle"
                            fill="#ffffff"
                            fontSize="9"
                            fontWeight="700"
                          >
                            {pt.hour}:00 • {pt.val}
                          </text>
                        </g>
                      )}
                    </g>
                  );
                })}

                {/* X Axis Time Labels */}
                <text x={chartPaddingX} y={chartHeight - 8} textAnchor="start" fill="#94a3b8" fontSize="9">12 AM</text>
                <text x={chartPaddingX + usableWidth * 0.25} y={chartHeight - 8} textAnchor="middle" fill="#94a3b8" fontSize="9">6 AM</text>
                <text x={chartPaddingX + usableWidth * 0.5} y={chartHeight - 8} textAnchor="middle" fill="#94a3b8" fontSize="9">12 PM</text>
                <text x={chartPaddingX + usableWidth * 0.75} y={chartHeight - 8} textAnchor="middle" fill="#94a3b8" fontSize="9">6 PM</text>
                <text x={chartWidth - chartPaddingX} y={chartHeight - 8} textAnchor="end" fill="#94a3b8" fontSize="9">11 PM</text>
              </svg>
            </div>
          )}
        </section>

        {/* Right Column: Live Counter Status Section with Filters */}
        <section className="qms-section-box counter-fleet-section" aria-label="Live Counter Status">
          <div className="qms-section-header">
            <div className="section-title-wrap">
              <div className="section-title-text-group">
                <h3 className="section-main-heading">Live Counter Status</h3>
              </div>
            </div>

            <div className="counter-controls-toolbar">
              {/* Counter Search Input */}
              <div className="qms-counter-search-box">
                <Search size={13} className="counter-search-icon" aria-hidden="true" />
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Search counters..."
                  className="qms-counter-search-input"
                  aria-label="Search counters by number, name, or department"
                />
                {searchQuery && (
                  <button
                    type="button"
                    onClick={() => setSearchQuery('')}
                    className="qms-search-clear-btn"
                    aria-label="Clear counter search"
                  >
                    ×
                  </button>
                )}
              </div>

              {/* Department Dropdown on Top Right */}
              {displayDepts.length > 0 && (
                <div className="qms-filter-dropdown-wrap">
                  <select
                    value={deptFilter}
                    onChange={(e) => setDeptFilter(e.target.value)}
                    className="qms-filter-select"
                    aria-label="Filter by department"
                  >
                    <option value="all">All Departments</option>
                    {displayDepts.map(d => (
                      <option key={d._id || d.id} value={d._id || d.id}>{d.name}</option>
                    ))}
                  </select>
                  <ChevronDown size={14} className="filter-chevron-icon" />
                </div>
              )}
            </div>
          </div>

          {/* Sub-bar: Status Filter Pills */}
          {/* Sub-bar: Status Filter Toggle Buttons */}
          <div className="status-filter-pills-bar" role="group" aria-label="Filter counters by status">
            <button
              type="button"
              aria-pressed={counterFilter === 'all'}
              className={`filter-pill-btn ${counterFilter === 'all' ? 'active' : ''}`}
              onClick={() => setCounterFilter('all')}
            >
              All ({displayCounters.length})
            </button>
            <button
              type="button"
              aria-pressed={counterFilter === 'available'}
              className={`filter-pill-btn ${counterFilter === 'available' ? 'active' : ''}`}
              onClick={() => setCounterFilter('available')}
            >
              Available ({availableCountersCount})
            </button>
            <button
              type="button"
              aria-pressed={counterFilter === 'serving'}
              className={`filter-pill-btn ${counterFilter === 'serving' ? 'active' : ''}`}
              onClick={() => setCounterFilter('serving')}
            >
              Serving ({busyCountersCount})
            </button>
            <button
              type="button"
              aria-pressed={counterFilter === 'break'}
              className={`filter-pill-btn ${counterFilter === 'break' ? 'active' : ''}`}
              onClick={() => setCounterFilter('break')}
            >
              Break ({breakCountersCount})
            </button>
            <button
              type="button"
              aria-pressed={counterFilter === 'offline'}
              className={`filter-pill-btn ${counterFilter === 'offline' ? 'active' : ''}`}
              onClick={() => setCounterFilter('offline')}
            >
              Offline ({offlineCountersCount})
            </button>
          </div>

          {/* Counter Cards Grid */}
          <div className="counters-fleet-grid">
            {sectionErrors?.counters ? (
              <div className="qms-section-error-state" role="alert">
                <AlertTriangle size={20} className="qms-section-error-icon" />
                <div className="qms-section-error-info">
                  <span className="qms-section-error-title">Unable to Load Counter Status</span>
                  <p className="qms-section-error-desc">{sectionErrors.counters}. Counter telemetry paused.</p>
                </div>
                {onManualRefresh && (
                  <button
                    type="button"
                    className="qms-btn-section-retry"
                    onClick={onManualRefresh}
                    disabled={isSyncing}
                  >
                    <RefreshCw size={12} className={isSyncing ? 'spin-icon' : ''} />
                    <span>Retry</span>
                  </button>
                )}
              </div>
            ) : filteredCounters.length > 0 ? (
              filteredCounters.map((counter, idx) => {
                const isEnabled = counter.enabled !== false && counter.status !== 'disabled';
                const rawTicket = counter.currentTicket;
                const hasTicket = Boolean(
                  (typeof rawTicket === 'object' && rawTicket !== null && (rawTicket.ticketNumber || rawTicket.number)) ||
                  (typeof rawTicket === 'string' && rawTicket.length > 0)
                );

                const ticketNum = typeof rawTicket === 'object' && rawTicket !== null
                  ? (rawTicket.ticketNumber || rawTicket.number || '—')
                  : (rawTicket || '—');

                const patientName = typeof rawTicket === 'object' && rawTicket !== null
                  ? rawTicket.patientName
                  : null;

                const rawStatus = (counter.status || 'offline').toLowerCase();
                let displayStatus = 'Offline';
                let dotClass = 'dot-offline';
                let pillClass = 'pill-offline';

                if (!isEnabled || rawStatus === 'disabled') {
                  displayStatus = 'Disabled';
                  dotClass = 'dot-disabled';
                  pillClass = 'pill-disabled';
                } else if (hasTicket || rawStatus === 'busy' || rawStatus === 'serving') {
                  displayStatus = 'Serving';
                  dotClass = 'dot-serving';
                  pillClass = 'pill-serving';
                } else if (rawStatus === 'break' || rawStatus === 'paused') {
                  displayStatus = 'Break';
                  dotClass = 'dot-break';
                  pillClass = 'pill-break';
                } else if (rawStatus === 'active' || rawStatus === 'available') {
                  displayStatus = 'Available';
                  dotClass = 'dot-available';
                  pillClass = 'pill-available';
                }

                const rawDept = counter.department;
                const deptName = typeof rawDept === 'object' && rawDept !== null
                  ? (rawDept.name || 'General')
                  : (rawDept || counter.departmentName || 'General');

                const counterPrimaryLabel = `Counter ${counter.counterNumber || (idx + 1)}`;

                return (
                  <div
                    key={counter._id || counter.id || idx}
                    className="counter-fleet-card"
                  >
                    {/* Card Top: Dot + Counter Title & Status Pill */}
                    <div className="card-top-header">
                      <div className="counter-title-group">
                        <span className={`status-dot ${dotClass}`}></span>
                        <span className="counter-name">{counterPrimaryLabel}</span>
                      </div>
                      <span className={`status-pill ${pillClass}`}>
                        {displayStatus}
                      </span>
                    </div>

                    {/* Department name */}
                    <div className="counter-dept-line">
                      {deptName}
                    </div>

                    {/* Ticket line */}
                    <div className="counter-ticket-line">
                      Ticket: {hasTicket ? ticketNum : '—'}
                      {patientName && (
                        <span className="patient-inline-note"> ({patientName})</span>
                      )}
                    </div>
                  </div>
                );
              })
            ) : (
              <div className="qms-empty-state-box">
                <div className="empty-state-icon">
                  <Monitor size={28} />
                </div>
                <span className="empty-state-title">
                  {counterFilter !== 'all' || deptFilter !== 'all' || searchQuery
                    ? 'No matching counters found'
                    : 'No counters configured'}
                </span>
                <p className="empty-state-desc">
                  {counterFilter !== 'all' || deptFilter !== 'all' || searchQuery
                    ? 'Adjust your filters above to see counters in other departments or states.'
                    : 'Add counters in the Counters management tab to begin serving applicants.'}
                </p>
              </div>
            )}
          </div>
        </section>
      </div>

      {/* 5. Full-Width Department Queue Overview Section */}
      <section className="qms-section-box dept-matrix-section full-width-section" aria-label="Department Queue Matrix">
        <div className="qms-section-header">
          <div className="section-title-wrap">
            <div className="section-title-text-group">
              <h3 className="section-main-heading">Department Queue Overview</h3>
            </div>
          </div>

          <div className="section-tab-switch" role="tablist" aria-label="Department Overview Tabs">
            <button
              type="button"
              role="tab"
              aria-selected={activeTabSection === 'departments'}
              className={`tab-switch-btn ${activeTabSection === 'departments' ? 'active' : ''}`}
              onClick={() => setActiveTabSection('departments')}
            >
              Departments ({displayDepts.length})
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTabSection === 'activities'}
              className={`tab-switch-btn ${activeTabSection === 'activities' ? 'active' : ''}`}
              onClick={() => setActiveTabSection('activities')}
            >
              Recent Logs
            </button>
          </div>
        </div>

        {activeTabSection === 'departments' ? (
          sectionErrors?.departments ? (
            <div className="qms-section-error-state" role="alert" style={{ margin: '16px 20px' }}>
              <AlertTriangle size={20} className="qms-section-error-icon" />
              <div className="qms-section-error-info">
                <span className="qms-section-error-title">Unable to Load Department Data</span>
                <p className="qms-section-error-desc">{sectionErrors.departments}. Queue status and live KPI metrics remain operational.</p>
              </div>
              {onManualRefresh && (
                <button
                  type="button"
                  className="qms-btn-section-retry"
                  onClick={onManualRefresh}
                  disabled={isSyncing}
                >
                  <RefreshCw size={12} className={isSyncing ? 'spin-icon' : ''} />
                  <span>Retry Department Sync</span>
                </button>
              )}
            </div>
          ) : (
            <div className="dept-matrix-container">
            <div className="dept-matrix-table-wrap">
              <table className="qms-clinical-table" aria-label="Departments Table">
                <thead>
                  <tr>
                    <th scope="col">Department</th>
                    <th scope="col">Waiting</th>
                    <th scope="col">Serving</th>
                    <th scope="col">Completed</th>
                    <th scope="col">Configured Est.</th>
                    <th scope="col">Queue State</th>
                  </tr>
                </thead>
                <tbody>
                  {displayDepts.length > 0 ? (
                     displayDepts.map((dept, idx) => {
                      const qStatus = dept.queueStatus || (dept.active !== false ? 'active' : 'ended');
                      let stateLabel = 'Active';
                      let dotColor = '#10B981';
                      if (qStatus === 'paused') {
                        stateLabel = 'Paused';
                        dotColor = '#F59E0B';
                      } else if (qStatus === 'ended' || dept.active === false) {
                        stateLabel = 'Inactive';
                        dotColor = '#64748B';
                      }

                      const waitCount = dept.waitingCount || 0;

                      return (
                        <tr key={dept._id || dept.id || idx}>
                          {/* Department Name */}
                          <td className="dept-name-cell">
                            <span className="dept-title-strong">{dept.name}</span>
                          </td>

                          {/* Waiting Count */}
                          <td className="table-numeric-cell">{waitCount}</td>

                          {/* Serving Count */}
                          <td className="table-numeric-cell">{dept.servingCount || 0}</td>

                          {/* Completed Today */}
                          <td className="table-numeric-cell">{dept.servedToday || dept.completedCount || 0}</td>

                          {/* Configured Wait Estimate */}
                          <td>~{dept.estimatedWaitTime || 15} min</td>

                          {/* Queue State */}
                          <td>
                            <span className="queue-state-pill">
                              <span className="status-dot" style={{ background: dotColor }}></span>
                              <span>{stateLabel}</span>
                            </span>
                          </td>
                        </tr>
                      );
                    })
                  ) : (
                    <tr>
                      <td colSpan="6" className="table-empty-cell">
                        <div className="empty-table-state">
                          <Building2 size={24} />
                          <span>No departments found in central database</span>
                          <small>Configure departments in the Departments tab</small>
                        </div>
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
            <p className="table-footer-note">Configured estimates are separate from measured wait times.</p>
          </div>
          )
        ) : (
          /* Recent Activity Timeline Tab */
          <div className="recent-activities-timeline">
            {displayActivities.length > 0 ? (
              displayActivities.map((act, idx) => {
                const actTime = act.timestamp || act.createdAt || new Date();
                const timeStr = new Date(actTime).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
                return (
                  <div key={act._id || act.id || idx} className="activity-timeline-item">
                    <div className="timeline-bullet-point"></div>
                    <div className="timeline-content-wrap">
                      <div className="timeline-header-line">
                        <span className="timeline-action-title">{act.action || 'Queue Event'}</span>
                        <span className="timeline-time-stamp">{timeStr}</span>
                      </div>
                      <p className="timeline-desc-text">{act.details || act.description || JSON.stringify(act)}</p>
                    </div>
                  </div>
                );
              })
            ) : (
              <div className="empty-table-state" style={{ padding: '30px 10px' }}>
                <Activity size={24} />
                <span>No recent activity logs recorded today</span>
                <small>New queue events will stream here in real time</small>
              </div>
            )}
          </div>
        )}
      </section>
    </div>
  );
};

export default DashboardView;
