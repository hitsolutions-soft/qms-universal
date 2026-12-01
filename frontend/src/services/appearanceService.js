import { apiService } from './apiService';

export const appearanceService = {
  async getPreferences(counterId = null) {
    const qs = counterId ? `?counterId=${encodeURIComponent(counterId)}` : '';
    return apiService.get(`/auth/ui-preferences${qs}`);
  },

  async setAdminAppearance(appearance) {
    return apiService.put('/auth/ui-preferences', {
      scope: 'admin',
      appearance
    });
  },

  async setCounterAppearance(counterId, appearance) {
    return apiService.put('/auth/ui-preferences', {
      scope: 'counter',
      counterId,
      appearance
    });
  }
};
