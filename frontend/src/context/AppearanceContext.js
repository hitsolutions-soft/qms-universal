import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState
} from 'react';
import { useAuth } from './AuthContext';
import { appearanceService } from '../services/appearanceService';
import {
  clearAllAppearanceCaches,
  normalizeAdminAppearance,
  readCachedAdminAppearance,
  resolveAppearance,
  writeCachedAdminAppearance
} from '../utils/appearanceStorage';

const AppearanceContext = createContext(null);

function getSystemDark() {
  return Boolean(
    typeof window !== 'undefined' &&
      window.matchMedia &&
      window.matchMedia('(prefers-color-scheme: dark)').matches
  );
}

export function AppearanceProvider({ children }) {
  const { user } = useAuth();
  const userId = user?.id || user?._id || null;

  const [adminMode, setAdminMode] = useState('light');
  const [systemDark, setSystemDark] = useState(getSystemDark);
  const [persistState, setPersistState] = useState('idle'); // idle | saving | saved | error
  const [persistError, setPersistError] = useState(null);
  const [isPreview, setIsPreview] = useState(false);

  // Hydrate from cache immediately when user is known (avoids wrong-theme flash)
  useEffect(() => {
    if (!userId) {
      setAdminMode('light');
      setIsPreview(false);
      setPersistState('idle');
      setPersistError(null);
      return;
    }
    const cached = readCachedAdminAppearance(userId);
    setAdminMode(cached || 'light');
  }, [userId]);

  // Load persisted preference from backend
  useEffect(() => {
    if (!userId) return;
    let cancelled = false;
    (async () => {
      try {
        const res = await appearanceService.getPreferences();
        if (cancelled) return;
        const mode = normalizeAdminAppearance(res?.preferences?.admin || 'light');
        setAdminMode(mode);
        writeCachedAdminAppearance(userId, mode);
        setIsPreview(false);
        setPersistState('saved');
      } catch (e) {
        // Keep cached / default; UI remains usable
        if (!cancelled) {
          setPersistState('error');
          setPersistError(e.message || 'Could not load appearance preference');
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [userId]);

  // System preference listener — only affects resolved theme when mode === system
  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return undefined;
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = (e) => setSystemDark(Boolean(e.matches));
    if (mq.addEventListener) mq.addEventListener('change', onChange);
    else if (mq.addListener) mq.addListener(onChange);
    setSystemDark(Boolean(mq.matches));
    return () => {
      if (mq.removeEventListener) mq.removeEventListener('change', onChange);
      else if (mq.removeListener) mq.removeListener(onChange);
    };
  }, []);

  const resolvedAdmin = useMemo(
    () => resolveAppearance(adminMode, systemDark),
    [adminMode, systemDark]
  );

  const setAdminAppearance = useCallback(
    async (nextMode) => {
      const mode = normalizeAdminAppearance(nextMode);
      setAdminMode(mode);
      setIsPreview(true);
      setPersistState('saving');
      setPersistError(null);
      if (userId) writeCachedAdminAppearance(userId, mode);

      try {
        await appearanceService.setAdminAppearance(mode);
        setIsPreview(false);
        setPersistState('saved');
        return true;
      } catch (e) {
        setPersistState('error');
        setPersistError(e.message || 'Failed to save appearance');
        // Keep local preview so UI stays usable
        return false;
      }
    },
    [userId]
  );

  const value = useMemo(
    () => ({
      scope: 'admin',
      appearanceMode: adminMode,
      resolvedAppearance: resolvedAdmin,
      systemDark,
      setAppearance: setAdminAppearance,
      persistState,
      persistError,
      isPreview,
      clearCaches: clearAllAppearanceCaches
    }),
    [
      adminMode,
      resolvedAdmin,
      systemDark,
      setAdminAppearance,
      persistState,
      persistError,
      isPreview
    ]
  );

  return (
    <AppearanceContext.Provider value={value}>
      {children}
    </AppearanceContext.Provider>
  );
}

export function useAppearance() {
  const ctx = useContext(AppearanceContext);
  if (!ctx) {
    return {
      scope: 'admin',
      appearanceMode: 'light',
      resolvedAppearance: 'light',
      systemDark: false,
      setAppearance: async () => false,
      persistState: 'idle',
      persistError: null,
      isPreview: false,
      clearCaches: clearAllAppearanceCaches
    };
  }
  return ctx;
}

export default AppearanceContext;
