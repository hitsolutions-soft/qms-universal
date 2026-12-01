import React from 'react';
import { Droplets, Monitor, Moon, Sun, AlertCircle, Waves } from 'lucide-react';
import './AppearanceSelector.css';

const OPTIONS = [
  { value: 'light', label: 'Light', Icon: Sun },
  { value: 'dark', label: 'Dark', Icon: Moon },
  { value: 'system', label: 'System', Icon: Monitor }
];

export const ADMIN_APPEARANCE_OPTIONS = [
  { value: 'light', label: 'Light', Icon: Sun },
  { value: 'dark', label: 'Dark', Icon: Moon },
  { value: 'navy', label: 'Navy', Icon: Waves },
  { value: 'teal', label: 'Teal', Icon: Droplets },
  { value: 'system', label: 'System', Icon: Monitor }
];

export const DISPLAY_APPEARANCE_OPTIONS = [
  { value: 'light', label: 'Light' },
  { value: 'dark', label: 'Dark' },
  { value: 'navy', label: 'Navy' },
  { value: 'teal', label: 'Teal' }
];

/**
 * Compact, accessible appearance control for account menus / toolbars.
 * Does not change queue logic — only visual preference.
 */
const AppearanceSelector = ({
  value = 'light',
  onChange,
  persistState = 'idle',
  persistError = null,
  isPreview = false,
  disabled = false,
  idPrefix = 'appearance',
  compact = true,
  options = OPTIONS
}) => {
  return (
    <div className={`qms-appearance-selector ${compact ? 'is-compact' : ''}`} role="group" aria-label="Appearance">
      <div className="qms-appearance-label-row">
        <span className="qms-appearance-label" id={`${idPrefix}-label`}>
          Appearance
        </span>
        {isPreview && persistState === 'error' && (
          <span className="qms-appearance-preview-badge" title={persistError || 'Not saved'}>
            Preview only
          </span>
        )}
        {persistState === 'saving' && (
          <span className="qms-appearance-status" aria-live="polite">
            Saving…
          </span>
        )}
      </div>

      <div className="qms-appearance-seg" role="radiogroup" aria-labelledby={`${idPrefix}-label`}>
        {options.map(({ value: opt, label, Icon }) => {
          const selected = value === opt;
          return (
            <button
              key={opt}
              type="button"
              role="radio"
              aria-checked={selected}
              id={`${idPrefix}-${opt}`}
              className={`qms-appearance-opt ${selected ? 'is-selected' : ''}`}
              disabled={disabled || persistState === 'saving'}
              onClick={() => onChange && onChange(opt)}
              title={label === 'System' ? 'Follow operating system appearance' : `${label} theme`}
            >
              {Icon ? <Icon size={14} aria-hidden="true" /> : null}
              <span>{label}</span>
            </button>
          );
        })}
      </div>

      {persistState === 'error' && persistError && (
        <div className="qms-appearance-error" role="status">
          <AlertCircle size={12} aria-hidden="true" />
          <span>{persistError}</span>
        </div>
      )}
    </div>
  );
};

export default AppearanceSelector;
