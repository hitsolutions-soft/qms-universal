import React, { useState, useEffect, useRef } from 'react';
import { ShieldCheck, Lock, Eye, EyeOff, X, AlertCircle, Loader2 } from 'lucide-react';
import '../styles/AdminReauthModal.css';

/**
 * Administrator Re-Authentication Modal
 * Enforces administrator password verification before revealing sensitive credentials.
 * Complies with strict security policy: never logs or exposes secrets.
 */
const AdminReauthModal = ({
  isOpen,
  onClose,
  onConfirm,
  title = 'Administrator Verification Required',
  subtitle = 'Security Verification',
  description = 'Please enter your administrator account password to securely reveal the stored credential envelope.',
  isLoading = false,
  error = null
}) => {
  const [adminPassword, setAdminPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [localError, setLocalError] = useState(null);
  const inputRef = useRef(null);

  useEffect(() => {
    if (isOpen) {
      setAdminPassword('');
      setShowPassword(false);
      setLocalError(null);
      const timer = setTimeout(() => {
        if (inputRef.current) inputRef.current.focus();
      }, 60);
      return () => clearTimeout(timer);
    }
  }, [isOpen]);

  useEffect(() => {
    if (error) {
      setLocalError(error);
    }
  }, [error]);

  if (!isOpen) return null;

  const handleSubmit = (e) => {
    if (e && e.preventDefault) e.preventDefault();
    const trimmed = String(adminPassword || '').trim();
    if (!trimmed) {
      setLocalError('Administrator password is required.');
      return;
    }
    setLocalError(null);
    onConfirm(trimmed);
  };

  const handleKeyDown = (e) => {
    if (e.key === 'Escape' && !isLoading) {
      onClose();
    }
  };

  return (
    <div
      className="admin-reauth-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="admin-reauth-modal-title"
      onKeyDown={handleKeyDown}
      onClick={(e) => {
        if (e.target === e.currentTarget && !isLoading) onClose();
      }}
    >
      <div className="admin-reauth-sheet" onClick={(e) => e.stopPropagation()}>
        {/* Header */}
        <div className="admin-reauth-head">
          <div className="admin-reauth-title-group">
            <div className="admin-reauth-icon-badge">
              <ShieldCheck size={20} className="shield-icon" />
            </div>
            <div>
              <h3 id="admin-reauth-modal-title">{title}</h3>
              <span className="admin-reauth-subtitle">{subtitle}</span>
            </div>
          </div>
          <button
            type="button"
            className="admin-reauth-close-btn"
            onClick={onClose}
            disabled={isLoading}
            title="Cancel"
            aria-label="Cancel verification"
          >
            <X size={18} />
          </button>
        </div>

        {/* Form Body */}
        <form onSubmit={handleSubmit} className="admin-reauth-body">
          <p className="admin-reauth-desc">{description}</p>

          {(localError || error) && (
            <div className="admin-reauth-error-banner" role="alert">
              <AlertCircle size={16} className="error-icon" />
              <span>{localError || error}</span>
            </div>
          )}

          <div className="admin-reauth-field-box">
            <label htmlFor="admin-reauth-password-input" className="admin-reauth-label">
              <Lock size={14} className="field-icon" />
              <span>Administrator Password</span>
            </label>
            <div className="admin-reauth-input-wrapper">
              <input
                id="admin-reauth-password-input"
                ref={inputRef}
                type={showPassword ? 'text' : 'password'}
                className="admin-reauth-input"
                placeholder="Enter your administrator password"
                value={adminPassword}
                onChange={(e) => {
                  setAdminPassword(e.target.value);
                  if (localError) setLocalError(null);
                }}
                disabled={isLoading}
                autoComplete="current-password"
                required
              />
              <button
                type="button"
                className="admin-reauth-eye-btn"
                onClick={() => setShowPassword(!showPassword)}
                title={showPassword ? 'Hide password' : 'Show password'}
                aria-label={showPassword ? 'Hide password' : 'Show password'}
                tabIndex={-1}
              >
                {showPassword ? <EyeOff size={16} /> : <Eye size={16} />}
              </button>
            </div>
          </div>

          <div className="admin-reauth-actions">
            <button
              type="button"
              className="admin-reauth-btn-cancel"
              onClick={onClose}
              disabled={isLoading}
            >
              Cancel
            </button>
            <button
              type="submit"
              className="admin-reauth-btn-confirm"
              disabled={isLoading || !adminPassword.trim()}
            >
              {isLoading ? (
                <>
                  <Loader2 size={16} className="spinner-icon" />
                  <span>Verifying...</span>
                </>
              ) : (
                <span>Verify & Reveal</span>
              )}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};

export default AdminReauthModal;
