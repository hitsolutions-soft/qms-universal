const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const localPgPool = require('./localPgPool');
const { hashRefreshProof, refreshProofMatches } = require('../utils/refreshProof');
const credentialVault = require('../utils/credentialVault');
const {
  DEFAULT_BRANCH_TIMEZONE,
  formatLocalDateString,
  getTodayBounds,
  resolveBranchTimezoneFromPool
} = require('../utils/branchTimezone');

/**
 * Normalizes a database row from PostgreSQL:
 * - Adds an `_id` alias pointing to `id` for frontend backward-compatibility.
 * - Maps snake_case column names to camelCase properties.
 * - Recursively normalizes populated nested objects or arrays.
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

  const fieldMappings = {
    counter_number: 'counterNumber',
    department_id: 'departmentId',
    current_ticket_id: 'currentTicketId',
    tickets_served_today: 'ticketsServedToday',
    last_activity: 'lastActivity',
    is_deleted: 'isDeleted',
    operator_login_token: 'operatorLoginToken',
    device_login_token: 'deviceLoginToken',
    view_token: 'viewToken',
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
    counter_number: 'counterNumber',
    department_id: 'departmentId',
    current_ticket_id: 'currentTicketId',
    tickets_served_today: 'ticketsServedToday',
    is_deleted: 'isDeleted',
    queue_status: 'queueStatus',
    current_sequence: 'currentSequence',
    display_settings: 'displaySettings',
    original_filename: 'originalFilename',
    storage_path: 'storagePath',
    mime_type: 'mimeType',
    file_size: 'fileSize',
    branch_uuid: 'branchUuid',
    service_url: 'serviceUrl',
    portal_url: 'portalUrl',
    branch_id: 'branchId',
    branch_code: 'branchCode',
    branch_name: 'branchName',
    installation_id: 'installationId',
    installation_code: 'installationCode',
    installation_name: 'installationName',
    ingest_endpoint_display: 'ingestEndpointDisplay',
    registered_at: 'registeredAt',
    credentials_rotated_at: 'credentialsRotatedAt',
    auto_sync_enabled: 'autoSyncEnabled',
    sync_interval_seconds: 'syncIntervalSeconds',
    connection_mode: 'connectionMode',
    display_name: 'displayName',
    pairing_status: 'pairingStatus',
    pairing_code: 'pairingCode',
    pairing_token: 'pairingToken',
    pairing_expires_at: 'pairingExpiresAt',
    last_sync_at: 'lastSyncAt',
    last_error: 'lastError',
    has_operator_account: 'hasOperatorAccount'
  };

  for (const [snake, camel] of Object.entries(fieldMappings)) {
    if (normalized[snake] !== undefined && normalized[camel] === undefined) {
      normalized[camel] = normalized[snake];
    }
  }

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
 * Local PostgreSQL Data Access Layer (DAL)
 * Single authoritative source of truth for all operational queue data.
 */
class LocalDAL {
  constructor() {
    this._dispenserCache = new Map();
    this._dispenserCacheTTL = 30000;

    this._displayCache = new Map();
    this._displayCacheTTL = 30000;

    this._userCache = new Map();
    this._userCacheTTL = 30000;

    this._systemSettingsCache = null;
    this._systemSettingsCacheAt = 0;
    this._systemSettingsCacheTTL = 5000;

    this._revokedFamilyCache = new Map();
  }

  invalidateSystemSettingsCache() {
    this._systemSettingsCache = null;
    this._systemSettingsCacheAt = 0;
  }

  get pool() {
    return localPgPool.getPool();
  }

  get client() {
    if (!this.pool || !localPgPool.isConnected()) {
      const err = new Error('Database unavailable: Local PostgreSQL is not connected');
      err.status = 503;
      err.code = 'SERVICE_UNAVAILABLE';
      throw err;
    }
    const { createLocalClient } = require('./localQueryBuilder');
    return createLocalClient(this.pool);
  }

  /**
   * Helper to write transactional outbox record
   */
  async _recordOutbox(client, entityType, entityId, operation, payload) {
    // Database-level triggers (trg_outbox_*) in migration 007 automatically
    // record all table mutations into sync_outbox with strict ACID atomicity.
    // This method is maintained as a no-op for interface compatibility and prevents duplicate outbox entries.
    return;
  }

  getTodayStartISO(timeZone = DEFAULT_BRANCH_TIMEZONE, now = new Date()) {
    return getTodayBounds(timeZone, now).startISO;
  }

  getTodayEndISO(timeZone = DEFAULT_BRANCH_TIMEZONE, now = new Date()) {
    return getTodayBounds(timeZone, now).endISO;
  }

  /**
   * Calendar day string (YYYY-MM-DD) in the configured branch timezone (default Asia/Karachi).
   *
   * IMPORTANT: Never use Date#toISOString().slice(0,10) for PostgreSQL DATE values.
   * node-pg returns DATE as a JS Date at local midnight; in UTC+5 that is the previous
   * UTC calendar day (e.g. DATE '2026-11-03' → 2026-11-02T19:00:00.000Z → "2026-11-02").
   */
  toKarachiDateString(value, timeZone = DEFAULT_BRANCH_TIMEZONE) {
    return formatLocalDateString(value, timeZone);
  }

  getTodayKarachiDateString(timeZone = DEFAULT_BRANCH_TIMEZONE, now = new Date()) {
    return formatLocalDateString(now, timeZone);
  }

  async getBranchTimezone() {
    return resolveBranchTimezoneFromPool(this.pool);
  }

  /**
   * Execute callback within a database transaction where outbox capture triggers are suppressed.
   * Enables bulk cutover data import without generating redundant sync_outbox rows.
   * Unprivileged: works for normal database users without requiring superuser role.
   */
  async withOutboxSuppressed(callback) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SET LOCAL hospital_qms.suppress_outbox = 'on'");
      const result = await callback(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  // ==========================================
  // DEPARTMENTS
  // ==========================================

  async getDepartments(options = {}) {
    let sql = `
      SELECT d.*,
             COALESCE(
               json_agg(
                 json_build_object(
                   'id', c.id,
                   'counter_number', c.counter_number,
                   'name', c.name,
                   'department_id', c.department_id,
                   'status', c.status,
                   'enabled', c.enabled,
                   'is_deleted', c.is_deleted
                 )
               ) FILTER (WHERE c.id IS NOT NULL AND c.is_deleted = FALSE),
               '[]'::json
             ) AS counters
      FROM departments d
      LEFT JOIN counters c ON c.department_id = d.id AND c.is_deleted = FALSE
    `;
    const params = [];

    if (options.active !== undefined && options.active !== 'all') {
      params.push(options.active !== false && options.active !== 'false');
      sql += ` WHERE d.active = $${params.length}`;
    }

    sql += ` GROUP BY d.id ORDER BY d.name ASC`;

    const { rows } = await this.pool.query(sql, params);
    return rows.map(normalizeRow);
  }

  async getDepartmentById(id) {
    if (!id) return null;
    const isUUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);

    if (!isUUID) {
      return await this.getDepartmentByCode(id);
    }

    const sql = `
      SELECT d.*,
             COALESCE(
               json_agg(
                 json_build_object(
                   'id', c.id,
                   'counter_number', c.counter_number,
                   'name', c.name,
                   'department_id', c.department_id,
                   'status', c.status,
                   'enabled', c.enabled,
                   'is_deleted', c.is_deleted
                 )
               ) FILTER (WHERE c.id IS NOT NULL AND c.is_deleted = FALSE),
               '[]'::json
             ) AS counters
      FROM departments d
      LEFT JOIN counters c ON c.department_id = d.id AND c.is_deleted = FALSE
      WHERE d.id = $1
      GROUP BY d.id
    `;
    const { rows } = await this.pool.query(sql, [id]);
    if (rows.length > 0) return normalizeRow(rows[0]);
    return await this.getDepartmentByCode(id);
  }

  async getDepartmentByCode(code) {
    if (!code) return null;
    const sql = `
      SELECT d.*,
             COALESCE(
               json_agg(
                 json_build_object(
                   'id', c.id,
                   'counter_number', c.counter_number,
                   'name', c.name,
                   'department_id', c.department_id,
                   'status', c.status,
                   'enabled', c.enabled,
                   'is_deleted', c.is_deleted
                 )
               ) FILTER (WHERE c.id IS NOT NULL AND c.is_deleted = FALSE),
               '[]'::json
             ) AS counters
      FROM departments d
      LEFT JOIN counters c ON c.department_id = d.id AND c.is_deleted = FALSE
      WHERE LOWER(TRIM(d.code)) = LOWER(TRIM($1))
      GROUP BY d.id
    `;
    const { rows } = await this.pool.query(sql, [code.trim()]);
    return rows.length > 0 ? normalizeRow(rows[0]) : null;
  }

  async getDepartmentByName(name) {
    if (!name) return null;
    const sql = `
      SELECT d.*,
             COALESCE(
               json_agg(
                 json_build_object(
                   'id', c.id,
                   'counter_number', c.counter_number,
                   'name', c.name,
                   'department_id', c.department_id,
                   'status', c.status,
                   'enabled', c.enabled,
                   'is_deleted', c.is_deleted
                 )
               ) FILTER (WHERE c.id IS NOT NULL AND c.is_deleted = FALSE),
               '[]'::json
             ) AS counters
      FROM departments d
      LEFT JOIN counters c ON c.department_id = d.id AND c.is_deleted = FALSE
      WHERE LOWER(TRIM(d.name)) = LOWER(TRIM($1))
      GROUP BY d.id
    `;
    const { rows } = await this.pool.query(sql, [name.trim()]);
    return rows.length > 0 ? normalizeRow(rows[0]) : null;
  }

  async getDepartmentByPrefix(prefix) {
    if (!prefix) return null;
    const sql = `
      SELECT d.*,
             COALESCE(
               json_agg(
                 json_build_object(
                   'id', c.id,
                   'counter_number', c.counter_number,
                   'name', c.name,
                   'department_id', c.department_id,
                   'status', c.status,
                   'enabled', c.enabled,
                   'is_deleted', c.is_deleted
                 )
               ) FILTER (WHERE c.id IS NOT NULL AND c.is_deleted = FALSE),
               '[]'::json
             ) AS counters
      FROM departments d
      LEFT JOIN counters c ON c.department_id = d.id AND c.is_deleted = FALSE
      WHERE UPPER(TRIM(d.prefix)) = UPPER(TRIM($1))
      GROUP BY d.id
    `;
    const { rows } = await this.pool.query(sql, [prefix.trim()]);
    return rows.length > 0 ? normalizeRow(rows[0]) : null;
  }

  async createDepartment(deptData) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const name = deptData.name ? deptData.name.trim() : '';
      const code = deptData.code ? deptData.code.trim().toUpperCase() : '';
      const prefix = deptData.prefix ? deptData.prefix.trim().toUpperCase() : 'A';
      const estimatedWaitTime = deptData.estimatedWaitTime || deptData.estimated_wait_time || 15;
      const active = deptData.active !== undefined ? Boolean(deptData.active) : true;
      const queueStatus = deptData.queueStatus || deptData.queue_status || 'active';
      const displaySettings = deptData.displaySettings || deptData.display_settings || {
        backgroundColor: '#1a5276',
        textColor: '#ffffff',
        showInDispenser: true
      };

      const { rows } = await client.query(
        `INSERT INTO departments (name, code, prefix, estimated_wait_time, active, queue_status, display_settings)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         RETURNING *`,
        [name, code, prefix, estimatedWaitTime, active, queueStatus, JSON.stringify(displaySettings)]
      );
      const created = rows[0];
      await this._recordOutbox(client, 'department', created.id, 'INSERT', created);
      await client.query('COMMIT');
      return normalizeRow(created);
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async updateDepartment(id, updates) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const { rows: currentRows } = await client.query('SELECT * FROM departments WHERE id = $1 FOR UPDATE', [id]);
      if (currentRows.length === 0) {
        await client.query('ROLLBACK');
        return null;
      }
      const current = currentRows[0];

      // If prefix is changing, verify no active tickets exist under this row lock
      if (updates.prefix !== undefined) {
        const newPrefix = updates.prefix.trim().toUpperCase();
        if (newPrefix !== current.prefix) {
          const { rows: ticketCheck } = await client.query(
            `SELECT COUNT(*) FROM tickets WHERE department_id = $1 AND status IN ('waiting', 'called', 'serving', 'hold')`,
            [id]
          );
          if (parseInt(ticketCheck[0].count) > 0) {
            const err = new Error(`Cannot change ticket prefix from "${current.prefix}" to "${newPrefix}" while active tickets (${ticketCheck[0].count}) exist in this department. Please complete or cancel active tickets first.`);
            err.statusCode = 400;
            err.code = 'ACTIVE_TICKETS_PREFIX_LOCK';
            throw err;
          }
        }
      }

      const fields = [];
      const values = [];

      if (updates.name !== undefined) {
        values.push(updates.name.trim());
        fields.push(`name = $${values.length}`);
      }
      if (updates.code !== undefined) {
        values.push(updates.code.trim().toUpperCase());
        fields.push(`code = $${values.length}`);
      }
      if (updates.prefix !== undefined) {
        values.push(updates.prefix.trim().toUpperCase());
        fields.push(`prefix = $${values.length}`);
      }
      if (updates.estimatedWaitTime !== undefined || updates.estimated_wait_time !== undefined) {
        values.push(updates.estimatedWaitTime !== undefined ? updates.estimatedWaitTime : updates.estimated_wait_time);
        fields.push(`estimated_wait_time = $${values.length}`);
      }
      if (updates.active !== undefined) {
        values.push(Boolean(updates.active));
        fields.push(`active = $${values.length}`);
      }
      if (updates.queueStatus !== undefined || updates.queue_status !== undefined) {
        values.push(updates.queueStatus || updates.queue_status);
        fields.push(`queue_status = $${values.length}`);
      }
      if (updates.currentSequence !== undefined || updates.current_sequence !== undefined) {
        values.push(updates.currentSequence !== undefined ? updates.currentSequence : updates.current_sequence);
        fields.push(`current_sequence = $${values.length}`);
      }
      if (updates.displaySettings !== undefined || updates.display_settings !== undefined) {
        values.push(JSON.stringify(updates.displaySettings || updates.display_settings));
        fields.push(`display_settings = $${values.length}`);
      }

      if (fields.length === 0) {
        await client.query('ROLLBACK');
        return await this.getDepartmentById(id);
      }

      fields.push(`updated_at = NOW()`);
      values.push(id);

      const sql = `
        UPDATE departments
        SET ${fields.join(', ')}
        WHERE id = $${values.length}
        RETURNING *
      `;
      const { rows } = await client.query(sql, values);
      const updated = rows[0];

      if (updated) {
        await this._recordOutbox(client, 'department', updated.id, 'UPDATE', updated);
      }
      await client.query('COMMIT');
      return updated ? await this.getDepartmentById(updated.id) : null;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async deleteDepartment(id, options = {}) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');

      // 1. Lock the department row FOR UPDATE to prevent concurrent ticket issuance or assignments
      const deptRes = await client.query('SELECT * FROM departments WHERE id = $1 FOR UPDATE', [id]);
      if (deptRes.rows.length === 0) {
        await client.query('ROLLBACK');
        return { notFound: true };
      }
      const department = deptRes.rows[0];

      // 2. Safeguard against destroying historical tickets
      const tCheck = await client.query('SELECT count(*) FROM tickets WHERE department_id = $1', [id]);
      const ticketCount = parseInt(tCheck.rows[0].count, 10);
      if (ticketCount > 0) {
        const err = new Error(`Cannot delete department with ${ticketCount} ticket record(s) (including completed historical tickets). Deletion would erase queue history and break audit attribution. Please deactivate the department instead.`);
        err.statusCode = 400;
        throw err;
      }

      // 3. Safeguard against severing activity log attribution (ON DELETE SET NULL)
      const aCheck = await client.query('SELECT count(*) FROM activities WHERE department_id = $1', [id]);
      const activityCount = parseInt(aCheck.rows[0].count, 10);
      if (activityCount > 0) {
        const err = new Error(`Cannot delete department with ${activityCount} historical activity record(s). Deletion would sever audit attribution (department_id would be set to NULL). Please deactivate the department instead.`);
        err.statusCode = 400;
        throw err;
      }

      // 4. Check assigned counters
      const cCheck = await client.query(
        "SELECT count(*), string_agg(coalesce(name, 'Counter ' || counter_number::text), ', ') AS names FROM counters WHERE department_id = $1 AND is_deleted = FALSE",
        [id]
      );
      const counterCount = parseInt(cCheck.rows[0].count, 10);
      if (counterCount > 0) {
        const err = new Error(`Cannot delete department with ${counterCount} assigned counter(s) (${cCheck.rows[0].names}). Remove or reassign counters first.`);
        err.statusCode = 400;
        throw err;
      }

      // 5. Check dedicated displays (direct display assignment)
      const dispCheck = await client.query(
        "SELECT count(*), string_agg(coalesce(name, display_id), ', ') AS names FROM displays WHERE department_id = $1 AND is_deleted = FALSE",
        [id]
      );
      const dispCount = parseInt(dispCheck.rows[0].count, 10);
      if (dispCount > 0) {
        const err = new Error(`Cannot delete department assigned to ${dispCount} dedicated display(s) (${dispCheck.rows[0].names}). Reassign displays first.`);
        err.statusCode = 400;
        throw err;
      }

      // 6. Check display_departments junction table
      const ddCheck = await client.query(
        "SELECT count(*), string_agg(coalesce(d.name, d.display_id), ', ') AS names FROM display_departments dd JOIN displays d ON dd.display_id = d.id WHERE dd.department_id = $1 AND d.is_deleted = FALSE",
        [id]
      );
      const ddCount = parseInt(ddCheck.rows[0].count, 10);
      if (ddCount > 0) {
        const err = new Error(`Cannot delete department linked to ${ddCount} display(s) in multi-department display assignments (${ddCheck.rows[0].names}). Remove the department from these displays first.`);
        err.statusCode = 400;
        throw err;
      }

      // 7. Check dispenser_departments junction table
      const kdCheck = await client.query(
        "SELECT count(*), string_agg(coalesce(disp.name, disp.dispenser_id), ', ') AS names FROM dispenser_departments dd JOIN dispensers disp ON dd.dispenser_id = disp.id WHERE dd.department_id = $1 AND disp.is_deleted = FALSE",
        [id]
      );
      const kdCount = parseInt(kdCheck.rows[0].count, 10);
      if (kdCount > 0) {
        const err = new Error(`Cannot delete department linked to ${kdCount} kiosk dispenser(s) (${kdCheck.rows[0].names}). Remove the department from these dispensers first.`);
        err.statusCode = 400;
        throw err;
      }

      // 8. Check assigned users
      const uCheck = await client.query(
        "SELECT count(*), string_agg(username, ', ') AS names FROM users WHERE department_id = $1 AND is_deleted = FALSE",
        [id]
      );
      const userCount = parseInt(uCheck.rows[0].count, 10);
      if (userCount > 0) {
        const err = new Error(`Cannot delete department assigned to ${userCount} active user(s) (${uCheck.rows[0].names}). Reassign users first.`);
        err.statusCode = 400;
        throw err;
      }

      // 9. Record deletion in activity log before deleting, keeping department_id NULL to prevent FK breakage
      await client.query(
        `INSERT INTO activities (action, department_id, user_id, details)
         VALUES ($1, NULL, $2, $3)`,
        ['delete_department', options.userId || null, `Department "${department.name}" (${department.code}) deleted`]
      );

      // 10. Execute deletion
      const { rows } = await client.query('DELETE FROM departments WHERE id = $1 RETURNING id', [id]);
      if (rows.length > 0) {
        await this._recordOutbox(client, 'department', id, 'DELETE', { id, name: department.name, code: department.code });
      }
      await client.query('COMMIT');
      return { success: true, department };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  // ==========================================
  // COUNTERS
  // ==========================================

  async getCounters(filter = {}) {
    let sql = `
      SELECT c.*,
             row_to_json(d.*) AS department,
             (op.user_obj IS NOT NULL) AS has_operator_account,
             COALESCE(
               op.user_obj,
               CASE WHEN c.username IS NOT NULL THEN
                 json_build_object('username', c.username, 'name', c.username, 'role', 'counter')
               ELSE NULL END
             ) AS "user",
             CASE WHEN t.id IS NOT NULL THEN
               json_build_object(
                 'id', t.id,
                 '_id', t.id,
                 'ticket_number', t.ticket_number,
                 'ticketNumber', t.ticket_number,
                 'department_id', t.department_id,
                 'departmentId', t.department_id,
                 'patient_name', t.patient_name,
                 'patientName', t.patient_name,
                 'patient_phone', t.patient_phone,
                 'patientPhone', t.patient_phone,
                 'status', t.status,
                 'priority', t.priority,
                 'priority_score', t.priority_score,
                 'priorityScore', t.priority_score,
                 'call_count', t.call_count,
                 'callCount', t.call_count,
                 'called_at', t.called_at,
                 'calledAt', t.called_at,
                 'served_at', t.served_at,
                 'servedAt', t.served_at,
                 'completed_at', t.completed_at,
                 'completedAt', t.completed_at,
                 'generated_at', t.generated_at,
                 'generatedAt', t.generated_at,
                 'department', row_to_json(td.*)
               )
             ELSE NULL END AS current_ticket
      FROM counters c
      LEFT JOIN departments d ON d.id = c.department_id
      LEFT JOIN tickets t ON t.id = c.current_ticket_id
      LEFT JOIN departments td ON td.id = t.department_id
      LEFT JOIN LATERAL (
        SELECT json_build_object(
          'id', u.id,
          '_id', u.id,
          'username', u.username,
          'name', u.username,
          'role', u.role
        ) AS user_obj
        FROM users u
        WHERE u.counter_id = c.id AND u.is_active = TRUE AND u.is_deleted = FALSE
        ORDER BY u.created_at DESC
        LIMIT 1
      ) op ON TRUE
      WHERE c.is_deleted = FALSE
    `;
    const params = [];

    if (filter.departmentId || filter.department) {
      const deptVal = filter.departmentId || filter.department;
      if (Array.isArray(deptVal)) {
        params.push(deptVal);
        sql += ` AND c.department_id = ANY($${params.length})`;
      } else {
        params.push(deptVal);
        sql += ` AND c.department_id = $${params.length}`;
      }
    }
    if (filter.status) {
      if (Array.isArray(filter.status)) {
        params.push(filter.status);
        sql += ` AND c.status = ANY($${params.length})`;
      } else {
        params.push(filter.status);
        sql += ` AND c.status = $${params.length}`;
      }
    }
    if (filter.enabled !== undefined) {
      params.push(Boolean(filter.enabled));
      sql += ` AND c.enabled = $${params.length}`;
    }
    // General / unassigned counters only (department_id IS NULL). Used for
    // uniqueness checks that must match idx_counters_general_number_active.
    if (filter.unassignedOnly || filter.generalOnly) {
      sql += ` AND c.department_id IS NULL`;
    }

    sql += ` ORDER BY c.counter_number ASC`;

    const { rows } = await this.pool.query(sql, params);
    return rows.map(counter => {
      const normalized = normalizeRow(counter);
      if (normalized.current_ticket) {
        normalized.currentTicket = normalizeRow(normalized.current_ticket);
      }
      if (normalized.user) {
        normalized.user = normalizeRow(normalized.user);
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
        const { rows: countRows } = await this.pool.query(
          'SELECT id FROM counters WHERE counter_number = $1 AND is_deleted = FALSE',
          [num]
        );
        if (countRows.length === 1) {
          return await this.getCounterById(countRows[0].id);
        } else if (countRows.length > 1) {
          console.warn(`⚠️ Ambiguous getCounterById lookup by number '${num}': ${countRows.length} counters exist across departments. Use counter UUID for authoritative identity.`);
          return null;
        }
      }
    }

    const sql = `
      SELECT c.*,
             row_to_json(d.*) AS department,
             (op.user_obj IS NOT NULL) AS has_operator_account,
             COALESCE(
               op.user_obj,
               CASE WHEN c.username IS NOT NULL THEN
                 json_build_object('username', c.username, 'name', c.username, 'role', 'counter')
               ELSE NULL END
             ) AS "user",
             CASE WHEN t.id IS NOT NULL THEN
               json_build_object(
                 'id', t.id,
                 '_id', t.id,
                 'ticket_number', t.ticket_number,
                 'ticketNumber', t.ticket_number,
                 'department_id', t.department_id,
                 'departmentId', t.department_id,
                 'patient_name', t.patient_name,
                 'patientName', t.patient_name,
                 'patient_phone', t.patient_phone,
                 'patientPhone', t.patient_phone,
                 'status', t.status,
                 'priority', t.priority,
                 'priority_score', t.priority_score,
                 'priorityScore', t.priority_score,
                 'call_count', t.call_count,
                 'callCount', t.call_count,
                 'called_at', t.called_at,
                 'calledAt', t.called_at,
                 'served_at', t.served_at,
                 'servedAt', t.served_at,
                 'completed_at', t.completed_at,
                 'completedAt', t.completed_at,
                 'generated_at', t.generated_at,
                 'generatedAt', t.generated_at,
                 'department', row_to_json(td.*)
               )
             ELSE NULL END AS current_ticket
      FROM counters c
      LEFT JOIN departments d ON d.id = c.department_id
      LEFT JOIN tickets t ON t.id = c.current_ticket_id
      LEFT JOIN departments td ON td.id = t.department_id
      LEFT JOIN LATERAL (
        SELECT json_build_object(
          'id', u.id,
          '_id', u.id,
          'username', u.username,
          'name', u.username,
          'role', u.role
        ) AS user_obj
        FROM users u
        WHERE u.counter_id = c.id AND u.is_active = TRUE AND u.is_deleted = FALSE
        ORDER BY u.created_at DESC
        LIMIT 1
      ) op ON TRUE
      WHERE c.id = $1 AND c.is_deleted = FALSE
    `;
    const { rows } = await this.pool.query(sql, [id]);
    if (rows.length === 0) return null;
    const normalized = normalizeRow(rows[0]);
    if (normalized.current_ticket) {
      normalized.currentTicket = normalizeRow(normalized.current_ticket);
    }
    if (normalized.user) {
      normalized.user = normalizeRow(normalized.user);
    }
    return normalized;
  }

  async getCounterByNumber(counterNumber, departmentId = null) {
    let sql = `
      SELECT c.*,
             row_to_json(d.*) AS department,
             COALESCE(
               op.user_obj,
               CASE WHEN c.username IS NOT NULL THEN
                 json_build_object('username', c.username, 'name', c.username, 'role', 'counter')
               ELSE NULL END
             ) AS "user",
             CASE WHEN t.id IS NOT NULL THEN
               json_build_object(
                 'id', t.id,
                 '_id', t.id,
                 'ticket_number', t.ticket_number,
                 'ticketNumber', t.ticket_number,
                 'department_id', t.department_id,
                 'departmentId', t.department_id,
                 'patient_name', t.patient_name,
                 'patientName', t.patient_name,
                 'patient_phone', t.patient_phone,
                 'patientPhone', t.patient_phone,
                 'status', t.status,
                 'priority', t.priority,
                 'priority_score', t.priority_score,
                 'priorityScore', t.priority_score,
                 'call_count', t.call_count,
                 'callCount', t.call_count,
                 'called_at', t.called_at,
                 'calledAt', t.called_at,
                 'served_at', t.served_at,
                 'servedAt', t.served_at,
                 'completed_at', t.completed_at,
                 'completedAt', t.completed_at,
                 'generated_at', t.generated_at,
                 'generatedAt', t.generated_at,
                 'department', row_to_json(td.*)
               )
             ELSE NULL END AS current_ticket
      FROM counters c
      LEFT JOIN departments d ON d.id = c.department_id
      LEFT JOIN tickets t ON t.id = c.current_ticket_id
      LEFT JOIN departments td ON td.id = t.department_id
      LEFT JOIN LATERAL (
        SELECT json_build_object(
          'id', u.id,
          '_id', u.id,
          'username', u.username,
          'name', u.username,
          'role', u.role
        ) AS user_obj
        FROM users u
        WHERE u.counter_id = c.id AND u.is_active = TRUE AND u.is_deleted = FALSE
        ORDER BY u.created_at DESC
        LIMIT 1
      ) op ON TRUE
      WHERE c.counter_number = $1 AND c.is_deleted = FALSE
    `;
    const params = [parseInt(counterNumber, 10)];
    if (departmentId) {
      sql += ` AND c.department_id = $2`;
      params.push(departmentId);
    } else {
      sql += ` ORDER BY c.department_id IS NULL DESC, c.created_at ASC`;
    }
    const { rows } = await this.pool.query(sql, params);
    if (rows.length === 0) return null;
    if (!departmentId && rows.length > 1) {
      console.warn(`⚠️ getCounterByNumber(${counterNumber}) matched ${rows.length} counters without department filter; returning first match. Department context is required for unambiguous lookup.`);
    }
    const normalized = normalizeRow(rows[0]);
    if (normalized.current_ticket) {
      normalized.currentTicket = normalizeRow(normalized.current_ticket);
    }
    if (normalized.user) {
      normalized.user = normalizeRow(normalized.user);
    }
    return normalized;
  }

  async getCounterByUsername(username) {
    if (!username) return null;
    const sql = `
      SELECT * FROM counters
      WHERE LOWER(username) = LOWER($1) AND is_deleted = FALSE
      LIMIT 1
    `;
    const { rows } = await this.pool.query(sql, [username.trim()]);
    return rows.length > 0 ? normalizeRow(rows[0]) : null;
  }

  /**
   * Resolve a counter by its opaque operator-login link token.
   * Does not authenticate — only identifies the counter desk for bound login.
   */
  async getCounterByOperatorLoginToken(token) {
    if (!token || typeof token !== 'string') return null;
    const cleaned = token.trim();
    if (!cleaned || cleaned.length < 16 || cleaned.length > 128) return null;
    const { rows } = await this.pool.query(
      `SELECT id FROM counters
       WHERE operator_login_token = $1 AND is_deleted = FALSE
       LIMIT 1`,
      [cleaned]
    );
    if (rows.length === 0) return null;
    return this.getCounterById(rows[0].id);
  }

  /** Generate a cryptographically random opaque operator-login link id. */
  generateOperatorLoginToken() {
    return crypto.randomBytes(24).toString('base64url');
  }

  /**
   * Rotate the opaque operator-login link for a counter.
   * Preserves counter UUID, queue state, credentials, and patient-screen identity.
   */
  async resetOperatorLoginToken(counterId) {
    if (!counterId) return null;
    const newToken = this.generateOperatorLoginToken();
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const { rows } = await client.query(
        `UPDATE counters
         SET operator_login_token = $1, updated_at = NOW()
         WHERE id = $2 AND is_deleted = FALSE
         RETURNING *`,
        [newToken, counterId]
      );
      if (rows.length === 0) {
        await client.query('ROLLBACK');
        return null;
      }
      await this._recordOutbox(client, 'counter', rows[0].id, 'UPDATE', rows[0]);
      await client.query('COMMIT');
      return this.getCounterById(rows[0].id);
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * Find a non-deleted counter that already holds this number in the same
   * uniqueness scope (department_id, or general/null). Disabled/paused still count.
   */
  async findActiveCounterByNumber(counterNumber, departmentId = null, excludeId = null) {
    const num = parseInt(counterNumber, 10);
    if (!num || Number.isNaN(num)) return null;
    const params = [num];
    let sql = `
      SELECT id, counter_number, name, department_id, enabled, status, is_deleted, settings
      FROM counters
      WHERE counter_number = $1 AND is_deleted = FALSE
    `;
    if (departmentId) {
      params.push(departmentId);
      sql += ` AND department_id = $${params.length}`;
    } else {
      sql += ` AND department_id IS NULL`;
    }
    if (excludeId) {
      params.push(excludeId);
      sql += ` AND id <> $${params.length}`;
    }
    sql += ` LIMIT 1`;
    const { rows } = await this.pool.query(sql, params);
    return rows.length > 0 ? normalizeRow(rows[0]) : null;
  }

  /**
   * Username occupancy check. Soft-deleted users still occupy users.username
   * (table-level UNIQUE), so includeDeleted defaults to true for allocation.
   */
  // Retire only accounts linked to deleted devices. Never reuse a live account,
  // revive its credentials, or remove ticket/activity history.
  async _retireDeletedDeviceUsername(client, username) {
    for (const [table, entity] of [['counters','counter'],['dispensers','dispenser']]) {
      const retired = await client.query(`UPDATE ${table} SET username='del_' || REPLACE(id::text,'-',''), updated_at=NOW()
        WHERE LOWER(username)=LOWER($1) AND is_deleted=TRUE RETURNING *`, [String(username).trim()]);
      for (const row of retired.rows) await this._recordOutbox(client, entity, row.id, 'UPDATE', row);
    }
    const { rows } = await client.query(`SELECT u.* FROM users u
      WHERE LOWER(u.username) = LOWER($1) AND (
        (u.role = 'counter' AND EXISTS (SELECT 1 FROM counters c WHERE c.id=u.counter_id AND c.is_deleted=TRUE)) OR
        (u.role = 'dispenser' AND EXISTS (SELECT 1 FROM dispensers d WHERE d.id=u.dispenser_id AND d.is_deleted=TRUE))
      ) FOR UPDATE OF u`, [String(username).trim()]);
    for (const user of rows) {
      const retiredName = 'del_' + String(user.id).replace(/-/g, '');
      const permissions = { ...(user.permissions || {}), retired_username: (user.permissions || {}).retired_username || user.username,
        token_version: Number((user.permissions || {}).token_version || 1) + 1,
        token_valid_after: Math.floor(Date.now()/1000) };
      const result = await client.query(`UPDATE users SET username=$2, is_active=FALSE, is_deleted=TRUE,
        permissions=$3::jsonb, updated_at=NOW() WHERE id=$1 RETURNING *`, [user.id, retiredName, JSON.stringify(permissions)]);
      await client.query("UPDATE user_refresh_tokens SET revoked_at=NOW(), revocation_reason='device_deleted' WHERE user_id=$1 AND revoked_at IS NULL", [user.id]);
      if (result.rows[0]) await this._recordOutbox(client, 'user', user.id, 'UPDATE', result.rows[0]);
    }
  }

  async isUsernameTaken(username, { excludeUserId = null, includeDeleted = true } = {}) {
    if (!username) return false;
    const params = [String(username).trim()];
    let sql = `SELECT u.id FROM users u WHERE LOWER(u.username) = LOWER($1)`;
    if (!includeDeleted) {
      sql += ` AND is_deleted = FALSE`;
    }
    if (excludeUserId) {
      params.push(excludeUserId);
      sql += ` AND id <> $${params.length}`;
    }
    sql += ` AND NOT (
      (u.role = 'counter' AND EXISTS (SELECT 1 FROM counters c WHERE c.id=u.counter_id AND c.is_deleted=TRUE)) OR
      (u.role = 'dispenser' AND EXISTS (SELECT 1 FROM dispensers d WHERE d.id=u.dispenser_id AND d.is_deleted=TRUE))
    ) LIMIT 1`;
    const { rows } = await this.pool.query(sql, params);
    return rows.length > 0;
  }

  _mapCounterUniqueViolation(err) {
    const constraint = String(err.constraint || err.message || '');
    const detail = String(err.detail || '');
    const isCounterNumber =
      constraint.includes('idx_counters_dept_number_active') ||
      constraint.includes('idx_counters_general_number_active') ||
      (detail.includes('counter_number') && !detail.includes('username'));
    if (isCounterNumber) {
      const conflict = new Error('Counter number already exists in this department or scope.');
      conflict.code = 'COUNTER_NUMBER_CONFLICT';
      conflict.status = 409;
      conflict.field = 'counterNumber';
      conflict.cause = err;
      return conflict;
    }
    if (constraint.includes('users_username_key') || detail.includes('username')) {
      const conflict = new Error('Username already exists.');
      conflict.code = 'COUNTER_USERNAME_CONFLICT';
      conflict.status = 409;
      conflict.field = 'username';
      conflict.cause = err;
      return conflict;
    }
    return null;
  }

  async createCounter(counterData) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const counterNumber = parseInt(counterData.counterNumber || counterData.counter_number, 10);
      const name = counterData.name ? counterData.name.trim() : `Counter ${counterNumber}`;
      const departmentId = counterData.departmentId || counterData.department_id || null;
      const type = counterData.type || 'department';
      const status = counterData.status || 'available';
      const enabled = counterData.enabled !== undefined ? Boolean(counterData.enabled) : true;
      const username = counterData.username ? counterData.username.trim() : null;
      const rawPassword = counterData.password || null;
      const encryptedPassword = rawPassword
        ? (credentialVault.isEncrypted(rawPassword) ? rawPassword : credentialVault.encrypt(rawPassword))
        : null;
      const operatorLoginToken = counterData.operatorLoginToken || counterData.operator_login_token || this.generateOperatorLoginToken();

      const { rows } = await client.query(
        `INSERT INTO counters (counter_number, name, department_id, type, status, enabled, username, password, operator_login_token)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         RETURNING *`,
        [counterNumber, name, departmentId, type, status, enabled, username, encryptedPassword, operatorLoginToken]
      );
      const created = rows[0];
      await this._recordOutbox(client, 'counter', created.id, 'INSERT', created);
      await client.query('COMMIT');
      return await this.getCounterById(created.id);
    } catch (err) {
      await client.query('ROLLBACK');
      const mapped = err.code === '23505' ? this._mapCounterUniqueViolation(err) : null;
      throw mapped || err;
    } finally {
      client.release();
    }
  }

