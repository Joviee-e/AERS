-- ============================================
-- AERS Local Demo: Create Isolated Test Accident
-- Run against local aers_test after applying all 7 migrations.
-- ============================================
DO $$
DECLARE
    v_rider_id UUID;
    v_result JSONB;
BEGIN
    SELECT id INTO v_rider_id FROM public.riders LIMIT 1;
    IF v_rider_id IS NULL THEN
        RAISE EXCEPTION 'No rider found in public.riders. Seed a test rider and emergency_contact first.';
    END IF;

    SELECT public.create_isolated_test_accident(
        v_rider_id,
        20.025::DOUBLE PRECISION,
        73.805::DOUBLE PRECISION,
        'high'::TEXT
    )
    INTO v_result;

    RAISE NOTICE 'Created isolated test accident: %', v_result;
END;
$$;
