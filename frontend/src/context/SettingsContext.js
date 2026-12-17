import React, { createContext, useState, useContext, useEffect, useCallback } from 'react';
import { settingsService } from '../services/settingsService';

export const SettingsContext = createContext();

export const useSettings = () => {
  const context = useContext(SettingsContext);
  if (!context) {
    throw new Error('useSettings must be used within a SettingsProvider');
  }
  return context;
};

export const SettingsProvider = ({ children }) => {
  const [settings, setSettings] = useState(null);
  const [isSetupComplete, setIsSetupComplete] = useState(false);
  const [deviceRole, setDeviceRole] = useState('server');
  const [installationMode, setInstallationMode] = useState('server');
  const [deviceId, setDeviceId] = useState('');
  const [deviceToken, setDeviceToken] = useState('');
  const [workstationStatus, setWorkstationStatus] = useState('');
  const [serverHost, setServerHost] = useState('127.0.0.1');
  const [serverPort, setServerPort] = useState(5200);
  const [loading, setLoading] = useState(true);
  const WORKSTATION_ROLES = ['counter', 'dispenser', 'reception', 'waiting', 'department', 'client'];

  // Default settings structure

  const defaultSettings = {
    hospitalName: '',
    hospitalLogo: '',
    hospitalTagline: '',
    hospitalContact: '',
    address: '',
    timezone: 'Asia/Karachi',
    language: 'en',
    maxWaitTime: 30,
    autoCall: true,
    soundNotifications: true,
    displayAnnouncements: true,
    priorityRules: 'emergency,priority,senior,child,normal',
    voiceSettings: {
      volume: 1.0,
      rate: 0.85,
      pitch: 1.1,
      language: 'english',
      autoPlay: true,
      chimeType: 'bell'
    },
    themes: {
      primaryColor: '#2980b9',
      secondaryColor: '#2c3e50',
      backgroundColor: '#ecf0f1',
      accentColor: '#e74c3c',
      fontFamily: 'Segoe UI',
      fontSize: 'medium',
      borderRadius: 'medium',
      shadowIntensity: 'medium'
    },
    waitingScreen: {
      backgroundColor: '#1a5276',
      textColor: '#ffffff',
      backgroundImage: '',
      showAds: true,
      soundNotifications: true,
      customMessage: '',
      language: 'en',
      ads: [
        {
          id: 1,
          type: 'text',
          content: 'Welcome • Please wait for your ticket number to be called',
          active: true
        },
        {
          id: 2,
          type: 'text',
          content: 'Our service counters are ready to assist you',
          active: true
        },
        {
          id: 3,
          type: 'text',
          content: 'Thank you for your patience while we serve you',
          active: true
        }
      ]
    },
    dispenserSettings: {
      backgroundColor: '#ffffff',
      textColor: '#000000',
      backgroundImage: '',
      welcomeMessage: 'Welcome to Queue Management System',
      autoPrint: true,
      ticketLayout: 'standard'
    },
    counterScreen: {
      backgroundColor: '#f8f9fa',
      textColor: '#333333',
      soundAlerts: true,
      showActivityLog: true,
      queueLimit: 8
    },
    individualWaiting: {
      backgroundColor: '#1a5276',
      textColor: '#ffffff',
      backgroundImage: '',
      queueSize: 8,
      showTime: true
    },
    advertisements: [],
    patientCounterScreen: {
      preset: 'blue',
      customColor: null
    }
  };

  // Apply theme to document
  const applyThemeToDocument = (themes) => {
    if (!themes) return;

    const root = document.documentElement;

    // Set CSS custom properties
    root.style.setProperty('--primary-color', themes.primaryColor);
    root.style.setProperty('--secondary-color', themes.secondaryColor);
    root.style.setProperty('--background-color', themes.backgroundColor);
    root.style.setProperty('--accent-color', themes.accentColor);
    root.style.setProperty('--font-family', themes.fontFamily);

    // Set font size
    const fontSizes = {
      small: '14px',
      medium: '16px',
      large: '18px',
      xlarge: '20px'
    };
    root.style.setProperty('--base-font-size', fontSizes[themes.fontSize] || '16px');

    // Set border radius
    const borderRadii = {
      none: '0',
      small: '4px',
      medium: '8px',
      large: '12px',
      full: '50px'
    };
    root.style.setProperty('--border-radius', borderRadii[themes.borderRadius] || '8px');

    // Set shadow intensity
    const shadows = {
      none: 'none',
      subtle: '0 1px 3px rgba(0,0,0,0.1)',
      medium: '0 2px 8px rgba(0,0,0,0.15)',
      strong: '0 4px 12px rgba(0,0,0,0.2)'
    };
    root.style.setProperty('--box-shadow', shadows[themes.shadowIntensity] || '0 2px 8px rgba(0,0,0,0.15)');

    // Apply font family to body
    document.body.style.fontFamily = themes.fontFamily;
  };

  // Deep merge function for settings
  const deepMergeSettings = (existing, updates) => {
    const result = { ...existing };

    for (const key in updates) {
      if (updates[key] && typeof updates[key] === 'object' && !Array.isArray(updates[key])) {
        result[key] = deepMergeSettings(existing[key] || {}, updates[key]);
      } else {
        result[key] = updates[key];
      }
    }

    return result;
  };

  // Load settings on app start and set up storage listener
  useEffect(() => {
    loadSettings();

    // Listen for storage changes (for cross-tab updates)
    const handleStorageChange = (e) => {
      if (e.key === 'hospitalSettings' || e.key === 'app_settings') {
        try {
          const newSettings = JSON.parse(e.newValue);
          setSettings(newSettings);
          if (newSettings.themes) {
            applyThemeToDocument(newSettings.themes);
          }
        } catch (error) {
          console.error('Error parsing settings from storage:', error);
        }
      }
    };

    window.addEventListener('storage', handleStorageChange);
    return () => window.removeEventListener('storage', handleStorageChange);
  }, []);

  const loadSettings = async () => {
    try {
      setLoading(true);

      // Load Electron persistent configuration if running in Electron environment
      let localAppConfig = null;
      if (window.electronAPI && window.electronAPI.getConfig) {
        try {
          localAppConfig = await window.electronAPI.getConfig();
          if (localAppConfig) {
            if (localAppConfig.deviceRole) setDeviceRole(localAppConfig.deviceRole);
            if (localAppConfig.installationMode) setInstallationMode(localAppConfig.installationMode);
            if (localAppConfig.deviceId) setDeviceId(localAppConfig.deviceId);
            if (localAppConfig.deviceToken) setDeviceToken(localAppConfig.deviceToken);
            if (localAppConfig.workstationStatus) setWorkstationStatus(localAppConfig.workstationStatus);
            if (localAppConfig.serverHost) setServerHost(localAppConfig.serverHost);
            if (localAppConfig.serverPort) setServerPort(localAppConfig.serverPort);
          }
        } catch (e) {
          console.warn('Could not fetch Electron app config:', e);
        }
      }

      // Load setup status and system settings in parallel to halve initial boot latency
      let apiIsSetupComplete = false;
      const localSettings = localStorage.getItem('hospitalSettings');
      let settingsData = localSettings ? JSON.parse(localSettings) : null;

      const [setupRes, apiSettings] = await Promise.all([
        settingsService.checkSetupStatus().catch((setupErr) => {
          console.warn('Could not check setup status via API:', setupErr);
          return null;
        }),
        settingsService.getSettings().catch((apiError) => {
          console.warn('Failed to load settings from API, using local storage:', apiError);
          return null;
        })
      ]);

      if (setupRes && setupRes.success) {
        apiIsSetupComplete = Boolean(setupRes.isSetupComplete || setupRes.hasAdmin);
      }

      // Check setup status: In Server mode, the central database is authoritative.
      // A stale local JSON config must not mask an unconfigured database.
      const role = localAppConfig?.deviceRole;
      const mode = localAppConfig?.installationMode;
      // Combined mode: installationMode=server with a workstation deviceRole. Organization setup
      // is authoritative from the API; local setupCompleted gates the workstation UI wizard.
      const isHostingServer = mode === 'server' || (!mode && (!role || role === 'server'));
      const isPureAdminServerUi = isHostingServer && mode !== 'client' && !WORKSTATION_ROLES.includes(role);
      const finalSetupStatus = isPureAdminServerUi
        ? apiIsSetupComplete
        : ((localAppConfig && localAppConfig.setupCompleted !== undefined)
          ? localAppConfig.setupCompleted
          : apiIsSetupComplete);

      setIsSetupComplete(finalSetupStatus);

      if (apiSettings) {
        if (apiSettings.patient_counter_screen != null && apiSettings.patientCounterScreen == null) {
          apiSettings.patientCounterScreen = apiSettings.patient_counter_screen;
        }
        if (apiSettings.hospitalContact == null && apiSettings.phone != null) {
          apiSettings.hospitalContact = apiSettings.phone;
        }
        if (apiSettings.counter_screen != null && apiSettings.counterScreen == null) {
          apiSettings.counterScreen = apiSettings.counter_screen;
        }
        if (apiSettings.individual_waiting != null && apiSettings.individualWaiting == null) {
          apiSettings.individualWaiting = apiSettings.individual_waiting;
        }
        if (apiSettings.voice_settings != null && apiSettings.voiceSettings == null) {
          apiSettings.voiceSettings = apiSettings.voice_settings;
        }
        settingsData = apiSettings;
      }

      // Ensure all required fields exist with defaults
      const completeSettings = deepMergeSettings(defaultSettings, settingsData || {});

      setSettings(completeSettings);

      // Save to localStorage for immediate access
      localStorage.setItem('hospitalSettings', JSON.stringify(completeSettings));

      // Apply theme
      applyThemeToDocument(completeSettings.themes);

    } catch (error) {
      console.error('Error loading settings:', error);
      // Set default settings if everything fails
      setSettings(defaultSettings);
      localStorage.setItem('hospitalSettings', JSON.stringify(defaultSettings));
      applyThemeToDocument(defaultSettings.themes);
    } finally {
      setLoading(false);
    }
  };

  const saveDeviceConfig = async (configData) => {
    if (configData.deviceRole) setDeviceRole(configData.deviceRole);
    if (configData.installationMode) setInstallationMode(configData.installationMode);
    if (configData.deviceId) setDeviceId(configData.deviceId);
    if (configData.deviceToken !== undefined) setDeviceToken(configData.deviceToken || '');
    if (configData.workstationStatus !== undefined) setWorkstationStatus(configData.workstationStatus || '');
    if (configData.serverHost) setServerHost(configData.serverHost);
    if (configData.serverPort) setServerPort(configData.serverPort);
    if (configData.setupCompleted !== undefined) setIsSetupComplete(configData.setupCompleted);

    if (window.electronAPI && window.electronAPI.saveConfig) {
      try {
        await window.electronAPI.saveConfig(configData);
      } catch (e) {
        console.warn('Error saving config via Electron IPC:', e);
      }
    }
  };

  const reconfigureSetup = async () => {
    setIsSetupComplete(false);
    if (window.electronAPI && window.electronAPI.resetConfig) {
      try {
        await window.electronAPI.resetConfig();
      } catch (e) {
        console.warn('Error resetting config via Electron IPC:', e);
      }
    }
  };

  const updateSettings = async (newSettings) => {
    try {
      const updatedSettings = typeof newSettings === 'function'
        ? newSettings(settings)
        : newSettings;

      // Merge with existing settings
      const mergedSettings = deepMergeSettings(settings || defaultSettings, updatedSettings);

      // Persist to API — failures must surface (do not silently claim success)
      const apiResult = await settingsService.updateSettings(mergedSettings);
      const persisted = deepMergeSettings(
        mergedSettings,
        apiResult && typeof apiResult === 'object' ? apiResult : {}
      );
      if (persisted.hospitalContact == null && persisted.phone != null) {
        persisted.hospitalContact = persisted.phone;
      }

      setSettings(persisted);
      localStorage.setItem('hospitalSettings', JSON.stringify(persisted));

      if (updatedSettings.themes || persisted.themes) {
        applyThemeToDocument(persisted.themes);
      }

      window.dispatchEvent(new Event('storage'));
      return persisted;
    } catch (error) {
      console.error('Error updating settings:', error);
      throw error;
    }
  };

  const resetSettings = () => {
    setSettings(defaultSettings);

    // Save to localStorage
    localStorage.setItem('hospitalSettings', JSON.stringify(defaultSettings));

    // Try to reset via API
    try {
      settingsService.updateSettings(defaultSettings);
    } catch (apiError) {
      console.warn('Failed to reset settings via API:', apiError);
    }

    // Apply default theme
    applyThemeToDocument(defaultSettings.themes);

    // Trigger storage event for other tabs
    window.dispatchEvent(new Event('storage'));
  };

  // NEW: Delete all data function
  const deleteAllData = async () => {
    try {
      console.log('🗑️ Starting deletion of all system data...');

      // Clear all localStorage data related to the application
      const keysToRemove = [
        'hospitalSettings',
        'app_settings',
        'counterData',
        'queueData',
        'tokenData',
        'patientData',
        'departmentData',
        'userPreferences',
        'activityLogs',
        'reportsData'
      ];

      keysToRemove.forEach(key => {
        localStorage.removeItem(key);
      });

      // Clear all sessionStorage
      sessionStorage.clear();

      // Clear any indexedDB databases if used
      if (window.indexedDB) {
        try {
          const databases = await window.indexedDB.databases();
          databases.forEach(db => {
            if (db.name) {
              window.indexedDB.deleteDatabase(db.name);
            }
          });
        } catch (indexedDBError) {
          console.warn('Could not clear indexedDB:', indexedDBError);
        }
      }

      // Call API service to delete server data
      try {
        await settingsService.deleteAllData();
        console.log('✅ Server data deletion completed');
      } catch (apiError) {
        console.warn('⚠️ Server data deletion failed, but local data cleared:', apiError);
      }

      // Reset to default settings
      setSettings(defaultSettings);
      localStorage.setItem('hospitalSettings', JSON.stringify(defaultSettings));

      // Apply default theme
      applyThemeToDocument(defaultSettings.themes);

      // Trigger storage event for other tabs
      window.dispatchEvent(new Event('storage'));

      console.log('✅ All system data deleted successfully');

      return { success: true, message: 'All system data has been deleted successfully' };

    } catch (error) {
      console.error('❌ Error deleting all data:', error);
      throw new Error(`Failed to delete all data: ${error.message}`);
    }
  };

  // Synchronize document language & text direction (LTR/RTL) whenever settings.language changes
  useEffect(() => {
    const rawLang = String(settings?.language || 'en').trim().toLowerCase();
    const lang = (rawLang === 'ur' || rawLang === 'urdu' || rawLang.startsWith('ur-')) ? 'ur' : 'en';
    const dir = lang === 'ur' ? 'rtl' : 'ltr';
    if (typeof document !== 'undefined' && document.documentElement) {
      document.documentElement.lang = lang;
      document.documentElement.dir = dir;
    }
  }, [settings?.language]);

  const refreshSettings = () => {
    return loadSettings();
  };

  /**
   * Apply a settings payload pushed from the server (e.g. settings-updated socket).
   * Keeps connected screens in sync after logo/name changes without a full reload.
   */
  const applyRemoteSettings = useCallback((remoteSettings) => {
    if (!remoteSettings || typeof remoteSettings !== 'object') return;
    try {
      const normalized = { ...remoteSettings };
      if (normalized.hospital_name != null && normalized.hospitalName == null) {
        normalized.hospitalName = normalized.hospital_name;
      }
      if (normalized.hospital_logo != null && normalized.hospitalLogo == null) {
        normalized.hospitalLogo = normalized.hospital_logo;
      }
      if (normalized.hospitalContact == null && normalized.phone != null) {
        normalized.hospitalContact = normalized.phone;
      }
      if (normalized.patient_counter_screen != null && normalized.patientCounterScreen == null) {
        normalized.patientCounterScreen = normalized.patient_counter_screen;
      }

      setSettings((prev) => {
        const merged = deepMergeSettings(prev || defaultSettings, normalized);
        try {
          localStorage.setItem('hospitalSettings', JSON.stringify(merged));
        } catch (_) { /* ignore quota */ }
        if (merged.themes) {
          applyThemeToDocument(merged.themes);
        }
        return merged;
      });
    } catch (error) {
      console.warn('Failed to apply remote settings; refreshing from API:', error);
      loadSettings();
    }
  }, []);

  const value = {
    settings,
    isSetupComplete,
    setIsSetupComplete,
    deviceRole,
    setDeviceRole,
    installationMode,
    deviceId,
    deviceToken,
    workstationStatus,
    serverHost,
    setServerHost,
    serverPort,
    setServerPort,
    saveDeviceConfig,
    reconfigureSetup,
    updateSettings,
    resetSettings,
    deleteAllData,
    refreshSettings,
    applyRemoteSettings,
    loading
  };

  return (
    <SettingsContext.Provider value={value}>
      {children}
    </SettingsContext.Provider>
  );
};
