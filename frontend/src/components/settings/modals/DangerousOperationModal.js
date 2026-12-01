import React, { useEffect, useRef, useState } from 'react';
import { AlertTriangle, ShieldAlert, X, Lock } from 'lucide-react';

/**
 * Typed-phrase confirmation for destructive admin maintenance actions.
 * Preserves Reset System safeguards: phrase match, risk acknowledge,
 * optional backup acknowledge for critical ops, and a short countdown.
 */
const DangerousOperationModal = ({
  operation,
  onClose,
  onConfirm,
  saving = false
}) => {
  const [confirmInputText, setConfirmInputText] = useState('');
  const [acknowledgedRisk, setAcknowledgedRisk] = useState(false);
  const [acknowledgedBackup, setAcknowledgedBackup] = useState(false);
  const [countdown, setCountdown] = useState(3);
  const countdownTimerRef = useRef(null);
  const inputRef = useRef(null);

  useEffect(() => {
    setConfirmInputText('');
    setAcknowledgedRisk(false);
    setAcknowledgedBackup(false);
    setCountdown(3);

    if (countdownTimerRef.current) clearInterval(countdownTimerRef.current);
    countdownTimerRef.current = setInterval(() => {
      setCountdown((prev) => {
        if (prev <= 1) {
          clearInterval(countdownTimerRef.current);
          return 0;
        }
        return prev - 1;
      });
    }, 1000);

    const focusTimer = setTimeout(() => inputRef.current?.focus(), 50);

    return () => {
      if (countdownTimerRef.current) clearInterval(countdownTimerRef.current);
      clearTimeout(focusTimer);
    };
  }, [operation?.id]);

  useEffect(() => {
    const handleKeyDown = (e) => {
      if (e.key === 'Escape' && !saving) onClose();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [onClose, saving]);

  if (!operation) return null;

  const isCritical = operation.severity === 'critical';
  const phraseMatch = confirmInputText.trim() === operation.confirmationPhrase;
  const canConfirm =
    phraseMatch &&
    acknowledgedRisk &&
    (!isCritical || acknowledgedBackup) &&
    countdown === 0 &&
    !saving;

  const Icon = operation.icon || ShieldAlert;

  return (
    <div
      className="settings-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="danger-op-modal-title"
      onClick={(e) => {
        if (e.target === e.currentTarget && !saving) onClose();
      }}
    >
      <div className={`settings-danger-modal-box ${isCritical ? 'critical-op' : ''}`}>
        <div className="settings-modal-header">
          <div className="modal-danger-title">
            <div className={`modal-danger-icon ${isCritical ? 'critical' : ''}`}>
              <AlertTriangle size={20} aria-hidden="true" />
            </div>
            <div>
              <h3 id="danger-op-modal-title">{operation.title}</h3>
              <p>{operation.severityLabel || 'Authorized administrator action'}</p>
            </div>
          </div>
          <button
            type="button"
            className="modal-close-icon-btn"
            onClick={onClose}
            aria-label="Close confirmation dialog"
            disabled={saving}
          >
            <X size={18} />
          </button>
        </div>

        <div className="settings-modal-body">
          <p className="danger-op-desc">{operation.description}</p>

          {Array.isArray(operation.destroys) && operation.destroys.length > 0 && (
            <div className="danger-bullets-box" role="list" aria-label="Data that will be affected">
              {operation.destroys.map((item) => (
                <div className="danger-bullet-row" role="listitem" key={item}>
                  <Icon size={15} aria-hidden="true" />
                  <span>{item}</span>
                </div>
              ))}
            </div>
          )}

          {Array.isArray(operation.preserves) && operation.preserves.length > 0 && (
            <div className="danger-preserves-box" aria-label="Data that will be preserved">
              <strong>Preserved:</strong> {operation.preserves.join(' · ')}
            </div>
          )}

          <div className="danger-type-confirm-box">
            <label htmlFor="danger-op-confirm-input" className="danger-type-label">
              Type <strong className="danger-phrase">{operation.confirmationPhrase}</strong> to confirm:
            </label>
            <input
              id="danger-op-confirm-input"
              ref={inputRef}
              type="text"
              value={confirmInputText}
              onChange={(e) => setConfirmInputText(e.target.value)}
              placeholder={operation.confirmationPhrase}
              className={`danger-input-confirm ${phraseMatch ? 'valid' : ''}`}
              disabled={saving}
              autoComplete="off"
              spellCheck={false}
              aria-invalid={!phraseMatch && confirmInputText.length > 0}
            />
          </div>

          <label className="danger-ack-row">
            <input
              type="checkbox"
              checked={acknowledgedRisk}
              onChange={(e) => setAcknowledgedRisk(e.target.checked)}
              disabled={saving}
            />
            <span>I understand this action cannot be undone and may affect live organization queues.</span>
          </label>

          {isCritical && (
            <label className="danger-ack-row">
              <input
                type="checkbox"
                checked={acknowledgedBackup}
                onChange={(e) => setAcknowledgedBackup(e.target.checked)}
                disabled={saving}
              />
              <span>I confirm a verified database backup exists (or I accept total data loss).</span>
            </label>
          )}
        </div>

        <div className="settings-modal-footer">
          <button
            type="button"
            className="btn-secondary-action"
            onClick={onClose}
            disabled={saving}
          >
            Cancel
          </button>
          <button
            type="button"
            className="btn-danger-action"
            onClick={() => canConfirm && onConfirm(operation)}
            disabled={!canConfirm}
            id="btn-confirm-execute-reset"
            aria-describedby={countdown > 0 ? 'danger-op-countdown' : undefined}
          >
            {saving ? (
              <>
                <div className="settings-skeleton-spinner" style={{ width: 14, height: 14, borderWidth: 2 }} />
                Executing...
              </>
            ) : countdown > 0 ? (
              <>
                <Lock size={15} aria-hidden="true" />
                <span id="danger-op-countdown">Wait {countdown}s…</span>
              </>
            ) : (
              <>
                <AlertTriangle size={15} aria-hidden="true" />
                {operation.btnLabel || 'Confirm'}
              </>
            )}
          </button>
        </div>
      </div>
    </div>
  );
};

export default DangerousOperationModal;
