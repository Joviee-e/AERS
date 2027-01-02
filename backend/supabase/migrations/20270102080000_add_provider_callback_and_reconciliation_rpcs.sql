-- AERS Phase 2 — Task 4: Provider Callback Deduplication, Delivery Lifecycle & Uncertain Reconciliation
-- Additive, idempotent, preserves all existing outbox, n8n, and Phase 1–2 protections.

-- 1. Database-backed callback event deduplication table (service_role only)
CREATE TABLE IF NOT EXISTS public.provider_callback_events (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    provider_name TEXT NOT NULL,
    provider_event_id TEXT NOT NULL,
    provider_call_id TEXT NOT NULL,
    call_attempt_id UUID REFERENCES public.call_attempts(id) ON DELETE SET NULL,
    event_status TEXT NOT NULL,
    event_timestamp TIMESTAMPTZ NOT NULL,
    received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (provider_name, provider_event_id)
);

ALTER TABLE public.provider_callback_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.provider_callback_events FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.provider_callback_events TO service_role;

-- 2. Provider event ordering & within-provider call ID uniqueness on call_attempts
ALTER TABLE public.call_attempts
    ADD COLUMN IF NOT EXISTS last_provider_event_at TIMESTAMPTZ;

CREATE UNIQUE INDEX IF NOT EXISTS idx_call_attempts_provider_call
ON public.call_attempts (provider_name, provider_call_id)
WHERE provider_call_id IS NOT NULL;

-- 3. Reconciliation audit columns on emergency_notifications
ALTER TABLE public.emergency_notifications
    ADD COLUMN IF NOT EXISTS reconciled_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS reconciled_by TEXT,
    ADD COLUMN IF NOT EXISTS reconciliation_note TEXT;


