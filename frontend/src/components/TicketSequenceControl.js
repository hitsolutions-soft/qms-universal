import React, { useState, useEffect, useCallback, useMemo } from 'react';
import {
  Hash,
  RefreshCw,
  Clock,
  Calendar,
  RotateCcw,
  ShieldAlert,
  CheckCircle2,
  AlertCircle,
  X,
  Info
} from 'lucide-react';
import { apiService } from '../services/apiService';
import { useAuth } from '../context/AuthContext';
import { useSocket } from '../context/SocketContext';
import './TicketSequenceControl.css';

function createRequestId() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

function formatInTimezone(isoString, timeZone, options = {}) {
  if (!isoString) return '—';
  const d = new Date(isoString);
  if (Number.isNaN(d.getTime())) return '—';
  try {
    return new Intl.DateTimeFormat('en-GB', {
      timeZone: timeZone || 'Asia/Karachi',
      day: '2-digit',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: true,
      ...options
    }).format(d);
  } catch (_) {
    return d.toLocaleString();
  }
}

function formatCountdown(targetIso) {
  if (!targetIso) return '';
  const diffMs = new Date(targetIso).getTime() - Date.now();
  if (!Number.isFinite(diffMs) || diffMs <= 0) return 'Imminent';
  const totalMin = Math.floor(diffMs / 60000);
  const hours = Math.floor(totalMin / 60);
  const minutes = totalMin % 60;
  if (hours > 0) return `in ${hours}h ${minutes}m`;
  return `in ${Math.max(1, minutes)}m`;
}

function getResetTypeLabel(type) {
  switch (type) {
    case 'manual':
      return 'Manual Override';
    case 'supervisor_override':
      return 'Supervisor Override';
    case 'auto_daily':
      return 'Automatic Daily';
    default:
      return 'Scheduled';
  }
}