  /**
   * Atomically create a counter desk + operator user with a fresh UUID and
   * operator-login token on one connection/transaction.
   * Concurrent number collisions surface as 409. Optional clientRequestId
   * makes lost-response retries return the original registration.
   */
  async registerCounter(counterData, options = {}) {
    const client = await this.pool.connect();
    const clientRequestId = options.clientRequestId || counterData.clientRequestId || null;
    const injectFailure = options.injectFailure || null;
    try {
      await client.query('BEGIN');

      // Serialize retries/double-submits for the same clientRequestId so the
      // second waiter replays the committed row instead of racing to 409.
      if (clientRequestId) {
        await client.query(
          `SELECT pg_advisory_xact_lock(hashtext('counter_reg_' || $1::text))`,
          [String(clientRequestId)]
        );
        const { rows: replayRows } = await client.query(
          `SELECT id FROM counters
           WHERE is_deleted = FALSE
             AND settings->>'clientRequestId' = $1
           ORDER BY created_at ASC
           LIMIT 1`,
          [String(clientRequestId)]
        );
        if (replayRows[0]) {
          await client.query('COMMIT');
          const existing = await this.getCounterById(replayRows[0].id);
          return {
            counter: existing,
            user: null,
            replayed: true,
            operatorLoginToken: existing?.operatorLoginToken || existing?.operator_login_token || null
          };
        }
      }

      const counterNumber = parseInt(counterData.counterNumber || counterData.counter_number, 10);
      const name = counterData.name ? counterData.name.trim() : `Counter ${counterNumber}`;
      const departmentId = counterData.departmentId || counterData.department_id || null;
      const type = counterData.type || 'department';
      const status = counterData.status || 'active';
      const enabled = counterData.enabled !== undefined ? Boolean(counterData.enabled) : true;
      const username = counterData.username ? String(counterData.username).trim() : null;
      const rawPassword = counterData.rawPassword || counterData.password || null;
      let passwordHash = counterData.passwordHash || null;
      if (!passwordHash && rawPassword) {
        passwordHash = credentialVault.isBcryptHash(rawPassword)
          ? rawPassword
          : await bcrypt.hash(rawPassword, 12);
      }
      const encryptedPassword = counterData.encryptedPassword
        || (rawPassword && !credentialVault.isBcryptHash(rawPassword) ? credentialVault.encrypt(rawPassword) : null);
      const operatorLoginToken = counterData.operatorLoginToken || counterData.operator_login_token || this.generateOperatorLoginToken();
      const baseSettings = (counterData.settings && typeof counterData.settings === 'object')
        ? { ...counterData.settings }
        : { autoCall: true, soundEnabled: true };
      if (clientRequestId) {
        baseSettings.clientRequestId = String(clientRequestId);
      }
      const permissions = (counterData.permissions && typeof counterData.permissions === 'object')
        ? {
            ...counterData.permissions,
            token_version: 1,
            token_valid_after: Math.floor(Date.now() / 1000)
          }
        : {
            canCallTokens: true,
            canGenerateTickets: false,
            canManageCounters: false,
            canViewReports: false,
            token_version: 1,
            token_valid_after: Math.floor(Date.now() / 1000)
          };

      if (!username || !passwordHash) {
        const err = new Error('Username and password are required to register a counter');
        err.status = 400;
        throw err;
      }

      await this._retireDeletedDeviceUsername(client, username);
      // Username hard-UNIQUE includes soft-deleted rows — check before any insert
      const { rows: userClash } = await client.query(
        `SELECT id, is_deleted FROM users WHERE LOWER(username) = LOWER($1) LIMIT 1`,
        [username]
      );
      if (userClash[0]) {
        const conflict = new Error(`Username '${username}' already exists. Please choose a different username.`);
        conflict.code = 'COUNTER_USERNAME_CONFLICT';
        conflict.status = 409;
        conflict.field = 'username';
        throw conflict;
      }

      // Pre-check mirrors partial unique indexes (disabled/paused still reserve)
      const conflictSql = departmentId
        ? `SELECT id FROM counters WHERE counter_number = $1 AND department_id = $2 AND is_deleted = FALSE LIMIT 1 FOR SHARE`
        : `SELECT id FROM counters WHERE counter_number = $1 AND department_id IS NULL AND is_deleted = FALSE LIMIT 1 FOR SHARE`;
      const conflictParams = departmentId ? [counterNumber, departmentId] : [counterNumber];
      const { rows: conflictRows } = await client.query(conflictSql, conflictParams);
      if (conflictRows.length > 0) {
        const conflict = new Error('Counter number already exists in this department or scope.');
        conflict.code = 'COUNTER_NUMBER_CONFLICT';
        conflict.status = 409;
        conflict.field = 'counterNumber';
        throw conflict;
      }

      const { rows } = await client.query(
        `INSERT INTO counters (counter_number, name, department_id, type, status, enabled, username, password, operator_login_token, settings)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb)
         RETURNING *`,
        [counterNumber, name, departmentId, type, status, enabled, username, encryptedPassword, operatorLoginToken, JSON.stringify(baseSettings)]
      );
      const created = rows[0];

      const { rows: userRows } = await client.query(
        `INSERT INTO users (username, password, encrypted_password, role, counter_id, department_id, permissions, is_active, is_deleted, login_attempts)
         VALUES ($1, $2, $3, 'counter', $4, $5, $6, TRUE, FALSE, 0)
         RETURNING id, username, role, counter_id, is_active`,
        [username, passwordHash, encryptedPassword, created.id, departmentId, JSON.stringify(permissions)]
      );

      if (injectFailure === 'after-insert') {
        const err = new Error('Injected registration failure for rollback verification');
        err.code = 'INJECTED_FAILURE';
        err.status = 500;
        throw err;
      }

      await this._recordOutbox(client, 'counter', created.id, 'INSERT', created);
      await this._recordOutbox(client, 'user', userRows[0].id, 'INSERT', userRows[0]);
      await client.query('COMMIT');

      const counter = await this.getCounterById(created.id);
      return {
        counter,
        user: normalizeRow(userRows[0]),
        replayed: false,
        operatorLoginToken
      };
    } catch (err) {
      await client.query('ROLLBACK');
      if (err.code === 'COUNTER_NUMBER_CONFLICT' || err.code === 'COUNTER_USERNAME_CONFLICT' || err.code === 'INJECTED_FAILURE') {
        throw err;
      }
      const mapped = err.code === '23505' ? this._mapCounterUniqueViolation(err) : null;
      throw mapped || err;
    } finally {
      client.release();
    }
  }

  /**
   * Atomically repair an orphan counter by creating and assigning a fresh operator account.
   * Checks both active and soft-deleted usernames to prevent 23505 collision.
   * Counter UUID, queue, history, operator-login token, and patient-screen links remain preserved.
   */
  async repairCounterOperator(counterId, { username, passwordHash, rawPassword, encryptedPassword, permissions = {} } = {}, options = {}) {
    const client = await this.pool.connect();
    const injectFailure = options.injectFailure || null;
    try {
      await client.query('BEGIN');

      // 1. Row-lock target counter
      const { rows: counterRows } = await client.query(
        'SELECT * FROM counters WHERE id = $1 AND is_deleted = FALSE FOR UPDATE',
        [counterId]
      );
      if (counterRows.length === 0) {
        const err = new Error('Counter not found');
        err.status = 404;
        throw err;
      }
      const counter = counterRows[0];

      // 2. Verify no active user is currently assigned to this counter
      const { rows: existingOperators } = await client.query(
        'SELECT id, username FROM users WHERE counter_id = $1 AND is_active = TRUE AND is_deleted = FALSE FOR SHARE',
        [counterId]
      );
      if (existingOperators.length > 0) {
        const err = new Error(`Counter already has an active operator account assigned ('${existingOperators[0].username}').`);
        err.code = 'COUNTER_HAS_OPERATOR';
        err.status = 409;
        throw err;
      }

      // 3. Check username uniqueness across active and soft-deleted accounts
      const cleanUsername = String(username || '').trim();
      if (!cleanUsername) {
        const err = new Error('Operator username is required for repair.');
        err.code = 'USERNAME_REQUIRED';
        err.status = 400;
        throw err;
      }

      await this._retireDeletedDeviceUsername(client, cleanUsername);
      const { rows: usernameClash } = await client.query(
        'SELECT id, is_deleted FROM users WHERE LOWER(username) = LOWER($1) LIMIT 1',
        [cleanUsername]
      );
      if (usernameClash.length > 0) {
        const conflict = new Error(`Username '${cleanUsername}' already exists. Please choose a different username.`);
        conflict.code = 'COUNTER_USERNAME_CONFLICT';
        conflict.status = 409;
        conflict.field = 'username';
        throw conflict;
      }

      // 4. Insert new user
      const encPassword = encryptedPassword || (rawPassword ? credentialVault.encrypt(rawPassword) : null);
      const rawPerms = (permissions && typeof permissions === 'object') ? { ...permissions } : {};
      delete rawPerms.token_version;
      delete rawPerms.tokenVersion;
      delete rawPerms.token_valid_after;
      const userPerms = {
        ...rawPerms,
        token_version: 1,
        token_valid_after: Math.floor(Date.now() / 1000)
      };

      const { rows: userRows } = await client.query(
        `INSERT INTO users (username, password, encrypted_password, role, counter_id, department_id, permissions, is_active, is_deleted, login_attempts)
         VALUES ($1, $2, $3, 'counter', $4, $5, $6, $7, FALSE, 0)
         RETURNING id, username, role, counter_id, department_id, permissions, is_active, is_deleted, created_at, updated_at`,
        [
          cleanUsername,
          passwordHash,
          encPassword,
          counter.id,
          counter.department_id,
          JSON.stringify(userPerms),
          counter.enabled !== false
        ]
      );
      const createdUser = userRows[0];

      // 5. Update counter record username to reflect the new operator account
      const { rows: updatedCounterRows } = await client.query(
        `UPDATE counters SET username = $1, password = COALESCE($2, password), updated_at = NOW() WHERE id = $3 RETURNING *`,
        [cleanUsername, encPassword, counter.id]
      );
      const updatedCounter = updatedCounterRows[0];

      if (injectFailure === 'after-insert') {
        const err = new Error('Injected repair failure for rollback verification');
        err.code = 'INJECTED_FAILURE';
        err.status = 500;
        throw err;
      }

      // 6. Record outbox
      await this._recordOutbox(client, 'user', createdUser.id, 'INSERT', createdUser);
      await this._recordOutbox(client, 'counter', updatedCounter.id, 'UPDATE', updatedCounter);

      await client.query('COMMIT');

      const normalizedUser = normalizeRow(createdUser);
      delete normalizedUser.password;
      this.setCachedUser(normalizedUser);

      return {
        user: normalizedUser,
        counter: normalizeRow(updatedCounter)
      };
    } catch (err) {
      await client.query('ROLLBACK');
      if (err.code === 'COUNTER_HAS_OPERATOR' || err.code === 'COUNTER_USERNAME_CONFLICT' || err.code === 'USERNAME_REQUIRED' || err.code === 'INJECTED_FAILURE') {
        throw err;
      }
      const mapped = err.code === '23505' ? this._mapCounterUniqueViolation(err) : null;
      throw mapped || err;
    } finally {
      client.release();
    }
  }

