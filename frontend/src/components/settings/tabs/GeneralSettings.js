import React, { useState, useEffect } from 'react';
import { 
  Building2, 
  Globe, 
  Clock, 
  Image as ImageIcon, 
  UploadCloud, 
  Trash2, 
  RefreshCw, 
  AlertTriangle, 
  Check, 
  Phone, 
  FileText 
} from 'lucide-react';
import { settingsService } from '../../../services/settingsService';
import { getBaseUrl } from '../../../utils/getBaseUrl';

const GeneralSettings = ({ settings, onInputChange, setHasUnsavedChanges, setMessage }) => {
  const [logoUploading, setLogoUploading] = useState(false);
  const [logoDeleting, setLogoDeleting] = useState(false);
  const [logoError, setLogoError] = useState(false);
  const [isDragging, setIsDragging] = useState(false);

  // Compute authoritative server base URL for uploaded media assets
  const getMediaBaseUrl = () => {
    const base = getBaseUrl();
    // If running under React dev server (port 3000), backend API/media is at port 5000
    if (typeof window !== 'undefined' && window.location.port === '3000') {
      return `${window.location.protocol}//${window.location.hostname}:5000`;
    }
    return base || 'http://localhost:5000';
  };

  const rawLogo = settings?.hospitalLogo || '';
  const logoUrl = rawLogo
    ? (rawLogo.startsWith('http') || rawLogo.startsWith('data:') 
        ? rawLogo 
        : `${getMediaBaseUrl()}${rawLogo.startsWith('/') ? '' : '/'}${rawLogo}`)
    : '';

  // Reset error state when logo source changes
  useEffect(() => {
    setLogoError(false);
  }, [rawLogo]);

  const processFile = async (file) => {
    if (!file) return;

    const allowedTypes = new Set([
      'image/png',
      'image/jpeg',
      'image/jpg',
      'image/webp',
      'image/gif',
      'image/svg+xml'
    ]);
    const mime = String(file.type || '').toLowerCase();
    if (!allowedTypes.has(mime) && !mime.startsWith('image/')) {
      setMessage('Please select a valid image file (PNG, SVG, JPG, WebP, or GIF)');
      setTimeout(() => setMessage(''), 4000);
      return;
    }

    if (file.size > 5 * 1024 * 1024) {
      setMessage('Logo image must be smaller than 5MB');
      setTimeout(() => setMessage(''), 4000);
      return;
    }

    try {
      setLogoUploading(true);
      setMessage('Uploading logo...');
      
      const formData = new FormData();
      formData.append('logo', file);

      const result = await settingsService.uploadLogo(formData);
      
      setLogoError(false);
      onInputChange('hospitalLogo', result.logoUrl);
      if (setHasUnsavedChanges) setHasUnsavedChanges(true);
      setMessage('Logo uploaded successfully!');
      setTimeout(() => setMessage(''), 3500);
    } catch (error) {
      console.error('Error uploading logo:', error);
      setMessage('Error uploading logo: ' + (error.message || 'Server error'));
      setTimeout(() => setMessage(''), 4000);
    } finally {
      setLogoUploading(false);
    }
  };

  const handleLogoUpload = (event) => {
    const file = event.target.files?.[0];
    if (file) {
      processFile(file);
      event.target.value = '';
    }
  };

  const handleDrop = (e) => {
    e.preventDefault();
    setIsDragging(false);
    const file = e.dataTransfer.files?.[0];
    if (file) {
      processFile(file);
    }
  };

  const handleDeleteLogo = async () => {
    if (!settings.hospitalLogo) return;

    if (!window.confirm('Are you sure you want to remove the logo?')) {
      return;
    }

    try {
      setLogoDeleting(true);
      setMessage('Removing logo...');
      
      await settingsService.deleteLogo();
      
      onInputChange('hospitalLogo', '');
      setLogoError(false);
      if (setHasUnsavedChanges) setHasUnsavedChanges(true);
      setMessage('Logo removed successfully!');
      setTimeout(() => setMessage(''), 3500);
    } catch (error) {
      console.error('Error deleting logo:', error);
      // Fallback: clear in state if server endpoint failed
      onInputChange('hospitalLogo', '');
      if (setHasUnsavedChanges) setHasUnsavedChanges(true);
      setMessage('Logo removed from settings.');
      setTimeout(() => setMessage(''), 4000);
    } finally {
      setLogoDeleting(false);
    }
  };

  const languages = [
    { code: 'en', label: 'English (US)' },
    { code: 'ur', label: 'Urdu (اردو)' },
    { code: 'ar', label: 'Arabic (العربية)' },
    { code: 'fr', label: 'French (Français)' },
    { code: 'es', label: 'Spanish (Español)' }
  ];

  // Wait time value synchronized between slider and number input
  const currentMaxWait = typeof settings?.maxWaitTime === 'number' && !isNaN(settings.maxWaitTime)
    ? settings.maxWaitTime 
    : 30;

  const handleWaitTimeChange = (newVal) => {
    const parsed = parseInt(newVal, 10);
    if (!isNaN(parsed)) {
      const clamped = Math.max(5, Math.min(120, parsed));
      onInputChange('maxWaitTime', clamped);
      if (setHasUnsavedChanges) setHasUnsavedChanges(true);
    }
  };

  return (
    <div className="settings-tab-content-root" id="tab-panel-general" role="tabpanel" aria-labelledby="tab-btn-general">
      {/* Row 1: Organization Identity (Left) & Organization Logo (Right) */}
      <div className="settings-grid-2col">
        {/* Left Card: Organization Identity */}
        <section className="settings-card" aria-labelledby="section-hospital-identity">
          <div className="settings-card-header">
            <div className="settings-card-icon-box" aria-hidden="true">
              <Building2 size={20} />
            </div>
            <div className="settings-card-titles">
              <h2 id="section-hospital-identity">Organization Identity</h2>
              <p>Organization details used on tickets and screens.</p>
            </div>
          </div>

          <div className="settings-form-group">
            <label htmlFor="hospital-name-input" className="settings-field-label">
              <span>Organization / Facility Name <span className="settings-required-mark">*</span></span>
              <span style={{ fontSize: '11px', color: '#94A3B8' }}>
                {(settings?.hospitalName || '').length}/60
              </span>
            </label>
            <input
              id="hospital-name-input"
              type="text"
              className="settings-input-text"
              value={settings?.hospitalName || ''}
              onChange={(e) => onInputChange('hospitalName', e.target.value.slice(0, 60))}
              placeholder="e.g. Acme Corporation or City Center"
              required
              aria-required="true"
            />
            <span className="settings-field-desc">
              Primary name rendered across tickets, display TVs, and operator counters.
            </span>
          </div>

          <div className="settings-form-group">
            <label htmlFor="hospital-tagline-input" className="settings-field-label">
              Tagline / Department Subtitle
            </label>
            <input
              id="hospital-tagline-input"
              type="text"
              className="settings-input-text"
              value={settings?.hospitalTagline || ''}
              onChange={(e) => onInputChange('hospitalTagline', e.target.value)}
              placeholder="Enter a tagline (e.g. Excellence in Customer Service)"
            />
            <span className="settings-field-desc">
              Secondary slogan displayed beneath the organization name on customer screens.
            </span>
          </div>

          <div className="settings-form-group">
            <label htmlFor="hospital-contact-input" className="settings-field-label">
              Official Contact / Helpline
            </label>
            <input
              id="hospital-contact-input"
              type="text"
              className="settings-input-text"
              value={settings?.hospitalContact || settings?.phone || ''}
              onChange={(e) => onInputChange('hospitalContact', e.target.value)}
              placeholder="Enter a helpline number (e.g. +92 51 111 254 254)"
            />
            <span className="settings-field-desc">
              Helpline or support number printed on queue tickets and help screens.
            </span>
          </div>

          <div className="settings-form-group">
            <label htmlFor="hospital-address-input" className="settings-field-label">
              Facility Address
            </label>
            <input
              id="hospital-address-input"
              type="text"
              className="settings-input-text"
              value={settings?.address || ''}
              onChange={(e) => onInputChange('address', e.target.value.slice(0, 200))}
              placeholder="Street, city, region"
              maxLength={200}
            />
            <span className="settings-field-desc">
              Shown on applicant counter screens and used for consistent branch branding.
            </span>
          </div>

          <div className="settings-form-group">
            <label htmlFor="hospital-timezone-select" className="settings-field-label">
              Branch Timezone
            </label>
            <select
              id="hospital-timezone-select"
              className="settings-input-select"
              value={settings?.timezone || 'Asia/Karachi'}
              onChange={(e) => onInputChange('timezone', e.target.value)}
            >
              <option value="Asia/Karachi">Asia/Karachi (Pakistan)</option>
              <option value="Asia/Dubai">Asia/Dubai (UAE)</option>
              <option value="Asia/Riyadh">Asia/Riyadh (Saudi Arabia)</option>
              <option value="Asia/Kolkata">Asia/Kolkata (India)</option>
              <option value="Asia/Dhaka">Asia/Dhaka (Bangladesh)</option>
              <option value="Europe/London">Europe/London</option>
              <option value="UTC">UTC</option>
            </select>
            <span className="settings-field-desc">
              Used for clocks, receipts timestamps, and reporting day boundaries on this branch.
            </span>
          </div>

          <div className="settings-form-group">
            <label htmlFor="hospital-lang-select" className="settings-field-label">
              Default System Language
            </label>
            <select
              id="hospital-lang-select"
              className="settings-input-select"
              value={settings?.language || 'en'}
              onChange={(e) => onInputChange('language', e.target.value)}
            >
              {languages.map(l => (
                <option key={l.code} value={l.code}>
                  {l.label}
                </option>
              ))}
            </select>
            <span className="settings-field-desc">
              Primary UI language for dispensers, waiting monitors, and staff consoles.
            </span>
          </div>
        </section>

        {/* Right Card: Organization Logo */}
        <section className="settings-card" aria-labelledby="section-hospital-logo">
          <div className="settings-card-header">
            <div className="settings-card-icon-box" aria-hidden="true">
              <ImageIcon size={20} />
            </div>
            <div className="settings-card-titles">
              <h2 id="section-hospital-logo">Organization Logo</h2>
              <p>Upload a high-resolution transparent PNG or SVG logo for screens and printed tokens.</p>
            </div>
          </div>

          {/* Dropzone for Drag-and-Drop or Browse */}
          <div 
            className={`settings-dropzone ${isDragging ? 'is-dragging' : ''}`}
            onDragOver={(e) => { e.preventDefault(); setIsDragging(true); }}
            onDragLeave={() => setIsDragging(false)}
            onDrop={handleDrop}
          >
            <UploadCloud size={32} className="settings-dropzone-icon" aria-hidden="true" />
            <div className="settings-dropzone-text">
              Drag & drop your organization logo here
            </div>
            <div className="settings-dropzone-sub">or</div>
            <label className="settings-btn-browse">
              <span>Browse files</span>
              <input 
                id="hospital-logo-file-input"
                type="file" 
                accept="image/jpeg,image/png,image/svg+xml,image/gif,image/webp" 
                onChange={handleLogoUpload}
                style={{ display: 'none' }}
                disabled={logoUploading}
              />
            </label>
          </div>

          <div className="settings-logo-specs-text">
            PNG, SVG, or JPG (max 5MB). Recommended size: 400 × 120px with transparent background.
          </div>

          {/* Active Logo Display Box (When valid preview is loaded) */}
          {rawLogo && !logoError && (
            <div className="settings-logo-active-box">
              <div className="settings-logo-img-wrap">
                <img 
                  src={logoUrl} 
                  alt="Current Organization Logo" 
                  onError={() => setLogoError(true)}
                  onLoad={() => setLogoError(false)}
                />
              </div>
              <div className="settings-logo-actions">
                <span style={{ fontSize: '13px', fontWeight: 700, color: '#0F172A' }}>
                  Active Organization Logo
                </span>
                <span style={{ fontSize: '12px', color: '#64748B' }}>
                  Rendered across Kiosks, TV Screens, and Counter Desks.
                </span>
                <div className="settings-logo-actions-btns">
                  <label className="settings-btn-secondary" style={{ cursor: 'pointer' }}>
                    <RefreshCw size={14} className={logoUploading ? 'settings-skeleton-spinner' : ''} aria-hidden="true" />
                    <span>{logoUploading ? 'Uploading...' : 'Replace Logo'}</span>
                    <input 
                      type="file" 
                      accept="image/jpeg,image/png,image/svg+xml,image/gif,image/webp" 
                      onChange={handleLogoUpload}
                      style={{ display: 'none' }}
                      disabled={logoUploading || logoDeleting}
                    />
                  </label>
                  <button 
                    type="button"
                    className="settings-btn-danger"
                    onClick={handleDeleteLogo}
                    disabled={logoUploading || logoDeleting}
                  >
                    <Trash2 size={14} aria-hidden="true" />
                    <span>{logoDeleting ? 'Removing...' : 'Remove'}</span>
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* Warning Banner if Stored Logo Preview Fails */}
          {rawLogo && logoError && (
            <div className="settings-warning-banner" role="alert">
              <AlertTriangle size={18} className="settings-warning-banner-icon" aria-hidden="true" />
              <div className="settings-warning-banner-content">
                <span className="settings-warning-banner-title">
                  Existing logo preview unavailable
                </span>
                <span className="settings-warning-banner-desc">
                  The current logo could not be loaded from the server. Please upload a fresh logo image.
                </span>
              </div>
            </div>
          )}

          {/* Hidden image element to test load if rawLogo exists */}
          {rawLogo && logoError && (
            <img 
              src={logoUrl} 
              alt="Logo load tester" 
              style={{ display: 'none' }} 
              onError={() => setLogoError(true)}
              onLoad={() => setLogoError(false)}
            />
          )}
        </section>
      </div>

      {/* Row 2: Applicant Wait Time (Full-Width Card) */}
      <section className="settings-card" aria-labelledby="section-patient-wait-time">
        <div className="settings-card-header">
          <div className="settings-card-icon-box" aria-hidden="true">
            <Clock size={20} />
          </div>
          <div className="settings-card-titles">
            <h2 id="section-patient-wait-time">Applicant Wait Time</h2>
            <p>Configure the maximum estimated wait time shown to applicants on ticket slips and screens.</p>
          </div>
        </div>

        <div className="settings-wait-time-row">
          {/* Left Column: Range Slider */}
          <div className="settings-wait-slider-col">
            <div className="settings-wait-slider-labels">
              <label htmlFor="max-wait-slider" className="settings-slider-title">
                Estimated wait display cap
              </label>
            </div>
            <input
              id="max-wait-slider"
              type="range"
              className="settings-slider-control"
              min="5"
              max="120"
              step="5"
              value={currentMaxWait}
              onChange={(e) => handleWaitTimeChange(e.target.value)}
              aria-label="Estimated wait display cap range slider"
            />
            <div className="settings-slider-bound-labels">
              <span>5 min (minimum)</span>
              <span>120 min (maximum)</span>
            </div>
          </div>

          {/* Right Column: Exact Numeric Stepper */}
          <div className="settings-wait-stepper-col">
            <label htmlFor="max-wait-num-input" className="settings-field-label">
              Value
            </label>
            <div className="settings-stepper-input-wrap">
              <input
                id="max-wait-num-input"
                type="number"
                className="settings-stepper-input"
                min="5"
                max="120"
                step="1"
                value={currentMaxWait}
                onChange={(e) => handleWaitTimeChange(e.target.value)}
                aria-label="Estimated wait display cap minutes"
              />
              <span className="settings-stepper-unit">minutes</span>
            </div>
            <span className="settings-field-desc">
              Limits the estimated wait shown to applicants.
            </span>
          </div>
        </div>
      </section>
    </div>
  );
};

export default GeneralSettings;