-- ============================================
-- AERS Phase 1: Devices, Account Lifecycle, Incident Resolution & Privacy Hardening
-- ============================================

-- 1. Rider account lifecycle columns & client-update protection
ALTER TABLE public.riders
ADD COLUMN IF NOT EXISTS account_status TEXT NOT NULL DEFAULT 'active',
ADD COLUMN IF NOT EXISTS deactivated_at TIMESTAMPTZ,
ADD COLUMN IF NOT EXISTS deletion_requested_at TIMESTAMPTZ,
ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'valid_rider_account_status'
          AND conrelid = 'public.riders'::regclass
    ) THEN
        ALTER TABLE public.riders
        ADD CONSTRAINT valid_rider_account_status CHECK (
            account_status IN ('active', 'deactivated', 'pending_deletion', 'deleted')
        );
    END IF;
END;
$$;

CREATE OR REPLACE FUNCTION public.protect_rider_lifecycle_columns()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
    IF current_user IN ('anon', 'authenticated') THEN
        IF NEW.account_status IS DISTINCT FROM OLD.account_status
           OR NEW.deactivated_at IS DISTINCT FROM OLD.deactivated_at
           OR NEW.deletion_requested_at IS DISTINCT FROM OLD.deletion_requested_at
           OR NEW.deleted_at IS DISTINCT FROM OLD.deleted_at THEN
            RAISE EXCEPTION 'Account lifecycle columns cannot be modified directly';
        END IF;
    END IF;
    NEW.updated_at := NOW();
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_protect_rider_lifecycle ON public.riders;
CREATE TRIGGER trg_protect_rider_lifecycle
BEFORE UPDATE ON public.riders
FOR EACH ROW
EXECUTE FUNCTION public.protect_rider_lifecycle_columns();


-- 2. Allow accident_events anonymisation on permanent account deletion
ALTER TABLE public.accident_events
ALTER COLUMN rider_id DROP NOT NULL,
ALTER COLUMN latitude DROP NOT NULL,
ALTER COLUMN longitude DROP NOT NULL;

ALTER TABLE public.accident_events
DROP CONSTRAINT IF EXISTS accident_events_rider_id_fkey;

ALTER TABLE public.accident_events
ADD CONSTRAINT accident_events_rider_id_fkey
FOREIGN KEY (rider_id) REFERENCES public.riders(id) ON DELETE SET NULL;


