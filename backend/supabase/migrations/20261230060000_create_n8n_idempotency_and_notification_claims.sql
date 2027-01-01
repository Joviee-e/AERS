-- ============================================
-- AERS: Persistent n8n Idempotency & Per-Notification Claims
-- ============================================

-- 1. Durable table for n8n webhook execution leases
CREATE TABLE IF NOT EXISTS public.n8n_webhook_executions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    event_id UUID NOT NULL UNIQUE,
    idempotency_key TEXT NOT NULL UNIQUE,
    accident_id UUID NOT NULL REFERENCES public.accident_events(id) ON DELETE CASCADE,
    status TEXT NOT NULL DEFAULT 'processing'
        CHECK (status IN ('processing', 'completed', 'failed')),
    execution_token UUID,
    attempt_count INTEGER NOT NULL DEFAULT 1
        CHECK (attempt_count > 0),
    lease_expires_at TIMESTAMPTZ,
    completed_at TIMESTAMPTZ,
    last_error TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS
    idx_n8n_webhook_executions_accident
ON public.n8n_webhook_executions
    (accident_id);

CREATE INDEX IF NOT EXISTS
    idx_n8n_webhook_executions_processing_lease
ON public.n8n_webhook_executions
    (lease_expires_at)
WHERE status = 'processing';

CREATE INDEX IF NOT EXISTS
    idx_n8n_webhook_executions_active_token
ON public.n8n_webhook_executions
    (execution_token)
WHERE status = 'processing'
  AND execution_token IS NOT NULL;

ALTER TABLE public.n8n_webhook_executions
ENABLE ROW LEVEL SECURITY;
-- No client policies: managed strictly by trusted server-side RPCs.


-- 2. Additive per-notification claim & uncertain-outcome columns
ALTER TABLE public.emergency_notifications
ADD COLUMN IF NOT EXISTS dispatch_claim_token UUID,
ADD COLUMN IF NOT EXISTS dispatch_claim_expires_at TIMESTAMPTZ,
ADD COLUMN IF NOT EXISTS outcome_uncertain BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE public.call_attempts
ADD COLUMN IF NOT EXISTS provider_idempotency_key TEXT,
ADD COLUMN IF NOT EXISTS dispatch_claim_token UUID;

-- Enforce at most one call_attempts row per dispatch_claim_token
CREATE UNIQUE INDEX IF NOT EXISTS
    unique_call_attempt_dispatch_claim_token
ON public.call_attempts
    (dispatch_claim_token)
WHERE dispatch_claim_token IS NOT NULL;

CREATE INDEX IF NOT EXISTS
    idx_emergency_notifications_eligible
ON public.emergency_notifications
    (accident_id, status)
WHERE status IN ('pending', 'queued', 'attempting');


