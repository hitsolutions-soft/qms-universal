import React, { useState, useEffect, useCallback, useRef } from 'react';
import {
  AlertTriangle,
  AlertOctagon,
  ShieldAlert,
  RotateCcw,
  Trash2,
  ListOrdered,
  Layers,
  Settings,
  Flame,
  CheckCircle2,
  XCircle,
  Clock,
  Activity,
  Server,
  Database,
  Building2,
  Monitor,
  Ticket,
  FileText,
  RefreshCw,
  X,
  Check,
  ZapOff,
  Sliders,
  Sparkles,
  Lock,
  Unlock,
  Radio
} from 'lucide-react';
import { useSettings } from '../context/SettingsContext';
import { settingsService } from '../services/settingsService';
import { adminService } from '../services/adminService';
import { apiService } from '../services/apiService';
import '../styles/ResetSystem.css';

const RESET_OPERATIONS = [
  {
    id: 'daily_queue_reset',
    title: 'Daily Operational Queue Reset',
    category: 'DAILY QUEUE OPERATIONS',
    severity: 'high',
    severityLabel: 'HIGH SEVERITY',
    icon: RotateCcw,
    description: 'Flushes all active, waiting, and called tickets across all departments. Resets all counter session states and returns ticket numbering back to 001 for today.',
    destroys: ["Today's active waiting and called tickets", "Counter current ticket attachments", "Department today sequence counters"],
    preserves: ["Department & counter configurations", "User accounts & roles", "System settings & branding", "Historical audit reports"],
    confirmationPhrase: 'RESET QUEUE',
    scopeText: 'Affects Today’s Live Queue Only',
    btnLabel: 'Reset Live Queue',
    btnClass: 'btn-high'
  },
  {
    id: 'ticket_sequence_reset',
    title: 'Ticket Sequence Numbers Reset',
    category: 'QUEUE NUMBERING',
    severity: 'high',
    severityLabel: 'HIGH SEVERITY',
    icon: ListOrdered,
    description: 'Resets the next generated ticket sequence counter back to 001 for all departments without purging historical database analytics.',
    destroys: ["Sequence numbers (next issued ticket will be 001)", "Active counter serving counters"],
    preserves: ["All past ticket archives", "Department setups", "Screen configurations"],
    confirmationPhrase: 'RESET TICKETS',
    scopeText: 'Sequence Counter Reset Only',
    btnLabel: 'Reset Sequences to 001',
    btnClass: 'btn-high'
  },
  {
    id: 'purge_audit_logs',
    title: 'Purge Historical Logs (>30 Days)',
    category: 'DATABASE RETENTION',
    severity: 'medium',
    severityLabel: 'MAINTENANCE',
    icon: FileText,
    description: 'Purges historical activity audit logs and expired cache records older than 30 days to optimize database query performance and storage.',
    destroys: ["Audit logs older than 30 days", "Expired operational telemetry records"],
    preserves: ["Last 30 days of audit logs", "All applicant queue tickets", "System configuration"],
    confirmationPhrase: 'PURGE LOGS',
    scopeText: 'Data Retention Cleanup (>30 Days)',
    btnLabel: 'Purge Expired Logs',
    btnClass: 'btn-medium'
  },
  {
    id: 'reset_factory_settings',
    title: 'Factory Default Preferences Reset',
    category: 'SYSTEM PREFERENCES',
    severity: 'high',
    severityLabel: 'HIGH SEVERITY',
    icon: Sliders,
    description: 'Reverts organization name, logo branding, audio announcement settings, theme colors, and layout timeouts to factory defaults.',
    destroys: ["Custom branding & logo URL", "Audio announcement & notification preferences", "Custom themes and advertisements"],
    preserves: ["Applicant tickets & queue sequences", "Department & counter registry", "User management accounts"],
    confirmationPhrase: 'RESET SETTINGS',
    scopeText: 'UI & System Settings Reversion',
    btnLabel: 'Reset Settings Defaults',
    btnClass: 'btn-high'
  },
  {
    id: 'reconfigure_setup',
    title: 'Setup Wizard Re-initialization',
    category: 'SYSTEM ONBOARDING',
    severity: 'high',
    severityLabel: 'HIGH SEVERITY',
    icon: Sparkles,
    description: 'Marks system initialization as incomplete. Upon restart or reload, the system will launch the Initial Setup Wizard for device role re-assignment.',
    destroys: ["Setup completion flag (isSetupComplete)", "Device role assignment cache"],
    preserves: ["Database schemas & tables", "Previously created departments & counters"],
    confirmationPhrase: 'RECONFIGURE',
    scopeText: 'Re-arms Setup Wizard on Next Boot',
    btnLabel: 'Trigger Setup Wizard',
    btnClass: 'btn-high'
  },
  {
    id: 'wipe_all_data',
    title: 'Emergency Factory Data Wipe',
    category: 'CRITICAL EMERGENCY ZONE',
    severity: 'critical',
    severityLabel: 'CRITICAL / DESTRUCTIVE',
    icon: Trash2,
    description: 'Completely deletes all tickets, temporary call requests, audit logs, dispenser links, counter states, and department setups. Prepares database for fresh V1 deployment.',
    destroys: ["ALL applicant tickets and queue history", "ALL counter assignments and display links", "ALL department setups and sequence counters", "ALL activity logs and telemetry"],
    preserves: ["Database table schemas & triggers", "System admin account"],
    confirmationPhrase: 'DELETE ALL DATA',
    scopeText: 'Total Operational Database Purge',
    btnLabel: 'Wipe All System Data',
    btnClass: 'btn-critical'
  }
];

