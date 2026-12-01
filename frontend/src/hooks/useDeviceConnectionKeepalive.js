import { useEffect, useRef } from 'react';
import { useSocket } from '../context/SocketContext';
import { apiService } from '../services/apiService';

/**
 * Keep dispenser/display kiosks alive across idle, background, sleep/wake, and network recovery.
 * - Registers device join bindings for SocketContext reconnect restore
 * - Heartbeats on a raw socket (bypasses connected-gate)
 * - On visibility/pageshow/online: renew auth, force reconnect with bounded backoff, rejoin, restore
 * - Optional screen wake lock (best-effort; fails silently on unsupported hosts)
 */
export function useDeviceConnectionKeepalive({
  bindingKey,
  joinEvent,
  joinPayload,
  heartbeatEvent,
  heartbeatPayload,
  onRestored,
  enableWakeLock = true,
  heartbeatMs = 10000,
} = {}) {
  const {
    socket: ioSocket,
    registerDeviceBinding,
    unregisterDeviceBinding,
    ensureConnected,
    connectionStatus,
    isConnected,
  } = useSocket();

  const onRestoredRef = useRef(onRestored);
  onRestoredRef.current = onRestored;
  const wakeLockRef = useRef(null);
  const heartbeatTimerRef = useRef(null);
  const recoveringRef = useRef(false);

  useEffect(() => {
    if (!bindingKey || !joinEvent) return undefined;
    registerDeviceBinding(bindingKey, joinEvent, joinPayload);
    return () => unregisterDeviceBinding(bindingKey);
  }, [bindingKey, joinEvent, joinPayload, registerDeviceBinding, unregisterDeviceBinding]);

  useEffect(() => {
    const raw = ioSocket;
    if (!raw || !bindingKey || !heartbeatEvent) return undefined;

    const beat = () => {
      if (raw.connected) {
        try {
          raw.emit(heartbeatEvent, heartbeatPayload !== undefined ? heartbeatPayload : joinPayload);
        } catch (_) {
          /* ignore */
        }
      }
    };

    beat();
    heartbeatTimerRef.current = setInterval(beat, heartbeatMs);
    return () => {
      if (heartbeatTimerRef.current) {
        clearInterval(heartbeatTimerRef.current);
        heartbeatTimerRef.current = null;
      }
    };
  }, [ioSocket, bindingKey, heartbeatEvent, heartbeatPayload, joinPayload, heartbeatMs]);

  useEffect(() => {
    if (!bindingKey || !joinEvent) return undefined;

    let cancelled = false;
    const raw = ioSocket;

    const requestWakeLock = async () => {
      if (!enableWakeLock || typeof navigator === 'undefined') return;
      if (!('wakeLock' in navigator) || !navigator.wakeLock?.request) return;
      try {
        if (wakeLockRef.current) {
          try {
            await wakeLockRef.current.release();
          } catch (_) {
            /* ignore */
          }
          wakeLockRef.current = null;
        }
        wakeLockRef.current = await navigator.wakeLock.request('screen');
        if (wakeLockRef.current && typeof wakeLockRef.current.addEventListener === 'function') {
          wakeLockRef.current.addEventListener('release', () => {
            wakeLockRef.current = null;
          });
        }
      } catch (_) {
        /* unsupported / permission denied */
      }
    };

    const recover = async (reason) => {
      if (cancelled || recoveringRef.current) return;
      recoveringRef.current = true;
      try {
        console.log(`🔁 [KioskKeepalive] recover (${reason})`);
        if (apiService.getRefreshToken && apiService.getRefreshToken()) {
          try {
            await apiService.attemptTokenRefresh();
          } catch (_) {
            /* transient — ensureConnected retries */
          }
        }
        const ok = await ensureConnected({ reason, maxAttempts: 5 });
        if (ok && typeof onRestoredRef.current === 'function') {
          try {
            await onRestoredRef.current({ reason });
          } catch (err) {
            console.warn('[KioskKeepalive] onRestored error:', err?.message || err);
          }
        }
        await requestWakeLock();
      } finally {
        recoveringRef.current = false;
      }
    };

    const onVisibility = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
        recover('visibility');
      }
    };
    const onPageShow = (event) => {
      if (event?.persisted || (typeof document !== 'undefined' && document.visibilityState === 'visible')) {
        recover('pageshow');
      }
    };
    const onOnline = () => recover('online');
    const onFocus = () => recover('focus');
    const onSocketConnect = () => recover('socket_connect');

    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibility);
    }
    if (typeof window !== 'undefined') {
      window.addEventListener('pageshow', onPageShow);
      window.addEventListener('online', onOnline);
      window.addEventListener('focus', onFocus);
    }
    if (raw && typeof raw.on === 'function') {
      raw.on('connect', onSocketConnect);
    }

    requestWakeLock();

    if (raw?.connected) {
      try {
        raw.emit(joinEvent, joinPayload);
      } catch (_) {
        /* ignore */
      }
      // Do not call onRestored on cold mount when already connected — avoids
      // replaying held taps / announcement refresh storms. Resume paths call recover().
    } else {
      recover('mount');
    }

    return () => {
      cancelled = true;
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibility);
      }
      if (typeof window !== 'undefined') {
        window.removeEventListener('pageshow', onPageShow);
        window.removeEventListener('online', onOnline);
        window.removeEventListener('focus', onFocus);
      }
      if (raw && typeof raw.off === 'function') {
        raw.off('connect', onSocketConnect);
      }
      if (wakeLockRef.current && typeof wakeLockRef.current.release === 'function') {
        wakeLockRef.current.release().catch(() => {});
        wakeLockRef.current = null;
      }
    };
  }, [ioSocket, bindingKey, joinEvent, joinPayload, ensureConnected, enableWakeLock]);

  return { connectionStatus, isConnected };
}

export default useDeviceConnectionKeepalive;
