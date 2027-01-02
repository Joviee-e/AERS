import { createClient } from "@supabase/supabase-js";

const MAX_BODY_BYTES = 16_384;
const MAX_TIMESTAMP_SKEW_SECONDS = 300;
const ALLOWED_PROVIDERS = new Set(["simulated"]);
const ALLOWED_STATUSES = new Set([
  "ringing",
  "answered",
  "completed",
  "busy",
  "no_answer",
  "failed",
  "cancelled",
]);

export interface ProviderCallbackDeps {
  expectedSecret: string;
  recordCallback: (params: {
    p_provider_name: string;
    p_provider_event_id: string;
    p_provider_call_id: string;
    p_call_status: string;
    p_acknowledged: boolean;
    p_failure_reason: string | null;
    p_event_timestamp: string;
  }) => Promise<{ data: Record<string, unknown> | null; error: string | null }>;
  nowMs?: () => number;
}

function jsonResponse(body: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

async function computeHmacSha256Hex(
  secret: string,
  message: string,
): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(message));
  return Array.from(
    new Uint8Array(sig),
    (b) => b.toString(16).padStart(2, "0"),
  ).join("");
}

function timingSafeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length || a.length === 0) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export function createProviderCallbackHandler(deps: ProviderCallbackDeps) {
  const nowMs = deps.nowMs ?? (() => Date.now());

  return async function handleProviderCallback(
    req: Request,
  ): Promise<Response> {
    if (req.method !== "POST") {
      return jsonResponse({ error: "Method not allowed" }, 405);
    }

    const timestampStr = req.headers.get("X-AERS-Callback-Timestamp")?.trim() ??
      "";
    const eventIdHeader = req.headers.get("X-AERS-Callback-Event-Id")?.trim() ??
      "";
    const signatureHeader =
      req.headers.get("X-AERS-Callback-Signature")?.trim() ?? "";

    if (
      !timestampStr ||
      !/^\d{10,13}$/.test(timestampStr) ||
      eventIdHeader.length === 0 ||
      eventIdHeader.length > 128 ||
      !signatureHeader.startsWith("sha256=")
    ) {
      return jsonResponse({ error: "Unauthorized" }, 401);
    }

    const tsSeconds = Number(timestampStr);
    const nowSeconds = Math.floor(nowMs() / 1000);
    if (
      !Number.isFinite(tsSeconds) ||
      Math.abs(nowSeconds - tsSeconds) > MAX_TIMESTAMP_SKEW_SECONDS
    ) {
      return jsonResponse(
        { error: "Callback timestamp outside tolerance" },
        401,
      );
    }

    const rawBody = await req.text();
    if (new TextEncoder().encode(rawBody).length > MAX_BODY_BYTES) {
      return jsonResponse({ error: "Request body too large" }, 413);
    }

    const providedHex = signatureHeader.slice(7).toLowerCase();
    const expectedHex = await computeHmacSha256Hex(
      deps.expectedSecret,
      `${timestampStr}.${eventIdHeader}.${rawBody}`,
    );

    if (!timingSafeEqualHex(providedHex, expectedHex)) {
      return jsonResponse({ error: "Invalid callback signature" }, 401);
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

    const providerName = typeof body.provider_name === "string"
      ? body.provider_name.trim()
      : "";
    const providerCallId = typeof body.provider_call_id === "string"
      ? body.provider_call_id.trim()
      : "";
    const callStatus = typeof body.call_status === "string"
      ? body.call_status.trim()
      : "";

    if (
      !ALLOWED_PROVIDERS.has(providerName) ||
      providerCallId.length === 0 ||
      providerCallId.length > 128 ||
      !ALLOWED_STATUSES.has(callStatus)
    ) {
      return jsonResponse(
        {
          error:
            "Valid provider_name, provider_call_id, and call_status are required",
        },
        400,
      );
    }

    if (
      body.acknowledged !== undefined &&
      typeof body.acknowledged !== "boolean"
    ) {
      return jsonResponse({ error: "acknowledged must be a boolean" }, 400);
    }
    const acknowledged = body.acknowledged === true;

    if (
      acknowledged && callStatus !== "answered" && callStatus !== "completed"
    ) {
      return jsonResponse(
        {
          error:
            "acknowledged=true is only valid with answered or completed call_status",
        },
        400,
      );
    }

    let eventTimestampIso = new Date(nowMs()).toISOString();
    if (body.event_timestamp !== undefined && body.event_timestamp !== null) {
      if (typeof body.event_timestamp !== "string") {
        return jsonResponse(
          { error: "event_timestamp must be an ISO-8601 string" },
          400,
        );
      }
      const parsedMs = Date.parse(body.event_timestamp);
      if (!Number.isFinite(parsedMs)) {
        return jsonResponse(
          { error: "event_timestamp must be a valid ISO-8601 timestamp" },
          400,
        );
      }
      eventTimestampIso = new Date(parsedMs).toISOString();
    }

    const failureReason = typeof body.failure_reason === "string"
      ? body.failure_reason.trim().slice(0, 500)
      : null;

    const { data, error } = await deps.recordCallback({
      p_provider_name: providerName,
      p_provider_event_id: eventIdHeader,
      p_provider_call_id: providerCallId,
      p_call_status: callStatus,
      p_acknowledged: acknowledged,
      p_failure_reason: failureReason,
      p_event_timestamp: eventTimestampIso,
    });

    if (error || !data) {
      return jsonResponse({ error: "Failed to process callback" }, 500);
    }

    if (data.updated !== true) {
      const reason = String(data.reason ?? "REJECTED");
      if (reason === "CALL_ATTEMPT_NOT_FOUND") {
        return jsonResponse(
          { error: "Call attempt not found", reason },
          404,
        );
      }
      if (reason === "STALE_OR_CONFLICTING_CALLBACK") {
        return jsonResponse(
          { error: "Stale or conflicting callback", reason },
          409,
        );
      }
      return jsonResponse({ error: "Invalid callback payload", reason }, 400);
    }

    return jsonResponse({ success: true, ...data }, 200);
  };
}

function createRuntimeDeps(): ProviderCallbackDeps {
  const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
  const expectedSecret = Deno.env.get("PROVIDER_CALLBACK_SECRET") ?? "";

  if (!supabaseUrl || !serviceRoleKey || !expectedSecret) {
    throw new Error("Missing required Supabase or callback secret env vars");
  }

  const adminClient = createClient(supabaseUrl, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  return {
    expectedSecret,
    async recordCallback(params) {
      const { data, error } = await adminClient.rpc(
        "record_call_provider_callback",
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
  const handler = createProviderCallbackHandler(createRuntimeDeps());
  Deno.serve(handler);
}
