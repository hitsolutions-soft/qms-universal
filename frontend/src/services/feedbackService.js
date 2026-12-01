import { apiService } from './apiService';
import { getStoredToken } from '../utils/authStorage';

function buildQuery(params = {}) {
  const qs = new URLSearchParams();
  Object.entries(params).forEach(([k, v]) => {
    if (v !== undefined && v !== null && v !== '' && v !== 'all') {
      qs.set(k, String(v));
    }
  });
  const str = qs.toString();
  return str ? `?${str}` : '';
}

export const feedbackService = {
  // Metadata
  async getMeta() {
    return apiService.request('/feedback/meta');
  },

  // Services catalog
  async listServices(departmentId = 'all', active = 'all') {
    return apiService.request(`/services${buildQuery({ departmentId, active })}`);
  },
  async createService(payload) {
    return apiService.request('/services', { method: 'POST', body: JSON.stringify(payload) });
  },
  async updateService(id, payload) {
    return apiService.request(`/services/${id}`, { method: 'PUT', body: JSON.stringify(payload) });
  },
  async deleteService(id) {
    return apiService.request(`/services/${id}`, { method: 'DELETE' });
  },

  // Questionnaire Management
  async listQuestionnaires(params = {}) {
    return apiService.request(`/feedback/questionnaires${buildQuery(params)}`);
  },
  async getQuestionnaire(id) {
    return apiService.request(`/feedback/questionnaires/${id}`);
  },
  async createQuestionnaire(payload) {
    return apiService.request('/feedback/questionnaires', {
      method: 'POST',
      body: JSON.stringify(payload)
    });
  },
  async forkGlobalTemplate(templateId, overrides = {}) {
    return apiService.request(`/feedback/questionnaires/${templateId}/fork`, {
      method: 'POST',
      body: JSON.stringify(overrides)
    });
  },
  async saveDraft(questionnaireId, payload) {
    return apiService.request(`/feedback/questionnaires/${questionnaireId}/draft`, {
      method: 'PUT',
      body: JSON.stringify(payload)
    });
  },
  async publishQuestionnaire(questionnaireId) {
    return apiService.request(`/feedback/questionnaires/${questionnaireId}/publish`, {
      method: 'POST'
    });
  },
  async updateQuestionnaireStatus(questionnaireId, payload) {
    return apiService.request(`/feedback/questionnaires/${questionnaireId}/status`, {
      method: 'PATCH',
      body: JSON.stringify(payload)
    });
  },

  // Kiosk Dispenser (Deployment A)
  async getKioskConfig(params = {}) {
    return apiService.request(`/feedback/kiosk/config${buildQuery(params)}`);
  },
  async verifyKioskTicket(payload) {
    return apiService.request('/feedback/kiosk/verify-ticket', {
      method: 'POST',
      body: JSON.stringify(payload)
    });
  },
  async submitFeedback(payload) {
    return apiService.request('/feedback/submissions', {
      method: 'POST',
      body: JSON.stringify(payload)
    });
  },

  // Existing Screen / Tablet Station (Deployment C — no ticket dispenser required)
  async getStationConfig(params = {}) {
    return apiService.request(`/feedback/station/config${buildQuery(params)}`);
  },
  async submitStationFeedback(payload) {
    return apiService.request('/feedback/station/submissions', {
      method: 'POST',
      body: JSON.stringify(payload)
    });
  },

  // Printable QR Feedback Poster (Deployment B — no ticket/receipt)
  async getQrPoster(questionnaireId, params = {}) {
    return apiService.request(`/feedback/questionnaires/${questionnaireId}/qr-poster${buildQuery(params)}`);
  },
  async downloadQrPosterPdf(questionnaireId, params = {}) {
    const token = getStoredToken();
    const url = `${apiService.baseUrl}/feedback/questionnaires/${questionnaireId}/qr-poster/pdf${buildQuery(params)}`;
    const res = await fetch(url, {
      method: 'GET',
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {})
      }
    });
    if (!res.ok) {
      let msg = `Poster PDF download failed (HTTP ${res.status})`;
      try {
        const errData = await res.json();
        if (errData?.error) msg = errData.error;
      } catch (_) {}
      throw new Error(msg);
    }
    const blob = await res.blob();
    const disposition = res.headers.get('Content-Disposition') || '';
    const match = /filename="([^"]+)"/i.exec(disposition);
    const filename = match ? match[1] : 'feedback-qr-poster.pdf';
    const objectUrl = window.URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = objectUrl;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.URL.revokeObjectURL(objectUrl);
    return { filename };
  },

  // Feedback Kiosk Devices & Questionnaire Assignment
  async listFeedbackDevices() {
    return apiService.request('/feedback/devices');
  },
  async assignQuestionnaireDevices(questionnaireId, dispenserIds = []) {
    return apiService.request(`/feedback/questionnaires/${questionnaireId}/assign-devices`, {
      method: 'PUT',
      body: JSON.stringify({ dispenserIds })
    });
  },

  // Reporting & Response Review
  async getSummaryReport(filters = {}) {
    return apiService.request(`/feedback/reports/summary${buildQuery(filters)}`);
  },
  async listResponses(params = {}) {
    return apiService.request(`/feedback/reports/responses${buildQuery(params)}`);
  },
  async getResponseDetail(id) {
    return apiService.request(`/feedback/reports/responses/${id}`);
  },
  async updateComplaintStatus(id, payload) {
    return apiService.request(`/feedback/reports/responses/${id}/complaint`, {
      method: 'PATCH',
      body: JSON.stringify(payload)
    });
  },

  // Binary Excel / CSV Export
  async exportReport(filters = {}, format = 'xlsx') {
    const token = getStoredToken();
    const url = `${apiService.baseUrl}/feedback/reports/export`;
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {})
      },
      body: JSON.stringify({ ...filters, format })
    });
    if (!res.ok) {
      let msg = `Export failed (HTTP ${res.status})`;
      try {
        const errData = await res.json();
        if (errData?.error) msg = errData.error;
      } catch (_) {}
      throw new Error(msg);
    }
    const blob = await res.blob();
    const disposition = res.headers.get('Content-Disposition') || '';
    const match = /filename="([^"]+)"/i.exec(disposition);
    const filename = match ? match[1] : `feedback-report.${format === 'csv' ? 'csv' : 'xlsx'}`;
    const objectUrl = window.URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = objectUrl;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.URL.revokeObjectURL(objectUrl);
    return { filename };
  },

  // Head Office Pull Sync
  async getSyncStatus() {
    return apiService.request('/feedback/sync/status');
  },
  async triggerPullSync() {
    return apiService.request('/feedback/sync/pull', { method: 'POST' });
  }
};
