import { apiService } from './apiService';

export const adminService = {
  async getStats(bypassCache = false) {
    try {
      return await apiService.get(`/analytics/stats${bypassCache ? '?refresh=true' : ''}`);
    } catch (error) {
      console.error('Error fetching stats:', error);
      throw error;
    }
  },

  async getDepartments() {
    try {
      return await apiService.get('/departments');
    } catch (error) {
      console.error('Error fetching departments:', error);
      throw error;
    }
  },

  async getAllDepartments() {
    try {
      return await apiService.get('/departments/all');
    } catch (error) {
      console.error('Error fetching all departments:', error);
      throw error;
    }
  },

  async getCounters() {
    try {
      return await apiService.get('/counters');
    } catch (error) {
      console.error('Error fetching counters:', error);
      throw error;
    }
  },

  async updateCounter(counterId, counterData) {
    try {
      return await apiService.put(`/counters/${counterId}`, counterData);
    } catch (error) {
      console.error('Error updating counter:', error);
      throw error;
    }
  },

  async updateCounterStatus(counterId, status) {
    try {
      return await apiService.put(`/counters/${counterId}/status`, { status });
    } catch (error) {
      console.error('Error updating counter status:', error);
      throw error;
    }
  },

  async enableCounter(counterId) {
    try {
      return await apiService.put(`/counters/${counterId}/enable`);
    } catch (error) {
      console.error('Error enabling counter:', error);
      throw error;
    }
  },

  async disableCounter(counterId) {
    try {
      return await apiService.put(`/counters/${counterId}/disable`);
    } catch (error) {
      console.error('Error disabling counter:', error);
      throw error;
    }
  },

  async generateCounterCredentials(counterId, credentials = {}) {
    try {
      return await apiService.post(`/counters/${counterId}/credentials`, credentials);
    } catch (error) {
      console.error('Error generating counter credentials:', error);
      throw error;
    }
  },

  async repairCounterOperator(counterId, data = {}) {
    try {
      return await apiService.post(`/counters/${counterId}/repair-operator`, data);
    } catch (error) {
      console.error('Error repairing counter operator:', error);
      throw error;
    }
  },

  async resetOperatorLoginLink(counterId) {
    try {
      return await apiService.post(`/counters/${counterId}/reset-operator-link`);
    } catch (error) {
      console.error('Error resetting operator login link:', error);
      throw error;
    }
  },

  async revealCounterPassword(counterId, adminPassword = null) {
    try {
      const payload = adminPassword ? { adminPassword } : {};
      return await apiService.post(`/counters/${counterId}/reveal-password`, payload);
    } catch (error) {
      console.error('Error revealing counter password:', error);
      throw error;
    }
  },

  async testCounterConnection(counterId) {
    try {
      return await apiService.post(`/counters/${counterId}/test-connection`);
    } catch (error) {
      console.error('Error testing counter connection:', error);
      throw error;
    }
  },

  async skipCounterTicket(counterId) {
    try {
      return await apiService.post(`/counters/${counterId}/skip`);
    } catch (error) {
      console.error('Error skipping counter ticket:', error);
      throw error;
    }
  },

  async getActivities(limit = 50) {
    try {
      return await apiService.get(`/activities?limit=${limit}`);
    } catch (error) {
      console.error('Error fetching activities:', error);
      return [];
    }
  },

  async getQueue(departmentId) {
    try {
      return await apiService.get(`/departments/${departmentId}/queue`);
    } catch (error) {
      console.error('Error fetching queue:', error);
      return [];
    }
  },

  async callNextTicket(counterId) {
    try {
      return await apiService.post(`/counters/${counterId}/call-next`);
    } catch (error) {
      console.error('Error calling next ticket:', error);
      throw error;
    }
  },

  async completeTicket(counterId) {
    try {
      return await apiService.post(`/counters/${counterId}/complete`);
    } catch (error) {
      console.error('Error completing ticket:', error);
      throw error;
    }
  },

  async serveTicket(counterId) {
    try {
      return await apiService.post(`/counters/${counterId}/serve`);
    } catch (error) {
      console.error('Error serving ticket:', error);
      throw error;
    }
  },

  async serveTicketById(ticketId) {
    try {
      return await apiService.post(`/tickets/serve/${ticketId}`);
    } catch (error) {
      console.error('Error serving ticket by ID:', error);
      throw error;
    }
  },

  async recallTicket(counterId) {
    try {
      return await apiService.post(`/counters/${counterId}/recall`);
    } catch (error) {
      console.error('Error recalling ticket:', error);
      throw error;
    }
  },

  async createCounter(counterData) {
    try {
      return await apiService.post('/counters', counterData);
    } catch (error) {
      console.error('Error creating counter:', error);
      throw error;
    }
  },

  async deleteCounter(counterId) {
    try {
      return await apiService.delete(`/counters/${counterId}`);
    } catch (error) {
      console.error('Error deleting counter:', error);
      throw error;
    }
  },

  async callSpecificTicket(ticketId, counterId) {
    try {
      return await apiService.post('/tickets/call-specific', { ticketId, counterId });
    } catch (error) {
      console.error('Error calling specific ticket:', error);
      throw error;
    }
  },

  async skipTicket(ticketId) {
    try {
      return await apiService.post(`/tickets/${ticketId}/skip`);
    } catch (error) {
      console.error('Error skipping ticket:', error);
      throw error;
    }
  },

  async generateReport(filters) {
    try {
      return await apiService.post('/analytics/reports', filters);
    } catch (error) {
      console.error('Error generating report:', error);
      throw error;
    }
  },

  /**
   * Export analytics report as PDF or Excel (.xlsx) using the same filtered dataset.
   * Prevents duplicate concurrent downloads for the same format via caller-side locking;
   * server also returns 429 if an identical export is already in flight.
   */
  async exportReport(filters, format = 'pdf') {
    const normalized = String(format || 'pdf').toLowerCase() === 'excel' ? 'xlsx' : String(format || 'pdf').toLowerCase();
    const url = `${apiService.getBaseUrl()}/analytics/reports/export`;
    const token = apiService.getToken();
    const headers = { 'Content-Type': 'application/json' };
    if (token) headers.Authorization = `Bearer ${token}`;

    const response = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({ ...filters, format: normalized })
    });

    if (!response.ok) {
      const errJson = await response.json().catch(() => ({}));
      const error = new Error(errJson.error || errJson.message || `Export failed (HTTP ${response.status})`);
      error.status = response.status;
      error.code = errJson.code;
      throw error;
    }

    const blob = await response.blob();
    const disposition = response.headers.get('Content-Disposition') || '';
    const match = /filename="?([^";]+)"?/i.exec(disposition);
    const fallbackExt = normalized === 'xlsx' ? 'xlsx' : 'pdf';
    const filename = match?.[1]
      || `analytics-report-${filters?.startDate || 'start'}-to-${filters?.endDate || 'end'}.${fallbackExt}`;

    if (typeof window !== 'undefined' && window.URL && document.createElement) {
      const downloadUrl = window.URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = downloadUrl;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      window.URL.revokeObjectURL(downloadUrl);
      document.body.removeChild(a);
    }

    return {
      blob,
      filename,
      ticketCount: response.headers.get('X-Report-Ticket-Count'),
      truncated: response.headers.get('X-Report-Truncated') === '1'
    };
  },

  // Department management methods
  async createDepartment(departmentData) {
    try {
      return await apiService.post('/departments', departmentData);
    } catch (error) {
      console.error('Error creating department:', error);
      throw error;
    }
  },

  async deleteDepartment(departmentId) {
    try {
      return await apiService.delete(`/departments/${departmentId}`);
    } catch (error) {
      console.error('Error deleting department:', error);
      throw error;
    }
  },

  async updateDepartment(departmentId, data) {
    try {
      return await apiService.put(`/departments/${departmentId}`, data);
    } catch (error) {
      console.error('Error updating department:', error);
      throw error;
    }
  },

  async toggleDepartmentActive(departmentId) {
    try {
      return await apiService.patch(`/departments/${departmentId}/toggle-active`);
    } catch (error) {
      console.error('Error toggling department status:', error);
      throw error;
    }
  },

  async startQueue(departmentId) {
    try {
      return await apiService.post(`/departments/${departmentId}/start-queue`);
    } catch (error) {
      console.error('Error starting queue:', error);
      throw error;
    }
  },

  async pauseQueue(departmentId) {
    try {
      return await apiService.post(`/departments/${departmentId}/pause-queue`);
    } catch (error) {
      console.error('Error pausing queue:', error);
      throw error;
    }
  },

  async resumeQueue(departmentId) {
    try {
      return await apiService.post(`/departments/${departmentId}/resume-queue`);
    } catch (error) {
      console.error('Error resuming queue:', error);
      throw error;
    }
  },

  async endQueue(departmentId) {
    try {
      return await apiService.post(`/departments/${departmentId}/end-queue`);
    } catch (error) {
      console.error('Error ending queue:', error);
      throw error;
    }
  },

  async resetSystem() {
    try {
      return await apiService.post('/system/reset');
    } catch (error) {
      console.error('Error resetting system:', error);
      throw error;
    }
  },

  async getDepartmentStats(departmentId) {
    try {
      return await apiService.get(`/departments/${departmentId}/stats`);
    } catch (error) {
      console.error('Error fetching department stats:', error);
      throw error;
    }
  },

  async reassignCounter(counterId, newDepartmentId) {
    try {
      return await apiService.put(`/counters/${counterId}/department`, {
        departmentId: newDepartmentId
      });
    } catch (error) {
      console.error('Error reassigning counter:', error);
      throw error;
    }
  },

  async transferTicket(counterId, newDepartmentId) {
    try {
      return await apiService.post(`/counters/${counterId}/transfer`, {
        newDepartmentId
      });
    } catch (error) {
      console.error('Error transferring ticket:', error);
      throw error;
    }
  },

  async createBackup() {
    try {
      return await apiService.post('/system/backup');
    } catch (error) {
      console.error('Error creating backup:', error);
      throw error;
    }
  },

  async restoreBackup(backupData) {
    try {
      return await apiService.post('/system/restore', backupData);
    } catch (error) {
      console.error('Error restoring backup:', error);
      throw error;
    }
  },

  async cancelTicket(counterId) {
    try {
      return await apiService.post(`/counters/${counterId}/cancel`);
    } catch (error) {
      console.error('Error cancelling ticket:', error);
      throw error;
    }
  },

  async holdTicket(counterId) {
    try {
      return await apiService.post(`/counters/${counterId}/hold`);
    } catch (error) {
      console.error('Error holding ticket:', error);
      throw error;
    }
  },

  async resumeTicket(ticketId) {
    try {
      return await apiService.post(`/tickets/${ticketId}/resume`);
    } catch (error) {
      console.error('Error resuming ticket:', error);
      throw error;
    }
  },

  async createCounterUser(counterId, data) {
    try {
      return await apiService.post(`/auth/counters/${counterId}/create-user`, data);
    } catch (error) {
      console.error('Error creating counter user:', error);
      throw error;
    }
  }
};
