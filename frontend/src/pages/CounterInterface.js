import React, { useState, useEffect, useRef } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import { useSocket } from '../context/SocketContext';
import { useSettings } from '../context/SettingsContext';
import { counterService } from '../services/counterService';
import { departmentService } from '../services/departmentService';
import { authService } from '../services/authService';
import { apiService } from '../services/apiService';
import { openExternalUrl } from '../utils/openExternalUrl';
import '../styles/CounterInterface.css';

const CounterInterface = () => {
  const { counterId } = useParams();
  const navigate = useNavigate();
  const socket = useSocket();
  const { settings } = useSettings();
  
  const [counterData, setCounterData] = useState(null);
  const [activeTicket, setActiveTicket] = useState(null);
  const [ticketQueue, setTicketQueue] = useState([]);
  const [isLoading, setIsLoading] = useState(false);
  const [lastUpdateTime, setLastUpdateTime] = useState(new Date());
  const [connectionState, setConnectionState] = useState('connected');
  const [showTransferDialog, setShowTransferDialog] = useState(false);
  const [departmentList, setDepartmentList] = useState([]);
  const [targetDepartment, setTargetDepartment] = useState('');
  const [isTransferring, setIsTransferring] = useState(false);
  const [callInProgress, setCallInProgress] = useState(false);
  const [buttonCooldown, setButtonCooldown] = useState(false);
  const [callNextDisabled, setCallNextDisabled] = useState(() => {
    // ✅ Check localStorage on initial load for permanent disable
    if (counterId) {
      const stored = localStorage.getItem(`callNextButtonDisabled_${counterId}`);
      return stored === 'true';
    }
    return false;
  });
  const [recallDisabled, setRecallDisabled] = useState(() => {
    // ✅ Don't set initial state from localStorage here - wait for ticket to load
    // We'll check it properly in loadCounterInformation when we have the ticket ID
    return false;
  });

  // ✅ CRITICAL: Use refs for immediate synchronous checks (prevents double-clicks)
  const recallButtonClickedRef = useRef(false);
  const callNextButtonClickedRef = useRef(false);
  
  // ✅ CRITICAL: Closure-based lock (prevents multiple clicks even faster than ref)
  const recallButtonLock = useRef(false);
  const callNextButtonLock = useRef(false);
  
  // ✅ CRITICAL: Global click blocker (prevents ANY clicks when processing)
  const isProcessingRecall = useRef(false);
  const isProcessingCallNext = useRef(false);
  
  // ✅ NEW: Atomic timestamp-based locks (prevents race conditions)
  const callNextLastClickTime = useRef(0);
  const recallLastClickTime = useRef(0);
  const CLICK_DEBOUNCE_MS = 2000; // 2 seconds minimum between clicks
  
  // ✅ CRITICAL: Ref to store department ID for socket listeners (always current)
  const departmentIdRef = useRef(null);
  // ✅ Guard to avoid duplicate socket listeners across re-renders/multiple inits
  const socketListenersSetupRef = useRef(false);
  
  // ✅ PERMANENT DISABLE: Use localStorage to persist button state across page refreshes
  const getRecallButtonDisabled = () => {
    const stored = localStorage.getItem(`recallButtonDisabled_${counterId}`);
    return stored === 'true';
  };
  
  const getCallNextButtonDisabled = () => {
    const stored = localStorage.getItem(`callNextButtonDisabled_${counterId}`);
    return stored === 'true';
  };
  
  const setRecallButtonDisabledPermanent = (disabled, ticketId = null) => {
    if (disabled && ticketId && counterId) {
      // ✅ Normalize ticket ID to string for consistent storage
      const normalizedTicketId = ticketId.toString().trim();
      
      // Store with ticket ID to track which ticket it was disabled for
      const key = `recallButtonDisabled_${counterId}_${normalizedTicketId}`;
      localStorage.setItem(key, 'true');
      // Also store current ticket ID for comparison
      localStorage.setItem(`recallButtonDisabled_ticket_${counterId}`, normalizedTicketId);
      
      console.log('💾💾💾 Saved recall button disabled state:', {
        counterId,
        ticketId,
        normalizedTicketId,
        key,
        storedTicketKey: `recallButtonDisabled_ticket_${counterId}`
      });
      
      // ✅ VERIFY: Double-check it was stored correctly
      const verifyKey = localStorage.getItem(key);
      const verifyTicket = localStorage.getItem(`recallButtonDisabled_ticket_${counterId}`);
      console.log('✅ Verification:', {
        keyValue: verifyKey,
        ticketValue: verifyTicket,
        normalizedTicketId,
        matches: verifyKey === 'true' && verifyTicket === normalizedTicketId,
        allKeys: Object.keys(localStorage).filter(k => k.includes(`recallButtonDisabled_${counterId}`))
      });
    } else {
      // Clear all recall button disabled entries for this counter
      Object.keys(localStorage).forEach(key => {
        if (key.startsWith(`recallButtonDisabled_${counterId}`)) {
          localStorage.removeItem(key);
        }
      });
      console.log('🗑️ Cleared recall button disabled state for counter:', counterId);
    }
  };
  
  const getRecallButtonDisabledForTicket = (ticketId) => {
    if (!ticketId || !counterId) {
      console.log('🔍 getRecallButtonDisabledForTicket: Missing ticketId or counterId', { ticketId, counterId });
      return false;
    }
    
    // ✅ Normalize ticket ID to string for comparison
    const normalizedTicketId = ticketId?.toString().trim();
    const storedTicketId = localStorage.getItem(`recallButtonDisabled_ticket_${counterId}`)?.trim();
    const key = `recallButtonDisabled_${counterId}_${normalizedTicketId}`;
    const keyValue = localStorage.getItem(key);
    
    // ✅ Check both the key value and that stored ticket ID matches
    const isDisabled = keyValue === 'true' && storedTicketId === normalizedTicketId;
    
    console.log('🔍 getRecallButtonDisabledForTicket:', {
      ticketId,
      normalizedTicketId,
      storedTicketId,
      key,
      keyValue,
      isDisabled,
      comparison: {
        keyMatches: keyValue === 'true',
        ticketMatches: storedTicketId === normalizedTicketId
      }
    });
    
    return isDisabled;
  };
  
  const setCallNextButtonDisabledPermanent = (disabled) => {
    if (disabled) {
      localStorage.setItem(`callNextButtonDisabled_${counterId}`, 'true');
    } else {
      localStorage.removeItem(`callNextButtonDisabled_${counterId}`);
    }
  };

  // ✅ ENHANCED: Auto-reload state
  const [autoReloadTrigger, setAutoReloadTrigger] = useState(0);
  const [lastAction, setLastAction] = useState('');
  
  // ✅ CRITICAL: Watch for ticket changes and re-enable recall button
  // This useEffect runs AFTER loadCounterInformation sets activeTicket
  useEffect(() => {
    if (!activeTicket) {
      // No ticket - clear disabled state
      setRecallButtonDisabledPermanent(false);
      setRecallDisabled(false);
      recallButtonClickedRef.current = false;
      recallButtonLock.current = false;
      isProcessingRecall.current = false;
      recallLastClickTime.current = 0; // ✅ Reset timestamp
      return;
    }
    
    const currentTicketId = activeTicket._id?.toString();
    const storedTicketId = localStorage.getItem(`recallButtonDisabled_ticket_${counterId}`);
    
    // ✅ CRITICAL: Check if this ticket was disabled (handles page refresh)
    const isDisabled = getRecallButtonDisabledForTicket(currentTicketId);
    
    console.log('🔍 useEffect - Recall button check:', {
      currentTicketId,
      storedTicketId,
      isDisabled,
      matches: storedTicketId === currentTicketId
    });
    
    // ✅ PRIORITY 1: If ticket matches stored ticket AND was disabled - keep disabled
    if (currentTicketId && storedTicketId === currentTicketId && isDisabled) {
      // Same ticket AND it was disabled - keep it disabled (handles page refresh)
      console.log('🔒🔒🔒 useEffect: Recall button stays disabled for ticket:', currentTicketId);
      setRecallDisabled(true);
      recallButtonClickedRef.current = true;
      recallButtonLock.current = true;
      isProcessingRecall.current = true;
    }
    // ✅ PRIORITY 2: If ticket ID changed (different ticket)
    else if (currentTicketId && storedTicketId && currentTicketId !== storedTicketId) {
      console.log('🔄 useEffect: Ticket changed from', storedTicketId, 'to', currentTicketId, '- re-enabling recall button');
      setRecallButtonDisabledPermanent(false);
      setRecallDisabled(false);
      recallButtonClickedRef.current = false;
      recallButtonLock.current = false;
      isProcessingRecall.current = false;
      recallLastClickTime.current = 0; // ✅ Reset timestamp
    }
    // ✅ PRIORITY 3: No stored ticket or ticket not disabled - enable it
    else if (currentTicketId && (!storedTicketId || storedTicketId !== currentTicketId || !isDisabled)) {
      // Different ticket or not disabled - enable it (but only if not already disabled by loadCounterInformation)
      // Don't override if loadCounterInformation already set it to disabled
      if (!recallDisabled) {
        console.log('🔄 useEffect: Enabling recall button for ticket:', currentTicketId);
        setRecallDisabled(false);
        recallButtonClickedRef.current = false;
        recallButtonLock.current = false;
        isProcessingRecall.current = false;
        recallLastClickTime.current = 0; // ✅ Reset timestamp
      }
    }
  }, [activeTicket?._id, counterId]);

  const themeConfig = settings?.themes || {};
  const mainColor = themeConfig.primaryColor || '#1e3a8a';
  const highlightColor = themeConfig.accentColor || '#dc2626';
  const textFontFamily = themeConfig.fontFamily || 'Inter, sans-serif';

  const hospitalTitle = settings?.hospitalName || 'Queue Management System';
  const hospitalLogoImage = settings?.hospitalLogo || '';

  useEffect(() => {
    document.body.style.fontFamily = textFontFamily;
    document.body.style.overflow = 'auto';

    initializeCounterSystem();
    loadDepartmentData();
    
    return () => {
      removeSocketListeners();
    };
  }, [counterId, textFontFamily]);

  // ✅ Counter Heartbeat for real-time presence tracking
  useEffect(() => {
    if (!socket || !counterId) return;
    const heartbeatInterval = setInterval(() => {
      if (socket.connected) {
        socket.emit('counter-heartbeat', { counterId, token: apiService.getToken() });
      }
    }, 10000);
    return () => clearInterval(heartbeatInterval);
  }, [socket, counterId]);

  // ✅ ENHANCED: AUTO-RELOAD AFTER ACTIONS
  useEffect(() => {
    if (autoReloadTrigger > 0) {
      console.log('🔄 AUTO-RELOAD: Triggering reload after action:', lastAction);
      const reloadTimer = setTimeout(() => {
        reloadCounterData();
      }, 1500); // 1.5 seconds delay for auto-reload

      return () => clearTimeout(reloadTimer);
    }
  }, [autoReloadTrigger]);

  // ✅ ENHANCED: CALL NEXT APPLICANT - WITH AUTO-RELOAD + BUTTON DISABLE
  const callNextInQueue = async (e) => {
    // ✅ CRITICAL: Check disabled state FIRST
    if (ticketQueue.length === 0 || counterData?.status === 'busy') {
      console.log('❌ Call Next disabled:', {
        queueLength: ticketQueue.length,
        counterStatus: counterData?.status
      });
      callNextButtonClickedRef.current = false; // Reset ref
      return false;
    }
    
    // ✅ Note: Ref is already set in onClick handler before this function is called
    // So we just continue processing - the button is already disabled visually
    
    // ✅ FORCE RE-RENDER: Use state update to force immediate visual update
    setCallNextDisabled(true);
    setCallInProgress(true);
    setIsLoading(true);
    setLastAction('call_next');
    
    console.log('🔒 Call Next button disabled immediately (ref + state)');
    
    try {
      const nextTicket = ticketQueue[0];
      console.log('🎯 REST API: Calling next ticket:', nextTicket.ticketNumber);

      // ✅ UNIFIED: Use REST API instead of socket
      const result = await counterService.callNextTicket(counterId);
      
      console.log('✅ REST API: Call next successful:', result);
      
      // ✅ OPTIMISTIC UPDATE: Update UI immediately with response data
      if (result.ticket && result.counter) {
        setActiveTicket(result.ticket);
        setCounterData(prev => ({
          ...prev,
          currentTicket: result.ticket,
          status: 'busy'
        }));
        // Update queue count if provided
        if (result.queueCount !== undefined) {
          // Queue count will be updated via socket event
        }
      }
      
      // ✅ AUTO-RELOAD: Trigger reload after call
      setAutoReloadTrigger(prev => prev + 1);
      
    } catch (error) {
      console.error('❌ Call next error:', error);
      callNextButtonClickedRef.current = false; // ✅ Reset ref on error
      callNextButtonLock.current = false;
      isProcessingCallNext.current = false;
      callNextLastClickTime.current = 0; // ✅ Reset timestamp on error
      setCallNextButtonDisabledPermanent(false); // ✅ Remove from localStorage on error
      setCallInProgress(false);
      setCallNextDisabled(false); // ✅ Re-enable on error
      setIsLoading(false);
    }
  };

  // ✅ ENHANCED: RECALL CURRENT TICKET - WITH AUTO-RELOAD + BUTTON DISABLE
  const recallCurrentTicket = async (e) => {
    // ✅ CRITICAL: Double-check ref (safety check)
    if (recallButtonClickedRef.current && recallDisabled) {
      console.log('❌ Recall already in progress, ignoring');
      return false;
    }
    
    // ✅ CRITICAL: Check disabled state
    if (!activeTicket) {
      console.log('❌ Recall disabled: No active ticket');
      recallButtonClickedRef.current = false; // Reset ref
      recallLastClickTime.current = 0; // ✅ Reset timestamp
      setRecallDisabled(false);
      setCallInProgress(false);
      return false;
    }
    
    // ✅ Ensure ref is set (backup)
    recallButtonClickedRef.current = true;
    
    // ✅ FORCE RE-RENDER: Use state update to force immediate visual update
    setRecallDisabled(true);
    setCallInProgress(true);
    setIsLoading(true);
    setLastAction('recall');
    
    console.log('🔒 Recall button disabled immediately (ref + state) - NO MORE CLICKS ALLOWED');
    
    try {
      console.log('🎯 REST API: Recalling ticket:', activeTicket.ticketNumber);

      // ✅ UNIFIED: Use REST API instead of socket
      const result = await counterService.recallTicket(counterId);
      
      console.log('✅ REST API: Recall successful:', result);
      
      // ✅ OPTIMISTIC UPDATE: Update UI immediately with response data
      if (result.ticket && result.counter) {
        setActiveTicket(result.ticket);
        setCounterData(prev => ({
          ...prev,
          currentTicket: result.ticket,
          status: 'busy'
        }));
      }
      
      // ✅ AUTO-RELOAD: Trigger reload after recall
      setAutoReloadTrigger(prev => prev + 1);
      
    } catch (error) {
      console.error('❌ Recall error:', error);
      isProcessingRecall.current = false; // ✅ Reset processing flag on error
      recallButtonLock.current = false; // ✅ Reset lock on error
      recallButtonClickedRef.current = false; // ✅ Reset ref on error
      recallLastClickTime.current = 0; // ✅ Reset timestamp on error
      setCallInProgress(false);
      setRecallDisabled(false); // ✅ Re-enable on error
      setIsLoading(false);
    }
  };

  // ✅ ENHANCED: COMPLETE CURRENT SERVICE WITH AUTO-RELOAD
  const completeCurrentService = async () => {
    if (!activeTicket) return;
    
    try {
      setIsLoading(true);
      setLastAction('complete');
      await counterService.completeTicket(counterId);
      
      console.log('✅ Service completed, triggering auto-reload');
      
      // ✅ AUTO-RELOAD: Trigger reload after completion
      setAutoReloadTrigger(prev => prev + 1);
      
    } catch (error) {
      console.error('Completion failed:', error);
      setIsLoading(false);
    }
  };

  // ✅ ENHANCED: RELOAD FUNCTION
  const reloadCounterData = async () => {
    try {
      console.log('🔄 Auto-reloading counter data...');
      await loadCounterInformation();
      setCallInProgress(false);
      setButtonCooldown(false);
      setIsLoading(false);
      console.log('✅ Auto-reload completed');
    } catch (error) {
      console.error('❌ Auto-reload failed:', error);
      setCallInProgress(false);
      setButtonCooldown(false);
      setIsLoading(false);
    }
  };

  const reloadFullPage = () => {
    window.location.reload();
  };

  // ✅ ENHANCED: TRANSFER TICKET WITH AUTO-RELOAD
  const initiateTicketTransfer = async () => {
    if (!activeTicket || !targetDepartment) return;

    try {
      setIsTransferring(true);
      setIsLoading(true);
      setLastAction('transfer');
      await counterService.transferTicket(counterId, targetDepartment);

      // Clear modal & selected values
      setShowTransferDialog(false);
      setTargetDepartment('');
      // Clear any selected/active ticket to avoid stale references;
      // loadCounterInformation will populate the new current ticket.
      setActiveTicket(null);

      console.log('✅ Ticket transferred, triggering auto-reload');

      // ✅ AUTO-RELOAD: Trigger reload after transfer
      setAutoReloadTrigger(prev => prev + 1);
    } catch (error) {
      console.error('Transfer failed:', error);
    } finally {
      // Ensure UI state is reset so transfer can be used again
      setIsTransferring(false);
      setIsLoading(false);
    }
  };

  const openTransferDialog = () => {
    if (!activeTicket) return;
    loadDepartmentData();
    // Reset previous selection
    setTargetDepartment('');
    setShowTransferDialog(true);
  };

  const closeTransferDialog = () => {
    setShowTransferDialog(false);
    setTargetDepartment('');
  };

  const skipCurrentTicket = async () => {
    if (!activeTicket) return;
    try {
      setIsLoading(true);
      setLastAction('skip');
      await counterService.skipCounterTicket(counterId);
      setAutoReloadTrigger(prev => prev + 1);
    } catch (error) {
      console.error('Skip failed:', error);
      setIsLoading(false);
    }
  };

  const serveCurrentTicket = async () => {
    if (!activeTicket) return;
    try {
      setIsLoading(true);
      setLastAction('serve');
      await counterService.serveTicket(counterId);
      setAutoReloadTrigger(prev => prev + 1);
    } catch (error) {
      console.error('Serve failed:', error);
      setIsLoading(false);
    }
  };

  const holdCurrentTicket = async () => {
    if (!activeTicket) return;
    try {
      setIsLoading(true);
      setLastAction('hold');
      await counterService.holdTicket(counterId);
      setAutoReloadTrigger(prev => prev + 1);
    } catch (error) {
      console.error('Hold failed:', error);
      setIsLoading(false);
    }
  };

  const cancelCurrentTicket = async () => {
    if (!activeTicket) return;
    if (!window.confirm('Are you sure you want to cancel this ticket?')) return;
    try {
      setIsLoading(true);
      setLastAction('cancel');
      await counterService.cancelTicket(counterId);
      setAutoReloadTrigger(prev => prev + 1);
    } catch (error) {
      console.error('Cancel failed:', error);
      setIsLoading(false);
    }
  };

  const openWaitingDisplay = () => {
    const baseUrl = window.location.href.split('#')[0];
    const waitingUrl = `${baseUrl}#/waiting/counter/${counterId}`;
    openExternalUrl(waitingUrl, `Waiting_${counterId}`, 'width=1400,height=900,location=no,menubar=no,toolbar=no');
  };

  const getPriorityDetails = (priority) => {
    const priorityTypes = {
      emergency: { label: 'Emergency', color: '#dc2626', icon: 'fa-truck-medical' },
      priority: { label: 'Priority', color: '#ea580c', icon: 'fa-star' },
      senior: { label: 'Senior', color: '#7c3aed', icon: 'fa-user-tie' },
      child: { label: 'Child', color: '#0891b2', icon: 'fa-child' },
      normal: { label: 'Normal', color: '#059669', icon: 'fa-user' }
    };
    return priorityTypes[priority] || priorityTypes.normal;
  };

  const getStatusColorCode = (status) => {
    const statusColors = {
      active: '#059669',
      busy: '#dc2626',
      break: '#d97706',
      offline: '#6b7280'
    };
    return statusColors[status] || statusColors.offline;
  };

  const loadDepartmentData = async () => {
    try {
      const departmentsResponse = await departmentService.getTransferDepartments();
      console.info('[Transfer Departments] Available in counter transfer modal', {
        total: departmentsResponse.length,
        departments: departmentsResponse.map(dept => ({
          name: dept.name,
          active: dept.active !== false
        }))
      });
      setDepartmentList(departmentsResponse);
    } catch (error) {
      console.error('Failed to load departments:', error);
    }
  };

  const initializeCounterSystem = async () => {
    if (!await validateUserAccess()) return;
    await loadCounterInformation();
    setupSocketListeners();
  };

  const validateUserAccess = async () => {
    if (!authService.isAuthenticated()) {
      navigate('/login/counter');
      return false;
    }

    const currentUser = authService.getCurrentUser();
    const currentComponent = authService.getCurrentComponent();
    
    if (currentComponent !== 'counter' && currentUser?.role !== 'admin') {
      navigate('/login/counter');
      return false;
    }

    if (currentUser?.role !== 'admin' && currentUser?.counter && currentUser.counter._id !== counterId && currentUser.counter !== counterId) {
      alert('Access denied to this counter');
      navigate('/counter/select');
      return false;
    }

    return true;
  };

  const loadCounterInformation = async () => {
    try {
      setIsLoading(true);
      const counterDetails = await counterService.getCounterDetails(counterId);
      
      const newTicket = counterDetails.counter?.currentTicket || null;
      const newTicketId = newTicket?._id?.toString();
      const currentTicketId = activeTicket?._id?.toString();
      
      setCounterData(counterDetails.counter);
      setActiveTicket(newTicket);
      setTicketQueue(counterDetails.queue || []);
      setLastUpdateTime(new Date());
      
      // ✅ UPDATE: Store department ID in ref for socket listeners
      const deptId = counterDetails.counter?.department?._id?.toString() || 
                     counterDetails.counter?.department?.toString() || null;
      departmentIdRef.current = deptId;
      
      // ✅ CRITICAL: Check localStorage for recall button state on EVERY load
      // This handles both initial load and refresh scenarios
      if (newTicketId) {
        // We have a ticket - check if it was disabled for THIS specific ticket
        const storedTicketId = localStorage.getItem(`recallButtonDisabled_ticket_${counterId}`);
        const recallDisabledForThisTicket = getRecallButtonDisabledForTicket(newTicketId);
        
        console.log('🔍 loadCounterInformation - Recall button check:', {
          newTicketId,
          currentTicketId,
          storedTicketId,
          recallDisabledForThisTicket,
          isSameTicket: newTicketId === currentTicketId,
          isStoredTicket: storedTicketId === newTicketId,
          counterId
        });
        
        // ✅ PRIORITY 1: If this ticket was disabled (handles page refresh AND initial load)
        // This MUST be checked FIRST, even on initial load (when currentTicketId is null)
        if (storedTicketId === newTicketId && recallDisabledForThisTicket) {
          // Same ticket as stored AND it was disabled - keep it disabled (handles page refresh)
          console.log('🔒🔒🔒🔒 RECALL BUTTON DISABLED - Ticket matches stored disabled ticket:', {
            newTicketId,
            storedTicketId,
            recallDisabledForThisTicket
          });
          setRecallDisabled(true);
          recallButtonClickedRef.current = true;
          recallButtonLock.current = true;
          isProcessingRecall.current = true;
        } 
        // ✅ PRIORITY 2: If ticket changed (new ticket assigned) - only if we had a previous ticket
        else if (currentTicketId && newTicketId !== currentTicketId) {
          // Different ticket assigned - re-enable recall button
          console.log('🔄 Ticket changed from', currentTicketId, 'to', newTicketId, '- re-enabling recall button');
          setRecallButtonDisabledPermanent(false); // Clear localStorage for old ticket
          setRecallDisabled(false);
          recallButtonClickedRef.current = false;
          recallButtonLock.current = false;
          isProcessingRecall.current = false;
          recallLastClickTime.current = 0; // ✅ Reset timestamp
        }
        // ✅ PRIORITY 3: Initial load with different ticket OR ticket not disabled
        else {
          // Either:
          // - Initial load (currentTicketId is null) but stored ticket doesn't match OR wasn't disabled
          // - Same ticket but wasn't disabled
          if (storedTicketId !== newTicketId || !recallDisabledForThisTicket) {
            console.log('🔄 Enabling recall button for ticket:', newTicketId, {
              reason: !currentTicketId ? 'initial load' : 'ticket not disabled',
              storedTicketId,
              newTicketId,
              matches: storedTicketId === newTicketId,
              wasDisabled: recallDisabledForThisTicket
            });
            setRecallDisabled(false);
            recallButtonClickedRef.current = false;
            recallButtonLock.current = false;
            isProcessingRecall.current = false;
            recallLastClickTime.current = 0; // ✅ Reset timestamp
          }
        }
      } else if (!newTicketId && currentTicketId) {
        // Ticket was completed (no new ticket yet) - re-enable button
        console.log('🔄 Ticket completed, re-enabling recall button');
        setRecallButtonDisabledPermanent(false);
        setRecallDisabled(false);
        recallButtonClickedRef.current = false;
        recallButtonLock.current = false;
        isProcessingRecall.current = false;
        recallLastClickTime.current = 0; // ✅ Reset timestamp
      } else {
        // No ticket - enable button
        setRecallDisabled(false);
        recallButtonClickedRef.current = false;
        recallButtonLock.current = false;
        isProcessingRecall.current = false;
        recallLastClickTime.current = 0; // ✅ Reset timestamp
      }
      
      // ✅ Call Next button: Re-enable when queue changes (new tickets available)
      const queueChanged = counterDetails.queue?.length !== ticketQueue.length;
      if (queueChanged && counterDetails.queue?.length > 0) {
        // Queue changed with new tickets - re-enable call next button
        console.log('🔄 Queue changed, re-enabling call next button');
        setCallNextButtonDisabledPermanent(false); // Clear localStorage
        setCallNextDisabled(false);
        callNextButtonClickedRef.current = false;
        callNextButtonLock.current = false;
        isProcessingCallNext.current = false;
        callNextLastClickTime.current = 0; // ✅ Reset timestamp
      } else {
        // Check localStorage for permanent disable
        const callNextDisabledStored = getCallNextButtonDisabled();
        if (callNextDisabledStored) {
          setCallNextDisabled(true);
          callNextButtonClickedRef.current = true;
          callNextButtonLock.current = true;
          isProcessingCallNext.current = true;
        }
      }
      
    } catch (error) {
      console.error('Failed to load counter data:', error);
      setConnectionState('disconnected');
    } finally {
      setIsLoading(false);
    }
  };

  const setupSocketListeners = () => {
    if (!socket) {
      setConnectionState('disconnected');
      return;
    }

    // Prevent duplicate listener registration across re-renders
    if (socketListenersSetupRef.current) {
      console.log('⚠️ Socket listeners already initialized for counter:', counterId);
      return;
    }
    socketListenersSetupRef.current = true;

    const joinPayload = () => ({
      counterId,
      token: apiService.getToken()
    });

    const handleReconnect = () => {
      console.log('🔄 Socket connected/reconnected: re-joining counter room and fetching authoritative state');
      socket.emit('join-counter', joinPayload());
      setConnectionState('connected');
      loadCounterInformation();
      loadDepartmentData();
    };

    socket.on('connect', handleReconnect);
    socket.on('reconnect', handleReconnect);

    // Initial mount join if socket is already connected
    if (socket.connected) {
      socket.emit('join-counter', joinPayload());
      setConnectionState('connected');
    }

    socket.on('disconnect', () => {
      setConnectionState('disconnected');
    });

    // ✅ CENTRALIZED: SUCCESS RESPONSES
    socket.on('call-request-stored', (data) => {
      console.log('✅ CENTRALIZED: Call request stored in database:', data);
      setCallInProgress(false);
      setIsLoading(false);
      // ✅ Button stays disabled permanently - NO auto re-enable
      // Button will only be enabled when page reloads or new ticket is assigned
    });

    socket.on('recall-request-stored', (data) => {
      console.log('✅ CENTRALIZED: Recall request stored in database:', data);
      setCallInProgress(false);
      setIsLoading(false);
      // ✅ Button stays disabled - NO auto re-enable
      // User must manually refresh or wait for next ticket to enable it
    });

    // ✅ CENTRALIZED: ERROR HANDLING
    socket.on('call-request-error', (data) => {
      console.error('❌ CENTRALIZED: Call request error:', data);
      callNextButtonClickedRef.current = false; // ✅ Reset ref on error
      callNextButtonLock.current = false;
      isProcessingCallNext.current = false;
      callNextLastClickTime.current = 0; // ✅ Reset timestamp on error
      setCallInProgress(false);
      setCallNextDisabled(false); // ✅ Re-enable Call Next button on error
      setIsLoading(false);
      alert(`Call failed: ${data.error}`);
    });

    socket.on('recall-request-error', (data) => {
      console.error('❌ CENTRALIZED: Recall request error:', data);
      isProcessingRecall.current = false; // ✅ Reset processing flag on error
      recallButtonLock.current = false; // ✅ Reset lock on error
      recallButtonClickedRef.current = false; // ✅ Reset ref on error
      recallLastClickTime.current = 0; // ✅ Reset timestamp on error
      setCallInProgress(false);
      setRecallDisabled(false); // ✅ Re-enable Recall button on error
      setIsLoading(false);
      alert(`Recall failed: ${data.error}`);
    });

    // Database updated notifications
    socket.on('database-updated', (data) => {
      console.log('🔄 Database updated, reloading counter data');
      loadCounterInformation();
    });

    socket.on('counter-status-updated', (data) => {
      const counterTargetId = data.counter?.id || data.counter?._id;
      if (counterTargetId === counterId) {
        setCounterData(data.counter);
        setActiveTicket(data.activeTicket || null);
        setLastUpdateTime(new Date());
      }
    });

    socket.on('ticket-status-updated', (data) => {
      const counterTargetId = data.counter?.id || data.counter?._id;
      if (counterTargetId === counterId) {
        loadCounterInformation();
      }
    });

    socket.on('call-request-completed', (data) => {
      // ✅ Button stays disabled - NO auto re-enable
      console.log('✅ Call request completed:', data);
    });

    socket.on('reload-all-counters', () => {
      console.log('🔄 Reload signal received');
      reloadCounterData();
    });

    socket.on('reload-counter-data', () => {
      console.log('🔄 Counter reload signal received');
      reloadCounterData();
    });

    socket.on('all-tickets-reset', () => {
      console.log('🔄 All tickets reset event received, refreshing counter state without logout');
      reloadCounterData();
    });

    socket.on('tickets-cleared', () => {
      console.log('🔄 Tickets cleared signal received, refreshing counter state without logout');
      reloadCounterData();
    });

    socket.on('full-page-reload', () => {
      reloadFullPage();
    });

    // ✅ ENHANCED: SUCCESS HANDLERS FOR CALL REQUESTS
    socket.on('call-request-received', (data) => {
      console.log('✅ Call request received:', data);
    });

    socket.on('recall-request-received', (data) => {
      console.log('✅ Recall request received:', data);
    });

    socket.on('token-completed', (data) => {
      const counterTargetId = data.counter?.id || data.counter?._id;
      if (counterTargetId === counterId) {
        reloadCounterData();
      }
    });

    // ✅ IMMEDIATE: Listen to queue count updates
    socket.on('queue-count-updated', (data) => {
      console.log('📊 Queue count updated via socket:', data);
      // Update queue count immediately if it matches this counter's department
      // ✅ FIX: Use ref instead of counterData to avoid stale closure
      const departmentId = departmentIdRef.current;
      console.log('📊 Queue update check:', { 
        departmentId, 
        dataDepartmentId: data.departmentId,
        matches: departmentId === data.departmentId,
        newCount: data.waitingCount 
      });
      
      if (departmentId && String(departmentId) === String(data.departmentId)) {
        console.log('✅ Queue count update matches this counter, updating immediately');
        // ✅ IMMEDIATE UPDATE: Reload counter info to get accurate queue
        loadCounterInformation();
        setLastUpdateTime(new Date());
      }
    });

    // ✅ IMMEDIATE: Listen to ticket generated events
    socket.on('ticket-generated', (data) => {
      console.log('🎫 Ticket generated via socket:', data);
      // If ticket is for this counter's department, increment queue immediately
      // ✅ FIX: Use ref instead of counterData to avoid stale closure
      const departmentId = departmentIdRef.current;
      const ticketDeptId = data.department?.id?.toString() || data.department?._id?.toString() || data.departmentId?.toString() || data.department?.toString();
      
      console.log('🎫 Ticket generated check:', { 
        departmentId, 
        ticketDeptId,
        matches: String(departmentId) === String(ticketDeptId),
        ticketNumber: data.ticketNumber 
      });
      
      if (departmentId && String(departmentId) === String(ticketDeptId)) {
        console.log('✅ Ticket matches this counter, updating queue immediately');
        // ✅ IMMEDIATE UPDATE: Add ticket to queue immediately
        setTicketQueue(prev => {
          // Check if ticket already exists (avoid duplicates)
          const exists = prev.some(t => (t.id && t.id === data.id) || (t._id && t._id === data._id) || 
            (t.ticketNumber === data.ticketNumber && (t.id || t._id) && !(t.id || t._id).startsWith('temp-')));
          
          if (exists) {
            console.log('⚠️ Ticket already in queue, skipping');
            return prev; // Already in queue
          }
          
          console.log('➕ Adding new ticket to queue:', data.ticketNumber);
          // Add the new ticket to the queue immediately
          const newTicket = {
            id: data.id || data._id || `temp-${Date.now()}`,
            _id: data.id || data._id || `temp-${Date.now()}`,
            ticketNumber: data.ticketNumber,
            department: data.department,
            status: 'waiting',
            generatedAt: data.generatedAt || data.generated_at || new Date()
          };
          return [...prev, newTicket];
        });
        setLastUpdateTime(new Date());
        
        // Also reload counter info in background for complete data
        setTimeout(() => {
          loadCounterInformation();
        }, 200);
      }
    });

    // ✅ IMMEDIATE: Listen to counter ticket called (for this counter)
    socket.on('counter-ticket-called', (data) => {
      console.log('📞 Counter ticket called:', data);
      const counterTargetId = data.counter?.id || data.counter?._id;
      if (counterTargetId === counterId) {
        setActiveTicket(data.ticket);
        setCounterData(prev => ({
          ...prev,
          currentTicket: data.ticket,
          status: 'busy'
        }));
        // Update queue if provided
        if (data.queueCount !== undefined) {
          // Queue will be reloaded
        }
        setCallInProgress(false);
        setIsLoading(false);
        // Button stays disabled
      }
    });

    // ✅ IMMEDIATE: Listen to counter ticket recalled (for this counter)
    socket.on('counter-ticket-recalled', (data) => {
      console.log('🔁 Counter ticket recalled:', data);
      const counterTargetId = data.counter?.id || data.counter?._id;
      if (counterTargetId === counterId) {
        setActiveTicket(data.ticket);
        setCounterData(prev => ({
          ...prev,
          currentTicket: data.ticket,
          status: 'busy'
        }));
        setCallInProgress(false);
        setIsLoading(false);
        // Button stays disabled
      }
    });

    // ✅ IMMEDIATE: Listen to counter ticket completed (for this counter)
    socket.on('counter-ticket-completed', (data) => {
      console.log('✅ Counter ticket completed:', data);
      const counterTargetId = data.counter?.id || data.counter?._id;
      if (counterTargetId === counterId) {
        setActiveTicket(null);
        setCounterData(prev => ({
          ...prev,
          currentTicket: null,
          status: 'active'
        }));
        // Update queue if provided
        if (data.queueCount !== undefined) {
          // Queue will be reloaded
        }
        // Re-enable call next button if queue has tickets
        loadCounterInformation();
      }
    });

    socket.on('queue-updated', (data) => {
      if (data.counterId === counterId) {
        reloadCounterData();
      }
    });

    // ✅ NEW: AUTO-RELOAD TRIGGERS
    socket.on('voice-announcement-completed', () => {
      console.log('🔊 Voice completed, triggering auto-reload');
      setAutoReloadTrigger(prev => prev + 1);
    });
  };

  const removeSocketListeners = () => {
    if (!socket) return;
    
    const events = [
      'call-request-stored', 'recall-request-stored',
      'call-request-error', 'recall-request-error',
      'database-updated', 'counter-status-updated',
      'ticket-status-updated', 'call-request-completed',
      'reload-all-counters', 'reload-counter-data', 'full-page-reload',
      'call-request-received', 'recall-request-received', 'queue-updated',
      'queue-count-updated', 'ticket-generated', 'counter-ticket-called', 
      'counter-ticket-recalled', 'counter-ticket-completed', 'connect', 'reconnect', 'disconnect', 
      'voice-announcement-completed', 'token-completed', 'ticket-completed', 'token-called', 'ticket-called'
    ];
    
    events.forEach(event => socket.off(event));
    // Allow re-initialization if component remounts
    socketListenersSetupRef.current = false;
  };

  const isCallNextEnabled = () => {
    // ✅ CRITICAL: Check timestamp debounce FIRST (prevents rapid clicks)
    const now = Date.now();
    const timeSinceLastClick = now - callNextLastClickTime.current;
    if (timeSinceLastClick < CLICK_DEBOUNCE_MS) {
      return false; // Too soon since last click
    }
    
    // ✅ CRITICAL: Check ref SECOND (synchronous check)
    if (callNextButtonClickedRef.current || isProcessingCallNext.current || callNextButtonLock.current) {
      return false; // Button is clicked/processing, disable it
    }
    
    return ticketQueue.length > 0 && 
           counterData?.status === 'active' && 
           !isLoading && 
           !callNextDisabled && 
           !callInProgress; // ✅ Use separate disabled state
  };

  const isRecallEnabled = () => {
    // ✅ CRITICAL: Check timestamp debounce FIRST (prevents rapid clicks)
    const now = Date.now();
    const timeSinceLastClick = now - recallLastClickTime.current;
    if (timeSinceLastClick < CLICK_DEBOUNCE_MS) {
      return false; // Too soon since last click
    }
    
    // ✅ CRITICAL: Check processing flag SECOND (absolute fastest)
    if (isProcessingRecall.current) {
      return false; // Button is processing, disable it
    }
    
    // ✅ CRITICAL: Check lock THIRD (fastest check)
    if (recallButtonLock.current) {
      return false; // Button is locked, disable it
    }
    
    // ✅ CRITICAL: Check ref FOURTH (synchronous check)
    if (recallButtonClickedRef.current) {
      return false; // Button is clicked, disable it
    }
    
    // ✅ CRITICAL: Check all conditions including callInProgress
    return activeTicket && 
           !isLoading && 
           !recallDisabled && 
           !callInProgress; // ✅ Also check callInProgress to prevent double-clicks
  };

  // ✅ COOLDOWN RESET EFFECT
  useEffect(() => {
    if (buttonCooldown) {
      const timer = setTimeout(() => {
        setButtonCooldown(false);
      }, 2000); // 2 second cooldown
      return () => clearTimeout(timer);
    }
  }, [buttonCooldown]);

  if (isLoading && !counterData) {
    return (
      <div className="theme-container dark-blue-theme">
        <div className="background-logo-container">
          {hospitalLogoImage && <img src={hospitalLogoImage} alt="Organization Logo" className="background-logo-blur" />}
        </div>
        <div className="loading-container">
          <div className="spinner-3d-animation"></div>
          <div className="loading-text">Initializing Counter Interface</div>
        </div>
      </div>
    );
  }

  if (!counterData) {
    return (
      <div className="theme-container dark-blue-theme">
        <div className="error-display">
          <i className="fas fa-exclamation-triangle"></i>
          <h2>Counter Not Available</h2>
          <div className="error-actions">
            <button onClick={loadCounterInformation} className="action-btn primary-btn">
              <i className="fas fa-redo"></i> Retry Connection
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="theme-container dark-blue-theme counter-panel-theme">
      <div className="background-logo-container">
        {hospitalLogoImage && <img src={hospitalLogoImage} alt="Organization Logo" className="background-logo-blur" />}
      </div>

      {showTransferDialog && (
        <div className="modal-overlay-container">
          <div className="modal-content-panel">
            <div className="modal-header-section">
              <h3>Transfer Ticket</h3>
              <button className="modal-close-btn" onClick={closeTransferDialog}>
                <i className="fas fa-times"></i>
              </button>
            </div>
            <div className="modal-body-content">
              <div className="transfer-details">
                <p>Transferring ticket: <strong>{activeTicket?.ticketNumber}</strong></p>
                <p>Current Department: <strong>{activeTicket?.department?.name}</strong></p>
              </div>
              <div className="form-input-group">
                <label htmlFor="department-selection">Select New Department:</label>
                <select
                  id="department-selection"
                  value={targetDepartment}
                  onChange={(e) => setTargetDepartment(e.target.value)}
                  className="department-selection"
                >
                  <option value="">Select a department</option>
                  {departmentList
                    .filter(dept => {
                      const currentDepartmentId = activeTicket?.department?._id || activeTicket?.department;
                      return dept._id !== currentDepartmentId;
                    })
                    .map(dept => (
                      <option key={dept._id} value={dept._id}>
                        {dept.name}{dept.active === false ? ' (Inactive)' : ''}
                      </option>
                    ))
                  }
                </select>
              </div>
            </div>
            <div className="modal-footer-section">
              <button 
                className="action-btn secondary-btn"
                onClick={closeTransferDialog}
                disabled={isTransferring}
              >
                Cancel
              </button>
              <button 
                className="action-btn warning-btn"
                onClick={initiateTicketTransfer}
                disabled={!targetDepartment || isTransferring}
              >
                {isTransferring ? (
                  <>
                    <i className="fas fa-spinner fa-spin"></i>
                    Transferring...
                  </>
                ) : (
                  <>
                    <i className="fas fa-exchange-alt"></i>
                    Transfer Ticket
                  </>
                )}
              </button>
            </div>
          </div>
        </div>
      )}

      <div className="main-content-wrapper counter-panel-wrapper">
        {/* HEADER */}
        <div className="panel-header-theme counter-panel-header smaller-header">
          <div className="hospital-branding-theme">
            {hospitalLogoImage ? (
              <img src={hospitalLogoImage} alt="Organization Logo" className="hospital-logo-img smaller-logo" />
            ) : (
              <div className="hospital-logo-placeholder smaller-logo">
                <i className="fas fa-building"></i>
              </div>
            )}
            <div className="hospital-details-theme">
              <h1 className="hospital-title-theme smaller-title">
                {hospitalTitle}
              </h1>
            </div>
          </div>
          
          <div className="header-status-theme">
            <div className="counter-identification">
              <div 
                className="counter-identifier-badge smaller-badge"
                style={{ backgroundColor: mainColor }}
              >
                <i className="fas fa-desktop"></i>
                Counter {counterData.counterNumber}
              </div>
              <div 
                className="status-indicator-theme smaller-badge"
                style={{ backgroundColor: getStatusColorCode(counterData.status) }}
              >
                <i className="fas fa-circle"></i>
                {counterData.status === 'busy' ? 'Serving Applicant' : 
                 counterData.status === 'active' ? 'Available' : 
                 counterData.status === 'break' ? 'On Break' : 'Offline'}
              </div>
            </div>
          </div>
        </div>

        {/* ✅ ENHANCED: SYSTEM STATUS WITH AUTO-RELOAD INDICATOR */}
        <div className="system-status-panel smaller-status">
          <div className="system-status-info">
            <div className="status-info-item">
              <i className="fas fa-broadcast-tower"></i>
              Voice System: <strong>Centralized & Fast</strong>
            </div>
            <div className="status-info-item">
              <i className={`fas fa-${connectionState === 'connected' ? 'wifi' : 'wifi-slash'}`}></i>
              {connectionState === 'connected' ? 'Connected' : 'Offline'}
            </div>
            <div className="status-info-item">
              <i className="fas fa-users"></i>
              Queue: <strong>{ticketQueue.length}</strong>
            </div>
            {(callInProgress || buttonCooldown || autoReloadTrigger > 0) && (
              <div className="status-info-item reload-indicator">
                <i className="fas fa-sync-alt fa-spin"></i>
                <strong>
                  {callInProgress ? 'Calling...' : 
                   buttonCooldown ? 'Processing...' : 
                   'Auto-Reloading...'}
                </strong>
              </div>
            )}
          </div>

          <button 
            className="display-action-btn smaller-display-btn"
            onClick={openWaitingDisplay}
            title="Open Counter Screen"
            id="btn-open-counter-screen-legacy"
          >
            <i className="fas fa-external-link-alt"></i>
            Open Counter Screen
          </button>
        </div>

        <div className="counter-dashboard-panel smaller-layout">
          {/* CURRENT APPLICANT SECTION */}
          <div className="dashboard-section-panel current-patient-panel smaller-patient-section">
            <div className="section-header-panel smaller-section-header">
              <h2 className="section-title-text smaller-section-title">Current Applicant</h2>
              <div className="queue-summary-info smaller-queue-info">
                <span className="queue-count-badge smaller-queue-badge">{ticketQueue.length} waiting</span>
                <span className="last-update-time smaller-update-time">
                  {lastUpdateTime.toLocaleTimeString()}
                  {autoReloadTrigger > 0 && (
                    <span className="auto-reload-badge">Auto-reload active</span>
                  )}
                </span>
              </div>
            </div>

            <div className="current-ticket-display-panel smaller-ticket-display">
              {activeTicket ? (
                <div className="active-ticket-container smaller-ticket">
                  <div className="ticket-visual-display">
                    <div className="ticket-number-large-display" style={{ color: highlightColor }}>
                      {activeTicket.ticketNumber}
                    </div>
                    <div className="ticket-status-text">Now Serving</div>
                  </div>
                  <div className="ticket-details-container">
                    <div className="details-grid-layout smaller-details">
                      <div className="detail-item-panel">
                        <i className="fas fa-building"></i>
                        <label>Department</label>
                        <span>{typeof activeTicket.department === 'object' && activeTicket.department !== null ? (activeTicket.department.name || 'General') : (activeTicket.department || 'General')}</span>
                      </div>
                      {activeTicket.patientName && (
                        <div className="detail-item-panel">
                          <i className="fas fa-user"></i>
                          <label>Applicant Name</label>
                          <span>{activeTicket.patientName}</span>
                        </div>
                      )}
                      <div className="detail-item-panel">
                        <i className="fas fa-flag"></i>
                        <label>Priority</label>
                        <span 
                          className="priority-indicator-badge"
                          style={{ backgroundColor: getPriorityDetails(activeTicket.priority).color }}
                        >
                          <i className={`fas ${getPriorityDetails(activeTicket.priority).icon}`}></i>
                          {getPriorityDetails(activeTicket.priority).label}
                        </span>
                      </div>
                    </div>
                  </div>
                </div>
              ) : (
                <div className="no-active-ticket smaller-empty">
                  <div className="no-ticket-visual">
                    <i className="fas fa-user-clock"></i>
                  </div>
                  <div className="no-ticket-content">
                    <h3>No Active Applicant</h3>
                    <p>Ready to serve next applicant</p>
                    <div className="queue-status-info">
                      {ticketQueue.length > 0 
                        ? `${ticketQueue.length} applicants in queue` 
                        : 'Queue is empty'
                      }
                    </div>
                  </div>
                </div>
              )}
            </div>
          </div>

          {/* ✅ ENHANCED: QUICK ACTIONS SECTION WITH AUTO-RELOAD */}
          <div className="dashboard-section-panel control-actions-panel smaller-actions">
            <div className="section-header-panel smaller-section-header">
              <h2 className="section-title-text smaller-section-title">Quick Actions</h2>
              <div className="system-notice-small smaller-notice">
                <i className="fas fa-bolt"></i>
                Auto-reload (1.5s) • Centralized Voice
              </div>
            </div>
            <div className="control-buttons-grid smaller-buttons">
              {/* ✅ CALL NEXT BUTTON - WITH AUTO-RELOAD */}
              <button 
                className={`control-action-btn primary-action ${!isCallNextEnabled() || callNextButtonClickedRef.current ? 'disabled' : ''}`}
                onClick={(e) => {
                  // ✅ ATOMIC LOCK: Check timestamp FIRST (prevents race conditions)
                  const now = Date.now();
                  const timeSinceLastClick = now - callNextLastClickTime.current;
                  if (timeSinceLastClick < CLICK_DEBOUNCE_MS) {
                    console.log('🚫 BLOCKED: Call Next clicked too soon, debouncing');
                    e.preventDefault();
                    e.stopPropagation();
                    e.stopImmediatePropagation();
                    return false;
                  }
                  
                  // ✅ ATOMIC: Set timestamp IMMEDIATELY (atomic operation)
                  callNextLastClickTime.current = now;
                  
                  // ✅ CRITICAL: Check ref BEFORE calling function (prevents any clicks)
                  if (callNextButtonClickedRef.current || isProcessingCallNext.current || callNextButtonLock.current) {
                    console.log('🚫 BLOCKED: Call Next already processing');
                    e.preventDefault();
                    e.stopPropagation();
                    e.stopImmediatePropagation();
                    return false;
                  }
                  
                  // ✅ IMMEDIATE: Disable button DOM element FIRST (before any React state)
                  const button = e.currentTarget;
                  button.disabled = true;
                  button.style.pointerEvents = 'none';
                  button.style.opacity = '0.5';
                  button.style.cursor = 'not-allowed';
                  button.style.userSelect = 'none';
                  
                  // ✅ Set ALL locks IMMEDIATELY (atomic operation)
                  callNextButtonClickedRef.current = true;
                  callNextButtonLock.current = true;
                  isProcessingCallNext.current = true;
                  
                  // ✅ PERMANENT DISABLE: Save to localStorage (persists across page refresh)
                  setCallNextButtonDisabledPermanent(true);
                  
                  // ✅ Force visual update
                  setCallNextDisabled(true);
                  setCallInProgress(true);
                  
                  console.log('🔒🔒🔒 Call Next button LOCKED - NO MORE CLICKS ALLOWED');
                  
                  // ✅ Now call the function
                  callNextInQueue(e);
                }}
                disabled={!isCallNextEnabled() || callNextButtonClickedRef.current || isProcessingCallNext.current || callNextButtonLock.current}
                style={{ 
                  opacity: (!isCallNextEnabled() || callNextButtonClickedRef.current || isProcessingCallNext.current || callNextButtonLock.current) ? 0.5 : 1,
                  cursor: (!isCallNextEnabled() || callNextButtonClickedRef.current || isProcessingCallNext.current || callNextButtonLock.current) ? 'not-allowed' : 'pointer',
                  pointerEvents: (!isCallNextEnabled() || callNextButtonClickedRef.current || isProcessingCallNext.current || callNextButtonLock.current) ? 'none' : 'auto',
                  userSelect: 'none'
                }}
              >
                <div className="button-icon-container">
                  <i className="fas fa-phone"></i>
                </div>
                <div className="button-content-area">
                  <span className="button-title-text">
                    Call Next
                  </span>
                  <span className="button-subtitle-text">
                    Auto-reload after call
                  </span>
                </div>
                
                {/* WAITING APPLICANTS BADGE */}
                {ticketQueue.length > 0 && (
                  <div className="waiting-patients-badge">
                    <span className="badge-count">{ticketQueue.length}</span>
                    <span className="badge-text">Waiting</span>
                  </div>
                )}
              </button>
              
              {/* ✅ RECALL BUTTON - WITH AUTO-RELOAD */}
              <button 
                className={`control-action-btn accent-action ${!isRecallEnabled() || recallButtonClickedRef.current || recallButtonLock.current || isProcessingRecall.current ? 'disabled' : ''}`}
                onClick={(e) => {
                  // ✅ ATOMIC LOCK: Check timestamp FIRST (prevents race conditions)
                  const now = Date.now();
                  const timeSinceLastClick = now - recallLastClickTime.current;
                  if (timeSinceLastClick < CLICK_DEBOUNCE_MS) {
                    console.log('🚫 BLOCKED: Recall clicked too soon, debouncing');
                    e.preventDefault();
                    e.stopPropagation();
                    e.stopImmediatePropagation();
                    return false;
                  }
                  
                  // ✅ ATOMIC: Set timestamp IMMEDIATELY (atomic operation)
                  recallLastClickTime.current = now;
                  
                  // ✅ CRITICAL: Check processing flag FIRST (absolute fastest check)
                  if (isProcessingRecall.current) {
                    console.log('🚫 BLOCKED: Recall already processing');
                    e.preventDefault();
                    e.stopPropagation();
                    e.stopImmediatePropagation();
                    return false;
                  }
                  
                  // ✅ CRITICAL: Check lock SECOND (fastest check - prevents ALL clicks)
                  if (recallButtonLock.current || recallButtonClickedRef.current) {
                    console.log('🚫 BLOCKED: Recall button locked');
                    e.preventDefault();
                    e.stopPropagation();
                    e.stopImmediatePropagation();
                    return false;
                  }
                  
                  // ✅ CRITICAL: Check if already processing (before setting locks)
                  if (recallDisabled || callInProgress || !activeTicket) {
                    console.log('🚫 BLOCKED: Recall conditions not met');
                    e.preventDefault();
                    e.stopPropagation();
                    e.stopImmediatePropagation();
                    return false;
                  }
                  
                  // ✅ IMMEDIATE: Disable button DOM element FIRST (before any React state)
                  const button = e.currentTarget;
                  button.disabled = true;
                  button.style.pointerEvents = 'none';
                  button.style.opacity = '0.5';
                  button.style.cursor = 'not-allowed';
                  button.style.userSelect = 'none';
                  
                  // ✅ CRITICAL: Set ALL flags IMMEDIATELY (atomic operation)
                  isProcessingRecall.current = true;
                  recallButtonLock.current = true;
                  recallButtonClickedRef.current = true;
                  
                  // ✅ PERMANENT DISABLE: Save to localStorage with ticket ID
                  const ticketId = activeTicket?._id?.toString();
                  setRecallButtonDisabledPermanent(true, ticketId);
                  
                  // ✅ Force state update immediately
                  setRecallDisabled(true);
                  setCallInProgress(true);
                  setIsLoading(true);
                  
                  console.log('🔒🔒🔒 Recall button LOCKED PERMANENTLY for ticket:', ticketId);
                  
                  // ✅ Now call the function
                  recallCurrentTicket(e).catch(() => {
                    // Reset on error only (not permanent disable)
                    isProcessingRecall.current = false;
                    recallButtonLock.current = false;
                    recallButtonClickedRef.current = false;
                    recallLastClickTime.current = 0; // Reset timestamp
                    setRecallButtonDisabledPermanent(false); // Remove from localStorage
                    button.disabled = false;
                    button.style.pointerEvents = 'auto';
                    button.style.opacity = '1';
                    button.style.cursor = 'pointer';
                  });
                }}
                disabled={!isRecallEnabled() || recallButtonClickedRef.current || recallDisabled || recallButtonLock.current || isProcessingRecall.current}
                style={{ 
                  opacity: (!isRecallEnabled() || recallButtonClickedRef.current || recallDisabled || recallButtonLock.current || isProcessingRecall.current) ? 0.5 : 1,
                  cursor: (!isRecallEnabled() || recallButtonClickedRef.current || recallDisabled || recallButtonLock.current || isProcessingRecall.current) ? 'not-allowed' : 'pointer',
                  pointerEvents: (!isRecallEnabled() || recallButtonClickedRef.current || recallDisabled || recallButtonLock.current || isProcessingRecall.current) ? 'none' : 'auto',
                  userSelect: 'none'
                }}
              >
                <div className="button-icon-container">
                  <i className="fas fa-redo"></i>
                </div>
                <div className="button-content-area">
                  <span className="button-title-text">
                    Recall
                  </span>
                  <span className="button-subtitle-text">
                    Auto-reload after recall
                  </span>
                </div>
              </button>

              {/* ✅ SERVE / START SERVING BUTTON */}
              {activeTicket && activeTicket.status !== 'serving' && (
                <button 
                  className="control-action-btn"
                  onClick={serveCurrentTicket}
                  disabled={!activeTicket || isLoading}
                  style={{ background: 'linear-gradient(135deg, #0284c7, #0369a1)' }}
                >
                  <div className="button-icon-container">
                    <i className="fas fa-stethoscope"></i>
                  </div>
                  <div className="button-content-area">
                    <span className="button-title-text">Start Serving</span>
                    <span className="button-subtitle-text">Mark applicant as serving</span>
                  </div>
                </button>
              )}

              {/* ✅ COMPLETE BUTTON - WITH AUTO-RELOAD */}
              <button 
                className="control-action-btn success-action"
                onClick={completeCurrentService}
                disabled={!activeTicket || isLoading}
              >
                <div className="button-icon-container">
                  <i className="fas fa-check-double"></i>
                </div>
                <div className="button-content-area">
                  <span className="button-title-text">Complete</span>
                  <span className="button-subtitle-text">Auto-reload after complete</span>
                </div>
              </button>

              {/* ✅ TRANSFER BUTTON - WITH AUTO-RELOAD */}
              <button 
                className="control-action-btn warning-action"
                onClick={openTransferDialog}
                disabled={!activeTicket || isLoading}
              >
                <div className="button-icon-container">
                  <i className="fas fa-exchange-alt"></i>
                </div>
                <div className="button-content-area">
                  <span className="button-title-text">Transfer</span>
                  <span className="button-subtitle-text">Auto-reload after transfer</span>
                </div>
              </button>

              {/* ✅ HOLD BUTTON */}
              <button 
                className="control-action-btn"
                onClick={holdCurrentTicket}
                disabled={!activeTicket || isLoading}
                style={{ background: 'linear-gradient(135deg, #7c3aed, #6d28d9)' }}
              >
                <div className="button-icon-container">
                  <i className="fas fa-pause-circle"></i>
                </div>
                <div className="button-content-area">
                  <span className="button-title-text">Hold</span>
                  <span className="button-subtitle-text">Place ticket on hold</span>
                </div>
              </button>

              {/* ✅ SKIP BUTTON */}
              <button 
                className="control-action-btn danger-action"
                onClick={skipCurrentTicket}
                disabled={!activeTicket || isLoading}
              >
                <div className="button-icon-container">
                  <i className="fas fa-forward"></i>
                </div>
                <div className="button-content-area">
                  <span className="button-title-text">Skip</span>
                  <span className="button-subtitle-text">Skip current ticket</span>
                </div>
              </button>

              {/* ✅ CANCEL BUTTON */}
              <button 
                className="control-action-btn"
                onClick={cancelCurrentTicket}
                disabled={!activeTicket || isLoading}
                style={{ background: 'linear-gradient(135deg, #7f1d1d, #991b1b)' }}
              >
                <div className="button-icon-container">
                  <i className="fas fa-ban"></i>
                </div>
                <div className="button-content-area">
                  <span className="button-title-text">Cancel</span>
                  <span className="button-subtitle-text">Cancel current ticket</span>
                </div>
              </button>

              {/* MANUAL RELOAD BUTTON */}
              <button 
                className="control-action-btn info-action"
                onClick={reloadCounterData}
                disabled={isLoading}
              >
                <div className="button-icon-container">
                  <i className="fas fa-redo-alt"></i>
                </div>
                <div className="button-content-area">
                  <span className="button-title-text">Reload Now</span>
                  <span className="button-subtitle-text">Manual refresh</span>
                </div>
              </button>

              {/* FULL PAGE RELOAD */}
              <button 
                className="control-action-btn dark-action"
                onClick={reloadFullPage}
              >
                <div className="button-icon-container">
                  <i className="fas fa-sync"></i>
                </div>
                <div className="button-content-area">
                  <span className="button-title-text">Full Reload</span>
                  <span className="button-subtitle-text">Refresh page</span>
                </div>
              </button>
            </div>
          </div>
        </div>

        {/* ✅ AUTO-RELOAD STATUS PANEL */}
        {autoReloadTrigger > 0 && (
          <div className="auto-reload-status-panel">
            <div className="reload-status-content">
              <div className="reload-icon">
                <i className="fas fa-sync-alt fa-spin"></i>
              </div>
              <div className="reload-details">
                <div className="reload-title">AUTO-RELOAD ACTIVE</div>
                <div className="reload-action">Last Action: {lastAction.replace('_', ' ').toUpperCase()}</div>
                <div className="reload-timer">Reloading in 1.5 seconds...</div>
              </div>
            </div>
          </div>
        )}

        {/* FOOTER */}
        <div className="panel-footer-theme counter-panel-footer smaller-footer">
          <div className="footer-content-theme">
            <div className="system-info-theme">
              {hospitalTitle} • Counter {counterData.counterNumber} • Auto-Reload System Active
            </div>
            <div className="system-status-info">
              <span className="status-info-item">
                <i className="fas fa-ticket-alt"></i>
                {counterData.ticketsServedToday || 0} served today
              </span>
              <span className="status-info-item">
                <i className="fas fa-clock"></i>
                {lastUpdateTime.toLocaleTimeString()}
              </span>
              <span className="status-info-item">
                <i className="fas fa-sync-alt"></i>
                {autoReloadTrigger} auto-reloads
              </span>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};

export default CounterInterface;
