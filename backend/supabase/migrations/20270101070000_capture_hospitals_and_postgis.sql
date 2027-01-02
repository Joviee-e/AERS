-- ============================================
-- AERS Phase 1: Capture Hospitals Table & PostGIS Function
-- ============================================

-- 1. Precondition checks (PostGIS + existing hospitals compatibility)
CREATE EXTENSION IF NOT EXISTS postgis;

DO $$
DECLARE
    v_postgis_schema TEXT;
    v_table_exists BOOLEAN;
    v_missing_cols TEXT;
BEGIN
    SELECT n.nspname
    INTO v_postgis_schema
    FROM pg_extension e
    JOIN pg_namespace n ON n.oid = e.extnamespace
    WHERE e.extname = 'postgis';

    IF v_postgis_schema IS NULL THEN
        RAISE EXCEPTION 'Precondition failed: postgis extension is not installed';
    END IF;

    SELECT EXISTS (
        SELECT 1
        FROM information_schema.tables
        WHERE table_schema = 'public'
          AND table_name = 'hospitals'
    )
    INTO v_table_exists;

    IF v_table_exists THEN
        SELECT string_agg(req.col, ', ')
        INTO v_missing_cols
        FROM (
            VALUES
                ('id'),
                ('hospital_name'),
                ('address'),
                ('latitude'),
                ('longitude'),
                ('location'),
                ('emergency_phone'),
                ('has_emergency_department'),
                ('is_active'),
                ('created_at')
        ) AS req(col)
        WHERE NOT EXISTS (
            SELECT 1
            FROM information_schema.columns c
            WHERE c.table_schema = 'public'
              AND c.table_name = 'hospitals'
              AND c.column_name = req.col
        );

        IF v_missing_cols IS NOT NULL THEN
            RAISE EXCEPTION 'Precondition failed: existing public.hospitals is missing required columns: %', v_missing_cols;
        END IF;
    END IF;
END;
$$;


-- 2. Idempotent hospitals table, constraints, and indexes
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'extensions') THEN
        EXECUTE 'SET LOCAL search_path = public, extensions';
    END IF;
END;
$$;

CREATE TABLE IF NOT EXISTS public.hospitals (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    hospital_name TEXT NOT NULL,
    address TEXT NOT NULL,
    latitude DOUBLE PRECISION NOT NULL,
    longitude DOUBLE PRECISION NOT NULL,
    location geography(Point, 4326) NOT NULL,
    emergency_phone TEXT NOT NULL,
    has_emergency_department BOOLEAN NOT NULL DEFAULT TRUE,
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    CONSTRAINT valid_hospital_latitude CHECK (latitude BETWEEN -90 AND 90),
    CONSTRAINT valid_hospital_longitude CHECK (longitude BETWEEN -180 AND 180)
);

CREATE INDEX IF NOT EXISTS
    hospitals_active_idx
ON public.hospitals
    (is_active, has_emergency_department);

CREATE INDEX IF NOT EXISTS
    hospitals_location_idx
ON public.hospitals
    USING GIST (location);


-- 3. Enable RLS and add read-only policy for active hospitals
ALTER TABLE public.hospitals
ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_policies
        WHERE schemaname = 'public'
          AND tablename = 'hospitals'
          AND policyname = 'Authenticated users can view active hospitals'
    ) THEN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
            CREATE POLICY "Authenticated users can view active hospitals"
            ON public.hospitals
            FOR SELECT
            TO authenticated
            USING (is_active = TRUE);
        END IF;
    END IF;
END;
$$;


-- 4. Nearest-hospital query function (compatible with PostGIS in public or extensions)
CREATE OR REPLACE FUNCTION public.find_nearest_hospitals(
    p_latitude DOUBLE PRECISION,
    p_longitude DOUBLE PRECISION,
    p_limit INTEGER DEFAULT 5
)
RETURNS TABLE(
    hospital_id UUID,
    hospital_name TEXT,
    emergency_phone TEXT,
    distance_metres DOUBLE PRECISION
)
LANGUAGE sql
STABLE
SET search_path = public, extensions, pg_temp
AS $$
    SELECT
        h.id,
        h.hospital_name,
        h.emergency_phone,
        ST_Distance(
            h.location,
            ST_SetSRID(
                ST_MakePoint(p_longitude, p_latitude),
                4326
            )::geography
        )
    FROM public.hospitals h
    WHERE h.is_active = TRUE
      AND h.has_emergency_department = TRUE
    ORDER BY
        h.location <-> ST_SetSRID(
            ST_MakePoint(p_longitude, p_latitude),
            4326
        )::geography,
        h.id ASC
    LIMIT LEAST(GREATEST(p_limit, 1), 20);
$$;


-- 5. Grants (guarded for local PG & Supabase compatibility)
DO $$
BEGIN
    REVOKE ALL ON FUNCTION public.find_nearest_hospitals(DOUBLE PRECISION, DOUBLE PRECISION, INTEGER) FROM PUBLIC;

    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
        REVOKE ALL ON FUNCTION public.find_nearest_hospitals(DOUBLE PRECISION, DOUBLE PRECISION, INTEGER) FROM anon;
    END IF;

    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
        GRANT EXECUTE ON FUNCTION public.find_nearest_hospitals(DOUBLE PRECISION, DOUBLE PRECISION, INTEGER) TO authenticated;
    END IF;

    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
        GRANT EXECUTE ON FUNCTION public.find_nearest_hospitals(DOUBLE PRECISION, DOUBLE PRECISION, INTEGER) TO service_role;
    END IF;
END;
$$;


-- 6. Postcondition verification
DO $$
DECLARE
    v_rls BOOLEAN;
    v_gist_idx BOOLEAN;
    v_fn_exists BOOLEAN;
BEGIN
    SELECT relrowsecurity
    INTO v_rls
    FROM pg_class
    WHERE oid = 'public.hospitals'::regclass;

    IF NOT COALESCE(v_rls, FALSE) THEN
        RAISE EXCEPTION 'Postcondition failed: RLS is not enabled on public.hospitals';
    END IF;

    SELECT EXISTS (
        SELECT 1
        FROM pg_indexes
        WHERE schemaname = 'public'
          AND tablename = 'hospitals'
          AND indexname = 'hospitals_location_idx'
    )
    INTO v_gist_idx;

    IF NOT v_gist_idx THEN
        RAISE EXCEPTION 'Postcondition failed: hospitals_location_idx is missing';
    END IF;

    SELECT EXISTS (
        SELECT 1
        FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public'
          AND p.proname = 'find_nearest_hospitals'
    )
    INTO v_fn_exists;

    IF NOT v_fn_exists THEN
        RAISE EXCEPTION 'Postcondition failed: public.find_nearest_hospitals is missing';
    END IF;
END;
$$;
