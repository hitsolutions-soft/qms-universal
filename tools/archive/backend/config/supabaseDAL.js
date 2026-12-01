const crypto = require('crypto');
const supabaseManager = require('./supabase');
const credentialVault = require('../utils/credentialVault');

/**
 * Normalizes a database row from Supabase:
 * - Adds an `_id` alias pointing to `id` for frontend backward-compatibility.
 * - Recursively normalizes populated nested objects or arrays if present.
 */
function normalizeRow(row) {
  if (!row || typeof row !== 'object') return row;
  if (row instanceof Date || Buffer.isBuffer(row)) return row;
  if (Array.isArray(row)) {
    return row.map(normalizeRow);
  }

  const normalized = { ...row };
  if (normalized.id !== undefined && normalized._id === undefined) {
    normalized._id = normalized.id;
  }

  // Normalize common snake_case properties to camelCase for frontend compatibility
  const fieldMappings = {
    counter_number: 'counterNumber',
    department_id: 'departmentId',
    current_ticket_id: 'currentTicketId',
    tickets_served_today: 'ticketsServedToday',
    last_activity: 'lastActivity',
    is_deleted: 'isDeleted',
    operator_login_token: 'operatorLoginToken',
    created_at: 'createdAt',
    updated_at: 'updatedAt',
    hospital_name: 'hospitalName',
    hospital_logo: 'hospitalLogo',
    hospital_tagline: 'hospitalTagline',
    is_setup_complete: 'isSetupComplete',
    auto_call: 'autoCall',
    sound_notifications: 'soundNotifications',
    display_announcements: 'displayAnnouncements',
    max_wait_time: 'maxWaitTime',
    priority_rules: 'priorityRules',
    waiting_screen: 'waitingScreen',
    patient_counter_screen: 'patientCounterScreen',
    dispenser_settings: 'dispenserSettings',
    counter_screen: 'counterScreen',
    individual_waiting: 'individualWaiting',
    voice_settings: 'voiceSettings',
    backup_settings: 'backupSettings',
    waiting_screen_settings: 'waitingScreenSettings',
    device_token: 'deviceToken',
    last_ping: 'lastPing',
    ip_address: 'ipAddress',
    display_id: 'displayId',
    dispenser_id: 'dispenserId',
    current_content: 'currentContent',
    last_updated: 'lastUpdated',
    device_identifier: 'deviceIdentifier',
    device_type: 'deviceType',
    ticket_number: 'ticketNumber',
    patient_id: 'patientId',
    patient_name: 'patientName',
    patient_phone: 'patientPhone',
    priority_score: 'priorityScore',
    assigned_counter_id: 'assignedCounterId',
    assigned_counter_number: 'assignedCounterNumber',
    call_count: 'callCount',
    transferred_from_id: 'transferredFromId',
    original_ticket_id: 'originalTicketId',
    called_at: 'calledAt',
    served_at: 'servedAt',
    completed_at: 'completedAt',
    skipped_at: 'skippedAt',
    cancelled_at: 'cancelledAt',
    transferred_at: 'transferredAt',
    estimated_wait_time: 'estimatedWaitTime',
    generated_at: 'generatedAt',
    is_active: 'isActive',
    last_login: 'lastLogin',
    login_attempts: 'loginAttempts',
    lock_until: 'lockUntil',
    session_expiry: 'sessionExpiry',
    expires_at: 'expiresAt',
    revoked_at: 'revokedAt',
    user_id: 'userId',
    ticket_id: 'ticketId',
    counter_id: 'counterId',
    queue_status: 'queueStatus',
    current_sequence: 'currentSequence',
    display_settings: 'displaySettings',
    original_filename: 'originalFilename',
    storage_path: 'storagePath',
    mime_type: 'mimeType',
    file_size: 'fileSize'
  };

  for (const [snake, camel] of Object.entries(fieldMappings)) {
    if (normalized[snake] !== undefined && normalized[camel] === undefined) {
      normalized[camel] = normalized[snake];
    }
  }

  // Nested object normalization
  for (const key of Object.keys(normalized)) {
    if (normalized[key] && typeof normalized[key] === 'object') {
      normalized[key] = normalizeRow(normalized[key]);
    }
  }

  delete normalized.encrypted_password;
  delete normalized.encryptedPassword;

  return normalized;
}

/**
 * Supabase Data Access Layer (DAL)
 */
class SupabaseDAL {
  get client() {
    return supabaseManager.getServiceClient();
  }

  // ==========================================
  // DEPARTMENTS
  // ==========================================

  async getDepartments(options = {}) {
    let query = this.client
      .from('departments')
      .select(`
        *,
        counters:counters(*)
      `)
      .order('name');

    if (options.active !== undefined && options.active !== 'all') {
      query = query.eq('active', options.active !== false && options.active !== 'false');
    }

    const { data, error } = await query;
    if (error) throw error;
    return (data || []).map(normalizeRow);
  }

  async getDepartmentById(id) {
    if (!id) return null;
    try {
      const { data, error } = await this.client
        .from('departments')
        .select(`
          *,
          counters:counters(*)
        `)
        .eq('id', id)
        .maybeSingle();

      if (error) {
        return await this.getDepartmentByCode(id);
      }
      if (data) return normalizeRow(data);
      return await this.getDepartmentByCode(id);
    } catch (err) {
      return await this.getDepartmentByCode(id);
    }
  }

  async getDepartmentByCode(code) {
    if (!code) return null;
    const { data, error } = await this.client
      .from('departments')
      .select(`
        *,
        counters:counters(*)
      `)
      .ilike('code', code.trim())
      .maybeSingle();

    if (error) throw error;
    return normalizeRow(data);
  }

  async createDepartment(deptData) {
    const payload = {
      name: deptData.name ? deptData.name.trim() : '',
      code: deptData.code ? deptData.code.trim().toUpperCase() : '',
      prefix: deptData.prefix ? deptData.prefix.trim().toUpperCase() : 'A',
      estimated_wait_time: deptData.estimatedWaitTime || deptData.estimated_wait_time || 15,
      active: deptData.active !== undefined ? Boolean(deptData.active) : true,
      queue_status: deptData.queueStatus || deptData.queue_status || 'active',
      display_settings: deptData.displaySettings || deptData.display_settings || {
        backgroundColor: '#1a5276',
        textColor: '#ffffff',
        showInDispenser: true
      }
    };

    const { data, error } = await this.client
      .from('departments')
      .insert(payload)
      .select()
      .single();

    if (error) throw error;
    return normalizeRow(data);
  }

  async updateDepartment(id, updates) {
    const payload = {};
    if (updates.name !== undefined) payload.name = updates.name.trim();
    if (updates.code !== undefined) payload.code = updates.code.trim().toUpperCase();
    if (updates.prefix !== undefined) payload.prefix = updates.prefix.trim().toUpperCase();
    if (updates.estimatedWaitTime !== undefined) payload.estimated_wait_time = updates.estimatedWaitTime;
    if (updates.estimated_wait_time !== undefined) payload.estimated_wait_time = updates.estimated_wait_time;
    if (updates.active !== undefined) payload.active = Boolean(updates.active);
    if (updates.queueStatus !== undefined) payload.queue_status = updates.queueStatus;
    if (updates.queue_status !== undefined) payload.queue_status = updates.queue_status;
    if (updates.currentSequence !== undefined) payload.current_sequence = updates.currentSequence;
    if (updates.current_sequence !== undefined) payload.current_sequence = updates.current_sequence;
    if (updates.displaySettings !== undefined) payload.display_settings = updates.displaySettings;
    if (updates.display_settings !== undefined) payload.display_settings = updates.display_settings;

    const { data, error } = await this.client
      .from('departments')
      .update(payload)
      .eq('id', id)
      .select(`
        *,
        counters:counters(*)
      `)
      .single();

    if (error) throw error;
    return normalizeRow(data);
  }

  async deleteDepartment(id) {
    const { error } = await this.client
      .from('departments')
      .delete()
      .eq('id', id);

    if (error) throw error;
    return true;
  }

  // ==========================================
  // COUNTERS
  // ==========================================

  async getCounters(filter = {}) {
    let rawCounters = [];
    try {
      let query = this.client
        .from('counters')
        .select(`
          *,
          department:departments(*),
          current_ticket:tickets!counters_current_ticket_id_fkey(
            *,
            department:departments(*)
          )
        `)
        .eq('is_deleted', false)
        .order('counter_number');

      if (filter.departmentId || filter.department) {
        const deptVal = filter.departmentId || filter.department;
        if (Array.isArray(deptVal)) {
          query = query.in('department_id', deptVal);
        } else {
          query = query.eq('department_id', deptVal);
        }
      }
      if (filter.status) {
        if (Array.isArray(filter.status)) {
          query = query.in('status', filter.status);
        } else {
          query = query.eq('status', filter.status);
        }
      }
      if (filter.enabled !== undefined) {
        query = query.eq('enabled', Boolean(filter.enabled));
      }

      const { data, error } = await query;
      if (error) throw error;
      rawCounters = data || [];
    } catch (err) {
      if (err.code === 'PGRST200' || err.message?.includes('relationship')) {
        // Fallback without explicit FK hint
        let fallbackQuery = this.client
          .from('counters')
          .select(`
            *,
            department:departments(*)
          `)
          .eq('is_deleted', false)
          .order('counter_number');

        if (filter.departmentId || filter.department) {
          const deptVal = filter.departmentId || filter.department;
          if (Array.isArray(deptVal)) {
            fallbackQuery = fallbackQuery.in('department_id', deptVal);
          } else {
            fallbackQuery = fallbackQuery.eq('department_id', deptVal);
          }
        }
        if (filter.status) {
          if (Array.isArray(filter.status)) {
            fallbackQuery = fallbackQuery.in('status', filter.status);
          } else {
            fallbackQuery = fallbackQuery.eq('status', filter.status);
          }
        }
        if (filter.enabled !== undefined) {
          fallbackQuery = fallbackQuery.eq('enabled', Boolean(filter.enabled));
        }

        const { data: fallbackData, error: fallbackError } = await fallbackQuery;
        if (fallbackError) throw fallbackError;
        rawCounters = fallbackData || [];

        // Populate active current tickets manually
        const ticketIds = rawCounters.map(c => c.current_ticket_id).filter(Boolean);
        if (ticketIds.length > 0) {
          const { data: tickets } = await this.client
            .from('tickets')
            .select(`*, department:departments(*)`)
            .in('id', ticketIds);

          const ticketMap = new Map((tickets || []).map(t => [t.id, t]));
          rawCounters.forEach(c => {
            if (c.current_ticket_id && ticketMap.has(c.current_ticket_id)) {
              c.current_ticket = ticketMap.get(c.current_ticket_id);
            }
          });
        }
      } else {
        throw err;
      }
    }

    return (rawCounters || []).map(counter => {
      const normalized = normalizeRow(counter);
      if (normalized.current_ticket) {
        normalized.currentTicket = normalizeRow(normalized.current_ticket);
      }
      return normalized;
    });
  }

