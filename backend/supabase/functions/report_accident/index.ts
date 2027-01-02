/**
 * AERS Accident Ingestion Edge Function (`report_accident`)
 *
 * Authentication Contract:
 * - Flutter (`flutter` / `flutter_sos`): MUST send `Authorization: Bearer <rider_jwt>`.
 * - ESP32 (`esp32`): MUST OMIT the `Authorization` header and authenticate via
 *   `device_id`, `rider_id`, and `device_key` in the JSON body (hashed server-side
 *   and verified against `device_credentials.device_key_hash`). Requests carrying
 *   an `Authorization` header with `source: "esp32"` are rejected with HTTP 400.
 */
import { createClient } from "@supabase/supabase-js";

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_BODY_BYTES = 16_384;
const ALLOWED_SOURCES = new Set(["flutter", "flutter_sos", "esp32"]);
const ALLOWED_SEVERITIES = new Set([
  "low",
  "medium",
  "high",
  "critical",
  "unknown",
]);
const MAX_PAST_MS = 15 * 60 * 1000;
const MAX_FUTURE_MS = 5 * 60 * 1000;

export interface ReportAccidentParams {
  p_rider_id: string;
  p_source: "flutter" | "flutter_sos" | "esp32";
  p_latitude: number;
  p_longitude: number;
  p_location_accuracy: number | null;
  p_severity: string;
  p_ml_confidence: number | null;
  p_detected_at: string;
  p_client_event_id: string | null;
  p_device_id: string | null;
  p_device_key_hash: string | null;
}

export interface ReportAccidentDeps {
  authenticateRider: (
    authHeader: string | null,
  ) => Promise<{ userId: string | null; error?: string }>;
  reportAccidentAtomic: (
    params: ReportAccidentParams,
  ) => Promise<{ data: Record<string, unknown> | null; error: string | null }>;
  wakeOutboxWorker?: () => Promise<void>;
  nowMs?: () => number;
}

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
};

function jsonResponse(body: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      ...CORS_HEADERS,
    },
  });
}

export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(value),
  );
  return Array.from(
    new Uint8Array(digest),
    (b) => b.toString(16).padStart(2, "0"),
  ).join("");
}

