import { createClient } from "@supabase/supabase-js";

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_BODY_BYTES = 16_384;
const ALLOWED_RESOLUTIONS = new Set(["false_alarm", "resolved"]);

export interface ResolveIncidentDeps {
  authenticateRider: (
    authHeader: string | null,
  ) => Promise<{ userId: string | null; error?: string }>;
  resolveAccident: (params: {
    p_accident_id: string;
    p_rider_id: string;
    p_resolution: string;
  }) => Promise<{ data: Record<string, unknown> | null; error: string | null }>;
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

export function createResolveIncidentHandler(deps: ResolveIncidentDeps) {
  return async function handleResolveIncident(req: Request): Promise<Response> {
    if (req.method === "OPTIONS") {
      return new Response("ok", { headers: CORS_HEADERS });
    }
    if (req.method !== "POST") {
      return jsonResponse({ error: "Method not allowed" }, 405);
    }

    const authHeader = req.headers.get("Authorization");
    const authResult = await deps.authenticateRider(authHeader);
    if (!authResult.userId) {
      return jsonResponse(
        { error: authResult.error ?? "Unauthorized" },
        401,
      );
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

    const accidentId = typeof body.accident_id === "string"
      ? body.accident_id.trim()
      : "";
    const resolution = typeof body.resolution === "string"
      ? body.resolution.trim()
      : "";

    if (!UUID_REGEX.test(accidentId)) {
      return jsonResponse({ error: "Valid accident_id UUID is required" }, 400);
    }
    if (!ALLOWED_RESOLUTIONS.has(resolution)) {
      return jsonResponse(
        { error: "resolution must be 'false_alarm' or 'resolved'" },
        400,
      );
    }

    const { data, error } = await deps.resolveAccident({
      p_accident_id: accidentId,
      p_rider_id: authResult.userId,
      p_resolution: resolution,
    });

    if (error || !data) {
      return jsonResponse({ error: "Failed to resolve incident" }, 500);
    }

    if (data.updated === false) {
      const reason = String(data.reason ?? "ACCIDENT_NOT_FOUND");
      return jsonResponse(
        { error: "Accident event not found for rider", reason },
        404,
      );
    }

    return jsonResponse({
      success: true,
      accident_id: data.accident_id ?? accidentId,
      status: data.status ?? resolution,
      cancelled_notifications: data.cancelled_notifications ?? 0,
    });
  };
}

function createRuntimeDeps(): ResolveIncidentDeps {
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
    async resolveAccident(params) {
      const { data, error } = await adminClient.rpc(
        "resolve_accident_event",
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
  };
}

if (import.meta.main) {
  const handler = createResolveIncidentHandler(createRuntimeDeps());
  Deno.serve(handler);
}
