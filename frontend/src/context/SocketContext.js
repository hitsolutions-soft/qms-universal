import React, { createContext, useContext, useEffect, useState, useCallback, useMemo, useRef } from 'react';
import io from 'socket.io-client';
import centralVoiceService from '../services/voiceService';
import { getSocketUrl } from '../utils/getBaseUrl';
import { apiService } from '../services/apiService';
import { isTokenExpiringSoon } from '../utils/authStorage';

const SocketContext = createContext();

export const useSocket = () => {
  const context = useContext(SocketContext);
  if (!context) {
    throw new Error('useSocket must be used within a SocketProvider');
  }
  return context;
};

export const SocketProvider = ({ children }) => {
  const [socket, setSocket] = useState(null);
  const [isConnected, setIsConnected] = useState(false);
  const [connectionStatus, setConnectionStatus] = useState('disconnected');
  const [reconnectAttempts, setReconnectAttempts] = useState(0);
  const [isCloudOnline, setIsCloudOnline] = useState(true);

  const socketRef = useRef(null);
  const isConnectedRef = useRef(false);
  const connectionStatusRef = useRef('disconnected');
  const reconnectAttemptsRef = useRef(0);
  const joinedRoomsRef = useRef(new Set());
  const deviceBindingsRef = useRef(new Map()); // key -> { event, payload }
  const currentSessionUserIdRef = useRef(null);
  const ensureConnectedPromiseRef = useRef(null);
  const resumeWatchdogRef = useRef(null);

  socketRef.current = socket;
  isConnectedRef.current = isConnected;
  connectionStatusRef.current = connectionStatus;
  reconnectAttemptsRef.current = reconnectAttempts;

  const restoreDeviceBindings = useCallback((targetSocket) => {
    const sock = targetSocket || socketRef.current;
    if (!sock || !sock.connected || !deviceBindingsRef.current) return;
    deviceBindingsRef.current.forEach(({ event, payload }, key) => {
      try {
        console.log(`🚪 [Socket] Restoring device binding: ${key} → ${event}`);
        sock.emit(event, payload);
      } catch (err) {
        console.warn(`⚠️ [Socket] Failed restoring device binding ${key}:`, err?.message || err);
      }
    });
  }, []);

  useEffect(() => {
    const socketUrl = getSocketUrl();
    const currentToken = apiService.getToken();
    const initialUser = apiService.getCurrentUser();
    currentSessionUserIdRef.current = initialUser ? (initialUser.id || initialUser._id || initialUser.username) : null;
    console.log(`🔌 Connecting to socket server: ${socketUrl}`);
    
    const newSocket = io(socketUrl, {
      transports: ['websocket', 'polling'],
      withCredentials: true,
      auth: currentToken ? { token: currentToken } : {},
      reconnection: true,
      reconnectionAttempts: Infinity,
      reconnectionDelay: 1000,
      reconnectionDelayMax: 8000,
      randomizationFactor: 0.5,
      timeout: 20000,
      // Longer pings tolerate brief Chromium timer stalls on idle kiosk windows
      closeOnBeforeunload: false
    });

    // Set socket in central voice service
    centralVoiceService.setSocket(newSocket);
    if (typeof window !== 'undefined') {
      window._socketInstance = newSocket;
    }

    joinedRoomsRef.current = new Set();

    // Connection events
    newSocket.on('connect', () => {
      console.log('✅ Socket connected successfully');
      setIsConnected(true);
      setConnectionStatus('connected');
      setReconnectAttempts(0);
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('qms:connection-status', { detail: { status: 'connected' } }));
      }

      // Re-apply latest token and restore authorized rooms
      const latestToken = apiService.getToken();
      const currentUser = apiService.getCurrentUser();
      const currentUserId = currentUser ? (currentUser.id || currentUser._id || currentUser.username) : null;

      // Reconnect room safety: if user changed across reconnect, clear previous rooms
      if (currentSessionUserIdRef.current && currentUserId && String(currentSessionUserIdRef.current) !== String(currentUserId)) {
        console.log(`🔄 [Socket] User changed (${currentSessionUserIdRef.current} -> ${currentUserId}): clearing stale rooms`);
        if (joinedRoomsRef.current) joinedRoomsRef.current.clear();
      }
      currentSessionUserIdRef.current = currentUserId;

      if (latestToken) {
        newSocket.auth = { token: latestToken };
        const publishToken = async () => {
          let token = apiService.getToken() || latestToken;
          if (apiService.getRefreshToken() && isTokenExpiringSoon(60)) {
            const renewed = await apiService.attemptTokenRefresh();
            if (renewed) token = renewed;
          }
          if (!newSocket.connected || !token) return;
          newSocket.auth = { token };
          newSocket.emit('update-token', { token });
        };
        publishToken().catch(() => {});
      }

      // Rejoin authenticated admin/operator rooms
      if (latestToken && joinedRoomsRef.current && joinedRoomsRef.current.size > 0) {
        joinedRoomsRef.current.forEach((rId) => {
          console.log(`🚪 [Socket] Restoring room: ${rId}`);
          newSocket.emit('join-room', rId);
        });
      }

      // Restore dispenser/display/counter device presence rooms (no auth required for public joins)
      restoreDeviceBindings(newSocket);
    });

    newSocket.on('disconnect', (reason) => {
      console.log('🔌 Socket disconnected:', reason);
      setIsConnected(false);
      const kicked = reason === 'io server disconnect';
      setConnectionStatus(kicked ? 'disconnected' : 'reconnecting');
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('qms:connection-status', {
          detail: {
            status: kicked ? 'disconnected' : 'reconnecting',
            reason,
            networkOnline: typeof navigator !== 'undefined' ? navigator.onLine : true
          }
        }));
      }
      // Server-initiated disconnect needs an explicit client connect()
      if (kicked) {
        setTimeout(() => {
          try {
            if (!newSocket.connected) newSocket.connect();
          } catch (_) {
            /* ignore */
          }
        }, 500);
      }
    });

    newSocket.on('connect_error', (error) => {
      console.error('❌ Socket connection error:', error.message);
      setIsConnected(false);
      setConnectionStatus('reconnecting');
      if (typeof window !== 'undefined' && apiService.getRefreshToken()) {
        window.dispatchEvent(new CustomEvent('qms:connection-status', { detail: { status: 'reconnecting' } }));
      }
    });

    const handleReconnectAttempt = (attempt) => {
      console.log(`🔄 Reconnection attempt ${attempt}`);
      const latest = apiService.getToken();
      if (latest) {
        newSocket.auth = { token: latest };
      }
      setReconnectAttempts(attempt);
      setConnectionStatus('reconnecting');
    };

    const handleReconnected = (attempt) => {
      console.log(`✅ Reconnected successfully after ${attempt} attempts`);
      setIsConnected(true);
      setConnectionStatus('connected');
      setReconnectAttempts(0);
      restoreDeviceBindings(newSocket);
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('qms:connection-status', { detail: { status: 'connected' } }));
      }
    };

    const handleReconnectFailed = () => {
      console.error('❌ Reconnection failed');
      setConnectionStatus('failed');
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('qms:connection-status', {
          detail: { status: 'failed', networkOnline: typeof navigator !== 'undefined' ? navigator.onLine : true }
        }));
      }
    };

    // Socket.IO v4 emits manager lifecycle events on newSocket.io
    if (newSocket.io) {
      newSocket.io.on('reconnect_attempt', handleReconnectAttempt);
      newSocket.io.on('reconnect', handleReconnected);
      newSocket.io.on('reconnect_failed', handleReconnectFailed);
    }
    newSocket.on('reconnect_attempt', handleReconnectAttempt);
    newSocket.on('reconnect', handleReconnected);
    newSocket.on('reconnect_failed', handleReconnectFailed);

    newSocket.on('error', (error) => {
      console.error('❌ Socket error:', error);
    });

    // Voice announcement events
    newSocket.on('broadcast-voice-call', (data) => {
      console.log('🔊 Received broadcast voice call:', data);
    });

    newSocket.on('broadcast-voice-recall', (data) => {
      console.log('🔊 Received broadcast voice recall:', data);
    });

    newSocket.on('central-voice-announcement', (data) => {
      console.log('🔊 Received central voice announcement:', data);
    });

    // Custom application events for debugging
    newSocket.on('counter-updated', (data) => {
      console.log('📊 Counter updated:', data);
    });

    newSocket.on('token-called', (data) => {
      console.log('📞 Token called:', data);
    });

    newSocket.on('token-completed', (data) => {
      console.log('✅ Token completed:', data);
    });

    newSocket.on('network-status', (data) => {
      console.log('🌐 Network status changed:', data);
      setIsCloudOnline(Boolean(data?.isOnline));
    });

    newSocket.on('database-status', (data) => {
      console.log('🗄️ [Socket] Database status received:', data);
      const isDbConnected = Boolean(data && data.connected);
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('qms:database-status', { detail: data }));
        window.dispatchEvent(new CustomEvent('qms:connection-status', {
          detail: {
            status: isDbConnected ? 'connected' : 'reconnecting',
            reason: 'database-status'
          }
        }));
      }
    });

    newSocket.on('database-reconnected', (data) => {
      console.log('✅ [Socket] Database reconnected:', data);
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('qms:database-status', { detail: { connected: true, state: 'CONNECTED' } }));
        window.dispatchEvent(new CustomEvent('qms:connection-status', {
          detail: { status: 'connected', reason: 'database-reconnected' }
        }));
      }
    });

    // Session revocation push notification (admin disabled/deleted user or changed password)
    newSocket.on('user-session-revoked', (data) => {
      console.warn('🔒 [Socket] User session revoked by server:', data);
      apiService.clearAuthTokens();
      if (joinedRoomsRef.current) joinedRoomsRef.current.clear();
      currentSessionUserIdRef.current = null;
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('qms:session-expired', {
          detail: { code: 'SESSION_REVOKED', message: data?.message || 'Your session has been terminated by an administrator.' }
        }));
      }
    });

    // Centralized token refresh sync: notify socket server without reconnecting
    const handleTokenRefreshed = (event) => {
      const newToken = event?.detail?.accessToken || apiService.getToken();
      const newUser = event?.detail?.user || apiService.getCurrentUser();
      const newUserId = newUser ? (newUser.id || newUser._id || newUser.username) : null;

      if (currentSessionUserIdRef.current && newUserId && String(currentSessionUserIdRef.current) !== String(newUserId)) {
        console.log('🔄 [Socket] User identity changed on token update: clearing stale rooms');
        if (joinedRoomsRef.current) joinedRoomsRef.current.clear();
      }
      currentSessionUserIdRef.current = newUserId;

      if (newToken) {
        newSocket.auth = { token: newToken };
        if (newSocket.connected) {
          console.log('🔄 [Socket] Emitting update-token on active socket connection');
          newSocket.emit('update-token', { token: newToken });
        } else {
          console.log('🔄 [Socket] Reconnecting socket with refreshed token');
          newSocket.connect();
        }
      }
    };

    const handleSessionExpired = () => {
      console.warn('🔒 [SocketContext] Session expired/revoked: disconnecting socket and clearing rooms');
      if (joinedRoomsRef.current) joinedRoomsRef.current.clear();
      currentSessionUserIdRef.current = null;
      if (newSocket && newSocket.connected) {
        newSocket.disconnect();
      }
    };

    const handleCounterReassigned = () => {
      console.log('🔄 [SocketContext] User/counter reassigned: clearing tracked rooms');
      if (joinedRoomsRef.current) joinedRoomsRef.current.clear();
    };

    const handleStorageChange = (e) => {
      if (
        e.key === 'accessToken' ||
        e.key === 'token' ||
        e.key === 'user' ||
        e.key === 'qms_access_token' ||
        e.key === 'qms_auth_user'
      ) {
        const token = apiService.getToken();
        const user = apiService.getCurrentUser();
        const userId = user ? (user.id || user._id || user.username) : null;
        if (!token) {
          if (joinedRoomsRef.current) joinedRoomsRef.current.clear();
          currentSessionUserIdRef.current = null;
          if (newSocket && newSocket.connected) newSocket.disconnect();
        } else if (currentSessionUserIdRef.current && userId && String(currentSessionUserIdRef.current) !== String(userId)) {
          if (joinedRoomsRef.current) joinedRoomsRef.current.clear();
          currentSessionUserIdRef.current = userId;
          newSocket.auth = { token };
          if (newSocket.connected) {
            newSocket.emit('update-token', { token });
          } else {
            newSocket.connect();
          }
        }
      }
    };

    const wakeOrResume = (reason) => {
      console.log(`🌅 [Socket] Resume/wake signal: ${reason}`);
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('qms:connection-status', {
          detail: {
            status: newSocket.connected ? 'connected' : 'reconnecting',
            reason,
            networkOnline: typeof navigator !== 'undefined' ? navigator.onLine : true
          }
        }));
      }
      if (!newSocket.connected) {
        setConnectionStatus('reconnecting');
        try {
          const latest = apiService.getToken();
          if (latest) newSocket.auth = { token: latest };
          newSocket.connect();
        } catch (_) {
          /* ignore */
        }
      } else {
        restoreDeviceBindings(newSocket);
      }
      if (apiService.getRefreshToken && apiService.getRefreshToken()) {
        apiService.attemptTokenRefresh().catch(() => {});
      }
    };

    const onVisibility = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
        wakeOrResume('visibility');
      }
    };
    const onPageShow = (event) => wakeOrResume(event?.persisted ? 'pageshow-bfcache' : 'pageshow');
    const onOnline = () => wakeOrResume('online');
    const onFocus = () => wakeOrResume('focus');

    if (typeof window !== 'undefined') {
      window.addEventListener('qms:token-refreshed', handleTokenRefreshed);
      window.addEventListener('qms:session-expired', handleSessionExpired);
      window.addEventListener('qms:counter-reassigned', handleCounterReassigned);
      window.addEventListener('storage', handleStorageChange);
      window.addEventListener('pageshow', onPageShow);
      window.addEventListener('online', onOnline);
      window.addEventListener('focus', onFocus);
    }
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibility);
    }

    // Lightweight watchdog: nudge reconnect if socket drops (bounded by reconnection manager)
    resumeWatchdogRef.current = setInterval(() => {
      if (!newSocket.connected && connectionStatusRef.current !== 'failed') {
        try {
          const latest = apiService.getToken();
          if (latest) newSocket.auth = { token: latest };
          newSocket.connect();
        } catch (_) {
          /* ignore */
        }
      }
    }, 15000);

    setSocket(newSocket);

    // Cleanup on unmount
    return () => {
      console.log('🧹 Cleaning up socket connection');
      if (resumeWatchdogRef.current) {
        clearInterval(resumeWatchdogRef.current);
        resumeWatchdogRef.current = null;
      }
      if (typeof window !== 'undefined') {
        window.removeEventListener('qms:token-refreshed', handleTokenRefreshed);
        window.removeEventListener('qms:session-expired', handleSessionExpired);
        window.removeEventListener('qms:counter-reassigned', handleCounterReassigned);
        window.removeEventListener('storage', handleStorageChange);
        window.removeEventListener('pageshow', onPageShow);
        window.removeEventListener('online', onOnline);
        window.removeEventListener('focus', onFocus);
      }
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibility);
      }
      newSocket.close();
    };
  }, [restoreDeviceBindings]);

  // Enhanced emit function with error handling (stable callback)
  const emit = useCallback((event, data, callback) => {
    const currentSocket = socketRef.current;
    // Trust the live socket flag too: inside 'connect' handlers the React state ref has not
    // caught up yet, and refusing here dropped room/presence re-joins after a reconnect.
    if (!currentSocket || !(currentSocket.connected || isConnectedRef.current)) {
      console.error('❌ Cannot emit event: Socket not connected');
      if (callback) callback(new Error('Socket not connected'));
      return false;
    }

    try {
      console.log(`📤 Emitting event: ${event}`, data);
      if (callback) {
        currentSocket.emit(event, data, callback);
      } else {
        currentSocket.emit(event, data);
      }
      return true;
    } catch (error) {
      console.error(`❌ Error emitting event ${event}:`, error);
      if (callback) callback(error);
      return false;
    }
  }, []);

  // Enhanced event listener management (stable callback)
  const on = useCallback((event, callback) => {
    const currentSocket = socketRef.current;
    if (!currentSocket) {
      console.error('❌ Cannot add listener: Socket not initialized');
      return () => {};
    }

    console.log(`📥 Adding listener for event: ${event}`);
    currentSocket.on(event, callback);

    // Return cleanup function
    return () => {
      if (socketRef.current) {
        console.log(`📤 Removing listener for event: ${event}`);
        socketRef.current.off(event, callback);
      }
    };
  }, []);

  // Remove specific event listener (stable callback)
  const off = useCallback((event, callback) => {
    const currentSocket = socketRef.current;
    if (!currentSocket) {
      console.error('❌ Cannot remove listener: Socket not initialized');
      return;
    }

    console.log(`📤 Removing listener for event: ${event}`);
    currentSocket.off(event, callback);
  }, []);

  // Join specific room/channel (stable callback)
  const joinRoom = useCallback((roomId) => {
    if (joinedRoomsRef.current && roomId) {
      joinedRoomsRef.current.add(roomId);
    }
    const currentSocket = socketRef.current;
    if (!currentSocket || !isConnectedRef.current) {
      console.warn(`⏳ [Socket] Room join queued for reconnection: ${roomId}`);
      return false;
    }

    try {
      console.log(`🚪 Joining room: ${roomId}`);
      currentSocket.emit('join-room', roomId);
      return true;
    } catch (error) {
      console.error(`❌ Error joining room ${roomId}:`, error);
      return false;
    }
  }, []);

  // Leave specific room/channel (stable callback)
  const leaveRoom = useCallback((roomId) => {
    if (joinedRoomsRef.current && roomId) {
      joinedRoomsRef.current.delete(roomId);
    }
    const currentSocket = socketRef.current;
    if (!currentSocket || !isConnectedRef.current) {
      return false;
    }

    try {
      console.log(`🚪 Leaving room: ${roomId}`);
      currentSocket.emit('leave-room', roomId);
      return true;
    } catch (error) {
      console.error(`❌ Error leaving room ${roomId}:`, error);
      return false;
    }
  }, []);

  // Clear all tracked rooms (stable callback)
  const clearRooms = useCallback(() => {
    if (joinedRoomsRef.current) {
      joinedRoomsRef.current.clear();
    }
  }, []);

  // Get currently joined room identifiers (stable callback)
  const getJoinedRooms = useCallback(() => {
    return joinedRoomsRef.current ? Array.from(joinedRoomsRef.current) : [];
  }, []);

  // Manual reconnection (stable callback)
  const reconnect = useCallback(() => {
    const currentSocket = socketRef.current;
    if (!currentSocket) {
      console.error('❌ Cannot reconnect: Socket not initialized');
      return false;
    }

    try {
      console.log('🔄 Manual reconnection attempt');
      const latest = apiService.getToken();
      if (latest) currentSocket.auth = { token: latest };
      currentSocket.connect();
      return true;
    } catch (error) {
      console.error('❌ Manual reconnection failed:', error);
      return false;
    }
  }, []);

  const registerDeviceBinding = useCallback((key, event, payload) => {
    if (!key || !event) return;
    deviceBindingsRef.current.set(String(key), { event, payload });
    const currentSocket = socketRef.current;
    if (currentSocket && currentSocket.connected) {
      try {
        currentSocket.emit(event, payload);
      } catch (_) {
        /* ignore */
      }
    }
  }, []);

  const unregisterDeviceBinding = useCallback((key) => {
    if (!key) return;
    deviceBindingsRef.current.delete(String(key));
  }, []);

  /**
   * Bounded reconnect with exponential backoff.
   * Renews auth, restores join-room + device bindings when transport is up.
   */
  const ensureConnected = useCallback(async ({ reason = 'manual', maxAttempts = 5 } = {}) => {
    if (ensureConnectedPromiseRef.current) {
      return ensureConnectedPromiseRef.current;
    }

    ensureConnectedPromiseRef.current = (async () => {
      const currentSocket = socketRef.current;
      if (!currentSocket) return false;

      if (currentSocket.connected) {
        restoreDeviceBindings(currentSocket);
        return true;
      }

      setConnectionStatus('reconnecting');
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('qms:connection-status', {
          detail: {
            status: 'reconnecting',
            reason,
            networkOnline: typeof navigator !== 'undefined' ? navigator.onLine : true
          }
        }));
      }

      if (apiService.getRefreshToken && apiService.getRefreshToken()) {
        try {
          await apiService.attemptTokenRefresh();
        } catch (_) {
          /* continue trying socket */
        }
      }

      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        if (currentSocket.connected) {
          restoreDeviceBindings(currentSocket);
          setConnectionStatus('connected');
          setIsConnected(true);
          if (typeof window !== 'undefined') {
            window.dispatchEvent(new CustomEvent('qms:connection-status', { detail: { status: 'connected' } }));
          }
          return true;
        }

        const latest = apiService.getToken();
        if (latest) currentSocket.auth = { token: latest };

        try {
          currentSocket.connect();
        } catch (_) {
          /* ignore */
        }

        const waitMs = Math.min(8000, 500 * (2 ** attempt));
        await new Promise((resolve) => setTimeout(resolve, waitMs));
      }

      const ok = Boolean(currentSocket.connected);
      if (ok) {
        restoreDeviceBindings(currentSocket);
        setConnectionStatus('connected');
        setIsConnected(true);
        if (typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent('qms:connection-status', { detail: { status: 'connected' } }));
        }
      } else {
        const networkOnline = typeof navigator !== 'undefined' ? navigator.onLine : true;
        setConnectionStatus(networkOnline ? 'reconnecting' : 'disconnected');
        if (typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent('qms:connection-status', {
            detail: {
              status: networkOnline ? 'reconnecting' : 'disconnected',
              reason: 'ensureConnected-exhausted',
              networkOnline
            }
          }));
        }
      }
      return ok;
    })();

    try {
      return await ensureConnectedPromiseRef.current;
    } finally {
      ensureConnectedPromiseRef.current = null;
    }
  }, [restoreDeviceBindings]);

  // Get connection status details (stable callback)
  const getConnectionDetails = useCallback(() => {
    const currentSocket = socketRef.current;
    if (!currentSocket) {
      return {
        status: 'not_initialized',
        connected: false,
        id: null,
        reconnectAttempts: reconnectAttemptsRef.current
      };
    }

    return {
      status: connectionStatusRef.current,
      connected: isConnectedRef.current,
      id: currentSocket.id,
      reconnectAttempts: reconnectAttemptsRef.current,
      transport: currentSocket.io?.engine?.transport?.name
    };
  }, []);

  const value = useMemo(() => ({
    // Core socket instance
    socket,
    
    // Connection status
    connected: isConnected,
    isConnected,
    connectionStatus,
    reconnectAttempts,
    
    // Enhanced methods
    emit,
    on,
    off,
    
    // Room management
    joinRoom,
    leaveRoom,
    clearRooms,
    getJoinedRooms,
    registerDeviceBinding,
    unregisterDeviceBinding,
    
    // Connection management
    reconnect,
    ensureConnected,
    getConnectionDetails,
    
    // Utility functions
    isInitialized: !!socket,
    isCloudOnline,
    
    // Quick status checkers
    isConnecting: connectionStatus === 'reconnecting',
    hasError: connectionStatus === 'error' || connectionStatus === 'failed',
    
    // Socket ID
    socketId: socket?.id
  }), [
    socket,
    isConnected,
    connectionStatus,
    reconnectAttempts,
    isCloudOnline,
    emit,
    on,
    off,
    joinRoom,
    leaveRoom,
    clearRooms,
    getJoinedRooms,
    registerDeviceBinding,
    unregisterDeviceBinding,
    reconnect,
    ensureConnected,
    getConnectionDetails
  ]);

  return (
    <SocketContext.Provider value={value}>
      {children}
    </SocketContext.Provider>
  );
};

