-- Narrowly scoped minimum table & column privilege grants for Phase 1 tables.
-- Additive, idempotent, preserves all RLS policies and protection triggers.

GRANT USAGE ON SCHEMA public TO authenticated, service_role;

-- 1. public.devices
-- Riders can view their own devices and rename ONLY device_name (enforced by
-- column-level GRANT, RLS, and trg_protect_device_security).
REVOKE ALL ON TABLE public.devices FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.devices TO authenticated;
GRANT UPDATE (device_name) ON TABLE public.devices TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.devices TO service_role;

-- 2. public.hospitals
-- Authenticated riders can read active hospitals (enforced by RLS is_active = true).
REVOKE ALL ON TABLE public.hospitals FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.hospitals TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.hospitals TO service_role;

-- 3. public.riders
-- Riders can view, create, and update only their own profile fields
-- (lifecycle columns remain protected by column-level GRANTs and trg_protect_rider_lifecycle).
REVOKE ALL ON TABLE public.riders FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.riders TO authenticated;
GRANT INSERT (id, full_name, phone_number, blood_group, allergies) ON TABLE public.riders TO authenticated;
GRANT UPDATE (full_name, phone_number, blood_group, allergies) ON TABLE public.riders TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.riders TO service_role;

-- 4. Sensitive internal tables: never exposed to anon or authenticated
REVOKE ALL ON TABLE public.device_credentials FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.device_credentials TO service_role;

REVOKE ALL ON TABLE public.account_deletion_jobs FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.account_deletion_jobs TO service_role;