-- 3. Devices table (user-facing metadata) & separate service_role-only device_credentials
CREATE TABLE IF NOT EXISTS public.devices (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    rider_id UUID NOT NULL REFERENCES public.riders(id) ON DELETE CASCADE,
    device_identifier TEXT NOT NULL UNIQUE,
    device_name TEXT NOT NULL,
    firmware_version TEXT,
    device_status TEXT NOT NULL DEFAULT 'active'
        CHECK (device_status IN ('active', 'inactive', 'revoked')),
    battery_percent INTEGER
        CHECK (battery_percent IS NULL OR battery_percent BETWEEN 0 AND 100),
    paired_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    pairing_verified_at TIMESTAMPTZ,
    last_seen_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_devices_rider
ON public.devices(rider_id);

ALTER TABLE public.devices ENABLE ROW LEVEL SECURITY;

CREATE OR REPLACE FUNCTION public.protect_device_security_columns()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
    IF current_user IN ('anon', 'authenticated') THEN
        IF NEW.rider_id IS DISTINCT FROM OLD.rider_id
           OR NEW.device_identifier IS DISTINCT FROM OLD.device_identifier
           OR NEW.device_status IS DISTINCT FROM OLD.device_status
           OR NEW.firmware_version IS DISTINCT FROM OLD.firmware_version
           OR NEW.battery_percent IS DISTINCT FROM OLD.battery_percent
           OR NEW.paired_at IS DISTINCT FROM OLD.paired_at
           OR NEW.pairing_verified_at IS DISTINCT FROM OLD.pairing_verified_at
           OR NEW.last_seen_at IS DISTINCT FROM OLD.last_seen_at THEN
            RAISE EXCEPTION 'Only device_name may be updated directly; security fields require verified device endpoints';
        END IF;
    END IF;
    NEW.updated_at := NOW();
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_protect_device_security ON public.devices;
CREATE TRIGGER trg_protect_device_security
BEFORE UPDATE ON public.devices
FOR EACH ROW
EXECUTE FUNCTION public.protect_device_security_columns();

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
        IF NOT EXISTS (
            SELECT 1 FROM pg_policies
            WHERE schemaname = 'public' AND tablename = 'devices'
              AND policyname = 'Riders can view their own devices'
        ) THEN
            CREATE POLICY "Riders can view their own devices"
            ON public.devices FOR SELECT TO authenticated
            USING (rider_id = auth.uid());
        END IF;

        IF NOT EXISTS (
            SELECT 1 FROM pg_policies
            WHERE schemaname = 'public' AND tablename = 'devices'
              AND policyname = 'Riders can rename their own devices'
        ) THEN
            CREATE POLICY "Riders can rename their own devices"
            ON public.devices FOR UPDATE TO authenticated
            USING (rider_id = auth.uid())
            WITH CHECK (rider_id = auth.uid());
        END IF;
    END IF;
END;
$$;

-- Device credentials & pairing challenges (never exposed to clients)
CREATE TABLE IF NOT EXISTS public.device_credentials (
    device_id UUID PRIMARY KEY REFERENCES public.devices(id) ON DELETE CASCADE,
    device_key_hash TEXT,
    pairing_challenge TEXT,
    challenge_expires_at TIMESTAMPTZ,
    credential_version INTEGER NOT NULL DEFAULT 1 CHECK (credential_version > 0),
    rotated_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE public.device_credentials ENABLE ROW LEVEL SECURITY;
-- No client policies: strictly service_role / SECURITY DEFINER only.


-- 4. Durable account deletion reconciliation queue (no FK to riders so it survives riders delete)
CREATE TABLE IF NOT EXISTS public.account_deletion_jobs (
    rider_id UUID PRIMARY KEY,
    status TEXT NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'in_progress', 'completed', 'failed')),
    db_fenced BOOLEAN NOT NULL DEFAULT FALSE,
    storage_cleaned BOOLEAN NOT NULL DEFAULT FALSE,
    db_anonymized BOOLEAN NOT NULL DEFAULT FALSE,
    auth_deleted BOOLEAN NOT NULL DEFAULT FALSE,
    attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    max_attempts INTEGER NOT NULL DEFAULT 5 CHECK (max_attempts > 0),
    next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    claim_token UUID,
    locked_at TIMESTAMPTZ,
    last_error TEXT,
    requested_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    completed_at TIMESTAMPTZ,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_account_deletion_jobs_pending
ON public.account_deletion_jobs(next_attempt_at)
WHERE status IN ('pending', 'failed') AND auth_deleted = FALSE;

ALTER TABLE public.account_deletion_jobs ENABLE ROW LEVEL SECURITY;
-- No client policies: strictly service_role / SECURITY DEFINER only.


-- 5. Update create_atomic_notification_jobs to enforce active account_status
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
    v_account_status TEXT;
    v_notification_ids UUID[];
    v_outbox_id UUID;
    v_contact_count INTEGER;
    v_idempotency_key TEXT;
BEGIN
    SELECT r.account_status
    INTO v_account_status
    FROM public.riders r
    WHERE r.id = p_rider_id;

    IF v_account_status IS NULL OR v_account_status <> 'active' THEN
        RAISE EXCEPTION 'Rider account is not active';
    END IF;

    SELECT id
    INTO v_accident_id
    FROM public.accident_events
    WHERE id = p_accident_id
      AND rider_id = p_rider_id
      AND status NOT IN ('resolved', 'false_alarm');

    IF v_accident_id IS NULL THEN
        RAISE EXCEPTION 'Accident not found, resolved, or ownership mismatch';
    END IF;

    SELECT COUNT(*)
    INTO v_contact_count
    FROM public.emergency_contacts
    WHERE rider_id = p_rider_id;

    IF v_contact_count = 0 THEN
        RAISE EXCEPTION 'No emergency contacts configured';
    END IF;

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

    SELECT ARRAY_AGG(id ORDER BY id)
    INTO v_notification_ids
    FROM public.emergency_notifications
    WHERE accident_id = p_accident_id
      AND notification_type = 'voice_call'
      AND recipient_type = 'emergency_contact';

    v_idempotency_key :=
        'emergency:' || p_accident_id::TEXT || ':voice_call:v1';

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

    SELECT id
    INTO v_outbox_id
    FROM public.notification_outbox
    WHERE idempotency_key = v_idempotency_key;

    RETURN jsonb_build_object(
        'success', TRUE,
        'accident_id', p_accident_id,
        'outbox_id', v_outbox_id,
        'notification_ids', to_jsonb(v_notification_ids),
        'notifications_count', COALESCE(cardinality(v_notification_ids), 0)
    );
END;
$$;


-- 6. Update begin_notification_provider_call to check accident status & rider account_status immediately before call
CREATE OR REPLACE FUNCTION public.begin_notification_provider_call(
    p_notification_id UUID,
    p_execution_token UUID,
    p_dispatch_claim_token UUID,
    p_provider_name TEXT DEFAULT 'simulated'
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_notif public.emergency_notifications%ROWTYPE;
    v_exec_accident_id UUID;
    v_accident_status TEXT;
    v_account_status TEXT;
    v_existing_attempt public.call_attempts%ROWTYPE;
    v_new_attempt INTEGER;
    v_provider_idem_key TEXT;
    v_call_attempt_id UUID;
BEGIN
    IF p_notification_id IS NULL
       OR p_execution_token IS NULL
       OR p_dispatch_claim_token IS NULL THEN
        RETURN jsonb_build_object(
            'allowed', FALSE,
            'already_initiated', FALSE,
            'reason', 'LEASE_LOST'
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

    IF v_exec_accident_id IS NULL THEN
        RETURN jsonb_build_object(
            'allowed', FALSE,
            'already_initiated', FALSE,
            'reason', 'EXECUTION_LEASE_LOST'
        );
    END IF;

    SELECT *
    INTO v_notif
    FROM public.emergency_notifications
    WHERE id = p_notification_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RETURN jsonb_build_object(
            'allowed', FALSE,
            'already_initiated', FALSE,
            'reason', 'NOTIFICATION_NOT_FOUND'
        );
    END IF;

    IF v_notif.accident_id IS DISTINCT FROM v_exec_accident_id THEN
        RETURN jsonb_build_object(
            'allowed', FALSE,
            'already_initiated', FALSE,
            'reason', 'EXECUTION_LEASE_LOST'
        );
    END IF;

    -- Verify accident is not resolved/false_alarm and rider account is active immediately before call
    SELECT ae.status, r.account_status
    INTO v_accident_status, v_account_status
    FROM public.accident_events ae
    LEFT JOIN public.riders r ON r.id = ae.rider_id
    WHERE ae.id = v_notif.accident_id;

    IF v_accident_status IS NULL
       OR v_accident_status IN ('resolved', 'false_alarm')
       OR v_account_status IS DISTINCT FROM 'active' THEN
        RETURN jsonb_build_object(
            'allowed', FALSE,
            'already_initiated', FALSE,
            'reason', 'ACCIDENT_OR_ACCOUNT_INACTIVE'
        );
    END IF;

    IF v_notif.status <> 'attempting'
       OR v_notif.outcome_uncertain = TRUE
       OR v_notif.dispatch_claim_token IS DISTINCT FROM p_dispatch_claim_token
       OR v_notif.dispatch_claim_expires_at IS NULL
       OR v_notif.dispatch_claim_expires_at <= NOW() THEN
        RETURN jsonb_build_object(
            'allowed', FALSE,
            'already_initiated', FALSE,
            'reason', 'NOTIFICATION_CLAIM_LOST'
        );
    END IF;

    SELECT *
    INTO v_existing_attempt
    FROM public.call_attempts
    WHERE notification_id = p_notification_id
      AND dispatch_claim_token = p_dispatch_claim_token
    LIMIT 1;

    IF FOUND THEN
        RETURN jsonb_build_object(
            'allowed', FALSE,
            'already_initiated', TRUE,
            'reconciliation_required', TRUE,
            'reason', 'ALREADY_INITIATED',
            'notification_id', p_notification_id,
            'call_attempt_id', v_existing_attempt.id,
            'attempt_number', v_existing_attempt.attempt_number,
            'provider_idempotency_key', v_existing_attempt.provider_idempotency_key
        );
    END IF;

    v_new_attempt := v_notif.attempts + 1;
    v_provider_idem_key :=
        'aers:' || p_notification_id::TEXT || ':attempt:' || v_new_attempt::TEXT;

    UPDATE public.emergency_notifications
    SET
        attempts = v_new_attempt,
        last_attempt_at = NOW(),
        updated_at = NOW()
    WHERE id = p_notification_id;

    INSERT INTO public.call_attempts (
        notification_id,
        attempt_number,
        provider_name,
        call_status,
        provider_idempotency_key,
        dispatch_claim_token
    )
    VALUES (
        p_notification_id,
        v_new_attempt,
        COALESCE(NULLIF(BTRIM(p_provider_name), ''), 'simulated'),
        'initiated',
        v_provider_idem_key,
        p_dispatch_claim_token
    )
    RETURNING id
    INTO v_call_attempt_id;

    RETURN jsonb_build_object(
        'allowed', TRUE,
        'already_initiated', FALSE,
        'reconciliation_required', FALSE,
        'notification_id', p_notification_id,
        'call_attempt_id', v_call_attempt_id,
        'attempt_number', v_new_attempt,
        'provider_idempotency_key', v_provider_idem_key
    );
END;
$$;


-- 7. Incident resolution RPC (cancels pending outbox & notifications)
CREATE OR REPLACE FUNCTION public.resolve_accident_event(
    p_accident_id UUID,
    p_rider_id UUID,
    p_resolution TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_accident public.accident_events%ROWTYPE;
    v_cancelled_notifs INTEGER;
BEGIN
    IF p_resolution IS NULL OR p_resolution NOT IN ('false_alarm', 'resolved') THEN
        RAISE EXCEPTION 'Invalid resolution status: %', p_resolution;
    END IF;

    SELECT *
    INTO v_accident
    FROM public.accident_events
    WHERE id = p_accident_id
      AND rider_id = p_rider_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RETURN jsonb_build_object(
            'updated', FALSE,
            'reason', 'ACCIDENT_NOT_FOUND'
        );
    END IF;

    UPDATE public.accident_events
    SET
        status = p_resolution,
        resolved_at = COALESCE(resolved_at, NOW())
    WHERE id = p_accident_id;

    UPDATE public.notification_outbox
    SET
        status = 'failed',
        locked_at = NULL,
        claim_token = NULL,
        last_error = 'Cancelled: accident ' || p_resolution,
        updated_at = NOW()
    WHERE accident_id = p_accident_id
      AND status = 'pending';

    UPDATE public.emergency_notifications
    SET
        status = 'cancelled',
        dispatch_claim_token = NULL,
        dispatch_claim_expires_at = NULL,
        updated_at = NOW()
    WHERE accident_id = p_accident_id
      AND status IN ('pending', 'queued');

    GET DIAGNOSTICS v_cancelled_notifs = ROW_COUNT;

    RETURN jsonb_build_object(
        'updated', TRUE,
        'accident_id', p_accident_id,
        'status', p_resolution,
        'cancelled_notifications', v_cancelled_notifs
    );
END;
$$;


-- 8. Account deactivation / reactivation RPC
CREATE OR REPLACE FUNCTION public.set_rider_account_status(
    p_rider_id UUID,
    p_target_status TEXT,
    p_cancel_active BOOLEAN DEFAULT FALSE
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_rider public.riders%ROWTYPE;
    v_active_accidents INTEGER;
BEGIN
    IF p_target_status IS NULL OR p_target_status NOT IN ('active', 'deactivated') THEN
        RAISE EXCEPTION 'Invalid target account status: %', p_target_status;
    END IF;

    SELECT *
    INTO v_rider
    FROM public.riders
    WHERE id = p_rider_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RETURN jsonb_build_object('updated', FALSE, 'reason', 'RIDER_NOT_FOUND');
    END IF;

    IF v_rider.account_status IN ('pending_deletion', 'deleted') THEN
        RETURN jsonb_build_object('updated', FALSE, 'reason', 'ACCOUNT_DELETION_IN_PROGRESS');
    END IF;

    IF p_target_status = 'deactivated' THEN
        SELECT COUNT(*)
        INTO v_active_accidents
        FROM public.accident_events
        WHERE rider_id = p_rider_id
          AND status IN ('detected', 'notified');

        IF v_active_accidents > 0 AND NOT COALESCE(p_cancel_active, FALSE) THEN
            RETURN jsonb_build_object(
                'updated', FALSE,
                'reason', 'ACTIVE_INCIDENT_EXISTS',
                'active_incidents', v_active_accidents
            );
        END IF;

        IF v_active_accidents > 0 THEN
            UPDATE public.accident_events
            SET status = 'resolved', resolved_at = COALESCE(resolved_at, NOW())
            WHERE rider_id = p_rider_id
              AND status IN ('detected', 'notified');

            UPDATE public.notification_outbox
            SET status = 'failed', locked_at = NULL, claim_token = NULL,
                last_error = 'Cancelled: account deactivated', updated_at = NOW()
            WHERE accident_id IN (SELECT id FROM public.accident_events WHERE rider_id = p_rider_id)
              AND status = 'pending';

            UPDATE public.emergency_notifications
            SET status = 'cancelled', dispatch_claim_token = NULL,
                dispatch_claim_expires_at = NULL, updated_at = NOW()
            WHERE accident_id IN (SELECT id FROM public.accident_events WHERE rider_id = p_rider_id)
              AND status IN ('pending', 'queued');
        END IF;

        UPDATE public.riders
        SET account_status = 'deactivated', deactivated_at = NOW()
        WHERE id = p_rider_id;

        UPDATE public.devices
        SET device_status = 'inactive'
        WHERE rider_id = p_rider_id AND device_status = 'active';
    ELSE
        UPDATE public.riders
        SET account_status = 'active', deactivated_at = NULL
        WHERE id = p_rider_id;
    END IF;

    RETURN jsonb_build_object(
        'updated', TRUE,
        'account_status', p_target_status
    );
END;
$$;


-- 9. Account deletion workflow RPCs (begin -> storage -> anonymize -> auth delete + reconcile)
CREATE OR REPLACE FUNCTION public.begin_rider_account_deletion(
    p_rider_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_job public.account_deletion_jobs%ROWTYPE;
    v_evidence_paths TEXT[];
BEGIN
    IF p_rider_id IS NULL THEN
        RAISE EXCEPTION 'p_rider_id is required';
    END IF;

    -- Lock rider if still present
    PERFORM 1 FROM public.riders WHERE id = p_rider_id FOR UPDATE;

    UPDATE public.riders
    SET
        account_status = 'pending_deletion',
        deletion_requested_at = COALESCE(deletion_requested_at, NOW())
    WHERE id = p_rider_id;

    UPDATE public.devices
    SET device_status = 'revoked'
    WHERE rider_id = p_rider_id;

    UPDATE public.notification_outbox
    SET
        status = 'failed',
        locked_at = NULL,
        claim_token = NULL,
        last_error = 'Cancelled: account deletion requested',
        updated_at = NOW()
    WHERE accident_id IN (SELECT id FROM public.accident_events WHERE rider_id = p_rider_id)
      AND status = 'pending';

    UPDATE public.emergency_notifications
    SET
        status = 'cancelled',
        dispatch_claim_token = NULL,
        dispatch_claim_expires_at = NULL,
        updated_at = NOW()
    WHERE accident_id IN (SELECT id FROM public.accident_events WHERE rider_id = p_rider_id)
      AND status IN ('pending', 'queued');

    INSERT INTO public.account_deletion_jobs (
        rider_id,
        status,
        db_fenced,
        attempts
    )
    VALUES (
        p_rider_id,
        'in_progress',
        TRUE,
        1
    )
    ON CONFLICT (rider_id) DO UPDATE
    SET
        status = CASE
            WHEN public.account_deletion_jobs.status = 'completed' THEN 'completed'
            ELSE 'in_progress'
        END,
        db_fenced = TRUE,
        attempts = CASE
            WHEN public.account_deletion_jobs.status = 'completed' THEN public.account_deletion_jobs.attempts
            ELSE public.account_deletion_jobs.attempts + 1
        END,
        updated_at = NOW()
    RETURNING *
    INTO v_job;

    SELECT COALESCE(ARRAY_AGG(e.storage_path), ARRAY[]::TEXT[])
    INTO v_evidence_paths
    FROM public.evidence e
    JOIN public.accident_events ae ON ae.id = e.accident_id
    WHERE ae.rider_id = p_rider_id;

    RETURN jsonb_build_object(
        'rider_id', p_rider_id,
        'status', v_job.status,
        'storage_cleaned', v_job.storage_cleaned,
        'db_anonymized', v_job.db_anonymized,
        'auth_deleted', v_job.auth_deleted,
        'evidence_paths', to_jsonb(v_evidence_paths)
    );
END;
$$;


CREATE OR REPLACE FUNCTION public.mark_account_deletion_storage_cleaned(
    p_rider_id UUID
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
    UPDATE public.account_deletion_jobs
    SET storage_cleaned = TRUE, updated_at = NOW()
    WHERE rider_id = p_rider_id;
    RETURN FOUND;
END;
$$;


CREATE OR REPLACE FUNCTION public.finalize_rider_db_deletion(
    p_rider_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_job public.account_deletion_jobs%ROWTYPE;
    v_accident_ids UUID[];
BEGIN
    SELECT *
    INTO v_job
    FROM public.account_deletion_jobs
    WHERE rider_id = p_rider_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RETURN jsonb_build_object('updated', FALSE, 'reason', 'JOB_NOT_FOUND');
    END IF;

    IF NOT v_job.storage_cleaned THEN
        RETURN jsonb_build_object('updated', FALSE, 'reason', 'STORAGE_NOT_CLEANED');
    END IF;

    IF v_job.db_anonymized THEN
        RETURN jsonb_build_object('updated', TRUE, 'already_anonymized', TRUE);
    END IF;

    SELECT COALESCE(ARRAY_AGG(id), ARRAY[]::UUID[])
    INTO v_accident_ids
    FROM public.accident_events
    WHERE rider_id = p_rider_id;

    IF cardinality(v_accident_ids) > 0 THEN
        -- Remove continuous GPS breadcrumb trail
        DELETE FROM public.incident_locations
        WHERE accident_id = ANY(v_accident_ids);

        -- Remove evidence metadata (storage files already removed)
        DELETE FROM public.evidence
        WHERE accident_id = ANY(v_accident_ids);

        -- Scrub recipient PII from notification history
        UPDATE public.emergency_notifications
        SET
            recipient_id = NULL,
            recipient_name = '[DELETED]',
            recipient_phone = NULL,
            failure_reason = NULL,
            dispatch_claim_token = NULL,
            dispatch_claim_expires_at = NULL,
            updated_at = NOW()
        WHERE accident_id = ANY(v_accident_ids);

        -- Scrub provider call SIDs and failure text
        UPDATE public.call_attempts
        SET
            provider_call_id = NULL,
            failure_reason = NULL
        WHERE notification_id IN (
            SELECT id FROM public.emergency_notifications WHERE accident_id = ANY(v_accident_ids)
        );

        -- Remove shared GPS coordinates from hospital dispatches
        UPDATE public.hospital_dispatches
        SET
            shared_location_latitude = NULL,
            shared_location_longitude = NULL,
            failure_reason = NULL,
            updated_at = NOW()
        WHERE accident_id = ANY(v_accident_ids);

        -- Remove rider_id, exact GPS coordinates, and coarsen timestamps to date
        UPDATE public.accident_events
        SET
            rider_id = NULL,
            latitude = NULL,
            longitude = NULL,
            location_accuracy = NULL,
            detected_at = date_trunc('day', detected_at),
            resolved_at = CASE
                WHEN resolved_at IS NOT NULL THEN date_trunc('day', resolved_at)
                ELSE NULL
            END
        WHERE id = ANY(v_accident_ids);
    END IF;

    DELETE FROM public.emergency_contacts WHERE rider_id = p_rider_id;
    DELETE FROM public.devices WHERE rider_id = p_rider_id;
    DELETE FROM public.riders WHERE id = p_rider_id;

    UPDATE public.account_deletion_jobs
    SET db_anonymized = TRUE, updated_at = NOW()
    WHERE rider_id = p_rider_id;

    RETURN jsonb_build_object('updated', TRUE, 'db_anonymized', TRUE);
END;
$$;


CREATE OR REPLACE FUNCTION public.claim_pending_account_deletions(
    p_batch_size INTEGER DEFAULT 10,
    p_lock_timeout_seconds INTEGER DEFAULT 300
)
RETURNS SETOF public.account_deletion_jobs
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_batch INTEGER;
    v_timeout INTEGER;
BEGIN
    v_batch := GREATEST(1, LEAST(COALESCE(p_batch_size, 10), 50));
    v_timeout := GREATEST(30, LEAST(COALESCE(p_lock_timeout_seconds, 300), 3600));

    RETURN QUERY
    WITH due AS (
        SELECT rider_id
        FROM public.account_deletion_jobs
        WHERE auth_deleted = FALSE
          AND (
              (status IN ('pending', 'failed') AND next_attempt_at <= NOW() AND attempts < max_attempts)
              OR (status = 'in_progress' AND locked_at IS NOT NULL AND locked_at <= NOW() - make_interval(secs => v_timeout) AND attempts < max_attempts)
          )
        ORDER BY next_attempt_at ASC
        LIMIT v_batch
        FOR UPDATE SKIP LOCKED
    )
    UPDATE public.account_deletion_jobs AS j
    SET
        status = 'in_progress',
        claim_token = gen_random_uuid(),
        locked_at = NOW(),
        attempts = j.attempts + 1,
        updated_at = NOW()
    FROM due
    WHERE j.rider_id = due.rider_id
    RETURNING j.*;
END;
$$;


CREATE OR REPLACE FUNCTION public.complete_account_deletion_job(
    p_rider_id UUID,
    p_claim_token UUID DEFAULT NULL
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
    UPDATE public.account_deletion_jobs
    SET
        status = 'completed',
        auth_deleted = TRUE,
        claim_token = NULL,
        locked_at = NULL,
        last_error = NULL,
        completed_at = NOW(),
        updated_at = NOW()
    WHERE rider_id = p_rider_id
      AND (p_claim_token IS NULL OR claim_token = p_claim_token);

    RETURN FOUND;
END;
$$;


CREATE OR REPLACE FUNCTION public.fail_account_deletion_job(
    p_rider_id UUID,
    p_error TEXT,
    p_claim_token UUID DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_attempts INTEGER;
    v_max_attempts INTEGER;
    v_delay_seconds INTEGER;
    v_new_status TEXT;
    v_next TIMESTAMPTZ;
BEGIN
    SELECT attempts, max_attempts
    INTO v_attempts, v_max_attempts
    FROM public.account_deletion_jobs
    WHERE rider_id = p_rider_id
      AND (p_claim_token IS NULL OR claim_token = p_claim_token)
    FOR UPDATE;

    IF NOT FOUND THEN
        RETURN jsonb_build_object('updated', FALSE);
    END IF;

    IF v_attempts >= v_max_attempts THEN
        v_new_status := 'failed';
        v_next := NULL;
    ELSE
        v_new_status := 'pending';
        v_delay_seconds := LEAST(3600, (30 * POWER(2, GREATEST(0, v_attempts - 1)))::INTEGER);
        v_next := NOW() + make_interval(secs => v_delay_seconds);
    END IF;

    UPDATE public.account_deletion_jobs
    SET
        status = v_new_status,
        claim_token = NULL,
        locked_at = NULL,
        next_attempt_at = COALESCE(v_next, next_attempt_at),
        last_error = LEFT(COALESCE(NULLIF(BTRIM(p_error), ''), 'Deletion step failed'), 500),
        updated_at = NOW()
    WHERE rider_id = p_rider_id;

    RETURN jsonb_build_object(
        'updated', TRUE,
        'status', v_new_status,
        'attempts', v_attempts
    );
END;
$$;


-- 10. Device pairing, verification, heartbeat, rotation & revocation RPCs
CREATE OR REPLACE FUNCTION public.start_device_pairing(
    p_rider_id UUID,
    p_device_identifier TEXT,
    p_device_name TEXT,
    p_challenge TEXT,
    p_ttl_seconds INTEGER DEFAULT 120
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_norm_id TEXT;
    v_name TEXT;
    v_account_status TEXT;
    v_existing public.devices%ROWTYPE;
    v_device_id UUID;
    v_expires_at TIMESTAMPTZ;
BEGIN
    v_norm_id := UPPER(NULLIF(BTRIM(p_device_identifier), ''));
    v_name := NULLIF(BTRIM(p_device_name), '');

    IF p_rider_id IS NULL OR v_norm_id IS NULL OR v_name IS NULL OR NULLIF(BTRIM(p_challenge), '') IS NULL THEN
        RETURN jsonb_build_object('started', FALSE, 'reason', 'INVALID_INPUT');
    END IF;

    SELECT account_status INTO v_account_status
    FROM public.riders WHERE id = p_rider_id;

    IF v_account_status IS DISTINCT FROM 'active' THEN
        RETURN jsonb_build_object('started', FALSE, 'reason', 'ACCOUNT_INACTIVE');
    END IF;

    SELECT * INTO v_existing
    FROM public.devices
    WHERE device_identifier = v_norm_id
    FOR UPDATE;

    IF FOUND AND v_existing.rider_id <> p_rider_id AND v_existing.device_status = 'active' THEN
        RETURN jsonb_build_object('started', FALSE, 'reason', 'DEVICE_ALREADY_PAIRED');
    END IF;

    v_expires_at := NOW() + make_interval(secs => GREATEST(30, LEAST(COALESCE(p_ttl_seconds, 120), 600)));

    IF NOT FOUND THEN
        INSERT INTO public.devices (rider_id, device_identifier, device_name, device_status)
        VALUES (p_rider_id, v_norm_id, v_name, 'inactive')
        RETURNING id INTO v_device_id;
    ELSE
        UPDATE public.devices
        SET rider_id = p_rider_id, device_name = v_name, device_status = 'inactive', updated_at = NOW()
        WHERE id = v_existing.id
        RETURNING id INTO v_device_id;
    END IF;

    INSERT INTO public.device_credentials (device_id, pairing_challenge, challenge_expires_at)
    VALUES (v_device_id, p_challenge, v_expires_at)
    ON CONFLICT (device_id) DO UPDATE
    SET pairing_challenge = EXCLUDED.pairing_challenge,
        challenge_expires_at = EXCLUDED.challenge_expires_at,
        updated_at = NOW();

    RETURN jsonb_build_object(
        'started', TRUE,
        'device_id', v_device_id,
        'challenge_expires_at', v_expires_at
    );
END;
$$;


CREATE OR REPLACE FUNCTION public.confirm_device_pairing(
    p_rider_id UUID,
    p_device_identifier TEXT,
    p_device_key_hash TEXT,
    p_firmware_version TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_norm_id TEXT;
    v_device public.devices%ROWTYPE;
    v_cred public.device_credentials%ROWTYPE;
BEGIN
    v_norm_id := UPPER(NULLIF(BTRIM(p_device_identifier), ''));
    IF p_rider_id IS NULL OR v_norm_id IS NULL OR NULLIF(BTRIM(p_device_key_hash), '') IS NULL THEN
        RETURN jsonb_build_object('confirmed', FALSE, 'reason', 'INVALID_INPUT');
    END IF;

    SELECT * INTO v_device
    FROM public.devices
    WHERE device_identifier = v_norm_id AND rider_id = p_rider_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RETURN jsonb_build_object('confirmed', FALSE, 'reason', 'DEVICE_NOT_FOUND');
    END IF;

    SELECT * INTO v_cred
    FROM public.device_credentials
    WHERE device_id = v_device.id
    FOR UPDATE;

    IF NOT FOUND OR v_cred.pairing_challenge IS NULL OR v_cred.challenge_expires_at <= NOW() THEN
        RETURN jsonb_build_object('confirmed', FALSE, 'reason', 'PAIRING_CHALLENGE_EXPIRED');
    END IF;

    UPDATE public.devices
    SET
        device_status = 'active',
        firmware_version = COALESCE(NULLIF(BTRIM(p_firmware_version), ''), firmware_version),
        pairing_verified_at = NOW(),
        last_seen_at = NOW(),
        updated_at = NOW()
    WHERE id = v_device.id;

    UPDATE public.device_credentials
    SET
        device_key_hash = p_device_key_hash,
        pairing_challenge = NULL,
        challenge_expires_at = NULL,
        rotated_at = NOW(),
        updated_at = NOW()
    WHERE device_id = v_device.id;

    RETURN jsonb_build_object(
        'confirmed', TRUE,
        'device_id', v_device.id,
        'device_status', 'active'
    );
END;
$$;


CREATE OR REPLACE FUNCTION public.record_device_heartbeat(
    p_device_id UUID,
    p_rider_id UUID,
    p_device_key_hash TEXT,
    p_battery_percent INTEGER DEFAULT NULL,
    p_firmware_version TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_device public.devices%ROWTYPE;
    v_cred_hash TEXT;
BEGIN
    SELECT * INTO v_device
    FROM public.devices
    WHERE id = p_device_id AND rider_id = p_rider_id
    FOR UPDATE;

    IF NOT FOUND OR v_device.device_status <> 'active' THEN
        RETURN jsonb_build_object('accepted', FALSE, 'reason', 'DEVICE_INACTIVE_OR_NOT_FOUND');
    END IF;

    SELECT device_key_hash INTO v_cred_hash
    FROM public.device_credentials
    WHERE device_id = p_device_id;

    IF v_cred_hash IS NULL OR v_cred_hash IS DISTINCT FROM p_device_key_hash THEN
        RETURN jsonb_build_object('accepted', FALSE, 'reason', 'INVALID_DEVICE_CREDENTIAL');
    END IF;

    UPDATE public.devices
    SET
        last_seen_at = NOW(),
        battery_percent = COALESCE(p_battery_percent, battery_percent),
        firmware_version = COALESCE(NULLIF(BTRIM(p_firmware_version), ''), firmware_version),
        updated_at = NOW()
    WHERE id = p_device_id;

    RETURN jsonb_build_object('accepted', TRUE, 'device_id', p_device_id);
END;
$$;


CREATE OR REPLACE FUNCTION public.rotate_device_credential(
    p_device_id UUID,
    p_rider_id UUID,
    p_new_device_key_hash TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_device_status TEXT;
BEGIN
    IF NULLIF(BTRIM(p_new_device_key_hash), '') IS NULL THEN
        RETURN jsonb_build_object('rotated', FALSE, 'reason', 'INVALID_INPUT');
    END IF;

    SELECT device_status INTO v_device_status
    FROM public.devices
    WHERE id = p_device_id AND rider_id = p_rider_id
    FOR UPDATE;

    IF NOT FOUND OR v_device_status <> 'active' THEN
        RETURN jsonb_build_object('rotated', FALSE, 'reason', 'DEVICE_INACTIVE_OR_NOT_FOUND');
    END IF;

    UPDATE public.device_credentials
    SET
        device_key_hash = p_new_device_key_hash,
        credential_version = credential_version + 1,
        rotated_at = NOW(),
        updated_at = NOW()
    WHERE device_id = p_device_id;

    RETURN jsonb_build_object('rotated', TRUE, 'device_id', p_device_id);
END;
$$;


CREATE OR REPLACE FUNCTION public.revoke_device(
    p_device_id UUID,
    p_rider_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
    UPDATE public.devices
    SET device_status = 'revoked', updated_at = NOW()
    WHERE id = p_device_id AND rider_id = p_rider_id;

    IF NOT FOUND THEN
        RETURN jsonb_build_object('revoked', FALSE, 'reason', 'DEVICE_NOT_FOUND');
    END IF;

    UPDATE public.device_credentials
    SET device_key_hash = NULL, pairing_challenge = NULL, challenge_expires_at = NULL, updated_at = NOW()
    WHERE device_id = p_device_id;

    RETURN jsonb_build_object('revoked', TRUE, 'device_id', p_device_id);
END;
$$;


-- 11. Restrict all new RPCs to service_role only (guarded for local PG & Supabase)
DO $$
DECLARE
    v_fn TEXT;
    v_fns TEXT[] := ARRAY[
        'public.resolve_accident_event(UUID, UUID, TEXT)',
        'public.set_rider_account_status(UUID, TEXT, BOOLEAN)',
        'public.begin_rider_account_deletion(UUID)',
        'public.mark_account_deletion_storage_cleaned(UUID)',
        'public.finalize_rider_db_deletion(UUID)',
        'public.claim_pending_account_deletions(INTEGER, INTEGER)',
        'public.complete_account_deletion_job(UUID, UUID)',
        'public.fail_account_deletion_job(UUID, TEXT, UUID)',
        'public.start_device_pairing(UUID, TEXT, TEXT, TEXT, INTEGER)',
        'public.confirm_device_pairing(UUID, TEXT, TEXT, TEXT)',
        'public.record_device_heartbeat(UUID, UUID, TEXT, INTEGER, TEXT)',
        'public.rotate_device_credential(UUID, UUID, TEXT)',
        'public.revoke_device(UUID, UUID)'
    ];
BEGIN
    FOREACH v_fn IN ARRAY v_fns LOOP
        EXECUTE 'REVOKE ALL ON FUNCTION ' || v_fn || ' FROM PUBLIC';
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
            EXECUTE 'REVOKE ALL ON FUNCTION ' || v_fn || ' FROM anon';
        END IF;
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
            EXECUTE 'REVOKE ALL ON FUNCTION ' || v_fn || ' FROM authenticated';
        END IF;
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
            EXECUTE 'GRANT EXECUTE ON FUNCTION ' || v_fn || ' TO service_role';
        END IF;
    END LOOP;
END;
$$;
