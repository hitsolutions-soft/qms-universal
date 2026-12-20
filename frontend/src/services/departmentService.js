import { apiService } from './apiService';

export const departmentService = {
  async getDisplayData(deptCode) {
    try {
      if (!deptCode) return null;
      const data = await apiService.get(`/displays/${encodeURIComponent(deptCode)}/data`);
      return data;
    } catch (error) {
      console.warn('%s', `[departmentService] Display data unavailable for ${deptCode}:`, error?.message || error);
      return null;
    }
  },

  async getDepartments() {
    try {
      const departments = await apiService.get('/departments');
      console.log(`✅ Loaded ${departments.length} departments`);
      return Array.isArray(departments) ? departments : [];
    } catch (error) {
      console.error('❌ Error fetching departments:', error);
      return [];
    }
  },

  async getDepartmentByCode(code) {
    try {
      const departments = await this.getDepartments();
      const cleanCode = (code || '').toLowerCase().trim();
      const department = departments.find(dept => 
        (dept.code && dept.code.toLowerCase() === cleanCode) ||
        (dept._id && String(dept._id) === String(code)) ||
        (dept.name && dept.name.toLowerCase() === cleanCode)
      );
      return department || null;
    } catch (error) {
      console.error('Error fetching department by code:', error);
      return null;
    }
  },

  async getQueue(departmentId) {
    try {
      const queue = await apiService.get(`/departments/${departmentId}/queue`);
      console.log(`✅ Queue loaded for department ${departmentId}: ${queue.length} tickets`);
      return queue;
    } catch (error) {
      console.error('Error fetching department queue:', error);
      return [];
    }
  },

  async getHeldTickets(departmentId) {
    try {
      const tickets = await apiService.get(`/departments/${departmentId}/held`);
      console.log(`✅ Held tickets loaded for department ${departmentId}: ${tickets.length} tickets`);
      return Array.isArray(tickets) ? tickets : [];
    } catch (error) {
      console.error('Error fetching department held tickets:', error);
      throw error;
    }
  },

  async getDepartmentStats(departmentId) {
    try {
      const stats = await apiService.get(`/departments/${departmentId}/stats`);
      return stats;
    } catch (error) {
      console.error('Error fetching department stats:', error);
      return { 
        waitingCount: 0, 
        avgWaitTime: 15,
        servedToday: 0,
        totalServed: 0
      };
    }
  },

  async updateDepartment(departmentId, data) {
    try {
      const result = await apiService.put(`/departments/${departmentId}`, data);
      console.log(`✅ Department ${departmentId} updated successfully`);
      return result;
    } catch (error) {
      console.error('Error updating department:', error);
      throw error;
    }
  },

  // Helper method to generate mock queue data - disabled for production
  generateMockQueue(departmentId) {
    return [];
  },

  // Get all departments including inactive (for admin)
  async getAllDepartments() {
    try {
      const departments = await apiService.get('/departments/all');
      return departments;
    } catch (error) {
      console.error('Error fetching all departments:', error);
      return this.getDepartments(); // Fallback to active departments
    }
  },

  // Get every department for counter ticket transfers, including inactive departments.
  async getTransferDepartments() {
    try {
      const departments = await apiService.get('/departments/all');
      const safeDepartments = Array.isArray(departments) ? departments : [];

      console.info('[Transfer Departments] Loaded departments from /departments/all', {
        total: safeDepartments.length,
        departments: safeDepartments.map(dept => ({
          name: dept.name,
          active: dept.active !== false
        }))
      });

      return safeDepartments;
    } catch (error) {
      console.error('[Transfer Departments] Failed to fetch /departments/all:', error);

      // Last-resort compatibility fallback: merge active and inactive results
      // without changing the customer-facing /departments default behavior.
      const [activeDepartments, inactiveDepartments] = await Promise.all([
        apiService.get('/departments'),
        apiService.get('/departments?active=false')
      ]);

      const mergedDepartments = [
        ...(Array.isArray(activeDepartments) ? activeDepartments : []),
        ...(Array.isArray(inactiveDepartments) ? inactiveDepartments : [])
      ];
      const uniqueDepartments = Array.from(
        new Map(mergedDepartments.map(dept => [dept._id, dept])).values()
      );

      console.info('[Transfer Departments] Loaded departments from active/inactive fallback', {
        total: uniqueDepartments.length,
        departments: uniqueDepartments.map(dept => ({
          name: dept.name,
          active: dept.active !== false
        }))
      });

      return uniqueDepartments;
    }
  }
};
