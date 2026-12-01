import React, { useCallback, useEffect, useState } from 'react';
import { getApiUrl } from '../../../utils/getBaseUrl';
import authStorage from '../../../utils/authStorage';
import { apiService } from '../../../services/apiService';

/**
 * Admin Login Lockout policy controls.
 * Uses authenticated /api/auth/login-policy (same validation as standalone HTML page).
 */
export default function LoginLockoutSettings({ setMessage, addToast }) {
  const notify = useCallback((text, type = 'info') => {
    if (typeof addToast === 'function') addToast(text, type);
    else if (typeof setMessage === 'function') setMessage(text);
  }, [addToast, setMessage]);

  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [maxAttempts, setMaxAttempts] = useState(5);
  const [durationMode, setDurationMode] = useState('5');
  const [customMinutes, setCustomMinutes] = useState(5);
  const [standaloneUrl, setStandaloneUrl] = useState('');

  const authHeaders = () => {
    const token =
      (typeof apiService.getToken === 'function' && apiService.getToken()) ||
      (authStorage && typeof authStorage.getStoredToken === 'function' && authStorage.getStoredToken()) ||
      sessionStorage.getItem('accessToken') ||
      sessionStorage.getItem('token');
    return {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    };
  };

  const loadPolicy = useCallback(async () => {
    setLoading(true);
    try {
      const api = getApiUrl().replace(/\/$/, '');
      setStandaloneUrl(`${api}/auth/login-lockout-settings`);
      const res = await fetch(`${api}/auth/login-policy`, {
        method: 'GET',
        headers: authHeaders(),
        cache: 'no-store',
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.message || data.error || `Failed to load policy (HTTP ${res.status})`);
      }
      setMaxAttempts(Number(data.maxAttempts) || 5);
      const mins = Number(data.lockMinutes) || 5;
      if (mins === 5 || mins === 10) {
        setDurationMode(String(mins));
      } else {
        setDurationMode('custom');
        setCustomMinutes(mins);
      }
    } catch (err) {
      notify(err.message || 'Could not load login lockout policy', 'error');
    } finally {
      setLoading(false);
    }
  }, [notify]);

  useEffect(() => {
    loadPolicy();
  }, [loadPolicy]);

  const resolvedMinutes = durationMode === 'custom'
    ? Number(customMinutes)
    : Number(durationMode);

  const handleSave = async (e) => {
    e.preventDefault();
    setSaving(true);
    try {
      const api = getApiUrl().replace(/\/$/, '');
      const res = await fetch(`${api}/auth/login-policy`, {
        method: 'PUT',
        headers: authHeaders(),
        body: JSON.stringify({
          maxAttempts: Number(maxAttempts),
          lockMinutes: Number(resolvedMinutes),
        }),
        cache: 'no-store',
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.message || data.error || `Save failed (HTTP ${res.status})`);
      }
      notify(
        `Saved: ${data.maxAttempts} failed attempts → ${data.lockMinutes} minute lock. Existing lockouts keep their current expiry; new lockouts use this duration and unlock automatically.`,
        'success'
      );
      await loadPolicy();
    } catch (err) {
      notify(err.message || 'Could not save login lockout policy', 'error');
    } finally {
      setSaving(false);
    }
  };

  if (loading) {
    return (
      <div className="settings-panel" id="tab-panel-security">
        <p>Loading login lockout policy…</p>
      </div>
    );
  }

  return (
    <div className="settings-panel" id="tab-panel-security" role="tabpanel">
      <div className="settings-section-header">
        <h2>Login Lockout</h2>
        <p>
          After repeated wrong passwords, only that account is temporarily locked.
          Queues and other accounts keep working. Locks expire automatically.
        </p>
      </div>

      <form onSubmit={handleSave} className="settings-form-grid" style={{ maxWidth: 520 }}>
        <label htmlFor="lockout-attempts">
          Failed attempts before locking
          <select
            id="lockout-attempts"
            value={maxAttempts}
            onChange={(e) => setMaxAttempts(Number(e.target.value))}
          >
            {[3, 4, 5, 6, 7, 8, 9, 10].map((n) => (
              <option key={n} value={n}>{n}</option>
            ))}
          </select>
        </label>

        <label htmlFor="lockout-duration">
          Lock duration
          <select
            id="lockout-duration"
            value={durationMode}
            onChange={(e) => setDurationMode(e.target.value)}
          >
            <option value="5">5 minutes</option>
            <option value="10">10 minutes</option>
            <option value="custom">Custom duration</option>
          </select>
        </label>

        {durationMode === 'custom' && (
          <label htmlFor="lockout-custom-minutes">
            Custom minutes (1–1440)
            <input
              id="lockout-custom-minutes"
              type="number"
              min={1}
              max={1440}
              step={1}
              value={customMinutes}
              onChange={(e) => setCustomMinutes(Number(e.target.value))}
              required
            />
          </label>
        )}

        <p style={{ color: '#4f6075', fontSize: 14, lineHeight: 1.45 }}>
          Applies to future lockouts on password-login accounts. Existing lockouts keep their
          current expiry until they unlock. Only administrators can change this setting.
        </p>

        <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', alignItems: 'center' }}>
          <button type="submit" className="btn btn-primary" disabled={saving}>
            {saving ? 'Saving…' : 'Save lockout settings'}
          </button>
          <button type="button" className="btn btn-secondary" onClick={loadPolicy} disabled={saving}>
            Reload
          </button>
          {standaloneUrl && (
            <a
              href={standaloneUrl}
              target="_blank"
              rel="noopener noreferrer"
              style={{ fontSize: 14 }}
            >
              Open standalone lockout page
            </a>
          )}
        </div>
      </form>
    </div>
  );
}
