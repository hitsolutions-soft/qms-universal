import React, { useState, useCallback } from 'react';
import {
  Tv,
  Ticket,
  Monitor,
  UserCheck,
  Image as ImageIcon,
  Palette,
  Type,
  ToggleRight,
  UploadCloud,
  Trash2,
  RefreshCw,
  Sparkles,
  Printer,
  Sliders
} from 'lucide-react';
import { settingsService } from '../../../services/settingsService';
import DisplayPreview from '../previews/DisplayPreview';

/* Hoisted Subcomponents — declared at module scope so inputs preserve focus across re-renders */
const BackgroundImageCard = ({
  screenType,
  screenName,
  settings,
  backgroundUploading,
  backgroundDeleting,
  onUpload,
  onDelete
}) => {
  const bgUrl = settings?.[screenType]?.backgroundImage || '';
  return (
    <div className="setting-item-card full-width">
      <div className="setting-card-icon">
        <ImageIcon size={18} />
      </div>
      <div className="setting-card-body">
        <label className="setting-field-label">
          Background Image - {screenName}
        </label>
        {bgUrl ? (
          <div className="logo-display-card" style={{ width: '100%' }}>
            <div className="logo-preview-frame" style={{ width: 140, height: 80 }}>
              <img src={bgUrl} alt={`${screenName} Background`} />
            </div>
            <div className="logo-actions-col">
              <div style={{ fontSize: '0.84rem', fontWeight: 700 }}>Custom HD Background Active</div>
              <div style={{ fontSize: '0.74rem', color: 'var(--text-muted, #64748b)' }}>
                Optimal aspect ratio: 16:9 (1920×1080px)
              </div>
              <div style={{ display: 'flex', gap: 8, marginTop: 4 }}>
                <label className="btn-secondary-action" style={{ cursor: 'pointer' }}>
                  <RefreshCw size={14} className={backgroundUploading ? 'settings-skeleton-spinner' : ''} />
                  <span>{backgroundUploading ? 'Uploading...' : 'Replace Background'}</span>
                  <input
                    type="file"
                    accept="image/jpeg,image/png,image/gif,image/webp"
                    onChange={(e) => onUpload(screenType, e)}
                    style={{ display: 'none' }}
                    disabled={backgroundUploading || backgroundDeleting}
                  />
                </label>
                <button
                  type="button"
                  className="btn-danger-action"
                  onClick={() => onDelete(screenType)}
                  disabled={backgroundUploading || backgroundDeleting}
                >
                  <Trash2 size={14} />
                  <span>{backgroundDeleting ? 'Removing...' : 'Delete Background'}</span>
                </button>
              </div>
            </div>
          </div>
        ) : (
          <div className="media-dropzone" style={{ padding: '18px 14px' }}>
            <UploadCloud size={30} className="dropzone-icon" />
            <div className="dropzone-text">
              Click to upload background image for {screenName}, or{' '}
              <label style={{ color: '#0284c7', textDecoration: 'underline', cursor: 'pointer' }}>
                browse files
                <input
                  type="file"
                  accept="image/jpeg,image/png,image/gif,image/webp"
                  onChange={(e) => onUpload(screenType, e)}
                  style={{ display: 'none' }}
                  disabled={backgroundUploading}
                />
              </label>
            </div>
            <div className="dropzone-hint">
              Recommended: 1920×1080px JPG or WebP (under 5MB)
            </div>
            {backgroundUploading && (
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, color: '#0284c7', fontSize: '0.8rem', fontWeight: 600 }}>
                <div className="settings-skeleton-spinner" style={{ width: 14, height: 14, borderWidth: 2 }} />
                Uploading background image...
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
};

const ColorCard = ({ screenType, field, label, desc, defaultValue, settings, onChange, onUpdatePreview }) => (
  <div className="setting-item-card">
    <div className="setting-card-icon accent-indigo">
      <Palette size={18} />
    </div>
    <div className="setting-card-body">
      <label className="setting-field-label">{label}</label>
      <div className="color-picker-input-group">
        <input
          type="color"
          className="color-swatch-box"
          value={settings?.[screenType]?.[field] || defaultValue}
          onChange={(e) => onChange(screenType, field, e.target.value)}
          onBlur={() => onUpdatePreview(screenType)}
        />
        <input
          type="text"
          className="form-input-text color-hex-input"
          value={settings?.[screenType]?.[field] || defaultValue}
          onChange={(e) => onChange(screenType, field, e.target.value)}
          onBlur={() => onUpdatePreview(screenType)}
          placeholder="#000000"
        />
      </div>
      <div className="setting-field-desc">{desc}</div>
    </div>
  </div>
);

const ToggleCard = ({ screenType, field, label, desc, defaultValue = true, settings, onChange, onUpdatePreview }) => (
  <div className="setting-item-card">
    <div className="setting-card-icon accent-emerald">
      <ToggleRight size={18} />
    </div>
    <div className="setting-card-body">
      <label className="custom-toggle-wrap">
        <span className="setting-field-label">{label}</span>
        <span className="custom-switch">
          <input
            type="checkbox"
            checked={settings?.[screenType]?.[field] !== undefined ? !!settings[screenType][field] : defaultValue}
            onChange={(e) => {
              onChange(screenType, field, e.target.checked);
              onUpdatePreview(screenType);
            }}
          />
          <span className="custom-slider-round" />
        </span>
      </label>
      <div className="setting-field-desc">{desc}</div>
    </div>
  </div>
);

const TextCard = ({ screenType, field, label, desc, placeholder, type = 'text', settings, onChange, onUpdatePreview }) => (
  <div className="setting-item-card">
    <div className="setting-card-icon accent-purple">
      <Type size={18} />
    </div>
    <div className="setting-card-body">
      <label className="setting-field-label">{label}</label>
      {type === 'textarea' ? (
        <textarea
          className="form-input-textarea"
          value={settings?.[screenType]?.[field] || ''}
          onChange={(e) => onChange(screenType, field, e.target.value)}
          onBlur={() => onUpdatePreview(screenType)}
          placeholder={placeholder}
          rows={3}
        />
      ) : (
        <input
          type={type}
          className="form-input-text"
          value={settings?.[screenType]?.[field] || ''}
          onChange={(e) => onChange(screenType, field, e.target.value)}
          onBlur={() => onUpdatePreview(screenType)}
          placeholder={placeholder}
        />
      )}
      <div className="setting-field-desc">{desc}</div>
    </div>
  </div>
);

const DisplaySettings = ({ settings, onSettingsChange, setHasUnsavedChanges, setMessage }) => {
  const [activeSubTab, setActiveSubTab] = useState('waiting');
  const [backgroundUploading, setBackgroundUploading] = useState(false);
  const [backgroundDeleting, setBackgroundDeleting] = useState(false);
  const [previewSettings, setPreviewSettings] = useState(null);

  const handleDisplaySettingChange = useCallback((screenType, field, value) => {
    onSettingsChange(prev => ({
      ...prev,
      [screenType]: {
        ...prev[screenType],
        [field]: value
      }
    }));
    setHasUnsavedChanges(true);
  }, [onSettingsChange, setHasUnsavedChanges]);

  const handleBackgroundUpload = async (screenType, event) => {
    const file = event.target.files?.[0];
    if (!file) return;

    const validImageTypes = ['image/jpeg', 'image/jpg', 'image/png', 'image/gif', 'image/webp'];
    if (!validImageTypes.includes(file.type)) {
      setMessage('Please select a valid image file (JPEG, PNG, GIF, WebP)');
      setTimeout(() => setMessage(''), 4000);
      return;
    }

    if (file.size > 5 * 1024 * 1024) {
      setMessage('Background image must be smaller than 5MB');
      setTimeout(() => setMessage(''), 4000);
      return;
    }

    try {
      setBackgroundUploading(true);
      setMessage('Uploading background image...');

      const formData = new FormData();
      formData.append('background', file);
      formData.append('screenType', screenType);

      const result = await settingsService.uploadBackground(formData, screenType);

      handleDisplaySettingChange(screenType, 'backgroundImage', result.imageUrl);

      setMessage('Background image uploaded successfully!');
      setTimeout(() => setMessage(''), 3500);

      setPreviewSettings({
        type: screenType,
        settings: {
          ...settings[screenType],
          backgroundImage: result.imageUrl
        }
      });

      event.target.value = '';
    } catch (error) {
      console.error('Error uploading background:', error);
      setMessage('Error uploading background: ' + (error.message || 'Server error'));
      setTimeout(() => setMessage(''), 4000);
    } finally {
      setBackgroundUploading(false);
    }
  };

  const handleDeleteBackground = async (screenType) => {
    if (!window.confirm('Are you sure you want to remove the custom background image?')) {
      return;
    }

    try {
      setBackgroundDeleting(true);
      setMessage('Removing background image...');

      await settingsService.deleteBackground(screenType);
      handleDisplaySettingChange(screenType, 'backgroundImage', '');

      setMessage('Background image removed successfully!');
      setTimeout(() => setMessage(''), 3500);

      setPreviewSettings({
        type: screenType,
        settings: {
          ...settings[screenType],
          backgroundImage: ''
        }
      });
    } catch (error) {
      console.error('Error deleting background:', error);
      setMessage('Error deleting background: ' + (error.message || 'Server error'));
      setTimeout(() => setMessage(''), 4000);
    } finally {
      setBackgroundDeleting(false);
    }
  };

  const updatePreview = useCallback((screenType) => {
    setPreviewSettings({
      type: screenType,
      settings: settings?.[screenType]
    });
  }, [settings]);

  const sharedCardProps = {
    settings,
    onChange: handleDisplaySettingChange,
    onUpdatePreview: updatePreview
  };

  const sharedBgProps = {
    settings,
    backgroundUploading,
    backgroundDeleting,
    onUpload: handleBackgroundUpload,
    onDelete: handleDeleteBackground
  };

  return (
    <div className="settings-tab-content-root">
      {/* 1. Subtabs Bar */}
      <div className="settings-section-card" style={{ padding: '16px 20px 8px 20px' }}>
        <div className="settings-section-header" style={{ marginBottom: 8 }}>
          <div className="section-title-wrap">
            <h2>
              <Tv size={20} color="#0284c7" />
              Displays & Kiosks Configuration
            </h2>
            <p>Customize waiting hall screens, self-service ticket dispensers, counter terminals, and individual service room displays</p>
          </div>
        </div>

        <div className="display-subtabs-bar">
          <button
            type="button"
            className={`display-subtab-btn ${activeSubTab === 'waiting' ? 'active' : ''}`}
            onClick={() => {
              setActiveSubTab('waiting');
              updatePreview('waitingScreen');
            }}
          >
            <Tv size={15} />
            <span>Waiting Hall TV</span>
          </button>
          <button
            type="button"
            className={`display-subtab-btn ${activeSubTab === 'dispenser' ? 'active' : ''}`}
            onClick={() => {
              setActiveSubTab('dispenser');
              updatePreview('dispenserSettings');
            }}
          >
            <Ticket size={15} />
            <span>Ticket Dispenser Kiosk</span>
          </button>
          <button
            type="button"
            className={`display-subtab-btn ${activeSubTab === 'counter' ? 'active' : ''}`}
            onClick={() => {
              setActiveSubTab('counter');
              updatePreview('counterScreen');
            }}
          >
            <Monitor size={15} />
            <span>Counter Desk Screens</span>
          </button>
          <button
            type="button"
            className={`display-subtab-btn ${activeSubTab === 'individual' ? 'active' : ''}`}
            onClick={() => {
              setActiveSubTab('individual');
              updatePreview('individualWaiting');
            }}
          >
            <UserCheck size={15} />
            <span>Individual Service Displays</span>
          </button>
        </div>
      </div>

      {/* 2. Subtab Contents */}
      {activeSubTab === 'waiting' && (
        <div className="settings-section-card">
          <div className="settings-section-header">
            <div className="section-title-wrap">
              <h2>Waiting Hall TV Display Settings</h2>
              <p>Primary large-screen display for visitors in waiting lounges</p>
            </div>
          </div>

          <div className="settings-grid-2col">
            <BackgroundImageCard screenType="waitingScreen" screenName="Waiting Hall TV" {...sharedBgProps} />

            <TextCard
              screenType="waitingScreen"
              field="displayTitle"
              label="Display Header Title"
              desc="Header text shown on top of the waiting hall screen"
              placeholder="Queue Management System"
              {...sharedCardProps}
            />

            <TextCard
              screenType="waitingScreen"
              field="subtitle"
              label="Display Subtitle"
              desc="Secondary banner text under the header"
              placeholder="QUEUE MANAGEMENT SYSTEM"
              {...sharedCardProps}
            />

            <ColorCard
              screenType="waitingScreen"
              field="backgroundColor"
              label="Background Color"
              desc="Base background theme color for waiting displays"
              defaultValue="#1a5276"
              {...sharedCardProps}
            />

            <ColorCard
              screenType="waitingScreen"
              field="textColor"
              label="Text Color"
              desc="Foreground typography color"
              defaultValue="#ffffff"
              {...sharedCardProps}
            />

            <ToggleCard
              screenType="waitingScreen"
              field="showClockDate"
              label="Show Live Clock & Date"
              desc="Display live digital clock in the top bar"
              defaultValue={true}
              {...sharedCardProps}
            />

            <ToggleCard
              screenType="waitingScreen"
              field="showCurrentTicket"
              label="Show Now Serving Hero Panel"
              desc="Prominently highlight currently called ticket"
              defaultValue={true}
              {...sharedCardProps}
            />

            <ToggleCard
              screenType="waitingScreen"
              field="showWaitingQueue"
              label="Show Next In Queue Section"
              desc="List upcoming tickets in waiting stream"
              defaultValue={true}
              {...sharedCardProps}
            />

            <ToggleCard
              screenType="waitingScreen"
              field="showAds"
              label="Show Advertisement Ticker"
              desc="Broadcast informational messages on bottom ticker"
              defaultValue={true}
              {...sharedCardProps}
            />

            <div className="setting-item-card full-width">
              <div className="setting-card-icon accent-amber">
                <Sparkles size={18} />
              </div>
              <div className="setting-card-body">
                <label className="setting-field-label">Custom Marquee Announcement Ticker</label>
                <textarea
                  className="form-input-textarea"
                  value={settings?.waitingScreen?.customMessage || ''}
                  onChange={(e) => handleDisplaySettingChange('waitingScreen', 'customMessage', e.target.value)}
                  onBlur={() => updatePreview('waitingScreen')}
                  placeholder="e.g. Welcome. Please watch the display and wait for your ticket to be called."
                  rows={2}
                />
                <div className="setting-field-desc">
                  Live scrolling ticker message on the footer of waiting room displays.
                </div>
              </div>
            </div>
          </div>

          <DisplayPreview
            type="waiting"
            settings={settings}
            screenSettings={previewSettings?.type === 'waitingScreen' ? previewSettings.settings : settings?.waitingScreen}
          />
        </div>
      )}

      {activeSubTab === 'dispenser' && (
        <div className="settings-section-card">
          <div className="settings-section-header">
            <div className="section-title-wrap">
              <h2>Ticket Dispenser Touch Kiosk</h2>
              <p>Self-service touchscreen kiosk for visitor ticket generation and thermal printing</p>
            </div>
          </div>

          <div className="settings-grid-2col">
            <BackgroundImageCard screenType="dispenserSettings" screenName="Ticket Dispenser" {...sharedBgProps} />

            <TextCard
              screenType="dispenserSettings"
              field="welcomeMessage"
              label="Kiosk Welcome Title"
              desc="Greeting header rendered on touch kiosk"
              placeholder="Welcome to Queue Management System"
              {...sharedCardProps}
            />

            <TextCard
              screenType="dispenserSettings"
              field="instructions"
              label="Visitor Instructions"
              desc="Guidance paragraph on how to select a department"
              placeholder="Please select your required department below to generate your ticket."
              type="textarea"
              {...sharedCardProps}
            />

            <ColorCard
              screenType="dispenserSettings"
              field="backgroundColor"
              label="Kiosk Background Color"
              desc="Base background tone for kiosk interface"
              defaultValue="#ffffff"
              {...sharedCardProps}
            />

            <ColorCard
              screenType="dispenserSettings"
              field="textColor"
              label="Kiosk Text Color"
              desc="Color for instructions and labels"
              defaultValue="#000000"
              {...sharedCardProps}
            />

            <ToggleCard
              screenType="dispenserSettings"
              field="autoPrint"
              label="Automatic Thermal Print"
              desc="Instantly dispatch print command when visitor taps a department"
              defaultValue={true}
              {...sharedCardProps}
            />

            <div className="setting-item-card">
              <div className="setting-card-icon accent-emerald">
                <Printer size={18} />
              </div>
              <div className="setting-card-body">
                <label className="setting-field-label">Printed Ticket Slip Layout</label>
                <select
                  className="form-input-select"
                  value={settings?.dispenserSettings?.ticketLayout === 'detailed' ? 'large_number' : (settings?.dispenserSettings?.ticketLayout || 'standard')}
                  onChange={(e) => {
                    handleDisplaySettingChange('dispenserSettings', 'ticketLayout', e.target.value);
                    updatePreview('dispenserSettings');
                  }}
                >
                  <option value="standard">Standard (Header, Ticket, Department, QR &amp; Date/Time)</option>
                  <option value="compact">Compact (Minimal Thermal Paper Save)</option>
                  <option value="large_number">Large Number (High-Visibility Ticket &amp; QR)</option>
                </select>
                <div className="setting-field-desc">
                  Formatting template sent to 80mm / 58mm thermal receipt printer. Configure fine-grained receipt options in the Ticket Receipts tab.
                </div>
              </div>
            </div>

            <TextCard
              screenType="dispenserSettings"
              field="ticketHeader"
              label="Thermal Ticket Header Text"
              desc="Custom organization header printed on physical slip"
              placeholder="Queue Management System"
              {...sharedCardProps}
            />

            <TextCard
              screenType="dispenserSettings"
              field="ticketFooter"
              label="Thermal Ticket Footer Note"
              desc="Thank-you note or instructions printed on ticket slip"
              placeholder="Thank you for your patience. Please wait for your ticket to be called."
              {...sharedCardProps}
            />
          </div>

          <DisplayPreview
            type="dispenser"
            settings={settings}
            screenSettings={previewSettings?.type === 'dispenserSettings' ? previewSettings.settings : settings?.dispenserSettings}
          />
        </div>
      )}

      {activeSubTab === 'counter' && (
        <div className="settings-section-card">
          <div className="settings-section-header">
            <div className="section-title-wrap">
              <h2>Counter Desk Operator Screens</h2>
              <p>Workstation monitors for service officers and counter operators</p>
            </div>
          </div>

          <div className="settings-grid-2col">
            <BackgroundImageCard screenType="counterScreen" screenName="Counter Screen" {...sharedBgProps} />

            <ColorCard
              screenType="counterScreen"
              field="backgroundColor"
              label="Background Color"
              desc="Background color for counter operator interface"
              defaultValue="#f8f9fa"
              {...sharedCardProps}
            />

            <ColorCard
              screenType="counterScreen"
              field="textColor"
              label="Text Color"
              desc="Text and metric typography color"
              defaultValue="#333333"
              {...sharedCardProps}
            />

            <ToggleCard
              screenType="counterScreen"
              field="soundAlerts"
              label="New Ticket Sound Alerts"
              desc="Audible beep when a visitor joins this counter queue"
              defaultValue={true}
              {...sharedCardProps}
            />

            <ToggleCard
              screenType="counterScreen"
              field="showActivityLog"
              label="Show Session Activity Log"
              desc="Show live timestamped actions in sidebar"
              defaultValue={true}
              {...sharedCardProps}
            />
          </div>

          <DisplayPreview
            type="counter"
            settings={settings}
            screenSettings={previewSettings?.type === 'counterScreen' ? previewSettings.settings : settings?.counterScreen}
          />
        </div>
      )}

      {activeSubTab === 'individual' && (
        <div className="settings-section-card">
          <div className="settings-section-header">
            <div className="section-title-wrap">
              <h2>Service Room &amp; Individual Counter Displays</h2>
              <p>Dedicated digital screens mounted outside individual service rooms or counters</p>
            </div>
          </div>

          <div className="settings-grid-2col">
            <BackgroundImageCard screenType="individualWaiting" screenName="Service Room Screen" {...sharedBgProps} />

            <div className="setting-item-card">
              <div className="setting-card-icon accent-purple">
                <Sliders size={18} />
              </div>
              <div className="setting-card-body">
                <label className="setting-field-label">Screen Scope Type</label>
                <select
                  className="form-input-select"
                  value={settings?.individualWaiting?.screenType || 'counter'}
                  onChange={(e) => {
                    handleDisplaySettingChange('individualWaiting', 'screenType', e.target.value);
                    updatePreview('individualWaiting');
                  }}
                >
                  <option value="counter">Counter Specific (Single Service Counter / Room)</option>
                  <option value="department">Department Wide (Multi-Counter Service Wing)</option>
                </select>
                <div className="setting-field-desc">
                  Determines whether this display follows one counter or an entire service department.
                </div>
              </div>
            </div>

            <ColorCard
              screenType="individualWaiting"
              field="backgroundColor"
              label="Background Color"
              desc="Base background tone"
              defaultValue="#1a5276"
              {...sharedCardProps}
            />

            <ColorCard
              screenType="individualWaiting"
              field="textColor"
              label="Text Color"
              desc="Typography color"
              defaultValue="#ffffff"
              {...sharedCardProps}
            />

            <ToggleCard
              screenType="individualWaiting"
              field="showTime"
              label="Show Live Clock"
              desc="Display current time on service room monitor"
              defaultValue={true}
              {...sharedCardProps}
            />

            <ToggleCard
              screenType="individualWaiting"
              field="showHospitalInfo"
              label="Show Organization Contact Info"
              desc="Display helpline and address"
              defaultValue={true}
              {...sharedCardProps}
            />
          </div>

          <DisplayPreview
            type="individual"
            settings={settings}
            screenSettings={previewSettings?.type === 'individualWaiting' ? previewSettings.settings : settings?.individualWaiting}
          />
        </div>
      )}
    </div>
  );
};

export default DisplaySettings;
