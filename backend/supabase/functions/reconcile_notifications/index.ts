import { createClient } from "@supabase/supabase-js";

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_BODY_BYTES = 16_384;
const ALLOWED_RESOLVED_STATUSES = new Set([
  "acknowledged",
  "delivered",
  "failed",
]);
const VERIFIED_RECONCILE_ACTOR = "service:reconcile_notifications";

export interface ReconcileNotificationsDeps {
  expectedSecret: string;
  reconcileNotification: (params: {
    p_notification_id: string;
    p_resolved_status: string;
    p_reconciled_by: string;
    p_reconciliation_reason: string;
    p_call_attempt_id: string | null;
    p_provider_idempotency_key: string | null;
    p_failure_reason: string | null;
  }) => Promise<{ data: Record<string, unknown> | null; error: string | null }>;
}

function timingSafeEqual(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const ab = enc.encode(a);
  const bb = enc.encode(b);
  if (ab.length !== bb.length || ab.length === 0) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < ab.length; i++) {
    diff |= ab[i] ^ bb[i];
  }
  return diff === 0;
}

function jsonResponse(body: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

export function createReconcileNotificationsHandler(
  deps: ReconcileNotificationsDeps,
) {
  return async function handleReconcileNotifications(
    req: Request,
  ): Promise<Response> {
    if (req.method !== "POST") {
      return jsonResponse({ error: "Method not allowed" }, 405);
    }

    const providedSecret = req.headers.get("X-AERS-Reconcile-Secret") ?? "";
    if (!timingSafeEqual(providedSecret, deps.expectedSecret)) {
      return jsonResponse({ error: "Unauthorized" }, 401);
    }

    const rawBody = await req.text();
    if (new TextEncoder().encode(rawBody).length > MAX_BODY_BYTES) {
      return jsonResponse({ error: "Request body too large" }, 413);
    }

    let body: Record<string, unknown>;
    try {
      const parsed = JSON.parse(rawBody);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return jsonResponse({ error: "Invalid JSON body" }, 400);
      }
      body = parsed as Record<string, unknown>;
    } catch {
      return jsonResponse({ error: "Invalid JSON body" }, 400);
    }

    const notificationId = typeof body.notification_id === "string"
      ? body.notification_id.trim()
      : "";
    const resolvedStatus = typeof body.resolved_status === "string"
      ? body.resolved_status.trim()
      : "";
    const reason = typeof body.reconciliation_reason === "string"
      ? body.reconciliation_reason.trim()
      : "";

    if (
      !UUID_REGEX.test(notificationId) ||
      !ALLOWED_RESOLVED_STATUSES.has(resolvedStatus) ||
      reason.length < 5 ||
      reason.length > 500
    ) {
      return jsonResponse(
        {
          error:
            "Valid notification_id, resolved_status, and reconciliation_reason (5-500 chars) are required",
        },
        400,
      );
    }

    const callAttemptId = typeof body.call_attempt_id === "string" &&
        body.call_attempt_id.trim().length > 0
      ? body.call_attempt_id.trim()
      : null;
    if (callAttemptId !== null && !UUID_REGEX.test(callAttemptId)) {
      return jsonResponse(
        { error: "call_attempt_id must be a valid UUID" },
        400,
      );
    }

    const providerIdemKey = typeof body.provider_idempotency_key === "string" &&
        body.provider_idempotency_key.trim().length > 0
      ? body.provider_idempotency_key.trim().slice(0, 256)
      : null;

    if (callAttemptId === null && providerIdemKey === null) {
      return jsonResponse(
        {
          error:
            "Exact attempt identification is required: call_attempt_id or provider_idempotency_key",
        },
        400,
      );
    }

    const failureReason = typeof body.failure_reason === "string"
      ? body.failure_reason.trim().slice(0, 500)
      : null;

    // Actor identity is ALWAYS derived from verified authentication, never body.reconciled_by
    const { data, error } = await deps.reconcileNotification({
      p_notification_id: notificationId,
      p_resolved_status: resolvedStatus,
      p_reconciled_by: VERIFIED_RECONCILE_ACTOR,
      p_reconciliation_reason: reason,
      p_call_attempt_id: callAttemptId,
      p_provider_idempotency_key: providerIdemKey,
      p_failure_reason: failureReason,
    });

    if (error || !data) {
      return jsonResponse({ error: "Failed to reconcile notification" }, 500);
    }

    if (data.reconciled !== true) {
      const rpcReason = String(data.reason ?? "REJECTED");
      if (
        rpcReason === "NOTIFICATION_NOT_FOUND" ||
        rpcReason === "CALL_ATTEMPT_NOT_FOUND"
      ) {
        return jsonResponse(
          {
            error: "Notification or call attempt not found",
            reason: rpcReason,
          },
          404,
        );
      }
      if (rpcReason === "NOT_UNCERTAIN") {
        return jsonResponse(
          {
            error: "Notification is not marked outcome_uncertain",
            reason: rpcReason,
          },
          409,
        );
      }
      return jsonResponse(
        { error: "Invalid reconciliation request", reason: rpcReason },
        400,
      );
    }

    return jsonResponse({ success: true, ...data }, 200);
  };
}

function createRuntimeDeps(): ReconcileNotificationsDeps {
  const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
  const expectedSecret = Deno.env.get("RECONCILE_NOTIFICATIONS_SECRET") ?? "";

  if (!supabaseUrl || !serviceRoleKey || !expectedSecret) {
    throw new Error(
      "Missing required Supabase or reconciliation secret env vars",
    );
  }

  const adminClient = createClient(supabaseUrl, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  return {
    expectedSecret,
    async reconcileNotification(params) {
      const { data, error } = await adminClient.rpc(
        "reconcile_uncertain_notification",
        params,
      );
      if (error) return { data: null, error: error.message };
      return {
        data: (data ?? null) as Record<string, unknown> | null,
        error: null,
      };
    },
  };
}

if (import.meta.main) {
  const handler = createReconcileNotificationsHandler(createRuntimeDeps());
  Deno.serve(handler);
}
