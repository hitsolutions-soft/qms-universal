import React, { useState, useEffect, useRef } from 'react';
import {
  AlertTriangle,
  RotateCcw,
  CheckCircle2,
  Lock,
  Eye,
  EyeOff,
  ShieldAlert,
  Database,
  Printer,
  X,
  FileText,
  RefreshCw,
  Info
} from 'lucide-react';
import { settingsService } from '../../../services/settingsService';

const CONFIRMATION_PHRASE = 'RESET ALL TICKETS';

const ResetAllTicketsModal = ({ onClose, onSuccess, setMessage }) => {
  const [loadingPreview, setLoadingPreview] = useState(true);
  const [previewError, setPreviewError] = useState('');
  const [previewData, setPreviewData] = useState(null);

  const [confirmInputText, setConfirmInputText] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);

  const [acknowledgedScope, setAcknowledgedScope] = useState(false);
  const [acknowledgedBackup, setAcknowledgedBackup] = useState(false);

  const [countdown, setCountdown] = useState(3);
  const countdownTimerRef = useRef(null);
  const inputRef = useRef(null);

  const [executing, setExecuting] = useState(false);
  const [executionError, setExecutionError] = useState('');
  const [outcomeData, setOutcomeData] = useState(null);

  // Client-generated unique Request ID for idempotent retries
  const requestIdRef = useRef(
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : 'reset_' + Date.now() + '_' + Math.random().toString(36).substring(2, 9)
  );

  // 1. Fetch live preview counts
  const fetchPreview = async () => {
    setLoadingPreview(true);
    setPreviewError('');
    try {
      const res = await settingsService.getResetAllTicketsPreview();
      if (res && res.success) {
        setPreviewData(res);
      } else {
        throw new Error(res?.error || 'Failed to fetch ticket metrics');
      }
    } catch (err) {
      console.error('Error loading reset preview:', err);
      setPreviewError(err.message || 'Unable to query live queue metrics');
    } finally {
      setLoadingPreview(false);
    }
  };

  useEffect(() => {
    fetchPreview();
  }, []);

  // 2. Countdown timer
  useEffect(() => {
    setCountdown(3);
    if (countdownTimerRef.current) clearInterval(countdownTimerRef.current);
    countdownTimerRef.current = setInterval(() => {
      setCountdown((prev) => {
        if (prev <= 1) {
          clearInterval(countdownTimerRef.current);
          return 0;
        }
        return prev - 1;
      });
    }, 1000);

    const focusTimer = setTimeout(() => inputRef.current?.focus(), 150);

    return () => {
      if (countdownTimerRef.current) clearInterval(countdownTimerRef.current);
      clearTimeout(focusTimer);
    };
  }, []);

  // 3. Escape key closes modal if not executing
  useEffect(() => {
    const handleKeyDown = (e) => {
      if (e.key === 'Escape' && !executing) onClose();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [onClose, executing]);

  const phraseMatch = confirmInputText.trim() === CONFIRMATION_PHRASE;
  const isPasswordEntered = password.trim().length > 0;
  const canConfirm =
    phraseMatch &&
    isPasswordEntered &&
    acknowledgedScope &&
    acknowledgedBackup &&
    countdown === 0 &&
    !executing;

  // 4. Handle Execution
  const handleExecute = async () => {
    if (!canConfirm) return;
    setExecuting(true);
    setExecutionError('');

    try {
      const res = await settingsService.resetAllTickets({
        confirmation: confirmInputText.trim(),
        password: password.trim(),
        requestId: requestIdRef.current
      });

      if (!res || !res.success) {
        throw new Error(res?.error || 'Reset operation failed');
      }

      setOutcomeData(res);
      if (typeof onSuccess === 'function') {
        onSuccess(res);
      }
    } catch (err) {
      console.error('Error executing Reset All Tickets:', err);
      setExecutionError(err.message || 'Reset All Tickets failed');
    } finally {
      setExecuting(false);
    }
  };

  const preview = previewData?.preview || {};
  const totalTickets = preview.totalTickets ?? 0;
  const activeTickets = preview.activeTickets ?? 0;
  const heldTickets = preview.heldTickets ?? 0;
  const completedTickets = preview.completedTickets ?? 0;
  const departmentsCount = preview.departmentsCount ?? 0;
  const pendingPrintJobs = preview.pendingPrintJobs ?? 0;

  return (
    <div
      className="settings-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="reset-all-tickets-modal-title"
      onClick={(e) => {
        if (e.target === e.currentTarget && !executing) onClose();
      }}
    >
      <div
        className="settings-danger-modal-box critical-op"
        style={{ maxWidth: 580, maxHeight: '90vh', overflowY: 'auto' }}
      >
        {/* Header */}
        <div className="settings-modal-header">
          <div className="modal-danger-title">
            <div className="modal-danger-icon critical">
              <ShieldAlert size={22} aria-hidden="true" />
            </div>
            <div>
              <h3 id="reset-all-tickets-modal-title" style={{ color: '#991b1b', margin: 0 }}>
                Reset All Tickets
              </h3>
              <p style={{ margin: 0, color: '#b91c1c', fontSize: '0.8rem' }}>
                ADMINISTRATOR AUTHORIZATION REQUIRED • DANGER ZONE
              </p>
            </div>
          </div>
          <button
            type="button"
            className="modal-close-icon-btn"
            onClick={onClose}
            aria-label="Close dialog"
            disabled={executing}
          >
            <X size={18} />
          </button>
        </div>

        {/* Body */}
        <div className="settings-modal-body" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          {/* Outcome Screen if finished */}
          {outcomeData ? (
            <div style={{ textAlign: 'center', padding: '16px 8px' }}>
              <div
                style={{
                  width: 52,
                  height: 52,
                  borderRadius: '50%',
                  background: '#DCFCE7',
                  color: '#15803D',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  margin: '0 auto 12px'
                }}
              >
                <CheckCircle2 size={32} />
              </div>
              <h4 style={{ color: '#15803D', margin: '0 0 6px', fontSize: '1.15rem' }}>
                Reset Completed Successfully
              </h4>
              <p style={{ color: '#374151', fontSize: '0.875rem', margin: '0 0 16px' }}>
                All ticket records across all departments have been cleared. Ticket sequence numbering has been reset to 001.
              </p>

              <div
                style={{
                  background: '#F9FAFB',
                  border: '1px solid #E5E7EB',
                  borderRadius: 8,
                  padding: 12,
                  textAlign: 'left',
                  fontSize: '0.82rem',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 6
                }}
              >
                <div>
                  <strong>Tickets Cleared:</strong> {outcomeData.ticketsCleared ?? totalTickets}
                </div>
                <div>
                  <strong>Departments Sequence Reset:</strong> {outcomeData.departmentsReset ?? departmentsCount} (Next Ticket: 001)
                </div>
                <div>
                  <strong>Counters Released:</strong> {outcomeData.countersReset ?? 0}
                </div>
                {outcomeData.backup?.filename && (
                  <div>
                    <strong>Verified Backup:</strong> {outcomeData.backup.filename} ({outcomeData.backup.formattedSize})
                  </div>
                )}
                {outcomeData.cloudSync?.message && (
                  <div>
                    <strong>Cloud Sync:</strong> {outcomeData.cloudSync.message}
                  </div>
                )}
                {outcomeData.printSpoolerNote && (
                  <div style={{ color: '#6B7280', fontSize: '0.78rem', marginTop: 4 }}>
                    <Info size={12} style={{ display: 'inline', marginRight: 4 }} />
                    {outcomeData.printSpoolerNote}
                  </div>
                )}
              </div>

              <button
                type="button"
                className="btn-primary-action"
                style={{ marginTop: 20, width: '100%', justifyContent: 'center' }}
                onClick={onClose}
              >
                Close & Refresh
              </button>
            </div>
          ) : (
            <>
              {/* Affected Ticket Counts Card */}
              <div
                style={{
                  background: '#FEF2F2',
                  border: '1px solid #FECACA',
                  borderRadius: 8,
                  padding: '12px 14px'
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 8 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <RotateCcw size={16} color="#DC2626" />
                    <strong style={{ color: '#991B1B', fontSize: '0.85rem' }}>
                      Affected Operational Records
                    </strong>
                  </div>
                  {loadingPreview ? (
                    <span style={{ fontSize: '0.75rem', color: '#9CA3AF' }}>Querying DB...</span>
                  ) : (
                    <button
                      type="button"
                      onClick={fetchPreview}
                      style={{
                        background: 'none',
                        border: 'none',
                        cursor: 'pointer',
                        color: '#6B7280',
                        display: 'flex',
                        alignItems: 'center',
                        gap: 4,
                        fontSize: '0.75rem'
                      }}
                      title="Refresh counts"
                    >
                      <RefreshCw size={12} /> Refresh
                    </button>
                  )}
                </div>

                {loadingPreview ? (
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '8px 0', color: '#6B7280', fontSize: '0.82rem' }}>
                    <div className="settings-skeleton-spinner" style={{ width: 14, height: 14 }} />
                    <span>Loading real-time ticket counts from PostgreSQL database...</span>
                  </div>
                ) : previewError ? (
                  <div style={{ color: '#B91C1C', fontSize: '0.82rem' }}>
                    ⚠️ {previewError} — <button onClick={fetchPreview} style={{ textDecoration: 'underline', background: 'none', border: 'none', color: '#B91C1C', cursor: 'pointer' }}>Retry</button>
                  </div>
                ) : (
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 8 }}>
                    <div style={{ background: 'var(--bg-card)', padding: '8px 10px', borderRadius: 6, border: '1px solid var(--status-danger-border)' }}>
                      <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)', textTransform: 'uppercase' }}>Total Tickets</div>
                      <div style={{ fontSize: '1.25rem', fontWeight: 700, color: 'var(--status-danger)' }}>{totalTickets}</div>
                    </div>
                    <div style={{ background: 'var(--bg-card)', padding: '8px 10px', borderRadius: 6, border: '1px solid var(--status-danger-border)' }}>
                      <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)', textTransform: 'uppercase' }}>Active in Queue</div>
                      <div style={{ fontSize: '1.25rem', fontWeight: 700, color: 'var(--status-warning)' }}>{activeTickets}</div>
                    </div>
                    <div style={{ background: 'var(--bg-card)', padding: '8px 10px', borderRadius: 6, border: '1px solid var(--status-danger-border)' }}>
                      <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)', textTransform: 'uppercase' }}>On Hold</div>
                      <div style={{ fontSize: '1.25rem', fontWeight: 700, color: 'var(--text-secondary)' }}>{heldTickets}</div>
                    </div>
                  </div>
                )}

                {!loadingPreview && !previewError && (
                  <div style={{ marginTop: 8, fontSize: '0.78rem', color: '#7F1D1D', display: 'flex', gap: 12, flexWrap: 'wrap' }}>
                    <span>• Completed tickets: <strong>{completedTickets}</strong></span>
                    <span>• Active departments: <strong>{departmentsCount}</strong></span>
                    <span>• Pending in-memory print jobs: <strong>{pendingPrintJobs}</strong></span>
                  </div>
                )}
              </div>

              {/* Scope & Preservation Explanations */}
              <div
                style={{
                  background: '#EFF6FF',
                  border: '1px solid #BFDBFE',
                  borderRadius: 8,
                  padding: '10px 12px',
                  fontSize: '0.8rem',
                  lineHeight: 1.45,
                  color: '#1E40AF'
                }}
              >
                <div style={{ fontWeight: 600, marginBottom: 4, display: 'flex', alignItems: 'center', gap: 6 }}>
                  <Database size={15} />
                  <span>Scope of Action:</span>
                </div>
                <div style={{ color: '#1E3A8A' }}>
                  • <strong>Cleared:</strong> All ticket history, active queue tokens, and ticket-based operational reports across every department. Next ticket starts at <strong>001</strong> using each department's existing prefix.
                </div>
                <div style={{ color: '#065F46', marginTop: 6 }}>
                  • <strong>Preserved:</strong> Departments, counters, users, login credentials, permanent links, displays, dispensers, media, audio, settings, and historical security audit records.
                </div>
                <div style={{ color: '#4B5563', marginTop: 6, fontSize: '0.76rem' }}>
                  • <strong>Automated Safeguard:</strong> An atomic, recoverable database backup snapshot will be verified on disk before any ticket records are deleted.
                </div>
              </div>

              {/* Execution Error Banner if any */}
              {executionError && (
                <div
                  style={{
                    background: '#FEF2F2',
                    border: '1px solid #EF4444',
                    borderRadius: 6,
                    padding: '8px 12px',
                    color: '#B91C1C',
                    fontSize: '0.82rem'
                  }}
                >
                  <strong>Execution Error:</strong> {executionError}
                </div>
              )}

              {/* Verification Inputs */}
              <div style={{ display: 'flex', flexDirection: 'column', gap: 12, marginTop: 4 }}>
                {/* 1. Typed Confirmation Phrase */}
                <div className="danger-type-confirm-box" style={{ margin: 0 }}>
                  <label htmlFor="confirm-reset-all-tickets-input" className="danger-type-label" style={{ fontSize: '0.82rem' }}>
                    Type <strong className="danger-phrase">{CONFIRMATION_PHRASE}</strong> to confirm:
                  </label>
                  <input
                    id="confirm-reset-all-tickets-input"
                    ref={inputRef}
                    type="text"
                    value={confirmInputText}
                    onChange={(e) => setConfirmInputText(e.target.value)}
                    placeholder={CONFIRMATION_PHRASE}
                    className={`danger-input-confirm ${phraseMatch ? 'valid' : ''}`}
                    disabled={executing}
                    autoComplete="off"
                    spellCheck={false}
                    aria-invalid={!phraseMatch && confirmInputText.length > 0}
                  />
                </div>

                {/* 2. Administrator Password */}
                <div>
                  <label
                    htmlFor="reset-admin-password-input"
                    style={{
                      display: 'block',
                      fontSize: '0.82rem',
                      fontWeight: 600,
                      color: '#374151',
                      marginBottom: 4
                    }}
                  >
                    Current Administrator Password:
                  </label>
                  <div style={{ position: 'relative' }}>
                    <input
                      id="reset-admin-password-input"
                      type={showPassword ? 'text' : 'password'}
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      placeholder="Enter your administrator password"
                      className="danger-input-confirm"
                      style={{ paddingRight: 36, width: '100%', boxSizing: 'border-box' }}
                      disabled={executing}
                      autoComplete="current-password"
                    />
                    <button
                      type="button"
                      onClick={() => setShowPassword(!showPassword)}
                      style={{
                        position: 'absolute',
                        right: 10,
                        top: '50%',
                        transform: 'translateY(-50%)',
                        background: 'none',
                        border: 'none',
                        cursor: 'pointer',
                        color: '#6B7280'
                      }}
                      tabIndex={-1}
                      aria-label={showPassword ? 'Hide password' : 'Show password'}
                    >
                      {showPassword ? <EyeOff size={16} /> : <Eye size={16} />}
                    </button>
                  </div>
                </div>

                {/* 3. Acknowledgements */}
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 2 }}>
                  <label className="danger-ack-row" style={{ margin: 0 }}>
                    <input
                      type="checkbox"
                      checked={acknowledgedScope}
                      onChange={(e) => setAcknowledgedScope(e.target.checked)}
                      disabled={executing}
                      id="ack-reset-scope"
                    />
                    <span>
                      I understand that all ticket history and reports will be cleared, and department sequences will restart at 001.
                    </span>
                  </label>

                  <label className="danger-ack-row" style={{ margin: 0 }}>
                    <input
                      type="checkbox"
                      checked={acknowledgedBackup}
                      onChange={(e) => setAcknowledgedBackup(e.target.checked)}
                      disabled={executing}
                      id="ack-reset-backup"
                    />
                    <span>
                      I authorize pre-reset database backup creation and serialization against ticket issuance and queue actions.
                    </span>
                  </label>
                </div>
              </div>
            </>
          )}
        </div>

        {/* Footer */}
        {!outcomeData && (
          <div className="settings-modal-footer">
            <button
              type="button"
              className="btn-secondary-action"
              onClick={onClose}
              disabled={executing}
            >
              Cancel
            </button>
            <button
              type="button"
              className="btn-danger-action"
              onClick={handleExecute}
              disabled={!canConfirm}
              id="btn-execute-reset-all-tickets"
              style={{
                background: canConfirm
                  ? 'linear-gradient(135deg, #DC2626 0%, #991B1B 100%)'
                  : undefined
              }}
            >
              {executing ? (
                <>
                  <div className="settings-skeleton-spinner" style={{ width: 14, height: 14, borderWidth: 2 }} />
                  Resetting Tickets & Serializing DB...
                </>
              ) : countdown > 0 ? (
                <>
                  <Lock size={15} aria-hidden="true" />
                  <span>Wait {countdown}s…</span>
                </>
              ) : (
                <>
                  <AlertTriangle size={15} aria-hidden="true" />
                  <span>Reset All Tickets</span>
                </>
              )}
            </button>
          </div>
        )}
      </div>
    </div>
  );
};

export default ResetAllTicketsModal;
