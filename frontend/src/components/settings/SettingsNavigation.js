import React from 'react';
import { 
  Building2, 
  ListOrdered, 
  Tv, 
  Volume2, 
  Network, 
  Palette, 
  Megaphone, 
  Wrench,
  Server,
  Printer,
  Shield,
  MessageSquareHeart
} from 'lucide-react';

const SettingsNavigation = ({ activeTab, onTabChange, dirtyTabs = {}, searchQuery = '' }) => {
  const tabs = [
    { 
      key: 'general', 
      icon: Building2, 
      title: 'Organization & General', 
      subtitle: 'Identity & language',
      keywords: 'name logo tagline helpline address timezone language urdu english rtl wait'
    },
    { 
      key: 'queue', 
      icon: ListOrdered, 
      title: 'Queue Settings', 
      subtitle: 'Queue rules & flow',
      keywords: 'priority chime announcements counter depth rules'
    },
    { 
      key: 'display', 
      icon: Tv, 
      title: 'Displays & Kiosks', 
      subtitle: 'TV & kiosk screens',
      keywords: 'waiting screen dispenser counter monitor background colors layout'
    },
    { 
      key: 'receipts', 
      icon: Printer, 
      title: 'Ticket Receipts', 
      subtitle: 'Thermal slip & layout',
      keywords: 'thermal 80mm 58mm qr code printer template preview'
    },
    { 
      key: 'voice', 
      icon: Volume2, 
      title: 'Voice & Audio', 
      subtitle: 'Voice synthesis',
      keywords: 'urdu english bilingual tts speech volume chime bell'
    },
    { 
      key: 'connections', 
      icon: Network, 
      title: 'Network & Screens', 
      subtitle: 'Devices & pairing',
      keywords: 'workstations lan ip server client devices'
    },
    { 
      key: 'headOffice', 
      icon: Server, 
      title: 'Head Office Connection', 
      subtitle: 'Portal sync & registration',
      keywords: 'portal activation code sync outbox telemetry credentials discovery'
    },
    { 
      key: 'theme', 
      icon: Palette, 
      title: 'Theme & Styling', 
      subtitle: 'Colors & layout',
      keywords: 'palette dark light typography font radius'
    },
    { 
      key: 'ads', 
      icon: Megaphone, 
      title: 'Digital Signage', 
      subtitle: 'Media & banners',
      keywords: 'video signage slides banner promotions'
    },
    {
      key: 'feedback',
      icon: MessageSquareHeart,
      title: 'Feedback & Surveys',
      subtitle: 'Questionnaires & dispenser mode',
      keywords: 'survey questionnaire poster qr kiosk hybrid ratings'
    },
    {
      key: 'security',
      icon: Shield,
      title: 'Login Lockout',
      subtitle: 'Attempts & duration',
      keywords: 'password lockout attempts security mfa auth'
    },
    { 
      key: 'maintenance', 
      icon: Wrench, 
      title: 'Maintenance', 
      subtitle: 'Backups & reset',
      keywords: 'backup restore download schedule database diagnostics'
    }
  ];

  const q = String(searchQuery || '').trim().toLowerCase();
  const visibleTabs = q
    ? tabs.filter((tab) =>
        tab.title.toLowerCase().includes(q) ||
        tab.subtitle.toLowerCase().includes(q) ||
        tab.keywords.includes(q)
      )
    : tabs;

  if (visibleTabs.length === 0) {
    return (
      <div
        role="status"
        style={{
          padding: '12px 16px',
          marginBottom: '12px',
          borderRadius: '10px',
          border: '1px dashed var(--border-color, #cbd5e1)',
          color: 'var(--text-muted, #64748b)',
          fontSize: '0.88rem'
        }}
      >
        No settings sections match &ldquo;{searchQuery}&rdquo;. Try searching for language, printer, QR, Head Office, backup, or feedback.
      </div>
    );
  }

  return (
    <nav className="settings-nav-grid" role="tablist" aria-label="Settings Categories">
      {visibleTabs.map((tab) => {
        const IconComponent = tab.icon;
        const isActive = activeTab === tab.key;
        const isDirty = Boolean(dirtyTabs[tab.key]);

        return (
          <button 
            key={tab.key}
            id={`tab-btn-${tab.key}`}
            type="button"
            role="tab"
            aria-selected={isActive}
            aria-controls={`tab-panel-${tab.key}`}
            tabIndex={0}
            className={`settings-nav-card ${isActive ? 'active' : ''}`}
            onClick={() => onTabChange(tab.key)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                onTabChange(tab.key);
              }
            }}
          >
            <div className="settings-nav-icon-wrap" aria-hidden="true">
              <IconComponent size={18} />
            </div>
            <div className="settings-nav-text-wrap">
              <span className="settings-nav-title">{tab.title}</span>
            </div>
            {isDirty && (
              <span 
                className="settings-nav-badge-dirty" 
                title="Unsaved changes in this category" 
                aria-label="Unsaved modifications"
              />
            )}
          </button>
        );
      })}
    </nav>
  );
};

export default SettingsNavigation;