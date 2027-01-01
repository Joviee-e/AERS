-- =====================================================
-- AERS: EMERGENCY NOTIFICATION TRACKING
-- =====================================================

-- 1. EMERGENCY NOTIFICATIONS
CREATE TABLE public.emergency_notifications (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    accident_id UUID NOT NULL REFERENCES public.accident_events(id) ON DELETE CASCADE,
    recipient_type TEXT NOT NULL,
    recipient_id UUID,
    recipient_name TEXT NOT NULL,
    recipient_phone TEXT,
    notification_type TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    attempts INTEGER NOT NULL DEFAULT 0,
    last_attempt_at TIMESTAMPTZ,
    acknowledged_at TIMESTAMPTZ,
    failure_reason TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    CONSTRAINT valid_recipient_type CHECK (
        recipient_type IN ('emergency_contact', 'hospital')
    ),
    CONSTRAINT valid_notification_type CHECK (
        notification_type IN ('voice_call', 'sms', 'location_share')
    ),
    CONSTRAINT valid_notification_status CHECK (
        status IN (
            'pending',
            'queued',
            'attempting',
            'sent',
            'delivered',
            'acknowledged',
            'failed',
            'cancelled'
        )
    ),
    CONSTRAINT valid_attempts CHECK (attempts >= 0)
);

-- 2. CALL ATTEMPT HISTORY
CREATE TABLE public.call_attempts (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    notification_id UUID NOT NULL REFERENCES public.emergency_notifications(id) ON DELETE CASCADE,
    attempt_number INTEGER NOT NULL,
    provider_name TEXT,
    provider_call_id TEXT,
    call_status TEXT NOT NULL DEFAULT 'initiated',
    started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    ended_at TIMESTAMPTZ,
    failure_reason TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    CONSTRAINT valid_call_status CHECK (
        call_status IN (
            'initiated',
            'ringing',
            'answered',
            'completed',
            'busy',
            'no_answer',
            'failed',
            'cancelled'
        )
    ),
    CONSTRAINT valid_attempt_number CHECK (attempt_number > 0),
    CONSTRAINT unique_notification_attempt UNIQUE (
        notification_id,
        attempt_number
    )
);

-- 3. HOSPITAL DISPATCH RECORDS
CREATE TABLE public.hospital_dispatches (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    accident_id UUID NOT NULL REFERENCES public.accident_events(id) ON DELETE CASCADE,
    hospital_name TEXT NOT NULL,
    hospital_phone TEXT,
    dispatch_status TEXT NOT NULL DEFAULT 'pending',
    shared_location_latitude DOUBLE PRECISION,
    shared_location_longitude DOUBLE PRECISION,
    location_shared_at TIMESTAMPTZ,
    hospital_acknowledged_at TIMESTAMPTZ,
    dispatch_reference TEXT,
    failure_reason TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    CONSTRAINT valid_dispatch_status CHECK (
        dispatch_status IN (
            'pending',
            'sent',
            'acknowledged',
            'accepted',
            'rejected',
            'failed',
            'cancelled'
        )
    ),
    CONSTRAINT valid_hospital_latitude CHECK (
        shared_location_latitude IS NULL OR
        shared_location_latitude BETWEEN -90 AND 90
    ),
    CONSTRAINT valid_hospital_longitude CHECK (
        shared_location_longitude IS NULL OR
        shared_location_longitude BETWEEN -180 AND 180
    )
);

-- 4. INDEXES
CREATE INDEX idx_notifications_accident
    ON public.emergency_notifications(accident_id);

CREATE INDEX idx_notifications_status
    ON public.emergency_notifications(status);

CREATE INDEX idx_call_attempts_notification
    ON public.call_attempts(notification_id);

CREATE INDEX idx_hospital_dispatches_accident
    ON public.hospital_dispatches(accident_id);

CREATE INDEX idx_hospital_dispatches_status
    ON public.hospital_dispatches(dispatch_status);

-- 5. ENABLE ROW LEVEL SECURITY
ALTER TABLE public.emergency_notifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.call_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.hospital_dispatches ENABLE ROW LEVEL SECURITY;

-- 6. RIDER ACCESS POLICIES

CREATE POLICY "Riders can view their own emergency notifications"
ON public.emergency_notifications
FOR SELECT
TO authenticated
USING (
    EXISTS (
        SELECT 1
        FROM public.accident_events
        WHERE accident_events.id = emergency_notifications.accident_id
        AND accident_events.rider_id = auth.uid()
    )
);

CREATE POLICY "Riders can view their own call attempts"
ON public.call_attempts
FOR SELECT
TO authenticated
USING (
    EXISTS (
        SELECT 1
        FROM public.emergency_notifications
        JOIN public.accident_events
        ON accident_events.id = emergency_notifications.accident_id
        WHERE emergency_notifications.id = call_attempts.notification_id
        AND accident_events.rider_id = auth.uid()
    )
);

CREATE POLICY "Riders can view their own hospital dispatches"
ON public.hospital_dispatches
FOR SELECT
TO authenticated
USING (
    EXISTS (
        SELECT 1
        FROM public.accident_events
        WHERE accident_events.id = hospital_dispatches.accident_id
        AND accident_events.rider_id = auth.uid()
    )
);
