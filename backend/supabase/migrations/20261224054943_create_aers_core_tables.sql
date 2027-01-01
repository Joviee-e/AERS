-- =====================================================
-- AERS: CORE DATABASE TABLES
-- Migration: Create core tables
-- =====================================================

-- 1. RIDER PROFILES
CREATE TABLE public.riders (
    id UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
    full_name TEXT NOT NULL,
    phone_number TEXT UNIQUE,
    blood_group TEXT,
    allergies TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 2. EMERGENCY CONTACTS
CREATE TABLE public.emergency_contacts (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    rider_id UUID NOT NULL REFERENCES public.riders(id) ON DELETE CASCADE,
    contact_name TEXT NOT NULL,
    phone_number TEXT NOT NULL,
    relationship TEXT,
    priority INTEGER NOT NULL DEFAULT 1,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    CONSTRAINT valid_contact_priority CHECK (priority > 0)
);

-- 3. ACCIDENT EVENTS
CREATE TABLE public.accident_events (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    rider_id UUID NOT NULL REFERENCES public.riders(id) ON DELETE RESTRICT,
    latitude DOUBLE PRECISION NOT NULL,
    longitude DOUBLE PRECISION NOT NULL,
    location_accuracy DOUBLE PRECISION,
    ml_confidence NUMERIC(5,4),
    severity TEXT NOT NULL DEFAULT 'unknown',
    status TEXT NOT NULL DEFAULT 'detected',
    detected_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    resolved_at TIMESTAMPTZ,

    CONSTRAINT valid_latitude CHECK (latitude BETWEEN -90 AND 90),
    CONSTRAINT valid_longitude CHECK (longitude BETWEEN -180 AND 180),
    CONSTRAINT valid_ml_confidence CHECK (
        ml_confidence IS NULL OR ml_confidence BETWEEN 0 AND 1
    ),
    CONSTRAINT valid_severity CHECK (
        severity IN ('low', 'medium', 'high', 'critical', 'unknown')
    ),
    CONSTRAINT valid_accident_status CHECK (
        status IN ('detected', 'notified', 'responding', 'resolved', 'false_alarm')
    )
);

-- 4. EVIDENCE METADATA
CREATE TABLE public.evidence (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    accident_id UUID NOT NULL REFERENCES public.accident_events(id) ON DELETE CASCADE,
    storage_path TEXT NOT NULL,
    media_type TEXT NOT NULL,
    captured_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 5. INCIDENT LOCATION HISTORY
CREATE TABLE public.incident_locations (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    accident_id UUID NOT NULL REFERENCES public.accident_events(id) ON DELETE CASCADE,
    latitude DOUBLE PRECISION NOT NULL,
    longitude DOUBLE PRECISION NOT NULL,
    location_accuracy DOUBLE PRECISION,
    recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    CONSTRAINT valid_incident_latitude CHECK (latitude BETWEEN -90 AND 90),
    CONSTRAINT valid_incident_longitude CHECK (longitude BETWEEN -180 AND 180)
);

-- 6. INDEXES FOR COMMON QUERIES
CREATE INDEX idx_emergency_contacts_rider
    ON public.emergency_contacts(rider_id);

CREATE INDEX idx_accident_events_rider
    ON public.accident_events(rider_id);

CREATE INDEX idx_accident_events_status
    ON public.accident_events(status);

CREATE INDEX idx_evidence_accident
    ON public.evidence(accident_id);

CREATE INDEX idx_incident_locations_accident_time
    ON public.incident_locations(accident_id, recorded_at DESC);

-- =====================================================
-- AERS: ROW LEVEL SECURITY
-- =====================================================

-- Enable RLS on all core tables
ALTER TABLE public.riders ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.emergency_contacts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.accident_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.evidence ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.incident_locations ENABLE ROW LEVEL SECURITY;

-- RIDERS
CREATE POLICY "Riders can view their own profile"
ON public.riders
FOR SELECT
TO authenticated
USING (id = auth.uid());

CREATE POLICY "Riders can insert their own profile"
ON public.riders
FOR INSERT
TO authenticated
WITH CHECK (id = auth.uid());

CREATE POLICY "Riders can update their own profile"
ON public.riders
FOR UPDATE
TO authenticated
USING (id = auth.uid())
WITH CHECK (id = auth.uid());

-- EMERGENCY CONTACTS
CREATE POLICY "Riders can view their own emergency contacts"
ON public.emergency_contacts
FOR SELECT
TO authenticated
USING (rider_id = auth.uid());

CREATE POLICY "Riders can add their own emergency contacts"
ON public.emergency_contacts
FOR INSERT
TO authenticated
WITH CHECK (rider_id = auth.uid());

CREATE POLICY "Riders can update their own emergency contacts"
ON public.emergency_contacts
FOR UPDATE
TO authenticated
USING (rider_id = auth.uid())
WITH CHECK (rider_id = auth.uid());

CREATE POLICY "Riders can delete their own emergency contacts"
ON public.emergency_contacts
FOR DELETE
TO authenticated
USING (rider_id = auth.uid());

-- ACCIDENT EVENTS
CREATE POLICY "Riders can view their own accident events"
ON public.accident_events
FOR SELECT
TO authenticated
USING (rider_id = auth.uid());

CREATE POLICY "Riders can create their own accident events"
ON public.accident_events
FOR INSERT
TO authenticated
WITH CHECK (rider_id = auth.uid());

-- EVIDENCE
CREATE POLICY "Riders can view evidence for their own accidents"
ON public.evidence
FOR SELECT
TO authenticated
USING (
    EXISTS (
        SELECT 1
        FROM public.accident_events
        WHERE accident_events.id = evidence.accident_id
          AND accident_events.rider_id = auth.uid()
    )
);

CREATE POLICY "Riders can add evidence to their own accidents"
ON public.evidence
FOR INSERT
TO authenticated
WITH CHECK (
    EXISTS (
        SELECT 1
        FROM public.accident_events
        WHERE accident_events.id = evidence.accident_id
          AND accident_events.rider_id = auth.uid()
    )
);

-- INCIDENT LOCATIONS
CREATE POLICY "Riders can view their own incident locations"
ON public.incident_locations
FOR SELECT
TO authenticated
USING (
    EXISTS (
        SELECT 1
        FROM public.accident_events
        WHERE accident_events.id = incident_locations.accident_id
          AND accident_events.rider_id = auth.uid()
    )
);

CREATE POLICY "Riders can add locations to their own accidents"
ON public.incident_locations
FOR INSERT
TO authenticated
WITH CHECK (
    EXISTS (
        SELECT 1
        FROM public.accident_events
        WHERE accident_events.id = incident_locations.accident_id
          AND accident_events.rider_id = auth.uid()
    )
);
