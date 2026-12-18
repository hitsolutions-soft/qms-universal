import {qmsReceiptCalibrationFields} from '../../../utils/receiptCalibration';
import React, { useState, useEffect, useCallback, useRef } from 'react';
import {
  Printer,
  RotateCcw,
  Save,
  CheckCircle2,
  AlertCircle,
  Eye,
  Sliders,
  Type,
  AlignLeft,
  AlignCenter,
  AlignRight,
  FileText,
  Building2,
  Calendar,
  Sparkles,
  HelpCircle,
  RefreshCw,
  Image as ImageIcon
} from 'lucide-react';
import { apiService } from '../../../services/apiService';
import { dispenserService } from '../../../services/dispenserService';
import { isBrowserBridgeAvailable, printViaBrowserBridge } from '../../../utils/browserPrintBridge';
import { resolveDispenserPrintSettings, PRINT_MODES } from '../../../utils/printRouting';

const DEFAULT_SETTINGS = {
  template: 'standard',
  paperWidth: '80mm',
  orgName: '',
  showLogo: true,
  customLogoUrl: '',
  logoMaxHeight: 40,
  ticketFontSize: 44,
  departmentFontSize: 13,
  showDepartment: true,
  showDateTime: true,
  dateTimeFormat: 'standard',
  alignment: 'center',
  contentSpacing: 'normal',
  customHeader: '',
  customFooter: '',
  showFooter: true,
  showWaitingInfo: true,
  showQrTracking: true,
  borderStyle: 'dashed'
};

