import React from 'react';
import { 
  Settings, 
  Search, 
  X, 
  RefreshCw 
} from 'lucide-react';

const SettingsHeader = ({ 
  hasUnsavedChanges, 
  dirtyCount = 0, 
  onRefresh, 
  isRefreshing, 
  searchQuery, 
  onSearchChange,
  hospitalName 
}) => {
  return (
    <header className="settings-header-card" role="banner">
      <div className="settings-header-left">
        <div className="settings-header-icon-box" aria-hidden="true">
          <Settings size={22} />
        </div>
        <div className="settings-header-info">
          <h1>Settings & Maintenance</h1>
        </div>
      </div>

      <div className="settings-header-right">
        {/* Search filter input */}
        <div className="settings-search-wrapper" role="search">
          <Search size={16} className="settings-search-icon" aria-hidden="true" />
          <input
            id="settings-search-input"
            type="text"
            className="settings-search-input"
            placeholder="Search settings..."
            value={searchQuery}
            onChange={(e) => onSearchChange(e.target.value)}
            aria-label="Search all configuration settings"
          />
          {searchQuery && (
            <button 
              type="button" 
              className="settings-search-clear" 
              onClick={() => onSearchChange('')}
              aria-label="Clear search"
            >
              <X size={12} />
            </button>
          )}
        </div>

        {/* Status Pill */}
        {hasUnsavedChanges && (
          <div className="settings-status-pill unsaved" role="status">
            <span className="settings-status-dot" aria-hidden="true" />
            <span>{dirtyCount || 1} Unsaved</span>
          </div>
        )}

        {/* Manual Refresh Button */}
        <button
          type="button"
          id="btn-settings-refresh"
          className="settings-btn-refresh"
          onClick={onRefresh}
          disabled={isRefreshing}
          title="Reload settings from database"
          aria-label="Refresh settings from server"
        >
          <RefreshCw size={15} className={isRefreshing ? 'settings-skeleton-spinner' : ''} aria-hidden="true" />
          <span>{isRefreshing ? 'Refreshing...' : 'Refresh'}</span>
        </button>
      </div>
    </header>
  );
};

export default SettingsHeader;