export function createReportAccidentHandler(deps: ReportAccidentDeps) {
  const nowMs = deps.nowMs ?? (() => Date.now());

  return async function handleReportAccident(req: Request): Promise<Response> {
    if (req.method === "OPTIONS") {
      return new Response("ok", { headers: CORS_HEADERS });
    }
    if (req.method !== "POST") {
      return jsonResponse({ error: "Method not allowed" }, 405);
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

    const authHeader = req.headers.get("Authorization");
    const sourceRaw = typeof body.source === "string"
      ? body.source.trim()
      : "flutter";
    if (!ALLOWED_SOURCES.has(sourceRaw)) {
      return jsonResponse(
        { error: "source must be 'flutter', 'flutter_sos', or 'esp32'" },
        400,
      );
    }
    const source = sourceRaw as "flutter" | "flutter_sos" | "esp32";

    let riderId = "";
    let deviceId: string | null = null;
    let deviceKeyHash: string | null = null;

    if (authHeader !== null) {
      if (source === "esp32") {
        return jsonResponse(
          { error: "ESP32 source cannot use bearer JWT authentication" },
          400,
        );
      }
      const authResult = await deps.authenticateRider(authHeader);
      if (!authResult.userId) {
        return jsonResponse(
          { error: authResult.error ?? "Unauthorized" },
          401,
        );
      }
      riderId = authResult.userId;
    } else if (source === "esp32") {
      const rawDeviceId = typeof body.device_id === "string"
        ? body.device_id.trim()
        : "";
      const rawRiderId = typeof body.rider_id === "string"
        ? body.rider_id.trim()
        : "";
      const rawDeviceKey = typeof body.device_key === "string"
        ? body.device_key.trim()
        : "";

      if (
        !UUID_REGEX.test(rawDeviceId) ||
        !UUID_REGEX.test(rawRiderId) ||
        rawDeviceKey.length < 16 ||
        rawDeviceKey.length > 256
      ) {
        return jsonResponse(
          { error: "Valid device_id, rider_id, and device_key are required" },
          400,
        );
      }
      riderId = rawRiderId;
      deviceId = rawDeviceId;
      deviceKeyHash = await sha256Hex(rawDeviceKey);
    } else {
      return jsonResponse({ error: "Authorization header required" }, 401);
    }

    const latitude = body.latitude;
    const longitude = body.longitude;
    if (
      typeof latitude !== "number" ||
      !Number.isFinite(latitude) ||
      latitude < -90 ||
      latitude > 90
    ) {
      return jsonResponse(
        { error: "latitude must be a finite number between -90 and 90" },
        400,
      );
    }
    if (
      typeof longitude !== "number" ||
      !Number.isFinite(longitude) ||
      longitude < -180 ||
      longitude > 180
    ) {
      return jsonResponse(
        { error: "longitude must be a finite number between -180 and 180" },
        400,
      );
    }

    let locationAccuracy: number | null = null;
    if (
      body.location_accuracy !== undefined && body.location_accuracy !== null
    ) {
      if (
        typeof body.location_accuracy !== "number" ||
        !Number.isFinite(body.location_accuracy) ||
        body.location_accuracy < 0 ||
        body.location_accuracy > 5000
      ) {
        return jsonResponse(
          { error: "location_accuracy must be between 0 and 5000 meters" },
          400,
        );
      }
      locationAccuracy = body.location_accuracy;
    }

    const severity = typeof body.severity === "string"
      ? body.severity.trim()
      : "high";
    if (!ALLOWED_SEVERITIES.has(severity)) {
      return jsonResponse(
        {
          error:
            "severity must be 'low', 'medium', 'high', 'critical', or 'unknown'",
        },
        400,
      );
    }

    let mlConfidence: number | null = null;
    if (body.ml_confidence !== undefined && body.ml_confidence !== null) {
      if (
        typeof body.ml_confidence !== "number" ||
        !Number.isFinite(body.ml_confidence) ||
        body.ml_confidence < 0 ||
        body.ml_confidence > 1
      ) {
        return jsonResponse(
          { error: "ml_confidence must be between 0 and 1" },
          400,
        );
      }
      mlConfidence = Math.round(body.ml_confidence * 10000) / 10000;
    }

    const currentMs = nowMs();
    let detectedAtIso = new Date(currentMs).toISOString();
    if (body.detected_at !== undefined && body.detected_at !== null) {
      if (typeof body.detected_at !== "string") {
        return jsonResponse(
          { error: "detected_at must be an ISO-8601 timestamp" },
          400,
        );
      }
      const parsedMs = Date.parse(body.detected_at);
      if (!Number.isFinite(parsedMs)) {
        return jsonResponse(
          { error: "detected_at must be a valid ISO-8601 timestamp" },
          400,
        );
      }
      if (
        parsedMs < currentMs - MAX_PAST_MS ||
        parsedMs > currentMs + MAX_FUTURE_MS
      ) {
        return jsonResponse(
          { error: "detected_at is outside the allowed time window" },
          400,
        );
      }
      detectedAtIso = new Date(parsedMs).toISOString();
    }

    let clientEventId: string | null = null;
    if (body.client_event_id !== undefined && body.client_event_id !== null) {
      if (typeof body.client_event_id !== "string") {
        return jsonResponse(
          { error: "client_event_id must be a string" },
          400,
        );
      }
      const trimmed = body.client_event_id.trim();
      if (trimmed.length === 0 || trimmed.length > 128) {
        return jsonResponse(
          { error: "client_event_id must be 1-128 characters" },
          400,
        );
      }
      clientEventId = trimmed;
    }

    const { data, error } = await deps.reportAccidentAtomic({
      p_rider_id: riderId,
      p_source: source,
      p_latitude: latitude,
      p_longitude: longitude,
      p_location_accuracy: locationAccuracy,
      p_severity: severity,
      p_ml_confidence: mlConfidence,
      p_detected_at: detectedAtIso,
      p_client_event_id: clientEventId,
      p_device_id: deviceId,
      p_device_key_hash: deviceKeyHash,
    });

    if (error || !data) {
      return jsonResponse({ error: "Failed to report accident" }, 500);
    }

    if (data.accepted !== true) {
      const reason = String(data.reason ?? "REJECTED");
      if (reason === "INVALID_DEVICE_CREDENTIAL") {
        return jsonResponse(
          { error: "Device authentication failed", reason },
          401,
        );
      }
      if (reason === "ACCOUNT_INACTIVE") {
        return jsonResponse(
          { error: "Rider account is not active", reason },
          403,
        );
      }
      if (reason === "COOLDOWN_ACTIVE") {
        return jsonResponse(
          {
            error: "Accident reporting cooldown active",
            reason,
            retry_after_seconds: data.retry_after_seconds ?? 15,
          },
          429,
        );
      }
      if (reason === "NO_EMERGENCY_CONTACTS") {
        return jsonResponse(
          {
            error: "No emergency contacts configured for rider",
            reason,
          },
          422,
        );
      }
      return jsonResponse({ error: "Accident report rejected", reason }, 400);
    }

    const status = data.created === true ? 201 : 200;
    if (data.created === true && deps.wakeOutboxWorker) {
      try {
        await deps.wakeOutboxWorker();
      } catch {
        // Best-effort wakeup only; outbox row is durably persisted for worker pickup.
      }
    }

    return jsonResponse(
      {
        success: true,
        created: data.created === true,
        deduplicated: data.deduplicated === true,
        ...(data.reason ? { reason: data.reason } : {}),
        accident_id: data.accident_id,
        outbox_id: data.outbox_id,
        ...(data.notifications_count !== undefined
          ? { notifications_count: data.notifications_count }
          : {}),
        status: data.status ?? "detected",
      },
      status,
    );
  };
}

function createRuntimeDeps(): ReportAccidentDeps {
  const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
  const anonKey = Deno.env.get("SUPABASE_ANON_KEY") ?? "";
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";

  if (!supabaseUrl || !anonKey || !serviceRoleKey) {
    throw new Error("Missing required Supabase environment variables");
  }

  const userClient = createClient(supabaseUrl, anonKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const adminClient = createClient(supabaseUrl, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  return {
    async authenticateRider(authHeader: string | null) {
      if (!authHeader || !authHeader.startsWith("Bearer ")) {
        return { userId: null, error: "Missing bearer token" };
      }
      const token = authHeader.slice(7).trim();
      if (!token) {
        return { userId: null, error: "Missing bearer token" };
      }
      const { data, error } = await userClient.auth.getUser(token);
      if (error || !data.user) {
        return { userId: null, error: "Invalid or expired token" };
      }
      return { userId: data.user.id };
    },
    async reportAccidentAtomic(params: ReportAccidentParams) {
      const { data, error } = await adminClient.rpc(
        "report_accident_atomic",
        params,
      );
      if (error) {
        return { data: null, error: error.message };
      }
      return {
        data: (data ?? null) as Record<string, unknown> | null,
        error: null,
      };
    },
    async wakeOutboxWorker() {
      const workerUrl = Deno.env.get("NOTIFICATION_WORKER_URL")?.trim();
      const workerSecret = Deno.env.get("NOTIFICATION_WORKER_SECRET")?.trim();
      if (!workerUrl || !workerSecret) {
        return;
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 1500);
      try {
        await fetch(workerUrl, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-worker-secret": workerSecret,
          },
          body: JSON.stringify({ batch_size: 10 }),
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

if (import.meta.main) {
  const handler = createReportAccidentHandler(createRuntimeDeps());
  Deno.serve(handler);
}
