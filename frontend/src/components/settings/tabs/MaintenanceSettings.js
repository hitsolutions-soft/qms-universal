import React, { useState, useEffect, useCallback } from 'react';
import {
  Wrench,
  Download,
  Upload,
  RotateCcw,
  Trash2,
  Database,
  AlertTriangle,
  Cloud,
  CloudOff,
  RefreshCw,
  WifiOff,
  PauseCircle,
  ListOrdered,
  FileText,
  Sparkles,
  HardDrive,
  Sliders,
  Power
} from 'lucide-react';
import { settingsService } from '../../../services/settingsService';
import { adminService } from '../../../services/adminService';
import { backupService } from '../../../services/backupService';
import { apiService } from '../../../services/apiService';
import { useSettings } from '../../../context/SettingsContext';
import DangerousOperationModal from '../modals/DangerousOperationModal';
import ResetAllTicketsModal from '../modals/ResetAllTicketsModal';
import versionData from '../../../version.json';

const appVersion = process.env.REACT_APP_VERSION || versionData.displayVersion || versionData.version || '1.0';

/** Destructive ops consolidated from Reset System (+ Maintenance) with typed confirmation. */
const DANGER_ZONE_OPS = [
  {
    id: 'reset_all_tickets',
    title: 'Reset All Tickets',
    severity: 'critical',
    severityLabel: 'CRITICAL / DATA PURGE',
    icon: RotateCcw,
    description:
      'Completely clears all tickets and ticket-dependent operational records across every department, releases counter attachments, resets department sequences to 001, and refreshes metrics from the database.',
    destroys: [
      'ALL tickets across all departments (waiting, called, serving, hold, skipped, completed, cancelled)',
      'Counter current ticket attachments and today served counters',
      'Operational temporary call requests and ticket-based reports'
    ],
    preserves: [
      'Departments, existing prefixes, and counter configurations',
      'Users, credentials, and permanent device links',
      'Displays, dispensers, media files, and audio configurations',
      'System settings and historical security audit records'
    ],
    confirmationPhrase: 'RESET ALL TICKETS',
    btnLabel: 'Reset All Tickets'
  },
  {
    id: 'daily_queue_reset',
    title: 'Daily Operational Queue Reset',
    severity: 'high',
    severityLabel: 'HIGH SEVERITY',
    icon: RotateCcw,
    description:
      'Flushes all active, waiting, and called tickets across all departments. Resets counter session states and returns ticket numbering to 001 for today.',
    destroys: [
      "Today's active waiting and called tickets",
      'Counter current ticket attachments',
      'Department today sequence counters'
    ],
    preserves: [
      'Department & counter configurations',
      'User accounts & roles',
      'System settings & branding',
      'Historical audit reports'
    ],
    confirmationPhrase: 'RESET QUEUE',
    btnLabel: 'Reset Live Queue'
  },
  {
    id: 'ticket_sequence_reset',
    title: 'Ticket Sequence Numbers Reset',
    severity: 'high',
    severityLabel: 'HIGH SEVERITY',
    icon: ListOrdered,
    description:
      'Resets the next generated ticket sequence counter back to 001 for all departments without purging historical analytics.',
    destroys: ['Sequence numbers (next issued ticket will be 001)', 'Active counter serving counters'],
    preserves: ['All past ticket archives', 'Department setups', 'Screen configurations'],
    confirmationPhrase: 'RESET TICKETS',
    btnLabel: 'Reset Sequences to 001'
  },
  {
    id: 'purge_audit_logs',
    title: 'Purge Historical Logs (>30 Days)',
    severity: 'medium',
    severityLabel: 'MAINTENANCE',
    icon: FileText,
    description:
      'Purges historical activity audit logs and expired cache records older than 30 days to optimize storage.',
    destroys: ['Audit logs older than 30 days', 'Expired operational telemetry records'],
    preserves: ['Last 30 days of audit logs', 'All applicant queue tickets', 'System configuration'],
    confirmationPhrase: 'PURGE LOGS',
    btnLabel: 'Purge Expired Logs'
  },
  {
    id: 'reset_factory_settings',
    title: 'Factory Default Preferences Reset',
    severity: 'high',
    severityLabel: 'HIGH SEVERITY',
    icon: Sliders,
    description:
      'Reverts organization name, logo branding, audio announcement settings, theme colors, and layout timeouts to factory defaults.',
    destroys: [
      'Custom branding & logo URL',
      'Audio announcement & notification preferences',
      'Custom themes and advertisements'
    ],
    preserves: ['Applicant tickets & queue sequences', 'Department & counter registry', 'User management accounts'],
    confirmationPhrase: 'RESET SETTINGS',
    btnLabel: 'Reset Settings Defaults'
  },
  {
    id: 'reconfigure_setup',
    title: 'Setup Wizard Re-initialization',
    severity: 'high',
    severityLabel: 'HIGH SEVERITY',
    icon: Sparkles,
    description:
      'Marks system initialization as incomplete. On reload, the Initial Setup Wizard will launch for device role re-assignment.',
    destroys: ['Setup completion flag (isSetupComplete)', 'Device role assignment cache'],
    preserves: ['Database schemas & tables', 'Previously created departments & counters'],
    confirmationPhrase: 'RECONFIGURE',
    btnLabel: 'Trigger Setup Wizard'
  },
  {
    id: 'wipe_all_data',
    title: 'Emergency Factory Data Wipe',
    severity: 'critical',
    severityLabel: 'CRITICAL / DESTRUCTIVE',
    icon: Trash2,
    description:
      'Completely deletes tickets, audit logs, dispenser links, counter states, and department setups. Prepares the database for a fresh deployment.',
    destroys: [
      'ALL applicant tickets and queue history',
      'ALL counter assignments and display links',
      'ALL department setups and sequence counters',
      'ALL activity logs and telemetry'
    ],
    preserves: ['Database table schemas & triggers', 'System admin account'],
    confirmationPhrase: 'DELETE ALL DATA',
    btnLabel: 'Wipe All System Data'
  }
];

