const { contextBridge, ipcRenderer } = require('electron');

// Expose safe, minimal Electron API to renderer process
contextBridge.exposeInMainWorld('electronAPI', {
  isElectron: true,
  platform: (typeof process !== 'undefined' && process.platform) || 'win32',
  launchSessionId: (typeof process !== 'undefined' && process.env && process.env.QMS_LAUNCH_SESSION_ID) || null,
  getLaunchSessionId: () => ipcRenderer.invoke('get-launch-session-id'),
  openBackupFolder: (folderPath) => ipcRenderer.invoke('open-backup-folder', folderPath),
  selectBackupFolder: (defaultPath) => ipcRenderer.invoke('select-backup-folder', defaultPath),
  getConfig: () => ipcRenderer.invoke('get-app-config'),
  saveConfig: (configData) => ipcRenderer.invoke('save-app-config', configData),
  resetConfig: () => ipcRenderer.invoke('reset-app-config'),
  testServerConnection: (targetUrl, options) => ipcRenderer.invoke('test-server-connection', targetUrl, options || {}),
  discoverQmsServers: (options) => ipcRenderer.invoke('discover-qms-servers', options || {}),
  getNetworkInterfaces: () => ipcRenderer.invoke('get-network-interfaces'),
  exitApp: () => ipcRenderer.invoke('exit-app'),
  relaunchApp: () => ipcRenderer.invoke('relaunch-app'),
  openInBrowser: (url) => ipcRenderer.invoke('open-in-browser', url),
  getLocalPrinters: (options) => ipcRenderer.invoke('get-local-printers', options || {}),
  printLocalReceipt: (payload, options) => ipcRenderer.invoke('print-local-receipt', payload, options),
  openKioskWindow: (url, options) => ipcRenderer.invoke('open-kiosk-window', url, options),
  getSetupToken: () => ipcRenderer.invoke('get-setup-token'),
  getSetupTokenStatus: () => ipcRenderer.invoke('get-setup-token-status')
});



