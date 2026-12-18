import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import {
  Building2,
  CheckCircle2,
  XCircle,
  Plus,
  Search,
  Filter,
  RotateCcw,
  Edit2,
  Trash2,
  Play,
  Pause,
  Square,
  Clock,
  Users,
  UserCheck,
  Activity,
  AlertTriangle,
  AlertCircle,
  X,
  Eye,
  EyeOff,
  Palette,
  Check,
  ChevronDown,
  Monitor,
  RefreshCw,
  Hash,
  Sparkles
} from 'lucide-react';
import { adminService } from '../services/adminService';
import DepartmentServicesPanel from './feedback/DepartmentServicesPanel';
import { useSocket } from '../context/SocketContext';
import '../styles/DepartmentManagement.css';

const PRESET_COLORS = [
  { name: 'Clinical Blue', hex: '#0284c7' },
  { name: 'Teal Green', hex: '#0d9488' },
  { name: 'Royal Purple', hex: '#7c3aed' },
  { name: 'Rose Red', hex: '#e11d48' },
  { name: 'Amber Gold', hex: '#d97706' },
  { name: 'Cobalt Blue', hex: '#2563eb' },
  { name: 'Emerald', hex: '#059669' },
  { name: 'Slate Navy', hex: '#334155' }
];

const WAIT_TIME_PRESETS = [5, 10, 15, 20, 30, 45];

