import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  Monitor,
  Activity,
  CheckCircle2,
  XCircle,
  Plus,
  Search,
  RefreshCw,
  Edit2,
  Trash2,
  Key,
  Wifi,
  WifiOff,
  User,
  UserX,
  Clock,
  ExternalLink,
  Copy,
  Check,
  AlertTriangle,
  AlertCircle,
  X,
  Eye,
  EyeOff,
  Building2,
  Power,
  ChevronDown,
  Ban,
  Link2,
  QrCode,
  Wrench
} from 'lucide-react';
import { QRCodeSVG } from 'qrcode.react';
import { adminService } from '../services/adminService';
import { useSocket } from '../context/SocketContext';
import CounterPopup from './CounterPopup';
import { openExternalUrl } from '../utils/openExternalUrl';
import { DISPLAY_APPEARANCE_OPTIONS } from './AppearanceSelector';
import { normalizeDisplayAppearance } from '../utils/appearanceStorage';
import '../styles/CounterManagement.css';

const COUNTER_TYPES = [
  { value: 'department', label: 'Department Counter' },
  { value: 'general', label: 'General / All Departments' },
  { value: 'multi_department', label: 'Multi-Department Counter' },
  { value: 'reception', label: 'Reception Counter' },
  { value: 'special', label: 'Special / Priority Counter' }
];

// Helper to format consistent Counter ID (e.g. C-01, C-02)
const getCounterCode = (counter) => {
  if (!counter) return 'C-01';
  if (counter.counterCode) return counter.counterCode;
  const num = counter.counterNumber !== undefined && counter.counterNumber !== null ? counter.counterNumber : 1;
  return `C-${String(num).padStart(2, '0')}`;
};

/** Patient-facing counter monitor URL keyed by immutable DB UUID. */
const getPatientScreenUrl = (counter) => {
  if (!counter) return '';
  if (counter.patientScreenLink) return counter.patientScreenLink;
  if (counter.counterScreenLink) return counter.counterScreenLink;
  const id = counter.rawCounterId || counter._id || counter.id;
  if (!id) return '';
  const serverHost = typeof window !== 'undefined' ? window.location.hostname : 'localhost';
  const port = typeof window !== 'undefined' && window.location.port ? window.location.port : '5200';
  const proto = typeof window !== 'undefined' ? window.location.protocol : 'http:';
  return `${proto}//${serverHost}:${port}/#/waiting/counter/${id}`;
};

// Helper to format date cleanly (e.g. 29 Aug 2026)
const formatCreatedDate = (dateVal) => {
  if (!dateVal) return '—';
  try {
    const d = new Date(dateVal);
    if (isNaN(d.getTime())) return '—';
    return d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' });
  } catch (e) {
    return '—';
  }
};

