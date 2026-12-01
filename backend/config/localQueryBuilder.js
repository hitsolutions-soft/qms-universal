const localPgPool = require('./localPgPool');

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
    device_login_token: 'deviceLoginToken',
    view_token: 'viewToken',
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
    is_recall: 'isRecall',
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
    display_settings: 'displaySettings'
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

  return normalized;
}
/**
 * Validates identifier names to prevent SQL injection in table and column identifiers.
 */
function validateIdentifier(id, type = 'identifier') {
  if (!id || typeof id !== 'string' || !/^[a-zA-Z0-9_]+$/.test(id)) {
    throw new Error(`LocalQueryBuilder: Invalid or unsafe ${type} "${id}"`);
  }
  return id;
}

/**
 * Local PostgreSQL Query Builder
 * Emulates the PostgREST query builder interface while executing
 * parameterized, high-performance SQL directly against the authoritative Local PostgreSQL database.
 */
class LocalQueryBuilder {
  constructor(pool, tableName) {
    this._pool = pool;
    this._tableName = validateIdentifier(tableName, 'table name');
    this._operation = 'SELECT';
    this._columnsStr = '*';
    this._options = {};
    this._filters = [];
    this._orders = [];
    this._limit = null;
    this._offset = null;
    this._insertValues = null;
    this._updateValues = null;
    this._isSingle = false;
    this._isMaybeSingle = false;
    this._throwOnError = false;
  }

  select(columnsStr = '*', options = {}) {
    if (this._operation === 'INSERT' || this._operation === 'UPDATE' || this._operation === 'DELETE') {
      return this;
    }
    this._operation = 'SELECT';
    this._columnsStr = columnsStr || '*';
    this._options = options || {};
    return this;
  }

  insert(values) {
    this._operation = 'INSERT';
    const rows = Array.isArray(values) ? values : [values];
    for (const r of rows) {
      if (r && typeof r === 'object') {
        for (const k of Object.keys(r)) {
          validateIdentifier(k, 'column name');
        }
      }
    }
    this._insertValues = rows;
    return this;
  }

  update(values) {
    this._operation = 'UPDATE';
    const updates = values || {};
    for (const k of Object.keys(updates)) {
      validateIdentifier(k, 'column name');
    }
    this._updateValues = updates;
    return this;
  }

  delete() {
    this._operation = 'DELETE';
    return this;
  }

  eq(column, value) {
    this._filters.push({ column: validateIdentifier(column, 'column name'), operator: '=', value });
    return this;
  }

  neq(column, value) {
    this._filters.push({ column: validateIdentifier(column, 'column name'), operator: '!=', value });
    return this;
  }

  gt(column, value) {
    this._filters.push({ column: validateIdentifier(column, 'column name'), operator: '>', value });
    return this;
  }

  gte(column, value) {
    this._filters.push({ column: validateIdentifier(column, 'column name'), operator: '>=', value });
    return this;
  }

  lt(column, value) {
    this._filters.push({ column: validateIdentifier(column, 'column name'), operator: '<', value });
    return this;
  }

  lte(column, value) {
    this._filters.push({ column: validateIdentifier(column, 'column name'), operator: '<=', value });
    return this;
  }

  in(column, values) {
    this._filters.push({ column: validateIdentifier(column, 'column name'), operator: 'IN', value: values });
    return this;
  }

  is(column, value) {
    const validCol = validateIdentifier(column, 'column name');
    if (value === null) {
      this._filters.push({ column: validCol, operator: 'IS NULL', value: null });
    } else {
      this._filters.push({ column: validCol, operator: '=', value });
    }
    return this;
  }

  like(column, pattern) {
    this._filters.push({ column: validateIdentifier(column, 'column name'), operator: 'LIKE', value: pattern });
    return this;
  }

  ilike(column, pattern) {
    this._filters.push({ column: validateIdentifier(column, 'column name'), operator: 'ILIKE', value: pattern });
    return this;
  }

  order(column, { ascending = true, nullsFirst = false } = {}) {
    this._orders.push({
      column: validateIdentifier(column, 'column name'),
      direction: ascending ? 'ASC' : 'DESC',
      nulls: nullsFirst ? 'NULLS FIRST' : 'NULLS LAST'
    });
    return this;
  }

  limit(count) {
    this._limit = count;
    return this;
  }

  range(from, to) {
    this._offset = from;
    this._limit = (to - from + 1);
    return this;
  }

  single() {
    this._isSingle = true;
    return this;
  }

  maybeSingle() {
    this._isMaybeSingle = true;
    return this;
  }

  throwOnError() {
    this._throwOnError = true;
    return this;
  }

  // ── Explicit Stubs for Unsupported Operations ──
  upsert() {
    throw new Error(`LocalQueryBuilder: .upsert() is unsupported on Local PostgreSQL query builder. Use dedicated atomic DAL operations (e.g. dal.upsertSystemSettings) or insert/update.`);
  }

