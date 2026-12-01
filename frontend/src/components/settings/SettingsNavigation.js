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
  Shield
} from 'lucide-react';

const SettingsNavigation = ({ activeTab, onTabChange, dirtyTabs = {} }) => {
  const tabs = [
    { 
      key: 'general', 
      icon: Building2, 
      title: 'Organization & General', 
      subtitle: 'Identity & language' 
    },
    { 
      key: 'queue', 
      icon: ListOrdered, 
      title: 'Queue Settings', 
      subtitle: 'Queue rules & flow' 
    },
    { 
      key: 'display', 
      icon: Tv, 
      title: 'Displays & Kiosks', 
      subtitle: 'TV & kiosk screens' 
    },
    { 
      key: 'receipts', 
      icon: Printer, 
      title: 'Ticket Receipts', 
      subtitle: 'Thermal slip & layout' 
    },
    { 
      key: 'voice', 
      icon: Volume2, 
      title: 'Voice & Audio', 
      subtitle: 'Voice synthesis' 
    },
    { 
      key: 'connections', 
      icon: Network, 
      title: 'Network & Screens', 
      subtitle: 'Devices & pairing' 
    },
    { 
      key: 'headOffice', 
      icon: Server, 
      title: 'Head Office Connection', 
      subtitle: 'Portal sync & registration' 
    },
    { 
      key: 'theme', 
      icon: Palette, 
      title: 'Theme & Styling', 
      subtitle: 'Colors & layout' 
    },
    { 
      key: 'ads', 
      icon: Megaphone, 
      title: 'Digital Signage', 
      subtitle: 'Media & banners' 
    },
    {
      key: 'security',
      icon: Shield,
      title: 'Login Lockout',
      subtitle: 'Attempts & duration'
    },
    { 
      key: 'maintenance', 
      icon: Wrench, 
      title: 'Maintenance', 
      subtitle: 'Backups & reset' 
    }
  ];

  return (
    <nav className="settings-nav-grid" role="tablist" aria-label="Settings Categories">
      {tabs.map((tab) => {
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