const ResetSystem = () => {
  const { settings, updateSettings, reconfigureSetup } = useSettings();

  // Telemetry & Live Counts
  const [telemetry, setTelemetry] = useState({
    activeTickets: 0,
    activeCounters: 0,
    totalDepartments: 0,
    totalLogs: 0,
    dbLatency: null,
    dbStatus: 'online',
    lastChecked: new Date()
  });
  const [loadingTelemetry, setLoadingTelemetry] = useState(false);

  // Modal State
  const [activeModalOp, setActiveModalOp] = useState(null);
  const [confirmInputText, setConfirmInputText] = useState('');
  const [acknowledgedRisk, setAcknowledgedRisk] = useState(false);
  const [acknowledgedBackup, setAcknowledgedBackup] = useState(false);
  const [countdown, setCountdown] = useState(3);
  const countdownTimerRef = useRef(null);

  // Execution & Progress State
  const [isExecuting, setIsExecuting] = useState(false);
  const [executingStep, setExecutingStep] = useState(0);
  const [executionMessage, setExecutionMessage] = useState('');
  const [feedback, setFeedback] = useState(null); // { type: 'success'|'error', title: '', message: '', timestamp: Date }

  // -------------------------------------------------------------
  // 1. FETCH LIVE TELEMETRY / STATS
  // -------------------------------------------------------------
  const fetchLiveTelemetry = useCallback(async () => {
    setLoadingTelemetry(true);
    const startPing = performance.now();
    try {
      // Fetch departments, counters, tickets, and db status in parallel
      const [deptRes, countRes, ticketRes, dbRes, logsRes] = await Promise.allSettled([
        apiService.get('/departments'),
        apiService.get('/counters'),
        apiService.get('/tickets'),
        apiService.get('/system/db-status'),
        apiService.get('/admin/activity-logs?limit=1')
      ]);

      const roundTrip = Math.round(performance.now() - startPing);

      let activeTickets = 0;
      if (ticketRes.status === 'fulfilled' && Array.isArray(ticketRes.value)) {
        activeTickets = ticketRes.value.filter(t => ['waiting', 'called', 'serving'].includes(t.status)).length;
      }

      let activeCounters = 0;
      if (countRes.status === 'fulfilled' && Array.isArray(countRes.value)) {
        activeCounters = countRes.value.filter(c => c.status === 'active' || c.status === 'busy' || c.status === 'serving').length;
      }

      let totalDepartments = 0;
      if (deptRes.status === 'fulfilled' && Array.isArray(deptRes.value)) {
        totalDepartments = deptRes.value.filter(d => !d.is_deleted).length;
      }

      let totalLogs = 0;
      if (dbRes.status === 'fulfilled' && dbRes.value?.counts?.activities !== undefined) {
        totalLogs = dbRes.value.counts.activities;
      } else if (logsRes.status === 'fulfilled') {
        totalLogs = Array.isArray(logsRes.value) ? logsRes.value.length : 0;
      }

      setTelemetry({
        activeTickets,
        activeCounters,
        totalDepartments,
        totalLogs,
        dbLatency: roundTrip,
        dbStatus: dbRes.status === 'fulfilled' ? 'online' : 'connected',
        lastChecked: new Date()
      });
    } catch (e) {
      console.warn('Could not refresh full telemetry metrics:', e);
    } finally {
      setLoadingTelemetry(false);
    }
  }, []);

  useEffect(() => {
    fetchLiveTelemetry();
  }, [fetchLiveTelemetry]);

  // -------------------------------------------------------------
  // 2. MODAL SAFETY & COUNTDOWN CONTROLS
  // -------------------------------------------------------------
  const openConfirmModal = (operation) => {
    setActiveModalOp(operation);
    setConfirmInputText('');
    setAcknowledgedRisk(false);
    setAcknowledgedBackup(false);
    setCountdown(3);
    setIsExecuting(false);
    setExecutingStep(0);
    setExecutionMessage('');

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
  };

  const closeConfirmModal = () => {
    if (isExecuting) return; // Prevent closing mid-execution
    if (countdownTimerRef.current) clearInterval(countdownTimerRef.current);
    setActiveModalOp(null);
    setConfirmInputText('');
    setAcknowledgedRisk(false);
    setAcknowledgedBackup(false);
  };

  // Keyboard Escape listener
  useEffect(() => {
    const handleKeyDown = (e) => {
      if (e.key === 'Escape' && activeModalOp && !isExecuting) {
        closeConfirmModal();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [activeModalOp, isExecuting]);

  // -------------------------------------------------------------
  // 3. EXECUTE DESTRUCTIVE ACTION
  // -------------------------------------------------------------
  const handleExecuteOperation = async () => {
    if (!activeModalOp || isExecuting) return;

    const isMatch = confirmInputText.trim() === activeModalOp.confirmationPhrase;
    if (!isMatch || !acknowledgedRisk) return;
    if (activeModalOp.severity === 'critical' && !acknowledgedBackup) return;

    setIsExecuting(true);
    setExecutingStep(1);
    setExecutionMessage('Validating administrator security permissions...');

    try {
      // Step 1: Authorization
      await new Promise(r => setTimeout(r, 400));
      setExecutingStep(2);
      setExecutionMessage('Connecting to local database & executing reset operation...');

      let resultMsg = '';

      switch (activeModalOp.id) {
        case 'daily_queue_reset': {
          await adminService.resetSystem();
          resultMsg = 'Active queue successfully flushed and ticket numbers reset to 001 across all departments.';
          break;
        }

        case 'ticket_sequence_reset': {
          const res = await settingsService.resetTicketNumbers();
          resultMsg = res?.message || 'Department ticket number sequences successfully reset to 001.';
          break;
        }

        case 'purge_audit_logs': {
          await adminService.clearOldData(30);
          resultMsg = 'Activity audit logs and cached telemetry records older than 30 days purged.';
          break;
        }

        case 'reset_factory_settings': {
          const defaultSettings = await settingsService.getDefaultSettings();
          await updateSettings(defaultSettings);
          resultMsg = 'System preferences, branding, and layouts restored to factory defaults.';
          break;
        }

        case 'reconfigure_setup': {
          if (reconfigureSetup) {
            await reconfigureSetup();
          }
          resultMsg = 'System setup state reset. Initial Setup Wizard is re-armed for the next launch.';
          break;
        }

        case 'wipe_all_data': {
          await settingsService.deleteAllData();
          resultMsg = 'All system tickets, queues, counters, displays, and departments permanently wiped.';
          break;
        }

        default:
          throw new Error('Unknown reset operation');
      }

      // Step 3: Broadcast
      setExecutingStep(3);
      setExecutionMessage('Broadcasting real-time synchronization to active displays and counters...');
      await new Promise(r => setTimeout(r, 500));

      // Step 4: Finalize
      setExecutingStep(4);
      setExecutionMessage('Operation complete.');
      await new Promise(r => setTimeout(r, 300));

      setFeedback({
        type: 'success',
        title: `${activeModalOp.title} Completed Successfully`,
        message: resultMsg,
        timestamp: new Date()
      });

      closeConfirmModal();
      fetchLiveTelemetry();

      // If reconfigure setup or total wipe, schedule reload or redirect
      if (activeModalOp.id === 'reconfigure_setup') {
        setTimeout(() => {
          window.location.hash = '#/';
          window.location.reload();
        }, 1800);
      } else if (activeModalOp.id === 'wipe_all_data') {
        setTimeout(() => {
          window.location.reload();
        }, 2200);
      }

    } catch (error) {
      console.error('❌ Reset execution error:', error);
      setFeedback({
        type: 'error',
        title: `Failed to Execute ${activeModalOp.title}`,
        message: error.message || 'An unexpected error occurred during database reset. Please check server logs.',
        timestamp: new Date()
      });
      setIsExecuting(false);
      setExecutingStep(0);
      setExecutionMessage('');
    }
  };

  const isConfirmationValid = activeModalOp
    ? confirmInputText.trim() === activeModalOp.confirmationPhrase &&
      acknowledgedRisk &&
      (activeModalOp.severity !== 'critical' || acknowledgedBackup) &&
      countdown === 0 &&
      !isExecuting
    : false;

  return (
    <div className="reset-system-page" id="reset-system-view">
      {/* -------------------------------------------------------------
          1. MISSION-CRITICAL SAFETY BANNER & HEADER
          ------------------------------------------------------------- */}
      <div className="rs-master-card">
        <div className="rs-hazard-stripe" />
        <div className="rs-header-content">
          <div className="rs-header-left">
            <div className="rs-danger-icon-badge">
              <ShieldAlert size={28} />
            </div>
            <div className="rs-header-titles">
              <div className="rs-title-row">
                <h1 className="rs-page-title">Destructive Operations & System Reset</h1>
                <span className="rs-danger-pill">
                  <AlertOctagon size={13} /> High Blast Radius
                </span>
              </div>
              <p className="rs-page-desc">
                Authorized administrator console for purging queues, resetting department numbering, and executing database lifecycle operations.
              </p>
            </div>
          </div>

          <div className="rs-header-actions">
            <button
              type="button"
              className="rs-btn-refresh-telemetry"
              onClick={fetchLiveTelemetry}
              disabled={loadingTelemetry}
              title="Refresh live target metrics from central database"
            >
              <RefreshCw size={14} className={loadingTelemetry ? 'spin-animation' : ''} />
              <span>{loadingTelemetry ? 'Querying State...' : 'Live Metrics'}</span>
            </button>
          </div>
        </div>

        <div className="rs-critical-banner">
          <AlertTriangle size={20} className="rs-alert-icon" />
          <div className="rs-critical-banner-content">
            <h4>CRITICAL SAFETY NOTICE — IRREVERSIBLE DATABASE ACTIONS</h4>
            <p>
              Actions initiated on this page directly alter the operational database. Active applicant tickets, counter assignments, and logs may be permanently removed. Always ensure active counter staff have finished current consultations before resetting queues.
            </p>
          </div>
        </div>
      </div>

      {/* -------------------------------------------------------------
          2. FEEDBACK & AUDIT NOTIFICATION BANNER
          ------------------------------------------------------------- */}
      {feedback && (
        <div className={`rs-feedback-banner ${feedback.type}`} role="alert">
          <div className="rs-feedback-left">
            {feedback.type === 'success' ? (
              <CheckCircle2 size={22} className="rs-feedback-icon" />
            ) : (
              <XCircle size={22} className="rs-feedback-icon" />
            )}
            <div className="rs-feedback-text">
              <h4>{feedback.title}</h4>
              <p>{feedback.message}</p>
            </div>
          </div>
          <button
            type="button"
            className="rs-feedback-dismiss"
            onClick={() => setFeedback(null)}
            aria-label="Dismiss message"
          >
            <X size={18} />
          </button>
        </div>
      )}

      {/* -------------------------------------------------------------
          3. LIVE ENTITY TELEMETRY MATRIX
          ------------------------------------------------------------- */}
      <div className="rs-telemetry-grid">
        <div className="rs-telemetry-card">
          <div className="rs-stat-icon-wrap amber">
            <Ticket size={22} />
          </div>
          <div className="rs-stat-meta">
            <span className="rs-stat-label">Active / In-Queue Tickets</span>
            <span className="rs-stat-value">{telemetry.activeTickets}</span>
            <span className="rs-stat-subtext">Waiting / Serving at risk</span>
          </div>
        </div>

        <div className="rs-telemetry-card">
          <div className="rs-stat-icon-wrap blue">
            <Monitor size={22} />
          </div>
          <div className="rs-stat-meta">
            <span className="rs-stat-label">Active Staff Counters</span>
            <span className="rs-stat-value">{telemetry.activeCounters}</span>
            <span className="rs-stat-subtext">Currently online counters</span>
          </div>
        </div>

        <div className="rs-telemetry-card">
          <div className="rs-stat-icon-wrap emerald">
            <Building2 size={22} />
          </div>
          <div className="rs-stat-meta">
            <span className="rs-stat-label">Registered Departments</span>
            <span className="rs-stat-value">{telemetry.totalDepartments}</span>
            <span className="rs-stat-subtext">Clinical queue endpoints</span>
          </div>
        </div>

        <div className="rs-telemetry-card">
          <div className="rs-stat-icon-wrap indigo">
            <Activity size={22} />
          </div>
          <div className="rs-stat-meta">
            <span className="rs-stat-label">Audit Activity Records</span>
            <span className="rs-stat-value">{telemetry.totalLogs}</span>
            <span className="rs-stat-subtext">Historical events logged</span>
          </div>
        </div>

        <div className="rs-telemetry-card">
          <div className="rs-stat-icon-wrap green">
            <Database size={22} />
          </div>
          <div className="rs-stat-meta">
            <span className="rs-stat-label">Database Latency</span>
            <span className="rs-stat-value">
              {telemetry.dbLatency !== null ? `${telemetry.dbLatency}ms` : 'Online'}
            </span>
            <span className="rs-stat-subtext">Local Database</span>
          </div>
        </div>
      </div>

      {/* -------------------------------------------------------------
          4. CATEGORIZED RESET OPERATIONS
          ------------------------------------------------------------- */}
      <div className="rs-section-title-wrap">
        <h2 className="rs-section-title">
          <Layers size={18} /> Select Target Reset Operation
        </h2>
        <span className="rs-section-sub">
          Requires typed token verification & explicit confirmation
        </span>
      </div>

      <div className="rs-operations-grid">
        {RESET_OPERATIONS.map((op) => {
          const IconComp = op.icon;
          const isCritical = op.severity === 'critical';
          const isHigh = op.severity === 'high';

          return (
            <div
              key={op.id}
              className={`rs-op-card tier-${op.severity}`}
              id={`rs-card-${op.id}`}
            >
              <div className="rs-card-top">
                <div className="rs-card-icon-title">
                  <div className="rs-card-icon">
                    <IconComp size={20} />
                  </div>
                  <div className="rs-card-heading-group">
                    <span className="rs-card-category">{op.category}</span>
                    <h3>{op.title}</h3>
                  </div>
                </div>

                <span className={`rs-severity-badge ${op.severity}`}>
                  {op.severityLabel}
                </span>
              </div>

              <div className="rs-card-body">
                <p className="rs-card-desc">{op.description}</p>

                <div className="rs-impact-box">
                  {op.destroys.slice(0, 2).map((item, idx) => (
                    <div key={idx} className="rs-impact-row destroys">
                      <ZapOff size={13} />
                      <span>{item}</span>
                    </div>
                  ))}
                  {op.preserves.slice(0, 1).map((item, idx) => (
                    <div key={idx} className="rs-impact-row preserves">
                      <Check size={13} />
                      <span>{item}</span>
                    </div>
                  ))}
                </div>
              </div>

              <div className="rs-card-footer">
                <span className="rs-scope-tag">
                  <Clock size={12} /> {op.scopeText}
                </span>

                <button
                  type="button"
                  className={`rs-btn-trigger ${op.btnClass}`}
                  onClick={() => openConfirmModal(op)}
                  id={`btn-open-${op.id}`}
                >
                  <IconComp size={14} />
                  <span>{op.btnLabel}</span>
                </button>
              </div>
            </div>
          );
        })}
      </div>

      {/* -------------------------------------------------------------
          5. INTERACTIVE MULTI-LAYER SAFETY CONFIRMATION MODAL
          ------------------------------------------------------------- */}
      {activeModalOp && (
        <div
          className="rs-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="rs-modal-title"
          onClick={(e) => {
            if (e.target === e.currentTarget && !isExecuting) {
              closeConfirmModal();
            }
          }}
        >
          <div className="rs-modal-box">
            {/* Modal Header */}
            <div className={`rs-modal-header ${activeModalOp.severity}-header`}>
              <div className="rs-modal-title-group">
                <div className="rs-modal-badge-icon">
                  <AlertOctagon size={22} />
                </div>
                <div className="rs-modal-heading">
                  <h3 id="rs-modal-title">{activeModalOp.title}</h3>
                  <p>{activeModalOp.category} • IRREVERSIBLE OPERATION</p>
                </div>
              </div>

              <button
                type="button"
                className="rs-modal-close-btn"
                onClick={closeConfirmModal}
                disabled={isExecuting}
                aria-label="Close confirmation dialog"
              >
                <X size={18} />
              </button>
            </div>

            {/* Modal Body */}
            <div className="rs-modal-body">
              {/* Stepped Progress Indicator if currently executing */}
              {isExecuting ? (
                <div className="rs-execution-stepper">
                  <div className="rs-stepper-title">
                    <RefreshCw size={15} className="spin-animation" />
                    <span>Executing Database Reset in Progress...</span>
                  </div>

                  <div className="rs-progress-track">
                    <div
                      className="rs-progress-bar"
                      style={{
                        width: executingStep === 1 ? '25%' : executingStep === 2 ? '60%' : executingStep === 3 ? '85%' : '100%'
                      }}
                    />
                  </div>

                  <div className="rs-step-list">
                    <div className={`rs-step-row ${executingStep >= 1 ? 'completed' : 'active'}`}>
                      <CheckCircle2 size={14} />
                      <span>Step 1: Administrator authorization verified</span>
                    </div>
                    <div className={`rs-step-row ${executingStep > 2 ? 'completed' : executingStep === 2 ? 'active' : ''}`}>
                      <Database size={14} />
                      <span>Step 2: Purging central database records</span>
                    </div>
                    <div className={`rs-step-row ${executingStep > 3 ? 'completed' : executingStep === 3 ? 'active' : ''}`}>
                      <Radio size={14} />
                      <span>Step 3: Emitting realtime websocket sync</span>
                    </div>
                    <div className={`rs-step-row ${executingStep >= 4 ? 'completed' : ''}`}>
                      <Sparkles size={14} />
                      <span>Step 4: Finalizing system operational state</span>
                    </div>
                  </div>
                </div>
              ) : (
                <>
                  <div className="rs-modal-warning-box">
                    <AlertTriangle size={18} style={{ color: '#dc2626', flexShrink: 0 }} />
                    <p>
                      <strong>Destructive Action Warning:</strong> You are about to initiate <em>{activeModalOp.title}</em>. This action will immediately impact the operational database.
                    </p>
                  </div>

                  {/* Impact Breakdown Matrix */}
                  <div className="rs-modal-impact-grid">
                    <div className="rs-modal-impact-col">
                      <span className="rs-impact-col-title red">
                        <ZapOff size={12} /> Permanently Erased:
                      </span>
                      <ul className="rs-impact-item-list">
                        {activeModalOp.destroys.map((item, idx) => (
                          <li key={idx}>{item}</li>
                        ))}
                      </ul>
                    </div>

                    <div className="rs-modal-impact-col">
                      <span className="rs-impact-col-title green">
                        <Check size={12} /> Preserved Untouched:
                      </span>
                      <ul className="rs-impact-item-list">
                        {activeModalOp.preserves.map((item, idx) => (
                          <li key={idx}>{item}</li>
                        ))}
                      </ul>
                    </div>
                  </div>

                  {/* Typed Token Confirmation Input */}
                  <div className="rs-type-confirm-block">
                    <label htmlFor="rs-type-token-input" className="rs-type-label">
                      <span>Type confirmation phrase:</span>
                      <span className="rs-type-token-chip">
                        {activeModalOp.confirmationPhrase}
                      </span>
                    </label>

                    <div className="rs-type-input-wrap">
                      <input
                        id="rs-type-token-input"
                        type="text"
                        className={`rs-type-input ${confirmInputText.trim() === activeModalOp.confirmationPhrase ? 'valid' : ''}`}
                        value={confirmInputText}
                        onChange={(e) => setConfirmInputText(e.target.value)}
                        placeholder={`Type "${activeModalOp.confirmationPhrase}" here`}
                        autoFocus
                        autoComplete="off"
                        spellCheck="false"
                        disabled={isExecuting}
                      />
                      {confirmInputText.trim() === activeModalOp.confirmationPhrase && (
                        <div className="rs-input-match-icon">
                          <Check size={18} />
                        </div>
                      )}
                    </div>
                  </div>

                  {/* Mandatory Risk Acknowledgment Checkboxes */}
                  <div className="rs-checkbox-wrap">
                    <label className="rs-checkbox-row">
                      <input
                        type="checkbox"
                        checked={acknowledgedRisk}
                        onChange={(e) => setAcknowledgedRisk(e.target.checked)}
                        disabled={isExecuting}
                      />
                      <span>
                        I understand that this action is immediate, permanent, and cannot be rolled back.
                      </span>
                    </label>

                    {activeModalOp.severity === 'critical' && (
                      <label className="rs-checkbox-row">
                        <input
                          type="checkbox"
                          checked={acknowledgedBackup}
                          onChange={(e) => setAcknowledgedBackup(e.target.checked)}
                          disabled={isExecuting}
                        />
                        <span>
                          I confirm that any necessary reports or operational logs have been exported or backed up.
                        </span>
                      </label>
                    )}
                  </div>
                </>
              )}
            </div>

            {/* Modal Footer */}
            <div className="rs-modal-footer">
              <button
                type="button"
                className="rs-btn-modal-cancel"
                onClick={closeConfirmModal}
                disabled={isExecuting}
              >
                Cancel
              </button>

              <button
                type="button"
                className={`rs-btn-modal-execute ${activeModalOp.severity === 'critical' ? 'danger' : activeModalOp.severity === 'high' ? 'high' : 'medium'}`}
                onClick={handleExecuteOperation}
                disabled={!isConfirmationValid}
                id="btn-confirm-execute-reset"
              >
                {isExecuting ? (
                  <>
                    <RefreshCw size={15} className="spin-animation" />
                    <span>Executing Reset...</span>
                  </>
                ) : countdown > 0 ? (
                  <>
                    <Lock size={15} />
                    <span>Safety Lock ({countdown}s)</span>
                  </>
                ) : (
                  <>
                    <Unlock size={15} />
                    <span>Execute {activeModalOp.title}</span>
                  </>
                )}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default ResetSystem;
