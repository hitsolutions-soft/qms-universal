import React, { useState } from 'react';
import { apiService } from '../services/apiService';
import { KeyRound, User, Lock, Eye, EyeOff, X, RefreshCw, AlertCircle, CheckCircle2 } from 'lucide-react';

/**
 * "Forgot username or password?" — recover access with the HitzQMS developer key.
 * Step 1: enter the developer key -> the server lists the account usernames.
 * Step 2: pick an account and set a new password (also unlocks and re-enables it).
 * Works only on the QMS server PC itself (the server refuses other machines).
 */
const AccountRecoveryDialog = ({ onClose, onRecovered }) => {
  const [developerKey, setDeveloperKey] = useState('');
  const [accounts, setAccounts] = useState(null);
  const [selected, setSelected] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState('');

  const loadAccounts = async (e) => {
    e.preventDefault();
    setError('');
    setBusy(true);
    try {
      const res = await apiService.post('/auth/recovery/accounts', { developerKey });
      const list = Array.isArray(res && res.accounts) ? res.accounts : [];
      setAccounts(list);
      const firstAdmin = list.find((a) => a.role === 'admin') || list[0];
      setSelected(firstAdmin ? firstAdmin.username : '');
    } catch (err) {
      setError(err.message || 'Could not verify the developer key.');
    } finally {
      setBusy(false);
    }
  };

  const resetPassword = async (e) => {
    e.preventDefault();
    setError('');
    if (newPassword.trim().length < 6) {
      setError('The new password must be at least 6 characters.');
      return;
    }
    if (newPassword !== confirmPassword) {
      setError('The two passwords do not match.');
      return;
    }
    setBusy(true);
    try {
      await apiService.post('/auth/recovery/reset-password', { developerKey, username: selected, newPassword });
      setDone(`Password changed for "${selected}". You can sign in now.`);
      if (typeof onRecovered === 'function') onRecovered(selected);
    } catch (err) {
      setError(err.message || 'Could not change the password.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="recovery-overlay" role="dialog" aria-modal="true" aria-labelledby="recovery-title">
      <div className="recovery-dialog">
        <div className="recovery-header">
          <h3 id="recovery-title"><KeyRound size={18} /> Forgot username or password</h3>
          <button type="button" className="recovery-close" onClick={onClose} aria-label="Close"><X size={18} /></button>
        </div>

        {error && (
          <div className="login-error-message-theme">
            <AlertCircle size={16} />
            <span>{error}</span>
          </div>
        )}

        {done ? (
          <div className="recovery-success">
            <CheckCircle2 size={18} />
            <span>{done}</span>
            <button type="button" className="login-submit-btn-theme" onClick={onClose}>Back to sign in</button>
          </div>
        ) : accounts === null ? (
          <form onSubmit={loadAccounts} className="login-form-theme">
            <p className="recovery-hint">Enter the developer key to see the account usernames and set a new password. This works only on the QMS server PC.</p>
            <div className="login-form-group-theme">
              <label className="login-field-label">Developer key</label>
              <div className="login-input-container-theme">
                <KeyRound size={16} className="login-input-icon-theme" />
                <input
                  type="password"
                  value={developerKey}
                  onChange={(e) => setDeveloperKey(e.target.value)}
                  placeholder="Enter the developer key"
                  autoFocus
                  autoComplete="off"
                  className="login-input-theme"
                  disabled={busy}
                />
              </div>
            </div>
            <button type="submit" className="login-submit-btn-theme" disabled={busy || !developerKey.trim()}>
              {busy ? <><RefreshCw size={16} className="login-spinner-theme" /><span>Checking...</span></> : <span>Continue</span>}
            </button>
          </form>
        ) : accounts.length === 0 ? (
          <p className="recovery-hint">There are no accounts on this server yet. Close this and restart the app to run the first-time setup, where you create the administrator account.</p>
        ) : (
          <form onSubmit={resetPassword} className="login-form-theme">
            <div className="login-form-group-theme">
              <label className="login-field-label">Account (username)</label>
              <div className="login-input-container-theme">
                <User size={16} className="login-input-icon-theme" />
                <select value={selected} onChange={(e) => setSelected(e.target.value)} className="login-input-theme recovery-select" disabled={busy}>
                  {accounts.map((a) => (
                    <option key={a.username} value={a.username}>
                      {a.username} ({a.role}{a.isActive ? '' : ', disabled'}{a.locked ? ', locked' : ''})
                    </option>
                  ))}
                </select>
              </div>
            </div>
            <div className="login-form-group-theme">
              <label className="login-field-label">New password</label>
              <div className="login-input-container-theme">
                <Lock size={16} className="login-input-icon-theme" />
                <input
                  type={showPassword ? 'text' : 'password'}
                  value={newPassword}
                  onChange={(e) => setNewPassword(e.target.value)}
                  placeholder="At least 6 characters"
                  autoComplete="new-password"
                  className="login-input-theme"
                  disabled={busy}
                />
                <button type="button" className="btn-toggle-password" onClick={() => setShowPassword(!showPassword)} title={showPassword ? 'Hide password' : 'Show password'}>
                  {showPassword ? <EyeOff size={16} /> : <Eye size={16} />}
                </button>
              </div>
            </div>
            <div className="login-form-group-theme">
              <label className="login-field-label">Confirm new password</label>
              <div className="login-input-container-theme">
                <Lock size={16} className="login-input-icon-theme" />
                <input
                  type={showPassword ? 'text' : 'password'}
                  value={confirmPassword}
                  onChange={(e) => setConfirmPassword(e.target.value)}
                  autoComplete="new-password"
                  className="login-input-theme"
                  disabled={busy}
                />
              </div>
            </div>
            <button type="submit" className="login-submit-btn-theme" disabled={busy || !selected || !newPassword}>
              {busy ? <><RefreshCw size={16} className="login-spinner-theme" /><span>Saving...</span></> : <span>Set new password</span>}
            </button>
          </form>
        )}
      </div>
    </div>
  );
};

export default AccountRecoveryDialog;
