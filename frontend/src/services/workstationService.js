import { apiService } from './apiService';

/**
 * Workstation registration / heartbeat against the Main Server.
 * Installation role ≠ user authorization role.
 */
export const workstationService = {
  async list() {
    return apiService.get('/workstations');
  },

  async createPairingCode(ttlMinutes = 15) {
    return apiService.post('/workstations/pairing-code', { ttlMinutes });
  },

  async register(payload) {
    return apiService.post('/workstations/register', payload);
  },

  async heartbeat(payload) {
    return apiService.post('/workstations/heartbeat', payload);
  },

  async approve(id) {
    return apiService.post(`/workstations/${encodeURIComponent(id)}/approve`, {});
  },

  async disable(id) {
    return apiService.post(`/workstations/${encodeURIComponent(id)}/disable`, {});
  },

  async update(id, patch) {
    return apiService.patch(`/workstations/${encodeURIComponent(id)}`, patch);
  }
};

export default workstationService;
