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
      label: 'Urgent → Priority → Senior → Family/Child → Standard (Default)',
      tiers: [
        { name: 'Urgent', cls: 'emergency', icon: ShieldAlert },
        { name: 'Priority', cls: 'priority', icon: Zap },
        { name: 'Senior Citizen', cls: 'senior', icon: UserCheck },
        { name: 'Family / Child', cls: 'child', icon: Baby },
        { name: 'Standard', cls: 'normal', icon: Users }
      ]
    },
    {
      value: 'priority,emergency,senior,child,normal',
      label: 'Priority → Urgent → Senior → Family/Child → Standard',
      tiers: [
        { name: 'Priority', cls: 'priority', icon: Zap },
        { name: 'Urgent', cls: 'emergency', icon: ShieldAlert },
        { name: 'Senior Citizen', cls: 'senior', icon: UserCheck },
        { name: 'Family / Child', cls: 'child', icon: Baby },
        { name: 'Standard', cls: 'normal', icon: Users }
      ]
    },
    {
      value: 'senior,emergency,priority,child,normal',
      label: 'Senior → Urgent → Priority → Family/Child → Standard (Senior Priority)',
      tiers: [
        { name: 'Senior Citizen', cls: 'senior', icon: UserCheck },
        { name: 'Urgent', cls: 'emergency', icon: ShieldAlert },
        { name: 'Priority', cls: 'priority', icon: Zap },
        { name: 'Family / Child', cls: 'child', icon: Baby },
        { name: 'Standard', cls: 'normal', icon: Users }
      ]
    },
    {
      value: 'child,senior,emergency,priority,normal',
      label: 'Family/Child → Senior → Urgent → Priority → Standard (Family Priority)',
      tiers: [
        { name: 'Family / Child', cls: 'child', icon: Baby },
        { name: 'Senior Citizen', cls: 'senior', icon: UserCheck },
        { name: 'Urgent', cls: 'emergency', icon: ShieldAlert },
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
          {/* Calling Mode Policy (Manual-Call enforced by backend) */}
          <div className="setting-item-card">
            <div className="setting-card-icon accent-emerald">
              <PhoneCall size={18} />
            </div>
            <div className="setting-card-body">
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                <span className="setting-field-label">Manual-Call Policy Active</span>
                <span style={{ fontSize: '0.72rem', fontWeight: 700, padding: '2px 8px', borderRadius: 999, background: '#e0f2fe', color: '#0369a1' }}>
                  Operator Controlled
                </span>
              </div>
              <div className="setting-field-desc">
                Counters call the next waiting ticket explicitly when the operator clicks <strong>Call Next</strong>, preventing premature calls before the counter is ready.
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
                Maximum number of upcoming waiting tickets visible on individual counter consoles.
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
              Visitor Priority Calling Hierarchy
            </h2>
            <p>Control the order in which urgent and special priority categories are called ahead of standard queues</p>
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