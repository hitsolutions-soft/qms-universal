import React, { useState, useEffect, useCallback } from 'react';
import { useSettings } from '../../context/SettingsContext';
import { settingsService } from '../../services/settingsService';

import SettingsHeader from './SettingsHeader';
import SettingsNavigation from './SettingsNavigation';
import SettingsFooter from './SettingsFooter';
import DeleteConfirmationModal from './modals/DeleteConfirmationModal';

import GeneralSettings from './tabs/GeneralSettings';
import QueueSettings from './tabs/QueueSettings';
import DisplaySettings from './tabs/DisplaySettings';
import VoiceSettings from './tabs/VoiceSettings';
import ThemeSettings from './tabs/ThemeSettings';
import AdvertisementSettings from './tabs/AdvertisementSettings';
import MaintenanceSettings from './tabs/MaintenanceSettings';
import LoginLockoutSettings from './tabs/LoginLockoutSettings';
import ConnectionCenter from '../ConnectionCenter';
import HeadOfficeSettings from './tabs/HeadOfficeSettings';
import ReceiptSettings from './tabs/ReceiptSettings';
import FeedbackSettingsTab from './tabs/FeedbackSettingsTab';

import { CheckCircle2, AlertCircle, Info, AlertTriangle, X } from 'lucide-react';
import '../../styles/SystemSettings.css';