const DepartmentManagement = () => {
  const socket = useSocket();

  const [departments, setDepartments] = useState([]);
  const [loading, setLoading] = useState(true);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [searchTerm, setSearchTerm] = useState('');
  const [statusFilter, setStatusFilter] = useState('all'); // 'all' | 'active' | 'inactive'
  const [queueStatusFilter, setQueueStatusFilter] = useState('all'); // 'all' | 'active' | 'paused' | 'ended'
  const [toast, setToast] = useState(null);

  // Add / Edit Modal state
  const [showModal, setShowModal] = useState(false);
  const [editingDept, setEditingDept] = useState(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const isSubmittingRef = useRef(false);

  // Delete Confirmation Modal State
  const [deptToDelete, setDeptToDelete] = useState(null);
  const [isDeleting, setIsDeleting] = useState(false);

  const [formData, setFormData] = useState({
    name: '',
    code: '',
    prefix: '',
    estimatedWaitTime: 15,
    active: true,
    displaySettings: {
      backgroundColor: '#0284c7',
      textColor: '#ffffff',
      showInDispenser: true
    }
  });

  const showToast = useCallback((message, type = 'success') => {
    setToast({ message, type });
    const timer = setTimeout(() => setToast(null), 4000);
    return () => clearTimeout(timer);
  }, []);

  const loadDepartments = useCallback(async (isManual = false) => {
    try {
      if (isManual) setIsRefreshing(true);
      else setLoading(true);
      const data = await adminService.getAllDepartments();
      setDepartments(Array.isArray(data) ? data : []);
    } catch (err) {
      console.error('Failed to load departments:', err);
      showToast('Failed to load departments from database', 'error');
    } finally {
      setLoading(false);
      if (isManual) {
        setTimeout(() => setIsRefreshing(false), 300);
      }
    }
  }, [showToast]);

  useEffect(() => {
    loadDepartments();

    if (!socket) return;

    const handleUpdate = () => loadDepartments();

    socket.on('connect', handleUpdate);
    socket.on('reconnect', handleUpdate);
    socket.on('department-created', handleUpdate);
    socket.on('department-updated', handleUpdate);
    socket.on('department-deleted', handleUpdate);
    socket.on('departments-updated', handleUpdate);
    socket.on('ticket-generated', handleUpdate);
    socket.on('new-ticket', handleUpdate);
    socket.on('ticket-called', handleUpdate);
    socket.on('ticket-completed', handleUpdate);
    socket.on('queue-count-updated', handleUpdate);

    return () => {
      socket.off('connect', handleUpdate);
      socket.off('reconnect', handleUpdate);
      socket.off('department-created', handleUpdate);
      socket.off('department-updated', handleUpdate);
      socket.off('department-deleted', handleUpdate);
      socket.off('departments-updated', handleUpdate);
      socket.off('ticket-generated', handleUpdate);
      socket.off('new-ticket', handleUpdate);
      socket.off('ticket-called', handleUpdate);
      socket.off('ticket-completed', handleUpdate);
      socket.off('queue-count-updated', handleUpdate);
    };
  }, [socket, loadDepartments]);

  // Lock background scrolling and handle Escape key to close modals
  useEffect(() => {
    if (showModal || deptToDelete) {
      const originalBodyOverflow = document.body.style.overflow;
      const contentArea = document.querySelector('.admin-content-area');
      const originalContentOverflow = contentArea ? contentArea.style.overflow : '';

      document.body.style.overflow = 'hidden';
      if (contentArea) contentArea.style.overflow = 'hidden';

      const handleKeyDown = (e) => {
        if (e.key === 'Escape') {
          if (showModal) setShowModal(false);
          if (deptToDelete) setDeptToDelete(null);
        }
      };

      window.addEventListener('keydown', handleKeyDown);

      return () => {
        document.body.style.overflow = originalBodyOverflow;
        if (contentArea) contentArea.style.overflow = originalContentOverflow;
        window.removeEventListener('keydown', handleKeyDown);
      };
    }
  }, [showModal, deptToDelete]);

  const handleOpenAddModal = () => {
    setEditingDept(null);
    setFormData({
      name: '',
      code: '',
      prefix: '',
      estimatedWaitTime: 15,
      active: true,
      displaySettings: {
        backgroundColor: '#0284c7',
        textColor: '#ffffff',
        showInDispenser: true
      }
    });
    setShowModal(true);
  };

  const handleOpenEditModal = (dept) => {
    setEditingDept(dept);
    setFormData({
      name: dept.name || '',
      code: dept.code || '',
      prefix: dept.prefix || '',
      estimatedWaitTime: dept.estimatedWaitTime || 15,
      active: dept.active !== false,
      displaySettings: {
        backgroundColor: dept.displaySettings?.backgroundColor || '#0284c7',
        textColor: dept.displaySettings?.textColor || '#ffffff',
        showInDispenser: dept.displaySettings?.showInDispenser !== false
      }
    });
    setShowModal(true);
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (isSubmittingRef.current || isSubmitting) return;

    const trimmedName = (formData.name || '').trim();
    const trimmedCode = (formData.code || '').trim().toUpperCase();
    const trimmedPrefix = (formData.prefix || '').trim().toUpperCase();

    if (!trimmedName || !trimmedCode || !trimmedPrefix) {
      showToast('Department Name, Code, and Prefix are required and cannot be blank', 'error');
      return;
    }

    if (!/^[A-Z0-9]{1,4}$/.test(trimmedPrefix)) {
      showToast('Ticket Prefix must be 1 to 4 alphanumeric characters (e.g. C, OPD, R1)', 'error');
      return;
    }

    if (!/^[A-Z0-9_-]{2,10}$/.test(trimmedCode)) {
      showToast('Department Code must be 2 to 10 alphanumeric characters', 'error');
      return;
    }

    // Client-side uniqueness check against existing departments
    const currentId = editingDept ? (editingDept._id || editingDept.id) : null;
    const dupName = departments.find(d => (d._id || d.id) !== currentId && d.name?.trim().toLowerCase() === trimmedName.toLowerCase());
    if (dupName) {
      showToast(`Department name "${trimmedName}" already exists`, 'error');
      return;
    }

    const dupCode = departments.find(d => (d._id || d.id) !== currentId && d.code?.trim().toUpperCase() === trimmedCode);
    if (dupCode) {
      showToast(`Department code "${trimmedCode}" already exists`, 'error');
      return;
    }

    const dupPrefix = departments.find(d => (d._id || d.id) !== currentId && d.prefix?.trim().toUpperCase() === trimmedPrefix);
    if (dupPrefix) {
      showToast(`Ticket prefix "${trimmedPrefix}" is already in use by department "${dupPrefix.name}"`, 'error');
      return;
    }

    // Synchronously guard against rapid clicks in the exact same event tick
    isSubmittingRef.current = true;
    setIsSubmitting(true);

    const payload = {
      ...formData,
      name: trimmedName,
      code: trimmedCode,
      prefix: trimmedPrefix,
      estimatedWaitTime: Math.max(1, Math.min(240, parseInt(formData.estimatedWaitTime) || 15))
    };

    try {
      if (editingDept) {
        await adminService.updateDepartment(currentId, payload);
        showToast(`Department "${trimmedName}" updated successfully!`, 'success');
      } else {
        await adminService.createDepartment(payload);
        showToast(`Department "${trimmedName}" created successfully!`, 'success');
      }
      setShowModal(false);
      loadDepartments();
    } catch (err) {
      console.error('Error saving department:', err);
      const errorMsg = err.response?.data?.error || err.response?.data?.details || err.message || 'Error saving department';
      showToast(errorMsg, 'error');
    } finally {
      isSubmittingRef.current = false;
      setIsSubmitting(false);
    }
  };

  const handleToggleActive = async (dept) => {
    try {
      const deptId = dept._id || dept.id;
      await adminService.toggleDepartmentActive(deptId);
      showToast(`Department "${dept.name}" ${dept.active ? 'deactivated' : 'activated'}`, 'success');
      loadDepartments();
    } catch (err) {
      showToast('Failed to toggle department status: ' + err.message, 'error');
    }
  };

  const handleStartQueue = async (dept) => {
    try {
      const deptId = dept._id || dept.id;
      await adminService.startQueue(deptId);
      showToast(`Queue reopened for ${dept.name}. Ticket issuance resumed without altering numbering or existing ticket states.`, 'success');
      loadDepartments();
    } catch (err) {
      showToast('Error starting queue: ' + err.message, 'error');
    }
  };

  const handlePauseQueue = async (dept) => {
    try {
      const deptId = dept._id || dept.id;
      await adminService.pauseQueue(deptId);
      showToast(`Queue paused for ${dept.name}`, 'warning');
      loadDepartments();
    } catch (err) {
      showToast('Error pausing queue: ' + err.message, 'error');
    }
  };

  const handleResumeQueue = async (dept) => {
    try {
      const deptId = dept._id || dept.id;
      await adminService.resumeQueue(deptId);
      showToast(`Queue resumed for ${dept.name}`, 'success');
      loadDepartments();
    } catch (err) {
      showToast('Error resuming queue: ' + err.message, 'error');
    }
  };

  const handleEndQueue = async (dept) => {
    if (window.confirm(`Are you sure you want to end queue issuance for "${dept.name}"? This stops issuing new tickets for the day while preserving existing waiting, serving, and held tickets.`)) {
      try {
        const deptId = dept._id || dept.id;
        await adminService.endQueue(deptId);
        showToast(`Queue issuance ended for ${dept.name}. Existing tickets remain in queue.`, 'info');
        loadDepartments();
      } catch (err) {
        showToast('Error ending queue: ' + err.message, 'error');
      }
    }
  };

  const confirmDeleteDepartment = async () => {
    if (!deptToDelete || isDeleting) return;
    try {
      setIsDeleting(true);
      const deptId = deptToDelete._id || deptToDelete.id;
      await adminService.deleteDepartment(deptId);
      showToast(`Department "${deptToDelete.name}" deleted successfully`, 'success');
      setDeptToDelete(null);
      loadDepartments();
    } catch (err) {
      console.error('Error deleting department:', err);
      const errorMsg = err.response?.data?.error || err.response?.data?.details || err.message || 'Error deleting department';
      showToast(errorMsg, 'error');
    } finally {
      setIsDeleting(false);
    }
  };

  // Filtered department list with memoization
  const filteredDepartments = useMemo(() => {
    return departments.filter(d => {
      const s = searchTerm.toLowerCase();
      const matchesSearch = !s ||
        (d.name && d.name.toLowerCase().includes(s)) ||
        (d.code && d.code.toLowerCase().includes(s)) ||
        (d.prefix && d.prefix.toLowerCase().includes(s));

      if (!matchesSearch) return false;

      // Status filter
      if (statusFilter === 'active' && d.active === false) return false;
      if (statusFilter === 'inactive' && d.active !== false) return false;

      // Queue status filter
      if (queueStatusFilter !== 'all') {
        const qState = (d.queueStatus || (d.active !== false ? 'active' : 'ended')).toLowerCase();
        if (qState !== queueStatusFilter) return false;
      }

      return true;
    });
  }, [departments, searchTerm, statusFilter, queueStatusFilter]);

  // Aggregate KPI metrics (preserving exact calculations and reporting periods)
  const totalDepts = departments.length;
  const activeDepts = departments.filter(d => d.active !== false).length;
  const totalWaitingAll = departments.reduce((sum, d) => sum + (d.waitingCount || 0), 0);
  const totalServingAll = departments.reduce((sum, d) => sum + (d.servingCount || 0), 0);
  const totalServedTodayAll = departments.reduce((sum, d) => sum + (d.servedToday || d.completedCount || 0), 0);

  return (
    <div className="dept-mgmt-wrapper">
      {/* Toast Feedback */}
      {toast && (
        <div className={`dept-toast toast-${toast.type}`} role="alert">
          <div className="toast-icon-wrap">
            {toast.type === 'error' ? (
              <AlertCircle size={16} />
            ) : toast.type === 'warning' ? (
              <AlertTriangle size={16} />
            ) : (
              <CheckCircle2 size={16} />
            )}
          </div>
          <span className="toast-message-text">{toast.message}</span>
          <button
            className="toast-close-btn"
            onClick={() => setToast(null)}
            aria-label="Dismiss notification"
          >
            <X size={14} />
          </button>
        </div>
      )}

      {/* 1. Page Header (Left-aligned heading and concise subtitle) */}
      <div className="dept-page-header">
        <div className="dept-header-text">
          <h1 className="dept-page-heading">Departments</h1>
        </div>
      </div>

      {/* 2. Compact KPI Metrics Row (4 Columns matching approved Dashboard) */}
      <div className="dept-kpi-grid-4">
        {/* Total Departments */}
        <div className="dept-kpi-card">
          <div className="kpi-icon-box icon-blue">
            <Building2 size={18} />
          </div>
          <div className="kpi-info-stack">
            <span className="kpi-label">Total Departments</span>
            <span className="kpi-value-huge">{totalDepts}</span>
            <span className="kpi-secondary-note">Clinical units in system</span>
          </div>
        </div>

        {/* Active Departments */}
        <div className="dept-kpi-card">
          <div className="kpi-icon-box icon-emerald">
            <CheckCircle2 size={18} />
          </div>
          <div className="kpi-info-stack">
            <span className="kpi-label">Active Departments</span>
            <span className="kpi-value-huge">{activeDepts}</span>
            <span className="kpi-secondary-note">{activeDepts} of {totalDepts} enabled</span>
          </div>
        </div>

        {/* Waiting Tickets */}
        <div className="dept-kpi-card">
          <div className="kpi-icon-box icon-amber">
            <Users size={18} />
          </div>
          <div className="kpi-info-stack">
            <span className="kpi-label">Waiting Tickets</span>
            <span className="kpi-value-huge">{totalWaitingAll}</span>
            <span className="kpi-secondary-note">Tickets waiting in queue.</span>
          </div>
        </div>

        {/* Completed Today */}
        <div className="dept-kpi-card">
          <div className="kpi-icon-box icon-purple">
            <UserCheck size={18} />
          </div>
          <div className="kpi-info-stack">
            <span className="kpi-label">Completed Today</span>
            <span className="kpi-value-huge">{totalServedTodayAll}</span>
            <span className="kpi-secondary-note">Tickets completed today.</span>
          </div>
        </div>
      </div>

      {/* 3. Responsive Toolbar (Aligned search, filters, refresh & Add Department) */}
      <div className="dept-toolbar-card">
        <div className="dept-toolbar-left">
          {/* Search Input */}
          <div className="dept-search-box">
            <Search size={16} className="search-icon" aria-hidden="true" />
            <input
              type="text"
              className="dept-search-input"
              placeholder="Search departments by name, code, prefix..."
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              aria-label="Search departments"
            />
            {searchTerm && (
              <button
                type="button"
                className="clear-search-btn"
                onClick={() => setSearchTerm('')}
                title="Clear search query"
                aria-label="Clear search"
              >
                <X size={14} />
              </button>
            )}
          </div>

          {/* Status Filter */}
          <div className="dept-filter-select-wrap">
            <Filter size={14} className="filter-leading-icon" aria-hidden="true" />
            <select
              className="dept-filter-select"
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value)}
              aria-label="Filter by department enabled status"
            >
              <option value="all">All Statuses ({totalDepts})</option>
              <option value="active">Active Only ({activeDepts})</option>
              <option value="inactive">Inactive Only ({totalDepts - activeDepts})</option>
            </select>
            <ChevronDown size={14} className="filter-chevron" aria-hidden="true" />
          </div>

          {/* Queue Status Filter */}
          <div className="dept-filter-select-wrap">
            <Activity size={14} className="filter-leading-icon" aria-hidden="true" />
            <select
              className="dept-filter-select"
              value={queueStatusFilter}
              onChange={(e) => setQueueStatusFilter(e.target.value)}
              aria-label="Filter by queue state"
            >
              <option value="all">All Queue States</option>
              <option value="active">Queue Active</option>
              <option value="paused">Queue Paused</option>
              <option value="ended">Queue Ended</option>
            </select>
            <ChevronDown size={14} className="filter-chevron" aria-hidden="true" />
          </div>

          {/* Refresh Button (At least 40x40px hit area) */}
          <button
            type="button"
            className="dept-btn-refresh"
            title="Refresh department list"
            aria-label="Refresh department list"
            onClick={() => loadDepartments(true)}
            disabled={loading || isRefreshing}
          >
            <RefreshCw size={16} className={isRefreshing ? 'spin-icon' : ''} />
          </button>
        </div>

        <div className="dept-toolbar-right">
          <button
            type="button"
            className="btn-create-dept"
            onClick={handleOpenAddModal}
            aria-label="Add new department"
          >
            <Plus size={16} />
            <span>Add Department</span>
          </button>
        </div>
      </div>

      {/* 4. Main Clean Full-Width Table Card */}
      <div className="dept-table-card">
        {loading ? (
          <div className="dept-loading-view">
            <div className="dept-spinner"></div>
            <div className="dept-loading-text">
              <strong>Loading Service Departments...</strong>
              <span>Fetching live department counts and queue status</span>
            </div>
          </div>
        ) : (
          <div className="dept-table-scroll">
            <table className="dept-data-table">
              <thead>
                <tr>
                  <th className="col-details">Department Details</th>
                  <th className="col-code">Code / Prefix</th>
                  <th className="cell-center col-wait">Est. Wait</th>
                  <th className="cell-center col-status">Dept Status</th>
                  <th className="cell-center col-queue">Queue State</th>
                  <th className="cell-center col-num">Waiting</th>
                  <th className="cell-center col-num">Serving</th>
                  <th className="cell-center col-num">Completed</th>
                  <th className="cell-center col-controls">Queue Controls</th>
                  <th className="cell-right col-actions">Actions</th>
                </tr>
              </thead>
              <tbody>
                {filteredDepartments.length > 0 ? (
                  filteredDepartments.map((dept) => {
                    const isActive = dept.active !== false;
                    const qState = (dept.queueStatus || (isActive ? 'active' : 'ended')).toLowerCase();
                    const bgCol = dept.displaySettings?.backgroundColor || '#0284c7';
                    const showInDispenser = dept.displaySettings?.showInDispenser !== false;

                    return (
                      <tr key={dept._id || dept.id} className={!isActive ? 'row-inactive' : ''}>
                        {/* 1. Department Details */}
                        <td className="dept-cell-identity col-details">
                          <div className="dept-color-box" style={{ backgroundColor: bgCol }}>
                            <Building2 size={16} color="#ffffff" />
                          </div>
                          <div className="dept-identity-meta">
                            <strong className="dept-name-heading">{dept.name}</strong>
                            <div className="dept-tag-row">
                              {showInDispenser ? (
                                <span className="kiosk-badge visible" title="Visible on ticket dispenser kiosks">
                                  <Eye size={11} /> Kiosk Visible
                                </span>
                              ) : (
                                <span className="kiosk-badge hidden" title="Hidden from applicant dispenser kiosks">
                                  <EyeOff size={11} /> Hidden in Kiosk
                                </span>
                              )}
                              {dept.activeCounters > 0 && (
                                <span className="counter-badge" title="Active Counters">
                                  <Monitor size={11} /> {dept.activeCounters} Counters
                                </span>
                              )}
                            </div>
                          </div>
                        </td>

                        {/* 2. Code & Prefix (Separately labelled) */}
                        <td className="col-code">
                          <div className="dept-code-prefix-stack">
                            <span className="dept-code-tag" title={`Department Code: ${dept.code}`}>
                              [{dept.code}]
                            </span>
                            <span className="dept-prefix-tag" title={`Ticket Prefix: ${dept.prefix}`}>
                              <Hash size={11} /> Prefix: {dept.prefix}
                            </span>
                          </div>
                        </td>

                        {/* 3. Est. Wait Time */}
                        <td className="cell-center col-wait">
                          <span className="dept-wait-text">
                            <Clock size={12} className="wait-icon" /> {dept.estimatedWaitTime || 15}m
                          </span>
                        </td>

                        {/* 4. Dept Status (Enabled / Disabled Toggle - 40x40 touch target) */}
                        <td className="cell-center col-status">
                          <button
                            type="button"
                            className={`dept-status-toggle-btn ${isActive ? 'status-enabled' : 'status-disabled'}`}
                            onClick={() => handleToggleActive(dept)}
                            title={isActive ? 'Department is enabled (click to disable)' : 'Department is disabled (click to enable)'}
                            aria-label={isActive ? `Disable ${dept.name}` : `Enable ${dept.name}`}
                          >
                            <span className="status-dot"></span>
                            <span>{isActive ? 'Enabled' : 'Disabled'}</span>
                          </button>
                        </td>

                        {/* 5. Queue State (Restrained status badge) */}
                        <td className="cell-center col-queue">
                          <span className={`dept-queue-badge q-${qState}`} title={`Queue is ${qState}`}>
                            <span className="queue-dot">●</span>
                            <span>{qState.charAt(0).toUpperCase() + qState.slice(1)}</span>
                          </span>
                        </td>

                        {/* 6. Live Waiting Applicants (Plain numeric value) */}
                        <td className="cell-center col-num">
                          <span className={`dept-plain-number ${dept.waitingCount > 0 ? 'number-accent' : ''}`}>
                            {dept.waitingCount || 0}
                          </span>
                        </td>

                        {/* 7. Currently Serving (Plain numeric value) */}
                        <td className="cell-center col-num">
                          <span className={`dept-plain-number ${dept.servingCount > 0 ? 'number-serving' : ''}`}>
                            {dept.servingCount || 0}
                          </span>
                        </td>

                        {/* 8. Completed Today (Plain numeric value) */}
                        <td className="cell-center col-num">
                          <span className="dept-plain-number">
                            {dept.servedToday || dept.completedCount || 0}
                          </span>
                        </td>

                        {/* 9. Queue Controls (Pause/Resume, Reset, End with 40x40px targets) */}
                        <td className="cell-center col-controls">
                          <div className="dept-queue-actions-group">
                            {qState === 'paused' ? (
                              <button
                                type="button"
                                className="dept-btn-control resume"
                                onClick={() => handleResumeQueue(dept)}
                                title="Resume Applicant Queue"
                                aria-label={`Resume queue for ${dept.name}`}
                              >
                                <Play size={14} />
                              </button>
                            ) : (
                              <button
                                type="button"
                                className="dept-btn-control pause"
                                onClick={() => handlePauseQueue(dept)}
                                title="Pause Applicant Queue"
                                aria-label={`Pause queue for ${dept.name}`}
                                disabled={qState === 'ended'}
                              >
                                <Pause size={14} />
                              </button>
                            )}

                            <button
                              type="button"
                              className="dept-btn-control reset"
                              onClick={() => handleStartQueue(dept)}
                              title="Reopen Queue Issuance (Resumes ticket issuance; preserves current numbering & existing queue)"
                              aria-label={`Reopen queue issuance for ${dept.name}`}
                            >
                              <RotateCcw size={14} />
                            </button>

                            <button
                              type="button"
                              className="dept-btn-control end"
                              onClick={() => handleEndQueue(dept)}
                              title="End Queue Issuance (Stops new ticket issuance; preserves existing queue)"
                              aria-label={`End queue issuance for ${dept.name}`}
                              disabled={qState === 'ended'}
                            >
                              <Square size={13} />
                            </button>
                          </div>
                        </td>

                        {/* 10. Row Actions (Edit, Delete with 40x40px targets) */}
                        <td className="cell-right col-actions">
                          <div className="dept-row-actions-group">
                            <button
                              type="button"
                              className="dept-btn-action edit"
                              title="Edit Department"
                              aria-label={`Edit ${dept.name}`}
                              onClick={() => handleOpenEditModal(dept)}
                            >
                              <Edit2 size={15} />
                            </button>
                            <button
                              type="button"
                              className="dept-btn-action delete"
                              title="Delete Department"
                              aria-label={`Delete ${dept.name}`}
                              onClick={() => setDeptToDelete(dept)}
                            >
                              <Trash2 size={15} />
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })
                ) : (
                  <tr>
                    <td colSpan="10">
                      <div className="dept-empty-box">
                        <div className="empty-icon-box">
                          <Building2 size={32} />
                        </div>
                        <h4 className="empty-title">No departments found</h4>
                        <p className="empty-desc">
                          {searchTerm || statusFilter !== 'all' || queueStatusFilter !== 'all'
                            ? 'No departments match your current filter criteria. Try clearing search or resetting filters.'
                            : 'No service departments configured. Click "Add Department" above to create your first department.'}
                        </p>
                        {(searchTerm || statusFilter !== 'all' || queueStatusFilter !== 'all') ? (
                          <button
                            type="button"
                            className="dept-btn-clear-filters"
                            onClick={() => {
                              setSearchTerm('');
                              setStatusFilter('all');
                              setQueueStatusFilter('all');
                            }}
                          >
                            Clear All Filters
                          </button>
                        ) : (
                          <button
                            type="button"
                            className="btn-create-dept"
                            onClick={handleOpenAddModal}
                          >
                            <Plus size={16} /> Add First Department
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Optional Department Services Catalog (for Feedback Targeting & Reporting) */}
      <DepartmentServicesPanel departments={departments} />

      {/* 5. Add / Edit Department Modal (Restyled without adding/changing fields) */}
      {showModal && (
        <div className="dept-modal-backdrop" onClick={() => setShowModal(false)}>
          <div className="dept-modal-card" onClick={(e) => e.stopPropagation()} role="dialog" aria-modal="true">
            {/* Modal Header */}
            <div className="dept-modal-header">
              <div className="modal-title-wrap">
                <div className="modal-title-badge" style={{ backgroundColor: formData.displaySettings.backgroundColor }}>
                  <Building2 size={18} color="#ffffff" />
                </div>
                <div className="modal-text-stack">
                  <h3 className="modal-heading">{editingDept ? 'Edit Clinical Department' : 'Create New Department'}</h3>
                  <span className="modal-subheading">
                    {editingDept ? `Updating configuration for ${editingDept.name}` : 'Configure routing code, prefix, wait time and display theme'}
                  </span>
                </div>
              </div>
              <button
                type="button"
                className="modal-close-btn"
                onClick={() => setShowModal(false)}
                aria-label="Close modal"
              >
                <X size={18} />
              </button>
            </div>

            {/* Modal Form Body */}
            <form onSubmit={handleSubmit}>
              <div className="dept-modal-body">
                <div className="dept-form-layout">
                  {/* Department Name */}
                  <div className="dept-field-group full-span">
                    <label className="dept-field-label required">Department Name</label>
                    <input
                      type="text"
                      className="dept-input-control"
                      placeholder="e.g. General OPD, Laboratory, Emergency, Pharmacy"
                      value={formData.name}
                      autoFocus
                      onChange={(e) => setFormData({ ...formData, name: e.target.value })}
                      required
                    />
                    <small className="dept-field-hint">Full clinical title displayed on waiting screens and ticket dispenser</small>
                  </div>

                  {/* Department Code */}
                  <div className="dept-field-group">
                    <label className="dept-field-label required">Department Code</label>
                    <input
                      type="text"
                      className="dept-input-control uppercase-mono"
                      placeholder="e.g. OPD, LAB, PHARM"
                      value={formData.code}
                      onChange={(e) => setFormData({ ...formData, code: e.target.value.toUpperCase().replace(/[^A-Z0-9_-]/g, '') })}
                      required
                    />
                    <small className="dept-field-hint">Unique system identifier for data routing and logs (2-10 characters)</small>
                  </div>

                  {/* Ticket Prefix */}
                  <div className="dept-field-group">
                    <label className="dept-field-label required">Ticket Prefix</label>
                    <div className="prefix-input-wrap">
                      <input
                        type="text"
                        className="dept-input-control uppercase-mono"
                        placeholder="e.g. A, L, P, E"
                        maxLength="4"
                        value={formData.prefix}
                        disabled={Boolean(editingDept && ((editingDept.waitingCount || 0) > 0 || (editingDept.servingCount || 0) > 0))}
                        title={editingDept && ((editingDept.waitingCount || 0) > 0 || (editingDept.servingCount || 0) > 0) ? "Prefix cannot be altered while active queue tickets exist" : ""}
                        onChange={(e) => setFormData({ ...formData, prefix: e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '') })}
                        required
                      />
                      <span className="prefix-preview-badge">
                        Ticket: {formData.prefix || 'X'}001
                      </span>
                    </div>
                    {editingDept && ((editingDept.waitingCount || 0) > 0 || (editingDept.servingCount || 0) > 0) ? (
                      <small className="dept-field-hint" style={{ color: '#d97706', fontWeight: 600 }}>
                        ⚠️ Prefix locked: Department has active tickets in queue ({editingDept.waitingCount || 0} waiting, {editingDept.servingCount || 0} serving).
                      </small>
                    ) : (
                      <small className="dept-field-hint">Prefix printed on queue tickets (1-4 letters/numbers).</small>
                    )}
                  </div>

                  {/* Estimated Wait Time */}
                  <div className="dept-field-group">
                    <label className="dept-field-label">Estimated Wait Time (Minutes)</label>
                    <div className="wait-input-wrap">
                      <input
                        type="number"
                        className="dept-input-control"
                        min="1"
                        max="240"
                        value={formData.estimatedWaitTime}
                        onChange={(e) => setFormData({ ...formData, estimatedWaitTime: parseInt(e.target.value) || 15 })}
                      />
                      <span className="wait-unit-tag">min</span>
                    </div>
                    <div className="preset-chips-row">
                      {WAIT_TIME_PRESETS.map((mins) => (
                        <button
                          key={mins}
                          type="button"
                          className={`preset-chip ${formData.estimatedWaitTime === mins ? 'selected' : ''}`}
                          onClick={() => setFormData({ ...formData, estimatedWaitTime: mins })}
                        >
                          {mins}m
                        </button>
                      ))}
                    </div>
                  </div>

                  {/* Display Theme Color */}
                  <div className="dept-field-group">
                    <label className="dept-field-label">Display Theme Color</label>
                    <div className="color-selection-box">
                      <div className="preset-colors-row">
                        {PRESET_COLORS.map((c) => (
                          <button
                            key={c.hex}
                            type="button"
                            className={`color-swatch ${formData.displaySettings.backgroundColor === c.hex ? 'active' : ''}`}
                            style={{ backgroundColor: c.hex }}
                            onClick={() => setFormData({
                              ...formData,
                              displaySettings: { ...formData.displaySettings, backgroundColor: c.hex }
                            })}
                            title={c.name}
                            aria-label={`Select ${c.name} color`}
                          >
                            {formData.displaySettings.backgroundColor === c.hex && <Check size={12} color="#ffffff" />}
                          </button>
                        ))}
                      </div>
                      <div className="custom-color-row">
                        <input
                          type="color"
                          className="custom-color-picker"
                          value={formData.displaySettings.backgroundColor}
                          onChange={(e) => setFormData({
                            ...formData,
                            displaySettings: { ...formData.displaySettings, backgroundColor: e.target.value }
                          })}
                          aria-label="Pick custom color"
                        />
                        <span className="color-hex-display">{formData.displaySettings.backgroundColor}</span>
                      </div>
                    </div>
                  </div>

                  {/* Dispenser Kiosk Visibility Switch */}
                  <div className="dept-field-group full-span">
                    <label className="kiosk-switch-label">
                      <input
                        type="checkbox"
                        checked={formData.displaySettings.showInDispenser}
                        onChange={(e) => setFormData({
                          ...formData,
                          displaySettings: { ...formData.displaySettings, showInDispenser: e.target.checked }
                        })}
                      />
                      <span className="kiosk-switch-toggle"></span>
                      <div className="switch-text-group">
                        <strong className="switch-title">Show department on self-service ticket dispenser kiosks</strong>
                        <span className="switch-desc">When enabled, applicants can tap this department on kiosks to issue tokens</span>
                      </div>
                    </label>
                  </div>
                </div>
              </div>

              {/* Modal Footer */}
              <div className="dept-modal-footer">
                <button
                  type="button"
                  className="dept-btn-cancel"
                  onClick={() => setShowModal(false)}
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="dept-btn-submit"
                  disabled={isSubmitting}
                >
                  {isSubmitting ? (
                    <><RefreshCw size={15} className="spin-icon" /> Saving...</>
                  ) : (
                    <><Check size={16} /> {editingDept ? 'Save Department Changes' : 'Create Department'}</>
                  )}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* 6. Delete Confirmation Modal */}
      {deptToDelete && (
        <div className="dept-modal-backdrop" onClick={() => setDeptToDelete(null)}>
          <div className="dept-modal-card delete-card" onClick={(e) => e.stopPropagation()} role="dialog" aria-modal="true">
            <div className="dept-modal-header delete-header">
              <div className="modal-title-wrap">
                <div className="delete-icon-badge">
                  <AlertTriangle size={20} />
                </div>
                <div className="modal-text-stack">
                  <h3 className="modal-heading">Delete Clinical Department?</h3>
                  <span className="modal-subheading">This action cannot be undone.</span>
                </div>
              </div>
              <button
                type="button"
                className="modal-close-btn"
                onClick={() => setDeptToDelete(null)}
                aria-label="Close dialog"
              >
                <X size={18} />
              </button>
            </div>

            <div className="dept-modal-body">
              <p className="delete-confirmation-msg">
                Are you sure you want to delete department <strong>"{deptToDelete.name}"</strong> (Code: <code>{deptToDelete.code}</code>)?
              </p>
              <div className="delete-impact-box">
                <ul className="delete-impact-list">
                  <li>Departments with historical ticket records cannot be deleted; deactivate them instead to preserve reporting history and audit logs.</li>
                  <li>All assigned counters, displays, and kiosk links must be removed before deletion.</li>
                  <li>If unused and unassigned, the department configuration will be permanently removed.</li>
                </ul>
              </div>

              {((deptToDelete.activeCounters || deptToDelete.counters?.length || 0) > 0 || (deptToDelete.waitingCount || 0) > 0 || (deptToDelete.servingCount || 0) > 0 || (deptToDelete.completedCount || deptToDelete.servedToday || 0) > 0) && (
                <div style={{ marginTop: 12, padding: '10px 12px', background: '#FEF2F2', border: '1px solid #FECACA', borderRadius: 8, color: '#991B1B', fontSize: 12.5, lineHeight: 1.4 }}>
                  <strong style={{ display: 'flex', alignItems: 'center', gap: 6, color: '#DC2626' }}>
                    ⚠️ Deletion Guard: Active or Historical Records
                  </strong>
                  <ul style={{ margin: '6px 0 4px 18px', padding: 0 }}>
                    {(deptToDelete.activeCounters || deptToDelete.counters?.length || 0) > 0 && (
                      <li>{deptToDelete.activeCounters || deptToDelete.counters?.length} counter(s) assigned to this department.</li>
                    )}
                    {((deptToDelete.waitingCount || 0) + (deptToDelete.servingCount || 0)) > 0 && (
                      <li>{(deptToDelete.waitingCount || 0) + (deptToDelete.servingCount || 0)} active ticket(s) in queue ({deptToDelete.waitingCount || 0} waiting, {deptToDelete.servingCount || 0} serving).</li>
                    )}
                    {(deptToDelete.completedCount || deptToDelete.servedToday || 0) > 0 && (
                      <li>Historical tickets exist for this department. Deletion is blocked to preserve audit logs.</li>
                    )}
                  </ul>
                  <span style={{ fontSize: 11.5, color: '#7F1D1D' }}>
                    {(deptToDelete.completedCount || deptToDelete.servedToday || 0) > 0
                      ? 'Please deactivate the department using the toggle switch instead of deleting it.'
                      : 'Reassign counters and clear active tickets before deletion.'}
                  </span>
                </div>
              )}
            </div>

            <div className="dept-modal-footer">
              <button
                type="button"
                className="dept-btn-cancel"
                onClick={() => setDeptToDelete(null)}
                disabled={isDeleting}
              >
                Cancel
              </button>
              <button
                type="button"
                className="dept-btn-delete-confirm"
                onClick={confirmDeleteDepartment}
                disabled={isDeleting}
              >
                {isDeleting ? (
                  <><RefreshCw size={15} className="spin-icon" /> Deleting...</>
                ) : (
                  <><Trash2 size={15} /> Yes, Delete Department</>
                )}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default DepartmentManagement;
