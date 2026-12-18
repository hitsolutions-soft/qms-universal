import React, { useState } from 'react';
import { 
  Palette, 
  Sliders, 
  Check, 
  RotateCcw, 
  Sparkles, 
  Type, 
  Box, 
  Maximize2, 
  Layers 
} from 'lucide-react';
import ThemePreview from '../previews/ThemePreview';
import PatientCounterThemeSettings from './PatientCounterThemeSettings';

const ThemeSettings = ({ settings, onSettingsChange, setHasUnsavedChanges, onPatientThemeCommitted }) => {
  const [activeTab, setActiveTab] = useState('templates');

  const themeTemplates = {
    modern: {
      name: 'Modern Sky Blue',
      primaryColor: '#0284c7',
      secondaryColor: '#0f172a',
      backgroundColor: '#f8fafc',
      accentColor: '#10b981',
      fontFamily: 'Inter',
      description: 'Clean modern sky blue theme with crisp high contrast'
    },
    healthcare: {
      name: 'Service Emerald',
      primaryColor: '#059669',
      secondaryColor: '#1e293b',
      backgroundColor: '#f0fdf4',
      accentColor: '#f59e0b',
      fontFamily: 'Inter',
      description: 'Calming emerald green palette designed for welcoming service centers'
    },
    corporate: {
      name: 'Corporate Navy Slate',
      primaryColor: '#1e293b',
      secondaryColor: '#334155',
      backgroundColor: '#f8fafc',
      accentColor: '#0284c7',
      fontFamily: 'Inter',
      description: 'Authoritative dark slate palette for executive offices & branches'
    },
    emergency: {
      name: 'High-Alert Crimson',
      primaryColor: '#dc2626',
      secondaryColor: '#450a0a',
      backgroundColor: '#fef2f2',
      accentColor: '#ef4444',
      fontFamily: 'Roboto',
      description: 'High-visibility crimson palette for urgent & express service desks'
    },
    soothing: {
      name: 'Calm Lavender',
      primaryColor: '#7c3aed',
      secondaryColor: '#2e1065',
      backgroundColor: '#faf5ff',
      accentColor: '#06b6d4',
      fontFamily: 'Segoe UI',
      description: 'Comforting purple palette suited for family & advisory lounges'
    },
    classic: {
      name: 'Classic Service Teal',
      primaryColor: '#0891b2',
      secondaryColor: '#164e63',
      backgroundColor: '#ecfeff',
      accentColor: '#ea580c',
      fontFamily: 'Arial',
      description: 'Traditional turquoise palette with strong legibility on large screens'
    }
  };

  const handleThemeChange = (themeKey, value) => {
    onSettingsChange(prev => ({
      ...prev,
      themes: {
        ...prev.themes,
        [themeKey]: value
      }
    }));
    setHasUnsavedChanges(true);
  };

  const applyTemplate = (template) => {
    onSettingsChange(prev => ({
      ...prev,
      themes: {
        ...prev.themes,
        ...template
      }
    }));
    setHasUnsavedChanges(true);
  };

  const resetToDefault = () => {
    applyTemplate(themeTemplates.modern);
  };

  return (
    <div className="settings-tab-content-root">
      <PatientCounterThemeSettings
        settings={settings}
        onCommitted={onPatientThemeCommitted}
      />
      {/* 1. Header & Mode Switch */}
      <div className="settings-section-card" style={{ padding: '16px 20px 8px 20px' }}>
        <div className="settings-section-header" style={{ marginBottom: 8 }}>
          <div className="section-title-wrap">
            <h2>
              <Palette size={20} color="#0284c7" />
              Theme & Visual Styling
            </h2>
            <p>Select preset brand color palettes or fine-tune typography and elevation</p>
          </div>
          <button 
            type="button"
            className="btn-secondary-action"
            onClick={resetToDefault}
            title="Reset theme to default Modern Sky Blue"
          >
            <RotateCcw size={14} />
            <span>Reset to Default</span>
          </button>
        </div>

        <div className="display-subtabs-bar">
          <button 
            type="button"
            className={`display-subtab-btn ${activeTab === 'templates' ? 'active' : ''}`}
            onClick={() => setActiveTab('templates')}
          >
            <Palette size={15} />
            <span>Predefined Themes ({Object.keys(themeTemplates).length})</span>
          </button>
          <button 
            type="button"
            className={`display-subtab-btn ${activeTab === 'custom' ? 'active' : ''}`}
            onClick={() => setActiveTab('custom')}
          >
            <Sliders size={15} />
            <span>Custom Palette & Typography</span>
          </button>
        </div>
      </div>

      {/* 2. Theme Templates Grid */}
      {activeTab === 'templates' && (
        <div className="settings-section-card">
          <div className="settings-section-header">
            <div className="section-title-wrap">
              <h2>Professionally Tuned Brand Themes</h2>
              <p>Click any template card below to immediately apply its harmonious palette</p>
            </div>
          </div>

          <div className="theme-templates-grid">
            {Object.entries(themeTemplates).map(([key, t]) => {
              const isSelected = settings?.themes?.primaryColor === t.primaryColor;
              return (
                <div 
                  key={key}
                  className={`theme-template-card ${isSelected ? 'active' : ''}`}
                  onClick={() => applyTemplate(t)}
                  role="button"
                  tabIndex={0}
                  aria-pressed={isSelected}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      applyTemplate(t);
                    }
                  }}
                >
                  <div 
                    className="theme-banner-preview"
                    style={{ background: `linear-gradient(135deg, ${t.primaryColor} 0%, ${t.secondaryColor} 100%)` }}
                  >
                    <div className="theme-palette-swatches">
                      <div className="theme-swatch-circle" style={{ backgroundColor: t.primaryColor }} />
                      <div className="theme-swatch-circle" style={{ backgroundColor: t.secondaryColor }} />
                      <div className="theme-swatch-circle" style={{ backgroundColor: t.accentColor }} />
                    </div>
                  </div>

                  <div className="theme-info-box">
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                      <h4>{t.name}</h4>
                      {isSelected && (
                        <span style={{ fontSize: '0.72rem', color: '#0284c7', fontWeight: 700, display: 'flex', alignItems: 'center', gap: 3 }}>
                          <Check size={12} /> Active
                        </span>
                      )}
                    </div>
                    <p>{t.description}</p>
                    <div style={{ fontSize: '0.7rem', color: '#94a3b8', marginTop: 4 }}>
                      Font: {t.fontFamily}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* 3. Custom Color & Typography Tokens */}
      {activeTab === 'custom' && (
        <div className="settings-section-card">
          <div className="settings-section-header">
            <div className="section-title-wrap">
              <h2>Custom Brand Palette & Typography Tokens</h2>
              <p>Customize individual CSS color tokens and responsive typography scales</p>
            </div>
          </div>

          <div className="settings-grid-2col">
            {/* Primary Brand Color */}
            <div className="setting-item-card">
              <div className="setting-card-icon">
                <Palette size={18} />
              </div>
              <div className="setting-card-body">
                <label className="setting-field-label">Primary Brand Color</label>
                <div className="color-picker-input-group">
                  <input
                    type="color"
                    className="color-swatch-box"
                    value={settings.themes?.primaryColor || '#0284c7'}
                    onChange={(e) => handleThemeChange('primaryColor', e.target.value)}
                  />
                  <input
                    type="text"
                    className="form-input-text color-hex-input"
                    value={settings.themes?.primaryColor || '#0284c7'}
                    onChange={(e) => handleThemeChange('primaryColor', e.target.value)}
                  />
                </div>
                <div className="setting-field-desc">Main brand color for primary CTA buttons and headers.</div>
              </div>
            </div>

            {/* Secondary Color */}
            <div className="setting-item-card">
              <div className="setting-card-icon accent-indigo">
                <Palette size={18} />
              </div>
              <div className="setting-card-body">
                <label className="setting-field-label">Secondary Slate Color</label>
                <div className="color-picker-input-group">
                  <input
                    type="color"
                    className="color-swatch-box"
                    value={settings.themes?.secondaryColor || '#0f172a'}
                    onChange={(e) => handleThemeChange('secondaryColor', e.target.value)}
                  />
                  <input
                    type="text"
                    className="form-input-text color-hex-input"
                    value={settings.themes?.secondaryColor || '#0f172a'}
                    onChange={(e) => handleThemeChange('secondaryColor', e.target.value)}
                  />
                </div>
                <div className="setting-field-desc">Text and dark border accents throughout the application.</div>
              </div>
            </div>

            {/* Background Color */}
            <div className="setting-item-card">
              <div className="setting-card-icon accent-emerald">
                <Box size={18} />
              </div>
              <div className="setting-card-body">
                <label className="setting-field-label">Base Background Color</label>
                <div className="color-picker-input-group">
                  <input
                    type="color"
                    className="color-swatch-box"
                    value={settings.themes?.backgroundColor || '#f8fafc'}
                    onChange={(e) => handleThemeChange('backgroundColor', e.target.value)}
                  />
                  <input
                    type="text"
                    className="form-input-text color-hex-input"
                    value={settings.themes?.backgroundColor || '#f8fafc'}
                    onChange={(e) => handleThemeChange('backgroundColor', e.target.value)}
                  />
                </div>
                <div className="setting-field-desc">App and card canvas background tone.</div>
              </div>
            </div>

            {/* Accent Color */}
            <div className="setting-item-card">
              <div className="setting-card-icon accent-amber">
                <Sparkles size={18} />
              </div>
              <div className="setting-card-body">
                <label className="setting-field-label">Highlight / Accent Color</label>
                <div className="color-picker-input-group">
                  <input
                    type="color"
                    className="color-swatch-box"
                    value={settings.themes?.accentColor || '#10b981'}
                    onChange={(e) => handleThemeChange('accentColor', e.target.value)}
                  />
                  <input
                    type="text"
                    className="form-input-text color-hex-input"
                    value={settings.themes?.accentColor || '#10b981'}
                    onChange={(e) => handleThemeChange('accentColor', e.target.value)}
                  />
                </div>
                <div className="setting-field-desc">Color for success badges and notification indicators.</div>
              </div>
            </div>

            {/* Font Family */}
            <div className="setting-item-card">
              <div className="setting-card-icon accent-purple">
                <Type size={18} />
              </div>
              <div className="setting-card-body">
                <label className="setting-field-label">System Typography Font</label>
                <select
                  className="form-input-select"
                  value={settings.themes?.fontFamily || 'Inter'}
                  onChange={(e) => handleThemeChange('fontFamily', e.target.value)}
                >
                  <option value="Inter">Inter (Recommended Clean Modern)</option>
                  <option value="Segoe UI">Segoe UI (Windows Native)</option>
                  <option value="Roboto">Roboto (Google Material)</option>
                  <option value="Open Sans">Open Sans (High Legibility)</option>
                  <option value="Helvetica">Helvetica / Arial</option>
                </select>
                <div className="setting-field-desc">Global typeface applied across all client screens.</div>
              </div>
            </div>

            {/* Border Radius */}
            <div className="setting-item-card">
              <div className="setting-card-icon">
                <Maximize2 size={18} />
              </div>
              <div className="setting-card-body">
                <label className="setting-field-label">Interface Corner Radius</label>
                <select
                  className="form-input-select"
                  value={settings.themes?.borderRadius || 'medium'}
                  onChange={(e) => handleThemeChange('borderRadius', e.target.value)}
                >
                  <option value="none">None (0px - Sharp Enterprise)</option>
                  <option value="small">Small (4px)</option>
                  <option value="medium">Medium (8px - Standard)</option>
                  <option value="large">Large (12px - Modern Soft)</option>
                  <option value="full">Full Rounded (Pill)</option>
                </select>
                <div className="setting-field-desc">Corner curviness for buttons, badges, and cards.</div>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* 4. Live Theme Preview */}
      <div className="settings-section-card">
        <ThemePreview settings={settings} />
      </div>
    </div>
  );
};

export default ThemeSettings;