  /**
   * Atomically resets an assigned operator account password and revokes all active refresh tokens
   * within a single database transaction.
   */
  async resetOperatorPassword(counterId, operatorUserId, { passwordHash, rawPassword, encryptedPassword, isActive = true } = {}, options = {}) {
    const client = await this.pool.connect();
    const injectFailure = options.injectFailure || null;
    try {
      await client.query('BEGIN');

      // 1. Lock and verify operator user
      const { rows: userRows } = await client.query(
        'SELECT id, username, counter_id, permissions FROM users WHERE id = $1 AND is_deleted = FALSE FOR UPDATE',
        [operatorUserId]
      );
      if (userRows.length === 0) {
        const err = new Error('Assigned operator account not found or is deleted');
        err.status = 404;
        throw err;
      }
      const user = userRows[0];
      if (String(user.counter_id) !== String(counterId)) {
        const err = new Error('Assigned operator account does not belong to this counter');
        err.code = 'OPERATOR_ACCOUNT_MISMATCH';
        err.status = 409;
        throw err;
      }

      // 2. Invalidate JWT tokens via token_version increment in permissions
      const existingPerms = (user.permissions && typeof user.permissions === 'object') ? { ...user.permissions } : {};
      const nextTokenVersion = (parseInt(existingPerms.token_version || existingPerms.tokenVersion || 0, 10) || 1) + 1;
      const nextTokenValidAfter = Math.floor(Date.now() / 1000);
      const updatedPerms = {
        ...existingPerms,
        token_version: nextTokenVersion,
        tokenVersion: nextTokenVersion,
        token_valid_after: nextTokenValidAfter
      };

      // 3. Update password, status, permissions, and encrypted secret
      const encPassword = encryptedPassword || (rawPassword ? credentialVault.encrypt(rawPassword) : null);
      const { rows: updatedUsers } = await client.query(
        `UPDATE users
         SET password = $1, encrypted_password = COALESCE($2, encrypted_password), is_active = $3, permissions = $4, login_attempts = 0, lock_until = NULL, updated_at = NOW()
         WHERE id = $5
         RETURNING id, username, role, counter_id, department_id, permissions, is_active, is_deleted, updated_at`,
        [passwordHash, encPassword, Boolean(isActive), JSON.stringify(updatedPerms), user.id]
      );
      const updatedUser = updatedUsers[0];

      if (encPassword) {
        await client.query(
          `UPDATE counters SET password = $1, updated_at = NOW() WHERE id = $2`,
          [encPassword, counterId]
        );
      }

      // 4. Revoke all active refresh tokens for this user in the SAME transaction
      await client.query(
        'UPDATE user_refresh_tokens SET revoked_at = NOW() WHERE user_id = $1 AND revoked_at IS NULL',
        [user.id]
      );

      if (injectFailure === 'after-token-revoke') {
        const err = new Error('Injected failure for resetOperatorPassword rollback verification');
        err.code = 'INJECTED_FAILURE';
        err.status = 500;
        throw err;
      }

      // 5. Record outbox event within the SAME transaction
      await this._recordOutbox(client, 'user', updatedUser.id, 'UPDATE', updatedUser);

      await client.query('COMMIT');

      const normalized = normalizeRow(updatedUser);
      delete normalized.password;
      this.setCachedUser(normalized);

      return {
        user: normalized,
        sessionsRevoked: true
      };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * Secure envelope retrieval for administrator reveal verification only.
   * Returns encrypted envelope and status flags. Never returns plaintext secrets.
   */
  async getCounterSecret(counterId) {
    if (!counterId) return null;
    const { rows } = await this.pool.query(
      `SELECT c.id, c.counter_number, c.password AS counter_password,
              u.id AS user_id, u.username, u.password AS user_password_hash, u.encrypted_password
       FROM counters c
       LEFT JOIN users u ON u.counter_id = c.id AND u.is_deleted = FALSE
       WHERE c.id = $1
       ORDER BY u.created_at ASC
       LIMIT 1`,
      [counterId]
    );
    if (rows.length === 0) return null;
    const row = rows[0];
    const validCounterSecret = (row.counter_password && credentialVault.isEncrypted(row.counter_password)) ? row.counter_password : null;
    const validUserSecret = (row.encrypted_password && credentialVault.isEncrypted(row.encrypted_password)) ? row.encrypted_password : null;
    const encryptedSecret = validUserSecret || validCounterSecret || null;
    const hasHashOnly = Boolean(!encryptedSecret && (row.user_password_hash || row.counter_password));
    return {
      counterId: row.id,
      counterNumber: row.counter_number,
      userId: row.user_id,
      username: row.username,
      hasHashOnly,
      encryptedSecret,
      canReveal: Boolean(encryptedSecret && credentialVault.isEncrypted(encryptedSecret))
    };
  }

  async getDispenserSecret(dispenserId) {
    if (!dispenserId) return null;
    const isUUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(dispenserId));
    const whereClause = isUUID ? 'd.id = $1' : 'UPPER(d.dispenser_id) = UPPER($1)';
    const { rows } = await this.pool.query(
      `SELECT d.id, d.dispenser_id, d.password AS dispenser_password,
              u.id AS user_id, u.username, u.password AS user_password_hash, u.encrypted_password
       FROM dispensers d
       LEFT JOIN users u ON u.dispenser_id = d.id AND u.is_deleted = FALSE
       WHERE ${whereClause}
       ORDER BY u.created_at ASC
       LIMIT 1`,
      [dispenserId]
    );
    if (rows.length === 0) return null;
    const row = rows[0];
    const validDispenserSecret = (row.dispenser_password && credentialVault.isEncrypted(row.dispenser_password)) ? row.dispenser_password : null;
    const validUserSecret = (row.encrypted_password && credentialVault.isEncrypted(row.encrypted_password)) ? row.encrypted_password : null;
    const encryptedSecret = validUserSecret || validDispenserSecret || null;
    const hasHashOnly = Boolean(!encryptedSecret && (row.user_password_hash || row.dispenser_password));
    return {
      id: row.id,
      dispenserId: row.dispenser_id,
      userId: row.user_id,
      username: row.username,
      hasHashOnly,
      encryptedSecret,
      canReveal: Boolean(encryptedSecret && credentialVault.isEncrypted(encryptedSecret))
    };
  }

  async getUserSecret(userId) {
    if (!userId) return null;
    const { rows } = await this.pool.query(
      `SELECT id, username, role, password AS user_password_hash, encrypted_password, counter_id, dispenser_id
       FROM users
       WHERE id = $1 AND is_deleted = FALSE
       LIMIT 1`,
      [userId]
    );
    if (rows.length === 0) return null;
    const row = rows[0];
    const encryptedSecret = row.encrypted_password || null;
    const hasHashOnly = Boolean(!encryptedSecret && row.user_password_hash);
    return {
      userId: row.id,
      username: row.username,
      role: row.role,
      counterId: row.counter_id,
      dispenserId: row.dispenser_id,
      hasHashOnly,
      encryptedSecret,
      canReveal: Boolean(encryptedSecret && credentialVault.isEncrypted(encryptedSecret))
    };
  }

  async updateCounter(id, updates) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');

      // Lock counter row for update and inspect active and held ticket dependencies
      const { rows: currentRows } = await client.query(
        `SELECT c.*,
                (SELECT COUNT(*) FROM tickets t
                 WHERE t.status = 'hold'
                   AND (
                     t.assigned_counter_id = c.id
                     OR (
                       SELECT a.counter_id FROM activities a
                       WHERE a.ticket_id = t.id AND a.action = 'TICKET_HELD'
                       ORDER BY a.created_at DESC LIMIT 1
                     ) = c.id
                   )
                ) AS hold_count
         FROM counters c WHERE c.id = $1 FOR UPDATE`,
        [id]
      );
      if (currentRows.length === 0) {
        await client.query('ROLLBACK');
        return null;
      }
      const currentCounter = currentRows[0];
      const hasServingTicket = Boolean(currentCounter.current_ticket_id);
      const holdCount = parseInt(currentCounter.hold_count || 0, 10);

      // Operational Guard 1: Prevent changing department while serving or holding tickets
      if (updates.departmentId !== undefined || updates.department_id !== undefined) {
        const newDeptId = updates.departmentId || updates.department_id || null;
        if (newDeptId !== currentCounter.department_id) {
          if (hasServingTicket) {
            throw new Error('Cannot change department while counter has an active serving ticket. Please complete, transfer, or release the active ticket first.');
          }
          if (holdCount > 0) {
            throw new Error(`Cannot change department while counter has ${holdCount} held ticket(s). Please resume, complete, or transfer held tickets first.`);
          }
        }
      }

      // Operational Guard 2: Prevent disabling counter while serving or holding tickets
      const disabling = (updates.enabled === false) || (updates.status === 'disabled');
      if (disabling) {
        if (hasServingTicket) {
          throw new Error('Cannot disable counter while it is currently serving an applicant. Please complete or transfer the active ticket first.');
        }
        if (holdCount > 0) {
          throw new Error(`Cannot disable counter with ${holdCount} held ticket(s). Please resume, complete, or transfer held tickets before disabling.`);
        }
      }

      const fields = [];
      const values = [];

      if (updates.counterNumber !== undefined || updates.counter_number !== undefined) {
        values.push(parseInt(updates.counterNumber || updates.counter_number, 10));
        fields.push(`counter_number = $${values.length}`);
      }
      if (updates.name !== undefined) {
        values.push(updates.name ? updates.name.trim() : null);
        fields.push(`name = $${values.length}`);
      }
      if (updates.departmentId !== undefined || updates.department_id !== undefined) {
        values.push(updates.departmentId || updates.department_id || null);
        fields.push(`department_id = $${values.length}`);
      }
      if (updates.type !== undefined) {
        values.push(updates.type);
        fields.push(`type = $${values.length}`);
      }
      if (updates.status !== undefined) {
        values.push(updates.status);
        fields.push(`status = $${values.length}`);
      }
      if (updates.enabled !== undefined) {
        values.push(Boolean(updates.enabled));
        fields.push(`enabled = $${values.length}`);
      }
      if (updates.username !== undefined) {
        values.push(updates.username ? updates.username.trim() : null);
        fields.push(`username = $${values.length}`);
      }
      // Login secrets live on the user account. Operational counter updates
      // (details, status, link token) must not overwrite this column.
      if (updates.password !== undefined && updates.allowPasswordChange === true) {
        values.push(updates.password);
        fields.push(`password = $${values.length}`);
      }
      if (updates.operatorLoginToken !== undefined || updates.operator_login_token !== undefined) {
        values.push(updates.operatorLoginToken || updates.operator_login_token || null);
        fields.push(`operator_login_token = $${values.length}`);
      }
      if (updates.currentTicketId !== undefined || updates.current_ticket_id !== undefined) {
        values.push(updates.currentTicketId || updates.current_ticket_id || null);
        fields.push(`current_ticket_id = $${values.length}`);
      }
      if (updates.ticketsServedToday !== undefined || updates.tickets_served_today !== undefined) {
        values.push(parseInt(updates.ticketsServedToday || updates.tickets_served_today, 10));
        fields.push(`tickets_served_today = $${values.length}`);
      }
      if (updates.lastActivity !== undefined || updates.last_activity !== undefined) {
        values.push(updates.lastActivity || updates.last_activity);
        fields.push(`last_activity = $${values.length}`);
      }
      if (updates.settings !== undefined) {
        values.push(JSON.stringify(updates.settings));
        fields.push(`settings = $${values.length}::jsonb`);
      }
      if (updates.waitingScreenSettings !== undefined) {
        values.push(JSON.stringify(updates.waitingScreenSettings));
        fields.push(`waiting_screen_settings = $${values.length}::jsonb`);
      }

      if (fields.length === 0) {
        await client.query('ROLLBACK');
        return await this.getCounterById(id);
      }

      fields.push(`updated_at = NOW()`);
      values.push(id);

      const sql = `
        UPDATE counters
        SET ${fields.join(', ')}
        WHERE id = $${values.length}
        RETURNING *
      `;
      const { rows } = await client.query(sql, values);
      const updated = rows[0];

      if (updated) {
        await this._recordOutbox(client, 'counter', updated.id, 'UPDATE', updated);
      }
      await client.query('COMMIT');
      return updated ? await this.getCounterById(updated.id) : null;
    } catch (err) {
      await client.query('ROLLBACK');
      const mapped = err.code === '23505' ? this._mapCounterUniqueViolation(err) : null;
      throw mapped || err;
    } finally {
      client.release();
    }
  }

  async deleteCounter(id) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const { rows: currentRows } = await client.query(
        `SELECT c.*,
                (SELECT COUNT(*) FROM tickets t
                 WHERE t.status = 'hold'
                   AND (
                     t.assigned_counter_id = c.id
                     OR (
                       SELECT a.counter_id FROM activities a
                       WHERE a.ticket_id = t.id AND a.action = 'TICKET_HELD'
                       ORDER BY a.created_at DESC LIMIT 1
                     ) = c.id
                   )
                ) AS hold_count
         FROM counters c WHERE c.id = $1 FOR UPDATE`,
        [id]
      );
      if (currentRows.length === 0) {
        await client.query('ROLLBACK');
        return false;
      }
      const currentCounter = currentRows[0];
      if (currentCounter.current_ticket_id) {
        throw new Error('Cannot delete counter with active ticket');
      }
      const holdCount = parseInt(currentCounter.hold_count || 0, 10);
      if (holdCount > 0) {
        throw new Error(`Cannot delete counter with ${holdCount} held ticket(s). Resume, complete, or transfer held tickets before deleting.`);
      }

      // Soft-delete: free the number for reuse via partial unique indexes, and
      // invalidate the opaque operator-login link so it cannot bind a new desk.
      // Historical tickets/activities keep their FK to this counter UUID.
      const { rows } = await client.query(
        `UPDATE counters
         SET is_deleted = TRUE,
             enabled = FALSE,
             operator_login_token = NULL,
             current_ticket_id = NULL,
             updated_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [id]
      );
      if (rows.length > 0) {
        await this._recordOutbox(client, 'counter', id, 'UPDATE', rows[0]);
      }
      const { rows: deviceUsers } = await client.query("SELECT username FROM users WHERE counter_id=$1", [id]);
      for (const deviceUser of deviceUsers) await this._retireDeletedDeviceUsername(client, deviceUser.username);
      await client.query('COMMIT');
      return true;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  // ==========================================
  // ATOMIC RPC QUEUE OPERATIONS
  // ==========================================

  async callNextTicket(counterId, departmentId = null, actorName = 'system', requestId = null, cooldownDurationMs = 8000, options = {}) {
    const client = await this.pool.connect();
    let ticket = null;
    let counterRecord = null;
    let isIdempotentRecovery = false;
    let callCooldownUntil = null;
    try {
      await client.query('BEGIN');
      
      // Concurrency lock: lock counter row exclusively for the duration of this transaction
      const { rows: counterLockRows } = await client.query(
        'SELECT * FROM counters WHERE id = $1 FOR UPDATE',
        [counterId]
      );
      const lockedCounter = counterLockRows[0];
      if (!lockedCounter || lockedCounter.is_deleted) {
        throw new Error('Counter not found');
      }

      // Check if this exact requestId has already committed on this counter
      if (requestId && lockedCounter.settings?.lastCallRequestId === requestId && lockedCounter.current_ticket_id) {
        const { rows: curTicketRows } = await client.query(
          'SELECT * FROM tickets WHERE id = $1',
          [lockedCounter.current_ticket_id]
        );
        ticket = curTicketRows[0] || null;
        counterRecord = lockedCounter;
        isIdempotentRecovery = true;
        callCooldownUntil = lockedCounter.settings?.callCooldownUntil || null;
        await client.query('COMMIT');
      } else {
        // Optional test hook: simulate delayed DB processing during isolated testing
        const delayMs = Number(options?.simulateDbDelayMs || (options?.req?.headers && options.req.headers['x-test-db-delay-ms'])) || 0;
        if (delayMs > 0 && process.env.NODE_ENV !== 'production') {
          await new Promise(resolve => setTimeout(resolve, delayMs));
        }

        const { rows } = await client.query(
          'SELECT * FROM fn_call_next_ticket($1, $2, $3)',
          [counterId, departmentId, actorName]
        );
        ticket = (rows[0] && rows[0].id) ? rows[0] : null;

        if (ticket) {
          const cooldownDuration = (typeof cooldownDurationMs === 'number' && cooldownDurationMs > 0) ? cooldownDurationMs : 8000;
          callCooldownUntil = Date.now() + cooldownDuration;
          const mergedSettings = {
            ...(lockedCounter.settings || {}),
            callCooldownUntil,
            lastCallRequestId: requestId || lockedCounter.settings?.lastCallRequestId || null
          };
          const { rows: cUpdated } = await client.query(
            'UPDATE counters SET settings = $1 WHERE id = $2 RETURNING *',
            [JSON.stringify(mergedSettings), counterId]
          );
          counterRecord = cUpdated[0];
        } else {
          const { rows: cRows } = await client.query('SELECT * FROM counters WHERE id = $1', [counterId]);
          counterRecord = cRows[0];
        }

        if (counterRecord) {
          if (!ticket && !counterRecord.current_ticket_id && (counterRecord.status === 'busy' || counterRecord.status === 'serving')) {
            await client.query("UPDATE counters SET status = 'active' WHERE id = $1", [counterId]);
            counterRecord.status = 'active';
          }
          await this._recordOutbox(client, 'counter', counterId, 'UPDATE', counterRecord);
        }
        if (ticket) {
          await this._recordOutbox(client, 'ticket', ticket.id, 'UPDATE', ticket);
        }
        await client.query('COMMIT');
      }
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }

    if (!ticket) {
      const populatedCounter = await this.getCounterById(counterId);
      const normalizedCounter = populatedCounter || (counterRecord ? normalizeRow(counterRecord) : null);
      return {
        ticket: null,
        counter: normalizedCounter,
        waitingCount: 0,
        callCooldownUntil: null
      };
    }
    const targetDeptId = ticket.department_id || departmentId;
    const [populatedTicket, populatedCounter, waitingCount] = await Promise.all([
      this.getTicketById(ticket.id),
      this.getCounterById(counterId),
      targetDeptId ? this.getWaitingCount(targetDeptId) : Promise.resolve(0)
    ]);
    const normalizedTicket = populatedTicket || normalizeRow(ticket);
    const normalizedCounter = populatedCounter || (counterRecord ? normalizeRow(counterRecord) : null);
    return {
      ticket: normalizedTicket,
      counter: normalizedCounter,
      waitingCount: waitingCount ?? 0,
      idempotent: isIdempotentRecovery,
      callCooldownUntil,
      ...normalizedTicket
    };
  }

  async serveTicket(counterId, actorName = 'system') {
    const client = await this.pool.connect();
    let ticket = null;
    let counterRecord = null;
    try {
      await client.query('BEGIN');
      const { rows } = await client.query(
        'SELECT * FROM fn_serve_ticket($1, $2)',
        [counterId, actorName]
      );
      ticket = rows[0] || null;
      if (ticket) {
        await this._recordOutbox(client, 'ticket', ticket.id, 'UPDATE', ticket);
        const { rows: counterRows } = await client.query('SELECT * FROM counters WHERE id = $1', [counterId]);
        if (counterRows[0]) {
          counterRecord = counterRows[0];
          await this._recordOutbox(client, 'counter', counterId, 'UPDATE', counterRecord);
        }
      }
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }

    if (!ticket) return null;
    const targetDeptId = ticket.department_id;
    const [populatedTicket, populatedCounter, waitingCount] = await Promise.all([
      this.getTicketById(ticket.id),
      this.getCounterById(counterId),
      targetDeptId ? this.getWaitingCount(targetDeptId) : Promise.resolve(0)
    ]);
    const normalizedTicket = populatedTicket || normalizeRow(ticket);
    const normalizedCounter = populatedCounter || (counterRecord ? normalizeRow(counterRecord) : null);
    return {
      ticket: normalizedTicket,
      counter: normalizedCounter,
      waitingCount: waitingCount ?? 0,
      ...normalizedTicket
    };
  }

  async completeTicket(counterId, actorName = 'system') {
    const client = await this.pool.connect();
    let ticket = null;
    let counterRecord = null;
    try {
      await client.query('BEGIN');
      const { rows } = await client.query(
        'SELECT * FROM fn_complete_ticket($1, $2)',
        [counterId, actorName]
      );
      ticket = rows[0] || null;
      if (ticket) {
        await this._recordOutbox(client, 'ticket', ticket.id, 'UPDATE', ticket);
        const { rows: counterRows } = await client.query('SELECT * FROM counters WHERE id = $1', [counterId]);
        if (counterRows[0]) {
          counterRecord = counterRows[0];
          await this._recordOutbox(client, 'counter', counterId, 'UPDATE', counterRecord);
        }
      }
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }

    if (!ticket) return null;
    const targetDeptId = ticket.department_id;
    const [populatedTicket, populatedCounter, waitingCount] = await Promise.all([
      this.getTicketById(ticket.id),
      this.getCounterById(counterId),
      targetDeptId ? this.getWaitingCount(targetDeptId) : Promise.resolve(0)
    ]);
    const normalizedTicket = populatedTicket || normalizeRow(ticket);
    const normalizedCounter = populatedCounter || (counterRecord ? normalizeRow(counterRecord) : null);
    return {
      ticket: normalizedTicket,
      counter: normalizedCounter,
      waitingCount: waitingCount ?? 0,
      ...normalizedTicket
    };
  }

  async skipTicket(counterId, actorName = 'system') {
    const client = await this.pool.connect();
    let ticket = null;
    let counterRecord = null;
    try {
      await client.query('BEGIN');
      const { rows } = await client.query(
        'SELECT * FROM fn_skip_ticket($1, $2)',
        [counterId, actorName]
      );
      ticket = rows[0] || null;
      if (ticket) {
        await this._recordOutbox(client, 'ticket', ticket.id, 'UPDATE', ticket);
        const { rows: counterRows } = await client.query('SELECT * FROM counters WHERE id = $1', [counterId]);
        if (counterRows[0]) {
          counterRecord = counterRows[0];
          await this._recordOutbox(client, 'counter', counterId, 'UPDATE', counterRecord);
        }
      }
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }

    if (!ticket) return null;
    const targetDeptId = ticket.department_id;
    const [populatedTicket, populatedCounter, waitingCount] = await Promise.all([
      this.getTicketById(ticket.id),
      this.getCounterById(counterId),
      targetDeptId ? this.getWaitingCount(targetDeptId) : Promise.resolve(0)
    ]);
    const normalizedTicket = populatedTicket || normalizeRow(ticket);
    const normalizedCounter = populatedCounter || (counterRecord ? normalizeRow(counterRecord) : null);
    return {
      ticket: normalizedTicket,
      counter: normalizedCounter,
      waitingCount: waitingCount ?? 0,
      ...normalizedTicket
    };
  }

  async cancelTicket(counterId, actorName = 'system') {
    const client = await this.pool.connect();
    let ticket = null;
    let counterRecord = null;
    try {
      await client.query('BEGIN');
      const { rows } = await client.query(
        'SELECT * FROM fn_cancel_ticket($1, $2)',
        [counterId, actorName]
      );
      ticket = rows[0] || null;
      if (ticket) {
        await this._recordOutbox(client, 'ticket', ticket.id, 'UPDATE', ticket);
        const { rows: counterRows } = await client.query('SELECT * FROM counters WHERE id = $1', [counterId]);
        if (counterRows[0]) {
          counterRecord = counterRows[0];
          await this._recordOutbox(client, 'counter', counterId, 'UPDATE', counterRecord);
        }
      }
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }

    if (!ticket) return null;
    const targetDeptId = ticket.department_id;
    const [populatedTicket, populatedCounter, waitingCount] = await Promise.all([
      this.getTicketById(ticket.id),
      this.getCounterById(counterId),
      targetDeptId ? this.getWaitingCount(targetDeptId) : Promise.resolve(0)
    ]);
    const normalizedTicket = populatedTicket || normalizeRow(ticket);
    const normalizedCounter = populatedCounter || (counterRecord ? normalizeRow(counterRecord) : null);
    return {
      ticket: normalizedTicket,
      counter: normalizedCounter,
      waitingCount: waitingCount ?? 0,
      ...normalizedTicket
    };
  }

  async transferTicket(counterId, newDepartmentId, actorName = 'system', requestId = null) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT pg_advisory_xact_lock_shared(hashtext('qms_queue_maintenance_lock'))");
      const { rows: maintenance } = await client.query('SELECT 1 FROM queue_maintenance_state WHERE id = 1 AND is_maintenance_active = TRUE');
      if (maintenance.length) throw new Error('Queue maintenance in progress; transfer paused');
      
      // Concurrency lock: lock counter row exclusively for the duration of this transaction
      const { rows: counterLockRows } = await client.query(
        'SELECT * FROM counters WHERE id = $1 FOR UPDATE',
        [counterId]
      );
      const counterRow = counterLockRows[0];
      if (!counterRow || counterRow.is_deleted) {
        throw new Error('Counter not found');
      }

      // Check if this exact requestId has already committed a transfer on this counter
      if (requestId && counterRow.settings?.lastTransferResult?.requestId === requestId) {
        const lastResult = counterRow.settings.lastTransferResult;
        if (String(lastResult.destinationDepartmentId) !== String(newDepartmentId)) {
          const err = new Error('Conflicting transfer parameters: operation ID already used with different department');
          err.code = 'IDEMPOTENCY_CONFLICT';
          err.statusCode = 409;
          throw err;
        }
        await client.query('COMMIT');
        const [recoveredNewTicket, targetDept] = await Promise.all([
          this.getTicketById(lastResult.destinationTicketId),
          this.getDepartmentById(lastResult.destinationDepartmentId)
        ]);
        return {
          newTicket: recoveredNewTicket,
          counter: normalizeRow(counterRow),
          department: targetDept,
          idempotent: true,
          recovered: true
        };
      }

      const activeTicketId = counterRow.current_ticket_id;
      if (!activeTicketId) {
        throw new Error('No active ticket to transfer on this counter');
      }

      // Retain the issued identity; route by department_id, never by the prefix.
      const { rows: destinationRows } = await client.query(
        'SELECT * FROM departments WHERE id = $1 FOR SHARE', [newDepartmentId]
      );
      const destination = destinationRows[0];
      if (!destination || destination.active === false) {
        throw new Error('Destination department is unavailable');
      }
      const { rows: activeRows } = await client.query(
        'SELECT * FROM tickets WHERE id = $1 FOR UPDATE', [activeTicketId]
      );
      const active = activeRows[0];
      if (!active || !['called', 'serving'].includes(active.status) ||
          String(active.assigned_counter_id) !== String(counterId)) {
        throw new Error('Ticket is not active at this counter');
      }
      if (String(active.department_id) === String(newDepartmentId)) {
        throw new Error('Cannot transfer to the same department');
      }
      const retainedNumber = active.ticket_number;
      const { rows } = await client.query(`
        UPDATE tickets SET department_id = $1, status = 'waiting',
          assigned_counter_id = NULL, assigned_counter_number = NULL,
          called_at = NULL, served_at = NULL, completed_at = NULL,
          transferred_at = NOW(),
          transferred_from_id = COALESCE(transferred_from_id, id),
          original_ticket_id = COALESCE(original_ticket_id, id),
          updated_at = NOW()
        WHERE id = $2 AND ticket_number = $3 RETURNING *`,
        [newDepartmentId, activeTicketId, retainedNumber]);
      const ticket = rows[0];
      if (!ticket || ticket.ticket_number !== retainedNumber || ticket.id !== active.id) {
        throw new Error('Transfer identity validation failed: complete original ticket number must be retained');
      }
      await client.query(`UPDATE counters SET current_ticket_id = NULL,
        status = CASE WHEN NOT enabled THEN 'disabled'
          WHEN status IN ('busy', 'serving') THEN 'active' ELSE status END,
        last_activity = NOW(), updated_at = NOW() WHERE id = $1`, [counterId]);
      await client.query(`INSERT INTO activities
        (action, ticket_id, counter_id, department_id, details, "user")
        VALUES ('TICKET_TRANSFERRED', $1, $2, $3, $4, $5)`,
        [ticket.id, counterId, newDepartmentId,
          `Ticket ${ticket.ticket_number} transferred from department ${active.department_id} to ${destination.name}; issued number retained`, actorName]);

      let updatedCounterRow = null;
      if (requestId) {
        const lastTransferResult = {
          requestId,
          sourceTicketId: activeTicketId,
          destinationTicketId: ticket.id,
          destinationDepartmentId: newDepartmentId,
          destinationTicketNumber: ticket.ticket_number,
          timestamp: new Date().toISOString()
        };
        const mergedSettings = { ...(counterRow.settings || {}), lastTransferResult };
        const { rows: cUpdated } = await client.query(
          'UPDATE counters SET settings = $1 WHERE id = $2 RETURNING *',
          [JSON.stringify(mergedSettings), counterId]
        );
        updatedCounterRow = cUpdated[0];
      } else {
        const { rows: cRows } = await client.query('SELECT * FROM counters WHERE id = $1', [counterId]);
        updatedCounterRow = cRows[0];
      }

      const { rows: deptRows } = await client.query('SELECT * FROM departments WHERE id = $1', [newDepartmentId]);
      await client.query('COMMIT');
      return {
        newTicket: normalizeRow(ticket),
        counter: updatedCounterRow ? normalizeRow(updatedCounterRow) : null,
        department: deptRows[0] ? normalizeRow(deptRows[0]) : null
      };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async recallTicket(counterId, actorName = 'system', requestId = null, cooldownDurationMs = 2000) {
    const client = await this.pool.connect();
    let ticket = null;
    let counterRecord = null;
    let callCooldownUntil = null;
    let idempotentReplay = false;
    const recallStartedAt = Date.now();
    try {
      await client.query('BEGIN');
      const { rows: counterLockRows } = await client.query(
        'SELECT * FROM counters WHERE id = $1 FOR UPDATE',
        [counterId]
      );
      const lockedCounter = counterLockRows[0];
      if (!lockedCounter || lockedCounter.is_deleted) {
        throw new Error('Counter not found');
      }

      const priorSettings =
        lockedCounter.settings && typeof lockedCounter.settings === 'object'
          ? lockedCounter.settings
          : (typeof lockedCounter.settings === 'string'
              ? (() => { try { return JSON.parse(lockedCounter.settings); } catch (_) { return {}; } })()
              : {});

      // Network/idempotent retry of the SAME requestId: return last successful recall
      // without bumping call_count or creating a second announcement.
      // A deliberate NEW Recall (new requestId) always runs fn_recall_ticket again.
      if (
        requestId &&
        priorSettings.lastRecallRequestId &&
        String(priorSettings.lastRecallRequestId) === String(requestId) &&
        priorSettings.lastRecallTicketId &&
        lockedCounter.current_ticket_id &&
        String(priorSettings.lastRecallTicketId) === String(lockedCounter.current_ticket_id)
      ) {
        const { rows: replayRows } = await client.query(
          'SELECT * FROM tickets WHERE id = $1',
          [lockedCounter.current_ticket_id]
        );
        ticket = replayRows[0] || null;
        counterRecord = lockedCounter;
        callCooldownUntil =
          typeof priorSettings.callCooldownUntil === 'number'
            ? priorSettings.callCooldownUntil
            : Date.now() + ((typeof cooldownDurationMs === 'number' && cooldownDurationMs > 0) ? cooldownDurationMs : 2000);
        idempotentReplay = true;
        await client.query('COMMIT');
      } else {
        if (!lockedCounter.current_ticket_id) {
          throw Object.assign(new Error('No active ticket to recall on this counter'), { code: 'P0002' });
        }

        const { rows } = await client.query(
          'SELECT * FROM fn_recall_ticket($1, $2)',
          [counterId, actorName]
        );
        ticket = rows[0] || null;
        if (ticket) {
          const cooldownDuration = (typeof cooldownDurationMs === 'number' && cooldownDurationMs > 0) ? cooldownDurationMs : 2000;
          callCooldownUntil = Date.now() + cooldownDuration;
          const mergedSettings = {
            ...priorSettings,
            callCooldownUntil,
            lastCallRequestId: requestId || priorSettings.lastCallRequestId || null,
            lastRecallRequestId: requestId || null,
            lastRecallTicketId: ticket.id,
            lastRecallAt: new Date().toISOString(),
          };
          const { rows: cUpdated } = await client.query(
            'UPDATE counters SET settings = $1 WHERE id = $2 RETURNING *',
            [JSON.stringify(mergedSettings), counterId]
          );
          counterRecord = cUpdated[0];

          await this._recordOutbox(client, 'ticket', ticket.id, 'UPDATE', ticket);
          if (counterRecord) {
            await this._recordOutbox(client, 'counter', counterId, 'UPDATE', counterRecord);
          }
        }
        await client.query('COMMIT');
      }
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }

    if (!ticket) return null;
    const [populatedTicket, populatedCounter] = await Promise.all([
      this.getTicketById(ticket.id),
      this.getCounterById(counterId)
    ]);
    const normalizedTicket = populatedTicket || normalizeRow(ticket);
    const normalizedCounter = populatedCounter || (counterRecord ? normalizeRow(counterRecord) : null);
    return {
      ticket: normalizedTicket,
      counter: normalizedCounter,
      callCooldownUntil,
      idempotentReplay,
      recallDbMs: Date.now() - recallStartedAt,
      ...normalizedTicket
    };
  }

  async holdTicket(counterId, actorName = 'system') {
    const client = await this.pool.connect();
    let ticket = null;
    let counterRecord = null;
    try {
      await client.query('BEGIN');
      const { rows } = await client.query(
        'SELECT * FROM fn_hold_ticket($1, $2)',
        [counterId, actorName]
      );
      ticket = rows[0] || null;
      if (ticket) {
        await this._recordOutbox(client, 'ticket', ticket.id, 'UPDATE', ticket);
        const { rows: counterRows } = await client.query('SELECT * FROM counters WHERE id = $1', [counterId]);
        if (counterRows[0]) {
          counterRecord = counterRows[0];
          await this._recordOutbox(client, 'counter', counterId, 'UPDATE', counterRecord);
        }
      }
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }

    if (!ticket) return null;
    const targetDeptId = ticket.department_id;
    const [populatedTicket, populatedCounter, waitingCount] = await Promise.all([
      this.getTicketById(ticket.id),
      this.getCounterById(counterId),
      targetDeptId ? this.getWaitingCount(targetDeptId) : Promise.resolve(0)
    ]);
    const normalizedTicket = populatedTicket || normalizeRow(ticket);
    const normalizedCounter = populatedCounter || (counterRecord ? normalizeRow(counterRecord) : null);
    return {
      ticket: normalizedTicket,
      counter: normalizedCounter,
      waitingCount: waitingCount ?? 0,
      ...normalizedTicket
    };
  }

  async resumeTicket(ticketId, actorName = 'system') {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const { rows } = await client.query(
        'SELECT * FROM fn_resume_ticket($1, $2)',
        [ticketId, actorName]
      );
      const ticket = rows[0] || null;
      if (ticket) {
        await this._recordOutbox(client, 'ticket', ticket.id, 'UPDATE', ticket);
      }
      await client.query('COMMIT');
      if (!ticket) return null;
      const populatedTicket = await this.getTicketById(ticket.id);
      const normalizedTicket = populatedTicket || normalizeRow(ticket);
      return {
        ticket: normalizedTicket,
        ...normalizedTicket
      };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  // ==========================================
  // TICKETS
  // ==========================================

  async hasIdempotencySupport() {
    return true;
  }

  async generateTicket({ departmentId, patientName, patientPhone, priority = 'normal', dispenserId = null, patientId = null, requestId = null, qrTokenHash = null }) {
    const maxRetries = 5;
    let attempt = 0;

    while (attempt < maxRetries) {
      attempt++;
      let shouldRetry = false;
      const client = await this.pool.connect();
      try {
        await client.query('BEGIN');
        await client.query("SET LOCAL lock_timeout = '5s'");
        await client.query("SET LOCAL statement_timeout = '15s'");

        let rows;
        try {
          const res = await client.query(
            'SELECT * FROM fn_generate_ticket($1, $2, $3, $4, $5, $6, $7, $8)',
            [departmentId, patientName || null, patientPhone || null, priority, dispenserId || null, patientId || null, requestId || null, qrTokenHash || null]
          );
          rows = res.rows;
        } catch (e) {
          // Fall back to legacy 7-parameter signature ONLY if 8-parameter RPC is undefined in schema (42883)
          if (e.code === '42883') {
            const res = await client.query(
              'SELECT * FROM fn_generate_ticket($1, $2, $3, $4, $5, $6, $7)',
              [departmentId, patientName || null, patientPhone || null, priority, dispenserId || null, patientId || null, requestId || null]
            );
            rows = res.rows;
            if (rows[0] && qrTokenHash) {
              try {
                await client.query(
                  'UPDATE tickets SET qr_token_hash = $1, qr_token_created_at = NOW() WHERE id = $2',
                  [qrTokenHash, rows[0].id]
                );
                rows[0].qr_token_hash = qrTokenHash;
                rows[0].qr_token_created_at = new Date();
              } catch (_) {}
            }
          } else {
            throw e;
          }
        }
        const ticket = rows[0] || null;
        if (ticket) {
          await this._recordOutbox(client, 'ticket', ticket.id, 'INSERT', ticket);
        }
        await client.query('COMMIT');
        return ticket ? normalizeRow(ticket) : null;
      } catch (err) {
        try {
          await client.query('ROLLBACK');
        } catch (_) {}

        // Bounded retry on transient PostgreSQL lock contention or serialization conflicts
        const isTransient = ['40P01', '40001', '55P03'].includes(err.code);
        if (isTransient && attempt < maxRetries) {
          shouldRetry = true;
        } else {
          throw err;
        }
      } finally {
        client.release();
      }

      if (shouldRetry) {
        const jitterMs = 25 + Math.floor(Math.random() * 40);
        await new Promise(r => setTimeout(r, jitterMs));
      }
    }
  }

  async submitFeedback({ ticketId = null, ticketNumber = null, departmentId = null, rating, categories = [], comments = null, channel = 'dispenser_kiosk', dispenserId = null, idempotencyKey = null }) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const key = idempotencyKey || require('crypto').randomUUID();
      const catJson = JSON.stringify(Array.isArray(categories) ? categories : []);
      const { rows } = await client.query(
        `INSERT INTO feedback (ticket_id, ticket_number, department_id, rating, categories, comments, channel, dispenser_id, idempotency_key)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         ON CONFLICT (idempotency_key) DO UPDATE SET rating = EXCLUDED.rating
         RETURNING *`,
        [ticketId || null, ticketNumber || null, departmentId || null, rating, catJson, comments || null, channel || 'dispenser_kiosk', dispenserId || null, key]
      );
      await client.query('COMMIT');
      return rows[0] ? normalizeRow(rows[0]) : null;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async getTicketByRequestId(requestId) {
    if (!requestId) return null;
    const sql = `
      SELECT t.*,
             row_to_json(d.*) AS department,
             row_to_json(c.*) AS assigned_counter
      FROM tickets t
      LEFT JOIN departments d ON d.id = t.department_id
      LEFT JOIN counters c ON c.id = t.assigned_counter_id
      WHERE t.request_id = $1
      LIMIT 1
    `;
    const { rows } = await this.pool.query(sql, [requestId]);
    if (rows.length === 0) return null;
    const normalized = normalizeRow(rows[0]);
    if (normalized.assigned_counter) {
      normalized.assignedCounter = normalizeRow(normalized.assigned_counter);
    }
    return normalized;
  }

  async getTicketById(id) {
    if (!id) return null;
    const sql = `
      SELECT t.*,
             row_to_json(d.*) AS department,
             row_to_json(c.*) AS assigned_counter
      FROM tickets t
      LEFT JOIN departments d ON d.id = t.department_id
      LEFT JOIN counters c ON c.id = t.assigned_counter_id
      WHERE t.id = $1
      LIMIT 1
    `;
    const { rows } = await this.pool.query(sql, [id]);
    if (rows.length === 0) return null;
    const normalized = normalizeRow(rows[0]);
    if (normalized.assigned_counter) {
      normalized.assignedCounter = normalizeRow(normalized.assigned_counter);
    }
    return normalized;
  }

  async getTickets(filter = {}, options = {}) {
    let sql = `
      SELECT t.*,
             row_to_json(d.*) AS department,
             row_to_json(c.*) AS assigned_counter
      FROM tickets t
      LEFT JOIN departments d ON d.id = t.department_id
      LEFT JOIN counters c ON c.id = t.assigned_counter_id
      WHERE 1=1
    `;
    const params = [];

    if (filter.department || filter.departmentId) {
      const deptVal = filter.department || filter.departmentId;
      if (Array.isArray(deptVal)) {
        params.push(deptVal);
        sql += ` AND t.department_id = ANY($${params.length})`;
      } else {
        params.push(deptVal);
        sql += ` AND t.department_id = $${params.length}`;
      }
    }
    if (filter.status) {
      if (Array.isArray(filter.status)) {
        params.push(filter.status);
        sql += ` AND t.status = ANY($${params.length})`;
      } else {
        params.push(filter.status);
        sql += ` AND t.status = $${params.length}`;
      }
    }
    if (filter.assignedCounter || filter.assignedCounterId) {
      params.push(filter.assignedCounter || filter.assignedCounterId);
      sql += ` AND t.assigned_counter_id = $${params.length}`;
    }
    if (filter.startDate || filter.generated_at_gte) {
      params.push(filter.startDate || filter.generated_at_gte);
      sql += ` AND t.generated_at >= $${params.length}`;
    }
    if (filter.endDate || filter.generated_at_lte) {
      params.push(filter.endDate || filter.generated_at_lte);
      sql += ` AND t.generated_at <= $${params.length}`;
    }
    if (filter.served_at_gte || filter.completed_at_gte) {
      params.push(filter.completed_at_gte || filter.served_at_gte);
      sql += ` AND COALESCE(t.completed_at, t.served_at) >= $${params.length}`;
    }
    if (filter.served_at_lte || filter.completed_at_lte) {
      params.push(filter.completed_at_lte || filter.served_at_lte);
      sql += ` AND COALESCE(t.completed_at, t.served_at) <= $${params.length}`;
    }
    if (filter.called_at_gte) {
      params.push(filter.called_at_gte);
      sql += ` AND t.called_at >= $${params.length}`;
    }
    if (filter.called_at_lte) {
      params.push(filter.called_at_lte);
      sql += ` AND t.called_at <= $${params.length}`;
    }
    if (filter.skipped_at_gte) {
      params.push(filter.skipped_at_gte);
      sql += ` AND t.skipped_at >= $${params.length}`;
    }
    if (filter.skipped_at_lte) {
      params.push(filter.skipped_at_lte);
      sql += ` AND t.skipped_at <= $${params.length}`;
    }

    const sortField = options.orderBy || 'generated_at';
    const sortDir = options.ascending !== false ? 'ASC' : 'DESC';
    sql += ` ORDER BY t.${sortField} ${sortDir}`;

    if (options.limit) {
      params.push(parseInt(options.limit, 10));
      sql += ` LIMIT $${params.length}`;
    }

    const { rows } = await this.pool.query(sql, params);
    return rows.map(t => {
      const normalized = normalizeRow(t);
      if (normalized.assigned_counter) {
        normalized.assignedCounter = normalizeRow(normalized.assigned_counter);
      }
      return normalized;
    });
  }

  async getWaitingQueue(departmentId, options = {}) {
    let sql = `
      SELECT t.*,
             row_to_json(d.*) AS department
      FROM tickets t
      LEFT JOIN departments d ON d.id = t.department_id
      WHERE t.department_id = $1 AND t.status = 'waiting'
    `;
    const params = [departmentId];

    if (!options.allDates) {
      const branchTz = options.timeZone || (await this.getBranchTimezone());
      const todayStart = options.todayStart || this.getTodayStartISO(branchTz);
      params.push(todayStart);
      sql += ` AND t.generated_at >= $${params.length}`;
    }

    sql += ` ORDER BY t.priority_score DESC, t.generated_at ASC`;

    const { rows } = await this.pool.query(sql, params);
    return rows.map(normalizeRow);
  }

  async getWaitingCount(departmentId, options = {}) {
    let sql = `
      SELECT COUNT(*) AS count
      FROM tickets
      WHERE department_id = $1 AND status = 'waiting'
    `;
    const params = [departmentId];

    if (!options.allDates) {
      const branchTz = options.timeZone || (await this.getBranchTimezone());
      const todayStart = options.todayStart || this.getTodayStartISO(branchTz);
      params.push(todayStart);
      sql += ` AND generated_at >= $${params.length}`;
    }

    const { rows } = await this.pool.query(sql, params);
    return parseInt(rows[0]?.count || 0, 10);
  }

  async countTickets(filter = {}) {
    let sql = `SELECT COUNT(*) AS count FROM tickets WHERE 1=1`;
    const params = [];

    if (filter.department_id || filter.department) {
      params.push(filter.department_id || filter.department);
      sql += ` AND department_id = $${params.length}`;
    }
    if (filter.status) {
      if (Array.isArray(filter.status)) {
        params.push(filter.status);
        sql += ` AND status = ANY($${params.length})`;
      } else {
        params.push(filter.status);
        sql += ` AND status = $${params.length}`;
      }
    }
    if (filter.assigned_counter_id || filter.assignedCounter) {
      params.push(filter.assigned_counter_id || filter.assignedCounter);
      sql += ` AND assigned_counter_id = $${params.length}`;
    }
    if (filter.startDate || filter.generated_at_gte) {
      params.push(filter.startDate || filter.generated_at_gte);
      sql += ` AND generated_at >= $${params.length}`;
    }
    if (filter.endDate || filter.generated_at_lte) {
      params.push(filter.endDate || filter.generated_at_lte);
      sql += ` AND generated_at <= $${params.length}`;
    }
    if (filter.served_at_gte || filter.completed_at_gte) {
      params.push(filter.completed_at_gte || filter.served_at_gte);
      sql += ` AND COALESCE(completed_at, served_at) >= $${params.length}`;
    }
    if (filter.served_at_lte || filter.completed_at_lte) {
      params.push(filter.completed_at_lte || filter.served_at_lte);
      sql += ` AND COALESCE(completed_at, served_at) <= $${params.length}`;
    }
    if (filter.called_at_gte) {
      params.push(filter.called_at_gte);
      sql += ` AND called_at >= $${params.length}`;
    }
    if (filter.called_at_lte) {
      params.push(filter.called_at_lte);
      sql += ` AND called_at <= $${params.length}`;
    }
    if (filter.skipped_at_gte) {
      params.push(filter.skipped_at_gte);
      sql += ` AND skipped_at >= $${params.length}`;
    }
    if (filter.skipped_at_lte) {
      params.push(filter.skipped_at_lte);
      sql += ` AND skipped_at <= $${params.length}`;
    }

    const { rows } = await this.pool.query(sql, params);
    return parseInt(rows[0]?.count || 0, 10);
  }

  async serveTicketById(ticketId) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const now = new Date().toISOString();
      const { rows: tRows } = await client.query(
        `UPDATE tickets
         SET status = 'serving', served_at = $1, updated_at = $1
         WHERE id = $2 AND status IN ('called', 'serving')
         RETURNING *`,
        [now, ticketId]
      );
      if (tRows.length === 0) {
        await client.query('ROLLBACK');
        return null;
      }
      const ticket = tRows[0];
      await this._recordOutbox(client, 'ticket', ticket.id, 'UPDATE', ticket);

      let counter = null;
      if (ticket.assigned_counter_id) {
        const { rows: cRows } = await client.query(
          `UPDATE counters
           SET status = 'serving', last_activity = $1, updated_at = $1
           WHERE id = $2
           RETURNING *`,
          [now, ticket.assigned_counter_id]
        );
        if (cRows[0]) {
          counter = normalizeRow(cRows[0]);
          await this._recordOutbox(client, 'counter', counter.id, 'UPDATE', cRows[0]);
        }
      }

      await client.query('COMMIT');
      return {
        ticket: normalizeRow(ticket),
        counter
      };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async completeTicketById(ticketId) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const now = new Date().toISOString();
      const { rows: tRows } = await client.query(
        `UPDATE tickets
         SET status = 'completed', completed_at = $1, served_at = COALESCE(served_at, called_at, $1), updated_at = $1
         WHERE id = $2 AND status IN ('called', 'serving')
         RETURNING *`,
        [now, ticketId]
      );
      if (tRows.length === 0) {
        await client.query('ROLLBACK');
        return null;
      }
      const ticket = tRows[0];
      await this._recordOutbox(client, 'ticket', ticket.id, 'UPDATE', ticket);

      let counter = null;
      if (ticket.assigned_counter_id) {
        const { rows: cRows } = await client.query(
          `UPDATE counters
           SET current_ticket_id = NULL,
               status = CASE WHEN enabled THEN 'active' ELSE 'disabled' END,
               tickets_served_today = tickets_served_today + 1,
               last_activity = $1,
               updated_at = $1
           WHERE id = $2
           RETURNING *`,
          [now, ticket.assigned_counter_id]
        );
        if (cRows[0]) {
          counter = normalizeRow(cRows[0]);
          await this._recordOutbox(client, 'counter', counter.id, 'UPDATE', cRows[0]);
        }
      }

      await client.query('COMMIT');
      return {
        ticket: normalizeRow(ticket),
        counter
      };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async skipTicketById(ticketId) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const now = new Date().toISOString();
      const { rows: tRows } = await client.query(
        `UPDATE tickets
         SET status = 'skipped', skipped_at = $1, updated_at = $1
         WHERE id = $2 AND status IN ('waiting', 'called', 'serving')
         RETURNING *`,
        [now, ticketId]
      );
      if (tRows.length === 0) {
        await client.query('ROLLBACK');
        return null;
      }
      const ticket = tRows[0];
      await this._recordOutbox(client, 'ticket', ticket.id, 'UPDATE', ticket);

      let counter = null;
      if (ticket.assigned_counter_id) {
        const { rows: cRows } = await client.query(
          `UPDATE counters
           SET current_ticket_id = NULL,
               status = CASE WHEN enabled THEN 'active' ELSE 'disabled' END,
               last_activity = $1,
               updated_at = $1
           WHERE id = $2
           RETURNING *`,
          [now, ticket.assigned_counter_id]
        );
        if (cRows[0]) {
          counter = normalizeRow(cRows[0]);
          await this._recordOutbox(client, 'counter', counter.id, 'UPDATE', cRows[0]);
        }
      }

      await client.query('COMMIT');
      return {
        ticket: normalizeRow(ticket),
        counter
      };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async cancelTicketById(ticketId) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const now = new Date().toISOString();
      const { rows: tRows } = await client.query(
        `UPDATE tickets
         SET status = 'cancelled', cancelled_at = $1, updated_at = $1
         WHERE id = $2 AND status IN ('waiting', 'called', 'serving')
         RETURNING *`,
        [now, ticketId]
      );
      if (tRows.length === 0) {
        await client.query('ROLLBACK');
        return null;
      }
      const ticket = tRows[0];
      await this._recordOutbox(client, 'ticket', ticket.id, 'UPDATE', ticket);

      let counter = null;
      if (ticket.assigned_counter_id) {
        const { rows: cRows } = await client.query(
          `UPDATE counters
           SET current_ticket_id = NULL,
               status = CASE WHEN enabled THEN 'active' ELSE 'disabled' END,
               last_activity = $1,
               updated_at = $1
           WHERE id = $2
           RETURNING *`,
          [now, ticket.assigned_counter_id]
        );
        if (cRows[0]) {
          counter = normalizeRow(cRows[0]);
          await this._recordOutbox(client, 'counter', counter.id, 'UPDATE', cRows[0]);
        }
      }

      await client.query('COMMIT');
      return {
        ticket: normalizeRow(ticket),
        counter
      };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async callSpecificTicket(ticketId, counterId) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const now = new Date().toISOString();

      const counter = await this.getCounterById(counterId);
      if (!counter) throw new Error('Counter not found');

      if (counter.currentTicketId) {
        await client.query(
          `UPDATE tickets
           SET status = 'completed', completed_at = $1, served_at = COALESCE(served_at, called_at, $1), updated_at = $1
           WHERE id = $2 AND status IN ('called', 'serving')`,
          [now, counter.currentTicketId]
        );
      }

      const { rows: tRows } = await client.query(
        `UPDATE tickets
         SET status = 'called',
             assigned_counter_id = $1,
             assigned_counter_number = $2,
             called_at = $3,
             call_count = 1,
             updated_at = $3
         WHERE id = $4 AND status = 'waiting'
         RETURNING *`,
        [counterId, counter.counterNumber, now, ticketId]
      );

      if (tRows.length === 0) {
        await client.query('ROLLBACK');
        return null;
      }
      const ticket = tRows[0];
      await this._recordOutbox(client, 'ticket', ticket.id, 'UPDATE', ticket);

      await client.query(
        `UPDATE counters
         SET current_ticket_id = $1, status = 'busy', last_activity = $2, updated_at = $2
         WHERE id = $3`,
        [ticketId, now, counterId]
      );

      const { rows: cUpdated } = await client.query('SELECT * FROM counters WHERE id = $1', [counterId]);
      if (cUpdated[0]) {
        await this._recordOutbox(client, 'counter', counterId, 'UPDATE', cUpdated[0]);
      }

      await client.query('COMMIT');
      return {
        ticket: await this.getTicketById(ticketId),
        counter: await this.getCounterById(counterId)
      };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  // ==========================================
  // DISPENSERS
  // ==========================================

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
    if (dispenser.deviceLoginToken) this._dispenserCache.set(String(dispenser.deviceLoginToken).toUpperCase(), { dispenser, expiry });
    if (dispenser.device_login_token) this._dispenserCache.set(String(dispenser.device_login_token).toUpperCase(), { dispenser, expiry });
  }

  invalidateDispenserCache(idOrDispenserId) {
    if (idOrDispenserId) {
      this._dispenserCache.delete(String(idOrDispenserId).trim().toUpperCase());
    } else {
      this._dispenserCache.clear();
    }
  }

  async getDispensers() {
    const sql = `
      SELECT d.*,
             COALESCE(
               json_agg(
                 json_build_object(
                   'id', dept.id,
                   '_id', dept.id,
                   'name', dept.name,
                   'code', dept.code,
                   'prefix', dept.prefix,
                   'active', dept.active,
                   'queue_status', dept.queue_status,
                   'queueStatus', dept.queue_status,
                   'estimated_wait_time', dept.estimated_wait_time,
                   'estimatedWaitTime', dept.estimated_wait_time,
                   'display_settings', dept.display_settings,
                   'displaySettings', dept.display_settings
                 )
                  ORDER BY dd.sort_order ASC NULLS LAST
                ) FILTER (WHERE dept.id IS NOT NULL),
               '[]'::json
             ) AS departments
      FROM dispensers d
      LEFT JOIN dispenser_departments dd ON dd.dispenser_id = d.id
      LEFT JOIN departments dept ON dept.id = dd.department_id
      WHERE d.is_deleted = FALSE
      GROUP BY d.id
      ORDER BY d.created_at ASC
    `;
    const { rows } = await this.pool.query(sql);
    return rows.map(normalizeRow);
  }

  async getDispenserById(idOrDispenserId) {
    if (!idOrDispenserId) return null;
    const cached = this.getCachedDispenser(idOrDispenserId);
    if (cached) return cached;

    const isUUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(idOrDispenserId);
    let whereClause = isUUID || String(idOrDispenserId).startsWith('mock-')
      ? 'd.id = $1'
      : 'UPPER(d.dispenser_id) = UPPER($1)';

    const sql = `
      SELECT d.*,
             COALESCE(
               json_agg(
                 json_build_object(
                   'id', dept.id,
                   '_id', dept.id,
                   'name', dept.name,
                   'code', dept.code,
                   'prefix', dept.prefix,
                   'active', dept.active,
                   'queue_status', dept.queue_status,
                   'queueStatus', dept.queue_status,
                   'estimated_wait_time', dept.estimated_wait_time,
                   'estimatedWaitTime', dept.estimated_wait_time,
                   'display_settings', dept.display_settings,
                   'displaySettings', dept.display_settings
                 )
                  ORDER BY dd.sort_order ASC NULLS LAST
                ) FILTER (WHERE dept.id IS NOT NULL),
               '[]'::json
             ) AS departments
      FROM dispensers d
      LEFT JOIN dispenser_departments dd ON dd.dispenser_id = d.id
      LEFT JOIN departments dept ON dept.id = dd.department_id
      WHERE ${whereClause} AND d.is_deleted = FALSE
      GROUP BY d.id
    `;
    const { rows } = await this.pool.query(sql, [idOrDispenserId]);
    if (rows.length === 0) return null;
    const normalized = normalizeRow(rows[0]);
    this.setCachedDispenser(normalized);
    return normalized;
  }

  async getDispenserByUsername(username) {
    if (!username) return null;
    const sql = `SELECT * FROM dispensers WHERE LOWER(username) = LOWER($1) AND is_deleted = FALSE LIMIT 1`;
    const { rows } = await this.pool.query(sql, [username.trim()]);
    return rows.length > 0 ? normalizeRow(rows[0]) : null;
  }

  /** Generate a cryptographically random opaque dispenser login-link id. */
  generateDeviceLoginToken() {
    return crypto.randomBytes(24).toString('base64url');
  }

  /**
   * Resolve a dispenser by its opaque device-login token.
   * Soft-deleted rows are excluded so reset/deleted links stay unavailable.
   */
  async getDispenserByDeviceLoginToken(token) {
    if (!token || typeof token !== 'string') return null;
    const cleaned = token.trim();
    if (!cleaned || cleaned.length < 16 || cleaned.length > 128) return null;
    const { rows } = await this.pool.query(
      `SELECT id FROM dispensers
       WHERE device_login_token = $1 AND is_deleted = FALSE
       LIMIT 1`,
      [cleaned]
    );
    if (rows.length === 0) return null;
    return this.getDispenserById(rows[0].id);
  }

  /**
   * Rotate the opaque device-login link for a dispenser.
   * Preserves dispenser UUID, dispenser_id code, queue scope, and credentials.
   */
  async resetDispenserDeviceLoginToken(dispenserId) {
    if (!dispenserId) return null;
    const newToken = this.generateDeviceLoginToken();
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const { rows } = await client.query(
        `UPDATE dispensers
         SET device_login_token = $1, updated_at = NOW()
         WHERE id = $2 AND is_deleted = FALSE
         RETURNING *`,
        [newToken, dispenserId]
      );
      if (rows.length === 0) {
        await client.query('ROLLBACK');
        return null;
      }
      await this._recordOutbox(client, 'dispenser', rows[0].id, 'UPDATE', rows[0]);
      await client.query('COMMIT');
      this.invalidateDispenserCache(rows[0].id);
      this.invalidateDispenserCache(rows[0].dispenser_id);
      return this.getDispenserById(rows[0].id);
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * Lookup by business code including soft-deleted rows (unique constraint covers all).
   */
  async getDispenserByCodeIncludingDeleted(dispenserId, { client = null, excludeId = null } = {}) {
    if (!dispenserId) return null;
    const q = client || this.pool;
    const params = [String(dispenserId).trim()];
    let sql = `SELECT * FROM dispensers WHERE UPPER(dispenser_id) = UPPER($1)`;
    if (excludeId) {
      params.push(excludeId);
      sql += ` AND id <> $${params.length}`;
    }
    sql += ' LIMIT 1';
    const { rows } = await q.query(sql, params);
    return rows.length > 0 ? normalizeRow(rows[0]) : null;
  }

  /**
   * Suggest next DISP-NN considering ALL rows (active + soft-deleted). Suggestion only.
   */
  async suggestNextDispenserId() {
    const { rows } = await this.pool.query('SELECT dispenser_id FROM dispensers');
    const taken = new Set(rows.map((r) => String(r.dispenser_id || '').toUpperCase()).filter(Boolean));
    let n = 1;
    for (;;) {
      const id = `DISP-${String(n).padStart(2, '0')}`;
      if (!taken.has(id)) return id;
      n += 1;
      if (n > 99999) {
        const err = new Error('Unable to suggest a free dispenser ID');
        err.code = 'DISPENSER_ID_EXHAUSTED';
        err.status = 500;
        throw err;
      }
    }
  }

  /**
   * Allocate a free dispenser_id under an already-held SHARE ROW EXCLUSIVE lock.
   * Preferred ID is used only when free; otherwise next DISP-NN among ALL records.
   */
  async _allocateDispenserIdLocked(client, preferredId = null) {
    const { rows } = await client.query('SELECT dispenser_id FROM dispensers');
    const taken = new Set(rows.map((r) => String(r.dispenser_id || '').toUpperCase()).filter(Boolean));
    if (preferredId) {
      const pref = String(preferredId).toUpperCase().trim();
      if (pref && !taken.has(pref)) return pref;
    }
    let n = 1;
    for (;;) {
      const id = `DISP-${String(n).padStart(2, '0')}`;
      if (!taken.has(id)) return id;
      n += 1;
      if (n > 99999) {
        const err = new Error('Unable to allocate a free dispenser ID');
        err.code = 'DISPENSER_ID_EXHAUSTED';
        err.status = 500;
        throw err;
      }
    }
  }

  /**
   * Atomic dispenser registration: ID allocation, dispenser row, departments, and operator account.
   * Does not overwrite existing dispensers. Soft-deleted IDs remain reserved by UNIQUE(dispenser_id).
   */
  async registerDispenser(dispData = {}, options = {}) {
    const client = await this.pool.connect();
    const idSource = String(options.idSource || dispData.idSource || 'auto').toLowerCase() === 'manual'
      ? 'manual'
      : 'auto';
    const clientRequestId = options.clientRequestId || dispData.clientRequestId || null;
    const injectFailure = options.injectFailure || null;

    try {
      await client.query('BEGIN');

      // Safe retry after lost response: same clientRequestId returns existing registration
      if (clientRequestId) {
        const { rows: replayRows } = await client.query(
          `SELECT id FROM dispensers
           WHERE is_deleted = FALSE
             AND settings->>'clientRequestId' = $1
           ORDER BY created_at ASC
           LIMIT 1`,
          [String(clientRequestId)]
        );
        if (replayRows[0]) {
          await client.query('COMMIT');
          const existing = await this.getDispenserById(replayRows[0].id);
          return { dispenser: existing, replayed: true, plaintextPassword: null };
        }
      }

      // Serialize concurrent automatic ID allocation against the unique constraint domain
      await client.query('LOCK TABLE dispensers IN SHARE ROW EXCLUSIVE MODE');

      const suggested = dispData.dispenserId ? String(dispData.dispenserId).toUpperCase().trim() : null;
      let finalId;
      if (idSource === 'manual') {
        if (!suggested) {
          const err = new Error('Dispenser ID is required for manual registration');
          err.code = 'DISPENSER_ID_REQUIRED';
          err.status = 400;
          err.field = 'dispenserId';
          throw err;
        }
        const conflict = await this.getDispenserByCodeIncludingDeleted(suggested, { client });
        if (conflict) {
          const err = new Error(
            conflict.isDeleted
              ? `Dispenser ID "${suggested}" is already reserved by a deactivated dispenser. Choose a different ID.`
              : `Dispenser ID "${suggested}" is already registered.`
          );
          err.code = 'DISPENSER_ID_CONFLICT';
          err.status = 409;
          err.field = 'dispenserId';
          throw err;
        }
        finalId = suggested;
      } else {
        // UI pre-generated ID is only a suggestion until commit
        finalId = await this._allocateDispenserIdLocked(client, suggested);
      }

      const name = dispData.name ? String(dispData.name).trim() : `Ticket Kiosk (${finalId})`;
      const enabled = dispData.enabled !== undefined ? Boolean(dispData.enabled) : true;
      const username = (dispData.username && String(dispData.username).trim())
        || `dispenser_${finalId.toLowerCase().replace(/[^a-z0-9]/g, '')}`;
      const plaintextPassword = (dispData.password && String(dispData.password).trim())
        || crypto.randomBytes(6).toString('base64url');
      const deviceToken = dispData.deviceToken || crypto.randomBytes(16).toString('hex');
      const deviceLoginToken = dispData.deviceLoginToken || dispData.device_login_token || this.generateDeviceLoginToken();
      const location = dispData.location || '';
      const baseSettings = (dispData.settings && typeof dispData.settings === 'object')
        ? { ...dispData.settings }
        : {};
      if (clientRequestId) {
        baseSettings.clientRequestId = String(clientRequestId);
      }

      await this._retireDeletedDeviceUsername(client, username);
      // Username must not collide with another active account
      const { rows: userClash } = await client.query(
        `SELECT id, username FROM users
         WHERE LOWER(username) = LOWER($1) AND is_deleted = FALSE
         LIMIT 1`,
        [username]
      );
      if (userClash[0]) {
        const err = new Error(`Username "${username}" is already in use.`);
        err.code = 'DISPENSER_USERNAME_CONFLICT';
        err.status = 409;
        err.field = 'username';
        throw err;
      }

      const rawPassword = plaintextPassword;
      const encryptedPassword = credentialVault.encrypt(rawPassword);
      const validDeviceModes = new Set(['ticket', 'feedback', 'hybrid']);
      const deviceMode = validDeviceModes.has(String(dispData.deviceMode || dispData.device_mode || '').toLowerCase())
        ? String(dispData.deviceMode || dispData.device_mode).toLowerCase()
        : 'ticket';
      const feedbackSettings = (dispData.feedbackSettings && typeof dispData.feedbackSettings === 'object')
        ? dispData.feedbackSettings
        : ((dispData.feedback_settings && typeof dispData.feedback_settings === 'object') ? dispData.feedback_settings : {});

      const { rows } = await client.query(
        `INSERT INTO dispensers (dispenser_id, name, enabled, username, password, device_token, device_login_token, location, settings, device_mode, feedback_settings, status, last_ping)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, 'online', NOW())
         RETURNING *`,
        [finalId, name, enabled, username, encryptedPassword, deviceToken, deviceLoginToken, location, JSON.stringify(baseSettings), deviceMode, JSON.stringify(feedbackSettings)]
      );
      const created = rows[0];

      if (dispData.departments && Array.isArray(dispData.departments)) {
        for (let i = 0; i < dispData.departments.length; i++) {
          const deptId = typeof dispData.departments[i] === 'object'
            ? dispData.departments[i].id || dispData.departments[i]._id
            : dispData.departments[i];
          if (!deptId) continue;
          await client.query(
            `INSERT INTO dispenser_departments (dispenser_id, department_id, sort_order)
             VALUES ($1, $2, $3)`,
            [created.id, deptId, i]
          );
        }
      }

      const hashedPassword = await bcrypt.hash(rawPassword, 10);
      const permissions = {
        canGenerateTickets: true,
        canCallTokens: false,
        canManageCounters: false,
        canViewReports: false,
        token_version: 1,
        token_valid_after: Math.floor(Date.now() / 1000)
      };
      const { rows: userRows } = await client.query(
        `INSERT INTO users (username, password, encrypted_password, role, dispenser_id, permissions, is_active, is_deleted, login_attempts)
         VALUES ($1, $2, $3, 'dispenser', $4, $5, $6, FALSE, 0)
         RETURNING id, username, role, dispenser_id, is_active`,
        [username, hashedPassword, encryptedPassword, created.id, JSON.stringify(permissions), enabled]
      );
      await this._recordOutbox(client, 'user', userRows[0].id, 'INSERT', userRows[0]);
      await this._recordOutbox(client, 'dispenser', created.id, 'INSERT', created);

      if (injectFailure === 'after-insert') {
        const err = new Error('Injected registration failure for rollback verification');
        err.code = 'INJECTED_FAILURE';
        err.status = 500;
        throw err;
      }

      await client.query('COMMIT');
      this.invalidateDispenserCache(created.id);
      this.invalidateDispenserCache(finalId);
      const dispenser = await this.getDispenserById(created.id);
      return { dispenser, replayed: false, plaintextPassword };
    } catch (err) {
      await client.query('ROLLBACK');
      if (err && err.code === '23505') {
        const conflict = new Error('Dispenser ID or username already exists.');
        conflict.code = 'DISPENSER_ID_CONFLICT';
        conflict.status = 409;
        conflict.field = 'dispenserId';
        conflict.cause = err;
        throw conflict;
      }
      throw err;
    } finally {
      client.release();
    }
  }

  /** @deprecated Prefer registerDispenser for admin UI registration (atomic + ID-safe). */
  async createDispenser(dispData) {
    const result = await this.registerDispenser(dispData, {
      idSource: dispData.idSource || (dispData.dispenserId ? 'manual' : 'auto'),
      clientRequestId: dispData.clientRequestId || null
    });
    return result.dispenser;
  }

  async updateDispenser(id, updates) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const { rows: currentRows } = await client.query(
        `SELECT * FROM dispensers WHERE id = $1 FOR UPDATE`,
        [id]
      );
      if (!currentRows[0] || currentRows[0].is_deleted) {
        await client.query('ROLLBACK');
        return null;
      }
      const current = currentRows[0];

      const fields = [];
      const values = [];

      if (updates.dispenserId !== undefined || updates.dispenser_id !== undefined) {
        const nextCode = String(updates.dispenserId || updates.dispenser_id || '').toUpperCase().trim();
        if (!nextCode) {
          const err = new Error('Dispenser ID cannot be empty.');
          err.code = 'DISPENSER_ID_REQUIRED';
          err.status = 400;
          err.field = 'dispenserId';
          throw err;
        }
        if (nextCode !== String(current.dispenser_id || '').toUpperCase()) {
          const conflict = await this.getDispenserByCodeIncludingDeleted(nextCode, { client, excludeId: id });
          if (conflict) {
            const err = new Error(
              conflict.isDeleted
                ? `Dispenser ID "${nextCode}" is already reserved by a deactivated dispenser.`
                : `Dispenser ID "${nextCode}" is already registered.`
            );
            err.code = 'DISPENSER_ID_CONFLICT';
            err.status = 409;
            err.field = 'dispenserId';
            throw err;
          }
          values.push(nextCode);
          fields.push(`dispenser_id = $${values.length}`);
        }
      }

      if (updates.name !== undefined) {
        values.push(updates.name.trim());
        fields.push(`name = $${values.length}`);
      }
      if (updates.enabled !== undefined) {
        values.push(Boolean(updates.enabled));
        fields.push(`enabled = $${values.length}`);
      }
      if (updates.location !== undefined) {
        values.push(updates.location);
        fields.push(`location = $${values.length}`);
      }
      if (updates.username !== undefined) {
        values.push(updates.username ? updates.username.trim() : null);
        fields.push(`username = $${values.length}`);
      }
      if (updates.password !== undefined && updates.allowPasswordChange === true) {
        const rawPwd = String(updates.password).trim();
        const encPwd = credentialVault.isEncrypted(rawPwd) ? rawPwd : credentialVault.encrypt(rawPwd);
        values.push(encPwd);
        fields.push(`password = $${values.length}`);

        // Atomically update associated user account in the same transaction
        const hashedPwd = await bcrypt.hash(rawPwd, 10);
        await client.query(
          `UPDATE users
           SET password = $1, encrypted_password = $2, updated_at = NOW()
           WHERE dispenser_id = $3 AND is_deleted = FALSE`,
          [hashedPwd, encPwd, id]
        );
      }
      if (updates.settings !== undefined) {
        values.push(JSON.stringify(updates.settings));
        fields.push(`settings = $${values.length}`);
      }
      if (updates.deviceMode !== undefined || updates.device_mode !== undefined) {
        const modeCandidate = String(updates.deviceMode || updates.device_mode || 'ticket').toLowerCase();
        if (['ticket', 'feedback', 'hybrid'].includes(modeCandidate)) {
          values.push(modeCandidate);
          fields.push(`device_mode = $${values.length}`);
        }
      }
      if (updates.feedbackSettings !== undefined || updates.feedback_settings !== undefined) {
        const fbCfg = updates.feedbackSettings !== undefined ? updates.feedbackSettings : updates.feedback_settings;
        values.push(JSON.stringify(fbCfg && typeof fbCfg === 'object' ? fbCfg : {}));
        fields.push(`feedback_settings = $${values.length}::jsonb`);
      }
      if (updates.status !== undefined) {
        values.push(updates.status);
        fields.push(`status = $${values.length}`);
      }
      if (updates.deviceToken !== undefined) {
        values.push(updates.deviceToken);
        fields.push(`device_token = $${values.length}`);
      }
      if (updates.deviceLoginToken !== undefined || updates.device_login_token !== undefined) {
        values.push(updates.deviceLoginToken || updates.device_login_token || null);
        fields.push(`device_login_token = $${values.length}`);
      }
      if (updates.last_ping !== undefined || updates.lastPing !== undefined) {
        values.push(updates.last_ping || updates.lastPing);
        fields.push(`last_ping = $${values.length}`);
      }

      if (fields.length > 0) {
        fields.push(`updated_at = NOW()`);
        values.push(id);
        const sql = `UPDATE dispensers SET ${fields.join(', ')} WHERE id = $${values.length} RETURNING *`;
        const { rows } = await client.query(sql, values);
        if (rows[0]) {
          await this._recordOutbox(client, 'dispenser', id, 'UPDATE', rows[0]);
        }
      }

      if (updates.departments !== undefined && Array.isArray(updates.departments)) {
        await client.query('DELETE FROM dispenser_departments WHERE dispenser_id = $1', [id]);
        for (let i = 0; i < updates.departments.length; i++) {
          const deptId = typeof updates.departments[i] === 'object'
            ? updates.departments[i].id || updates.departments[i]._id
            : updates.departments[i];
          await client.query(
            `INSERT INTO dispenser_departments (dispenser_id, department_id, sort_order)
             VALUES ($1, $2, $3)`,
            [id, deptId, i]
          );
        }
      }

      this.invalidateDispenserCache(id);
      this.invalidateDispenserCache(current.dispenser_id);
      await client.query('COMMIT');
      return await this.getDispenserById(id);
    } catch (err) {
      await client.query('ROLLBACK');
      if (err && err.code === '23505') {
        const conflict = new Error('Dispenser ID already exists.');
        conflict.code = 'DISPENSER_ID_CONFLICT';
        conflict.status = 409;
        conflict.field = 'dispenserId';
        throw conflict;
      }
      throw err;
    } finally {
      client.release();
    }
  }

  async syncDispenserDepartments(dispenserId, departmentIds) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('DELETE FROM dispenser_departments WHERE dispenser_id = $1', [dispenserId]);
      if (departmentIds && departmentIds.length > 0) {
        for (let i = 0; i < departmentIds.length; i++) {
          const deptId = typeof departmentIds[i] === 'object'
            ? departmentIds[i].id || departmentIds[i]._id
            : departmentIds[i];
          await client.query(
            `INSERT INTO dispenser_departments (dispenser_id, department_id, sort_order)
             VALUES ($1, $2, $3)`,
            [dispenserId, deptId, i]
          );
        }
      }
      this.invalidateDispenserCache(dispenserId);
      await client.query('COMMIT');
      return true;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async deleteDispenser(id) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      // Soft-delete and invalidate the opaque login link so it cannot bind a new kiosk.
      const { rows } = await client.query(
        `UPDATE dispensers
         SET is_deleted = TRUE,
             enabled = FALSE,
             device_login_token = NULL,
             updated_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [id]
      );
      if (rows[0]) {
        await this._recordOutbox(client, 'dispenser', id, 'UPDATE', rows[0]);
        this.invalidateDispenserCache(rows[0].dispenser_id);
      }
      this.invalidateDispenserCache(id);
      const { rows: deviceUsers } = await client.query("SELECT username FROM users WHERE dispenser_id=$1", [id]);
      for (const deviceUser of deviceUsers) await this._retireDeletedDeviceUsername(client, deviceUser.username);
      await client.query('COMMIT');
      return true;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  // ==========================================
  // DISPLAYS
  // ==========================================

  getCachedDisplay(idOrDisplayId) {
    if (!idOrDisplayId) return null;
    const key = String(idOrDisplayId).trim().toUpperCase();
    const entry = this._displayCache.get(key);
    if (!entry) return null;
    if (Date.now() > entry.expiry || entry.display?.isDeleted || entry.display?.is_deleted) {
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
    if (display.viewToken) this._displayCache.set(String(display.viewToken).toUpperCase(), { display, expiry });
    if (display.view_token) this._displayCache.set(String(display.view_token).toUpperCase(), { display, expiry });
  }

  invalidateDisplayCache(idOrDisplayId) {
    if (idOrDisplayId) {
      const target = String(idOrDisplayId).trim().toUpperCase();
      this._displayCache.delete(target);
      for (const [k, val] of this._displayCache.entries()) {
        const d = val?.display;
        if (d && (
          String(d.id).toUpperCase() === target ||
          String(d._id).toUpperCase() === target ||
          String(d.displayId).toUpperCase() === target ||
          String(d.display_id).toUpperCase() === target ||
          String(d.viewToken || '').toUpperCase() === target ||
          String(d.view_token || '').toUpperCase() === target
        )) {
          this._displayCache.delete(k);
        }
      }
    } else {
      this._displayCache.clear();
    }
  }

  async getDisplays() {
    const sql = `
      SELECT disp.*,
             row_to_json(d.*) AS department,
             row_to_json(c.*) AS counter,
             COALESCE(
               json_agg(
                 json_build_object(
                   'id', dept.id,
                   '_id', dept.id,
                   'name', dept.name,
                   'code', dept.code,
                   'prefix', dept.prefix,
                   'active', dept.active
                 )
               ) FILTER (WHERE dept.id IS NOT NULL),
               '[]'::json
             ) AS departments,
             COALESCE(
               (SELECT json_agg(
                 json_build_object(
                   'id', cnt.id,
                   '_id', cnt.id,
                   'counter_number', cnt.counter_number,
                   'counterNumber', cnt.counter_number,
                   'name', cnt.name,
                   'status', cnt.status,
                   'enabled', cnt.enabled
                 )
               ) FROM display_counters dc2
                 JOIN counters cnt ON cnt.id = dc2.counter_id
                 WHERE dc2.display_id = disp.id AND cnt.is_deleted = FALSE),
               '[]'::json
             ) AS counters
      FROM displays disp
      LEFT JOIN departments d ON d.id = disp.department_id
      LEFT JOIN counters c ON c.id = disp.counter_id
      LEFT JOIN display_departments dd ON dd.display_id = disp.id
      LEFT JOIN departments dept ON dept.id = dd.department_id
      WHERE disp.is_deleted = FALSE
      GROUP BY disp.id, d.id, c.id
      ORDER BY disp.created_at ASC
    `;
    const { rows } = await this.pool.query(sql);
    return rows.map(normalizeRow);
  }

  /** Generate a cryptographically random opaque waiting-display view-link id. */
  generateDisplayViewToken() {
    return crypto.randomBytes(24).toString('base64url');
  }

  /**
   * Resolve a display by opaque view token only (no displayId fallback).
   */
  async getDisplayByViewToken(token) {
    if (!token || typeof token !== 'string') return null;
    const cleaned = token.trim();
    if (!cleaned || cleaned.length < 16 || cleaned.length > 128) return null;
    const { rows } = await this.pool.query(
      `SELECT id FROM displays
       WHERE view_token = $1 AND is_deleted = FALSE
       LIMIT 1`,
      [cleaned]
    );
    if (rows.length === 0) return null;
    return this.getDisplayById(rows[0].id);
  }

  /**
   * Rotate the opaque view-only link for a waiting display.
   * Preserves display UUID, display_id code, queue assignments, and settings.
   */
  async resetDisplayViewToken(displayId) {
    if (!displayId) return null;
    const newToken = this.generateDisplayViewToken();
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const { rows } = await client.query(
        `UPDATE displays
         SET view_token = $1, updated_at = NOW()
         WHERE id = $2 AND is_deleted = FALSE
         RETURNING *`,
        [newToken, displayId]
      );
      if (rows.length === 0) {
        await client.query('ROLLBACK');
        return null;
      }
      await this._recordOutbox(client, 'display', rows[0].id, 'UPDATE', rows[0]);
      await client.query('COMMIT');
      this.invalidateDisplayCache(rows[0].id);
      this.invalidateDisplayCache(rows[0].display_id);
      if (rows[0].view_token) this.invalidateDisplayCache(rows[0].view_token);
      return this.getDisplayById(rows[0].id);
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async getDisplayById(idOrDisplayId) {
    if (!idOrDisplayId) return null;
    const cached = this.getCachedDisplay(idOrDisplayId);
    if (cached) return cached;

    const key = String(idOrDisplayId).trim();
    const isUUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(key);
    // Preserve existing displayId / UUID links and also resolve stable opaque view tokens.
    let whereClause;
    if (isUUID || key.startsWith('mock-')) {
      whereClause = 'disp.id = $1';
    } else if (/^[A-Za-z0-9_-]{16,128}$/.test(key) && !/^[A-Z]+-\d+$/i.test(key)) {
      // Opaque view token (base64url / hex) — never fall through to another display code
      whereClause = 'disp.view_token = $1';
    } else {
      whereClause = '(UPPER(disp.display_id) = UPPER($1) OR disp.view_token = $1)';
    }

    const sql = `
      SELECT disp.*,
             row_to_json(d.*) AS department,
             row_to_json(c.*) AS counter,
             COALESCE(
               json_agg(
                 json_build_object(
                   'id', dept.id,
                   '_id', dept.id,
                   'name', dept.name,
                   'code', dept.code,
                   'prefix', dept.prefix,
                   'active', dept.active
                 )
               ) FILTER (WHERE dept.id IS NOT NULL),
               '[]'::json
             ) AS departments,
             COALESCE(
               (SELECT json_agg(
                 json_build_object(
                   'id', cnt.id,
                   '_id', cnt.id,
                   'counter_number', cnt.counter_number,
                   'counterNumber', cnt.counter_number,
                   'name', cnt.name,
                   'status', cnt.status,
                   'enabled', cnt.enabled
                 )
               ) FROM display_counters dc2
                 JOIN counters cnt ON cnt.id = dc2.counter_id
                 WHERE dc2.display_id = disp.id AND cnt.is_deleted = FALSE),
               '[]'::json
             ) AS counters
      FROM displays disp
      LEFT JOIN departments d ON d.id = disp.department_id
      LEFT JOIN counters c ON c.id = disp.counter_id
      LEFT JOIN display_departments dd ON dd.display_id = disp.id
      LEFT JOIN departments dept ON dept.id = dd.department_id
      WHERE ${whereClause} AND disp.is_deleted = FALSE
      GROUP BY disp.id, d.id, c.id
    `;
    const { rows } = await this.pool.query(sql, [key]);
    if (rows.length === 0) return null;
    const normalized = normalizeRow(rows[0]);
    this.setCachedDisplay(normalized);
    return normalized;
  }

  async isDisplayIdTaken(displayId) {
    if (!displayId) return false;
    const cleanId = String(displayId).toUpperCase().trim();
    const { rows } = await this.pool.query(
      'SELECT id, display_id, is_deleted FROM displays WHERE UPPER(display_id) = UPPER($1) LIMIT 1',
      [cleanId]
    );
    return rows.length > 0;
  }

  async generateUniqueDisplayId(prefix = 'WAIT') {
    const cleanPrefix = (prefix || 'WAIT').toUpperCase().trim();
    const { rows } = await this.pool.query(
      'SELECT UPPER(display_id) AS did FROM displays WHERE UPPER(display_id) LIKE $1',
      [`${cleanPrefix}-%`]
    );
    const existingNums = new Set();
    const regex = new RegExp(`^${cleanPrefix}-(\\d+)$`);
    for (const r of rows) {
      const m = r.did ? r.did.match(regex) : null;
      if (m) {
        existingNums.add(parseInt(m[1], 10));
      }
    }

    let nextNum = 1;
    while (existingNums.has(nextNum)) {
      nextNum++;
    }
    return `${cleanPrefix}-${String(nextNum).padStart(2, '0')}`;
  }

  async createDisplay(dispData) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      // Serializes concurrent display registrations using transaction-level advisory lock
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['qms_display_creation_lock']);

      let displayId = dispData.displayId ? String(dispData.displayId).toUpperCase().trim() : null;
      if (!displayId) {
        // Collision-safe automatic ID generation inside the locked transaction
        const prefix = (dispData.type === 'counter' ? 'COUNT' : 'WAIT');
        const { rows: allRows } = await client.query(
          'SELECT UPPER(display_id) AS did FROM displays WHERE UPPER(display_id) LIKE $1',
          [`${prefix}-%`]
        );
        const existingNums = new Set();
        const regex = new RegExp(`^${prefix}-(\\d+)$`);
        for (const r of allRows) {
          const m = r.did ? r.did.match(regex) : null;
          if (m) existingNums.add(parseInt(m[1], 10));
        }
        let nextNum = 1;
        while (existingNums.has(nextNum)) nextNum++;
        displayId = `${prefix}-${String(nextNum).padStart(2, '0')}`;
      } else {
        // Check if ID is already taken by any record (including soft-deleted)
        const { rows: dupRows } = await client.query(
          'SELECT id FROM displays WHERE UPPER(display_id) = UPPER($1) LIMIT 1',
          [displayId]
        );
        if (dupRows.length > 0) {
          const conflictErr = new Error('Display ID already exists');
          conflictErr.code = 'DISPLAY_ID_EXISTS';
          conflictErr.status = 409;
          throw conflictErr;
        }
      }

      const name = dispData.name ? dispData.name.trim() : `Waiting Screen (${displayId})`;
      const location = dispData.location || '';
      const type = dispData.type || 'waiting';
      const enabled = dispData.enabled !== undefined ? Boolean(dispData.enabled) : true;
      const active = dispData.active !== undefined ? Boolean(dispData.active) : true;
      const settings = dispData.settings || {};
      const departmentId = dispData.departmentId || dispData.department || null;
      const counterId = dispData.counterId || dispData.counter || null;
      const viewToken = dispData.viewToken || dispData.view_token || this.generateDisplayViewToken();

      const { rows } = await client.query(
        `INSERT INTO displays (display_id, name, location, type, enabled, active, settings, department_id, counter_id, view_token, status, last_ping)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'online', NOW())
         RETURNING *`,
        [displayId, name, location, type, enabled, active, JSON.stringify(settings), departmentId, counterId, viewToken]
      );
      const created = rows[0];

      if (dispData.departments && Array.isArray(dispData.departments)) {
        const rawDeptIds = dispData.departments.map(d => typeof d === 'object' ? (d.id || d._id) : d).filter(Boolean);
        const uniqueDeptIds = Array.from(new Set(rawDeptIds));
        for (let i = 0; i < uniqueDeptIds.length; i++) {
          await client.query(
            `INSERT INTO display_departments (display_id, department_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
            [created.id, uniqueDeptIds[i]]
          );
        }
      }

      if (dispData.counters && Array.isArray(dispData.counters)) {
        const rawCounterIds = dispData.counters.map(c => typeof c === 'object' ? (c.id || c._id) : c).filter(Boolean);
        const uniqueCounterIds = Array.from(new Set(rawCounterIds));
        for (let i = 0; i < uniqueCounterIds.length; i++) {
          await client.query(
            `INSERT INTO display_counters (display_id, counter_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
            [created.id, uniqueCounterIds[i]]
          );
        }
      }

      await this._recordOutbox(client, 'display', created.id, 'INSERT', created);
      await client.query('COMMIT');
      return await this.getDisplayById(created.id);
    } catch (err) {
      await client.query('ROLLBACK');
      if (err.code === '23505' || (err.message && err.message.includes('displays_display_id_key'))) {
        const conflictErr = new Error('Display ID already exists');
        conflictErr.code = 'DISPLAY_ID_EXISTS';
        conflictErr.status = 409;
        throw conflictErr;
      }
      throw err;
    } finally {
      client.release();
    }
  }

  async updateDisplay(id, updates) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const fields = [];
      const values = [];

      if (updates.displayId !== undefined || updates.display_id !== undefined) {
        const cleanDid = String(updates.displayId || updates.display_id).toUpperCase().trim();
        const { rows: dupRows } = await client.query(
          'SELECT id FROM displays WHERE UPPER(display_id) = UPPER($1) AND id != $2 LIMIT 1',
          [cleanDid, id]
        );
        if (dupRows.length > 0) {
          const conflictErr = new Error('Display ID already exists');
          conflictErr.code = 'DISPLAY_ID_EXISTS';
          conflictErr.status = 409;
          throw conflictErr;
        }
        values.push(cleanDid);
        fields.push(`display_id = $${values.length}`);
      }

      if (updates.name !== undefined) {
        values.push(updates.name.trim());
        fields.push(`name = $${values.length}`);
      }
      if (updates.location !== undefined) {
        values.push(updates.location);
        fields.push(`location = $${values.length}`);
      }
      if (updates.type !== undefined) {
        values.push(updates.type);
        fields.push(`type = $${values.length}`);
      }
      if (updates.enabled !== undefined) {
        values.push(Boolean(updates.enabled));
        fields.push(`enabled = $${values.length}`);
      }
      if (updates.active !== undefined) {
        values.push(Boolean(updates.active));
        fields.push(`active = $${values.length}`);
      }
      if (updates.settings !== undefined) {
        values.push(JSON.stringify(updates.settings));
        fields.push(`settings = $${values.length}`);
      }
      if (updates.departmentId !== undefined || updates.department !== undefined) {
        values.push(updates.departmentId || updates.department || null);
        fields.push(`department_id = $${values.length}`);
      }
      if (updates.counterId !== undefined || updates.counter !== undefined) {
        values.push(updates.counterId || updates.counter || null);
        fields.push(`counter_id = $${values.length}`);
      }
      if (updates.status !== undefined) {
        values.push(updates.status);
        fields.push(`status = $${values.length}`);
      }
      if (updates.last_ping !== undefined || updates.lastPing !== undefined) {
        values.push(updates.last_ping || updates.lastPing);
        fields.push(`last_ping = $${values.length}`);
      }

      if (fields.length > 0) {
        fields.push(`updated_at = NOW()`);
        values.push(id);
        const sql = `UPDATE displays SET ${fields.join(', ')} WHERE id = $${values.length} RETURNING *`;
        const { rows } = await client.query(sql, values);
        if (rows[0]) {
          await this._recordOutbox(client, 'display', id, 'UPDATE', rows[0]);
        }
      }

      if (updates.departments !== undefined && Array.isArray(updates.departments)) {
        await client.query('DELETE FROM display_departments WHERE display_id = $1', [id]);
        const rawDeptIds = updates.departments.map(d => typeof d === 'object' ? (d.id || d._id) : d).filter(Boolean);
        const uniqueDeptIds = Array.from(new Set(rawDeptIds));
        for (let i = 0; i < uniqueDeptIds.length; i++) {
          await client.query(
            `INSERT INTO display_departments (display_id, department_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
            [id, uniqueDeptIds[i]]
          );
        }
      }

      if (updates.counters !== undefined && Array.isArray(updates.counters)) {
        await client.query('DELETE FROM display_counters WHERE display_id = $1', [id]);
        const rawCounterIds = updates.counters.map(c => typeof c === 'object' ? (c.id || c._id) : c).filter(Boolean);
        const uniqueCounterIds = Array.from(new Set(rawCounterIds));
        for (let i = 0; i < uniqueCounterIds.length; i++) {
          await client.query(
            `INSERT INTO display_counters (display_id, counter_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
            [id, uniqueCounterIds[i]]
          );
        }
      }

      this.invalidateDisplayCache(id);
      await client.query('COMMIT');
      return await this.getDisplayById(id);
    } catch (err) {
      await client.query('ROLLBACK');
      if (err.code === '23505' || (err.message && err.message.includes('displays_display_id_key'))) {
        const conflictErr = new Error('Display ID already exists');
        conflictErr.code = 'DISPLAY_ID_EXISTS';
        conflictErr.status = 409;
        throw conflictErr;
      }
      throw err;
    } finally {
      client.release();
    }
  }

  async syncDisplayDepartments(displayId, departmentIds) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('DELETE FROM display_departments WHERE display_id = $1', [displayId]);
      if (departmentIds && departmentIds.length > 0) {
        for (let i = 0; i < departmentIds.length; i++) {
          const deptId = typeof departmentIds[i] === 'object'
            ? departmentIds[i].id || departmentIds[i]._id
            : departmentIds[i];
          await client.query(
            `INSERT INTO display_departments (display_id, department_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
            [displayId, deptId]
          );
        }
      }
      this.invalidateDisplayCache(displayId);
      await client.query('COMMIT');
      return true;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async syncDisplayCounters(displayId, counterIds) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('DELETE FROM display_counters WHERE display_id = $1', [displayId]);
      if (counterIds && counterIds.length > 0) {
        for (let i = 0; i < counterIds.length; i++) {
          const cId = typeof counterIds[i] === 'object'
            ? counterIds[i].id || counterIds[i]._id
            : counterIds[i];
          await client.query(
            `INSERT INTO display_counters (display_id, counter_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
            [displayId, cId]
          );
        }
      }
      this.invalidateDisplayCache(displayId);
      await client.query('COMMIT');
      return true;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async deleteDisplay(id) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      // Soft-delete and invalidate the opaque view link so it cannot bind another screen.
      const { rows } = await client.query(
        `UPDATE displays
         SET is_deleted = TRUE,
             enabled = FALSE,
             view_token = NULL,
             updated_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [id]
      );
      if (rows[0]) {
        await this._recordOutbox(client, 'display', id, 'UPDATE', rows[0]);
      }
      this.invalidateDisplayCache(id);
      if (rows[0] && rows[0].display_id) {
        this.invalidateDisplayCache(rows[0].display_id);
      }
      await client.query('COMMIT');
      return true;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  // ==========================================
  // USERS
  // ==========================================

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
    if (user.id) this._userCache.set(String(user.id).toLowerCase(), { user, expiry });
    if (user._id) this._userCache.set(String(user._id).toLowerCase(), { user, expiry });
    if (user.username) this._userCache.set(String(user.username).toLowerCase(), { user, expiry });
  }

  invalidateUserCache(idOrUsername) {
    if (idOrUsername) {
      this._userCache.delete(String(idOrUsername).trim().toLowerCase());
    } else {
      this._userCache.clear();
    }
  }

  async getUsers(filter = {}) {
    let sql = `
      SELECT u.*,
             row_to_json(c.*) AS counter,
             row_to_json(disp.*) AS dispenser,
             row_to_json(dept.*) AS department
      FROM users u
      LEFT JOIN counters c ON c.id = u.counter_id
      LEFT JOIN dispensers disp ON disp.id = u.dispenser_id
      LEFT JOIN departments dept ON dept.id = u.department_id
      WHERE u.is_deleted = FALSE
    `;
    const params = [];

    if (filter.role) {
      params.push(filter.role);
      sql += ` AND u.role = $${params.length}`;
    }
    if (filter.counterId || filter.counter) {
      params.push(filter.counterId || filter.counter);
      sql += ` AND u.counter_id = $${params.length}`;
    }
    if (filter.departmentId || filter.department) {
      params.push(filter.departmentId || filter.department);
      sql += ` AND u.department_id = $${params.length}`;
    }
    if (filter.isActive !== undefined) {
      params.push(Boolean(filter.isActive));
      sql += ` AND u.is_active = $${params.length}`;
    }
    if (filter.search) {
      params.push(`%${filter.search.trim()}%`);
      sql += ` AND u.username ILIKE $${params.length}`;
    }

    sql += ` ORDER BY u.username ASC`;

    const { rows } = await this.pool.query(sql, params);
    return rows.map(u => {
      const normalized = normalizeRow(u);
      delete normalized.password;
      return normalized;
    });
  }

  async getUserById(id, options = {}) {
    if (!id) return null;
    const isUUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);
    if (!isUUID && !String(id).startsWith('mock-') && !String(id).startsWith('user-')) {
      const byUsername = await this.getUserByUsername(id);
      if (byUsername) return byUsername;
    }

    if (!options?.skipCache) {
      const cached = this.getCachedUser(id);
      if (cached) return cached;
    }

    const sql = `
      SELECT u.*,
             row_to_json(c.*) AS counter,
             row_to_json(disp.*) AS dispenser,
             row_to_json(dept.*) AS department
      FROM users u
      LEFT JOIN counters c ON c.id = u.counter_id
      LEFT JOIN dispensers disp ON disp.id = u.dispenser_id
      LEFT JOIN departments dept ON dept.id = u.department_id
      WHERE u.id = $1
      LIMIT 1
    `;
    const { rows } = await this.pool.query(sql, [id]);
    if (rows.length === 0) return null;

    const normalized = normalizeRow(rows[0]);
    const perms = (rows[0].permissions && typeof rows[0].permissions === 'object') ? rows[0].permissions : {};
    normalized.token_version = typeof perms.token_version === 'number' ? perms.token_version : 1;
    normalized.token_valid_after = typeof perms.token_valid_after === 'number' ? perms.token_valid_after : 0;
    delete normalized.password;
    this.setCachedUser(normalized);
    return normalized;
  }

  async getUserByIdWithPassword(id) {
    if (!id) return null;
    const isUUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);
    if (!isUUID && !String(id).startsWith('mock-') && !String(id).startsWith('user-')) {
      const byUsername = await this.getUserByUsername(id);
      if (byUsername) return byUsername;
    }

    const sql = `
      SELECT u.*,
             row_to_json(c.*) AS counter,
             row_to_json(disp.*) AS dispenser,
             row_to_json(dept.*) AS department
      FROM users u
      LEFT JOIN counters c ON c.id = u.counter_id
      LEFT JOIN dispensers disp ON disp.id = u.dispenser_id
      LEFT JOIN departments dept ON dept.id = u.department_id
      WHERE u.id = $1
      LIMIT 1
    `;
    const { rows } = await this.pool.query(sql, [id]);
    if (rows.length === 0) return null;
    const normalized = normalizeRow(rows[0]);
    const perms = (rows[0].permissions && typeof rows[0].permissions === 'object') ? rows[0].permissions : {};
    normalized.token_version = typeof perms.token_version === 'number' ? perms.token_version : 1;
    normalized.token_valid_after = typeof perms.token_valid_after === 'number' ? perms.token_valid_after : 0;
    return normalized;
  }

  async getUserByUsername(username) {
    if (!username) return null;
    // Login secrets live only on users.password. Nested counter/dispenser
    // rows may carry a separate plaintext device column — never let that
    // collide with or replace the bcrypt hash used by authentication.
    const sql = `
      SELECT u.*,
             row_to_json(c.*) AS counter,
             row_to_json(disp.*) AS dispenser,
             row_to_json(dept.*) AS department
      FROM users u
      LEFT JOIN counters c ON c.id = u.counter_id
      LEFT JOIN dispensers disp ON disp.id = u.dispenser_id
      LEFT JOIN departments dept ON dept.id = u.department_id
      WHERE LOWER(u.username) = LOWER($1) AND u.is_deleted = FALSE
      LIMIT 1
    `;
    const { rows } = await this.pool.query(sql, [username.trim()]);
    if (rows.length === 0) return null;
    const loginHash = rows[0].password;
    const normalized = normalizeRow(rows[0]);
    normalized.password = loginHash;
    if (normalized.counter && typeof normalized.counter === 'object') {
      delete normalized.counter.password;
    }
    if (normalized.dispenser && typeof normalized.dispenser === 'object') {
      delete normalized.dispenser.password;
    }
    const perms = (rows[0].permissions && typeof rows[0].permissions === 'object') ? rows[0].permissions : {};
    normalized.token_version = typeof perms.token_version === 'number' ? perms.token_version : 1;
    normalized.token_valid_after = typeof perms.token_valid_after === 'number' ? perms.token_valid_after : 0;
    return normalized;
  }

  /** Username lookup including soft-deleted rows (hard UNIQUE covers all). */
  async getUserByUsernameIncludingDeleted(username) {
    if (!username) return null;
    const { rows } = await this.pool.query(
      `SELECT id, username, counter_id, is_deleted, is_active
       FROM users
       WHERE LOWER(username) = LOWER($1)
       LIMIT 1`,
      [String(username).trim()]
    );
    return rows.length > 0 ? normalizeRow(rows[0]) : null;
  }

  async createUser(userData) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const username = userData.username.trim();
      const password = userData.password;
      const role = userData.role || 'operator';
      const counterId = userData.counterId || userData.counter || null;
      const dispenserId = userData.dispenserId || userData.dispenser || null;
      const departmentId = userData.departmentId || userData.department || null;
      const rawPerms = (userData.permissions && typeof userData.permissions === 'object') ? { ...userData.permissions } : {};
      delete rawPerms.token_version;
      delete rawPerms.tokenVersion;
      delete rawPerms.token_valid_after;
      delete rawPerms.session_version;
      delete rawPerms.pwdVersion;
      const permissions = {
        ...rawPerms,
        token_version: 1,
        token_valid_after: Math.floor(Date.now() / 1000)
      };
      const isActive = userData.isActive !== undefined ? Boolean(userData.isActive) : true;

      const encPassword = userData.encryptedPassword || userData.encrypted_password || (userData.rawPassword ? credentialVault.encrypt(userData.rawPassword) : null);
      const { rows } = await client.query(
        `INSERT INTO users (username, password, encrypted_password, role, counter_id, dispenser_id, department_id, permissions, is_active, is_deleted, login_attempts)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, FALSE, 0)
         RETURNING *`,
        [username, password, encPassword, role, counterId, dispenserId, departmentId, JSON.stringify(permissions), isActive]
      );
      const created = rows[0];
      await this._recordOutbox(client, 'user', created.id, 'INSERT', created);
      await client.query('COMMIT');

      const normalized = normalizeRow(created);
      delete normalized.password;
      delete normalized.encrypted_password;
      delete normalized.encryptedPassword;
      this.setCachedUser(normalized);
      return normalized;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async updateUser(id, updates) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');

      // Dedicated transaction-scoped advisory lock for admin mutations to ensure strictly ordered, deadlock-free serialization
      await client.query('SELECT pg_advisory_xact_lock(74635241)');

      // 1. Lock target user row for update
      const { rows: userRows } = await client.query(
        'SELECT * FROM users WHERE id = $1 FOR UPDATE',
        [id]
      );
      if (userRows.length === 0) {
        await client.query('ROLLBACK');
        return null;
      }
      const currentUser = userRows[0];

      // 2. Last active admin protection with ordered row-level locking (demotion or deactivation)
      if (updates.isActive === false || updates.is_active === false || (updates.role && updates.role !== 'admin' && currentUser.role === 'admin')) {
        const adminRows = (await client.query(
          `SELECT id FROM users WHERE role = 'admin' AND is_active = TRUE AND is_deleted = FALSE ORDER BY id ASC FOR UPDATE`
        )).rows;
        const activeAdminIds = adminRows.map(r => String(r.id));
        if (activeAdminIds.includes(String(id)) && activeAdminIds.length <= 1) {
          const actionWord = (updates.role && updates.role !== 'admin') ? 'demote' : 'deactivate';
          const err = new Error(`Cannot ${actionWord} the last active administrator. At least one active administrator must remain.`);
          err.code = 'LAST_ADMIN_PROTECTED';
          err.status = 400;
          throw err;
        }
      }

      // 3. Clinical state guard with counter row-level locking
      // If operator is assigned to a counter and is being deactivated, reassigned, or role-changed away from counter:
      const assignedCounterId = currentUser.counter_id;
      const isDeactivating = (updates.isActive === false || updates.is_active === false);
      const isReassigningCounter = (updates.counterId !== undefined && updates.counterId !== null && String(updates.counterId) !== String(assignedCounterId)) ||
                                   (updates.counterId === null && assignedCounterId);
      const isRoleChangingAway = (updates.role && !['operator', 'counter', 'reception', 'admin'].includes(updates.role));

      if (assignedCounterId && (isDeactivating || isReassigningCounter || isRoleChangingAway)) {
        const { rows: counterRows } = await client.query(
          `SELECT c.*,
                  (SELECT COUNT(*) FROM tickets t
                   WHERE t.status = 'hold'
                     AND (
                       t.assigned_counter_id = c.id
                       OR (
                         SELECT a.counter_id FROM activities a
                         WHERE a.ticket_id = t.id AND a.action = 'TICKET_HELD'
                         ORDER BY a.created_at DESC LIMIT 1
                       ) = c.id
                     )
                  ) AS hold_count
           FROM counters c
           WHERE c.id = $1
           FOR UPDATE`,
          [assignedCounterId]
        );
        if (counterRows.length > 0) {
          const currentCounter = counterRows[0];
          const hasServingTicket = Boolean(currentCounter.current_ticket_id || currentCounter.status === 'busy' || currentCounter.status === 'serving');
          const holdCount = parseInt(currentCounter.hold_count || 0, 10);
          if (hasServingTicket) {
            const err = new Error(`Cannot modify, reassign, or deactivate operator while assigned Counter #${currentCounter.counter_number} is actively serving an applicant. Please complete or transfer the active ticket first.`);
            err.code = 'COUNTER_BUSY';
            err.status = 400;
            throw err;
          }
          if (holdCount > 0) {
            const err = new Error(`Cannot modify, reassign, or deactivate operator while assigned Counter #${currentCounter.counter_number} has ${holdCount} held ticket(s). Please resume, complete, or transfer held tickets first.`);
            err.code = 'COUNTER_HELD_TICKETS';
            err.status = 400;
            throw err;
          }
        }
      }

      // 4. Station Exclusivity: ensure target counter is not claimed by another active user
      if (updates.counterId && String(updates.counterId) !== String(assignedCounterId)) {
        const { rows: existingClaims } = await client.query(
          `SELECT u.username FROM users u
           WHERE u.counter_id = $1 AND u.id != $2 AND u.is_active = TRUE AND u.is_deleted = FALSE
           FOR SHARE`,
          [updates.counterId, id]
        );
        if (existingClaims.length > 0) {
          const err = new Error(`Counter station is already assigned to active operator '${existingClaims[0].username}'. Please reassign or detach that operator first.`);
          err.code = 'COUNTER_STATION_OCCUPIED';
          err.status = 400;
          throw err;
        }
      }

      // 5. Explicit security metadata preservation and session versioning
      const currentPerms = (currentUser.permissions && typeof currentUser.permissions === 'object') ? currentUser.permissions : {};
      const existingTokenVersion = typeof currentPerms.token_version === 'number' ? currentPerms.token_version : 1;
      const existingTokenValidAfter = typeof currentPerms.token_valid_after === 'number' ? currentPerms.token_valid_after : 0;

      const isPasswordReset = Boolean(updates.password !== undefined);
      const isRoleChange = Boolean(updates.role && updates.role !== currentUser.role);
      const isDeactivationEvent = Boolean((updates.isActive === false || updates.is_active === false) && (currentUser.is_active || currentUser.isActive));
      const bumpSecurityVersion = isPasswordReset || isRoleChange || isDeactivationEvent;

      const nextTokenVersion = bumpSecurityVersion ? existingTokenVersion + 1 : existingTokenVersion;
      const nextTokenValidAfter = bumpSecurityVersion ? Math.floor(Date.now() / 1000) : existingTokenValidAfter;

      // Extract and sanitize client-provided permissions payload (guarantee metadata cannot be overridden)
      let incomingPerms = updates.permissions !== undefined
        ? (typeof updates.permissions === 'object' && updates.permissions !== null ? { ...updates.permissions } : JSON.parse(updates.permissions || '{}'))
        : { ...currentPerms };

      // Explicit security boundary: STRIP any client-supplied security metadata
      delete incomingPerms.token_valid_after;
      delete incomingPerms.token_version;
      delete incomingPerms.tokenVersion;
      delete incomingPerms.session_version;
      delete incomingPerms.pwdVersion;

      updates.permissions = {
        ...incomingPerms,
        token_version: nextTokenVersion,
        token_valid_after: nextTokenValidAfter
      };

      const fields = [];
      const values = [];

      if (updates.username !== undefined) {
        values.push(updates.username.trim());
        fields.push(`username = $${values.length}`);
      }
      if (updates.password !== undefined) {
        values.push(updates.password);
        fields.push(`password = $${values.length}`);
      }
      if (updates.encryptedPassword !== undefined || updates.encrypted_password !== undefined) {
        values.push(updates.encryptedPassword || updates.encrypted_password || null);
        fields.push(`encrypted_password = $${values.length}`);
      } else if (updates.rawPassword !== undefined) {
        values.push(updates.rawPassword ? credentialVault.encrypt(updates.rawPassword) : null);
        fields.push(`encrypted_password = $${values.length}`);
      }
      if (updates.role !== undefined) {
        values.push(updates.role);
        fields.push(`role = $${values.length}`);
      }
      if (updates.counterId !== undefined || updates.counter !== undefined) {
        values.push(updates.counterId || updates.counter || null);
        fields.push(`counter_id = $${values.length}`);
      }
      if (updates.dispenserId !== undefined || updates.dispenser !== undefined) {
        values.push(updates.dispenserId || updates.dispenser || null);
        fields.push(`dispenser_id = $${values.length}`);
      }
      if (updates.departmentId !== undefined || updates.department !== undefined) {
        values.push(updates.departmentId || updates.department || null);
        fields.push(`department_id = $${values.length}`);
      }
      if (updates.permissions !== undefined) {
        values.push(JSON.stringify(updates.permissions));
        fields.push(`permissions = $${values.length}`);
      }
      if (updates.isActive !== undefined || updates.is_active !== undefined) {
        values.push(Boolean(updates.isActive !== undefined ? updates.isActive : updates.is_active));
        fields.push(`is_active = $${values.length}`);
      }
      if (updates.isDeleted !== undefined) {
        values.push(Boolean(updates.isDeleted));
        fields.push(`is_deleted = $${values.length}`);
      }
      if (updates.loginAttempts !== undefined) {
        values.push(parseInt(updates.loginAttempts, 10));
        fields.push(`login_attempts = $${values.length}`);
      }
      if (updates.lockUntil !== undefined) {
        values.push(updates.lockUntil);
        fields.push(`lock_until = $${values.length}`);
      }
      if (updates.lastLogin !== undefined) {
        values.push(updates.lastLogin);
        fields.push(`last_login = $${values.length}`);
      }
      if (updates.sessionExpiry !== undefined) {
        values.push(updates.sessionExpiry);
        fields.push(`session_expiry = $${values.length}`);
      }

      if (fields.length === 0) {
        await client.query('ROLLBACK');
        return await this.getUserById(id);
      }

      fields.push(`updated_at = NOW()`);
      values.push(id);

      const sql = `
        UPDATE users
        SET ${fields.join(', ')}
        WHERE id = $${values.length}
        RETURNING *
      `;
      const { rows } = await client.query(sql, values);
      const updated = rows[0];

      if (updated) {
        const encToSync = updates.encryptedPassword || updates.encrypted_password || (updates.rawPassword ? credentialVault.encrypt(updates.rawPassword) : null);
        if (encToSync) {
          const targetCounterId = currentUser.counter_id || updates.counterId;
          const targetDispenserId = currentUser.dispenser_id || updates.dispenserId;
          if (targetCounterId) {
            await client.query('UPDATE counters SET password = $1, updated_at = NOW() WHERE id = $2', [encToSync, targetCounterId]);
          }
          if (targetDispenserId) {
            await client.query('UPDATE dispensers SET password = $1, updated_at = NOW() WHERE id = $2', [encToSync, targetDispenserId]);
          }
        }

        // Revoke refresh tokens on deactivation, password reset, or role change
        if (updates.isActive === false || updates.is_active === false || updates.password || (updates.role && updates.role !== currentUser.role)) {
          await client.query('UPDATE user_refresh_tokens SET revoked_at = NOW() WHERE user_id = $1 AND revoked_at IS NULL', [id]);
        }
        await this._recordOutbox(client, 'user', updated.id, 'UPDATE', updated);
      }
      await client.query('COMMIT');

      this.invalidateUserCache(id);
      if (updates.username) this.invalidateUserCache(updates.username);

      return await this.getUserById(id);
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async deleteUser(id) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      
      // Dedicated transaction-scoped advisory lock for admin mutations to ensure strictly ordered, deadlock-free serialization
      await client.query('SELECT pg_advisory_xact_lock(74635241)');

      // 1. Lock target user row for update
      const { rows: userRows } = await client.query(
        'SELECT * FROM users WHERE id = $1 FOR UPDATE',
        [id]
      );
      if (userRows.length === 0) {
        await client.query('ROLLBACK');
        return false;
      }
      const currentUser = userRows[0];

      // 2. Last active admin protection with strictly ordered row-level locking
      if (currentUser.role === 'admin' && (currentUser.is_active || currentUser.isActive)) {
        const adminRows = (await client.query(
          `SELECT id FROM users WHERE role = 'admin' AND is_active = TRUE AND is_deleted = FALSE ORDER BY id ASC FOR UPDATE`
        )).rows;
        const activeAdminIds = adminRows.map(r => String(r.id));
        if (activeAdminIds.includes(String(id)) && activeAdminIds.length <= 1) {
          const err = new Error('Cannot delete the last active administrator. At least one active administrator must remain.');
          err.code = 'LAST_ADMIN_PROTECTED';
          err.status = 400;
          throw err;
        }
      }

      // 3. Clinical state guard with counter row-level locking
      if (currentUser.counter_id) {
        const { rows: counterRows } = await client.query(
          `SELECT c.*,
                  (SELECT COUNT(*) FROM tickets t
                   WHERE t.status = 'hold'
                     AND (
                       t.assigned_counter_id = c.id
                       OR (
                         SELECT a.counter_id FROM activities a
                         WHERE a.ticket_id = t.id AND a.action = 'TICKET_HELD'
                         ORDER BY a.created_at DESC LIMIT 1
                       ) = c.id
                     )
                  ) AS hold_count
           FROM counters c
           WHERE c.id = $1
           FOR UPDATE`,
          [currentUser.counter_id]
        );
        if (counterRows.length > 0) {
          const currentCounter = counterRows[0];
          const hasServingTicket = Boolean(currentCounter.current_ticket_id || currentCounter.status === 'busy' || currentCounter.status === 'serving');
          const holdCount = parseInt(currentCounter.hold_count || 0, 10);
          if (hasServingTicket) {
            const err = new Error(`Cannot delete operator while assigned Counter #${currentCounter.counter_number} is actively serving an applicant. Please complete or transfer the active ticket first.`);
            err.code = 'COUNTER_BUSY';
            err.status = 400;
            throw err;
          }
          if (holdCount > 0) {
            const err = new Error(`Cannot delete operator while assigned Counter #${currentCounter.counter_number} has ${holdCount} held ticket(s). Please resume, complete, or transfer held tickets first.`);
            err.code = 'COUNTER_HELD_TICKETS';
            err.status = 400;
            throw err;
          }
        }
      }

      const { rows } = await client.query(
        `UPDATE users SET is_active = FALSE, is_deleted = TRUE, counter_id = NULL, updated_at = NOW() WHERE id = $1 RETURNING *`,
        [id]
      );
      if (rows[0]) {
        await client.query('UPDATE user_refresh_tokens SET revoked_at = NOW() WHERE user_id = $1 AND revoked_at IS NULL', [id]);
        await this._recordOutbox(client, 'user', id, 'UPDATE', rows[0]);
      }
      this.invalidateUserCache(id);
      await client.query('COMMIT');
      return rows[0] ? normalizeRow(rows[0]) : null;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async addRefreshToken(userId, token, expiresAt, userAgent = null, ipAddress = null, familyId = null) {
    try {
      const { rows } = await this.pool.query(
        `INSERT INTO user_refresh_tokens (user_id, token, expires_at, user_agent, ip_address, family_id)
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING *`,
        [userId, token, expiresAt, userAgent, ipAddress, familyId]
      );

      // Prune old revoked or expired tokens, keeping latest 10
      await this.pool.query(
        `DELETE FROM user_refresh_tokens
         WHERE user_id = $1 AND (
           expires_at < NOW() OR (revoked_at IS NOT NULL AND revoked_at < NOW() - INTERVAL '7 days')
         ) AND id NOT IN (
           SELECT id FROM user_refresh_tokens
           WHERE user_id = $1
           ORDER BY created_at DESC
           LIMIT 10
         )`,
        [userId]
      );
      return rows[0] || null;
    } catch (e) {
      console.warn('⚠️ LocalDAL: addRefreshToken warning:', e.message);
      return null;
    }
  }

  async getRefreshTokenRecord(token) {
    try {
      const sql = `
        SELECT rt.*, u.username, u.role, u.is_active, u.is_deleted, u.counter_id, u.department_id, u.permissions
        FROM user_refresh_tokens rt
        JOIN users u ON u.id = rt.user_id
        WHERE rt.token = $1
        LIMIT 1
      `;
      const { rows } = await this.pool.query(sql, [token]);
      return rows.length > 0 ? rows[0] : null;
    } catch (e) {
      console.warn('⚠️ LocalDAL: getRefreshTokenRecord warning:', e.message);
      return null;
    }
  }

  async findUserByRefreshToken(token) {
    try {
      const sql = `
        SELECT u.*
        FROM user_refresh_tokens rt
        JOIN users u ON u.id = rt.user_id
        WHERE rt.token = $1
          AND rt.expires_at > NOW()
          AND rt.revoked_at IS NULL
          AND u.is_active = TRUE
          AND u.is_deleted = FALSE
        LIMIT 1
      `;
      const { rows } = await this.pool.query(sql, [token]);
      return rows.length > 0 ? normalizeRow(rows[0]) : null;
    } catch (e) {
      console.warn('⚠️ LocalDAL: findUserByRefreshToken warning:', e.message);
      return null;
    }
  }

  /**
   * Atomically rotate a refresh token with concurrency grace window and replay protection.
   * rotationProof is the client secret for this attempt. Its hash is stored on
   * the rotated row. Recovery of a lost response requires that same proof.
   * Returns { success, user, code, message, isGraceReplay, activeRefreshToken }
   */
  async rotateRefreshToken(oldToken, newToken, newExpiresAt, userAgent = null, ipAddress = null, graceSeconds = 30, rotationProof = null) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');

      // 1. Fetch token record with lock
      const checkSql = `
        SELECT rt.*, u.id as user_id, u.username, u.role, u.is_active, u.is_deleted, u.counter_id, u.department_id, u.permissions
        FROM user_refresh_tokens rt
        JOIN users u ON u.id = rt.user_id
        WHERE rt.token = $1
        FOR UPDATE OF rt
      `;
      const { rows } = await client.query(checkSql, [oldToken]);

      if (rows.length === 0) {
        await client.query('ROLLBACK');
        return { success: false, code: 'TOKEN_INVALID', message: 'Refresh token not found' };
      }

      const record = rows[0];

      // Check if session family was explicitly revoked
      if (record.family_id) {
        const famCheck = await client.query('SELECT 1 FROM revoked_session_families WHERE family_id = $1 LIMIT 1', [record.family_id]);
        if (famCheck.rows.length > 0) {
          await client.query('COMMIT');
          return { success: false, code: 'SESSION_REVOKED', message: 'Session has been logged out.' };
        }
      }

      // 2. Validate user account status
      if (record.is_active === false || record.is_deleted === true) {
        await client.query("UPDATE user_refresh_tokens SET revoked_at = NOW(), revocation_reason = 'user_disabled' WHERE user_id = $1 AND revoked_at IS NULL", [record.user_id]);
        await client.query('COMMIT');
        return { success: false, code: 'USER_DISABLED', message: 'Account is disabled or removed' };
      }

      // Check if session was revoked due to password change or security update
      const tokenValidAfter = record.permissions?.token_valid_after || 0;
      const tokenValidAfterMs = tokenValidAfter > 1000000000000 ? tokenValidAfter : (tokenValidAfter * 1000);
      if (tokenValidAfter && new Date(record.created_at).getTime() < tokenValidAfterMs) {
        await client.query('ROLLBACK');
        return { success: false, code: 'TOKEN_REVOKED', message: 'Session has been revoked due to password or security update' };
      }

      // 3. Check if already revoked
      if (record.revoked_at !== null) {
        // Explicitly revoked sessions are NEVER eligible for recovery
        if (record.revocation_reason === 'explicit_logout' || record.revocation_reason === 'security_update' || record.revocation_reason === 'logout_all' || record.revocation_reason === 'user_disabled') {
          await client.query('COMMIT');
          return { success: false, code: 'SESSION_REVOKED', message: 'Session has been explicitly logged out. Not eligible for recovery.' };
        }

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

        // Family sessions: a lost response may be retried while the replacement
        // is still the only active token. The caller must also present the
        // proof from the original attempt. The old token alone is rejected and
        // does not revoke the family. Once that replacement is rotated, an
        // older token is a replay and the family is revoked.
        if (record.family_id && record.revocation_reason === 'rotated') {
          const activeRes = await client.query(
            `SELECT token FROM user_refresh_tokens
             WHERE family_id = $1 AND revoked_at IS NULL AND expires_at > NOW()
             ORDER BY created_at DESC`,
            [record.family_id]
          );
          const predecessorRes = await client.query(
            `SELECT token FROM user_refresh_tokens
             WHERE family_id = $1 AND revocation_reason = 'rotated'
             ORDER BY COALESCE(revoked_at, created_at) DESC, created_at DESC
             LIMIT 1`,
            [record.family_id]
          );
          const isImmediatePredecessor = predecessorRes.rows[0] && predecessorRes.rows[0].token === oldToken;
          if (activeRes.rows.length === 1 && isImmediatePredecessor) {
            if (!refreshProofMatches(record.rotation_proof_hash, rotationProof)) {
              await client.query('COMMIT');
              return {
                success: false,
                code: 'REFRESH_PROOF_REQUIRED',
                message: 'The replacement can be recovered only with the original refresh attempt.'
              };
            }
            await client.query('COMMIT');
            return {
              success: true,
              user: userObj,
              isGraceReplay: true,
              activeRefreshToken: activeRes.rows[0].token
            };
          }
          if (activeRes.rows.length === 0 && isImmediatePredecessor) {
            await client.query('COMMIT');
            return { success: false, code: 'TOKEN_EXPIRED', message: 'Refresh token expired' };
          }
        } else if (!record.family_id && record.revocation_reason === 'rotated') {
          const diffSeconds = (Date.now() - new Date(record.revoked_at).getTime()) / 1000;
          if (diffSeconds <= graceSeconds) {
            const latestRes = await client.query(
              `SELECT token FROM user_refresh_tokens
               WHERE user_id = $1 AND revoked_at IS NULL AND expires_at > NOW()
               ORDER BY created_at DESC LIMIT 1`,
              [record.user_id]
            );
            await client.query('COMMIT');
            if (latestRes.rows.length === 0) {
              return { success: false, code: 'TOKEN_REVOKED', message: 'Session has been revoked. Please login again.' };
            }
            return {
              success: true,
              user: userObj,
              isGraceReplay: true,
              activeRefreshToken: latestRes.rows[0].token
            };
          }
        }

        console.warn(`🚨 SECURITY ALERT: Refresh token replay detected for user ${record.username} (family: ${record.family_id}). Revoking session family.`);
        if (record.family_id) {
          await client.query("UPDATE user_refresh_tokens SET revoked_at = NOW(), revocation_reason = 'replay_attack' WHERE family_id = $1", [record.family_id]);
          await client.query("INSERT INTO revoked_session_families (family_id, user_id, revoked_at, reason, expires_at) VALUES ($1, $2, NOW(), 'replay_attack', NOW() + INTERVAL '7 days') ON CONFLICT (family_id) DO NOTHING", [record.family_id, record.user_id]);
        } else {
          await client.query("UPDATE user_refresh_tokens SET revoked_at = NOW(), revocation_reason = 'replay_attack' WHERE user_id = $1 AND revoked_at IS NULL", [record.user_id]);
        }
        await client.query('COMMIT');
        return { success: false, code: 'SESSION_REVOKED', message: 'Token replay detected. Session revoked for security.' };
      }

      // 4. Check token expiration
      if (new Date(record.expires_at).getTime() <= Date.now()) {
        await client.query("UPDATE user_refresh_tokens SET revoked_at = NOW(), revocation_reason = 'expired' WHERE token = $1", [oldToken]);
        await client.query('COMMIT');
        return { success: false, code: 'TOKEN_EXPIRED', message: 'Refresh token expired' };
      }

      // 5. Normal atomic rotation: mark old token rotated, insert new token preserving family_id
      await client.query(
        "UPDATE user_refresh_tokens SET revoked_at = NOW(), revocation_reason = 'rotated', rotation_proof_hash = $2 WHERE token = $1",
        [oldToken, hashRefreshProof(rotationProof)]
      );
      await client.query(
        `INSERT INTO user_refresh_tokens (user_id, token, expires_at, user_agent, ip_address, family_id)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [record.user_id, newToken, newExpiresAt, userAgent, ipAddress, record.family_id]
      );

      await client.query('COMMIT');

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
      await client.query('ROLLBACK');
      console.error('❌ LocalDAL: rotateRefreshToken error:', err.message);
      return { success: false, code: 'SERVER_ERROR', message: 'Error rotating refresh token' };
    } finally {
      client.release();
    }
  }

  async revokeSessionFamily(familyId, userId = null, reason = 'explicit_logout') {
    if (!familyId) return;
    try {
      this._revokedFamilyCache.set(familyId, Date.now());
      await this.pool.query(
        "UPDATE user_refresh_tokens SET revoked_at = NOW(), revocation_reason = $2 WHERE family_id = $1",
        [familyId, reason]
      );
      await this.pool.query(
        `INSERT INTO revoked_session_families (family_id, user_id, revoked_at, reason, expires_at)
         VALUES ($1, $2, NOW(), $3, NOW() + INTERVAL '7 days')
         ON CONFLICT (family_id) DO UPDATE SET revoked_at = NOW(), reason = EXCLUDED.reason`,
        [familyId, userId, reason]
      );
    } catch (e) {
      console.warn('⚠️ LocalDAL: revokeSessionFamily warning:', e.message);
    }
  }

  async isFamilyRevoked(familyId) {
    if (!familyId) return false;
    if (this._revokedFamilyCache.has(familyId)) {
      return true;
    }
    try {
      const res = await this.pool.query(
        'SELECT 1 FROM revoked_session_families WHERE family_id = $1 LIMIT 1',
        [familyId]
      );
      if (res.rows.length > 0) {
        this._revokedFamilyCache.set(familyId, Date.now());
        return true;
      }
      return false;
    } catch (e) {
      return false;
    }
  }

  async revokeRefreshToken(token, reason = 'explicit_logout') {
    try {
      const rec = await this.getRefreshTokenRecord(token);
      if (rec && rec.family_id) {
        await this.revokeSessionFamily(rec.family_id, rec.user_id, reason);
      } else {
        await this.pool.query(
          "UPDATE user_refresh_tokens SET revoked_at = NOW(), revocation_reason = $2 WHERE token = $1",
          [token, reason]
        );
      }
    } catch (e) {
      console.warn('⚠️ LocalDAL: revokeRefreshToken warning:', e.message);
    }
  }

  async removeRefreshToken(token) {
    return this.revokeRefreshToken(token);
  }

  async revokeAllUserRefreshTokens(userId, reason = 'logout_all') {
    try {
      await this.pool.query(
        "UPDATE user_refresh_tokens SET revoked_at = NOW(), revocation_reason = $2 WHERE user_id = $1 AND revoked_at IS NULL",
        [userId, reason]
      );
      await this.pool.query(
        `INSERT INTO revoked_session_families (family_id, user_id, revoked_at, reason, expires_at)
         SELECT DISTINCT family_id, user_id, NOW(), $2, NOW() + INTERVAL '7 days'
         FROM user_refresh_tokens
         WHERE user_id = $1 AND family_id IS NOT NULL
         ON CONFLICT (family_id) DO UPDATE SET revoked_at = NOW(), reason = EXCLUDED.reason`,
        [userId, reason]
      );
    } catch (e) {
      console.warn('⚠️ LocalDAL: revokeAllUserRefreshTokens warning:', e.message);
    }
  }

  async cleanupExpiredRefreshTokens() {
    try {
      const result = await this.pool.query(
        `DELETE FROM user_refresh_tokens
         WHERE expires_at < NOW() - INTERVAL '30 days'
            OR (revoked_at IS NOT NULL AND revoked_at < NOW() - INTERVAL '7 days')`
      );
      return typeof result?.rowCount === 'number' ? result.rowCount : 0;
    } catch (e) {
      console.warn('⚠️ LocalDAL: cleanupExpiredRefreshTokens warning:', e.message);
      return 0;
    }
  }

  // ==========================================
  // SYSTEM SETTINGS
  // ==========================================

  async getSystemSettings(options = {}) {
    const bypassCache = Boolean(options && options.bypassCache);
    if (
      !bypassCache &&
      this._systemSettingsCache &&
      Date.now() - this._systemSettingsCacheAt < this._systemSettingsCacheTTL
    ) {
      return { ...this._systemSettingsCache };
    }
    // Prefer the most recently updated row so dual-seed installs remain deterministic
    const sql = `SELECT * FROM system_settings ORDER BY updated_at DESC NULLS LAST, created_at ASC LIMIT 1`;
    const { rows } = await this.pool.query(sql);
    if (!rows.length) return null;
    const settings = normalizeRow(rows[0]);
    // UI alias: hospitalContact maps to persisted phone column
    if (settings.hospitalContact === undefined && settings.phone !== undefined) {
      settings.hospitalContact = settings.phone;
    }
    this._systemSettingsCache = settings;
    this._systemSettingsCacheAt = Date.now();
    return { ...settings };
  }

  async upsertSystemSettings(settingsData) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const existing = await this.getSystemSettings({ bypassCache: true });

      const fields = [];
      const values = [];

      const pickScalar = (camel, snake) => {
        if (settingsData[camel] !== undefined) return settingsData[camel];
        if (settingsData[snake] !== undefined) return settingsData[snake];
        return undefined;
      };
      const pickJson = (camel, snake) => {
        const value = pickScalar(camel, snake);
        if (value === undefined) return undefined;
        return typeof value === 'string' ? value : JSON.stringify(value);
      };
      const phoneValue = pickScalar('phone', 'phone');
      const contactAlias = settingsData.hospitalContact !== undefined
        ? settingsData.hospitalContact
        : (settingsData.hospital_contact !== undefined ? settingsData.hospital_contact : undefined);

      const map = [
        ['hospital_name', pickScalar('hospitalName', 'hospital_name')],
        ['hospital_logo', pickScalar('hospitalLogo', 'hospital_logo')],
        ['hospital_tagline', pickScalar('hospitalTagline', 'hospital_tagline')],
        ['address', pickScalar('address', 'address')],
        ['phone', contactAlias !== undefined ? contactAlias : phoneValue],
        ['email', pickScalar('email', 'email')],
        ['website', pickScalar('website', 'website')],
        ['timezone', pickScalar('timezone', 'timezone')],
        ['is_setup_complete', settingsData.isSetupComplete !== undefined ? Boolean(settingsData.isSetupComplete) : (settingsData.is_setup_complete !== undefined ? Boolean(settingsData.is_setup_complete) : undefined)],
        ['language', pickScalar('language', 'language')],
        ['auto_call', settingsData.autoCall !== undefined ? Boolean(settingsData.autoCall) : (settingsData.auto_call !== undefined ? Boolean(settingsData.auto_call) : undefined)],
        ['sound_notifications', settingsData.soundNotifications !== undefined ? Boolean(settingsData.soundNotifications) : (settingsData.sound_notifications !== undefined ? Boolean(settingsData.sound_notifications) : undefined)],
        ['display_announcements', settingsData.displayAnnouncements !== undefined ? Boolean(settingsData.displayAnnouncements) : (settingsData.display_announcements !== undefined ? Boolean(settingsData.display_announcements) : undefined)],
        ['max_wait_time', (() => {
          const raw = pickScalar('maxWaitTime', 'max_wait_time');
          return raw !== undefined && raw !== null && raw !== '' ? parseInt(raw, 10) : undefined;
        })()],
        ['priority_rules', pickScalar('priorityRules', 'priority_rules')],
        ['themes', pickJson('themes', 'themes')],
        ['advertisements', pickJson('advertisements', 'advertisements')],
        ['waiting_screen', pickJson('waitingScreen', 'waiting_screen')],
        ['patient_counter_screen', pickJson('patientCounterScreen', 'patient_counter_screen')],
        ['dispenser_settings', pickJson('dispenserSettings', 'dispenser_settings')],
        ['counter_screen', pickJson('counterScreen', 'counter_screen')],
        ['individual_waiting', pickJson('individualWaiting', 'individual_waiting')],
        ['voice_settings', pickJson('voiceSettings', 'voice_settings')],
        ['backup_settings', pickJson('backupSettings', 'backup_settings')],
        ['feedback_settings', pickJson('feedbackSettings', 'feedback_settings')],
      ];

      for (const [col, val] of map) {
        if (val !== undefined) {
          values.push(val);
          fields.push(`${col} = $${values.length}`);
        }
      }

      let result;
      if (existing) {
        if (fields.length > 0) {
          fields.push(`updated_at = NOW()`);
          values.push(existing.id);
          const sql = `UPDATE system_settings SET ${fields.join(', ')} WHERE id = $${values.length} RETURNING *`;
          const { rows } = await client.query(sql, values);
          result = rows[0];
        } else {
          result = existing;
        }
      } else {
        const cols = [];
        const placeholders = [];
        const insertVals = [];
        for (const [col, val] of map) {
          if (val !== undefined) {
            cols.push(col);
            insertVals.push(val);
            placeholders.push(`$${insertVals.length}`);
          }
        }
        const sql = `INSERT INTO system_settings (${cols.join(', ')}) VALUES (${placeholders.join(', ')}) RETURNING *`;
        const { rows } = await client.query(sql, insertVals);
        result = rows[0];
      }

      if (result) {
        await this._recordOutbox(client, 'system_settings', result.id, 'UPDATE', result);
      }
      await client.query('COMMIT');
      const settings = normalizeRow(result);
      if (settings && settings.hospitalContact === undefined && settings.phone !== undefined) {
        settings.hospitalContact = settings.phone;
      }
      this._systemSettingsCache = settings;
      this._systemSettingsCacheAt = Date.now();
      return settings;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * Remove per-counter patient-screen theme overrides so every counter
   * follows the organization theme. Other waiting-screen settings stay.
   */
  async clearCounterPatientThemeOverrides() {
    const sql = `
      UPDATE counters
      SET waiting_screen_settings = COALESCE(waiting_screen_settings, '{}'::jsonb) - 'colorTheme',
          updated_at = NOW()
      WHERE jsonb_exists(COALESCE(waiting_screen_settings, '{}'::jsonb), 'colorTheme')
      RETURNING id
    `;
    const { rows } = await this.pool.query(sql);
    return rows;
  }

  /**
   * Database-Atomic Bootstrap Execution
   *
   * Executes initial administrator creation and system settings initialization
   * inside a single, database-atomic transaction protected by a shared advisory lock:
   * 1. Acquires database-level advisory lock pg_advisory_xact_lock(84729103)
   * 2. Checks current system_settings with FOR UPDATE
   *    - If is_setup_complete is already true, rolls back and throws SETUP_ALREADY_COMPLETED
   * 3. Checks users with FOR UPDATE
   *    - If any active admin already exists, rolls back and throws ADMIN_ALREADY_EXISTS
   * 4. Updates system_settings to is_setup_complete = true and persists hospitalInfo / queueSettings
   * 5. Inserts departments & counters if provided
   * 6. Inserts the initial administrator user
   * 7. Commits the transaction atomically
   * 8. Rolls back both operations if any error occurs
   */
  async completeInitialSetupAtomic({
    hospitalInfo,
    queueSettings,
    departments = [],
    counters = [],
    targetUsername,
    hashedPassword,
    adminPermissions
  }) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');

      // Shared database-level bootstrap lock across all backend processes
      await client.query('SELECT pg_advisory_xact_lock(84729103)');

      // Recheck persistent setup-completed state inside transaction
      const settingsCheck = await client.query(
        'SELECT id, is_setup_complete, hospital_name, themes FROM system_settings LIMIT 1 FOR UPDATE'
      );
      const existingSettings = settingsCheck.rows[0];
      if (existingSettings && Boolean(existingSettings.is_setup_complete)) {
        const err = new Error('System setup has already been completed. Initial administrator creation is permanently locked.');
        err.code = 'SETUP_ALREADY_COMPLETED';
        err.status = 403;
        throw err;
      }

      // Recheck administrator existence inside transaction
      const adminCheck = await client.query(
        "SELECT id FROM users WHERE role = 'admin' AND is_deleted = FALSE LIMIT 1 FOR UPDATE"
      );
      if (adminCheck.rows.length > 0) {
        const err = new Error('An administrator account already exists. Duplicate administrator creation is blocked.');
        err.code = 'ADMIN_ALREADY_EXISTS';
        err.status = 403;
        throw err;
      }

      // 1. Update/Upsert System Settings with is_setup_complete = true
      const fields = [
        'is_setup_complete = TRUE',
        'updated_at = NOW()'
      ];
      const values = [];

      if (hospitalInfo?.hospitalName) {
        values.push(hospitalInfo.hospitalName.trim());
        fields.push(`hospital_name = $${values.length}`);
      }
      if (hospitalInfo?.hospitalLogo !== undefined) {
        values.push(hospitalInfo.hospitalLogo);
        fields.push(`hospital_logo = $${values.length}`);
      }
      if (hospitalInfo?.address !== undefined) {
        values.push(hospitalInfo.address);
        fields.push(`address = $${values.length}`);
      }
      if (hospitalInfo?.phone !== undefined) {
        values.push(hospitalInfo.phone);
        fields.push(`phone = $${values.length}`);
      }
      if (hospitalInfo?.email !== undefined) {
        values.push(hospitalInfo.email);
        fields.push(`email = $${values.length}`);
      }
      if (hospitalInfo?.website !== undefined) {
        values.push(hospitalInfo.website);
        fields.push(`website = $${values.length}`);
      }

      if (queueSettings) {
        if (queueSettings.maxWaitTime !== undefined) {
          values.push(parseInt(queueSettings.maxWaitTime, 10));
          fields.push(`max_wait_time = $${values.length}`);
        }
        if (queueSettings.autoCall !== undefined) {
          values.push(Boolean(queueSettings.autoCall));
          fields.push(`auto_call = $${values.length}`);
        }
        if (queueSettings.soundNotifications !== undefined) {
          values.push(Boolean(queueSettings.soundNotifications));
          fields.push(`sound_notifications = $${values.length}`);
        }
        if (queueSettings.displayAnnouncements !== undefined) {
          values.push(Boolean(queueSettings.displayAnnouncements));
          fields.push(`display_announcements = $${values.length}`);
        }
        if (queueSettings.priorityRules !== undefined) {
          values.push(queueSettings.priorityRules);
          fields.push(`priority_rules = $${values.length}`);
        }
        if (queueSettings.language !== undefined) {
          values.push(queueSettings.language);
          fields.push(`language = $${values.length}`);
        }
        if (queueSettings.welcomeMessage) {
          values.push(JSON.stringify({ welcomeMessage: queueSettings.welcomeMessage }));
          fields.push(`dispenser_settings = $${values.length}`);
        }
      }

      let updatedSettingsRow;
      if (existingSettings) {
        values.push(existingSettings.id);
        const updateSql = `UPDATE system_settings SET ${fields.join(', ')} WHERE id = $${values.length} RETURNING *`;
        const { rows } = await client.query(updateSql, values);
        updatedSettingsRow = rows[0];
      } else {
        const insertCols = ['is_setup_complete', 'hospital_name'];
        const insertVals = [true, hospitalInfo?.hospitalName?.trim() || 'Queue Management System'];
        const insertPlaceholders = ['$1', '$2'];
        const insertSql = `INSERT INTO system_settings (${insertCols.join(', ')}) VALUES (${insertPlaceholders.join(', ')}) RETURNING *`;
        const { rows } = await client.query(insertSql, insertVals);
        updatedSettingsRow = rows[0];
      }
      this.invalidateSystemSettingsCache();

      // 2. Departments and Counters if provided
      if (Array.isArray(departments) && departments.length > 0) {
        for (const deptData of departments) {
          if (!deptData.name || !deptData.code) continue;
          const codeUpper = deptData.code.trim().toUpperCase();
          const { rows: existingDepts } = await client.query(
            'SELECT id FROM departments WHERE UPPER(code) = $1 LIMIT 1',
            [codeUpper]
          );
          if (existingDepts.length === 0) {
            const prefix = (deptData.prefix || codeUpper.substring(0, 3)).trim().toUpperCase();
            await client.query(
              `INSERT INTO departments (name, code, prefix, estimated_wait_time, active, created_at, updated_at)
               VALUES ($1, $2, $3, $4, TRUE, NOW(), NOW())`,
              [deptData.name.trim(), codeUpper, prefix, deptData.estimatedWaitTime || 15]
            );
          }
        }
      }

      if (Array.isArray(counters) && counters.length > 0) {
        for (const counterData of counters) {
          const counterNum = parseInt(counterData.counterNumber, 10);
          if (!counterNum) continue;
          let deptId = counterData.departmentId;
          if (!deptId && counterData.departmentCode) {
            const { rows: dRows } = await client.query(
              'SELECT id FROM departments WHERE UPPER(code) = $1 LIMIT 1',
              [counterData.departmentCode.trim().toUpperCase()]
            );
            if (dRows.length > 0) deptId = dRows[0].id;
          }
          if (!deptId) {
            const { rows: dRows } = await client.query(
              'SELECT id FROM departments WHERE active = TRUE ORDER BY created_at ASC LIMIT 1'
            );
            if (dRows.length > 0) deptId = dRows[0].id;
          }
          if (deptId) {
            const { rows: existingCounters } = await client.query(
              'SELECT id FROM counters WHERE counter_number = $1 AND department_id = $2 LIMIT 1',
              [counterNum, deptId]
            );
            if (existingCounters.length === 0) {
              await client.query(
                `INSERT INTO counters (counter_number, name, department_id, type, status, is_deleted, created_at, updated_at)
                 VALUES ($1, $2, $3, $4, 'active', FALSE, NOW(), NOW())`,
                [counterNum, counterData.name || `Counter ${counterNum}`, deptId, counterData.type || 'department']
              );
            }
          }
        }
      }

      // 3. Insert Initial Administrator User
      const defaultPerms = {
        canGenerateTickets: true,
        canCallTokens: true,
        canManageCounters: true,
        canViewReports: true,
        canManageUsers: true,
        canManageSettings: true,
        canManageAutoCall: true,
        canManageSmartSystem: true,
        canManageAudio: true,
        canManageQueues: true,
        token_version: 1,
        token_valid_after: Math.floor(Date.now() / 1000)
      };

      const finalPerms = adminPermissions || defaultPerms;

      const userInsertSql = `
        INSERT INTO users (
          username, password, role, is_active, is_deleted, permissions, login_attempts, created_at, updated_at
        ) VALUES (
          $1, $2, 'admin', TRUE, FALSE, $3, 0, NOW(), NOW()
        ) RETURNING *
      `;
      const { rows: userRows } = await client.query(userInsertSql, [
        targetUsername,
        hashedPassword,
        JSON.stringify(finalPerms)
      ]);
      const createdAdmin = userRows[0];

      await client.query('COMMIT');

      const normalizedAdmin = normalizeRow(createdAdmin);
      delete normalizedAdmin.password;
      this.setCachedUser(normalizedAdmin);

      return {
        settings: normalizeRow(updatedSettingsRow),
        adminUser: normalizedAdmin
      };
    } catch (err) {
      try { await client.query('ROLLBACK'); } catch (_) {}
      throw err;
    } finally {
      client.release();
    }
  }

  // ==========================================
  // ACTIVITIES (AUDIT LOGS)
  // ==========================================

  async getActivities(limit = 50) {
    const sql = `
      SELECT a.*,
             row_to_json(t.*) AS ticket,
             row_to_json(c.*) AS counter,
             row_to_json(d.*) AS department
      FROM activities a
      LEFT JOIN tickets t ON t.id = a.ticket_id
      LEFT JOIN counters c ON c.id = a.counter_id
      LEFT JOIN departments d ON d.id = a.department_id
      ORDER BY a.timestamp DESC
      LIMIT $1
    `;
    const { rows } = await this.pool.query(sql, [parseInt(limit, 10)]);
    return rows.map(normalizeRow);
  }

  async createActivity({ action, ticket, ticketId, counter, counterId, department, departmentId, user, userId, details, metadata }) {
    try {
      const payload = [
        action,
        ticketId || ticket || null,
        counterId || counter || null,
        departmentId || department || null,
        userId || null,
        typeof user === 'string' ? user : (user?.username || 'system'),
        details || '',
        JSON.stringify(metadata || {})
      ];

      const sql = `
        INSERT INTO activities (action, ticket_id, counter_id, department_id, user_id, "user", details, metadata, timestamp)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW())
        RETURNING *
      `;
      const { rows } = await this.pool.query(sql, payload);
      return rows[0] ? normalizeRow(rows[0]) : null;
    } catch (err) {
      console.error('⚠️ LocalDAL: Activity log write error:', err.message);
      return null;
    }
  }

  // ==========================================
  // RESET & QUEUE MAINTENANCE
  // ==========================================

  async resetTicketNumbers() {
    throw new Error('Destructive ticket reset is disabled. Use Clear Pending Tickets; reporting history must be preserved.');
  }

  async resetSystem() {
    return await this.resetTicketNumbers();
  }

  async getTicketResetPreview() {
    const { rows: ticketCounts } = await this.pool.query(`
      SELECT 
        COUNT(*)::int AS total_tickets,
        COUNT(CASE WHEN status IN ('waiting', 'called', 'serving') THEN 1 END)::int AS active_tickets,
        COUNT(CASE WHEN status = 'waiting' THEN 1 END)::int AS waiting_tickets,
        COUNT(CASE WHEN status = 'called' THEN 1 END)::int AS called_tickets,
        COUNT(CASE WHEN status = 'serving' THEN 1 END)::int AS serving_tickets,
        COUNT(CASE WHEN status = 'hold' THEN 1 END)::int AS held_tickets,
        COUNT(CASE WHEN status = 'completed' THEN 1 END)::int AS completed_tickets,
        COUNT(CASE WHEN status = 'skipped' THEN 1 END)::int AS skipped_tickets,
        COUNT(CASE WHEN status = 'cancelled' THEN 1 END)::int AS cancelled_tickets,
        COUNT(CASE WHEN status = 'transferred' THEN 1 END)::int AS transferred_tickets
      FROM tickets
    `);

    const { rows: deptCounts } = await this.pool.query(
      'SELECT COUNT(*)::int AS total_departments FROM departments WHERE active = TRUE'
    );

    const { rows: counterCounts } = await this.pool.query(
      'SELECT COUNT(*)::int AS total_counters, COUNT(CASE WHEN current_ticket_id IS NOT NULL THEN 1 END)::int AS counters_with_tickets FROM counters WHERE is_deleted = FALSE'
    );

    const tc = ticketCounts[0] || {};
    return {
      totalTickets: tc.total_tickets || 0,
      activeTickets: tc.active_tickets || 0,
      waitingTickets: tc.waiting_tickets || 0,
      calledTickets: tc.called_tickets || 0,
      servingTickets: tc.serving_tickets || 0,
      heldTickets: tc.held_tickets || 0,
      completedTickets: tc.completed_tickets || 0,
      skippedTickets: tc.skipped_tickets || 0,
      cancelledTickets: tc.cancelled_tickets || 0,
      transferredTickets: tc.transferred_tickets || 0,
      departmentsCount: deptCounts[0]?.total_departments || 0,
      countersCount: counterCounts[0]?.total_counters || 0,
      countersWithTicketsCount: counterCounts[0]?.counters_with_tickets || 0
    };
  }

  async getIdempotentReset(requestId) {
    if (!requestId) return null;
    try {
      const { rows } = await this.pool.query(
        'SELECT * FROM ticket_reset_idempotency WHERE request_id = $1',
        [requestId]
      );
      return rows[0] || null;
    } catch (err) {
      return null;
    }
  }

  async resetAllTickets({ adminId, adminUsername, adminName, requestId, createBackup = false, backupFile, backupChecksum, responsePayload } = {}) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');

      // Bounded wait timeouts to guarantee no indefinite deadlock
      await client.query("SET LOCAL lock_timeout = '5s'");
      await client.query("SET LOCAL statement_timeout = '30s'");

      // 1. Database-backed maintenance serialization:
      // Acquire exclusive transaction advisory lock
      await client.query("SELECT pg_advisory_xact_lock(hashtext('qms_queue_maintenance_lock'))");

      // 2. In-Transaction Idempotency Guard (Lock & check inside transaction to prevent duplicate races)
      if (requestId) {
        const { rows: existingRows } = await client.query(
          'SELECT * FROM ticket_reset_idempotency WHERE request_id = $1 FOR UPDATE',
          [requestId]
        );
        if (existingRows.length > 0) {
          const existing = existingRows[0];
          if (existing.status === 'completed') {
            await client.query('ROLLBACK');
            const payload = typeof existing.response_payload === 'string'
              ? JSON.parse(existing.response_payload)
              : (existing.response_payload || {});
            return {
              isIdempotentReplay: true,
              cachedPayload: payload,
              completedAt: existing.completed_at
            };
          }
          if (existing.status === 'in_progress') {
            await client.query('ROLLBACK');
            const conflictErr = new Error('A reset operation with this request ID is currently running.');
            conflictErr.code = 'RESET_ALREADY_IN_PROGRESS';
            conflictErr.status = 409;
            throw conflictErr;
          }
        }
        await client.query(`
          INSERT INTO ticket_reset_idempotency (request_id, admin_id, admin_username, status, created_at)
          VALUES ($1, $2, $3, 'in_progress', NOW())
          ON CONFLICT (request_id) DO NOTHING
        `, [requestId, adminId, adminUsername || 'admin']);
      }

      // 3. Acquire table-level locks in consistent global order: counters, departments, tickets, temporary_call_requests
      await client.query("LOCK TABLE counters, departments IN SHARE ROW EXCLUSIVE MODE");
      await client.query("LOCK TABLE tickets, temporary_call_requests IN ACCESS EXCLUSIVE MODE");

      // Mark maintenance active in queue_maintenance_state
      try {
        await client.query(`
          UPDATE queue_maintenance_state 
          SET is_maintenance_active = TRUE, operation = 'RESET_ALL_TICKETS', started_at = NOW(), started_by = $1, updated_at = NOW()
          WHERE id = 1
        `, [adminUsername || 'admin']);
      } catch (_) {}

      // 4. Coordinated In-Lock Pre-Execution Backup
      // When requested, the backup snapshot is captured strictly while holding ACCESS EXCLUSIVE
      // table locks, guaranteeing that zero tickets can be inserted/altered between backup and delete.
      let activeBackupResult = null;
      if (createBackup) {
        const backupHelper = require('../utils/backupHelper');
        activeBackupResult = await backupHelper.createAndVerifyPreResetBackup({
          dal: this,
          dbConnection: client,
          adminUser: { id: adminId, username: adminUsername }
        });
      }

      const effectiveBackupFile = activeBackupResult?.filename || backupFile;
      const effectiveBackupChecksum = activeBackupResult?.checksum || backupChecksum;

      // Suppress individual trigger outbox rows during bulk delete to avoid outbox flooding
      await client.query("SET LOCAL hospital_qms.suppress_outbox = 'on'");

      // Count existing tickets before deletion
      const { rows: countRows } = await client.query('SELECT COUNT(*)::int AS total FROM tickets');
      const ticketsCleared = countRows[0]?.total || 0;

      // 5. Local cleanup in foreign-key dependency order:
      // a. Release current tickets from counters; PRESERVE break/paused/offline/disabled states!
      // Only transition counters that were actively busy/serving with a ticket to 'active'
      const { rowCount: countersReset } = await client.query(`
        UPDATE counters
        SET current_ticket_id = NULL,
            status = CASE 
              WHEN NOT enabled THEN 'disabled' 
              WHEN current_ticket_id IS NOT NULL AND status IN ('busy', 'serving') THEN 'active' 
              ELSE status 
            END,
            tickets_served_today = 0,
            updated_at = NOW()
      `);

      // b. Clear operational temporary call requests
      const { rowCount: callRequestsCleared } = await client.query('DELETE FROM temporary_call_requests');

      // c. Break self-referential foreign keys in tickets
      await client.query(`
        UPDATE tickets 
        SET transferred_from_id = NULL, original_ticket_id = NULL 
        WHERE transferred_from_id IS NOT NULL OR original_ticket_id IS NOT NULL
      `);

      // d. Atomically delete all tickets across all departments
      await client.query('DELETE FROM tickets');

      // e. Reset department sequences so next ticket starts at 001 with existing prefix
      const { rowCount: deptsReset } = await client.query(`
        UPDATE departments
        SET current_sequence = 0,
            sequence_date = ((NOW() AT TIME ZONE 'Asia/Karachi')::DATE),
            updated_at = NOW()
      `);

      // f. M2.4-B-R1: Transactional Outbox Durability Preservation
      // Historical ticket outbox entries are PRESERVED (never deleted) to uphold immutable
      // event sourcing and auditability guarantees for Head Office Portal (ingested_events).
      // Pre-reset tickets are cleanly fenced in cloud projections via reset_boundary_at in
      // sequence.global_reset without destructive local outbox truncation.
      const outboxTicketsCleared = 0;

      // g. Queue durable scoped cloud cleanup outbox record for syncService to process/retry
      let hospitalId = null;
      let branchUuid = null;
      try {
        const { rows: settingsRows } = await client.query('SELECT hospital_id, branch_uuid FROM system_settings LIMIT 1');
        if (settingsRows.length > 0) {
          hospitalId = settingsRows[0].hospital_id;
          branchUuid = settingsRows[0].branch_uuid;
        }
      } catch (_) {}

      const resetTimestamp = new Date().toISOString();
      await client.query(`
        INSERT INTO sync_outbox (entity_type, entity_id, operation, payload, created_at)
        VALUES ('system_settings', $1, 'RESET_ALL_TICKETS', $2, NOW())
      `, [
        adminId || '00000000-0000-0000-0000-000000000000',
        JSON.stringify({
          resetAt: resetTimestamp,
          reset_boundary_at: resetTimestamp,
          adminId: adminId || null,
          adminUsername: adminUsername || 'admin',
          reset_by: adminUsername || 'admin',
          reset_reason: 'Reset All Tickets manual administrative action',
          scope: 'ALL_DEPARTMENTS',
          ticketsCleared,
          hospitalId,
          branchUuid
        })
      ]);

      // h. Record audit event in activities table (without credentials)
      await client.query(`
        INSERT INTO activities (action, user_id, "user", user_name, details, metadata, timestamp)
        VALUES ($1, $2, $3, $4, $5, $6, NOW())
      `, [
        'RESET_ALL_TICKETS',
        adminId || null,
        adminUsername || 'admin',
        adminName || adminUsername || 'Administrator',
        `Administrator "${adminUsername || 'admin'}" performed Reset All Tickets. Scope: all departments (${deptsReset}), counters released (${countersReset}), tickets cleared (${ticketsCleared}). Backup: ${effectiveBackupFile || 'None'}. Outcome: SUCCESS.`,
        JSON.stringify({
          adminId: adminId || null,
          adminUsername: adminUsername || 'admin',
          scope: 'ALL_DEPARTMENTS',
          ticketsCleared,
          departmentsReset: deptsReset,
          countersReset,
          callRequestsCleared,
          outboxTicketsCleared,
          backupFile: effectiveBackupFile || null,
          backupChecksum: effectiveBackupChecksum || null,
          outcome: 'SUCCESS',
          timestamp: resetTimestamp
        })
      ]);

      // Clear maintenance flag before commit
      try {
        await client.query(`
          UPDATE queue_maintenance_state 
          SET is_maintenance_active = FALSE, updated_at = NOW()
          WHERE id = 1
        `);
      } catch (_) {}

      // i. Store idempotency record as completed
      const finalPayload = {
        ...(responsePayload || {}),
        ticketsCleared,
        departmentsReset: deptsReset,
        countersReset,
        backup: activeBackupResult || (responsePayload?.backup || null)
      };

      if (requestId) {
        try {
          await client.query(`
            INSERT INTO ticket_reset_idempotency (
              request_id, admin_id, admin_username, status, tickets_cleared, departments_reset, counters_reset, backup_file, backup_checksum, response_payload, completed_at
            ) VALUES ($1, $2, $3, 'completed', $4, $5, $6, $7, $8, $9, NOW())
            ON CONFLICT (request_id) DO UPDATE SET
              status = 'completed',
              tickets_cleared = EXCLUDED.tickets_cleared,
              departments_reset = EXCLUDED.departments_reset,
              counters_reset = EXCLUDED.counters_reset,
              backup_file = EXCLUDED.backup_file,
              backup_checksum = EXCLUDED.backup_checksum,
              response_payload = EXCLUDED.response_payload,
              completed_at = NOW()
          `, [
            requestId,
            adminId,
            adminUsername,
            ticketsCleared,
            deptsReset,
            countersReset,
            effectiveBackupFile,
            effectiveBackupChecksum,
            JSON.stringify(finalPayload)
          ]);
        } catch (idempErr) {
          console.warn('⚠️ Could not record reset idempotency entry:', idempErr.message);
        }
      }

      await client.query('COMMIT');
      return {
        success: true,
        ticketsCleared,
        departmentsReset: deptsReset,
        countersReset,
        callRequestsCleared,
        outboxTicketsCleared,
        backupResult: activeBackupResult
      };
    } catch (err) {
      await client.query('ROLLBACK');
      try {
        await this.pool.query("UPDATE queue_maintenance_state SET is_maintenance_active = FALSE, updated_at = NOW() WHERE id = 1");
      } catch (_) {}
      throw err;
    } finally {
      client.release();
    }
  }

  async deleteAllData() {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('DELETE FROM tickets');
      await client.query('DELETE FROM temporary_call_requests');
      await client.query('DELETE FROM activities');
      await client.query('DELETE FROM dispenser_departments');
      await client.query('DELETE FROM display_departments');
      await client.query('DELETE FROM display_counters');
      await client.query('DELETE FROM counters');
      await client.query('DELETE FROM departments');
      await client.query('DELETE FROM displays');
      await client.query('DELETE FROM dispensers');
      await client.query('COMMIT');
      return true;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async performDailyQueueReset(options = {}) {
    try {
      const now = options.now instanceof Date ? options.now : new Date();
      const branchTz = options.timeZone || (await resolveBranchTimezoneFromPool(this.pool));
      const bounds = getTodayBounds(branchTz, now);
      const todayStart = bounds.startISO;
      const todayLocal = bounds.todayDateStr;
      console.log(`🧹 LocalDAL: Running Daily Queue Maintenance (TZ: ${branchTz}, Today: ${todayLocal}, Start: ${todayStart})...`);

      // Detect Migration 051 reset-metadata columns outside transaction (safe on pre-051 DBs)
      const { rows: metaColRows } = await this.pool.query(
        `SELECT COUNT(*)::int AS cnt
         FROM information_schema.columns
         WHERE table_schema = 'public'
           AND table_name = 'departments'
           AND column_name IN ('last_sequence_reset_at', 'last_sequence_reset_type')`
      );
      const has051MetadataCols = (metaColRows[0]?.cnt || 0) === 2;

      const client = await this.pool.connect();
      let rolledOverCount = 0;
      try {
        await client.query('BEGIN');
        await client.query("SELECT pg_advisory_xact_lock_shared(hashtext('qms_queue_maintenance_lock'))");

        // Reset counter daily served totals for the new day
        await client.query(
          `UPDATE counters
           SET tickets_served_today = 0, updated_at = NOW()
           WHERE last_activity < $1`,
          [todayStart]
        );

        // Clear counter assignment ONLY if the ticket is already completed, skipped, or cancelled.
        // Active tickets (serving, called, waiting, hold) are strictly preserved across midnight!
        await client.query(
          `UPDATE counters c
           SET current_ticket_id = NULL,
               status = CASE WHEN c.enabled THEN 'active' ELSE 'disabled' END,
               updated_at = NOW()
           WHERE c.current_ticket_id IN (
             SELECT t.id FROM tickets t
             WHERE t.status IN ('completed', 'skipped', 'cancelled')
           )`
        );

        // 3. Department sequence preservation & branch-local new day alignment
        const { rows: depts } = await client.query(`
          SELECT d.id, d.name, d.prefix, d.current_sequence, d.sequence_date,
                 TO_CHAR(d.sequence_date, 'YYYY-MM-DD') AS sequence_date_str,
                 (SELECT s.reset_at FROM qms_sequence_reset_state s WHERE s.department_id = d.id) AS numbering_reset_at
          FROM departments d
          ORDER BY d.id
          FOR UPDATE
        `);

        for (const d of depts) {
          const prefix = d.prefix == null ? 'A' : d.prefix;
          const sequenceStart = d.numbering_reset_at && new Date(d.numbering_reset_at) > new Date(todayStart)
            ? d.numbering_reset_at
            : todayStart;
          const { rows: maxRow } = await client.query(
            `SELECT COALESCE(MAX(
               CASE
                 WHEN LEFT(ticket_number, LENGTH($1)) = $1 AND SUBSTRING(ticket_number FROM LENGTH($1) + 1) ~ '^[0-9]+$'
                 THEN CAST(SUBSTRING(ticket_number FROM LENGTH($1) + 1) AS BIGINT)
                 ELSE NULL
               END
             ), 0) AS max_today_seq
             FROM tickets
             WHERE department_id = $2 AND generated_at >= $3`,
            [prefix, d.id, sequenceStart]
          );
          const maxTodaySeq = parseInt(maxRow[0]?.max_today_seq || '0', 10);
          // Compare pure YYYY-MM-DD calendar date from PostgreSQL DATE column directly
          // (never reinterpret a PG DATE JS Date object across OS vs branch timezones).
          const sequenceDay = d.sequence_date_str || null;

          if (maxTodaySeq === 0 && (!sequenceDay || sequenceDay < todayLocal)) {
            // Check active consultations (called/serving/hold) before resetting to 0 so
            // migration 047's active-ticket trigger never aborts the daily rollover transaction.
            // If active consultations exist overnight, leave sequence_date on the prior day so
            // fn_generate_ticket atomically rolls the first new-day ticket to initial_sequence (>= 1).
            const { rows: activeRows } = await client.query(
              `SELECT COUNT(*)::int AS cnt FROM tickets WHERE department_id = $1 AND status IN ('called', 'serving', 'hold')`,
              [d.id]
            );
            const activeConsultations = activeRows[0]?.cnt || 0;

            if (activeConsultations === 0) {
              if (has051MetadataCols) {
                await client.query(
                  `UPDATE departments
                   SET current_sequence = 0,
                       sequence_date = $1::DATE,
                       last_sequence_reset_at = NOW(),
                       last_sequence_reset_type = 'auto_daily',
                       updated_at = NOW()
                   WHERE id = $2`,
                  [todayLocal, d.id]
                );
              } else {
                await client.query(
                  `UPDATE departments
                   SET current_sequence = 0,
                       sequence_date = $1::DATE,
                       updated_at = NOW()
                   WHERE id = $2`,
                  [todayLocal, d.id]
                );
              }

              await client.query(
                `INSERT INTO activities (action, department_id, details, "user")
                 VALUES ('TICKET_SEQUENCE_AUTO_ROLLOVER', $1, $2, 'System')`,
                [
                  d.id,
                  JSON.stringify({
                    previousDate: sequenceDay,
                    newDate: todayLocal,
                    timezone: branchTz,
                    previousSequence: d.current_sequence,
                    newSequence: 0,
                    source: 'daily_maintenance',
                    historyPreserved: true
                  })
                ]
              );

              // M2.4-B: Record transactional outbox event for daily midnight sequence reset parity
              await client.query(`
                INSERT INTO sync_outbox (entity_type, entity_id, operation, payload, created_at)
                VALUES ('system_settings', $1, 'SEQUENCE_RESET', $2, NOW())
              `, [
                d.id,
                JSON.stringify({
                  department_id: d.id,
                  department_name: d.name,
                  previous_sequence: d.current_sequence,
                  new_sequence: 0,
                  sequence_date: todayLocal,
                  timezone: branchTz,
                  reset_boundary_at: todayStart,
                  reset_reason: `Automated branch-local midnight reset (${branchTz})`,
                  reset_by: 'system_cron'
                })
              ]);

              rolledOverCount += 1;
              console.log(`🔄 LocalDAL: Department sequence rolled over for new day (${todayLocal} ${branchTz}): ${d.name}`);
            } else {
              console.log(`ℹ️ LocalDAL: Preserving overnight active consultations (${activeConsultations}) for ${d.name}; next new-day ticket will atomically rollover in fn_generate_ticket.`);
            }
          } else if (maxTodaySeq > d.current_sequence) {
            // Reconcile and preserve committed sequence value (never duplicate reset on restart)
            await client.query(
              `UPDATE departments
               SET current_sequence = $1,
                   sequence_date = $2::DATE,
                   updated_at = NOW()
               WHERE id = $3`,
              [maxTodaySeq, todayLocal, d.id]
            );
            console.log(`🔄 LocalDAL: Department sequence preserved and aligned to max committed today: ${d.name} -> ${maxTodaySeq}`);
          }
        }

        await client.query('COMMIT');

        if (rolledOverCount > 0) {
          try {
            const { requestCloudSync } = require('../utils/requestCloudSync');
            requestCloudSync('daily_midnight_reset');
          } catch (_) {}
        }

        return { success: true, timezone: branchTz, todayDate: todayLocal, rolledOverCount };
      } catch (e) {
        await client.query('ROLLBACK');
        throw e;
      } finally {
        client.release();
      }
    } catch (e) {
      console.error('❌ LocalDAL: Error performing daily queue reset:', e);
      return { success: false, error: e.message };
    }
  }

  async resetToFreshState() {
    console.log('🔄 LocalDAL: Resetting database to Fresh V1 Unconfigured State...');
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('DELETE FROM tickets');
      await client.query('DELETE FROM temporary_call_requests');
      await client.query('DELETE FROM activities');
      await client.query('DELETE FROM dispenser_departments');
      await client.query('DELETE FROM display_departments');
      await client.query('DELETE FROM display_counters');
      await client.query('DELETE FROM counters');
      await client.query('DELETE FROM departments');
      await client.query('DELETE FROM displays');
      await client.query('DELETE FROM dispensers');

      await client.query(`
        UPDATE system_settings
        SET hospital_name = 'Organization Name',
            is_setup_complete = FALSE,
            hospital_logo = '',
            address = '',
            phone = '',
            email = '',
            website = '',
            language = 'en',
            updated_at = NOW()
      `);

      await client.query('COMMIT');
      this.invalidateSystemSettingsCache();
      console.log('✅ LocalDAL: Database reset to Fresh V1 Unconfigured State successfully');
      return { success: true };
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  }

  // ==========================================
  // OUTBOX & CLOUD SYNC HELPERS
  // ==========================================

  async getPendingOutbox(limit = 50) {
    // Select pending entries that are not blocked and whose retry delay has passed.
    // Preserves per-entity dependency ordering: if an earlier entry for an entity is currently
    // blocked or delayed in backoff, subsequent entries for that SAME entity are withheld,
    // while unrelated entities continue syncing without interruption.
    const sql = `
      SELECT o.* FROM sync_outbox o
      WHERE o.synced_at IS NULL
        AND (o.status IS NULL OR o.status != 'blocked')
        AND (o.next_retry_at IS NULL OR o.next_retry_at <= NOW())
        AND NOT EXISTS (
          SELECT 1 FROM sync_outbox earlier
          WHERE earlier.entity_type = o.entity_type
            AND earlier.entity_id = o.entity_id
            AND earlier.id < o.id
            AND earlier.synced_at IS NULL
            AND (earlier.status = 'blocked' OR (earlier.next_retry_at IS NOT NULL AND earlier.next_retry_at > NOW()))
        )
      ORDER BY o.id ASC
      LIMIT $1
    `;
    const { rows } = await this.pool.query(sql, [parseInt(limit, 10)]);
    return rows;
  }

  async markOutboxSynced(id) {
    const sql = `
      UPDATE sync_outbox
      SET synced_at = NOW(),
          status = 'synced',
          next_retry_at = NULL
      WHERE id = $1
    `;
    await this.pool.query(sql, [id]);
  }

  async markOutboxFailed(id, errorMsg) {
    // Exponential backoff bounded to max 5 minutes (300s) with randomized jitter.
    // After 10 failed attempts or persistent conflict, status transitions to 'blocked'.
    const sql = `
      UPDATE sync_outbox
      SET sync_attempts = sync_attempts + 1,
          last_sync_error = $1,
          last_sync_attempt_at = NOW(),
          next_retry_at = NOW() + (LEAST(300, FLOOR(POWER(2, LEAST(sync_attempts + 1, 8)) * (1.0 + random() * 0.25))) || ' seconds')::INTERVAL,
          status = CASE WHEN sync_attempts + 1 >= 10 THEN 'blocked' ELSE 'pending' END
      WHERE id = $2
    `;
    await this.pool.query(sql, [errorMsg, id]);
  }

  async markOutboxReconciled(id, reason) {
    const sql = `
      UPDATE sync_outbox
      SET synced_at = NOW(),
          status = 'reconciled',
          last_sync_error = $1,
          next_retry_at = NULL
      WHERE id = $2
    `;
    await this.pool.query(sql, [reason, id]);
  }

  /**
   * Mark every currently pending outbox row as reconciled (cutover baseline).
   * Does not delete local business data. Returns number of rows abandoned.
   */
  async reconcileAllPendingOutbox(reason) {
    const sql = `
      UPDATE sync_outbox
      SET synced_at = NOW(),
          status = 'reconciled',
          last_sync_error = $1,
          next_retry_at = NULL
      WHERE synced_at IS NULL
      RETURNING id
    `;
    const { rows } = await this.pool.query(sql, [reason || 'reconciled_pending']);
    return rows.length;
  }

  /**
   * Enqueue current snapshots of reference tables so Lahore cloud receives
   * FK parents after cutover without uploading historical tickets.
   */
  async requeueReferenceSnapshotsForCloud(entityTypes = []) {
    const allowed = new Set(
      (entityTypes || []).map((t) => String(t).toLowerCase())
    );
    const tableSpecs = [
      { table: 'system_settings', type: 'system_settings' },
      { table: 'departments', type: 'departments' },
      { table: 'counters', type: 'counters' },
      { table: 'dispensers', type: 'dispensers' },
      { table: 'displays', type: 'displays' },
      { table: 'users', type: 'users' },
    ].filter((s) => allowed.size === 0 || allowed.has(s.type));

    let inserted = 0;
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      // Avoid recursive capture while we insert deliberate baseline outbox rows.
      await client.query("SET LOCAL hospital_qms.suppress_outbox = 'on'");
      for (const spec of tableSpecs) {
        const { rows } = await client.query(`SELECT * FROM ${spec.table}`);
        for (const row of rows) {
          if (!row.id) continue;
          await client.query(
            `INSERT INTO sync_outbox (entity_type, entity_id, operation, payload, created_at, status)
             VALUES ($1, $2, 'UPDATE', $3::jsonb, NOW(), 'pending')`,
            [spec.type, row.id, JSON.stringify(row)]
          );
          inserted += 1;
        }
      }
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
    return inserted;
  }

  async isOutboxEventSuperseded(entry) {
    if (!entry || !entry.entity_type || !entry.entity_id || !entry.id) return false;

    // 1. If a newer event for the exact same entity has already synced, this older event is superseded
    const alreadySyncedCheck = `
      SELECT id FROM sync_outbox
      WHERE entity_type = $1
        AND entity_id = $2
        AND id > $3
        AND synced_at IS NOT NULL
      LIMIT 1
    `;
    const { rows: syncedRows } = await this.pool.query(alreadySyncedCheck, [entry.entity_type, entry.entity_id, entry.id]);
    if (syncedRows.length > 0) return true;

    // 2. If this is an UPDATE and there is a newer pending UPDATE or DELETE for the same entity in outbox,
    // this older intermediate UPDATE is superseded and does not need separate cloud transmission
    if (entry.operation === 'UPDATE') {
      const pendingCheck = `
        SELECT id FROM sync_outbox
        WHERE entity_type = $1
          AND entity_id = $2
          AND id > $3
          AND operation IN ('UPDATE', 'DELETE')
        LIMIT 1
      `;
      const { rows: pendingRows } = await this.pool.query(pendingCheck, [entry.entity_type, entry.entity_id, entry.id]);
      if (pendingRows.length > 0) return true;
    }

    return false;
  }

  // ==========================================
  // MEDIA FILES (Universal Display Advertisements)
  // ==========================================

  async createMediaFile(mediaData) {
    const sql = `
      INSERT INTO media_files (filename, original_filename, storage_path, mime_type, file_size, duration, status)
      VALUES ($1, $2, $3, $4, $5, $6, $7)
      RETURNING *
    `;
    const values = [
      mediaData.filename,
      mediaData.originalFilename || mediaData.original_filename || mediaData.filename,
      mediaData.storagePath || mediaData.storage_path,
      mediaData.mimeType || mediaData.mime_type || 'video/mp4',
      mediaData.fileSize || mediaData.file_size || 0,
      mediaData.duration || 0,
      mediaData.status || 'ready'
    ];
    const { rows } = await this.pool.query(sql, values);
    const created = normalizeRow(rows[0]);
    return created;
  }

  async getMediaFiles() {
    const sql = `
      SELECT * FROM media_files
      WHERE is_deleted = FALSE AND status = 'ready'
      ORDER BY created_at DESC
    `;
    const { rows } = await this.pool.query(sql);
    return rows.map(normalizeRow);
  }

  async getMediaFileById(idOrFilename) {
    if (!idOrFilename) return null;
    const isUUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(idOrFilename);
    const sql = isUUID
      ? `SELECT * FROM media_files WHERE id = $1 AND is_deleted = FALSE LIMIT 1`
      : `SELECT * FROM media_files WHERE filename = $1 AND is_deleted = FALSE LIMIT 1`;
    const { rows } = await this.pool.query(sql, [idOrFilename]);
    return rows[0] ? normalizeRow(rows[0]) : null;
  }

  async getDisplaysUsingMedia(mediaId, filename = '') {
    const sql = `
      SELECT id, display_id, name, type, settings
      FROM displays
      WHERE is_deleted = FALSE
        AND (
          settings->>'mediaId' = $1
          OR settings->>'media_id' = $1
          OR ($2 <> '' AND (settings->>'videoUrl' LIKE '%' || $2 || '%' OR settings->>'video_url' LIKE '%' || $2 || '%'))
        )
    `;
    const { rows } = await this.pool.query(sql, [String(mediaId), filename || '']);
    return rows.map(normalizeRow);
  }

  async deleteMediaFile(id) {
    const media = await this.getMediaFileById(id);
    if (!media) return false;

    const usingDisplays = await this.getDisplaysUsingMedia(media.id, media.filename);
    if (usingDisplays.length > 0) {
      const names = usingDisplays.map(d => `${d.name || d.displayId} (${d.displayId})`).join(', ');
      throw new Error(`Cannot delete video: it is currently assigned to active display(s): ${names}`);
    }

    const sql = `
      UPDATE media_files
      SET is_deleted = TRUE, updated_at = NOW()
      WHERE id = $1
      RETURNING *
    `;
    const { rows } = await this.pool.query(sql, [media.id]);
    return Boolean(rows[0]);
  }

  async getSyncProgress() {
    const sql = `SELECT * FROM sync_progress WHERE id = 1`;
    const { rows } = await this.pool.query(sql);
    return rows[0] || null;
  }

  async updateSyncProgress(lastSyncedOutboxId, state = 'idle') {
    const sql = `
      UPDATE sync_progress
      SET last_synced_outbox_id = COALESCE($1, last_synced_outbox_id, 0),
          last_sync_at = NOW(),
          sync_state = $2,
          updated_at = NOW()
      WHERE id = 1
    `;
    await this.pool.query(sql, [lastSyncedOutboxId ?? null, state]);
  }

  async getSyncStats() {
    const { rows: pendingRows } = await this.pool.query(
      "SELECT COUNT(*) AS count FROM sync_outbox WHERE synced_at IS NULL AND (status IS NULL OR status != 'blocked')"
    );
    const { rows: blockedRows } = await this.pool.query(
      "SELECT COUNT(*) AS count FROM sync_outbox WHERE synced_at IS NULL AND status = 'blocked'"
    );
    const { rows: failedRows } = await this.pool.query(
      `SELECT COUNT(*) AS count FROM sync_outbox
       WHERE synced_at IS NULL
         AND last_sync_error IS NOT NULL
         AND (status IS NULL OR status IN ('pending', 'blocked'))`
    );
    const { rows: lastFailRows } = await this.pool.query(
      `SELECT last_sync_error FROM sync_outbox
       WHERE synced_at IS NULL AND last_sync_error IS NOT NULL
       ORDER BY COALESCE(last_sync_attempt_at, created_at) DESC
       LIMIT 1`
    );
    const { rows: totalRows } = await this.pool.query(
      'SELECT COUNT(*) AS count FROM sync_outbox'
    );
    const progress = await this.getSyncProgress();

    return {
      pendingCount: parseInt(pendingRows[0]?.count || 0, 10),
      blockedCount: parseInt(blockedRows[0]?.count || 0, 10),
      failedCount: parseInt(failedRows[0]?.count || 0, 10),
      lastOutboxError: lastFailRows[0]?.last_sync_error || null,
      totalCount: parseInt(totalRows[0]?.count || 0, 10),
      lastSyncedOutboxId: progress ? parseInt(progress.last_synced_outbox_id, 10) : 0,
      lastSyncAt: progress?.last_sync_at || null,
      syncState: progress?.sync_state || 'idle'
    };
  }

  async getHeadOfficeSyncStats() {
    try {
      const { rows: pendingRows } = await this.pool.query(`
        SELECT COUNT(*) AS count
        FROM sync_outbox o
        LEFT JOIN head_office_sync_delivery d ON d.outbox_id = o.id
        WHERE d.status IS NULL OR d.status = 'pending'
      `);
      const { rows: deliveredRows } = await this.pool.query(
        "SELECT COUNT(*) AS count FROM head_office_sync_delivery WHERE status = 'delivered'"
      );
      const { rows: blockedRows } = await this.pool.query(
        "SELECT COUNT(*) AS count FROM head_office_sync_delivery WHERE status = 'blocked'"
      );
      const { rows: progressRows } = await this.pool.query(
        "SELECT * FROM head_office_sync_progress WHERE id = 1"
      );
      const progress = progressRows[0] || {};
      return {
        pendingCount: parseInt(pendingRows[0]?.count || 0, 10),
        deliveredCount: parseInt(deliveredRows[0]?.count || 0, 10),
        blockedCount: parseInt(blockedRows[0]?.count || 0, 10),
        lastDeliveredOutboxId: progress.last_delivered_outbox_id || 0,
        lastSyncAt: progress.last_sync_at || null,
        syncState: progress.sync_state || 'idle',
        totalDelivered: progress.total_delivered_events || 0
      };
    } catch (_) {
      return {
        pendingCount: 0,
        deliveredCount: 0,
        blockedCount: 0,
        lastDeliveredOutboxId: 0,
        lastSyncAt: null,
        syncState: 'uninitialized',
        totalDelivered: 0
      };
    }
  }

  // ==========================================
  // HEAD OFFICE CONNECTION & METRICS
  // ==========================================

  async getHeadOfficeConfig() {
    const { rows } = await this.pool.query('SELECT * FROM head_office_config LIMIT 1');
    if (rows.length > 0) {
      return normalizeRow(rows[0]);
    }
    const seedSql = `
      INSERT INTO head_office_config (id, branch_uuid, enabled, display_name, pairing_status)
      VALUES (
        gen_random_uuid(),
        COALESCE((SELECT branch_uuid FROM system_settings WHERE branch_uuid IS NOT NULL LIMIT 1), gen_random_uuid()),
        FALSE,
        COALESCE((SELECT hospital_name FROM system_settings LIMIT 1), 'Queue Management System'),
        'unpaired'
      )
      RETURNING *
    `;
    const seedRes = await this.pool.query(seedSql);
    return normalizeRow(seedRes.rows[0]);
  }

  async upsertHeadOfficeConfig(data = {}) {
    const existing = await this.getHeadOfficeConfig();
    const fields = [];
    const values = [];

    const pickStr = (camelKey, snakeKey) => {
      if (data[camelKey] !== undefined) {
        return data[camelKey] ? String(data[camelKey]).trim() : null;
      }
      if (data[snakeKey] !== undefined) {
        return data[snakeKey] ? String(data[snakeKey]).trim() : null;
      }
      return undefined;
    };

    const pickRaw = (camelKey, snakeKey) => {
      if (data[camelKey] !== undefined) return data[camelKey];
      if (data[snakeKey] !== undefined) return data[snakeKey];
      return undefined;
    };

    const rawInterval = pickRaw('syncIntervalSeconds', 'sync_interval_seconds');
    let clampedInterval;
    if (rawInterval !== undefined && rawInterval !== null && rawInterval !== '') {
      const parsedInterval = parseInt(rawInterval, 10);
      if (Number.isFinite(parsedInterval)) {
        clampedInterval = Math.min(300, Math.max(5, parsedInterval));
      }
    }

    const rawAutoSync = pickRaw('autoSyncEnabled', 'auto_sync_enabled');

    // Only write columns that actually exist on the table (safe across pre-050 test fixtures)
    const hasCol = (camelKey, snakeKey) =>
      Object.prototype.hasOwnProperty.call(existing, camelKey) ||
      Object.prototype.hasOwnProperty.call(existing, snakeKey);

    const allowed = [
      ['enabled', data.enabled !== undefined ? Boolean(data.enabled) : undefined, true],
      ['service_url', pickStr('serviceUrl', 'service_url'), true],
      ['display_name', (data.displayName || data.display_name) !== undefined ? String(data.displayName || data.display_name).trim() : undefined, true],
      ['pairing_status', (data.pairingStatus || data.pairing_status) !== undefined ? String(data.pairingStatus || data.pairing_status).trim() : undefined, true],
      ['pairing_code', pickStr('pairingCode', 'pairing_code'), true],
      ['pairing_token', pickStr('pairingToken', 'pairing_token'), true],
      ['pairing_expires_at', pickRaw('pairingExpiresAt', 'pairing_expires_at'), true],
      ['last_sync_at', pickRaw('lastSyncAt', 'last_sync_at'), true],
      ['last_error', pickRaw('lastError', 'last_error'), true],
      ['portal_url', pickStr('portalUrl', 'portal_url'), hasCol('portalUrl', 'portal_url')],
      ['branch_id', pickStr('branchId', 'branch_id'), hasCol('branchId', 'branch_id')],
      ['branch_code', pickStr('branchCode', 'branch_code'), hasCol('branchCode', 'branch_code')],
      ['branch_name', pickStr('branchName', 'branch_name'), hasCol('branchName', 'branch_name')],
      ['installation_id', pickStr('installationId', 'installation_id'), hasCol('installationId', 'installation_id')],
      ['installation_code', pickStr('installationCode', 'installation_code'), hasCol('installationCode', 'installation_code')],
      ['installation_name', pickStr('installationName', 'installation_name'), hasCol('installationName', 'installation_name')],
      ['ingest_endpoint_display', pickStr('ingestEndpointDisplay', 'ingest_endpoint_display'), hasCol('ingestEndpointDisplay', 'ingest_endpoint_display')],
      ['registered_at', pickRaw('registeredAt', 'registered_at'), hasCol('registeredAt', 'registered_at')],
      ['credentials_rotated_at', pickRaw('credentialsRotatedAt', 'credentials_rotated_at'), hasCol('credentialsRotatedAt', 'credentials_rotated_at')],
      ['auto_sync_enabled', rawAutoSync !== undefined ? Boolean(rawAutoSync) : undefined, hasCol('autoSyncEnabled', 'auto_sync_enabled')],
      ['sync_interval_seconds', clampedInterval, hasCol('syncIntervalSeconds', 'sync_interval_seconds')],
      ['connection_mode', pickStr('connectionMode', 'connection_mode'), hasCol('connectionMode', 'connection_mode')],
    ];

    for (const [col, val, columnPresent] of allowed) {
      if (val !== undefined && columnPresent) {
        values.push(val);
        fields.push(`${col} = $${values.length}`);
      }
    }

    if (fields.length === 0) {
      return existing;
    }

    fields.push('updated_at = NOW()');
    values.push(existing.id);
    const sql = `UPDATE head_office_config SET ${fields.join(', ')} WHERE id = $${values.length} RETURNING *`;
    const { rows } = await this.pool.query(sql, values);
    return normalizeRow(rows[0]);
  }

  async getHeadOfficeMetrics(timeZone = null) {
    let resolvedTimezone = timeZone;
    if (!resolvedTimezone) {
      try {
        const tzRes = await this.pool.query('SELECT timezone FROM system_settings LIMIT 1');
        resolvedTimezone = tzRes.rows[0]?.timezone || 'Asia/Karachi';
      } catch (_) {
        resolvedTimezone = 'Asia/Karachi';
      }
    }
    const todayStart = this.getTodayStartISO(resolvedTimezone);
    const todayEnd = this.getTodayEndISO(resolvedTimezone);

    const [waitingRes, servingRes, completedRes] = await Promise.all([
      this.pool.query("SELECT COUNT(*) AS count FROM tickets WHERE status = 'waiting'"),
      this.pool.query("SELECT COUNT(*) AS count FROM tickets WHERE status IN ('called', 'serving')"),
      this.pool.query(
        "SELECT COUNT(*) AS count FROM tickets WHERE status = 'completed' AND completed_at >= $1 AND completed_at <= $2",
        [todayStart, todayEnd]
      )
    ]);

    const formatter = new Intl.DateTimeFormat('en-CA', { timeZone: resolvedTimezone });
    const operationalDate = formatter.format(new Date());

    return {
      waitingTickets: parseInt(waitingRes.rows[0]?.count || 0, 10),
      servingTickets: parseInt(servingRes.rows[0]?.count || 0, 10),
      completedTodayTickets: parseInt(completedRes.rows[0]?.count || 0, 10),
      facilityTimezone: resolvedTimezone,
      operationalDate,
      observedAt: new Date().toISOString()
    };
  }

  /**
   * Read UI appearance preferences for a user (admin + per-counter map).
   * Returns normalized { admin, counters } with defaults.
   */
  async getUserUiPreferences(userId) {
    if (!userId) return { admin: 'light', counters: {} };
    const { rows } = await this.pool.query(
      `SELECT ui_preferences FROM users WHERE id = $1 AND COALESCE(is_deleted, FALSE) = FALSE LIMIT 1`,
      [userId]
    );
    const raw = rows[0]?.ui_preferences;
    return this._normalizeUiPreferences(raw);
  }

  _normalizeUiPreferences(raw) {
    const { ADMIN_THEMES, COUNTER_OPERATOR_THEMES } = require('../utils/displayThemes');
    const prefs = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw : {};
    const adminRaw = typeof prefs.admin === 'string' ? prefs.admin.toLowerCase() : 'light';
    const admin = ADMIN_THEMES.has(adminRaw) ? adminRaw : 'light';
    const countersIn = (prefs.counters && typeof prefs.counters === 'object' && !Array.isArray(prefs.counters))
      ? prefs.counters
      : {};
    const counters = {};
    for (const [cid, val] of Object.entries(countersIn)) {
      if (!cid) continue;
      const v = typeof val === 'string' ? val.toLowerCase() : '';
      if (COUNTER_OPERATOR_THEMES.has(v)) counters[String(cid)] = v;
    }
    return { admin, counters };
  }

  /**
   * Persist one appearance preference for the authenticated user.
   * scope: 'admin' | 'counter'
   * For counter scope, counterId (UUID) is required.
   */
  // ── Registered workstations (unified installer fleet) ─────────────────────

  async listRegisteredWorkstations() {
    const { rows } = await this.pool.query(
      `SELECT * FROM registered_workstations ORDER BY updated_at DESC NULLS LAST, registered_at DESC`
    );
    return rows.map((r) => normalizeRow(r));
  }

  async getRegisteredWorkstationByDeviceId(deviceId) {
    const { rows } = await this.pool.query(
      `SELECT * FROM registered_workstations WHERE device_id = $1 LIMIT 1`,
      [String(deviceId)]
    );
    return rows[0] ? normalizeRow(rows[0]) : null;
  }

  async getRegisteredWorkstationById(id) {
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(id || ''));
    if (isUuid) {
      const { rows } = await this.pool.query(
        `SELECT * FROM registered_workstations WHERE id = $1::uuid LIMIT 1`,
        [id]
      );
      if (rows[0]) return normalizeRow(rows[0]);
    }
    return this.getRegisteredWorkstationByDeviceId(id);
  }

  async upsertRegisteredWorkstation(data = {}) {
    const deviceId = String(data.deviceId || data.device_id || '').trim();
    if (!deviceId) {
      const err = new Error('deviceId is required');
      err.status = 400;
      throw err;
    }

    const existing = await this.getRegisteredWorkstationByDeviceId(deviceId);
    const deviceName = data.deviceName !== undefined ? data.deviceName : (existing?.deviceName || null);
    const deviceRole = data.deviceRole !== undefined ? data.deviceRole : (existing?.deviceRole || 'client');
    const hostname = data.hostname !== undefined ? data.hostname : (existing?.hostname || null);
    const ipAddress = data.ipAddress !== undefined ? data.ipAddress : (existing?.ipAddress || null);
    const softwareVersion = data.softwareVersion !== undefined
      ? data.softwareVersion
      : (existing?.softwareVersion || null);
    const status = data.status !== undefined ? data.status : (existing?.status || 'pending');
    const deviceTokenHash = data.deviceTokenHash !== undefined
      ? data.deviceTokenHash
      : (existing?.deviceTokenHash || existing?.device_token_hash || null);
    const assignedEntityType = data.assignedEntityType !== undefined
      ? data.assignedEntityType
      : (existing?.assignedEntityType || null);
    const assignedEntityId = data.assignedEntityId !== undefined
      ? data.assignedEntityId
      : (existing?.assignedEntityId || null);
    const lastHeartbeatAt = data.lastHeartbeatAt !== undefined
      ? data.lastHeartbeatAt
      : (existing?.lastHeartbeatAt || null);
    const lastSeenAt = data.lastSeenAt !== undefined
      ? data.lastSeenAt
      : (existing?.lastSeenAt || null);
    const approvedAt = data.approvedAt !== undefined
      ? data.approvedAt
      : (existing?.approvedAt || null);
    const approvedBy = data.approvedBy !== undefined
      ? data.approvedBy
      : (existing?.approvedBy || null);
    const disabledAt = data.disabledAt !== undefined
      ? data.disabledAt
      : (existing?.disabledAt || null);
    const metadata = data.metadata !== undefined
      ? data.metadata
      : (existing?.metadata || {});

    const { rows } = await this.pool.query(
      `INSERT INTO registered_workstations (
         device_id, device_name, device_role, hostname, ip_address, software_version,
         status, device_token_hash, assigned_entity_type, assigned_entity_id,
         last_heartbeat_at, last_seen_at, approved_at, approved_by, disabled_at, metadata, updated_at
       ) VALUES (
         $1,$2,$3,$4,$5,$6,
         $7,$8,$9,$10,
         $11,$12,$13,$14,$15,$16::jsonb, NOW()
       )
       ON CONFLICT (device_id) DO UPDATE SET
         device_name = EXCLUDED.device_name,
         device_role = EXCLUDED.device_role,
         hostname = COALESCE(EXCLUDED.hostname, registered_workstations.hostname),
         ip_address = COALESCE(EXCLUDED.ip_address, registered_workstations.ip_address),
         software_version = COALESCE(EXCLUDED.software_version, registered_workstations.software_version),
         status = EXCLUDED.status,
         device_token_hash = COALESCE(EXCLUDED.device_token_hash, registered_workstations.device_token_hash),
         assigned_entity_type = COALESCE(EXCLUDED.assigned_entity_type, registered_workstations.assigned_entity_type),
         assigned_entity_id = COALESCE(EXCLUDED.assigned_entity_id, registered_workstations.assigned_entity_id),
         last_heartbeat_at = COALESCE(EXCLUDED.last_heartbeat_at, registered_workstations.last_heartbeat_at),
         last_seen_at = COALESCE(EXCLUDED.last_seen_at, registered_workstations.last_seen_at),
         approved_at = COALESCE(EXCLUDED.approved_at, registered_workstations.approved_at),
         approved_by = COALESCE(EXCLUDED.approved_by, registered_workstations.approved_by),
         disabled_at = COALESCE(EXCLUDED.disabled_at, registered_workstations.disabled_at),
         metadata = COALESCE(EXCLUDED.metadata, registered_workstations.metadata),
         updated_at = NOW()
       RETURNING *`,
      [
        deviceId,
        deviceName,
        deviceRole,
        hostname,
        ipAddress,
        softwareVersion,
        status,
        deviceTokenHash,
        assignedEntityType,
        assignedEntityId,
        lastHeartbeatAt,
        lastSeenAt,
        approvedAt,
        approvedBy,
        disabledAt,
        JSON.stringify(metadata || {})
      ]
    );
    return rows[0] ? normalizeRow(rows[0]) : null;
  }

  async createWorkstationPairingCode({ code, expiresAt, createdBy }) {
    const { rows } = await this.pool.query(
      `INSERT INTO workstation_pairing_codes (code, expires_at, created_by)
       VALUES ($1, $2::timestamptz, $3)
       RETURNING *`,
      [String(code), expiresAt, createdBy || null]
    );
    return rows[0] ? normalizeRow(rows[0]) : null;
  }

  async consumeWorkstationPairingCode(code, deviceId) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const { rows } = await client.query(
        `SELECT * FROM workstation_pairing_codes
         WHERE code = $1
           AND used_at IS NULL
           AND expires_at > NOW()
         FOR UPDATE`,
        [String(code).trim()]
      );
      if (!rows[0]) {
        await client.query('ROLLBACK');
        return null;
      }
      const { rows: updated } = await client.query(
        `UPDATE workstation_pairing_codes
         SET used_at = NOW(), used_by_device_id = $2
         WHERE id = $1
         RETURNING *`,
        [rows[0].id, String(deviceId)]
      );
      await client.query('COMMIT');
      return updated[0] ? normalizeRow(updated[0]) : null;
    } catch (e) {
      try { await client.query('ROLLBACK'); } catch (_) {}
      throw e;
    } finally {
      client.release();
    }
  }

  async setUserUiAppearance(userId, { scope, counterId = null, appearance }) {
    const { ADMIN_THEMES, COUNTER_OPERATOR_THEMES } = require('../utils/displayThemes');
    const normalizedScope = String(scope || '').toLowerCase();
    const allowed = normalizedScope === 'counter' ? COUNTER_OPERATOR_THEMES : ADMIN_THEMES;
    const mode = typeof appearance === 'string' ? appearance.toLowerCase().trim() : '';
    if (!allowed.has(mode)) {
      const err = new Error(
        normalizedScope === 'counter'
          ? 'Invalid appearance. Use light, dark, or system.'
          : 'Invalid appearance. Use light, dark, navy, teal, or system.'
      );
      err.status = 400;
      err.code = 'INVALID_APPEARANCE';
      throw err;
    }
    if (!userId) {
      const err = new Error('User required');
      err.status = 401;
      throw err;
    }

    if (normalizedScope !== 'admin' && normalizedScope !== 'counter') {
      const err = new Error('Invalid preference scope.');
      err.status = 400;
      err.code = 'INVALID_SCOPE';
      throw err;
    }

    if (normalizedScope === 'counter') {
      const isUUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(counterId || ''));
      if (!isUUID) {
        const err = new Error('A valid counter UUID is required for counter appearance preferences.');
        err.status = 400;
        err.code = 'COUNTER_ID_REQUIRED';
        throw err;
      }
    }

    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const { rows } = await client.query(
        `SELECT id, ui_preferences FROM users WHERE id = $1 AND COALESCE(is_deleted, FALSE) = FALSE FOR UPDATE`,
        [userId]
      );
      if (rows.length === 0) {
        await client.query('ROLLBACK');
        return null;
      }

      let next = this._normalizeUiPreferences(rows[0].ui_preferences);
      if (normalizedScope === 'admin') {
        next = { ...next, admin: mode };
      } else {
        next = {
          ...next,
          counters: {
            ...next.counters,
            [String(counterId)]: mode
          }
        };
      }

      await client.query(
        `UPDATE users SET ui_preferences = $2::jsonb, updated_at = NOW() WHERE id = $1`,
        [userId, JSON.stringify(next)]
      );
      await client.query('COMMIT');
      this.invalidateUserCache(userId);
      return next;
    } catch (e) {
      try { await client.query('ROLLBACK'); } catch (_) {}
      throw e;
    } finally {
      client.release();
    }
  }
}

const localDAL = new LocalDAL();
module.exports = localDAL;
module.exports.normalizeRow = normalizeRow;
module.exports.LocalDAL = LocalDAL;
