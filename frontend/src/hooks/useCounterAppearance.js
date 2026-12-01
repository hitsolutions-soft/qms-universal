import { useCallback, useEffect, useMemo, useState } from 'react';
import { useAuth } from '../context/AuthContext';
import { appearanceService } from '../services/appearanceService';
import {
  normalizeAppearance,
  readCachedCounterAppearance,
  resolveAppearance,
  writeCachedCounterAppearance
} from '../utils/appearanceStorage';

function getSystemDark() {
  return Boolean(
    typeof window !== 'undefined' &&
      window.matchMedia &&
      window.matchMedia('(prefers-color-scheme: dark)').matches
  );
}

/**
 * Per-user + per-counter appearance for Queue Control.
 * Scoped to the counter console root — never writes admin document theme.
 */
export function useCounterAppearance(counterId) {
  const { user } = useAuth();
  const userId = user?.id || user?._id || null;

  const [mode, setMode] = useState('light');
  const [systemDark, setSystemDark] = useState(getSystemDark);
  const [persistState, setPersistState] = useState('idle');
  const [persistError, setPersistError] = useState(null);
  const [isPreview, setIsPreview] = useState(false);

  useEffect(() => {
    if (!userId || !counterId) {
      setMode('light');
      return;
    }
    setMode(readCachedCounterAppearance(userId, counterId) || 'light');
  }, [userId, counterId]);

  useEffect(() => {
    if (!userId || !counterId) return undefined;
    let cancelled = false;
    (async () => {
      try {
        const res = await appearanceService.getPreferences(counterId);
        if (cancelled) return;
        const next = normalizeAppearance(
          res?.preferences?.counterAppearance ||
            res?.preferences?.counters?.[String(counterId)] ||
            'light'
        );
        setMode(next);
        writeCachedCounterAppearance(userId, counterId, next);
        setIsPreview(false);
        setPersistState('saved');
      } catch (e) {
        if (!cancelled) {
          setPersistState('error');
          setPersistError(e.message || 'Could not load counter appearance');
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [userId, counterId]);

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

  const resolved = useMemo(() => resolveAppearance(mode, systemDark), [mode, systemDark]);

  const setAppearance = useCallback(
    async (nextMode) => {
      const next = normalizeAppearance(nextMode);
      setMode(next);
      setIsPreview(true);
      setPersistState('saving');
      setPersistError(null);
      if (userId && counterId) writeCachedCounterAppearance(userId, counterId, next);

      if (!counterId) {
        setPersistState('error');
        setPersistError('Select a counter before saving appearance');
        return false;
      }

      try {
        await appearanceService.setCounterAppearance(counterId, next);
        setIsPreview(false);
        setPersistState('saved');
        return true;
      } catch (e) {
        setPersistState('error');
        setPersistError(e.message || 'Failed to save appearance');
        return false;
      }
    },
    [userId, counterId]
  );

  return {
    appearanceMode: mode,
    resolvedAppearance: resolved,
    systemDark,
    setAppearance,
    persistState,
    persistError,
    isPreview
  };
}