  async getCounterById(id) {
    if (!id) return null;
    const strId = String(id).trim();
    const isUUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(strId);
    if (!isUUID && !strId.startsWith('mock-')) {
      const numMatch = strId.match(/^(?:counter[-_]|cnt[-_])?(\d+)$/i);
      if (numMatch) {
        const num = parseInt(numMatch[1], 10);
        const byNum = await this.getCounterByNumber(num);
        if (byNum) return byNum;
      }
    }
    let data = null;

    try {
      const { data: resData, error } = await this.client
        .from('counters')
        .select(`
          *,
          department:departments(*),
          current_ticket:tickets!counters_current_ticket_id_fkey(
            *,
            department:departments(*)
          )
        `)
        .eq('id', id)
        .maybeSingle();

      if (error) throw error;
      data = resData;
    } catch (err) {
      if (err.code === 'PGRST200' || err.message?.includes('relationship')) {
        const { data: fallbackData, error: fallbackError } = await this.client
          .from('counters')
          .select(`
            *,
            department:departments(*)
          `)
          .eq('id', id)
          .maybeSingle();

        if (fallbackError) throw fallbackError;
        data = fallbackData;

        if (data && data.current_ticket_id) {
          const { data: ticket } = await this.client
            .from('tickets')
            .select(`*, department:departments(*)`)
            .eq('id', data.current_ticket_id)
            .maybeSingle();
          if (ticket) data.current_ticket = ticket;
        }
      } else {
        throw err;
      }
    }

    if (!data) return null;

    const normalized = normalizeRow(data);
    if (normalized.current_ticket) {
      normalized.currentTicket = normalizeRow(normalized.current_ticket);
    }
    return normalized;
  }

  async getCounterByNumber(counterNumber) {
    if (counterNumber === null || counterNumber === undefined) return null;
    const num = parseInt(counterNumber, 10);
    if (isNaN(num)) return null;

    let data = null;
    try {
      const { data: resData, error } = await this.client
        .from('counters')
        .select(`
          *,
          department:departments(*),
          current_ticket:tickets!counters_current_ticket_id_fkey(
            *,
            department:departments(*)
          )
        `)
        .eq('counter_number', num)
        .eq('is_deleted', false)
        .maybeSingle();

      if (error) throw error;
      data = resData;
    } catch (err) {
      if (err.message && (err.message.includes('foreign key') || err.message.includes('relationship'))) {
        const { data: fallbackData, error: fallbackError } = await this.client
          .from('counters')
          .select(`*, department:departments(*)`)
          .eq('counter_number', num)
          .eq('is_deleted', false)
          .maybeSingle();

        if (fallbackError) throw fallbackError;
        data = fallbackData;
        if (data && data.current_ticket_id) {
          const { data: ticket } = await this.client
            .from('tickets')
            .select(`*, department:departments(*)`)
            .eq('id', data.current_ticket_id)
            .maybeSingle();
          if (ticket) data.current_ticket = ticket;
        }
      } else {
        throw err;
      }
    }

    if (!data) return null;
    const normalized = normalizeRow(data);
    if (normalized.current_ticket) {
      normalized.currentTicket = normalizeRow(normalized.current_ticket);
    }
    return normalized;
  }

  async getCounterByUsername(username) {
    if (!username) return null;
    const { data, error } = await this.client
      .from('counters')
      .select(`
        *,
        department:departments(*)
      `)
      .eq('username', username.trim())
      .eq('is_deleted', false)
      .maybeSingle();

    if (error) throw error;
    return normalizeRow(data);
  }

  generateOperatorLoginToken() {
    return crypto.randomBytes(24).toString('base64url');
  }

  async getCounterByOperatorLoginToken(token) {
    if (!token || typeof token !== 'string') return null;
    const cleaned = token.trim();
    if (!cleaned || cleaned.length < 16 || cleaned.length > 128) return null;
    const { data, error } = await this.client
      .from('counters')
      .select('id')
      .eq('operator_login_token', cleaned)
      .eq('is_deleted', false)
      .limit(1)
      .maybeSingle();
    if (error || !data) return null;
    return this.getCounterById(data.id);
  }

  async resetOperatorLoginToken(counterId) {
    if (!counterId) return null;
    const newToken = this.generateOperatorLoginToken();
    const { data, error } = await this.client
      .from('counters')
      .update({
        operator_login_token: newToken,
        updated_at: new Date().toISOString()
      })
      .eq('id', counterId)
      .eq('is_deleted', false)
      .select('id')
      .maybeSingle();
    if (error) throw error;
    if (!data) return null;
    return this.getCounterById(data.id);
  }

  async createCounter(counterData) {
    const payload = {
      counter_number: parseInt(counterData.counterNumber || counterData.counter_number),
      name: counterData.name ? counterData.name.trim() : `Counter ${counterData.counterNumber}`,
      department_id: counterData.departmentId || counterData.department_id || counterData.department,
      type: counterData.type || 'department',
      status: counterData.status || 'active',
      enabled: counterData.enabled !== undefined ? Boolean(counterData.enabled) : true,
      username: counterData.username ? counterData.username.trim() : null,
      password: counterData.password || null,
      operator_login_token: counterData.operatorLoginToken || counterData.operator_login_token || this.generateOperatorLoginToken(),
      settings: counterData.settings || { autoCall: true, soundEnabled: true },
      waiting_screen_settings: counterData.waitingScreenSettings || counterData.waiting_screen_settings || {},
      is_deleted: false,
      tickets_served_today: 0
    };

    const { data, error } = await this.client
      .from('counters')
      .insert(payload)
      .select(`
        *,
        department:departments(*)
      `)
      .single();

    if (error) throw error;
    return normalizeRow(data);
  }

  async updateCounter(id, updates) {
    const payload = {};
    if (updates.counterNumber !== undefined) payload.counter_number = parseInt(updates.counterNumber);
    if (updates.counter_number !== undefined) payload.counter_number = parseInt(updates.counter_number);
    if (updates.name !== undefined) payload.name = updates.name.trim();
    if (updates.departmentId !== undefined || updates.department !== undefined) {
      payload.department_id = updates.departmentId || updates.department;
    }
    if (updates.type !== undefined) payload.type = updates.type;
    if (updates.status !== undefined) payload.status = updates.status;
    if (updates.enabled !== undefined) payload.enabled = Boolean(updates.enabled);
    if (updates.username !== undefined) payload.username = updates.username ? updates.username.trim() : null;
    if (updates.password !== undefined) payload.password = updates.password;
    if (updates.operatorLoginToken !== undefined || updates.operator_login_token !== undefined) {
      payload.operator_login_token = updates.operatorLoginToken || updates.operator_login_token || null;
    }
    if (updates.settings !== undefined) payload.settings = updates.settings;
    if (updates.waitingScreenSettings !== undefined || updates.waiting_screen_settings !== undefined) {
      payload.waiting_screen_settings = updates.waitingScreenSettings || updates.waiting_screen_settings;
    }
    if (updates.currentTicketId !== undefined || updates.currentTicket !== undefined) {
      payload.current_ticket_id = updates.currentTicketId || updates.currentTicket || null;
    }
    if (updates.isDeleted !== undefined) payload.is_deleted = Boolean(updates.isDeleted);
    if (updates.ticketsServedToday !== undefined) payload.tickets_served_today = updates.ticketsServedToday;
    payload.last_activity = new Date().toISOString();

    let data = null;
    try {
      const { data: resData, error } = await this.client
        .from('counters')
        .update(payload)
        .eq('id', id)
        .select(`
          *,
          department:departments(*),
          current_ticket:tickets!counters_current_ticket_id_fkey(
            *,
            department:departments(*)
          )
        `)
        .single();

      if (error) throw error;
      data = resData;
    } catch (err) {
      if (err.code === 'PGRST200' || err.message?.includes('relationship')) {
        const { data: fallbackData, error: fallbackError } = await this.client
          .from('counters')
          .update(payload)
          .eq('id', id)
          .select(`
            *,
            department:departments(*)
          `)
          .single();

        if (fallbackError) throw fallbackError;
        data = fallbackData;

        if (data && data.current_ticket_id) {
          const { data: ticket } = await this.client
            .from('tickets')
            .select(`*, department:departments(*)`)
            .eq('id', data.current_ticket_id)
            .maybeSingle();
          if (ticket) data.current_ticket = ticket;
        }
      } else {
        throw err;
      }
    }

    const normalized = normalizeRow(data);
    if (normalized.current_ticket) {
      normalized.currentTicket = normalizeRow(normalized.current_ticket);
    }
    return normalized;
  }

  async deleteCounter(id) {
    // Soft delete
    const { data, error } = await this.client
      .from('counters')
      .update({
        is_deleted: true,
        enabled: false,
        status: 'offline',
        current_ticket_id: null,
        last_activity: new Date().toISOString()
      })
      .eq('id', id)
      .select()
      .single();

    if (error) throw error;
    return normalizeRow(data);
  }

  // ==========================================
  // STORED FUNCTIONS / RPC (ATOMIC QUEUE OPS)
  // ==========================================

  async callNextTicket(counterId, departmentId = null, actorName = 'system') {
    try {
      const { data, error } = await this.client.rpc('fn_call_next_ticket', {
        p_counter_id: counterId,
        p_department_id: departmentId,
        p_actor_name: actorName
      });

      if (error) {
        throw new Error(error.message || 'Database error occurred while calling next ticket');
      }
      if (!data) return null;

      // Parallelize ticket, counter, and waiting count queries in a single concurrent round-trip
      const targetDeptId = data.department_id || departmentId;
      const [populatedTicket, populatedCounter, waitingCount] = await Promise.all([
        this.getTicketById(data.id),
        this.getCounterById(counterId),
        targetDeptId ? this.getWaitingCount(targetDeptId) : Promise.resolve(0)
      ]);

      return {
        ticket: populatedTicket,
        counter: populatedCounter,
        waitingCount: waitingCount ?? 0
      };
    } catch (err) {
      console.error('❌ DAL callNextTicket error:', err.message);
      throw err;
    }
  }

  async serveTicket(counterId, actorName = 'system') {
    try {
      const { data, error } = await this.client.rpc('fn_serve_ticket', {
        p_counter_id: counterId,
        p_actor_name: actorName
      });

      if (error) {
        throw new Error(error.message || 'Failed to start serving ticket');
      }
      if (!data) return null;

      const targetDeptId = data.department_id;
      const [populatedTicket, populatedCounter, waitingCount] = await Promise.all([
        this.getTicketById(data.id),
        this.getCounterById(counterId),
        targetDeptId ? this.getWaitingCount(targetDeptId) : Promise.resolve(0)
      ]);

      return {
        ticket: populatedTicket,
        counter: populatedCounter,
        waitingCount: waitingCount ?? 0
      };
    } catch (err) {
      console.error('❌ DAL serveTicket error:', err.message);
      throw err;
    }
  }

  async completeTicket(counterId, actorName = 'system') {
    try {
      const { data, error } = await this.client.rpc('fn_complete_ticket', {
        p_counter_id: counterId,
        p_actor_name: actorName
      });

      if (error) {
        throw new Error(error.message || 'Failed to complete ticket');
      }
      if (!data) return null;

      const targetDeptId = data.department_id;
      const [populatedTicket, populatedCounter, waitingCount] = await Promise.all([
        this.getTicketById(data.id),
        this.getCounterById(counterId),
        targetDeptId ? this.getWaitingCount(targetDeptId) : Promise.resolve(0)
      ]);

      return {
        ticket: populatedTicket,
        counter: populatedCounter,
        waitingCount: waitingCount ?? 0
      };
    } catch (err) {
      console.error('❌ DAL completeTicket error:', err.message);
      throw err;
    }
  }

  async skipTicket(counterId, actorName = 'system') {
    try {
      const { data, error } = await this.client.rpc('fn_skip_ticket', {
        p_counter_id: counterId,
        p_actor_name: actorName
      });

      if (error) {
        throw new Error(error.message || 'Failed to skip ticket');
      }
      if (!data) return null;

      const targetDeptId = data.department_id;
      const [populatedTicket, populatedCounter, waitingCount] = await Promise.all([
        this.getTicketById(data.id),
        this.getCounterById(counterId),
        targetDeptId ? this.getWaitingCount(targetDeptId) : Promise.resolve(0)
      ]);

      return {
        ticket: populatedTicket,
        counter: populatedCounter,
        waitingCount: waitingCount ?? 0
      };
    } catch (err) {
      console.error('❌ DAL skipTicket error:', err.message);
      throw err;
    }
  }

