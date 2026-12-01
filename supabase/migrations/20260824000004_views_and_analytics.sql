-- ============================================================================
-- Migration: 20260824000004_views_and_analytics.sql
-- Description: Operational and Real-Time Analytical Database Views
-- Target Platform: Supabase PostgreSQL (Free Tier / Pro / Self-Hosted)
-- ============================================================================

-- 1. View: Department Queue Summary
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

-- 2. View: Counter Performance Today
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

-- 3. View: Daily Ticket Analytics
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

-- 4. View: Public Queue Display Board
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