  rpc() {
    throw new Error(`LocalQueryBuilder: .rpc() is unsupported on table query builder. Use direct DAL stored procedure methods.`);
  }

  match() {
    throw new Error(`LocalQueryBuilder: .match() is unsupported. Chain explicit .eq() filters instead.`);
  }

  filter() {
    throw new Error(`LocalQueryBuilder: .filter() is unsupported. Use explicit filter methods (.eq, .neq, .gte, .lte, .in, etc.).`);
  }

  contains() {
    throw new Error(`LocalQueryBuilder: .contains() is unsupported on Local PostgreSQL query builder.`);
  }

  containedBy() {
    throw new Error(`LocalQueryBuilder: .containedBy() is unsupported on Local PostgreSQL query builder.`);
  }

  csv() {
    throw new Error(`LocalQueryBuilder: .csv() format modifier is unsupported.`);
  }

  text() {
    throw new Error(`LocalQueryBuilder: .text() format modifier is unsupported.`);
  }

  /**
   * Helper to build WHERE clause SQL and collect parameter values
   */
  _buildWhereClause(params, aliasPrefix = '') {
    if (this._filters.length === 0) return '';
    const conditions = [];

    for (const f of this._filters) {
      const colName = aliasPrefix ? `${aliasPrefix}.${f.column}` : f.column;
      if (f.operator === 'IS NULL') {
        conditions.push(`${colName} IS NULL`);
      } else if (f.operator === 'IN') {
        if (!Array.isArray(f.value) || f.value.length === 0) {
          conditions.push('FALSE');
        } else {
          params.push(f.value);
          conditions.push(`${colName} = ANY($${params.length})`);
        }
      } else {
        params.push(f.value);
        conditions.push(`${colName} ${f.operator} $${params.length}`);
      }
    }

    return conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  }

  /**
   * Parses relations requested in select string (e.g. `*, ticket:tickets(*), counter:counters(*)`)
   */
  _parseSelectRelations(columnsStr) {
    const relationRegex = /([a-zA-Z0-9_]+):([a-zA-Z0-9_]+)\(\*\)/g;
    const joins = [];
    const extraSelects = [];
    let match;

    while ((match = relationRegex.exec(columnsStr)) !== null) {
      const relAlias = match[1]; // e.g. ticket, counter, department
      const relTable = match[2]; // e.g. tickets, counters, departments
      const joinAlias = `${relAlias}_rel`;

      // Determine likely foreign key on primary table
      let fkCol = `${relAlias}_id`;
      if (relTable === 'departments') fkCol = 'department_id';
      else if (relTable === 'tickets') fkCol = 'ticket_id';
      else if (relTable === 'counters') fkCol = 'counter_id';
      else if (relTable === 'users') fkCol = 'user_id';
      else if (relTable === 'hospitals') fkCol = 'hospital_id';

      joins.push(`LEFT JOIN ${relTable} ${joinAlias} ON main.${fkCol} = ${joinAlias}.id`);
      extraSelects.push(`row_to_json(${joinAlias}.*) AS ${relAlias}`);
    }

    // Strip relations from columns string to get core columns
    const cleanColumns = columnsStr.replace(relationRegex, '').replace(/,\s*,/g, ',').replace(/^,\s*|,\s*$/g, '').trim();

    return { joins, extraSelects, cleanColumns: cleanColumns || '*' };
  }

