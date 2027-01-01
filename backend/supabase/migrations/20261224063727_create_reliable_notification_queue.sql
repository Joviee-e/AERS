-- ============================================
-- AERS: Reliable Emergency Notification Queue
-- ============================================

-- 1. Prevent duplicate emergency notifications
-- for the same accident, contact and notification type.

CREATE UNIQUE INDEX IF NOT EXISTS
    unique_emergency_contact_notification
ON public.emergency_notifications
    (accident_id, recipient_id, notification_type)
WHERE recipient_type = 'emergency_contact'
  AND recipient_id IS NOT NULL;


-- 2. Create durable notification outbox.

CREATE TABLE IF NOT EXISTS public.notification_outbox (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),

    accident_id UUID NOT NULL
        REFERENCES public.accident_events(id)
        ON DELETE CASCADE,

    event_type TEXT NOT NULL DEFAULT 'emergency_notification',

    notification_ids UUID[] NOT NULL DEFAULT '{}',

    idempotency_key TEXT NOT NULL UNIQUE,

    status TEXT NOT NULL DEFAULT 'pending'
        CHECK (
            status IN (
                'pending',
                'processing',
                'delivered',
                'failed'
            )
        ),

    attempts INTEGER NOT NULL DEFAULT 0
        CHECK (attempts >= 0),

    max_attempts INTEGER NOT NULL DEFAULT 5
        CHECK (max_attempts > 0),

    next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    locked_at TIMESTAMPTZ,

    delivered_at TIMESTAMPTZ,

    last_error TEXT,

    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);


-- 3. Indexes for efficient queue processing.

CREATE INDEX IF NOT EXISTS
    idx_notification_outbox_pending
ON public.notification_outbox
    (next_attempt_at)
WHERE status = 'pending';


CREATE INDEX IF NOT EXISTS
    idx_notification_outbox_accident
ON public.notification_outbox
    (accident_id);


-- 4. Enable Row Level Security.

ALTER TABLE public.notification_outbox
ENABLE ROW LEVEL SECURITY;


-- 5. Allow riders to view their own notification queue records.

CREATE POLICY "Riders can view their notification outbox"
ON public.notification_outbox
FOR SELECT
TO authenticated
USING (
    EXISTS (
        SELECT 1
        FROM public.accident_events
        WHERE accident_events.id = notification_outbox.accident_id
          AND accident_events.rider_id = auth.uid()
    )
);


-- No client INSERT, UPDATE or DELETE policies.
-- Queue modifications will be handled by trusted server-side code.