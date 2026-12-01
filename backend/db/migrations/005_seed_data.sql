-- ============================================================================
-- Local Migration: 005_seed_data.sql
-- Description: Seed initial default roles, system settings, admin user, and clinical units
-- Adapted from Supabase migration 20260824000006_seed_initial_data.sql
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

-- Note: Initial administrator account is NOT seeded with a static password.
-- First administrator account MUST be created securely through the First-Run Setup Wizard.
