import { createClient } from "@supabase/supabase-js";

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_BODY_BYTES = 16_384;

export interface IncidentUpdatesDeps {
  authenticateRider: (
    authHeader: string | null,
  ) => Promise<{ userId: string | null; error?: string }>;
  recordLocation: (params: {
    p_rider_id: string;
    p_accident_id: string;
    p_latitude: number;
    p_longitude: number;
    p_location_accuracy: number | null;
    p_recorded_at: string;
  }) => Promise<{ data: Record<string, unknown> | null; error: string | null }>;
  registerEvidence: (params: {
    p_rider_id: string;
    p_accident_id: string;
    p_evidence_id: string;
    p_storage_path: string;
    p_media_type: string;
    p_captured_at: string;
  }) => Promise<{ data: Record<string, unknown> | null; error: string | null }>;
  getIncidentStatus: (params: {
    p_rider_id: string;
    p_accident_id: string | null;
  }) => Promise<{ data: Record<string, unknown> | null; error: string | null }>;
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

export function createIncidentUpdatesHandler(deps: IncidentUpdatesDeps) {
  const nowMs = deps.nowMs ?? (() => Date.now());

  return async function handleIncidentUpdates(req: Request): Promise<Response> {
    if (req.method === "OPTIONS") {
      return new Response("ok", { headers: CORS_HEADERS });
    }
    if (req.method !== "POST") {
      return jsonResponse({ error: "Method not allowed" }, 405);
    }

    const authResult = await deps.authenticateRider(
      req.headers.get("Authorization"),
    );
    if (!authResult.userId) {
      return jsonResponse(
        { error: authResult.error ?? "Unauthorized" },
        401,
      );
    }
    const riderId = authResult.userId;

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

    const action = typeof body.action === "string" ? body.action.trim() : "";

    if (action === "record_location") {
      const accidentId = typeof body.accident_id === "string"
        ? body.accident_id.trim()
        : "";
      if (!UUID_REGEX.test(accidentId)) {
        return jsonResponse(
          { error: "Valid accident_id UUID is required" },
          400,
        );
      }

      const lat = body.latitude;
      const lon = body.longitude;
      if (
        typeof lat !== "number" ||
        !Number.isFinite(lat) ||
        lat < -90 ||
        lat > 90
      ) {
        return jsonResponse(
          { error: "latitude must be a finite number between -90 and 90" },
          400,
        );
      }
      if (
        typeof lon !== "number" ||
        !Number.isFinite(lon) ||
        lon < -180 ||
        lon > 180
      ) {
        return jsonResponse(
          { error: "longitude must be a finite number between -180 and 180" },
          400,
        );
      }

      let accuracy: number | null = null;
      if (
        body.location_accuracy !== undefined &&
        body.location_accuracy !== null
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
        accuracy = body.location_accuracy;
      }

      const currentMs = nowMs();
      let recordedAtIso = new Date(currentMs).toISOString();
      if (body.recorded_at !== undefined && body.recorded_at !== null) {
        if (typeof body.recorded_at !== "string") {
          return jsonResponse(
            { error: "recorded_at must be an ISO-8601 timestamp" },
            400,
          );
        }
        const parsedMs = Date.parse(body.recorded_at);
        if (!Number.isFinite(parsedMs)) {
          return jsonResponse(
            { error: "recorded_at must be a valid ISO-8601 timestamp" },
            400,
          );
        }
        recordedAtIso = new Date(parsedMs).toISOString();
      }

      const { data, error } = await deps.recordLocation({
        p_rider_id: riderId,
        p_accident_id: accidentId,
        p_latitude: lat,
        p_longitude: lon,
        p_location_accuracy: accuracy,
        p_recorded_at: recordedAtIso,
      });

      if (error || !data) {
        return jsonResponse({ error: "Failed to record location" }, 500);
      }

      if (data.accepted !== true) {
        const reason = String(data.reason ?? "REJECTED");
        if (reason === "ACCOUNT_INACTIVE") {
          return jsonResponse(
            { error: "Rider account is not active", reason },
            403,
          );
        }
        if (reason === "ACCIDENT_INACTIVE_OR_NOT_FOUND") {
          return jsonResponse(
            { error: "Active accident not found for rider", reason },
            404,
          );
        }
        if (reason === "STALE_LOCATION_TIMESTAMP") {
          return jsonResponse(
            { error: "Stale or out-of-order location timestamp", reason },
            409,
          );
        }
        if (
          reason === "RATE_LIMIT_EXCEEDED" ||
          reason === "LOCATION_CAP_REACHED"
        ) {
          return jsonResponse(
            {
              error: "Location update rate limit or cap reached",
              reason,
              ...(data.retry_after_seconds !== undefined
                ? { retry_after_seconds: data.retry_after_seconds }
                : {}),
            },
            429,
          );
        }
        return jsonResponse({ error: "Location update rejected", reason }, 400);
      }

      return jsonResponse({ success: true, ...data }, 201);
    }

    if (action === "register_evidence") {
      const accidentId = typeof body.accident_id === "string"
        ? body.accident_id.trim()
        : "";
      const evidenceId = typeof body.evidence_id === "string"
        ? body.evidence_id.trim()
        : "";
      const storagePath = typeof body.storage_path === "string"
        ? body.storage_path.trim()
        : "";
      const mediaType = typeof body.media_type === "string"
        ? body.media_type.trim()
        : "";

      if (
        !UUID_REGEX.test(accidentId) ||
        !UUID_REGEX.test(evidenceId) ||
        storagePath.length === 0 ||
        storagePath.length > 512 ||
        mediaType.length === 0 ||
        mediaType.length > 128
      ) {
        return jsonResponse(
          {
            error:
              "Valid accident_id, evidence_id, storage_path, and media_type are required",
          },
          400,
        );
      }

      let capturedAtIso = new Date(nowMs()).toISOString();
      if (body.captured_at !== undefined && body.captured_at !== null) {
        if (typeof body.captured_at !== "string") {
          return jsonResponse(
            { error: "captured_at must be an ISO-8601 timestamp" },
            400,
          );
        }
        const parsedMs = Date.parse(body.captured_at);
        if (!Number.isFinite(parsedMs)) {
          return jsonResponse(
            { error: "captured_at must be a valid ISO-8601 timestamp" },
            400,
          );
        }
        capturedAtIso = new Date(parsedMs).toISOString();
      }

      const { data, error } = await deps.registerEvidence({
        p_rider_id: riderId,
        p_accident_id: accidentId,
        p_evidence_id: evidenceId,
        p_storage_path: storagePath,
        p_media_type: mediaType,
        p_captured_at: capturedAtIso,
      });

      if (error || !data) {
        return jsonResponse({ error: "Failed to register evidence" }, 500);
      }

      if (data.accepted !== true) {
        const reason = String(data.reason ?? "REJECTED");
        if (reason === "ACCOUNT_INACTIVE") {
          return jsonResponse(
            { error: "Rider account is not active", reason },
            403,
          );
        }
        if (reason === "ACCIDENT_INACTIVE_OR_NOT_FOUND") {
          return jsonResponse(
            { error: "Active accident not found for rider", reason },
            404,
          );
        }
        if (reason === "EVIDENCE_CONFLICT") {
          return jsonResponse(
            { error: "Evidence ID or storage path conflict", reason },
            409,
          );
        }
        if (reason === "EVIDENCE_OBJECT_NOT_FOUND") {
          return jsonResponse(
            { error: "Evidence object not found in private storage", reason },
            422,
          );
        }
        if (reason === "STORAGE_UNAVAILABLE") {
          return jsonResponse(
            { error: "Evidence storage service unavailable", reason },
            503,
          );
        }
        return jsonResponse(
          { error: "Invalid evidence metadata", reason },
          400,
        );
      }

      const status = data.created === true ? 201 : 200;
      return jsonResponse({ success: true, ...data }, status);
    }

    if (action === "get_status") {
      let accidentId: string | null = null;
      if (body.accident_id !== undefined && body.accident_id !== null) {
        if (typeof body.accident_id !== "string") {
          return jsonResponse(
            { error: "accident_id must be a valid UUID" },
            400,
          );
        }
        const trimmed = body.accident_id.trim();
        if (!UUID_REGEX.test(trimmed)) {
          return jsonResponse(
            { error: "accident_id must be a valid UUID" },
            400,
          );
        }
        accidentId = trimmed;
      }

      const { data, error } = await deps.getIncidentStatus({
        p_rider_id: riderId,
        p_accident_id: accidentId,
      });

      if (error || !data) {
        return jsonResponse(
          { error: "Failed to retrieve incident status" },
          500,
        );
      }

      if (data.found !== true) {
        const reason = String(data.reason ?? "ACCIDENT_NOT_FOUND");
        if (reason === "ACCOUNT_DELETION_IN_PROGRESS") {
          return jsonResponse(
            { error: "Account deletion is in progress", reason },
            403,
          );
        }
        return jsonResponse(
          { error: "Incident not found", reason },
          404,
        );
      }

      return jsonResponse({ success: true, ...data }, 200);
    }

    return jsonResponse(
      {
        error:
          "Invalid action; expected record_location, register_evidence, or get_status",
      },
      400,
    );
  };
}

function createRuntimeDeps(): IncidentUpdatesDeps {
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
    async recordLocation(params) {
      const { data, error } = await adminClient.rpc(
        "record_incident_location",
        params,
      );
      if (error) return { data: null, error: error.message };
      return {
        data: (data ?? null) as Record<string, unknown> | null,
        error: null,
      };
    },
    async registerEvidence(params) {
      const { data, error } = await adminClient.rpc(
        "register_evidence",
        params,
      );
      if (error) return { data: null, error: error.message };
      return {
        data: (data ?? null) as Record<string, unknown> | null,
        error: null,
      };
    },
    async getIncidentStatus(params) {
      const { data, error } = await adminClient.rpc(
        "get_active_incident_status",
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
  const handler = createIncidentUpdatesHandler(createRuntimeDeps());
  Deno.serve(handler);
}