  async cancelTicket(counterId, actorName = 'system') {
    try {
      const { data, error } = await this.client.rpc('fn_cancel_ticket', {
        p_counter_id: counterId,
        p_actor_name: actorName
      });

      if (error) {
        throw new Error(error.message || 'Failed to cancel ticket');
      }
      if (!data) return null;

      const targetDeptId = data.department_id;
      const [populatedTicket, populatedCounter, waitingCount] = await Promise.all([
        this.getTicketById(data.id),
        this.getCounterById(counterId),
        targetDeptId ? this.getWaitingCount(targetDeptId) : Promise.resolve(0)
      ]);

      return {
        ticket: populatedTicket,
        counter: populatedCounter,
        waitingCount: waitingCount ?? 0
      };
    } catch (err) {
      console.error('❌ DAL cancelTicket error:', err.message);
      throw err;
    }
  }

  async transferTicket(counterId, newDepartmentId, actorName = 'system') {
    try {
      const { data, error } = await this.client.rpc('fn_transfer_ticket', {
        p_counter_id: counterId,
        p_new_department_id: newDepartmentId,
        p_actor_name: actorName
      });

      if (error) {
        throw new Error(error.message || 'Failed to transfer ticket');
      }
      if (!data) return null;

      const [populatedNewTicket, populatedCounter, targetDept] = await Promise.all([
        this.getTicketById(data.id),
        this.getCounterById(counterId),
        this.getDepartmentById(newDepartmentId)
      ]);

      return {
        newTicket: populatedNewTicket,
        counter: populatedCounter,
        department: targetDept
      };
    } catch (err) {
      console.error('❌ DAL transferTicket error:', err.message);
      throw err;
    }
  }

  async recallTicket(counterId, actorName = 'system') {
    try {
      const { data, error } = await this.client.rpc('fn_recall_ticket', {
        p_counter_id: counterId,
        p_actor_name: actorName
      });

      if (error) {
        throw new Error(error.message || 'Failed to recall ticket');
      }
      if (!data) return null;

      const [populatedTicket, populatedCounter] = await Promise.all([
        this.getTicketById(data.id),
        this.getCounterById(counterId)
      ]);

      return {
        ticket: populatedTicket,
        counter: populatedCounter
      };
    } catch (err) {
      console.error('❌ DAL recallTicket error:', err.message);
      throw err;
    }
  }

  async holdTicket(counterId, actorName = 'system') {
    try {
      const { data, error } = await this.client.rpc('fn_hold_ticket', {
        p_counter_id: counterId,
        p_actor_name: actorName
      });

      if (error) {
        throw new Error(error.message || 'Failed to place ticket on hold');
      }
      if (!data) return null;

      const targetDeptId = data.department_id;
      const [populatedTicket, populatedCounter, waitingCount] = await Promise.all([
        this.getTicketById(data.id),
        this.getCounterById(counterId),
        targetDeptId ? this.getWaitingCount(targetDeptId) : Promise.resolve(0)
      ]);

      return {
        ticket: populatedTicket,
        counter: populatedCounter,
        waitingCount: waitingCount ?? 0
      };
    } catch (err) {
      console.error('❌ DAL holdTicket error:', err.message);
      throw err;
    }
  }

  async resumeTicket(ticketId, actorName = 'system') {
    try {
      const { data, error } = await this.client.rpc('fn_resume_ticket', {
        p_ticket_id: ticketId,
        p_actor_name: actorName
      });

      if (error) {
        throw new Error(error.message || 'Failed to resume ticket');
      }
      if (!data) return null;

      const populatedTicket = await this.getTicketById(data.id);

      return {
        ticket: populatedTicket
      };
    } catch (err) {
      console.error('❌ DAL resumeTicket error:', err.message);
      throw err;
    }
  }

  async hasIdempotencySupport() {
    if (this._hasIdempotencySupport !== undefined && this._hasIdempotencySupport !== null) {
      return this._hasIdempotencySupport;
    }
    try {
      const { error } = await this.client
        .from('tickets')
        .select('request_id')
        .limit(0);

      if (error && (error.code === '42703' || (error.message && error.message.includes('request_id')))) {
        this._hasIdempotencySupport = false;
        return false;
      }
      this._hasIdempotencySupport = !error;
      return this._hasIdempotencySupport;
    } catch (err) {
      this._hasIdempotencySupport = false;
      return false;
    }
  }

  setIdempotencySupport(val) {
    this._hasIdempotencySupport = val;
  }

  async generateTicket({ departmentId, patientName, patientPhone, priority = 'normal', dispenserId = null, patientId = null, requestId = null }) {
    try {
      if (requestId) {
        const supported = await this.hasIdempotencySupport();
        if (!supported) {
          const err = new Error('Database schema migration required: tickets.request_id column and 7-parameter fn_generate_ticket are missing. Apply migration 20260914000001_ticket_issuance_idempotency.sql.');
          err.code = 'SCHEMA_MIGRATION_REQUIRED';
          err.status = 503;
          throw err;
        }
      }

      const rpcParams = {
        p_department_id: departmentId,
        p_patient_name: patientName || null,
        p_patient_phone: patientPhone || null,
        p_priority: priority || 'normal',
        p_dispenser_id: dispenserId || null,
        p_patient_id: patientId || null
      };
      if (requestId) {
        rpcParams.p_request_id = requestId;
      }

      const { data, error } = await this.client.rpc('fn_generate_ticket', rpcParams);

      if (error) {
        if (requestId && (error.code === 'PGRST202' || error.code === '42883' || (error.message && error.message.includes('p_request_id')))) {
          const err = new Error('Database schema migration required: 7-parameter fn_generate_ticket is missing. Apply migration 20260914000001_ticket_issuance_idempotency.sql.');
          err.code = 'SCHEMA_MIGRATION_REQUIRED';
          err.status = 503;
          throw err;
        }
        const err = new Error(error.message || 'Failed to generate ticket');
        err.code = error.code || 'RPC_ERROR';
        throw err;
      }
      if (!data) return null;

      // Parallelize ticket retrieval and waiting count in single concurrent round-trip
      const [populatedTicket, waitingCount] = await Promise.all([
        this.getTicketById(data.id),
        this.getWaitingCount(departmentId)
      ]);

      if (populatedTicket) {
        populatedTicket.__waitingCount = waitingCount ?? 0;
      }

      return populatedTicket;
    } catch (err) {
      console.error('❌ DAL generateTicket error:', err.message);
      throw err;
    }
  }

  async getTicketByRequestId(requestId) {
    try {
      if (!requestId) return null;
      const supported = await this.hasIdempotencySupport();
      if (!supported) {
        const err = new Error('Database schema migration required: tickets.request_id column is missing. Apply migration 20260914000001_ticket_issuance_idempotency.sql.');
        err.code = 'SCHEMA_MIGRATION_REQUIRED';
        err.status = 503;
        throw err;
      }

      const { data, error } = await this.client
        .from('tickets')
        .select('*')
        .eq('request_id', requestId)
        .maybeSingle();

      if (error) {
        if (error.code === '42703' || (error.message && error.message.includes('request_id'))) {
          const err = new Error('Database schema migration required: tickets.request_id column is missing. Apply migration 20260914000001_ticket_issuance_idempotency.sql.');
          err.code = 'SCHEMA_MIGRATION_REQUIRED';
          err.status = 503;
          throw err;
        }
        throw error;
      }
      if (!data) return null;
      return this.getTicketById(data.id);
    } catch (err) {
      console.error('❌ DAL getTicketByRequestId error:', err.message);
      throw err;
    }
  }

  // ==========================================
  // TICKETS CRUD & QUERIES
  // ==========================================

  async getTicketById(id) {
    if (!id) return null;
    const isUUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);
    if (!isUUID && !String(id).startsWith('mock-') && !String(id).startsWith('tkt_')) {
      return await this.getTicketByNumber(id);
    }
    let data = null;

    try {
      const { data: resData, error } = await this.client
        .from('tickets')
        .select(`
          *,
          department:departments(*),
          assigned_counter:counters!tickets_assigned_counter_id_fkey(*)
        `)
        .eq('id', id)
        .maybeSingle();

      if (error) throw error;
      data = resData;
    } catch (err) {
      if (err.code === 'PGRST200' || err.code === 'PGRST201' || err.message?.includes('relationship')) {
        const { data: resData, error } = await this.client
          .from('tickets')
          .select(`
            *,
            department:departments(*)
          `)
          .eq('id', id)
          .maybeSingle();

        if (error) throw error;
        data = resData;

        if (data && data.assigned_counter_id) {
          const { data: counter } = await this.client
            .from('counters')
            .select('*')
            .eq('id', data.assigned_counter_id)
            .maybeSingle();
          if (counter) data.assigned_counter = counter;
        }
      } else {
        throw err;
      }
    }

    if (!data) return null;

