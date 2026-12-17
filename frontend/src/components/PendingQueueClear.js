import React, { useState, useEffect } from 'react';
import { apiService } from '../services/apiService';
import { useSettings } from '../context/SettingsContext';
import { useTranslation } from '../utils/i18n';

export default function PendingQueueClear() {
  const { settings } = useSettings();
  const { t, dir } = useTranslation();
  const timeZone = settings?.timezone || 'Asia/Karachi';

  const [open, setOpen] = useState(false);
  const [mode, setMode] = useState('today');
  const [startDate, setStart] = useState('');
  const [endDate, setEnd] = useState('');
  const [preview, setPreview] = useState(null);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open) return undefined;
    const onKeyDown = (e) => {
      if (e.key === 'Escape' && !busy) {
        setOpen(false);
        setPreview(null);
        setMessage('');
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, busy]);

  const change = (fn, value) => {
    fn(value);
    setPreview(null);
    setMessage('');
  };

  async function run(clear = false) {
    setBusy(true);
    setMessage('');
    try {
      if (clear) {
        const result = await apiService.post('/pending-queue/clear', {
          previewId: preview.id,
          confirmation: 'CLEAR PENDING'
        });
        setMessage(
          `${result.cleared} tickets closed without service. History preserved. ${result.excludedSincePreview} no longer eligible.`
        );
        setPreview(null);
        window.dispatchEvent(new Event('qms-pending-queue-cleared'));
      } else {
        setPreview(await apiService.post('/pending-queue/preview', { mode, startDate, endDate }));
      }
    } catch (e) {
      setMessage(e.message || 'Request failed.');
    } finally {
      setBusy(false);
    }
  }

  const handleClose = () => {
    if (busy) return;
    setOpen(false);
    setPreview(null);
    setMessage('');
  };

  return (
    <>
      <button
        type="button"
        id="btn-header-clear-pending"
        className="btn-header-action"
        onClick={() => setOpen(true)}
      >
        {t('dashboard.clearPending')}
      </button>

      {open && (
        <div
          style={{
            position: 'fixed',
            inset: 0,
            background: 'rgba(15, 23, 42, 0.65)',
            zIndex: 10000,
            display: 'grid',
            placeItems: 'center',
            padding: 16
          }}
          onClick={handleClose}
        >
          <section
            role="dialog"
            aria-modal="true"
            aria-label={t('dashboard.clearPending')}
            dir={dir}
            onClick={(e) => e.stopPropagation()}
            style={{
              background: 'var(--bg-card, #ffffff)',
              color: 'var(--text-main, #172033)',
              border: '1px solid var(--border-color, #e2e8f0)',
              borderRadius: 12,
              padding: 24,
              width: 'min(100%, 520px)',
              maxHeight: '85vh',
              overflow: 'auto',
              boxShadow: '0 20px 50px rgba(0, 0, 0, 0.25)'
            }}
          >
            <h2 style={{ marginTop: 0 }}>{t('dashboard.clearPending')}</h2>
            <p style={{ color: 'var(--text-muted, #475569)' }}>
              Only waiting tickets are closed. Completed, called, serving, and held tickets are unchanged. Report history and numbering are preserved.
            </p>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10, marginBottom: 12 }}>
              <label style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                Period
                <select disabled={busy} value={mode} onChange={(e) => change(setMode, e.target.value)}>
                  <option value="today">Today</option>
                  <option value="custom">Custom date range</option>
                </select>
              </label>
              {mode === 'custom' && (
                <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
                  <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                    From
                    <input type="date" disabled={busy} value={startDate} onChange={(e) => change(setStart, e.target.value)} />
                  </label>
                  <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                    Through
                    <input type="date" disabled={busy} value={endDate} onChange={(e) => change(setEnd, e.target.value)} />
                  </label>
                </div>
              )}
            </div>
            <p style={{ fontSize: '0.84rem', color: 'var(--text-muted, #64748b)' }}>
              Dates use configured branch timezone ({timeZone}), including both selected dates.
            </p>
            {preview && (
              <p>
                <strong>{preview.count} pending tickets</strong> from {preview.range.startDate} through {preview.range.endDate}. Confirm to close these tickets without service. Tickets issued after this preview are excluded.
              </p>
            )}
            <p role="status" style={{ minHeight: 20 }}>{message}</p>
            <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
              <button type="button" className="btn btn-primary" disabled={busy} onClick={() => run(false)}>
                Preview
              </button>
              {preview && preview.count > 0 && (
                <button type="button" className="btn btn-danger" disabled={busy} onClick={() => run(true)}>
                  Confirm clear {preview.count} pending tickets
                </button>
              )}
              <button type="button" className="btn btn-secondary" disabled={busy} onClick={handleClose}>
                {t('common.close')}
              </button>
            </div>
          </section>
        </div>
      )}
    </>
  );
}