const ReceiptSettings = ({ settings, onSettingsChange, setHasUnsavedChanges, setMessage, addToast }) => {
  const [customization, setCustomization] = useState(DEFAULT_SETTINGS);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [previewHtml, setPreviewHtml] = useState('');
  const [previewLoading, setPreviewLoading] = useState(false);
  const [availablePrinters, setAvailablePrinters] = useState([]);
  const [selectedPrinter, setSelectedPrinter] = useState('');
  const [dispensers, setDispensers] = useState([]);
  const [selectedDispenserId, setSelectedDispenserId] = useState('');
  const previewDebounceRef = useRef(null);

  const notify = useCallback((msg, type = 'info') => {
    if (typeof addToast === 'function') {
      addToast(msg, type);
    } else if (typeof setMessage === 'function') {
      setMessage(msg);
      setTimeout(() => setMessage(''), 4000);
    }
  }, [addToast, setMessage]);

  // Load current receipt customization settings
  const loadReceiptSettings = useCallback(async () => {
    try {
      setLoading(true);
      const res = await apiService.get('/receipt-templates/settings');
      if (res && res.success && res.customization) {
        setCustomization(prev => ({
          ...DEFAULT_SETTINGS,
          ...res.customization,
          orgName: res.customization.orgName !== undefined ? res.customization.orgName : (settings?.hospitalName || '')
        }));
      }
    } catch (err) {
      console.warn('Could not load receipt settings from endpoint, using defaults:', err.message);
      // Fallback from system settings
      const rawDisp = settings?.dispenserSettings || settings?.dispenser_settings || {};
      if (rawDisp.receiptCustomization) {
        setCustomization(prev => ({
          ...DEFAULT_SETTINGS,
          ...rawDisp.receiptCustomization
        }));
      }
    } finally {
      setLoading(false);
    }
  }, [settings]);

  // Load configured / available printers
  const loadPrinters = useCallback(async () => {
    try {
      const res = await apiService.get('/printers');
      const list = res?.printers || (Array.isArray(res) ? res : []);
      setAvailablePrinters(list);
    } catch (_) {
      // Printers list endpoint optional
    }
  }, []);

  // Load dispensers list for hardware test print routing
  const loadDispensers = useCallback(async () => {
    try {
      const res = await dispenserService.getAllDispensers();
      const list = res?.dispensers || (Array.isArray(res) ? res : []);
      setDispensers(list);
    } catch (err) {
      console.warn('Could not load dispensers list:', err.message);
    }
  }, []);

  useEffect(() => {
    loadReceiptSettings();
    loadPrinters();
    loadDispensers();
  }, [loadReceiptSettings, loadPrinters, loadDispensers]);

  // Fetch server-rendered preview HTML
  const refreshPreview = useCallback(async (currentCustomization) => {
    try {
      setPreviewLoading(true);
      const res = await apiService.post('/receipt-templates/preview', {
        customization: currentCustomization,
        paperWidth: currentCustomization.paperWidth,
        receiptTemplate: currentCustomization.template,
        ticketNumber: 'A001',
        departmentName: 'General Services',
        departmentCode: 'A',
        isTestPrint: true
      });
      if (res && res.success && res.html) {
        setPreviewHtml(res.html);
      }
    } catch (err) {
      console.warn('Receipt preview generation error:', err.message);
    } finally {
      setPreviewLoading(false);
    }
  }, []);

  // Debounced preview update on customization change
  useEffect(() => {
    if (previewDebounceRef.current) {
      clearTimeout(previewDebounceRef.current);
    }
    previewDebounceRef.current = setTimeout(() => {
      refreshPreview(customization);
    }, 250);
    return () => {
      if (previewDebounceRef.current) clearTimeout(previewDebounceRef.current);
    };
  }, [customization, refreshPreview]);

  const handleChange = (field, value) => {
    setCustomization(prev => {
      const updated = { ...prev, [field]: value };
      return updated;
    });
    if (typeof setHasUnsavedChanges === 'function') {
      setHasUnsavedChanges(true);
    }
  };

  const handleSave = async () => {
    try {
      setSaving(true);
      const res = await apiService.put('/receipt-templates/settings', customization);
      if (res && res.success) {
        notify('Receipt template settings saved successfully!', 'success');
        if (typeof setHasUnsavedChanges === 'function') {
          setHasUnsavedChanges(false);
        }
        // Update parent settings state if available
        if (typeof onSettingsChange === 'function') {
          onSettingsChange(prev => ({
            ...prev,
            dispenserSettings: {
              ...(prev.dispenserSettings || {}),
              receiptCustomization: customization,
              paperWidth: customization.paperWidth,
              receiptTemplate: customization.template
            }
          }));
        }
      } else {
        notify(res?.error || 'Failed to save receipt settings', 'error');
      }
    } catch (err) {
      notify(err.message || 'Error saving receipt settings', 'error');
    } finally {
      setSaving(false);
    }
  };

  const handleReset = async () => {
    if (!window.confirm('Are you sure you want to reset all receipt customization to factory defaults?')) {
      return;
    }
    try {
      setSaving(true);
      const res = await apiService.post('/receipt-templates/reset', {});
      if (res && res.success) {
        setCustomization(DEFAULT_SETTINGS);
        notify('Receipt customization reset to factory defaults', 'success');
        if (typeof setHasUnsavedChanges === 'function') {
          setHasUnsavedChanges(false);
        }
      }
    } catch (err) {
      notify(err.message || 'Error resetting receipt template', 'error');
    } finally {
      setSaving(false);
    }
  };

  const handleTestPrint = async () => {
    try {
      setTesting(true);

      if (selectedDispenserId) {
        const dispenser = dispensers.find(
          d => String(d.id) === String(selectedDispenserId) || d.dispenserId === selectedDispenserId
        );

        if (!dispenser) {
          notify('Selected dispenser was not found. Please choose a valid dispenser or Direct Server Host.', 'error');
          return;
        }

        const printSettings = resolveDispenserPrintSettings(dispenser.settings || {});
        notify(`Submitting hardware test print for dispenser "${dispenser.name || dispenser.dispenserName || dispenser.dispenserId}" (${printSettings.printMode || 'server_printer'})...`, 'info');

        const res = await apiService.post('/receipt-templates/test-print', {
          dispenserId: dispenser.dispenserId || dispenser.id,
          printerName: selectedPrinter || undefined,
          customization
        });

        if (res && res.success) {
          notify(res.message || `Hardware test receipt submitted to "${res.printerName || 'dispenser'}"!`, 'success');
        } else {
          notify(res?.error || 'Test print rejected by dispenser pipeline', 'error');
        }
        return;
      }

      // Direct Server Host Spooler (no dispenser selected)
      notify('Submitting hardware test receipt to server spooler...', 'info');
      const res = await apiService.post('/receipt-templates/test-print', {
        printerName: selectedPrinter || undefined,
        customization
      });
      if (res && res.success) {
        notify(res.message || `Hardware test receipt submitted to "${res.printerName || 'Spooler'}"!`, 'success');
      } else {
        notify(res?.error || 'Test print was rejected by spooler pipeline', 'error');
      }
    } catch (err) {
      notify(err.message || 'Test print failed', 'error');
    } finally {
      setTesting(false);
    }
  };

  if (loading) {
    return (
      <div className="settings-section-card" style={{ padding: '40px', textAlign: 'center' }}>
        <RefreshCw size={28} className="spin-animation" style={{ margin: '0 auto 12px auto', color: '#0284c7' }} />
        <p style={{ color: '#64748b', fontSize: '14px' }}>Loading receipt template settings...</p>
      </div>
    );
  }

  return (
    <div className="receipt-settings-container">
      {/* Top Header & Actions Bar */}
      <div className="settings-section-card" style={{ marginBottom: '20px' }}>
        <div className="settings-section-header" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '12px' }}>
          <div className="section-title-wrap">
            <h2 style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '18px', fontWeight: '700', color: '#0f172a' }}>
              <Printer size={22} color="#0284c7" />
              Customizable Ticket Receipts
            </h2>
            <p style={{ color: '#64748b', fontSize: '13px', margin: '4px 0 0 0' }}>
              Admin-controlled thermal slip formatting for 58mm and 80mm ESC/POS hardware receipt printers.
            </p>
          </div>
          <div style={{ display: 'flex', gap: '10px', alignItems: 'center' }}>
            <button
              id="reset-receipt-btn"
              type="button"
              className="btn btn-secondary"
              onClick={handleReset}
              disabled={saving || testing}
              title="Reset receipt styling back to factory default"
              style={{ display: 'flex', alignItems: 'center', gap: '6px', padding: '8px 14px', borderRadius: '6px', fontSize: '13px' }}
            >
              <RotateCcw size={14} />
              Reset Defaults
            </button>
            <button
              id="test-print-receipt-btn"
              type="button"
              className="btn btn-secondary"
              onClick={handleTestPrint}
              disabled={saving || testing}
              title="Dispatch test print job to Windows spooler"
              style={{ display: 'flex', alignItems: 'center', gap: '6px', padding: '8px 14px', borderRadius: '6px', fontSize: '13px', background: '#f8fafc', borderColor: '#cbd5e1', color: '#334155' }}
            >
              <Printer size={14} color="#0284c7" />
              {testing ? 'Sending...' : 'Test Print'}
            </button>
            <button
              id="save-receipt-settings-btn"
              type="button"
              className="btn btn-primary"
              onClick={handleSave}
              disabled={saving || testing}
              style={{ display: 'flex', alignItems: 'center', gap: '6px', padding: '8px 16px', borderRadius: '6px', fontSize: '13px', background: '#0284c7', color: '#fff', fontWeight: '600' }}
            >
              <Save size={14} />
              {saving ? 'Saving...' : 'Save Settings'}
            </button>
          </div>
        </div>
      </div>

      {/* Main Two-Column Layout: Controls on Left, Live Thermal Preview on Right */}
      <div style={{ display: 'grid', gridTemplateColumns: 'minmax(340px, 1.2fr) minmax(300px, 0.8fr)', gap: '20px', alignItems: 'start' }}>
        
        {/* LEFT COLUMN: CONTROLS */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>

          {/* Paper Width & Base Layout Template */}
          <div className="settings-section-card" style={{ padding: '16px', background: '#fff', borderRadius: '8px', border: '1px solid #e2e8f0' }}>
            <h3 style={{ fontSize: '14px', fontWeight: '700', marginBottom: '14px', color: '#1e293b', display: 'flex', alignItems: 'center', gap: '6px' }}>
              <FileText size={16} color="#0284c7" />
              Paper & Base Layout
            </h3>

            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '14px' }}>
              {/* Paper Width */}
              <div>
                <label className="setting-field-label" style={{ fontWeight: '600', fontSize: '12px', display: 'block', marginBottom: '6px' }}>
                  Thermal Paper Width
                </label>
                <div style={{ display: 'flex', gap: '8px' }}>
                  {['80mm', '58mm'].map(width => (
                    <button
                      key={width}
                      type="button"
                      id={`paper-width-btn-${width}`}
                      onClick={() => handleChange('paperWidth', width)}
                      style={{
                        flex: 1,
                        padding: '8px',
                        borderRadius: '6px',
                        border: customization.paperWidth === width ? '2px solid #0284c7' : '1px solid #cbd5e1',
                        background: customization.paperWidth === width ? '#f0f9ff' : '#fff',
                        fontWeight: customization.paperWidth === width ? '700' : '500',
                        color: customization.paperWidth === width ? '#0369a1' : '#475569',
                        cursor: 'pointer'
                      }}
                    >
                      {width} {width === '80mm' ? '(Standard)' : '(Compact)'}
                    </button>
                  ))}
                </div>
                <span className="setting-field-desc" style={{ fontSize: '11px', color: '#64748b', marginTop: '4px', display: 'block' }}>
                  Standard thermal roll is 80mm. 58mm fits mini POS printers.
                </span>
              </div>

              {/* Base Layout Template */}
              <div>
                <label className="setting-field-label" style={{ fontWeight: '600', fontSize: '12px', display: 'block', marginBottom: '6px' }}>
                  Base Template Preset
                </label>
                <select
                  id="receipt-base-template-select"
                  className="form-input-select"
                  value={customization.template}
                  onChange={(e) => handleChange('template', e.target.value)}
                  style={{ width: '100%', padding: '8px', borderRadius: '6px', border: '1px solid #cbd5e1', fontSize: '13px' }}
                >
                  <option value="standard">Standard (Balanced header, token, meta)</option>
                  <option value="compact">Compact (Paper-saving minimal slip)</option>
                  <option value="large_number">Large Number (Oversized token digits)</option>
                </select>
                <span className="setting-field-desc" style={{ fontSize: '11px', color: '#64748b', marginTop: '4px', display: 'block' }}>
                  Preset metrics baseline before custom overrides.
                </span>
              </div>
            </div>
          </div>

          {/* Typography, Sizing & Alignment */}
          <div className="settings-section-card" style={{ padding: '16px', background: '#fff', borderRadius: '8px', border: '1px solid #e2e8f0' }}>
            <h3 style={{ fontSize: '14px', fontWeight: '700', marginBottom: '14px', color: '#1e293b', display: 'flex', alignItems: 'center', gap: '6px' }}>
              <Type size={16} color="#0284c7" />
              Typography, Sizing & Alignment
            </h3>

            {qmsReceiptCalibrationFields(React, customization, handleChange)}
            {/* Ticket Number Font Size Slider */}
            <div style={{ marginBottom: '14px' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '4px' }}>
                <label className="setting-field-label" style={{ fontWeight: '600', fontSize: '12px' }}>
                  Ticket Number Font Size
                </label>
                <span style={{ fontSize: '12px', fontWeight: '700', color: '#0284c7', background: '#f0f9ff', padding: '2px 8px', borderRadius: '4px' }}>
                  {customization.ticketFontSize}px
                </span>
              </div>
              <input
                id="ticket-font-size-range"
                type="range"
                min="24"
                max="72"
                step="2"
                value={customization.ticketFontSize}
                onChange={(e) => handleChange('ticketFontSize', parseInt(e.target.value, 10))}
                style={{ width: '100%', accentColor: '#0284c7', cursor: 'pointer' }}
              />
              <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '10px', color: '#94a3b8' }}>
                <span>24px (Small)</span>
                <span>44px (Default)</span>
                <span>72px (Huge)</span>
              </div>
            </div>

            {/* Department Font Size Slider */}
            <div style={{ marginBottom: '14px' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '4px' }}>
                <label className="setting-field-label" style={{ fontWeight: '600', fontSize: '12px' }}>
                  Department Name Font Size
                </label>
                <span style={{ fontSize: '12px', fontWeight: '700', color: '#0284c7', background: '#f0f9ff', padding: '2px 8px', borderRadius: '4px' }}>
                  {customization.departmentFontSize}px
                </span>
              </div>
              <input
                id="department-font-size-range"
                type="range"
                min="10"
                max="22"
                step="1"
                value={customization.departmentFontSize}
                onChange={(e) => handleChange('departmentFontSize', parseInt(e.target.value, 10))}
                style={{ width: '100%', accentColor: '#0284c7', cursor: 'pointer' }}
              />
              <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '10px', color: '#94a3b8' }}>
                <span>10px</span>
                <span>13px (Default)</span>
                <span>22px</span>
              </div>
            </div>

            {/* Alignment & Spacing */}
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '14px' }}>
              {/* Text Alignment */}
              <div>
                <label className="setting-field-label" style={{ fontWeight: '600', fontSize: '12px', display: 'block', marginBottom: '6px' }}>
                  Text Alignment
                </label>
                <div style={{ display: 'flex', gap: '6px' }}>
                  {[
                    { key: 'left', icon: AlignLeft, label: 'Left' },
                    { key: 'center', icon: AlignCenter, label: 'Center' },
                    { key: 'right', icon: AlignRight, label: 'Right' }
                  ].map(item => {
                    const Icon = item.icon;
                    const isActive = customization.alignment === item.key;
                    return (
                      <button
                        key={item.key}
                        type="button"
                        id={`align-btn-${item.key}`}
                        onClick={() => handleChange('alignment', item.key)}
                        style={{
                          flex: 1,
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                          gap: '4px',
                          padding: '6px 8px',
                          borderRadius: '6px',
                          border: isActive ? '2px solid #0284c7' : '1px solid #cbd5e1',
                          background: isActive ? '#f0f9ff' : '#fff',
                          fontWeight: isActive ? '700' : '500',
                          color: isActive ? '#0369a1' : '#475569',
                          fontSize: '11px',
                          cursor: 'pointer'
                        }}
                      >
                        <Icon size={13} />
                        {item.label}
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Content Spacing */}
              <div>
                <label className="setting-field-label" style={{ fontWeight: '600', fontSize: '12px', display: 'block', marginBottom: '6px' }}>
                  Vertical Spacing
                </label>
                <select
                  id="receipt-content-spacing-select"
                  className="form-input-select"
                  value={customization.contentSpacing}
                  onChange={(e) => handleChange('contentSpacing', e.target.value)}
                  style={{ width: '100%', padding: '8px', borderRadius: '6px', border: '1px solid #cbd5e1', fontSize: '13px' }}
                >
                  <option value="compact">Compact (Saves thermal paper roll)</option>
                  <option value="normal">Normal (Standard balanced spacing)</option>
                  <option value="relaxed">Relaxed (Spacious layout)</option>
                </select>
              </div>
            </div>

            {/* Receipt Border Style */}
            <div style={{ marginTop: '14px' }}>
              <label className="setting-field-label" style={{ fontWeight: '600', fontSize: '12px', display: 'block', marginBottom: '6px' }}>
                Slip Frame Border
              </label>
              <div style={{ display: 'flex', gap: '8px' }}>
                {[
                  { key: 'dashed', label: 'Dashed (POS style)' },
                  { key: 'solid', label: 'Solid Line' },
                  { key: 'none', label: 'None (Borderless)' }
                ].map(b => (
                  <button
                    key={b.key}
                    type="button"
                    onClick={() => handleChange('borderStyle', b.key)}
                    style={{
                      flex: 1,
                      padding: '6px 8px',
                      borderRadius: '6px',
                      border: customization.borderStyle === b.key ? '2px solid #0284c7' : '1px solid #cbd5e1',
                      background: customization.borderStyle === b.key ? '#f0f9ff' : '#fff',
                      fontWeight: customization.borderStyle === b.key ? '700' : '500',
                      color: customization.borderStyle === b.key ? '#0369a1' : '#475569',
                      fontSize: '11px',
                      cursor: 'pointer'
                    }}
                  >
                    {b.label}
                  </button>
                ))}
              </div>
            </div>
          </div>

          {/* Content & Organization Header */}
          <div className="settings-section-card" style={{ padding: '16px', background: '#fff', borderRadius: '8px', border: '1px solid #e2e8f0' }}>
            <h3 style={{ fontSize: '14px', fontWeight: '700', marginBottom: '14px', color: '#1e293b', display: 'flex', alignItems: 'center', gap: '6px' }}>
              <Building2 size={16} color="#0284c7" />
              Organization & Logo
            </h3>

            {/* Organization Name Override */}
            <div style={{ marginBottom: '12px' }}>
              <label className="setting-field-label" style={{ fontWeight: '600', fontSize: '12px', display: 'block', marginBottom: '4px' }}>
                Custom Header Title (Organization Name)
              </label>
              <input
                id="receipt-org-name-input"
                type="text"
                className="form-input-text"
                placeholder={settings?.hospitalName || 'Queue Management System'}
                value={customization.orgName || ''}
                onChange={(e) => handleChange('orgName', e.target.value)}
                maxLength={80}
                style={{ width: '100%', padding: '8px 10px', borderRadius: '6px', border: '1px solid #cbd5e1', fontSize: '13px' }}
              />
              <span className="setting-field-desc" style={{ fontSize: '11px', color: '#64748b', marginTop: '3px', display: 'block' }}>
                Leave blank to automatically use system organization name ({settings?.hospitalName || 'Default'}).
              </span>
            </div>

            {/* Custom Tagline / Subtitle */}
            <div style={{ marginBottom: '12px' }}>
              <label className="setting-field-label" style={{ fontWeight: '600', fontSize: '12px', display: 'block', marginBottom: '4px' }}>
                Subtitle / Header Tagline
              </label>
              <input
                id="receipt-custom-header-input"
                type="text"
                className="form-input-text"
                placeholder="e.g. Outpatient Department or Main Campus"
                value={customization.customHeader || ''}
                onChange={(e) => handleChange('customHeader', e.target.value)}
                maxLength={120}
                style={{ width: '100%', padding: '8px 10px', borderRadius: '6px', border: '1px solid #cbd5e1', fontSize: '13px' }}
              />
            </div>

            {/* Logo Options */}
            <div style={{ display: 'grid', gridTemplateColumns: 'auto 1fr', gap: '14px', alignItems: 'center', marginBottom: '10px' }}>
              <label style={{ display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer', fontSize: '13px', fontWeight: '600', color: '#1e293b' }}>
                <input
                  id="receipt-show-logo-toggle"
                  type="checkbox"
                  checked={customization.showLogo}
                  onChange={(e) => handleChange('showLogo', e.target.checked)}
                  style={{ width: '16px', height: '16px', accentColor: '#0284c7' }}
                />
                Print Logo on Slip
              </label>

              {customization.showLogo && (
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                  <span style={{ fontSize: '12px', color: '#64748b' }}>Logo Max Height:</span>
                  <input
                    type="range"
                    min="15"
                    max="80"
                    step="5"
                    value={customization.logoMaxHeight}
                    onChange={(e) => handleChange('logoMaxHeight', parseInt(e.target.value, 10))}
                    style={{ flex: 1, accentColor: '#0284c7' }}
                  />
                  <span style={{ fontSize: '11px', fontWeight: '700', color: '#0284c7' }}>{customization.logoMaxHeight}px</span>
                </div>
              )}
            </div>
          </div>

          {/* Visibility Toggles, Date/Time & Footer */}
          <div className="settings-section-card" style={{ padding: '16px', background: '#fff', borderRadius: '8px', border: '1px solid #e2e8f0' }}>
            <h3 style={{ fontSize: '14px', fontWeight: '700', marginBottom: '14px', color: '#1e293b', display: 'flex', alignItems: 'center', gap: '6px' }}>
              <Calendar size={16} color="#0284c7" />
              Receipt Sections & Footer
            </h3>

            {/* Toggles Grid */}
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '10px', marginBottom: '14px' }}>
              <label style={{ display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer', fontSize: '12px', color: '#334155' }}>
                <input
                  type="checkbox"
                  checked={customization.showDepartment}
                  onChange={(e) => handleChange('showDepartment', e.target.checked)}
                  style={{ accentColor: '#0284c7' }}
                />
                Print Department Name
              </label>

              <label style={{ display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer', fontSize: '12px', color: '#334155' }}>
                <input
                  type="checkbox"
                  checked={customization.showDateTime}
                  onChange={(e) => handleChange('showDateTime', e.target.checked)}
                  style={{ accentColor: '#0284c7' }}
                />
                Print Date & Time
              </label>

              <label style={{ display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer', fontSize: '12px', color: '#334155' }}>
                <input
                  type="checkbox"
                  checked={customization.showWaitingInfo}
                  onChange={(e) => handleChange('showWaitingInfo', e.target.checked)}
                  style={{ accentColor: '#0284c7' }}
                />
                Print Waiting Count / Time
              </label>

              <label style={{ display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer', fontSize: '12px', color: '#334155' }}>
                <input
                  type="checkbox"
                  checked={customization.showFooter}
                  onChange={(e) => handleChange('showFooter', e.target.checked)}
                  style={{ accentColor: '#0284c7' }}
                />
                Print Footer & Helpline
              </label>

              <label style={{ display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer', fontSize: '12px', color: '#334155', gridColumn: '1 / -1' }}>
                <input
                  type="checkbox"
                  checked={customization.showQrTracking !== false}
                  onChange={(e) => handleChange('showQrTracking', e.target.checked)}
                  style={{ accentColor: '#0284c7' }}
                />
                Print QR Code for Live Queue Tracking &amp; Feedback (when HTTPS Portal URL is configured)
              </label>
            </div>

            {/* Date/Time Format */}
            {customization.showDateTime && (
              <div style={{ marginBottom: '12px' }}>
                <label className="setting-field-label" style={{ fontWeight: '600', fontSize: '12px', display: 'block', marginBottom: '4px' }}>
                  Date & Time Format
                </label>
                <select
                  className="form-input-select"
                  value={customization.dateTimeFormat}
                  onChange={(e) => handleChange('dateTimeFormat', e.target.value)}
                  style={{ width: '100%', padding: '6px 8px', borderRadius: '6px', border: '1px solid #cbd5e1', fontSize: '12px' }}
                >
                  <option value="standard">Standard: Date & Time in 2 columns (e.g. Date: 20-Oct-2026 | Time: 02:45 PM)</option>
                  <option value="compact">Compact: Combined in single centered line</option>
                  <option value="date_only">Date Only</option>
                  <option value="time_only">Time Only</option>
                </select>
              </div>
            )}

            {/* Custom Footer Message */}
            {customization.showFooter && (
              <div>
                <label className="setting-field-label" style={{ fontWeight: '600', fontSize: '12px', display: 'block', marginBottom: '4px' }}>
                  Custom Footer Note (Printed at bottom)
                </label>
                <textarea
                  id="receipt-custom-footer-input"
                  rows={2}
                  className="form-input-textarea"
                  placeholder="e.g. Please retain this slip until your number is called. Thank you."
                  value={customization.customFooter || ''}
                  onChange={(e) => handleChange('customFooter', e.target.value)}
                  maxLength={200}
                  style={{ width: '100%', padding: '6px 8px', borderRadius: '6px', border: '1px solid #cbd5e1', fontSize: '12px', resize: 'vertical' }}
                />
              </div>
            )}
          </div>

          {/* Test Print Target Selection */}
          <div className="settings-section-card" style={{ padding: '14px', background: '#f8fafc', borderRadius: '8px', border: '1px solid #e2e8f0' }}>
            <h4 style={{ fontSize: '13px', fontWeight: '700', marginBottom: '10px', color: '#1e293b', display: 'flex', alignItems: 'center', gap: '6px' }}>
              <Printer size={15} color="#0284c7" />
              Receipt Hardware Test Print Routing
            </h4>

            {/* Dispenser Target Selection */}
            <div style={{ marginBottom: '10px' }}>
              <label className="setting-field-label" style={{ fontWeight: '600', fontSize: '12px', display: 'block', marginBottom: '4px', color: '#334155' }}>
                Select Dispenser or Server Host Spooler:
              </label>
              <select
                id="receipt-test-dispenser-select"
                value={selectedDispenserId}
                onChange={(e) => setSelectedDispenserId(e.target.value)}
                style={{ width: '100%', padding: '7px 10px', borderRadius: '6px', border: '1px solid #cbd5e1', fontSize: '12px', background: '#fff' }}
              >
                <option value="">Direct Server Host Spooler (Central Service)</option>
                {dispensers.map(d => {
                  const dSet = resolveDispenserPrintSettings(d.settings || {});
                  const routeLabel = dSet.printMode === PRINT_MODES.ELECTRON_LOCAL
                    ? 'Electron Local'
                    : dSet.printMode === PRINT_MODES.BROWSER_BRIDGE
                      ? 'Browser Bridge (QZ Tray)'
                      : 'Server Host Spooler';
                  const printerLabel = dSet.printerName ? `Target: ${dSet.printerName}` : 'Default Printer';
                  return (
                    <option key={d.id || d.dispenserId} value={d.dispenserId || d.id}>
                      {d.name || d.dispenserName || d.dispenserId} ({d.dispenserId || d.dispenserCode}) — [{routeLabel} | {printerLabel}]
                    </option>
                  );
                })}
              </select>
            </div>

            {/* If Direct Server Host Spooler is selected, show server printers dropdown */}
            {!selectedDispenserId ? (
              <div style={{ marginBottom: '10px' }}>
                <label className="setting-field-label" style={{ fontWeight: '600', fontSize: '12px', display: 'block', marginBottom: '4px', color: '#334155' }}>
                  Target Server Printer:
                </label>
                <select
                  id="receipt-test-printer-select"
                  value={selectedPrinter}
                  onChange={(e) => setSelectedPrinter(e.target.value)}
                  style={{ width: '100%', padding: '7px 10px', borderRadius: '6px', border: '1px solid #cbd5e1', fontSize: '12px', background: '#fff' }}
                >
                  <option value="">Auto-Detect / Configured System Printer</option>
                  {availablePrinters.map(p => {
                    const name = typeof p === 'string' ? p : (p.name || p.printerName);
                    return <option key={name} value={name}>{name}</option>;
                  })}
                </select>
              </div>
            ) : (
              <div style={{ marginBottom: '10px', padding: '8px 10px', background: '#f1f5f9', borderRadius: '6px', fontSize: '11px', color: '#475569' }}>
                {(() => {
                  const selectedDisp = dispensers.find(d => String(d.id) === String(selectedDispenserId) || d.dispenserId === selectedDispenserId);
                  if (!selectedDisp) return null;
                  const dSet = resolveDispenserPrintSettings(selectedDisp.settings || {});
                  return (
                    <div>
                      <strong>Saved Route:</strong>{' '}
                      <span style={{ color: dSet.printMode === PRINT_MODES.SERVER_PRINTER ? '#0369a1' : '#b45309', fontWeight: '700' }}>
                        {dSet.printMode === PRINT_MODES.ELECTRON_LOCAL ? 'Electron Local Kiosk' : dSet.printMode === PRINT_MODES.BROWSER_BRIDGE ? 'Browser Bridge (QZ Tray)' : 'Server Host Spooler'}
                      </span>
                      <br />
                      <strong>Configured Device:</strong> {dSet.printerName || 'System Default Thermal Printer'}
                      <br />
                      <span style={{ color: '#64748b', fontSize: '10px' }}>
                        {dSet.printMode === PRINT_MODES.ELECTRON_LOCAL
                          ? 'Prints directly to local hardware from the Electron kiosk instance.'
                          : dSet.printMode === PRINT_MODES.BROWSER_BRIDGE
                            ? 'Prints via local QZ Tray browser bridge.'
                            : 'Dispatches job to central Windows print spooler on the server.'}
                      </span>
                    </div>
                  );
                })()}
              </div>
            )}

            <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
              <button
                type="button"
                onClick={handleTestPrint}
                disabled={testing || saving}
                className="btn btn-secondary"
                style={{ padding: '8px 16px', fontSize: '12px', borderRadius: '6px', whiteSpace: 'nowrap', fontWeight: '600', display: 'flex', alignItems: 'center', gap: '6px', background: '#fff' }}
              >
                <Printer size={14} color="#0284c7" />
                {testing ? 'Dispatching...' : 'Print Sample'}
              </button>
              <span style={{ fontSize: '11px', color: '#64748b' }}>
                Sends sample receipt using the selected dispenser's exact saved route and device.
              </span>
            </div>
          </div>

        </div>

        {/* RIGHT COLUMN: LIVE THERMAL RECEIPT PREVIEW */}
        <div style={{ position: 'sticky', top: '20px' }}>
          <div className="settings-section-card" style={{ padding: '16px', background: '#fff', borderRadius: '8px', border: '1px solid #e2e8f0', boxShadow: '0 4px 6px -1px rgba(0, 0, 0, 0.05)' }}>
            
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '12px', paddingBottom: '8px', borderBottom: '1px solid #f1f5f9' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                <Eye size={16} color="#0284c7" />
                <span style={{ fontWeight: '700', fontSize: '13px', color: '#0f172a' }}>Live Receipt Preview</span>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                <span style={{ fontSize: '11px', fontWeight: '600', color: '#0284c7', background: '#f0f9ff', padding: '2px 6px', borderRadius: '4px' }}>
                  {customization.paperWidth}
                </span>
                <span style={{ fontSize: '11px', color: '#64748b', textTransform: 'capitalize' }}>
                  {customization.template.replace('_', ' ')}
                </span>
              </div>
            </div>

            {/* Authentic Thermal Paper Simulator Container */}
            <div
              style={{
                background: '#f1f5f9',
                padding: '20px',
                borderRadius: '8px',
                display: 'flex',
                justifyContent: 'center',
                overflow: 'auto',
                maxHeight: '620px'
              }}
            >
              {/* White Receipt Slip with POS paper styling */}
              <div
                id="receipt-thermal-paper-slip"
                style={{
                  width: customization.paperWidth === '58mm' ? '240px' : '310px',
                  background: '#ffffff',
                  boxShadow: '0 10px 25px -5px rgba(0, 0, 0, 0.1), 0 8px 10px -6px rgba(0, 0, 0, 0.1)',
                  borderRadius: '2px',
                  padding: customization.contentSpacing === 'compact' ? '12px 10px' : (customization.contentSpacing === 'relaxed' ? '20px 16px' : '16px 14px'),
                  fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", Arial, sans-serif',
                  color: '#000000',
                  textAlign: customization.alignment,
                  border: customization.borderStyle === 'dashed' ? '1px dashed #000' : (customization.borderStyle === 'solid' ? '1px solid #000' : 'none'),
                  position: 'relative',
                  transition: 'width 0.2s ease, padding 0.2s ease'
                }}
              >
                {/* Header & Logo */}
                <div style={{ marginBottom: '6px', textAlign: customization.alignment }}>
                  {customization.showLogo && (
                    <div style={{
                      margin: customization.alignment === 'center' ? '0 auto 6px auto' : (customization.alignment === 'right' ? '0 0 6px auto' : '0 auto 6px 0'),
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: customization.alignment === 'center' ? 'center' : (customization.alignment === 'right' ? 'flex-end' : 'flex-start'),
                      color: '#0f172a'
                    }}>
                      {settings?.hospitalLogo && !customization.customLogoUrl ? (
                        <img
                          src={settings.hospitalLogo.startsWith('http') ? settings.hospitalLogo : `${apiService.getBaseUrl()}${settings.hospitalLogo}`}
                          alt=""
                          style={{
                            maxHeight: `${customization.logoMaxHeight}px`,
                            maxWidth: '90%',
                            filter: 'grayscale(100%) contrast(1.2)'
                          }}
                          onError={(e) => { e.target.style.display = 'none'; }}
                        />
                      ) : (
                        <div style={{
                          border: '1px solid #000',
                          padding: '3px 8px',
                          fontSize: '10px',
                          fontWeight: '800',
                          letterSpacing: '1px',
                          textTransform: 'uppercase'
                        }}>
                          [ ORGANIZATION LOGO ]
                        </div>
                      )}
                    </div>
                  )}

                  <div style={{ fontSize: '14px', fontWeight: '800', textTransform: 'uppercase', lineHeight: '1.2' }}>
                    {customization.orgName || settings?.hospitalName || 'Queue Management System'}
                  </div>

                  {customization.customHeader && (
                    <div style={{ fontSize: '11px', fontWeight: '600', marginTop: '2px' }}>
                      {customization.customHeader}
                    </div>
                  )}

                  <div style={{ fontSize: '10px', fontWeight: '800', background: '#000', color: '#fff', padding: '2px 4px', margin: '6px 0', letterSpacing: '1px', textAlign: 'center' }}>
                    SAMPLE PREVIEW SLIP
                  </div>
                </div>

                {/* Divider */}
                <div style={{ borderTop: '1px dashed #000', margin: customization.contentSpacing === 'compact' ? '4px 0' : '8px 0' }}></div>

                {/* Ticket Number */}
                <div style={{
                  fontSize: `${customization.ticketFontSize}px`,
                  fontWeight: '900',
                  letterSpacing: '2px',
                  lineHeight: '1.05',
                  margin: customization.contentSpacing === 'compact' ? '4px 0' : '8px 0',
                  fontFamily: '"Courier New", Consolas, monospace',
                  textAlign: customization.alignment
                }}>
                  A001
                </div>

                {/* Department Name */}
                {customization.showDepartment && (
                  <div style={{
                    fontSize: `${customization.departmentFontSize}px`,
                    fontWeight: '700',
                    textTransform: 'uppercase',
                    margin: customization.contentSpacing === 'compact' ? '2px 0' : '4px 0',
                    textAlign: customization.alignment
                  }}>
                    General Services
                  </div>
                )}

                {/* Date & Time */}
                {customization.showDateTime && (
                  <>
                    <div style={{ borderTop: '1px dashed #000', margin: customization.contentSpacing === 'compact' ? '4px 0' : '8px 0' }}></div>
                    <div style={{
                      display: 'flex',
                      justifyContent: customization.dateTimeFormat === 'compact' || customization.alignment === 'center' ? 'space-between' : (customization.alignment === 'right' ? 'flex-end' : 'flex-start'),
                      gap: '8px',
                      fontSize: '10px',
                      fontWeight: '600'
                    }}>
                      {customization.dateTimeFormat !== 'time_only' && (
                        <span>Date: 20-Oct-2026</span>
                      )}
                      {customization.dateTimeFormat !== 'date_only' && (
                        <span>Time: 02:45 PM</span>
                      )}
                    </div>
                  </>
                )}

                {/* Waiting Queue Info */}
                {customization.showWaitingInfo && (
                  <div style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    fontSize: '10px',
                    fontWeight: '600',
                    marginTop: '4px'
                  }}>
                    <span>Waiting: <strong>3</strong></span>
                    <span>Est. wait: <strong>~12 min</strong></span>
                  </div>
                )}

                {/* Notice Message */}
                <div style={{ borderTop: '1px dashed #000', margin: customization.contentSpacing === 'compact' ? '4px 0' : '8px 0' }}></div>
                <div style={{ fontSize: '9px', fontWeight: '600', lineHeight: '1.3', textAlign: customization.alignment }}>
                  Please watch the display screen and wait for your ticket to be called.
                </div>

                {/* Footer Section */}
                {customization.showFooter && (
                  <div style={{ marginTop: '8px', fontSize: '9px', color: '#333', textAlign: customization.alignment }}>
                    {settings?.hospitalContact && (
                      <div style={{ marginBottom: '2px' }}>Helpline: {settings.hospitalContact}</div>
                    )}
                    {customization.customFooter && (
                      <div style={{ fontWeight: '600', color: '#000', margin: '4px 0' }}>
                        {customization.customFooter}
                      </div>
                    )}
                    <div style={{ color: '#555', marginTop: '2px' }}>QMS Dispenser</div>
                    <div style={{ fontSize: '8px', color: '#777', textTransform: 'uppercase', letterSpacing: '0.5px', marginTop: '2px', textAlign: 'center' }}>
                      {customization.template} · {customization.paperWidth}
                    </div>
                  </div>
                )}

                {/* Serrated Cut Line Visual Indicator at Bottom */}
                <div style={{
                  position: 'absolute',
                  bottom: '-8px',
                  left: 0,
                  width: '100%',
                  height: '8px',
                  background: 'repeating-linear-gradient(45deg, #cbd5e1, #cbd5e1 3px, transparent 3px, transparent 6px)',
                  opacity: 0.5
                }}></div>
              </div>
            </div>

            <div style={{ textAlign: 'center', marginTop: '10px', fontSize: '11px', color: '#64748b' }}>
              Live visual thermal rendering. Spooler formatting strictly matches this layout.
            </div>
          </div>
        </div>

      </div>
    </div>
  );
};

export default ReceiptSettings;