const SystemSettings = () => {
  const { settings: contextSettings, updateSettings, refreshSettings } = useSettings();

  const [settings, setSettings] = useState(null);
  const [savedBaseline, setSavedBaseline] = useState(null);
  const [saving, setSaving] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [activeTab, setActiveTab] = useState(() => {
    try {
      let hashQuery = '';
      if (typeof window !== 'undefined' && window.location.hash?.includes('?')) {
        hashQuery = window.location.hash.split('?')[1];
      }
      const hashParams = new URLSearchParams(hashQuery);
      const searchParams = new URLSearchParams(
        typeof window !== 'undefined' ? window.location.search : ''
      );
      const settingsTab =
        hashParams.get('settingsTab') ||
        searchParams.get('settingsTab') ||
        sessionStorage.getItem('qms_settings_tab');
      if (settingsTab) {
        sessionStorage.removeItem('qms_settings_tab');
        return settingsTab;
      }
    } catch (e) {}
    return 'general';
  });
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');

  // Toast notifications array: { id, message, type: 'success'|'error'|'warning'|'info' }
  const [toasts, setToasts] = useState([]);

  const addToast = useCallback((message, type = 'info', duration = 4000) => {
    if (!message) return;
    const id = Date.now() + Math.random();
    setToasts(prev => [...prev, { id, message, type }]);
    if (duration > 0) {
      setTimeout(() => {
        setToasts(prev => prev.filter(t => t.id !== id));
      }, duration);
    }
  }, []);

  const removeToast = (id) => {
    setToasts(prev => prev.filter(t => t.id !== id));
  };

  // Helper to bridge old setMessage props
  const setLegacyMessage = useCallback((msg) => {
    if (!msg) return;
    if (typeof msg === 'string') {
      const isError = msg.toLowerCase().includes('error') || msg.toLowerCase().includes('failed');
      const isSuccess = msg.toLowerCase().includes('success') || msg.toLowerCase().includes('saved');
      addToast(msg, isError ? 'error' : isSuccess ? 'success' : 'info');
    } else if (msg && typeof msg === 'object') {
      addToast(msg.text || msg.message, msg.type || 'info');
    }
  }, [addToast]);

  // Load context settings
  useEffect(() => {
    if (contextSettings) {
      const cloned = JSON.parse(JSON.stringify(contextSettings));
      setSettings(cloned);
      setSavedBaseline(cloned);
    }
  }, [contextSettings]);

  // Compute dirty tabs
  const dirtyTabs = React.useMemo(() => {
    if (!settings || !savedBaseline) return {};
    const dirty = {};

    // Check general
    if (
      settings.hospitalName !== savedBaseline.hospitalName ||
      settings.hospitalLogo !== savedBaseline.hospitalLogo ||
      settings.hospitalTagline !== savedBaseline.hospitalTagline ||
      settings.hospitalContact !== savedBaseline.hospitalContact ||
      settings.address !== savedBaseline.address ||
      settings.timezone !== savedBaseline.timezone ||
      settings.language !== savedBaseline.language ||
      settings.maxWaitTime !== savedBaseline.maxWaitTime
    ) {
      dirty.general = true;
    }

    // Check queue (includes queueLimit edited from Queue Settings tab)
    if (
      settings.autoCall !== savedBaseline.autoCall ||
      settings.soundNotifications !== savedBaseline.soundNotifications ||
      settings.displayAnnouncements !== savedBaseline.displayAnnouncements ||
      settings.priorityRules !== savedBaseline.priorityRules ||
      settings.counterScreen?.queueLimit !== savedBaseline.counterScreen?.queueLimit
    ) {
      dirty.queue = true;
    }

    // Check display
    if (
      JSON.stringify(settings.waitingScreen) !== JSON.stringify(savedBaseline.waitingScreen) ||
      JSON.stringify(settings.dispenserSettings) !== JSON.stringify(savedBaseline.dispenserSettings) ||
      JSON.stringify(settings.counterScreen) !== JSON.stringify(savedBaseline.counterScreen) ||
      JSON.stringify(settings.individualWaiting) !== JSON.stringify(savedBaseline.individualWaiting)
    ) {
      dirty.display = true;
    }

    // Check voice
    if (JSON.stringify(settings.voiceSettings) !== JSON.stringify(savedBaseline.voiceSettings)) {
      dirty.voice = true;
    }

    // Check themes
    if (JSON.stringify(settings.themes) !== JSON.stringify(savedBaseline.themes)) {
      dirty.theme = true;
    }

    // Check ads
    if (JSON.stringify(settings.advertisements) !== JSON.stringify(savedBaseline.advertisements)) {
      dirty.ads = true;
    }

    return dirty;
  }, [settings, savedBaseline]);

  const hasUnsavedChanges = Object.keys(dirtyTabs).length > 0;
  const dirtyCount = Object.keys(dirtyTabs).length;

  // Handle nested or direct input change
  const handleInputChange = (key, value) => {
    setSaveFailed(false);
    setSettings(prev => {
      if (key.includes('.')) {
        const keys = key.split('.');
        return {
          ...prev,
          [keys[0]]: {
            ...prev[keys[0]],
            [keys[1]]: value
          }
        };
      }
      return { ...prev, [key]: value };
    });
  };

  // Save settings
  const handleSaveSettings = async () => {
    if (!settings || saving) return;

    const name = (settings.hospitalName || '').trim();
    if (!name) {
      addToast('Organization name is required before saving.', 'error');
      setSaveFailed(true);
      return;
    }
    if (name.length > 60) {
      addToast('Organization name must be 60 characters or fewer.', 'error');
      setSaveFailed(true);
      return;
    }
    const wait = Number(settings.maxWaitTime);
    if (!Number.isFinite(wait) || wait < 5 || wait > 120) {
      addToast('Estimated wait display cap must be between 5 and 120 minutes.', 'error');
      setSaveFailed(true);
      return;
    }

    try {
      setSaving(true);
      setSaveFailed(false);
      const payload = {
        ...settings,
        hospitalName: name,
        phone: settings.hospitalContact != null ? settings.hospitalContact : settings.phone
      };
      const updated = await updateSettings(payload);
      setSettings(updated);
      setSavedBaseline(JSON.parse(JSON.stringify(updated)));
      addToast('System settings saved and applied successfully!', 'success');
      await refreshSettings();
    } catch (error) {
      console.error('Error saving settings:', error);
      setSaveFailed(true);
      addToast('Error saving settings: ' + (error.message || 'Server error'), 'error');
    } finally {
      setSaving(false);
    }
  };

  // Refresh settings from server
  const handleRefreshSettings = async () => {
    try {
      setIsRefreshing(true);
      await refreshSettings();
      if (contextSettings) {
        const cloned = JSON.parse(JSON.stringify(contextSettings));
        setSettings(cloned);
        setSavedBaseline(cloned);
      }
      setSaveFailed(false);
      addToast('Settings synchronized from server!', 'success');
    } catch (error) {
      console.error('Error refreshing settings:', error);
      addToast('Error synchronizing settings from server', 'error');
    } finally {
      setIsRefreshing(false);
    }
  };

  // Discard changes
  const discardChanges = () => {
    if (savedBaseline) {
      setSettings(JSON.parse(JSON.stringify(savedBaseline)));
      setSaveFailed(false);
      addToast('All unsaved modifications discarded', 'info');
    }
  };

  // Keyboard shortcut Ctrl+S / Cmd+S handler
  useEffect(() => {
    const handleKeyDown = (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 's') {
        e.preventDefault();
        if (hasUnsavedChanges && !saving) {
          handleSaveSettings();
        }
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [hasUnsavedChanges, saving, settings]);

  // Delete all data confirmation
  const handleDeleteAllData = async () => {
    try {
      setSaving(true);
      await settingsService.deleteAllData();
      addToast('All system data purged. System reloading in 2 seconds...', 'warning');
      setShowDeleteConfirm(false);
      setTimeout(() => window.location.reload(), 2000);
    } catch (error) {
      console.error('Error deleting data:', error);
      addToast('Error purging system data: ' + (error.message || 'Server error'), 'error');
    } finally {
      setSaving(false);
    }
  };

  // Loading state
  if (!settings) {
    return (
      <div className="settings-root system-settings-root loading-state">
        <div className="settings-skeleton-loader">
          <div className="settings-skeleton-spinner" />
          <div>
            <div className="settings-skeleton-text">Loading System Settings</div>
            <div className="settings-skeleton-sub">Retrieving configuration profiles and database tokens...</div>
          </div>
        </div>
      </div>
    );
  }

  // Render tab content dynamically
  const renderActiveTab = () => {
    const tabProps = {
      settings,
      onInputChange: handleInputChange,
      setHasUnsavedChanges: () => { },
      setMessage: setLegacyMessage,
      onSettingsChange: setSettings,
    };

    switch (activeTab) {
      case 'general':
        return <GeneralSettings {...tabProps} />;
      case 'queue':
        return <QueueSettings {...tabProps} />;
      case 'display':
        return <DisplaySettings {...tabProps} />;
      case 'receipts':
        return <ReceiptSettings {...tabProps} addToast={addToast} />;
      case 'voice':
        return <VoiceSettings {...tabProps} />;
      case 'connections':
        return <ConnectionCenter />;
      case 'headOffice':
        return <HeadOfficeSettings addToast={addToast} />;
      case 'theme':
        return (
          <ThemeSettings
            {...tabProps}
            onPatientThemeCommitted={(theme) => {
              setSettings((prev) => ({ ...prev, patientCounterScreen: theme }));
              setSavedBaseline((prev) => (prev ? { ...prev, patientCounterScreen: theme } : prev));
            }}
          />
        );
      case 'ads':
        return <AdvertisementSettings {...tabProps} />;
      case 'feedback':
        return <FeedbackSettingsTab addToast={addToast} />;
      case 'security':
        return <LoginLockoutSettings setMessage={setLegacyMessage} addToast={addToast} />;
      case 'maintenance':
        return (
          <MaintenanceSettings
            {...tabProps}
            onShowDeleteConfirm={() => setShowDeleteConfirm(true)}
          />
        );
      default:
        return <GeneralSettings {...tabProps} />;
    }
  };

  const showStickyFooter = hasUnsavedChanges || saving || saveFailed;

  return (
    <div className={`settings-root system-settings-root ${showStickyFooter ? 'has-sticky-bar' : 'has-compact-status'}`}>
      {/* Toast Notifications Overlay */}
      <div className="settings-toast-container">
        {toasts.map(t => {
          const IconComponent = t.type === 'success' ? CheckCircle2
            : t.type === 'error' ? AlertCircle
              : t.type === 'warning' ? AlertTriangle
                : Info;
          return (
            <div key={t.id} className={`settings-toast ${t.type}`} role="alert">
              <div className="toast-icon">
                <IconComponent size={18} />
              </div>
              <div className="toast-message">{t.message}</div>
              <button
                type="button"
                className="toast-close-btn"
                onClick={() => removeToast(t.id)}
                aria-label="Dismiss notification"
              >
                <X size={14} />
              </button>
            </div>
          );
        })}
      </div>

      {/* Delete Confirmation Modal */}
      {showDeleteConfirm && (
        <DeleteConfirmationModal
          onClose={() => setShowDeleteConfirm(false)}
          onConfirm={handleDeleteAllData}
          saving={saving}
        />
      )}

      {/* Modern Header */}
      <SettingsHeader
        hasUnsavedChanges={hasUnsavedChanges}
        dirtyCount={dirtyCount}
        onRefresh={handleRefreshSettings}
        isRefreshing={isRefreshing}
        searchQuery={searchQuery}
        onSearchChange={setSearchQuery}
        hospitalName={settings.hospitalName}
      />

      {/* Tab Navigation */}
      <SettingsNavigation
        activeTab={activeTab}
        onTabChange={setActiveTab}
        dirtyTabs={dirtyTabs}
        searchQuery={searchQuery}
      />

      {/* Active Tab Content */}
      <div className="settings-main-container">
        {renderActiveTab()}
      </div>

      {/* Action Footer / Compact Status Line (only for tabs governed by shared settings save) */}
      {!['connections', 'headOffice', 'feedback', 'receipts', 'security', 'maintenance'].includes(activeTab) && (
        <SettingsFooter
          saving={saving}
          hasUnsavedChanges={hasUnsavedChanges}
          saveFailed={saveFailed}
          onSave={handleSaveSettings}
          onDiscard={discardChanges}
        />
      )}
    </div>
  );
};

export default SystemSettings;