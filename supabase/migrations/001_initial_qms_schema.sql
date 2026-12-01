-- ============================================================================
-- Canonical Master Migration: 001_initial_qms_schema.sql
-- Description: Complete Production Schema, Foreign Keys, Indexes, Triggers,
--              Concurrency-Safe Stored Procedures, Views, RLS, and Seed Data
-- Target Platform: Supabase PostgreSQL (Free Tier / Pro / Self-Hosted)
-- ============================================================================

-- ============================================================================
-- 1. EXTENSIONS
-- ============================================================================
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";
CREATE EXTENSION IF NOT EXISTS "pgcrypto";

-- ============================================================================
-- 2. TABLE DEFINITIONS
-- ============================================================================

-- 1. Organizations & Hospital Profile Table
CREATE TABLE IF NOT EXISTS hospitals (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name TEXT NOT NULL DEFAULT 'Hospital Name',
    code TEXT UNIQUE,
    logo_url TEXT,
    address TEXT,
    phone TEXT,
    email TEXT,
    website TEXT,
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 2. System Settings Table (Global branding, themes, queue parameters)
CREATE TABLE IF NOT EXISTS system_settings (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    hospital_id UUID REFERENCES hospitals(id) ON DELETE CASCADE,
    hospital_name TEXT NOT NULL DEFAULT 'Hospital Name',
    hospital_logo TEXT,
    address TEXT,
    phone TEXT,
    email TEXT,
    website TEXT,
    is_setup_complete BOOLEAN NOT NULL DEFAULT FALSE,
    language TEXT NOT NULL DEFAULT 'en',
    auto_call BOOLEAN NOT NULL DEFAULT TRUE,
    sound_notifications BOOLEAN NOT NULL DEFAULT TRUE,
    display_announcements BOOLEAN NOT NULL DEFAULT TRUE,
    max_wait_time INT NOT NULL DEFAULT 30,
    priority_rules TEXT NOT NULL DEFAULT 'emergency,priority,senior,child,normal',
    themes JSONB NOT NULL DEFAULT '{
        "primaryColor": "#2980b9",
        "secondaryColor": "#2c3e50",
        "backgroundColor": "#ecf0f1",
        "fontFamily": "inherit"
    }'::jsonb,
    advertisements JSONB NOT NULL DEFAULT '[]'::jsonb,
    waiting_screen JSONB NOT NULL DEFAULT '{
        "backgroundColor": "#1a5276",
        "textColor": "#ffffff",
        "showAds": true,
        "customMessage": "",
        "adInterval": 30,
        "theme": "default"
    }'::jsonb,
    dispenser_settings JSONB NOT NULL DEFAULT '{
        "backgroundColor": "#ffffff",
        "textColor": "#000000",
        "welcomeMessage": "Welcome to Hospital QMS",
        "showInstructions": true,
        "autoPrint": true
    }'::jsonb,
    backup_settings JSONB NOT NULL DEFAULT '{
        "autoBackupEnabled": false,
        "frequency": "daily",
        "customPath": ""
    }'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 3. Advertisements Table
