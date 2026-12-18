import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { useSocket } from '../context/SocketContext';
import { useAuth } from '../context/AuthContext';
import { useSettings } from '../context/SettingsContext';
import { counterService } from '../services/counterService';
import { departmentService } from '../services/departmentService';
import { apiService } from '../services/apiService';
import { openExternalUrl } from '../utils/openExternalUrl';
import { useCounterAppearance } from '../hooks/useCounterAppearance';
import AppearanceSelector from './AppearanceSelector';
import OrganizationBrand from './OrganizationBrand';
import {
  ListOrdered,
  Monitor,
  RotateCcw,
  CheckCircle2,
  FastForward,
  PauseCircle,
  ArrowRightLeft,
  User,
  Users,
  Clock,
  Activity,
  ChevronDown,
  AlertCircle,
  Check,
  LogOut,
  Maximize2,
  Minimize2,
  Search,
  Ticket,
  X,
  Keyboard,
  Coffee,
  Play,
  ExternalLink,
  ArrowLeft,
  Radio
} from 'lucide-react';
import '../styles/CounterControl.css';

/**
 * Professional Healthcare Queue Control Console
 * Production design matching the visual reference and Dashboard design standards.
 */
const CounterControl = ({ initialCounterId = null, standalone = true }) => {
  const socket = useSocket();
  const { user, logout } = useAuth();
  const { settings: systemSettings } = useSettings();
  const navigate = useNavigate();
  const params = useParams();

  // --------------------------------------------------------------------------
  // Core State
  // --------------------------------------------------------------------------
  const [counters, setCounters] = useState([]);
  const [selectedCounterId, setSelectedCounterId] = useState(() => {
    return initialCounterId ||
           params.counterId ||
           sessionStorage.getItem('qms_selected_counter_id') ||
           localStorage.getItem('qms_selected_counter_id') ||
           sessionStorage.getItem('selectedCounterId') ||
           localStorage.getItem('selectedCounterId') ||
           '';
  });
  const [currentCounter, setCurrentCounter] = useState(null);
  const [departments, setDepartments] = useState([]);
  const [activeTicket, setActiveTicket] = useState(null);
  const [waitingQueue, setWaitingQueue] = useState([]);
  const [heldTickets, setHeldTickets] = useState([]);
  const [heldLoading, setHeldLoading] = useState(false);
  const [heldError, setHeldError] = useState(null);
  const [resumingTicketIds, setResumingTicketIds] = useState({});
  const [queueActiveTab, setQueueActiveTab] = useState('waiting'); // 'waiting' | 'held'
  const [counterStatus, setCounterStatus] = useState('active'); // 'active' | 'break' | 'offline'
  const counterStatusRef = useRef('active');
  counterStatusRef.current = counterStatus;

  // Statistics & Live Timing
  const [serviceDuration, setServiceDuration] = useState('00:00');
  const [stats, setStats] = useState({
    servedToday: 0,
    skippedToday: 0,
    waitingCount: 0,
    avgWaitTime: '—',
    avgServiceTime: '—'
  });

  // UI Feedback, Loading & Modals
  const [actionLoading, setActionLoading] = useState({
    callNext: false,
    recall: false,
    complete: false,
    skip: false,
    hold: false,
    transfer: false,
    statusChange: false,
    retryAnnouncement: false
  });
  /** Announcement delivery failure for current call (queue still valid — retry voice only). */
  const [pendingVoiceRetry, setPendingVoiceRetry] = useState(null);
  const [toasts, setToasts] = useState([]);
  const [showTransferModal, setShowTransferModal] = useState(false);
  const [showShortcutsModal, setShowShortcutsModal] = useState(false);
  const [transferTargetDept, setTransferTargetDept] = useState('');
  const [transferNote, setTransferNote] = useState('');
  const [isTransferring, setIsTransferring] = useState(false);

  // Filters & Dropdowns
  const [queueSearch, setQueueSearch] = useState('');
  const [priorityFilter, setPriorityFilter] = useState('all');
  const [statusDropdownOpen, setStatusDropdownOpen] = useState(false);
  const [userDropdownOpen, setUserDropdownOpen] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [connectionStatus, setConnectionStatus] = useState('connected');
  const [isStateUncertain, setIsStateUncertain] = useState(false);

  // 8-Second Shared Cooldown for Call Next & Recall
  const [callCooldownSeconds, setCallCooldownSeconds] = useState(0);
  const callCooldownEndRef = useRef(0);
  const callCooldownIntervalRef = useRef(null);
  const cooldownChannelRef = useRef(null);

  const startCooldownTimer = useCallback((durationMs) => {
    const ms = Math.max(0, Number(durationMs) || 0);
    if (ms <= 0) return;
    const targetEnd = Date.now() + ms;
    if (targetEnd <= callCooldownEndRef.current && callCooldownEndRef.current > Date.now()) {
      return;
    }
    callCooldownEndRef.current = targetEnd;
    const remainingSec = Math.max(0, Math.ceil((targetEnd - Date.now()) / 1000));
    setCallCooldownSeconds(remainingSec);

    if (callCooldownIntervalRef.current) {
      clearInterval(callCooldownIntervalRef.current);
    }
    callCooldownIntervalRef.current = setInterval(() => {
      const remaining = Math.max(0, Math.ceil((callCooldownEndRef.current - Date.now()) / 1000));
      setCallCooldownSeconds(remaining);
      if (remaining <= 0) {
        clearInterval(callCooldownIntervalRef.current);
        callCooldownIntervalRef.current = null;
        callCooldownEndRef.current = 0;
      }
    }, 200);
  }, []);

  const broadcastCooldownStarted = useCallback((counterId, durationMs = 8000) => {
    if (cooldownChannelRef.current && counterId) {
      try {
        cooldownChannelRef.current.postMessage({
          type: 'CALL_COOLDOWN_STARTED',
          counterId: String(counterId),
          durationMs,
          cooldownUntil: Date.now() + durationMs
        });
      } catch (_) {}
    }
  }, []);

  useEffect(() => {
    if (typeof window !== 'undefined' && typeof BroadcastChannel !== 'undefined') {
      try {
        const channel = new BroadcastChannel('qms_queue_control_cooldown');
        cooldownChannelRef.current = channel;
        channel.onmessage = (event) => {
          const { type, counterId, durationMs, cooldownUntil } = event.data || {};
          const thisCounterId = currentCounterRef.current?.id || currentCounterRef.current?._id;
          if (type === 'CALL_COOLDOWN_STARTED' && String(counterId) === String(thisCounterId)) {
            const ms = cooldownUntil ? (cooldownUntil - Date.now()) : (durationMs || 8000);
            if (ms > 0) {
              startCooldownTimer(ms);
            }
          }
        };
      } catch (_) {}
    }
    return () => {
      if (cooldownChannelRef.current) {
        try { cooldownChannelRef.current.close(); } catch (_) {}
        cooldownChannelRef.current = null;
      }
      if (callCooldownIntervalRef.current) {
        clearInterval(callCooldownIntervalRef.current);
        callCooldownIntervalRef.current = null;
      }
    };
  }, [startCooldownTimer]);

  // Debounce & Lock Refs for Button spam prevention
  const isExecutingActionRef = useRef(false);
  const lastActionTimestampRef = useRef(0);
  const activeTicketRef = useRef(activeTicket);
  const currentCounterRef = useRef(currentCounter);

  // Queue synchronization & sequence guards
  const queueFetchSeqRef = useRef(0);
  const heldFetchSeqRef = useRef(0);
  const queueRefreshTimerRef = useRef(null);
  const qmsDetailSeqRef = useRef(0);
  const qmsSelectedRef = useRef(null);

  const extractDeptId = useCallback((entity) => {
    if (!entity) return null;
    if (typeof entity === 'string') return entity;
    const raw = entity.departmentId ||
                entity.department_id ||
                entity.department?.id ||
                entity.department?._id ||
                (typeof entity.department === 'string' ? entity.department : null);
    return raw ? String(raw) : null;
  }, []);

  useEffect(() => {
    activeTicketRef.current = activeTicket;
  }, [activeTicket]);

  useEffect(() => {
    currentCounterRef.current = currentCounter;
  }, [currentCounter]);

  useEffect(() => {
    return () => {
      if (queueRefreshTimerRef.current) {
        clearTimeout(queueRefreshTimerRef.current);
      }
    };
  }, []);

  // --------------------------------------------------------------------------
  // Toast Notification System
  // --------------------------------------------------------------------------
  const showToast = useCallback((message, type = 'info') => {
    const id = Date.now() + Math.random().toString(36).substr(2, 5);
    setToasts(prev => [...prev, { id, message, type }]);
    setTimeout(() => {
      setToasts(prev => prev.filter(t => t.id !== id));
    }, 4000);
  }, []);

  const removeToast = useCallback((id) => {
    setToasts(prev => prev.filter(t => t.id !== id));
  }, []);

  // --------------------------------------------------------------------------
  // Fullscreen Handler (Standalone only)
  // --------------------------------------------------------------------------
  const toggleFullscreen = () => {
    if (!document.fullscreenElement) {
      document.documentElement.requestFullscreen().catch(err => {
        console.error('Fullscreen request failed:', err);
      });
      setIsFullscreen(true);
    } else {
      if (document.exitFullscreen) {
        document.exitFullscreen().catch(err => {
          console.error('Exit fullscreen failed:', err);
        });
      }
      setIsFullscreen(false);
    }
  };

  // --------------------------------------------------------------------------
  // Initial Data Loading & Department Queue Fetch
  // --------------------------------------------------------------------------
  const loadInitialData = useCallback(async () => {
    try {
      const [countersData, deptsData] = await Promise.all([
        counterService.getAllCounters().catch(err => {
          console.error('Failed to fetch counters:', err);
          return [];
        }),
        departmentService.getDepartments().catch(err => {
          console.error('Failed to fetch departments:', err);
          return [];
        })
      ]);

      const validCounters = Array.isArray(countersData) ? countersData : [];
      setCounters(validCounters);
      setDepartments(Array.isArray(deptsData) ? deptsData : []);

      if (validCounters.length > 0) {
        let initialId = selectedCounterId;
        const userAssignedCounterId = (user && user.role !== 'admin') ? (user.counter_id || user.counterId || user.counter?.id) : null;

        if (userAssignedCounterId) {
          // Strict Operator Authorization: An operator cannot control a counter they are not assigned to
          initialId = userAssignedCounterId;
        } else {
          // Admin or unassigned: URL param, storage hints, or fallback
          initialId = params.counterId ||
                      selectedCounterId ||
                      sessionStorage.getItem('qms_selected_counter_id') ||
                      localStorage.getItem('qms_selected_counter_id') ||
                      sessionStorage.getItem('selectedCounterId') ||
                      localStorage.getItem('selectedCounterId');
        }

        let matched = validCounters.find(c => String(c.id || c._id) === String(initialId));
        if (matched) {
          initialId = matched.id || matched._id;
        } else {
          initialId = validCounters[0].id || validCounters[0]._id;
        }

        setSelectedCounterId(initialId);
        sessionStorage.setItem('qms_selected_counter_id', initialId);
        localStorage.setItem('qms_selected_counter_id', initialId);
        await loadCounterDetails(initialId);
      }
    } catch (error) {
      console.error('❌ Error loading CounterControl initial data:', error);
      showToast('Failed to connect to backend service', 'error');
    }
  }, [selectedCounterId, showToast, user, params.counterId]);

  const scheduleQueueRefresh = useCallback((deptId) => {
    if (!deptId) return;
    if (queueRefreshTimerRef.current) {
      clearTimeout(queueRefreshTimerRef.current);
    }
    queueRefreshTimerRef.current = setTimeout(() => {
      loadDepartmentQueue(deptId);
      loadHeldTickets(deptId);
    }, 250);
  }, []);

  const loadCounterDetails = async (counterId) => {
    if (!counterId) return;
    const qmsSeq = ++qmsDetailSeqRef.current;
    const qmsChanged = String(qmsSelectedRef.current) !== String(counterId);
    qmsSelectedRef.current = counterId;

    if (qmsChanged) {
      queueFetchSeqRef.current++;
      heldFetchSeqRef.current++;
      if (queueRefreshTimerRef.current) {
        clearTimeout(queueRefreshTimerRef.current);
        queueRefreshTimerRef.current = null;
      }
      currentCounterRef.current = { id: counterId, enabled: false, status: 'offline' };
      activeTicketRef.current = null;
      setCurrentCounter(currentCounterRef.current);
      setActiveTicket(null);
      setWaitingQueue([]);
      setHeldTickets([]);
      setCounterStatus('offline');
      setStats({ servedToday: 0, skippedToday: 0, waitingCount: 0, avgWaitTime: '—', avgServiceTime: '—' });
      callCooldownEndRef.current = 0;
      if (callCooldownIntervalRef.current) {
        clearInterval(callCooldownIntervalRef.current);
        callCooldownIntervalRef.current = null;
      }
      setCallCooldownSeconds(0);
    }

    try {
      const counterData = await counterService.getCounter(counterId);
      if (qmsSeq !== qmsDetailSeqRef.current || String(qmsSelectedRef.current) !== String(counterId)) {
        return;
      }
      if (counterData && String(counterData.id || counterData._id) === String(counterId)) {
        currentCounterRef.current = counterData;
        setCurrentCounter(counterData);
        const rawStatus = (counterData.status || '').toLowerCase();
        const activeT = counterData.currentTicket || counterData.current_ticket;
        setCounterStatus(
          rawStatus === 'break'
            ? 'break'
            : (rawStatus === 'offline' || rawStatus === 'disabled' || counterData.enabled === false
              ? 'offline'
              : (rawStatus === 'busy' || rawStatus === 'serving' || activeT ? 'busy' : 'active'))
        );

        activeTicketRef.current = activeT || null;
        if (activeT) {
          setActiveTicket(activeT);
        } else {
          setActiveTicket(null);
        }

        if (counterData.callCooldownRemainingMs > 0) {
          startCooldownTimer(counterData.callCooldownRemainingMs);
        } else if (counterData.callCooldownUntil && counterData.callCooldownUntil > Date.now()) {
          startCooldownTimer(counterData.callCooldownUntil - Date.now());
        }

        const deptId = extractDeptId(counterData);
        if (deptId) {
          loadDepartmentQueue(deptId);
          loadHeldTickets(deptId);
        }

        fetchCounterStats(counterId);
      }
    } catch (error) {
      console.error(`❌ Error loading counter ${counterId}:`, error);
      showToast('Failed to load counter information', 'error');
    }
  };

  const loadDepartmentQueue = async (deptId) => {
    if (!deptId) return;
    const fetchSeq = ++queueFetchSeqRef.current;
    try {
      const queueData = await departmentService.getQueue(deptId);
      if (fetchSeq !== queueFetchSeqRef.current) return;

      // Department reassignment guard: discard if counter is no longer in this department
      const currentDeptId = extractDeptId(currentCounterRef.current);
      if (currentDeptId && String(deptId) !== String(currentDeptId)) return;

      const queueArr = Array.isArray(queueData) ? queueData : [];
      setWaitingQueue(queueArr);
      setStats(prev => ({ ...prev, waitingCount: queueArr.length }));

      // Fetch department stats for skipped count if supported
      if (typeof departmentService.getDepartmentStats === 'function') {
        const deptStats = await departmentService.getDepartmentStats(deptId).catch(() => null);
        if (fetchSeq !== queueFetchSeqRef.current) return;
        if (currentDeptId && String(deptId) !== String(extractDeptId(currentCounterRef.current))) return;
        if (deptStats && typeof deptStats.skippedToday === 'number') {
          setStats(prev => ({ ...prev, skippedToday: deptStats.skippedToday }));
        }
      }
    } catch (error) {
      console.error(`❌ Error fetching queue for department ${deptId}:`, error);
    }
  };

  const loadHeldTickets = async (deptId) => {
    if (!deptId) return;
    const fetchSeq = ++heldFetchSeqRef.current;
    setHeldLoading(true);
    setHeldError(null);
    try {
      const tickets = await departmentService.getHeldTickets(deptId);
      if (fetchSeq !== heldFetchSeqRef.current) return;

      // Department reassignment guard: discard if counter is no longer in this department
      const currentDeptId = extractDeptId(currentCounterRef.current);
      if (currentDeptId && String(deptId) !== String(currentDeptId)) return;

      const ticketsArr = Array.isArray(tickets) ? tickets : [];
      setHeldTickets(ticketsArr);
    } catch (error) {
      if (fetchSeq !== heldFetchSeqRef.current) return;
      console.error(`❌ Error fetching held tickets for department ${deptId}:`, error);
      const errMsg = error?.response?.data?.error || error?.message || 'Failed to load held tickets';
      setHeldError(errMsg);
    } finally {
      if (fetchSeq === heldFetchSeqRef.current) {
        setHeldLoading(false);
      }
    }
  };

  const handleResumeTicket = async (ticket) => {
    const ticketId = ticket?.id || ticket?._id;
    if (!ticketId || resumingTicketIds[ticketId]) return;

    setResumingTicketIds(prev => ({ ...prev, [ticketId]: true }));
    try {
      await counterService.resumeTicket(ticketId);
      showToast(`Ticket ${ticket.ticketNumber} resumed to waiting queue`, 'success');
      const myDeptId = extractDeptId(currentCounterRef.current);
      if (myDeptId) {
        loadDepartmentQueue(myDeptId);
        loadHeldTickets(myDeptId);
      }
    } catch (error) {
      console.error(`❌ Error resuming ticket ${ticket.ticketNumber}:`, error);
      const errMsg = error?.response?.data?.error || error?.message || 'Failed to resume ticket';
      showToast(errMsg, 'error');
      // Reconcile authoritative state
      const myDeptId = extractDeptId(currentCounterRef.current);
      if (myDeptId) {
        loadDepartmentQueue(myDeptId);
        loadHeldTickets(myDeptId);
      }
    } finally {
      setResumingTicketIds(prev => {
        const next = { ...prev };
        delete next[ticketId];
        return next;
      });
    }
  };

  const fetchCounterStats = async (counterId) => {
    try {
      const counterStats = await counterService.getCounterStats(counterId).catch(() => null);
      if (counterStats) {
        const served = counterStats.todayTicketsCount ?? counterStats.ticketsServedToday ?? counterStats.servedToday ?? 0;
        const skipped = counterStats.skippedToday ?? counterStats.todaySkippedCount ?? 0;
        setStats(prev => ({
          ...prev,
          servedToday: served,
          skippedToday: skipped || prev.skippedToday || 0,
          avgServiceTime: (served > 0 && counterStats.avgServiceTime)
            ? `${Math.round(counterStats.avgServiceTime)}m`
            : '—'
        }));
      }
    } catch (err) {
      console.error('Error loading counter stats:', err);
    }
  };

  useEffect(() => {
    loadInitialData();
  }, []);

  useEffect(() => {
    loadInitialData();
  }, []);

  useEffect(() => {
    if (params.counterId && params.counterId !== selectedCounterId) {
      if (user && user.role !== 'admin' && (user.counter_id || user.counterId)) {
        const assignedId = user.counter_id || user.counterId;
        if (String(params.counterId) !== String(assignedId)) {
          console.warn(`[Security] Unauthorized counter URL hint ${params.counterId} ignored. Reconciling to assigned counter ${assignedId}`);
          setSelectedCounterId(assignedId);
          sessionStorage.setItem('qms_selected_counter_id', assignedId);
          localStorage.setItem('qms_selected_counter_id', assignedId);
          loadCounterDetails(assignedId);
          return;
        }
      }
      setSelectedCounterId(params.counterId);
      sessionStorage.setItem('qms_selected_counter_id', params.counterId);
      localStorage.setItem('qms_selected_counter_id', params.counterId);
      loadCounterDetails(params.counterId);
    }
  }, [params.counterId, user, selectedCounterId]);

  useEffect(() => {
    if (user && user.role !== 'admin' && (user.counter_id || user.counterId)) {
      const assignedId = user.counter_id || user.counterId;
      if (String(selectedCounterId) !== String(assignedId)) {
        console.log(`[Security] Operator assigned counter changed to ${assignedId}. Reconciling workstation.`);
        setSelectedCounterId(assignedId);
        sessionStorage.setItem('qms_selected_counter_id', assignedId);
        localStorage.setItem('qms_selected_counter_id', assignedId);
        loadCounterDetails(assignedId);
      }
    }
  }, [user, selectedCounterId]);

  const handleCounterChange = (newCounterId) => {
    if (user && user.role !== 'admin' && (user.counter_id || user.counterId)) {
      const assignedId = user.counter_id || user.counterId;
      if (String(newCounterId) !== String(assignedId)) {
        showToast('You are only authorized to operate your assigned counter station', 'error');
        return;
      }
    }
    setSelectedCounterId(newCounterId);
    sessionStorage.setItem('qms_selected_counter_id', newCounterId);
    localStorage.setItem('qms_selected_counter_id', newCounterId);
    loadCounterDetails(newCounterId);
    showToast(`Switched to counter station`, 'info');
  };

  // --------------------------------------------------------------------------
  // Live Service Elapsed Timer
  // --------------------------------------------------------------------------
  useEffect(() => {
    if (!activeTicket) {
      setServiceDuration('00:00');
      return;
    }

    const calculateElapsed = () => {
      const startTime = activeTicket.servedAt || activeTicket.calledAt || activeTicket.createdAt || new Date();
      const startMs = new Date(startTime).getTime();
      const nowMs = Date.now();
      const diffSecs = Math.max(0, Math.floor((nowMs - startMs) / 1000));

      const mins = Math.floor(diffSecs / 60);
      const secs = diffSecs % 60;
      return `${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
    };

    setServiceDuration(calculateElapsed());
    const interval = setInterval(() => {
      setServiceDuration(calculateElapsed());
    }, 1000);

    return () => clearInterval(interval);
  }, [activeTicket]);

  // --------------------------------------------------------------------------
  // Counter Workstation Socket Presence Registration
  // --------------------------------------------------------------------------
  const loadCounterDetailsRef = useRef(null);
  loadCounterDetailsRef.current = loadCounterDetails;

  useEffect(() => {
    if (!socket || !selectedCounterId) return;

    const registerCounterPresence = () => {
      socket.emit('join-counter', { counterId: selectedCounterId, token: apiService.getToken() });
    };

    registerCounterPresence();

    const heartbeatTimer = setInterval(() => {
      if (socket.connected) {
        socket.emit('counter-heartbeat', { counterId: selectedCounterId, token: apiService.getToken() });
        // Self-heal: still shown Offline while connected (e.g. the status read on reconnect
        // raced the server restoring presence) -> announce presence again; the server then
        // restores the status and broadcasts counter-status-changed, which re-reads it below.
        if (counterStatusRef.current === 'offline' && currentCounterRef.current?.enabled !== false) {
          registerCounterPresence();
        }
      }
    }, 10000);

    const onConnect = () => registerCounterPresence();
    const onReconnect = () => registerCounterPresence();

    // Keep the shown status in step with server presence changes for this counter.
    const onCounterStatusChanged = (payload) => {
      const changedId = payload?.counterId || payload?.id;
      if (!changedId || String(changedId) !== String(selectedCounterId)) return;
      const liveConnected = Boolean(socket.socket ? socket.socket.connected : socket.connected);
      if (payload?.online === false && liveConnected) {
        // A stale offline timer fired for a counter that is connected right now.
        registerCounterPresence();
        return;
      }
      if (loadCounterDetailsRef.current) loadCounterDetailsRef.current(selectedCounterId);
    };

    socket.on('connect', onConnect);
    socket.on('reconnect', onReconnect);
    socket.on('counter-status-changed', onCounterStatusChanged);

    return () => {
      clearInterval(heartbeatTimer);
      socket.off('connect', onConnect);
      socket.off('reconnect', onReconnect);
      socket.off('counter-status-changed', onCounterStatusChanged);
    };
  }, [socket, selectedCounterId]);

  // --------------------------------------------------------------------------
  // Real-Time Socket.IO Synchronization
  // --------------------------------------------------------------------------
  useEffect(() => {
    if (!socket) return;

    const handleConnect = () => {
      setConnectionStatus('connected');
      if (selectedCounterId) loadCounterDetails(selectedCounterId);
    };
    const handleDisconnect = () => setConnectionStatus('disconnected');
    const handleReconnect = () => {
      setConnectionStatus('connected');
      if (selectedCounterId) loadCounterDetails(selectedCounterId);
    };

    const handleTicketGenerated = (newTicket) => {
      if (!newTicket) return;
      const counterDeptId = extractDeptId(currentCounterRef.current);
      const ticketDeptId = extractDeptId(newTicket?.ticket || newTicket);

      if (counterDeptId && ticketDeptId && String(counterDeptId) === String(ticketDeptId)) {
        const actualTicket = newTicket?.ticket || newTicket;
        setWaitingQueue(prev => {
          const exists = prev.some(t => String(t.id || t._id) === String(actualTicket.id || actualTicket._id));
          if (exists) return prev;
          return [...prev, actualTicket];
        });
        setStats(prev => ({ ...prev, waitingCount: prev.waitingCount + 1 }));
        showToast(`New ticket queued: ${actualTicket.ticketNumber}`, 'info');
        scheduleQueueRefresh(counterDeptId);
      }
    };

    const handleTokenCalled = (payload) => {
      const calledTicket = payload?.ticket || payload;
      const counterInfo = payload?.counter;
      const thisCounterId = currentCounterRef.current?.id || currentCounterRef.current?._id;

      if (counterInfo && String(counterInfo.id || counterInfo._id) === String(thisCounterId)) {
        setActiveTicket(calledTicket);
        if (counterInfo.callCooldownRemainingMs > 0) {
          startCooldownTimer(counterInfo.callCooldownRemainingMs);
        } else if (counterInfo.callCooldownUntil && counterInfo.callCooldownUntil > Date.now()) {
          startCooldownTimer(counterInfo.callCooldownUntil - Date.now());
        }
        if (counterInfo) {
          setCurrentCounter(counterInfo);
          const rawStatus = (counterInfo.status || '').toLowerCase();
          setCounterStatus(
            rawStatus === 'break'
              ? 'break'
              : (rawStatus === 'offline' || rawStatus === 'disabled' || counterInfo.enabled === false
                ? 'offline'
                : 'busy')
          );
        }
      }

      const myDeptId = extractDeptId(currentCounterRef.current);
      const ticketDeptId = extractDeptId(calledTicket);

      // Explicit department mismatch -> ignore event completely
      if (ticketDeptId && myDeptId && String(ticketDeptId) !== String(myDeptId)) {
        return;
      }

      if (calledTicket && myDeptId) {
        const ticketId = String(calledTicket.id || calledTicket._id || '');
        setWaitingQueue(prev => {
          const inQueue = prev.some(t => String(t.id || t._id) === ticketId);
          if (inQueue) {
            const nextQueue = prev.filter(t => String(t.id || t._id) !== ticketId);
            setStats(s => ({ ...s, waitingCount: Math.max(0, s.waitingCount - 1) }));
            scheduleQueueRefresh(myDeptId);
            return nextQueue;
          }
          // Ticket not in waitingQueue (duplicate call, recall, or missing dept identifier)
          if (!ticketDeptId) {
            scheduleQueueRefresh(myDeptId);
          }
          return prev;
        });
      }
    };

    const handleTokenCompleted = (payload) => {
      const completedTicket = payload?.ticket || payload;
      const counterInfo = payload?.counter;
      const thisCounterId = currentCounterRef.current?.id || currentCounterRef.current?._id;
      const myDeptId = extractDeptId(currentCounterRef.current);
      const ticketDeptId = extractDeptId(completedTicket);

      if (counterInfo && String(counterInfo.id || counterInfo._id) === String(thisCounterId)) {
        setActiveTicket(null);
        setStats(prev => ({ ...prev, servedToday: prev.servedToday + 1 }));
        if (counterInfo) {
          setCurrentCounter(counterInfo);
          const rawStatus = (counterInfo.status || '').toLowerCase();
          setCounterStatus(
            rawStatus === 'break'
              ? 'break'
              : (rawStatus === 'offline' || rawStatus === 'disabled' || counterInfo.enabled === false
                ? 'offline'
                : 'active')
          );
        } else {
          setCounterStatus('active');
        }
      } else if (activeTicketRef.current && completedTicket && String(activeTicketRef.current.id || activeTicketRef.current._id) === String(completedTicket.id || completedTicket._id)) {
        setActiveTicket(null);
        setStats(prev => ({ ...prev, servedToday: prev.servedToday + 1 }));
        setCounterStatus('active');
      }

      if (myDeptId && (!ticketDeptId || String(ticketDeptId) === String(myDeptId))) {
        scheduleQueueRefresh(myDeptId);
      }
    };

    const handleTokenRecalled = (payload) => {
      const recalledTicket = payload?.ticket || payload;
      const counterInfo = payload?.counter;
      const thisCounterId = currentCounterRef.current?.id || currentCounterRef.current?._id;
      const payloadCounterId = counterInfo?.id || counterInfo?._id || payload?.counterId;

      if (payloadCounterId && String(payloadCounterId) === String(thisCounterId)) {
        // Authoritative sync — never keep a stale React ticket after recall
        if (recalledTicket && (recalledTicket.ticketNumber || recalledTicket.ticket_number)) {
          setActiveTicket({
            ...recalledTicket,
            ticketNumber: recalledTicket.ticketNumber || recalledTicket.ticket_number,
            isRecall: true,
          });
        }
        if (counterInfo) {
          setCurrentCounter((prev) => ({
            ...(prev || {}),
            ...counterInfo,
            currentTicket: recalledTicket
              ? { ...recalledTicket, isRecall: true }
              : prev?.currentTicket,
          }));
        }
        showToast(`📢 Recalling Ticket ${recalledTicket.ticketNumber || recalledTicket.ticket_number}`, 'info');
        if (counterInfo?.callCooldownRemainingMs > 0) {
          startCooldownTimer(counterInfo.callCooldownRemainingMs);
        } else if (counterInfo?.callCooldownUntil && counterInfo.callCooldownUntil > Date.now()) {
          startCooldownTimer(counterInfo.callCooldownUntil - Date.now());
        } else if (typeof payload?.cooldownRemainingMs === 'number' && payload.cooldownRemainingMs > 0) {
          startCooldownTimer(payload.cooldownRemainingMs);
        }
      }
    };

    const handleTicketSkipped = (payload) => {
      const ticket = payload?.ticket || payload;
      const counterInfo = payload?.counter;
      const thisCounterId = currentCounterRef.current?.id || currentCounterRef.current?._id;
      const myDeptId = extractDeptId(currentCounterRef.current);
      const ticketDeptId = extractDeptId(ticket);

      if (counterInfo && String(counterInfo.id || counterInfo._id) === String(thisCounterId)) {
        setActiveTicket(null);
        setStats(prev => ({ ...prev, skippedToday: (prev.skippedToday || 0) + 1 }));
        setCounterStatus('active');
      }

      if (ticketDeptId && myDeptId && String(ticketDeptId) !== String(myDeptId)) {
        return;
      }

      if (ticket && myDeptId) {
        const ticketId = String(ticket.id || ticket._id || '');
        setWaitingQueue(prev => {
          const inQueue = prev.some(t => String(t.id || t._id) === ticketId);
          if (inQueue) {
            const nextQueue = prev.filter(t => String(t.id || t._id) !== ticketId);
            setStats(s => ({ ...s, waitingCount: Math.max(0, s.waitingCount - 1) }));
            scheduleQueueRefresh(myDeptId);
            return nextQueue;
          }
          if (!ticketDeptId) {
            scheduleQueueRefresh(myDeptId);
          }
          return prev;
        });
      }
    };

    const handleTicketHeld = (payload) => {
      const ticket = payload?.ticket || payload;
      const counterInfo = payload?.counter;
      const thisCounterId = currentCounterRef.current?.id || currentCounterRef.current?._id;
      const myDeptId = extractDeptId(currentCounterRef.current);
      const ticketDeptId = extractDeptId(ticket);

      if (counterInfo && String(counterInfo.id || counterInfo._id) === String(thisCounterId)) {
        setActiveTicket(null);
        setCounterStatus('active');
      }

      if (ticketDeptId && myDeptId && String(ticketDeptId) !== String(myDeptId)) {
        return;
      }

      if (ticket && myDeptId) {
        const ticketId = String(ticket.id || ticket._id || '');
        setWaitingQueue(prev => {
          const inQueue = prev.some(t => String(t.id || t._id) === ticketId);
          if (inQueue) {
            const nextQueue = prev.filter(t => String(t.id || t._id) !== ticketId);
            setStats(s => ({ ...s, waitingCount: Math.max(0, s.waitingCount - 1) }));
            scheduleQueueRefresh(myDeptId);
            return nextQueue;
          }
          if (!ticketDeptId) {
            scheduleQueueRefresh(myDeptId);
          }
          return prev;
        });
      }

      if (myDeptId && (!ticketDeptId || String(ticketDeptId) === String(myDeptId))) {
        loadHeldTickets(myDeptId);
      }
    };

    const handleTicketResumed = (payload) => {
      const resumedTicket = payload?.ticket || payload;
      const myDeptId = extractDeptId(currentCounterRef.current);
      const ticketDeptId = extractDeptId(resumedTicket);
      if (myDeptId && (!ticketDeptId || String(ticketDeptId) === String(myDeptId))) {
        scheduleQueueRefresh(myDeptId);
        loadHeldTickets(myDeptId);
      }
    };

    const handleTicketTransferred = (payload) => {
      const myDeptId = extractDeptId(currentCounterRef.current);
      if (myDeptId) {
        scheduleQueueRefresh(myDeptId);
        loadHeldTickets(myDeptId);
      }
    };

    const handleCounterUpdated = (updatedCounter) => {
      if (!updatedCounter) return;
      const thisCounterId = currentCounterRef.current?.id || currentCounterRef.current?._id;
      if (String(updatedCounter.id || updatedCounter._id) === String(thisCounterId)) {
        setCurrentCounter(updatedCounter);
        if (updatedCounter.callCooldownRemainingMs > 0) {
          startCooldownTimer(updatedCounter.callCooldownRemainingMs);
        } else if (updatedCounter.callCooldownUntil && updatedCounter.callCooldownUntil > Date.now()) {
          startCooldownTimer(updatedCounter.callCooldownUntil - Date.now());
        }
        const rawStatus = (updatedCounter.status || '').toLowerCase();
        setCounterStatus(
          rawStatus === 'break'
            ? 'break'
            : (rawStatus === 'offline' || rawStatus === 'disabled' || updatedCounter.enabled === false
              ? 'offline'
              : (rawStatus === 'busy' || rawStatus === 'serving' ? 'busy' : 'active'))
        );
      }
    };

    const handleCounterCallCooldown = (payload) => {
      if (!payload) return;
      const thisCounterId = currentCounterRef.current?.id || currentCounterRef.current?._id;
      if (thisCounterId && String(payload.counterId) === String(thisCounterId)) {
        const remaining = payload.remainingMs || (payload.cooldownUntil ? payload.cooldownUntil - Date.now() : 8000);
        if (remaining > 0) {
          startCooldownTimer(remaining);
        }
      }
    };

    const handleQueueCountUpdated = (payload) => {
      const counterDeptId = extractDeptId(currentCounterRef.current);

      if (payload && counterDeptId) {
        const payloadDeptId = payload.departmentId || payload.department_id;
        if (!payloadDeptId || String(payloadDeptId) === String(counterDeptId)) {
          if (typeof payload.waitingCount === 'number') {
            setStats(prev => ({ ...prev, waitingCount: payload.waitingCount }));
          }
          scheduleQueueRefresh(counterDeptId);
        }
      }
    };

    const handleVoiceUnavailable = (payload) => {
      if (!payload) return;
      const thisCounterId = currentCounterRef.current?.id || currentCounterRef.current?._id;
      const matchesCounter = payload.counterId && thisCounterId && String(payload.counterId) === String(thisCounterId);
      const matchesTicket = activeTicketRef.current && (
        String(activeTicketRef.current.ticketNumber) === String(payload.ticketNumber) ||
        String(activeTicketRef.current.id || activeTicketRef.current._id) === String(payload.ticketId)
      );

      if (matchesCounter || matchesTicket) {
        const overload = payload.reason === 'queue_overload' || payload.type === 'voice_queue_overload';
        if (payload.retryable !== false) {
          setPendingVoiceRetry({
            failureId: payload.failureId || null,
            ticketNumber: payload.ticketNumber,
            counterNumber: payload.counterNumber,
            counterId: payload.counterId || thisCounterId,
            isRecall: Boolean(payload.isRecall),
            reason: payload.reason || (overload ? 'queue_overload' : 'unavailable_speech'),
          });
        }
        showToast(
          overload
            ? `Queue call valid for ${payload.ticketNumber || 'ticket'}; voice not delivered (queue full). Retry announcement — do not call another ticket.`
            : `Queue call valid for ${payload.ticketNumber || 'ticket'}; voice announcement not delivered. Retry announcement if needed.`,
          'warning'
        );
      }
    };

    const handleAllTicketsReset = () => {
      setActiveTicket(null);
      setWaitingQueue([]);
      setHeldTickets([]);
      setServiceDuration('00:00');
      setStats(prev => ({
        ...prev,
        servedToday: 0,
        skippedToday: 0,
        waitingCount: 0,
        avgWaitTime: '—',
        avgServiceTime: '—'
      }));
      // Preserve break, paused, offline, or disabled status; only busy/serving transitions to active
      setCounterStatus(prev => {
        if (prev === 'break' || prev === 'offline' || prev === 'paused') {
          return prev;
        }
        return 'active';
      });
      showToast('All tickets have been reset by administrator', 'info');
      if (selectedCounterId) {
        loadCounterDetails(selectedCounterId);
      }
    };

    const refreshCleared = () => { const id=extractDeptId(currentCounterRef.current); if(id)loadDepartmentQueue(id); };
    socket.on('pending-queue-cleared',refreshCleared);
    window.addEventListener('qms-pending-queue-cleared',refreshCleared);
    socket.on('connect', handleConnect);
    socket.on('disconnect', handleDisconnect);
    socket.on('reconnect', handleReconnect);
    socket.on('ticket-generated', handleTicketGenerated);
    socket.on('new-ticket', handleTicketGenerated);
    socket.on('token-called', handleTokenCalled);
    socket.on('ticket-called', handleTokenCalled);
    socket.on('token-completed', handleTokenCompleted);
    socket.on('ticket-completed', handleTokenCompleted);
    socket.on('token-recalled', handleTokenRecalled);
    socket.on('ticket-recalled', handleTokenRecalled);
    socket.on('ticket-skipped', handleTicketSkipped);
    socket.on('token-skipped', handleTicketSkipped);
    socket.on('token-held', handleTicketHeld);
    socket.on('ticket-resumed', handleTicketResumed);
    socket.on('token-transferred', handleTicketTransferred);
    socket.on('counter-updated', handleCounterUpdated);
    socket.on('counter-call-cooldown', handleCounterCallCooldown);
    socket.on('queue-count-updated', handleQueueCountUpdated);
    socket.on('voice-announcement-unavailable', handleVoiceUnavailable);
    socket.on('voice-queue-overload', handleVoiceUnavailable);
    socket.on('counter-voice-warning', handleVoiceUnavailable);
    socket.on('all-tickets-reset', handleAllTicketsReset);
    socket.on('tickets-cleared', handleAllTicketsReset);
    socket.on('reload-counter-data', () => {
      if (selectedCounterId) loadCounterDetails(selectedCounterId);
    });

    return () => {
      socket.off('pending-queue-cleared',refreshCleared);
      window.removeEventListener('qms-pending-queue-cleared',refreshCleared);
      socket.off('connect', handleConnect);
      socket.off('disconnect', handleDisconnect);
      socket.off('reconnect', handleReconnect);
      socket.off('ticket-generated', handleTicketGenerated);
      socket.off('new-ticket', handleTicketGenerated);
      socket.off('token-called', handleTokenCalled);
      socket.off('ticket-called', handleTokenCalled);
      socket.off('token-completed', handleTokenCompleted);
      socket.off('ticket-completed', handleTokenCompleted);
      socket.off('token-recalled', handleTokenRecalled);
      socket.off('ticket-recalled', handleTokenRecalled);
      socket.off('ticket-skipped', handleTicketSkipped);
      socket.off('token-skipped', handleTicketSkipped);
      socket.off('token-held', handleTicketHeld);
      socket.off('ticket-resumed', handleTicketResumed);
      socket.off('token-transferred', handleTicketTransferred);
      socket.off('counter-updated', handleCounterUpdated);
      socket.off('counter-call-cooldown', handleCounterCallCooldown);
      socket.off('queue-count-updated', handleQueueCountUpdated);
      socket.off('voice-announcement-unavailable', handleVoiceUnavailable);
      socket.off('voice-queue-overload', handleVoiceUnavailable);
      socket.off('counter-voice-warning', handleVoiceUnavailable);
      socket.off('all-tickets-reset', handleAllTicketsReset);
      socket.off('tickets-cleared', handleAllTicketsReset);
      socket.off('reload-counter-data');
    };
  }, [socket, showToast, selectedCounterId, extractDeptId, scheduleQueueRefresh]);

  // --------------------------------------------------------------------------
  // Primary Operations
  // --------------------------------------------------------------------------

  // 1. CALL NEXT
  const handleCallNext = async () => {
    if (!selectedCounterId) {
      showToast('Please select an active counter first', 'warning');
      return;
    }

    if (isStateUncertain) {
      showToast('Unable to confirm counter state. Please check connection.', 'error');
      try {
        const confirmed = await counterService.getCounter(selectedCounterId);
        if (confirmed) {
          setIsStateUncertain(false);
          setCurrentCounter(confirmed);
          const rawStatus = (confirmed.status || '').toLowerCase();
          const resolvedStatus = rawStatus === 'break' ? 'break' :
            (rawStatus === 'offline' || rawStatus === 'disabled' || confirmed.enabled === false ? 'offline' :
            (confirmed.currentTicket || rawStatus === 'busy' || rawStatus === 'serving' ? 'busy' : 'active'));
          setCounterStatus(resolvedStatus);
          if (confirmed.currentTicket) {
            setActiveTicket(confirmed.currentTicket);
          } else {
            setActiveTicket(null);
          }
          showToast('Counter state confirmed. You may now call next.', 'info');
        }
      } catch (e) {
        console.error('Failed to confirm counter state:', e);
      }
      return;
    }

    if (counterStatus === 'offline' || counterStatus === 'break' || counterStatus === 'disabled' || currentCounter?.enabled === false) {
      const displayStatus = (counterStatus === 'disabled' || currentCounter?.enabled === false) ? 'DISABLED' : counterStatus.toUpperCase();
      showToast(`Counter is currently ${displayStatus}. Change status to Active to call applicants.`, 'warning');
      return;
    }

    if (callCooldownSeconds > 0) {
      showToast(`Please wait ${callCooldownSeconds}s before calling or recalling another ticket.`, 'warning');
      return;
    }

    const now = Date.now();
    if (isExecutingActionRef.current || actionLoading.callNext || actionLoading.recall || now - lastActionTimestampRef.current < 1500) {
      return;
    }
    isExecutingActionRef.current = true;
    lastActionTimestampRef.current = now;
    setActionLoading(prev => ({ ...prev, callNext: true }));

    try {
      const deptId = currentCounter?.departmentId || currentCounter?.department?.id || currentCounter?.department?._id;
      const clientRequestId = `${selectedCounterId}-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
      
      const result = await apiService.post('/tickets/call', {
        counterId: selectedCounterId,
        departmentId: deptId,
        requestId: clientRequestId
      });

      const hasClaimedTicket = Boolean(result && result.success !== false && result.ticket && (result.ticket.id || result.ticket._id));
      const isQueueEmpty = Boolean(result && result.success === true && result.code === 'QUEUE_EMPTY');

      if (hasClaimedTicket) {
        const cdMs = result.cooldownRemainingMs || 8000;
        startCooldownTimer(cdMs);
        broadcastCooldownStarted(selectedCounterId, cdMs);
        setActiveTicket(result.ticket);
        setCounterStatus('busy');
        if (result.counter) setCurrentCounter(result.counter);
        const vd = result.voiceDelivery;
        const voiceFailed =
          vd &&
          vd.retryable &&
          vd.announcementDelivered === false &&
          !vd.queued &&
          !vd.announcementAccepted;
        if (voiceFailed) {
          setPendingVoiceRetry({
            failureId: vd.failureId || null,
            ticketNumber: result.ticket.ticketNumber,
            counterNumber: (result.counter || currentCounter)?.counterNumber,
            counterId: selectedCounterId,
            isRecall: false,
            reason: vd.reason || 'voice_delivery_failed',
          });
          showToast(
            `Now Serving: ${result.ticket.ticketNumber} (queue call valid; voice not delivered — use Retry announcement)`,
            'warning'
          );
        } else {
          setPendingVoiceRetry(null);
          showToast(`Now Serving: ${result.ticket.ticketNumber}`, 'success');
        }
        setWaitingQueue(prev => prev.filter(t => String(t.id || t._id) !== String(result.ticket.id || result.ticket._id)));
        const myDeptId = extractDeptId(result.counter || currentCounter);
        if (myDeptId) scheduleQueueRefresh(myDeptId);
        setIsStateUncertain(false);
      } else if (isQueueEmpty) {
        setActiveTicket(null);
        if (result.counter) {
          setCurrentCounter(result.counter);
          const rawStatus = (result.counter.status || '').toLowerCase();
          if (rawStatus === 'break' || rawStatus === 'offline' || rawStatus === 'disabled') {
            setCounterStatus(rawStatus);
          } else {
            setCounterStatus('active');
          }
        } else {
          setCounterStatus('active');
        }
        showToast(result.message || 'No applicants are waiting in this department.', 'info');
        const myDeptId = extractDeptId(result?.counter || currentCounter);
        if (myDeptId) scheduleQueueRefresh(myDeptId);
        setIsStateUncertain(false);
      } else {
        // Unrelated error or non-empty response that does not match contract - DO NOT clear active applicant or set Available!
        showToast('Unexpected response from server while calling ticket.', 'warning');
      }
    } catch (error) {
      console.error('❌ Error calling next ticket:', error);
      if (error.code === 'COOLDOWN_ACTIVE' || error.status === 429) {
        const cdMs = error.cooldownRemainingMs || error.retryAfterMs || 8000;
        startCooldownTimer(cdMs);
        broadcastCooldownStarted(selectedCounterId, cdMs);
        showToast(error.message || 'Call action cooldown active. Please wait.', 'warning');
      } else {
        // Attempt authoritative state read without repeating the mutation
        try {
          const authoritative = await counterService.getCounter(selectedCounterId);
          if (authoritative) {
            setCurrentCounter(authoritative);
            const rawStatus = (authoritative.status || '').toLowerCase();
            const resolvedStatus = rawStatus === 'break' ? 'break' :
              (rawStatus === 'offline' || rawStatus === 'disabled' || authoritative.enabled === false ? 'offline' :
              (authoritative.currentTicket || rawStatus === 'busy' || rawStatus === 'serving' ? 'busy' : 'active'));
            setCounterStatus(resolvedStatus);
            if (authoritative.currentTicket) {
              setActiveTicket(authoritative.currentTicket);
              showToast(`Now Serving: ${authoritative.currentTicket.ticketNumber}`, 'success');
            } else {
              setActiveTicket(null);
            }
            const myDeptId = extractDeptId(authoritative);
            if (myDeptId) scheduleQueueRefresh(myDeptId);
            setIsStateUncertain(false);
          } else {
            setIsStateUncertain(true);
            showToast('Unable to confirm counter state. Please check connection.', 'error');
          }
        } catch (reconcileErr) {
          console.error('Authoritative reconciliation failed:', reconcileErr);
          setIsStateUncertain(true);
          showToast('Unable to confirm counter state. Please check connection.', 'error');
        }
      }
    } finally {
      setActionLoading(prev => ({ ...prev, callNext: false }));
      isExecutingActionRef.current = false;
    }
  };

  // 2. RECALL — server selects THIS counter's current_ticket_id (never queue head / stale cache)
  const handleRecall = async () => {
    if (!selectedCounterId) {
      showToast('No counter selected', 'warning');
      return;
    }
    if (!activeTicket) {
      showToast('No active ticket to recall on this counter', 'warning');
      return;
    }

    // Recall is intentionally allowed during Call Next's 8s cooldown so operators
    // can re-announce immediately. Only block while a recall/call is in-flight.
    const now = Date.now();
    if (isExecutingActionRef.current || actionLoading.callNext || actionLoading.recall) {
      showToast('Please wait — another counter action is still in progress.', 'warning');
      return;
    }
    if (now - lastActionTimestampRef.current < 600) {
      showToast('Please wait a moment before recalling again.', 'info');
      return;
    }
    isExecutingActionRef.current = true;
    lastActionTimestampRef.current = now;
    setActionLoading(prev => ({ ...prev, recall: true }));

    const clientRequestId = `${selectedCounterId}-recall-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;

    try {
      // Snapshot only for toast fallback — announcement uses API result exclusively
      const recalledSnapshot = {
        ticketNumber: activeTicket.ticketNumber,
        counterNumber: currentCounter?.counterNumber,
      };
      const result = await counterService.recallTicket(selectedCounterId, {
        requestId: clientRequestId,
      });
      const authoritativeTicketNumber =
        (result && result.ticket && result.ticket.ticketNumber) ||
        recalledSnapshot.ticketNumber;
      const authoritativeCounterNumber =
        (result && result.counter && result.counter.counterNumber) ||
        recalledSnapshot.counterNumber;
      if (result && result.ticket) {
        setActiveTicket({ ...result.ticket, isRecall: true });
      }
      if (result && result.counter) {
        setCurrentCounter(result.counter);
      }
      // Short anti-spam after recall (server default ~2s) — does not re-apply Call Next's 8s
      const cdMs = result?.cooldownRemainingMs != null ? result.cooldownRemainingMs : 2000;
      if (cdMs > 0) {
        startCooldownTimer(cdMs);
        broadcastCooldownStarted(selectedCounterId, cdMs);
      }
      const vd = result && result.voiceDelivery;
      const voiceFailed =
        vd &&
        vd.retryable &&
        vd.announcementDelivered === false &&
        !vd.queued &&
        !vd.announcementAccepted;
      if (voiceFailed) {
        setPendingVoiceRetry({
          failureId: vd.failureId || null,
          ticketNumber: authoritativeTicketNumber,
          counterNumber: authoritativeCounterNumber,
          counterId: selectedCounterId,
          isRecall: true,
          reason: vd.reason || 'voice_delivery_failed',
        });
        showToast(
          `Recall recorded for ${authoritativeTicketNumber}; voice not delivered — use Retry announcement`,
          'warning'
        );
      } else {
        setPendingVoiceRetry(null);
        showToast(
          result?.idempotentReplay
            ? `Recall already applied for ${authoritativeTicketNumber}`
            : `Recalled Ticket ${authoritativeTicketNumber}`,
          'success'
        );
      }
    } catch (error) {
      console.error('❌ Error recalling ticket:', error);
      if (error.code === 'COOLDOWN_ACTIVE' || error.status === 429) {
        const cdMs = error.cooldownRemainingMs || error.retryAfterMs || 2000;
        startCooldownTimer(cdMs);
        broadcastCooldownStarted(selectedCounterId, cdMs);
        showToast(error.message || 'Please wait before recalling again.', 'warning');
      } else if (error.code === 'NO_ACTIVE_TICKET' || error.status === 404) {
        setActiveTicket(null);
        showToast('No active ticket to recall on this counter', 'warning');
        try {
          const authoritative = await counterService.getCounter(selectedCounterId);
          if (authoritative) {
            setCurrentCounter(authoritative);
            if (authoritative.currentTicket) setActiveTicket(authoritative.currentTicket);
          }
        } catch (_) {}
      } else if (error.code === 'CONCURRENT_OPERATION_BLOCKED' || error.status === 409) {
        showToast(error.message || 'Recall already in progress. Please wait.', 'warning');
      } else {
        try {
          const authoritative = await counterService.getCounter(selectedCounterId);
          if (authoritative) {
            setCurrentCounter(authoritative);
            if (authoritative.currentTicket) {
              setActiveTicket(authoritative.currentTicket);
            }
          }
        } catch (_) {}
        showToast(error.message || 'Failed to recall ticket', 'error');
      }
    } finally {
      setActionLoading(prev => ({ ...prev, recall: false }));
      isExecutingActionRef.current = false;
    }
  };

  /** Retry voice announcement only — does not call/advance another ticket. */
  const handleRetryAnnouncement = async () => {
    if (!pendingVoiceRetry || actionLoading.retryAnnouncement) return;
    setActionLoading(prev => ({ ...prev, retryAnnouncement: true }));
    try {
      const result = await apiService.post('/voice/retry-announcement', {
        failureId: pendingVoiceRetry.failureId,
        counterId: pendingVoiceRetry.counterId || selectedCounterId,
        ticketNumber: pendingVoiceRetry.ticketNumber,
        counterNumber: pendingVoiceRetry.counterNumber,
        isRecall: Boolean(pendingVoiceRetry.isRecall),
      });
      if (result && (result.success || result.voiceDelivery?.announcementDelivered)) {
        setPendingVoiceRetry(null);
        showToast('Announcement re-queued for delivery (no new ticket call)', 'success');
      } else if (result?.voiceDelivery?.reason === 'already_delivered' || result?.result?.reason === 'already_delivered') {
        setPendingVoiceRetry(null);
        showToast('Announcement already delivered; duplicate playback refused', 'info');
      } else {
        showToast(
          `Announcement retry refused: ${result?.voiceDelivery?.reason || result?.result?.reason || 'unknown'}`,
          'warning'
        );
      }
    } catch (error) {
      console.error('❌ Announcement retry failed:', error);
      showToast(error.message || 'Failed to retry announcement', 'error');
    } finally {
      setActionLoading(prev => ({ ...prev, retryAnnouncement: false }));
    }
  };

  // 3. COMPLETE
  const handleComplete = async () => {
    if (!selectedCounterId || !activeTicket) {
      showToast('No active ticket to complete', 'warning');
      return;
    }

    const now = Date.now();
    if (isExecutingActionRef.current || now - lastActionTimestampRef.current < 1500) return;
    isExecutingActionRef.current = true;
    lastActionTimestampRef.current = now;
    setActionLoading(prev => ({ ...prev, complete: true }));

    try {
      const ticketToComplete = activeTicket;
      // Auto-call is enforced server-side on complete — do not issue a second call-next.
      const completeResult = await counterService.completeTicket(selectedCounterId);

      if (socket) {
        socket.emit('token-completed', {
          ticket: ticketToComplete,
          counter: currentCounter
        });
      }

      setStats(prev => ({ ...prev, servedToday: prev.servedToday + 1 }));
      const myDeptId = extractDeptId(completeResult?.counter || currentCounter);
      if (myDeptId) scheduleQueueRefresh(myDeptId);

      if (completeResult?.autoCalled && completeResult?.nextTicket) {
        const cdMs = completeResult.cooldownRemainingMs || 8000;
        startCooldownTimer(cdMs);
        broadcastCooldownStarted(selectedCounterId, cdMs);
        setActiveTicket(completeResult.nextTicket);
        setCounterStatus('busy');
        if (completeResult.counter) setCurrentCounter(completeResult.counter);
        showToast(
          `Completed ${ticketToComplete.ticketNumber} → Now Serving ${completeResult.nextTicket.ticketNumber || completeResult.nextTicket.ticket_number}`,
          'success'
        );
      } else {
        setActiveTicket(null);
        setCounterStatus('active');
        if (completeResult?.counter) setCurrentCounter(completeResult.counter);
        showToast(`Completed Ticket ${ticketToComplete.ticketNumber}`, 'success');
      }
    } catch (error) {
      console.error('❌ Error completing ticket:', error);
      showToast(error.message || 'Failed to complete ticket', 'error');
    } finally {
      setActionLoading(prev => ({ ...prev, complete: false }));
      isExecutingActionRef.current = false;
    }
  };

  // 4. SKIP
  const handleSkip = async () => {
    if (!selectedCounterId || !activeTicket) {
      showToast('No active ticket to skip', 'warning');
      return;
    }

    setActionLoading(prev => ({ ...prev, skip: true }));
    try {
      const skippedTicket = activeTicket;
      await counterService.skipCounterTicket(selectedCounterId);
      setActiveTicket(null);
      setCounterStatus('active');
      setStats(prev => ({ ...prev, skippedToday: (prev.skippedToday || 0) + 1 }));
      showToast(`Skipped Ticket ${skippedTicket.ticketNumber}`, 'warning');
      const myDeptId = extractDeptId(currentCounter);
      if (myDeptId) scheduleQueueRefresh(myDeptId);
    } catch (error) {
      console.error('❌ Error skipping ticket:', error);
      showToast(error.message || 'Failed to skip ticket', 'error');
    } finally {
      setActionLoading(prev => ({ ...prev, skip: false }));
    }
  };

  // 5. HOLD
  const handleHold = async () => {
    if (!selectedCounterId || !activeTicket) {
      showToast('No active ticket to hold', 'warning');
      return;
    }

    setActionLoading(prev => ({ ...prev, hold: true }));
    try {
      const heldTicket = activeTicket;
      await counterService.holdTicket(selectedCounterId);
      setActiveTicket(null);
      setCounterStatus('active');
      showToast(`Ticket ${heldTicket.ticketNumber} placed on hold`, 'info');
      const myDeptId = extractDeptId(currentCounter);
      if (myDeptId) {
        scheduleQueueRefresh(myDeptId);
        loadHeldTickets(myDeptId);
      }
    } catch (error) {
      console.error('❌ Error holding ticket:', error);
      showToast(error.message || 'Failed to hold ticket', 'error');
    } finally {
      setActionLoading(prev => ({ ...prev, hold: false }));
    }
  };

  // 6. TRANSFER
  const transferOpIdRef = useRef(null);

  const handleOpenTransferModal = () => {
    if (!activeTicket) {
      showToast('No active ticket to transfer', 'warning');
      return;
    }
    transferOpIdRef.current = 'xfer-ui-' + Date.now() + '-' + Math.random().toString(36).substring(2, 9);
    const currentDeptId = currentCounter?.departmentId || currentCounter?.department?.id || currentCounter?.department?._id;
    const otherDepts = departments.filter(d => String(d.id || d._id) !== String(currentDeptId));
    if (otherDepts.length > 0) {
      setTransferTargetDept(otherDepts[0].id || otherDepts[0]._id);
    }
    setShowTransferModal(true);
  };

  const handleConfirmTransfer = async () => {
    if (!transferTargetDept || !selectedCounterId || !activeTicket) return;
    setIsTransferring(true);
    const opId = transferOpIdRef.current || ('xfer-ui-' + Date.now() + '-' + Math.random().toString(36).substring(2, 9));
    transferOpIdRef.current = opId;
    try {
      const result = await counterService.transferTicket(selectedCounterId, transferTargetDept, opId);
      setActiveTicket(null);
      setShowTransferModal(false);
      transferOpIdRef.current = null;
      const destNum = result?.newTicket?.ticketNumber || result?.newTicket?.ticket_number || '';
      showToast(`Ticket transferred successfully to target department${destNum ? ` (${destNum})` : ''}`, 'success');
    } catch (error) {
      console.error('❌ Error transferring ticket:', error);
      showToast(error.message || 'Failed to transfer ticket', 'error');
    } finally {
      setIsTransferring(false);
    }
  };

  // 7. QUICK CALL SPECIFIC TICKET
  const handleQuickCallSpecific = async (ticket) => {
    if (!selectedCounterId || !ticket) return;
    if (activeTicket) {
      const proceed = window.confirm(`Complete or clear current ticket (${activeTicket.ticketNumber}) before calling ${ticket.ticketNumber}?`);
      if (!proceed) return;
    }

    try {
      const result = await counterService.callSpecificTicket(ticket.id || ticket._id, selectedCounterId);
      if (result) {
        setActiveTicket(ticket);
        setWaitingQueue(prev => prev.filter(t => String(t.id || t._id) !== String(ticket.id || ticket._id)));
        showToast(`Calling ticket: ${ticket.ticketNumber}`, 'success');
      }
    } catch (error) {
      console.error('Error calling specific ticket:', error);
      showToast(error.message || 'Failed to call ticket', 'error');
    }
  };

  // 8. STATUS UPDATE
  const handleUpdateStatus = async (newStatus) => {
    setStatusDropdownOpen(false);
    setCounterStatus(newStatus);

    let targetCounterId = selectedCounterId;
    if (!targetCounterId && counters.length > 0) {
      targetCounterId = counters[0].id || counters[0]._id;
      setSelectedCounterId(targetCounterId);
      localStorage.setItem('qms_selected_counter_id', targetCounterId);
    }

    const statusLabel = newStatus === 'break' ? 'On Break' :
                        newStatus === 'offline' ? 'Offline' : 'Available';

    if (!targetCounterId) {
      showToast(`Counter status set to: ${statusLabel}`, 'info');
      return;
    }

    setActionLoading(prev => ({ ...prev, statusChange: true }));

    try {
      const dbStatus = newStatus === 'break' ? 'break' : (newStatus === 'offline' ? 'offline' : 'active');
      let updatedCounter;

      try {
        updatedCounter = await counterService.updateCounterStatus(targetCounterId, dbStatus);
      } catch (err) {
        updatedCounter = await apiService.put(`/counters/${targetCounterId}/status`, {
          status: dbStatus
        });
      }

      if (updatedCounter) {
        setCurrentCounter(updatedCounter);
        const rawStatus = (updatedCounter.status || dbStatus).toLowerCase();
        setCounterStatus(
          rawStatus === 'break'
            ? 'break'
            : (rawStatus === 'offline' || rawStatus === 'disabled'
              ? 'offline'
              : (rawStatus === 'busy' || rawStatus === 'serving' ? 'busy' : 'active'))
        );
        if (socket) {
          socket.emit('counter-updated', updatedCounter);
        }
      }

      showToast(`Counter status updated to: ${statusLabel}`, 'success');
    } catch (error) {
      console.error('❌ Error updating counter status:', error);
      showToast(error.message || 'Failed to update counter status on server', 'warning');
    } finally {
      setActionLoading(prev => ({ ...prev, statusChange: false }));
    }
  };

  /** Open patient-facing counter monitor (UUID-keyed, no audio, no operator controls). */
  const openCounterScreen = () => {
    const id = selectedCounterId || currentCounter?.id || currentCounter?._id;
    if (!id) {
      showToast('Select a counter first', 'warning');
      return;
    }
    const base = window.location.href.split('#')[0];
    const url = currentCounter?.patientScreenLink
      || currentCounter?.counterScreenLink
      || `${base}#/waiting/counter/${id}`;
    openExternalUrl(url, `CounterScreen_${id}`);
  };

  // --------------------------------------------------------------------------
  // Keyboard Shortcuts
  // --------------------------------------------------------------------------
  useEffect(() => {
    const handleKeyDown = (e) => {
      const activeTag = document.activeElement?.tagName?.toLowerCase();
      if (activeTag === 'input' || activeTag === 'textarea' || activeTag === 'select') {
        if (e.key === 'Escape') {
          document.activeElement.blur();
        }
        return;
      }

      if (e.key === 'Escape') {
        setShowTransferModal(false);
        setShowShortcutsModal(false);
        setStatusDropdownOpen(false);
        setUserDropdownOpen(false);
        return;
      }

      if (e.key === '?' || (e.shiftKey && e.key === '/')) {
        e.preventDefault();
        setShowShortcutsModal(prev => !prev);
        return;
      }

      // Space or Alt+N -> Call Next (consistent with button disabled condition)
      if ((e.altKey && (e.key === 'n' || e.key === 'N')) || (e.code === 'Space' && !e.altKey && !e.ctrlKey && !e.metaKey)) {
        e.preventDefault();
        if (counterStatus !== 'offline' && counterStatus !== 'break' && counterStatus !== 'disabled' && currentCounter?.enabled !== false && !actionLoading.callNext && !actionLoading.recall && callCooldownSeconds <= 0) {
          handleCallNext();
        }
        return;
      }

      // Alt+R -> Recall
      if (e.altKey && (e.key === 'r' || e.key === 'R')) {
        e.preventDefault();
        // Recall allowed during Call Next cooldown — re-announce current ticket immediately
        if (!actionLoading.recall && !actionLoading.callNext && activeTicket && counterStatus !== 'offline') {
          handleRecall();
        }
        return;
      }

      // Enter or Alt+C -> Complete
      if ((e.key === 'Enter' && !e.altKey && !e.ctrlKey && !e.metaKey) || (e.altKey && (e.key === 'c' || e.key === 'C'))) {
        e.preventDefault();
        handleComplete();
        return;
      }

      // Alt+S -> Skip
      if (e.altKey && (e.key === 's' || e.key === 'S')) {
        e.preventDefault();
        handleSkip();
        return;
      }

      // Alt+H -> Hold
      if (e.altKey && (e.key === 'h' || e.key === 'H')) {
        e.preventDefault();
        handleHold();
        return;
      }

      // Alt+T -> Transfer
      if (e.altKey && (e.key === 't' || e.key === 'T')) {
        e.preventDefault();
        handleOpenTransferModal();
        return;
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [activeTicket, selectedCounterId, counterStatus]);

  // --------------------------------------------------------------------------
  // Derived Queue
  // --------------------------------------------------------------------------
  const queueDisplayLimit = Math.max(
    3,
    Math.min(25, Number(systemSettings?.counterScreen?.queueLimit) || 8)
  );

  const filteredQueue = useMemo(() => {
    return waitingQueue.filter(ticket => {
      const matchesSearch = !queueSearch ||
        ticket.ticketNumber?.toLowerCase().includes(queueSearch.toLowerCase()) ||
        ticket.patientName?.toLowerCase().includes(queueSearch.toLowerCase()) ||
        ticket.patientPhone?.toLowerCase().includes(queueSearch.toLowerCase());

      const matchesPriority = priorityFilter === 'all' ||
        (ticket.priority || 'normal').toLowerCase() === priorityFilter.toLowerCase();

      return matchesSearch && matchesPriority;
    });
  }, [waitingQueue, queueSearch, priorityFilter, queueDisplayLimit]);

  const filteredHeldTickets = useMemo(() => {
    if (!heldTickets || heldTickets.length === 0) return [];
    return heldTickets.filter(ticket => {
      const matchesSearch = !queueSearch ||
        ticket.ticketNumber?.toLowerCase().includes(queueSearch.toLowerCase()) ||
        ticket.patientName?.toLowerCase().includes(queueSearch.toLowerCase()) ||
        ticket.patientPhone?.toLowerCase().includes(queueSearch.toLowerCase());

      const matchesPriority = priorityFilter === 'all' ||
        (ticket.priority || 'normal').toLowerCase() === priorityFilter.toLowerCase();

      return matchesSearch && matchesPriority;
    });
  }, [heldTickets, queueSearch, priorityFilter]);

  const formatHeldTime = (holdAt) => {
    if (!holdAt) return '—';
    const diffSecs = Math.max(0, Math.floor((Date.now() - new Date(holdAt).getTime()) / 1000));
    const mins = Math.floor(diffSecs / 60);
    if (mins < 1) return '< 1m';
    if (mins < 60) return `${mins}m`;
    const hours = Math.floor(mins / 60);
    const remMins = mins % 60;
    return `${hours}h ${remMins}m`;
  };

  // Priority badge formatter
  const renderPriorityBadge = (priority = 'normal') => {
    const p = (priority || 'normal').toLowerCase();
    let badgeClass = 'priority-normal';
    if (p === 'urgent' || p === 'vip') badgeClass = 'priority-urgent';
    if (p === 'emergency') badgeClass = 'priority-emergency';

    return (
      <span className={`qc-priority-pill ${badgeClass}`}>
        {p === 'emergency' && <AlertCircle size={11} className="pulse-icon" />}
        {priority.toUpperCase()}
      </span>
    );
  };

  const formatWaitTime = (createdAt) => {
    if (!createdAt) return '00:00';
    const diffSecs = Math.max(0, Math.floor((Date.now() - new Date(createdAt).getTime()) / 1000));
    const mins = Math.floor(diffSecs / 60);
    const secs = diffSecs % 60;
    return `${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
  };

  /** Short issued-at clock for distinguishing duplicate printed numbers after sequence reset. */
  const formatIssuedClock = (ticket) => {
    const raw = ticket?.generatedAt || ticket?.generated_at || ticket?.createdAt || ticket?.created_at;
    if (!raw) return null;
    const d = new Date(raw);
    if (Number.isNaN(d.getTime())) return null;
    return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  };

  const shortTicketId = (ticket) => {
    const id = String(ticket?.id || ticket?._id || '');
    return id ? id.slice(0, 8) : null;
  };

  /** When the same printed number appears more than once in the visible queue, show time + id. */
  const ticketNumberContext = (ticket, peers) => {
    const number = String(ticket?.ticketNumber || ticket?.ticket_number || '');
    if (!number) return null;
    const duplicates = (peers || []).filter(
      (t) => String(t.ticketNumber || t.ticket_number || '') === number
    );
    if (duplicates.length < 2) return null;
    const clock = formatIssuedClock(ticket);
    const idHint = shortTicketId(ticket);
    return [clock ? `issued ${clock}` : null, idHint ? `#${idHint}` : null].filter(Boolean).join(' · ');
  };

  // Identity / Department Displays
  const operatorName = user?.name || user?.username || 'Operator';
  const userRole = user?.role ? user.role.toUpperCase() : 'COUNTER OPERATOR';
  const deptName = currentCounter?.department?.name || currentCounter?.departmentName || currentCounter?.department || 'General Service';
  
  const counterNumberValue = useMemo(() => {
    if (currentCounter?.counterNumber) return String(currentCounter.counterNumber);
    const selectedCounter = counters.find(c => String(c.id || c._id) === String(selectedCounterId));
    if (selectedCounter?.counterNumber) return String(selectedCounter.counterNumber);
    if (selectedCounterId && String(selectedCounterId).length < 5) return String(selectedCounterId);
    return '1';
  }, [currentCounter, counters, selectedCounterId]);

  const isCounterOperator = Boolean(user && user.role !== 'admin' && (user.role === 'counter' || user.counter_id || user.counterId));
  const isAdminUser = Boolean(user && user.role === 'admin');
  // Standalone consoles stay distraction-free for all roles (no full Admin sidebar).
  const distractionFreeStandalone = standalone;

  // Per-user + per-counter appearance (scoped to this console root only)
  const {
    appearanceMode: counterAppearanceMode,
    resolvedAppearance: counterResolvedAppearance,
    setAppearance: setCounterAppearance,
    persistState: counterAppearancePersist,
    persistError: counterAppearanceError,
    isPreview: counterAppearancePreview
  } = useCounterAppearance(selectedCounterId);

  // Dedicated counter accounts: URL tampering to another counter must redirect to assigned console
  useEffect(() => {
    if (!user || user.role === 'admin') return;
    const assigned = user.counter_id || user.counterId || user.counter?.id || user.counter?._id;
    if (!assigned) return;
    const urlId = params.counterId;
    if (urlId && String(urlId) !== String(assigned)) {
      navigate(`/counter/${assigned}`, { replace: true });
      return;
    }
    if (selectedCounterId && String(selectedCounterId) !== String(assigned)) {
      setSelectedCounterId(assigned);
    }
  }, [user, params.counterId, selectedCounterId, navigate]);

  return (
    <div
      className={`qms-queue-control-root counter-control-app ${!standalone ? 'embedded-mode' : ''} ${distractionFreeStandalone ? 'counter-operator-mode standalone-focus' : ''}`}
      data-qms-appearance={counterResolvedAppearance}
      data-qms-appearance-mode={counterAppearanceMode}
      data-qms-appearance-preview={counterAppearancePreview ? 'true' : 'false'}
    >
      {/* No full Admin sidebar on standalone counter consoles (all roles). */}

      {/* ====================================================================
          Main Content Area
          ==================================================================== */}
      <main className="qc-main-container">
        {/* Top Header & Compact Toolbar */}
        <header className="qc-top-section">
          <div className="qc-header-left">
            {standalone && isAdminUser && (
              <button
                type="button"
                className="qc-toolbar-btn qc-back-admin-btn"
                onClick={() => navigate('/admin')}
                title="Back to Admin"
                id="btn-back-to-admin"
                aria-label="Back to Admin dashboard"
              >
                <ArrowLeft size={15} aria-hidden="true" />
                <span>Back to Admin</span>
              </button>
            )}
            <OrganizationBrand
              className="qms-org-brand--queue-control qc-org-brand"
              settings={systemSettings}
              showSubtitle={false}
            />
            <h1 className="qc-page-title">Queue Control</h1>
          </div>

          <div className="qc-toolbar-right">
            {/* Bound operators: compact read-only assignment. Admins keep counter selection. */}
            {isCounterOperator ? (
              <div
                className="qc-assignment-label"
                title={`Assigned counter ${counterNumberValue} · ${deptName}`}
                aria-label={`Assigned to Counter ${counterNumberValue}, ${deptName}`}
              >
                <Monitor size={15} aria-hidden="true" />
                <span>Counter {counterNumberValue} · {deptName}</span>
              </div>
            ) : (
              <>
                <div className="qc-toolbar-control-group">
                  <span className="qc-toolbar-label">Counter</span>
                  {counters.length > 1 && user?.role === 'admin' ? (
                    <div className="qc-select-wrap">
                      <select
                        className="qc-select-box"
                        value={selectedCounterId}
                        onChange={(e) => handleCounterChange(e.target.value)}
                        aria-label="Select Counter"
                      >
                        {counters.map(c => (
                          <option key={c.id || c._id} value={c.id || c._id}>
                            {c.counterNumber}
                          </option>
                        ))}
                      </select>
                      <ChevronDown size={14} className="qc-select-arrow" />
                    </div>
                  ) : (
                    <div className="qc-static-pill">
                      <span>{counterNumberValue}</span>
                    </div>
                  )}
                </div>

                <div className="qc-toolbar-control-group">
                  <div className="qc-dept-pill">
                    <span>{deptName}</span>
                  </div>
                </div>
              </>
            )}

            {/* Break / Status Switcher Dropdown — status badge lives only on Current Ticket card */}
            <div className="qc-dropdown-wrapper">
              <button
                type="button"
                className={`qc-toolbar-btn qc-break-trigger ${counterStatus === 'break' ? 'is-active-break' : ''}`}
                onClick={() => {
                  if (counterStatus === 'break') {
                    handleUpdateStatus('active');
                  } else {
                    setStatusDropdownOpen(prev => !prev);
                  }
                }}
                title="Change Counter Status"
              >
                <Coffee size={15} />
                <span>{counterStatus === 'break' ? 'Resume' : 'Break'}</span>
                <ChevronDown size={14} className="qc-chevron" />
              </button>

              {statusDropdownOpen && (
                <div className="qc-dropdown-popup">
                  <button
                    type="button"
                    className={`qc-dropdown-option ${counterStatus === 'active' || counterStatus === 'busy' ? 'selected' : ''}`}
                    onClick={() => handleUpdateStatus('active')}
                  >
                    <span className="qc-status-dot dot-available"></span>
                    <span className="option-title">Available</span>
                  </button>
                  <button
                    type="button"
                    className={`qc-dropdown-option ${counterStatus === 'break' ? 'selected' : ''}`}
                    onClick={() => handleUpdateStatus('break')}
                  >
                    <span className="qc-status-dot dot-break"></span>
                    <span className="option-title">Break</span>
                  </button>
                  <button
                    type="button"
                    className={`qc-dropdown-option ${counterStatus === 'offline' ? 'selected' : ''}`}
                    onClick={() => handleUpdateStatus('offline')}
                  >
                    <span className="qc-status-dot dot-offline"></span>
                    <span className="option-title">Offline</span>
                  </button>
                </div>
              )}
            </div>

            {/* Patient-facing counter monitor (separate from this operator console) */}
            <button
              type="button"
              className="qc-toolbar-btn"
              onClick={openCounterScreen}
              title="Open Counter Screen"
              id="btn-open-counter-screen"
            >
              <ExternalLink size={15} />
              <span>Open Counter Screen</span>
            </button>

            {/* Keyboard Shortcuts — admin/embedded chrome only */}
            {!isCounterOperator && (
              <button
                type="button"
                className="qc-toolbar-btn qc-shortcuts-btn"
                onClick={() => setShowShortcutsModal(true)}
                title="Keyboard Shortcuts (?)"
              >
                <Keyboard size={15} />
                <span>Keyboard Shortcuts</span>
              </button>
            )}

            {/* Embedded Queue Control: appearance stays available without account menu */}
            {!standalone && (
              <div className="qc-dropdown-wrapper qc-appearance-toolbar">
                <button
                  type="button"
                  className="qc-toolbar-btn"
                  onClick={() => setUserDropdownOpen((prev) => !prev)}
                  title="Appearance"
                  id="btn-qc-appearance-embedded"
                  aria-haspopup="true"
                  aria-expanded={userDropdownOpen}
                >
                  <Monitor size={15} aria-hidden="true" />
                  <span>Appearance</span>
                  <ChevronDown size={14} className="qc-chevron" />
                </button>
                {userDropdownOpen && (
                  <div className="qc-user-popup qc-appearance-popup" role="menu" aria-label="Queue Control appearance">
                    <AppearanceSelector
                      idPrefix="qc-appearance-embedded"
                      value={counterAppearanceMode}
                      onChange={setCounterAppearance}
                      persistState={counterAppearancePersist}
                      persistError={counterAppearanceError}
                      isPreview={counterAppearancePreview}
                      disabled={!selectedCounterId}
                    />
                  </div>
                )}
              </div>
            )}

            {/* Standalone session controls — Appearance + Logout */}
            {standalone && (
              <>
                {!isCounterOperator && (
                  <button type="button" className="qc-toolbar-btn qc-icon-only-btn" onClick={toggleFullscreen} title="Toggle Fullscreen">
                    {isFullscreen ? <Minimize2 size={16} /> : <Maximize2 size={16} />}
                  </button>
                )}
                <div className="qc-user-dropdown-wrapper">
                  <button
                    type="button"
                    className="qc-user-btn"
                    onClick={() => setUserDropdownOpen(!userDropdownOpen)}
                    title="User Session"
                    id="btn-counter-logout-menu"
                  >
                    <div className="qc-user-avatar">
                      <User size={14} />
                    </div>
                    <span className="qc-user-name">{operatorName}</span>
                    <ChevronDown size={13} />
                  </button>
                  {userDropdownOpen && (
                    <div className="qc-user-popup" role="menu" aria-label="Account and appearance">
                      <div className="qc-user-header">
                        <strong>{operatorName}</strong>
                        <small>{userRole}</small>
                      </div>
                      <div className="qc-dropdown-divider"></div>
                      <AppearanceSelector
                        idPrefix="qc-appearance"
                        value={counterAppearanceMode}
                        onChange={setCounterAppearance}
                        persistState={counterAppearancePersist}
                        persistError={counterAppearanceError}
                        isPreview={counterAppearancePreview}
                        disabled={!selectedCounterId}
                      />
                      <div className="qc-dropdown-divider"></div>
                      <button
                        type="button"
                        className="qc-logout-btn"
                        id="btn-counter-logout"
                        role="menuitem"
                        onClick={() => {
                          if (logout) {
                            logout();
                            return;
                          }
                          const boundPath = sessionStorage.getItem('qms_counter_login_path');
                          navigate(boundPath && boundPath.startsWith('/login/counter') ? boundPath : '/login/counter');
                        }}
                      >
                        <LogOut size={14} />
                        <span>Logout</span>
                      </button>
                    </div>
                  )}
                </div>
              </>
            )}
          </div>
        </header>

        {/* ====================================================================
            3. Two Main Panels: Current Ticket & Waiting Queue
            ==================================================================== */}
        <div className="qc-panels-grid">
          {/* ── Left Panel: Current Ticket ── */}
          <section className="qc-card qc-current-ticket-card">
            {/* Panel Header */}
            <div className="qc-card-header">
              <h2 className="qc-card-title">Current Ticket</h2>
              <div className={`qc-status-badge ${
                counterStatus === 'break' ? 'qc-status-break' :
                counterStatus === 'offline' ? 'qc-status-offline' :
                (counterStatus === 'busy' || activeTicket) ? 'qc-status-serving' : 'qc-status-available'
              }`}>
                <span className="qc-status-dot"></span>
                <span className="qc-status-text">
                  {counterStatus === 'break' ? 'On Break' :
                   counterStatus === 'offline' ? 'Offline' :
                   (counterStatus === 'busy' || activeTicket) ? 'Serving' : 'Available'}
                </span>
              </div>
            </div>

            {/* Panel Body: Circular Stage */}
            <div className="qc-ticket-stage">
              <div className={`qc-avatar-circle ${activeTicket ? 'is-active' : 'is-empty'}`}>
                {activeTicket ? (
                  <span className="qc-avatar-number">{activeTicket.ticketNumber}</span>
                ) : (
                  <span className="qc-avatar-dash">—</span>
                )}
              </div>

              {activeTicket ? (
                <div className="qc-active-ticket-details">
                  <h3 className="qc-active-patient-name">
                    {activeTicket.patientName || activeTicket.patientPhone || 'Walk-in Applicant'}
                  </h3>
                  <div className="qc-active-meta-row">
                    <span className="qc-meta-dept">{deptName}</span>
                    <span className="qc-meta-divider">&bull;</span>
                    {renderPriorityBadge(activeTicket.priority)}
                    <span className="qc-meta-divider">&bull;</span>
                    <span className="qc-meta-timer">
                      <Clock size={13} /> {serviceDuration}
                    </span>
                  </div>
                  {(formatIssuedClock(activeTicket) || shortTicketId(activeTicket)) && (
                    <p className="qc-active-series-hint" style={{ margin: '6px 0 0', fontSize: '0.8rem', opacity: 0.75 }}>
                      {[
                        formatIssuedClock(activeTicket) ? `Issued ${formatIssuedClock(activeTicket)}` : null,
                        shortTicketId(activeTicket) ? `ID ${shortTicketId(activeTicket)}` : null,
                        activeTicket.status || activeTicket.Status || null
                      ].filter(Boolean).join(' · ')}
                    </p>
                  )}
                </div>
              ) : (
                <div className="qc-empty-ticket-details">
                  <h3 className="qc-empty-title">No active ticket</h3>
                  <p className="qc-empty-subtext">Call the next waiting ticket to begin.</p>
                </div>
              )}
            </div>

            {/* Call Next Action Button */}
            <div className="qc-actions-block">
              <button
                type="button"
                className={`qc-btn-call-next ${callCooldownSeconds > 0 ? 'qc-btn-cooldown' : ''}`}
                id="btn-call-next-ticket"
                onClick={handleCallNext}
                disabled={
                  actionLoading.callNext ||
                  actionLoading.recall ||
                  callCooldownSeconds > 0 ||
                  counterStatus === 'offline' ||
                  counterStatus === 'break' ||
                  counterStatus === 'disabled' ||
                  currentCounter?.enabled === false
                }
                title={
                  callCooldownSeconds > 0
                    ? `Cooldown active (${callCooldownSeconds}s remaining)`
                    : 'Call Next Ticket (Space / Alt+N)'
                }
              >
                {actionLoading.callNext ? (
                  <div className="qc-spinner"></div>
                ) : (
                  <Play size={22} className="qc-btn-icon" fill="currentColor" aria-hidden="true" />
                )}
                <span>
                  {callCooldownSeconds > 0
                    ? `Call Next (${callCooldownSeconds}s)`
                    : 'Call Next'}
                </span>
              </button>

              {pendingVoiceRetry && (
                <button
                  type="button"
                  className="qc-btn-secondary"
                  id="btn-retry-announcement"
                  onClick={handleRetryAnnouncement}
                  disabled={actionLoading.retryAnnouncement}
                  title="Retry voice announcement only — does not call another ticket"
                  style={{ width: '100%', marginTop: 8 }}
                >
                  {actionLoading.retryAnnouncement ? (
                    <div className="qc-spinner"></div>
                  ) : (
                    <Radio size={18} aria-hidden="true" />
                  )}
                  <span>
                    Retry announcement
                    {pendingVoiceRetry.ticketNumber
                      ? ` (${pendingVoiceRetry.ticketNumber})`
                      : ''}
                  </span>
                </button>
              )}

              {/* Secondary Actions in 2 Clean Rows */}
              <div className="qc-secondary-actions-grid">
                {/* Row 1: Recall, Skip, Complete */}
                <div className="qc-action-row-3">
                  <button
                    type="button"
                    className="qc-btn-secondary qc-btn-recall"
                    id="btn-recall-ticket"
                    onClick={handleRecall}
                    disabled={
                      !activeTicket ||
                      actionLoading.recall ||
                      actionLoading.callNext ||
                      counterStatus === 'offline'
                    }
                    title={
                      !activeTicket
                        ? 'No active ticket to recall on this counter'
                        : 'Recall Active Ticket (Alt+R) — re-announces this counter\'s current ticket'
                    }
                    aria-label="Recall"
                  >
                    {actionLoading.recall ? (
                      <div className="qc-spinner" style={{ width: 18, height: 18 }}></div>
                    ) : (
                      <RotateCcw size={20} aria-hidden="true" />
                    )}
                    <span>Recall</span>
                  </button>

                  <button
                    type="button"
                    className="qc-btn-secondary qc-btn-skip"
                    id="btn-skip-ticket"
                    onClick={handleSkip}
                    disabled={!activeTicket || actionLoading.skip}
                    title="Skip Applicant (Alt+S)"
                    aria-label="Skip"
                  >
                    <FastForward size={20} aria-hidden="true" />
                    <span>Skip</span>
                  </button>

                  <button
                    type="button"
                    className="qc-btn-secondary qc-btn-complete"
                    id="btn-complete-ticket"
                    onClick={handleComplete}
                    disabled={!activeTicket || actionLoading.complete}
                    title="Complete Ticket (Enter / Alt+C)"
                    aria-label="Complete"
                  >
                    <Check size={20} aria-hidden="true" />
                    <span>Complete</span>
                  </button>
                </div>

                {/* Row 2: Hold, Transfer */}
                <div className="qc-action-row-2">
                  <button
                    type="button"
                    className="qc-btn-secondary qc-btn-hold"
                    id="btn-hold-ticket"
                    onClick={handleHold}
                    disabled={!activeTicket || actionLoading.hold}
                    title="Hold Ticket (Alt+H)"
                    aria-label="Hold"
                  >
                    <PauseCircle size={20} aria-hidden="true" />
                    <span>Hold</span>
                  </button>

                  <button
                    type="button"
                    className="qc-btn-secondary qc-btn-transfer"
                    id="btn-transfer-ticket"
                    onClick={handleOpenTransferModal}
                    disabled={!activeTicket || actionLoading.transfer}
                    title="Transfer Department (Alt+T)"
                    aria-label="Transfer"
                  >
                    <ArrowRightLeft size={20} aria-hidden="true" />
                    <span>Transfer</span>
                  </button>
                </div>
              </div>
            </div>
          </section>

          {/* ── Right Panel: Waiting / Held Queue ── */}
          <section className="qc-card qc-waiting-queue-card">
            {/* Panel Header with Title, Count, Search & Filter */}
            <div className="qc-card-header qc-queue-header">
              <div className="qc-queue-tab-group" role="tablist">
                <button
                  type="button"
                  role="tab"
                  aria-selected={queueActiveTab === 'waiting'}
                  className={`qc-queue-tab-btn ${queueActiveTab === 'waiting' ? 'active' : ''}`}
                  onClick={() => setQueueActiveTab('waiting')}
                  id="tab-waiting-queue"
                >
                  <span>Waiting</span>
                  <span className="qc-count-pill">{waitingQueue.length}</span>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={queueActiveTab === 'held'}
                  className={`qc-queue-tab-btn ${queueActiveTab === 'held' ? 'active' : ''}`}
                  onClick={() => setQueueActiveTab('held')}
                  id="tab-held-queue"
                >
                  <span>On Hold</span>
                  <span className={`qc-count-pill ${heldTickets.length > 0 ? 'qc-count-pill-held' : ''}`}>
                    {heldTickets.length}
                  </span>
                </button>
              </div>

              <div className="qc-queue-filter-group">
                <div className="qc-search-box">
                  <Search size={14} className="qc-search-icon" />
                  <input
                    type="text"
                    className="qc-search-input"
                    placeholder="Search tickets..."
                    value={queueSearch}
                    onChange={(e) => setQueueSearch(e.target.value)}
                  />
                  {queueSearch && (
                    <button type="button" className="qc-clear-btn" onClick={() => setQueueSearch('')}>
                      <X size={13} />
                    </button>
                  )}
                </div>

                {queueActiveTab === 'waiting' && (
                  <div className="qc-select-wrap">
                    <select
                      className="qc-select-box qc-priority-select"
                      value={priorityFilter}
                      onChange={(e) => setPriorityFilter(e.target.value)}
                      title="Filter by priority"
                    >
                      <option value="all">All Priorities</option>
                      <option value="normal">Normal</option>
                      <option value="urgent">Urgent</option>
                      <option value="emergency">Emergency</option>
                    </select>
                    <ChevronDown size={14} className="qc-select-arrow" />
                  </div>
                )}
              </div>
            </div>

            {/* Waiting Queue List / Held Tickets List */}
            <div className="qc-table-wrapper">
              {queueActiveTab === 'waiting' ? (
                <>
                  <div className="qc-table-header-strip">
                    <span className="qc-col-header qc-col-ticket">Ticket</span>
                    <span className="qc-col-header qc-col-priority">Priority</span>
                    <span className="qc-col-header qc-col-waiting">Waiting</span>
                  </div>

                  {filteredQueue.length > 0 ? (
                    <div className="qc-table-scroll">
                      <table className="qc-queue-table">
                        <tbody>
                          {filteredQueue.map((ticket) => (
                            <tr key={ticket.id || ticket._id} className="qc-table-row">
                              <td className="qc-ticket-col">
                                <span className="qc-ticket-code">{ticket.ticketNumber}</span>
                                {ticketNumberContext(ticket, waitingQueue) && (
                                  <span className="qc-table-patient-sub" title="Duplicate printed number — identify by issue time and ticket ID">
                                    {ticketNumberContext(ticket, waitingQueue)}
                                  </span>
                                )}
                                {ticket.patientName && (
                                  <span className="qc-table-patient-sub">{ticket.patientName}</span>
                                )}
                              </td>
                              <td className="qc-priority-col">
                                {renderPriorityBadge(ticket.priority)}
                              </td>
                              <td className="qc-wait-col">
                                <span className="qc-wait-text">
                                  {formatWaitTime(ticket.createdAt)}
                                </span>
                              </td>
                              <td className="qc-action-col">
                                <button
                                  type="button"
                                  className="qc-btn-quick-call"
                                  onClick={() => handleQuickCallSpecific(ticket)}
                                  title={`Directly call ticket ${ticket.ticketNumber}`}
                                >
                                  Call
                                </button>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  ) : (
                    <div className="qc-empty-queue-stage">
                      <div className="qc-empty-icon-box">
                        <Users size={44} strokeWidth={1.5} />
                      </div>
                      <h4 className="qc-empty-queue-title">
                        {queueSearch || priorityFilter !== 'all' ? 'No matching tickets' : 'No tickets waiting'}
                      </h4>
                      <p className="qc-empty-queue-desc">
                        {queueSearch || priorityFilter !== 'all'
                          ? 'Adjust search filters to view more results.'
                          : 'New tickets will appear here automatically.'}
                      </p>
                    </div>
                  )}
                </>
              ) : (
                <>
                  <div className="qc-table-header-strip">
                    <span className="qc-col-header qc-col-ticket">Ticket</span>
                    <span className="qc-col-header qc-col-dept">Department</span>
                    <span className="qc-col-header qc-col-held-time">Held Time</span>
                    <span className="qc-col-header qc-col-action">Action</span>
                  </div>

                  {heldLoading ? (
                    <div className="qc-empty-queue-stage">
                      <div className="qc-spinner" style={{ width: 36, height: 36, borderWidth: 3, borderColor: 'rgba(2, 132, 199, 0.2)', borderTopColor: '#0284C7' }} />
                      <p className="qc-empty-queue-desc" style={{ marginTop: 12 }}>Loading held tickets...</p>
                    </div>
                  ) : heldError ? (
                    <div className="qc-empty-queue-stage">
                      <div className="qc-empty-icon-box" style={{ background: '#FEF2F2', borderColor: '#FECACA' }}>
                        <AlertCircle size={40} color="#DC2626" strokeWidth={1.5} />
                      </div>
                      <h4 className="qc-empty-queue-title" style={{ color: '#991B1B' }}>Unable to load held tickets</h4>
                      <p className="qc-empty-queue-desc">{heldError}</p>
                      <button
                        type="button"
                        className="qc-btn-secondary"
                        style={{ marginTop: 12 }}
                        onClick={() => {
                          const myDeptId = extractDeptId(currentCounterRef.current);
                          if (myDeptId) loadHeldTickets(myDeptId);
                        }}
                      >
                        Retry
                      </button>
                    </div>
                  ) : filteredHeldTickets.length > 0 ? (
                    <div className="qc-table-scroll">
                      <table className="qc-queue-table">
                        <tbody>
                          {filteredHeldTickets.map((ticket) => (
                            <tr key={ticket.id || ticket._id} className="qc-table-row">
                              <td className="qc-ticket-col">
                                <span className="qc-ticket-code">{ticket.ticketNumber}</span>
                                {ticketNumberContext(ticket, filteredHeldTickets) && (
                                  <span className="qc-table-patient-sub" title="Duplicate printed number — identify by issue time and ticket ID">
                                    {ticketNumberContext(ticket, filteredHeldTickets)}
                                  </span>
                                )}
                                {ticket.patientName && (
                                  <span className="qc-table-patient-sub">{ticket.patientName}</span>
                                )}
                              </td>
                              <td className="qc-dept-col">
                                <span className="qc-dept-text" title={ticket.department?.name || ticket.departmentName || deptName}>
                                  {ticket.department?.name || ticket.departmentName || deptName}
                                </span>
                              </td>
                              <td className="qc-held-col">
                                <span className="qc-wait-text" title={ticket.holdAt || ticket.hold_at || ticket.updatedAt ? `Held at: ${new Date(ticket.holdAt || ticket.hold_at || ticket.updatedAt).toLocaleTimeString()}` : ''}>
                                  {formatHeldTime(ticket.holdAt || ticket.hold_at || ticket.updatedAt)}
                                </span>
                              </td>
                              <td className="qc-action-col">
                                <button
                                  type="button"
                                  className="qc-btn-resume"
                                  onClick={() => handleResumeTicket(ticket)}
                                  disabled={Boolean(resumingTicketIds[ticket.id || ticket._id])}
                                  title={`Resume ticket ${ticket.ticketNumber} back to waiting queue`}
                                  id={`btn-resume-${ticket.ticketNumber}`}
                                >
                                  {resumingTicketIds[ticket.id || ticket._id] ? (
                                    <div className="qc-spinner" style={{ width: 12, height: 12, borderTopColor: '#059669', borderColor: 'rgba(5, 150, 105, 0.2)' }} />
                                  ) : (
                                    <Play size={12} fill="currentColor" />
                                  )}
                                  <span>Resume</span>
                                </button>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  ) : (
                    <div className="qc-empty-queue-stage">
                      <div className="qc-empty-icon-box">
                        <PauseCircle size={44} strokeWidth={1.5} color="#94A3B8" />
                      </div>
                      <h4 className="qc-empty-queue-title">
                        {queueSearch ? 'No matching held tickets' : 'No tickets on hold'}
                      </h4>
                      <p className="qc-empty-queue-desc">
                        {queueSearch
                          ? 'Adjust search filters to view more results.'
                          : 'Held tickets for this department will appear here.'}
                      </p>
                    </div>
                  )}
                </>
              )}
            </div>
          </section>
        </div>

        {/* ====================================================================
            4. Compact Operational Statistics Row (Bottom)
            ==================================================================== */}
        <section className="qc-stats-grid">
          {/* 1. Waiting */}
          <div className="qc-stat-card">
            <div className="qc-stat-icon-circle icon-blue">
              <Users size={18} />
            </div>
            <div className="qc-stat-stack">
              <span className="qc-stat-label">Waiting</span>
              <span className="qc-stat-value">{waitingQueue.length}</span>
              <span className="qc-stat-subtext">Now in queue</span>
            </div>
          </div>

          {/* 2. Served Today */}
          <div className="qc-stat-card">
            <div className="qc-stat-icon-circle icon-emerald">
              <Check size={18} />
            </div>
            <div className="qc-stat-stack">
              <span className="qc-stat-label">Served Today</span>
              <span className="qc-stat-value">{stats.servedToday}</span>
              <span className="qc-stat-subtext">Today</span>
            </div>
          </div>

          {/* 3. Skipped Today */}
          <div className="qc-stat-card">
            <div className="qc-stat-icon-circle icon-coral">
              <FastForward size={18} />
            </div>
            <div className="qc-stat-stack">
              <span className="qc-stat-label">Skipped Today</span>
              <span className="qc-stat-value">{stats.skippedToday}</span>
              <span className="qc-stat-subtext">Today</span>
            </div>
          </div>

          {/* 4. Avg Service Time */}
          <div className="qc-stat-card">
            <div className="qc-stat-icon-circle icon-purple">
              <Clock size={18} />
            </div>
            <div className="qc-stat-stack">
              <span className="qc-stat-label">Avg Service Time</span>
              <span className="qc-stat-value">{stats.avgServiceTime}</span>
              <span className="qc-stat-subtext">Today</span>
            </div>
          </div>
        </section>
      </main>

      {/* ====================================================================
          5. Department Transfer Modal
          ==================================================================== */}
      {showTransferModal && (
        <div className="qc-modal-backdrop" onClick={() => setShowTransferModal(false)}>
          <div className="qc-modal-card" onClick={(e) => e.stopPropagation()}>
            <div className="qc-modal-header">
              <div className="qc-modal-title-group">
                <ArrowRightLeft size={18} className="qc-modal-icon" />
                <h3 className="qc-modal-title">Transfer Applicant {activeTicket?.ticketNumber}</h3>
              </div>
              <button type="button" className="qc-modal-close-btn" onClick={() => setShowTransferModal(false)} title="Close (Esc)">
                <X size={16} />
              </button>
            </div>

            <div className="qc-modal-body">
              <p className="qc-modal-help">
                Select target department to transfer and re-queue this applicant.
              </p>

              <div className="qc-form-group">
                <label className="qc-form-label">Target Department</label>
                <div className="qc-select-wrap">
                  <select
                    className="qc-select-box qc-modal-select"
                    value={transferTargetDept}
                    onChange={(e) => setTransferTargetDept(e.target.value)}
                    autoFocus
                  >
                    {departments
                      .filter(d => {
                        const curDeptId = currentCounter?.departmentId || currentCounter?.department?.id || currentCounter?.department?._id;
                        return String(d.id || d._id) !== String(curDeptId);
                      })
                      .map(dept => (
                        <option key={dept.id || dept._id} value={dept.id || dept._id}>
                          {dept.name} ({dept.code || dept.prefix || 'DEPT'})
                        </option>
                      ))}
                  </select>
                  <ChevronDown size={14} className="qc-select-arrow" />
                </div>
              </div>

              <div className="qc-form-group">
                <label className="qc-form-label">Transfer Note (Optional)</label>
                <input
                  type="text"
                  className="qc-text-input"
                  placeholder="e.g., Referred for Blood Test / X-Ray"
                  value={transferNote}
                  onChange={(e) => setTransferNote(e.target.value)}
                />
              </div>
            </div>

            <div className="qc-modal-footer">
              <button type="button" className="qc-btn-secondary" onClick={() => setShowTransferModal(false)}>
                Cancel
              </button>
              <button
                type="button"
                className="qc-btn-primary"
                onClick={handleConfirmTransfer}
                disabled={isTransferring || !transferTargetDept}
              >
                {isTransferring ? 'Transferring...' : 'Confirm Transfer'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ====================================================================
          6. Keyboard Shortcuts Cheatsheet Modal
          ==================================================================== */}
      {showShortcutsModal && (
        <div className="qc-modal-backdrop" onClick={() => setShowShortcutsModal(false)}>
          <div className="qc-modal-card qc-shortcuts-modal" onClick={(e) => e.stopPropagation()}>
            <div className="qc-modal-header">
              <div className="qc-modal-title-group">
                <Keyboard size={18} className="qc-modal-icon" />
                <h3 className="qc-modal-title">Keyboard Shortcuts</h3>
              </div>
              <button type="button" className="qc-modal-close-btn" onClick={() => setShowShortcutsModal(false)} title="Close (Esc)">
                <X size={16} />
              </button>
            </div>

            <div className="qc-modal-body">
              <div className="qc-shortcuts-list">
                <div className="qc-shortcut-row">
                  <span className="qc-shortcut-desc">Call Next Applicant</span>
                  <div className="qc-kbd-group">
                    <kbd>Space</kbd> or <kbd>Alt</kbd> + <kbd>N</kbd>
                  </div>
                </div>

                <div className="qc-shortcut-row">
                  <span className="qc-shortcut-desc">Recall Active Ticket</span>
                  <div className="qc-kbd-group">
                    <kbd>Alt</kbd> + <kbd>R</kbd>
                  </div>
                </div>

                <div className="qc-shortcut-row">
                  <span className="qc-shortcut-desc">Complete Consultation</span>
                  <div className="qc-kbd-group">
                    <kbd>Enter</kbd> or <kbd>Alt</kbd> + <kbd>C</kbd>
                  </div>
                </div>

                <div className="qc-shortcut-row">
                  <span className="qc-shortcut-desc">Skip Applicant (No-Show)</span>
                  <div className="qc-kbd-group">
                    <kbd>Alt</kbd> + <kbd>S</kbd>
                  </div>
                </div>

                <div className="qc-shortcut-row">
                  <span className="qc-shortcut-desc">Hold Ticket (Labs / Vitals)</span>
                  <div className="qc-kbd-group">
                    <kbd>Alt</kbd> + <kbd>H</kbd>
                  </div>
                </div>

                <div className="qc-shortcut-row">
                  <span className="qc-shortcut-desc">Transfer Department</span>
                  <div className="qc-kbd-group">
                    <kbd>Alt</kbd> + <kbd>T</kbd>
                  </div>
                </div>

                <div className="qc-shortcut-row">
                  <span className="qc-shortcut-desc">Close Modal or Dropdown</span>
                  <div className="qc-kbd-group">
                    <kbd>Esc</kbd>
                  </div>
                </div>
              </div>
            </div>

            <div className="qc-modal-footer">
              <button type="button" className="qc-btn-primary" onClick={() => setShowShortcutsModal(false)}>
                Got it
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ====================================================================
          7. Floating Toast Notifications
          ==================================================================== */}
      <div className="qc-toasts-container">
        {toasts.map((toast) => (
          <div key={toast.id} className={`qc-toast-item qc-toast-message qc-toast-${toast.type}`} role="alert">
            {toast.type === 'success' && <CheckCircle2 size={16} color="#059669" />}
            {toast.type === 'error' && <AlertCircle size={16} color="#DC2626" />}
            {toast.type === 'warning' && <AlertCircle size={16} color="#D97706" />}
            {toast.type === 'info' && <Radio size={16} color="#0284C7" />}
            <span className="qc-toast-text">{toast.message}</span>
            <button type="button" className="qc-toast-close" onClick={() => removeToast(toast.id)}>
              <X size={14} />
            </button>
          </div>
        ))}
      </div>
    </div>
  );
};

export default CounterControl;