export default function TicketSequenceControl() {
  const { user } = useAuth();
  const socket = useSocket();
  const isAdmin = String(user?.role || '').toLowerCase() === 'admin';

  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [data, setData] = useState(null);
  const [error, setError] = useState('');

  // Manual reset override state
  const [selectedIds, setSelectedIds] = useState([]);
  const [showResetForm, setShowResetForm] = useState(false);
  const [confirmation, setConfirmation] = useState('');
  const [supervisorOverride, setSupervisorOverride] = useState(false);
  const [supervisorConfirmation, setSupervisorConfirmation] = useState('');
  const [supervisorReason, setSupervisorReason] = useState('');
  const [pendingRequestId, setPendingRequestId] = useState(null);
  const [submitting, setSubmitting] = useState(false);
  const [resultMessage, setResultMessage] = useState(null);

  const loadSequenceInfo = useCallback(async (silent = false) => {
    if (!isAdmin) return;
    if (!silent) setLoading(true);
    setError('');
    try {
      const res = await apiService.get('/pending-queue/sequence');
      setData(res);
    } catch (err) {
      setError(err?.message || 'Unable to load ticket sequence status.');
    } finally {
      if (!silent) setLoading(false);
    }
  }, [isAdmin]);

  useEffect(() => {
    if (open) {
      loadSequenceInfo(false);
    }
  }, [open, loadSequenceInfo]);

  useEffect(() => {
    if (!open || !socket || typeof socket.on !== 'function') return undefined;
    const handleRefresh = () => loadSequenceInfo(true);
    socket.on('ticket-generated', handleRefresh);
    socket.on('ticket-sequence-reset', handleRefresh);
    socket.on('ticket-sequence-rolled-over', handleRefresh);
    return () => {
      socket.off('ticket-generated', handleRefresh);
      socket.off('ticket-sequence-reset', handleRefresh);
      socket.off('ticket-sequence-rolled-over', handleRefresh);
    };
  }, [open, socket, loadSequenceInfo]);

  useEffect(() => {
    if (!open) return undefined;
    const onKeyDown = (e) => {
      if (e.key === 'Escape' && !submitting) {
        setOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, submitting]);

  const departments = useMemo(
    () => (Array.isArray(data?.departments) ? data.departments : []),
    [data]
  );

  const totalIssuedToday = useMemo(
    () => departments.reduce((sum, d) => sum + Number(d.effectiveCurrentSequence ?? d.current_sequence ?? 0), 0),
    [departments]
  );

  const selectedDepartments = useMemo(
    () => departments.filter((d) => selectedIds.includes(d.id)),
    [departments, selectedIds]
  );

  const selectedActiveConsultations = useMemo(
    () => selectedDepartments.reduce((sum, d) => sum + Number(d.activeConsultations || 0), 0),
    [selectedDepartments]
  );

  const allSelected = departments.length > 0 && selectedIds.length === departments.length;

  const toggleSelectAll = () => {
    setPendingRequestId(null);
    setResultMessage(null);
    if (allSelected) {
      setSelectedIds([]);
    } else {
      setSelectedIds(departments.map((d) => d.id));
    }
  };

  const toggleDepartment = (id) => {
    setPendingRequestId(null);
    setResultMessage(null);
    setSelectedIds((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]
    );
  };

  const resetFormState = () => {
    setSelectedIds([]);
    setShowResetForm(false);
    setConfirmation('');
    setSupervisorOverride(false);
    setSupervisorConfirmation('');
    setSupervisorReason('');
    setPendingRequestId(null);
    setError('');
  };

  const handleClose = () => {
    if (submitting) return;
    setOpen(false);
    setResultMessage(null);
    resetFormState();
  };

  const needsSupervisorOverride = selectedActiveConsultations > 0;

  const canSubmitManualReset = Boolean(
    isAdmin &&
    !submitting &&
    selectedDepartments.length > 0 &&
    confirmation.trim() === 'RESET NUMBERING' &&
    (!needsSupervisorOverride || (
      supervisorOverride &&
      supervisorConfirmation.trim() === 'OVERRIDE ACTIVE TICKETS' &&
      supervisorReason.trim().length >= 5
    ))
  );

  const handleManualReset = async (e) => {
    if (e && e.preventDefault) e.preventDefault();
    if (!canSubmitManualReset) return;

    setSubmitting(true);
    setError('');
    setResultMessage(null);

    const requestId = pendingRequestId || createRequestId();
    setPendingRequestId(requestId);

    const payload = {
      requestId,
      confirmation: 'RESET NUMBERING',
      departments: selectedDepartments.map((d) => ({
        id: d.id,
        current_sequence: d.current_sequence,
        reset_id: d.reset_id,
        prefix: d.prefix
      })),
      ...(needsSupervisorOverride
        ? {
            supervisorOverride: true,
            supervisorConfirmation: supervisorConfirmation.trim(),
            supervisorReason: supervisorReason.trim()
          }
        : {})
    };

    try {
      const res = await apiService.post('/pending-queue/sequence/reset', payload);
      setResultMessage({
        type: 'success',
        text: res?.message || 'Ticket sequence restarted. Existing tickets and history remain unchanged.',
        details: Array.isArray(res?.departments)
          ? res.departments.map((d) => `${d.name}: next ticket ${d.nextNumber}`).join(' · ')
          : ''
      });
      resetFormState();
      await loadSequenceInfo(true);
      if (typeof window.__triggerDashboardFetch === 'function') {
        window.__triggerDashboardFetch(true);
      }
    } catch (err) {
      setError(err?.message || 'Unable to restart ticket sequence. Refresh preview and try again.');
    } finally {
      setSubmitting(false);
    }
  };

  if (!isAdmin) return null;

  const timezone = data?.timezone || 'Asia/Karachi';

  return (
    <>
      <button
        type="button"
        id="btn-header-ticket-sequence"
        className="btn-header-action btn-ticket-sequence-trigger"
        onClick={() => setOpen(true)}
        title="Inspect ticket numbering sequence, automatic daily reset schedule, or run authorized manual reset"
        aria-haspopup="dialog"
        aria-expanded={open}
      >
        <Hash size={14} aria-hidden="true" />
        <span>Ticket Sequence</span>
      </button>

      {open && (
        <div
          className="tsq-modal-overlay"
          onClick={(e) => {
            if (e.target === e.currentTarget) handleClose();
          }}
        >
          <section
            className="tsq-modal-card"
            role="dialog"
            aria-modal="true"
            aria-labelledby="tsq-modal-title"
          >
            {/* Header */}
            <header className="tsq-modal-header">
              <div className="tsq-header-left">
                <div className="tsq-header-icon" aria-hidden="true">
                  <Hash size={20} />
                </div>
                <div>
                  <h2 id="tsq-modal-title" className="tsq-modal-title">Ticket Sequence</h2>
                  <p className="tsq-modal-subtitle">
                    Automatic branch-local midnight rollover ({timezone}) with authorized manual override
                  </p>
                </div>
              </div>
              <div className="tsq-header-actions">
                <button
                  type="button"
                  className="tsq-btn tsq-btn-ghost"
                  onClick={() => loadSequenceInfo(false)}
                  disabled={loading || submitting}
                  title="Refresh live sequence state"
                >
                  <RefreshCw size={14} className={loading ? 'spin-icon' : ''} />
                  <span>Refresh</span>
                </button>
                <button
                  type="button"
                  className="tsq-icon-close"
                  onClick={handleClose}
                  disabled={submitting}
                  aria-label="Close Ticket Sequence dialog"
                >
                  <X size={17} />
                </button>
              </div>
            </header>

            <div className="tsq-modal-body">
              {/* Summary Strip */}
              <div className="tsq-summary-grid">
                <div className="tsq-kpi-card">
                  <span className="tsq-kpi-label">
                    <Hash size={13} aria-hidden="true" /> Current Sequence Total
                  </span>
                  <strong className="tsq-kpi-value">{loading && !data ? '…' : totalIssuedToday}</strong>
                  <span className="tsq-kpi-meta">
                    Across {departments.length} department{departments.length === 1 ? '' : 's'} ({data?.currentDate || 'Today'})
                  </span>
                </div>

                <div className="tsq-kpi-card">
                  <span className="tsq-kpi-label">
                    <Calendar size={13} aria-hidden="true" /> Last Reset Date
                  </span>
                  <strong className="tsq-kpi-value sm">
                    {data?.lastResetDate || data?.currentDate || '—'}
                  </strong>
                  <span className="tsq-kpi-meta">
                    {data?.lastResetAt
                      ? `${formatInTimezone(data.lastResetAt, timezone, { hour: '2-digit', minute: '2-digit', hour12: true, day: undefined, month: undefined, year: undefined })} · ${getResetTypeLabel(data.lastResetType)}`
                      : getResetTypeLabel(data?.lastResetType)}
                  </span>
                </div>

                <div className="tsq-kpi-card">
                  <span className="tsq-kpi-label">
                    <Clock size={13} aria-hidden="true" /> Next Automatic Reset
                  </span>
                  <strong className="tsq-kpi-value sm">
                    {data?.nextAutomaticResetAt
                      ? formatInTimezone(data.nextAutomaticResetAt, timezone, {
                          day: '2-digit',
                          month: 'short',
                          hour: '2-digit',
                          minute: '2-digit',
                          hour12: true
                        })
                      : 'Midnight'}
                  </strong>
                  <span className="tsq-kpi-meta">
                    {data?.nextAutomaticResetAt
                      ? `${formatCountdown(data.nextAutomaticResetAt)} · ${timezone}`
                      : timezone}
                  </span>
                </div>
              </div>

              {/* Preservation Guarantee Banner */}
              <div className="tsq-info-banner">
                <Info size={16} aria-hidden="true" />
                <span>
                  Automatic daily rollover runs offline at branch midnight without administrator action. Existing waiting, skipped, blocked, active, and historical tickets are never modified or deleted.
                </span>
              </div>

              {error && (
                <div className="tsq-alert tsq-alert-error" role="alert">
                  <AlertCircle size={16} aria-hidden="true" />
                  <span>{error}</span>
                </div>
              )}

              {resultMessage && (
                <div className="tsq-alert tsq-alert-success" role="status">
                  <CheckCircle2 size={16} aria-hidden="true" />
                  <div>
                    <div><strong>{resultMessage.text}</strong></div>
                    {resultMessage.details && <div className="tsq-alert-detail">{resultMessage.details}</div>}
                  </div>
                </div>
              )}

              {/* Department Sequences Table */}
              <div className="tsq-table-section">
                <div className="tsq-section-bar">
                  <h3>Department Sequences</h3>
                  {departments.length > 0 && (
                    <button
                      type="button"
                      className="tsq-btn tsq-btn-outline-warning"
                      onClick={() => {
                        setShowResetForm((prev) => !prev);
                        setError('');
                      }}
                    >
                      <RotateCcw size={14} aria-hidden="true" />
                      <span>{showResetForm ? 'Hide Manual Reset' : 'Manual Reset Override'}</span>
                    </button>
                  )}
                </div>

                <div className="tsq-table-wrap">
                  <table className="tsq-table">
                    <thead>
                      <tr>
                        {showResetForm && (
                          <th style={{ width: 38 }}>
                            <input
                              type="checkbox"
                              checked={allSelected}
                              onChange={toggleSelectAll}
                              aria-label="Select all departments"
                            />
                          </th>
                        )}
                        <th>Department</th>
                        <th>Current Sequence</th>
                        <th>Next Ticket</th>
                        <th>Last Reset</th>
                        <th>Live Queue</th>
                      </tr>
                    </thead>
                    <tbody>
                      {loading && departments.length === 0 ? (
                        <tr>
                          <td colSpan={showResetForm ? 6 : 5} className="tsq-empty-cell">
                            Loading department sequences…
                          </td>
                        </tr>
                      ) : departments.length === 0 ? (
                        <tr>
                          <td colSpan={showResetForm ? 6 : 5} className="tsq-empty-cell">
                            No departments configured yet.
                          </td>
                        </tr>
                      ) : (
                        departments.map((dept) => {
                          const effSeq = Number(dept.effectiveCurrentSequence ?? dept.current_sequence ?? 0);
                          const isChecked = selectedIds.includes(dept.id);
                          return (
                            <tr key={dept.id} className={isChecked ? 'is-selected' : ''}>
                              {showResetForm && (
                                <td>
                                  <input
                                    type="checkbox"
                                    checked={isChecked}
                                    onChange={() => toggleDepartment(dept.id)}
                                    aria-label={`Select ${dept.name}`}
                                  />
                                </td>
                              )}
                              <td>
                                <div className="tsq-dept-cell">
                                  <span className="tsq-prefix-pill">{dept.prefix || 'A'}</span>
                                  <div>
                                    <div className="tsq-dept-name">{dept.name}</div>
                                    {dept.pendingAutoRollover && (
                                      <span className="tsq-rollover-chip">Ready for new day rollover</span>
                                    )}
                                  </div>
                                </div>
                              </td>
                              <td>
                                <span className="tsq-mono-strong">
                                  {dept.currentTicketLabel || `${dept.prefix || 'A'}000`}
                                </span>
                                <span className="tsq-muted-inline"> (#{effSeq})</span>
                              </td>
                              <td>
                                <span className="tsq-next-badge">{dept.nextTicketNumber || dept.nextAfterReset}</span>
                              </td>
                              <td>
                                <div className="tsq-date-col">
                                  <span>{dept.lastResetDate || dept.sequenceDay || '—'}</span>
                                  <small>{getResetTypeLabel(dept.lastResetType)}</small>
                                </div>
                              </td>
                              <td>
                                <div className="tsq-queue-badges">
                                  <span className="tsq-mini-pill">Waiting: {dept.waitingTickets ?? 0}</span>
                                  {(dept.activeConsultations || 0) > 0 && (
                                    <span className="tsq-mini-pill warn">
                                      Active: {dept.activeConsultations}
                                    </span>
                                  )}
                                </div>
                              </td>
                            </tr>
                          );
                        })
                      )}
                    </tbody>
                  </table>
                </div>
              </div>

              {/* Authorized Manual Reset Confirmation Panel */}
              {showResetForm && (
                <form className="tsq-reset-panel" onSubmit={handleManualReset}>
                  <div className="tsq-reset-panel-head">
                    <ShieldAlert size={18} color="#d97706" aria-hidden="true" />
                    <div>
                      <h4>Authorized Manual Sequence Reset</h4>
                      <p>
                        Select one or more departments above to restart their numbering from the configured initial sequence ({selectedDepartments[0]?.nextAfterReset || 'prefix+001'}). Existing tickets and history are preserved.
                      </p>
                    </div>
                  </div>

                  {needsSupervisorOverride && (
                    <div className="tsq-override-box">
                      <div className="tsq-override-warning">
                        <AlertCircle size={15} aria-hidden="true" />
                        <span>
                          {selectedActiveConsultations} active in-service ticket(s) (called/serving/hold) exist in selected department(s). Supervisor override authorization is required.
                        </span>
                      </div>

                      <label className="tsq-checkbox-row">
                        <input
                          type="checkbox"
                          checked={supervisorOverride}
                          onChange={(e) => setSupervisorOverride(e.target.checked)}
                          disabled={submitting}
                        />
                        <span>Authorize supervisor override while active in-service tickets remain untouched</span>
                      </label>

                      {supervisorOverride && (
                        <div className="tsq-override-fields">
                          <label className="tsq-field">
                            <span>Type <code>OVERRIDE ACTIVE TICKETS</code> to confirm</span>
                            <input
                              type="text"
                              autoComplete="off"
                              value={supervisorConfirmation}
                              onChange={(e) => setSupervisorConfirmation(e.target.value)}
                              placeholder="OVERRIDE ACTIVE TICKETS"
                              disabled={submitting}
                            />
                          </label>
                          <label className="tsq-field">
                            <span>Supervisor justification (min 5 characters)</span>
                            <input
                              type="text"
                              value={supervisorReason}
                              onChange={(e) => setSupervisorReason(e.target.value)}
                              placeholder="Reason for mid-session manual sequence restart"
                              disabled={submitting}
                            />
                          </label>
                        </div>
                      )}
                    </div>
                  )}

                  <div className="tsq-confirm-row">
                    <label className="tsq-field" htmlFor="tsq-confirm-input">
                      <span>Type <code>RESET NUMBERING</code> to confirm manual reset</span>
                      <input
                        id="tsq-confirm-input"
                        type="text"
                        autoComplete="off"
                        value={confirmation}
                        onChange={(e) => setConfirmation(e.target.value)}
                        placeholder="RESET NUMBERING"
                        disabled={submitting}
                      />
                    </label>

                    <button
                      type="submit"
                      id="btn-tsq-confirm-reset"
                      className="tsq-btn tsq-btn-danger"
                      disabled={!canSubmitManualReset}
                    >
                      <RotateCcw size={14} className={submitting ? 'spin-icon' : ''} />
                      <span>
                        {submitting
                          ? 'Resetting…'
                          : `Reset Sequence (${selectedDepartments.length})`}
                      </span>
                    </button>
                  </div>
                </form>
              )}
            </div>

            <footer className="tsq-modal-footer">
              <span className="tsq-footer-hint">
                Shared across all dispensers &amp; counters via PostgreSQL transactional locks
              </span>
              <button
                type="button"
                className="tsq-btn tsq-btn-secondary"
                onClick={handleClose}
                disabled={submitting}
              >
                Close
              </button>
            </footer>
          </section>
        </div>
      )}
    </>
  );
}
