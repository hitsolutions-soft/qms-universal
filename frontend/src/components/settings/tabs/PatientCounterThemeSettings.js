import React, { useEffect, useMemo, useState } from 'react';
import { Check, Monitor, Palette } from 'lucide-react';
import { adminService } from '../../../services/adminService';
import { settingsService } from '../../../services/settingsService';
import {
  PATIENT_COUNTER_PRESETS,
  normalizeHexColor,
  normalizePatientCounterTheme,
  patientThemeBindings,
  readCounterThemeOverride,
  resolvePatientCounterAppearance
} from '../../../utils/patientCounterTheme';
import '../../../styles/IndividualWaitingScreen.css';
import './PatientCounterThemeSettings.css';

const OVERRIDE_LABELS = { light: 'Light', dark: 'Dark', navy: 'Navy', teal: 'Teal' };

function counterList(payload) {
  if (Array.isArray(payload)) return payload;
  if (Array.isArray(payload?.counters)) return payload.counters;
  if (Array.isArray(payload?.data)) return payload.data;
  return [];
}

function sameTheme(a, b) {
  if (!a || !b) return false;
  return a.preset === b.preset && (a.customColor || null) === (b.customColor || null);
}

const PatientCounterThemeSettings = ({ settings, onCommitted }) => {
  const saved = normalizePatientCounterTheme(settings?.patientCounterScreen) || { preset: 'blue', customColor: null };
  const [draftPreset, setDraftPreset] = useState(saved.preset);
  const [draftColor, setDraftColor] = useState(saved.customColor || '#1b4f8a');
  const [counters, setCounters] = useState([]);
  const [confirming, setConfirming] = useState(false);
  const [applying, setApplying] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  useEffect(() => {
    const next = normalizePatientCounterTheme(settings?.patientCounterScreen) || { preset: 'blue', customColor: null };
    setDraftPreset(next.preset);
    if (next.customColor) setDraftColor(next.customColor);
  }, [settings?.patientCounterScreen]);

  const loadCounters = async () => {
    try {
      const payload = await adminService.getCounters();
      setCounters(counterList(payload));
    } catch (loadError) {
      setCounters([]);
    }
  };

  useEffect(() => {
    loadCounters();
  }, []);

  const overrides = useMemo(
    () => counters
      .map((counter) => {
        const theme = readCounterThemeOverride(counter.colorTheme);
        if (!theme) return null;
        const number = counter.counterNumber ?? counter.counter_number;
        return {
          id: counter.id || counter._id,
          number,
          name: counter.name || (number != null ? `Counter ${number}` : 'Counter'),
          theme,
          label: OVERRIDE_LABELS[theme] || theme
        };
      })
      .filter(Boolean),
    [counters]
  );

  const draft = draftPreset === 'custom'
    ? { preset: 'custom', customColor: normalizeHexColor(draftColor) }
    : { preset: draftPreset, customColor: null };
  const draftValid = Boolean(draft.preset && (draft.preset !== 'custom' || draft.customColor));
  const appearance = resolvePatientCounterAppearance(draftValid ? draft : saved, null);
  const themeProps = patientThemeBindings(appearance);
  const unchanged = sameTheme(draft, saved);
  const canApply = draftValid && (!unchanged || overrides.length > 0);

  const orgName = (settings?.hospitalName && String(settings.hospitalName).trim()) || 'Organization';

  const apply = async () => {
    if (!draftValid || applying) return;
    setApplying(true);
    setError('');
    try {
      const result = await settingsService.applyPatientCounterTheme(draft);
      const theme = normalizePatientCounterTheme(result?.theme) || draft;
      if (onCommitted) onCommitted(theme);
      setNotice(
        overrides.length
          ? `Applied ${theme.preset === 'custom' ? theme.customColor : theme.preset} to all counter screens and replaced ${overrides.length} individual theme${overrides.length === 1 ? '' : 's'}.`
          : 'Applied to all counter screens.'
      );
      setConfirming(false);
      await loadCounters();
    } catch (applyError) {
      setError(applyError.message || 'Could not apply the theme.');
    } finally {
      setApplying(false);
    }
  };

  return (
    <section className="settings-section-card patient-counter-theme-card" aria-labelledby="patient-counter-theme-title">
      <div className="settings-section-header">
        <div className="section-title-wrap">
          <h2 id="patient-counter-theme-title">
            <Monitor size={20} color="#0284c7" />
            Applicant counter screens
          </h2>
          <p>
            One theme for every applicant counter screen. This does not change operator consoles, admin appearance, or waiting-area displays.
          </p>
        </div>
      </div>

      <div className="patient-counter-theme-layout">
        <div>
          <div className="patient-counter-theme-presets" role="radiogroup" aria-label="Applicant counter screen presets">
            {PATIENT_COUNTER_PRESETS.map((preset) => {
              const selected = draftPreset === preset.id;
              return (
                <button
                  key={preset.id}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  data-preset={preset.id}
                  className={`patient-counter-theme-preset ${selected ? 'is-selected' : ''}`}
                  onClick={() => { setDraftPreset(preset.id); setError(''); setNotice(''); }}
                >
                  <span className="patient-counter-theme-swatch" style={{ background: preset.swatch }} aria-hidden="true" />
                  <span>{preset.label}</span>
                  {selected ? <Check size={14} aria-hidden="true" /> : null}
                </button>
              );
            })}
            <button
              type="button"
              role="radio"
              aria-checked={draftPreset === 'custom'}
              data-preset="custom"
              className={`patient-counter-theme-preset ${draftPreset === 'custom' ? 'is-selected' : ''}`}
              onClick={() => { setDraftPreset('custom'); setError(''); setNotice(''); }}
            >
              <Palette size={14} aria-hidden="true" />
              <span>Custom</span>
            </button>
          </div>

          {draftPreset === 'custom' && (
            <div className="patient-counter-theme-custom">
              <label htmlFor="patient-counter-brand-color">Brand color</label>
              <div className="patient-counter-theme-custom-row">
                <input
                  id="patient-counter-brand-color"
                  type="color"
                  value={normalizeHexColor(draftColor) || '#1b4f8a'}
                  onChange={(event) => setDraftColor(event.target.value)}
                />
                <input
                  id="patient-counter-brand-hex"
                  type="text"
                  value={draftColor}
                  spellCheck="false"
                  aria-label="Brand color hex"
                  onChange={(event) => setDraftColor(event.target.value)}
                />
              </div>
              {appearance.preset === 'custom' && (
                <p>
                  {appearance.adjusted
                    ? `Adjusted to ${appearance.backgroundColor} so the text stays readable (${appearance.contrast}:1).`
                    : `Text contrast is ${appearance.contrast}:1.`}
                </p>
              )}
              {!draft.customColor && <p className="patient-counter-theme-error">Enter a hex color such as #1B4F8A.</p>}
            </div>
          )}

          <div className="patient-counter-theme-overrides">
            {overrides.length === 0 ? (
              <p>No counter has its own applicant-screen theme. New counters and reloads use the organization theme.</p>
            ) : (
              <>
                <p>
                  {overrides.length} counter{overrides.length === 1 ? '' : 's'} still use an individual theme. Apply to all replaces them so every screen matches.
                </p>
                <ul>
                  {overrides.map((item) => (
                    <li key={item.id}>
                      {item.name}{item.number != null ? ` (${item.number})` : ''}: {item.label}
                    </li>
                  ))}
                </ul>
              </>
            )}
          </div>

          <div className="patient-counter-theme-actions">
            <button
              type="button"
              id="patient-counter-theme-apply"
              className="btn-primary-action"
              disabled={!canApply || applying}
              onClick={() => { setError(''); setConfirming(true); }}
            >
              Apply to All Counter Screens
            </button>
            {!canApply && draftValid && (
              <span>All counter screens already use this theme.</span>
            )}
          </div>
          {notice ? <p className="patient-counter-theme-notice" role="status">{notice}</p> : null}
          {error ? <p className="patient-counter-theme-error" role="alert">{error}</p> : null}
        </div>

        <div className="patient-counter-theme-preview-wrap">
          <div className="patient-counter-theme-preview-label">Preview</div>
          <div className="patient-counter-theme-preview" id="patient-counter-theme-preview">
            <div className="counter-patient-screen" data-no-audio="true" {...themeProps}>
              <header className="counter-patient-org" aria-label="Organization">
                <div className="counter-patient-org-copy">
                  <div className="counter-patient-org-name">{orgName}</div>
                </div>
              </header>
              <div className="counter-patient-stage">
                <section className="counter-patient-pane" aria-label="Counter preview">
                  <div className="counter-patient-pane-caption">COUNTER</div>
                  <div className="counter-patient-label">1</div>
                </section>
                <section className="counter-patient-pane" aria-label="Now serving preview">
                  <div className="counter-patient-pane-caption">NOW SERVING</div>
                  <div className="counter-patient-ticket">A001</div>
                </section>
              </div>
            </div>
          </div>
        </div>
      </div>

      {confirming && (
        <div className="patient-counter-theme-modal" role="presentation" onClick={() => !applying && setConfirming(false)}>
          <div
            className="patient-counter-theme-dialog"
            role="dialog"
            aria-modal="true"
            aria-labelledby="patient-counter-theme-confirm-title"
            onClick={(event) => event.stopPropagation()}
          >
            <h3 id="patient-counter-theme-confirm-title">Apply this theme to every counter screen?</h3>
            <p>
              Connected applicant counter screens update immediately. New counters and screens opened after a reload or restart use the same theme.
              Tickets, accounts, announcements, operator consoles, admin appearance, and waiting displays stay as they are.
            </p>
            {overrides.length > 0 ? (
              <p>
                This replaces individual themes on {overrides.map((item) => `${item.name} (${item.label})`).join(', ')}.
              </p>
            ) : (
              <p>No counter currently has its own theme.</p>
            )}
            {error ? <p className="patient-counter-theme-error" role="alert">{error}</p> : null}
            <div className="patient-counter-theme-dialog-actions">
              <button type="button" className="btn-secondary-action" disabled={applying} onClick={() => setConfirming(false)}>
                Cancel
              </button>
              <button type="button" id="patient-counter-theme-confirm" className="btn-primary-action" disabled={applying} onClick={apply}>
                {applying ? 'Applying…' : 'Apply to all counter screens'}
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
};

export default PatientCounterThemeSettings;
