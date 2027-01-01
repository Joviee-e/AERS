-- ============================================
-- AERS: Atomic Emergency Notification Jobs
-- ============================================

CREATE OR REPLACE FUNCTION public.create_atomic_notification_jobs(
    p_accident_id UUID,
    p_rider_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_accident_id UUID;
    v_notification_ids UUID[];
    v_outbox_id UUID;
    v_contact_count INTEGER;
    v_idempotency_key TEXT;
BEGIN

    -- 1. Verify accident ownership
    SELECT id
    INTO v_accident_id
    FROM public.accident_events
    WHERE id = p_accident_id
      AND rider_id = p_rider_id;

    IF v_accident_id IS NULL THEN
        RAISE EXCEPTION 'Accident not found or ownership mismatch';
    END IF;

    -- 2. Verify emergency contacts exist
    SELECT COUNT(*)
    INTO v_contact_count
    FROM public.emergency_contacts
    WHERE rider_id = p_rider_id;

    IF v_contact_count = 0 THEN
        RAISE EXCEPTION 'No emergency contacts configured';
    END IF;

    -- 3. Create notification records.
    -- Existing records are preserved instead of duplicated.
    INSERT INTO public.emergency_notifications (
        accident_id,
        recipient_type,
        recipient_id,
        recipient_name,
        recipient_phone,
        notification_type,
        status
    )
    SELECT
        p_accident_id,
        'emergency_contact',
        ec.id,
        ec.contact_name,
        ec.phone_number,
        'voice_call',
        'pending'
    FROM public.emergency_contacts ec
    WHERE ec.rider_id = p_rider_id
    ON CONFLICT (
        accident_id,
        recipient_id,
        notification_type
    )
    WHERE recipient_type = 'emergency_contact'
      AND recipient_id IS NOT NULL
    DO NOTHING;

    -- 4. Collect all notification IDs for this accident.
    SELECT ARRAY_AGG(id ORDER BY id)
    INTO v_notification_ids
    FROM public.emergency_notifications
    WHERE accident_id = p_accident_id
      AND notification_type = 'voice_call'
      AND recipient_type = 'emergency_contact';

    -- 5. Create a stable idempotency key.
    v_idempotency_key :=
        'emergency:' || p_accident_id::TEXT || ':voice_call:v1';

    -- 6. Insert the durable outbox event.
    INSERT INTO public.notification_outbox (
        accident_id,
        event_type,
        notification_ids,
        idempotency_key,
        status
    )
    VALUES (
        p_accident_id,
        'emergency_notification',
        COALESCE(v_notification_ids, ARRAY[]::UUID[]),
        v_idempotency_key,
        'pending'
    )
    ON CONFLICT (idempotency_key)
    DO NOTHING;

    -- 7. Retrieve the existing or newly created outbox event.
    SELECT id
    INTO v_outbox_id
    FROM public.notification_outbox
    WHERE idempotency_key = v_idempotency_key;

    RETURN jsonb_build_object(
        'success', TRUE,
        'accident_id', p_accident_id,
        'outbox_id', v_outbox_id,
        'notification_ids', to_jsonb(v_notification_ids),
        'notifications_count', COALESCE(
            cardinality(v_notification_ids), 0
        )
    );

END;
$$;


-- 8. Restrict execution to trusted server-side code.

REVOKE ALL ON FUNCTION
    public.create_atomic_notification_jobs(UUID, UUID)
FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION
    public.create_atomic_notification_jobs(UUID, UUID)
TO service_role;