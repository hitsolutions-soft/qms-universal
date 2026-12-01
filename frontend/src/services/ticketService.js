import { apiService } from './apiService';

export const ticketService = {
  async generateTicket(ticketData, options = {}) {
    try {
      console.log('🎫 Generating ticket via API:', ticketData);
      
      const apiData = {
        departmentId: ticketData.departmentId,
        patientName: ticketData.patientName || null,
        patientPhone: ticketData.patientPhone || null,
        priority: ticketData.priority || 'normal',
        dispenserId: ticketData.dispenserId || null,
        requestId: ticketData.requestId || null
      };

      const response = await apiService.post('/tickets/generate', apiData, options);
      
      if (response.success) {
        console.log('✅ Ticket generated via API:', response.ticket);
        return {
          ticket: response.ticket,
          printToken: response.printToken
        };
      } else {
        throw new Error(response.error || 'Failed to generate ticket');
      }
      
    } catch (error) {
      console.error('❌ Error generating ticket:', error);
      throw error;
    }
  },

  async recoverTicket(requestId) {
    try {
      if (!requestId) return null;
      const response = await apiService.get(`/tickets/recovery/${encodeURIComponent(requestId)}`);
      if (response && response.success && response.ticket) {
        return {
          ticket: response.ticket,
          printToken: response.printToken
        };
      }
      return null;
    } catch (error) {
      console.warn('Ticket recovery lookup:', error.message);
      return null;
    }
  },

  async getDepartments() {
    try {
      const departments = await apiService.get('/departments');
      console.log(`✅ Loaded ${departments.length} departments from API`);
      return Array.isArray(departments) ? departments : [];
    } catch (error) {
      console.error('❌ Error fetching departments:', error);
      return [];
    }
  },

  async getQueueStats() {
    try {
      const stats = await apiService.get('/tickets/queue-stats');
      return Array.isArray(stats) ? stats : [];
    } catch (error) {
      console.error('❌ Error fetching queue stats:', error);
      return [];
    }
  },

  async getQueue(departmentId) {
    try {
      const queue = await apiService.get(`/tickets/queue/${departmentId}`);
      console.log(`✅ Queue loaded from API for department ${departmentId}: ${queue.length} tickets`);
      return queue;
    } catch (error) {
      console.error('❌ Error fetching queue:', error);
      return [];
    }
  },

  async getDepartmentQueue(departmentId) {
    try {
      const response = await apiService.get(`/tickets/department/${departmentId}/queue-enhanced`);
      return response;
    } catch (error) {
      console.error('❌ Error fetching enhanced queue:', error);
      return this.getQueue(departmentId);
    }
  },

  async getLastTicket(departmentId) {
    try {
      const lastTicket = await apiService.get(`/tickets/department/${departmentId}/last`);
      return lastTicket;
    } catch (error) {
      console.error('❌ Error getting last ticket:', error);
      return null;
    }
  },

  async callNextTicket(counterId) {
    try {
      console.log(`📞 Calling next ticket for counter ${counterId} via API...`);
      const result = await apiService.post(`/counters/${counterId}/call-next`);
      console.log('✅ Next ticket called via API:', result);
      return result;
    } catch (error) {
      console.error('❌ Error calling next ticket:', error);
      throw error;
    }
  },

  async completeTicket(ticketId) {
    try {
      console.log(`✅ Completing ticket ${ticketId} via API...`);
      const result = await apiService.post(`/tickets/complete/${ticketId}`);
      console.log('✅ Ticket completed via API');
      return result;
    } catch (error) {
      console.error('❌ Error completing ticket:', error);
      throw error;
    }
  },

  async serveTicket(ticketId) {
    try {
      console.log(`🩺 Serving ticket ${ticketId} via API...`);
      const result = await apiService.post(`/tickets/serve/${ticketId}`);
      console.log('✅ Ticket marked as serving via API');
      return result;
    } catch (error) {
      console.error('❌ Error serving ticket:', error);
      throw error;
    }
  }
};

export default ticketService;