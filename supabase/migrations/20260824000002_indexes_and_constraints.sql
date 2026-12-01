-- ============================================================================
-- Migration: 20260824000002_indexes_and_constraints.sql
-- Description: Foreign key resolutions and high-performance indexes for QMS
-- Target Platform: Supabase PostgreSQL (Free Tier / Pro / Self-Hosted)
-- ============================================================================

-- 1. Explicit Foreign Key Resolution for Counter Current Ticket
ALTER TABLE counters DROP CONSTRAINT IF EXISTS counters_current_ticket_id_fkey;
ALTER TABLE counters DROP CONSTRAINT IF EXISTS fk_counters_current_ticket;
ALTER TABLE counters 
    ADD CONSTRAINT counters_current_ticket_id_fkey 
    FOREIGN KEY (current_ticket_id) REFERENCES tickets(id) ON DELETE SET NULL;

-- 2. Explicit Foreign Key Resolution for Counter Department
ALTER TABLE counters DROP CONSTRAINT IF EXISTS counters_department_id_fkey;
ALTER TABLE counters 
    ADD CONSTRAINT counters_department_id_fkey 
    FOREIGN KEY (department_id) REFERENCES departments(id) ON DELETE CASCADE;

-- 3. Explicit Foreign Key Resolution for Ticket Department & Counter
ALTER TABLE tickets DROP CONSTRAINT IF EXISTS tickets_department_id_fkey;
ALTER TABLE tickets 
    ADD CONSTRAINT tickets_department_id_fkey 
    FOREIGN KEY (department_id) REFERENCES departments(id) ON DELETE CASCADE;

ALTER TABLE tickets DROP CONSTRAINT IF EXISTS tickets_assigned_counter_id_fkey;
ALTER TABLE tickets 
    ADD CONSTRAINT tickets_assigned_counter_id_fkey 
    FOREIGN KEY (assigned_counter_id) REFERENCES counters(id) ON DELETE SET NULL;

-- ============================================================================
-- 4. TICKETS INDEXES
-- ============================================================================
CREATE INDEX IF NOT EXISTS idx_tickets_queue_claim 
    ON tickets (department_id, status, priority_score DESC, generated_at ASC);

CREATE INDEX IF NOT EXISTS idx_tickets_assigned_counter 
    ON tickets (assigned_counter_id, status);

CREATE INDEX IF NOT EXISTS idx_tickets_status 
    ON tickets (status);

CREATE INDEX IF NOT EXISTS idx_tickets_ticket_number 
    ON tickets (ticket_number);

CREATE INDEX IF NOT EXISTS idx_tickets_generated_at 
    ON tickets (generated_at DESC);

CREATE INDEX IF NOT EXISTS idx_tickets_served_at 
    ON tickets (served_at DESC) 
    WHERE served_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_tickets_patient_phone 
    ON tickets (patient_phone) 
    WHERE patient_phone IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_tickets_patient_id 
    ON tickets (patient_id) 
    WHERE patient_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_tickets_original_ticket 
    ON tickets (original_ticket_id) 
    WHERE original_ticket_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_tickets_transferred_from 
    ON tickets (transferred_from_id) 
    WHERE transferred_from_id IS NOT NULL;

-- ============================================================================
-- 5. DEPARTMENTS & COUNTERS INDEXES
-- ============================================================================
CREATE INDEX IF NOT EXISTS idx_departments_code 
    ON departments (code);

CREATE INDEX IF NOT EXISTS idx_departments_active 
    ON departments (active);

CREATE INDEX IF NOT EXISTS idx_counters_department 
    ON counters (department_id);

CREATE INDEX IF NOT EXISTS idx_counters_status_enabled 
    ON counters (status, enabled) 
    WHERE is_deleted = FALSE;

CREATE INDEX IF NOT EXISTS idx_counters_current_ticket 
    ON counters (current_ticket_id) 
    WHERE current_ticket_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_counters_username 
    ON counters (username) 
    WHERE username IS NOT NULL AND is_deleted = FALSE;

-- ============================================================================
-- 6. DISPENSERS, DISPLAYS, DEVICES INDEXES
-- ============================================================================
CREATE INDEX IF NOT EXISTS idx_dispensers_dispenser_id 
    ON dispensers (dispenser_id);

CREATE INDEX IF NOT EXISTS idx_dispensers_username 
    ON dispensers (username) 
    WHERE username IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_displays_display_id 
    ON displays (display_id);

CREATE INDEX IF NOT EXISTS idx_displays_type 
    ON displays (type);

-- ============================================================================
-- 7. USERS & SESSIONS INDEXES
-- ============================================================================
CREATE INDEX IF NOT EXISTS idx_users_username 
    ON users (username);

CREATE INDEX IF NOT EXISTS idx_users_role 
    ON users (role);

CREATE INDEX IF NOT EXISTS idx_users_counter 
    ON users (counter_id) 
    WHERE counter_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_users_department 
    ON users (department_id) 
    WHERE department_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_user_refresh_tokens_lookup 
    ON user_refresh_tokens (token, expires_at) 
    WHERE revoked_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_user_refresh_tokens_user 
    ON user_refresh_tokens (user_id);

CREATE INDEX IF NOT EXISTS idx_user_sessions_lookup 
    ON user_sessions (session_token, expires_at);

CREATE INDEX IF NOT EXISTS idx_user_sessions_user 
    ON user_sessions (user_id);

-- ============================================================================
-- 8. CALL REQUESTS & ACTIVITIES INDEXES
-- ============================================================================
CREATE INDEX IF NOT EXISTS idx_temp_call_status 
    ON temporary_call_requests (status, requested_at ASC);

CREATE INDEX IF NOT EXISTS idx_activities_timestamp 
    ON activities (timestamp DESC);

CREATE INDEX IF NOT EXISTS idx_activities_action 
    ON activities (action);

CREATE INDEX IF NOT EXISTS idx_activities_ticket 
    ON activities (ticket_id) 
    WHERE ticket_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_activities_counter 
    ON activities (counter_id) 
    WHERE counter_id IS NOT NULL;
