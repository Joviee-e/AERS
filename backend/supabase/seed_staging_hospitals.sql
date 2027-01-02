-- AERS Synthetic Staging Hospital Seed (Nashik Demo Coordinates)
-- Idempotent: preserves existing rows via ON CONFLICT (id) DO NOTHING.
-- Uses synthetic non-routable phone numbers (+910000000011 - +910000000013).

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'extensions') THEN
        EXECUTE 'SET LOCAL search_path = public, extensions';
    END IF;
END;
$$;

INSERT INTO public.hospitals (
    id,
    hospital_name,
    address,
    latitude,
    longitude,
    location,
    emergency_phone,
    has_emergency_department,
    is_active
)
VALUES
    (
        '4bb11de1-b992-413d-a886-0ee7c6b3c362'::uuid,
        'AERS Demo Hospital North',
        'Fictional Test Location North, Nashik',
        19.999,
        73.7905,
        ST_SetSRID(ST_MakePoint(73.7905, 19.999), 4326)::geography,
        '+910000000011',
        TRUE,
        TRUE
    ),
    (
        'aac484e8-10b9-4b64-9050-f47689f5b98f'::uuid,
        'AERS Demo Hospital West',
        'Fictional Test Location West, Nashik',
        20.005,
        73.78,
        ST_SetSRID(ST_MakePoint(73.78, 20.005), 4326)::geography,
        '+910000000013',
        TRUE,
        TRUE
    ),
    (
        'e376be0e-23fa-4860-9f7b-e7d2242eff29'::uuid,
        'AERS Demo Hospital East',
        'Fictional Test Location East, Nashik',
        19.992,
        73.795,
        ST_SetSRID(ST_MakePoint(73.795, 19.992), 4326)::geography,
        '+910000000012',
        TRUE,
        TRUE
    )
ON CONFLICT (id) DO NOTHING;
