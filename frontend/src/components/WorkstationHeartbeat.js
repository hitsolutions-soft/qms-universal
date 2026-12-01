import { useEffect, useRef } from 'react';
import { useSettings } from '../context/SettingsContext';
import { workstationService } from '../services/workstationService';

const HEARTBEAT_MS = 30 * 1000;
const WORKSTATION_ROLES = new Set(['counter', 'dispenser', 'reception', 'waiting', 'department', 'client']);

/**
 * Sends authenticated heartbeats for approved workstation installs.
 * No-op on Main Server or when no device token has been issued yet.
 */
export default function WorkstationHeartbeat() {
  const { deviceRole, installationMode, deviceId, deviceToken } = useSettings();
  const timerRef = useRef(null);

  useEffect(() => {
    const role = String(deviceRole || '').toLowerCase();
    const mode = String(installationMode || '').toLowerCase();
    const isWorkstation = mode === 'client' || WORKSTATION_ROLES.has(role);
    if (!isWorkstation || role === 'server' || !deviceId || !deviceToken) {
      return undefined;
    }

    let cancelled = false;

    const pulse = async () => {
      if (cancelled) return;
      try {
        let hostname = '';
        let ipAddress = '';
        try {
          if (window.electronAPI?.getNetworkInterfaces) {
            const net = await window.electronAPI.getNetworkInterfaces();
            hostname = net?.hostname || '';
            const primary = (net?.interfaces || []).find((i) => i && i.address && !i.isVirtualOrVpn);
            ipAddress = primary?.address || '';
          }
        } catch (_) {}

        await workstationService.heartbeat({
          deviceId,
          deviceToken,
          hostname,
          ipAddress,
          softwareVersion: '2.0.0'
        });
      } catch (err) {
        if (process.env.NODE_ENV === 'development') {
          console.warn('Workstation heartbeat failed:', err?.message || err);
        }
      }
    };

    pulse();
    timerRef.current = setInterval(pulse, HEARTBEAT_MS);
    return () => {
      cancelled = true;
      if (timerRef.current) clearInterval(timerRef.current);
    };
  }, [deviceRole, installationMode, deviceId, deviceToken]);

  return null;
}