    const normalized = normalizeRow(data);
    if (normalized.assigned_counter) {
      normalized.assignedCounter = normalizeRow(normalized.assigned_counter);
    }
    return normalized;
  }

  async getTickets(filter = {}, options = {}) {
    let rawTickets = [];

    const applyFilters = (q) => {
      if (filter.department || filter.departmentId) {
        const deptVal = filter.department || filter.departmentId;
        if (Array.isArray(deptVal)) {
          q = q.in('department_id', deptVal);
        } else {
          q = q.eq('department_id', deptVal);
        }
      }
      if (filter.status) {
        if (Array.isArray(filter.status)) {
          q = q.in('status', filter.status);
        } else {
          q = q.eq('status', filter.status);
        }
      }
      if (filter.assignedCounter || filter.assignedCounterId) {
        q = q.eq('assigned_counter_id', filter.assignedCounter || filter.assignedCounterId);
      }
      if (filter.startDate) {
        q = q.gte('generated_at', filter.startDate);
      }
      if (filter.endDate) {
        q = q.lte('generated_at', filter.endDate);
      }

      if (options.orderBy) {
        q = q.order(options.orderBy, { ascending: options.ascending !== false });
      } else {
        q = q.order('generated_at', { ascending: false });
      }

      if (options.limit) {
        q = q.limit(parseInt(options.limit));
      }
      return q;
    };

    try {
      let query = this.client
        .from('tickets')
        .select(`
          *,
          department:departments(*),
          assigned_counter:counters!tickets_assigned_counter_id_fkey(*)
        `);

      query = applyFilters(query);
      const { data, error } = await query;
      if (error) throw error;
      rawTickets = data || [];
    } catch (err) {
      if (err.code === 'PGRST200' || err.code === 'PGRST201' || err.message?.includes('relationship')) {
        let fallbackQuery = this.client
          .from('tickets')
          .select(`
            *,
            department:departments(*)
          `);

        fallbackQuery = applyFilters(fallbackQuery);
        const { data: fallbackData, error: fallbackError } = await fallbackQuery;
        if (fallbackError) throw fallbackError;
        rawTickets = fallbackData || [];

        const counterIds = [...new Set(rawTickets.map(t => t.assigned_counter_id).filter(Boolean))];
        if (counterIds.length > 0) {
          const { data: counters } = await this.client
            .from('counters')
            .select('*')
            .in('id', counterIds);

          const counterMap = new Map((counters || []).map(c => [c.id, c]));
          rawTickets.forEach(t => {
            if (t.assigned_counter_id && counterMap.has(t.assigned_counter_id)) {
              t.assigned_counter = counterMap.get(t.assigned_counter_id);
            }
          });
        }
      } else {
        throw err;
      }
    }

    return (rawTickets || []).map(t => {
      const normalized = normalizeRow(t);
      if (normalized.assigned_counter) {
        normalized.assignedCounter = normalizeRow(normalized.assigned_counter);
      }
      return normalized;
    });
  }

  getTodayStartISO(timeZone = 'Asia/Karachi', now = new Date()) {
    const formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    });
    const dateStr = formatter.format(now);
    const karachiMidnight = new Date(`${dateStr}T00:00:00+05:00`);
    return karachiMidnight.toISOString();
  }

  getTodayEndISO(timeZone = 'Asia/Karachi', now = new Date()) {
    const formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    });
    const dateStr = formatter.format(now);
    const karachiEndOfDay = new Date(`${dateStr}T23:59:59.999+05:00`);
    return karachiEndOfDay.toISOString();
  }

  async getWaitingQueue(departmentId, options = {}) {
    let query = this.client
      .from('tickets')
      .select(`
        *,
        department:departments(*)
      `)
      .eq('department_id', departmentId)
      .eq('status', 'waiting');

    if (!options.allDates) {
      const todayStart = options.todayStart || this.getTodayStartISO();
      query = query.gte('generated_at', todayStart);
    }

    query = query
      .order('priority_score', { ascending: false })
      .order('generated_at', { ascending: true });

    const { data, error } = await query;
    if (error) throw error;
    return (data || []).map(normalizeRow);
  }

  async getWaitingCount(departmentId, options = {}) {
    let query = this.client
      .from('tickets')
      .select('*', { count: 'exact', head: true })
      .eq('department_id', departmentId)
      .eq('status', 'waiting');

    if (!options.allDates) {
      const todayStart = options.todayStart || this.getTodayStartISO();
      query = query.gte('generated_at', todayStart);
    }

    const { count, error } = await query;
    if (error) throw error;
    return count || 0;
  }

  async countTickets(filter = {}) {
    let query = this.client
      .from('tickets')
      .select('*', { count: 'exact', head: true });

    if (filter.department_id || filter.department) {
      query = query.eq('department_id', filter.department_id || filter.department);
    }
    if (filter.status) {
      if (Array.isArray(filter.status)) {
        query = query.in('status', filter.status);
      } else {
        query = query.eq('status', filter.status);
      }
    }
    if (filter.assigned_counter_id || filter.assignedCounter) {
      query = query.eq('assigned_counter_id', filter.assigned_counter_id || filter.assignedCounter);
    }
    if (filter.status === 'waiting' && !filter.generated_at_gte && !filter.allDates) {
      query = query.gte('generated_at', this.getTodayStartISO());
    }
    if (filter.generated_at_gte) {
      query = query.gte('generated_at', filter.generated_at_gte);
    }
    if (filter.generated_at_lte) {
      query = query.lte('generated_at', filter.generated_at_lte);
    }
    if (filter.served_at_gte) {
      query = query.gte('served_at', filter.served_at_gte);
    }
    if (filter.served_at_lte) {
      query = query.lte('served_at', filter.served_at_lte);
    }
    if (filter.completed_at_gte) {
      query = query.gte('completed_at', filter.completed_at_gte);
    }
    if (filter.completed_at_lte) {
      query = query.lte('completed_at', filter.completed_at_lte);
    }
    if (filter.skipped_at_gte) {
      query = query.gte('skipped_at', filter.skipped_at_gte);
    }
    if (filter.skipped_at_lte) {
      query = query.lte('skipped_at', filter.skipped_at_lte);
    }
    if (filter.called_at_gte) {
      query = query.gte('called_at', filter.called_at_gte);
    }
    if (filter.called_at_lte) {
      query = query.lte('called_at', filter.called_at_lte);
    }
    if (filter.generated_at_gte) {
      query = query.gte('generated_at', filter.generated_at_gte);
    }
    if (filter.generated_at_lte) {
      query = query.lte('generated_at', filter.generated_at_lte);
    }

    const { count, error } = await query;
    if (error) throw error;
    return count || 0;
  }

  async serveTicketById(ticketId) {
    const now = new Date().toISOString();
    const { data: ticket, error: ticketError } = await this.client
      .from('tickets')
      .update({
        status: 'serving',
        served_at: now,
        updated_at: now
      })
      .eq('id', ticketId)
      .in('status', ['called', 'serving'])
      .select(`
        *,
        department:departments(*)
      `)
      .maybeSingle();

    if (ticketError) throw ticketError;
    if (!ticket) return null;

    let counter = null;
    if (ticket.assigned_counter_id) {
      const { data: counterData } = await this.client
        .from('counters')
        .update({
          status: 'serving',
          last_activity: now,
          updated_at: now
        })
        .eq('id', ticket.assigned_counter_id)
        .select(`*, department:departments(*)`)
        .single();
      counter = normalizeRow(counterData);
    }

    return {
      ticket: normalizeRow(ticket),
      counter
    };
  }

  async completeTicketById(ticketId) {
    const now = new Date().toISOString();
    const { data: ticket, error: ticketError } = await this.client
      .from('tickets')
      .update({
        status: 'completed',
        completed_at: now,
        served_at: now
      })
      .eq('id', ticketId)
      .in('status', ['called', 'serving'])
      .select(`
        *,
        department:departments(*)
      `)
      .maybeSingle();

    if (ticketError) throw ticketError;
    if (!ticket) return null;

    // Free counter if assigned
    let counter = null;
    if (ticket.assigned_counter_id) {
      const { data: counterData } = await this.client
        .from('counters')
        .update({
          current_ticket_id: null,
          status: 'active',
          last_activity: now
        })
        .eq('id', ticket.assigned_counter_id)
        .select(`*, department:departments(*)`)
        .single();
      counter = normalizeRow(counterData);
    }

    return {
      ticket: normalizeRow(ticket),
      counter
    };
  }

  async skipTicketById(ticketId) {
    const now = new Date().toISOString();
    const { data: ticket, error: ticketError } = await this.client
      .from('tickets')
      .update({
        status: 'skipped',
        skipped_at: now
      })
      .eq('id', ticketId)
      .in('status', ['waiting', 'called', 'serving'])
      .select(`*, department:departments(*)`)
      .maybeSingle();

    if (ticketError) throw ticketError;
    if (!ticket) return null;

    let counter = null;
    if (ticket.assigned_counter_id) {
      const { data: counterData } = await this.client
        .from('counters')
        .update({
          current_ticket_id: null,
          status: 'active',
          last_activity: now
        })
        .eq('id', ticket.assigned_counter_id)
        .select(`*, department:departments(*)`)
        .single();
      counter = normalizeRow(counterData);
    }

    return {
      ticket: normalizeRow(ticket),
      counter
    };
  }

  async cancelTicketById(ticketId) {
    const now = new Date().toISOString();
    const { data: ticket, error: ticketError } = await this.client
      .from('tickets')
      .update({
        status: 'cancelled',
        cancelled_at: now
      })
      .eq('id', ticketId)
      .in('status', ['waiting', 'called', 'serving'])
      .select(`*, department:departments(*)`)
      .maybeSingle();

    if (ticketError) throw ticketError;
    if (!ticket) return null;

    let counter = null;
    if (ticket.assigned_counter_id) {
      const { data: counterData } = await this.client
        .from('counters')
        .update({
          current_ticket_id: null,
          status: 'active',
          last_activity: now
        })
        .eq('id', ticket.assigned_counter_id)
        .select(`*, department:departments(*)`)
        .single();
      counter = normalizeRow(counterData);
    }

    return {
      ticket: normalizeRow(ticket),
      counter
    };
  }

  async callSpecificTicket(ticketId, counterId) {
    const now = new Date().toISOString();
    const counter = await this.getCounterById(counterId);
    if (!counter) throw new Error('Counter not found');

    // Auto-complete counter's previous ticket if any
    if (counter.currentTicketId) {
      await this.client
        .from('tickets')
        .update({
          status: 'completed',
          completed_at: now,
          served_at: now
        })
        .eq('id', counter.currentTicketId)
        .in('status', ['called', 'serving']);
    }

    // Atomically claim ticket only if still waiting
    const { data: ticket, error: ticketError } = await this.client
      .from('tickets')
      .update({
        status: 'called',
        assigned_counter_id: counterId,
        assigned_counter_number: counter.counterNumber,
        called_at: now,
        call_count: 1
      })
      .eq('id', ticketId)
      .eq('status', 'waiting')
      .select(`*, department:departments(*)`)
      .maybeSingle();

    if (ticketError) throw ticketError;
    if (!ticket) return null;

    // Update counter
    await this.client
      .from('counters')
      .update({
        current_ticket_id: ticketId,
        status: 'busy',
        last_activity: now
      })
      .eq('id', counterId);

    const populatedTicket = await this.getTicketById(ticketId);
    const populatedCounter = await this.getCounterById(counterId);

    return {
      ticket: populatedTicket,
      counter: populatedCounter
    };
  }

  // ==========================================
  // DISPENSERS
  // ==========================================

  // Short-lived in-memory dispenser cache (30s TTL)
  _dispenserCache = new Map();
  _dispenserCacheTTL = 30000;

  getCachedDispenser(idOrDispenserId) {
    if (!idOrDispenserId) return null;
    const key = String(idOrDispenserId).trim().toUpperCase();
    const entry = this._dispenserCache.get(key);
    if (!entry) return null;
    if (Date.now() > entry.expiry) {
      this._dispenserCache.delete(key);
      return null;
    }
    return { ...entry.dispenser };
  }

  setCachedDispenser(dispenser) {
    if (!dispenser) return;
    const expiry = Date.now() + this._dispenserCacheTTL;
    if (dispenser.id) this._dispenserCache.set(String(dispenser.id).toUpperCase(), { dispenser, expiry });
    if (dispenser._id) this._dispenserCache.set(String(dispenser._id).toUpperCase(), { dispenser, expiry });
    if (dispenser.dispenserId) this._dispenserCache.set(String(dispenser.dispenserId).toUpperCase(), { dispenser, expiry });
    if (dispenser.dispenser_id) this._dispenserCache.set(String(dispenser.dispenser_id).toUpperCase(), { dispenser, expiry });
  }

  invalidateDispenserCache(idOrDispenserId) {
    if (idOrDispenserId) {
      this._dispenserCache.delete(String(idOrDispenserId).trim().toUpperCase());
    } else {
      this._dispenserCache.clear();
    }
  }

  async getDispensers() {
    const { data: dispensers, error } = await this.client
      .from('dispensers')
      .select(`
        *,
        dispenser_departments(
          department:departments(*)
        )
      `)
      .eq('is_deleted', false)
      .order('created_at');

    if (error) throw error;

    return (dispensers || []).map(disp => {
      const normalized = normalizeRow(disp);
      normalized.departments = (disp.dispenser_departments || [])
        .map(dd => normalizeRow(dd.department))
        .filter(Boolean);
      delete normalized.dispenser_departments;
      return normalized;
    });
  }

  async getDispenserById(idOrDispenserId) {
    if (!idOrDispenserId) return null;

    const cached = this.getCachedDispenser(idOrDispenserId);
    if (cached) return cached;

    let query = this.client
      .from('dispensers')
      .select(`
        *,
        dispenser_departments(
          department:departments(*)
        )
      `)
      .eq('is_deleted', false);

    const isUUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(idOrDispenserId);
    if (isUUID || String(idOrDispenserId).startsWith('mock-')) {
      query = query.eq('id', idOrDispenserId);
    } else {
      query = query.eq('dispenser_id', idOrDispenserId.toUpperCase());
    }

    const { data, error } = await query.maybeSingle();
    if (error) throw error;
    if (!data) return null;

    const normalized = normalizeRow(data);
    normalized.departments = (data.dispenser_departments || [])
      .map(dd => normalizeRow(dd.department))
      .filter(Boolean);
    delete normalized.dispenser_departments;
    this.setCachedDispenser(normalized);
    return normalized;
  }

  async getDispenserByUsername(username) {
    if (!username) return null;
    const { data, error } = await this.client
      .from('dispensers')
      .select('*')
      .eq('username', username.trim())
      .eq('is_deleted', false)
      .maybeSingle();

    if (error) throw error;
    return normalizeRow(data);
  }

  async createDispenser(dispData) {
    const payload = {
      dispenser_id: dispData.dispenserId.toUpperCase().trim(),
      name: dispData.name ? dispData.name.trim() : `Ticket Kiosk (${dispData.dispenserId})`,
      enabled: dispData.enabled !== undefined ? Boolean(dispData.enabled) : true,
      username: dispData.username ? dispData.username.trim() : null,
      password: dispData.password || null,
      device_token: dispData.deviceToken || '',
      location: dispData.location || '',
      settings: dispData.settings || {},
      status: 'online',
      is_deleted: false,
      last_ping: new Date().toISOString()
    };

    const { data, error } = await this.client
      .from('dispensers')
      .insert(payload)
      .select()
      .single();

    if (error) throw error;

    if (dispData.departments && Array.isArray(dispData.departments)) {
      await this.syncDispenserDepartments(data.id, dispData.departments);
    }

    return await this.getDispenserById(data.id);
  }

  async updateDispenser(id, updates) {
    const payload = {};
    if (updates.name !== undefined) payload.name = updates.name.trim();
    if (updates.enabled !== undefined) payload.enabled = Boolean(updates.enabled);
    if (updates.location !== undefined) payload.location = updates.location;
    if (updates.username !== undefined) payload.username = updates.username ? updates.username.trim() : null;
    if (updates.password !== undefined) payload.password = updates.password;
    if (updates.settings !== undefined) payload.settings = updates.settings;
    if (updates.status !== undefined) payload.status = updates.status;
    if (updates.deviceToken !== undefined) payload.device_token = updates.deviceToken;
    if (updates.last_ping !== undefined || updates.lastPing !== undefined) {
      payload.last_ping = updates.last_ping || updates.lastPing;
    }

    const { data, error } = await this.client
      .from('dispensers')
      .update(payload)
      .eq('id', id)
      .select()
      .single();

    if (error) throw error;

    if (updates.departments !== undefined && Array.isArray(updates.departments)) {
      await this.syncDispenserDepartments(id, updates.departments);
    }

    this.invalidateDispenserCache(id);
    if (data?.dispenser_id) this.invalidateDispenserCache(data.dispenser_id);

    return await this.getDispenserById(id);
  }

  async syncDispenserDepartments(dispenserId, departmentIds) {
    // Delete existing mappings
    await this.client
      .from('dispenser_departments')
      .delete()
      .eq('dispenser_id', dispenserId);

    if (departmentIds && departmentIds.length > 0) {
      const inserts = departmentIds.map((deptId, idx) => ({
        dispenser_id: dispenserId,
        department_id: typeof deptId === 'object' ? deptId.id || deptId._id : deptId,
        sort_order: idx
      }));

      const { error } = await this.client
        .from('dispenser_departments')
        .insert(inserts);

      if (error) throw error;
    }
  }

  async deleteDispenser(id) {
    const { data, error } = await this.client
      .from('dispensers')
      .update({
        is_deleted: true,
        status: 'offline'
      })
      .eq('id', id)
      .select()
      .single();

    if (error) throw error;
    this.invalidateDispenserCache(id);
    if (data?.dispenser_id) this.invalidateDispenserCache(data.dispenser_id);
    return normalizeRow(data);
  }

  // ==========================================
  // DISPLAYS
  // ==========================================

  // Short-lived in-memory display cache (30s TTL)
  _displayCache = new Map();
  _displayCacheTTL = 30000;

  getCachedDisplay(idOrDisplayId) {
    if (!idOrDisplayId) return null;
    const key = String(idOrDisplayId).trim().toUpperCase();
    const entry = this._displayCache.get(key);
    if (!entry) return null;
    if (Date.now() > entry.expiry) {
      this._displayCache.delete(key);
      return null;
    }
    return { ...entry.display };
  }

  setCachedDisplay(display) {
    if (!display) return;
    const expiry = Date.now() + this._displayCacheTTL;
    if (display.id) this._displayCache.set(String(display.id).toUpperCase(), { display, expiry });
    if (display._id) this._displayCache.set(String(display._id).toUpperCase(), { display, expiry });
    if (display.displayId) this._displayCache.set(String(display.displayId).toUpperCase(), { display, expiry });
    if (display.display_id) this._displayCache.set(String(display.display_id).toUpperCase(), { display, expiry });
  }

  invalidateDisplayCache(idOrDisplayId) {
    if (idOrDisplayId) {
      this._displayCache.delete(String(idOrDisplayId).trim().toUpperCase());
    } else {
      this._displayCache.clear();
    }
  }

  async getDisplays() {
    const { data: displays, error } = await this.client
      .from('displays')
      .select(`
        *,
        display_departments(department:departments(*)),
        display_counters(counter:counters(*)),
        department:departments(*),
        counter:counters(*)
      `)
      .eq('is_deleted', false)
      .order('created_at');

    if (error) throw error;

    return (displays || []).map(disp => {
      const normalized = normalizeRow(disp);
      normalized.departments = (disp.display_departments || [])
        .map(dd => normalizeRow(dd.department))
        .filter(Boolean);
      normalized.counters = (disp.display_counters || [])
        .map(dc => normalizeRow(dc.counter))
        .filter(Boolean);
      delete normalized.display_departments;
      delete normalized.display_counters;
      return normalized;
    });
  }

  async getDisplayById(idOrDisplayId) {
    if (!idOrDisplayId) return null;

    const cached = this.getCachedDisplay(idOrDisplayId);
    if (cached) return cached;

    let query = this.client
      .from('displays')
      .select(`
        *,
        display_departments(department:departments(*)),
        display_counters(counter:counters(*)),
        department:departments(*),
        counter:counters(*)
      `)
      .eq('is_deleted', false);

    const isUUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(idOrDisplayId);
    if (isUUID || String(idOrDisplayId).startsWith('mock-')) {
      query = query.eq('id', idOrDisplayId);
    } else {
      query = query.eq('display_id', idOrDisplayId.toUpperCase());
    }

    const { data, error } = await query.maybeSingle();
    if (error) throw error;
    if (!data) return null;

    const normalized = normalizeRow(data);
    normalized.departments = (data.display_departments || [])
      .map(dd => normalizeRow(dd.department))
      .filter(Boolean);
    normalized.counters = (data.display_counters || [])
      .map(dc => normalizeRow(dc.counter))
      .filter(Boolean);
    delete normalized.display_departments;
    delete normalized.display_counters;
    this.setCachedDisplay(normalized);
    return normalized;
  }

  async isDisplayIdTaken(displayId) {
    if (!displayId) return false;
    const cleanId = String(displayId).toUpperCase().trim();
    const { data } = await this.client
      .from('displays')
      .select('id, display_id')
      .ilike('display_id', cleanId)
      .limit(1);
    return Array.isArray(data) && data.length > 0;
  }

  async generateUniqueDisplayId(prefix = 'WAIT') {
    const cleanPrefix = (prefix || 'WAIT').toUpperCase().trim();
    const { data } = await this.client
      .from('displays')
      .select('display_id')
      .ilike('display_id', `${cleanPrefix}-%`);
    const existingNums = new Set();
    const regex = new RegExp(`^${cleanPrefix}-(\\d+)$`, 'i');
    for (const r of (data || [])) {
      const did = r.display_id || r.displayId;
      const m = did ? did.match(regex) : null;
      if (m) existingNums.add(parseInt(m[1], 10));
    }
    let nextNum = 1;
    while (existingNums.has(nextNum)) nextNum++;
    return `${cleanPrefix}-${String(nextNum).padStart(2, '0')}`;
  }

  async createDisplay(dispData) {
    const payload = {
      display_id: dispData.displayId.toUpperCase().trim(),
      name: dispData.name ? dispData.name.trim() : `Waiting Screen (${dispData.displayId})`,
      location: dispData.location || '',
      type: dispData.type || 'waiting',
      enabled: dispData.enabled !== undefined ? Boolean(dispData.enabled) : true,
      active: dispData.active !== undefined ? Boolean(dispData.active) : true,
      status: 'online',
      settings: dispData.settings || {},
      is_deleted: false,
      last_ping: new Date().toISOString()
    };

    if (dispData.departmentId || dispData.department) {
      payload.department_id = dispData.departmentId || dispData.department;
    }
    if (dispData.counterId || dispData.counter) {
      payload.counter_id = dispData.counterId || dispData.counter;
    }

    const { data, error } = await this.client
      .from('displays')
      .insert(payload)
      .select()
      .single();

    if (error) throw error;

    if (dispData.departments && Array.isArray(dispData.departments)) {
      await this.syncDisplayDepartments(data.id, dispData.departments);
    }
    if (dispData.counters && Array.isArray(dispData.counters)) {
      await this.syncDisplayCounters(data.id, dispData.counters);
    }

    return await this.getDisplayById(data.id);
  }

  async updateDisplay(id, updates) {
    const payload = {};
    if (updates.name !== undefined) payload.name = updates.name.trim();
    if (updates.location !== undefined) payload.location = updates.location;
    if (updates.type !== undefined) payload.type = updates.type;
    if (updates.enabled !== undefined) payload.enabled = Boolean(updates.enabled);
    if (updates.active !== undefined) payload.active = Boolean(updates.active);
    if (updates.settings !== undefined) payload.settings = updates.settings;
    if (updates.currentContent !== undefined || updates.current_content !== undefined) {
      payload.current_content = updates.currentContent || updates.current_content;
    }
    if (updates.departmentId !== undefined || updates.department !== undefined) {
      payload.department_id = updates.departmentId || updates.department || null;
    }
    if (updates.counterId !== undefined || updates.counter !== undefined) {
      payload.counter_id = updates.counterId || updates.counter || null;
    }
    if (updates.status !== undefined) {
      payload.status = updates.status;
    }
    if (updates.last_ping !== undefined || updates.lastPing !== undefined) {
      payload.last_ping = updates.last_ping || updates.lastPing;
    }
    payload.last_updated = new Date().toISOString();

    const { data, error } = await this.client
      .from('displays')
      .update(payload)
      .eq('id', id)
      .select()
      .single();

    if (error) throw error;

    if (updates.departments !== undefined && Array.isArray(updates.departments)) {
      await this.syncDisplayDepartments(id, updates.departments);
    }
    if (updates.counters !== undefined && Array.isArray(updates.counters)) {
      await this.syncDisplayCounters(id, updates.counters);
    }

    this.invalidateDisplayCache(id);
    if (data?.display_id) this.invalidateDisplayCache(data.display_id);

    return await this.getDisplayById(id);
  }

  async syncDisplayDepartments(displayId, departmentIds) {
    await this.client
      .from('display_departments')
      .delete()
      .eq('display_id', displayId);

    if (departmentIds && departmentIds.length > 0) {
      const inserts = departmentIds.map(deptId => ({
        display_id: displayId,
        department_id: typeof deptId === 'object' ? deptId.id || deptId._id : deptId
      }));

      const { error } = await this.client
        .from('display_departments')
        .insert(inserts);

      if (error) throw error;
    }
  }

  async syncDisplayCounters(displayId, counterIds) {
    await this.client
      .from('display_counters')
      .delete()
      .eq('display_id', displayId);

    if (counterIds && counterIds.length > 0) {
      const inserts = counterIds.map(counterId => ({
        display_id: displayId,
        counter_id: typeof counterId === 'object' ? counterId.id || counterId._id : counterId
      }));

      const { error } = await this.client
        .from('display_counters')
        .insert(inserts);

      if (error) throw error;
    }
  }

  async deleteDisplay(id) {
    const { data, error } = await this.client
      .from('displays')
      .update({
        is_deleted: true,
        status: 'offline'
      })
      .eq('id', id)
      .select()
      .single();

    if (error) throw error;
    this.invalidateDisplayCache(id);
    if (data?.display_id) this.invalidateDisplayCache(data.display_id);
    return normalizeRow(data);
  }

  // ==========================================
  // USERS & AUTH
  // ==========================================

  // Short-lived in-memory user cache (30s TTL) for high-performance auth validation
  _userCache = new Map();
  _userCacheTTL = 30000;

  getCachedUser(idOrUsername) {
    if (!idOrUsername) return null;
    const key = String(idOrUsername).trim().toLowerCase();
    const entry = this._userCache.get(key);
    if (!entry) return null;
    if (Date.now() > entry.expiry) {
      this._userCache.delete(key);
      return null;
    }
    return { ...entry.user };
  }

  setCachedUser(user) {
    if (!user) return;
    const expiry = Date.now() + this._userCacheTTL;
    const sanitized = { ...user };
    delete sanitized.password;
    if (user.id) {
      this._userCache.set(String(user.id).toLowerCase(), { user: sanitized, expiry });
    }
    if (user._id) {
      this._userCache.set(String(user._id).toLowerCase(), { user: sanitized, expiry });
    }
    if (user.username) {
      this._userCache.set(String(user.username).trim().toLowerCase(), { user: sanitized, expiry });
    }
  }

  invalidateUserCache(idOrUsername) {
    if (idOrUsername) {
      this._userCache.delete(String(idOrUsername).trim().toLowerCase());
    } else {
      this._userCache.clear();
    }
  }

  async getUsers(filter = {}) {
    let query = this.client
      .from('users')
      .select(`
        *,
        counter:counters(*),
        dispenser:dispensers(*),
        department:departments(*)
      `)
      .eq('is_deleted', false)
      .order('username');

    if (filter.role) query = query.eq('role', filter.role);
    if (filter.counterId || filter.counter) query = query.eq('counter_id', filter.counterId || filter.counter);
    if (filter.departmentId || filter.department) query = query.eq('department_id', filter.departmentId || filter.department);
    if (filter.isActive !== undefined) query = query.eq('is_active', Boolean(filter.isActive));
    if (filter.search) query = query.ilike('username', `%${filter.search.trim()}%`);

    const { data, error } = await query;
    if (error) throw error;

    return (data || []).map(u => {
      const normalized = normalizeRow(u);
      delete normalized.password;
      return normalized;
    });
  }

  async getUserById(id) {
    if (!id) return null;
    const isUUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);
    if (!isUUID && !String(id).startsWith('mock-') && !String(id).startsWith('user-')) {
      const byUsername = await this.getUserByUsername(id);
      if (byUsername) return byUsername;
    }

    const cached = this.getCachedUser(id);
    if (cached) return cached;

    const { data, error } = await this.client
      .from('users')
      .select(`
        *,
        counter:counters(*),
        dispenser:dispensers(*),
        department:departments(*)
      `)
      .eq('id', id)
      .maybeSingle();

    if (error) throw error;
    if (!data) return null;
    const normalized = normalizeRow(data);
    delete normalized.password;
    this.setCachedUser(normalized);
    return normalized;
  }

  /**
   * Returns user WITH password hash — for auth middleware only.
   * NEVER expose this to API responses.
   */
  async getUserByIdWithPassword(id) {
    if (!id) return null;
    const isUUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);
    if (!isUUID && !String(id).startsWith('mock-') && !String(id).startsWith('user-')) {
      const byUsername = await this.getUserByUsername(id);
      if (byUsername) return byUsername;
    }
    const { data, error } = await this.client
      .from('users')
      .select(`
        *,
        counter:counters(*),
        dispenser:dispensers(*),
        department:departments(*)
      `)
      .eq('id', id)
      .maybeSingle();

    if (error) throw error;
    if (!data) return null;
    return normalizeRow(data);
  }

  async getUserByUsername(username) {
    if (!username) return null;
    const { data, error } = await this.client
      .from('users')
      .select(`
        *,
        counter:counters(*),
        dispenser:dispensers(*),
        department:departments(*)
      `)
      .eq('username', username.trim())
      .eq('is_deleted', false)
      .maybeSingle();

    if (error) throw error;
    if (!data) return null;
    return normalizeRow(data);
  }

  async isUsernameTaken(username, { excludeUserId = null, includeDeleted = true } = {}) {
    if (!username) return false;
    let query = this.client
      .from('users')
      .select('id')
      .ilike('username', username.trim());
    if (!includeDeleted) {
      query = query.eq('is_deleted', false);
    }
    if (excludeUserId) {
      query = query.neq('id', excludeUserId);
    }
    const { data, error } = await query.limit(1);
    if (error) throw error;
    return Array.isArray(data) && data.length > 0;
  }

  async repairCounterOperator(counterId, { username, passwordHash, permissions = {} } = {}) {
    const counter = await this.getCounterById(counterId);
    if (!counter || counter.isDeleted) {
      const err = new Error('Counter not found');
      err.status = 404;
      throw err;
    }

    const cleanUsername = String(username || '').trim();
    if (!cleanUsername) {
      const err = new Error('Operator username is required for repair.');
      err.code = 'USERNAME_REQUIRED';
      err.status = 400;
      throw err;
    }

    const taken = await this.isUsernameTaken(cleanUsername, { includeDeleted: true });
    if (taken) {
      const conflict = new Error(`Username '${cleanUsername}' already exists. Please choose a different username.`);
      conflict.code = 'COUNTER_USERNAME_CONFLICT';
      conflict.status = 409;
      conflict.field = 'username';
      throw conflict;
    }

    const created = await this.createUser({
      username: cleanUsername,
      password: passwordHash,
      role: 'counter',
      counterId: counter.id,
      departmentId: counter.departmentId || counter.department_id,
      permissions: {
        canCallTokens: true,
        canGenerateTickets: false,
        canManageCounters: false,
        canViewReports: false,
        token_version: 1,
        token_valid_after: Math.floor(Date.now() / 1000)
      },
      isActive: counter.enabled !== false
    });

    const updatedCounter = await this.updateCounter(counter.id, {
      username: cleanUsername
    });

    return {
      user: created,
      counter: updatedCounter
    };
  }

  async resetOperatorPassword(counterId, operatorUserId, { passwordHash, isActive = true } = {}, options = {}) {
    const user = await this.getUserById(operatorUserId);
    if (!user || user.isDeleted) {
      const err = new Error('Assigned operator account not found or is deleted');
      err.status = 404;
      throw err;
    }
    if (String(user.counter_id || user.counterId) !== String(counterId)) {
      const err = new Error('Assigned operator account does not belong to this counter');
      err.code = 'OPERATOR_ACCOUNT_MISMATCH';
      err.status = 409;
      throw err;
    }

    const existingPerms = (user.permissions && typeof user.permissions === 'object') ? { ...user.permissions } : {};
    const nextTokenVersion = (parseInt(existingPerms.token_version || existingPerms.tokenVersion || 0, 10) || 1) + 1;
    const nextTokenValidAfter = Math.floor(Date.now() / 1000);
    const updatedPerms = {
      ...existingPerms,
      token_version: nextTokenVersion,
      tokenVersion: nextTokenVersion,
      token_valid_after: nextTokenValidAfter
    };

    const updated = await this.updateUser(user.id, {
      password: passwordHash,
      isActive: Boolean(isActive),
      permissions: updatedPerms,
      loginAttempts: 0,
      lockUntil: null
    });

    await this.revokeAllUserRefreshTokens(user.id).catch(() => {});

    return {
      user: updated,
      sessionsRevoked: true
    };
  }

  async getCounterSecret(counterId) {
    if (!counterId) return null;
    const counter = await this.getCounterById(counterId);
    if (!counter) return null;
    const users = await this.getUsers({ counterId: counter.id });
    const operator = users[0] || null;
    const encryptedSecret = counter.password || operator?.encrypted_password || null;
    const hasHashOnly = Boolean(!encryptedSecret && (operator?.password || counter.password));
    return {
      counterId: counter.id,
      counterNumber: counter.counterNumber,
      userId: operator?.id || null,
      username: operator?.username || null,
      hasHashOnly,
      encryptedSecret,
      canReveal: Boolean(encryptedSecret && credentialVault.isEncrypted(encryptedSecret))
    };
  }

  async getDispenserSecret(dispenserId) {
    if (!dispenserId) return null;
    const dispenser = await this.getDispenserById(dispenserId);
    if (!dispenser) return null;
    const { data: users } = await this.client
      .from('users')
      .select('id, username, password, encrypted_password')
      .eq('dispenser_id', dispenser.id)
      .eq('is_deleted', false)
      .limit(1);
    const user = users && users[0];
    const encryptedSecret = dispenser.password || user?.encrypted_password || null;
    const hasHashOnly = Boolean(!encryptedSecret && (user?.password || dispenser.password));
    return {
      id: dispenser.id,
      dispenserId: dispenser.dispenserId,
      userId: user?.id || null,
      username: user?.username || dispenser.username,
      hasHashOnly,
      encryptedSecret,
      canReveal: Boolean(encryptedSecret && credentialVault.isEncrypted(encryptedSecret))
    };
  }

  async getUserSecret(userId) {
    if (!userId) return null;
    const user = await this.getUserById(userId);
    if (!user) return null;
    const encryptedSecret = user.encrypted_password || null;
    const hasHashOnly = Boolean(!encryptedSecret && user.password);
    return {
      userId: user.id,
      username: user.username,
      role: user.role,
      counterId: user.counter_id,
      dispenserId: user.dispenser_id,
      hasHashOnly,
      encryptedSecret,
      canReveal: Boolean(encryptedSecret && credentialVault.isEncrypted(encryptedSecret))
    };
  }

  async createUser(userData) {
    const payload = {
      username: userData.username.trim(),
      password: userData.password,
      role: userData.role || 'operator',
      counter_id: userData.counterId || userData.counter || null,
      dispenser_id: userData.dispenserId || userData.dispenser || null,
      department_id: userData.departmentId || userData.department || null,
      permissions: userData.permissions || {},
      is_active: userData.isActive !== undefined ? Boolean(userData.isActive) : true,
      is_deleted: false,
      login_attempts: 0
    };

    const { data, error } = await this.client
      .from('users')
      .insert(payload)
      .select(`
        *,
        counter:counters(*),
        dispenser:dispensers(*),
        department:departments(*)
      `)
      .single();

    if (error) throw error;
    const normalized = normalizeRow(data);
    delete normalized.password;
    this.setCachedUser(normalized);
    return normalized;
  }

  async updateUser(id, updates) {
    const payload = {};
    if (updates.username !== undefined) payload.username = updates.username.trim();
    if (updates.password !== undefined) payload.password = updates.password;
    if (updates.role !== undefined) payload.role = updates.role;
    if (updates.counterId !== undefined || updates.counter !== undefined) {
      payload.counter_id = updates.counterId || updates.counter || null;
    }
    if (updates.dispenserId !== undefined || updates.dispenser !== undefined) {
      payload.dispenser_id = updates.dispenserId || updates.dispenser || null;
    }
    if (updates.departmentId !== undefined || updates.department !== undefined) {
      payload.department_id = updates.departmentId || updates.department || null;
    }
    if (updates.permissions !== undefined) payload.permissions = updates.permissions;
    if (updates.isActive !== undefined || updates.is_active !== undefined) {
      payload.is_active = Boolean(updates.isActive !== undefined ? updates.isActive : updates.is_active);
    }
    if (updates.isDeleted !== undefined) payload.is_deleted = Boolean(updates.isDeleted);
    if (updates.loginAttempts !== undefined) payload.login_attempts = updates.loginAttempts;
    if (updates.lockUntil !== undefined) payload.lock_until = updates.lockUntil;
    if (updates.lastLogin !== undefined) payload.last_login = updates.lastLogin;
    if (updates.sessionExpiry !== undefined) payload.session_expiry = updates.sessionExpiry;

    const { data, error } = await this.client
      .from('users')
      .update(payload)
      .eq('id', id)
      .select(`
        *,
        counter:counters(*),
        dispenser:dispensers(*),
        department:departments(*)
      `)
      .single();

    if (error) throw error;
    const normalized = normalizeRow(data);
    delete normalized.password;
    this.invalidateUserCache(id);
    if (updates.username) this.invalidateUserCache(updates.username);
    this.setCachedUser(normalized);
    return normalized;
  }

  async deleteUser(id) {
    // Soft delete
    const { data, error } = await this.client
      .from('users')
      .update({
        is_active: false,
        is_deleted: true
      })
      .eq('id', id)
      .select()
      .single();

    if (error) throw error;
    this.invalidateUserCache(id);
    return normalizeRow(data);
  }

  async addRefreshToken(userId, token, expiresAt, userAgent = null, ipAddress = null) {
    try {
      const { error } = await this.client
        .from('user_refresh_tokens')
        .insert({
          user_id: userId,
          token: token,
          expires_at: expiresAt,
          user_agent: userAgent,
          ip_address: ipAddress
        });

      if (!error) {
        // Prune old tokens, keep latest 10
        const { data: tokens } = await this.client
          .from('user_refresh_tokens')
          .select('id')
          .eq('user_id', userId)
          .order('created_at', { ascending: false });

        if (tokens && tokens.length > 10) {
          const idsToDelete = tokens.slice(10).map(t => t.id);
          await this.client
            .from('user_refresh_tokens')
            .delete()
            .in('id', idsToDelete);
        }
      }
    } catch (e) {
      console.warn('⚠️ addRefreshToken warning:', e.message);
    }
  }

  async getRefreshTokenRecord(token) {
    try {
      const { data, error } = await this.client
        .from('user_refresh_tokens')
        .select('*, user:users(*)')
        .eq('token', token)
        .maybeSingle();

      if (!error && data) {
        return {
          ...data,
          username: data.user?.username,
          role: data.user?.role,
          is_active: data.user?.is_active,
          is_deleted: data.user?.is_deleted,
          counter_id: data.user?.counter_id,
          department_id: data.user?.department_id,
          permissions: data.user?.permissions
        };
      }
    } catch (e) {
      console.warn('⚠️ getRefreshTokenRecord warning:', e.message);
    }
    return null;
  }

  async findUserByRefreshToken(token) {
    try {
      const { data: tokenRecord, error: tokenError } = await this.client
        .from('user_refresh_tokens')
        .select('*, user:users(*)')
        .eq('token', token)
        .gt('expires_at', new Date().toISOString())
        .is('revoked_at', null)
        .maybeSingle();

      if (!tokenError && tokenRecord && tokenRecord.user) {
        if (!tokenRecord.user.is_active || tokenRecord.user.is_deleted) return null;
        return normalizeRow(tokenRecord.user);
      }
    } catch (e) {
      console.warn('⚠️ findUserByRefreshToken warning:', e.message);
    }
    return null;
  }

  async rotateRefreshToken(oldToken, newToken, newExpiresAt, userAgent = null, ipAddress = null, graceSeconds = 30) {
    try {
      const record = await this.getRefreshTokenRecord(oldToken);
      if (!record) {
        return { success: false, code: 'TOKEN_INVALID', message: 'Refresh token not found' };
      }

      if (record.is_active === false || record.is_deleted === true) {
        await this.revokeAllUserRefreshTokens(record.user_id);
        return { success: false, code: 'USER_DISABLED', message: 'Account is disabled or removed' };
      }

      if (record.revoked_at !== null) {
        const diffSeconds = (Date.now() - new Date(record.revoked_at).getTime()) / 1000;
        if (diffSeconds <= graceSeconds) {
          const { data: activeTokens } = await this.client
            .from('user_refresh_tokens')
            .select('token')
            .eq('user_id', record.user_id)
            .is('revoked_at', null)
            .gt('expires_at', new Date().toISOString())
            .order('created_at', { ascending: false })
            .limit(1);

          const activeToken = activeTokens?.[0]?.token || oldToken;
          const userObj = normalizeRow({
            id: record.user_id,
            username: record.username,
            role: record.role,
            is_active: record.is_active,
            is_deleted: record.is_deleted,
            counter_id: record.counter_id,
            department_id: record.department_id,
            permissions: record.permissions
          });
          return { success: true, user: userObj, isGraceReplay: true, activeRefreshToken: activeToken };
        } else {
          await this.revokeAllUserRefreshTokens(record.user_id);
          return { success: false, code: 'SESSION_REVOKED', message: 'Token replay detected. Session revoked.' };
        }
      }

      if (new Date(record.expires_at).getTime() <= Date.now()) {
        await this.revokeRefreshToken(oldToken);
        return { success: false, code: 'TOKEN_EXPIRED', message: 'Refresh token expired' };
      }

      await this.revokeRefreshToken(oldToken);
      await this.addRefreshToken(record.user_id, newToken, newExpiresAt, userAgent, ipAddress);

      const userObj = normalizeRow({
        id: record.user_id,
        username: record.username,
        role: record.role,
        is_active: record.is_active,
        is_deleted: record.is_deleted,
        counter_id: record.counter_id,
        department_id: record.department_id,
        permissions: record.permissions
      });

      return { success: true, user: userObj, isGraceReplay: false, activeRefreshToken: newToken };
    } catch (err) {
      console.error('❌ SupabaseDAL: rotateRefreshToken error:', err.message);
      return { success: false, code: 'SERVER_ERROR', message: 'Error rotating refresh token' };
    }
  }

  async revokeRefreshToken(token) {
    try {
      await this.client
        .from('user_refresh_tokens')
        .update({ revoked_at: new Date().toISOString() })
        .eq('token', token);
    } catch (e) {
      console.warn('⚠️ revokeRefreshToken warning:', e.message);
    }
  }

  async removeRefreshToken(token) {
    return this.revokeRefreshToken(token);
  }

  async revokeAllUserRefreshTokens(userId) {
    try {
      await this.client
        .from('user_refresh_tokens')
        .update({ revoked_at: new Date().toISOString() })
        .eq('user_id', userId)
        .is('revoked_at', null);
    } catch (e) {
      console.warn('⚠️ revokeAllUserRefreshTokens warning:', e.message);
    }
  }

  // ==========================================
  // SYSTEM SETTINGS
  // ==========================================

  async getSystemSettings() {
    const { data, error } = await this.client
      .from('system_settings')
      .select('*')
      .limit(1)
      .maybeSingle();

    if (error) throw error;
    if (!data) return null;
    const settings = normalizeRow(data);
    if (settings.hospitalContact === undefined && settings.phone !== undefined) {
      settings.hospitalContact = settings.phone;
    }
    return settings;
  }

  async upsertSystemSettings(settingsData) {
    const existing = await this.getSystemSettings();
    const payload = {};

    if (settingsData.hospitalName !== undefined || settingsData.hospital_name !== undefined) {
      payload.hospital_name = settingsData.hospitalName !== undefined ? settingsData.hospitalName : settingsData.hospital_name;
    }
    if (settingsData.hospitalLogo !== undefined || settingsData.hospital_logo !== undefined) {
      payload.hospital_logo = settingsData.hospitalLogo !== undefined ? settingsData.hospitalLogo : settingsData.hospital_logo;
    }
    if (settingsData.hospitalTagline !== undefined || settingsData.hospital_tagline !== undefined) {
      payload.hospital_tagline = settingsData.hospitalTagline !== undefined ? settingsData.hospitalTagline : settingsData.hospital_tagline;
    }
    if (settingsData.address !== undefined) payload.address = settingsData.address;
    if (settingsData.hospitalContact !== undefined || settingsData.hospital_contact !== undefined) {
      payload.phone = settingsData.hospitalContact !== undefined ? settingsData.hospitalContact : settingsData.hospital_contact;
    } else if (settingsData.phone !== undefined) {
      payload.phone = settingsData.phone;
    }
    if (settingsData.email !== undefined) payload.email = settingsData.email;
    if (settingsData.website !== undefined) payload.website = settingsData.website;
    if (settingsData.timezone !== undefined) payload.timezone = settingsData.timezone;
    if (settingsData.isSetupComplete !== undefined || settingsData.is_setup_complete !== undefined) {
      payload.is_setup_complete = Boolean(settingsData.isSetupComplete !== undefined ? settingsData.isSetupComplete : settingsData.is_setup_complete);
    }
    if (settingsData.language !== undefined) payload.language = settingsData.language;
    if (settingsData.autoCall !== undefined || settingsData.auto_call !== undefined) {
      payload.auto_call = Boolean(settingsData.autoCall !== undefined ? settingsData.autoCall : settingsData.auto_call);
    }
    if (settingsData.soundNotifications !== undefined || settingsData.sound_notifications !== undefined) {
      payload.sound_notifications = Boolean(settingsData.soundNotifications !== undefined ? settingsData.soundNotifications : settingsData.sound_notifications);
    }
    if (settingsData.displayAnnouncements !== undefined || settingsData.display_announcements !== undefined) {
      payload.display_announcements = Boolean(settingsData.displayAnnouncements !== undefined ? settingsData.displayAnnouncements : settingsData.display_announcements);
    }
    if (settingsData.maxWaitTime !== undefined || settingsData.max_wait_time !== undefined) {
      const raw = settingsData.maxWaitTime !== undefined ? settingsData.maxWaitTime : settingsData.max_wait_time;
      payload.max_wait_time = parseInt(raw, 10);
    }
    if (settingsData.priorityRules !== undefined || settingsData.priority_rules !== undefined) {
      payload.priority_rules = settingsData.priorityRules !== undefined ? settingsData.priorityRules : settingsData.priority_rules;
    }
    if (settingsData.themes !== undefined) payload.themes = settingsData.themes;
    if (settingsData.advertisements !== undefined) payload.advertisements = settingsData.advertisements;
    if (settingsData.waitingScreen !== undefined || settingsData.waiting_screen !== undefined) {
      payload.waiting_screen = settingsData.waitingScreen !== undefined ? settingsData.waitingScreen : settingsData.waiting_screen;
    }
    if (settingsData.dispenserSettings !== undefined || settingsData.dispenser_settings !== undefined) {
      payload.dispenser_settings = settingsData.dispenserSettings !== undefined ? settingsData.dispenserSettings : settingsData.dispenser_settings;
    }
    if (settingsData.counterScreen !== undefined || settingsData.counter_screen !== undefined) {
      payload.counter_screen = settingsData.counterScreen !== undefined ? settingsData.counterScreen : settingsData.counter_screen;
    }
    if (settingsData.individualWaiting !== undefined || settingsData.individual_waiting !== undefined) {
      payload.individual_waiting = settingsData.individualWaiting !== undefined ? settingsData.individualWaiting : settingsData.individual_waiting;
    }
    if (settingsData.voiceSettings !== undefined || settingsData.voice_settings !== undefined) {
      payload.voice_settings = settingsData.voiceSettings !== undefined ? settingsData.voiceSettings : settingsData.voice_settings;
    }
    if (settingsData.backupSettings !== undefined || settingsData.backup_settings !== undefined) {
      payload.backup_settings = settingsData.backupSettings !== undefined ? settingsData.backupSettings : settingsData.backup_settings;
    }
    if (settingsData.patientCounterScreen !== undefined || settingsData.patient_counter_screen !== undefined) {
      payload.patient_counter_screen = settingsData.patientCounterScreen !== undefined ? settingsData.patientCounterScreen : settingsData.patient_counter_screen;
    }

    const withContactAlias = (row) => {
      const settings = normalizeRow(row);
      if (settings && settings.hospitalContact === undefined && settings.phone !== undefined) {
        settings.hospitalContact = settings.phone;
      }
      return settings;
    };

    if (existing) {
      const { data, error } = await this.client
        .from('system_settings')
        .update(payload)
        .eq('id', existing.id)
        .select()
        .single();
      if (error) throw error;
      return withContactAlias(data);
    } else {
      const { data, error } = await this.client
        .from('system_settings')
        .insert(payload)
        .select()
        .single();
      if (error) throw error;
      return withContactAlias(data);
    }
  }

  // ==========================================
  // ACTIVITIES (AUDIT LOGS)
  // ==========================================

  async getActivities(limit = 50) {
    const { data, error } = await this.client
      .from('activities')
      .select(`
        *,
        ticket:tickets(*),
        counter:counters(*),
        department:departments(*)
      `)
      .order('timestamp', { ascending: false })
      .limit(parseInt(limit));

    if (error) throw error;
    return (data || []).map(normalizeRow);
  }

  async createActivity({ action, ticket, ticketId, counter, counterId, department, departmentId, user, userId, details, metadata }) {
    const payload = {
      action: action,
      ticket_id: ticketId || ticket || null,
      counter_id: counterId || counter || null,
      department_id: departmentId || department || null,
      user_id: userId || null,
      "user": typeof user === 'string' ? user : (user?.username || 'system'),
      details: details || '',
      metadata: metadata || {},
      timestamp: new Date().toISOString()
    };

    const { data, error } = await this.client
      .from('activities')
      .insert(payload)
      .select()
      .single();

    if (error) {
      console.error('⚠️ Activity log write error:', error.message);
      return null;
    }
    return normalizeRow(data);
  }

  // ==========================================
  // SYSTEM RESET / RESET TICKET NUMBERS
  // ==========================================

  async resetTicketNumbers() {
    // 1. Delete all tickets
    const { error: tErr } = await this.client
      .from('tickets')
      .delete()
      .neq('id', '00000000-0000-0000-0000-000000000000');

    if (tErr) throw tErr;

    // 2. Reset department sequences
    const { error: dErr } = await this.client
      .from('departments')
      .update({ current_sequence: 0 })
      .neq('id', '00000000-0000-0000-0000-000000000000');

    if (dErr) throw dErr;

    // 3. Reset counters
    const { error: cErr } = await this.client
      .from('counters')
      .update({
        current_ticket_id: null,
        status: 'active',
        tickets_served_today: 0
      })
      .neq('id', '00000000-0000-0000-0000-000000000000');

    if (cErr) throw cErr;

    await this.createActivity({
      action: 'TICKET_NUMBERS_RESET',
      details: 'All ticket number sequences reset to start from 001.'
    });

    return true;
  }

  async resetSystem() {
    return await this.resetTicketNumbers();
  }

  async deleteAllData() {
    // Clear tickets, activities, reset counters & departments
    await this.client.from('tickets').delete().neq('id', '00000000-0000-0000-0000-000000000000');
    await this.client.from('temporary_call_requests').delete().neq('id', '00000000-0000-0000-0000-000000000000');
    await this.client.from('activities').delete().neq('id', '00000000-0000-0000-0000-000000000000');
    await this.client.from('dispenser_departments').delete().neq('id', '00000000-0000-0000-0000-000000000000');
    await this.client.from('counters').delete().neq('id', '00000000-0000-0000-0000-000000000000');
    await this.client.from('departments').delete().neq('id', '00000000-0000-0000-0000-000000000000');
    await this.client.from('displays').delete().neq('id', '00000000-0000-0000-0000-000000000000');
    await this.client.from('dispensers').delete().neq('id', '00000000-0000-0000-0000-000000000000');
    return true;
  }

  /**
   * Daily Queue Reset & Lifecycle Maintenance:
   * - Ensures tickets from previous days cannot linger in today's active queue.
   * - Auto-completes or skips stale unserved tickets from previous days (generated_at < todayStart).
   * - Clears counters whose current ticket is from a previous day.
   * - Resets counters' tickets_served_today if counter last activity was before today.
   * - Resets department current_sequence = 0 for a fresh day if last ticket was before today.
   */
  async performDailyQueueReset() {
    try {
      const todayStart = this.getTodayStartISO();
      console.log(`🧹 Running Daily Queue Maintenance (Today Start: ${todayStart})...`);

      // 1. Mark stale waiting/called/serving tickets from previous days as 'skipped'
      const { data: staleTickets, error: sErr } = await this.client
        .from('tickets')
        .update({
          status: 'skipped',
          skipped_at: new Date().toISOString(),
          updated_at: new Date().toISOString()
        })
        .lt('generated_at', todayStart)
        .in('status', ['waiting', 'called', 'serving'])
        .select('id, ticket_number, department_id');

      if (sErr) {
        console.warn('⚠️ Stale ticket purge notice:', sErr.message);
      } else if (staleTickets && staleTickets.length > 0) {
        console.log(`🧹 Auto-expired ${staleTickets.length} stale tickets from previous days`);
      }

      // 2. Clear counters currently holding a stale ticket or un-reset counters
      const { data: activeCounters } = await this.client
        .from('counters')
        .select('id, current_ticket_id, last_activity, tickets_served_today')
        .neq('is_deleted', true);

      if (activeCounters && activeCounters.length > 0) {
        for (const c of activeCounters) {
          const updates = {};
          if (c.last_activity && new Date(c.last_activity) < new Date(todayStart)) {
            updates.tickets_served_today = 0;
          }
          if (c.current_ticket_id) {
            const { data: currTicket } = await this.client
              .from('tickets')
              .select('id, generated_at, status')
              .eq('id', c.current_ticket_id)
              .maybeSingle();

            if (!currTicket || new Date(currTicket.generated_at) < new Date(todayStart) || ['completed', 'skipped', 'cancelled'].includes(currTicket.status)) {
              updates.current_ticket_id = null;
              updates.status = 'active';
            }
          }

          if (Object.keys(updates).length > 0) {
            updates.updated_at = new Date().toISOString();
            await this.client.from('counters').update(updates).eq('id', c.id);
          }
        }
      }

      // 3. Reset department sequence to 0 if all tickets in that department were from before today
      const { data: depts } = await this.client
        .from('departments')
        .select('id, name, current_sequence');

      if (depts && depts.length > 0) {
        for (const d of depts) {
          const { count } = await this.client
            .from('tickets')
            .select('*', { count: 'exact', head: true })
            .eq('department_id', d.id)
            .gte('generated_at', todayStart);

          if (count === 0 && d.current_sequence > 0) {
            await this.client
              .from('departments')
              .update({ current_sequence: 0, updated_at: new Date().toISOString() })
              .eq('id', d.id);
            console.log(`🔄 Department sequence reset to 0 for: ${d.name}`);
          }
        }
      }

      return { success: true };
    } catch (e) {
      console.error('❌ Error performing daily queue reset:', e);
      return { success: false, error: e.message };
    }
  }

  // ==========================================
  // MEDIA FILES (Universal Display Advertisements)
  // ==========================================

  async createMediaFile(mediaData) {
    const payload = {
      filename: mediaData.filename,
      original_filename: mediaData.originalFilename || mediaData.original_filename || mediaData.filename,
      storage_path: mediaData.storagePath || mediaData.storage_path,
      mime_type: mediaData.mimeType || mediaData.mime_type || 'video/mp4',
      file_size: mediaData.fileSize || mediaData.file_size || 0,
      duration: mediaData.duration || 0,
      status: mediaData.status || 'ready'
    };
    const { data, error } = await this.client
      .from('media_files')
      .insert([payload])
      .select()
      .single();
    if (error) throw error;
    return normalizeRow(data);
  }

  async getMediaFiles() {
    const { data, error } = await this.client
      .from('media_files')
      .select('*')
      .eq('is_deleted', false)
      .eq('status', 'ready')
      .order('created_at', { ascending: false });
    if (error) throw error;
    return (data || []).map(normalizeRow);
  }

  async getMediaFileById(idOrFilename) {
    if (!idOrFilename) return null;
    const isUUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(idOrFilename);
    const query = this.client.from('media_files').select('*').eq('is_deleted', false);
    const { data, error } = isUUID
      ? await query.eq('id', idOrFilename).maybeSingle()
      : await query.eq('filename', idOrFilename).maybeSingle();
    if (error) throw error;
    return data ? normalizeRow(data) : null;
  }

  async getDisplaysUsingMedia(mediaId, filename = '') {
    const displays = await this.getDisplays();
    return (displays || []).filter(d => {
      const s = d.settings || {};
      const matchId = String(s.mediaId || s.media_id) === String(mediaId);
      const matchUrl = filename && String(s.videoUrl || s.video_url || '').includes(filename);
      return matchId || matchUrl;
    });
  }

  async deleteMediaFile(id) {
    const media = await this.getMediaFileById(id);
    if (!media) return false;

    const usingDisplays = await this.getDisplaysUsingMedia(media.id, media.filename);
    if (usingDisplays.length > 0) {
      const names = usingDisplays.map(d => `${d.name || d.displayId} (${d.displayId})`).join(', ');
      throw new Error(`Cannot delete video: it is currently assigned to active display(s): ${names}`);
    }

    const { error } = await this.client
      .from('media_files')
      .update({ is_deleted: true, updated_at: new Date().toISOString() })
      .eq('id', media.id);
    if (error) throw error;
    return true;
  }

  /**
   * Reset database to pristine, fresh V1 state:
   * - Deletes tickets, temporary_call_requests, activities, dispensers, displays, counters, departments.
   * - Sets system_settings to is_setup_complete = false, hospital_name = 'Organization Name'.
   * - Preserves tables, schema, triggers, RPC functions, RLS policies, and system roles.
   */
  async resetToFreshState() {
    console.log('🔄 Resetting database to Fresh V1 Unconfigured State...');
    
    // 1. Delete runtime operational tables
    await this.client.from('tickets').delete().neq('id', '00000000-0000-0000-0000-000000000000');
    await this.client.from('temporary_call_requests').delete().neq('id', '00000000-0000-0000-0000-000000000000');
    await this.client.from('activities').delete().neq('id', '00000000-0000-0000-0000-000000000000');
    await this.client.from('dispenser_departments').delete().neq('id', '00000000-0000-0000-0000-000000000000');
    await this.client.from('dispensers').delete().neq('id', '00000000-0000-0000-0000-000000000000');
    await this.client.from('displays').delete().neq('id', '00000000-0000-0000-0000-000000000000');
    await this.client.from('counters').delete().neq('id', '00000000-0000-0000-0000-000000000000');
    await this.client.from('departments').delete().neq('id', '00000000-0000-0000-0000-000000000000');

    // 2. Reset system_settings
    const settings = await this.getSystemSettings();
    if (settings) {
      await this.client.from('system_settings').update({
        hospital_name: 'Organization Name',
        is_setup_complete: false,
        hospital_logo: '',
        address: '',
        phone: '',
        email: '',
        website: '',
        language: 'en',
        updated_at: new Date().toISOString()
      }).eq('id', settings.id);
    } else {
      await this.upsertSystemSettings({
        hospitalName: 'Organization Name',
        isSetupComplete: false,
        language: 'en',
        maxWaitTime: 30,
        soundNotifications: true
      });
    }

    console.log('✅ Database reset to Fresh V1 Unconfigured State successfully');
    return { success: true };
  }
}

const dal = new SupabaseDAL();
module.exports = dal;
module.exports.normalizeRow = normalizeRow;