  async _execute() {
    try {
      // ── Safety Guard: Reject unconstrained UPDATE or DELETE ──
      if (this._operation === 'UPDATE' || this._operation === 'DELETE') {
        if (this._filters.length === 0) {
          const err = new Error(`LocalQueryBuilder: ${this._operation} on "${this._tableName}" without WHERE filter conditions is rejected to prevent accidental table truncation.`);
          err.code = 'UNCONSTRAINED_OPERATION_REJECTED';
          if (this._throwOnError) throw err;
          return { data: null, error: err, count: 0 };
        }
      }

      const params = [];

      // ── CASE: HEAD COUNT QUERY ──
      if (this._options.head === true) {
        const whereClause = this._buildWhereClause(params);
        const sql = `SELECT COUNT(*)::int AS total FROM ${this._tableName} ${whereClause};`;
        const res = await this._pool.query(sql, params);
        const count = res.rows[0]?.total || 0;
        return { data: null, error: null, count };
      }

      // ── CASE: INSERT ──
      if (this._operation === 'INSERT') {
        if (!this._insertValues || this._insertValues.length === 0) {
          return { data: this._isSingle ? null : [], error: null, count: 0 };
        }

        const first = this._insertValues[0];
        const cols = Object.keys(first);
        const rowPlaceholders = [];

        for (const row of this._insertValues) {
          const placeholders = [];
          for (const col of cols) {
            params.push(row[col] !== undefined ? row[col] : null);
            placeholders.push(`$${params.length}`);
          }
          rowPlaceholders.push(`(${placeholders.join(', ')})`);
        }

        const sql = `
          INSERT INTO ${this._tableName} (${cols.join(', ')})
          VALUES ${rowPlaceholders.join(', ')}
          RETURNING *;
        `;

        const res = await this._pool.query(sql, params);
        const normalized = res.rows.map(normalizeRow);

        if (this._isSingle) {
          if (normalized.length === 0) {
            return { data: null, error: { message: 'Row not found', code: 'PGRST116' } };
          }
          return { data: normalized[0], error: null };
        }
        if (this._isMaybeSingle) {
          return { data: normalized[0] || null, error: null };
        }
        return { data: normalized, error: null, count: normalized.length };
      }

      // ── CASE: UPDATE ──
      if (this._operation === 'UPDATE') {
        const updateCols = Object.keys(this._updateValues || {});
        if (updateCols.length === 0) {
          return { data: this._isSingle ? null : [], error: null, count: 0 };
        }

        const setClauses = [];
        for (const col of updateCols) {
          params.push(this._updateValues[col]);
          setClauses.push(`${col} = $${params.length}`);
        }

        const whereClause = this._buildWhereClause(params);
        const sql = `
          UPDATE ${this._tableName}
          SET ${setClauses.join(', ')}
          ${whereClause}
          RETURNING *;
        `;

        const res = await this._pool.query(sql, params);
        const normalized = res.rows.map(normalizeRow);

        if (this._isSingle) {
          if (normalized.length === 0) {
            return { data: null, error: { message: 'Row not found', code: 'PGRST116' } };
          }
          return { data: normalized[0], error: null };
        }
        if (this._isMaybeSingle) {
          return { data: normalized[0] || null, error: null };
        }
        return { data: normalized, error: null, count: normalized.length };
      }

      // ── CASE: DELETE ──
      if (this._operation === 'DELETE') {
        const whereClause = this._buildWhereClause(params);
        const sql = `
          DELETE FROM ${this._tableName}
          ${whereClause}
          RETURNING *;
        `;

        const res = await this._pool.query(sql, params);
        const normalized = res.rows.map(normalizeRow);
        return { data: normalized, error: null, count: normalized.length };
      }

      // ── CASE: SELECT ──
      const { joins, extraSelects, cleanColumns } = this._parseSelectRelations(this._columnsStr);

      let selectParts = [];
      if (cleanColumns === '*' || cleanColumns === '') {
        selectParts.push('main.*');
      } else {
        const cols = cleanColumns.split(',').map(c => c.trim()).filter(Boolean);
        selectParts.push(...cols.map(c => `main.${c}`));
      }
      selectParts.push(...extraSelects);

      const whereClause = this._buildWhereClause(params, 'main');

      let orderClause = '';
      if (this._orders.length > 0) {
        const orderParts = this._orders.map(o => `main.${o.column} ${o.direction} ${o.nulls}`);
        orderClause = `ORDER BY ${orderParts.join(', ')}`;
      }

      let paginationClause = '';
      if (this._limit !== null) {
        params.push(this._limit);
        paginationClause += ` LIMIT $${params.length}`;
      }
      if (this._offset !== null) {
        params.push(this._offset);
        paginationClause += ` OFFSET $${params.length}`;
      }

      const sql = `
        SELECT ${selectParts.join(', ')}
        FROM ${this._tableName} main
        ${joins.join('\n        ')}
        ${whereClause}
        ${orderClause}
        ${paginationClause};
      `;

      const res = await this._pool.query(sql, params);
      const normalized = res.rows.map(normalizeRow);

      let count = normalized.length;
      if (this._options.count === 'exact') {
        count = normalized.length;
      }

      if (this._isSingle) {
        if (normalized.length === 0) {
          return { data: null, error: { message: 'Row not found', code: 'PGRST116' } };
        }
        return { data: normalized[0], error: null };
      }
      if (this._isMaybeSingle) {
        return { data: normalized[0] || null, error: null };
      }

      return { data: normalized, error: null, count };
    } catch (err) {
      if (this._throwOnError) throw err;
      return { data: null, error: err, count: 0 };
    }
  }

  then(onFulfilled, onRejected) {
    return this._execute().then(onFulfilled, onRejected);
  }

  catch(onRejected) {
    return this._execute().catch(onRejected);
  }
}

/**
 * Creates a client mimicking the PostgREST interface targeting Local PostgreSQL pool
 */
function createLocalClient(pool) {
  return {
    from(tableName) {
      return new LocalQueryBuilder(pool, tableName);
    },
    rpc(fnName, args) {
      throw new Error(`LocalClient: .rpc("${fnName}") is unsupported directly on query client. Use dal.* stored procedure methods instead.`);
    }
  };
}

module.exports = {
  createLocalClient,
  LocalQueryBuilder,
  normalizeRow
};
