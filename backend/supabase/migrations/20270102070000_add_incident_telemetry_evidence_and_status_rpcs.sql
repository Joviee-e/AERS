-- AERS Phase 2 — Task 3: Active Incident Telemetry, Evidence Registration & Sanitized Status RPCs
-- Additive, idempotent, preserves all Phase 1 & Phase 2 security protections.

ALTER TABLE public.incident_locations
    ADD COLUMN IF NOT EXISTS received_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

CREATE INDEX IF NOT EXISTS idx_incident_locations_accident_received
ON public.incident_locations (accident_id, received_at DESC);

CREATE UNIQUE INDEX IF NOT EXISTS idx_evidence_storage_path
ON public.evidence (storage_path);


-- 1. Validated GPS breadcrumb ingestion with server-side clock_timestamp() rate limiting
CREATE OR REPLACE FUNCTION public.record_incident_location(
    p_rider_id UUID,
    p_accident_id UUID,
    p_latitude DOUBLE PRECISION,
    p_longitude DOUBLE PRECISION,
    p_location_accuracy DOUBLE PRECISION DEFAULT NULL,
    p_recorded_at TIMESTAMPTZ DEFAULT NOW()
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_rider_status TEXT;
    v_accident public.accident_events%ROWTYPE;
    v_now TIMESTAMPTZ;
    v_recorded_at TIMESTAMPTZ;
    v_count INTEGER;
    v_last_received_at TIMESTAMPTZ;
    v_last_recorded_at TIMESTAMPTZ;
    v_retry_after INTEGER;
    v_location_id UUID;
BEGIN
    IF p_rider_id IS NULL OR p_accident_id IS NULL THEN
        RAISE EXCEPTION 'p_rider_id and p_accident_id are required';
    END IF;

    -- Lock accident row first, then capture authoritative server receipt clock
    SELECT *
    INTO v_accident
    FROM public.accident_events
    WHERE id = p_accident_id
      AND rider_id = p_rider_id
    FOR UPDATE;

    v_now := clock_timestamp();

    IF NOT FOUND OR v_accident.status IN ('resolved', 'false_alarm') THEN
        RETURN jsonb_build_object(
            'accepted', FALSE,
            'reason', 'ACCIDENT_INACTIVE_OR_NOT_FOUND'
        );
    END IF;

    SELECT account_status
    INTO v_rider_status
    FROM public.riders
    WHERE id = p_rider_id;

    IF v_rider_status IS NULL OR v_rider_status <> 'active' THEN
        RETURN jsonb_build_object(
            'accepted', FALSE,
            'reason', 'ACCOUNT_INACTIVE'
        );
    END IF;

    -- Validate coordinates & timestamps BEFORE checking rate limit / cap
    IF p_latitude IS NULL
       OR p_latitude = 'NaN'::double precision
       OR NOT (p_latitude >= -90 AND p_latitude <= 90) THEN
        RAISE EXCEPTION 'Invalid latitude: %', p_latitude;
    END IF;

    IF p_longitude IS NULL
       OR p_longitude = 'NaN'::double precision
       OR NOT (p_longitude >= -180 AND p_longitude <= 180) THEN
        RAISE EXCEPTION 'Invalid longitude: %', p_longitude;
    END IF;

    IF p_location_accuracy IS NOT NULL
       AND (
           p_location_accuracy = 'NaN'::double precision
           OR NOT (p_location_accuracy >= 0 AND p_location_accuracy <= 5000)
       ) THEN
        RAISE EXCEPTION 'Invalid location_accuracy: %', p_location_accuracy;
    END IF;

    v_recorded_at := COALESCE(p_recorded_at, v_now);

    IF v_recorded_at < v_accident.detected_at - INTERVAL '1 minute'
       OR v_recorded_at > v_now + INTERVAL '5 minutes' THEN
        RAISE EXCEPTION 'recorded_at is outside the allowed incident window';
    END IF;

    -- Check 500-row cap and latest server receipt / client event timestamps
    SELECT COUNT(*), MAX(received_at), MAX(recorded_at)
    INTO v_count, v_last_received_at, v_last_recorded_at
    FROM public.incident_locations
    WHERE accident_id = p_accident_id;

    IF v_count >= 500 THEN
        RETURN jsonb_build_object(
            'accepted', FALSE,
            'reason', 'LOCATION_CAP_REACHED'
        );
    END IF;

    IF v_last_received_at IS NOT NULL
       AND v_now < v_last_received_at + INTERVAL '2 seconds' THEN
        v_retry_after := GREATEST(
            1,
            CEIL(EXTRACT(EPOCH FROM (v_last_received_at + INTERVAL '2 seconds' - v_now)))::INTEGER
        );
        RETURN jsonb_build_object(
            'accepted', FALSE,
            'reason', 'RATE_LIMIT_EXCEEDED',
            'retry_after_seconds', v_retry_after
        );
    END IF;

    IF v_last_recorded_at IS NOT NULL AND v_recorded_at < v_last_recorded_at THEN
        RETURN jsonb_build_object(
            'accepted', FALSE,
            'reason', 'STALE_LOCATION_TIMESTAMP'
        );
    END IF;

    INSERT INTO public.incident_locations (
        accident_id,
        latitude,
        longitude,
        location_accuracy,
        recorded_at,
        received_at
    )
    VALUES (
        p_accident_id,
        p_latitude,
        p_longitude,
        p_location_accuracy,
        v_recorded_at,
        v_now
    )
    RETURNING id INTO v_location_id;

    RETURN jsonb_build_object(
        'accepted', TRUE,
        'location_id', v_location_id,
        'recorded_at', v_recorded_at,
        'received_at', v_now
    );
END;
$$;


-- 2. Fail-closed Evidence Metadata Registration with GET STACKED DIAGNOSTICS conflict handling
CREATE OR REPLACE FUNCTION public.register_evidence(
    p_rider_id UUID,
    p_accident_id UUID,
    p_evidence_id UUID,
    p_storage_path TEXT,
    p_media_type TEXT,
    p_captured_at TIMESTAMPTZ DEFAULT NOW()
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_rider_status TEXT;
    v_accident public.accident_events%ROWTYPE;
    v_ext TEXT;
    v_expected_path TEXT;
    v_valid_mime BOOLEAN := FALSE;
    v_object_exists BOOLEAN := FALSE;
    v_constraint_name TEXT;
    v_existing public.evidence%ROWTYPE;
BEGIN
    IF p_rider_id IS NULL
       OR p_accident_id IS NULL
       OR p_evidence_id IS NULL
       OR NULLIF(BTRIM(p_storage_path), '') IS NULL
       OR NULLIF(BTRIM(p_media_type), '') IS NULL THEN
        RETURN jsonb_build_object(
            'accepted', FALSE,
            'reason', 'INVALID_EVIDENCE_METADATA'
        );
    END IF;

    SELECT *
    INTO v_accident
    FROM public.accident_events
    WHERE id = p_accident_id
      AND rider_id = p_rider_id
    FOR UPDATE;

    IF NOT FOUND OR v_accident.status IN ('resolved', 'false_alarm') THEN
        RETURN jsonb_build_object(
            'accepted', FALSE,
            'reason', 'ACCIDENT_INACTIVE_OR_NOT_FOUND'
        );
    END IF;

    SELECT account_status
    INTO v_rider_status
    FROM public.riders
    WHERE id = p_rider_id;

    IF v_rider_status IS NULL OR v_rider_status <> 'active' THEN
        RETURN jsonb_build_object(
            'accepted', FALSE,
            'reason', 'ACCOUNT_INACTIVE'
        );
    END IF;

    v_ext := substring(p_storage_path from '\.([a-z0-9]+)$');
    IF v_ext IS NULL THEN
        RETURN jsonb_build_object(
            'accepted', FALSE,
            'reason', 'INVALID_EVIDENCE_METADATA'
        );
    END IF;

    v_expected_path := p_rider_id::TEXT || '/' || p_accident_id::TEXT || '/' || p_evidence_id::TEXT || '.' || v_ext;
    IF p_storage_path <> v_expected_path THEN
        RETURN jsonb_build_object(
            'accepted', FALSE,
            'reason', 'INVALID_EVIDENCE_METADATA'
        );
    END IF;

    v_valid_mime := CASE v_ext
        WHEN 'jpg' THEN p_media_type = 'image/jpeg'
        WHEN 'jpeg' THEN p_media_type = 'image/jpeg'
        WHEN 'png' THEN p_media_type = 'image/png'
        WHEN 'webp' THEN p_media_type = 'image/webp'
        WHEN 'mp4' THEN p_media_type IN ('video/mp4', 'audio/mp4')
        WHEN 'm4a' THEN p_media_type = 'audio/mp4'
        WHEN 'mp3' THEN p_media_type = 'audio/mpeg'
        WHEN 'wav' THEN p_media_type = 'audio/wav'
        ELSE FALSE
    END;

    IF NOT v_valid_mime THEN
        RETURN jsonb_build_object(
            'accepted', FALSE,
            'reason', 'INVALID_EVIDENCE_METADATA'
        );
    END IF;

    -- Fail closed if Storage schema/objects table is unavailable
    IF to_regclass('storage.objects') IS NULL THEN
        RETURN jsonb_build_object(
            'accepted', FALSE,
            'reason', 'STORAGE_UNAVAILABLE'
        );
    END IF;

    EXECUTE 'SELECT EXISTS (SELECT 1 FROM storage.objects WHERE bucket_id = $1 AND name = $2)'
    INTO v_object_exists
    USING 'evidence', p_storage_path;

    IF NOT v_object_exists THEN
        RETURN jsonb_build_object(
            'accepted', FALSE,
            'reason', 'EVIDENCE_OBJECT_NOT_FOUND'
        );
    END IF;

    BEGIN
        INSERT INTO public.evidence (
            id,
            accident_id,
            storage_path,
            media_type,
            captured_at
        )
        VALUES (
            p_evidence_id,
            p_accident_id,
            p_storage_path,
            p_media_type,
            COALESCE(p_captured_at, NOW())
        );
    EXCEPTION
        WHEN unique_violation THEN
            GET STACKED DIAGNOSTICS v_constraint_name = CONSTRAINT_NAME;
            IF v_constraint_name NOT IN ('evidence_pkey', 'idx_evidence_storage_path') THEN
                RAISE;
            END IF;

            SELECT *
            INTO v_existing
            FROM public.evidence
            WHERE id = p_evidence_id;

            IF FOUND
               AND v_existing.accident_id = p_accident_id
               AND v_existing.storage_path = p_storage_path
               AND v_existing.media_type = p_media_type THEN
                RETURN jsonb_build_object(
                    'accepted', TRUE,
                    'created', FALSE,
                    'deduplicated', TRUE,
                    'reason', 'IDEMPOTENT_REPLAY',
                    'evidence_id', p_evidence_id
                );
            END IF;

            RETURN jsonb_build_object(
                'accepted', FALSE,
                'reason', 'EVIDENCE_CONFLICT'
            );
    END;

    RETURN jsonb_build_object(
        'accepted', TRUE,
        'created', TRUE,
        'deduplicated', FALSE,
        'evidence_id', p_evidence_id,
        'storage_path', p_storage_path
    );
END;
$$;


-- 3. Sanitized Live Incident Status Read RPC
CREATE OR REPLACE FUNCTION public.get_active_incident_status(
    p_rider_id UUID,
    p_accident_id UUID DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_rider_status TEXT;
    v_accident public.accident_events%ROWTYPE;
    v_notifications JSONB;
    v_dispatches JSONB;
    v_accepted_hospital JSONB;
BEGIN
    IF p_rider_id IS NULL THEN
        RAISE EXCEPTION 'p_rider_id is required';
    END IF;

    SELECT account_status
    INTO v_rider_status
    FROM public.riders
    WHERE id = p_rider_id;

    IF NOT FOUND THEN
        RETURN jsonb_build_object(
            'found', FALSE,
            'reason', 'RIDER_NOT_FOUND'
        );
    END IF;

    IF v_rider_status IN ('pending_deletion', 'deleted') THEN
        RETURN jsonb_build_object(
            'found', FALSE,
            'reason', 'ACCOUNT_DELETION_IN_PROGRESS'
        );
    END IF;

    IF p_accident_id IS NOT NULL THEN
        SELECT *
        INTO v_accident
        FROM public.accident_events
        WHERE id = p_accident_id
          AND rider_id = p_rider_id;

        IF NOT FOUND THEN
            RETURN jsonb_build_object(
                'found', FALSE,
                'reason', 'ACCIDENT_NOT_FOUND'
            );
        END IF;
    ELSE
        IF v_rider_status = 'deactivated' THEN
            RETURN jsonb_build_object(
                'found', TRUE,
                'active', FALSE,
                'accident', NULL,
                'notifications', '[]'::jsonb,
                'hospital_dispatches', '[]'::jsonb,
                'accepted_hospital', NULL
            );
        END IF;

        SELECT *
        INTO v_accident
        FROM public.accident_events
        WHERE rider_id = p_rider_id
          AND status IN ('detected', 'notified', 'responding')
        ORDER BY detected_at DESC
        LIMIT 1;

        IF NOT FOUND THEN
            RETURN jsonb_build_object(
                'found', TRUE,
                'active', FALSE,
                'accident', NULL,
                'notifications', '[]'::jsonb,
                'hospital_dispatches', '[]'::jsonb,
                'accepted_hospital', NULL
            );
        END IF;
    END IF;

    SELECT COALESCE(
        jsonb_agg(
            jsonb_build_object(
                'id', en.id,
                'recipient_type', en.recipient_type,
                'recipient_name', en.recipient_name,
                'notification_type', en.notification_type,
                'status', en.status,
                'acknowledged_at', en.acknowledged_at,
                'created_at', en.created_at
            )
            ORDER BY en.created_at ASC, en.id ASC
        ),
        '[]'::jsonb
    )
    INTO v_notifications
    FROM public.emergency_notifications en
    WHERE en.accident_id = v_accident.id;

    SELECT COALESCE(
        jsonb_agg(
            jsonb_build_object(
                'id', hd.id,
                'hospital_id', hd.hospital_id,
                'hospital_name', hd.hospital_name,
                'dispatch_status', hd.dispatch_status,
                'hospital_acknowledged_at', hd.hospital_acknowledged_at,
                'created_at', hd.created_at
            )
            ORDER BY hd.created_at ASC, hd.id ASC
        ),
        '[]'::jsonb
    )
    INTO v_dispatches
    FROM public.hospital_dispatches hd
    WHERE hd.accident_id = v_accident.id;

    SELECT jsonb_build_object(
        'hospital_id', hd.hospital_id,
        'hospital_name', hd.hospital_name,
        'hospital_acknowledged_at', hd.hospital_acknowledged_at
    )
    INTO v_accepted_hospital
    FROM public.hospital_dispatches hd
    WHERE hd.accident_id = v_accident.id
      AND hd.dispatch_status IN ('accepted', 'acknowledged')
    ORDER BY hd.created_at ASC
    LIMIT 1;

    RETURN jsonb_build_object(
        'found', TRUE,
        'active', v_accident.status IN ('detected', 'notified', 'responding'),
        'accident', jsonb_build_object(
            'id', v_accident.id,
            'status', v_accident.status,
            'severity', v_accident.severity,
            'detected_at', v_accident.detected_at,
            'resolved_at', v_accident.resolved_at,
            'latitude', v_accident.latitude,
            'longitude', v_accident.longitude
        ),
        'notifications', v_notifications,
        'hospital_dispatches', v_dispatches,
        'accepted_hospital', v_accepted_hospital
    );
END;
$$;


REVOKE ALL ON FUNCTION public.record_incident_location(
    UUID, UUID, DOUBLE PRECISION, DOUBLE PRECISION, DOUBLE PRECISION, TIMESTAMPTZ
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_incident_location(
    UUID, UUID, DOUBLE PRECISION, DOUBLE PRECISION, DOUBLE PRECISION, TIMESTAMPTZ
) TO service_role;

REVOKE ALL ON FUNCTION public.register_evidence(
    UUID, UUID, UUID, TEXT, TEXT, TIMESTAMPTZ
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.register_evidence(
    UUID, UUID, UUID, TEXT, TEXT, TIMESTAMPTZ
) TO service_role;

REVOKE ALL ON FUNCTION public.get_active_incident_status(
    UUID, UUID
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_active_incident_status(
    UUID, UUID
) TO service_role;
