import { apiService } from './apiService';

export const displayService = {
  /** 
   * Generate a unique display ID
   */
  async generateDisplayId() {
    try {
      const result = await apiService.get('/displays/generate-id');
      return result;
    } catch (error) {
      console.error('Error generating display ID:', error);
      return { success: false, displayId: 'WAIT-01' };
    }
  },

  /** 
   * Get all registered displays
   */
  async getAllDisplays() {
    try {
      console.log('📺 Fetching all displays...');
      const response = await apiService.get('/displays');
      if (response && response.success) {
        return response;
      }
      if (Array.isArray(response)) {
        return { success: true, displays: response, serverIp: '127.0.0.1' };
      }
      return { success: true, displays: response.displays || [], serverIp: response.serverIp || '127.0.0.1' };
    } catch (error) {
      console.error('❌ Error fetching displays:', error);
      return { success: false, displays: [], serverIp: '127.0.0.1', error: error.message };
    }
  },

  /** 
   * Get a single display configuration by ID 
   */
  async getDisplay(displayId) {
    try {
      console.log(`📺 Fetching display configuration for ${displayId}...`);
      const response = await apiService.get(`/displays/${displayId}`);
      if (response && response.success && response.display) {
        return response.display;
      }
      // Never invent another device identity when the requested display is missing
      if (!response || response.success === false) {
        const err = new Error(response?.message || `Display device "${displayId}" not found`);
        err.status = 404;
        err.code = response?.code || 'DISPLAY_NOT_FOUND';
        throw err;
      }
      return response;
    } catch (error) {
      console.error('❌ Error fetching display configuration:', error);
      throw error;
    }
  },

  /** 
   * Get display live data (tickets, counters, department counts)
   */
  async getDisplayData(displayId) {
    try {
      console.log(`📊 Fetching live data for display ${displayId}...`);
      const data = await apiService.get(`/displays/${displayId}/data`);

      data.currentTickets = data.currentTickets || [];
      data.departmentCounts = data.departmentCounts || [];
      data.counters = data.counters || [];

      return data;
    } catch (error) {
      console.error('❌ Error fetching display data:', error);
      if (error?.status === 404 || error?.statusCode === 404 || error?.code === 'DISPLAY_NOT_FOUND' || error?.message?.includes('not found')) {
        throw error;
      }
      // Transient network errors: empty live payload only — do not invent another display
      return {
        currentTickets: [],
        departmentCounts: [],
        counters: [],
        lastUpdated: new Date(),
        isTransientEmpty: true
      };
    }
  },

  /** 
   * Create a new display device
   */
  async createDisplay(displayData) {
    try {
      console.log('➕ Registering new display device:', displayData);
      const result = await apiService.post('/displays', displayData);
      return result;
    } catch (error) {
      console.error('❌ Error creating display device:', error);
      throw error;
    }
  },

  /** 
   * Update display configuration 
   */
  async updateDisplay(displayId, displayData) {
    try {
      console.log(`⚙️ Updating display ${displayId} configuration...`);
      const result = await apiService.put(`/displays/${displayId}`, displayData);
      console.log('✅ Display settings updated successfully');
      return result;
    } catch (error) {
      console.error('❌ Error updating display:', error);
      throw error;
    }
  },

  /** 
   * Toggle display status (enable/disable)
   */
  async toggleDisplayStatus(displayId, enabled) {
    try {
      const result = await apiService.patch(`/displays/${displayId}/toggle`, { enabled });
      return result;
    } catch (error) {
      console.error('❌ Error toggling display status:', error);
      throw error;
    }
  },

  /** 
   * Test display connection
   */
  async testConnection(displayId) {
    try {
      const result = await apiService.get(`/displays/${displayId}/test-connection`);
      return result;
    } catch (error) {
      console.error('❌ Error testing display connection:', error);
      throw error;
    }
  },

  /** 
   * Delete / Deactivate a display device
   */
  async deleteDisplay(displayId) {
    try {
      const result = await apiService.delete(`/displays/${displayId}`);
      return result;
    } catch (error) {
      console.error('❌ Error deleting display device:', error);
      throw error;
    }
  },

  /** 
   * Validate display settings
   */
  validateDisplaySettings(settings) {
    const defaults = {
      showLogo: true,
      showAds: true,
      theme: 'default',
      customMessage: '',
      adInterval: 30,
      backgroundColor: '#1a5276',
      textColor: '#ffffff'
    };

    return {
      ...defaults,
      ...settings
    };
  },

  /** 
   * Get display by type
   */
  async getDisplaysByType(type) {
    try {
      const response = await this.getAllDisplays();
      const list = response.displays || response || [];
      return Array.isArray(list) ? list.filter(display => display.type === type) : [];
    } catch (error) {
      console.error('Error filtering displays by type:', error);
      return [];
    }
  }
};