const MaintenanceSettings = ({ settings, onSettingsChange, setMessage, onShowDeleteConfirm }) => {
  const { updateSettings, reconfigureSetup } = useSettings();
  const [saving, setSaving] = useState(false);
  const [dbInfo, setDbInfo] = useState(null);
  const [dbLoading, setDbLoading] = useState(true);
  const [dbError, setDbError] = useState(null);
  const [syncStatus, setSyncStatus] = useState(null);
  const [syncLoading, setSyncLoading] = useState(false);
  const [backupStatus, setBackupStatus] = useState(null);
  const [creatingBackup, setCreatingBackup] = useState(false);
  const [activeDangerOp, setActiveDangerOp] = useState(null);
  const [executingDanger, setExecutingDanger] = useState(false);
  const [showResetAllTicketsModal, setShowResetAllTicketsModal] = useState(false);

  useEffect(() => {
    let isMounted = true;
    const fetchDbInfo = async () => {
      setDbLoading(true);
      try {
        const data = await apiService.get('/system/db-status');
        if (isMounted) {
          if (data && data.success !== false) {
            setDbInfo(data);
            setDbError(null);
          } else {
            setDbError(data?.error || 'Database telemetry unavailable');
          }
        }
      } catch (err) {
        if (isMounted) {
          console.warn('Could not fetch database telemetry:', err.message);
          setDbError(err.message || 'Connection unreachable');
        }
      } finally {
        if (isMounted) setDbLoading(false);
      }
    };

    const fetchSyncStatus = async () => {
      try {
        const data = await apiService.get('/sync/status');
        if (isMounted && data && data.success !== false) {
          setSyncStatus(data);
        }
      } catch (e) {
        // Sync endpoint may be unavailable during restart
      }
    };

    const fetchBackupStatus = async () => {
      try {
        const data = await backupService.getStatus();
        if (isMounted && data) setBackupStatus(data);
      } catch (e) {
        // Backup service optional on some installs
      }
    };

    fetchDbInfo();
    fetchSyncStatus();
    fetchBackupStatus();
    const interval = setInterval(fetchSyncStatus, 10000);

    return () => {
      isMounted = false;
      clearInterval(interval);
    };
  }, []);

  const triggerManualSync = async () => {
    setSyncLoading(true);
    try {
      const data = await apiService.post('/sync/trigger', {});
      if (data && data.success) {
        setSyncStatus(data.status);
        setMessage('Cloud outbox synchronization completed successfully!');
      } else {
        setMessage('Sync triggered: ' + (data?.error || 'In progress'));
      }
      setTimeout(() => setMessage(''), 3500);
    } catch (err) {
      setMessage('Sync error: ' + err.message);
      setTimeout(() => setMessage(''), 3500);
    } finally {
      setSyncLoading(false);
    }
  };

  const toggleAlwaysOn = async () => {
    const currentlyOn = syncStatus && syncStatus.isPaused === false;
    const nextEnabled = !currentlyOn;
    setSyncLoading(true);
    try {
      const data = await apiService.post('/sync/always-on', { enabled: nextEnabled });
      if (data && data.success) {
        if (data.status) setSyncStatus(data.status);
        setMessage(data.message || (nextEnabled ? 'Cloud sync Always On enabled' : 'Cloud sync paused'));
      } else {
        setMessage(data?.error || 'Unable to update Always On');
      }
      setTimeout(() => setMessage(''), 4500);
    } catch (err) {
      setMessage('Always On error: ' + err.message);
      setTimeout(() => setMessage(''), 4500);
    } finally {
      setSyncLoading(false);
    }
  };

  const handleRefreshStatus = async () => {
    setSyncLoading(true);
    try {
      const [dbRes, syncRes, backupRes] = await Promise.allSettled([
        apiService.get('/system/db-status'),
        apiService.get('/sync/status'),
        backupService.getStatus()
      ]);
      if (dbRes.status === 'fulfilled' && dbRes.value && dbRes.value.success !== false) {
        setDbInfo(dbRes.value);
        setDbError(null);
      }
      if (syncRes.status === 'fulfilled' && syncRes.value && syncRes.value.success !== false) {
        setSyncStatus(syncRes.value);
      }
      if (backupRes.status === 'fulfilled' && backupRes.value) {
        setBackupStatus(backupRes.value);
      }
      setMessage('Database & cloud synchronization telemetry refreshed');
      setTimeout(() => setMessage(''), 3000);
    } catch (e) {
      // ignore
    } finally {
      setSyncLoading(false);
    }
  };

  const handleCreateDbBackup = async () => {
    setCreatingBackup(true);
    try {
      const res = await backupService.createBackup('maintenance-manual');
      if (res?.success === false) throw new Error(res.error || 'Backup failed');
      const status = await backupService.getStatus().catch(() => null);
      if (status) setBackupStatus(status);
      setMessage(res?.message || 'Database backup snapshot created successfully');
      setTimeout(() => setMessage(''), 4000);
    } catch (err) {
      setMessage('Backup error: ' + (err.message || 'Server error'));
      setTimeout(() => setMessage(''), 4500);
    } finally {
      setCreatingBackup(false);
    }
  };

  const getCloudStatusDetails = () => {
    if (!syncStatus) {
      return {
        badgeClass: 'checking',
        dotColor: '#94a3b8',
        label: 'Checking status...',
        IconComponent: RefreshCw,
        iconColor: '#94a3b8',
        description: 'Querying local sync service telemetry...'
      };
    }

    const state = syncStatus.cloudStatus || (syncStatus.isOnline ? 'connected' : 'internet_unavailable');

    switch (state) {
      case 'connected':
        return {
          badgeClass: 'connected',
          dotColor: '#10b981',
          label: 'Connected',
          IconComponent: Cloud,
          iconColor: '#10b981',
          description: 'Cloud replication is active. Local queue events are automatically synchronized to central cloud.'
        };
      case 'syncing':
        return {
          badgeClass: 'syncing',
          dotColor: '#0284c7',
          label: 'Syncing',
          IconComponent: RefreshCw,
          iconColor: '#0284c7',
          spin: true,
          description: 'Actively uploading pending outbox queue records to central cloud repository.'
        };
      case 'internet_unavailable':
        return {
          badgeClass: 'warning',
          dotColor: '#f59e0b',
          label: 'Internet unavailable',
          IconComponent: WifiOff,
          iconColor: '#f59e0b',
          description: 'Internet connection is unavailable. Local PostgreSQL ticketing, calling, displays, and printing continue operating normally.'
        };
      case 'not_provisioned':
        return {
          badgeClass: 'unprovisioned',
          dotColor: '#64748b',
          label: 'Not configured',
          IconComponent: CloudOff,
          iconColor: '#64748b',
          description: 'Cloud sync is not configured. Local tickets, printing, queues, and displays continue in offline mode.'
        };
      case 'schema_incomplete':
        return {
          badgeClass: 'warning',
          dotColor: '#d97706',
          label: 'Schema incomplete',
          IconComponent: AlertTriangle,
          iconColor: '#d97706',
          description:
            'Credentials reached the cloud but required tables are missing. Apply migrations; sync stays paused. Credentials alone do not indicate readiness.'
        };
      case 'auth_error':
        return {
          badgeClass: 'error',
          dotColor: '#ef4444',
          label: 'Authentication/configuration error',
          IconComponent: AlertTriangle,
          iconColor: '#ef4444',
          description: syncStatus.lastError || 'Invalid cloud credentials or project configuration error. Please contact IT support.'
        };
      case 'paused':
        return {
          badgeClass: 'paused',
          dotColor: '#d97706',
          label: 'Sync paused',
          IconComponent: PauseCircle,
          iconColor: '#d97706',
          description: 'Cloud synchronization is currently paused for maintenance / diagnostics.'
        };
      default:
        return {
          badgeClass: 'warning',
          dotColor: '#f59e0b',
          label: syncStatus.cloudStatusLabel || 'Internet unavailable',
          IconComponent: CloudOff,
          iconColor: '#f59e0b',
          description: syncStatus.cloudStatusMessage || 'Local queue operations continue normally.'
        };
    }
  };

  const exportSettings = () => {
    if (!settings) return;
    try {
      const dataStr = JSON.stringify(settings, null, 2);
      const dataBlob = new Blob([dataStr], { type: 'application/json' });
      const url = URL.createObjectURL(dataBlob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `qms-settings-backup-${new Date().toISOString().split('T')[0]}.json`;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      URL.revokeObjectURL(url);

      setMessage('Settings configuration exported successfully!');
      setTimeout(() => setMessage(''), 3500);
    } catch (err) {
      console.error('Error exporting settings:', err);
      setMessage('Error exporting settings');
      setTimeout(() => setMessage(''), 3500);
    }
  };

  const importSettings = (event) => {
    const file = event.target.files?.[0];
    if (!file) return;

    const reader = new FileReader();
    reader.onload = async (e) => {
      try {
        const importedSettings = JSON.parse(e.target.result);

        if (!importedSettings.hospitalName && !importedSettings.language) {
          throw new Error('Invalid configuration file structure');
        }

        setSaving(true);
        const updatedSettings = await settingsService.updateSettings(importedSettings);
        onSettingsChange(updatedSettings);
        setMessage('Settings imported and applied successfully!');
        setTimeout(() => setMessage(''), 3500);

        event.target.value = '';
      } catch (error) {
        console.error('Error importing settings:', error);
        setMessage('Error importing settings: ' + (error.message || 'Invalid file'));
        setTimeout(() => setMessage(''), 4000);
      } finally {
        setSaving(false);
      }
    };
    reader.onerror = () => {
      setMessage('Error reading configuration file');
      setTimeout(() => setMessage(''), 3500);
    };
    reader.readAsText(file);
  };

  const openDangerOp = (op) => {
    if (op.id === 'reset_all_tickets') {
      setShowResetAllTicketsModal(true);
      return;
    }
    if (op.id === 'wipe_all_data' && typeof onShowDeleteConfirm === 'function') {
      // Prefer existing SystemSettings DeleteConfirmationModal (same phrase + admin auth path)
      onShowDeleteConfirm();
      return;
    }
    setActiveDangerOp(op);
  };

  const executeDangerOp = useCallback(async (op) => {
    if (!op || executingDanger) return;
    setExecutingDanger(true);
    try {
      let resultMsg = '';

      switch (op.id) {
        case 'daily_queue_reset': {
          await adminService.resetSystem();
          resultMsg = 'Active queue flushed and ticket numbers reset to 001 across all departments.';
          break;
        }
        case 'ticket_sequence_reset': {
          const res = await settingsService.resetTicketNumbers();
          resultMsg = res?.message || 'Department ticket sequences reset to 001.';
          break;
        }
        case 'purge_audit_logs': {
          if (typeof adminService.clearOldData !== 'function') {
            throw new Error(
              'Purge historical logs is not available on this server build (no clearOldData API). Create a DB backup instead, or use a future maintenance endpoint.'
            );
          }
          await adminService.clearOldData(30);
          resultMsg = 'Activity audit logs older than 30 days purged.';
          break;
        }
        case 'reset_factory_settings': {
          const defaultSettings = await settingsService.getDefaultSettings();
          const updated = updateSettings
            ? await updateSettings(defaultSettings)
            : await settingsService.updateSettings(defaultSettings);
          if (onSettingsChange && updated) onSettingsChange(updated);
          resultMsg = 'System preferences restored to factory defaults.';
          break;
        }
        case 'reconfigure_setup': {
          if (!reconfigureSetup) {
            throw new Error('Setup reconfiguration is not available in this session.');
          }
          await reconfigureSetup();
          resultMsg = 'Setup wizard re-armed. Reloading…';
          setMessage(resultMsg);
          setActiveDangerOp(null);
          setTimeout(() => {
            window.location.hash = '#/';
            window.location.reload();
          }, 1600);
          return;
        }
        case 'wipe_all_data': {
          await settingsService.deleteAllData();
          resultMsg = 'All operational data wiped. Reloading…';
          setMessage(resultMsg);
          setActiveDangerOp(null);
          setTimeout(() => window.location.reload(), 2000);
          return;
        }
        default:
          throw new Error('Unknown reset operation');
      }

      setMessage(resultMsg);
      setTimeout(() => setMessage(''), 4000);
      setActiveDangerOp(null);
    } catch (error) {
      console.error('Danger zone execution error:', error);
      setMessage('Error: ' + (error.message || 'Reset operation failed'));
      setTimeout(() => setMessage(''), 5000);
    } finally {
      setExecutingDanger(false);
    }
  }, [executingDanger, onSettingsChange, reconfigureSetup, setMessage, updateSettings]);

  const cloudDetails = getCloudStatusDetails();
  const CloudIcon = cloudDetails.IconComponent || Cloud;

  return (
    <div className="settings-tab-content-root" id="tab-panel-maintenance" role="tabpanel" aria-labelledby="tab-btn-maintenance">
      {/* 1. Maintenance Action Hub */}
      <div className="settings-section-card">
        <div className="settings-section-header">
          <div className="section-title-wrap">
            <h2>
              <Wrench size={20} color="#0284c7" aria-hidden="true" />
              System Maintenance & Operations
            </h2>
            <p>Configuration backups, database snapshots, and authorized reset controls</p>
          </div>
        </div>

        <div className="maint-action-card">
          <div className="maint-card-head">
            <div className="maint-icon-badge blue">
              <Download size={18} aria-hidden="true" />
            </div>
            <div>
              <h3>Backup & Restore Configuration</h3>
              <p>Export JSON configuration backup or import a saved configuration file</p>
            </div>
          </div>
          <div className="maint-btn-row">
            <button
              type="button"
              className="btn-primary-action"
              style={{ fontSize: '0.8rem', padding: '8px 14px' }}
              onClick={exportSettings}
              disabled={saving}
            >
              <Download size={14} aria-hidden="true" />
              <span>Export JSON</span>
            </button>
            <label className="btn-secondary-action" style={{ cursor: 'pointer', fontSize: '0.8rem', padding: '8px 14px' }}>
              <Upload size={14} aria-hidden="true" />
              <span>Import JSON</span>
              <input
                type="file"
                accept=".json"
                onChange={importSettings}
                style={{ display: 'none' }}
                disabled={saving}
              />
            </label>
          </div>
        </div>

        {/* Unique SystemMaintenance capability: DB snapshot */}
        <div className="maint-action-card" style={{ marginTop: 12 }}>
          <div className="maint-card-head">
            <div className="maint-icon-badge emerald">
              <HardDrive size={18} aria-hidden="true" />
            </div>
            <div>
              <h3>Database Snapshot Backup</h3>
              <p>
                Create a server-side PostgreSQL backup snapshot
                {backupStatus?.lastBackup?.date
                  ? ` · Last: ${new Date(backupStatus.lastBackup.date).toLocaleString()}`
                  : ' · No snapshot yet'}
              </p>
            </div>
          </div>
          <div className="maint-btn-row">
            <button
              type="button"
              className="btn-primary-action"
              style={{ fontSize: '0.8rem', padding: '8px 14px', background: 'linear-gradient(135deg, #059669 0%, #047857 100%)' }}
              onClick={handleCreateDbBackup}
              disabled={creatingBackup || saving}
              id="btn-create-db-backup"
            >
              <Database size={14} className={creatingBackup ? 'settings-skeleton-spinner' : ''} aria-hidden="true" />
              <span>{creatingBackup ? 'Creating Snapshot…' : 'Create DB Backup'}</span>
            </button>
          </div>
        </div>
      </div>

      {/* Danger Zone — consolidated from Reset System + Maintenance */}
      <div className="settings-section-card danger-zone-section" id="maintenance-danger-zone">
        <div className="settings-section-header">
          <div className="section-title-wrap">
            <h2 style={{ color: '#991b1b' }}>
              <AlertTriangle size={20} color="#dc2626" aria-hidden="true" />
              Danger Zone
            </h2>
            <p style={{ color: '#b91c1c' }}>
              Destructive reset operations require typed confirmation. Admin authorization is enforced by the API.
            </p>
          </div>
        </div>

        <div className="maintenance-cards-grid danger-zone-grid" role="list">
          {DANGER_ZONE_OPS.filter(op => !['reset_all_tickets', 'daily_queue_reset', 'ticket_sequence_reset'].includes(op.id)).map((op) => {
            const OpIcon = op.icon;
            const tier =
              op.severity === 'critical' ? 'danger-tier' : op.severity === 'high' ? 'warning-tier' : '';
            return (
              <div className={`maint-action-card ${tier}`} key={op.id} role="listitem">
                <div className="maint-card-head">
                  <div className={`maint-icon-badge ${op.severity === 'critical' ? 'rose' : op.severity === 'high' ? 'amber' : 'emerald'}`}>
                    <OpIcon size={18} aria-hidden="true" />
                  </div>
                  <div>
                    <h3 style={op.severity === 'critical' ? { color: '#991b1b' } : undefined}>{op.title}</h3>
                    <p style={op.severity === 'critical' ? { color: '#b91c1c' } : undefined}>
                      {op.description.slice(0, 110)}
                      {op.description.length > 110 ? '…' : ''}
                    </p>
                  </div>
                </div>
                <div className="maint-btn-row">
                  <button
                    type="button"
                    className={op.severity === 'critical' ? 'btn-danger-action' : 'btn-secondary-action'}
                    style={
                      op.severity === 'high'
                        ? { borderColor: '#f59e0b', color: '#b45309' }
                        : undefined
                    }
                    onClick={() => openDangerOp(op)}
                    disabled={saving || executingDanger}
                    id={`btn-danger-op-${op.id}`}
                    aria-label={`${op.btnLabel}: ${op.title}`}
                  >
                    <OpIcon size={14} aria-hidden="true" />
                    <span>{op.btnLabel}</span>
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {/* Database Connection Status */}
      <div className="settings-section-card settings-db-section-card">
        <div className="settings-db-status-row">
          <div className="settings-db-status-left">
            <Database size={18} color="#0284c7" aria-hidden="true" />
            <span className="settings-db-status-label">Database Connection:</span>
            <span className={`settings-db-status-badge ${dbLoading ? 'checking' : dbError ? 'error' : 'connected'}`}>
              <span
                className="live-pulse-dot"
                style={{
                  background: dbLoading ? '#94A3B8' : dbError ? '#EF4444' : '#10B981'
                }}
              />
              {dbLoading ? 'Checking...' : dbError ? 'Unavailable' : 'Connected'}
            </span>
          </div>
          {dbError && (
            <span className="settings-db-status-err-msg">
              {typeof dbError === 'string' ? dbError : 'Connection unreachable'}
            </span>
          )}
        </div>

        <details className="settings-collapsible db-advanced-collapsible">
          <summary className="settings-collapsible-summary">
            <div className="settings-collapsible-header-text">
              <span className="settings-collapsible-title">Advanced Diagnostics</span>
              <span className="settings-collapsible-desc">Database name, storage engine, and host configuration</span>
            </div>
          </summary>
          <div className="settings-collapsible-body">
            <div className="diagnostics-info-grid">
              <div className="diag-item-box">
                <span className="diag-item-label">Database Name</span>
                <span className="diag-item-value">
                  {dbLoading ? 'Checking...' : dbError ? 'Unavailable' : (dbInfo?.databaseName || 'hospital_qms (Local PostgreSQL)')}
                </span>
              </div>
              <div className="diag-item-box">
                <span className="diag-item-label">Storage Engine</span>
                <span className="diag-item-value">
                  {dbLoading ? 'Checking...' : dbError ? 'Unavailable' : (dbInfo?.storageMode || (dbInfo?.isRemote ? 'Remote PostgreSQL' : 'PostgreSQL Database'))}
                </span>
              </div>
              {dbInfo?.host && (
                <div className="diag-item-box">
                  <span className="diag-item-label">Host Mode</span>
                  <span className="diag-item-value">{dbInfo.host}</span>
                </div>
              )}
            </div>
          </div>
        </details>
      </div>

      {/* Cloud Sync */}
      <div className="settings-section-card settings-db-section-card">
        <div className="settings-section-header" style={{ marginBottom: '14px', borderBottom: 'none', paddingBottom: 0 }}>
          <div className="section-title-wrap">
            <h2 style={{ fontSize: '1rem', display: 'flex', alignItems: 'center', gap: '8px' }}>
              <CloudIcon size={18} color={cloudDetails.iconColor} className={cloudDetails.spin ? 'spin-icon' : ''} aria-hidden="true" />
              Cloud Synchronization Status
            </h2>
            <p style={{ margin: 0, fontSize: '0.8rem', color: 'var(--text-muted, #64748b)' }}>
              Status of copying this branch to Head Office.
            </p>
          </div>
          <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
            <button
              type="button"
              className="btn-secondary-action"
              style={{
                fontSize: '0.8rem',
                padding: '6px 12px',
                ...(syncStatus && syncStatus.isPaused === false
                  ? { background: '#059669', borderColor: '#059669', color: '#fff' }
                  : {})
              }}
              onClick={toggleAlwaysOn}
              disabled={syncLoading}
              title={
                syncStatus && syncStatus.isPaused === false
                  ? 'Cloud sync Always On is active. Click to pause.'
                  : 'Enable cloud sync and keep it Always On across restarts'
              }
            >
              <Power size={13} aria-hidden="true" />
              <span>
                {syncStatus && syncStatus.isPaused === false ? 'Always On (Active)' : 'Always On'}
              </span>
            </button>
            <button
              type="button"
              className="btn-secondary-action"
              style={{ fontSize: '0.8rem', padding: '6px 12px' }}
              onClick={handleRefreshStatus}
              disabled={syncLoading}
              title="Refresh local database and cloud sync telemetry"
            >
              <RefreshCw size={13} className={syncLoading ? 'spin-icon' : ''} aria-hidden="true" />
              <span>Refresh Status</span>
            </button>
            <button
              type="button"
              className="btn-secondary-action"
              style={{ fontSize: '0.8rem', padding: '6px 12px' }}
              onClick={triggerManualSync}
              disabled={syncLoading || syncStatus?.cloudStatus === 'paused'}
              title={syncStatus?.cloudStatus === 'paused' ? 'Sync is paused — enable Always On first' : 'Trigger immediate sync outbox flush'}
            >
              <RefreshCw size={13} className={syncLoading ? 'spin-icon' : ''} aria-hidden="true" />
              <span>{syncLoading ? 'Syncing...' : 'Sync Now'}</span>
            </button>
          </div>
        </div>

        <div className="settings-db-status-row" style={{ marginTop: '4px', marginBottom: '12px' }}>
          <div className="settings-db-status-left">
            <span className="settings-db-status-label">Replication Status:</span>
            <span className={`settings-db-status-badge ${cloudDetails.badgeClass}`}>
              <span className="live-pulse-dot" style={{ background: cloudDetails.dotColor }} />
              {cloudDetails.label}
            </span>
          </div>
          {syncStatus?.cloudStatusLabel && (
            <span className="settings-db-status-err-msg" style={{ color: cloudDetails.iconColor }}>
              {cloudDetails.description}
            </span>
          )}
        </div>

        <details className="settings-collapsible">
          <summary className="settings-collapsible-summary">
            <div className="settings-collapsible-header-text">
              <span className="settings-collapsible-title">Advanced</span>
              <span className="settings-collapsible-desc">Sync queue, last cloud contact, and provisioning</span>
            </div>
          </summary>
          <div className="settings-collapsible-body">
            <p className="admin-advanced-note">
              Local PostgreSQL remains the source for tickets, counters, displays, and printing. Cloud sync does not pause those operations.
            </p>
            <div className="diagnostics-info-grid">
              <div className="diag-item-box">
                <span className="diag-item-label">Local Database Status</span>
                <span className="diag-item-value">
                  {dbLoading ? 'Checking...' : dbError ? 'Unavailable' : 'Connected'}
                </span>
              </div>
              <div className="diag-item-box">
                <span className="diag-item-label">Pending Synchronization</span>
                <span className="diag-item-value">
                  {syncStatus ? `${syncStatus.pendingCount} queued (not synced until cloud confirms)` : '0 queued records'}
                </span>
              </div>
              <div className="diag-item-box">
                <span className="diag-item-label">Failed / Blocked Uploads</span>
                <span className="diag-item-value">
                  {syncStatus
                    ? `${syncStatus.failedCount || 0} failed, ${syncStatus.blockedCount || 0} blocked`
                    : '0 failed, 0 blocked'}
                </span>
              </div>
              <div className="diag-item-box">
                <span className="diag-item-label">Last Successful Cloud Sync</span>
                <span className="diag-item-value">
                  {syncStatus?.lastSyncAt ? new Date(syncStatus.lastSyncAt).toLocaleString() : 'Never (no cloud confirmation yet)'}
                </span>
              </div>
              <div className="diag-item-box">
                <span className="diag-item-label">Provisioning Status</span>
                <span className="diag-item-value">
                  {syncStatus?.isProvisioned ? 'Managed configuration active' : 'Not configured'}
                </span>
              </div>
              {(syncStatus?.lastError || syncStatus?.lastOutboxError) && (
                <div className="diag-item-box" style={{ gridColumn: '1 / -1' }}>
                  <span className="diag-item-label">Last Sync Failure</span>
                  <span className="diag-item-value" style={{ color: '#b91c1c' }}>
                    {syncStatus.lastError || syncStatus.lastOutboxError}
                  </span>
                </div>
              )}
            </div>
          </div>
        </details>
      </div>

      <div className="settings-metadata-footer" role="contentinfo">
        <span className="settings-meta-version">HitzQMS Version {appVersion}</span>
        <span className="settings-meta-bullet" aria-hidden="true">•</span>
        <span className="settings-meta-saved">
          Last saved:{' '}
          {settings?.updatedAt ? (
            `${new Date(settings.updatedAt).toLocaleTimeString()} (${new Date(settings.updatedAt).toLocaleDateString()})`
          ) : (
            'Not recorded'
          )}
        </span>
      </div>

      {showResetAllTicketsModal && (
        <ResetAllTicketsModal
          onClose={() => setShowResetAllTicketsModal(false)}
          onSuccess={(res) => {
            if (typeof setMessage === 'function') {
              setMessage(`All tickets reset successfully. ${res.ticketsCleared ?? 0} ticket(s) cleared. Next ticket: 001.`);
              setTimeout(() => setMessage(''), 6000);
            }
          }}
          setMessage={setMessage}
        />
      )}

      {activeDangerOp && (
        <DangerousOperationModal
          operation={activeDangerOp}
          onClose={() => !executingDanger && setActiveDangerOp(null)}
          onConfirm={executeDangerOp}
          saving={executingDanger}
        />
      )}
    </div>
  );
};

export default MaintenanceSettings;
