import React from 'react';
import { Save, RotateCcw, Clock, AlertTriangle, AlertCircle, CheckCircle2 } from 'lucide-react';

const SettingsFooter = ({ saving, hasUnsavedChanges, saveFailed, onSave, onDiscard }) => {
  const showStickyFooter = hasUnsavedChanges || saving || saveFailed;

  if (!showStickyFooter) {
    return (
      <div className="settings-compact-status-line" role="status" aria-live="polite">
        <CheckCircle2 size={15} className="settings-status-line-icon" aria-hidden="true" />
        <span>All settings are saved and up to date</span>
      </div>
    );
  }

  return (
    <footer className="settings-footer sticky-active" role="region" aria-label="Settings Action Bar">
      <div className={`settings-footer-status ${saveFailed ? 'failed' : hasUnsavedChanges ? 'unsaved' : 'saved'}`}>
        <div className="settings-footer-status-icon" aria-hidden="true">
          {saveFailed ? (
            <AlertCircle size={18} />
          ) : (
            <AlertTriangle size={18} />
          )}
        </div>
        <div className="settings-footer-status-text">
          <span className="settings-footer-status-title">
            {saveFailed 
              ? 'Save failed — please retry' 
              : 'You have pending unsaved changes'}
          </span>
          <span className="settings-footer-status-sub">
            {saveFailed
              ? 'A network or server error prevented changes from saving.'
              : 'Press Ctrl + S or click Save Changes to apply.'}
          </span>
        </div>
      </div>

      <div className="settings-footer-actions">
        <button
          type="button"
          id="btn-settings-discard"
          className="settings-btn-discard"
          onClick={onDiscard}
          disabled={saving}
          title="Revert modifications back to last saved configuration"
          aria-label="Discard unsaved changes"
        >
          <RotateCcw size={15} aria-hidden="true" />
          <span>Discard Changes</span>
        </button>

        <button
          type="button"
          id="btn-settings-save"
          className="settings-btn-save"
          onClick={onSave}
          disabled={saving}
          title="Save and broadcast updated settings across network (Ctrl+S)"
          aria-label="Save changes to system settings"
        >
          {saving ? (
            <>
              <div 
                className="settings-skeleton-spinner" 
                style={{ width: 14, height: 14, borderWidth: 2 }} 
                aria-hidden="true" 
              />
              <span>Saving Changes...</span>
            </>
          ) : (
            <>
              <Save size={15} aria-hidden="true" />
              <span>{saveFailed ? 'Retry Save' : 'Save Changes'}</span>
            </>
          )}
        </button>
      </div>
    </footer>
  );
};

export default SettingsFooter;