import React, { useState, useEffect, useCallback, useMemo } from 'react';
import {
  Users,
  UserCheck,
  UserX,
  UserPlus,
  Shield,
  ShieldCheck,
  Search,
  RotateCcw,
  RefreshCw,
  Edit2,
  Trash2,
  KeyRound,
  Eye,
  EyeOff,
  CheckCircle2,
  XCircle,
  AlertTriangle,
  AlertCircle,
  Lock,
  Unlock,
  Building2,
  Monitor,
  Tv,
  Ticket,
  Copy,
  Check,
  ExternalLink,
  ChevronLeft,
  ChevronRight,
  LayoutGrid,
  List,
  SlidersHorizontal,
  Sparkles,
  FileSpreadsheet,
  Link2,
  Unlink,
  Pill,
  QrCode,
  Network,
  Globe,
  ChevronDown
} from 'lucide-react';
import { QRCodeSVG } from 'qrcode.react';
import { authService } from '../services/authService';
import { adminService } from '../services/adminService';
import { apiService } from '../services/apiService';
import { useSocket } from '../context/SocketContext';
import {
  buildAccountAccessLinks,
  buildAdvertisedOrigins,
  assertNoCredentialsInUrl
} from '../utils/advertisedServerUrl';
import '../styles/UserManagement.css';

import {
  PASSWORD_POLICY,
  isGenuinelyEmpty,
  validatePasswordPolicy,
  validateUserForm,
  buildCreateUserPayload,
  buildUpdateUserPayload,
  validateResetPassword,
  buildResetPasswordPayload
} from '../utils/userValidation';

export {
  PASSWORD_POLICY,
  isGenuinelyEmpty,
  validatePasswordPolicy,
  validateUserForm,
  buildCreateUserPayload,
  buildUpdateUserPayload,
  validateResetPassword,
  buildResetPasswordPayload
};

const ROLES_CONFIG = {
  admin: {
    label: 'Administrator',
    icon: ShieldCheck,
    color: '#059669',
    bgColor: '#ecfdf5',
    borderColor: '#a7f3d0',
    description: 'Full administrative access across all system modules, configurations, and reports.',
    defaultPermissions: {
      canGenerateTickets: true,
      canCallTokens: true,
      canManageCounters: true,
      canViewReports: true
    }
  },
  operator: {
    label: 'Counter Operator',
    icon: UserCheck,
    color: '#0284c7',
    bgColor: '#eff6ff',
    borderColor: '#bfdbfe',
    description: 'Operates service counters to call, serve, transfer, and complete applicant tickets.',
    defaultPermissions: {
      canGenerateTickets: false,
      canCallTokens: true,
      canManageCounters: false,
      canViewReports: false
    }
  },
  counter: {
    label: 'Counter Terminal',
    icon: Monitor,
    color: '#0284c7',
    bgColor: '#eff6ff',
    borderColor: '#bfdbfe',
    description: 'Dedicated counter terminal account bound to a physical service station.',
    defaultPermissions: {
      canGenerateTickets: false,
      canCallTokens: true,
      canManageCounters: false,
      canViewReports: false
    }
  },
  reception: {
    label: 'Receptionist',
    icon: Users,
    color: '#db2777',
    bgColor: '#fdf2f8',
    borderColor: '#fbcfe8',
    description: 'Front desk staff handling applicant triage, ticket issuance, and queue guidance.',
    defaultPermissions: {
      canGenerateTickets: true,
      canCallTokens: false,
      canManageCounters: false,
      canViewReports: true
    }
  },
  dispenser: {
    label: 'Ticket Dispenser',
    icon: Ticket,
    color: '#ea580c',
    bgColor: '#fff7ed',
    borderColor: '#fed7aa',
    description: 'Self-service kiosk or physical dispenser terminal account for ticket creation.',
    defaultPermissions: {
      canGenerateTickets: true,
      canCallTokens: false,
      canManageCounters: false,
      canViewReports: false
    }
  },
  display: {
    label: 'Display Screen',
    icon: Tv,
    color: '#7c3aed',
    bgColor: '#f5f3ff',
    borderColor: '#ddd6fe',
    description: 'Waiting area TV or secondary counter screen account for calling visual announcements.',
    defaultPermissions: {
      canGenerateTickets: false,
      canCallTokens: false,
      canManageCounters: false,
      canViewReports: false
    }
  }
};

const PERMISSIONS_LIST = [
  {
    key: 'canGenerateTickets',
    label: 'Generate Tickets',
    description: 'Issue new applicant queue numbers and print tickets',
    icon: Ticket
  },
  {
    key: 'canCallTokens',
    label: 'Call & Serve Tokens',
    description: 'Call next tickets, recall, serve, and complete service',
    icon: Monitor
  },
  {
    key: 'canManageCounters',
    label: 'Manage Counters',
    description: 'Configure counters and reassign queues',
    icon: SlidersHorizontal
  },
  {
    key: 'canViewReports',
    label: 'View Analytics & Reports',
    description: 'Access applicant wait times, throughput, and audit logs',
    icon: FileSpreadsheet
  }
];

const formatActivityDate = (dateString) => {
  if (!dateString) return '—';
  const d = new Date(dateString);
  if (isNaN(d.getTime())) return '—';
  const day = String(d.getDate()).padStart(2, '0');
  const monthNames = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sept', 'Oct', 'Nov', 'Dec'];
  const month = monthNames[d.getMonth()];
  const hours = String(d.getHours()).padStart(2, '0');
  const mins = String(d.getMinutes()).padStart(2, '0');
  return `${day} ${month}, ${hours}:${mins}`;
};

const formatPermissionsText = (perms) => {
  if (!perms) return '—';
  const labels = [];
  if (perms.canGenerateTickets) labels.push('Tickets');
  if (perms.canCallTokens) labels.push('Call');
  if (perms.canManageCounters) labels.push('Counters');
  if (perms.canViewReports) labels.push('Reports');
  return labels.length > 0 ? labels.join(' / ') : '—';
};

