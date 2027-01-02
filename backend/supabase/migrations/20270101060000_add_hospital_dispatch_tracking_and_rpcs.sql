-- ============================================
-- AERS: Hospital Dispatch Tracking & Isolated Test Helper RPCs
-- ============================================

-- 1. Additive columns and unique constraints on public.hospital_dispatches
ALTER TABLE public.hospital_dispatches
ADD COLUMN IF NOT EXISTS hospital_id UUID;

-- Prevent duplicate dispatch rows for the same (accident_id, hospital_id)
CREATE UNIQUE INDEX IF NOT EXISTS
    unique_hospital_dispatch_per_accident
ON public.hospital_dispatches
    (accident_id, hospital_id)
WHERE hospital_id IS NOT NULL;

-- Enforce at most one accepted/acknowledged hospital per accident
CREATE UNIQUE INDEX IF NOT EXISTS
    unique_accepted_hospital_per_accident
ON public.hospital_dispatches
    (accident_id)
WHERE dispatch_status IN ('acknowledged', 'accepted');


-- 2. RPC: Find nearest active hospitals for an accident using existing PostGIS function
CREATE OR REPLACE FUNCTION public.find_nearest_hospitals_for_accident(
    p_accident_id UUID,
    p_execution_token UUID,
    p_limit INTEGER DEFAULT 3
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
    v_exec_accident_id UUID;
    v_lat DOUBLE PRECISION;
    v_lng DOUBLE PRECISION;
    v_limit INTEGER;
    v_hospitals JSONB;
BEGIN
    IF p_accident_id IS NULL OR p_execution_token IS NULL THEN
        RETURN jsonb_build_object(
            'accepted', FALSE,
            'reason', 'LEASE_LOST',
            'hospitals', '[]'::JSONB
        );
    END IF;

    SELECT accident_id
    INTO v_exec_accident_id
    FROM public.n8n_webhook_executions
    WHERE execution_token = p_execution_token
      AND status = 'processing'
      AND lease_expires_at IS NOT NULL
      AND lease_expires_at > NOW()
    FOR SHARE;

    IF v_exec_accident_id IS NULL OR v_exec_accident_id IS DISTINCT FROM p_accident_id THEN
        RETURN jsonb_build_object(
            'accepted', FALSE,
            'reason', 'LEASE_LOST',
            'hospitals', '[]'::JSONB
        );
    END IF;

    SELECT latitude, longitude
    INTO v_lat, v_lng
    FROM public.accident_events
    WHERE id = p_accident_id;

    IF v_lat IS NULL OR v_lng IS NULL THEN
        RETURN jsonb_build_object(
            'accepted', FALSE,
            'reason', 'ACCIDENT_NOT_FOUND',
            'hospitals', '[]'::JSONB
        );
    END IF;

    v_limit := LEAST(GREATEST(COALESCE(p_limit, 3), 1), 10);

    SELECT COALESCE(jsonb_agg(to_jsonb(h)), '[]'::JSONB)
    INTO v_hospitals
    FROM public.find_nearest_hospitals(v_lat, v_lng, v_limit) AS h;

    RETURN jsonb_build_object(
        'accepted', TRUE,
        'accident_id', p_accident_id,
        'hospitals', v_hospitals
    );
END;
$$;


-- 3. RPC: Idempotently record a hospital dispatch attempt or acceptance
CREATE OR REPLACE FUNCTION public.record_hospital_dispatch(
    p_accident_id UUID,
    p_execution_token UUID,
    p_hospital_id UUID,
    p_hospital_name TEXT,
    p_hospital_phone TEXT DEFAULT NULL,
    p_outcome TEXT DEFAULT 'no_answer',
    p_dispatch_reference TEXT DEFAULT NULL,
    p_failure_reason TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_exec_accident_id UUID;
    v_lat DOUBLE PRECISION;
    v_lng DOUBLE PRECISION;
    v_accepted_hospital_id UUID;
    v_accepted_name TEXT;
    v_hospital_name TEXT;
    v_hospital_phone TEXT;
    v_dispatch_ref TEXT;
    v_safe_reason TEXT;
    v_target_status TEXT;
    v_is_accepted BOOLEAN;
    v_dispatch_id UUID;
BEGIN
    IF p_outcome IS NULL
       OR p_outcome NOT IN ('accepted', 'acknowledged', 'no_answer', 'rejected', 'failed') THEN
        RAISE EXCEPTION 'Invalid hospital dispatch outcome: %', p_outcome;
    END IF;

    v_hospital_name := NULLIF(BTRIM(p_hospital_name), '');
    IF p_accident_id IS NULL
       OR p_execution_token IS NULL
       OR p_hospital_id IS NULL
       OR v_hospital_name IS NULL THEN
        RETURN jsonb_build_object(
            'updated', FALSE,
            'reason', 'INVALID_INPUT'
        );
    END IF;

    -- Canonical lock order: n8n_webhook_executions first
    SELECT accident_id
    INTO v_exec_accident_id
    FROM public.n8n_webhook_executions
    WHERE execution_token = p_execution_token
      AND status = 'processing'
      AND lease_expires_at IS NOT NULL
      AND lease_expires_at > NOW()
    FOR SHARE;

    IF v_exec_accident_id IS NULL OR v_exec_accident_id IS DISTINCT FROM p_accident_id THEN
        RETURN jsonb_build_object(
            'updated', FALSE,
            'reason', 'LEASE_LOST'
        );
    END IF;

    SELECT latitude, longitude
    INTO v_lat, v_lng
    FROM public.accident_events
    WHERE id = p_accident_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RETURN jsonb_build_object(
            'updated', FALSE,
            'reason', 'ACCIDENT_NOT_FOUND'
        );
    END IF;

    -- Stop if another hospital has already accepted/acknowledged this accident
    SELECT hospital_id, hospital_name
    INTO v_accepted_hospital_id, v_accepted_name
    FROM public.hospital_dispatches
    WHERE accident_id = p_accident_id
      AND dispatch_status IN ('acknowledged', 'accepted')
    LIMIT 1
    FOR UPDATE;

    IF FOUND AND v_accepted_hospital_id IS DISTINCT FROM p_hospital_id THEN
        RETURN jsonb_build_object(
            'updated', FALSE,
            'already_accepted', TRUE,
            'accepted_hospital_id', v_accepted_hospital_id,
            'accepted_hospital_name', v_accepted_name,
            'reason', 'HOSPITAL_ALREADY_ACCEPTED'
        );
    END IF;

    v_hospital_phone := LEFT(NULLIF(BTRIM(p_hospital_phone), ''), 40);
    v_dispatch_ref := LEFT(NULLIF(BTRIM(p_dispatch_reference), ''), 128);
    v_safe_reason := LEFT(NULLIF(BTRIM(p_failure_reason), ''), 500);
    v_is_accepted := p_outcome IN ('accepted', 'acknowledged');

    IF v_is_accepted THEN
        v_target_status := p_outcome;
    ELSIF p_outcome = 'rejected' THEN
        v_target_status := 'rejected';
    ELSE
        v_target_status := 'failed';
    END IF;

    INSERT INTO public.hospital_dispatches (
        accident_id,
        hospital_id,
        hospital_name,
        hospital_phone,
        dispatch_status,
        shared_location_latitude,
        shared_location_longitude,
        location_shared_at,
        hospital_acknowledged_at,
        dispatch_reference,
        failure_reason
    )
    VALUES (
        p_accident_id,
        p_hospital_id,
        v_hospital_name,
        v_hospital_phone,
        v_target_status,
        CASE WHEN v_is_accepted THEN v_lat ELSE NULL END,
        CASE WHEN v_is_accepted THEN v_lng ELSE NULL END,
        CASE WHEN v_is_accepted THEN NOW() ELSE NULL END,
        CASE WHEN v_is_accepted THEN NOW() ELSE NULL END,
        v_dispatch_ref,
        CASE
            WHEN v_is_accepted THEN NULL
            ELSE COALESCE(v_safe_reason, CASE WHEN p_outcome = 'no_answer' THEN 'NO_ANSWER' ELSE 'Dispatch failed' END)
        END
    )
    ON CONFLICT (accident_id, hospital_id)
    WHERE hospital_id IS NOT NULL
    DO UPDATE SET
        hospital_name = EXCLUDED.hospital_name,
        hospital_phone = COALESCE(EXCLUDED.hospital_phone, public.hospital_dispatches.hospital_phone),
        dispatch_status = EXCLUDED.dispatch_status,
        shared_location_latitude = COALESCE(EXCLUDED.shared_location_latitude, public.hospital_dispatches.shared_location_latitude),
        shared_location_longitude = COALESCE(EXCLUDED.shared_location_longitude, public.hospital_dispatches.shared_location_longitude),
        location_shared_at = COALESCE(EXCLUDED.location_shared_at, public.hospital_dispatches.location_shared_at),
        hospital_acknowledged_at = COALESCE(EXCLUDED.hospital_acknowledged_at, public.hospital_dispatches.hospital_acknowledged_at),
        dispatch_reference = COALESCE(EXCLUDED.dispatch_reference, public.hospital_dispatches.dispatch_reference),
        failure_reason = EXCLUDED.failure_reason,
        updated_at = NOW()
    RETURNING id
    INTO v_dispatch_id;

    IF v_is_accepted THEN
        UPDATE public.accident_events
        SET status = 'responding'
        WHERE id = p_accident_id
          AND status IN ('detected', 'notified');
    END IF;

    RETURN jsonb_build_object(
        'updated', TRUE,
        'dispatch_id', v_dispatch_id,
        'accident_id', p_accident_id,
        'hospital_id', p_hospital_id,
        'hospital_name', v_hospital_name,
        'dispatch_status', v_target_status,
        'accepted', v_is_accepted
    );
END;
$$;


-- 4. RPC: Create an isolated test accident and atomic notification jobs without weakening
-- unique_emergency_contact_notification.
CREATE OR REPLACE FUNCTION public.create_isolated_test_accident(
    p_rider_id UUID,
    p_latitude DOUBLE PRECISION,
    p_longitude DOUBLE PRECISION,
    p_severity TEXT DEFAULT 'high'
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_accident_id UUID;
    v_jobs JSONB;
BEGIN
    IF p_rider_id IS NULL THEN
        RAISE EXCEPTION 'p_rider_id is required';
    END IF;

    INSERT INTO public.accident_events (
        rider_id,
        latitude,
        longitude,
        location_accuracy,
        ml_confidence,
        severity,
        status
    )
    VALUES (
        p_rider_id,
        p_latitude,
        p_longitude,
        10.0,
        0.9500,
        COALESCE(NULLIF(BTRIM(p_severity), ''), 'high'),
        'detected'
    )
    RETURNING id
    INTO v_accident_id;

    SELECT public.create_atomic_notification_jobs(v_accident_id, p_rider_id)
    INTO v_jobs;

    RETURN v_jobs || jsonb_build_object('accident_id', v_accident_id);
END;
$$;


-- 5. Restrict execution to trusted server-side role only (idempotent across local PG & Supabase)
DO $$
BEGIN
    REVOKE ALL ON FUNCTION public.find_nearest_hospitals_for_accident(UUID, UUID, INTEGER) FROM PUBLIC;
    REVOKE ALL ON FUNCTION public.record_hospital_dispatch(UUID, UUID, UUID, TEXT, TEXT, TEXT, TEXT, TEXT) FROM PUBLIC;
    REVOKE ALL ON FUNCTION public.create_isolated_test_accident(UUID, DOUBLE PRECISION, DOUBLE PRECISION, TEXT) FROM PUBLIC;

    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
        REVOKE ALL ON FUNCTION public.find_nearest_hospitals_for_accident(UUID, UUID, INTEGER) FROM anon;
        REVOKE ALL ON FUNCTION public.record_hospital_dispatch(UUID, UUID, UUID, TEXT, TEXT, TEXT, TEXT, TEXT) FROM anon;
        REVOKE ALL ON FUNCTION public.create_isolated_test_accident(UUID, DOUBLE PRECISION, DOUBLE PRECISION, TEXT) FROM anon;
    END IF;

    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
        REVOKE ALL ON FUNCTION public.find_nearest_hospitals_for_accident(UUID, UUID, INTEGER) FROM authenticated;
        REVOKE ALL ON FUNCTION public.record_hospital_dispatch(UUID, UUID, UUID, TEXT, TEXT, TEXT, TEXT, TEXT) FROM authenticated;
        REVOKE ALL ON FUNCTION public.create_isolated_test_accident(UUID, DOUBLE PRECISION, DOUBLE PRECISION, TEXT) FROM authenticated;
    END IF;

    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
        GRANT EXECUTE ON FUNCTION public.find_nearest_hospitals_for_accident(UUID, UUID, INTEGER) TO service_role;
        GRANT EXECUTE ON FUNCTION public.record_hospital_dispatch(UUID, UUID, UUID, TEXT, TEXT, TEXT, TEXT, TEXT) TO service_role;
        GRANT EXECUTE ON FUNCTION public.create_isolated_test_accident(UUID, DOUBLE PRECISION, DOUBLE PRECISION, TEXT) TO service_role;
    END IF;
END;
$$;
