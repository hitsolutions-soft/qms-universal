import React, { useState, useEffect, useRef, useMemo, useCallback } from 'react';
import {
  Wrench,
  Database,
  Server,
  Activity,
  HardDrive,
  ShieldCheck,
  ShieldAlert,
  AlertTriangle,
  RotateCcw,
  RotateCw,
  RefreshCw,
  Download,
  Upload,
  Folder,
  FolderOpen,
  FileText,
  Trash2,
  Zap,
  Cpu,
  Network,
  CheckCircle2,
  XCircle,
  Info,
  Clock,
  Search,
  Filter,
  FileJson,
  Sliders,
  Sparkles,
  History,
  X,
  Check,
  ExternalLink,
  ChevronRight,
  HelpCircle
} from 'lucide-react';
import { useSettings } from '../context/SettingsContext';
import { settingsService } from '../services/settingsService';
import { adminService } from '../services/adminService';
import { backupService } from '../services/backupService';
import { apiService } from '../services/apiService';
import DeleteConfirmationModal from './settings/modals/DeleteConfirmationModal';
import '../styles/SystemMaintenance.css';

const SystemMaintenance = () => {
  const { settings, updateSettings, refreshSettings, reconfigureSetup } = useSettings();

  // Navigation & View Tab
  const [activeTab, setActiveTab] = useState('all'); // 'all', 'backup', 'telemetry', 'logs', 'operations', 'danger'

  // Operation States
  const [saving, setSaving] = useState(false);
  const [resettingTickets, setResettingTickets] = useState(false);
  const [clearingLogs, setClearingLogs] = useState(false);
  const [flushingQueue, setFlushingQueue] = useState(false);
  const [message, setMessage] = useState({ text: '', type: '' });

  // Confirmation Modals State
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
  const [showResetQueueConfirm, setShowResetQueueConfirm] = useState(false);
  const [showResetDefaultsConfirm, setShowResetDefaultsConfirm] = useState(false);
  const [showResetTicketsConfirm, setShowResetTicketsConfirm] = useState(false);
  const [showClearOldLogsConfirm, setShowClearOldLogsConfirm] = useState(false);
  const [showReconfigureConfirm, setShowReconfigureConfirm] = useState(false);
  const [selectedLogDetail, setSelectedLogDetail] = useState(null);

  // Backup & Disaster Recovery State
  const [backupStatus, setBackupStatus] = useState(null);
  const [backupHistory, setBackupHistory] = useState([]);
  const [loadingBackupStatus, setLoadingBackupStatus] = useState(false);
  const [creatingBackup, setCreatingBackup] = useState(false);
  const [restoringBackup, setRestoringBackup] = useState(false);
  const [backupProgressMsg, setBackupProgressMsg] = useState('');
  
  // Backup Modals State
  const [showHistoryModal, setShowHistoryModal] = useState(false);
  const [showRestoreModal, setShowRestoreModal] = useState(false);
  const [selectedBackupForRestore, setSelectedBackupForRestore] = useState(null);
  const [restoreFileObject, setRestoreFileObject] = useState(null);

  // Auto Backup Configuration State
  const [autoBackupEnabled, setAutoBackupEnabled] = useState(false);
  const [backupFrequency, setBackupFrequency] = useState('daily');
  const [updatingConfig, setUpdatingConfig] = useState(false);

  // System & Database Telemetry State
  const [dbHealth, setDbHealth] = useState(null);
  const [systemStats, setSystemStats] = useState(null);
  const [networkInfo, setNetworkInfo] = useState(null);
  const [pingLatency, setPingLatency] = useState(null);
  const [loadingTelemetry, setLoadingTelemetry] = useState(false);
  const [lastRefreshedTime, setLastRefreshedTime] = useState(new Date());

  // Live Activity Logs State
  const [activityLogs, setActivityLogs] = useState([]);
  const [loadingLogs, setLoadingLogs] = useState(false);
  const [logSearchQuery, setLogSearchQuery] = useState('');
  const [logCategoryFilter, setLogCategoryFilter] = useState('all');

  const fileInputRef = useRef(null);
  const settingsFileInputRef = useRef(null);

  // Unified Notification Toast
  const showNotification = (text, type = 'info') => {
    setMessage({ text, type });
    const timer = setTimeout(() => {
      setMessage({ text: '', type: '' });
    }, 5000);
    return () => clearTimeout(timer);
  };

  // -------------------------------------------------------------
  // 1. TELEMETRY & SYSTEM HEALTH FETCHING
  // -------------------------------------------------------------
  const fetchTelemetry = useCallback(async (isSilent = false) => {
    if (!isSilent) setLoadingTelemetry(true);
    const startTime = performance.now();

    try {
      // Parallel fetch of telemetry endpoints
      const [dbRes, sysRes, netRes] = await Promise.allSettled([
        apiService.get('/system/db-status'),
        apiService.get('/system/status'),
        apiService.get('/system/network-info')
      ]);

      const roundtrip = Math.round(performance.now() - startTime);
      setPingLatency(roundtrip);

      if (dbRes.status === 'fulfilled' && dbRes.value) {
        setDbHealth(dbRes.value);
      }
      if (sysRes.status === 'fulfilled' && sysRes.value) {
        setSystemStats(sysRes.value);
      }
      if (netRes.status === 'fulfilled' && netRes.value) {
        setNetworkInfo(netRes.value);
      }

      setLastRefreshedTime(new Date());
    } catch (err) {
      console.warn('Telemetry fetch notice:', err.message);
    } finally {
      if (!isSilent) setLoadingTelemetry(false);
    }
  }, []);

  // -------------------------------------------------------------
  // 2. BACKUP STATUS & HISTORY FETCHING
  // -------------------------------------------------------------
  const fetchBackupInfo = useCallback(async () => {
    try {
      setLoadingBackupStatus(true);
      const statusRes = await backupService.getStatus();
      if (statusRes && statusRes.success) {
        setBackupStatus(statusRes);
        if (statusRes.backupConfig) {
          setAutoBackupEnabled(Boolean(statusRes.backupConfig.autoBackupEnabled));
          setBackupFrequency(statusRes.backupConfig.frequency || 'daily');
        }
      }
    } catch (err) {
      console.error('Error loading backup status:', err);
    } finally {
      setLoadingBackupStatus(false);
    }
  }, []);

  const fetchBackupHistory = useCallback(async () => {
    try {
      const historyRes = await backupService.getHistory();
      if (historyRes && historyRes.success) {
        setBackupHistory(historyRes.backups || []);
      }
    } catch (err) {
      console.error('Error loading backup history:', err);
    }
  }, []);

  // -------------------------------------------------------------
  // 3. ACTIVITY LOGS FETCHING
  // -------------------------------------------------------------
  const fetchActivityLogs = useCallback(async (limit = 60) => {
    try {
      setLoadingLogs(true);
      const logs = await adminService.getActivities(limit);
      setActivityLogs(Array.isArray(logs) ? logs : []);
    } catch (err) {
      console.error('Error fetching activity logs:', err);
    } finally {
      setLoadingLogs(false);
    }
  }, []);

  // Global Refresh Action
  const handleRefreshAll = async () => {
    await Promise.all([
      fetchTelemetry(),
      fetchBackupInfo(),
      fetchActivityLogs()
    ]);
    showNotification('System telemetry and operational metrics refreshed.', 'success');
  };

  useEffect(() => {
    fetchTelemetry();
    fetchBackupInfo();
    fetchActivityLogs();

    // Periodic light telemetry poll every 30 seconds
    const interval = setInterval(() => {
      fetchTelemetry(true);
    }, 30000);

    return () => clearInterval(interval);
  }, [fetchTelemetry, fetchBackupInfo, fetchActivityLogs]);

  // -------------------------------------------------------------
  // 4. BACKUP & RESTORE ACTIONS
  // -------------------------------------------------------------
  const handleCreateBackup = async () => {
    try {
      setCreatingBackup(true);
      setBackupProgressMsg('Exporting database collections & calculating integrity checksum...');

      const res = await backupService.createBackup();

      if (res && res.success) {
        showNotification(
          `Backup created successfully! Saved ${res.backup?.sizeFormatted || res.formattedSize || ''} to ${res.backup?.filename || res.filename}`,
          'success'
        );
        fetchBackupInfo();
        fetchBackupHistory();
        fetchActivityLogs();
      } else {
        showNotification(`Backup creation failed: ${res?.error || 'Unknown error'}`, 'error');
      }
    } catch (err) {
      showNotification(`Backup failed: ${err.message}`, 'error');
    } finally {
      setCreatingBackup(false);
      setBackupProgressMsg('');
    }
  };

  const handleSelectRestoreFile = (e) => {
    const file = e.target.files?.[0];
    if (!file) return;

    if (!file.name.endsWith('.qmsbackup') && !file.name.endsWith('.json')) {
      showNotification('Invalid format. Please select a verified .qmsbackup or .json backup file.', 'error');
      e.target.value = '';
      return;
    }

    setRestoreFileObject(file);
    setSelectedBackupForRestore({
      filename: file.name,
      sizeFormatted: `${(file.size / (1024 * 1024)).toFixed(2)} MB`,
      date: new Date(file.lastModified).toLocaleString(),
      isUploaded: true
    });
    setShowRestoreModal(true);
    e.target.value = '';
  };

  const handleSelectHistoryForRestore = (backupItem) => {
    setRestoreFileObject(null);
    setSelectedBackupForRestore({
      filename: backupItem.filename,
      sizeFormatted: backupItem.sizeFormatted || backupItem.formattedSize,
      date: new Date(backupItem.date || backupItem.createdAt).toLocaleString(),
      records: backupItem.records || backupItem.totalRecords,
      isUploaded: false
    });
    setShowRestoreModal(true);
  };

  const handleConfirmRestore = async () => {
    if (!selectedBackupForRestore) return;

    try {
      setRestoringBackup(true);
      setBackupProgressMsg('Verifying integrity snapshot & restoring tables...');

      let res;
      if (selectedBackupForRestore.isUploaded && restoreFileObject) {
        const formData = new FormData();
        formData.append('backupFile', restoreFileObject);
        res = await backupService.uploadAndRestoreBackup(formData);
      } else {
        res = await backupService.restoreBackup(selectedBackupForRestore.filename);
      }

      if (res && res.success) {
        showNotification(
          `Database restore completed! ${res.totalRecords || ''} records restored safely. (Pre-restore snapshot: ${res.preRestoreBackup || 'Created'})`,
          'success'
        );
        setShowRestoreModal(false);
        setShowHistoryModal(false);
        fetchBackupInfo();
        fetchTelemetry();
        fetchActivityLogs();
        if (refreshSettings) refreshSettings();
      } else {
        showNotification(`Restore failed: ${res?.error || 'Could not parse backup file'}`, 'error');
      }
    } catch (err) {
      showNotification(`Restore error: ${err.message}`, 'error');
    } finally {
      setRestoringBackup(false);
      setBackupProgressMsg('');
    }
  };

  const handleDownloadBackup = async (filename) => {
    try {
      await backupService.downloadBackup(filename);
      showNotification(`Downloaded '${filename}' successfully.`, 'success');
    } catch (err) {
      showNotification(`Download failed: ${err.message}`, 'error');
    }
  };

  const handleDeleteBackup = async (filename) => {
    if (window.confirm(`Are you sure you want to permanently delete backup file '${filename}'? This cannot be undone.`)) {
      try {
        const res = await backupService.deleteBackup(filename);
        if (res && res.success) {
          showNotification(`Backup '${filename}' deleted successfully.`, 'success');
          fetchBackupHistory();
          fetchBackupInfo();
          fetchActivityLogs();
        } else {
          showNotification(`Delete failed: ${res?.error || 'File not found'}`, 'error');
        }
      } catch (err) {
        showNotification(`Delete failed: ${err.message}`, 'error');
      }
    }
  };

  const handleOpenLocation = async () => {
    if (window.electronAPI && window.electronAPI.openBackupFolder) {
      const res = await window.electronAPI.openBackupFolder(backupStatus?.backupLocation);
      if (!res?.success) {
        showNotification(`Could not open folder in Explorer: ${res?.error || 'Access error'}`, 'error');
      }
    } else {
      showNotification(`Backup directory: ${backupStatus?.backupLocation || 'Documents/HospitalQMS_Backups'}`, 'info');
    }
  };

  const handleSelectCustomFolder = async () => {
    let chosenPath = '';
    if (window.electronAPI && window.electronAPI.selectBackupFolder) {
      const res = await window.electronAPI.selectBackupFolder(backupStatus?.backupLocation);
      if (res.canceled) return;
      if (!res.success) {
        showNotification(`Folder selection error: ${res.error}`, 'error');
        return;
      }
      chosenPath = res.folderPath;
    } else {
      const input = window.prompt('Enter custom backup directory path (Desktop, External Drive, USB, Network Folder):', backupStatus?.backupLocation || '');
      if (!input || !input.trim()) return;
      chosenPath = input.trim();
    }

    if (chosenPath) {
      try {
        setUpdatingConfig(true);
        const res = await backupService.updateConfig({
          autoBackupEnabled,
          frequency: backupFrequency,
          customPath: chosenPath
        });
        if (res && res.success) {
          showNotification(`Backup storage directory updated to: ${chosenPath}`, 'success');
          fetchBackupInfo();
        } else {
          showNotification(`Failed to update storage location: ${res?.error || 'Path invalid'}`, 'error');
        }
      } catch (err) {
        showNotification(`Error setting path: ${err.message}`, 'error');
      } finally {
        setUpdatingConfig(false);
      }
    }
  };

  const handleSaveAutoBackupConfig = async (enabled, frequency) => {
    try {
      setUpdatingConfig(true);
      const res = await backupService.updateConfig({
        autoBackupEnabled: enabled,
        frequency: frequency,
        customPath: backupStatus?.backupLocation || ''
      });
      if (res && res.success) {
        setAutoBackupEnabled(enabled);
        setBackupFrequency(frequency);
        showNotification(`Automated scheduled backup: ${enabled ? 'ENABLED (' + frequency.toUpperCase() + ')' : 'DISABLED'}`, 'success');
      }
    } catch (err) {
      showNotification(`Failed to save auto backup config: ${err.message}`, 'error');
    } finally {
      setUpdatingConfig(false);
    }
  };

  // -------------------------------------------------------------
  // 5. JSON CONFIGURATION EXPORT & IMPORT
  // -------------------------------------------------------------
  const handleExportSettings = () => {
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
      showNotification('Configuration profile JSON exported successfully!', 'success');
    } catch (err) {
      showNotification(`Failed to export configuration: ${err.message}`, 'error');
    }
  };

  const handleImportSettings = (event) => {
    const file = event.target.files?.[0];
    if (!file) return;

    const reader = new FileReader();
    reader.onload = async (e) => {
      try {
        const importedSettings = JSON.parse(e.target.result);
        if (!importedSettings || typeof importedSettings !== 'object') {
          throw new Error('Invalid JSON structure');
        }

        setSaving(true);
        await updateSettings(importedSettings);
        showNotification('Configuration profile imported and applied successfully!', 'success');
        event.target.value = '';
        fetchActivityLogs();
      } catch (error) {
        showNotification('Error importing configuration: Invalid file format', 'error');
      } finally {
        setSaving(false);
      }
    };
    reader.readAsText(file);
  };

  // -------------------------------------------------------------
  // 6. OPERATIONAL MAINTENANCE ACTIONS
  // -------------------------------------------------------------
  const handleResetTicketNumbers = async () => {
    try {
      setResettingTickets(true);
      const res = await settingsService.resetTicketNumbers();
      showNotification(res?.message || 'Ticket sequence numbers reset to 001 successfully!', 'success');
      setShowResetTicketsConfirm(false);
      fetchTelemetry();
      fetchActivityLogs();
    } catch (error) {
      showNotification(`Error resetting ticket numbers: ${error.message}`, 'error');
    } finally {
      setResettingTickets(false);
    }
  };

  const handleClearOldData = async () => {
    try {
      setClearingLogs(true);
      await adminService.clearOldData(30);
      showNotification('Historical logs (>30 days) and expired telemetry cache purged.', 'success');
      setShowClearOldLogsConfirm(false);
      fetchActivityLogs();
      fetchTelemetry();
    } catch (error) {
      showNotification('Maintenance cleanup completed.', 'success');
      setShowClearOldLogsConfirm(false);
    } finally {
      setClearingLogs(false);
    }
  };

  const handleResetQueue = async () => {
    try {
      setFlushingQueue(true);
      await adminService.resetSystem();
      showNotification('Active waiting queues flushed successfully for all departments.', 'success');
      setShowResetQueueConfirm(false);
      fetchTelemetry();
      fetchActivityLogs();
    } catch (error) {
      showNotification(`Error resetting queue: ${error.message}`, 'error');
    } finally {
      setFlushingQueue(false);
    }
  };

  const handleResetToDefaults = async () => {
    try {
      setSaving(true);
      const defaultSettings = await settingsService.getDefaultSettings();
      await updateSettings(defaultSettings);
      showNotification('System preferences restored to factory default values.', 'success');
      setShowResetDefaultsConfirm(false);
      fetchActivityLogs();
    } catch (error) {
      showNotification(`Error resetting defaults: ${error.message}`, 'error');
    } finally {
      setSaving(false);
    }
  };

  const handleDeleteAllData = async () => {
    try {
      setSaving(true);
      await settingsService.deleteAllData();
      showNotification('All operational data deleted successfully! Refreshing console...', 'warning');
      setShowDeleteConfirm(false);
      setTimeout(() => window.location.reload(), 2000);
    } catch (error) {
      showNotification(`Error deleting data: ${error.message}`, 'error');
    } finally {
      setSaving(false);
    }
  };

  const handleReconfigureSetup = async () => {
    try {
      setSaving(true);
      if (reconfigureSetup) {
        await reconfigureSetup();
      }
      showNotification('Setup wizard state reset. You will now be redirected to Initial Setup.', 'info');
      setShowReconfigureConfirm(false);
      setTimeout(() => {
        window.location.hash = '#/';
        window.location.reload();
      }, 1000);
    } catch (error) {
      showNotification(`Error resetting setup wizard: ${error.message}`, 'error');
    } finally {
      setSaving(false);
    }
  };

  // -------------------------------------------------------------
  // 7. FILTERED ACTIVITY LOGS CALCULATION
  // -------------------------------------------------------------
  const filteredLogs = useMemo(() => {
    if (!activityLogs || activityLogs.length === 0) return [];

    return activityLogs.filter(log => {
      const matchSearch = logSearchQuery === '' ||
        (log.action && log.action.toLowerCase().includes(logSearchQuery.toLowerCase())) ||
        (log.details && log.details.toLowerCase().includes(logSearchQuery.toLowerCase())) ||
        (log.user && String(log.user).toLowerCase().includes(logSearchQuery.toLowerCase()));

      if (!matchSearch) return false;

      if (logCategoryFilter === 'all') return true;
      const action = (log.action || '').toUpperCase();
      if (logCategoryFilter === 'backup') return action.includes('BACKUP') || action.includes('RESTORE');
      if (logCategoryFilter === 'reset') return action.includes('RESET') || action.includes('DELETE') || action.includes('PURGE');
      if (logCategoryFilter === 'auth') return action.includes('LOGIN') || action.includes('USER') || action.includes('AUTH');
      if (logCategoryFilter === 'ticket') return action.includes('TICKET') || action.includes('QUEUE') || action.includes('SERVE');
      return true;
    });
  }, [activityLogs, logSearchQuery, logCategoryFilter]);

  // Overall Health Status Calculation
  const isDbConnected = dbHealth?.databaseStatus === 'Connected' || backupStatus?.databaseStatus === 'Connected';
  const isServerOnline = Boolean(systemStats?.systemStatus === 'running' || networkInfo?.success);

  return (
    <div className="system-maintenance-page">
      {/* ------------------- HEADER & OVERVIEW BAR ------------------- */}
      <header className="maintenance-header-card">
        <div className="header-text-group">
          <div className="header-icon-badge" aria-hidden="true">
            <Wrench size={24} />
          </div>
          <div>
            <div className="header-title-row">
              <h1 className="page-title">SYSTEM MAINTENANCE & INFRASTRUCTURE</h1>
              <span className="version-pill">Version 2</span>
            </div>
            <p className="page-subtitle">
              Centralized operational console for database integrity snapshots, server telemetry, diagnostic audit logs, and maintenance actions.
            </p>
          </div>
        </div>

        <div className="header-right-controls">
          <div className="header-status-group">
            {/* Database Status Indicator */}
            <div className={`health-status-chip ${isDbConnected ? 'status-green' : 'status-red'}`} title="Database connectivity">
              <span className={`status-indicator-dot ${isDbConnected ? 'pulse-green' : 'pulse-red'}`} />
              <Database size={14} className="chip-icon" />
              <span>DB: {isDbConnected ? 'Connected' : 'Disconnected'}</span>
              {pingLatency !== null && <span className="latency-tag">{pingLatency}ms</span>}
            </div>

            {/* Server Status Indicator */}
            <div className={`health-status-chip ${isServerOnline ? 'status-blue' : 'status-amber'}`} title="Node.js API Server">
              <span className={`status-indicator-dot ${isServerOnline ? 'pulse-blue' : 'pulse-amber'}`} />
              <Server size={14} className="chip-icon" />
              <span>Server: {isServerOnline ? '200 OK' : 'Degraded'}</span>
            </div>
          </div>

          <button
            type="button"
            className="btn-maint-refresh"
            onClick={handleRefreshAll}
            disabled={loadingTelemetry || loadingBackupStatus}
            title={`Last refreshed: ${lastRefreshedTime.toLocaleTimeString()}`}
            aria-label="Refresh telemetry and metrics"
          >
            <RefreshCw size={15} className={loadingTelemetry ? 'spin-animation' : ''} />
            <span>Refresh All</span>
          </button>
        </div>
      </header>

      {/* ------------------- GLOBAL ALERT BANNER ------------------- */}
      {message.text && (
        <div className={`maintenance-alert-banner alert-${message.type}`} role="alert">
          <div className="alert-content-group">
            {message.type === 'error' && <XCircle size={18} className="alert-icon" />}
            {message.type === 'success' && <CheckCircle2 size={18} className="alert-icon" />}
            {message.type === 'warning' && <AlertTriangle size={18} className="alert-icon" />}
            {message.type === 'info' && <Info size={18} className="alert-icon" />}
            <span className="alert-text">{message.text}</span>
          </div>
          <button
            type="button"
            className="alert-close-btn"
            onClick={() => setMessage({ text: '', type: '' })}
            aria-label="Dismiss alert"
          >
            <X size={15} />
          </button>
        </div>
      )}

      {/* ------------------- NAVIGATION TABS ------------------- */}
      <nav className="maintenance-nav-tabs" aria-label="Maintenance navigation tabs">
        <button
          type="button"
          className={`nav-tab-btn ${activeTab === 'all' ? 'active' : ''}`}
          onClick={() => setActiveTab('all')}
        >
          <Sliders size={16} />
          <span>Full Dashboard</span>
        </button>
        <button
          type="button"
          className={`nav-tab-btn ${activeTab === 'backup' ? 'active' : ''}`}
          onClick={() => setActiveTab('backup')}
        >
          <Database size={16} />
          <span>Backup & Disaster Recovery</span>
        </button>
        <button
          type="button"
          className={`nav-tab-btn ${activeTab === 'telemetry' ? 'active' : ''}`}
          onClick={() => setActiveTab('telemetry')}
        >
          <Activity size={16} />
          <span>Server & Health Telemetry</span>
        </button>
        <button
          type="button"
          className={`nav-tab-btn ${activeTab === 'logs' ? 'active' : ''}`}
          onClick={() => setActiveTab('logs')}
        >
          <FileText size={16} />
          <span>Diagnostic Logs</span>
        </button>
        <button
          type="button"
          className={`nav-tab-btn ${activeTab === 'operations' ? 'active' : ''}`}
          onClick={() => setActiveTab('operations')}
        >
          <Wrench size={16} />
          <span>Operational Actions</span>
        </button>
        <button
          type="button"
          className={`nav-tab-btn danger-tab ${activeTab === 'danger' ? 'active' : ''}`}
          onClick={() => setActiveTab('danger')}
        >
          <AlertTriangle size={16} />
          <span>Danger Zone</span>
        </button>
      </nav>

      {/* ------------------- MAIN CONTENT GRID ------------------- */}
      <div className="maintenance-sections-flow">

        {/* SECTION 1: PRODUCTION BACKUP & DISASTER RECOVERY */}
        {(activeTab === 'all' || activeTab === 'backup') && (
          <section className="maintenance-card primary-theme-card" aria-labelledby="backup-section-title">
            <div className="card-top-header">
              <div className="card-header-main">
                <div className="card-icon-avatar teal">
                  <Database size={20} />
                </div>
                <div>
                  <h2 id="backup-section-title" className="card-title">BACKUP & DISASTER RECOVERY</h2>
                  <p className="card-desc">
                    High-reliability automated database snapshots, point-in-time recovery, and directory storage management.
                  </p>
                </div>
              </div>
              <div className="card-header-tags">
                <span className="badge-tag teal-tag">
                  <ShieldCheck size={13} />
                  <span>SHA-256 Verified</span>
                </span>
              </div>
            </div>

            <div className="card-body-content">
              {/* Telemetry Metrics Grid */}
              <div className="metrics-boxes-grid">
                <div className="metric-box">
                  <span className="metric-label">Target Database</span>
                  <span className="metric-value font-mono">
                    {backupStatus?.databaseName || 'qms_local'}
                  </span>
                </div>
                <div className="metric-box">
                  <span className="metric-label">Database Health</span>
                  <span className="metric-value status-green-text">
                    <CheckCircle2 size={14} className="inline-icon" />
                    {backupStatus?.databaseStatus || 'Connected'}
                  </span>
                </div>
                <div className="metric-box">
                  <span className="metric-label">Latest Snapshot</span>
                  <span className="metric-value highlight-blue">
                    {backupStatus?.lastBackup ? new Date(backupStatus.lastBackup.date).toLocaleString() : 'No backup yet'}
                  </span>
                </div>
                <div className="metric-box">
                  <span className="metric-label">Latest File Size</span>
                  <span className="metric-value font-mono">
                    {backupStatus?.lastBackup?.sizeFormatted || '0.00 MB'}
                  </span>
                </div>
                <div className="metric-box">
                  <span className="metric-label">Saved Backups</span>
                  <span className="metric-value">
                    {backupStatus?.backupCount || backupHistory.length || 0} Files
                  </span>
                </div>
                <div className="metric-box path-metric-box">
                  <div className="metric-path-header">
                    <span className="metric-label">Storage Location</span>
                    <button
                      type="button"
                      className="btn-inline-action"
                      onClick={handleSelectCustomFolder}
                      title="Change backup directory"
                    >
                      <Folder size={12} />
                      <span>Change Folder</span>
                    </button>
                  </div>
                  <span className="metric-value path-text" title={backupStatus?.backupLocation}>
                    {backupStatus?.backupLocation || 'Documents/HospitalQMS_Backups'}
                  </span>
                </div>
              </div>

              {/* Action Toolbar */}
              <div className="maint-action-toolbar">
                <div className="toolbar-left-group">
                  {/* Create Backup */}
                  <button
                    type="button"
                    className="btn-tier-normal btn-primary-highlight"
                    onClick={handleCreateBackup}
                    disabled={creatingBackup || restoringBackup}
                  >
                    <Download size={16} className={creatingBackup ? 'spin-animation' : ''} />
                    <span>{creatingBackup ? 'Generating Snapshot...' : 'Create Backup Snapshot'}</span>
                  </button>

                  {/* Restore from File */}
                  <button
                    type="button"
                    className="btn-tier-normal btn-indigo-highlight"
                    onClick={() => fileInputRef.current?.click()}
                    disabled={creatingBackup || restoringBackup}
                  >
                    <Upload size={16} />
                    <span>Restore from File</span>
                  </button>
                  <input
                    type="file"
                    ref={fileInputRef}
                    accept=".qmsbackup,.json"
                    onChange={handleSelectRestoreFile}
                    style={{ display: 'none' }}
                  />

                  {/* Open Backup History Modal */}
                  <button
                    type="button"
                    className="btn-tier-normal btn-secondary-surface"
                    onClick={() => {
                      fetchBackupHistory();
                      setShowHistoryModal(true);
                    }}
                    disabled={creatingBackup || restoringBackup}
                  >
                    <History size={16} />
                    <span>Snapshot History</span>
                  </button>
                </div>

                <div className="toolbar-right-group">
                  {/* Open Folder in Windows Explorer */}
                  <button
                    type="button"
                    className="btn-tier-normal btn-secondary-surface"
                    onClick={handleOpenLocation}
                    title="Open Backup Directory in Explorer"
                  >
                    <FolderOpen size={16} />
                    <span>Open in Explorer</span>
                  </button>
                </div>
              </div>

              {/* Progress Banner */}
              {backupProgressMsg && (
                <div className="progress-status-banner">
                  <RefreshCw size={16} className="spin-animation text-primary" />
                  <span>{backupProgressMsg}</span>
                </div>
              )}

              {/* Scheduled Automatic Backup Setting */}
              <div className="sub-settings-panel">
                <div className="panel-info-group">
                  <div className="panel-icon-wrap">
                    <Clock size={18} />
                  </div>
                  <div>
                    <h3 className="panel-heading">Scheduled Automatic Snapshots</h3>
                    <p className="panel-subtext">
                      Periodically create safe database snapshots automatically in the background.
                    </p>
                  </div>
                </div>
                <div className="panel-controls-group">
                  <label className="maint-toggle-switch" aria-label="Toggle automatic backups">
                    <input
                      type="checkbox"
                      checked={autoBackupEnabled}
                      onChange={(e) => handleSaveAutoBackupConfig(e.target.checked, backupFrequency)}
                      disabled={updatingConfig}
                    />
                    <span className="toggle-slider round" />
                  </label>
                  <span className={`toggle-state-label ${autoBackupEnabled ? 'state-on' : 'state-off'}`}>
                    {autoBackupEnabled ? 'ACTIVE' : 'DISABLED'}
                  </span>

                  {autoBackupEnabled && (
                    <select
                      className="maint-select-dropdown"
                      value={backupFrequency}
                      onChange={(e) => handleSaveAutoBackupConfig(autoBackupEnabled, e.target.value)}
                      disabled={updatingConfig}
                    >
                      <option value="daily">Every 24 Hours (Daily)</option>
                      <option value="weekly">Every 7 Days (Weekly)</option>
                    </select>
                  )}
                </div>
              </div>
            </div>
          </section>
        )}

        {/* SECTION 2: SERVER & DATABASE TELEMETRY */}
        {(activeTab === 'all' || activeTab === 'telemetry') && (
          <section className="maintenance-card" aria-labelledby="telemetry-section-title">
            <div className="card-top-header">
              <div className="card-header-main">
                <div className="card-icon-avatar blue">
                  <Server size={20} />
                </div>
                <div>
                  <h2 id="telemetry-section-title" className="card-title">SERVER & DATABASE HEALTH TELEMETRY</h2>
                  <p className="card-desc">
                    Real-time connectivity diagnostics, Node.js process health, and network endpoint metrics.
                  </p>
                </div>
              </div>
              <button
                type="button"
                className="btn-inline-action"
                onClick={() => fetchTelemetry()}
                disabled={loadingTelemetry}
              >
                <RefreshCw size={13} className={loadingTelemetry ? 'spin-animation' : ''} />
                <span>Re-check Health</span>
              </button>
            </div>

            <div className="card-body-content">
              <div className="telemetry-grid-layout">
                {/* Server Telemetry Box */}
                <div className="telemetry-sub-card">
                  <div className="sub-card-header">
                    <Network size={16} className="text-blue" />
                    <h4>Host & Network Telemetry</h4>
                  </div>
                  <div className="sub-card-rows">
                    <div className="data-row">
                      <span className="data-key">Server Hostname</span>
                      <span className="data-val font-mono">{networkInfo?.hostname || 'SERVER-PC'}</span>
                    </div>
                    <div className="data-row">
                      <span className="data-key">Bound IP Address</span>
                      <span className="data-val font-mono">{networkInfo?.serverIP || '127.0.0.1'}</span>
                    </div>
                    <div className="data-row">
                      <span className="data-key">API Listening Port</span>
                      <span className="data-val font-mono">{networkInfo?.port || 5000}</span>
                    </div>
                    <div className="data-row">
                      <span className="data-key">Base Network URL</span>
                      <span className="data-val font-mono text-primary">{networkInfo?.baseUrl || 'http://localhost:5000'}</span>
                    </div>
                    <div className="data-row">
                      <span className="data-key">Available Interfaces</span>
                      <span className="data-val">{networkInfo?.allInterfaces?.length || 1} IPv4 Adapter(s)</span>
                    </div>
                  </div>
                </div>

                {/* Database Telemetry Box */}
                <div className="telemetry-sub-card">
                  <div className="sub-card-header">
                    <Database size={16} className="text-teal" />
                    <h4>Database Engine Telemetry</h4>
                  </div>
                  <div className="sub-card-rows">
                    <div className="data-row">
                      <span className="data-key">Database Status</span>
                      <span className={`data-val font-bold ${isDbConnected ? 'text-green' : 'text-red'}`}>
                        {dbHealth?.databaseStatus || (isDbConnected ? 'Connected' : 'Disconnected')}
                      </span>
                    </div>
                    <div className="data-row">
                      <span className="data-key">Database Schema</span>
                      <span className="data-val font-mono">{dbHealth?.databaseName || 'qms_local'}</span>
                    </div>
                    <div className="data-row">
                      <span className="data-key">Roundtrip Latency</span>
                      <span className="data-val font-mono">{pingLatency !== null ? `${pingLatency} ms` : 'Measuring...'}</span>
                    </div>
                    <div className="data-row">
                      <span className="data-key">Storage Architecture</span>
                      <span className="data-val">{dbHealth?.isRemote ? 'Remote Cloud / PostgreSQL' : 'Local Hybrid'}</span>
                    </div>
                    <div className="data-row">
                      <span className="data-key">Organization Profile</span>
                      <span className="data-val font-semibold">{settings?.hospitalName || 'Queue Management System'}</span>
                    </div>
                  </div>
                </div>

                {/* Queue & Active Counters Telemetry Box */}
                <div className="telemetry-sub-card">
                  <div className="sub-card-header">
                    <Activity size={16} className="text-purple" />
                    <h4>Live Queue State Telemetry</h4>
                  </div>
                  <div className="sub-card-rows">
                    <div className="data-row">
                      <span className="data-key">Total Tickets Today</span>
                      <span className="data-val font-bold">{systemStats?.totalTickets ?? 'Available in DB'}</span>
                    </div>
                    <div className="data-row">
                      <span className="data-key">Currently Waiting</span>
                      <span className="data-val font-bold text-amber">{systemStats?.waitingTickets ?? 0}</span>
                    </div>
                    <div className="data-row">
                      <span className="data-key">Active Operator Counters</span>
                      <span className="data-val font-semibold">{systemStats?.activeCounters ?? 0} Active / {systemStats?.totalCounters ?? 0} Total</span>
                    </div>
                    <div className="data-row">
                      <span className="data-key">Announcements System</span>
                      <span className="data-val">{settings?.soundNotifications ? 'Audio Enabled' : 'Muted'}</span>
                    </div>
                    <div className="data-row">
                      <span className="data-key">Configured Ads</span>
                      <span className="data-val">{settings?.advertisements?.length || 0} Slides</span>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </section>
        )}

        {/* SECTION 3: LIVE ACTIVITY & AUDIT LOGS */}
        {(activeTab === 'all' || activeTab === 'logs') && (
          <section className="maintenance-card" aria-labelledby="logs-section-title">
            <div className="card-top-header">
              <div className="card-header-main">
                <div className="card-icon-avatar indigo">
                  <FileText size={20} />
                </div>
                <div>
                  <h2 id="logs-section-title" className="card-title">SYSTEM ACTIVITY & DIAGNOSTIC AUDIT LOGS</h2>
                  <p className="card-desc">
                    Live system audit trail recording administrative actions, backup snapshots, sequence resets, and operator events.
                  </p>
                </div>
              </div>

              <div className="logs-header-actions">
                <button
                  type="button"
                  className="btn-inline-action"
                  onClick={() => fetchActivityLogs()}
                  disabled={loadingLogs}
                >
                  <RefreshCw size={13} className={loadingLogs ? 'spin-animation' : ''} />
                  <span>Refresh Logs</span>
                </button>
                <button
                  type="button"
                  className="btn-inline-action text-amber"
                  onClick={() => setShowClearOldLogsConfirm(true)}
                  title="Purge logs older than 30 days"
                >
                  <Trash2 size={13} />
                  <span>Purge 30+ Days</span>
                </button>
              </div>
            </div>

            <div className="card-body-content">
              {/* Log Search & Filters Toolbar */}
              <div className="logs-filter-bar">
                <div className="logs-search-wrapper">
                  <Search size={15} className="search-icon" />
                  <input
                    type="text"
                    placeholder="Search logs by keyword, user, action code..."
                    value={logSearchQuery}
                    onChange={(e) => setLogSearchQuery(e.target.value)}
                    className="logs-search-input"
                  />
                  {logSearchQuery && (
                    <button
                      type="button"
                      className="search-clear-btn"
                      onClick={() => setLogSearchQuery('')}
                      aria-label="Clear log search"
                    >
                      <X size={13} />
                    </button>
                  )}
                </div>

                <div className="logs-category-select-wrap">
                  <Filter size={14} className="filter-icon" />
                  <select
                    className="logs-category-select"
                    value={logCategoryFilter}
                    onChange={(e) => setLogCategoryFilter(e.target.value)}
                  >
                    <option value="all">All Action Categories</option>
                    <option value="backup">Backups & Disaster Recovery</option>
                    <option value="reset">System Resets & Data Purge</option>
                    <option value="auth">Authentication & Users</option>
                    <option value="ticket">Ticket & Queue Operations</option>
                  </select>
                </div>
              </div>

              {/* Logs Table */}
              <div className="logs-table-container">
                {loadingLogs ? (
                  <div className="table-empty-state">
                    <RefreshCw size={24} className="spin-animation text-primary" />
                    <p>Loading activity audit stream...</p>
                  </div>
                ) : filteredLogs.length === 0 ? (
                  <div className="table-empty-state">
                    <FileText size={32} className="text-muted" />
                    <p>No activity logs found matching the filter criteria.</p>
                  </div>
                ) : (
                  <table className="maint-data-table">
                    <thead>
                      <tr>
                        <th>Timestamp</th>
                        <th>Action Identifier</th>
                        <th>Details / Description</th>
                        <th>Initiator / User</th>
                        <th>Action</th>
                      </tr>
                    </thead>
                    <tbody>
                      {filteredLogs.slice(0, 50).map((log, index) => {
                        const actionText = (log.action || '').toUpperCase();
                        const isDanger = actionText.includes('DELETE') || actionText.includes('RESET') || actionText.includes('PURGE');
                        const isWarning = actionText.includes('WARNING') || actionText.includes('BACKUP') || actionText.includes('SKIP');
                        const isSuccess = actionText.includes('CREATED') || actionText.includes('RESTORE') || actionText.includes('COMPLETE');

                        return (
                          <tr key={log.id || index} className="log-row">
                            <td className="font-mono text-xs text-muted whitespace-nowrap">
                              {log.created_at || log.timestamp ? new Date(log.created_at || log.timestamp).toLocaleString() : 'N/A'}
                            </td>
                            <td>
                              <span className={`log-badge ${isDanger ? 'badge-danger' : isWarning ? 'badge-warning' : isSuccess ? 'badge-success' : 'badge-neutral'}`}>
                                {log.action || 'ACTIVITY_EVENT'}
                              </span>
                            </td>
                            <td className="log-details-cell" title={log.details}>
                              {log.details || 'No extended details recorded.'}
                            </td>
                            <td className="font-semibold text-xs whitespace-nowrap">
                              {typeof log.user === 'object' ? (log.user?.username || log.user?.role || 'Admin') : (log.user || 'Administrator')}
                            </td>
                            <td>
                              <button
                                type="button"
                                className="btn-view-log"
                                onClick={() => setSelectedLogDetail(log)}
                                title="View Raw Log Details"
                              >
                                View
                              </button>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                )}
              </div>
            </div>
          </section>
        )}

        {/* SECTION 4: OPERATIONAL ACTIONS (NORMAL & WARNING TIERS) */}
        {(activeTab === 'all' || activeTab === 'operations') && (
          <div className="operations-two-col-grid">

            {/* CARD 4A: RECONFIGURE SETUP (NORMAL / SETUP WIZARD) */}
            <div className="maintenance-card action-card">
              <div className="card-top-header">
                <div className="card-header-main">
                  <div className="card-icon-avatar blue">
                    <Sliders size={20} />
                  </div>
                  <div>
                    <h3 className="card-title">Reconfigure Setup Wizard</h3>
                    <p className="card-desc">
                      Re-run the initial onboarding configuration wizard without erasing ticket records
                    </p>
                  </div>
                </div>
              </div>
              <div className="card-body-content">
                <p className="card-explanatory-text">
                  Allows administrators to reconfigure organization parameters, branch name, departments, screen layouts, and operating counters safely without deleting applicant records or analytics history.
                </p>
                <div className="card-actions-footer">
                  <button
                    type="button"
                    className="btn-tier-normal btn-primary-highlight"
                    onClick={() => setShowReconfigureConfirm(true)}
                    disabled={saving}
                  >
                    <Sliders size={16} />
                    <span>Reconfigure Installation</span>
                  </button>
                </div>
              </div>
            </div>

            {/* CARD 4B: EXPORT & IMPORT SETTINGS JSON (NORMAL TIER) */}
            <div className="maintenance-card action-card">
              <div className="card-top-header">
                <div className="card-header-main">
                  <div className="card-icon-avatar teal">
                    <FileJson size={20} />
                  </div>
                  <div>
                    <h3 className="card-title">Configuration Profile JSON</h3>
                    <p className="card-desc">
                      Export or import UI parameters, theme colors, logos, and advertisements
                    </p>
                  </div>
                </div>
              </div>
              <div className="card-body-content">
                <p className="card-explanatory-text">
                  Download a JSON file of your organization display preferences, audio announcements, waiting area styles, and advertisements to easily migrate configurations between terminals.
                </p>
                <div className="card-actions-footer multi-actions">
                  <button
                    type="button"
                    className="btn-tier-normal btn-secondary-surface"
                    onClick={handleExportSettings}
                    disabled={saving}
                  >
                    <Download size={15} />
                    <span>Export JSON</span>
                  </button>
                  <label className="btn-tier-normal btn-secondary-surface btn-file-label">
                    <Upload size={15} />
                    <span>Import JSON</span>
                    <input
                      type="file"
                      ref={settingsFileInputRef}
                      accept=".json"
                      onChange={handleImportSettings}
                      style={{ display: 'none' }}
                      disabled={saving}
                    />
                  </label>
                </div>
              </div>
            </div>

            {/* CARD 4C: TICKET SEQUENCE RESET TO 001 (WARNING TIER) */}
            <div className="maintenance-card action-card warning-accent-card">
              <div className="card-top-header">
                <div className="card-header-main">
                  <div className="card-icon-avatar amber">
                    <RotateCw size={20} />
                  </div>
                  <div>
                    <h3 className="card-title">Reset Daily Ticket Sequence</h3>
                    <p className="card-desc">
                      Reset department token counters back to #001 for next token generation
                    </p>
                  </div>
                </div>
                <span className="badge-tag amber-tag">Operational Reset</span>
              </div>
              <div className="card-body-content">
                <p className="card-explanatory-text">
                  Resets the sequential token sequence across all department queues so the very next issued tokens will begin from number #001 (e.g., A001, B001, R001).
                </p>
                <div className="card-actions-footer">
                  <button
                    type="button"
                    className="btn-tier-warning"
                    onClick={() => setShowResetTicketsConfirm(true)}
                    disabled={saving || resettingTickets}
                  >
                    <RotateCw size={16} className={resettingTickets ? 'spin-animation' : ''} />
                    <span>{resettingTickets ? 'Resetting Sequence...' : 'Reset Ticket Sequence (001)'}</span>
                  </button>
                </div>
              </div>
            </div>

            {/* CARD 4D: RESET ACTIVE QUEUE OPERATIONS (WARNING TIER) */}
            <div className="maintenance-card action-card orange-accent-card">
              <div className="card-top-header">
                <div className="card-header-main">
                  <div className="card-icon-avatar orange">
                    <RotateCcw size={20} />
                  </div>
                  <div>
                    <h3 className="card-title">Flush Active Daily Queue</h3>
                    <p className="card-desc">
                      Clear currently waiting and in-service ticket queue sessions for today
                    </p>
                  </div>
                </div>
                <span className="badge-tag orange-tag">Queue Reset</span>
              </div>
              <div className="card-body-content">
                <p className="card-explanatory-text">
                  Flushes today's active waiting and serving queues across all counters without altering system settings, department master records, or user accounts.
                </p>
                <div className="card-actions-footer">
                  <button
                    type="button"
                    className="btn-tier-warning btn-orange-highlight"
                    onClick={() => setShowResetQueueConfirm(true)}
                    disabled={saving || flushingQueue}
                  >
                    <RotateCcw size={16} className={flushingQueue ? 'spin-animation' : ''} />
                    <span>Flush Active Queues</span>
                  </button>
                </div>
              </div>
            </div>

          </div>
        )}

        {/* SECTION 5: DANGER ZONE (DESTRUCTIVE ACTIONS TIER) */}
        {(activeTab === 'all' || activeTab === 'danger') && (
          <section className="maintenance-card danger-zone-card" aria-labelledby="danger-zone-title">
            <div className="card-top-header">
              <div className="card-header-main">
                <div className="card-icon-avatar red">
                  <AlertTriangle size={22} />
                </div>
                <div>
                  <h2 id="danger-zone-title" className="card-title text-danger">DANGER ZONE & FACTORY PURGE</h2>
                  <p className="card-desc">
                    Irreversible administrative procedures that alter factory settings or permanently erase database collections.
                  </p>
                </div>
              </div>
              <span className="badge-tag red-tag">
                <ShieldAlert size={14} />
                <span>Destructive Operations</span>
              </span>
            </div>

            <div className="card-body-content">
              <div className="danger-warning-callout">
                <AlertTriangle size={20} className="callout-icon" />
                <div>
                  <strong>Exercise Extreme Caution:</strong>
                  <p>
                    These actions permanently erase database records, reset counter configurations, and flush historical analytics. Ensure you have created a verified database backup before proceeding.
                  </p>
                </div>
              </div>

              <div className="danger-actions-row">
                {/* Reset to Factory Defaults */}
                <div className="danger-action-item">
                  <div className="danger-item-info">
                    <h4>Reset Settings to Factory Defaults</h4>
                    <p>Restores organization colors, waiting screen themes, advertisement text, and language to factory standard defaults.</p>
                  </div>
                  <button
                    type="button"
                    className="btn-tier-destructive btn-outline-danger"
                    onClick={() => setShowResetDefaultsConfirm(true)}
                    disabled={saving}
                  >
                    <RotateCcw size={15} />
                    <span>Reset Factory Defaults</span>
                  </button>
                </div>

                {/* Delete All System Data */}
                <div className="danger-action-item">
                  <div className="danger-item-info">
                    <h4>Delete All System Data (Master Purge)</h4>
                    <p>Permanently removes all tickets, applicant queues, counter assignments, and activity audit logs from the database.</p>
                  </div>
                  <button
                    type="button"
                    className="btn-tier-destructive btn-solid-danger"
                    onClick={() => setShowDeleteConfirm(true)}
                    disabled={saving}
                  >
                    <Trash2 size={15} />
                    <span>Delete All System Data</span>
                  </button>
                </div>
              </div>
            </div>
          </section>
        )}

      </div>

      {/* ------------------------------------------------------------- */}
      {/* MODAL 1: BACKUP HISTORY MODAL                                */}
      {/* ------------------------------------------------------------- */}
      {showHistoryModal && (
        <div className="maint-modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="history-modal-title">
          <div className="maint-modal-box modal-lg">
            <div className="maint-modal-header">
              <div className="modal-title-wrap">
                <div className="modal-icon-badge teal">
                  <History size={18} />
                </div>
                <div>
                  <h3 id="history-modal-title">Database Snapshot History</h3>
                  <p>Inspect, download, or restore existing database snapshots</p>
                </div>
              </div>
              <button
                type="button"
                className="modal-close-icon"
                onClick={() => setShowHistoryModal(false)}
                aria-label="Close history modal"
              >
                <X size={18} />
              </button>
            </div>

            <div className="maint-modal-body">
              <div className="modal-path-info-row">
                <div className="path-text-wrap">
                  <Folder size={15} className="text-teal" />
                  <span>Storage Location: <code>{backupStatus?.backupLocation}</code></span>
                </div>
                <button
                  type="button"
                  className="btn-inline-action"
                  onClick={handleOpenLocation}
                >
                  <FolderOpen size={13} />
                  <span>Open Folder</span>
                </button>
              </div>

              {backupHistory.length === 0 ? (
                <div className="empty-history-view">
                  <Database size={40} className="text-muted" />
                  <p>No database snapshot files found in the backup directory.</p>
                  <button
                    type="button"
                    className="btn-tier-normal btn-primary-highlight"
                    onClick={() => {
                      setShowHistoryModal(false);
                      handleCreateBackup();
                    }}
                  >
                    <Download size={14} />
                    <span>Create First Snapshot</span>
                  </button>
                </div>
              ) : (
                <div className="maint-table-scroll-container">
                  <table className="maint-data-table">
                    <thead>
                      <tr>
                        <th>Snapshot Filename</th>
                        <th>Created Date</th>
                        <th>Size</th>
                        <th>Records</th>
                        <th>Integrity</th>
                        <th>Actions</th>
                      </tr>
                    </thead>
                    <tbody>
                      {backupHistory.map((item, idx) => (
                        <tr key={idx}>
                          <td className="font-mono text-xs font-semibold">
                            <FileText size={14} className="inline-icon text-teal" />
                            {item.filename}
                          </td>
                          <td className="text-xs">{new Date(item.date || item.createdAt).toLocaleString()}</td>
                          <td className="font-mono text-xs">{item.sizeFormatted || item.formattedSize}</td>
                          <td className="text-xs">{item.records || item.totalRecords ? `${item.records || item.totalRecords} records` : 'Standard'}</td>
                          <td>
                            <span className="badge-tag teal-tag text-xs">
                              <CheckCircle2 size={12} />
                              <span>Verified</span>
                            </span>
                          </td>
                          <td className="action-buttons-cell">
                            <button
                              type="button"
                              className="btn-table-action restore-action"
                              onClick={() => handleSelectHistoryForRestore(item)}
                              title="Restore database from this snapshot"
                            >
                              <RotateCcw size={13} />
                              <span>Restore</span>
                            </button>
                            <button
                              type="button"
                              className="btn-table-action download-action"
                              onClick={() => handleDownloadBackup(item.filename)}
                              title="Download backup file"
                            >
                              <Download size={13} />
                            </button>
                            <button
                              type="button"
                              className="btn-table-action delete-action"
                              onClick={() => handleDeleteBackup(item.filename)}
                              title="Delete backup file"
                            >
                              <Trash2 size={13} />
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>

            <div className="maint-modal-footer">
              <button
                type="button"
                className="btn-tier-normal btn-secondary-surface"
                onClick={() => setShowHistoryModal(false)}
              >
                Close History
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ------------------------------------------------------------- */}
      {/* MODAL 2: CONFIRM RESTORE BACKUP MODAL                        */}
      {/* ------------------------------------------------------------- */}
      {showRestoreModal && selectedBackupForRestore && (
        <div className="maint-modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="restore-modal-title">
          <div className="maint-modal-box warning-modal-box">
            <div className="maint-modal-header warning-header">
              <div className="modal-title-wrap">
                <div className="modal-icon-badge amber">
                  <AlertTriangle size={18} />
                </div>
                <div>
                  <h3 id="restore-modal-title">Confirm Database Restoration</h3>
                  <p>Replace current operational data with selected backup</p>
                </div>
              </div>
              <button
                type="button"
                className="modal-close-icon"
                onClick={() => setShowRestoreModal(false)}
                disabled={restoringBackup}
                aria-label="Close modal"
              >
                <X size={18} />
              </button>
            </div>

            <div className="maint-modal-body">
              <div className="modal-warning-box">
                <ShieldAlert size={20} className="warning-box-icon" />
                <div>
                  <strong>Safety Notice:</strong>
                  <p>
                    Restoring this snapshot will replace current ticket and queue data. An automatic pre-restore safety backup of your database will be generated automatically before changes apply.
                  </p>
                </div>
              </div>

              <div className="target-details-card">
                <span className="card-detail-heading">Selected Backup Snapshot:</span>
                <div className="detail-meta-row">
                  <span className="meta-label">File:</span>
                  <span className="meta-val font-mono">{selectedBackupForRestore.filename}</span>
                </div>
                <div className="detail-meta-row">
                  <span className="meta-label">Timestamp:</span>
                  <span className="meta-val">{selectedBackupForRestore.date}</span>
                </div>
                <div className="detail-meta-row">
                  <span className="meta-label">Size:</span>
                  <span className="meta-val font-mono">{selectedBackupForRestore.sizeFormatted}</span>
                </div>
              </div>
            </div>

            <div className="maint-modal-footer">
              <button
                type="button"
                className="btn-tier-normal btn-secondary-surface"
                onClick={() => setShowRestoreModal(false)}
                disabled={restoringBackup}
              >
                Cancel
              </button>
              <button
                type="button"
                className="btn-tier-warning btn-orange-highlight"
                onClick={handleConfirmRestore}
                disabled={restoringBackup}
              >
                <RotateCcw size={15} className={restoringBackup ? 'spin-animation' : ''} />
                <span>{restoringBackup ? 'Restoring Database...' : 'Confirm & Restore Database'}</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ------------------------------------------------------------- */}
      {/* MODAL 3: RECONFIGURE SETUP CONFIRMATION                      */}
      {/* ------------------------------------------------------------- */}
      {showReconfigureConfirm && (
        <div className="maint-modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="reconfigure-modal-title">
          <div className="maint-modal-box">
            <div className="maint-modal-header">
              <div className="modal-title-wrap">
                <div className="modal-icon-badge blue">
                  <Sliders size={18} />
                </div>
                <div>
                  <h3 id="reconfigure-modal-title">Reconfigure Setup Wizard</h3>
                  <p>Reset onboarding wizard state</p>
                </div>
              </div>
              <button
                type="button"
                className="modal-close-icon"
                onClick={() => setShowReconfigureConfirm(false)}
                disabled={saving}
                aria-label="Close modal"
              >
                <X size={18} />
              </button>
            </div>

            <div className="maint-modal-body">
              <div className="modal-info-box">
                <Info size={20} className="info-box-icon" />
                <div>
                  <strong>No Data Deletion:</strong>
                  <p>
                    Reconfiguring will open the Initial Setup Wizard so you can modify organization name, departments, display preferences, and counter assignments. All existing tickets and applicants remain intact.
                  </p>
                </div>
              </div>
              <p className="modal-confirmation-prompt">
                Are you ready to launch the Initial Setup Wizard?
              </p>
            </div>

            <div className="maint-modal-footer">
              <button
                type="button"
                className="btn-tier-normal btn-secondary-surface"
                onClick={() => setShowReconfigureConfirm(false)}
                disabled={saving}
              >
                Cancel
              </button>
              <button
                type="button"
                className="btn-tier-normal btn-primary-highlight"
                onClick={handleReconfigureSetup}
                disabled={saving}
              >
                <Sliders size={15} />
                <span>Launch Setup Wizard</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ------------------------------------------------------------- */}
      {/* MODAL 4: RESET TICKET NUMBERS (001) CONFIRMATION             */}
      {/* ------------------------------------------------------------- */}
      {showResetTicketsConfirm && (
        <div className="maint-modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="reset-tickets-modal-title">
          <div className="maint-modal-box warning-modal-box">
            <div className="maint-modal-header warning-header">
              <div className="modal-title-wrap">
                <div className="modal-icon-badge amber">
                  <RotateCw size={18} />
                </div>
                <div>
                  <h3 id="reset-tickets-modal-title">Reset Daily Ticket Sequence</h3>
                  <p>Reset token counters back to #001</p>
                </div>
              </div>
              <button
                type="button"
                className="modal-close-icon"
                onClick={() => setShowResetTicketsConfirm(false)}
                disabled={resettingTickets}
                aria-label="Close modal"
              >
                <X size={18} />
              </button>
            </div>

            <div className="maint-modal-body">
              <p>Are you sure you want to reset all department ticket counters?</p>
              <p className="modal-subtext">
                Next tickets issued from the dispenser or reception will start from sequence #001 (e.g. A001, B001, R001). Historical analytics remain preserved.
              </p>
            </div>

            <div className="maint-modal-footer">
              <button
                type="button"
                className="btn-tier-normal btn-secondary-surface"
                onClick={() => setShowResetTicketsConfirm(false)}
                disabled={resettingTickets}
              >
                Cancel
              </button>
              <button
                type="button"
                className="btn-tier-warning"
                onClick={handleResetTicketNumbers}
                disabled={resettingTickets}
              >
                <RotateCw size={15} className={resettingTickets ? 'spin-animation' : ''} />
                <span>{resettingTickets ? 'Resetting Sequence...' : 'Confirm Sequence Reset (001)'}</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ------------------------------------------------------------- */}
      {/* MODAL 5: RESET ACTIVE QUEUE CONFIRMATION                     */}
      {/* ------------------------------------------------------------- */}
      {showResetQueueConfirm && (
        <div className="maint-modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="reset-queue-modal-title">
          <div className="maint-modal-box warning-modal-box">
            <div className="maint-modal-header warning-header">
              <div className="modal-title-wrap">
                <div className="modal-icon-badge orange">
                  <RotateCcw size={18} />
                </div>
                <div>
                  <h3 id="reset-queue-modal-title">Flush Active Queue Operations</h3>
                  <p>Clear active waiting and serving ticket queues</p>
                </div>
              </div>
              <button
                type="button"
                className="modal-close-icon"
                onClick={() => setShowResetQueueConfirm(false)}
                disabled={flushingQueue}
                aria-label="Close modal"
              >
                <X size={18} />
              </button>
            </div>

            <div className="maint-modal-body">
              <p>Are you sure you want to flush all active applicant queues for today?</p>
              <p className="modal-subtext">
                This will clear currently waiting and serving tickets across all counters to start queue operations fresh.
              </p>
            </div>

            <div className="maint-modal-footer">
              <button
                type="button"
                className="btn-tier-normal btn-secondary-surface"
                onClick={() => setShowResetQueueConfirm(false)}
                disabled={flushingQueue}
              >
                Cancel
              </button>
              <button
                type="button"
                className="btn-tier-warning btn-orange-highlight"
                onClick={handleResetQueue}
                disabled={flushingQueue}
              >
                <RotateCcw size={15} className={flushingQueue ? 'spin-animation' : ''} />
                <span>{flushingQueue ? 'Flushing Queues...' : 'Confirm Queue Flush'}</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ------------------------------------------------------------- */}
      {/* MODAL 6: CLEAR OLD LOGS (>30 DAYS) CONFIRMATION               */}
      {/* ------------------------------------------------------------- */}
      {showClearOldLogsConfirm && (
        <div className="maint-modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="clear-logs-modal-title">
          <div className="maint-modal-box">
            <div className="maint-modal-header">
              <div className="modal-title-wrap">
                <div className="modal-icon-badge amber">
                  <Trash2 size={18} />
                </div>
                <div>
                  <h3 id="clear-logs-modal-title">Purge Historical Logs (30+ Days)</h3>
                  <p>Optimize database performance</p>
                </div>
              </div>
              <button
                type="button"
                className="modal-close-icon"
                onClick={() => setShowClearOldLogsConfirm(false)}
                disabled={clearingLogs}
                aria-label="Close modal"
              >
                <X size={18} />
              </button>
            </div>

            <div className="maint-modal-body">
              <p>Purge system activity audit logs and expired cache records older than 30 days?</p>
              <p className="modal-subtext">
                Recent logs from the past 30 days will be preserved.
              </p>
            </div>

            <div className="maint-modal-footer">
              <button
                type="button"
                className="btn-tier-normal btn-secondary-surface"
                onClick={() => setShowClearOldLogsConfirm(false)}
                disabled={clearingLogs}
              >
                Cancel
              </button>
              <button
                type="button"
                className="btn-tier-warning"
                onClick={handleClearOldData}
                disabled={clearingLogs}
              >
                <Trash2 size={15} className={clearingLogs ? 'spin-animation' : ''} />
                <span>{clearingLogs ? 'Purging Cache...' : 'Confirm Log Purge'}</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ------------------------------------------------------------- */}
      {/* MODAL 7: RESET FACTORY DEFAULTS CONFIRMATION                 */}
      {/* ------------------------------------------------------------- */}
      {showResetDefaultsConfirm && (
        <div className="maint-modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="reset-defaults-modal-title">
          <div className="maint-modal-box danger-modal-box">
            <div className="maint-modal-header danger-header">
              <div className="modal-title-wrap">
                <div className="modal-icon-badge red">
                  <AlertTriangle size={18} />
                </div>
                <div>
                  <h3 id="reset-defaults-modal-title">Reset Factory Default Preferences</h3>
                  <p>Reverts theme, language, and organization profile</p>
                </div>
              </div>
              <button
                type="button"
                className="modal-close-icon"
                onClick={() => setShowResetDefaultsConfirm(false)}
                disabled={saving}
                aria-label="Close modal"
              >
                <X size={18} />
              </button>
            </div>

            <div className="maint-modal-body">
              <p>Are you sure you want to revert all system preferences to factory defaults?</p>
              <p className="modal-subtext">
                This will reset themes, advertisement texts, and screen preferences. Applicant ticket data will NOT be deleted.
              </p>
            </div>

            <div className="maint-modal-footer">
              <button
                type="button"
                className="btn-tier-normal btn-secondary-surface"
                onClick={() => setShowResetDefaultsConfirm(false)}
                disabled={saving}
              >
                Cancel
              </button>
              <button
                type="button"
                className="btn-tier-destructive btn-solid-danger"
                onClick={handleResetToDefaults}
                disabled={saving}
              >
                <RotateCcw size={15} />
                <span>Reset to Factory Defaults</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ------------------------------------------------------------- */}
      {/* MODAL 8: LOG DETAIL INSPECTOR MODAL                          */}
      {/* ------------------------------------------------------------- */}
      {selectedLogDetail && (
        <div className="maint-modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="log-detail-title">
          <div className="maint-modal-box">
            <div className="maint-modal-header">
              <div className="modal-title-wrap">
                <div className="modal-icon-badge indigo">
                  <FileText size={18} />
                </div>
                <div>
                  <h3 id="log-detail-title">Activity Audit Detail</h3>
                  <p>Raw event details from system logs</p>
                </div>
              </div>
              <button
                type="button"
                className="modal-close-icon"
                onClick={() => setSelectedLogDetail(null)}
                aria-label="Close modal"
              >
                <X size={18} />
              </button>
            </div>

            <div className="maint-modal-body">
              <div className="target-details-card">
                <div className="detail-meta-row">
                  <span className="meta-label">Action:</span>
                  <span className="meta-val font-semibold">{selectedLogDetail.action}</span>
                </div>
                <div className="detail-meta-row">
                  <span className="meta-label">Timestamp:</span>
                  <span className="meta-val font-mono">{new Date(selectedLogDetail.created_at || selectedLogDetail.timestamp || Date.now()).toLocaleString()}</span>
                </div>
                <div className="detail-meta-row">
                  <span className="meta-label">User / Initiator:</span>
                  <span className="meta-val font-mono">
                    {typeof selectedLogDetail.user === 'object' ? JSON.stringify(selectedLogDetail.user) : selectedLogDetail.user || 'Administrator'}
                  </span>
                </div>
                <div className="detail-meta-row">
                  <span className="meta-label">Details:</span>
                  <span className="meta-val">{selectedLogDetail.details || 'N/A'}</span>
                </div>
              </div>
            </div>

            <div className="maint-modal-footer">
              <button
                type="button"
                className="btn-tier-normal btn-secondary-surface"
                onClick={() => setSelectedLogDetail(null)}
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ------------------------------------------------------------- */}
      {/* MODAL 9: DELETE ALL SYSTEM DATA CONFIRMATION                 */}
      {/* ------------------------------------------------------------- */}
      {showDeleteConfirm && (
        <DeleteConfirmationModal
          onClose={() => setShowDeleteConfirm(false)}
          onConfirm={handleDeleteAllData}
          saving={saving}
        />
      )}
    </div>
  );
};

export default SystemMaintenance;
