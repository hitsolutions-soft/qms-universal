import React, { useState, useEffect } from 'react';
import { apiService } from '../services/apiService';
import { useSettings } from '../context/SettingsContext';
import { useTranslation } from '../utils/i18n';

export default function TicketRegister() {
  const { settings } = useSettings();
  const { t, dir } = useTranslation();
  const timeZone = settings?.timezone || 'Asia/Karachi';

  const [open, setOpen] = useState(false);
  const [mode, setMode] = useState('today');
  const [start, setStart] = useState('');
  const [end, setEnd] = useState('');
  const [data, setData] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!open) return undefined;
    const onKeyDown = (e) => {
      if (e.key === 'Escape') setOpen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open]);

  async function load(page = 1) {
    setBusy(true);
    setError('');
    try {
      const qs = new URLSearchParams({ mode, startDate: start, endDate: end, page: String(page) });
      setData(await apiService.get(`/pending-queue/register?${qs.toString()}`));
    } catch (e) {
      setError(e.message || 'Failed to load tickets.');
      setData(null);
    } finally {
      setBusy(false);
    }
  }

  function change(fn, value) {
    fn(value);
    setData(null);
  }

  return (
    <>
      <button
        type="button"
        id="btn-header-all-tickets"
        className="btn-header-action"
        onClick={() => {
          setOpen(true);
          load();
        }}
      >
        {t('dashboard.ticketRegister')}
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
          onClick={() => setOpen(false)}
        >
          <section
            role="dialog"
            aria-modal="true"
            aria-label={t('dashboard.ticketRegister')}
            dir={dir}
            onClick={(e) => e.stopPropagation()}
            style={{
              background: 'var(--bg-card, #ffffff)',
              color: 'var(--text-main, #172033)',
              border: '1px solid var(--border-color, #e2e8f0)',
              padding: 20,
              borderRadius: 12,
              width: 'min(1100px, 100%)',
              maxHeight: '90vh',
              display: 'flex',
              flexDirection: 'column',
              gap: 12,
              boxShadow: '0 20px 50px rgba(0, 0, 0, 0.25)'
            }}
          >
            <h2 style={{ margin: 0 }}>{t('dashboard.ticketRegister')}</h2>
            <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', alignItems: 'center' }}>
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                Period
                <select value={mode} disabled={busy} onChange={(e) => change(setMode, e.target.value)}>
                  <option value="today">Today</option>
                  <option value="custom">Custom date range</option>
                </select>
              </label>
              {mode === 'custom' && (
                <>
                  <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                    From
                    <input type="date" value={start} disabled={busy} onChange={(e) => change(setStart, e.target.value)} />
                  </label>
                  <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                    Through
                    <input type="date" value={end} disabled={busy} onChange={(e) => change(setEnd, e.target.value)} />
                  </label>
                </>
              )}
              <button type="button" className="btn btn-primary" disabled={busy} onClick={() => load()}>
                Show tickets
              </button>
              <button type="button" className="btn btn-secondary" onClick={() => setOpen(false)}>
                {t('common.close')}
              </button>
            </div>

            <div role="status" style={{ minHeight: 20, color: error ? '#dc2626' : 'var(--text-muted, #64748b)' }}>
              {busy ? t('app.loading') : error}
            </div>

            {data && (
              <>
                <div style={{ overflow: 'auto', minHeight: 0 }}>
                  <table style={{ width: '100%', textAlign: 'start', borderCollapse: 'collapse' }}>
                    <thead>
                      <tr>
                        {['Ticket', 'Department', 'Counter', 'Status', `Issued (${timeZone})`].map((heading) => (
                          <th
                            key={heading}
                            style={{
                              padding: 10,
                              borderBottom: '1px solid var(--border-color, #e2e8f0)',
                              textAlign: 'start'
                            }}
                          >
                            {heading}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {data.tickets.map((ticket) => (
                        <tr key={ticket.id}>
                          {[
                            ticket.ticket_number,
                            ticket.department,
                            ticket.counter_number || '—',
                            ticket.queue_closed_at ? 'Closed without service' : ticket.status,
                            new Date(ticket.generated_at).toLocaleString('en-GB', { timeZone })
                          ].map((val, idx) => (
                            <td
                              key={idx}
                              style={{
                                padding: 10,
                                borderTop: '1px solid var(--border-color, #e2e8f0)'
                              }}
                            >
                              {val}
                            </td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  {data.tickets.length === 0 && (
                    <p style={{ color: 'var(--text-muted, #64748b)' }}>No tickets in this period.</p>
                  )}
                </div>

                <footer>
                  <div style={{ display: 'flex', gap: 14, flexWrap: 'wrap' }}>
                    {Object.entries(data.counts).map(([k, v]) => (
                      <span key={k}>
                        <strong>{k === 'closed' ? 'Closed without service' : k}: </strong>
                        {v}
                      </span>
                    ))}
                  </div>
                  <div style={{ display: 'flex', gap: 12, marginTop: 12, alignItems: 'center' }}>
                    <button
                      type="button"
                      className="btn btn-secondary"
                      disabled={busy || data.page <= 1}
                      onClick={() => load(data.page - 1)}
                    >
                      Previous
                    </button>
                    <span>
                      Page {data.page} of {Math.max(1, Math.ceil(data.counts.total / data.pageSize))} · {data.counts.total} tickets
                    </span>
                    <button
                      type="button"
                      className="btn btn-secondary"
                      disabled={busy || data.page * data.pageSize >= data.counts.total}
                      onClick={() => load(data.page + 1)}
                    >
                      Next
                    </button>
                  </div>
                </footer>
              </>
            )}
          </section>
        </div>
      )}
    </>
  );
}
