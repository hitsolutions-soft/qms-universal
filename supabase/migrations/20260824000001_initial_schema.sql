-- ============================================================================
-- Migration: 20260824000001_initial_schema.sql
-- Description: Core relational schema definition for Hospital QMS
-- Target Platform: Supabase PostgreSQL (Free Tier / Pro / Self-Hosted)
-- ============================================================================

-- 1. Enable Required Extensions
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";
CREATE EXTENSION IF NOT EXISTS "pgcrypto";

-- 2. Organizations & Hospital Profile Table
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

-- 3. System Settings Table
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

-- 4. Advertisements Table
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

-- 5. Roles & Access Control Table
CREATE TABLE IF NOT EXISTS roles (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name TEXT NOT NULL UNIQUE,
    description TEXT,
    default_permissions JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 6. Departments Table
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

-- 7. Counters Table
CREATE TABLE IF NOT EXISTS counters (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    hospital_id UUID REFERENCES hospitals(id) ON DELETE CASCADE,
    counter_number INT NOT NULL,
    name TEXT NOT NULL,
    department_id UUID REFERENCES departments(id) ON DELETE CASCADE,
    type TEXT NOT NULL DEFAULT 'department' CHECK (type IN ('department', 'multi_department', 'general')),
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'busy', 'serving', 'break', 'offline', 'disabled', 'available')),
    enabled BOOLEAN NOT NULL DEFAULT TRUE,
    current_ticket_id UUID, -- Foreign Key resolved in step 2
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

-- 8. Ticket Dispensers (Kiosks) Table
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

-- 9. Dispenser Departments Junction Table
CREATE TABLE IF NOT EXISTS dispenser_departments (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    dispenser_id UUID NOT NULL REFERENCES dispensers(id) ON DELETE CASCADE,
    department_id UUID NOT NULL REFERENCES departments(id) ON DELETE CASCADE,
    sort_order INT NOT NULL DEFAULT 0,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE(dispenser_id, department_id)
);

-- 10. Displays Table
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

-- 11. Display Departments Junction Table
CREATE TABLE IF NOT EXISTS display_departments (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    display_id UUID NOT NULL REFERENCES displays(id) ON DELETE CASCADE,
    department_id UUID NOT NULL REFERENCES departments(id) ON DELETE CASCADE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE(display_id, department_id)
);

-- 12. Display Counters Junction Table
CREATE TABLE IF NOT EXISTS display_counters (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    display_id UUID NOT NULL REFERENCES displays(id) ON DELETE CASCADE,
    counter_id UUID NOT NULL REFERENCES counters(id) ON DELETE CASCADE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE(display_id, counter_id)
);

-- 13. Hardware Devices Registry Table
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

-- 14. Patients Registry Table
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

-- 15. Tickets Table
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

-- 16. Users Table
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

-- 17. User Refresh Tokens Table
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

-- 18. User Sessions Table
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

-- 19. Temporary Call Requests Table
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

-- 20. Activities Table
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
