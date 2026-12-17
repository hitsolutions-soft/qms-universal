import { useEffect, useRef } from 'react';
import { useLocation } from 'react-router-dom';
import { getApiUrl } from '../utils/getBaseUrl';

/**
 * Tells the QMS server which screen this window is showing, so Head Office can
 * report Dispenser activity separately from server connectivity.
 *
 * Pulses every 15 s while the window is open and sends a best-effort `closing`
 * beacon when it unloads. If the beacon is lost, the server expires the window
 * after 45 s without a pulse.
 */
const PULSE_MS = 15 * 1000;

function surfaceForPath(pathname) {
  const p = String(pathname || '').toLowerCase();
  // The dedicated dispenser kiosk window opens on its own login screen first.
  if (p.startsWith('/dispenser') || p.startsWith('/login/dispenser')) return 'dispenser';
  if (p.startsWith('/feedback-kiosk') || p.startsWith('/feedback-station')) return 'feedback_kiosk';
  if (p.startsWith('/counter')) return 'counter';
  if (p.startsWith('/admin')) return 'admin';
  if (p.startsWith('/login')) return 'login';
  if (
    p.startsWith('/waiting') || p.startsWith('/display') ||
    p.startsWith('/reception') || p.startsWith('/department')
  ) {
    return 'display';
  }
  return 'other';
}

function newClientId() {
  try {
    if (window.crypto && typeof window.crypto.randomUUID === 'function') {
      return window.crypto.randomUUID().replace(/-/g, '');
    }
  } catch (_) {}
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`;
}

function presenceUrl() {
  return `${getApiUrl()}/ui-presence`;
}

function sendPulse(payload) {
  try {
    return fetch(presenceUrl(), {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: JSON.stringify(payload),
      keepalive: true
    }).catch(() => {});
  } catch (_) {
    return Promise.resolve();
  }
}

function sendClosing(clientId) {
  const body = JSON.stringify({ clientId, closing: true });
  try {
    if (navigator.sendBeacon && navigator.sendBeacon(presenceUrl(), new Blob([body], { type: 'text/plain' }))) {
      return;
    }
  } catch (_) {}
  void sendPulse({ clientId, closing: true });
}

export default function UiPresencePulse() {
  const location = useLocation();
  const clientIdRef = useRef(null);
  const surfaceRef = useRef('other');

  if (!clientIdRef.current) clientIdRef.current = newClientId();
  surfaceRef.current = surfaceForPath(location.pathname);

  // Report immediately when the screen changes (e.g. dispenser opened or left).
  useEffect(() => {
    void sendPulse({ clientId: clientIdRef.current, surface: surfaceRef.current });
  }, [location.pathname]);

  useEffect(() => {
    const clientId = clientIdRef.current;
    const timer = setInterval(() => {
      void sendPulse({ clientId, surface: surfaceRef.current });
    }, PULSE_MS);
    const onHide = () => sendClosing(clientId);
    window.addEventListener('pagehide', onHide);
    window.addEventListener('beforeunload', onHide);
    return () => {
      clearInterval(timer);
      window.removeEventListener('pagehide', onHide);
      window.removeEventListener('beforeunload', onHide);
      sendClosing(clientId);
    };
  }, []);

  return null;
}