-- 4. Atomic, monotonic, replay-safe provider callback processor
CREATE OR REPLACE FUNCTION public.record_call_provider_callback(
    p_provider_name TEXT,
    p_provider_event_id TEXT,
    p_provider_call_id TEXT,
    p_call_status TEXT,
    p_acknowledged BOOLEAN DEFAULT FALSE,
    p_failure_reason TEXT DEFAULT NULL,
    p_event_timestamp TIMESTAMPTZ DEFAULT NOW()
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_provider TEXT;
    v_event_id TEXT;
    v_call_id TEXT;
    v_notif_id UUID;
    v_notif public.emergency_notifications%ROWTYPE;
    v_attempt public.call_attempts%ROWTYPE;
    v_current_rank INTEGER;
    v_new_rank INTEGER;
    v_is_terminal BOOLEAN;
    v_inserted_event_id UUID;
    v_event_ts TIMESTAMPTZ;
    v_has_succeeded BOOLEAN;
    v_has_active BOOLEAN;
    v_new_notif_status TEXT;
BEGIN
    v_provider := NULLIF(BTRIM(p_provider_name), '');
    v_event_id := NULLIF(BTRIM(p_provider_event_id), '');
    v_call_id := NULLIF(BTRIM(p_provider_call_id), '');
    v_event_ts := COALESCE(p_event_timestamp, NOW());

    IF v_provider IS NULL
       OR v_event_id IS NULL
       OR v_call_id IS NULL
       OR p_call_status IS NULL
       OR p_call_status NOT IN ('ringing', 'answered', 'completed', 'busy', 'no_answer', 'failed', 'cancelled') THEN
        RETURN jsonb_build_object(
            'updated', FALSE,
            'reason', 'INVALID_CALLBACK_PAYLOAD'
        );
    END IF;

    IF COALESCE(p_acknowledged, FALSE) AND p_call_status NOT IN ('answered', 'completed') THEN
        RETURN jsonb_build_object(
            'updated', FALSE,
            'reason', 'INVALID_CALLBACK_PAYLOAD'
        );
    END IF;

    SELECT notification_id
    INTO v_notif_id
    FROM public.call_attempts
    WHERE provider_name = v_provider
      AND provider_call_id = v_call_id
    LIMIT 1;

    IF v_notif_id IS NULL THEN
        RETURN jsonb_build_object(
            'updated', FALSE,
            'reason', 'CALL_ATTEMPT_NOT_FOUND'
        );
    END IF;

    -- Canonical lock order: emergency_notifications FIRST, call_attempts SECOND
    SELECT *
    INTO v_notif
    FROM public.emergency_notifications
    WHERE id = v_notif_id
    FOR UPDATE;

    SELECT *
    INTO v_attempt
    FROM public.call_attempts
    WHERE provider_name = v_provider
      AND provider_call_id = v_call_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RETURN jsonb_build_object(
            'updated', FALSE,
            'reason', 'CALL_ATTEMPT_NOT_FOUND'
        );
    END IF;

    -- Within-window replay check (serialized by emergency_notifications FOR UPDATE)
    IF EXISTS (
        SELECT 1
        FROM public.provider_callback_events
        WHERE provider_name = v_provider
          AND provider_event_id = v_event_id
    ) THEN
        RETURN jsonb_build_object(
            'updated', TRUE,
            'deduplicated', TRUE,
            'reason', 'CALLBACK_EVENT_REPLAY',
            'call_attempt_id', v_attempt.id,
            'notification_id', v_notif.id,
            'notification_status', v_notif.status
        );
    END IF;

    v_current_rank := CASE v_attempt.call_status
        WHEN 'initiated' THEN 1
        WHEN 'ringing' THEN 2
        WHEN 'answered' THEN 3
        ELSE 4
    END;

    v_new_rank := CASE p_call_status
        WHEN 'ringing' THEN 2
        WHEN 'answered' THEN 3
        ELSE 4
    END;

    v_is_terminal := p_call_status IN ('completed', 'busy', 'no_answer', 'failed', 'cancelled');

    -- Reject stale / out-of-order / conflicting callbacks BEFORE recording event
    IF v_attempt.last_provider_event_at IS NOT NULL
       AND v_event_ts < v_attempt.last_provider_event_at THEN
        RETURN jsonb_build_object(
            'updated', FALSE,
            'reason', 'STALE_OR_CONFLICTING_CALLBACK'
        );
    END IF;

    IF v_attempt.ended_at IS NOT NULL THEN
        IF v_attempt.call_status <> p_call_status THEN
            RETURN jsonb_build_object(
                'updated', FALSE,
                'reason', 'STALE_OR_CONFLICTING_CALLBACK'
            );
        END IF;
    ELSIF v_new_rank < v_current_rank THEN
        RETURN jsonb_build_object(
            'updated', FALSE,
            'reason', 'STALE_OR_CONFLICTING_CALLBACK'
        );
    END IF;

    INSERT INTO public.provider_callback_events (
        provider_name,
        provider_event_id,
        provider_call_id,
        call_attempt_id,
        event_status,
        event_timestamp
    )
    VALUES (
        v_provider,
        v_event_id,
        v_call_id,
        v_attempt.id,
        p_call_status,
        v_event_ts
    )
    ON CONFLICT (provider_name, provider_event_id)
    DO NOTHING
    RETURNING id INTO v_inserted_event_id;

    IF v_inserted_event_id IS NULL THEN
        RETURN jsonb_build_object(
            'updated', TRUE,
            'deduplicated', TRUE,
            'reason', 'CALLBACK_EVENT_REPLAY',
            'call_attempt_id', v_attempt.id,
            'notification_id', v_notif.id,
            'notification_status', v_notif.status
        );
    END IF;

    UPDATE public.call_attempts
    SET
        call_status = p_call_status,
        ended_at = CASE
            WHEN v_is_terminal THEN COALESCE(ended_at, v_event_ts)
            ELSE ended_at
        END,
        failure_reason = CASE
            WHEN p_call_status IN ('busy', 'no_answer', 'failed', 'cancelled')
                THEN COALESCE(NULLIF(BTRIM(p_failure_reason), ''), failure_reason)
            ELSE failure_reason
        END,
        last_provider_event_at = v_event_ts
    WHERE id = v_attempt.id;

    -- Deterministic notification-level aggregation across all call_attempts
    SELECT
        EXISTS (
            SELECT 1
            FROM public.call_attempts
            WHERE notification_id = v_notif.id
              AND call_status IN ('answered', 'completed')
        ),
        EXISTS (
            SELECT 1
            FROM public.call_attempts
            WHERE notification_id = v_notif.id
              AND call_status IN ('initiated', 'ringing')
              AND ended_at IS NULL
        )
    INTO v_has_succeeded, v_has_active;

    IF v_notif.status IN ('acknowledged', 'cancelled') THEN
        v_new_notif_status := v_notif.status;
    ELSIF COALESCE(p_acknowledged, FALSE) THEN
        v_new_notif_status := 'acknowledged';
    ELSIF v_notif.status = 'delivered' OR v_has_succeeded THEN
        v_new_notif_status := 'delivered';
    ELSIF v_has_active THEN
        v_new_notif_status := CASE
            WHEN v_notif.dispatch_claim_token IS NOT NULL
                 AND v_notif.dispatch_claim_expires_at IS NOT NULL
                 AND v_notif.dispatch_claim_expires_at > NOW()
                THEN 'attempting'
            ELSE 'sent'
        END;
    ELSIF p_call_status IN ('busy', 'no_answer', 'failed', 'cancelled') THEN
        v_new_notif_status := 'failed';
    ELSE
        v_new_notif_status := v_notif.status;
    END IF;

    UPDATE public.emergency_notifications
    SET
        status = v_new_notif_status,
        acknowledged_at = CASE
            WHEN v_new_notif_status = 'acknowledged'
                THEN COALESCE(acknowledged_at, v_event_ts)
            ELSE acknowledged_at
        END,
        failure_reason = CASE
            WHEN v_new_notif_status = 'failed'
                THEN COALESCE(NULLIF(BTRIM(p_failure_reason), ''), failure_reason)
            WHEN v_new_notif_status IN ('delivered', 'acknowledged', 'attempting', 'sent')
                THEN NULL
            ELSE failure_reason
        END,
        outcome_uncertain = CASE
            WHEN v_new_notif_status IN ('delivered', 'acknowledged', 'failed') THEN FALSE
            ELSE outcome_uncertain
        END,
        updated_at = NOW()
    WHERE id = v_notif.id;

    RETURN jsonb_build_object(
        'updated', TRUE,
        'deduplicated', FALSE,
        'call_attempt_id', v_attempt.id,
        'call_status', p_call_status,
        'notification_id', v_notif.id,
        'notification_status', v_new_notif_status
    );
END;
$$;


-- 5. Backend/Admin Uncertain-Outcome Reconciliation RPC (never auto-redials)
CREATE OR REPLACE FUNCTION public.reconcile_uncertain_notification(
    p_notification_id UUID,
    p_resolved_status TEXT,
    p_reconciled_by TEXT,
    p_reconciliation_reason TEXT,
    p_call_attempt_id UUID DEFAULT NULL,
    p_provider_idempotency_key TEXT DEFAULT NULL,
    p_failure_reason TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_actor TEXT;
    v_reason TEXT;
    v_idem_key TEXT;
    v_notif public.emergency_notifications%ROWTYPE;
    v_attempt public.call_attempts%ROWTYPE;
    v_terminal_call_status TEXT;
BEGIN
    v_actor := NULLIF(BTRIM(p_reconciled_by), '');
    v_reason := NULLIF(BTRIM(p_reconciliation_reason), '');
    v_idem_key := NULLIF(BTRIM(p_provider_idempotency_key), '');

    IF p_notification_id IS NULL
       OR v_actor IS NULL
       OR v_reason IS NULL
       OR length(v_reason) < 5
       OR p_resolved_status IS NULL
       OR p_resolved_status NOT IN ('acknowledged', 'delivered', 'failed')
       OR (p_call_attempt_id IS NULL AND v_idem_key IS NULL) THEN
        RETURN jsonb_build_object(
            'reconciled', FALSE,
            'reason', 'INVALID_RECONCILIATION_INPUT'
        );
    END IF;

    -- Canonical lock order: emergency_notifications FIRST, call_attempts SECOND
    SELECT *
    INTO v_notif
    FROM public.emergency_notifications
    WHERE id = p_notification_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RETURN jsonb_build_object(
            'reconciled', FALSE,
            'reason', 'NOTIFICATION_NOT_FOUND'
        );
    END IF;

    IF v_notif.outcome_uncertain IS DISTINCT FROM TRUE THEN
        RETURN jsonb_build_object(
            'reconciled', FALSE,
            'reason', 'NOT_UNCERTAIN'
        );
    END IF;

    IF p_call_attempt_id IS NOT NULL THEN
        SELECT *
        INTO v_attempt
        FROM public.call_attempts
        WHERE id = p_call_attempt_id
          AND notification_id = p_notification_id
          AND (v_idem_key IS NULL OR provider_idempotency_key = v_idem_key)
        FOR UPDATE;
    ELSE
        SELECT *
        INTO v_attempt
        FROM public.call_attempts
        WHERE provider_idempotency_key = v_idem_key
          AND notification_id = p_notification_id
        FOR UPDATE;
    END IF;

    IF NOT FOUND THEN
        RETURN jsonb_build_object(
            'reconciled', FALSE,
            'reason', 'CALL_ATTEMPT_NOT_FOUND'
        );
    END IF;

    v_terminal_call_status := CASE p_resolved_status
        WHEN 'acknowledged' THEN 'completed'
        WHEN 'delivered' THEN 'completed'
        ELSE 'failed'
    END;

    UPDATE public.call_attempts
    SET
        call_status = CASE
            WHEN ended_at IS NULL THEN v_terminal_call_status
            ELSE call_status
        END,
        ended_at = COALESCE(ended_at, NOW()),
        failure_reason = CASE
            WHEN p_resolved_status = 'failed'
                THEN COALESCE(NULLIF(BTRIM(p_failure_reason), ''), failure_reason, v_reason)
            ELSE failure_reason
        END
    WHERE id = v_attempt.id;

    UPDATE public.emergency_notifications
    SET
        status = p_resolved_status,
        outcome_uncertain = FALSE,
        acknowledged_at = CASE
            WHEN p_resolved_status = 'acknowledged' THEN COALESCE(acknowledged_at, NOW())
            ELSE acknowledged_at
        END,
        failure_reason = CASE
            WHEN p_resolved_status = 'failed'
                THEN COALESCE(NULLIF(BTRIM(p_failure_reason), ''), failure_reason, v_reason)
            ELSE NULL
        END,
        dispatch_claim_token = NULL,
        dispatch_claim_expires_at = NULL,
        reconciled_at = NOW(),
        reconciled_by = v_actor,
        reconciliation_note = v_reason,
        updated_at = NOW()
    WHERE id = v_notif.id;

    RETURN jsonb_build_object(
        'reconciled', TRUE,
        'notification_id', v_notif.id,
        'call_attempt_id', v_attempt.id,
        'status', p_resolved_status,
        'reconciled_by', v_actor
    );
END;
$$;


REVOKE ALL ON FUNCTION public.record_call_provider_callback(
    TEXT, TEXT, TEXT, TEXT, BOOLEAN, TEXT, TIMESTAMPTZ
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_call_provider_callback(
    TEXT, TEXT, TEXT, TEXT, BOOLEAN, TEXT, TIMESTAMPTZ
) TO service_role;

REVOKE ALL ON FUNCTION public.reconcile_uncertain_notification(
    UUID, TEXT, TEXT, TEXT, UUID, TEXT, TEXT
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reconcile_uncertain_notification(
    UUID, TEXT, TEXT, TEXT, UUID, TEXT, TEXT
) TO service_role;
