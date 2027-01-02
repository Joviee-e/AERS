-- AERS Phase 2 — Task 1: Core table minimum privileges & private evidence Storage
-- Additive, idempotent, preserves existing RLS policies and triggers.

GRANT USAGE ON SCHEMA public TO authenticated, service_role;

-- 1. public.accident_events
-- Riders can view their own accidents; creation goes through Phase 2 report_accident.
REVOKE ALL ON TABLE public.accident_events FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.accident_events TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.accident_events TO service_role;

-- 2. public.emergency_contacts
-- Riders manage only their own contacts (enforced by RLS rider_id = auth.uid()).
REVOKE ALL ON TABLE public.emergency_contacts FROM PUBLIC, anon, authenticated;
GRANT SELECT, DELETE ON TABLE public.emergency_contacts TO authenticated;
GRANT INSERT (rider_id, contact_name, phone_number, relationship, priority)
    ON TABLE public.emergency_contacts TO authenticated;
GRANT UPDATE (contact_name, phone_number, relationship, priority)
    ON TABLE public.emergency_contacts TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.emergency_contacts TO service_role;

-- 3. public.incident_locations
-- Riders can view their own breadcrumbs; writes go through validated backend RPC.
REVOKE ALL ON TABLE public.incident_locations FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.incident_locations TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.incident_locations TO service_role;

-- 4. public.evidence
-- Riders can view their own evidence metadata; registration goes through validated backend RPC.
REVOKE ALL ON TABLE public.evidence FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.evidence TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.evidence TO service_role;

-- 5. Sensitive backend-only tracking & queue tables
REVOKE ALL ON TABLE public.emergency_notifications FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.emergency_notifications TO service_role;

REVOKE ALL ON TABLE public.call_attempts FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.call_attempts TO service_role;

REVOKE ALL ON TABLE public.hospital_dispatches FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.hospital_dispatches TO service_role;

REVOKE ALL ON TABLE public.notification_outbox FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.notification_outbox TO service_role;

-- 6. Private 'evidence' Storage bucket & RLS policies (guarded for local DBs without storage schema)
DO $$
BEGIN
    IF EXISTS (
        SELECT 1
        FROM information_schema.tables
        WHERE table_schema = 'storage' AND table_name = 'buckets'
    ) AND EXISTS (
        SELECT 1
        FROM information_schema.tables
        WHERE table_schema = 'storage' AND table_name = 'objects'
    ) THEN
        EXECUTE $sql$
            INSERT INTO storage.buckets (
                id,
                name,
                public,
                file_size_limit,
                allowed_mime_types
            )
            VALUES (
                'evidence',
                'evidence',
                FALSE,
                26214400,
                ARRAY[
                    'image/jpeg',
                    'image/png',
                    'image/webp',
                    'audio/mp4',
                    'audio/mpeg',
                    'audio/wav',
                    'video/mp4'
                ]
            )
            ON CONFLICT (id) DO UPDATE
            SET
                public = EXCLUDED.public,
                file_size_limit = EXCLUDED.file_size_limit,
                allowed_mime_types = EXCLUDED.allowed_mime_types;
        $sql$;

        EXECUTE $sql$
            DROP POLICY IF EXISTS "Riders can upload evidence for their own active accidents" ON storage.objects;
        $sql$;

        EXECUTE $sql$
            CREATE POLICY "Riders can upload evidence for their own active accidents"
            ON storage.objects
            FOR INSERT
            TO authenticated
            WITH CHECK (
                bucket_id = 'evidence'
                AND name ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.(jpg|jpeg|png|webp|mp4|m4a|mp3|wav)$'
                AND (storage.foldername(name))[1] = auth.uid()::text
                AND EXISTS (
                    SELECT 1
                    FROM public.riders r
                    WHERE r.id = auth.uid()
                      AND r.account_status = 'active'
                )
                AND EXISTS (
                    SELECT 1
                    FROM public.accident_events ae
                    WHERE ae.id::text = (storage.foldername(name))[2]
                      AND ae.rider_id = auth.uid()
                      AND ae.status NOT IN ('resolved', 'false_alarm')
                )
                AND NOT EXISTS (
                    SELECT 1
                    FROM public.evidence ev
                    WHERE ev.storage_path = name
                )
            );
        $sql$;

        EXECUTE $sql$
            DROP POLICY IF EXISTS "Riders can download their own evidence" ON storage.objects;
        $sql$;

        EXECUTE $sql$
            CREATE POLICY "Riders can download their own evidence"
            ON storage.objects
            FOR SELECT
            TO authenticated
            USING (
                bucket_id = 'evidence'
                AND (storage.foldername(name))[1] = auth.uid()::text
            );
        $sql$;
    ELSE
        RAISE NOTICE 'storage schema unavailable locally; skipping evidence bucket and storage.objects policies';
    END IF;
END
$$;