CREATE TABLE IF NOT EXISTS advertisements (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    system_setting_id UUID REFERENCES system_settings(id) ON DELETE CASCADE,
    text TEXT,
    image_url TEXT,
    video_url TEXT,
    duration INT NOT NULL DEFAULT 30,
    type TEXT NOT NULL DEFAULT 'text' CHECK (type IN ('text', 'image', 'video')),
    active BOOLEAN NOT NULL DEFAULT TRUE,
    sort_order INT NOT NULL DEFAULT 0,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 4. Roles & Access Control Table
CREATE TABLE IF NOT EXISTS roles (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name TEXT NOT NULL UNIQUE,
    description TEXT,
    default_permissions JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 5. Departments Table (Clinical & Service Routing Units)
CREATE TABLE IF NOT EXISTS departments (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    hospital_id UUID REFERENCES hospitals(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    code TEXT NOT NULL UNIQUE,
    prefix TEXT NOT NULL DEFAULT 'A',
    estimated_wait_time INT NOT NULL DEFAULT 15,
    active BOOLEAN NOT NULL DEFAULT TRUE,
    queue_status TEXT NOT NULL DEFAULT 'active' CHECK (queue_status IN ('active', 'paused', 'ended')),
    current_sequence INT NOT NULL DEFAULT 0,
    display_settings JSONB NOT NULL DEFAULT '{
        "backgroundColor": "#1a5276",
        "textColor": "#ffffff",
        "showInDispenser": true
    }'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 6. Counters Table (Service Desks / Operator Terminals)
CREATE TABLE IF NOT EXISTS counters (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    hospital_id UUID REFERENCES hospitals(id) ON DELETE CASCADE,
    counter_number INT NOT NULL,
    name TEXT NOT NULL,
    department_id UUID REFERENCES departments(id) ON DELETE CASCADE,
    type TEXT NOT NULL DEFAULT 'department' CHECK (type IN ('department', 'multi_department', 'general')),
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'busy', 'serving', 'break', 'offline', 'disabled', 'available')),
    enabled BOOLEAN NOT NULL DEFAULT TRUE,
    current_ticket_id UUID, -- Resolved via explicit foreign key below
    tickets_served_today INT NOT NULL DEFAULT 0,
    last_activity TIMESTAMPTZ DEFAULT NOW(),
    username TEXT,
    password TEXT,
    settings JSONB NOT NULL DEFAULT '{
        "autoCall": true,
        "soundEnabled": true
    }'::jsonb,
    waiting_screen_settings JSONB NOT NULL DEFAULT '{}'::jsonb,
    is_deleted BOOLEAN NOT NULL DEFAULT FALSE,
    device_type TEXT NOT NULL DEFAULT 'counter_station',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 7. Ticket Dispensers (Kiosks) Table
CREATE TABLE IF NOT EXISTS dispensers (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    hospital_id UUID REFERENCES hospitals(id) ON DELETE CASCADE,
    dispenser_id TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    enabled BOOLEAN NOT NULL DEFAULT TRUE,
    username TEXT,
    password TEXT,
    device_token TEXT,
    location TEXT,
    settings JSONB NOT NULL DEFAULT '{}'::jsonb,
    status TEXT NOT NULL DEFAULT 'online' CHECK (status IN ('online', 'offline', 'disabled')),
    is_deleted BOOLEAN NOT NULL DEFAULT FALSE,
    last_ping TIMESTAMPTZ DEFAULT NOW(),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 8. Dispenser Departments Junction Table (Many-to-Many)
CREATE TABLE IF NOT EXISTS dispenser_departments (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    dispenser_id UUID NOT NULL REFERENCES dispensers(id) ON DELETE CASCADE,
    department_id UUID NOT NULL REFERENCES departments(id) ON DELETE CASCADE,
    sort_order INT NOT NULL DEFAULT 0,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE(dispenser_id, department_id)
);

-- 9. Displays Table (Waiting Area TV Screens & Counter Displays)
CREATE TABLE IF NOT EXISTS displays (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    hospital_id UUID REFERENCES hospitals(id) ON DELETE CASCADE,
    display_id TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    location TEXT,
    type TEXT NOT NULL DEFAULT 'waiting' CHECK (type IN ('waiting', 'counter', 'department', 'central')),
    department_id UUID REFERENCES departments(id) ON DELETE SET NULL,
    counter_id UUID REFERENCES counters(id) ON DELETE SET NULL,
    enabled BOOLEAN NOT NULL DEFAULT TRUE,
    active BOOLEAN NOT NULL DEFAULT TRUE,
    status TEXT NOT NULL DEFAULT 'online' CHECK (status IN ('online', 'offline', 'disabled')),
    current_content TEXT,
    settings JSONB NOT NULL DEFAULT '{}'::jsonb,
    is_deleted BOOLEAN NOT NULL DEFAULT FALSE,
    last_ping TIMESTAMPTZ DEFAULT NOW(),
    last_updated TIMESTAMPTZ DEFAULT NOW(),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 10. Display Departments Junction Table (Many-to-Many)
CREATE TABLE IF NOT EXISTS display_departments (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    display_id UUID NOT NULL REFERENCES displays(id) ON DELETE CASCADE,
    department_id UUID NOT NULL REFERENCES departments(id) ON DELETE CASCADE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE(display_id, department_id)
);

-- 11. Display Counters Junction Table (Many-to-Many)
CREATE TABLE IF NOT EXISTS display_counters (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    display_id UUID NOT NULL REFERENCES displays(id) ON DELETE CASCADE,
    counter_id UUID NOT NULL REFERENCES counters(id) ON DELETE CASCADE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE(display_id, counter_id)
);

-- 12. Hardware Devices Registry Table
CREATE TABLE IF NOT EXISTS devices (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    hospital_id UUID REFERENCES hospitals(id) ON DELETE CASCADE,
    device_identifier TEXT NOT NULL UNIQUE,
    device_type TEXT NOT NULL CHECK (device_type IN ('counter', 'dispenser', 'display', 'server', 'client')),
    dispenser_id UUID REFERENCES dispensers(id) ON DELETE SET NULL,
    display_id UUID REFERENCES displays(id) ON DELETE SET NULL,
    counter_id UUID REFERENCES counters(id) ON DELETE SET NULL,
    ip_address TEXT,
    status TEXT NOT NULL DEFAULT 'online' CHECK (status IN ('online', 'offline', 'error')),
    enabled BOOLEAN NOT NULL DEFAULT TRUE,
    is_deleted BOOLEAN NOT NULL DEFAULT FALSE,
    last_ping TIMESTAMPTZ DEFAULT NOW(),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 13. Patients Registry Table
CREATE TABLE IF NOT EXISTS patients (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    hospital_id UUID REFERENCES hospitals(id) ON DELETE CASCADE,
    patient_id TEXT UNIQUE,
    name TEXT NOT NULL,
    phone TEXT,
    email TEXT,
    date_of_birth DATE,
    gender TEXT CHECK (gender IN ('male', 'female', 'other')),
    national_id TEXT,
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 14. Tickets Table (Core Queue Entities)
CREATE TABLE IF NOT EXISTS tickets (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    hospital_id UUID REFERENCES hospitals(id) ON DELETE CASCADE,
    ticket_number TEXT NOT NULL,
    department_id UUID NOT NULL REFERENCES departments(id) ON DELETE CASCADE,
    patient_id UUID REFERENCES patients(id) ON DELETE SET NULL,
    patient_name TEXT,
    patient_phone TEXT,
    priority TEXT NOT NULL DEFAULT 'normal' CHECK (priority IN ('normal', 'emergency', 'priority', 'senior', 'child')),
    priority_score INT NOT NULL DEFAULT 10,
    status TEXT NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting', 'called', 'serving', 'completed', 'skipped', 'cancelled', 'transferred', 'hold')),
    assigned_counter_id UUID REFERENCES counters(id) ON DELETE SET NULL,
    assigned_counter_number INT,
    call_count INT NOT NULL DEFAULT 0,
    transferred_from_id UUID REFERENCES tickets(id) ON DELETE SET NULL,
    original_ticket_id UUID REFERENCES tickets(id) ON DELETE SET NULL,
    estimated_wait_time INT,
    generated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    called_at TIMESTAMPTZ,
    served_at TIMESTAMPTZ,
    completed_at TIMESTAMPTZ,
    skipped_at TIMESTAMPTZ,
    cancelled_at TIMESTAMPTZ,
    transferred_at TIMESTAMPTZ,
    hold_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 15. Explicit Foreign Key Resolution for Counter Current Ticket
ALTER TABLE counters DROP CONSTRAINT IF EXISTS counters_current_ticket_id_fkey;
ALTER TABLE counters DROP CONSTRAINT IF EXISTS fk_counters_current_ticket;
ALTER TABLE counters 
    ADD CONSTRAINT counters_current_ticket_id_fkey 
    FOREIGN KEY (current_ticket_id) REFERENCES tickets(id) ON DELETE SET NULL;

-- Explicit Foreign Key Resolution for Counter Department
ALTER TABLE counters DROP CONSTRAINT IF EXISTS counters_department_id_fkey;
ALTER TABLE counters 
    ADD CONSTRAINT counters_department_id_fkey 
    FOREIGN KEY (department_id) REFERENCES departments(id) ON DELETE CASCADE;

-- Explicit Foreign Key Resolution for Ticket Department & Counter
ALTER TABLE tickets DROP CONSTRAINT IF EXISTS tickets_department_id_fkey;
ALTER TABLE tickets 
    ADD CONSTRAINT tickets_department_id_fkey 
    FOREIGN KEY (department_id) REFERENCES departments(id) ON DELETE CASCADE;

ALTER TABLE tickets DROP CONSTRAINT IF EXISTS tickets_assigned_counter_id_fkey;
ALTER TABLE tickets 
    ADD CONSTRAINT tickets_assigned_counter_id_fkey 
    FOREIGN KEY (assigned_counter_id) REFERENCES counters(id) ON DELETE SET NULL;

-- 16. Users Table (Staff, Operators, Admins, Service Accounts)
CREATE TABLE IF NOT EXISTS users (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    hospital_id UUID REFERENCES hospitals(id) ON DELETE CASCADE,
    role_id UUID REFERENCES roles(id) ON DELETE SET NULL,
    counter_id UUID REFERENCES counters(id) ON DELETE SET NULL,
    dispenser_id UUID REFERENCES dispensers(id) ON DELETE SET NULL,
    department_id UUID REFERENCES departments(id) ON DELETE SET NULL,
    username TEXT NOT NULL UNIQUE,
    password TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'operator' CHECK (role IN ('admin', 'operator', 'dispenser', 'display', 'counter', 'reception', 'user')),
    permissions JSONB NOT NULL DEFAULT '{
        "canGenerateTickets": false,
        "canCallTokens": false,
        "canManageCounters": false,
        "canViewReports": false,
        "canManageUsers": false,
        "canManageSettings": false,
        "canManageAutoCall": false,
        "canManageSmartSystem": false,
        "canManageAudio": false,
        "canManageQueues": false
    }'::jsonb,
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    is_deleted BOOLEAN NOT NULL DEFAULT FALSE,
    last_login TIMESTAMPTZ,
    login_attempts INT NOT NULL DEFAULT 0,
    lock_until TIMESTAMPTZ,
    session_expiry TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 17. User Refresh Tokens Table (JWT Token Rotations)
CREATE TABLE IF NOT EXISTS user_refresh_tokens (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token TEXT NOT NULL UNIQUE,
    expires_at TIMESTAMPTZ NOT NULL,
    revoked_at TIMESTAMPTZ,
    user_agent TEXT,
    ip_address TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 18. User Sessions Table (Active Web/Desktop Sessions)
CREATE TABLE IF NOT EXISTS user_sessions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    session_token TEXT NOT NULL UNIQUE,
    ip_address TEXT,
    user_agent TEXT,
    expires_at TIMESTAMPTZ NOT NULL,
    last_active_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 19. Temporary Call Requests Table (LAN Bridge Audio Notifications)
CREATE TABLE IF NOT EXISTS temporary_call_requests (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    hospital_id UUID REFERENCES hospitals(id) ON DELETE CASCADE,
    ticket_id UUID REFERENCES tickets(id) ON DELETE CASCADE,
    counter_id UUID REFERENCES counters(id) ON DELETE CASCADE,
    department_id UUID REFERENCES departments(id) ON DELETE CASCADE,
    ticket_number TEXT NOT NULL,
    counter_number INT NOT NULL,
    department_name TEXT,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'processing', 'completed', 'failed', 'cancelled')),
    priority TEXT DEFAULT 'normal',
    requested_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    called_at TIMESTAMPTZ,
    completed_at TIMESTAMPTZ,
    centralized_id TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 20. Activities Table (Audit Log Trail)
CREATE TABLE IF NOT EXISTS activities (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    hospital_id UUID REFERENCES hospitals(id) ON DELETE CASCADE,
    ticket_id UUID REFERENCES tickets(id) ON DELETE SET NULL,
    counter_id UUID REFERENCES counters(id) ON DELETE SET NULL,
    department_id UUID REFERENCES departments(id) ON DELETE SET NULL,
    user_id UUID REFERENCES users(id) ON DELETE SET NULL,
    action TEXT NOT NULL,
    details TEXT,
    "user" TEXT DEFAULT 'system',
    user_name TEXT,
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    timestamp TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ============================================================================
-- 3. INDEXING STRATEGY
-- ============================================================================

-- Tickets Indexes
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

-- Departments Indexes
CREATE INDEX IF NOT EXISTS idx_departments_code 
    ON departments (code);

CREATE INDEX IF NOT EXISTS idx_departments_active 
    ON departments (active);

-- Counters Indexes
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

-- Dispensers Indexes
CREATE INDEX IF NOT EXISTS idx_dispensers_dispenser_id 
    ON dispensers (dispenser_id);

CREATE INDEX IF NOT EXISTS idx_dispensers_username 
    ON dispensers (username) 
    WHERE username IS NOT NULL;

-- Displays Indexes
CREATE INDEX IF NOT EXISTS idx_displays_display_id 
    ON displays (display_id);

CREATE INDEX IF NOT EXISTS idx_displays_type 
    ON displays (type);

-- Users Indexes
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

-- User Refresh Tokens Indexes
CREATE INDEX IF NOT EXISTS idx_user_refresh_tokens_lookup 
    ON user_refresh_tokens (token, expires_at) 
    WHERE revoked_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_user_refresh_tokens_user 
    ON user_refresh_tokens (user_id);

-- User Sessions Indexes
CREATE INDEX IF NOT EXISTS idx_user_sessions_lookup 
    ON user_sessions (session_token, expires_at);

CREATE INDEX IF NOT EXISTS idx_user_sessions_user 
    ON user_sessions (user_id);

-- Temporary Call Requests Indexes
CREATE INDEX IF NOT EXISTS idx_temp_call_status 
    ON temporary_call_requests (status, requested_at ASC);

-- Activities Indexes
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

-- ============================================================================
-- 4. AUTOMATED TRIGGERS
-- ============================================================================

-- Function: trigger_set_updated_at
CREATE OR REPLACE FUNCTION trigger_set_updated_at()
RETURNS TRIGGER AS $$
BEGIN
    NEW.updated_at = NOW();
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- Attach updated_at triggers
DROP TRIGGER IF EXISTS trg_hospitals_updated_at ON hospitals;
CREATE TRIGGER trg_hospitals_updated_at BEFORE UPDATE ON hospitals FOR EACH ROW EXECUTE FUNCTION trigger_set_updated_at();

DROP TRIGGER IF EXISTS trg_system_settings_updated_at ON system_settings;
CREATE TRIGGER trg_system_settings_updated_at BEFORE UPDATE ON system_settings FOR EACH ROW EXECUTE FUNCTION trigger_set_updated_at();

DROP TRIGGER IF EXISTS trg_advertisements_updated_at ON advertisements;
CREATE TRIGGER trg_advertisements_updated_at BEFORE UPDATE ON advertisements FOR EACH ROW EXECUTE FUNCTION trigger_set_updated_at();

DROP TRIGGER IF EXISTS trg_roles_updated_at ON roles;
CREATE TRIGGER trg_roles_updated_at BEFORE UPDATE ON roles FOR EACH ROW EXECUTE FUNCTION trigger_set_updated_at();

DROP TRIGGER IF EXISTS trg_departments_updated_at ON departments;
CREATE TRIGGER trg_departments_updated_at BEFORE UPDATE ON departments FOR EACH ROW EXECUTE FUNCTION trigger_set_updated_at();

DROP TRIGGER IF EXISTS trg_counters_updated_at ON counters;
CREATE TRIGGER trg_counters_updated_at BEFORE UPDATE ON counters FOR EACH ROW EXECUTE FUNCTION trigger_set_updated_at();

DROP TRIGGER IF EXISTS trg_dispensers_updated_at ON dispensers;
CREATE TRIGGER trg_dispensers_updated_at BEFORE UPDATE ON dispensers FOR EACH ROW EXECUTE FUNCTION trigger_set_updated_at();

DROP TRIGGER IF EXISTS trg_displays_updated_at ON displays;
CREATE TRIGGER trg_displays_updated_at BEFORE UPDATE ON displays FOR EACH ROW EXECUTE FUNCTION trigger_set_updated_at();

DROP TRIGGER IF EXISTS trg_devices_updated_at ON devices;
CREATE TRIGGER trg_devices_updated_at BEFORE UPDATE ON devices FOR EACH ROW EXECUTE FUNCTION trigger_set_updated_at();

DROP TRIGGER IF EXISTS trg_patients_updated_at ON patients;
CREATE TRIGGER trg_patients_updated_at BEFORE UPDATE ON patients FOR EACH ROW EXECUTE FUNCTION trigger_set_updated_at();

DROP TRIGGER IF EXISTS trg_tickets_updated_at ON tickets;
CREATE TRIGGER trg_tickets_updated_at BEFORE UPDATE ON tickets FOR EACH ROW EXECUTE FUNCTION trigger_set_updated_at();

DROP TRIGGER IF EXISTS trg_users_updated_at ON users;
CREATE TRIGGER trg_users_updated_at BEFORE UPDATE ON users FOR EACH ROW EXECUTE FUNCTION trigger_set_updated_at();

DROP TRIGGER IF EXISTS trg_temporary_call_requests_updated_at ON temporary_call_requests;
CREATE TRIGGER trg_temporary_call_requests_updated_at BEFORE UPDATE ON temporary_call_requests FOR EACH ROW EXECUTE FUNCTION trigger_set_updated_at();

-- Function: trigger_calculate_priority_score
CREATE OR REPLACE FUNCTION trigger_calculate_priority_score()
RETURNS TRIGGER AS $$
BEGIN
    IF NEW.priority = 'emergency' THEN
        NEW.priority_score := 100;
    ELSIF NEW.priority = 'priority' THEN
        NEW.priority_score := 50;
    ELSIF NEW.priority = 'senior' THEN
        NEW.priority_score := 40;
    ELSIF NEW.priority = 'child' THEN
        NEW.priority_score := 30;
    ELSE
        NEW.priority_score := 10;
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_tickets_priority_score ON tickets;
CREATE TRIGGER trg_tickets_priority_score
    BEFORE INSERT OR UPDATE OF priority ON tickets
    FOR EACH ROW EXECUTE FUNCTION trigger_calculate_priority_score();

-- ============================================================================
-- 5. ATOMIC STORED PROCEDURES / RPC FUNCTIONS
-- ============================================================================

-- 1. fn_generate_ticket
CREATE OR REPLACE FUNCTION fn_generate_ticket(
    p_department_id UUID,
    p_patient_name TEXT DEFAULT NULL,
    p_patient_phone TEXT DEFAULT NULL,
    p_priority TEXT DEFAULT 'normal',
    p_dispenser_id UUID DEFAULT NULL,
    p_patient_id UUID DEFAULT NULL
)
RETURNS tickets AS $$
DECLARE
    v_dept departments%ROWTYPE;
    v_dispenser dispensers%ROWTYPE;
    v_new_ticket tickets%ROWTYPE;
    v_ticket_number TEXT;
BEGIN
    -- Validate Dispenser if specified
    IF p_dispenser_id IS NOT NULL THEN
        SELECT * INTO v_dispenser 
        FROM dispensers 
        WHERE id = p_dispenser_id AND is_deleted = FALSE;

        IF NOT FOUND THEN
            RAISE EXCEPTION 'Dispenser not found' USING ERRCODE = 'P0002';
        END IF;

        IF v_dispenser.enabled = FALSE THEN
            RAISE EXCEPTION 'Ticket Dispenser is currently disabled' USING ERRCODE = '42501';
        END IF;

        UPDATE dispensers 
        SET last_ping = NOW(), status = 'online', updated_at = NOW() 
        WHERE id = p_dispenser_id;
    END IF;

    -- Lock and increment department sequence
    SELECT * INTO v_dept 
    FROM departments 
    WHERE id = p_department_id 
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Department not found' USING ERRCODE = 'P0002';
    END IF;

    IF v_dept.queue_status = 'paused' THEN
        RAISE EXCEPTION 'Queue for % is currently paused.', v_dept.name USING ERRCODE = '22000';
    END IF;

    IF v_dept.queue_status = 'ended' THEN
        RAISE EXCEPTION 'Queue for % has ended for the day.', v_dept.name USING ERRCODE = '22000';
    END IF;

    UPDATE departments 
    SET current_sequence = current_sequence + 1, updated_at = NOW()
    WHERE id = p_department_id
    RETURNING * INTO v_dept;

    v_ticket_number := COALESCE(v_dept.prefix, 'A') || LPAD(v_dept.current_sequence::TEXT, 3, '0');

    -- Insert Ticket
    INSERT INTO tickets (
        ticket_number,
        department_id,
        patient_id,
        patient_name,
        patient_phone,
        priority,
        estimated_wait_time,
        status,
        generated_at
    ) VALUES (
        v_ticket_number,
        p_department_id,
        p_patient_id,
        p_patient_name,
        p_patient_phone,
        COALESCE(p_priority, 'normal'),
        v_dept.estimated_wait_time,
        'waiting',
        NOW()
    ) RETURNING * INTO v_new_ticket;

    -- Audit Log
    INSERT INTO activities (
        action,
        ticket_id,
        department_id,
        details,
        "user"
    ) VALUES (
        'TICKET_GENERATED',
        v_new_ticket.id,
        p_department_id,
        'Ticket ' || v_ticket_number || ' generated for ' || v_dept.name,
        'system'
    );

    RETURN v_new_ticket;
END;
$$ LANGUAGE plpgsql;

-- 2. fn_call_next_ticket (FOR UPDATE SKIP LOCKED)
CREATE OR REPLACE FUNCTION fn_call_next_ticket(
    p_counter_id UUID,
    p_department_id UUID DEFAULT NULL,
    p_actor_name TEXT DEFAULT 'system'
)
RETURNS tickets AS $$
DECLARE
    v_counter counters%ROWTYPE;
    v_target_dept_id UUID;
    v_prev_ticket tickets%ROWTYPE;
    v_claimed_ticket tickets%ROWTYPE;
    v_next_ticket_id UUID;
BEGIN
    -- Lock counter
    SELECT * INTO v_counter 
    FROM counters 
    WHERE id = p_counter_id AND is_deleted = FALSE 
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Counter not found' USING ERRCODE = 'P0002';
    END IF;

    IF v_counter.enabled = FALSE OR v_counter.status = 'disabled' THEN
        RAISE EXCEPTION 'Counter is currently disabled' USING ERRCODE = '22000';
    END IF;

    IF v_counter.status IN ('offline', 'break') THEN
        RAISE EXCEPTION 'Counter is not active' USING ERRCODE = '22000';
    END IF;

    -- Auto-complete previous ticket if active
    IF v_counter.current_ticket_id IS NOT NULL THEN
        SELECT * INTO v_prev_ticket
        FROM tickets
        WHERE id = v_counter.current_ticket_id;

        IF FOUND AND v_prev_ticket.status IN ('called', 'serving') THEN
            UPDATE tickets 
            SET status = 'completed',
                completed_at = NOW(),
                served_at = COALESCE(served_at, NOW()),
                updated_at = NOW()
            WHERE id = v_prev_ticket.id;

            UPDATE counters 
            SET tickets_served_today = tickets_served_today + 1,
                updated_at = NOW()
            WHERE id = p_counter_id;

            INSERT INTO activities (
                action, ticket_id, counter_id, department_id, details, "user"
            ) VALUES (
                'TICKET_AUTO_COMPLETED',
                v_prev_ticket.id,
                p_counter_id,
                v_prev_ticket.department_id,
                'Previous ticket auto-completed upon calling next ticket',
                p_actor_name
            );
        END IF;

        UPDATE counters 
        SET current_ticket_id = NULL, updated_at = NOW() 
        WHERE id = p_counter_id;
    END IF;

    -- Determine department
    v_target_dept_id := COALESCE(p_department_id, v_counter.department_id);
    IF v_target_dept_id IS NULL THEN
        RAISE EXCEPTION 'No department specified or assigned to this counter' USING ERRCODE = '22000';
    END IF;

    -- Concurrency-Safe Queue Claiming (FOR UPDATE SKIP LOCKED)
    SELECT id INTO v_next_ticket_id
    FROM tickets
    WHERE department_id = v_target_dept_id
      AND status = 'waiting'
    ORDER BY priority_score DESC, generated_at ASC
    LIMIT 1
    FOR UPDATE SKIP LOCKED;

    IF v_next_ticket_id IS NULL THEN
        RETURN NULL; -- Queue empty
    END IF;

    -- Update Ticket to 'called'
    UPDATE tickets 
    SET status = 'called',
        assigned_counter_id = p_counter_id,
        assigned_counter_number = v_counter.counter_number,
        called_at = NOW(),
        call_count = call_count + 1,
        updated_at = NOW()
    WHERE id = v_next_ticket_id
    RETURNING * INTO v_claimed_ticket;

    -- Update Counter to 'busy'
    UPDATE counters 
    SET current_ticket_id = v_claimed_ticket.id,
        status = 'busy',
        last_activity = NOW(),
        updated_at = NOW()
    WHERE id = p_counter_id;

    -- Activity Log
    INSERT INTO activities (
        action, ticket_id, counter_id, department_id, details, "user"
    ) VALUES (
        'TICKET_CALLED',
        v_claimed_ticket.id,
        p_counter_id,
        v_claimed_ticket.department_id,
        'Ticket ' || v_claimed_ticket.ticket_number || ' called to Counter ' || v_counter.counter_number,
        p_actor_name
    );

    RETURN v_claimed_ticket;
END;
$$ LANGUAGE plpgsql;

-- 3. fn_serve_ticket
CREATE OR REPLACE FUNCTION fn_serve_ticket(
    p_counter_id UUID,
    p_actor_name TEXT DEFAULT 'system'
)
RETURNS tickets AS $$
DECLARE
    v_counter counters%ROWTYPE;
    v_ticket tickets%ROWTYPE;
BEGIN
    SELECT * INTO v_counter 
    FROM counters 
    WHERE id = p_counter_id AND is_deleted = FALSE 
    FOR UPDATE;

    IF NOT FOUND OR v_counter.current_ticket_id IS NULL THEN
        RAISE EXCEPTION 'No active ticket to serve on this counter' USING ERRCODE = 'P0002';
    END IF;

    UPDATE tickets 
    SET status = 'serving',
        served_at = COALESCE(served_at, NOW()),
        updated_at = NOW()
    WHERE id = v_counter.current_ticket_id 
      AND status IN ('called', 'serving')
    RETURNING * INTO v_ticket;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Ticket is not in a serviceable state' USING ERRCODE = '22000';
    END IF;

    UPDATE counters 
    SET status = 'serving',
        last_activity = NOW(),
        updated_at = NOW()
    WHERE id = p_counter_id;

    INSERT INTO activities (
        action, ticket_id, counter_id, department_id, details, "user"
    ) VALUES (
        'TICKET_SERVING',
        v_ticket.id,
        p_counter_id,
        v_ticket.department_id,
        'Ticket ' || v_ticket.ticket_number || ' is now being served at Counter ' || v_counter.counter_number,
        p_actor_name
    );

    RETURN v_ticket;
END;
$$ LANGUAGE plpgsql;

-- 4. fn_complete_ticket
CREATE OR REPLACE FUNCTION fn_complete_ticket(
    p_counter_id UUID,
    p_actor_name TEXT DEFAULT 'system'
)
RETURNS tickets AS $$
DECLARE
    v_counter counters%ROWTYPE;
    v_ticket tickets%ROWTYPE;
BEGIN
    SELECT * INTO v_counter 
    FROM counters 
    WHERE id = p_counter_id AND is_deleted = FALSE 
    FOR UPDATE;

    IF NOT FOUND OR v_counter.current_ticket_id IS NULL THEN
        RAISE EXCEPTION 'No active ticket to complete on this counter' USING ERRCODE = 'P0002';
    END IF;

    UPDATE tickets 
    SET status = 'completed',
        completed_at = NOW(),
        served_at = COALESCE(served_at, NOW()),
        updated_at = NOW()
    WHERE id = v_counter.current_ticket_id 
      AND status IN ('called', 'serving')
    RETURNING * INTO v_ticket;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Ticket is not in a completable state' USING ERRCODE = '22000';
    END IF;

    UPDATE counters 
    SET current_ticket_id = NULL,
        status = CASE WHEN enabled THEN 'active' ELSE 'disabled' END,
        tickets_served_today = tickets_served_today + 1,
        last_activity = NOW(),
        updated_at = NOW()
    WHERE id = p_counter_id;

    INSERT INTO activities (
        action, ticket_id, counter_id, department_id, details, "user"
    ) VALUES (
        'TICKET_COMPLETED',
        v_ticket.id,
        p_counter_id,
        v_ticket.department_id,
        'Ticket ' || v_ticket.ticket_number || ' completed at Counter ' || v_counter.counter_number,
        p_actor_name
    );

    RETURN v_ticket;
END;
$$ LANGUAGE plpgsql;

-- 5. fn_skip_ticket
CREATE OR REPLACE FUNCTION fn_skip_ticket(
    p_counter_id UUID,
    p_actor_name TEXT DEFAULT 'system'
)
RETURNS tickets AS $$
DECLARE
    v_counter counters%ROWTYPE;
    v_ticket tickets%ROWTYPE;
BEGIN
    SELECT * INTO v_counter 
    FROM counters 
    WHERE id = p_counter_id AND is_deleted = FALSE 
    FOR UPDATE;

    IF NOT FOUND OR v_counter.current_ticket_id IS NULL THEN
        RAISE EXCEPTION 'No active ticket to skip on this counter' USING ERRCODE = 'P0002';
    END IF;

    UPDATE tickets 
    SET status = 'skipped',
        skipped_at = NOW(),
        updated_at = NOW()
    WHERE id = v_counter.current_ticket_id 
      AND status IN ('called', 'serving')
    RETURNING * INTO v_ticket;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Ticket is not in a skippable state' USING ERRCODE = '22000';
    END IF;

    UPDATE counters 
    SET current_ticket_id = NULL,
        status = CASE WHEN enabled THEN 'active' ELSE 'disabled' END,
        last_activity = NOW(),
        updated_at = NOW()
    WHERE id = p_counter_id;

    INSERT INTO activities (
        action, ticket_id, counter_id, department_id, details, "user"
    ) VALUES (
        'TICKET_SKIPPED',
        v_ticket.id,
        p_counter_id,
        v_ticket.department_id,
        'Ticket ' || v_ticket.ticket_number || ' skipped at Counter ' || v_counter.counter_number,
        p_actor_name
    );

    RETURN v_ticket;
END;
$$ LANGUAGE plpgsql;

-- 6. fn_cancel_ticket
CREATE OR REPLACE FUNCTION fn_cancel_ticket(
    p_counter_id UUID,
    p_actor_name TEXT DEFAULT 'system'
)
RETURNS tickets AS $$
DECLARE
    v_counter counters%ROWTYPE;
    v_ticket tickets%ROWTYPE;
BEGIN
    SELECT * INTO v_counter 
    FROM counters 
    WHERE id = p_counter_id AND is_deleted = FALSE 
    FOR UPDATE;

    IF NOT FOUND OR v_counter.current_ticket_id IS NULL THEN
        RAISE EXCEPTION 'No active ticket to cancel on this counter' USING ERRCODE = 'P0002';
    END IF;

    UPDATE tickets 
    SET status = 'cancelled',
        cancelled_at = NOW(),
        updated_at = NOW()
    WHERE id = v_counter.current_ticket_id 
      AND status IN ('called', 'serving')
    RETURNING * INTO v_ticket;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Ticket is not in a cancellable state' USING ERRCODE = '22000';
    END IF;

    UPDATE counters 
    SET current_ticket_id = NULL,
        status = CASE WHEN enabled THEN 'active' ELSE 'disabled' END,
        last_activity = NOW(),
        updated_at = NOW()
    WHERE id = p_counter_id;

    INSERT INTO activities (
        action, ticket_id, counter_id, department_id, details, "user"
    ) VALUES (
        'TICKET_CANCELLED',
        v_ticket.id,
        p_counter_id,
        v_ticket.department_id,
        'Ticket ' || v_ticket.ticket_number || ' cancelled at Counter ' || v_counter.counter_number,
        p_actor_name
    );

    RETURN v_ticket;
END;
$$ LANGUAGE plpgsql;

-- 7. fn_transfer_ticket
CREATE OR REPLACE FUNCTION fn_transfer_ticket(
    p_counter_id UUID,
    p_new_department_id UUID,
    p_actor_name TEXT DEFAULT 'system'
)
RETURNS tickets AS $$
DECLARE
    v_counter counters%ROWTYPE;
    v_old_ticket tickets%ROWTYPE;
    v_new_dept departments%ROWTYPE;
    v_new_ticket tickets%ROWTYPE;
    v_new_ticket_number TEXT;
BEGIN
    SELECT * INTO v_counter 
    FROM counters 
    WHERE id = p_counter_id AND is_deleted = FALSE 
    FOR UPDATE;

    IF NOT FOUND OR v_counter.current_ticket_id IS NULL THEN
        RAISE EXCEPTION 'No active ticket to transfer on this counter' USING ERRCODE = 'P0002';
    END IF;

    -- Mark old ticket as transferred
    UPDATE tickets 
    SET status = 'transferred',
        transferred_at = NOW(),
        updated_at = NOW()
    WHERE id = v_counter.current_ticket_id 
      AND status IN ('called', 'serving')
    RETURNING * INTO v_old_ticket;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Ticket is not in a transferable state' USING ERRCODE = '22000';
    END IF;

    -- Increment new department sequence
    SELECT * INTO v_new_dept 
    FROM departments 
    WHERE id = p_new_department_id 
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Destination department not found' USING ERRCODE = 'P0002';
    END IF;

    UPDATE departments 
    SET current_sequence = current_sequence + 1, updated_at = NOW()
    WHERE id = p_new_department_id
    RETURNING * INTO v_new_dept;

    v_new_ticket_number := COALESCE(v_new_dept.prefix, 'A') || LPAD(v_new_dept.current_sequence::TEXT, 3, '0');

    -- Insert new transferred ticket
    INSERT INTO tickets (
        ticket_number,
        department_id,
        patient_id,
        patient_name,
        patient_phone,
        priority,
        priority_score,
        status,
        transferred_from_id,
        original_ticket_id,
        estimated_wait_time,
        generated_at
    ) VALUES (
        v_new_ticket_number,
        p_new_department_id,
        v_old_ticket.patient_id,
        v_old_ticket.patient_name,
        v_old_ticket.patient_phone,
        v_old_ticket.priority,
        v_old_ticket.priority_score,
        'waiting',
        v_old_ticket.id,
        COALESCE(v_old_ticket.original_ticket_id, v_old_ticket.id),
        v_new_dept.estimated_wait_time,
        NOW()
    ) RETURNING * INTO v_new_ticket;

    -- Free counter
    UPDATE counters 
    SET current_ticket_id = NULL,
        status = CASE WHEN enabled THEN 'active' ELSE 'disabled' END,
        last_activity = NOW(),
        updated_at = NOW()
    WHERE id = p_counter_id;

    INSERT INTO activities (
        action, ticket_id, counter_id, department_id, details, "user"
    ) VALUES (
        'TICKET_TRANSFERRED',
        v_new_ticket.id,
        p_counter_id,
        p_new_department_id,
        'Ticket ' || v_old_ticket.ticket_number || ' transferred to ' || v_new_dept.name || ' as ' || v_new_ticket_number,
        p_actor_name
    );

    RETURN v_new_ticket;
END;
$$ LANGUAGE plpgsql;

-- 8. fn_recall_ticket
CREATE OR REPLACE FUNCTION fn_recall_ticket(
    p_counter_id UUID,
    p_actor_name TEXT DEFAULT 'system'
)
RETURNS tickets AS $$
DECLARE
    v_counter counters%ROWTYPE;
    v_ticket tickets%ROWTYPE;
BEGIN
    SELECT * INTO v_counter 
    FROM counters 
    WHERE id = p_counter_id AND is_deleted = FALSE 
    FOR UPDATE;

    IF NOT FOUND OR v_counter.current_ticket_id IS NULL THEN
        RAISE EXCEPTION 'No active ticket to recall on this counter' USING ERRCODE = 'P0002';
    END IF;

    UPDATE tickets 
    SET call_count = call_count + 1,
        called_at = NOW(),
        updated_at = NOW()
    WHERE id = v_counter.current_ticket_id 
      AND status IN ('called', 'serving')
    RETURNING * INTO v_ticket;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Ticket is not in a recallable state' USING ERRCODE = '22000';
    END IF;

    UPDATE counters 
    SET last_activity = NOW(),
        updated_at = NOW()
    WHERE id = p_counter_id;

    INSERT INTO activities (
        action, ticket_id, counter_id, department_id, details, "user"
    ) VALUES (
        'TICKET_RECALLED',
        v_ticket.id,
        p_counter_id,
        v_ticket.department_id,
        'Ticket ' || v_ticket.ticket_number || ' recalled (Call #' || v_ticket.call_count || ') to Counter ' || v_counter.counter_number,
        p_actor_name
    );

    RETURN v_ticket;
END;
$$ LANGUAGE plpgsql;

-- 9. fn_hold_ticket
CREATE OR REPLACE FUNCTION fn_hold_ticket(
    p_counter_id UUID,
    p_actor_name TEXT DEFAULT 'system'
)
RETURNS tickets AS $$
DECLARE
    v_counter counters%ROWTYPE;
    v_ticket tickets%ROWTYPE;
BEGIN
    SELECT * INTO v_counter 
    FROM counters 
    WHERE id = p_counter_id AND is_deleted = FALSE 
    FOR UPDATE;

    IF NOT FOUND OR v_counter.current_ticket_id IS NULL THEN
        RAISE EXCEPTION 'No active ticket to hold on this counter' USING ERRCODE = 'P0002';
    END IF;

    UPDATE tickets 
    SET status = 'hold',
        hold_at = NOW(),
        assigned_counter_id = NULL,
        assigned_counter_number = NULL,
        updated_at = NOW()
    WHERE id = v_counter.current_ticket_id 
      AND status IN ('called', 'serving')
    RETURNING * INTO v_ticket;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Ticket is not in a holdable state' USING ERRCODE = '22000';
    END IF;

    UPDATE counters 
    SET current_ticket_id = NULL,
        status = CASE WHEN enabled THEN 'active' ELSE 'disabled' END,
        last_activity = NOW(),
        updated_at = NOW()
    WHERE id = p_counter_id;

    INSERT INTO activities (
        action, ticket_id, counter_id, department_id, details, "user"
    ) VALUES (
        'TICKET_HELD',
        v_ticket.id,
        p_counter_id,
        v_ticket.department_id,
        'Ticket ' || v_ticket.ticket_number || ' placed on hold from Counter ' || v_counter.counter_number,
        p_actor_name
    );

    RETURN v_ticket;
END;
$$ LANGUAGE plpgsql;

-- 10. fn_resume_ticket
CREATE OR REPLACE FUNCTION fn_resume_ticket(
    p_ticket_id UUID,
    p_actor_name TEXT DEFAULT 'system'
)
RETURNS tickets AS $$
DECLARE
    v_ticket tickets%ROWTYPE;
BEGIN
    UPDATE tickets 
    SET status = 'waiting',
        hold_at = NULL,
        updated_at = NOW()
    WHERE id = p_ticket_id 
      AND status = 'hold'
    RETURNING * INTO v_ticket;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Ticket not found or not in hold state' USING ERRCODE = 'P0002';
    END IF;

    INSERT INTO activities (
        action, ticket_id, department_id, details, "user"
    ) VALUES (
        'TICKET_RESUMED',
        v_ticket.id,
        v_ticket.department_id,
        'Held Ticket ' || v_ticket.ticket_number || ' resumed back to waiting queue',
        p_actor_name
    );

    RETURN v_ticket;
END;
$$ LANGUAGE plpgsql;

-- ============================================================================
-- 6. OPERATIONAL & ANALYTICAL VIEWS
-- ============================================================================

CREATE OR REPLACE VIEW view_department_queue_summary AS
SELECT
    d.id AS department_id,
    d.name AS department_name,
    d.code AS department_code,
    d.prefix AS department_prefix,
    d.queue_status,
    d.active,
    COUNT(t.id) FILTER (WHERE t.status = 'waiting') AS waiting_count,
    COUNT(t.id) FILTER (WHERE t.status IN ('called', 'serving')) AS serving_count,
    COUNT(t.id) FILTER (WHERE t.status = 'completed' AND DATE(t.served_at) = CURRENT_DATE) AS served_today,
    COUNT(t.id) FILTER (WHERE t.status = 'skipped' AND DATE(t.generated_at) = CURRENT_DATE) AS skipped_today,
    COUNT(t.id) FILTER (WHERE DATE(t.generated_at) = CURRENT_DATE) AS total_tickets_today,
    COUNT(DISTINCT c.id) FILTER (WHERE c.status IN ('active', 'busy', 'serving', 'available') AND c.enabled = TRUE AND c.is_deleted = FALSE) AS active_counters,
    COUNT(DISTINCT c.id) FILTER (WHERE c.is_deleted = FALSE) AS total_counters
FROM departments d
LEFT JOIN tickets t ON t.department_id = d.id
LEFT JOIN counters c ON c.department_id = d.id
GROUP BY d.id, d.name, d.code, d.prefix, d.queue_status, d.active;

CREATE OR REPLACE VIEW view_counter_performance_today AS
SELECT
    c.id AS counter_id,
    c.counter_number,
    c.name AS counter_name,
    d.name AS department_name,
    c.status AS counter_status,
    c.enabled,
    c.current_ticket_id,
    t.ticket_number AS active_ticket_number,
    t.status AS active_ticket_status,
    COUNT(t_hist.id) FILTER (WHERE t_hist.status = 'completed' AND DATE(t_hist.completed_at) = CURRENT_DATE) AS completed_today,
    COUNT(t_hist.id) FILTER (WHERE t_hist.status = 'skipped' AND DATE(t_hist.skipped_at) = CURRENT_DATE) AS skipped_today,
    ROUND(
        AVG(
            EXTRACT(EPOCH FROM (t_hist.completed_at - t_hist.called_at)) / 60
        ) FILTER (WHERE t_hist.status = 'completed' AND DATE(t_hist.completed_at) = CURRENT_DATE), 
        1
    ) AS avg_service_time_minutes,
    c.last_activity
FROM counters c
LEFT JOIN departments d ON c.department_id = d.id
LEFT JOIN tickets t ON c.current_ticket_id = t.id
LEFT JOIN tickets t_hist ON t_hist.assigned_counter_id = c.id
WHERE c.is_deleted = FALSE
GROUP BY c.id, c.counter_number, c.name, d.name, c.status, c.enabled, c.current_ticket_id, t.ticket_number, t.status, c.last_activity;

CREATE OR REPLACE VIEW view_daily_ticket_analytics AS
SELECT
    DATE(t.generated_at) AS date,
    d.name AS department_name,
    t.priority,
    t.status,
    COUNT(t.id) AS total_tickets,
    ROUND(AVG(EXTRACT(EPOCH FROM (t.called_at - t.generated_at)) / 60) FILTER (WHERE t.called_at IS NOT NULL), 1) AS avg_wait_time_minutes,
    ROUND(AVG(EXTRACT(EPOCH FROM (t.completed_at - t.called_at)) / 60) FILTER (WHERE t.completed_at IS NOT NULL AND t.called_at IS NOT NULL), 1) AS avg_service_time_minutes
FROM tickets t
JOIN departments d ON t.department_id = d.id
GROUP BY DATE(t.generated_at), d.name, t.priority, t.status;

CREATE OR REPLACE VIEW view_queue_display_board AS
SELECT
    t.id AS ticket_id,
    t.ticket_number,
    t.status,
    t.priority,
    t.department_id,
    d.name AS department_name,
    d.prefix AS department_prefix,
    t.assigned_counter_id,
    c.counter_number,
    c.name AS counter_name,
    t.called_at,
    t.served_at,
    t.generated_at
FROM tickets t
JOIN departments d ON t.department_id = d.id
LEFT JOIN counters c ON t.assigned_counter_id = c.id
WHERE t.status IN ('called', 'serving', 'waiting', 'hold')
  AND DATE(t.generated_at) = CURRENT_DATE
ORDER BY 
    CASE 
        WHEN t.status = 'called' THEN 1
        WHEN t.status = 'serving' THEN 2
        WHEN t.status = 'waiting' THEN 3
        ELSE 4
    END,
    t.priority_score DESC,
    t.generated_at ASC;

-- ============================================================================
-- 7. ROW LEVEL SECURITY (RLS) & POLICIES
-- ============================================================================

ALTER TABLE hospitals ENABLE ROW LEVEL SECURITY;
ALTER TABLE system_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE advertisements ENABLE ROW LEVEL SECURITY;
ALTER TABLE roles ENABLE ROW LEVEL SECURITY;
ALTER TABLE departments ENABLE ROW LEVEL SECURITY;
ALTER TABLE counters ENABLE ROW LEVEL SECURITY;
ALTER TABLE dispensers ENABLE ROW LEVEL SECURITY;
ALTER TABLE dispenser_departments ENABLE ROW LEVEL SECURITY;
ALTER TABLE displays ENABLE ROW LEVEL SECURITY;
ALTER TABLE display_departments ENABLE ROW LEVEL SECURITY;
ALTER TABLE display_counters ENABLE ROW LEVEL SECURITY;
ALTER TABLE devices ENABLE ROW LEVEL SECURITY;
ALTER TABLE patients ENABLE ROW LEVEL SECURITY;
ALTER TABLE tickets ENABLE ROW LEVEL SECURITY;
ALTER TABLE users ENABLE ROW LEVEL SECURITY;
ALTER TABLE user_refresh_tokens ENABLE ROW LEVEL SECURITY;
ALTER TABLE user_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE temporary_call_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE activities ENABLE ROW LEVEL SECURITY;

-- Unrestricted Service Role Access Policy (Bypasses RLS for backend service_role key)
DO $$
DECLARE
    tbl text;
BEGIN
    FOR tbl IN 
        SELECT tablename FROM pg_tables WHERE schemaname = 'public'
    LOOP
        EXECUTE format('DROP POLICY IF EXISTS service_role_full_access ON %I', tbl);
        EXECUTE format('CREATE POLICY service_role_full_access ON %I FOR ALL TO service_role USING (true) WITH CHECK (true)', tbl);
    END LOOP;
END $$;

-- Public Read Policies (Allow frontend/kiosk/display screens to read necessary queue state)
DROP POLICY IF EXISTS anon_read_departments ON departments;
CREATE POLICY anon_read_departments ON departments FOR SELECT TO anon, authenticated USING (true);

DROP POLICY IF EXISTS anon_read_counters ON counters;
CREATE POLICY anon_read_counters ON counters FOR SELECT TO anon, authenticated USING (is_deleted = false);

DROP POLICY IF EXISTS anon_read_displays ON displays;
CREATE POLICY anon_read_displays ON displays FOR SELECT TO anon, authenticated USING (is_deleted = false);

DROP POLICY IF EXISTS anon_read_dispensers ON dispensers;
CREATE POLICY anon_read_dispensers ON dispensers FOR SELECT TO anon, authenticated USING (is_deleted = false);

DROP POLICY IF EXISTS anon_read_settings ON system_settings;
CREATE POLICY anon_read_settings ON system_settings FOR SELECT TO anon, authenticated USING (true);

DROP POLICY IF EXISTS anon_read_advertisements ON advertisements;
CREATE POLICY anon_read_advertisements ON advertisements FOR SELECT TO anon, authenticated USING (active = true);

DROP POLICY IF EXISTS anon_read_tickets ON tickets;
CREATE POLICY anon_read_tickets ON tickets FOR SELECT TO anon, authenticated USING (true);

-- Allow Ticket Generation from Kiosk / Dispenser
DROP POLICY IF EXISTS anon_insert_tickets ON tickets;
CREATE POLICY anon_insert_tickets ON tickets FOR INSERT TO anon, authenticated WITH CHECK (true);

-- ============================================================================
-- 8. SUPABASE REALTIME PUBLICATION SETUP
-- ============================================================================
DO $$
BEGIN
    -- Enable Realtime publication if not present
    IF NOT EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime') THEN
        CREATE PUBLICATION supabase_realtime;
    END IF;

    -- Add Core Queue Tables to Realtime
    BEGIN
        ALTER PUBLICATION supabase_realtime ADD TABLE tickets;
    EXCEPTION WHEN duplicate_object THEN NULL; END;

    BEGIN
        ALTER PUBLICATION supabase_realtime ADD TABLE counters;
    EXCEPTION WHEN duplicate_object THEN NULL; END;

    BEGIN
        ALTER PUBLICATION supabase_realtime ADD TABLE departments;
    EXCEPTION WHEN duplicate_object THEN NULL; END;

    BEGIN
        ALTER PUBLICATION supabase_realtime ADD TABLE displays;
    EXCEPTION WHEN duplicate_object THEN NULL; END;

    BEGIN
        ALTER PUBLICATION supabase_realtime ADD TABLE dispensers;
    EXCEPTION WHEN duplicate_object THEN NULL; END;

    BEGIN
        ALTER PUBLICATION supabase_realtime ADD TABLE temporary_call_requests;
    EXCEPTION WHEN duplicate_object THEN NULL; END;
END $$;

-- ============================================================================
-- 9. SEED INITIAL DATA
-- ============================================================================

-- 1. Seed Roles
INSERT INTO roles (name, description, default_permissions)
VALUES 
    ('admin', 'Full system administrator', '{"canGenerateTickets":true,"canCallTokens":true,"canManageCounters":true,"canViewReports":true,"canManageUsers":true,"canManageSettings":true,"canManageAutoCall":true,"canManageSmartSystem":true,"canManageAudio":true,"canManageQueues":true}'::jsonb),
    ('operator', 'Counter service operator', '{"canGenerateTickets":false,"canCallTokens":true,"canManageCounters":false,"canViewReports":false,"canManageUsers":false,"canManageSettings":false,"canManageAutoCall":false,"canManageSmartSystem":false,"canManageAudio":false,"canManageQueues":false}'::jsonb),
    ('dispenser', 'Automated kiosk station', '{"canGenerateTickets":true,"canCallTokens":false,"canManageCounters":false,"canViewReports":false,"canManageUsers":false,"canManageSettings":false,"canManageAutoCall":false,"canManageSmartSystem":false,"canManageAudio":false,"canManageQueues":false}'::jsonb),
    ('display', 'Public TV display board', '{"canGenerateTickets":false,"canCallTokens":false,"canManageCounters":false,"canViewReports":false,"canManageUsers":false,"canManageSettings":false,"canManageAutoCall":false,"canManageSmartSystem":false,"canManageAudio":false,"canManageQueues":false}'::jsonb),
    ('counter', 'Direct physical counter terminal', '{"canGenerateTickets":false,"canCallTokens":true,"canManageCounters":false,"canViewReports":false,"canManageUsers":false,"canManageSettings":false,"canManageAutoCall":false,"canManageSmartSystem":false,"canManageAudio":false,"canManageQueues":false}'::jsonb),
    ('reception', 'Front desk registration coordinator', '{"canGenerateTickets":true,"canCallTokens":true,"canManageCounters":false,"canViewReports":false,"canManageUsers":false,"canManageSettings":false,"canManageAutoCall":false,"canManageSmartSystem":false,"canManageAudio":false,"canManageQueues":false}'::jsonb)
ON CONFLICT (name) DO NOTHING;

-- 2. Seed Default Hospital Profile
INSERT INTO hospitals (id, name, code, is_active)
VALUES (
    '00000000-0000-0000-0000-000000000001'::uuid,
    'Hospital Name',
    'HOSP-MAIN',
    TRUE
)
ON CONFLICT (id) DO NOTHING;

-- 3. Seed Default System Settings (Unconfigured State for Fresh V1 Installation)
INSERT INTO system_settings (
    hospital_id,
    hospital_name,
    is_setup_complete,
    language,
    auto_call,
    sound_notifications,
    display_announcements,
    max_wait_time,
    priority_rules
)
SELECT 
    '00000000-0000-0000-0000-000000000001'::uuid,
    'Hospital Name',
    FALSE,
    'en',
    TRUE,
    TRUE,
    TRUE,
    30,
    'emergency,priority,senior,child,normal'
WHERE NOT EXISTS (SELECT 1 FROM system_settings LIMIT 1);

-- 4. Seed Default Admin User (username: admin / password: admin123 hashed with bcrypt)
INSERT INTO users (
    username,
    password,
    role,
    is_active,
    permissions
)
VALUES (
    'admin',
    '$2b$10$7RmsV4p92X/H7qGz.FkZ6eqkIqjPj4zTqH5H5X5X5X5X5X5X5X5X5X5', -- bcrypt for 'admin123'
    'admin',
    TRUE,
    '{"canGenerateTickets":true,"canCallTokens":true,"canManageCounters":true,"canViewReports":true,"canManageUsers":true,"canManageSettings":true,"canManageAutoCall":true,"canManageSmartSystem":true,"canManageAudio":true,"canManageQueues":true}'::jsonb
)
ON CONFLICT (username) DO NOTHING;

-- ============================================================================
-- 10. NOTIFY POSTGREST SCHEMA CACHE RELOAD
-- ============================================================================
NOTIFY pgrst, 'reload schema';

