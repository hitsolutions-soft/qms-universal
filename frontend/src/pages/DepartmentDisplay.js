import React, { useState, useEffect, useCallback, useRef } from 'react';
import { useParams } from 'react-router-dom';
import { useSocket } from '../context/SocketContext';
import { useSettings } from '../context/SettingsContext';
import { departmentService } from '../services/departmentService';
import { useVoiceService } from '../services/voiceService';
import { useDeviceConnectionKeepalive } from '../hooks/useDeviceConnectionKeepalive';
import '../styles/DepartmentDisplay.css';

const DepartmentDisplay = () => {
  const { deptCode } = useParams();
  const socket = useSocket();
  const { ensureConnected } = socket;
  const { settings } = useSettings();
  const { voiceService, voiceStatus, processAnnouncement } = useVoiceService();
  const [department, setDepartment] = useState(null);
  const [currentTicket, setCurrentTicket] = useState(null);
  const [queue, setQueue] = useState([]);
  const [currentTime, setCurrentTime] = useState(new Date());
  const [isFullscreen, setIsFullscreen] = useState(typeof document !== 'undefined' ? Boolean(document.fullscreenElement) : false);
  const isAnnouncing = Boolean(voiceStatus?.isAnnouncing);
  const loadSeqRef = useRef(0);

  // Stable state refs to prevent re-mounting socket listeners and aborting voice playback
  const departmentRef = useRef(department);
  departmentRef.current = department;
  const isThisDeptRef = useRef(null);
  const loadDepartmentDataRef = useRef(null);
  const processAnnouncementRef = useRef(processAnnouncement);
  processAnnouncementRef.current = processAnnouncement;
  const voiceServiceRef = useRef(voiceService);
  voiceServiceRef.current = voiceService;

  // Fullscreen toggle callback
  const toggleFullscreen = useCallback(() => {
    if (typeof document === 'undefined') return;
    if (!document.fullscreenElement) {
      document.documentElement.requestFullscreen().catch(err => {
        console.warn('Fullscreen request notice:', err.message);
      });
    } else {
      if (document.exitFullscreen) {
        document.exitFullscreen().catch(err => {
          console.warn('Exit fullscreen notice:', err.message);
        });
      }
    }
  }, []);

  useEffect(() => {
    if (typeof document === 'undefined') return;
    const handleFullscreenChange = () => {
      setIsFullscreen(Boolean(document.fullscreenElement));
    };
    const handleKeyDown = (e) => {
      if (e.key === 'f' || e.key === 'F') {
        if (['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)) return;
        e.preventDefault();
        toggleFullscreen();
      }
    };
    document.addEventListener('fullscreenchange', handleFullscreenChange);
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('fullscreenchange', handleFullscreenChange);
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [toggleFullscreen]);

  // Helper: check if a ticket matches this department
  const isThisDept = useCallback((ticket, deptObj) => {
    if (!ticket || !deptObj) return false;
    const deptId = deptObj.id || deptObj._id;
    const deptCodeLower = deptObj.code ? deptObj.code.toLowerCase() : '';
    const deptNameLower = deptObj.name ? deptObj.name.toLowerCase() : '';
    const deptPrefix = deptObj.prefix ? deptObj.prefix.toUpperCase() : (deptObj.code ? deptObj.code.toUpperCase() : '');

    const tDept = ticket.department || ticket.departmentId || ticket.department_id;
    if (tDept) {
      if (typeof tDept === 'object') {
        const tId = tDept.id || tDept._id;
        if (tId && deptId && String(tId) === String(deptId)) return true;
        if (tDept.code && deptCodeLower && tDept.code.toLowerCase() === deptCodeLower) return true;
        if (tDept.name && deptNameLower && tDept.name.toLowerCase() === deptNameLower) return true;
      } else if (typeof tDept === 'string') {
        if (deptId && String(tDept) === String(deptId)) return true;
        if (deptCodeLower && tDept.toLowerCase() === deptCodeLower) return true;
        if (deptNameLower && tDept.toLowerCase() === deptNameLower) return true;
      }
    }

    // Prefix match against ticketNumber as fallback
    const tNum = ticket.ticketNumber || ticket.ticket_number;
    if (tNum && deptPrefix && String(tNum).toUpperCase().startsWith(deptPrefix)) {
      return true;
    }

    return false;
  }, []);
  isThisDeptRef.current = isThisDept;

  // Voice service settings sync and autoplay check
  useEffect(() => {
    if (socket) {
      voiceService.setSocket(socket);
    }
  }, [socket, voiceService]);

  useEffect(() => {
    const voiceSettings = settings?.voiceSettings || {};
    const langRaw = voiceSettings.language || settings?.language || 'urdu';
    const lower = String(langRaw).toLowerCase();
    const language =
      lower === 'en' || lower === 'english'
        ? 'english'
        : lower === 'both' || lower === 'bilingual'
          ? 'both'
          : 'urdu';
    voiceService.updateSettings({
      soundNotifications: true,
      autoPlay: voiceSettings.autoPlay !== false,
      voiceVolume: typeof voiceSettings.volume === 'number' ? voiceSettings.volume : 1.0,
      voiceRate: typeof voiceSettings.rate === 'number' ? voiceSettings.rate : 0.85,
      voicePitch: typeof voiceSettings.pitch === 'number' ? voiceSettings.pitch : 1.1,
      language
    });
  }, [voiceService, settings?.voiceSettings, settings?.language]);

  useEffect(() => {
    if (voiceService && typeof voiceService.checkAutoplayCapability === 'function') {
      voiceService.checkAutoplayCapability().catch(() => {});
    }
  }, [voiceService]);

  const handleEnableAudio = useCallback(async () => {
    if (voiceService && typeof voiceService.unlockAudioPipeline === 'function') {
      try {
        await voiceService.unlockAudioPipeline();
      } catch (err) {
        console.error('Failed to enable audio announcements:', err);
      }
    }
  }, [voiceService]);

  const loadDepartmentData = useCallback(async () => {
    if (!deptCode) return;
    const currentSeq = ++loadSeqRef.current;
    try {
      // 1. Try fetching via display data endpoint
      const displayData = await departmentService.getDisplayData(deptCode);
      if (currentSeq !== loadSeqRef.current) return;
      if (displayData && displayData.success && displayData.display?.department) {
        const d = displayData.display.department;
        setDepartment(d);
        if (Array.isArray(displayData.currentTickets) && displayData.currentTickets.length > 0) {
          setCurrentTicket(displayData.currentTickets[0]);
        }
      }

      // 2. Fetch full department details & queue from database
      const allDepts = await departmentService.getDepartments();
      if (currentSeq !== loadSeqRef.current) return;
      let matchedDept = null;

      if (Array.isArray(allDepts)) {
        matchedDept = allDepts.find(d => 
          (d.code && d.code.toLowerCase() === deptCode.toLowerCase()) ||
          (d._id && String(d._id) === String(deptCode)) ||
          (d.name && d.name.toLowerCase() === deptCode.toLowerCase())
        );
      }

      if (!matchedDept) {
        matchedDept = await departmentService.getDepartmentByCode(deptCode).catch(() => null);
      }
      if (currentSeq !== loadSeqRef.current) return;

      if (matchedDept) {
        setDepartment(matchedDept);
        const queueData = await departmentService.getQueue(matchedDept._id || matchedDept.id).catch(() => []);
        if (currentSeq !== loadSeqRef.current) return;
        const validQueue = Array.isArray(queueData) ? queueData : [];
        setQueue(validQueue.filter(t => t.status === 'waiting'));
        
        // Find currently called/serving ticket (authoritative server state)
        const serving = validQueue.find(t => t.status === 'called' || t.status === 'serving');
        setCurrentTicket(serving || null);
      }
    } catch (error) {
      console.error('Error loading department display data:', error);
    }
  }, [deptCode]);
  loadDepartmentDataRef.current = loadDepartmentData;

  useEffect(() => {
    loadDepartmentData();

    const timeTimer = setInterval(() => {
      setCurrentTime(new Date());
    }, 1000);

    return () => clearInterval(timeTimer);
  }, [deptCode, loadDepartmentData]);

  useDeviceConnectionKeepalive({
    bindingKey: `dept-display:${deptCode}`,
    joinEvent: 'join-display',
    joinPayload: `dept-${deptCode}`,
    heartbeatEvent: 'display-heartbeat',
    heartbeatPayload: `dept-${deptCode}`,
    enableWakeLock: true,
    onRestored: async () => {
      const deptIdentifier = departmentRef.current?._id || deptCode;
      if (socket?.emit) {
        socket.emit('join-department', deptIdentifier);
        socket.emit('join-display', `dept-${deptCode}`);
      }
      if (loadDepartmentDataRef.current) loadDepartmentDataRef.current();
    },
  });

  useEffect(() => {
    if (!socket) return;

    const deptIdentifier = department?._id || deptCode;
    socket.emit('join-department', deptIdentifier);
    socket.emit('join-display', `dept-${deptCode}`);

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        if (typeof ensureConnected === 'function') {
          ensureConnected({ reason: 'dept-visibility', maxAttempts: 5 })
            .then(() => loadDepartmentData())
            .catch(() => loadDepartmentData());
        } else {
          loadDepartmentData();
        }
      }
    };
    document.addEventListener('visibilitychange', handleVisibilityChange);

    const handleConnect = () => {
      console.log('🔄 Department display reconnected to Socket.IO');
      socket.emit('join-department', deptIdentifier);
      socket.emit('join-display', `dept-${deptCode}`);
      loadDepartmentData();
    };

    const handleTokenCalled = (data) => {
      if (!data || !data.ticket) return;
      const t = data.ticket;

      // Strict filter: only handle if ticket belongs to THIS department
      if (isThisDept(t, department)) {
        console.log(`🎯 Department display [${department?.name || deptCode}] matched called ticket:`, t.ticketNumber);
        setCurrentTicket(t);

        const dId = department?._id || department?.id;
        if (dId) {
          departmentService.getQueue(dId).then(q => {
            if (Array.isArray(q)) setQueue(q.filter(item => item.status === 'waiting'));
          }).catch(console.error);
        }
      } else {
        console.log(`⏭️ Department display [${department?.name || deptCode}] ignored unrelated call for ticket:`, t.ticketNumber);
      }
    };

    const handleTokenTerminal = (data) => {
      if (!data || !data.ticket) return;
      const t = data.ticket;

      if (isThisDept(t, department)) {
        console.log(`✅ Department display [${department?.name || deptCode}] terminal state for ticket:`, t.ticketNumber);
        setCurrentTicket(prev => {
          if (prev && (prev._id === t._id || prev.id === t.id || prev.ticketNumber === t.ticketNumber)) {
            return null;
          }
          return prev;
        });
        const dId = department?._id || department?.id;
        if (dId) {
          departmentService.getQueue(dId).then(q => {
            if (Array.isArray(q)) setQueue(q.filter(item => item.status === 'waiting'));
          }).catch(console.error);
        }
      }
    };

    const handleQueueChange = () => {
      const dId = department?._id || department?.id;
      if (dId) {
        const qSeq = ++loadSeqRef.current;
        departmentService.getQueue(dId).then(q => {
          if (qSeq !== loadSeqRef.current) return;
          if (Array.isArray(q)) setQueue(q.filter(item => item.status === 'waiting'));
        }).catch(console.error);
      }
    };

    // QMS-005: Handle ticket-transferred-out (department-scoped room event)
    // Fired when a ticket is transferred OUT of this department.
    const handleTransferredOut = (data) => {
      if (!data) return;
      const t = data.ticket;
      if (!t) return;
      console.log(`🔀 [QMS-005] ticket-transferred-out received on dept [${department?.name || deptCode}], ticket:`, t.ticketNumber);

      // Invalidate any in-flight pre-transfer fetches
      loadSeqRef.current++;

      // Clear currentTicket if it's the one being transferred away
      setCurrentTicket(prev => {
        if (!prev) return prev;
        const prevNum = prev.ticketNumber || prev.ticket_number;
        const targetNum = t.ticketNumber || t.ticket_number;
        const prevId = prev._id || prev.id;
        const targetId = t._id || t.id;
        if (
          (prevId && targetId && String(prevId) === String(targetId)) ||
          (prevNum && targetNum && prevNum === targetNum)
        ) {
          console.log(`✅ [QMS-005] Cleared stale currentTicket ${targetNum} from source display`);
          return null;
        }
        return prev;
      });

      // Refresh queue to remove transferred ticket from waiting list
      handleQueueChange();
    };

    // QMS-005: Handle ticket-transferred-in (department-scoped room event)
    // Fired when a new ticket arrives in this department via transfer.
    const handleTransferredIn = (data) => {
      if (!data) return;
      console.log(`🔀 [QMS-005] ticket-transferred-in received on dept [${department?.name || deptCode}]`, data.ticket?.ticketNumber || data.ticket?.ticket_number);
      // Invalidate in-flight and refresh queue
      loadSeqRef.current++;
      handleQueueChange();
    };

    // QMS-005: Handle global token-transferred as a fallback.
    // When the display is not in the department room (e.g. joined via deptCode string
    // that differs from the numeric oldDeptId used by the server room), this global
    // event allows the source display to still react.
    const handleTokenTransferred = (data) => {
      if (!data) return;
      const t = data.originalTicket;
      if (!t) return;

      // Only act if the original ticket belonged to this department
      if (!isThisDept(t, department)) return;

      console.log(`🔀 [QMS-005] token-transferred (global) matched source dept [${department?.name || deptCode}], ticket:`, t.ticketNumber || t.ticket_number);

      loadSeqRef.current++;

      setCurrentTicket(prev => {
        if (!prev) return prev;
        const prevNum = prev.ticketNumber || prev.ticket_number;
        const targetNum = t.ticketNumber || t.ticket_number;
        const prevId = prev._id || prev.id;
        const targetId = t._id || t.id;
        if (
          (prevId && targetId && String(prevId) === String(targetId)) ||
          (prevNum && targetNum && prevNum === targetNum)
        ) {
          console.log(`✅ [QMS-005] (global fallback) Cleared stale currentTicket ${targetNum}`);
          return null;
        }
        return prev;
      });

      handleQueueChange();
    };

    const handleVoiceAnnouncement = (data) => {
      if (!data) return;
      const currentDept = departmentRef.current || {
        code: deptCode,
        prefix: deptCode ? (deptCode.toUpperCase() === 'OPD' ? 'O' : deptCode.toUpperCase() === 'LAB' ? 'L' : deptCode.charAt(0).toUpperCase()) : '',
        name: deptCode
      };

      const isTargetDept = isThisDeptRef.current ? isThisDeptRef.current({
        department: data.departmentId || data.department_id || data.departmentName,
        departmentId: data.departmentId || data.department_id,
        department_id: data.departmentId || data.department_id,
        departmentName: data.departmentName,
        ticketNumber: data.ticketNumber
      }, currentDept) : false;

      if (!isTargetDept) {
        console.log(`🔇 Department display [${currentDept?.name || deptCode}] suppressed audio for ticket ${data.ticketNumber} (different department)`);
        return;
      }

      console.log(`🔊 Department display [${currentDept?.name || deptCode}] playing announcement for ticket ${data.ticketNumber}`);
      if (processAnnouncementRef.current) {
        processAnnouncementRef.current(data).catch(err => {
          console.error('Department voice playback error:', err);
        });
      }
    };

    // Handle display lifecycle events (disabling or pausing immediately clears audio queue)
    const handleDisplayLifecycleUpdate = (data) => {
      if (!data) return;
      if (data.type === 'delete' || data.enabled === false || data.display?.enabled === false) {
        if (voiceServiceRef.current && typeof voiceServiceRef.current.stopAllAudio === 'function') {
          voiceServiceRef.current.stopAllAudio();
        }
      }
    };

    socket.on('connect', handleConnect);
    socket.on('reconnect', handleConnect);
    socket.on('token-called', handleTokenCalled);
    socket.on('ticket-called', handleTokenCalled);
    socket.on('token-recalled', handleTokenCalled);
    socket.on('urdu-voice-announcement', handleVoiceAnnouncement);
    socket.on('display-updated', handleDisplayLifecycleUpdate);
    socket.on('display-status-updated', handleDisplayLifecycleUpdate);
    socket.on('token-completed', handleTokenTerminal);
    socket.on('ticket-completed', handleTokenTerminal);
    socket.on('token-skipped', handleTokenTerminal);
    socket.on('ticket-skipped', handleTokenTerminal);
    socket.on('ticket-cancelled', handleTokenTerminal);
    socket.on('token-cancelled', handleTokenTerminal);
    socket.on('ticket-generated', handleQueueChange);
    socket.on('queue-count-updated', handleQueueChange);
    socket.on('queue-updated', handleQueueChange);
    // QMS-005 transfer listeners
    socket.on('ticket-transferred-out', handleTransferredOut);
    socket.on('ticket-transferred-in', handleTransferredIn);
    socket.on('token-transferred', handleTokenTransferred);
    const handleResetAllTickets = () => {
      console.log('🔄 All tickets reset event received, clearing department display tickets and audio');
      setCurrentTicket(null);
      setQueue([]);
      if (voiceServiceRef.current && typeof voiceServiceRef.current.stopAllAudio === 'function') {
        voiceServiceRef.current.stopAllAudio();
      }
      if (typeof loadDepartmentDataRef.current === 'function') {
        loadDepartmentDataRef.current();
      }
    };

    socket.on('all-tickets-reset', handleResetAllTickets);
    socket.on('tickets-cleared', handleResetAllTickets);
    socket.on('clear-announcements', handleResetAllTickets);

    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      if (voiceServiceRef.current && typeof voiceServiceRef.current.stopAllAudio === 'function') {
        voiceServiceRef.current.stopAllAudio();
      }
      socket.off('connect', handleConnect);
      socket.off('reconnect', handleConnect);
      socket.off('token-called', handleTokenCalled);
      socket.off('ticket-called', handleTokenCalled);
      socket.off('token-recalled', handleTokenCalled);
      socket.off('urdu-voice-announcement', handleVoiceAnnouncement);
      socket.off('display-updated', handleDisplayLifecycleUpdate);
      socket.off('display-status-updated', handleDisplayLifecycleUpdate);
      socket.off('token-completed', handleTokenTerminal);
      socket.off('ticket-completed', handleTokenTerminal);
      socket.off('token-skipped', handleTokenTerminal);
      socket.off('ticket-skipped', handleTokenTerminal);
      socket.off('ticket-cancelled', handleTokenTerminal);
      socket.off('token-cancelled', handleTokenTerminal);
      socket.off('ticket-generated', handleQueueChange);
      socket.off('queue-count-updated', handleQueueChange);
      socket.off('queue-updated', handleQueueChange);
      // QMS-005 transfer listeners
      socket.off('ticket-transferred-out', handleTransferredOut);
      socket.off('ticket-transferred-in', handleTransferredIn);
      socket.off('token-transferred', handleTokenTransferred);
      socket.off('all-tickets-reset', handleResetAllTickets);
      socket.off('tickets-cleared', handleResetAllTickets);
      socket.off('clear-announcements', handleResetAllTickets);
    };
  }, [socket, deptCode]);

  const deptDisplayName = department?.name || deptCode?.toUpperCase() || 'DEPARTMENT';
  const hospitalName = settings?.hospitalName || 'Queue Management System';

  return (
    <div className="department-display">
      <div className="dept-header">
        <div className="dept-branding">
          <i className={`fas fa-${getDepartmentIcon(deptCode)}`}></i>
          <div className="dept-info">
            <h1>{deptDisplayName}</h1>
            <p>{hospitalName} • QUEUE DISPLAY</p>
          </div>
        </div>

        <div className="dept-header-right">
          <div className={`dept-connection-pill status-${socket?.connected || socket?.isConnected ? 'connected' : (socket?.connectionStatus === 'reconnecting' ? 'reconnecting' : 'disconnected')}`}>
            <span className="status-dot"></span>
            <span className="status-text">
              {socket?.connected || socket?.isConnected ? 'LIVE' : socket?.connectionStatus === 'reconnecting' ? 'RECONNECTING' : 'OFFLINE'}
            </span>
          </div>

          <button 
            type="button" 
            className="dept-fullscreen-btn" 
            onClick={toggleFullscreen} 
            title="Toggle Fullscreen (F)"
            aria-label="Toggle Fullscreen"
          >
            <i className={`fas ${isFullscreen ? 'fa-compress' : 'fa-expand'}`}></i>
          </button>

          <div className="dept-time-text">
            {currentTime.toLocaleTimeString()}
          </div>
        </div>
      </div>

      {voiceStatus?.autoplayBlocked && (
        <div
          id="dept-audio-activation-banner"
          style={{
            background: 'linear-gradient(90deg, #b91c1c 0%, #dc2626 100%)',
            color: '#ffffff',
            padding: '12px 24px',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '16px',
            boxShadow: '0 4px 12px rgba(0,0,0,0.3)',
            zIndex: 100
          }}
          role="alert"
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
            <i className="fas fa-volume-mute" style={{ fontSize: '20px' }}></i>
            <div>
              <strong style={{ display: 'block', fontSize: '15px' }}>Audio Announcements Blocked by Browser</strong>
              <span style={{ fontSize: '13px', opacity: 0.9 }}>Click the button to enable Urdu voice announcements for this display.</span>
            </div>
          </div>
          <button
            type="button"
            onClick={handleEnableAudio}
            style={{
              background: '#ffffff',
              color: '#b91c1c',
              border: 'none',
              padding: '8px 16px',
              borderRadius: '6px',
              fontWeight: 600,
              fontSize: '14px',
              cursor: 'pointer',
              display: 'flex',
              alignItems: 'center',
              gap: '8px'
            }}
          >
            <i className="fas fa-volume-up"></i>
            <span>Enable sound</span>
          </button>
        </div>
      )}

      <div className="dept-content">
        <div className={`current-serving ${isAnnouncing ? 'dept-announcing-flash' : ''}`}>
          <h2 className="serving-title">
            <i className="fas fa-bullhorn" style={{ marginRight: '10px' }}></i>
            NOW SERVING
          </h2>
          {currentTicket ? (
            <div className="serving-ticket-large">
              <div className="ticket-number-xlarge">{currentTicket.ticketNumber}</div>
              <div className="ticket-counter">
                COUNTER {currentTicket.assignedCounter?.counterNumber || currentTicket.assignedCounterNumber || 1}
              </div>
              {currentTicket.patientName && (
                <div className="patient-name">Applicant: {currentTicket.patientName}</div>
              )}
            </div>
          ) : (
            <div className="no-serving">
              <div className="placeholder-xlarge">---</div>
              <div className="subtext">Waiting for next applicant</div>
            </div>
          )}
        </div>

        <div className="upcoming-queue">
          <h3 className="queue-title">
            <i className="fas fa-users" style={{ marginRight: '8px' }}></i>
            Next in Line
          </h3>
          <div className="queue-list">
            {queue.slice(0, 6).map(ticket => (
              <div key={ticket._id} className="queue-item">
                <span className="queue-number">{ticket.ticketNumber}</span>
                <span className="queue-time">
                  {ticket.generatedAt ? new Date(ticket.generatedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : 'Waiting'}
                </span>
              </div>
            ))}
            {queue.length === 0 && (
              <div className="empty-queue">No applicants waiting in queue</div>
            )}
          </div>
        </div>

        <div className="dept-stats">
          <div className="stat-card">
            <div className="stat-value">{queue.length}</div>
            <div className="stat-label">Waiting</div>
          </div>
          <div className="stat-card">
            <div className="stat-value">{department?.estimatedWaitTime || 15}m</div>
            <div className="stat-label">Avg. Wait</div>
          </div>
        </div>
      </div>
    </div>
  );
};

const getDepartmentIcon = (code) => {
  if (!code) return 'user-md';
  const c = code.toLowerCase();
  const icons = {
    general: 'user-md',
    cardiology: 'heartbeat',
    ortho: 'bone',
    pediatrics: 'baby',
    dental: 'tooth',
    eye: 'eye',
    emergency: 'ambulance',
    lab: 'flask',
    laboratory: 'flask',
    pharmacy: 'pills',
    radiology: 'x-ray'
  };
  return icons[c] || 'user-md';
};

export default DepartmentDisplay;