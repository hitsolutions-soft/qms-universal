-- ============================================================================
-- Migration: 20260824000005_rls_and_realtime.sql
-- Description: Row Level Security (RLS) Policies and Supabase Realtime Publication
-- Target Platform: Supabase PostgreSQL (Free Tier / Pro / Self-Hosted)
-- ============================================================================

-- ============================================================================
-- 1. ROW LEVEL SECURITY ACTIVATION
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

-- ============================================================================
-- 2. UNRESTRICTED SERVICE ROLE ACCESS POLICY (Backend service_role bypass)
-- ============================================================================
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

-- ============================================================================
-- 3. PUBLIC & ANONYMOUS READ / WRITE POLICIES
-- ============================================================================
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
-- 4. SUPABASE REALTIME PUBLICATION SETUP
-- ============================================================================
DO $$
BEGIN
    -- Enable Realtime publication if not present
    IF NOT EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime') THEN
        CREATE PUBLICATION supabase_realtime;
    END IF;

    -- Add Core Queue Tables to Realtime publication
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
