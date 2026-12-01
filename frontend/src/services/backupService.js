import { apiService } from './apiService';

export const backupService = {
  async getStatus() {
    return apiService.get('/backup/status');
  },

  async getHistory() {
    return apiService.get('/backup/history');
  },

  async createBackup(label = '') {
    return apiService.post('/backup/create', { label });
  },

  async restoreBackup(filename) {
    return apiService.post('/backup/restore', { filename });
  },

  async uploadAndRestoreBackup(formData, onProgress) {
    return apiService.upload('/backup/restore', formData, onProgress);
  },

  async downloadBackup(filename) {
    await apiService.downloadBlob(`/backup/download/${encodeURIComponent(filename)}`, filename);
    return { success: true };
  },

  async deleteBackup(filename) {
    return apiService.delete(`/backup/${encodeURIComponent(filename)}`);
  },

  async updateConfig(config) {
    return apiService.post('/backup/config', config);
  }
};
