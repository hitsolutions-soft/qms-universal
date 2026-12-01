import React, { useState, useEffect, useCallback } from 'react';
import {
  ResponsiveContainer,
  LineChart,
  Line,
  BarChart,
  Bar,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip
} from 'recharts';
import {
  Star,
  MessageSquare,
  AlertTriangle,
  QrCode,
  MonitorSmartphone,
  Download,
  RefreshCw
} from 'lucide-react';
import { feedbackService } from '../../services/feedbackService';
import { pickLocale } from './FeedbackFormRenderer';

const FeedbackDashboard = ({ filters, onFiltersChange, departments = [], services = [], questionnaires = [] }) => {
  const [report, setReport] = useState(null);
  const [loading, setLoading] = useState(true);
  const [exporting, setExporting] = useState(null);
  const [error, setError] = useState(null);

  const loadReport = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await feedbackService.getSummaryReport(filters);
      setReport(res.report || null);
    } catch (err) {
      setError(err.message || 'Failed to load feedback analytics.');
    } finally {
      setLoading(false);
    }
  }, [filters]);

  useEffect(() => {
    loadReport();
  }, [loadReport]);

  const handleExport = async (format) => {
    setExporting(format);
    setError(null);
    try {
      await feedbackService.exportReport(filters, format);
    } catch (err) {
      setError(err.message);
    } finally {
      setExporting(null);
    }
  };

  const kpis = report?.kpis || {};

  return (
    <div className="fb-dashboard">
      {/* Shared Filter Bar */}
      <div className="fb-filter-bar">
        <div className="fb-filter-group">
          <label>From</label>
          <input
            type="date"
            value={filters.startDate || ''}
            onChange={(e) => onFiltersChange({ ...filters, startDate: e.target.value })}
          />
        </div>
        <div className="fb-filter-group">
          <label>To</label>
          <input
            type="date"
            value={filters.endDate || ''}
            onChange={(e) => onFiltersChange({ ...filters, endDate: e.target.value })}
          />
        </div>
        <div className="fb-filter-group">
          <label>Department</label>
          <select
            value={filters.departmentId || 'all'}
            onChange={(e) => onFiltersChange({ ...filters, departmentId: e.target.value, serviceId: 'all' })}
          >
            <option value="all">All Departments</option>
            {departments.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
          </select>
        </div>
        {services.length > 0 && (
          <div className="fb-filter-group">
            <label>Service</label>
            <select
              value={filters.serviceId || 'all'}
              onChange={(e) => onFiltersChange({ ...filters, serviceId: e.target.value })}
            >
              <option value="all">All Services</option>
              {services
                .filter((s) => filters.departmentId === 'all' || s.departmentId === filters.departmentId)
                .map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
            </select>
          </div>
        )}
        <div className="fb-filter-group">
          <label>Questionnaire</label>
          <select
            value={filters.questionnaireId || 'all'}
            onChange={(e) => onFiltersChange({ ...filters, questionnaireId: e.target.value })}
          >
            <option value="all">All Questionnaires</option>
            {questionnaires.map((q) => (
              <option key={q.id} value={q.id}>{pickLocale(q.title, 'en') || q.code}</option>
            ))}
          </select>
        </div>
        <div className="fb-filter-group">
          <label>Channel</label>
          <select
            value={filters.channel || 'all'}
            onChange={(e) => onFiltersChange({ ...filters, channel: e.target.value })}
          >
            <option value="all">All Channels</option>
            <option value="dispenser">Feedback Dispenser</option>
            <option value="qr">Mobile QR</option>
          </select>
        </div>
        <div className="fb-filter-actions">
          <button type="button" className="fb-btn fb-btn-outline" onClick={loadReport} disabled={loading}>
            <RefreshCw size={14} /> Refresh
          </button>
          <button type="button" className="fb-btn fb-btn-primary" onClick={() => handleExport('xlsx')} disabled={Boolean(exporting)}>
            <Download size={14} /> {exporting === 'xlsx' ? 'Exporting...' : 'Excel (.xlsx)'}
          </button>
          <button type="button" className="fb-btn fb-btn-outline" onClick={() => handleExport('csv')} disabled={Boolean(exporting)}>
            <Download size={14} /> {exporting === 'csv' ? 'Exporting...' : 'CSV'}
          </button>
        </div>
      </div>

      {error && <div className="fb-banner fb-banner-error">{error}</div>}

      {/* KPI Cards */}
      <div className="fb-kpi-grid">
        <div className="fb-kpi-card">
          <div className="fb-kpi-icon blue"><MessageSquare size={20} /></div>
          <div>
            <span className="fb-kpi-label">Total Responses</span>
            <strong className="fb-kpi-val">{kpis.totalResponses ?? 0}</strong>
            <small>{kpis.ticketLinkedResponses ?? 0} ticket-linked · {kpis.anonymousResponses ?? 0} anonymous</small>
          </div>
        </div>
        <div className="fb-kpi-card">
          <div className="fb-kpi-icon amber"><Star size={20} /></div>
          <div>
            <span className="fb-kpi-label">Satisfaction Score</span>
            <strong className="fb-kpi-val">
              {kpis.avgSatisfactionScore !== null && kpis.avgSatisfactionScore !== undefined ? `${kpis.avgSatisfactionScore}%` : '—'}
            </strong>
            <small>
              {kpis.avgRatingEquivalent !== null && kpis.avgRatingEquivalent !== undefined ? `${kpis.avgRatingEquivalent} / 5.0 avg` : 'No rated responses'}
            </small>
          </div>
        </div>
        <div className="fb-kpi-card">
          <div className="fb-kpi-icon red"><AlertTriangle size={20} /></div>
          <div>
            <span className="fb-kpi-label">Complaints Flagged</span>
            <strong className="fb-kpi-val">{kpis.totalComplaints ?? 0}</strong>
            <small>{kpis.complaintRatePct ?? 0}% rate · {kpis.openComplaints ?? 0} open</small>
          </div>
        </div>
        <div className="fb-kpi-card">
          <div className="fb-kpi-icon green"><QrCode size={20} /></div>
          <div>
            <span className="fb-kpi-label">Channel Split</span>
            <strong className="fb-kpi-val">
              <MonitorSmartphone size={16} style={{ verticalAlign: 'middle' }} /> {kpis.dispenserResponses ?? 0} / <QrCode size={16} style={{ verticalAlign: 'middle' }} /> {kpis.qrResponses ?? 0}
            </strong>
            <small>Dispenser vs. Mobile QR</small>
          </div>
        </div>
      </div>

      {/* Charts Row */}
      <div className="fb-charts-grid">
        <div className="fb-card">
          <h4>Satisfaction Trend Over Time</h4>
          {(report?.trends || []).length === 0 ? (
            <div className="fb-empty-chart">No responses in selected period.</div>
          ) : (
            <div style={{ width: '100%', height: 260 }}>
              <ResponsiveContainer>
                <LineChart data={report.trends}>
                  <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
                  <XAxis dataKey="day" fontSize={12} />
                  <YAxis domain={[0, 100]} fontSize={12} />
                  <Tooltip />
                  <Line type="monotone" dataKey="avgScore" name="Satisfaction (%)" stroke="#0284c7" strokeWidth={2.5} dot={{ r: 3 }} />
                </LineChart>
              </ResponsiveContainer>
            </div>
          )}
        </div>

        <div className="fb-card">
          <h4>Rating Distribution (1–5 Equivalent)</h4>
          <div style={{ width: '100%', height: 260 }}>
            <ResponsiveContainer>
              <BarChart data={report?.ratingDistribution || []}>
                <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
                <XAxis dataKey="rating" fontSize={12} />
                <YAxis allowDecimals={false} fontSize={12} />
                <Tooltip />
                <Bar dataKey="count" name="Responses" fill="#0ea5e9" radius={[6, 6, 0, 0]} />
              </BarChart>
            </ResponsiveContainer>
          </div>
        </div>
      </div>

      {/* Breakdown Tables */}
      <div className="fb-charts-grid">
        <div className="fb-card">
          <h4>Department Performance</h4>
          <table className="fb-table">
            <thead>
              <tr>
                <th>Department</th>
                <th>Responses</th>
                <th>Avg Score</th>
                <th>Complaints</th>
              </tr>
            </thead>
            <tbody>
              {(report?.departmentBreakdown || []).length === 0 ? (
                <tr><td colSpan={4} className="fb-muted">No department data.</td></tr>
              ) : (
                report.departmentBreakdown.map((d, i) => (
                  <tr key={d.departmentId || i}>
                    <td><strong>{d.departmentName}</strong></td>
                    <td>{d.responses}</td>
                    <td>{d.avgScore !== null ? `${d.avgScore}%` : '—'}</td>
                    <td>{d.complaints} ({d.complaintRatePct}%)</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>

        <div className="fb-card">
          <h4>Complaint Drivers &amp; Question Insights</h4>
          {(report?.complaintDrivers || []).length > 0 && (
            <div className="fb-drivers-chips">
              {report.complaintDrivers.map((c) => (
                <span key={c.reason} className="fb-driver-pill">
                  {c.reason} <strong>({c.count})</strong>
                </span>
              ))}
            </div>
          )}
          <table className="fb-table">
            <thead>
              <tr>
                <th>Question</th>
                <th>Answers</th>
                <th>Avg Score</th>
                <th>Flags</th>
              </tr>
            </thead>
            <tbody>
              {(report?.questionBreakdown || []).length === 0 ? (
                <tr><td colSpan={4} className="fb-muted">No question analytics yet.</td></tr>
              ) : (
                report.questionBreakdown.map((q) => (
                  <tr key={q.questionKey}>
                    <td>{pickLocale(q.label, 'en') || q.questionKey}</td>
                    <td>{q.answerCount}</td>
                    <td>{q.avgScore !== null ? `${q.avgScore}%` : '—'}</td>
                    <td>{q.complaintTriggers}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
};

export default FeedbackDashboard;