const UserManagement = () => {
  const socket = useSocket();
  const [users, setUsers] = useState([]);
  const [counters, setCounters] = useState([]);
  const [departments, setDepartments] = useState([]);
  const [loading, setLoading] = useState(true);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [notification, setNotification] = useState(null);

  // Search & Filter state
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedRoleFilter, setSelectedRoleFilter] = useState('all');
  const [selectedDeptFilter, setSelectedDeptFilter] = useState('all');
  const [selectedStatusFilter, setSelectedStatusFilter] = useState('all');
  const [selectedCounterFilter, setSelectedCounterFilter] = useState('all');
  const [roleSegmentTab, setRoleSegmentTab] = useState('all');

  // View & Table options
  const [viewMode, setViewMode] = useState('table');
  const [tableDensity, setTableDensity] = useState('normal');
  const [sortField, setSortField] = useState('username');
  const [sortDirection, setSortDirection] = useState('asc');
  const [currentPage, setCurrentPage] = useState(1);
  const [pageSize, setPageSize] = useState(10);

  // Modals state
  const [showFormModal, setShowFormModal] = useState(false);
  const [editingUser, setEditingUser] = useState(null);
  const [resetPasswordUser, setResetPasswordUser] = useState(null);
  const [deletingUser, setDeletingUser] = useState(null);
  const [unlinkingUser, setUnlinkingUser] = useState(null);
  const [statusConfirmUser, setStatusConfirmUser] = useState(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [copiedLoginUrl, setCopiedLoginUrl] = useState(null);
  const [formErrors, setFormErrors] = useState({});
  const [resetPasswordError, setResetPasswordError] = useState(null);

  // LAN advertisement for shareable account access links (never derive from localhost origin)
  const [networkInfo, setNetworkInfo] = useState(null);
  const [selectedLanIp, setSelectedLanIp] = useState('');
  const [networkWarning, setNetworkWarning] = useState(null);
  const [activeQrModal, setActiveQrModal] = useState(null);

  // Form State
  const [formData, setFormData] = useState({
    username: '',
    password: '',
    role: 'operator',
    counterId: '',
    departmentId: '',
    permissions: {
      canGenerateTickets: false,
      canCallTokens: true,
      canManageCounters: false,
      canViewReports: false
    }
  });
  const [showPassword, setShowPassword] = useState(false);

  // Reset Password Modal Form State
  const [newPassword, setNewPassword] = useState('');
  const [showNewPassword, setShowNewPassword] = useState(false);
  const [copiedPassword, setCopiedPassword] = useState(false);

  const showToast = useCallback((message, type = 'success') => {
    setNotification({ message, type, id: Date.now() });
  }, []);

  useEffect(() => {
    if (notification) {
      const timer = setTimeout(() => {
        setNotification(null);
      }, 4500);
      return () => clearTimeout(timer);
    }
  }, [notification]);

  // Load Users from authoritative backend
  const loadUsers = useCallback(async (isManual = false) => {
    try {
      if (isManual) setIsRefreshing(true);
      else setLoading(true);

      const filters = {};
      if (searchQuery.trim()) filters.search = searchQuery.trim();
      if (selectedRoleFilter !== 'all') filters.role = selectedRoleFilter;
      if (selectedDeptFilter !== 'all') filters.departmentId = selectedDeptFilter;
      if (selectedStatusFilter === 'active') filters.status = 'active';
      if (selectedStatusFilter === 'disabled') filters.status = 'disabled';

      const result = await authService.getUsers(filters);
      if (result && result.success) {
        setUsers(result.users || []);
      }
    } catch (error) {
      console.error('Error loading users:', error);
      showToast(error.message || 'Failed to fetch user accounts', 'error');
    } finally {
      setLoading(false);
      if (isManual) {
        setTimeout(() => setIsRefreshing(false), 300);
      }
    }
  }, [searchQuery, selectedRoleFilter, selectedDeptFilter, selectedStatusFilter, showToast]);

  const loadCounters = useCallback(async () => {
    try {
      const countersData = await adminService.getCounters();
      setCounters(Array.isArray(countersData) ? countersData : []);
    } catch (error) {
      console.error('Error loading counters:', error);
    }
  }, []);

  const loadDepartments = useCallback(async () => {
    try {
      const departmentsData = await adminService.getDepartments();
      setDepartments(Array.isArray(departmentsData) ? departmentsData : []);
    } catch (error) {
      console.error('Error loading departments:', error);
    }
  }, []);

  const loadNetworkInfo = useCallback(async () => {
    try {
      const data = await apiService.get('/system/network-info');
      if (data && (data.success || data.serverIP || data.primaryIp || data.baseUrl)) {
        setNetworkInfo(data);
        const origins = buildAdvertisedOrigins(data);
        if (origins.hasLan) {
          setNetworkWarning(null);
          setSelectedLanIp((prev) => {
            if (!prev) return origins.lanIp || '';
            if (origins.interfaces.length > 0 && !origins.interfaces.some((i) => i.address === prev)) {
              return origins.primaryIp || origins.interfaces[0].address || '';
            }
            return prev;
          });
        } else {
          setNetworkWarning(
            'No usable LAN IPv4 address was detected. Account links will use localhost until a Wi-Fi or Ethernet address is available.'
          );
        }
      } else {
        setNetworkWarning('Could not resolve the QMS LAN address. Localhost links remain available on this PC only.');
      }
    } catch (error) {
      console.error('Error loading network info for account links:', error);
      setNetworkWarning(
        'Could not resolve the QMS LAN address. Localhost links remain available on this PC only.'
      );
    }
  }, []);

  useEffect(() => {
    loadCounters();
    loadDepartments();
    loadNetworkInfo();
  }, [loadCounters, loadDepartments, loadNetworkInfo]);

  useEffect(() => {
    loadUsers();
  }, [loadUsers]);

  // Refresh advertised LAN address periodically and when the browser reports online again.
  useEffect(() => {
    const refresh = () => { loadNetworkInfo(); };
    const intervalId = setInterval(refresh, 30000);
    window.addEventListener('online', refresh);
    return () => {
      clearInterval(intervalId);
      window.removeEventListener('online', refresh);
    };
  }, [loadNetworkInfo]);

  // Real-time synchronization over Socket.IO
  useEffect(() => {
    if (!socket) return;

    const handleUserUpdate = () => {
      loadUsers(false);
    };

    const handleCounterUpdate = () => {
      loadCounters();
    };

    const handleDeptUpdate = () => {
      loadDepartments();
    };

    socket.on('user-created', handleUserUpdate);
    socket.on('user-updated', handleUserUpdate);
    socket.on('user-deleted', handleUserUpdate);
    socket.on('user-status-changed', handleUserUpdate);
    socket.on('counter-created', handleCounterUpdate);
    socket.on('counter-updated', handleCounterUpdate);
    socket.on('counter-deleted', handleCounterUpdate);
    socket.on('departments-updated', handleDeptUpdate);

    return () => {
      socket.off('user-created', handleUserUpdate);
      socket.off('user-updated', handleUserUpdate);
      socket.off('user-deleted', handleUserUpdate);
      socket.off('user-status-changed', handleUserUpdate);
      socket.off('counter-created', handleCounterUpdate);
      socket.off('counter-updated', handleCounterUpdate);
      socket.off('counter-deleted', handleCounterUpdate);
      socket.off('departments-updated', handleDeptUpdate);
    };
  }, [socket, loadUsers, loadCounters, loadDepartments]);

  // Derived Summary KPI Stats
  const metrics = useMemo(() => {
    const total = users.length;
    const active = users.filter(u => u.isActive !== false && u.is_active !== false).length;
    const disabled = total - active;
    const admins = users.filter(u => u.role === 'admin').length;
    const counterAssigned = users.filter(u => u.counter_id || u.counterId || u.counter).length;
    const totalCounters = counters.length;

    return {
      total,
      active,
      disabled,
      admins,
      counterAssigned,
      totalCounters
    };
  }, [users, counters]);

  // Filtered & Sorted Users
  const filteredUsers = useMemo(() => {
    return users.filter(user => {
      // Segment tab filter
      if (roleSegmentTab === 'admin' && user.role !== 'admin') return false;
      if (roleSegmentTab === 'counter' && !['counter', 'operator'].includes(user.role)) return false;
      if (roleSegmentTab === 'reception' && user.role !== 'reception') return false;
      if (roleSegmentTab === 'kiosks' && !['dispenser', 'display'].includes(user.role)) return false;
      if (roleSegmentTab === 'disabled' && (user.isActive !== false && user.is_active !== false)) return false;

      // Dropdown role filter
      if (selectedRoleFilter !== 'all' && user.role !== selectedRoleFilter) return false;

      // Dropdown department filter
      if (selectedDeptFilter !== 'all') {
        const deptId = user.department_id || user.departmentId || user.department?._id || user.department?.id || (typeof user.department === 'string' ? user.department : null);
        if (deptId !== selectedDeptFilter) return false;
      }

      // Dropdown status filter
      if (selectedStatusFilter === 'active' && (user.isActive === false || user.is_active === false)) return false;
      if (selectedStatusFilter === 'disabled' && (user.isActive !== false && user.is_active !== false)) return false;

      // Dropdown counter filter
      if (selectedCounterFilter === 'assigned') {
        const hasCounter = !!(user.counter_id || user.counterId || user.counter);
        if (!hasCounter) return false;
      }
      if (selectedCounterFilter === 'unassigned') {
        const hasCounter = !!(user.counter_id || user.counterId || user.counter);
        if (hasCounter) return false;
      }

      // Live search filter
      if (searchQuery.trim()) {
        const q = searchQuery.toLowerCase().trim();
        const usernameMatch = user.username?.toLowerCase().includes(q);
        const roleMatch = user.role?.toLowerCase().includes(q) || ROLES_CONFIG[user.role]?.label.toLowerCase().includes(q);
        const deptName = typeof user.department === 'object' ? user.department?.name : '';
        const deptMatch = deptName?.toLowerCase().includes(q);
        const counterNum = typeof user.counter === 'object' ? String(user.counter?.counterNumber || '') : String(user.counter || '');
        const counterMatch = counterNum.toLowerCase().includes(q) || `counter ${counterNum}`.includes(q);
        if (!usernameMatch && !roleMatch && !deptMatch && !counterMatch) return false;
      }

      return true;
    }).sort((a, b) => {
      let valA = a[sortField];
      let valB = b[sortField];

      if (sortField === 'username') {
        valA = (a.username || '').toLowerCase();
        valB = (b.username || '').toLowerCase();
      } else if (sortField === 'role') {
        valA = (a.role || '').toLowerCase();
        valB = (b.role || '').toLowerCase();
      } else if (sortField === 'status') {
        valA = a.isActive !== false ? 1 : 0;
        valB = b.isActive !== false ? 1 : 0;
      } else if (sortField === 'lastLogin') {
        valA = a.lastLogin ? new Date(a.lastLogin).getTime() : 0;
        valB = b.lastLogin ? new Date(b.lastLogin).getTime() : 0;
      }

      if (valA < valB) return sortDirection === 'asc' ? -1 : 1;
      if (valA > valB) return sortDirection === 'asc' ? 1 : -1;
      return 0;
    });
  }, [
    users,
    roleSegmentTab,
    selectedRoleFilter,
    selectedDeptFilter,
    selectedStatusFilter,
    selectedCounterFilter,
    searchQuery,
    sortField,
    sortDirection
  ]);

  // Pagination calculation
  const totalPages = Math.max(1, Math.ceil(filteredUsers.length / pageSize));
  const paginatedUsers = useMemo(() => {
    const startIndex = (currentPage - 1) * pageSize;
    return filteredUsers.slice(startIndex, startIndex + pageSize);
  }, [filteredUsers, currentPage, pageSize]);

  const handleSort = (field) => {
    if (sortField === field) {
      setSortDirection(prev => prev === 'asc' ? 'desc' : 'asc');
    } else {
      setSortField(field);
      setSortDirection('asc');
    }
  };

  // Generate secure password helper
  const generateRandomPassword = () => {
    const upper = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
    const lower = 'abcdefghijkmnopqrstuvwxyz';
    const numbers = '23456789';
    const symbols = '!@#$%&*';
    let password = '';
    password += upper.charAt(Math.floor(Math.random() * upper.length));
    password += lower.charAt(Math.floor(Math.random() * lower.length));
    password += numbers.charAt(Math.floor(Math.random() * numbers.length));
    password += symbols.charAt(Math.floor(Math.random() * symbols.length));
    const all = upper + lower + numbers + symbols;
    for (let i = 4; i < 10; i++) {
      password += all.charAt(Math.floor(Math.random() * all.length));
    }
    return password.split('').sort(() => 0.5 - Math.random()).join('');
  };

  // Password strength calculator
  const getPasswordStrength = (pass) => {
    if (!pass) return { score: 0, text: 'Empty', color: '#cbd5e1' };
    let score = 0;
    if (pass.length >= 6) score++;
    if (pass.length >= 8) score++;
    if (/[A-Z]/.test(pass)) score++;
    if (/[0-9]/.test(pass)) score++;
    if (/[^A-Za-z0-9]/.test(pass)) score++;

    if (score <= 2) return { score: 1, text: 'Weak', color: '#ef4444' };
    if (score <= 3) return { score: 2, text: 'Fair', color: '#f59e0b' };
    if (score <= 4) return { score: 3, text: 'Good', color: '#3b82f6' };
    return { score: 4, text: 'Strong', color: '#10b981' };
  };

  // Create User Handler
  const handleCreateUser = async () => {
    const validation = validateUserForm(formData, false);
    if (!validation.isValid) {
      setFormErrors(validation.errors);
      const firstError = validation.errors.password || validation.errors.username || validation.errors.counterId;
      if (firstError) showToast(firstError, 'error');
      return;
    }
    setFormErrors({});

    try {
      setIsSubmitting(true);
      const payload = buildCreateUserPayload(formData);
      const result = await authService.createUser(payload);
      if (result && result.success) {
        setShowFormModal(false);
        resetForm();
        loadUsers(false);
        showToast(`User account '${result.user?.username}' created successfully!`);
      }
    } catch (error) {
      console.error('Error creating user:', error);
      showToast(error.message || 'Failed to create user', 'error');
    } finally {
      setIsSubmitting(false);
    }
  };

  // Update User Handler
  const handleUpdateUser = async () => {
    if (!editingUser) return;
    const validation = validateUserForm(formData, true);
    if (!validation.isValid) {
      setFormErrors(validation.errors);
      const firstError = validation.errors.password || validation.errors.username || validation.errors.counterId;
      if (firstError) showToast(firstError, 'error');
      return;
    }
    setFormErrors({});

    try {
      setIsSubmitting(true);
      const userId = editingUser._id || editingUser.id;
      const payload = buildUpdateUserPayload(formData);

      const result = await authService.updateUser(userId, payload);
      if (result && result.success) {
        setShowFormModal(false);
        setEditingUser(null);
        resetForm();
        loadUsers(false);
        showToast(`User '${result.user?.username}' updated successfully!`);
      }
    } catch (error) {
      console.error('Error updating user:', error);
      showToast(error.message || 'Failed to update user', 'error');
    } finally {
      setIsSubmitting(false);
    }
  };

  // Toggle Active Status Handler
  const handleToggleStatus = async (user) => {
    try {
      const userId = user._id || user.id;
      const currentActive = user.isActive !== false && user.is_active !== false;
      const newStatus = !currentActive;

      // Optimistic update
      setUsers(prev => prev.map(u => {
        if ((u._id || u.id) === userId) {
          return { ...u, isActive: newStatus, is_active: newStatus };
        }
        return u;
      }));

      const result = await authService.toggleUserStatus(userId, newStatus);
      if (result && result.success) {
        showToast(`User '${user.username}' is now ${newStatus ? 'Enabled' : 'Disabled'}.`);
      } else {
        loadUsers(false);
      }
    } catch (error) {
      console.error('Error toggling status:', error);
      loadUsers(false);
      showToast(error.message || 'Failed to toggle account status', 'error');
    } finally {
      setStatusConfirmUser(null);
    }
  };

  // Reset Password Handler
  const handleResetPassword = async () => {
    if (!resetPasswordUser) return;
    const validation = validateResetPassword(newPassword);
    if (!validation.isValid) {
      setResetPasswordError(validation.error);
      showToast(validation.error, 'error');
      return;
    }
    setResetPasswordError(null);

    try {
      setIsSubmitting(true);
      const userId = resetPasswordUser._id || resetPasswordUser.id;
      const payload = buildResetPasswordPayload(newPassword);
      const result = await authService.resetUserPassword(userId, payload.password);
      if (result && result.success) {
        setResetPasswordUser(null);
        setNewPassword('');
        setResetPasswordError(null);
        showToast(`Password for '${resetPasswordUser.username}' has been reset successfully!`);
      }
    } catch (error) {
      console.error('Error resetting password:', error);
      showToast(error.message || 'Failed to reset password', 'error');
    } finally {
      setIsSubmitting(false);
    }
  };

  // Confirm Delete Handler
  const handleConfirmDelete = async () => {
    if (!deletingUser) return;
    try {
      setIsSubmitting(true);
      const userId = deletingUser._id || deletingUser.id;
      const result = await authService.deleteUser(userId);
      if (result && result.success) {
        setDeletingUser(null);
        loadUsers(false);
        showToast(`User '${deletingUser.username}' deleted safely.`);
      }
    } catch (error) {
      console.error('Error deleting user:', error);
      showToast(error.message || 'Failed to delete user', 'error');
    } finally {
      setIsSubmitting(false);
    }
  };

  // Unlink Counter Terminal Handler
  const handleConfirmUnlink = async () => {
    if (!unlinkingUser) return;
    try {
      setIsSubmitting(true);
      const userId = unlinkingUser._id || unlinkingUser.id;
      const payload = {
        username: unlinkingUser.username,
        role: unlinkingUser.role,
        counterId: null,
        departmentId: unlinkingUser.department_id || unlinkingUser.departmentId || unlinkingUser.department?.id || null,
        permissions: unlinkingUser.permissions || {}
      };

      const result = await authService.updateUser(userId, payload);
      if (result && result.success) {
        setUnlinkingUser(null);
        loadUsers(false);
        loadCounters();
        showToast(`Counter terminal unlinked from account '${unlinkingUser.username}'.`);
      }
    } catch (error) {
      console.error('Error unlinking counter:', error);
      showToast(error.message || 'Failed to unlink counter', 'error');
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleEditUser = (user) => {
    setEditingUser(user);
    setFormErrors({});
    const userRole = user.role || 'operator';
    const defaultRolePerms = ROLES_CONFIG[userRole]?.defaultPermissions || {};

    setFormData({
      username: user.username || '',
      password: '',
      role: userRole,
      counterId: user.counter_id || user.counterId || user.counter?._id || user.counter?.id || (typeof user.counter === 'string' ? user.counter : ''),
      departmentId: user.department_id || user.departmentId || user.department?._id || user.department?.id || (typeof user.department === 'string' ? user.department : ''),
      permissions: {
        ...defaultRolePerms,
        ...(user.permissions || {})
      }
    });
    setShowPassword(false);
    setShowFormModal(true);
  };

  const resetForm = () => {
    setFormErrors({});
    setFormData({
      username: '',
      password: '',
      role: 'operator',
      counterId: '',
      departmentId: '',
      permissions: {
        canGenerateTickets: false,
        canCallTokens: true,
        canManageCounters: false,
        canViewReports: false
      }
    });
    setEditingUser(null);
    setShowPassword(false);
  };

  const advertisedOrigins = useMemo(
    () => buildAdvertisedOrigins(networkInfo, { selectedIp: selectedLanIp || undefined }),
    [networkInfo, selectedLanIp]
  );

  /** Build LAN + local account access links from server-advertised address (not browser localhost). */
  const getAccountAccessLinks = useCallback((user) => {
    return buildAccountAccessLinks(user, networkInfo, { selectedIp: selectedLanIp || undefined });
  }, [networkInfo, selectedLanIp]);

  /** Default shareable link — LAN when available. Kept as getComponentLoginUrl for existing call sites. */
  const getComponentLoginUrl = useCallback((user) => {
    const links = getAccountAccessLinks(user);
    return links.shareUrl;
  }, [getAccountAccessLinks]);

  const copyToClipboard = (text, id = null) => {
    if (!text) return;
    if (!assertNoCredentialsInUrl(text)) {
      showToast('Refused to copy a link that appears to contain credentials.', 'error');
      return;
    }
    navigator.clipboard.writeText(text);
    if (id) {
      setCopiedLoginUrl(id);
      setTimeout(() => setCopiedLoginUrl(null), 2000);
    } else {
      setCopiedPassword(true);
      setTimeout(() => setCopiedPassword(false), 2000);
    }
  };

  // Filter counts for category tabs
  const tabCounts = useMemo(() => {
    return {
      all: users.length,
      admin: users.filter(u => u.role === 'admin').length,
      counter: users.filter(u => ['counter', 'operator'].includes(u.role)).length,
      reception: users.filter(u => u.role === 'reception').length,
      kiosks: users.filter(u => ['dispenser', 'display'].includes(u.role)).length,
      disabled: users.filter(u => u.isActive === false || u.is_active === false).length
    };
  }, [users]);

  // Counter-linked accounts list
  const counterLinkedAccounts = useMemo(() => {
    const list = [];
    counters.forEach(counter => {
      const cId = counter._id || counter.id;
      const counterUser = users.find(u => {
        const uCounter = u.counter_id || u.counterId || u.counter?._id || u.counter?.id || (typeof u.counter === 'string' ? u.counter : null);
        return uCounter && (uCounter === cId || uCounter === counter._id || uCounter === counter.id);
      });
      if (counterUser) {
        list.push({ counter, user: counterUser });
      }
    });
    return list;
  }, [counters, users]);

  return (
    <div className="um-root">
      {/* Toast Notification Banner */}
      {notification && (
        <div className={`um-toast-card ${notification.type}`}>
          <div className="um-toast-icon">
            {notification.type === 'error' ? (
              <AlertTriangle size={18} />
            ) : (
              <CheckCircle2 size={18} />
            )}
          </div>
          <div className="um-toast-content">
            <p className="um-toast-title">{notification.type === 'error' ? 'System Notice' : 'Success'}</p>
            <p className="um-toast-msg">{notification.message}</p>
          </div>
          <button className="um-toast-close" onClick={() => setNotification(null)} aria-label="Close notification">
            <XCircle size={16} />
          </button>
        </div>
      )}

      {/* Page Heading Section (Clean 26px heading, 13px subtitle) */}
      <div className="um-header-section">
        <h1 className="um-page-heading">User Management</h1>
      </div>

      {/* Advertised LAN address for shareable account links */}
      <div className={`um-lan-banner ${advertisedOrigins.hasLan ? 'has-lan' : 'no-lan'}`}>
        <div className="um-lan-banner-main">
          <div className="um-lan-banner-icon">
            <Network size={18} />
          </div>
          <div className="um-lan-banner-text">
            <span className="um-lan-banner-title">
              {advertisedOrigins.hasLan ? 'LAN access for account links' : 'LAN address unavailable'}
            </span>
            <span className="um-lan-banner-sub">
              {advertisedOrigins.hasLan
                ? `Generated links use ${advertisedOrigins.lanBaseUrl} so other PCs on Wi-Fi/LAN can open them. Copy Link always prefers the LAN URL.`
                : (networkWarning || 'Connect this PC to Wi-Fi or Ethernet so account links can be opened from other devices.')}
            </span>
          </div>
        </div>
        <div className="um-lan-banner-controls">
          {advertisedOrigins.interfaces && advertisedOrigins.interfaces.length > 1 ? (
            <div className="um-lan-ip-select-wrap">
              <select
                className="um-lan-ip-select"
                value={selectedLanIp || advertisedOrigins.lanIp || ''}
                onChange={(e) => {
                  setSelectedLanIp(e.target.value);
                  showToast(`LAN links will use ${e.target.value}`, 'success');
                }}
                aria-label="Select LAN IP for account links"
              >
                {advertisedOrigins.interfaces.map((iface) => (
                  <option key={iface.address} value={iface.address}>
                    {iface.name}: {iface.address}
                  </option>
                ))}
              </select>
              <ChevronDown size={14} className="um-lan-ip-chevron" />
            </div>
          ) : advertisedOrigins.hasLan ? (
            <span className="um-lan-ip-mono">{advertisedOrigins.lanIp}:{advertisedOrigins.port}</span>
          ) : null}
          <button
            type="button"
            className="um-lan-refresh-btn"
            onClick={() => loadNetworkInfo()}
            title="Refresh LAN address"
            aria-label="Refresh LAN address"
          >
            <RefreshCw size={14} />
            <span>Refresh IP</span>
          </button>
        </div>
      </div>

      {/* Four Compact Metrics Cards */}
      <div className="um-summary-grid-4">
        {/* Metric 1: Total Accounts */}
        <div className="um-summary-card">
          <div className="um-summary-icon blue">
            <Users size={22} />
          </div>
          <div className="um-summary-body">
            <span className="um-summary-title">Total Accounts</span>
            <span className="um-summary-val">{metrics.total}</span>
            <span className="um-summary-sub">
              {metrics.admins} administrator{metrics.admins === 1 ? '' : 's'}
            </span>
          </div>
        </div>

        {/* Metric 2: Enabled Accounts */}
        <div className="um-summary-card">
          <div className="um-summary-icon green">
            <UserCheck size={22} />
          </div>
          <div className="um-summary-body">
            <span className="um-summary-title">Enabled Accounts</span>
            <span className="um-summary-val">{metrics.active}</span>
            <span className="um-summary-sub">Account access enabled</span>
          </div>
        </div>

        {/* Metric 3: Disabled Accounts */}
        <div className="um-summary-card">
          <div className="um-summary-icon red">
            <UserX size={22} />
          </div>
          <div className="um-summary-body">
            <span className="um-summary-title">Disabled Accounts</span>
            <span className="um-summary-val">{metrics.disabled}</span>
            <span className="um-summary-sub">
              {metrics.disabled === 0 ? '—' : `${metrics.disabled} disabled`}
            </span>
          </div>
        </div>

        {/* Metric 4: Linked Counters */}
        <div className="um-summary-card">
          <div className="um-summary-icon blue">
            <Link2 size={22} />
          </div>
          <div className="um-summary-body">
            <span className="um-summary-title">Linked Counters</span>
            <span className="um-summary-val">{metrics.counterAssigned} / {metrics.totalCounters}</span>
            <span className="um-summary-sub">
              {metrics.counterAssigned > 0 ? `${metrics.counterAssigned} assigned` : '—'}
            </span>
          </div>
        </div>
      </div>

      {/* Account Category Tabs */}
      <div className="um-segment-bar" role="tablist">
        <button 
          className={`um-segment-btn ${roleSegmentTab === 'all' ? 'active' : ''}`}
          onClick={() => { setRoleSegmentTab('all'); setCurrentPage(1); }}
          role="tab"
          aria-selected={roleSegmentTab === 'all'}
        >
          <span>All Accounts</span>
          <span className="um-segment-count">{tabCounts.all}</span>
        </button>

        <button 
          className={`um-segment-btn ${roleSegmentTab === 'admin' ? 'active' : ''}`}
          onClick={() => { setRoleSegmentTab('admin'); setCurrentPage(1); }}
          role="tab"
          aria-selected={roleSegmentTab === 'admin'}
        >
          <span>Administrators</span>
          <span className="um-segment-count">{tabCounts.admin}</span>
        </button>

        <button 
          className={`um-segment-btn ${roleSegmentTab === 'counter' ? 'active' : ''}`}
          onClick={() => { setRoleSegmentTab('counter'); setCurrentPage(1); }}
          role="tab"
          aria-selected={roleSegmentTab === 'counter'}
        >
          <span>Counter Staff</span>
          <span className="um-segment-count">{tabCounts.counter}</span>
        </button>

        <button 
          className={`um-segment-btn ${roleSegmentTab === 'reception' ? 'active' : ''}`}
          onClick={() => { setRoleSegmentTab('reception'); setCurrentPage(1); }}
          role="tab"
          aria-selected={roleSegmentTab === 'reception'}
        >
          <span>Reception</span>
          <span className="um-segment-count">{tabCounts.reception}</span>
        </button>

        <button 
          className={`um-segment-btn ${roleSegmentTab === 'kiosks' ? 'active' : ''}`}
          onClick={() => { setRoleSegmentTab('kiosks'); setCurrentPage(1); }}
          role="tab"
          aria-selected={roleSegmentTab === 'kiosks'}
        >
          <span>Dispensers & Displays</span>
          <span className="um-segment-count">{tabCounts.kiosks}</span>
        </button>

        {tabCounts.disabled > 0 && (
          <button 
            className={`um-segment-btn ${roleSegmentTab === 'disabled' ? 'active' : ''}`}
            onClick={() => { setRoleSegmentTab('disabled'); setCurrentPage(1); }}
            role="tab"
            aria-selected={roleSegmentTab === 'disabled'}
          >
            <span>Disabled</span>
            <span className="um-segment-count">{tabCounts.disabled}</span>
          </button>
        )}
      </div>

      {/* Responsive Filter Toolbar (2 deliberate rows matching reference) */}
      <div className="um-toolbar">
        {/* Row 1: Search + Roles + Departments + Statuses */}
        <div className="um-toolbar-row">
          <div className="um-search-wrap">
            <Search size={16} className="um-search-icon" />
            <input 
              type="text"
              className="um-search-input"
              placeholder="Search users..."
              value={searchQuery}
              onChange={(e) => {
                setSearchQuery(e.target.value);
                setCurrentPage(1);
              }}
            />
            {searchQuery && (
              <button 
                className="um-search-clear" 
                onClick={() => setSearchQuery('')}
                aria-label="Clear search"
              >
                <XCircle size={15} />
              </button>
            )}
          </div>

          <select 
            className="um-select"
            value={selectedRoleFilter}
            onChange={(e) => { setSelectedRoleFilter(e.target.value); setCurrentPage(1); }}
            aria-label="Filter by Role"
          >
            <option value="all">All Roles</option>
            <option value="admin">Administrator</option>
            <option value="operator">Counter Staff</option>
            <option value="reception">Receptionist</option>
            <option value="dispenser">Ticket Dispenser</option>
            <option value="display">Display Screen</option>
          </select>

          <select 
            className="um-select"
            value={selectedDeptFilter}
            onChange={(e) => { setSelectedDeptFilter(e.target.value); setCurrentPage(1); }}
            aria-label="Filter by Department"
          >
            <option value="all">All Departments</option>
            {departments.map(dept => (
              <option key={dept._id || dept.id} value={dept._id || dept.id}>
                {dept.name}
              </option>
            ))}
          </select>

          <select 
            className="um-select"
            value={selectedStatusFilter}
            onChange={(e) => { setSelectedStatusFilter(e.target.value); setCurrentPage(1); }}
            aria-label="Filter by Status"
          >
            <option value="all">All Statuses</option>
            <option value="active">Enabled Only</option>
            <option value="disabled">Disabled Only</option>
          </select>
        </div>

        {/* Row 2: Counter Bindings (left) | View Switcher + Refresh + Add User (right) */}
        <div className="um-toolbar-row">
          <select 
            className="um-select"
            value={selectedCounterFilter}
            onChange={(e) => { setSelectedCounterFilter(e.target.value); setCurrentPage(1); }}
            aria-label="Filter by Counter Binding"
          >
            <option value="all">All Counter Bindings</option>
            <option value="assigned">Assigned to Counter</option>
            <option value="unassigned">Unassigned</option>
          </select>

          <div className="um-toolbar-actions">
            <div className="um-view-switch-group">
              <button 
                className={`um-btn-icon-sq ${viewMode === 'table' ? 'active' : ''}`}
                onClick={() => setViewMode('table')}
                title="Table View"
                aria-label="Table View"
              >
                <List size={18} />
              </button>
              <button 
                className={`um-btn-icon-sq ${viewMode === 'cards' ? 'active' : ''}`}
                onClick={() => setViewMode('cards')}
                title="Grid View"
                aria-label="Grid View"
              >
                <LayoutGrid size={18} />
              </button>
            </div>

            <button 
              className="um-btn-icon-sq"
              onClick={() => { loadUsers(true); loadNetworkInfo(); }}
              disabled={loading || isRefreshing}
              title="Refresh users and LAN address"
              aria-label="Refresh users and LAN address"
            >
              <RefreshCw size={16} className={isRefreshing || loading ? 'um-spin' : ''} />
            </button>

            <button 
              className="um-btn-add"
              onClick={() => {
                resetForm();
                setShowFormModal(true);
              }}
            >
              <UserPlus size={16} />
              <span>+ Add User</span>
            </button>
          </div>
        </div>
      </div>

      {/* Main Content Area */}
      {loading ? (
        <div className="um-table-card" style={{ padding: '32px', textAlign: 'center' }}>
          <RefreshCw size={24} className="um-spin" style={{ color: '#0284c7', margin: '0 auto 12px' }} />
          <p style={{ color: '#64748b', fontSize: '13px', margin: 0 }}>Loading user accounts...</p>
        </div>
      ) : filteredUsers.length === 0 ? (
        <div className="um-table-card" style={{ padding: '48px 24px', textAlign: 'center' }}>
          <Users size={36} style={{ color: '#94a3b8', margin: '0 auto 12px' }} />
          <h3 style={{ fontSize: '15px', fontWeight: 700, color: '#0f172a', margin: '0 0 6px' }}>No matching accounts</h3>
          <p style={{ fontSize: '13px', color: '#64748b', margin: '0 0 16px' }}>
            No user accounts match the current filter or search criteria.
          </p>
          <button 
            className="um-btn um-btn-secondary"
            onClick={() => {
              setSearchQuery('');
              setSelectedRoleFilter('all');
              setSelectedDeptFilter('all');
              setSelectedStatusFilter('all');
              setSelectedCounterFilter('all');
              setRoleSegmentTab('all');
              setCurrentPage(1);
            }}
          >
            <RotateCcw size={14} /> Clear All Filters
          </button>
        </div>
      ) : viewMode === 'table' ? (
        /* Data Table View */
        <div className="um-table-card">
          {/* Table Meta Bar & Density Selectors */}
          <div className="um-table-meta-bar">
            <span className="um-meta-text">
              Showing <strong>{paginatedUsers.length}</strong> of <strong>{filteredUsers.length}</strong> users
            </span>
            <div className="um-density-wrap">
              <span className="um-density-label">Density:</span>
              <button 
                className={`um-density-btn ${tableDensity === 'compact' ? 'active' : ''}`}
                onClick={() => setTableDensity('compact')}
              >
                Compact
              </button>
              <button 
                className={`um-density-btn ${tableDensity === 'normal' ? 'active' : ''}`}
                onClick={() => setTableDensity('normal')}
              >
                Normal
              </button>
              <button 
                className={`um-density-btn ${tableDensity === 'spacious' ? 'active' : ''}`}
                onClick={() => setTableDensity('spacious')}
              >
                Spacious
              </button>
            </div>
          </div>

          <div className="um-table-scroll">
            <table className={`um-table density-${tableDensity}`}>
              <thead>
                <tr>
                  <th onClick={() => handleSort('username')} className="um-sortable-th">
                    <div className="um-th-content">
                      <span>User</span>
                      <span className="um-sort-indicator">
                        {sortField === 'username' ? (sortDirection === 'asc' ? '▲' : '▼') : '↕'}
                      </span>
                    </div>
                  </th>
                  <th onClick={() => handleSort('role')} className="um-sortable-th">
                    <div className="um-th-content">
                      <span>Role</span>
                      <span className="um-sort-indicator">
                        {sortField === 'role' ? (sortDirection === 'asc' ? '▲' : '▼') : '↕'}
                      </span>
                    </div>
                  </th>
                  <th onClick={() => handleSort('status')} className="um-sortable-th">
                    <div className="um-th-content">
                      <span>Account Status</span>
                      <span className="um-sort-indicator">
                        {sortField === 'status' ? (sortDirection === 'asc' ? '▲' : '▼') : '↕'}
                      </span>
                    </div>
                  </th>
                  <th>Station & Queue</th>
                  <th>Permissions</th>
                  <th onClick={() => handleSort('lastLogin')} className="um-sortable-th">
                    <div className="um-th-content">
                      <span>Last Activity</span>
                      <span className="um-sort-indicator">
                        {sortField === 'lastLogin' ? (sortDirection === 'asc' ? '▲' : '▼') : '↕'}
                      </span>
                    </div>
                  </th>
                  <th style={{ textAlign: 'right' }}>Actions</th>
                </tr>
              </thead>
              <tbody>
                {paginatedUsers.map(user => (
                  <UserTableRow 
                    key={user._id || user.id}
                    user={user}
                    onEdit={handleEditUser}
                    onToggleStatus={() => setStatusConfirmUser(user)}
                    onResetPassword={(u) => {
                      setResetPasswordUser(u);
                      setNewPassword('');
                      setCopiedPassword(false);
                    }}
                    onDelete={(u) => setDeletingUser(u)}
                    getLoginUrl={getComponentLoginUrl}
                    getAccessLinks={getAccountAccessLinks}
                    onCopyLoginUrl={copyToClipboard}
                    copiedLoginUrl={copiedLoginUrl}
                    onShowQr={setActiveQrModal}
                  />
                ))}
              </tbody>
            </table>
          </div>

          {/* Pagination Controls */}
          <div className="um-pagination-bar">
            <div className="um-page-size">
              <span>Rows per page:</span>
              <select 
                className="um-page-size-select"
                value={pageSize}
                onChange={(e) => {
                  setPageSize(Number(e.target.value));
                  setCurrentPage(1);
                }}
              >
                <option value={10}>10</option>
                <option value={25}>25</option>
                <option value={50}>50</option>
              </select>
            </div>

            <div className="um-page-nav">
              <span className="um-page-label">
                Page {currentPage} of {totalPages}
              </span>
              <button 
                className="um-page-btn"
                onClick={() => setCurrentPage(p => Math.max(1, p - 1))}
                disabled={currentPage === 1}
                title="Previous Page"
                aria-label="Previous Page"
              >
                <ChevronLeft size={16} />
              </button>
              <button 
                className="um-page-btn"
                onClick={() => setCurrentPage(p => Math.min(totalPages, p + 1))}
                disabled={currentPage === totalPages}
                title="Next Page"
                aria-label="Next Page"
              >
                <ChevronRight size={16} />
              </button>
            </div>
          </div>
        </div>
      ) : (
        /* Staff Directory Cards Grid View */
        <div className="um-cards-grid">
          {paginatedUsers.map(user => (
            <UserStaffCard 
              key={user._id || user.id}
              user={user}
              onEdit={handleEditUser}
              onToggleStatus={() => setStatusConfirmUser(user)}
              onResetPassword={(u) => {
                setResetPasswordUser(u);
                setNewPassword('');
                setCopiedPassword(false);
              }}
              onDelete={(u) => setDeletingUser(u)}
              getLoginUrl={getComponentLoginUrl}
              getAccessLinks={getAccountAccessLinks}
              onCopyLoginUrl={copyToClipboard}
              copiedLoginUrl={copiedLoginUrl}
              onShowQr={setActiveQrModal}
            />
          ))}
        </div>
      )}

      {/* Counter-linked Accounts Section */}
      {counterLinkedAccounts.length > 0 && (
        <div className="um-counter-section">
          <h2 className="um-section-heading">Counter-linked Accounts</h2>
          <div className="um-counter-grid">
            {counterLinkedAccounts.map(({ counter, user }) => {
              const cNum = counter.counterNumber || counter.number || '1';
              const deptName = counter.departments?.name || counter.department?.name || 'Department';
              const isPharmacy = deptName.toLowerCase().includes('pharmacy') || deptName.toLowerCase().includes('med');

              return (
                <div key={counter._id || counter.id} className="um-counter-card">
                  <div className="um-cc-left">
                    <div className="um-cc-icon">
                      {isPharmacy ? <Pill size={20} /> : <Users size={20} />}
                    </div>
                    <div className="um-cc-details">
                      <h3 className="um-cc-title">{deptName}</h3>
                      <span className="um-cc-station">Counter {cNum}</span>
                      <span className="um-cc-account">Account: {user.username}</span>
                    </div>
                  </div>

                  <div className="um-cc-right">
                    <div className="um-cc-presence">
                      <span className="um-presence-dot"></span>
                      <span>Presence unknown</span>
                    </div>
                    <div className="um-cc-actions">
                      <button 
                        className="um-btn-edit-acc"
                        onClick={() => handleEditUser(user)}
                      >
                        <Edit2 size={13} />
                        <span>Edit Account</span>
                      </button>
                      <button 
                        className="um-btn-unlink"
                        onClick={() => setUnlinkingUser(user)}
                      >
                        <Unlink size={13} />
                        <span>Unlink</span>
                      </button>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Add / Edit User Modal Dialog */}
      {showFormModal && (
        <UserFormModal 
          formData={formData}
          setFormData={setFormData}
          showPassword={showPassword}
          setShowPassword={setShowPassword}
          editingUser={editingUser}
          onSubmit={editingUser ? handleUpdateUser : handleCreateUser}
          onClose={() => {
            setShowFormModal(false);
            resetForm();
          }}
          counters={counters}
          departments={departments}
          isSubmitting={isSubmitting}
          onGeneratePassword={() => {
            const generated = generateRandomPassword();
            setFormData(prev => ({ ...prev, password: generated }));
            setShowPassword(true);
            setFormErrors(prev => ({ ...prev, password: null }));
          }}
          getPasswordStrength={getPasswordStrength}
          errors={formErrors}
          setErrors={setFormErrors}
        />
      )}

      {/* Reset Password Modal Dialog (Key Action) */}
      {resetPasswordUser && (
        <ResetPasswordModal 
          user={resetPasswordUser}
          newPassword={newPassword}
          setNewPassword={setNewPassword}
          showNewPassword={showNewPassword}
          setShowNewPassword={setShowNewPassword}
          onGeneratePassword={() => {
            const gen = generateRandomPassword();
            setNewPassword(gen);
            setShowNewPassword(true);
            setResetPasswordError(null);
          }}
          onSubmit={handleResetPassword}
          onClose={() => {
            setResetPasswordUser(null);
            setNewPassword('');
            setResetPasswordError(null);
          }}
          isSubmitting={isSubmitting}
          getPasswordStrength={getPasswordStrength}
          onCopy={copyToClipboard}
          copiedPassword={copiedPassword}
          error={resetPasswordError}
          setError={setResetPasswordError}
        />
      )}

      {/* Delete Confirmation Modal Dialog */}
      {deletingUser && (
        <DeleteConfirmationModal 
          user={deletingUser}
          onConfirm={handleConfirmDelete}
          onClose={() => setDeletingUser(null)}
          isSubmitting={isSubmitting}
        />
      )}

      {/* Unlink Counter Confirmation Modal Dialog */}
      {unlinkingUser && (
        <UnlinkConfirmationModal 
          user={unlinkingUser}
          counters={counters}
          onConfirm={handleConfirmUnlink}
          onClose={() => setUnlinkingUser(null)}
          isSubmitting={isSubmitting}
        />
      )}

      {/* Status Toggle Modal Dialog */}
      {statusConfirmUser && (
        <StatusToggleModal 
          user={statusConfirmUser}
          onConfirm={() => handleToggleStatus(statusConfirmUser)}
          onClose={() => setStatusConfirmUser(null)}
        />
      )}

      {/* Account Access QR Modal — encodes LAN URL by default */}
      {activeQrModal && (
        <div className="um-modal-backdrop" onClick={() => setActiveQrModal(null)} role="presentation">
          <div
            className="um-modal-box um-modal-sm um-qr-modal"
            onClick={(e) => e.stopPropagation()}
            role="dialog"
            aria-modal="true"
            aria-labelledby="um-qr-title"
          >
            <div className="um-modal-head">
              <div className="um-modal-title-wrap">
                <div className="um-modal-head-icon">
                  <QrCode size={18} />
                </div>
                <div>
                  <h3 className="um-modal-title" id="um-qr-title">Account Access QR</h3>
                  <p className="um-modal-subtitle">
                    {activeQrModal.username} · {activeQrModal.roleLabel}
                    {activeQrModal.route ? ` · ${activeQrModal.route}` : ''}
                  </p>
                </div>
              </div>
              <button
                type="button"
                className="um-modal-close"
                onClick={() => setActiveQrModal(null)}
                aria-label="Close QR modal"
              >
                <XCircle size={16} />
              </button>
            </div>
            <div className="um-modal-content-scroll um-qr-body">
              <div className="um-qr-canvas">
                <QRCodeSVG
                  value={activeQrModal.url}
                  size={220}
                  bgColor="#FFFFFF"
                  fgColor="#0F172A"
                  level="M"
                  includeMargin
                />
              </div>
              <div className="um-qr-url-block">
                <span className="um-access-badge lan">
                  <Network size={10} />
                  {activeQrModal.lanUrl ? 'LAN Link (encoded)' : 'Local Link (encoded)'}
                </span>
                <code className="um-qr-url">{activeQrModal.url}</code>
                <button
                  type="button"
                  className="um-copy-lan-btn"
                  onClick={() => copyToClipboard(activeQrModal.url, `qr-${activeQrModal.username}`)}
                >
                  {copiedLoginUrl === `qr-${activeQrModal.username}`
                    ? <Check size={14} style={{ color: '#059669' }} />
                    : <Copy size={14} />}
                  <span>
                    {copiedLoginUrl === `qr-${activeQrModal.username}` ? 'Copied' : 'Copy Link'}
                  </span>
                </button>
              </div>
              <p className="um-qr-hint">
                Scan from a phone or tablet on the same Wi-Fi/LAN. No passwords or tokens are embedded in this QR code.
              </p>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

// Table Row Component
const UserTableRow = ({
  user,
  onEdit,
  onToggleStatus,
  onResetPassword,
  onDelete,
  getLoginUrl,
  getAccessLinks,
  onCopyLoginUrl,
  copiedLoginUrl,
  onShowQr
}) => {
  const roleCfg = ROLES_CONFIG[user.role] || ROLES_CONFIG.operator;
  const isActive = user.isActive !== false && user.is_active !== false;
  const userId = user._id || user.id;

  // Station and Queue formatting
  let stationText = '—';
  if (user.counter) {
    const cNum = typeof user.counter === 'object' ? (user.counter.counterNumber || user.counter.number || '1') : user.counter;
    const deptName = typeof user.department === 'object' ? user.department?.name : null;
    stationText = deptName ? `Counter ${cNum} / ${deptName}` : `Counter ${cNum}`;
  } else if (['counter', 'operator'].includes(user.role)) {
    stationText = 'Unassigned';
  }

  const permissionsText = formatPermissionsText(user.permissions);
  const activityText = formatActivityDate(user.lastLogin || user.last_login);
  const loginAttempts = user.loginAttempts || user.login_attempts || 0;
  const accessLinks = getAccessLinks ? getAccessLinks(user) : null;
  const loginUrl = accessLinks?.shareUrl || getLoginUrl(user);
  const lanUrl = accessLinks?.lanUrl || null;
  const localUrl = accessLinks?.localUrl || null;
  const initialChar = user.username ? user.username.charAt(0).toUpperCase() : 'U';

  return (
    <tr className={!isActive ? 'row-disabled' : ''}>
      <td>
        <div className="um-user-cell">
          <div className={`um-user-avatar role-${user.role}`}>
            <span>{initialChar}</span>
          </div>
          <div className="um-user-info">
            <span className="um-user-name">{user.username}</span>
            <AccountAccessLinks
              userId={userId}
              roleLabel={roleCfg.label}
              route={accessLinks?.route}
              lanUrl={lanUrl}
              localUrl={localUrl}
              shareUrl={loginUrl}
              copiedLoginUrl={copiedLoginUrl}
              onCopyLoginUrl={onCopyLoginUrl}
              onShowQr={onShowQr}
              username={user.username}
            />
          </div>
        </div>
      </td>

      <td>
        <span style={{ fontSize: '13px', color: '#0F172A', fontWeight: 500 }}>
          {roleCfg.label}
        </span>
      </td>

      <td>
        {isActive ? (
          <span 
            className="um-status-pill enabled clickable"
            onClick={() => onToggleStatus && onToggleStatus(user)}
            title="Click to disable account"
            role="button"
            tabIndex={0}
          >
            <span className="um-status-dot green"></span>
            <span>Enabled</span>
          </span>
        ) : (
          <span 
            className="um-status-pill disabled clickable"
            onClick={() => onToggleStatus && onToggleStatus(user)}
            title="Click to enable account"
            role="button"
            tabIndex={0}
          >
            <span className="um-status-dot red"></span>
            <span>Disabled</span>
          </span>
        )}
      </td>

      <td>
        <span className="um-station-text">{stationText}</span>
      </td>

      <td>
        <span className="um-perms-text">{permissionsText}</span>
      </td>

      <td>
        <div className="um-activity-cell">
          <span className="um-activity-time">{activityText}</span>
          {loginAttempts > 0 && (
            <span className="um-failed-attempts">
              <AlertTriangle size={12} />
              <span>{loginAttempts} failed attempt{loginAttempts === 1 ? '' : 's'}</span>
            </span>
          )}
        </div>
      </td>

      <td style={{ textAlign: 'right' }}>
        <div className="um-actions-cell">
          <button 
            className="um-action-btn"
            onClick={() => onToggleStatus && onToggleStatus(user)}
            title={isActive ? "Disable Account" : "Activate Account"}
            aria-label={isActive ? "Disable Account" : "Activate Account"}
          >
            {isActive ? <Lock size={16} /> : <Unlock size={16} />}
          </button>

          <button 
            className="um-action-btn"
            onClick={() => onEdit(user)}
            title="Edit Account"
            aria-label="Edit Account"
          >
            <Edit2 size={16} />
          </button>

          <button 
            className="um-action-btn"
            onClick={() => onResetPassword(user)}
            title="Reset Password"
            aria-label="Reset Password"
          >
            <KeyRound size={16} />
          </button>

          <button 
            className="um-action-btn delete"
            onClick={() => onDelete(user)}
            title="Delete Account"
            aria-label="Delete Account"
          >
            <Trash2 size={16} />
          </button>
        </div>
      </td>
    </tr>
  );
};

// Compact LAN / Local access link controls shared by table + card views
const AccountAccessLinks = ({
  userId,
  roleLabel,
  route,
  lanUrl,
  localUrl,
  shareUrl,
  copiedLoginUrl,
  onCopyLoginUrl,
  onShowQr,
  username
}) => {
  const hasLan = Boolean(lanUrl);
  return (
    <div className="um-access-block">
      {route ? (
        <span className="um-access-route" title="Access route">{route}</span>
      ) : null}
      {hasLan ? (
        <div className="um-access-line">
          <span className="um-access-badge lan" title="Recommended for other network devices">
            <Network size={10} />
            LAN
          </span>
          <a
            href={lanUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="um-portal-link um-access-url"
            title={`LAN Link — ${roleLabel}`}
          >
            <span className="um-access-url-text">{lanUrl}</span>
            <ExternalLink size={11} />
          </a>
        </div>
      ) : null}
      {localUrl ? (
        <div className="um-access-line">
          <span className="um-access-badge local" title="Localhost — this server PC only">
            <Globe size={10} />
            Local
          </span>
          <a
            href={localUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="um-portal-link um-access-url local"
            title={`Local Link — ${roleLabel} (this PC only)`}
          >
            <span className="um-access-url-text">{localUrl}</span>
            <ExternalLink size={11} />
          </a>
        </div>
      ) : null}
      <div className="um-portal-row">
        <button
          type="button"
          className="um-portal-copy-btn um-copy-lan-btn"
          onClick={() => onCopyLoginUrl(shareUrl, userId)}
          title={hasLan ? 'Copy LAN Link (recommended for other devices)' : 'Copy Local Link'}
          aria-label="Copy Link"
        >
          {copiedLoginUrl === userId ? <Check size={12} style={{ color: '#059669' }} /> : <Copy size={12} />}
          <span>{copiedLoginUrl === userId ? 'Copied' : 'Copy Link'}</span>
        </button>
        {shareUrl && onShowQr ? (
          <button
            type="button"
            className="um-portal-copy-btn"
            onClick={() => onShowQr({
              url: shareUrl,
              lanUrl,
              localUrl,
              username,
              roleLabel,
              route
            })}
            title="Show QR code for LAN access"
            aria-label="Show QR code"
          >
            <QrCode size={12} />
          </button>
        ) : null}
      </div>
    </div>
  );
};

// Staff Directory Card Component (Grid View)
const UserStaffCard = ({
  user,
  onEdit,
  onToggleStatus,
  onResetPassword,
  onDelete,
  getLoginUrl,
  getAccessLinks,
  onCopyLoginUrl,
  copiedLoginUrl,
  onShowQr
}) => {
  const roleCfg = ROLES_CONFIG[user.role] || ROLES_CONFIG.operator;
  const isActive = user.isActive !== false && user.is_active !== false;
  const userId = user._id || user.id;
  const accessLinks = getAccessLinks ? getAccessLinks(user) : null;
  const loginUrl = accessLinks?.shareUrl || getLoginUrl(user);
  const initialChar = user.username ? user.username.charAt(0).toUpperCase() : 'U';

  let stationText = '—';
  if (user.counter) {
    const cNum = typeof user.counter === 'object' ? (user.counter.counterNumber || user.counter.number || '1') : user.counter;
    const deptName = typeof user.department === 'object' ? user.department?.name : null;
    stationText = deptName ? `Counter ${cNum} / ${deptName}` : `Counter ${cNum}`;
  } else if (['counter', 'operator'].includes(user.role)) {
    stationText = 'Unassigned';
  }

  return (
    <div className={`um-staff-card ${!isActive ? 'card-disabled' : ''}`}>
      <div className="um-sc-header">
        <div className="um-sc-identity">
          <div className={`um-user-avatar role-${user.role}`}>
            <span>{initialChar}</span>
          </div>
          <div>
            <h4 className="um-sc-username">{user.username}</h4>
            <span className="um-sc-role">{roleCfg.label}</span>
          </div>
        </div>

        {isActive ? (
          <span 
            className="um-status-pill enabled clickable"
            onClick={() => onToggleStatus && onToggleStatus(user)}
            title="Click to disable account"
            role="button"
            tabIndex={0}
          >
            <span className="um-status-dot green"></span>
            <span>Enabled</span>
          </span>
        ) : (
          <span 
            className="um-status-pill disabled clickable"
            onClick={() => onToggleStatus && onToggleStatus(user)}
            title="Click to enable account"
            role="button"
            tabIndex={0}
          >
            <span className="um-status-dot red"></span>
            <span>Disabled</span>
          </span>
        )}
      </div>

      <div className="um-sc-body">
        <div className="um-sc-info-row">
          <span className="um-sc-info-label">Station & Queue:</span>
          <span className="um-sc-info-val">{stationText}</span>
        </div>
        <div className="um-sc-info-row">
          <span className="um-sc-info-label">Permissions:</span>
          <span className="um-sc-info-val">{formatPermissionsText(user.permissions)}</span>
        </div>
        <div className="um-sc-info-row">
          <span className="um-sc-info-label">Last Activity:</span>
          <span className="um-sc-info-val">{formatActivityDate(user.lastLogin || user.last_login)}</span>
        </div>
        <div className="um-sc-info-row um-sc-access-row">
          <span className="um-sc-info-label">Access Links:</span>
          <AccountAccessLinks
            userId={userId}
            roleLabel={roleCfg.label}
            route={accessLinks?.route}
            lanUrl={accessLinks?.lanUrl}
            localUrl={accessLinks?.localUrl}
            shareUrl={loginUrl}
            copiedLoginUrl={copiedLoginUrl}
            onCopyLoginUrl={onCopyLoginUrl}
            onShowQr={onShowQr}
            username={user.username}
          />
        </div>
      </div>

      <div className="um-sc-footer">
        <div className="um-portal-row">
          <a href={loginUrl} target="_blank" rel="noopener noreferrer" className="um-portal-link">
            <span>Open LAN portal</span>
            <ExternalLink size={11} />
          </a>
        </div>

        <div className="um-actions-cell">
          <button 
            className="um-action-btn"
            onClick={() => onToggleStatus && onToggleStatus(user)}
            title={isActive ? "Disable Account" : "Activate Account"}
            aria-label={isActive ? "Disable Account" : "Activate Account"}
          >
            {isActive ? <Lock size={15} /> : <Unlock size={15} />}
          </button>
          <button className="um-action-btn" onClick={() => onEdit(user)} title="Edit Account" aria-label="Edit Account">
            <Edit2 size={15} />
          </button>
          <button className="um-action-btn" onClick={() => onResetPassword(user)} title="Reset Password" aria-label="Reset Password">
            <KeyRound size={15} />
          </button>
          <button className="um-action-btn delete" onClick={() => onDelete(user)} title="Delete Account" aria-label="Delete Account">
            <Trash2 size={15} />
          </button>
        </div>
      </div>
    </div>
  );
};

// Add / Edit User Form Modal Dialog
const UserFormModal = ({
  formData,
  setFormData,
  showPassword,
  setShowPassword,
  editingUser,
  onSubmit,
  onClose,
  counters,
  departments,
  isSubmitting,
  onGeneratePassword,
  getPasswordStrength,
  errors = {},
  setErrors
}) => {
  const isEditing = !!editingUser;
  const strength = getPasswordStrength(formData.password);

  const handleRoleChange = (newRole) => {
    const roleDef = ROLES_CONFIG[newRole];
    setFormData(prev => ({
      ...prev,
      role: newRole,
      permissions: {
        ...(roleDef?.defaultPermissions || prev.permissions)
      }
    }));
  };

  const handleSelectAllPerms = () => {
    setFormData(prev => ({
      ...prev,
      permissions: {
        canGenerateTickets: true,
        canCallTokens: true,
        canManageCounters: true,
        canViewReports: true
      }
    }));
  };

  const handleResetPerms = () => {
    const roleDef = ROLES_CONFIG[formData.role];
    setFormData(prev => ({
      ...prev,
      permissions: {
        ...(roleDef?.defaultPermissions || {
          canGenerateTickets: false,
          canCallTokens: false,
          canManageCounters: false,
          canViewReports: false
        })
      }
    }));
  };

  return (
    <div className="um-modal-backdrop" onClick={onClose}>
      <div className="um-modal-box" onClick={(e) => e.stopPropagation()}>
        <div className="um-modal-head">
          <div className="um-modal-title-wrap">
            <div className="um-modal-head-icon">
              {isEditing ? <Edit2 size={18} /> : <UserPlus size={18} />}
            </div>
            <div>
              <h3 className="um-modal-title">
                {isEditing ? `Edit Staff Account (${editingUser.username})` : 'Create New Staff Account'}
              </h3>
              <p className="um-modal-subtitle">
                {isEditing 
                  ? 'Update user identity, role privileges, queue assignments, and access policies.'
                  : 'Register a staff member, counter terminal, or kiosk with role-based access control.'}
              </p>
            </div>
          </div>
          <button className="um-modal-close" onClick={onClose} aria-label="Close dialog">
            <XCircle size={20} />
          </button>
        </div>

        <div className="um-modal-content-scroll">
          {/* Section 1: Credentials */}
          <div className="um-form-section">
            <div className="um-form-section-title">
              <KeyRound size={15} />
              <span>Identity & Credentials</span>
            </div>

            <div className="um-form-row two-col">
              <div className="um-form-field">
                <label className="um-field-label">
                  Username <span style={{ color: '#ef4444' }}>*</span>
                </label>
                <input 
                  type="text"
                  className={`um-input-text ${errors.username ? 'has-error' : ''}`}
                  placeholder="e.g. jsmith, counter01"
                  value={formData.username}
                  onChange={(e) => {
                    const val = e.target.value;
                    setFormData(prev => ({ ...prev, username: val }));
                    if (errors.username && setErrors && val.trim()) {
                      setErrors(prev => ({ ...prev, username: null }));
                    }
                  }}
                  required
                  aria-invalid={!!errors.username}
                  aria-describedby={errors.username ? "um-username-error" : undefined}
                />
                {errors.username && (
                  <div className="um-field-error" id="um-username-error" role="alert">
                    <AlertCircle size={13} style={{ flexShrink: 0 }} />
                    <span>{errors.username}</span>
                  </div>
                )}
              </div>

              <div className="um-form-field">
                <div className="um-field-label-row">
                  <label className="um-field-label">
                    Password {isEditing ? <span className="um-label-hint">(leave blank to keep current)</span> : <span style={{ color: '#ef4444' }}>*</span>}
                  </label>
                  <button type="button" className="um-btn-text-action" onClick={onGeneratePassword}>
                    <Sparkles size={12} /> Auto-Generate
                  </button>
                </div>
                <div className="um-password-input-wrap">
                  <input 
                    type={showPassword ? 'text' : 'password'}
                    className={`um-input-text has-action ${errors.password ? 'has-error' : ''}`}
                    placeholder={isEditing ? '••••••••••••' : 'Enter secure password'}
                    value={formData.password}
                    onChange={(e) => {
                      const val = e.target.value;
                      setFormData(prev => ({ ...prev, password: val }));
                      if (errors.password && setErrors) {
                        const check = validatePasswordPolicy(val, !isEditing);
                        setErrors(prev => ({ ...prev, password: check.valid ? null : check.error }));
                      }
                    }}
                    onBlur={() => {
                      if (setErrors) {
                        const check = validatePasswordPolicy(formData.password, !isEditing);
                        if (!check.valid) {
                          setErrors(prev => ({ ...prev, password: check.error }));
                        }
                      }
                    }}
                    aria-invalid={!!errors.password}
                    aria-describedby={errors.password ? "um-pwd-error" : undefined}
                  />
                  <button 
                    type="button" 
                    className="um-pwd-eye-btn" 
                    onClick={() => setShowPassword(!showPassword)}
                    title={showPassword ? 'Hide Password' : 'Show Password'}
                    aria-label={showPassword ? 'Hide Password' : 'Show Password'}
                  >
                    {showPassword ? <EyeOff size={16} /> : <Eye size={16} />}
                  </button>
                </div>
                {errors.password && (
                  <div className="um-field-error" id="um-pwd-error" role="alert">
                    <AlertCircle size={13} style={{ flexShrink: 0 }} />
                    <span>{errors.password}</span>
                  </div>
                )}
                {formData.password && !errors.password && (
                  <div className="um-pwd-strength-bar">
                    <div className="um-strength-track">
                      <div 
                        className="um-strength-fill"
                        style={{
                          width: `${(strength.score / 4) * 100}%`,
                          backgroundColor: strength.color
                        }}
                      ></div>
                    </div>
                    <span className="um-strength-text" style={{ color: strength.color }}>
                      Strength: {strength.text}
                    </span>
                  </div>
                )}
              </div>
            </div>
          </div>

          {/* Section 2: Role & Station Assignment */}
          <div className="um-form-section">
            <div className="um-form-section-title">
              <Building2 size={15} />
              <span>Role & Station Assignment</span>
            </div>

            <div className="um-form-field">
              <label className="um-field-label">System Role <span style={{ color: '#ef4444' }}>*</span></label>
              <div className="um-role-cards-grid">
                {Object.entries(ROLES_CONFIG).map(([roleKey, roleInfo]) => {
                  const IconComponent = roleInfo.icon;
                  const isSelected = formData.role === roleKey;
                  return (
                    <div 
                      key={roleKey}
                      className={`um-role-select-card ${isSelected ? 'selected' : ''}`}
                      onClick={() => handleRoleChange(roleKey)}
                    >
                      <div className="um-rsc-header">
                        <div className="um-rsc-icon" style={{ color: roleInfo.color, backgroundColor: roleInfo.bgColor }}>
                          <IconComponent size={15} />
                        </div>
                        <span className="um-rsc-name">{roleInfo.label}</span>
                      </div>
                      <p className="um-rsc-desc">{roleInfo.description}</p>
                    </div>
                  );
                })}
              </div>
            </div>

            <div className="um-form-row two-col">
              <div className="um-form-field">
                <label className="um-field-label">Department Assignment</label>
                <select 
                  className="um-input-select"
                  value={formData.departmentId}
                  onChange={(e) => setFormData(prev => ({ ...prev, departmentId: e.target.value }))}
                >
                  <option value="">Select Department (Optional)</option>
                  {departments.map(dept => (
                    <option key={dept._id || dept.id} value={dept._id || dept.id}>
                      {dept.name} ({dept.code || 'DEPT'})
                    </option>
                  ))}
                </select>
              </div>

              {['counter', 'operator'].includes(formData.role) && (
                <div className="um-form-field">
                  <label className="um-field-label">
                    {formData.role === 'counter' ? (
                      <>Bind to Counter Terminal <span style={{ color: '#ef4444' }}>*</span></>
                    ) : (
                      <>Assigned Counter Station (Optional)</>
                    )}
                  </label>
                  <select 
                    className={`um-input-select ${errors.counterId ? 'has-error' : ''}`}
                    value={formData.counterId}
                    onChange={(e) => {
                      const val = e.target.value;
                      setFormData(prev => ({ ...prev, counterId: val }));
                      if (errors.counterId && setErrors && val) {
                        setErrors(prev => ({ ...prev, counterId: null }));
                      }
                    }}
                    aria-invalid={!!errors.counterId}
                    aria-describedby={errors.counterId ? "um-counter-error" : undefined}
                  >
                    <option value="">{formData.role === 'counter' ? 'Select Physical Counter Station' : 'Unassigned / Floating Station'}</option>
                    {counters.map(counter => (
                      <option key={counter._id || counter.id} value={counter._id || counter.id}>
                        Counter {counter.counterNumber} — {counter.department?.name || counter.departments?.name || 'Station'}
                      </option>
                    ))}
                  </select>
                  {errors.counterId && (
                    <div className="um-field-error" id="um-counter-error" role="alert">
                      <AlertCircle size={13} style={{ flexShrink: 0 }} />
                      <span>{errors.counterId}</span>
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>

          {/* Section 3: Granular Permissions Matrix */}
          <div className="um-form-section">
            <div className="um-form-section-head-between">
              <div className="um-form-section-title">
                <Shield size={15} />
                <span>Granular Access Permissions</span>
              </div>
              <div className="um-perm-actions">
                <button type="button" className="um-btn-xs" onClick={handleSelectAllPerms}>Select All</button>
                <button type="button" className="um-btn-xs" onClick={handleResetPerms}>Role Defaults</button>
              </div>
            </div>

            <div className="um-permissions-matrix-grid">
              {PERMISSIONS_LIST.map(perm => {
                const IconComp = perm.icon;
                const isChecked = !!formData.permissions?.[perm.key];
                return (
                  <label key={perm.key} className={`um-perm-toggle-card ${isChecked ? 'checked' : ''}`}>
                    <input 
                      type="checkbox"
                      checked={isChecked}
                      onChange={(e) => setFormData(prev => ({
                        ...prev,
                        permissions: {
                          ...prev.permissions,
                          [perm.key]: e.target.checked
                        }
                      }))}
                    />
                    <div className="um-ptc-icon">
                      <IconComp size={16} />
                    </div>
                    <div className="um-ptc-info">
                      <span className="um-ptc-title">{perm.label}</span>
                      <span className="um-ptc-desc">{perm.description}</span>
                    </div>
                  </label>
                );
              })}
            </div>
          </div>
        </div>

        <div className="um-modal-foot">
          <button type="button" className="um-btn um-btn-secondary" onClick={onClose} disabled={isSubmitting}>
            Cancel
          </button>
          <button 
            type="button" 
            className="um-btn um-btn-primary" 
            onClick={onSubmit}
            disabled={isSubmitting}
          >
            {isSubmitting ? (
              <>
                <RefreshCw size={15} className="um-spin" />
                <span>Saving...</span>
              </>
            ) : (
              <>
                <Check size={16} />
                <span>{isEditing ? 'Save Changes' : 'Create User Account'}</span>
              </>
            )}
          </button>
        </div>
      </div>
    </div>
  );
};

// Reset Password Modal Dialog (Key Action)
const ResetPasswordModal = ({
  user,
  newPassword,
  setNewPassword,
  showNewPassword,
  setShowNewPassword,
  onGeneratePassword,
  onSubmit,
  onClose,
  isSubmitting,
  getPasswordStrength,
  onCopy,
  copiedPassword,
  error = null,
  setError
}) => {
  const strength = getPasswordStrength(newPassword);

  return (
    <div className="um-modal-backdrop" onClick={onClose}>
      <div className="um-modal-box um-modal-sm" onClick={(e) => e.stopPropagation()}>
        <div className="um-modal-head">
          <div className="um-modal-title-wrap">
            <div className="um-modal-head-icon bg-amber">
              <KeyRound size={18} />
            </div>
            <div>
              <h3 className="um-modal-title">Reset User Password</h3>
              <p className="um-modal-subtitle">Generate or set a new password for staff access.</p>
            </div>
          </div>
          <button className="um-modal-close" onClick={onClose} aria-label="Close dialog">
            <XCircle size={20} />
          </button>
        </div>

        <div className="um-modal-content-scroll">
          <div className="um-target-user-summary">
            <div className={`um-user-avatar role-${user.role}`}>
              <span>{user.username ? user.username.charAt(0).toUpperCase() : 'U'}</span>
            </div>
            <div className="um-tus-info">
              <span className="um-tus-name">{user.username}</span>
              <span className="um-tus-role">{ROLES_CONFIG[user.role]?.label || user.role}</span>
            </div>
          </div>

          <div className="um-form-field">
            <div className="um-field-label-row">
              <label className="um-field-label">New Password <span style={{ color: '#ef4444' }}>*</span></label>
              <button type="button" className="um-btn-text-action" onClick={onGeneratePassword}>
                <Sparkles size={12} /> Auto-Generate
              </button>
            </div>

            <div className="um-password-input-wrap">
              <input 
                type={showNewPassword ? 'text' : 'password'}
                className={`um-input-text has-action ${error ? 'has-error' : ''}`}
                placeholder="Enter new password (min 4 chars)"
                value={newPassword}
                onChange={(e) => {
                  const val = e.target.value;
                  setNewPassword(val);
                  if (error && setError) {
                    const check = validateResetPassword(val);
                    setError(check.isValid ? null : check.error);
                  }
                }}
                onBlur={() => {
                  if (setError && newPassword) {
                    const check = validateResetPassword(newPassword);
                    if (!check.isValid) setError(check.error);
                  }
                }}
                required
                aria-invalid={!!error}
                aria-describedby={error ? "um-reset-pwd-error" : undefined}
              />
              <button 
                type="button" 
                className="um-pwd-eye-btn" 
                onClick={() => setShowNewPassword(!showNewPassword)}
                aria-label={showNewPassword ? 'Hide Password' : 'Show Password'}
              >
                {showNewPassword ? <EyeOff size={16} /> : <Eye size={16} />}
              </button>
            </div>

            {error && (
              <div className="um-field-error" id="um-reset-pwd-error" role="alert">
                <AlertCircle size={13} style={{ flexShrink: 0 }} />
                <span>{error}</span>
              </div>
            )}

            {newPassword && !error && (
              <div className="um-pwd-strength-bar">
                <div className="um-strength-track">
                  <div 
                    className="um-strength-fill"
                    style={{
                      width: `${(strength.score / 4) * 100}%`,
                      backgroundColor: strength.color
                    }}
                  ></div>
                </div>
                <span className="um-strength-text" style={{ color: strength.color }}>
                  Strength: {strength.text}
                </span>
              </div>
            )}
          </div>

          {newPassword && (
            <button 
              type="button" 
              className="um-copy-pwd-btn"
              onClick={() => onCopy(newPassword)}
            >
              {copiedPassword ? <Check size={14} style={{ color: '#059669' }} /> : <Copy size={14} />}
              <span>{copiedPassword ? 'Password Copied to Clipboard!' : 'Copy Password to Clipboard'}</span>
            </button>
          )}
        </div>

        <div className="um-modal-foot">
          <button type="button" className="um-btn um-btn-secondary" onClick={onClose} disabled={isSubmitting}>
            Cancel
          </button>
          <button 
            type="button" 
            className="um-btn um-btn-primary" 
            onClick={onSubmit}
            disabled={isSubmitting}
          >
            {isSubmitting ? (
              <>
                <RefreshCw size={15} className="um-spin" />
                <span>Updating...</span>
              </>
            ) : (
              <>
                <Check size={16} />
                <span>Confirm Reset</span>
              </>
            )}
          </button>
        </div>
      </div>
    </div>
  );
};

// Safe Delete Confirmation Modal Dialog
const DeleteConfirmationModal = ({ user, onConfirm, onClose, isSubmitting }) => (
  <div className="um-modal-backdrop" onClick={onClose}>
    <div className="um-modal-box um-modal-sm" onClick={(e) => e.stopPropagation()}>
      <div className="um-modal-head danger">
        <div className="um-modal-title-wrap">
          <div className="um-modal-head-icon bg-rose">
            <AlertTriangle size={18} />
          </div>
          <div>
            <h3 className="um-modal-title" style={{ color: '#DC2626' }}>Delete User Account?</h3>
            <p className="um-modal-subtitle">This action deactivates the account.</p>
          </div>
        </div>
        <button className="um-modal-close" onClick={onClose} aria-label="Close dialog">
          <XCircle size={20} />
        </button>
      </div>

      <div className="um-modal-content-scroll">
        <p className="um-confirm-text">
          Are you sure you want to delete staff account <strong>{user.username}</strong> ({ROLES_CONFIG[user.role]?.label || user.role})?
        </p>

        <div className="um-confirm-audit-box">
          <AlertCircle size={16} style={{ flexShrink: 0 }} />
          <span>This account will be marked as deleted and inactive.</span>
        </div>
      </div>

      <div className="um-modal-foot">
        <button type="button" className="um-btn um-btn-secondary" onClick={onClose} disabled={isSubmitting}>
          Cancel
        </button>
        <button 
          type="button" 
          className="um-btn um-btn-danger" 
          onClick={onConfirm}
          disabled={isSubmitting}
        >
          {isSubmitting ? (
            <>
              <RefreshCw size={15} className="um-spin" />
              <span>Deleting...</span>
            </>
          ) : (
            <>
              <Trash2 size={16} />
              <span>Delete User Account</span>
            </>
          )}
        </button>
      </div>
    </div>
  </div>
);

// Unlink Counter Terminal Confirmation Modal Dialog
const UnlinkConfirmationModal = ({ user, counters, onConfirm, onClose, isSubmitting }) => {
  const counterObj = counters.find(c => {
    const cId = c._id || c.id;
    const uCounter = user.counter_id || user.counterId || user.counter?._id || user.counter?.id || (typeof user.counter === 'string' ? user.counter : null);
    return uCounter && (uCounter === cId || uCounter === c.id);
  });

  const cNum = counterObj ? (counterObj.counterNumber || counterObj.number || '—') : '—';
  const deptName = counterObj?.departments?.name || counterObj?.department?.name || 'Station';

  return (
    <div className="um-modal-backdrop" onClick={onClose}>
      <div className="um-modal-box um-modal-sm" onClick={(e) => e.stopPropagation()}>
        <div className="um-modal-head danger">
          <div className="um-modal-title-wrap">
            <div className="um-modal-head-icon bg-rose">
              <Unlink size={18} />
            </div>
            <div>
              <h3 className="um-modal-title" style={{ color: '#DC2626' }}>Confirm Unlink Counter</h3>
              <p className="um-modal-subtitle">Detach this account from its assigned counter station.</p>
            </div>
          </div>
          <button className="um-modal-close" onClick={onClose} aria-label="Close dialog">
            <XCircle size={20} />
          </button>
        </div>

        <div className="um-modal-content-scroll">
          <p className="um-confirm-text">
            Are you sure you want to unlink <strong>Counter {cNum} ({deptName})</strong> from staff account <strong>{user.username}</strong>?
          </p>

          <div className="um-confirm-audit-box warning">
            <AlertTriangle size={16} style={{ flexShrink: 0 }} />
            <span>The account will remain, and its enabled/disabled status will not change.</span>
          </div>
        </div>

        <div className="um-modal-foot">
          <button type="button" className="um-btn um-btn-secondary" onClick={onClose} disabled={isSubmitting}>
            Cancel
          </button>
          <button 
            type="button" 
            className="um-btn um-btn-danger" 
            onClick={onConfirm}
            disabled={isSubmitting}
          >
            {isSubmitting ? (
              <>
                <RefreshCw size={15} className="um-spin" />
                <span>Unlinking...</span>
              </>
            ) : (
              <>
                <Unlink size={16} />
                <span>Unlink Counter</span>
              </>
            )}
          </button>
        </div>
      </div>
    </div>
  );
};

// Status Toggle Modal Dialog
const StatusToggleModal = ({ user, onConfirm, onClose }) => {
  const currentActive = user.isActive !== false && user.is_active !== false;
  const willDisable = currentActive;

  return (
    <div className="um-modal-backdrop" onClick={onClose}>
      <div className="um-modal-box um-modal-sm" onClick={(e) => e.stopPropagation()}>
        <div className="um-modal-head">
          <div className="um-modal-title-wrap">
            <div className={`um-modal-head-icon ${willDisable ? 'bg-amber' : 'bg-emerald'}`}>
              {willDisable ? <Lock size={18} /> : <Unlock size={18} />}
            </div>
            <div>
              <h3 className="um-modal-title">
                {willDisable ? 'Disable Staff Account' : 'Activate Staff Account'}
              </h3>
              <p className="um-modal-subtitle">
                {willDisable 
                  ? 'Temporarily prevent staff member or terminal from logging in.'
                  : 'Re-enable portal and queue access for this account.'}
              </p>
            </div>
          </div>
          <button className="um-modal-close" onClick={onClose} aria-label="Close dialog">
            <XCircle size={20} />
          </button>
        </div>

        <div className="um-modal-content-scroll">
          <p className="um-confirm-text">
            Are you sure you want to {willDisable ? 'disable' : 'enable'} access for <strong>{user.username}</strong>?
          </p>
        </div>

        <div className="um-modal-foot">
          <button type="button" className="um-btn um-btn-secondary" onClick={onClose}>
            Cancel
          </button>
          <button 
            type="button" 
            className={`um-btn ${willDisable ? 'um-btn-warning' : 'um-btn-primary'}`}
            onClick={onConfirm}
          >
            {willDisable ? <Lock size={15} /> : <Unlock size={15} />}
            <span>{willDisable ? 'Disable Account' : 'Activate Account'}</span>
          </button>
        </div>
      </div>
    </div>
  );
};

export default UserManagement;