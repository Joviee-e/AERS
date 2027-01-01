-- ============================================
-- AERS: Outbox Worker Atomic Claim & Update RPCs
-- ============================================

-- 1. Add claim_token column for fencing stale workers and index for stale-lock recovery
ALTER TABLE public.notification_outbox
ADD COLUMN IF NOT EXISTS claim_token UUID;

CREATE INDEX IF NOT EXISTS
    idx_notification_outbox_processing_locked_at
ON public.notification_outbox
    (locked_at)
WHERE status = 'processing';


-- 2. Atomically claim due outbox jobs using FOR UPDATE SKIP LOCKED.
-- Each claimed execution (including stale-lock recovery) generates a fresh
-- claim_token UUID and increments attempts exactly once at claim time.
CREATE OR REPLACE FUNCTION public.claim_notification_outbox_jobs(
    p_batch_size INTEGER DEFAULT 10,
    p_lock_timeout_seconds INTEGER DEFAULT 300
)
RETURNS SETOF public.notification_outbox
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_batch_size INTEGER;
    v_lock_timeout INTEGER;
BEGIN
    v_batch_size := GREATEST(1, LEAST(COALESCE(p_batch_size, 10), 50));
    v_lock_timeout := GREATEST(30, LEAST(COALESCE(p_lock_timeout_seconds, 300), 3600));

    -- Mark stale processing jobs that have already exhausted max_attempts as failed,
    -- clear their claim_token, and mark their still-pending emergency_notifications as failed.
    WITH expired_jobs AS (
        UPDATE public.notification_outbox
        SET
            status = 'failed',
            locked_at = NULL,
            claim_token = NULL,
            last_error = COALESCE(last_error, 'Worker lock expired after max attempts'),
            updated_at = NOW()
        WHERE status = 'processing'
          AND locked_at IS NOT NULL
          AND locked_at <= NOW() - make_interval(secs => v_lock_timeout)
          AND attempts >= max_attempts
        RETURNING notification_ids
    ),
    expired_notification_ids AS (
        SELECT DISTINCT unnest(notification_ids) AS notification_id
        FROM expired_jobs
        WHERE notification_ids IS NOT NULL
          AND cardinality(notification_ids) > 0
    )
    UPDATE public.emergency_notifications AS en
    SET
        status = 'failed',
        failure_reason = 'Notification outbox delivery failed',
        updated_at = NOW()
    FROM expired_notification_ids AS eni
    WHERE en.id = eni.notification_id
      AND en.status = 'pending';

    -- Atomically claim pending due jobs (or reclaim stale processing jobs with remaining attempts)
    RETURN QUERY
    WITH due_jobs AS (
        SELECT id
        FROM public.notification_outbox
        WHERE (
            status = 'pending'
            AND next_attempt_at <= NOW()
            AND attempts < max_attempts
        )
        OR (
            status = 'processing'
            AND locked_at IS NOT NULL
            AND locked_at <= NOW() - make_interval(secs => v_lock_timeout)
            AND attempts < max_attempts
        )
        ORDER BY next_attempt_at ASC, created_at ASC
        LIMIT v_batch_size
        FOR UPDATE SKIP LOCKED
    )
    UPDATE public.notification_outbox AS o
    SET
        attempts = o.attempts + 1,
        status = 'processing',
        locked_at = NOW(),
        claim_token = gen_random_uuid(),
        updated_at = NOW()
    FROM due_jobs
    WHERE o.id = due_jobs.id
    RETURNING o.*;
END;
$$;


