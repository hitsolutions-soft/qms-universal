import { apiService } from './apiService';

export const dispenserService = {
  async getAllDispensers() {
    const res = await apiService.get('/dispensers');
    return res;
  },

  async getDispenser(id) {
    const res = await apiService.get(`/dispensers/${id}`);
    return res;
  },

  async generateDispenserId() {
    const res = await apiService.get('/dispensers/generate-id');
    return res;
  },

  async createDispenser(data, options = {}) {
    const headers = {};
    if (data?.clientRequestId) {
      headers['Idempotency-Key'] = String(data.clientRequestId);
    }
    if (options.injectFailure) {
      headers['X-Test-Inject-Failure'] = String(options.injectFailure);
    }
    const res = await apiService.post('/dispensers', data, { headers });
    return res;
  },

  async updateDispenser(id, data) {
    const res = await apiService.put(`/dispensers/${id}`, data);
    return res;
  },

  async toggleDispenserStatus(id, enabled) {
    const res = await apiService.patch(`/dispensers/${id}/toggle`, { enabled });
    return res;
  },

  async testConnection(id) {
    const res = await apiService.get(`/dispensers/${id}/test-connection`);
    return res;
  },

  async regenerateCredentials(id) {
    const res = await apiService.post(`/dispensers/${id}/regenerate-credentials`, {});
    return res;
  },

  async revealDispenserPassword(id, adminPassword = null) {
    const payload = adminPassword ? { adminPassword } : {};
    const res = await apiService.post(`/dispensers/${id}/reveal-password`, payload);
    return res;
  },

  async deleteDispenser(id) {
    const res = await apiService.delete(`/dispensers/${id}`);
    return res;
  },

  async getPrinters() {
    return await apiService.get('/printers');
  },

  async testPrint(payload = {}) {
    return await apiService.post('/print-test', payload);
  },

  async getPrintTemplates() {
    return await apiService.get('/print-templates');
  },

  async previewReceipt(payload = {}) {
    return await apiService.post('/print-preview', payload);
  },

  async confirmPrinter(printerName, confirmed = true) {
    return await apiService.post('/printers/confirm', { printerName, confirmed });
  },

  async checkPrinter(id) {
    return await apiService.post(`/dispensers/${id}/check-printer`);
  }
};