const CounterManagement = ({ counters: initialCounters }) => {
  const navigate = useNavigate();
  const socket = useSocket();

  const [counters, setCounters] = useState(initialCounters || []);

  // Sync state if initialCounters from parent changes
  useEffect(() => {
    if (initialCounters && Array.isArray(initialCounters)) {
      setCounters(initialCounters);
    }
  }, [initialCounters]);
  const [loading, setLoading] = useState(false);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [searchTerm, setSearchTerm] = useState('');
  const [selectedDeptFilter, setSelectedDeptFilter] = useState('all');
  const [statusFilter, setStatusFilter] = useState('all'); // 'all' | 'available' | 'serving' | 'break' | 'offline' | 'disabled'
  const [toast, setToast] = useState(null);

  // Live Socket-tracked presence map: { [counterId]: boolean }
  const [livePresenceMap, setLivePresenceMap] = useState({});

  // Add Counter Modal state
  const [showAddForm, setShowAddForm] = useState(false);
  const [newCounter, setNewCounter] = useState({
    counterNumber: '',
    name: '',
    department: '',
    type: 'department',
    username: '',
    password: '',
    passwordConfirm: ''
  });
  const [isAdding, setIsAdding] = useState(false);
  const addSubmitLockRef = useRef(false);
  const [showNewPassword, setShowNewPassword] = useState(false);
  const [showNewPasswordConfirm, setShowNewPasswordConfirm] = useState(false);
  const [addFieldErrors, setAddFieldErrors] = useState({});
  const [addClientRequestId, setAddClientRequestId] = useState('');

  // Edit Counter Modal state
  const [showEditForm, setShowEditForm] = useState(false);
  const [editingCounter, setEditingCounter] = useState({
    _id: '',
    counterNumber: '',
    name: '',
    department: '',
    type: 'department',
    status: 'active',
    enabled: true,
    username: ''
  });
  const [isSavingEdit, setIsSavingEdit] = useState(false);
  const editSubmitLockRef = useRef(false);
  const [editFieldErrors, setEditFieldErrors] = useState({});

  // Credentials Modal State
  const [showCredsModal, setShowCredsModal] = useState(false);
  const [credsData, setCredsData] = useState(null);
  const [isRegenerating, setIsRegenerating] = useState(false);
  const [showCredPassword, setShowCredPassword] = useState(false);
  const [copiedKey, setCopiedKey] = useState(null); // 'all' | 'username' | 'password' | 'counterId' | 'loginUrl' | 'name'
  const [showResetConfirm, setShowResetConfirm] = useState(false);
  const [showResetLinkConfirm, setShowResetLinkConfirm] = useState(false);
  const [isResettingLink, setIsResettingLink] = useState(false);
  const [showLoginQr, setShowLoginQr] = useState(false);
  const [linkResetNotice, setLinkResetNotice] = useState(null);
  const [resetCustomPassword, setResetCustomPassword] = useState('');
  const [showResetCustomPassword, setShowResetCustomPassword] = useState(false);

  // Secure Credential Reveal State
  const [isRevealingPassword, setIsRevealingPassword] = useState(false);
  const [revealNotice, setRevealNotice] = useState(null);

  // Repair Operator Account State
  const [showRepairModal, setShowRepairModal] = useState(false);
  const [repairUsername, setRepairUsername] = useState('');
  const [repairPassword, setRepairPassword] = useState('');
  const [isRepairing, setIsRepairing] = useState(false);
  const [repairError, setRepairError] = useState(null);

  // Connection Test State
  const [testResult, setTestResult] = useState(null);
  const [testingId, setTestingId] = useState(null);

  // Counter Details Popup state
  const [selectedCounterPopup, setSelectedCounterPopup] = useState(null);

  // Delete confirmation modal state
  const [counterToDelete, setCounterToDelete] = useState(null);
  const [isDeleting, setIsDeleting] = useState(false);

  // Operational availability state during temporary interruptions
  const [countersUnavailable, setCountersUnavailable] = useState(false);
  const [unavailableError, setUnavailableError] = useState(null);
  const retryTimerRef = useRef(null);
  const retryCountRef = useRef(0);

  // Departments list state
  const [departments, setDepartments] = useState([]);

  // Toast feedback helper
  const showToast = useCallback((message, type = 'success') => {
    setToast({ message, type });
    const timer = setTimeout(() => setToast(null), 4000);
    return () => clearTimeout(timer);
  }, []);

  const loadCounters = useCallback(async (isManual = false) => {
    try {
      if (isManual) setIsRefreshing(true);
      else setLoading(true);
      const countersData = await adminService.getCounters();
      if (Array.isArray(countersData)) {
        setCounters(countersData);
        setCountersUnavailable(false);
        setUnavailableError(null);
        retryCountRef.current = 0;
        if (retryTimerRef.current) {
          clearTimeout(retryTimerRef.current);
          retryTimerRef.current = null;
        }
      }
    } catch (error) {
      console.error('Error loading counters:', error);
      setCountersUnavailable(true);
      setUnavailableError(error.message || 'Temporarily unavailable');
      // PRESERVE cached counters! Do not clear them to empty array on temporary interruption.
      // Automatically retry in background with bounded backoff
      if (!retryTimerRef.current) {
        retryCountRef.current = Math.min((retryCountRef.current || 0) + 1, 10);
        const delay = Math.min(2000 * Math.pow(1.5, retryCountRef.current - 1), 15000);
        retryTimerRef.current = setTimeout(() => {
          retryTimerRef.current = null;
          loadCounters(false);
        }, delay);
      }
    } finally {
      setLoading(false);
      if (isManual) {
        setTimeout(() => setIsRefreshing(false), 300);
      }
    }
  }, []);

  const loadDepartments = useCallback(async () => {
    try {
      const departmentsData = await adminService.getAllDepartments();
      setDepartments(Array.isArray(departmentsData) ? departmentsData : []);
    } catch (error) {
      console.error('Error loading departments:', error);
      setDepartments([]);
    }
  }, []);

  // Lock background page scrolling while modal or delete dialog is open
  useEffect(() => {
    if (showAddForm || showEditForm || showCredsModal || showRepairModal || testResult || counterToDelete || selectedCounterPopup) {
      const originalBodyOverflow = document.body.style.overflow;
      const contentArea = document.querySelector('.admin-content-area');
      const originalContentOverflow = contentArea ? contentArea.style.overflow : '';

      document.body.style.overflow = 'hidden';
      if (contentArea) contentArea.style.overflow = 'hidden';

      return () => {
        document.body.style.overflow = originalBodyOverflow;
        if (contentArea) contentArea.style.overflow = originalContentOverflow;
      };
    }
  }, [showAddForm, showEditForm, showCredsModal, showRepairModal, testResult, counterToDelete, selectedCounterPopup]);

  // Cleanup auto-recovery retry timer on unmount
  useEffect(() => {
    return () => {
      if (retryTimerRef.current) {
        clearTimeout(retryTimerRef.current);
        retryTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    loadCounters();
    loadDepartments();

    const handleDbReconnected = () => {
      loadCounters();
      loadDepartments();
    };

    const handleDbStatus = (data) => {
      if (data && data.connected) {
        handleDbReconnected();
      } else {
        setCountersUnavailable(true);
      }
    };

    const onWindowDbStatus = (e) => {
      if (e?.detail?.connected || e?.detail?.status === 'connected') {
        handleDbReconnected();
      } else if (e?.detail?.status === 'reconnecting') {
        setCountersUnavailable(true);
      }
    };

    if (typeof window !== 'undefined') {
      window.addEventListener('qms:database-status', onWindowDbStatus);
      window.addEventListener('qms:connection-status', onWindowDbStatus);
    }

    if (!socket) {
      return () => {
        if (typeof window !== 'undefined') {
          window.removeEventListener('qms:database-status', onWindowDbStatus);
          window.removeEventListener('qms:connection-status', onWindowDbStatus);
        }
      };
    }

    const handleReconnect = () => {
      loadCounters();
      loadDepartments();
    };

    const handleStatusChanged = (data) => {
      if (data && data.counterId) {
        setLivePresenceMap(prev => ({
          ...prev,
          [data.counterId]: data.online !== undefined ? Boolean(data.online) : (data.status !== 'offline' && data.status !== 'disabled')
        }));
      }
      loadCounters();
    };

    socket.on('connect', handleReconnect);
    socket.on('reconnect', handleReconnect);
    socket.on('database-status', handleDbStatus);
    socket.on('database-reconnected', handleDbReconnected);
    socket.on('counter-updated', loadCounters);
    socket.on('counter-created', loadCounters);
    socket.on('counter-deleted', loadCounters);
    socket.on('counter-status-changed', handleStatusChanged);
    socket.on('token-called', loadCounters);
    socket.on('ticket-called', loadCounters);
    socket.on('token-completed', loadCounters);
    socket.on('ticket-completed', loadCounters);
    socket.on('token-recalled', loadCounters);
    socket.on('ticket-recalled', loadCounters);

    return () => {
      if (typeof window !== 'undefined') {
        window.removeEventListener('qms:database-status', onWindowDbStatus);
        window.removeEventListener('qms:connection-status', onWindowDbStatus);
      }
      socket.off('connect', handleReconnect);
      socket.off('reconnect', handleReconnect);
      socket.off('database-status', handleDbStatus);
      socket.off('database-reconnected', handleDbReconnected);
      socket.off('counter-updated', loadCounters);
      socket.off('counter-created', loadCounters);
      socket.off('counter-deleted', loadCounters);
      socket.off('counter-status-changed', handleStatusChanged);
      socket.off('token-called', loadCounters);
      socket.off('ticket-called', loadCounters);
      socket.off('token-completed', loadCounters);
      socket.off('ticket-completed', loadCounters);
      socket.off('token-recalled', loadCounters);
      socket.off('ticket-recalled', loadCounters);
    };
  }, [socket, loadCounters, loadDepartments]);

  // Open Add Counter Form
  const openAddCounterForm = async () => {
    await loadDepartments();
    const requestId = (typeof crypto !== 'undefined' && crypto.randomUUID)
      ? crypto.randomUUID()
      : `counter-reg-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    setNewCounter({
      counterNumber: '',
      name: '',
      department: departments.length > 0 ? (departments[0]._id || departments[0].id) : '',
      type: 'department',
      username: '',
      password: '',
      passwordConfirm: ''
    });
    setAddClientRequestId(requestId);
    setAddFieldErrors({});
    addSubmitLockRef.current = false;
    setShowNewPassword(false);
    setShowNewPasswordConfirm(false);
    setShowAddForm(true);
  };

  // Save / Add Counter
  const handleAddCounterSubmit = async (e) => {
    if (e && e.preventDefault) e.preventDefault();
    // Synchronous lock blocks double-click / double-submit before React re-renders
    if (addSubmitLockRef.current || isAdding) return;

    if (newCounter.type !== 'general' && !newCounter.department) {
      showToast('Please select a department for the counter', 'error');
      return;
    }

    if (newCounter.password || newCounter.passwordConfirm) {
      if (newCounter.password !== newCounter.passwordConfirm) {
        showToast('Password and confirmation do not match', 'error');
        return;
      }
      if (String(newCounter.password).trim().length < 4) {
        showToast('Password must be at least 4 characters', 'error');
        return;
      }
    }

    const requestId = addClientRequestId
      || ((typeof crypto !== 'undefined' && crypto.randomUUID)
        ? crypto.randomUUID()
        : `counter-reg-${Date.now()}`);
    if (!addClientRequestId) setAddClientRequestId(requestId);

    try {
      addSubmitLockRef.current = true;
      setIsAdding(true);
      setAddFieldErrors({});
      const counterData = {
        counterNumber: newCounter.counterNumber ? parseInt(newCounter.counterNumber, 10) : undefined,
        name: newCounter.name ? newCounter.name.trim() : undefined,
        department: newCounter.type === 'general' ? (newCounter.department || null) : newCounter.department,
        type: newCounter.type || 'department',
        username: newCounter.username ? newCounter.username.trim() : undefined,
        password: newCounter.password || undefined,
        clientRequestId: requestId
      };

      const result = await adminService.createCounter(counterData);

      setShowAddForm(false);
      setAddFieldErrors({});
      await loadCounters();
      showToast(
        result?.replayed ? 'Counter already registered for this request' : 'Counter created successfully!',
        'success'
      );

      if (result.success && result.counter) {
        const c = result.counter;
        const cCode = getCounterCode(c);
        const serverHost = typeof window !== 'undefined' ? window.location.hostname : 'localhost';
        const port = window.location.port ? window.location.port : '5200';
        const loginUrl = c.loginUrl || `http://${serverHost}:${port}/#/login/counter`;
        const directUrl = c.directLink || `http://${serverHost}:${port}/#/counter/${c.id || c._id}`;

        const deptName = typeof c.department === 'object' && c.department !== null
          ? (c.department.name || 'Department')
          : (c.departmentName || (c.type === 'general' ? 'General / All Departments' : 'Department'));

        // Temporary password only from this create response — never from ordinary GET payloads
        const oneTimePassword = result.generatedPassword || null;
        setCredsData({
          isNewCreation: !result.replayed,
          counterName: c.name || `Counter ${c.counterNumber}`,
          counterNumber: c.counterNumber,
          counterCode: cCode,
          departmentName: deptName,
          username: result.generatedUsername || c.username || `CNT-C${c.counterNumber}`,
          password: oneTimePassword,
          loginUrl: loginUrl,
          directLink: directUrl,
          patientScreenLink: c.patientScreenLink || getPatientScreenUrl({ ...c, rawCounterId: c._id || c.id }),
          counterId: cCode,
          rawCounterId: c._id || c.id,
          enabled: c.enabled !== false,
          status: c.status || 'active'
        });
        setShowCredPassword(Boolean(oneTimePassword));
        setShowCredsModal(true);
      }
    } catch (error) {
      console.error('Error adding counter:', error);
      // Preserve form inputs on genuine failure; keep clientRequestId for safe retry
      if (error.fields && typeof error.fields === 'object') {
        setAddFieldErrors(error.fields);
      } else if (error.field) {
        setAddFieldErrors({ [error.field]: error.message });
      }
      showToast(error.message || 'Failed to create counter', 'error');
    } finally {
      setIsAdding(false);
      addSubmitLockRef.current = false;
    }
  };

  // Open Edit Form
  const openEditForm = (counter) => {
    const deptId = typeof counter.department === 'object' && counter.department !== null
      ? (counter.department._id || counter.department.id)
      : counter.department;

    setEditingCounter({
      _id: counter._id || counter.id,
      counterNumber: counter.counterNumber || '',
      name: counter.name || `Counter ${counter.counterNumber}`,
      department: deptId || '',
      type: counter.type || 'department',
      status: counter.status || 'active',
      enabled: counter.enabled !== false && counter.status !== 'disabled',
      username: counter.username || '',
      createdAt: counter.createdAt || counter.created_at,
      colorTheme: normalizeDisplayAppearance(counter.colorTheme)
        || normalizeDisplayAppearance(counter.waitingScreenSettings?.colorTheme)
        || ''
    });
    setEditFieldErrors({});
    setShowEditForm(true);
  };

  // Save Edit Counter
  const handleSaveEditSubmit = async (e) => {
    if (e && e.preventDefault) e.preventDefault();
    if (editSubmitLockRef.current || isSavingEdit) return;

    if (!editingCounter.counterNumber) {
      showToast('Counter number is required', 'error');
      return;
    }

    if (editingCounter.type !== 'general' && !editingCounter.department) {
      showToast('Please select a department', 'error');
      return;
    }

    if (editingCounter.username != null && String(editingCounter.username).trim() === '') {
      showToast('Operator username cannot be empty', 'error');
      return;
    }

    try {
      editSubmitLockRef.current = true;
      setIsSavingEdit(true);
      setEditFieldErrors({});
      const updatePayload = {
        counterNumber: parseInt(editingCounter.counterNumber, 10),
        name: editingCounter.name || `Counter ${editingCounter.counterNumber}`,
        department: editingCounter.type === 'general' ? (editingCounter.department || null) : editingCounter.department,
        type: editingCounter.type,
        status: editingCounter.status,
        enabled: editingCounter.enabled,
        username: editingCounter.username ? String(editingCounter.username).trim() : undefined,
        waitingScreenSettings: {
          colorTheme: normalizeDisplayAppearance(editingCounter.colorTheme) || null
        }
      };

      const result = await adminService.updateCounter(editingCounter._id, updatePayload);
      const stableId = result?.counter?.id || result?.counter?._id || editingCounter._id;

      setShowEditForm(false);
      setEditFieldErrors({});
      showToast(`Counter #${editingCounter.counterNumber} updated successfully!`, 'success');
      await loadCounters();
      // Keep UUID-keyed links stable in any open credentials modal for this counter
      setCredsData((prev) => {
        if (!prev || String(prev.rawCounterId) !== String(stableId)) return prev;
        return {
          ...prev,
          counterName: result?.counter?.name || prev.counterName,
          counterNumber: result?.counter?.counterNumber ?? prev.counterNumber,
          username: result?.counter?.username || prev.username,
          loginUrl: result?.counter?.loginUrl || prev.loginUrl,
          directLink: result?.counter?.directLink || prev.directLink,
          patientScreenLink: result?.counter?.patientScreenLink || prev.patientScreenLink
        };
      });
    } catch (error) {
      console.error('Error updating counter:', error);
      // Preserve edit inputs on validation/API errors; show field-level conflicts
      if (error.fields && typeof error.fields === 'object') {
        setEditFieldErrors(error.fields);
      } else if (error.field) {
        setEditFieldErrors({ [error.field]: error.message });
      }
      showToast(error.message || 'Failed to update counter', 'error');
    } finally {
      setIsSavingEdit(false);
      editSubmitLockRef.current = false;
    }
  };

  // Enable / Disable Toggle Action
  const toggleEnableDisable = async (counter) => {
    const isCurrentlyEnabled = counter.enabled !== false && counter.status !== 'disabled';
    const actionStr = isCurrentlyEnabled ? 'disabled' : 'enabled';

    try {
      const counterId = counter._id || counter.id;
      if (isCurrentlyEnabled) {
        await adminService.disableCounter(counterId);
      } else {
        await adminService.enableCounter(counterId);
      }
      showToast(`Counter #${counter.counterNumber} ${actionStr}`, 'success');
      await loadCounters();
    } catch (error) {
      console.error('Error toggling counter state:', error);
      showToast(`Failed to toggle counter: ${error.message || 'Error occurred'}`, 'error');
    }
  };

  // Test Counter Connection
  const testConnection = async (counter) => {
    try {
      const counterId = counter._id || counter.id;
      setTestingId(counterId);
      const res = await adminService.testCounterConnection(counterId);
      setTestResult(res);
    } catch (error) {
      setTestResult({
        success: false,
        error: error.message || 'Connection test failed to reach server'
      });
    } finally {
      setTestingId(null);
    }
  };

  // View or Regenerate Credentials
  const openCredentialsModal = (counter) => {
    const serverHost = typeof window !== 'undefined' ? window.location.hostname : 'localhost';
    const port = window.location.port ? window.location.port : '5200';
    const cId = counter._id || counter.id;
    const cCode = getCounterCode(counter);
    const loginUrl = counter.loginUrl || `http://${serverHost}:${port}/#/login/counter`;
    const directUrl = counter.directLink || `http://${serverHost}:${port}/#/counter/${cId}`;

    const rawDept = counter.department;
    const deptName = typeof rawDept === 'object' && rawDept !== null ? (rawDept.name || 'Department') : (counter.departmentName || 'Department');

    const hasRealOperator = Boolean(
      counter.hasOperatorAccount !== undefined
        ? counter.hasOperatorAccount
        : (counter.user && (counter.user.id || counter.user._id))
    );

    setCredsData({
      isNewCreation: false,
      counterName: counter.name || `Counter ${counter.counterNumber}`,
      counterNumber: counter.counterNumber,
      counterCode: cCode,
      departmentName: deptName,
      username: counter.username || `CNT-C${counter.counterNumber}`,
      hasOperatorAccount: hasRealOperator,
      operatorMissing: !hasRealOperator,
      // Never retrieve or display stored passwords — only one-time reset response may set this
      password: null,
      loginUrl: loginUrl,
      directLink: directUrl,
      patientScreenLink: counter.patientScreenLink || getPatientScreenUrl({ ...counter, rawCounterId: cId }),
      counterId: cCode,
      rawCounterId: cId,
      enabled: counter.enabled !== false && counter.status !== 'disabled',
      status: counter.status || 'active'
    });
    setShowCredPassword(false);
    setResetCustomPassword('');
    setShowResetCustomPassword(false);
    setShowResetConfirm(false);
    setShowResetLinkConfirm(false);
    setShowRepairModal(false);
    setRepairError(null);
    setRepairUsername('');
    setRepairPassword('');
    setLinkResetNotice(null);
    setRevealNotice(null);
    setShowLoginQr(false);
    setShowCredsModal(true);
  };

  const handleRevealPasswordClick = async () => {
    if (credsData?.password) {
      setShowCredPassword(prev => !prev);
      return;
    }
    if (!credsData?.rawCounterId) return;

    try {
      setIsRevealingPassword(true);
      setRevealNotice(null);
      const res = await adminService.revealCounterPassword(credsData.rawCounterId);
      if (res && res.success && res.retrievable) {
        setCredsData(prev => ({ ...prev, password: res.password }));
        setShowCredPassword(true);
        setRevealNotice(null);
        showToast('Credentials revealed successfully', 'success');
      } else if (res && (res.code === 'PASSWORD_NOT_RETRIEVABLE' || !res.retrievable)) {
        setRevealNotice('Current password cannot be retrieved');
        setShowCredPassword(false);
        showToast('Current password cannot be retrieved', 'warning');
      }
    } catch (err) {
      const errCode = err.response?.data?.code;
      const status = err.response?.status;
      let msg;
      if (status === 401 || errCode === 'AUTH_REQUIRED' || errCode === 'TOKEN_EXPIRED' || errCode === 'TOKEN_INVALID' || errCode === 'SESSION_REVOKED' || errCode === 'IDLE_TIMEOUT') {
        msg = 'Session expired. Please sign in again.';
      } else if (status === 403 || errCode === 'INSUFFICIENT_PERMISSIONS') {
        msg = 'Access denied: Administrator privileges required.';
      } else if (errCode === 'PASSWORD_NOT_RETRIEVABLE') {
        msg = 'Current password cannot be retrieved';
        setRevealNotice('Current password cannot be retrieved');
      } else if (status === 500 && (errCode === 'VAULT_DECRYPTION_FAILED' || err.response?.data?.error === 'Failed to decrypt credential from vault')) {
        msg = 'Vault decryption failed: Unable to decrypt stored credential.';
      } else {
        msg = err.response?.data?.message || err.message || 'Failed to reveal credentials.';
      }
      showToast(msg, 'error');
    } finally {
      setIsRevealingPassword(false);
    }
  };

  const resetOperatorPassword = async () => {
    if (!credsData?.rawCounterId) return;
    try {
      setIsRegenerating(true);
      const customPwd = String(resetCustomPassword || '').trim();
      const payload = customPwd ? { password: customPwd } : {};
      const res = await adminService.generateCounterCredentials(credsData.rawCounterId, payload);
      if (res.success) {
        const oneTimePassword = res.temporaryPassword || res.password || (customPwd || null);
        setCredsData(prev => ({
          ...prev,
          username: res.username || prev.username,
          password: oneTimePassword,
          hasOperatorAccount: true,
          operatorMissing: false,
          loginUrl: res.counter?.loginUrl || prev.loginUrl,
          directLink: res.counter?.directLink || prev.directLink,
          patientScreenLink: res.counter?.patientScreenLink || prev.patientScreenLink
        }));
        setShowCredPassword(Boolean(oneTimePassword));
        setShowResetConfirm(false);
        setResetCustomPassword('');
        setShowResetCustomPassword(false);
        setRevealNotice(null);
        showToast('Password updated. Active operator sessions were revoked.', 'success');
        await loadCounters();
      }
    } catch (error) {
      if (error.code === 'OPERATOR_ACCOUNT_MISSING' || error.message?.includes('OPERATOR_ACCOUNT_MISSING') || error.message?.includes('Repair Operator Account')) {
        setCredsData(prev => ({
          ...prev,
          hasOperatorAccount: false,
          operatorMissing: true
        }));
        setShowResetConfirm(false);
        showToast(error.message || 'Counter has no assigned operator account. Please use Repair Operator Account to assign credentials.', 'error');
      } else {
        showToast('Failed to reset password: ' + error.message, 'error');
      }
    } finally {
      setIsRegenerating(false);
    }
  };

  const openRepairModal = () => {
    if (!credsData) return;
    const deptPrefix = credsData.departmentName
      ? credsData.departmentName.substring(0, 3).toUpperCase().replace(/[^A-Z]/g, '')
      : 'CNT';
    const suggestedUsername = `${deptPrefix || 'CNT'}-C${String(credsData.counterNumber || 1).padStart(2, '0')}`;
    setRepairUsername(suggestedUsername);
    setRepairPassword('');
    setRepairError(null);
    setShowRepairModal(true);
  };

  const handleConfirmRepair = async (e) => {
    if (e && e.preventDefault) e.preventDefault();
    if (!credsData?.rawCounterId || isRepairing) return;

    const trimmed = String(repairUsername || '').trim();
    if (!trimmed) {
      setRepairError('Operator username is required.');
      return;
    }

    try {
      setIsRepairing(true);
      setRepairError(null);
      const res = await adminService.repairCounterOperator(credsData.rawCounterId, {
        username: trimmed,
        password: repairPassword ? String(repairPassword).trim() : undefined
      });

      if (res.success) {
        const oneTimePassword = res.temporaryPassword || res.password || null;
        setCredsData(prev => ({
          ...prev,
          username: res.username || trimmed,
          password: oneTimePassword,
          hasOperatorAccount: true,
          operatorMissing: false,
          loginUrl: res.counter?.loginUrl || prev.loginUrl,
          directLink: res.counter?.directLink || prev.directLink,
          patientScreenLink: res.counter?.patientScreenLink || prev.patientScreenLink
        }));
        setShowCredPassword(Boolean(oneTimePassword));
        setShowRepairModal(false);
        setRepairUsername('');
        setRepairPassword('');
        setRepairError(null);
        showToast(`Operator account '${res.username || trimmed}' repaired and linked successfully.`, 'success');
        await loadCounters();
      }
    } catch (error) {
      console.error('Error repairing operator account:', error);
      const errorMsg = error.message || 'Failed to repair operator account';
      setRepairError(errorMsg);
      showToast(errorMsg, 'error');
    } finally {
      setIsRepairing(false);
    }
  };

  const resetOperatorLoginLink = async () => {
    if (!credsData?.rawCounterId) return;
    try {
      setIsResettingLink(true);
      const res = await adminService.resetOperatorLoginLink(credsData.rawCounterId);
      if (res.success) {
        const nextLoginUrl = res.loginUrl || res.counter?.loginUrl || null;
        setCredsData(prev => ({
          ...prev,
          loginUrl: nextLoginUrl || prev.loginUrl,
          directLink: res.counter?.directLink || prev.directLink,
          patientScreenLink: res.patientScreenLink || res.counter?.patientScreenLink || prev.patientScreenLink
        }));
        setShowResetLinkConfirm(false);
        setLinkResetNotice(
          'Operator login link was reset. The previous link is invalid. Existing authenticated sessions were not revoked — use Reset Password to revoke sessions.'
        );
        showToast('Operator login link reset. Previous link invalidated.', 'success');
        await loadCounters();
      }
    } catch (error) {
      showToast('Failed to reset operator link: ' + error.message, 'error');
    } finally {
      setIsResettingLink(false);
    }
  };

  const copyToClipboard = (text, key) => {
    if (!text) return;
    navigator.clipboard.writeText(text);
    setCopiedKey(key);
    showToast('Copied to clipboard!', 'info');
    setTimeout(() => setCopiedKey(null), 2000);
  };

  const copyAllCredentials = () => {
    if (!credsData) return;
    const passwordLine = credsData.password
      ? `Password: ${credsData.password}`
      : 'Password: (hidden — use Reset Password to generate a temporary password)';
    const text = `COUNTER CREDENTIALS
==============================
Counter: ${credsData.counterName || `Counter ${credsData.counterNumber}`}
Counter ID: ${credsData.counterCode || `C-${String(credsData.counterNumber || 1).padStart(2, '0')}`}
Department: ${credsData.departmentName || 'General Medicine'}

Username: ${credsData.username || ''}
${passwordLine}

Counter Login: ${credsData.loginUrl || ''}
==============================`;

    copyToClipboard(text, 'all');
  };

  // Delete Counter (Soft Delete)
  const confirmDeleteCounter = async () => {
    if (!counterToDelete) return;
    try {
      setIsDeleting(true);
      const cId = counterToDelete._id || counterToDelete.id;
      await adminService.deleteCounter(cId);
      showToast(`Counter #${counterToDelete.counterNumber} deleted`, 'success');
      setCounterToDelete(null);
      await loadCounters();
    } catch (error) {
      console.error('Error deleting counter:', error);
      showToast('Error deleting counter: ' + (error.message || 'Failed'), 'error');
    } finally {
      setIsDeleting(false);
    }
  };

  // Filter Counters with memoization
  const filteredCounters = useMemo(() => {
    return (Array.isArray(counters) ? counters : []).filter(c => {
      const q = searchTerm.toLowerCase().trim();

      const rawDept = c.department;
      const deptName = typeof rawDept === 'object' && rawDept !== null 
        ? (rawDept.name || '') 
        : (rawDept || c.departmentName || '');
      const deptId = typeof rawDept === 'object' && rawDept !== null 
        ? (rawDept._id || rawDept.id || '') 
        : (rawDept || '');

      const assignedUser = c.user?.name || c.user?.username || c.username || '';
      const cCode = getCounterCode(c);

      const counterSearchTarget = `counter ${c.counterNumber || ''} ${cCode} ${c.name || ''} ${deptName} ${assignedUser} ${c.type || ''}`.toLowerCase();
      const matchesSearch = !q || counterSearchTarget.includes(q);

      const matchesDept = selectedDeptFilter === 'all' || deptName === selectedDeptFilter || deptId === selectedDeptFilter;

      let matchesStatus = true;
      const isEnabled = c.enabled !== false && c.status !== 'disabled';
      const rawStatus = (c.status || 'active').toLowerCase();

      if (statusFilter === 'available') {
        matchesStatus = isEnabled && (rawStatus === 'active' || rawStatus === 'available');
      } else if (statusFilter === 'serving') {
        matchesStatus = isEnabled && (rawStatus === 'busy' || rawStatus === 'serving');
      } else if (statusFilter === 'break') {
        matchesStatus = isEnabled && rawStatus === 'break';
      } else if (statusFilter === 'offline') {
        matchesStatus = isEnabled && rawStatus === 'offline';
      } else if (statusFilter === 'disabled') {
        matchesStatus = !isEnabled || rawStatus === 'disabled';
      }

      return matchesSearch && matchesDept && matchesStatus;
    });
  }, [counters, searchTerm, selectedDeptFilter, statusFilter]);

  // Aggregate KPI stats (Preserve authoritative metric calculations)
  const totalCount = counters.length;
  const activeCount = counters.filter(c => c.enabled !== false && (c.status === 'active' || c.status === 'available')).length;
  const busyCount = counters.filter(c => c.enabled !== false && (c.status === 'busy' || c.status === 'serving')).length;
  const disabledOfflineCount = counters.filter(c => c.enabled === false || c.status === 'disabled' || c.status === 'offline' || c.status === 'break').length;

  return (
    <div className="counter-mgmt-wrapper">
      {/* 1. Page Header (Left-aligned, 26px heading, 13px subtitle, no decorative underline) */}
      <div className="counter-page-header">
        <div className="counter-header-text">
          <h1 className="counter-page-heading">Counters</h1>
        </div>
      </div>

      {/* Toast Feedback */}
      {toast && (
        <div className={`counter-toast toast-${toast.type}`} role="alert">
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
            type="button"
            className="toast-close-btn"
            onClick={() => setToast(null)}
            title="Dismiss notification"
            aria-label="Dismiss notification"
          >
            <X size={14} />
          </button>
        </div>
      )}

      {/* Database Offline / Temporary Interruption Banner */}
      {countersUnavailable && (
        <div
          role="status"
          style={{
            margin: '0 0 16px 0',
            padding: '12px 18px',
            backgroundColor: '#fffbeb',
            border: '1px solid #fde68a',
            borderRadius: '8px',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '12px',
            color: '#92400e',
            fontSize: '13px',
            fontWeight: '500'
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
            <WifiOff size={18} style={{ color: '#d97706', flexShrink: 0 }} />
            <span>
              <strong>Database Temporarily Unavailable:</strong>{' '}
              {counters.length > 0
                ? 'Showing cached counter desks snapshot. Automatically reconnecting...'
                : 'Connection interrupted. Automatically retrying connection in background...'}
            </span>
          </div>
          <button
            type="button"
            onClick={() => loadCounters(false)}
            style={{
              background: '#d97706',
              color: '#ffffff',
              border: 'none',
              borderRadius: '6px',
              padding: '6px 14px',
              cursor: 'pointer',
              fontSize: '12px',
              fontWeight: '600',
              display: 'inline-flex',
              alignItems: 'center',
              gap: '6px',
              flexShrink: 0
            }}
          >
            <RefreshCw size={13} />
            Retry Now
          </button>
        </div>
      )}

      {/* 2. Four Compact KPI Metrics Cards in One Row */}
      <div className="counter-kpi-grid-4">
        {/* Total Counters */}
        <div className="counter-kpi-card">
          <div className="kpi-icon-circle icon-blue">
            <Monitor size={20} />
          </div>
          <div className="kpi-info-stack">
            <span className="kpi-label">Total Counters</span>
            <span className="kpi-value-bold">
              {countersUnavailable && counters.length === 0 ? '—' : totalCount}
            </span>
          </div>
        </div>

        {/* Available Counters */}
        <div className="counter-kpi-card">
          <div className="kpi-icon-circle icon-green">
            <CheckCircle2 size={20} />
          </div>
          <div className="kpi-info-stack">
            <span className="kpi-label">Available Counters</span>
            <span className="kpi-value-bold">
              {countersUnavailable && counters.length === 0 ? '—' : activeCount}
            </span>
          </div>
        </div>

        {/* Serving Counters */}
        <div className="counter-kpi-card">
          <div className="kpi-icon-circle icon-amber">
            <User size={20} />
          </div>
          <div className="kpi-info-stack">
            <span className="kpi-label">Serving Counters</span>
            <span className="kpi-value-bold">
              {countersUnavailable && counters.length === 0 ? '—' : busyCount}
            </span>
          </div>
        </div>

        {/* Offline / Disabled */}
        <div className="counter-kpi-card">
          <div className="kpi-icon-circle icon-red">
            <Ban size={20} />
          </div>
          <div className="kpi-info-stack">
            <span className="kpi-label">Offline / Disabled</span>
            <span className="kpi-value-bold">
              {countersUnavailable && counters.length === 0 ? '—' : disabledOfflineCount}
            </span>
          </div>
        </div>
      </div>

      {/* 3. Responsive Toolbar (Aligned search, filters, refresh & Add Counter) */}
      <div className="counter-toolbar-card">
        <div className="counter-toolbar-left">
          {/* Search Box */}
          <div className="counter-search-box">
            <Search size={16} className="search-icon" aria-hidden="true" />
            <input
              type="text"
              className="counter-search-input"
              placeholder="Search counters..."
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              aria-label="Search counters"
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

          {/* Department Filter */}
          <div className="counter-filter-select-wrap">
            <select
              className="counter-filter-select"
              value={selectedDeptFilter}
              onChange={(e) => setSelectedDeptFilter(e.target.value)}
              aria-label="Filter by department"
            >
              <option value="all">All Departments</option>
              {departments.map(d => (
                <option key={d._id || d.id} value={d.name}>{d.name}</option>
              ))}
            </select>
            <ChevronDown size={14} className="filter-chevron" aria-hidden="true" />
          </div>

          {/* Status Filter */}
          <div className="counter-filter-select-wrap">
            <select
              className="counter-filter-select"
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value)}
              aria-label="Filter by operational status"
            >
              <option value="all">All Statuses</option>
              <option value="available">Available / Active</option>
              <option value="serving">Serving</option>
              <option value="break">On Break</option>
              <option value="offline">Offline</option>
              <option value="disabled">Disabled / Inactive</option>
            </select>
            <ChevronDown size={14} className="filter-chevron" aria-hidden="true" />
          </div>

          {/* Refresh Button (At least 40x40px hit area) */}
          <button
            type="button"
            className="counter-btn-refresh"
            title="Refresh counters list"
            aria-label="Refresh counters list"
            onClick={() => loadCounters(true)}
            disabled={loading || isRefreshing}
          >
            <RefreshCw size={16} className={isRefreshing ? 'spin-icon' : ''} />
          </button>
        </div>

        <div className="counter-toolbar-right">
          <button
            type="button"
            className="btn-create-counter"
            onClick={openAddCounterForm}
            aria-label="Add new counter"
          >
            <Plus size={16} />
            <span>Add Counter</span>
          </button>
        </div>
      </div>

      {/* 4. Counters Data Table Card */}
      <div className="counter-table-card">
        {loading && counters.length === 0 ? (
          <div className="counter-loading-view">
            <div className="counter-spinner"></div>
            <div className="counter-loading-text">
              <strong>Loading Counters...</strong>
              <span>Fetching live desk connections and operator assignments</span>
            </div>
          </div>
        ) : (
          <div className="counter-table-scroll">
            <table className="counter-data-table">
              <thead>
                <tr>
                  <th className="col-counter">Counter</th>
                  <th className="col-dept">Department</th>
                  <th className="col-operator">Operator</th>
                  <th className="col-status">Status</th>
                  <th className="col-enabled">Enabled</th>
                  <th className="col-presence">Presence</th>
                  <th className="col-ticket">Ticket</th>
                  <th className="col-actions">Actions</th>
                </tr>
              </thead>
              <tbody>
                {filteredCounters.length > 0 ? (
                  filteredCounters.map((c, idx) => {
                    const counterCode = getCounterCode(c);
                    const rawTicket = c.currentTicket || c.current_ticket;
                    const ticketStr = typeof rawTicket === 'object' && rawTicket !== null
                      ? (rawTicket.ticketNumber || rawTicket.number || '—')
                      : (rawTicket || '—');

                    const rawDept = c.department;
                    const deptStr = typeof rawDept === 'object' && rawDept !== null 
                      ? (rawDept.name || (c.type === 'general' ? 'General / All Departments' : 'Unassigned')) 
                      : (rawDept || c.departmentName || (c.type === 'general' ? 'General / All Departments' : 'Unassigned'));

                    const isEnabled = c.enabled !== false && c.status !== 'disabled';
                    const rawStatus = (c.status || 'active').toLowerCase();

                    // Map operational state string
                    let stDisplay = 'Available';
                    if (rawStatus === 'busy' || rawStatus === 'serving') {
                      stDisplay = 'Serving';
                    } else if (rawStatus === 'break') {
                      stDisplay = 'On Break';
                    } else if (rawStatus === 'offline') {
                      stDisplay = 'Offline';
                    } else if (rawStatus === 'disabled') {
                      stDisplay = 'Disabled';
                    }

                    // Strict Network Presence calculation:
                    // Distinct from Available/Serving state and administrative Enabled state.
                    const cId = c._id || c.id;
                    const hasLivePresence = livePresenceMap[cId];
                    const isOnline = hasLivePresence !== undefined 
                      ? hasLivePresence 
                      : (c.online !== undefined ? Boolean(c.online) : (isEnabled && rawStatus !== 'offline' && rawStatus !== 'disabled'));

                    // Assigned Operator string: display clean operator username or identifier
                    const assignedUser = c.user?.name || c.user?.username || c.username;

                    return (
                      <tr key={cId || idx} className={!isEnabled ? 'row-inactive' : ''}>
                        {/* 1. Counter Name on top, Number & C-01 beneath */}
                        <td className="col-counter">
                          <div className="counter-cell-identity">
                            <strong className="counter-primary-name">
                              {c.name || `Counter ${c.counterNumber || (idx + 1)}`}
                            </strong>
                            <span className="counter-sub-meta">
                              Counter {c.counterNumber || (idx + 1)} · {counterCode}
                            </span>
                          </div>
                        </td>

                        {/* 2. Department */}
                        <td className="col-dept">
                          <span className="dept-name-text" title={deptStr}>
                            {deptStr}
                          </span>
                        </td>

                        {/* 3. Operator */}
                        <td className="col-operator">
                          {assignedUser ? (
                            <span className="operator-name-text" title={`Assigned operator: ${assignedUser}`}>
                              {assignedUser}
                            </span>
                          ) : (
                            <span className="operator-unassigned-text" title="No operator assigned">
                              Unassigned
                            </span>
                          )}
                        </td>

                        {/* 4. Operational Status Badge */}
                        <td className="col-status">
                          <span className={`counter-status-pill st-${rawStatus}`}>
                            <span className="status-dot">●</span>
                            <span>{stDisplay}</span>
                          </span>
                        </td>

                        {/* 5. Enabled Toggle Switch Button (At least 40x40px hit area) */}
                        <td className="col-enabled">
                          <button
                            type="button"
                            className={`counter-enabled-toggle ${isEnabled ? 'enabled' : 'disabled'}`}
                            onClick={() => toggleEnableDisable(c)}
                            title={isEnabled ? `Counter #${c.counterNumber} is enabled (click to disable)` : `Counter #${c.counterNumber} is disabled (click to enable)`}
                            aria-label={isEnabled ? `Disable Counter #${c.counterNumber}` : `Enable Counter #${c.counterNumber}`}
                          >
                            <span className="toggle-track">
                              <span className="toggle-thumb" />
                            </span>
                            <span className="toggle-text">{isEnabled ? 'Enabled' : 'Disabled'}</span>
                          </button>
                        </td>

                        {/* 6. Network Presence */}
                        <td className="col-presence">
                          <div className={`counter-presence-indicator ${isOnline ? 'presence-online' : 'presence-offline'}`} title={isOnline ? 'Terminal network connected & online' : 'Terminal network offline'}>
                            <span className="presence-dot" />
                            <span className="presence-text">{isOnline ? 'Online' : 'Offline'}</span>
                          </div>
                        </td>

                        {/* 7. Current Serving Ticket */}
                        <td className="col-ticket">
                          <span className={`ticket-display-text ${ticketStr !== '—' ? 'serving-ticket' : 'idle-ticket'}`}>
                            {ticketStr}
                          </span>
                        </td>

                        {/* 8. Row Actions - Compact 2x2 Grid with >=40x40px interactive targets */}
                        <td className="col-actions">
                          <div className="counter-action-grid-2x2">
                            {/* Top Row: Key (Credentials) & Wifi (Diagnostics) */}
                            <button
                              type="button"
                              className="counter-action-btn key"
                              title="Counter Credentials & Station Login"
                              aria-label={`Counter credentials for Counter #${c.counterNumber}`}
                              onClick={() => openCredentialsModal(c)}
                            >
                              <Key size={15} />
                            </button>

                            <button
                              type="button"
                              className="counter-action-btn ping"
                              title="Test Network Connection"
                              aria-label={`Test connection for Counter #${c.counterNumber}`}
                              onClick={() => testConnection(c)}
                              disabled={testingId === cId}
                            >
                              {testingId === cId ? (
                                <RefreshCw size={15} className="spin-icon" />
                              ) : (
                                <Wifi size={15} />
                              )}
                            </button>

                            {/* Bottom Row: Edit & Delete */}
                            <button
                              type="button"
                              className="counter-action-btn edit"
                              title="Edit Counter Settings"
                              aria-label={`Edit Counter #${c.counterNumber}`}
                              onClick={() => openEditForm(c)}
                            >
                              <Edit2 size={15} />
                            </button>

                            <button
                              type="button"
                              className="counter-action-btn delete"
                              title="Delete Counter"
                              aria-label={`Delete Counter #${c.counterNumber}`}
                              onClick={() => setCounterToDelete(c)}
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
                    <td colSpan="8">
                      <div className="counter-empty-box">
                        {countersUnavailable ? (
                          <>
                            <div className="empty-icon-shield" style={{ background: '#fef3c7', color: '#d97706' }}>
                              <WifiOff size={32} />
                            </div>
                            <h4 style={{ color: '#92400e' }}>Temporarily unavailable</h4>
                            <p style={{ maxWidth: '440px', margin: '0 auto 16px' }}>
                              Database connection interrupted. Counter desk list is temporarily unavailable.
                              The system is actively trying to reconnect in the background.
                            </p>
                            <button
                              type="button"
                              className="btn-clear-all-filters"
                              onClick={() => loadCounters(false)}
                              style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}
                            >
                              <RefreshCw size={14} /> Retry Connection
                            </button>
                          </>
                        ) : (
                          <>
                            <div className="empty-icon-shield">
                              <Monitor size={32} />
                            </div>
                            <h4>No counters found</h4>
                            <p>
                              {searchTerm || selectedDeptFilter !== 'all' || statusFilter !== 'all'
                                ? 'No counters match the current filters. Try changing your search query or department filter.'
                                : 'No counter desks configured in central database. Click "Add Counter" to create one.'}
                            </p>
                            {(searchTerm || selectedDeptFilter !== 'all' || statusFilter !== 'all') ? (
                              <button
                                type="button"
                                className="btn-clear-all-filters"
                                onClick={() => {
                                  setSearchTerm('');
                                  setSelectedDeptFilter('all');
                                  setStatusFilter('all');
                                }}
                              >
                                Clear All Filters
                              </button>
                            ) : (
                              <button
                                type="button"
                                className="btn-empty-create"
                                onClick={openAddCounterForm}
                              >
                                <Plus size={15} /> Add First Counter
                              </button>
                            )}
                          </>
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

      {/* Add Counter Modal */}
      {showAddForm && (
        <div className="counter-modal-backdrop" onClick={() => setShowAddForm(false)}>
          <div className="counter-modal-sheet" onClick={(e) => e.stopPropagation()}>
            <div className="counter-modal-head">
              <div className="modal-title-group">
                <div className="modal-title-icon blue">
                  <Monitor size={20} color="#ffffff" />
                </div>
                <div>
                  <h3>Add Counter Desk</h3>
                  <span className="modal-subtitle-text">Configure department assignment, desk number, and operator access</span>
                </div>
              </div>
              <button
                type="button"
                className="modal-close-icon-btn"
                onClick={() => setShowAddForm(false)}
                title="Close"
                aria-label="Close modal"
              >
                <X size={18} />
              </button>
            </div>

            <form onSubmit={handleAddCounterSubmit}>
              <div className="counter-modal-body">
                <div className="counter-form-grid">
                  {/* Department */}
                  <div className="counter-input-group full-col">
                    <label className={`counter-label ${newCounter.type !== 'general' ? 'required' : ''}`}>
                      Department Assignment {newCounter.type === 'general' && '(Optional for General)'}
                    </label>
                    <select
                      className="counter-select-input"
                      value={newCounter.department}
                      onChange={(e) => setNewCounter({ ...newCounter, department: e.target.value })}
                      required={newCounter.type !== 'general'}
                    >
                      <option value="">{newCounter.type === 'general' ? '-- All Departments / General --' : '-- Select Department --'}</option>
                      {departments.map(d => (
                        <option key={d._id || d.id} value={d._id || d.id}>{d.name} ({d.code})</option>
                      ))}
                    </select>
                    <small className="counter-help-text">
                      {newCounter.type === 'general'
                        ? 'General counters can serve tokens across all queues'
                        : 'Counter will serve tickets generated for this department queue'}
                    </small>
                  </div>

                  {/* Counter Number */}
                  <div className="counter-input-group">
                    <label className="counter-label">Counter Number</label>
                    <input
                      type="number"
                      className={`counter-text-input ${addFieldErrors.counterNumber ? 'counter-input-error' : ''}`}
                      value={newCounter.counterNumber}
                      onChange={(e) => {
                        setNewCounter({ ...newCounter, counterNumber: e.target.value });
                        if (addFieldErrors.counterNumber) {
                          setAddFieldErrors((prev) => {
                            const next = { ...prev };
                            delete next.counterNumber;
                            return next;
                          });
                        }
                      }}
                      placeholder="Auto-incremented (1, 2, 3...)"
                      min="1"
                      aria-invalid={Boolean(addFieldErrors.counterNumber)}
                      aria-describedby={addFieldErrors.counterNumber ? 'add-counter-number-error' : undefined}
                      disabled={isAdding}
                    />
                    {addFieldErrors.counterNumber ? (
                      <small id="add-counter-number-error" className="counter-field-error" role="alert">
                        {addFieldErrors.counterNumber}
                      </small>
                    ) : (
                      <small className="counter-help-text">Desk number announced to applicants</small>
                    )}
                  </div>

                  {/* Counter Name */}
                  <div className="counter-input-group">
                    <label className="counter-label">Counter Name / Label</label>
                    <input
                      type="text"
                      className="counter-text-input"
                      value={newCounter.name}
                      onChange={(e) => setNewCounter({ ...newCounter, name: e.target.value })}
                      placeholder="e.g. Pharmacy, Reception"
                    />
                    <small className="counter-help-text">Friendly desk name shown on screen</small>
                  </div>

                  {/* Counter Type */}
                  <div className="counter-input-group full-col">
                    <label className="counter-label">Desk Functional Type</label>
                    <select
                      className="counter-select-input"
                      value={newCounter.type}
                      onChange={(e) => setNewCounter({ ...newCounter, type: e.target.value })}
                    >
                      {COUNTER_TYPES.map(t => (
                        <option key={t.value} value={t.value}>{t.label}</option>
                      ))}
                    </select>
                  </div>

                  {/* Operator Username (Optional) */}
                  <div className="counter-input-group">
                    <label className="counter-label">Operator Username (Optional)</label>
                    <input
                      type="text"
                      className={`counter-text-input ${addFieldErrors.username ? 'counter-input-error' : ''}`}
                      value={newCounter.username}
                      onChange={(e) => {
                        setNewCounter({ ...newCounter, username: e.target.value });
                        if (addFieldErrors.username) {
                          setAddFieldErrors((prev) => {
                            const next = { ...prev };
                            delete next.username;
                            return next;
                          });
                        }
                      }}
                      placeholder="Auto-generated (e.g. 2-C01)"
                      aria-invalid={Boolean(addFieldErrors.username)}
                      aria-describedby={addFieldErrors.username ? 'add-counter-username-error' : undefined}
                      disabled={isAdding}
                    />
                    {addFieldErrors.username ? (
                      <small id="add-counter-username-error" className="counter-field-error" role="alert">
                        {addFieldErrors.username}
                      </small>
                    ) : (
                      <small className="counter-help-text">Leave blank to auto-generate from department code</small>
                    )}
                  </div>

                  {/* Operator Password (Optional) */}
                  <div className="counter-input-group">
                    <label className="counter-label">Operator Password (Optional)</label>
                    <div className="creds-copy-input-row">
                      <input
                        type={showNewPassword ? 'text' : 'password'}
                        className="counter-text-input"
                        value={newCounter.password}
                        onChange={(e) => setNewCounter({ ...newCounter, password: e.target.value })}
                        placeholder="Auto-generated secure password"
                        autoComplete="new-password"
                      />
                      <button
                        type="button"
                        className="btn-copy-field"
                        onClick={() => setShowNewPassword((v) => !v)}
                        title={showNewPassword ? 'Hide Password' : 'Show Password'}
                        aria-label={showNewPassword ? 'Hide Password' : 'Show Password'}
                      >
                        {showNewPassword ? <EyeOff size={15} /> : <Eye size={15} />}
                      </button>
                    </div>
                    <small className="counter-help-text">Leave blank to generate random secure password</small>
                  </div>

                  {/* Confirm Password */}
                  <div className="counter-input-group">
                    <label className="counter-label">Confirm Password</label>
                    <div className="creds-copy-input-row">
                      <input
                        type={showNewPasswordConfirm ? 'text' : 'password'}
                        className="counter-text-input"
                        value={newCounter.passwordConfirm}
                        onChange={(e) => setNewCounter({ ...newCounter, passwordConfirm: e.target.value })}
                        placeholder="Re-enter password if set"
                        autoComplete="new-password"
                      />
                      <button
                        type="button"
                        className="btn-copy-field"
                        onClick={() => setShowNewPasswordConfirm((v) => !v)}
                        title={showNewPasswordConfirm ? 'Hide Password Confirmation' : 'Show Password Confirmation'}
                        aria-label={showNewPasswordConfirm ? 'Hide Password Confirmation' : 'Show Password Confirmation'}
                      >
                        {showNewPasswordConfirm ? <EyeOff size={15} /> : <Eye size={15} />}
                      </button>
                    </div>
                    <small className="counter-help-text">Required only when setting a custom password</small>
                  </div>
                </div>
              </div>

              <div className="counter-modal-foot">
                <button
                  type="button"
                  className="btn-modal-cancel"
                  onClick={() => setShowAddForm(false)}
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="btn-modal-submit"
                  disabled={isAdding}
                >
                  {isAdding ? (
                    <><RefreshCw size={15} className="spin-icon" /> Creating Counter...</>
                  ) : (
                    <><Check size={16} /> Create Counter Desk</>
                  )}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Edit Counter Modal */}
      {showEditForm && (
        <div className="counter-modal-backdrop" onClick={() => setShowEditForm(false)}>
          <div className="counter-modal-sheet" onClick={(e) => e.stopPropagation()}>
            <div className="counter-modal-head">
              <div className="modal-title-group">
                <div className="modal-title-icon amber">
                  <Edit2 size={20} color="#ffffff" />
                </div>
                <div>
                  <h3>Edit Counter #{editingCounter.counterNumber}</h3>
                  <span className="modal-subtitle-text">Update desk number, department assignment and status</span>
                </div>
              </div>
              <button
                type="button"
                className="modal-close-icon-btn"
                onClick={() => setShowEditForm(false)}
                title="Close"
                aria-label="Close modal"
              >
                <X size={18} />
              </button>
            </div>

            <form onSubmit={handleSaveEditSubmit}>
              <div className="counter-modal-body">
                <div className="counter-form-grid">
                  {/* Counter Number */}
                  <div className="counter-input-group">
                    <label className="counter-label required">Counter Number</label>
                    <input
                      type="number"
                      className={`counter-text-input ${editFieldErrors.counterNumber ? 'counter-input-error' : ''}`}
                      value={editingCounter.counterNumber}
                      onChange={(e) => {
                        setEditingCounter({ ...editingCounter, counterNumber: e.target.value });
                        if (editFieldErrors.counterNumber) {
                          setEditFieldErrors((prev) => {
                            const next = { ...prev };
                            delete next.counterNumber;
                            return next;
                          });
                        }
                      }}
                      min="1"
                      required
                      aria-invalid={Boolean(editFieldErrors.counterNumber)}
                      aria-describedby={editFieldErrors.counterNumber ? 'edit-counter-number-error' : undefined}
                      disabled={isSavingEdit}
                    />
                    {editFieldErrors.counterNumber && (
                      <small id="edit-counter-number-error" className="counter-field-error" role="alert">
                        {editFieldErrors.counterNumber}
                      </small>
                    )}
                  </div>

                  {/* Counter Name */}
                  <div className="counter-input-group">
                    <label className="counter-label">Counter Name</label>
                    <input
                      type="text"
                      className="counter-text-input"
                      value={editingCounter.name}
                      onChange={(e) => setEditingCounter({ ...editingCounter, name: e.target.value })}
                      placeholder="Counter Name"
                    />
                  </div>

                  {/* Department */}
                  <div className="counter-input-group full-col">
                    <label className={`counter-label ${editingCounter.type !== 'general' ? 'required' : ''}`}>
                      Assigned Department {editingCounter.type === 'general' && '(Optional for General)'}
                    </label>
                    <select
                      className="counter-select-input"
                      value={editingCounter.department}
                      onChange={(e) => setEditingCounter({ ...editingCounter, department: e.target.value })}
                      required={editingCounter.type !== 'general'}
                    >
                      <option value="">{editingCounter.type === 'general' ? '-- All Departments / General --' : '-- Select Department --'}</option>
                      {departments.map(d => (
                        <option key={d._id || d.id} value={d._id || d.id}>{d.name} ({d.code})</option>
                      ))}
                    </select>
                  </div>

                  {/* Counter Type */}
                  <div className="counter-input-group">
                    <label className="counter-label">Counter Type</label>
                    <select
                      className="counter-select-input"
                      value={editingCounter.type}
                      onChange={(e) => setEditingCounter({ ...editingCounter, type: e.target.value })}
                    >
                      {COUNTER_TYPES.map(t => (
                        <option key={t.value} value={t.value}>{t.label}</option>
                      ))}
                    </select>
                  </div>

                  {/* Operator Username Assignment */}
                  <div className="counter-input-group">
                    <label className="counter-label">Operator Username</label>
                    <input
                      type="text"
                      className={`counter-text-input ${editFieldErrors.username ? 'counter-input-error' : ''}`}
                      value={editingCounter.username || ''}
                      onChange={(e) => {
                        setEditingCounter({ ...editingCounter, username: e.target.value });
                        if (editFieldErrors.username) {
                          setEditFieldErrors((prev) => {
                            const next = { ...prev };
                            delete next.username;
                            return next;
                          });
                        }
                      }}
                      placeholder="Assigned operator login"
                      autoComplete="off"
                      aria-invalid={Boolean(editFieldErrors.username)}
                      aria-describedby={editFieldErrors.username ? 'edit-counter-username-error' : undefined}
                      disabled={isSavingEdit}
                    />
                    {editFieldErrors.username ? (
                      <small id="edit-counter-username-error" className="counter-field-error" role="alert">
                        {editFieldErrors.username}
                      </small>
                    ) : (
                      <small className="counter-help-text">Must be unique. Counter UUID and screen links stay unchanged.</small>
                    )}
                  </div>

                  {/* Status */}
                  <div className="counter-input-group">
                    <label className="counter-label">Operational Status</label>
                    <select
                      className="counter-select-input"
                      value={editingCounter.status}
                      onChange={(e) => setEditingCounter({ ...editingCounter, status: e.target.value })}
                    >
                      <option value="active">Active / Available</option>
                      <option value="busy">Busy / Serving</option>
                      <option value="break">On Break</option>
                      <option value="offline">Offline</option>
                      <option value="disabled">Disabled</option>
                    </select>
                  </div>

                  <div className="counter-input-group">
                    <label className="counter-label" htmlFor="counter-patient-theme">Applicant Screen Theme</label>
                    <select
                      id="counter-patient-theme"
                      className="counter-select-input"
                      value={editingCounter.colorTheme || ''}
                      onChange={(e) => setEditingCounter({ ...editingCounter, colorTheme: e.target.value })}
                    >
                      <option value="">Organization theme</option>
                      {DISPLAY_APPEARANCE_OPTIONS.map((opt) => (
                        <option key={opt.value} value={opt.value}>{opt.label}</option>
                      ))}
                    </select>
                    <small className="counter-help-text">Organization theme follows Admin Settings. Light, Dark, Navy, or Teal overrides this counter until Apply to All replaces it.</small>
                  </div>

                  {/* Enabled Toggle Switch */}
                  <div className="counter-input-group full-col">
                    <label className="switch-container">
                      <input
                        type="checkbox"
                        checked={editingCounter.enabled}
                        onChange={(e) => setEditingCounter({ ...editingCounter, enabled: e.target.checked })}
                      />
                      <span className="switch-slider"></span>
                      <div className="switch-label-group">
                        <strong>Desk Enabled Status</strong>
                        <span>When enabled, this counter can call and process applicant tokens</span>
                      </div>
                    </label>
                  </div>

                  {/* Created Date Display in Edit View */}
                  {editingCounter.createdAt && (
                    <div className="counter-input-group full-col counter-created-meta-group">
                      <span className="counter-edit-created-meta">
                        <Clock size={12} /> Station Created: {formatCreatedDate(editingCounter.createdAt)}
                      </span>
                    </div>
                  )}
                </div>
              </div>

              <div className="counter-modal-foot">
                <button
                  type="button"
                  className="btn-modal-cancel"
                  onClick={() => setShowEditForm(false)}
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="btn-modal-submit"
                  disabled={isSavingEdit}
                >
                  {isSavingEdit ? (
                    <><RefreshCw size={15} className="spin-icon" /> Updating...</>
                  ) : (
                    <><Check size={16} /> Save Changes</>
                  )}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Official Credentials Confirmation Dialog */}
      {showCredsModal && credsData && (
        <div className="counter-modal-backdrop" onClick={() => setShowCredsModal(false)}>
          <div className="counter-modal-sheet creds-modal" onClick={(e) => e.stopPropagation()}>
            <div className="counter-modal-head">
              <div className="modal-title-group">
                <div className={`modal-title-icon ${credsData.isNewCreation ? 'emerald' : 'blue'}`}>
                  <CheckCircle2 size={20} color="#ffffff" />
                </div>
                <div>
                  <h3>{credsData.isNewCreation ? 'COUNTER CREATED SUCCESSFULLY' : 'COUNTER STATION CREDENTIALS'}</h3>
                  <span className="modal-subtitle-text">
                    Official Station Credentials & Direct Terminal Access
                  </span>
                </div>
              </div>
              <button
                type="button"
                className="modal-close-icon-btn"
                onClick={() => setShowCredsModal(false)}
                title="Close"
                aria-label="Close modal"
              >
                <X size={18} />
              </button>
            </div>

            <div className="counter-modal-body">
              {/* Orphan Counter Warning Banner */}
              {(credsData.operatorMissing || !credsData.hasOperatorAccount) && (
                <div className="creds-orphan-banner" role="alert">
                  <div className="creds-orphan-banner-icon">
                    <AlertTriangle size={20} color="#d97706" />
                  </div>
                  <div className="creds-orphan-banner-content">
                    <strong className="creds-orphan-banner-title">Operator Account Missing</strong>
                    <p className="creds-orphan-banner-desc">
                      This counter desk has no active operator account assigned. Stored username "{credsData.username || 'user'}" cannot be reset until an operator account is repaired.
                    </p>
                  </div>
                  <button
                    type="button"
                    className="btn-repair-operator-action"
                    onClick={openRepairModal}
                    title="Repair and link operator account"
                  >
                    <Wrench size={14} />
                    <span>Repair Account</span>
                  </button>
                </div>
              )}

              {/* Counter Name & Counter ID Row */}
              <div className="creds-credentials-grid">
                <div className="creds-field-box">
                  <label className="creds-label">Counter</label>
                  <div className="creds-copy-input-row">
                    <input
                      type="text"
                      readOnly
                      className="creds-readonly-input bold-txt"
                      value={credsData.counterName || `Counter ${credsData.counterNumber}`}
                    />
                    <button
                      type="button"
                      className="btn-copy-field"
                      onClick={() => copyToClipboard(credsData.counterName || `Counter ${credsData.counterNumber}`, 'name')}
                      title="Copy Counter Name"
                      aria-label="Copy Counter Name"
                    >
                      {copiedKey === 'name' ? <Check size={15} color="#16a34a" /> : <Copy size={15} />}
                    </button>
                  </div>
                </div>

                <div className="creds-field-box">
                  <label className="creds-label">Counter ID</label>
                  <div className="creds-copy-input-row">
                    <input
                      type="text"
                      readOnly
                      className="creds-readonly-input counter-id-font"
                      value={credsData.counterCode || `C-${String(credsData.counterNumber || 1).padStart(2, '0')}`}
                    />
                    <button
                      type="button"
                      className="btn-copy-field"
                      onClick={() => copyToClipboard(credsData.counterCode || `C-${String(credsData.counterNumber || 1).padStart(2, '0')}`, 'counterId')}
                      title="Copy Counter ID"
                      aria-label="Copy Counter ID"
                    >
                      {copiedKey === 'counterId' ? <Check size={15} color="#16a34a" /> : <Copy size={15} />}
                    </button>
                  </div>
                </div>
              </div>

              {/* Department */}
              <div className="creds-field-box">
                <label className="creds-label">Department</label>
                <div className="creds-copy-input-row">
                  <input
                    type="text"
                    readOnly
                    className="creds-readonly-input"
                    value={credsData.departmentName || 'General Medicine'}
                  />
                </div>
              </div>

              {/* Username & Password */}
              <div className="creds-credentials-grid">
                <div className="creds-field-box">
                  <label className="creds-label">Username</label>
                  <div className="creds-copy-input-row">
                    <input
                      type="text"
                      readOnly
                      className="creds-readonly-input bold-txt"
                      value={credsData.username || ''}
                    />
                    <button
                      type="button"
                      className="btn-copy-field"
                      onClick={() => copyToClipboard(credsData.username, 'username')}
                      title="Copy Username"
                      aria-label="Copy Username"
                    >
                      {copiedKey === 'username' ? <Check size={15} color="#16a34a" /> : <Copy size={15} />}
                    </button>
                  </div>
                </div>

                <div className="creds-field-box">
                  <label className="creds-label">
                    {credsData.password ? 'Operator Password' : 'Password'}
                  </label>
                  <div className="creds-copy-input-row">
                    <input
                      type={(showCredPassword && credsData.password) || (revealNotice && !credsData.password) ? 'text' : 'password'}
                      readOnly
                      className="creds-readonly-input bold-txt"
                      value={credsData.password ? (showCredPassword ? credsData.password : '••••••••••••') : (revealNotice ? 'Current password cannot be retrieved' : '••••••••••••')}
                      title={credsData.password ? (showCredPassword ? 'Stored credential' : 'Password hidden') : (revealNotice || 'Stored password is encrypted')}
                    />
                    <button
                      type="button"
                      className="btn-copy-field"
                      onClick={handleRevealPasswordClick}
                      title={showCredPassword && credsData.password ? 'Hide Password' : (credsData.password ? 'Show Password' : 'Reveal Password')}
                      aria-label={showCredPassword && credsData.password ? 'Hide Password' : (credsData.password ? 'Show Password' : 'Reveal Password')}
                    >
                      {showCredPassword && credsData.password ? <EyeOff size={15} /> : <Eye size={15} />}
                    </button>
                    {credsData.password && showCredPassword && (
                      <button
                        type="button"
                        className="btn-copy-field"
                        onClick={() => copyToClipboard(credsData.password, 'password')}
                        title="Copy Password"
                        aria-label="Copy Password"
                      >
                        {copiedKey === 'password' ? <Check size={15} color="#16a34a" /> : <Copy size={15} />}
                      </button>
                    )}
                  </div>
                  {revealNotice && (
                    <p style={{ margin: '6px 0 0', fontSize: 12, color: '#d97706', fontWeight: 500 }}>
                      ⚠️ {revealNotice}
                    </p>
                  )}
                </div>
              </div>

              {/* Permanent operator login URL (opaque link id — not counter UUID) */}
              <div className="creds-field-box">
                <label className="creds-label">Operator Login Link</label>
                <div className="creds-copy-input-row">
                  <input
                    type="text"
                    readOnly
                    className="creds-readonly-input link-font"
                    value={credsData.loginUrl || ''}
                  />
                  <button
                    type="button"
                    className="btn-copy-field"
                    onClick={() => copyToClipboard(credsData.loginUrl, 'loginUrl')}
                    title="Copy Operator Login Link"
                    aria-label="Copy Operator Login Link"
                  >
                    {copiedKey === 'loginUrl' ? <Check size={15} color="#16a34a" /> : <Copy size={15} />}
                  </button>
                </div>
                <p style={{ margin: '8px 0 0', fontSize: 12, color: '#64748b', lineHeight: 1.4 }}>
                  Permanent desk link mapped to this counter. Credentials are still required. If the server IP changes, redistribute the address — the link id itself persists until reset.
                </p>
                {linkResetNotice && (
                  <p style={{ margin: '8px 0 0', fontSize: 12, color: '#b45309', lineHeight: 1.4 }}>
                    {linkResetNotice}
                  </p>
                )}
                {showLoginQr && credsData.loginUrl && (
                  <div style={{ marginTop: 12, display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 8 }}>
                    <QRCodeSVG value={credsData.loginUrl} size={160} level="M" includeMargin />
                    <span style={{ fontSize: 12, color: '#64748b' }}>Scan to open operator login</span>
                  </div>
                )}
              </div>

              {/* Patient-facing counter screen (UUID-keyed, no credentials) */}
              <div className="creds-field-box">
                <label className="creds-label">Counter Screen URL</label>
                <div className="creds-copy-input-row">
                  <input
                    type="text"
                    readOnly
                    className="creds-readonly-input link-font"
                    value={credsData.patientScreenLink || getPatientScreenUrl(credsData) || ''}
                  />
                  <button
                    type="button"
                    className="btn-copy-field"
                    onClick={() => copyToClipboard(credsData.patientScreenLink || getPatientScreenUrl(credsData), 'patientScreen')}
                    title="Copy Counter Screen URL"
                    aria-label="Copy Counter Screen URL"
                  >
                    {copiedKey === 'patientScreen' ? <Check size={15} color="#16a34a" /> : <Copy size={15} />}
                  </button>
                </div>
              </div>

              {/* Action Buttons Grid */}
              <div className="creds-action-buttons-grid">
                <button
                  type="button"
                  className={`btn-creds-action ${copiedKey === 'all' ? 'active-copied' : ''}`}
                  onClick={copyAllCredentials}
                >
                  {copiedKey === 'all' ? <Check size={15} /> : <Copy size={15} />}
                  <span>{copiedKey === 'all' ? 'COPIED ALL!' : 'COPY ALL'}</span>
                </button>

                <button
                  type="button"
                  className="btn-creds-action secondary"
                  onClick={() => copyToClipboard(credsData.loginUrl, 'loginUrl')}
                >
                  <Copy size={15} />
                  <span>Copy Login Link</span>
                </button>

                <button
                  type="button"
                  className="btn-creds-action secondary"
                  onClick={() => {
                    if (credsData.loginUrl) openExternalUrl(credsData.loginUrl);
                  }}
                >
                  <ExternalLink size={15} />
                  <span>Open Login Link</span>
                </button>

                <button
                  type="button"
                  className={`btn-creds-action secondary ${showLoginQr ? 'active-copied' : ''}`}
                  onClick={() => setShowLoginQr((v) => !v)}
                  disabled={!credsData.loginUrl}
                >
                  <QrCode size={15} />
                  <span>{showLoginQr ? 'Hide QR' : 'Show QR'}</span>
                </button>
              </div>
            </div>

            <div className="counter-modal-foot" style={{ justifyContent: 'space-between' }}>
              <div className="creds-foot-actions">
                {(credsData.operatorMissing || !credsData.hasOperatorAccount) ? (
                  <button
                    type="button"
                    className="btn-repair-operator-foot"
                    onClick={openRepairModal}
                    disabled={isRegenerating || isResettingLink || isRepairing}
                    title="Assign a valid unique operator account to this orphan counter"
                  >
                    <Wrench size={14} />
                    <span>Repair Operator Account</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    className="btn-regenerate-password"
                    onClick={() => setShowResetConfirm(true)}
                    disabled={isRegenerating || isResettingLink}
                  >
                    <Key size={14} />
                    <span>Reset Password</span>
                  </button>
                )}
                <button
                  type="button"
                  className="btn-regenerate-password"
                  onClick={() => setShowResetLinkConfirm(true)}
                  disabled={isRegenerating || isResettingLink}
                  title="Invalidate the current operator login link and issue a new one"
                >
                  <Link2 size={14} />
                  <span>Reset Operator Link</span>
                </button>
                <button
                  type="button"
                  className="btn-open-counter-link"
                  onClick={() => {
                    const targetUrl = credsData.patientScreenLink || getPatientScreenUrl(credsData);
                    if (targetUrl) openExternalUrl(targetUrl);
                  }}
                  title="Open applicant-facing counter screen"
                >
                  <Monitor size={14} />
                  <span>Open Counter Screen</span>
                </button>
              </div>
              <button
                type="button"
                className="btn-modal-done"
                onClick={() => setShowCredsModal(false)}
              >
                DONE
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Admin-only Reset Password confirmation */}
      {showResetConfirm && credsData && (
        <div className="counter-modal-backdrop" onClick={() => !isRegenerating && setShowResetConfirm(false)}>
          <div className="counter-modal-sheet diag-modal" onClick={(e) => e.stopPropagation()} role="dialog" aria-modal="true" aria-labelledby="reset-password-title">
            <div className="counter-modal-head">
              <div className="modal-title-group">
                <div className="modal-title-icon amber">
                  <Key size={20} color="#ffffff" />
                </div>
                <div>
                  <h3 id="reset-password-title">Reset Operator Password?</h3>
                  <span className="modal-subtitle-text">
                    {credsData.counterName || `Counter ${credsData.counterNumber}`} · {credsData.username || 'operator'}
                  </span>
                </div>
              </div>
              <button
                type="button"
                className="modal-close-icon-btn"
                onClick={() => !isRegenerating && setShowResetConfirm(false)}
                disabled={isRegenerating}
                aria-label="Close"
              >
                <X size={18} />
              </button>
            </div>
            <div className="counter-modal-body">
              {(credsData.operatorMissing || !credsData.hasOperatorAccount) ? (
                <div>
                  <div className="repair-error-alert" style={{ marginBottom: 12 }}>
                    <AlertTriangle size={16} color="#d97706" />
                    <span>This counter has no assigned operator account. Password reset requires an existing account.</span>
                  </div>
                  <p style={{ margin: 0, color: '#334155', lineHeight: 1.5 }}>
                    Please use <strong>Repair Operator Account</strong> to create and assign an operator account for Counter {credsData.counterNumber}.
                  </p>
                </div>
              ) : (
                <>
                  <p style={{ margin: 0, color: '#334155', lineHeight: 1.5 }}>
                    You can specify a new password below, or leave it blank to auto-generate a secure random password.
                    The previous password will stop working immediately and active sessions will be revoked.
                  </p>
                  <div style={{ marginTop: 14 }}>
                    <label style={{ display: 'block', fontSize: 13, fontWeight: 600, color: '#1e293b', marginBottom: 6 }}>
                      New Operator Password (Optional)
                    </label>
                    <div className="creds-copy-input-row">
                      <input
                        type={showResetCustomPassword ? 'text' : 'password'}
                        className="counter-text-input"
                        value={resetCustomPassword}
                        onChange={(e) => setResetCustomPassword(e.target.value)}
                        placeholder="Leave blank to auto-generate"
                        autoComplete="new-password"
                      />
                      <button
                        type="button"
                        className="btn-copy-field"
                        onClick={() => setShowResetCustomPassword(v => !v)}
                        title={showResetCustomPassword ? 'Hide Password' : 'Show Password'}
                        aria-label={showResetCustomPassword ? 'Hide Password' : 'Show Password'}
                      >
                        {showResetCustomPassword ? <EyeOff size={15} /> : <Eye size={15} />}
                      </button>
                    </div>
                  </div>
                  <p style={{ margin: '12px 0 0', color: '#64748b', fontSize: 13 }}>
                    Credentials will be securely encrypted in the vault. Counter links and queues remain unchanged.
                  </p>
                </>
              )}
            </div>
            <div className="counter-modal-foot">
              <button
                type="button"
                className="btn-modal-cancel"
                onClick={() => setShowResetConfirm(false)}
                disabled={isRegenerating}
              >
                Cancel
              </button>
              {(credsData.operatorMissing || !credsData.hasOperatorAccount) ? (
                <button
                  type="button"
                  className="btn-modal-submit"
                  onClick={() => {
                    setShowResetConfirm(false);
                    openRepairModal();
                  }}
                >
                  <Wrench size={15} /> Open Repair
                </button>
              ) : (
                <button
                  type="button"
                  className="btn-modal-submit"
                  onClick={resetOperatorPassword}
                  disabled={isRegenerating}
                >
                  {isRegenerating ? (
                    <><RefreshCw size={15} className="spin-icon" /> Resetting...</>
                  ) : (
                    <><Key size={15} /> Confirm Reset</>
                  )}
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Admin-only Repair Operator Account Dialog */}
      {showRepairModal && credsData && (
        <div className="counter-modal-backdrop" onClick={() => !isRepairing && setShowRepairModal(false)}>
          <div className="counter-modal-sheet diag-modal" onClick={(e) => e.stopPropagation()} role="dialog" aria-modal="true" aria-labelledby="repair-operator-title">
            <div className="counter-modal-head">
              <div className="modal-title-group">
                <div className="modal-title-icon amber">
                  <Wrench size={20} color="#ffffff" />
                </div>
                <div>
                  <h3 id="repair-operator-title">Repair Operator Account</h3>
                  <span className="modal-subtitle-text">
                    {credsData.counterName || `Counter ${credsData.counterNumber}`} · {credsData.departmentName || 'General'}
                  </span>
                </div>
              </div>
              <button
                type="button"
                className="modal-close-icon-btn"
                onClick={() => !isRepairing && setShowRepairModal(false)}
                disabled={isRepairing}
                aria-label="Close"
              >
                <X size={18} />
              </button>
            </div>
            <form onSubmit={handleConfirmRepair}>
              <div className="counter-modal-body">
                <p style={{ margin: 0, color: '#334155', lineHeight: 1.5 }}>
                  This counter has no active operator account assigned. Enter a unique username to create and link a fresh operator account. Active and previously deleted accounts are checked to prevent conflicts.
                </p>

                {repairError && (
                  <div className="repair-error-alert" role="alert" style={{ marginTop: 12 }}>
                    <AlertCircle size={16} color="#dc2626" />
                    <span>{repairError}</span>
                  </div>
                )}

                <div style={{ marginTop: 16 }}>
                  <label className="creds-label" htmlFor="repair-operator-username">Operator Username *</label>
                  <input
                    id="repair-operator-username"
                    type="text"
                    className={`qms-form-input ${repairError ? 'has-error' : ''}`}
                    style={{ width: '100%', height: 40, marginTop: 6, boxSizing: 'border-box' }}
                    value={repairUsername}
                    onChange={(e) => {
                      setRepairUsername(e.target.value);
                      if (repairError) setRepairError(null);
                    }}
                    placeholder="Enter unique username (e.g. OPD-C02)"
                    disabled={isRepairing}
                    autoFocus
                  />
                  <span style={{ fontSize: 12, color: '#64748b', marginTop: 4, display: 'block' }}>
                    Counter UUID, desk configuration, and applicant-screen links will be preserved.
                  </span>
                </div>

                <div style={{ marginTop: 14 }}>
                  <label className="creds-label" htmlFor="repair-operator-password">Password (Optional)</label>
                  <input
                    id="repair-operator-password"
                    type="password"
                    className="qms-form-input"
                    style={{ width: '100%', height: 40, marginTop: 6, boxSizing: 'border-box' }}
                    value={repairPassword}
                    onChange={(e) => setRepairPassword(e.target.value)}
                    placeholder="Leave blank to auto-generate secure password"
                    disabled={isRepairing}
                  />
                  <span style={{ fontSize: 12, color: '#64748b', marginTop: 4, display: 'block' }}>
                    If blank, a temporary cryptographically secure password will be generated and shown once.
                  </span>
                </div>
              </div>

              <div className="counter-modal-foot">
                <button
                  type="button"
                  className="btn-modal-cancel"
                  onClick={() => setShowRepairModal(false)}
                  disabled={isRepairing}
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="btn-modal-submit"
                  disabled={isRepairing || !repairUsername.trim()}
                >
                  {isRepairing ? (
                    <><RefreshCw size={15} className="spin-icon" /> Repairing...</>
                  ) : (
                    <><Wrench size={15} /> Confirm & Repair Account</>
                  )}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Admin-only Reset Operator Link confirmation */}
      {showResetLinkConfirm && credsData && (
        <div className="counter-modal-backdrop" onClick={() => !isResettingLink && setShowResetLinkConfirm(false)}>
          <div className="counter-modal-sheet diag-modal" onClick={(e) => e.stopPropagation()} role="dialog" aria-modal="true" aria-labelledby="reset-link-title">
            <div className="counter-modal-head">
              <div className="modal-title-group">
                <div className="modal-title-icon amber">
                  <Link2 size={20} color="#ffffff" />
                </div>
                <div>
                  <h3 id="reset-link-title">Reset Operator Link?</h3>
                  <span className="modal-subtitle-text">
                    {credsData.counterName || `Counter ${credsData.counterNumber}`} · {credsData.username || 'operator'}
                  </span>
                </div>
              </div>
              <button
                type="button"
                className="modal-close-icon-btn"
                onClick={() => !isResettingLink && setShowResetLinkConfirm(false)}
                disabled={isResettingLink}
                aria-label="Close"
              >
                <X size={18} />
              </button>
            </div>
            <div className="counter-modal-body">
              <p style={{ margin: 0, color: '#334155', lineHeight: 1.5 }}>
                A new operator login link will be generated. The previous link will stop working immediately.
                Counter UUID, queue state, account credentials, and the applicant-screen link are preserved.
              </p>
              <p style={{ margin: '12px 0 0', color: '#b45309', fontSize: 13, lineHeight: 1.45 }}>
                Resetting the link alone does not revoke existing authenticated sessions. Use Reset Password if you need to force re-login.
              </p>
            </div>
            <div className="counter-modal-foot">
              <button
                type="button"
                className="btn-modal-cancel"
                onClick={() => setShowResetLinkConfirm(false)}
                disabled={isResettingLink}
              >
                Cancel
              </button>
              <button
                type="button"
                className="btn-modal-submit"
                onClick={resetOperatorLoginLink}
                disabled={isResettingLink}
              >
                {isResettingLink ? (
                  <><RefreshCw size={15} className="spin-icon" /> Resetting...</>
                ) : (
                  <><Link2 size={15} /> Confirm Reset Link</>
                )}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Connection Test Result Modal */}
      {testResult && (
        <div className="counter-modal-backdrop" onClick={() => setTestResult(null)}>
          <div className="counter-modal-sheet diag-modal" onClick={(e) => e.stopPropagation()}>
            <div className="counter-modal-head">
              <div className="modal-title-group">
                <div className={`modal-title-icon ${testResult.success ? 'emerald' : 'red'}`}>
                  {testResult.success ? <Wifi size={20} color="#ffffff" /> : <WifiOff size={20} color="#ffffff" />}
                </div>
                <div>
                  <h3>Counter Diagnostic Result</h3>
                  <span className="modal-subtitle-text">Real-time socket and HTTP connection status</span>
                </div>
              </div>
              <button
                type="button"
                className="modal-close-icon-btn"
                onClick={() => setTestResult(null)}
                title="Close"
                aria-label="Close modal"
              >
                <X size={18} />
              </button>
            </div>

            <div className="diag-modal-body">
              {testResult.success ? (
                <div className="diag-success-content">
                  <div className="diag-status-avatar success">
                    <Check size={28} />
                  </div>
                  <h4>Counter Connection Healthy</h4>
                  <div className="diag-details-table">
                    <div className="diag-row">
                      <span>Desk:</span>
                      <strong>{testResult.counterName} (#{testResult.counterNumber})</strong>
                    </div>
                    <div className="diag-row">
                      <span>Department:</span>
                      <strong>{testResult.department || testResult.departmentName || '—'}</strong>
                    </div>
                    <div className="diag-row">
                      <span>Status:</span>
                      <strong className="emerald-txt">{testResult.status?.toUpperCase()}</strong>
                    </div>
                    <div className="diag-row">
                      <span>Username:</span>
                      <code>{testResult.username || '—'}</code>
                    </div>
                  </div>
                </div>
              ) : (
                <div className="diag-error-content">
                  <div className="diag-status-avatar error">
                    <AlertTriangle size={28} />
                  </div>
                  <h4>Connection Diagnostic Failed</h4>
                  <p className="diag-error-msg">
                    {testResult.error || 'Server could not ping counter socket service'}
                  </p>
                </div>
              )}
            </div>

            <div className="counter-modal-foot" style={{ justifyContent: 'center' }}>
              <button
                type="button"
                className="btn-modal-cancel"
                onClick={() => setTestResult(null)}
              >
                Dismiss
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Delete Confirmation Modal */}
      {counterToDelete && (
        <div className="counter-modal-backdrop" onClick={() => setCounterToDelete(null)}>
          <div className="counter-modal-sheet delete-dialog" onClick={(e) => e.stopPropagation()}>
            <div className="delete-dialog-head">
              <div className="delete-warning-icon">
                <AlertTriangle size={24} />
              </div>
              <div>
                <h3>Delete Counter #{counterToDelete.counterNumber}?</h3>
                <span className="delete-dialog-sub">Soft deletion preserving historical records</span>
              </div>
            </div>

            <div className="delete-dialog-body">
              <p>
                Are you sure you want to delete <strong>{counterToDelete.name || `Counter #${counterToDelete.counterNumber}`}</strong>?
              </p>
              <div className="delete-consequences-box">
                <ul>
                  <li>The desk will be deactivated and removed from active calling station lists.</li>
                  <li>All past applicant consultation and token records remain preserved in analytics.</li>
                </ul>
              </div>
            </div>

            <div className="counter-modal-foot delete-foot">
              <button
                type="button"
                className="btn-modal-cancel"
                onClick={() => setCounterToDelete(null)}
                disabled={isDeleting}
              >
                Cancel
              </button>
              <button
                type="button"
                className="btn-confirm-delete"
                onClick={confirmDeleteCounter}
                disabled={isDeleting}
              >
                {isDeleting ? (
                  <><RefreshCw size={15} className="spin-icon" /> Deleting...</>
                ) : (
                  <><Trash2 size={15} /> Yes, Delete Counter</>
                )}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Counter Inspection Popup */}
      {selectedCounterPopup && (
        <CounterPopup 
          counter={selectedCounterPopup} 
          onClose={() => setSelectedCounterPopup(null)} 
        />
      )}
    </div>
  );
};

export default CounterManagement;
