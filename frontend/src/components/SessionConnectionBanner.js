import React, { useEffect, useState } from 'react';
import { apiService } from '../services/apiService';

/**
 * Shown while a signed-in session is waiting for the server.
 * Does not replace the page, clear form state, or log the user out.
 */
export default function SessionConnectionBanner() {
  const [status, setStatus] = useState('connected');
  const [networkOnline, setNetworkOnline] = useState(
    typeof navigator === 'undefined' ? true : navigator.onLine
  );

  useEffect(() => {
    const onStatus = (event) => {
      const next = event?.detail?.status === 'reconnecting' || event?.detail?.status === 'failed'
        ? 'reconnecting'
        : event?.detail?.status === 'disconnected'
          ? 'disconnected'
          : 'connected';
      setStatus(next);
      if (typeof event?.detail?.networkOnline === 'boolean') {
        setNetworkOnline(event.detail.networkOnline);
      }
    };
    const onOffline = () => {
      setNetworkOnline(false);
      if (apiService.getRefreshToken()) setStatus('reconnecting');
    };
    const onOnline = () => {
      setNetworkOnline(true);
      if (apiService.getRefreshToken()) setStatus('reconnecting');
    };
    window.addEventListener('qms:connection-status', onStatus);
    window.addEventListener('offline', onOffline);
    window.addEventListener('online', onOnline);
    return () => {
      window.removeEventListener('qms:connection-status', onStatus);
      window.removeEventListener('offline', onOffline);
      window.removeEventListener('online', onOnline);
    };
  }, []);

  if ((status !== 'reconnecting' && status !== 'disconnected') || !apiService.getRefreshToken()) {
    return null;
  }

  return (
    <div className="qms-session-reconnect" role="status" aria-live="polite">
      {!networkOnline
        ? 'Network unavailable. Waiting for recovery — login and queue state are unchanged.'
        : 'Reconnecting. Your login, queue place, and unsaved work are unchanged.'}
    </div>
  );
}
