-- Run only in the EXISTING, correctly provisioned cloud project before enabling replication.
-- This is not full cloud provisioning and does not change RLS policies.
ALTER TABLE public.tickets ADD COLUMN IF NOT EXISTS queue_closed_at TIMESTAMPTZ;
ALTER TABLE public.tickets ADD COLUMN IF NOT EXISTS queue_close_reason TEXT;