-- 3. Atomically mark an outbox job as delivered to n8n (not as a completed phone call).
-- Requires the matching claim_token so stale workers cannot overwrite reclaimed jobs.
CREATE OR REPLACE FUNCTION public.complete_notification_outbox_job(
    p_outbox_id UUID,
    p_claim_token UUID
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_notification_ids UUID[];
BEGIN
    IF p_claim_token IS NULL THEN
        RETURN FALSE;
    END IF;

    UPDATE public.notification_outbox
    SET
        status = 'delivered',
        delivered_at = NOW(),
        locked_at = NULL,
        claim_token = NULL,
        last_error = NULL,
        updated_at = NOW()
    WHERE id = p_outbox_id
      AND status = 'processing'
      AND claim_token = p_claim_token
    RETURNING notification_ids
    INTO v_notification_ids;

    IF NOT FOUND THEN
        RETURN FALSE;
    END IF;

    -- Mark still-pending notifications as queued with n8n (never overwrite later statuses)
    IF v_notification_ids IS NOT NULL AND cardinality(v_notification_ids) > 0 THEN
        UPDATE public.emergency_notifications
        SET
            status = 'queued',
            updated_at = NOW()
        WHERE id = ANY(v_notification_ids)
          AND status = 'pending';
    END IF;

    RETURN TRUE;
END;
$$;


-- 4. Atomically record a delivery failure and schedule exponential backoff.
-- Requires the matching claim_token so stale workers cannot overwrite reclaimed jobs.
-- Does not increment attempts because claim_notification_outbox_jobs already
-- counted this attempt when the job was claimed.
CREATE OR REPLACE FUNCTION public.fail_notification_outbox_job(
    p_outbox_id UUID,
    p_claim_token UUID,
    p_error TEXT,
    p_base_backoff_seconds INTEGER DEFAULT 30,
    p_max_backoff_seconds INTEGER DEFAULT 3600,
    p_permanent BOOLEAN DEFAULT FALSE
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_attempts INTEGER;
    v_max_attempts INTEGER;
    v_notification_ids UUID[];
    v_new_status TEXT;
    v_delay_seconds INTEGER;
    v_next_attempt_at TIMESTAMPTZ;
    v_sanitized_error TEXT;
    v_base_backoff INTEGER;
    v_max_backoff INTEGER;
BEGIN
    IF p_claim_token IS NULL THEN
        RETURN jsonb_build_object(
            'updated', FALSE,
            'reason', 'Missing claim token'
        );
    END IF;

    v_base_backoff := GREATEST(5, LEAST(COALESCE(p_base_backoff_seconds, 30), 300));
    v_max_backoff := GREATEST(v_base_backoff, LEAST(COALESCE(p_max_backoff_seconds, 3600), 86400));
    v_sanitized_error := LEFT(COALESCE(NULLIF(BTRIM(p_error), ''), 'Unknown delivery error'), 1000);

    SELECT attempts, max_attempts, notification_ids
    INTO v_attempts, v_max_attempts, v_notification_ids
    FROM public.notification_outbox
    WHERE id = p_outbox_id
      AND status = 'processing'
      AND claim_token = p_claim_token
    FOR UPDATE;

    IF NOT FOUND THEN
        RETURN jsonb_build_object(
            'updated', FALSE,
            'reason', 'Job not found, not in processing state, or claim token mismatch'
        );
    END IF;

    IF p_permanent OR v_attempts >= v_max_attempts THEN
        v_new_status := 'failed';
        v_next_attempt_at := NULL;
    ELSE
        v_new_status := 'pending';
        -- Exponential backoff: base * 2^(attempts - 1), capped at max_backoff
        v_delay_seconds := LEAST(
            v_max_backoff,
            (v_base_backoff * POWER(2, GREATEST(0, v_attempts - 1)))::INTEGER
        );
        v_next_attempt_at := NOW() + make_interval(secs => v_delay_seconds);
    END IF;

    UPDATE public.notification_outbox
    SET
        status = v_new_status,
        next_attempt_at = COALESCE(v_next_attempt_at, next_attempt_at),
        locked_at = NULL,
        claim_token = NULL,
        last_error = v_sanitized_error,
        updated_at = NOW()
    WHERE id = p_outbox_id;

    -- If permanently failed, reflect failure on still-pending notification rows
    IF v_new_status = 'failed'
       AND v_notification_ids IS NOT NULL
       AND cardinality(v_notification_ids) > 0 THEN
        UPDATE public.emergency_notifications
        SET
            status = 'failed',
            failure_reason = 'Notification outbox delivery failed',
            updated_at = NOW()
        WHERE id = ANY(v_notification_ids)
          AND status = 'pending';
    END IF;

    RETURN jsonb_build_object(
        'updated', TRUE,
        'status', v_new_status,
        'attempts', v_attempts,
        'max_attempts', v_max_attempts,
        'next_attempt_at', v_next_attempt_at
    );
END;
$$;


-- 5. Restrict execution to trusted server-side role only
REVOKE ALL ON FUNCTION
    public.claim_notification_outbox_jobs(INTEGER, INTEGER)
FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION
    public.claim_notification_outbox_jobs(INTEGER, INTEGER)
TO service_role;

REVOKE ALL ON FUNCTION
    public.complete_notification_outbox_job(UUID, UUID)
FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION
    public.complete_notification_outbox_job(UUID, UUID)
TO service_role;

REVOKE ALL ON FUNCTION
    public.fail_notification_outbox_job(UUID, UUID, TEXT, INTEGER, INTEGER, BOOLEAN)
FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION
    public.fail_notification_outbox_job(UUID, UUID, TEXT, INTEGER, INTEGER, BOOLEAN)
TO service_role;
