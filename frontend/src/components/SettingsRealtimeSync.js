import { useEffect } from 'react';
import { useSocket } from '../context/SocketContext';
import { useSettings } from '../context/SettingsContext';

/**
 * Bridges socket `settings-updated` into SettingsContext so logo/name
 * (and other branding fields) propagate to all connected screens live.
 */
const SettingsRealtimeSync = () => {
  const { on, off } = useSocket();
  const { applyRemoteSettings } = useSettings();

  useEffect(() => {
    if (typeof on !== 'function' || typeof off !== 'function') return undefined;
    if (typeof applyRemoteSettings !== 'function') return undefined;

    const handleSettingsUpdated = (payload) => {
      applyRemoteSettings(payload);
    };

    on('settings-updated', handleSettingsUpdated);
    return () => off('settings-updated', handleSettingsUpdated);
  }, [on, off, applyRemoteSettings]);

  return null;
};

export default SettingsRealtimeSync;