-- 3. RPC 1: Atomically acquire or inspect an n8n webhook execution lease
CREATE OR REPLACE FUNCTION public.acquire_n8n_webhook_execution(
    p_event_id UUID,
    p_idempotency_key TEXT,
    p_accident_id UUID,
    p_lease_seconds INTEGER DEFAULT 300
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_lease_seconds INTEGER;
    v_token UUID;
    v_lease_expires_at TIMESTAMPTZ;
    v_inserted_id UUID;
    v_match_count INTEGER;
    v_existing public.n8n_webhook_executions%ROWTYPE;
    v_idem_key TEXT;
BEGIN
    v_idem_key := NULLIF(BTRIM(p_idempotency_key), '');
    IF p_event_id IS NULL OR v_idem_key IS NULL OR p_accident_id IS NULL THEN
        RAISE EXCEPTION 'event_id, idempotency_key, and accident_id are required';
    END IF;

    v_lease_seconds := GREATEST(30, LEAST(COALESCE(p_lease_seconds, 300), 3600));
    v_token := gen_random_uuid();
    v_lease_expires_at := NOW() + make_interval(secs => v_lease_seconds);

    INSERT INTO public.n8n_webhook_executions (
        event_id,
        idempotency_key,
        accident_id,
        status,
        execution_token,
        attempt_count,
        lease_expires_at
    )
    VALUES (
        p_event_id,
        v_idem_key,
        p_accident_id,
        'processing',
        v_token,
        1,
        v_lease_expires_at
    )
    ON CONFLICT DO NOTHING
    RETURNING id
    INTO v_inserted_id;

    IF v_inserted_id IS NOT NULL THEN
        RETURN jsonb_build_object(
            'decision', 'ACCEPT_NEW',
            'execution_id', v_inserted_id,
            'execution_token', v_token,
            'attempt_count', 1,
            'lease_expires_at', v_lease_expires_at
        );
    END IF;

    -- Lock all matching rows in deterministic order so a second conflicting row is never hidden
    PERFORM 1
    FROM public.n8n_webhook_executions
    WHERE idempotency_key = v_idem_key
       OR event_id = p_event_id
    ORDER BY created_at ASC, id ASC
    FOR UPDATE;

    SELECT COUNT(*)
    INTO v_match_count
    FROM public.n8n_webhook_executions
    WHERE idempotency_key = v_idem_key
       OR event_id = p_event_id;

    IF v_match_count = 0 THEN
        RAISE EXCEPTION 'Concurrent conflict state could not be loaded';
    END IF;

    IF v_match_count > 1 THEN
        RETURN jsonb_build_object(
            'decision', 'CONFLICT',
            'reason', 'Ambiguous identifier conflict: event_id and idempotency_key match different executions'
        );
    END IF;

    SELECT *
    INTO v_existing
    FROM public.n8n_webhook_executions
    WHERE idempotency_key = v_idem_key
       OR event_id = p_event_id;

    -- Reject partial identifier conflicts where the complete tuple does not match
    IF v_existing.event_id IS DISTINCT FROM p_event_id
       OR v_existing.idempotency_key IS DISTINCT FROM v_idem_key
       OR v_existing.accident_id IS DISTINCT FROM p_accident_id THEN
        RETURN jsonb_build_object(
            'decision', 'CONFLICT',
            'reason', 'Identifier conflict: event_id, idempotency_key, and accident_id mismatch',
            'execution_id', v_existing.id
        );
    END IF;

    IF v_existing.status = 'completed' THEN
        RETURN jsonb_build_object(
            'decision', 'DUPLICATE_COMPLETED',
            'execution_id', v_existing.id,
            'attempt_count', v_existing.attempt_count,
            'completed_at', v_existing.completed_at
        );
    END IF;

    IF v_existing.status = 'processing'
       AND v_existing.lease_expires_at IS NOT NULL
       AND v_existing.lease_expires_at > NOW() THEN
        RETURN jsonb_build_object(
            'decision', 'DUPLICATE_IN_PROGRESS',
            'execution_id', v_existing.id,
            'attempt_count', v_existing.attempt_count,
            'lease_expires_at', v_existing.lease_expires_at
        );
    END IF;

    -- Reclaim failed or lease-expired execution
    UPDATE public.n8n_webhook_executions
    SET
        status = 'processing',
        execution_token = v_token,
        attempt_count = v_existing.attempt_count + 1,
        lease_expires_at = v_lease_expires_at,
        updated_at = NOW()
    WHERE id = v_existing.id;

    RETURN jsonb_build_object(
        'decision', 'ACCEPT_RETRY',
        'execution_id', v_existing.id,
        'execution_token', v_token,
        'attempt_count', v_existing.attempt_count + 1,
        'lease_expires_at', v_lease_expires_at
    );
END;
$$;


-- 4. RPC 2: Atomically claim eligible incomplete notifications for an active execution
CREATE OR REPLACE FUNCTION public.claim_eligible_notifications(
    p_accident_id UUID,
    p_notification_ids UUID[],
    p_execution_token UUID,
    p_claim_seconds INTEGER DEFAULT 120
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_claim_seconds INTEGER;
    v_exec_id UUID;
    v_expired_ids UUID[];
    v_claimed JSONB;
BEGIN
    IF p_accident_id IS NULL OR p_execution_token IS NULL THEN
        RETURN jsonb_build_object(
            'accepted', FALSE,
            'reason', 'LEASE_LOST',
            'notifications', '[]'::JSONB
        );
    END IF;

    -- Verify active execution lease
    SELECT id
    INTO v_exec_id
    FROM public.n8n_webhook_executions
    WHERE accident_id = p_accident_id
      AND execution_token = p_execution_token
      AND status = 'processing'
      AND lease_expires_at IS NOT NULL
      AND lease_expires_at > NOW()
    FOR SHARE;

    IF v_exec_id IS NULL THEN
        RETURN jsonb_build_object(
            'accepted', FALSE,
            'reason', 'LEASE_LOST',
            'notifications', '[]'::JSONB
        );
    END IF;

    IF p_notification_ids IS NULL OR cardinality(p_notification_ids) = 0 THEN
        RETURN jsonb_build_object(
            'accepted', TRUE,
            'notifications', '[]'::JSONB
        );
    END IF;

    v_claim_seconds := GREATEST(30, LEAST(COALESCE(p_claim_seconds, 120), 600));

    -- Step 1: Lock expired attempting notifications in deterministic order (skipping any
    -- currently locked by a concurrent transaction).
    SELECT ARRAY_AGG(locked_expired.id)
    INTO v_expired_ids
    FROM (
        SELECT en.id
        FROM public.emergency_notifications AS en
        WHERE en.accident_id = p_accident_id
          AND en.id = ANY(p_notification_ids)
          AND en.status = 'attempting'
          AND en.outcome_uncertain = FALSE
          AND en.dispatch_claim_expires_at IS NOT NULL
          AND en.dispatch_claim_expires_at <= NOW()
          AND EXISTS (
              SELECT 1
              FROM public.call_attempts AS ca
              WHERE ca.notification_id = en.id
                AND ca.call_status IN ('initiated', 'ringing', 'answered')
                AND ca.ended_at IS NULL
          )
        ORDER BY en.id
        FOR UPDATE SKIP LOCKED
    ) AS locked_expired;

    -- Step 2: Re-verify in a separate statement (fresh READ COMMITTED snapshot while
    -- holding row locks) before marking outcome_uncertain = TRUE.
    IF v_expired_ids IS NOT NULL AND cardinality(v_expired_ids) > 0 THEN
        UPDATE public.emergency_notifications AS en
        SET
            outcome_uncertain = TRUE,
            dispatch_claim_token = NULL,
            dispatch_claim_expires_at = NULL,
            failure_reason = COALESCE(
                en.failure_reason,
                'Unresolved provider attempt after claim expiry'
            ),
            updated_at = NOW()
        WHERE en.id = ANY(v_expired_ids)
          AND en.status = 'attempting'
          AND en.outcome_uncertain = FALSE
          AND en.dispatch_claim_expires_at IS NOT NULL
          AND en.dispatch_claim_expires_at <= NOW()
          AND EXISTS (
              SELECT 1
              FROM public.call_attempts AS ca
              WHERE ca.notification_id = en.id
                AND ca.call_status IN ('initiated', 'ringing', 'answered')
                AND ca.ended_at IS NULL
          );
    END IF;

    -- Atomically claim only eligible incomplete notifications with NO unresolved provider attempt,
    -- regardless of the notification's current status.
    WITH eligible AS (
        SELECT en.id
        FROM public.emergency_notifications AS en
        WHERE en.accident_id = p_accident_id
          AND en.id = ANY(p_notification_ids)
          AND en.outcome_uncertain = FALSE
          AND NOT EXISTS (
              SELECT 1
              FROM public.call_attempts AS ca
              WHERE ca.notification_id = en.id
                AND ca.call_status IN ('initiated', 'ringing', 'answered')
                AND ca.ended_at IS NULL
          )
          AND (
              en.status IN ('pending', 'queued')
              OR (
                  en.status = 'attempting'
                  AND en.dispatch_claim_expires_at IS NOT NULL
                  AND en.dispatch_claim_expires_at <= NOW()
              )
          )
        ORDER BY en.id
        FOR UPDATE SKIP LOCKED
    ),
    claimed AS (
        UPDATE public.emergency_notifications AS en
        SET
            status = 'attempting',
            dispatch_claim_token = gen_random_uuid(),
            dispatch_claim_expires_at = NOW() + make_interval(secs => v_claim_seconds),
            updated_at = NOW()
        FROM eligible
        WHERE en.id = eligible.id
        RETURNING
            en.id AS notification_id,
            en.recipient_type,
            en.recipient_name,
            en.recipient_phone,
            en.notification_type,
            en.attempts,
            en.dispatch_claim_token,
            en.dispatch_claim_expires_at
    )
    SELECT COALESCE(jsonb_agg(to_jsonb(claimed)), '[]'::JSONB)
    INTO v_claimed
    FROM claimed;

    RETURN jsonb_build_object(
        'accepted', TRUE,
        'notifications', v_claimed
    );
END;
$$;


-- 5. RPC 3: Pre-call gate immediately before contacting telephony provider.
-- Rejects repeated calls using the same dispatch_claim_token with allowed = FALSE and
-- already_initiated = TRUE so n8n stops the provider-call branch and reconciles instead.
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

    -- Lock execution row FIRST (canonical order: n8n_webhook_executions -> emergency_notifications -> call_attempts)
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

    -- Lock notification row SECOND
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

    -- Database-enforced idempotency check: a repeated request with the same dispatch_claim_token
    -- must NOT allow another provider call; require reconciliation instead.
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


-- 6. RPC 4: Record provider dispatch result (fenced by active execution lease,
-- active notification claim expiry, and exact call_attempts row match).
CREATE OR REPLACE FUNCTION public.record_notification_dispatch_result(
    p_notification_id UUID,
    p_execution_token UUID,
    p_dispatch_claim_token UUID,
    p_outcome TEXT,
    p_provider_call_id TEXT DEFAULT NULL,
    p_error TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_notif public.emergency_notifications%ROWTYPE;
    v_exec_accident_id UUID;
    v_safe_error TEXT;
    v_call_id TEXT;
    v_updated_attempts INTEGER;
BEGIN
    IF p_outcome IS NULL
       OR p_outcome NOT IN ('sent', 'failed_definite', 'uncertain_timeout') THEN
        RAISE EXCEPTION 'Invalid dispatch outcome: %', p_outcome;
    END IF;

    IF p_notification_id IS NULL
       OR p_execution_token IS NULL
       OR p_dispatch_claim_token IS NULL THEN
        RETURN jsonb_build_object(
            'updated', FALSE,
            'reason', 'LEASE_LOST'
        );
    END IF;

    -- Lock execution row FIRST (canonical order: n8n_webhook_executions -> emergency_notifications -> call_attempts)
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
            'updated', FALSE,
            'reason', 'LEASE_LOST'
        );
    END IF;

    -- Lock notification row SECOND
    SELECT *
    INTO v_notif
    FROM public.emergency_notifications
    WHERE id = p_notification_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RETURN jsonb_build_object(
            'updated', FALSE,
            'reason', 'NOTIFICATION_NOT_FOUND'
        );
    END IF;

    IF v_notif.accident_id IS DISTINCT FROM v_exec_accident_id
       OR v_notif.status <> 'attempting'
       OR v_notif.dispatch_claim_token IS DISTINCT FROM p_dispatch_claim_token
       OR v_notif.dispatch_claim_expires_at IS NULL
       OR v_notif.dispatch_claim_expires_at <= NOW() THEN
        RETURN jsonb_build_object(
            'updated', FALSE,
            'reason', 'LEASE_LOST'
        );
    END IF;

    v_safe_error := LEFT(NULLIF(BTRIM(p_error), ''), 500);
    v_call_id := NULLIF(BTRIM(p_provider_call_id), '');

    -- Update the exact call_attempts row first and verify exactly 1 row matched
    IF p_outcome = 'sent' THEN
        UPDATE public.call_attempts
        SET
            provider_call_id = COALESCE(v_call_id, provider_call_id)
        WHERE notification_id = p_notification_id
          AND attempt_number = v_notif.attempts
          AND dispatch_claim_token = p_dispatch_claim_token;

        GET DIAGNOSTICS v_updated_attempts = ROW_COUNT;
        IF v_updated_attempts <> 1 THEN
            RETURN jsonb_build_object(
                'updated', FALSE,
                'reason', 'CALL_ATTEMPT_MISMATCH'
            );
        END IF;

        UPDATE public.emergency_notifications
        SET
            status = 'sent',
            outcome_uncertain = FALSE,
            dispatch_claim_token = NULL,
            dispatch_claim_expires_at = NULL,
            failure_reason = NULL,
            updated_at = NOW()
        WHERE id = p_notification_id;

    ELSIF p_outcome = 'failed_definite' THEN
        UPDATE public.call_attempts
        SET
            call_status = 'failed',
            ended_at = NOW(),
            failure_reason = COALESCE(v_safe_error, 'Provider rejected call request')
        WHERE notification_id = p_notification_id
          AND attempt_number = v_notif.attempts
          AND dispatch_claim_token = p_dispatch_claim_token;

        GET DIAGNOSTICS v_updated_attempts = ROW_COUNT;
        IF v_updated_attempts <> 1 THEN
            RETURN jsonb_build_object(
                'updated', FALSE,
                'reason', 'CALL_ATTEMPT_MISMATCH'
            );
        END IF;

        UPDATE public.emergency_notifications
        SET
            status = 'failed',
            outcome_uncertain = FALSE,
            dispatch_claim_token = NULL,
            dispatch_claim_expires_at = NULL,
            failure_reason = COALESCE(v_safe_error, 'Provider rejected call request'),
            updated_at = NOW()
        WHERE id = p_notification_id;

    ELSE
        -- uncertain_timeout: preserve open call_attempts row and block blind redialing
        UPDATE public.call_attempts
        SET
            failure_reason = COALESCE(
                v_safe_error,
                'Provider response timeout - outcome uncertain'
            )
        WHERE notification_id = p_notification_id
          AND attempt_number = v_notif.attempts
          AND dispatch_claim_token = p_dispatch_claim_token;

        GET DIAGNOSTICS v_updated_attempts = ROW_COUNT;
        IF v_updated_attempts <> 1 THEN
            RETURN jsonb_build_object(
                'updated', FALSE,
                'reason', 'CALL_ATTEMPT_MISMATCH'
            );
        END IF;

        UPDATE public.emergency_notifications
        SET
            status = 'attempting',
            outcome_uncertain = TRUE,
            dispatch_claim_token = NULL,
            dispatch_claim_expires_at = NULL,
            failure_reason = COALESCE(
                v_safe_error,
                'Provider response timeout - outcome uncertain'
            ),
            updated_at = NOW()
        WHERE id = p_notification_id;
    END IF;

    RETURN jsonb_build_object(
        'updated', TRUE,
        'notification_id', p_notification_id,
        'outcome', p_outcome
    );
END;
$$;


-- 7. RPC 5: Mark n8n workflow dispatch execution as completed (fenced by active execution_token lease)
-- Refuses completion if any associated notification is still pending, queued, attempting,
-- or has outcome_uncertain = TRUE.
CREATE OR REPLACE FUNCTION public.complete_n8n_webhook_execution(
    p_idempotency_key TEXT,
    p_execution_token UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_id UUID;
    v_accident_id UUID;
    v_has_remaining BOOLEAN;
BEGIN
    IF NULLIF(BTRIM(p_idempotency_key), '') IS NULL OR p_execution_token IS NULL THEN
        RETURN jsonb_build_object(
            'updated', FALSE,
            'reason', 'LEASE_LOST'
        );
    END IF;

    SELECT id, accident_id
    INTO v_id, v_accident_id
    FROM public.n8n_webhook_executions
    WHERE idempotency_key = BTRIM(p_idempotency_key)
      AND status = 'processing'
      AND execution_token = p_execution_token
      AND lease_expires_at IS NOT NULL
      AND lease_expires_at > NOW()
    FOR UPDATE;

    IF v_id IS NULL THEN
        RETURN jsonb_build_object(
            'updated', FALSE,
            'reason', 'LEASE_LOST'
        );
    END IF;

    -- Lock associated notifications in deterministic order so claiming cannot race with completion
    PERFORM 1
    FROM public.emergency_notifications
    WHERE accident_id = v_accident_id
    ORDER BY id
    FOR UPDATE;

    SELECT EXISTS (
        SELECT 1
        FROM public.emergency_notifications
        WHERE accident_id = v_accident_id
          AND (
              status IN ('pending', 'queued', 'attempting')
              OR outcome_uncertain = TRUE
          )
    )
    INTO v_has_remaining;

    IF v_has_remaining THEN
        RETURN jsonb_build_object(
            'updated', FALSE,
            'reason', 'NOTIFICATIONS_REMAINING'
        );
    END IF;

    UPDATE public.n8n_webhook_executions
    SET
        status = 'completed',
        completed_at = NOW(),
        execution_token = NULL,
        lease_expires_at = NULL,
        last_error = NULL,
        updated_at = NOW()
    WHERE id = v_id;

    RETURN jsonb_build_object(
        'updated', TRUE,
        'status', 'completed'
    );
END;
$$;


-- 8. RPC 6: Mark n8n workflow dispatch execution as failed (fenced by active execution_token lease).
-- Intentionally preserves existing emergency_notifications claims, outcome_uncertain flags, and
-- call_attempts rows so retries cannot clear active claims or blindly redial unresolved attempts.
CREATE OR REPLACE FUNCTION public.fail_n8n_webhook_execution(
    p_idempotency_key TEXT,
    p_execution_token UUID,
    p_error TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_id UUID;
    v_safe_error TEXT;
BEGIN
    IF NULLIF(BTRIM(p_idempotency_key), '') IS NULL OR p_execution_token IS NULL THEN
        RETURN jsonb_build_object(
            'updated', FALSE,
            'reason', 'LEASE_LOST'
        );
    END IF;

    v_safe_error := LEFT(
        COALESCE(NULLIF(BTRIM(p_error), ''), 'Workflow execution failed'),
        500
    );

    UPDATE public.n8n_webhook_executions
    SET
        status = 'failed',
        execution_token = NULL,
        lease_expires_at = NULL,
        last_error = v_safe_error,
        updated_at = NOW()
    WHERE idempotency_key = BTRIM(p_idempotency_key)
      AND status = 'processing'
      AND execution_token = p_execution_token
      AND lease_expires_at IS NOT NULL
      AND lease_expires_at > NOW()
    RETURNING id
    INTO v_id;

    IF v_id IS NULL THEN
        RETURN jsonb_build_object(
            'updated', FALSE,
            'reason', 'LEASE_LOST'
        );
    END IF;

    RETURN jsonb_build_object(
        'updated', TRUE,
        'status', 'failed'
    );
END;
$$;


-- 9. Restrict execution of all 6 RPCs to trusted server-side role only
REVOKE ALL ON FUNCTION public.acquire_n8n_webhook_execution(UUID, TEXT, UUID, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.acquire_n8n_webhook_execution(UUID, TEXT, UUID, INTEGER) TO service_role;

REVOKE ALL ON FUNCTION public.claim_eligible_notifications(UUID, UUID[], UUID, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_eligible_notifications(UUID, UUID[], UUID, INTEGER) TO service_role;

REVOKE ALL ON FUNCTION public.begin_notification_provider_call(UUID, UUID, UUID, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.begin_notification_provider_call(UUID, UUID, UUID, TEXT) TO service_role;

REVOKE ALL ON FUNCTION public.record_notification_dispatch_result(UUID, UUID, UUID, TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_notification_dispatch_result(UUID, UUID, UUID, TEXT, TEXT, TEXT) TO service_role;

REVOKE ALL ON FUNCTION public.complete_n8n_webhook_execution(TEXT, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.complete_n8n_webhook_execution(TEXT, UUID) TO service_role;

REVOKE ALL ON FUNCTION public.fail_n8n_webhook_execution(TEXT, UUID, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fail_n8n_webhook_execution(TEXT, UUID, TEXT) TO service_role;
