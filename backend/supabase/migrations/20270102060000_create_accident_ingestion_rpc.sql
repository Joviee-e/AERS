-- AERS Phase 2 — Task 2: Atomic Accident Ingestion RPC (Flutter & ESP32)
-- Additive, idempotent, preserves all Phase 1 security and notification protections.

ALTER TABLE public.accident_events
    ADD COLUMN IF NOT EXISTS client_event_id TEXT,
    ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT 'flutter',
    ADD COLUMN IF NOT EXISTS reported_device_id UUID REFERENCES public.devices(id) ON DELETE SET NULL;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint
        WHERE conrelid = 'public.accident_events'::regclass
          AND conname = 'valid_accident_source'
    ) THEN
        ALTER TABLE public.accident_events
            ADD CONSTRAINT valid_accident_source
            CHECK (source IN ('flutter', 'flutter_sos', 'esp32'));
    END IF;
END
$$;

CREATE UNIQUE INDEX IF NOT EXISTS idx_accident_events_rider_client_event
ON public.accident_events (rider_id, client_event_id)
WHERE client_event_id IS NOT NULL;


CREATE OR REPLACE FUNCTION public.report_accident_atomic(
    p_rider_id UUID,
    p_source TEXT,
    p_latitude DOUBLE PRECISION,
    p_longitude DOUBLE PRECISION,
    p_location_accuracy DOUBLE PRECISION DEFAULT NULL,
    p_severity TEXT DEFAULT 'high',
    p_ml_confidence NUMERIC(5,4) DEFAULT NULL,
    p_detected_at TIMESTAMPTZ DEFAULT NOW(),
    p_client_event_id TEXT DEFAULT NULL,
    p_device_id UUID DEFAULT NULL,
    p_device_key_hash TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_rider public.riders%ROWTYPE;
    v_device public.devices%ROWTYPE;
    v_cred_hash TEXT;
    v_client_event_id TEXT;
    v_detected_at TIMESTAMPTZ;
    v_existing public.accident_events%ROWTYPE;
    v_outbox_id UUID;
    v_last_closed public.accident_events%ROWTYPE;
    v_cooldown_seconds INTEGER := 0;
    v_elapsed_seconds DOUBLE PRECISION;
    v_retry_after INTEGER;
    v_accident_id UUID;
    v_jobs JSONB;
    v_notifications_count INTEGER;
BEGIN
    IF p_rider_id IS NULL THEN
        RAISE EXCEPTION 'p_rider_id is required';
    END IF;

    IF p_source IS NULL OR p_source NOT IN ('flutter', 'flutter_sos', 'esp32') THEN
        RAISE EXCEPTION 'Invalid accident source: %', p_source;
    END IF;

    IF p_severity IS NULL OR p_severity NOT IN ('low', 'medium', 'high', 'critical', 'unknown') THEN
        RAISE EXCEPTION 'Invalid accident severity: %', p_severity;
    END IF;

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

    IF p_ml_confidence IS NOT NULL
       AND NOT (p_ml_confidence >= 0 AND p_ml_confidence <= 1) THEN
        RAISE EXCEPTION 'Invalid ml_confidence: %', p_ml_confidence;
    END IF;

    v_client_event_id := NULLIF(BTRIM(p_client_event_id), '');
    v_detected_at := COALESCE(p_detected_at, NOW());

    IF v_detected_at < NOW() - INTERVAL '15 minutes'
       OR v_detected_at > NOW() + INTERVAL '5 minutes' THEN
        RAISE EXCEPTION 'detected_at is outside the allowed time window';
    END IF;

    -- 1. Serialize per rider (canonical lock order: riders -> devices -> accident_events -> outbox)
    SELECT *
    INTO v_rider
    FROM public.riders
    WHERE id = p_rider_id
    FOR UPDATE;

    IF NOT FOUND OR v_rider.account_status <> 'active' THEN
        RETURN jsonb_build_object(
            'accepted', FALSE,
            'reason', 'ACCOUNT_INACTIVE'
        );
    END IF;

    -- 2. Strict ESP32 device authentication
    IF p_source = 'esp32' THEN
        IF p_device_id IS NULL
           OR p_device_key_hash IS NULL
           OR p_device_key_hash !~ '^[0-9a-f]{64}$' THEN
            RETURN jsonb_build_object(
                'accepted', FALSE,
                'reason', 'INVALID_DEVICE_CREDENTIAL'
            );
        END IF;

        SELECT *
        INTO v_device
        FROM public.devices
        WHERE id = p_device_id
          AND rider_id = p_rider_id
        FOR UPDATE;

        IF NOT FOUND OR v_device.device_status <> 'active' THEN
            RETURN jsonb_build_object(
                'accepted', FALSE,
                'reason', 'INVALID_DEVICE_CREDENTIAL'
            );
        END IF;

        SELECT device_key_hash
        INTO v_cred_hash
        FROM public.device_credentials
        WHERE device_id = p_device_id;

        IF v_cred_hash IS NULL OR v_cred_hash <> p_device_key_hash THEN
            RETURN jsonb_build_object(
                'accepted', FALSE,
                'reason', 'INVALID_DEVICE_CREDENTIAL'
            );
        END IF;

        UPDATE public.devices
        SET last_seen_at = NOW(),
            updated_at = NOW()
        WHERE id = p_device_id;
    END IF;

    -- 3. Idempotent replay check via client_event_id
    IF v_client_event_id IS NOT NULL THEN
        SELECT *
        INTO v_existing
        FROM public.accident_events
        WHERE rider_id = p_rider_id
          AND client_event_id = v_client_event_id
        LIMIT 1;

        IF FOUND THEN
            SELECT id
            INTO v_outbox_id
            FROM public.notification_outbox
            WHERE accident_id = v_existing.id
            ORDER BY created_at ASC
            LIMIT 1;

            RETURN jsonb_build_object(
                'accepted', TRUE,
                'created', FALSE,
                'deduplicated', TRUE,
                'reason', 'IDEMPOTENT_REPLAY',
                'accident_id', v_existing.id,
                'outbox_id', v_outbox_id,
                'status', v_existing.status
            );
        END IF;
    END IF;

    -- 4. Active-incident deduplication
    SELECT *
    INTO v_existing
    FROM public.accident_events
    WHERE rider_id = p_rider_id
      AND status IN ('detected', 'notified', 'responding')
    ORDER BY detected_at DESC
    LIMIT 1;

    IF FOUND THEN
        SELECT id
        INTO v_outbox_id
        FROM public.notification_outbox
        WHERE accident_id = v_existing.id
        ORDER BY created_at ASC
        LIMIT 1;

        RETURN jsonb_build_object(
            'accepted', TRUE,
            'created', FALSE,
            'deduplicated', TRUE,
            'reason', 'ACTIVE_INCIDENT_EXISTS',
            'accident_id', v_existing.id,
            'outbox_id', v_outbox_id,
            'status', v_existing.status
        );
    END IF;

    -- 5. Three-source cooldown matrix (flutter_sos has 0s cooldown)
    IF p_source IN ('flutter', 'esp32') THEN
        SELECT *
        INTO v_last_closed
        FROM public.accident_events
        WHERE rider_id = p_rider_id
          AND status IN ('false_alarm', 'resolved')
        ORDER BY COALESCE(resolved_at, detected_at) DESC
        LIMIT 1;

        IF FOUND THEN
            IF v_last_closed.status = 'false_alarm' THEN
                v_cooldown_seconds := 15;
            ELSIF p_source = 'esp32' AND v_last_closed.status = 'resolved' THEN
                v_cooldown_seconds := 30;
            END IF;

            IF v_cooldown_seconds > 0 THEN
                v_elapsed_seconds := EXTRACT(
                    EPOCH FROM (NOW() - COALESCE(v_last_closed.resolved_at, v_last_closed.detected_at))
                );
                IF v_elapsed_seconds < v_cooldown_seconds THEN
                    v_retry_after := GREATEST(1, CEIL(v_cooldown_seconds - v_elapsed_seconds)::INTEGER);
                    RETURN jsonb_build_object(
                        'accepted', FALSE,
                        'reason', 'COOLDOWN_ACTIVE',
                        'retry_after_seconds', v_retry_after
                    );
                END IF;
            END IF;
        END IF;
    END IF;

    -- 6. Atomic accident + location + notification/outbox creation
    BEGIN
        INSERT INTO public.accident_events (
            rider_id,
            latitude,
            longitude,
            location_accuracy,
            ml_confidence,
            severity,
            status,
            detected_at,
            client_event_id,
            source,
            reported_device_id
        )
        VALUES (
            p_rider_id,
            p_latitude,
            p_longitude,
            p_location_accuracy,
            p_ml_confidence,
            p_severity,
            'detected',
            v_detected_at,
            v_client_event_id,
            p_source,
            CASE WHEN p_source = 'esp32' THEN p_device_id ELSE NULL END
        )
        RETURNING id INTO v_accident_id;

        INSERT INTO public.incident_locations (
            accident_id,
            latitude,
            longitude,
            location_accuracy,
            recorded_at
        )
        VALUES (
            v_accident_id,
            p_latitude,
            p_longitude,
            p_location_accuracy,
            v_detected_at
        );

        v_jobs := public.create_atomic_notification_jobs(v_accident_id, p_rider_id);
        v_outbox_id := (v_jobs->>'outbox_id')::UUID;
        v_notifications_count := COALESCE((v_jobs->>'notifications_count')::INTEGER, 0);
    EXCEPTION
        WHEN OTHERS THEN
            IF SQLERRM = 'No emergency contacts configured' THEN
                RETURN jsonb_build_object(
                    'accepted', FALSE,
                    'reason', 'NO_EMERGENCY_CONTACTS'
                );
            END IF;
            RAISE;
    END;

    RETURN jsonb_build_object(
        'accepted', TRUE,
        'created', TRUE,
        'deduplicated', FALSE,
        'accident_id', v_accident_id,
        'outbox_id', v_outbox_id,
        'notifications_count', v_notifications_count,
        'status', 'detected'
    );
END;
$$;

REVOKE ALL ON FUNCTION public.report_accident_atomic(
    UUID, TEXT, DOUBLE PRECISION, DOUBLE PRECISION, DOUBLE PRECISION,
    TEXT, NUMERIC, TIMESTAMPTZ, TEXT, UUID, TEXT
) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.report_accident_atomic(
    UUID, TEXT, DOUBLE PRECISION, DOUBLE PRECISION, DOUBLE PRECISION,
    TEXT, NUMERIC, TIMESTAMPTZ, TEXT, UUID, TEXT
) TO service_role;