// Higher Order Component for socket connection status
export const withSocketStatus = (Component) => {
  return (props) => {
    const { isConnected, connectionStatus } = useSocket();
    
    return (
      <Component 
        {...props} 
        socketConnected={isConnected}
        socketStatus={connectionStatus}
      />
    );
  };
};

// Custom hook for specific event listening
export const useSocketEvent = (event, callback, dependencies = []) => {
  const { on, off } = useSocket();

  useEffect(() => {
    const cleanup = on(event, callback);
    return cleanup;
  }, [event, callback, on, ...dependencies]);
};

// Custom hook for joining rooms
export const useSocketRoom = (roomId) => {
  const { joinRoom, leaveRoom, isConnected } = useSocket();

  useEffect(() => {
    if (roomId && isConnected) {
      joinRoom(roomId);
      
      return () => {
        leaveRoom(roomId);
      };
    }
  }, [roomId, isConnected, joinRoom, leaveRoom]);
};

// Custom hook for connection status
export const useSocketConnection = () => {
  const { isConnected, connectionStatus, reconnectAttempts, reconnect, isCloudOnline } = useSocket();
  
  return {
    isConnected,
    status: connectionStatus,
    reconnectAttempts,
    reconnect,
    isCloudOnline,
    isOnline: isConnected && connectionStatus === 'connected',
    isOffline: !isConnected || connectionStatus === 'disconnected',
    isError: connectionStatus === 'error' || connectionStatus === 'failed',
    isReconnecting: connectionStatus === 'reconnecting'
  };
};