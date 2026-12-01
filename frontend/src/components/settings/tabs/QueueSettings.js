import React from 'react';
import { 
  ListOrdered, 
  PhoneCall, 
  Volume2, 
  Tv, 
  ArrowDownUp, 
  AlertCircle, 
  Sparkles, 
  ShieldAlert, 
  Zap, 
  UserCheck, 
  Baby, 
  Users 
} from 'lucide-react';

const QueueSettings = ({ settings, onInputChange }) => {
  const priorityRulesOptions = [
    {
      value: 'emergency,priority,senior,child,normal',
      label: 'Emergency → Priority → Senior → Child → Normal (Standard Clinical)',
      tiers: [
        { name: 'Emergency', cls: 'emergency', icon: ShieldAlert },
        { name: 'Priority', cls: 'priority', icon: Zap },
        { name: 'Senior Citizen', cls: 'senior', icon: UserCheck },
        { name: 'Pediatric', cls: 'child', icon: Baby },
        { name: 'Standard', cls: 'normal', icon: Users }
      ]
    },
    {
      value: 'priority,emergency,senior,child,normal',
      label: 'Priority → Emergency → Senior → Child → Normal',
      tiers: [
        { name: 'Priority', cls: 'priority', icon: Zap },
        { name: 'Emergency', cls: 'emergency', icon: ShieldAlert },
        { name: 'Senior Citizen', cls: 'senior', icon: UserCheck },
        { name: 'Pediatric', cls: 'child', icon: Baby },
        { name: 'Standard', cls: 'normal', icon: Users }
      ]
    },
    {
      value: 'senior,emergency,priority,child,normal',
      label: 'Senior → Emergency → Priority → Child → Normal (Geriatric Focus)',
      tiers: [
        { name: 'Senior Citizen', cls: 'senior', icon: UserCheck },
        { name: 'Emergency', cls: 'emergency', icon: ShieldAlert },
        { name: 'Priority', cls: 'priority', icon: Zap },
        { name: 'Pediatric', cls: 'child', icon: Baby },
        { name: 'Standard', cls: 'normal', icon: Users }
      ]
    },
    {
      value: 'child,senior,emergency,priority,normal',
      label: 'Child → Senior → Emergency → Priority → Normal (Maternal & Child Focus)',
      tiers: [
        { name: 'Pediatric', cls: 'child', icon: Baby },
        { name: 'Senior Citizen', cls: 'senior', icon: UserCheck },
        { name: 'Emergency', cls: 'emergency', icon: ShieldAlert },
        { name: 'Priority', cls: 'priority', icon: Zap },
        { name: 'Standard', cls: 'normal', icon: Users }
      ]
    }
  ];

  const currentRule = priorityRulesOptions.find(r => r.value === settings.priorityRules) || priorityRulesOptions[0];

  return (
    <div className="settings-tab-content-root">
      {/* 1. Queue Flow Automation */}
      <div className="settings-section-card">
        <div className="settings-section-header">
          <div className="section-title-wrap">
            <h2>
              <ListOrdered size={20} color="#0284c7" />
              Applicant Calling & Queue Automation
            </h2>
            <p>Configure automated queuing behaviors, sound triggers, and screen alert integrations</p>
          </div>
        </div>

        <div className="settings-grid-2col">
          {/* Auto-Call Next Applicant */}
          <div className="setting-item-card">
            <div className="setting-card-icon accent-emerald">
              <PhoneCall size={18} />
            </div>
            <div className="setting-card-body">
              <label className="custom-toggle-wrap">
                <span className="setting-field-label">Auto-Call Next Applicant</span>
                <span className="custom-switch">
                  <input
                    type="checkbox"
                    checked={!!settings.autoCall}
                    onChange={(e) => onInputChange('autoCall', e.target.checked)}
                  />
                  <span className="custom-slider-round" />
                </span>
              </label>
              <div className="setting-field-desc">
                When enabled, completing an applicant consultation at any counter automatically pulls and calls the next queued token.
              </div>
            </div>
          </div>

          {/* Sound Notifications */}
          <div className="setting-item-card">
            <div className="setting-card-icon accent-amber">
              <Volume2 size={18} />
            </div>
            <div className="setting-card-body">
              <label className="custom-toggle-wrap">
                <span className="setting-field-label">Audible Chime Notifications</span>
                <span className="custom-switch">
                  <input
                    type="checkbox"
                    checked={!!settings.soundNotifications}
                    onChange={(e) => onInputChange('soundNotifications', e.target.checked)}
                  />
                  <span className="custom-slider-round" />
                </span>
              </label>
              <div className="setting-field-desc">
                Play an attention chime tone whenever a counter calls, recalls, or transfers an applicant token.
              </div>
            </div>
          </div>

          {/* Display Announcements */}
          <div className="setting-item-card">
            <div className="setting-card-icon accent-purple">
              <Tv size={18} />
            </div>
            <div className="setting-card-body">
              <label className="custom-toggle-wrap">
                <span className="setting-field-label">Waiting Screen Announcements</span>
                <span className="custom-switch">
                  <input
                    type="checkbox"
                    checked={!!settings.displayAnnouncements}
                    onChange={(e) => onInputChange('displayAnnouncements', e.target.checked)}
                  />
                  <span className="custom-slider-round" />
                </span>
              </label>
              <div className="setting-field-desc">
                Broadcast live flash banners and call popups on waiting area TVs when tickets are invoked.
              </div>
            </div>
          </div>

          {/* Counter Queue Capacity Limit */}
          <div className="setting-item-card">
            <div className="setting-card-icon accent-indigo">
              <ListOrdered size={18} />
            </div>
            <div className="setting-card-body">
              <label htmlFor="counter-queue-limit-input" className="setting-field-label">
                Counter Queue Display Depth
              </label>
              <div className="input-with-unit-wrap">
                <input
                  id="counter-queue-limit-input"
                  type="number"
                  className="form-input-text"
                  min="3"
                  max="25"
                  value={settings?.counterScreen?.queueLimit || 8}
                  onChange={(e) => onInputChange('counterScreen.queueLimit', parseInt(e.target.value, 10) || 8)}
                />
                <span className="input-unit-badge">tickets</span>
              </div>
              <div className="setting-field-desc">
                Maximum number of upcoming waiting tokens visible on individual doctor & counter consoles.
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* 2. Priority Rules & Calling Hierarchy */}
      <div className="settings-section-card">
        <div className="settings-section-header">
          <div className="section-title-wrap">
            <h2>
              <ArrowDownUp size={20} color="#0284c7" />
              Applicant Priority Calling Hierarchy
            </h2>
            <p>Control the algorithmic order in which triage and special categories bypass standard queues</p>
          </div>
        </div>

        <div className="setting-item-card full-width" style={{ flexDirection: 'column', gap: 14 }}>
          <div className="setting-card-label-row">
            <label htmlFor="priority-rules-select" className="setting-field-label">
              Priority Calling Sequence Order
            </label>
            <span style={{ fontSize: '0.74rem', color: '#059669', fontWeight: 600 }}>
              Active Rule: {currentRule.tiers[0].name} First
            </span>
          </div>

          <select
            id="priority-rules-select"
            className="form-input-select"
            value={settings.priorityRules || 'emergency,priority,senior,child,normal'}
            onChange={(e) => onInputChange('priorityRules', e.target.value)}
          >
            {priorityRulesOptions.map(opt => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>

          {/* Visual Priority Chips Sequence */}
          <div style={{ marginTop: 4 }}>
            <div style={{ fontSize: '0.74rem', fontWeight: 700, color: '#475569', marginBottom: 6 }}>
              Visual Calling Precedence Pipeline:
            </div>
            <div className="priority-chips-preview">
              {currentRule.tiers.map((tier, idx) => {
                const IconComponent = tier.icon;
                return (
                  <React.Fragment key={tier.name}>
                    <span className={`priority-tier-chip ${tier.cls}`}>
                      <IconComponent size={12} />
                      <span>{idx + 1}. {tier.name}</span>
                    </span>
                    {idx < currentRule.tiers.length - 1 && (
                      <span style={{ color: '#94a3b8', fontSize: '0.75rem', alignSelf: 'center' }}>→</span>
                    )}
                  </React.Fragment>
                );
              })}
            </div>
          </div>

          <div className="setting-field-desc">
            Emergency cases automatically jump to the very front of the department stream across all counter dispatchers.
          </div>
        </div>
      </div>
    </div>
  );
};

export default QueueSettings;